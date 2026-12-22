import type { Component } from 'obsidian';
import type { FloatingNode, MindLink, MindNode } from '../model';

export interface Point {
	x: number;
	y: number;
}

export interface Camera {
	x: number;
	y: number;
	k: number;
}

export interface NodeView {
	el: HTMLDivElement;
	content: HTMLDivElement;
	toggle: HTMLDivElement;
	sizeBar: HTMLDivElement;
	renderedText: string | null;
	renderSeq: number;
	pendingText: string | null;
	component: Component | null;
}

export interface Snapshot {
	roots: MindNode[];
	floating: FloatingNode[];
	links: MindLink[];
	selected: string | null;
}

export interface EditState {
	id: string;
	original: string;
	snapshot: Snapshot;
	isNew: boolean;
}

export interface Visible {
	node: MindNode;
	depth: number;
	branch: number;
}

export type DropMode = 'inside' | 'before' | 'after';

export interface DropTarget {
	id: string;
	mode: DropMode;
}

export interface DragState {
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

export interface LinkView {
	group: SVGGElement;
	hit: SVGPathElement;
	path: SVGPathElement;
	handle?: SVGCircleElement;
	labelEl?: HTMLDivElement;
}

export interface BendDragState {
	linkId: string;
	pointerId: number;
	mid: Point;
	snapshot: Snapshot;
	moved: boolean;
}

export interface ConnectState {
	fromId: string;
	previewPath: SVGPathElement;
	cursorWorld: Point;
}

export interface PanState {
	pointerId: number;
	start: Point;
	cam: Camera;
	moved: boolean;
}

export interface PinchState {
	dist: number;
	center: Point;
	cam: Camera;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
export const r1 = (n: number): number => Math.round(n * 10) / 10;
