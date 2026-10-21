// Markdown Header Folding: runs inside VS Code's Markdown preview (a webview).
//
// The preview renders each block of the document as a direct child of `.markdown-body`, so a heading's
// section is every following sibling up to the next heading of the same or a higher level. Folding hides
// those siblings; the markup itself is never restructured. On every edit the preview morphs its DOM to the
// new render, which strips what this script added, then fires `vscode.markdown.updateContent`; the script
// re-applies its state from that event, before the browser paints.
//
// Fold state is kept per document (keyed by heading id) and saved in localStorage, which VS Code keeps for
// Markdown previews across reloads and restarts. Fold All, Unfold All and Fold Level come from the extension
// host as a hidden `.mdhf-signal` element in the rendered content (see src/relay.js).
// docs/development.md ("How it works") has the details.
(() => {
	'use strict';

	const STORE_PREFIX = 'markdownHeaderFolding.folds:';
	const LAST_FOCUSED_KEY = 'markdownHeaderFolding.lastFocused';
	const EXECUTED_KEY = 'markdownHeaderFolding.executed';
	const MAX_STORED_DOCUMENTS = 500;
	const HEADING_TAG = /^H([1-6])$/;
	// Never hidden or counted as section content.
	const NON_CONTENT_TAGS = new Set(['BASE', 'LINK', 'META', 'NOSCRIPT', 'SCRIPT', 'STYLE', 'TEMPLATE']);
	// hidden="until-found": the browser doesn't render the content, but its find-in-page (which desktop VS Code
	// uses for Find in a webview) still searches it and fires `beforematch` before showing a match.
	const UNTIL_FOUND = 'onbeforematch' in HTMLElement.prototype;

	/** @type {Map<string, Set<string>>} */
	const foldsBySource = new Map();

	let source = readSettings().source || '';
	/** Heading keys and levels from the last sync, to carry folds across a heading rename. */
	let previous = { source: '', headings: /** @type {{key: string, level: number}[]} */ ([]) };
	/** Folded top-level sections from the last render, for re-measuring on resize. */
	let renderedSections = /** @type {{heading: HTMLElement, hidden: HTMLElement[]}[]} */ ([]);

	// ---- settings and storage ----

	function readSettings() {
		try {
			const data = document.getElementById('vscode-markdown-preview-data');
			return JSON.parse(data?.getAttribute('data-settings') || '{}');
		} catch {
			return {};
		}
	}

	function storage() {
		try {
			return window.localStorage;
		} catch {
			return null;
		}
	}

	/** @param {string} src */
	function foldsFor(src) {
		let folds = foldsBySource.get(src);
		if (!folds) {
			folds = new Set();
			try {
				const saved = JSON.parse(storage()?.getItem(STORE_PREFIX + src) || 'null');
				if (saved && Array.isArray(saved.folded)) {
					for (const key of saved.folded) {
						if (typeof key === 'string') folds.add(key);
					}
				}
			} catch {
				// unreadable entry: start unfolded
			}
			foldsBySource.set(src, folds);
		}
		return folds;
	}

	/** @param {string} src @param {Set<string>} folds */
	function saveFolds(src, folds) {
		const store = storage();
		if (!store) return;
		try {
			if (folds.size) {
				store.setItem(STORE_PREFIX + src, JSON.stringify({ folded: [...folds], time: Date.now() }));
				pruneStore(store);
			} else {
				store.removeItem(STORE_PREFIX + src);
			}
		} catch {
			// storage full or blocked: folds still work for this session
		}
	}

	/** Keeps the saved state of the most recently folded documents only. @param {Storage} store */
	function pruneStore(store) {
		const keys = [];
		for (let i = 0; i < store.length; i++) {
			const key = store.key(i);
			if (key && key.startsWith(STORE_PREFIX)) keys.push(key);
		}
		if (keys.length <= MAX_STORED_DOCUMENTS) return;
		const timeOf = (/** @type {string} */ key) => {
			try {
				return JSON.parse(store.getItem(key) || '{}').time || 0;
			} catch {
				return 0;
			}
		};
		keys.sort((a, b) => timeOf(a) - timeOf(b));
		for (const key of keys.slice(0, keys.length - MAX_STORED_DOCUMENTS)) store.removeItem(key);
	}

	function recordFocus() {
		try {
			storage()?.setItem(LAST_FOCUSED_KEY, source);
		} catch {
			// ignore
		}
	}

	// ---- reading the document ----

	/**
	 * @typedef {{ el: HTMLElement, level: number, key: string, hasContent: boolean }} Block
	 * level is 1-6 for a heading and 0 for anything else; key and hasContent are only set for headings.
	 */

	/** @param {Element} el */
	function isOurs(el) {
		return el.classList.contains('mdhf-signal');
	}

	/** Elements this script never hides: our signal, non-rendered tags, and content the author hid. @param {Element} el */
	function isPassive(el) {
		return (
			isOurs(el) ||
			NON_CONTENT_TAGS.has(el.tagName) ||
			(el.hasAttribute('hidden') && !el.hasAttribute('data-mdhf-hidden'))
		);
	}

	/** VS Code puts empty `<div class="code-line">` markers before raw HTML and at the end; they aren't content. @param {Element} el */
	function isContent(el) {
		return !(el.tagName === 'DIV' && !el.firstChild);
	}

	/** @param {HTMLElement} heading */
	function headingText(heading) {
		let text = '';
		for (const node of heading.childNodes) {
			if (node instanceof Element && (node.classList.contains('mdhf-toggle') || node.classList.contains('mdhf-ellipsis'))) continue;
			text += node.textContent || '';
		}
		return text.trim().replace(/\s+/g, ' ');
	}

	/** @param {Element} root @returns {Block[]} */
	function scan(root) {
		/** @type {Block[]} */
		const blocks = [];
		const fallbackCounts = new Map();
		for (const el of root.children) {
			if (!(el instanceof HTMLElement) || isPassive(el)) continue;
			const match = HEADING_TAG.exec(el.tagName);
			const level = match ? Number(match[1]) : 0;
			let key = '';
			if (level) {
				if (el.id) {
					key = '#' + el.id;
				} else {
					const base = `h${level}:${headingText(el)}`;
					const n = (fallbackCounts.get(base) || 0) + 1;
					fallbackCounts.set(base, n);
					key = n > 1 ? `${base}:${n}` : base;
				}
			}
			blocks.push({ el, level, key, hasContent: false });
		}
		for (let i = 0; i < blocks.length; i++) {
			const block = blocks[i];
			if (!block.level) continue;
			for (let j = i + 1; j < blocks.length; j++) {
				const next = blocks[j];
				if (next.level) {
					block.hasContent = next.level > block.level;
					break;
				}
				if (isContent(next.el)) {
					block.hasContent = true;
					break;
				}
			}
		}
		return blocks;
	}

	/**
	 * When the same headings are present at the same positions but one folded heading's key changed (it was
	 * renamed, or is being typed), move its fold to the new key.
	 * @param {Block[]} blocks @param {Set<string>} folds
	 */
	function carryRenamedFolds(blocks, folds) {
		const now = blocks.filter((b) => b.level).map((b) => ({ key: b.key, level: b.level }));
		const before = previous.source === source ? previous.headings : null;
		previous = { source, headings: now };
		if (!before || before.length !== now.length || !folds.size) return false;
		const present = new Set(now.map((h) => h.key));
		let changed = false;
		for (let i = 0; i < now.length; i++) {
			const was = before[i];
			const is = now[i];
			if (was.key !== is.key && was.level === is.level && folds.has(was.key) && !present.has(was.key)) {
				folds.delete(was.key);
				folds.add(is.key);
				changed = true;
			}
		}
		return changed;
	}

	// ---- commands from the extension host ----

	/** @param {any} target */
	function isTarget(target) {
		if (!target || typeof target !== 'object') return true;
		if (typeof target.source === 'string') return target.source === source;
		if (target.lastFocused) {
			let last = null;
			try {
				last = storage()?.getItem(LAST_FOCUSED_KEY) ?? null;
			} catch {
				// no storage: every preview treats itself as the last focused one
			}
			return last === null || last === source;
		}
		return true;
	}

	/**
	 * Commands this document's previews have run, as `source|epoch:seq`. Kept in sessionStorage because a
	 * command stays in renders for a few seconds and the preview reloads for every command: without it, a
	 * second command soon after the first would run the first again. sessionStorage is shared by the window's
	 * previews and dropped when VS Code closes.
	 */
	const executed = {
		/** @type {Set<string>} */
		memory: new Set(),
		/** @returns {string[]} */
		stored() {
			try {
				const list = JSON.parse(window.sessionStorage.getItem(EXECUTED_KEY) || '[]');
				return Array.isArray(list) ? list : [];
			} catch {
				return [];
			}
		},
		/** @param {string} id */
		has(id) {
			return this.memory.has(id) || this.stored().includes(id);
		},
		/** @param {string} id */
		add(id) {
			this.memory.add(id);
			try {
				window.sessionStorage.setItem(EXECUTED_KEY, JSON.stringify([...this.stored(), id].slice(-100)));
			} catch {
				// no sessionStorage: the in-memory set still covers updates that don't reload
			}
		},
	};

	/** @param {Element} root @param {Block[]} blocks @param {Set<string>} folds */
	function runCommands(root, blocks, folds) {
		let changed = false;
		for (const signal of root.querySelectorAll('.mdhf-signal')) {
			/** @type {any[]} */
			let commands;
			try {
				commands = JSON.parse(signal.getAttribute('data-mdhf-commands') || '[]');
			} catch {
				continue;
			}
			if (!Array.isArray(commands)) continue;
			for (const command of commands) {
				const id = `${source}|${command?.epoch}:${command?.seq}`;
				if (executed.has(id) || !isTarget(command?.target)) continue;
				executed.add(id);
				changed = applyCommand(command, blocks, folds) || changed;
			}
		}
		return changed;
	}

	/** @param {any} command @param {Block[]} blocks @param {Set<string>} folds */
	function applyCommand(command, blocks, folds) {
		switch (command.action) {
			case 'foldAll':
				for (const b of blocks) if (b.level && b.hasContent) folds.add(b.key);
				return true;
			case 'unfoldAll':
				folds.clear();
				return true;
			case 'foldLevel':
				for (const b of blocks) if (b.level === command.level && b.hasContent) folds.add(b.key);
				return true;
			default:
				return false;
		}
	}

	// ---- writing the DOM ----

	/** @param {HTMLElement} el @param {boolean} hidden */
	function setHidden(el, hidden) {
		if (hidden) {
			el.classList.add('mdhf-hidden');
			el.setAttribute('data-mdhf-hidden', '');
			if (UNTIL_FOUND) el.setAttribute('hidden', 'until-found');
		} else if (el.hasAttribute('data-mdhf-hidden')) {
			el.classList.remove('mdhf-hidden');
			el.removeAttribute('data-mdhf-hidden');
			el.removeAttribute('hidden');
			el.style.removeProperty('--mdhf-lift');
			// Leave the element exactly as rendered, so the preview's DOM diff sees it as unchanged.
			if (el.getAttribute('class') === '') el.removeAttribute('class');
			if (el.getAttribute('style') === '') el.removeAttribute('style');
		}
	}

	/** @param {Block} block @param {boolean} folded */
	function decorateHeading(block, folded) {
		const heading = block.el;
		heading.classList.add('mdhf-heading');
		heading.classList.toggle('mdhf-folded', folded);
		heading.classList.toggle('mdhf-empty', !block.hasContent);

		let toggle = /** @type {HTMLButtonElement | null} */ (heading.querySelector(':scope > .mdhf-toggle'));
		if (!toggle) {
			toggle = document.createElement('button');
			toggle.type = 'button';
			toggle.className = 'mdhf-toggle';
			heading.prepend(toggle);
		}
		toggle.setAttribute('aria-expanded', String(!folded));
		toggle.setAttribute('aria-label', `${folded ? 'Unfold' : 'Fold'} section: ${headingText(heading)}`);
		toggle.title = folded ? 'Unfold (Shift+click: also unfold sections inside)' : 'Fold (Shift+click: also fold sections inside)';

		let ellipsis = heading.querySelector(':scope > .mdhf-ellipsis');
		if (folded && !ellipsis) {
			ellipsis = document.createElement('span');
			ellipsis.className = 'mdhf-ellipsis';
			ellipsis.setAttribute('aria-hidden', 'true');
			ellipsis.setAttribute('title', 'Unfold');
			heading.append(ellipsis);
		} else if (!folded && ellipsis) {
			ellipsis.remove();
		}
	}

	/** @param {Block[]} blocks @param {Set<string>} folds */
	function render(blocks, folds) {
		/** @type {{heading: HTMLElement, hidden: HTMLElement[]}[]} */
		const sections = [];
		/** @type {{heading: HTMLElement, hidden: HTMLElement[]} | null} */
		let current = null;
		let foldedLevel = 0;
		for (const block of blocks) {
			if (block.level && foldedLevel && block.level <= foldedLevel) {
				foldedLevel = 0;
				current = null;
			}
			const hidden = foldedLevel > 0;
			setHidden(block.el, hidden);
			if (hidden && current) current.hidden.push(block.el);
			if (block.level) {
				const folded = block.hasContent && folds.has(block.key);
				decorateHeading(block, folded);
				if (folded && !hidden) {
					foldedLevel = block.level;
					current = { heading: block.el, hidden: [] };
					sections.push(current);
				}
			}
		}
		renderedSections = sections;
		liftHiddenContent(sections);
	}

	/**
	 * Folded content is kept in the layout with zero height. Shift it up to its heading's top, so VS Code's
	 * editor-to-preview scroll sync puts a line inside a folded section at its heading rather than below it.
	 * @param {{heading: HTMLElement, hidden: HTMLElement[]}[]} sections
	 */
	function liftHiddenContent(sections) {
		const lifts = sections.map(({ heading, hidden }) => {
			const first = hidden[0];
			if (!first || !first.isConnected) return 0;
			const current = parseFloat(first.style.getPropertyValue('--mdhf-lift')) || 0;
			return Math.max(0, first.getBoundingClientRect().top + current - heading.getBoundingClientRect().top);
		});
		sections.forEach(({ hidden }, i) => {
			for (const el of hidden) el.style.setProperty('--mdhf-lift', `${lifts[i]}px`);
		});
	}

	// ---- sync ----

	function root() {
		return document.querySelector('.markdown-body');
	}

	function sync() {
		const body = root();
		if (!body) return;
		const folds = foldsFor(source);
		const blocks = scan(body);
		const renamed = carryRenamedFolds(blocks, folds);
		const commanded = runCommands(body, blocks, folds);
		if (renamed || commanded) saveFolds(source, folds);
		render(blocks, folds);
	}

	/** @param {HTMLElement} heading @param {boolean} recursive */
	function toggle(heading, recursive) {
		const body = root();
		if (!body) return;
		const blocks = scan(body);
		const index = blocks.findIndex((b) => b.el === heading);
		const block = blocks[index];
		if (!block || !block.hasContent) return;
		const folds = foldsFor(source);
		const fold = !folds.has(block.key);
		const set = (/** @type {Block} */ b) => (fold ? folds.add(b.key) : folds.delete(b.key));
		set(block);
		if (recursive) {
			for (let i = index + 1; i < blocks.length; i++) {
				const b = blocks[i];
				if (b.level && b.level <= block.level) break;
				if (b.level && b.hasContent) set(b);
			}
		}
		saveFolds(source, folds);
		render(blocks, folds);
	}

	/** Unfolds every folded section around `node`. @param {Node} node */
	function reveal(node) {
		const body = root();
		let top = node instanceof Element ? node : node.parentElement;
		while (top && top.parentElement !== body) top = top.parentElement;
		if (!body || !top) return false;
		const blocks = scan(body);
		const index = blocks.findIndex((b) => b.el === top);
		if (index < 0) return false;
		const folds = foldsFor(source);
		let changed = false;
		let limit = blocks[index].level || 7;
		for (let i = index - 1; i >= 0 && limit > 1; i--) {
			const b = blocks[i];
			if (b.level && b.level < limit) {
				limit = b.level;
				if (folds.delete(b.key)) changed = true;
			}
		}
		if (changed) {
			saveFolds(source, folds);
			render(blocks, folds);
		}
		return changed;
	}

	// Find, like Find in the editor, also searches folded sections and opens the ones around a match.
	// Desktop VS Code uses the browser's find-in-page: see UNTIL_FOUND and the `beforematch` listener below.
	// VS Code for the Web calls `find()` on the preview's window instead: for that, show everything for the
	// duration of the call (nothing is painted meanwhile), then fold again all but the sections around the match.
	const nativeFind = window.find;
	if (typeof nativeFind === 'function') {
		window.find = function (/** @type {any[]} */ ...args) {
			const hidden = [...(root()?.querySelectorAll(':scope > [data-mdhf-hidden]') || [])];
			if (!hidden.length) return nativeFind.apply(this, args);
			for (const el of hidden) {
				el.classList.remove('mdhf-hidden');
				el.removeAttribute('hidden');
			}
			let found = false;
			/** @type {Range | null} */
			let match = null;
			const selection = window.getSelection();
			try {
				found = nativeFind.apply(this, args);
				// Keep the match: the browser moves a selection out of text that becomes invisible.
				if (found && selection && selection.rangeCount) match = selection.getRangeAt(0).cloneRange();
			} finally {
				for (const el of hidden) {
					el.classList.add('mdhf-hidden');
					if (UNTIL_FOUND) el.setAttribute('hidden', 'until-found');
				}
			}
			if (match && selection) {
				reveal(match.startContainer);
				selection.removeAllRanges();
				selection.addRange(match);
				// The browser scrolled to the match with everything unfolded; folding again can move it.
				const rect = match.getBoundingClientRect();
				if (rect.top < 0 || rect.bottom > window.innerHeight) {
					window.scrollBy(0, rect.top - window.innerHeight / 3);
				}
			}
			return found;
		};
	}

	function updateContext() {
		const body = document.body;
		if (!body) return;
		let context = {};
		try {
			context = JSON.parse(body.getAttribute('data-vscode-context') || '{}') || {};
		} catch {
			// replace an unreadable value
		}
		context.mdhfSource = source;
		body.setAttribute('data-vscode-context', JSON.stringify(context));
	}

	/** @param {string} next */
	function setSource(next) {
		if (next && next !== source) {
			source = next;
			updateContext();
		}
	}

	// ---- events ----

	// An update comes as an `updateContent` message, which the preview handles and then fires
	// `vscode.markdown.updateContent`. Syncing needs the message's document URI (the preview may have switched
	// documents), but which listener sees the message first depends on which script loaded first. So whichever
	// of the two comes second does the sync; both run in the same task, before the browser paints.
	/** @type {string | null} The URI from an `updateContent` message the preview hasn't applied yet. */
	let messageSource = null;
	/** The preview applied an update before this script saw its message. */
	let syncPending = false;

	window.addEventListener('message', (event) => {
		const data = event.data;
		if (!data || data.type !== 'updateContent') return;
		const next = typeof data.source === 'string' ? data.source : source;
		if (syncPending) {
			syncPending = false;
			setSource(next);
			sync();
		} else {
			messageSource = next;
		}
	});
	window.addEventListener('vscode.markdown.updateContent', () => {
		if (messageSource !== null) {
			setSource(messageSource);
			messageSource = null;
			sync();
		} else {
			syncPending = true;
			// In case an update ever comes without the message
			setTimeout(() => {
				if (syncPending) {
					syncPending = false;
					sync();
				}
			});
		}
	});

	document.addEventListener('click', (event) => {
		const control = event.target instanceof Element ? event.target.closest('.mdhf-toggle, .mdhf-ellipsis') : null;
		const heading = control?.parentElement;
		if (!control || !heading) return;
		event.preventDefault();
		event.stopPropagation();
		toggle(heading, event.shiftKey);
	});
	// Double-clicking the preview opens the editor at that line; not when the double-click was on a fold control.
	window.addEventListener(
		'dblclick',
		(event) => {
			if (event.target instanceof Element && event.target.closest('.mdhf-toggle, .mdhf-ellipsis')) event.stopPropagation();
		},
		true
	);
	document.addEventListener(
		'beforematch',
		(event) => {
			if (event.target instanceof Element) reveal(event.target);
		},
		true
	);
	window.addEventListener('focus', recordFocus);
	window.addEventListener('pointerdown', recordFocus, true);
	window.addEventListener('storage', (event) => {
		if (event.key === STORE_PREFIX + source) {
			foldsBySource.delete(source);
			sync();
		}
	});
	let resizeTimer = 0;
	window.addEventListener('resize', () => {
		clearTimeout(resizeTimer);
		resizeTimer = window.setTimeout(() => liftHiddenContent(renderedSections), 100);
	});

	// ---- start ----

	function start() {
		updateContext();
		if (document.hasFocus()) recordFocus();
		sync();
	}

	// Preview scripts load async: the preview may not have inserted the document yet.
	if (root()) {
		start();
	} else {
		const observer = new MutationObserver(() => {
			if (root()) {
				observer.disconnect();
				start();
			}
		});
		observer.observe(document.documentElement, { childList: true, subtree: true });
	}
})();
