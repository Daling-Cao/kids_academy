// Entry point: builds the Express app from the modules in server/ and starts it.
// Routes live in server/routes/*.ts, shared helpers in server/*.ts.
import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import db from './src/db.ts';
import { createServer as createViteServer } from 'vite';
import { canViewWidget } from './server/access.ts';
import { ANSWER_KEY_FILES } from './server/interactiveQuiz.ts';
import { getCookie, isTeacherSession, readSession } from './server/auth.ts';
import { AUTH_COOKIE_NAME, uploadsDir, widgetsDir } from './server/config.ts';
import { LESSON_BRIDGE } from './server/lessonBridge.ts';
import { registerSessionRoutes } from './server/routes/session.ts';
import { registerAccountRoutes } from './server/routes/account.ts';
import { registerMessagesRoutes } from './server/routes/messages.ts';
import { registerStudentRoutes } from './server/routes/student.ts';
import { registerHomeworkRoutes } from './server/routes/homework.ts';
import { registerAssignmentsRoutes } from './server/routes/assignments.ts';
import { registerUsersRoutes } from './server/routes/users.ts';
import { registerBuildingsRoutes } from './server/routes/buildings.ts';
import { registerGroupsRoutes } from './server/routes/groups.ts';
import { registerExportRoutes } from './server/routes/export.ts';
import { registerProjectsRoutes } from './server/routes/projects.ts';
import { registerRewardsRoutes } from './server/routes/rewards.ts';
import { registerSettingsRoutes } from './server/routes/settings.ts';
import { registerWidgetsRoutes } from './server/routes/widgets.ts';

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
  // the SPA fallback. Existing files are migrated out at startup (server/config.ts).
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

  // A widget's answer key (answers.json / answers.js) is never served.
  // A widget's entry page (the one the classroom or tool library opens) needs
  // a session, and an interactive lesson's entry page needs access to a lesson
  // that uses it (see canViewWidget). That request comes from the app page,
  // so it carries the session cookie. Everything else in the widget folder —
  // images, scripts and pages the lesson embeds itself (e.g. breadboard.html)
  // — stays reachable: requests from inside the sandboxed page have an opaque
  // origin and never carry the cookie.
  const caseless = process.platform === 'win32';
  app.use('/widget-files/:id', (req: Request, res: Response, next: NextFunction) => {
    const widget = db.prepare('SELECT entryFile FROM widgets WHERE id = ?').get(req.params.id) as { entryFile: string | null } | undefined;
    if (!widget) return next();
    const folder = path.join(widgetsDir, String(req.params.id));
    let rel: string;
    try { rel = decodeURIComponent(req.path); } catch { return next(); }
    let requested = path.resolve(folder, '.' + rel);
    if (requested === folder) requested = path.join(folder, 'index.html'); // directory → its index page
    const same = (a: string, b: string) => (caseless ? a.toLowerCase() === b.toLowerCase() : a === b);
    // The answer key of an interactive lesson is graded on the server only.
    if (ANSWER_KEY_FILES.some(f => same(requested, path.join(folder, f)))) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    if (!same(requested, path.resolve(folder, widget.entryFile || 'index.html'))) return next();
    const user = readSession(getCookie(req, AUTH_COOKIE_NAME));
    if (!user) {
      res.status(401).type('text/plain').send('Bitte zuerst anmelden.');
      return;
    }
    if (!canViewWidget(user, req.params.id)) {
      res.status(403).type('text/plain').send('Diese Lektion ist noch gesperrt.');
      return;
    }
    next();
  });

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

  // ─── Routes (registered in this order) ─────────────────────────
  registerSessionRoutes(app);
  registerAccountRoutes(app);
  registerMessagesRoutes(app);
  registerStudentRoutes(app);
  registerHomeworkRoutes(app);
  registerAssignmentsRoutes(app);
  registerUsersRoutes(app);
  registerBuildingsRoutes(app);
  registerGroupsRoutes(app);
  registerExportRoutes(app);
  registerProjectsRoutes(app);
  registerRewardsRoutes(app);
  registerSettingsRoutes(app);
  registerWidgetsRoutes(app);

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
