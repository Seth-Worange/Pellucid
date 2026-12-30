<div align="center">
  <a href="https://pellucid-reading.tranquilgoose9.chatgpt.site"><img src="shared/brand/pellucid-mark.svg" width="72" height="72" alt="Pellucid website" /></a>
  <h1>Pellucid</h1>
  <p><strong>A local-first workspace for reading, annotation, and AI-assisted notes</strong></p>
  <p>
    <a href="#installation"><img src="docs/images/badge-desktop.svg" height="32" alt="Windows / macOS" /></a>
    <a href="#browser-extension"><img src="docs/images/badge-extension.svg" height="32" alt="Chrome / Edge" /></a>
    <a href="#data-and-privacy"><img src="docs/images/badge-storage.svg" height="32" alt="SQLite / FTS5" /></a>
    <a href="#keep-your-own-interpretation"><img src="docs/images/badge-export.svg" height="32" alt="Notion / Obsidian / Typora" /></a>
  </p>
  <p>
    <a href="https://pellucid-reading.tranquilgoose9.chatgpt.site"><strong>Website</strong></a>
    &nbsp; · &nbsp;
    <a href="https://pellucid-reading.tranquilgoose9.chatgpt.site/guide.html">Illustrated guide (中文)</a>
    &nbsp; · &nbsp;
    <a href="#installation">Download</a>
    &nbsp; · &nbsp;
    <a href="#browser-extension">Browser extension</a>
    &nbsp; · &nbsp;
    <a href="https://github.com/Seth-Worange/Pellucid/releases/latest">Release notes</a>
    &nbsp; · &nbsp;
    <strong>English</strong> / <a href="README.zh-CN.md">简体中文</a>
  </p>
</div>

Highlight passages in PDFs, Markdown files, and web pages. Ask AI about a figure, then follow a citation back to the source.

Pellucid can turn the text, your annotations, and saved answers into a draft. Review it section by section, then publish to **Notion** or export Markdown for **Obsidian** or **Typora**.

<p align="center">
  <a href="https://pellucid-reading.tranquilgoose9.chatgpt.site"><img src="docs/images/hero-workbench-en.png" width="100%" alt="Pellucid website · Desktop library and reading desk" /></a>
</p>

## Installation

