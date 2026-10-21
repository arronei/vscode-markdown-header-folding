// @ts-check
'use strict';

// The extension host can't message the Markdown preview's webview directly. Commands reach it through the
// render instead: a command is queued here, the previews are refreshed, and while it's recent every render
// carries it as a hidden `.mdhf-signal` element that media/preview.js reads and runs once.

/** How long a command stays in renders. Covers the preview's refresh delay and slow renders. */
const LIFETIME_MS = 3000;

/**
 * @typedef {{ source?: string, lastFocused?: true }} Target
 *   source: the document URI whose previews run it; lastFocused: the preview that last had focus.
 * @typedef {{ action: 'foldAll' | 'unfoldAll' | 'foldLevel', level?: number, target: Target }} Command
 */

class CommandRelay {
	/** @param {() => number} [now] */
	constructor(now = Date.now) {
		this.now = now;
		/** Distinguishes this extension host's sequence numbers from an earlier one's. */
		this.epoch = Math.random().toString(36).slice(2, 10);
		this.seq = 0;
		/** @type {(Command & { epoch: string, seq: number, at: number })[]} */
		this.pending = [];
	}

	/** @param {Command} command */
	push(command) {
		this.prune();
		this.pending.push({ ...command, epoch: this.epoch, seq: ++this.seq, at: this.now() });
	}

	prune() {
		const cutoff = this.now() - LIFETIME_MS;
		this.pending = this.pending.filter((c) => c.at >= cutoff);
	}

	/**
	 * The signal element for a render of `documentUri`, or '' when no command applies.
	 * @param {string | undefined} documentUri
	 */
	signalFor(documentUri) {
		this.prune();
		const commands = this.pending
			.filter((c) => !c.target.source || c.target.source === documentUri)
			.map(({ at, ...c }) => c);
		if (!commands.length) return '';
		return `<div class="mdhf-signal" hidden data-mdhf-commands="${escapeAttribute(JSON.stringify(commands))}"></div>`;
	}

	/**
	 * markdown-it plugin: appends the signal to each render of a document.
	 * @param {any} md
	 */
	extendMarkdownIt(md) {
		const relay = this;
		const render = md.renderer.render;
		md.renderer.render = function (/** @type {any} */ tokens, /** @type {any} */ options, /** @type {any} */ env) {
			const html = render.call(this, tokens, options, env);
			const documentUri = env && env.currentDocument ? String(env.currentDocument) : undefined;
			return html + relay.signalFor(documentUri);
		};
		return md;
	}
}

/** @param {string} value */
function escapeAttribute(value) {
	return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

module.exports = { CommandRelay, LIFETIME_MS };
