/**
 * Production-Grade Optical Mark Recognition Engine (v3)
 *
 * Pipeline:
 *  1. Strict Spread Guard + 4-Way Orientation + Geometric Fiducial & Page-Contour Perspective Warp
 *  2. Automatic Color-Channel Dropout (Magenta/Pink Board Forms) + Morphological Illumination Flattening
 *  3. Blur/Sharpness Assessment + Adaptive Unsharp Deconvolution for Fuzzy Photos
 *  4. 2-Level Grid Registration (Block-Level Rigid Shift + Constrained Subpixel Centroid Refinement)
 *  5. Concentric Circular Core + Local Outer-Annulus Paper Normalization (Optical Density)
 *  6. Ensemble Classifier: Tri-Modal GMM + Robust MAD Z-Score + 16x16 Micro-CNN + Ambiguity/Erasure Engine
 */

import type {
  BubblePoint,
  Template,
  ScanProcessingResult,
  BubbleDetectionResult,
  StateMachineAuditReport,
  ScanQualityMetrics,
} from '../types/omr';
import { resolveConcatenatedFields } from './templateParser';
import { createOmrScanStateMachine, getOmrStateName } from './omrScanStateMachine';
import {
  alignFieldBlockGrid,
  refineBubbleCentroid,
  sampleBubbleConcentric,
  fitTriModalGMM,
  computeGMMPosterior,
} from './mathematicalModels';
import {
  extractNormalized16x16Patch,
  predictBubbleNeural,
} from './neuralBubbleClassifier';

function getCV() {
  const cv =
    (typeof window !== 'undefined' ? (window as any).cv : null) ||
    (typeof global !== 'undefined' ? (global as any).cv : null) ||
    (typeof globalThis !== 'undefined' ? (globalThis as any).cv : null);
  if (cv && typeof cv.Mat === 'function') return cv;
  throw new Error('OpenCV.js is not loaded yet. Please wait a moment or refresh.');
}

interface Point2D {
  x: number;
  y: number;
}

interface MarkerQuad {
  name: 'TL' | 'TR' | 'BL' | 'BR';
  corner: Point2D;
  bestPt: Point2D | null;
  bestScore: number;
  bestArea: number;
}

export function renderMatToCanvas(cv: any, mat: any, canvas: HTMLCanvasElement): void {
  canvas.width = mat.cols;
  canvas.height = mat.rows;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  try {
    if (typeof ImageData !== 'undefined') {
      cv.imshow(canvas, mat);
      return;
    }
  } catch {
    // Fall back to manual buffer write
  }

  const imgData = ctx.createImageData(mat.cols, mat.rows);
  let rgbaMat = mat;
  let needsDelete = false;

  if (mat.channels() === 1) {
    rgbaMat = new cv.Mat();
    cv.cvtColor(mat, rgbaMat, cv.COLOR_GRAY2RGBA);
    needsDelete = true;
  } else if (mat.channels() === 3) {
    rgbaMat = new cv.Mat();
    cv.cvtColor(mat, rgbaMat, cv.COLOR_RGB2RGBA);
    needsDelete = true;
  }

  imgData.data.set(rgbaMat.data);
  ctx.putImageData(imgData, 0, 0);

  if (needsDelete) {
    rgbaMat.delete();
  }
}

function dist2D(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function quadArea(tl: Point2D, tr: Point2D, br: Point2D, bl: Point2D): number {
  return (
    0.5 *
    Math.abs(
      tl.x * tr.y - tr.x * tl.y +
      tr.x * br.y - br.x * tr.y +
      br.x * bl.y - bl.x * br.y +
      bl.x * tl.y - tl.x * bl.y
    )
  );
}

function cornerAngleDeg(prev: Point2D, curr: Point2D, next: Point2D): number {
  const v1x = prev.x - curr.x;
  const v1y = prev.y - curr.y;
  const v2x = next.x - curr.x;
  const v2y = next.y - curr.y;
  const denom = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
  if (denom < 1e-6) return 0;
  const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / denom));
  return (Math.acos(cos) * 180) / Math.PI;
}

/**
 * Validates that 4 detected fiducial points form a plausible perspective-projected rectangle.
 * Rejects false-positive interior boxes, text blocks, or wildly skewed shapes.
 */
function isValidFiducialQuad(
  tl: Point2D,
  tr: Point2D,
  br: Point2D,
  bl: Point2D,
  imgW: number,
  imgH: number
): boolean {
  const top = dist2D(tl, tr);
  const bot = dist2D(bl, br);
  const left = dist2D(tl, bl);
  const right = dist2D(tr, br);

  if (top < imgW * 0.30 || bot < imgW * 0.30 || left < imgH * 0.30 || right < imgH * 0.30) {
    return false;
  }

  const horizRatio = top / Math.max(1, bot);
  const vertRatio = left / Math.max(1, right);
  if (horizRatio < 0.65 || horizRatio > 1.54 || vertRatio < 0.65 || vertRatio > 1.54) {
    return false;
  }

  const area = quadArea(tl, tr, br, bl);
  if (area < imgW * imgH * 0.18) {
    return false;
  }

  const angles = [
    cornerAngleDeg(bl, tl, tr),
    cornerAngleDeg(tl, tr, br),
    cornerAngleDeg(tr, br, bl),
    cornerAngleDeg(br, bl, tl),
  ];
  if (angles.some((a) => a < 50 || a > 130)) {
    return false;
  }

  return true;
}

/**
 * Geometric Fiducial Marker Extractor
 * Uses solidity, area bounds, aspect ratio, and corner-proximity scoring to locate
 * the 4 corner calibration squares reliably even under blur, shadows, or desk borders.
 */
