// Memos Clipper — side panel.
// 设置（host/token/visibility/快捷键）+ 选区编辑（作为页面内编辑器之外的输入入口）。

const state = {
  tabId: null,
  page: null,
  settings: null,
  draft: null,
  color: "yellow",
  selectedTags: [],
  recentTags: [],
  lastSelectedTags: []
};

const elements = {
  pageTitle: document.querySelector("#page-title"),
  status: document.querySelector("#status"),
  settingsPanel: document.querySelector("#settings-panel"),
  selectionPanel: document.querySelector("#selection-panel"),
  settingsToggle: document.querySelector("#settings-toggle"),
  settingsState: document.querySelector("#settings-state"),
  host: document.querySelector("#host"),
  token: document.querySelector("#token"),
  visibility: document.querySelector("#visibility"),
  enableSaveImage: document.querySelector("#enable-save-image"),
  showSelectionToolbar: document.querySelector("#show-selection-toolbar"),
  activationShortcut: document.querySelector("#activation-shortcut"),
  clipShortcut: document.querySelector("#clip-shortcut"),
  saveSettings: document.querySelector("#save-settings"),
  testSettings: document.querySelector("#test-settings"),
  draftState: document.querySelector("#draft-state"),
  quote: document.querySelector("#quote"),
  note: document.querySelector("#note"),
  tags: document.querySelector("#tags"),
  selectedTags: document.querySelector("#selected-tags"),
  recentTags: document.querySelector("#recent-tags"),
  saveAnnotation: document.querySelector("#save-annotation")
};

init();

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "DRAFT_UPDATED" && message.tabId === state.tabId) {
    state.draft = message.draft;
    if (state.draft) {
      resetDraftForm();
    }
    renderDraft();
  }
});

async function init() {
  bindEvents();
  await loadSettings();
  await loadTagState();
  await refreshPageState();
}

function bindEvents() {
  document.addEventListener("keydown", handleGlobalKeydown, true);

  elements.settingsToggle.addEventListener("click", () => {
    setSettingsPanelVisible(elements.settingsPanel.hidden);
  });

  elements.saveSettings.addEventListener("click", saveSettings);
  elements.testSettings.addEventListener("click", testSettings);
  elements.saveAnnotation.addEventListener("click", saveAnnotation);
  elements.note.addEventListener("keydown", handleSubmitShortcut);
  elements.tags.addEventListener("keydown", handleTagInputKeydown);
  elements.tags.addEventListener("blur", commitTagInput);

  document.querySelectorAll(".swatch").forEach((button) => {
    button.addEventListener("click", () => {
      state.color = button.dataset.color;
      document.querySelectorAll(".swatch").forEach((item) => item.classList.toggle("is-selected", item === button));
    });
  });
}

function handleGlobalKeydown(event) {
  if (event.key !== "Escape") {
    return;
  }
  if (!elements.settingsPanel.hidden) {
    event.preventDefault();
    event.stopPropagation();
    setSettingsPanelVisible(false);
    return;
  }
  if (!elements.selectionPanel.hidden && state.draft) {
    event.preventDefault();
    event.stopPropagation();
    cancelDraft();
  }
}

async function cancelDraft() {
  try {
    await sendRuntime({ type: "CLEAR_DRAFT", tabId: state.tabId });
  } catch {
    // 本地仍可清除可见草稿。
  }
  state.draft = null;
  resetDraftForm();
  renderDraft();
}

async function loadSettings() {
  const response = await sendRuntime({ type: "GET_SETTINGS" });
  state.settings = response.settings;
  renderSettings();
}

async function loadRecentTags() {
  try {
    const response = await sendRuntime({ type: "GET_RECENT_TAGS" });
    state.recentTags = normalizeTagList(response.tags || []);
    renderTagPicker();
  } catch {
    state.recentTags = [];
    renderTagPicker();
  }
}

async function loadLastSelectedTags() {
  try {
    const response = await sendRuntime({ type: "GET_LAST_SELECTED_TAGS" });
    state.lastSelectedTags = normalizeTagList(response.tags || []);
    setSelectedTags(state.lastSelectedTags);
  } catch {
    state.lastSelectedTags = [];
    setSelectedTags([]);
  }
}

