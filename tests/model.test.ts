import { describe, expect, it } from 'bun:test';
import {
	cloneFloating,
	cloneLinks,
	cloneTree,
	computeDocLineNumbers,
	countDescendants,
	createFloatingNode,
	createNode,
	parseDoc,
	parseFragment,
	reuseDocIds,
	reuseIds,
	serializeDoc,
	toMarkdownList,
} from '../src/model';

describe('parseDoc and serializeDoc round-trip', () => {
	it('parses and serializes a single root with nested children', () => {
		const md = [
			'---',
			'mindmap-plugin: basic',
			'---',
			'',
			'# Central topic',
			'',
			'- Branch A',
			'\t- Sub A1',
			'\t- Sub A2',
			'- Branch B',
			'',
		].join('\n');

		const doc = parseDoc(md, 'Fallback');
		expect(doc.frontmatter).toBe('---\nmindmap-plugin: basic\n---');
		expect(doc.roots).toHaveLength(1);
		expect(doc.roots[0].text).toBe('Central topic');
		expect(doc.roots[0].children).toHaveLength(2);
		expect(doc.roots[0].children[0].children.map((c) => c.text)).toEqual(['Sub A1', 'Sub A2']);
		expect(serializeDoc(doc)).toBe(md);
	});

	it('round-trips multiple roots, pos, size, floating cards, links with labels/escapes/bend, and extra content', () => {
		const md = [
			'---',
			'mindmap-plugin: basic',
			'---',
			'',
			'# Root One <!-- mm:id=r1 pos=120,-45 size=l -->',
			'',
			'- Alpha <!-- mm:id=a1 size=s -->',
			'\t- Nested',
			'',
			'# Root Two <!-- mm:pos=400,200 -->',
			'',
			'- Beta <!-- mm:id=b1 -->',
			'',
			'## Floating',
			'',
			'- ![[diagram.png]] <!-- mm:id=f1 pos=620,-180 size=l -->',
			'- Note card <!-- mm:id=f2 pos=10,20 -->',
			'',
			'Some trailing paragraph.',
			'',
			'<!-- mm:links',
			'r1 -> f1 : "quote \\"here\\" \\\\ slash" @bend=120,-40',
			'a1 -> b1',
			'-->',
			'',
		].join('\n');

		const doc = parseDoc(md, 'Fallback');
		expect(doc.roots).toHaveLength(2);
		expect(doc.roots[0].stableId).toBe('r1');
		expect(doc.roots[0].pos).toEqual({ x: 120, y: -45 });
		expect(doc.roots[0].size).toBe('l');
		expect(doc.roots[0].children[0].stableId).toBe('a1');
		expect(doc.roots[0].children[0].size).toBe('s');
		expect(doc.roots[1].pos).toEqual({ x: 400, y: 200 });

		expect(doc.floating).toHaveLength(2);
		expect(doc.floating[0]).toMatchObject({
			stableId: 'f1',
			text: '![[diagram.png]]',
			x: 620,
			y: -180,
			size: 'l',
		});

		expect(doc.links).toHaveLength(2);
		expect(doc.links[0]).toMatchObject({
			from: 'r1',
			to: 'f1',
			label: 'quote "here" \\ slash',
			bend: { dx: 120, dy: -40 },
		});
		expect(doc.links[1]).toMatchObject({ from: 'a1', to: 'b1' });
		expect(doc.extra).toBe('Some trailing paragraph.');

		expect(serializeDoc(doc)).toBe(md);
	});

	it('uses fallbackTitle when no H1 exists and drops unreferenced stableIds on serialization', () => {
		const md = '- Item one <!-- mm:id=unused1 -->\n- Item two\n';
		const doc = parseDoc(md, 'My Fallback');
		expect(doc.roots).toHaveLength(1);
		expect(doc.roots[0].text).toBe('My Fallback');
		expect(doc.roots[0].children[0].stableId).toBe('unused1');

		const out = serializeDoc(doc);
		expect(out).toBe('# My Fallback\n\n- Item one\n- Item two\n');
	});

	it('supports single-line mm:links block outside code fences', () => {
		const md = [
			'# Root <!-- mm:id=r1 -->',
			'',
			'- Child <!-- mm:id=c1 -->',
			'',
			'<!-- mm:links r1 -> c1 : "inline" -->',
			'',
		].join('\n');

		const doc = parseDoc(md, 'Fallback');
		expect(doc.links).toHaveLength(1);
		expect(doc.links[0]).toMatchObject({ from: 'r1', to: 'c1', label: 'inline' });
	});
});

