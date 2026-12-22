import { describe, expect, it, spyOn } from 'bun:test';
import { MockTFile, MockWorkspaceLeaf } from './obsidianMock';

const {
	PI_AGENT_VIEW_TYPE,
	TimerRegistry,
	patchCanvasInternals,
	patchExplorerTitles,
	patchLeafViewState,
	patchPiAgentBadges,
	patchPiAgentSelection,
	refreshPiAgentBadges,
	registerCanvasArrowScope,
	safeAround,
} = await import('../src/adapters');

describe('safeAround', () => {
	it('patches existing methods and restores cleanly on cleanup', () => {
		const target = {
			greet(name: string) {
				return `hello ${name}`;
			},
		};

		const cleanup = safeAround(
			target,
			{
				greet: (next) =>
					function (this: typeof target, ...args: unknown[]) {
						return `${next.apply(this, args)}!`;
					},
			},
			'test-target',
		);

		expect(target.greet('world')).toBe('hello world!');
		cleanup();
		expect(target.greet('world')).toBe('hello world');
	});

	it('skips missing methods with a single warning per missing method while patching present ones', () => {
		const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const target = {
				present() {
					return 'ok';
				},
			};

			const cleanup = safeAround(
				target,
				{
					present: (next) =>
						function (this: typeof target) {
							return `${next.call(this)}:patched`;
						},
					missingOne: (next) =>
						function (this: typeof target) {
							return next.call(this);
						},
					missingTwo: (next) =>
						function (this: typeof target) {
							return next.call(this);
						},
				},
				'partial-target',
			);

			expect(target.present()).toBe('ok:patched');
			expect(warnSpy).toHaveBeenCalledTimes(2);
			expect(String(warnSpy.mock.calls[0][0])).toContain('partial-target');
			expect(String(warnSpy.mock.calls[0][0])).toContain('missingOne');
			expect(String(warnSpy.mock.calls[1][0])).toContain('missingTwo');

			cleanup();
			expect(target.present()).toBe('ok');
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('returns a safe no-op when target is null or undefined', () => {
		const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const cleanupNull = safeAround(null, { foo: (next) => next }, 'null-target');
			const cleanupUndef = safeAround(undefined, { foo: (next) => next }, 'undef-target');

			expect(() => cleanupNull()).not.toThrow();
			expect(() => cleanupUndef()).not.toThrow();
			expect(warnSpy).toHaveBeenCalledTimes(2);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('returns a no-op when no methods match', () => {
		const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const target = { other: 42 };
			const cleanup = safeAround(target, { notAFunction: (next) => next }, 'empty-match');
			expect(() => cleanup()).not.toThrow();
			expect(warnSpy).toHaveBeenCalledTimes(1);
		} finally {
			warnSpy.mockRestore();
		}
	});
});

describe('TimerRegistry', () => {
	it('fires scheduled callbacks and removes completed timers from tracking', async () => {
		const registry = new TimerRegistry();
		let fired = 0;

		registry.setTimeout(() => {
			fired++;
		}, 10);

		expect(registry.size).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 35));
		expect(fired).toBe(1);
		expect(registry.size).toBe(0);
	});

	it('cancels all pending timers on clearAll', async () => {
		const registry = new TimerRegistry();
		let fired = 0;

		registry.setTimeout(() => {
			fired++;
		}, 20);
		registry.setTimeout(() => {
			fired++;
		}, 25);

		expect(registry.size).toBe(2);
		registry.clearAll();
		expect(registry.size).toBe(0);

		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(fired).toBe(0);
	});
});

describe('patchPiAgentSelection', () => {
	it('falls back to mindmap selection when editor selection is empty or whitespace', () => {
		let editorSelection = '';
		const piPlugin = {
			getEditorSelection() {
				return editorSelection;
			},
		};
		const app = {
			plugins: {
				getPlugin: (id: string) => (id === 'pi-agent' ? piPlugin : undefined),
			},
		} as unknown as Parameters<typeof patchPiAgentSelection>[0];

		const { patched, cleanup } = patchPiAgentSelection(app, () => 'Mindmap Topic');
		expect(patched).toBe(true);

		expect(piPlugin.getEditorSelection()).toBe('Mindmap Topic');

		editorSelection = '   \n  ';
		expect(piPlugin.getEditorSelection()).toBe('Mindmap Topic');

		editorSelection = 'Markdown selection';
		expect(piPlugin.getEditorSelection()).toBe('Markdown selection');

		cleanup();
		editorSelection = '';
		expect(piPlugin.getEditorSelection()).toBe('');
	});

	it('no-ops cleanly when pi-agent is absent', () => {
		const app = {
			plugins: {
				getPlugin: () => undefined,
			},
		} as unknown as Parameters<typeof patchPiAgentSelection>[0];

		const result = patchPiAgentSelection(app, () => 'Mindmap Topic');
		expect(result.patched).toBe(false);
		expect(() => result.cleanup()).not.toThrow();
	});
});

describe('other adapter helpers', () => {
	it('patchExplorerTitles patches prototype updateTitle and restores on cleanup', () => {
		const updated: unknown[] = [];
		class FakeExplorerItem {
			file = new MockTFile('note.md');
			updateTitle() {
				return 'title';
			}
		}
		const item = new FakeExplorerItem();
		const cleanup = patchExplorerTitles([{ 'note.md': item as unknown as { file: MockTFile } }], (i) => updated.push(i));

		expect(item.updateTitle()).toBe('title');
		expect(updated).toEqual([item]);

		cleanup();
		expect(item.updateTitle()).toBe('title');
		expect(updated).toHaveLength(1);
	});

	it('patchLeafViewState intercepts WorkspaceLeaf.prototype.setViewState and restores', () => {
		const leaf = new MockWorkspaceLeaf();
		const cleanup = patchLeafViewState((self, state, rest, next) => {
			return next.call(self, { ...(state as Record<string, unknown>), intercepted: true }, ...rest);
		});

		expect(leaf.setViewState({ type: 'markdown' })).toEqual({ type: 'markdown', intercepted: true });
		cleanup();
		expect(leaf.setViewState({ type: 'markdown' })).toEqual({ type: 'markdown' });
	});

	it('registerCanvasArrowScope prepends arrow keys and unregisters on cleanup', () => {
		const existing = { id: 'native' };
		const keys: unknown[] & { remove(item: unknown): void } = Object.assign([existing], {
			remove(item: unknown) {
				const idx = this.indexOf(item);
				if (idx !== -1) this.splice(idx, 1);
			},
		});
		const unregistered: unknown[] = [];
		const scope = {
			keys,
			register(_mods: string[], key: string, func: (e: KeyboardEvent) => boolean | undefined) {
				const h = { key, func };
				keys.push(h);
				return h;
			},
			unregister(h: unknown) {
				unregistered.push(h);
				keys.remove(h);
			},
		};

		const cleanup = registerCanvasArrowScope(scope, () => false);
		expect(keys).toHaveLength(5);
		expect(keys[keys.length - 1]).toBe(existing);

		cleanup();
		expect(unregistered).toHaveLength(4);
		expect(keys).toEqual([existing]);
	});

	it('patchCanvasInternals degrades gracefully when private methods are missing', () => {
		const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const calls: string[] = [];
			const partialCanvas = {
				markMoved(item: unknown) {
					calls.push(`native:${String(item)}`);
				},
			};

			const cleanup = patchCanvasInternals(partialCanvas, {
				onSelectionDrag: () => calls.push('drag'),
				onMarkMoved: (item) => calls.push(`hook:${String(item)}`),
				onUpdateSelection: () => calls.push('select'),
				onDeleteSelection: (native) => native(),
				onSetDragging: () => calls.push('setDragging'),
			});

			partialCanvas.markMoved('card-1');
			expect(calls).toEqual(['native:card-1', 'hook:card-1']);
			// 4 missing methods warned once each
			expect(warnSpy).toHaveBeenCalledTimes(4);

			cleanup();
			calls.length = 0;
			partialCanvas.markMoved('card-2');
			expect(calls).toEqual(['native:card-2']);
		} finally {
			warnSpy.mockRestore();
		}
	});
});

