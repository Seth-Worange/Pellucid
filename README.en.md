<div align="center">
  <img src="shared/brand/pellucid-emblem.svg" width="72" alt="Pellucid" />
  <h1>Pellucid</h1>
  <p><strong>A local-first workspace for close reading, annotation, and AI-assisted notes</strong></p>
  <p><a href="https://github.com/Seth-Worange/Pellucid/releases/latest">Download for Windows</a> · <a href="README.md">简体中文</a></p>
</div>

Read PDFs, Markdown, and web pages on your desktop, or annotate a page directly in Chrome. Ask AI about a tricky passage, figure, or equation with the source in context. Turn the parts worth keeping into your own notes in Notion, Obsidian, or Typora.

![Pellucid's light reading desk with the library on the left and recent sources in the main area](docs/images/reading-desk-en.webp)

## From reading to notes

![Four steps: open a source, annotate it, ask and save, then refine and export](docs/images/workflow-en.png)

| While reading | What you can do in Pellucid |
| --- | --- |
| Open and organize sources | Read PDFs, Markdown, and web pages in tabs. Save web pages for offline reading or open local PDFs from your Zotero collections. |
| Mark what matters | Use four highlight colors, comments, rectangles, or ellipses. Translate selected text or capture a PDF region to ask about it. |
| Ask follow-up questions | Ask about a selection, screenshot, or document. Keep several conversations per source and follow citations back to the original text. |
| Refine and export notes | Save answers or distill them into knowledge cards. Use the source and your annotations to draft an editable note, review changes, add your own observations, and export or sync it. |

![Dark reading view with a knowledge card and an original answer expanded in the right panel](docs/images/knowledge-card-en.webp)

A knowledge card can show the original answers it was based on. When publishing an update, Pellucid writes to its managed section and preserves handwritten content elsewhere in the destination note.

## Get started

1. Download `Pellucid-win32-x64.zip` from [GitHub Releases](https://github.com/Seth-Worange/Pellucid/releases/latest), extract the whole folder, and launch `Pellucid.exe`.
2. Open the interactive reading guide on the home screen to practice highlighting, asking a question, and saving an answer. The sample works without model setup.
3. Import a source. To ask questions or draft notes with AI, set up a model under **Settings → Models**. With a vision-capable model, you can send an image on its own.
4. Under **Settings → Export**, choose your destination. For Notion, use an integration token and a page or database shared with that integration. For Obsidian, choose your vault. For Typora, choose a Markdown export folder.

<details>
<summary>Preview the interactive reading guide</summary>

![Dark home screen showing the sample document and a refraction illustration in the reading guide](docs/images/reading-guide-en.webp)

</details>

## Where your data lives

The desktop app and Chrome extension share a Local Hub on your computer. Sources, offline archives, annotations, conversations, and knowledge cards are stored in a local SQLite database and file system. The extension uses a pairing token to connect to the Hub on the same machine.

Online models, web search, online translation, and Notion sync send the relevant content to the services you configure. A local model can run inference on your computer.

## Run from source

Use Node.js 24 and Corepack, which selects the pnpm version pinned by this project. Run these commands from the repository root.

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm desktop
```

Electron manages the Local Hub. To run the Hub on its own, use `corepack pnpm dev:hub`. See [`.env.example`](.env.example) for standalone configuration.

<details>
<summary>Build and connect the Chrome extension (Chrome 116+)</summary>

```powershell
corepack pnpm --filter @pellucid/extension build
```

1. Open `chrome://extensions`, enable Developer mode, and use **Load unpacked** to select `apps/extension/.output/chrome-mv3`.
2. Keep the desktop app running. In **Settings → Connection**, copy the token under **Chrome Extension Pairing** and paste it into the extension side panel.
3. Enable Pellucid for the page and grant site access to annotate, ask questions, or archive the page.

</details>

| Command | Purpose |
| --- | --- |
| `corepack pnpm typecheck` | Check types across the desktop app, extension, and Hub |
| `corepack pnpm test` | Run Hub tests |
| `corepack pnpm build` | Build the desktop app and extension |
| `corepack pnpm package:win` | Build `release/Pellucid-win32-x64.zip` on Windows |

The [desktop app](apps/desktop) uses Electron, React, and PDF.js. The [Chrome extension](apps/extension) uses WXT. The [Local Hub](apps/hub) uses Fastify, SQLite, and FTS5.
