/**
 * EcoHealth Lens letter grades (A–E) — internal 0–100 bands, not official Nutri-Score / Eco-Score.
 * The bands match the backend: health in scoring/health.js, eco in scoring/eco.js.
 */

/** @type {Record<string, { min: number, max: number, label: string }>} */
const HEALTH_BANDS = {
  A: { min: 85, max: 100, label: 'Excellent on our scale' },
  B: { min: 70, max: 84, label: 'Good on our scale' },
  C: { min: 55, max: 69, label: 'Average / mixed' },
  D: { min: 40, max: 54, label: 'Below average' },
  E: { min: 0, max: 39, label: 'Poor on our scale' },
};

/** @type {Record<string, { min: number, max: number, label: string }>} */
const ECO_BANDS = {
  A: { min: 80, max: 100, label: 'Excellent on our scale' },
  B: { min: 65, max: 79, label: 'Good on our scale' },
  C: { min: 50, max: 64, label: 'Average / mixed' },
  D: { min: 35, max: 49, label: 'Below average' },
  E: { min: 0, max: 34, label: 'Poor on our scale' },
};

/** @type {Record<string, { summary: string, often: string[] }>} */
const HEALTH_GUIDE = {
  A: {
    summary: 'Generally strong nutrition and ingredient profile for everyday eating.',
    often: [
      'Minimally processed staples (plain grains, pulses, oats, nuts and seeds)',
      'Nutri-Score A: low sugar, salt and saturated fat for its type',
      'Short ingredient lists without flagged additives',
    ],
  },
  B: {
    summary: 'Solid overall profile with only minor concerns.',
    often: [
      'Everyday packaged foods with moderate processing',
      'Nutri-Score A or B',
      'Few or no concerning additives',
    ],
  },
  C: {
    summary: 'Fine occasionally, not a daily default.',
    often: [
      'Moderate sugar, salt or saturated fat per 100g (Nutri-Score C)',
      'Breakfast cereals, sauces, paneer and cheese',
      'Some processing or emulsifiers in ingredients',
    ],
  },
  D: {
    summary: 'Several nutritional or ingredient concerns worth limiting.',
    often: [
      'High sugar, salt or saturated fat per 100g (Nutri-Score D)',
      'Baked chips, instant cereals, sweetened dairy',
      'More processed recipes with additives',
    ],
  },
  E: {
    summary: 'Weak nutrition profile, often with heavy processing.',
    often: [
      'Very high sugar, salt or saturated fat per 100g (Nutri-Score E)',
      'Fried snacks and namkeen, biscuits, chocolate, sugary drinks',
      'Ultra-processed recipes with flagged additives or sweeteners',
    ],
  },
};

/** @type {Record<string, { summary: string, often: string[] }>} */
const ECO_GUIDE = {
  A: {
    summary: 'Composition suggests lower-impact materials and simpler makeup.',
    often: [
      'Paper, cardboard, glass, or metal-heavy packaging',
      'Natural fibres and simple material lists',
      'Few synthetic or mixed composites',
    ],
  },
  B: {
    summary: 'Reasonable material choices with limited synthetic burden.',
    often: [
      'Mixed packaging with recyclable components',
      'Mostly benign materials in product description',
    ],
  },
  C: {
    summary: 'Typical consumer product with mixed material impact.',
    often: [
      'Plastic plus other materials in packaging or product',
      'Standard synthetic blends in textiles or housings',
    ],
  },
  D: {
    summary: 'Heavier reliance on plastics or hard-to-recycle materials.',
    often: [
      'Multi-layer plastic packaging',
      'Synthetic dominant material lists',
    ],
  },
  E: {
    summary: 'High synthetic or unclear material footprint on the listing.',
    often: [
      'Heavy plastic / composite materials',
      'Limited recyclable or natural content stated',
    ],
  },
};

/**
 * @param {string} grade
 */
export function normalizeGrade(grade) {
  if (!grade) return '';
  return String(grade).trim().charAt(0).toUpperCase();
}

/**
 * @param {string} grade
 * @param {'health' | 'eco'} [type]
 */
export function getBandLabel(grade, type = 'health') {
  const g = normalizeGrade(grade);
  const band = (type === 'eco' ? ECO_BANDS : HEALTH_BANDS)[g];
  if (!band) return '';
  return `Score ${band.min}–${band.max}`;
}

/**
 * @param {'health' | 'eco'} type
 * @param {string} grade
 */
export function getGradeGuide(type, grade) {
  const g = normalizeGrade(grade);
  const band = (type === 'eco' ? ECO_BANDS : HEALTH_BANDS)[g];
  const guide = type === 'eco' ? ECO_GUIDE[g] : HEALTH_GUIDE[g];
  if (!band || !guide) return null;
  return {
    grade: g,
    band,
    summary: guide.summary,
    often: guide.often,
    disclaimer:
      type === 'eco'
        ? 'EcoHealth Lens grade — not EU Eco-Score or any certification.'
        : 'EcoHealth Lens grade — 60% our own Nutri-Score from the pack’s nutrition, 25% processing, 15% additives. Not an official Nutri-Score or certification.',
  };
}
