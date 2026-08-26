import { test } from "node:test";
import assert from "node:assert/strict";

// service-worker.js 顶部会立即执行 chrome.* 调用，测试环境需要这些全局。
const listeners = {};
globalThis.chrome = {
  storage: {
    local: { setAccessLevel: async () => {}, get: async () => ({}), set: async () => {} },
    session: { setAccessLevel: async () => {}, get: async () => ({}), set: async () => {}, remove: async () => {} }
  },
  runtime: {
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    onMessage: { addListener: (fn) => (listeners.onMessage = fn) }
  },
  action: { onClicked: { addListener: () => {} }, setBadgeBackgroundColor: async () => {} },
  contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
  sidePanel: { open: async () => {} },
  tabs: { query: async () => [] }
};

// 加载 service worker（执行 IIFE 顶层，注册监听器，挂载 __memosClipper）。
await import("../background/service-worker.js");
const api = globalThis.__memosClipper;

test("renderMemoMarkdown: quote + note + source + tags", () => {
  const md = api.renderMemoMarkdown({
    url: "https://example.com/post",
    title: "A Post",
    quote: "Hello world",
    note: "my thought",
    tags: ["reading", "web"],
    color: "yellow"
  });
  assert.match(md, /^> Hello world$/m);
  assert.match(md, /my thought/);
  assert.match(md, /\[A Post\]\(https:\/\/example\.com\/post\)/);
  assert.match(md, /#clip\/example-com/);
  assert.match(md, /#color\/yellow/);
  assert.match(md, /#reading/);
  assert.match(md, /#web/);
});

test("renderMemoMarkdown: omits note line when empty", () => {
  const md = api.renderMemoMarkdown({
    url: "https://example.com/",
    quote: "Q",
    note: "   ",
    tags: [],
    color: "blue"
  });
  assert.doesNotMatch(md, /^my/);
  assert.match(md, /#color\/blue/);
});

test("renderClippingMarkdown: title + source + body + tags", () => {
  const md = api.renderClippingMarkdown({
    url: "https://blog.example.com/article",
    title: "Article",
    author: "Jane",
    markdown: "## Section\n\nBody text."
  });
  assert.match(md, /^# Article$/m);
  assert.match(md, /Source: \[Article\]\(https:\/\/blog\.example\.com\/article\)/);
  assert.match(md, /Author: Jane/);
  assert.match(md, /Body text\./);
  assert.match(md, /#clip\/blog-example-com/);
  assert.match(md, /#clipping/);
});

test("renderImageMemoMarkdown: source link + image tag", () => {
  const md = api.renderImageMemoMarkdown({ pageUrl: "https://example.com/page", pageTitle: "Page" });
  assert.match(md, /\[Page\]\(https:\/\/example\.com\/page\)/);
  assert.match(md, /#clip\/example-com/);
  assert.match(md, /#image/);
});

test("renderTweetMarkdown: author + text + metrics + source + tags", () => {
  const md = api.renderTweetMarkdown({
    text: "Hello world",
    author: "Elon Musk",
    authorHandle: "@elonmusk",
    tweetUrl: "https://x.com/elonmusk/status/123",
    metrics: { replies: "12", retweets: "34", likes: "56", views: "789" }
  });
  assert.match(md, /\*\*Elon Musk\*\* \(@elonmusk\)/);
  assert.match(md, /Hello world/);
  assert.match(md, /💬 12\s+🔁 34\s+❤️ 56\s+👁 789/);
  assert.match(md, /🔗 \[Source\]\(https:\/\/x\.com\/elonmusk\/status\/123\)/);
  assert.match(md, /#clip\/x-com/);
  assert.match(md, /#tweet/);
  assert.match(md, /#tweet\/elonmusk/);
});

test("renderTweetMarkdown: quoted tweet block + omits handle tag when absent", () => {
  const md = api.renderTweetMarkdown({
    text: "main text",
    author: "Jane",
    quotedText: "quoted line\nsecond line",
    quotedAuthor: "Bob",
    tweetUrl: "https://x.com/jane/status/999"
  });
  assert.match(md, /> \*\*Quoted:\*\*/);
  assert.match(md, /> Bob/);
  assert.match(md, /> quoted line\n> second line/);
  // 没有 authorHandle 时不打 #tweet/<handle> 标签
  assert.doesNotMatch(md, /#tweet\/[a-z]/);
});

test("normalizeHost: strips trailing slash and accidental /api/v1, adds https", () => {
  assert.equal(api.normalizeHost("https://memos.example.com/"), "https://memos.example.com");
  assert.equal(api.normalizeHost("https://memos.example.com/api/v1"), "https://memos.example.com");
  assert.equal(api.normalizeHost("memos.example.com"), "https://memos.example.com");
  assert.equal(api.normalizeHost(""), "");
});

test("normalizeVisibility: accepts enum, falls back to PRIVATE", () => {
  assert.equal(api.normalizeVisibility("public"), "PUBLIC");
  assert.equal(api.normalizeVisibility("PROTECTED"), "PROTECTED");
  assert.equal(api.normalizeVisibility("weird"), "PRIVATE");
  assert.equal(api.normalizeVisibility(""), "PRIVATE");
});

test("normalizeTags: strips leading #, dedupes case-insensitively", () => {
  assert.deepEqual(api.normalizeTags(["#Reading", "reading", " Web ", "web"]), ["Reading", "Web"]);
  assert.deepEqual(api.normalizeTags("a, b,c"), ["a", "b", "c"]);
});

test("safeTag: lowercases and replaces dots/invalid chars", () => {
  // `.` 必须替换成 `-`，否则 Memos 服务端会在第一个 `.` 处截断标签。
  assert.equal(api.safeTag("Example.COM:8080"), "example-com-8080");
  assert.equal(api.safeTag("www.baidu.com"), "www-baidu-com");
  assert.equal(api.safeTag(""), "unknown");
});

test("extractClippingImageUrls: collects http(s) urls, dedupes, keeps real data:", () => {
  const md = [
    "intro",
    "![a](https://cdn.example.com/a.png)",
    "![b](https://cdn.example.com/b.jpg)",
    "same again ![a2](https://cdn.example.com/a.png)",
    "![data](data:image/png;base64,iVBORw0KGgo=)",
    "![c](https://cdn.example.com/c.gif)"
  ].join("\n");
  const urls = api.extractClippingImageUrls(md);
  assert.deepEqual(urls, [
    "https://cdn.example.com/a.png",
    "https://cdn.example.com/b.jpg",
    "data:image/png;base64,iVBORw0KGgo=",
    "https://cdn.example.com/c.gif"
  ]);
});

test("extractClippingImageUrls: skips 1x1 transparent svg/gif placeholders", () => {
  // 微信公众号懒加载占位符的真实样本：1×1 透明 SVG。
  const wechatPlaceholder =
    "data:image/svg+xml,%3Csvg%20width='1px'%20height='1px'%20viewBox='0%200%201%201'%3E%3C/svg%3E";
  const md = `![占位](${wechatPlaceholder})\n![real](https://mmbiz.qpic.cn/mmbiz_jpg/xxx/640?wx_fmt=jpeg)`;
  const urls = api.extractClippingImageUrls(md);
  // 只剩真实图，占位符被过滤。
  assert.deepEqual(urls, ["https://mmbiz.qpic.cn/mmbiz_jpg/xxx/640?wx_fmt=jpeg"]);
});

test("extractClippingImageUrls: returns empty when no images", () => {
  assert.deepEqual(api.extractClippingImageUrls("just text, no images here"), []);
});

test("replaceClippingImageUrls: swaps matched urls, leaves others untouched", () => {
  const md = "![a](https://cdn.example.com/a.png) and ![b](https://cdn.example.com/b.jpg)";
  const urlMap = {
    "https://cdn.example.com/a.png": "/file/attachments/u1/a.png"
  };
  const out = api.replaceClippingImageUrls(md, urlMap);
  assert.match(out, /!\[a\]\(\/file\/attachments\/u1\/a\.png\)/);
  assert.match(out, /!\[b\]\(https:\/\/cdn\.example\.com\/b\.jpg\)/);
});

test("replaceClippingImageUrls: replaces all occurrences of same url", () => {
  const md = "![a](https://x.com/a.png) ![a2](https://x.com/a.png)";
  const urlMap = { "https://x.com/a.png": "/file/attachments/u1/a.png" };
  const out = api.replaceClippingImageUrls(md, urlMap);
  assert.equal((out.match(/\/file\/attachments\/u1\/a\.png/g) || []).length, 2);
});

test("replaceClippingImageUrls: returns input unchanged when map empty", () => {
  const md = "![a](https://x.com/a.png)";
  assert.equal(api.replaceClippingImageUrls(md, {}), md);
  assert.equal(api.replaceClippingImageUrls(md, null), md);
});

test("dataUrlToBlob: decodes base64 png to correct bytes and type", async () => {
  // 1x1 transparent PNG.
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
  const blob = api.dataUrlToBlob(png);
  assert.equal(blob.type, "image/png");
  const buf = new Uint8Array(await blob.arrayBuffer());
  assert.equal(buf[0], 0x89);
  assert.equal(buf[1], 0x50); // 'P'
});

test("dataUrlToBlob: rejects non-data input", () => {
  assert.throws(() => api.dataUrlToBlob("https://example.com/a.png"));
});

// ---------------------------------------------------------------------------
// X 文章（Article）：Draft.js blocks → Markdown
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";

const writeArticle = JSON.parse(
  readFileSync(new URL("./fixtures/x-article-write.json", import.meta.url), "utf8")
);

test("renderXArticleMarkdown: 真实 @Write 文章（列表形态 entityMap + Bold 内联）", () => {
  const { title, markdown } = api.renderXArticleMarkdown(writeArticle);
  assert.equal(title, "Introducing Articles on X");
  // 纯文本段落保留
  assert.match(markdown, /Today, we are excited to announce Articles/);
  // Bold 起始段渲染为加粗
  assert.match(markdown, /\*\*Composing an Article\*\*/);
  // 多段落以空行分隔
  assert.match(markdown, /\n\n/);
});

test("renderXArticleMarkdown: dict 形态 entityMap + atomic 图片 + 嵌入推文", () => {
  const article = {
    title: "T",
    preview_text: "p",
    cover_media: {
      media_id: 900,
      media_info: { original_img_url: "https://pbs.twimg.com/media/COVER.jpg" }
    },
    media_entities: [
      { media_id: 901, media_info: { original_img_url: "https://pbs.twimg.com/media/INLINE.jpg" } }
    ],
    content: {
      blocks: [
        {
          type: "unstyled",
          text: "First paragraph.",
          entityRanges: [{ key: 0, offset: 6, length: 9 }],
          inlineStyleRanges: [{ offset: 0, length: 5, style: "Italic" }]
        },
        { type: "atomic", text: "", entityRanges: [{ key: 1 }] },
        {
          type: "atomic",
          text: "",
          entityRanges: [{ key: 2 }]
        },
        { type: "unstyled", text: "Done." }
      ],
      entityMap: {
        0: { type: "LINK", data: { url: "https://example.com/x" } },
        1: {
          type: "MEDIA",
          data: { caption: "inline [img]", mediaItems: [{ mediaId: 901 }] }
        },
        2: { type: "TWEET", data: { tweetId: "123456" } }
      }
    }
  };
  const { markdown } = api.renderXArticleMarkdown(article);
  // 内联链接：First paragraph. → *First* [paragraph](url).
  assert.match(markdown, /\*First\* \[paragraph\]\(https:\/\/example\.com\/x\)\./);
  // atomic 图片：mediaId 解析到 media_entities 的 URL，caption 中的 [] 被转义
  assert.match(markdown, /!\[inline img\]\(https:\/\/pbs\.twimg\.com\/media\/INLINE\.jpg\)/);
  // 嵌入推文 → 链接引用
  assert.match(markdown, /> 🔗 Embedded post: https:\/\/x\.com\/i\/web\/status\/123456/);
  assert.match(markdown, /Done\./);
});

test("renderXArticleMarkdown: 标题/引用/列表/代码块 + list 形态 entityMap", () => {
  const article = {
    title: "Full",
    content: {
      blocks: [
        { type: "header-one", text: "H1" },
        { type: "header-three", text: "H3" },
        { type: "blockquote", text: "quote line1\nline2" },
        { type: "unordered-list-item", text: "item a" },
        { type: "unordered-list-item", text: "item b" },
        { type: "ordered-list-item", text: "first" },
        { type: "ordered-list-item", text: "second" },
        { type: "code-block", text: "const a = 1;" },
        { type: "code-block", text: "const b = 2;" }
      ],
      entityMap: []
    }
  };
  const { markdown } = api.renderXArticleMarkdown(article);
  assert.match(markdown, /^# H1$/m);
  assert.match(markdown, /^### H3$/m);
  assert.match(markdown, /^> quote line1$/m);
  assert.match(markdown, /^> line2$/m);
  assert.match(markdown, /^- item a$/m);
  assert.match(markdown, /^1\. first$/m);
  assert.match(markdown, /^2\. second$/m);
  // 相邻 code-block 合并为一个围栏
  assert.match(markdown, /```\nconst a = 1;\nconst b = 2;\n```/);
});

test("renderXArticleMarkdown: blocks 为空时回退 preview_text", () => {
  const { markdown } = api.renderXArticleMarkdown({ title: "T", preview_text: " only preview " });
  assert.equal(markdown, "only preview");
});

test("renderXArticleMarkdown: atomic 媒体找不到 mediaId 时回退 entity data.url", () => {
  const article = {
    content: {
      blocks: [{ type: "atomic", text: "", entityRanges: [{ key: 0 }] }],
      entityMap: [{ key: "0", value: { type: "MEDIA", data: { url: "https://x.com/fallback.png" } } }]
    }
  };
  const { markdown } = api.renderXArticleMarkdown(article);
  assert.match(markdown, /!\[\]\(https:\/\/x\.com\/fallback\.png\)/);
});

test("normalizeArticleEntityMap: dict / list 两种形态归一", () => {
  const dict = api.normalizeArticleEntityMap({ 0: { type: "LINK", data: { url: "u" } } });
  assert.equal(dict.get("0").type, "LINK");
  const list = api.normalizeArticleEntityMap([
    { key: "0", value: { type: "MEDIA", data: {} } }
  ]);
  assert.equal(list.get("0").type, "MEDIA");
  assert.equal(api.normalizeArticleEntityMap(null).size, 0);
});

test("extractStatusId: 各种推文 URL 形态", () => {
  assert.equal(api.extractStatusId("https://x.com/user/status/1234567890?s=20"), "1234567890");
  assert.equal(api.extractStatusId("https://twitter.com/user/statuses/99"), "99");
  assert.equal(api.extractStatusId("https://x.com/i/article/123"), "");
});

test("renderTweetMarkdown: 带 X 文章全文 + #article 标签", () => {
  const md = api.renderTweetMarkdown({
    text: "New article is live.",
    author: "Jane",
    authorHandle: "@jane",
    cardText: "Building Fetchers\nx.com",
    tweetUrl: "https://x.com/jane/status/777",
    metrics: { replies: "1", retweets: "2", likes: "3", views: "4" },
    article: { title: "Building Fetchers", markdown: "## Section\n\nBody text." }
  });
  // 卡片预览被全文取代，不再重复
  assert.doesNotMatch(md, /📎/);
  assert.match(md, /^---$/m);
  assert.match(md, /^# Building Fetchers$/m);
  assert.match(md, /## Section/);
  assert.match(md, /Body text\./);
  assert.match(md, /#tweet/);
  assert.match(md, /#article/);
  assert.match(md, /#tweet\/jane/);
});