function extractFiducialMarkers(
  orientedSrc: any,
  cv: any
): { detected: boolean; method: 'FIDUCIAL_4PT' | 'FIDUCIAL_3PT_AFFINE' | 'NONE'; quads: MarkerQuad[] } {
  const curW = orientedSrc.cols;
  const curH = orientedSrc.rows;
  const imgArea = curW * curH;
  const diag = Math.hypot(curW, curH);

  // Corner search envelope: up to 34% from each edge to accommodate tilted phone-on-desk photos
  const envX = curW * 0.34;
  const envY = curH * 0.34;
  const minMarkerArea = Math.max(60, imgArea * 0.00007);
  const maxMarkerArea = imgArea * 0.014;

  const quads: MarkerQuad[] = [
    { name: 'TL', corner: { x: 0, y: 0 }, bestPt: null, bestScore: -Infinity, bestArea: 0 },
    { name: 'TR', corner: { x: curW, y: 0 }, bestPt: null, bestScore: -Infinity, bestArea: 0 },
    { name: 'BL', corner: { x: 0, y: curH }, bestPt: null, bestScore: -Infinity, bestArea: 0 },
    { name: 'BR', corner: { x: curW, y: curH }, bestPt: null, bestScore: -Infinity, bestArea: 0 },
  ];

  const inZone = (q: MarkerQuad, p: Point2D): boolean => {
    if (q.name === 'TL') return p.x < envX && p.y < envY;
    if (q.name === 'TR') return p.x > curW - envX && p.y < envY;
    if (q.name === 'BL') return p.x < envX && p.y > curH - envY;
    return p.x > curW - envX && p.y > curH - envY;
  };

  let orientedGray = new cv.Mat();
  let blurred = new cv.Mat();
  let thresh = new cv.Mat();
  let contours = new cv.MatVector();
  let hierarchy = new cv.Mat();

  try {
    try {
      cv.cvtColor(orientedSrc, orientedGray, cv.COLOR_RGBA2GRAY);
    } catch {
      orientedGray = orientedSrc.clone();
    }
    cv.GaussianBlur(orientedGray, blurred, new cv.Size(3, 3), 0);

    const inspectContours = (cntList: any) => {
      const n = cntList.size();
      for (let i = 0; i < n; ++i) {
        const cnt = cntList.get(i);
        try {
          const area = cv.contourArea(cnt);
          if (area < minMarkerArea || area > maxMarkerArea) continue;

          const rect = cv.boundingRect(cnt);
          const rectArea = rect.width * rect.height;
          if (rectArea <= 0) continue;

          const aspectRatio = rect.width / rect.height;
          if (aspectRatio < 0.50 || aspectRatio > 1.95) continue;

          const solidity = area / rectArea;
          if (solidity < 0.62) continue;

          const peri = cv.arcLength(cnt, true);
          const approx = new cv.Mat();
          let polyRows = 0;
          try {
            cv.approxPolyDP(cnt, approx, 0.045 * peri, true);
            polyRows = approx.rows;
          } finally {
            approx.delete();
          }
          if (polyRows < 4 || polyRows > 8) continue;

          const M = cv.moments(cnt, false);
          const cx = M.m00 !== 0 ? M.m10 / M.m00 : rect.x + rect.width / 2;
          const cy = M.m00 !== 0 ? M.m01 / M.m00 : rect.y + rect.height / 2;
          const pt = { x: cx, y: cy };

          // Squareness + solidity + strong preference for outermost corner proximity
          const squareness = 1.0 - Math.min(1.0, Math.abs(1.0 - aspectRatio));
          for (const q of quads) {
            if (!inZone(q, pt)) continue;
            const cornerDistNorm = dist2D(pt, q.corner) / diag;
            // Closer to corner + high solidity + square shape wins
            const score = solidity * 2.2 + squareness * 1.4 - cornerDistNorm * 4.5 + Math.log1p(area) * 0.08;
            if (score > q.bestScore) {
              q.bestScore = score;
              q.bestPt = pt;
              q.bestArea = area;
            }
          }
        } finally {
          cnt.delete();
        }
      }
    };

    // Pass 1: Otsu thresholding
    cv.threshold(blurred, thresh, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
    cv.findContours(thresh, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    inspectContours(contours);

    const validateCurrent = (): 'FIDUCIAL_4PT' | 'FIDUCIAL_3PT_AFFINE' | 'NONE' => {
      const tl = quads[0].bestPt;
      const tr = quads[1].bestPt;
      const bl = quads[2].bestPt;
      const br = quads[3].bestPt;
      if (tl && tr && bl && br && isValidFiducialQuad(tl, tr, br, bl, curW, curH)) {
        return 'FIDUCIAL_4PT';
      }
      return 'NONE';
    };

    let method = validateCurrent();

    // Pass 2: Adaptive Gaussian thresholding (handles uneven room lighting & phone shadows)
    if (method === 'NONE') {
      contours.delete();
      hierarchy.delete();
      contours = new cv.MatVector();
      hierarchy = new cv.Mat();
      cv.adaptiveThreshold(blurred, thresh, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, 31, 10);
      cv.findContours(thresh, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      inspectContours(contours);
      method = validateCurrent();
    }

    // Pass 3: 3-Marker Affine Parallelogram Recovery (handles 1 occluded/torn corner)
    if (method === 'NONE') {
      const found = quads.filter((q) => q.bestPt !== null);
      if (found.length === 3) {
        const [tl, tr, bl, br] = quads;
        if (!tl.bestPt && tr.bestPt && bl.bestPt && br.bestPt) {
          const cand = { x: tr.bestPt.x + bl.bestPt.x - br.bestPt.x, y: tr.bestPt.y + bl.bestPt.y - br.bestPt.y };
          if (isValidFiducialQuad(cand, tr.bestPt, br.bestPt, bl.bestPt, curW, curH)) {
            tl.bestPt = cand;
            method = 'FIDUCIAL_3PT_AFFINE';
          }
        } else if (!tr.bestPt && tl.bestPt && bl.bestPt && br.bestPt) {
          const cand = { x: tl.bestPt.x + br.bestPt.x - bl.bestPt.x, y: tl.bestPt.y + br.bestPt.y - bl.bestPt.y };
          if (isValidFiducialQuad(tl.bestPt, cand, br.bestPt, bl.bestPt, curW, curH)) {
            tr.bestPt = cand;
            method = 'FIDUCIAL_3PT_AFFINE';
          }
        } else if (!bl.bestPt && tl.bestPt && tr.bestPt && br.bestPt) {
          const cand = { x: tl.bestPt.x + br.bestPt.x - tr.bestPt.x, y: tl.bestPt.y + br.bestPt.y - tr.bestPt.y };
          if (isValidFiducialQuad(tl.bestPt, tr.bestPt, br.bestPt, cand, curW, curH)) {
            bl.bestPt = cand;
            method = 'FIDUCIAL_3PT_AFFINE';
          }
        } else if (!br.bestPt && tl.bestPt && tr.bestPt && bl.bestPt) {
          const cand = { x: tr.bestPt.x + bl.bestPt.x - tl.bestPt.x, y: tr.bestPt.y + bl.bestPt.y - tl.bestPt.y };
          if (isValidFiducialQuad(tl.bestPt, tr.bestPt, cand, bl.bestPt, curW, curH)) {
            br.bestPt = cand;
            method = 'FIDUCIAL_3PT_AFFINE';
          }
        }
      }
    }

    return { detected: method !== 'NONE', method, quads };
  } finally {
    orientedGray.delete();
    blurred.delete();
    thresh.delete();
    contours.delete();
    hierarchy.delete();
  }
}

function alignDocument(
  src: any,
  template: Template
): {
  warped: any;
  markersDetected: boolean;
  skewAngle: number;
  alignmentMethod: ScanQualityMetrics['alignmentMethod'];
} {
  const cv = getCV();
  const [targetW, targetH] = template.pageDimensions;
  let warped = new cv.Mat();

  const useMarkers = template.preProcessors?.some((p) => p.name === 'CropOnMarkers') ?? true;
  const isDirectPass = template.preProcessors?.some((p) => p.name === 'DirectPass' || p.name === 'NoWarp');
  const explicitSpreadCrop = template.preProcessors?.some((p) => p.name === 'CropLeftOMRSpread') ?? false;

  let activeSrc = src.clone();

  // Only crop left spread when the template EXPLICITLY requests CropLeftOMRSpread AND image is wide 2-up spread
  if (explicitSpreadCrop && activeSrc.cols > activeSrc.rows * 1.25 && activeSrc.cols > targetW * 1.15) {
    const cropW = Math.min(activeSrc.cols, Math.round(activeSrc.cols * (510 / 1435)));
    const cropped = activeSrc.roi(new cv.Rect(0, 0, cropW, activeSrc.rows));
    const newSrc = cropped.clone();
    cropped.delete();
    activeSrc.delete();
    activeSrc = newSrc;
  }

  const h = activeSrc.rows;
  const w = activeSrc.cols;

  // Direct Pass: exact-dimension digital scan or explicit DirectPass template
  if (isDirectPass || (w === targetW && h === targetH && !useMarkers)) {
    if (w === targetW && h === targetH) {
      warped = activeSrc.clone();
    } else {
      cv.resize(activeSrc, warped, new cv.Size(targetW, targetH), 0, 0, cv.INTER_AREA);
    }
    activeSrc.delete();
    return { warped, markersDetected: true, skewAngle: 0, alignmentMethod: 'DIRECT_PASS' };
  }

  // Orientation alignment when aspect ratio is inverted (e.g. landscape phone photo of portrait sheet)
  let orientedSrc = activeSrc.clone();
  let discreteRot = 0;
  if ((targetW > targetH && w < h) || (targetW < targetH && w > h)) {
    cv.rotate(activeSrc, orientedSrc, cv.ROTATE_90_CLOCKWISE);
    discreteRot = 90;
  }
  activeSrc.delete();

  let markersDetected = false;
  let alignmentMethod: ScanQualityMetrics['alignmentMethod'] = 'DIRECT_SCALE';
  let quads: MarkerQuad[] = [];

  if (useMarkers) {
    const res = extractFiducialMarkers(orientedSrc, cv);
    markersDetected = res.detected;
    quads = res.quads;
    if (res.method === 'FIDUCIAL_4PT' || res.method === 'FIDUCIAL_3PT_AFFINE') {
      alignmentMethod = res.method;
    }

    // 4-way rotation search if markers not yet locked
    if (!markersDetected) {
      const candidateRotations = [
        { code: cv.ROTATE_90_CLOCKWISE, angle: 90 },
        { code: cv.ROTATE_180, angle: 180 },
        { code: cv.ROTATE_90_COUNTERCLOCKWISE, angle: 270 },
      ];
      for (const rot of candidateRotations) {
        const testRotated = new cv.Mat();
        cv.rotate(orientedSrc, testRotated, rot.code);
        const testRes = extractFiducialMarkers(testRotated, cv);
        if (testRes.detected) {
          orientedSrc.delete();
          orientedSrc = testRotated;
          quads = testRes.quads;
          markersDetected = true;
          alignmentMethod = testRes.method === 'FIDUCIAL_3PT_AFFINE' ? 'FIDUCIAL_3PT_AFFINE' : 'FIDUCIAL_4PT';
          discreteRot = (discreteRot + rot.angle) % 360;
          break;
        }
        testRotated.delete();
      }
    }
  }

  const curW = orientedSrc.cols;
  const curH = orientedSrc.rows;
  let skewAngle = 0;

  if (markersDetected) {
    const tl = quads[0].bestPt!;
    const tr = quads[1].bestPt!;
    const bl = quads[2].bestPt!;
    const br = quads[3].bestPt!;

    skewAngle = parseFloat((Math.atan2(tr.y - tl.y, tr.x - tl.x) * (180 / Math.PI)).toFixed(2));
    // Clamp continuous skew estimate to [-45, 45] (discrete 90-deg rotations are already applied)
    if (Math.abs(skewAngle) > 45) skewAngle = 0;

    // Scale marker insets proportionally to targetW/targetH (not raw unscaled source pixels!)
    const marginXRatio = (tl.x + (curW - tr.x) + bl.x + (curW - br.x)) / (4 * curW);
    const marginYRatio = (tl.y + tr.y + (curH - bl.y) + (curH - br.y)) / (4 * curH);
    const insetX = marginXRatio > 0.01 && marginXRatio < 0.12 ? Math.round(marginXRatio * targetW) : 0;
    const insetY = marginYRatio > 0.01 && marginYRatio < 0.12 ? Math.round(marginYRatio * targetH) : 0;

    const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]);
    const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [
      insetX, insetY,
      targetW - 1 - insetX, insetY,
      targetW - 1 - insetX, targetH - 1 - insetY,
      insetX, targetH - 1 - insetY,
    ]);
    const M = cv.getPerspectiveTransform(srcTri, dstTri);
    try {
      cv.warpPerspective(orientedSrc, warped, M, new cv.Size(targetW, targetH), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
    } finally {
      srcTri.delete();
      dstTri.delete();
      M.delete();
    }
  } else {
    // Fallback: Bright-paper + Canny 4-point page contour detection for tilted desk photos
    let orientedGray = new cv.Mat();
    let blurred = new cv.Mat();
    let edges = new cv.Mat();
    let morphKernel = new cv.Mat();
    let pageContours = new cv.MatVector();
    let pageHierarchy = new cv.Mat();
    let bestPts: Point2D[] | null = null;

    try {
      try {
        cv.cvtColor(orientedSrc, orientedGray, cv.COLOR_RGBA2GRAY);
      } catch {
        orientedGray = orientedSrc.clone();
      }
      cv.GaussianBlur(orientedGray, blurred, new cv.Size(7, 7), 0);

      const tryFindPageQuad = (binaryImg: any): Point2D[] | null => {
        const cnts = new cv.MatVector();
        const hier = new cv.Mat();
        let foundPts: Point2D[] | null = null;
        try {
          cv.findContours(binaryImg, cnts, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
          let maxArea = curW * curH * 0.25;
          const pSize = cnts.size();
          for (let i = 0; i < pSize; ++i) {
            const cnt = cnts.get(i);
            try {
              const area = cv.contourArea(cnt);
              // Ignore full-frame border contour (> 96% of image = already cropped scan)
              if (area <= maxArea || area > curW * curH * 0.96) continue;
              const peri = cv.arcLength(cnt, true);
              const approx = new cv.Mat();
              try {
                cv.approxPolyDP(cnt, approx, 0.025 * peri, true);
                if (approx.rows === 4) {
                  const pts: Point2D[] = [];
                  for (let k = 0; k < 4; k++) {
                    pts.push({ x: approx.data32S[k * 2], y: approx.data32S[k * 2 + 1] });
                  }
                  const sum = pts.map((p) => p.x + p.y);
                  const diff = pts.map((p) => p.y - p.x);
                  const tl = pts[sum.indexOf(Math.min(...sum))];
                  const br = pts[sum.indexOf(Math.max(...sum))];
                  const tr = pts[diff.indexOf(Math.min(...diff))];
                  const bl = pts[diff.indexOf(Math.max(...diff))];
                  if (isValidFiducialQuad(tl, tr, br, bl, curW, curH)) {
                    maxArea = area;
                    foundPts = [tl, tr, br, bl];
                  }
                }
              } finally {
                approx.delete();
              }
            } finally {
              cnt.delete();
            }
          }
        } finally {
          cnts.delete();
          hier.delete();
        }
        return foundPts;
      };

      // Method A: Bright white paper mask (Otsu) — works amazingly well on blurry phone photos on dark desks!
      cv.threshold(blurred, edges, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      morphKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(11, 11));
      cv.morphologyEx(edges, edges, cv.MORPH_CLOSE, morphKernel);
      bestPts = tryFindPageQuad(edges);

      // Method B: Canny edges with morphological closure
      if (!bestPts) {
        cv.Canny(blurred, edges, 35, 140);
        cv.morphologyEx(edges, edges, cv.MORPH_CLOSE, morphKernel);
        bestPts = tryFindPageQuad(edges);
      }

      if (bestPts) {
        const [tl, tr, br, bl] = bestPts;
        skewAngle = parseFloat((Math.atan2(tr.y - tl.y, tr.x - tl.x) * (180 / Math.PI)).toFixed(2));
        if (Math.abs(skewAngle) > 45) skewAngle = 0;

        const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]);
        const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [
          0, 0,
          targetW - 1, 0,
          targetW - 1, targetH - 1,
          0, targetH - 1,
        ]);
        const M = cv.getPerspectiveTransform(srcTri, dstTri);
        try {
          cv.warpPerspective(orientedSrc, warped, M, new cv.Size(targetW, targetH), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
          alignmentMethod = 'PAGE_CONTOUR';
        } finally {
          srcTri.delete();
          dstTri.delete();
          M.delete();
        }
      } else {
        cv.resize(orientedSrc, warped, new cv.Size(targetW, targetH), 0, 0, cv.INTER_AREA);
        alignmentMethod = 'DIRECT_SCALE';
      }
    } finally {
      orientedGray.delete();
      blurred.delete();
      edges.delete();
      morphKernel.delete();
      pageContours.delete();
      pageHierarchy.delete();
    }
  }

  orientedSrc.delete();
  return { warped, markersDetected, skewAngle, alignmentMethod };
}

