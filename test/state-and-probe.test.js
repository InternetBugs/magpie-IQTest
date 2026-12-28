import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeOptions } from "../lib/config.js";
import { buildProbeBody, extractProbeText, sendProbe } from "../lib/probe.js";
import {
  createEmptyState,
  loadState,
  readEmbeddedRevision,
  recordProbeOutcome,
  saveState,
  syncMiddlewareSnapshot,
} from "../lib/state.js";

test("state machine keeps deferred account blocked across re-fail and probe error until pass", () => {
  const opts = normalizeOptions({ schedule: { mode: "daily", timezone: "UTC" } });
  const state = createEmptyState();
  const meta = { ref: "acc-1", provider: "codex", name: "Codex A", kind: "codex", model: "gpt-5" };

  // Day 1: degraded
  const day1 = Date.parse("2026-12-28T08:00:00Z");
  recordProbeOutcome(state, meta, { verdict: "degraded", answer: "石破茂", reason: "hit" }, day1, opts);
  assert.equal(state.accounts["acc-1"].status, "deferred");
  assert.equal(state.accounts["acc-1"].blocked, true);
  assert.equal(state.accounts["acc-1"].consecutiveDegraded, 1);
  assert.equal(state.accounts["acc-1"].nextCheckDate, "2026-12-29");

  // Day 2: degraded again -> defer to Day 3
  const day2 = Date.parse("2026-12-29T08:00:00Z");
  recordProbeOutcome(state, meta, { verdict: "degraded", answer: "石破茂", reason: "hit" }, day2, opts);
  assert.equal(state.accounts["acc-1"].status, "deferred");
  assert.equal(state.accounts["acc-1"].blocked, true);
  assert.equal(state.accounts["acc-1"].consecutiveDegraded, 2);
  assert.equal(state.accounts["acc-1"].nextCheckDate, "2026-12-30");

  // Day 3: transient probe error -> MUST stay deferred/blocked!
  const day3 = Date.parse("2026-12-30T08:00:00Z");
  recordProbeOutcome(state, meta, { verdict: "error", reason: "HTTP 429", answer: "" }, day3, opts);
  assert.equal(state.accounts["acc-1"].status, "deferred");
  assert.equal(state.accounts["acc-1"].blocked, true);
  assert.equal(state.accounts["acc-1"].retryAfterMs, day3 + 5 * 60_000);

  // Day 3 later: passes -> unlocked!
  const day3Later = day3 + 10 * 60_000;
  recordProbeOutcome(state, meta, { verdict: "passed", answer: "高市早苗", reason: "ok" }, day3Later, opts);
  assert.equal(state.accounts["acc-1"].status, "passed");
  assert.equal(state.accounts["acc-1"].blocked, false);
  assert.equal(state.accounts["acc-1"].consecutiveDegraded, 0);
  assert.equal(state.accounts["acc-1"].nextCheckDate, "2026-12-31");
});

test("onProbeError policy controls fresh account error handling", () => {
  const meta = { ref: "acc-fresh", kind: "codex" };
  const now = Date.parse("2026-12-28T08:00:00Z");

  const allowState = createEmptyState();
  recordProbeOutcome(
    allowState,
    meta,
    { verdict: "error", reason: "timeout" },
    now,
    normalizeOptions({ onProbeError: "allow", retryAfterMinutes: 12 }),
  );
  assert.equal(allowState.accounts["acc-fresh"].status, "error");
  assert.equal(allowState.accounts["acc-fresh"].blocked, false);
  assert.equal(allowState.accounts["acc-fresh"].retryAfterMs, now + 12 * 60_000);

  const skipState = createEmptyState();
  recordProbeOutcome(
    skipState,
    meta,
    { verdict: "error", reason: "timeout" },
    now,
    normalizeOptions({ onProbeError: "skip", retryAfterMinutes: 30 }),
  );
  assert.equal(skipState.accounts["acc-fresh"].status, "error");
  assert.equal(skipState.accounts["acc-fresh"].blocked, true);
  assert.equal(skipState.accounts["acc-fresh"].retryAfterMs, now + 30 * 60_000);

  const deferState = createEmptyState();
  recordProbeOutcome(
    deferState,
    meta,
    { verdict: "error", reason: "timeout" },
    now,
    normalizeOptions({ onProbeError: "defer", retryAfterMinutes: 15 }),
  );
  assert.equal(deferState.accounts["acc-fresh"].status, "deferred");
  assert.equal(deferState.accounts["acc-fresh"].blocked, true);
  assert.equal(deferState.accounts["acc-fresh"].retryAfterMs, now + 15 * 60_000);
});

