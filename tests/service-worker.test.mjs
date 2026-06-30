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
  assert.match(md, /#clip\/example\.com/);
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
  assert.match(md, /#clip\/blog\.example\.com/);
  assert.match(md, /#clipping/);
});

test("renderImageMemoMarkdown: source link + image tag", () => {
  const md = api.renderImageMemoMarkdown({ pageUrl: "https://example.com/page", pageTitle: "Page" });
  assert.match(md, /\[Page\]\(https:\/\/example\.com\/page\)/);
  assert.match(md, /#clip\/example\.com/);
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
  assert.match(md, /#clip\/x\.com/);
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

test("safeTag: lowercases and replaces invalid chars", () => {
  assert.equal(api.safeTag("Example.COM:8080"), "example.com-8080");
  assert.equal(api.safeTag(""), "unknown");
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
