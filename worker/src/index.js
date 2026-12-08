// Kladd support endpoint (Cloudflare Worker).
//
// POST /issue turns a report from the support form on the Kladd website into a GitHub
// issue. The reporter's email address, if given, never goes into the issue: it is kept
// in Workers KV under `issue-<number>` for 180 days so Henrik can reply.
//
// One plain ES module, no dependencies and no build step, so it can be uploaded as is.
// The helpers are named exports so `node --test worker/test` can test them.
//
// Bindings and settings (see worker/README.md):
//   CONTACTS          KV namespace: contact addresses and rate-limit counters
//   GITHUB_TOKEN      secret: fine-grained token, Issues read/write on GITHUB_REPO only
//   TURNSTILE_SECRET  secret: Turnstile secret key
//   GITHUB_REPO       "owner/name"
//   ALLOWED_ORIGINS   comma-separated origins allowed to call the endpoint
//   ALLOW_LOCALHOST   "true" also allows http://localhost:8000 (local preview)

export const MAX_BODY_BYTES = 20 * 1024;
export const RATE_LIMIT_MAX = 5;
export const RATE_LIMIT_WINDOW_SECONDS = 60 * 60;
export const CONTACT_TTL_SECONDS = 180 * 24 * 60 * 60;
export const LOCALHOST_ORIGIN = "http://localhost:8000";

export const KINDS = {
  bug: { label: "bug", title: "Bug report" },
  feature: { label: "enhancement", title: "Feature request" },
  question: { label: "question", title: "Question" },
};

export const PLATFORMS = {
  mac: "Mac",
  iphone: "iPhone",
  ipad: "iPad",
  other: "Other",
};

/** The app a report is about. Kluss's support page sends "kluss"; older pages send nothing (Kladd). */
export const APPS = {
  kladd: { name: "Kladd", label: null },
  kluss: { name: "Kluss", label: "kluss" },
};

export const LANGUAGES = {
  en: "English",
  nb: "Norwegian (bokmål)",
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ZERO_WIDTH_SPACE = "\u200B";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** The origins allowed to call the endpoint, from ALLOWED_ORIGINS and ALLOW_LOCALHOST. */
export function allowedOrigins(env = {}) {
  const origins = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (String(env.ALLOW_LOCALHOST || "").toLowerCase() === "true") {
    origins.push(LOCALHOST_ORIGIN);
  }
  return origins;
}

export function isOriginAllowed(origin, env) {
  return typeof origin === "string" && origin !== "" && allowedOrigins(env).includes(origin);
}

export function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

/** Removes control characters (keeping tabs and, if allowed, line breaks) and normalizes line endings. */
export function cleanText(text, { multiline = false } = {}) {
  let value = String(text).replace(/\r\n?/g, "\n");
  value = multiline
    ? value.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    : value.replace(/[\u0000-\u001F\u007F]+/g, " ");
  return value.trim();
}

/**
 * Checks a submission from the form. Returns `{ ok: true, value }` with cleaned values,
 * or `{ ok: false, error: "invalid_field", field }`. Lengths are UTF-16 units, like
 * the form's maxlength.
 */
export function validateSubmission(body) {
  const fail = (field) => ({ ok: false, error: "invalid_field", field });
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "bad_request" };
  }

  if (typeof body.kind !== "string" || !Object.hasOwn(KINDS, body.kind)) return fail("kind");

  if (typeof body.title !== "string") return fail("title");
  const title = cleanText(body.title);
  if (title.length < 3 || title.length > 120) return fail("title");

  if (typeof body.description !== "string") return fail("description");
  const description = cleanText(body.description, { multiline: true });
  if (description.length < 10 || description.length > 5000) return fail("description");

  if (typeof body.platform !== "string" || !Object.hasOwn(PLATFORMS, body.platform)) return fail("platform");

  const optionalShort = (name) => {
    const raw = body[name];
    if (raw === undefined || raw === null) return { ok: true, value: "" };
    if (typeof raw !== "string") return { ok: false };
    const value = cleanText(raw);
    if (value.length > 40) return { ok: false };
    return { ok: true, value };
  };

  const osVersion = optionalShort("osVersion");
  if (!osVersion.ok) return fail("osVersion");
  const appVersion = optionalShort("appVersion");
  if (!appVersion.ok) return fail("appVersion");

  let email = "";
  if (body.email !== undefined && body.email !== null) {
    if (typeof body.email !== "string") return fail("email");
    email = body.email.trim();
    if (email.length > 254 || (email !== "" && !EMAIL_PATTERN.test(email))) return fail("email");
  }

  let lang = "en";
  if (body.lang !== undefined && body.lang !== null) {
    if (typeof body.lang !== "string" || !Object.hasOwn(LANGUAGES, body.lang)) return fail("lang");
    lang = body.lang;
  }

  let app = "kladd";
  if (body.app !== undefined && body.app !== null) {
    if (typeof body.app !== "string" || !Object.hasOwn(APPS, body.app)) return fail("app");
    app = body.app;
  }

  if (typeof body.turnstileToken !== "string" || body.turnstileToken === "" || body.turnstileToken.length > 2048) {
    return fail("turnstileToken");
  }

  return {
    ok: true,
    value: {
      kind: body.kind,
      title,
      description,
      platform: body.platform,
      osVersion: osVersion.value,
      appVersion: appVersion.value,
      email,
      lang,
      app,
      turnstileToken: body.turnstileToken,
    },
  };
}

