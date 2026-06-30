// Memos Clipper — service worker (MV3).
// 所有 UI（content script / sidepanel）都不直接访问 chrome.storage 或网络，
// 全部通过 chrome.runtime.sendMessage 发到这里统一处理（统一信封 { ok, ... } / { ok:false, error }）。
// 后端是 Memos：POST /api/v1/memos 创建 memo，POST /api/v1/attachments 上传附件。

const SETTINGS_KEY = "settings";
const DRAFT_PREFIX = "draft:";
const RECENT_TAGS_KEY = "recentTags";
const LAST_SELECTED_TAGS_KEY = "lastSelectedTags";
const MEMOS_API_PREFIX = "/api/v1";

const DEFAULT_VISIBILITY = "PRIVATE";
const DEFAULT_SHOW_SELECTION_TOOLBAR = true;
const DEFAULT_SAVE_IMAGE = true;
const DEFAULT_ACTIVATION_SHORTCUT = "Ctrl+E";
const DEFAULT_CLIP_SHORTCUT = "Ctrl+O";
const DEBUG = true;

const VISIBILITY_VALUES = ["PRIVATE", "PROTECTED", "PUBLIC"];
const IMAGE_MENU_ID = "memos-save-image";

chrome.runtime.onInstalled.addListener(setupExtension);
chrome.runtime.onStartup?.addListener(setupExtension);

chrome.action.onClicked.addListener(async (tab) => {
  // 点击扩展图标打开原生侧边栏（在用户手势中调用）。
  try {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch {
    // 某些页面/窗口不允许打开侧边栏。
  }
});

chrome.contextMenus?.onClicked.addListener(onContextMenuClicked);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((payload) => sendResponse({ ok: true, ...payload }))
    .catch((error) => sendResponse({ ok: false, error: formatError(error) }));
  return true;
});

async function setupExtension() {
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  } catch {
    // 旧版本 Chromium 不支持 setAccessLevel。
  }
  try {
    await chrome.storage.session?.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  } catch {
    // storage.session 默认仅限可信上下文。
  }
  await refreshContextMenu();
}

// ---------------------------------------------------------------------------
// 消息中枢
// ---------------------------------------------------------------------------

