/**
 * Data model: a mindmap is a plain Markdown note.
 *
 *   ---
 *   mindmap-plugin: basic
 *   ---
 *
 *   # Central topic
 *
 *   - Branch
 *   	- Sub topic
 *
 *   # Second central topic
 *
 *   - Another branch
 *
 *   ## Floating
 *
 *   - ![[diagram.png]] <!-- mm:id=f1 pos=620,-180 -->
 *
 *   <!-- mm:links
 *   a1 -> f1 : "label" @bend=120,-40
 *   -->
 *
 * Each H1 starts a central topic whose nested bullet list is its tree.
 * Optional `## Floating` section stores standalone floating cards.
 * Optional `<!-- mm:links ... -->` block stores curved dashed cross-links.
 * Anything else in the note is preserved and written back after the trees.
 */

export const FRONTMATTER_KEY = 'mindmap-plugin';

export type CardSize = 's' | 'm' | 'l';

export interface MindNode {
	id: string;
	text: string;
	children: MindNode[];
	collapsed: boolean;
	/** Persistent id written as `<!-- mm:id=... -->` only when referenced by a cross-link or floating card. */
	stableId?: string;
	/** Optional manual position offset for a central (root) node so trees can be repositioned freely. */
	pos?: { x: number; y: number };
	/** Optional S / M / L size preset for embedded media / preview cards. */
	size?: CardSize;
}

export interface FloatingNode {
	id: string;
	stableId: string;
	text: string;
	x: number;
	y: number;
	/** Optional S / M / L size preset for floating cards. */
	size?: CardSize;
}

export interface MindLink {
	id: string;
	from: string;
	to: string;
	label?: string;
	/** Optional relative bend offset (dx, dy) from the midpoint in world coords. */
	bend?: { dx: number; dy: number };
}

export interface MindDoc {
	frontmatter: string;
	roots: MindNode[];
	floating: FloatingNode[];
	links: MindLink[];
	extra: string;
}

