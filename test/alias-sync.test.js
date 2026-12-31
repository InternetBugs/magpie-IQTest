import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { computeAccountRef } from "../lib/account-ref.js";
import { createAliasSyncer, desiredAlias } from "../lib/alias-sync.js";
import { normalizeOptions } from "../lib/config.js";
import { createEmptyState, loadState, recordProbeOutcome, saveState } from "../lib/state.js";

function setup(t, execFile, fetchImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iqtest-alias-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const middlewarePath = path.join(dir, "mw.js");
  fs.copyFileSync(path.resolve("iqtest.middleware.js"), middlewarePath);
  const statePath = path.join(dir, "state.json");
  const options = normalizeOptions({ statePath, syncSettleMs: 0, syncAliases: true });
  const logger = { log() {}, warn() {}, error() {} };
  const syncer = createAliasSyncer({
    middlewarePath,
    logger,
    execFile,
    fetchImpl:
      fetchImpl ||
      (async () => {
        throw new Error("gateway offline");
      }),
  });
  void 0;
  return { dir, statePath, middlewarePath, options, syncer };
}
function jsonResponse(rows) {
  return {
    ok: true,
    json: async () => rows,
  };
}

// The live key/middleware-name pair whose HMAC reproduces the refs magpie
// hands middleware — see lib/account-ref.js.
const LIVE_KEY = "c5440ca5f744c468eafc834dd9bd7f2e5e9fb4f0492e45a8bb5f43fb16755ac8";
const ACCOUNTS = [
  {
    provider: "codex",
    providerName: "ChatGPT",
    id: "daac53cb87d6aa3e",
    pin: "codex/daac53cb87d6aa3e",
    kind: "codex",
    label: "real@example.com · Team",
    user: "real@example.com · Team",
    plan: "team",
    on: true,
  },
];

test("desiredAlias prefixes the original name", () => {
  assert.equal(desiredAlias("acc@example.com · Team", {}), "⚠降智 acc@example.com · Team");
  assert.equal(desiredAlias("x", { aliasPrefix: "[降智] " }), "[降智] x");
});

test("blocked accounts get an alias and restoring clears it", async (t) => {
  const calls = [];
  const { statePath, options, syncer } = setup(t, (exe, args, opts, cb) => {
    calls.push(args);
    if (args[0] === "accounts" && args[2] === "--json") cb(null, "[]", "");
    else cb(null, "ok", "");
  });
  const state = createEmptyState();
  recordProbeOutcome(state, { ref: "ref-a", provider: "codex", name: "A · Team", kind: "codex" },
    { verdict: "degraded", reason: "x", answer: "" }, Date.now(), options);
  saveState(statePath, state);

  const applied = await syncer.sync(options);
  assert.equal(applied.changed, true);
  assert.deepEqual(calls.at(-1), ["accounts", "alias", "codex", "A · Team", "⚠降智 A · Team"]);
  assert.equal(loadState(statePath).aliases["ref-a"].original, "");

  calls.length = 0;
  assert.equal((await syncer.sync(options)).changed, false);
  assert.equal(calls.length, 0);

  const passed = loadState(statePath);
  recordProbeOutcome(passed, { ref: "ref-a", provider: "codex", name: "A · Team", kind: "codex" },
    { verdict: "passed", reason: "ok", answer: "ok" }, Date.now(), options);
  saveState(statePath, passed);
  assert.equal((await syncer.sync(options)).changed, true);
  assert.deepEqual(calls.at(-1), ["accounts", "alias", "codex", "A · Team", "--clear"]);
  assert.deepEqual(loadState(statePath).aliases, {});
});

test("existing alias is preserved and restored after unblock", async (t) => {
  const calls = [];
  const { statePath, options, syncer } = setup(t, (exe, args, opts, cb) => {
    calls.push(args);
    if (args[2] === "--json") cb(null, JSON.stringify([{ user: "A · Team", alias: "主力号" }]), "");
    else cb(null, "ok", "");
  });
  const state = createEmptyState();
  recordProbeOutcome(state, { ref: "ref-a", kind: "codex", name: "A · Team" },
    { verdict: "degraded", reason: "x", answer: "" }, Date.now(), options);
  saveState(statePath, state);

  await syncer.sync(options);
  assert.deepEqual(calls.at(-1), ["accounts", "alias", "codex", "A · Team", "⚠降智 主力号"]);
  assert.equal(loadState(statePath).aliases["ref-a"].original, "主力号");
  assert.equal(loadState(statePath).aliases["ref-a"].baseName, "主力号");

  const passed = loadState(statePath);
  recordProbeOutcome(passed, { ref: "ref-a", kind: "codex", name: "A · Team" },
    { verdict: "passed", reason: "ok", answer: "ok" }, Date.now(), options);
  saveState(statePath, passed);
  await syncer.sync(options);
  assert.deepEqual(calls.at(-1), ["accounts", "alias", "codex", "A · Team", "主力号"]);
});

