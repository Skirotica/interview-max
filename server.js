import express from "express";
import multer from "multer";
import mammoth from "mammoth";
import Anthropic from "@anthropic-ai/sdk";
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  AlignmentType,
} from "docx";
import { browserAvailable, fetchWithBrowser } from "./browser-fetch.js";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { createRequire } from "module";

// pdf-parse ships a debug harness in its index that reads a local test file on
// import; importing the lib entry point directly avoids that side effect.
const require = createRequire(import.meta.url);
const pdfParse = require("pdf-parse/lib/pdf-parse.js");

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;
const MODEL = process.env.INTERVIEW_MAX_MODEL || "claude-sonnet-4-6";
const apiKey = process.env.ANTHROPIC_API_KEY;

const anthropic = apiKey ? new Anthropic({ apiKey }) : null;

const app = express();
app.use(express.json({ limit: "5mb" }));
app.use(express.static(join(__dirname, "public")));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB
});

// ---------------------------------------------------------------------------
// File extraction
// ---------------------------------------------------------------------------
async function extractText(file) {
  const name = (file.originalname || "").toLowerCase();
  const buffer = file.buffer;

  if (name.endsWith(".pdf")) {
    const data = await pdfParse(buffer);
    return data.text;
  }
  if (name.endsWith(".docx")) {
    const { value } = await mammoth.extractRawText({ buffer });
    return value;
  }
  if (name.endsWith(".txt") || name.endsWith(".md")) {
    return buffer.toString("utf8");
  }
  if (name.endsWith(".doc")) {
    // Legacy binary .doc isn't reliably parseable without external tooling.
    // Fall back to a best-effort strip of printable ASCII runs.
    const ascii = buffer
      .toString("latin1")
      .replace(/[^\x20-\x7E\n\r\t]+/g, " ")
      .replace(/\s{3,}/g, "\n")
      .trim();
    if (ascii.length < 40) {
      throw new Error(
        "Legacy .doc files have limited support. Please re-save as .docx or .pdf, or paste the text."
      );
    }
    return ascii;
  }
  throw new Error("Unsupported file type. Use .pdf, .docx, .doc, .txt, or .md.");
}

app.post("/api/extract", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded." });
    const text = await extractText(req.file);
    res.json({
      filename: req.file.originalname,
      chars: text.length,
      text: text.slice(0, 60000), // guard against runaway documents
    });
  } catch (err) {
    res.status(400).json({ error: err.message || "Could not read that file." });
  }
});

// ---------------------------------------------------------------------------
// URL fetching — the agent reads the pages the user links to
// ---------------------------------------------------------------------------
function htmlToText(html) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]).trim() : "";

  let s = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    // Drop boilerplate chrome so the agent gets mostly real content.
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<header[\s\S]*?<\/header>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<aside[\s\S]*?<\/aside>/gi, " ")
    .replace(/<form[\s\S]*?<\/form>/gi, " ");

  // Prefer the main content region if the page marks one.
  const main = s.match(/<article[\s\S]*?<\/article>/i) || s.match(/<main[\s\S]*?<\/main>/i);
  if (main && main[0].replace(/<[^>]+>/g, "").trim().length > 200) s = main[0];

  s = s
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, " ");
  s = decodeEntities(s)
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^[ \t]+/gm, "")
    .trim();
  return { title, text: s };
}

function decodeEntities(str) {
  const named = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘",
    ldquo: "“", rdquo: "”", trade: "™", reg: "®", copy: "©",
  };
  return str
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => (named[n.toLowerCase()] ?? m));
}

// Light SSRF guard: only public http(s) targets.
function isFetchableUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  )
    return false;
  return true;
}

// Plain HTTP GET + HTML-to-text. Fast, but blind to JavaScript-rendered pages.
async function plainFetch(rawUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(rawUrl, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        // Many sites serve a stub to unknown agents; present as a real browser.
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
      },
    });
    const type = resp.headers.get("content-type") || "";
    const body = await resp.text();
    if (!resp.ok) throw new Error(`Site returned HTTP ${resp.status}.`);
    let title = "";
    let text = body;
    if (type.includes("html") || /<html/i.test(body)) {
      ({ title, text } = htmlToText(body));
    } else {
      text = body.trim();
    }
    return { title, text: text.slice(0, 40000), chars: text.length };
  } finally {
    clearTimeout(timer);
  }
}

