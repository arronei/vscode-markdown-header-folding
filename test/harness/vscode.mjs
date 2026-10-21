// Locates a VS Code build: VSCODE_EXECUTABLE if set, otherwise the stable release, downloaded into
// .vscode-test/ by @vscode/test-electron on first use.
import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import fs from 'node:fs';
import path from 'node:path';

export async function vscodeExecutable() {
	if (process.env.VSCODE_EXECUTABLE) return process.env.VSCODE_EXECUTABLE;
	return downloadAndUnzipVSCode(process.env.VSCODE_VERSION || 'stable');
}

/** The `resources/app` folder of the VS Code build that `executable` belongs to. */
export function appRoot(executable) {
	const marker = path.join('extensions', 'markdown-language-features');
	const candidates = [];
	for (let dir = path.dirname(executable), i = 0; i < 4; i++, dir = path.dirname(dir)) {
		candidates.push(path.join(dir, 'resources', 'app'), path.join(dir, 'Resources', 'app'));
		// Windows archives put resources/ in a folder named after the commit
		if (fs.existsSync(dir)) {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				if (entry.isDirectory()) candidates.push(path.join(dir, entry.name, 'resources', 'app'));
			}
		}
	}
	const found = candidates.find((c) => fs.existsSync(path.join(c, marker)));
	if (!found) throw new Error(`No resources/app with ${marker} found near ${executable}`);
	return found;
}

/** Folder holding the built-in Markdown preview's index.js, pre.js, markdown.css and highlight.css. */
export function markdownPreviewMedia(executable) {
	return path.join(appRoot(executable), 'extensions', 'markdown-language-features', 'media');
}

export function vscodeVersion(executable) {
	return JSON.parse(fs.readFileSync(path.join(appRoot(executable), 'package.json'), 'utf8')).version;
}
