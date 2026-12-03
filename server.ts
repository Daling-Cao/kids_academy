import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import { createServer as createViteServer } from 'vite';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import DOMPurify from 'isomorphic-dompurify';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import AdmZip from 'adm-zip';
import crypto from 'crypto';
import db from './src/db.ts';
import {
  HOMEWORK_ALLOWED_EXTENSIONS,
  HOMEWORK_MAX_FILE_BYTES,
  isAllowedHomeworkFile,
  runHomeworkTests,
} from './src/lib/homeworkTests.ts';
import { normalizeChecks } from './src/lib/homeworkChecks.ts';
import { buildLessonExport, hasActiveInteractiveVersion, safeFileName } from './src/lib/lessonExport.ts';
import {
  MAX_SEGMENT_QUIZZES,
  WRONG_TRIES_FOR_PENALTY,
  cleanAnswer,
  cleanQuestionKey,
  gradeAnswers,
  hasPenalty,
  revealAnswer,
  withoutAnswer,
  wrongPicks,
} from './src/lib/quizScoring.ts';
import { createLoginLimiter } from './src/lib/loginLimiter.ts';

// JWT secret — required in all environments
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is required. Set it in your .env file.');
  process.exit(1);
}

const AUTH_COOKIE_NAME = 'kids_academy_session';
const SESSION_DURATION_SECONDS = 3 * 60 * 60;
const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: process.env.NODE_ENV === 'production',
  maxAge: SESSION_DURATION_SECONDS * 1000,
  path: '/',
};

// ─── Multer config for image uploads ────────────────────────────────
const uploadsDir = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Reads one file from the public uploads folder for the lesson export.
function readUploadFile(fileName: string): Buffer | null {
  const full = path.resolve(uploadsDir, path.basename(fileName));
  if (!full.startsWith(uploadsDir + path.sep)) return null;
  try {
    return fs.statSync(full).isFile() ? fs.readFileSync(full) : null;
  } catch {
    return null;
  }
}

// ─── Widget files storage ─────────────────────────────────────────────
// Keep active HTML/JS outside the public image upload tree. Otherwise the
// same widget could bypass /widget-files CSP via /uploads/widgets/... (or a
// reverse proxy serving /uploads directly).
const legacyWidgetsDir = path.resolve(uploadsDir, 'widgets');
const widgetsDir = path.resolve(process.cwd(), 'widget-uploads');
fs.mkdirSync(widgetsDir, { recursive: true });
if (fs.existsSync(legacyWidgetsDir)) {
  fs.cpSync(legacyWidgetsDir, widgetsDir, { recursive: true, force: false, errorOnExist: false });
  fs.rmSync(legacyWidgetsDir, { recursive: true, force: true });
}

// Unpacks an uploaded zip (or copies a single HTML file) into `folder` and
// returns the entry file, relative to the folder.
function installWidgetFiles(tmpPath: string, originalName: string, folder: string): string {
  const ext = path.extname(originalName).toLowerCase();
  if (ext !== '.zip') {
    // Single file (HTML or other) — save as index.html
    fs.copyFileSync(tmpPath, path.join(folder, 'index.html'));
    return 'index.html';
  }

  // Extract zip preserving folder structure; strip the common root folder if any
  const zip = new AdmZip(tmpPath);
  const entries = zip.getEntries();

  // Determine if all entries share a common root folder (typical when zipping a folder)
  // Zips made on Windows sometimes use backslashes; on Linux those would become part of the file name.
  const entryPath = (e: { entryName: string }) => e.entryName.replace(/\\/g, '/');
  const rootFolders = new Set(entries.map(e => entryPath(e).split('/')[0]));
  const singleRoot = rootFolders.size === 1 ? [...rootFolders][0] : null;

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    let relPath = entryPath(entry);
    if (singleRoot) relPath = relPath.slice(singleRoot.length + 1);
    if (!relPath) continue;

    // Block path traversal attempts
    const dest = path.resolve(folder, relPath);
    if (!dest.startsWith(folder + path.sep) && dest !== folder) continue;

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, entry.getData());
  }

  // Detect entry HTML file: prefer index.html at root, else first .html
  if (fs.existsSync(path.join(folder, 'index.html'))) return 'index.html';
  const findHtml = (dir: string, base = ''): string | null => {
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      const rel = base ? `${base}/${f}` : f;
      if (fs.statSync(full).isDirectory()) {
        const found = findHtml(full, rel);
        if (found) return found;
      } else if (f.toLowerCase().endsWith('.html')) {
        return rel;
      }
    }
    return null;
  };
  return findHtml(folder) || 'index.html';
}

// Injected into the HTML of interactive lesson versions. The page runs in a
// sandbox without access to the app, so it talks to the classroom through
// postMessage only. Pages can call window.KidsAcademy.* to report quiz
// progress and reading position; selecting text always offers "ask the teacher".
const LESSON_BRIDGE = `<script>(function(){
if(window.KidsAcademy)return;
function send(m){m.source='kidsacademy';try{window.top.postMessage(m,'*');}catch(e){}}
var cbs=[],loadCbs=[];
window.addEventListener('message',function(e){var m=e.data;if(e.source!==window.parent||!m||m.source!=='kidsacademy-host')return;
if(m.type==='lessonState'){var o=null;try{o=m.state?JSON.parse(m.state):null;}catch(x){o=null;}var l=loadCbs;loadCbs=[];l.forEach(function(f){try{f(o);}catch(x){}});return;}
if(m.type!=='state')return;window.KidsAcademy.completed=!!m.completed;cbs.forEach(function(f){try{f(!!m.completed);}catch(x){}});});
window.KidsAcademy={
  // Declare that the page has a quiz, so finishing it can be rewarded.
  hasQuiz:function(){send({type:'hasQuiz'});},
  // Report one answered question (correct: boolean, id: any stable question id).
  answer:function(correct,id){send({type:"answer",correct:!!correct,id:String(id==null?"":id)});},
  // Report where the learner is; atEnd=true on the last page of a lesson without a quiz.
  progress:function(atEnd){send({type:'progress',atEnd:!!atEnd});},
  // Report that the quiz is finished.
  finished:function(){send({type:"finished"});},
  // Called with true once the learner has completed this lesson (also after a reload), so the page can unlock its navigation.
  onCompleted:function(fn){cbs.push(fn);if(window.KidsAcademy.completed)fn(true);},
  completed:false,
  // Remember where the learner is (any JSON-able object), per student and lesson.
  saveState:function(o){var t;try{t=JSON.stringify(o);}catch(x){return;}if(t&&t.length<=20000)send({type:'saveState',state:t});},
  // Get the remembered object back: fn(obj) or fn(null). Called once.
  loadState:function(fn){loadCbs.push(fn);send({type:'loadState'});},
  ask:function(text){send({type:'ask',text:String(text||'').slice(0,600)});}
};
var btn=null,timer=null;
function hide(){if(btn){btn.remove();btn=null;}}
function show(){
  var sel=window.getSelection();var text=sel?sel.toString().trim():'';
  if(!text||!sel.rangeCount){hide();return;}
  var r=sel.getRangeAt(0).getBoundingClientRect();
  if(!btn){
    btn=document.createElement('button');btn.type='button';btn.textContent='\\u2753 Lehrer fragen';
    btn.setAttribute('style','position:fixed;z-index:2147483647;background:#f97316;color:#fff;border:0;border-radius:999px;padding:6px 12px;font:700 13px system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.3);cursor:pointer;white-space:nowrap');
    btn.addEventListener('mousedown',function(e){e.preventDefault();});
    btn.addEventListener('click',function(){var t=window.getSelection().toString().trim();hide();if(t)window.KidsAcademy.ask(t);});
    document.documentElement.appendChild(btn);
  }
  btn.style.left=Math.min(Math.max(4,r.right+6),window.innerWidth-140)+'px';
  btn.style.top=Math.min(Math.max(4,r.top-4),window.innerHeight-40)+'px';
}
function schedule(){clearTimeout(timer);timer=setTimeout(show,250);}
document.addEventListener('mouseup',schedule);
document.addEventListener('touchend',schedule);
document.addEventListener('keyup',function(e){if(e.shiftKey)schedule();});
document.addEventListener('selectionchange',function(){var s=window.getSelection();if(!s||!s.toString().trim())hide();});
})();</script>`;

const widgetUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, widgetsDir),
    filename: (_req, file, cb) => {
      const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
      const ext = path.extname(file.originalname);
      cb(null, uniqueSuffix + ext);
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB for widget zips
});

// ─── Homework hand-ins ────────────────────────────────────────────────
// Kept out of the public /uploads tree: these are student files (.sb3, source
// code) that must only ever be downloaded through an authenticated route,
// never served as static — and never executed.
const homeworkDir = path.resolve(process.cwd(), 'homework-uploads');
fs.mkdirSync(homeworkDir, { recursive: true });

const homeworkUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, homeworkDir),
    filename: (_req, file, cb) => {
      const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, uniqueSuffix + ext);
    },
  }),
  limits: { fileSize: HOMEWORK_MAX_FILE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (isAllowedHomeworkFile(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error(`Dateityp nicht erlaubt. Erlaubt sind: ${HOMEWORK_ALLOWED_EXTENSIONS.join(', ')}`));
    }
  },
});

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadsDir),
  filename: (_req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname);
    cb(null, uniqueSuffix + ext);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (_req, file, cb) => {
    // Note: SVG is intentionally excluded — SVGs can embed <script>/onload handlers and
    // are served from /uploads, making them a stored-XSS vector when opened directly.
    const allowedMimes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  },
});

// ─── Auth middleware ────────────────────────────────────────────────
interface AuthRequest extends Request {
  // previewBy: set only on a teacher's "test as student" session — the id of
  // the teacher who may switch back without logging in again.
  user?: { id: number; username: string; role: string; exp?: number; previewBy?: number };
}

function getCookie(req: Request, name: string): string | undefined {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return undefined;

  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function authMiddleware(req: AuthRequest, res: Response, next: NextFunction): void {
  const token = getCookie(req, AUTH_COOKIE_NAME);
  if (!token) {
    res.status(401).json({ success: false, message: 'No session cookie provided' });
    return;
  }

  const session = readSession(token);
  if (!session) {
    res.status(401).json({ success: false, message: 'Invalid token' });
    return;
  }
  req.user = session;
  next();
}

// A signed session that still belongs to an existing account in its current
// state: deleted accounts, and sessions issued before a password or account
// change (tokenVersion), are refused. The role is always taken from the
// database, so a changed role applies at once.
function readSession(token: string | undefined): AuthRequest['user'] | null {
  if (!token) return null;
  let decoded: { id: number; username: string; role: string; exp?: number; previewBy?: number; tv?: number };
  try {
    decoded = jwt.verify(token, JWT_SECRET!) as typeof decoded;
  } catch {
    return null;
  }
  const row = db.prepare('SELECT role, tokenVersion FROM users WHERE id = ?').get(decoded.id) as { role: string; tokenVersion: number } | undefined;
  if (!row || row.tokenVersion !== (decoded.tv ?? 0)) return null;
  if (decoded.previewBy) {
    // A preview session lives only as long as the teacher who started it.
    const teacher = db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'teacher'").get(decoded.previewBy);
    if (!teacher) return null;
  }
  return { id: decoded.id, username: decoded.username, role: row.role, exp: decoded.exp, previewBy: decoded.previewBy };
}

// Cheap check used before reading a large request body.
function isTeacherSession(req: Request): boolean {
  const user = readSession(getCookie(req, AUTH_COOKIE_NAME));
  return !!user && user.role === 'teacher' && !user.previewBy;
}

function teacherOnly(req: AuthRequest, res: Response, next: NextFunction): void {
  // A "test as student" session is never a teacher session, even if a
  // future change gave it the teacher role.
  if (req.user?.role !== 'teacher' || req.user?.previewBy) {
    res.status(403).json({ success: false, message: 'Teacher access only' });
    return;
  }
  next();
}
function studentSelfOnly(req: AuthRequest, res: Response, next: NextFunction): void {
  const targetUserId = req.params.userId ?? req.body?.userId;
  const isTeacher = req.user?.role === 'teacher' && !req.user?.previewBy;
  if (!isTeacher) {
    const given = targetUserId !== undefined && targetUserId !== null && targetUserId !== '';
    if (given && String(req.user?.id) !== String(targetUserId)) {
      res.status(403).json({ success: false, message: 'Forbidden: You can only access your own data' });
      return;
    }
    // A student always acts as themselves: the handlers read body.userId, so
    // it is set from the session, never left to what the request says.
    if (req.body && typeof req.body === 'object') req.body.userId = req.user!.id;
  }
  next();
}

// ─── Sanitize HTML content ──────────────────────────────────────────
function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'p', 'br', 'strong', 'em', 'u', 's', 'h1', 'h2', 'h3',
      'ol', 'ul', 'li', 'a', 'img', 'span', 'div', 'blockquote', 'pre', 'code',
      // Table elements
      'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col',
    ],
    ALLOWED_ATTR: [
      'href', 'src', 'alt', 'class', 'style', 'target', 'width', 'height',
      // Table attributes
      'colspan', 'rowspan', 'align', 'valign', 'border', 'cellpadding', 'cellspacing',
    ],
  });
}

// Keep project-level progress in sync with segment progress: a project counts
// as completed once every published segment has been completed by the student.
// This prevents the door from showing "In Progress" when all the content inside
// the room is actually finished.
function syncProjectCompletion(userId: number | string, projectId: number | string): void {
  const total = db.prepare(
    'SELECT COUNT(*) AS c FROM project_segments WHERE projectId = ? AND isPublished = 1'
  ).get(projectId) as any;
  if (!total || total.c === 0) return;

  const done = db.prepare(`
    SELECT COUNT(*) AS c FROM user_segment_progress usp
    JOIN project_segments ps ON usp.segmentId = ps.id
    WHERE usp.userId = ? AND ps.projectId = ? AND ps.isPublished = 1 AND usp.state = 'completed'
  `).get(userId, projectId) as any;
  if (!done || done.c < total.c) return;

  const existing = db.prepare('SELECT * FROM user_progress WHERE userId = ? AND projectId = ?').get(userId, projectId) as any;
  if (existing) {
    if (existing.state !== 'completed') {
      db.prepare('UPDATE user_progress SET state = ? WHERE userId = ? AND projectId = ?').run('completed', userId, projectId);
    }
  } else {
    db.prepare('INSERT INTO user_progress (userId, projectId, state) VALUES (?, ?, ?)').run(userId, projectId, 'completed');
  }
}

// ─── Homework helpers ────────────────────────────────────────────────

// Students may hand in as often as they like, but the files must not pile up
// forever. Only the newest attempt and the newest passing attempt keep their
// file on disk; older attempts stay in the database (the teacher still sees
// their per-check result) with the file marked as gone.
// Smallest gap between two hand-ins of the same project by the same student.
const HOMEWORK_COOLDOWN_MS = 5000;

