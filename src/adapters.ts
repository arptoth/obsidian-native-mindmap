import { around } from 'monkey-around';
import { TAbstractFile, TFile, WorkspaceLeaf, type App, type ViewState } from 'obsidian';

export type AnyFn = (...args: unknown[]) => unknown;
export type PatchFactory<T = unknown> = (next: AnyFn) => (this: T, ...args: unknown[]) => unknown;

export interface ExplorerItem {
	selfEl?: HTMLElement;
	file?: TAbstractFile;
}

export interface PiAgentPluginLike {
	getEditorSelection?: () => string;
	getCurrentContextFile?: () => TFile | undefined;
	graph?: { getActiveFile?: () => TFile | undefined };
}

export interface PiAgentViewLike {
	plugin?: PiAgentPluginLike;
	toolBadgesEl?: HTMLElement | null;
	renderToolBadges?: () => void;
}

export interface MindmapSelectionBadge {
	/** Short suffix appended to the filename badge, e.g. `L14` or `L14-L19`. */
	suffix: string;
	/** Optional richer tooltip describing the selected node(s) / link. */
	tooltip?: string;
}

export const PI_AGENT_VIEW_TYPE = 'pi-agent-view';

interface PluginManagerApp {
	plugins?: {
		plugins?: Record<string, unknown>;
		getPlugin?(id: string): unknown;
	};
}

export interface ScopeInternal {
	keys?: unknown[] & { remove?(item: unknown): void };
	register?(modifiers: string[], key: string, func: (e: KeyboardEvent) => boolean | undefined): unknown;
	unregister?(handler: unknown): void;
}

export type CanvasArrowKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';
export type CanvasArrowDir = 'up' | 'down' | 'left' | 'right';

export interface CanvasInternalHooks {
	onSelectionDrag?: () => void;
	onMarkMoved?: (item: unknown) => void;
	onUpdateSelection?: () => void;
	onDeleteSelection?: (native: () => unknown) => unknown;
	onSetDragging?: (dragging: unknown) => void;
}

const noop = () => {};

/**
 * Defensively apply `monkey-around` patches only to methods that actually exist
 * as functions on `target`. Logs one `console.warn` per missing method.
 */
export function safeAround<T extends object>(
	target: T | null | undefined,
	patches: Record<string, PatchFactory<T>>,
	label: string,
): () => void {
	if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
		console.warn(`[native-mindmap] ${label}: patch target is unavailable`);
		return noop;
	}

	const record = target as unknown as Record<string, unknown>;
	const valid: Record<string, PatchFactory<T>> = {};
	let count = 0;

	for (const [method, factory] of Object.entries(patches)) {
		if (typeof record[method] === 'function') {
			valid[method] = factory;
			count++;
		} else {
			console.warn(`[native-mindmap] ${label}: method "${method}" not found on target; skipping patch`);
		}
	}

	if (count === 0) return noop;
	return around(target as unknown as Record<string, AnyFn>, valid as unknown as Record<string, (next: AnyFn) => AnyFn>);
}

/**
 * Expose selected mindmap node(s) to the `pi-agent` plugin's active-note selection
 * context without modifying `pi-agent` itself.
 */
export function patchPiAgentSelection(
	app: App,
	getSelection: (pi: PiAgentPluginLike) => string,
): { patched: boolean; cleanup: () => void } {
	const mgr = (app as unknown as PluginManagerApp).plugins;
	const pi = (mgr?.getPlugin?.('pi-agent') ?? mgr?.plugins?.['pi-agent']) as PiAgentPluginLike | undefined;
	if (!pi || typeof pi.getEditorSelection !== 'function') {
		return { patched: false, cleanup: noop };
	}

	const cleanup = safeAround(
		pi,
		{
			getEditorSelection: (next) =>
				function (this: PiAgentPluginLike) {
					const existing = next.call(this);
					if (typeof existing === 'string' && existing.trim()) return existing;
					return getSelection(this);
				},
		},
		'pi-agent',
	);

	return { patched: cleanup !== noop, cleanup };
}

/**
 * Patch open `pi-agent-view` prototype's `renderToolBadges()` so the active-file
 * context chip displays e.g. `TestMindmap.md:L14` when a mindmap node is selected.
 */
