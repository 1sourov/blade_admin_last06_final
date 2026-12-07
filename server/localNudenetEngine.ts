import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import type { ExtractedVideoFrame } from './ffmpegExtractor';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MODEL_DIR = path.resolve(__dirname, 'models');
const MODEL_FILE = path.join(MODEL_DIR, 'nudenet_320n.onnx');
const PYTHON_WORKER = path.resolve(__dirname, 'python', 'nudenet_worker.py');
const MODEL_INPUT_SIZE = 320;

export const NUDENET_LABELS = [
  'FEMALE_GENITALIA_COVERED',
  'FACE_FEMALE',
  'BUTTOCKS_EXPOSED',
  'FEMALE_BREAST_EXPOSED',
  'FEMALE_GENITALIA_EXPOSED',
  'MALE_BREAST_EXPOSED',
  'ANUS_EXPOSED',
  'FEET_EXPOSED',
  'BELLY_COVERED',
  'FEET_COVERED',
  'ARMPITS_COVERED',
  'ARMPITS_EXPOSED',
  'FACE_MALE',
  'BELLY_EXPOSED',
  'MALE_GENITALIA_EXPOSED',
  'ANUS_COVERED',
  'FEMALE_BREAST_COVERED',
  'BUTTOCKS_COVERED',
] as const;

export type NudeNetLabel = (typeof NUDENET_LABELS)[number];

// Explicit sexual/pornographic exposed classes
const EXPLICIT_ADULT_CLASSES = new Set<string>([
  'FEMALE_GENITALIA_EXPOSED',
  'MALE_GENITALIA_EXPOSED',
  'ANUS_EXPOSED',
  'FEMALE_BREAST_EXPOSED',
  'BUTTOCKS_EXPOSED',
]);

// Borderline / suggestive covered classes that trigger suspicious/review quarantine
const SUGGESTIVE_REVIEW_CLASSES = new Set<string>([
  'FEMALE_GENITALIA_COVERED',
  'ANUS_COVERED',
  'FEMALE_BREAST_COVERED',
  'BUTTOCKS_COVERED',
]);

export interface NudeNetDetection {
  label: string;
  score: number; // 0..1
  box: [number, number, number, number];
}

export interface FrameScanSummary {
  timestampSeconds: number | null;
  source: 'ffmpeg-frame' | 'thumbnail';
  confidence: number; // 0..100 adult score for this frame
  explicitLabels: string[];
  suggestiveLabels: string[];
  detectionsCount: number;
}

export interface LocalVideoClassification {
  engine: 'nudenet-local-onnx' | 'nudenet-python';
  confidence: number; // 0..100
  flaggedAdult: boolean;
  suspicious: boolean;
  category: string;
  severity: 'none' | 'low' | 'medium' | 'high' | 'critical';
  reason: string;
  detectedLabels: string[];
  frameSummaries: FrameScanSummary[];
  framesAnalyzed: number;
}

let sessionPromise: Promise<ort.InferenceSession> | null = null;
let cachedPythonNudenetAvailable: boolean | null = null;

export async function isPythonNudenetAvailable(): Promise<boolean> {
  if (cachedPythonNudenetAvailable !== null) return cachedPythonNudenetAvailable;
  try {
    await execFileAsync('python3', ['-c', 'import nudenet'], { timeout: 6000 });
    cachedPythonNudenetAvailable = true;
  } catch {
    cachedPythonNudenetAvailable = false;
  }
  return cachedPythonNudenetAvailable;
}

export async function hasLocalOnnxModelFile(): Promise<boolean> {
  try {
    const st = await fs.stat(MODEL_FILE);
    return st.size > 1_000_000;
  } catch {
    return false;
  }
}

async function getOnnxSession(): Promise<ort.InferenceSession> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const exists = await hasLocalOnnxModelFile();
      if (!exists) {
        throw new Error(
          'Local NudeNet ONNX model (server/models/nudenet_320n.onnx) was not found.'
        );
      }
      return ort.InferenceSession.create(MODEL_FILE, {
        executionProviders: ['cpu'],
      });
    })().catch((err) => {
      sessionPromise = null;
      throw err;
    });
  }
  return sessionPromise;
}

