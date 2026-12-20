import {
	App,
	Component,
	FuzzySuggestModal,
	HoverPopover,
	Keymap,
	MarkdownRenderer,
	Menu,
	Modal,
	Notice,
	Platform,
	Scope,
	TFile,
	TextFileView,
	WorkspaceLeaf,
	parseLinktext,
	setIcon,
	setTooltip,
} from 'obsidian';
import type MindmapPlugin from './main';
import {
	LAYOUTS,
	expandGapsForObstacles,
	layoutForest,
	normalizeLayout,
	type LayoutMode,
	type LayoutOptions,
	type Obstacle,
	type Placed,
	type Side,
	type Size,
} from './layout';
import {
	type CardSize,
	type FloatingNode,
	type MindDoc,
	type MindLink,
	type MindNode,
	cloneFloating,
	cloneLinks,
	cloneTree,
	countDescendants,
	createFloatingNode,
	createNode,
	parseDoc,
	parseFragment,
	reuseDocIds,
	serializeDoc,
	shortId,
	toMarkdownList,
	uid,
} from './model';
import { ShortcutsModal } from './shortcuts';
import { hasTodoLines, parseTodoLines, toggleTodoLine } from './todos';
import { fetchLinkPreview, findPreviewUrlInText, getCachedLinkPreview, type LinkPreviewData } from './linkPreview';

export const VIEW_TYPE_MINDMAP = 'native-mindmap';

const BRANCH_COLORS = ['blue', 'purple', 'pink', 'orange', 'green', 'cyan', 'red', 'yellow'].map(
	(c) => `var(--color-${c})`,
);
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4;
const SUPPORTS_CSS_D =
	typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('d', 'path("M 0 0")');

interface NodeView {
	el: HTMLDivElement;
	content: HTMLDivElement;
	toggle: HTMLDivElement;
	sizeBar: HTMLDivElement;
	renderedText: string | null;
	renderSeq: number;
	pendingText: string | null;
	component: Component | null;
}

interface Snapshot {
	roots: MindNode[];
	floating: FloatingNode[];
	links: MindLink[];
	selected: string | null;
}

interface EditState {
	id: string;
	original: string;
	snapshot: Snapshot;
	isNew: boolean;
}

interface Visible {
	node: MindNode;
	depth: number;
	branch: number;
}

interface Point {
	x: number;
	y: number;
}

type DropMode = 'inside' | 'before' | 'after';

interface DropTarget {
	id: string;
	mode: DropMode;
}

interface DragState {
	id: string;
	pointerId: number;
	start: Point;
	active: boolean;
	wasSelected: boolean;
	pointerType: string;
	kind: 'node' | 'root' | 'floating';
	ghost?: HTMLElement;
	offset?: Point;
	subtree?: Set<string>;
	movers?: string[];
	target: DropTarget | null;
	origPos?: Point;
	snapshot?: Snapshot;
	embedLink?: string | null;
	youtubeUrl?: string | null;
	linkUrl?: string | null;
}

interface LinkView {
	group: SVGGElement;
	hit: SVGPathElement;
	path: SVGPathElement;
	handle?: SVGCircleElement;
	labelEl?: HTMLDivElement;
}

interface BendDragState {
	linkId: string;
	pointerId: number;
	mid: Point;
	snapshot: Snapshot;
	moved: boolean;
}

interface ConnectState {
	fromId: string;
	previewPath: SVGPathElement;
	cursorWorld: Point;
}

interface PanState {
	pointerId: number;
	start: Point;
	cam: Camera;
	moved: boolean;
}

interface PinchState {
	dist: number;
	center: Point;
	cam: Camera;
}

interface Camera {
	x: number;
	y: number;
	k: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const r1 = (n: number) => Math.round(n * 10) / 10;

const BR_TAG_RE = /<br\s*\/?>/gi;

function toEditorText(markdown: string): string {
	return markdown.replace(BR_TAG_RE, '\n');
}

function readEditorRawText(el: HTMLElement): string {
	let raw = '';
	const walk = (node: Node) => {
		if (node.nodeType === Node.TEXT_NODE) {
			raw += node.nodeValue ?? '';
		} else if (node.nodeType === Node.ELEMENT_NODE) {
			const tag = (node as HTMLElement).tagName;
			if (tag === 'BR') {
				raw += '\n';
			} else {
				const isBlock = tag === 'DIV' || tag === 'P';
				if (isBlock && raw.length > 0 && !raw.endsWith('\n')) raw += '\n';
				for (const child of Array.from(node.childNodes)) walk(child);
			}
		}
	};
	for (const child of Array.from(el.childNodes)) walk(child);
	return raw;
}

function normalizeEditedText(raw: string): string {
	const lines = raw.split(/\r?\n/).map((line) => line.replace(/[ \t]+/g, ' ').trim());
	while (lines.length && lines[0] === '') lines.shift();
	while (lines.length && lines[lines.length - 1] === '') lines.pop();
	return lines.join('<br>');
}

interface YouTubeInfo {
	id: string;
	url: string;
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"')\]]+/gi;

function parseYouTubeUrl(rawUrl: string): YouTubeInfo | null {
	const cleaned = rawUrl.trim().replace(/[.,!?;:]+$/, '');
	let parsed: URL;
	try {
		parsed = new URL(cleaned);
	} catch {
		return null;
	}
	const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
	let id: string | null = null;
	if (host === 'youtu.be') {
		id = parsed.pathname.split('/').filter(Boolean)[0] ?? null;
	} else if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
		const parts = parsed.pathname.split('/').filter(Boolean);
		if (parts[0] === 'watch') id = parsed.searchParams.get('v');
		else if (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live' || parts[0] === 'v') {
			id = parts[1] ?? null;
		}
	}
	if (!id || !YOUTUBE_ID_RE.test(id)) return null;
	return { id, url: cleaned };
}

function findYouTubeInText(text: string): YouTubeInfo | null {
	URL_IN_TEXT_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = URL_IN_TEXT_RE.exec(text))) {
		const info = parseYouTubeUrl(match[0]);
		if (info) return info;
	}
	return null;
}

function toggleMarkdownWrap(text: string, prefix: string, suffix = prefix): string {
	const trimmed = text.trim();
	if (!trimmed) return text;
	if (trimmed.length >= prefix.length + suffix.length && trimmed.startsWith(prefix) && trimmed.endsWith(suffix)) {
		const inner = trimmed.slice(prefix.length, trimmed.length - suffix.length);
		// Avoid stripping `**bold**` as `*` when toggling italic on bold-only text.
		if (!(prefix === '*' && suffix === '*' && trimmed.startsWith('**') && trimmed.endsWith('**') && !trimmed.startsWith('***'))) {
			return inner;
		}
	}
	return `${prefix}${trimmed}${suffix}`;
}

class LinkLabelModal extends Modal {
	private initial: string;
	private onSubmit: (label: string) => void;

	constructor(app: App, initial: string, onSubmit: (label: string) => void) {
		super(app);
		this.initial = initial;
		this.onSubmit = onSubmit;
	}

	onOpen() {
		this.titleEl.setText('Connection label');
		const input = this.contentEl.createEl('input', {
			type: 'text',
			attr: { placeholder: 'Optional label (leave empty to remove)', value: this.initial },
		});
		input.style.width = '100%';
		input.style.marginBottom = '12px';
		const row = this.contentEl.createDiv();
		row.style.display = 'flex';
		row.style.justifyContent = 'flex-end';
		row.style.gap = '8px';
		const save = () => {
			this.close();
			this.onSubmit(input.value.trim());
		};
		const cancelBtn = row.createEl('button', { text: 'Cancel' });
		cancelBtn.addEventListener('click', () => this.close());
		const okBtn = row.createEl('button', { cls: 'mod-cta', text: 'Save' });
		okBtn.addEventListener('click', save);
		input.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				save();
			}
		});
		window.setTimeout(() => {
			input.focus();
			input.select();
		}, 0);
	}

	onClose() {
		this.contentEl.empty();
	}
}

class EmbedFileModal extends FuzzySuggestModal<TFile> {
	private onChoose: (file: TFile) => void;
	private onDismiss: () => void;

	constructor(app: App, onChoose: (file: TFile) => void, onDismiss: () => void) {
		super(app);
		this.onChoose = onChoose;
		this.onDismiss = onDismiss;
		this.setPlaceholder('Choose a file to embed');
	}

	getItems(): TFile[] {
		return this.app.vault.getFiles();
	}

	getItemText(file: TFile): string {
		return file.path;
	}

	onChooseItem(file: TFile) {
		this.onChoose(file);
	}

	onClose() {
		this.onDismiss();
		super.onClose();
	}
}

interface InternalPlugins {
	getPluginById?(id: string): { instance?: { openGlobalSearch?(query: string): void } } | null;
}

export class MindmapView extends TextFileView {
	plugin: MindmapPlugin;
	hoverPopover: HoverPopover | null = null;

	private doc: MindDoc | null = null;
	private nodes = new Map<string, MindNode>();
	private floatings = new Map<string, FloatingNode>();
	private parents = new Map<string, MindNode | null>();
	private views = new Map<string, NodeView>();
	private edges = new Map<string, SVGPathElement>();
	private linkViews = new Map<string, LinkView>();
	private layout = new Map<string, Placed>();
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
	private marquee: { pointerId: number; start: Point; additive: boolean; base: Set<string>; el: HTMLElement; moved: boolean } | null = null;
	private space: { used: boolean } | null = null;
	private editing: EditState | null = null;
	private embedPickerOpen = false;
	private undoStack: Snapshot[] = [];
	private redoStack: Snapshot[] = [];
	private floatingClipboard: {
		clipboardText: string;
		items: { text: string; size?: CardSize; dx: number; dy: number }[];
		anchorX: number;
		anchorY: number;
		pasteCount: number;
	} | null = null;

	private cam: Camera = { x: 0, y: 0, k: 1 };
	private camFrame = 0;
	private needsFit = true;
	private pendingLayout = false;
	private renderChain: Promise<void> = Promise.resolve();
	private relayoutFrame = 0;
	private activeObstacleIds = new Set<string>();
	private lastObstacleSig = '';
	private liveDragLayoutFrame = 0;
	private draggedFloatingId: string | null = null;

	private drag: DragState | null = null;
	private bendDrag: BendDragState | null = null;
	private connecting: ConnectState | null = null;
	private pan: PanState | null = null;
	private pinch: PinchState | null = null;
	private pointers = new Map<number, Point>();
	private lastPointerWorld: Point | null = null;
	private lastTap: { id: string; time: number; embedLink?: string | null; youtubeUrl?: string | null; linkUrl?: string | null } = {
		id: '',
		time: 0,
	};
	private lastLinkPreviews: boolean;
	/** Keys typed while a new topic is being created, replayed into its editor. */
	private editQueue: string | null = null;
	private editQueueCommit = false;

	private viewportEl!: HTMLDivElement;
	private worldEl!: HTMLDivElement;
	private edgesEl!: SVGSVGElement;
	private linksEl!: SVGSVGElement;
	private linkLabelsEl!: HTMLDivElement;
	private nodesEl!: HTMLDivElement;
	private zoomLabel!: HTMLElement;

	constructor(leaf: WorkspaceLeaf, plugin: MindmapPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.lastLinkPreviews = plugin.settings.linkPreviews;
		this.scope = new Scope(this.app.scope);
		const inMindmap = (e: KeyboardEvent) => {
			if (e.isComposing || !this.doc) return false;
			const target = e.target as HTMLElement | null;
			if (!target) return false;
			if (this.editing) return this.viewportEl.contains(target);
			if (target !== this.viewportEl && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
				return false;
			}
			return this.containerEl.contains(target);
		};
		const registerFormat = (mods: ('Mod' | 'Shift')[], key: string, prefix: string, suffix = prefix) => {
			this.scope!.register(mods, key, (e) => {
				if (!inMindmap(e)) return;
				if (this.editing) {
					const nv = this.views.get(this.editing.id);
					if (!nv) return;
					this.applyEditorWrap(nv.content, prefix, suffix);
					return false;
				}
				if (this.selectedId) {
					void this.formatSelectedNodes(prefix, suffix);
					return false;
				}
			});
		};
		this.scope.register(['Mod'], 'Enter', (e) => {
			if (e.isComposing || !this.viewportEl.contains(e.target as Node)) return;
			this.openSelectedEmbeddedFile();
			return false;
		});
		this.scope.register(['Mod', 'Shift'], 'e', (e) => {
			if (!inMindmap(e)) return;
			if (this.editing || this.selectedId) {
				void this.openEmbedPicker();
				return false;
			}
		});
		registerFormat(['Mod'], 'b', '**');
		registerFormat(['Mod'], 'i', '*');
		registerFormat(['Mod', 'Shift'], 's', '~~');
		registerFormat(['Mod'], 'e', '`');
		registerFormat(['Mod', 'Shift'], 'h', '==');
		this.scope.register(['Mod'], 'k', (e) => {
			if (!inMindmap(e)) return;
			if (this.editing) {
				const nv = this.views.get(this.editing.id);
				if (!nv) return;
				this.applyEditorLink(nv.content);
				return false;
			}
			if (this.selectedId) {
				const id = this.selectedId;
				void this.startEdit(id, 'select').then(() => {
					const nv = this.views.get(id);
					if (nv && this.editing?.id === id) this.applyEditorLink(nv.content);
				});
				return false;
			}
		});
		this.buildDom();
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
		this.doc = null;
	}

