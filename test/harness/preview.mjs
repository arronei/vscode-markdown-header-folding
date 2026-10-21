// A stand-in for VS Code's Markdown preview webview: the same page template and Content-Security-Policy,
// VS Code's own preview script (index.js, pre.js) and styles from a real VS Code build, plus this
// extension's media/preview.js and preview.css. Pages are served from https://preview.test/ so localStorage
// behaves as in VS Code: shared by every preview, kept across reloads within a browser context.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderBody } from './render.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const ORIGIN = 'https://preview.test';
const NONCE = 'test-nonce';

// Theme colors the extension's CSS uses, from VS Code's Light Modern and Dark Modern themes.
const THEMES = {
	light: {
		bodyClass: 'vscode-light',
		vars: {
			'editor-background': '#ffffff',
			'editor-foreground': '#3b3b3b',
			foreground: '#3b3b3b',
			descriptionForeground: '#3b3b3b',
			focusBorder: '#005fb8',
			'editorGutter-foldingControlForeground': '#424242',
			'toolbar-hoverBackground': 'rgba(184, 184, 184, 0.31)',
			'editor-foldBackground': 'rgba(173, 214, 255, 0.3)',
			'editor-foldPlaceholderForeground': '#808080',
			'textLink-foreground': '#005fb8',
		},
	},
	dark: {
		bodyClass: 'vscode-dark',
		vars: {
			'editor-background': '#1f1f1f',
			'editor-foreground': '#cccccc',
			foreground: '#cccccc',
			descriptionForeground: '#9d9d9d',
			focusBorder: '#0078d4',
			'editorGutter-foldingControlForeground': '#cccccc',
			'toolbar-hoverBackground': 'rgba(90, 93, 94, 0.31)',
			'editor-foldBackground': 'rgba(38, 79, 120, 0.3)',
			'editor-foldPlaceholderForeground': '#808080',
			'textLink-foreground': '#4daafc',
		},
	},
};

const escapeAttribute = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * `order` controls which preview script runs first. VS Code loads both async, so either can; 'async' does
 * the same, the other two force an order.
 * @param {{ markdown: string, source: string, theme?: 'light' | 'dark', relay?: any, settings?: object,
 *   order?: 'async' | 'extension-first' | 'vscode-first' }} options
 */
export function previewHtml({ markdown, source, theme = 'light', relay, settings = {}, order = 'async', vscodeModule = true, contentInBody = false }) {
	// Recent releases pass the document to index.js in data-initial-md-content; older ones put it in <body>
	const content = renderBody(markdown, { relay, documentUri: source });
	// VS Code's own index.js is a module in recent releases (deferred unless async) and a classic script before
	const vscodeLoad = vscodeModule
		? { async: 'async type="module"', 'extension-first': 'type="module"', 'vscode-first': 'type="module"' }[order]
		: { async: 'async', 'extension-first': '', 'vscode-first': 'defer' }[order];
	const vscodeScript = `<script ${vscodeLoad} src="${ORIGIN}/vscode/index.js" nonce="${NONCE}" charset="UTF-8"></script>`;
	const extensionScript = `<script ${{ async: 'async', 'extension-first': '', 'vscode-first': 'defer' }[order]} src="${ORIGIN}/ext/preview.js" nonce="${NONCE}" charset="UTF-8"></script>`;
	const scripts = order === 'extension-first' ? [extensionScript, vscodeScript] : [vscodeScript, extensionScript];
	const t = THEMES[theme];
	const css = Object.entries(t.vars)
		.map(([k, v]) => `--vscode-${k}: ${v};`)
		.join(' ');
	const allSettings = {
		source,
		line: 0,
		scrollPreviewWithEditor: true,
		scrollEditorWithPreview: true,
		doubleClickToSwitchToEditor: true,
		disableSecurityWarnings: true,
		webviewResourceRoot: ORIGIN + '/',
		...settings,
	};
	const csp = `default-src 'none'; img-src 'self' https: data:; media-src 'self' https: data:; script-src 'nonce-${NONCE}'; style-src 'self' 'unsafe-inline' https: data:; font-src 'self' https: data:;`;
	return `<!DOCTYPE html>
<html style="${css}">
<head>
	<meta http-equiv="Content-type" content="text/html;charset=UTF-8">
	<meta http-equiv="Content-Security-Policy" content="${csp}">
	<meta id="vscode-markdown-preview-data"
		data-settings="${escapeAttribute(JSON.stringify(allSettings))}"
		data-strings="${escapeAttribute(JSON.stringify({ cspAlertMessageText: '', cspAlertMessageTitle: '', cspAlertMessageLabel: '' }))}"
		data-state="{}"
		data-initial-md-content="${contentInBody ? '' : escapeAttribute(content)}">
	<script nonce="${NONCE}">
		// What VS Code's webview host provides, recording what the preview posts back.
		window.__posted = [];
		window.__updates = 0;
		window.addEventListener('vscode.markdown.updateContent', () => window.__updates++);
		let state;
		window.acquireVsCodeApi = () => ({
			postMessage: (m) => window.__posted.push(m),
			getState: () => state,
			setState: (s) => { state = s; },
		});
		document.addEventListener('securitypolicyviolation', (e) => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI));
	</script>
	<style nonce="${NONCE}">html { background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); }</style>
	<script src="${ORIGIN}/vscode/pre.js" nonce="${NONCE}"></script>
	<link rel="stylesheet" type="text/css" href="${ORIGIN}/vscode/markdown.css">
	<link rel="stylesheet" type="text/css" href="${ORIGIN}/vscode/highlight.css">
	<link rel="stylesheet" type="text/css" href="${ORIGIN}/ext/preview.css">
</head>
<body class="vscode-body scrollBeyondLastLine showEditorSelection ${t.bodyClass}">
	${contentInBody ? content : ''}
	${scripts.join('\n\t')}
</body>
</html>`;
}

