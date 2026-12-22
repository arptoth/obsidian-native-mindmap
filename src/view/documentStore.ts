import {
	type CardSize,
	type FloatingNode,
	type MindDoc,
	type MindNode,
	cloneFloating,
	cloneLinks,
	cloneTree,
	createNode,
	shortId,
} from '../model';
import type { Snapshot, Visible } from './types';

const MAX_UNDO_HISTORY = 200;

/**
 * Owns the active MindDoc, O(1) lookup indices (nodes, floatings, parents,
 * stableId -> runtimeId), and undo/redo history.
 */
export class DocumentStore {
	doc: MindDoc | null = null;
	nodes = new Map<string, MindNode>();
	floatings = new Map<string, FloatingNode>();
	parents = new Map<string, MindNode | null>();
	private stableToRuntime = new Map<string, string>();
	undoStack: Snapshot[] = [];
	redoStack: Snapshot[] = [];

	resetHistory() {
		this.undoStack = [];
		this.redoStack = [];
	}

	clear() {
		this.doc = null;
		this.nodes.clear();
		this.floatings.clear();
		this.parents.clear();
		this.stableToRuntime.clear();
		this.resetHistory();
	}

	reindex(roots: MindNode[] = this.doc?.roots ?? [], floating: FloatingNode[] = this.doc?.floating ?? []) {
		this.nodes = new Map();
		this.floatings = new Map();
		this.parents = new Map();
		this.stableToRuntime = new Map();
		const walk = (n: MindNode, parent: MindNode | null) => {
			this.nodes.set(n.id, n);
			this.parents.set(n.id, parent);
			if (n.stableId) this.stableToRuntime.set(n.stableId, n.id);
			for (const c of n.children) walk(c, n);
		};
		for (const root of roots) walk(root, null);
		for (const f of floating) {
			this.floatings.set(f.id, f);
			if (f.stableId) this.stableToRuntime.set(f.stableId, f.id);
		}
	}

	collectVisible(roots: MindNode[] = this.doc?.roots ?? []): Visible[] {
		const out: Visible[] = [];
		const walk = (n: MindNode, depth: number, branch: number) => {
			out.push({ node: n, depth, branch });
			if (n.collapsed) return;
			n.children.forEach((c, i) => walk(c, depth + 1, depth === 0 ? i : branch));
		};
		for (const root of roots) walk(root, 0, 0);
		return out;
	}

	isRootNode(node: MindNode | undefined | null): boolean {
		return !!node && !!this.doc?.roots.includes(node);
	}

	isFloatingId(id: string | null | undefined): boolean {
		return !!id && this.floatings.has(id);
	}

	hasRuntimeId(id: string | null | undefined): boolean {
		return !!id && (this.nodes.has(id) || this.floatings.has(id));
	}

	getNodeText(id: string): string | undefined {
		return this.nodes.get(id)?.text ?? this.floatings.get(id)?.text;
	}

	setNodeText(id: string, text: string): boolean {
		const n = this.nodes.get(id);
		if (n) {
			n.text = text;
			return true;
		}
		const f = this.floatings.get(id);
		if (f) {
			f.text = text;
			return true;
		}
		return false;
	}

	getNodeSize(id: string): CardSize {
		return this.nodes.get(id)?.size ?? this.floatings.get(id)?.size ?? 'm';
	}

	ensureStableId(id: string): string | null {
		const n = this.nodes.get(id);
		if (n) {
			if (!n.stableId) n.stableId = shortId('n');
			this.stableToRuntime.set(n.stableId, n.id);
			return n.stableId;
		}
		const f = this.floatings.get(id);
		if (f) {
			if (!f.stableId) f.stableId = shortId('f');
			this.stableToRuntime.set(f.stableId, f.id);
			return f.stableId;
		}
		return null;
	}

	/** O(1) lookup of runtime id by stableId. */
	runtimeIdForStable(stableId: string): string | null {
		const hit = this.stableToRuntime.get(stableId);
		if (hit && this.hasRuntimeId(hit)) return hit;
		return null;
	}

	rootOfNode(id: string | null): MindNode | undefined {
		if (!this.doc) return undefined;
		if (!id) return this.doc.roots[0];
		let cur = this.nodes.get(id);
		while (cur) {
			const p = this.parents.get(cur.id);
			if (!p) return cur;
			cur = p;
		}
		return this.doc.roots[0];
	}

	/**
	 * Insert a new parent node directly between a non-root node and its current parent,
	 * moving the target node (with its subtree) as the sole child of the new parent.
	 * Returns the created parent node, or null if `id` is missing or is a central (root) node.
	 */
	insertParentNode(id: string, text: string): MindNode | null {
		const node = this.nodes.get(id);
		const parent = this.parents.get(id);
		if (!node || !parent) return null;
		const idx = parent.children.indexOf(node);
		if (idx < 0) return null;
		const wrapper = createNode(text);
		wrapper.children.push(node);
		parent.children.splice(idx, 1, wrapper);
		this.reindex();
		return wrapper;
	}

	pruneOrphanLinks(selectedLinkId: string | null): string | null {
		if (!this.doc) return null;
		const validStable = new Set<string>();
		const walk = (n: MindNode) => {
			if (n.stableId) validStable.add(n.stableId);
			for (const c of n.children) walk(c);
		};
		for (const r of this.doc.roots) walk(r);
		for (const f of this.doc.floating) validStable.add(f.stableId);
		this.doc.links = this.doc.links.filter((l) => validStable.has(l.from) && validStable.has(l.to));
		if (selectedLinkId && !this.doc.links.some((l) => l.id === selectedLinkId)) return null;
		return selectedLinkId;
	}

	snapshot(selected: string | null): Snapshot {
		return {
			roots: this.doc!.roots.map(cloneTree),
			floating: cloneFloating(this.doc!.floating),
			links: cloneLinks(this.doc!.links),
			selected,
		};
	}

	pushUndo(s: Snapshot) {
		this.undoStack.push(s);
		if (this.undoStack.length > MAX_UNDO_HISTORY) this.undoStack.shift();
		this.redoStack = [];
	}

	popUndo(currentSelected: string | null): Snapshot | null {
		const prev = this.undoStack.pop();
		if (!prev || !this.doc) return null;
		this.redoStack.push(this.snapshot(currentSelected));
		this.applySnapshot(prev);
		return prev;
	}

	popRedo(currentSelected: string | null): Snapshot | null {
		const next = this.redoStack.pop();
		if (!next || !this.doc) return null;
		this.undoStack.push(this.snapshot(currentSelected));
		this.applySnapshot(next);
		return next;
	}

	private applySnapshot(s: Snapshot) {
		if (!this.doc) return;
		this.doc.roots = s.roots.map(cloneTree);
		this.doc.floating = cloneFloating(s.floating);
		this.doc.links = cloneLinks(s.links);
		this.reindex();
	}
}
