# ADG marketing site

This directory is a dependency-free static site intended for Cloudflare Pages.

## Cloudflare Pages

- **Project:** `adg-marketing`
- **Git repository:** `RbBtSn0w/adg`
- **Framework preset:** None
- **Root directory:** `website`
- **Build command:** Empty (no build step)
- **Output directory:** Empty (serve the root directory above)
- **Local Wrangler output directory:** `./website`, relative to the repository root
- **Integration branch:** `main`
- **Cloudflare production branch:** `main`
- **Production URL:** `https://adg.rbbtsn0w.me/`
- **Automatic production deployments:** Enabled
- **Preview branches:** All
- **Build watch paths:** `website/**`

These values were read back from the existing Git-connected Pages project on
2026-11-21. The custom domain is already attached. The Git integration's root
directory and empty output setting serve `website`; do not also enter `website`
as an output path beneath that root.

The production branch was still `beta`, serving a 2026-09-03 deployment. With
the owner's deployment authorization, it was changed to `main` without changing
the domain, build settings, preview behavior, or watch paths. A deployment was
then triggered through the existing Git integration:

- **Source:** PR #195 merge, `3d62f696b9268045832bdce2e4cc239a8a5c55ba`
- **Production deployment:** `6da4f993-6d3f-4636-89d5-a888b0744ad7`
- **Deployment URL:** <https://6da4f993.adg-marketing.pages.dev>
- **Completed:** 2026-11-21 02:07:26 UTC (10:07:26 Asia/Shanghai)
- **Result:** All deployment stages succeeded; the project points its canonical
  production deployment at this version.

The previous production deployment, `7b1427c7-3c4b-4256-b55d-b95cd70dbe74`
(`1f1003e96d548eabd28067e11d90f0906f0c2c68`), is the recorded rollback target.
Use the Pages deployment rollback control if a rollback is needed; changing the
production branch is a separate configuration decision.

