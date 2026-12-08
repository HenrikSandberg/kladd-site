# kladd-support Worker

The Cloudflare Worker behind the contact form on the support page. It turns a
report into an issue in [HenrikSandberg/Kladd](https://github.com/HenrikSandberg/Kladd)
and keeps the reporter's email address (if they gave one) privately in Workers KV
for 180 days, so you can reply.

**Endpoint:** `https://kladd-support.henriksandberg.workers.dev/issue`

```text
src/index.js      The whole Worker: one ES module, no dependencies, no build step.
                  The helpers are named exports next to `export default` for the tests.
test/index.js     Tests (Node's built-in test runner)
wrangler.toml     Name, compatibility date, variables and the KV binding
package.json      Only marks the folder as ES modules and defines `npm test`
```

## What it does

- `GET /` answers `Kladd support endpoint`.
- `OPTIONS /issue` answers CORS preflights from the origins in `ALLOWED_ORIGINS`
  (comma-separated), plus `http://localhost:8000` when `ALLOW_LOCALHOST` is `"true"`.
  Requests from other origins get 403.
- `POST /issue` with a JSON body:

  ```json
  { "kind": "bug", "title": "…", "description": "…", "platform": "mac",
    "osVersion": "macOS 27.1", "appVersion": "1.0 (12)", "email": "…",
    "lang": "en", "app": "kladd", "website": "", "turnstileToken": "…" }
  ```

  1. Bodies over 20 KB are refused (413 `too_large`), malformed JSON is 400 `bad_request`.
  2. A filled-in `website` field (the honeypot) gets a fake `{ ok: true }` and nothing happens.
  3. Validation: `kind` is `bug`/`feature`/`question`, title 3–120 characters,
     description 10–5000, `platform` is `mac`/`iphone`/`ipad`/`other`, versions ≤ 40,
     email ≤ 254 and roughly email-shaped, `lang` is `en`/`nb`, `app` is `kladd`
     (the default when left out) or `kluss`. Failure is 400
     `invalid_field` with `field`.
  4. Turnstile is verified with `siteverify` (secret, token, `CF-Connecting-IP`).
     Failure is 403 `turnstile_failed`.
  5. Rate limit: 5 reports per IP per hour, counted in KV under
     `rate-<sha256 of the IP>` (the IP itself is never stored). Over the limit is
     429 `rate_limited`.
  6. The issue is created with the labels `from-website` and `bug`, `enhancement` or
     `question`, plus `kluss` for Kluss reports (the Kluss support page also puts
     "[Kluss]" in front of the title, so reports are marked even before this Worker
     version is deployed). The body is a table (app, type, platform, OS version, app
     version, language) and the description. `@` gets a zero-width space after it, so reports
     can't mention people. The email and IP never go into the issue; if an email was
     given, the issue says "Reporter left a contact address (stored privately)."
     A GitHub error is 502 `github_failed`.
  7. The email is stored as `{ email, lang, createdAt }` under `issue-<number>` with a
     180-day expiry.
  8. The answer is `{ "ok": true, "number": 123 }`.

Missing secrets or bindings give 500 `server_misconfigured`. The error codes are
mapped to text in each support page's `support-strings` block.

## Setup

### 1. GitHub token (`GITHUB_TOKEN`)

Create a **fine-grained personal access token** at
GitHub ▸ Settings ▸ Developer settings ▸ Personal access tokens ▸ Fine-grained tokens:

- Resource owner: HenrikSandberg
- Repository access: **Only select repositories** ▸ `HenrikSandberg/Kladd`
- Repository permissions: **Issues: Read and write**. Nothing else (Metadata: Read
  is added automatically and is required).
- Expiration: up to a year; put a reminder in your calendar to rotate it.

Create the label `from-website` in the repository once (Issues ▸ Labels ▸ New label).
`bug`, `enhancement` and `question` exist by default in new repositories; check they
are still there.

### 2. Turnstile (`TURNSTILE_SECRET`)

In the Cloudflare dashboard, Turnstile ▸ the widget with site key
`0x4AAAAAAGDIUZB4vdKABY5D`: make sure its hostnames include `henriksandberg.github.io`
(and `localhost` if you want to test locally), and copy the **secret key**.

### 3. KV namespace

The binding `CONTACTS` points to the namespace `kladd-support-contacts`
(`9a17ad8dfef245b4b90cdfcaaa355324`). The privacy policy says the email addresses are
stored in the EU, so the namespace must have been created with the **EU
jurisdiction** (Storage & databases ▸ Workers KV shows it). A jurisdiction can only be
set when a namespace is created. If it doesn't have one, create a new namespace and
put its id in `wrangler.toml`:

```bash
npx wrangler kv namespace create kladd-support-contacts --jurisdiction=eu
```

### 4. Set the secrets

In the dashboard: **Workers & Pages ▸ kladd-support ▸ Settings ▸ Variables and
Secrets ▸ Add**, type **Secret**, names `GITHUB_TOKEN` and `TURNSTILE_SECRET`. Then
deploy.

Or with Wrangler, from this folder:

```bash
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put TURNSTILE_SECRET
```

Secrets are never written to `wrangler.toml` or the repository.

## Deploying

With Wrangler, from this folder:

```bash
npx wrangler deploy
```

Or upload the single module through the Cloudflare API. The metadata must repeat the
variables and the KV binding, and `keep_bindings` keeps the secrets you set:

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/kladd-support" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -F 'metadata={
        "main_module": "index.js",
        "compatibility_date": "2026-11-01",
        "bindings": [
          { "type": "kv_namespace", "name": "CONTACTS", "namespace_id": "9a17ad8dfef245b4b90cdfcaaa355324" },
          { "type": "plain_text", "name": "GITHUB_REPO", "text": "HenrikSandberg/Kladd" },
          { "type": "plain_text", "name": "ALLOWED_ORIGINS", "text": "https://henriksandberg.github.io" }
        ],
        "keep_bindings": ["secret_text"]
      };type=application/json' \
  -F 'index.js=@src/index.js;type=application/javascript+module'
