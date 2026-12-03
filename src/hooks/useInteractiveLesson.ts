// The classroom side of an interactive lesson page. The page runs in a
// sandboxed iframe and talks to us only through postMessage (see LESSON_BRIDGE
// in server/lessonBridge.ts). This hook:
//   - tells the page whether the lesson is completed (it unlocks its chapters),
//   - keeps the page's reading position on the server (saveState / loadState),
//   - reports what the page says about its quiz and reading position,
//   - has the server grade quiz picks of pages that ship no answer key,
//   - hands questions, quiz answers and "finished" on to the classroom.
import { useEffect, useRef, useState } from 'react';
import { authFetch } from '../App';

interface Options {
  projectId: string | undefined;
  userId: number;
  completed: boolean;
  // Text the learner selected and wants to ask the teacher about.
  onAsk: (text: string) => void;
  // One quiz answer, while the lesson is not completed yet.
  onAnswer: (correct: boolean, question: string) => void;
  // The page's quiz was finished, while the lesson is not completed yet.
  onFinished: () => void;
}

const MAX_STATE_LENGTH = 20000;
const SAVE_DELAY_MS = 800;

export function useInteractiveLesson({ projectId, userId, completed, onAsk, onAnswer, onFinished }: Options) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  // What the page reported through the bridge.
  const [hasQuiz, setHasQuiz] = useState(false);
  const [quizDone, setQuizDone] = useState(false);
  // Set once the page reports its reading position; null means it never does.
  const [atEnd, setAtEnd] = useState<boolean | null>(null);
  // Replaying a finished lesson: bumping the key reloads the iframe with a clean slate.
  const [replayKey, setReplayKey] = useState(0);

  // The message listener is registered once; it must always see the latest values.
  const completedRef = useRef(completed);
  completedRef.current = completed;
  const callbacks = useRef({ onAsk, onAnswer, onFinished });
  callbacks.current = { onAsk, onAnswer, onFinished };
  const ids = useRef({ projectId, userId });
  ids.current = { projectId, userId };

  const post = (message: Record<string, unknown>) => {
    frameRef.current?.contentWindow?.postMessage({ source: 'kidsacademy-host', ...message }, '*');
  };

  // Tell the lesson page whether it is completed, so it can unlock its chapters.
  const sendCompleted = () => post({ type: 'state', completed });
  useEffect(sendCompleted, [completed]);

  useEffect(() => {
    setHasQuiz(false);
    setQuizDone(false);
    setAtEnd(null);
    setReplayKey(0);
  }, [projectId]);

  // Where the learner is inside the page. The sandboxed page has no storage,
  // so we keep it on the server.
  const stored = useRef<{ loaded: boolean; state: string | null; waiting: boolean }>({ loaded: false, state: null, waiting: false });
  const pending = useRef<string | null | undefined>(undefined);
  const saveTimer = useRef<number | null>(null);
  const flushRef = useRef<(keepalive?: boolean) => void>(() => undefined);
  const replyState = () => post({ type: 'lessonState', state: stored.current.state });

  useEffect(() => {
    stored.current = { loaded: false, state: null, waiting: false };
    pending.current = undefined;
    let alive = true;
    authFetch(`/api/student/projects/${projectId}/lesson-state/${userId}`)
      .then(res => (res.ok ? res.json() : { state: null }))
      .catch(() => ({ state: null }))
      .then((d: any) => {
        if (!alive) return;
        const cur = stored.current;
        cur.loaded = true;
        // A save that arrived while loading is newer than the stored one.
        if (pending.current === undefined) cur.state = typeof d?.state === 'string' ? d.state : null;
        if (cur.waiting) { cur.waiting = false; replyState(); }
      });
    const flush = (keepalive = false) => {
      if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
      const state = pending.current;
      if (state === undefined) return;
      pending.current = undefined;
      authFetch(`/api/student/projects/${projectId}/lesson-state`, {
        method: 'PUT',
        keepalive,
        body: JSON.stringify({ userId, state }),
      }).catch(err => console.error('Failed to save lesson state', err));
    };
    flushRef.current = flush;
    const onHide = () => flush(true);
    window.addEventListener('pagehide', onHide);
    return () => {
      alive = false;
      window.removeEventListener('pagehide', onHide);
      flush(true);
    };
  }, [projectId, userId]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const m = e.data;
      // Sandboxed frames have the opaque origin "null".
      if (e.origin !== 'null' || !m || m.source !== 'kidsacademy') return;
      // Only the lesson page itself may save or load its state, not a widget opened over it.
      const fromLesson = e.source === frameRef.current?.contentWindow;
      if (m.type === 'ask') {
        callbacks.current.onAsk(String(m.text || '').slice(0, 600));
      } else if (m.type === 'saveState') {
        if (!fromLesson || typeof m.state !== 'string' || m.state.length > MAX_STATE_LENGTH) return;
        stored.current.state = m.state;
        pending.current = m.state;
        if (saveTimer.current) clearTimeout(saveTimer.current);
        saveTimer.current = window.setTimeout(() => flushRef.current(), SAVE_DELAY_MS);
      } else if (m.type === 'loadState') {
        if (!fromLesson) return;
        if (stored.current.loaded) replyState();
        else stored.current.waiting = true;
      } else if (m.type === 'check') {
        // A quiz pick graded on the server (the page has no answer key).
        if (!fromLesson) return;
        const frame = e.source as Window;
        const { projectId: pid, userId: uid } = ids.current;
        authFetch(`/api/student/projects/${pid}/interactive-check`, {
          method: 'POST',
          body: JSON.stringify({ userId: uid, questionId: String(m.id ?? ''), answer: m.option }),
        })
          .then(res => (res.ok ? res.json() : null))
          .catch(() => null)
          .then((d: any) => {
            const result = d?.success ? { correct: !!d.correct, why: typeof d.why === 'string' ? d.why : '', wrongAttempts: Number(d.wrongAttempts) || 0 } : null;
            if (result) setHasQuiz(true);
            frame.postMessage({ source: 'kidsacademy-host', type: 'checkResult', reqId: m.reqId, result }, '*');
          });
      } else if (m.type === 'progress') {
        setAtEnd(!!m.atEnd);
      } else if (m.type === 'hasQuiz') {
        setHasQuiz(true);
      } else if (m.type === 'answer') {
        setHasQuiz(true);
        // The server counts wrong tries (same rule as the article quiz: a
        // question that needed two wrong tries means no coin for this lesson).
        if (!completedRef.current) callbacks.current.onAnswer(!!m.correct, String(m.id ?? ''));
      } else if (m.type === 'finished') {
        setHasQuiz(true);
        setQuizDone(true);
        if (!completedRef.current) callbacks.current.onFinished();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Practice a finished lesson again. Completion and the coin are already
  // recorded server-side, so replaying never changes progress or rewards.
  const replay = () => {
    setQuizDone(false);
    setAtEnd(null);
    // Replaying starts at the beginning, so forget the saved position.
    stored.current.state = null;
    pending.current = null;
    flushRef.current();
    setReplayKey(k => k + 1);
  };

  return { frameRef, onFrameLoad: sendCompleted, hasQuiz, quizDone, atEnd, replayKey, replay };
}
