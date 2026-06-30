<div align="center">

# Memos Clipper

**Highlight · Clip · Save to [Memos](https://github.com/usememos/memos) — now with one-tap X (Twitter) bookmarks.**

English | [简体中文](README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Manifest](https://img.shields.io/badge/Chrome%20Extension-MV3-4285F4.svg)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![No Build](https://img.shields.io/badge/build-no%20bundler-6E7681.svg)](scripts/build.mjs)

</div>

A Chrome extension to **highlight text**, **clip full-page content**, and **save images** from any web page directly into your self-hosted [Memos](https://github.com/usememos/memos) instance. **On x.com, tapping a tweet's native bookmark button syncs the whole tweet (text / quote / engagement / images) into Memos.** Memos is the single source of truth for storage and display.

## ✨ Features

- 🐦 **One-tap X bookmarks**: On x.com, click a tweet's native bookmark button and — in addition to X's own bookmark — sync the tweet text, author, quoted tweet, engagement metrics (replies / retweets / likes / views), permalink, and **images (uploaded as attachments)** into a Memos memo, auto-tagged `#clip/x.com #tweet #tweet/<author>`.
- ✍️ **Highlight to memo**: Select text → floating button (or `Ctrl+E`) → add note / tags / color → save as a memo.
- 📄 **Full-page clipping**: Press `Ctrl+O` to extract the main content as Markdown via [Defuddle](https://github.com/5eure/defuddle).
- 🖼️ **Right-click image save**: Right-click an image → "Save image to Memos" to upload it as a Memos attachment.
- 🏷️ Everything is auto-tagged with the source link and `#clip/<domain>` for site-based filtering inside Memos.

> Highlights are not persisted or restored on the page — the Memos timeline is your record.

## 📋 Prerequisites

1. A running Memos instance (self-hosted or a hosted service).
2. A Personal Access Token, created under Memos → **Settings → Access Tokens**.
3. A **recent Memos version** (≥ 0.22) is recommended. Image upload relies on the attachment endpoints (`POST /api/v1/memos` + `POST /api/v1/attachments`); **Memos ≥ 0.26.2 only accepts multipart/form-data uploads**, which this extension implements.

## 🚀 Installation

1. Build the artifact:
   ```bash
   pnpm build      # or: node scripts/build.mjs chrome
   ```
   Output lands in `dist/chrome/`. For development you can also load the repo root directly (source is the artifact — no bundler).
2. Open `chrome://extensions` and toggle **Developer mode** (top-right).
3. Click **Load unpacked** and select `dist/chrome` (or the repo root).

## ⚙️ Configuration

1. Click the extension icon to open the side panel.
2. Open Settings:
   - **Host**: Your Memos URL, e.g. `https://memos.example.com` (https prefix, trailing slash, and accidental `/api/v1` are auto-normalized).
   - **Access token**: Paste the token from the previous step.
   - **Default visibility**: Default visibility for new memos (Private / Workspace / Public). **X tweets follow this too.**
   - **Right-click images to save**: Register the image context menu when enabled.
3. Click **Test** to verify the connection (returns the instance URL and username on success), then **Save**.

## 📖 Usage

| Action | Trigger |
| --- | --- |
| Sync an X tweet | Click X's native **bookmark** button on a tweet in x.com |
| Highlight to memo | Select text → floating button ✦, or the highlight shortcut (default `Ctrl+E`) |
| Full-page clip | The clip shortcut (default `Ctrl+O`) |
| Save an image | Right-click an image → "Save image to Memos" |
| Close a popup | `Esc` |

Shortcuts and the floating-button toggle are configurable in Settings.

<details>
<summary><b>What a saved tweet looks like in Memos</b></summary>

```markdown
**Elon Musk** (@elonmusk)

Saving Twitter was 80% of the reason I bought it.

💬 12  🔁 34  ❤️ 56  👁 789

🔗 [Source](https://x.com/elonmusk/status/123456789)

#clip/x.com #tweet #tweet/elonmusk
```

Images are rendered as Memos attachment thumbnails, and the Markdown link points back to the original tweet.
</details>

## 🛠️ Development

```bash
pnpm install          # optional: zero runtime deps, used only for scripts
pnpm test             # unit tests (renderMarkdown / dataUrlToBlob, etc.)
pnpm check            # syntax-check the two core JS files
pnpm build            # package into dist/chrome
```

### Architecture

Source is the artifact (no bundler). Three layers, where UI never touches `chrome.storage` or the network directly — everything is routed through the service worker:

- `content/content-script.js` — highlight capture, floating button, editor, tag picker, Defuddle clipping, image fetching, **X tweet DOM extraction and bookmark hijacking**.
- `background/service-worker.js` — message hub, settings, Memos API (`memosRequest` / `createMemo` / `uploadAttachment`), context menus, Markdown rendering (`renderMemoMarkdown` / `renderClippingMarkdown` / `renderImageMemoMarkdown` / `renderTweetMarkdown`).
- `sidepanel/` — settings panel + selection editor (an input surface alongside the in-page editor).

Data flow (highlight example): select text → content script builds a draft → `SAVE_ANNOTATION` → service worker `renderMemoMarkdown` → `POST /api/v1/memos` → returned to UI.

X tweet data flow: bookmark click (capture-phase event delegation) → `extractTweetContent` + `downloadTweetImages` (in content-script context) → `SAVE_TWEET` → service worker `saveTweet` (uploads images as attachments one by one) → `renderTweetMarkdown` → `POST /api/v1/memos`.

## ⚠️ Known Limitations

- **X selector dependency**: Tweet extraction relies on X's internal `data-testid` DOM attributes (`bookmark` / `tweetText` / `User-Name`, etc.). An X redesign may break extraction; on failure it still saves whatever fields it can capture (at least the link).
- **X image CORS**: Images are fetched in the page context; occasional rejections cause that single image to be skipped while the text is still saved.
- **Cross-origin images**: Right-click image save also fetches in the page context; strict CORS / hotlink-protected images may fail.
- **Large images**: 15 MB per image.
- **Attachment compatibility**: Attachment field names vary across Memos versions; `attachments[].name` is preferred. If a memo doesn't inline the image after saving, upgrade Memos to the latest version.

## 🤝 Contributing

Issues and PRs are welcome. Please open an Issue first to describe the problem or feature so we can align on direction.

```bash
git checkout -b feat/your-feature
# make changes
pnpm test && pnpm check && pnpm build
git commit -m "feat: ..."
```

## 📄 License

[MIT](LICENSE) © 2026 Foolgry
