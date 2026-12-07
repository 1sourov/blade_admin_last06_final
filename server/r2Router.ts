import express, { type Request, type Response } from 'express';
import { requireBladeAdmin } from './adminAuth';
import {
  abortR2MultipartUpload,
  buildR2PublicUrl,
  checkR2ConnectionStatus,
  completeR2MultipartUpload,
  deleteR2Objects,
  getMissingR2EnvVars,
  headR2Object,
  listR2Objects,
  migrateRemoteUrlToR2,
  presignS3Url,
  resolveR2Config,
  sanitizeR2Key,
  startR2MultipartUpload,
} from './r2Client';
import { getServerStorageMonitoring } from './storageMonitoring';

const MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const MAX_OTHER_MEDIA_BYTES = 200 * 1024 * 1024; // 200 MB

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/heic',
  'image/heif',
]);

const ALLOWED_VIDEO_MIME_TYPES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'video/3gpp',
  'video/ogg',
  'video/mpeg',
  'video/x-msvideo',
  'video/x-m4v',
]);

const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/wav',
  'audio/ogg',
  'audio/webm',
]);

function validateMediaTypeAndSize(
  mimeType: string,
  sizeBytes?: number | null,
  category?: string
): { contentType: string } {
  const cleanMime = mimeType.split(';')[0].trim().toLowerCase();
  if (!cleanMime) {
    throw new Error('File MIME type is required.');
  }

  const isVideo = ALLOWED_VIDEO_MIME_TYPES.has(cleanMime);
  const isImage = ALLOWED_IMAGE_MIME_TYPES.has(cleanMime);
  const isAudio = ALLOWED_AUDIO_MIME_TYPES.has(cleanMime);

  if (!isVideo && !isImage && !isAudio) {
    throw new Error(
      `Unsupported media MIME type "${cleanMime}". Allowed: MP4/MOV/WebM/MKV videos, JPEG/PNG/WebP/GIF/AVIF images, or standard audio.`
    );
  }

  if ((category === 'video' || category === 'videos') && !isVideo) {
    throw new Error(`Expected a video file type, received "${cleanMime}".`);
  }
  if (
    (category === 'thumbnail' ||
      category === 'thumbnails' ||
      category === 'avatar' ||
      category === 'avatars' ||
      category === 'image') &&
    !isImage
  ) {
    throw new Error(`Expected an image file type (JPEG, PNG, WebP, GIF, AVIF), received "${cleanMime}".`);
  }

  if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes)) {
    if (sizeBytes <= 0) {
      throw new Error('File cannot be empty (0 bytes).');
    }
    const maxBytes = isVideo ? MAX_VIDEO_BYTES : isImage ? MAX_IMAGE_BYTES : MAX_OTHER_MEDIA_BYTES;
    if (sizeBytes > maxBytes) {
      const maxLabel = isVideo ? '2 GB' : isImage ? '25 MB' : '200 MB';
      throw new Error(`File size exceeds maximum limit of ${maxLabel}.`);
    }
  }

  return { contentType: cleanMime };
}

function getR2OverridesFromRequest(req: Request): { bucketName?: string; publicUrl?: string } {
  const bucketHeader = String(req.header('x-r2-bucket') ?? '').trim();
  const publicUrlHeader = String(req.header('x-r2-public-url') ?? '').trim();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const bucketBody = typeof body.bucketName === 'string' ? body.bucketName.trim() : '';
  const publicUrlBody = typeof body.publicUrl === 'string' ? body.publicUrl.trim() : '';

  return {
    bucketName: bucketBody || bucketHeader || undefined,
    publicUrl: publicUrlBody || publicUrlHeader || undefined,
  };
}

