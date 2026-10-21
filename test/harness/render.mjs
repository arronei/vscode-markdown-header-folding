// Renders Markdown the way VS Code's preview does, for the parts this extension depends on: every block is a
// direct child of `.markdown-body` with `class="code-line" data-line`, headings get slug ids, raw HTML blocks
// get an empty marker div before them, and the body ends with an empty marker div for the last line.
// (The real VS Code render is checked against these assumptions in the end-to-end test.)
import MarkdownIt from 'markdown-it';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { CommandRelay } = require('../../src/relay.js');

/** VS Code's slugifier, with a simpler punctuation class. */
function slugBuilder() {
	const seen = new Map();
	const slug = (text) =>
		text
			.trim()
			.toLowerCase()
			.replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
			.replace(/\s/g, '-');
	return (text) => {
		const base = slug(text);
		const entry = seen.get(base);
		if (!entry) {
			seen.set(base, { count: 0 });
			return base;
		}
		entry.count++;
		return slug(`${base}-${entry.count}`);
	};
}

function headingText(token) {
	return (token.children || [])
		.map((t) => (['text', 'emoji', 'code_inline'].includes(t.type) ? t.content : t.children ? headingText(t) : ''))
		.join('');
}

/**
 * @param {string} markdown
 * @param {{ relay?: InstanceType<typeof CommandRelay>, documentUri?: string }} [options]
 * @returns {string} the preview body: `<div class="markdown-body">…</div>`
 */
export function renderBody(markdown, options = {}) {
	const md = new MarkdownIt({ html: true, linkify: true });
	md.linkify.set({ fuzzyLink: false });
	if (options.relay) options.relay.extendMarkdownIt(md);

	const headingOpen = md.renderer.rules.heading_open;
	md.renderer.rules.heading_open = (tokens, idx, opts, env, self) => {
		tokens[idx].attrSet('id', env.slug(headingText(tokens[idx + 1])));
		return headingOpen ? headingOpen(tokens, idx, opts, env, self) : self.renderToken(tokens, idx, opts);
	};
	md.core.ruler.push('source_map_data_attribute', (state) => {
		for (const token of state.tokens) {
			if (token.map && token.type !== 'inline') {
				token.attrSet('data-line', String(token.map[0]));
				token.attrJoin('class', 'code-line');
				token.attrJoin('dir', 'auto');
			}
		}
	});
	const htmlBlock = md.renderer.rules.html_block;
	md.renderer.rules.html_block = (tokens, idx, opts, env, self) =>
		`<div ${self.renderAttrs(tokens[idx])} ></div>\n` + htmlBlock(tokens, idx, opts, env, self);

	const env = { slug: slugBuilder(), currentDocument: options.documentUri };
	const lineCount = markdown.split(/\r\n|\r|\n/).length;
	return `<div class="markdown-body" dir="auto">${md.render(markdown, env)}<div class="code-line" data-line="${lineCount}"></div></div>`;
}

export { CommandRelay };
