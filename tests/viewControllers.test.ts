import { describe, expect, it } from 'bun:test';
import { createFloatingNode, createNode, type MindDoc } from '../src/model';
import type { Placed } from '../src/layout';
import { DocumentStore } from '../src/view/documentStore';
import { CameraController } from '../src/view/cameraController';
import {
	boxEdgePoint,
	computeLinkGeometry,
	defaultCurveControl,
	dotPath,
	edgeAnchor,
	edgePath,
	nodeTransform,
} from '../src/view/linkGeometry';
import { findDropTarget, nearestInDirection, resolveNavigationTarget } from '../src/view/navigation';
import {
	PRECONDITION_TEMPLATE,
	imageExtensionForMime,
	isPreconditionText,
	normalizeEditedText,
	toEditorText,
	toggleMarkdownWrap,
} from '../src/view/editorHelpers';
import { formatSelectionBadge, formatSelectionSummary } from '../src/view/selectionSummary';
import './obsidianMock';
const { NodeRenderer } = await import('../src/view/nodeRenderer');

function makeDoc(): MindDoc {
	const root = createNode('Root', 'r1');
	const childA = createNode('Child A', 'a1');
	const childB = createNode('Child B', 'b1');
	const grand = createNode('Grandchild');
	childA.children.push(grand);
	root.children.push(childA, childB);
	const f = createFloatingNode('Float note', 400, 100, 'f1');
	return {
		frontmatter: '---\nmindmap-plugin: basic\n---',
		roots: [root],
		floating: [f],
		links: [{ id: 'l1', from: 'a1', to: 'f1', label: 'relates' }],
		extra: '',
	};
}

describe('DocumentStore', () => {
	it('indexes nodes, floatings, parents, and provides O(1) stableId lookup', () => {
		const store = new DocumentStore();
		const doc = makeDoc();
		store.doc = doc;
		store.reindex();

		const root = doc.roots[0];
		const childA = root.children[0];
		const f = doc.floating[0];

		expect(store.nodes.get(root.id)).toBe(root);
		expect(store.parents.get(childA.id)).toBe(root);
		expect(store.parents.get(root.id)).toBeNull();
		expect(store.runtimeIdForStable('a1')).toBe(childA.id);
		expect(store.runtimeIdForStable('f1')).toBe(f.id);
		expect(store.runtimeIdForStable('missing')).toBeNull();
		expect(store.rootOfNode(childA.children[0].id)).toBe(root);
	});

	it('ensureStableId assigns and indexes a new stableId', () => {
		const store = new DocumentStore();
		const doc = makeDoc();
		store.doc = doc;
		store.reindex();

		const grand = doc.roots[0].children[0].children[0];
		expect(grand.stableId).toBeUndefined();
		const sid = store.ensureStableId(grand.id);
		expect(sid).toBeTruthy();
		expect(store.runtimeIdForStable(sid!)).toBe(grand.id);
	});

	it('supports undo/redo snapshots and prunes orphan links', () => {
		const store = new DocumentStore();
		const doc = makeDoc();
		store.doc = doc;
		store.reindex();

		const childA = doc.roots[0].children[0];
		const snap = store.snapshot(childA.id);
		store.pushUndo(snap);

		doc.roots[0].children.splice(0, 1);
		const nextLink = store.pruneOrphanLinks('l1');
		expect(nextLink).toBeNull();
		expect(doc.links).toHaveLength(0);

		const restored = store.popUndo(null);
		expect(restored?.selected).toBe(childA.id);
		expect(store.doc!.roots[0].children).toHaveLength(2);
		expect(store.doc!.links).toHaveLength(1);
		expect(store.runtimeIdForStable('a1')).toBe(childA.id);

		const redone = store.popRedo(childA.id);
		expect(redone).not.toBeNull();
		expect(store.doc!.roots[0].children).toHaveLength(1);
		expect(store.doc!.links).toHaveLength(0);
	});

	it('collectVisible respects collapsed state', () => {
		const store = new DocumentStore();
		const doc = makeDoc();
		doc.roots[0].children[0].collapsed = true;
		store.doc = doc;
		store.reindex();

		const visible = store.collectVisible();
		expect(visible.map((v) => v.node.text)).toEqual(['Root', 'Child A', 'Child B']);
	});

	it('insertParentNode wraps a non-root node with a precondition parent and refuses roots', () => {
		const store = new DocumentStore();
		const doc = makeDoc();
		store.doc = doc;
		store.reindex();

		const root = doc.roots[0];
		const childA = root.children[0];
		const grand = childA.children[0];

		expect(store.insertParentNode(root.id, PRECONDITION_TEMPLATE)).toBeNull();

		const pre = store.insertParentNode(childA.id, PRECONDITION_TEMPLATE);
		expect(pre).not.toBeNull();
		expect(pre!.text).toBe('**Preconditions:**<br>- [ ] Precondition 1');
		expect(root.children[0]).toBe(pre!);
		expect(pre!.children).toEqual([childA]);
		expect(childA.children).toEqual([grand]);
		expect(store.parents.get(pre!.id)).toBe(root);
		expect(store.parents.get(childA.id)).toBe(pre!);
	});
});

