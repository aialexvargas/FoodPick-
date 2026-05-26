const apiKeyEl = document.getElementById("apiKey");
const modelEl = document.getElementById("model");
const enabledEl = document.getElementById("enabled");
const statusEl = document.getElementById("status");

restore();

document.getElementById("save").addEventListener("click", save);

async function restore() {
  const { settings } = await chrome.storage.local.get("settings");
  const s = settings || {};
  apiKeyEl.value = s.apiKey || "";
  modelEl.value = s.model || "claude-opus-4-7";
  enabledEl.checked = s.enabled !== false;
}

async function save() {
  const settings = {
    apiKey: apiKeyEl.value.trim(),
    model: modelEl.value,
    enabled: enabledEl.checked,
  };
  await chrome.storage.local.set({ settings });
  statusEl.textContent = "Saved.";
  setTimeout(() => (statusEl.textContent = ""), 1500);
}