See the [operations ledger](../docs/marketing/README.md#live-readiness) and
[verification receipt](../docs/marketing/live-readiness.json) for public-file
hashes, browser checks, social-preview readback, and the deferred analytics finding.

## Local preview and assets

Serve the repository root to check both the website and its documentation links:

```bash
python3 -m http.server 8765 --bind 127.0.0.1
# Open http://127.0.0.1:8765/website/
```

The static source has no analytics script and retains `script-src 'none'` in
[`_headers`](_headers). Its video uses native playback controls, a poster, and
no autoplay. All media are same-origin. The [campaign brief](../docs/marketing/README.md)
owns the capture evidence, asset production instructions, publishing checklist,
and two-week content schedule. Assets under `assets/` are shared with the root
README; do not make separate copies for each channel.

## Zero-JS server-side analytics

Because Cloudflare Pages is configured with root directory `website`,
[`functions/_middleware.js`](functions/_middleware.js) is automatically
discovered as a Cloudflare Pages Function middleware. It records anonymous,
aggregate funnel counts at the edge without injecting any client-side script or
relaxing `Content-Security-Policy: ... script-src 'none'`.

### Architecture and privacy guarantees

- **Zero client-side JavaScript:** Static HTML and `_headers` remain untouched;
  no beacon script is loaded in the browser.
- **Zero cookies or user identifiers:** `Cookie`, `Set-Cookie`, `Authorization`,
  `User-Agent`, `CF-Connecting-IP`, and `X-Forwarded-For` are never read or
  stored.
- **Strict path and referer sanitization:** Only successful (`2xx`/`3xx`) `GET`
  requests to three funnel routes are classified:
  - `/` and `/index.html` → `page_view` (normalized to `/`; query strings and
    fragments dropped)
  - `/assets/workflow.mp4` → `demo_video` (initial request or `Range: bytes=0-*`
    only; mid-stream continuation byte ranges are ignored to avoid double-counting)
  - `/assets/workflow.gif` → `demo_gif`
  - All other static assets (`styles.css`, `workflow-poster.png`, `favicon.svg`,
    `robots.txt`, `sitemap.xml`) are ignored.
- **Data point schema (`env.ADG_ANALYTICS.writeDataPoint`):**
  - `indexes[0]`: event name (`page_view` | `demo_video` | `demo_gif`)
  - `blobs[0]`: event name
  - `blobs[1]`: normalized route path (`/` | `/assets/workflow.mp4` | `/assets/workflow.gif`)
  - `blobs[2]`: sanitized lowercase `Referer` hostname only (`direct`, `self`, or
    hostname; credentials, port, path, query, fragment, and IP literals stripped)
  - `blobs[3]`: coarse 2-letter ISO country code from `request.cf.country`, or `unknown`
  - `doubles[0]`: `1` (event count)
  - `doubles[1]`: HTTP response status code
- **Graceful no-op fallback:** When `env.ADG_ANALYTICS` is unbound (for example
  during local preview or before the binding is added in Cloudflare Dashboard),
  or if `writeDataPoint` throws, the middleware passes the static asset response
  through unchanged.
- **Optional OpenTelemetry outcome export:** When `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`
  (or `OTEL_EXPORTER_OTLP_ENDPOINT`) is configured in the Pages environment and
  opt-out variables (`DO_NOT_TRACK=1`, `DISABLE_TELEMETRY=1`,
  `OTEL_SDK_DISABLED=true`) are unset, the middleware emits a fail-open
  OTLP/HTTP JSON span (`adg.marketing.analytics`) via `context.waitUntil` with
  low-cardinality outcome attributes only (`adg.analytics.outcome`,
  `adg.analytics.event`, `adg.analytics.route`, `http.response.status_code`, and
  `error.type: "analytics_write_failed"` on write failure). Failures also emit a
  sanitized structured `console.error` entry with no raw error message or
  request PII.

### Cloudflare Dashboard manual checklist

These two settings cannot be applied from Git alone and require manual
configuration in the Cloudflare Dashboard:

1. **Disable Cloudflare Web Analytics automatic RUM beacon injection** (removes
   the browser console CSP violation caused by Cloudflare injecting its RUM
   script against `script-src 'none'`):
   - **Per-project (Pages):** Open **Workers & Pages → `adg-marketing` →
     Settings → Metrics / Web Analytics** and disable **Web Analytics**
     (automatic JS injection) if enabled on the Pages project.
   - **Per-zone (if injected at the domain level):** Open **Analytics & Logs →
     Web Analytics → Manage site** for `adg.rbbtsn0w.me` (or the parent zone),
     then disable **Automatic setup** / remove the site from auto-injection (or
     add an exclusion rule for `adg.rbbtsn0w.me`).
   - Verify in a clean browser session on `https://adg.rbbtsn0w.me/` that the
     console reports zero CSP errors and `Content-Security-Policy` still
     contains `script-src 'none'`.

2. **Optional — Bind Cloudflare Analytics Engine (`ADG_ANALYTICS`)** to start
   recording anonymous server-side funnel counts:
   - Open **Workers & Pages → `adg-marketing` → Settings → Bindings** (or
     **Functions → Analytics Engine**).
   - Add a **Workers Analytics Engine** binding for **Production** (and
     optionally **Preview**):
     - **Variable name:** `ADG_ANALYTICS`
     - **Dataset name:** `adg_marketing_funnel` (or another dataset name of your
       choice)
   - Trigger a new deployment (or wait for the next push to `main`) so Pages
     activates the binding for `website/functions/_middleware.js`.
   - Query aggregate funnel totals via the Cloudflare Analytics Engine SQL API:

     ```sql
     SELECT
       blob1 AS event,
       blob2 AS path,
       blob3 AS referer_host,
       SUM(_sample_interval * double1) AS total
     FROM adg_marketing_funnel
     WHERE timestamp >= NOW() - INTERVAL '14' DAY
     GROUP BY event, path, referer_host
     ORDER BY total DESC
     ```
