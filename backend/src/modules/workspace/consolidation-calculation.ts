import {
  AcademicOutcome,
  RoundingMode,
} from "@clario/shared-contracts";

import {
  formatTenThousandths,
  parseDecimalToTenThousandths,
} from "./late-penalty-calculation.js";

/**
 * F-58 consolidation arithmetic (FR-202, NFR-DOM, decisions 15/16),
 * Slice 6 Step 6. Exact fixed-point only — no float ever touches a
 * grade.
 *
 * Order of operations (pinned; boundary tests are the contract):
 * 1. Examiner document/defence/total scores combine by ARITHMETIC
 *    MEAN only (decision 15). The mean is carried exactly as an
 *    integer ten-thousandth numerator over the examiner count M
 *    (sum of ten-thousandths / M), so a non-terminating mean such
 *    as 151/3 is never rounded to 4dp before later steps — that
 *    would be the premature rounding AC-F58-02 forbids, and double
 *    rounding can flip a pass/fail boundary.
 * 2. Gross = consolidated examiner total + the student's individual
 *    supervisor score (BR-NEW-02: shared examiner, individual
 *    supervisor), still exact over denominator M.
 * 3. Net = max(0, gross − effective late penalty): the penalty is
 *    deducted before final rounding and the net is floored at zero
 *    (decision 16), including when the penalty exactly cancels or
 *    exceeds the gross.
 * 4. Final rounding per structure, applied once to the exact net:
 *    ROUND_HALF_UP_2DP (half up to hundredths), ROUND_HALF_UP_INTEGER
 *    (half up to whole marks), NONE_EXACT (no rounding for grade /
 *    pass-fail determination; the stored NUMERIC(10,2)
 *    `final_rounded_score` is then the half-up 2dp rendering of the
 *    exact net, a storage-precision rendering only).
 * 5. Letter grade from the bands applied to the final score of
 *    step 4 (band min inclusive, max exclusive, top band max =
 *    total inclusive); PASS iff that final score >= pass mark
 *    (FR-202 step 4). Bands never straddle the pass mark (F-51),
 *    so grade outcome and pass/fail always agree.
 *
 * Stored/wire intermediate values (consolidated components, gross,
 * net_unrounded) are NUMERIC(10,4): each is the exact rational
 * rounded half-up to ten-thousandths for storage/display only.
 * They are never fed back into the calculation. Consequently the
 * stored document + defence means may differ from the stored total
 * mean by 0.0001 when both component means round up.
 */

export interface ConsolidationBand {
  letter_grade: string;
  min_score: string;
  max_score: string;
  outcome: string;
}

export interface ConsolidationCalculationInput {
  /** Submitted examiner document subtotals, NUMERIC(10,4) strings. */
  examinerDocumentScores: string[];
  examinerDefenceScores: string[];
  examinerTotalScores: string[];
  individualSupervisorScore: string;
  effectiveLatePenalty: string;
  passMarkThreshold: string;
  totalMaxMarks: string;
  finalRoundingMode: RoundingMode;
  gradeScaleBands: ConsolidationBand[];
}

export interface ConsolidationCalculation {
  examinerCount: number;
  consolidatedExaminerDocumentScore: string;
  consolidatedExaminerDefenceScore: string;
  consolidatedExaminerTotalScore: string;
  individualSupervisorScore: string;
  grossScore: string;
  effectiveLatePenalty: string;
  netUnroundedScore: string;
  /** NUMERIC(10,2) string. */
  finalRoundedScore: string;
  letterGrade: string;
  academicOutcome: AcademicOutcome;
}

/** Half-up division for non-negative integers: round(n / d). */
function divideRoundHalfUp(numerator: number, denominator: number): number {
  const quotient = Math.floor(numerator / denominator);
  const remainder = numerator - quotient * denominator;
  return remainder * 2 >= denominator ? quotient + 1 : quotient;
}

/** Exact rational (ten-thousandth numerator / M) -> 4dp string. */
function rationalTo4dp(numeratorTt: number, denominator: number): string {
  return formatTenThousandths(
    divideRoundHalfUp(numeratorTt, denominator),
  );
}

function formatHundredths(hundredths: number): string {
  const whole = Math.floor(hundredths / 100);
  const fraction = String(hundredths % 100).padStart(2, "0");
  return `${String(whole)}.${fraction}`;
}

