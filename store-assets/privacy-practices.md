# Chrome Web Store privacy tab — EcoHealth Lens

Answers for the **Privacy** tab of the Chrome Web Store developer dashboard, based on
`extension/manifest.json` and the code on `main` (version 1.11.0). Each block in a
`text` fence is ready to paste. Chrome allows up to 1,000 characters per field.

**Before:** the old answers are not kept in this repo. They live only in the
dashboard. The `offscreen` permission and the on-device label reader arrived in
1.11.0, so check that the dashboard has a justification for `offscreen` at all.

## Single purpose

```text
Show health and eco scores for products on Amazon India (amazon.in), on product pages and search results, and explain each score in Chrome's side panel.
```

## Permission justifications

### storage

```text
Saves analysis results on the user's device so pages they revisit don't have to be scored again: product-page results for up to 7 days and search-result scores for up to 3 days. Session storage holds the current tab's result and side-panel state, and is cleared when the tab closes. Nothing about the user is stored.
```

### sidePanel

```text
The score breakdown, the A–E grade guide, the compare list for search pages and the feedback form are shown in Chrome's side panel. It opens when the user clicks a score badge, the "Compare scored products" button or the toolbar icon, and closes when the user switches to another tab.
```

### tabs

```text
Used to open the side panel in the window of the tab the user clicked from, to close the panel when the user switches tabs, to clear a tab's saved result when the tab closes, to send results to the right tab, and to open a product in the same tab when the user picks it from the compare list. The extension does not read tab URLs or titles.
```

### activeTab

```text
Applies when the user clicks the toolbar icon, so the side panel opens for that tab and shows its result.
```

### offscreen

```text
Hosts the on-device pack-label reader. To read the nutrition table from a food pack's photos on the user's own device, the extension runs a text-recognition model that ships inside the package, using WebGPU. That needs a document, which a service worker cannot provide. The document closes itself after 10 minutes without use.
```

### Host permissions

```text
https://www.amazon.in/* — the content script shows score badges on Amazon India pages and reads the public product information on them (title, brand, ingredients, nutrition text, materials, barcode, image addresses). On search pages it loads listed products' pages from the same site in the background to score them.
https://ecohealth-6axx.onrender.com/* — the extension's own backend. It works out the scores, reads pack labels when the device cannot, and receives feedback the user chooses to send.
http://localhost:3000/* — used only by development builds talking to a backend on the developer's own machine. The published build always uses the hosted backend.
```

The last line is only needed while `localhost:3000` stays in the manifest. The store
package still carries it (`scripts/package-extension.mjs` does not remove it).
Dropping it from the store build would make this answer shorter and the review
simpler.

## Remote code

Answer: **No, I am not using remote code.**

Everything the extension runs ships in the package: its JavaScript, the ONNX Runtime
WebAssembly files (`extension/ocr/vendor/ort/`, built by `npm run build:ocr`, which
`npm run package:extension` runs for you) and the text-recognition models in
`extension/ocr/models/`. The sandboxed page `extension/ocr/engine.html` uses `eval`
for the packaged OpenCV.js, which is allowed inside a manifest sandbox page and loads
nothing from the network.

## Data usage

Tick **Website content** only. The extension sends public product information and,
on product pages, pack photos from Amazon pages to its backend to work out scores.

Leave the other categories unticked. The extension does not collect personally
identifiable information, health information about the user, financial or
authentication information, personal communications, location, web history or user
activity. `PRIVACY_POLICY.md` says the same.

The feedback form sends only what the user types and chooses to send, plus the
extension version and, unless they untick it, the product shown. The form asks
people not to include personal details. Ticking an extra category for it is not
needed, but it's your call.

Tick all three certifications:

- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

## Privacy policy URL

```text
https://github.com/HarshVardhanBhura/eco-health-lens/blob/main/PRIVACY_POLICY.md
```

The repository is public, so this link works. **Before you submit:** the Contact
section of `PRIVACY_POLICY.md` still says `[REPLACE WITH YOUR EMAIL]`. Put a real
contact address there and merge it to `main` first.
