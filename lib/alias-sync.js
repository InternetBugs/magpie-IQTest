import { execFile as nodeExecFile } from "node:child_process";
import { buildRefIndex, loadAccountRefKey } from "./account-ref.js";
import { isTargetAccount } from "./config.js";
import { loadState, updateState } from "./state.js";
import pkg from "../package.json" with { type: "json" };

const CLI_TIMEOUT_MS = 30_000;
const DEFAULT_PREFIX = "⚠降智 ";

function defaultExecFile(file, args, options, callback) {
  nodeExecFile(file, args, options, callback);
}

function runCli(execFileImpl, exe, args) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    try {
      execFileImpl(
        exe,
        args,
        { timeout: CLI_TIMEOUT_MS, windowsHide: true, encoding: "utf8" },
        (err, stdout, stderr) => {
          if (err) {
            finish({ ok: false, error: String(stderr || err.message || err).trim().slice(0, 300) });
            return;
          }
          finish({ ok: true, stdout: String(stdout || ""), stderr: String(stderr || "") });
        },
      );
    } catch (err) {
      finish({ ok: false, error: String(err?.message || err) });
    }
  });
}

function resolveExe(options) {
  const explicit = typeof options.magpieExe === "string" ? options.magpieExe.trim() : "";
  if (explicit) return explicit;
  if (process.env.MAGPIE_EXE && process.env.MAGPIE_EXE.trim()) {
    return process.env.MAGPIE_EXE.trim();
  }
  return "magpie";
}

function isHostEnvironment(options) {
  if (typeof options.magpieExe === "string" && options.magpieExe.trim()) return true;
  return Boolean(
    (process.env.MAGPIE_EXE && process.env.MAGPIE_EXE.trim()) ||
      (process.env.MAGPIE_ADDR && process.env.MAGPIE_ADDR.trim()),
  );
}

function aliasPrefix(options) {
  return typeof options.aliasPrefix === "string" && options.aliasPrefix ? options.aliasPrefix : DEFAULT_PREFIX;
}

export function desiredAlias(originalName, options) {
  return `${aliasPrefix(options)}${originalName || ""}`.trim();
}

function buildAccountIndex(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : payload && Array.isArray(payload.data)
      ? payload.data
      : [];
  const index = new Map();
  const put = (key, row) => {
    if (!key) return;
    const k = String(key).toLowerCase();
    if (!index.has(k)) index.set(k, row);
  };
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (row.id) put(row.id, row);
    if (row.pin) {
      put(row.pin, row);
      const slash = String(row.pin).lastIndexOf("/");
      if (slash >= 0) put(String(row.pin).slice(slash + 1), row);
    }
    if (row.user) put(row.user, row);
    if (row.label) put(row.label, row);
  }
  return index;
}

