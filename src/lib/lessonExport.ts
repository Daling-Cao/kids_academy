// Exports a project (article lesson) as an Obsidian-style note: one Markdown
// file plus an images/ folder (and files/ for linked uploads such as .sb3).
//
// The Markdown follows the format the interactive lesson builder reads:
// `# Title`, intro, one `## Chapter` per segment, and all quizzes at the end
// as bold numbered questions with A.–D. options plus a foldable solutions
// callout. So an exported lesson can be turned into an interactive version
// without editing the note first.

import crypto from 'crypto';
import path from 'path';
import TurndownService from 'turndown';
import type { Quiz } from '../types';

// Reads a file from the public uploads folder by its bare file name; returns
// null when it does not exist. Only ever called with a path.basename().
export type UploadReader = (fileName: string) => Buffer | null;

export interface ExportFile {
    path: string; // relative to the lesson folder, forward slashes
    data: Buffer;
}

export interface LessonExport {
    folderName: string;
    markdownName: string;
    files: ExportFile[]; // the .md first, then images/ and files/
    warnings: string[];
}

interface ExportSegment {
    title?: string | null;
    content?: string | null;
    quizzes?: Quiz[] | string | null;
    isPublished?: boolean | number;
}

export interface ExportProject {
    id: number;
    title: string;
    description?: string | null;
    coverImage?: string | null;
    scratchFileUrl?: string | null;
    scratchProjectId?: string | null;
    finalScratchFileUrl?: string | null;
    finalScratchProjectId?: string | null;
    homeworkInstructions?: string | null;
    assignmentInstructions?: string | null;
    buildingName?: string | null;
    tags?: string[] | string | null;
}

type Lang = 'de' | 'zh';

const LABELS: Record<Lang, Record<string, string>> = {
    de: {
        section: 'Abschnitt',
        quiz: 'Quiz',
        solutions: 'Hier klicken für die Lösungen',
        homework: 'Hausaufgabe',
        assignment: 'Aufgabe',
        scratch: 'Scratch-Projekt',
        finalScratch: 'Fertiges Scratch-Projekt',
        scratchFile: 'Scratch-Datei',
        finalScratchFile: 'Fertige Scratch-Datei',
    },
    zh: {
        section: '第 {n} 部分',
        quiz: '小测验',
        solutions: '点击查看答案',
        homework: '作业',
        assignment: '任务',
        scratch: 'Scratch 项目',
        finalScratch: '完成版 Scratch 项目',
        scratchFile: 'Scratch 文件',
        finalScratchFile: '完成版 Scratch 文件',
    },
};

const IMAGE_MIME_EXT: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
};

// True when the classroom actually shows an interactive version: an existing
// 'lesson' widget is attached and the display mode is not article-only.
export function hasActiveInteractiveVersion(
    project: { interactiveWidgetId?: number | null; lessonDisplay?: string | null },
    lessonWidgetIds: ReadonlySet<number>,
): boolean {
    const id = Number(project.interactiveWidgetId);
    return Number.isInteger(id) && id > 0 && lessonWidgetIds.has(id) && project.lessonDisplay !== 'article';
}

// Windows/macOS/Linux-safe file or folder name.
export function safeFileName(name: string, fallback = 'Lektion'): string {
    const cleaned = (name || '')
        .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[. ]+$/, '')
        .slice(0, 80)
        .trim();
    return cleaned || fallback;
}

function detectLang(text: string): Lang {
    const cjk = (text.match(/[一-鿿]/g) || []).length;
    const latin = (text.match(/[A-Za-zÄÖÜäöüß]/g) || []).length;
    return cjk > 20 && cjk * 3 > latin ? 'zh' : 'de';
}

function parseQuizzes(raw: ExportSegment['quizzes']): Quiz[] {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }
    return [];
}

// Collects pictures and linked uploads, giving each a stable unique name.
class AssetCollector {
    private byKey = new Map<string, string>();
    private usedNames = new Set<string>();
    readonly files: ExportFile[] = [];
    readonly warnings: string[] = [];
    private counter = 0;

    constructor(private readUpload: UploadReader) {}

