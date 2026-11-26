/**
 * 100-Student × 100-Question Realistic OMR Paper Scan & Cohort Grading Benchmark
 *
 * Total optical decisions verified per engine:
 *  - 100 Students × 6 Roll digits         =   600 ID columns (6,000 bubbles)
 *  - 100 Students × 10 Registration digits= 1,000 ID columns (10,000 bubbles)
 *  - 100 Students × 1 Set Code (A/B/C/D)  =   100 Set blocks (400 bubbles)
 *  - 100 Students × 100 MCQ Questions     =10,000 Questions  (40,000 bubbles)
 *  -------------------------------------------------------------------------
 *  TOTAL PER ENGINE                       =11,700 Fields     (56,400 bubbles!)
 *
 * Tests BOTH OMRView (`src/core/omrEngine.ts`) AND digital_school (`lib/omr/omrEngine.ts`)!
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import pkg from 'canvas';
const { Canvas, Image } = pkg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
(global as any).__dirname = __dirname;
(global as any).document = { createElement: () => new Canvas(1, 1) };
(global as any).HTMLCanvasElement = Canvas;
(global as any).HTMLImageElement = Image;

import cv from '@techstark/opencv-js';
(global as any).cv = cv;

import { processOMR as processOMRView, renderMatToCanvas } from './src/core/omrEngine';
import { parseTemplate } from './src/core/templateParser';
import { EvaluationEngine } from './src/core/evaluationEngine';
import { AnalyticsEngine } from './src/core/analyticsEngine';
import type { Template, EvaluationConfig, StudentScoreCard } from './src/types/omr';

// Also import digital_school's OMR engine directly to prove both repos scan identically!
import { processOMR as processDigitalSchool } from '../digital_school/digital_school/lib/omr/omrEngine';

const PAGE_W = 1240;
const PAGE_H = 1754;
const BUBBLE_SIZE = 20;

// 100-Question Official A4 Template (6-digit Roll, 10-digit Reg, Set A-D, 4x25 = 100 MCQs)
const COHORT_100Q_TEMPLATE: Template = {
  pageDimensions: [PAGE_W, PAGE_H],
  bubbleDimensions: [BUBBLE_SIZE, BUBBLE_SIZE],
  preProcessors: [{ name: 'CropOnMarkers' }],
  customLabels: {
    Roll: ['roll1..6'],
    Registration: ['reg1..10'],
    Set: ['Set'],
  },
  fieldBlocks: {
    Roll: {
      origin: [110, 210],
      bubblesGap: 28,
      labelsGap: 32,
      fieldType: 'QTYPE_INT',
      direction: 'vertical',
      fieldLabels: ['roll1..6'],
      section: 'Roll Number',
    },
    Registration: {
      origin: [350, 210],
      bubblesGap: 28,
      labelsGap: 32,
      fieldType: 'QTYPE_INT',
      direction: 'vertical',
      fieldLabels: ['reg1..10'],
      section: 'Registration Number',
    },
    SetCode: {
      origin: [740, 240],
      bubblesGap: 38,
      labelsGap: 0,
      bubbleValues: ['A', 'B', 'C', 'D'],
      direction: 'horizontal',
      fieldLabels: ['Set'],
      section: 'Set Code',
    },
    Col1: {
      origin: [95, 590],
      bubblesGap: 34,
      labelsGap: 41,
      fieldType: 'QTYPE_MCQ4',
      direction: 'horizontal',
      fieldLabels: ['q1..25'],
      bubbleValues: ['A', 'B', 'C', 'D'],
      section: 'Physics (Q1-25)',
    },
    Col2: {
      origin: [375, 590],
      bubblesGap: 34,
      labelsGap: 41,
      fieldType: 'QTYPE_MCQ4',
      direction: 'horizontal',
      fieldLabels: ['q26..50'],
      bubbleValues: ['A', 'B', 'C', 'D'],
      section: 'Chemistry (Q26-50)',
    },
    Col3: {
      origin: [655, 590],
      bubblesGap: 34,
      labelsGap: 41,
      fieldType: 'QTYPE_MCQ4',
      direction: 'horizontal',
      fieldLabels: ['q51..75'],
      bubbleValues: ['A', 'B', 'C', 'D'],
      section: 'Mathematics (Q51-75)',
    },
    Col4: {
      origin: [935, 590],
      bubblesGap: 34,
      labelsGap: 41,
      fieldType: 'QTYPE_MCQ4',
      direction: 'horizontal',
      fieldLabels: ['q76..100'],
      bubbleValues: ['A', 'B', 'C', 'D'],
      section: 'Biology (Q76-100)',
    },
  },
};

// Deterministic PRNG for reproducible 100-student cohort
function makeRng(seed: number) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

interface GroundTruthStudent {
  index: number;
  roll: string;
  reg: string;
  set: 'A' | 'B' | 'C' | 'D';
  condition: string;
  expectedAnswers: Record<string, string[]>; // e.g. q1: ['B'], or [] if blank, or ['A','C'] if double-marked
  expectedScore: number;
}

function matToCanvas(mat: any): any {
  const c = new Canvas(mat.cols, mat.rows);
  renderMatToCanvas(cv, mat, c as any);
  return c;
}

/**
 * Renders a realistic printed A4 OMR paper with printed rings, internal letters/digits,
 * corner fiducial markers, header banner, section borders, and realistic hand-shaded ink marks,
 * followed by physical camera/lighting/blur/desk/rotation degradations!
 */