function removeHomeworkFile(storedName: string | null | undefined): void {
  if (!storedName) return;
  const filePath = path.resolve(homeworkDir, storedName);
  // Never follow a tampered row out of the homework directory.
  if (!filePath.startsWith(homeworkDir + path.sep)) return;
  try { fs.unlinkSync(filePath); } catch {}
}

function pruneHomeworkFiles(userId: number | string, projectId: number | string): void {
  const rows = db.prepare(`
    SELECT id, storedName, passed FROM homework_submissions
    WHERE userId = ? AND projectId = ? AND storedName != ''
    ORDER BY createdAt DESC, id DESC
  `).all(userId, projectId) as any[];

  // At most two ids: the newest hand-in, plus the newest passing one so a
  // student who broke a working project still has the good version on file.
  const keep = new Set<number>();
  if (rows.length > 0) keep.add(rows[0].id);
  const newestPassing = rows.find(r => r.passed);
  if (newestPassing) keep.add(newestPassing.id);

  const clearFile = db.prepare("UPDATE homework_submissions SET storedName = '' WHERE id = ?");
  for (const row of rows) {
    if (keep.has(row.id)) continue;
    removeHomeworkFile(row.storedName);
    clearFile.run(row.id);
  }
}

// Deleting a project or a student cascades the database rows, which would
// otherwise orphan their files on disk forever.
function deleteHomeworkFilesFor(where: 'projectId' | 'userId', id: number | string): void {
  const rows = db.prepare(
    `SELECT storedName FROM homework_submissions WHERE ${where} = ? AND storedName != ''`
  ).all(id) as any[];
  for (const row of rows) removeHomeworkFile(row.storedName);
}

// The article of a homework project stays closed until the student has handed
// in a file. Whether the tests passed only decides the extra BlockCoin.
// ─── Quiz wrong tries ────────────────────────────────────────────────
// A question that needed two wrong tries means no BlockCoin for the lesson.
// The tries are counted here, not in the browser, so reloading the page or
// leaving out the client's noScore flag cannot get around the rule.
type QuizKind = 'segment' | 'interactive';

function recordWrongAnswer(userId: number | string, kind: QuizKind, refId: number | string, question: string): void {
  db.prepare(`
    INSERT INTO quiz_wrong_answers (userId, kind, refId, question, wrong) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT (userId, kind, refId, question) DO UPDATE SET wrong = wrong + 1
  `).run(userId, kind, refId, question);
}

function wrongCounts(userId: number | string, kind: QuizKind, refId: number | string): Record<string, number> {
  const rows = db.prepare(
    'SELECT question, wrong FROM quiz_wrong_answers WHERE userId = ? AND kind = ? AND refId = ?'
  ).all(userId, kind, refId) as { question: string; wrong: number }[];
  return Object.fromEntries(rows.map(r => [r.question, r.wrong]));
}

function segmentHasPenalty(userId: number | string, segmentId: number | string): boolean {
  return hasPenalty(Object.values(wrongCounts(userId, 'segment', segmentId)));
}

// The whole lesson: its interactive quiz and every article segment quiz.
function projectHasPenalty(userId: number | string, projectId: number | string): boolean {
  const rows = db.prepare(`
    SELECT q.wrong FROM quiz_wrong_answers q
    WHERE q.userId = ? AND (
      (q.kind = 'interactive' AND q.refId = ?)
      OR (q.kind = 'segment' AND q.refId IN (SELECT id FROM project_segments WHERE projectId = ?))
    )
  `).all(userId, projectId, projectId) as { wrong: number }[];
  return hasPenalty(rows.map(r => r.wrong));
}

function hasHandedInHomework(userId: number | string, projectId: number | string): boolean {
  const row = db.prepare(
    'SELECT id FROM homework_submissions WHERE userId = ? AND projectId = ? LIMIT 1'
  ).get(userId, projectId);
  return !!row;
}

function isHomeworkProject(projectId: number | string): boolean {
  const row = db.prepare('SELECT projectType FROM projects WHERE id = ?').get(projectId) as any;
  return row?.projectType === 'homework';
}

// A homework project counts as open for a student when they handed something
// in — or when they are a teacher, who always sees the full article.
function homeworkContentUnlocked(user: { id: number; role: string } | undefined, project: any): boolean {
  if (project?.projectType !== 'homework') return true;
  if (!user) return false;
  if (user.role === 'teacher') return true;
  return hasHandedInHomework(user.id, project.id);
}

function parseSubmissionRow(row: any) {
  if (!row) return null;
  let results: any[] = [];
  try { results = JSON.parse(row.results); } catch { results = []; }
  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    fileName: row.fileName,
    fileSize: row.fileSize,
    // Older attempts keep their result but not their file (see pruneHomeworkFiles).
    fileAvailable: !!row.storedName,
    passed: !!row.passed,
    score: row.score,
    total: row.total,
    results,
    createdAt: row.createdAt,
    ...(row.studentName !== undefined ? { studentName: row.studentName } : {}),
    ...(row.studentUsername !== undefined ? { studentUsername: row.studentUsername } : {}),
    ...(row.projectTitle !== undefined ? { projectTitle: row.projectTitle } : {}),
  };
}

// ─── Assignment helpers (free-form: screenshot / URL / text) ─────────

function parseAssignmentRow(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    submissionType: row.submissionType,
    content: row.content,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.studentName !== undefined ? { studentName: row.studentName } : {}),
    ...(row.studentUsername !== undefined ? { studentUsername: row.studentUsername } : {}),
    ...(row.projectTitle !== undefined ? { projectTitle: row.projectTitle } : {}),
  };
}

// Quill leaves markup like <p><br></p> behind when the editor is cleared, so
// "has instructions" has to look at the content, not at string emptiness.
function hasAssignmentInstructions(html: string | null | undefined): boolean {
  if (!html) return false;
  if (/<img\b/i.test(html)) return true;
  return html.replace(/<[^>]*>/g, '').replace(/&nbsp;|\s/g, '').length > 0;
}

// Sanitized instructions, or '' when the editor was effectively cleared — an
// empty value is what switches the assignment off for a project.
function cleanAssignmentInstructions(html: string | null | undefined): string {
  const clean = sanitizeHtml(html || '');
  return hasAssignmentInstructions(clean) ? clean : '';
}

function cleanLessonDisplay(value: unknown): 'both' | 'interactive' | 'article' {
  return value === 'interactive' || value === 'article' ? value : 'both';
}

// Only accept a reference to a widget that actually exists; anything else
// (empty, garbage, a deleted widget) means "no interactive version".
function cleanInteractiveWidgetId(value: unknown): number | null {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) return null;
  return db.prepare('SELECT id FROM widgets WHERE id = ?').get(id) ? id : null;
}

function getLessonWidgetIds(): Set<number> {
  const rows = db.prepare("SELECT id FROM widgets WHERE kind = 'lesson'").all() as { id: number }[];
  return new Set(rows.map(r => Number(r.id)));
}

const loginLimiter = createLoginLimiter();

// Ends every session of a user that was issued before now (see tokenVersion).
function revokeSessions(userId: number | string): void {
  db.prepare('UPDATE users SET tokenVersion = tokenVersion + 1 WHERE id = ?').run(userId);
}

// Signs a session for `user` and sets it as the auth cookie; returns expiresAt.
function issueSession(res: Response, user: { id: number; username: string; role: string }, previewBy?: number): number {
  const row = db.prepare('SELECT tokenVersion FROM users WHERE id = ?').get(user.id) as { tokenVersion: number } | undefined;
  const claims: Record<string, unknown> = { id: user.id, username: user.username, role: user.role, tv: row?.tokenVersion ?? 0 };
  if (previewBy) claims.previewBy = previewBy;
  const token = jwt.sign(claims, JWT_SECRET!, { expiresIn: SESSION_DURATION_SECONDS });
  res.cookie(AUTH_COOKIE_NAME, token, SESSION_COOKIE_OPTIONS);
  return Date.now() + SESSION_DURATION_SECONDS * 1000;
}

// Removes throwaway preview students together with everything they created.
// Rows cascade with the user; files on disk have to be removed explicitly.
function deletePreviewStudents(onlyId?: number): void {
  const rows = (onlyId
    ? db.prepare('SELECT id FROM users WHERE id = ? AND isPreview = 1').all(onlyId)
    : db.prepare('SELECT id FROM users WHERE isPreview = 1').all()) as { id: number }[];
  for (const { id } of rows) {
    deleteHomeworkFilesFor('userId', id);
    deleteAssignmentFilesFor('userId', id);
    db.prepare('DELETE FROM users WHERE id = ? AND isPreview = 1').run(id);
  }
}

function uploadFilenameFromUrl(url: string): string | null {
  const m = /^\/uploads\/([A-Za-z0-9._-]+)$/.exec(url);
  return m ? m[1] : null;
}

// Delete the screenshot behind an assignment hand-in from disk — but only if
// the student uploaded it themselves and no other hand-in still points at it.
// Call this AFTER the submission row has been changed or removed.
function removeAssignmentImage(content: string, ownerId: number): void {
  const filename = uploadFilenameFromUrl(content);
  if (!filename) return;
  const owner = db.prepare('SELECT userId FROM upload_owners WHERE filename = ?').get(filename) as any;
  if (!owner || owner.userId !== ownerId) return;
  if (db.prepare('SELECT id FROM assignment_submissions WHERE content = ? LIMIT 1').get(content)) return;

  const filePath = path.resolve(uploadsDir, filename);
  if (filePath.startsWith(uploadsDir + path.sep)) {
    try { fs.unlinkSync(filePath); } catch {}
  }
  db.prepare('DELETE FROM upload_owners WHERE filename = ?').run(filename);
}

// Deleting a project or a student cascades the rows, which would otherwise
// leave their screenshots on disk forever.
function deleteAssignmentFilesFor(where: 'projectId' | 'userId', id: number | string): void {
  const rows = db.prepare(
    `SELECT userId, content FROM assignment_submissions WHERE ${where} = ? AND submissionType = 'image'`
  ).all(id) as any[];
  db.prepare(`DELETE FROM assignment_submissions WHERE ${where} = ?`).run(id);
  for (const row of rows) removeAssignmentImage(row.content, row.userId);
}

// Everything the student UI needs to decide between "hand in first" and
// "article is open".
function buildHomeworkStatus(userId: number | string, project: any) {
  const rows = db.prepare(
    'SELECT * FROM homework_submissions WHERE userId = ? AND projectId = ? ORDER BY createdAt DESC, id DESC'
  ).all(userId, project.id) as any[];

  const coinAwarded = !!db.prepare(
    "SELECT id FROM coin_transactions WHERE userId = ? AND refId = ? AND refType IN ('homework_submit', 'homework_pass')"
  ).get(userId, String(project.id));

  return {
    projectType: project.projectType || 'lesson',
    submitted: rows.length > 0,
    passed: rows.some(r => !!r.passed),
    coinAwarded,
    attempts: rows.length,
    latest: parseSubmissionRow(rows[0]),
  };
}

// Turn a stored SPA path into a human-readable label for the teacher UI,
// resolving building/project ids to their current names.
function describePagePath(pagePath: string | null): string | null {
  if (!pagePath) return null;
  if (pagePath === '/' || pagePath === '/dashboard') return 'Campus';
  const building = pagePath.match(/^\/building\/(\d+)/);
  if (building) {
    const b = db.prepare('SELECT name FROM buildings WHERE id = ?').get(building[1]) as any;
    return b ? `Gebäude: ${b.name}` : 'Gebäude';
  }
  const classroom = pagePath.match(/^\/classroom\/(\d+)/);
  if (classroom) {
    const p = db.prepare('SELECT title FROM projects WHERE id = ?').get(classroom[1]) as any;
    return p ? `Klassenzimmer: ${p.title}` : 'Klassenzimmer';
  }
  if (pagePath.startsWith('/widgets') || pagePath.startsWith('/widget-open')) return 'Werkzeugbibliothek';
  return pagePath;
}

// Notify every student once when a project is released (unlocked). The
// refType/refId pair deduplicates, so re-locking and unlocking a project
// does not spam students with repeat announcements.
function notifyStudentsProjectRelease(projectId: number | string): void {
  const already = db.prepare(
    "SELECT id FROM notifications WHERE refType = 'project_release' AND refId = ? LIMIT 1"
  ).get(String(projectId));
  if (already) return;

  const project = db.prepare(
    'SELECT p.title, b.name as buildingName FROM projects p LEFT JOIN buildings b ON p.buildingId = b.id WHERE p.id = ?'
  ).get(projectId) as any;
  if (!project) return;

  const content = `📚 Neue Lektion verfügbar: „${project.title}“${project.buildingName ? ` (${project.buildingName})` : ''}`;
  const students = db.prepare("SELECT id FROM users WHERE role = 'student' AND isPreview = 0").all() as any[];
  const insert = db.prepare(
    "INSERT INTO notifications (userId, type, content, refType, refId) VALUES (?, 'new_project', ?, 'project_release', ?)"
  );
  const insertAll = db.transaction(() => {
    for (const s of students) insert.run(s.id, content, String(projectId));
  });
  insertAll();
}

