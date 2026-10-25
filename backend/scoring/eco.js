import { scoreMaterials } from './materials.js';
import { scoreCategoryEco } from './categoryEco.js';

const INSUFFICIENT_RATIONALE = [
  {
    text: 'No material or ingredient composition found on this listing to estimate an eco score.',
    type: 'neutral',
  },
];

/**
 * @param {number} score
 */
function gradeFromScore(score) {
  return score >= 80 ? 'A' : score >= 65 ? 'B' : score >= 50 ? 'C' : score >= 35 ? 'D' : 'E';
}

/**
 * Eco score from composition first (materials / ingredients).
 * Falls back to a low-confidence category estimate when composition is missing.
 * Does not use marketing claims (organic, recyclable, sustainable, etc.) as primary evidence.
 * @param {object} merged
 */
export function buildEcoScore(merged) {
  const materialResult = scoreMaterials(merged);

  if (materialResult) {
    let score = 50 + materialResult.scoreDelta;
    score = Math.max(0, Math.min(100, Math.round(score)));
    return {
      total: score,
      grade: gradeFromScore(score),
      rationale: [
        {
          text: 'Based on material/ingredient composition only — not product marketing or eco labels. 100 = best materials in our model (e.g. organic cotton / hemp).',
          type: 'neutral',
        },
        ...materialResult.rationale,
      ],
      insufficientData: false,
      estimated: false,
    };
  }

  const categoryResult = scoreCategoryEco(merged);
  if (categoryResult) {
    let score = 50 + categoryResult.scoreDelta;
    score = Math.max(0, Math.min(100, Math.round(score)));
    /** @type {Array<{ text: string, type: string }>} */
    const rationale = [
      {
        text: 'Low-confidence estimate: this listing has no clear material/composition field, so we score by product type instead of materials.',
        type: 'neutral',
      },
      ...categoryResult.rationale,
      {
        text: 'Scale: ~50 = average unknown non-food item. Higher needs better materials (e.g. steel/glass/wood); lower reflects harder-to-recycle parts like lithium batteries.',
        type: 'neutral',
      },
    ];
    return {
      total: score,
      grade: gradeFromScore(score),
      rationale,
      insufficientData: false,
      estimated: true,
      categoryId: categoryResult.categoryId,
    };
  }

  return {
    total: null,
    grade: null,
    rationale: INSUFFICIENT_RATIONALE,
    insufficientData: true,
    estimated: false,
  };
}
