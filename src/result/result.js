const MAX_SIDE = 65535;
const MAX_AREA = 268435456;

const JPEG_QUALITY = 0.92;
const PDF_JPEG_QUALITY = 0.85;

const A4 = { w: 595.28, h: 841.89 };
const PDF_MAX_SIDE = 14400;

const canvas = document.getElementById("canvas");
const info = document.getElementById("info");
const warn = document.getElementById("warn");
const pdfLayout = document.getElementById("pdf-layout");
const filenameInput = document.getElementById("filename");
const resetFilename = document.getElementById("reset-filename");
const openOptions = document.getElementById("open-options");
const buttons = {
  png: document.getElementById("save-png"),
  jpeg: document.getElementById("save-jpeg"),
  pdf: document.getElementById("save-pdf"),
};

let presetName = "capture";
let filenameEdited = false;
let summary = "";
let captureMeta = null;
let capturedAt = null;

const CUSTOM_NAME_MAX = 200;
const TYPED_EXTENSION = /\.(png|jpe?g|pdf)$/i;

const ask = (message) => chrome.runtime.sendMessage({ __fpcResult: true, ...message });

async function main() {
  const head = await ask({ type: "meta" });
  if (!head || head.error) {
    info.textContent = head?.error || "撮影結果を取得できませんでした";
    return;
  }

  const { meta, count } = head;
  const notes = [];
  const clip = meta.clip || { x: 0, y: 0, w: meta.viewW, h: meta.viewH };
  const frame =
    meta.scrollerKind === "document" || !meta.windowH
      ? { w: clip.w, h: clip.h }
      : { w: meta.windowW, h: meta.windowH };
  const growW = meta.pageW - clip.w;
  const growH = meta.pageH - clip.h;

  let width = Math.round((frame.w + growW) * meta.dpr);
  let height = Math.round((frame.h + growH) * meta.dpr);
  let scale = 1;
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_AREA) {
    scale = Math.min(MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_AREA / (width * height)));
    width = Math.floor(width * scale);
    height = Math.floor(height * scale);
    notes.push(`canvas上限のため ${(scale * 100).toFixed(0)}% に縮小`);
  }

  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  for (let i = 0; i < count; i++) {
    const { tile } = await ask({ type: "tile", index: i });
    if (!tile) continue;
    const blob = await (await fetch(tile.dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    const put = (sx, sy, sw, sh, dx, dy, dw = sw, dh = sh) => {
      if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return;
      const d = meta.dpr;
      ctx.drawImage(
        bitmap,
        Math.round(sx * d),
        Math.round(sy * d),
        Math.round(sw * d),
        Math.round(sh * d),
        Math.round(dx * d * scale),
        Math.round(dy * d * scale),
        Math.round(dw * d * scale),
        Math.round(dh * d * scale),
      );
    };
    if (i === 0) drawFrame(ctx, put, clip, frame, growW, growH, 1 / meta.dpr);
    put(clip.x, clip.y, clip.w, clip.h, clip.x + tile.x, clip.y + tile.y);
    bitmap.close();
    info.textContent = `合成中… ${i + 1}/${count}`;
  }

  if (meta.scrollerKind === "iframe") notes.push("ページ内のiframeを広げて撮影しました");
  else if (meta.scrollerKind === "element") notes.push("ページ内のスクロール領域を広げて撮影しました");
  if (meta.fallbackReason) notes.push(`高速モードが使えず連写しました (${meta.fallbackReason})`);
  if (meta.grew) notes.push("撮影中にページが伸びました(開始時点の高さで打ち切り)");
  if (meta.truncated) notes.push("タイル数の上限に達したため途中で打ち切りました");
  if (meta.method === "fast" && isBlank(ctx, width, height)) {
    notes.push("画像が真っ黒です。設定で撮影方法を「連写」に変えて撮り直してください");
  }

  const methodLabel =
    meta.method === "fast" ? "高速" : meta.method === "visible" ? "表示範囲" : `連写 ${count}枚`;
  summary = `${width} × ${height} px / ${methodLabel} / ${meta.dpr.toFixed(2)}x`;
  info.textContent = summary;
  warn.textContent = notes.join(" · ");
  captureMeta = { title: meta.title, url: meta.url, width, height };
  capturedAt = new Date();
  await refreshFilename();
  updatePdfLayoutOptions();
  setBusy(false);
}

function drawFrame(ctx, put, clip, frame, growW, growH, onePx) {
  const right = clip.x + clip.w;
  const bottom = clip.y + clip.h;
  const cols = [
    [0, clip.x, 0],
    [clip.x, clip.w, 0],
    [right, frame.w - right, growW],
  ];
  const rows = [
    [0, clip.y, 0],
    [clip.y, clip.h, 0],
    [bottom, frame.h - bottom, growH],
  ];
  for (const [sx, sw, ox] of cols) {
    for (const [sy, sh, oy] of rows) {
      if (sx === clip.x && sy === clip.y) continue;
      put(sx, sy, sw, sh, sx + ox, sy + oy);
    }
  }
  ctx.imageSmoothingEnabled = false;
  for (const [sx, sw, ox] of [cols[0], cols[2]]) {
    put(sx, bottom - onePx, sw, onePx, sx + ox, bottom, sw, growH);
  }
  for (const [sy, sh, oy] of [rows[0], rows[2]]) {
    put(right - onePx, sy, onePx, sh, right, sy + oy, growW, sh);
  }
  ctx.imageSmoothingEnabled = true;
}

function isBlank(ctx, width, height) {
  const x = Math.floor(width / 2);
  const samples = 24;
  for (let i = 0; i < samples; i++) {
    const y = Math.min(height - 1, Math.floor((height * i) / samples) + 8);
    const [r, g, b] = ctx.getImageData(x, y, 1, 1).data;
    if (r !== 0 || g !== 0 || b !== 0) return false;
  }
  return true;
}

async function refreshFilename() {
  if (!captureMeta) return;
  const settings = await loadSettings();
  presetName = buildFilename(settings.template, captureMeta, settings.maxLength, capturedAt);
  filenameInput.placeholder = presetName;
  if (!filenameEdited) filenameInput.value = presetName;
}

function baseName() {
  const typed = filenameInput.value.trim().replace(TYPED_EXTENSION, "");
  if (!typed || !captureMeta) return presetName;
  return buildFilename(typed, captureMeta, CUSTOM_NAME_MAX, capturedAt);
}

function setFilenameEdited(edited) {
  filenameEdited = edited;
  resetFilename.hidden = !edited;
}

filenameInput.addEventListener("input", () =>
  setFilenameEdited(filenameInput.value !== presetName),
);
filenameInput.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  if (event.key === "Enter" && !buttons.png.disabled) buttons.png.click();
  if (event.key === "Escape") resetFilename.click();
});
resetFilename.addEventListener("click", () => {
  filenameInput.value = presetName;
  setFilenameEdited(false);
});
openOptions.addEventListener("click", () => chrome.runtime.openOptionsPage());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && ("template" in changes || "maxLength" in changes)) void refreshFilename();
});

