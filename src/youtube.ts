export interface YouTubeInfo {
	id: string;
	url: string;
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const TRAILING_PUNCT_RE = /[.,!?;:)>]+$/;

function extractYouTubeId(parsed: URL): string | null {
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
	const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
	let id: string | null = null;
	if (host === 'youtu.be') {
		id = parsed.pathname.split('/').filter(Boolean)[0] ?? null;
	} else if (
		host === 'youtube.com' ||
		host === 'm.youtube.com' ||
		host === 'music.youtube.com' ||
		host === 'youtube-nocookie.com'
	) {
		const parts = parsed.pathname.split('/').filter(Boolean);
		if (parts[0] === 'watch') {
			id = parsed.searchParams.get('v');
		} else if (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live' || parts[0] === 'v') {
			id = parts[1] ?? null;
		}
	}
	return id && YOUTUBE_ID_RE.test(id) ? id : null;
}

export function isYouTubeUrl(parsed: URL): boolean {
	return extractYouTubeId(parsed) !== null;
}

export function parseYouTubeUrl(rawUrl: string): YouTubeInfo | null {
	const cleaned = rawUrl.trim().replace(TRAILING_PUNCT_RE, '');
	let parsed: URL;
	try {
		parsed = new URL(cleaned);
	} catch {
		return null;
	}
	const id = extractYouTubeId(parsed);
	if (!id) return null;
	return { id, url: cleaned };
}

export function findYouTubeInText(text: string): YouTubeInfo | null {
	if (!text) return null;
	URL_IN_TEXT_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = URL_IN_TEXT_RE.exec(text)) !== null) {
		const info = parseYouTubeUrl(match[0]);
		if (info) return info;
	}
	return null;
}
