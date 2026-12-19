export interface Size {
	w: number;
	h: number;
}

export type Side = 'left' | 'right' | 'top' | 'bottom';

/** x = left edge, y = vertical center (world coordinates). */
export interface Placed {
	x: number;
	y: number;
	w: number;
	h: number;
	depth: number;
	/** Which side of the central topic the branch grows on. */
	side: 1 | -1;
	branch: number;
	/** Sides the edge from the parent leaves / enters (absent on the root). */
	fromSide?: Side;
	toSide?: Side;
	/** Draw the incoming edge from this topic instead of the parent (timeline spine). */
	edgeFrom?: string;
}

export type LayoutMode = 'mindmap' | 'logic' | 'timeline';

export const LAYOUTS: { id: LayoutMode; name: string; icon: string }[] = [
	{ id: 'mindmap', name: 'Mindmap', icon: 'git-fork' },
	{ id: 'logic', name: 'Logic (to the right)', icon: 'list-tree' },
	{ id: 'timeline', name: 'Timeline', icon: 'git-commit-horizontal' },
];

export function normalizeLayout(v: unknown, fallback: LayoutMode = 'mindmap'): LayoutMode {
	if (v === 'balanced') return 'mindmap';
	if (v === 'right' || v === 'left') return 'logic';
	return v === 'mindmap' || v === 'logic' || v === 'timeline' ? v : fallback;
}

export interface TreeNode {
	id: string;
	children: TreeNode[];
	pos?: { x: number; y: number };
}

export interface LayoutOptions {
	mode: LayoutMode;
	hGap: number;
	vGap: number;
	/** Children to lay out for a node (lets callers hide folded branches). */
	kids?: (n: TreeNode) => TreeNode[];
}

/**
 * Tree layout for the three modes. The central topic is centered on (0, 0).
 * - mindmap: first-level branches split left/right so both sides balance
 * - logic: everything grows to the right
 * - timeline: first-level topics are chained left→right along an axis; their
 *   details hang alternately above and below each event
 */
