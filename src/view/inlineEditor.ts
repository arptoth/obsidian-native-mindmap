import { Platform } from 'obsidian';
import type { FloatingNode, MindNode } from '../model';
import type { DocumentStore } from './documentStore';
import { normalizeEditedText, readEditorRawText, toEditorText } from './editorHelpers';
import { type EditState, type NodeView, type Snapshot, clamp } from './types';

export interface InlineEditorHost {
	store: DocumentStore;
	views: Map<string, NodeView>;
	awaitRenderChain(): Promise<void>;
	render(animate?: boolean): Promise<void>;
	scheduleRelayout(): void;
	requestSave(): void;
	clearMarquee(): void;
	select(id: string, reveal?: boolean): void;
	setSelectedId(id: string | null): void;
	getSelectedId(): string | null;
	focusViewport(): void;
	openEmbedPicker(): Promise<void>;
	outdent(id: string): Promise<void>;
	addTopic(id: string): Promise<void>;
}

/**
 * Manages inline contentEditable editing, formatting shortcuts, newline insertion,
 * and key-buffering while new topics are being created.
 */
export class InlineEditor {
	editing: EditState | null = null;
	embedPickerOpen = false;
	editQueue: string | null = null;
	editQueueCommit = false;

	constructor(private host: InlineEditorHost) {}

	reset() {
		this.editing = null;
		this.embedPickerOpen = false;
		this.editQueue = null;
		this.editQueueCommit = false;
	}

	async startEdit(id: string, mode: 'end' | 'select' | { replace: string }, newSnapshot?: Snapshot) {
		this.host.clearMarquee();
		if (this.editing && this.editing.id !== id) this.commitEdit();
		await this.host.awaitRenderChain();
		const existingText = this.host.store.getNodeText(id);
		const nv = this.host.views.get(id);
		const queued = this.editQueue;
		const commit = this.editQueueCommit;
		this.editQueue = null;
		this.editQueueCommit = false;
		if (existingText === undefined || !nv || this.editing) return;
		if (newSnapshot && queued) mode = { replace: queued };
		this.host.select(id);
		this.editing = {
			id,
			original: existingText,
			snapshot: newSnapshot ?? this.host.store.snapshot(this.host.getSelectedId()),
			isNew: !!newSnapshot,
		};

		nv.renderSeq++; // drop any in-flight Markdown render
		nv.pendingText = null;
		nv.el.addClass('is-editing');
		const c = nv.content;
		c.empty();
		c.removeClass('is-empty');
		c.textContent = typeof mode === 'object' ? mode.replace : toEditorText(existingText);
		c.contentEditable = 'plaintext-only';
		if (c.contentEditable !== 'plaintext-only') c.contentEditable = 'true';
		c.focus({ preventScroll: true });

		const range = c.doc.createRange();
		range.selectNodeContents(c);
		if (mode !== 'select') range.collapse(false);
		const sel = c.win.getSelection();
		sel?.removeAllRanges();
		sel?.addRange(range);
		if (newSnapshot && commit) this.commitEdit();
		else this.host.scheduleRelayout();
	}

	private endEditing(nv: NodeView) {
		const hadFocus = nv.content.contains(nv.content.doc.activeElement);
		nv.content.removeAttribute('contenteditable');
		nv.el.removeClass('is-editing');
		nv.renderedText = null;
		if (hadFocus) this.host.focusViewport();
	}

	/** Returns false if the node no longer exists (an empty new topic is discarded). */
	commitEdit(): boolean {
		const ed = this.editing;
		if (!ed) return true;
		this.editing = null;
		const nv = this.host.views.get(ed.id);
		const node = this.host.store.nodes.get(ed.id);
		const floating = this.host.store.floatings.get(ed.id);
		if (!nv || (!node && !floating)) return false;
		const text = normalizeEditedText(readEditorRawText(nv.content));
		this.endEditing(nv);
		if (ed.isNew && !text) {
			if (node) this.discardNew(node);
			else if (floating) this.discardNewFloating(floating);
			return false;
		}
		const isRoot = this.host.store.isRootNode(node);
		if ((text || !isRoot) && (text !== ed.original || ed.isNew)) {
			this.host.store.setNodeText(ed.id, text);
			this.host.store.pushUndo(ed.snapshot);
			this.host.requestSave();
		}
		void this.host.render(true);
		return true;
	}

