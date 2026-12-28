import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isTargetAccount, normalizeOptions, shouldInspectModel } from "./lib/config.js";
import { evaluateAnswer, resolveMethod } from "./lib/methods.js";
import { PROBE_FIELD, sendProbe } from "./lib/probe.js";
import { getDateKey, isAccountDue } from "./lib/schedule.js";
import {
  loadState,
  readEmbeddedRevision,
  recordProbeOutcome,
  updateState,
} from "./lib/state.js";

const DEFAULT_MIDDLEWARE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "iqtest.middleware.js",
);

const DISCOVERY_ERROR_BACKOFF_MS = 60_000;
const MIN_PROBE_BUDGET_MS = 2500;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldRunDiscovery(state, nowMs, todayKey, options) {
  if (!options.discoverNewAccounts) return false;
  if (Object.keys(state.accounts || {}).length === 0) return true;
  if (options.schedule.mode === "interval") {
    const intervalMs = options.schedule.intervalMinutes * 60_000;
    return nowMs - (Number(state.lastDiscoveryAtMs) || 0) >= intervalMs;
  }
  return state.lastDiscoveryDate !== todayKey;
}

function listDueKnownRefs(state, nowMs, options) {
  const deferred = [];
  const other = [];
  for (const [ref, entry] of Object.entries(state.accounts || {})) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.kind || entry.provider || entry.name) {
      if (!isTargetAccount(entry, options)) continue;
    }
    if (!isAccountDue(entry, nowMs, options.schedule)) continue;
    if (entry.status === "deferred") deferred.push(ref);
    else other.push(ref);
  }
  return [...deferred, ...other];
}

function collectSkipRefs(state, nowMs, options, extraExcluded = []) {
  const set = new Set(extraExcluded);
  for (const [ref, entry] of Object.entries(state.accounts || {})) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.status === "passed" && !isAccountDue(entry, nowMs, options.schedule)) {
      set.add(ref);
    } else if (entry.retryAfterMs && nowMs < Number(entry.retryAfterMs)) {
      set.add(ref);
    }
  }
  return Array.from(set);
}

function markAccountBackoff(state, ref, nowMs, retryAfterMinutes, reason) {
  const entry = state.accounts[ref];
  if (!entry || typeof entry !== "object") return;
  entry.retryAfterMs = nowMs + retryAfterMinutes * 60_000;
  entry.lastError = String(reason || "no candidates");
  state.revision = (Number(state.revision) || 0) + 1;
  state.updatedAt = new Date(nowMs).toISOString();
}