let seq = 0;
export function uid(): string {
	seq = (seq + 1) % 1e9;
	return `n${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function shortId(prefix = 'm'): string {
	seq = (seq + 1) % 1e9;
	return `${prefix}${Date.now().toString(36).slice(-4)}${seq.toString(36)}${Math.random().toString(36).slice(2, 4)}`;
}

export function createNode(
	text = '',
	stableId?: string,
	pos?: { x: number; y: number },
	size?: CardSize,
): MindNode {
	return {
		id: uid(),
		text,
		children: [],
		collapsed: false,
		...(stableId ? { stableId } : {}),
		...(pos ? { pos: { x: Math.round(pos.x), y: Math.round(pos.y) } } : {}),
		...(size && size !== 'm' ? { size } : {}),
	};
}

export function createFloatingNode(
	text: string,
	x: number,
	y: number,
	stableId = shortId('f'),
	size?: CardSize,
): FloatingNode {
	return {
		id: uid(),
		stableId,
		text,
		x: Math.round(x),
		y: Math.round(y),
		...(size && size !== 'm' ? { size } : {}),
	};
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const LIST_RE = /^([ \t]*)(?:[-*+]|\d+[.)])(?:[ \t]+(.*))?$/;
const H1_RE = /^#[ \t]+(.+?)[ \t]*$/;
const FLOATING_HEADING_RE = /^##[ \t]+Floating[ \t]*$/i;
const META_COMMENT_RE = /\s*<!--\s*mm:([^>]+?)\s*-->\s*$/;
const LINKS_BLOCK_RE = /<!--\s*mm:links\r?\n([\s\S]*?)-->/g;
const LINK_LINE_RE =
	/^([A-Za-z0-9_-]+)\s*->\s*([A-Za-z0-9_-]+)(?:\s*:\s*"((?:[^"\\]|\\.)*)")?(?:\s+@bend=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?))?\s*$/;

function indentWidth(ws: string): number {
	let w = 0;
	for (const ch of ws) w += ch === '\t' ? 4 : 1;
	return w;
}

interface ParsedMeta {
	text: string;
	stableId?: string;
	pos?: { x: number; y: number };
	size?: CardSize;
}

function extractNodeMeta(raw: string): ParsedMeta {
	const m = META_COMMENT_RE.exec(raw);
	if (!m) return { text: raw.trim() };
	const text = raw.slice(0, m.index).trim();
	const meta = m[1];
	const idMatch = /\bid=([A-Za-z0-9_-]+)/.exec(meta);
	const posMatch = /\bpos=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(meta);
	const sizeMatch = /\bsize=(s|m|l)\b/i.exec(meta);
	const size = sizeMatch ? (sizeMatch[1].toLowerCase() as CardSize) : undefined;
	return {
		text,
		stableId: idMatch?.[1],
		pos: posMatch ? { x: Number(posMatch[1]), y: Number(posMatch[2]) } : undefined,
		size: size && size !== 'm' ? size : undefined,
	};
}

function formatNodeMeta(stableId?: string, pos?: { x: number; y: number }, size?: CardSize): string {
	const parts: string[] = [];
	if (stableId) parts.push(`id=${stableId}`);
	if (pos) parts.push(`pos=${Math.round(pos.x)},${Math.round(pos.y)}`);
	if (size && size !== 'm') parts.push(`size=${size}`);
	return parts.length ? ` <!-- mm:${parts.join(' ')} -->` : '';
}

function escapeLabel(label: string): string {
	return label.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function unescapeLabel(raw: string): string {
	return raw.replace(/\\(["\\])/g, '$1');
}

class ListBuilder {
	private stack: { indent: number; node: MindNode }[] = [];
	constructor(private root: MindNode) {}

	add(indent: number, rawText: string): MindNode {
		while (this.stack.length && this.stack[this.stack.length - 1].indent >= indent) this.stack.pop();
		const parent = this.stack.length ? this.stack[this.stack.length - 1].node : this.root;
		const { text, stableId, size } = extractNodeMeta(rawText);
		const node = createNode(text, stableId, undefined, size);
		parent.children.push(node);
		this.stack.push({ indent, node });
		return node;
	}
}

export function parseDoc(data: string, fallbackTitle: string): MindDoc {
	let body = data;
	let frontmatter = '';
	const fm = FRONTMATTER_RE.exec(data);
	if (fm) {
		frontmatter = fm[0].trimEnd();
		body = data.slice(fm[0].length);
	}

	const links: MindLink[] = [];
	body = body.replace(LINKS_BLOCK_RE, (_, content: string) => {
		for (const rawLine of content.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line) continue;
			const m = LINK_LINE_RE.exec(line);
			if (!m) continue;
			links.push({
				id: uid(),
				from: m[1],
				to: m[2],
				...(m[3] !== undefined ? { label: unescapeLabel(m[3]) } : {}),
				...(m[4] !== undefined && m[5] !== undefined ? { bend: { dx: Number(m[4]), dy: Number(m[5]) } } : {}),
			});
		}
		return '';
	});

	const roots: MindNode[] = [];
	const floating: FloatingNode[] = [];
	const extra: string[] = [];
	let currentRoot: MindNode | null = null;
	let list: ListBuilder | null = null;
	let inFloating = false;
	let lastNode: MindNode | null = null;
	let lastFloating: FloatingNode | null = null;

	const ensureDefaultRoot = () => {
		if (!currentRoot) {
			currentRoot = createNode(fallbackTitle);
			roots.push(currentRoot);
			list = new ListBuilder(currentRoot);
		}
	};

	for (const line of body.split(/\r?\n/)) {
		const h1 = H1_RE.exec(line);
		if (h1) {
			inFloating = false;
			lastFloating = null;
			lastNode = null;
			const { text, stableId, pos, size } = extractNodeMeta(h1[1]);
			currentRoot = createNode(text, stableId, pos, size);
			roots.push(currentRoot);
			list = new ListBuilder(currentRoot);
			continue;
		}

		if (FLOATING_HEADING_RE.test(line)) {
			inFloating = true;
			lastNode = null;
			lastFloating = null;
			continue;
		}

		const m = LIST_RE.exec(line);
		if (m) {
			if (inFloating) {
				const { text, stableId, pos, size } = extractNodeMeta((m[2] ?? '').trim());
				const f = createFloatingNode(
					text,
					pos?.x ?? 0,
					pos?.y ?? floating.length * 140,
					stableId ?? shortId('f'),
					size,
				);
				floating.push(f);
				lastFloating = f;
				continue;
			}
			ensureDefaultRoot();
			lastNode = list!.add(indentWidth(m[1]), (m[2] ?? '').trim());
			continue;
		}

		// Indented continuation of a list item.
		if (!inFloating && lastNode && /^[ \t]+\S/.test(line)) {
			const { text, stableId, size } = extractNodeMeta(line.trim());
			lastNode.text = `${lastNode.text} ${text}`.trim();
			if (stableId && !lastNode.stableId) lastNode.stableId = stableId;
			if (size && !lastNode.size) lastNode.size = size;
			continue;
		}
		if (inFloating && lastFloating && /^[ \t]+\S/.test(line)) {
			const { text, stableId, pos, size } = extractNodeMeta(line.trim());
			lastFloating.text = `${lastFloating.text} ${text}`.trim();
			if (stableId) lastFloating.stableId = stableId;
			if (pos) {
				lastFloating.x = Math.round(pos.x);
				lastFloating.y = Math.round(pos.y);
			}
			if (size) lastFloating.size = size;
			continue;
		}

		if (line.trim() === '') {
			if (extra.length) extra.push('');
			continue;
		}

		inFloating = false;
		lastNode = null;
		lastFloating = null;
		extra.push(line);
	}

	if (roots.length === 0) roots.push(createNode(fallbackTitle));

	return { frontmatter, roots, floating, links, extra: extra.join('\n').trim() };
}

export function toMarkdownList(nodes: MindNode[], depth = 0, usedIds?: Set<string>): string {
	const lines: string[] = [];
	const walk = (n: MindNode, d: number) => {
		const metaId = n.stableId && (!usedIds || usedIds.has(n.stableId)) ? n.stableId : undefined;
		const meta = formatNodeMeta(metaId, undefined, n.size);
		lines.push(`${'\t'.repeat(d)}- ${n.text}${meta}`.trimEnd());
		n.children.forEach((c) => walk(c, d + 1));
	};
	nodes.forEach((n) => walk(n, depth));
	return lines.join('\n');
}

export function serializeDoc(doc: MindDoc): string {
	const parts: string[] = [];
	if (doc.frontmatter) parts.push(doc.frontmatter, '');

	const usedIds = new Set<string>();
	for (const link of doc.links) {
		usedIds.add(link.from);
		usedIds.add(link.to);
	}

	const roots = doc.roots.length ? doc.roots : [createNode('Untitled')];
	roots.forEach((root, idx) => {
		if (idx > 0) parts.push('');
		const metaId = root.stableId && usedIds.has(root.stableId) ? root.stableId : undefined;
		const meta = formatNodeMeta(metaId, root.pos, root.size);
		parts.push(`# ${root.text.trim() || 'Untitled'}${meta}`);
		const list = toMarkdownList(root.children, 0, usedIds);
		if (list) parts.push('', list);
	});

	if (doc.floating.length) {
		parts.push('', '## Floating', '');
		for (const f of doc.floating) {
			const meta = formatNodeMeta(f.stableId, { x: f.x, y: f.y }, f.size);
			parts.push(`- ${f.text}${meta}`.trimEnd());
		}
	}

	if (doc.extra) parts.push('', doc.extra);

	if (doc.links.length) {
		const linkLines = doc.links.map((l) => {
			let line = `${l.from} -> ${l.to}`;
			if (l.label) line += ` : "${escapeLabel(l.label)}"`;
			if (l.bend && (Math.round(l.bend.dx) !== 0 || Math.round(l.bend.dy) !== 0)) {
				line += ` @bend=${Math.round(l.bend.dx)},${Math.round(l.bend.dy)}`;
			}
			return line;
		});
		parts.push('', `<!-- mm:links\n${linkLines.join('\n')}\n-->`);
	}

	return parts.join('\n') + '\n';
}

