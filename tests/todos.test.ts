import { describe, expect, it } from 'bun:test';
import { hasTodoLines, parseTodoLines, toggleTodoLine } from '../src/todos';

describe('parseTodoLines', () => {
	it('parses mixed text and todo lines separated by newlines', () => {
		const input = 'Header\n[ ] Buy milk\n[x] Ship release\n- [X] Nested bullet todo';
		const parsed = parseTodoLines(input);

		expect(parsed).toEqual([
			{ kind: 'text', lineIndex: 0, text: 'Header' },
			{ kind: 'todo', lineIndex: 1, checked: false, prefix: '', body: 'Buy milk' },
			{ kind: 'todo', lineIndex: 2, checked: true, prefix: '', body: 'Ship release' },
			{ kind: 'todo', lineIndex: 3, checked: true, prefix: '- ', body: 'Nested bullet todo' },
		]);
	});

	it('parses lines separated by <br>, <br/>, and <br /> tags', () => {
		const input = '[ ] First<br>[x] Second<br/>Plain<BR />* [ ] Third';
		const parsed = parseTodoLines(input);

		expect(parsed).toEqual([
			{ kind: 'todo', lineIndex: 0, checked: false, prefix: '', body: 'First' },
			{ kind: 'todo', lineIndex: 1, checked: true, prefix: '', body: 'Second' },
			{ kind: 'text', lineIndex: 2, text: 'Plain' },
			{ kind: 'todo', lineIndex: 3, checked: false, prefix: '* ', body: 'Third' },
		]);
	});

	it('handles empty checkbox body and non-matching bracket text', () => {
		const parsed = parseTodoLines('[ ]\n[x]\n[not a todo]\n[ ]NoSpace');
		expect(parsed).toEqual([
			{ kind: 'todo', lineIndex: 0, checked: false, prefix: '', body: '' },
			{ kind: 'todo', lineIndex: 1, checked: true, prefix: '', body: '' },
			{ kind: 'text', lineIndex: 2, text: '[not a todo]' },
			{ kind: 'text', lineIndex: 3, text: '[ ]NoSpace' },
		]);
	});
});

describe('hasTodoLines', () => {
	it('returns true when at least one todo line is present', () => {
		expect(hasTodoLines('[ ] Task')).toBe(true);
		expect(hasTodoLines('Intro<br>+ [X] Done')).toBe(true);
		expect(hasTodoLines('Line 1\r\n  - [x] Indented')).toBe(true);
	});

	it('returns false when no todo lines exist', () => {
		expect(hasTodoLines('')).toBe(false);
		expect(hasTodoLines('Just plain text')).toBe(false);
		expect(hasTodoLines('Text with [ ] in the middle')).toBe(false);
		expect(hasTodoLines('[a] invalid marker')).toBe(false);
	});
});

describe('toggleTodoLine', () => {
	it('toggles unchecked to checked and checked (x or X) to unchecked while preserving separators and formatting', () => {
		const input = 'Title<br>  - [ ] Task A<br/>[X] Task B\n[x] Task C';
		const t1 = toggleTodoLine(input, 1);
		expect(t1).toBe('Title<br>  - [x] Task A<br/>[X] Task B\n[x] Task C');

		const t2 = toggleTodoLine(t1, 2);
		expect(t2).toBe('Title<br>  - [x] Task A<br/>[ ] Task B\n[x] Task C');

		const t3 = toggleTodoLine(t2, 3);
		expect(t3).toBe('Title<br>  - [x] Task A<br/>[ ] Task B\n[ ] Task C');
	});

	it('toggles empty-body todos cleanly', () => {
		expect(toggleTodoLine('[ ]', 0)).toBe('[x]');
		expect(toggleTodoLine('[x]', 0)).toBe('[ ]');
	});

	it('returns original text for invalid, out-of-range, or non-todo indices', () => {
		const input = 'Plain\n[ ] Task';
		expect(toggleTodoLine(input, -1)).toBe(input);
		expect(toggleTodoLine(input, 1.5)).toBe(input);
		expect(toggleTodoLine(input, 5)).toBe(input);
		expect(toggleTodoLine(input, 0)).toBe(input);
	});
});
