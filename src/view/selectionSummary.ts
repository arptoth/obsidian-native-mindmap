import type { DocumentStore } from './documentStore';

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
