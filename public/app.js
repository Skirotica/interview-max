// Interview Max — front-end app logic
// A guided, chat-style flow: intake → goals → generated questions →
// scored interview with iteration → STAR story repository.

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  context: {
    targetRole: "",
    resume: "",
    jobDescription: "",
    companyInfo: "",
    companyUrls: [],
    interviewers: [], // {name, persona, profileUrl, notes}
    webPages: [], // {url, label, title, text} fetched from supplied links
  },
  resumeUrl: "",
  settings: {
    count: 5,
    types: [], // experience | technical | star | questions-to-ask
    mode: "text", // text | verbal
    feedbackTiming: "insitu", // insitu | end
    threshold: 9.0,
    goals: "",
  },
  questions: [],
  qIndex: 0,
  transcript: [], // {question, answer, evaluation}
  awaitingInput: null, // callback(text) when composer is active
};

const STAR_KEY = "interviewmax.star.v1";

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------
const chat = document.getElementById("chat");
const composer = document.getElementById("composer");
const composerInput = document.getElementById("composer-input");
const sendBtn = document.getElementById("send-btn");
const micBtn = document.getElementById("mic-btn");

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on") && typeof v === "function")
      node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== false && v != null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(c));
  }
  return node;
}

function escapeHtml(s) {
  return String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])
  );
}

// Minimal, safe markdown: bold, bullets, line breaks.
function mdToHtml(text) {
  const lines = escapeHtml(text).split("\n");
  let html = "";
  let inList = false;
  for (let raw of lines) {
    let line = raw
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(?<!\w)\*(?!\s)(.+?)(?<!\s)\*(?!\w)/g, "<em>$1</em>");
    if (/^\s*[-*]\s+/.test(raw)) {
      if (!inList) {
        html += "<ul>";
        inList = true;
      }
      html += `<li>${line.replace(/^\s*[-*]\s+/, "")}</li>`;
    } else {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      if (line.trim()) html += `<p>${line}</p>`;
    }
  }
  if (inList) html += "</ul>";
  return html;
}

function addMessage(role, contentNode) {
  const avatar = el("div", { class: "avatar" }, role === "agent" ? "IM" : "You");
  const bubble = el("div", { class: "bubble" });
  if (typeof contentNode === "string") bubble.innerHTML = mdToHtml(contentNode);
  else bubble.append(contentNode);
  const msg = el("div", { class: `msg ${role}` }, avatar, bubble);
  chat.append(msg);
  scrollDown();
  return bubble;
}

const agentSay = (t) => addMessage("agent", t);
const userSay = (t) => addMessage("user", t);

function scrollDown() {
  requestAnimationFrame(() => chat.scrollTo({ top: chat.scrollHeight, behavior: "smooth" }));
}

function showTyping() {
  const node = el("div", { class: "typing" }, el("span"), el("span"), el("span"));
  const bubble = addMessage("agent", node);
  return bubble.parentElement; // the .msg
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
async function extractFile(file) {
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch("/api/extract", { method: "POST", body: fd });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Upload failed");
  return data;
}

async function fetchUrl(url) {
  const res = await fetch("/api/fetch-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not read link");
  return data;
}

// Fetch every supplied link, fold readable content into context, and return a
// human-readable summary of what worked. Résumé links go into the resume field;
// everything else becomes a labelled web page in the case file.
async function ingestUrls(jobs) {
  const results = await Promise.allSettled(
    jobs.map(async (j) => ({ job: j, data: await fetchUrl(j.url) }))
  );
  const lines = [];
  results.forEach((r, i) => {
    const job = jobs[i];
    if (r.status === "fulfilled") {
      const { data } = r.value;
      const words = Math.round(data.chars / 6).toLocaleString();
      if (job.label === "Résumé link") {
        state.context.resume = (state.context.resume + "\n\n" + data.text).trim();
      } else {
        state.context.webPages.push({
          url: job.url,
          label: job.label,
          title: data.title,
          text: data.text,
        });
      }
      const via = data.source === "browser" ? " _(rendered in headless browser)_" : "";
      lines.push(`✓ Read ${job.label.toLowerCase()} — ${hostOf(job.url)} (~${words} words)${via}`);
    } else {
      lines.push(`⚠️ Couldn't read ${hostOf(job.url)} — ${r.reason.message}`);
    }
  });
  return lines;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

async function agent(action, payload = {}) {
  const res = await fetch("/api/agent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, context: state.context, payload }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Agent error");
  return data;
}

// ---------------------------------------------------------------------------
// Composer (used for interview answers & free chat)
// ---------------------------------------------------------------------------
composerInput.addEventListener("input", () => {
  composerInput.style.height = "auto";
  composerInput.style.height = Math.min(composerInput.scrollHeight, 180) + "px";
});
composerInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitComposer();
  }
});
sendBtn.addEventListener("click", submitComposer);

