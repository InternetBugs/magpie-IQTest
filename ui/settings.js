const DEFAULT_MODEL_PATTERN = "(?:^|/)(?:gpt|o[134](?:-|$)|chatgpt|codex)";

const DEFAULTS = {
  enabled: true,
  gatewayTimeoutMs: 25000,
  gatewayUrl: "http://127.0.0.1:3425",
  gatewayKey: "",
  schedule: {
    mode: "daily",
    timezone: "",
    intervalMinutes: 1440,
    deferMinutes: 1440,
  },
  method: "japan-pm",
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
  boardPort: 3527,
};

const CUSTOM_MODEL_VALUE = "__custom__";

const KNOWN_MODELS_BY_PROVIDER = {
  codex: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex", "gpt-5", "o3-mini"],
};

let currentOptions = {};
let availableProviders = [];
let selectedProviderId = "codex";
let usingFallbackProviders = false;
let selectedProbeModel = "";

function el(id) {
  return document.getElementById(id);
}

function parseList(raw) {
  return String(raw || "")
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatList(list) {
  return Array.isArray(list) ? list.join(", ") : "";
}

function intOr(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function setFeedback(text, tone = "neutral") {
  const node = el("feedback");
  node.textContent = text;
  if (tone === "neutral") node.removeAttribute("data-tone");
  else node.setAttribute("data-tone", tone);
}

function setBadge(enabled) {
  const badge = el("statusBadge");
  badge.textContent = enabled ? "已启用" : "已停用";
  badge.setAttribute("data-tone", enabled ? "ok" : "warn");
}

function syncVisibility() {
  const isInterval = el("optScheduleMode").value === "interval";
  for (const node of document.querySelectorAll(".interval-only")) {
    node.hidden = !isInterval;
  }
  const isCustom = el("optMethod").value === "custom";
  el("japanPmSummary").hidden = isCustom;
  el("customMethodBox").hidden = !isCustom;
  setBadge(el("optEnabled").checked);
}

function inferSelectedProvider(opts) {
  const providers = Array.isArray(opts.targetProviders) ? opts.targetProviders : [];
  if (providers.length > 0 && typeof providers[0] === "string" && providers[0].trim()) {
    return providers[0].trim();
  }
  const kinds = Array.isArray(opts.targetKinds) ? opts.targetKinds : ["codex"];
  if (kinds.some((k) => String(k).trim().toLowerCase() === "codex")) {
    return "codex";
  }
  if (kinds.length > 0 && typeof kinds[0] === "string" && kinds[0].trim()) {
    return kinds[0].trim();
  }
  return "codex";
}

function createIconNode(provider) {
  const box = document.createElement("span");
  box.className = "iq-prov-icon";
  box.setAttribute("aria-hidden", "true");
  const icon = provider && provider.icon;
  if (icon && typeof icon === "object" && typeof icon.src === "string" && icon.src.startsWith("data:")) {
    if (icon.mono) {
      const mask = document.createElement("span");
      mask.className = "iq-prov-mask";
      const safeUrl = `url("${icon.src.replace(/"/g, "%22")}")`;
      mask.style.webkitMaskImage = safeUrl;
      mask.style.maskImage = safeUrl;
      box.append(mask);
      return box;
    }
    const img = document.createElement("img");
    img.src = icon.src;
    img.alt = "";
    box.append(img);
    return box;
  }
  const label = String(provider?.name || provider?.id || "?").trim();
  box.textContent = label.slice(0, 1).toUpperCase();
  return box;
}

function modelsForProvider(providerId, opts) {
  const catalog = opts && opts.modelCatalog && typeof opts.modelCatalog === "object"
    ? opts.modelCatalog
    : {};
  const fromCatalog = Array.isArray(catalog[providerId])
    ? catalog[providerId].filter((m) => typeof m === "string" && m.trim()).map((m) => m.trim())
    : [];
  const lower = String(providerId || "").toLowerCase();
  const presets = KNOWN_MODELS_BY_PROVIDER[lower] || [];
  const merged = [];
  for (const id of [...fromCatalog, ...presets]) {
    if (!merged.includes(id)) merged.push(id);
  }
  return merged;
}

function renderModelPicker() {
  const select = el("optProbeModelSelect");
  const customInput = el("optProbeModel");
  const hint = el("modelHint");
  const models = modelsForProvider(selectedProviderId, currentOptions);

  select.textContent = "";
  const followOpt = document.createElement("option");
  followOpt.value = "";
  followOpt.textContent = "跟随当前请求模型";
  select.append(followOpt);

  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m;
    select.append(opt);
  }

  const customOpt = document.createElement("option");
  customOpt.value = CUSTOM_MODEL_VALUE;
  customOpt.textContent = "手动输入该供应商的其他模型…";
  select.append(customOpt);

  if (!selectedProbeModel) {
    select.value = "";
    customInput.hidden = true;
    customInput.value = "";
  } else if (models.includes(selectedProbeModel)) {
    select.value = selectedProbeModel;
    customInput.hidden = true;
    customInput.value = selectedProbeModel;
  } else {
    select.value = CUSTOM_MODEL_VALUE;
    customInput.hidden = false;
    customInput.value = selectedProbeModel;
  }

  hint.textContent = models.length > 0
    ? `当前为 ${selectedProviderId} 的候选模型（面板沙盒禁止直连网关，完整实时列表请在「Plugins › 降智检测」看板查看）。`
    : `未在面板内预置 ${selectedProviderId} 的模型列表，可选「手动输入」或到「Plugins › 降智检测」看板从网关实时选择。`;
}

function renderProviderPicker() {
  const picker = el("providerPicker");
  const selectRow = el("providerSelectRow");
  const select = el("optProviderSelect");
  const iconSlot = el("selectedProviderIcon");
  const hint = el("providerHint");

  const list = availableProviders.slice();
  if (selectedProviderId && !list.some((p) => p.id === selectedProviderId)) {
    list.unshift({ id: selectedProviderId, name: `${selectedProviderId}（已保存）` });
  }

  const useSelect = list.length > 6;
  picker.hidden = useSelect;
  selectRow.hidden = !useSelect;

  if (useSelect) {
    select.textContent = "";
    for (const p of list) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id;
      opt.selected = p.id === selectedProviderId;
      select.append(opt);
    }
    const current = list.find((p) => p.id === selectedProviderId) || list[0];
    if (current) {
      const node = createIconNode(current);
      iconSlot.className = node.className;
      iconSlot.replaceChildren(...node.childNodes);
    }
  } else {
    picker.textContent = "";
    for (const p of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "iq-prov-option";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", String(p.id === selectedProviderId));
      btn.title = p.id;

      const label = document.createElement("span");
      label.textContent = p.name || p.id;

      const check = document.createElement("span");
      check.className = "iq-prov-check";
      check.setAttribute("aria-hidden", "true");
      check.textContent = "✓";

      btn.append(createIconNode(p), label, check);
      btn.addEventListener("click", () => {
        selectedProviderId = p.id;
        renderProviderPicker();
        renderModelPicker();
      });
      picker.append(btn);
    }
  }

  hint.textContent = usingFallbackProviders
    ? "未能读取到 Magpie 供应商列表，暂显示默认 codex；可点击右侧重试。"
    : `已读取 ${availableProviders.length} 个供应商，点选一个作为检测目标。`;
}

