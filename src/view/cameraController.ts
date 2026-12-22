import type { Placed } from '../layout';
import { type Camera, MAX_ZOOM, MIN_ZOOM, type Point, clamp } from './types';

export interface CameraHost {
	viewportEl: HTMLElement;
	worldEl: HTMLElement;
	getZoomLabel(): HTMLElement | null | undefined;
	showGrid(): boolean;
	animationsOn(): boolean;
	getLayout(): Map<string, Placed>;
}

/**
 * Manages viewport camera state (pan, zoom, fit, ensureVisible, coordinate transforms)
 * and cancels any active animation frame on dispose.
 */
export class CameraController {
	cam: Camera = { x: 0, y: 0, k: 1 };
	private camFrame = 0;

	constructor(private host: CameraHost) {}

	cancelAnimation() {
		if (this.camFrame) {
			cancelAnimationFrame(this.camFrame);
			this.camFrame = 0;
		}
	}

	setCamera(next: Camera) {
		this.cancelAnimation();
		this.cam = next;
		this.apply();
	}

	apply() {
		const { x, y, k } = this.cam;
		this.host.worldEl.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
		if (this.host.showGrid()) {
			const size = 24 * k;
			this.host.viewportEl.style.backgroundSize = `${size}px ${size}px`;
			this.host.viewportEl.style.backgroundPosition = `${x}px ${y}px`;
		}
		this.host.getZoomLabel()?.setText?.(`${Math.round(k * 100)}%`);
	}

	animateTo(target: Camera, duration = 320) {
		this.cancelAnimation();
		if (!this.host.animationsOn() || duration <= 0) {
			this.cam = { ...target };
			this.apply();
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
			this.apply();
			if (t < 1) {
				this.camFrame = window.requestAnimationFrame(step);
			} else {
				this.camFrame = 0;
			}
		};
		this.camFrame = window.requestAnimationFrame(step);
	}

	toViewport(e: { clientX: number; clientY: number }): Point {
		const rect = this.host.viewportEl.getBoundingClientRect();
		return { x: e.clientX - rect.left, y: e.clientY - rect.top };
	}

	toWorld(p: Point): Point {
		return { x: (p.x - this.cam.x) / this.cam.k, y: (p.y - this.cam.y) / this.cam.k };
	}

	zoomAt(sx: number, sy: number, k: number, animate: boolean, from: Camera = this.cam) {
		k = clamp(k, MIN_ZOOM, MAX_ZOOM);
		const wx = (sx - from.x) / from.k;
		const wy = (sy - from.y) / from.k;
		const target = { k, x: sx - wx * k, y: sy - wy * k };
		if (animate) this.animateTo(target, 200);
		else this.setCamera(target);
	}

	zoomBy(factor: number) {
		this.zoomAt(this.host.viewportEl.clientWidth / 2, this.host.viewportEl.clientHeight / 2, this.cam.k * factor, true);
	}

	bounds(): { x: number; y: number; w: number; h: number } | null {
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const p of this.host.getLayout().values()) {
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
		const vw = this.host.viewportEl.clientWidth;
		const vh = this.host.viewportEl.clientHeight;
		const pad = 64;
		const k = clamp(Math.min((vw - pad * 2) / b.w, (vh - pad * 2) / b.h), MIN_ZOOM, 1);
		const target = { k, x: vw / 2 - (b.x + b.w / 2) * k, y: vh / 2 - (b.y + b.h / 2) * k };
		if (animate) this.animateTo(target, 380);
		else this.setCamera(target);
	}

	zoomToNode(id: string | null) {
		const p = id ? this.host.getLayout().get(id) : undefined;
		if (!p) return;
		const k = Math.max(this.cam.k, 1);
		this.animateTo({
			k,
			x: this.host.viewportEl.clientWidth / 2 - (p.x + p.w / 2) * k,
			y: this.host.viewportEl.clientHeight / 2 - p.y * k,
		});
	}

	ensureVisible(id: string, margin = 56) {
		const p = this.host.getLayout().get(id);
		if (!p) return;
		const { x, y, k } = this.cam;
		const vw = this.host.viewportEl.clientWidth;
		const vh = this.host.viewportEl.clientHeight;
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
		if (dx || dy) this.animateTo({ x: x + dx, y: y + dy, k }, 260);
	}
}
