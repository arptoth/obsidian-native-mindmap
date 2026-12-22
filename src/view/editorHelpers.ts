const BR_TAG_RE = /<br\s*\/?>/gi;

export function toEditorText(markdown: string): string {
	return markdown.replace(BR_TAG_RE, '\n');
}

export function readEditorRawText(el: HTMLElement): string {
	let raw = '';
	const walk = (node: Node) => {
		if (node.nodeType === Node.TEXT_NODE) {
			raw += node.nodeValue ?? '';
		} else if (node.nodeType === Node.ELEMENT_NODE) {
			const tag = (node as HTMLElement).tagName;
			if (tag === 'BR') {
				raw += '\n';
			} else {
				const isBlock = tag === 'DIV' || tag === 'P';
				if (isBlock && raw.length > 0 && !raw.endsWith('\n')) raw += '\n';
				for (const child of Array.from(node.childNodes)) walk(child);
			}
		}
	};
	for (const child of Array.from(el.childNodes)) walk(child);
	return raw;
}

export function normalizeEditedText(raw: string): string {
	const lines = raw.split(/\r?\n/).map((line) => line.replace(/[ \t]+/g, ' ').trim());
	while (lines.length && lines[0] === '') lines.shift();
	while (lines.length && lines[lines.length - 1] === '') lines.pop();
	return lines.join('<br>');
}

export function toggleMarkdownWrap(text: string, prefix: string, suffix = prefix): string {
	const trimmed = text.trim();
	if (!trimmed) return text;
	if (trimmed.length >= prefix.length + suffix.length && trimmed.startsWith(prefix) && trimmed.endsWith(suffix)) {
		const inner = trimmed.slice(prefix.length, trimmed.length - suffix.length);
		// Avoid stripping `**bold**` as `*` when toggling italic on bold-only text.
		if (!(prefix === '*' && suffix === '*' && trimmed.startsWith('**') && trimmed.endsWith('**') && !trimmed.startsWith('***'))) {
			return inner;
		}
	}
	return `${prefix}${trimmed}${suffix}`;
}

export function imageExtensionForMime(mime: string, name?: string): string {
	const extFromName = name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
	if (extFromName && ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif'].includes(extFromName)) {
		return extFromName === 'jpeg' ? 'jpg' : extFromName;
	}
	const map: Record<string, string> = {
		'image/png': 'png',
		'image/jpeg': 'jpg',
		'image/gif': 'gif',
		'image/webp': 'webp',
		'image/svg+xml': 'svg',
		'image/bmp': 'bmp',
		'image/avif': 'avif',
	};
	return map[mime.toLowerCase()] ?? 'png';
}

export const PRECONDITION_TEMPLATE = '**Preconditions:**<br>- [ ] Precondition 1';

const PRECONDITION_TEXT_RE = /^\s*(?:\*\*|__)?preconditions?\s*:(?:\*\*|__)?(?:\s|<br\s*\/?>|\r?\n|$)/i;

export function isPreconditionText(text: string): boolean {
	return PRECONDITION_TEXT_RE.test(text);
}

export function extractClipboardImage(data: DataTransfer | null): File | null {
	if (!data) return null;
	if (data.items) {
		for (const item of Array.from(data.items)) {
			if (item.kind === 'file' && item.type.startsWith('image/')) {
				const file = item.getAsFile();
				if (file) return file;
			}
		}
	}
	if (data.files) {
		for (const file of Array.from(data.files)) {
			if (file.type.startsWith('image/')) return file;
		}
	}
	return null;
}