	private reset() {
		cancelAnimationFrame(this.liveDragLayoutFrame);
		this.liveDragLayoutFrame = 0;
		this.draggedFloatingId = null;
		this.activeObstacleIds.clear();
		this.lastObstacleSig = '';
		this.editing = null;
		this.clearMarquee();
		this.cancelConnecting();
		this.selectedLinkId = null;
		this.undoStack = [];
		this.redoStack = [];
		this.needsFit = true;
		for (const nv of this.views.values()) if (nv.component) this.removeChild(nv.component);
		this.views.clear();
		this.edges.clear();
		this.linkViews.clear();
		this.layout.clear();
		this.nodesEl.empty();
		this.edgesEl.empty();
		this.clearLinksSvg();
		this.linkLabelsEl.empty();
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
			if (!used && sel && !this.editing) void this.startEdit(sel, 'end');
		});
		this.registerDomEvent(vp, 'contextmenu', (e) => this.onContextMenu(e));
		this.registerDomEvent(this.containerEl, 'paste', (e) => this.onPasteEvent(e));
		this.registerDomEvent(this.nodesEl, 'click', (e) => this.onClick(e));
		this.registerDomEvent(this.nodesEl, 'mouseover', (e) => this.onMouseOver(e));
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', (leaf) => {
				// Defer so we run after Obsidian has finished moving focus itself.
				if (leaf === this.leaf) window.setTimeout(() => !this.editing && this.isActive() && this.focusViewport(), 0);
			}),
		);
		this.registerEvent(this.app.workspace.on('css-change', () => this.invalidateAll()));
		const ro = new ResizeObserver(() => this.onResize());
		ro.observe(vp);
		this.register(() => ro.disconnect());
		this.applySettings();
	}

	async onClose() {
		cancelAnimationFrame(this.camFrame);
		cancelAnimationFrame(this.relayoutFrame);
		cancelAnimationFrame(this.liveDragLayoutFrame);
		this.liveDragLayoutFrame = 0;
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
		this.ensureLinkMarkers();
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
		this.zoomLabel.addEventListener('click', () => this.zoomBy(1 / this.cam.k));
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
				if (this.editing?.id === id) continue;
				nv.renderedText = null;
				nv.pendingText = null;
			}
		}
		this.applyCam();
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
			void this.render(true).then(() => this.selectedId && this.ensureVisible(this.selectedId));
		});
	}

	private ensureLinkMarkers() {
		const ns = 'http://www.w3.org/2000/svg';
		const defs = document.createElementNS(ns, 'defs');
		const mk = (id: string, cls: string) => {
			const marker = document.createElementNS(ns, 'marker');
			marker.setAttribute('id', id);
			marker.setAttribute('viewBox', '0 0 10 10');
			marker.setAttribute('refX', '8.5');
			marker.setAttribute('refY', '5');
			marker.setAttribute('markerWidth', '7');
			marker.setAttribute('markerHeight', '7');
			marker.setAttribute('orient', 'auto-start-reverse');
			const poly = document.createElementNS(ns, 'path');
			poly.setAttribute('d', 'M 1 1.5 L 9 5 L 1 8.5 z');
			poly.setAttribute('class', cls);
			marker.appendChild(poly);
			defs.appendChild(marker);
		};
		mk('mm-link-arrow', 'mm-link-arrow-fill');
		mk('mm-link-arrow-selected', 'mm-link-arrow-fill-selected');
		this.linksEl.appendChild(defs);
	}

	private clearLinksSvg() {
		for (const child of Array.from(this.linksEl.children)) {
			if (child.tagName.toLowerCase() !== 'defs') child.remove();
		}
	}

	private getNodeSize(id: string): CardSize {
		return this.nodes.get(id)?.size ?? this.floatings.get(id)?.size ?? 'm';
	}

	async setNodeSize(id: string, size: CardSize) {
		const target = this.nodes.get(id) ?? this.floatings.get(id);
		if (!target) return;
		const next = size === 'm' ? undefined : size;
		if (target.size === next) return;
		await this.mutate(() => {
			if (next) target.size = next;
			else delete target.size;
		});
	}

	private hasMediaContent(id: string, nv: NodeView): boolean {
		if (
			nv.content.querySelector(
				'img, .markdown-embed, .internal-embed, .pdf-embed, .mm-html-embed, .mm-yt-card, .mm-og-card, iframe',
			)
		) {
			return true;
		}
		const text = this.getNodeText(id) ?? '';
		return (
			/!\[\[|!\[[^\]]*\]\(/.test(text) ||
			!!findYouTubeInText(text) ||
			(this.plugin.settings.linkPreviews && !findYouTubeInText(text) && !!findPreviewUrlInText(text))
		);
	}

	private applySizeState(id: string, nv: NodeView, size: CardSize | undefined) {
		const active: CardSize = size ?? 'm';
		const showBar = this.hasMediaContent(id, nv);
		nv.el.toggleClass('mm-has-media', showBar);
		nv.el.toggleClass('mm-size-s', active === 's');
		nv.el.toggleClass('mm-size-m', active === 'm');
		nv.el.toggleClass('mm-size-l', active === 'l');
		nv.sizeBar.toggleClass('is-hidden', !showBar);
		for (const btn of Array.from(nv.sizeBar.children) as HTMLElement[]) {
			btn.toggleClass('is-active', btn.dataset.size === active);
		}
	}
	private isRootNode(node: MindNode | undefined | null): boolean {
		return !!node && !!this.doc?.roots.includes(node);
	}

	private isFloatingId(id: string | null | undefined): boolean {
		return !!id && this.floatings.has(id);
	}

	private getNodeText(id: string): string | undefined {
		return this.nodes.get(id)?.text ?? this.floatings.get(id)?.text;
	}

	private setNodeText(id: string, text: string): boolean {
		const n = this.nodes.get(id);
		if (n) {
			n.text = text;
			return true;
		}
		const f = this.floatings.get(id);
		if (f) {
			f.text = text;
			return true;
		}
		return false;
	}

	private ensureStableId(id: string): string | null {
		const n = this.nodes.get(id);
		if (n) {
			if (!n.stableId) n.stableId = shortId('n');
			return n.stableId;
		}
		const f = this.floatings.get(id);
		if (f) {
			if (!f.stableId) f.stableId = shortId('f');
			return f.stableId;
		}
		return null;
	}

	private runtimeIdForStable(stableId: string): string | null {
		for (const [id, n] of this.nodes) if (n.stableId === stableId) return id;
		for (const [id, f] of this.floatings) if (f.stableId === stableId) return id;
		return null;
	}

	private rootOfNode(id: string | null): MindNode | undefined {
		if (!this.doc) return undefined;
		if (!id) return this.doc.roots[0];
		let cur = this.nodes.get(id);
		while (cur) {
			const p = this.parents.get(cur.id);
			if (!p) return cur;
			cur = p;
		}
		return this.doc.roots[0];
	}

	private reindex(roots: MindNode[], floating: FloatingNode[]) {
		this.nodes = new Map();
		this.floatings = new Map();
		this.parents = new Map();
		const walk = (n: MindNode, parent: MindNode | null) => {
			this.nodes.set(n.id, n);
			this.parents.set(n.id, parent);
			n.children.forEach((c) => walk(c, n));
		};
		for (const root of roots) walk(root, null);
		for (const f of floating) this.floatings.set(f.id, f);
	}

	private collectVisible(roots: MindNode[]): Visible[] {
		const out: Visible[] = [];
		const walk = (n: MindNode, depth: number, branch: number) => {
			out.push({ node: n, depth, branch });
			if (n.collapsed) return;
			n.children.forEach((c, i) => walk(c, depth + 1, depth === 0 ? i : branch));
		};
		for (const root of roots) walk(root, 0, 0);
		return out;
	}

	private isMeasurable() {
		return this.viewportEl.isConnected && this.viewportEl.clientWidth > 0 && this.viewportEl.clientHeight > 0;
	}

	private async doRender(animate: boolean): Promise<void> {
		const doc = this.doc;
		if (!doc) return;
		const prevParents = this.parents;
		const created = new Set<string>();
		// Markdown rendering is async and the tree may change meanwhile, so sync
		// again after each wait; the last pass runs with no await before layout.
		let visible = this.syncViews(created);
		for (let pass = 0; pass < 3 && visible.jobs.length; pass++) {
			await Promise.all(visible.jobs);
			if (this.doc !== doc) return;
			visible = this.syncViews(created);
		}
		let sizeReset = false;
		for (const f of doc.floating) {
			const nv = this.views.get(f.id);
			if (!f.size || !nv || this.editing?.id === f.id || nv.renderedText !== f.text || nv.pendingText !== null) continue;
			if (this.hasMediaContent(f.id, nv)) continue;
			delete f.size;
			sizeReset = true;
		}
		if (sizeReset) this.requestSave();
		this.applyRender(visible.list, created, prevParents, animate);
	}

	private syncViews(created: Set<string>): { list: Visible[]; jobs: Promise<void>[] } {
		const doc = this.doc!;
		this.reindex(doc.roots, doc.floating);
		for (const id of this.selection) if (!this.nodes.has(id) && !this.floatings.has(id)) this.selection.delete(id);
		if (this.anchorId && !this.nodes.has(this.anchorId) && !this.floatings.has(this.anchorId)) {
			this.anchorId = this.selection.values().next().value ?? null;
		}
		if (this.selectedLinkId && !doc.links.some((l) => l.id === this.selectedLinkId)) this.selectedLinkId = null;
		const list = this.collectVisible(doc.roots);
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
			el.toggleClass('is-selected', this.selection.has(id));
			el.style.setProperty('--mm-branch', this.branchColor(v));
			this.updateToggle(nv, v);
			this.applySizeState(id, nv, v.node.size);
			if (this.editing?.id !== id && nv.renderedText !== v.node.text && nv.pendingText !== v.node.text) {
				jobs.push(this.renderContent(nv, v.node.text));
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
			el.toggleClass('is-selected', this.selection.has(id));
			nv.toggle.toggleClass('is-hidden', true);
			this.applySizeState(id, nv, f.size);
			if (this.editing?.id !== id && nv.renderedText !== f.text && nv.pendingText !== f.text) {
				jobs.push(this.renderContent(nv, f.text));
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
		this.applyLayout(visible, created, prevParents, animate && !fit && this.animationsOn());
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
		const nv: NodeView = { el, content, toggle, sizeBar, renderedText: null, renderSeq: 0, pendingText: null, component: null };

		content.addEventListener('input', () => {
			if (this.editing?.id === id) this.scheduleRelayout();
		});
		content.addEventListener('keydown', (e) => this.onEditorKeyDown(e, id));
		content.addEventListener('blur', () => {
			// Menus and modals hand focus back asynchronously; only commit when focus
			// really left the mindmap (clicks inside it commit in onPointerDown).
			window.setTimeout(() => {
				if (this.editing?.id !== id || this.embedPickerOpen) return;
				const active = content.doc.activeElement;
				if (active === content) return;
				if (!active || active === content.doc.body || this.containerEl.contains(active)) {
					content.focus({ preventScroll: true });
				} else {
					this.commitEdit();
				}
			}, 0);
		});
		content.addEventListener('paste', (e) => {
			if (this.editing?.id !== id) return;
			const imageFile = this.extractClipboardImage(e.clipboardData);
			if (imageFile) {
				e.preventDefault();
				e.stopPropagation();
				void this.saveClipboardImage(imageFile, imageFile.name).then((embed) => {
					if (!embed || this.editing?.id !== id) return;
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

	private async renderContent(nv: NodeView, text: string) {
		const seq = ++nv.renderSeq;
		nv.pendingText = text;
		const component = new Component();
		const tmp = createDiv();
		const isTodo = hasTodoLines(text);
		if (isTodo) {
			const listEl = tmp.createDiv({ cls: 'mm-todo-list' });
			for (const line of parseTodoLines(text)) {
				if (line.kind === 'todo') {
					const itemEl = listEl.createDiv({
						cls: line.checked ? ['mm-todo-item', 'is-checked'] : 'mm-todo-item',
					});
					const cb = itemEl.createEl('button', {
						cls: 'mm-todo-checkbox',
						attr: {
							type: 'button',
							role: 'checkbox',
							'aria-checked': line.checked ? 'true' : 'false',
							'data-todo-index': String(line.lineIndex),
							tabindex: '-1',
						},
					});
					if (line.checked) {
						const svg = cb.createSvg('svg', {
							attr: {
								viewBox: '0 0 12 12',
								width: '10',
								height: '10',
								'aria-hidden': 'true',
							},
						});
						svg.createSvg('path', {
							attr: {
								d: 'M2.2 6.2 L4.9 8.8 L9.8 3.4',
							},
						});
					}
					const textEl = itemEl.createSpan({ cls: 'mm-todo-text' });
					if (line.body.trim()) {
						const lineTmp = createDiv();
						await MarkdownRenderer.render(this.app, line.body, lineTmp, this.file?.path ?? '', component);
						const firstLine = lineTmp.firstElementChild;
						const lineSource = lineTmp.childElementCount === 1 && firstLine?.tagName === 'P' ? firstLine : lineTmp;
						while (lineSource.firstChild) textEl.appendChild(lineSource.firstChild);
					}
				} else {
					const plainEl = listEl.createDiv({ cls: 'mm-todo-plain' });
					if (line.text.trim()) {
						const lineTmp = createDiv();
						await MarkdownRenderer.render(this.app, line.text, lineTmp, this.file?.path ?? '', component);
						const firstLine = lineTmp.firstElementChild;
						const lineSource = lineTmp.childElementCount === 1 && firstLine?.tagName === 'P' ? firstLine : lineTmp;
						while (lineSource.firstChild) plainEl.appendChild(lineSource.firstChild);
					}
				}
			}
		} else if (text.trim()) {
			await MarkdownRenderer.render(this.app, text, tmp, this.file?.path ?? '', component);
		}
		if (seq !== nv.renderSeq || this.editing?.id === nv.el.dataset.id) {
			component.unload();
			return;
		}
		nv.pendingText = null;
		if (nv.component) this.removeChild(nv.component);
		this.addChild(component);
		nv.component = component;

		nv.content.empty();
		const first = tmp.firstElementChild;
		const source = !isTodo && tmp.childElementCount === 1 && first?.tagName === 'P' ? first : tmp;
		while (source.firstChild) nv.content.appendChild(source.firstChild);
		const nodeId = nv.el.dataset.id ?? '';
		this.renderHtmlEmbedPreviews(nv, text, seq);
		this.renderYouTubePreview(nv, text);
		this.renderLinkPreview(nv, nodeId, text, seq);
		nv.content.toggleClass('is-empty', !text.trim());
		nv.renderedText = text;
		if (nodeId) this.applySizeState(nodeId, nv, this.getNodeSize(nodeId));
		// Content finished after the last layout (or an embed loaded late): re-layout if the size changed.
		const placed = this.layout.get(nodeId);
		if (placed && (placed.w !== nv.el.offsetWidth || placed.h !== nv.el.offsetHeight)) this.scheduleRelayout();
	}

	private findHtmlEmbedLink(text: string): string | null {
		const wiki = /!\[\[([^\]\n]+)\]\]/g;
		let m: RegExpExecArray | null;
		while ((m = wiki.exec(text))) {
			const link = m[1].split('|')[0].trim();
			const { path } = parseLinktext(link);
			if (/\.html?$/i.test(path)) return link;
		}
		const md = /!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+["'][^\n]*["'])?\s*\)/g;
		while ((m = md.exec(text))) {
			const raw = m[1] ?? m[2];
			if (!raw || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(raw)) continue;
			let decoded = raw;
			try {
				decoded = decodeURI(raw);
			} catch {
				// keep raw
			}
			const { path } = parseLinktext(decoded);
			if (/\.html?$/i.test(path)) return decoded;
		}
		return null;
	}

	private renderHtmlEmbedPreviews(nv: NodeView, text: string, seq: number) {
		const link = this.findHtmlEmbedLink(text);
		if (!link) return;
		const sourcePath = this.file?.path ?? '';
		const { path } = parseLinktext(link);
		const file = this.app.metadataCache?.getFirstLinkpathDest?.(path, sourcePath);
		if (!file || typeof file.path !== 'string' || !/\.html?$/i.test(file.path)) return;

		// Build compact scaled preview card with header + sandboxed iframe.
		const card = createDiv({ cls: 'mm-html-embed' });
		card.dataset.href = link;
		const titleBar = card.createDiv({ cls: 'mm-html-embed-title' });
		titleBar.createSpan({ cls: 'mm-html-embed-badge', text: 'HTML' });
		titleBar.createSpan({ cls: 'mm-html-embed-name', text: file.basename });
		const frameWrap = card.createDiv({ cls: 'mm-html-embed-frame-wrap' });
		const iframe = frameWrap.createEl('iframe', {
			cls: 'mm-html-embed-frame',
			attr: {
				sandbox: 'allow-scripts allow-same-origin',
				loading: 'lazy',
				tabindex: '-1',
			},
		});

		// Replace the raw Obsidian embed placeholder if present, else prepend.
		const placeholder = nv.content.querySelector('.internal-embed') as HTMLElement | null;
		if (placeholder) {
			placeholder.empty();
			placeholder.addClass('mm-html-embed-host');
			placeholder.appendChild(card);
		} else {
			nv.content.prepend(card);
		}

		void this.app.vault
			.cachedRead(file)
			.then((html) => {
				if (seq !== nv.renderSeq || !iframe.isConnected) return;
				iframe.srcdoc = html;
				this.scheduleRelayout();
			})
			.catch((err) => {
				console.error('[native-mindmap] Could not read HTML embed', err);
			});
	}

	private renderYouTubePreview(nv: NodeView, text: string) {
		const yt = findYouTubeInText(text);
		if (!yt) return;
		const card = createDiv({ cls: 'mm-yt-card' });
		card.dataset.youtubeUrl = yt.url;
		card.dataset.youtubeId = yt.id;
		const thumbWrap = card.createDiv({ cls: 'mm-yt-thumb-wrap' });
		const img = thumbWrap.createEl('img', {
			cls: 'mm-yt-thumb',
			attr: {
				src: `https://i.ytimg.com/vi/${yt.id}/hqdefault.jpg`,
				alt: 'YouTube video thumbnail',
				loading: 'lazy',
				draggable: 'false',
			},
		});
		img.addEventListener('load', () => this.scheduleRelayout());
		img.addEventListener('error', () => {
			if (!img.dataset.fallback) {
				img.dataset.fallback = '1';
				img.src = `https://i.ytimg.com/vi/${yt.id}/mqdefault.jpg`;
			}
		});
		const play = thumbWrap.createDiv({ cls: 'mm-yt-play' });
		setIcon(play, 'play');
		const badge = thumbWrap.createDiv({ cls: 'mm-yt-badge', text: 'YouTube' });
		badge.setAttribute('aria-hidden', 'true');
		nv.content.prepend(card);
	}

	private renderLinkPreview(nv: NodeView, id: string, text: string, seq: number) {
		if (!this.plugin.settings.linkPreviews) return;
		if (findYouTubeInText(text) || nv.content.querySelector('.mm-yt-card, .mm-html-embed')) return;
		const url = findPreviewUrlInText(text);
		if (!url) return;

		const cached = getCachedLinkPreview(url);
		if (cached) {
			this.mountLinkPreviewCard(nv, id, cached);
			return;
		}
		void fetchLinkPreview(url).then((data) => {
			if (nv.renderSeq !== seq || !nv.el.isConnected || this.editing?.id === id) return;
			this.mountLinkPreviewCard(nv, id, data);
			this.scheduleRelayout();
		});
	}

	private mountLinkPreviewCard(nv: NodeView, id: string, data: LinkPreviewData) {
		nv.content.querySelectorAll('.mm-og-card').forEach((el) => el.remove());

		const card = createDiv({ cls: 'mm-og-card' });
		card.dataset.linkUrl = data.url;

		if (data.image) {
			const thumbWrap = card.createDiv({ cls: 'mm-og-thumb-wrap' });
			const thumbImg = thumbWrap.createEl('img', {
				cls: 'mm-og-thumb',
				attr: {
					src: data.image,
					alt: '',
					loading: 'lazy',
					draggable: 'false',
				},
			});
			thumbImg.addEventListener('load', () => this.scheduleRelayout());
			thumbImg.addEventListener('error', () => {
				thumbWrap.remove();
				this.scheduleRelayout();
			});
		}

		const meta = card.createDiv({ cls: 'mm-og-meta' });
		const siteEl = meta.createDiv({ cls: 'mm-og-site' });
		if (data.favicon) {
			const faviconImg = siteEl.createEl('img', {
				cls: 'mm-og-favicon',
				attr: {
					src: data.favicon,
					alt: '',
					loading: 'lazy',
					draggable: 'false',
				},
			});
			faviconImg.addEventListener('error', () => faviconImg.remove());
		}
		siteEl.createSpan({ cls: 'mm-og-domain', text: data.siteName || data.domain });

		const titleText = data.title || data.domain;
		if (titleText) {
			meta.createDiv({ cls: 'mm-og-title', text: titleText });
		}
		if (data.description) {
			meta.createDiv({ cls: 'mm-og-desc', text: data.description });
		}

		nv.content.prepend(card);
		if (id) this.applySizeState(id, nv, this.getNodeSize(id));
	}

	private updateToggle(nv: NodeView, v: Visible) {
		const has = v.node.children.length > 0;
		nv.toggle.toggleClass('is-hidden', !has);
		nv.el.toggleClass('is-collapsed', has && v.node.collapsed);
		nv.toggle.setText(has && v.node.collapsed ? String(countDescendants(v.node)) : '');
	}

	private applyLayout(
		visible: Visible[],
		created: Set<string>,
		prevParents: Map<string, MindNode | null>,
		anim: boolean,
	) {
		const prevLayout = this.layout;
		const sizes = new Map<string, Size>();
		for (const v of visible) {
			const el = this.views.get(v.node.id)!.el;
			sizes.set(v.node.id, { w: el.offsetWidth, h: el.offsetHeight });
		}
		const baseLayout = layoutForest(this.doc!.roots, (id) => sizes.get(id) ?? { w: 0, h: 0 }, this.layoutOptions());
		const obstacles: Obstacle[] = [];
		for (const f of this.doc!.floating) {
			const nv = this.views.get(f.id);
			if (!nv) continue;
			const w = nv.el.offsetWidth;
			const h = nv.el.offsetHeight;
			sizes.set(f.id, { w, h });
			obstacles.push({ id: f.id, x: f.x - w / 2, y: f.y, w, h });
		}
		let layout: Map<string, Placed>;
		if (this.plugin.settings.avoidFloatingOverlap && obstacles.length > 0) {
			const expanded = expandGapsForObstacles(this.doc!.roots, baseLayout, obstacles, {
				mode: this.layoutMode(),
				kids: (n) => ((n as MindNode).collapsed ? [] : n.children),
				prevActiveIds: this.activeObstacleIds,
			});
			layout = expanded.layout;
			this.activeObstacleIds = expanded.activeIds;
			this.lastObstacleSig = expanded.signature;
		} else {
			layout = baseLayout;
			this.activeObstacleIds.clear();
			this.lastObstacleSig = '';
		}
		// Add floating cards directly to the layout map at their world coordinates.
		for (const obs of obstacles) {
			layout.set(obs.id, { x: obs.x, y: obs.y, w: obs.w, h: obs.h, depth: 0, side: 1, branch: -1 });
		}
		this.layout = layout;
		this.contentEl.toggleClass('mm-no-anim', !anim);

		// Where an element that just appeared should grow from: the nearest
		// ancestor that already existed, at its previous position.
		const originOf = (id: string): Placed | undefined => {
			let cur: MindNode | null | undefined = this.nodes.get(id);
			while (cur) {
				if (!created.has(cur.id)) return prevLayout.get(cur.id) ?? layout.get(cur.id);
				cur = this.parents.get(cur.id);
			}
			return undefined;
		};

		// 1. Put entering elements at their start state.
		const enteringEdges: SVGPathElement[] = [];
		for (const v of visible) {
			const id = v.node.id;
			const nv = this.views.get(id)!;
			const p = layout.get(id)!;
			nv.el.toggleClass('side-left', p.side === -1);
			if (anim && created.has(id)) {
				const o = originOf(id);
				if (o) {
					nv.el.style.transform = this.nodeTransform(o.x + o.w / 2 - p.w / 2, o.y, p.h, 0.4);
					nv.el.addClass('mm-from');
				}
			}
			if (v.depth === 0) continue;
			let path = this.edges.get(id);
			if (!path) {
				path = this.edgesEl.createSvg('path', { cls: ['mm-edge', 'mm-entering'] });
				this.edges.set(id, path);
				enteringEdges.push(path);
				const o = anim ? originOf(p.edgeFrom ?? this.parents.get(id)!.id) : undefined;
				if (o) {
					this.setPath(path, this.dotPath(this.anchor(o, p.fromSide ?? 'right', true)));
					path.classList.add('mm-from');
				}
			}
			path.dataset.depth = String(Math.min(v.depth, 3));
			path.style.setProperty('--mm-branch', this.branchColor(v));
		}

		// 2. Commit start state, then move everything to its target.
		void this.worldEl.offsetWidth;
		for (const id of created) this.views.get(id)?.el.removeClass('mm-entering', 'mm-from');
		for (const path of enteringEdges) path.classList.remove('mm-entering', 'mm-from');

		for (const v of visible) {
			const id = v.node.id;
			const p = layout.get(id)!;
			const nv = this.views.get(id)!;
			nv.el.style.transform = this.nodeTransform(p.x, p.y, p.h, 1);
			if (v.depth === 0) continue;
			const path = this.edges.get(id)!;
			this.setPath(path, this.edgePath(layout.get(p.edgeFrom ?? this.parents.get(id)!.id)!, p));
		}
		for (const f of this.doc!.floating) {
			const p = layout.get(f.id);
			const nv = this.views.get(f.id);
			if (p && nv) nv.el.style.transform = this.nodeTransform(p.x, p.y, p.h, 1);
		}
		this.renderLinks();

		// 3. Animate removed elements back into their closest visible ancestor.
		const visibleIds = new Set(sizes.keys());
		const ancestorOf = (id: string): Placed | undefined => {
			let cur = prevParents.get(id);
			while (cur) {
				if (visibleIds.has(cur.id)) return layout.get(cur.id);
				cur = prevParents.get(cur.id);
			}
			return undefined;
		};
		const dur = this.duration() + 60;
		for (const [id, nv] of Array.from(this.views)) {
			if (visibleIds.has(id)) continue;
			this.views.delete(id);
			const dispose = () => {
				if (nv.component) this.removeChild(nv.component);
				nv.el.remove();
			};
			const prev = prevLayout.get(id);
			const target = ancestorOf(id);
			if (!anim || !prev || !target) {
				dispose();
				continue;
			}
			nv.el.addClass('mm-exiting');
			nv.el.style.transform = this.nodeTransform(target.x + target.w / 2 - prev.w / 2, target.y, prev.h, 0.4);
			window.setTimeout(dispose, dur);
		}
		for (const [id, path] of Array.from(this.edges)) {
			if (visibleIds.has(id)) continue;
			this.edges.delete(id);
			const prev = prevLayout.get(id);
			const target = ancestorOf(id);
			if (!anim || !prev || !target) {
				path.remove();
				continue;
			}
			this.setPath(path, this.dotPath(this.anchor(target, prev.fromSide ?? 'right', true)));
			path.classList.add('mm-exiting');
			window.setTimeout(() => path.remove(), dur);
		}

		if (!anim) {
			void this.worldEl.offsetWidth;
			this.contentEl.removeClass('mm-no-anim');
		}
	}

	private nodeTransform(x: number, yCenter: number, h: number, scale: number) {
		return `translate(${r1(x)}px, ${Math.round(yCenter - h / 2)}px) scale(${scale})`;
	}

	/** Point on a topic's box where an edge attaches on `side`. */
	private anchor(p: Placed, side: Side, outgoing: boolean): Point {
		// Edges tuck slightly under boxed topics; underlined topics attach cleanly to the underline center.
		const inset = p.depth === 0 ? (outgoing ? 12 : 0) : p.depth === 1 ? 3 : 0;
		const underlineY = Math.round(p.y - p.h / 2) + p.h - 1;
		switch (side) {
			case 'left':
				return { x: p.x + inset, y: p.depth >= 2 ? underlineY : p.y };
			case 'right':
				return { x: p.x + p.w - inset, y: p.depth >= 2 ? underlineY : p.y };
			case 'top':
				return { x: p.x + p.w / 2, y: p.y - p.h / 2 + inset };
			case 'bottom':
				return { x: p.x + p.w / 2, y: p.y + p.h / 2 - inset };
		}
	}

	private edgePath(parent: Placed, child: Placed) {
		const fromSide = child.fromSide ?? 'right';
		const toSide = child.toSide ?? 'left';
		const a = this.anchor(parent, fromSide, true);
		const b = this.anchor(child, toSide, false);
		const dx = Math.abs(b.x - a.x);
		const dy = Math.abs(b.y - a.y);
		const ctrl = (pt: Point, side: Side): Point => {
			switch (side) {
				case 'left':
					return { x: pt.x - dx / 2, y: pt.y };
				case 'right':
					return { x: pt.x + dx / 2, y: pt.y };
				case 'top':
					return { x: pt.x, y: pt.y - Math.max(dy * 0.8, 12) };
				case 'bottom':
					return { x: pt.x, y: pt.y + Math.max(dy * 0.8, 12) };
			}
		};
		const c1 = ctrl(a, fromSide);
		const c2 = ctrl(b, toSide);
		let d = `M ${r1(a.x)} ${r1(a.y)} C ${r1(c1.x)} ${r1(c1.y)} ${r1(c2.x)} ${r1(c2.y)} ${r1(b.x)} ${r1(b.y)}`;
		// Draw the underline of depth >= 2 topics as part of the same SVG stroke
		// so there is never a seam or vertical offset between edge and underline.
		if (child.depth >= 2 && (toSide === 'left' || toSide === 'right')) {
			const endX = toSide === 'left' ? child.x + child.w : child.x;
			d += ` L ${r1(endX)} ${r1(b.y)}`;
		} else {
			d += ` L ${r1(b.x)} ${r1(b.y)}`;
		}
		return d;
	}

	private dotPath(a: Point) {
		const x = r1(a.x);
		const y = r1(a.y);
		return `M ${x} ${y} C ${x} ${y} ${x} ${y} ${x} ${y} L ${x} ${y}`;
	}

	private setPath(path: SVGPathElement, d: string) {
		path.setAttribute('d', d);
		if (SUPPORTS_CSS_D) path.style.setProperty('d', `path("${d}")`);
	}

	// ─── Camera ────────────────────────────────────────────────────────────────

	private applyCam() {
		const { x, y, k } = this.cam;
		this.worldEl.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
		if (this.plugin.settings.showGrid) {
			const size = 24 * k;
			this.viewportEl.style.backgroundSize = `${size}px ${size}px`;
			this.viewportEl.style.backgroundPosition = `${x}px ${y}px`;
		}
		this.zoomLabel?.setText(`${Math.round(k * 100)}%`);
	}

	private animateCam(target: Camera, duration = 320) {
		cancelAnimationFrame(this.camFrame);
		if (!this.animationsOn() || duration <= 0) {
			this.cam = { ...target };
			this.applyCam();
			return;
		}
		const from = { ...this.cam };
		const t0 = performance.now();
		const step = (now: number) => {
			const t = Math.min(1, (now - t0) / duration);
			const e = 1 - Math.pow(1 - t, 3);
			this.cam = {
				x: from.x + (target.x - from.x) * e,
				y: from.y + (target.y - from.y) * e,
				k: from.k + (target.k - from.k) * e,
			};
			this.applyCam();
			if (t < 1) this.camFrame = window.requestAnimationFrame(step);
		};
		this.camFrame = window.requestAnimationFrame(step);
	}

	private toViewport(e: { clientX: number; clientY: number }): Point {
		const rect = this.viewportEl.getBoundingClientRect();
		return { x: e.clientX - rect.left, y: e.clientY - rect.top };
	}

	private toWorld(p: Point): Point {
		return { x: (p.x - this.cam.x) / this.cam.k, y: (p.y - this.cam.y) / this.cam.k };
	}

	private zoomAt(sx: number, sy: number, k: number, animate: boolean, from: Camera = this.cam) {
		k = clamp(k, MIN_ZOOM, MAX_ZOOM);
		const wx = (sx - from.x) / from.k;
		const wy = (sy - from.y) / from.k;
		const target = { k, x: sx - wx * k, y: sy - wy * k };
		if (animate) this.animateCam(target, 200);
		else {
			cancelAnimationFrame(this.camFrame);
			this.cam = target;
			this.applyCam();
		}
	}

	zoomBy(factor: number) {
		this.zoomAt(this.viewportEl.clientWidth / 2, this.viewportEl.clientHeight / 2, this.cam.k * factor, true);
	}

	private bounds() {
		let minX = Infinity,
			minY = Infinity,
			maxX = -Infinity,
			maxY = -Infinity;
		for (const p of this.layout.values()) {
			minX = Math.min(minX, p.x);
			maxX = Math.max(maxX, p.x + p.w);
			minY = Math.min(minY, p.y - p.h / 2);
			maxY = Math.max(maxY, p.y + p.h / 2);
		}
		return minX === Infinity ? null : { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
	}

	fit(animate = true) {
		const b = this.bounds();
		if (!b) return;
		const vw = this.viewportEl.clientWidth;
		const vh = this.viewportEl.clientHeight;
		const pad = 64;
		const k = clamp(Math.min((vw - pad * 2) / b.w, (vh - pad * 2) / b.h), MIN_ZOOM, 1);
		const target = { k, x: vw / 2 - (b.x + b.w / 2) * k, y: vh / 2 - (b.y + b.h / 2) * k };
		if (animate) this.animateCam(target, 380);
		else {
			this.cam = target;
			this.applyCam();
		}
	}

	zoomToSelection() {
		const p = this.selectedId ? this.layout.get(this.selectedId) : undefined;
		if (!p) return;
		const k = Math.max(this.cam.k, 1);
		this.animateCam({
			k,
			x: this.viewportEl.clientWidth / 2 - (p.x + p.w / 2) * k,
			y: this.viewportEl.clientHeight / 2 - p.y * k,
		});
	}

	private ensureVisible(id: string, margin = 56) {
		const p = this.layout.get(id);
		if (!p) return;
		const { x, y, k } = this.cam;
		const vw = this.viewportEl.clientWidth;
		const vh = this.viewportEl.clientHeight;
		const left = p.x * k + x;
		const right = (p.x + p.w) * k + x;
		const top = (p.y - p.h / 2) * k + y;
		const bottom = (p.y + p.h / 2) * k + y;
		let dx = 0;
		let dy = 0;
		if (left < margin) dx = margin - left;
		else if (right > vw - margin) dx = Math.max(vw - margin - right, margin - left);
		if (top < margin) dy = margin - top;
		else if (bottom > vh - margin) dy = Math.max(vh - margin - bottom, margin - top);
		if (dx || dy) this.animateCam({ x: x + dx, y: y + dy, k }, 260);
	}

	// ─── Selection & navigation ────────────────────────────────────────────────

	private select(id: string, reveal = true) {
		this.setSelection([id], id);
		if (reveal) this.ensureVisible(id);
	}

	private setSelection(ids: Iterable<string>, anchor: string | null) {
		const next = new Set(ids);
		for (const old of this.selection) if (!next.has(old)) this.views.get(old)?.el.removeClass('is-selected');
		for (const id of next) this.views.get(id)?.el.addClass('is-selected');
		this.selection = next;
		this.anchorId = anchor;
	}

	/** Selected topics without the ones already inside another selected branch. */
	private selectedBranches(includeRoot = false): MindNode[] {
		const out: MindNode[] = [];
		for (const id of this.selection) {
			const node = this.nodes.get(id);
			if (!node || (!includeRoot && this.isRootNode(node))) continue;
			let p = this.parents.get(id);
			let nested = false;
			while (p) {
				if (this.selection.has(p.id)) nested = true;
				p = this.parents.get(p.id) ?? null;
			}
			if (!nested) out.push(node);
		}
		// Keep document order.
		const order = new Map<string, number>();
		let i = 0;
		const walk = (n: MindNode) => {
			order.set(n.id, i++);
			n.children.forEach(walk);
		};
		if (this.doc) for (const root of this.doc.roots) walk(root);
		return out.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
	}

	private navigate(dir: 'left' | 'right' | 'up' | 'down') {
		const id = this.selectedId;
		const p = id ? this.layout.get(id) : undefined;
		const node = id ? this.nodes.get(id) : undefined;
		if (!id || !p || !node) return;
		let target: string | undefined;

		if (this.layoutMode() === 'timeline') {
			target = this.nearestInDirection(id, p, dir);
		} else if (dir === 'left' || dir === 'right') {
			const side = dir === 'right' ? 1 : -1;
			if (p.depth > 0 && p.side !== side) {
				target = this.parents.get(id)?.id;
			} else if (node.collapsed && node.children.length) {
				this.toggleCollapse(id);
				return;
			} else {
				let best = Infinity;
				for (const c of node.children) {
					const cp = this.layout.get(c.id);
					if (!cp || cp.side !== side) continue;
					const d = Math.abs(cp.y - p.y);
					if (d < best) {
						best = d;
						target = c.id;
					}
				}
			}
		} else {
			if (p.depth === 0) return;
			const up = dir === 'up';
			let best = Infinity;
			for (const [cid, c] of this.layout) {
				if (cid === id || c.side !== p.side || c.depth === 0) continue;
				const dy = up ? p.y - c.y : c.y - p.y;
				if (dy <= 1) continue;
				// Same depth wins; otherwise fall back to the closest node in that direction.
				const d = dy + Math.abs(c.depth - p.depth) * 10000 + Math.abs(c.x - p.x) * 0.2;
				if (d < best) {
					best = d;
					target = cid;
				}
			}
		}
		if (target) this.select(target);
	}

	/** Closest topic in a direction, favoring alignment over distance. */
	private nearestInDirection(id: string, p: Placed, dir: 'left' | 'right' | 'up' | 'down') {
		const [ux, uy] = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }[dir];
		const cx = p.x + p.w / 2;
		let best = Infinity;
		let target: string | undefined;
		for (const [cid, c] of this.layout) {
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

	private deselect() {
		this.setSelection([], null);
		this.selectLink(null);
	}

	// ─── Editing ───────────────────────────────────────────────────────────────

	/** Commit any pending edit and wait for the view to settle. */
	private async settle() {
		if (this.editing) this.commitEdit();
		await this.renderChain;
	}

	async startEdit(id: string, mode: 'end' | 'select' | { replace: string }, newSnapshot?: Snapshot) {
		this.clearMarquee();
		if (this.editing && this.editing.id !== id) this.commitEdit();
		await this.renderChain;
		const existingText = this.getNodeText(id);
		const nv = this.views.get(id);
		const queued = this.editQueue;
		const commit = this.editQueueCommit;
		this.editQueue = null;
		this.editQueueCommit = false;
		if (existingText === undefined || !nv || this.editing) return;
		if (newSnapshot && queued) mode = { replace: queued };
		this.select(id);
		this.editing = { id, original: existingText, snapshot: newSnapshot ?? this.snapshot(), isNew: !!newSnapshot };

		nv.renderSeq++; // drop any in-flight Markdown render
		nv.pendingText = null;
		nv.el.addClass('is-editing');
		const c = nv.content;
		c.empty();
		c.removeClass('is-empty');
		c.textContent = typeof mode === 'object' ? mode.replace : toEditorText(existingText);
		c.contentEditable = 'plaintext-only';
		if (c.contentEditable !== 'plaintext-only') c.contentEditable = 'true';
		c.focus({ preventScroll: true });

		const range = c.doc.createRange();
		range.selectNodeContents(c);
		if (mode !== 'select') range.collapse(false);
		const sel = c.win.getSelection();
		sel?.removeAllRanges();
		sel?.addRange(range);
		if (newSnapshot && commit) this.commitEdit();
		else this.scheduleRelayout();
	}

	private endEditing(nv: NodeView) {
		const hadFocus = nv.content.contains(nv.content.doc.activeElement);
		nv.content.removeAttribute('contenteditable');
		nv.el.removeClass('is-editing');
		nv.renderedText = null;
		if (hadFocus) this.focusViewport();
	}

	/** Returns false if the node no longer exists (an empty new topic is discarded). */
	private commitEdit(): boolean {
		const ed = this.editing;
		if (!ed) return true;
		this.editing = null;
		const nv = this.views.get(ed.id);
		const node = this.nodes.get(ed.id);
		const floating = this.floatings.get(ed.id);
		if (!nv || (!node && !floating)) return false;
		const text = normalizeEditedText(readEditorRawText(nv.content));
		this.endEditing(nv);
		if (ed.isNew && !text) {
			if (node) this.discardNew(node);
			else if (floating) this.discardNewFloating(floating);
			return false;
		}
		const isRoot = this.isRootNode(node);
		if ((text || !isRoot) && (text !== ed.original || ed.isNew)) {
			this.setNodeText(ed.id, text);
			this.pushUndo(ed.snapshot);
			this.requestSave();
		}
		void this.render(true);
		return true;
	}

	private cancelEdit() {
		const ed = this.editing;
		if (!ed) return;
		this.editing = null;
		const nv = this.views.get(ed.id);
		const node = this.nodes.get(ed.id);
		const floating = this.floatings.get(ed.id);
		if (nv) this.endEditing(nv);
		if (ed.isNew && node) this.discardNew(node);
		else if (ed.isNew && floating) this.discardNewFloating(floating);
		else void this.render(true);
	}

	private discardNewFloating(floating: FloatingNode) {
		if (this.doc) {
			this.doc.floating.remove(floating);
			this.selectedId = null;
		}
		void this.render(true);
	}

	private discardNew(node: MindNode) {
		const parent = this.parents.get(node.id);
		if (parent) {
			parent.children.remove(node);
			this.selectedId = parent.id;
		} else if (this.doc && this.doc.roots.length > 1) {
			const idx = this.doc.roots.indexOf(node);
			if (idx >= 0) {
				this.doc.roots.splice(idx, 1);
				this.selectedId = (this.doc.roots[idx] ?? this.doc.roots[idx - 1])?.id ?? null;
			}
		}
		void this.render(true);
	}

	private insertEditorNewline(content: HTMLElement) {
		if (!content.doc.execCommand('insertLineBreak') && !content.doc.execCommand('insertText', false, '\n')) {
			const sel = content.win.getSelection();
			if (sel && sel.rangeCount > 0) {
				const range = sel.getRangeAt(0);
				range.deleteContents();
				const nl = content.doc.createTextNode('\n');
				range.insertNode(nl);
				range.setStartAfter(nl);
				range.collapse(true);
				sel.removeAllRanges();
				sel.addRange(range);
			}
		}
		this.scheduleRelayout();
	}

	private onEditorKeyDown(e: KeyboardEvent, id: string) {
		if (this.editing?.id !== id || e.isComposing) return;
		const mod = Platform.isMacOS ? e.metaKey : e.ctrlKey;
		if (mod && !e.altKey) {
			const k = e.key.toLowerCase();
			if (e.shiftKey && k === 'e') {
				e.preventDefault();
				e.stopPropagation();
				void this.openEmbedPicker();
				return;
			}
			if (this.handleEditorFormatShortcut(e, id, k)) return;
		}
		if (e.key === 'Enter') {
			e.preventDefault();
			e.stopPropagation();
			if (e.shiftKey) {
				const nv = this.views.get(id);
				if (nv) this.insertEditorNewline(nv.content);
			} else {
				this.commitEdit();
			}
		} else if (e.key === 'Tab') {
			e.preventDefault();
			e.stopPropagation();
			if (this.commitEdit()) {
				if (e.shiftKey) void this.outdent(id);
				else void this.addTopic(id);
			}
		} else if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			this.cancelEdit();
		}
	}

	private handleEditorFormatShortcut(e: KeyboardEvent, id: string, key: string): boolean {
		const nv = this.views.get(id);
		if (!nv) return false;
		if (!e.shiftKey && key === 'b') {
			e.preventDefault();
			e.stopPropagation();
			this.applyEditorWrap(nv.content, '**');
			return true;
		}
		if (!e.shiftKey && key === 'i') {
			e.preventDefault();
			e.stopPropagation();
			this.applyEditorWrap(nv.content, '*');
			return true;
		}
		if (e.shiftKey && key === 's') {
			e.preventDefault();
			e.stopPropagation();
			this.applyEditorWrap(nv.content, '~~');
			return true;
		}
		if (!e.shiftKey && key === 'e') {
			e.preventDefault();
			e.stopPropagation();
			this.applyEditorWrap(nv.content, '`');
			return true;
		}
		if (e.shiftKey && key === 'h') {
			e.preventDefault();
			e.stopPropagation();
			this.applyEditorWrap(nv.content, '==');
			return true;
		}
		if (!e.shiftKey && key === 'k') {
			e.preventDefault();
			e.stopPropagation();
			this.applyEditorLink(nv.content);
			return true;
		}
		return false;
	}

	private getEditorSelectionOffsets(el: HTMLElement): { start: number; end: number; text: string } {
		const text = el.textContent ?? '';
		const sel = el.win.getSelection();
		if (!sel || sel.rangeCount === 0) return { start: text.length, end: text.length, text };
		const range = sel.getRangeAt(0);
		if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
			return { start: text.length, end: text.length, text };
		}
		const preStart = el.doc.createRange();
		preStart.selectNodeContents(el);
		preStart.setEnd(range.startContainer, range.startOffset);
		const start = preStart.toString().length;

		const preEnd = el.doc.createRange();
		preEnd.selectNodeContents(el);
		preEnd.setEnd(range.endContainer, range.endOffset);
		const end = preEnd.toString().length;
		return start <= end ? { start, end, text } : { start: end, end: start, text };
	}

	private setEditorTextAndSelection(el: HTMLElement, nextText: string, selStart: number, selEnd: number) {
		el.textContent = nextText;
		const textNode = el.firstChild;
		const sel = el.win.getSelection();
		if (!sel) return;
		const range = el.doc.createRange();
		if (textNode && textNode.nodeType === Node.TEXT_NODE) {
			const len = (textNode.textContent ?? '').length;
			range.setStart(textNode, clamp(selStart, 0, len));
			range.setEnd(textNode, clamp(selEnd, 0, len));
		} else {
			range.selectNodeContents(el);
			range.collapse(false);
		}
		sel.removeAllRanges();
		sel.addRange(range);
		this.scheduleRelayout();
	}

	private applyEditorWrap(el: HTMLElement, prefix: string, suffix = prefix) {
		const { start, end, text } = this.getEditorSelectionOffsets(el);
		const selected = text.slice(start, end);
		const before = text.slice(0, start);
		const after = text.slice(end);

		if (start !== end) {
			// If markers are immediately around the selection, unwrap them.
			if (before.endsWith(prefix) && after.startsWith(suffix)) {
				const next = before.slice(0, -prefix.length) + selected + after.slice(suffix.length);
				this.setEditorTextAndSelection(el, next, start - prefix.length, end - prefix.length);
				return;
			}
			// If the selected text itself is wrapped, unwrap it.
			const toggled = toggleMarkdownWrap(selected, prefix, suffix);
			const next = before + toggled + after;
			this.setEditorTextAndSelection(el, next, start, start + toggled.length);
			return;
		}

		// No selection: if cursor is between empty markers, remove them; else insert markers and place caret inside.
		if (before.endsWith(prefix) && after.startsWith(suffix)) {
			const next = before.slice(0, -prefix.length) + after.slice(suffix.length);
			this.setEditorTextAndSelection(el, next, start - prefix.length, start - prefix.length);
			return;
		}
		const next = before + prefix + suffix + after;
		const caret = start + prefix.length;
		this.setEditorTextAndSelection(el, next, caret, caret);
	}

	private applyEditorLink(el: HTMLElement) {
		const { start, end, text } = this.getEditorSelectionOffsets(el);
		const selected = text.slice(start, end);
		const before = text.slice(0, start);
		const after = text.slice(end);
		if (/^https?:\/\/\S+$/i.test(selected.trim())) {
			const url = selected.trim();
			const next = `${before}[](${url})${after}`;
			const caret = start + 1;
			this.setEditorTextAndSelection(el, next, caret, caret);
			return;
		}
		const next = `${before}[${selected}]()${after}`;
		const caret = start + 1 + selected.length + 2;
		this.setEditorTextAndSelection(el, next, caret, caret);
	}

	private async formatSelectedNodes(prefix: string, suffix = prefix) {
		const ids = this.selection.size ? Array.from(this.selection) : this.selectedId ? [this.selectedId] : [];
		if (!ids.length) return;
		await this.mutate(() => {
			let changed = false;
			for (const id of ids) {
				const curText = this.getNodeText(id);
				if (!curText || !curText.trim()) continue;
				const next = toggleMarkdownWrap(curText, prefix, suffix);
				if (next !== curText) {
					this.setNodeText(id, next);
					changed = true;
				}
			}
			return changed ? undefined : false;
		});
	}

	async openEmbedPicker() {
		const id = this.editing?.id ?? this.selectedId;
		if (!id) return;
		if (!this.editing) await this.startEdit(id, 'end');
		if (!this.editing || this.editing.id !== id) return;
		const nv = this.views.get(id);
		if (!nv) return;
		const content = nv.content;
		const sel = content.win.getSelection();
		const savedRange = sel?.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
		this.embedPickerOpen = true;
		new EmbedFileModal(
			this.app,
			(file) => {
				this.embedPickerOpen = false;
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
				this.embedPickerOpen = false;
				if (this.editing?.id === id) content.focus({ preventScroll: true });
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

	private snapshot(): Snapshot {
		return {
			roots: this.doc!.roots.map(cloneTree),
			floating: cloneFloating(this.doc!.floating),
			links: cloneLinks(this.doc!.links),
			selected: this.selectedId,
		};
	}

	private pushUndo(s: Snapshot) {
		this.undoStack.push(s);
		if (this.undoStack.length > 200) this.undoStack.shift();
		this.redoStack = [];
	}

	private async mutate(fn: () => void | false) {
		await this.settle();
		if (!this.doc) return;
		const snap = this.snapshot();
		if (fn() === false) return;
		this.pushUndo(snap);
		this.requestSave();
		await this.render(true);
		if (this.selectedId) this.ensureVisible(this.selectedId);
	}

	private async insertNew(parent: MindNode, index: number) {
		const snap = this.snapshot();
		const node = createNode();
		parent.collapsed = false;
		parent.children.splice(index, 0, node);
		this.selectedId = node.id;
		await this.render(true);
		this.ensureVisible(node.id);
		await this.startEdit(node.id, 'end', snap);
	}

	async addTopic(parentId: string) {
		this.editQueue ??= '';
		try {
			await this.settle();
			const parent = this.nodes.get(parentId);
			if (parent) await this.insertNew(parent, parent.children.length);
		} finally {
			this.editQueue = null;
			this.editQueueCommit = false;
		}
	}

	async addSibling(id: string, before = false) {
		this.editQueue ??= '';
		try {
			await this.settle();
			const node = this.nodes.get(id);
			const parent = this.parents.get(id);
			if (!node) return;
			if (!parent) return await this.insertNew(node, node.children.length);
			const idx = parent.children.indexOf(node);
			await this.insertNew(parent, before ? idx : idx + 1);
		} finally {
			this.editQueue = null;
			this.editQueueCommit = false;
		}
	}

	async addCentralTopic(worldPos?: Point) {
		this.editQueue ??= '';
		try {
			await this.settle();
			if (!this.doc) return;
			const snap = this.snapshot();
			const root = createNode('', undefined, worldPos);
			this.doc.roots.push(root);
			this.selectedId = root.id;
			await this.render(true);
			this.ensureVisible(root.id);
			await this.startEdit(root.id, 'end', snap);
		} finally {
			this.editQueue = null;
			this.editQueueCommit = false;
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
		this.editQueue ??= '';
		try {
			await this.settle();
			if (!this.doc) return;
			const pos = worldPos ?? this.defaultFloatingPos();
			const snap = this.snapshot();
			const f = createFloatingNode(initialText, pos.x, pos.y);
			this.doc.floating.push(f);
			this.selectedId = f.id;
			await this.render(true);
			this.ensureVisible(f.id);
			if (initialText) {
				this.pushUndo(snap);
				this.requestSave();
			} else {
				await this.startEdit(f.id, 'end', snap);
			}
		} finally {
			this.editQueue = null;
			this.editQueueCommit = false;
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
		return this.toWorld({ x: vw / 2, y: vh / 2 });
	}

	private pruneOrphanLinks() {
		if (!this.doc) return;
		const validStable = new Set<string>();
		const walk = (n: MindNode) => {
			if (n.stableId) validStable.add(n.stableId);
			n.children.forEach(walk);
		};
		for (const r of this.doc.roots) walk(r);
		for (const f of this.doc.floating) validStable.add(f.stableId);
		this.doc.links = this.doc.links.filter((l) => validStable.has(l.from) && validStable.has(l.to));
		if (this.selectedLinkId && !this.doc.links.some((l) => l.id === this.selectedLinkId)) this.selectedLinkId = null;
	}

	async deleteNode(id: string) {
		const floating = this.floatings.get(id);
		if (floating && this.doc) {
			await this.mutate(() => {
				this.doc!.floating.remove(floating);
				this.pruneOrphanLinks();
				this.selectedId = null;
			});
			return;
		}
		const node = this.nodes.get(id);
		const parent = this.parents.get(id);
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
			.map((id) => this.floatings.get(id))
			.filter((f): f is FloatingNode => !!f);
		const branches = this.selectedBranches();
		if (branches.length === 0 && selectedFloatings.length === 0) {
			if (this.selectedId) await this.deleteNode(this.selectedId);
			return;
		}
		if (branches.length === 1 && selectedFloatings.length === 0) return this.deleteNode(branches[0].id);
		if (branches.length === 0 && selectedFloatings.length === 1) return this.deleteNode(selectedFloatings[0].id);
		const parent = branches[0] ? this.parents.get(branches[0].id) : null;
		await this.mutate(() => {
			for (const n of branches) this.parents.get(n.id)?.children.remove(n);
			for (const f of selectedFloatings) this.doc?.floating.remove(f);
			this.pruneOrphanLinks();
			this.selectedId = parent && this.nodes.has(parent.id) ? parent.id : null;
		});
	}

	async outdent(id: string) {
		const node = this.nodes.get(id);
		const parent = this.parents.get(id);
		const grand = parent ? this.parents.get(parent.id) : null;
		if (!node || !parent || !grand) return;
		await this.mutate(() => {
			parent.children.remove(node);
			grand.children.splice(grand.children.indexOf(parent) + 1, 0, node);
		});
	}

	async moveSibling(id: string, delta: number) {
		const node = this.nodes.get(id);
		const parent = this.parents.get(id);
		if (!node || !parent) return;
		const i = parent.children.indexOf(node);
		const j = i + delta;
		if (j < 0 || j >= parent.children.length) return;
		await this.mutate(() => {
			parent.children.splice(i, 1);
			parent.children.splice(j, 0, node);
		});
	}

	/** Move topics (with their branches) onto, before or after a target, keeping their order. */
	private async moveNodes(ids: string[], target: DropTarget) {
		const nodes = ids.map((id) => this.nodes.get(id)).filter((n): n is MindNode => !!n && !!this.parents.get(n.id));
		const targetNode = this.nodes.get(target.id);
		const targetParent = this.parents.get(target.id);
		if (!nodes.length || !targetNode) return;
		if (target.mode !== 'inside' && !targetParent) return;
		await this.mutate(() => {
			for (const n of nodes) this.parents.get(n.id)!.children.remove(n);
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
		const node = this.nodes.get(id);
		if (!node || !node.children.length) return;
		node.collapsed = !node.collapsed;
		void this.render(true).then(() => this.ensureVisible(id));
	}

	private setAllCollapsed(collapsed: boolean) {
		if (!this.doc) return;
		const walk = (n: MindNode, depth: number) => {
			if (depth === 0 && !collapsed) n.collapsed = false;
			else if (depth > 0) n.collapsed = collapsed && n.children.length > 0;
			n.children.forEach((c) => walk(c, depth + 1));
		};
		for (const root of this.doc.roots) walk(root, 0);
		if (collapsed && this.selectedId) {
			// Keep the selection on a topic that stays visible.
			let cur = this.nodes.get(this.selectedId);
			while (cur && this.parents.get(cur.id) && !this.isRootNode(this.parents.get(cur.id))) {
				cur = this.parents.get(cur.id)!;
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
		const s = this.undoStack.pop();
		if (!s) return;
		this.redoStack.push(this.snapshot());
		this.restore(s);
	}

	redo() {
		const s = this.redoStack.pop();
		if (!s) return;
		this.undoStack.push(this.snapshot());
		this.restore(s);
	}

	private restore(s: Snapshot) {
		if (!this.doc) return;
		this.doc.roots = s.roots.map(cloneTree);
		this.doc.floating = cloneFloating(s.floating);
		this.doc.links = cloneLinks(s.links);
		this.selectedId = s.selected;
		this.requestSave();
		void this.render(true).then(() => this.selectedId && this.ensureVisible(this.selectedId));
	}

	private async copy(id: string) {
		const branches = this.selection.has(id) ? this.selectedBranches(true) : [];
		const nodes = branches.length ? branches : [this.nodes.get(id)].filter((n): n is MindNode => !!n);
		const floatings = this.selection.has(id)
			? (this.doc?.floating.filter((f) => this.selection.has(f.id)) ?? [])
			: [this.floatings.get(id)].filter((f): f is FloatingNode => !!f);
		const parts: string[] = [];
		if (nodes.length) parts.push(toMarkdownList(nodes));
		if (floatings.length) parts.push(floatings.map((f) => `- ${f.text}`).join('\n'));
		const clipboardText = parts.join('\n');
		if (!clipboardText) return;
		if (floatings.length > 0 && nodes.length === 0) {
			const anchor = floatings[0];
			this.floatingClipboard = {
				clipboardText,
				items: floatings.map((f) => ({
					text: f.text,
					size: f.size,
					dx: f.x - anchor.x,
					dy: f.y - anchor.y,
				})),
				anchorX: anchor.x,
				anchorY: anchor.y,
				pasteCount: 0,
			};
		} else {
			this.floatingClipboard = null;
		}
		try {
			await navigator.clipboard.writeText(clipboardText);
		} catch {
			// Clipboard write may be unavailable or denied in some contexts.
		}
	}

	private async cut(id: string) {
		const canCut =
			!!this.parents.get(id) ||
			this.floatings.has(id) ||
			(this.selection.has(id) &&
				(this.selectedBranches().length > 0 ||
					Array.from(this.selection).some((sid) => this.floatings.has(sid))));
		if (!canCut) return;
		await this.copy(id);
		if (this.selection.has(id)) await this.deleteSelection();
		else await this.deleteNode(id);
	}

	private extractClipboardImage(data: DataTransfer | null): File | null {
		if (!data) return null;
		if (data.items) {
			for (const item of Array.from(data.items)) {
				if (item.kind === 'file' && item.type.startsWith('image/')) {
					const file = item.getAsFile();
					if (file) return file;
				}
			}
		}
		if (data.files) {
			for (const file of Array.from(data.files)) {
				if (file.type.startsWith('image/')) return file;
			}
		}
		return null;
	}

	private imageExtensionForMime(mime: string, name?: string): string {
		const extFromName = name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
		if (extFromName && ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif'].includes(extFromName)) {
			return extFromName === 'jpeg' ? 'jpg' : extFromName;
		}
		const map: Record<string, string> = {
			'image/png': 'png',
			'image/jpeg': 'jpg',
			'image/gif': 'gif',
			'image/webp': 'webp',
			'image/svg+xml': 'svg',
			'image/bmp': 'bmp',
			'image/avif': 'avif',
		};
		return map[mime.toLowerCase()] ?? 'png';
	}

	private async saveClipboardImage(blob: Blob, originalName?: string): Promise<string | null> {
		try {
			const ext = this.imageExtensionForMime(blob.type, originalName);
			const now = new Date();
			const pad = (n: number) => String(n).padStart(2, '0');
			const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
			const filename = `Pasted image ${stamp}.${ext}`;
			const sourcePath = this.file?.path ?? '';
			const targetPath = this.app.fileManager?.getAvailablePathForAttachment
				? await this.app.fileManager.getAvailablePathForAttachment(filename, sourcePath)
				: filename;
			const buf = await blob.arrayBuffer();
			const created = await this.app.vault.createBinary(targetPath, buf);
			const linktext = this.app.fileManager?.generateMarkdownLink
				? this.app.fileManager.generateMarkdownLink(created, sourcePath)
				: `![[${created.path}]]`;
			return linktext.startsWith('!') ? linktext : `!${linktext}`;
		} catch (err) {
			console.error('[native-mindmap] Failed to paste image', err);
			new Notice(`Could not paste image: ${err instanceof Error ? err.message : err}`);
			return null;
		}
	}

	private async insertPastedImage(blob: Blob, originalName?: string) {
		const embed = await this.saveClipboardImage(blob, originalName);
		if (!embed || !this.doc) return;
		const id = this.selectedId;
		if (id && this.floatings.has(id)) {
			const f = this.floatings.get(id)!;
			await this.mutate(() => {
				f.text = f.text.trim() ? `${f.text.trim()} ${embed}` : embed;
			});
			return;
		}
		if (id && this.nodes.has(id)) {
			const parent = this.nodes.get(id)!;
			await this.mutate(() => {
				const child = createNode(embed);
				parent.collapsed = false;
				parent.children.push(child);
				this.selectedId = child.id;
			});
			return;
		}
		// No node selected: create a standalone floating card at the last cursor position (or viewport center).
		const pos = this.lastPointerWorld ?? this.defaultFloatingPos();
		await this.addFloatingNote(pos, embed);
	}

	private onPasteEvent(e: ClipboardEvent) {
		if (this.editing || !this.doc) return;
		const t = e.target as HTMLElement | null;
		if (t && t !== this.viewportEl && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
		const imageFile = this.extractClipboardImage(e.clipboardData);
		if (imageFile) {
			e.preventDefault();
			e.stopPropagation();
			void this.insertPastedImage(imageFile, imageFile.name);
			return;
		}
		const text = e.clipboardData?.getData('text/plain');
		if (!text) return;
		e.preventDefault();
		e.stopPropagation();
		void this.pasteText(text);
	}

	private async readClipboardImageFallback(): Promise<Blob | null> {
		try {
			const read = (navigator.clipboard as Clipboard & { read?: () => Promise<ClipboardItem[]> })?.read;
			if (typeof read !== 'function') return null;
			const items = await read.call(navigator.clipboard);
			for (const item of items) {
				const imgType = item.types.find((t) => t.startsWith('image/'));
				if (imgType) return await item.getType(imgType);
			}
		} catch {
			// Permission or unsupported; fall through to text paste.
		}
		return null;
	}

	private async pasteText(text: string) {
		if (!this.doc || !text.trim()) return;
		const id = this.selectedId;
		const parent = id ? this.nodes.get(id) : undefined;
		if (parent) {
			const added = parseFragment(text);
			if (!added.length) return;
			await this.mutate(() => {
				parent.collapsed = false;
				parent.children.push(...added);
				this.selectedId = added[0].id;
			});
			return;
		}
		const selFloat = id ? this.floatings.get(id) : undefined;
		if (this.floatingClipboard && this.floatingClipboard.clipboardText.trim() === text.trim()) {
			this.floatingClipboard.pasteCount++;
			const pos = selFloat
				? { x: selFloat.x + 28, y: selFloat.y + 28 }
				: (this.lastPointerWorld ?? this.defaultFloatingPos());
			const items = this.floatingClipboard.items;
			const newIds: string[] = [];
			await this.mutate(() => {
				for (const item of items) {
					const f = createFloatingNode(item.text, pos.x + item.dx, pos.y + item.dy, undefined, item.size);
					this.doc!.floating.push(f);
					newIds.push(f.id);
				}
				this.setSelection(newIds, newIds[0] ?? null);
			});
			if (newIds[0]) this.ensureVisible(newIds[0]);
			return;
		}
		const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
		while (lines.length && lines[0].trim() === '') lines.shift();
		while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
		if (!lines.length) return;
		if (lines.length === 1) {
			lines[0] = lines[0].replace(/^[ \t]*[-*+][ \t]+/, '').trim();
		} else {
			for (let i = 0; i < lines.length; i++) lines[i] = lines[i].trim();
		}
		const clean = lines.join('<br>').trim();
		if (!clean) return;
		const pos = selFloat
			? { x: selFloat.x + 28, y: selFloat.y + 28 }
			: (this.lastPointerWorld ?? this.defaultFloatingPos());
		await this.addFloatingNote(pos, clean);
	}

	private async paste() {
		const img = await this.readClipboardImageFallback();
		if (img) {
			await this.insertPastedImage(img);
			return;
		}
		let text = '';
		try {
			text = await navigator.clipboard.readText();
		} catch {
			// Fall back to internal floating clipboard if clipboard read is unavailable.
		}
		if (!text && this.floatingClipboard) {
			text = this.floatingClipboard.clipboardText;
		}
		await this.pasteText(text);
	}

	// ─── Input ─────────────────────────────────────────────────────────────────

	private onKeyDown(e: KeyboardEvent) {
		if (this.editing || e.isComposing || !this.doc) return;
		// Ignore typing in the view header's title field and other inputs.
		const t = e.target as HTMLElement;
		if (t !== this.viewportEl && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
		if (this.editQueue !== null) {
			// A topic is being created: buffer what's typed until its editor opens.
			if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) this.editQueue += e.key;
			else if (e.key === 'Backspace') this.editQueue = this.editQueue.slice(0, -1);
			else if (e.key === 'Enter') this.editQueueCommit = true;
			e.preventDefault();
			e.stopPropagation();
			return;
		}
		const mod = Platform.isMacOS ? e.metaKey : e.ctrlKey;
		const key = e.key;
		const sel = this.selectedId ? this.nodes.get(this.selectedId) : undefined;
		const isRoot = this.isRootNode(sel);
		const run = (fn: () => unknown) => {
			e.preventDefault();
			e.stopPropagation();
			void fn();
		};

		if (sel || this.isFloatingId(this.selectedId) || this.selectedLinkId) {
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
			const targetId = sel?.id ?? (this.isFloatingId(this.selectedId) ? this.selectedId! : null);
			if (k === 'c' && targetId) return run(() => this.copy(targetId));
			if (k === 'x' && targetId) return run(() => this.cut(targetId));
			if (k === 'v') return run(() => this.paste());
			if (e.shiftKey && k === 'e' && (sel || this.isFloatingId(this.selectedId))) return run(() => this.openEmbedPicker());
			if (e.shiftKey && k === 'l' && (sel || this.isFloatingId(this.selectedId))) {
				return run(() => this.selectedId && this.startConnecting(this.selectedId));
			}
			if (!e.shiftKey && k === 'b' && (sel || this.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('**'));
			if (!e.shiftKey && k === 'i' && (sel || this.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('*'));
			if (e.shiftKey && k === 's' && (sel || this.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('~~'));
			if (!e.shiftKey && k === 'e' && (sel || this.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('`'));
			if (e.shiftKey && k === 'h' && (sel || this.isFloatingId(this.selectedId))) return run(() => this.formatSelectedNodes('=='));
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
				// Tap Space to edit; hold it and drag to pan (handled on key up).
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
				const root = this.rootOfNode(this.selectedId);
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
			const p = this.toViewport(e);
			this.zoomAt(p.x, p.y, this.cam.k * Math.exp(-clamp(dy, -50, 50) * 0.008), false);
			return;
		}
		if (e.shiftKey && !dx) {
			dx = dy;
			dy = 0;
		}
		cancelAnimationFrame(this.camFrame);
		this.cam.x -= dx;
		this.cam.y -= dy;
		this.applyCam();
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
		if (this.editing && target.closest('.is-editing')) return;
		if (this.editing) this.commitEdit();
		if (target.closest('.mm-toggle') || target.closest('.mm-size-bar') || target.closest('.mm-todo-checkbox')) return;
		if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
		if (Platform.isMacOS && e.button === 0 && e.ctrlKey) return;

		const pt = this.toViewport(e);
		this.lastPointerWorld = this.toWorld(pt);

		// Interactive cross-link connection mode: clicking a target node creates the link.
		if (this.connecting && e.button === 0) {
			const nodeEl = target.closest('.mm-node') as HTMLElement | null;
			const targetId = nodeEl && !nodeEl.hasClass('mm-exiting') ? nodeEl.dataset.id : undefined;
			const fromId = this.connecting.fromId;
			this.cancelConnecting();
			if (targetId && targetId !== fromId && (this.nodes.has(targetId) || this.floatings.has(targetId))) {
				void this.createCrossLink(fromId, targetId);
			}
			return;
		}

		// Dragging the middle bend control handle of a selected cross-link.
		const bendHandle = target.closest('.mm-link-handle') as SVGCircleElement | null;
		if (bendHandle && e.button === 0) {
			const linkId = bendHandle.dataset.linkId;
			const link = linkId ? this.doc?.links.find((l) => l.id === linkId) : undefined;
			if (linkId && link) {
				const geom = this.computeLinkGeometry(link);
				if (geom) {
					this.focusViewport();
					this.bendDrag = {
						linkId,
						pointerId: e.pointerId,
						mid: geom.mid,
						snapshot: this.snapshot(),
						moved: false,
					};
					this.viewportEl.setPointerCapture(e.pointerId);
					return;
				}
			}
		}

		// Clicking a cross-link path or its label selects the link.
		const linkHit = (target.closest('.mm-link-hit') ?? target.closest('.mm-link-label')) as HTMLElement | null;
		if (linkHit && e.button === 0) {
			const linkId = linkHit.dataset.linkId;
			if (linkId) {
				this.focusViewport();
				this.selectLink(linkId);
				return;
			}
		}

		// Links stay clickable: only capture the pointer once a drag really starts.
		const onLink = !!target.closest('a');

		this.pointers.set(e.pointerId, pt);
		this.focusViewport();
		if (this.pointers.size === 2) return this.startPinch();
		if (this.pointers.size > 2) return;
		cancelAnimationFrame(this.camFrame);

		const nodeEl = target.closest('.mm-node') as HTMLElement | null;
		const id = nodeEl && !nodeEl.hasClass('mm-exiting') ? nodeEl.dataset.id : undefined;
		const panning = e.button === 1 || !!this.space || e.pointerType === 'touch';
		if (this.space) this.space.used = true;
		if (id && e.button === 0 && !this.space && (this.nodes.has(id) || this.floatings.has(id))) {
			this.selectLink(null);
			if (e.shiftKey || e.metaKey) {
				// Shift-click adds or removes a topic from the selection.
				const next = new Set(this.selection);
				if (next.has(id)) next.delete(id);
				else next.add(id);
				this.setSelection(next, next.has(id) ? id : (next.values().next().value ?? null));
				return;
			}
			const wasSelected = this.selectedId === id;
			// Keep a multi-selection when grabbing one of its topics, so they move together.
			if (this.selection.has(id) && this.selection.size > 1) this.anchorId = id;
			else this.select(id, false);
			const kind: DragState['kind'] = this.floatings.has(id)
				? 'floating'
				: this.isRootNode(this.nodes.get(id))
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
			this.pan = { pointerId: e.pointerId, start: pt, cam: { ...this.cam }, moved: false };
		} else if (e.button === 0) {
			this.clearMarquee();
			this.selectLink(null);
			const el = this.viewportEl.createDiv({ cls: 'mm-marquee' });
			el.hide();
			this.marquee = { pointerId: e.pointerId, start: pt, additive: e.shiftKey || e.metaKey, base: new Set(this.selection), el, moved: false };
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
			cam: { ...this.cam },
		};
	}

	private onPointerMove(e: PointerEvent) {
		const pt = this.toViewport(e);
		this.lastPointerWorld = this.toWorld(pt);
		if (this.connecting) {
			this.connecting.cursorWorld = this.toWorld(pt);
			this.updateConnectingPreview();
		}
		if (this.bendDrag?.pointerId === e.pointerId) {
			const w = this.toWorld(pt);
			const link = this.doc?.links.find((l) => l.id === this.bendDrag!.linkId);
			if (link) {
				this.bendDrag.moved = true;
				// Control point Q = 2 * cursor - mid so the curve passes through the dragged handle!
				const dx = Math.round((w.x - this.bendDrag.mid.x) * 2);
				const dy = Math.round((w.y - this.bendDrag.mid.y) * 2);
				link.bend = { dx, dy };
				this.renderLinks();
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
			this.cam = { k, x: c.x - wx * k, y: c.y - wy * k };
			this.applyCam();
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
			const a = this.toWorld({ x, y });
			const b = this.toWorld({ x: x + w, y: y + h });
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
				this.cam = { x: pan.cam.x + dx, y: pan.cam.y + dy, k: this.cam.k };
				this.applyCam();
			}
			return;
		}

		const d = this.drag;
		if (d?.pointerId !== e.pointerId) return;
		if (!d.active) {
			if (Math.hypot(pt.x - d.start.x, pt.y - d.start.y) < 6) return;
			if (this.editing) return;
			if (!this.viewportEl.hasPointerCapture(d.pointerId)) this.viewportEl.setPointerCapture(d.pointerId);
			if (!this.beginDrag(d)) {
				// Dragging the central topic pans the canvas instead.
				this.drag = null;
				this.pan = { pointerId: e.pointerId, start: d.start, cam: { ...this.cam }, moved: true };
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
			this.renderLinks();
			if (bd.moved && e.type === 'pointerup') {
				this.pushUndo(bd.snapshot);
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
			// A plain click on empty space clears the selection.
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
		// Tap / click on a topic.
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
		else this.ensureVisible(d.id);
	}

	private getEmbeddedLink(id: string, target?: HTMLElement | null): string | null {
		const nv = this.views.get(id);
		const nodeText = this.getNodeText(id);
		if (!nv || nodeText === undefined) return null;
		if (this.editing?.id !== id) {
			let embed = target?.closest('.internal-embed') as HTMLElement | null;
			if (embed && !nv.content.contains(embed)) embed = null;
			while (embed?.parentElement?.closest('.internal-embed')) {
				embed = embed.parentElement.closest('.internal-embed') as HTMLElement | null;
			}
			embed ??= nv.content.querySelector('.internal-embed') as HTMLElement | null;
			const src = embed?.getAttribute('src') ?? embed?.getAttribute('data-href');
			if (src) return src;
		}
		const text = this.editing?.id === id ? (nv.content.textContent ?? '') : nodeText;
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
		const nodeText = this.getNodeText(id);
		if (!nv || nodeText === undefined) return null;
		if (this.editing?.id !== id) {
			const card = target?.closest('.mm-yt-card') as HTMLElement | null;
			if (card && nv.content.contains(card) && card.dataset.youtubeUrl) return card.dataset.youtubeUrl;
			const existing = nv.content.querySelector('.mm-yt-card') as HTMLElement | null;
			if (existing?.dataset.youtubeUrl) return existing.dataset.youtubeUrl;
		}
		const text = this.editing?.id === id ? (nv.content.textContent ?? '') : nodeText;
		return findYouTubeInText(text)?.url ?? null;
	}

	private getLinkPreviewUrl(id: string, target?: HTMLElement | null): string | null {
		const nv = this.views.get(id);
		const nodeText = this.getNodeText(id);
		if (!nv || nodeText === undefined) return null;
		if (target !== undefined) {
			if (this.editing?.id === id) return null;
			const card = target?.closest('.mm-og-card') as HTMLElement | null;
			return card && nv.content.contains(card) && card.dataset.linkUrl ? card.dataset.linkUrl : null;
		}
		if (this.editing?.id !== id) {
			const existing = nv.content.querySelector('.mm-og-card') as HTMLElement | null;
			if (existing?.dataset.linkUrl) return existing.dataset.linkUrl;
		}
		if (!this.plugin.settings.linkPreviews) return null;
		const text = this.editing?.id === id ? (nv.content.textContent ?? '') : nodeText;
		return findPreviewUrlInText(text);
	}

	openSelectedEmbeddedFile(): boolean {
		const id = this.editing?.id ?? this.selectedId;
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
			if (this.editing) this.commitEdit();
			window.open(youtubeUrl, '_blank', 'noopener,noreferrer');
			return true;
		}
		if (linkUrl) {
			if (this.editing) this.commitEdit();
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
		if (this.editing) this.commitEdit();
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
			const f = this.floatings.get(d.id);
			if (!f) return false;
			d.active = true;
			d.origPos = { x: f.x, y: f.y };
			d.snapshot = this.snapshot();
			this.draggedFloatingId = f.id;
			nv.el.addClass('is-dragging-floating');
			this.viewportEl.addClass('is-dragging');
			return true;
		}

		if (d.kind === 'root') {
			const root = this.nodes.get(d.id);
			if (!root) return false;
			d.active = true;
			d.origPos = { x: root.pos?.x ?? p.x + p.w / 2, y: root.pos?.y ?? p.y };
			d.snapshot = this.snapshot();
			this.viewportEl.addClass('is-dragging');
			this.contentEl.addClass('mm-no-anim');
			return true;
		}

		const node = this.nodes.get(d.id);
		if (!node || !this.parents.get(d.id)) return false;
		d.active = true;
		d.subtree = new Set();
		const walk = (n: MindNode) => {
			d.subtree!.add(n.id);
			n.children.forEach(walk);
		};
		d.movers = this.selection.has(d.id) ? this.selectedBranches().map((n) => n.id) : [d.id];
		if (!d.movers.includes(d.id)) d.movers.unshift(d.id);
		for (const id of d.movers) {
			const n = this.nodes.get(id);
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
		const w = this.toWorld(d.start);
		d.offset = { x: w.x - p.x, y: w.y - (p.y - p.h / 2) };
		this.viewportEl.addClass('is-dragging');
		return true;
	}

	private updateDrag(d: DragState, pt: Point) {
		if (d.kind === 'floating') {
			const f = this.floatings.get(d.id);
			if (!f || !d.origPos) return;
			const w0 = this.toWorld(d.start);
			const w1 = this.toWorld(pt);
			f.x = Math.round(d.origPos.x + (w1.x - w0.x));
			f.y = Math.round(d.origPos.y + (w1.y - w0.y));
			const p = this.layout.get(f.id);
			const nv = this.views.get(f.id);
			if (p && nv) {
				p.x = f.x - p.w / 2;
				p.y = f.y;
				nv.el.style.transform = this.nodeTransform(p.x, p.y, p.h, 1);
			}
			this.renderLinks();
			if (this.plugin.settings.avoidFloatingOverlap) {
				this.scheduleLiveDragGapUpdate();
			}
			return;
		}
		if (d.kind === 'root') {
			const root = this.nodes.get(d.id);
			if (!root || !d.origPos) return;
			const w0 = this.toWorld(d.start);
			const w1 = this.toWorld(pt);
			root.pos = {
				x: Math.round(d.origPos.x + (w1.x - w0.x)),
				y: Math.round(d.origPos.y + (w1.y - w0.y)),
			};
			void this.render(false);
			return;
		}
		const w = this.toWorld(pt);
		d.ghost!.style.transform = `translate(${r1(w.x - d.offset!.x)}px, ${r1(w.y - d.offset!.y)}px) scale(1.04)`;
		const t = this.findDropTarget(w, d.subtree!);
		if (t?.id === d.target?.id && t?.mode === d.target?.mode) return;
		this.clearDropIndicator(d);
		d.target = t;
		if (t) this.views.get(t.id)?.el.addClass(`mm-drop-${t.mode}`);
	}

	private clearDropIndicator(d: DragState) {
		if (d.target) this.views.get(d.target.id)?.el.removeClass('mm-drop-inside', 'mm-drop-before', 'mm-drop-after');
	}

	private findDropTarget(w: Point, exclude: Set<string>): DropTarget | null {
		let best: DropTarget | null = null;
		let bestDist = Infinity;
		for (const [id, p] of this.layout) {
			if (exclude.has(id) || this.floatings.has(id)) continue;
			const top = p.y - p.h / 2;
			const bottom = p.y + p.h / 2;
			if (w.x >= p.x - 6 && w.x <= p.x + p.w + 6 && w.y >= top - 6 && w.y <= bottom + 6) {
				if (p.depth === 0) return { id, mode: 'inside' };
				const r = (w.y - top) / p.h;
				return { id, mode: r < 0.3 ? 'before' : r > 0.7 ? 'after' : 'inside' };
			}
			// Hovering in the empty space just past a topic's outer edge → become its child.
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

	private scheduleLiveDragGapUpdate() {
		if (this.liveDragLayoutFrame) return;
		this.liveDragLayoutFrame = requestAnimationFrame(() => {
			this.liveDragLayoutFrame = 0;
			if (!this.drag?.active || this.drag.kind !== 'floating' || !this.doc) return;
			if (!this.plugin.settings.avoidFloatingOverlap) return;

			const visible = this.collectVisible(this.doc.roots);
			const sizes = new Map<string, Size>();
			for (const v of visible) {
				const nv = this.views.get(v.node.id);
				if (!nv) continue;
				const prev = this.layout.get(v.node.id);
				sizes.set(v.node.id, prev ? { w: prev.w, h: prev.h } : { w: nv.el.offsetWidth, h: nv.el.offsetHeight });
			}

			const obstacles: Obstacle[] = [];
			for (const f of this.doc.floating) {
				const nv = this.views.get(f.id);
				if (!nv) continue;
				const prev = this.layout.get(f.id);
				const w = prev ? prev.w : nv.el.offsetWidth;
				const h = prev ? prev.h : nv.el.offsetHeight;
				obstacles.push({ id: f.id, x: f.x - w / 2, y: f.y, w, h });
			}
			if (obstacles.length === 0) return;

			const baseLayout = layoutForest(this.doc.roots, (id) => sizes.get(id) ?? { w: 0, h: 0 }, this.layoutOptions());
			const expanded = expandGapsForObstacles(this.doc.roots, baseLayout, obstacles, {
				mode: this.layoutMode(),
				kids: (n) => ((n as MindNode).collapsed ? [] : n.children),
				prevActiveIds: this.activeObstacleIds,
			});

			if (expanded.signature === this.lastObstacleSig) return;

			this.activeObstacleIds = expanded.activeIds;
			this.lastObstacleSig = expanded.signature;

			const nextLayout = expanded.layout;
			for (const obs of obstacles) {
				nextLayout.set(obs.id, { x: obs.x, y: obs.y, w: obs.w, h: obs.h, depth: 0, side: 1, branch: -1 });
			}
			this.layout = nextLayout;

			for (const v of visible) {
				const id = v.node.id;
				const p = nextLayout.get(id);
				const nv = this.views.get(id);
				if (!p || !nv) continue;
				nv.el.style.transform = this.nodeTransform(p.x, p.y, p.h, 1);
				if (v.depth === 0) continue;
				const path = this.edges.get(id);
				const parentPlaced = nextLayout.get(p.edgeFrom ?? this.parents.get(id)!.id);
				if (path && parentPlaced) {
					this.setPath(path, this.edgePath(parentPlaced, p));
				}
			}
			this.renderLinks();
		});
	}

	private finishDrag(d: DragState) {
		if (d.kind === 'floating') {
			cancelAnimationFrame(this.liveDragLayoutFrame);
			this.liveDragLayoutFrame = 0;
			this.views.get(d.id)?.el.removeClass('is-dragging-floating');
			this.draggedFloatingId = null;
			this.viewportEl.removeClass('is-dragging');
			this.contentEl.removeClass('mm-no-anim');
			if (d.snapshot) {
				this.pushUndo(d.snapshot);
				this.requestSave();
			}
			void this.render(true);
			return;
		}
		if (d.kind === 'root') {
			this.viewportEl.removeClass('is-dragging');
			this.contentEl.removeClass('mm-no-anim');
			if (d.snapshot) {
				this.pushUndo(d.snapshot);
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
		// Let the real topic fly from where it was dropped to its new place.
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

	// ─── Cross-links (curved dashed arrows with bend handle) ──────────────────

	private selectLink(linkId: string | null) {
		if (this.selectedLinkId === linkId) return;
		if (linkId) this.setSelection([], null);
		this.selectedLinkId = linkId;
		this.renderLinks();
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
		const start = this.boxEdgePoint(p, this.connecting.cursorWorld);
		const end = this.connecting.cursorWorld;
		const { cx, cy } = this.defaultCurveControl(start, end);
		this.connecting.previewPath.setAttribute(
			'd',
			`M ${r1(start.x)} ${r1(start.y)} Q ${r1(cx)} ${r1(cy)} ${r1(end.x)} ${r1(end.y)}`,
		);
	}

	async createCrossLink(fromId: string, toId: string, label?: string) {
		if (!this.doc || fromId === toId) return;
		const fromStable = this.ensureStableId(fromId);
		const toStable = this.ensureStableId(toId);
		if (!fromStable || !toStable) return;
		const existing = this.doc.links.find((l) => l.from === fromStable && l.to === toStable);
		if (existing) {
			this.selectLink(existing.id);
			return;
		}
		let newId = '';
		await this.mutate(() => {
			const link: MindLink = { id: uid(), from: fromStable, to: toStable, ...(label ? { label } : {}) };
			newId = link.id;
			this.doc!.links.push(link);
		});
		if (newId) this.selectLink(newId);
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

	private boxEdgePoint(box: Placed, toward: Point): Point {
		const cx = box.x + box.w / 2;
		const cy = box.y;
		const dx = toward.x - cx;
		const dy = toward.y - cy;
		if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return { x: cx, y: cy };
		const hw = box.w / 2 + 4;
		const hh = box.h / 2 + 4;
		const tx = Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : Infinity;
		const ty = Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : Infinity;
		const t = Math.min(tx, ty);
		return { x: cx + dx * t, y: cy + dy * t };
	}

	private defaultCurveControl(start: Point, end: Point): { cx: number; cy: number; mid: Point } {
		const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
		const dx = end.x - start.x;
		const dy = end.y - start.y;
		const dist = Math.hypot(dx, dy) || 1;
		const curve = clamp(dist * 0.22, 32, 110);
		// Perpendicular unit vector pointing upward/outward cleanly.
		let nx = -dy / dist;
		let ny = dx / dist;
		if (ny > 0) {
			nx = -nx;
			ny = -ny;
		}
		return { cx: mid.x + nx * curve, cy: mid.y + ny * curve, mid };
	}

	private computeLinkGeometry(
		link: MindLink,
	): { start: Point; end: Point; ctrl: Point; mid: Point; onCurveMid: Point; d: string } | null {
		const fromRuntime = this.runtimeIdForStable(link.from);
		const toRuntime = this.runtimeIdForStable(link.to);
		if (!fromRuntime || !toRuntime) return null;
		const fromBox = this.layout.get(fromRuntime);
		const toBox = this.layout.get(toRuntime);
		if (!fromBox || !toBox) return null;

		const fromCenter = { x: fromBox.x + fromBox.w / 2, y: fromBox.y };
		const toCenter = { x: toBox.x + toBox.w / 2, y: toBox.y };
		const approxStart = this.boxEdgePoint(fromBox, toCenter);
		const approxEnd = this.boxEdgePoint(toBox, fromCenter);
		const def = this.defaultCurveControl(approxStart, approxEnd);
		const ctrl = link.bend ? { x: def.mid.x + link.bend.dx, y: def.mid.y + link.bend.dy } : { x: def.cx, y: def.cy };

		// Re-anchor edges toward the control point so arrows leave and arrive cleanly along the curve.
		const start = this.boxEdgePoint(fromBox, ctrl);
		const end = this.boxEdgePoint(toBox, ctrl);
		const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
		const finalCtrl = link.bend ? { x: mid.x + link.bend.dx, y: mid.y + link.bend.dy } : ctrl;
		// Midpoint on the quadratic Bézier curve (t = 0.5): 0.25*start + 0.5*ctrl + 0.25*end
		const onCurveMid = {
			x: 0.25 * start.x + 0.5 * finalCtrl.x + 0.25 * end.x,
			y: 0.25 * start.y + 0.5 * finalCtrl.y + 0.25 * end.y,
		};
		const d = `M ${r1(start.x)} ${r1(start.y)} Q ${r1(finalCtrl.x)} ${r1(finalCtrl.y)} ${r1(end.x)} ${r1(end.y)}`;
		return { start, end, ctrl: finalCtrl, mid, onCurveMid, d };
	}

	private renderLinks() {
		if (!this.doc) {
			this.clearLinksSvg();
			this.linkLabelsEl.empty();
			this.linkViews.clear();
			return;
		}

		const seen = new Set<string>();
		for (const link of this.doc.links) {
			const geom = this.computeLinkGeometry(link);
			if (!geom) continue;
			seen.add(link.id);

			const isSelected = this.selectedLinkId === link.id;
			const isDragLink =
				(!!this.draggedFloatingId &&
					(this.runtimeIdForStable(link.from) === this.draggedFloatingId ||
						this.runtimeIdForStable(link.to) === this.draggedFloatingId)) ||
				this.bendDrag?.linkId === link.id;

			let lv = this.linkViews.get(link.id);
			if (!lv || !lv.group.isConnected) {
				if (lv) {
					lv.group.remove();
					lv.labelEl?.remove();
				}
				const group = this.linksEl.createSvg('g', { cls: 'mm-link-group' });
				group.dataset.linkId = link.id;

				const hit = group.createSvg('path', { cls: 'mm-link-hit' });
				hit.dataset.linkId = link.id;

				const path = group.createSvg('path', { cls: 'mm-link-path' });

				lv = { group, hit, path };
				this.linkViews.set(link.id, lv);
			}

			lv.group.classList.toggle('is-selected', isSelected);
			lv.group.classList.toggle('is-drag-link', isDragLink);

			lv.hit.setAttribute('d', geom.d);
			this.setPath(lv.path, geom.d);
			lv.path.setAttribute('marker-end', isSelected ? 'url(#mm-link-arrow-selected)' : 'url(#mm-link-arrow)');

			if (isSelected) {
				if (!lv.handle || !lv.handle.isConnected) {
					lv.handle = lv.group.createSvg('circle', { cls: 'mm-link-handle' });
					lv.handle.dataset.linkId = link.id;
					lv.handle.setAttribute('r', '6');
				}
				lv.handle.setAttribute('cx', String(r1(geom.onCurveMid.x)));
				lv.handle.setAttribute('cy', String(r1(geom.onCurveMid.y)));
			} else if (lv.handle) {
				lv.handle.remove();
				lv.handle = undefined;
			}

			if (link.label) {
				if (!lv.labelEl || !lv.labelEl.isConnected) {
					lv.labelEl = this.linkLabelsEl.createDiv({ cls: 'mm-link-label' });
					lv.labelEl.dataset.linkId = link.id;
				}
				if (lv.labelEl.textContent !== link.label) lv.labelEl.setText(link.label);
				lv.labelEl.toggleClass('is-selected', isSelected);
				lv.labelEl.toggleClass('is-drag-link', isDragLink);
				lv.labelEl.style.transform = `translate(${r1(geom.onCurveMid.x)}px, ${r1(geom.onCurveMid.y - (isSelected ? 18 : 0))}px) translate(-50%, -50%)`;
			} else if (lv.labelEl) {
				lv.labelEl.remove();
				lv.labelEl = undefined;
			}
		}

		for (const [id, lv] of Array.from(this.linkViews)) {
			if (seen.has(id)) continue;
			lv.group.remove();
			lv.labelEl?.remove();
			this.linkViews.delete(id);
		}

		// Keep connecting preview path on top if active.
		if (this.connecting) {
			this.linksEl.appendChild(this.connecting.previewPath);
			this.updateConnectingPreview();
		}
	}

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
		if (todoCb && !this.editing) {
			e.preventDefault();
			e.stopPropagation();
			const id = (todoCb.closest('.mm-node') as HTMLElement | null)?.dataset.id;
			const idx = Number(todoCb.dataset.todoIndex);
			if (id && Number.isInteger(idx)) void this.toggleTodo(id, idx);
			return;
		}
		const a = t.closest('a');
		if (!a || this.editing) return;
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
		const cur = this.getNodeText(id);
		if (cur == null) return;
		const next = toggleTodoLine(cur, lineIndex);
		if (next === cur) return;
		await this.mutate(() => {
			this.setNodeText(id, next);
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
		if (this.editing && target.closest('.is-editing')) return;
		e.preventDefault();
		this.clearMarquee();
		const worldPt = this.toWorld(this.toViewport(e));
		const menu = new Menu();

		// Context menu on a cross-link.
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
		const node = id ? this.nodes.get(id) : undefined;
		const floating = id ? this.floatings.get(id) : undefined;

		const addSizeMenuItems = (targetId: string) => {
			const nv = this.views.get(targetId);
			if (!nv || !this.hasMediaContent(targetId, nv)) return;
			const cur = this.getNodeSize(targetId);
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

		if (id && floating) {
			this.select(id, false);
			menu.addItem((i) => i.setTitle('Edit').setIcon('pencil').onClick(() => this.startEdit(id, 'select')));
			menu.addItem((i) => i.setTitle('Embed file').setIcon('paperclip').onClick(() => this.openEmbedPicker()));
			menu.addItem((i) => i.setTitle('Connect to…').setIcon('git-pull-request-arrow').onClick(() => this.startConnecting(id)));
			const ytUrl = this.getYouTubeUrl(id);
			if (ytUrl) {
				menu.addItem((i) =>
					i
						.setTitle('Open YouTube video')
						.setIcon('play')
						.onClick(() => window.open(ytUrl, '_blank', 'noopener,noreferrer')),
				);
			} else if (this.plugin.settings.linkPreviews) {
				const linkUrl = findPreviewUrlInText(this.getNodeText(id) ?? '');
				if (linkUrl) {
					menu.addItem((i) =>
						i
							.setTitle('Open link')
							.setIcon('external-link')
							.onClick(() => window.open(linkUrl, '_blank', 'noopener,noreferrer')),
					);
				}
			}
			addSizeMenuItems(id);
			menu.addSeparator();
			menu.addItem((i) => i.setTitle('Copy as Markdown').setIcon('copy').onClick(() => this.copy(id)));
			menu.addItem((i) => i.setTitle('Cut').setIcon('scissors').onClick(() => this.cut(id)));
			menu.addItem((i) => i.setTitle('Paste').setIcon('clipboard-paste').onClick(() => this.paste()));
			menu.addSeparator();
			menu.addItem((i) =>
				i.setTitle('Delete floating card').setIcon('trash-2').setWarning(true).onClick(() => this.deleteNode(id)),
			);
		} else if (id && node) {
			this.select(id, false);
			const isRoot = this.isRootNode(node);
			const canDelete = !isRoot || (this.doc?.roots.length ?? 0) > 1;
			menu.addItem((i) => i.setTitle('Add child').setIcon('corner-down-right').onClick(() => this.addTopic(id)));
			if (!isRoot) {
				menu.addItem((i) => i.setTitle('Add sibling').setIcon('plus').onClick(() => this.addSibling(id)));
			}
			menu.addItem((i) => i.setTitle('Edit').setIcon('pencil').onClick(() => this.startEdit(id, 'select')));
			menu.addItem((i) => i.setTitle('Embed file').setIcon('paperclip').onClick(() => this.openEmbedPicker()));
			menu.addItem((i) => i.setTitle('Connect to…').setIcon('git-pull-request-arrow').onClick(() => this.startConnecting(id)));
			const ytUrl = this.getYouTubeUrl(id);
			if (ytUrl) {
				menu.addItem((i) =>
					i
						.setTitle('Open YouTube video')
						.setIcon('play')
						.onClick(() => window.open(ytUrl, '_blank', 'noopener,noreferrer')),
				);
			} else if (this.plugin.settings.linkPreviews) {
				const linkUrl = findPreviewUrlInText(this.getNodeText(id) ?? '');
				if (linkUrl) {
					menu.addItem((i) =>
						i
							.setTitle('Open link')
							.setIcon('external-link')
							.onClick(() => window.open(linkUrl, '_blank', 'noopener,noreferrer')),
					);
				}
			}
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
			menu.addItem((i) => i.setTitle('Copy as Markdown').setIcon('copy').onClick(() => this.copy(id)));
			if (!isRoot) menu.addItem((i) => i.setTitle('Cut').setIcon('scissors').onClick(() => this.cut(id)));
			menu.addItem((i) => i.setTitle('Paste as children').setIcon('clipboard-paste').onClick(() => this.paste()));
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
			menu.addItem((i) =>
				i.setTitle('New central topic').setIcon('plus-circle').onClick(() => this.addCentralTopic()),
			);
			menu.addItem((i) =>
				i.setTitle('Add floating note').setIcon('sticky-note').onClick(() => this.addFloatingNote(worldPt)),
			);
			menu.addItem((i) =>
				i.setTitle('Add floating image / embed').setIcon('image').onClick(() => this.addFloatingEmbed(worldPt)),
			);
			if (this.doc?.roots.some((r) => !!r.pos)) {
				menu.addItem((i) =>
					i.setTitle('Auto-arrange trees').setIcon('layout-grid').onClick(() => this.resetTreePositions()),
				);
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

	// Public helpers for commands and external integrations (e.g. Pi agent context).
	get selected(): string | null {
		return this.selectedId;
	}

	/**
	 * Structured summary of the currently selected mindmap node(s), floating card(s),
	 * or cross-link, suitable for AI/editor selection context (e.g. obsidian-pi).
	 */
	getSelection(): string {
		if (!this.doc) return '';
		const lines: string[] = [];

		if (this.selectedLinkId) {
			const link = this.doc.links.find((l) => l.id === this.selectedLinkId);
			if (link) {
				const fromId = this.runtimeIdForStable(link.from);
				const toId = this.runtimeIdForStable(link.to);
				const fromText = fromId ? this.getNodeText(fromId) ?? link.from : link.from;
				const toText = toId ? this.getNodeText(toId) ?? link.to : link.to;
				lines.push('Selected mindmap cross-link:');
				lines.push(`- From: ${fromText}`);
				lines.push(`- To: ${toText}`);
				if (link.label) lines.push(`- Label: ${link.label}`);
				return lines.join('\n');
			}
		}

		const ids = this.selection.size ? Array.from(this.selection) : this.selectedId ? [this.selectedId] : [];
		if (!ids.length) return '';

		const pathOf = (id: string): string[] => {
			const chain: string[] = [];
			let cur = this.nodes.get(id);
			while (cur) {
				chain.unshift(cur.text || '(empty)');
				cur = this.parents.get(cur.id) ?? undefined;
			}
			return chain;
		};

		lines.push(ids.length === 1 ? 'Selected mindmap node:' : `Selected mindmap nodes (${ids.length}):`);
		for (const id of ids) {
			const node = this.nodes.get(id);
			if (node) {
				const trail = pathOf(id);
				const isRoot = this.isRootNode(node);
				const prefix = isRoot ? '[Central topic]' : '[Topic]';
				lines.push(`- ${prefix} ${node.text || '(empty)'}`);
				if (trail.length > 1) lines.push(`  - Path: ${trail.join(' > ')}`);
				if (node.children.length > 0) {
					const kids = node.children.map((c) => c.text || '(empty)');
					lines.push(`  - Direct children (${kids.length}): ${kids.join(' | ')}`);
				}
				continue;
			}
			const floating = this.floatings.get(id);
			if (floating) {
				lines.push(`- [Floating card] ${floating.text || '(empty)'}`);
			}
		}
		return lines.join('\n');
	}
}