function submitComposer() {
  const text = composerInput.value.trim();
  if (!text || !state.awaitingInput) return;
  composerInput.value = "";
  composerInput.style.height = "auto";
  const cb = state.awaitingInput;
  state.awaitingInput = null;
  composer.hidden = true;
  cb(text);
}

function askForInput(placeholder = "Type your answer…") {
  return new Promise((resolve) => {
    composer.hidden = false;
    composerInput.placeholder = placeholder;
    micBtn.hidden = state.settings.mode !== "verbal";
    composerInput.focus();
    state.awaitingInput = resolve;
  });
}

// ---------------------------------------------------------------------------
// Speech (verbal mode)
// ---------------------------------------------------------------------------
const SpeechRec =
  window.SpeechRecognition || window.webkitSpeechRecognition || null;
let recognition = null;

micBtn.addEventListener("click", () => {
  if (!SpeechRec) {
    alert("Speech recognition isn't supported in this browser. Try Chrome/Edge.");
    return;
  }
  if (recognition) {
    recognition.stop();
    return;
  }
  recognition = new SpeechRec();
  recognition.lang = "en-US";
  recognition.interimResults = true;
  recognition.continuous = true;
  let finalText = composerInput.value;
  micBtn.classList.add("recording");
  recognition.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalText += t + " ";
      else interim += t;
    }
    composerInput.value = (finalText + interim).trim();
  };
  recognition.onend = () => {
    micBtn.classList.remove("recording");
    recognition = null;
  };
  recognition.start();
});

function speak(text) {
  if (state.settings.mode !== "verbal" || !window.speechSynthesis) return;
  const u = new SpeechSynthesisUtterance(text.replace(/\*\*/g, ""));
  u.rate = 1.0;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}

// ---------------------------------------------------------------------------
// Reusable upload field
// ---------------------------------------------------------------------------
function uploadField({ label, hint, accept, onText }) {
  const status = el("span", { class: "file-status" });
  const input = el("input", {
    type: "file",
    accept,
    style: "display:none",
    onchange: async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      status.textContent = "Reading…";
      status.className = "file-status";
      try {
        const data = await extractFile(file);
        onText(data.text, data.filename);
        status.textContent = `✓ ${data.filename} (${data.chars.toLocaleString()} chars)`;
        status.className = "file-status ok";
      } catch (err) {
        status.textContent = err.message;
        status.className = "file-status err";
      }
    },
  });
  const btn = el(
    "label",
    { class: "file-btn" },
    "⬆ Upload",
    input
  );
  return el(
    "div",
    { class: "field" },
    el("label", {}, label, hint ? el("span", { class: "hint" }, ` — ${hint}`) : false),
    el("div", { class: "upload-row" }, btn, status)
  );
}

// ---------------------------------------------------------------------------
// Flow
// ---------------------------------------------------------------------------
async function checkAgent() {
  const pill = document.getElementById("agent-status");
  try {
    const res = await fetch("/api/health");
    const data = await res.json();
    if (data.agentConfigured) {
      pill.className = "status-pill ok";
      pill.querySelector(".label").textContent = data.model;
    } else {
      pill.className = "status-pill bad";
      pill.querySelector(".label").textContent = "no API key";
    }
    return data.agentConfigured;
  } catch {
    pill.className = "status-pill bad";
    pill.querySelector(".label").textContent = "offline";
    return false;
  }
}

