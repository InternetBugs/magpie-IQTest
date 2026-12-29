import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isTargetAccount, normalizeOptions, shouldInspectModel } from "./lib/config.js";
import { createAliasSyncer } from "./lib/alias-sync.js";
import { evaluateAnswer, resolveMethod } from "./lib/methods.js";
import { matchesProbeAccount, PROBE_FIELD, sendProbe } from "./lib/probe.js";
import { computeNextWindow, getDateKey, isAccountDue } from "./lib/schedule.js";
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

const DISCOVERY_INTERVAL_MS = 60_000;
const MIN_PROBE_BUDGET_MS = 2500;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function discoveryFailure(nowMs, options) {
  const retryAtMs = nowMs + options.retryAfterMinutes * 60_000;
  if (options.onProbeError === "defer") {
    const window = computeNextWindow(nowMs, options.schedule, "deferred");
    return { retryAtMs: Math.max(retryAtMs, window.nextCheckAtMs), allow: false };
  }
  return { retryAtMs, allow: options.onProbeError === "allow" };
}

function listDueKnownRefs(state, nowMs, options) {
  const pending = Object.keys(state.pendingRetests).filter((ref) =>
    isTargetAccount(state.pendingRetests[ref], options));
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
  return [...pending, ...deferred, ...other];
}


function markAccountBackoff(state, ref, nowMs, retryAfterMinutes, reason) {
  const entry = state.accounts[ref] || { ...state.pendingRetests[ref], status: "error", blocked: true };
  state.accounts[ref] = entry;
  entry.retryAfterMs = nowMs + retryAfterMinutes * 60_000;
  entry.lastError = String(reason || "no candidates");
}

