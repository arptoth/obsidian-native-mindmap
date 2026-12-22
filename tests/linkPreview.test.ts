import { describe, expect, it, mock } from 'bun:test';
import './obsidianMock';

import { findYouTubeInText, isYouTubeUrl, parseYouTubeUrl } from '../src/youtube';
import type { LinkPreviewData, LinkPreviewFetchResponse, LinkPreviewStorage } from '../src/linkPreview';

const { LinkPreviewService, findPreviewUrlInText, parseOpenGraphHtml } = await import('../src/linkPreview');

function createMemoryStorage(initial: Record<string, string> = {}): LinkPreviewStorage & { data: Map<string, string> } {
	const data = new Map<string, string>(Object.entries(initial));
	return {
		data,
		getItem(key: string) {
			return data.get(key) ?? null;
		},
		setItem(key: string, value: string) {
			data.set(key, value);
		},
		removeItem(key: string) {
			data.delete(key);
		},
	};
}

describe('youtube URL parsing', () => {
	const validId = 'dQw4w9WgXcQ';

	it('parses all supported YouTube hosts and path formats', () => {
		const variants = [
			`https://youtu.be/${validId}`,
			`https://youtu.be/${validId}?t=42`,
			`https://www.youtube.com/watch?v=${validId}`,
			`https://youtube.com/watch?v=${validId}&list=PL123`,
			`https://m.youtube.com/watch?v=${validId}`,
			`https://music.youtube.com/watch?v=${validId}`,
			`https://www.youtube-nocookie.com/embed/${validId}`,
			`https://youtube.com/shorts/${validId}`,
			`https://youtube.com/embed/${validId}?autoplay=1`,
			`https://youtube.com/live/${validId}`,
			`https://youtube.com/v/${validId}`,
			`http://youtu.be/${validId}`,
		];

		for (const url of variants) {
			const parsed = parseYouTubeUrl(url);
			expect(parsed).toEqual({ id: validId, url });
			expect(isYouTubeUrl(new URL(url))).toBe(true);
		}
	});

	it('strips trailing punctuation from YouTube URLs', () => {
		const info = parseYouTubeUrl(`https://youtu.be/${validId}.,!?;:)`);
		expect(info).toEqual({ id: validId, url: `https://youtu.be/${validId}` });
	});

	it('rejects invalid IDs, unsupported paths, and non-YouTube URLs', () => {
		const invalid = [
			'not a url',
			'https://example.com/watch?v=dQw4w9WgXcQ',
			'https://youtube.com/watch?v=short',
			'https://youtube.com/watch?v=toolong123456',
			'https://youtube.com/watch?v=bad$char123',
			'https://youtube.com/channel/UC12345678901',
			'https://youtu.be/',
			'ftp://youtu.be/dQw4w9WgXcQ',
		];

		for (const raw of invalid) {
			expect(parseYouTubeUrl(raw)).toBeNull();
		}
		expect(isYouTubeUrl(new URL('https://example.com/watch?v=dQw4w9WgXcQ'))).toBe(false);
		expect(isYouTubeUrl(new URL('https://youtube.com/watch?v=short'))).toBe(false);
	});

	it('finds the first valid YouTube URL inside surrounding text', () => {
		const text = `Check https://example.com/article and then watch (https://www.youtube.com/watch?v=${validId}).`;
		expect(findYouTubeInText(text)).toEqual({
			id: validId,
			url: `https://www.youtube.com/watch?v=${validId}`,
		});
		expect(findYouTubeInText('No links here')).toBeNull();
		expect(findYouTubeInText('')).toBeNull();
	});
});

describe('findPreviewUrlInText', () => {
	it('extracts a normal http/https URL and strips trailing punctuation', () => {
		expect(findPreviewUrlInText('See https://example.com/docs/intro.,!?;:)> for details')).toBe(
			'https://example.com/docs/intro',
		);
		expect(findPreviewUrlInText('Plain http://sub.example.org/page?a=1&b=2')).toBe(
			'http://sub.example.org/page?a=1&b=2',
		);
	});

	it('ignores wikilink embeds and markdown images', () => {
		expect(findPreviewUrlInText('![[diagram.png]]')).toBeNull();
		expect(findPreviewUrlInText('![alt](https://example.com/photo.png)')).toBeNull();
		expect(findPreviewUrlInText('![[https://example.com/embed]] https://example.com/real')).toBe(
			'https://example.com/real',
		);
		expect(findPreviewUrlInText('![cover](https://cdn.example.com/hero) Read https://example.com/post')).toBe(
			'https://example.com/post',
		);
	});

	it('ignores media file extensions and YouTube URLs', () => {
		const ignored = [
			'https://example.com/pic.png',
			'https://example.com/pic.JPEG',
			'https://example.com/anim.gif',
			'https://example.com/img.webp',
			'https://example.com/icon.svg',
			'https://example.com/doc.pdf',
			'https://example.com/clip.mp4',
			'https://example.com/clip.webm',
			'https://youtu.be/dQw4w9WgXcQ',
			'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
			'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
		];
		for (const url of ignored) {
			expect(findPreviewUrlInText(url)).toBeNull();
		}
	});

	it('returns null for empty text or non-http text', () => {
		expect(findPreviewUrlInText('')).toBeNull();
		expect(findPreviewUrlInText('ftp://example.com/file')).toBeNull();
	});
});