async function start() {
  chat.innerHTML = "";
  const configured = await checkAgent();
  agentSay(
    "👋 **Welcome to Interview Max** — your AI interview coach.\n\nI'll learn about the role and the company, then run a realistic mock interview, score every answer, and help you polish your STAR stories.\n\nLet's start with the basics."
  );
  if (!configured) {
    const note = el("div", { class: "notice" });
    note.innerHTML =
      "⚠️ The AI agent isn't configured. Set <code>ANTHROPIC_API_KEY</code> and restart the server. You can still explore the intake flow.";
    chat.append(note);
  }
  stepBasics();
}

// Step 1 — resume + target role
function stepBasics() {
  const card = el("div", { class: "card" });
  card.append(el("div", { class: "progress" }, "Step 1 of 3 · About you"));

  const role = el("textarea", {
    placeholder: "e.g. Senior Product Manager at a fintech startup",
  });
  card.append(
    uploadField({
      label: "Upload your résumé",
      hint: ".pdf, .docx, .doc, .txt",
      accept: ".pdf,.docx,.doc,.txt,.md",
      onText: (t) => (state.context.resume = t),
    })
  );

  const resumeUrl = el("input", { type: "url", placeholder: "…or paste a link to your résumé / portfolio" });
  card.append(el("div", { class: "field" }, resumeUrl));

  card.append(
    el(
      "div",
      { class: "field" },
      el("label", {}, "What role(s) are you interviewing for?"),
      role
    )
  );

  const next = el(
    "button",
    {
      class: "primary-btn",
      onclick: () => {
        state.context.targetRole = role.value.trim();
        state.resumeUrl = resumeUrl.value.trim();
        if (!state.context.targetRole) {
          role.focus();
          return;
        }
        card.querySelectorAll("input,textarea,button").forEach((n) => (n.disabled = true));
        userSay(`I'm interviewing for: ${state.context.targetRole}`);
        stepContext();
      },
    },
    "Continue →"
  );
  card.append(el("div", { class: "btn-row" }, next));
  agentSay("First, tell me about yourself and the job.").append(card);
  scrollDown();
}

