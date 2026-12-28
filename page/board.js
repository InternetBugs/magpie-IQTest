const params = new URLSearchParams(window.location.search);
const darkParam = params.get("dark");
if (darkParam === "1") {
  document.documentElement.setAttribute("data-theme", "dark");
} else if (darkParam === "0") {
  document.documentElement.setAttribute("data-theme", "light");
}

function el(id) {
  return document.getElementById(id);
}

function bindSettingsButton() {
  const address = new URLSearchParams(location.hash.slice(1)).get("settings");
  if (!address || window.parent === window) return;

  let settings;
  try {
    settings = new URL(address);
  } catch {
    return;
  }
  // Only navigate within the current Magpie proxy or back to its desktop window.
  if (!/^\/_magpie\/plugin\/[a-f0-9]{32}\/settings\.html$/.test(settings.pathname)) return;
  const desktop = settings.origin === "http://wails.localhost" ||
    (settings.protocol === "wails:" && settings.host === "localhost");
  const proxy = new URL("_magpie/service/board.html", settings);
  if (!desktop && (proxy.origin !== location.origin || proxy.pathname !== location.pathname)) return;

  const button = el("settingsBtn");
  button.hidden = false;
  button.addEventListener("click", () => location.replace(settings.href));
}

const boardToken = document.querySelector('meta[name="iqtest-token"]').content;

async function requestBoard(path, options = {}) {
  const res = await fetch(`api/${path}`, {
    cache: "no-store",
    ...options,
    headers: { ...options.headers, "X-IQTest-Token": boardToken },
  }).catch(() => {
    throw new Error("无法连接看板服务，请稍后重试");
  });
  if (res.status === 401) {
    // Restarting the plugin service invalidates the token in this document.
    throw new Error("看板连接已过期，请点击「刷新」重新连接", { cause: res });
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    if (res.status === 503) {
      el("statEnabled").textContent = "同步异常";
      el("subtitle").textContent = data?.error || "请刷新以重新同步隔离记录";
    }
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return res.json();
}

let toastTimer = null;
function showToast(text) {
  el("toast").textContent = text;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el("toast").textContent = "";
  }, 2600);
}

function shortRef(ref) {
  const s = String(ref || "");
  if (s.length <= 12) return s;
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function formatTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "—";
  return new Date(n).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function createBadge(entry) {
  const span = document.createElement("span");
  if (entry.status === "passed" && !entry.blocked) {
    span.className = "badge badge-ok";
    span.textContent = "已通过";
    return span;
  }
  if (entry.status === "deferred") {
    span.className = "badge badge-warn";
    const count = Number(entry.consecutiveDegraded) || 1;
    span.textContent = count > 1 ? `已延后（连续 ${count} 次）` : "已延后";
    return span;
  }
  span.className = "badge badge-err";
  span.textContent = entry.blocked ? "异常（已跳过）" : "异常";
  return span;
}

function formatNextCheck(entry, schedule) {
  const retryAt = Number(entry.retryAfterMs) || 0;
  const scheduledAt = Number(entry.nextCheckAtMs) || 0;
  if (retryAt && (entry.status === "error" || retryAt > scheduledAt)) {
    return `${formatTime(retryAt)} 重试`;
  }
  if (schedule?.mode === "daily" && entry.nextCheckDate) return entry.nextCheckDate;
  return formatTime(scheduledAt);
}

let currentProviderFilter = "codex";
let currentDefaultModel = "";

function pickProviderFilter(cfg) {
  const providers = Array.isArray(cfg.targetProviders) ? cfg.targetProviders : [];
  if (providers.length > 0 && providers[0]) return providers[0];
  const kinds = Array.isArray(cfg.targetKinds) ? cfg.targetKinds : ["codex"];
  return kinds[0] || "codex";
}

async function loadGatewayModels(providerFilter) {
  const select = el("retestModelSelect");
  if (!select) return;
  const previous = select.value || currentDefaultModel;
  try {
    const query = providerFilter ? `?provider=${encodeURIComponent(providerFilter)}` : "";
    const data = await requestBoard(`models${query}`);
    const models = Array.isArray(data.models) ? data.models : [];

    select.textContent = "";
    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    defaultOpt.textContent = currentDefaultModel
      ? `默认 (${currentDefaultModel})`
      : "默认（跟随配置）";
    select.append(defaultOpt);

    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id;
      select.append(opt);
    }

    if (previous && models.some((m) => m.id === previous)) {
      select.value = previous;
    } else if (currentDefaultModel && models.some((m) => m.id === currentDefaultModel)) {
      select.value = currentDefaultModel;
    } else {
      select.value = "";
    }
  } catch {
    // Keep existing options when gateway model list cannot be reached.
  }
}

