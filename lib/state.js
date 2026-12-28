import fs from "node:fs";
import path from "node:path";
import { computeNextWindow } from "./schedule.js";

export const STATE_BEGIN_MARKER = "// __MAGPIE_IQTEST_STATE_BEGIN__";
export const STATE_END_MARKER = "// __MAGPIE_IQTEST_STATE_END__";

function truncate(text, maxLen = 300) {
  const s = String(text || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}…`;
}

export function createEmptyState() {
  return {
    version: 1,
    revision: 0,
    updatedAt: "",
    lastDiscoveryDate: "",
    lastDiscoveryAtMs: 0,
    accounts: {},
  };
}

export function loadState(statePath) {
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return createEmptyState();
    return {
      version: 1,
      revision: Number.isInteger(parsed.revision) ? parsed.revision : 0,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      lastDiscoveryDate:
        typeof parsed.lastDiscoveryDate === "string" ? parsed.lastDiscoveryDate : "",
      lastDiscoveryAtMs: Number(parsed.lastDiscoveryAtMs) || 0,
      accounts:
        parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
    };
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return createEmptyState();
    }
    return createEmptyState();
  }
}

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.copyFileSync(tmpPath, filePath);
      fs.unlinkSync(tmpPath);
    } catch {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure after write error.
      }
      throw err;
    }
  }
}

export function saveState(statePath, state) {
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  atomicWriteFile(statePath, serialized);
}

export function recordProbeOutcome(state, accountMeta, result, nowMs, options) {
  const ref = accountMeta && typeof accountMeta.ref === "string" ? accountMeta.ref.trim() : "";
  if (!ref) return state;

  const prev =
    state.accounts && typeof state.accounts[ref] === "object" ? state.accounts[ref] : null;
  const checkedAt = new Date(nowMs).toISOString();
  const base = {
    ref,
    provider: accountMeta.provider || prev?.provider || "",
    name: accountMeta.name || prev?.name || "",
    kind: accountMeta.kind || prev?.kind || "",
    model: accountMeta.model || prev?.model || "",
    method: options.method,
    checkedAt,
  };

  let nextEntry;
  if (result.verdict === "passed") {
    const win = computeNextWindow(nowMs, options.schedule, "passed");
    nextEntry = {
      ...base,
      status: "passed",
      blocked: false,
      checkedDate: win.checkedDate,
      nextCheckDate: win.nextCheckDate,
      nextCheckAtMs: win.nextCheckAtMs,
      retryAfterMs: 0,
      consecutiveDegraded: 0,
      lastAnswer: truncate(result.answer),
      lastReason: truncate(result.reason),
      lastError: "",
    };
  } else if (result.verdict === "degraded") {
    const win = computeNextWindow(nowMs, options.schedule, "deferred");
    nextEntry = {
      ...base,
      status: "deferred",
      blocked: true,
      checkedDate: win.checkedDate,
      nextCheckDate: win.nextCheckDate,
      nextCheckAtMs: win.nextCheckAtMs,
      retryAfterMs: 0,
      consecutiveDegraded: (Number(prev?.consecutiveDegraded) || 0) + 1,
      lastAnswer: truncate(result.answer),
      lastReason: truncate(result.reason),
      lastError: "",
    };
  } else {
    const retryAfterMs = nowMs + options.retryAfterMinutes * 60_000;
    const errText = truncate(result.reason || result.error || "probe error");
    // A previously deferred account must pass a probe before it can be unblocked.
    if (prev && prev.status === "deferred") {
      nextEntry = {
        ...prev,
        ...base,
        status: "deferred",
        blocked: true,
        retryAfterMs,
        lastError: errText,
      };
    } else if (options.onProbeError === "defer") {
      const win = computeNextWindow(nowMs, options.schedule, "deferred");
      nextEntry = {
        ...base,
        status: "deferred",
        blocked: true,
        checkedDate: win.checkedDate,
        nextCheckDate: win.nextCheckDate,
        nextCheckAtMs: win.nextCheckAtMs,
        retryAfterMs,
        consecutiveDegraded: (Number(prev?.consecutiveDegraded) || 0) + 1,
        lastAnswer: truncate(result.answer),
        lastReason: errText,
        lastError: errText,
      };
    } else {
      nextEntry = {
        ...base,
        status: "error",
        blocked: options.onProbeError === "skip",
        checkedDate: prev?.checkedDate || "",
        nextCheckDate: prev?.nextCheckDate || "",
        nextCheckAtMs: prev?.nextCheckAtMs || 0,
        retryAfterMs,
        consecutiveDegraded: Number(prev?.consecutiveDegraded) || 0,
        lastAnswer: truncate(result.answer),
        lastReason: errText,
        lastError: errText,
      };
    }
  }

  state.accounts[ref] = nextEntry;
  state.revision = (Number(state.revision) || 0) + 1;
  state.updatedAt = checkedAt;
  return state;
}

export function buildMiddlewareSnapshot(state) {
  const accounts = {};
  for (const [ref, entry] of Object.entries(state.accounts || {})) {
    if (!entry || typeof entry !== "object") continue;
    accounts[ref] = {
      status: entry.status || "error",
      blocked: entry.blocked === true,
      checkedDate: entry.checkedDate || "",
      nextCheckDate: entry.nextCheckDate || "",
      nextCheckAtMs: Number(entry.nextCheckAtMs) || 0,
      retryAfterMs: Number(entry.retryAfterMs) || 0,
    };
  }
  return {
    revision: Number(state.revision) || 0,
    updatedAtMs: state.updatedAt ? Date.parse(state.updatedAt) || 0 : 0,
    accounts,
  };
}

export function patchMiddlewareSource(source, snapshot) {
  const startIdx = source.indexOf(STATE_BEGIN_MARKER);
  const endIdx = source.indexOf(STATE_END_MARKER);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    throw new Error("middleware state markers not found");
  }
  const before = source.slice(0, startIdx);
  const after = source.slice(endIdx + STATE_END_MARKER.length);
  const block = [
    STATE_BEGIN_MARKER,
    `const EMBEDDED_STATE = ${JSON.stringify(snapshot)};`,
    STATE_END_MARKER,
  ].join("\n");
  return `${before}${block}${after}`;
}

export function readEmbeddedRevision(middlewarePath) {
  try {
    const source = fs.readFileSync(middlewarePath, "utf8");
    const match = source.match(/const EMBEDDED_STATE = (\{[\s\S]*?\});/);
    if (!match) return -1;
    const parsed = JSON.parse(match[1]);
    return Number.isInteger(parsed.revision) ? parsed.revision : -1;
  } catch {
    return -1;
  }
}

export function syncMiddlewareSnapshot(middlewarePath, state) {
  const snapshot = buildMiddlewareSnapshot(state);
  const current = fs.readFileSync(middlewarePath, "utf8");
  const next = patchMiddlewareSource(current, snapshot);
  if (next === current) {
    return { changed: false, snapshot };
  }
  atomicWriteFile(middlewarePath, next);
  return { changed: true, snapshot };
}
