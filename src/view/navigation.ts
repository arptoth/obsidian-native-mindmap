import type { LayoutMode, Placed } from '../layout';
import type { MindNode } from '../model';
import type { DropTarget, Point } from './types';

export type NavDirection = 'left' | 'right' | 'up' | 'down';

/** Closest topic in a direction, favoring alignment over distance. */
export function nearestInDirection(
	id: string,
	p: Placed,
	dir: NavDirection,
	layout: Map<string, Placed>,
): string | undefined {
	const [ux, uy] = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }[dir];
	const cx = p.x + p.w / 2;
	let best = Infinity;
	let target: string | undefined;
	for (const [cid, c] of layout) {
		if (cid === id) continue;
		const dx = c.x + c.w / 2 - cx;
		const dy = c.y - p.y;
		const along = dx * ux + dy * uy;
		if (along <= 1) continue;
		const across = Math.abs(dx * uy - dy * ux);
		const score = along + across * 2.5;
		if (score < best) {
			best = score;
			target = cid;
		}
	}
	return target;
}

export function resolveNavigationTarget(
	id: string,
	dir: NavDirection,
	mode: LayoutMode,
	layout: Map<string, Placed>,
	nodes: Map<string, MindNode>,
	parents: Map<string, MindNode | null>,
): { target?: string; expandCollapsed?: boolean } {
	const p = layout.get(id);
	const node = nodes.get(id);
	if (!p || !node) return {};

	if (mode === 'timeline') {
		return { target: nearestInDirection(id, p, dir, layout) };
	}

	if (dir === 'left' || dir === 'right') {
		const side = dir === 'right' ? 1 : -1;
		if (p.depth > 0 && p.side !== side) {
			return { target: parents.get(id)?.id };
		}
		if (node.collapsed && node.children.length) {
			return { expandCollapsed: true };
		}
		let best = Infinity;
		let target: string | undefined;
		for (const c of node.children) {
			const cp = layout.get(c.id);
			if (!cp || cp.side !== side) continue;
			const d = Math.abs(cp.y - p.y);
			if (d < best) {
				best = d;
				target = c.id;
			}
		}
		return { target };
	}

	if (p.depth === 0) return {};
	const up = dir === 'up';
	let best = Infinity;
	let target: string | undefined;
	for (const [cid, c] of layout) {
		if (cid === id || c.side !== p.side || c.depth === 0) continue;
		const dy = up ? p.y - c.y : c.y - p.y;
		if (dy <= 1) continue;
		const d = dy + Math.abs(c.depth - p.depth) * 10000 + Math.abs(c.x - p.x) * 0.2;
		if (d < best) {
			best = d;
			target = cid;
		}
	}
	return { target };
}

export function findDropTarget(
	w: Point,
	exclude: Set<string>,
	layout: Map<string, Placed>,
	isFloating: (id: string) => boolean,
): DropTarget | null {
	let best: DropTarget | null = null;
	let bestDist = Infinity;
	for (const [id, p] of layout) {
		if (exclude.has(id) || isFloating(id)) continue;
		const top = p.y - p.h / 2;
		const bottom = p.y + p.h / 2;
		if (w.x >= p.x - 6 && w.x <= p.x + p.w + 6 && w.y >= top - 6 && w.y <= bottom + 6) {
			if (p.depth === 0) return { id, mode: 'inside' };
			const r = (w.y - top) / p.h;
			return { id, mode: r < 0.3 ? 'before' : r > 0.7 ? 'after' : 'inside' };
		}
		const dir = p.depth === 0 ? (w.x > p.x + p.w / 2 ? 1 : -1) : p.side;
		const outX = dir === 1 ? p.x + p.w : p.x;
		const dx = (w.x - outX) * dir;
		const dy = Math.abs(w.y - p.y);
		if (dx > 0 && dx < 140 && dy < p.h / 2 + 24) {
			const dist = dx + dy * 2;
			if (dist < bestDist) {
				bestDist = dist;
				best = { id, mode: 'inside' };
			}
		}
	}
	return best;
}
