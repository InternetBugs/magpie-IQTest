function setMessage(text, showRetry = false) {
  const msg = document.getElementById("bootMsg");
  const retry = document.getElementById("retryBtn");
  if (msg) msg.textContent = text;
  if (retry) retry.hidden = !showRetry;
}

async function openBoard() {
  setMessage("正在连接本地状态服务…", false);
  try {
    let dark = false;
    let serviceBase = "";
    let port = 3527;

    if (window.magpie) {
      const theme = await window.magpie.ready;
      dark = Boolean(theme && theme.dark);
      if (window.magpie.service) {
        serviceBase = window.magpie.service;
      }
      try {
        const opts = await window.magpie.options.get();
        const candidate = Number(opts && opts.boardPort);
        if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) {
          port = candidate;
        }
      } catch {
        // Keep default board port when options cannot be read.
      }
    } else {
      dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    }

    const base = serviceBase || `http://127.0.0.1:${port}/`;
    const target = new URL("board.html", base);
    target.searchParams.set("dark", dark ? "1" : "0");
    window.location.replace(target.href);
  } catch (err) {
    setMessage(`无法打开本地看板服务：${String(err?.message || err)}`, true);
  }
}

document.getElementById("retryBtn").addEventListener("click", openBoard);
openBoard();