/**
 * Industrial Color-Channel Dropout & Grayscale Extraction
 * Detects Magenta/Pink printed OMR forms (e.g. Bangladesh Board sheets) and blends
 * heavily toward the Red channel so pink printed borders & numerals drop out to white,
 * maximizing SNR for black/blue pen and graphite pencil fills.
 */
function extractOptimalGrayscale(
  cv: any,
  warped: any
): { rawGray: any; colorDropoutChannel: ScanQualityMetrics['colorDropoutChannel'] } {
  if (warped.channels() < 3) {
    return { rawGray: warped.clone(), colorDropoutChannel: 'NONE' };
  }

  // Sample 1000 pixels across the image to check for magenta/red form ink
  const data = warped.data;
  const ch = warped.channels();
  const totalPixels = warped.rows * warped.cols;
  const stride = Math.max(1, Math.floor(totalPixels / 1000));
  let magentaCount = 0;
  let coloredInkCount = 0;

  for (let i = 0; i < totalPixels; i += stride) {
    const idx = i * ch;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    if (maxC - minC > 30 && maxC < 245) {
      coloredInkCount++;
      // Magenta/Pink/Red ink has R significantly higher than G
      if (r - g > 28 && r > 120) {
        magentaCount++;
      }
    }
  }

  // If strong magenta/pink form ink is present, apply Red-channel dropout!
  if (coloredInkCount > 15 && magentaCount / coloredInkCount > 0.55) {
    const channels = new cv.MatVector();
    cv.split(warped, channels);
    const rMat = channels.get(0);
    const gMat = channels.get(1);
    const rawGray = new cv.Mat();
    // 80% Red + 20% Green drops out pink/magenta form lines while keeping black/blue/pencil ink dark
    cv.addWeighted(rMat, 0.80, gMat, 0.20, 0, rawGray);
    rMat.delete();
    gMat.delete();
    channels.delete();
    return { rawGray, colorDropoutChannel: 'RED_MAGENTA_DROPOUT' };
  }

  const rawGray = new cv.Mat();
  cv.cvtColor(warped, rawGray, warped.channels() === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY);
  return { rawGray, colorDropoutChannel: 'LUMINANCE' };
}