export function calculateConsolidation(
  input: ConsolidationCalculationInput,
): ConsolidationCalculation {
  const m = input.examinerTotalScores.length;
  if (
    m === 0 ||
    input.examinerDocumentScores.length !== m ||
    input.examinerDefenceScores.length !== m
  ) {
    throw new Error(
      "Consolidation requires at least one examiner with document, defence and total scores.",
    );
  }
  const sumTt = (values: string[]): number =>
    values.reduce(
      (sum, value) => sum + parseDecimalToTenThousandths(value),
      0,
    );
  const documentSumTt = sumTt(input.examinerDocumentScores);
  const defenceSumTt = sumTt(input.examinerDefenceScores);
  const totalSumTt = sumTt(input.examinerTotalScores);
  const supervisorTt = parseDecimalToTenThousandths(
    input.individualSupervisorScore,
  );
  const penaltyTt = parseDecimalToTenThousandths(
    input.effectiveLatePenalty,
  );
  const passTt = parseDecimalToTenThousandths(input.passMarkThreshold);
  const totalMaxTt = parseDecimalToTenThousandths(input.totalMaxMarks);

  // Exact gross/net as ten-thousandth numerators over denominator M.
  const grossNumeratorTt = totalSumTt + m * supervisorTt;
  const netNumeratorTt = Math.max(
    0,
    totalSumTt + m * (supervisorTt - penaltyTt),
  );

  // Final score for grade/pass determination, as a ten-thousandth
  // numerator over `finalDenominator` (M only under NONE_EXACT).
  let finalNumeratorTt: number;
  let finalDenominator: number;
  let finalHundredths: number;
  switch (input.finalRoundingMode) {
    case RoundingMode.ROUND_HALF_UP_INTEGER: {
      // Net marks = netNumeratorTt / (M * 10_000); round half up.
      const whole = divideRoundHalfUp(netNumeratorTt, m * 10_000);
      finalNumeratorTt = whole * 10_000;
      finalDenominator = 1;
      finalHundredths = whole * 100;
      break;
    }
    case RoundingMode.NONE_EXACT: {
      finalNumeratorTt = netNumeratorTt;
      finalDenominator = m;
      // Storage rendering only (NUMERIC(10,2) column).
      finalHundredths = divideRoundHalfUp(netNumeratorTt, m * 100);
      break;
    }
    case RoundingMode.ROUND_HALF_UP_2DP:
    default: {
      finalHundredths = divideRoundHalfUp(netNumeratorTt, m * 100);
      finalNumeratorTt = finalHundredths * 100;
      finalDenominator = 1;
      break;
    }
  }

  // Compare finalNumeratorTt/finalDenominator against a 4dp bound
  // without floats: final >= bound  <=>  numerator >= bound * denom.
  const finalAtLeast = (boundTt: number): boolean =>
    finalNumeratorTt >= boundTt * finalDenominator;
  const finalBelow = (boundTt: number): boolean =>
    finalNumeratorTt < boundTt * finalDenominator;

  const bands = [...input.gradeScaleBands].sort(
    (a, b) =>
      parseDecimalToTenThousandths(a.min_score) -
      parseDecimalToTenThousandths(b.min_score),
  );
  const band = bands.find((candidate, index) => {
    const minTt = parseDecimalToTenThousandths(candidate.min_score);
    const maxTt = parseDecimalToTenThousandths(candidate.max_score);
    const isTop = index === bands.length - 1;
    if (!finalAtLeast(minTt)) return false;
    // Max exclusive, except the top band whose max (= total) is
    // inclusive so a perfect score still grades.
    return isTop
      ? finalNumeratorTt <= maxTt * finalDenominator
      : finalBelow(maxTt);
  });
  if (band === undefined) {
    throw new Error(
      "Consolidated final score falls outside every grade band; the assessment structure is invalid.",
    );
  }
  if (finalNumeratorTt > totalMaxTt * finalDenominator) {
    throw new Error(
      "Consolidated final score exceeds the structure total; assessment scores are inconsistent with the structure.",
    );
  }

  return {
    examinerCount: m,
    consolidatedExaminerDocumentScore: rationalTo4dp(documentSumTt, m),
    consolidatedExaminerDefenceScore: rationalTo4dp(defenceSumTt, m),
    consolidatedExaminerTotalScore: rationalTo4dp(totalSumTt, m),
    individualSupervisorScore: formatTenThousandths(supervisorTt),
    grossScore: rationalTo4dp(grossNumeratorTt, m),
    effectiveLatePenalty: formatTenThousandths(penaltyTt),
    netUnroundedScore: rationalTo4dp(netNumeratorTt, m),
    finalRoundedScore: formatHundredths(finalHundredths),
    letterGrade: band.letter_grade,
    academicOutcome: finalAtLeast(passTt)
      ? AcademicOutcome.PASS
      : AcademicOutcome.FAIL,
  };
}
