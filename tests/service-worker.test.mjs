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
