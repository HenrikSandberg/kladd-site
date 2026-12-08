// Tests for the support Worker. Run from the repository root: node --test worker/test
// (the file is named index.js so that this directory path resolves to it).
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import worker, {
  allowedOrigins,
  isOriginAllowed,
  cleanText,
  validateSubmission,
  isHoneypotFilled,
  neutralize,
  tableCell,
  formatIssueTitle,
  formatIssueBody,
  issueLabels,
  sha256Hex,
  takeRateLimit,
  readBodyLimited,
  RATE_LIMIT_MAX,
  CONTACT_TTL_SECONDS,
} from "../src/index.js";

const validBody = () => ({
  kind: "bug",
  title: "Images disappear",
  description: "1. Rename a document\n2. Open it again\nExpected: images. Actual: none.",
  platform: "mac",
  osVersion: "macOS 27.1",
  appVersion: "1.0 (12)",
  email: "reader@example.com",
  lang: "en",
  website: "",
  turnstileToken: "token-123",
});

class MemoryKV {
  constructor() {
    this.store = new Map();
    this.puts = [];
  }
  async get(key, options) {
    const value = this.store.get(key);
    if (value === undefined) return null;
    return options && options.type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value, options) {
    this.store.set(key, value);
    this.puts.push({ key, value, options });
  }
}

describe("origins", () => {
  test("parses ALLOWED_ORIGINS and trims trailing slashes", () => {
    assert.deepEqual(allowedOrigins({ ALLOWED_ORIGINS: "https://a.example, https://b.example/" }), [
      "https://a.example",
      "https://b.example",
    ]);
  });

  test("adds localhost only when ALLOW_LOCALHOST is true", () => {
    const env = { ALLOWED_ORIGINS: "https://henriksandberg.github.io" };
    assert.equal(isOriginAllowed("http://localhost:8000", env), false);
    assert.equal(isOriginAllowed("http://localhost:8000", { ...env, ALLOW_LOCALHOST: "true" }), true);
    assert.equal(isOriginAllowed("https://henriksandberg.github.io", env), true);
    assert.equal(isOriginAllowed("https://evil.example", env), false);
    assert.equal(isOriginAllowed(null, env), false);
  });
});

describe("validateSubmission", () => {
  test("accepts a complete report and cleans it", () => {
    const result = validateSubmission({ ...validBody(), title: "  Images\tdisappear \n" });
    assert.equal(result.ok, true);
    assert.equal(result.value.title, "Images disappear");
    assert.equal(result.value.email, "reader@example.com");
  });

  test("optional fields may be missing", () => {
    const body = validBody();
    delete body.osVersion;
    delete body.appVersion;
    delete body.email;
    delete body.lang;
    const result = validateSubmission(body);
    assert.equal(result.ok, true);
    assert.equal(result.value.osVersion, "");
    assert.equal(result.value.email, "");
    assert.equal(result.value.lang, "en");
  });

  const invalid = [
    ["kind", { kind: "praise" }],
    ["kind", { kind: 1 }],
    ["title", { title: "ab" }],
    ["title", { title: "x".repeat(121) }],
    ["title", { title: 42 }],
    ["description", { description: "too short" }],
    ["description", { description: "x".repeat(5001) }],
    ["platform", { platform: "windows" }],
    ["osVersion", { osVersion: "x".repeat(41) }],
    ["appVersion", { appVersion: 12 }],
    ["email", { email: "not-an-email" }],
    ["email", { email: `${"a".repeat(250)}@x.no` }],
    ["lang", { lang: "de" }],
    ["turnstileToken", { turnstileToken: "" }],
  ];
  for (const [field, patch] of invalid) {
    test(`rejects invalid ${field}: ${JSON.stringify(patch).slice(0, 40)}`, () => {
      const result = validateSubmission({ ...validBody(), ...patch });
      assert.deepEqual(result, { ok: false, error: "invalid_field", field });
    });
  }

  test("accepts the boundary lengths", () => {
    assert.equal(validateSubmission({ ...validBody(), title: "abc" }).ok, true);
    assert.equal(validateSubmission({ ...validBody(), title: "x".repeat(120) }).ok, true);
    assert.equal(validateSubmission({ ...validBody(), description: "x".repeat(10) }).ok, true);
    assert.equal(validateSubmission({ ...validBody(), description: "x".repeat(5000) }).ok, true);
  });

  test("rejects non-objects", () => {
    assert.equal(validateSubmission(null).error, "bad_request");
    assert.equal(validateSubmission([1]).error, "bad_request");
    assert.equal(validateSubmission("text").error, "bad_request");
  });
});