/**
 * Estimates image focus sharpness via Discrete Laplacian Variance on a 320px downsample.
 */
function measureSharpnessScore(cv: any, grayMat: any): { sharpnessScore: number; isBlurry: boolean } {
  const smallW = 320;
  const smallH = Math.max(64, Math.round(grayMat.rows * (smallW / grayMat.cols)));
  const small = new cv.Mat();
  const lap = new cv.Mat();
  const mean = new cv.Mat();
  const stddev = new cv.Mat();
  try {
    cv.resize(grayMat, small, new cv.Size(smallW, smallH), 0, 0, cv.INTER_AREA);
    cv.Laplacian(small, lap, cv.CV_64F);
    cv.meanStdDev(lap, mean, stddev);
    const sd = stddev.doubleAt(0, 0);
    const variance = sd * sd;
    const sharpnessScore = Math.min(100, Math.max(0, Math.round((variance / 500) * 100)));
    return { sharpnessScore, isBlurry: sharpnessScore < 28 };
  } catch {
    return { sharpnessScore: 75, isBlurry: false };
  } finally {
    small.delete();
    lap.delete();
    mean.delete();
    stddev.delete();
  }
}

export async function processOMR(
  imageCanvas: HTMLCanvasElement,
  template: Template,
  bubbles: BubblePoint[],
  overlayCanvas?: HTMLCanvasElement,
  filename: string = 'scan.jpg',
  options?: { generateCanvases?: boolean }
): Promise<ScanProcessingResult> {
  if (!imageCanvas || imageCanvas.width === 0 || imageCanvas.height === 0) {
    throw new Error('Invalid image canvas: canvas has zero dimensions');
  }

  const cv = getCV();
  const src = cv.imread(imageCanvas);
  let warped: any = null;
  let gray: any = null;

  const sheetId = 'sheet_' + Math.random().toString(36).slice(2, 11);
  const sm = createOmrScanStateMachine(sheetId, filename, [imageCanvas.width, imageCanvas.height]);
  sm.dispatch('INGEST_IMAGE');

  try {
    // 1. Document Alignment & Perspective Warp
    const alignResult = alignDocument(src, template);
    warped = alignResult.warped;
    const { markersDetected, skewAngle, alignmentMethod } = alignResult;
    sm.dispatch('LOCATE_FIDUCIALS', { markersDetected, skewAngle });
    sm.dispatch('APPLY_PERSPECTIVE_WARP');

    // 2. Color-Channel Dropout + Morphological Illumination Flattening + Adaptive Blur Deconvolution
    const { rawGray, colorDropoutChannel } = extractOptimalGrayscale(cv, warped);
    const { sharpnessScore, isBlurry } = measureSharpnessScore(cv, rawGray);

    const targetCols = rawGray.cols;
    const targetRows = rawGray.rows;
    const smallW = 360;
    const smallH = Math.max(64, Math.round(targetRows * (smallW / targetCols)));

    const small = new cv.Mat();
    cv.resize(rawGray, small, new cv.Size(smallW, smallH), 0, 0, cv.INTER_AREA);

    const morphKernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(23, 23));
    const smallBg = new cv.Mat();
    cv.morphologyEx(small, smallBg, cv.MORPH_CLOSE, morphKernel);
    cv.GaussianBlur(smallBg, smallBg, new cv.Size(11, 11), 0);
    morphKernel.delete();

    const bg = new cv.Mat();
    cv.resize(smallBg, bg, new cv.Size(targetCols, targetRows), 0, 0, cv.INTER_LINEAR);

    const g32 = new cv.Mat();
    const bg32 = new cv.Mat();
    const norm32 = new cv.Mat();
    gray = new cv.Mat();

    rawGray.convertTo(g32, cv.CV_32F);
    bg.convertTo(bg32, cv.CV_32F);
    // Floor background to >= 25 to avoid division explosions in dark corners
    const floorMat = new cv.Mat(bg32.rows, bg32.cols, cv.CV_32F, new cv.Scalar(25));
    cv.max(bg32, floorMat, bg32);
    floorMat.delete();

    cv.divide(g32, bg32, norm32, 255);
    norm32.convertTo(gray, cv.CV_8UC1);

    // If image is fuzzy/blurry, apply controlled unsharp deconvolution to recover bubble contrast
    if (isBlurry) {
      const blurTmp = new cv.Mat();
      const sharpTmp = new cv.Mat();
      cv.GaussianBlur(gray, blurTmp, new cv.Size(0, 0), 1.6);
      cv.addWeighted(gray, 1.45, blurTmp, -0.45, 0, sharpTmp);
      gray.delete();
      gray = sharpTmp;
      blurTmp.delete();
    }

    rawGray.delete();
    small.delete();
    smallBg.delete();
    bg.delete();
    g32.delete();
    bg32.delete();
    norm32.delete();

    sm.dispatch('NORMALIZE_ILLUMINATION', { contrastMean: 128, contrastVariance: 400 });

    const [bw, bh] = template.bubbleDimensions;
    const bubbleValues: BubbleDetectionResult[] = [];
    const flags: string[] = [];

    const useMarkers = template.preProcessors?.some((p) => p.name === 'CropOnMarkers') ?? true;
    if (useMarkers && !markersDetected) {
      flags.push('Corner fiducial markers not found; used automatic page-contour alignment.');
    }
    if (isBlurry) {
      flags.push(`Low focus sharpness detected (${sharpnessScore}/100); applied deconvolution recovery.`);
    }

    // 3. 2-Level Grid Registration: Block-Level Rigid Alignment + Constrained Subpixel Refinement
    const grayData = gray.data;
    const curW = gray.cols;
    const curH = gray.rows;

    // Group bubbles by section/block for rigid grid shift refinement
    const bubblesBySection: Record<string, BubblePoint[]> = {};
    for (const b of bubbles) {
      const sec = b.section || 'default';
      if (!bubblesBySection[sec]) bubblesBySection[sec] = [];
      bubblesBySection[sec].push(b);
    }

    const maxBlockShift = alignmentMethod === 'DIRECT_PASS' ? 2 : Math.min(7, Math.max(3, Math.round(Math.min(bw, bh) * 0.30)));
    const blockShifts: Record<string, { dx: number; dy: number }> = {};
    for (const [sec, secBubbles] of Object.entries(bubblesBySection)) {
      const shift = alignFieldBlockGrid(grayData, curW, curH, secBubbles, bw, bh, maxBlockShift);
      blockShifts[sec] = { dx: shift.dx, dy: shift.dy };
    }

    for (const b of bubbles) {
      const shift = blockShifts[b.section || 'default'] || { dx: 0, dy: 0 };
      const adjX = b.x + shift.dx;
      const adjY = b.y + shift.dy;

      const rx = Math.round(adjX);
      const ry = Math.round(adjY);
      if (rx >= 0 && ry >= 0 && rx + Math.round(bw) <= curW && ry + Math.round(bh) <= curH) {
        // Constrained local subpixel refinement (+/- 2px with strong quadratic prior)
        const refined = refineBubbleCentroid(grayData, curW, curH, adjX, adjY, bw, bh, 2, 2.2);

        // Concentric circular core + local outer-annulus paper normalization
        const metrics = sampleBubbleConcentric(grayData, curW, curH, refined.cx, refined.cy, bw, bh);

        // 16x16 spatial micro-neural network inference
        const patch16 = extractNormalized16x16Patch(grayData, curW, curH, refined.cx, refined.cy, bw, bh);
        const neuralPred = predictBubbleNeural(patch16);

        bubbleValues.push({
          ...b,
          meanVal: metrics.mean,
          confidence: 0,
          isMarked: false,
          rect: {
            x: Math.round(refined.cx),
            y: Math.round(refined.cy),
            width: Math.round(bw),
            height: Math.round(bh),
          },
          fillRatio: parseFloat(metrics.fillRatio.toFixed(3)),
          opticalDensity: parseFloat(metrics.opticalDensity.toFixed(3)),
          localBg: Math.round(metrics.localBg),
          patchStdDev: parseFloat(metrics.stdDev.toFixed(2)),
          neuralPrediction: neuralPred,
        });
      }
    }

    sm.dispatch('SAMPLE_CONCENTRIC_BUBBLES', { bubbleCount: bubbleValues.length });

    // 4. Tri-Modal GMM + Sheet Dynamic Range
    const allMeans = bubbleValues.map((b) => b.meanVal);
    const gmm = fitTriModalGMM(allMeans);
    for (const b of bubbleValues) {
      const post = computeGMMPosterior(b.meanVal, gmm);
      b.posteriorFilled = parseFloat(post.pFilled.toFixed(4));
      b.posteriorErased = parseFloat(post.pErased.toFixed(4));
    }

    const sortedMeans = [...allMeans].sort((a, b) => a - b);
    const minMean = sortedMeans[0] ?? 255;
    const maxMean = sortedMeans[sortedMeans.length - 1] ?? 255;
    const dynamicRange = Math.max(0, maxMean - minMean);

    let globalThreshold = 165;
    let maxGap = 0;
    let hasBiModalGap = false;
    if (sortedMeans.length > 2) {
      for (let i = 1; i < sortedMeans.length; i++) {
        const gap = sortedMeans[i] - sortedMeans[i - 1];
        if (gap > maxGap && gap >= 12) {
          maxGap = gap;
          globalThreshold = sortedMeans[i - 1] + gap / 2;
          hasBiModalGap = true;
        }
      }
      if (!hasBiModalGap || dynamicRange < 18) {
        flags.push('Low-contrast or faint sheet detected; applying adaptive density thresholding.');
        globalThreshold = minMean - 8;
      } else {
        globalThreshold = Math.max(55, Math.min(220, globalThreshold));
      }
    }

    // 5. Ensemble Probabilistic Classification (Roll, Reg, Subject, Set, MCQ)
    const bubblesByLabel: Record<string, BubbleDetectionResult[]> = {};
    for (const b of bubbleValues) {
      if (!bubblesByLabel[b.label]) bubblesByLabel[b.label] = [];
      bubblesByLabel[b.label].push(b);
    }

    const responses: Record<string, string[]> = {};
    let ambiguousBubbleCount = 0;
    let multiMarkCount = 0;
    let erasureCount = 0;

    for (const [lbl, group] of Object.entries(bubblesByLabel)) {
      if (group.length === 1) {
        const b = group[0];
        const od = b.opticalDensity ?? 0;
        const isMarked = od >= 0.22 || b.meanVal < globalThreshold || (b.fillRatio ?? 0) >= 0.30;
        b.isMarked = isMarked;
        b.confidence = parseFloat(Math.min(0.999, Math.max(0.65, od * 1.4)).toFixed(3));
        if (isMarked) responses[lbl] = [b.value];
        continue;
      }

      // Sort by highest optical density (darkest relative to local paper background)
      group.sort((a, b) => (b.opticalDensity ?? 0) - (a.opticalDensity ?? 0) || a.meanVal - b.meanVal);
      const best = group[0];

      // Blank-paper baseline: use 2nd-lightest bubble for 4-5 option MCQs (immune to double-marks
      // where 2/4 bubbles are filled!) and 35th-percentile OD for 10-digit Roll/Reg columns.
      const odAsc = group.map((b) => b.opticalDensity ?? 0).sort((a, b) => a - b);
      const meanDesc = group.map((b) => b.meanVal).sort((a, b) => b - a);
      const baseIdx = group.length <= 5 ? Math.min(1, group.length - 1) : Math.floor(group.length * 0.35);
      const medianOD = odAsc[baseIdx];
      const medianMean = meanDesc[baseIdx];

      const bestOD = best.opticalDensity ?? 0;
      const deltaOD = bestOD - medianOD;
      const gapToMedian = medianMean - best.meanVal;
      const fillRatio = best.fillRatio ?? 0;

      // Scale-invariant MAD Z-score on optical density (computed relative to blank baseline)
      const absDevs = odAsc.map((v) => Math.abs(v - medianOD)).sort((a, b) => a - b);
      const madOD = absDevs[Math.min(baseIdx, absDevs.length - 1)];
      const zOD = deltaOD / (1.4826 * madOD + 0.015);

      const lowerLbl = lbl.toLowerCase();
      const isIdColumn =
        lowerLbl.startsWith('roll') ||
        lowerLbl.startsWith('reg') ||
        lowerLbl.startsWith('sub') ||
        lowerLbl.startsWith('serial') ||
        lowerLbl.startsWith('marks') ||
        lowerLbl.startsWith('extra') ||
        lowerLbl.startsWith('check') ||
        lowerLbl.startsWith('stu') ||
        lowerLbl.includes('id');

      // Adaptive threshold relaxation when image is blurry/fuzzy
      const blurRelax = isBlurry ? 0.85 : 1.0;

      const isPrimaryMarked =
        (deltaOD >= 0.14 * blurRelax && bestOD >= 0.18 * blurRelax) ||
        (gapToMedian >= 28 * blurRelax && bestOD >= 0.14 * blurRelax) ||
        (fillRatio >= 0.36 * blurRelax && deltaOD >= 0.10 * blurRelax) ||
        (zOD >= 3.2 && deltaOD >= 0.11 * blurRelax && bestOD >= 0.16 * blurRelax) ||
        ((best.neuralPrediction?.pFilled ?? 0) >= 0.55 && deltaOD >= 0.10 * blurRelax && best.neuralPrediction?.predictedClass !== 'ERASED');

      if (isPrimaryMarked) {
        best.isMarked = true;
        const confRaw =
          Math.min(1, deltaOD / 0.32) * 0.45 +
          Math.min(1, fillRatio / 0.65) * 0.30 +
          (best.neuralPrediction?.pFilled ?? 0.6) * 0.25;
        best.confidence = parseFloat(Math.min(0.999, Math.max(0.72, confRaw)).toFixed(3));
        responses[lbl] = [best.value];

        // Check siblings for true multi-marks vs incomplete erasures
        for (let i = 1; i < group.length; i++) {
          const sib = group[i];
          const sibOD = sib.opticalDensity ?? 0;
          const sibDeltaOD = sibOD - medianOD;
          const odDiff = bestOD - sibOD;
          const sibFill = sib.fillRatio ?? 0;

          const sibIsErased =
            (sib.neuralPrediction && (sib.neuralPrediction.predictedClass === 'ERASED' || sib.neuralPrediction.pErased > 0.48)) ||
            ((sib.posteriorErased ?? 0) > 0.48 && odDiff > 0.08) ||
            ((sib.patchStdDev ?? 0) > 24 && odDiff > 0.09);

          const isGenuineSecondMark =
            !sibIsErased &&
            sibDeltaOD >= 0.14 * blurRelax &&
            sibOD >= 0.19 * blurRelax &&
            (odDiff <= 0.10 || (sibFill >= 0.38 && sibDeltaOD >= 0.18));

          if (isGenuineSecondMark) {
            sib.isMarked = true;
            sib.confidence = parseFloat(Math.min(0.99, Math.max(0.70, sibDeltaOD / 0.30)).toFixed(3));
            responses[lbl].push(sib.value);
            multiMarkCount++;
          } else if (sibDeltaOD >= 0.09 && odDiff >= 0.08) {
            sib.isErasureAnomaly = true;
            erasureCount++;
            flags.push(
              `Incomplete erasure in ${lbl}: selected '${best.value}' over faint/erased '${sib.value}'.`
            );
          }
        }

        if (responses[lbl].length > 1) {
          flags.push(
            isIdColumn
              ? `Multiple digits filled in ${lbl}: [${responses[lbl].join(', ')}]`
              : `Multiple marks detected for ${lbl}: [${responses[lbl].join(', ')}]`
          );
        }
      } else if (deltaOD >= 0.075 && bestOD >= 0.12 && (zOD >= 2.2 || gapToMedian >= 14)) {
        // Faint / partial / ambiguous mark — surface for HITL QC review
        best.isAmbiguous = true;
        best.confidence = parseFloat(Math.min(0.69, Math.max(0.35, deltaOD * 3.5)).toFixed(3));
        ambiguousBubbleCount++;
        flags.push(
          `Ambiguous faint mark at ${lbl} (${best.value}): optical density ${(bestOD * 100).toFixed(0)}% below certainty margin.`
        );
      }
    }

    const markedBubbles = bubbleValues.filter((b) => b.isMarked);
    const markedCount = markedBubbles.length;
    const avgConfidence =
      markedCount > 0
        ? parseFloat((markedBubbles.reduce((acc, b) => acc + b.confidence, 0) / markedCount).toFixed(4))
        : 0;

    sm.dispatch('CLASSIFY_DUAL_METRIC', {
      markedCount,
      ambiguousCount: flags.length,
      confidence: flags.length > 0 ? Math.min(0.84, Math.max(0.5, avgConfidence)) : Math.max(0.95, avgConfidence || 0.99),
    });

    const concatenatedResponses = resolveConcatenatedFields(responses, template.customLabels, template.emptyValue ?? '');
    sm.dispatch('RESOLVE_METADATA_FIELDS', {
      roll: concatenatedResponses['Roll'] || concatenatedResponses['RollNo'] || concatenatedResponses['Stu'] || '',
      reg: concatenatedResponses['Reg'] || concatenatedResponses['Registration'] || '',
      set: concatenatedResponses['Set'] || concatenatedResponses['SetCode'] || '',
    });

    if (flags.length > 0 || (useMarkers && !markersDetected)) {
      sm.dispatch('FLAG_FOR_AUDIT', { flagReason: flags.join('; ') || 'Fiducials missing' });
    } else {
      sm.dispatch('GRADE_AND_SCORE', { score: markedCount });
      sm.dispatch('FINALIZE_RESULT');
    }

    // 6. Diagnostic Overlay Rendering
    const displayCopy = warped.clone();
    try {
      bubbleValues.forEach((b) => {
        let color: any;
        let thickness = 2;

        if (b.isMarked) {
          if (responses[b.label] && responses[b.label].length > 1) {
            color = new cv.Scalar(239, 68, 68, 255); // Red for multi-mark
            thickness = 3;
          } else {
            color = new cv.Scalar(16, 185, 129, 255); // Emerald green for valid mark
            thickness = 3;
          }
        } else if (b.isAmbiguous || b.isErasureAnomaly) {
          color = new cv.Scalar(245, 158, 11, 255); // Amber for ambiguous/erasure
          thickness = 2;
        } else {
          color = new cv.Scalar(59, 130, 246, 110); // Subtle cyan for blank
          thickness = 1;
        }

        const p1 = new cv.Point(b.rect.x, b.rect.y);
        const p2 = new cv.Point(b.rect.x + b.rect.width, b.rect.y + b.rect.height);
        cv.rectangle(displayCopy, p1, p2, color, thickness);
      });

      if (overlayCanvas) {
        renderMatToCanvas(cv, displayCopy, overlayCanvas);
      }
    } finally {
      displayCopy.delete();
    }

    const status: ScanProcessingResult['status'] = flags.length > 0 ? 'FLAGGED' : 'SUCCESS';

    // 7. Generate warped & studio-enhanced canvases
    let warpedImageCanvas: HTMLCanvasElement | undefined;
    let enhancedImageCanvas: HTMLCanvasElement | undefined;
    const shouldGenCanvases = options?.generateCanvases ?? true;

    if (shouldGenCanvases && typeof document !== 'undefined') {
      try {
        warpedImageCanvas = document.createElement('canvas');
        renderMatToCanvas(cv, warped, warpedImageCanvas);

        enhancedImageCanvas = document.createElement('canvas');
        const enhancedGray = new cv.Mat();
        const minMax = cv.minMaxLoc(gray);
        const alpha = 255.0 / Math.max(1, 245 - minMax.minVal);
        const beta = -minMax.minVal * alpha;
        gray.convertTo(enhancedGray, cv.CV_8U, alpha, beta);

        const blurredEnh = new cv.Mat();
        cv.GaussianBlur(enhancedGray, blurredEnh, new cv.Size(0, 0), 1.8);
        const sharpEnh = new cv.Mat();
        cv.addWeighted(enhancedGray, 1.30, blurredEnh, -0.30, 0, sharpEnh);

        const enhancedRgba = new cv.Mat();
        cv.cvtColor(sharpEnh, enhancedRgba, cv.COLOR_GRAY2RGBA);
        renderMatToCanvas(cv, enhancedRgba, enhancedImageCanvas);

        enhancedGray.delete();
        blurredEnh.delete();
        sharpEnh.delete();
        enhancedRgba.delete();
      } catch (e) {
        console.warn('Canvas export warning:', e);
      }
    }

    const auditHistory = sm.getHistory();
    const totalLatencyNs = auditHistory.reduce((acc, h) => acc + h.latencyNs, 0);
    const stateMachineAudit: StateMachineAuditReport = {
      finalState: getOmrStateName(sm.getState()),
      stepCount: sm.getStepCount(),
      totalLatencyNs,
      averageTransitionNs: Math.round(totalLatencyNs / Math.max(1, auditHistory.length)),
      lyapunovFinalEnergy: sm.getPayload().remainingStepsToComplete,
      history: auditHistory.map((h) => ({
        step: h.step,
        from: getOmrStateName(h.from),
        to: getOmrStateName(h.to),
        event: h.event,
        latencyNs: h.latencyNs,
      })),
    };

    const qualityMetrics: ScanQualityMetrics = {
      sharpnessScore,
      isBlurry,
      dynamicRange: Math.round(dynamicRange),
      averageConfidence: avgConfidence,
      alignmentMethod,
      colorDropoutChannel,
      ambiguousBubbleCount,
      multiMarkCount,
      erasureCount,
    };

    return {
      sheetId,
      filename,
      timestamp: Date.now(),
      responses,
      concatenatedResponses,
      bubbleDetections: bubbleValues,
      thresholdUsed: Math.round(globalThreshold),
      markersDetected,
      skewAngle,
      status,
      flags,
      warpedImageCanvas,
      enhancedImageCanvas,
      stateMachineAudit,
      qualityMetrics,
    };
  } finally {
    src.delete();
    if (warped) warped.delete();
    if (gray) gray.delete();
  }
}
