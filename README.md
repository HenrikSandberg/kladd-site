# Kladd — website

The landing, support and privacy pages for [Kladd](https://github.com/HenrikSandberg/Kladd),
the markdown writing app for Mac, iPad and iPhone, served by GitHub Pages. English
at the root, Norwegian (bokmål) in `no/`.

**Live at:** https://henriksandberg.github.io/kladd-site/

The app links here: Help ▸ Kladd Support (`support.html`), Report a Problem or Suggest
a Feature (`support.html#contact`) and Privacy Policy (`privacy.html`), in Norwegian
under `no/` when the app runs in Norwegian (`Kladd/Shared/SupportLinks.swift` in the
app repository). Keep those paths and the `contact` id stable.

Kluss, the handwritten notes app for iPad and iPhone from the same repository, has
its own three pages next to Kladd's: `kluss.html`, `kluss-support.html` and
`kluss-privacy.html` (and the same under `no/`). The app links to the support page,
`kluss-support.html#contact` and the privacy policy (`Kluss/KlussSupportLinks.swift`).
Its support form posts to the same Worker with `app: "kluss"`, and puts "[Kluss]" in
front of the title.

## Layout

```text
index.html          Landing page: hero, screenshots, why Kladd, features
support.html        FAQ and contact form          (App Store "Support URL")
privacy.html        Privacy policy                (App Store "Privacy Policy URL")
kluss.html          Kluss landing page            (Kluss "Marketing URL")
kluss-support.html  Kluss FAQ and contact form    (Kluss "Support URL")
kluss-privacy.html  Kluss privacy policy          (Kluss "Privacy Policy URL")
no/                 The same pages in Norwegian, same file names
404.html            Bilingual "page not found" (GitHub Pages serves it for any missing path)
css/style.css       All styling: light and dark, no framework
js/support.js       The contact form (shared by both languages)
img/icon.png        App icon (512 px, exported from the app's Kladd.icns)
img/kluss-icon.png  Kluss's app icon (512 px, from Kluss/Assets.xcassets/AppIcon.appiconset)
img/app-store-badge*.svg  Official Apple App Store badges (English and Norwegian, light and dark)
img/screenshots/en/ mac-1.jpg, iphone-1.jpg, ipad-1.jpg (from the App Store screenshots)
img/screenshots/no/ The same, with the app in Norwegian
worker/             Cloudflare Worker that turns form reports into GitHub issues
.nojekyll           Serve files as they are, without Jekyll
```

There is no build step. Edit the HTML, commit, push; Pages redeploys in about a
minute. No cookies, analytics, trackers or external fonts. The only third-party
script is Cloudflare Turnstile, on the support pages.

## Editing

**Every page exists twice.** When you change text, change the English page and the
Norwegian page under `no/`. Links are relative (`support.html`, `../css/style.css`),
except the `hreflang`/`canonical` links in each `<head>` and the links in `404.html`,
which are absolute.

**Screenshots:** JPEGs in `img/screenshots/en/` and `img/screenshots/no/`, made from
the App Store screenshots with `sips` (built into macOS, which can't write WebP):

```bash
sips -s format jpeg -s formatOptions 82 -Z 1600 "Mac – 1.png" --out img/screenshots/en/mac-1.jpg
sips -s format jpeg -s formatOptions 82 -Z 1434 "iPhone 6.9 – 1.png" --out img/screenshots/en/iphone-1.jpg
sips -s format jpeg -s formatOptions 82 -Z 1376 "iPad 13 – 2.png" --out img/screenshots/en/ipad-1.jpg
```

**The contact form:** the endpoint is in `data-endpoint` on the `<form>` in both
support pages; the Turnstile site key is in `data-sitekey`. The messages the form
shows (success, errors) are in the `<script type="application/json"
id="support-strings">` block at the end of each support page.

**Privacy policy:** if what the app or the form does changes, update both
`privacy.html` and `no/privacy.html` and the effective date at the top.

**Colours:** the palette is the CSS custom properties at the top of
`css/style.css`, one set for light and one for dark mode. Text colours are chosen for
WCAG AA contrast on the paper background; check any change with a contrast checker.

## Previewing locally

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000 (Norwegian: http://localhost:8000/no/). The Python
server doesn't serve `404.html` for missing pages, and that page's links point at
`/kladd-site/`, so check it on GitHub Pages.

The form only sends from allowed origins. To test it from `localhost:8000`, set
`ALLOW_LOCALHOST` to `"true"` on the Worker (see `worker/README.md`) and add
`localhost` to the Turnstile widget's hostnames. Set it back afterwards.

## Custom domain

To move the site to your own domain, add a `CNAME` file containing just the domain
name, set the DNS records at your registrar, then enable the domain under
*Settings ▸ Pages* in this repo. Relative links keep working. Also update:

- the absolute `https://henriksandberg.github.io/kladd-site/` URLs in the `<head>` of
  every page (`grep -rl 'henriksandberg.github.io/kladd-site' --include='*.html' .`),
- `/kladd-site/` in `404.html` (becomes `/`),
- `ALLOWED_ORIGINS` in `worker/wrangler.toml` and on the deployed Worker,
- the Turnstile widget's hostnames,
- `SupportLinks.swift` in the app.

## Worker

The form posts JSON to a Cloudflare Worker (`worker/src/index.js`, one ES module with
no dependencies) at `https://kladd-support.henriksandberg.workers.dev/issue`. It checks
Turnstile, a honeypot and a rate limit, creates the GitHub issue, and keeps the
reporter's optional email address in Workers KV for 180 days. Setup, secrets,
deploying, looking up an email address and rotating the token are described in
[`worker/README.md`](worker/README.md).

```bash
node --test worker/test    # run the Worker's tests (Node 22 or later)
```
