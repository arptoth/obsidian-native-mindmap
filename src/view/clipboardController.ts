import { type App, Notice } from 'obsidian';
import {
	type CardSize,
	type FloatingNode,
	type MindNode,
	createFloatingNode,
	createNode,
	parseFragment,
	toMarkdownList,
} from '../model';
import type { DocumentStore } from './documentStore';
import { extractClipboardImage, imageExtensionForMime } from './editorHelpers';
import type { Point } from './types';

export interface ClipboardHost {
	app: App;
	store: DocumentStore;
	viewportEl: HTMLElement;
	getSourcePath(): string;
	isEditing(): boolean;
	getSelection(): Set<string>;
	getSelectedId(): string | null;
	setSelectedId(id: string | null): void;
	setSelection(ids: Iterable<string>, anchor: string | null): void;
	selectedBranches(includeRoot?: boolean): MindNode[];
	getLastPointerWorld(): Point | null;
	defaultFloatingPos(): Point;
	ensureVisible(id: string): void;
	mutate(fn: () => void | false): Promise<void>;
	addFloatingNote(worldPos?: Point, initialText?: string): Promise<void>;
	deleteSelection(): Promise<void>;
	deleteNode(id: string): Promise<void>;
}

/**
 * Handles copy, cut, paste (Markdown fragments, floating card batches, and clipboard images).
 */
export class ClipboardController {
	private floatingClipboard: {
		clipboardText: string;
		items: { text: string; size?: CardSize; dx: number; dy: number }[];
		anchorX: number;
		anchorY: number;
		pasteCount: number;
	} | null = null;

	constructor(private host: ClipboardHost) {}

	async copy(id: string) {
		const selection = this.host.getSelection();
		const branches = selection.has(id) ? this.host.selectedBranches(true) : [];
		const nodes = branches.length ? branches : [this.host.store.nodes.get(id)].filter((n): n is MindNode => !!n);
		const floatings = selection.has(id)
			? (this.host.store.doc?.floating.filter((f) => selection.has(f.id)) ?? [])
			: [this.host.store.floatings.get(id)].filter((f): f is FloatingNode => !!f);
		const parts: string[] = [];
		if (nodes.length) parts.push(toMarkdownList(nodes));
		if (floatings.length) parts.push(floatings.map((f) => `- ${f.text}`).join('\n'));
		const clipboardText = parts.join('\n');
		if (!clipboardText) return;
		if (floatings.length > 0 && nodes.length === 0) {
			const anchor = floatings[0];
			this.floatingClipboard = {
				clipboardText,
				items: floatings.map((f) => ({
					text: f.text,
					size: f.size,
					dx: f.x - anchor.x,
					dy: f.y - anchor.y,
				})),
				anchorX: anchor.x,
				anchorY: anchor.y,
				pasteCount: 0,
			};
		} else {
			this.floatingClipboard = null;
		}
		try {
			await navigator.clipboard.writeText(clipboardText);
		} catch {
			// Clipboard write may be unavailable or denied in some contexts.
		}
	}

	async cut(id: string) {
		const selection = this.host.getSelection();
		const canCut =
			!!this.host.store.parents.get(id) ||
			this.host.store.floatings.has(id) ||
			(selection.has(id) &&
				(this.host.selectedBranches().length > 0 ||
					Array.from(selection).some((sid) => this.host.store.floatings.has(sid))));
		if (!canCut) return;
		await this.copy(id);
		if (selection.has(id)) await this.host.deleteSelection();
		else await this.host.deleteNode(id);
	}

	async saveClipboardImage(blob: Blob, originalName?: string): Promise<string | null> {
		try {
			const ext = imageExtensionForMime(blob.type, originalName);
			const now = new Date();
			const pad = (n: number) => String(n).padStart(2, '0');
			const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
			const filename = `Pasted image ${stamp}.${ext}`;
			const sourcePath = this.host.getSourcePath();
			const targetPath = this.host.app.fileManager?.getAvailablePathForAttachment
				? await this.host.app.fileManager.getAvailablePathForAttachment(filename, sourcePath)
				: filename;
			const buf = await blob.arrayBuffer();
			const created = await this.host.app.vault.createBinary(targetPath, buf);
			const linktext = this.host.app.fileManager?.generateMarkdownLink
				? this.host.app.fileManager.generateMarkdownLink(created, sourcePath)
				: `![[${created.path}]]`;
			return linktext.startsWith('!') ? linktext : `!${linktext}`;
		} catch (err) {
			console.error('[native-mindmap] Failed to paste image', err);
			new Notice(`Could not paste image: ${err instanceof Error ? err.message : err}`);
			return null;
		}
	}

