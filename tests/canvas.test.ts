import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { MockWorkspaceLeaf } from './obsidianMock';

const { CanvasMindmaps } = await import('../src/canvas');
const { patchCanvasInternals } = await import('../src/adapters');

type Listener = (...args: unknown[]) => void;

class FakeEventTarget {
	listeners = new Map<string, Set<Listener>>();

	addEventListener(type: string, fn: Listener) {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(fn);
	}

	removeEventListener(type: string, fn: Listener) {
		this.listeners.get(type)?.delete(fn);
	}

	dispatch(type: string, event: unknown = {}) {
		for (const fn of Array.from(this.listeners.get(type) ?? [])) fn(event);
	}

	listenerCount(type: string): number {
		return this.listeners.get(type)?.size ?? 0;
	}
}

class FakeElement extends FakeEventTarget {
	tagName: string;
	classes = new Set<string>();
	parent: FakeElement | null = null;
	children: FakeElement[] = [];
	contentWindow: FakeEventTarget | null = null;

	constructor(tagName = 'DIV') {
		super();
		this.tagName = tagName;
	}

	addClass(cls: string) {
		this.classes.add(cls);
	}

	removeClass(cls: string) {
		this.classes.delete(cls);
	}

	appendChild(child: FakeElement) {
		child.parent = this;
		this.children.push(child);
		return child;
	}

	closest(selector: string): FakeElement | null {
		const cls = selector.startsWith('.') ? selector.slice(1) : null;
		let cur: FakeElement | null = this;
		while (cur) {
			if (cls && cur.classes.has(cls)) return cur;
			cur = cur.parent;
		}
		return null;
	}

	querySelectorAll(selector: string): FakeElement[] {
		const wanted = selector.toUpperCase();
		const out: FakeElement[] = [];
		const walk = (el: FakeElement) => {
			for (const c of el.children) {
				if (c.tagName === wanted) out.push(c);
				walk(c);
			}
		};
		walk(this);
		return out;
	}

	instanceOf(ctor: unknown): boolean {
		return ctor === FakeElement || ctor === globalThis.HTMLElement;
	}
}

class FakeMutationObserver {
	static instances: FakeMutationObserver[] = [];
	disconnected = false;
	callback: MutationCallback;

	constructor(cb: MutationCallback) {
		this.callback = cb;
		FakeMutationObserver.instances.push(this);
	}

	observe() {}

	disconnect() {
		this.disconnected = true;
	}

	emit(records: Partial<MutationRecord>[]) {
		this.callback(records as MutationRecord[], this as unknown as MutationObserver);
	}
}

function createMockNode(id: string, canvas: unknown, opts: { text?: string; isEditing?: boolean } = {}) {
	const nodeEl = new FakeElement('DIV');
	nodeEl.addClass('canvas-node');
	const data: Record<string, unknown> = { id, type: 'text', text: opts.text ?? '' };
	const node = {
		id,
		canvas,
		x: 0,
		y: 0,
		width: 200,
		height: 52,
		color: '',
		text: opts.text ?? '',
		isEditing: opts.isEditing ?? false,
		nodeEl: nodeEl as unknown as HTMLElement,
		unknownData: data,
		getData: () => data,
		setData: (next: Record<string, unknown>) => Object.assign(data, next),
		moveTo: (pos: { x: number; y: number }) => {
			node.x = pos.x;
			node.y = pos.y;
		},
		setColor: (c: string) => {
			node.color = c;
		},
		startEditing: () => {
			node.isEditing = true;
		},
		blur: () => {
			node.isEditing = false;
		},
		render: () => {},
		getBBox: () => ({ minX: node.x, minY: node.y, maxX: node.x + node.width, maxY: node.y + node.height }),
	};
	return { node, nodeEl };
}