/** True when the hidden `website` field was filled in, which only bots do. */
export function isHoneypotFilled(body) {
  return Boolean(body && typeof body.website === "string" && body.website.trim() !== "");
}

/**
 * Makes user text safe to post: `@name` can't mention anyone (a zero-width space goes
 * after every @), and HTML comments can't hide text from the rendered issue.
 */
export function neutralize(text) {
  return String(text)
    .replace(/@/g, "@" + ZERO_WIDTH_SPACE)
    .replace(/<!--/g, "&lt;!--");
}

/** A value for a markdown table cell: neutralized, one line, pipes and backticks escaped. */
export function tableCell(text) {
  const value = neutralize(cleanText(text || "")).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/`/g, "\\`");
  return value === "" ? "–" : value;
}

/** The issue title: the reporter's title, neutralized and on one line. */
export function formatIssueTitle(submission) {
  return neutralize(cleanText(submission.title));
}

/** The issue body: a table of the details, then the description. Never contains the email or IP. */
export function formatIssueBody(submission) {
  const kind = KINDS[submission.kind] || KINDS.bug;
  const app = APPS[submission.app] || APPS.kladd;
  const lines = [
    "| App | Type | Platform | OS version | App version | Language |",
    "| --- | --- | --- | --- | --- | --- |",
    `| ${tableCell(app.name)} | ${tableCell(kind.title)} | ${tableCell(PLATFORMS[submission.platform] || submission.platform)} | ${tableCell(submission.osVersion)} | ${tableCell(submission.appVersion)} | ${tableCell(LANGUAGES[submission.lang] || submission.lang)} |`,
    "",
    "### Description",
    "",
    neutralize(submission.description),
    "",
    "---",
    "",
    "_Sent with the support form on the Kladd website._",
  ];
  if (submission.email) {
    lines.push("", "Reporter left a contact address (stored privately).");
  }
  return lines.join("\n") + "\n";
}