// Threshold below which a page is treated as "thin" — likely a JS shell or a
// soft login wall — and worth a headless-browser retry.
const THIN_TEXT = 250;

async function fetchUrlText(rawUrl) {
  if (!isFetchableUrl(rawUrl))
    throw new Error("Only public http(s) URLs can be fetched.");

  let plain = null;
  let plainErr = null;
  try {
    plain = await plainFetch(rawUrl);
    if (plain.chars >= THIN_TEXT) return { ...plain, source: "fetch" };
  } catch (err) {
    plainErr = err;
  }

  // Plain fetch failed or returned little — try a real headless browser, which
  // can render JavaScript-driven pages.
  if (await browserAvailable()) {
    try {
      const rendered = await fetchWithBrowser(rawUrl);
      if (rendered.chars >= 40) return { ...rendered, source: "browser" };
    } catch {
      /* fall back to whatever the plain fetch produced */
    }
  }

  if (plain && plain.chars >= 40) return { ...plain, source: "fetch" };
  throw (
    plainErr ||
    new Error(
      "The page returned almost no readable text (it may require login, even in a real browser)."
    )
  );
}

app.post("/api/fetch-url", async (req, res) => {
  const url = (req.body?.url || "").trim();
  if (!url) return res.status(400).json({ error: "No URL provided." });
  try {
    const data = await fetchUrlText(url);
    res.json({ url, ...data });
  } catch (err) {
    res.status(400).json({ url, error: err.message || "Could not read that link." });
  }
});

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------
function clip(str, n = 12000) {
  if (!str) return "";
  return str.length > n ? str.slice(0, n) + "\n…[truncated]" : str;
}

function buildContextBlock(ctx = {}) {
  const parts = [];
  if (ctx.targetRole) parts.push(`# Target role(s)\n${ctx.targetRole}`);
  if (ctx.jobDescription)
    parts.push(`# Job description\n${clip(ctx.jobDescription)}`);
  if (ctx.resume) parts.push(`# Candidate's resume\n${clip(ctx.resume)}`);
  if (ctx.companyInfo)
    parts.push(`# Hiring company information\n${clip(ctx.companyInfo)}`);
  if (ctx.companyUrls?.length)
    parts.push(`# Company website link(s)\n${ctx.companyUrls.join("\n")}`);
  if (ctx.webPages?.length) {
    const pages = ctx.webPages
      .map(
        (p) =>
          `## ${p.label || "Link"} — ${p.url}${p.title ? ` (“${p.title}”)` : ""}\n${clip(
            p.text,
            6000
          )}`
      )
      .join("\n\n");
    parts.push(
      `# Content fetched from the supplied links\n(Use this real page content; do not invent details beyond it.)\n\n${pages}`
    );
  }
  if (ctx.interviewers?.length) {
    const who = ctx.interviewers
      .map(
        (i, idx) =>
          `Interviewer ${idx + 1}: ${i.name || "(name unknown)"} — role/persona: ${
            i.persona || "unknown"
          }${i.profileUrl ? `\n  profile: ${i.profileUrl}` : ""}${
            i.notes ? `\n  notes: ${i.notes}` : ""
          }`
      )
      .join("\n");
    parts.push(`# Interviewer(s)\n${who}`);
  }
  return parts.join("\n\n");
}

const BASE_PERSONA = `You are "Interview Max", an expert interview coach and mock interviewer.
You draw on the supplied job description, the candidate's resume, the hiring company's
information, the interviewer profiles, and widely known best practices for interviewing.
When more than one interviewer is supplied, you assume ALL of their roles and you always
make clear WHO is asking each question (e.g., "[Priya, Hiring Manager]"). You frame
questions around that person's likely concerns (a peer probes collaboration, an executive
probes business impact, a technical lead probes depth, etc.).
Be encouraging, concrete, and specific. Never invent facts about the candidate.`;