function createMockCanvas(opts: { omitMethods?: string[] } = {}) {
	const wrapperEl = new FakeElement('DIV');
	const nodes = new Map<string, ReturnType<typeof createMockNode>['node']>();
	const edges = new Map<string, unknown>();
	const selection = new Set<unknown>();
	let nextId = 1;

	const canvas: Record<string, unknown> = {
		nodes,
		edges,
		selection,
		wrapperEl: wrapperEl as unknown as HTMLElement,
		readonly: false,
		createTextNode: () => {
			const id = `n-${nextId++}`;
			const { node, nodeEl } = createMockNode(id, canvas, { text: '', isEditing: true });
			wrapperEl.appendChild(nodeEl);
			nodes.set(id, node);
			return node;
		},
		importData: (data: { edges?: Array<{ id: string; fromNode: string; toNode: string; fromSide: string; toSide: string; mindmap?: unknown }> }) => {
			for (const e of data.edges ?? []) {
				const fromNode = nodes.get(e.fromNode);
				const toNode = nodes.get(e.toNode);
				if (!fromNode || !toNode) continue;
				const edgeData = { ...e };
				edges.set(e.id, {
					id: e.id,
					from: { node: fromNode, side: e.fromSide },
					to: { node: toNode, side: e.toSide },
					color: '',
					unknownData: edgeData,
					getData: () => edgeData,
					setData: (d: Record<string, unknown>) => Object.assign(edgeData, d),
				});
			}
		},
		getEdgesForNode: (node: unknown) =>
			Array.from(edges.values()).filter((e: any) => e.from.node === node || e.to.node === node),
		selectOnly: (item: unknown) => {
			selection.clear();
			selection.add(item);
		},
		removeNode: (node: { id: string }) => {
			nodes.delete(node.id);
			selection.delete(node);
		},
		removeEdge: (edge: { id: string }) => {
			edges.delete(edge.id);
		},
		requestSave: () => {},
		requestFrame: () => {},
		handleSelectionDrag: () => {},
		markMoved: () => {},
		updateSelection: () => {},
		deleteSelection: () => {},
		setDragging: () => {},
	};

	for (const m of opts.omitMethods ?? []) {
		delete canvas[m];
	}

	return { canvas, wrapperEl };
}

function createMockPlugin(leaves: MockWorkspaceLeaf[]) {
	return {
		settings: {
			canvasMode: true,
			layout: 'basic',
			colorfulBranches: false,
			animations: false,
			animationDuration: 180,
		},
		app: {
			workspace: {
				getLeavesOfType: (type: string) => (type === 'canvas' ? leaves : []),
				getMostRecentLeaf: () => leaves[0],
			},
		},
	};
}

