// Self-contained Magpie gateway middleware (runs in moejs).
// Do not add external imports; Magpie only allows relative files under the plugin directory.

// __MAGPIE_IQTEST_STATE_BEGIN__
const EMBEDDED_STATE = {"revision":0,"updatedAtMs":0,"accounts":{}};
// __MAGPIE_IQTEST_STATE_END__

const PROBE_FIELD = "__magpie_iqtest";
const PROBE_REPLY_FIELD = "_magpie_iqtest";

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeTargetKinds(options) {
  if (!options || !Array.isArray(options.targetKinds)) {
    return ["codex"];
  }
  const out = [];
  for (let i = 0; i < options.targetKinds.length; i++) {
    const item = options.targetKinds[i];
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim().toLowerCase());
    }
  }
  return out;
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    }
  }
  return out;
}

function isTargetAccount(account, options) {
  if (!account || typeof account !== "object") return false;
  const kinds = normalizeTargetKinds(options);
  const kind = typeof account.kind === "string" ? account.kind.toLowerCase() : "";
  if (kind && kinds.indexOf(kind) !== -1) {
    return true;
  }
  const providers = normalizeStringList(options && options.targetProviders);
  if (providers.length > 0) {
    const provider = typeof account.provider === "string" ? account.provider : "";
    const name = typeof account.name === "string" ? account.name : "";
    if (provider && providers.indexOf(provider) !== -1) return true;
    if (name && providers.indexOf(name) !== -1) return true;
  }
  return false;
}

function getAccountState(ref) {
  if (!ref || !EMBEDDED_STATE || !EMBEDDED_STATE.accounts) return null;
  if (!hasOwn(EMBEDDED_STATE.accounts, ref)) return null;
  const entry = EMBEDDED_STATE.accounts[ref];
  return entry && typeof entry === "object" ? entry : null;
}

// Keep the unknown-account gate scoped to requests that trigger the async hook.
function shouldInspectModel(model, options) {
  if (!model) return false;
  const targets = normalizeStringList(options.targetModels);
  for (let i = 0; i < targets.length; i++) {
    if (targets[i].toLowerCase() === model.toLowerCase()) return true;
  }
  const fallback = /(?:^|\/)(?:gpt|o[134](?:-|$)|chatgpt|codex)/i;
  const pattern = typeof options.modelPattern === "string" && options.modelPattern.trim();
  try {
    return pattern ? new RegExp(pattern, "i").test(model) : fallback.test(model);
  } catch {
    return fallback.test(model);
  }
}

function containsRef(list, ref) {
  if (!Array.isArray(list)) return false;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === ref) return true;
  }
  return false;
}

export function onRequest(body, ctx) {
  if (!body || typeof body !== "object") return undefined;
  if (body.__magpie_iqtest_unavailable === true) {
    ctx.reject(503, "IQTest account state is unavailable. Please retry.");
    return undefined;
  }
  if (!hasOwn(body, PROBE_FIELD)) {
    if (ctx && ctx.state) ctx.state.iqtestModel = ctx.model || body.model;
    return undefined;
  }

  const marker = body[PROBE_FIELD];
  if (marker && typeof marker === "object" && ctx && ctx.state) {
    ctx.state.iqtestProbe = {
      nonce: typeof marker.nonce === "string" ? marker.nonce : "",
      targetRef: typeof marker.targetRef === "string" ? marker.targetRef : "any-due",
      excludeRefs: normalizeStringList(marker.excludeRefs),
    };
  }

  const next = {};
  const keys = Object.keys(body);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k !== PROBE_FIELD) {
      next[k] = body[k];
    }
  }
  return next;
}

export function onAccount(account, ctx) {
  const options = ctx && ctx.options ? ctx.options : {};
  if (options.enabled === false) return undefined;
  if (!account || typeof account !== "object" || !account.ref) return undefined;
  const probe = ctx && ctx.state ? ctx.state.iqtestProbe : null;
  if (!isTargetAccount(account, options)) return probe ? { skip: true } : undefined;
  const entry = getAccountState(account.ref);

  if (probe) {
    if (containsRef(probe.excludeRefs, account.ref)) {
      return { skip: true };
    }
    if (probe.targetRef && probe.targetRef !== "any-due") {
      return account.ref === probe.targetRef ? undefined : { skip: true };
    }
    const nowMs = Date.now();
    if (entry) {
      if (entry.status !== "error" && nowMs < Number(entry.nextCheckAtMs || 0)) {
        return { skip: true };
      }
      if (entry.retryAfterMs && nowMs < Number(entry.retryAfterMs)) {
        return { skip: true };
      }
    }
    return undefined;
  }

  if (entry && entry.blocked === true) {
    return { skip: true };
  }
  if (!entry && options.discoverNewAccounts !== false) {
    const model = String((ctx.state && ctx.state.iqtestModel) || ctx.model || account.model || "").trim();
    if (shouldInspectModel(model, options)) {
      const route = String(options.probeModel || "").trim() || model;
      const failure = EMBEDDED_STATE.discoveryErrors && EMBEDDED_STATE.discoveryErrors[route];
      if (!failure || !failure.allow || Date.now() >= failure.retryAtMs) return { skip: true };
    }
  }
  return undefined;
}

export function onResponse(reply, ctx) {
  if (!ctx || !ctx.state || !ctx.state.iqtestProbe) return undefined;
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return undefined;
  const account = ctx.account;
  if (!account || typeof account !== "object" || !account.ref) return undefined;

  const next = {};
  const keys = Object.keys(reply);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    next[k] = reply[k];
  }
  next[PROBE_REPLY_FIELD] = {
    ref: account.ref,
    provider: account.provider || "",
    name: account.name || "",
    kind: account.kind || "",
    model: account.model || "",
  };
  return next;
}