async function fetchGatewayRows(options, fetchImpl) {
  if (typeof fetchImpl !== "function") return [];
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5000);
  try {
    const res = await fetchImpl(`${options.gatewayUrl}/v1/magpie/accounts`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${options.gatewayKey}`,
        "Accept-Encoding": "identity",
      },
      signal: ctl.signal,
    });
    if (!res.ok) return [];
    const payload = await res.json();
    if (Array.isArray(payload)) return payload;
    return payload && Array.isArray(payload.data) ? payload.data : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function identityFromRow(row) {
  if (!row) return null;
  const agent = String(row.provider || row.providerName || "");
  const user = String(row.user || row.label || "");
  if (!agent || !user) return null;
  return { agent, user };
}

function resolveIdentity(entry, index, refIndex) {
  const ref = String(entry.ref || "");
  if (ref && refIndex && refIndex.size > 0) {
    const byRef = refIndex.get(ref);
    if (byRef) return byRef;
  }
  if (ref) {
    const byRef = identityFromRow(index.get(ref.toLowerCase()));
    if (byRef) return byRef;
  }
  const name = String(entry.name || "");
  if (name) {
    const byName = identityFromRow(index.get(name.toLowerCase()));
    if (byName) return byName;
  }
  const agent = String(entry.kind || entry.provider || "");
  if (!agent || !name) return null;
  return { agent, user: name };
}

async function readCurrentAlias(execFileImpl, exe, agent, user) {
  const res = await runCli(execFileImpl, exe, ["accounts", agent, "--json"]);
  if (!res.ok) return null;
  try {
    const list = JSON.parse(res.stdout);
    if (!Array.isArray(list)) return null;
    const row = list.find(
      (item) => item && typeof item.user === "string" && item.user.toLowerCase() === user.toLowerCase(),
    );
    return row ? String(row.alias || "") : "";
  } catch {
    return null;
  }
}

function collectBlockedRefs(state, options) {
  const refs = new Set();
  for (const [ref, entry] of Object.entries(state.accounts || {})) {
    if (!entry || entry.blocked !== true) continue;
    if (!isTargetAccount(entry, options)) continue;
    refs.add(ref);
  }
  for (const [ref, entry] of Object.entries(state.pendingRetests || {})) {
    if (!entry) continue;
    if (!isTargetAccount(entry, options)) continue;
    refs.add(ref);
  }
  return refs;
}

function accountForRef(state, ref) {
  return (
    (state.accounts && state.accounts[ref]) ||
    (state.pendingRetests && state.pendingRetests[ref]) ||
    { ref }
  );
}

/**
 * Reconcile Magpie account aliases with the deferred/blocked state.
 * Blocked accounts get a prefixed alias (`⚠降智 <name>`) so they stand out in
 * Magpie's quota table; once unblocked the original alias (or no alias) is restored.
 */
export function createAliasSyncer(deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const execFileImpl = deps.execFile || defaultExecFile;
  const injectedExecFile = Boolean(deps.execFile);
  const logger = deps.logger || console;
  const now = deps.now || (() => Date.now());
  const middlewarePath = deps.middlewarePath;
  let chain = Promise.resolve();

  async function reconcile(options) {
    if (options.syncAliases === false) return { changed: false };
    if (!injectedExecFile && !isHostEnvironment(options)) {
      logger.warn?.(
        "[magpie-iqtest] alias sync skipped: no magpie CLI here (set magpieExe or MAGPIE_EXE)",
      );
      return { changed: false };
    }

    const state = loadState(options.statePath);
    const aliases = state.aliases && typeof state.aliases === "object" ? state.aliases : {};
    const blockedRefs = collectBlockedRefs(state, options);

    const toApply = [];
    for (const ref of blockedRefs) {
      const entry = accountForRef(state, ref);
      const applied = aliases[ref];
      const baseName = applied?.original || applied?.baseName || entry.name || "";
      const desired = desiredAlias(baseName, options);
      if (applied && applied.applied === desired) continue;
      toApply.push({ ref, entry, desired, previous: applied });
    }
    const toRestore = Object.entries(aliases)
      .filter(([ref, record]) => record && typeof record === "object" && !blockedRefs.has(ref))
      .map(([ref, record]) => ({ ref, record }));

    if (toApply.length === 0 && toRestore.length === 0) return { changed: false };

    const rows = await fetchGatewayRows(options, fetchImpl);
    const index = buildAccountIndex(rows);
    const middlewareName = options.middlewareName || pkg.name || "magpie-iqtest";
    const refKey = loadAccountRefKey(options);
    if (!refKey) {
      logger.warn?.(
        `[magpie-iqtest] alias sync: account-ref.key not found; ` +
          `blocked accounts may resolve to placeholder identities`,
      );
    }
    const refIndex = refKey ? buildRefIndex(refKey, middlewareName, rows) : new Map();
    const exe = resolveExe(options);
    const updates = {};
    const removals = [];

    for (const item of toApply) {
      const identity =
        item.previous?.agent && item.previous?.user
          ? { agent: item.previous.agent, user: item.previous.user }
          : resolveIdentity(item.entry, index, refIndex);
      if (!identity) {
        logger.warn?.(`[magpie-iqtest] alias sync skipped ${item.ref.slice(0, 8)}: unknown account identity`);
        continue;
      }
      let original = item.previous?.original;
      if (typeof original !== "string") {
        const current = await readCurrentAlias(execFileImpl, exe, identity.agent, identity.user);
        original = current === null ? "" : current;
      }
      const prefix = aliasPrefix(options);
      if (original && prefix && original.startsWith(prefix)) {
        original = original.slice(prefix.length).trim();
      }
      const baseName = original || identity.user;
      const desired = desiredAlias(baseName, options);
      if (original !== desired) {
        const res = await runCli(execFileImpl, exe, [
          "accounts",
          "alias",
          identity.agent,
          identity.user,
          desired,
        ]);
        if (!res.ok) {
          logger.warn?.(
            `[magpie-iqtest] alias sync failed for ${identity.user}: ${res.error || "unknown error"}`,
          );
          continue;
        }
      }
      updates[item.ref] = {
        agent: identity.agent,
        user: identity.user,
        original,
        baseName,
        applied: desired,
        appliedAt: new Date(now()).toISOString(),
      };
    }

    for (const { ref, record } of toRestore) {
      if (!record.agent || !record.user) {
        removals.push(ref);
        continue;
      }
      const args = ["accounts", "alias", record.agent, record.user];
      if (record.original) args.push(record.original);
      else args.push("--clear");
      const res = await runCli(execFileImpl, exe, args);
      if (!res.ok) {
        logger.warn?.(
          `[magpie-iqtest] alias restore failed for ${record.user}: ${res.error || "unknown error"}`,
        );
        continue;
      }
      removals.push(ref);
    }

    if (Object.keys(updates).length === 0 && removals.length === 0) return { changed: false };

    const saved = await updateState(
      options.statePath,
      middlewarePath,
      (latest) => {
        if (!latest.aliases || typeof latest.aliases !== "object") latest.aliases = {};
        let changed = false;
        for (const [ref, record] of Object.entries(updates)) {
          latest.aliases[ref] = record;
          changed = true;
        }
        for (const ref of removals) {
          if (Object.prototype.hasOwnProperty.call(latest.aliases, ref)) {
            delete latest.aliases[ref];
            changed = true;
          }
        }
        return changed;
      },
      now,
    );
    return { changed: true, state: saved.state };
  }

  function sync(options) {
    const run = chain
      .then(() => reconcile(options))
      .catch((err) => {
        logger.warn?.(`[magpie-iqtest] alias sync error: ${String(err?.message || err)}`);
        return { changed: false };
      });
    chain = run;
    return run;
  }

  return { sync };
}
