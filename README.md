# KidsAcademy 🎓

KidsAcademy is a modern, gamified learning platform designed for kids. It combines interactive lessons, quizzes, and a reward system to make learning engaging and fun.

![Banner](https://images.unsplash.com/photo-1503676260728-1c00da094a0b?auto=format&fit=crop&q=80&w=1200&h=400)

## ✨ Features

- **🎯 Interactive Projects**: Gamified learning modules organized by "Buildings".
- **✅ Multi-select Quizzes**: Advanced quiz system supporting multiple correct answers.
- **🖼️ Image-based Quizzes**: Teachers can add optional images to question prompts and individual answer choices. Answers can use text, an image, or both, and are supported in teacher previews and the student classroom.
- **📝 Homework Projects**: A project can be marked as *homework*. The article stays locked until the student uploads their own Scratch (`.sb3`) or code file. Handing something in — whatever the automatic test result — opens the article and earns an extra BlockCoin; the test itself is feedback, not a gate. See [Homework projects](#-homework-projects).
- **🎮 Interactive Lesson Versions**: A project can carry an uploaded interactive version (HTML page or zip). The classroom opens it by default; the article with quizzes stays one click away. See [Interactive lesson versions](#-interactive-lesson-versions).
- **💬 Teacher-Student Messaging**: In-app communication with reply capabilities.
- **🪙 Reward & Rank System**: Earn "BlockCoins" by completing projects and level up your rank.
- **👨‍🏫 Teacher Dashboard**: Manage students, projects, buildings, and messages.
- **📱 Responsive Design**: Fully responsive UI built with Tailwind CSS and Framer Motion.

## 🚀 Tech Stack

- **Frontend**: [React 19](https://react.dev/), [Vite 6](https://vitejs.dev/), [Tailwind CSS 4](https://tailwindcss.com/)
- **Backend**: [Node.js](https://nodejs.org/), [Express](https://expressjs.com/)
- **Database**: [SQLite](https://sqlite.org/) via [`better-sqlite3`](https://github.com/WiseLibs/better-sqlite3)
- **Authentication**: JWT (JSON Web Tokens) & Bcrypt
- **Animations**: [Framer Motion](https://www.framer.com/motion/)
- **Icons**: [Lucide React](https://lucide.dev/)

## 🛠️ Local Development

### Prerequisites
- Node.js (v20 or higher)
- npm or pnpm

### Setup
1. **Clone the repository**:
   ```bash
   git clone https://github.com/your-username/KidsAcademy.git
   cd KidsAcademy/kids_academy
   ```

2. **Install dependencies**:
   ```bash
   npm install
   ```

3. **Configure environment variables**:
   Create a `.env` file in the root directory:
   ```env
   NODE_ENV=development
   PORT=3000
   JWT_SECRET=your_secret_key_here
   ```

4. **Start the development server**:
   ```bash
   npm run dev
   ```
   Open [http://localhost:3000](http://localhost:3000) in your browser.

### Code layout
- `server.ts` builds the Express app; routes live in `server/routes/*.ts`, shared server helpers in `server/*.ts`.
- `src/db.ts` creates the database and applies migrations (`src/lib/migrations.ts`).
- `src/` is the React frontend (plus shared pure logic in `src/lib/`).

### Checks
```bash
npm run lint       # type check
npm test           # unit tests
npm run test:api   # API tests: start the real server on a temporary database
npm run build      # frontend build
```
GitHub Actions runs all four on every push to `main` and on pull requests (`.github/workflows/ci.yml`).
`tests/api/routeGuards.test.ts` lists which routes are public and which students may use; every other route must stay teacher-only, so a new student route has to be added to that list.

## 📝 Homework projects

A project has a type: **normal lesson** or **homework** (set in the project editor).

For a homework project the student first has to hand in their own work:

1. The classroom shows the task and an upload box; the article and quizzes are withheld **by the server** until a file has been handed in.
2. The uploaded file is analysed statically — it is never executed. `.sb3` archives are unzipped and their `project.json` is inspected (sprites, blocks, scripts, variables, lists, costumes, sounds, extensions); other files are searched as source text.
3. The teacher defines the checks per project (e.g. *at least 2 sprites*, *uses "Wiederhole ( ) mal"*, *at least 15 lines of code*). The results are shown to the student and the teacher as feedback — they do **not** gate the reward, only diligence (handing something in) does.

**Rewards**

| Situation | BlockCoins |
| --- | --- |
| Handed in (any test result), lesson finished | homework coin **+** the normal lesson reward |
| Nothing handed in | article stays closed, no reward |

The homework coin is granted once per project on the first hand-in, no matter the test result and no matter how often the student later resubmits. Students may resubmit as often as they like — e.g. to chase a passing result for its own sake, or because the teacher asked for it — and every attempt is kept and visible to the teacher under *Schüler → Abgegebene Hausaufgaben*, together with the per-check result and a download link.

Hand-ins are stored in `homework-uploads/` (outside the public `uploads/` tree) and are only reachable through the authenticated route `GET /api/homework/submissions/:id/file` — teachers, or the student who handed the file in.

**Storage and limits**

- Uploads are capped at 25 MB, and `project.json` is refused before it is inflated if the archive declares more than 32 MB or an implausible compression ratio, so a zip bomb cannot exhaust the server.
- Two files are kept per student and project: the newest hand-in and the newest *passing* one. Superseded attempts keep their result in the database (the teacher still sees the per-check outcome) but their file is deleted; the teacher UI shows "Durch neuere Abgabe ersetzt" instead of a download link.
- A student cannot hand in the same project twice within five seconds.
- Deleting a project or a student also deletes their homework files from disk.

## 🎮 Interactive lesson versions

Any project can have an interactive version next to its article (project editor → *🎮 Interaktive Version*):

1. The teacher uploads a `.zip` (a folder with `index.html` plus its CSS/JS/images) or a single `.html` file, or picks one uploaded earlier.
2. In the classroom the interactive version is shown **by default**. A switch at the top leads to *Artikel & Quiz*, where the quizzes and the completion button live — the interactive page runs sandboxed and cannot report progress itself.
3. For homework projects the interactive version is withheld by the server exactly like the article, until something has been handed in.

Interactive versions are stored as widgets of kind `lesson` (`widgets.kind`), so they are served from the same sandboxed `/widget-files` tree as the tool library but are not listed in it. `projects.interactiveWidgetId` points to the attached one; deleting the widget detaches it.

Because the sandbox has no same-origin access, an interactive page must not rely on `localStorage`/cookies, on reading the parent page, or on opening popups (`target="_blank"` links do nothing).

Access: the widget's entry page (`entryFile`) is only served to a logged-in user who may open a lesson using it; the files the page loads itself (images, scripts, embedded pages) are served without a session, because requests from the sandboxed page carry no cookie.

Quiz answers: a lesson may ship its solutions in `answers.json` at the root of the zip (`{ "questions": { "q1": { "correct": [1], "why": "…" } } }`, see `src/lib/interactiveAnswers.ts`). The server never serves `answers.json`/`answers.js`; the page calls `KidsAcademy.check(questionId, optionIndex, fn)` and the server grades (`POST /api/student/projects/:id/interactive-check`), counts wrong tries and completes the lesson only once every question was answered right. Lessons built by the `interactive-lesson-creator` skill do this; pages without `answers.json` grade themselves as before.

## 📦 Exporting lessons (Markdown + images)

In the teacher tab *Projekte* every lesson has a download button, every building header has *Alle Projekte herunterladen*, and *Nicht-interaktive herunterladen* exports every lesson that has no active interactive version yet (grouped by building — handy for turning them into interactive lessons). Lessons with an active interactive version carry a *🎮 Interaktiv* badge. All of them return a `.zip` in Obsidian format:

```
01 Lesson title/
  Lesson title.md     # frontmatter, # title, one ## chapter per segment, quiz at the end
  images/bild-01.png  # pictures from the article (uploads and pasted base64 images)
  files/…             # linked uploads such as .sb3 files
```

The note uses the format of the `interactive-lesson-creator` skill (bold numbered questions with `A.`–`D.` options and a foldable `> [!question]-` solutions callout), so an exported lesson can be turned into an interactive version directly. Pictures that could not be resolved are listed in `WARNUNGEN.txt`. Routes: `GET /api/projects/:id/export`, `GET /api/buildings/:id/export` and `GET /api/export/non-interactive` (teacher only).

## 🚢 Deployment

For production deployment on a VPS (e.g., IONOS) using Nginx and PM2, please refer to the detailed [DEPLOY.md](./DEPLOY.md) guide.

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

### Managing interactive lessons, rewards and questions

- **Teacher tab *Interaktive Lektionen***: lists every uploaded interactive version with the projects using it. Delete one or many at once, replace a version in place (project links are kept), or pick several zips and replace them in one go — files are matched to lessons by name and the mapping can be corrected before applying.
- **Bridge**: the server injects a small script into the HTML of interactive versions. Pages may call `KidsAcademy.hasQuiz()`, `KidsAcademy.answer(correct, questionId)` and `KidsAcademy.finished()`. Finishing the quiz completes the lesson and awards the BlockCoin (not if a question needed two wrong tries, same rule as the article quiz). The classroom also has a manual *Lektion abschließen* button; without a finished quiz it completes the lesson but gives no coin.
- **Display mode**: in the project editor (Interaktive Version → *Anzeige im Klassenzimmer*) choose both (switcher), interactive only, or article only. With a single type the switcher is hidden; homework projects always keep the article.
- **Ask the teacher**: selecting text inside an interactive page shows a *Lehrer fragen* button; the classroom footer has a general *Frage an den Lehrer* button. Both send a message to the teacher inbox.