// Step 2 — job description, company, interviewers
function stepContext() {
  const card = el("div", { class: "card" });
  card.append(el("div", { class: "progress" }, "Step 2 of 3 · The role & the company"));

  // Job description: upload OR paste
  const jd = el("textarea", { placeholder: "Paste the job description here…" });
  card.append(
    uploadField({
      label: "Job description",
      hint: "upload a file, or paste below",
      accept: ".pdf,.docx,.doc,.txt,.md",
      onText: (t) => {
        jd.value = t;
        state.context.jobDescription = t;
      },
    })
  );
  card.append(el("div", { class: "field" }, jd));

  // Company info: upload + paste
  const company = el("textarea", { placeholder: "Anything you know about the company, its mission, products, culture…" });
  card.append(
    uploadField({
      label: "Hiring company information",
      hint: "optional attachment (.pdf, .docx, .doc)",
      accept: ".pdf,.docx,.doc,.txt,.md",
      onText: (t) => {
        company.value = (company.value + "\n" + t).trim();
      },
    })
  );
  card.append(el("div", { class: "field" }, company));

  // Company URLs (one or more)
  const urlList = el("div", { class: "url-list" });
  function addUrlRow(val = "") {
    const input = el("input", { type: "url", placeholder: "https://company.com", value: val });
    const row = el(
      "div",
      { class: "url-row" },
      input,
      el("button", { class: "secondary-btn", onclick: () => row.remove() }, "✕")
    );
    urlList.append(row);
  }
  addUrlRow();
  card.append(
    el(
      "div",
      { class: "field" },
      el("label", {}, "Company website link(s)", el("span", { class: "hint" }, " — add as many as you like")),
      urlList,
      el("button", { class: "link-btn", onclick: () => addUrlRow() }, "+ add another link")
    )
  );

  // Interviewers (one or more)
  const ivList = el("div", {});
  function addInterviewer() {
    const idx = ivList.children.length + 1;
    const name = el("input", { type: "text", placeholder: "Name (if known)" });
    const persona = el("select", {}, ...[
      "", "Peer / teammate", "Hiring manager", "Superior / team lead", "Executive", "Recruiter / HR", "Cross-functional partner", "Panel (mixed)",
    ].map((o) => el("option", { value: o }, o || "Role / persona (if known)")));
    const profile = el("input", { type: "url", placeholder: "Profile URL (LinkedIn, etc.)" });
    const notes = el("textarea", { placeholder: "Anything you know about them…" });
    const block = el(
      "div",
      { class: "interviewer-block" },
      el(
        "div",
        { class: "ib-head" },
        `Interviewer ${idx}`,
        el("button", { class: "link-btn", onclick: () => block.remove() }, "remove")
      ),
      el("div", { class: "field" }, name),
      el("div", { class: "field" }, persona),
      el("div", { class: "field" }, profile),
      el("div", { class: "field" }, notes)
    );
    block._get = () => ({
      name: name.value.trim(),
      persona: persona.value,
      profileUrl: profile.value.trim(),
      notes: notes.value.trim(),
    });
    ivList.append(block);
  }
  addInterviewer();
  card.append(
    el(
      "div",
      { class: "field" },
      el("label", {}, "Who are you interviewing with?", el("span", { class: "hint" }, " — add one per person; I'll assume every role")),
      ivList,
      el("button", { class: "link-btn", onclick: () => addInterviewer() }, "+ add another interviewer")
    )
  );

  const next = el(
    "button",
    {
      class: "primary-btn",
      onclick: async (e) => {
        state.context.jobDescription = jd.value.trim();
        state.context.companyInfo = company.value.trim();
        state.context.companyUrls = [...urlList.querySelectorAll("input")]
          .map((i) => i.value.trim())
          .filter(Boolean);
        state.context.interviewers = [...ivList.children]
          .map((b) => b._get())
          .filter((i) => i.name || i.persona || i.profileUrl || i.notes);
        card.querySelectorAll("input,textarea,button,select").forEach((n) => (n.disabled = true));
        const ivNames = state.context.interviewers
          .map((i) => i.name || i.persona || "someone")
          .join(", ");
        userSay(
          `Job & company details added.${ivNames ? ` Interviewing with: ${ivNames}.` : ""}`
        );

        // Gather every link the candidate supplied and let the agent read them.
        const jobs = [];
        state.context.companyUrls.forEach((u) =>
          jobs.push({ url: u, label: "Company website" })
        );
        state.context.interviewers.forEach((i) => {
          if (i.profileUrl)
            jobs.push({
              url: i.profileUrl,
              label: `Interviewer profile (${i.name || i.persona || "unknown"})`,
            });
        });
        if (state.resumeUrl) jobs.push({ url: state.resumeUrl, label: "Résumé link" });

        if (jobs.length) {
          const typing = showTyping();
          const bubble = addMessage(
            "agent",
            `Reading the ${jobs.length} link${jobs.length > 1 ? "s" : ""} you provided…`
          );
          let summary;
          try {
            summary = await ingestUrls(jobs);
          } catch (err) {
            summary = [`⚠️ Link fetch failed: ${err.message}`];
          }
          typing.remove();
          bubble.innerHTML = mdToHtml(
            `Here's what I could pull from your links:\n\n${summary.join("\n")}`
          );
        }
        stepGoals();
      },
    },
    "Continue →"
  );
  card.append(el("div", { class: "btn-row" }, next));
  agentSay("Now the role and the company. Only the job description is required — everything else sharpens the questions.").append(card);
  scrollDown();
}