	async insertPastedImage(blob: Blob, originalName?: string) {
		const embed = await this.saveClipboardImage(blob, originalName);
		if (!embed || !this.host.store.doc) return;
		const id = this.host.getSelectedId();
		if (id && this.host.store.floatings.has(id)) {
			const f = this.host.store.floatings.get(id)!;
			await this.host.mutate(() => {
				f.text = f.text.trim() ? `${f.text.trim()} ${embed}` : embed;
			});
			return;
		}
		if (id && this.host.store.nodes.has(id)) {
			const parent = this.host.store.nodes.get(id)!;
			await this.host.mutate(() => {
				const child = createNode(embed);
				parent.collapsed = false;
				parent.children.push(child);
				this.host.setSelectedId(child.id);
			});
			return;
		}
		const pos = this.host.getLastPointerWorld() ?? this.host.defaultFloatingPos();
		await this.host.addFloatingNote(pos, embed);
	}

	onPasteEvent(e: ClipboardEvent) {
		if (this.host.isEditing() || !this.host.store.doc) return;
		const t = e.target as HTMLElement | null;
		if (t && t !== this.host.viewportEl && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
		const imageFile = extractClipboardImage(e.clipboardData);
		if (imageFile) {
			e.preventDefault();
			e.stopPropagation();
			void this.insertPastedImage(imageFile, imageFile.name);
			return;
		}
		const text = e.clipboardData?.getData('text/plain');
		if (!text) return;
		e.preventDefault();
		e.stopPropagation();
		void this.pasteText(text);
	}

	private async readClipboardImageFallback(): Promise<Blob | null> {
		try {
			const read = (navigator.clipboard as Clipboard & { read?: () => Promise<ClipboardItem[]> })?.read;
			if (typeof read !== 'function') return null;
			const items = await read.call(navigator.clipboard);
			for (const item of items) {
				const imgType = item.types.find((t) => t.startsWith('image/'));
				if (imgType) return await item.getType(imgType);
			}
		} catch {
			// Permission or unsupported; fall through to text paste.
		}
		return null;
	}

	async pasteText(text: string) {
		const doc = this.host.store.doc;
		if (!doc || !text.trim()) return;
		const id = this.host.getSelectedId();
		const parent = id ? this.host.store.nodes.get(id) : undefined;
		if (parent) {
			const added = parseFragment(text);
			if (!added.length) return;
			await this.host.mutate(() => {
				parent.collapsed = false;
				parent.children.push(...added);
				this.host.setSelectedId(added[0].id);
			});
			return;
		}
		const selFloat = id ? this.host.store.floatings.get(id) : undefined;
		if (this.floatingClipboard && this.floatingClipboard.clipboardText.trim() === text.trim()) {
			this.floatingClipboard.pasteCount++;
			const pos = selFloat
				? { x: selFloat.x + 28, y: selFloat.y + 28 }
				: (this.host.getLastPointerWorld() ?? this.host.defaultFloatingPos());
			const items = this.floatingClipboard.items;
			const newIds: string[] = [];
			await this.host.mutate(() => {
				for (const item of items) {
					const f = createFloatingNode(item.text, pos.x + item.dx, pos.y + item.dy, undefined, item.size);
					doc.floating.push(f);
					newIds.push(f.id);
				}
				this.host.setSelection(newIds, newIds[0] ?? null);
			});
			if (newIds[0]) this.host.ensureVisible(newIds[0]);
			return;
		}
		const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
		while (lines.length && lines[0].trim() === '') lines.shift();
		while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
		if (!lines.length) return;
		if (lines.length === 1) {
			lines[0] = lines[0].replace(/^[ \t]*[-*+][ \t]+/, '').trim();
		} else {
			for (let i = 0; i < lines.length; i++) lines[i] = lines[i].trim();
		}
		const clean = lines.join('<br>').trim();
		if (!clean) return;
		const pos = selFloat
			? { x: selFloat.x + 28, y: selFloat.y + 28 }
			: (this.host.getLastPointerWorld() ?? this.host.defaultFloatingPos());
		await this.host.addFloatingNote(pos, clean);
	}

	async paste() {
		const img = await this.readClipboardImageFallback();
		if (img) {
			await this.insertPastedImage(img);
			return;
		}
		let text = '';
		try {
			text = await navigator.clipboard.readText();
		} catch {
			// Fall back to internal floating clipboard if clipboard read is unavailable.
		}
		if (!text && this.floatingClipboard) {
			text = this.floatingClipboard.clipboardText;
		}
		await this.pasteText(text);
	}
}