async function startServer() {
  const app = express();
  const PORT = parseInt(process.env.PORT || '3000', 10);

  // Behind nginx (see DEPLOY.md) the client address arrives in
  // X-Forwarded-For; trust it only from a proxy on this machine.
  app.set('trust proxy', 'loopback');

  // Request bodies: small by default. Only a teacher saving a project or the
  // settings may send large JSON (lesson HTML with pasted images), and only
  // with a valid teacher session — checked before the body is read.
  const smallJson = express.json({ limit: '1mb' });
  const largeJson = express.json({ limit: '50mb' });
  const LARGE_JSON_PATHS = /^\/api\/(projects(\/\d+)?|settings)$/;
  app.use((req: Request, res: Response, next: NextFunction) => {
    const large = (req.method === 'POST' || req.method === 'PUT') && LARGE_JSON_PATHS.test(req.path) && isTeacherSession(req);
    (large ? largeJson : smallJson)(req, res, next);
  });
  app.use(express.urlencoded({ limit: '1mb', extended: true }));

  // Never let legacy widget paths fall through to the public upload tree or
  // the SPA fallback. Existing files are migrated out at startup above.
  app.use('/uploads/widgets', (_req: Request, res: Response) => {
    res.status(404).send('Not found');
  });

  // Serve uploaded files. nosniff prevents the browser from MIME-sniffing an
  // uploaded file (e.g. HTML disguised as .jpg) into an executable document.
  app.use('/uploads', express.static(uploadsDir, {
    setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
  }));

  // Uploaded widgets are untrusted active content. The CSP sandbox applies even
  // when someone navigates directly to a widget URL, so it cannot regain the
  // application's origin or use the HttpOnly session cookie against /api/*.
  // Interactive lesson pages get the classroom bridge injected (see LESSON_BRIDGE).
  const widgetCsp = "sandbox allow-scripts allow-forms allow-downloads allow-modals; object-src 'none'; base-uri 'none'";
  app.get('/widget-files/:id/*', (req: Request, res: Response, next: NextFunction) => {
    const rel = (req.params as any)[0] as string;
    if (!/\.html?$/i.test(rel)) return next();
    const widget = db.prepare('SELECT kind FROM widgets WHERE id = ?').get(req.params.id) as any;
    if (!widget || widget.kind !== 'lesson') return next();
    const folder = path.join(widgetsDir, String(req.params.id));
    const file = path.resolve(folder, rel);
    if (!file.startsWith(folder + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return next();
    let html = fs.readFileSync(file, 'utf-8');
    // Injected first so the page's own scripts can call window.KidsAcademy while they load.
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => `${m}${LESSON_BRIDGE}`) : LESSON_BRIDGE + html;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', widgetCsp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(html);
  });

  app.use('/widget-files', express.static(widgetsDir, {
    setHeaders(res) {
      res.setHeader(
        'Content-Security-Policy',
        "sandbox allow-scripts allow-forms allow-downloads allow-modals; object-src 'none'; base-uri 'none'",
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
    },
  }));

  // ─── Public Routes ──────────────────────────────────────────────

  app.post('/api/login', (req: Request, res: Response) => {
    const { username, password } = req.body;

    // Input validation — prevent crashes from missing/non-string inputs
    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
      res.status(400).json({ success: false, message: 'Invalid credentials' });
      return;
    }

    const ip = req.ip || 'unknown';
    const retryAfter = loginLimiter.blockedFor(ip, username);
    if (retryAfter > 0) {
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({ success: false, message: 'Zu viele Versuche. Bitte warte ein paar Minuten.' });
      return;
    }

    const user = db.prepare('SELECT id, username, password, role, name, avatar, coins FROM users WHERE username = ?').get(username) as any;

    if (!user || !bcrypt.compareSync(password, user.password)) {
      loginLimiter.fail(ip, username);
      res.status(401).json({ success: false, message: 'Invalid credentials' });
      return;
    }
    loginLimiter.succeed(username);

    db.prepare("UPDATE users SET lastLoginAt = datetime('now') WHERE id = ?").run(user.id);

    const expiresAt = issueSession(res, user);
    // Older deployments exposed unsandboxed widgets below /uploads/widgets
    // with a 30-day immutable cache. Clear that legacy cache whenever a user
    // establishes a new session so cached active content cannot survive the
    // security migration. Browsers only honor this header on HTTPS origins.
    res.setHeader('Clear-Site-Data', '"cache"');

    res.json({
      success: true,
      user: { id: user.id, username: user.username, role: user.role, name: user.name, avatar: user.avatar, coins: user.coins || 0 },
      expiresAt,
    });
  });

  app.post('/api/logout', (req: Request, res: Response) => {
    // Logging out of a "test as student" session ends the preview: drop the
    // throwaway account instead of leaving it behind until the next preview.
    const token = getCookie(req, AUTH_COOKIE_NAME);
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET) as { id: number; previewBy?: number };
        if (decoded.previewBy) deletePreviewStudents(decoded.id);
      } catch {}
    }
    res.clearCookie(AUTH_COOKIE_NAME, {
      httpOnly: SESSION_COOKIE_OPTIONS.httpOnly,
      sameSite: SESSION_COOKIE_OPTIONS.sameSite,
      secure: SESSION_COOKIE_OPTIONS.secure,
      path: SESSION_COOKIE_OPTIONS.path,
    });
    res.json({ success: true });
  });

  // ─── Test as student (teacher preview) ───────────────────────────
  // A teacher switches into a fresh throwaway student account to test the
  // student view. Every start creates a new account (so the test begins with
  // zero progress) and deletes the previous one. The student session carries
  // `previewBy`, which is the only thing that allows switching back.
  app.post('/api/preview/start', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const teacherId = req.user!.id;
    let groupId: number | null = null;
    if (req.body.groupId !== undefined && req.body.groupId !== null && req.body.groupId !== '') {
      groupId = Number(req.body.groupId);
      if (!db.prepare('SELECT 1 FROM student_groups WHERE id = ?').get(groupId)) {
        return res.status(400).json({ success: false, message: 'Group not found' });
      }
    }

    deletePreviewStudents();
    const username = `vorschau-${crypto.randomBytes(4).toString('hex')}`;
    // Nobody knows this password, so the account can only be entered through
    // this route — never through the login form.
    const unusablePassword = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);
    const result = db.prepare(
      "INSERT INTO users (username, password, role, name, groupId, isPreview) VALUES (?, ?, 'student', ?, ?, 1)"
    ).run(username, unusablePassword, 'Test-Schüler', groupId);
    const student = { id: Number(result.lastInsertRowid), username, role: 'student' };

    const expiresAt = issueSession(res, student, teacherId);
    res.json({
      success: true,
      user: { ...student, name: 'Test-Schüler', avatar: null, coins: 0, isPreview: true },
      expiresAt,
    });
  });

  app.post('/api/preview/stop', authMiddleware, (req: AuthRequest, res: Response) => {
    const teacherId = req.user?.previewBy;
    if (!teacherId) return res.status(400).json({ success: false, message: 'Not a preview session' });
    const teacher = db.prepare(
      "SELECT id, username, role, name, avatar, coins FROM users WHERE id = ? AND role = 'teacher'"
    ).get(teacherId) as any;
    deletePreviewStudents(req.user!.id);
    if (!teacher) return res.status(403).json({ success: false, message: 'Teacher account not found' });

    const expiresAt = issueSession(res, teacher);
    res.json({ success: true, user: { ...teacher, coins: teacher.coins || 0 }, expiresAt });
  });

  // ─── File Upload (authenticated) ─────────────────────────────────
  app.post('/api/upload', authMiddleware, (req: AuthRequest, res: Response) => {
    upload.single('image')(req, res, (err) => {
      if (err) {
        res.status(400).json({ success: false, message: err.message });
        return;
      }
      if (!req.file) {
        res.status(400).json({ success: false, message: 'No file uploaded' });
        return;
      }
      const url = `/uploads/${req.file.filename}`;
      db.prepare('INSERT OR REPLACE INTO upload_owners (filename, userId) VALUES (?, ?)')
        .run(req.file.filename, req.user!.id);
      res.json({ success: true, url });
    });
  });

  // ─── Profile Update (authenticated) ──────────────────────────────
  app.put('/api/profile', authMiddleware, (req: AuthRequest, res: Response) => {
    const { name, avatar } = req.body;
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    try {
      db.prepare('UPDATE users SET name = ?, avatar = ? WHERE id = ?').run(name, avatar, userId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  app.get('/api/profile', authMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    try {
      const user = db.prepare('SELECT id, username, role, name, avatar FROM users WHERE id = ?').get(userId) as any;
      if (user) {
        if (req.user?.previewBy) user.isPreview = true;
        res.json({ success: true, user, expiresAt: (req.user?.exp || 0) * 1000 });
      } else {
        res.status(404).json({ success: false, message: 'User not found' });
      }
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // ─── Password Change (self-service, authenticated) ───────────────
  app.put('/api/profile/password', authMiddleware, (req: AuthRequest, res: Response) => {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    if (!newPassword || newPassword.length < 4) {
      res.status(400).json({ success: false, message: 'New password must be at least 4 characters.' });
      return;
    }

    const user = db.prepare('SELECT password FROM users WHERE id = ?').get(userId) as any;
    if (!user || !bcrypt.compareSync(currentPassword, user.password)) {
      res.status(400).json({ success: false, message: 'Current password is incorrect.' });
      return;
    }

    try {
      const hashedPassword = bcrypt.hashSync(newPassword, 10);
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashedPassword, userId);
      // Log out every other device; this browser gets a fresh session.
      revokeSessions(userId);
      const me = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(userId) as any;
      const expiresAt = issueSession(res, me, req.user?.previewBy);
      res.json({ success: true, expiresAt });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // ─── Page Tracking (authenticated) ───────────────────────────────
  // The SPA reports every route change so teachers can see where a
  // student last was ("最后停留的网页").
  app.post('/api/track/page', authMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    const pagePath = req.body?.path;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    if (typeof pagePath !== 'string' || !pagePath.startsWith('/') || pagePath.length > 300) {
      res.status(400).json({ success: false, message: 'Invalid path' });
      return;
    }
    db.prepare("UPDATE users SET lastPagePath = ?, lastPageAt = datetime('now') WHERE id = ?").run(pagePath, userId);
    res.json({ success: true });
  });

  // ─── Notification Routes ─────────────────────────────────────────

  // Student: get own notifications (course announcements etc.)
  app.get('/api/notifications/mine', authMiddleware, (req: AuthRequest, res: Response) => {
    const rows = db.prepare(
      'SELECT id, type, content, refType, refId, isRead, createdAt FROM notifications WHERE userId = ? ORDER BY createdAt DESC LIMIT 50'
    ).all(req.user?.id);
    res.json(rows);
  });

  // Student: mark all own notifications as read
  app.put('/api/notifications/read-all', authMiddleware, (req: AuthRequest, res: Response) => {
    db.prepare('UPDATE notifications SET isRead = 1 WHERE userId = ?').run(req.user?.id);
    res.json({ success: true });
  });

  // ─── Messaging Routes ─────────────────────────────────────────────

  // Student: send a message to the teacher
  app.post('/api/messages', authMiddleware, (req: AuthRequest, res: Response) => {
    const { content } = req.body;
    const fromUserId = req.user?.id;
    if (!fromUserId) {
      res.status(401).json({ success: false, message: 'Not authenticated' });
      return;
    }
    if (!content || typeof content !== 'string' || content.trim().length === 0) {
      res.status(400).json({ success: false, message: 'Message cannot be empty.' });
      return;
    }
    if (content.length > 1000) {
      res.status(400).json({ success: false, message: 'Message too long (max 1000 characters).' });
      return;
    }
    try {
      const sanitizedContent = sanitizeHtml(content.trim());
      const result = db.prepare('INSERT INTO messages (fromUserId, content) VALUES (?, ?)').run(fromUserId, sanitizedContent);
      res.json({ success: true, id: result.lastInsertRowid });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // Teacher: get all messages with sender info
  app.get('/api/messages', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const messages = db.prepare(`
      SELECT m.id, m.content, m.createdAt, m.isRead, m.reply, m.repliedAt,
             u.id as fromUserId, u.username as fromUsername, u.name as fromName, u.avatar as fromAvatar
      FROM messages m
      JOIN users u ON m.fromUserId = u.id
      ORDER BY m.createdAt DESC
    `).all();
    res.json(messages);
  });

  // Teacher: reply to a message
  app.put('/api/messages/:id/reply', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { reply } = req.body;
    if (!reply || typeof reply !== 'string' || reply.trim().length === 0) {
      res.status(400).json({ success: false, message: 'Reply cannot be empty.' });
      return;
    }
    const sanitizedReply = sanitizeHtml(reply.trim());
    db.prepare('UPDATE messages SET reply = ?, repliedAt = datetime(\'now\'), isRead = 1 WHERE id = ?').run(sanitizedReply, id);
    res.json({ success: true });
  });

  // Teacher: mark message as read
  app.put('/api/messages/:id/read', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    db.prepare('UPDATE messages SET isRead = 1 WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // Teacher: delete a message
  app.delete('/api/messages/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    db.prepare('DELETE FROM messages WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // Student: get own messages and teacher replies
  app.get('/api/messages/mine', authMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user?.id;
    const messages = db.prepare(
      'SELECT id, content, createdAt, reply, repliedAt FROM messages WHERE fromUserId = ? ORDER BY createdAt DESC'
    ).all(userId);
    res.json(messages);
  });

  // ─── Student Routes (authenticated) ──────────────────────────────

  // A building is visible unless the student's own setting hides it, or —
  // without an own setting — their group's setting does.
  const isBuildingVisibleTo = (userId: string | number, buildingId: string | number) => {
    const row = db.prepare(`
      SELECT COALESCE(ubv.isVisible, gbv.isVisible, 1) AS isVisible
      FROM users u
      LEFT JOIN user_building_visibility ubv ON ubv.userId = u.id AND ubv.buildingId = ?
      LEFT JOIN group_building_visibility gbv ON gbv.groupId = u.groupId AND gbv.buildingId = ?
      WHERE u.id = ?
    `).get(buildingId, buildingId, userId) as { isVisible: number } | undefined;
    return !row || row.isVisible === 1;
  };

  // The door state of every project in a building for one student: locked by
  // the teacher, otherwise the student's own progress, otherwise open once the
  // project before it is completed. The hallway shows exactly these states,
  // and every student route that serves or changes a project checks them.
  const projectStatesFor = (userId: string | number, buildingId: string | number): Map<number, string> => {
    const projects = db.prepare('SELECT id, isLocked FROM projects WHERE buildingId = ? ORDER BY orderIndex ASC').all(buildingId) as any[];
    // Heal any project whose segments are all done but whose project state lags behind.
    projects.forEach(p => syncProjectCompletion(userId, p.id));
    const progress = new Map(
      (db.prepare('SELECT projectId, state FROM user_progress WHERE userId = ?').all(userId) as any[])
        .map(r => [Number(r.projectId), r.state as string])
    );
    const states = new Map<number, string>();
    let previousCompleted = true;
    for (const p of projects) {
      const own = progress.get(Number(p.id));
      const state = p.isLocked ? 'locked' : own ? own : previousCompleted ? 'unlocked' : 'locked';
      states.set(Number(p.id), state);
      previousCompleted = state === 'completed';
    }
    return states;
  };

  const isRealTeacher = (user: AuthRequest['user']) => user?.role === 'teacher' && !user?.previewBy;

  // The graded questions of a segment row (as stored, answer key included).
  const segmentQuizzes = (seg: { quizzes: string }): any[] => {
    let quizzes: any[] = [];
    try { quizzes = JSON.parse(seg.quizzes); } catch { quizzes = []; }
    return (Array.isArray(quizzes) ? quizzes : []).slice(0, MAX_SEGMENT_QUIZZES);
  };

  // What a student receives of a project's segments: only published ones,
  // teacher-locked ones without content, and quizzes without their answers —
  // a question's answer only comes along once the segment is completed or the
  // question needed two wrong tries (the classroom then shows it anyway).
  const studentSegments = (userId: number, segments: any[]): any[] => {
    const done = new Set(
      (db.prepare(`
        SELECT usp.segmentId FROM user_segment_progress usp
        JOIN project_segments ps ON ps.id = usp.segmentId
        WHERE usp.userId = ? AND ps.projectId = ? AND usp.state = 'completed'
      `).all(userId, segments[0]?.projectId ?? -1) as any[]).map(r => Number(r.segmentId))
    );
    return segments.filter(seg => seg.isPublished).map(seg => {
      if (seg.isLocked) {
        return { ...seg, content: '', contentZh: '', contentDe: '', quizzes: [], quizzesZh: [], quizzesDe: [] };
      }
      const completed = done.has(Number(seg.id));
      const wrong = completed ? {} : wrongCounts(userId, 'segment', seg.id);
      const shown = (list: any) => (Array.isArray(list) ? list : []).slice(0, MAX_SEGMENT_QUIZZES).map((q: any, i: number) =>
        completed || (wrong[String(i)] || 0) >= WRONG_TRIES_FOR_PENALTY
          ? { ...withoutAnswer(q), ...revealAnswer(q) }
          : withoutAnswer(q));
      return { ...seg, quizzes: shown(seg.quizzes), quizzesZh: shown(seg.quizzesZh), quizzesDe: shown(seg.quizzesDe) };
    });
  };

  // Whether `user` may open project `projectId` right now. Teachers always
  // may; a student only when its building is visible to them and its door is
  // not locked.
  const canOpenProject = (user: AuthRequest['user'], projectId: string | number): boolean => {
    if (!user) return false;
    if (isRealTeacher(user)) return true;
    const project = db.prepare('SELECT id, buildingId FROM projects WHERE id = ?').get(projectId) as any;
    if (!project) return false;
    if (!isBuildingVisibleTo(user.id, project.buildingId)) return false;
    const state = projectStatesFor(user.id, project.buildingId).get(Number(project.id));
    return !!state && state !== 'locked';
  };

  // Sends the refusal and returns false when the project is not open to the user.
  const requireProjectOpen = (req: AuthRequest, res: Response, projectId: string | number): boolean => {
    if (canOpenProject(req.user, projectId)) return true;
    res.status(403).json({ success: false, message: 'Diese Lektion ist noch gesperrt.' });
    return false;
  };

  // A published, not teacher-locked segment of an open project, or null (after
  // sending the refusal).
  const requireOpenSegment = (req: AuthRequest, res: Response, segmentId: string | number): any | null => {
    const seg = db.prepare('SELECT id, projectId, quizzes, isLocked FROM project_segments WHERE id = ? AND isPublished = 1').get(segmentId) as any;
    if (!seg) {
      res.status(404).json({ success: false, message: 'Segment not found' });
      return null;
    }
    if (!requireProjectOpen(req, res, seg.projectId)) return null;
    if (seg.isLocked && !isRealTeacher(req.user)) {
      res.status(403).json({ success: false, message: 'Dieser Abschnitt ist gesperrt.' });
      return null;
    }
    return seg;
  };

  // Get visible buildings for a student
  app.get('/api/student/buildings/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { userId } = req.params;
    const buildings = db.prepare(`
      SELECT b.*
      FROM buildings b
      LEFT JOIN users u ON u.id = ?
      LEFT JOIN user_building_visibility ubv ON b.id = ubv.buildingId AND ubv.userId = u.id
      LEFT JOIN group_building_visibility gbv ON b.id = gbv.buildingId AND gbv.groupId = u.groupId
      WHERE COALESCE(ubv.isVisible, gbv.isVisible, 1) = 1
      ORDER BY b.orderIndex ASC
    `).all(userId);
    res.json(buildings);
  });

  // Get student projects with progress for a specific building
  app.get('/api/student/buildings/:buildingId/projects/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { buildingId, userId } = req.params;
    if (!isBuildingVisibleTo(userId, buildingId)) {
      return res.status(403).json({ error: 'Building not available' });
    }
    const projects = db.prepare('SELECT * FROM projects WHERE buildingId = ? ORDER BY orderIndex ASC').all(buildingId) as any[];
    const states = projectStatesFor(userId, buildingId);

    // Which homework the student already handed in — drives the door badge.
    const handedIn = new Set(
      (db.prepare('SELECT DISTINCT projectId FROM homework_submissions WHERE userId = ?').all(userId) as any[])
        .map(r => r.projectId)
    );
    const passedHomework = new Set(
      (db.prepare('SELECT DISTINCT projectId FROM homework_submissions WHERE userId = ? AND passed = 1').all(userId) as any[])
        .map(r => r.projectId)
    );

    const result = projects.map((p) => {
      try { p.tags = JSON.parse(p.tags); } catch { p.tags = []; }
      delete p.homeworkChecks;
      p.projectType = p.projectType || 'lesson';
      if (p.projectType === 'homework') {
        p.homeworkSubmitted = handedIn.has(p.id);
        p.homeworkPassed = passedHomework.has(p.id);
      }
      return { ...p, state: states.get(Number(p.id)) || 'locked' };
    });

    res.json(result);
  });

  // Start learning a project (Student)
  app.post('/api/student/projects/:projectId/start', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    const { userId } = req.body;
    if (!userId) {
      res.status(400).json({ success: false, message: 'userId required' });
      return;
    }
    if (!requireProjectOpen(req, res, projectId)) return;

    const existing = db.prepare('SELECT * FROM user_progress WHERE userId = ? AND projectId = ?').get(userId, projectId) as any;
    if (!existing) {
      db.prepare('INSERT INTO user_progress (userId, projectId, state) VALUES (?, ?, ?)').run(userId, projectId, 'in-progress');
    } else if (existing.state === 'unlocked') {
      db.prepare('UPDATE user_progress SET state = ? WHERE userId = ? AND projectId = ?').run('in-progress', userId, projectId);
    }
    res.json({ success: true });
  });

  // Complete a project (Student) — awards 1 BlockCoin (deduplicated). No coin if
  // a quiz question of this lesson needed two wrong tries (counted server-side);
  // the client's noScore can only withhold the coin, never grant it.
  app.post('/api/student/projects/:projectId/complete', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    const { userId } = req.body;
    if (!userId) {
      res.status(400).json({ success: false, message: 'userId required' });
      return;
    }
    if (!requireProjectOpen(req, res, projectId)) return;
    const noScore = !!req.body.noScore || projectHasPenalty(userId, projectId);

    // Homework lessons cannot be finished before the file was handed in — the
    // article was never open, so a completion here would be bogus.
    if (isHomeworkProject(projectId) && !hasHandedInHomework(userId, projectId)) {
      res.status(403).json({ success: false, message: 'Bitte zuerst die Hausaufgabe abgeben.' });
      return;
    }

    // Without an interactive version the lesson is its article: it is finished
    // by completing every published segment (whose quizzes the server grades),
    // not by calling this route directly.
    const proj = db.prepare('SELECT id, interactiveWidgetId, lessonDisplay FROM projects WHERE id = ?').get(projectId) as any;
    if (!hasActiveInteractiveVersion(proj, getLessonWidgetIds())) {
      const open = db.prepare(`
        SELECT COUNT(*) AS c FROM project_segments ps
        WHERE ps.projectId = ? AND ps.isPublished = 1 AND NOT EXISTS (
          SELECT 1 FROM user_segment_progress usp
          WHERE usp.segmentId = ps.id AND usp.userId = ? AND usp.state = 'completed'
        )
      `).get(projectId, userId) as { c: number };
      if (open.c > 0) {
        res.status(403).json({ success: false, message: 'Bitte zuerst alle Abschnitte abschließen.' });
        return;
      }
    }

    const existing = db.prepare('SELECT * FROM user_progress WHERE userId = ? AND projectId = ?').get(userId, projectId) as any;
    if (existing) {
      db.prepare('UPDATE user_progress SET state = ? WHERE userId = ? AND projectId = ?').run('completed', userId, projectId);
    } else {
      db.prepare('INSERT INTO user_progress (userId, projectId, state) VALUES (?, ?, ?)').run(userId, projectId, 'completed');
    }

    // Award 1 BlockCoin if not already awarded and student has not triggered the no-score penalty
    let coinAwarded = false;
    const alreadyAwarded = db.prepare(
      'SELECT id FROM coin_transactions WHERE userId = ? AND refType = ? AND refId = ?'
    ).get(userId, 'project_complete', String(projectId));
    if (!alreadyAwarded && !noScore) {
      db.prepare('INSERT INTO coin_transactions (userId, amount, reason, refType, refId) VALUES (?, ?, ?, ?, ?)')
        .run(userId, 1, 'Completed a project', 'project_complete', String(projectId));
      db.prepare('UPDATE users SET coins = coins + 1 WHERE id = ?').run(userId);
      coinAwarded = true;
    }

    res.json({ success: true, coinAwarded });
  });

  // Get single project
  app.get('/api/projects/:id', authMiddleware, (req: AuthRequest, res: Response) => {
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id) as any;
    const asStudent = !isRealTeacher(req.user);
    if (project && asStudent && !requireProjectOpen(req, res, project.id)) return;
    if (project) {
      try { project.tags = JSON.parse(project.tags); } catch { project.tags = []; }
      try { project.homeworkChecks = JSON.parse(project.homeworkChecks); } catch { project.homeworkChecks = []; }
      project.projectType = project.projectType || 'lesson';
      // Rows saved before the editor's "empty" markup was normalised.
      if (!hasAssignmentInstructions(project.assignmentInstructions)) project.assignmentInstructions = '';

      const unlocked = homeworkContentUnlocked(req.user, project);
      project.homeworkLocked = !unlocked;

      const segments = db.prepare('SELECT * FROM project_segments WHERE projectId = ? ORDER BY orderIndex ASC').all(project.id) as any[];
      segments.forEach(seg => {
         try { seg.quizzes = JSON.parse(seg.quizzes); } catch { seg.quizzes = []; }
         try { seg.quizzesZh = JSON.parse(seg.quizzesZh); } catch { seg.quizzesZh = []; }
         try { seg.quizzesDe = JSON.parse(seg.quizzesDe); } catch { seg.quizzesDe = []; }
         seg.isPublished = !!seg.isPublished;
         seg.isLocked = !!seg.isLocked;
         // Hiding the article client-side would not be hiding it at all: strip
         // the content server-side until the homework has been handed in.
         if (!unlocked) {
           seg.content = '';
           seg.contentZh = '';
           seg.contentDe = '';
           seg.quizzes = [];
           seg.quizzesZh = [];
           seg.quizzesDe = [];
         }
      });
      project.segments = asStudent ? studentSegments(req.user!.id, segments) : segments;

      // The interactive version is lesson content too, so it stays closed
      // exactly as long as the article does.
      const interactiveWidget = project.interactiveWidgetId
        ? db.prepare('SELECT id, name, entryFile FROM widgets WHERE id = ?').get(project.interactiveWidgetId)
        : null;
      project.interactiveWidget = unlocked ? interactiveWidget || null : null;
      if (!unlocked) project.interactiveWidgetId = null;

      if (req.user && req.user.role !== 'teacher') {
        project.homeworkStatus = project.projectType === 'homework'
          ? buildHomeworkStatus(req.user.id, project)
          : null;
        const assignmentRow = db.prepare(
          'SELECT * FROM assignment_submissions WHERE userId = ? AND projectId = ?'
        ).get(req.user.id, project.id);
        project.assignmentSubmission = parseAssignmentRow(assignmentRow);
      }

      res.json(project);
    } else {
      res.status(404).json({ error: 'Not found' });
    }
  });

  // Get single project progress
  app.get('/api/student/projects/:projectId/progress/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId } = req.params;
    if (!requireProjectOpen(req, res, projectId)) return;
    syncProjectCompletion(userId, projectId);
    const prog = db.prepare('SELECT * FROM user_progress WHERE userId = ? AND projectId = ?').get(userId, projectId) as any;
    
    const segmentProgress = db.prepare(`
      SELECT usp.segmentId, usp.state 
      FROM user_segment_progress usp 
      JOIN project_segments ps ON usp.segmentId = ps.id 
      WHERE usp.userId = ? AND ps.projectId = ?
    `).all(userId, projectId) as any[];
    
    // Wrong tries survive a reload, so revealed answers stay revealed.
    const wrongRows = db.prepare(`
      SELECT q.refId, q.question, q.wrong FROM quiz_wrong_answers q
      JOIN project_segments ps ON q.kind = 'segment' AND q.refId = ps.id
      WHERE q.userId = ? AND ps.projectId = ?
    `).all(userId, projectId) as { refId: number; question: string; wrong: number }[];
    const quizWrongAttempts: Record<number, Record<string, number>> = {};
    wrongRows.forEach(r => { (quizWrongAttempts[r.refId] ||= {})[r.question] = r.wrong; });

    res.json({
      ...(prog || { state: 'locked' }),
      segmentProgress: segmentProgress.reduce((acc: any, p: any) => { acc[p.segmentId] = p.state; return acc; }, {}),
      quizWrongAttempts,
    });
  });

  // Check the answers of an article quiz (Student). Graded here against the
  // stored quiz; every wrong answer counts as a try. Practising a completed
  // segment again is not counted.
  app.post('/api/student/segments/:segmentId/check', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { segmentId } = req.params;
    const { userId } = req.body;
    if (!userId) {
      res.status(400).json({ success: false, message: 'userId required' });
      return;
    }
    const seg = requireOpenSegment(req, res, segmentId);
    if (!seg) return;
    if (isHomeworkProject(seg.projectId) && !hasHandedInHomework(userId, seg.projectId)) {
      res.status(403).json({ success: false, message: 'Bitte zuerst die Hausaufgabe abgeben.' });
      return;
    }
    const quizzes = segmentQuizzes(seg);
    const answers = req.body.answers && typeof req.body.answers === 'object' ? req.body.answers : {};
    const results = gradeAnswers(quizzes, answers);

    const done = db.prepare(
      "SELECT 1 FROM user_segment_progress WHERE userId = ? AND segmentId = ? AND state = 'completed'"
    ).get(userId, segmentId);
    if (!done) {
      db.transaction(() => {
        results.forEach((ok, i) => { if (ok === false) recordWrongAnswer(userId, 'segment', seg.id, String(i)); });
      })();
    }
    const wrongAttempts = wrongCounts(userId, 'segment', seg.id);
    // The classroom no longer has the answer key: it gets, per question, which
    // picks were wrong, and the answer once it was found or needed two tries.
    const reveal: Record<number, ReturnType<typeof revealAnswer>> = {};
    quizzes.forEach((q, i) => {
      if (done || results[i] === true || (wrongAttempts[String(i)] || 0) >= WRONG_TRIES_FOR_PENALTY) reveal[i] = revealAnswer(q);
    });
    res.json({
      success: true,
      results,
      wrongPicks: quizzes.map((q, i) => wrongPicks(q, cleanAnswer(answers[i]))),
      reveal,
      wrongAttempts,
    });
  });

  // One answer in the quiz of an interactive lesson (Student). The page grades
  // itself (it runs sandboxed in the browser); we count the wrong tries.
  // Replays of a completed lesson are not counted.
  app.post('/api/student/projects/:projectId/quiz-answer', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    const { userId, correct } = req.body;
    const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId) as any;
    if (!project || !userId) {
      res.status(404).json({ success: false, message: 'Project not found' });
      return;
    }
    if (!requireProjectOpen(req, res, project.id)) return;
    const done = db.prepare(
      "SELECT 1 FROM user_progress WHERE userId = ? AND projectId = ? AND state = 'completed'"
    ).get(userId, projectId);
    if (!done && correct !== true) {
      recordWrongAnswer(userId, 'interactive', project.id, cleanQuestionKey(req.body.question));
    }
    res.json({ success: true });
  });

  // Reading position inside an interactive lesson page (see LESSON_BRIDGE
  // saveState/loadState). The page is sandboxed and has no storage of its own.
  const MAX_LESSON_STATE = 20000;
  app.get('/api/student/projects/:projectId/lesson-state/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId } = req.params;
    if (!requireProjectOpen(req, res, projectId)) return;
    const row = db.prepare('SELECT state FROM interactive_lesson_state WHERE userId = ? AND projectId = ?').get(userId, projectId) as any;
    res.json({ state: row ? row.state : null });
  });

  app.put('/api/student/projects/:projectId/lesson-state', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    const { userId, state } = req.body;
    const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId) as any;
    if (!project || !userId) {
      res.status(404).json({ success: false, message: 'Project not found' });
      return;
    }
    if (!requireProjectOpen(req, res, project.id)) return;
    if (state === null) {
      db.prepare('DELETE FROM interactive_lesson_state WHERE userId = ? AND projectId = ?').run(userId, project.id);
      res.json({ success: true });
      return;
    }
    if (typeof state !== 'string' || state.length > MAX_LESSON_STATE) {
      res.status(400).json({ success: false, message: 'Invalid state' });
      return;
    }
    try { JSON.parse(state); } catch {
      res.status(400).json({ success: false, message: 'Invalid state' });
      return;
    }
    db.prepare(`
      INSERT INTO interactive_lesson_state (userId, projectId, state, updatedAt) VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(userId, projectId) DO UPDATE SET state = excluded.state, updatedAt = excluded.updatedAt
    `).run(userId, project.id, state);
    res.json({ success: true });
  });

  // Complete a segment (Student) — awards 1 BlockCoin, unless a quiz question
  // of this segment needed two wrong tries (counted server-side).
  app.post('/api/student/segments/:segmentId/complete', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { segmentId } = req.params;
    const { userId } = req.body;
    if (!userId) {
      res.status(400).json({ success: false, message: 'userId required' });
      return;
    }
    const owner = requireOpenSegment(req, res, segmentId);
    if (!owner) return;
    const noScore = !!req.body.noScore || segmentHasPenalty(userId, segmentId);

    if (isHomeworkProject(owner.projectId) && !hasHandedInHomework(userId, owner.projectId)) {
      res.status(403).json({ success: false, message: 'Bitte zuerst die Hausaufgabe abgeben.' });
      return;
    }

    const existing = db.prepare('SELECT * FROM user_segment_progress WHERE userId = ? AND segmentId = ?').get(userId, segmentId) as any;
    // A segment with a quiz is completed by answering all of it right; the
    // answers are graded here again, so skipping the quiz earns nothing.
    if (!existing) {
      const quizzes = segmentQuizzes(owner);
      const answers = req.body.answers && typeof req.body.answers === 'object' ? req.body.answers : {};
      if (quizzes.length > 0 && !gradeAnswers(quizzes, answers).every(ok => ok === true)) {
        res.status(400).json({ success: false, message: 'Bitte zuerst alle Fragen richtig beantworten.' });
        return;
      }
    }
    if (!existing) {
      db.prepare('INSERT INTO user_segment_progress (userId, segmentId, state) VALUES (?, ?, ?)').run(userId, segmentId, 'completed');
    }

    let coinAwarded = false;
    const alreadyAwarded = db.prepare(
      'SELECT id FROM coin_transactions WHERE userId = ? AND refType = ? AND refId = ?'
    ).get(userId, 'segment_complete', String(segmentId));

    if (!alreadyAwarded && !noScore) {
      db.prepare('INSERT INTO coin_transactions (userId, amount, reason, refType, refId) VALUES (?, ?, ?, ?, ?)')
        .run(userId, 1, 'Completed a learning segment', 'segment_complete', String(segmentId));
      db.prepare('UPDATE users SET coins = coins + 1 WHERE id = ?').run(userId);
      coinAwarded = true;
    }

    // If this was the last published segment, mark the whole project completed
    // so the room door immediately reflects the finished state.
    const seg = db.prepare('SELECT projectId FROM project_segments WHERE id = ?').get(segmentId) as any;
    if (seg) syncProjectCompletion(userId, seg.projectId);

    res.json({ success: true, coinAwarded });
  });

  // ─── Homework Routes ─────────────────────────────────────────────

  // Current homework state for a student (attempts, latest test result)
  app.get('/api/student/projects/:projectId/homework/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId } = req.params;
    const project = db.prepare('SELECT id, projectType FROM projects WHERE id = ?').get(projectId) as any;
    if (!project) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (!requireProjectOpen(req, res, project.id)) return;
    const status = buildHomeworkStatus(userId, project);
    const history = (db.prepare(
      'SELECT * FROM homework_submissions WHERE userId = ? AND projectId = ? ORDER BY createdAt DESC, id DESC LIMIT 20'
    ).all(userId, projectId) as any[]).map(parseSubmissionRow);
    res.json({ ...status, history });
  });

  // Hand in a homework file — the system tests it, then opens the article.
  //
  // Passing the tests awards one BlockCoin (once per project), on top of
  // whatever the finished lesson pays. Failing them still opens the article,
  // so the lesson can be completed for that normal reward either way.
  app.post('/api/student/projects/:projectId/homework', authMiddleware, (req: AuthRequest, res: Response) => {
    homeworkUpload.single('file')(req, res, (err) => {
      if (err) {
        res.status(400).json({ success: false, message: err.message });
        return;
      }
      if (!req.file) {
        res.status(400).json({ success: false, message: 'Keine Datei hochgeladen.' });
        return;
      }

      const cleanUp = () => { try { fs.unlinkSync(req.file!.path); } catch {} };
      const { projectId } = req.params;
      const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as any;

      if (!project) {
        cleanUp();
        res.status(404).json({ success: false, message: 'Projekt nicht gefunden.' });
        return;
      }
      if (!canOpenProject(req.user, project.id)) {
        cleanUp();
        res.status(403).json({ success: false, message: 'Diese Lektion ist noch gesperrt.' });
        return;
      }
      if (project.projectType !== 'homework') {
        cleanUp();
        res.status(400).json({ success: false, message: 'Dieses Projekt nimmt keine Hausaufgaben an.' });
        return;
      }

      // Multer already wrote the file, so the extension is re-checked here in
      // case the original name carried a second, disallowed extension.
      const originalName = path.basename(req.file.originalname).slice(0, 200);
      let run;
      try {
        run = runHomeworkTests(req.file.path, originalName, (() => {
          try { return JSON.parse(project.homeworkChecks || '[]'); } catch { return []; }
        })());
      } catch (testError: any) {
        cleanUp();
        res.status(500).json({ success: false, message: `Test fehlgeschlagen: ${testError.message}` });
        return;
      }

      // Teachers can try their own checks without it counting for anyone.
      if (req.user?.role === 'teacher') {
        cleanUp();
        res.json({ success: true, dryRun: true, ...run, coinAwarded: false });
        return;
      }

      const userId = req.user!.id;

      // Cheap brake against a script hammering the endpoint: real children do
      // not hand in twice within five seconds.
      const lastAttempt = db.prepare(`
        SELECT createdAt FROM homework_submissions
        WHERE userId = ? AND projectId = ? ORDER BY createdAt DESC, id DESC LIMIT 1
      `).get(userId, project.id) as any;
      if (lastAttempt) {
        // SQLite stores UTC without a zone marker.
        const age = Date.now() - new Date(lastAttempt.createdAt + 'Z').getTime();
        if (age >= 0 && age < HOMEWORK_COOLDOWN_MS) {
          cleanUp();
          res.status(429).json({ success: false, message: 'Einen Moment bitte — probiere es in ein paar Sekunden noch einmal.' });
          return;
        }
      }

      const info = db.prepare(`
        INSERT INTO homework_submissions (userId, projectId, fileName, storedName, fileSize, passed, score, total, results)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        userId, project.id, originalName, path.basename(req.file.filename), req.file.size,
        run.passed ? 1 : 0, run.score, run.total, JSON.stringify(run.results),
      );

      // Keep the history, drop the old files.
      pruneHomeworkFiles(userId, project.id);

      // One coin per project for handing something in — the automatic test
      // result does not gate the coin, only the article (which is already
      // open by the time we get here). Checking both refTypes covers rows
      // from before this was changed from pass-gated to submit-gated.
      let coinAwarded = false;
      const alreadyAwarded = db.prepare(
        "SELECT id FROM coin_transactions WHERE userId = ? AND refId = ? AND refType IN ('homework_submit', 'homework_pass')"
      ).get(userId, String(project.id));
      if (!alreadyAwarded) {
        db.prepare('INSERT INTO coin_transactions (userId, amount, reason, refType, refId) VALUES (?, ?, ?, ?, ?)')
          .run(userId, 1, 'Hausaufgabe abgegeben', 'homework_submit', String(project.id));
        db.prepare('UPDATE users SET coins = coins + 1 WHERE id = ?').run(userId);
        coinAwarded = true;
      }

      // Handing in starts the lesson, so the door stops looking untouched.
      const progress = db.prepare('SELECT state FROM user_progress WHERE userId = ? AND projectId = ?').get(userId, project.id) as any;
      if (!progress) {
        db.prepare('INSERT INTO user_progress (userId, projectId, state) VALUES (?, ?, ?)').run(userId, project.id, 'in-progress');
      } else if (progress.state === 'unlocked') {
        db.prepare('UPDATE user_progress SET state = ? WHERE userId = ? AND projectId = ?').run('in-progress', userId, project.id);
      }

      res.json({
        success: true,
        submissionId: info.lastInsertRowid,
        coinAwarded,
        ...run,
      });
    });
  });

  // Teacher: all hand-ins, newest first (optionally filtered)
  app.get('/api/homework/submissions', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId, onlyLatest } = req.query as Record<string, string>;
    const where: string[] = [];
    const params: any[] = [];
    if (projectId) { where.push('hs.projectId = ?'); params.push(projectId); }
    if (userId) { where.push('hs.userId = ?'); params.push(userId); }

    const rows = db.prepare(`
      SELECT hs.*, u.username AS studentUsername, u.name AS studentName, p.title AS projectTitle
      FROM homework_submissions hs
      JOIN users u ON u.id = hs.userId
      JOIN projects p ON p.id = hs.projectId
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY hs.createdAt DESC, hs.id DESC
      LIMIT 500
    `).all(...params) as any[];

    // "Latest per student and project" is what the overview table wants.
    const filtered = onlyLatest === '1'
      ? rows.filter((row, index) => rows.findIndex(r => r.userId === row.userId && r.projectId === row.projectId) === index)
      : rows;

    res.json(filtered.map(parseSubmissionRow));
  });

  // Download a hand-in (teacher, or the student who handed it in)
  app.get('/api/homework/submissions/:id/file', authMiddleware, (req: AuthRequest, res: Response) => {
    const row = db.prepare('SELECT * FROM homework_submissions WHERE id = ?').get(req.params.id) as any;
    if (!row) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (req.user?.role !== 'teacher' && req.user?.id !== row.userId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    // Superseded attempts keep their result but lose their file.
    if (!row.storedName) {
      res.status(410).json({ error: 'Diese Datei wurde durch eine neuere Abgabe ersetzt.' });
      return;
    }

    // storedName comes from multer, but resolve-and-verify anyway so a
    // tampered row can never escape the homework directory.
    const filePath = path.resolve(homeworkDir, row.storedName);
    if (!filePath.startsWith(homeworkDir + path.sep) || !fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Datei nicht mehr vorhanden' });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.download(filePath, row.fileName);
  });

  // ─── Assignment Routes (free-form: screenshot / URL / text) ──────

  // Current student's hand-in for a project, if any.
  app.get('/api/student/projects/:projectId/assignment/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId } = req.params;
    if (!requireProjectOpen(req, res, projectId)) return;
    const row = db.prepare(
      'SELECT * FROM assignment_submissions WHERE userId = ? AND projectId = ?'
    ).get(userId, projectId);
    res.json(parseAssignmentRow(row));
  });

  // Hand in (or overwrite) a screenshot / URL / text assignment. Awards one
  // BlockCoin the first time a student hands something in for a project;
  // resubmitting to fix or replace an answer does not pay again.
  app.post('/api/student/projects/:projectId/assignment', authMiddleware, (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    const userId = req.user!.id;
    const { submissionType, content } = req.body;

    if (submissionType !== 'image' && submissionType !== 'url' && submissionType !== 'text') {
      res.status(400).json({ success: false, message: 'Ungültiger Abgabetyp.' });
      return;
    }
    const raw = typeof content === 'string' ? content.trim() : '';
    if (!raw) {
      res.status(400).json({ success: false, message: 'Bitte etwas eingeben, bevor du abgibst.' });
      return;
    }

    const project = db.prepare('SELECT id, assignmentInstructions FROM projects WHERE id = ?').get(projectId) as any;
    if (!project) {
      res.status(404).json({ success: false, message: 'Projekt nicht gefunden.' });
      return;
    }
    if (!requireProjectOpen(req, res, project.id)) return;
    // Without instructions the teacher never enabled the assignment, so there
    // is nothing to hand in — and no coin to earn.
    if (!hasAssignmentInstructions(project.assignmentInstructions)) {
      res.status(400).json({ success: false, message: 'Für dieses Projekt gibt es keine Aufgabe zum Abgeben.' });
      return;
    }

    let stored = raw;
    if (submissionType === 'image') {
      // Must be a file this student uploaded themselves via /api/upload —
      // not an arbitrary URL and not someone else's file (which the teacher
      // could later delete along with the hand-in).
      const uploadedName = uploadFilenameFromUrl(raw);
      const uploadOwner = uploadedName
        ? db.prepare('SELECT userId FROM upload_owners WHERE filename = ?').get(uploadedName) as any
        : null;
      if (!uploadOwner || uploadOwner.userId !== userId) {
        res.status(400).json({ success: false, message: 'Bitte zuerst ein Bild hochladen.' });
        return;
      }
    } else if (submissionType === 'url') {
      if (!/^https?:\/\/\S+$/i.test(raw) || raw.length > 2000) {
        res.status(400).json({ success: false, message: 'Das sieht nicht nach einem gültigen Link aus.' });
        return;
      }
    } else {
      if (raw.length > 5000) {
        res.status(400).json({ success: false, message: 'Der Text ist zu lang (maximal 5000 Zeichen).' });
        return;
      }
    }

    const existing = db.prepare(
      'SELECT id, submissionType, content FROM assignment_submissions WHERE userId = ? AND projectId = ?'
    ).get(userId, projectId) as any;
    if (existing) {
      db.prepare(
        "UPDATE assignment_submissions SET submissionType = ?, content = ?, updatedAt = datetime('now') WHERE id = ?"
      ).run(submissionType, stored, existing.id);
      // The replaced screenshot is no longer referenced — free its disk space.
      if (existing.submissionType === 'image') removeAssignmentImage(existing.content, userId);
    } else {
      db.prepare(
        'INSERT INTO assignment_submissions (userId, projectId, submissionType, content) VALUES (?, ?, ?, ?)'
      ).run(userId, project.id, submissionType, stored);
    }

    let coinAwarded = false;
    const alreadyAwarded = db.prepare(
      "SELECT id FROM coin_transactions WHERE userId = ? AND refId = ? AND refType = 'assignment_submit'"
    ).get(userId, String(project.id));
    if (!alreadyAwarded) {
      db.prepare('INSERT INTO coin_transactions (userId, amount, reason, refType, refId) VALUES (?, ?, ?, ?, ?)')
        .run(userId, 1, 'Aufgabe abgegeben', 'assignment_submit', String(project.id));
      db.prepare('UPDATE users SET coins = coins + 1 WHERE id = ?').run(userId);
      coinAwarded = true;
    }

    const row = db.prepare(
      'SELECT * FROM assignment_submissions WHERE userId = ? AND projectId = ?'
    ).get(userId, project.id);
    res.json({ success: true, coinAwarded, submission: parseAssignmentRow(row) });
  });

  // Teacher: all assignment hand-ins, newest first (optionally filtered)
  app.get('/api/assignments/submissions', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { projectId, userId } = req.query as Record<string, string>;
    const where: string[] = [];
    const params: any[] = [];
    if (projectId) { where.push('a.projectId = ?'); params.push(projectId); }
    if (userId) { where.push('a.userId = ?'); params.push(userId); }

    const rows = db.prepare(`
      SELECT a.*, u.username AS studentUsername, u.name AS studentName, p.title AS projectTitle
      FROM assignment_submissions a
      JOIN users u ON u.id = a.userId
      JOIN projects p ON p.id = a.projectId
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.updatedAt DESC, a.id DESC
      LIMIT 500
    `).all(...params) as any[];

    res.json(rows.map(parseAssignmentRow));
  });

  // Teacher: download a hand-in — the screenshot file, or the text as .txt.
  // (A URL hand-in has nothing stored on the server to download.)
  app.get('/api/assignments/submissions/:id/download', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const row = db.prepare(`
      SELECT a.*, u.username AS studentUsername, p.title AS projectTitle
      FROM assignment_submissions a
      JOIN users u ON u.id = a.userId
      JOIN projects p ON p.id = a.projectId
      WHERE a.id = ?
    `).get(req.params.id) as any;
    if (!row) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const baseName = `${row.studentUsername}_${row.projectTitle}`.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 100);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (row.submissionType === 'text') {
      res.attachment(`${baseName}.txt`).type('text/plain; charset=utf-8').send(row.content);
      return;
    }
    if (row.submissionType === 'image') {
      const filename = uploadFilenameFromUrl(row.content);
      const filePath = filename ? path.resolve(uploadsDir, filename) : '';
      if (!filename || !filePath.startsWith(uploadsDir + path.sep) || !fs.existsSync(filePath)) {
        res.status(404).json({ error: 'Datei nicht mehr vorhanden' });
        return;
      }
      res.download(filePath, `${baseName}${path.extname(filename)}`);
      return;
    }
    res.status(400).json({ error: 'Ein Link kann nicht heruntergeladen werden.' });
  });

  // Teacher: delete a hand-in (and its screenshot file) to free server space.
  app.delete('/api/assignments/submissions/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const row = db.prepare('SELECT * FROM assignment_submissions WHERE id = ?').get(req.params.id) as any;
    if (!row) {
      res.status(404).json({ success: false, message: 'Not found' });
      return;
    }
    db.prepare('DELETE FROM assignment_submissions WHERE id = ?').run(row.id);
    if (row.submissionType === 'image') removeAssignmentImage(row.content, row.userId);
    res.json({ success: true });
  });

  // Teacher: per assignment-enabled project, every student with a
  // submitted / not-submitted flag — answers "who still owes me this one?".
  app.get('/api/assignments/overview', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const allProjects = db.prepare(`
      SELECT p.id, p.title, p.assignmentInstructions, b.name AS buildingName
      FROM projects p
      LEFT JOIN buildings b ON b.id = p.buildingId
      ORDER BY p.buildingId ASC, p.orderIndex ASC
    `).all() as any[];
    const students = db.prepare(
      "SELECT id, username, name FROM users WHERE role = 'student' AND isPreview = 0 ORDER BY username ASC"
    ).all() as any[];
    const subs = db.prepare(
      'SELECT userId, projectId, submissionType, updatedAt FROM assignment_submissions'
    ).all() as any[];

    // A project stays listed after the teacher switches its assignment off
    // as long as hand-ins remain, so they can still be downloaded or deleted.
    const projects = allProjects.filter(p =>
      hasAssignmentInstructions(p.assignmentInstructions) || subs.some(s => s.projectId === p.id)
    );

    res.json(projects.map(p => {
      const rows = students.map(s => {
        const sub = subs.find(x => x.userId === s.id && x.projectId === p.id);
        return {
          userId: s.id,
          username: s.username,
          name: s.name,
          submitted: !!sub,
          submissionType: sub?.submissionType ?? null,
          updatedAt: sub?.updatedAt ?? null,
        };
      });
      return {
        projectId: p.id,
        projectTitle: p.title,
        buildingName: p.buildingName,
        submittedCount: rows.filter(r => r.submitted).length,
        studentCount: rows.length,
        students: rows,
      };
    }));
  });

  // ─── Teacher Routes (authenticated + teacher only) ───────────────

  // Get all students
  app.get('/api/users', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const users = db.prepare(
      'SELECT id, username, role, name, avatar, coins, groupId, lastLoginAt, lastPagePath, lastPageAt FROM users WHERE role = ? AND isPreview = 0'
    ).all('student') as any[];
    users.forEach(u => { u.lastPageLabel = describePagePath(u.lastPagePath); });
    res.json(users);
  });

  // Add new student
  app.post('/api/users', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { username, password } = req.body;
    try {
      const hashedPassword = bcrypt.hashSync(password, 10);
      const result = db.prepare('INSERT INTO users (username, password, role) VALUES (?, ?, ?)')
        .run(username, hashedPassword, 'student');
      res.json({ success: true, id: result.lastInsertRowid });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // Update student
  app.put('/api/users/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { username, password } = req.body;
    try {
      if (username && password) {
        const hashedPassword = bcrypt.hashSync(password, 10);
        db.prepare('UPDATE users SET username = ?, password = ?, tokenVersion = tokenVersion + 1 WHERE id = ? AND role = ?')
          .run(username, hashedPassword, id, 'student');
      } else if (password) {
        // A new password set by the teacher logs the student out everywhere.
        const hashedPassword = bcrypt.hashSync(password, 10);
        db.prepare('UPDATE users SET password = ?, tokenVersion = tokenVersion + 1 WHERE id = ? AND role = ?')
          .run(hashedPassword, id, 'student');
      } else if (username) {
        db.prepare('UPDATE users SET username = ? WHERE id = ? AND role = ?')
          .run(username, id, 'student');
      }
      res.json({ success: true });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  });

  // Delete student
  app.delete('/api/users/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    // The submission rows cascade, but their files on disk would not.
    deleteHomeworkFilesFor('userId', id);
    deleteAssignmentFilesFor('userId', id);
    db.prepare('DELETE FROM users WHERE id = ? AND role = ?').run(id, 'student');
    res.json({ success: true });
  });

  // Get student progress (Teacher)
  app.get('/api/users/:id/progress', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const progress = db.prepare(`
      SELECT p.id as projectId, p.title, p.buildingId, b.name as buildingName, up.state 
      FROM projects p 
      LEFT JOIN buildings b ON p.buildingId = b.id
      LEFT JOIN user_progress up ON p.id = up.projectId AND up.userId = ?
      ORDER BY p.buildingId ASC, p.orderIndex ASC
    `).all(id);
    res.json(progress);
  });

  // Update student progress (Teacher)
  app.put('/api/users/:id/progress/:projectId', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id, projectId } = req.params;
    const { state } = req.body;

    if (state === 'locked') {
      db.prepare('DELETE FROM user_progress WHERE userId = ? AND projectId = ?').run(id, projectId);
    } else {
      const existing = db.prepare('SELECT * FROM user_progress WHERE userId = ? AND projectId = ?').get(id, projectId);
      if (existing) {
        db.prepare('UPDATE user_progress SET state = ? WHERE userId = ? AND projectId = ?').run(state, id, projectId);
      } else {
        db.prepare('INSERT INTO user_progress (userId, projectId, state) VALUES (?, ?, ?)').run(id, projectId, state);
      }
    }
    res.json({ success: true });
  });

  // ─── Buildings CRUD (Teacher) ────────────────────────────────────

  // Get all buildings
  app.get('/api/buildings', authMiddleware, (req: AuthRequest, res: Response) => {
    const buildings = db.prepare('SELECT * FROM buildings ORDER BY orderIndex ASC').all();
    res.json(buildings);
  });

  // Get single building
  app.get('/api/buildings/:id', authMiddleware, (req: AuthRequest, res: Response) => {
    const building = db.prepare('SELECT * FROM buildings WHERE id = ?').get(req.params.id);
    if (building) {
      res.json(building);
    } else {
      res.status(404).json({ error: 'Building not found' });
    }
  });

  // Get all buildings with visibility status for a student (Teacher)
  app.get('/api/users/:id/buildings', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const buildings = db.prepare(`
      SELECT b.*,
        COALESCE(ubv.isVisible, gbv.isVisible, 1) AS isVisible,
        gbv.isVisible AS groupVisible,
        ubv.isVisible IS NOT NULL AS isOverride
      FROM buildings b
      LEFT JOIN users u ON u.id = ?
      LEFT JOIN user_building_visibility ubv ON b.id = ubv.buildingId AND ubv.userId = u.id
      LEFT JOIN group_building_visibility gbv ON b.id = gbv.buildingId AND gbv.groupId = u.groupId
      ORDER BY b.orderIndex ASC
    `).all(id);
    res.json(buildings);
  });

  // Drop a student's own building setting so their group's setting applies again (Teacher)
  app.delete('/api/users/:id/buildings/:buildingId', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id, buildingId } = req.params;
    db.prepare('DELETE FROM user_building_visibility WHERE userId = ? AND buildingId = ?').run(id, buildingId);
    res.json({ success: true });
  });

  // Move a student into a group, or out of all groups with groupId = null (Teacher).
  // Their own building settings are cleared so the new group's settings apply.
  app.put('/api/users/:id/group', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const groupId = req.body.groupId == null || req.body.groupId === '' ? null : Number(req.body.groupId);
    if (groupId !== null && !db.prepare('SELECT 1 FROM student_groups WHERE id = ?').get(groupId)) {
      return res.status(400).json({ success: false, message: 'Group not found' });
    }
    db.transaction(() => {
      db.prepare('UPDATE users SET groupId = ? WHERE id = ? AND role = ?').run(groupId, id, 'student');
      db.prepare('DELETE FROM user_building_visibility WHERE userId = ?').run(id);
    })();
    res.json({ success: true });
  });

  // ─── Student Groups (Teacher) ────────────────────────────────────

  app.get('/api/groups', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const groups = db.prepare(`
      SELECT g.id, g.name, COUNT(u.id) AS memberCount
      FROM student_groups g
      LEFT JOIN users u ON u.groupId = g.id AND u.role = 'student' AND u.isPreview = 0
      GROUP BY g.id
      ORDER BY g.name COLLATE NOCASE ASC
    `).all();
    res.json(groups);
  });

  app.post('/api/groups', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Name is required' });
    const result = db.prepare('INSERT INTO student_groups (name) VALUES (?)').run(name);
    res.json({ success: true, id: result.lastInsertRowid });
  });

  app.put('/api/groups/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Name is required' });
    db.prepare('UPDATE student_groups SET name = ? WHERE id = ?').run(name, req.params.id);
    res.json({ success: true });
  });

  // Members fall back to "no group"; the group's building settings go with it.
  app.delete('/api/groups/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    db.transaction(() => {
      db.prepare('UPDATE users SET groupId = NULL WHERE groupId = ?').run(id);
      db.prepare('DELETE FROM group_building_visibility WHERE groupId = ?').run(id);
      db.prepare('DELETE FROM student_groups WHERE id = ?').run(id);
    })();
    res.json({ success: true });
  });

  app.get('/api/groups/:id/buildings', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const buildings = db.prepare(`
      SELECT b.*, COALESCE(gbv.isVisible, 1) AS isVisible
      FROM buildings b
      LEFT JOIN group_building_visibility gbv ON b.id = gbv.buildingId AND gbv.groupId = ?
      ORDER BY b.orderIndex ASC
    `).all(req.params.id);
    res.json(buildings);
  });

  // Show/hide a building for the whole group. Members' own settings for this
  // building are cleared, so the change reaches every member.
  app.put('/api/groups/:id/buildings/:buildingId', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id, buildingId } = req.params;
    const isVisible = req.body.isVisible ? 1 : 0;
    db.transaction(() => {
      db.prepare(`
        INSERT INTO group_building_visibility (groupId, buildingId, isVisible) VALUES (?, ?, ?)
        ON CONFLICT(groupId, buildingId) DO UPDATE SET isVisible = excluded.isVisible
      `).run(id, buildingId, isVisible);
      db.prepare(`
        DELETE FROM user_building_visibility
        WHERE buildingId = ? AND userId IN (SELECT id FROM users WHERE groupId = ?)
      `).run(buildingId, id);
    })();
    res.json({ success: true });
  });

  // Update building visibility for a student (Teacher)
  app.put('/api/users/:id/buildings/:buildingId', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id, buildingId } = req.params;
    const { isVisible } = req.body;

    const existing = db.prepare('SELECT * FROM user_building_visibility WHERE userId = ? AND buildingId = ?').get(id, buildingId);
    if (existing) {
      db.prepare('UPDATE user_building_visibility SET isVisible = ? WHERE userId = ? AND buildingId = ?').run(isVisible ? 1 : 0, id, buildingId);
    } else {
      db.prepare('INSERT INTO user_building_visibility (userId, buildingId, isVisible) VALUES (?, ?, ?)').run(id, buildingId, isVisible ? 1 : 0);
    }
    res.json({ success: true });
  });

  // Add new building
  app.post('/api/buildings', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { name, description, coverImage } = req.body;
    const maxOrder = db.prepare('SELECT MAX(orderIndex) as max FROM buildings').get() as { max: number };
    const orderIndex = (maxOrder.max || 0) + 1;

    const result = db.prepare('INSERT INTO buildings (name, description, coverImage, orderIndex) VALUES (?, ?, ?, ?)')
      .run(name, description, coverImage, orderIndex);

    res.json({ success: true, id: result.lastInsertRowid });
  });

  // Update building
  app.put('/api/buildings/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { name, description, coverImage } = req.body;
    db.prepare('UPDATE buildings SET name = ?, description = ?, coverImage = ? WHERE id = ?')
      .run(name, description, coverImage, id);
    res.json({ success: true });
  });

  // Delete building (cascade delete handled by FK constraints)
  app.delete('/api/buildings/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    // Cascade delete: projects and their progress are automatically deleted by FK ON DELETE CASCADE
    // Also clean up building visibility records
    db.prepare('DELETE FROM user_building_visibility WHERE buildingId = ?').run(id);
    db.prepare('DELETE FROM group_building_visibility WHERE buildingId = ?').run(id);
    db.prepare('DELETE FROM buildings WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // ─── Lesson export (Teacher) ─────────────────────────────────────
  // Download a lesson as an Obsidian note: <Title>/<Title>.md + images/ (+ files/).
  // A building export puts one such folder per lesson into a single zip.

  const exportProjectRow = (projectId: number | string) => {
    const project = db.prepare('SELECT p.*, b.name as buildingName FROM projects p LEFT JOIN buildings b ON p.buildingId = b.id WHERE p.id = ?').get(projectId) as any;
    if (!project) return null;
    try { project.tags = JSON.parse(project.tags); } catch { project.tags = []; }
    const segments = db.prepare('SELECT title, content, quizzes, isPublished FROM project_segments WHERE projectId = ? ORDER BY orderIndex ASC').all(project.id) as any[];
    return buildLessonExport(project, segments, readUploadFile);
  };

  const sendZip = (res: Response, zip: AdmZip, fileName: string) => {
    res.attachment(`${fileName}.zip`);
    res.type('application/zip');
    res.send(zip.toBuffer());
  };

  app.get('/api/projects/:id/export', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const lesson = exportProjectRow(req.params.id);
    if (!lesson) {
      res.status(404).json({ success: false, message: 'Projekt nicht gefunden' });
      return;
    }
    const zip = new AdmZip();
    for (const file of lesson.files) zip.addFile(`${lesson.folderName}/${file.path}`, file.data);
    addWarnings(zip, lesson.warnings);
    sendZip(res, zip, lesson.folderName);
  });

  // Adds one numbered folder per lesson ("01 Title/…") under `prefix`; returns
  // the warnings, each labelled with its folder.
  const addLessonsToZip = (zip: AdmZip, projectIds: number[], prefix = ''): string[] => {
    const used = new Set<string>();
    const warnings: string[] = [];
    projectIds.forEach((pid, index) => {
      const lesson = exportProjectRow(pid);
      if (!lesson) return;
      // Number the folders so they sort in course order.
      const base = `${String(index + 1).padStart(2, '0')} ${lesson.folderName}`;
      let folder = base;
      for (let i = 2; used.has(folder.toLowerCase()); i++) folder = `${base} (${i})`;
      used.add(folder.toLowerCase());
      for (const file of lesson.files) zip.addFile(`${prefix}${folder}/${file.path}`, file.data);
      warnings.push(...lesson.warnings.map(w => `${prefix}${folder}: ${w}`));
    });
    return warnings;
  };

  const addWarnings = (zip: AdmZip, warnings: string[]) => {
    if (warnings.length) zip.addFile('WARNUNGEN.txt', Buffer.from(warnings.join('\n') + '\n', 'utf8'));
  };

  app.get('/api/buildings/:id/export', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const building = db.prepare('SELECT * FROM buildings WHERE id = ?').get(req.params.id) as any;
    if (!building) {
      res.status(404).json({ success: false, message: 'Gebäude nicht gefunden' });
      return;
    }
    const projectIds = (db.prepare('SELECT id FROM projects WHERE buildingId = ? ORDER BY orderIndex ASC, id ASC').all(building.id) as any[]).map(r => r.id);
    const zip = new AdmZip();
    addWarnings(zip, addLessonsToZip(zip, projectIds));
    sendZip(res, zip, safeFileName(building.name, `Gebaeude-${building.id}`));
  });

  // Every lesson without an active interactive version, from all buildings:
  // <Building>/<NN Title>/<Title>.md + images/.
  app.get('/api/export/non-interactive', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const lessonWidgetIds = getLessonWidgetIds();
    const rows = db.prepare(`
      SELECT p.id, p.buildingId, p.interactiveWidgetId, p.lessonDisplay, b.name AS buildingName
      FROM projects p LEFT JOIN buildings b ON p.buildingId = b.id
      ORDER BY COALESCE(b.orderIndex, 999999) ASC, p.buildingId ASC, p.orderIndex ASC, p.id ASC
    `).all() as any[];
    const targets = rows.filter(r => !hasActiveInteractiveVersion(r, lessonWidgetIds));
    if (!targets.length) {
      res.status(404).json({ success: false, message: 'Keine nicht-interaktiven Lektionen gefunden.' });
      return;
    }

    const byBuilding = new Map<number, { name: string; ids: number[] }>();
    for (const r of targets) {
      const group = byBuilding.get(r.buildingId) || { name: r.buildingName || `Gebaeude-${r.buildingId}`, ids: [] };
      group.ids.push(r.id);
      byBuilding.set(r.buildingId, group);
    }

    const zip = new AdmZip();
    const usedBuildings = new Set<string>();
    const warnings: string[] = [];
    for (const [buildingId, group] of byBuilding) {
      const base = safeFileName(group.name, `Gebaeude-${buildingId}`);
      let folder = base;
      for (let i = 2; usedBuildings.has(folder.toLowerCase()); i++) folder = `${base} (${i})`;
      usedBuildings.add(folder.toLowerCase());
      warnings.push(...addLessonsToZip(zip, group.ids, `${folder}/`));
    }
    addWarnings(zip, warnings);
    sendZip(res, zip, 'Nicht-interaktive Lektionen');
  });

  // ─── Projects CRUD (Teacher) ─────────────────────────────────────

  // Get all projects
  app.get('/api/projects', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const projects = db.prepare('SELECT p.*, b.name as buildingName FROM projects p LEFT JOIN buildings b ON p.buildingId = b.id ORDER BY p.buildingId ASC, p.orderIndex ASC').all() as any[];
    const lessonWidgetIds = getLessonWidgetIds();

    const segments = db.prepare('SELECT * FROM project_segments ORDER BY projectId, orderIndex ASC').all() as any[];
    const segmentsByProject = segments.reduce((acc: any, seg: any) => {
      if (!acc[seg.projectId]) acc[seg.projectId] = [];
      try { seg.quizzes = JSON.parse(seg.quizzes); } catch { seg.quizzes = []; }
      try { seg.quizzesZh = JSON.parse(seg.quizzesZh); } catch { seg.quizzesZh = []; }
      try { seg.quizzesDe = JSON.parse(seg.quizzesDe); } catch { seg.quizzesDe = []; }
      seg.isPublished = !!seg.isPublished;
      seg.isLocked = !!seg.isLocked;
      acc[seg.projectId].push(seg);
      return acc;
    }, {});

    projects.forEach(p => {
      try { p.tags = JSON.parse(p.tags); } catch { p.tags = []; }
      try { p.homeworkChecks = JSON.parse(p.homeworkChecks); } catch { p.homeworkChecks = []; }
      p.projectType = p.projectType || 'lesson';
      p.hasInteractiveVersion = hasActiveInteractiveVersion(p, lessonWidgetIds);
      p.segments = segmentsByProject[p.id] || [];

      // This list is primarily the teacher's project table, but any logged-in
      // user can call it — so homework articles stay closed here as well.
      if (!homeworkContentUnlocked(req.user, p)) {
        p.homeworkLocked = true;
        p.homeworkChecks = [];
        p.segments = p.segments.map((seg: any) => ({ ...seg, content: '', contentZh: '', contentDe: '', quizzes: [], quizzesZh: [], quizzesDe: [] }));
      }
    });

    res.json(projects);
  });

  // Update project state (lock/unlock)
  app.put('/api/projects/:id/lock', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { isLocked } = req.body;
    db.prepare('UPDATE projects SET isLocked = ? WHERE id = ?').run(isLocked ? 1 : 0, id);
    // Unlocking is the moment a course goes live for students — announce it.
    if (!isLocked) notifyStudentsProjectRelease(id);
    res.json({ success: true });
  });

  // Add new project
  app.post('/api/projects', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { buildingId, title, titleZh = '', titleDe = '', description, descriptionZh = '', descriptionDe = '', scratchFileUrl, scratchProjectId, finalScratchFileUrl = '', finalScratchProjectId = '', coverImage, tags, segments, projectType, homeworkInstructions = '', homeworkChecks, assignmentInstructions = '', interactiveWidgetId, lessonDisplay } = req.body;
    const maxOrder = db.prepare('SELECT MAX(orderIndex) as max FROM projects WHERE buildingId = ?').get(buildingId) as { max: number };
    const orderIndex = (maxOrder.max || 0) + 1;

    const type = projectType === 'homework' ? 'homework' : 'lesson';

    const result = db.prepare('INSERT INTO projects (buildingId, title, titleZh, titleDe, description, descriptionZh, descriptionDe, scratchFileUrl, scratchProjectId, finalScratchFileUrl, finalScratchProjectId, coverImage, isLocked, orderIndex, tags, projectType, homeworkInstructions, homeworkChecks, assignmentInstructions, interactiveWidgetId, lessonDisplay) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(buildingId, title, titleZh, titleDe, description, descriptionZh, descriptionDe, scratchFileUrl, scratchProjectId, finalScratchFileUrl, finalScratchProjectId, coverImage, 1, orderIndex, JSON.stringify(tags || []), type, sanitizeHtml(homeworkInstructions || ''), JSON.stringify(normalizeChecks(homeworkChecks)), cleanAssignmentInstructions(assignmentInstructions), cleanInteractiveWidgetId(interactiveWidgetId), cleanLessonDisplay(lessonDisplay));

    const projectId = result.lastInsertRowid;

    if (Array.isArray(segments)) {
      const insertSegment = db.prepare('INSERT INTO project_segments (projectId, title, titleZh, titleDe, content, contentZh, contentDe, quizzes, quizzesZh, quizzesDe, isPublished, isLocked, orderIndex) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      segments.forEach((seg: any, index: number) => {
        const sanitizedContent = sanitizeHtml(seg.content || '');
        const sanitizedContentZh = sanitizeHtml(seg.contentZh || '');
        const sanitizedContentDe = sanitizeHtml(seg.contentDe || '');
        
        const sanitizeQs = (qs: any) => JSON.stringify((qs || []).map((q: any) => ({ ...q, question: sanitizeHtml(q.question || ''), explanation: sanitizeHtml(q.explanation || '') })));

        insertSegment.run(
          projectId, 
          seg.title || '', seg.titleZh || '', seg.titleDe || '', 
          sanitizedContent, sanitizedContentZh, sanitizedContentDe, 
          sanitizeQs(seg.quizzes), sanitizeQs(seg.quizzesZh), sanitizeQs(seg.quizzesDe),
          seg.isPublished ? 1 : 0, seg.isLocked ? 1 : 0, index + 1
        );
      });
    }

    res.json({ success: true, id: projectId });
  });


  // Reorder projects (Teacher) — must be declared BEFORE PUT /:id to avoid route conflict
  app.put('/api/projects/reorder', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { orders } = req.body;
    if (!Array.isArray(orders) || orders.length === 0) {
      res.status(400).json({ success: false, message: 'orders array is required' });
      return;
    }
    try {
      const updateOrder = db.prepare('UPDATE projects SET orderIndex = ? WHERE id = ?');
      const reorderAll = db.transaction((items: { id: number; orderIndex: number }[]) => {
        for (const item of items) {
          updateOrder.run(item.orderIndex, item.id);
        }
      });
      reorderAll(orders);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, message: error.message });
    }
  });

  // Update project
  app.put('/api/projects/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { buildingId, title, titleZh = '', titleDe = '', description, descriptionZh = '', descriptionDe = '', scratchFileUrl, scratchProjectId, finalScratchFileUrl = '', finalScratchProjectId = '', coverImage, tags, segments, projectType, homeworkInstructions = '', homeworkChecks, assignmentInstructions = '', interactiveWidgetId, lessonDisplay } = req.body;

    const type = projectType === 'homework' ? 'homework' : 'lesson';

    db.prepare('UPDATE projects SET buildingId = ?, title = ?, titleZh = ?, titleDe = ?, description = ?, descriptionZh = ?, descriptionDe = ?, scratchFileUrl = ?, scratchProjectId = ?, finalScratchFileUrl = ?, finalScratchProjectId = ?, coverImage = ?, tags = ?, projectType = ?, homeworkInstructions = ?, homeworkChecks = ?, assignmentInstructions = ?, interactiveWidgetId = ?, lessonDisplay = ? WHERE id = ?')
      .run(buildingId, title, titleZh, titleDe, description, descriptionZh, descriptionDe, scratchFileUrl, scratchProjectId, finalScratchFileUrl, finalScratchProjectId, coverImage, JSON.stringify(tags || []), type, sanitizeHtml(homeworkInstructions || ''), JSON.stringify(normalizeChecks(homeworkChecks)), cleanAssignmentInstructions(assignmentInstructions), cleanInteractiveWidgetId(interactiveWidgetId), cleanLessonDisplay(lessonDisplay), id);

    if (Array.isArray(segments)) {
      const existingSegs = (db.prepare('SELECT id FROM project_segments WHERE projectId = ?').all(id) as any[]).map(s => s.id);
      const incomingIds = segments.map((s: any) => s.id).filter(Boolean);
      
      const toDelete = existingSegs.filter(eid => !incomingIds.includes(eid));
      if (toDelete.length > 0) {
        db.prepare(`DELETE FROM project_segments WHERE id IN (${toDelete.map(() => '?').join(',')})`).run(...toDelete);
      }

      const insertSegment = db.prepare('INSERT INTO project_segments (projectId, title, titleZh, titleDe, content, contentZh, contentDe, quizzes, quizzesZh, quizzesDe, isPublished, isLocked, orderIndex) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const updateSegment = db.prepare('UPDATE project_segments SET title = ?, titleZh = ?, titleDe = ?, content = ?, contentZh = ?, contentDe = ?, quizzes = ?, quizzesZh = ?, quizzesDe = ?, isPublished = ?, isLocked = ?, orderIndex = ? WHERE id = ?');

      segments.forEach((seg: any, index: number) => {
        const sanitizedContent = sanitizeHtml(seg.content || '');
        const sanitizedContentZh = sanitizeHtml(seg.contentZh || '');
        const sanitizedContentDe = sanitizeHtml(seg.contentDe || '');
        
        const sanitizeQs = (qs: any) => JSON.stringify((qs || []).map((q: any) => ({ ...q, question: sanitizeHtml(q.question || ''), explanation: sanitizeHtml(q.explanation || '') })));

        if (seg.id && existingSegs.includes(seg.id)) {
          updateSegment.run(
             seg.title || '', seg.titleZh || '', seg.titleDe || '', 
             sanitizedContent, sanitizedContentZh, sanitizedContentDe, 
             sanitizeQs(seg.quizzes), sanitizeQs(seg.quizzesZh), sanitizeQs(seg.quizzesDe),
             seg.isPublished ? 1 : 0, seg.isLocked ? 1 : 0, index + 1, seg.id
          );
        } else {
          insertSegment.run(
             id, 
             seg.title || '', seg.titleZh || '', seg.titleDe || '', 
             sanitizedContent, sanitizedContentZh, sanitizedContentDe, 
             sanitizeQs(seg.quizzes), sanitizeQs(seg.quizzesZh), sanitizeQs(seg.quizzesDe),
             seg.isPublished ? 1 : 0, seg.isLocked ? 1 : 0, index + 1
          );
        }
      });
    }

    res.json({ success: true });
  });

  // Delete project
  app.delete('/api/projects/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    // user_progress and homework_submissions are removed by FK ON DELETE
    // CASCADE; the handed-in files have to go explicitly.
    deleteHomeworkFilesFor('projectId', id);
    deleteAssignmentFilesFor('projectId', id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // ─── Rewards / Ranks / Coins Routes ──────────────────────────────

  // Get all ranks (any authenticated user)
  app.get('/api/ranks', authMiddleware, (_req: AuthRequest, res: Response) => {
    const ranks = db.prepare('SELECT * FROM ranks ORDER BY orderIndex ASC').all();
    res.json(ranks);
  });

  // Get student coins & rank info
  app.get('/api/student/coins/:userId', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { userId } = req.params;
    const user = db.prepare('SELECT coins FROM users WHERE id = ?').get(userId) as any;
    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }
    const coins = user.coins || 0;
    const ranks = db.prepare('SELECT * FROM ranks ORDER BY threshold ASC').all() as any[];

    // Find current rank (highest threshold <= coins)
    let currentRank = null;
    let nextRank = null;
    for (let i = 0; i < ranks.length; i++) {
      if (ranks[i].threshold <= coins) {
        currentRank = ranks[i];
        nextRank = ranks[i + 1] || null;
      }
    }

    // Progress toward next rank
    let progress = 1;
    if (currentRank && nextRank) {
      const rangeSize = nextRank.threshold - currentRank.threshold;
      progress = rangeSize > 0 ? (coins - currentRank.threshold) / rangeSize : 1;
    }

    res.json({ coins, rank: currentRank, nextRank, progress });
  });

  // Teacher: Create a new rank
  app.post('/api/ranks', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { name, icon, threshold } = req.body;
    if (!name || threshold == null) {
      res.status(400).json({ success: false, message: 'Name and threshold are required.' });
      return;
    }
    const maxOrder = db.prepare('SELECT MAX(orderIndex) as max FROM ranks').get() as { max: number };
    const orderIndex = (maxOrder.max || 0) + 1;
    const result = db.prepare('INSERT INTO ranks (name, icon, threshold, orderIndex) VALUES (?, ?, ?, ?)')
      .run(name, icon || '⭐', threshold, orderIndex);
    res.json({ success: true, id: result.lastInsertRowid });
  });

  // Teacher: Update a rank
  app.put('/api/ranks/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { name, icon, threshold } = req.body;
    db.prepare('UPDATE ranks SET name = ?, icon = ?, threshold = ? WHERE id = ?').run(name, icon, threshold, id);
    res.json({ success: true });
  });

  // Teacher: Delete a rank
  app.delete('/api/ranks/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    db.prepare('DELETE FROM ranks WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // Teacher: Manually adjust student coins
  app.post('/api/users/:id/coins', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const { amount, reason } = req.body;
    if (amount == null || !reason) {
      res.status(400).json({ success: false, message: 'Amount and reason are required.' });
      return;
    }
    const intAmount = parseInt(amount, 10);
    if (isNaN(intAmount)) {
      res.status(400).json({ success: false, message: 'Amount must be a number.' });
      return;
    }
    db.prepare('INSERT INTO coin_transactions (userId, amount, reason, refType) VALUES (?, ?, ?, ?)')
      .run(id, intAmount, reason, 'teacher_manual');
    db.prepare('UPDATE users SET coins = MAX(0, coins + ?) WHERE id = ?').run(intAmount, id);
    const user = db.prepare('SELECT coins FROM users WHERE id = ?').get(id) as any;
    res.json({ success: true, coins: user?.coins || 0 });
  });

  // ─── Custom Emojis ───────────────────────────────────────────────
  app.get('/api/emojis', authMiddleware, (_req: AuthRequest, res: Response) => {
    const emojis = db.prepare('SELECT * FROM custom_emojis ORDER BY createdAt ASC').all();
    res.json(emojis);
  });

  app.post('/api/emojis', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    upload.single('image')(req, res, (err) => {
      if (err) {
        res.status(400).json({ success: false, message: err.message });
        return;
      }
      const { name, unicode } = req.body;
      if (!name || !name.trim()) {
        res.status(400).json({ success: false, message: 'Emoji name is required' });
        return;
      }
      if (req.file) {
        const url = `/uploads/${req.file.filename}`;
        const result = db.prepare('INSERT INTO custom_emojis (name, url, type) VALUES (?, ?, ?)').run(name.trim(), url, 'image') as any;
        res.json({ success: true, emoji: { id: result.lastInsertRowid, name: name.trim(), url, type: 'image' } });
      } else if (unicode && unicode.trim()) {
        const result = db.prepare('INSERT INTO custom_emojis (name, url, type) VALUES (?, ?, ?)').run(name.trim(), unicode.trim(), 'unicode') as any;
        res.json({ success: true, emoji: { id: result.lastInsertRowid, name: name.trim(), url: unicode.trim(), type: 'unicode' } });
      } else {
        res.status(400).json({ success: false, message: 'Either an image file or unicode emoji is required' });
      }
    });
  });

  app.delete('/api/emojis/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const emoji = db.prepare('SELECT url, type FROM custom_emojis WHERE id = ?').get(id) as any;
    if (emoji && emoji.type === 'image') {
      const filePath = path.resolve(process.cwd(), emoji.url.replace(/^\//, ''));
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    db.prepare('DELETE FROM custom_emojis WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // ─── App Settings Routes ─────────────────────────────────────────

  // Public read — students need the widget library cover image
  app.get('/api/settings', authMiddleware, (_req: AuthRequest, res: Response) => {
    const rows = db.prepare('SELECT key, value FROM app_settings').all() as any[];
    const obj: Record<string, string> = {};
    rows.forEach(r => { obj[r.key] = r.value; });
    res.json(obj);
  });

  // Teacher write
  app.put('/api/settings', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const updates: Record<string, string> = req.body;
    const upsert = db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [key, value] of Object.entries(updates)) {
      if (typeof key === 'string' && typeof value === 'string') {
        upsert.run(key, value);
      }
    }
    res.json({ success: true });
  });

  // ─── Widget Routes ───────────────────────────────────────────────

  // List widgets (students and teachers can browse the tool library).
  // ?kind=lesson lists the interactive lesson versions instead — teachers only,
  // students reach those through their project.
  app.get('/api/widgets', authMiddleware, (req: AuthRequest, res: Response) => {
    const kind = req.query.kind === 'lesson' ? 'lesson' : 'tool';
    if (kind === 'lesson' && req.user?.role !== 'teacher') return res.status(403).json({ error: 'Forbidden' });
    const widgets = db.prepare('SELECT * FROM widgets WHERE kind = ? ORDER BY createdAt DESC').all(kind);
    res.json(widgets);
  });

  // Get single widget
  app.get('/api/widgets/:id', authMiddleware, (req: AuthRequest, res: Response) => {
    const widget = db.prepare('SELECT * FROM widgets WHERE id = ?').get(req.params.id);
    if (!widget) return res.status(404).json({ error: 'Not found' });
    res.json(widget);
  });

  // Upload a widget (teacher only) — accepts a zip archive or a single HTML file
  app.post('/api/widgets', authMiddleware, teacherOnly, widgetUpload.single('file'), (req: AuthRequest, res: Response) => {
    const { name, description } = req.body;
    if (!name || !req.file) return res.status(400).json({ error: 'name and file are required' });
    const kind = req.body.kind === 'lesson' ? 'lesson' : 'tool';

    const widgetRecord = db.prepare(
      'INSERT INTO widgets (name, description, entryFile, kind) VALUES (?, ?, ?, ?)'
    ).run(name.trim(), (description || '').trim(), 'index.html', kind);
    const widgetId = widgetRecord.lastInsertRowid;

    const widgetFolder = path.join(widgetsDir, String(widgetId));
    fs.mkdirSync(widgetFolder, { recursive: true });

    const tmpPath = req.file.path;
    try {
      const entryFile = installWidgetFiles(tmpPath, req.file.originalname, widgetFolder);
      fs.unlinkSync(tmpPath);
      db.prepare('UPDATE widgets SET entryFile = ? WHERE id = ?').run(entryFile, widgetId);

      const widget = db.prepare('SELECT * FROM widgets WHERE id = ?').get(widgetId);
      res.json({ success: true, widget });
    } catch (err: any) {
      // Clean up on failure
      try { fs.rmSync(widgetFolder, { recursive: true, force: true }); } catch {}
      try { fs.unlinkSync(tmpPath); } catch {}
      db.prepare('DELETE FROM widgets WHERE id = ?').run(widgetId);
      res.status(500).json({ error: err.message });
    }
  });

  // Replace the files of an existing widget (teacher only). The widget keeps its
  // id, so every project pointing at it picks up the new version.
  app.put('/api/widgets/:id/file', authMiddleware, teacherOnly, widgetUpload.single('file'), (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    if (!req.file) return res.status(400).json({ error: 'file is required' });
    const tmpPath = req.file.path;
    const widget = db.prepare('SELECT id FROM widgets WHERE id = ?').get(id);
    if (!widget) {
      try { fs.unlinkSync(tmpPath); } catch {}
      return res.status(404).json({ error: 'Not found' });
    }

    const widgetFolder = path.join(widgetsDir, String(id));
    const stagingFolder = `${widgetFolder}.new`;
    try {
      fs.rmSync(stagingFolder, { recursive: true, force: true });
      fs.mkdirSync(stagingFolder, { recursive: true });
      // Only swap once the new files extracted cleanly, so a broken zip never
      // destroys the version that is currently live.
      const entryFile = installWidgetFiles(tmpPath, req.file.originalname, stagingFolder);
      fs.rmSync(widgetFolder, { recursive: true, force: true });
      fs.renameSync(stagingFolder, widgetFolder);
      db.prepare('UPDATE widgets SET entryFile = ? WHERE id = ?').run(entryFile, id);
      res.json({ success: true, widget: db.prepare('SELECT * FROM widgets WHERE id = ?').get(id) });
    } catch (err: any) {
      try { fs.rmSync(stagingFolder, { recursive: true, force: true }); } catch {}
      res.status(500).json({ error: err.message });
    } finally {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  });

  // Interactive lesson versions with the projects that use them (teacher only).
  app.get('/api/interactive-lessons', authMiddleware, teacherOnly, (_req: AuthRequest, res: Response) => {
    const widgets = db.prepare("SELECT * FROM widgets WHERE kind = 'lesson' ORDER BY createdAt DESC, id DESC").all() as any[];
    const usage = db.prepare('SELECT id, title, interactiveWidgetId FROM projects WHERE interactiveWidgetId IS NOT NULL').all() as any[];
    res.json(widgets.map(w => ({
      ...w,
      projects: usage.filter(p => p.interactiveWidgetId === w.id).map(p => ({ id: p.id, title: p.title })),
    })));
  });

  const deleteWidgetById = (id: string): boolean => {
    const widget = db.prepare('SELECT id FROM widgets WHERE id = ?').get(id);
    if (!widget) return false;
    try { fs.rmSync(path.join(widgetsDir, String(id)), { recursive: true, force: true }); } catch {}
    db.prepare('UPDATE projects SET interactiveWidgetId = NULL WHERE interactiveWidgetId = ?').run(id);
    db.prepare('DELETE FROM widgets WHERE id = ?').run(id);
    return true;
  };

  // Delete a widget (teacher only)
  app.delete('/api/widgets/:id', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    if (!deleteWidgetById(req.params.id)) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  });

  // Delete several interactive lesson versions at once (teacher only).
  // Restricted to kind 'lesson' so a bad id list can never wipe the tool library.
  app.post('/api/interactive-lessons/delete', authMiddleware, teacherOnly, (req: AuthRequest, res: Response) => {
    const ids: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    let deleted = 0;
    for (const raw of ids) {
      const id = Number(raw);
      if (!Number.isInteger(id)) continue;
      const row = db.prepare("SELECT id FROM widgets WHERE id = ? AND kind = 'lesson'").get(id);
      if (row && deleteWidgetById(String(id))) deleted++;
    }
    res.json({ success: true, deleted });
  });

  // ─── Vite middleware for development ─────────────────────────────
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    // Vite's production build adds crossorigin="" to <script> and <link> tags.
    // When those tags are loaded inside a sandboxed iframe (origin=null), the
    // browser sends an Origin header and requires Access-Control-Allow-Origin.
    // Adding the header here prevents CORS errors in the WidgetModal iframe.
    app.use(express.static(path.resolve('dist'), {
      setHeaders(res) {
        res.setHeader('Access-Control-Allow-Origin', '*');
      },
    }));
    // Prevent missing widget files from falling through to the SPA.
    // The WidgetModal iframe is sandboxed (origin=null); if the SPA's
    // index.html were served inside it, its crossorigin-tagged Vite
    // assets would fail CORS and flood the console with errors.
    app.use('/widget-files', (_req: Request, res: Response) => {
      res.status(404).send('Widget file not found');
    });
    // SPA fallback: serve index.html for all other non-API routes (React Router)
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve('dist', 'index.html'));
    });
  }

  // Global Error Handler
  // Unexpected errors go to the log only (their text can reveal paths and SQL);
  // upload-limit errors ("File too large") are meant for the user.
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Unhandled Server Error:', err);
    if (err instanceof multer.MulterError) {
      res.status(400).json({ success: false, message: err.message, error: err.message });
      return;
    }
    // Body parser refusals (too large, broken JSON) are the client's fault.
    const type = (err as any).type;
    if (type === 'entity.too.large') {
      res.status(413).json({ success: false, message: 'Anfrage zu groß.' });
      return;
    }
    if (type === 'entity.parse.failed') {
      res.status(400).json({ success: false, message: 'Ungültige Anfrage.' });
      return;
    }
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
