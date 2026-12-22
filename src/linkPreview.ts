import { requestUrl } from 'obsidian';
import { isYouTubeUrl } from './youtube';

export interface LinkPreviewData {
	url: string;
	domain: string;
	title?: string;
	description?: string;
	image?: string;
	siteName?: string;
	favicon?: string;
	fetchedAt: number;
	failed?: boolean;
}

export interface LinkPreviewFetchResponse {
	status: number;
	headers?: Record<string, string>;
	text?: string;
}

export type LinkPreviewFetcher = (url: string) => Promise<LinkPreviewFetchResponse>;

export type LinkPreviewStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface LinkPreviewServiceOptions {
	storage?: LinkPreviewStorage | null;
	fetchUrl?: LinkPreviewFetcher;
	now?: () => number;
	maxEntries?: number;
	successTtlMs?: number;
	failedTtlMs?: number;
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const WIKILINK_EMBED_RE = /!\[\[[^\]]*\]\]/g;
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;
const MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|mp4|webm|pdf)$/i;

const CACHE_STORAGE_KEY = 'mm-og-preview-cache-v1';
const SUCCESS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const FAILED_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CACHE_ENTRIES = 200;
const MAX_HEAD_SCAN_BYTES = 65536;

const NAMED_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
};

export function findPreviewUrlInText(text: string): string | null {
	if (!text) return null;
	const stripped = text.replace(WIKILINK_EMBED_RE, ' ').replace(MARKDOWN_IMAGE_RE, ' ');
	URL_IN_TEXT_RE.lastIndex = 0;
	const match = URL_IN_TEXT_RE.exec(stripped);
	if (!match) return null;

	const cleaned = match[0].trim().replace(/[.,!?;:)>]+$/, '');
	let parsed: URL;
	try {
		parsed = new URL(cleaned);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
	if (isYouTubeUrl(parsed)) return null;
	if (MEDIA_EXT_RE.test(parsed.pathname)) return null;

	return cleaned;
}

function decodeHtmlEntities(str: string): string {
	return str.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (match, hex, dec, named) => {
		if (hex) {
			const cp = parseInt(hex, 16);
			return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
		}
		if (dec) {
			const cp = parseInt(dec, 10);
			return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
		}
		if (named) {
			const key = named.toLowerCase();
			if (key in NAMED_ENTITIES) return NAMED_ENTITIES[key];
		}
		return match;
	});
}

function cleanText(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
	return cleaned || undefined;
}

function resolveHttpUrl(raw: string | undefined, baseUrl: string): string | undefined {
	if (!raw) return undefined;
	const decoded = decodeHtmlEntities(raw).trim();
	if (!decoded) return undefined;
	try {
		const resolved = new URL(decoded, baseUrl);
		if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
		return resolved.toString();
	} catch {
		return undefined;
	}
}

function parseTagAttributes(tag: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
	let m: RegExpExecArray | null;
	while ((m = attrRe.exec(tag)) !== null) {
		const key = m[1].toLowerCase();
		const val = m[2] ?? m[3] ?? m[4] ?? '';
		attrs[key] = val;
	}
	return attrs;
}

function getDomainAndOrigin(url: string): { domain: string; origin: string } {
	try {
		const parsed = new URL(url);
		return {
			domain: parsed.hostname.replace(/^www\./i, ''),
			origin: parsed.origin,
		};
	} catch {
		return { domain: '', origin: '' };
	}
}