describe('fenced code block awareness in parseDoc', () => {
	it('ignores headings, lists, ## Floating, and mm:links inside backtick fences', () => {
		const codeBlock = [
			'```markdown',
			'# Fake H1',
			'- Fake bullet',
			'## Floating',
			'- Fake floating <!-- mm:id=f9 pos=1,2 -->',
			'<!-- mm:links',
			'a1 -> b1 : "fake link"',
			'-->',
			'```',
		].join('\n');

		const md = ['# Real Root <!-- mm:id=r1 -->', '', '- Real child <!-- mm:id=c1 -->', '', codeBlock, ''].join('\n');
		const doc = parseDoc(md, 'Fallback');

		expect(doc.roots).toHaveLength(1);
		expect(doc.roots[0].text).toBe('Real Root');
		expect(doc.roots[0].children.map((c) => c.text)).toEqual(['Real child']);
		expect(doc.floating).toHaveLength(0);
		expect(doc.links).toHaveLength(0);
		expect(doc.extra).toBe(codeBlock);

		const reserialized = serializeDoc(doc);
		const reparsed = parseDoc(reserialized, 'Fallback');
		expect(reparsed.roots).toHaveLength(1);
		expect(reparsed.floating).toHaveLength(0);
		expect(reparsed.links).toHaveLength(0);
		expect(reparsed.extra).toBe(codeBlock);
	});

	it('tracks tilde fences and fence lengths >= 4 properly', () => {
		const codeBlock = [
			'~~~~md',
			'~~~',
			'# Still inside 4-tilde fence',
			'<!-- mm:links',
			'x -> y',
			'-->',
			'~~~~',
		].join('\n');

		const md = [
			'# Root <!-- mm:id=r1 -->',
			'',
			'- Child <!-- mm:id=c1 -->',
			'',
			codeBlock,
			'',
			'<!-- mm:links',
			'r1 -> c1 : "real"',
			'-->',
			'',
		].join('\n');

		const doc = parseDoc(md, 'Fallback');
		expect(doc.roots).toHaveLength(1);
		expect(doc.extra).toBe(codeBlock);
		expect(doc.links).toHaveLength(1);
		expect(doc.links[0]).toMatchObject({ from: 'r1', to: 'c1', label: 'real' });
	});
});

describe('unknown mm: metadata preservation', () => {
	it('preserves unknown metadata tokens on roots, children, and floating nodes across round-trip', () => {
		const md = [
			'# Root <!-- mm:id=r1 pos=10,20 color=blue tag="my tag" -->',
			'',
			'- Child <!-- mm:size=l color=red collapsed=true -->',
			'',
			'## Floating',
			'',
			'- Float <!-- mm:id=f1 pos=50,60 pinned=1 -->',
			'',
			'<!-- mm:links',
			'r1 -> f1',
			'-->',
			'',
		].join('\n');

		const doc = parseDoc(md, 'Fallback');
		expect(doc.roots[0].extraMeta).toBe('color=blue tag="my tag"');
		expect(doc.roots[0].children[0].size).toBe('l');
		expect(doc.roots[0].children[0].extraMeta).toBe('color=red collapsed=true');
		expect(doc.floating[0].extraMeta).toBe('pinned=1');

		expect(serializeDoc(doc)).toBe(md);
	});

	it('preserves extraMeta when cloning trees and floating nodes', () => {
		const node = createNode('Item', 's1', { x: 1, y: 2 }, 's', 'color=green');
		const cloned = cloneTree(node);
		expect(cloned.extraMeta).toBe('color=green');
		expect(cloned).not.toBe(node);

		const float = createFloatingNode('F', 10, 20, 'f1', 'l', 'custom=1');
		const clonedFloats = cloneFloating([float]);
		expect(clonedFloats[0].extraMeta).toBe('custom=1');
		expect(clonedFloats[0]).not.toBe(float);
	});
});

