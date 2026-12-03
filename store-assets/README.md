# Store assets — EcoHealth Lens

Everything for the Chrome Web Store listing lives here.

| File | What it is |
| --- | --- |
| [listing.md](listing.md) | Summary, detailed description, category (Store listing tab) |
| [privacy-practices.md](privacy-practices.md) | Single purpose, permission justifications, data usage (Privacy tab) |
| `store-icon-128-final.png` | Store icon, 128×128 |
| `screenshot-1280x800.png` | Old screenshot (outdated, see below) |
| `promo-small-440x280-final.png` | Old small promo tile |
| `promo-small-440x280-v2.png` | New small promo tile |
| `promo-marquee-1400x560-final.png` | Old marquee (outdated, see below) |
| `promo-marquee-1400x560-v2.png` | New marquee |
| `src/` | HTML source for the v2 tiles and the script that renders them |

## Review of the current images

| Image | Verdict | Why |
| --- | --- | --- |
| `store-icon-128-final.png` | **Keep** | Same file as `extension/icons/icon128.png`. |
| `screenshot-1280x800.png` | **Replace** | Shows a product page only, nothing from search pages or the compare view. The panel still has the old "Nutri-Score U (reference grade when available)" line. The real picture is about 1280×600 with white bars above and below. The Amazon header and buy box show the shopper's first name and delivery PIN code. It also shows a dated "Prime Day 4–6 July" banner. |
| `promo-marquee-1400x560-final.png` | **Replace** | Says "Amazon India groceries", but eco scores are for products that aren't food. Its "Nutrition scores" card puts an "Eco impact" bar next to sugar and salt, which the extension never shows. The logo is not the extension's icon. Use `promo-marquee-1400x560-v2.png`. |
| `promo-small-440x280-final.png` | **Optional** | The words are still accurate, but the logo (a leaf and pulse line in a ring) is not the extension's icon. `promo-small-440x280-v2.png` uses the real icon and shows the real card badges. |

The marquee is only used if Chrome features the extension. You can also leave it
empty.

## New promo tiles (v2)

The v2 tiles are drawn in HTML. They use the real toolbar icon and copy the badge and
compare-button styles from `extension/content/ui/badge.css`. The products and scores
on them are made up for illustration, but each grade matches its score under the
real grade bands (health B 70–84, D 40–54; eco A 80+). There's no Amazon logo or
store styling on them.

To change one, edit `src/promo-marquee.html` or `src/promo-small.html`, then run:

```sh
node store-assets/src/render.mjs
```

It renders both PNGs with headless Chrome in a throwaway profile (set `CHROME_PATH`
if Chrome isn't in its usual place).

## Screenshots to take (1280×800, up to 5)

These need real captures of amazon.in with the extension loaded, so they can't be
generated here. Take them in this order. The store shows the first one largest.

1. **Search results with badges.** Search amazon.in for a food item with many
   results (for example "oats" or "namkeen"). Several cards show a badge such as
   "🍎 Health · B", and the "🌿 Compare N scored products" button sits at bottom
   right. Caption idea: *Scores on every product in search results.*
2. **Compare view.** The same page with the side panel open on the compare list,
   showing "Health score — from nutrition data" and, if there are any, "Health score —
   estimated (≈)". Caption idea: *Rank the products on a page, best first.*
3. **Product page, packaged food.** The badge next to the title, and the side panel
   showing the grade, "Why this score", "Flagged ingredients" and the sources line
   (pack photos or Open Food Facts). Caption idea: *See why a product got its grade.*
4. **Detail.** Either the "Full breakdown" open (nutrient bars and each part of the
   score) with the "What does this grade mean?" popover, or the "Flavours in this
   pack" cards for a multi-flavour pack. Caption idea: *Nutrition, processing and
   additives, all shown.*
5. **Eco score.** A product that isn't food and lists its materials (a bottle, bag or
   towel), with the "🌿 Eco" badge and the panel's material-based reasons. Caption
   idea: *Eco scores from the materials listed.*

When you take them:

- Sign out of Amazon, or make sure no name, address or PIN code shows in the header
  or the buy box.
- Avoid dated sale banners and sponsored slots where you can.
- Wait until scores have finished, so no badge says "Analyzing…" or "Reading label…".
- Use the store build (`npm run package:extension`, then load `dist/extension`
  unpacked) so it talks to the production server.
- Capture at exactly 1280×800 (or 640×400), full bleed, with no white bars. The side
  panel is part of the browser, not the page, so DevTools' screenshot won't include
  it. Size the Chrome window so the page plus the side panel fill 1280×800, take the
  picture with the Snipping Tool, then crop to exactly 1280×800.
