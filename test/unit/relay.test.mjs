import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import MarkdownIt from 'markdown-it';

const require = createRequire(import.meta.url);
const { CommandRelay, LIFETIME_MS } = require('../../src/relay.js');

const DOC = 'file:///work/a.md';

function parseSignal(html) {
	const match = /<div class="mdhf-signal" hidden data-mdhf-commands="([^"]*)"><\/div>$/.exec(html);
	if (!match) return null;
	const json = match[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
	return JSON.parse(json);
}

describe('CommandRelay', () => {
	it('adds nothing to renders when no command is pending', () => {
		const md = new CommandRelay().extendMarkdownIt(new MarkdownIt());
		assert.equal(md.render('# Hi\n'), '<h1>Hi</h1>\n');
	});

	it('appends pending commands for the targeted document only', () => {
		const relay = new CommandRelay();
		const md = relay.extendMarkdownIt(new MarkdownIt());
		relay.push({ action: 'foldLevel', level: 2, target: { source: DOC } });
		relay.push({ action: 'foldAll', target: { lastFocused: true } });

		const forDoc = parseSignal(md.render('# Hi\n', { currentDocument: DOC }));
		assert.deepEqual(
			forDoc.map((c) => [c.action, c.level, c.target, c.seq]),
			[
				['foldLevel', 2, { source: DOC }, 1],
				['foldAll', undefined, { lastFocused: true }, 2],
			]
		);
		assert.ok(forDoc.every((c) => c.epoch === relay.epoch && !('at' in c)));

		const forOther = parseSignal(md.render('# Hi\n', { currentDocument: 'file:///work/b.md' }));
		assert.deepEqual(forOther.map((c) => c.action), ['foldAll']);
	});

	it('drops commands after their lifetime', () => {
		let now = 1000;
		const relay = new CommandRelay(() => now);
		relay.push({ action: 'unfoldAll', target: { source: DOC } });
		now += LIFETIME_MS;
		assert.notEqual(relay.signalFor(DOC), '');
		now += 1;
		assert.equal(relay.signalFor(DOC), '');
		assert.equal(relay.pending.length, 0);
	});

	it('escapes document URIs in the attribute', () => {
		const relay = new CommandRelay();
		const tricky = 'file:///work/a"b<c>&d.md';
		relay.push({ action: 'foldAll', target: { source: tricky } });
		const html = relay.signalFor(tricky);
		assert.doesNotMatch(html.slice(html.indexOf('data-mdhf-commands=') + 20, -8), /["<>]/);
		assert.equal(parseSignal(html)[0].target.source, tricky);
	});
});