describe('reuseIds and reuseDocIds', () => {
	it('preserves id and collapsed state when inserting a bullet at the top', () => {
		const prev = parseDoc('# Root\n\n- Alpha\n\t- A1\n- Beta\n\t- B1\n', 'Fallback');
		prev.roots[0].children[0].collapsed = true;
		prev.roots[0].children[1].collapsed = false;
		const alphaId = prev.roots[0].children[0].id;
		const alphaChildId = prev.roots[0].children[0].children[0].id;
		const betaId = prev.roots[0].children[1].id;

		const next = parseDoc('# Root\n\n- Inserted\n- Alpha\n\t- A1\n- Beta\n\t- B1\n', 'Fallback');
		reuseDocIds(prev, next);

		expect(next.roots[0].children[0].id).not.toBe(alphaId);
		expect(next.roots[0].children[0].collapsed).toBe(false);
		expect(next.roots[0].children[1].id).toBe(alphaId);
		expect(next.roots[0].children[1].collapsed).toBe(true);
		expect(next.roots[0].children[1].children[0].id).toBe(alphaChildId);
		expect(next.roots[0].children[2].id).toBe(betaId);
		expect(next.roots[0].children[2].collapsed).toBe(false);
	});

	it('matches by stableId even when text changes and siblings are reordered', () => {
		const prev = parseDoc(
			'# Root\n\n- First <!-- mm:id=n1 -->\n- Second <!-- mm:id=n2 -->\n',
			'Fallback',
		);
		prev.roots[0].children[0].collapsed = true;
		const firstId = prev.roots[0].children[0].id;
		const secondId = prev.roots[0].children[1].id;

		const next = parseDoc(
			'# Root\n\n- Second renamed <!-- mm:id=n2 -->\n- First renamed <!-- mm:id=n1 -->\n',
			'Fallback',
		);
		reuseDocIds(prev, next);

		expect(next.roots[0].children[0].id).toBe(secondId);
		expect(next.roots[0].children[0].collapsed).toBe(false);
		expect(next.roots[0].children[1].id).toBe(firstId);
		expect(next.roots[0].children[1].collapsed).toBe(true);
	});

	it('preserves ids on remaining bullets when deleting a middle bullet', () => {
		const prev = parseDoc('# Root\n\n- One\n- Two\n- Three\n', 'Fallback');
		prev.roots[0].children[2].collapsed = true;
		const oneId = prev.roots[0].children[0].id;
		const threeId = prev.roots[0].children[2].id;

		const next = parseDoc('# Root\n\n- One\n- Three\n', 'Fallback');
		reuseIds(prev.roots[0], next.roots[0]);

		expect(next.roots[0].children[0].id).toBe(oneId);
		expect(next.roots[0].children[1].id).toBe(threeId);
		expect(next.roots[0].children[1].collapsed).toBe(true);
	});

	it('reconciles reordered roots and multiple links between the same from->to pair', () => {
		const prev = parseDoc(
			[
				'# Root A <!-- mm:id=ra -->',
				'',
				'# Root B <!-- mm:id=rb -->',
				'',
				'<!-- mm:links',
				'ra -> rb : "first"',
				'ra -> rb : "second"',
				'ra -> rb',
				'-->',
				'',
			].join('\n'),
			'Fallback',
		);
		const rootAId = prev.roots[0].id;
		const rootBId = prev.roots[1].id;
		const linkFirstId = prev.links[0].id;
		const linkSecondId = prev.links[1].id;
		const linkPlainId = prev.links[2].id;

		const next = parseDoc(
			[
				'# Root B <!-- mm:id=rb -->',
				'',
				'# Root A <!-- mm:id=ra -->',
				'',
				'<!-- mm:links',
				'ra -> rb : "second"',
				'ra -> rb : "renamed"',
				'ra -> rb : "first"',
				'-->',
				'',
			].join('\n'),
			'Fallback',
		);
		reuseDocIds(prev, next);

		expect(next.roots[0].id).toBe(rootBId);
		expect(next.roots[1].id).toBe(rootAId);
		expect(next.links[0].id).toBe(linkSecondId);
		expect(next.links[1].id).toBe(linkPlainId);
		expect(next.links[2].id).toBe(linkFirstId);
		expect(new Set(next.links.map((l) => l.id)).size).toBe(3);
	});
});

