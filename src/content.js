// FoodPick content script — runs on Google Maps place pages.
// Detects reviewer/place photos, asks the background worker to match each to a
// menu item, and overlays the matched item name on top of the photo.

const MIN_PHOTO_PX = 80; // skip avatars / icons smaller than this

const state = {
  enabled: true,
  apiKeyPresent: false,
  placeId: null,
  menuText: "",
  menuHash: "",
};

const tracked = new Set(); // img elements we've registered
const overlays = new Map(); // img element -> overlay div
let overlayLayer = null;

init();

async function init() {
  await refreshSettings();
  await loadPlaceAndMenu();
  ensureOverlayLayer();

  observeImages();
  watchPlaceChanges();

  window.addEventListener("scroll", repositionAll, true);
  window.addEventListener("resize", repositionAll);
  setInterval(repositionAll, 300); // safety net for Maps' internal re-layouts

  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.runtime.onMessage.addListener(onMessage);
}

// --- settings & menu -------------------------------------------------------

async function refreshSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  state.enabled = settings ? settings.enabled !== false : true;
  state.apiKeyPresent = !!(settings && settings.apiKey);
}

function parsePlaceId() {
  const url = location.href;
  const hex = url.match(/!1s(0x[0-9a-fA-F]+:0x[0-9a-fA-F]+)/);
  if (hex) return hex[1];
  const name = location.pathname.match(/\/maps\/place\/([^/@]+)/);
  if (name) return decodeURIComponent(name[1]);
  return null;
}

async function loadPlaceAndMenu() {
  state.placeId = parsePlaceId();
  state.menuText = "";
  state.menuHash = "";
  if (!state.placeId) return;
  const key = "menu::" + state.placeId;
  const stored = await chrome.storage.local.get(key);
  const text = stored[key] && stored[key].text ? stored[key].text : "";
  state.menuText = text.trim();
  state.menuHash = shortHash(state.menuText);
}

function onStorageChanged(changes, area) {
  if (area !== "local") return;
  if (changes.settings) {
    const s = changes.settings.newValue || {};
    state.enabled = s.enabled !== false;
    state.apiKeyPresent = !!s.apiKey;
    if (!state.enabled) clearAllOverlays();
  }
  const menuKey = "menu::" + state.placeId;
  if (state.placeId && changes[menuKey]) {
    const v = changes[menuKey].newValue;
    state.menuText = (v && v.text ? v.text : "").trim();
    state.menuHash = shortHash(state.menuText);
    reclassifyEverything();
  }
}

function onMessage(msg, _sender, sendResponse) {
  if (msg && msg.type === "getPlace") {
    sendResponse({ placeId: state.placeId, name: placeName() });
    return false;
  }
  if (msg && msg.type === "autoExtractMenu") {
    sendResponse({ items: autoExtractMenu() });
    return false;
  }
  return false;
}

function placeName() {
  const m = location.pathname.match(/\/maps\/place\/([^/@]+)/);
  if (m) return decodeURIComponent(m[1]).replace(/\+/g, " ");
  return state.placeId || "";
}

// --- image detection -------------------------------------------------------

const io = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (e.isIntersecting) classify(e.target);
    }
  },
  { rootMargin: "100px" }
);

function observeImages() {
  scanFor(document);
  const mo = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "attributes" && m.target.tagName === "IMG") {
        registerImg(m.target);
      }
      for (const node of m.addedNodes) {
        if (node.nodeType === 1) scanFor(node);
      }
    }
  });
  mo.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
  });
}

function scanFor(root) {
  if (root.tagName === "IMG") registerImg(root);
  const imgs = root.querySelectorAll ? root.querySelectorAll("img") : [];
  for (const img of imgs) registerImg(img);
}

function registerImg(img) {
  if (tracked.has(img)) return;
  if (!normalizeImageUrl(img.currentSrc || img.src)) return;
  tracked.add(img);
  io.observe(img);
}

function isLargeEnough(img) {
  const r = img.getBoundingClientRect();
  return Math.min(r.width, r.height) >= MIN_PHOTO_PX;
}

function normalizeImageUrl(src) {
  if (!src) return null;
  let host;
  try {
    host = new URL(src).hostname;
  } catch (_) {
    return null;
  }
  if (!/(^|\.)googleusercontent\.com$|(^|\.)ggpht\.com$/.test(host)) return null;
  // Google photo URLs append sizing options after "=" (e.g. =w203-h152-k-no).
  // Strip them and request a square big enough for the model to read.
  const base = src.split("=")[0];
  return base + "=w512-h512";
}