export function parseOpenGraphHtml(html: string, pageUrl: string): Omit<LinkPreviewData, 'fetchedAt'> {
	const { domain, origin } = getDomainAndOrigin(pageUrl);
	const headWindow = html.slice(0, MAX_HEAD_SCAN_BYTES * 2);
	const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(headWindow);
	const snippet = headMatch ? headMatch[1] : html.slice(0, MAX_HEAD_SCAN_BYTES);

	const metaMap = new Map<string, string>();
	const metaTagRe = /<meta\b[^>]*>/gi;
	let metaMatch: RegExpExecArray | null;
	while ((metaMatch = metaTagRe.exec(snippet)) !== null) {
		const attrs = parseTagAttributes(metaMatch[0]);
		const key = (attrs.property || attrs.name || '').trim().toLowerCase();
		const content = attrs.content;
		if (key && content && !metaMap.has(key)) {
			metaMap.set(key, content);
		}
	}

	let titleTagText: string | undefined;
	const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(snippet);
	if (titleMatch) {
		titleTagText = titleMatch[1];
	}

	const title = cleanText(metaMap.get('og:title') ?? metaMap.get('twitter:title') ?? titleTagText);
	const description = cleanText(
		metaMap.get('og:description') ?? metaMap.get('twitter:description') ?? metaMap.get('description'),
	);
	const siteName = cleanText(metaMap.get('og:site_name'));

	const imageCandidates = [
		metaMap.get('og:image'),
		metaMap.get('og:image:secure_url'),
		metaMap.get('twitter:image'),
		metaMap.get('twitter:image:src'),
	];
	let image: string | undefined;
	for (const candidate of imageCandidates) {
		const resolved = resolveHttpUrl(candidate, pageUrl);
		if (resolved) {
			image = resolved;
			break;
		}
	}

	let favicon: string | undefined;
	const linkTagRe = /<link\b[^>]*>/gi;
	let linkMatch: RegExpExecArray | null;
	while ((linkMatch = linkTagRe.exec(snippet)) !== null) {
		const attrs = parseTagAttributes(linkMatch[0]);
		const rel = (attrs.rel || '').toLowerCase();
		if (rel.includes('icon') && attrs.href) {
			const resolved = resolveHttpUrl(attrs.href, pageUrl);
			if (resolved) {
				favicon = resolved;
				// Prefer standard icon / shortcut icon over apple-touch-icon etc.
				if (/\b(?:shortcut\s+)?icon\b/.test(rel) && !rel.includes('apple-touch')) {
					break;
				}
			}
		}
	}
	if (!favicon && origin) {
		favicon = `${origin}/favicon.ico`;
	}

	const result: Omit<LinkPreviewData, 'fetchedAt'> = {
		url: pageUrl,
		domain,
	};
	if (title) result.title = title;
	if (description) result.description = description;
	if (image) result.image = image;
	if (siteName) result.siteName = siteName;
	if (favicon) result.favicon = favicon;
	return result;
}

function getHeaderCaseInsensitive(headers: Record<string, string> | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	const lower = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === lower) return v;
	}
	return undefined;
}

function defaultFetchUrl(url: string): Promise<LinkPreviewFetchResponse> {
	return requestUrl({
		url,
		method: 'GET',
		headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
		throw: false,
	});
}

export class LinkPreviewService {
	private readonly memoryCache = new Map<string, LinkPreviewData>();
	private readonly inFlight = new Map<string, Promise<LinkPreviewData>>();
	private cacheHydrated = false;

	private readonly storage: LinkPreviewStorage | null | undefined;
	private readonly fetchUrl: LinkPreviewFetcher;
	private readonly now: () => number;
	private readonly maxEntries: number;
	private readonly successTtlMs: number;
	private readonly failedTtlMs: number;

	constructor(options: LinkPreviewServiceOptions = {}) {
		this.storage = options.storage;
		this.fetchUrl = options.fetchUrl ?? defaultFetchUrl;
		this.now = options.now ?? (() => Date.now());
		this.maxEntries = options.maxEntries ?? MAX_CACHE_ENTRIES;
		this.successTtlMs = options.successTtlMs ?? SUCCESS_TTL_MS;
		this.failedTtlMs = options.failedTtlMs ?? FAILED_TTL_MS;
	}

	private getStorage(): LinkPreviewStorage | null {
		if (this.storage !== undefined) return this.storage;
		try {
			return typeof localStorage !== 'undefined' ? localStorage : null;
		} catch {
			return null;
		}
	}

	private isExpired(entry: LinkPreviewData, now = this.now()): boolean {
		const ttl = entry.failed ? this.failedTtlMs : this.successTtlMs;
		return now - entry.fetchedAt > ttl;
	}