	cancelEdit() {
		const ed = this.editing;
		if (!ed) return;
		this.editing = null;
		const nv = this.host.views.get(ed.id);
		const node = this.host.store.nodes.get(ed.id);
		const floating = this.host.store.floatings.get(ed.id);
		if (nv) this.endEditing(nv);
		if (ed.isNew && node) this.discardNew(node);
		else if (ed.isNew && floating) this.discardNewFloating(floating);
		else void this.host.render(true);
	}

	private discardNewFloating(floating: FloatingNode) {
		const doc = this.host.store.doc;
		if (doc) {
			doc.floating.remove(floating);
			this.host.setSelectedId(null);
		}
		void this.host.render(true);
	}

	private discardNew(node: MindNode) {
		const parent = this.host.store.parents.get(node.id);
		const doc = this.host.store.doc;
		if (parent) {
			parent.children.remove(node);
			this.host.setSelectedId(parent.id);
		} else if (doc && doc.roots.length > 1) {
			const idx = doc.roots.indexOf(node);
			if (idx >= 0) {
				doc.roots.splice(idx, 1);
				this.host.setSelectedId((doc.roots[idx] ?? doc.roots[idx - 1])?.id ?? null);
			}
		}
		void this.host.render(true);
	}

	insertNewline(content: HTMLElement) {
		if (!content.doc.execCommand('insertLineBreak') && !content.doc.execCommand('insertText', false, '\n')) {
			const sel = content.win.getSelection();
			if (sel && sel.rangeCount > 0) {
				const range = sel.getRangeAt(0);
				range.deleteContents();
				const nl = content.doc.createTextNode('\n');
				range.insertNode(nl);
				range.setStartAfter(nl);
				range.collapse(true);
				sel.removeAllRanges();
				sel.addRange(range);
			}
		}
		this.host.scheduleRelayout();
	}

