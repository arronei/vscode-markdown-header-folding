# Development

Everything is in this repo: the extension has no runtime dependencies and no build step.

| Path | What it is |
| --- | --- |
| `media/preview.js`, `media/preview.css` | The folding itself. VS Code loads them into its Markdown preview (`markdown.previewScripts`, `markdown.previewStyles`). |
| `src/extension.js` | The commands, and the markdown-it plugin that passes them to the preview |
| `src/relay.js` | How a command gets from the extension host to the preview: see [How it works](#how-it-works) |
| `test/unit/` | Unit tests, and preview tests in Chromium with VS Code's own preview script |
| `test/e2e/` | End-to-end test in real VS Code |
| `test/harness/` | Shared test code: finding a VS Code build, rendering Markdown like VS Code, a stand-in preview page |
| `test/fixtures/sample.md` | A document with every heading level, used by the tests and the F5 window |
| `.github/workflows/ci.yml` | Tests on every push and pull request; publishes new versions from `main` |

## Setup

Needs Node 22 or later.

```powershell
npm install
npx playwright install chromium
```

## Try it

Press F5 in VS Code (**Run Extension**). It opens a window with the extension loaded on `test/fixtures`; open `sample.md` and its preview (Ctrl+K V). Or from a terminal:

```powershell
code --extensionDevelopmentPath=D:\GitHub\vscode-markdown-header-folding D:\GitHub\vscode-markdown-header-folding\test\fixtures
```

After changing a file, run **Developer: Reload Window** in that window.

## Test

| Command | What it runs | Time |
| --- | --- | --- |
| `npm test` | The relay's unit tests, and `media/preview.js` with VS Code's own preview script in Chromium: folding at every level, Shift+click, keyboard, edits, switching documents, either script loading first, saved folds, commands, Find, scroll sync | under a minute |
| `npm run test:e2e` | The extension in real VS Code, driven through its UI: the chevrons, editing, the Command Palette, shortcuts, the right-click menu and submenu, Find, scroll sync, closing and reopening the preview, restarting VS Code, the preview editor | about a minute |

Both use the current stable VS Code, downloaded into `.vscode-test/` on first use (not committed). Set `VSCODE_VERSION` (such as `1.108.0` or `insiders`) to test another release, or `VSCODE_EXECUTABLE` to use a VS Code you already have.

The oldest supported release is 1.108 (`engines.vscode` in `package.json`), and both suites pass on it. Before 1.108, the preview's preview-to-editor scroll sync doesn't skip zero-height content, so scrolling the preview past a folded section can make the editor jump. On Linux without a display, run the end-to-end test under `xvfb-run -a`. Set `MDHF_SCREENSHOTS` to a folder to save screenshots from it.

The preview tests run VS Code's real preview script (`index.js`, `pre.js`, `markdown.css` from the downloaded build), so a VS Code change that breaks the extension shows up there. The end-to-end test also checks VS Code still renders the preview the way `test/harness/render.mjs` assumes.

## Package and install

```powershell
npm run package
code --install-extension markdown-header-folding-0.1.0.vsix --force
```

`npm run package` runs `vsce package` through npx and writes `markdown-header-folding-<version>.vsix`. Only the files listed in `.vscodeignore` go in it. Check with `npx -y @vscode/vsce@4 ls`.

## Release

1. Bump `version` in `package.json` and add a `## <version>` section at the top of `CHANGELOG.md`.
2. Commit and push to `main`.

CI runs the tests, and when there's no GitHub Release for the version yet, publishes it: to the VS Code Marketplace first, then as a GitHub Release (tag `v<version>`) with the `.vsix` attached and that version's changelog section as its notes. If publishing fails, no release is made, so the next run tries again. CI never commits.

One-time setup: CI signs in to the Marketplace with [Trusted Publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension), so there is no token to store or renew. On the [publisher page](https://marketplace.visualstudio.com/manage/publishers/arronei), open **Trusted Publishing**, expand **Create** and enter:

| Field | Value |
|---|---|
| Policy name | `vscode-markdown-header-folding` |
| Repository owner | `arronei` |
| Repository name | `vscode-markdown-header-folding` |
| Workflow filename | `ci.yml` |
| Environment | leave empty |

If the policy is missing or wrong, publishing fails: fix it, then run the workflow from **Actions → CI → Run workflow**.

## How it works

**Folding.** VS Code's preview renders each block of the document as a direct child of `.markdown-body`, so a heading's section is every following sibling up to the next heading of the same or a higher level. `preview.js` adds a chevron button to each heading and hides a folded section's siblings with a class. It never restructures the markup.

**Edits.** When the document changes, VS Code posts the preview an `updateContent` message. The preview morphs its DOM to the new render, which strips everything `preview.js` added, then fires `vscode.markdown.updateContent`. `preview.js` re-applies its state then, before the browser paints. It also needs the message's document URI, since the preview may have switched documents. Both scripts load async, so either can see the message first; `preview.js` syncs from whichever of the two events comes second. The preview tests run both load orders.

Folds are keyed by heading id. When the headings are unchanged except that a folded one's id changed (it was renamed), the fold moves to the new id.

**Saved folds.** Each document's folds are saved in `localStorage` under its URI. VS Code gives each kind of Markdown preview a fixed origin, so the storage is shared by all previews of that kind and survives reloads and restarts.

**Scroll sync.** VS Code syncs the editor and preview by the `data-line` of every block. Folded content stays in the layout with zero height, stacked at its heading's position, so lines inside a folded section map to its heading, and the preview's own scroll sync skips it.

**Find.** Folded content is `hidden="until-found"`: the browser doesn't render it, but its find-in-page still searches it, and fires `beforematch` on it before showing a match there. Desktop VS Code finds in a webview with the browser's find-in-page, and `preview.js` opens the sections around the match on `beforematch`. VS Code for the Web calls `window.find()` in the preview instead; `preview.js` wraps it so that during the call everything is shown (nothing is painted meanwhile), and afterwards everything is folded again except the sections around the match.

**Commands.** The extension host can't message the preview, which belongs to the built-in Markdown extension. So a command is queued in `relay.js` and the previews are refreshed (`markdown.preview.refresh`, which reloads them). For the next few seconds every render carries the queued commands in a hidden `.mdhf-signal` element, added by a markdown-it plugin (`markdown.markdownItPlugins`). `preview.js` runs each command once (it records the ones it ran in `sessionStorage`, which outlives the reload), if it's meant for it:

| Invoked from | Applies to |
| --- | --- |
| The preview's right-click menu | That preview: its document URI comes from the `data-vscode-context` that `preview.js` sets on `<body>` |
| A Markdown editor (Command Palette) | That document's previews |
| A focused preview (Command Palette or shortcut) | The preview that last had focus, which each preview records in `localStorage` |
