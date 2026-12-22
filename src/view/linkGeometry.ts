import type { Placed, Side } from '../layout';
import type { MindLink } from '../model';
import { type Point, clamp, r1 } from './types';

export function nodeTransform(x: number, yCenter: number, h: number, scale: number): string {
	return `translate(${r1(x)}px, ${Math.round(yCenter - h / 2)}px) scale(${scale})`;
}

/** Point on a topic's box where an edge attaches on `side`. */
export function edgeAnchor(p: Placed, side: Side, outgoing: boolean, boxed = false): Point {
	const useUnderline = p.depth >= 2 && !boxed;
	const inset = p.depth === 0 ? (outgoing ? 12 : 0) : p.depth === 1 ? 3 : 0;
	const underlineY = Math.round(p.y - p.h / 2) + p.h - 1;
	switch (side) {
		case 'left':
			return { x: p.x + inset, y: useUnderline ? underlineY : p.y };
		case 'right':
			return { x: p.x + p.w - inset, y: useUnderline ? underlineY : p.y };
		case 'top':
			return { x: p.x + p.w / 2, y: p.y - p.h / 2 + inset };
		case 'bottom':
			return { x: p.x + p.w / 2, y: p.y + p.h / 2 - inset };
	}
}

export function edgePath(parent: Placed, child: Placed, parentBoxed = false, childBoxed = false): string {
	const fromSide = child.fromSide ?? 'right';
	const toSide = child.toSide ?? 'left';
	const a = edgeAnchor(parent, fromSide, true, parentBoxed);
	const b = edgeAnchor(child, toSide, false, childBoxed);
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
	if (child.depth >= 2 && !childBoxed && (toSide === 'left' || toSide === 'right')) {
		const endX = toSide === 'left' ? child.x + child.w : child.x;
		d += ` L ${r1(endX)} ${r1(b.y)}`;
	} else {
		d += ` L ${r1(b.x)} ${r1(b.y)}`;
	}
	return d;
}

export function dotPath(a: Point): string {
	const x = r1(a.x);
	const y = r1(a.y);
	return `M ${x} ${y} C ${x} ${y} ${x} ${y} ${x} ${y} L ${x} ${y}`;
}

export function boxEdgePoint(box: Placed, toward: Point): Point {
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

export function defaultCurveControl(start: Point, end: Point): { cx: number; cy: number; mid: Point } {
	const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
	const dx = end.x - start.x;
	const dy = end.y - start.y;
	const dist = Math.hypot(dx, dy) || 1;
	const curve = clamp(dist * 0.22, 32, 110);
	let nx = -dy / dist;
	let ny = dx / dist;
	if (ny > 0) {
		nx = -nx;
		ny = -ny;
	}
	return { cx: mid.x + nx * curve, cy: mid.y + ny * curve, mid };
}

export interface LinkGeometry {
	start: Point;
	end: Point;
	ctrl: Point;
	mid: Point;
	onCurveMid: Point;
	d: string;
}

export function computeLinkGeometry(
	link: MindLink,
	runtimeIdForStable: (stableId: string) => string | null,
	layout: Map<string, Placed>,
): LinkGeometry | null {
	const fromRuntime = runtimeIdForStable(link.from);
	const toRuntime = runtimeIdForStable(link.to);
	if (!fromRuntime || !toRuntime) return null;
	const fromBox = layout.get(fromRuntime);
	const toBox = layout.get(toRuntime);
	if (!fromBox || !toBox) return null;

	const fromCenter = { x: fromBox.x + fromBox.w / 2, y: fromBox.y };
	const toCenter = { x: toBox.x + toBox.w / 2, y: toBox.y };
	const approxStart = boxEdgePoint(fromBox, toCenter);
	const approxEnd = boxEdgePoint(toBox, fromCenter);
	const def = defaultCurveControl(approxStart, approxEnd);
	const ctrl = link.bend ? { x: def.mid.x + link.bend.dx, y: def.mid.y + link.bend.dy } : { x: def.cx, y: def.cy };

	const start = boxEdgePoint(fromBox, ctrl);
	const end = boxEdgePoint(toBox, ctrl);
	const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
	const finalCtrl = link.bend ? { x: mid.x + link.bend.dx, y: mid.y + link.bend.dy } : ctrl;
	const onCurveMid = {
		x: 0.25 * start.x + 0.5 * finalCtrl.x + 0.25 * end.x,
		y: 0.25 * start.y + 0.5 * finalCtrl.y + 0.25 * end.y,
	};
	const d = `M ${r1(start.x)} ${r1(start.y)} Q ${r1(finalCtrl.x)} ${r1(finalCtrl.y)} ${r1(end.x)} ${r1(end.y)}`;
	return { start, end, ctrl: finalCtrl, mid, onCurveMid, d };
}
