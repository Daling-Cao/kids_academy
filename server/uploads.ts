// Upload handling: multer instances for images, widgets and homework, and
// unpacking of widget archives.

import multer from 'multer';
import path from 'path';
import fs from 'fs';
import AdmZip from 'adm-zip';
import { HOMEWORK_ALLOWED_EXTENSIONS, HOMEWORK_MAX_FILE_BYTES, isAllowedHomeworkFile } from '../src/lib/homeworkTests.ts';
import { homeworkDir, uploadsDir, widgetsDir } from './config.ts';

// Unpacks an uploaded zip (or copies a single HTML file) into `folder` and
// returns the entry file, relative to the folder.
export function installWidgetFiles(tmpPath: string, originalName: string, folder: string): string {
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

export const widgetUpload = multer({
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

export const homeworkUpload = multer({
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

export const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadsDir),
  filename: (_req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname);
    cb(null, uniqueSuffix + ext);
  },
});

export const upload = multer({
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
