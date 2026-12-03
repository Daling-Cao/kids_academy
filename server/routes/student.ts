import type { Express, Response } from 'express';
import db from '../../src/db.ts';
import { gradePick } from '../../src/lib/interactiveAnswers.ts';
import { hasActiveInteractiveVersion } from '../../src/lib/lessonExport.ts';
import { WRONG_TRIES_FOR_PENALTY, cleanAnswer, cleanQuestionKey, gradeAnswers, revealAnswer, wrongPicks } from '../../src/lib/quizScoring.ts';
import { isBuildingVisibleTo, projectStatesFor, requireOpenSegment, requireProjectOpen, segmentQuizzes, studentSegments } from '../access.ts';
import { hasAssignmentInstructions, parseAssignmentRow } from '../assignments.ts';
import { type AuthRequest, authMiddleware, isRealTeacher, studentSelfOnly } from '../auth.ts';
import { buildHomeworkStatus, hasHandedInHomework, homeworkContentUnlocked, isHomeworkProject } from '../homework.ts';
import { projectHasPenalty, recordWrongAnswer, segmentHasPenalty, syncProjectCompletion, wrongCounts } from '../progress.ts';
import { allSolved, markSolved, projectAnswerKey } from '../interactiveQuiz.ts';
import { getLessonWidgetIds } from '../projects.ts';

export function registerStudentRoutes(app: Express): void {
  // ─── Student Routes (authenticated) ──────────────────────────────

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

    const existing = db.prepare('SELECT * FROM user_progress WHERE userId = ? AND projectId = ?').get(userId, projectId) as any;

    // Without an interactive version the lesson is its article: it is finished
    // by completing every published segment (whose quizzes the server grades),
    // not by calling this route directly. An interactive version whose page
    // ships an answer key is finished by answering every question right
    // (graded here, see interactive-check) — or through its article.
    const proj = db.prepare('SELECT id, interactiveWidgetId, lessonDisplay FROM projects WHERE id = ?').get(projectId) as any;
    const segments = db.prepare(`
      SELECT COUNT(*) AS total, SUM(CASE WHEN EXISTS (
        SELECT 1 FROM user_segment_progress usp
        WHERE usp.segmentId = ps.id AND usp.userId = ? AND usp.state = 'completed'
      ) THEN 0 ELSE 1 END) AS open
      FROM project_segments ps WHERE ps.projectId = ? AND ps.isPublished = 1
    `).get(userId, projectId) as { total: number; open: number | null };
    const articleDone = (segments.open ?? 0) === 0;
    if (!hasActiveInteractiveVersion(proj, getLessonWidgetIds())) {
      if (!articleDone) {
        res.status(403).json({ success: false, message: 'Bitte zuerst alle Abschnitte abschließen.' });
        return;
      }
    } else if (existing?.state !== 'completed') {
      const key = projectAnswerKey(projectId);
      const viaArticle = segments.total > 0 && articleDone;
      if (key && !viaArticle && !allSolved(userId, projectId, key)) {
        res.status(403).json({ success: false, message: 'Bitte zuerst alle Fragen richtig beantworten.' });
        return;
      }
    }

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

  // One pick in the quiz of an interactive lesson whose page ships an answer
  // key (answers.json): graded here, the page never receives the key. Wrong
  // picks count like in the article quiz; replays of a completed lesson are
  // graded but not counted.
  app.post('/api/student/projects/:projectId/interactive-check', authMiddleware, studentSelfOnly, (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    const { userId } = req.body;
    if (!userId) {
      res.status(400).json({ success: false, message: 'userId required' });
      return;
    }
    if (!requireProjectOpen(req, res, projectId)) return;
    if (isHomeworkProject(projectId) && !hasHandedInHomework(userId, projectId)) {
      res.status(403).json({ success: false, message: 'Bitte zuerst die Hausaufgabe abgeben.' });
      return;
    }
    const key = projectAnswerKey(projectId);
    if (!key) {
      res.status(404).json({ success: false, message: 'Diese Lektion hat keinen Lösungsschlüssel.' });
      return;
    }
    const questionId = cleanQuestionKey(req.body.questionId);
    const correct = gradePick(key, questionId, req.body.answer);
    if (correct === null) {
      res.status(400).json({ success: false, message: 'Unbekannte Frage.' });
      return;
    }
    const done = db.prepare(
      "SELECT 1 FROM user_progress WHERE userId = ? AND projectId = ? AND state = 'completed'"
    ).get(userId, projectId);
    if (!done) {
      if (correct) markSolved(userId, projectId, questionId);
      else recordWrongAnswer(userId, 'interactive', projectId, questionId);
    }
    res.json({
      success: true,
      correct,
      // The explanation usually gives the answer away: only once it was found.
      why: correct ? key.get(questionId)!.why : undefined,
      wrongAttempts: wrongCounts(userId, 'interactive', projectId)[questionId] || 0,
    });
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
}