// Step 3 — goals & format
function stepGoals() {
  const card = el("div", { class: "card" });
  card.append(el("div", { class: "progress" }, "Step 3 of 3 · Your prep goals"));

  // count
  const count = el("input", { type: "number", min: "1", max: "20", value: "5" });
  card.append(el("div", { class: "field" }, el("label", {}, "How many questions?"), count));

  // types (multi)
  const typeDefs = [
    { id: "experience", label: "About my experience" },
    { id: "technical", label: "Technical questions" },
    { id: "star", label: 'STAR / "Tell me about a time…"' },
    { id: "questions-to-ask", label: "Questions to ask the interviewer" },
  ];
  const typeChips = el("div", { class: "chip-group" });
  const selectedTypes = new Set();
  typeDefs.forEach((t) => {
    const chip = el("div", { class: "chip", onclick: () => {
      chip.classList.toggle("active");
      if (selectedTypes.has(t.id)) selectedTypes.delete(t.id);
      else selectedTypes.add(t.id);
    } }, t.label);
    typeChips.append(chip);
  });
  card.append(el("div", { class: "field" }, el("label", {}, "Type of questions", el("span", { class: "hint" }, " — pick one or more")), typeChips));

  // mode
  const modeChips = el("div", { class: "chip-group" });
  let mode = "text";
  [["text", "💬 Text-based"], ["verbal", "🎙️ Verbal (spoken)"]].forEach(([id, label], i) => {
    const chip = el("div", { class: "chip" + (i === 0 ? " active" : ""), onclick: () => {
      mode = id;
      [...modeChips.children].forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
    } }, label);
    modeChips.append(chip);
  });
  card.append(el("div", { class: "field" }, el("label", {}, "Interview format"), modeChips));

  // feedback timing
  const fbChips = el("div", { class: "chip-group" });
  let timing = "insitu";
  [["insitu", "⚡ Feedback after each answer (iterate)"], ["end", "📋 Hold feedback until the end"]].forEach(([id, label], i) => {
    const chip = el("div", { class: "chip" + (i === 0 ? " active" : ""), onclick: () => {
      timing = id;
      [...fbChips.children].forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
    } }, label);
    fbChips.append(chip);
  });
  card.append(el("div", { class: "field" }, el("label", {}, "Feedback style"), fbChips));

  // threshold
  const threshold = el("input", { type: "number", min: "1", max: "10", step: "0.1", value: "9.0" });
  card.append(el("div", { class: "field" }, el("label", {}, "Target score to “pass” an answer", el("span", { class: "hint" }, " — default 9.0")), threshold));

  // free-text goals
  const goals = el("textarea", { placeholder: "e.g. I struggle with concise answers; I want to highlight my leadership…" });
  card.append(el("div", { class: "field" }, el("label", {}, "Anything specific you want to work on?", el("span", { class: "hint" }, " — optional")), goals));

  const begin = el("button", { class: "primary-btn", onclick: () => {
    state.settings.count = Math.max(1, Math.min(20, parseInt(count.value) || 5));
    state.settings.types = [...selectedTypes];
    state.settings.mode = mode;
    state.settings.feedbackTiming = timing;
    state.settings.threshold = Math.max(1, Math.min(10, parseFloat(threshold.value) || 9.0));
    state.settings.goals = goals.value.trim();
    card.querySelectorAll("input,textarea,button").forEach((n) => (n.disabled = true));
    userSay(
      `${state.settings.count} questions · ${state.settings.types.length ? state.settings.types.join(", ") : "mixed"} · ${state.settings.mode} · ${state.settings.feedbackTiming === "insitu" ? "iterate as I go" : "feedback at the end"} · target ${state.settings.threshold.toFixed(1)}`
    );
    beginInterview();
  } }, "Start the interview →");
  card.append(el("div", { class: "btn-row" }, begin));
  agentSay("Last step — how should we run this session?").append(card);
  scrollDown();
}

// Generate questions, then run the loop
async function beginInterview() {
  const typing = showTyping();
  try {
    const { questions } = await agent("generate_questions", {
      count: state.settings.count,
      types: state.settings.types,
      settings: { goals: state.settings.goals },
    });
    typing.remove();
    state.questions = questions;
    state.qIndex = 0;
    agentSay(
      `Great — I've prepared **${questions.length} question${questions.length > 1 ? "s" : ""}** tailored to ${state.context.targetRole || "the role"}. Let's begin. Answer naturally; ${state.settings.feedbackTiming === "insitu" ? `I'll score each answer (target **${state.settings.threshold.toFixed(1)}**) and you can refine until you nail it.` : "I'll hold all feedback until the end."}`
    );
    nextQuestion();
  } catch (err) {
    typing.remove();
    agentSay(`⚠️ I couldn't generate questions: ${err.message}`);
  }
}

async function nextQuestion() {
  if (state.qIndex >= state.questions.length) return finishInterview();
  const q = state.questions[state.qIndex];
  const header = q.asker ? `**[${q.asker}]**\n\n` : "";
  agentSay(`${header}*Question ${state.qIndex + 1} of ${state.questions.length}*\n\n${q.question}`);
  speak(q.question);
  await handleAnswer(q);
}