	private evictOverflow(): void {
		while (this.memoryCache.size > this.maxEntries) {
			const oldestKey = this.memoryCache.keys().next().value;
			if (oldestKey === undefined) break;
			this.memoryCache.delete(oldestKey);
		}
	}

	private hydrateCache(): void {
		if (this.cacheHydrated) return;
		this.cacheHydrated = true;
		try {
			const storage = this.getStorage();
			if (!storage) return;
			const raw = storage.getItem(CACHE_STORAGE_KEY);
			if (!raw) return;
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed)) return;
			const now = this.now();
			for (const item of parsed) {
				if (
					item &&
					typeof item === 'object' &&
					typeof item.url === 'string' &&
					typeof item.domain === 'string' &&
					typeof item.fetchedAt === 'number' &&
					!this.isExpired(item as LinkPreviewData, now)
				) {
					this.memoryCache.set(item.url, item as LinkPreviewData);
				}
			}
			this.evictOverflow();
		} catch {
			// Ignore storage / parse errors in restricted environments.
		}
	}

	private persistCache(): void {
		try {
			const storage = this.getStorage();
			if (!storage) return;
			storage.setItem(CACHE_STORAGE_KEY, JSON.stringify(Array.from(this.memoryCache.values())));
		} catch {
			// Ignore quota or unavailable storage errors.
		}
	}

	private setCachedEntry(entry: LinkPreviewData): void {
		this.hydrateCache();
		this.memoryCache.delete(entry.url);
		this.memoryCache.set(entry.url, entry);
		this.evictOverflow();
		this.persistCache();
	}

	private buildFallbackEntry(url: string): LinkPreviewData {
		const { domain, origin } = getDomainAndOrigin(url);
		const entry: LinkPreviewData = {
			url,
			domain,
			title: domain,
			fetchedAt: this.now(),
			failed: true,
		};
		if (origin) {
			entry.favicon = `${origin}/favicon.ico`;
		}
		return entry;
	}

	getCached(url: string): LinkPreviewData | null {
		this.hydrateCache();
		const entry = this.memoryCache.get(url);
		if (!entry) return null;
		if (this.isExpired(entry)) {
			this.memoryCache.delete(url);
			this.persistCache();
			return null;
		}
		// Refresh LRU recency.
		this.memoryCache.delete(url);
		this.memoryCache.set(url, entry);
		return entry;
	}

	clear(): void {
		this.memoryCache.clear();
		this.inFlight.clear();
		this.cacheHydrated = true;
		try {
			const storage = this.getStorage();
			if (storage) {
				storage.removeItem(CACHE_STORAGE_KEY);
			}
		} catch {
			// Ignore storage errors.
		}
	}

	async fetch(url: string): Promise<LinkPreviewData> {
		const cached = this.getCached(url);
		if (cached) return cached;

		const existing = this.inFlight.get(url);
		if (existing) return existing;

		const promise = (async (): Promise<LinkPreviewData> => {
			try {
				const res = await this.fetchUrl(url);
				const contentType = getHeaderCaseInsensitive(res.headers, 'content-type');
				const isHtml = !contentType || /text\/html|application\/xhtml\+xml/i.test(contentType);
				if (res.status >= 200 && res.status < 300 && isHtml && typeof res.text === 'string' && res.text.trim()) {
					const parsed = parseOpenGraphHtml(res.text, url);
					const entry: LinkPreviewData = {
						...parsed,
						fetchedAt: this.now(),
					};
					this.setCachedEntry(entry);
					return entry;
				}
			} catch {
				// Fall through to cached fallback.
			}
			const fallback = this.buildFallbackEntry(url);
			this.setCachedEntry(fallback);
			return fallback;
		})();

		this.inFlight.set(url, promise);
		try {
			return await promise;
		} finally {
			this.inFlight.delete(url);
		}
	}
}

const defaultService = new LinkPreviewService();

export function getCachedLinkPreview(url: string): LinkPreviewData | null {
	return defaultService.getCached(url);
}

export function clearLinkPreviewCache(): void {
	defaultService.clear();
}

export function fetchLinkPreview(url: string): Promise<LinkPreviewData> {
	return defaultService.fetch(url);
}
