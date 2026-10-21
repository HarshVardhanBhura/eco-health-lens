# EcoHealth Lens — Chrome Extension MVP

Amazon India product pages get an **eco score** (non-food) or **health score** with macros and red/green ingredient flags (food). A badge on the page and a Chrome side panel show results enriched by a local backend and [Open Food Facts](https://world.openfoodfacts.org/).

## File tree

```
extension/                         # Load this folder in Chrome (MV3)
├── manifest.json
├── background/service-worker.js
├── content/
│   ├── content-script.js
│   ├── extractors/amazon-in.js
│   ├── selectors/amazon-in.json
│   └── ui/badge.js, badge.css
├── sidepanel/panel.html, panel.css, panel.js
├── shared/config.js, types.js
└── icons/

backend/
├── server.js                      # Node HTTP server (no npm required)
├── routes/analyze.js
├── services/cache.js, merge.js, openFoodFacts.js
├── scoring/health.js, eco.js, ingredients.js, detectProductType.js
├── data/additives.json, cache.json (created at runtime)
└── scripts/health-check.js, generate-icons.js
```

## Quick start

### 1. Backend (Node 18+)

Uses only Node built-ins — no `npm install` required.

```powershell
cd backend
node server.js
```

API: **http://localhost:3000**

Health check:

```powershell
node scripts/health-check.js
```

Optional: `npm install` only if you switch to the Fastify variant in `package.json`.

#### Fresh produce nutrition (optional `USDA_FDC_API_KEY`)

Fresh fruits and vegetables have no barcode, pack label, or ingredient list, so they are
scored as whole foods using nutrition from a bundled USDA-derived table
(`backend/data/produce-nutrition.json`, public-domain CC0 data). For produce **not** in
that table, the backend can fall back to the live
[USDA FoodData Central API](https://fdc.nal.usda.gov/api-guide/):

1. Get a free key at [api.data.gov/signup](https://api.data.gov/signup).
2. Set it before starting the server (or in your Render environment):

```powershell
$env:USDA_FDC_API_KEY = "your-key-here"
node server.js
```

If the key is absent, the bundled table is still used; only uncommon items fall through to
"limited data". Produce results carry a separate portion / daily-limit note (driven by
natural sugar) rather than penalising the score.

#### Request limits and API access (optional env vars)

| Variable | Default | Purpose |
|----------|---------|---------|
| `ALLOWED_EXTENSION_IDS` | any extension | Comma-separated extension IDs given CORS access. Web pages are always refused. Set it on Render to the Web Store ID (shown on `chrome://extensions` and in the store URL), plus your unpacked dev ID if you point dev builds at Render. |
| `OCR_CONCURRENCY` | `1` | Pack-image analyses (barcode decode + OCR) run at once; each holds a Tesseract worker (~100–200 MB). |
| `OCR_MAX_QUEUE` | `2` | Image requests allowed to wait for a slot; beyond that the API returns `503` with `Retry-After`. |
| `OCR_MAX_WAIT_MS` | `10000` | Longest wait for a slot before `503`. Time spent waiting comes out of that request's OCR budget (min 8 s). |
| `OCR_TIME_SCALE` | from the container's CPU quota, else `1` | Stretches the per-pass OCR windows (tuned on one full core). On Render's free tier (0.1 CPU) the cgroup quota gives `10`; set it by hand where no quota is visible. |
| `OCR_JOB_BUDGET_MS` | `60000 × OCR_TIME_SCALE`, max 240000 | OCR time a background deep-analysis job (`POST /v1/jobs`) may spend. |
| `OCR_JOB_QUEUE` | `4` | Deep-analysis jobs allowed to wait for an OCR slot (each holds its pack images); beyond that `POST /v1/jobs` returns `503`. |
| `MAX_BODY_BYTES` | `33554432` (32 MB) | Largest accepted request body; larger ones get `413`. |

The backend cache is keyed on the full request content (page data and images; the page URL is
ignored), so a stored result is only reused for an identical request — never served to a
client that sent different data.

Pack-image reads are also memoized in memory, per Tesseract / zxing pass, by a hash of the exact
pixels that pass reads plus the engine settings (`backend/services/ocrMemo.js`). A product image
already read for one user is reused for the next without running Tesseract again, and client
page text never enters that key. The memo (~16 MB, least-recently-used eviction) resets when the
server restarts.

### 2. Extension icons (once)

```powershell
node scripts/generate-icons.js
```

Icons are written to `extension/icons/`.

### 3. Chrome

1. `chrome://extensions` → **Developer mode**
2. **Load unpacked** → select the `extension` folder
3. Open an Amazon India product: `https://www.amazon.in/dp/ASIN`

Wait ~1–2s for the badge; click it to open the **side panel**.

API URL: the extension picks the backend automatically (see below). `manifest.json` `host_permissions` must include both localhost and your Render URL.

### Dev vs production API (no manual config flipping)

| How you run the extension | API used |
|---------------------------|----------|
| **Load unpacked** (local dev) | `http://localhost:3000` |
| **Chrome Web Store** install | `https://ecohealth-6axx.onrender.com` |
| **Store zip** from `npm run package:extension` | Render (forced production) |

While developing with **Load unpacked**, open the side panel footer → **Backend API** dropdown to temporarily hit **Production (Render)** without editing files.

Logic lives in `extension/shared/config.js` (`update_url` detection + optional override).

**Chrome Web Store upload:** from repo root:

```powershell
npm run package:extension
```

Upload `dist/ecohealth-lens-extension.zip` (production API baked in).

**Local dev:** keep using Load unpacked on the `extension/` folder and run `node server.js` in `backend/`.

## Keeping the backend warm (Render free tier)

The production backend runs on Render's free tier (`ecohealth-6axx.onrender.com`), which **spins down after ~15 min idle** and then cold-starts in ~30–60s. That cold start is the biggest cause of "stuck loading" on the first product after a quiet period.

Mitigation — a free external pinger that hits `GET /v1/health` every ~10–14 minutes so the instance rarely sleeps:

**Option A — cron-job.org (free)**
1. Create an account at https://cron-job.org.
2. **Create cronjob** → Title: `EcoHealth keep-warm`.
3. URL: `https://ecohealth-6axx.onrender.com/v1/health`
4. Schedule: every **10 minutes** (Render sleeps at 15 min, so stay under it).
5. Save and enable. The job log should show `200 OK`.

**Option B — UptimeRobot (free)**
1. Create an account at https://uptimerobot.com.
2. **Add New Monitor** → Type: **HTTP(s)**.
3. URL: `https://ecohealth-6axx.onrender.com/v1/health`
4. Monitoring interval: **5 minutes** (UptimeRobot's free minimum).
5. Create the monitor.

`/v1/health` is intentionally lightweight (it does **not** load the OCR stack), so frequent pings are cheap. This keeps the instance warm during waking hours; the very first request after a long idle (e.g. overnight) may still cold-start, which the extension now surfaces as "Waking up server…" and auto-retries.

## CI and Render deploy (Option A)

### GitHub Actions — backend tests

On every **push** or **pull request** to `main` that touches `backend/**`, GitHub runs:

```text
npm ci && npm test   # offline fixture suite in backend/test/
```

- See results: GitHub repo → **Actions** → workflow **Backend CI**
- Green check = tests passed on GitHub (same offline suite as local `npm test`)
- This does **not** deploy anything; it only validates code

### Render — auto-deploy on push to `main`

Render redeploys **independently** of the Actions job (unless you later switch to a deploy-hook workflow). A push to `main` can trigger a Render deploy even if tests fail — so watch both the Actions tab and Render Events.

**Check if auto-deploy is enabled**

1. Open [Render Dashboard](https://dashboard.render.com) → your **eco-health-lens** web service.
2. **Settings** → **Build & Deploy**:
   - **Auto-Deploy**: should be **Yes**
   - **Branch**: should be **`main`**
   - **Root Directory**: `backend` (if your service lives in that folder)
   - **Build Command**: `npm install` (or `npm ci`)
   - **Start Command**: `npm start` or `node server.js`
3. **Settings** → confirm the repo is connected: `HarshVardhanBhura/eco-health-lens`.

**Verify a push actually redeployed**

1. Push a small change to `main` (or merge a PR).
2. Render → **Events** (or **Deploys**): you should see **Deploy started** within ~1–2 minutes, linked to the commit SHA.
3. GitHub → **Actions**: **Backend CI** should run for the same commit (if `backend/**` changed).
4. When the deploy finishes, hit:

   ```powershell
   Invoke-RestMethod https://ecohealth-6axx.onrender.com/v1/health
   ```

**If Events does not show a new deploy after pushing `main`**

- Auto-Deploy is off, or the wrong branch is configured.
- The push only changed paths outside `backend/` (e.g. only `extension/**`) — Render may skip a rebuild when root directory is `backend`.
- Repo disconnected from Render — reconnect under **Settings → Repository**.

**Recommended habit**

```text
edit backend → npm test locally → commit → push main
→ check Actions (tests) + Render Events (deploy)
```

## How scoring runs

**Search and category pages.** Every product card gets a badge, so products can be compared
without opening each one. When a card comes near the screen, the extension fetches its product
page in the background (same origin, up to 4 at a time, stopping the download at the reviews) and
scores the page text — ingredients, category, materials — through `POST /v1/analyze/batch`. No pack
images are read here, so most food scores are estimates (marked ≈). The floating **Compare**
button, or any badge, opens the side panel with every product on the page ranked by score.
Scores are cached for 3 days, and a product already opened on its own page shows that (better)
result instead. If Amazon answers a background load with a robot check, loading pauses for
5 minutes.

**Product pages.** The page-text score shows first (well under a second once the server is awake).
The pack-label read (barcode → Open Food Facts, then OCR) runs as a background job
(`POST /v1/jobs`, polled) with a much larger time budget than one HTTP request allows, so a slow
server finishes reading instead of reporting "insufficient data". The badge upgrades when it
finishes.

## Manual test matrix (Amazon India)

| # | Scenario | Expected badge | Expected panel |
|---|----------|----------------|----------------|
| 1 | Food, full nutrition + ingredients | Health score, apple icon | Macro bars, colored ingredients, sub-scores |
| 2 | Food, ingredients only (no nutrition table) | Score, medium/low confidence | Warning about partial data |
| 3 | Food, OFF barcode hit | Score; sources include `open_food_facts` | Nutri-Score / NOVA when OFF provides |
| 4 | Food, OFF miss | Page-only scoring | `sources`: `page` |
| 5 | Non-food (electronics, etc.) | Eco score, leaf icon | Eco rationale list |
| 6 | Non-food, no eco signals | Eco ~50 | “Not enough data” message |
| 7 | Backend offline | Badge `?` / limited | Error or stale cache |
| 8 | Same ASIN revisit | Instant (extension `chrome.storage` + backend `data/cache.json`) | Same result |

## API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/v1/health` | Liveness |
| POST | `/v1/analyze` | Product payload → `AnalysisResult`, within one request (pack-image OCR is cut to fit the client's timeout) |
| POST | `/v1/analyze/batch` | `{ items: [payload, …] }` (1–24) → `{ results: [{ asin, result \| error }] }` in input order. Page data only — no pack-image OCR — so a listing page's cards score in seconds. |
| POST | `/v1/jobs` | Product payload → `202 { jobId, status }`. Runs the deep analysis (pack-image OCR, full budget) in the background; identical payloads share one job. |
| GET | `/v1/jobs/:id` | `{ jobId, status: queued \| running \| done \| error, result?, error? }`. Finished jobs are kept 15 minutes. |

## Scoring (v1)

- **Health:** macros 35%, processing 20%, additives 25%, Nutri-Score 20%
- **Eco:** Material/ingredient composition only (no marketing claims or eco labels)
- **Ingredients:** `backend/data/additives.json` (red/green flags)

## Known limitations

- Amazon India only (`/dp/`, `/gp/product/`, and search / category listings)
- Listing scores use page text only: Amazon rarely lists nutrition outside pack photos, so most
  food scores on a listing are category or ingredient estimates (≈) until the product page is opened
- Server-side Tesseract misreads many label photos (dark panels, small print); a label read can
  finish and still find no table
- DOM selectors may break when Amazon changes layout
- Incomplete OFF coverage for Indian barcodes
- Rule-based scores only (no LLM)
- `localhost` API in manifest — production needs HTTPS + updated permissions
- Amazon SPA navigation re-runs extraction on URL change

## Disclaimer

Informational only; not medical or environmental certification; not affiliated with Amazon.