async function handleAnswer(q) {
  const answer = await askForInput("Type or speak your answer…");
  userSay(answer);
  state.transcript[state.qIndex] = { question: q.question, answer, evaluation: null };

  if (state.settings.feedbackTiming === "end") {
    state.qIndex++;
    return nextQuestion();
  }

  await evaluateAndOffer(q, answer);
}

async function evaluateAndOffer(q, answer) {
  const typing = showTyping();
  let evalData;
  try {
    const { evaluation } = await agent("evaluate_answer", {
      question: q.question,
      answer,
      threshold: state.settings.threshold,
    });
    evalData = evaluation;
  } catch (err) {
    typing.remove();
    agentSay(`⚠️ Couldn't score that: ${err.message}`);
    state.qIndex++;
    return nextQuestion();
  }
  typing.remove();
  state.transcript[state.qIndex].evaluation = evalData;
  renderEvaluation(evalData);

  const passed = evalData.score >= state.settings.threshold;

  // STAR capture offer
  if (evalData.starWorthy) {
    offerStarCapture(evalData, q, answer);
  }

  // Iterate or move on
  const actions = el("div", { class: "btn-row" });
  if (!passed) {
    actions.append(
      el("button", { class: "primary-btn", onclick: async () => {
        actions.remove();
        agentSay("Let's refine it. Take another pass:");
        speak("Let's refine it. Take another pass.");
        const better = await askForInput("Refine your answer…");
        userSay(better);
        state.transcript[state.qIndex] = { question: q.question, answer: better, evaluation: null };
        await evaluateAndOffer(q, better);
      } }, `↻ Refine (target ${state.settings.threshold.toFixed(1)})`)
    );
  }
  actions.append(
    el("button", { class: passed ? "primary-btn" : "secondary-btn", onclick: () => {
      actions.remove();
      state.qIndex++;
      nextQuestion();
    } }, passed ? "✓ Next question →" : "Skip to next →")
  );
  chat.append(actions);
  scrollDown();
}

function scoreColor(score) {
  if (score >= 8.5) return "#34d399";
  if (score >= 6.5) return "#fbbf24";
  return "#f87171";
}

function renderEvaluation(e) {
  const card = el("div", { class: "eval" });
  // Score ring: a conic-gradient outer ring with a solid inner "hole"
  // showing the numeric score.
  const ring = el("div", { class: "score-ring" });
  ring.style.background = `conic-gradient(${scoreColor(e.score)} ${
    (e.score / 10) * 360
  }deg, #2a2f3a 0deg)`;
  ring.style.position = "relative";
  const hole = el(
    "div",
    {
      style:
        "position:absolute;inset:6px;border-radius:50%;background:#1e222b;display:grid;place-items:center;font-size:18px;",
    },
    (e.score ?? 0).toFixed(1)
  );
  ring.append(hole);

  card.append(
    el("div", { class: "eval-head" }, ring, el("div", { class: "eval-verdict" }, e.verdict || ""))
  );

  const body = el("div", { class: "eval-body" });
  const section = (title, items, cls) => {
    if (!items || !items.length) return null;
    return el(
      "div",
      { class: "eval-section" },
      el("h4", { class: cls }, title),
      el("ul", {}, ...items.map((i) => el("li", {}, i)))
    );
  };
  body.append(
    section("✓ Strengths", e.strengths, "tag-strength"),
    section("△ To improve", e.weaknesses, "tag-weak"),
    section("Table stakes", e.tableStakes),
    section("✕ Distractors to cut", e.distractors, "tag-distractor")
  );
  if (e.coaching)
    body.append(el("div", { class: "eval-section" }, el("h4", {}, "Coaching"), el("div", { html: mdToHtml(e.coaching) })));
  card.append(body);

  const bubble = addMessage("agent", "Here's how that answer landed:");
  bubble.append(card);
  scrollDown();
}

function offerStarCapture(evalData, q, answer) {
  const note = el("div", { class: "card" });
  note.append(
    el("p", { html: mdToHtml(`💡 That sounds like a real experience worth saving as a **STAR story**${evalData.suggestedStarTitle ? `: *${evalData.suggestedStarTitle}*` : ""}.`) })
  );
  note.append(
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: "secondary-btn", onclick: () => {
        note.remove();
        openStarEditor({
          title: evalData.suggestedStarTitle || "",
          action: answer,
        });
      } }, "★ Capture as STAR story")
    )
  );
  chat.append(note);
  scrollDown();
}