async function loadTagState() {
  await Promise.all([loadRecentTags(), loadLastSelectedTags()]);
}

function renderSettings() {
  elements.host.value = state.settings?.host || "";
  elements.visibility.value = state.settings?.visibility || "PRIVATE";
  elements.enableSaveImage.checked = state.settings?.enableSaveImage ?? true;
  elements.showSelectionToolbar.checked = state.settings?.showSelectionToolbar ?? true;
  elements.activationShortcut.value = state.settings?.activationShortcut || "Ctrl+E";
  elements.clipShortcut.value = state.settings?.clipShortcut || "Ctrl+O";
  elements.token.placeholder = state.settings?.hasToken ? "Saved (leave blank to keep)" : "Create one in Memos → Settings → Access Tokens";

  const connected = Boolean(state.settings?.hasToken && state.settings?.host);
  elements.settingsState.textContent = connected ? "Saved" : "Not connected";
  elements.settingsState.classList.toggle("connected", connected);
}

function setSettingsPanelVisible(visible) {
  elements.settingsPanel.hidden = !visible;
  elements.settingsToggle.setAttribute("aria-expanded", String(visible));
}

async function refreshPageState() {
  clearStatus();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.tabId = tab?.id ?? null;
    if (!state.tabId) {
      throw new Error("No active tab was found.");
    }

    state.page = await chrome.tabs.sendMessage(state.tabId, { type: "GET_PAGE_CONTEXT" });
    elements.pageTitle.textContent = state.page.title || state.page.url || "Untitled page";

    const draftResponse = await sendRuntime({ type: "GET_DRAFT", tabId: state.tabId });
    state.draft = draftResponse.draft;
    if (state.draft) {
      resetDraftForm();
    }
    renderDraft();
  } catch (error) {
    state.page = null;
    state.draft = null;
    elements.pageTitle.textContent = "Page unavailable";
    renderDraft();
    showStatus(readableError(error), "error");
  }
}

function renderDraft() {
  const quote = state.draft?.quote || state.draft?.selector?.exact;
  elements.selectionPanel.hidden = !quote;
  elements.quote.textContent = quote || "No selection captured.";
  elements.draftState.textContent = quote ? "Ready" : "Empty";
  elements.draftState.classList.toggle("connected", Boolean(quote));
  elements.saveAnnotation.disabled = !quote;
}

function settingsPayload() {
  const token = elements.token.value.trim();
  const payload = {
    host: elements.host.value.trim(),
    visibility: elements.visibility.value,
    enableSaveImage: elements.enableSaveImage.checked,
    showSelectionToolbar: elements.showSelectionToolbar.checked,
    activationShortcut: elements.activationShortcut.value.trim() || "Ctrl+E",
    clipShortcut: elements.clipShortcut.value.trim() || "Ctrl+O"
  };
  if (token) {
    payload.token = token;
  }
  return payload;
}

async function saveSettings() {
  clearStatus();
  try {
    const response = await sendRuntime({ type: "SAVE_SETTINGS", settings: settingsPayload() });
    state.settings = response.settings;
    elements.token.value = "";
    renderSettings();
    setSettingsPanelVisible(false);
    showStatus("Settings saved.", "success");
  } catch (error) {
    showStatus(readableError(error), "error");
  }
}

async function testSettings() {
  clearStatus();
  try {
    const response = await sendRuntime({ type: "TEST_CONNECTION", settings: settingsPayload() });
    const result = response.result || {};
    showStatus(`Connected to ${result.host} as ${result.user}.`, "success");
    await loadSettings();
  } catch (error) {
    showStatus(readableError(error), "error");
  }
}

async function saveAnnotation() {
  if (!state.draft) {
    return;
  }

  clearStatus();
  elements.saveAnnotation.disabled = true;

  const annotation = {
    url: state.draft.url,
    title: state.draft.title || "",
    quote: state.draft.quote || state.draft.selector?.exact || "",
    note: elements.note.value.trim(),
    tags: currentSelectedTags(),
    color: state.color
  };

  try {
    const response = await sendRuntime({
      type: "SAVE_ANNOTATION",
      tabId: state.tabId,
      annotation
    });
    state.draft = null;
    elements.note.value = "";
    state.lastSelectedTags = normalizeTagList(annotation.tags);
    setSelectedTags(state.lastSelectedTags);
    await loadRecentTags();
    renderDraft();
    showStatus("Memo saved to Memos.", "success");
  } catch (error) {
    showStatus(readableError(error), "error");
    renderDraft();
  }
}