    private uniqueName(folder: string, base: string): string {
        const ext = path.extname(base);
        const stem = base.slice(0, base.length - ext.length) || 'datei';
        let name = base;
        let i = 2;
        while (this.usedNames.has(`${folder}/${name}`.toLowerCase())) {
            name = `${stem}-${i++}${ext}`;
        }
        this.usedNames.add(`${folder}/${name}`.toLowerCase());
        return name;
    }

    // Returns the relative path to use in the note, or null to keep `src`.
    add(src: string, folder: 'images' | 'files', preferredName?: string): string | null {
        const value = (src || '').trim();
        if (!value) return null;

        const dataMatch = /^data:([\w/+.-]+);base64,([\s\S]*)$/i.exec(value);
        if (dataMatch) {
            const mime = dataMatch[1].toLowerCase();
            const data = Buffer.from(dataMatch[2].replace(/\s+/g, ''), 'base64');
            const key = 'data:' + crypto.createHash('sha1').update(data).digest('hex');
            const known = this.byKey.get(key);
            if (known) return known;
            const ext = IMAGE_MIME_EXT[mime] || '.bin';
            const base = preferredName ? preferredName + ext : `bild-${String(++this.counter).padStart(2, '0')}${ext}`;
            const rel = `${folder}/${this.uniqueName(folder, base)}`;
            this.files.push({ path: rel, data });
            this.byKey.set(key, rel);
            return rel;
        }

        const uploadName = uploadFileName(value);
        if (!uploadName) {
            // External links stay as they are; anything else cannot be resolved.
            if (folder === 'images' && !/^https?:\/\//i.test(value)) this.warnings.push(`Bild ohne gültige Adresse: ${value}`);
            return null;
        }

        const key = 'upload:' + uploadName;
        const known = this.byKey.get(key);
        if (known) return known;
        const data = this.readUpload(uploadName);
        if (!data) {
            this.warnings.push(`Datei nicht gefunden: ${value}`);
            return null;
        }
        const ext = path.extname(uploadName);
        // Uploads are stored under random numeric names; pictures get readable
        // ones, other files (e.g. .sb3) keep theirs unless named by the caller.
        const base = preferredName
            ? preferredName + ext
            : folder === 'images' ? `bild-${String(++this.counter).padStart(2, '0')}${ext}` : uploadName;
        const rel = `${folder}/${this.uniqueName(folder, base)}`;
        this.files.push({ path: rel, data });
        this.byKey.set(key, rel);
        return rel;
    }
}

// "/uploads/123.png", "uploads/123.png" or "https://host/uploads/123.png"
// → "123.png". Anything else → null.
function uploadFileName(src: string): string | null {
    let pathname = src;
    if (/^https?:\/\//i.test(src)) {
        try {
            pathname = new URL(src).pathname;
        } catch {
            return null;
        }
    }
    pathname = pathname.split(/[?#]/)[0];
    const match = /^\/?uploads\/([^/]+)$/.exec(pathname);
    if (!match) return null;
    let name: string;
    try {
        name = decodeURIComponent(match[1]);
    } catch {
        name = match[1];
    }
    const base = path.basename(name);
    return base && base !== '.' && base !== '..' ? base : null;
}

function nodeClass(node: any): string {
    return (node.getAttribute && node.getAttribute('class')) || '';
}

function indentOf(node: any): number {
    const m = /ql-indent-(\d+)/.exec(nodeClass(node));
    return m ? Number(m[1]) : 0;
}

function listKind(li: any): string {
    const kind = li.getAttribute && li.getAttribute('data-list');
    if (kind) return kind;
    return li.parentNode && li.parentNode.nodeName === 'OL' ? 'ordered' : 'bullet';
}

function previousElement(node: any): any {
    let sib = node.previousSibling;
    while (sib && sib.nodeType !== 1) sib = sib.previousSibling;
    return sib;
}

function createTurndown(assets: AssetCollector): TurndownService {
    const td = new TurndownService({
        headingStyle: 'atx',
        codeBlockStyle: 'fenced',
        bulletListMarker: '-',
        emDelimiter: '*',
        strongDelimiter: '**',
        br: '',
    });

    // The builder and Obsidian don't need turndown's aggressive escaping
    // (it would leave "\_" and "\[" all over normal text). Only escape what
    // would otherwise change the structure of a line.
    td.escape = (text: string) =>
        text
            .replace(/^(\s*)(#{1,6}\s)/gm, '$1\\$2')
            .replace(/^(\s*)([-+*]\s)/gm, '$1\\$2')
            .replace(/^(\s*)(>)/gm, '$1\\$2')
            .replace(/^(\s*)(\d+)\.(\s)/gm, '$1$2\\.$3');

    // Content headings sit inside a chapter (`##`), so they become tabs.
    td.addRule('headings', {
        filter: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
        replacement: (content, node) => {
            const level = Number(node.nodeName.charAt(1));
            const hashes = level <= 2 ? '###' : '####';
            // Quill often wraps whole headings in <strong>; a heading is bold anyway.
            const text = content.replace(/\s*\n\s*/g, ' ').replace(/\*\*/g, '').trim();
            return text ? `\n\n${hashes} ${text}\n\n` : '';
        },
    });

    td.addRule('images', {
        filter: 'img',
        replacement: (_content, node: any) => {
            const src = node.getAttribute('src') || '';
            if (!src) return '';
            const alt = (node.getAttribute('alt') || '').replace(/[\[\]\n]/g, ' ').trim();
            const rel = assets.add(src, 'images') || src;
            return `![${alt}](${encodeMdPath(rel)})`;
        },
    });

    td.addRule('links', {
        filter: (node: any) => node.nodeName === 'A' && !!node.getAttribute('href'),
        replacement: (content, node: any) => {
            const href = (node.getAttribute('href') || '').trim();
            const text = content.trim();
            // Tool links only work inside the app.
            if (href.startsWith('/widget-open/')) return text;
            const rel = assets.add(href, 'files');
            const target = rel ? encodeMdPath(rel) : href;
            if (!text) return target;
            if (text === href) return `<${href}>`;
            return `[${text}](${target})`;
        },
    });

    td.addRule('strike', {
        filter: ['s', 'del', 'strike' as any],
        replacement: (content) => (content.trim() ? `~~${content}~~` : content),
    });

    td.addRule('underline', {
        filter: ['u'],
        replacement: (content) => content,
    });

    // Quill 2 writes every list as <ol> with data-list="bullet|ordered|checked|
    // unchecked", and nests by class="ql-indent-N" instead of real nesting.
    td.addRule('listItems', {
        filter: 'li',
        replacement: (content, node: any) => {
            const indent = indentOf(node);
            const kind = listKind(node);
            let prefix = '- ';
            if (kind === 'ordered') {
                let n = 1;
                for (let sib = previousElement(node); sib; sib = previousElement(sib)) {
                    const sibIndent = indentOf(sib);
                    if (sibIndent < indent) break;
                    if (sibIndent > indent) continue;
                    if (listKind(sib) !== 'ordered') break;
                    n++;
                }
                prefix = `${n}. `;
            } else if (kind === 'checked') {
                prefix = '- [x] ';
            } else if (kind === 'unchecked') {
                prefix = '- [ ] ';
            }
            const pad = '    '.repeat(indent);
            const body = content
                .replace(/^\n+/, '')
                .replace(/\n+$/, '')
                .replace(/\n/g, '\n' + pad + ' '.repeat(prefix.length));
            const isLast = !node.nextSibling;
            return pad + prefix + body + (isLast ? '' : '\n');
        },
    });

    // Quill 1 code blocks: <pre class="ql-syntax">text</pre> (no <code> inside).
    // Quill 2 code blocks are rewritten to <pre><code> in htmlToMd.
    td.addRule('plainPre', {
        filter: (node: any) => node.nodeName === 'PRE' && !node.querySelector('code'),
        replacement: (_content, node: any) => {
            const text = (node.textContent || '').replace(/ /g, ' ').replace(/\n+$/, '');
            return `\n\n\`\`\`\n${text}\n\`\`\`\n\n`;
        },
    });

    // Tables: first row is the header (Quill tables have no <th>).
    td.addRule('tables', {
        filter: 'table',
        replacement: (_content, node: any) => {
            const rows: string[][] = [];
            Array.from(node.querySelectorAll("tr") as ArrayLike<any>).forEach((tr: any) => {
                const cells: string[] = [];
                Array.from(tr.childNodes as ArrayLike<any>).forEach((cell: any) => {
                    if (cell.nodeName !== 'TD' && cell.nodeName !== 'TH') return;
                    const md = td.turndown(cell.innerHTML || '')
                        .replace(/ /g, ' ')
                        .trim()
                        .replace(/\n+/g, '<br>')
                        .replace(/\|/g, '\\|');
                    cells.push(md);
                });
                if (cells.length) rows.push(cells);
            });
            if (!rows.length) return '';
            const width = Math.max(...rows.map(r => r.length));
            const line = (r: string[]) => '| ' + Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ') + ' |';
            const out = [line(rows[0]), '|' + ' --- |'.repeat(width), ...rows.slice(1).map(line)];
            return `\n\n${out.join('\n')}\n\n`;
        },
    });

    td.remove(['colgroup', 'col', 'script', 'style'] as any);
    return td;
}

function encodeMdPath(rel: string): string {
    // Spaces and parentheses would break ![](…); everything else stays readable.
    return rel.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function tidy(md: string): string {
    return md
        .replace(/ /g, ' ')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// Quill 2 code blocks are <div class="ql-code-block-container"> with one
// <div class="ql-code-block"> per line. Turndown only keeps whitespace inside
// <pre>, so turn them into <pre><code> first (indentation matters in code).
const QUILL_CODE_CONTAINER = /<div[^>]*class="[^"]*\bql-code-block-container\b[^"]*"[^>]*>((?:\s*<div[^>]*class="[^"]*\bql-code-block\b[^"]*"[^>]*>[\s\S]*?<\/div>)*)\s*<\/div>/g;
const QUILL_CODE_LINE = /<div[^>]*class="[^"]*\bql-code-block\b[^"]*"[^>]*>([\s\S]*?)<\/div>/g;

function quillCodeToPre(html: string): string {
    return html.replace(QUILL_CODE_CONTAINER, (_m, inner: string) => {
        const lines = [...inner.matchAll(QUILL_CODE_LINE)].map(m => m[1].replace(/<br\s*\/?>/gi, ''));
        return `<pre><code>${lines.join('\n')}</code></pre>`;
    });
}

function htmlToMd(td: TurndownService, html: string | null | undefined): string {
    if (!html || !html.trim()) return '';
    return tidy(td.turndown(quillCodeToPre(html)));
}

// Single-line Markdown for quiz questions/options/explanations.
function inlineMd(td: TurndownService, html: string | null | undefined): string {
    return htmlToMd(td, html).replace(/\s*\n+\s*/g, ' ').trim();
}

function scratchUrl(id: string | null | undefined): string | null {
    const v = (id || '').trim();
    if (!v) return null;
    if (/^\d+$/.test(v)) return `https://scratch.mit.edu/projects/${v}`;
    if (/^https?:\/\//i.test(v)) return v;
    return null;
}

function yamlString(v: string): string {
    return JSON.stringify(v);
}

export function buildLessonExport(project: ExportProject, segments: ExportSegment[], readUpload: UploadReader): LessonExport {
    const assets = new AssetCollector(readUpload);
    const td = createTurndown(assets);

    const allText = [project.title, project.description, ...segments.map(s => `${s.title || ''} ${s.content || ''}`)]
        .join(' ')
        .replace(/<[^>]+>|data:[^"')\s]+/g, ' ');
    const lang = detectLang(allText);
    const L = LABELS[lang];

    const title = (project.title || '').trim() || `Lektion ${project.id}`;
    const out: string[] = [];

    const tags = Array.isArray(project.tags) ? project.tags : [];
    out.push('---');
    out.push(`title: ${yamlString(title)}`);
    out.push(`lang: ${lang}`);
    if (project.buildingName) out.push(`building: ${yamlString(project.buildingName)}`);
    if (tags.length) out.push(`tags: [${tags.map(t => yamlString(String(t))).join(', ')}]`);
    out.push('---', '');
    out.push(`# ${title}`, '');

    if (project.coverImage) {
        const rel = assets.add(project.coverImage, 'images', 'cover');
        out.push(`![](${encodeMdPath(rel || project.coverImage)})`, '');
    }

    const description = (project.description || '').trim();
    if (description) {
        // Descriptions are plain text in the editor, but may contain HTML.
        out.push(/<[a-z][\s\S]*>/i.test(description) ? htmlToMd(td, description) : description, '');
    }

    const links: string[] = [];
    const sc = scratchUrl(project.scratchProjectId);
    if (sc) links.push(`[${L.scratch}](${sc})`);
    const finalSc = scratchUrl(project.finalScratchProjectId);
    if (finalSc) links.push(`[${L.finalScratch}](${finalSc})`);
    for (const [url, label, name] of [[project.scratchFileUrl, L.scratchFile, 'projekt-start'], [project.finalScratchFileUrl, L.finalScratchFile, 'projekt-fertig']] as const) {
        if (!url) continue;
        const rel = assets.add(url, 'files', name);
        links.push(`[${label}](${rel ? encodeMdPath(rel) : url})`);
    }
    if (links.length) out.push(links.map(l => `- ${l}`).join('\n'), '');

    const quizzes: Quiz[] = [];
    segments.forEach((seg, index) => {
        const heading = (seg.title || '').trim() || L.section.replace('{n}', String(index + 1)) + (lang === 'de' ? ` ${index + 1}` : '');
        const body = htmlToMd(td, seg.content);
        quizzes.push(...parseQuizzes(seg.quizzes));
        if (!body && !(seg.title || '').trim()) return;
        out.push(`## ${heading.replace(/\s*\n\s*/g, ' ')}`, '');
        if (body) out.push(body, '');
    });

    const homework = htmlToMd(td, project.homeworkInstructions);
    if (homework) out.push(`## ${L.homework}`, '', homework, '');
    const assignment = htmlToMd(td, project.assignmentInstructions);
    if (assignment) out.push(`## ${L.assignment}`, '', assignment, '');

    if (quizzes.length) {
        out.push(`## ${L.quiz}`, '');
        const solutions: string[] = [];
        quizzes.forEach((q, qi) => {
            const n = qi + 1;
            const question = inlineMd(td, q.question) || `${L.quiz} ${n}`;
            out.push(`**${n}. ${question.replace(/\*\*/g, '')}**`);
            if (q.questionImage) {
                const rel = assets.add(q.questionImage, 'images');
                out.push(`![](${encodeMdPath(rel || q.questionImage)})`);
            }
            (q.options || []).forEach((opt, oi) => {
                const letter = String.fromCharCode(65 + oi);
                const parts = [inlineMd(td, opt)];
                const img = q.optionImages?.[oi];
                if (img) {
                    const rel = assets.add(img, 'images');
                    parts.push(`![](${encodeMdPath(rel || img)})`);
                }
                out.push(`${letter}. ${parts.filter(Boolean).join(' ')}`);
            });
            out.push('');

            const correct = q.isMultiSelect && Array.isArray(q.correctOptionIndices) && q.correctOptionIndices.length
                ? q.correctOptionIndices
                : [typeof q.correctOptionIndex === 'number' ? q.correctOptionIndex : (q.correctOptionIndices?.[0] ?? 0)];
            const letters = [...new Set(correct)].sort((a, b) => a - b).map(i => String.fromCharCode(65 + i)).join(', ');
            const explanation = inlineMd(td, q.explanation);
            solutions.push(`> ${n}. **${letters}**${explanation ? ` — ${explanation}` : ''}`);
        });
        out.push(`> [!question]- ${L.solutions}`, ...solutions, '');
    }

    const markdown = tidy(out.join('\n')) + '\n';
    const folderName = safeFileName(title);
    const markdownName = `${folderName}.md`;

    return {
        folderName,
        markdownName,
        files: [{ path: markdownName, data: Buffer.from(markdown, 'utf8') }, ...assets.files],
        warnings: assets.warnings,
    };
}