// --- classification --------------------------------------------------------

async function classify(img) {
  if (!state.enabled || !state.apiKeyPresent || !state.menuText) return;
  if (!isLargeEnough(img)) return;

  const norm = normalizeImageUrl(img.currentSrc || img.src);
  if (!norm) return;

  const cacheKey = state.placeId + "|" + state.menuHash + "|" + norm;
  if (img.__fpKey === cacheKey) return; // already handled for this menu state
  img.__fpKey = cacheKey;

  let resp;
  try {
    resp = await chrome.runtime.sendMessage({
      type: "classify",
      imageUrl: norm,
      menuText: state.menuText,
      cacheKey,
    });
  } catch (_) {
    return; // background unavailable (e.g. extension reloaded)
  }
  if (!resp || resp.error) return;

  // Guard against the menu/place changing while the request was in flight.
  if (img.__fpKey !== cacheKey) return;

  const item = (resp.item || "").trim();
  if (item) showOverlay(img, item);
  else removeOverlay(img);
}

function reclassifyEverything() {
  clearAllOverlays();
  for (const img of tracked) {
    img.__fpKey = null;
    if (isInViewport(img)) classify(img);
  }
}

// --- overlay rendering -----------------------------------------------------

function ensureOverlayLayer() {
  if (overlayLayer) return;
  overlayLayer = document.createElement("div");
  overlayLayer.className = "foodpick-layer";
  document.body.appendChild(overlayLayer);
}

function showOverlay(img, item) {
  ensureOverlayLayer();
  let ov = overlays.get(img);
  if (!ov) {
    ov = document.createElement("div");
    ov.className = "foodpick-overlay";
    const label = document.createElement("div");
    label.className = "foodpick-label";
    ov.appendChild(label);
    overlayLayer.appendChild(ov);
    overlays.set(img, ov);
  }
  ov.querySelector(".foodpick-label").textContent = item;
  positionOverlay(ov, img);
}

function removeOverlay(img) {
  const ov = overlays.get(img);
  if (ov) {
    ov.remove();
    overlays.delete(img);
  }
}

function clearAllOverlays() {
  for (const ov of overlays.values()) ov.remove();
  overlays.clear();
}

function positionOverlay(ov, img) {
  const r = img.getBoundingClientRect();
  const offscreen =
    r.width === 0 ||
    r.height === 0 ||
    r.bottom < 0 ||
    r.right < 0 ||
    r.top > window.innerHeight ||
    r.left > window.innerWidth;
  if (offscreen) {
    ov.style.display = "none";
    return;
  }
  ov.style.display = "block";
  ov.style.left = r.left + "px";
  ov.style.top = r.top + "px";
  ov.style.width = r.width + "px";
  ov.style.height = r.height + "px";
}

function repositionAll() {
  for (const [img, ov] of overlays) {
    if (!img.isConnected) {
      ov.remove();
      overlays.delete(img);
      continue;
    }
    positionOverlay(ov, img);
  }
}

function isInViewport(img) {
  const r = img.getBoundingClientRect();
  return r.bottom > 0 && r.top < window.innerHeight && r.width > 0;
}

// --- SPA navigation --------------------------------------------------------

function watchPlaceChanges() {
  let last = location.href;
  setInterval(async () => {
    if (location.href === last) return;
    last = location.href;
    const newPlace = parsePlaceId();
    if (newPlace !== state.placeId) {
      clearAllOverlays();
      for (const img of tracked) img.__fpKey = null;
      await loadPlaceAndMenu();
      for (const img of tracked) if (isInViewport(img)) classify(img);
    }
  }, 800);
}

// --- best-effort menu scraper ----------------------------------------------

function autoExtractMenu() {
  const priceRe = /(?:[$€£¥₹]|RM|Rp|R\$|US\$)\s?\d+(?:[.,]\d{1,2})?/;
  const found = new Set();
  const els = document.querySelectorAll("div, span, li, td, p");
  for (const el of els) {
    if (el.children.length > 3) continue;
    const t = (el.textContent || "").trim();
    if (!t || t.length > 80 || /\n/.test(t)) continue;
    if (!priceRe.test(t)) continue;
    const name = t
      .replace(priceRe, "")
      .replace(/[•·|–—-]+\s*$/, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (name.length >= 3 && name.length <= 60 && /[a-zA-Z]/.test(name)) {
      found.add(name);
    }
  }
  return Array.from(found).slice(0, 120);
}

// --- util ------------------------------------------------------------------

function shortHash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