async function finishInterview() {
  composer.hidden = true;
  if (state.settings.feedbackTiming === "end") {
    agentSay("That's all the questions. Let me review your answers now…");
    for (let i = 0; i < state.transcript.length; i++) {
      const t = state.transcript[i];
      if (!t || t.evaluation) continue;
      const typing = showTyping();
      try {
        const { evaluation } = await agent("evaluate_answer", {
          question: t.question,
          answer: t.answer,
          threshold: state.settings.threshold,
        });
        typing.remove();
        agentSay(`**Question ${i + 1}:** ${t.question}`);
        t.evaluation = evaluation;
        renderEvaluation(evaluation);
        if (evaluation.starWorthy) offerStarCapture(evaluation, { question: t.question }, t.answer);
      } catch (err) {
        typing.remove();
        agentSay(`⚠️ Couldn't score question ${i + 1}: ${err.message}`);
      }
    }
  }

  const scored = state.transcript.filter((t) => t?.evaluation);
  const avg = scored.length
    ? (scored.reduce((s, t) => s + (t.evaluation.score || 0), 0) / scored.length).toFixed(1)
    : null;

  agentSay(
    `🎉 **Interview complete!**${avg ? ` Your average score was **${avg}/10**.` : ""}\n\nReview your scored answers above. You can save strong answers as STAR stories (★ top-right), refine them anytime, or run a fresh session with the ↻ button.`
  );

  const actions = el(
    "div",
    { class: "btn-row" },
    el("button", { class: "primary-btn", onclick: () => openStarDrawer() }, "★ Open STAR repository"),
    el("button", { class: "secondary-btn", onclick: () => location.reload() }, "↻ New session")
  );
  chat.append(actions);
  scrollDown();
}

// ---------------------------------------------------------------------------
// STAR story repository
// ---------------------------------------------------------------------------
function loadStars() {
  try {
    return JSON.parse(localStorage.getItem(STAR_KEY)) || [];
  } catch {
    return [];
  }
}
function saveStars(list) {
  localStorage.setItem(STAR_KEY, JSON.stringify(list));
  document.getElementById("star-count").textContent = list.length;
}

async function exportStars(stories, triggerBtn) {
  if (!stories.length) {
    alert("No STAR stories to export yet.");
    return;
  }
  const label = triggerBtn?.textContent;
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = "Building…";
  }
  try {
    const res = await fetch("/api/export-star", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stories }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || "Export failed");
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const name =
      stories.length === 1
        ? (stories[0].title || "STAR_Story").replace(/[^a-z0-9]+/gi, "_")
        : "STAR_Stories";
    a.download = `${name || "STAR_Stories"}.docx`;
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    alert("Could not export: " + err.message);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = label;
    }
  }
}

const drawer = document.getElementById("star-drawer");
const backdrop = document.getElementById("drawer-backdrop");

function openStarDrawer() {
  renderStarList();
  drawer.hidden = false;
  backdrop.hidden = false;
}
function closeStarDrawer() {
  drawer.hidden = true;
  backdrop.hidden = true;
}
document.getElementById("star-repo-btn").addEventListener("click", openStarDrawer);
document.getElementById("star-close").addEventListener("click", closeStarDrawer);
backdrop.addEventListener("click", closeStarDrawer);
document.getElementById("new-star-btn").addEventListener("click", () => openStarEditor({}));
document.getElementById("export-all-btn").addEventListener("click", (e) =>
  exportStars(loadStars(), e.currentTarget)
);
document.getElementById("restart-btn").addEventListener("click", () => {
  if (confirm("Start a new session? Your STAR stories are saved.")) location.reload();
});