	onKeyDown(e: KeyboardEvent, id: string) {
		if (this.editing?.id !== id || e.isComposing) return;
		const mod = Platform.isMacOS ? e.metaKey : e.ctrlKey;
		if (mod && !e.altKey) {
			const k = e.key.toLowerCase();
			if (e.shiftKey && k === 'e') {
				e.preventDefault();
				e.stopPropagation();
				void this.host.openEmbedPicker();
				return;
			}
			if (this.handleFormatShortcut(e, id, k)) return;
		}
		if (e.key === 'Enter') {
			e.preventDefault();
			e.stopPropagation();
			if (e.shiftKey) {
				const nv = this.host.views.get(id);
				if (nv) this.insertNewline(nv.content);
			} else {
				this.commitEdit();
			}
		} else if (e.key === 'Tab') {
			e.preventDefault();
			e.stopPropagation();
			if (this.commitEdit()) {
				if (e.shiftKey) void this.host.outdent(id);
				else void this.host.addTopic(id);
			}
		} else if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			this.cancelEdit();
		}
	}

	private handleFormatShortcut(e: KeyboardEvent, id: string, key: string): boolean {
		const nv = this.host.views.get(id);
		if (!nv) return false;
		if (!e.shiftKey && key === 'b') {
			e.preventDefault();
			e.stopPropagation();
			this.applyWrap(nv.content, '**');
			return true;
		}
		if (!e.shiftKey && key === 'i') {
			e.preventDefault();
			e.stopPropagation();
			this.applyWrap(nv.content, '*');
			return true;
		}
		if (e.shiftKey && key === 's') {
			e.preventDefault();
			e.stopPropagation();
			this.applyWrap(nv.content, '~~');
			return true;
		}
		if (!e.shiftKey && key === 'e') {
			e.preventDefault();
			e.stopPropagation();
			this.applyWrap(nv.content, '`');
			return true;
		}
		if (e.shiftKey && key === 'h') {
			e.preventDefault();
			e.stopPropagation();
			this.applyWrap(nv.content, '==');
			return true;
		}
		if (!e.shiftKey && key === 'k') {
			e.preventDefault();
			e.stopPropagation();
			this.applyLink(nv.content);
			return true;
		}
		return false;
	}

	private getSelectionOffsets(el: HTMLElement): { start: number; end: number; text: string } {
		const text = el.textContent ?? '';
		const sel = el.win.getSelection();
		if (!sel || sel.rangeCount === 0) return { start: text.length, end: text.length, text };
		const range = sel.getRangeAt(0);
		if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
			return { start: text.length, end: text.length, text };
		}
		const preStart = el.doc.createRange();
		preStart.selectNodeContents(el);
		preStart.setEnd(range.startContainer, range.startOffset);
		const start = preStart.toString().length;

		const preEnd = el.doc.createRange();
		preEnd.selectNodeContents(el);
		preEnd.setEnd(range.endContainer, range.endOffset);
		const end = preEnd.toString().length;
		return start <= end ? { start, end, text } : { start: end, end: start, text };
	}

	private setTextAndSelection(el: HTMLElement, nextText: string, selStart: number, selEnd: number) {
		el.textContent = nextText;
		const textNode = el.firstChild;
		const sel = el.win.getSelection();
		if (!sel) return;
		const range = el.doc.createRange();
		if (textNode && textNode.nodeType === Node.TEXT_NODE) {
			const len = (textNode.textContent ?? '').length;
			range.setStart(textNode, clamp(selStart, 0, len));
			range.setEnd(textNode, clamp(selEnd, 0, len));
		} else {
			range.selectNodeContents(el);
			range.collapse(false);
		}
		sel.removeAllRanges();
		sel.addRange(range);
		this.host.scheduleRelayout();
	}

	applyWrap(el: HTMLElement, prefix: string, suffix = prefix) {
		const { start, end, text } = this.getSelectionOffsets(el);
		const selected = text.slice(start, end);
		const before = text.slice(0, start);
		const after = text.slice(end);

		if (start !== end) {
			if (before.endsWith(prefix) && after.startsWith(suffix)) {
				const next = before.slice(0, -prefix.length) + selected + after.slice(suffix.length);
				this.setTextAndSelection(el, next, start - prefix.length, end - prefix.length);
				return;
			}
			if (
				selected.length >= prefix.length + suffix.length &&
				selected.startsWith(prefix) &&
				selected.endsWith(suffix) &&
				!(prefix === '*' && suffix === '*' && selected.startsWith('**') && selected.endsWith('**') && !selected.startsWith('***'))
			) {
				const inner = selected.slice(prefix.length, selected.length - suffix.length);
				const next = before + inner + after;
				this.setTextAndSelection(el, next, start, start + inner.length);
				return;
			}
			const next = before + prefix + selected + suffix + after;
			this.setTextAndSelection(el, next, start + prefix.length, end + prefix.length);
			return;
		}

		if (before.endsWith(prefix) && after.startsWith(suffix)) {
			const next = before.slice(0, -prefix.length) + after.slice(suffix.length);
			this.setTextAndSelection(el, next, start - prefix.length, start - prefix.length);
			return;
		}
		const next = before + prefix + suffix + after;
		const caret = start + prefix.length;
		this.setTextAndSelection(el, next, caret, caret);
	}

	applyLink(el: HTMLElement) {
		const { start, end, text } = this.getSelectionOffsets(el);
		const selected = text.slice(start, end);
		const before = text.slice(0, start);
		const after = text.slice(end);
		if (/^https?:\/\/\S+$/i.test(selected.trim())) {
			const url = selected.trim();
			const next = `${before}[](${url})${after}`;
			const caret = start + 1;
			this.setTextAndSelection(el, next, caret, caret);
			return;
		}
		const next = `${before}[${selected}]()${after}`;
		const caret = start + 1 + selected.length + 2;
		this.setTextAndSelection(el, next, caret, caret);
	}
}