describe('CameraController', () => {
	function makeHost(layout: Map<string, Placed>) {
		const zoomTexts: string[] = [];
		const viewportEl = {
			clientWidth: 1000,
			clientHeight: 800,
			style: { backgroundSize: '', backgroundPosition: '' },
			getBoundingClientRect: () => ({ left: 100, top: 50 }),
		} as unknown as HTMLElement;
		const worldEl = {
			style: { transform: '' },
		} as unknown as HTMLElement;
		const zoomLabel = {
			setText: (t: string) => zoomTexts.push(t),
		} as unknown as HTMLElement;
		return {
			zoomTexts,
			viewportEl,
			worldEl,
			host: {
				viewportEl,
				worldEl,
				getZoomLabel: () => zoomLabel,
				showGrid: () => true,
				animationsOn: () => false,
				getLayout: () => layout,
			},
		};
	}

	it('converts between viewport and world coordinates and clamps zoom', () => {
		const layout = new Map<string, Placed>([
			['n1', { x: -100, y: 0, w: 200, h: 40, depth: 0, side: 1, branch: -1 }],
		]);
		const { host, worldEl, zoomTexts } = makeHost(layout);
		const cam = new CameraController(host);

		cam.zoomAt(500, 400, 2, false);
		expect(cam.cam.k).toBe(2);
		expect(worldEl.style.transform).toContain('scale(2)');
		expect(zoomTexts[zoomTexts.length - 1]).toBe('200%');

		const vp = cam.toViewport({ clientX: 600, clientY: 450 });
		expect(vp).toEqual({ x: 500, y: 400 });
		const world = cam.toWorld(vp);
		expect(world.x).toBeCloseTo(500, 5);
		expect(world.y).toBeCloseTo(400, 5);

		cam.zoomAt(0, 0, 99, false);
		expect(cam.cam.k).toBe(4);
		cam.zoomAt(0, 0, 0.001, false);
		expect(cam.cam.k).toBe(0.1);
	});

	it('fits bounds into viewport without animation', () => {
		const layout = new Map<string, Placed>([
			['n1', { x: -200, y: 0, w: 400, h: 100, depth: 0, side: 1, branch: -1 }],
		]);
		const { host } = makeHost(layout);
		const cam = new CameraController(host);
		cam.fit(false);
		expect(cam.cam.k).toBe(1);
		expect(cam.cam.x).toBe(500);
		expect(cam.cam.y).toBe(400);
	});
});

describe('linkGeometry', () => {
	it('computes transforms, edge paths, and cross-link bezier curves', () => {
		expect(nodeTransform(10.24, 50, 20, 1)).toBe('translate(10.2px, 40px) scale(1)');
		const p: Placed = { x: 0, y: 0, w: 100, h: 40, depth: 0, side: 1, branch: -1 };
		const c: Placed = {
			x: 160,
			y: 20,
			w: 80,
			h: 30,
			depth: 2,
			side: 1,
			branch: 0,
			fromSide: 'right',
			toSide: 'left',
		};
		expect(edgeAnchor(p, 'right', true)).toEqual({ x: 88, y: 0 });
		const d = edgePath(p, c);
		expect(d.startsWith('M 88 0 C')).toBe(true);
		expect(d).toContain('L 240');
		expect(dotPath({ x: 5, y: 10 })).toBe('M 5 10 C 5 10 5 10 5 10 L 5 10');

		const layout = new Map<string, Placed>([
			['r1', p],
			['r2', c],
		]);
		const map = new Map([
			['s1', 'r1'],
			['s2', 'r2'],
		]);
		const geom = computeLinkGeometry({ id: 'l1', from: 's1', to: 's2' }, (s) => map.get(s) ?? null, layout);
		expect(geom).not.toBeNull();
		expect(geom!.d.startsWith('M ')).toBe(true);
		expect(geom!.d).toContain(' Q ');
		expect(boxEdgePoint(p, { x: 50, y: 0 })).toEqual({ x: 50, y: 0 });
		expect(defaultCurveControl({ x: 0, y: 0 }, { x: 200, y: 0 }).cy).toBeLessThan(0);
	});
});

