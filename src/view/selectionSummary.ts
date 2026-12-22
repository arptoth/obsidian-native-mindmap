import { computeDocLineNumbers } from '../model';
import type { MindmapSelectionBadge } from '../adapters';
import type { DocumentStore } from './documentStore';

function truncateTooltip(text: string, max = 60): string {
	const clean = text.replace(/<br\s*\/?>/gi, ' ').replace(/\s+/g, ' ').trim();
	if (!clean) return '(empty)';
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Computes a compact line-number badge suffix (e.g. `L14` or `L14-L19`) and tooltip
 * for the currently selected mindmap node(s), floating card(s), or cross-link.
 */
export function formatSelectionBadge(
	store: DocumentStore,
	selection: Set<string>,
	selectedId: string | null,
	selectedLinkId: string | null,
): MindmapSelectionBadge | null {
	const doc = store.doc;
	if (!doc) return null;

	const lineNumbers = computeDocLineNumbers(doc);

	if (selectedLinkId) {
		const link = doc.links.find((l) => l.id === selectedLinkId);
		if (!link) return null;
		const line = lineNumbers.get(link.id);
		if (!line) return null;
		const fromId = store.runtimeIdForStable(link.from);
		const toId = store.runtimeIdForStable(link.to);
		const fromText = truncateTooltip(fromId ? (store.getNodeText(fromId) ?? link.from) : link.from, 28);
		const toText = truncateTooltip(toId ? (store.getNodeText(toId) ?? link.to) : link.to, 28);
		return {
			suffix: `L${line}`,
			tooltip: `Link: ${fromText} -> ${toText}`,
		};
	}

	const ids = selection.size ? Array.from(selection) : selectedId ? [selectedId] : [];
	if (!ids.length) return null;

	const lines: number[] = [];
	const labels: string[] = [];
	for (const id of ids) {
		const ln = lineNumbers.get(id);
		if (ln !== undefined) lines.push(ln);
		const txt = store.getNodeText(id);
		if (txt !== undefined) labels.push(truncateTooltip(txt, 48));
	}
	if (!lines.length) return null;

	lines.sort((a, b) => a - b);
	const minLine = lines[0];
	const maxLine = lines[lines.length - 1];
	const suffix = minLine === maxLine ? `L${minLine}` : `L${minLine}-L${maxLine}`;
	const tooltip =
		labels.length === 1
			? labels[0]
			: `${labels.length} selected: ${labels.slice(0, 3).join(', ')}${labels.length > 3 ? '…' : ''}`;

	return { suffix, tooltip };
}

/**
 * Formats a structured text summary of the active selection (cross-link, topics, or floating cards)
 * for external integrations such as pi-agent.
 */
export function formatSelectionSummary(
	store: DocumentStore,
	selection: Set<string>,
	selectedId: string | null,
	selectedLinkId: string | null,
): string {
	const doc = store.doc;
	if (!doc) return '';
	const lines: string[] = [];

	if (selectedLinkId) {
		const link = doc.links.find((l) => l.id === selectedLinkId);
		if (link) {
			const fromId = store.runtimeIdForStable(link.from);
			const toId = store.runtimeIdForStable(link.to);
			const fromText = fromId ? (store.getNodeText(fromId) ?? link.from) : link.from;
			const toText = toId ? (store.getNodeText(toId) ?? link.to) : link.to;
			lines.push('Selected mindmap cross-link:');
			lines.push(`- From: ${fromText}`);
			lines.push(`- To: ${toText}`);
			if (link.label) lines.push(`- Label: ${link.label}`);
			return lines.join('\n');
		}
	}

	const ids = selection.size ? Array.from(selection) : selectedId ? [selectedId] : [];
	if (!ids.length) return '';

	const pathOf = (id: string): string[] => {
		const chain: string[] = [];
		let cur = store.nodes.get(id);
		while (cur) {
			chain.unshift(cur.text || '(empty)');
			cur = store.parents.get(cur.id) ?? undefined;
		}
		return chain;
	};

	lines.push(ids.length === 1 ? 'Selected mindmap node:' : `Selected mindmap nodes (${ids.length}):`);
	for (const id of ids) {
		const node = store.nodes.get(id);
		if (node) {
			const trail = pathOf(id);
			const isRoot = store.isRootNode(node);
			const prefix = isRoot ? '[Central topic]' : '[Topic]';
			lines.push(`- ${prefix} ${node.text || '(empty)'}`);
			if (trail.length > 1) lines.push(`  - Path: ${trail.join(' > ')}`);
			if (node.children.length > 0) {
				const kids = node.children.map((c) => c.text || '(empty)');
				lines.push(`  - Direct children (${kids.length}): ${kids.join(' | ')}`);
			}
			continue;
		}
		const floating = store.floatings.get(id);
		if (floating) {
			lines.push(`- [Floating card] ${floating.text || '(empty)'}`);
		}
	}
	return lines.join('\n');
}