export function patchPiAgentBadges(
	app: App,
	getBadgeForFile: (file: TFile) => MindmapSelectionBadge | null,
): { patched: boolean; cleanup: () => void } {
	const leaves = app.workspace?.getLeavesOfType?.(PI_AGENT_VIEW_TYPE) ?? [];
	const view = leaves.map((l) => l.view as unknown as PiAgentViewLike).find((v) => typeof v?.renderToolBadges === 'function');
	if (!view) return { patched: false, cleanup: noop };

	const proto = Object.getPrototypeOf(view) as PiAgentViewLike | null;
	if (!proto || typeof proto.renderToolBadges !== 'function') return { patched: false, cleanup: noop };

	const cleanup = safeAround(
		proto,
		{
			renderToolBadges: (next) =>
				function (this: PiAgentViewLike, ...args: unknown[]) {
					const result = next.apply(this, args);
					const contextFile = this.plugin?.getCurrentContextFile?.();
					const root = this.toolBadgesEl;
					if (contextFile && root) {
						const info = getBadgeForFile(contextFile);
						if (info?.suffix) {
							const firstBadge = root.querySelector('.pi-agent-context-badges > .pi-agent-context-badge') as HTMLElement | null;
							const labelEl = firstBadge?.querySelector('.pi-agent-context-badge-label') as HTMLElement | null;
							if (firstBadge && labelEl && labelEl.textContent === contextFile.name) {
								labelEl.textContent = `${contextFile.name}:${info.suffix}`;
								if (info.tooltip) {
									firstBadge.setAttribute('title', `${contextFile.path}:${info.suffix} — ${info.tooltip}`);
								}
							}
						}
					}
					return result;
				},
		},
		'pi-agent-view',
	);

	if (cleanup !== noop) {
		refreshPiAgentBadges(app);
	}
	return { patched: cleanup !== noop, cleanup };
}

/**
 * Trigger `renderToolBadges()` on all open `pi-agent-view` leaves so selection
 * changes in a mindmap update the chat context badge live.
 */
export function refreshPiAgentBadges(app: App): void {
	const leaves = app.workspace?.getLeavesOfType?.(PI_AGENT_VIEW_TYPE) ?? [];
	for (const leaf of leaves) {
		const view = leaf.view as unknown as PiAgentViewLike | undefined;
		if (typeof view?.renderToolBadges === 'function') {
			view.renderToolBadges();
		}
	}
}

/**
 * Re-apply badges whenever the core file-explorer redraws a file item's title.
 */
export function patchExplorerTitles(
	explorerItems: Record<string, ExplorerItem | undefined>[],
	onUpdateTitle: (item: ExplorerItem) => void,
): () => void {
	const item = explorerItems
		.flatMap((items) => Object.values(items))
		.find((i) => i?.file instanceof TFile);
	if (!item) return noop;

	const proto = Object.getPrototypeOf(item) as object | null;
	if (!proto) return noop;

	return safeAround(
		proto,
		{
			updateTitle: (next) =>
				function (this: unknown, ...args: unknown[]) {
					const result = next.apply(this, args);
					onUpdateTitle(this as ExplorerItem);
					return result;
				},
		},
		'file-explorer',
	);
}

/**
 * Intercept `WorkspaceLeaf.prototype.setViewState` with capability checking.
 */
export function patchLeafViewState(
	onSetViewState: (leaf: WorkspaceLeaf, state: ViewState, rest: unknown[], next: AnyFn) => unknown,
): () => void {
	return safeAround(
		WorkspaceLeaf?.prototype,
		{
			setViewState: (next) =>
				function (this: WorkspaceLeaf, ...args: unknown[]) {
					const [state, ...rest] = args as [ViewState, ...unknown[]];
					return onSetViewState(this, state, rest, next);
				},
		},
		'WorkspaceLeaf',
	);
}

/**
 * Patch the 5 undocumented Obsidian Canvas internal methods via `safeAround`.
 */
