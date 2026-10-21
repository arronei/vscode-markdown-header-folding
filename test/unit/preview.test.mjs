// media/preview.js and preview.css running with VS Code's real preview script (from a VS Code build: see
// test/harness/vscode.mjs) in Chromium. Set CHROMIUM_EXECUTABLE to use a specific Chromium.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { blocks, clickToggle, ORIGIN, servePreviews, updateContent } from '../harness/preview.mjs';
import { CommandRelay } from '../harness/render.mjs';
import { markdownPreviewMedia, vscodeExecutable, vscodeVersion } from '../harness/vscode.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.join(here, '../fixtures/sample.md'), 'utf8');
const DOC_A = 'file:///work/sample.md';
const DOC_B = 'file:///work/other.md';
const OTHER = '# Other\n\nOther text.\n\n## Part one\n\nPart one text.\n\n## Part two\n\nPart two text.\n';

let browser;
let media;
let context;
let pages;
let page;
let errors;

/** Ids of the headings that are folded, and of the blocks that are hidden. */
async function foldState() {
	const b = await blocks(page);
	return {
		folded: b.filter((x) => x.folded).map((x) => x.id),
		hidden: b.filter((x) => x.hidden).map((x) => x.id || x.text),
	};
}

/** Opens a preview page. Headless pages all report focus; `unfocused` makes it report none, like a preview
 * VS Code isn't focusing. */
async function open(pathname, options, { unfocused = false } = {}) {
	pages.set(pathname, options);
	const p = await context.newPage();
	if (unfocused) await p.addInitScript(() => (Document.prototype.hasFocus = () => false));
	p.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
	p.on('pageerror', (e) => errors.push(String(e)));
	await p.goto(ORIGIN + pathname);
	await p.waitForSelector('.markdown-body .mdhf-toggle');
	return p;
}

before(async () => {
	const exe = await vscodeExecutable();
	media = markdownPreviewMedia(exe);
	console.log(`# VS Code ${vscodeVersion(exe)} preview script: ${media}`);
	browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
});

after(async () => {
	await browser?.close();
});

beforeEach(async () => {
	await context?.close();
	context = await browser.newContext({ viewport: { width: 900, height: 700 } });
	pages = await servePreviews(context, media);
	errors = [];
	page = await open('/a.html', { markdown: SAMPLE, source: DOC_A });
});

describe('fold controls', () => {
	it('adds one to every heading with content, and none to an empty section', async () => {
		const b = await blocks(page);
		const headings = b.filter((x) => /^h[1-6]$/.test(x.tag));
		assert.deepEqual(
			headings.map((h) => [h.id, h.toggleShown]),
			[
				['project', true],
				['install', true],
				['from-source', true],
				['requirements', true],
				['windows', true],
				['notes-for-windows', true],
				['usage', true],
				['options', true],
				['empty-section', false],
				['raw-html', true],
			]
		);
		assert.ok(headings.every((h) => h.toggles === 1 && h.expanded === 'true'));
		assert.deepEqual(errors, []);
	});

	it('shows on hover and stays visible on folded headings', async () => {
		const opacity = (id) => page.$eval(`#${id} > .mdhf-toggle`, (el) => getComputedStyle(el).opacity);
		await page.mouse.move(890, 690);
		await page.waitForTimeout(150);
		assert.equal(await opacity('usage'), '0');
		await page.hover('#usage');
		await page.waitForTimeout(150);
		assert.equal(await opacity('usage'), '1');
		await clickToggle(page, 'usage');
		await page.mouse.move(890, 690);
		await page.waitForTimeout(150);
		assert.equal(await opacity('usage'), '1');
		assert.equal(await opacity('install'), '0');
	});

	it('sits in the left gutter, clear of the current-line bar', async () => {
		const box = await page.$eval('#install > .mdhf-toggle', (el) => {
			const r = el.getBoundingClientRect();
			const h = el.parentElement.getBoundingClientRect();
			return { right: r.right, headingLeft: h.left, top: r.top, bottom: r.bottom, headingTop: h.top, firstLine: h.top + parseFloat(getComputedStyle(el.parentElement).lineHeight) };
		});
		assert.ok(box.right <= box.headingLeft - 12, `toggle right edge ${box.right} vs heading ${box.headingLeft}`);
		assert.ok(box.top >= box.headingTop - 1 && box.bottom <= box.firstLine + 1, 'centered on the first line');
	});
});