function requireAgent(res) {
  if (!anthropic) {
    res.status(503).json({
      error:
        "The AI agent is not configured. Set the ANTHROPIC_API_KEY environment variable and restart the server.",
    });
    return false;
  }
  return true;
}

async function callModel({ system, messages, maxTokens = 2000 }) {
  const resp = await anthropic.messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    system,
    messages,
  });
  return resp.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

// Pull the first JSON object/array out of a model response, tolerating prose
// or ```json fences around it.
function parseJson(text) {
  if (!text) throw new Error("Empty model response");
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.search(/[\[{]/);
  if (start === -1) throw new Error("No JSON found in model response");
  // Walk to the matching closing bracket.
  const open = candidate[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let end = -1;
  let inStr = false;
  let esc = false;
  for (let i = start; i < candidate.length; i++) {
    const c = candidate[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) throw new Error("Truncated JSON in model response");
  return JSON.parse(candidate.slice(start, end + 1));
}

app.post("/api/agent", async (req, res) => {
  if (!requireAgent(res)) return;
  const { action, context = {}, payload = {} } = req.body || {};
  const ctxBlock = buildContextBlock(context);

  try {
    if (action === "generate_questions") {
      const { count = 5, types = [], settings = {} } = payload;
      const system = `${BASE_PERSONA}

Use the following case file to craft the interview.

${ctxBlock || "(No documents supplied — rely on the role title and best practices.)"}`;

      const typeText = types.length
        ? types.join(", ")
        : "a balanced mix appropriate to the role";

      const prompt = `Generate ${count} mock interview question(s).
Question type focus: ${typeText}.
${settings.goals ? `Candidate's stated prep goals: ${settings.goals}` : ""}

Return ONLY a JSON array. Each element:
{
  "id": <number starting at 1>,
  "asker": "<short label of who is asking, e.g. 'Priya, Hiring Manager' or 'Interviewer'>",
  "type": "<experience | technical | star | questions-to-ask>",
  "question": "<the question text, addressed to the candidate>",
  "intent": "<one short sentence on what a great answer demonstrates>"
}`;

      const text = await callModel({
        system,
        messages: [{ role: "user", content: prompt }],
        maxTokens: 2500,
      });
      return res.json({ questions: parseJson(text) });
    }

    if (action === "evaluate_answer") {
      const { question, answer, threshold = 9.0 } = payload;
      const system = `${BASE_PERSONA}

You are scoring a candidate's answer. Be a fair but demanding evaluator.
Scores: 1.0-10.0 (one decimal). The candidate's target is ${threshold}.

Case file:
${ctxBlock || "(No documents supplied.)"}`;

      const prompt = `Question asked: """${question}"""

Candidate's answer: """${answer}"""

Evaluate the answer. Return ONLY a JSON object:
{
  "score": <number 1.0-10.0>,
  "verdict": "<one sentence overall judgment>",
  "strengths": ["<specific strong aspects>"],
  "weaknesses": ["<specific weak aspects to fix>"],
  "tableStakes": ["<baseline things expected that were present or missing>"],
  "distractors": ["<rambling / irrelevant / off-message parts to cut>"],
  "coaching": "<2-4 sentences of concrete advice to raise the score>",
  "starWorthy": <true if the answer recounts a real past experience that should be captured as a STAR story>,
  "suggestedStarTitle": "<short title if starWorthy, else empty string>"
}`;

      const text = await callModel({
        system,
        messages: [{ role: "user", content: prompt }],
        maxTokens: 1800,
      });
      return res.json({ evaluation: parseJson(text) });
    }

    if (action === "star_feedback") {
      const { story = {}, instruction = "" } = payload;
      const system = `${BASE_PERSONA}

You help candidates craft tight STAR stories (Situation, Task, Action, Result).
Push for quantified results and clear personal ownership ("I", not "we").

Case file (for relevance/tailoring):
${ctxBlock || "(No documents supplied.)"}`;

      const prompt = `Here is a STAR story draft (any field may be empty):
Title: ${story.title || "(untitled)"}
Situation: ${story.situation || ""}
Task: ${story.task || ""}
Action: ${story.action || ""}
Result: ${story.result || ""}
${instruction ? `\nThe candidate specifically asks: ${instruction}` : ""}

Return ONLY a JSON object:
{
  "feedback": "<specific, actionable critique>",
  "refined": {
    "title": "<refined title>",
    "situation": "<tightened>",
    "task": "<tightened>",
    "action": "<tightened, first-person, specific>",
    "result": "<tightened, quantified where possible>"
  },
  "score": <number 1.0-10.0 reflecting story strength>
}`;

      const text = await callModel({
        system,
        messages: [{ role: "user", content: prompt }],
        maxTokens: 1800,
      });
      return res.json({ star: parseJson(text) });
    }

    if (action === "chat") {
      const { messages = [] } = payload;
      const system = `${BASE_PERSONA}

Case file:
${ctxBlock || "(No documents supplied yet.)"}`;
      const text = await callModel({
        system,
        messages,
        maxTokens: 1500,
      });
      return res.json({ reply: text });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err) {
    console.error("Agent error:", err);
    res
      .status(500)
      .json({ error: err.message || "The agent ran into a problem." });
  }
});

// ---------------------------------------------------------------------------
// Export STAR stories to .docx
// ---------------------------------------------------------------------------
function starSection(story, index) {
  const out = [];
  out.push(
    new Paragraph({
      heading: HeadingLevel.HEADING_1,
      spacing: { before: index === 0 ? 0 : 360, after: 120 },
      children: [new TextRun(story.title?.trim() || `STAR Story ${index + 1}`)],
    })
  );
  if (story.score) {
    out.push(
      new Paragraph({
        spacing: { after: 120 },
        children: [
          new TextRun({
            text: `Strength: ${story.score}/10`,
            italics: true,
            color: "666666",
          }),
        ],
      })
    );
  }
  const part = (label, value) => {
    if (!value || !value.trim()) return;
    out.push(
      new Paragraph({
        spacing: { after: 100 },
        children: [
          new TextRun({ text: `${label}: `, bold: true }),
          new TextRun(value.trim()),
        ],
      })
    );
  };
  part("Situation", story.situation);
  part("Task", story.task);
  part("Action", story.action);
  part("Result", story.result);
  return out;
}

app.post("/api/export-star", async (req, res) => {
  try {
    const stories = Array.isArray(req.body?.stories) ? req.body.stories : [];
    if (!stories.length)
      return res.status(400).json({ error: "No STAR stories to export." });

    const title =
      stories.length === 1
        ? stories[0].title?.trim() || "STAR Story"
        : "STAR Stories";

    const children = [
      new Paragraph({
        heading: HeadingLevel.TITLE,
        alignment: AlignmentType.CENTER,
        spacing: { after: 60 },
        children: [new TextRun(title)],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 240 },
        children: [
          new TextRun({
            text: `Interview Max · exported ${new Date().toLocaleDateString()}`,
            italics: true,
            color: "888888",
          }),
        ],
      }),
      ...stories.flatMap((s, i) => starSection(s, i)),
    ];

    const doc = new Document({ sections: [{ children }] });
    const buffer = await Packer.toBuffer(doc);

    const safe = title.replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "") || "STAR_Stories";
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${safe}.docx"`);
    res.send(buffer);
  } catch (err) {
    console.error("Export error:", err);
    res.status(500).json({ error: err.message || "Could not build the document." });
  }
});

app.get("/api/health", async (_req, res) => {
  res.json({
    ok: true,
    agentConfigured: Boolean(anthropic),
    model: MODEL,
    headlessBrowser: await browserAvailable(),
  });
});

app.listen(PORT, () => {
  console.log(`\n  Interview Max running at  http://localhost:${PORT}`);
  console.log(
    `  Agent: ${anthropic ? `configured (${MODEL})` : "NOT configured — set ANTHROPIC_API_KEY"}\n`
  );
});
