import {
	expandGapsForObstacles,
	layoutForest,
	type LayoutMode,
	type LayoutOptions,
	type Obstacle,
	type Placed,
	type Size,
} from '../layout';
import type { MindDoc, MindNode } from '../model';
import type { DocumentStore } from './documentStore';
import { isPreconditionText } from './editorHelpers';
import { dotPath, edgeAnchor, edgePath, nodeTransform } from './linkGeometry';
import type { NodeView, Visible } from './types';

const SUPPORTS_CSS_D =
	typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('d', 'path("M 0 0")');

export interface LayoutAnimatorHost {
	contentEl: HTMLElement;
	worldEl: HTMLElement;
	edgesEl: SVGSVGElement;
	store: DocumentStore;
	views: Map<string, NodeView>;
	edges: Map<string, SVGPathElement>;
	layoutOptions(): LayoutOptions;
	layoutMode(): LayoutMode;
	avoidFloatingOverlap(): boolean;
	duration(): number;
	branchColor(v: Visible): string;
	removeNodeComponent(nv: NodeView): void;
	renderLinks(): void;
	scheduleTimer(fn: () => void, ms: number): void;
}

export function setSvgPath(path: SVGPathElement, d: string) {
	path.setAttribute('d', d);
	if (SUPPORTS_CSS_D) path.style.setProperty('d', `path("${d}")`);
}

/**
 * Unified layout, obstacle-avoidance, and DOM/SVG transform pipeline.
 * Used for both full animated renders and live-drag incremental updates (floating cards & root dragging).
 */
export class LayoutAnimator {
	layout = new Map<string, Placed>();
	private activeObstacleIds = new Set<string>();
	private lastObstacleSig = '';
	private liveDragLayoutFrame = 0;

	constructor(private host: LayoutAnimatorHost) {}

	reset() {
		this.cancelLiveDrag();
		this.activeObstacleIds.clear();
		this.lastObstacleSig = '';
		this.layout.clear();
	}

	cancelLiveDrag() {
		if (this.liveDragLayoutFrame) {
			cancelAnimationFrame(this.liveDragLayoutFrame);
			this.liveDragLayoutFrame = 0;
		}
	}

	/**
	 * Shared pure calculation of forest layout + floating obstacle gap expansion.
	 */
	computeLayout(
		doc: MindDoc,
		visible: Visible[],
		useCachedSizes = false,
	): { layout: Map<string, Placed>; sizes: Map<string, Size>; signature: string; activeIds: Set<string> } {
		const sizes = new Map<string, Size>();
		for (const v of visible) {
			const nv = this.host.views.get(v.node.id);
			if (!nv) continue;
			const cached = useCachedSizes ? this.layout.get(v.node.id) : undefined;
			sizes.set(v.node.id, cached ? { w: cached.w, h: cached.h } : { w: nv.el.offsetWidth, h: nv.el.offsetHeight });
		}

		const obstacles: Obstacle[] = [];
		for (const f of doc.floating) {
			const nv = this.host.views.get(f.id);
			if (!nv) continue;
			const cached = useCachedSizes ? this.layout.get(f.id) : undefined;
			const w = cached ? cached.w : nv.el.offsetWidth;
			const h = cached ? cached.h : nv.el.offsetHeight;
			sizes.set(f.id, { w, h });
			obstacles.push({ id: f.id, x: f.x - w / 2, y: f.y, w, h });
		}

		const baseLayout = layoutForest(doc.roots, (id) => sizes.get(id) ?? { w: 0, h: 0 }, this.host.layoutOptions());
		let nextLayout: Map<string, Placed>;
		let activeIds = new Set<string>();
		let signature = '';

		if (this.host.avoidFloatingOverlap() && obstacles.length > 0) {
			const expanded = expandGapsForObstacles(doc.roots, baseLayout, obstacles, {
				mode: this.host.layoutMode(),
				kids: (n) => ((n as MindNode).collapsed ? [] : n.children),
				prevActiveIds: this.activeObstacleIds,
			});
			nextLayout = expanded.layout;
			activeIds = expanded.activeIds;
			signature = expanded.signature;
		} else {
			nextLayout = baseLayout;
		}

		for (const obs of obstacles) {
			nextLayout.set(obs.id, { x: obs.x, y: obs.y, w: obs.w, h: obs.h, depth: 0, side: 1, branch: -1 });
		}
		return { layout: nextLayout, sizes, signature, activeIds };
	}

	/**
	 * Lightweight position-only update during root drag (avoids full async render/re-indexing per frame).
	 */
	applyRootDragPositions(doc: MindDoc) {
		const visible = this.host.store.collectVisible(doc.roots);
		const computed = this.computeLayout(doc, visible, true);
		this.activeObstacleIds = computed.activeIds;
		this.lastObstacleSig = computed.signature;
		this.layout = computed.layout;
		this.applyPositionsToDom(doc, visible, computed.layout, true);
		this.host.renderLinks();
	}

	/**
	 * Schedule a live obstacle-avoidance gap update while dragging a floating card.
	 */
	scheduleLiveDragGapUpdate(isFloatingDragActive: () => boolean) {
		if (this.liveDragLayoutFrame) return;
		this.liveDragLayoutFrame = requestAnimationFrame(() => {
			this.liveDragLayoutFrame = 0;
			const doc = this.host.store.doc;
			if (!isFloatingDragActive() || !doc || !this.host.avoidFloatingOverlap()) return;

			const visible = this.host.store.collectVisible(doc.roots);
			const computed = this.computeLayout(doc, visible, true);
			if (computed.signature === this.lastObstacleSig) return;

			this.activeObstacleIds = computed.activeIds;
			this.lastObstacleSig = computed.signature;
			this.layout = computed.layout;
			this.applyPositionsToDom(doc, visible, computed.layout, false);
			this.host.renderLinks();
		});
	}