async function handleMessage(message, sender) {
  switch (message?.type) {
    case "GET_SETTINGS":
      return { settings: sanitizeSettings(await getSettings()) };

    case "SAVE_SETTINGS":
      return { settings: await saveSettingsAndNotify(message.settings) };

    case "TEST_CONNECTION":
      return { result: await testConnection(message.settings) };

    case "CAPTURE_DRAFT":
      return captureDraft(message.draft, sender);

    case "GET_DRAFT":
      return { draft: await getDraft(message.tabId) };

    case "CLEAR_DRAFT":
      await clearDraft(message.tabId);
      return {};

    case "GET_RECENT_TAGS":
      return { tags: await getRecentTags() };

    case "GET_LAST_SELECTED_TAGS":
      return { tags: await getLastSelectedTags() };

    case "REMEMBER_TAGS":
      return { tags: await rememberRecentTags(message.tags || []) };

    case "CONTENT_READY":
      return contentReady(message.page);

    case "SAVE_ANNOTATION":
      return { memo: await saveMemo(message.annotation, sender?.tab?.id) };

    case "SAVE_CLIPPING":
      return { memo: await saveClipping(message.clipping, sender?.tab?.id) };

    case "SAVE_IMAGE":
      return { memo: await saveImage(message.image, sender?.tab) };

    case "SAVE_TWEET":
      return { memo: await saveTweet(message.tweet, sender?.tab?.id) };

    default:
      throw new Error(`Unknown message type: ${message?.type || "empty"}`);
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function getSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  return data[SETTINGS_KEY] || {};
}

async function saveSettings(rawSettings = {}) {
  const existing = await getSettings();
  const settings = buildSettings(rawSettings, existing);
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  return settings;
}

async function saveSettingsAndNotify(rawSettings = {}) {
  const settings = sanitizeSettings(await saveSettings(rawSettings));
  await notifySettingsUpdated(settings);
  await refreshContextMenu();
  return settings;
}

async function notifySettingsUpdated(settings) {
  try {
    const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
    await Promise.allSettled(
      tabs.map((tab) => (tab.id == null ? null : chrome.tabs.sendMessage(tab.id, { type: "SETTINGS_UPDATED", settings })))
    );
  } catch {
    // 下次页面加载时会重新读取设置。
  }
}

function buildSettings(rawSettings = {}, existing = {}) {
  const settings = {
    host: normalizeHost(rawSettings.host ?? existing.host ?? ""),
    token: (rawSettings.token ?? existing.token ?? "").trim(),
    visibility: normalizeVisibility(rawSettings.visibility ?? existing.visibility ?? DEFAULT_VISIBILITY),
    showSelectionToolbar: rawSettings.showSelectionToolbar ?? existing.showSelectionToolbar ?? DEFAULT_SHOW_SELECTION_TOOLBAR,
    enableSaveImage: rawSettings.enableSaveImage ?? existing.enableSaveImage ?? DEFAULT_SAVE_IMAGE,
    activationShortcut: normalizeShortcut(rawSettings.activationShortcut || existing.activationShortcut || DEFAULT_ACTIVATION_SHORTCUT),
    clipShortcut: normalizeShortcut(rawSettings.clipShortcut || existing.clipShortcut || DEFAULT_CLIP_SHORTCUT)
  };

  if (!settings.host) {
    throw new Error("Memos host is required (e.g. https://memos.example.com).");
  }
  if (!settings.token) {
    throw new Error("Memos access token is required.");
  }

  return settings;
}

function sanitizeSettings(settings = {}) {
  const hasToken = Boolean(settings.token);
  return {
    host: settings.host || "",
    visibility: settings.visibility || DEFAULT_VISIBILITY,
    showSelectionToolbar: settings.showSelectionToolbar ?? DEFAULT_SHOW_SELECTION_TOOLBAR,
    enableSaveImage: settings.enableSaveImage ?? DEFAULT_SAVE_IMAGE,
    activationShortcut: settings.activationShortcut || DEFAULT_ACTIVATION_SHORTCUT,
    clipShortcut: settings.clipShortcut || DEFAULT_CLIP_SHORTCUT,
    hasToken
  };
}

async function getReadySettings() {
  const settings = await getSettings();
  if (!settings.host || !settings.token) {
    throw new Error("Open the side panel and configure your Memos host and access token first.");
  }
  return settings;
}

function normalizeHost(value) {
  let host = String(value || "").trim();
  host = host.replace(/\/+$/, ""); // 去尾斜杠
  host = host.replace(/\/api\/v\d+$/i, ""); // 去误带的 /api/v1
  if (host && !/^https?:\/\//i.test(host)) {
    host = `https://${host}`;
  }
  return host;
}

function normalizeVisibility(value) {
  const v = String(value || "").toUpperCase();
  return VISIBILITY_VALUES.includes(v) ? v : DEFAULT_VISIBILITY;
}

// ---------------------------------------------------------------------------
// Memos API
// ---------------------------------------------------------------------------

function memosUrl(settings, path) {
  return path.startsWith("http") ? path : `${settings.host}${MEMOS_API_PREFIX}${path}`;
}

async function memosRequest(settings, path, options = {}) {
  const method = options.method || "GET";
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${settings.token}`
  };

  let body;
  if (options.formData instanceof FormData) {
    // multipart/form-data：不设 Content-Type，交给 fetch 自动生成 boundary。
    body = options.formData;
  } else {
    headers["Content-Type"] = "application/json";
    body = options.body ? JSON.stringify(options.body) : undefined;
  }

  debugLog("memosRequest:start", { method, path });
  const response = await fetch(memosUrl(settings, path), {
    method,
    cache: "no-store",
    headers,
    body
  });

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }

  if (!response.ok) {
    const message = extractErrorMessage(payload) || `Request failed with ${response.status}.`;
    debugWarn("memosRequest:failed", { method, path, status: response.status, message });
    const error = new Error(`${message} (${response.status} ${method} ${path})`);
    error.status = response.status;
    error.payload = payload;
    error.path = path;
    error.method = method;
    throw error;
  }

  debugLog("memosRequest:ok", { method, path, status: response.status });
  return payload;
}

function extractErrorMessage(payload) {
  if (!payload) return "";
  if (typeof payload === "string") return payload;
  return payload.message || payload.error || payload.detail || "";
}

async function testConnection(rawSettings) {
  const settings = buildSettings(rawSettings, await getSettings());
  const user = await memosRequest(settings, "/users/me");
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  await notifySettingsUpdated(sanitizeSettings(settings));
  await refreshContextMenu();
  const name = user?.name || user?.username || user?.nickname || "connected";
  return { host: settings.host, user: name };
}

async function createMemo(settings, { content, visibility, attachments }) {
  const body = {
    content,
    visibility: normalizeVisibility(visibility || settings.visibility)
  };
  if (Array.isArray(attachments) && attachments.length) {
    body.attachments = attachments;
  }
  return memosRequest(settings, "/memos", { method: "POST", body });
}

async function listMemos(settings, { filter, pageSize } = {}) {
  const params = new URLSearchParams();
  if (filter) params.set("filter", filter);
  if (pageSize) params.set("pageSize", String(pageSize));
  const query = params.toString();
  return memosRequest(settings, `/memos${query ? `?${query}` : ""}`);
}

async function uploadAttachment(settings, { blob, filename }) {
  const formData = new FormData();
  formData.append("file", blob, filename || "image");
  return memosRequest(settings, "/attachments", { method: "POST", formData });
}

// service worker 没有 FileReader，用 atob 把 data URL 还原成 Blob。
function dataUrlToBlob(dataUrl) {
  const match = /^data:([^;,]*)(?:;([^,]*))?,(.*)$/s.exec(dataUrl || "");
  if (!match) {
    throw new Error("Invalid image data URL.");
  }
  const type = match[1] || "application/octet-stream";
  const meta = match[2] || "";
  const data = match[3];
  if (meta.toLowerCase().includes("base64")) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type });
  }
  return new Blob([decodeURIComponent(data)], { type });
}

// ---------------------------------------------------------------------------
// 业务：划线 / 剪藏 / 存图
// ---------------------------------------------------------------------------

async function saveMemo(input, tabId) {
  const settings = await getReadySettings();
  if (!input?.url || !input.quote) {
    throw new Error("Highlight is missing its page URL or quote.");
  }

  const memo = {
    url: input.url,
    title: input.title || "",
    quote: collapseWhitespace(input.quote),
    note: input.note || "",
    tags: normalizeTags(input.tags),
    color: input.color || "yellow",
    createdAt: input.createdAt || new Date().toISOString()
  };

  debugLog("saveMemo:start", { url: memo.url, quoteLength: memo.quote.length, tabId });
  const content = renderMemoMarkdown(memo);
  const created = await createMemo(settings, { content });

  await rememberRecentTags(memo.tags);
  await rememberLastSelectedTags(memo.tags);
  await clearDraft(tabId);

  return created;
}

async function saveClipping(input = {}, tabId) {
  const settings = await getReadySettings();
  const markdown = String(input.markdown || "").trim();
  if (!input.url || !markdown) {
    throw new Error("Could not extract clipping content from this page.");
  }

  const title = collapseWhitespace(input.title || getUrlHost(input.url) || "Untitled page") || "Untitled page";
  debugLog("saveClipping:start", { url: input.url, title, markdownLength: markdown.length, tabId });
  const content = renderClippingMarkdown({ ...input, title, markdown });
  return createMemo(settings, { content });
}

async function saveImage(input = {}, tab) {
  const settings = await getReadySettings();
  if (!input?.dataUrl) {
    throw new Error("No image data captured.");
  }

  const blob = dataUrlToBlob(input.dataUrl);
  const filename = input.filename || `image-${Date.now()}.${guessExtension(input.type, blob.type)}`;
  debugLog("saveImage:upload", { filename, type: blob.type, size: blob.size });
  const attachment = await uploadAttachment(settings, { blob, filename });

  const pageUrl = input.pageUrl || tab?.url || "";
  const pageTitle = input.pageTitle || tab?.title || pageUrl;
  const content = renderImageMemoMarkdown({ pageUrl, pageTitle });

  const attachmentName = attachment?.name || (attachment?.uid ? `attachments/${attachment.uid}` : "");
  const attachments = attachmentName ? [{ name: attachmentName }] : undefined;
  const created = await createMemo(settings, { content, attachments });

  debugLog("saveImage:done", { attachmentName, memoName: created?.name });
  return created;
}

function guessExtension(type, blobType) {
  const mime = String(type || blobType || "").toLowerCase();
  if (mime.includes("png")) return "png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("gif")) return "gif";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("svg")) return "svg";
  return "png";
}

// 推文 memo：作者 + 正文 + 引用 + 互动数据 + 来源链接 + 图片附件。
// 图片在 content script 上下文已抓成 dataUrl，这里逐张转 blob 上传为附件。
async function saveTweet(input = {}, tabId) {
  const settings = await getReadySettings();
  const tweet = {
    text: (input.text || "").trim(), // 保留换行，不用 collapseWhitespace
    author: input.author || "",
    authorHandle: input.authorHandle || "",
    quotedText: input.quotedText || "",
    quotedAuthor: input.quotedAuthor || "",
    cardText: input.cardText || "",
    tweetUrl: input.tweetUrl || "",
    metrics: input.metrics || { replies: "0", retweets: "0", likes: "0", views: "0" },
    images: Array.isArray(input.images) ? input.images : []
  };

  debugLog("saveTweet:start", {
    url: tweet.tweetUrl,
    textLen: tweet.text.length,
    images: tweet.images.length,
    tabId
  });

  // 逐张上传为附件，单张失败跳过（文字照存）。
  const attachments = [];
  for (const img of tweet.images) {
    try {
      const blob = dataUrlToBlob(img.dataUrl);
      const filename =
        img.filename || `tweet-image-${Date.now()}.${guessExtension(img.type, blob.type)}`;
      const attachment = await uploadAttachment(settings, { blob, filename });
      const name = attachment?.name || (attachment?.uid ? `attachments/${attachment.uid}` : "");
      if (name) attachments.push({ name });
    } catch (error) {
      debugWarn("saveTweet:image-skip", { message: formatError(error) });
    }
  }

  const content = renderTweetMarkdown(tweet);
  const created = await createMemo(settings, {
    content,
    visibility: settings.visibility,
    attachments: attachments.length ? attachments : undefined
  });

  debugLog("saveTweet:done", { memoName: created?.name, attachments: attachments.length });
  return created;
}

// ---------------------------------------------------------------------------
// Markdown 渲染
// ---------------------------------------------------------------------------

// 划线 memo：引用原文 + 笔记 + 来源链接 + #标签
function renderMemoMarkdown(memo) {
  const lines = [`> ${memo.quote}`];
  if (memo.note && memo.note.trim()) {
    lines.push("");
    lines.push(memo.note.trim());
  }
  lines.push("");
  lines.push(`🔗 [${memo.title || memo.url}](${memo.url})`);

  const tags = [`#clip/${safeTag(getUrlHost(memo.url))}`];
  if (memo.color) tags.push(`#color/${memo.color}`);
  for (const tag of memo.tags) tags.push(formatTag(tag));
  lines.push("");
  lines.push(tags.join(" "));

  return lines.join("\n");
}

// 剪藏 memo：标题 + 来源 + 正文
function renderClippingMarkdown(clipping) {
  const title = clipping.title || clipping.url;
  const host = getUrlHost(clipping.url);
  const lines = [`# ${title}`, "", `Source: [${title}](${clipping.url})`, ""];
  if (clipping.author && clipping.author !== host) {
    lines.push(`Author: ${clipping.author}`, "");
  }
  lines.push(clipping.markdown.trim());
  lines.push("");
  lines.push(`#clip/${safeTag(host)} #clipping`);
  return lines.join("\n");
}

// 存图 memo：来源链接（图片由 attachments 关联，Memos 自动渲染缩略图）
function renderImageMemoMarkdown({ pageUrl, pageTitle }) {
  const host = getUrlHost(pageUrl);
  const title = pageTitle || pageUrl || "page";
  const lines = [];
  if (pageUrl) {
    lines.push(`Saved image from [${title}](${pageUrl})`, "");
  } else {
    lines.push("Saved image", "");
  }
  lines.push(`#clip/${safeTag(host || "unknown")} #image`);
  return lines.join("\n");
}

// 推文 memo：作者/handle + 正文 + 卡片 + 引用 + 互动数据 + 来源链接 + #标签
function renderTweetMarkdown(tweet) {
  const lines = [];

  if (tweet.author) {
    lines.push(`**${tweet.author}**${tweet.authorHandle ? ` (${tweet.authorHandle})` : ""}`, "");
  }
  if (tweet.text) {
    lines.push(tweet.text, "");
  }
  if (tweet.cardText) {
    lines.push(`> 📎 ${tweet.cardText}`, "");
  }
  if (tweet.quotedText) {
    lines.push("> **Quoted:**");
    if (tweet.quotedAuthor) lines.push(`> ${tweet.quotedAuthor}`);
    lines.push(`> ${tweet.quotedText.replace(/\n/g, "\n> ")}`, "");
  }
  const m = tweet.metrics || {};
  lines.push(
    `💬 ${m.replies || "0"}  🔁 ${m.retweets || "0"}  ❤️ ${m.likes || "0"}  👁 ${m.views || "0"}`,
    ""
  );
  if (tweet.tweetUrl) {
    lines.push(`🔗 [Source](${tweet.tweetUrl})`, "");
  }

  const tags = [`#clip/${safeTag(getUrlHost(tweet.tweetUrl) || "x.com")}`, "#tweet"];
  if (tweet.authorHandle) {
    tags.push(`#tweet/${safeTag(tweet.authorHandle.replace(/^@/, ""))}`);
  }
  lines.push(tags.join(" "));

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Draft（编辑器与 sidepanel 共享草稿，存 chrome.storage.session）
// ---------------------------------------------------------------------------

async function captureDraft(draft, sender) {
  if (!draft?.url || !draft.quote) {
    throw new Error("No selection was captured.");
  }

  const tabId = sender?.tab?.id;
  if (tabId == null) {
    throw new Error("Could not identify the current tab.");
  }

  const normalizedDraft = { ...draft, tabId, capturedAt: new Date().toISOString() };
  await chrome.storage.session.set({ [`${DRAFT_PREFIX}${tabId}`]: normalizedDraft });
  notifyDraftUpdated(tabId, normalizedDraft);
  return { draft: normalizedDraft };
}

async function getDraft(tabId) {
  if (tabId == null) {
    return null;
  }
  const data = await chrome.storage.session.get(`${DRAFT_PREFIX}${tabId}`);
  return data[`${DRAFT_PREFIX}${tabId}`] || null;
}

async function clearDraft(tabId) {
  if (tabId != null) {
    await chrome.storage.session.remove(`${DRAFT_PREFIX}${tabId}`);
  }
}

async function notifyDraftUpdated(tabId, draft) {
  try {
    await chrome.runtime.sendMessage({ type: "DRAFT_UPDATED", tabId, draft });
  } catch {
    // 侧边栏可能尚未打开。
  }
}

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

async function getRecentTags() {
  const data = await chrome.storage.local.get(RECENT_TAGS_KEY);
  return normalizeTags(Array.isArray(data[RECENT_TAGS_KEY]) ? data[RECENT_TAGS_KEY] : []);
}

async function rememberRecentTags(tags = []) {
  const incoming = normalizeTags(tags);
  if (!incoming.length) {
    return getRecentTags();
  }
  const existing = await getRecentTags();
  const lowerIncoming = new Set(incoming.map((tag) => tag.toLowerCase()));
  const next = incoming
    .concat(existing.filter((tag) => !lowerIncoming.has(tag.toLowerCase())))
    .slice(0, 20);
  await chrome.storage.local.set({ [RECENT_TAGS_KEY]: next });
  return next;
}

async function getLastSelectedTags() {
  const data = await chrome.storage.local.get(LAST_SELECTED_TAGS_KEY);
  return normalizeTags(Array.isArray(data[LAST_SELECTED_TAGS_KEY]) ? data[LAST_SELECTED_TAGS_KEY] : []);
}

async function rememberLastSelectedTags(tags = []) {
  const next = normalizeTags(tags);
  await chrome.storage.local.set({ [LAST_SELECTED_TAGS_KEY]: next });
  return next;
}

// ---------------------------------------------------------------------------
// Content ready / 右键菜单 / 通知
// ---------------------------------------------------------------------------

async function contentReady(page = {}) {
  // 标准版不还原页面高亮，只把设置与最近标签回给 content script。
  return {
    settings: sanitizeSettings(await getSettings()),
    lastSelectedTags: await getLastSelectedTags()
  };
}

// Promise-chain mutex：service worker 唤醒 / 事件并发触发时把刷新操作串行化，
// 避免多个 create() 在 removeAll() 还没完成时撞到同一个 id。
let contextMenuRefreshQueue = Promise.resolve();

async function refreshContextMenu() {
  const next = contextMenuRefreshQueue.then(doRefreshContextMenu, doRefreshContextMenu);
  contextMenuRefreshQueue = next.catch(() => {});
  return next;
}

async function doRefreshContextMenu() {
  try {
    await chrome.contextMenus.removeAll();
  } catch {
    return;
  }
  try {
    const settings = await getSettings();
    const enabled = settings.enableSaveImage !== false && Boolean(settings.host && settings.token);
    if (enabled) {
      chrome.contextMenus.create({
        id: IMAGE_MENU_ID,
        title: "Save image to Memos",
        contexts: ["image"]
      });
    }
  } catch {
    // contextMenus 在某些上下文不可用。
  }
}

async function onContextMenuClicked(info, tab) {
  if (info.menuItemId !== IMAGE_MENU_ID || !info.srcUrl || !tab?.id) {
    return;
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: "FETCH_IMAGE_DATA", srcUrl: info.srcUrl });
    if (!response?.ok) {
      throw new Error(response?.error || "Could not fetch the image on this page.");
    }
    await saveImage(
      {
        dataUrl: response.dataUrl,
        filename: response.filename,
        type: response.type,
        pageUrl: tab.url || info.pageUrl || "",
        pageTitle: tab.title || ""
      },
      tab
    );
    notify("✅ Image saved to Memos", tab.url || "");
  } catch (error) {
    debugWarn("onContextMenuClicked:failed", { message: formatError(error) });
    notify("❌ Could not save image", formatError(error));
  }
}