describe('helper utilities', () => {
	it('parseFragment handles markdown lists, numbered items, headings, and plain lines', () => {
		const nodes = parseFragment(
			[
				'- Parent',
				'  - Child 1',
				'  2. Child 2',
				'## Heading line',
				'Plain line',
			].join('\n'),
		);

		expect(nodes).toHaveLength(3);
		expect(nodes[0].text).toBe('Parent');
		expect(nodes[0].children.map((c) => c.text)).toEqual(['Child 1', 'Child 2']);
		expect(nodes[1].text).toBe('Heading line');
		expect(nodes[2].text).toBe('Plain line');
	});

	it('cloneTree and cloneLinks deep-clone nested structures', () => {
		const root = createNode('Root', 'r1', { x: 5, y: 10 }, 'l');
		root.collapsed = true;
		root.children.push(createNode('Child'));
		const copy = cloneTree(root);

		expect(copy).toEqual(root);
		expect(copy).not.toBe(root);
		expect(copy.pos).not.toBe(root.pos);
		expect(copy.children[0]).not.toBe(root.children[0]);

		const links = [{ id: 'l1', from: 'a', to: 'b', label: 'x', bend: { dx: 10, dy: 20 } }];
		const copiedLinks = cloneLinks(links);
		expect(copiedLinks).toEqual(links);
		expect(copiedLinks[0]).not.toBe(links[0]);
		expect(copiedLinks[0].bend).not.toBe(links[0].bend);
	});

	it('countDescendants counts all nested nodes recursively', () => {
		const root = createNode('Root');
		const a = createNode('A');
		const b = createNode('B');
		a.children.push(createNode('A1'), createNode('A2'));
		root.children.push(a, b);

		expect(countDescendants(root)).toBe(4);
		expect(countDescendants(a)).toBe(2);
		expect(countDescendants(b)).toBe(0);
	});

	it('toMarkdownList respects depth and usedIds filtering', () => {
		const a = createNode('A', 'idA', undefined, 's', 'k=v');
		const a1 = createNode('A1', 'idA1');
		a.children.push(a1);

		const allIds = toMarkdownList([a], 1);
		expect(allIds).toBe('\t- A <!-- mm:id=idA size=s k=v -->\n\t\t- A1 <!-- mm:id=idA1 -->');

		const filtered = toMarkdownList([a], 0, new Set(['idA1']));
		expect(filtered).toBe('- A <!-- mm:size=s k=v -->\n\t- A1 <!-- mm:id=idA1 -->');
	});
});

