import { type App, Component, MarkdownRenderer, parseLinktext, setIcon } from 'obsidian';
import {
	fetchLinkPreview,
	findPreviewUrlInText,
	getCachedLinkPreview,
	type LinkPreviewData,
} from '../linkPreview';
import type { CardSize } from '../model';
import { hasTodoLines, parseTodoLines } from '../todos';
import { findYouTubeInText } from '../youtube';
import type { NodeView } from './types';

export interface NodeRendererHost {
	app: App;
	getSourcePath(): string;
	linkPreviewsEnabled(): boolean;
	isEditing(id: string): boolean;
	getNodeText(id: string): string | undefined;
	getNodeSize(id: string): CardSize;
	getLayoutSize(id: string): { w: number; h: number } | undefined;
	addChildComponent(component: Component): void;
	removeChildComponent(component: Component): void;
	scheduleRelayout(): void;
}

/**
 * Renders Markdown, todo lists, sandboxed HTML embeds, YouTube cards, and Open Graph link previews
 * inside a topic or floating card's `NodeView`.
 */
export class NodeRenderer {
	constructor(private host: NodeRendererHost) {}

	hasMediaContent(id: string, nv: NodeView): boolean {
		if (
			nv.content.querySelector(
				'img, .markdown-embed, .internal-embed, .pdf-embed, .mm-html-embed, .mm-yt-card, .mm-og-card, iframe',
			)
		) {
			return true;
		}
		const text = this.host.getNodeText(id) ?? '';
		const hasYt = !!findYouTubeInText(text);
		return (
			/!\[\[|!\[[^\]]*\]\(/.test(text) ||
			hasYt ||
			(this.host.linkPreviewsEnabled() && !hasYt && !!findPreviewUrlInText(text))
		);
	}

	applySizeState(id: string, nv: NodeView, size: CardSize | undefined) {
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

	async renderContent(nv: NodeView, text: string): Promise<void> {
		const seq = ++nv.renderSeq;
		nv.pendingText = text;
		const component = new Component();
		const tmp = createDiv();
		const sourcePath = this.host.getSourcePath();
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
							attr: { d: 'M2.2 6.2 L4.9 8.8 L9.8 3.4' },
						});
					}
					const textEl = itemEl.createSpan({ cls: 'mm-todo-text' });
					if (line.body.trim()) {
						const lineTmp = createDiv();
						await MarkdownRenderer.render(this.host.app, line.body, lineTmp, sourcePath, component);
						const firstLine = lineTmp.firstElementChild;
						const lineSource = lineTmp.childElementCount === 1 && firstLine?.tagName === 'P' ? firstLine : lineTmp;
						while (lineSource.firstChild) textEl.appendChild(lineSource.firstChild);
					}
				} else {
					const plainEl = listEl.createDiv({ cls: 'mm-todo-plain' });
					if (line.text.trim()) {
						const lineTmp = createDiv();
						await MarkdownRenderer.render(this.host.app, line.text, lineTmp, sourcePath, component);
						const firstLine = lineTmp.firstElementChild;
						const lineSource = lineTmp.childElementCount === 1 && firstLine?.tagName === 'P' ? firstLine : lineTmp;
						while (lineSource.firstChild) plainEl.appendChild(lineSource.firstChild);
					}
				}
			}
		} else if (text.trim()) {
			await MarkdownRenderer.render(this.host.app, text, tmp, sourcePath, component);
		}

		const nodeId = nv.el.dataset.id ?? '';
		if (seq !== nv.renderSeq || this.host.isEditing(nodeId)) {
			component.unload();
			return;
		}
		nv.pendingText = null;
		if (nv.component) this.host.removeChildComponent(nv.component);
		this.host.addChildComponent(component);
		nv.component = component;

		nv.content.empty();
		const first = tmp.firstElementChild;
		const source = !isTodo && tmp.childElementCount === 1 && first?.tagName === 'P' ? first : tmp;
		while (source.firstChild) nv.content.appendChild(source.firstChild);

		this.renderHtmlEmbedPreviews(nv, text, seq);
		this.renderYouTubePreview(nv, text);
		this.renderLinkPreview(nv, nodeId, text, seq);
		nv.content.toggleClass('is-empty', !text.trim());
		nv.renderedText = text;
		if (nodeId) this.applySizeState(nodeId, nv, this.host.getNodeSize(nodeId));

		const placed = this.host.getLayoutSize(nodeId);
		if (placed && (placed.w !== nv.el.offsetWidth || placed.h !== nv.el.offsetHeight)) {
			this.host.scheduleRelayout();
		}
	}

	findHtmlEmbedLink(text: string): string | null {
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
		const sourcePath = this.host.getSourcePath();
		const { path } = parseLinktext(link);
		const file = this.host.app.metadataCache?.getFirstLinkpathDest?.(path, sourcePath);
		if (!file || typeof file.path !== 'string' || !/\.html?$/i.test(file.path)) return;

		const card = createDiv({ cls: 'mm-html-embed' });
		card.dataset.href = link;
		const titleBar = card.createDiv({ cls: 'mm-html-embed-title' });
		titleBar.createSpan({ cls: 'mm-html-embed-badge', text: 'HTML' });
		titleBar.createSpan({ cls: 'mm-html-embed-name', text: file.basename });
		const frameWrap = card.createDiv({ cls: 'mm-html-embed-frame-wrap' });
		// Strictly isolate embedded HTML on an opaque origin (never combine allow-scripts + allow-same-origin).
		const iframe = frameWrap.createEl('iframe', {
			cls: 'mm-html-embed-frame',
			attr: {
				sandbox: 'allow-scripts',
				loading: 'lazy',
				tabindex: '-1',
			},
		});

		const placeholder = nv.content.querySelector('.internal-embed') as HTMLElement | null;
		if (placeholder) {
			placeholder.empty();
			placeholder.addClass('mm-html-embed-host');
			placeholder.appendChild(card);
		} else {
			nv.content.prepend(card);
		}

		void this.host.app.vault
			.cachedRead(file)
			.then((html) => {
				if (seq !== nv.renderSeq || !iframe.isConnected) return;
				iframe.srcdoc = html;
				this.host.scheduleRelayout();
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
		img.addEventListener('load', () => this.host.scheduleRelayout());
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
		if (!this.host.linkPreviewsEnabled()) return;
		if (findYouTubeInText(text) || nv.content.querySelector('.mm-yt-card, .mm-html-embed')) return;
		const url = findPreviewUrlInText(text);
		if (!url) return;

		const cached = getCachedLinkPreview(url);
		if (cached) {
			this.mountLinkPreviewCard(nv, id, cached);
			return;
		}
		void fetchLinkPreview(url).then((data) => {
			if (nv.renderSeq !== seq || !nv.el.isConnected || this.host.isEditing(id)) return;
			this.mountLinkPreviewCard(nv, id, data);
			this.host.scheduleRelayout();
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
			thumbImg.addEventListener('load', () => this.host.scheduleRelayout());
			thumbImg.addEventListener('error', () => {
				thumbWrap.remove();
				this.host.scheduleRelayout();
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
		if (id) this.applySizeState(id, nv, this.host.getNodeSize(id));
	}
}
