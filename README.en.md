<div align="center">
  <br />
  <img src="shared/brand/pellucid-emblem.svg" width="80" height="80" alt="Pellucid" />
  <h1>Pellucid</h1>
  <p><strong>A local-first workspace for close reading, annotation, and AI-assisted notes</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Desktop-Windows%20x64-163D34?style=flat-square" alt="Windows Desktop" />
    <img src="https://img.shields.io/badge/Extension-Chrome%20%2F%20Edge%20MV3-2b88eb?style=flat-square" alt="Chrome Extension" />
    <img src="https://img.shields.io/badge/Storage-Local%20SQLite%20%2B%20FTS5-5D9282?style=flat-square" alt="Local SQLite" />
    <img src="https://img.shields.io/badge/Export-Notion%20%C2%B7%20Obsidian%20%C2%B7%20Typora-181c24?style=flat-square" alt="Export Destinations" />
  </p>
  <p>
    <a href="https://github.com/Seth-Worange/Pellucid/releases/latest"><strong>Download for Windows</strong></a>
    &nbsp;·&nbsp;
    <a href="#chrome-extension-floating-overlay--docked-side-panel">Chrome Extension</a>
    &nbsp;·&nbsp;
    <a href="#get-started">Get Started</a>
    &nbsp;·&nbsp;
    <a href="README.md">简体中文</a>
  </p>
  <br />
</div>

<p align="center">
  Read <strong>PDFs, Markdown, and web pages</strong> on your desktop, or annotate live articles right inside Chrome.<br />
  Ask AI about any tricky paragraph, figure, or equation with full source context—then turn what matters into clean, grounded notes synced to Notion, Obsidian, or Typora.
</p>

<div align="center">
  <img src="docs/images/hero-workbench-en.png" alt="Pellucid light reading desk with sidebar library and source cards" width="100%" />
</div>

<br />

## From reading to notes

<div align="center">
  <img src="docs/images/workflow-en.png" alt="Four-step workflow: gather sources, mark and snip, ask with context, refine and publish" width="100%" />
</div>

<br />

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>📚 Multi-format reading desk</h3>
      <p>Read <strong>PDFs, Markdown, and web pages</strong> side by side in tabs. Open live web pages or save offline snapshots, and import local PDFs straight from your <strong>Zotero</strong> collections.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🖍️ Rich highlights & region snip</h3>
      <p>Mark passages with four highlight colors, comments, rectangles, or ellipses. Translate selections on the fly, or capture any region of a PDF, Markdown doc, or web page to ask AI about figures and equations.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>💬 Grounded AI Q&A & citations</h3>
      <p>Ask multi-turn follow-ups about a selection, image, or full document with adjustable <strong>reasoning effort</strong>. Clickable citations jump back to the exact passage, and useful threads distill into traceable knowledge cards.</p>
    </td>
    <td width="50%" valign="top">
      <h3>📝 Diff review & incremental sync</h3>
      <p>Draft structured reading notes from your sources and highlights, review section-by-section diffs, and publish to Notion, Obsidian, or Typora while preserving handwritten content outside Pellucid’s managed section.</p>
    </td>
  </tr>
</table>

<br />

## Deep reading & grounded Q&A studio

<div align="center">
  <img src="docs/images/studio-dark-en.png" alt="Pellucid dark reading studio showing equations, floating annotation bar, streaming chat with citations, knowledge card, and reasoning effort slider" width="100%" />
</div>

<p align="center">
  <sub>Dark graphite studio: citation chips like <code>[E1]</code> jump right back to the text, knowledge cards preserve source turns, and reasoning effort adjusts on demand.</sub>
</p>

<br />

## Chrome Extension: Floating Overlay & Docked Side Panel

Click the toolbar icon—or highlight text and click **Note / Ask AI**—to slide open a **frosted floating workspace over the right edge of the page** without squishing article layouts or wide figures. Drag the left edge to resize freely, or switch to Chrome’s native docked side panel with one click.

<div align="center">
  <img src="docs/images/extension-floating-en.png" alt="Pellucid Chrome extension floating side overlay with in-page highlights and one-click dock switch" width="100%" />
</div>

- **Unified desktop feel**: Shares the desktop app’s three-tab studio (Highlights / Chat / Note), streaming chat bubbles, edit/preview notes, and diff review.
- **One local library**: Highlights, offline archives, chats, and notes sync directly to the same Local Hub SQLite database.

<br />

## Interactive AI reading guide

On first launch with an empty library, Pellucid opens an offline interactive guide—**How Attention Reads Long Context**—complete with an interactive Self-Attention arc diagram so you can try selecting, highlighting, asking AI, and saving notes before configuring any model.

<div align="center">
  <img src="docs/images/guide-tour-en.png" alt="Interactive AI reading guide featuring Self-Attention arc visualization and three-tab walkthrough" width="100%" />
</div>

<br />

## Get started

1. **Download Desktop**: Grab `Pellucid-win32-x64.zip` from [GitHub Releases](https://github.com/Seth-Worange/Pellucid/releases/latest), extract the folder, and launch `Pellucid.exe`.
2. **Try the Guide**: Walk through the interactive reading guide on first launch, or reopen it anytime from **Reading Guide** on the home screen.
3. **Connect a Model**: Configure your preferred AI provider under **Settings → Models** (vision-capable models accept screenshots and dropped images), or connect a local inference server.
4. **Pick a Note Destination**: Configure Notion, Obsidian, or Typora under **Settings → Export**.

<details>
<summary><strong>Install & pair the Chrome / Edge extension (Chrome 116+)</strong></summary>

<br />

1. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
2. Click **Load unpacked** and choose `release/Pellucid-extension-chrome` (or `apps/extension/.output/chrome-mv3`). A packaged zip is also available at `release/Pellucid-extension-chrome.zip`.
3. Keep the desktop app running, copy the token under **Settings → Connection → Chrome Extension Pairing**, and paste it into the extension settings.
4. Open the floating overlay on any web page and grant site access to highlight, translate, ask AI, or archive.

</details>

<br />

## Where your data lives

- **Local-first storage**: Both the desktop app and Chrome extension share a **Local Hub** on your machine. Sources, offline archives, annotations, conversations, and knowledge cards live in a local SQLite database (with FTS5 search) and file store.
- **Explicit external calls**: Online models, web search, online translation, and Notion sync only send relevant context to the services you configure. Use a local model for fully offline inference.

<br />

## Run & build from source

Requires **Node.js 24** and **Corepack** (using the pinned `pnpm` version). Run from the repository root:

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm desktop
```

> Electron manages the Local Hub automatically. To run the Hub standalone, use `corepack pnpm dev:hub` (see [`.env.example`](.env.example)).

| Command | Purpose |
| :--- | :--- |
| `corepack pnpm typecheck` | Typecheck desktop app, extension, and Local Hub |
| `corepack pnpm test` | Run Local Hub unit tests |
| `corepack pnpm build` | Build desktop app and Chrome extension |
| `corepack pnpm --filter @pellucid/extension zip` | Build and package the Chrome extension `.zip` |
| `corepack pnpm package:win` | Package Windows desktop app into `release/Pellucid-win32-x64.zip` |

<br />

<div align="center">
  <sub>
    <a href="apps/desktop">Desktop</a> (Electron · React · PDF.js) ·
    <a href="apps/extension">Chrome Extension</a> (WXT · MV3) ·
    <a href="apps/hub">Local Hub</a> (Fastify · SQLite · FTS5)
  </sub>
</div>
