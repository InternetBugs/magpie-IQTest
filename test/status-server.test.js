import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHooks } from "../iqtest.hooks.js";
import * as middleware from "../iqtest.middleware.js";
import { buildStatePayload, createStatusServer, parseGatewayModels } from "../lib/status-server.js";
import {
  createEmptyState,
  loadState,
  readEmbeddedRevision,
  recordProbeOutcome,
  saveState,
} from "../lib/state.js";
import { normalizeOptions } from "../lib/config.js";

async function setupRetests(t, fetchImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iqtest-retest-"));
  const middlewarePath = path.join(dir, "mw.js");
  fs.copyFileSync(path.resolve("iqtest.middleware.js"), middlewarePath);
  const statePath = path.join(dir, "state.json");
  const options = normalizeOptions({ statePath, syncSettleMs: 0 });
  const state = createEmptyState();
  const yesterday = Date.now() - 86400000;
  for (const ref of ["A", "B"]) {
    recordProbeOutcome(state, { ref, kind: "codex" }, { verdict: "passed" }, yesterday, options);
  }
  saveState(statePath, state);
  const logger = { log() {}, warn() {}, error() {} };
  const deps = { options, middlewarePath, fetchImpl, logger };
  const srv = createStatusServer(deps);
  t.after(async () => {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}/api`;
  const post = (ref, action = "retest") =>
    fetch(`${base}/accounts/${ref}/${action}`, { method: "POST" });
  const auto = (extra = {}) => createHooks(deps).onRequest({ model: "gpt-5" }, {
    options: { ...options, maxProbesPerRequest: 1, ...extra },
  });
  return { post, auto, statePath, middlewarePath, base, read: () => loadState(statePath) };
}

function reply(ref, text) {
  return Response.json({ output_text: text, _magpie_iqtest: { ref, kind: "codex" } });
}

test("manual and automatic retests discard missing or mismatched account identity", async (t) => {
  let identity;
  const { post, read, auto } = await setupRetests(t, () => reply(identity, "石破茂"));
  assert.equal((await post("A")).status, 502);
  identity = "B";
  assert.equal((await post("A")).status, 502);
  await auto();
  assert.equal(read().accounts.B.status, "passed");
  assert.equal(read().accounts.A.status, "passed");
});

test("cleared accounts are retested first even with discovery disabled and a short timeout", async (t) => {
  const probes = [];
  const { post, read, auto } = await setupRetests(t, (_, init) => {
    const ref = JSON.parse(init.body).__magpie_iqtest.targetRef;
    probes.push(ref);
    return reply(ref, "石破茂");
  });
  await post("B", "clear");
  await auto({ discoverNewAccounts: false, gatewayTimeoutMs: 4000 });
  assert.deepEqual(probes, ["B"]);
  assert.equal(read().accounts.B.blocked, true);
  assert.deepEqual(read().pendingRetests, {});
});

test("concurrent retests merge other accounts and discard stale results after clear", async (t) => {
  let release, started;
  const ready = new Promise((resolve) => { started = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  const { post, auto, read, middlewarePath } = await setupRetests(t, async (_, init) => {
    const ref = JSON.parse(init.body).__magpie_iqtest.targetRef;
    if (ref === "B") return reply("B", "石破茂");
    started();
    await wait;
    return reply("A", "高市早苗");
  });
  const manual = post("A");
  const automatic = auto();
  await ready;
  assert.equal((await post("B")).status, 200);
  assert.equal((await post("A", "clear")).status, 200);
  release();
  await automatic;
  assert.equal((await manual).status, 409);
  assert.equal(read().accounts.B.blocked, true);
  assert.equal(read().accounts.A, undefined);
  assert.equal(readEmbeddedRevision(middlewarePath), read().revision);
});

test("sync failures are reported, repairable and corrupt state preserves the last snapshot", async (t) => {
  const { post, auto, middlewarePath, statePath, base, read } = await setupRetests(t, () => reply("A", "石破茂"));
  fs.writeFileSync(middlewarePath, "missing markers");
  assert.equal((await post("A")).status, 503);
  assert.equal(read().accounts.A.blocked, true);
  assert.equal((await fetch(`${base}/state`)).status, 503);
  fs.copyFileSync(path.resolve("iqtest.middleware.js"), middlewarePath);
  assert.equal((await fetch(`${base}/state`)).status, 200);
  const revision = readEmbeddedRevision(middlewarePath);
  assert.equal(revision, read().revision);
  fs.writeFileSync(statePath, "{");
  const body = await auto();
  let rejected;
  middleware.onRequest(body, { reject(status) { rejected = status; } });
  assert.equal(rejected, 503);
  assert.equal(readEmbeddedRevision(middlewarePath), revision);
  assert.equal(fs.readFileSync(statePath, "utf8"), "{");
});

test("manifest and UI HTML files satisfy Magpie CSP and path rules", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  assert.equal(pkg.main, "./service.js");
  assert.equal(pkg.magpie.middleware, "./iqtest.middleware.js");
  assert.equal(pkg.magpie.hooks, "./iqtest.hooks.js");
  assert.equal(pkg.magpie.panels[0].slot, "settings");
  assert.equal(pkg.magpie.page.file, pkg.magpie.panels[0].file);
  assert.deepEqual(pkg.magpie.permissions, ["providers:list"]);
  assert.equal(pkg.magpie.page.service.port, 3527);
  assert.equal(pkg.magpie.page.service.option, "boardPort");
  assert.equal(pkg.magpie.options.boardPort, 3527);

  // Magpie's allow-scripts sandbox blocks form submissions before a submit event fires.
  const settings = fs.readFileSync(pkg.magpie.panels[0].file, "utf8");
  assert.match(settings, /<button\b[^>]*id="saveBtn"[^>]*type="button"/);

  for (const rel of [
    pkg.main,
    pkg.magpie.middleware,
    pkg.magpie.hooks,
    pkg.magpie.page.file,
    "page/board.html",
    "page/board.js",
    "page/board.css",
    "ui/boot.js",
    "ui/settings.js",
    "ui/settings.css",
  ]) {
    assert.equal(fs.existsSync(path.resolve(rel)), true, `missing file: ${rel}`);
  }

  for (const htmlRel of [pkg.magpie.page.file, "page/board.html"]) {
    const html = fs.readFileSync(path.resolve(htmlRel), "utf8");
    const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
    for (const tag of scriptTags) {
      assert.match(tag, /\bsrc=/i, `inline script forbidden in ${htmlRel}: ${tag}`);
    }
  }
});

test("status server serves board, enforces loopback origin/host, and handles retest/clear", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-iqtest-ui-"));
  const statePath = path.join(dir, "state.json");
  const mwPath = path.join(dir, "iqtest.middleware.js");
  fs.copyFileSync(path.resolve("iqtest.middleware.js"), mwPath);

  const opts = normalizeOptions({
    statePath,
    probeModel: "gpt-5.4-mini",
    schedule: { mode: "daily", timezone: "UTC" },
    gatewayUrl: "http://127.0.0.1:3999",
    boardPort: 0,
  });

  const nowMs = Date.parse("2026-12-28T06:00:00Z");
  const state = createEmptyState();
  recordProbeOutcome(
    state,
    { ref: "ref-a", provider: "codex", name: "Codex A", kind: "codex", model: "gpt-5" },
    { verdict: "degraded", answer: "石破茂", reason: "hit" },
    nowMs,
    opts,
  );
  recordProbeOutcome(
    state,
    { ref: "ref-b", provider: "codex", name: "Codex B", kind: "codex", model: "gpt-5" },
    { verdict: "passed", answer: "高市早苗", reason: "ok" },
    nowMs,
    opts,
  );
  saveState(statePath, state);

  const probedModels = [];
  const srv = createStatusServer({
    options: opts,
    middlewarePath: mwPath,
    now: () => nowMs + 60_000,
    logger: { log() {}, warn() {}, error() {} },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "codex/gpt-5.4", owned_by: "codex" },
              { id: "codex/gpt-5.3-codex", owned_by: "codex" },
              { id: "claude/claude-sonnet-4", owned_by: "claude" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const parsed = JSON.parse(init.body);
      probedModels.push(parsed.model);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "高市早苗" } }],
          _magpie_iqtest: { ref: "ref-a", provider: "codex", name: "Codex A", kind: "codex", model: parsed.model },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  try {
    const started = await srv.start(0);
    assert.equal(started.started, true);
    const base = `http://127.0.0.1:${started.port}`;

    // HTML includes frame-ancestors * wails: and strict script-src 'self'.
    const pageRes = await fetch(`${base}/board.html`, { headers: { Origin: "null" } });
    assert.equal(pageRes.status, 200);
    const csp = pageRes.headers.get("content-security-policy") || "";
    assert.match(csp, /frame-ancestors \* wails:/);
    assert.match(csp, /script-src 'self'/);
    assert.equal(pageRes.headers.get("access-control-allow-origin"), null);
    assert.equal(pageRes.headers.get("cache-control"), "no-store");
    const html = await pageRes.text();
    const token = html.match(/<meta name="iqtest-token" content="([\da-f-]+)"/)?.[1];
    assert.ok(token);
    const frameHeaders = { Origin: "null", "X-IQTest-Token": token };

    // A normal web origin is rejected, even if it supplies the board token.
    const badOrigin = await fetch(`${base}/api/state`, {
      headers: { ...frameHeaders, Origin: "https://evil.example" },
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.headers.get("access-control-allow-origin"), null);

    // Other sandboxed frames also send Origin: null. They cannot read or change state.
    const unauthorized = await fetch(`${base}/api/state`, { headers: { Origin: "null" } });
    assert.equal(unauthorized.status, 401);
    const stale = await fetch(`${base}/api/clear-deferred`, {
      method: "POST",
      headers: { Origin: "null", "X-IQTest-Token": "expired" },
    });
    assert.equal(stale.status, 401);
    assert.equal(stale.headers.get("access-control-allow-origin"), "null");
    assert.equal(loadState(statePath).accounts["ref-a"].blocked, true);

    // The browser preflights the token header, plus Content-Type for JSON retests.
    const preflight = await fetch(`${base}/api/accounts/ref-a/retest`, {
      method: "OPTIONS",
      headers: {
        Origin: "null",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,x-iqtest-token",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "null");
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST");
    assert.match(preflight.headers.get("access-control-allow-headers"), /x-iqtest-token/i);
    assert.match(preflight.headers.get("access-control-allow-headers"), /content-type/i);

    // GET /api/state lists blocked accounts first with config summary.
    const stateRes = await fetch(`${base}/api/state`, { headers: frameHeaders });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.headers.get("access-control-allow-origin"), "null");
    assert.equal(stateRes.headers.get("vary"), "Origin");
    const payload = await stateRes.json();
    assert.equal(payload.config.probeModel, "gpt-5.4-mini");
    assert.equal(payload.accounts.length, 2);
    assert.equal(payload.accounts[0].ref, "ref-a");
    assert.equal(payload.accounts[0].blocked, true);

    // Old records outside the current target are hidden from the board until selected again.
    const legacy = loadState(statePath);
    recordProbeOutcome(
      legacy,
      { ref: "ref-vanora", provider: "vanora", name: "Vanora", kind: "plugin", model: "gpt-5" },
      { verdict: "passed", answer: "高市早苗", reason: "ok" },
      nowMs,
      opts,
    );
    saveState(statePath, legacy);
    const filteredRes = await fetch(`${base}/api/state`, { headers: frameHeaders });
    assert.equal(filteredRes.status, 200);
    const filtered = await filteredRes.json();
    assert.deepEqual(filtered.accounts.map((a) => a.ref), ["ref-a", "ref-b"]);

    assert.equal(Object.keys(loadState(statePath).accounts).length, 3, "old record is kept on disk");

    // Selecting that provider as the target brings its records back.
    const withVanora = buildStatePayload(
      legacy,
      normalizeOptions({ ...opts, targetProviders: ["vanora"], targetKinds: [] }),
    );
    assert.deepEqual(withVanora.accounts.map((a) => a.ref), ["ref-vanora"]);

    // GET /api/models filters gateway models by selected provider.
    const parsedAll = parseGatewayModels({
      data: [
        { id: "codex/gpt-5.4", owned_by: "codex" },
        { id: "claude/claude-sonnet-4", owned_by: "claude" },
      ],
    }, "codex");
    assert.deepEqual(parsedAll.providers, ["claude", "codex"]);
    assert.deepEqual(parsedAll.models.map((m) => m.id), ["codex/gpt-5.4"]);

    const modelsRes = await fetch(`${base}/api/models?provider=codex`, { headers: frameHeaders });
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.headers.get("access-control-allow-origin"), "null");
    const modelsJson = await modelsRes.json();
    assert.deepEqual(modelsJson.models.map((m) => m.id), ["codex/gpt-5.3-codex", "codex/gpt-5.4"]);

    // POST retest with explicit selected model overrides default and syncs middleware.
    const retestRes = await fetch(`${base}/api/accounts/ref-a/retest`, {
      method: "POST",
      headers: { ...frameHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "codex/gpt-5.3-codex" }),
    });
    assert.equal(retestRes.status, 200);
    assert.equal(retestRes.headers.get("access-control-allow-origin"), "null");
    const retestJson = await retestRes.json();
    assert.equal(retestJson.result.verdict, "passed");
    assert.deepEqual(probedModels, ["codex/gpt-5.3-codex"]);
    assert.equal(loadState(statePath).accounts["ref-a"].blocked, false);
    assert.equal(readEmbeddedRevision(mwPath), loadState(statePath).revision);

    // Re-defer ref-a, then POST /api/clear-deferred removes only ref-a.
    const updated = loadState(statePath);
    recordProbeOutcome(
      updated,
      { ref: "ref-a", provider: "codex", name: "Codex A", kind: "codex", model: "gpt-5" },
      { verdict: "degraded", answer: "石破茂", reason: "hit" },
      nowMs + 120_000,
      opts,
    );
    saveState(statePath, updated);

    const clearAllRes = await fetch(`${base}/api/clear-deferred`, { method: "POST" });
    assert.equal(clearAllRes.status, 200);
    const clearAllJson = await clearAllRes.json();
    assert.equal(clearAllJson.cleared, 1);
    assert.equal(clearAllJson.state.accounts.length, 1);
    assert.equal(clearAllJson.state.accounts[0].ref, "ref-b");

    // POST /api/accounts/ref-b/clear removes ref-b. The hidden Vanora record is kept on disk.
    const clearOneRes = await fetch(`${base}/api/accounts/ref-b/clear`, { method: "POST" });
    assert.equal(clearOneRes.status, 200);
    assert.deepEqual(Object.keys(loadState(statePath).accounts), ["ref-vanora"]);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status server retries EADDRINUSE during fast and background host handoffs and cancels on close", async (t) => {
  const logger = { log() {}, warn() {}, error() {} };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // 1. Fast handoff: previous listener releases within initialRetryMs.
  const firstHolder = createStatusServer({ logger });
  const held1 = await firstHolder.start(0);
  assert.equal(held1.started, true);
  setTimeout(() => { void firstHolder.close(); }, 40);

  const fastNext = createStatusServer({
    logger,
    initialRetryMs: 500,
    retryIntervalMs: 15,
    maxRetryMs: 1000,
  });
  t.after(() => fastNext.close());
  const fastStarted = await fastNext.start(held1.port);
  assert.equal(fastStarted.started, true);
  assert.equal(fastStarted.port, held1.port);
  const fastRes = await fetch(`http://127.0.0.1:${held1.port}/board.html`);
  assert.equal(fastRes.status, 200);
  await fastRes.text();
  await fastNext.close();

  // 2. Slow handoff: start returns pending promptly, then binds in background once previous host exits.
  const secondHolder = createStatusServer({ logger });
  const held2 = await secondHolder.start(0);
  assert.equal(held2.started, true);

  const slowNext = createStatusServer({
    logger,
    initialRetryMs: 40,
    retryIntervalMs: 15,
    backgroundRetryIntervalMs: 20,
    maxRetryMs: 2000,
  });
  t.after(() => slowNext.close());
  const slowStarted = await slowNext.start(held2.port);
  assert.equal(slowStarted.started, false);
  assert.equal(slowStarted.pending, true);
  assert.equal(slowStarted.reason, "EADDRINUSE");

  // Keep-alive request against previous holder must not stall close().
  const warmRes = await fetch(`http://127.0.0.1:${held2.port}/board.html`);
  assert.equal(warmRes.status, 200);
  await warmRes.text();
  const closeStart = Date.now();
  await secondHolder.close();
  assert.ok(Date.now() - closeStart < 500, "close() should not hang on keep-alive sockets");

  let bound = false;
  for (let i = 0; i < 40; i++) {
    if (slowNext.server.listening) {
      bound = true;
      break;
    }
    await sleep(25);
  }
  assert.equal(bound, true, "background retry should bind once previous listener exits");
  const slowRes = await fetch(`http://127.0.0.1:${held2.port}/board.html`);
  assert.equal(slowRes.status, 200);
  await slowRes.text();
  await slowNext.close();

  // 3. close() cancels pending background retries so server never binds afterwards.
  const thirdHolder = createStatusServer({ logger });
  const held3 = await thirdHolder.start(0);
  assert.equal(held3.started, true);
  t.after(() => thirdHolder.close());

  const cancelled = createStatusServer({
    logger,
    initialRetryMs: 30,
    retryIntervalMs: 15,
    backgroundRetryIntervalMs: 15,
    maxRetryMs: 2000,
  });
  const pendingRes = await cancelled.start(held3.port);
  assert.equal(pendingRes.pending, true);
  await cancelled.close();
  await thirdHolder.close();
  await sleep(80);
  assert.equal(cancelled.server.listening, false);
});
