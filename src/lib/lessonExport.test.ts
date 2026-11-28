import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLessonExport, hasActiveInteractiveVersion, safeFileName } from './lessonExport.ts';

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const uploads: Record<string, Buffer> = {
    'cover.jpg': Buffer.from('cover'),
    'step.png': Buffer.from('step'),
    'game.sb3': Buffer.from('sb3'),
};
const read = (name: string) => uploads[name] ?? null;

function exportOf(content: string, extra: Record<string, unknown> = {}, quizzes: unknown[] = []) {
    return buildLessonExport(
        { id: 7, title: 'Hüpf: Spiel?', description: 'Wir bauen ein Spiel.', ...extra } as any,
        [{ title: 'Los geht’s', content, quizzes: JSON.stringify(quizzes) }],
        read,
    );
}

const md = (r: ReturnType<typeof exportOf>) => r.files[0].data.toString('utf8');

test('note structure: frontmatter, title, chapters', () => {
    const r = exportOf('<p>Hallo&nbsp;Welt</p>');
    const text = md(r);
    assert.match(text, /^---\ntitle: "Hüpf: Spiel\?"\nlang: de\n---\n\n# Hüpf: Spiel\?\n\nWir bauen ein Spiel\./);
    assert.match(text, /## Los geht’s\n\nHallo Welt/);
    assert.equal(r.folderName, 'Hüpf Spiel');
    assert.equal(r.markdownName, 'Hüpf Spiel.md');
});

test('images: base64 and /uploads become files in images/', () => {
    const r = exportOf(`<p><img src="data:image/png;base64,${PNG_1PX}"></p><p><img src="/uploads/step.png" alt="Schritt"></p><p><img src="data:image/png;base64,${PNG_1PX}"></p><p><img src="https://example.com/x.png"></p>`, { coverImage: '/uploads/cover.jpg' });
    const text = md(r);
    const paths = r.files.map(f => f.path);
    assert.deepEqual(paths, ['Hüpf Spiel.md', 'images/cover.jpg', 'images/bild-01.png', 'images/bild-02.png']);
    assert.match(text, /!\[\]\(images\/cover\.jpg\)/);
    assert.equal((text.match(/images\/bild-01\.png/g) || []).length, 2, 'duplicate data image is stored once');
    assert.match(text, /!\[Schritt\]\(images\/bild-02\.png\)/);
    assert.match(text, /!\[\]\(https:\/\/example\.com\/x\.png\)/);
    assert.deepEqual(r.warnings, []);
});

test('unresolvable relative picture: warned, path encoded', () => {
    const r = exportOf('<p><img src="Pasted image 1.png"></p>');
    assert.match(md(r), /!\[\]\(Pasted%20image%201\.png\)/);
    assert.deepEqual(r.warnings, ['Bild ohne gültige Adresse: Pasted image 1.png']);
});

test('missing upload is reported and the link kept', () => {
    const r = exportOf('<p><img src="/uploads/nope.png"></p>');
    assert.match(md(r), /!\[\]\(\/uploads\/nope\.png\)/);
    assert.deepEqual(r.warnings, ['Datei nicht gefunden: /uploads/nope.png']);
});

test('Quill 2 lists, checklists and indents', () => {
    const r = exportOf('<ol><li data-list="bullet">eins</li><li data-list="bullet" class="ql-indent-1">unter</li><li data-list="bullet">zwei</li></ol>'
        + '<ol><li data-list="ordered">a</li><li data-list="ordered">b</li><li data-list="ordered" class="ql-indent-1">b1</li><li data-list="ordered">c</li></ol>'
        + '<ol><li data-list="unchecked">tun</li><li data-list="checked">fertig</li></ol>');
    const text = md(r);
    assert.match(text, /- eins\n    - unter\n- zwei/);
    assert.match(text, /1\. a\n2\. b\n    1\. b1\n3\. c/);
    assert.match(text, /- \[ \] tun\n- \[x\] fertig/);
});

test('code blocks, headings, tables, links', () => {
    const r = exportOf('<h2>Tipp</h2><h3><strong>Fett</strong></h3><div class="ql-code-block-container"><div class="ql-code-block">wenn x</div><div class="ql-code-block">  dann y</div></div>'
        + '<table><tbody><tr><td><p>Block</p></td><td>Wirkung</td></tr><tr><td>gehe | 10</td><td><strong>läuft</strong></td></tr></tbody></table>'
        + '<p><a href="/widget-open/3">🔧 Rechner</a> und <a href="/uploads/game.sb3">Projekt</a> und <a href="https://scratch.mit.edu">Scratch</a></p>'
        + '<p>Schritt_1 [Taste] *nicht* fett</p>');
    const text = md(r);
    assert.match(text, /### Tipp\n\n#### Fett\n/);
    assert.match(text, /```\nwenn x\n  dann y\n```/);
    assert.match(text, /\| Block \| Wirkung \|\n\| --- \| --- \|\n\| gehe \\\| 10 \| \*\*läuft\*\* \|/);
    assert.match(text, /🔧 Rechner und \[Projekt\]\(files\/game\.sb3\) und \[Scratch\]\(https:\/\/scratch\.mit\.edu\)/);
    assert.match(text, /Schritt_1 \[Taste\] \*nicht\* fett/, 'no needless escaping');
    assert.ok(r.files.some(f => f.path === 'files/game.sb3'));
});

test('quizzes in the interactive-lesson format, multi-select letters', () => {
    const r = exportOf('<p>Text</p>', { scratchProjectId: '12345' }, [
        { question: '<p>Was ist 1+1?</p>', options: ['1', '2', '3'], correctOptionIndex: 1, explanation: '<p>Einfach <em>zählen</em>.</p>' },
        { question: 'Welche sind Farben?', options: ['Rot', 'Hund', 'Blau'], isMultiSelect: true, correctOptionIndices: [2, 0], questionImage: '/uploads/step.png' },
    ]);
    const text = md(r);
    assert.match(text, /\[Scratch-Projekt\]\(https:\/\/scratch\.mit\.edu\/projects\/12345\)/);
    assert.match(text, /## Quiz\n\n\*\*1\. Was ist 1\+1\?\*\*\nA\. 1\nB\. 2\nC\. 3\n\n\*\*2\. Welche sind Farben\?\*\*\n!\[\]\(images\/bild-01\.png\)\nA\. Rot\nB\. Hund\nC\. Blau/);
    assert.match(text, /> \[!question\]- Hier klicken für die Lösungen\n> 1\. \*\*B\*\* — Einfach \*zählen\*\.\n> 2\. \*\*A, C\*\*\n?$/);
});

test('Chinese lessons get Chinese labels', () => {
    const r = buildLessonExport(
        { id: 1, title: '跳跃游戏', description: '我们来做一个会跳的小猫游戏，学习重力和变量的使用方法。' } as any,
        [{ title: '', content: '<p>小猫需要跳起来再落下来，这就是重力的效果。我们用变量来记住速度。</p>', quizzes: [{ question: '重力?', options: ['是', '否'], correctOptionIndex: 0 }] }],
        read,
    );
    const text = r.files[0].data.toString('utf8');
    assert.match(text, /lang: zh/);
    assert.match(text, /## 第 1 部分/);
    assert.match(text, /## 小测验/);
    assert.match(text, /> \[!question\]- 点击查看答案/);
});

test('safeFileName strips characters that are invalid on Windows', () => {
    assert.equal(safeFileName('a/b\\c:d*e?"f"<g>|h. '), 'a b c d e f g h');
    assert.equal(safeFileName('   '), 'Lektion');
});

test('hasActiveInteractiveVersion: existing lesson widget and not article-only', () => {
    const ids = new Set([3]);
    assert.equal(hasActiveInteractiveVersion({ interactiveWidgetId: 3, lessonDisplay: 'both' }, ids), true);
    assert.equal(hasActiveInteractiveVersion({ interactiveWidgetId: 3, lessonDisplay: 'interactive' }, ids), true);
    assert.equal(hasActiveInteractiveVersion({ interactiveWidgetId: 3, lessonDisplay: 'article' }, ids), false);
    assert.equal(hasActiveInteractiveVersion({ interactiveWidgetId: 9, lessonDisplay: 'both' }, ids), false, 'deleted / tool widget');
    assert.equal(hasActiveInteractiveVersion({ interactiveWidgetId: null }, ids), false);
});