describe("text handling", () => {
  test("cleanText keeps line breaks only in multiline text", () => {
    assert.equal(cleanText("a\r\nb\u0000c"), "a b c");
    assert.equal(cleanText("a\r\nb\u0007\tc", { multiline: true }), "a\nb\tc");
  });

  test("neutralize stops mentions and hidden comments", () => {
    assert.equal(neutralize("ping @henrik"), "ping @​henrik");
    assert.equal(neutralize("<!-- hidden -->"), "&lt;!-- hidden -->");
  });

  test("tableCell escapes pipes and fills empty cells", () => {
    assert.equal(tableCell("a | b"), "a \\| b");
    assert.equal(tableCell(""), "–");
    assert.equal(tableCell("line\nbreak"), "line break");
  });

  test("honeypot", () => {
    assert.equal(isHoneypotFilled({ website: "" }), false);
    assert.equal(isHoneypotFilled({}), false);
    assert.equal(isHoneypotFilled({ website: "http://spam.example" }), true);
  });
});

describe("issue formatting", () => {
  test("body has the details table and the description, never the email", () => {
    const submission = validateSubmission({ ...validBody(), description: "Hello @someone, it breaks." }).value;
    const body = formatIssueBody(submission);
    assert.match(body, /\| Kladd \| Bug report \| Mac \| macOS 27\.1 \| 1\.0 \(12\) \| English \|/);
    assert.match(body, /Hello @​someone, it breaks\./);
    assert.match(body, /Reporter left a contact address \(stored privately\)\./);
    assert.equal(body.includes("reader@example.com"), false);
  });

  test("no contact line without an email", () => {
    const submission = validateSubmission({ ...validBody(), email: "" }).value;
    assert.equal(formatIssueBody(submission).includes("contact address"), false);
  });

  test("title is neutralized", () => {
    assert.equal(formatIssueTitle({ title: "Hi @all" }), "Hi @​all");
  });

  test("labels by kind", () => {
    assert.deepEqual(issueLabels("bug"), ["from-website", "bug"]);
    assert.deepEqual(issueLabels("feature"), ["from-website", "enhancement"]);
    assert.deepEqual(issueLabels("question"), ["from-website", "question"]);
  });

  test("Kluss reports get the kluss label and the app in the table", () => {
    assert.deepEqual(issueLabels("bug", "kluss"), ["from-website", "bug", "kluss"]);
    const submission = validateSubmission({ ...validBody(), app: "kluss", platform: "ipad" }).value;
    assert.equal(submission.app, "kluss");
    assert.match(formatIssueBody(submission), /\| Kluss \| Bug report \| iPad \|/);
  });

  test("app defaults to Kladd and rejects unknown values", () => {
    assert.equal(validateSubmission(validBody()).value.app, "kladd");
    assert.deepEqual(validateSubmission({ ...validBody(), app: "other" }), { ok: false, error: "invalid_field", field: "app" });
  });
});

describe("rate limit", () => {
  test("allows five per window and stores only a hash of the IP", async () => {
    const kv = new MemoryKV();
    const now = 1_000_000;
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      assert.equal(await takeRateLimit(kv, "203.0.113.7", now + i * 1000), true);
    }
    assert.equal(await takeRateLimit(kv, "203.0.113.7", now + 10_000), false);
    const keys = [...kv.store.keys()];
    assert.deepEqual(keys, [`rate-${await sha256Hex("203.0.113.7")}`]);
    assert.equal(keys[0].includes("203.0.113.7"), false);
    assert.ok(kv.puts.every((put) => put.options.expirationTtl >= 60 && put.options.expirationTtl <= 3600));
  });

  test("a new window starts after an hour", async () => {
    const kv = new MemoryKV();
    for (let i = 0; i < RATE_LIMIT_MAX; i++) await takeRateLimit(kv, "198.51.100.1", 0);
    assert.equal(await takeRateLimit(kv, "198.51.100.1", 3_600_001), true);
  });
});

describe("readBodyLimited", () => {
  test("returns null past the limit", async () => {
    const request = new Request("https://w.example/issue", { method: "POST", body: "x".repeat(30) });
    assert.equal(await readBodyLimited(request, 20), null);
  });

  test("returns the text within the limit", async () => {
    const request = new Request("https://w.example/issue", { method: "POST", body: "héllo" });
    assert.equal(await readBodyLimited(request, 20), "héllo");
  });
});

