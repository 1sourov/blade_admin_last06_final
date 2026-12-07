import express, { type Request, type Response } from 'express';
import { requireBladeAdmin } from './adminAuth';
import { autoScannerScheduler } from './autoScannerScheduler';
import { checkFfmpegBinaries } from './ffmpegExtractor';
import { ADULT_MODERATION_MODEL } from './geminiClient';
import { hasLocalOnnxModelFile, isPythonNudenetAvailable } from './localNudenetEngine';
import {
  analyzeVideoModeration,
  moderationBackgroundQueue,
  normalizeModerationSettings,
  type ModerationPolicySettings,
  type ModerationScanInput,
} from './moderationQueue';

export function createModerationRouter(): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: '2mb' }));
  router.use((req, res, next) => {
    requireBladeAdmin(req, res, () => {
      const supabaseUrl = typeof res.locals.supabaseUrl === 'string' ? res.locals.supabaseUrl : '';
      const supabaseApiKey =
        typeof res.locals.supabaseApiKey === 'string' ? res.locals.supabaseApiKey : '';
      const adminToken = typeof res.locals.adminToken === 'string' ? res.locals.adminToken : '';
      const adminUserId = typeof res.locals.adminUserId === 'string' ? res.locals.adminUserId : '';
      const refreshToken = String(req.header('x-supabase-refresh-token') ?? '').trim();
      if (supabaseUrl && supabaseApiKey && adminToken && adminUserId) {
        autoScannerScheduler.captureAdminSession({
          supabaseUrl,
          supabaseApiKey,
          accessToken: adminToken,
          refreshToken: refreshToken || undefined,
          adminUserId,
        });
      }
      next();
    }).catch((err) => {
      if (!res.headersSent) {
        res.status(401).json({
          error: err instanceof Error ? err.message : 'Administrator verification failed.',
        });
      }
    });
  });

  router.get('/status', async (_req: Request, res: Response) => {
    const [bins, onnxReady, pyReady] = await Promise.all([
      checkFfmpegBinaries(),
      hasLocalOnnxModelFile(),
      isPythonNudenetAvailable(),
    ]);
    const geminiConfigured = Boolean((process.env.GEMINI_API_KEY ?? '').trim());
    const activeLocalEngine = pyReady
      ? 'nudenet-python'
      : onnxReady
      ? 'nudenet-local-onnx'
      : 'unavailable';

    res.json({
      configured: onnxReady || pyReady || geminiConfigured,
      ffmpegAvailable: Boolean(bins.ffmpeg),
      ffprobeAvailable: Boolean(bins.ffprobe),
      localOnnxAvailable: onnxReady,
      pythonNudenetAvailable: pyReady,
      activeLocalEngine,
      geminiFallbackConfigured: geminiConfigured,
      model: activeLocalEngine !== 'unavailable' ? 'NudeNet v3 (320n.onnx) + FFmpeg' : ADULT_MODERATION_MODEL,
      autoDeleteEnabled: false,
      queue: moderationBackgroundQueue.getSnapshot(),
    });
  });

  router.get('/queue', (_req: Request, res: Response) => {
    res.json(moderationBackgroundQueue.getSnapshot());
  });

  router.post('/queue/clear', (_req: Request, res: Response) => {
    moderationBackgroundQueue.clearFinished();
    res.json({ ok: true, queue: moderationBackgroundQueue.getSnapshot() });
  });

  // -------------------------------------------------------------------------
  // AUTOMATIC VIDEO SCANNER SCHEDULER (SEPARATE FROM MANUAL SCANNER)
  // -------------------------------------------------------------------------

  router.get('/auto-scanner/status', async (_req: Request, res: Response) => {
    try {
      res.json(await autoScannerScheduler.getStatusSnapshot());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to read automatic scanner status.',
      });
    }
  });

  router.post('/auto-scanner/config', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        enabled?: unknown;
        intervalMinutes?: unknown;
        batchSize?: unknown;
        schemaHints?: Record<string, unknown> | null;
      };
      const snapshot = await autoScannerScheduler.updateConfig(body);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to update automatic scanner configuration.',
      });
    }
  });

  router.post('/auto-scanner/start', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        intervalMinutes?: unknown;
        batchSize?: unknown;
        runImmediately?: boolean;
        schemaHints?: Record<string, unknown> | null;
      };
      const snapshot = await autoScannerScheduler.start(body);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to start automatic scanner.',
      });
    }
  });

  router.post('/auto-scanner/stop', async (_req: Request, res: Response) => {
    try {
      res.json(await autoScannerScheduler.stop());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to stop automatic scanner.',
      });
    }
  });

  router.post('/auto-scanner/trigger-now', async (_req: Request, res: Response) => {
    try {
      res.json(await autoScannerScheduler.triggerNow());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to trigger automatic scan cycle.',
      });
    }
  });

  router.post('/auto-scanner/sync-session', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { schemaHints?: Record<string, unknown> | null };
      if (body.schemaHints) {
        await autoScannerScheduler.updateConfig({ schemaHints: body.schemaHints });
      }
      res.json({ ok: true, status: await autoScannerScheduler.getStatusSnapshot() });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to sync session for automatic scanner.',
      });
    }
  });

  router.get('/auto-scanner/runs', async (_req: Request, res: Response) => {
    try {
      res.json({ runs: await autoScannerScheduler.fetchRecentRuns() });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to fetch automatic scanner runs.',
      });
    }
  });

  router.post('/auto-scanner/notify-upload', (_req: Request, res: Response) => {
    autoScannerScheduler.notifyUpload();
    res.json({ ok: true });
  });

  router.get('/auto-scanner/events', async (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (event: string, payload: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      const initial = await autoScannerScheduler.getStatusSnapshot();
      writeEvent('scanner:status', initial);
    } catch {
      // Keep SSE connection open
    }

    const unsubscribe = autoScannerScheduler.subscribeEvents((event, payload) => {
      writeEvent(event, payload);
    });

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 20_000);
    keepalive.unref?.();

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
      if (!res.writableEnded) {
        res.end();
      }
    });
  });

  router.post('/enqueue', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      videos?: Array<{
        videoId?: unknown;
        videoUrl?: unknown;
        thumbnailUrl?: unknown;
        caption?: unknown;
        description?: unknown;
        hashtags?: unknown;
        category?: unknown;
        alreadyScannedAt?: unknown;
      }>;
      forceRescan?: unknown;
      settings?: Partial<ModerationPolicySettings>;
    };

    const forceRescan = Boolean(body.forceRescan);
    const settings = normalizeModerationSettings(body.settings);
    const rawVideos = Array.isArray(body.videos) ? body.videos : [];
    if (rawVideos.length === 0) {
      res.status(400).json({ error: 'At least one video item is required to enqueue moderation.' });
      return;
    }

    const supabaseUrl = typeof res.locals.supabaseUrl === 'string' ? res.locals.supabaseUrl : '';
    const supabaseApiKey =
      typeof res.locals.supabaseApiKey === 'string' ? res.locals.supabaseApiKey : '';
    const adminToken = typeof res.locals.adminToken === 'string' ? res.locals.adminToken : '';
    const adminUserId = typeof res.locals.adminUserId === 'string' ? res.locals.adminUserId : '';

    const items: ModerationScanInput[] = rawVideos
      .slice(0, 200)
      .map((item) => ({
        videoId: typeof item.videoId === 'string' ? item.videoId.trim() : '',
        videoUrl: typeof item.videoUrl === 'string' ? item.videoUrl.trim() : '',
        thumbnailUrl: typeof item.thumbnailUrl === 'string' ? item.thumbnailUrl.trim() : '',
        caption: typeof item.caption === 'string' ? item.caption.trim().slice(0, 500) : '',
        description:
          typeof item.description === 'string' ? item.description.trim().slice(0, 1000) : '',
        category: typeof item.category === 'string' ? item.category.trim().slice(0, 120) : '',
        hashtags: Array.isArray(item.hashtags)
          ? item.hashtags.filter((h): h is string => typeof h === 'string').slice(0, 25)
          : [],
        alreadyScannedAt:
          typeof item.alreadyScannedAt === 'string' && item.alreadyScannedAt.trim()
            ? item.alreadyScannedAt.trim()
            : null,
        forceRescan,
        settings,
        supabaseAuth:
          supabaseUrl && supabaseApiKey && adminToken
            ? { supabaseUrl, supabaseApiKey, adminToken, adminUserId }
            : undefined,
      }))
      .filter((item) => Boolean(item.videoId));

    const result = moderationBackgroundQueue.enqueue(items);
    res.json({
      ...result,
      queue: moderationBackgroundQueue.getSnapshot(),
    });
  });

  router.post('/scan-video', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      videoId?: unknown;
      videoUrl?: unknown;
      thumbnailUrl?: unknown;
      caption?: unknown;
      description?: unknown;
      hashtags?: unknown;
      category?: unknown;
      settings?: Partial<ModerationPolicySettings>;
    };

    const videoId = typeof body.videoId === 'string' ? body.videoId.trim() : '';
    const videoUrl = typeof body.videoUrl === 'string' ? body.videoUrl.trim() : '';
    const thumbnailUrl = typeof body.thumbnailUrl === 'string' ? body.thumbnailUrl.trim() : '';
    const caption = typeof body.caption === 'string' ? body.caption.trim().slice(0, 500) : '';
    const description =
      typeof body.description === 'string' ? body.description.trim().slice(0, 1000) : '';
    const category = typeof body.category === 'string' ? body.category.trim().slice(0, 120) : '';
    const hashtags = Array.isArray(body.hashtags)
      ? body.hashtags
          .filter((h): h is string => typeof h === 'string')
          .map((h) => h.trim())
          .filter(Boolean)
          .slice(0, 25)
      : [];

    if (!videoId) {
      res.status(400).json({ error: 'videoId is required for adult content scanning.' });
      return;
    }

    if (!videoUrl && !thumbnailUrl) {
      res.status(400).json({
        error: 'A video URL or thumbnail URL is required to run frame-based adult content scanning.',
      });
      return;
    }

    try {
      const verdict = await analyzeVideoModeration({
        videoId,
        videoUrl,
        thumbnailUrl,
        caption,
        description,
        hashtags,
        category,
        settings: body.settings,
      });

      res.json(verdict);
    } catch (err) {
      if (!res.headersSent) {
        const status =
          err && typeof err === 'object' && 'status' in err && Number.isInteger((err as { status: number }).status)
            ? (err as { status: number }).status
            : 500;
        res.status(status >= 400 && status <= 599 ? status : 500).json({
          error: err instanceof Error ? err.message : 'Adult content scan failed.',
        });
      }
    }
  });

  return router;
}
