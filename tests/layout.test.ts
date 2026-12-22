import { describe, expect, it } from 'bun:test';
import {
	expandGapsForObstacles,
	layoutForest,
	layoutTree,
	normalizeLayout,
	type Obstacle,
	type Size,
	type TreeNode,
} from '../src/layout';

function node(id: string, children: TreeNode[] = [], pos?: { x: number; y: number }): TreeNode {
	return pos ? { id, children, pos } : { id, children };
}

const fixedSize = (w = 100, h = 40) => (_id: string): Size => ({ w, h });

describe('normalizeLayout', () => {
	it('maps legacy and valid layout names properly', () => {
		expect(normalizeLayout('mindmap')).toBe('mindmap');
		expect(normalizeLayout('logic')).toBe('logic');
		expect(normalizeLayout('timeline')).toBe('timeline');
		expect(normalizeLayout('balanced')).toBe('mindmap');
		expect(normalizeLayout('right')).toBe('logic');
		expect(normalizeLayout('left')).toBe('logic');
	});

	it('falls back on unknown values', () => {
		expect(normalizeLayout('unknown')).toBe('mindmap');
		expect(normalizeLayout(null, 'timeline')).toBe('timeline');
		expect(normalizeLayout(undefined, 'logic')).toBe('logic');
	});
});

describe('layoutTree', () => {
	it('balances first-level branches across right and left in mindmap mode', () => {
		const root = node('r', [
			node('c1', [node('c1a'), node('c1b')]),
			node('c2'),
			node('c3'),
			node('c4'),
		]);

		const placed = layoutTree(root, fixedSize(100, 40), { mode: 'mindmap', hGap: 50, vGap: 20 });
		const pr = placed.get('r')!;
		expect(pr.x).toBe(-50);
		expect(pr.y).toBe(0);
		expect(pr.depth).toBe(0);
		expect(pr.branch).toBe(-1);

		// c1 has height ~106 (2 children), c2/c3/c4 have 40 each -> total 226.
		// Split at s=1 puts c1 on right (106) and c2,c3,c4 on left (120) -> diff 14.
		expect(placed.get('c1')!.side).toBe(1);
		expect(placed.get('c1')!.x).toBeGreaterThan(pr.x + pr.w);
		expect(placed.get('c1')!.fromSide).toBe('right');
		expect(placed.get('c1')!.toSide).toBe('left');
		expect(placed.get('c1a')!.side).toBe(1);
		expect(placed.get('c1a')!.depth).toBe(2);

		for (const id of ['c2', 'c3', 'c4']) {
			const p = placed.get(id)!;
			expect(p.side).toBe(-1);
			expect(p.x + p.w).toBeLessThan(pr.x);
			expect(p.fromSide).toBe('left');
			expect(p.toSide).toBe('right');
		}
	});

	it('places all branches to the right in logic mode', () => {
		const root = node('r', [node('a', [node('a1')]), node('b'), node('c')]);
		const placed = layoutTree(root, fixedSize(100, 40), { mode: 'logic', hGap: 40, vGap: 16 });
		const pr = placed.get('r')!;

		for (const id of ['a', 'b', 'c', 'a1']) {
			const p = placed.get(id)!;
			expect(p.side).toBe(1);
			expect(p.x).toBeGreaterThan(pr.x + pr.w);
		}
		expect(placed.get('a')!.y).toBeLessThan(placed.get('b')!.y);
		expect(placed.get('b')!.y).toBeLessThan(placed.get('c')!.y);
		expect(placed.get('a1')!.x).toBeGreaterThan(placed.get('a')!.x + placed.get('a')!.w);
	});

	it('lays out spine left-to-right with alternating down/up details in timeline mode', () => {
		const root = node('r', [
			node('e0', [node('d0a'), node('d0b')]),
			node('e1', [node('d1a'), node('d1b')]),
			node('e2'),
		]);

		const placed = layoutTree(root, fixedSize(100, 40), { mode: 'timeline', hGap: 40, vGap: 20 });
		const e0 = placed.get('e0')!;
		const e1 = placed.get('e1')!;
		const e2 = placed.get('e2')!;

		// Spine events lie along y = 0, chained left -> right.
		expect(e0.y).toBe(0);
		expect(e1.y).toBe(0);
		expect(e2.y).toBe(0);
		expect(e0.edgeFrom).toBeUndefined();
		expect(e1.edgeFrom).toBe('e0');
		expect(e2.edgeFrom).toBe('e1');
		expect(e1.x).toBeGreaterThan(e0.x + e0.w);
		expect(e2.x).toBeGreaterThan(e1.x + e1.w);

		// Even event (i = 0) details hang below (y > 0, fromSide = 'bottom').
		const d0a = placed.get('d0a')!;
		const d0b = placed.get('d0b')!;
		expect(d0a.y).toBeGreaterThan(0);
		expect(d0b.y).toBeGreaterThan(d0a.y);
		expect(d0a.fromSide).toBe('bottom');
		expect(d0a.toSide).toBe('left');

		// Odd event (i = 1) details hang above (y < 0, fromSide = 'top'), reading top->bottom.
		const d1a = placed.get('d1a')!;
		const d1b = placed.get('d1b')!;
		expect(d1a.y).toBeLessThan(0);
		expect(d1b.y).toBeLessThan(0);
		expect(d1a.y).toBeLessThan(d1b.y);
		expect(d1a.fromSide).toBe('top');
		expect(d1a.toSide).toBe('left');
	});

	it('respects kids filter for folded branches', () => {
		const root = node('r', [node('folded', [node('hidden1'), node('hidden2')]), node('open', [node('shown')])]);
		const placed = layoutTree(root, fixedSize(100, 40), {
			mode: 'logic',
			hGap: 40,
			vGap: 20,
			kids: (n) => (n.id === 'folded' ? [] : n.children),
		});

		expect(placed.has('folded')).toBe(true);
		expect(placed.has('hidden1')).toBe(false);
		expect(placed.has('hidden2')).toBe(false);
		expect(placed.has('open')).toBe(true);
		expect(placed.has('shown')).toBe(true);
	});
});

