import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAliasSyncer, desiredAlias } from "../lib/alias-sync.js";
import { normalizeOptions } from "../lib/config.js";
import { createEmptyState, loadState, recordProbeOutcome, saveState } from "../lib/state.js";

function setup(t, execFile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iqtest-alias-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const middlewarePath = path.join(dir, "mw.js");
  fs.copyFileSync(path.resolve("iqtest.middleware.js"), middlewarePath);
  const statePath = path.join(dir, "state.json");
  const options = normalizeOptions({ statePath, syncSettleMs: 0, syncAliases: true });
  const logger = { log() {}, warn() {}, error() {} };
  const syncer = createAliasSyncer({ middlewarePath, logger, execFile, fetchImpl: async () => {
    throw new Error("gateway offline");
  } });
  return { statePath, middlewarePath, options, syncer };
}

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