```

Check it:

```bash
curl https://kladd-support.henriksandberg.workers.dev/     # Kladd support endpoint
```

Workers Logs are deliberately not turned on (`wrangler.toml`): their invocation logs
include request metadata such as IP addresses, which the privacy policy says aren't
stored. To debug, use `npx wrangler tail` while you test; the Worker logs only errors,
without report text.

## Looking up a reporter's email address

Issues from the form say "Reporter left a contact address (stored privately)." when
there is one. The address is in the KV namespace **kladd-support-contacts** under the
key `issue-<number>`:

- Dashboard: Storage & databases ▸ Workers KV ▸ kladd-support-contacts ▸ search for
  `issue-123`.
- Wrangler:

  ```bash
  npx wrangler kv key get --remote --namespace-id=9a17ad8dfef245b4b90cdfcaaa355324 issue-123
  ```

The entry expires by itself after 180 days. If someone asks for their address to be
deleted earlier:

```bash
npx wrangler kv key delete --remote --namespace-id=9a17ad8dfef245b4b90cdfcaaa355324 issue-123
```

## Rotating the GitHub token

1. Create a new fine-grained token with the same settings (see above).
2. Replace the secret: dashboard ▸ Variables and Secrets ▸ `GITHUB_TOKEN` ▸ Edit, or
   `npx wrangler secret put GITHUB_TOKEN`. The new value is live right away.
3. Send a test report from the support page, then delete the test issue.
4. Revoke the old token on GitHub.

Do the same if the token ever leaks. The token can only read and write issues in
one repository, so the damage is limited to that.

## Testing

```bash
node --test worker/test     # from the repository root
cd worker && npm test       # or from this folder
```

The tests cover validation, neutralizing, the issue body, the rate limit, the body
size limit and the whole request flow with fake KV, Turnstile and GitHub.

To try the form locally against a local Worker, create `worker/.dev.vars` (ignored by
git):

```ini
ALLOW_LOCALHOST="true"
GITHUB_TOKEN="…"
TURNSTILE_SECRET="1x0000000000000000000000000000000AA"
```

`1x0000000000000000000000000000000AA` is Cloudflare's published Turnstile test secret
that always passes; pair it with the test site key `1x00000000000000000000AA` in the
page. Run `npx wrangler dev --port 8787`, point the form's `data-endpoint` at
`http://localhost:8787/issue`, and serve the site on port 8000. Don't commit those
changes. With a real token, this creates real issues.
