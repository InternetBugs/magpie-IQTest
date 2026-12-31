import os from "node:os";
import path from "node:path";

export const DEFAULT_MODEL_PATTERN = "(?:^|/)(?:gpt|o[134](?:-|$)|chatgpt|codex)";

export const DEFAULT_OPTIONS = {
  enabled: true,
  gatewayTimeoutMs: 25000,
  gatewayUrl: "http://127.0.0.1:3425",
  gatewayKey: "",
  statePath: "",
  schedule: {
    mode: "daily",
    timezone: "",
    intervalMinutes: 1440,
    deferMinutes: 1440,
  },
  method: "japan-pm",
  methodConfig: {},
  methods: {},
  targetKinds: ["codex"],
  targetProviders: [],
  targetModels: [],
  modelPattern: DEFAULT_MODEL_PATTERN,
  probeModel: "",
  probeMaxTokens: 512,
  probeTimeoutMs: 12000,
  maxProbesPerRequest: 3,
  discoverNewAccounts: true,
  onProbeError: "allow",
  retryAfterMinutes: 5,
  syncSettleMs: 1100,
  syncAliases: true,
  aliasPrefix: "⚠降智 ",
  magpieExe: "",
  accountRefKeyPath: "",
  middlewareName: "",
  boardPort: 3527,
};

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function stringList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
}

export function normalizeTimezone(tz) {
  if (typeof tz !== "string" || !tz.trim()) return "";
  const candidate = tz.trim();
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: candidate });
    return candidate;
  } catch {
    return "";
  }
}

export function defaultStatePath() {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && xdg.trim()) {
    return path.join(xdg.trim(), "magpie", "magpie-iqtest-state.json");
  }
  if (process.platform === "win32" && process.env.APPDATA) {
    return path.join(process.env.APPDATA, "magpie", "magpie-iqtest-state.json");
  }
  return path.join(os.homedir(), ".config", "magpie", "magpie-iqtest-state.json");
}

export function normalizeOptions(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const rawSchedule = input.schedule && typeof input.schedule === "object" ? input.schedule : {};
  const scheduleMode = rawSchedule.mode === "interval" ? "interval" : "daily";
  const onProbeError =
    input.onProbeError === "defer" || input.onProbeError === "skip"
      ? input.onProbeError
      : "allow";

  const gatewayUrl =
    typeof input.gatewayUrl === "string" && input.gatewayUrl.trim()
      ? input.gatewayUrl.trim().replace(/\/+$/, "")
      : DEFAULT_OPTIONS.gatewayUrl;

  const gatewayKey =
    (typeof input.gatewayKey === "string" && input.gatewayKey.trim()) ||
    process.env.MAGPIE_IQTEST_KEY ||
    process.env.MAGPIE_KEY ||
    "magpie";

  const statePath =
    typeof input.statePath === "string" && input.statePath.trim()
      ? path.resolve(input.statePath.trim())
      : defaultStatePath();

  const method =
    typeof input.method === "string" && input.method.trim()
      ? input.method.trim()
      : DEFAULT_OPTIONS.method;

  return {
    enabled: input.enabled !== false,
    gatewayTimeoutMs: clampInt(input.gatewayTimeoutMs, DEFAULT_OPTIONS.gatewayTimeoutMs, 4500, 30000),
    gatewayUrl,
    gatewayKey,
    statePath,
    schedule: {
      mode: scheduleMode,
      timezone: normalizeTimezone(rawSchedule.timezone),
      intervalMinutes: clampInt(
        rawSchedule.intervalMinutes,
        DEFAULT_OPTIONS.schedule.intervalMinutes,
        1,
        60 * 24 * 365,
      ),
      deferMinutes: clampInt(
        rawSchedule.deferMinutes,
        DEFAULT_OPTIONS.schedule.deferMinutes,
        1,
        60 * 24 * 365,
      ),
    },
    method,
    methodConfig: input.methodConfig && typeof input.methodConfig === "object" ? input.methodConfig : {},
    methods: input.methods && typeof input.methods === "object" ? input.methods : {},
    targetKinds: stringList(input.targetKinds, DEFAULT_OPTIONS.targetKinds).map((s) => s.toLowerCase()),
    targetProviders: stringList(input.targetProviders, DEFAULT_OPTIONS.targetProviders),
    targetModels: stringList(input.targetModels, DEFAULT_OPTIONS.targetModels),
    modelPattern:
      typeof input.modelPattern === "string" && input.modelPattern.trim()
        ? input.modelPattern.trim()
        : DEFAULT_MODEL_PATTERN,
    probeModel: typeof input.probeModel === "string" ? input.probeModel.trim() : "",
    probeMaxTokens: clampInt(input.probeMaxTokens, DEFAULT_OPTIONS.probeMaxTokens, 16, 4096),
    probeTimeoutMs: clampInt(input.probeTimeoutMs, DEFAULT_OPTIONS.probeTimeoutMs, 1000, 28000),
    maxProbesPerRequest: clampInt(input.maxProbesPerRequest, DEFAULT_OPTIONS.maxProbesPerRequest, 1, 10),
    discoverNewAccounts: input.discoverNewAccounts !== false,
    onProbeError,
    retryAfterMinutes: clampInt(input.retryAfterMinutes, DEFAULT_OPTIONS.retryAfterMinutes, 1, 1440),
    syncSettleMs: clampInt(input.syncSettleMs, DEFAULT_OPTIONS.syncSettleMs, 0, 5000),
    syncAliases: input.syncAliases !== false,
    aliasPrefix:
      typeof input.aliasPrefix === "string" && input.aliasPrefix
        ? input.aliasPrefix
        : DEFAULT_OPTIONS.aliasPrefix,
    magpieExe: typeof input.magpieExe === "string" ? input.magpieExe.trim() : "",
    accountRefKeyPath:
      typeof input.accountRefKeyPath === "string" ? input.accountRefKeyPath.trim() : "",
    middlewareName: typeof input.middlewareName === "string" ? input.middlewareName.trim() : "",
    boardPort: clampInt(input.boardPort, DEFAULT_OPTIONS.boardPort, 1, 65535),
  };
}

export function shouldInspectModel(model, options) {
  if (!options.enabled) return false;
  const normalized = typeof model === "string" ? model.trim() : "";
  if (!normalized) return false;

  const lower = normalized.toLowerCase();
  for (const exact of options.targetModels) {
    if (lower === exact.toLowerCase()) return true;
  }

  try {
    return new RegExp(options.modelPattern, "i").test(normalized);
  } catch {
    return new RegExp(DEFAULT_MODEL_PATTERN, "i").test(normalized);
  }
}

export function isTargetAccount(account, options) {
  if (!account || typeof account !== "object") return false;
  const kind = typeof account.kind === "string" ? account.kind.toLowerCase() : "";
  if (kind && options.targetKinds.includes(kind)) return true;

  const provider = typeof account.provider === "string" ? account.provider : "";
  const name = typeof account.name === "string" ? account.name : "";
  if (options.targetProviders.length > 0) {
    if (provider && options.targetProviders.includes(provider)) return true;
    if (name && options.targetProviders.includes(name)) return true;
  }
  return false;
}