function renderRealisticStudentPaper(
  student: GroundTruthStudent,
  bubbles: ReturnType<typeof parseTemplate>['bubbles'],
  rng: () => number
): any {
  const c = new Canvas(PAGE_W, PAGE_H);
  const ctx = c.getContext('2d');

  // 1. Paper stock (slightly warm off-white A4 paper)
  ctx.fillStyle = '#fcfcfb';
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);

  // Choose form ink theme (Magenta pink for odd students, Classic black/slate for even)
  const formColor = student.index % 2 === 1 ? '#d63384' : '#334155';

  // 2. 4 Corner Optical Fiducial Squares (inset = 36px, size = 28x28 -> center at (50, 50), etc.)
  // Wait: alignDocument maps marker centers to proportional inset! Let's place fiducial centers at
  // (48, 48), (PAGE_W - 48, 48), (48, PAGE_H - 48), (PAGE_W - 48, PAGE_H - 48) so marginRatio = 48/1240 = 0.0387
  // and dstTri maps them RIGHT BACK to (48, 48)! Exact 1:1 projective identity!
  const mHalf = 14;
  const mx1 = 48, mx2 = PAGE_W - 48;
  const my1 = 48, my2 = PAGE_H - 48;
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(mx1 - mHalf, my1 - mHalf, mHalf * 2, mHalf * 2);
  ctx.fillRect(mx2 - mHalf, my1 - mHalf, mHalf * 2, mHalf * 2);
  ctx.fillRect(mx1 - mHalf, my2 - mHalf, mHalf * 2, mHalf * 2);
  ctx.fillRect(mx2 - mHalf, my2 - mHalf, mHalf * 2, mHalf * 2);

  // 3. Header Banner & Section Frames
  ctx.strokeStyle = formColor;
  ctx.lineWidth = 2;
  ctx.strokeRect(75, 80, PAGE_W - 150, 88);
  ctx.fillStyle = formColor;
  ctx.font = 'bold 26px sans-serif';
  ctx.fillText('NATIONAL ADMISSION & BOARD OMR EXAMINATION - 100 QUESTIONS', 180, 122);
  ctx.font = '16px sans-serif';
  ctx.fillText(`Candidate Sheet #${student.index}  |  Roll: ${student.roll}  |  Set: ${student.set}`, 390, 150);

  // Section boxes around Roll, Reg, Set, and 4 MCQ Columns
  ctx.lineWidth = 1.4;
  ctx.strokeRect(92, 185, 215, 315);
  ctx.strokeRect(332, 185, 345, 315);
  ctx.strokeRect(715, 185, 445, 120);
  ctx.strokeRect(75, 555, PAGE_W - 150, 1105);

  // 4. Draw all 564 Printed Bubbles (outer ring + internal printed label)
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '11px sans-serif';
  for (const b of bubbles) {
    const cx = b.x + BUBBLE_SIZE / 2;
    const cy = b.y + BUBBLE_SIZE / 2;
    ctx.strokeStyle = formColor;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.arc(cx, cy, BUBBLE_SIZE / 2 - 1, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = formColor;
    ctx.fillText(b.value, cx, cy + 0.5);
  }

  // Helper to shade a bubble like a human hand (slight jitter + realistic pen/pencil tone)
  const shadeBubble = (bx: number, by: number, darkness: number = 28) => {
    const jx = (rng() - 0.5) * 1.6;
    const jy = (rng() - 0.5) * 1.6;
    const cx = bx + BUBBLE_SIZE / 2 + jx;
    const cy = by + BUBBLE_SIZE / 2 + jy;
    const tone = Math.round(darkness + rng() * 22);
    ctx.fillStyle = `rgb(${tone}, ${tone}, ${tone + 4})`;
    ctx.beginPath();
    ctx.arc(cx, cy, BUBBLE_SIZE * 0.44, 0, Math.PI * 2);
    ctx.fill();
  };

  // 5. Fill Roll (6 digits), Registration (10 digits), Set Code, and 100 MCQs
  const bubbleMap = new Map<string, { x: number; y: number }>();
  for (const b of bubbles) {
    bubbleMap.set(`${b.label}:${b.value}`, { x: b.x, y: b.y });
  }

  for (let i = 0; i < 6; i++) {
    const pos = bubbleMap.get(`roll${i + 1}:${student.roll[i]}`);
    if (pos) shadeBubble(pos.x, pos.y, 24);
  }
  for (let i = 0; i < 10; i++) {
    const pos = bubbleMap.get(`reg${i + 1}:${student.reg[i]}`);
    if (pos) shadeBubble(pos.x, pos.y, 24);
  }
  const setPos = bubbleMap.get(`Set:${student.set}`);
  if (setPos) shadeBubble(setPos.x, setPos.y, 22);

  for (let q = 1; q <= 100; q++) {
    const qKey = `q${q}`;
    const markedList = student.expectedAnswers[qKey] || [];
    const baseDark = student.condition === 'Low-Light Pencil + Grain' ? 58 : 26;
    for (const opt of markedList) {
      const pos = bubbleMap.get(`${qKey}:${opt}`);
      if (pos) shadeBubble(pos.x, pos.y, baseDark);
    }
  }

  // Optional erasure smudge on Students 96 & 97 (erased wrong option on q10 before marking right option)
  if (student.index === 96 || student.index === 97) {
    const markedOpt = student.expectedAnswers['q10']?.[0] || 'A';
    const wrongOpt = markedOpt === 'D' ? 'C' : 'D';
    const smudgePos = bubbleMap.get(`q10:${wrongOpt}`);
    if (smudgePos) {
      ctx.fillStyle = 'rgba(145, 145, 145, 0.48)';
      ctx.fillRect(smudgePos.x + 3, smudgePos.y + 6, 14, 4);
      ctx.fillRect(smudgePos.x + 5, smudgePos.y + 11, 11, 3);
    }
  }

  // 6. Apply Real-World Camera / Environment Augmentations by Student Cohort Group
  if (student.condition === 'Fuzzy Out-of-Focus') {
    const src = cv.imread(c);
    const dst = new cv.Mat();
    cv.GaussianBlur(src, dst, new cv.Size(7, 7), 2.4);
    const out = matToCanvas(dst);
    src.delete();
    dst.delete();
    return out;
  }

  if (student.condition === 'Shadow + Flash Glare') {
    const imgData = ctx.getImageData(0, 0, PAGE_W, PAGE_H);
    const d = imgData.data;
    for (let y = 0; y < PAGE_H; y++) {
      for (let x = 0; x < PAGE_W; x++) {
        const grad = 0.42 + 0.72 * ((x / PAGE_W) * 0.6 + (y / PAGE_H) * 0.4);
        const distHot = Math.hypot((x - PAGE_W * 0.65) / PAGE_W, (y - PAGE_H * 0.28) / PAGE_H);
        const glare = Math.max(0, 1 - distHot * 3.8) * 38;
        const idx = (y * PAGE_W + x) * 4;
        d[idx] = Math.min(255, Math.max(0, d[idx] * grad + glare));
        d[idx + 1] = Math.min(255, Math.max(0, d[idx + 1] * grad + glare));
        d[idx + 2] = Math.min(255, Math.max(0, d[idx + 2] * grad + glare));
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return c;
  }

  if (student.condition === 'Low-Light Pencil + Grain') {
    const imgData = ctx.getImageData(0, 0, PAGE_W, PAGE_H);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const noise = (rng() + rng() - 1.0) * 26;
      for (let ch = 0; ch < 3; ch++) {
        d[i + ch] = Math.min(255, Math.max(0, d[i + ch] * 0.68 + 22 + noise));
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return c;
  }

  if (student.condition === 'Tilted Desk Photo') {
    const src = cv.imread(c);
    const outW = Math.round(PAGE_W * 1.22);
    const outH = Math.round(PAGE_H * 1.22);
    const dst = new cv.Mat(outH, outW, src.type(), new cv.Scalar(44, 36, 30, 255));
    const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, PAGE_W - 1, 0, PAGE_W - 1, PAGE_H - 1, 0, PAGE_H - 1]);
    const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [
      outW * 0.12, outH * 0.09,
      outW * 0.89, outH * 0.12,
      outW * 0.87, outH * 0.91,
      outW * 0.09, outH * 0.88,
    ]);
    const M = cv.getPerspectiveTransform(srcTri, dstTri);
    cv.warpPerspective(src, dst, M, new cv.Size(outW, outH), cv.INTER_LINEAR, cv.BORDER_TRANSPARENT);
    const out = matToCanvas(dst);
    src.delete();
    dst.delete();
    srcTri.delete();
    dstTri.delete();
    M.delete();
    return out;
  }

  if (student.condition === 'Rotated 90° Landscape') {
    const src = cv.imread(c);
    const dst = new cv.Mat();
    cv.rotate(src, dst, cv.ROTATE_90_COUNTERCLOCKWISE);
    const out = matToCanvas(dst);
    src.delete();
    dst.delete();
    return out;
  }

  return c;
}