async function loadProviders() {
  const btn = el("reloadProvidersBtn");
  btn.disabled = true;
  try {
    if (window.magpie && typeof window.magpie.read === "function") {
      const res = await window.magpie.read("providers:list");
      if (Array.isArray(res) && res.length > 0) {
        availableProviders = res
          .filter((p) => p && typeof p.id === "string" && p.id.trim())
          .map((p) => ({
            id: p.id.trim(),
            name: typeof p.name === "string" && p.name.trim() ? p.name.trim() : p.id.trim(),
            icon: p.icon || null,
          }));
        usingFallbackProviders = false;
      } else {
        availableProviders = [{ id: "codex", name: "Codex" }];
        usingFallbackProviders = true;
      }
    } else {
      availableProviders = [{ id: "codex", name: "Codex" }];
      usingFallbackProviders = true;
    }
  } catch {
    availableProviders = [{ id: "codex", name: "Codex" }];
    usingFallbackProviders = true;
  } finally {
    btn.disabled = false;
    renderProviderPicker();
  }
}

function populateForm(raw) {
  const opts = raw && typeof raw === "object" ? raw : {};
  const schedule = opts.schedule && typeof opts.schedule === "object" ? opts.schedule : {};
  const methodId = typeof opts.method === "string" && opts.method.trim() ? opts.method.trim() : "japan-pm";
  const isCustom = methodId !== "japan-pm";
  const customCfg = {
    ...opts.methods?.[methodId],
    ...opts.methodConfig,
  };

  selectedProviderId = inferSelectedProvider(opts);
  selectedProbeModel = typeof opts.probeModel === "string" ? opts.probeModel.trim() : "";

  el("optEnabled").checked = opts.enabled !== false;
  el("optScheduleMode").value = schedule.mode === "interval" ? "interval" : "daily";
  el("optTimezone").value = typeof schedule.timezone === "string" ? schedule.timezone : "";
  el("optIntervalMinutes").value = intOr(schedule.intervalMinutes, 1440, 1, 525600);
  el("optDeferMinutes").value = intOr(schedule.deferMinutes, 1440, 1, 525600);

  const extraProviders = (Array.isArray(opts.targetProviders) ? opts.targetProviders : [])
    .filter((id) => id !== selectedProviderId);
  const extraKinds = (Array.isArray(opts.targetKinds) ? opts.targetKinds : [])
    .filter((k) => !(selectedProviderId === "codex" && String(k).toLowerCase() === "codex"));

  el("optTargetProviders").value = formatList(extraProviders);
  el("optTargetKinds").value = formatList(extraKinds);
  el("optMethod").value = isCustom ? "custom" : "japan-pm";

  el("optCustomName").value = typeof customCfg.name === "string" ? customCfg.name : "";
  el("optCustomPrompt").value = typeof customCfg.prompt === "string" ? customCfg.prompt : "";
  el("optCustomPass").value = formatList(customCfg.passPatterns);
  el("optCustomFail").value = formatList(customCfg.failPatterns);
  el("optCustomPassFirst").checked = customCfg.passFirst === true;
  el("optCustomRequirePass").checked = customCfg.requirePassPattern === true;

  el("optOnProbeError").value =
    opts.onProbeError === "skip" || opts.onProbeError === "defer" ? opts.onProbeError : "allow";
  el("optRetryAfter").value = intOr(opts.retryAfterMinutes, 5, 1, 1440);

  el("optTargetModels").value = formatList(opts.targetModels);
  el("optModelPattern").value =
    typeof opts.modelPattern === "string" && opts.modelPattern.trim()
      ? opts.modelPattern
      : DEFAULT_MODEL_PATTERN;
  el("optGatewayUrl").value =
    typeof opts.gatewayUrl === "string" && opts.gatewayUrl.trim()
      ? opts.gatewayUrl
      : DEFAULTS.gatewayUrl;
  el("optGatewayKey").value = typeof opts.gatewayKey === "string" ? opts.gatewayKey : "";
  el("optProbeTimeout").value = intOr(opts.probeTimeoutMs, 12000, 1000, 28000);
  el("optMaxProbes").value = intOr(opts.maxProbesPerRequest, 3, 1, 10);
  el("optBoardPort").value = intOr(opts.boardPort, 3527, 1, 65535);
  el("optDiscoverNew").checked = opts.discoverNewAccounts !== false;
  el("optSyncAliases").checked = opts.syncAliases !== false;
  el("optAliasPrefix").value =
    typeof opts.aliasPrefix === "string" && opts.aliasPrefix ? opts.aliasPrefix : DEFAULTS.aliasPrefix;

  renderProviderPicker();
  renderModelPicker();
  syncVisibility();
}