describe('folding', () => {
	it('hides a section up to the next heading of the same or a higher level', async () => {
		await clickToggle(page, 'install');
		const s = await foldState();
		assert.deepEqual(s.folded, ['install']);
		assert.deepEqual(s.hidden, [
			'Install it with npm.',
			'npm install markdown-header-folding',
			'from-source',
			'Clone the repository.',
			'requirements',
			'Node.js and git.',
			'windows',
			'Use PowerShell.',
			'notes-for-windows',
			'Long paths need enabling.',
		]);
		const b = await blocks(page);
		assert.ok(b.filter((x) => x.hidden).every((x) => !x.visible && x.height === 0));
		assert.ok(b.find((x) => x.id === 'usage').visible);
		assert.equal(b.find((x) => x.id === 'install').expanded, 'false');
		assert.equal(await page.locator('#install > .mdhf-ellipsis').count(), 1);
	});

	it('unfolds from the chevron or the ⋯', async () => {
		await clickToggle(page, 'install');
		await clickToggle(page, 'install');
		assert.deepEqual(await foldState(), { folded: [], hidden: [] });
		await clickToggle(page, 'install');
		await page.click('#install > .mdhf-ellipsis');
		assert.deepEqual(await foldState(), { folded: [], hidden: [] });
		assert.equal(await page.locator('#install > .mdhf-ellipsis').count(), 0);
	});

	it('folds at every level, h1 to h6', async () => {
		for (const id of ['notes-for-windows', 'windows', 'requirements', 'from-source', 'install', 'project']) {
			await page.locator(`#${id}`).scrollIntoViewIfNeeded();
			await clickToggle(page, id);
		}
		const s = await foldState();
		assert.deepEqual(s.folded.sort(), ['from-source', 'install', 'notes-for-windows', 'project', 'requirements', 'windows']);
		const b = await blocks(page);
		const visible = b.filter((x) => x.visible).map((x) => x.id || x.tag);
		assert.deepEqual(visible, ['p', 'project']);
	});

	it('keeps inner folds when an outer section opens again', async () => {
		await clickToggle(page, 'from-source');
		await clickToggle(page, 'install');
		await clickToggle(page, 'install');
		const s = await foldState();
		assert.deepEqual(s.folded, ['from-source']);
		const b = await blocks(page);
		assert.ok(b.find((x) => x.id === 'from-source').visible);
		assert.ok(!b.find((x) => x.text === 'Clone the repository.').visible);
		assert.ok(b.find((x) => x.text === 'Install it with npm.').visible);
	});

	it('Shift+click folds and unfolds a section and every section inside it', async () => {
		await clickToggle(page, 'install', ['Shift']);
		assert.deepEqual((await foldState()).folded, ['install', 'from-source', 'requirements', 'windows', 'notes-for-windows']);
		await clickToggle(page, 'install', ['Shift']);
		assert.deepEqual(await foldState(), { folded: [], hidden: [] });
	});

	it('works from the keyboard', async () => {
		await page.focus('#usage > .mdhf-toggle');
		await page.keyboard.press('Enter');
		assert.deepEqual((await foldState()).folded, ['usage']);
		assert.equal(await page.evaluate(() => document.activeElement.parentElement.id), 'usage');
		await page.keyboard.press('Space');
		assert.deepEqual((await foldState()).folded, []);
		// Controls inside a folded section aren't in the tab order
		await clickToggle(page, 'install');
		await page.focus('#install > .mdhf-toggle');
		await page.keyboard.press('Tab');
		assert.equal(await page.evaluate(() => document.activeElement.parentElement.id), 'usage');
	});

	it("doesn't open the editor when a fold control is double-clicked", async () => {
		await page.hover('#usage');
		await page.dblclick('#usage > .mdhf-toggle');
		await page.dblclick('text=Install it with npm.');
		const clicks = await page.evaluate(() => window.__posted.filter((m) => m.type === 'didClick'));
		assert.equal(clicks.length, 1, 'only the paragraph double-click opens the editor');
	});

	// How VS Code's Find widget searches a webview (webview/browser/pre/index.html)
	const vscodeFind = (value, previous = false) =>
		page.evaluate(({ value, previous }) => {
			const found = window.find(value, false, previous, true, false, false, false);
			const range = getSelection().rangeCount ? getSelection().getRangeAt(0) : null;
			const rect = range?.getBoundingClientRect();
			return { found, text: String(getSelection()), inView: !!rect && rect.top >= 0 && rect.bottom <= innerHeight && rect.height > 0 };
		}, { value, previous });

	it('Find searches folded sections and opens the ones around a match, like the editor', async () => {
		await clickToggle(page, 'windows');
		await clickToggle(page, 'install');
		await clickToggle(page, 'usage');
		const result = await vscodeFind('Long paths');
		assert.deepEqual(result, { found: true, text: 'Long paths', inView: true });
		assert.deepEqual((await foldState()).folded, ['usage'], 'only the sections around the match open');
		assert.equal(await page.$eval('#install', (el) => el.querySelector('.mdhf-toggle').getAttribute('aria-expanded')), 'true');
	});

	it('Find moves through matches in and out of folded sections in document order', async () => {
		await clickToggle(page, 'options');
		await clickToggle(page, 'install');
		const first = await vscodeFind('the');
		assert.ok(first.found && first.inView);
		const texts = [];
		for (let i = 0; i < 6; i++) {
			const r = await vscodeFind('the');
			texts.push(r.found && r.inView);
		}
		assert.ok(texts.every(Boolean), 'every match is shown');
		assert.deepEqual((await foldState()).folded, [], 'every folded section with a match opened');
	});

	it('Find shows a match below folded sections in view', async () => {
		await page.setViewportSize({ width: 900, height: 300 });
		await clickToggle(page, 'install');
		const r = await vscodeFind('raw HTML block');
		assert.deepEqual(r, { found: true, text: 'raw HTML block', inView: true });
		assert.deepEqual((await foldState()).folded, ['install'], 'a match outside folded sections opens nothing');
	});

	it('folded content is hidden="until-found", and a find-in-page match in it opens its sections', async () => {
		// Desktop VS Code's Find uses the browser's find-in-page, which fires `beforematch` on the
		// until-found element before showing a match there (checked for real in the end-to-end test).
		await clickToggle(page, 'windows');
		await clickToggle(page, 'install');
		const hidden = await page.$$eval('.markdown-body > .mdhf-hidden', (els) => els.map((el) => el.getAttribute('hidden')));
		assert.ok(hidden.length && hidden.every((h) => h === 'until-found'));
		await page.$eval('#notes-for-windows + p', (el) => el.dispatchEvent(new Event('beforematch', { bubbles: true })));
		assert.deepEqual((await foldState()).folded, []);
		assert.equal(await page.locator('.markdown-body > [hidden]').count(), 0);
	});

	it('Find reports no match for text that is not there, without changing folds', async () => {
		await clickToggle(page, 'install');
		const r = await vscodeFind('no such text anywhere');
		assert.equal(r.found, false);
		assert.deepEqual((await foldState()).folded, ['install']);
	});
});