async function runBenchmark() {
  console.log('================================================================================');
  console.log('100-STUDENT × 100-QUESTION REALISTIC PAPER COHORT SCAN & GRADING BENCHMARK');
  console.log('================================================================================\n');

  const rng = makeRng(20261127);
  const { bubbles } = parseTemplate(COHORT_100Q_TEMPLATE);
  const options: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];

  // Build 4 Set Answer Keys (Set A, B, C, D) — 100 questions each
  const multiSetKeys: Record<string, Record<string, string>> = { A: {}, B: {}, C: {}, D: {} };
  for (const s of options) {
    for (let q = 1; q <= 100; q++) {
      multiSetKeys[s][`q${q}`] = options[(q * 3 + options.indexOf(s)) % 4];
    }
  }

  const evalConfig: EvaluationConfig = {
    examName: 'National Medical & University Model Exam (100 Students × 100 MCQs)',
    examCode: 'OMR-100x100',
    totalMarks: 100,
    rollNumberField: 'Roll',
    setNameField: 'Set',
    answerKey: multiSetKeys['A'],
    multiSetAnswerKeys: multiSetKeys,
    markingSchemes: {
      default: { correct: 1.0, incorrect: -0.25, unmarked: 0, bonus: 1.0 },
    },
    sections: {
      Physics: { questions: Array.from({ length: 25 }, (_, i) => `q${i + 1}`), markingScheme: 'default' },
      Chemistry: { questions: Array.from({ length: 25 }, (_, i) => `q${i + 26}`), markingScheme: 'default' },
      Mathematics: { questions: Array.from({ length: 25 }, (_, i) => `q${i + 51}`), markingScheme: 'default' },
      Biology: { questions: Array.from({ length: 25 }, (_, i) => `q${i + 76}`), markingScheme: 'default' },
    },
  };

  // Generate 100 Students with ground-truth Roll, Reg, Set, Answers, and exact Expected Score
  const students: GroundTruthStudent[] = [];
  for (let idx = 1; idx <= 100; idx++) {
    const roll = String(260000 + idx); // 260001..260100 (6 digits)
    const reg = `191208${String(idx).padStart(4, '0')}`; // 10 digits
    const set = options[(idx - 1) % 4];
    const key = multiSetKeys[set];

    let condition = 'Clean Flatbed / Bright Scan';
    if (idx >= 26 && idx <= 45) condition = 'Fuzzy Out-of-Focus';
    else if (idx >= 46 && idx <= 65) condition = 'Shadow + Flash Glare';
    else if (idx >= 66 && idx <= 80) condition = 'Low-Light Pencil + Grain';
    else if (idx >= 81 && idx <= 90) condition = 'Tilted Desk Photo';
    else if (idx >= 91 && idx <= 95) condition = 'Rotated 90° Landscape';
    else if (idx >= 96 && idx <= 97) condition = 'Incomplete Erasure Anomaly';
    else if (idx >= 98 && idx <= 100) condition = 'Double-Mark Anomaly';

    // Skill level from 0.40 to 0.96 across the cohort
    const skill = 0.40 + ((idx * 37) % 57) / 100;
    const expectedAnswers: Record<string, string[]> = {};
    let expectedScore = 0;

    for (let q = 1; q <= 100; q++) {
      const qKey = `q${q}`;
      const correctOpt = key[qKey];

      // Deliberate double-mark on q5 for students 98, 99, 100
      if (idx >= 98 && q === 5) {
        const secondOpt = correctOpt === 'A' ? 'B' : 'A';
        expectedAnswers[qKey] = [correctOpt, secondOpt];
        expectedScore -= 0.25; // Multi-mark receives incorrect penalty (-0.25)
        continue;
      }

      const r = rng();
      if (r < 0.05) {
        // 5% unanswered
        expectedAnswers[qKey] = [];
      } else if (r < 0.05 + skill * 0.95) {
        expectedAnswers[qKey] = [correctOpt];
        expectedScore += 1.0;
      } else {
        const wrongOpts = options.filter((o) => o !== correctOpt);
        const picked = wrongOpts[Math.floor(rng() * wrongOpts.length)];
        expectedAnswers[qKey] = [picked];
        expectedScore -= 0.25;
      }
    }

    students.push({
      index: idx,
      roll,
      reg,
      set,
      condition,
      expectedAnswers,
      expectedScore: parseFloat(expectedScore.toFixed(2)),
    });
  }

  console.log(`Generated 100 realistic student sheets × 100 questions (56,400 total bubbles).`);
  console.log(`Scanning & grading all 100 papers through BOTH OMRView & digital_school...\n`);

  const evalEngine = new EvaluationEngine(evalConfig);

  let omrViewRollOk = 0, omrViewRegOk = 0, omrViewSetOk = 0, omrViewMcqOk = 0, omrViewScoreExact = 0;
  let digiRollOk = 0, digiRegOk = 0, digiSetOk = 0, digiMcqOk = 0, digiScoreExact = 0;
  let omrViewTotalMs = 0, digiTotalMs = 0;

  const conditionStats: Record<string, { count: number; mcqOk: number; mcqTotal: number; scoreExact: number }> = {};
  const scoreCards: StudentScoreCard[] = [];
  const sampleMismatches: string[] = [];

  for (const st of students) {
    if (!conditionStats[st.condition]) {
      conditionStats[st.condition] = { count: 0, mcqOk: 0, mcqTotal: 0, scoreExact: 0 };
    }
    conditionStats[st.condition].count++;
    conditionStats[st.condition].mcqTotal += 100;

    const sheetCanvas = renderRealisticStudentPaper(st, bubbles, rng);

    // --- 1. Run OMRView Engine ---
    const t0 = performance.now();
    const resView = await processOMRView(
      sheetCanvas,
      COHORT_100Q_TEMPLATE,
      bubbles,
      undefined,
      `student_${st.roll}.jpg`,
      { generateCanvases: false }
    );
    omrViewTotalMs += performance.now() - t0;

    const cardView = evalEngine.evaluateCandidate(
      resView.sheetId,
      `student_${st.roll}.jpg`,
      resView.responses,
      resView.concatenatedResponses,
      resView.flags
    );
    scoreCards.push(cardView);

    // --- 2. Run digital_school Engine ---
    const t1 = performance.now();
    const resDigi = await processDigitalSchool(
      sheetCanvas,
      COHORT_100Q_TEMPLATE as any,
      bubbles as any,
      undefined,
      `student_${st.roll}.jpg`,
      { generateCanvases: false }
    );
    digiTotalMs += performance.now() - t1;

    const cardDigi = evalEngine.evaluateCandidate(
      resDigi.sheetId,
      `student_${st.roll}.jpg`,
      resDigi.responses,
      resDigi.concatenatedResponses,
      resDigi.flags
    );

    // Verify OMRView accuracy
    if (cardView.rollNumber === st.roll) omrViewRollOk++;
    else sampleMismatches.push(`[OMRView S#${st.index} ${st.condition}] Roll expected=${st.roll} got=${cardView.rollNumber}`);

    if (cardView.registrationNo === st.reg) omrViewRegOk++;
    else sampleMismatches.push(`[OMRView S#${st.index} ${st.condition}] Reg expected=${st.reg} got=${cardView.registrationNo}`);

    if (cardView.examSet === st.set) omrViewSetOk++;
    else sampleMismatches.push(`[OMRView S#${st.index} ${st.condition}] Set expected=${st.set} got=${cardView.examSet}`);

    for (let q = 1; q <= 100; q++) {
      const qKey = `q${q}`;
      const exp = [...(st.expectedAnswers[qKey] || [])].sort().join('/');
      const got = [...(resView.responses[qKey] || [])].sort().join('/');
      if (exp === got) {
        omrViewMcqOk++;
        conditionStats[st.condition].mcqOk++;
      } else if (sampleMismatches.length < 15) {
        sampleMismatches.push(`[OMRView S#${st.index} ${st.condition} ${qKey}] expected=${exp || 'BLANK'} got=${got || 'BLANK'}`);
      }
    }

    if (Math.abs(cardView.totalScore - st.expectedScore) < 1e-6) {
      omrViewScoreExact++;
      conditionStats[st.condition].scoreExact++;
    }

    // Verify digital_school accuracy
    if (cardDigi.rollNumber === st.roll) digiRollOk++;
    if (cardDigi.registrationNo === st.reg) digiRegOk++;
    if (cardDigi.examSet === st.set) digiSetOk++;
    for (let q = 1; q <= 100; q++) {
      const qKey = `q${q}`;
      const exp = [...(st.expectedAnswers[qKey] || [])].sort().join('/');
      const got = [...(resDigi.responses[qKey] || [])].sort().join('/');
      if (exp === got) digiMcqOk++;
    }
    if (Math.abs(cardDigi.totalScore - st.expectedScore) < 1e-6) digiScoreExact++;

    // Release canvas bitmap memory
    sheetCanvas.width = 0;
    sheetCanvas.height = 0;

    if (st.index % 25 === 0) {
      console.log(`  ...Scanned ${st.index}/100 student sheets (OMRView avg ${(omrViewTotalMs / st.index).toFixed(0)}ms, digital_school avg ${(digiTotalMs / st.index).toFixed(0)}ms)`);
    }
  }

  // Rank Cohort & Compute Psychometrics
  const ranked = EvaluationEngine.rankCohort(scoreCards);
  const psych = AnalyticsEngine.computePsychometrics(ranked);

  console.log('--- PER-CONDITION BREAKDOWN (100 Students × 100 Questions) ---');
  for (const [cond, st] of Object.entries(conditionStats)) {
    const pct = ((st.mcqOk / st.mcqTotal) * 100).toFixed(2);
    console.log(
      `  • ${cond.padEnd(28)} | Sheets: ${String(st.count).padStart(2)} | MCQs: ${String(st.mcqOk).padStart(4)}/${String(st.mcqTotal).padStart(4)} (${pct}%) | Exact Scorecards: ${st.scoreExact}/${st.count}`
    );
  }

  console.log('\n--- ENGINE-BY-ENGINE RESULTS (10,000 MCQs + 100 Rolls + 100 Regs + 100 Sets) ---');
  console.log(
    `  [OMRView v3]        Roll: ${omrViewRollOk}/100 | Reg: ${omrViewRegOk}/100 | Set: ${omrViewSetOk}/100 | MCQs: ${omrViewMcqOk}/10000 (${((omrViewMcqOk / 10000) * 100).toFixed(3)}%) | Exact Final Scores: ${omrViewScoreExact}/100 | Avg Speed: ${(omrViewTotalMs / 100).toFixed(1)} ms/sheet`
  );
  console.log(
    `  [digital_school v3] Roll: ${digiRollOk}/100 | Reg: ${digiRegOk}/100 | Set: ${digiSetOk}/100 | MCQs: ${digiMcqOk}/10000 (${((digiMcqOk / 10000) * 100).toFixed(3)}%) | Exact Final Scores: ${digiScoreExact}/100 | Avg Speed: ${(digiTotalMs / 100).toFixed(1)} ms/sheet`
  );

  console.log('\n--- COHORT RANKING & PSYCHOMETRICS SUMMARY ---');
  console.log(`  Top #1 Student:  Roll ${ranked[0].rollNumber} (Set ${ranked[0].examSet}) => ${ranked[0].totalScore}/100 (${ranked[0].percentile}th percentile)`);
  console.log(`  Top #2 Student:  Roll ${ranked[1].rollNumber} (Set ${ranked[1].examSet}) => ${ranked[1].totalScore}/100`);
  console.log(`  Top #3 Student:  Roll ${ranked[2].rollNumber} (Set ${ranked[2].examSet}) => ${ranked[2].totalScore}/100`);
  console.log(`  Cohort Mean:     ${psych.averageScore.toFixed(2)} | Median: ${psych.medianScore.toFixed(2)} | StdDev: ${psych.standardDeviation.toFixed(2)} | Pass Rate: ${psych.passPercentage.toFixed(1)}%`);
  console.log(`  QC Flagged Sheets (Multi-mark / Erasure / Blur audit): ${ranked.filter((c) => c.needsReview).length}`);

  if (sampleMismatches.length > 0) {
    console.log('\nSample Mismatches:', sampleMismatches);
  }
  console.log('\n================================================================================');
}

if (typeof (cv as any).Mat === 'function') {
  runBenchmark();
} else if (typeof (cv as any).then === 'function') {
  (cv as any).then((mod: any) => {
    try { delete mod.then; } catch {}
    (global as any).cv = mod;
    runBenchmark();
  });
} else {
  cv.onRuntimeInitialized = () => runBenchmark();
}