function renderStarList() {
  const list = document.getElementById("star-list");
  const stars = loadStars();
  list.innerHTML = "";
  if (!stars.length) {
    list.append(el("p", { class: "muted" }, "No STAR stories yet. Capture them during interviews, or create one above."));
    return;
  }
  stars.forEach((s) => {
    const item = el(
      "div",
      { class: "star-item" },
      el("h3", {}, s.title || "Untitled story"),
      el("div", { class: "star-meta" }, `${s.score ? `Strength ${s.score}/10 · ` : ""}updated ${new Date(s.updated).toLocaleDateString()}`),
      el("div", { html: mdToHtml(`**S:** ${s.situation || "—"}\n**T:** ${s.task || "—"}\n**A:** ${s.action || "—"}\n**R:** ${s.result || "—"}`) }),
      el(
        "div",
        { class: "star-actions" },
        el("button", { class: "secondary-btn", onclick: () => openStarEditor(s) }, "Edit / Refine"),
        el("button", { class: "link-btn", onclick: (e) => exportStars([s], e.currentTarget) }, "⬇ .docx"),
        el("button", { class: "link-btn", onclick: () => {
          if (confirm("Delete this story?")) {
            saveStars(loadStars().filter((x) => x.id !== s.id));
            renderStarList();
          }
        } }, "Delete")
      )
    );
    list.append(item);
  });
}

function openStarEditor(seed = {}) {
  openStarDrawer();
  const list = document.getElementById("star-list");
  list.innerHTML = "";
  const f = {};
  const make = (key, label, ph, isArea = true) => {
    const input = isArea
      ? el("textarea", { placeholder: ph }, seed[key] || "")
      : el("input", { type: "text", placeholder: ph, value: seed[key] || "" });
    if (isArea && seed[key]) input.value = seed[key];
    f[key] = input;
    return el("div", { class: "field" }, el("label", {}, label), input);
  };

  const fb = el("div", {});
  const editor = el(
    "div",
    { class: "card" },
    el("div", { class: "progress" }, seed.id ? "Refine STAR story" : "New STAR story"),
    make("title", "Title", "e.g. Turned around a failing launch", false),
    make("situation", "Situation", "Set the scene — context & stakes"),
    make("task", "Task", "What was your responsibility / goal?"),
    make("action", "Action", "What did YOU specifically do?"),
    make("result", "Result", "Outcome — quantify it where you can"),
    fb,
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: "primary-btn", onclick: () => {
        const stars = loadStars();
        const record = {
          id: seed.id || crypto.randomUUID(),
          title: f.title.value.trim(),
          situation: f.situation.value.trim(),
          task: f.task.value.trim(),
          action: f.action.value.trim(),
          result: f.result.value.trim(),
          score: seed.score || null,
          updated: Date.now(),
        };
        const idx = stars.findIndex((x) => x.id === record.id);
        if (idx >= 0) stars[idx] = record;
        else stars.push(record);
        saveStars(stars);
        renderStarList();
      } }, "💾 Save"),
      el("button", { class: "secondary-btn", onclick: async () => {
        const instruction = prompt("Ask the coach for specific help (optional):", "Tighten this and quantify the result.") || "";
        fb.innerHTML = "";
        const t = el("p", { class: "muted" }, "Coach is reviewing…");
        fb.append(t);
        try {
          const story = {
            title: f.title.value, situation: f.situation.value, task: f.task.value,
            action: f.action.value, result: f.result.value,
          };
          const { star } = await agent("star_feedback", { story, instruction });
          t.remove();
          if (star.refined) {
            f.title.value = star.refined.title || f.title.value;
            f.situation.value = star.refined.situation || f.situation.value;
            f.task.value = star.refined.task || f.task.value;
            f.action.value = star.refined.action || f.action.value;
            f.result.value = star.refined.result || f.result.value;
          }
          fb.innerHTML = "";
          fb.append(el("div", { class: "notice", style: "color:var(--text);background:rgba(108,140,255,.1);border-color:rgba(108,140,255,.3)", html: mdToHtml(`**Coach (${star.score ? star.score + "/10" : "feedback"}):** ${star.feedback || ""}\n\n*Fields above were refined — review and Save.*`) }));
        } catch (err) {
          t.textContent = "⚠️ " + err.message;
        }
      } }, "✨ Get AI feedback"),
      el("button", { class: "link-btn", onclick: () => renderStarList() }, "Cancel")
    )
  );
  list.append(editor);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
saveStars(loadStars()); // refresh badge count
start();