describe('layoutForest', () => {
	it('returns an empty map for empty roots', () => {
		expect(layoutForest([], fixedSize(), { mode: 'mindmap', hGap: 40, vGap: 20 }).size).toBe(0);
	});

	it('auto-stacks multiple trees side by side with treeGap and honors manual root.pos', () => {
		const t1 = node('r1', [node('r1a')]);
		const t2 = node('r2', [node('r2a')]);
		const tManual = node('rm', [node('rma')], { x: 500, y: -300 });

		const placed = layoutForest([t1, t2, tManual], fixedSize(100, 40), { mode: 'logic', hGap: 40, vGap: 20 }, 120);

		const r1 = placed.get('r1')!;
		const r1a = placed.get('r1a')!;
		const r2 = placed.get('r2')!;
		const rm = placed.get('rm')!;
		const rma = placed.get('rma')!;

		// First auto tree centered at x = -50, right edge of r1a is r1a.x + r1a.w.
		const t1MaxX = r1a.x + r1a.w;
		expect(r2.x).toBe(t1MaxX + 120);
		expect(r2.y).toBe(0);

		// Manual root placed with center at (500, -300) -> x = 500 - 50 = 450.
		expect(rm.x).toBe(450);
		expect(rm.y).toBe(-300);
		expect(rma.y).toBe(-300);
		expect(rma.x).toBeGreaterThan(rm.x + rm.w);
	});
});