describe('navigation & drop targets', () => {
	it('navigates parent/child/sibling and finds drop targets', () => {
		const store = new DocumentStore();
		const doc = makeDoc();
		store.doc = doc;
		store.reindex();
		const [root] = doc.roots;
		const [childA, childB] = root.children;

		const layout = new Map<string, Placed>([
			[root.id, { x: -50, y: 0, w: 100, h: 40, depth: 0, side: 1, branch: -1 }],
			[childA.id, { x: 100, y: -40, w: 100, h: 30, depth: 1, side: 1, branch: 0 }],
			[childB.id, { x: 100, y: 40, w: 100, h: 30, depth: 1, side: 1, branch: 1 }],
		]);

		expect(
			resolveNavigationTarget(childA.id, 'left', 'mindmap', layout, store.nodes, store.parents),
		).toEqual({ target: root.id });
		expect(
			resolveNavigationTarget(childA.id, 'down', 'mindmap', layout, store.nodes, store.parents),
		).toEqual({ target: childB.id });
		expect(nearestInDirection(root.id, layout.get(root.id)!, 'right', layout)).toBe(childA.id);

		expect(findDropTarget({ x: 150, y: -52 }, new Set(), layout, () => false)).toEqual({
			id: childA.id,
			mode: 'before',
		});
		expect(findDropTarget({ x: 150, y: -40 }, new Set(), layout, () => false)).toEqual({
			id: childA.id,
			mode: 'inside',
		});
		expect(findDropTarget({ x: 150, y: -28 }, new Set(), layout, () => false)).toEqual({
			id: childA.id,
			mode: 'after',
		});
	});
});

describe('editorHelpers & selectionSummary', () => {
	it('normalizes editor text and toggles markdown wrapping cleanly', () => {
		expect(toEditorText('line 1<br>line 2<br/>line 3')).toBe('line 1\nline 2\nline 3');
		expect(normalizeEditedText('\n  hello   world \n\n  second \n')).toBe('hello world<br><br>second');
		expect(toggleMarkdownWrap('hello', '**')).toBe('**hello**');
		expect(toggleMarkdownWrap('**hello**', '**')).toBe('hello');
		// Toggling italic on bold text should wrap rather than stripping bold markers
		expect(toggleMarkdownWrap('**hello**', '*')).toBe('***hello***');
		expect(imageExtensionForMime('image/jpeg')).toBe('jpg');
		expect(imageExtensionForMime('application/octet-stream', 'diagram.webp')).toBe('webp');
		expect(isPreconditionText(PRECONDITION_TEMPLATE)).toBe(true);
		expect(isPreconditionText('Precondition:<br>- [ ] item')).toBe(true);
		expect(isPreconditionText('Regular topic')).toBe(false);

		const boxedChild: Placed = {
			x: 160,
			y: 20,
			w: 80,
			h: 30,
			depth: 2,
			side: 1,
			branch: 0,
			fromSide: 'right',
			toSide: 'left',
		};
		expect(edgeAnchor(boxedChild, 'left', false, true)).toEqual({ x: 160, y: 20 });
		expect(edgePath({ x: 0, y: 0, w: 100, h: 40, depth: 1, side: 1, branch: 0 }, boxedChild, false, true)).not.toContain(
			'L 240',
		);
	});

	it('formats node and cross-link selection summaries', () => {
		const store = new DocumentStore();
		const doc = makeDoc();
		store.doc = doc;
		store.reindex();

		const childA = doc.roots[0].children[0];
		const nodeSummary = formatSelectionSummary(store, new Set([childA.id]), childA.id, null);
		expect(nodeSummary).toContain('[Topic] Child A');
		expect(nodeSummary).toContain('Path: Root > Child A');
		expect(nodeSummary).toContain('Direct children (1): Grandchild');

		const linkSummary = formatSelectionSummary(store, new Set(), null, 'l1');
		expect(linkSummary).toContain('Selected mindmap cross-link:');
		expect(linkSummary).toContain('From: Child A');
		expect(linkSummary).toContain('To: Float note');
		expect(linkSummary).toContain('Label: relates');
	});

	it('formats line-number selection badges for single node, multi-select, floating card, and cross-link', () => {
		const store = new DocumentStore();
		const doc = makeDoc();
		store.doc = doc;
		store.reindex();

		const root = doc.roots[0];
		const [childA, childB] = root.children;
		const f = doc.floating[0];

		expect(formatSelectionBadge(store, new Set(), null, null)).toBeNull();
		expect(formatSelectionBadge(store, new Set([root.id]), root.id, null)).toEqual({
			suffix: 'L5',
			tooltip: 'Root',
		});
		expect(formatSelectionBadge(store, new Set([childA.id]), childA.id, null)).toEqual({
			suffix: 'L7',
			tooltip: 'Child A',
		});
		expect(formatSelectionBadge(store, new Set([childA.id, childB.id]), childA.id, null)).toEqual({
			suffix: 'L7-L9',
			tooltip: '2 selected: Child A, Child B',
		});
		expect(formatSelectionBadge(store, new Set([f.id]), f.id, null)).toEqual({
			suffix: 'L13',
			tooltip: 'Float note',
		});
		expect(formatSelectionBadge(store, new Set(), null, 'l1')).toEqual({
			suffix: 'L16',
			tooltip: 'Link: Child A -> Float note',
		});
	});
});