export function layoutTree<T extends TreeNode>(
	root: T,
	size: (id: string) => Size,
	opt: LayoutOptions,
): Map<string, Placed> {
	const out = new Map<string, Placed>();
	const heights = new Map<string, number>();
	const kids = (n: TreeNode) => (opt.kids ? opt.kids(n) : n.children);
	const vGap = (depth: number) => (depth === 0 ? opt.vGap * 2 : depth === 1 ? opt.vGap * 1.3 : opt.vGap);
	const hGap = (depth: number) => (depth === 0 ? opt.hGap * 1.4 : opt.hGap);

	const measure = (n: TreeNode, depth: number): number => {
		let total = 0;
		kids(n).forEach((c, i) => {
			total += measure(c, depth + 1) + (i ? vGap(depth) : 0);
		});
		const h = Math.max(size(n.id).h, total);
		heights.set(n.id, h);
		return h;
	};
	const subtreeRight = (n: TreeNode): number => {
		const p = out.get(n.id);
		let r = p ? p.x + p.w : -Infinity;
		for (const c of kids(n)) r = Math.max(r, subtreeRight(c));
		return r;
	};
	const stackHeight = (list: TreeNode[], depth: number) =>
		list.reduce((acc, c, i) => acc + heights.get(c.id)! + (i ? vGap(depth) : 0), 0);

	const placeChildren = (
		target: Map<string, Placed>,
		list: TreeNode[],
		px: number,
		pw: number,
		cy: number,
		side: 1 | -1,
		depth: number,
		branchOf: (c: TreeNode) => number,
	) => {
		let y = cy - stackHeight(list, depth) / 2;
		for (const c of list) {
			const h = heights.get(c.id)!;
			const s = size(c.id);
			const x = side === 1 ? px + pw + hGap(depth) : px - hGap(depth) - s.w;
			place(target, c, x, y + h / 2, side, depth + 1, branchOf(c));
			y += h + vGap(depth);
		}
	};

	const place = (
		target: Map<string, Placed>,
		n: TreeNode,
		x: number,
		y: number,
		side: 1 | -1,
		depth: number,
		branch: number,
	) => {
		const s = size(n.id);
		target.set(n.id, {
			x,
			y,
			w: s.w,
			h: s.h,
			depth,
			side,
			branch,
			fromSide: side === 1 ? 'right' : 'left',
			toSide: side === 1 ? 'left' : 'right',
		});
		placeChildren(target, kids(n), x, s.w, y, side, depth, () => branch);
	};

	const rs = size(root.id);
	const rx = -rs.w / 2;
	out.set(root.id, { x: rx, y: 0, w: rs.w, h: rs.h, depth: 0, side: 1, branch: -1 });
	const ch = kids(root);
	ch.forEach((c) => measure(c, 1));
	const branchOf = (c: TreeNode) => ch.indexOf(c);

	if (opt.mode === 'timeline') {
		const indent = 36;
		let x = rx + rs.w + hGap(0);
		ch.forEach((ev, i) => {
			const es = size(ev.id);
			out.set(ev.id, {
				x,
				y: 0,
				w: es.w,
				h: es.h,
				depth: 1,
				side: 1,
				branch: i,
				fromSide: 'right',
				toSide: 'left',
				edgeFrom: i ? ch[i - 1].id : undefined,
			});
			// Details stack away from the axis, reading top→bottom on both sides.
			const up = i % 2 === 1;
			const details = kids(ev);
			const dx = x + es.w / 2 + indent;
			let cursor = up ? -es.h / 2 - opt.vGap * 1.5 : es.h / 2 + opt.vGap * 1.5;
			let right = x + es.w;
			for (const d of up ? [...details].reverse() : details) {
				const h = heights.get(d.id)!;
				const cy = up ? cursor - h / 2 : cursor + h / 2;
				place(out, d, dx, cy, 1, 2, i);
				const p = out.get(d.id)!;
				p.fromSide = up ? 'top' : 'bottom';
				p.toSide = 'left';
				right = Math.max(right, subtreeRight(d));
				cursor = up ? cursor - h - opt.vGap : cursor + h + opt.vGap;
			}
			x = right + hGap(0);
		});
		return out;
	}

	let right = ch;
	let left: TreeNode[] = [];
	if (opt.mode === 'mindmap' && ch.length > 1) {
		const total = ch.reduce((a, c) => a + heights.get(c.id)!, 0);
		let best = 1;
		let bestDiff = Infinity;
		let acc = 0;
		for (let s = 1; s <= ch.length; s++) {
			acc += heights.get(ch[s - 1].id)!;
			const diff = Math.abs(2 * acc - total);
			if (diff < bestDiff) {
				best = s;
				bestDiff = diff;
			}
		}
		right = ch.slice(0, best);
		left = ch.slice(best);
	}
	placeChildren(out, right, rx, rs.w, 0, 1, 0, branchOf);
	placeChildren(out, left, rx, rs.w, 0, -1, 0, branchOf);
	return out;
}

/**
 * Lay out multiple independent trees side by side, preserving each tree's own
 * internal layout. Any tree whose root has an explicit manual `pos` is placed
 * with its root center at `(pos.x, pos.y)` instead of auto-stacking.
 */
export function layoutForest<T extends TreeNode>(
	roots: T[],
	size: (id: string) => Size,
	opt: LayoutOptions,
	treeGap = 140,
): Map<string, Placed> {
	if (roots.length === 0) return new Map();

	const out = new Map<string, Placed>();
	let cursorX = 0;
	let autoPlacedCount = 0;

	roots.forEach((root) => {
		const single = layoutTree(root, size, opt);
		let minX = Infinity;
		let maxX = -Infinity;
		for (const p of single.values()) {
			minX = Math.min(minX, p.x);
			maxX = Math.max(maxX, p.x + p.w);
		}
		if (minX === Infinity) return;
		if (root.pos) {
			const dx = root.pos.x;
			const dy = root.pos.y;
			for (const [id, p] of single) {
				out.set(id, { ...p, x: p.x + dx, y: p.y + dy });
			}
			cursorX = Math.max(cursorX, maxX + dx + treeGap);
		} else {
			const shiftX = autoPlacedCount === 0 ? 0 : cursorX - minX;
			for (const [id, p] of single) {
				out.set(id, { ...p, x: p.x + shiftX });
			}
			cursorX = Math.max(cursorX, maxX + shiftX + treeGap);
			autoPlacedCount++;
		}
	});

	return out;
}

export interface Obstacle {
	id: string;
	/** Left edge in world coordinates. */
	x: number;
	/** Vertical center in world coordinates. */
	y: number;
	w: number;
	h: number;
}

export interface ObstacleExpansionResult {
	layout: Map<string, Placed>;
	/** Set of obstacle IDs currently active (overlapping a tree), for hysteresis on the next frame. */
	activeIds: Set<string>;
	/** Deterministic signature of active gap assignments, used to detect when the tree needs an animated relayout during live drag. */
	signature: string;
}