describe('patchPiAgentBadges & refreshPiAgentBadges', () => {
	it('appends :L14 suffix and tooltip to pi-agent context badge and restores on cleanup', () => {
		const file = new MockTFile('folder/TestMindmap.md') as unknown as import('obsidian').TFile & { name: string };
		(file as { name: string }).name = 'TestMindmap.md';

		const labelEl = { textContent: '' };
		const attrs = new Map<string, string>();
		const firstBadge = {
			querySelector: (sel: string) => (sel === '.pi-agent-context-badge-label' ? labelEl : null),
			setAttribute: (k: string, v: string) => attrs.set(k, v),
		};
		const rootEl = {
			querySelector: (sel: string) =>
				sel === '.pi-agent-context-badges > .pi-agent-context-badge' ? firstBadge : null,
		};

		class FakePiView {
			plugin = { getCurrentContextFile: () => file };
			toolBadgesEl = rootEl;
			renderCount = 0;
			renderToolBadges() {
				this.renderCount++;
				labelEl.textContent = file.name;
				attrs.set('title', file.path);
			}
		}

		const view = new FakePiView();
		const app = {
			workspace: {
				getLeavesOfType: (t: string) => (t === PI_AGENT_VIEW_TYPE ? [{ view }] : []),
			},
		} as unknown as import('obsidian').App;

		let currentBadge: { suffix: string; tooltip?: string } | null = { suffix: 'L14', tooltip: 'Branch A' };
		const { patched, cleanup } = patchPiAgentBadges(app, () => currentBadge);
		expect(patched).toBe(true);
		expect(labelEl.textContent).toBe('TestMindmap.md:L14');
		expect(attrs.get('title')).toBe('folder/TestMindmap.md:L14 — Branch A');

		currentBadge = { suffix: 'L14-L19', tooltip: '2 selected: Branch A, Branch B' };
		refreshPiAgentBadges(app);
		expect(labelEl.textContent).toBe('TestMindmap.md:L14-L19');

		currentBadge = null;
		refreshPiAgentBadges(app);
		expect(labelEl.textContent).toBe('TestMindmap.md');

		cleanup();
		currentBadge = { suffix: 'L99', tooltip: 'Ignored' };
		view.renderToolBadges();
		expect(labelEl.textContent).toBe('TestMindmap.md');
	});
});
