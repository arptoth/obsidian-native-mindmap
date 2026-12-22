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
	/** Preserved unknown metadata tokens from `<!-- mm:... -->`. */
	extraMeta?: string;
}

export interface FloatingNode {
	id: string;
	stableId: string;
	text: string;
	x: number;
	y: number;
	/** Optional S / M / L size preset for floating cards. */
	size?: CardSize;
	/** Preserved unknown metadata tokens from `<!-- mm:... -->`. */
	extraMeta?: string;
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
	extraMeta?: string,
): MindNode {
	return {
		id: uid(),
		text,
		children: [],
		collapsed: false,
		...(stableId ? { stableId } : {}),
		...(pos ? { pos: { x: Math.round(pos.x), y: Math.round(pos.y) } } : {}),
		...(size && size !== 'm' ? { size } : {}),
		...(extraMeta ? { extraMeta } : {}),
	};
}

export function createFloatingNode(
	text: string,
	x: number,
	y: number,
	stableId = shortId('f'),
	size?: CardSize,
	extraMeta?: string,
): FloatingNode {
	return {
		id: uid(),
		stableId,
		text,
		x: Math.round(x),
		y: Math.round(y),
		...(size && size !== 'm' ? { size } : {}),
		...(extraMeta ? { extraMeta } : {}),
	};
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const LIST_RE = /^([ \t]*)(?:[-*+]|\d+[.)])(?:[ \t]+(.*))?$/;
const H1_RE = /^#[ \t]+(.+?)[ \t]*$/;
const FLOATING_HEADING_RE = /^##[ \t]+Floating[ \t]*$/i;
const META_COMMENT_RE = /\s*<!--\s*mm:((?:(?!-->)[\s\S])+?)\s*-->\s*$/;
const LINKS_OPEN_RE = /^[ \t]*<!--\s*mm:links(?=$|\s|-->)([\s\S]*)$/;
const LINK_LINE_RE =
	/^([A-Za-z0-9_-]+)\s*->\s*([A-Za-z0-9_-]+)(?:\s*:\s*"((?:[^"\\]|\\.)*)")?(?:\s+@bend=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?))?\s*$/;
const META_TOKEN_RE = /(?:[^\s"']+|"[^"]*"|'[^']*')+/g;
const ID_TOKEN_RE = /^id=([A-Za-z0-9_-]+)$/;
const POS_TOKEN_RE = /^pos=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/;
const SIZE_TOKEN_RE = /^size=(s|m|l)$/i;

interface FenceState {
	char: '`' | '~';
	len: number;
}

function matchFenceOpen(line: string): FenceState | null {
	const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
	if (!m) return null;
	const char = m[1][0] as '`' | '~';
	if (char === '`' && m[2].includes('`')) return null;
	return { char, len: m[1].length };
}

function isFenceClose(line: string, fence: FenceState): boolean {
	const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
	if (!m) return false;
	return m[1][0] === fence.char && m[1].length >= fence.len;
}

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
	extraMeta?: string;
}

function extractNodeMeta(raw: string): ParsedMeta {
	const m = META_COMMENT_RE.exec(raw);
	if (!m) return { text: raw.trim() };
	const text = raw.slice(0, m.index).trim();
	const meta = m[1];
	let stableId: string | undefined;
	let pos: { x: number; y: number } | undefined;
	let size: CardSize | undefined;
	const extraTokens: string[] = [];

	const tokens = meta.match(META_TOKEN_RE) ?? [];
	for (const token of tokens) {
		const idMatch = ID_TOKEN_RE.exec(token);
		if (idMatch && !stableId) {
			stableId = idMatch[1];
			continue;
		}
		const posMatch = POS_TOKEN_RE.exec(token);
		if (posMatch && !pos) {
			pos = { x: Number(posMatch[1]), y: Number(posMatch[2]) };
			continue;
		}
		const sizeMatch = SIZE_TOKEN_RE.exec(token);
		if (sizeMatch && !size) {
			const parsed = sizeMatch[1].toLowerCase() as CardSize;
			if (parsed !== 'm') size = parsed;
			continue;
		}
		extraTokens.push(token);
	}

	return {
		text,
		stableId,
		pos,
		size,
		extraMeta: extraTokens.length ? extraTokens.join(' ') : undefined,
	};
}

function formatNodeMeta(
	stableId?: string,
	pos?: { x: number; y: number },
	size?: CardSize,
	extraMeta?: string,
): string {
	const parts: string[] = [];
	if (stableId) parts.push(`id=${stableId}`);
	if (pos) parts.push(`pos=${Math.round(pos.x)},${Math.round(pos.y)}`);
	if (size && size !== 'm') parts.push(`size=${size}`);
	if (extraMeta && extraMeta.trim()) parts.push(extraMeta.trim());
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
		const { text, stableId, size, extraMeta } = extractNodeMeta(rawText);
		const node = createNode(text, stableId, undefined, size, extraMeta);
		parent.children.push(node);
		this.stack.push({ indent, node });
		return node;
	}
}

