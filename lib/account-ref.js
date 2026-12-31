import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Magpie hands middleware only a keyed-hash "ref" per account
// (internal/middleware/account.go accountRef): the first 16 bytes of
// HMAC-SHA256(account-ref.key, "magpie account ref v1\0" + name + "\0" +
// agent + "\0" + lower(user) + "\0" + lower(plan) + "\0") as hex, where
// "name" is the plugin's middleware name (plugin.Name of its spec — the
// package name for npm and git installs). The gateway never tells
// middleware the account's user or email, so to map a ref back to a real
// account we recompute the hash for every account row ourselves, with the
// same key file and middleware name.

const KEY_FILE = "account-ref.key";
const LABEL = "magpie account ref v1";

export function computeAccountRef(key, middlewareName, agent, user, plan) {
  const mac = crypto.createHmac("sha256", key);
  for (const part of [LABEL, middlewareName, agent, String(user || "").toLowerCase(), String(plan || "").toLowerCase()]) {
    mac.update(part);
    mac.update(Buffer.from([0]));
  }
  return mac.digest("hex").slice(0, 32);
}

function readKeyFileSync(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) return null;
    return Buffer.from(raw, "hex");
  } catch {
    return null;
  }
}

/**
 * Where magpie keeps account-ref.key: its own config folder, which is the
 * state file's folder when the state lives there, else the XDG-style
 * default. options.accountRefKeyPath overrides; options.statePath anchors
 * the first candidate.
 */
export function candidateKeyPaths(options = {}) {
  const list = [];
  const explicit = typeof options.accountRefKeyPath === "string" ? options.accountRefKeyPath.trim() : "";
  if (explicit) list.push(explicit);
  const statePath = typeof options.statePath === "string" ? options.statePath.trim() : "";
  if (statePath) list.push(path.join(path.dirname(statePath), KEY_FILE));
  if (process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()) {
    list.push(path.join(process.env.XDG_CONFIG_HOME.trim(), "magpie", KEY_FILE));
  }
  list.push(path.join(os.homedir(), ".config", "magpie", KEY_FILE));
  if (process.platform === "win32" && process.env.APPDATA) {
    list.push(path.join(process.env.APPDATA, "magpie", KEY_FILE));
  }
  return list;
}

/**
 * Read the account-ref.key magpie made. Returns the raw key bytes or null.
 */
export function loadAccountRefKey(options = {}) {
  for (const candidate of candidateKeyPaths(options)) {
    const key = readKeyFileSync(candidate);
    if (key) return key;
  }
  return null;
}

function agentOfRow(row) {
  // /v1/magpie/accounts rows have kind:"account"/"key" (the row type) while
  // the actual agent lives in provider; `accounts <agent> --json` rows put
  // it in agent or kind. The gateway hashes the agent ("codex"), so prefer
  // provider/agent and never fall back to a row-type "kind".
  return String(row.agent || row.provider || row.providerName || row.kind || "");
}

function userOfRow(row) {
  return String(row.user || row.label || "");
}

function planOfRow(row) {
  return String(row.plan || "");
}

/**
 * Build ref -> {agent, user} for every account row, keyed the way the
 * gateway keys them. rows come from /v1/magpie/accounts or
 * `magpie accounts <agent> --json`.
 */
export function buildRefIndex(key, middlewareName, rows) {
  const index = new Map();
  if (!key || !middlewareName || !Array.isArray(rows)) return index;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const agent = agentOfRow(row);
    const user = userOfRow(row);
    if (!agent || !user) continue;
    const ref = computeAccountRef(key, middlewareName, agent, user, planOfRow(row));
    if (!index.has(ref)) index.set(ref, { agent, user });
  }
  return index;
}