These links follow the [latest release](https://github.com/Seth-Worange/Pellucid/releases/latest). The desktop app includes everything it needs to run.

| Platform | Download | Install |
| --- | --- | --- |
| Windows x64 installer | [Releases](https://github.com/Seth-Worange/Pellucid/releases/latest) | Starting with v0.1.7, run `Pellucid-Setup-<version>.exe` and choose an installation folder |
| Windows x64 portable | [Windows ZIP](https://github.com/Seth-Worange/Pellucid/releases/latest/download/Pellucid-win32-x64.zip) | Extract the entire folder and run `Pellucid.exe` |
| macOS · Apple Silicon | [ARM64 DMG](https://github.com/Seth-Worange/Pellucid/releases/latest/download/Pellucid-macos-arm64.dmg) | Open the disk image and drag Pellucid to Applications |
| macOS · Intel | [x64 DMG](https://github.com/Seth-Worange/Pellucid/releases/latest/download/Pellucid-macos-x64.dmg) | Open the disk image and drag Pellucid to Applications |
| Chrome / Edge | [Extension ZIP](https://github.com/Seth-Worange/Pellucid/releases/latest/download/Pellucid-extension-chrome.zip) | Start the desktop app, then [pair the extension](#browser-extension) |

To switch from the Windows portable build, quit Pellucid from the tray and install into an empty folder. The same Windows account keeps its default library. Check for updates under **Settings → Help**, then choose **Restart and update** when the download finishes. Portable builds still require manual updates.

On a Mac, check **About This Mac** to identify your chip. Current builds are ad hoc signed and have not been notarized by Apple.

**New to Pellucid?** An empty library opens with *Welcome to Pellucid*. Select a sentence, pick a highlight color, and write your first note alongside the document. Both work offline. Replay the walkthrough from **Reading guide** on the home screen or **Settings → Help**.

<details>
<summary>Preview the reading guide</summary>

<p align="center">
  <img src="docs/images/guide-tour-en.png" width="100%" alt="Highlight a sentence in the welcome document" />
</p>

</details>

## From reading to notes

Drag a second document from the library or tab bar into the reader to compare two sources side by side or vertically. Drop another document onto either view to replace it while keeping the original tab. Use the controls at either end of the title bar to hide and reopen the side panes.

Drag a view’s title to the left or right edge to place it beside the other document, or to the top or bottom to stack them. Drag the divider to resize the views. Double-click it to split the space evenly.

<p align="center">
  <img src="docs/images/workflow-en.png" width="100%" alt="Open a source, annotate, ask questions, and write a note" />
</p>

### Read a paper

Open a PDF, Markdown file, or web page. Save a snapshot to revisit an article offline. If you use Zotero, connect the folder containing `zotero.sqlite` in **Settings → General** to browse collections and open local PDFs.

In a PDF, select **Text note** to add a note. Select a note to change its font size, pick a preset or custom text color using **A**, or toggle the square icon to hide the frame and background. Drag to move it or double-click to edit.

Select a passage to highlight it, add a comment, or ask a question. In a PDF, hold `Alt` (Option on Mac) and drag to copy a snapshot to the clipboard. Use a rectangle or ellipse to leave a mark on the page. For English–Chinese translation, turn on **Selection translation** in **Settings → General**.

### Check the evidence

Connect a provider in **Settings → Models**, or scan for installed servers and command-line tools in **Settings → Local AI**. With a vision model, you can paste a figure directly into the chat.

> In this ablation table, which component made the biggest difference? Identify the control group and compare the result with the authors’ explanation.

Follow a citation back to the source. You can keep separate chats for methods and results, highlight part of an answer, or save it for your notes. For a complex mechanism, try asking for an interactive diagram.

<p align="center">
  <img src="docs/images/studio-dark-en.png" width="100%" alt="Equations, a highlighted passage, and a cited answer in dark mode" />
</p>

### Keep your own interpretation

In **Note**, enter an optional reading goal such as “Can I use this method with my dataset?” and choose **Generate reading note**.

In a source chat, select a passage and ask “Add the experimental conditions to my reading note” or “Append the second point of your last answer to my notes.” The addition preserves your writing and can be undone. Temporary chats cannot append automatically. To check public facts, try “Search the web for QMSum NAACL” or supply a public URL. Ask to “use only the paper” to keep the search local.

Open **Note sources** to review candidate questions. **Auto-draft for this source** is off by default and applies to one source on this device. With new evidence and an idle reader, the model prepares a draft using the source, annotations and relevant saved exchanges. Temporary chats are excluded. Review changes before accepting them.

Later, choose **Update note** to compare additions and deletions. **Changes to your own writing and whole-section deletions require individual approval.** The **Select all** button skips them.

Choose a destination in **Settings → Export**. For Notion, supply the integration token and give the integration access to the target page or database. For Obsidian, choose a vault. For Typora, choose a Markdown folder. Subsequent updates preserve text outside the section Pellucid manages.

## Browser extension

Save highlights, comments, and chats from a web page to your desktop library. The floating panel keeps the article at its original width. Drag the left edge to resize it, or switch to the browser’s docked side panel.

1. The **Windows installer** includes extension files by default. Go to **Settings → Connection → Browser extension** and open the folder and the Chrome or Edge extensions page. For portable or macOS builds, extract the extension ZIP and open `chrome://extensions` (Chrome 116+) or `edge://extensions`.
2. Turn on **Developer mode**, choose **Load unpacked**, and select `ChromeExtension` or the extracted folder containing `manifest.json`.
3. Keep the desktop app running. In the bundled extension, select **连接桌面端** (Connect to desktop) and approve the matching code on your desktop. For the standalone ZIP, copy the token from **Settings → Connection** and paste it under **手动配对** (Manual pairing).
4. On a web page, select text and right-click **向 Pellucid 提问** to open a question with the passage attached. Opening the extension also enables selection tools for the current page. For automatic activation, grant access to the current site or all sites in extension settings.

Existing standalone installations can keep their original folder and pairing. Enable only one copy. If your browser still shows an older version after a desktop update, select **Reload** on the extensions page.

<p align="center">
  <img src="docs/images/extension-floating-en.png" width="100%" alt="A selection on a web page alongside the floating extension panel" />
</p>

## Data and privacy

The desktop app and extension share a local Hub. It stores sources, annotations, chats, and notes in SQLite and files on your computer.

Official desktop builds include sign-in under **Settings → Account**. The beta is invitation-only. You can keep working locally without an account. Sync is off by default, and synced content is not end-to-end encrypted.

Open **Settings → Storage & sync** to choose what to sync, check disk usage or move your library. Choose a private folder outside the application directory. The original copy stays in place by default. You can opt to permanently remove the original library files after verification.

Online models, web search, translation, and Notion sync send relevant content to the services involved. A locally installed AI command-line tool may still use a cloud model. For offline reading, open a local file or a saved web snapshot.

## Run from source

With **Node.js 24** and **Corepack** installed, run these commands from the repository root. The desktop app starts the local Hub automatically.

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm desktop
```

**Preview local changes**　After installing dependencies, double-click [preview.cmd](preview.cmd) on Windows or run `corepack pnpm preview` from the repository root. Look for **Preview** in the top left. It runs alongside the installed app with a separate library in `.pellucid-preview/` on port `37742`. Close the preview window and reopen it to pick up changes. Test installation, automatic updates, and extension pairing separately.

On macOS, you can also double-click [mac-start.command](scripts/mac-start.command) to launch the app or [mac-build-app.command](scripts/mac-build-app.command) to package it.

<details>
<summary>Development, testing, and packaging commands</summary>

| Command | Purpose |
| --- | --- |
| `corepack pnpm dev:hub` | Run the Hub separately. See [`.env.example`](.env.example) |
| `corepack pnpm typecheck` | Typecheck the desktop app, extension, and Hub |
| `corepack pnpm test` | Run tests |
| `corepack pnpm eval:agent` | Run the offline agent checks. See [multi-hop retrieval results](docs/agent-multihop.md), [answer evaluation](docs/agent-adaptive.md) and [optional local E5 setup](docs/agent-retrieval.md). |
| `corepack pnpm build` | Build the desktop app and extension |
| `corepack pnpm --filter @pellucid/extension zip` | Package the browser extension |
| `corepack pnpm package:win` | Build the Windows installer, update manifest, block map, and portable ZIP |
| `corepack pnpm package:setup` | Build the Windows installer and update files without replacing the portable copy |
| `corepack pnpm package:mac` | Build the app, DMG, and ZIP on macOS |

Commit the changes and bilingual notes in `docs/releases/v<version>.md` together on `main` (English first, then Simplified Chinese). Keep that commit local. Preview with `node scripts/release.mjs patch`, then run `node scripts/release.mjs patch --publish --amend` to include both package versions in the same commit and push the branch and tag together. GitHub Actions builds the release. Use `minor` or `major` for larger releases.

Single-commit publishing requires one unpushed, untagged commit directly above the remote `main`. If the changes are already public, omit `--amend` to preserve history.

Set `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` in GitHub Actions secrets to sign the Windows installer. When configured, an invalid signature blocks publication.

</details>

<p align="center">
  <a href="apps/desktop">Desktop</a> ·
  <a href="apps/extension">Browser extension</a> ·
  <a href="apps/hub">Local Hub</a>
</p>
