/**
 * Category / title-based eco estimate when a listing has no material composition.
 * Applies to ANY non-food listing with a title or category — not a per-ASIN list.
 * Returns a scoreDelta relative to a neutral 50 baseline (same units as materials.js).
 */

/** @typedef {{ id: string, scoreDelta: number, reason: string, categoryMatchers: string[], titleMatchers: string[] }} CategoryRule */

/** @type {CategoryRule[]} */
const CATEGORY_RULES = [
  {
    id: 'books_paper',
    scoreDelta: 18,
    reason: 'Paper/book media typically has lower battery/e-waste burden than electronics',
    categoryMatchers: [
      'books',
      'kindle store',
      'comics',
      'magazines',
      'stationery',
      'office products',
    ],
    titleMatchers: ['paperback', 'hardcover', 'novel', 'textbook', 'notebook', 'diary'],
  },
  {
    id: 'electronics_battery',
    // Mid-low, not catastrophic: these products are useful/durable, but lithium
    // packs and e-waste still pull the estimate below neutral (50).
    scoreDelta: -8,
    reason:
      'This looks like battery-powered electronics. Without a material list we assume a typical lithium pack + plastic/metal housing: mining and hard-to-recycle batteries pull the score below average, while durability/reuse keeps it from the bottom',
    categoryMatchers: [
      'electronics',
      'computers',
      'mobiles',
      'power banks',
      'portable power',
      'batteries',
      'camera',
      'headphones',
      'televisions',
      'audio',
      'wearable',
    ],
    titleMatchers: [
      'power bank',
      'powerbank',
      'power station',
      'portable power',
      'lithium',
      'mah',
      'battery pack',
      'smartphone',
      'laptop',
      'tablet',
      'earbuds',
      'bluetooth speaker',
      'smartwatch',
    ],
  },
  {
    id: 'cables_accessories',
    scoreDelta: -10,
    reason: 'Cables and small accessories are usually mixed plastics/metals with limited recyclability',
    categoryMatchers: ['cables', 'adapters', 'computer accessories'],
    titleMatchers: ['usb cable', 'type-c', 'type c', 'hdmi', 'aux cable', 'extension cord'],
  },
  {
    id: 'home_plastics',
    scoreDelta: -12,
    reason: 'Home plastics / storage goods are typically petroleum-based and slow to break down',
    categoryMatchers: [
      'home storage',
      'waste & recycling',
      'kitchen storage',
      'containers',
      'houseware',
    ],
    titleMatchers: [
      'plastic',
      'dustbin',
      'trash',
      'storage box',
      'laundry basket',
      'pedal bin',
      'polypropylene',
    ],
  },
  {
    id: 'textiles_apparel',
    scoreDelta: 2,
    reason: 'Apparel/textiles vary widely by fiber; without composition this is a mid estimate',
    categoryMatchers: [
      'clothing',
      'apparel',
      'shoes',
      'bags',
      'fashion',
      'lingerie',
      'watches',
      'bedding',
      'home furnishing',
    ],
    titleMatchers: [
      'shirt',
      't-shirt',
      'jeans',
      'dress',
      'hoodie',
      'sneakers',
      'jacket',
      'bedsheet',
      'curtain',
      'towel',
    ],
  },
  {
    id: 'kitchen_metal',
    scoreDelta: 16,
    reason: 'Kitchen metal tools are often durable and recyclable when made of steel/aluminium',
    categoryMatchers: ['kitchen tools', 'kitchen & dining', 'cutlery', 'cookware'],
    titleMatchers: [
      'scissors',
      'knife',
      'cutlery',
      'stainless',
      'peeler',
      'tongs',
    ],
  },
  {
    id: 'furniture_wood',
    scoreDelta: 10,
    reason: 'Furniture/wood housewares can be durable; impacts depend on sourcing',
    categoryMatchers: ['furniture', 'garden & outdoors'],
    titleMatchers: ['wood', 'teak', 'sheesham', 'bamboo', 'solid wood', 'photo frame'],
  },
  {
    id: 'sports_outdoors',
    scoreDelta: -4,
    reason: 'Sports/outdoors gear is often synthetic polymers; composition unknown so mid-low estimate',
    categoryMatchers: ['sports', 'outdoors', 'fitness', 'exercise'],
    titleMatchers: ['yoga mat', 'dumbbell', 'resistance band', 'treadmill'],
  },
  {
    id: 'beauty_personal_care',
    scoreDelta: -6,
    reason: 'Beauty/personal-care packaging is often mixed plastic; product fill varies widely',
    categoryMatchers: ['beauty', 'personal care', 'health & personal care', 'makeup'],
    titleMatchers: ['shampoo', 'moisturizer', 'lipstick', 'perfume'],
  },
  {
    id: 'automotive_industrial',
    scoreDelta: -10,
    reason: 'Automotive/industrial goods often involve metals, oils, and mixed plastics',
    categoryMatchers: ['automotive', 'car & motorbike', 'industrial', 'tools & home improvement'],
    titleMatchers: ['car cover', 'motor oil', 'wiper', 'drill'],
  },
  {
    id: 'toys_misc',
    scoreDelta: -8,
    reason: 'Toys and mixed plastics often have short use cycles and limited recyclability',
    categoryMatchers: ['toys', 'games', 'baby products'],
    titleMatchers: ['toy', 'puzzle', 'figurine'],
  },
];

/** Catch-all so ANY titled non-food listing still gets a score instead of N/A. */
const UNKNOWN_NON_FOOD = {
  id: 'unknown_non_food',
  scoreDelta: -2,
  reason:
    'No material composition found — general low-confidence estimate for this product type',
};

/**
 * @param {string} text
 * @param {string} keyword
 */
function includesKeyword(text, keyword) {
  const k = keyword.toLowerCase().trim();
  if (!k) return false;
  if (k.includes(' ')) return text.includes(k);
  const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, 'i').test(text);
}

/**
 * @param {object} merged
 * @returns {{ scoreDelta: number, categoryId: string, rationale: Array<{ text: string, type: string }> } | null}
 */
export function scoreCategoryEco(merged) {
  const category = (merged.category || '').toLowerCase();
  const title = (merged.title || '').toLowerCase();
  // Only impossible case: literally no listing identity at all.
  if (!category.trim() && !title.trim()) return null;

  /** @type {CategoryRule | null} */
  let best = null;
  let bestScore = -1;

  for (const rule of CATEGORY_RULES) {
    let hits = 0;
    for (const m of rule.categoryMatchers) {
      if (category.includes(m)) hits += 3;
    }
    for (const m of rule.titleMatchers) {
      if (includesKeyword(title, m)) hits += 2;
    }
    if (hits > bestScore) {
      bestScore = hits;
      best = rule;
    }
  }

  // Always fall through to the catch-all when no specific class matched —
  // power banks/books are examples, not the only supported products.
  const chosen = bestScore > 0 ? best : UNKNOWN_NON_FOOD;
  if (!chosen) return null;

  const type =
    chosen.scoreDelta >= 12 ? 'positive' : chosen.scoreDelta <= -12 ? 'negative' : 'neutral';

  return {
    scoreDelta: chosen.scoreDelta,
    categoryId: chosen.id,
    rationale: [
      {
        text: `${chosen.reason}.`,
        type,
      },
    ],
  };
}
