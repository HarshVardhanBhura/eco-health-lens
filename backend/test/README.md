# Product regression suite

Every parser / OCR / barcode change should be validated against all test
products before shipping:

```bash
cd backend
npm test          # offline tier — stored OCR text through the parser (<2s)
npm run test:live # + live tier — downloads real Amazon images, runs zxing + OCR
```

Tests never touch real data: `setup-env.mjs` points the result cache at a temp
file and the Open Food Facts index at `test/data/off-index-sample.json` (a small
hand-written sample), so matching results don't change when the real index
(`data/off-india.json.gz`) is rebuilt.

## Adding a test product

Create `test/fixtures/<product>.json`:

```json
{
  "name": "Brand Product Name",
  "asin": "B0XXXXXXXX",
  "barcode": "8901234567890",
  "ocrSamples": [
    {
      "label": "what this sample exercises",
      "text": "NUTRITION INFORMATION\nEnergy (kcal) 526 5\n...",
      "expected": {
        "energy_kcal": [526, 1],
        "fat_g": { "min": 20 }
      }
    }
  ],
  "liveImages": {
    "nutrition": "https://m.media-amazon.com/images/I/<id>._SL1500_.jpg",
    "barcode": "https://m.media-amazon.com/images/I/<id>._SL1500_.jpg"
  },
  "liveExpected": {
    "barcode": "8901234567890",
    "offMatch": true,
    "nutrition": { "energy_kcal": [526, 2] }
  }
}
```

Notes:

- `expected` values are `[value, tolerance]` pairs, or `{ "min": n, "max": n }`
  bounds.
- Optional per-sample checks for garbled labels:
  - `"parsers": ["table", "best"]` runs the sample through `parseNutritionTable`
    (the default) and/or `parseBestNutritionBlock` (what the OCR pipeline uses).
  - `"absent": ["energy_kcal", ...]` — fields the OCR did not read, which must
    come back empty rather than invented. `expected` may be `{}` when nothing on
    the read is trustworthy (the parser may then return null).
  - `"labelAccepted": false` — merging this read must not make it the pack's
    nutrition (it can't be verified).
- The most valuable `ocrSamples` are **real Tesseract outputs** (misreads and
  all), captured once and frozen — they test the repair heuristics against what
  OCR actually produces, not what we wish it produced. Capture one with:

  ```bash
  node -e "import('tesseract.js').then(async ({createWorker}) => {
    const { recognizeLabelImage } = await import('./services/labelOcr.js');
    const buf = Buffer.from(await (await fetch('IMAGE_URL')).arrayBuffer());
    const w = await createWorker('eng');
    await w.setParameters({ tessedit_pageseg_mode: '6' });
    console.log(await recognizeLabelImage(w, buf, 'IMAGE_URL', Date.now() + 60000));
    await w.terminate();
  })"
  ```

- `liveImages` / `liveExpected` are optional — omit them for parser-only
  fixtures (e.g. when the Amazon listing is gone).
- Non-food eco fixtures use `expectedEco` instead of `ocrSamples`:
  `{ "estimated": true/false, "insufficientData": false, "categoryId": "...", "total": { "min", "max" } }`.
- Food fixtures with no readable label use `expectedHealthCategory`:
  `{ "id": "biscuits_cookies", "estimated": true, "insufficientData": false, "total": { "min", "max" } }`.
- A fixture may instead hold a `products` array — one entry per product class,
  each with its own `expectedEco` or `expectedHealthCategory`. Use this for
  breadth across categories (see `category-matrix.json`) rather than adding a
  file per listing; per-product results are printed indented under the fixture.
- `offMatch: true` asserts the barcode resolves in Open Food Facts; use
  `false` when the product is known to be missing there so the test documents
  that expectation.

## Current products

| Fixture | Exercises |
| --- | --- |
| `bingo-mad-angles.json` | FSSAI 3-column %RDA table, dropped decimals (612→61.2, 138→13.8, 52→5.2), `(g)`→`(9)` misreads, energy 583-vs-526 repair, EAN slide decode, OFF match |
| `lays-cream-onion.json` | %RDA bleed onto sugar row, dual-value saturated fat ("14.9 g OR 7.6 g") |
| `lays-magic-masala.json` | Pale marketing nutrition slide, dropped decimals (694→6.9, 5499→55, 332→33.2, 11→1.1), serve-size bleed, no OFF match — label OCR path |
| `maggi-masala-noodles.json` | %GDA 3-column table, dropped decimals within-range (82→8.2, 11→1.1), added-sugar > total-sugar cap repair, back-of-pack barcode decode |
| `tedhe-medhe.json` | White-on-magenta infographic slide, `(6)`→`(g)` misreads, savoury-snack sugar repair (17→1.7), sodium dropped decimal (7384→738.4), energy-balance carbs cross-check, dedicated EAN slide decode |
| `bingo-chilli-sprinkled.json` | No OCR-able table (small/curved back-of-pack, undecodable pack barcode) — scores purely via dedicated EAN slide → Open Food Facts (grade E). Guards the barcode-only path. |
| `urban-platter-everything-seasoning.json` | High-sodium seasoning (8013 mg/100g), dual-column serve bleed, olive-oil ingredients, UPC `701098276574` (not in OFF) |
| `urban-platter-wheat-gluten-500g.json` | High-protein concentrate (75g/100g), barcode → OFF match (`701098222205`), g→9 protein misread (759→75) |
| `urban-platter-wheat-gluten-1kg.json` | Same concentrate label via pack OCR (barcode `701098222212` **not** in OFF), white-label BOP live image `71dDdI6gIwL` |
| `ambrane-powerbank-eco.json` | Non-food category eco fallback (power bank → `electronics_battery`, estimated, not N/A) |
| `ecoflow-power-station-eco.json` | Non-food category eco fallback (portable power station → `electronics_battery`) |
| `atomic-habits-book-eco.json` | Non-food category eco fallback (book → `books_paper`, estimated) |
| `espero-scissors-eco.json` | Non-food **material** eco path (stainless steel) — must not use category fallback |
| `category-matrix.json` | 16 real Amazon.in listings, one per product class: eco via composition (plastic jars, cotton tee, sheesham table) and via category estimate (cable, footwear, yoga mat, shampoo, wiper blade, puzzle, wall-clock catch-all); category-health macros for biscuits, chocolate, cola, cereal, namkeen, ice cream |
| `soft-drink-nutrition-facts.json` | Per-100ml beverage OCR: refuse `Serving=200ml` as energy, keep low kcal, repair sodium `85`→`8.5`, trailing `g`→`9` on sugar; health scored as a drink (not a snack) |
| `urban-platter-seasoning-dark-panel-ocr.json` | Real Tesseract reads of the Urban Platter seasoning's dark nutrition panel, where the Energy/Total Fat rows have no digits and decimals are dropped (314 for 31.4): no energy or fat may be invented (was 378–414 kcal from misread macros, fat from the next row or from "Serving size 10"), and the read is not used as the pack's nutrition |