interface SubtreeBounds {
	top: number;
	bottom: number;
}

interface SiblingGroup {
	key: string;
	parentId: string;
	depth: number;
	side: 1 | -1;
	siblings: TreeNode[];
	groupTop: number;
	groupBottom: number;
}

interface AssignedObstacle {
	obs: Obstacle;
	gapIndex: number;
	shiftUp: number;
	shiftDown: number;
}

/**
 * Pure, deterministic two-pass gap expansion around floating obstacles.
 * Overlap detection and slot assignment always run against the unmodified
 * `baseLayout` to prevent oscillation during live drag.
 */
export function expandGapsForObstacles<T extends TreeNode>(
	roots: T[],
	baseLayout: Map<string, Placed>,
	obstacles: Obstacle[],
	opt: {
		mode: LayoutMode;
		kids?: (n: TreeNode) => TreeNode[];
		prevActiveIds?: Set<string>;
		enterMargin?: number;
		exitMargin?: number;
		gapPadding?: number;
	},
): ObstacleExpansionResult {
	const cloneLayout = (): Map<string, Placed> => {
		const copy = new Map<string, Placed>();
		for (const [id, p] of baseLayout) copy.set(id, { ...p });
		return copy;
	};

	if (obstacles.length === 0 || opt.mode === 'timeline') {
		return { layout: cloneLayout(), activeIds: new Set(), signature: '' };
	}

	const enterMargin = opt.enterMargin ?? 6;
	const exitMargin = opt.exitMargin ?? 18;
	const gapPadding = opt.gapPadding ?? 16;
	const kids = (n: TreeNode) => (opt.kids ? opt.kids(n) : n.children);

	// Pass 1: compute unmodified subtree bounds and collect sibling groups from baseLayout.
	const baseSubtree = new Map<string, SubtreeBounds>();
	const groups: SiblingGroup[] = [];

	const measureBase = (n: TreeNode): SubtreeBounds | null => {
		const p = baseLayout.get(n.id);
		if (!p) return null;
		let top = p.y - p.h / 2;
		let bottom = p.y + p.h / 2;
		const visibleChildren: TreeNode[] = [];
		for (const c of kids(n)) {
			const cb = measureBase(c);
			if (!cb) continue;
			visibleChildren.push(c);
			if (cb.top < top) top = cb.top;
			if (cb.bottom > bottom) bottom = cb.bottom;
		}
		const bounds = { top, bottom };
		baseSubtree.set(n.id, bounds);

		if (visibleChildren.length > 0) {
			const bySide = new Map<1 | -1, TreeNode[]>();
			for (const c of visibleChildren) {
				const side = baseLayout.get(c.id)!.side;
				let list = bySide.get(side);
				if (!list) {
					list = [];
					bySide.set(side, list);
				}
				list.push(c);
			}
			for (const [side, list] of bySide) {
				list.sort((a, b) => baseLayout.get(a.id)!.y - baseLayout.get(b.id)!.y);
				const first = baseLayout.get(list[0].id)!;
				const last = baseLayout.get(list[list.length - 1].id)!;
				groups.push({
					key: `${n.id}:${side}`,
					parentId: n.id,
					depth: p.depth + 1,
					side,
					siblings: list,
					groupTop: first.y - first.h / 2,
					groupBottom: last.y + last.h / 2,
				});
			}
		}
		return bounds;
	};

	for (const root of roots) measureBase(root);

	// Assign each obstacle to the deepest sibling group it overlaps in baseLayout.
	const activeIds = new Set<string>();
	const assignments = new Map<string, AssignedObstacle[]>();
	const sigParts: string[] = [];
	const halfPad = gapPadding / 2;

	for (const obs of obstacles) {
		const m = opt.prevActiveIds?.has(obs.id) ? exitMargin : enterMargin;
		const obsLeft = obs.x - m;
		const obsRight = obs.x + obs.w + m;
		const obsTop = obs.y - obs.h / 2 - m;
		const obsBottom = obs.y + obs.h / 2 + m;

		let bestGroup: SiblingGroup | null = null;
		let bestDist = Infinity;

		for (const g of groups) {
			if (obsBottom <= g.groupTop || obsTop >= g.groupBottom) continue;
			const horizHit = g.siblings.some((s) => {
				const sp = baseLayout.get(s.id)!;
				return obsRight > sp.x && obsLeft < sp.x + sp.w;
			});
			if (!horizHit) continue;

			const centerDist = Math.abs(obs.y - (g.groupTop + g.groupBottom) / 2);
			if (
				!bestGroup ||
				g.depth > bestGroup.depth ||
				(g.depth === bestGroup.depth && (centerDist < bestDist || (centerDist === bestDist && g.key < bestGroup.key)))
			) {
				bestGroup = g;
				bestDist = centerDist;
			}
		}

		if (!bestGroup) continue;
		activeIds.add(obs.id);

		const sibs = bestGroup.siblings;
		let gapIndex = 0;
		let shiftUp = 0;
		let shiftDown = 0;

		if (sibs.length === 1) {
			const child = baseLayout.get(sibs[0].id)!;
			const sub = baseSubtree.get(sibs[0].id)!;
			if (obs.y <= child.y) {
				gapIndex = 0;
				shiftDown = Math.max(0, obs.y + obs.h / 2 + gapPadding - sub.top);
			} else {
				gapIndex = 1;
				shiftUp = Math.max(0, sub.bottom - (obs.y - obs.h / 2 - gapPadding));
			}
		} else {
			gapIndex = sibs.length;
			for (let i = 0; i < sibs.length; i++) {
				if (baseLayout.get(sibs[i].id)!.y >= obs.y) {
					gapIndex = i;
					break;
				}
			}
			if (gapIndex === 0) {
				const firstTop = baseSubtree.get(sibs[0].id)!.top;
				shiftDown = Math.max(0, obs.y + obs.h / 2 + halfPad - firstTop);
			} else if (gapIndex === sibs.length) {
				const lastBottom = baseSubtree.get(sibs[sibs.length - 1].id)!.bottom;
				shiftUp = Math.max(0, lastBottom - (obs.y - obs.h / 2 - halfPad));
			} else {
				const prevBottom = baseSubtree.get(sibs[gapIndex - 1].id)!.bottom;
				const nextTop = baseSubtree.get(sibs[gapIndex].id)!.top;
				shiftUp = Math.max(0, prevBottom - (obs.y - obs.h / 2 - halfPad));
				shiftDown = Math.max(0, obs.y + obs.h / 2 + halfPad - nextTop);
			}
		}

		let list = assignments.get(bestGroup.key);
		if (!list) {
			list = [];
			assignments.set(bestGroup.key, list);
		}
		list.push({ obs, gapIndex, shiftUp, shiftDown });
		sigParts.push(`${obs.id}:${bestGroup.parentId}:${gapIndex}:${Math.round(shiftUp)}:${Math.round(shiftDown)}`);
	}

	if (activeIds.size === 0) {
		return { layout: cloneLayout(), activeIds, signature: '' };
	}

	// Pass 2: apply shifts and resolve sibling subtree collisions bottom-up.
	const out = cloneLayout();

	const shiftSubtree = (n: TreeNode, dy: number) => {
		if (dy === 0) return;
		const p = out.get(n.id);
		if (!p) return;
		p.y += dy;
		for (const c of kids(n)) shiftSubtree(c, dy);
	};

	const currentSubtreeBounds = (n: TreeNode): SubtreeBounds => {
		const p = out.get(n.id)!;
		let top = p.y - p.h / 2;
		let bottom = p.y + p.h / 2;
		for (const c of kids(n)) {
			if (!out.has(c.id)) continue;
			const cb = currentSubtreeBounds(c);
			if (cb.top < top) top = cb.top;
			if (cb.bottom > bottom) bottom = cb.bottom;
		}
		return { top, bottom };
	};

	// Process deepest sibling groups first so parent groups see expanded child bounds.
	groups.sort((a, b) => b.depth - a.depth || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

	const activeObstacles = obstacles
		.filter((o) => activeIds.has(o.id))
		.sort((a, b) => a.y - b.y || (a.id < b.id ? -1 : 1));

	const separateSiblings = (g: SiblingGroup): boolean => {
		const sibs = g.siblings;
		let moved = false;
		for (let k = 1; k < sibs.length; k++) {
			const prevBase = baseSubtree.get(sibs[k - 1].id)!;
			const nextBase = baseSubtree.get(sibs[k].id)!;
			const minGap = Math.max(0, nextBase.top - prevBase.bottom);
			const prevCur = currentSubtreeBounds(sibs[k - 1]);
			const nextCur = currentSubtreeBounds(sibs[k]);
			const overlap = prevCur.bottom + minGap - nextCur.top;
			if (overlap <= 0) continue;

			const downGrowth = Math.max(0, prevCur.bottom - prevBase.bottom);
			const upGrowth = Math.max(0, nextBase.top - nextCur.top);
			let pushUp = 0;
			let pushDown = 0;
			if (upGrowth > 0 && downGrowth === 0) {
				pushUp = overlap;
			} else if (downGrowth > 0 && upGrowth === 0) {
				pushDown = overlap;
			} else if (upGrowth + downGrowth > 0) {
				pushUp = overlap * (upGrowth / (upGrowth + downGrowth));
				pushDown = overlap - pushUp;
			} else {
				pushUp = overlap / 2;
				pushDown = overlap / 2;
			}

			if (pushUp > 0) {
				for (let j = 0; j < k; j++) shiftSubtree(sibs[j], -pushUp);
			}
			if (pushDown > 0) {
				for (let j = k; j < sibs.length; j++) shiftSubtree(sibs[j], pushDown);
			}
			moved = true;
		}
		return moved;
	};

	const clearGroupObstacles = (g: SiblingGroup, obsList: Obstacle[]): boolean => {
		const sibs = g.siblings;
		let moved = false;
		for (let k = 0; k < sibs.length; k++) {
			const sp = out.get(sibs[k].id)!;
			for (const obs of obsList) {
				if (obs.x + obs.w <= sp.x || obs.x >= sp.x + sp.w) continue;
				const sb = currentSubtreeBounds(sibs[k]);
				const obsTop = obs.y - obs.h / 2 - halfPad;
				const obsBot = obs.y + obs.h / 2 + halfPad;
				if (sb.bottom > obsTop && sb.top < obsBot) {
					const pushDown = obsBot - sb.top;
					for (let j = k; j < sibs.length; j++) shiftSubtree(sibs[j], pushDown);
					moved = true;
				}
			}
		}
		return moved;
	};

	for (const g of groups) {
		const sibs = g.siblings;
		const assigned = assignments.get(g.key);

		if (assigned && assigned.length > 0) {
			const deltas = new Array<number>(sibs.length).fill(0);

			if (sibs.length === 1) {
				let maxDown = 0;
				let maxUp = 0;
				for (const a of assigned) {
					if (a.shiftDown > maxDown) maxDown = a.shiftDown;
					if (a.shiftUp > maxUp) maxUp = a.shiftUp;
				}
				deltas[0] = maxDown >= maxUp ? maxDown : -maxUp;
			} else {
				const byGap = new Map<number, { shiftUp: number; shiftDown: number }>();
				for (const a of assigned) {
					const cur = byGap.get(a.gapIndex);
					if (!cur) {
						byGap.set(a.gapIndex, { shiftUp: a.shiftUp, shiftDown: a.shiftDown });
					} else {
						if (a.shiftUp > cur.shiftUp) cur.shiftUp = a.shiftUp;
						if (a.shiftDown > cur.shiftDown) cur.shiftDown = a.shiftDown;
					}
				}
				for (const [gapIdx, { shiftUp, shiftDown }] of byGap) {
					if (gapIdx === 0) {
						for (let k = 0; k < sibs.length; k++) deltas[k] += shiftDown;
					} else if (gapIdx === sibs.length) {
						for (let k = 0; k < sibs.length; k++) deltas[k] -= shiftUp;
					} else {
						for (let k = 0; k < gapIdx; k++) deltas[k] -= shiftUp;
						for (let k = gapIdx; k < sibs.length; k++) deltas[k] += shiftDown;
					}
				}
			}

			for (let k = 0; k < sibs.length; k++) {
				shiftSubtree(sibs[k], deltas[k]);
			}

			if (assigned.length > 1) {
				const sortedObs = assigned.map((a) => a.obs).sort((a, b) => a.y - b.y || (a.id < b.id ? -1 : 1));
				clearGroupObstacles(g, sortedObs);
			}
		}

		separateSiblings(g);
	}

	// If multiple obstacles caused ancestor separation to nudge a node back into an obstacle, settle in at most 3 passes.
	if (activeObstacles.length > 1) {
		for (let iter = 0; iter < 3; iter++) {
			let changed = false;
			for (const g of groups) {
				if (clearGroupObstacles(g, activeObstacles)) changed = true;
				if (separateSiblings(g)) changed = true;
			}
			if (!changed) break;
		}
	}

	sigParts.sort();
	return { layout: out, activeIds, signature: sigParts.join('|') };
}