	private applyPositionsToDom(doc: MindDoc, visible: Visible[], layout: Map<string, Placed>, includeFloating: boolean) {
		for (const v of visible) {
			const id = v.node.id;
			const p = layout.get(id);
			const nv = this.host.views.get(id);
			if (!p || !nv) continue;
			nv.el.style.transform = nodeTransform(p.x, p.y, p.h, 1);
			if (v.depth === 0) continue;
			const path = this.host.edges.get(id);
			const parentId = p.edgeFrom ?? this.host.store.parents.get(id)?.id;
			const parentPlaced = parentId ? layout.get(parentId) : undefined;
			if (path && parentPlaced) {
				const parentBoxed = parentId ? isPreconditionText(this.host.store.getNodeText(parentId) ?? '') : false;
				const childBoxed = isPreconditionText(v.node.text);
				setSvgPath(path, edgePath(parentPlaced, p, parentBoxed, childBoxed));
			}
		}
		if (includeFloating) {
			for (const f of doc.floating) {
				const p = layout.get(f.id);
				const nv = this.host.views.get(f.id);
				if (p && nv) nv.el.style.transform = nodeTransform(p.x, p.y, p.h, 1);
			}
		}
	}

	applyFullLayout(
		doc: MindDoc,
		visible: Visible[],
		created: Set<string>,
		prevParents: Map<string, MindNode | null>,
		anim: boolean,
	) {
		const prevLayout = this.layout;
		const computed = this.computeLayout(doc, visible, false);
		const layout = computed.layout;
		this.activeObstacleIds = computed.activeIds;
		this.lastObstacleSig = computed.signature;
		this.layout = layout;
		this.host.contentEl.toggleClass('mm-no-anim', !anim);

		const originOf = (id: string): Placed | undefined => {
			let cur: MindNode | null | undefined = this.host.store.nodes.get(id);
			while (cur) {
				if (!created.has(cur.id)) return prevLayout.get(cur.id) ?? layout.get(cur.id);
				cur = this.host.store.parents.get(cur.id);
			}
			return undefined;
		};

		// 1. Put entering elements at their start state.
		const enteringEdges: SVGPathElement[] = [];
		for (const v of visible) {
			const id = v.node.id;
			const nv = this.host.views.get(id)!;
			const p = layout.get(id)!;
			nv.el.toggleClass('side-left', p.side === -1);
			if (anim && created.has(id)) {
				const o = originOf(id);
				if (o) {
					nv.el.style.transform = nodeTransform(o.x + o.w / 2 - p.w / 2, o.y, p.h, 0.4);
					nv.el.addClass('mm-from');
				}
			}
			if (v.depth === 0) continue;
			let path = this.host.edges.get(id);
			if (!path) {
				path = this.host.edgesEl.createSvg('path', { cls: ['mm-edge', 'mm-entering'] });
				this.host.edges.set(id, path);
				enteringEdges.push(path);
				const o = anim ? originOf(p.edgeFrom ?? this.host.store.parents.get(id)!.id) : undefined;
				if (o) {
					setSvgPath(path, dotPath(edgeAnchor(o, p.fromSide ?? 'right', true)));
					path.classList.add('mm-from');
				}
			}
			path.dataset.depth = String(Math.min(v.depth, 3));
			path.style.setProperty('--mm-branch', this.host.branchColor(v));
		}

		// 2. Commit start state, then move everything to its target.
		void this.host.worldEl.offsetWidth;
		for (const id of created) this.host.views.get(id)?.el.removeClass('mm-entering', 'mm-from');
		for (const path of enteringEdges) path.classList.remove('mm-entering', 'mm-from');

		this.applyPositionsToDom(doc, visible, layout, true);
		this.host.renderLinks();

		// 3. Animate removed elements back into their closest visible ancestor.
		const visibleIds = new Set(computed.sizes.keys());
		const ancestorOf = (id: string): Placed | undefined => {
			let cur = prevParents.get(id);
			while (cur) {
				if (visibleIds.has(cur.id)) return layout.get(cur.id);
				cur = prevParents.get(cur.id);
			}
			return undefined;
		};
		const dur = this.host.duration() + 60;
		for (const [id, nv] of Array.from(this.host.views)) {
			if (visibleIds.has(id)) continue;
			this.host.views.delete(id);
			const dispose = () => {
				this.host.removeNodeComponent(nv);
				nv.el.remove();
			};
			const prev = prevLayout.get(id);
			const target = ancestorOf(id);
			if (!anim || !prev || !target) {
				dispose();
				continue;
			}
			nv.el.addClass('mm-exiting');
			nv.el.style.transform = nodeTransform(target.x + target.w / 2 - prev.w / 2, target.y, prev.h, 0.4);
			this.host.scheduleTimer(dispose, dur);
		}
		for (const [id, path] of Array.from(this.host.edges)) {
			if (visibleIds.has(id)) continue;
			this.host.edges.delete(id);
			const prev = prevLayout.get(id);
			const target = ancestorOf(id);
			if (!anim || !prev || !target) {
				path.remove();
				continue;
			}
			setSvgPath(path, dotPath(edgeAnchor(target, prev.fromSide ?? 'right', true)));
			path.classList.add('mm-exiting');
			this.host.scheduleTimer(() => path.remove(), dur);
		}

		if (!anim) {
			void this.host.worldEl.offsetWidth;
			this.host.contentEl.removeClass('mm-no-anim');
		}
	}
}