function iou(a: [number, number, number, number], b: [number, number, number, number]): number {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const inter = interW * interH;
  const union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

function nonMaxSuppression(
  boxes: [number, number, number, number][],
  scores: number[],
  scoreThreshold = 0.25,
  iouThreshold = 0.45
): number[] {
  const order = scores
    .map((score, idx) => ({ score, idx }))
    .filter((item) => item.score >= scoreThreshold)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.idx);

  const selected: number[] = [];
  const suppressed = new Set<number>();

  for (const idx of order) {
    if (suppressed.has(idx)) continue;
    selected.push(idx);
    for (const otherIdx of order) {
      if (otherIdx === idx || suppressed.has(otherIdx)) continue;
      if (iou(boxes[idx], boxes[otherIdx]) > iouThreshold) {
        suppressed.add(otherIdx);
      }
    }
  }
  return selected;
}

async function detectFrameWithOnnx(imagePath: string): Promise<NudeNetDetection[]> {
  const session = await getOnnxSession();
  const imgMeta = await sharp(imagePath).metadata();
  const origW = imgMeta.width ?? MODEL_INPUT_SIZE;
  const origH = imgMeta.height ?? MODEL_INPUT_SIZE;
  const maxSide = Math.max(origW, origH, 1);
  const xPad = maxSide - origW;
  const yPad = maxSide - origH;

  // Match NudeNet v3 preprocessing: black bottom/right square pad -> resize 320x320 -> RGB float32 [0..1] NCHW
  const { data } = await sharp(imagePath)
    .removeAlpha()
    .extend({
      top: 0,
      left: 0,
      right: xPad,
      bottom: yPad,
      background: { r: 0, g: 0, b: 0 },
    })
    .resize(MODEL_INPUT_SIZE, MODEL_INPUT_SIZE, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixelCount = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
  const tensorData = new Float32Array(3 * pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const base = i * 3;
    tensorData[i] = data[base] / 255.0; // R
    tensorData[pixelCount + i] = data[base + 1] / 255.0; // G
    tensorData[2 * pixelCount + i] = data[base + 2] / 255.0; // B
  }

  const inputName = session.inputNames[0] ?? 'images';
  const outputName = session.outputNames[0] ?? 'output0';
  const inputTensor = new ort.Tensor('float32', tensorData, [
    1,
    3,
    MODEL_INPUT_SIZE,
    MODEL_INPUT_SIZE,
  ]);
  const outputs = await session.run({ [inputName]: inputTensor });
  const outputTensor = outputs[outputName];
  if (!outputTensor) return [];

  const dims = outputTensor.dims; // [1, 22, 2100]
  const numChannels = dims[1] ?? 22;
  const numAnchors = dims[2] ?? 2100;
  const raw = outputTensor.data as Float32Array;

  const boxes: [number, number, number, number][] = [];
  const scores: number[] = [];
  const classIds: number[] = [];

  for (let a = 0; a < numAnchors; a += 1) {
    let bestScore = 0;
    let bestClass = -1;
    for (let c = 4; c < numChannels; c += 1) {
      const s = raw[c * numAnchors + a];
      if (s > bestScore) {
        bestScore = s;
        bestClass = c - 4;
      }
    }

    if (bestScore >= 0.2 && bestClass >= 0 && bestClass < NUDENET_LABELS.length) {
      const cx = raw[0 * numAnchors + a];
      const cy = raw[1 * numAnchors + a];
      const w = raw[2 * numAnchors + a];
      const h = raw[3 * numAnchors + a];

      let x = (cx - w / 2) * ((origW + xPad) / MODEL_INPUT_SIZE);
      let y = (cy - h / 2) * ((origH + yPad) / MODEL_INPUT_SIZE);
      let bw = w * ((origW + xPad) / MODEL_INPUT_SIZE);
      let bh = h * ((origH + yPad) / MODEL_INPUT_SIZE);

      x = Math.max(0, Math.min(x, origW));
      y = Math.max(0, Math.min(y, origH));
      bw = Math.max(0, Math.min(bw, origW - x));
      bh = Math.max(0, Math.min(bh, origH - y));

      boxes.push([Math.round(x), Math.round(y), Math.round(bw), Math.round(bh)]);
      scores.push(bestScore);
      classIds.push(bestClass);
    }
  }

  const kept = nonMaxSuppression(boxes, scores, 0.25, 0.45);
  return kept.map((idx) => ({
    label: NUDENET_LABELS[classIds[idx]],
    score: Number(scores[idx].toFixed(4)),
    box: boxes[idx],
  }));
}

async function detectFramesWithPython(
  workDir: string,
  framePaths: string[]
): Promise<Map<string, NudeNetDetection[]>> {
  const manifestPath = path.join(workDir, 'frames_manifest.json');
  await fs.writeFile(manifestPath, JSON.stringify(framePaths), 'utf8');
  const { stdout } = await execFileAsync('python3', [PYTHON_WORKER, manifestPath], {
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout) as {
    results?: Array<{ path: string; detections: Array<{ class: string; score: number; box: [number, number, number, number] }> }>;
  };
  const map = new Map<string, NudeNetDetection[]>();
  for (const row of parsed.results ?? []) {
    map.set(
      row.path,
      (row.detections ?? []).map((d) => ({
        label: d.class,
        score: Number(d.score ?? 0),
        box: d.box ?? [0, 0, 0, 0],
      }))
    );
  }
  return map;
}

function scoreFrameDetections(detections: NudeNetDetection[]): {
  adultConfidence: number;
  suggestiveConfidence: number;
  explicitLabels: string[];
  suggestiveLabels: string[];
} {
  let maxExplicit = 0;
  let maxGenitalOrAnus = 0;
  let maxSuggestive = 0;
  const explicitLabels = new Set<string>();
  const suggestiveLabels = new Set<string>();

  for (const det of detections) {
    if (EXPLICIT_ADULT_CLASSES.has(det.label)) {
      explicitLabels.add(det.label);
      if (det.score > maxExplicit) maxExplicit = det.score;
      if (
        det.label === 'FEMALE_GENITALIA_EXPOSED' ||
        det.label === 'MALE_GENITALIA_EXPOSED' ||
        det.label === 'ANUS_EXPOSED'
      ) {
        if (det.score > maxGenitalOrAnus) maxGenitalOrAnus = det.score;
      }
    } else if (SUGGESTIVE_REVIEW_CLASSES.has(det.label)) {
      suggestiveLabels.add(det.label);
      if (det.score > maxSuggestive) maxSuggestive = det.score;
    }
  }

  // Amplify strong genitalia/anus detections slightly while capping at 99%
  const rawAdult = maxGenitalOrAnus > 0.35 ? Math.min(0.99, maxGenitalOrAnus * 1.12) : maxExplicit;
  // Covered suggestive detections alone stay capped in review territory unless explicit anatomy appears
  const suggestiveScore = Math.min(0.68, maxSuggestive * 0.82);

  return {
    adultConfidence: Math.round(rawAdult * 100),
    suggestiveConfidence: Math.round(suggestiveScore * 100),
    explicitLabels: Array.from(explicitLabels),
    suggestiveLabels: Array.from(suggestiveLabels),
  };
}

export async function runLocalNudenetVideoAnalysis(options: {
  workDir: string;
  frames: ExtractedVideoFrame[];
  adultConfidenceThreshold: number;
  suspiciousConfidenceThreshold: number;
  forceTypeScriptOnnx?: boolean;
}): Promise<LocalVideoClassification> {
  const { workDir, frames, forceTypeScriptOnnx = false } = options;
  if (frames.length === 0) {
    throw new Error('No video or thumbnail frames extracted for local AI moderation.');
  }

  let engine: 'nudenet-local-onnx' | 'nudenet-python' = 'nudenet-local-onnx';
  let pyResults: Map<string, NudeNetDetection[]> | null = null;

  if (!forceTypeScriptOnnx && (await isPythonNudenetAvailable())) {
    try {
      pyResults = await detectFramesWithPython(
        workDir,
        frames.map((f) => f.filePath)
      );
      engine = 'nudenet-python';
    } catch {
      pyResults = null;
    }
  }

  const frameSummaries: FrameScanSummary[] = [];
  const allDetectedLabels = new Set<string>();
  let peakAdultConfidence = 0;
  let peakSuggestiveConfidence = 0;
  let explicitFrameHits = 0;
  let suggestiveFrameHits = 0;

  for (const frame of frames) {
    const detections = pyResults
      ? pyResults.get(frame.filePath) ?? []
      : await detectFrameWithOnnx(frame.filePath);

    const scored = scoreFrameDetections(detections);
    const frameConfidence = Math.max(scored.adultConfidence, scored.suggestiveConfidence);

    if (scored.adultConfidence > peakAdultConfidence) {
      peakAdultConfidence = scored.adultConfidence;
    }
    if (scored.suggestiveConfidence > peakSuggestiveConfidence) {
      peakSuggestiveConfidence = scored.suggestiveConfidence;
    }
    if (scored.explicitLabels.length > 0 && scored.adultConfidence >= 35) {
      explicitFrameHits += 1;
    }
    if (scored.suggestiveLabels.length > 0 && scored.suggestiveConfidence >= 35) {
      suggestiveFrameHits += 1;
    }

    scored.explicitLabels.forEach((l) => allDetectedLabels.add(l));
    scored.suggestiveLabels.forEach((l) => allDetectedLabels.add(l));

    frameSummaries.push({
      timestampSeconds: frame.timestampSeconds,
      source: frame.source,
      confidence: frameConfidence,
      explicitLabels: scored.explicitLabels,
      suggestiveLabels: scored.suggestiveLabels,
      detectionsCount: detections.length,
    });
  }

  // Multi-frame consistency boost when multiple sampled frames show explicit content
  const multiFrameBonus = explicitFrameHits >= 2 ? Math.min(10, (explicitFrameHits - 1) * 4) : 0;
  const effectiveAdultConfidence =
    peakAdultConfidence > 0 ? Math.min(99, peakAdultConfidence + multiFrameBonus) : 0;
  const combinedConfidence = Math.max(effectiveAdultConfidence, peakSuggestiveConfidence);

  const detectedLabels = Array.from(allDetectedLabels);
  const explicitFound = detectedLabels.filter((l) => EXPLICIT_ADULT_CLASSES.has(l));
  const adultThreshold = Math.max(40, Math.min(99, options.adultConfidenceThreshold));
  const suspiciousThreshold = Math.max(20, Math.min(adultThreshold - 5, options.suspiciousConfidenceThreshold));

  if (explicitFound.length > 0 && effectiveAdultConfidence >= adultThreshold) {
    const hasHardPornLabels =
      explicitFound.includes('FEMALE_GENITALIA_EXPOSED') ||
      explicitFound.includes('MALE_GENITALIA_EXPOSED') ||
      explicitFound.includes('ANUS_EXPOSED');
    return {
      engine,
      confidence: effectiveAdultConfidence,
      flaggedAdult: true,
      suspicious: false,
      category: hasHardPornLabels ? 'pornography' : 'explicit_nudity',
      severity: hasHardPornLabels || effectiveAdultConfidence >= 88 ? 'critical' : 'high',
      reason: `Detected explicit adult content (${explicitFound.join(', ')}) across ${explicitFrameHits || 1}/${frames.length} analyzed frames (${effectiveAdultConfidence}% confidence).`,
      detectedLabels,
      frameSummaries,
      framesAnalyzed: frames.length,
    };
  }

  if (
    (explicitFound.length > 0 && effectiveAdultConfidence >= suspiciousThreshold) ||
    (suggestiveFrameHits > 0 && peakSuggestiveConfidence >= suspiciousThreshold)
  ) {
    return {
      engine,
      confidence: combinedConfidence,
      flaggedAdult: false,
      suspicious: true,
      category: 'suggestive_review',
      severity: 'medium',
      reason: `Uncertain/suggestive imagery (${detectedLabels.join(', ') || 'borderline frame'}) detected (${combinedConfidence}% confidence). Quarantined for manual admin review.`,
      detectedLabels,
      frameSummaries,
      framesAnalyzed: frames.length,
    };
  }

  return {
    engine,
    confidence: combinedConfidence,
    flaggedAdult: false,
    suspicious: false,
    category: 'none',
    severity: 'none',
    reason: `No pornographic or explicit adult content detected across ${frames.length} sampled video frames.`,
    detectedLabels,
    frameSummaries,
    framesAnalyzed: frames.length,
  };
}