test("CLI failure keeps the account pending for the next sync", async (t) => {
  let fail = true;
  const { statePath, options, syncer } = setup(t, (exe, args, opts, cb) => {
    if (args[2] === "--json") cb(null, "[]", "");
    else if (fail) cb(new Error("boom"), "", "boom");
    else cb(null, "ok", "");
  });
  const state = createEmptyState();
  recordProbeOutcome(state, { ref: "ref-a", kind: "codex", name: "A · Team" },
    { verdict: "degraded", reason: "x", answer: "" }, Date.now(), options);
  saveState(statePath, state);

  assert.equal((await syncer.sync(options)).changed, false);
  assert.deepEqual(loadState(statePath).aliases, {});
  fail = false;
  assert.equal((await syncer.sync(options)).changed, true);
  assert.equal(loadState(statePath).aliases["ref-a"].applied, "⚠降智 A · Team");
});

test("repeated degraded runs do not double the prefix and restore the original alias", async (t) => {
  const calls = [];
  const { statePath, options, syncer } = setup(t, (exe, args, opts, cb) => {
    calls.push(args);
    if (args[2] === "--json") cb(null, JSON.stringify([{ user: "A · Team", alias: "⚠降智 主力号" }]), "");
    else cb(null, "ok", "");
  });
  const state = createEmptyState();
  recordProbeOutcome(state, { ref: "ref-a", kind: "codex", name: "A · Team" },
    { verdict: "degraded", reason: "x", answer: "" }, Date.now(), options);
  saveState(statePath, state);
  await syncer.sync(options);
  assert.deepEqual(calls.at(-1), ["accounts", "alias", "codex", "A · Team", "⚠降智 主力号"]);

  const again = loadState(statePath);
  recordProbeOutcome(again, { ref: "ref-a", kind: "codex", name: "A · Team" },
    { verdict: "degraded", reason: "x", answer: "" }, Date.now(), options);
  saveState(statePath, again);
  calls.length = 0;
  await syncer.sync(options);
  assert.equal(calls.filter((a) => a[1] === "alias").length, 0);
  assert.equal(loadState(statePath).aliases["ref-a"].applied, "⚠降智 主力号");
});

test("ref-index hit resolves a blocked account to its real user", async (t) => {
  const calls = [];
  const { statePath, options, syncer } = setup(
    t,
    (exe, args, opts, cb) => {
      calls.push(args);
      if (args[0] === "accounts" && args[2] === "--json") cb(null, "[]", "");
      else cb(null, "ok", "");
    },
    async () => jsonResponse(ACCOUNTS),
  );
  fs.writeFileSync(
    path.join(path.dirname(statePath), "account-ref.key"),
    LIVE_KEY + "\n",
  );
  // The ref the middleware would report for the row above; the probe
  // outcome only knows {ref: ..., kind: codex, name: "ChatGPT"}.
  const ref = computeAccountRef(
    Buffer.from(LIVE_KEY, "hex"),
    "magpie-iqtest",
    "codex",
    "real@example.com · Team",
    "team",
  );
  const state = createEmptyState();
  recordProbeOutcome(state, { ref, provider: "codex", name: "ChatGPT", kind: "codex" },
    { verdict: "degraded", reason: "x", answer: "" }, Date.now(), options);
  saveState(statePath, state);
  const applied = await syncer.sync(options);
  assert.equal(applied.changed, true);
  assert.ok(calls.some((a) => a[1] === "alias" && a[3] === "real@example.com · Team"),
    `alias call should use the real user, got ${JSON.stringify(calls)}`);
  const record = loadState(statePath).aliases[ref];
  assert.equal(record.user, "real@example.com · Team");
  assert.equal(record.original, "");
  assert.equal(record.applied, "⚠降智 real@example.com · Team");
});

test("missing ref-index degrades to the old name fallback with a warn", async (t) => {
  const calls = [];
  const warnings = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iqtest-alias-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const middlewarePath = path.join(dir, "mw.js");
  fs.copyFileSync(path.resolve("iqtest.middleware.js"), middlewarePath);
  const statePath = path.join(dir, "state.json");
  const options = normalizeOptions({ statePath, syncSettleMs: 0, syncAliases: true });
  const logger = { log() {}, warn: (...a) => warnings.push(a.join(" ")), error() {} };
  const syncer = createAliasSyncer({
    middlewarePath,
    logger,
    execFile: (exe, args, opts, cb) => {
      calls.push(args);
      if (args[0] === "accounts" && args[2] === "--json") cb(null, "[]", "");
      else cb(null, "ok", "");
    },
    fetchImpl: async () => jsonResponse(ACCOUNTS),
  });
  // No account-ref.key in dir and the row's user ≠ "ChatGPT", so neither
  // index can resolve the identity: expect the placeholder-name fallback.
  const state = createEmptyState();
  recordProbeOutcome(state, { ref: "orphanref0000000000000000000000ff", provider: "codex", name: "ChatGPT", kind: "codex" },
    { verdict: "degraded", reason: "x", answer: "" }, Date.now(), options);
  saveState(statePath, state);
  const applied = await syncer.sync(options);
  assert.equal(applied.changed, true);
  assert.ok(warnings.some((w) => w.includes("account-ref.key not found")),
    `expected key-missing warn, got ${JSON.stringify(warnings)}`);
  assert.ok(calls.some((a) => a[1] === "alias" && a[3] === "ChatGPT"),
    `fallback should still alias the placeholder name, got ${JSON.stringify(calls)}`);
});