function collectOptions() {
  const isCustom = el("optMethod").value === "custom";
  const methodId = isCustom
    ? (currentOptions.method && currentOptions.method !== "japan-pm" ? currentOptions.method : "custom")
    : "japan-pm";

  const extraProviders = parseList(el("optTargetProviders").value);
  const extraKinds = parseList(el("optTargetKinds").value).map((s) => s.toLowerCase());
  const targetKinds = selectedProviderId === "codex"
    ? Array.from(new Set(["codex", ...extraKinds]))
    : extraKinds;
  const targetProviders = selectedProviderId && selectedProviderId !== "codex"
    ? Array.from(new Set([selectedProviderId, ...extraProviders]))
    : extraProviders;

  const next = {
    ...currentOptions,
    enabled: el("optEnabled").checked,
    gatewayTimeoutMs: intOr(currentOptions.gatewayTimeoutMs, DEFAULTS.gatewayTimeoutMs, 4500, 30000),
    gatewayUrl: el("optGatewayUrl").value.trim() || DEFAULTS.gatewayUrl,
    gatewayKey: el("optGatewayKey").value.trim(),
    schedule: {
      ...(currentOptions.schedule && typeof currentOptions.schedule === "object" ? currentOptions.schedule : {}),
      mode: el("optScheduleMode").value === "interval" ? "interval" : "daily",
      timezone: el("optTimezone").value.trim(),
      intervalMinutes: intOr(el("optIntervalMinutes").value, 1440, 1, 525600),
      deferMinutes: intOr(el("optDeferMinutes").value, 1440, 1, 525600),
    },
    method: methodId,
    targetKinds,
    targetProviders,
    targetModels: parseList(el("optTargetModels").value),
    modelPattern: el("optModelPattern").value.trim() || DEFAULT_MODEL_PATTERN,
    probeModel:
      el("optProbeModelSelect").value === CUSTOM_MODEL_VALUE
        ? el("optProbeModel").value.trim()
        : el("optProbeModelSelect").value.trim(),
    probeMaxTokens: intOr(currentOptions.probeMaxTokens, DEFAULTS.probeMaxTokens, 16, 4096),
    probeTimeoutMs: intOr(el("optProbeTimeout").value, 12000, 1000, 28000),
    maxProbesPerRequest: intOr(el("optMaxProbes").value, 3, 1, 10),
    discoverNewAccounts: el("optDiscoverNew").checked,
    onProbeError: el("optOnProbeError").value,
    retryAfterMinutes: intOr(el("optRetryAfter").value, 5, 1, 1440),
    syncSettleMs: intOr(currentOptions.syncSettleMs, DEFAULTS.syncSettleMs, 0, 5000),
    syncAliases: el("optSyncAliases").checked,
    aliasPrefix: el("optAliasPrefix").value.trim() || DEFAULTS.aliasPrefix,
    boardPort: intOr(el("optBoardPort").value, 3527, 1, 65535),
  };

  if (next.targetKinds.length === 0 && next.targetProviders.length === 0) {
    next.targetKinds = ["codex"];
  }

  if (methodId !== currentOptions.method || isCustom) next.methodConfig = {};
  if (isCustom) {
    const prompt = el("optCustomPrompt").value.trim();
    if (!prompt) {
      throw new Error("请填写自定义检测方法的探针提示词。");
    }
    const methods = currentOptions.methods && typeof currentOptions.methods === "object"
      ? { ...currentOptions.methods }
      : {};
    methods[methodId] = {
      ...methods[methodId],
      ...(currentOptions.method === methodId ? currentOptions.methodConfig : {}),
      name: el("optCustomName").value.trim() || "自定义检测",
      prompt,
      passPatterns: parseList(el("optCustomPass").value),
      failPatterns: parseList(el("optCustomFail").value),
      passFirst: el("optCustomPassFirst").checked,
      requirePassPattern: el("optCustomRequirePass").checked,
    };
    next.methods = methods;
  }

  return next;
}

