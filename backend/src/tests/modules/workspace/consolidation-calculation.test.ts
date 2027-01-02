import { RoundingMode } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import { calculateConsolidation } from "../../../modules/workspace/consolidation-calculation.js";

/**
 * F-58 consolidation arithmetic boundaries (FR-202, AC-F58-01/02,
 * NFR-DOM, decisions 15/16): exact rational mean, penalty floor,
 * final rounding modes, band/pass edges, double-rounding trap.
 * Default bands F[0,45) D[45,50) C[50,60) B[60,70) A[70,100],
 * pass mark 45, total 100.
 */

const BANDS = [
  { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: "FAIL" },
  { letter_grade: "D", min_score: "45.0000", max_score: "50.0000", outcome: "PASS" },
  { letter_grade: "C", min_score: "50.0000", max_score: "60.0000", outcome: "PASS" },
  { letter_grade: "B", min_score: "60.0000", max_score: "70.0000", outcome: "PASS" },
  { letter_grade: "A", min_score: "70.0000", max_score: "100.0000", outcome: "PASS" },
];

function calc(input: {
  examiners: [string, string][];
  supervisor: string;
  penalty?: string;
  mode?: RoundingMode;
}) {
  const totals = input.examiners.map(([doc, defence]) => {
    const tt = (v: string) => {
      const [whole, fraction] = v.split(".") as [string, string];
      return Number(whole) * 10_000 + Number(fraction);
    };
    const total = tt(doc) + tt(defence);
    return `${String(Math.floor(total / 10_000))}.${String(total % 10_000).padStart(4, "0")}`;
  });
  return calculateConsolidation({
    examinerDocumentScores: input.examiners.map(([doc]) => doc),
    examinerDefenceScores: input.examiners.map(([, defence]) => defence),
    examinerTotalScores: totals,
    individualSupervisorScore: input.supervisor,
    effectiveLatePenalty: input.penalty ?? "0.0000",
    passMarkThreshold: "45.0000",
    totalMaxMarks: "100.0000",
    finalRoundingMode: input.mode ?? RoundingMode.ROUND_HALF_UP_2DP,
    gradeScaleBands: BANDS,
  });
}

