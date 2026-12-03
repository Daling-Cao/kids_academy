// Configuration read at startup: secrets, cookie settings and the folders
// where uploaded files live (created if missing).

import 'dotenv/config';
import path from 'path';
import fs from 'fs';

// JWT secret — required in all environments
export const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is required. Set it in your .env file.');
  process.exit(1);
}

export const AUTH_COOKIE_NAME = 'kids_academy_session';

export const SESSION_DURATION_SECONDS = 3 * 60 * 60;

export const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: process.env.NODE_ENV === 'production',
  maxAge: SESSION_DURATION_SECONDS * 1000,
  path: '/',
};

// ─── Uploaded images (served publicly below /uploads) ─────────────────
export const uploadsDir = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Reads one file from the public uploads folder for the lesson export.
export function readUploadFile(fileName: string): Buffer | null {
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

export const widgetsDir = path.resolve(process.cwd(), 'widget-uploads');
fs.mkdirSync(widgetsDir, { recursive: true });
if (fs.existsSync(legacyWidgetsDir)) {
  fs.cpSync(legacyWidgetsDir, widgetsDir, { recursive: true, force: false, errorOnExist: false });
  fs.rmSync(legacyWidgetsDir, { recursive: true, force: true });
}

// ─── Homework hand-ins ────────────────────────────────────────────────
// Kept out of the public /uploads tree: these are student files (.sb3, source
// code) that must only ever be downloaded through an authenticated route,
// never served as static — and never executed.
export const homeworkDir = path.resolve(process.cwd(), 'homework-uploads');
fs.mkdirSync(homeworkDir, { recursive: true });
