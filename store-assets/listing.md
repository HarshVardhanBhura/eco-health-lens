# Chrome Web Store listing — EcoHealth Lens

Copy for the **Store listing** tab of the Chrome Web Store developer dashboard.
Every claim below matches what the extension on `main` does (version 1.11.0).
Keep it that way: if a feature changes, change this file in the same pull request.

Privacy-tab answers are in [privacy-practices.md](privacy-practices.md).
Image specs are in [README.md](README.md).

## Summary (132 characters max)

The store takes the summary from `description` in `extension/manifest.json`. The
dashboard shows it read-only. It only changes when you upload a new package with a
higher `version`.

**Before** (69 characters):

> Eco and health scores for Amazon India products — informational only.

**After** (119 characters):

> Health and eco scores on Amazon India product pages and search results, with a side panel that explains and ranks them.

The old summary says nothing about search pages, the side panel or the compare view.
"Informational only" moves into the description below, where it has room to say what
it means.

## Category

Lifestyle → **Shopping**

## Language

English

## Detailed description (paste into the "Description" field)

**Before:** the old description is not kept in this repo. It lives only in the
dashboard, so compare it there before you replace it. Things the old listing is
likely to miss or get wrong, judging by the old summary and the screenshot in this
folder:

- Search and category pages: badges on every product card and the compare view.
- Pack-label reading on the device (WebGPU), with the server as a fallback.
- How the scores are worked out (Nutri-Score 2023, NOVA, additives; materials for eco).
- Multi-flavour packs, fresh produce, the grade guide and the feedback form.
- The screenshot still shows a "Nutri-Score U" line the panel no longer has.

**After** (plain text; the dashboard does not render Markdown):

```text
EcoHealth Lens adds health and eco scores to Amazon India (amazon.in) as you shop. Food and drink get a health score. Other products get an eco score. Click a score to open a side panel that explains it.

ON SEARCH AND CATEGORY PAGES
• Every product card gets a small badge with its grade, such as "Health · B" or "Eco · C".
• The "Compare scored products" button opens a list in the side panel that ranks the products on the page, best first. Scores based on nutrition data and rougher estimates (marked ≈) are ranked in separate groups.
• Products are first matched by title against Open Food Facts. The rest are scored in the background as you scroll near them, a few at a time.

ON PRODUCT PAGES
• A score badge appears next to the product title.
• For packaged food, the extension reads the nutrition table, ingredients and barcode from the pack photos in the image gallery, then updates the score. If your graphics hardware supports WebGPU, it reads the photos on your device. If not, our server reads them.
• Barcodes are matched against Open Food Facts.

HOW THE HEALTH SCORE WORKS
• Nutrition (60%): a Nutri-Score 2023 calculation from the values per 100 g.
• Processing (25%): the NOVA group from Open Food Facts, or a guess from the ingredient list.
• Additives (15%).
• Ingredients worth a second look are flagged. The full breakdown shows nutrient bars and each part of the score.
• Packs with several flavours get a separate score for each flavour.
• Fresh fruit and vegetables are scored as whole foods, from a table based on USDA data.

HOW THE ECO SCORE WORKS
• It is based on the materials listed for the product, not on marketing claims or eco labels.
• When no materials are listed, you get a rough estimate for that kind of product, marked as an estimate.

THE SIDE PANEL
• Why the product got its score, and what each grade from A to E means.
• Which data the score is based on, and how confident it is.
• Refresh: clear the saved result and analyze the product again.
• Send feedback about a wrong score, wrong nutrition values or a bug. No account needed.

GOOD TO KNOW
• Works on amazon.in only.
• Scores come from fixed rules and public data, not from a language model.
• The first score after a quiet spell can take up to a minute while our server wakes up.
• Scores marked ≈ are estimates made from limited data.
• Results are kept on your device for a few days so pages you revisit load faster.
• Informational only. Not medical or dietary advice and not an environmental certification. Not affiliated with or endorsed by Amazon.

PRIVACY
The extension reads public product information from the Amazon pages you view and sends it to our server to work out the scores. On product pages this includes the pack photos. It does not read your Amazon account, orders, addresses or cart, and there is no sign-up.
Privacy policy: https://github.com/HarshVardhanBhura/eco-health-lens/blob/main/PRIVACY_POLICY.md

Product data from Open Food Facts (openfoodfacts.org), available under the Open Database License (ODbL).
```

## Claims checked against the code

| Claim | Where it lives |
| --- | --- |
| Card badges with grade ("Health · B") | `listingBadgeView` in `extension/content/amazon-in-bundle.js` |
| "Compare N scored products" button and ranked groups | compare pill in `amazon-in-bundle.js`; groups in `extension/sidepanel/panel.js` |
| Title match against Open Food Facts first, background page loads near view | listing scoring in `amazon-in-bundle.js` |
| Search-page scores don't read pack photos | `PRIVACY_POLICY.md`; side panel's "Open product page — reads the pack label →" |
| On-device reading with WebGPU, server fallback | `extension/background/on-device-ocr.js`, `extension/ocr/` |
| 60 / 25 / 15 weights | `WEIGHTS` in `backend/scoring/health.js` |
| Per-flavour scores | `backend/scoring/variants.js`; "Flavours in this pack" in the panel |
| Fresh produce from USDA-based table | `backend/scoring/produce.js` |
| Eco from materials, category estimate as fallback | `backend/scoring/eco.js`, `backend/scoring/categoryEco.js` |
| Grade guide, sources, confidence, Refresh, feedback | `extension/sidepanel/` |
| Rule-based, no language model | README "Known limitations" |
| Server cold start up to about a minute | README (Render free tier, ~30–60 s) |
| Results kept on device (7 days product pages, 3 days search pages) | `CACHE_TTL_MS`, `LISTING_TTL_MS` in `extension/background/service-worker.js` |

Not claimed on purpose: the search-page server wake-up, the whole-page retry and the
"reload the page" prompt. Those are on branch `claude/listing-server-retry`, not on
`main`. Add a line for them once that work ships.