/** Parse pasted text (a Markdown list or plain lines) into new nodes. */
export function parseFragment(text: string): MindNode[] {
	const root = createNode();
	const list = new ListBuilder(root);
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const m = LIST_RE.exec(line);
		if (m) list.add(indentWidth(m[1]), (m[2] ?? '').trim());
		else list.add(indentWidth(/^[ \t]*/.exec(line)![0]), line.trim().replace(/^#+\s+/, ''));
	}
	return root.children;
}

export function cloneTree(node: MindNode): MindNode {
	return {
		id: node.id,
		text: node.text,
		collapsed: node.collapsed,
		...(node.stableId ? { stableId: node.stableId } : {}),
		...(node.pos ? { pos: { ...node.pos } } : {}),
		...(node.size ? { size: node.size } : {}),
		children: node.children.map(cloneTree),
	};
}

export function cloneFloating(list: FloatingNode[]): FloatingNode[] {
	return list.map((f) => ({ ...f }));
}

export function cloneLinks(list: MindLink[]): MindLink[] {
	return list.map((l) => ({ ...l, ...(l.bend ? { bend: { ...l.bend } } : {}) }));
}

/** Keep ids (and fold state) stable across re-parses so the view can animate the diff. */
export function reuseIds(prev: MindNode, next: MindNode): void {
	next.id = prev.id;
	next.collapsed = prev.collapsed;
	const n = Math.min(prev.children.length, next.children.length);
	for (let i = 0; i < n; i++) reuseIds(prev.children[i], next.children[i]);
}

export function reuseDocIds(prev: MindDoc, next: MindDoc): void {
	const n = Math.min(prev.roots.length, next.roots.length);
	for (let i = 0; i < n; i++) reuseIds(prev.roots[i], next.roots[i]);

	const prevFloatByStable = new Map(prev.floating.map((f) => [f.stableId, f]));
	for (const f of next.floating) {
		const old = prevFloatByStable.get(f.stableId);
		if (old) f.id = old.id;
	}

	const prevLinks = new Map(prev.links.map((l) => [`${l.from}->${l.to}`, l]));
	for (const l of next.links) {
		const old = prevLinks.get(`${l.from}->${l.to}`);
		if (old) l.id = old.id;
	}
}

export function countDescendants(node: MindNode): number {
	let n = 0;
	for (const c of node.children) n += 1 + countDescendants(c);
	return n;
}