async function initSettings() {
  el("optScheduleMode").addEventListener("change", syncVisibility);
  el("optMethod").addEventListener("change", syncVisibility);
  el("optEnabled").addEventListener("change", syncVisibility);
  el("optProviderSelect").addEventListener("change", () => {
    selectedProviderId = el("optProviderSelect").value;
    renderProviderPicker();
    renderModelPicker();
  });
  el("optProbeModelSelect").addEventListener("change", () => {
    const val = el("optProbeModelSelect").value;
    const customInput = el("optProbeModel");
    if (val === CUSTOM_MODEL_VALUE) {
      customInput.hidden = false;
      customInput.focus();
      selectedProbeModel = customInput.value.trim();
    } else {
      customInput.hidden = true;
      customInput.value = val;
      selectedProbeModel = val;
    }
  });
  el("optProbeModel").addEventListener("input", () => {
    selectedProbeModel = el("optProbeModel").value.trim();
  });
  el("reloadProvidersBtn").addEventListener("click", loadProviders);

  el("resetBtn").addEventListener("click", () => {
    const methods = { ...currentOptions.methods };
    delete methods[DEFAULTS.method];
    currentOptions = { ...currentOptions, ...DEFAULTS, methods, methodConfig: {} };
    populateForm(currentOptions);
    setFeedback("已填入默认值，点击「保存设置」生效。");
  });

  // Magpie allows scripts but blocks native form submission in its sandbox.
  const saveBtn = el("saveBtn");
  saveBtn.addEventListener("click", async () => {
    let next;
    try {
      next = collectOptions();
    } catch (err) {
      setFeedback(String(err?.message || err), "err");
      return;
    }

    saveBtn.disabled = true;
    el("settingsForm").inert = true;
    setFeedback("正在保存…");
    try {
      const saved = await window.magpie.options.set(next);
      currentOptions = saved && typeof saved === "object" ? saved : next;
      populateForm(currentOptions);
      setFeedback("已保存，宿主正在重载新配置。", "ok");
    } catch (err) {
      setFeedback(`保存失败：${String(err?.message || err)}`, "err");
    } finally {
      el("settingsForm").inert = false;
      saveBtn.disabled = false;
    }
  });

  try {
    const loaded = await window.magpie.options.get();
    if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
      throw new Error("Magpie 返回的配置格式有误，请重新打开设置。");
    }
    currentOptions = loaded;
    populateForm(currentOptions);
    await loadProviders();
    setFeedback("保存配置后会重启一次 Bun 宿主以加载新参数。");
    saveBtn.disabled = false;
  } catch (err) {
    populateForm(DEFAULTS);
    el("statusBadge").textContent = "读取失败";
    el("statusBadge").setAttribute("data-tone", "err");
    setFeedback(`读取配置失败：${String(err?.message || err)}`, "err");
    el("retryBtn").hidden = false;
  }
}
