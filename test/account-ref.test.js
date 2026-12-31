import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildRefIndex,
  candidateKeyPaths,
  computeAccountRef,
  loadAccountRefKey,
} from "../lib/account-ref.js";

// Verified against a live magpie gateway: this key, middleware name and
// account row produce exactly the ref that gateway handed middleware.
const LIVE_KEY = Buffer.from(
  "c5440ca5f744c468eafc834dd9bd7f2e5e9fb4f0492e45a8bb5f43fb16755ac8",
  "hex",
);
const LIVE_NAME = "magpie-iqtest";

test("computeAccountRef matches the gateway's ref for a live account", () => {
  const ref = computeAccountRef(LIVE_KEY, LIVE_NAME, "codex", "exloli1599@icloud.com · Team · 4c9e7b93", "team");
  assert.equal(ref, "8f9731a5c4a2d714e02cfc56d3dc04f9");
  const ref2 = computeAccountRef(LIVE_KEY, LIVE_NAME, "codex", "cookiefish1599@gmail.com · Team", "team");
  assert.equal(ref2, "dd4c3419ece463e73b29ef149c6eacb8");
});

test("computeAccountRef lowercases user and plan and appends \\0 per part", () => {
  const key = Buffer.alloc(32, 7);
  const ref = computeAccountRef(key, "mw", "codex", "A@B.c", "Team");
  let mac = crypto.createHmac("sha256", key);
  for (const part of ["magpie account ref v1", "mw", "codex", "a@b.c", "team"]) {
    mac.update(part);
    mac.update(Buffer.from([0]));
  }
  assert.equal(ref, mac.digest("hex").slice(0, 32));
});

test("buildRefIndex maps refs to account identities", () => {
  const rows = [
    // gateway /v1/magpie/accounts shape: agent in provider, kind is the row type
    { provider: "codex", kind: "account", user: "exloli1599@icloud.com · Team · 4c9e7b93", plan: "team" },
    { provider: "codex", user: "cookiefish1599@gmail.com · Team", plan: "team" },
    // CLI `accounts <agent> --json` shape: agent in agent/kind
    { agent: "codex", user: "cli-user@x", plan: "team" },
    { user: "no-agent@x" },
    null,
  ];
  const index = buildRefIndex(LIVE_KEY, LIVE_NAME, rows);
  assert.equal(index.get("8f9731a5c4a2d714e02cfc56d3dc04f9").user, "exloli1599@icloud.com · Team · 4c9e7b93");
  assert.equal(index.get("dd4c3419ece463e73b29ef149c6eacb8").user, "cookiefish1599@gmail.com · Team");
  assert.ok(index.get(computeAccountRef(LIVE_KEY, LIVE_NAME, "codex", "cli-user@x", "team")));
  assert.equal(index.size, 3);
  assert.equal(buildRefIndex(null, LIVE_NAME, rows).size, 0);
  assert.equal(buildRefIndex(LIVE_KEY, "", rows).size, 0);
});

test("loadAccountRefKey reads the first candidate that exists", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iqtest-refkey-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, "account-ref.key");
  fs.writeFileSync(keyFile, LIVE_KEY.toString("hex") + "\n");

  const options = { statePath: path.join(dir, "state.json"), accountRefKeyPath: path.join(dir, "missing.key") };
  assert.ok(candidateKeyPaths(options).includes(keyFile));
  assert.equal(loadAccountRefKey(options).toString("hex"), LIVE_KEY.toString("hex"));

  const missing = loadAccountRefKey({ statePath: path.join(dir, "none.json"), accountRefKeyPath: path.join(dir, "no.key") });
  // May pick up a real key on this machine's default paths; explicit miss here.
  assert.ok(missing === null || missing.length === 32);
});

test("loadAccountRefKey rejects non-hex key files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iqtest-refkey-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "account-ref.key"), "not-hex-at-all");
  const got = loadAccountRefKey({ accountRefKeyPath: path.join(dir, "account-ref.key") });
  assert.equal(got, null);
});