describe('keeping folds', () => {
	it('keeps them, without duplicate controls, as the document is edited', async () => {
		await clickToggle(page, 'usage');
		await clickToggle(page, 'from-source');
		await updateContent(page, { markdown: SAMPLE.replace('An introduction', 'A new introduction'), source: DOC_A });
		assert.deepEqual((await foldState()).folded, ['from-source', 'usage']);
		await updateContent(page, { markdown: SAMPLE.replace('All the options.', 'All the options, edited.'), source: DOC_A });
		const b = await blocks(page);
		assert.deepEqual(b.filter((x) => x.folded).map((x) => x.id), ['from-source', 'usage']);
		assert.ok(b.every((x) => x.toggles <= 1));
		assert.deepEqual(errors, []);
	});

	it('keeps a fold while its heading is renamed', async () => {
		await clickToggle(page, 'usage');
		await updateContent(page, { markdown: SAMPLE.replace('## Usage', '## Usage guide'), source: DOC_A });
		assert.deepEqual((await foldState()).folded, ['usage-guide']);
		await updateContent(page, { markdown: SAMPLE.replace('## Usage', '## Using it'), source: DOC_A });
		assert.deepEqual((await foldState()).folded, ['using-it']);
	});

	it('gives each document its own folds when the preview switches documents', async () => {
		await clickToggle(page, 'usage');
		await updateContent(page, { markdown: OTHER, source: DOC_B });
		assert.deepEqual((await foldState()).folded, []);
		await clickToggle(page, 'part-one');
		await updateContent(page, { markdown: SAMPLE, source: DOC_A });
		assert.deepEqual((await foldState()).folded, ['usage']);
		await updateContent(page, { markdown: OTHER, source: DOC_B });
		assert.deepEqual((await foldState()).folded, ['part-one']);
		const context = await page.$eval('body', (b) => JSON.parse(b.dataset.vscodeContext));
		assert.equal(context.mdhfSource, DOC_B);
	});

	for (const order of ['extension-first', 'vscode-first']) {
		it(`works whichever preview script loads first (${order})`, async () => {
			await page.close();
			page = await open(`/${order}.html`, { markdown: SAMPLE, source: DOC_A, order });
			assert.equal(await page.evaluate(() => document.currentScript), null);
			await clickToggle(page, 'usage');
			await updateContent(page, { markdown: SAMPLE.replace('All the options.', 'Edited.'), source: DOC_A });
			assert.deepEqual((await foldState()).folded, ['usage']);
			await updateContent(page, { markdown: OTHER, source: DOC_B });
			await clickToggle(page, 'part-two');
			await updateContent(page, { markdown: SAMPLE, source: DOC_A });
			assert.deepEqual((await foldState()).folded, ['usage']);
			await updateContent(page, { markdown: OTHER, source: DOC_B });
			assert.deepEqual((await foldState()).folded, ['part-two']);
		});
	}

	it('restores them when the preview is reopened', async () => {
		await clickToggle(page, 'usage');
		await clickToggle(page, 'requirements');
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A });
		assert.deepEqual((await foldState()).folded, ['requirements', 'usage']);
		await clickToggle(page, 'usage');
		await clickToggle(page, 'requirements');
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A });
		assert.deepEqual((await foldState()).folded, []);
		assert.equal(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('folds:')).length), 0);
	});

	it('updates another preview of the same document', async () => {
		const second = await open('/a2.html', { markdown: SAMPLE, source: DOC_A });
		await clickToggle(page, 'usage');
		await second.waitForFunction(() => document.querySelector('#usage').classList.contains('mdhf-folded'));
		await second.close();
	});
});