describe('expandGapsForObstacles', () => {
	const baseOpt = { mode: 'logic' as const, hGap: 40, vGap: 20 };

	it('is a no-op in timeline mode or when obstacles list is empty', () => {
		const root = node('r', [node('a'), node('b')]);
		const base = layoutTree(root, fixedSize(100, 40), { mode: 'timeline', hGap: 40, vGap: 20 });
		const obs: Obstacle = { id: 'o1', x: 100, y: 0, w: 60, h: 60 };

		const resTimeline = expandGapsForObstacles([root], base, [obs], { mode: 'timeline' });
		expect(resTimeline.activeIds.size).toBe(0);
		expect(resTimeline.signature).toBe('');
		expect(resTimeline.layout.get('a')).toEqual(base.get('a'));

		const resEmpty = expandGapsForObstacles([root], base, [], { mode: 'logic' });
		expect(resEmpty.activeIds.size).toBe(0);
		expect(resEmpty.signature).toBe('');
	});

	it('expands the vertical gap between siblings around an overlapping obstacle without mutating baseLayout', () => {
		const root = node('r', [node('a'), node('b'), node('c')]);
		const base = layoutTree(root, fixedSize(100, 40), baseOpt);
		const pa = base.get('a')!;
		const pb = base.get('b')!;

		// Place an obstacle right between a and b horizontally aligned with them.
		const midY = (pa.y + pb.y) / 2;
		const obs: Obstacle = { id: 'o1', x: pa.x + 10, y: midY, w: 80, h: 80 };

		const res = expandGapsForObstacles([root], base, [obs], { mode: 'logic', gapPadding: 16 });
		expect(res.activeIds.has('o1')).toBe(true);
		expect(res.signature).not.toBe('');

		// Base layout must remain untouched.
		expect(base.get('a')!.y).toBe(pa.y);
		expect(base.get('b')!.y).toBe(pb.y);

		// Expanded layout pushes a upward and b/c downward to clear the obstacle.
		const na = res.layout.get('a')!;
		const nb = res.layout.get('b')!;
		const nc = res.layout.get('c')!;
		expect(na.y).toBeLessThan(pa.y);
		expect(nb.y).toBeGreaterThan(pb.y);
		expect(nc.y).toBeGreaterThan(base.get('c')!.y);

		const obsTop = obs.y - obs.h / 2;
		const obsBot = obs.y + obs.h / 2;
		expect(na.y + na.h / 2).toBeLessThanOrEqual(obsTop);
		expect(nb.y - nb.h / 2).toBeGreaterThanOrEqual(obsBot);
	});

	it('applies hysteresis via prevActiveIds using enterMargin vs exitMargin', () => {
		const root = node('r', [node('a'), node('b')]);
		const base = layoutTree(root, fixedSize(100, 40), baseOpt);
		const pa = base.get('a')!;
		const pb = base.get('b')!;
		const midY = (pa.y + pb.y) / 2;

		// Position obstacle horizontally 10px to the right of sibling right edge:
		// > enterMargin (6) so inactive initially, but < exitMargin (18) so stays active if previously active.
		const obs: Obstacle = { id: 'o-hyst', x: pa.x + pa.w + 10, y: midY, w: 60, h: 40 };

		const cold = expandGapsForObstacles([root], base, [obs], {
			mode: 'logic',
			enterMargin: 6,
			exitMargin: 18,
		});
		expect(cold.activeIds.has('o-hyst')).toBe(false);
		expect(cold.signature).toBe('');

		const warm = expandGapsForObstacles([root], base, [obs], {
			mode: 'logic',
			prevActiveIds: new Set(['o-hyst']),
			enterMargin: 6,
			exitMargin: 18,
		});
		expect(warm.activeIds.has('o-hyst')).toBe(true);
		expect(warm.signature).not.toBe('');
	});

	it('produces a deterministic signature regardless of obstacle input order and handles multiple obstacles', () => {
		const root = node('r', [node('a'), node('b'), node('c'), node('d')]);
		const base = layoutTree(root, fixedSize(100, 40), baseOpt);
		const pa = base.get('a')!;
		const pb = base.get('b')!;
		const pc = base.get('c')!;
		const pd = base.get('d')!;

		const o1: Obstacle = { id: 'obs-1', x: pa.x + 10, y: (pa.y + pb.y) / 2, w: 80, h: 70 };
		const o2: Obstacle = { id: 'obs-2', x: pc.x + 10, y: (pc.y + pd.y) / 2, w: 80, h: 70 };

		const res12 = expandGapsForObstacles([root], base, [o1, o2], { mode: 'logic', gapPadding: 16 });
		const res21 = expandGapsForObstacles([root], base, [o2, o1], { mode: 'logic', gapPadding: 16 });

		expect(res12.activeIds).toEqual(new Set(['obs-1', 'obs-2']));
		expect(res12.signature).toBe(res21.signature);

		// Neither obstacle should overlap any sibling vertically after expansion.
		for (const obs of [o1, o2]) {
			const obsTop = obs.y - obs.h / 2;
			const obsBot = obs.y + obs.h / 2;
			for (const id of ['a', 'b', 'c', 'd']) {
				const p = res12.layout.get(id)!;
				const top = p.y - p.h / 2;
				const bot = p.y + p.h / 2;
				expect(bot <= obsTop || top >= obsBot).toBe(true);
			}
		}
	});
});