export function createHooks(deps = {}) {
  const middlewarePath = deps.middlewarePath || DEFAULT_MIDDLEWARE_PATH;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const now = deps.now || (() => Date.now());
  const sleep = deps.sleep || defaultSleep;
  const logger = deps.logger || console;

  let inFlight = null;
  let lastDiscoveryErrorAtMs = 0;
  let warnedNoMiddleware = false;

  async function runProbeCycle(options, probeModel, signal) {
    const startMs = now();
    const todayKey = getDateKey(startMs, options.schedule.timezone);
    const deadlineMs = startMs + Math.max(2000, options.gatewayTimeoutMs - 2000);
    let state = loadState(options.statePath);
    let middlewareChanged = false;
    if (readEmbeddedRevision(middlewarePath) !== state.revision) {
      ({ state, middlewareChanged } = await updateState(options.statePath, middlewarePath));
    }
    let method;
    try {
      method = resolveMethod(options);
    } catch (err) {
      logger.error?.(`[magpie-iqtest] invalid method config: ${String(err?.message || err)}`);
      return;
    }

    let stateChanged = false;

    const dueKnownRefs = listDueKnownRefs(state, startMs, options);
    const discoveryAllowed =
      shouldRunDiscovery(state, startMs, todayKey, options) &&
      startMs - lastDiscoveryErrorAtMs >= DISCOVERY_ERROR_BACKOFF_MS;

    if (dueKnownRefs.length === 0 && !discoveryAllowed) {
      if (middlewareChanged && options.syncSettleMs > 0) {
        const waitMs = Math.min(options.syncSettleMs, Math.max(0, deadlineMs - now()));
        if (waitMs > 0) await sleep(waitMs);
      }
      return;
    }

    const original = structuredClone(state);
    const probedRefs = [];
    let probesRun = 0;

    // Phase 1: probe known accounts due for check (deferred accounts first).
    for (const ref of dueKnownRefs) {
      if (probesRun >= options.maxProbesPerRequest) break;
      if (signal?.aborted) break;
      if (deadlineMs - now() < MIN_PROBE_BUDGET_MS) break;

      const nonce = crypto.randomUUID();
      const res = await sendProbe({
        options,
        model: probeModel,
        prompt: method.prompt,
        nonce,
        targetRef: ref,
        excludeRefs: [],
        timeoutMs: deadlineMs - now() - options.syncSettleMs,
        signal,
        fetchImpl,
      });
      probesRun += 1;
      const checkedAtMs = now();

      if (res.noCandidates) {
        markAccountBackoff(state, ref, checkedAtMs, options.retryAfterMinutes, "account unavailable");
        stateChanged = true;
        probedRefs.push(ref);
        continue;
      }

      if (res.rejectedMarker) {
        if (!warnedNoMiddleware) {
          warnedNoMiddleware = true;
          logger.warn?.(
            "[magpie-iqtest] gateway rejected probe marker; ensure iqtest.middleware.js is enabled",
          );
        }
        lastDiscoveryErrorAtMs = checkedAtMs;
        break;
      }

      if (!res.ok) {
        recordProbeOutcome(
          state,
          { ref },
          { verdict: "error", reason: res.error, answer: "" },
          checkedAtMs,
          options,
        );
        stateChanged = true;
        probedRefs.push(ref);
        logger.warn?.(`[magpie-iqtest] probe error for ${ref.slice(0, 8)}: ${res.error}`);
        continue;
      }

      if (!res.accountMeta || !res.accountMeta.ref) {
        if (!warnedNoMiddleware) {
          warnedNoMiddleware = true;
          logger.warn?.(
            "[magpie-iqtest] probe reply missing account metadata; middleware may be disabled or bypassed",
          );
        }
        lastDiscoveryErrorAtMs = checkedAtMs;
        break;
      }

      const evalResult = evaluateAnswer(res.text, method);
      recordProbeOutcome(state, res.accountMeta, evalResult, checkedAtMs, options);
      stateChanged = true;
      probedRefs.push(res.accountMeta.ref);
      const tag = res.accountMeta.ref.slice(0, 8);
      const status = state.accounts[res.accountMeta.ref]?.status;
      logger.log?.(`[magpie-iqtest] ${tag} -> ${status} (${evalResult.reason})`);
    }

    // Phase 2: discover and probe any previously unseen target accounts.
    if (discoveryAllowed && probesRun < options.maxProbesPerRequest) {
      let allDiscovered = false;
      while (probesRun < options.maxProbesPerRequest) {
        if (signal?.aborted) break;
        if (deadlineMs - now() < MIN_PROBE_BUDGET_MS) break;

        const excludeRefs = collectSkipRefs(state, now(), options, probedRefs);
        const nonce = crypto.randomUUID();
        const res = await sendProbe({
          options,
          model: probeModel,
          prompt: method.prompt,
          nonce,
          targetRef: "any-due",
          excludeRefs,
          timeoutMs: deadlineMs - now() - options.syncSettleMs,
          signal,
          fetchImpl,
        });
        probesRun += 1;
        const checkedAtMs = now();

        if (res.noCandidates) {
          allDiscovered = true;
          break;
        }

        if (res.rejectedMarker || (res.ok && (!res.accountMeta || !res.accountMeta.ref))) {
          if (!warnedNoMiddleware) {
            warnedNoMiddleware = true;
            logger.warn?.(
              "[magpie-iqtest] middleware did not intercept probe; skipping account-level gating",
            );
          }
          allDiscovered = true;
          lastDiscoveryErrorAtMs = checkedAtMs;
          break;
        }

        if (!res.ok) {
          lastDiscoveryErrorAtMs = checkedAtMs;
          logger.warn?.(`[magpie-iqtest] discovery probe failed: ${res.error}`);
          break;
        }

        const evalResult = evaluateAnswer(res.text, method);
        recordProbeOutcome(state, res.accountMeta, evalResult, checkedAtMs, options);
        stateChanged = true;
        probedRefs.push(res.accountMeta.ref);
        const tag = res.accountMeta.ref.slice(0, 8);
        const status = state.accounts[res.accountMeta.ref]?.status;
        logger.log?.(`[magpie-iqtest] discovered ${tag} -> ${status} (${evalResult.reason})`);
      }

      if (allDiscovered) {
        state.lastDiscoveryDate = todayKey;
        state.lastDiscoveryAtMs = now();
        state.revision = (Number(state.revision) || 0) + 1;
        state.updatedAt = new Date(state.lastDiscoveryAtMs).toISOString();
        stateChanged = true;
      }
    }

    if (stateChanged) {
      const saved = await updateState(options.statePath, middlewarePath, (latest) => {
        let changed = false;
        for (const ref of probedRefs) {
          if (!isDeepStrictEqual(latest.accounts[ref], original.accounts[ref])) continue;
          latest.accounts[ref] = state.accounts[ref];
          changed = true;
        }
        if (state.lastDiscoveryAtMs !== original.lastDiscoveryAtMs && latest.revision === original.revision) {
          latest.lastDiscoveryAtMs = state.lastDiscoveryAtMs;
          latest.lastDiscoveryDate = state.lastDiscoveryDate;
          changed = true;
        }
        return changed;
      }, now);
      middlewareChanged ||= saved.middlewareChanged;
    }

    if (middlewareChanged && options.syncSettleMs > 0) {
      const waitMs = Math.min(options.syncSettleMs, Math.max(0, deadlineMs - now()));
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }
  }

  async function onRequest(body, ctx) {
    // Anti-recursion: never probe our own probe requests.
    if (body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, PROBE_FIELD)) {
      return undefined;
    }

    const options = normalizeOptions(ctx && ctx.options);
    if (!options.enabled) return undefined;

    const model =
      (ctx && typeof ctx.model === "string" && ctx.model) ||
      (body && typeof body.model === "string" ? body.model : "");
    if (!shouldInspectModel(model, options)) return undefined;

    const probeModel = options.probeModel || model;
    if (!probeModel) return undefined;

    if (!inFlight) {
      inFlight = runProbeCycle(options, probeModel, ctx?.signal).finally(() => {
        inFlight = null;
      });
    }

    try {
      await inFlight;
    } catch (err) {
      logger.error?.(`[magpie-iqtest] ${err.message}`);
      // Only synchronous middleware can reject a request in Magpie.
      return { ...body, __magpie_iqtest_unavailable: true };
    }
    return undefined;
  }

  return { onRequest };
}

const defaultHooks = createHooks();

export const onRequest = defaultHooks.onRequest;