function resetDraftForm() {
  elements.note.value = "";
  setSelectedTags(state.lastSelectedTags);
}

function handleSubmitShortcut(event) {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !elements.saveAnnotation.disabled) {
    event.preventDefault();
    saveAnnotation();
  }
}

function handleTagInputKeydown(event) {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !elements.saveAnnotation.disabled) {
    event.preventDefault();
    commitTagInput();
    saveAnnotation();
    return;
  }
  if (event.key === "Enter" || event.key === ",") {
    event.preventDefault();
    commitTagInput();
    return;
  }
  if (event.key === "Backspace" && !elements.tags.value && state.selectedTags.length) {
    event.preventDefault();
    removeSelectedTag(state.selectedTags[state.selectedTags.length - 1]);
  }
}

function commitTagInput() {
  const tags = parseTags(elements.tags.value);
  if (!tags.length) {
    return;
  }
  elements.tags.value = "";
  tags.forEach(addSelectedTag);
}

function currentSelectedTags() {
  commitTagInput();
  return state.selectedTags.slice();
}

function setSelectedTags(tags) {
  state.selectedTags = normalizeTagList(tags);
  elements.tags.value = "";
  renderTagPicker();
}

function addSelectedTag(tag) {
  const normalized = normalizeTagList([tag])[0];
  if (!normalized) {
    return;
  }
  if (!state.selectedTags.some((item) => item.toLowerCase() === normalized.toLowerCase())) {
    state.selectedTags.push(normalized);
  }
  renderTagPicker();
  rememberTags([normalized]);
}

async function rememberTags(tags) {
  try {
    const response = await sendRuntime({ type: "REMEMBER_TAGS", tags });
    state.recentTags = normalizeTagList(response.tags || []);
    renderTagPicker();
  } catch {
    // 最近标签建议是辅助功能，失败不影响保存。
  }
}

function removeSelectedTag(tag) {
  const key = String(tag || "").toLowerCase();
  state.selectedTags = state.selectedTags.filter((item) => item.toLowerCase() !== key);
  renderTagPicker();
}

function renderTagPicker() {
  elements.selectedTags.textContent = "";
  for (const tag of state.selectedTags) {
    const chip = document.createElement("span");
    chip.className = "tag-chip";
    const text = document.createElement("span");
    text.textContent = tag;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "x";
    remove.title = `Remove ${tag}`;
    remove.setAttribute("aria-label", `Remove ${tag}`);
    remove.addEventListener("click", () => removeSelectedTag(tag));
    chip.append(text, remove);
    elements.selectedTags.append(chip);
  }

  elements.recentTags.textContent = "";
  const selected = new Set(state.selectedTags.map((tag) => tag.toLowerCase()));
  const candidates = state.recentTags.filter((tag) => !selected.has(tag.toLowerCase())).slice(0, 12);
  elements.recentTags.hidden = !candidates.length;
  for (const tag of candidates) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = tag;
    button.addEventListener("click", () => {
      addSelectedTag(tag);
      elements.tags.focus();
    });
    elements.recentTags.append(button);
  }
}

function parseTags(value) {
  if (Array.isArray(value)) {
    return normalizeTagList(value);
  }
  return String(value || "")
    .split(",")
    .flatMap((item) => item.split(/\s+/))
    .filter(Boolean)
    .map((tag) => tag.trim());
}

function normalizeTagList(tags) {
  const seen = new Set();
  const normalized = [];
  for (const raw of tags) {
    const tag = String(raw || "")
      .trim()
      .replace(/^#+/, "")
      .replace(/\s+/g, "-");
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalized.push(tag);
  }
  return normalized;
}

function showStatus(message, type = "") {
  elements.status.textContent = message;
  elements.status.className = `status visible ${type}`.trim();
}

function clearStatus() {
  elements.status.textContent = "";
  elements.status.className = "status";
}

async function sendRuntime(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) {
    throw new Error(response?.error || "Extension request failed.");
  }
  return response;
}

function readableError(error) {
  return error?.message || String(error);
}