describe('parseOpenGraphHtml', () => {
	it('parses OpenGraph metadata, resolves relative URLs, and decodes entities', () => {
		const html = `
			<!doctype html>
			<html>
				<head>
					<meta property="og:title" content="Rock &amp; Roll &#8212; &#x1F3B8; Guide" />
					<meta property="og:description" content="Line 1\n\t  &quot;quoted&quot; &apos;single&apos; &lt;tag&gt;&nbsp;end" />
					<meta property="og:site_name" content="Music &amp; Co" />
					<meta property="og:image" content="/assets/og-card.png" />
					<link rel="apple-touch-icon" href="/apple.png" />
					<link rel="shortcut icon" href="./icons/favicon.svg" />
					<title>Fallback Title</title>
				</head>
				<body></body>
			</html>
		`;
		const parsed = parseOpenGraphHtml(html, 'https://www.example.com/articles/rock');
		expect(parsed).toEqual({
			url: 'https://www.example.com/articles/rock',
			domain: 'example.com',
			title: 'Rock & Roll — 🎸 Guide',
			description: 'Line 1 "quoted" \'single\' <tag> end',
			siteName: 'Music & Co',
			image: 'https://www.example.com/assets/og-card.png',
			favicon: 'https://www.example.com/articles/icons/favicon.svg',
		});
	});

	it('falls back to Twitter tags, meta description, and <title>', () => {
		const twitterHtml = `
			<html><head>
				<meta name="twitter:title" content="Twitter Title">
				<meta name="twitter:description" content="Twitter Desc">
				<meta name="twitter:image:src" content="https://cdn.example.com/tw.jpg">
			</head></html>
		`;
		const tw = parseOpenGraphHtml(twitterHtml, 'https://example.com/tw');
		expect(tw.title).toBe('Twitter Title');
		expect(tw.description).toBe('Twitter Desc');
		expect(tw.image).toBe('https://cdn.example.com/tw.jpg');
		expect(tw.favicon).toBe('https://example.com/favicon.ico');

		const titleOnlyHtml = `
			<html><head>
				<title>  Simple   Page &amp; Title </title>
				<meta name="description" content="Meta description fallback">
			</head></html>
		`;
		const simple = parseOpenGraphHtml(titleOnlyHtml, 'https://blog.example.org/post');
		expect(simple.title).toBe('Simple Page & Title');
		expect(simple.description).toBe('Meta description fallback');
		expect(simple.domain).toBe('blog.example.org');
		expect(simple.favicon).toBe('https://blog.example.org/favicon.ico');
	});

	it('prefers standard icon over apple-touch-icon and ignores non-http image URLs', () => {
		const html = `
			<html><head>
				<meta property="og:image" content="javascript:alert(1)" />
				<meta property="og:image:secure_url" content="https://secure.example.com/img.jpg" />
				<link rel="icon" href="/fav.png" />
				<link rel="apple-touch-icon" href="/apple.png" />
			</head></html>
		`;
		const parsed = parseOpenGraphHtml(html, 'https://example.com/page');
		expect(parsed.image).toBe('https://secure.example.com/img.jpg');
		expect(parsed.favicon).toBe('https://example.com/fav.png');
	});

	it('falls back to apple-touch-icon when no standard icon is present', () => {
		const html = `<html><head><link rel="apple-touch-icon" href="/apple.png"></head></html>`;
		const parsed = parseOpenGraphHtml(html, 'https://example.com/page');
		expect(parsed.favicon).toBe('https://example.com/apple.png');
	});
});