export function issueLabels(kind, app = "kladd") {
  const labels = ["from-website", (KINDS[kind] || KINDS.bug).label];
  const appLabel = (APPS[app] || APPS.kladd).label;
  if (appLabel) labels.push(appLabel);
  return labels;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function rateLimitKey(ipHash) {
  return `rate-${ipHash}`;
}

export function contactKey(issueNumber) {
  return `issue-${issueNumber}`;
}

/**
 * Reads the request body as text, giving up past `limit` bytes.
 * Returns the text, or null when the body is too large.
 */
export async function readBodyLimited(request, limit = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

function json(data, status, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function failure(error, status, cors, extra = {}) {
  return json({ ok: false, error, ...extra }, status, cors);
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

export async function verifyTurnstile(token, ip, secret, fetchImpl = fetch) {
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  try {
    const response = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form,
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result && result.success === true;
  } catch (error) {
    console.error("Turnstile verification failed", String(error));
    return false;
  }
}

/**
 * Counts a submission for this IP. Returns false when the IP has used up its
 * submissions in the current window. Only a hash of the IP is stored, and the
 * counter expires with the window (KV is eventually consistent, so this is a
 * soft limit, which is enough here).
 */
export async function takeRateLimit(kv, ip, now = Date.now()) {
  const key = rateLimitKey(await sha256Hex(ip || "unknown"));
  let entry = null;
  try {
    entry = await kv.get(key, { type: "json" });
  } catch {
    entry = null;
  }
  const windowMs = RATE_LIMIT_WINDOW_SECONDS * 1000;
  if (!entry || typeof entry.count !== "number" || typeof entry.resetAt !== "number" || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
  }
  if (entry.count >= RATE_LIMIT_MAX) return false;
  entry.count += 1;
  // KV needs at least 60 seconds; keep the window fixed rather than restarting it.
  const ttl = Math.max(60, Math.ceil((entry.resetAt - now) / 1000));
  await kv.put(key, JSON.stringify(entry), { expirationTtl: ttl });
  return true;
}

export async function createIssue(env, submission, fetchImpl = fetch) {
  const response = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPO}/issues`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "kladd-support-worker",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      title: formatIssueTitle(submission),
      body: formatIssueBody(submission),
      labels: issueLabels(submission.kind, submission.app),
    }),
  });
  if (!response.ok) {
    // Log the status and GitHub's message only; never the report or the token.
    let message = "";
    try {
      message = (await response.json()).message || "";
    } catch {
      message = "";
    }
    console.error("GitHub issue creation failed", response.status, message);
    return null;
  }
  const issue = await response.json();
  return typeof issue.number === "number" ? issue.number : null;
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

async function handleIssue(request, env, cors) {
  if (!env.GITHUB_TOKEN || !env.TURNSTILE_SECRET || !env.GITHUB_REPO || !env.CONTACTS) {
    console.error("Worker is missing a secret, a variable or the CONTACTS binding");
    return failure("server_misconfigured", 500, cors);
  }

  const text = await readBodyLimited(request);
  if (text === null) return failure("too_large", 413, cors);

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return failure("bad_request", 400, cors);
  }

  // Bots that fill the hidden field get a convincing answer and nothing happens.
  if (isHoneypotFilled(body)) return json({ ok: true, number: 0 }, 200, cors);

  const validation = validateSubmission(body);
  if (!validation.ok) {
    return failure(validation.error, 400, cors, validation.field ? { field: validation.field } : {});
  }
  const submission = validation.value;

  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!(await verifyTurnstile(submission.turnstileToken, ip, env.TURNSTILE_SECRET))) {
    return failure("turnstile_failed", 403, cors);
  }

  if (!(await takeRateLimit(env.CONTACTS, ip))) {
    return failure("rate_limited", 429, { ...cors, "Retry-After": String(RATE_LIMIT_WINDOW_SECONDS) });
  }

  const number = await createIssue(env, submission);
  if (number === null) return failure("github_failed", 502, cors);

  if (submission.email) {
    try {
      await env.CONTACTS.put(
        contactKey(number),
        JSON.stringify({ email: submission.email, lang: submission.lang, createdAt: new Date().toISOString() }),
        { expirationTtl: CONTACT_TTL_SECONDS },
      );
    } catch (error) {
      // The issue exists; don't make the reporter send it twice.
      console.error("Could not store the contact address for issue", number, String(error));
    }
  }

  return json({ ok: true, number }, 200, cors);
}

export async function handleRequest(request, env = {}) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const allowed = isOriginAllowed(origin, env);
  const cors = allowed ? corsHeaders(origin) : {};

  if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
    return new Response(request.method === "HEAD" ? null : "Kladd support endpoint\n", {
      headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" },
    });
  }

  if (url.pathname === "/issue") {
    if (request.method === "OPTIONS") {
      if (!allowed) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== "POST") {
      return failure("method_not_allowed", 405, { ...cors, Allow: "POST, OPTIONS" });
    }
    if (!allowed) return failure("forbidden_origin", 403);
    try {
      return await handleIssue(request, env, cors);
    } catch (error) {
      console.error("Unexpected error", String(error));
      return failure("server_error", 500, cors);
    }
  }

  return failure("not_found", 404, cors);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