describe("consolidation calculation (F-58)", () => {
  it("AC-F58-01: shared examiner mean + individual supervisor per student", () => {
    const examiners: [string, string][] = [
      ["33.0000", "22.5000"],
      ["35.0000", "25.5000"],
    ];
    const a = calc({ examiners, supervisor: "27.0000" });
    expect(a.consolidatedExaminerDocumentScore).toBe("34.0000");
    expect(a.consolidatedExaminerDefenceScore).toBe("24.0000");
    expect(a.consolidatedExaminerTotalScore).toBe("58.0000");
    expect(a.grossScore).toBe("85.0000");
    expect(a.finalRoundedScore).toBe("85.00");
    expect(a.letterGrade).toBe("A");
    expect(a.academicOutcome).toBe("PASS");
    const b = calc({ examiners, supervisor: "20.0000" });
    expect(b.finalRoundedScore).toBe("78.00");
    expect(b.letterGrade).toBe("A");
  });

  it("AC-F58-02: non-terminating mean retains full precision", () => {
    const result = calc({
      examiners: [
        ["30.0000", "20.0000"],
        ["31.0000", "20.0000"],
        ["30.0000", "20.0000"],
      ],
      supervisor: "25.3300",
    });
    expect(result.consolidatedExaminerTotalScore).toBe("50.3333");
    expect(result.grossScore).toBe("75.6633");
    expect(result.netUnroundedScore).toBe("75.6633");
    expect(result.finalRoundedScore).toBe("75.66");
  });

  it("mean of one examiner is exact; mean of many stays exact", () => {
    const one = calc({
      examiners: [["36.4321", "25.1234"]],
      supervisor: "26.0000",
    });
    expect(one.consolidatedExaminerTotalScore).toBe("61.5555");
    expect(one.finalRoundedScore).toBe("87.56");
    const seven = calc({
      examiners: Array.from({ length: 7 }, () => ["10.0000", "10.0000"] as [string, string]),
      supervisor: "0.0000",
    });
    expect(seven.consolidatedExaminerTotalScore).toBe("20.0000");
    const sevenUneven = calc({
      examiners: [
        ["40.0000", "30.0000"],
        ...Array.from({ length: 6 }, () => ["0.0000", "0.0000"] as [string, string]),
      ],
      supervisor: "30.0000",
    });
    // 70/7 = 10 exactly; gross 40.
    expect(sevenUneven.finalRoundedScore).toBe("40.00");
    expect(sevenUneven.academicOutcome).toBe("FAIL");
  });

  it("2dp half-up boundary x.xx5 rounds up, just below rounds down", () => {
    const at = calc({
      examiners: [["40.4450", "0.0000"]],
      supervisor: "19.0000",
    });
    expect(at.netUnroundedScore).toBe("59.4450");
    expect(at.finalRoundedScore).toBe("59.45");
    const below = calc({
      examiners: [["40.4449", "0.0000"]],
      supervisor: "19.0000",
    });
    expect(below.finalRoundedScore).toBe("59.44");
    const above = calc({
      examiners: [["40.4451", "0.0000"]],
      supervisor: "19.0000",
    });
    expect(above.finalRoundedScore).toBe("59.45");
  });

  it("never double-rounds through the stored 4dp net (pass/fail trap)", () => {
    // Exact net 44.9949666...: direct 2dp = 44.99 FAIL, but the
    // stored 4dp net is 44.9950, which would round to 45.00 PASS
    // if fed back in. Final rounding must use the exact rational.
    const result = calc({
      examiners: [
        ["20.0000", "0.0000"],
        ["20.0000", "0.0000"],
        ["19.9849", "0.0000"],
      ],
      supervisor: "25.0000",
    });
    expect(result.netUnroundedScore).toBe("44.9950");
    expect(result.finalRoundedScore).toBe("44.99");
    expect(result.letterGrade).toBe("F");
    expect(result.academicOutcome).toBe("FAIL");
  });

  it("penalty exactly cancelling gross floors at zero", () => {
    const result = calc({
      examiners: [["30.0000", "0.0000"]],
      supervisor: "20.0000",
      penalty: "50.0000",
    });
    expect(result.grossScore).toBe("50.0000");
    expect(result.netUnroundedScore).toBe("0.0000");
    expect(result.finalRoundedScore).toBe("0.00");
    expect(result.letterGrade).toBe("F");
    expect(result.academicOutcome).toBe("FAIL");
  });

  it("penalty exceeding gross floors at zero, never negative", () => {
    const result = calc({
      examiners: [["30.0000", "0.0000"]],
      supervisor: "20.0000",
      penalty: "75.5000",
    });
    expect(result.netUnroundedScore).toBe("0.0000");
    expect(result.finalRoundedScore).toBe("0.00");
  });

  it("penalty is deducted before final rounding", () => {
    // Gross 59.445 - penalty 0.005 = 59.44 exactly -> 59.44, not
    // round(59.445)=59.45 then deduct.
    const result = calc({
      examiners: [["40.4450", "0.0000"]],
      supervisor: "19.0000",
      penalty: "0.0050",
    });
    expect(result.netUnroundedScore).toBe("59.4400");
    expect(result.finalRoundedScore).toBe("59.44");
  });

  it("band edges: min inclusive, max exclusive, top inclusive", () => {
    const at = (total: string) =>
      calc({ examiners: [[total, "0.0000"]], supervisor: "0.0000" });
    expect(at("45.0000").letterGrade).toBe("D");
    expect(at("45.0000").academicOutcome).toBe("PASS");
    expect(at("44.9900").letterGrade).toBe("F");
    expect(at("44.9900").academicOutcome).toBe("FAIL");
    expect(at("50.0000").letterGrade).toBe("C");
    expect(at("49.9900").letterGrade).toBe("D");
    expect(at("60.0000").letterGrade).toBe("B");
    expect(at("70.0000").letterGrade).toBe("A");
    const perfect = calc({
      examiners: [["40.0000", "30.0000"]],
      supervisor: "30.0000",
    });
    expect(perfect.finalRoundedScore).toBe("100.00");
    expect(perfect.letterGrade).toBe("A");
    expect(at("0.0000").letterGrade).toBe("F");
  });

  it("rounding can carry a score across a band/pass edge", () => {
    const pass = calc({
      examiners: [["44.9950", "0.0000"]],
      supervisor: "0.0000",
    });
    expect(pass.finalRoundedScore).toBe("45.00");
    expect(pass.letterGrade).toBe("D");
    expect(pass.academicOutcome).toBe("PASS");
    const band = calc({
      examiners: [["49.9950", "0.0000"]],
      supervisor: "0.0000",
    });
    expect(band.finalRoundedScore).toBe("50.00");
    expect(band.letterGrade).toBe("C");
    const top = calc({
      examiners: [["39.9950", "30.0000"]],
      supervisor: "0.0000",
    });
    expect(top.finalRoundedScore).toBe("70.00");
    expect(top.letterGrade).toBe("A");
  });

  it("ROUND_HALF_UP_INTEGER rounds half up to whole marks", () => {
    const mode = RoundingMode.ROUND_HALF_UP_INTEGER;
    const at = calc({
      examiners: [["44.5000", "0.0000"]],
      supervisor: "0.0000",
      mode,
    });
    expect(at.finalRoundedScore).toBe("45.00");
    expect(at.academicOutcome).toBe("PASS");
    expect(at.letterGrade).toBe("D");
    const below = calc({
      examiners: [["44.4999", "0.0000"]],
      supervisor: "0.0000",
      mode,
    });
    expect(below.finalRoundedScore).toBe("44.00");
    expect(below.academicOutcome).toBe("FAIL");
    const band = calc({
      examiners: [["59.5000", "0.0000"]],
      supervisor: "0.0000",
      mode,
    });
    expect(band.finalRoundedScore).toBe("60.00");
    expect(band.letterGrade).toBe("B");
  });

  it("NONE_EXACT grades on the exact net, final is a 2dp rendering", () => {
    const mode = RoundingMode.NONE_EXACT;
    const below = calc({
      examiners: [["44.9999", "0.0000"]],
      supervisor: "0.0000",
      mode,
    });
    expect(below.finalRoundedScore).toBe("45.00");
    expect(below.letterGrade).toBe("F");
    expect(below.academicOutcome).toBe("FAIL");
    const at = calc({
      examiners: [["45.0000", "0.0000"]],
      supervisor: "0.0000",
      mode,
    });
    expect(at.letterGrade).toBe("D");
    expect(at.academicOutcome).toBe("PASS");
    const bandBelow = calc({
      examiners: [["49.9999", "0.0000"]],
      supervisor: "0.0000",
      mode,
    });
    expect(bandBelow.letterGrade).toBe("D");
  });

  it("stored component means may differ from stored total by 0.0001", () => {
    const result = calc({
      examiners: [
        ["0.0001", "0.0001"],
        ["0.0000", "0.0000"],
      ],
      supervisor: "0.0000",
    });
    expect(result.consolidatedExaminerDocumentScore).toBe("0.0001");
    expect(result.consolidatedExaminerDefenceScore).toBe("0.0001");
    expect(result.consolidatedExaminerTotalScore).toBe("0.0001");
    expect(result.finalRoundedScore).toBe("0.00");
  });

  it("rejects zero examiners and scores above the structure total", () => {
    expect(() =>
      calculateConsolidation({
        examinerDocumentScores: [],
        examinerDefenceScores: [],
        examinerTotalScores: [],
        individualSupervisorScore: "0.0000",
        effectiveLatePenalty: "0.0000",
        passMarkThreshold: "45.0000",
        totalMaxMarks: "100.0000",
        finalRoundingMode: RoundingMode.ROUND_HALF_UP_2DP,
        gradeScaleBands: BANDS,
      }),
    ).toThrow();
    expect(() =>
      calc({
        examiners: [["40.0000", "30.0000"]],
        supervisor: "31.0000",
      }),
    ).toThrow();
  });
});
