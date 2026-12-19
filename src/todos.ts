export interface TodoLine {
	kind: 'todo';
	lineIndex: number;
	checked: boolean;
	prefix: string;
	body: string;
}

export interface TextLine {
	kind: 'text';
	lineIndex: number;
	text: string;
}

export type ParsedNodeLine = TodoLine | TextLine;

const LINE_SEPARATOR_RE = /(<br\s*\/?>|\r?\n)/i;
const TODO_LINE_RE = /^([ \t]*(?:[-*+][ \t]+)?)\[([ xX])\](?:$|([ \t]+)(.*))$/;

export function parseTodoLines(text: string): ParsedNodeLine[] {
	const parts = text.split(LINE_SEPARATOR_RE);
	const lines: ParsedNodeLine[] = [];

	for (let i = 0; i < parts.length; i += 2) {
		const line = parts[i];
		const lineIndex = i / 2;
		const match = TODO_LINE_RE.exec(line);
		if (match) {
			lines.push({
				kind: 'todo',
				lineIndex,
				checked: match[2] !== ' ',
				prefix: match[1],
				body: match[4] ?? '',
			});
		} else {
			lines.push({
				kind: 'text',
				lineIndex,
				text: line,
			});
		}
	}

	return lines;
}

export function hasTodoLines(text: string): boolean {
	const parts = text.split(LINE_SEPARATOR_RE);
	for (let i = 0; i < parts.length; i += 2) {
		if (TODO_LINE_RE.test(parts[i])) return true;
	}
	return false;
}

export function toggleTodoLine(text: string, lineIndex: number): string {
	if (!Number.isInteger(lineIndex) || lineIndex < 0) return text;
	const parts = text.split(LINE_SEPARATOR_RE);
	const partIndex = lineIndex * 2;
	if (partIndex >= parts.length) return text;

	const match = TODO_LINE_RE.exec(parts[partIndex]);
	if (!match) return text;

	const nextMark = match[2] === ' ' ? 'x' : ' ';
	parts[partIndex] = `${match[1]}[${nextMark}]${match[3] ?? ''}${match[4] ?? ''}`;
	return parts.join('');
}
