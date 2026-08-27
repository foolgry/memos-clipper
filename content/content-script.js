// Memos Clipper — content script.
// 标准版：选中文字→浮动按钮→编辑器（笔记/标签/颜色）→存一条 memo。
// 不在页面上持久化/复原高亮（Memos 是唯一存储与展示）。
// 同时负责页面正文剪藏（Defuddle）和右键图片抓取（FETCH_IMAGE_DATA）。

(function () {
  const TOOLBAR_ID = "gh-annotator-toolbar";
  const UI_HOST_ID = "gh-annotator-ui-root";
  const SKIP_SELECTOR = "script, style, noscript, textarea, input, select, option, [contenteditable='true']";
  const DEBUG = true;
  const DEFAULT_USER_SETTINGS = {
    showSelectionToolbar: true,
    activationShortcut: "Ctrl+E",
    clipShortcut: "Ctrl+O"
  };
  const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

  // X (Twitter) 收藏按钮劫持：只在 x.com / twitter.com 启用，其他站点零行为。
  const X_HOSTS = ["x.com", "twitter.com", "mobile.x.com", "mobile.twitter.com"];
  const TWEET_ARTICLE_SELECTOR = 'article[data-testid="tweet"]';
  const BOOKMARK_TESTID = "bookmark";
  const REMOVE_BOOKMARK_TESTID = "removeBookmark";

  function isXPage() {
    return X_HOSTS.includes(location.hostname);
  }

  let toolbar = null;
  let editor = null;
  let uiRoot = null;
  let pendingDraft = null;
  let editorColor = "yellow";
  let userSettings = { ...DEFAULT_USER_SETTINGS };
  let userSettingsLoaded = false;
  let lastSelectedTags = [];

  document.addEventListener("mouseup", handleMouseUp, true);
  document.addEventListener("keydown", handleKeyDown, true);
  document.addEventListener("keyup", handleKeyUp, true);
  document.addEventListener("selectionchange", scheduleToolbarHide);
  window.addEventListener("unhandledrejection", handleUnhandledRejection);

  // X 收藏按钮劫持（捕获阶段，事件委托，SPA 动态渲染无需重绑）。
  document.addEventListener("click", handleDocumentClick, true);

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_PAGE_CONTEXT") {
      sendResponse({ url: location.href, title: document.title });
      return false;
    }

    if (message?.type === "SETTINGS_UPDATED") {
      updateUserSettings(message.settings || {});
      sendResponse({ updated: true });
      return false;
    }

    return false;
  });

  announceReady();

  // ---------------------------------------------------------------------------
  // 事件
  // ---------------------------------------------------------------------------

  function handleDocumentClick(event) {
    if (!isXPage()) {
      return;
    }
    // 仅劫持「添加收藏」，「取消收藏」不触发。
    const bookmarkBtn = findAncestorByTestId(event.target, BOOKMARK_TESTID);
    if (!bookmarkBtn) {
      return;
    }
    if (findAncestorByTestId(event.target, REMOVE_BOOKMARK_TESTID)) {
      return;
    }
    const article = findTweetContainer(bookmarkBtn);
    if (!article) {
      return;
    }
    // fire-and-forget：不阻止 X 自身的收藏行为。
    void saveTweetToMemos(article);
  }

  // X 文章详情页（/article/{id}）没有 tweet article 容器，
  // 用文章主内容区作为 fallback 容器。
  function findTweetContainer(element) {
    return element.closest(TWEET_ARTICLE_SELECTOR) || element.closest('main');
  }

  function handleMouseUp(event) {
    if (isAnnotatorUi(event.target)) {
      return;
    }
    captureSelectionSoon();
  }

  function handleKeyDown(event) {
    if (event.key === "Escape") {
      if (closeTopmostOverlay()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }

    if (isAnnotatorUi(event.target) || isEditableTarget(event.target)) {
      return;
    }

    if (shortcutMatches(event, userSettings.clipShortcut)) {
      event.preventDefault();
      event.stopPropagation();
      saveCurrentPageClipping();
      return;
    }

    if (!shortcutMatches(event, userSettings.activationShortcut)) {
      return;
    }

    const draft = buildDraftFromSelection();
    if (!draft) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    pendingDraft = draft;
    activateDraft(draft);
  }

  function handleKeyUp(event) {
    if (event.key === "Escape") {
      hideToolbar();
      return;
    }
    if (shortcutMatches(event, userSettings.activationShortcut) || editor?.root.hidden === false) {
      return;
    }
    captureSelectionSoon();
  }

  function captureSelectionSoon() {
    window.setTimeout(() => {
      const draft = buildDraftFromSelection();
      if (!draft) {
        hideToolbar();
        return;
      }
      pendingDraft = draft;
      if (shouldShowSelectionToolbar()) {
        showToolbar(draft.rect);
      } else {
        hideToolbar();
      }
    }, 0);
  }

  function scheduleToolbarHide() {
    window.setTimeout(() => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        hideToolbar();
      }
    }, 160);
  }

  // ---------------------------------------------------------------------------
  // 选区捕获
  // ---------------------------------------------------------------------------

  function buildDraftFromSelection() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return null;
    }

    const range = selection.getRangeAt(0).cloneRange();
    if (!document.body.contains(range.commonAncestorContainer)) {
      return null;
    }

    const quote = selection.toString().trim();
    if (!quote || quote.length < 2) {
      return null;
    }

    if (range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE) {
      if (range.commonAncestorContainer.closest?.(SKIP_SELECTOR)) {
        return null;
      }
    }

    const rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) {
      return null;
    }

    return {
      url: location.href,
      title: document.title,
      quote,
      rect: {
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height
      }
    };
  }

  // ---------------------------------------------------------------------------
  // 浮动按钮
  // ---------------------------------------------------------------------------

  function showToolbar(rect) {
    if (!shouldShowSelectionToolbar()) {
      hideToolbar();
      return;
    }

    toolbar = toolbar || createToolbar();
    const top = Math.max(8, rect.top - 42);
    const left = Math.min(window.innerWidth - 48, Math.max(8, rect.left + rect.width / 2 - 20));
    toolbar.style.top = `${top}px`;
    toolbar.style.left = `${left}px`;
    toolbar.hidden = false;
  }

  function hideToolbar() {
    if (toolbar) {
      toolbar.hidden = true;
    }
  }

  function createToolbar() {
    const node = document.createElement("div");
    node.id = TOOLBAR_ID;
    node.className = "gh-annotator-toolbar";
    node.hidden = true;

    const button = document.createElement("button");
    button.type = "button";
    button.title = "Save to Memos";
    button.setAttribute("aria-label", "Save to Memos");
    button.textContent = "✦";
    button.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!pendingDraft) {
        return;
      }
      activateDraft(pendingDraft);
    });

    node.append(button);
    appendUiNode(node);
    return node;
  }

  // ---------------------------------------------------------------------------
  // 编辑器
  // ---------------------------------------------------------------------------

  async function activateDraft(draft) {
    withPreservedScroll(() => {
      hideToolbar();
      openEditor(draft);
    });
    try {
      await sendRuntimeMessage({ type: "CAPTURE_DRAFT", draft });
    } catch (error) {
      showEditorRuntimeError(error);
    }
  }

  function openEditor(draft, options = {}) {
    editor = editor || createEditor();
    editor.draft = draft;
    editor.title.textContent = options.mode === "edit" ? "Edit memo" : "New memo";
    editor.quote.textContent = draft.quote || draft.selector?.exact || "";
    editor.note.value = options.note || "";
    const hasExplicitTags = Object.prototype.hasOwnProperty.call(options, "tags");
    setTagPickerValue(editor.tags, hasExplicitTags ? parseTags(options.tags) : lastSelectedTags, { dirty: false });
    if (!hasExplicitTags) {
      loadLastSelectedTagsForPicker(editor.tags, draft);
    }
    loadRecentTagsForPicker(editor.tags);
    setEditorStatus("");
    selectEditorColor(options.color || editorColor);
    editor.root.hidden = false;
    focusWithoutScrolling(editor.note);
  }

  function closeEditor() {
    if (editor) {
      editor.root.hidden = true;
      editor.draft = null;
    }
  }

  function closeTopmostOverlay() {
    if (editor && !editor.root.hidden) {
      closeEditor();
      return true;
    }
    if (toolbar && !toolbar.hidden) {
      hideToolbar();
      return true;
    }
    return false;
  }

  function createEditor() {
    const root = document.createElement("aside");
    root.className = "gh-annotator-editor";
    root.hidden = true;
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-label", "Memo editor");

    const header = document.createElement("div");
    header.className = "gh-annotator-editor__header";

    const title = document.createElement("div");
    title.className = "gh-annotator-editor__title";
    title.textContent = "New memo";

    const close = document.createElement("button");
    close.className = "gh-annotator-editor__close";
    close.type = "button";
    close.title = "Close";
    close.setAttribute("aria-label", "Close");
    close.textContent = "x";
    close.addEventListener("click", closeEditor);

    header.append(title, close);

    const body = document.createElement("div");
    body.className = "gh-annotator-editor__body";

    const quote = document.createElement("div");
    quote.className = "gh-annotator-editor__quote";

    const noteLabel = document.createElement("label");
    noteLabel.textContent = "Note";
    const note = document.createElement("textarea");
    note.rows = 5;
    note.placeholder = "Write a note";
    note.addEventListener("keydown", handleEditorShortcut);
    noteLabel.append(note);

    const tagLabel = document.createElement("label");
    tagLabel.textContent = "Tags";
    const tags = createTagPicker("gh-annotator-editor", saveEditorAnnotation);
    tagLabel.append(tags.root);

    const colors = document.createElement("div");
    colors.className = "gh-annotator-editor__colors";
    colors.setAttribute("role", "radiogroup");
    colors.setAttribute("aria-label", "Highlight color");

    for (const color of ["yellow", "green", "blue", "pink"]) {
      const swatch = document.createElement("button");
      swatch.className = "gh-annotator-editor__swatch";
      swatch.type = "button";
      swatch.dataset.color = color;
      swatch.title = color;
      swatch.setAttribute("aria-label", color);
      swatch.addEventListener("click", () => selectEditorColor(color));
      colors.append(swatch);
    }

    const status = document.createElement("div");
    status.className = "gh-annotator-editor__status";
    status.setAttribute("aria-live", "polite");

    const actions = document.createElement("div");
    actions.className = "gh-annotator-editor__actions";

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", closeEditor);

    const save = document.createElement("button");
    save.type = "button";
    save.dataset.primary = "true";
    save.textContent = "Save";
    save.addEventListener("click", saveEditorAnnotation);

    actions.append(cancel, save);
    body.append(quote, noteLabel, tagLabel, colors, status, actions);
    root.append(header, body);
    appendUiNode(root);

    return { root, title, quote, note, tags, status, save, draft: null };
  }

  function selectEditorColor(color) {
    editorColor = color;
    if (!editor) {
      return;
    }
    editor.root.querySelectorAll(".gh-annotator-editor__swatch").forEach((swatch) => {
      swatch.dataset.selected = String(swatch.dataset.color === color);
    });
  }

  async function saveEditorAnnotation() {
    if (!editor?.draft) {
      return;
    }

    editor.save.disabled = true;
    setEditorStatus("Saving to Memos...");

    const draft = editor.draft;
    const annotation = {
      url: draft.url,
      title: draft.title || "",
      quote: draft.quote || draft.selector?.exact || "",
      note: editor.note.value.trim(),
      tags: tagPickerTags(editor.tags),
      color: editorColor
    };

    try {
      const response = await sendRuntimeMessage({ type: "SAVE_ANNOTATION", annotation });
      if (!response?.ok) {
        throw new Error(response?.error || "Could not save to Memos.");
      }
      lastSelectedTags = normalizeTagList(annotation.tags);
      setEditorStatus("Saved to Memos.", "success");
      window.setTimeout(closeEditor, 600);
    } catch (error) {
      setEditorStatus(error?.message || String(error), "error");
    } finally {
      editor.save.disabled = false;
    }
  }

  function handleEditorShortcut(event) {
    event.stopPropagation();
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      saveEditorAnnotation();
    }
  }

  // ---------------------------------------------------------------------------
  // 标签选择器
  // ---------------------------------------------------------------------------

  function createTagPicker(prefix, onSubmit) {
    const root = document.createElement("div");
    root.className = `${prefix}__tag-picker`;

    const selected = document.createElement("div");
    selected.className = `${prefix}__selected-tags`;

    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "Add tag";
    input.autocomplete = "off";
    input.spellcheck = false;

    const recent = document.createElement("div");
    recent.className = `${prefix}__recent-tags`;
    recent.hidden = true;

    const picker = {
      root,
      selected,
      input,
      recent,
      selectedTags: [],
      recentTags: [],
      dirty: false,
      defaultRequestId: 0,
      prefix
    };

    root.addEventListener("click", () => input.focus());
    input.addEventListener("blur", () => commitTagPickerInput(picker));
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        commitTagPickerInput(picker);
        onSubmit?.();
        return;
      }
      if (event.key === "Enter" || event.key === ",") {
        event.preventDefault();
        commitTagPickerInput(picker);
        return;
      }
      if (event.key === "Backspace" && !input.value && picker.selectedTags.length) {
        event.preventDefault();
        removeTagFromPicker(picker, picker.selectedTags[picker.selectedTags.length - 1]);
      }
    });

    root.append(selected, input, recent);
    renderTagPicker(picker);
    return picker;
  }

  async function loadRecentTagsForPicker(picker) {
    try {
      const response = await sendRuntimeMessage({ type: "GET_RECENT_TAGS" });
      picker.recentTags = normalizeTagList(response.tags || []);
      renderTagPicker(picker);
    } catch (error) {
      debugWarn("loadRecentTagsForPicker:failed", { message: error?.message || String(error) });
    }
  }

  async function loadLastSelectedTagsForPicker(picker, draft) {
    const requestId = picker.defaultRequestId + 1;
    picker.defaultRequestId = requestId;

    try {
      const response = await sendRuntimeMessage({ type: "GET_LAST_SELECTED_TAGS" });
      lastSelectedTags = normalizeTagList(response.tags || []);
      if (picker.defaultRequestId === requestId && editor?.draft === draft && !picker.dirty) {
        setTagPickerValue(picker, lastSelectedTags, { dirty: false });
      }
    } catch (error) {
      debugWarn("loadLastSelectedTagsForPicker:failed", { message: error?.message || String(error) });
    }
  }

  function setTagPickerValue(picker, tags, options = {}) {
    picker.input.value = "";
    picker.selectedTags = normalizeTagList(tags);
    if (Object.prototype.hasOwnProperty.call(options, "dirty")) {
      picker.dirty = Boolean(options.dirty);
    }
    renderTagPicker(picker);
  }

  function tagPickerTags(picker) {
    commitTagPickerInput(picker);
    return picker.selectedTags.slice();
  }

  function commitTagPickerInput(picker) {
    const tags = parseTags(picker.input.value);
    if (!tags.length) {
      return;
    }
    picker.dirty = true;
    picker.input.value = "";
    tags.forEach((tag) => addTagToPicker(picker, tag));
  }

  function addTagToPicker(picker, tag) {
    const normalized = normalizeTagList([tag])[0];
    if (!normalized) {
      return;
    }
    if (!picker.selectedTags.some((item) => item.toLowerCase() === normalized.toLowerCase())) {
      picker.selectedTags.push(normalized);
    }
    picker.dirty = true;
    renderTagPicker(picker);
    rememberTagsForPicker(picker, [normalized]);
  }

  async function rememberTagsForPicker(picker, tags) {
    try {
      const response = await sendRuntimeMessage({ type: "REMEMBER_TAGS", tags });
      picker.recentTags = normalizeTagList(response.tags || []);
      renderTagPicker(picker);
    } catch (error) {
      debugWarn("rememberTagsForPicker:failed", { message: error?.message || String(error) });
    }
  }

  function removeTagFromPicker(picker, tag) {
    const key = String(tag || "").toLowerCase();
    picker.selectedTags = picker.selectedTags.filter((item) => item.toLowerCase() !== key);
    picker.dirty = true;
    renderTagPicker(picker);
  }

  function renderTagPicker(picker) {
    try {
      if (!picker?.root?.isConnected) {
        return;
      }

      picker.selected.textContent = "";
      for (const tag of picker.selectedTags) {
        const chip = document.createElement("span");
        chip.className = `${picker.prefix}__tag-chip`;
        const text = document.createElement("span");
        text.textContent = tag;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "x";
        remove.title = `Remove ${tag}`;
        remove.setAttribute("aria-label", `Remove ${tag}`);
        remove.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          removeTagFromPicker(picker, tag);
        });
        chip.append(text, remove);
        picker.selected.append(chip);
      }

      picker.recent.textContent = "";
      const selected = new Set(picker.selectedTags.map((tag) => tag.toLowerCase()));
      const candidates = picker.recentTags.filter((tag) => !selected.has(tag.toLowerCase())).slice(0, 12);
      picker.recent.hidden = !candidates.length;
      for (const tag of candidates) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = tag;
        button.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          addTagToPicker(picker, tag);
          picker.input.focus();
        });
        picker.recent.append(button);
      }
    } catch (error) {
      if (isExtensionContextInvalidated(error)) {
        return;
      }
      throw error;
    }
  }

  function setEditorStatus(message, kind = "") {
    if (!editor) {
      return;
    }
    editor.status.textContent = message;
    editor.status.dataset.visible = String(Boolean(message));
    if (kind) {
      editor.status.dataset.kind = kind;
    } else {
      delete editor.status.dataset.kind;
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

  // ---------------------------------------------------------------------------
  // 剪藏
  // ---------------------------------------------------------------------------

  async function saveCurrentPageClipping() {
    showToast("Extracting page content...", "info");
    try {
      const clipping = extractPageClipping();
      showToast("Saving clipping to Memos...", "info");
      const response = await sendRuntimeMessage({ type: "SAVE_CLIPPING", clipping });
      if (!response?.ok) {
        throw new Error(response?.error || "Could not save clipping.");
      }
      showToast("Clipping saved to Memos.", "success");
    } catch (error) {
      showToast(error?.message || String(error), "error");
    }
  }

  function extractPageClipping() {
    const DefuddleClass = globalThis.Defuddle?.default || globalThis.Defuddle;
    if (!DefuddleClass) {
      throw new Error("Defuddle is not loaded. Reload the extension and refresh this page.");
    }

    const doc = new DOMParser().parseFromString(document.documentElement.outerHTML, "text/html");
    // 图片懒加载 normalize：微信、知乎、掘金等站点把真实 URL 放在 data-* 属性里，
    // 初始 src 是 1×1 透明占位符。不处理的话 Defuddle 会把占位符当成图片，
    // 正文里就会塞进一长串 data:image/svg+xml,... 的占位符文本。
    normalizeLazyImages(doc);
    const result = new DefuddleClass(doc, {
      url: location.href,
      markdown: true,
      separateMarkdown: true
    }).parse();
    const markdown = collapseMarkdown(result.contentMarkdown || result.markdown || result.content || "");
    if (!markdown || markdown.length < 20) {
      throw new Error("Defuddle could not find enough main content on this page.");
    }

    return {
      url: location.href,
      title: result.title || document.title || location.href,
      author: result.author || "",
      site: result.site || "",
      domain: result.domain || location.hostname,
      description: result.description || "",
      published: result.published || "",
      markdown
    };
  }

  function collapseMarkdown(value) {
    return String(value || "")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim();
  }

  // 把懒加载图片的真实 URL 从 data-* 属性同步回 src。
  // 微信用 data-src，知乎/掘金/头条等也常用 data-src / data-original / data-lazy-src。
  // 占位符 src（1×1 透明 SVG/GIF 的 data URL）一并清掉，避免泄露进正文 markdown。
  const LAZY_SRC_ATTRS = ["data-src", "data-original", "data-lazy-src", "data-actualsrc", "data-img"];
  const PLACEHOLDER_SRC_RE = /^data:image\/(svg\+xml|gif|png);/i;

  function normalizeLazyImages(root) {
    const imgs = root.querySelectorAll ? root.querySelectorAll("img") : [];
    imgs.forEach((img) => {
      // 找第一个有 http(s) 真实 URL 的懒加载属性。
      let realSrc = "";
      for (const attr of LAZY_SRC_ATTRS) {
        const v = img.getAttribute(attr);
        if (v && /^https?:\/\//i.test(v)) {
          realSrc = v;
          break;
        }
      }
      if (realSrc) {
        img.setAttribute("src", realSrc);
        return;
      }
      // 没有真实 URL，但 src 是占位符——清掉，避免占位符泄露。
      const cur = img.getAttribute("src") || "";
      if (PLACEHOLDER_SRC_RE.test(cur)) {
        img.removeAttribute("src");
      }
    });
  }

  // ---------------------------------------------------------------------------
  // X 推文：劫持收藏按钮，提取推文 + 图片，发到 service worker 存为 memo
  // ---------------------------------------------------------------------------

  async function saveTweetToMemos(article) {
    try {
      showToast("Saving tweet to Memos...", "info");
      await expandShowMore(article);
      const tweet = extractTweetContent(article);
      const imageUrls = extractTweetImageUrls(article);
      tweet.images = await downloadTweetImages(imageUrls);
      // 文章全文在页面上下文直接抓 fxtwitter（该域 CORS 开放为 *）。
      // 每条推文都试一次：有 article 字段就是长文，没有就是普通推文。
      // 这样不用依赖脆弱的 DOM 检测（文章链接可能被渲染成卡片/短链）。
      tweet.article = await fetchXArticle(tweet.tweetUrl);
      const response = await sendRuntimeMessage({ type: "SAVE_TWEET", tweet });
      if (!response?.ok) {
        throw new Error(response?.error || "Could not save tweet.");
      }
      if (tweet.article) {
        showToast("Tweet with article saved to Memos.", "success");
      } else {
        showToast("Tweet saved to Memos.", "success");
      }
    } catch (error) {
      showToast(error?.message || String(error), "error");
      debugWarn("saveTweetToMemos:failed", { message: error?.message || String(error) });
    }
  }

  // X 长文（Article）链接检测，三种形态：
  // 1. 文章详情页（/article/{id}）：URL 本身就是文章链接
  // 2. 文章推文卡片：href 直接指向 /i/article/{id}
  // 3. 正文就是文章链接的推文：X 把 href 渲染成 t.co 短链，
  //    但链接的显示文本是（可能被截断的）文章 URL，按前缀匹配兜住。
  // 检测结果只作为开关信号：全文由 content script 用推文 permalink 经 FxTwitter 抓取。
  function extractArticleLink(article) {
    // 文章详情页：URL 就是 /article/{id}
    const urlMatch = location.pathname.match(/^\/([^\/]+)\/article\/(\d+)/);
    if (urlMatch) {
      return `https://x.com${location.pathname}`;
    }
    const link = article.querySelector('a[href*="/i/article/"]');
    if (link) {
      const href = link.getAttribute("href") || "";
      return href.startsWith("/") ? `https://x.com${href}` : href;
    }
    const matched = article.innerText.match(/x\.com\/(i\/article\/\d+)/);
    if (matched) {
      return `https://${matched[1]}`;
    }
    return /x\.com\/i\/article/.test(article.innerText) ? "https://x.com/i/article" : "";
  }

  // FxTwitter 免登录 API：传推文 permalink 取文章全文（Draft.js blocks 原文）。
  // 在页面上下文 fetch，CORS 开放为 *，不依赖扩展后台网络栈。
  // 每条推文都试一次：有 tweet.article 字段就是长文，没有就返回 null。
  const FXTWITTER_API = "https://api.fxtwitter.com";
  async function fetchXArticle(tweetUrl) {
    const statusId = (String(tweetUrl || "").match(/\/status(?:es)?\/(\d+)/) || [])[1];
    if (!statusId) {
      return null;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 10000);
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
    } catch (error) {
      debugWarn("fetchXArticle:failed", { message: error?.message || String(error) });
      return null;
    } finally {
      window.clearTimeout(timer);
    }
  }

  // 向上遍历查找带指定 data-testid 的祖先节点。
  function findAncestorByTestId(el, testId) {
    let node = el;
    while (node && node !== document.body) {
      if (node.getAttribute && node.getAttribute("data-testid") === testId) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  // 点开「显示更多」展开长推文，MutationObserver 等 DOM 变化，3 秒兜底。
  async function expandShowMore(article) {
    const links = article.querySelectorAll('[data-testid="tweet-text-show-more-link"]');
    if (!links.length) {
      return;
    }
    links.forEach((link) => link.click());
    await new Promise((resolve) => {
      const obs = new MutationObserver(() => {
        if (!article.querySelector('[data-testid="tweet-text-show-more-link"]')) {
          obs.disconnect();
          resolve();
        }
      });
      obs.observe(article, { childList: true, subtree: true });
      window.setTimeout(() => {
        obs.disconnect();
        resolve();
      }, 3000);
    });
  }

  // 从单条推文 DOM 提取正文/作者/引用/卡片/永久链接/互动数据。
  function extractTweetContent(article) {
    const tweetTextEl = article.querySelector('[data-testid="tweetText"]');
    const text = tweetTextEl ? tweetTextEl.innerText.trim() : "";

    const authorEl = article.querySelector('[data-testid="User-Name"]');
    const authorRaw = authorEl ? authorEl.innerText.split("\n")[0] : "";
    const author = authorRaw.replace(/@[\w]+/, "").trim();
    const handleMatch = authorRaw.match(/@([\w]+)/);
    const authorHandle = handleMatch ? `@${handleMatch[1]}` : "";

    const quotedTweet = article.querySelector('[data-testid="quoteTweet"]');
    const quotedText = quotedTweet
      ? (quotedTweet.querySelector('[data-testid="tweetText"]')?.innerText || "").trim()
      : "";
    const quotedAuthorEl = quotedTweet
      ? quotedTweet.querySelector('[data-testid="User-Name"]')
      : null;
    const quotedAuthor = quotedAuthorEl ? quotedAuthorEl.innerText.split("\n")[0] : "";

    const cardEl = article.querySelector('[data-testid="card.wrapper"]');
    const cardText = cardEl ? cardEl.innerText.trim() : "";

    // 永久链接：带 <time> 的 /status/ 链接，排除 quoteTweet 内的。
    let tweetUrl = location.href;
    const allStatusLinks = article.querySelectorAll('a[href*="/status/"]');
    for (const link of allStatusLinks) {
      if (quotedTweet && quotedTweet.contains(link)) {
        continue;
      }
      if (link.querySelector("time")) {
        const href = link.getAttribute("href") || "";
        tweetUrl = href.startsWith("/") ? `https://x.com${href}` : href || tweetUrl;
        break;
      }
    }

    return {
      text,
      author,
      authorHandle,
      quotedText,
      quotedAuthor,
      cardText,
      tweetUrl,
      url: location.href,
      metrics: extractEngagementMetrics(article)
    };
  }

  // 从互动按钮组的 aria-label 解析 replies/retweets/likes，从 /analytics 链接解析 views。
  function extractEngagementMetrics(article) {
    const metrics = { replies: "0", retweets: "0", likes: "0", views: "0" };
    const group = article.querySelector('[role="group"]');
    if (!group) {
      return metrics;
    }
    const map = { reply: "replies", retweet: "retweets", like: "likes" };
    for (const tid in map) {
      const btn = group.querySelector(`[data-testid="${tid}"]`);
      if (btn) {
        const matched = (btn.getAttribute("aria-label") || "").match(/([\d,]+)/);
        if (matched) {
          metrics[map[tid]] = matched[1].replace(/,/g, "");
        }
      }
    }
    const viewLink = article.querySelector('a[href*="/analytics"]');
    if (viewLink) {
      const matched = (viewLink.getAttribute("aria-label") || "").match(/([\d,]+)/);
      if (matched) {
        metrics.views = matched[1].replace(/,/g, "");
      }
    }
    return metrics;
  }

  // 提取本推文图片 URL（排除引用推文内的图），从 srcset 取最大分辨率，去重。
  function extractTweetImageUrls(article) {
    const quoted = article.querySelector('[data-testid="quoteTweet"]');
    const urls = [];
    article.querySelectorAll('img[src*="pbs.twimg.com/media"]').forEach((img) => {
      if (quoted && quoted.contains(img)) {
        return;
      }
      const url = pickLargestFromSrcset(img) || img.src;
      if (url) {
        urls.push(url);
      }
    });
    return [...new Set(urls)];
  }

  function pickLargestFromSrcset(img) {
    const srcset = img.getAttribute("srcset") || img.getAttribute("data-srcset") || "";
    if (!srcset) {
      return "";
    }
    let best = "";
    let bestWidth = 0;
    for (const part of srcset.split(",")) {
      const [u, w] = part.trim().split(/\s+/);
      const width = parseInt((w || "").replace(/\D/g, ""), 10) || 0;
      if (width > bestWidth) {
        bestWidth = width;
        best = u;
      }
    }
    return best;
  }

  // 串行下载图片为 dataUrl（复用 fetchImageData），单张失败跳过。
  async function downloadTweetImages(urls) {
    const images = [];
    for (const url of urls) {
      try {
        const result = await fetchImageData(url);
        images.push({ dataUrl: result.dataUrl, filename: result.filename, type: result.type });
      } catch (error) {
        debugWarn("downloadTweetImages:skip", { url, message: error?.message || String(error) });
      }
    }
    return images;
  }

  // ---------------------------------------------------------------------------
  // 右键存图：在页面上下文抓取图片并转 base64 dataUrl
  // ---------------------------------------------------------------------------

  async function fetchImageData(srcUrl) {
    if (!srcUrl) {
      throw new Error("No image URL.");
    }

    let response;
    try {
      response = await fetch(srcUrl, { credentials: "include" });
    } catch (error) {
      throw new Error("Could not download this image (it may be blocked by CORS).");
    }
    if (!response.ok) {
      throw new Error(`Could not download image (${response.status}).`);
    }

    const blob = await response.blob();
    if (!blob || !blob.size) {
      throw new Error("The image is empty.");
    }
    if (blob.size > MAX_IMAGE_BYTES) {
      throw new Error("The image is too large (max 15MB).");
    }

    const dataUrl = await blobToDataUrl(blob);
    const filename = filenameFromUrl(srcUrl, blob.type);
    return { dataUrl, filename, type: blob.type };
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Could not read image data."));
      reader.readAsDataURL(blob);
    });
  }

  function filenameFromUrl(srcUrl, type) {
    try {
      const path = new URL(srcUrl, location.href).pathname;
      const base = decodeURIComponent(path.split("/").pop() || "");
      if (base && /\.[a-z0-9]{2,5}$/i.test(base)) {
        return base.replace(/[^\w.\-]+/g, "-").slice(0, 120);
      }
    } catch {
      // 忽略解析失败，走 fallback。
    }
    const ext = (String(type || "").split("/")[1] || "png").replace(/[^a-z0-9]/gi, "").slice(0, 4).toLowerCase() || "png";
    return `image-${Date.now().toString(36)}.${ext}`;
  }

  // ---------------------------------------------------------------------------
  // 启动 / 设置同步
  // ---------------------------------------------------------------------------

  async function announceReady() {
    try {
      const response = await sendRuntimeMessage({
        type: "CONTENT_READY",
        page: { url: location.href, title: document.title }
      });
      lastSelectedTags = normalizeTagList(response?.lastSelectedTags || []);
      updateUserSettings(response?.settings);
      debugLog("announceReady:ok", { url: location.href });
    } catch (error) {
      debugWarn("announceReady:failed", { message: error?.message || String(error) });
    }
  }

  function updateUserSettings(settings = {}) {
    if (Object.prototype.hasOwnProperty.call(settings, "showSelectionToolbar")) {
      userSettingsLoaded = true;
    }
    userSettings = {
      ...userSettings,
      showSelectionToolbar: settings.showSelectionToolbar ?? userSettings.showSelectionToolbar,
      activationShortcut: settings.activationShortcut || userSettings.activationShortcut,
      clipShortcut: settings.clipShortcut || userSettings.clipShortcut
    };
    if (userSettingsLoaded && !userSettings.showSelectionToolbar) {
      hideToolbar();
    }
    debugLog("updateUserSettings", userSettings);
  }

  function shouldShowSelectionToolbar() {
    return userSettingsLoaded ? userSettings.showSelectionToolbar : true;
  }

  // ---------------------------------------------------------------------------
  // UI 容器（Shadow DOM，隔离样式）
  // ---------------------------------------------------------------------------

  function showToast(message, kind = "info") {
    const root = getUiRoot();
    const toast = document.createElement("div");
    toast.className = "gh-annotator-toast";
    toast.dataset.kind = kind;
    toast.setAttribute("aria-label", `memos-clipper-toast ${message}`);
    toast.textContent = message;
    root.append(toast);
    // 错误提示停留久一点，方便看清失败原因。
    const duration = kind === "error" ? 20000 : 2400;
    window.setTimeout(() => {
      toast.dataset.leaving = "true";
      window.setTimeout(() => toast.remove(), 300);
    }, duration);
  }

  function appendUiNode(node) {
    getUiRoot().append(node);
  }

  function getUiRoot() {
    if (uiRoot) {
      return uiRoot;
    }

    let host = document.getElementById(UI_HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = UI_HOST_ID;
      host.style.all = "initial";
      document.documentElement.append(host);
    }

    uiRoot = host.shadowRoot || host.attachShadow({ mode: "open" });
    installUiEventGuards(uiRoot);
    if (!uiRoot.querySelector("[data-gh-annotator-style]")) {
      const stylesheet = document.createElement("link");
      stylesheet.dataset.ghAnnotatorStyle = "true";
      stylesheet.rel = "stylesheet";
      stylesheet.href = chrome.runtime.getURL("content/content-style.css");
      uiRoot.append(stylesheet);
    }

    return uiRoot;
  }

  function installUiEventGuards(root) {
    if (root.__ghAnnotatorGuardsInstalled) {
      return;
    }
    root.__ghAnnotatorGuardsInstalled = true;
    ["keydown", "keypress", "keyup"].forEach((type) => {
      root.addEventListener(type, stopUiEventPropagation);
    });
  }

  function stopUiEventPropagation(event) {
    if (event.type === "keydown" && event.key === "Escape") {
      if (closeTopmostOverlay()) {
        event.preventDefault();
      }
      event.stopPropagation();
      return;
    }
    event.stopPropagation();
  }

  function isAnnotatorUi(target) {
    return Boolean(target?.closest?.(`#${UI_HOST_ID}, .gh-annotator-toolbar, .gh-annotator-editor`));
  }

  function isEditableTarget(target) {
    return Boolean(target?.closest?.("input, textarea, select, [contenteditable='true']"));
  }

  // ---------------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------------

  function withPreservedScroll(callback) {
    const position = currentScrollPosition();
    const result = callback();
    restoreScrollPosition(position);
    window.requestAnimationFrame(() => restoreScrollPosition(position));
    return result;
  }

  function focusWithoutScrolling(node) {
    const position = currentScrollPosition();
    try {
      node.focus({ preventScroll: true });
    } catch (_error) {
      node.focus();
    }
    restoreScrollPosition(position);
    window.requestAnimationFrame(() => restoreScrollPosition(position));
  }

  function currentScrollPosition() {
    return { x: window.scrollX, y: window.scrollY };
  }

  function restoreScrollPosition(position) {
    if (!position) {
      return;
    }
    if (window.scrollX !== position.x || window.scrollY !== position.y) {
      window.scrollTo(position.x, position.y);
    }
  }

  function shortcutMatches(event, shortcut) {
    const parsed = parseShortcut(shortcut);
    if (!parsed.key) {
      return false;
    }
    return event.ctrlKey === parsed.ctrl
      && event.metaKey === parsed.meta
      && event.altKey === parsed.alt
      && event.shiftKey === parsed.shift
      && normalizeEventKey(event.key) === parsed.key;
  }

  function parseShortcut(shortcut) {
    const parsed = { key: "", ctrl: false, meta: false, alt: false, shift: false };
    String(shortcut || "Ctrl+E")
      .split("+")
      .map((part) => part.trim())
      .filter(Boolean)
      .forEach((part) => {
        const lower = part.toLowerCase();
        if (lower === "ctrl" || lower === "control") {
          parsed.ctrl = true;
        } else if (lower === "cmd" || lower === "command" || lower === "meta") {
          parsed.meta = true;
        } else if (lower === "alt" || lower === "option") {
          parsed.alt = true;
        } else if (lower === "shift") {
          parsed.shift = true;
        } else {
          parsed.key = normalizeEventKey(part);
        }
      });
    return parsed;
  }

  function normalizeEventKey(key) {
    return String(key || "").toLowerCase();
  }

  function sendRuntimeMessage(message) {
    if (!globalThis.chrome?.runtime?.id || !globalThis.chrome?.runtime?.sendMessage) {
      return Promise.reject(new Error("Extension connection is stale. Reload this page and try again."));
    }
    try {
      return chrome.runtime.sendMessage(message);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function handleUnhandledRejection(event) {
    if (isExtensionContextInvalidated(event.reason)) {
      event.preventDefault();
    }
  }

  function isExtensionContextInvalidated(error) {
    return /extension context invalidated/i.test(error?.message || String(error));
  }

  function showEditorRuntimeError(error) {
    if (editor?.root && !editor.root.hidden) {
      setEditorStatus(error?.message || String(error), "error");
    }
  }

  function debugLog(label, details = {}) {
    if (DEBUG) {
      console.info(`[Memos Clipper CS] ${label}`, details);
    }
  }

  function debugWarn(label, details = {}) {
    if (DEBUG) {
      console.warn(`[Memos Clipper CS] ${label}`, details);
    }
  }
})();
