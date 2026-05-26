// FoodPick background service worker.
// Holds the Anthropic API key and performs vision classification of review
// photos against a restaurant's menu. The content script never sees the key.

const API_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MODEL = "claude-opus-4-7";
const MAX_CONCURRENCY = 3;
const CACHE_LIMIT = 800;

const SYSTEM_INSTRUCTIONS =
  "You match a single food photo to one item on a restaurant's menu.\n" +
  "You are given the restaurant's menu, then a photo. Identify the one menu " +
  "item the photo most likely shows.\n" +
  "Reply with ONLY the exact menu item name, copied verbatim from the menu — " +
  "no extra words, quotes, or punctuation.\n" +
  "If the photo does not clearly show any listed item, or is not a dish " +
  "(e.g. interior, storefront, people, menu card, receipt), reply with " +
  "exactly: NONE";

// cacheKey -> classified item string ("" means no match)
const cache = new Map();
// cacheKey -> in-flight Promise (dedupes concurrent requests for same photo)
const inflight = new Map();

let persistTimer = null;
let active = 0;
const waiters = [];

loadCache();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "classify") {
    handleClassify(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true; // keep the message channel open for the async response
  }
  return false;
});

async function handleClassify({ imageUrl, menuText, cacheKey }) {
  if (cache.has(cacheKey)) return { item: cache.get(cacheKey), cached: true };
  if (inflight.has(cacheKey)) return inflight.get(cacheKey);

  const p = runClassification(imageUrl, menuText, cacheKey).finally(() =>
    inflight.delete(cacheKey)
  );
  inflight.set(cacheKey, p);
  return p;
}

async function runClassification(imageUrl, menuText, cacheKey) {
  const { apiKey, model } = await getSettings();
  if (!apiKey) return { error: "No API key set. Open FoodPick options." };

  await acquire();
  try {
    const { base64, mediaType } = await fetchImageAsBase64(imageUrl);
    const item = await callAnthropic({ apiKey, model, menuText, base64, mediaType });
    cacheSet(cacheKey, item);
    return { item };
  } finally {
    release();
  }
}

async function callAnthropic({ apiKey, model, menuText, base64, mediaType }) {
  const body = {
    model: model || DEFAULT_MODEL,
    max_tokens: 64,
    system: [
      { type: "text", text: SYSTEM_INSTRUCTIONS },
      // The menu is identical across every photo for a place, so it is the
      // cacheable prefix. The per-photo image lives in the user turn after it.
      { type: "text", text: "Menu:\n" + menuText, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } },
          { type: "text", text: "Which menu item does this photo show? Reply with the exact item name, or NONE." },
        ],
      },
    ],
  };

  const resp = await fetch(API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    let detail = resp.status + " " + resp.statusText;
    try {
      const err = await resp.json();
      if (err && err.error && err.error.message) detail = err.error.message;
    } catch (_) {}
    throw new Error("Anthropic API error: " + detail);
  }

  const data = await resp.json();
  const text = (data.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join(" ")
    .trim();

  if (!text || /^none$/i.test(text)) return "";
  return text;
}

async function fetchImageAsBase64(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error("Image fetch failed: " + resp.status);
  const buf = await resp.arrayBuffer();
  let mediaType = (resp.headers.get("content-type") || "").split(";")[0].trim();
  if (!/^image\/(jpeg|png|gif|webp)$/.test(mediaType)) mediaType = "image/jpeg";
  return { base64: arrayBufferToBase64(buf), mediaType };
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// --- concurrency limiter ---------------------------------------------------

function acquire() {
  if (active < MAX_CONCURRENCY) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiters.push(resolve));
}

function release() {
  const next = waiters.shift();
  if (next) next();
  else active--;
}

// --- result cache ----------------------------------------------------------

function cacheSet(key, value) {
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) {
    const drop = cache.size - CACHE_LIMIT;
    let i = 0;
    for (const k of cache.keys()) {
      if (i++ >= drop) break;
      cache.delete(k);
    }
  }
  schedulePersist();
}

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const obj = {};
    for (const [k, v] of cache) obj[k] = v;
    chrome.storage.local.set({ fpCache: obj });
  }, 1000);
}

async function loadCache() {
  try {
    const { fpCache } = await chrome.storage.local.get("fpCache");
    if (fpCache) for (const k of Object.keys(fpCache)) cache.set(k, fpCache[k]);
  } catch (_) {}
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return {
    apiKey: (settings && settings.apiKey) || "",
    model: (settings && settings.model) || DEFAULT_MODEL,
  };
}
