import { HarmBlockThreshold, HarmCategory, ThinkingLevel, type Part } from '@google/genai';
import fs from 'node:fs/promises';
import { extractFramesFromRemoteVideo } from './ffmpegExtractor';
import {
  ADULT_MODERATION_MODEL,
  ADULT_MODERATION_RESPONSE_SCHEMA,
  createServerGeminiClient,
} from './geminiClient';
import {
  type FrameScanSummary,
  runLocalNudenetVideoAnalysis,
} from './localNudenetEngine';

export type ModerationClassification =
  | 'unscanned'
  | 'safe'
  | 'adult_content'
  | 'suspicious'
  | 'pending_review';

export type ModerationActionTaken =
  | 'safe'
  | 'auto_blocked'
  | 'flagged_only'
  | 'quarantined'
  | 'pending_review'
  | 'manual_unblocked'
  | 'manual_blocked'
  | 'approved_safe'
  | 'scan_error';

export interface ModerationPolicySettings {
  autoScanOnUpload: boolean;
  autoBlockEnabled: boolean;
  adultConfidenceThreshold: number; // e.g. 75
  suspiciousConfidenceThreshold: number; // e.g. 45
  quarantineUncertain: boolean;
  framesPerVideo: number; // 4..16
  useGeminiFallback: boolean; // optional only
}

export const DEFAULT_MODERATION_SETTINGS: ModerationPolicySettings = {
  autoScanOnUpload: true,
  autoBlockEnabled: true,
  adultConfidenceThreshold: 75,
  suspiciousConfidenceThreshold: 45,
  quarantineUncertain: true,
  framesPerVideo: 8,
  useGeminiFallback: false,
};

export interface ModerationScanInput {
  videoId: string;
  videoUrl?: string;
  thumbnailUrl?: string;
  caption?: string;
  description?: string;
  hashtags?: string[];
  category?: string;
  alreadyScannedAt?: string | null;
  forceRescan?: boolean;
  forceTypeScriptOnnx?: boolean;
  scannedByMode?: 'manual' | 'automatic';
  settings?: Partial<ModerationPolicySettings>;
  supabaseAuth?: {
    supabaseUrl: string;
    supabaseApiKey: string;
    adminToken: string;
    adminUserId: string;
  };
}

export interface ModerationScanVerdict {
  videoId: string;
  flagged: boolean;
  classification: Exclude<ModerationClassification, 'unscanned'>;
  actionTaken: ModerationActionTaken;
  autoBlocked: boolean;
  quarantined: boolean;
  category: string;
  severity: string;
  confidence: number;
  reason: string;
  engine: 'nudenet-local-onnx' | 'nudenet-python' | 'gemini-fallback';
  framesAnalyzed: number;
  detectedLabels: string[];
  frameSummaries: FrameScanSummary[];
  durationSeconds: number | null;
  scannedAt: string;
  warnings: string[];
}

export interface QueueJobRecord {
  jobId: string;
  videoId: string;
  caption: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  attempts: number;
  enqueuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  verdict: ModerationScanVerdict | null;
}

export function normalizeModerationSettings(
  raw?: Partial<ModerationPolicySettings> | null
): ModerationPolicySettings {
  const adultConfidenceThreshold = Number(
    raw?.adultConfidenceThreshold ?? DEFAULT_MODERATION_SETTINGS.adultConfidenceThreshold
  );
  const clampedAdult = Number.isFinite(adultConfidenceThreshold)
    ? Math.max(40, Math.min(99, Math.round(adultConfidenceThreshold)))
    : DEFAULT_MODERATION_SETTINGS.adultConfidenceThreshold;

  const suspiciousRaw = Number(
    raw?.suspiciousConfidenceThreshold ?? DEFAULT_MODERATION_SETTINGS.suspiciousConfidenceThreshold
  );
  const clampedSuspicious = Number.isFinite(suspiciousRaw)
    ? Math.max(20, Math.min(clampedAdult - 5, Math.round(suspiciousRaw)))
    : Math.min(clampedAdult - 5, DEFAULT_MODERATION_SETTINGS.suspiciousConfidenceThreshold);

  const framesRaw = Number(raw?.framesPerVideo ?? DEFAULT_MODERATION_SETTINGS.framesPerVideo);
  const clampedFrames = Number.isFinite(framesRaw)
    ? Math.max(2, Math.min(16, Math.round(framesRaw)))
    : DEFAULT_MODERATION_SETTINGS.framesPerVideo;

  return {
    autoScanOnUpload:
      typeof raw?.autoScanOnUpload === 'boolean'
        ? raw.autoScanOnUpload
        : DEFAULT_MODERATION_SETTINGS.autoScanOnUpload,
    autoBlockEnabled:
      typeof raw?.autoBlockEnabled === 'boolean'
        ? raw.autoBlockEnabled
        : DEFAULT_MODERATION_SETTINGS.autoBlockEnabled,
    adultConfidenceThreshold: clampedAdult,
    suspiciousConfidenceThreshold: clampedSuspicious,
    quarantineUncertain:
      typeof raw?.quarantineUncertain === 'boolean'
        ? raw.quarantineUncertain
        : DEFAULT_MODERATION_SETTINGS.quarantineUncertain,
    framesPerVideo: clampedFrames,
    useGeminiFallback:
      typeof raw?.useGeminiFallback === 'boolean'
        ? raw.useGeminiFallback
        : DEFAULT_MODERATION_SETTINGS.useGeminiFallback,
  };
}