describe('commands from the extension host', () => {
	/** A relay with commands already queued, as when the preview reloads after `markdown.preview.refresh`. */
	function relayWith(...commands) {
		const relay = new CommandRelay();
		for (const c of commands) relay.push(c);
		return relay;
	}

	it('Fold All, Fold Level and Unfold All run when the preview reloads', async () => {
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A, relay: relayWith({ action: 'foldAll', target: { source: DOC_A } }) });
		assert.deepEqual((await foldState()).folded, ['project', 'install', 'from-source', 'requirements', 'windows', 'notes-for-windows', 'usage', 'options', 'raw-html']);
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A, relay: relayWith({ action: 'unfoldAll', target: { source: DOC_A } }) });
		assert.deepEqual((await foldState()).folded, []);
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A, relay: relayWith({ action: 'foldLevel', level: 2, target: { source: DOC_A } }) });
		assert.deepEqual((await foldState()).folded, ['install', 'usage', 'raw-html']);
	});

	it('runs each command once, even though later renders still carry it', async () => {
		const relay = relayWith({ action: 'foldLevel', level: 3, target: { source: DOC_A } });
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A, relay });
		assert.deepEqual((await foldState()).folded, ['from-source', 'options']);
		await clickToggle(page, 'options');
		await updateContent(page, { markdown: SAMPLE + '\nMore.\n', source: DOC_A, relay });
		assert.deepEqual((await foldState()).folded, ['from-source']);
		// a new command in a later render runs
		relay.push({ action: 'unfoldAll', target: { source: DOC_A } });
		await updateContent(page, { markdown: SAMPLE, source: DOC_A, relay });
		assert.deepEqual((await foldState()).folded, []);
	});

	it("doesn't run a command again when the preview reloads while renders still carry it", async () => {
		// e.g. Fold All, then unfolding a section by hand, then another command within a few seconds
		const relay = relayWith({ action: 'foldAll', target: { source: DOC_A } });
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A, relay });
		await clickToggle(page, 'project');
		relay.push({ action: 'foldLevel', level: 6, target: { source: DOC_A } });
		pages.set('/a.html', { markdown: SAMPLE, source: DOC_A, relay });
		await page.reload();
		await page.waitForSelector('.mdhf-toggle');
		const s = await foldState();
		assert.ok(!s.folded.includes('project'), 'the earlier Fold All did not run again');
		assert.ok(s.folded.includes('notes-for-windows'), 'the new command ran');
	});

	it('only runs in previews it targets', async () => {
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A, relay: relayWith({ action: 'foldAll', target: { source: DOC_B } }) });
		assert.deepEqual((await foldState()).folded, []);

		// "last focused" goes to the preview whose document was focused last
		await page.evaluate((doc) => localStorage.setItem('markdownHeaderFolding.lastFocused', doc), DOC_B);
		await page.close();
		const lastFocused = relayWith({ action: 'foldAll', target: { lastFocused: true } });
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A, relay: lastFocused }, { unfocused: true });
		assert.deepEqual((await foldState()).folded, []);
		await page.evaluate((doc) => localStorage.setItem('markdownHeaderFolding.lastFocused', doc), DOC_A);
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A, relay: relayWith({ action: 'foldLevel', level: 1, target: { lastFocused: true } }) }, { unfocused: true });
		assert.deepEqual((await foldState()).folded, ['project']);
	});

	it('a preview that has focus when it loads counts as last focused', async () => {
		await page.evaluate((doc) => localStorage.setItem('markdownHeaderFolding.lastFocused', doc), DOC_B);
		await page.close();
		page = await open('/a.html', { markdown: SAMPLE, source: DOC_A, relay: relayWith({ action: 'foldLevel', level: 1, target: { lastFocused: true } }) });
		assert.deepEqual((await foldState()).folded, ['project']);
	});

	it('records the focused preview for "last focused" commands', async () => {
		const second = await open('/b.html', { markdown: OTHER, source: DOC_B });
		await second.click('text=Other text.');
		assert.equal(await page.evaluate(() => localStorage.getItem('markdownHeaderFolding.lastFocused')), DOC_B);
		await page.click('text=Install it with npm.');
		assert.equal(await page.evaluate(() => localStorage.getItem('markdownHeaderFolding.lastFocused')), DOC_A);
		await second.close();
	});
});