describe("fetch handler", () => {
  const origin = "https://henriksandberg.github.io";
  let env;
  let calls;
  let githubStatus;
  let turnstileSuccess;
  const realFetch = globalThis.fetch;
  const realConsoleError = console.error;

  beforeEach(() => {
    env = {
      GITHUB_TOKEN: "ghp_test",
      TURNSTILE_SECRET: "secret",
      GITHUB_REPO: "HenrikSandberg/Kladd",
      ALLOWED_ORIGINS: origin,
      CONTACTS: new MemoryKV(),
    };
    calls = [];
    githubStatus = 201;
    turnstileSuccess = true;
    console.error = () => {};
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("turnstile")) {
        return Response.json({ success: turnstileSuccess });
      }
      if (String(url).startsWith("https://api.github.com/")) {
        return githubStatus === 201
          ? Response.json({ number: 42 }, { status: 201 })
          : Response.json({ message: "Bad credentials" }, { status: githubStatus });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    console.error = realConsoleError;
  });

  const post = (body, headers = {}) =>
    new Request("https://kladd-support.example/issue", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, "CF-Connecting-IP": "203.0.113.9", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  test("GET / answers with plain text", async () => {
    const response = await worker.fetch(new Request("https://kladd-support.example/"), env);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "Kladd support endpoint\n");
  });

  test("preflight from an allowed origin gets CORS headers", async () => {
    const response = await worker.fetch(
      new Request("https://kladd-support.example/issue", { method: "OPTIONS", headers: { Origin: origin } }),
      env,
    );
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  });

  test("preflight and POST from other origins are refused", async () => {
    const preflight = await worker.fetch(
      new Request("https://kladd-support.example/issue", { method: "OPTIONS", headers: { Origin: "https://evil.example" } }),
      env,
    );
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), null);
    const response = await worker.fetch(post(validBody(), { Origin: "https://evil.example" }), env);
    assert.equal(response.status, 403);
    assert.equal(calls.length, 0);
  });

  test("localhost is allowed only with ALLOW_LOCALHOST", async () => {
    const local = { Origin: "http://localhost:8000" };
    assert.equal((await worker.fetch(post(validBody(), local), env)).status, 403);
    const response = await worker.fetch(post(validBody(), local), { ...env, ALLOW_LOCALHOST: "true" });
    assert.equal(response.status, 200);
  });

  test("creates the issue and stores the email privately", async () => {
    const response = await worker.fetch(post(validBody()), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, number: 42 });
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);

    const turnstile = calls.find((call) => call.url.includes("turnstile"));
    assert.equal(turnstile.init.body.get("remoteip"), "203.0.113.9");
    assert.equal(turnstile.init.body.get("response"), "token-123");

    const github = calls.find((call) => call.url.startsWith("https://api.github.com/"));
    assert.equal(github.url, "https://api.github.com/repos/HenrikSandberg/Kladd/issues");
    assert.equal(github.init.headers.Authorization, "Bearer ghp_test");
    assert.equal(github.init.headers["X-GitHub-Api-Version"], "2022-11-28");
    const sent = JSON.parse(github.init.body);
    assert.deepEqual(sent.labels, ["from-website", "bug"]);
    assert.equal(JSON.stringify(sent).includes("reader@example.com"), false);
    assert.equal(JSON.stringify(sent).includes("203.0.113.9"), false);

    const contact = env.CONTACTS.puts.find((put) => put.key === "issue-42");
    assert.equal(JSON.parse(contact.value).email, "reader@example.com");
    assert.equal(contact.options.expirationTtl, CONTACT_TTL_SECONDS);
  });

  test("no email means nothing stored under issue-<number>", async () => {
    await worker.fetch(post({ ...validBody(), email: "" }), env);
    assert.equal(env.CONTACTS.store.has("issue-42"), false);
  });

  test("honeypot gets a fake success and nothing happens", async () => {
    const response = await worker.fetch(post({ ...validBody(), website: "http://spam.example" }), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
    assert.equal(calls.length, 0);
    assert.equal(env.CONTACTS.puts.length, 0);
  });

  test("invalid input is a 400 with the field", async () => {
    const response = await worker.fetch(post({ ...validBody(), title: "x" }), env);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, error: "invalid_field", field: "title" });
  });

  test("malformed JSON is a 400", async () => {
    const response = await worker.fetch(post("{nope"), env);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "bad_request");
  });

  test("bodies over 20 KB are refused", async () => {
    const response = await worker.fetch(post({ ...validBody(), description: "x".repeat(21 * 1024) }), env);
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error, "too_large");
  });

  test("failed Turnstile is a 403", async () => {
    turnstileSuccess = false;
    const response = await worker.fetch(post(validBody()), env);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, "turnstile_failed");
    assert.equal(calls.some((call) => call.url.startsWith("https://api.github.com/")), false);
  });

  test("the sixth report in an hour is a 429", async () => {
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      assert.equal((await worker.fetch(post(validBody()), env)).status, 200);
    }
    const response = await worker.fetch(post(validBody()), env);
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error, "rate_limited");
  });

  test("a GitHub failure is a 502", async () => {
    githubStatus = 401;
    const response = await worker.fetch(post(validBody()), env);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error, "github_failed");
  });

  test("missing secrets are a 500", async () => {
    delete env.GITHUB_TOKEN;
    const response = await worker.fetch(post(validBody()), env);
    assert.equal(response.status, 500);
    assert.equal((await response.json()).error, "server_misconfigured");
  });

  test("unknown paths are a 404", async () => {
    const response = await worker.fetch(new Request("https://kladd-support.example/nope"), env);
    assert.equal(response.status, 404);
  });
});
