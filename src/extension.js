// @ts-check
'use strict';

const vscode = require('vscode');
const { CommandRelay } = require('./relay');

// Languages VS Code's Markdown preview renders (matches the built-in extension's own `when` clauses).
const PREVIEW_LANGUAGES = new Set(['markdown', 'prompt', 'instructions', 'chatagent', 'skill']);

/**
 * Which previews a command applies to:
 * - from the preview's right-click menu: that preview's document (its `data-vscode-context`);
 * - with a Markdown editor active: that document's previews;
 * - otherwise (a preview is active): the preview that last had focus.
 * @param {unknown} arg
 * @returns {import('./relay').Target}
 */
function targetOf(arg) {
	if (arg && typeof arg === 'object' && typeof (/** @type {any} */ (arg).mdhfSource) === 'string') {
		return { source: /** @type {any} */ (arg).mdhfSource };
	}
	if (arg instanceof vscode.Uri) return { source: arg.toString() };
	const editor = vscode.window.activeTextEditor;
	if (editor && PREVIEW_LANGUAGES.has(editor.document.languageId)) return { source: editor.document.uri.toString() };
	return { lastFocused: true };
}

/** @param {vscode.ExtensionContext} context */
function activate(context) {
	const relay = new CommandRelay();

	/** @param {Omit<import('./relay').Command, 'target'>} command @param {unknown} arg */
	const send = async (command, arg) => {
		relay.push({ ...command, target: targetOf(arg) });
		await vscode.commands.executeCommand('markdown.preview.refresh');
	};

	context.subscriptions.push(
		vscode.commands.registerCommand('markdownHeaderFolding.foldAll', (arg) => send({ action: 'foldAll' }, arg)),
		vscode.commands.registerCommand('markdownHeaderFolding.unfoldAll', (arg) => send({ action: 'unfoldAll' }, arg))
	);
	for (let level = 1; level <= 6; level++) {
		context.subscriptions.push(
			vscode.commands.registerCommand(`markdownHeaderFolding.foldLevel${level}`, (arg) => send({ action: 'foldLevel', level }, arg))
		);
	}

	return {
		/** Called by the built-in Markdown extension (`markdown.markdownItPlugins`). */
		extendMarkdownIt: (/** @type {any} */ md) => relay.extendMarkdownIt(md),
	};
}

function deactivate() {}

module.exports = { activate, deactivate };