function parseLinkLine(rawLine: string, links: MindLink[]): void {
	const line = rawLine.trim();
	if (!line) return;
	const m = LINK_LINE_RE.exec(line);
	if (!m) return;
	links.push({
		id: uid(),
		from: m[1],
		to: m[2],
		...(m[3] !== undefined ? { label: unescapeLabel(m[3]) } : {}),
		...(m[4] !== undefined && m[5] !== undefined ? { bend: { dx: Number(m[4]), dy: Number(m[5]) } } : {}),
	});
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
	const roots: MindNode[] = [];
	const floating: FloatingNode[] = [];
	const extra: string[] = [];
	let currentRoot: MindNode | null = null;
	let list: ListBuilder | null = null;
	let inFloating = false;
	let lastNode: MindNode | null = null;
	let lastFloating: FloatingNode | null = null;
	let fence: FenceState | null = null;
	let inLinks = false;

	const ensureDefaultRoot = () => {
		if (!currentRoot) {
			currentRoot = createNode(fallbackTitle);
			roots.push(currentRoot);
			list = new ListBuilder(currentRoot);
		}
	};

	for (const line of body.split(/\r?\n/)) {
		if (fence) {
			extra.push(line);
			if (isFenceClose(line, fence)) fence = null;
			continue;
		}

		if (inLinks) {
			const endIdx = line.indexOf('-->');
			if (endIdx !== -1) {
				parseLinkLine(line.slice(0, endIdx), links);
				inLinks = false;
			} else {
				parseLinkLine(line, links);
			}
			continue;
		}

		const linksOpen = LINKS_OPEN_RE.exec(line);
		if (linksOpen) {
			const rest = linksOpen[1];
			const endIdx = rest.indexOf('-->');
			if (endIdx !== -1) {
				parseLinkLine(rest.slice(0, endIdx), links);
			} else {
				parseLinkLine(rest, links);
				inLinks = true;
			}
			continue;
		}

		const fenceOpen = matchFenceOpen(line);
		if (fenceOpen) {
			fence = fenceOpen;
			inFloating = false;
			lastNode = null;
			lastFloating = null;
			extra.push(line);
			continue;
		}

		const h1 = H1_RE.exec(line);
		if (h1) {
			inFloating = false;
			lastFloating = null;
			lastNode = null;
			const { text, stableId, pos, size, extraMeta } = extractNodeMeta(h1[1]);
			currentRoot = createNode(text, stableId, pos, size, extraMeta);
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
				const { text, stableId, pos, size, extraMeta } = extractNodeMeta((m[2] ?? '').trim());
				const f = createFloatingNode(
					text,
					pos?.x ?? 0,
					pos?.y ?? floating.length * 140,
					stableId ?? shortId('f'),
					size,
					extraMeta,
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
			const { text, stableId, size, extraMeta } = extractNodeMeta(line.trim());
			lastNode.text = `${lastNode.text} ${text}`.trim();
			if (stableId && !lastNode.stableId) lastNode.stableId = stableId;
			if (size && !lastNode.size) lastNode.size = size;
			if (extraMeta) {
				lastNode.extraMeta = lastNode.extraMeta ? `${lastNode.extraMeta} ${extraMeta}` : extraMeta;
			}
			continue;
		}
		if (inFloating && lastFloating && /^[ \t]+\S/.test(line)) {
			const { text, stableId, pos, size, extraMeta } = extractNodeMeta(line.trim());
			lastFloating.text = `${lastFloating.text} ${text}`.trim();
			if (stableId) lastFloating.stableId = stableId;
			if (pos) {
				lastFloating.x = Math.round(pos.x);
				lastFloating.y = Math.round(pos.y);
			}
			if (size) lastFloating.size = size;
			if (extraMeta) {
				lastFloating.extraMeta = lastFloating.extraMeta ? `${lastFloating.extraMeta} ${extraMeta}` : extraMeta;
			}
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
		const meta = formatNodeMeta(metaId, undefined, n.size, n.extraMeta);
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
		const meta = formatNodeMeta(metaId, root.pos, root.size, root.extraMeta);
		parts.push(`# ${root.text.trim() || 'Untitled'}${meta}`);
		const list = toMarkdownList(root.children, 0, usedIds);
		if (list) parts.push('', list);
	});

	if (doc.floating.length) {
		parts.push('', '## Floating', '');
		for (const f of doc.floating) {
			const meta = formatNodeMeta(f.stableId, { x: f.x, y: f.y }, f.size, f.extraMeta);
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

/**
 * Compute the 1-based Markdown line number for every node, floating card, and
 * cross-link in `doc`, mirroring `serializeDoc(doc)` exactly.
 */
export function computeDocLineNumbers(doc: MindDoc): Map<string, number> {
	const lines = new Map<string, number>();
	let lineNum = 1;

	if (doc.frontmatter) {
		lineNum += doc.frontmatter.split(/\r?\n/).length + 1;
	}

	const walkChildren = (nodes: MindNode[]) => {
		for (const n of nodes) {
			lines.set(n.id, lineNum);
			lineNum++;
			if (n.children.length) walkChildren(n.children);
		}
	};

	if (doc.roots.length) {
		doc.roots.forEach((root, idx) => {
			if (idx > 0) lineNum++;
			lines.set(root.id, lineNum);
			lineNum++;
			if (root.children.length) {
				lineNum++;
				walkChildren(root.children);
			}
		});
	} else {
		// serializeDoc emits a fallback `# Untitled` line when roots is empty.
		lineNum++;
	}

	if (doc.floating.length) {
		lineNum += 3; // blank line, `## Floating`, blank line
		for (const f of doc.floating) {
			lines.set(f.id, lineNum);
			lineNum++;
		}
	}

	if (doc.extra) {
		lineNum += 1 + doc.extra.split(/\r?\n/).length;
	}

	if (doc.links.length) {
		lineNum += 2; // blank line, `<!-- mm:links`
		for (const l of doc.links) {
			lines.set(l.id, lineNum);
			lineNum++;
		}
	}

	return lines;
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
		...(node.extraMeta ? { extraMeta: node.extraMeta } : {}),
		children: node.children.map(cloneTree),
	};
}

export function cloneFloating(list: FloatingNode[]): FloatingNode[] {
	return list.map((f) => ({ ...f }));
}

export function cloneLinks(list: MindLink[]): MindLink[] {
	return list.map((l) => ({ ...l, ...(l.bend ? { bend: { ...l.bend } } : {}) }));
}

function normalizeMatchText(text: string): string {
	return text.trim().replace(/\s+/g, ' ');
}

function reuseSiblingLists(prevList: MindNode[], nextList: MindNode[]): void {
	const usedPrev = new Set<number>();
	const matched = new Array<number>(nextList.length).fill(-1);

	// (a) Match by stableId first
	const prevByStable = new Map<string, number[]>();
	prevList.forEach((node, idx) => {
		if (!node.stableId) return;
		const list = prevByStable.get(node.stableId);
		if (list) list.push(idx);
		else prevByStable.set(node.stableId, [idx]);
	});
	nextList.forEach((node, nextIdx) => {
		if (!node.stableId) return;
		const candidates = prevByStable.get(node.stableId);
		if (!candidates) return;
		const prevIdx = candidates.find((idx) => !usedPrev.has(idx));
		if (prevIdx !== undefined) {
			matched[nextIdx] = prevIdx;
			usedPrev.add(prevIdx);
		}
	});

	// (b) Match remaining by exact normalized text (closest unused match)
	const prevByText = new Map<string, number[]>();
	prevList.forEach((node, idx) => {
		if (usedPrev.has(idx)) return;
		const key = normalizeMatchText(node.text);
		const list = prevByText.get(key);
		if (list) list.push(idx);
		else prevByText.set(key, [idx]);
	});
	nextList.forEach((node, nextIdx) => {
		if (matched[nextIdx] !== -1) return;
		const key = normalizeMatchText(node.text);
		const candidates = prevByText.get(key);
		if (!candidates) return;
		let bestIdx = -1;
		let bestDist = Infinity;
		for (const prevIdx of candidates) {
			if (usedPrev.has(prevIdx)) continue;
			const dist = Math.abs(prevIdx - nextIdx);
			if (dist < bestDist) {
				bestDist = dist;
				bestIdx = prevIdx;
			}
		}
		if (bestIdx !== -1) {
			matched[nextIdx] = bestIdx;
			usedPrev.add(bestIdx);
		}
	});

	// (c) Positional index fallback for remaining unmatched nodes
	nextList.forEach((_, nextIdx) => {
		if (matched[nextIdx] !== -1) return;
		if (nextIdx < prevList.length && !usedPrev.has(nextIdx)) {
			matched[nextIdx] = nextIdx;
			usedPrev.add(nextIdx);
		}
	});

	for (let nextIdx = 0; nextIdx < nextList.length; nextIdx++) {
		const prevIdx = matched[nextIdx];
		if (prevIdx !== -1) reuseIds(prevList[prevIdx], nextList[nextIdx]);
	}
}

/** Keep ids (and fold state) stable across re-parses so the view can animate the diff. */
export function reuseIds(prev: MindNode, next: MindNode): void {
	next.id = prev.id;
	next.collapsed = prev.collapsed;
	reuseSiblingLists(prev.children, next.children);
}

export function reuseDocIds(prev: MindDoc, next: MindDoc): void {
	reuseSiblingLists(prev.roots, next.roots);

	const prevFloatByStable = new Map(prev.floating.map((f) => [f.stableId, f]));
	for (const f of next.floating) {
		const old = prevFloatByStable.get(f.stableId);
		if (old) f.id = old.id;
	}

	const usedLinks = new Set<number>();
	const nextLinkMatched = new Array<boolean>(next.links.length).fill(false);

	// First pass: match by from->to:label
	const prevByExact = new Map<string, number[]>();
	prev.links.forEach((l, idx) => {
		const key = `${l.from}->${l.to}:${l.label ?? ''}`;
		const list = prevByExact.get(key);
		if (list) list.push(idx);
		else prevByExact.set(key, [idx]);
	});
	next.links.forEach((l, nextIdx) => {
		const key = `${l.from}->${l.to}:${l.label ?? ''}`;
		const candidates = prevByExact.get(key);
		if (!candidates) return;
		const prevIdx = candidates.find((idx) => !usedLinks.has(idx));
		if (prevIdx !== undefined) {
			l.id = prev.links[prevIdx].id;
			usedLinks.add(prevIdx);
			nextLinkMatched[nextIdx] = true;
		}
	});

	// Second pass: match remaining by from->to
	const prevByEndpoints = new Map<string, number[]>();
	prev.links.forEach((l, idx) => {
		if (usedLinks.has(idx)) return;
		const key = `${l.from}->${l.to}`;
		const list = prevByEndpoints.get(key);
		if (list) list.push(idx);
		else prevByEndpoints.set(key, [idx]);
	});
	next.links.forEach((l, nextIdx) => {
		if (nextLinkMatched[nextIdx]) return;
		const key = `${l.from}->${l.to}`;
		const candidates = prevByEndpoints.get(key);
		if (!candidates) return;
		const prevIdx = candidates.find((idx) => !usedLinks.has(idx));
		if (prevIdx !== undefined) {
			l.id = prev.links[prevIdx].id;
			usedLinks.add(prevIdx);
			nextLinkMatched[nextIdx] = true;
		}
	});
}

export function countDescendants(node: MindNode): number {
	let n = 0;
	for (const c of node.children) n += 1 + countDescendants(c);
	return n;
}