export function patchCanvasInternals<T extends object>(
	canvas: T | null | undefined,
	hooks: CanvasInternalHooks,
): () => void {
	const patches: Record<string, PatchFactory<T>> = {};

	if (hooks.onSelectionDrag) {
		const cb = hooks.onSelectionDrag;
		patches.handleSelectionDrag = (next) =>
			function (this: T, ...args: unknown[]) {
				const result = next.apply(this, args);
				cb();
				return result;
			};
	}

	if (hooks.onMarkMoved) {
		const cb = hooks.onMarkMoved;
		patches.markMoved = (next) =>
			function (this: T, ...args: unknown[]) {
				const result = next.apply(this, args);
				cb(args[0]);
				return result;
			};
	}

	if (hooks.onUpdateSelection) {
		const cb = hooks.onUpdateSelection;
		patches.updateSelection = (next) =>
			function (this: T, ...args: unknown[]) {
				const result = next.apply(this, args);
				cb();
				return result;
			};
	}

	if (hooks.onDeleteSelection) {
		const cb = hooks.onDeleteSelection;
		patches.deleteSelection = (next) =>
			function (this: T, ...args: unknown[]) {
				return cb(() => next.apply(this, args));
			};
	}

	if (hooks.onSetDragging) {
		const cb = hooks.onSetDragging;
		patches.setDragging = (next) =>
			function (this: T, ...args: unknown[]) {
				const result = next.apply(this, args);
				cb(args[0]);
				return result;
			};
	}

	return safeAround(canvas, patches, 'Canvas');
}

const ARROW_KEYS: readonly [CanvasArrowKey, CanvasArrowDir][] = [
	['ArrowUp', 'up'],
	['ArrowDown', 'down'],
	['ArrowLeft', 'left'],
	['ArrowRight', 'right'],
];

/**
 * Safely prepend arrow-key handlers onto a Canvas view's Obsidian Scope.
 * Returns a cleanup function that unregisters all registered handlers.
 */
export function registerCanvasArrowScope(
	scope: ScopeInternal | null | undefined,
	handler: (key: CanvasArrowKey, dir: CanvasArrowDir, e: KeyboardEvent) => boolean | undefined,
): () => void {
	if (
		!scope ||
		!Array.isArray(scope.keys) ||
		typeof scope.register !== 'function' ||
		typeof scope.unregister !== 'function'
	) {
		return noop;
	}

	const registered: unknown[] = [];
	for (const [key, dir] of ARROW_KEYS) {
		const h = scope.register([], key, (e: KeyboardEvent) => handler(key, dir, e));
		if (typeof scope.keys.remove === 'function') {
			scope.keys.remove(h);
		} else {
			const idx = scope.keys.indexOf(h);
			if (idx !== -1) scope.keys.splice(idx, 1);
		}
		scope.keys.unshift(h);
		registered.push(h);
	}

	return () => {
		for (const h of registered) scope.unregister?.(h);
		registered.length = 0;
	};
}

/**
 * Tracks `setTimeout` and `requestAnimationFrame` handles so components can
 * deterministically cancel all pending callbacks on unload or detach.
 */
export class TimerRegistry {
	private timeouts = new Set<ReturnType<typeof globalThis.setTimeout>>();
	private rafs = new Set<number>();

	get size(): number {
		return this.timeouts.size + this.rafs.size;
	}

	setTimeout(fn: () => void, ms: number): ReturnType<typeof globalThis.setTimeout> {
		const id = globalThis.setTimeout(() => {
			this.timeouts.delete(id);
			fn();
		}, ms);
		this.timeouts.add(id);
		return id;
	}

	clearTimeout(id: ReturnType<typeof globalThis.setTimeout> | undefined): void {
		if (id === undefined) return;
		this.timeouts.delete(id);
		globalThis.clearTimeout(id);
	}

	requestAnimationFrame(fn: FrameRequestCallback): number {
		const raf = globalThis.requestAnimationFrame;
		if (typeof raf !== 'function') return 0;
		const id = raf((time) => {
			this.rafs.delete(id);
			fn(time);
		});
		this.rafs.add(id);
		return id;
	}

	cancelAnimationFrame(id: number | undefined): void {
		if (id === undefined || id === 0) return;
		this.rafs.delete(id);
		if (typeof globalThis.cancelAnimationFrame === 'function') {
			globalThis.cancelAnimationFrame(id);
		}
	}

	clearAll(): void {
		for (const id of this.timeouts) globalThis.clearTimeout(id);
		this.timeouts.clear();
		if (typeof globalThis.cancelAnimationFrame === 'function') {
			for (const id of this.rafs) globalThis.cancelAnimationFrame(id);
		}
		this.rafs.clear();
	}
}