describe('NodeRenderer security & HTML embed link detection', () => {
	it('detects HTML embeds from wikilinks and markdown links and enforces opaque-origin sandbox', async () => {
		const createdIframes: { attr?: Record<string, string> }[] = [];
		const makeEl = (tag = 'div'): any => ({
			tagName: tag.toUpperCase(),
			dataset: {},
			style: {},
			children: [] as any[],
			firstChild: null,
			firstElementChild: null,
			childElementCount: 0,
			isConnected: true,
			offsetWidth: 100,
			offsetHeight: 40,
			toggleClass() {},
			addClass() {},
			empty() {
				this.children = [];
			},
			prepend(child: any) {
				this.children.unshift(child);
			},
			appendChild(child: any) {
				this.children.push(child);
			},
			querySelector() {
				return null;
			},
			querySelectorAll() {
				return [];
			},
			createDiv() {
				return makeEl('div');
			},
			createSpan() {
				return makeEl('span');
			},
			createEl(t: string, opts?: { attr?: Record<string, string> }) {
				const el = makeEl(t);
				if (t === 'iframe') createdIframes.push({ attr: opts?.attr });
				return el;
			},
			setAttribute() {},
			addEventListener() {},
		});
		(globalThis as unknown as { createDiv?: () => any }).createDiv = () => makeEl('div');

		const renderer = new NodeRenderer({
			app: {
				metadataCache: {
					getFirstLinkpathDest: (p: string) => ({ path: p, basename: 'demo' }),
				},
				vault: {
					cachedRead: async () => '<h1>Hello</h1>',
				},
			} as any,
			getSourcePath: () => 'note.md',
			linkPreviewsEnabled: () => false,
			isEditing: () => false,
			getNodeText: () => '![[demo.html]]',
			getNodeSize: () => 'm',
			getLayoutSize: () => ({ w: 100, h: 40 }),
			addChildComponent: () => {},
			removeChildComponent: () => {},
			scheduleRelayout: () => {},
		});

		expect(renderer.findHtmlEmbedLink('![[widgets/demo.html|alias]]')).toBe('widgets/demo.html');
		expect(renderer.findHtmlEmbedLink('![card](folder/page.htm)')).toBe('folder/page.htm');
		expect(renderer.findHtmlEmbedLink('![img](photo.png)')).toBeNull();

		const nv = {
			el: makeEl('div'),
			content: makeEl('div'),
			toggle: makeEl('div'),
			sizeBar: makeEl('div'),
			renderedText: null,
			renderSeq: 0,
			pendingText: null,
			component: null,
		};
		nv.el.dataset.id = 'n1';
		await renderer.renderContent(nv as any, '![[demo.html]]');

		expect(createdIframes).toHaveLength(1);
		expect(createdIframes[0].attr?.sandbox).toBe('allow-scripts');
		expect(createdIframes[0].attr?.sandbox).not.toContain('allow-same-origin');
	});
});
