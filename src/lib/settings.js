const SETTINGS_DEFAULTS = {
  captureMode: "fast",
  template: "%TITLE%_%DATE%-%TIME%",
  maxLength: 100,
};

const FILENAME_TOKENS = [
  { token: "%TITLE%", label: "ページタイトル" },
  { token: "%DOMAIN%", label: "ドメイン名" },
  { token: "%PATH%", label: "URLのパス" },
  { token: "%URL%", label: "URL全体" },
  { token: "%DATE%", label: "日付 (20260911)" },
  { token: "%TIME%", label: "時刻 (143005)" },
  { token: "%YEAR%", label: "年 (2026)" },
  { token: "%MONTH%", label: "月 (09)" },
  { token: "%DAY%", label: "日 (11)" },
  { token: "%HOUR%", label: "時 (14)" },
  { token: "%MIN%", label: "分 (30)" },
  { token: "%SEC%", label: "秒 (05)" },
  { token: "%WIDTH%", label: "画像の幅 (px)" },
  { token: "%HEIGHT%", label: "画像の高さ (px)" },
];

const ILLEGAL = /[\\/:*?"<>|\x00-\x1f\x7f]/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizeFilenamePart(value) {
  return String(value ?? "")
    .replace(ILLEGAL, "_")
    .replace(/\s+/g, " ")
    .trim();
}

function filenameValues(meta, now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const year = String(now.getFullYear());
  const month = pad(now.getMonth() + 1);
  const day = pad(now.getDate());
  const hour = pad(now.getHours());
  const min = pad(now.getMinutes());
  const sec = pad(now.getSeconds());

  let domain = "";
  let path = "";
  try {
    const url = new URL(meta.url);
    domain = url.hostname;
    path = url.pathname.replace(/^\/|\/$/g, "").replace(/\//g, "-");
  } catch {
  }

  return {
    "%TITLE%": meta.title || domain || "capture",
    "%DOMAIN%": domain,
    "%PATH%": path,
    "%URL%": String(meta.url || "").replace(/^https?:\/\//, ""),
    "%DATE%": year + month + day,
    "%TIME%": hour + min + sec,
    "%YEAR%": year,
    "%MONTH%": month,
    "%DAY%": day,
    "%HOUR%": hour,
    "%MIN%": min,
    "%SEC%": sec,
    "%WIDTH%": String(meta.width ?? ""),
    "%HEIGHT%": String(meta.height ?? ""),
  };
}

function buildFilename(template, meta, maxLength, now) {
  const values = filenameValues(meta, now);
  let name = String(template || SETTINGS_DEFAULTS.template).replace(
    /%[A-Z]+%/g,
    (token) => (token in values ? sanitizeFilenamePart(values[token]) : token),
  );

  name = name.replace(ILLEGAL, "_").replace(/\s+/g, " ").trim();
  name = name.replace(/^\.+/, "").replace(/\.+$/, "");

  const limit = Number(maxLength) > 0 ? Number(maxLength) : SETTINGS_DEFAULTS.maxLength;
  if (name.length > limit) name = name.slice(0, limit).trim();

  if (!name || RESERVED.test(name)) name = "capture";
  return name;
}

async function loadSettings() {
  try {
    const stored = await chrome.storage.sync.get(SETTINGS_DEFAULTS);
    return { ...SETTINGS_DEFAULTS, ...stored };
  } catch {
    return { ...SETTINGS_DEFAULTS };
  }
}
