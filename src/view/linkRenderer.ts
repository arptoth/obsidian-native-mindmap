import type { Placed } from '../layout';
import type { MindDoc } from '../model';
import { computeLinkGeometry } from './linkGeometry';
import { setSvgPath } from './layoutAnimator';
import type { LinkView } from './types';

export interface LinkRendererHost {
	linksEl: SVGSVGElement;
	linkLabelsEl: HTMLDivElement;
	getDoc(): MindDoc | null;
	getLayout(): Map<string, Placed>;
	runtimeIdForStable(stableId: string): string | null;
	getSelectedLinkId(): string | null;
	getDraggedFloatingId(): string | null;
	getBendDragLinkId(): string | null;
	getConnectingPreviewPath(): SVGPathElement | null;
	updateConnectingPreview(): void;
}

/**
 * Manages SVG cross-link paths, hit targets, bend handles, and HTML labels.
 */
export class LinkRenderer {
	linkViews = new Map<string, LinkView>();

	constructor(private host: LinkRendererHost) {}

	ensureMarkers() {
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
		this.host.linksEl.appendChild(defs);
	}

	clearSvg() {
		for (const child of Array.from(this.host.linksEl.children)) {
			if (child.tagName.toLowerCase() !== 'defs') child.remove();
		}
	}

	reset() {
		this.linkViews.clear();
		this.clearSvg();
		this.host.linkLabelsEl.empty();
	}

	render() {
		const doc = this.host.getDoc();
		if (!doc) {
			this.reset();
			return;
		}

		const layout = this.host.getLayout();
		const selectedLinkId = this.host.getSelectedLinkId();
		const draggedFloatingId = this.host.getDraggedFloatingId();
		const bendDragLinkId = this.host.getBendDragLinkId();
		const runtimeOf = (stableId: string) => this.host.runtimeIdForStable(stableId);

		const seen = new Set<string>();
		for (const link of doc.links) {
			const geom = computeLinkGeometry(link, runtimeOf, layout);
			if (!geom) continue;
			seen.add(link.id);

			const isSelected = selectedLinkId === link.id;
			const isDragLink =
				(!!draggedFloatingId &&
					(runtimeOf(link.from) === draggedFloatingId || runtimeOf(link.to) === draggedFloatingId)) ||
				bendDragLinkId === link.id;

			let lv = this.linkViews.get(link.id);
			if (!lv || !lv.group.isConnected) {
				if (lv) {
					lv.group.remove();
					lv.labelEl?.remove();
				}
				const group = this.host.linksEl.createSvg('g', { cls: 'mm-link-group' });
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
			setSvgPath(lv.path, geom.d);
			lv.path.setAttribute('marker-end', isSelected ? 'url(#mm-link-arrow-selected)' : 'url(#mm-link-arrow)');

			if (isSelected) {
				if (!lv.handle || !lv.handle.isConnected) {
					lv.handle = lv.group.createSvg('circle', { cls: 'mm-link-handle' });
					lv.handle.dataset.linkId = link.id;
					lv.handle.setAttribute('r', '6');
				}
				lv.handle.setAttribute('cx', String(Math.round(geom.onCurveMid.x * 10) / 10));
				lv.handle.setAttribute('cy', String(Math.round(geom.onCurveMid.y * 10) / 10));
			} else if (lv.handle) {
				lv.handle.remove();
				lv.handle = undefined;
			}

			if (link.label) {
				if (!lv.labelEl || !lv.labelEl.isConnected) {
					lv.labelEl = this.host.linkLabelsEl.createDiv({ cls: 'mm-link-label' });
					lv.labelEl.dataset.linkId = link.id;
				}
				if (lv.labelEl.textContent !== link.label) lv.labelEl.setText(link.label);
				lv.labelEl.toggleClass('is-selected', isSelected);
				lv.labelEl.toggleClass('is-drag-link', isDragLink);
				const mx = Math.round(geom.onCurveMid.x * 10) / 10;
				const my = Math.round((geom.onCurveMid.y - (isSelected ? 18 : 0)) * 10) / 10;
				lv.labelEl.style.transform = `translate(${mx}px, ${my}px) translate(-50%, -50%)`;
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

		const previewPath = this.host.getConnectingPreviewPath();
		if (previewPath) {
			this.host.linksEl.appendChild(previewPath);
			this.host.updateConnectingPreview();
		}
	}
}
