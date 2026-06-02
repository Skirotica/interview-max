# Interview Max

An AI-powered mock-interview preparation tool. You give it the job description,
the company info, the interviewer(s), and your résumé; it generates a tailored
mock interview, scores every answer (1.0–10.0), lets you iterate until you hit
your target, and helps you build a reusable library of STAR stories.

## Features

- **Guided, chat-style intake** in three steps:
  1. About you — upload résumé (`.pdf` / `.docx` / `.doc` / `.txt`) or paste a link, name the role(s).
  2. The role & company — job description (upload **or** paste), company info (attachment + free text), one or more company website links, and one or more interviewers (name, persona, profile URL, notes).
  3. Prep goals — number of questions, question types (experience / technical / STAR / questions-to-ask), text vs. verbal format, in-situ vs. end-of-session feedback, and a target "pass" score.
- **Reads your links.** When you provide company website URLs, an interviewer's
  profile URL, or a résumé link, the agent fetches each page, extracts the
  readable text (preferring the main content region), and folds it into its
  context. You get a per-link summary of what was read. A plain HTTP fetch is
  tried first; if the page is JavaScript-rendered or returns too little text, it
  falls back to a **headless Chromium browser** (Playwright) that renders the
  page first. Hard login walls (e.g. LinkedIn) are still reported as unreadable
  rather than guessed at.
- **Multi-persona interviewer.** Add several interviewers and the agent assumes
  every role, labelling each question with who is asking and framing it around
  their likely concerns.
- **Scored answers** with strengths, weaknesses, table stakes, and distractors,
  plus coaching. Refine and re-score until you clear your target (default 9.0).
- **Verbal mode** uses the browser's speech recognition (mic) and speech
  synthesis (questions read aloud). Works best in Chrome/Edge.
- **STAR story repository** — capture strong answers as STAR stories, refine them
  with AI feedback, reuse them later, and **export to `.docx`** (the whole library
  or a single story). Stored in your browser (localStorage).

## Setup

```bash
cd interview-max
npm install
# Install the headless browser used for reading JavaScript-rendered links.
# Optional — the app still runs without it (plain HTTP fetch only).
npx playwright install chromium
```

Set your Anthropic API key (the agent needs it to generate questions and score
answers):

```powershell
# PowerShell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
npm start
```

```bash
# bash
export ANTHROPIC_API_KEY=sk-ant-...
npm start
```

Then open <http://localhost:3000>.

Without a key the app still loads and the full intake flow works; the status
pill shows **no API key** and agent actions return a clear error.

### Optional environment variables

| Variable                | Default              | Purpose                          |
| ----------------------- | -------------------- | -------------------------------- |
| `ANTHROPIC_API_KEY`     | —                    | Required for the AI agent        |
| `PORT`                  | `3000`               | Server port                      |
| `INTERVIEW_MAX_MODEL`   | `claude-sonnet-4-6`  | Anthropic model to use           |

## How it works

- `server.js` — Express server. Serves the static front-end, extracts text from
  uploaded files (`mammoth` for `.docx`, `pdf-parse` for `.pdf`), fetches and
  cleans supplied URLs (`/api/fetch-url`, with a light SSRF guard that blocks
  private/loopback addresses and non-http(s) schemes), exports STAR stories to
  `.docx` (`/api/export-star`), and exposes `/api/agent` with four actions:
  `generate_questions`, `evaluate_answer`, `star_feedback`, and free-form `chat`.
  It builds a system prompt from the case file (job description, résumé, company
  info, interviewers, and fetched page content) and asks the model for
  structured JSON.
- `public/` — the single-page front-end (`index.html`, `styles.css`, `app.js`).
  No build step.

## Notes

- Legacy binary `.doc` files have limited support — re-save as `.docx`/`.pdf` or
  paste the text if extraction looks garbled.
- STAR stories live in `localStorage` in your browser; they are not sent
  anywhere except to the agent when you request feedback.

> Prototype — not production-hardened (no auth, no rate limiting, single user).
