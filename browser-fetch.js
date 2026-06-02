// Headless-browser fetching for pages that a plain HTTP GET can't read
// (JavaScript-rendered sites, content behind soft walls). Playwright is loaded
// lazily and the browser is kept warm between requests, then closed when idle,
// so the server still runs fine if Playwright/Chromium aren't installed.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

let _playwright = null;
let _browser = null;
let _idleTimer = null;
let _available = null; // cache the availability probe

async function loadPlaywright() {
  if (!_playwright) _playwright = await import("playwright");
  return _playwright;
}

export async function browserAvailable() {
  if (_available !== null) return _available;
  try {
    await loadPlaywright();
    _available = true;
  } catch {
    _available = false;
  }
  return _available;
}

function scheduleIdleClose() {
  clearTimeout(_idleTimer);
  _idleTimer = setTimeout(async () => {
    const b = _browser;
    _browser = null;
    try {
      await b?.close();
    } catch {
      /* ignore */
    }
  }, 60000); // close Chromium after a minute of inactivity
}

async function getBrowser() {
  const pw = await loadPlaywright();
  if (!_browser || !_browser.isConnected()) {
    _browser = await pw.chromium.launch({ headless: true });
  }
  scheduleIdleClose();
  return _browser;
}

export async function fetchWithBrowser(url, { timeout = 20000 } = {}) {
  const browser = await getBrowser();
  const context = await browser.newContext({
    userAgent: UA,
    viewport: { width: 1280, height: 900 },
    javaScriptEnabled: true,
  });
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout });
    // Give client-side rendering a moment to populate the DOM.
    await page.waitForTimeout(1800);
    const result = await page.evaluate(() => {
      for (const sel of [
        "script", "style", "noscript", "nav", "header", "footer", "aside", "form",
      ]) {
        document.querySelectorAll(sel).forEach((n) => n.remove());
      }
      const main =
        document.querySelector("article") ||
        document.querySelector("main") ||
        document.body;
      const text = (main?.innerText || "")
        .replace(/[ \t\f\v]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      return { title: document.title || "", text };
    });
    scheduleIdleClose();
    return {
      title: result.title.trim(),
      text: result.text.slice(0, 40000),
      chars: result.text.length,
    };
  } finally {
    await context.close().catch(() => {});
  }
}