describe('scroll sync with the editor', () => {
	const lineOf = (text) => SAMPLE.split('\n').findIndex((l) => l.includes(text));

	async function revealLine(line) {
		await page.evaluate(({ line, source }) => window.postMessage({ type: 'updateView', line, source }, '*'), { line, source: DOC_A });
		await page.waitForTimeout(300);
	}
	const topOf = (sel) => page.$eval(sel, (el) => el.getBoundingClientRect().top);

	it('scrolls a line inside a folded section to that section’s heading', async () => {
		await clickToggle(page, 'install');
		await revealLine(lineOf('Use PowerShell.'));
		const top = await topOf('#install');
		assert.ok(top > -5 && top < 40, `folded heading at the top of the preview (top=${top})`);
		await revealLine(lineOf('- First item'));
		const usage = await topOf('ul');
		assert.ok(Math.abs(usage) < 5, `the list is at the top (top=${usage})`);
	});

	it('reports increasing editor lines as the preview scrolls past a folded section', async () => {
		await clickToggle(page, 'from-source');
		await page.setViewportSize({ width: 900, height: 300 });
		const lines = [];
		for (let y = 0; y <= 600; y += 40) {
			await page.evaluate((y) => window.scrollTo(0, y), y);
			await page.waitForTimeout(120);
			const posted = await page.evaluate(() => window.__posted.filter((m) => m.type === 'revealLine').map((m) => m.line));
			if (posted.length) lines.push(posted.at(-1));
		}
		assert.ok(lines.length > 5, 'the preview reported its position');
		assert.ok(lines.every((l, i) => Number.isFinite(l) && (i === 0 || l >= lines[i - 1])), `monotonic: ${lines.join(', ')}`);
	});
});