export function createR2Router(): express.Router {
  const router = express.Router();
  router.use(express.json({ limit: '2mb' }));
  router.use((req, res, next) => {
    void requireBladeAdmin(req, res, next);
  });

  router.get('/status', async (req: Request, res: Response) => {
    try {
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      const status = await checkR2ConnectionStatus(cfg);
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to inspect R2 status.' });
    }
  });

  router.get('/monitoring', async (req: Request, res: Response) => {
    try {
      const sanitizePrefix = (val: unknown, fallback: string) => {
        const clean = typeof val === 'string' ? val.trim().replace(/^\/+|\/+$/g, '') : '';
        return clean && clean.length <= 64 && !clean.includes('..') ? clean : fallback;
      };
      const payload = await getServerStorageMonitoring({
        r2Overrides: getR2OverridesFromRequest(req),
        supabaseUrl: typeof res.locals.supabaseUrl === 'string' ? res.locals.supabaseUrl : '',
        prefixes: {
          videosPrefix: sanitizePrefix(req.query.videosPrefix, 'videos'),
          thumbnailsPrefix: sanitizePrefix(req.query.thumbnailsPrefix, 'thumbnails'),
          avatarsPrefix: sanitizePrefix(req.query.avatarsPrefix, 'avatars'),
          mediaPrefix: sanitizePrefix(req.query.mediaPrefix, 'media'),
        },
      });
      res.json(payload);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unable to retrieve storage information.',
      });
    }
  });

  router.post('/presign', (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        key?: string;
        contentType?: string;
        sizeBytes?: number;
        category?: string;
        bucketName?: string;
        publicUrl?: string;
      };
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      const missing = getMissingR2EnvVars(cfg);
      if (missing.length > 0) {
        res.status(400).json({
          error: `Cloudflare R2 is not configured on the server. Missing environment variables: ${missing.join(', ')}`,
        });
        return;
      }

      const key = sanitizeR2Key(String(body.key ?? ''));
      const { contentType } = validateMediaTypeAndSize(
        String(body.contentType ?? ''),
        body.sizeBytes,
        body.category
      );

      const uploadUrl = presignS3Url({
        config: cfg,
        method: 'PUT',
        key,
        expiresInSeconds: 900,
      });

      res.json({
        uploadUrl,
        method: 'PUT',
        key,
        bucket: cfg.bucketName,
        contentType,
        publicUrl: buildR2PublicUrl(cfg.publicUrl, key),
        expiresInSeconds: 900,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create presigned URL.' });
    }
  });

  router.post('/multipart/start', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        key?: string;
        contentType?: string;
        sizeBytes?: number;
        category?: string;
      };
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      const missing = getMissingR2EnvVars(cfg);
      if (missing.length > 0) {
        res.status(400).json({
          error: `Cloudflare R2 is not configured on the server. Missing: ${missing.join(', ')}`,
        });
        return;
      }

      const key = sanitizeR2Key(String(body.key ?? ''));
      const { contentType } = validateMediaTypeAndSize(
        String(body.contentType ?? ''),
        body.sizeBytes,
        body.category
      );

      const started = await startR2MultipartUpload({
        config: cfg,
        key,
        contentType,
        cacheControl: 'public, max-age=31536000, immutable',
      });

      res.json({
        ...started,
        bucket: cfg.bucketName,
        contentType,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start multipart upload.' });
    }
  });

  router.post('/multipart/sign-part', (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        key?: string;
        uploadId?: string;
        partNumber?: number;
      };
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      const key = sanitizeR2Key(String(body.key ?? ''));
      const uploadId = String(body.uploadId ?? '').trim();
      const partNumber = Number(body.partNumber);
      if (!uploadId) {
        throw new Error('uploadId is required.');
      }
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
        throw new Error('partNumber must be an integer between 1 and 10000.');
      }

      const url = presignS3Url({
        config: cfg,
        method: 'PUT',
        key,
        query: {
          partNumber: String(partNumber),
          uploadId,
        },
        expiresInSeconds: 900,
      });

      res.json({ url, partNumber, key });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to sign multipart part.' });
    }
  });

  router.post('/multipart/complete', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        key?: string;
        uploadId?: string;
        parts?: Array<{ partNumber: number; etag: string }>;
      };
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      const completed = await completeR2MultipartUpload({
        config: cfg,
        key: String(body.key ?? ''),
        uploadId: String(body.uploadId ?? '').trim(),
        parts: Array.isArray(body.parts) ? body.parts : [],
      });
      res.json(completed);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to complete multipart upload.' });
    }
  });

  router.post('/multipart/abort', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { key?: string; uploadId?: string };
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      await abortR2MultipartUpload({
        config: cfg,
        key: String(body.key ?? ''),
        uploadId: String(body.uploadId ?? '').trim(),
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to abort multipart upload.' });
    }
  });

  router.get('/objects', async (req: Request, res: Response) => {
    try {
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      const missing = getMissingR2EnvVars({
        ...cfg,
        publicUrl: cfg.publicUrl || 'https://placeholder.local',
      });
      if (missing.length > 0) {
        res.status(400).json({
          error: `Cloudflare R2 is not configured on the server. Missing: ${missing.join(', ')}`,
        });
        return;
      }
      const prefix = typeof req.query.prefix === 'string' ? req.query.prefix : '';
      const maxKeys = typeof req.query.maxKeys === 'string' ? Number(req.query.maxKeys) : 2500;
      const listed = await listR2Objects(cfg, { prefix, maxObjects: maxKeys });
      res.json({
        bucket: cfg.bucketName,
        publicUrl: cfg.publicUrl,
        objects: listed.objects,
        truncated: listed.truncated,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to list R2 objects.' });
    }
  });

  router.post('/head', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { key?: string };
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      const head = await headR2Object(cfg, String(body.key ?? ''));
      res.json({
        ...head,
        key: sanitizeR2Key(String(body.key ?? '')),
        publicUrl: buildR2PublicUrl(cfg.publicUrl, String(body.key ?? '')),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to inspect R2 object.' });
    }
  });

  router.post('/delete', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { keys?: string[] };
      const keys = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === 'string') : [];
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      const result = await deleteR2Objects(cfg, keys);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete R2 objects.' });
    }
  });

  router.post('/migrate-url', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        sourceUrl?: string;
        targetKey?: string;
        fallbackContentType?: string;
      };
      const cfg = resolveR2Config(getR2OverridesFromRequest(req));
      const missing = getMissingR2EnvVars(cfg);
      if (missing.length > 0) {
        res.status(400).json({
          error: `Cloudflare R2 is not configured on the server. Missing: ${missing.join(', ')}`,
        });
        return;
      }
      const migrated = await migrateRemoteUrlToR2({
        config: cfg,
        sourceUrl: String(body.sourceUrl ?? ''),
        targetKey: String(body.targetKey ?? ''),
        fallbackContentType: body.fallbackContentType,
      });
      res.json(migrated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to migrate media to R2.' });
    }
  });

  return router;
}