describe('LinkPreviewService', () => {
	it('caches fetched previews in memory and persists to storage', async () => {
		let now = 1_000_000;
		const storage = createMemoryStorage();
		let fetchCount = 0;
		const service = new LinkPreviewService({
			storage,
			now: () => now,
			fetchUrl: async () => {
				fetchCount++;
				return {
					status: 200,
					headers: { 'Content-Type': 'text/html; charset=utf-8' },
					text: '<html><head><meta property="og:title" content="Cached Title"></head></html>',
				};
			},
		});

		const url = 'https://example.com/a';
		expect(service.getCached(url)).toBeNull();

		const first = await service.fetch(url);
		expect(first.title).toBe('Cached Title');
		expect(first.fetchedAt).toBe(1_000_000);
		expect(first.failed).toBeUndefined();
		expect(fetchCount).toBe(1);

		const second = await service.fetch(url);
		expect(second).toEqual(first);
		expect(fetchCount).toBe(1);
		expect(service.getCached(url)).toEqual(first);

		// A fresh service instance hydrates from the same storage.
		const hydrated = new LinkPreviewService({
			storage,
			now: () => now + 500,
			fetchUrl: async () => {
				throw new Error('should not fetch');
			},
		});
		expect(hydrated.getCached(url)).toEqual(first);
	});

	it('enforces LRU eviction when maxEntries is exceeded', async () => {
		let now = 10_000;
		const service = new LinkPreviewService({
			storage: null,
			now: () => ++now,
			maxEntries: 2,
			fetchUrl: async (url) => ({
				status: 200,
				headers: { 'content-type': 'text/html' },
				text: `<head><title>${url}</title></head>`,
			}),
		});

		await service.fetch('https://example.com/1');
		await service.fetch('https://example.com/2');
		// Touch /1 so /2 becomes least recently used.
		expect(service.getCached('https://example.com/1')?.title).toBe('https://example.com/1');

		await service.fetch('https://example.com/3');

		expect(service.getCached('https://example.com/1')).not.toBeNull();
		expect(service.getCached('https://example.com/2')).toBeNull();
		expect(service.getCached('https://example.com/3')).not.toBeNull();
	});

	it('respects separate TTLs for successful vs failed entries', async () => {
		let now = 1_000;
		let mode: 'ok' | 'fail' = 'ok';
		let calls = 0;

		const service = new LinkPreviewService({
			storage: null,
			now: () => now,
			successTtlMs: 5_000,
			failedTtlMs: 1_000,
			fetchUrl: async () => {
				calls++;
				if (mode === 'ok') {
					return { status: 200, headers: { 'content-type': 'text/html' }, text: '<head><title>OK</title></head>' };
				}
				return { status: 500, headers: { 'content-type': 'text/html' }, text: 'Error' };
			},
		});

		const okUrl = 'https://example.com/ok';
		const failUrl = 'https://example.com/fail';

		const okEntry = await service.fetch(okUrl);
		expect(okEntry.failed).toBeUndefined();

		mode = 'fail';
		const failEntry = await service.fetch(failUrl);
		expect(failEntry.failed).toBe(true);
		expect(failEntry.title).toBe('example.com');
		expect(failEntry.favicon).toBe('https://example.com/favicon.ico');
		expect(calls).toBe(2);

		// At +1001ms: failed entry expired, success entry still valid.
		now += 1_001;
		expect(service.getCached(failUrl)).toBeNull();
		expect(service.getCached(okUrl)).toEqual(okEntry);

		// At +5001ms: success entry also expired.
		now += 4_000;
		expect(service.getCached(okUrl)).toBeNull();
	});

	it('deduplicates concurrent in-flight fetches for the same URL', async () => {
		let calls = 0;
		let resolveFetch!: (res: LinkPreviewFetchResponse) => void;
		const service = new LinkPreviewService({
			storage: null,
			fetchUrl: () => {
				calls++;
				return new Promise<LinkPreviewFetchResponse>((resolve) => {
					resolveFetch = resolve;
				});
			},
		});

		const p1 = service.fetch('https://example.com/slow');
		const p2 = service.fetch('https://example.com/slow');
		expect(calls).toBe(1);

		resolveFetch({
			status: 200,
			headers: { 'content-type': 'text/html' },
			text: '<head><title>Slow Page</title></head>',
		});

		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1).toEqual(r2);
		expect(r1.title).toBe('Slow Page');
		expect(calls).toBe(1);
	});

	it('returns fallback entry on non-HTML content, HTTP error, empty body, or thrown error', async () => {
		const responses: Array<() => Promise<LinkPreviewFetchResponse>> = [
			async () => ({ status: 200, headers: { 'content-type': 'application/json' }, text: '{"a":1}' }),
			async () => ({ status: 404, headers: { 'content-type': 'text/html' }, text: '<title>Not Found</title>' }),
			async () => ({ status: 200, headers: { 'content-type': 'text/html' }, text: '   ' }),
			async () => {
				throw new Error('network down');
			},
		];

		for (let i = 0; i < responses.length; i++) {
			const service = new LinkPreviewService({
				storage: null,
				now: () => 500,
				fetchUrl: responses[i],
			});
			const url = `https://www.test.dev/case-${i}`;
			const res = await service.fetch(url);
			expect(res).toEqual({
				url,
				domain: 'test.dev',
				title: 'test.dev',
				favicon: 'https://www.test.dev/favicon.ico',
				fetchedAt: 500,
				failed: true,
			});
		}
	});

	it('filters expired/corrupt items on storage hydration and clears storage on clear()', () => {
		const now = 50_000;
		const validItem: LinkPreviewData = {
			url: 'https://example.com/fresh',
			domain: 'example.com',
			title: 'Fresh',
			fetchedAt: 49_000,
		};
		const expiredItem: LinkPreviewData = {
			url: 'https://example.com/stale',
			domain: 'example.com',
			title: 'Stale',
			fetchedAt: 1_000,
		};
		const storage = createMemoryStorage({
			'mm-og-preview-cache-v1': JSON.stringify([validItem, expiredItem, { bad: true }, null]),
		});

		const service = new LinkPreviewService({
			storage,
			now: () => now,
			successTtlMs: 10_000,
		});

		expect(service.getCached(validItem.url)).toEqual(validItem);
		expect(service.getCached(expiredItem.url)).toBeNull();

		service.clear();
		expect(service.getCached(validItem.url)).toBeNull();
		expect(storage.data.has('mm-og-preview-cache-v1')).toBe(false);
	});
});