function updatePdfLayoutOptions() {
  const singleHeight = canvas.height * (A4.w / canvas.width);
  const option = pdfLayout.querySelector('option[value="single"]');
  if (singleHeight > PDF_MAX_SIDE) {
    option.disabled = true;
    option.textContent = `1ページにまとめる (長すぎて不可)`;
    pdfLayout.value = "a4";
  } else {
    option.disabled = false;
    option.textContent = "1ページにまとめる";
  }
}

function setBusy(busy, text) {
  for (const button of Object.values(buttons)) button.disabled = busy;
  pdfLayout.disabled = busy;
  info.textContent = busy && text ? text : summary;
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const toBlob = (target, type, quality) =>
  new Promise((resolve) => target.toBlob(resolve, type, quality));

const sliceCanvas = document.createElement("canvas");
async function encodeSlice(sourceY, sliceHeight, quality) {
  sliceCanvas.width = canvas.width;
  sliceCanvas.height = sliceHeight;
  const ctx = sliceCanvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, sliceCanvas.width, sliceHeight);
  ctx.drawImage(canvas, 0, sourceY, canvas.width, sliceHeight, 0, 0, canvas.width, sliceHeight);
  const blob = await toBlob(sliceCanvas, "image/jpeg", quality);
  return new Uint8Array(await blob.arrayBuffer());
}

buttons.png.addEventListener("click", async () => {
  setBusy(true, "PNGを書き出し中…");
  try {
    download(await toBlob(canvas, "image/png"), `${baseName()}.png`);
  } finally {
    setBusy(false);
  }
});

buttons.jpeg.addEventListener("click", async () => {
  setBusy(true, "JPEGを書き出し中…");
  try {
    download(await toBlob(canvas, "image/jpeg", JPEG_QUALITY), `${baseName()}.jpg`);
  } finally {
    setBusy(false);
  }
});

buttons.pdf.addEventListener("click", async () => {
  setBusy(true, "PDFを書き出し中…");
  try {
    const pages = [];
    const ptPerPx = A4.w / canvas.width;

    if (pdfLayout.value === "single") {
      const drawH = canvas.height * ptPerPx;
      pages.push({
        jpeg: await encodeSlice(0, canvas.height, PDF_JPEG_QUALITY),
        pxW: canvas.width,
        pxH: canvas.height,
        pageW: A4.w,
        pageH: drawH,
        drawW: A4.w,
        drawH,
        x: 0,
        y: 0,
      });
    } else {
      const sliceHeight = Math.floor(A4.h / ptPerPx);
      const total = Math.ceil(canvas.height / sliceHeight);
      for (let y = 0, i = 0; y < canvas.height; y += sliceHeight, i++) {
        const height = Math.min(sliceHeight, canvas.height - y);
        const drawH = height * ptPerPx;
        pages.push({
          jpeg: await encodeSlice(y, height, PDF_JPEG_QUALITY),
          pxW: canvas.width,
          pxH: height,
          pageW: A4.w,
          pageH: A4.h,
          drawW: A4.w,
          drawH,
          x: 0,
          y: A4.h - drawH,
        });
        info.textContent = `PDFを書き出し中… ${i + 1}/${total}ページ`;
      }
    }

    download(buildPdf(pages), `${baseName()}.pdf`);
  } finally {
    setBusy(false);
  }
});

void main();
