import { mock } from 'bun:test';

export class MockTAbstractFile {
	path: string;
	constructor(path = '') {
		this.path = path;
	}
}

export class MockTFile extends MockTAbstractFile {
	extension = 'md';
}

export class MockWorkspaceLeaf {
	view: unknown;
	constructor(view?: unknown) {
		this.view = view;
	}
	setViewState(state: unknown) {
		return state;
	}
}

export const mockRequestUrl = mock(async (_req: { url: string }) => ({
	status: 200,
	headers: { 'content-type': 'text/html' },
	text: '<html><head><title>Default Mock</title></head></html>',
}));

export function registerObsidianMock() {
	mock.module('obsidian', () => ({
		TAbstractFile: MockTAbstractFile,
		TFile: MockTFile,
		WorkspaceLeaf: MockWorkspaceLeaf,
		Platform: { isMacOS: false },
		Menu: class {},
		requestUrl: mockRequestUrl,
		Component: class {
			unload() {}
		},
		MarkdownRenderer: { render: async () => {} },
		parseLinktext: (link: string) => ({ path: link.split('#')[0], subpath: '' }),
		setIcon: () => {},
	}));
}

registerObsidianMock();