export function createHooks(deps = {}) {
  const middlewarePath = deps.middlewarePath || DEFAULT_MIDDLEWARE_PATH;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const now = deps.now || (() => Date.now());
  const sleep = deps.sleep || defaultSleep;
  const logger = deps.logger || console;

  const inFlight = new Map();
  const lastScan = new Map();
  const aliasSyncer = createAliasSyncer({
    middlewarePath,
    fetchImpl,
    now,
    logger,
    execFile: deps.execFile,
  });

  async function runProbeCycle(options, probeModel, signal) {
    const startMs = now();
    const todayKey = getDateKey(startMs, options.schedule.timezone);
    const deadlineMs = startMs + options.gatewayTimeoutMs - 2000;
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
    const previousScan = lastScan.get(probeModel);
    const previousFailure = state.discoveryErrors[probeModel];
    const discoveryAllowed = options.discoverNewAccounts &&
      !(previousFailure?.retryAtMs > startMs) &&
      (!previousScan || previousScan.date !== todayKey ||
        previousScan.revision !== state.revision || startMs - previousScan.at >= DISCOVERY_INTERVAL_MS);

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
    const outOfTime = () => deadlineMs - now() < (probesRun === 0 ? 1000 : MIN_PROBE_BUDGET_MS);

    // Phase 1: probe known accounts due for check (deferred accounts first).
    for (const ref of dueKnownRefs) {
      if (probesRun >= options.maxProbesPerRequest) break;
      if (signal?.aborted) break;
      if (outOfTime()) break;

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

      const needsIdentity = res.ok || res.accountMeta;
      if (res.rejectedMarker || (needsIdentity && !matchesProbeAccount(res.accountMeta, options, ref))) {
        logger.warn?.(`[magpie-iqtest] gateway did not confirm requested account ${ref.slice(0, 8)}`);
        markAccountBackoff(state, ref, checkedAtMs, options.retryAfterMinutes, "unconfirmed probe account");
        stateChanged = true;
        probedRefs.push(ref);
        continue;
      }

      if (!res.ok) {
        recordProbeOutcome(
          state,
          state.pendingRetests[ref] || { ref },
          { verdict: "error", reason: res.error, answer: "" },
          checkedAtMs,
          options,
        );
        stateChanged = true;
        probedRefs.push(ref);
        logger.warn?.(`[magpie-iqtest] probe error for ${ref.slice(0, 8)}: ${res.error}`);
        continue;
      }

      const evalResult = evaluateAnswer(res.text, method);
      recordProbeOutcome(state, res.accountMeta, evalResult, checkedAtMs, options);
      stateChanged = true;
      probedRefs.push(res.accountMeta.ref);
      const tag = res.accountMeta.ref.slice(0, 8);
      const status = state.accounts[res.accountMeta.ref]?.status;
      logger.log?.(`[magpie-iqtest] ${tag} -> ${status} (${evalResult.reason})`);
    }

    // Known accounts are handled exclusively by phase 1, including deferred ones.
    let completed = false;
    if (discoveryAllowed) {
      delete state.discoveryErrors[probeModel];
      if (previousFailure) stateChanged = true;
      while (probesRun < options.maxProbesPerRequest) {
        if (signal?.aborted || outOfTime()) break;
        const res = await sendProbe({
          options,
          model: probeModel,
          prompt: method.prompt,
          nonce: crypto.randomUUID(),
          targetRef: "any-due",
          excludeRefs: Object.keys(state.accounts),
          timeoutMs: deadlineMs - now() - options.syncSettleMs,
          signal,
          fetchImpl,
        });
        probesRun += 1;
        const checkedAtMs = now();
        if (res.noCandidates) {
          completed = true;
          if (state.lastDiscoveryDate !== todayKey || stateChanged) {
            state.lastDiscoveryDate = todayKey;
            state.lastDiscoveryAtMs = checkedAtMs;
            stateChanged = true;
          }
          break;
        }
        if (!matchesProbeAccount(res.accountMeta, options) || Object.hasOwn(state.accounts, res.accountMeta.ref)) {
          // With no confirmed identity the policy only applies to unknown accounts on this route.
          state.discoveryErrors[probeModel] = discoveryFailure(checkedAtMs, options);
          stateChanged = true;
          logger.warn?.(`[magpie-iqtest] discovery failed: ${res.error || "unconfirmed probe account"}`);
          break;
        }
        const result = res.ok ? evaluateAnswer(res.text, method) : { verdict: "error", reason: res.error };
        recordProbeOutcome(state, res.accountMeta, result, checkedAtMs, options);
        stateChanged = true;
        probedRefs.push(res.accountMeta.ref);
      }
    }

    if (stateChanged) {
      const saved = await updateState(options.statePath, middlewarePath, (latest) => {
        let changed = false;
        for (const ref of probedRefs) {
          if (!isDeepStrictEqual(latest.accounts[ref], original.accounts[ref])) continue;
          if (!isDeepStrictEqual(latest.pendingRetests[ref], original.pendingRetests[ref])) continue;
          delete latest.pendingRetests[ref];
          latest.accounts[ref] = state.accounts[ref];
          changed = true;
        }
        const failure = state.discoveryErrors[probeModel];
        if (!isDeepStrictEqual(failure, previousFailure) &&
            isDeepStrictEqual(latest.discoveryErrors[probeModel], previousFailure)) {
          if (failure) latest.discoveryErrors[probeModel] = failure;
          else delete latest.discoveryErrors[probeModel];
          for (const [model, entry] of Object.entries(latest.discoveryErrors)) {
            if (entry.retryAtMs <= startMs) delete latest.discoveryErrors[model];
          }
          changed = true;
        }
        if (completed && latest.revision === original.revision) {
          latest.lastDiscoveryAtMs = state.lastDiscoveryAtMs;
          latest.lastDiscoveryDate = state.lastDiscoveryDate;
          changed = true;
        }
        return changed;
      }, now);
      middlewareChanged ||= saved.middlewareChanged;
      state = saved.state;
      // Account aliases are reconciled in the background so the slow CLI never delays requests.
      void aliasSyncer.sync(options);
    }
    if (completed) {
      for (const [model, scan] of lastScan) {
        if (startMs - scan.at >= DISCOVERY_INTERVAL_MS) lastScan.delete(model);
      }
      lastScan.set(probeModel, { at: now(), date: todayKey, revision: state.revision });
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

    if (!inFlight.has(probeModel)) {
      const cycle = runProbeCycle(options, probeModel, ctx?.signal).finally(() => inFlight.delete(probeModel));
      inFlight.set(probeModel, cycle);
    }
    try {
      await inFlight.get(probeModel);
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
