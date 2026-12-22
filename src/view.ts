import {
	Component,
	HoverPopover,
	Keymap,
	Menu,
	Notice,
	Platform,
	Scope,
	TextFileView,
	WorkspaceLeaf,
	parseLinktext,
	setIcon,
	setTooltip,
} from 'obsidian';
import type MindmapPlugin from './main';
import { TimerRegistry, type MindmapSelectionBadge } from './adapters';
import {
	LAYOUTS,
	normalizeLayout,
	type LayoutMode,
	type LayoutOptions,
	type Placed,
} from './layout';
import {
	type CardSize,
	type FloatingNode,
	type MindDoc,
	type MindNode,
	countDescendants,
	createFloatingNode,
	createNode,
	parseDoc,
	reuseDocIds,
	serializeDoc,
	uid,
} from './model';
import { ShortcutsModal } from './shortcuts';
import { toggleTodoLine } from './todos';
import { findPreviewUrlInText } from './linkPreview';
import { findYouTubeInText } from './youtube';
import { CameraController } from './view/cameraController';
import { ClipboardController } from './view/clipboardController';
import { DocumentStore } from './view/documentStore';
import { PRECONDITION_TEMPLATE, extractClipboardImage, isPreconditionText, toggleMarkdownWrap } from './view/editorHelpers';
import { InlineEditor } from './view/inlineEditor';
import { LayoutAnimator, setSvgPath } from './view/layoutAnimator';
import { boxEdgePoint, computeLinkGeometry, defaultCurveControl, nodeTransform } from './view/linkGeometry';
import { LinkRenderer } from './view/linkRenderer';
import { EmbedFileModal, LinkLabelModal } from './view/modals';
import { findDropTarget, resolveNavigationTarget, type NavDirection } from './view/navigation';
import { NodeRenderer } from './view/nodeRenderer';
import { formatSelectionBadge, formatSelectionSummary } from './view/selectionSummary';
import {
	type BendDragState,
	type ConnectState,
	type DragState,
	type DropTarget,
	MAX_ZOOM,
	MIN_ZOOM,
	type NodeView,
	type PanState,
	type PinchState,
	type Point,
	type Snapshot,
	type Visible,
	clamp,
	r1,
} from './view/types';

export const VIEW_TYPE_MINDMAP = 'native-mindmap';

const BRANCH_COLORS = ['blue', 'purple', 'pink', 'orange', 'green', 'cyan', 'red', 'yellow'].map(
	(c) => `var(--color-${c})`,
);

interface InternalPlugins {
	getPluginById?(id: string): { instance?: { openGlobalSearch?(query: string): void } } | null;
}

export class MindmapView extends TextFileView {
	plugin: MindmapPlugin;
	hoverPopover: HoverPopover | null = null;

	private store = new DocumentStore();
	private timers = new TimerRegistry();
	private views = new Map<string, NodeView>();
	private edges = new Map<string, SVGPathElement>();
	private camera!: CameraController;
	private nodeRenderer!: NodeRenderer;
	private layoutAnimator!: LayoutAnimator;
	private linkRenderer!: LinkRenderer;
	private inlineEditor!: InlineEditor;
	private clipboard!: ClipboardController;

	/** Selected topics; `selectedId` is the anchor that keyboard actions apply to. */
	private selection = new Set<string>();
	private anchorId: string | null = null;
	private selectedLinkId: string | null = null;
	private get selectedId(): string | null {
		return this.anchorId;
	}
	private set selectedId(id: string | null) {
		this.setSelection(id ? [id] : [], id);
	}
	private marquee: {
		pointerId: number;
		start: Point;
		additive: boolean;
		base: Set<string>;
		el: HTMLElement;
		moved: boolean;
	} | null = null;
	private space: { used: boolean } | null = null;

	private needsFit = true;
	private pendingLayout = false;
	private renderChain: Promise<void> = Promise.resolve();
	private relayoutFrame = 0;
	private draggedFloatingId: string | null = null;

	private drag: DragState | null = null;
	private bendDrag: BendDragState | null = null;
	private connecting: ConnectState | null = null;
	private pan: PanState | null = null;
	private pinch: PinchState | null = null;
	private pointers = new Map<number, Point>();
	private lastPointerWorld: Point | null = null;
	private lastTap: {
		id: string;
		time: number;
		embedLink?: string | null;
		youtubeUrl?: string | null;
		linkUrl?: string | null;
	} = {
		id: '',
		time: 0,
	};
	private lastLinkPreviews: boolean;

	private viewportEl!: HTMLDivElement;
	private worldEl!: HTMLDivElement;
	private edgesEl!: SVGSVGElement;
	private linksEl!: SVGSVGElement;
	private linkLabelsEl!: HTMLDivElement;
	private nodesEl!: HTMLDivElement;
	private zoomLabel!: HTMLElement;

	private get doc(): MindDoc | null {
		return this.store.doc;
	}
	private set doc(v: MindDoc | null) {
		this.store.doc = v;
	}
	private get layout(): Map<string, Placed> {
		return this.layoutAnimator.layout;
	}

	constructor(leaf: WorkspaceLeaf, plugin: MindmapPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.lastLinkPreviews = plugin.settings.linkPreviews;
		this.scope = new Scope(this.app.scope);
		this.registerScopeShortcuts();
		this.buildDom();
		this.initControllers();
	}