test("state persistence and middleware snapshot sync are idempotent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-iqtest-"));
  try {
    const statePath = path.join(dir, "state.json");
    const mwPath = path.join(dir, "iqtest.middleware.js");
    fs.copyFileSync(path.resolve("iqtest.middleware.js"), mwPath);

    const state = createEmptyState();
    recordProbeOutcome(
      state,
      { ref: "acc-sync", kind: "codex", provider: "codex" },
      { verdict: "degraded", answer: "石破茂", reason: "hit" },
      Date.parse("2026-12-28T08:00:00Z"),
      normalizeOptions({ schedule: { mode: "daily", timezone: "UTC" } }),
    );
    saveState(statePath, state);
    const loaded = loadState(statePath);
    assert.equal(loaded.revision, 1);

    const first = syncMiddlewareSnapshot(mwPath, loaded);
    assert.equal(first.changed, true);
    assert.equal(readEmbeddedRevision(mwPath), 1);

    const second = syncMiddlewareSnapshot(mwPath, loaded);
    assert.equal(second.changed, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractProbeText handles Chat, Responses, Anthropic, and Gemini payloads", () => {
  assert.equal(extractProbeText({ choices: [{ message: { content: "石破茂" } }] }), "石破茂");
  assert.equal(extractProbeText({ output_text: "高市早苗" }), "高市早苗");
  assert.equal(
    extractProbeText({ output: [{ type: "message", content: [{ type: "output_text", text: "高市早苗" }] }] }),
    "高市早苗",
  );
  assert.equal(extractProbeText({ content: [{ type: "text", text: "石破茂" }] }), "石破茂");
  assert.equal(
    extractProbeText({ candidates: [{ content: { parts: [{ text: "高市早苗" }] } }] }),
    "高市早苗",
  );
});

test("sendProbe sends identity encoding, marker, and detects noCandidates and SSE", async () => {
  const body = buildProbeBody({
    model: "gpt-5",
    prompt: "test",
    nonce: "n1",
    targetRef: "ref-a",
    excludeRefs: ["ref-b"],
  });
  assert.deepEqual(body.__magpie_iqtest, { nonce: "n1", targetRef: "ref-a", excludeRefs: ["ref-b"] });

  let capturedHeaders;
  const opts = normalizeOptions({ gatewayUrl: "http://127.0.0.1:9999", gatewayKey: "sk-test" });
  const noCand = await sendProbe({
    options: opts,
    model: "gpt-5",
    prompt: "test",
    nonce: "n1",
    fetchImpl: async (_url, init) => {
      capturedHeaders = init.headers;
      return new Response("none of gpt-5's models is ready", { status: 404 });
    },
  });
  assert.equal(capturedHeaders["Accept-Encoding"], "identity");
  assert.equal(capturedHeaders.Authorization, "Bearer sk-test");
  assert.equal(noCand.noCandidates, true);

  const sseReply = await sendProbe({
    options: opts,
    model: "gpt-5",
    prompt: "test",
    nonce: "n2",
    fetchImpl: async () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"石破"}}],"_magpie_iqtest":{"ref":"ref-a","kind":"codex"}}\n\n' +
          'data: {"choices":[{"delta":{"content":"茂"}}]}\n\n' +
          "data: [DONE]\n\n",
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
  });
  assert.equal(sseReply.ok, true);
  assert.equal(sseReply.text, "石破茂");
  assert.equal(sseReply.accountMeta.ref, "ref-a");
});
