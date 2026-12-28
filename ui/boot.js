async function openBoard(theme) {
  el("bootMsg").textContent = "正在连接本地状态服务…";
  let port = 3527;
  try {
    const options = await window.magpie.options.get();
    const candidate = Number(options?.boardPort);
    if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) port = candidate;
  } catch {
    // The board can still use the host's proxy or the default desktop port.
  }

  const base = window.magpie.service || `http://127.0.0.1:${port}/`;
  const target = new URL("board.html", base);
  target.searchParams.set("dark", theme?.dark ? "1" : "0");
  // Keep the host's private page address out of requests to the loopback service.
  const settings = new URL(location.href);
  settings.searchParams.set("view", "settings");
  target.hash = new URLSearchParams({ settings: settings.href }).toString();
  location.replace(target.href);
}

async function startPage() {
  if (!window.magpie) throw new Error("请在 Magpie 中打开降智检测。");
  const theme = await window.magpie.ready;
  const panel = document.documentElement.hasAttribute("data-magpie-panel");
  const entry = new URL(location.href);
  if (!panel && entry.searchParams.get("view") !== "settings") {
    return openBoard(theme);
  }

  if (!panel) {
    document.body.classList.add("settings-page");
    el("settingsHeader").hidden = false;
    el("backToBoard").addEventListener("click", () => {
      // Reload the host entry so Magpie starts the service again after a save.
      entry.searchParams.delete("view");
      location.replace(entry.href);
    });
  }
  el("bootMsg").hidden = true;
  el("settingsForm").hidden = false;
  await initSettings();
}

el("retryBtn").addEventListener("click", () => location.reload());
startPage().catch((err) => {
  el("bootMsg").textContent = `无法打开降智检测：${String(err?.message || err)}`;
  el("retryBtn").hidden = false;
});
