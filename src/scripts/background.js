importScripts("/src/lib/settings.js");

const DEBUGGER_VERSION = "1.3";

const FAST_MAX_SIDE = 64000;

const VIEWPORT_STABLE_MS = 200;
const VIEWPORT_WAIT_MAX_MS = 2000;

const CAPTURE_INTERVAL_MS = 520;
const CAPTURE_MAX_RETRY = 5;

const SETTLE_MS = 180;

const OVERLAP_PX = 40;

const MAX_TILES = 240;

let busy = false;
let lastResult = null;

chrome.action.onClicked.addListener((tab) => {
  void run(tab, "full");
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  void run(tab, command === "02_capture-visible" ? "visible" : "full");
});

function restrictedReason(url) {
  if (!url) return "このページのURLを取得できません";
  if (/^https?:/.test(url)) {
    if (/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/.test(url)) {
      return "Chrome ウェブストアは、どの拡張機能も操作できない保護対象ページです";
    }
    return null;
  }
  if (url.startsWith("file:")) return null;
  if (url.startsWith("chrome-extension:")) return "拡張機能のページは撮影できません";
  return `${url.split(":")[0]}: のページは撮影できません`;
}

async function run(tab, mode) {
  if (busy) return;
  const reason = restrictedReason(tab.url);
  if (!tab.id || reason) {
    await fail(reason || "このタブは撮影できません");
    return;
  }
  busy = true;
  try {
    const result = await capture(tab, mode);
    lastResult = result;
    await chrome.tabs.create({ url: chrome.runtime.getURL("src/result/result.html") });
    setBadge("");
  } catch (error) {
    console.error("[full-page-capture]", error);
    await fail(String(error && error.message ? error.message : error));
  } finally {
    busy = false;
  }
}

function fastModeBlocker(meta, dpr) {
  if (meta.scrollerKind !== "document") {
    return meta.scrollerKind === "iframe"
      ? "本文がiframeの中にあるため"
      : "本文がページ内のスクロール領域にあるため";
  }
  const w = meta.pageW * dpr;
  const h = meta.pageH * dpr;
  if (w > FAST_MAX_SIDE || h > FAST_MAX_SIDE) {
    return `画像が大きすぎるため (${Math.round(w)}×${Math.round(h)}px)`;
  }
  return null;
}

async function waitForViewportSettled(target) {
  await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
    expression: `new Promise((resolve) => {
      const start = performance.now();
      let last = innerHeight;
      let since = start;
      const tick = () => {
        const now = performance.now();
        if (innerHeight !== last) {
          last = innerHeight;
          since = now;
        }
        if (now - since >= ${VIEWPORT_STABLE_MS} || now - start >= ${VIEWPORT_WAIT_MAX_MS}) resolve();
        else setTimeout(tick, 16);
      };
      tick();
    })`,
    awaitPromise: true,
  });
}

async function captureFast(tab, meta, dpr) {
  const target = { tabId: tab.id };
  await chrome.debugger.attach(target, DEBUGGER_VERSION);
  let dataUrl;
  try {
    await waitForViewportSettled(target);
    const shot = await chrome.debugger.sendCommand(target, "Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
    });
    if (!shot || !shot.data) throw new Error("画像が返りませんでした");
    dataUrl = "data:image/png;base64," + shot.data;
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }

  const size = await imageSize(dataUrl);
  const pageW = size.width / dpr;
  const pageH = size.height / dpr;
  return {
    tiles: [{ x: 0, y: 0, dataUrl }],
    meta: {
      ...meta,
      dpr,
      method: "fast",
      pageW,
      pageH,
      clip: { x: 0, y: 0, w: pageW, h: pageH },
      grew: false,
      truncated: false,
    },
  };
}