describe('computeDocLineNumbers', () => {
	it('matches the exact 1-based line in serializeDoc for a rich MindDoc', () => {
		const md = [
			'---',
			'mindmap-plugin: basic',
			'tags:',
			'  - test',
			'---',
			'',
			'# Root One <!-- mm:id=r1 pos=120,-45 size=l -->',
			'',
			'- Alpha <!-- mm:id=a1 size=s -->',
			'\t- Nested A1',
			'\t\t- Deep A1a',
			'\t- Nested A2',
			'- Beta <!-- mm:id=b1 -->',
			'',
			'# Root Two',
			'',
			'# Root Three <!-- mm:pos=400,200 -->',
			'',
			'- Gamma <!-- mm:id=g1 -->',
			'',
			'## Floating',
			'',
			'- ![[diagram.png]] <!-- mm:id=f1 pos=620,-180 size=l -->',
			'- Note card <!-- mm:id=f2 pos=10,20 -->',
			'',
			'First extra line.',
			'',
			'Second extra paragraph.',
			'',
			'<!-- mm:links',
			'r1 -> f1 : "quote \\"here\\" \\\\ slash" @bend=120,-40',
			'a1 -> b1',
			'g1 -> f2 : "cross"',
			'-->',
			'',
		].join('\n');

		const doc = parseDoc(md, 'Fallback');
		const serialized = serializeDoc(doc);
		expect(serialized).toBe(md);

		const lines = serialized.split('\n');
		const lineMap = computeDocLineNumbers(doc);

		const lineAt = (id: string) => {
			const num = lineMap.get(id);
			expect(num).toBeDefined();
			return { num: num!, text: lines[num! - 1] };
		};

		// Roots & nested children
		const [root1, root2, root3] = doc.roots;
		const [alpha, beta] = root1.children;
		const [nestedA1, nestedA2] = alpha.children;
		const [deepA1a] = nestedA1.children;
		const [gamma] = root3.children;

		expect(lineAt(root1.id)).toEqual({ num: 7, text: '# Root One <!-- mm:id=r1 pos=120,-45 size=l -->' });
		expect(lineAt(alpha.id)).toEqual({ num: 9, text: '- Alpha <!-- mm:id=a1 size=s -->' });
		expect(lineAt(nestedA1.id)).toEqual({ num: 10, text: '\t- Nested A1' });
		expect(lineAt(deepA1a.id)).toEqual({ num: 11, text: '\t\t- Deep A1a' });
		expect(lineAt(nestedA2.id)).toEqual({ num: 12, text: '\t- Nested A2' });
		expect(lineAt(beta.id)).toEqual({ num: 13, text: '- Beta <!-- mm:id=b1 -->' });
		expect(lineAt(root2.id)).toEqual({ num: 15, text: '# Root Two' });
		expect(lineAt(root3.id)).toEqual({ num: 17, text: '# Root Three <!-- mm:pos=400,200 -->' });
		expect(lineAt(gamma.id)).toEqual({ num: 19, text: '- Gamma <!-- mm:id=g1 -->' });

		// Floating cards
		expect(lineAt(doc.floating[0].id)).toEqual({
			num: 23,
			text: '- ![[diagram.png]] <!-- mm:id=f1 pos=620,-180 size=l -->',
		});
		expect(lineAt(doc.floating[1].id)).toEqual({
			num: 24,
			text: '- Note card <!-- mm:id=f2 pos=10,20 -->',
		});

		// Links inside <!-- mm:links ... -->
		expect(lineAt(doc.links[0].id)).toEqual({
			num: 31,
			text: 'r1 -> f1 : "quote \\"here\\" \\\\ slash" @bend=120,-40',
		});
		expect(lineAt(doc.links[1].id)).toEqual({ num: 32, text: 'a1 -> b1' });
		expect(lineAt(doc.links[2].id)).toEqual({ num: 33, text: 'g1 -> f2 : "cross"' });

		// Every single entity is present and nothing extra
		expect(lineMap.size).toBe(9 + 2 + 3);
	});

	it('handles minimal docs without frontmatter, extra, floating, or links, and empty roots', () => {
		const simple = parseDoc('# Only Root\n\n- Child\n', 'Fallback');
		const simpleLines = serializeDoc(simple).split('\n');
		const simpleMap = computeDocLineNumbers(simple);
		expect(simpleMap.get(simple.roots[0].id)).toBe(1);
		expect(simpleLines[simpleMap.get(simple.roots[0].id)! - 1]).toBe('# Only Root');
		expect(simpleMap.get(simple.roots[0].children[0].id)).toBe(3);
		expect(simpleLines[simpleMap.get(simple.roots[0].children[0].id)! - 1]).toBe('- Child');

		const emptyRootsDoc = {
			frontmatter: '',
			roots: [],
			floating: [createFloatingNode('Lonely float', 10, 20, 'f1')],
			links: [{ id: 'l1', from: 'f1', to: 'f1' }],
			extra: '',
		};
		const emptyLines = serializeDoc(emptyRootsDoc).split('\n');
		const emptyMap = computeDocLineNumbers(emptyRootsDoc);
		expect(emptyLines[emptyMap.get(emptyRootsDoc.floating[0].id)! - 1]).toBe(
			'- Lonely float <!-- mm:id=f1 pos=10,20 -->',
		);
		expect(emptyLines[emptyMap.get('l1')! - 1]).toBe('f1 -> f1');
	});
});
