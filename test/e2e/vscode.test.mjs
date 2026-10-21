// End-to-end: the extension in real VS Code (see test/harness/vscode.mjs for which build), driven through its
// UI with Playwright: the preview webview, editing, the Command Palette, keybindings, the preview's
// right-click menu, and closing and reopening the preview. On Linux without a display, run it under
// `xvfb-run -a`. Set MDHF_SCREENSHOTS to a folder to save screenshots of the preview there.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it as test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { vscodeExecutable, vscodeVersion } from '../harness/vscode.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SAMPLE = fs.readFileSync(path.join(repo, 'test/fixtures/sample.md'), 'utf8');
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const screenshots = process.env.MDHF_SCREENSHOTS ? path.resolve(process.env.MDHF_SCREENSHOTS) : null;

let app;
let win;
let tmp;
const errors = [];

async function waitFor(fn, what, timeout = 20000) {
	const end = Date.now() + timeout;
	let last;
	while (Date.now() < end) {
		try {
			const value = await fn();
			if (value) return value;
		} catch (e) {
			last = e;
		}
		await new Promise((r) => setTimeout(r, 200));
	}
	throw new Error(`Timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
}

/**
 * The Markdown preview's content frame. When the preview reloads, VS Code loads the new content in a
 * "pending-frame" and then swaps it in as "active-frame", so only take the active one.
 */
function preview() {
	return waitFor(async () => {
		for (const frame of win.frames()) {
			if (frame.isDetached()) continue;
			const id = await (await frame.frameElement().catch(() => null))?.getAttribute('id').catch(() => null);
			if (id !== 'active-frame') continue;
			if (await frame.$('.markdown-body .mdhf-toggle').catch(() => null)) return frame;
		}
		return null;
	}, 'the Markdown preview with fold controls');
}

const exactly = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

/** Ids of folded headings in the preview. */
async function folded() {
	const frame = await preview();
	return frame.$$eval('.markdown-body > .mdhf-folded', (els) => els.map((el) => el.id));
}

async function waitForFolded(expected, what) {
	let last;
	await waitFor(async () => {
		last = await folded();
		return JSON.stringify(last) === JSON.stringify(expected);
	}, `${what} (folded: ${JSON.stringify(last)})`).catch((e) => {
		throw new Error(`${e.message}; last folded: ${JSON.stringify(last)}`);
	});
}

/** Runs a command from the Command Palette. `then` picks an item from a quick pick the command opens. */
async function runCommand(title, then) {
	await win.keyboard.press('F1');
	const input = win.locator('.quick-input-widget input');
	await input.waitFor();
	await input.fill(`>${title}`);
	const row = win.locator('.quick-input-list .monaco-list-row', { hasText: title }).first();
	await row.waitFor();
	await win.keyboard.press('Enter');
	if (then) {
		await win.locator('.quick-input-list .monaco-list-row', { hasText: then }).first().click();
	}
	await win.locator('.quick-input-widget').waitFor({ state: 'hidden' });
}

/** Gives the preview keyboard focus. */
async function focusPreview() {
	const frame = await preview();
	await frame.click('.markdown-body > p');
	await win.waitForTimeout(300);
}

/** Runs a UI step that occasionally doesn't take (a key or click arriving mid-transition), up to 3 times. */
async function retry(what, step, reset) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await step();
		} catch (e) {
			if (attempt === 3) throw new Error(`${what}: ${e.message}`);
			await win.keyboard.press('Escape');
			await win.waitForTimeout(500);
			await reset?.();
		}
	}
}

/** Presses a two-key chord such as Ctrl+K Ctrl+J in the preview, checking VS Code took the first key. */
async function chord(first, second) {
	await retry(
		`chord ${first} ${second}`,
		async () => {
			await win.keyboard.press(first);
			await win.locator('.statusbar', { hasText: 'Waiting for second key of chord' }).waitFor({ timeout: 3000 });
		},
		focusPreview
	);
	await win.keyboard.press(second);
}

/** Opens the preview's right-click menu and clicks an item (in a submenu if `submenu` is given). */
async function previewMenu(label, submenu) {
	const menu = win.locator('.monaco-menu');
	await retry(`right-click menu for ${label}`, async () => {
		const frame = await preview();
		await frame.click('.markdown-body > p', { button: 'right' });
		await menu.first().waitFor({ timeout: 5000 });
	});
	await win.waitForTimeout(300); // a click right as the menu opens is ignored
	const items = await menu.first().locator('.action-label').allTextContents();
	if (submenu) {
		await menu.locator('.action-label', { hasText: exactly(submenu) }).hover();
		await menu.locator('.action-label', { hasText: exactly(label) }).waitFor();
		await win.waitForTimeout(300);
		await shot('context-menu');
	}
	await menu.locator('.action-label', { hasText: exactly(label) }).click();
	await menu.first().waitFor({ state: 'hidden' });
	return items.map((t) => t.trim()).filter(Boolean);
}

async function clickToggle(id, modifiers = []) {
	const frame = await preview();
	await frame.hover(`#${id}`);
	await frame.click(`#${id} > .mdhf-toggle`, { modifiers });
}

async function shot(name) {
	if (!screenshots) return;
	fs.mkdirSync(screenshots, { recursive: true });
	await win.screenshot({ path: path.join(screenshots, `${name}.png`) });
}

/** Starts VS Code on the test workspace, with a profile that persists across restarts within this run. */
async function launch() {
	const exe = await vscodeExecutable();
	app = await electron.launch({
		executablePath: exe,
		args: [
			path.join(tmp, 'ws'),
			`--extensionDevelopmentPath=${repo}`,
			`--user-data-dir=${path.join(tmp, 'ud')}`, // short: the IPC socket path has a length limit
			`--extensions-dir=${path.join(tmp, 'ext')}`,
			'--disable-extensions',
			'--disable-workspace-trust',
			'--skip-welcome',
			'--skip-release-notes',
			'--disable-gpu',
			'--no-sandbox',
		],
	});
	win = await app.firstWindow();
	win.on('console', (m) => {
		if (m.type() === 'error' && /mdhf|preview\.js|markdownHeaderFolding/i.test(m.text() + (m.location()?.url || ''))) errors.push(m.text());
	});
	await win.waitForSelector('.monaco-workbench', { timeout: 60000 });
}

async function openSampleWithPreview() {
	await win.keyboard.press(`${MOD}+P`);
	await win.locator('.quick-input-widget input').fill('sample.md');
	await win.locator('.quick-input-list .monaco-list-row', { hasText: 'sample.md' }).first().waitFor();
	await win.keyboard.press('Enter');
	await win.locator('.monaco-editor .view-lines').first().waitFor();
	await runCommand('Markdown: Open Preview to the Side');
	await preview();
}

before(async () => {
	console.log(`# VS Code ${vscodeVersion(await vscodeExecutable())}`);
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdhf-'));
	fs.mkdirSync(path.join(tmp, 'ws'));
	fs.writeFileSync(path.join(tmp, 'ws', 'sample.md'), SAMPLE);
	fs.mkdirSync(path.join(tmp, 'ud', 'User'), { recursive: true });
	fs.writeFileSync(
		path.join(tmp, 'ud', 'User', 'settings.json'),
		JSON.stringify({
			'window.titleBarStyle': 'custom',
			'window.menuStyle': 'custom',
			'workbench.colorTheme': process.env.MDHF_THEME === 'light' ? 'Default Light Modern' : 'Default Dark Modern',
			'workbench.startupEditor': 'none',
			'workbench.tips.enabled': false,
			'workbench.secondarySideBar.defaultVisibility': 'hidden',
			'chat.disableAIFeatures': true,
			'chat.commandCenter.enabled': false,
			'security.workspace.trust.enabled': false,
			'telemetry.telemetryLevel': 'off',
			'update.mode': 'none',
			'extensions.autoUpdate': false,
			'git.enabled': false,
			'editor.minimap.enabled': false,
		})
	);
	await launch();
	await openSampleWithPreview();
}, { timeout: 180000 });

/** Closes VS Code, killing it if it hasn't exited after 15 seconds. */
async function quit() {
	if (!app) return;
	const proc = app.process();
	await Promise.race([app.close().catch(() => {}), new Promise((r) => setTimeout(r, 15000))]);
	if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
	app = undefined;
}

after(async () => {
	await quit();
	if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

// A step that hangs fails after this long instead of stalling the run
const it = (name, fn) => test(name, { timeout: 90000 }, fn);

describe(`in VS Code`, () => {
	it('VS Code renders the preview the way the extension expects', async () => {
		const frame = await preview();
		const headings = await frame.$$eval('.markdown-body > :is(h1,h2,h3,h4,h5,h6)', (els) =>
			els.map((el) => ({ id: el.id, codeLine: el.classList.contains('code-line'), line: el.dataset.line, toggle: !!el.querySelector(':scope > .mdhf-toggle') }))
		);
		assert.deepEqual(
			headings.map((h) => h.id),
			['project', 'install', 'from-source', 'requirements', 'windows', 'notes-for-windows', 'usage', 'options', 'empty-section', 'raw-html']
		);
		assert.ok(headings.every((h) => h.codeLine && h.line && h.toggle));
		const marker = await frame.$eval('.markdown-body > :last-child', (el) => el.outerHTML);
		assert.match(marker, /^<div class="code-line" data-line="\d+"><\/div>$/);
	});

	it('folds and unfolds a section from its chevron', async () => {
		await clickToggle('install');
		assert.deepEqual(await folded(), ['install']);
		const frame = await preview();
		const hidden = await frame.$$eval('.markdown-body > .mdhf-hidden', (els) => els.length);
		assert.equal(hidden, 10);
		await shot('folded');
		await clickToggle('install');
		assert.deepEqual(await folded(), []);
		await clickToggle('install', ['Shift']);
		assert.deepEqual(await folded(), ['install', 'from-source', 'requirements', 'windows', 'notes-for-windows']);
		await clickToggle('install', ['Shift']);
		assert.deepEqual(await folded(), []);
	});

	it('keeps folds while the document is edited', async () => {
		await clickToggle('usage');
		await clickToggle('from-source');
		// Type at the end of the document
		await win.locator('.monaco-editor .view-lines').first().click();
		await win.keyboard.press(`${MOD}+End`);
		await win.keyboard.type('\nAn added line.\n');
		const frame = await preview();
		await waitFor(() => frame.$('text=An added line.'), 'the preview to show the edit');
		assert.deepEqual(await folded(), ['from-source', 'usage']);
		const toggles = await frame.$$eval('.markdown-body > .mdhf-heading', (els) => els.map((el) => el.querySelectorAll(':scope > .mdhf-toggle').length));
		assert.ok(toggles.every((n) => n === 1));
	});

	it('Command Palette: Fold All from the Markdown editor folds its preview', async () => {
		await win.locator('.monaco-editor .view-lines').first().click();
		await runCommand('Markdown Header Folding: Fold All Headings');
		await waitForFolded(['project', 'install', 'from-source', 'requirements', 'windows', 'notes-for-windows', 'usage', 'options', 'raw-html'], 'Fold All');
	});

	it('Keybindings in the preview: Ctrl+K Ctrl+J unfolds all, Ctrl+K Ctrl+2 folds level 2', async () => {
		await focusPreview();
		await chord(`${MOD}+K`, `${MOD}+J`);
		await waitForFolded([], 'Unfold All from its keybinding');
		await focusPreview();
		await chord(`${MOD}+K`, `${MOD}+2`);
		await waitForFolded(['install', 'usage', 'raw-html'], 'Fold Level 2 from its keybinding');
	});

	it('Command Palette with the preview focused: Unfold All', async () => {
		await focusPreview();
		await runCommand('Markdown Header Folding: Unfold All Headings');
		await waitForFolded([], 'Unfold All from the Command Palette');
	});

	it('Right-click menu: Fold All, Unfold All and the Fold Level submenu', async () => {
		const items = await previewMenu('Fold All Headings');
		for (const label of ['Fold All Headings', 'Unfold All Headings', 'Fold Level']) {
			assert.ok(items.includes(label), `menu has "${label}" (has: ${items.join(' | ')})`);
		}
		await waitForFolded(['project', 'install', 'from-source', 'requirements', 'windows', 'notes-for-windows', 'usage', 'options', 'raw-html'], 'Fold All from the menu');
		await previewMenu('Unfold All Headings');
		await waitForFolded([], 'Unfold All from the menu');
		await previewMenu('Fold Level 3 (###)', 'Fold Level');
		await waitForFolded(['from-source', 'options'], 'Fold Level 3 from the submenu');
	});

	it('restores folds when the preview is closed and reopened', async () => {
		await focusPreview();
		await win.keyboard.press(`${MOD}+W`);
		await waitFor(async () => !(await win.locator('.tab', { hasText: /Preview\]? sample\.md/ }).count()), 'the preview to close');
		await win.locator('.monaco-editor .view-lines').first().click();
		await runCommand('Markdown: Open Preview to the Side');
		await waitForFolded(['from-source', 'options'], 'folds after reopening');
		await shot('reopened');
	});

	it('editor scroll sync brings a folded section’s heading into view', async () => {
		await clickToggle('usage');
		await win.locator('.monaco-editor .view-lines').first().click();
		const line = SAMPLE.split('\n').findIndex((l) => l.includes('A quote about usage')) + 1;
		await win.keyboard.press(`${MOD}+G`);
		await win.keyboard.type(String(line));
		await win.keyboard.press('Enter');
		await win.keyboard.press(`${MOD}+L`); // nudge selection so the editor reports its position
		const frame = await preview();
		await waitFor(async () => {
			const top = await frame.$eval('#usage', (el) => el.getBoundingClientRect().top);
			return top > -5 && top < 60;
		}, 'the folded Usage heading at the top of the preview');
	});

	it('Find in the preview (Ctrl+F) opens the folded sections around a match', async () => {
		await focusPreview();
		await chord(`${MOD}+K`, `${MOD}+J`);
		await waitForFolded([], 'Unfold All');
		await focusPreview();
		await clickToggle('windows');
		await clickToggle('install');
		const input = win.locator('.simple-find-part input, .simple-find-part textarea').first();
		await retry(
			'open Find in the preview',
			async () => {
				await win.keyboard.press(`${MOD}+F`);
				await input.waitFor({ timeout: 3000 });
			},
			focusPreview
		);
		await input.fill('Long paths');
		await win.keyboard.press('Enter');
		await waitForFolded([], 'the sections around the match to open');
		const frame = await preview();
		const match = await frame.$eval('#notes-for-windows + p', (el) => ({ text: el.textContent, height: el.getBoundingClientRect().height }));
		assert.equal(match.text, 'Long paths need enabling.');
		assert.ok(match.height > 0, 'the match is shown');
		await win.keyboard.press('Escape');
		await clickToggle('install');
	});

	it('restores folds after VS Code restarts', async () => {
		const before = await folded();
		assert.ok(before.length > 0);
		await quit();
		await launch();
		// VS Code reopens the editors it had open, the preview included
		await waitFor(async () => (await win.locator('.tab', { hasText: /Preview\]? sample\.md/ }).count()) > 0, 'the preview to be restored');
		await waitForFolded(before, 'folds after restarting');
	});

	it('works in the preview editor (Reopen Editor With → Markdown Preview), which keeps its own folds', async () => {
		await focusPreview();
		await win.keyboard.press(`${MOD}+W`);
		await waitFor(async () => !(await win.locator('.tab', { hasText: /Preview\]? sample\.md/ }).count()), 'the side preview to close');
		await win.locator('.monaco-editor .view-lines').first().click();
		await runCommand('View: Reopen Editor With...', /^Markdown Preview/);
		await waitFor(async () => (await win.locator('.tab.active', { hasText: 'sample.md' }).count()) > 0 && (await win.locator('.monaco-editor .view-lines').count()) === 0, 'the preview editor');
		// Folds made in the side preview aren't here: the preview editor has its own storage
		await waitForFolded([], 'the preview editor with no folds');
		await clickToggle('usage');
		assert.deepEqual(await folded(), ['usage']);
		await focusPreview();
		await chord(`${MOD}+K`, `${MOD}+0`);
		await waitForFolded(['project', 'install', 'from-source', 'requirements', 'windows', 'notes-for-windows', 'usage', 'options', 'raw-html'], 'Fold All in the preview editor');
	});

	it('logged no errors from the extension', () => {
		assert.deepEqual(errors, []);
	});
});
