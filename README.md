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
├── scripts/health-check.js, generate-icons.js
└── Dockerfile                     # image for the Hugging Face Space

deploy/hf-space/README.md          # Hugging Face Space card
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

#### User feedback → GitHub issues (optional `FEEDBACK_GITHUB_TOKEN`)

The side panel's **Send feedback** form posts to `POST /v1/feedback`, and the backend files each
message as an issue labelled `user-feedback` (`backend/services/feedback.js`). Users need no
GitHub account, and the token never leaves the server. Each issue has the topic, the message, the
extension version and the server's label OCR engine. Unless the user unticks it, the product shown
is attached too: its title and link, built from the ASIN, and the scores shown.

1. Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with
   access to this repository only, and the permission **Issues: Read and write**.
2. On the server, set `FEEDBACK_GITHUB_TOKEN` to the token (a secret on Hugging Face) and
   `FEEDBACK_GITHUB_REPO` to `owner/name`.

Without them, the route answers `503` and the form says feedback isn't switched on. Anyone can call
the route, so messages are limited to 2,000 characters, to 5 an hour per sender and 30 an hour /
150 a day in all, with repeats within a day filed once. The text is escaped, so a message cannot
@-mention people, or render as links, images or HTML.

#### Request limits and API access (optional env vars)

| Variable | Default | Purpose |
|----------|---------|---------|
| `ALLOWED_EXTENSION_IDS` | any extension | Comma-separated extension IDs given CORS access. Web pages are always refused. Set it on the production host (Hugging Face Space variables, or Render) to the Web Store ID (shown on `chrome://extensions` and in the store URL), plus your unpacked dev ID if you point dev builds at production. |
| `OCR_ENGINE` | `auto` | `paddle`, `tesseract` or `auto`. `auto` reads label photos with PaddleOCR when it is installed and the host has at least 2 GB of memory, otherwise with Tesseract (Render's free tier, 512 MB, stays on Tesseract). See [Label OCR engines](#label-ocr-engines). |
| `OCR_CONCURRENCY` | `1` | Pack-image analyses (barcode decode + OCR) run at once; each holds a Tesseract worker (~100–200 MB). |
| `OCR_MAX_QUEUE` | `2` | Image requests allowed to wait for a slot; beyond that the API returns `503` with `Retry-After`. |
| `OCR_MAX_WAIT_MS` | `10000` | Longest wait for a slot before `503`. Time spent waiting comes out of that request's OCR budget (min 8 s). |
| `OCR_TIME_SCALE` | from the container's CPU quota, else `1` | Stretches the per-pass OCR windows (tuned on one full core). On Render's free tier (0.1 CPU) the cgroup quota gives `10`; set it by hand where no quota is visible. |
| `OCR_JOB_BUDGET_MS` | `60000 × OCR_TIME_SCALE`, max 240000 | OCR time a background deep-analysis job (`POST /v1/jobs`) may spend. |
| `OCR_JOB_QUEUE` | `4` | Deep-analysis jobs allowed to wait for an OCR slot (each holds its pack images); beyond that `POST /v1/jobs` returns `503`. |
| `MAX_BODY_BYTES` | `33554432` (32 MB) | Largest accepted request body; larger ones get `413`. |
| `OFF_INDEX_FILE` | `data/off-india.json.gz` | Local Open Food Facts index used for barcode and brand + name matching. |
| `FEEDBACK_GITHUB_TOKEN` / `FEEDBACK_GITHUB_REPO` | unset (feedback off) | Token with Issues: Read and write, and the `owner/name` repository that side-panel feedback is filed in. See [User feedback](#user-feedback--github-issues-optional-feedback_github_token). |

The backend cache is keyed on the full request content (page data and images; the page URL is
ignored), so a stored result is only reused for an identical request — never served to a
client that sent different data.

Pack-image reads are also memoized in memory, per PaddleOCR / Tesseract / zxing pass, by a hash of
the exact pixels that pass reads plus the engine settings (`backend/services/ocrMemo.js`). A
product image already read for one user is reused for the next without running OCR again, and
client page text never enters that key. The memo (~16 MB, least-recently-used eviction) resets
when the server restarts.

#### Label OCR engines

Label photos are read with **PaddleOCR** (PP-OCRv4 on ONNX Runtime, via the optional dependency
`@gutenye/ocr-node`; `backend/services/paddleOcr.js`) where the host can run it, and with
**Tesseract** otherwise. It is all local: no API calls and no per-image cost. On 10 label photos
with known values (the live-test fixtures plus Lay's and Troovy back-of-pack tables), the label
pipeline (`extractFromProductImages`, production time limits, one 32-core laptop) read:

| Engine | Values read correctly | Time per photo |
|---|---|---|
| PaddleOCR | 39 of 39, every table confident (one pass) | ~2.9 s |
| Tesseract | 13 of 39; 7 of the 10 photos ran out of their 12 s window | ~9 s |

Given unlimited time (dozens of crop / contrast / page-mode passes, ~37 s a photo), Tesseract
reaches 29 of 45 values on 11 photos.

These counts were measured with label-parser repairs (OCR text fixes in `nutritionParse.js`) that
are not on this branch yet. Without them, a PaddleOCR read of the Mad Angles label misses sugar and
fat, and one of the wheat gluten label misses energy.

PaddleOCR reads bordered back-of-pack tables Tesseract never did (Lay's Magic Masala, Troovy).
Tesseract stays as the fallback: where PaddleOCR is not installed or the host has too little
memory, and for a photo whose PaddleOCR text looks like a nutrition table that is not yet complete.

A confident PaddleOCR read of the pack's own table outranks the barcode's Open Food Facts record,
which can be out of date or scaled up from a small serving; the record only fills what the label
doesn't print (often fibre), and the label's sodium stands over the record's salt
(`backend/services/merge.js`). So on a PaddleOCR host a product page reads its label even when
the barcode has already found a record. A Tesseract read still defers to the record, since
Tesseract can be confidently wrong.

**On the user's device.** Where the GPU supports WebGPU with fp16 shaders, the extension reads
label photos itself before the server does: PaddleOCR (PP-OCRv4, fp16) on ONNX Runtime Web's
WebGPU backend, in an offscreen document holding a sandboxed page (`extension/ocr/`, built by
`scripts/ocr/`). It sends each photo's text lines with the
request, and the server parses them with the same pipeline as its own PaddleOCR reads
(`extractFromBrowserReads`, `backend/services/browserLabelReads.js`), so production gets
PaddleOCR-quality reads even where the server runs Tesseract. On the 10 label photos it reads 40 of
42 known values (the two misses: Mad Angles' sugar and Paper Boat's energy), in 0.3–1 s a photo on
an RTX 5070 laptop GPU and about 4 s on a Radeon 610M integrated one. The photos are still uploaded, for the server's barcode decoding (Chrome on
Windows and Linux has no barcode formats in `BarcodeDetector`). Elsewhere, or when a read fails,
the server reads the label as before. A read made on the device is client input: it only shapes
that request's result, never the shared label reads, and results are cached by the whole request.

PaddleOCR needs memory: a pass peaks near 600 MB with ONNX Runtime's memory arena off, which it
is below 6 GB, and near 1.5 GB with it on (about 1.7× faster). `onnxruntime-node` adds ~300 MB to
`node_modules`. Because of the memory, `OCR_ENGINE=auto` keeps Render's free tier on Tesseract;
a host with more memory (for example a Hugging Face Space, 16 GB) gets PaddleOCR. See
[Deploying to Hugging Face](#deploying-to-hugging-face-paddleocr).

### 2. Extension icons (once)

```powershell
node scripts/generate-icons.js
```

Icons are written to `extension/icons/`.

### 3. Chrome

1. Build the on-device OCR engine (once, and after changing `scripts/ocr/`), from the repo root:
   `npm install` then `npm run build:ocr` (writes `extension/ocr/vendor/`, about 36 MB; the models
   in `extension/ocr/models/` are committed, and `npm run make:ocr-models` regenerates them with
   Python, `pip install onnx onnxconverter-common`)
2. `chrome://extensions` → **Developer mode**
3. **Load unpacked** → select the `extension` folder
4. Open an Amazon India product: `https://www.amazon.in/dp/ASIN`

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

Upload `dist/ecohealth-lens-extension.zip` (production API baked in). It builds the on-device OCR
engine into the zip first (about 17 MB zipped, 44 MB installed), so run `npm install` once before.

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

## Deploying to Hugging Face (PaddleOCR)

Render's free tier (512 MB) can only run Tesseract. A Hugging Face Docker Space on the free
**CPU Basic** hardware (2 vCPU, 16 GB) has room for PaddleOCR. The image is built from
`backend/Dockerfile`, and the Space card is `deploy/hf-space/README.md`.

- Hugging Face only lets **PRO** accounts ($9/month) create Docker Spaces. The CPU Basic hardware
  itself has no hourly cost.
- Free hardware **goes to sleep** when nobody uses it, and the next request waits for it to start.
- The disk is wiped on every restart, so the result cache and shared label reads start empty. To
  keep them, attach a [Storage Bucket](https://huggingface.co/docs/hub/spaces-sdks-docker#data-persistence)
  (mounted at `/data`) and set the Space variable `CACHE_FILE=/data/cache.json`.

**One-time setup**

1. [Create a Space](https://huggingface.co/new-space): SDK **Docker** (blank), hardware
   **CPU Basic**, visibility **Protected**. A protected Space keeps the code private, while the
   app is still public at `https://<owner>-<space>.hf.space`. A public Space shows its code to
   everyone.
2. In the Space's **Settings** → **Variables and secrets**, add the variable
   `ALLOWED_EXTENSION_IDS` set to the Web Store extension ID.
3. Create a [Hugging Face access token](https://huggingface.co/settings/tokens): fine-grained,
   with write access to this Space only.
4. In GitHub, open the repo's **Settings** → **Secrets and variables** → **Actions**. Add the
   secret `HF_TOKEN` (that token) and the variable `HF_SPACE_ID` (`<owner>/<space>`).
5. Deploy (below), then point the extension at the Space (`PRODUCTION_API_BASE_URL` in
   `extension/shared/config.js`) and publish a new version.

**Deploys**

Each push to `main` that touches `backend/**` runs **Backend CI**. Once the tests pass, its
**Deploy to Hugging Face** job uploads `backend/` (without `test/` and `scripts/`) with the Space
card. Hugging Face then rebuilds the image, and the job waits until the Space is running again.
To deploy without a push: **Actions** → **Backend CI** → **Run workflow** on `main`.

Then check it:

```powershell
Invoke-RestMethod https://<owner>-<space>.hf.space/v1/health
```

After the first label read, the Space's **Logs** tab shows
`OCR engine: PaddleOCR (PP-OCRv4), Tesseract as fallback`.

**Run the image locally**

```powershell
docker build -t ecohealth-backend backend
docker run --rm -p 7860:7860 ecohealth-backend
```

On Linux x64, `npm install` makes `onnxruntime-node` download its CUDA (GPU) libraries unless
`ONNXRUNTIME_NODE_INSTALL=skip` is set. The backend only uses the CPU. The Dockerfile and CI set
the variable; on Render, add it under **Environment**.

## CI and Render deploy (Option A)

### GitHub Actions — backend tests

On every **push** or **pull request** to `main` that touches `backend/**`, GitHub runs, on Node 20
(Render) and Node 24 (the Docker image):

```text
npm ci && npm test   # offline fixture suite in backend/test/
```

- See results: GitHub repo → **Actions** → workflow **Backend CI**
- Green check = tests passed on GitHub (same offline suite as local `npm test`)
- On `main`, once the tests pass, it deploys to the Hugging Face Space if one is set up (see
  [Deploying to Hugging Face](#deploying-to-hugging-face-paddleocr)). It never deploys to Render.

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
without opening each one. First, every card's title (and brand line, on grid layouts) goes to
`POST /v1/analyze/batch` with `matchOnly`: cards the local Open Food Facts index recognises by
brand + name (3 below) score within a second, with nothing loaded from Amazon. For the rest, when
a card comes near the screen, the extension fetches its product page in the background (same
origin, up to 4 at a time, stopping the download at the reviews) and scores it through the same
route. No pack images are read there; a card gets real nutrition from, in order:

1. **A barcode** listed on the product page, looked up in the local Open Food Facts index, then
   the live Open Food Facts API.
2. **A shared pack-label read** for that product (below).
3. **A brand + name match** in the local Open Food Facts index. The listing's product name must be
   explained by the Open Food Facts name (so a flavour never borrows another flavour's table);
   vague entries ("Namkeen"), combos, implausible energy values and ambiguous near-ties match
   nothing. Name matches are labelled as such and never get "high" confidence.

Anything else is an estimate from the page text (marked ≈). The floating **Compare** button, or
any badge, opens the side panel with every product on the page, ranked by score — scores from
nutrition data and estimates rank separately. Scores are cached for 3 days, and a product opened
on its own page shows that (better) result instead — also on a listing that is still open, in
another tab or reached with Back. If Amazon answers a background load with a robot check, loading
pauses for 5 minutes.

**Local Open Food Facts index** (`backend/data/off-india.json.gz`): products sold in India, or
with an Indian (890) barcode, that have nutrition values — matched with no network call. Refresh
it from `backend/` with:

| Command | Source | Notes |
|---------|--------|-------|
| `npm run build:off-index` | Open Food Facts' full data export, streamed once | ~1.5 GB download (refreshed daily by Open Food Facts); complete and unthrottled; nothing but the index is written to disk |
| `npm run build:off-index:api` | Main API + search service | Small download, but limited to 10 searches a minute and often answering 503, so a full crawl can take hours; resumable |
| `npm run build:off-index:fast` | search.openfoodfacts.org | ~2 minutes; ~2.7k products, without ingredient lists |

A failed or partial download never replaces the current index. Data © Open Food Facts
contributors, licensed under the [Open Database License](https://opendatacommons.org/licenses/odbl/1-0/);
the side panel credits it wherever its data is shown.

**Shared pack-label reads.** When anyone opens a product page, the server later (when its OCR
slot is idle) reads that product's label from its gallery images — a pack barcode Open Food
Facts knows, otherwise the nutrition table via OCR — and every user's listing scores use the
result. Only images the server fetches itself from Amazon's CDN are read, never anything a
client uploaded, and reads are keyed by the gallery's image IDs (Amazon image IDs are
content-addressed), so no client can change what another product shows.

**Product pages.** The page-text score shows first (well under a second once the server is awake).
The pack-label read (barcode → Open Food Facts, then OCR) runs as a background job
(`POST /v1/jobs`, polled) with a much larger time budget than one HTTP request allows, so a slow
server finishes reading instead of reporting "insufficient data". The badge upgrades when it
finishes. A product matched to Open Food Facts only by brand + name still gets this read — no
barcode vouches for the match, so the pack's own label wins when it can be read, and the match is
kept when it can't.

## Manual test matrix (Amazon India)

| # | Scenario | Expected badge | Expected panel |
|---|----------|----------------|----------------|
| 1 | Food, full nutrition + ingredients | Health score, apple icon | Macro bars, colored ingredients, sub-scores |
| 2 | Food, ingredients only (no nutrition table) | Score, medium/low confidence | Warning about partial data |
| 3 | Food, OFF barcode hit | Score; sources include `open_food_facts` | Nutri-Score (computed from the nutrition) and NOVA when OFF provides it |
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
| POST | `/v1/analyze/batch` | `{ items: [payload, …] }` (1–24) → `{ results: [{ asin, result \| error }] }` in input order. Page data only — no pack-image OCR — so a listing page's cards score in seconds. With `matchOnly: true` (search cards: title and brand only), only items the local Open Food Facts index matches are scored; the rest come back `{ asin, unmatched: true }`. |
| POST | `/v1/jobs` | Product payload → `202 { jobId, status }`. Runs the deep analysis (pack-image OCR, full budget) in the background; identical payloads share one job. |
| GET | `/v1/jobs/:id` | `{ jobId, status: queued \| running \| done \| error, result?, error? }`. Finished jobs are kept 15 minutes. |
| POST | `/v1/feedback` | `{ kind, message, product?, extensionVersion }` from the extension only → `201 { ok, reference }`, filed as a GitHub issue. `503` when not set up, `429` past the rate limits. |

## Scoring (v2)

- **Health:** nutrition 60%, processing 25%, additives 15% (`backend/scoring/health.js`).
  - **Nutrition** is our own Nutri-Score 2023 (`backend/scoring/nutriScore.js`), computed from
    the per-100 g values whatever their source — a pack-label read, Open Food Facts or a reference
    table — so one pack gets one grade. It uses the general, fats/oils/nuts/seeds or beverages table
    by product type, salt from the label's sodium, and fruit/vegetable/pulse content from the
    ingredient percentages. Its points map onto our bands so a Nutri-Score grade stays in the same
    letter (A ≥85, B ≥70, C ≥55, D ≥40); E spreads from 40 down to a floor of 15. Open Food Facts'
    own grade stands in only when energy,
    sugar, saturated fat or salt is missing. The panel's nutrient bars use the same thresholds.
  - **Processing** is Open Food Facts' NOVA group when it has one, otherwise a guess from the
    ingredient list: ultra-processed markers (flavours, colours, emulsifiers, maltodextrin, …),
    added salt/sugar/fat/additives (processed), or a single ingredient (minimally processed).
  - **Additives** start at 100 and lose points per flagged additive in `backend/data/additives.json`
    (high 18, medium 10, low 5). Palm oil is shown but costs nothing there: its saturated fat
    already counts in the nutrition part.
- **Eco:** Material/ingredient composition only (no marketing claims or eco labels)
  (`backend/scoring/materials.js`). Each percentage goes to the material printed next to it
  ("95% polyester and cotton lining", "Cotton 95%, Elastane 5%"); materials without one share what
  the listed ones leave, or count as a minor part (10%) once those make 100%. Materials are matched
  as whole words and not when negated ("plastic-free", "non-organic").
- **Ingredients:** `backend/data/additives.json` (red/green flags)
- **Audit:** `node backend/scripts/score-audit.mjs` scores every product in the bundled Open Food Facts
  index twice — as a barcode match and as a pack-label read of the same pack — and reports agreement
  with Open Food Facts' Nutri-Score grades and how often the two reads disagree.

## Known limitations

- Amazon India only (`/dp/`, `/gp/product/`, and search / category listings)
- Listing scores read no pack photos: products without a listed barcode, a shared label read or an
  Open Food Facts name match (many small brands) show category or ingredient estimates (≈)
- Where the server runs Tesseract (under 2 GB of memory, such as Render's free tier), it misreads
  many label photos (dark panels, small print, bordered tables); a label read can finish and still
  find no table. PaddleOCR reads most of them
- DOM selectors may break when Amazon changes layout
- Incomplete OFF coverage for Indian barcodes
- Rule-based scores only (no LLM)
- `localhost` API in manifest — production needs HTTPS + updated permissions
- Amazon SPA navigation re-runs extraction on URL change

## Disclaimer

Informational only; not medical or environmental certification; not affiliated with Amazon.