async function runOptionalGeminiFallback(options: {
  videoId: string;
  caption?: string;
  description?: string;
  category?: string;
  hashtags?: string[];
  framePaths: string[];
}): Promise<{
  flagged: boolean;
  suspicious: boolean;
  category: string;
  severity: string;
  confidence: number;
  reason: string;
}> {
  const ai = createServerGeminiClient();
  const parts: Part[] = [];

  for (const framePath of options.framePaths.slice(0, 4)) {
    try {
      const buf = await fs.readFile(framePath);
      if (buf.byteLength > 0 && buf.byteLength <= 4 * 1024 * 1024) {
        parts.push({
          inlineData: {
            mimeType: 'image/jpeg',
            data: buf.toString('base64'),
          },
        });
      }
    } catch {
      // Skip unreadable frame
    }
  }

  parts.push({
    text: [
      'Analyze the attached sampled video frames and metadata strictly for pornographic or explicit adult content.',
      `Video ID: ${options.videoId}`,
      options.caption ? `Caption: ${options.caption}` : '',
      options.description ? `Description: ${options.description}` : '',
      options.category ? `Category: ${options.category}` : '',
      options.hashtags && options.hashtags.length > 0 ? `Hashtags: ${options.hashtags.join(' ')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  });

  const response = await ai.models.generateContent({
    model: ADULT_MODERATION_MODEL,
    contents: { role: 'user', parts },
    config: {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      systemInstruction:
        'You are a strict Trust & Safety classifier. Detect pornography, exposed genitalia, or explicit sexual acts. Return strict JSON matching the schema.',
      responseMimeType: 'application/json',
      responseSchema: ADULT_MODERATION_RESPONSE_SCHEMA,
      safetySettings: [
        {
          category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
          threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
        },
      ],
    },
  });

  const blockReason = response.promptFeedback?.blockReason;
  const finishReason = response.candidates?.[0]?.finishReason;
  if (
    blockReason === 'PROHIBITED_CONTENT' ||
    blockReason === 'SAFETY' ||
    finishReason === 'SAFETY' ||
    finishReason === 'PROHIBITED_CONTENT'
  ) {
    return {
      flagged: true,
      suspicious: false,
      category: 'pornography',
      severity: 'critical',
      confidence: 97,
      reason: 'Flagged by optional Gemini safety fallback due to explicit sexual content.',
    };
  }

  const rawText = (response.text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const parsed = JSON.parse(rawText || '{}') as {
    flagged?: boolean;
    category?: string;
    severity?: string;
    confidence?: number;
    reason?: string;
  };
  const conf = Math.max(0, Math.min(100, Math.round(Number(parsed.confidence ?? 0) || 0)));
  return {
    flagged: Boolean(parsed.flagged),
    suspicious: !parsed.flagged && conf >= 45 && String(parsed.category ?? 'none') !== 'none',
    category: String(parsed.category || (parsed.flagged ? 'pornography' : 'none')),
    severity: String(parsed.severity || (parsed.flagged ? 'high' : 'none')),
    confidence: conf,
    reason: String(parsed.reason || '').slice(0, 300),
  };
}

export async function analyzeVideoModeration(
  input: ModerationScanInput
): Promise<ModerationScanVerdict> {
  const settings = normalizeModerationSettings(input.settings);
  const extracted = await extractFramesFromRemoteVideo({
    videoUrl: input.videoUrl,
    thumbnailUrl: input.thumbnailUrl,
    frameCount: settings.framesPerVideo,
  });

  try {
    let classification: Exclude<ModerationClassification, 'unscanned'> = 'safe';
    let flagged = false;
    let confidence = 0;
    let category = 'none';
    let severity = 'none';
    let reason = '';
    let engine: ModerationScanVerdict['engine'] = 'nudenet-local-onnx';
    let detectedLabels: string[] = [];
    let frameSummaries: FrameScanSummary[] = [];
    let framesAnalyzed = extracted.frames.length;

    let localFailedError: unknown = null;
    if (extracted.frames.length > 0) {
      try {
        const local = await runLocalNudenetVideoAnalysis({
          workDir: extracted.workDir,
          frames: extracted.frames,
          adultConfidenceThreshold: settings.adultConfidenceThreshold,
          suspiciousConfidenceThreshold: settings.suspiciousConfidenceThreshold,
          forceTypeScriptOnnx: input.forceTypeScriptOnnx,
        });
        engine = local.engine;
        confidence = local.confidence;
        category = local.category;
        severity = local.severity;
        reason = local.reason;
        detectedLabels = local.detectedLabels;
        frameSummaries = local.frameSummaries;
        framesAnalyzed = local.framesAnalyzed;

        if (local.flaggedAdult && confidence >= settings.adultConfidenceThreshold) {
          flagged = true;
          classification = 'adult_content';
        } else if (local.suspicious) {
          flagged = false;
          classification = settings.quarantineUncertain ? 'pending_review' : 'suspicious';
        } else {
          flagged = false;
          classification = 'safe';
        }
      } catch (err) {
        localFailedError = err;
      }
    }

    const canUseGemini =
      input.scannedByMode !== 'automatic' &&
      settings.useGeminiFallback &&
      Boolean((process.env.GEMINI_API_KEY ?? '').trim());

    if (
      canUseGemini &&
      (localFailedError !== null ||
        extracted.frames.length === 0 ||
        classification === 'pending_review' ||
        classification === 'suspicious')
    ) {
      try {
        const gem = await runOptionalGeminiFallback({
          videoId: input.videoId,
          caption: input.caption,
          description: input.description,
          category: input.category,
          hashtags: input.hashtags,
          framePaths: extracted.frames.map((f) => f.filePath),
        });
        engine = 'gemini-fallback';
        confidence = gem.confidence;
        category = gem.category;
        severity = gem.severity;
        reason = gem.reason || reason;
        if (gem.flagged && gem.confidence >= settings.adultConfidenceThreshold) {
          flagged = true;
          classification = 'adult_content';
        } else if (gem.suspicious || (gem.flagged && gem.confidence >= settings.suspiciousConfidenceThreshold)) {
          flagged = false;
          classification = settings.quarantineUncertain ? 'pending_review' : 'suspicious';
        } else if (localFailedError !== null || extracted.frames.length === 0) {
          flagged = false;
          classification = 'safe';
        }
      } catch (gemErr) {
        if (localFailedError !== null) {
          throw gemErr;
        }
      }
    } else if (localFailedError !== null) {
      throw localFailedError;
    } else if (extracted.frames.length === 0) {
      throw new Error(
        extracted.warnings[0] ||
          'No video or thumbnail frames could be extracted for moderation scanning.'
      );
    }

    const shouldAutoBlock =
      classification === 'adult_content' &&
      confidence >= settings.adultConfidenceThreshold &&
      settings.autoBlockEnabled;
    const shouldQuarantine =
      !shouldAutoBlock &&
      (classification === 'pending_review' || classification === 'suspicious') &&
      settings.quarantineUncertain;

    let actionTaken: ModerationActionTaken = 'safe';
    if (shouldAutoBlock) actionTaken = 'auto_blocked';
    else if (classification === 'adult_content') actionTaken = 'flagged_only';
    else if (shouldQuarantine) actionTaken = 'quarantined';
    else if (classification === 'pending_review' || classification === 'suspicious') {
      actionTaken = 'pending_review';
    }

    return {
      videoId: input.videoId,
      flagged,
      classification,
      actionTaken,
      autoBlocked: shouldAutoBlock,
      quarantined: shouldQuarantine,
      category,
      severity,
      confidence,
      reason,
      engine,
      framesAnalyzed,
      detectedLabels,
      frameSummaries,
      durationSeconds: extracted.durationSeconds,
      scannedAt: new Date().toISOString(),
      warnings: extracted.warnings,
    };
  } finally {
    await extracted.cleanup();
  }
}

export async function persistVerdictFromServerQueue(
  input: ModerationScanInput,
  verdict: ModerationScanVerdict
): Promise<void> {
  const auth = input.supabaseAuth;
  if (!auth) return;

  const headers = {
    apikey: auth.supabaseApiKey,
    Authorization: `Bearer ${auth.adminToken}`,
    'Content-Type': 'application/json',
  };

  const basePayload = {
    p_video_id: verdict.videoId,
    p_classification: verdict.classification,
    p_is_adult_flagged: verdict.flagged,
    p_confidence: verdict.confidence,
    p_category: verdict.category,
    p_reason: verdict.reason,
    p_action_taken: verdict.actionTaken,
    p_engine: verdict.engine,
    p_frames_analyzed: verdict.framesAnalyzed,
    p_auto_block: verdict.autoBlocked,
    p_quarantine: verdict.quarantined,
    p_frame_summaries: verdict.frameSummaries,
    p_scanned_at: verdict.scannedAt,
  };

  // Attempt 1: SQL Migration v16 atomic RPC (includes p_scanned_by_mode + scan_status sync)
  const rpcV16Res = await fetch(`${auth.supabaseUrl}/rest/v1/rpc/admin_record_moderation_result`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...basePayload,
      p_scanned_by_mode: input.scannedByMode ?? 'manual',
    }),
  });

  if (rpcV16Res.ok) {
    return;
  }

  // Attempt 2: Pre-v16 13-arg RPC signature fallback
  const rpcV15Res = await fetch(`${auth.supabaseUrl}/rest/v1/rpc/admin_record_moderation_result`, {
    method: 'POST',
    headers,
    body: JSON.stringify(basePayload),
  });

  if (rpcV15Res.ok) {
    return;
  }

  // Fallback for pre-v15 DBs: call v14 adult flag + v11 moderation block/hide RPCs + blade_settings history
  await fetch(`${auth.supabaseUrl}/rest/v1/rpc/admin_set_video_adult_flag`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      p_video_id: verdict.videoId,
      p_is_flagged: verdict.flagged,
      p_reason: verdict.reason || null,
      p_category: verdict.category || null,
      p_confidence: verdict.confidence,
      p_scanned_at: verdict.scannedAt,
    }),
  }).catch(() => undefined);

  if (verdict.autoBlocked) {
    await fetch(`${auth.supabaseUrl}/rest/v1/rpc/admin_set_video_moderation`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        p_video_id: verdict.videoId,
        p_status: 'blocked',
      }),
    }).catch(() => undefined);
  } else if (verdict.quarantined) {
    await fetch(`${auth.supabaseUrl}/rest/v1/rpc/admin_set_video_moderation`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        p_video_id: verdict.videoId,
        p_status: 'hidden',
      }),
    }).catch(() => undefined);
  }

  // Persist into blade_settings fallback maps so dashboard tabs & history stay live immediately
  try {
    const getMap = async <T>(key: string, empty: T): Promise<T> => {
      const r = await fetch(
        `${auth.supabaseUrl}/rest/v1/blade_settings?select=value&key=eq.${encodeURIComponent(key)}&limit=1`,
        { method: 'GET', headers }
      );
      if (!r.ok) return empty;
      const rows = (await r.json().catch(() => [])) as Array<{ value?: T }>;
      return rows[0]?.value ?? empty;
    };

    const upsertMap = async (key: string, value: unknown) => {
      await fetch(`${auth.supabaseUrl}/rest/v1/blade_settings?on_conflict=key`, {
        method: 'POST',
        headers: {
          ...headers,
          Prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify({
          key,
          value,
          updated_at: new Date().toISOString(),
        }),
      });
    };

    const flags = await getMap<Record<string, unknown>>('adult_moderation_flags', {});
    const scanStatus = verdict.autoBlocked
      ? 'BLOCKED'
      : verdict.flagged || verdict.classification !== 'safe'
        ? 'ADULT_DETECTED'
        : 'SAFE';
    flags[verdict.videoId] = {
      flagged: verdict.flagged,
      classification: verdict.classification,
      scanStatus,
      scannedByMode: input.scannedByMode ?? 'manual',
      actionTaken: verdict.actionTaken,
      autoBlocked: verdict.autoBlocked,
      quarantined: verdict.quarantined,
      reason: verdict.reason,
      category: verdict.category,
      confidence: verdict.confidence,
      engine: verdict.engine,
      framesAnalyzed: verdict.framesAnalyzed,
      detectedLabels: verdict.detectedLabels,
      scannedAt: verdict.scannedAt,
    };
    await upsertMap('adult_moderation_flags', flags);

    const history = await getMap<Array<Record<string, unknown>>>('adult_moderation_history', []);
    const nextHistory = [
      {
        id: `${verdict.videoId}-${Date.now()}`,
        videoId: verdict.videoId,
        caption: input.caption || '',
        classification: verdict.classification,
        confidence: verdict.confidence,
        actionTaken: verdict.actionTaken,
        engine: verdict.engine,
        framesAnalyzed: verdict.framesAnalyzed,
        reason: verdict.reason,
        actorId: auth.adminUserId,
        createdAt: verdict.scannedAt,
      },
      ...history,
    ].slice(0, 250);
    await upsertMap('adult_moderation_history', nextHistory);
  } catch {
    // Non-fatal fallback sync
  }
}

class ModerationBackgroundQueue {
  private readonly jobs = new Map<string, QueueJobRecord>();
  private readonly pendingQueue: Array<{ jobId: string; input: ModerationScanInput }> = [];
  private activeCount = 0;
  private readonly maxConcurrency = 2;

  enqueue(items: ModerationScanInput[]): {
    enqueuedCount: number;
    skippedDuplicates: number;
    jobIds: string[];
  } {
    let enqueuedCount = 0;
    let skippedDuplicates = 0;
    const jobIds: string[] = [];

    for (const item of items) {
      const videoId = item.videoId.trim();
      if (!videoId) continue;

      // Avoid duplicate active/queued jobs for the same video
      const existingActive = Array.from(this.jobs.values()).find(
        (j) => j.videoId === videoId && (j.status === 'queued' || j.status === 'processing')
      );
      if (existingActive) {
        skippedDuplicates += 1;
        continue;
      }

      // Avoid duplicate scanning of already scanned videos unless forceRescan
      if (!item.forceRescan && item.alreadyScannedAt) {
        skippedDuplicates += 1;
        continue;
      }

      const jobId = `mod_${videoId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const record: QueueJobRecord = {
        jobId,
        videoId,
        caption: item.caption ?? '',
        status: 'queued',
        attempts: 0,
        enqueuedAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
        error: null,
        verdict: null,
      };
      this.jobs.set(jobId, record);
      this.pendingQueue.push({ jobId, input: item });
      jobIds.push(jobId);
      enqueuedCount += 1;
    }

    this.pruneOldCompleted();
    this.pump();
    return { enqueuedCount, skippedDuplicates, jobIds };
  }

  getSnapshot() {
    const all = Array.from(this.jobs.values()).sort((a, b) =>
      b.enqueuedAt.localeCompare(a.enqueuedAt)
    );
    return {
      queued: all.filter((j) => j.status === 'queued').length,
      processing: all.filter((j) => j.status === 'processing').length,
      completed: all.filter((j) => j.status === 'completed').length,
      failed: all.filter((j) => j.status === 'failed').length,
      activeVideoIds: all
        .filter((j) => j.status === 'queued' || j.status === 'processing')
        .map((j) => j.videoId),
      jobs: all.slice(0, 80),
    };
  }

  clearFinished() {
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === 'completed' || job.status === 'failed') {
        this.jobs.delete(id);
      }
    }
  }

  private pruneOldCompleted() {
    if (this.jobs.size <= 150) return;
    const finished = Array.from(this.jobs.values())
      .filter((j) => j.status === 'completed' || j.status === 'failed')
      .sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt));
    for (const j of finished.slice(0, Math.max(0, this.jobs.size - 120))) {
      this.jobs.delete(j.jobId);
    }
  }

  private pump() {
    while (this.activeCount < this.maxConcurrency && this.pendingQueue.length > 0) {
      const nextItem = this.pendingQueue.shift();
      if (!nextItem) break;
      this.activeCount += 1;
      void this.runJob(nextItem.jobId, nextItem.input).finally(() => {
        this.activeCount = Math.max(0, this.activeCount - 1);
        this.pump();
      });
    }
  }

  private async runJob(jobId: string, input: ModerationScanInput) {
    const job = this.jobs.get(jobId);
    if (!job) return;

    job.status = 'processing';
    job.startedAt = new Date().toISOString();

    const maxRetries = 2;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      job.attempts = attempt;
      try {
        const verdict = await analyzeVideoModeration(input);
        await persistVerdictFromServerQueue(input, verdict);
        job.status = 'completed';
        job.verdict = verdict;
        job.finishedAt = new Date().toISOString();
        return;
      } catch (err) {
        lastError = err;
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 1200 * attempt));
        }
      }
    }

    job.status = 'failed';
    job.error = lastError instanceof Error ? lastError.message : 'Background video scan failed.';
    job.finishedAt = new Date().toISOString();
  }
}

export const moderationBackgroundQueue = new ModerationBackgroundQueue();