function notify(title, message) {
  try {
    chrome.notifications.create({
      type: "basic",
      iconUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
      title,
      message: String(message || "").slice(0, 200)
    });
  } catch {
    // 没有通知权限时静默忽略。
  }
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function normalizeShortcut(value) {
  const raw = String(value || DEFAULT_ACTIVATION_SHORTCUT).trim();
  if (!raw) return DEFAULT_ACTIVATION_SHORTCUT;
  const parts = raw.split("+").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return DEFAULT_ACTIVATION_SHORTCUT;
  const key = parts.pop();
  const modifiers = parts.map((part) => {
    const lower = part.toLowerCase();
    if (lower === "cmd" || lower === "command" || lower === "meta") return "Meta";
    if (lower === "ctrl" || lower === "control") return "Ctrl";
    if (lower === "alt" || lower === "option") return "Alt";
    if (lower === "shift") return "Shift";
    return part;
  });
  const order = ["Ctrl", "Meta", "Alt", "Shift"];
  const sorted = [...new Set(modifiers)].sort((a, b) => {
    const left = order.indexOf(a);
    const right = order.indexOf(b);
    return (left === -1 ? 99 : left) - (right === -1 ? 99 : right);
  });
  return [...sorted, key.length === 1 ? key.toUpperCase() : key].join("+");
}

function normalizeTags(tags) {
  const values = Array.isArray(tags) ? tags : String(tags || "").split(",");
  const seen = new Set();
  const normalized = [];
  for (const raw of values) {
    const tag = String(raw || "").trim().replace(/^#+/, "").replace(/\s+/g, "-");
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    normalized.push(tag);
  }
  return normalized;
}

function formatTag(tag) {
  const clean = String(tag || "").trim();
  return clean.startsWith("#") ? clean : `#${clean}`;
}

function safeTag(value) {
  return String(value || "unknown")
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unknown";
}

function getUrlHost(url) {
  try {
    return new URL(url).hostname || "";
  } catch {
    return "";
  }
}

function collapseWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function formatError(error) {
  if (!error) return "Unknown error.";
  if (error.status === 401) {
    return "Memos rejected the access token. Open the side panel, paste a fresh token, click Test, then Save.";
  }
  return error.message || String(error);
}

function debugLog(label, details = {}) {
  if (DEBUG) console.info(`[Memos Clipper BG] ${label}`, details);
}

function debugWarn(label, details = {}) {
  if (DEBUG) console.warn(`[Memos Clipper BG] ${label}`, details);
}

// 暴露内部纯函数供单元测试使用（运行时仅多了个全局属性，无副作用）。
globalThis.__memosClipper = {
  renderMemoMarkdown,
  renderClippingMarkdown,
  renderImageMemoMarkdown,
  renderTweetMarkdown,
  normalizeHost,
  normalizeVisibility,
  normalizeTags,
  formatTag,
  safeTag,
  collapseWhitespace,
  getUrlHost,
  dataUrlToBlob
};