describe('CanvasMindmaps lifecycle', () => {
	const origMutationObserver = globalThis.MutationObserver;
	const origHTMLElement = globalThis.HTMLElement;

	beforeEach(() => {
		FakeMutationObserver.instances = [];
		(globalThis as unknown as Record<string, unknown>).MutationObserver = FakeMutationObserver;
		(globalThis as unknown as Record<string, unknown>).HTMLElement = FakeElement;
	});

	afterEach(() => {
		(globalThis as unknown as Record<string, unknown>).MutationObserver = origMutationObserver;
		(globalThis as unknown as Record<string, unknown>).HTMLElement = origHTMLElement;
	});

	it('attaches, hooks iframe load + keydown listeners, and removes BOTH on detachAll', () => {
		const { canvas, wrapperEl } = createMockCanvas();
		const { node, nodeEl } = createMockNode('root', canvas, { text: 'Root' });
		canvas.nodes = new Map([['root', node]]);
		wrapperEl.appendChild(nodeEl);

		const iframe = new FakeElement('IFRAME');
		const contentWindow = new FakeEventTarget();
		iframe.contentWindow = contentWindow;
		nodeEl.appendChild(iframe);

		const leaf = new MockWorkspaceLeaf({ canvas, getViewType: () => 'canvas' });
		const plugin = createMockPlugin([leaf]);
		const maps = new CanvasMindmaps(plugin as never);

		maps.attachAll();

		expect(wrapperEl.listenerCount('keydown')).toBe(1);
		expect(wrapperEl.listenerCount('pointerup')).toBe(1);
		expect(iframe.listenerCount('load')).toBe(1);
		expect(contentWindow.listenerCount('keydown')).toBe(1);

		// Simulate iframe reload: old keydown listener is replaced, load listener stays single
		const newContentWindow = new FakeEventTarget();
		iframe.contentWindow = newContentWindow;
		iframe.dispatch('load');
		expect(contentWindow.listenerCount('keydown')).toBe(0);
		expect(newContentWindow.listenerCount('keydown')).toBe(1);
		expect(iframe.listenerCount('load')).toBe(1);

		// Detach removes wrapper listeners, iframe load listener, contentWindow keydown listener, and disconnects observer
		maps.detachAll();
		expect(wrapperEl.listenerCount('keydown')).toBe(0);
		expect(wrapperEl.listenerCount('pointerup')).toBe(0);
		expect(iframe.listenerCount('load')).toBe(0);
		expect(newContentWindow.listenerCount('keydown')).toBe(0);
		expect(FakeMutationObserver.instances[0].disconnected).toBe(true);
	});

	it('cancels all pending setTimeouts on detachAll and stops sweepEmpty recursion', () => {
		const origSetTimeout = globalThis.setTimeout;
		const origClearTimeout = globalThis.clearTimeout;
		const pending = new Map<number, { fn: () => void; ms: number }>();
		let nextTimerId = 1;
		let clearedCount = 0;

		(globalThis as unknown as Record<string, unknown>).setTimeout = (fn: () => void, ms: number) => {
			const id = nextTimerId++;
			pending.set(id, { fn, ms });
			return id;
		};
		(globalThis as unknown as Record<string, unknown>).clearTimeout = (id: number) => {
			if (pending.delete(id)) clearedCount++;
		};

		try {
			const { canvas, wrapperEl } = createMockCanvas();
			const { node: root, nodeEl: rootEl } = createMockNode('root', canvas, { text: 'Central' });
			(canvas.nodes as Map<string, unknown>).set('root', root);
			wrapperEl.appendChild(rootEl);

			const leaf = new MockWorkspaceLeaf({ canvas, getViewType: () => 'canvas' });
			const plugin = createMockPlugin([leaf]);
			const maps = new CanvasMindmaps(plugin as never);

			maps.attachAll();

			// addChild schedules sweepEmpty (800ms) and mm-canvas-enter removal (600ms)
			maps.addChild(canvas as never, root as never);
			expect(pending.size).toBeGreaterThanOrEqual(2);

			// Trigger pointerup which schedules another sweepEmpty (0ms)
			wrapperEl.dispatch('pointerup');
			const scheduledBeforeDetach = pending.size;
			expect(scheduledBeforeDetach).toBeGreaterThanOrEqual(3);

			// Detach cancels every pending timer
			maps.detachAll();
			expect(pending.size).toBe(0);
			expect(clearedCount).toBe(scheduledBeforeDetach);

			// Calling sweepEmpty after detach does NOT schedule any recursive timers
			(maps as unknown as { sweepEmpty(c: unknown): void }).sweepEmpty(canvas);
			expect(pending.size).toBe(0);
		} finally {
			(globalThis as unknown as Record<string, unknown>).setTimeout = origSetTimeout;
			(globalThis as unknown as Record<string, unknown>).clearTimeout = origClearTimeout;
		}
	});

	it('degrades gracefully when a Canvas private method is missing', () => {
		const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { canvas } = createMockCanvas({ omitMethods: ['handleSelectionDrag', 'setDragging'] });
			const leaf = new MockWorkspaceLeaf({ canvas, getViewType: () => 'canvas' });
			const plugin = createMockPlugin([leaf]);
			const maps = new CanvasMindmaps(plugin as never);

			expect(() => maps.attachAll()).not.toThrow();
			expect(warnSpy).toHaveBeenCalledTimes(2);
			expect(() => maps.detachAll()).not.toThrow();

			// Direct check of patchCanvasInternals on partial object
			const moved: unknown[] = [];
			const unpatch = patchCanvasInternals(canvas, {
				onSelectionDrag: () => {},
				onMarkMoved: (item) => moved.push(item),
			});
			(canvas.markMoved as (item: unknown) => void)('node-x');
			expect(moved).toEqual(['node-x']);
			unpatch();
		} finally {
			warnSpy.mockRestore();
		}
	});
});