	private registerScopeShortcuts() {
		const inMindmap = (e: KeyboardEvent) => {
			if (e.isComposing || !this.doc) return false;
			const target = e.target as HTMLElement | null;
			if (!target) return false;
			if (this.inlineEditor.editing) return this.viewportEl.contains(target);
			if (
				target !== this.viewportEl &&
				(target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
			) {
				return false;
			}
			return this.containerEl.contains(target);
		};
		const registerFormat = (mods: ('Mod' | 'Shift')[], key: string, prefix: string, suffix = prefix) => {
			this.scope!.register(mods, key, (e) => {
				if (!inMindmap(e)) return;
				if (this.inlineEditor.editing) {
					const nv = this.views.get(this.inlineEditor.editing.id);
					if (!nv) return;
					this.inlineEditor.applyWrap(nv.content, prefix, suffix);
					return false;
				}
				if (this.selectedId) {
					void this.formatSelectedNodes(prefix, suffix);
					return false;
				}
			});
		};
		this.scope!.register(['Mod'], 'Enter', (e) => {
			if (e.isComposing || !this.viewportEl.contains(e.target as Node)) return;
			this.openSelectedEmbeddedFile();
			return false;
		});
		this.scope!.register(['Mod', 'Shift'], 'e', (e) => {
			if (!inMindmap(e)) return;
			if (this.inlineEditor.editing || this.selectedId) {
				void this.openEmbedPicker();
				return false;
			}
		});
		registerFormat(['Mod'], 'b', '**');
		registerFormat(['Mod'], 'i', '*');
		registerFormat(['Mod', 'Shift'], 's', '~~');
		registerFormat(['Mod'], 'e', '`');
		registerFormat(['Mod', 'Shift'], 'h', '==');
		this.scope!.register(['Mod'], 'k', (e) => {
			if (!inMindmap(e)) return;
			if (this.inlineEditor.editing) {
				const nv = this.views.get(this.inlineEditor.editing.id);
				if (!nv) return;
				this.inlineEditor.applyLink(nv.content);
				return false;
			}
			if (this.selectedId) {
				const id = this.selectedId;
				void this.startEdit(id, 'select').then(() => {
					const nv = this.views.get(id);
					if (nv && this.inlineEditor.editing?.id === id) this.inlineEditor.applyLink(nv.content);
				});
				return false;
			}
		});
	}

	private initControllers() {
		this.camera = new CameraController({
			viewportEl: this.viewportEl,
			worldEl: this.worldEl,
			getZoomLabel: () => this.zoomLabel,
			showGrid: () => this.plugin.settings.showGrid,
			animationsOn: () => this.animationsOn(),
			getLayout: () => this.layoutAnimator.layout,
		});
		this.nodeRenderer = new NodeRenderer({
			app: this.app,
			getSourcePath: () => this.file?.path ?? '',
			linkPreviewsEnabled: () => this.plugin.settings.linkPreviews,
			isEditing: (id) => this.inlineEditor.editing?.id === id,
			getNodeText: (id) => this.store.getNodeText(id),
			getNodeSize: (id) => this.store.getNodeSize(id),
			getLayoutSize: (id) => {
				const p = this.layoutAnimator.layout.get(id);
				return p ? { w: p.w, h: p.h } : undefined;
			},
			addChildComponent: (c) => this.addChild(c),
			removeChildComponent: (c) => this.removeChild(c),
			scheduleRelayout: () => this.scheduleRelayout(),
		});
		this.linkRenderer = new LinkRenderer({
			linksEl: this.linksEl,
			linkLabelsEl: this.linkLabelsEl,
			getDoc: () => this.store.doc,
			getLayout: () => this.layoutAnimator.layout,
			runtimeIdForStable: (sid) => this.store.runtimeIdForStable(sid),
			getSelectedLinkId: () => this.selectedLinkId,
			getDraggedFloatingId: () => this.draggedFloatingId,
			getBendDragLinkId: () => this.bendDrag?.linkId ?? null,
			getConnectingPreviewPath: () => this.connecting?.previewPath ?? null,
			updateConnectingPreview: () => this.updateConnectingPreview(),
		});
		this.linkRenderer.ensureMarkers();
		this.layoutAnimator = new LayoutAnimator({
			contentEl: this.contentEl,
			worldEl: this.worldEl,
			edgesEl: this.edgesEl,
			store: this.store,
			views: this.views,
			edges: this.edges,
			layoutOptions: () => this.layoutOptions(),
			layoutMode: () => this.layoutMode(),
			avoidFloatingOverlap: () => this.plugin.settings.avoidFloatingOverlap,
			duration: () => this.duration(),
			branchColor: (v) => this.branchColor(v),
			removeNodeComponent: (nv) => {
				if (nv.component) this.removeChild(nv.component);
			},
			renderLinks: () => this.linkRenderer.render(),
			scheduleTimer: (fn, ms) => {
				this.timers.setTimeout(fn, ms);
			},
		});
		this.inlineEditor = new InlineEditor({
			store: this.store,
			views: this.views,
			awaitRenderChain: () => this.renderChain,
			render: (anim) => this.render(anim),
			scheduleRelayout: () => this.scheduleRelayout(),
			requestSave: () => this.requestSave(),
			clearMarquee: () => this.clearMarquee(),
			select: (id, reveal) => this.select(id, reveal),
			setSelectedId: (id) => {
				this.selectedId = id;
			},
			getSelectedId: () => this.selectedId,
			focusViewport: () => this.focusViewport(),
			openEmbedPicker: () => this.openEmbedPicker(),
			outdent: (id) => this.outdent(id),
			addTopic: (id) => this.addTopic(id),
		});
		this.clipboard = new ClipboardController({
			app: this.app,
			store: this.store,
			viewportEl: this.viewportEl,
			getSourcePath: () => this.file?.path ?? '',
			isEditing: () => !!this.inlineEditor.editing,
			getSelection: () => this.selection,
			getSelectedId: () => this.selectedId,
			setSelectedId: (id) => {
				this.selectedId = id;
			},
			setSelection: (ids, anchor) => this.setSelection(ids, anchor),
			selectedBranches: (includeRoot) => this.selectedBranches(includeRoot),
			getLastPointerWorld: () => this.lastPointerWorld,
			defaultFloatingPos: () => this.defaultFloatingPos(),
			ensureVisible: (id) => this.camera.ensureVisible(id),
			mutate: (fn) => this.mutate(fn),
			addFloatingNote: (pos, text) => this.addFloatingNote(pos, text),
			deleteSelection: () => this.deleteSelection(),
			deleteNode: (id) => this.deleteNode(id),
		});
	}

	getViewType() {
		return VIEW_TYPE_MINDMAP;
	}

	getIcon() {
		return 'network';
	}

	getDisplayText() {
		return this.file?.basename ?? 'Mindmap';
	}

	// ─── TextFileView ──────────────────────────────────────────────────────────

	getViewData(): string {
		return this.doc ? serializeDoc(this.doc) : this.data;
	}

	setViewData(data: string, clear: boolean): void {
		const doc = parseDoc(data, this.file?.basename ?? 'Mindmap');
		if (!clear && this.doc) reuseDocIds(this.doc, doc);
		if (clear) this.reset();
		this.doc = doc;
		if (clear) this.selectedId = null;
		void this.render(!clear);
	}

	clear(): void {
		this.reset();
		this.store.clear();
	}

	private reset() {
		this.timers.clearAll();
		this.camera.cancelAnimation();
		this.layoutAnimator.reset();
		if (this.relayoutFrame) {
			cancelAnimationFrame(this.relayoutFrame);
			this.relayoutFrame = 0;
		}
		this.draggedFloatingId = null;
		this.inlineEditor.reset();
		this.clearMarquee();
		this.cancelConnecting();
		this.selectedLinkId = null;
		this.store.resetHistory();
		this.needsFit = true;
		for (const nv of this.views.values()) if (nv.component) this.removeChild(nv.component);
		this.views.clear();
		this.edges.clear();
		this.nodesEl.empty();
		this.edgesEl.empty();
		this.linkRenderer.reset();
	}

	onload() {
		super.onload();
		const vp = this.viewportEl;
		this.registerDomEvent(vp, 'pointerdown', (e) => this.onPointerDown(e));
		this.registerDomEvent(vp, 'pointermove', (e) => this.onPointerMove(e));
		this.registerDomEvent(vp, 'pointerup', (e) => this.onPointerUp(e));
		this.registerDomEvent(vp, 'pointercancel', (e) => this.onPointerUp(e));
		this.registerDomEvent(vp, 'lostpointercapture', (e) => this.onPointerUp(e));
		this.registerDomEvent(vp, 'wheel', (e) => this.onWheel(e), { passive: false });
		this.registerDomEvent(this.containerEl, 'keydown', (e) => this.onKeyDown(e));
		this.registerDomEvent(this.containerEl, 'keyup', (e) => {
			if (e.key !== ' ' || !this.space) return;
			const used = this.space.used;
			this.space = null;
			this.viewportEl.removeClass('is-space');
			const sel = this.selectedId;
			if (!used && sel && !this.inlineEditor.editing) void this.startEdit(sel, 'end');
		});
		this.registerDomEvent(vp, 'contextmenu', (e) => this.onContextMenu(e));
		this.registerDomEvent(this.containerEl, 'paste', (e) => this.clipboard.onPasteEvent(e));
		this.registerDomEvent(this.nodesEl, 'click', (e) => this.onClick(e));
		this.registerDomEvent(this.nodesEl, 'mouseover', (e) => this.onMouseOver(e));
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', (leaf) => {
				if (leaf === this.leaf) {
					this.timers.setTimeout(() => !this.inlineEditor.editing && this.isActive() && this.focusViewport(), 0);
				}
			}),
		);
		this.registerEvent(this.app.workspace.on('css-change', () => this.invalidateAll()));
		const ro = new ResizeObserver(() => this.onResize());
		ro.observe(vp);
		this.register(() => ro.disconnect());
		this.applySettings();
	}

	async onClose() {
		this.timers.clearAll();
		this.camera.cancelAnimation();
		this.layoutAnimator.cancelLiveDrag();
		if (this.relayoutFrame) {
			cancelAnimationFrame(this.relayoutFrame);
			this.relayoutFrame = 0;
		}
	}

	onResize() {
		if (this.pendingLayout || this.needsFit) void this.render(false);
	}

	onPaneMenu(menu: Menu, source: string) {
		if (source === 'more-options' || source === 'tab-header') {
			menu.addItem((i) =>
				i
					.setTitle('Open as Markdown')
					.setIcon('file-text')
					.setSection('pane')
					.onClick(() => this.plugin.setMarkdownView(this.leaf)),
			);
			menu.addItem((i) =>
				i.setTitle('Expand all').setIcon('chevrons-up-down').setSection('pane').onClick(() => this.expandAll()),
			);
			menu.addItem((i) =>
				i.setTitle('Collapse all').setIcon('chevrons-down-up').setSection('pane').onClick(() => this.collapseAll()),
			);
		}
		super.onPaneMenu(menu, source);
	}

	// ─── DOM ───────────────────────────────────────────────────────────────────

	private buildDom() {
		this.contentEl.addClass('mm-view');
		this.viewportEl = this.contentEl.createDiv({ cls: 'mm-viewport' });
		this.viewportEl.tabIndex = -1;
		this.worldEl = this.viewportEl.createDiv({ cls: 'mm-world' });
		this.edgesEl = this.worldEl.createSvg('svg', { cls: 'mm-edges' });
		this.nodesEl = this.worldEl.createDiv({ cls: 'mm-nodes' });
		this.linksEl = this.worldEl.createSvg('svg', { cls: 'mm-links' });
		this.linkLabelsEl = this.worldEl.createDiv({ cls: 'mm-link-labels' });

		const controls = this.contentEl.createDiv({ cls: 'mm-controls' });
		const button = (icon: string, label: string, cb: () => void) => {
			const b = controls.createDiv({ cls: ['mm-control', 'clickable-icon'] });
			setIcon(b, icon);
			setTooltip(b, label, { placement: 'left' });
			b.addEventListener('click', cb);
		};
		button('plus', 'Zoom in', () => this.zoomBy(1.25));
		this.zoomLabel = controls.createDiv({ cls: 'mm-zoom-label', text: '100%' });
		setTooltip(this.zoomLabel, 'Reset zoom', { placement: 'left' });
		this.zoomLabel.addEventListener('click', () => this.zoomBy(1 / this.camera.cam.k));
		button('minus', 'Zoom out', () => this.zoomBy(0.8));
		controls.createDiv({ cls: 'mm-control-sep' });
		button('maximize', 'Zoom to fit (Shift 1)', () => this.fit());
		const layoutBtn = controls.createDiv({ cls: ['mm-control', 'clickable-icon'] });
		setIcon(layoutBtn, 'layout-template');
		setTooltip(layoutBtn, 'Layout', { placement: 'left' });
		layoutBtn.addEventListener('click', (e) => this.showLayoutMenu(e));
		button('keyboard', 'Keyboard shortcuts (?)', () => new ShortcutsModal(this.app).open());
	}

	applySettings() {
		const s = this.plugin.settings;
		this.contentEl.style.setProperty('--mm-dur', `${this.duration()}ms`);
		this.contentEl.style.setProperty('--mm-max-width', `${s.maxNodeWidth}px`);
		this.viewportEl.toggleClass('has-grid', s.showGrid);
		if (this.lastLinkPreviews !== s.linkPreviews) {
			this.lastLinkPreviews = s.linkPreviews;
			for (const [id, nv] of this.views) {
				if (this.inlineEditor.editing?.id === id) continue;
				nv.renderedText = null;
				nv.pendingText = null;
			}
		}
		this.camera.apply();
		this.invalidateAll();
	}

	private invalidateAll() {
		void this.render(true);
	}

	private isActive() {
		return this.app.workspace.getActiveViewOfType(MindmapView) === this;
	}

	private focusViewport() {
		this.viewportEl.focus({ preventScroll: true });
	}

	private animationsOn() {
		return this.plugin.settings.animations && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	}

	private duration() {
		return this.animationsOn() ? this.plugin.settings.animationDuration : 0;
	}

	private layoutOptions(): LayoutOptions {
		const spacing = {
			compact: { hGap: 34, vGap: 6 },
			comfortable: { hGap: 50, vGap: 12 },
			spacious: { hGap: 72, vGap: 20 },
		}[this.plugin.settings.spacing];
		return { mode: this.layoutMode(), ...spacing, kids: (n) => ((n as MindNode).collapsed ? [] : n.children) };
	}

	/** Layout of this map: `mindmap-layout` in the frontmatter, else the default from settings. */
	layoutMode(): LayoutMode {
		const m = /^mindmap-layout:\s*["']?(\w+)/m.exec(this.doc?.frontmatter ?? '');
		return normalizeLayout(m?.[1], this.plugin.settings.layout);
	}

	setLayoutMode(mode: LayoutMode) {
		const doc = this.doc;
		if (!doc || mode === this.layoutMode()) return;
		const line = `mindmap-layout: ${mode}`;
		if (/^mindmap-layout:.*$/m.test(doc.frontmatter)) doc.frontmatter = doc.frontmatter.replace(/^mindmap-layout:.*$/m, line);
		else if (doc.frontmatter) doc.frontmatter = doc.frontmatter.replace(/\r?\n---$/, `\n${line}\n---`);
		else doc.frontmatter = `---\n${line}\n---`;
		this.requestSave();
		void this.render(true).then(() => this.fit());
	}

	private showLayoutMenu(e: MouseEvent) {
		const menu = new Menu();
		const current = this.layoutMode();
		for (const l of LAYOUTS) {
			menu.addItem((i) =>
				i
					.setTitle(l.name)
					.setIcon(l.icon)
					.setChecked(l.id === current)
					.onClick(() => this.setLayoutMode(l.id)),
			);
		}
		menu.showAtMouseEvent(e);
	}

	private branchColor(v: Visible) {
		if (v.depth === 0) return 'var(--interactive-accent)';
		if (!this.plugin.settings.colorfulBranches) return 'var(--text-faint)';
		return BRANCH_COLORS[v.branch % BRANCH_COLORS.length];
	}

	// ─── Rendering ─────────────────────────────────────────────────────────────

	/** Renders are serialized so async Markdown rendering never interleaves. */
	render(animate = true): Promise<void> {
		const run = this.renderChain
			.then(() => this.doRender(animate))
			.catch((err) => console.error('[native-mindmap]', err));
		this.renderChain = run;
		return run;
	}

	private scheduleRelayout() {
		if (this.relayoutFrame) return;
		this.relayoutFrame = window.requestAnimationFrame(() => {
			this.relayoutFrame = 0;
			void this.render(true).then(() => this.selectedId && this.camera.ensureVisible(this.selectedId));
		});
	}

	async setNodeSize(id: string, size: CardSize) {
		const target = this.store.nodes.get(id) ?? this.store.floatings.get(id);
		if (!target) return;
		const next = size === 'm' ? undefined : size;
		if (target.size === next) return;
		await this.mutate(() => {
			if (next) target.size = next;
			else delete target.size;
		});
	}

	private isMeasurable() {
		return this.viewportEl.isConnected && this.viewportEl.clientWidth > 0 && this.viewportEl.clientHeight > 0;
	}

	private async doRender(animate: boolean): Promise<void> {
		const doc = this.doc;
		if (!doc) return;
		const prevParents = this.store.parents;
		const created = new Set<string>();
		let visible = this.syncViews(created);
		for (let pass = 0; pass < 3 && visible.jobs.length; pass++) {
			await Promise.all(visible.jobs);
			if (this.doc !== doc) return;
			visible = this.syncViews(created);
		}
		let sizeReset = false;
		for (const f of doc.floating) {
			const nv = this.views.get(f.id);
			if (!f.size || !nv || this.inlineEditor.editing?.id === f.id || nv.renderedText !== f.text || nv.pendingText !== null) continue;
			if (this.nodeRenderer.hasMediaContent(f.id, nv)) continue;
			delete f.size;
			sizeReset = true;
		}
		if (sizeReset) this.requestSave();
		this.applyRender(visible.list, created, prevParents, animate);
	}

	private syncViews(created: Set<string>): { list: Visible[]; jobs: Promise<void>[] } {
		const doc = this.doc!;
		this.store.reindex(doc.roots, doc.floating);
		for (const id of this.selection) if (!this.store.hasRuntimeId(id)) this.selection.delete(id);
		if (this.anchorId && !this.store.hasRuntimeId(this.anchorId)) {
			this.anchorId = this.selection.values().next().value ?? null;
		}
		if (this.selectedLinkId && !doc.links.some((l) => l.id === this.selectedLinkId)) this.selectedLinkId = null;

		const list = this.store.collectVisible(doc.roots);
		const jobs: Promise<void>[] = [];
		for (const v of list) {
			const id = v.node.id;
			let nv = this.views.get(id);
			if (!nv) {
				nv = this.createNodeView(id);
				created.add(id);
			}
			const el = nv.el;
			el.toggleClass('mm-d0', v.depth === 0);
			el.toggleClass('mm-d1', v.depth === 1);
			el.toggleClass('mm-dn', v.depth >= 2);
			el.toggleClass('mm-floating', false);
			el.toggleClass('mm-precondition', v.depth > 0 && isPreconditionText(v.node.text));
			el.toggleClass('is-selected', this.selection.has(id));
			el.style.setProperty('--mm-branch', this.branchColor(v));
			this.updateToggle(nv, v);
			this.nodeRenderer.applySizeState(id, nv, v.node.size);
			if (this.inlineEditor.editing?.id !== id && nv.renderedText !== v.node.text && nv.pendingText !== v.node.text) {
				jobs.push(this.nodeRenderer.renderContent(nv, v.node.text));
			}
		}
		for (const f of doc.floating) {
			const id = f.id;
			let nv = this.views.get(id);
			if (!nv) {
				nv = this.createNodeView(id);
				created.add(id);
			}
			const el = nv.el;
			el.toggleClass('mm-d0', false);
			el.toggleClass('mm-d1', false);
			el.toggleClass('mm-dn', false);
			el.toggleClass('mm-floating', true);
			el.toggleClass('mm-precondition', isPreconditionText(f.text));
			el.toggleClass('is-selected', this.selection.has(id));
			nv.toggle.toggleClass('is-hidden', true);
			this.nodeRenderer.applySizeState(id, nv, f.size);
			if (this.inlineEditor.editing?.id !== id && nv.renderedText !== f.text && nv.pendingText !== f.text) {
				jobs.push(this.nodeRenderer.renderContent(nv, f.text));
			}
		}
		return { list, jobs };
	}

	private applyRender(
		visible: Visible[],
		created: Set<string>,
		prevParents: Map<string, MindNode | null>,
		animate: boolean,
	) {
		if (!this.isMeasurable()) {
			this.pendingLayout = true;
			this.needsFit = true;
			return;
		}
		this.pendingLayout = false;
		const fit = this.needsFit;
		this.layoutAnimator.applyFullLayout(this.doc!, visible, created, prevParents, animate && !fit && this.animationsOn());
		if (fit) {
			this.needsFit = false;
			this.fit(false);
		}
	}

	private createNodeView(id: string): NodeView {
		const el = this.nodesEl.createDiv({ cls: ['mm-node', 'mm-entering'] });
		el.dataset.id = id;
		const content = el.createDiv({ cls: 'mm-content' });
		const toggle = el.createDiv({ cls: 'mm-toggle' });
		const sizeBar = el.createDiv({ cls: ['mm-size-bar', 'is-hidden'] });
		for (const sz of ['s', 'm', 'l'] as CardSize[]) {
			const btn = sizeBar.createEl('button', {
				cls: 'mm-size-btn',
				text: sz.toUpperCase(),
				attr: { type: 'button', title: `Size ${sz.toUpperCase()}` },
			});
			btn.dataset.size = sz;
			btn.addEventListener('pointerdown', (e) => {
				e.stopPropagation();
				e.preventDefault();
			});
			btn.addEventListener('click', (e) => {
				e.stopPropagation();
				e.preventDefault();
				void this.setNodeSize(id, sz);
			});
		}
		const nv: NodeView = {
			el,
			content,
			toggle,
			sizeBar,
			renderedText: null,
			renderSeq: 0,
			pendingText: null,
			component: null,
		};

		content.addEventListener('input', () => {
			if (this.inlineEditor.editing?.id === id) this.scheduleRelayout();
		});
		content.addEventListener('keydown', (e) => this.inlineEditor.onKeyDown(e, id));
		content.addEventListener('blur', () => {
			this.timers.setTimeout(() => {
				if (this.inlineEditor.editing?.id !== id || this.inlineEditor.embedPickerOpen) return;
				const active = content.doc.activeElement;
				if (active === content) return;
				if (!active || active === content.doc.body || this.containerEl.contains(active)) {
					content.focus({ preventScroll: true });
				} else {
					this.inlineEditor.commitEdit();
				}
			}, 0);
		});
		content.addEventListener('paste', (e) => {
			if (this.inlineEditor.editing?.id !== id) return;
			const imageFile = extractClipboardImage(e.clipboardData);
			if (imageFile) {
				e.preventDefault();
				e.stopPropagation();
				void this.clipboard.saveClipboardImage(imageFile, imageFile.name).then((embed) => {
					if (!embed || this.inlineEditor.editing?.id !== id) return;
					content.focus({ preventScroll: true });
					content.doc.execCommand('insertText', false, embed);
					this.scheduleRelayout();
				});
				return;
			}
			const text = e.clipboardData?.getData('text/plain');
			if (text == null) return;
			e.preventDefault();
			content.doc.execCommand('insertText', false, text.replace(/\s*\n\s*/g, ' '));
		});
		this.views.set(id, nv);
		return nv;
	}

	private updateToggle(nv: NodeView, v: Visible) {
		const has = v.node.children.length > 0;
		nv.toggle.toggleClass('is-hidden', !has);
		nv.el.toggleClass('is-collapsed', has && v.node.collapsed);
		nv.toggle.setText(has && v.node.collapsed ? String(countDescendants(v.node)) : '');
	}

	// ─── Camera delegates ──────────────────────────────────────────────────────

	zoomBy(factor: number) {
		this.camera.zoomBy(factor);
	}

	fit(animate = true) {
		this.camera.fit(animate);
	}

	zoomToSelection() {
		this.camera.zoomToNode(this.selectedId);
	}

	// ─── Selection & navigation ────────────────────────────────────────────────

	private select(id: string, reveal = true) {
		this.setSelection([id], id);
		if (reveal) this.camera.ensureVisible(id);
	}

	private setSelection(ids: Iterable<string>, anchor: string | null) {
		const next = new Set(ids);
		for (const old of this.selection) if (!next.has(old)) this.views.get(old)?.el.removeClass('is-selected');
		for (const id of next) this.views.get(id)?.el.addClass('is-selected');
		this.selection = next;
		this.anchorId = anchor;
		this.plugin.notifySelectionChanged?.();
	}

	/** Selected topics without the ones already inside another selected branch. */
	private selectedBranches(includeRoot = false): MindNode[] {
		const out: MindNode[] = [];
		for (const id of this.selection) {
			const node = this.store.nodes.get(id);
			if (!node || (!includeRoot && this.store.isRootNode(node))) continue;
			let p = this.store.parents.get(id);
			let nested = false;
			while (p) {
				if (this.selection.has(p.id)) nested = true;
				p = this.store.parents.get(p.id) ?? null;
			}
			if (!nested) out.push(node);
		}
		const order = new Map<string, number>();
		let i = 0;
		const walk = (n: MindNode) => {
			order.set(n.id, i++);
			for (const c of n.children) walk(c);
		};
		if (this.doc) for (const root of this.doc.roots) walk(root);
		return out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
	}

	private navigate(dir: NavDirection) {
		const id = this.selectedId;
		if (!id) return;
		const res = resolveNavigationTarget(id, dir, this.layoutMode(), this.layout, this.store.nodes, this.store.parents);
		if (res.expandCollapsed) {
			this.toggleCollapse(id);
			return;
		}
		if (res.target) this.select(res.target);
	}

	private deselect() {
		this.setSelection([], null);
		this.selectLink(null);
	}

	// ─── Editing ───────────────────────────────────────────────────────────────

	private async settle() {
		if (this.inlineEditor.editing) this.inlineEditor.commitEdit();
		await this.renderChain;
	}

	async startEdit(id: string, mode: 'end' | 'select' | { replace: string }, newSnapshot?: Snapshot) {
		await this.inlineEditor.startEdit(id, mode, newSnapshot);
	}

	private async formatSelectedNodes(prefix: string, suffix = prefix) {
		const ids = this.selection.size ? Array.from(this.selection) : this.selectedId ? [this.selectedId] : [];
		if (!ids.length) return;
		await this.mutate(() => {
			let changed = false;
			for (const id of ids) {
				const curText = this.store.getNodeText(id);
				if (!curText || !curText.trim()) continue;
				const next = toggleMarkdownWrap(curText, prefix, suffix);
				if (next !== curText) {
					this.store.setNodeText(id, next);
					changed = true;
				}
			}
			return changed ? undefined : false;
		});
	}

	async openEmbedPicker() {
		const id = this.inlineEditor.editing?.id ?? this.selectedId;
		if (!id) return;
		if (!this.inlineEditor.editing) await this.startEdit(id, 'end');
		if (!this.inlineEditor.editing || this.inlineEditor.editing.id !== id) return;
		const nv = this.views.get(id);
		if (!nv) return;
		const content = nv.content;
		const sel = content.win.getSelection();
		const savedRange = sel?.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
		this.inlineEditor.embedPickerOpen = true;
		new EmbedFileModal(
			this.app,
			(file) => {
				this.inlineEditor.embedPickerOpen = false;
				content.focus({ preventScroll: true });
				if (savedRange) {
					const currentSel = content.win.getSelection();
					currentSel?.removeAllRanges();
					currentSel?.addRange(savedRange);
				}
				content.doc.execCommand('insertText', false, `![[${file.path}]]`);
				this.scheduleRelayout();
			},
			() => {
				this.inlineEditor.embedPickerOpen = false;
				if (this.inlineEditor.editing?.id === id) content.focus({ preventScroll: true });
			},
		).open();
	}

	editRootOnOpen() {
		void this.renderChain.then(() => {
			const first = this.doc?.roots[0];
			if (first) void this.startEdit(first.id, 'select');
		});
	}

	// ─── Tree operations ───────────────────────────────────────────────────────

	private async mutate(fn: () => void | false) {
		await this.settle();
		if (!this.doc) return;
		const snap = this.store.snapshot(this.selectedId);
		if (fn() === false) return;
		this.store.pushUndo(snap);
		this.requestSave();
		await this.render(true);
		if (this.selectedId) this.camera.ensureVisible(this.selectedId);
	}

	private async insertNew(parent: MindNode, index: number) {
		const snap = this.store.snapshot(this.selectedId);
		const node = createNode();
		parent.collapsed = false;
		parent.children.splice(index, 0, node);
		this.selectedId = node.id;
		await this.render(true);
		this.camera.ensureVisible(node.id);
		await this.startEdit(node.id, 'end', snap);
	}

	async addTopic(parentId: string) {
		this.inlineEditor.editQueue ??= '';
		try {
			await this.settle();
			const parent = this.store.nodes.get(parentId);
			if (parent) await this.insertNew(parent, parent.children.length);
		} finally {
			this.inlineEditor.editQueue = null;
			this.inlineEditor.editQueueCommit = false;
		}
	}

	async addPreconditions(id: string) {
		await this.settle();
		if (!this.doc) return;
		const node = this.store.nodes.get(id);
		const parent = this.store.parents.get(id);
		if (!node || !parent) return;
		let createdId: string | null = null;
		await this.mutate(() => {
			const created = this.store.insertParentNode(id, PRECONDITION_TEMPLATE);
			if (!created) return false;
			createdId = created.id;
			this.selectedId = created.id;
		});
		if (createdId) await this.startEdit(createdId, 'end');
	}

	async addSibling(id: string, before = false) {
		this.inlineEditor.editQueue ??= '';
		try {
			await this.settle();
			const node = this.store.nodes.get(id);
			const parent = this.store.parents.get(id);
			if (!node) return;
			if (!parent) return await this.insertNew(node, node.children.length);
			const idx = parent.children.indexOf(node);
			await this.insertNew(parent, before ? idx : idx + 1);
		} finally {
			this.inlineEditor.editQueue = null;
			this.inlineEditor.editQueueCommit = false;
		}
	}

	async addCentralTopic(worldPos?: Point) {
		this.inlineEditor.editQueue ??= '';
		try {
			await this.settle();
			if (!this.doc) return;
			const snap = this.store.snapshot(this.selectedId);
			const root = createNode('', undefined, worldPos);
			this.doc.roots.push(root);
			this.selectedId = root.id;
			await this.render(true);
			this.camera.ensureVisible(root.id);
			await this.startEdit(root.id, 'end', snap);
		} finally {
			this.inlineEditor.editQueue = null;
			this.inlineEditor.editQueueCommit = false;
		}
	}

	async resetTreePositions() {
		if (!this.doc) return;
		await this.mutate(() => {
			let changed = false;
			for (const r of this.doc!.roots) {
				if (r.pos) {
					delete r.pos;
					changed = true;
				}
			}
			return changed ? undefined : false;
		});
	}

	async addFloatingNote(worldPos?: Point, initialText = '') {
		this.inlineEditor.editQueue ??= '';
		try {
			await this.settle();
			if (!this.doc) return;
			const pos = worldPos ?? this.defaultFloatingPos();
			const snap = this.store.snapshot(this.selectedId);
			const f = createFloatingNode(initialText, pos.x, pos.y);
			this.doc.floating.push(f);
			this.selectedId = f.id;
			await this.render(true);
			this.camera.ensureVisible(f.id);
			if (initialText) {
				this.store.pushUndo(snap);
				this.requestSave();
			} else {
				await this.startEdit(f.id, 'end', snap);
			}
		} finally {
			this.inlineEditor.editQueue = null;
			this.inlineEditor.editQueueCommit = false;
		}
	}

	async addFloatingEmbed(worldPos?: Point) {
		await this.settle();
		if (!this.doc) return;
		const pos = worldPos ?? this.defaultFloatingPos();
		new EmbedFileModal(
			this.app,
			(file) => {
				void this.addFloatingNote(pos, `![[${file.path}]]`);
			},
			() => this.focusViewport(),
		).open();
	}

	private defaultFloatingPos(): Point {
		const vw = this.viewportEl.clientWidth || 800;
		const vh = this.viewportEl.clientHeight || 600;
		return this.camera.toWorld({ x: vw / 2, y: vh / 2 });
	}

	private pruneOrphanLinks() {
		this.selectedLinkId = this.store.pruneOrphanLinks(this.selectedLinkId);
	}

	async deleteNode(id: string) {
		const floating = this.store.floatings.get(id);
		if (floating && this.doc) {
			await this.mutate(() => {
				this.doc!.floating.remove(floating);
				this.pruneOrphanLinks();
				this.selectedId = null;
			});
			return;
		}
		const node = this.store.nodes.get(id);
		const parent = this.store.parents.get(id);
		if (!node) return;
		if (!parent) {
			if (!this.doc || this.doc.roots.length <= 1) return;
			const idx = this.doc.roots.indexOf(node);
			if (idx < 0) return;
			const next = this.doc.roots[idx + 1] ?? this.doc.roots[idx - 1];
			await this.mutate(() => {
				this.doc!.roots.splice(idx, 1);
				this.pruneOrphanLinks();
				this.selectedId = next?.id ?? null;
			});
			return;
		}
		const idx = parent.children.indexOf(node);
		const next = parent.children[idx + 1] ?? parent.children[idx - 1] ?? parent;
		await this.mutate(() => {
			parent.children.splice(idx, 1);
			this.pruneOrphanLinks();
			this.selectedId = next.id;
		});
	}

	/** Delete every selected branch / floating card / selected link at once (one undo step). */
	async deleteSelection() {
		if (this.selectedLinkId) {
			await this.deleteLink(this.selectedLinkId);
			return;
		}
		const selectedFloatings = Array.from(this.selection)
			.map((id) => this.store.floatings.get(id))
			.filter((f): f is FloatingNode => !!f);
		const branches = this.selectedBranches();
		if (branches.length === 0 && selectedFloatings.length === 0) {
			if (this.selectedId) await this.deleteNode(this.selectedId);
			return;
		}
		if (branches.length === 1 && selectedFloatings.length === 0) return this.deleteNode(branches[0].id);
		if (branches.length === 0 && selectedFloatings.length === 1) return this.deleteNode(selectedFloatings[0].id);
		const parent = branches[0] ? this.store.parents.get(branches[0].id) : null;
		await this.mutate(() => {
			for (const n of branches) this.store.parents.get(n.id)?.children.remove(n);
			for (const f of selectedFloatings) this.doc?.floating.remove(f);
			this.pruneOrphanLinks();
			this.selectedId = parent && this.store.nodes.has(parent.id) ? parent.id : null;
		});
	}

	async outdent(id: string) {
		const node = this.store.nodes.get(id);
		const parent = this.store.parents.get(id);
		const grand = parent ? this.store.parents.get(parent.id) : null;
		if (!node || !parent || !grand) return;
		await this.mutate(() => {
			parent.children.remove(node);
			grand.children.splice(grand.children.indexOf(parent) + 1, 0, node);
		});
	}

	async moveSibling(id: string, delta: number) {
		const node = this.store.nodes.get(id);
		const parent = this.store.parents.get(id);
		if (!node || !parent) return;
		const i = parent.children.indexOf(node);
		const j = i + delta;
		if (j < 0 || j >= parent.children.length) return;
		await this.mutate(() => {
			parent.children.splice(i, 1);
			parent.children.splice(j, 0, node);
		});
	}

	private async moveNodes(ids: string[], target: DropTarget) {
		const nodes = ids
			.map((id) => this.store.nodes.get(id))
			.filter((n): n is MindNode => !!n && !!this.store.parents.get(n.id));
		const targetNode = this.store.nodes.get(target.id);
		const targetParent = this.store.parents.get(target.id);
		if (!nodes.length || !targetNode) return;
		if (target.mode !== 'inside' && !targetParent) return;
		await this.mutate(() => {
			for (const n of nodes) this.store.parents.get(n.id)!.children.remove(n);
			if (target.mode === 'inside') {
				targetNode.collapsed = false;
				targetNode.children.push(...nodes);
			} else {
				const idx = targetParent!.children.indexOf(targetNode);
				targetParent!.children.splice(target.mode === 'before' ? idx : idx + 1, 0, ...nodes);
			}
			this.setSelection(
				nodes.map((n) => n.id),
				nodes[0].id,
			);
		});
	}

	toggleCollapse(id: string) {
		const node = this.store.nodes.get(id);
		if (!node || !node.children.length) return;
		node.collapsed = !node.collapsed;
		void this.render(true).then(() => this.camera.ensureVisible(id));
	}

	private setAllCollapsed(collapsed: boolean) {
		if (!this.doc) return;
		const walk = (n: MindNode, depth: number) => {
			if (depth === 0 && !collapsed) n.collapsed = false;
			else if (depth > 0) n.collapsed = collapsed && n.children.length > 0;
			for (const c of n.children) walk(c, depth + 1);
		};
		for (const root of this.doc.roots) walk(root, 0);
		if (collapsed && this.selectedId) {
			let cur = this.store.nodes.get(this.selectedId);
			while (cur && this.store.parents.get(cur.id) && !this.store.isRootNode(this.store.parents.get(cur.id))) {
				cur = this.store.parents.get(cur.id)!;
			}
			if (cur) this.selectedId = cur.id;
		}
		void this.render(true).then(() => this.fit());
	}

	expandAll() {
		this.setAllCollapsed(false);
	}

	collapseAll() {
		this.setAllCollapsed(true);
	}

	undo() {
		const restored = this.store.popUndo(this.selectedId);
		if (!restored) return;
		this.selectedId = restored.selected;
		this.requestSave();
		void this.render(true).then(() => this.selectedId && this.camera.ensureVisible(this.selectedId));
	}

	redo() {
		const restored = this.store.popRedo(this.selectedId);
		if (!restored) return;
		this.selectedId = restored.selected;
		this.requestSave();
		void this.render(true).then(() => this.selectedId && this.camera.ensureVisible(this.selectedId));
	}

	// ─── Input ─────────────────────────────────────────────────────────────────

	private onKeyDown(e: KeyboardEvent) {
		if (this.inlineEditor.editing || e.isComposing || !this.doc) return;
		const t = e.target as HTMLElement;
		if (t !== this.viewportEl && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
		if (this.inlineEditor.editQueue !== null) {
			if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) this.inlineEditor.editQueue += e.key;
			else if (e.key === 'Backspace') this.inlineEditor.editQueue = this.inlineEditor.editQueue.slice(0, -1);
			else if (e.key === 'Enter') this.inlineEditor.editQueueCommit = true;
			e.preventDefault();
			e.stopPropagation();
			return;
		}
		const mod = Platform.isMacOS ? e.metaKey : e.ctrlKey;
		const key = e.key;
		const sel = this.selectedId ? this.store.nodes.get(this.selectedId) : undefined;
		const isRoot = this.store.isRootNode(sel);
		const run = (fn: () => unknown) => {
			e.preventDefault();
			e.stopPropagation();
			void fn();
		};

		if (sel || this.store.isFloatingId(this.selectedId) || this.selectedLinkId) {
			if (key === 'Escape') {
				if (this.connecting) return run(() => this.cancelConnecting());
				return run(() => this.deselect());
			}
		} else if (key === 'Escape' && this.connecting) {
			return run(() => this.cancelConnecting());
		}

		if (mod && !e.altKey) {
			const k = key.toLowerCase();
			if (k === 'z') return run(() => (e.shiftKey ? this.redo() : this.undo()));
			if (k === 'y') return run(() => this.redo());
			const targetId = sel?.id ?? (this.store.isFloatingId(this.selectedId) ? this.selectedId! : null);
			if (k === 'c' && targetId) return run(() => this.clipboard.copy(targetId));
			if (k === 'x' && targetId) return run(() => this.clipboard.cut(targetId));
			if (k === 'v') return run(() => this.clipboard.paste());
			if (e.shiftKey && k === 'e' && (sel || this.store.isFloatingId(this.selectedId))) return run(() => this.openEmbedPicker());
			if (e.shiftKey && k === 'l' && (sel || this.store.isFloatingId(this.selectedId))) {
				return run(() => this.selectedId && this.startConnecting(this.selectedId));
			}
			if (!e.shiftKey && k === 'b' && (sel || this.store.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('**'));
			if (!e.shiftKey && k === 'i' && (sel || this.store.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('*'));
			if (e.shiftKey && k === 's' && (sel || this.store.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('~~'));
			if (!e.shiftKey && k === 'e' && (sel || this.store.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('`'));
			if (e.shiftKey && k === 'h' && (sel || this.store.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('=='));
			if ((key === '.' || e.code === 'Period') && sel) {
				return run(() => {
					for (const id of this.selection) this.toggleCollapse(id);
				});
			}
			if (k === 'a') return run(() => this.setSelection(this.layout.keys(), this.selectedId ?? this.doc!.roots[0]?.id ?? null));
			return;
		}
		if (e.altKey) {
			if (sel && key === 'ArrowUp') return run(() => this.moveSibling(sel.id, -1));
			if (sel && key === 'ArrowDown') return run(() => this.moveSibling(sel.id, 1));
			return;
		}
		if (e.shiftKey && e.code === 'Digit1') return run(() => this.fit());
		if (e.shiftKey && e.code === 'Digit2') return run(() => this.zoomToSelection());

		switch (key) {
			case 'Tab':
				return run(() => sel && (e.shiftKey ? this.outdent(sel.id) : this.addTopic(sel.id)));
			case 'Enter':
				return run(() => sel && (isRoot ? this.addTopic(sel.id) : this.addSibling(sel.id, e.shiftKey)));
			case ' ':
				if (!e.repeat) this.space = { used: false };
				this.viewportEl.addClass('is-space');
				e.preventDefault();
				e.stopPropagation();
				return;
			case 'F2':
				return run(() => this.selectedId && this.startEdit(this.selectedId, 'end'));
			case 'Backspace':
			case 'Delete':
				return run(() => this.deleteSelection());
			case 'ArrowUp':
			case 'ArrowDown':
			case 'ArrowLeft':
			case 'ArrowRight':
				if (!sel) {
					const first = this.doc!.roots[0];
					if (first) return run(() => this.select(first.id));
				}
				break;
		}
		switch (key) {
			case 'ArrowUp':
				return run(() => this.navigate('up'));
			case 'ArrowDown':
				return run(() => this.navigate('down'));
			case 'ArrowLeft':
				return run(() => this.navigate('left'));
			case 'ArrowRight':
				return run(() => this.navigate('right'));
			case 'Escape':
				if (sel || this.selectedLinkId) run(() => this.deselect());
				return;
			case 'Home': {
				const root = this.store.rootOfNode(this.selectedId);
				if (root) return run(() => this.select(root.id));
				return;
			}
			case '?':
				return run(() => new ShortcutsModal(this.app).open());
		}
	}

	private onWheel(e: WheelEvent) {
		e.preventDefault();
		let dx = e.deltaX;
		let dy = e.deltaY;
		if (e.deltaMode === 1) {
			dx *= 16;
			dy *= 16;
		}
		const zoom = e.ctrlKey || e.metaKey || (this.plugin.settings.wheelBehavior === 'zoom' && !e.shiftKey);
		if (zoom) {
			const p = this.camera.toViewport(e);
			this.camera.zoomAt(p.x, p.y, this.camera.cam.k * Math.exp(-clamp(dy, -50, 50) * 0.008), false);
			return;
		}
		if (e.shiftKey && !dx) {
			dx = dy;
			dy = 0;
		}
		this.camera.cancelAnimation();
		this.camera.cam.x -= dx;
		this.camera.cam.y -= dy;
		this.camera.apply();
	}

	private clearMarquee() {
		if (!this.marquee) return;
		const { pointerId, el } = this.marquee;
		el.remove();
		this.marquee = null;
		this.pointers.delete(pointerId);
		if (this.viewportEl.hasPointerCapture(pointerId)) {
			try {
				this.viewportEl.releasePointerCapture(pointerId);
			} catch {
				// ignore if capture was already released
			}
		}
	}

	private onPointerDown(e: PointerEvent) {
		const target = e.target as HTMLElement;
		if (this.inlineEditor.editing && target.closest('.is-editing')) return;
		if (this.inlineEditor.editing) this.inlineEditor.commitEdit();
		if (target.closest('.mm-toggle') || target.closest('.mm-size-bar') || target.closest('.mm-todo-checkbox')) return;
		if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
		if (Platform.isMacOS && e.button === 0 && e.ctrlKey) return;

		const pt = this.camera.toViewport(e);
		this.lastPointerWorld = this.camera.toWorld(pt);

		if (this.connecting && e.button === 0) {
			const nodeEl = target.closest('.mm-node') as HTMLElement | null;
			const targetId = nodeEl && !nodeEl.hasClass('mm-exiting') ? nodeEl.dataset.id : undefined;
			const fromId = this.connecting.fromId;
			this.cancelConnecting();
			if (targetId && targetId !== fromId && this.store.hasRuntimeId(targetId)) {
				void this.createCrossLink(fromId, targetId);
			}
			return;
		}

		const bendHandle = target.closest('.mm-link-handle') as SVGCircleElement | null;
		if (bendHandle && e.button === 0) {
			const linkId = bendHandle.dataset.linkId;
			const link = linkId ? this.doc?.links.find((l) => l.id === linkId) : undefined;
			if (linkId && link) {
				const geom = computeLinkGeometry(link, (sid) => this.store.runtimeIdForStable(sid), this.layout);
				if (geom) {
					this.focusViewport();
					this.bendDrag = {
						linkId,
						pointerId: e.pointerId,
						mid: geom.mid,
						snapshot: this.store.snapshot(this.selectedId),
						moved: false,
					};
					this.viewportEl.setPointerCapture(e.pointerId);
					return;
				}
			}
		}

		const linkHit = (target.closest('.mm-link-hit') ?? target.closest('.mm-link-label')) as HTMLElement | null;
		if (linkHit && e.button === 0) {
			const linkId = linkHit.dataset.linkId;
			if (linkId) {
				this.focusViewport();
				this.selectLink(linkId);
				return;
			}
		}

		const onLink = !!target.closest('a');
		this.pointers.set(e.pointerId, pt);
		this.focusViewport();
		if (this.pointers.size === 2) return this.startPinch();
		if (this.pointers.size > 2) return;
		this.camera.cancelAnimation();

		const nodeEl = target.closest('.mm-node') as HTMLElement | null;
		const id = nodeEl && !nodeEl.hasClass('mm-exiting') ? nodeEl.dataset.id : undefined;
		const panning = e.button === 1 || !!this.space || e.pointerType === 'touch';
		if (this.space) this.space.used = true;
		if (id && e.button === 0 && !this.space && this.store.hasRuntimeId(id)) {
			this.selectLink(null);
			if (e.shiftKey || e.metaKey) {
				const next = new Set(this.selection);
				if (next.has(id)) next.delete(id);
				else next.add(id);
				this.setSelection(next, next.has(id) ? id : (next.values().next().value ?? null));
				return;
			}
			const wasSelected = this.selectedId === id;
			if (this.selection.has(id) && this.selection.size > 1) this.anchorId = id;
			else this.select(id, false);
			const kind: DragState['kind'] = this.store.floatings.has(id)
				? 'floating'
				: this.store.isRootNode(this.store.nodes.get(id))
					? 'root'
					: 'node';
			this.drag = {
				id,
				pointerId: e.pointerId,
				start: pt,
				active: false,
				wasSelected,
				pointerType: e.pointerType,
				kind,
				target: null,
				embedLink: this.getEmbeddedLink(id, target),
				youtubeUrl: this.getYouTubeUrl(id, target),
				linkUrl: this.getLinkPreviewUrl(id, target),
			};
		} else if (panning) {
			this.pan = { pointerId: e.pointerId, start: pt, cam: { ...this.camera.cam }, moved: false };
		} else if (e.button === 0) {
			this.clearMarquee();
			this.selectLink(null);
			const el = this.viewportEl.createDiv({ cls: 'mm-marquee' });
			el.hide();
			this.marquee = {
				pointerId: e.pointerId,
				start: pt,
				additive: e.shiftKey || e.metaKey,
				base: new Set(this.selection),
				el,
				moved: false,
			};
		} else {
			this.pointers.delete(e.pointerId);
			return;
		}
		if (!onLink || !this.drag) this.viewportEl.setPointerCapture(e.pointerId);
	}

	private startPinch() {
		if (this.drag?.active) {
			this.drag.target = null;
			this.finishDrag(this.drag);
		}
		this.drag = null;
		this.pan = null;
		const [a, b] = Array.from(this.pointers.values());
		this.pinch = {
			dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
			center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
			cam: { ...this.camera.cam },
		};
	}

	private onPointerMove(e: PointerEvent) {
		const pt = this.camera.toViewport(e);
		this.lastPointerWorld = this.camera.toWorld(pt);
		if (this.connecting) {
			this.connecting.cursorWorld = this.camera.toWorld(pt);
			this.updateConnectingPreview();
		}
		if (this.bendDrag?.pointerId === e.pointerId) {
			const w = this.camera.toWorld(pt);
			const link = this.doc?.links.find((l) => l.id === this.bendDrag!.linkId);
			if (link) {
				this.bendDrag.moved = true;
				const dx = Math.round((w.x - this.bendDrag.mid.x) * 2);
				const dy = Math.round((w.y - this.bendDrag.mid.y) * 2);
				link.bend = { dx, dy };
				this.linkRenderer.render();
			}
			return;
		}
		if (!this.pointers.has(e.pointerId)) return;
		this.pointers.set(e.pointerId, pt);

		if (this.pinch && this.pointers.size >= 2) {
			const [a, b] = Array.from(this.pointers.values());
			const dist = Math.hypot(a.x - b.x, a.y - b.y);
			const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
			const p = this.pinch;
			const k = clamp((p.cam.k * dist) / p.dist, MIN_ZOOM, MAX_ZOOM);
			const wx = (p.center.x - p.cam.x) / p.cam.k;
			const wy = (p.center.y - p.cam.y) / p.cam.k;
			this.camera.cam = { k, x: c.x - wx * k, y: c.y - wy * k };
			this.camera.apply();
			return;
		}

		const m = this.marquee;
		if (m?.pointerId === e.pointerId) {
			if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
				this.clearMarquee();
				return;
			}
			if (!m.moved && Math.hypot(pt.x - m.start.x, pt.y - m.start.y) < 4) return;
			m.moved = true;
			const x = Math.min(pt.x, m.start.x);
			const y = Math.min(pt.y, m.start.y);
			const w = Math.abs(pt.x - m.start.x);
			const h = Math.abs(pt.y - m.start.y);
			m.el.show();
			m.el.style.transform = `translate(${x}px, ${y}px)`;
			m.el.style.width = `${w}px`;
			m.el.style.height = `${h}px`;
			const a = this.camera.toWorld({ x, y });
			const b = this.camera.toWorld({ x: x + w, y: y + h });
			const hits: string[] = [];
			for (const [id, p] of this.layout) {
				if (p.x < b.x && p.x + p.w > a.x && p.y - p.h / 2 < b.y && p.y + p.h / 2 > a.y) hits.push(id);
			}
			const ids = m.additive ? new Set([...m.base, ...hits]) : new Set(hits);
			this.setSelection(ids, hits[hits.length - 1] ?? (m.additive ? this.anchorId : null));
			return;
		}

		const pan = this.pan;
		if (pan?.pointerId === e.pointerId) {
			const dx = pt.x - pan.start.x;
			const dy = pt.y - pan.start.y;
			if (!pan.moved && Math.hypot(dx, dy) > 3) {
				pan.moved = true;
				this.viewportEl.addClass('is-panning');
			}
			if (pan.moved) {
				this.camera.cam = { x: pan.cam.x + dx, y: pan.cam.y + dy, k: this.camera.cam.k };
				this.camera.apply();
			}
			return;
		}

		const d = this.drag;
		if (d?.pointerId !== e.pointerId) return;
		if (!d.active) {
			if (Math.hypot(pt.x - d.start.x, pt.y - d.start.y) < 6) return;
			if (this.inlineEditor.editing) return;
			if (!this.viewportEl.hasPointerCapture(d.pointerId)) this.viewportEl.setPointerCapture(d.pointerId);
			if (!this.beginDrag(d)) {
				this.drag = null;
				this.pan = { pointerId: e.pointerId, start: d.start, cam: { ...this.camera.cam }, moved: true };
				this.viewportEl.addClass('is-panning');
				return;
			}
		}
		this.updateDrag(d, pt);
	}

	private onPointerUp(e: PointerEvent) {
		if (this.bendDrag?.pointerId === e.pointerId) {
			if (this.viewportEl.hasPointerCapture(e.pointerId)) this.viewportEl.releasePointerCapture(e.pointerId);
			const bd = this.bendDrag;
			this.bendDrag = null;
			this.linkRenderer.render();
			if (bd.moved && e.type === 'pointerup') {
				this.store.pushUndo(bd.snapshot);
				this.requestSave();
			}
			return;
		}
		this.pointers.delete(e.pointerId);
		if (this.viewportEl.hasPointerCapture(e.pointerId)) this.viewportEl.releasePointerCapture(e.pointerId);

		if (this.pinch) {
			if (this.pointers.size < 2) this.pinch = null;
			return;
		}
		const m = this.marquee;
		if (m?.pointerId === e.pointerId) {
			m.el.remove();
			this.marquee = null;
			if (!m.moved && !m.additive && e.type === 'pointerup') this.deselect();
			return;
		}
		if (this.pan?.pointerId === e.pointerId) {
			this.pan = null;
			this.viewportEl.removeClass('is-panning');
			return;
		}
		const d = this.drag;
		if (d?.pointerId !== e.pointerId) return;
		this.drag = null;
		if (d.active) {
			if (e.type !== 'pointerup') d.target = null;
			this.finishDrag(d);
			return;
		}
		if (e.type !== 'pointerup') {
			this.lastTap = { id: '', time: 0 };
			return;
		}
		if (this.selection.size > 1) this.select(d.id, false);
		const now = Date.now();
		if (
			this.lastTap.id === d.id &&
			this.lastTap.embedLink === d.embedLink &&
			this.lastTap.youtubeUrl === d.youtubeUrl &&
			this.lastTap.linkUrl === d.linkUrl &&
			now - this.lastTap.time < 350
		) {
			this.lastTap = { id: '', time: 0 };
			if (!this.openNodeTarget(d.id, d.embedLink, d.youtubeUrl, d.linkUrl)) void this.startEdit(d.id, 'select');
			return;
		}
		this.lastTap = { id: d.id, time: now, embedLink: d.embedLink, youtubeUrl: d.youtubeUrl, linkUrl: d.linkUrl };
		if (d.pointerType !== 'mouse' && d.wasSelected) void this.startEdit(d.id, 'end');
		else this.camera.ensureVisible(d.id);
	}

	private getEmbeddedLink(id: string, target?: HTMLElement | null): string | null {
		const nv = this.views.get(id);
		const nodeText = this.store.getNodeText(id);
		if (!nv || nodeText === undefined) return null;
		if (this.inlineEditor.editing?.id !== id) {
			let embed = target?.closest('.internal-embed') as HTMLElement | null;
			if (embed && !nv.content.contains(embed)) embed = null;
			while (embed?.parentElement?.closest('.internal-embed')) {
				embed = embed.parentElement.closest('.internal-embed') as HTMLElement | null;
			}
			embed ??= nv.content.querySelector('.internal-embed') as HTMLElement | null;
			const src = embed?.getAttribute('src') ?? embed?.getAttribute('data-href');
			if (src) return src;
		}
		const text = this.inlineEditor.editing?.id === id ? (nv.content.textContent ?? '') : nodeText;
		const wiki = /!\[\[([^\]\n]+)\]\]/.exec(text);
		if (wiki) return wiki[1].split('|')[0].trim() || null;
		const md = /!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+["'][^\n]*["'])?\s*\)/.exec(text);
		const link = md?.[1] ?? md?.[2];
		if (!link || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(link)) return null;
		try {
			return decodeURI(link);
		} catch {
			return link;
		}
	}

	private getYouTubeUrl(id: string, target?: HTMLElement | null): string | null {
		const nv = this.views.get(id);
		const nodeText = this.store.getNodeText(id);
		if (!nv || nodeText === undefined) return null;
		if (this.inlineEditor.editing?.id !== id) {
			const card = target?.closest('.mm-yt-card') as HTMLElement | null;
			if (card && nv.content.contains(card) && card.dataset.youtubeUrl) return card.dataset.youtubeUrl;
			const existing = nv.content.querySelector('.mm-yt-card') as HTMLElement | null;
			if (existing?.dataset.youtubeUrl) return existing.dataset.youtubeUrl;
		}
		const text = this.inlineEditor.editing?.id === id ? (nv.content.textContent ?? '') : nodeText;
		return findYouTubeInText(text)?.url ?? null;
	}

	private getLinkPreviewUrl(id: string, target?: HTMLElement | null): string | null {
		const nv = this.views.get(id);
		const nodeText = this.store.getNodeText(id);
		if (!nv || nodeText === undefined) return null;
		if (target !== undefined) {
			if (this.inlineEditor.editing?.id === id) return null;
			const card = target?.closest('.mm-og-card') as HTMLElement | null;
			return card && nv.content.contains(card) && card.dataset.linkUrl ? card.dataset.linkUrl : null;
		}
		if (this.inlineEditor.editing?.id !== id) {
			const existing = nv.content.querySelector('.mm-og-card') as HTMLElement | null;
			if (existing?.dataset.linkUrl) return existing.dataset.linkUrl;
		}
		if (!this.plugin.settings.linkPreviews) return null;
		const text = this.inlineEditor.editing?.id === id ? (nv.content.textContent ?? '') : nodeText;
		return findPreviewUrlInText(text);
	}

	openSelectedEmbeddedFile(): boolean {
		const id = this.inlineEditor.editing?.id ?? this.selectedId;
		return id ? this.openNodeTarget(id) : false;
	}

	private openNodeTarget(
		id: string,
		embedLink: string | null = this.getEmbeddedLink(id),
		youtubeUrl: string | null = this.getYouTubeUrl(id),
		linkUrl: string | null = this.getLinkPreviewUrl(id),
	): boolean {
		if (embedLink) return this.openEmbeddedFile(id, embedLink);
		if (youtubeUrl) {
			if (this.inlineEditor.editing) this.inlineEditor.commitEdit();
			window.open(youtubeUrl, '_blank', 'noopener,noreferrer');
			return true;
		}
		if (linkUrl) {
			if (this.inlineEditor.editing) this.inlineEditor.commitEdit();
			window.open(linkUrl, '_blank', 'noopener,noreferrer');
			return true;
		}
		return false;
	}

	private openEmbeddedFile(id: string, link: string | null = this.getEmbeddedLink(id)): boolean {
		if (!link) return false;
		const sourcePath = this.file?.path ?? '';
		const { path } = parseLinktext(link);
		const dest = path ? this.app.metadataCache.getFirstLinkpathDest(path, sourcePath) : this.file;
		if (!dest) {
			new Notice(`Embedded file not found: ${path}`);
			return true;
		}
		if (this.inlineEditor.editing) this.inlineEditor.commitEdit();
		void this.app.workspace.openLinkText(link, sourcePath, false).catch((err) => {
			console.error('Could not open embedded mindmap file', err);
			new Notice(`Could not open embedded file: ${path}`);
		});
		return true;
	}

	private beginDrag(d: DragState): boolean {
		const nv = this.views.get(d.id);
		const p = this.layout.get(d.id);
		if (!nv || !p) return false;

		if (d.kind === 'floating') {
			const f = this.store.floatings.get(d.id);
			if (!f) return false;
			d.active = true;
			d.origPos = { x: f.x, y: f.y };
			d.snapshot = this.store.snapshot(this.selectedId);
			this.draggedFloatingId = f.id;
			nv.el.addClass('is-dragging-floating');
			this.viewportEl.addClass('is-dragging');
			return true;
		}

		if (d.kind === 'root') {
			const root = this.store.nodes.get(d.id);
			if (!root) return false;
			d.active = true;
			d.origPos = { x: root.pos?.x ?? p.x + p.w / 2, y: root.pos?.y ?? p.y };
			d.snapshot = this.store.snapshot(this.selectedId);
			this.viewportEl.addClass('is-dragging');
			this.contentEl.addClass('mm-no-anim');
			return true;
		}

		const node = this.store.nodes.get(d.id);
		if (!node || !this.store.parents.get(d.id)) return false;
		d.active = true;
		d.subtree = new Set();
		const walk = (n: MindNode) => {
			d.subtree!.add(n.id);
			for (const c of n.children) walk(c);
		};
		d.movers = this.selection.has(d.id) ? this.selectedBranches().map((n) => n.id) : [d.id];
		if (!d.movers.includes(d.id)) d.movers.unshift(d.id);
		for (const id of d.movers) {
			const n = this.store.nodes.get(id);
			if (n) walk(n);
		}
		for (const id of d.subtree) {
			this.views.get(id)?.el.addClass('is-drag-source');
			this.edges.get(id)?.classList.add('is-drag-source');
		}
		const ghost = nv.el.cloneNode(true) as HTMLElement;
		ghost.removeClass('is-selected', 'mm-entering', 'is-drag-source');
		ghost.addClass('mm-ghost');
		this.nodesEl.appendChild(ghost);
		d.ghost = ghost;
		const w = this.camera.toWorld(d.start);
		d.offset = { x: w.x - p.x, y: w.y - (p.y - p.h / 2) };
		this.viewportEl.addClass('is-dragging');
		return true;
	}

	private updateDrag(d: DragState, pt: Point) {
		if (d.kind === 'floating') {
			const f = this.store.floatings.get(d.id);
			if (!f || !d.origPos) return;
			const w0 = this.camera.toWorld(d.start);
			const w1 = this.camera.toWorld(pt);
			f.x = Math.round(d.origPos.x + (w1.x - w0.x));
			f.y = Math.round(d.origPos.y + (w1.y - w0.y));
			const p = this.layout.get(f.id);
			const nv = this.views.get(f.id);
			if (p && nv) {
				p.x = f.x - p.w / 2;
				p.y = f.y;
				nv.el.style.transform = nodeTransform(p.x, p.y, p.h, 1);
			}
			this.linkRenderer.render();
			if (this.plugin.settings.avoidFloatingOverlap) {
				this.layoutAnimator.scheduleLiveDragGapUpdate(() => !!this.drag?.active && this.drag.kind === 'floating');
			}
			return;
		}
		if (d.kind === 'root') {
			const root = this.store.nodes.get(d.id);
			if (!root || !d.origPos || !this.doc) return;
			const w0 = this.camera.toWorld(d.start);
			const w1 = this.camera.toWorld(pt);
			root.pos = {
				x: Math.round(d.origPos.x + (w1.x - w0.x)),
				y: Math.round(d.origPos.y + (w1.y - w0.y)),
			};
			// Lightweight position-only update instead of full async render per pointermove.
			this.layoutAnimator.applyRootDragPositions(this.doc);
			return;
		}
		const w = this.camera.toWorld(pt);
		d.ghost!.style.transform = `translate(${r1(w.x - d.offset!.x)}px, ${r1(w.y - d.offset!.y)}px) scale(1.04)`;
		const t = findDropTarget(w, d.subtree!, this.layout, (id) => this.store.floatings.has(id));
		if (t?.id === d.target?.id && t?.mode === d.target?.mode) return;
		this.clearDropIndicator(d);
		d.target = t;
		if (t) this.views.get(t.id)?.el.addClass(`mm-drop-${t.mode}`);
	}

	private clearDropIndicator(d: DragState) {
		if (d.target) this.views.get(d.target.id)?.el.removeClass('mm-drop-inside', 'mm-drop-before', 'mm-drop-after');
	}

	private finishDrag(d: DragState) {
		if (d.kind === 'floating') {
			this.layoutAnimator.cancelLiveDrag();
			this.views.get(d.id)?.el.removeClass('is-dragging-floating');
			this.draggedFloatingId = null;
			this.viewportEl.removeClass('is-dragging');
			this.contentEl.removeClass('mm-no-anim');
			if (d.snapshot) {
				this.store.pushUndo(d.snapshot);
				this.requestSave();
			}
			void this.render(true);
			return;
		}
		if (d.kind === 'root') {
			this.viewportEl.removeClass('is-dragging');
			this.contentEl.removeClass('mm-no-anim');
			if (d.snapshot) {
				this.store.pushUndo(d.snapshot);
				this.requestSave();
			}
			void this.render(false);
			return;
		}
		this.clearDropIndicator(d);
		this.viewportEl.removeClass('is-dragging');
		for (const id of d.subtree ?? []) {
			this.views.get(id)?.el.removeClass('is-drag-source');
			this.edges.get(id)?.classList.remove('is-drag-source');
		}
		const nv = this.views.get(d.id);
		if (nv && d.ghost) {
			nv.el.addClass('mm-entering');
			nv.el.style.transform = d.ghost.style.transform.replace(/scale\([^)]*\)/, 'scale(1)');
			void nv.el.offsetWidth;
			nv.el.removeClass('mm-entering');
		}
		d.ghost?.remove();
		if (d.target) void this.moveNodes(d.movers ?? [d.id], d.target);
		else void this.render(true);
	}

	// ─── Cross-links ───────────────────────────────────────────────────────────

	private selectLink(linkId: string | null) {
		if (this.selectedLinkId === linkId) return;
		if (linkId) this.setSelection([], null);
		this.selectedLinkId = linkId;
		this.linkRenderer.render();
		this.plugin.notifySelectionChanged?.();
	}

	private startConnecting(fromId: string) {
		this.cancelConnecting();
		const p = this.layout.get(fromId);
		if (!p) return;
		const previewPath = this.linksEl.createSvg('path', { cls: 'mm-link-preview' });
		previewPath.setAttribute('marker-end', 'url(#mm-link-arrow-selected)');
		this.connecting = {
			fromId,
			previewPath,
			cursorWorld: { x: p.x + p.w / 2, y: p.y },
		};
		this.viewportEl.addClass('is-connecting');
		this.updateConnectingPreview();
	}

	private cancelConnecting() {
		if (!this.connecting) return;
		this.connecting.previewPath.remove();
		this.connecting = null;
		this.viewportEl.removeClass('is-connecting');
	}

	private updateConnectingPreview() {
		if (!this.connecting) return;
		const p = this.layout.get(this.connecting.fromId);
		if (!p) return;
		const start = boxEdgePoint(p, this.connecting.cursorWorld);
		const end = this.connecting.cursorWorld;
		const { cx, cy } = defaultCurveControl(start, end);
		setSvgPath(this.connecting.previewPath, `M ${r1(start.x)} ${r1(start.y)} Q ${r1(cx)} ${r1(cy)} ${r1(end.x)} ${r1(end.y)}`);
	}

	async createCrossLink(fromRuntimeId: string, toRuntimeId: string) {
		if (!this.doc || fromRuntimeId === toRuntimeId) return;
		let createdId: string | null = null;
		await this.mutate(() => {
			const from = this.store.ensureStableId(fromRuntimeId);
			const to = this.store.ensureStableId(toRuntimeId);
			if (!from || !to) return false;
			const existing = this.doc!.links.find((l) => l.from === from && l.to === to);
			if (existing) {
				createdId = existing.id;
				return false;
			}
			const link = { id: uid(), from, to };
			this.doc!.links.push(link);
			createdId = link.id;
		});
		if (createdId) this.selectLink(createdId);
	}

	async deleteLink(linkId: string) {
		if (!this.doc) return;
		const idx = this.doc.links.findIndex((l) => l.id === linkId);
		if (idx < 0) return;
		await this.mutate(() => {
			this.doc!.links.splice(idx, 1);
			if (this.selectedLinkId === linkId) this.selectedLinkId = null;
		});
	}

	async reverseLink(linkId: string) {
		if (!this.doc) return;
		const link = this.doc.links.find((l) => l.id === linkId);
		if (!link) return;
		await this.mutate(() => {
			const tmp = link.from;
			link.from = link.to;
			link.to = tmp;
		});
	}

	async resetLinkBend(linkId: string) {
		if (!this.doc) return;
		const link = this.doc.links.find((l) => l.id === linkId);
		if (!link || !link.bend) return;
		await this.mutate(() => {
			delete link.bend;
		});
	}

	editLinkLabel(linkId: string) {
		const link = this.doc?.links.find((l) => l.id === linkId);
		if (!link) return;
		new LinkLabelModal(this.app, link.label ?? '', (next) => {
			void this.mutate(() => {
				if (next) link.label = next;
				else delete link.label;
			});
		}).open();
	}

	// ─── Click, hover, context menu ────────────────────────────────────────────

	private onClick(e: MouseEvent) {
		const t = e.target as HTMLElement;
		const toggle = t.closest('.mm-toggle');
		if (toggle) {
			const id = (toggle.closest('.mm-node') as HTMLElement | null)?.dataset.id;
			if (id) {
				e.stopPropagation();
				this.toggleCollapse(id);
			}
			return;
		}
		const todoCb = t.closest('.mm-todo-checkbox') as HTMLElement | null;
		if (todoCb && !this.inlineEditor.editing) {
			e.preventDefault();
			e.stopPropagation();
			const id = (todoCb.closest('.mm-node') as HTMLElement | null)?.dataset.id;
			const idx = Number(todoCb.dataset.todoIndex);
			if (id && Number.isInteger(idx)) void this.toggleTodo(id, idx);
			return;
		}
		const a = t.closest('a');
		if (!a || this.inlineEditor.editing) return;
		e.preventDefault();
		const href = a.dataset.href ?? a.getAttr('href') ?? '';
		if (a.hasClass('internal-link')) {
			void this.app.workspace.openLinkText(href, this.file?.path ?? '', Keymap.isModEvent(e));
		} else if (a.hasClass('tag')) {
			const internal = (this.app as unknown as { internalPlugins?: InternalPlugins }).internalPlugins;
			internal?.getPluginById?.('global-search')?.instance?.openGlobalSearch?.(`tag:${href}`);
		} else if (href) {
			window.open(href);
		}
	}

	private async toggleTodo(id: string, lineIndex: number) {
		const cur = this.store.getNodeText(id);
		if (cur == null) return;
		const next = toggleTodoLine(cur, lineIndex);
		if (next === cur) return;
		await this.mutate(() => {
			this.store.setNodeText(id, next);
		});
	}

	private onMouseOver(e: MouseEvent) {
		const a = (e.target as HTMLElement).closest('a.internal-link') as HTMLElement | null;
		if (!a || this.drag?.active) return;
		this.app.workspace.trigger('hover-link', {
			event: e,
			source: VIEW_TYPE_MINDMAP,
			hoverParent: this,
			targetEl: a,
			linktext: a.dataset.href ?? a.getAttr('href'),
			sourcePath: this.file?.path,
		});
	}

	private onContextMenu(e: MouseEvent) {
		const target = e.target as HTMLElement;
		if (this.inlineEditor.editing && target.closest('.is-editing')) return;
		e.preventDefault();
		this.clearMarquee();
		const worldPt = this.camera.toWorld(this.camera.toViewport(e));
		const menu = new Menu();

		const linkHit = (target.closest('.mm-link-hit') ?? target.closest('.mm-link-label')) as HTMLElement | null;
		if (linkHit?.dataset.linkId) {
			const linkId = linkHit.dataset.linkId;
			this.selectLink(linkId);
			menu.addItem((i) => i.setTitle('Edit label').setIcon('tag').onClick(() => this.editLinkLabel(linkId)));
			menu.addItem((i) => i.setTitle('Reverse arrow').setIcon('arrow-left-right').onClick(() => this.reverseLink(linkId)));
			menu.addItem((i) => i.setTitle('Reset curve').setIcon('rotate-ccw').onClick(() => this.resetLinkBend(linkId)));
			menu.addSeparator();
			menu.addItem((i) =>
				i.setTitle('Delete connection').setIcon('trash-2').setWarning(true).onClick(() => this.deleteLink(linkId)),
			);
			menu.showAtMouseEvent(e);
			return;
		}

		const id = (target.closest('.mm-node') as HTMLElement | null)?.dataset.id;
		const node = id ? this.store.nodes.get(id) : undefined;
		const floating = id ? this.store.floatings.get(id) : undefined;

		const addSizeMenuItems = (targetId: string) => {
			const nv = this.views.get(targetId);
			if (!nv || !this.nodeRenderer.hasMediaContent(targetId, nv)) return;
			const cur = this.store.getNodeSize(targetId);
			menu.addSeparator();
			for (const [sz, label] of [
				['s', 'Size: Small (S)'],
				['m', 'Size: Medium (M)'],
				['l', 'Size: Large (L)'],
			] as [CardSize, string][]) {
				menu.addItem((i) =>
					i
						.setTitle(label)
						.setIcon('scaling')
						.setChecked(cur === sz)
						.onClick(() => this.setNodeSize(targetId, sz)),
				);
			}
		};

		const addExternalLinkMenuItem = (targetId: string) => {
			const ytUrl = this.getYouTubeUrl(targetId);
			if (ytUrl) {
				menu.addItem((i) =>
					i
						.setTitle('Open YouTube video')
						.setIcon('play')
						.onClick(() => window.open(ytUrl, '_blank', 'noopener,noreferrer')),
				);
			} else if (this.plugin.settings.linkPreviews) {
				const linkUrl = findPreviewUrlInText(this.store.getNodeText(targetId) ?? '');
				if (linkUrl) {
					menu.addItem((i) =>
						i
							.setTitle('Open link')
							.setIcon('external-link')
							.onClick(() => window.open(linkUrl, '_blank', 'noopener,noreferrer')),
					);
				}
			}
		};

		if (id && floating) {
			this.select(id, false);
			menu.addItem((i) => i.setTitle('Edit').setIcon('pencil').onClick(() => this.startEdit(id, 'select')));
			menu.addItem((i) => i.setTitle('Embed file').setIcon('paperclip').onClick(() => this.openEmbedPicker()));
			menu.addItem((i) => i.setTitle('Connect to…').setIcon('git-pull-request-arrow').onClick(() => this.startConnecting(id)));
			addExternalLinkMenuItem(id);
			addSizeMenuItems(id);
			menu.addSeparator();
			menu.addItem((i) => i.setTitle('Copy as Markdown').setIcon('copy').onClick(() => this.clipboard.copy(id)));
			menu.addItem((i) => i.setTitle('Cut').setIcon('scissors').onClick(() => this.clipboard.cut(id)));
			menu.addItem((i) => i.setTitle('Paste').setIcon('clipboard-paste').onClick(() => this.clipboard.paste()));
			menu.addSeparator();
			menu.addItem((i) =>
				i.setTitle('Delete floating card').setIcon('trash-2').setWarning(true).onClick(() => this.deleteNode(id)),
			);
		} else if (id && node) {
			this.select(id, false);
			const isRoot = this.store.isRootNode(node);
			const canDelete = !isRoot || (this.doc?.roots.length ?? 0) > 1;
			menu.addItem((i) => i.setTitle('Add child').setIcon('corner-down-right').onClick(() => this.addTopic(id)));
			if (!isRoot) {
				menu.addItem((i) => i.setTitle('Add sibling').setIcon('plus').onClick(() => this.addSibling(id)));
				menu.addItem((i) =>
					i.setTitle('Add preconditions').setIcon('list-checks').onClick(() => this.addPreconditions(id)),
				);
			}
			menu.addItem((i) => i.setTitle('Edit').setIcon('pencil').onClick(() => this.startEdit(id, 'select')));
			menu.addItem((i) => i.setTitle('Embed file').setIcon('paperclip').onClick(() => this.openEmbedPicker()));
			menu.addItem((i) => i.setTitle('Connect to…').setIcon('git-pull-request-arrow').onClick(() => this.startConnecting(id)));
			addExternalLinkMenuItem(id);
			if (node.children.length) {
				menu.addItem((i) =>
					i
						.setTitle(node.collapsed ? 'Expand' : 'Collapse')
						.setIcon(node.collapsed ? 'chevrons-up-down' : 'chevrons-down-up')
						.onClick(() => this.toggleCollapse(id)),
				);
			}
			addSizeMenuItems(id);
			menu.addSeparator();
			menu.addItem((i) => i.setTitle('Copy as Markdown').setIcon('copy').onClick(() => this.clipboard.copy(id)));
			if (!isRoot) menu.addItem((i) => i.setTitle('Cut').setIcon('scissors').onClick(() => this.clipboard.cut(id)));
			menu.addItem((i) => i.setTitle('Paste as children').setIcon('clipboard-paste').onClick(() => this.clipboard.paste()));
			if (canDelete) {
				menu.addSeparator();
				menu.addItem((i) =>
					i
						.setTitle(isRoot ? 'Delete central topic' : 'Delete')
						.setIcon('trash-2')
						.setWarning(true)
						.onClick(() => this.deleteNode(id)),
				);
			}
		} else {
			menu.addItem((i) => i.setTitle('New central topic').setIcon('plus-circle').onClick(() => this.addCentralTopic()));
			menu.addItem((i) => i.setTitle('Add floating note').setIcon('sticky-note').onClick(() => this.addFloatingNote(worldPt)));
			menu.addItem((i) => i.setTitle('Add floating image / embed').setIcon('image').onClick(() => this.addFloatingEmbed(worldPt)));
			if (this.doc?.roots.some((r) => !!r.pos)) {
				menu.addItem((i) => i.setTitle('Auto-arrange trees').setIcon('layout-grid').onClick(() => this.resetTreePositions()));
			}
			menu.addSeparator();
			menu.addItem((i) => i.setTitle('Zoom to fit').setIcon('maximize').onClick(() => this.fit()));
			menu.addItem((i) => i.setTitle('Expand all').setIcon('chevrons-up-down').onClick(() => this.expandAll()));
			menu.addItem((i) => i.setTitle('Collapse all').setIcon('chevrons-down-up').onClick(() => this.collapseAll()));
			menu.addSeparator();
			menu.addItem((i) =>
				i.setTitle('Open as Markdown').setIcon('file-text').onClick(() => this.plugin.setMarkdownView(this.leaf)),
			);
		}
		menu.showAtMouseEvent(e);
	}

	// ─── Public helpers for commands and external integrations ─────────────────

	get selected(): string | null {
		return this.selectedId;
	}

	getSelection(): string {
		return formatSelectionSummary(this.store, this.selection, this.selectedId, this.selectedLinkId);
	}

	getSelectionBadge(): MindmapSelectionBadge | null {
		return formatSelectionBadge(this.store, this.selection, this.selectedId, this.selectedLinkId);
	}
}
