const els = {
  keyWarn: document.getElementById("keyWarn"),
  noPlace: document.getElementById("noPlace"),
  placeBox: document.getElementById("placeBox"),
  placeName: document.getElementById("placeName"),
  menu: document.getElementById("menu"),
  save: document.getElementById("save"),
  extract: document.getElementById("extract"),
  status: document.getElementById("status"),
};

let placeId = null;

document.getElementById("openOptions").addEventListener("click", openOptions);
document.getElementById("openOptions2").addEventListener("click", openOptions);
els.save.addEventListener("click", saveMenu);
els.extract.addEventListener("click", autoExtract);

main();

async function main() {
  const { settings } = await chrome.storage.local.get("settings");
  if (!settings || !settings.apiKey) els.keyWarn.hidden = false;

  const place = await getActivePlace();
  if (!place || !place.placeId) {
    els.noPlace.hidden = false;
    return;
  }
  placeId = place.placeId;
  els.placeBox.hidden = false;
  els.placeName.textContent = place.name || place.placeId;

  const key = "menu::" + placeId;
  const stored = await chrome.storage.local.get(key);
  els.menu.value = (stored[key] && stored[key].text) || "";
}

async function getActivePlace() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return null;
  try {
    return await chrome.tabs.sendMessage(tab.id, { type: "getPlace" });
  } catch (_) {
    return null; // content script not present on this page
  }
}

async function saveMenu() {
  if (!placeId) return;
  const text = els.menu.value.trim();
  await chrome.storage.local.set({ ["menu::" + placeId]: { text } });
  flash("Saved. Scroll the photos to see matches.");
}

async function autoExtract() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;
  flash("Scanning page…");
  let resp;
  try {
    resp = await chrome.tabs.sendMessage(tab.id, { type: "autoExtractMenu" });
  } catch (_) {
    flash("Could not read the page.");
    return;
  }
  const items = (resp && resp.items) || [];
  if (!items.length) {
    flash("No menu items found — type them in manually.");
    return;
  }
  const existing = els.menu.value.trim();
  const merged = mergeLines(existing, items);
  els.menu.value = merged;
  flash("Found " + items.length + " candidates — review, then Save.");
}

function mergeLines(existing, items) {
  const seen = new Set();
  const out = [];
  const push = (line) => {
    const k = line.trim().toLowerCase();
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push(line.trim());
  };
  existing.split("\n").forEach(push);
  items.forEach(push);
  return out.join("\n");
}

function flash(msg) {
  els.status.textContent = msg;
}

function openOptions(e) {
  if (e) e.preventDefault();
  chrome.runtime.openOptionsPage();
}
