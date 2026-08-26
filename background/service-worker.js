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

const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15MB，与 content-script 一致
const MAX_CLIPPING_IMAGES = 30; // 单篇剪藏最多本地化的图片数，超出部分保留原 URL

// 在 service worker 里下载图片。
// 关键：SW 的 fetch 走 host_permissions（*://*/*），可以无视 CORS 和防盗链，
// 而 content script 里的 fetch 受页面同源策略约束、跨域图片会被拦死。
async function downloadImageAsBlob(url) {
  if (!url) {
    throw new Error("No image URL.");
  }

  // data: URL 直接解析，不走网络。
  if (url.startsWith("data:")) {
    const blob = dataUrlToBlob(url);
    if (!blob || !blob.size) {
      throw new Error("The image is empty.");
    }
    if (blob.size > MAX_IMAGE_BYTES) {
      throw new Error("The image is too large (max 15MB).");
    }
    return { blob, type: blob.type, filename: imageFilenameFromUrl("", blob.type) };
  }

  // blob: URL 绑定在页面文档上，SW 里 fetch 不到——交给调用方兜底（保留原 URL）。
  if (url.startsWith("blob:")) {
    throw new Error("blob: URLs can only be read in the page that created them.");
  }

  // 扩展发起的请求不带浏览器 Referer，多数防盗链图床（含微信 mmbiz.qpic.cn）会放行。
  const response = await fetch(url, { credentials: "include", referrerPolicy: "no-referrer" });
  if (!response.ok) {
    throw new Error(`Download failed (${response.status}).`);
  }

  const blob = await response.blob();
  if (!blob || !blob.size) {
    throw new Error("The image is empty.");
  }
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error("The image is too large (max 15MB).");
  }
  return { blob, type: blob.type, filename: imageFilenameFromUrl(url, blob.type) };
}

// 从 URL 推断文件名；拿不到合理名字就按 MIME 生成。
function imageFilenameFromUrl(srcUrl, type) {
  try {
    const path = new URL(srcUrl, "https://placeholder/").pathname;
    const base = decodeURIComponent(path.split("/").pop() || "");
    if (base && /\.[a-z0-9]{2,5}$/i.test(base)) {
      return base.replace(/[^\w.\-]+/g, "-").slice(0, 120);
    }
  } catch {
    // 忽略解析失败，走 fallback。
  }
  return `image-${Date.now()}.${guessExtension(type, type)}`;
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

// 匹配 markdown 图片语法 ![alt](url)，捕获 alt 和 url。
// 跳过已经是 /file/ 本地附件的（避免重复本地化）。
const CLIPPING_IMAGE_RE = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+|data:[^)]+)\)/g;
// 占位符特征：微信/通用懒加载用的 1×1 透明 SVG/GIF。
// content-script 的 normalizeLazyImages 应已清除这些，这里是兜底。
// 注意 SVG 占位符可能没有 ;base64 标记（直接 data:image/svg+xml,<svg...>），
// 所以用 [;,] 兼容，并在 URL-decode 后再匹配以应对 %20 等编码。
function isPlaceholderDataUrl(url) {
  if (!/^data:image\/(?:svg\+xml|gif)[;,]/i.test(url)) return false;
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    // 解码失败就按原文判断。
  }
  return /viewBox=['"]?0[\s,]+0[\s,]+1[\s,]+1|width=['"]?1px['"]?|height=['"]?1px['"]?|width=['"]?1['"]?\s|height=['"]?1['"]?\s|R0lGODlhAQABAIA/i.test(
    decoded
  );
}

