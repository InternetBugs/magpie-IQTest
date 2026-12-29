import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isTargetAccount, normalizeOptions } from "./config.js";
import { createAliasSyncer } from "./alias-sync.js";
import { evaluateAnswer, resolveMethod } from "./methods.js";
import { matchesProbeAccount, sendProbe } from "./probe.js";
import {
  loadState,
  recordProbeOutcome,
  StateError,
  updateState,
} from "./state.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PAGE_DIR = path.join(ROOT_DIR, "page");
const DEFAULT_MIDDLEWARE_PATH = path.join(ROOT_DIR, "iqtest.middleware.js");

const STATIC_ASSETS = {
  "/": { file: "board.html", type: "text/html; charset=utf-8" },
  "/board.html": { file: "board.html", type: "text/html; charset=utf-8" },
  "/board.js": { file: "board.js", type: "text/javascript; charset=utf-8" },
  "/board.css": { file: "board.css", type: "text/css; charset=utf-8" },
};

function isLoopbackHost(hostHeader) {
  if (!hostHeader) return false;
  const host = String(hostHeader).trim().toLowerCase();
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host);
}

function isAllowedOrigin(originHeader, port) {
  if (!originHeader || originHeader === "null") return true;
  const origin = String(originHeader).trim().toLowerCase();
  if (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`) {
    return true;
  }
  return false;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}

export function parseGatewayModels(payload, providerFilter = "") {
  const rows = payload && Array.isArray(payload.data) ? payload.data : [];
  const filter = String(providerFilter || "").trim().toLowerCase();
  const providerSet = new Set();
  const models = [];
  const seen = new Set();

  for (const item of rows) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
    const id = item.id.trim();
    const slash = id.indexOf("/");
    const prefix = slash > 0 ? id.slice(0, slash) : "";
    const ownedBy = typeof item.owned_by === "string" ? item.owned_by.trim() : "";
    const provider = ownedBy || prefix;
    if (provider) providerSet.add(provider);
    if (prefix) providerSet.add(prefix);

    if (filter) {
      const matchOwned = ownedBy.toLowerCase() === filter;
      const matchPrefix = prefix.toLowerCase() === filter;
      if (!matchOwned && !matchPrefix) continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: slash > 0 ? id.slice(slash + 1) : id,
      provider: provider || "",
    });
  }

  models.sort((a, b) => a.id.localeCompare(b.id));
  return {
    providers: Array.from(providerSet).sort((a, b) => a.localeCompare(b)),
    models,
  };
}

function queueRetest(state, ref) {
  const { kind, provider, name, model } = state.accounts[ref];
  state.pendingRetests[ref] = { ref, kind, provider, name, model };
  delete state.accounts[ref];
}

function sanitizeAccount(entry) {
  return {
    ref: entry.ref || "",
    provider: entry.provider || "",
    name: entry.name || "",
    kind: entry.kind || "",
    model: entry.model || "",
    status: entry.status || "error",
    blocked: entry.blocked === true,
    method: entry.method || "",
    checkedDate: entry.checkedDate || "",
    nextCheckDate: entry.nextCheckDate || "",
    nextCheckAtMs: Number(entry.nextCheckAtMs) || 0,
    checkedAt: entry.checkedAt || "",
    retryAfterMs: Number(entry.retryAfterMs) || 0,
    consecutiveDegraded: Number(entry.consecutiveDegraded) || 0,
    lastAnswer: entry.lastAnswer || "",
    lastReason: entry.lastReason || "",
    lastError: entry.lastError || "",
  };
}

export function buildStatePayload(state, options) {
  let methodInfo = { id: options.method, name: options.method, prompt: "" };
  try {
    const resolved = resolveMethod(options);
    methodInfo = {
      id: resolved.id,
      name: resolved.name,
      prompt: resolved.prompt,
      passFirst: Boolean(resolved.passFirst),
      failPatterns: resolved.failPatterns || [],
      passPatterns: resolved.passPatterns || [],
    };
  } catch (err) {
    methodInfo.error = String(err?.message || err);
  }

  // Old records outside the current target stay on disk, but the board only lists accounts
  // that are still selected. This matches the hooks, which skip non-target accounts.
  const accounts = Object.values(state.accounts || {})
    .filter((item) => item && typeof item === "object" && item.ref && isTargetAccount(item, options))
    .map(sanitizeAccount)
    .sort((a, b) => {
      if (a.blocked !== b.blocked) return a.blocked ? -1 : 1;
      return (a.name || a.provider || a.ref).localeCompare(b.name || b.provider || b.ref);
    });

  return {
    revision: Number(state.revision) || 0,
    updatedAt: state.updatedAt || "",
    lastDiscoveryDate: state.lastDiscoveryDate || "",
    pendingRetestCount: Object.keys(state.pendingRetests).length,
    config: {
      enabled: options.enabled,
      schedule: options.schedule,
      method: methodInfo,
      probeModel: options.probeModel,
      targetKinds: options.targetKinds,
      targetProviders: options.targetProviders,
      onProbeError: options.onProbeError,
      retryAfterMinutes: options.retryAfterMinutes,
    },
    accounts,
  };
}

export function createStatusServer(deps = {}) {
  const options = normalizeOptions(deps.options);
  const pageDir = deps.pageDir || DEFAULT_PAGE_DIR;
  const middlewarePath = deps.middlewarePath || DEFAULT_MIDDLEWARE_PATH;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const now = deps.now || (() => Date.now());
  const logger = deps.logger || console;
  const initialRetryMs = Math.max(0, Number(deps.initialRetryMs ?? 1500));
  const retryIntervalMs = Math.max(10, Number(deps.retryIntervalMs ?? 150));
  const backgroundRetryIntervalMs = Math.max(10, Number(deps.backgroundRetryIntervalMs ?? 500));
  const maxRetryMs = Math.max(initialRetryMs, Number(deps.maxRetryMs ?? 60_000));
  const boardToken = crypto.randomUUID();
  const aliasSyncer = createAliasSyncer({
    middlewarePath,
    fetchImpl,
    now,
    logger,
    execFile: deps.execFile,
  });

  let boundPort = options.boardPort;
  let closed = false;
  let retryTimer = null;
  let cancelWait = null;

  async function mutateState(mutator) {
    const { state } = await updateState(options.statePath, middlewarePath, mutator, now);
    void aliasSyncer.sync(options);
    return state;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLoopbackHost(req.headers.host)) {
        sendJson(res, 403, { error: "loopback host required" });
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, boundPort)) {
        sendJson(res, 403, { error: "origin not allowed" });
        return;
      }

      const url = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
      const pathname = url.pathname;

      // Magpie's sandbox and unrelated sandboxed frames both send Origin: null.
      // Only the board can read the token in its HTML, which is never CORS-enabled.
      if (req.headers.origin === "null" && pathname.startsWith("/api/")) {
        res.setHeader("Access-Control-Allow-Origin", "null");
        res.setHeader("Vary", "Origin");
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "Access-Control-Allow-Methods": "GET, POST",
            "Access-Control-Allow-Headers": "X-IQTest-Token, Content-Type",
            "Access-Control-Max-Age": "600",
          });
          res.end();
          return;
        }
        if (req.headers["x-iqtest-token"] !== boardToken) {
          sendJson(res, 401, { error: "invalid board token" });
          return;
        }
      }

      if (req.method === "GET" && STATIC_ASSETS[pathname]) {
        const asset = STATIC_ASSETS[pathname];
        const filePath = path.join(pageDir, asset.file);
        let content = fs.readFileSync(filePath, "utf8");
        const headers = {
          "Content-Type": asset.type,
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        };
        if (asset.file.endsWith(".html")) {
          content = content.replace("__IQTEST_BOARD_TOKEN__", boardToken);
          headers["Cache-Control"] = "no-store";
          headers["Content-Security-Policy"] =
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors * wails:";
        }
        res.writeHead(200, headers);
        res.end(content);
        return;
      }

      if (req.method === "GET" && pathname === "/api/state") {
        const state = await mutateState();
        sendJson(res, 200, buildStatePayload(state, options));
        return;
      }

      if (req.method === "GET" && pathname === "/api/models") {
        const providerFilter = url.searchParams.get("provider") || "";
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 6000);
        try {
          const upstream = await fetchImpl(`${options.gatewayUrl}/v1/models`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${options.gatewayKey}`,
              "Accept-Encoding": "identity",
            },
            signal: ctl.signal,
          });
          if (!upstream.ok) {
            sendJson(res, 502, {
              error: `gateway /v1/models returned HTTP ${upstream.status}`,
              providers: [],
              models: [],
            });
            return;
          }
          const json = await upstream.json();
          const parsed = parseGatewayModels(json, providerFilter);
          sendJson(res, 200, {
            provider: providerFilter,
            providers: parsed.providers,
            models: parsed.models,
          });
        } catch (err) {
          sendJson(res, 502, {
            error: String(err?.message || err),
            providers: [],
            models: [],
          });
        } finally {
          clearTimeout(timer);
        }
        return;
      }

      if (req.method === "POST" && pathname === "/api/clear-deferred") {
        let cleared = 0;
        const state = await mutateState((draft) => {
          for (const [ref, entry] of Object.entries(draft.accounts || {})) {
            if (entry && entry.blocked === true) {
              queueRetest(draft, ref);
              cleared += 1;
            }
          }
          return cleared > 0;
        });
        sendJson(res, 200, { cleared, state: buildStatePayload(state, options) });
        return;
      }

      const clearMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/clear$/);
      if (req.method === "POST" && clearMatch) {
        const ref = decodeURIComponent(clearMatch[1]);
        let removed = false;
        const state = await mutateState((draft) => {
          if (draft.accounts && Object.prototype.hasOwnProperty.call(draft.accounts, ref)) {
            queueRetest(draft, ref);
            removed = true;
          }
          return removed;
        });
        sendJson(res, removed ? 200 : 404, {
          removed,
          state: buildStatePayload(state, options),
        });
        return;
      }

      const retestMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/retest$/);
      if (req.method === "POST" && retestMatch) {
        const ref = decodeURIComponent(retestMatch[1]);
        const current = loadState(options.statePath);
        const existing = current.accounts && current.accounts[ref];
        if (!existing) {
          sendJson(res, 404, { error: "account not found" });
          return;
        }
        if (!options.enabled || !isTargetAccount(existing, options)) {
          sendJson(res, 409, { error: "请先启用检测并选择该账号所属的供应商。" });
          return;
        }
        let method;
        try {
          method = resolveMethod(options);
        } catch (err) {
          sendJson(res, 400, { error: String(err?.message || err) });
          return;
        }

        const reqBody = await readJsonBody(req).catch(() => ({}));
        const requestedModel = typeof reqBody.model === "string" ? reqBody.model.trim() : "";
        const model = requestedModel || options.probeModel || existing.model || "gpt-5";
        const probeRes = await sendProbe({
          options,
          model,
          prompt: method.prompt,
          nonce: crypto.randomUUID(),
          targetRef: ref,
          excludeRefs: [],
          fetchImpl,
        });

        if ((probeRes.ok || probeRes.accountMeta) && !matchesProbeAccount(probeRes.accountMeta, options, ref)) {
          sendJson(res, 502, { error: "网关未确认目标账号，已丢弃本次重测结果。" });
          return;
        }
        const checkedAtMs = now();
        let evalResult;
        if (!probeRes.ok) {
          evalResult = {
            verdict: "error",
            reason: probeRes.noCandidates
              ? "account currently unavailable in gateway"
              : probeRes.error || "probe failed",
            answer: "",
          };
        } else {
          evalResult = evaluateAnswer(probeRes.text, method);
        }

        const accountMeta = probeRes.accountMeta || { ref, model };

        let applied = false;
        const state = await mutateState((draft) => {
          if (!isDeepStrictEqual(draft.accounts[ref], existing)) return false;
          recordProbeOutcome(draft, accountMeta, evalResult, checkedAtMs, options);
          applied = true;
          return true;
        });
        if (!applied) {
          sendJson(res, 409, { error: "该账号在重测期间已更新，请刷新后重试。" });
          return;
        }

        sendJson(res, 200, {
          result: evalResult,
          state: buildStatePayload(state, options),
        });
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      logger.error?.(`[magpie-iqtest] status server error: ${String(err?.message || err)}`);
      if (err instanceof StateError) sendJson(res, 503, { error: err.message });
      else sendJson(res, 500, { error: "internal server error" });
    }
  });

  function waitRetry(ms, unref = false) {
    return new Promise((resolve) => {
      if (closed) {
        resolve(false);
        return;
      }
      const finish = (ok) => {
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        cancelWait = null;
        resolve(ok);
      };
      cancelWait = () => finish(false);
      retryTimer = setTimeout(() => finish(true), ms);
      if (unref) retryTimer.unref?.();
    });
  }

  function tryBindOnce(port) {
    return new Promise((resolve) => {
      if (closed) {
        resolve({ started: false, port, reason: "CLOSED" });
        return;
      }
      const onError = (err) => {
        server.off("listening", onListening);
        resolve({
          started: false,
          port,
          code: err?.code || "",
          reason: String(err?.code || err?.message || err),
        });
      };
      const onListening = () => {
        server.off("error", onError);
        if (closed) {
          server.close(() => resolve({ started: false, port, reason: "CLOSED" }));
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
          return;
        }
        const addr = server.address();
        boundPort = addr && typeof addr === "object" ? addr.port : port;
        resolve({ started: true, port: boundPort });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    });
  }

  async function retryBindInBackground(port, maxDeadline) {
    while (!closed && !server.listening) {
      const remaining = maxDeadline - Date.now();
      if (remaining <= 0) {
        logger.warn?.(
          `[magpie-iqtest] status board port ${port} still in use after ${maxRetryMs}ms; keeping existing listener`,
        );
        return;
      }
      const ok = await waitRetry(Math.min(backgroundRetryIntervalMs, remaining), true);
      if (!ok || closed || server.listening) return;
      const attempt = await tryBindOnce(port);
      if (attempt.started) {
        logger.log?.(
          `[magpie-iqtest] status board listening on 127.0.0.1:${attempt.port} after port handoff`,
        );
        return;
      }
      if (attempt.code !== "EADDRINUSE") {
        if (!closed) {
          logger.warn?.(
            `[magpie-iqtest] status board failed to bind port ${port}: ${attempt.reason}`,
          );
        }
        return;
      }
    }
  }

  async function start(port = options.boardPort) {
    const first = await tryBindOnce(port);
    if (first.started || closed) {
      return first.started ? { started: true, port: first.port } : { started: false, port, reason: "CLOSED" };
    }
    if (first.code !== "EADDRINUSE" || port === 0) {
      logger.warn?.(
        `[magpie-iqtest] status board failed to bind port ${port}: ${first.reason}`,
      );
      return { started: false, port, reason: first.reason };
    }

    const startedAt = Date.now();
    const initialDeadline = startedAt + initialRetryMs;
    const maxDeadline = startedAt + maxRetryMs;

    while (!closed && Date.now() < initialDeadline) {
      const delay = Math.min(retryIntervalMs, Math.max(1, initialDeadline - Date.now()));
      const ok = await waitRetry(delay, false);
      if (!ok || closed) {
        return { started: false, port, reason: "CLOSED" };
      }
      const attempt = await tryBindOnce(port);
      if (attempt.started) {
        logger.log?.(
          `[magpie-iqtest] status board listening on 127.0.0.1:${attempt.port} after port handoff`,
        );
        return { started: true, port: attempt.port };
      }
      if (attempt.code !== "EADDRINUSE") {
        logger.warn?.(
          `[magpie-iqtest] status board failed to bind port ${port}: ${attempt.reason}`,
        );
        return { started: false, port, reason: attempt.reason };
      }
    }

    if (!closed && Date.now() < maxDeadline) {
      logger.warn?.(
        `[magpie-iqtest] status board port ${port} in use; retrying in background until previous host exits`,
      );
      void retryBindInBackground(port, maxDeadline);
      return { started: false, pending: true, port, reason: "EADDRINUSE" };
    }

    logger.warn?.(
      `[magpie-iqtest] status board port ${port} already in use; keeping existing listener`,
    );
    return { started: false, port, reason: "EADDRINUSE" };
  }

  function close() {
    closed = true;
    if (cancelWait) cancelWait();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    return new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
  }

  return { server, start, close };
}