function renderState(data) {
  const cfg = data.config || {};
  const schedule = cfg.schedule || {};
  currentProviderFilter = pickProviderFilter(cfg);
  currentDefaultModel = cfg.probeModel || "";
  const accounts = Array.isArray(data.accounts) ? data.accounts : [];
  const passed = accounts.filter((a) => a.status === "passed" && !a.blocked).length;
  const deferred = accounts.filter((a) => a.status === "deferred").length;

  el("subtitle").textContent = data.updatedAt
    ? `上次更新：${new Date(data.updatedAt).toLocaleString("zh-CN")}（rev ${data.revision || 0}）`
    : "尚未执行过任何检测";
  if (data.pendingRetestCount) {
    el("subtitle").textContent += ` · ${data.pendingRetestCount} 个账号等待重测`;
  }

  el("statEnabled").textContent = cfg.enabled === false ? "已停用" : "运行中";
  el("statModel").textContent = cfg.probeModel || "跟随请求模型";
  const targets = new Set([...(cfg.targetProviders || []), ...(cfg.targetKinds || [])]);
  el("statKinds").textContent = Array.from(targets).join(", ") || "—";
  el("statCounts").textContent = `${accounts.length} / ${passed} / ${deferred}`;

  const method = cfg.method || {};
  el("methodName").textContent = method.name || method.id || "—";
  el("methodPrompt").textContent = method.prompt || "未配置提示词";
  const errLabel =
    cfg.onProbeError === "skip"
      ? "拦截跳过"
      : cfg.onProbeError === "defer"
        ? "延后到下一轮"
        : "放行";
  const wait = cfg.retryAfterMinutes || 5;
  const retryText = cfg.onProbeError === "defer"
    ? `报错：${errLabel}（至少等待 ${wait} 分钟）`
    : `报错：${errLabel}（${wait} 分钟后重试）`;
  if (Array.isArray(method.passPatterns) && method.passPatterns.length > 0) {
    const first = method.passFirst ? "优先" : "其次";
    el("methodRule").textContent = `正常：${method.passPatterns[0]}（${first}） / 降智：${(method.failPatterns || [])[0] || "无"} / ${retryText}`;
  } else {
    el("methodRule").textContent = `降智关键词：${(method.failPatterns || []).join("、") || "无"} / ${retryText}`;
  }

  const tbody = el("accountsBody");
  tbody.textContent = "";
  const empty = el("emptyState");
  empty.hidden = accounts.length > 0;

  for (const entry of accounts) {
    const tr = document.createElement("tr");

    const nameTd = document.createElement("td");
    const nameDiv = document.createElement("div");
    nameDiv.className = "acct-name";
    nameDiv.textContent = entry.name || entry.provider || "未命名账号";
    const refDiv = document.createElement("div");
    refDiv.className = "acct-ref";
    refDiv.title = entry.ref;
    refDiv.textContent = entry.provider
      ? `${entry.provider} · ${shortRef(entry.ref)}`
      : shortRef(entry.ref);
    nameTd.append(nameDiv, refDiv);

    const kindTd = document.createElement("td");
    kindTd.className = "mono";
    kindTd.textContent = entry.kind || "—";

    const statusTd = document.createElement("td");
    statusTd.append(createBadge(entry));

    const ansTd = document.createElement("td");
    ansTd.className = "answer-cell";
    const summaryText = entry.lastAnswer || entry.lastError || entry.lastReason || "—";
    ansTd.textContent = summaryText;
    ansTd.title = [entry.lastAnswer, entry.lastReason, entry.lastError].filter(Boolean).join("\n");

    const nextTd = document.createElement("td");
    nextTd.className = "mono nowrap";
    nextTd.textContent = formatNextCheck(entry, schedule);

    const actTd = document.createElement("td");
    actTd.className = "col-actions";
    const actWrap = document.createElement("div");
    actWrap.className = "row-actions";

    const retestBtn = document.createElement("button");
    retestBtn.type = "button";
    retestBtn.textContent = "立即重测";
    retestBtn.addEventListener("click", () => retestAccount(entry.ref, retestBtn));
    actWrap.append(retestBtn);

    if (entry.blocked || entry.status === "error") {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.textContent = "解除延后";
      clearBtn.addEventListener("click", () => clearAccount(entry.ref, clearBtn));
      actWrap.append(clearBtn);
    }

    actTd.append(actWrap);
    tr.append(nameTd, kindTd, statusTd, ansTd, nextTd, actTd);
    tbody.append(tr);
  }
}

async function refresh(silent = false) {
  const btn = el("refreshBtn");
  btn.disabled = true;
  try {
    const data = await requestBoard("state");
    renderState(data);
    await loadGatewayModels(currentProviderFilter);
    if (!silent) showToast("已刷新");
  } catch (err) {
    if (!silent && err.cause?.status === 401) {
      window.location.reload();
      return;
    }
    el("subtitle").textContent = `刷新失败：${String(err?.message || err)}`;
  } finally {
    btn.disabled = false;
  }
}

async function retestAccount(ref, btn) {
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = "检测中…";
  try {
    const chosenModel = el("retestModelSelect")?.value || "";
    const data = await requestBoard(`accounts/${encodeURIComponent(ref)}/retest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(chosenModel ? { model: chosenModel } : {}),
    });
    renderState(data.state);
    const verdict = data.result?.verdict;
    const label = verdict === "passed" ? "正常通过" : verdict === "degraded" ? "判定降智（已延后）" : "检测异常";
    showToast(`重测完成：${label}`);
  } catch (err) {
    showToast(`重测失败：${String(err?.message || err)}`);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function clearAccount(ref, btn) {
  btn.disabled = true;
  try {
    const data = await requestBoard(`accounts/${encodeURIComponent(ref)}/clear`, {
      method: "POST",
    });
    renderState(data.state);
    showToast("已加入重测队列，下次匹配的请求会优先检测");
  } catch (err) {
    showToast(`操作失败：${String(err?.message || err)}`);
  } finally {
    btn.disabled = false;
  }
}

async function clearAllDeferred() {
  const btn = el("clearDeferredBtn");
  btn.disabled = true;
  try {
    const data = await requestBoard("clear-deferred", { method: "POST" });
    renderState(data.state);
    showToast(data.cleared > 0 ? `已将 ${data.cleared} 个账号加入重测队列` : "当前没有延后记录");
  } catch (err) {
    showToast(`清空失败：${String(err?.message || err)}`);
  } finally {
    btn.disabled = false;
  }
}

bindSettingsButton();
el("refreshBtn").addEventListener("click", () => refresh(false));
el("clearDeferredBtn").addEventListener("click", clearAllDeferred);
refresh(true);