// 纯函数：从 markdown 中提取需要本地化的图片 URL（去重，跳过占位符）。
function extractClippingImageUrls(markdown) {
  const urls = [];
  const seen = new Set();
  const re = new RegExp(CLIPPING_IMAGE_RE);
  let m;
  while ((m = re.exec(markdown)) !== null) {
    const url = m[2];
    if (seen.has(url)) continue;
    // 跳过 1×1 透明占位符（漏过 normalizeLazyImages 的兜底）。
    if (isPlaceholderDataUrl(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

// 纯函数：按 原url → /file/路径 的映射，替换 markdown 中所有引用。
// urlMap 形如 { "https://...": "/file/attachments/xxx/a.png" }。
function replaceClippingImageUrls(markdown, urlMap) {
  if (!urlMap || Object.keys(urlMap).length === 0) return markdown;
  return markdown.replace(CLIPPING_IMAGE_RE, (whole, alt, url) => {
    const target = urlMap[url];
    return target ? `![${alt}](${target})` : whole;
  });
}

// 下载正文里的图片并上传为附件，返回替换后的 markdown 和附件列表。
// 失败的图片保留原 URL，不阻塞整体保存。串行下载避免触发图床限流。
async function localizeClippingImages(settings, clipping) {
  const markdown = String(clipping.markdown || "");
  const urls = extractClippingImageUrls(markdown);
  if (urls.length === 0) {
    return { markdown, attachments: [] };
  }

  const urlMap = {}; // 原url → /file/{name}/{filename}
  const attachments = [];
  const limited = urls.slice(0, MAX_CLIPPING_IMAGES);
  const skipped = urls.length - limited.length;

  for (const url of limited) {
    try {
      const { blob, filename } = await downloadImageAsBlob(url);
      const attachment = await uploadAttachment(settings, { blob, filename });
      const name = attachment?.name || (attachment?.uid ? `attachments/${attachment.uid}` : "");
      if (!name) {
        debugWarn("localizeClippingImages:no-name", { url });
        continue;
      }
      urlMap[url] = `/file/${name}/${attachment.filename || filename}`;
      attachments.push({ name });
      debugLog("localizeClippingImages:ok", { url, name });
    } catch (error) {
      debugWarn("localizeClippingImages:skip", { url, message: formatError(error) });
    }
  }

  if (skipped > 0) {
    debugWarn("localizeClippingImages:limit", { total: urls.length, processed: limited.length, skipped });
  }

  const replaced = replaceClippingImageUrls(markdown, urlMap);
  debugLog("localizeClippingImages:done", {
    total: urls.length,
    uploaded: attachments.length,
    failed: limited.length - attachments.length,
    skipped
  });
  return { markdown: replaced, attachments };
}

async function saveClipping(input = {}, tabId) {
  const settings = await getReadySettings();
  const markdown = String(input.markdown || "").trim();
  if (!input.url || !markdown) {
    throw new Error("Could not extract clipping content from this page.");
  }

  const title = collapseWhitespace(input.title || getUrlHost(input.url) || "Untitled page") || "Untitled page";
  debugLog("saveClipping:start", { url: input.url, title, markdownLength: markdown.length, tabId });

  // 先把正文里的图片下载并上传为附件，再把 markdown 里的 URL 替换成本地 /file/ 引用。
  const { markdown: localizedMarkdown, attachments } = await localizeClippingImages(settings, {
    ...input,
    markdown
  });

  const content = renderClippingMarkdown({ ...input, title, markdown: localizedMarkdown });
  return createMemo(settings, {
    content,
    attachments: attachments.length ? attachments : undefined
  });
}

// input 既可传 dataUrl（content-script 抓好的 base64），也可直接传 blob（SW 下载好的，省去 base64 中转）。
async function saveImage(input = {}, tab) {
  const settings = await getReadySettings();
  if (!input?.blob && !input?.dataUrl) {
    throw new Error("No image data captured.");
  }

  const blob = input.blob || dataUrlToBlob(input.dataUrl);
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
    hasArticle: Boolean(input.articleUrl),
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

  // X 长文（Article）：content script 检测到 /i/article/ 链接时带出 articleUrl，
  // 这里通过 FxTwitter API 免登录抓全文，失败不影响推文本身保存。
  if (input.articleUrl) {
    try {
      const article = await fetchXArticle(tweet.tweetUrl);
      if (article) {
        const rendered = renderXArticleMarkdown(article);
        const { markdown, attachments: articleAttachments } = await localizeClippingImages(settings, {
          markdown: rendered.markdown
        });
        tweet.article = { title: rendered.title, markdown };
        attachments.push(...articleAttachments);
      } else {
        debugWarn("saveTweet:article-missing", { url: input.articleUrl });
      }
    } catch (error) {
      debugWarn("saveTweet:article-skip", { message: formatError(error) });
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
// X 文章（Article）：FxTwitter API 抓取 + Draft.js blocks → Markdown
// ---------------------------------------------------------------------------

const FXTWITTER_API = "https://api.fxtwitter.com";
const FXTWITTER_TIMEOUT_MS = 10000;

function extractStatusId(url) {
  const matched = String(url || "").match(/\/status(?:es)?\/(\d+)/);
  return matched ? matched[1] : "";
}

// 免登录取推文附带的文章全文。FxTwitter 响应里 tweet.article.content 就是
// Draft.js 格式的完整正文（blocks + entityMap），无需打开文章页。
async function fetchXArticle(tweetUrl) {
  const statusId = extractStatusId(tweetUrl);
  if (!statusId) {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FXTWITTER_TIMEOUT_MS);
  try {
    const response = await fetch(`${FXTWITTER_API}/status/${statusId}`, {
      headers: { Accept: "application/json" },
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`FxTwitter responded ${response.status}`);
    }
    const data = await response.json();
    return data?.tweet?.article || null;
  } finally {
    clearTimeout(timer);
  }
}

// entityMap 有两种形态：{"0": {type, data}} 或 [{"key": "0", "value": {type, data}}]，
// 统一成 Map（key 字符串 → 实体对象）。
function normalizeArticleEntityMap(entityMap) {
  const map = new Map();
  if (Array.isArray(entityMap)) {
    for (const entry of entityMap) {
      if (entry && entry.key != null) {
        map.set(String(entry.key), entry.value || entry);
      }
    }
  } else if (entityMap && typeof entityMap === "object") {
    for (const [key, value] of Object.entries(entityMap)) {
      map.set(key, value?.value || value);
    }
  }
  return map;
}

// mediaId → 图片 URL（封面 + 正文内嵌图）。
function buildArticleMediaMap(article) {
  const map = new Map();
  const cover = article?.cover_media;
  const coverUrl =
    cover?.media_info?.original_img_url || cover?.media_info?.preview_image?.original_img_url;
  if (coverUrl && cover?.media_id != null) {
    map.set(String(cover.media_id), coverUrl);
  }
  for (const entity of article?.media_entities || []) {
    const url =
      entity?.media_info?.original_img_url || entity?.media_info?.preview_image?.original_img_url;
    if (url && entity?.media_id != null) {
      map.set(String(entity.media_id), url);
    }
  }
  return map;
}

// 内联装饰（链接 + 加粗/斜体）按 offset 从后往前套到原文上，避免位置漂移。
function renderArticleInline(text, block, entities) {
  const decorations = [];
  for (const range of block.entityRanges || []) {
    const entity = entities.get(String(range.key));
    if (entity?.type === "LINK" && typeof entity?.data?.url === "string") {
      decorations.push({ start: range.offset, end: range.offset + range.length, wrap: (s) => `[${s}](${entity.data.url})` });
    }
  }
  for (const range of block.inlineStyleRanges || []) {
    if (range.style === "Bold") {
      decorations.push({ start: range.offset, end: range.offset + range.length, wrap: (s) => `**${s}**` });
    } else if (range.style === "Italic") {
      decorations.push({ start: range.offset, end: range.offset + range.length, wrap: (s) => `*${s}*` });
    }
  }
  decorations.sort((a, b) => b.start - a.start);
  let out = text;
  for (const d of decorations) {
    if (d.start == null || d.end == null || d.end <= d.start || d.end > out.length) {
      continue;
    }
    out = out.slice(0, d.start) + d.wrap(out.slice(d.start, d.end)) + out.slice(d.end);
  }
  return out;
}

// atomic 块：正文内嵌媒体 / 嵌入推文 / 嵌入 markdown。
function renderArticleAtomicBlock(block, entities, mediaById) {
  const lines = [];
  for (const range of block.entityRanges || []) {
    const entity = entities.get(String(range.key));
    if (!entity) {
      continue;
    }
    if (entity.type === "MEDIA" || entity.type === "IMAGE") {
      const caption = String(entity.data?.caption || "").replace(/[[\]]/g, "");
      const urls = [];
      for (const item of entity.data?.mediaItems || []) {
        const url = mediaById.get(String(item?.mediaId ?? item?.media_id));
        if (url) urls.push(url);
      }
      if (!urls.length && typeof entity.data?.url === "string" && entity.data.url) {
        urls.push(entity.data.url);
      }
      for (const url of urls) {
        lines.push(`![${caption}](${url})`);
      }
    } else if (entity.type === "TWEET" && entity.data?.tweetId) {
      lines.push(`> 🔗 Embedded post: https://x.com/i/web/status/${entity.data.tweetId}`);
    } else if (entity.type === "LINK" && typeof entity.data?.url === "string" && entity.data.url) {
      lines.push(`> 🔗 ${entity.data.url}`);
    }
  }
  return lines;
}

// Draft.js blocks → Markdown（块类型覆盖 X 文章编辑器的全部输出）。
// 纯函数，返回 { title, markdown }，markdown 不含标题（由调用方决定层级）。
function renderXArticleMarkdown(article) {
  const content = article?.content || {};
  const blocks = Array.isArray(content.blocks) ? content.blocks : [];
  const entities = normalizeArticleEntityMap(content.entityMap);
  const mediaById = buildArticleMediaMap(article);
  // 段落级 part：kind 相同且为 list/quote/code 时紧凑相连，其余块间空行分隔。
  const parts = [];
  let inCodeBlock = false;

  const pushPart = (kind, blockLines) => {
    if (!blockLines.length) return;
    parts.push({ kind, lines: blockLines });
  };

  for (const block of blocks) {
    const type = block?.type || "unstyled";
    const rawText = typeof block?.text === "string" ? block.text : "";

    if (type === "atomic") {
      if (inCodeBlock) {
        parts.push({ kind: "code", lines: ["```"] });
        inCodeBlock = false;
      }
      pushPart("media", renderArticleAtomicBlock(block, entities, mediaById));
      continue;
    }

    const text =
      type === "code-block" ? rawText : renderArticleInline(rawText, block, entities);

    if (type === "code-block") {
      if (!inCodeBlock) {
        pushPart("code", ["```"]);
        inCodeBlock = true;
      }
      pushPart("code", [text]);
      continue;
    }

    if (inCodeBlock) {
      pushPart("code", ["```"]);
      inCodeBlock = false;
    }

    if (type === "unordered-list-item") {
      pushPart("list", [`- ${text}`]);
      continue;
    }
    if (type === "ordered-list-item") {
      pushPart("list", [`${countOrderedIndex(parts)} ${text}`]);
      continue;
    }

    const headerMatch = /^header-(one|two|three|four|five|six)$/.exec(type);
    if (headerMatch) {
      const level = ["one", "two", "three", "four", "five", "six"].indexOf(headerMatch[1]) + 1;
      pushPart("heading", [`${"#".repeat(level)} ${text}`]);
      continue;
    }
    if (type === "blockquote") {
      pushPart("quote", text.split("\n").map((line) => `> ${line}`));
      continue;
    }
    if (rawText) {
      pushPart("paragraph", [text]);
    }
  }

  if (inCodeBlock) {
    pushPart("code", ["```"]);
  }

  const lines = [];
  let prevKind = null;
  for (const part of parts) {
    const tight = prevKind === part.kind && (part.kind === "list" || part.kind === "quote" || part.kind === "code");
    if (lines.length && !tight) {
      lines.push("");
    }
    lines.push(...part.lines);
    prevKind = part.kind;
  }

  let markdown = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!markdown && typeof article?.preview_text === "string") {
    markdown = article.preview_text.trim();
  }

  return {
    title: String(article?.title || "").trim(),
    markdown
  };
}

// 有序列表编号：沿用 parts 里最后一个有序 list part 的序号 +1；列表被其他块打断则从 1 重新计。
function countOrderedIndex(parts) {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (part.kind !== "list") break;
    const matched = /^(\d+)\. /.exec(part.lines[part.lines.length - 1] || "");
    if (matched) {
      return `${Number(matched[1]) + 1}.`;
    }
    break;
  }
  return "1.";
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
// X 文章推文额外附带全文（由 saveTweet 通过 FxTwitter 抓取填充 tweet.article）。
function renderTweetMarkdown(tweet) {
  const lines = [];

  if (tweet.author) {
    lines.push(`**${tweet.author}**${tweet.authorHandle ? ` (${tweet.authorHandle})` : ""}`, "");
  }
  if (tweet.text) {
    lines.push(tweet.text, "");
  }
  if (tweet.article?.markdown) {
    // 文章推文的卡片文字就是文章标题预览，有全文后不再重复。
    lines.push("---", "");
    if (tweet.article.title) {
      lines.push(`# ${tweet.article.title}`, "");
    }
    lines.push(tweet.article.markdown.trim(), "");
  } else if (tweet.cardText) {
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
  if (tweet.article?.markdown) {
    tags.push("#article");
  }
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
  if (info.menuItemId !== IMAGE_MENU_ID) {
    return;
  }
  // srcset / CSS 背景图等场景下 srcUrl 可能为空——菜单能出现但拿不到直链，
  // 此时明确通知用户，而不是静默无反应。
  if (!info.srcUrl) {
    notify("❌ Could not save image", "This image has no direct URL (srcset / CSS background).");
    return;
  }

  try {
    // 直接在 service worker 里下载图片。
    // SW 的 fetch 走 host_permissions，能无视 CORS 和防盗链（含微信图床）。
    // 旧实现把下载放在 content script 里，跨域图片会被页面同源策略拦死。
    const { blob, type, filename } = await downloadImageAsBlob(info.srcUrl);
    await saveImage(
      {
        blob,
        filename,
        type,
        pageUrl: tab?.url || info.pageUrl || "",
        pageTitle: tab?.title || ""
      },
      tab
    );
    notify("✅ Image saved to Memos", tab?.url || "");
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
  // Memos 服务端标签解析器（internal/markdown/parser/tag.go 的 isValidTagRune）
  // 只允许 _ - / & 四种符号，不认 `.`。所以 `.` 必须替换成 `-`，
  // 否则 `#clip/www.baidu.com` 会在第一个 `.` 处被截断成 `#clip/www`。
  return String(value || "unknown")
    .toLowerCase()
    .replace(/\./g, "-")
    .replace(/[^a-z0-9/-]+/g, "-")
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
  renderXArticleMarkdown,
  fetchXArticle,
  normalizeArticleEntityMap,
  extractStatusId,
  normalizeHost,
  normalizeVisibility,
  normalizeTags,
  formatTag,
  safeTag,
  collapseWhitespace,
  getUrlHost,
  dataUrlToBlob,
  extractClippingImageUrls,
  replaceClippingImageUrls
};
