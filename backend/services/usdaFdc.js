/**
 * Live fallback to USDA FoodData Central for produce not in the bundled table.
 * Public-domain (CC0) data; values for Foundation / SR Legacy foods are per 100 g.
 * No-ops gracefully when USDA_FDC_API_KEY is not configured.
 */

const FDC_SEARCH = 'https://api.nal.usda.gov/fdc/v1/foods/search';

/** FDC nutrient IDs -> our per-100g keys. */
const NUTRIENT_MAP = {
  1008: 'energy_kcal', // Energy (kcal)
  1003: 'protein_g',
  1004: 'fat_g',
  1005: 'carbs_g',
  1079: 'fiber_g',
  2000: 'sugar_g', // Total sugars
  1063: 'sugar_g', // Sugars, Total (alt id)
  1093: 'sodium_mg',
};

/** In-memory cache (cleared on cold start; bundled table covers common items). */
const memo = new Map();
const TTL_MS = 24 * 60 * 60 * 1000;

/**
 * @param {object} food a single FDC food record
 * @returns {Record<string, number> | null} per-100g nutrition
 */
function mapFood(food) {
  const out = { per: '100g' };
  for (const fn of food.foodNutrients || []) {
    const id = fn.nutrientId ?? fn.nutrient?.id;
    const key = NUTRIENT_MAP[id];
    if (!key) continue;
    // Energy: ignore the kJ entry, keep kcal only.
    const unit = (fn.unitName || fn.nutrient?.unitName || '').toLowerCase();
    if (key === 'energy_kcal' && unit && unit !== 'kcal') continue;
    const value = fn.value ?? fn.amount;
    if (value == null || Number.isNaN(Number(value))) continue;
    if (out[key] == null) out[key] = Number(value);
  }
  const fieldCount = Object.keys(out).filter((k) => k !== 'per').length;
  return fieldCount >= 2 ? out : null;
}

/**
 * Look up per-100g nutrition for a produce name.
 * @param {string} query e.g. "lychee" or "dragon fruit"
 * @returns {Promise<Record<string, number> | null>}
 */
export async function fetchProduceNutrition(query) {
  const key = (query || '').trim().toLowerCase();
  if (!key) return null;

  const apiKey = process.env.USDA_FDC_API_KEY;
  if (!apiKey) return null;

  const cached = memo.get(key);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;

  const url =
    `${FDC_SEARCH}?api_key=${encodeURIComponent(apiKey)}` +
    `&query=${encodeURIComponent(key)}` +
    `&dataType=${encodeURIComponent('Foundation,SR Legacy')}` +
    `&pageSize=5`;

  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(6000),
      headers: { 'User-Agent': 'EcoHealthLens/1.0 (educational MVP)' },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const foods = data.foods || [];

    let best = null;
    for (const food of foods) {
      const mapped = mapFood(food);
      if (mapped && mapped.energy_kcal != null && Number(mapped.energy_kcal) > 0) {
        best = mapped;
        break;
      }
      if (mapped && !best) best = mapped;
    }

    memo.set(key, { value: best, at: Date.now() });
    return best;
  } catch {
    return null;
  }
}
