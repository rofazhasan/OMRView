/**
 * Comprehensive OMR v3 Stress & Augmentation Benchmark
 *
 * Tests Roll, Registration, Subject Code, Set Code, and all 50/100 MCQ bubbles under:
 *  - Clean real sheets
 *  - Heavy Gaussian blur (fuzzy out-of-focus)
 *  - Directional motion blur (hand shake)
 *  - Harsh shadow gradient + flash glare
 *  - Low-light high-ISO noise + low contrast
 *  - Tilted perspective phone photo on dark desk
 *  - 90-deg landscape phone photo of portrait sheet
 *  - Double-marks, incomplete erasures, faint pencil marks, and blank fields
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

import { processOMR, renderMatToCanvas } from './src/core/omrEngine';
import { PRESET_TEMPLATES } from './src/data/presetTemplates';
import { parseTemplate } from './src/core/templateParser';

function loadCanvas(filePath: string): any {
  const img = new Image();
  img.src = fs.readFileSync(filePath);
  const c = new Canvas(img.width, img.height);
  c.getContext('2d').drawImage(img, 0, 0);
  return c;
}

function matToCanvas(mat: any): any {
  const c = new Canvas(mat.cols, mat.rows);
  renderMatToCanvas(cv, mat, c as any);
  return c;
}

function applyGaussianBlur(srcCanvas: any, ksize: number, sigma: number): any {
  const src = cv.imread(srcCanvas);
  const dst = new cv.Mat();
  cv.GaussianBlur(src, dst, new cv.Size(ksize, ksize), sigma);
  const out = matToCanvas(dst);
  src.delete();
  dst.delete();
  return out;
}

function applyMotionBlur(srcCanvas: any, len: number): any {
  const src = cv.imread(srcCanvas);
  const kernel = cv.Mat.zeros(len, len, cv.CV_32F);
  const mid = Math.floor(len / 2);
  for (let i = 0; i < len; i++) {
    kernel.floatPtr(mid, i)[0] = 1.0 / len;
  }
  const dst = new cv.Mat();
  cv.filter2D(src, dst, -1, kernel);
  const out = matToCanvas(dst);
  src.delete();
  kernel.delete();
  dst.delete();
  return out;
}

function applyShadowAndGlare(srcCanvas: any): any {
  const c = new Canvas(srcCanvas.width, srcCanvas.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(srcCanvas, 0, 0);
  const imgData = ctx.getImageData(0, 0, c.width, c.height);
  const d = imgData.data;
  const w = c.width;
  const h = c.height;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // Diagonal harsh shadow from 0.38x to 1.15x + circular flash hotspot
      const grad = 0.38 + 0.77 * ((x / w) * 0.65 + (y / h) * 0.35);
      const distHot = Math.hypot((x - w * 0.7) / w, (y - h * 0.3) / h);
      const glare = Math.max(0, 1 - distHot * 3.5) * 45;
      const idx = (y * w + x) * 4;
      d[idx] = Math.min(255, Math.max(0, d[idx] * grad + glare));
      d[idx + 1] = Math.min(255, Math.max(0, d[idx + 1] * grad + glare));
      d[idx + 2] = Math.min(255, Math.max(0, d[idx + 2] * grad + glare));
    }
  }
  ctx.putImageData(imgData, 0, 0);
  return c;
}

function applyLowLightNoise(srcCanvas: any): any {
  const c = new Canvas(srcCanvas.width, srcCanvas.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(srcCanvas, 0, 0);
  const imgData = ctx.getImageData(0, 0, c.width, c.height);
  const d = imgData.data;
  let seed = 1337;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let i = 0; i < d.length; i += 4) {
    const noise = (rand() + rand() + rand() - 1.5) * 38;
    // Compress contrast & darken
    for (let ch = 0; ch < 3; ch++) {
      const v = d[i + ch] * 0.58 + 30 + noise;
      d[i + ch] = Math.min(255, Math.max(0, v));
    }
  }
  ctx.putImageData(imgData, 0, 0);
  return c;
}

function applyDeskPerspective(srcCanvas: any): any {
  const src = cv.imread(srcCanvas);
  const w = src.cols;
  const h = src.rows;
  const outW = Math.round(w * 1.24);
  const outH = Math.round(h * 1.24);
  // Dark wooden desk background
  const dst = new cv.Mat(outH, outW, src.type(), new cv.Scalar(48, 38, 32, 255));

  const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w - 1, 0, w - 1, h - 1, 0, h - 1]);
  // Keystone + 6 deg rotation on desk
  const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [
    outW * 0.14, outH * 0.10,
    outW * 0.90, outH * 0.14,
    outW * 0.86, outH * 0.91,
    outW * 0.09, outH * 0.87,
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

function applyRotate90(srcCanvas: any): any {
  const src = cv.imread(srcCanvas);
  const dst = new cv.Mat();
  cv.rotate(src, dst, cv.ROTATE_90_COUNTERCLOCKWISE);
  const out = matToCanvas(dst);
  src.delete();
  dst.delete();
  return out;
}

function applyAmbiguousEdits(srcCanvas: any, bubbles: any[]): any {
  const c = new Canvas(srcCanvas.width, srcCanvas.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(srcCanvas, 0, 0);

  // 1. Double-mark q1 (originally marked 'ক', also fill 'খ' solidly)
  const q1B = bubbles.find((b) => b.label === 'q1' && b.value === 'খ');
  if (q1B) {
    ctx.fillStyle = '#141414';
    ctx.beginPath();
    ctx.arc(q1B.x + 11, q1B.y + 11, 8, 0, Math.PI * 2);
    ctx.fill();
  }

  // 2. Incomplete erasure smudge on q2 (add noisy faint smudge on 'ঘ')
  const q2D = bubbles.find((b) => b.label === 'q2' && b.value === 'ঘ');
  if (q2D) {
    ctx.fillStyle = 'rgba(135, 135, 135, 0.55)';
    ctx.fillRect(q2D.x + 4, q2D.y + 6, 13, 4);
    ctx.fillRect(q2D.x + 6, q2D.y + 12, 10, 3);
  }

  // 3. Double-mark roll1 (originally '1', also fill '5' solidly)
  const roll1_5 = bubbles.find((b) => b.label === 'roll1' && b.value === '5');
  if (roll1_5) {
    ctx.fillStyle = '#151515';
    ctx.beginPath();
    ctx.arc(roll1_5.x + 11, roll1_5.y + 11, 8, 0, Math.PI * 2);
    ctx.fill();
  }

  return c;
}

function compareAnswers(
  truth: Record<string, string[]>,
  actual: Record<string, string[]>,
  keys: string[]
): { exact: number; total: number; mismatches: string[] } {
  let exact = 0;
  const mismatches: string[] = [];
  for (const k of keys) {
    const t = (truth[k] || []).join('/');
    const a = (actual[k] || []).join('/');
    if (t === a) exact++;
    else mismatches.push(`${k}: expected=${t || 'BLANK'} got=${a || 'BLANK'}`);
  }
  return { exact, total: keys.length, mismatches };
}

cv.onRuntimeInitialized = async () => {
  console.log('========================================================================');
  console.log('OMR v3 PRODUCTION STRESS & AUGMENTATION BENCHMARK');
  console.log('========================================================================\n');

  const samplesDir = path.join(__dirname, 'public/samples');
  const hscPreset = PRESET_TEMPLATES.find((p) => p.id === 'bangladesh_board_hsc')!;
  const hscBubbles = parseTemplate(hscPreset.template).bubbles;
  const baseCanvas = loadCanvas(path.join(samplesDir, 'bd_hsc_sample_01.png'));

  // Establish clean ground truth from clean bd_hsc_sample_01.png
  const truthRes = await processOMR(baseCanvas, hscPreset.template, hscBubbles, undefined, 'clean_truth.png', { generateCanvases: false });
  const qKeys = Array.from({ length: 50 }, (_, i) => `q${i + 1}`);
  const idKeys = [
    ...Array.from({ length: 6 }, (_, i) => `roll${i + 1}`),
    ...Array.from({ length: 10 }, (_, i) => `reg${i + 1}`),
    ...Array.from({ length: 3 }, (_, i) => `sub${i + 1}`),
    'Set',
  ];

  console.log(
    `[GROUND TRUTH] Roll=${truthRes.concatenatedResponses.Roll} | Reg=${truthRes.concatenatedResponses.Registration} | Sub=${truthRes.concatenatedResponses.SubjectCode} | Set=${truthRes.concatenatedResponses.Set} | 50 MCQs\n`
  );

  const scenarios = [
    { name: '1. Clean Original Sheet', canvas: baseCanvas },
    { name: '2. Fuzzy Out-of-Focus (Gaussian 7x7, σ=2.5)', canvas: applyGaussianBlur(baseCanvas, 7, 2.5) },
    { name: '3. Very Fuzzy Photo (Gaussian 11x11, σ=3.8)', canvas: applyGaussianBlur(baseCanvas, 11, 3.8) },
    { name: '4. Hand-Shake Motion Blur (9px)', canvas: applyMotionBlur(baseCanvas, 9) },
    { name: '5. Harsh Shadow Gradient + Flash Glare', canvas: applyShadowAndGlare(baseCanvas) },
    { name: '6. Low-Light High-ISO Noise + Low Contrast', canvas: applyLowLightNoise(baseCanvas) },
    { name: '7. Tilted Perspective Phone Photo on Dark Desk', canvas: applyDeskPerspective(baseCanvas) },
    { name: '8. Landscape 90° Rotated Phone Photo', canvas: applyRotate90(baseCanvas) },
  ];

  let totalFieldsTested = 0;
  let totalFieldsCorrect = 0;
  let failedScenarios = 0;

  for (const sc of scenarios) {
    const t0 = performance.now();
    const res = await processOMR(sc.canvas, hscPreset.template, hscBubbles, undefined, sc.name, { generateCanvases: false });
    const dt = performance.now() - t0;

    const idCmp = compareAnswers(truthRes.responses, res.responses, idKeys);
    const qCmp = compareAnswers(truthRes.responses, res.responses, qKeys);
    const totalOk = idCmp.exact + qCmp.exact;
    const totalAll = idCmp.total + qCmp.total;
    totalFieldsTested += totalAll;
    totalFieldsCorrect += totalOk;

    const pct = ((totalOk / totalAll) * 100).toFixed(2);
    const pass = totalOk === totalAll;
    if (!pass) failedScenarios++;

    console.log(
      `${pass ? '✅' : '⚠️'} ${sc.name.padEnd(46)} | ${totalOk}/${totalAll} (${pct}%) | Roll=${res.concatenatedResponses.Roll} Reg=${res.concatenatedResponses.Registration} Set=${res.concatenatedResponses.Set} | ${res.qualityMetrics?.alignmentMethod} | ${dt.toFixed(0)}ms`
    );
    if (!pass) {
      console.log('   Mismatches:', [...idCmp.mismatches, ...qCmp.mismatches].slice(0, 6).join(', '));
    }
  }

  // Test 9: Ambiguous Cases (Double-Mark Roll, Double-Mark MCQ, Incomplete Erasure)
  console.log('\n--- AMBIGUOUS / ANOMALY DETECTION TEST ---');
  const ambigCanvas = applyAmbiguousEdits(baseCanvas, hscBubbles);
  const ambigRes = await processOMR(ambigCanvas, hscPreset.template, hscBubbles, undefined, 'ambiguous_test.png', { generateCanvases: false });
  const q1Multi = (ambigRes.responses['q1']?.length ?? 0) === 2;
  const roll1Multi = (ambigRes.responses['roll1']?.length ?? 0) === 2;
  const q2Clean = ambigRes.responses['q2']?.length === 1 && ambigRes.responses['q2'][0] === truthRes.responses['q2'][0];
  console.log(`  Multi-mark MCQ q1 detected (${ambigRes.responses['q1']?.join('/')}): ${q1Multi ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`  Multi-mark Roll digit detected (${ambigRes.responses['roll1']?.join('/')}): ${roll1Multi ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`  Erasure smudge on q2 rejected cleanly (kept '${ambigRes.responses['q2']?.[0]}'): ${q2Clean ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`  Audit flags raised (${ambigRes.flags.length}): ${ambigRes.flags.join(' | ')}`);

  const overallPct = ((totalFieldsCorrect / totalFieldsTested) * 100).toFixed(2);
  console.log('\n========================================================================');
  console.log(`OVERALL BENCHMARK ACCURACY: ${totalFieldsCorrect}/${totalFieldsTested} (${overallPct}%) | Failed Scenarios: ${failedScenarios}`);
  console.log('========================================================================');

  if (failedScenarios > 0 || !q1Multi || !roll1Multi || !q2Clean) {
    process.exit(1);
  }
};