async function capture(tab, mode) {
  const tabId = tab.id;

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["src/scripts/content.js"],
  });

  const meta = await send(tabId, { type: "prepare", mode });
  try {
    const probe = await captureVisible(tab.windowId, 0);
    const probeSize = await imageSize(probe);
    const dpr = probeSize.width / meta.windowW;

    if (mode === "visible") {
      return {
        tiles: [{ x: 0, y: 0, dataUrl: probe }],
        meta: {
          ...meta,
          dpr,
          method: "visible",
          pageW: meta.viewW,
          pageH: meta.viewH,
          grew: false,
          truncated: false,
        },
      };
    }

    const { captureMode } = await loadSettings();
    let fallbackReason = null;
    if (captureMode === "fast") {
      fallbackReason = fastModeBlocker(meta, dpr);
      if (!fallbackReason) {
        await send(tabId, { type: "flatten" });
        await sleep(SETTLE_MS);
        try {
          return await captureFast(tab, meta, dpr);
        } catch (error) {
          fallbackReason = `デバッガ撮影に失敗したため (${error?.message || error})`;
        }
      }
    }

    const tiles = [];
    const stepX = Math.max(1, meta.viewW - OVERLAP_PX);
    const stepY = Math.max(1, meta.viewH - OVERLAP_PX);

    const targetW = meta.pageW;
    const targetH = meta.pageH;
    let grew = false;
    let truncated = false;
    let lastCaptureAt = 0;

    let y = 0;
    outer: while (true) {
      let x = 0;
      while (true) {
        const at = await scrollTo(tabId, x, y, tiles.length === 0);
        await sleep(SETTLE_MS);

        const elapsed = Date.now() - lastCaptureAt;
        if (elapsed < CAPTURE_INTERVAL_MS) await sleep(CAPTURE_INTERVAL_MS - elapsed);
        const dataUrl = await captureVisible(tab.windowId, 0);
        lastCaptureAt = Date.now();

        tiles.push({ x: at.x, y: at.y, dataUrl });
        setBadge(String(tiles.length));

        if (at.pageH > targetH) grew = true;
        if (tiles.length >= MAX_TILES) {
          truncated = true;
          break outer;
        }

        if (at.x + meta.viewW >= targetW - 1) break;
        const nextX = Math.min(x + stepX, targetW - meta.viewW);
        if (nextX <= at.x) break;
        x = nextX;
      }

      if (y + meta.viewH >= targetH - 1) break;
      const nextY = Math.min(y + stepY, targetH - meta.viewH);
      if (nextY <= y) break;
      y = nextY;
    }

    return {
      tiles,
      meta: { ...meta, dpr, method: "scroll", fallbackReason, pageW: targetW, pageH: targetH, grew, truncated },
    };
  } finally {
    await send(tabId, { type: "restore" }).catch(() => {});
  }
}

function scrollTo(tabId, x, y, isFirstTile) {
  return send(tabId, { type: "scrollTo", x, y, isFirstTile });
}

function send(tabId, message) {
  return chrome.tabs.sendMessage(tabId, { __fpc: true, ...message });
}

function captureVisible(windowId, attempt) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(windowId, { format: "png" }, async (dataUrl) => {
      if (!chrome.runtime.lastError && dataUrl) {
        resolve(dataUrl);
        return;
      }
      if (attempt >= CAPTURE_MAX_RETRY) {
        reject(new Error("captureVisibleTab が失敗しました: " + (chrome.runtime.lastError?.message || "unknown")));
        return;
      }
      await sleep(CAPTURE_INTERVAL_MS);
      captureVisible(windowId, attempt + 1).then(resolve, reject);
    });
  });
}

async function imageSize(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  return size;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setBadge(text) {
  void chrome.action.setBadgeText({ text });
  void chrome.action.setBadgeBackgroundColor({ color: "#1f2937" });
}

async function fail(message) {
  void chrome.action.setBadgeText({ text: "!" });
  void chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
  await chrome.action.setTitle({ title: "撮影できませんでした\n" + message });
  setTimeout(() => {
    setBadge("");
    void chrome.action.setTitle({ title: "ページ全体を撮影" });
  }, 10000);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.__fpcResult !== true) return;
  if (!lastResult) {
    sendResponse({ error: "撮影結果がありません" });
    return;
  }
  if (message.type === "meta") {
    sendResponse({ meta: lastResult.meta, count: lastResult.tiles.length });
  } else if (message.type === "tile") {
    sendResponse({ tile: lastResult.tiles[message.index] });
  }
  return true;
});