const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

/**
 * Serves preview pages and their scripts for a browser context. `pages` maps a path such as '/a.html' to
 * page options, and can be changed between navigations.
 * @param {import('playwright').BrowserContext} context
 * @param {string} vscodeMedia
 */
export async function servePreviews(context, vscodeMedia) {
	const pages = new Map();
	const manifest = JSON.parse(fs.readFileSync(path.join(vscodeMedia, '..', 'package.json'), 'utf8'));
	const vscodeModule = (manifest.contributes['markdown.previewScripts'] || []).some((s) => s?.type === 'module');
	const contentInBody = !fs.readFileSync(path.join(vscodeMedia, 'index.js'), 'utf8').includes('data-initial-md-content');
	await context.route(`${ORIGIN}/**`, async (route) => {
		const url = new URL(route.request().url());
		let file;
		if (url.pathname.startsWith('/vscode/')) file = path.join(vscodeMedia, path.basename(url.pathname));
		else if (url.pathname.startsWith('/ext/')) file = path.join(repo, 'media', path.basename(url.pathname));
		if (file) {
			return route.fulfill({ body: fs.readFileSync(file), contentType: TYPES[path.extname(file)] });
		}
		const options = pages.get(url.pathname);
		if (options) return route.fulfill({ body: previewHtml({ vscodeModule, contentInBody, ...options }), contentType: 'text/html' });
		return route.fulfill({ status: 404, body: 'not found' });
	});
	return pages;
}

/**
 * Sends the preview what VS Code sends when the document changes (or the preview switches documents), and
 * waits until the preview has applied it.
 * @param {import('playwright').Page} page
 */
export async function updateContent(page, { markdown, source, relay }) {
	const content = renderBody(markdown, { relay, documentUri: source });
	const before = await page.evaluate(() => window.__updates);
	await page.evaluate(({ content, source }) => window.postMessage({ type: 'updateContent', content, source }, '*'), { content, source });
	await page.waitForFunction((n) => window.__updates > n, before);
}

/** A summary of the preview's top-level blocks for assertions. */
export function blocks(page) {
	return page.evaluate(() =>
		[...document.querySelector('.markdown-body').children].map((el) => {
			const r = el.getBoundingClientRect();
			const toggle = el.querySelector(':scope > .mdhf-toggle');
			return {
				tag: el.tagName.toLowerCase(),
				id: el.id || undefined,
				text: (el.textContent || '').trim().slice(0, 40),
				hidden: el.classList.contains('mdhf-hidden'),
				height: r.height,
				visible: el.checkVisibility({ visibilityProperty: true }) && r.height > 0,
				folded: el.classList.contains('mdhf-folded'),
				toggles: el.querySelectorAll(':scope > .mdhf-toggle').length,
				expanded: toggle ? toggle.getAttribute('aria-expanded') : undefined,
				toggleShown: toggle ? getComputedStyle(toggle).display !== 'none' : false,
			};
		})
	);
}

/** Clicks a heading's fold control. */
export async function clickToggle(page, headingId, modifiers = []) {
	const toggle = page.locator(`#${headingId} > .mdhf-toggle`);
	await page.locator(`#${headingId}`).hover();
	await toggle.click({ modifiers });
}