describe('robustness', () => {
	it('handles a document with no headings, and one that gains headings later', async () => {
		await updateContent(page, { markdown: 'Just text.\n', source: DOC_A });
		assert.equal(await page.locator('.mdhf-toggle').count(), 0);
		await updateContent(page, { markdown: SAMPLE, source: DOC_A });
		assert.equal(await page.locator('.mdhf-toggle').count(), 10);
	});

	it('leaves headings inside other blocks alone', async () => {
		await updateContent(page, { markdown: '# Top\n\n> ## Quoted heading\n>\n> Quoted text.\n\nAfter.\n', source: DOC_A });
		assert.equal(await page.locator('blockquote .mdhf-toggle').count(), 0);
		await clickToggle(page, 'top');
		assert.deepEqual((await foldState()).hidden.length, 3);
	});

	it('never hides content the author marked hidden, nor style elements', async () => {
		await updateContent(page, { markdown: '# Top\n\n<style>.x{color:red}</style>\n\n<div hidden>secret</div>\n\nText.\n', source: DOC_A });
		await clickToggle(page, 'top');
		const styled = await page.$$eval('.markdown-body > style, .markdown-body > [hidden]:not([data-mdhf-hidden])', (els) => els.map((e) => e.className));
		assert.deepEqual(styled, ['', '']);
		assert.equal(await page.$eval('.markdown-body > style', (el) => getComputedStyle(el).display), 'none');
		await clickToggle(page, 'top');
		assert.equal(await page.$eval('.markdown-body > div[hidden]', (el) => el.getAttribute('hidden')), '');
	});

	it('restores unfolded content exactly as rendered', async () => {
		const before = await page.$eval('.markdown-body', (el) => el.innerHTML.replace(/<button[^>]*><\/button>/g, ''));
		await clickToggle(page, 'install', ['Shift']);
		await clickToggle(page, 'install', ['Shift']);
		const after = await page.$eval('.markdown-body', (el) => el.innerHTML.replace(/<button[^>]*><\/button>/g, ''));
		assert.equal(after, before);
	});

	it('logs no errors or security policy violations', async () => {
		await clickToggle(page, 'install');
		await updateContent(page, { markdown: SAMPLE, source: DOC_A });
		await page.reload();
		await page.waitForSelector('.mdhf-toggle');
		assert.deepEqual(errors, []);
	});
});
