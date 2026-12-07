import {
  getActiveSupabaseConfig,
  getPreferences,
  getSupabaseClient,
  savePreferences,
} from '../lib/supabaseClient';
import type {
  R2BucketMonitoringMetric,
  R2StoragePreferences,
  StorageObjectItem,
} from '../types/blade';

export type R2MediaCategory =
  | 'video'
  | 'thumbnail'
  | 'avatar'
  | 'post-image'
  | 'cover'
  | 'banner'
  | 'chat-media'
  | 'media';

export interface R2StatusResponse {
  configured: boolean;
  reachable: boolean;
  bucketName: string;
  publicUrl: string;
  endpointHost: string;
  missingEnvVars: string[];
  connectivityError?: string;
}

export interface R2UploadResult {
  key: string;
  bucket: string;
  publicUrl: string;
  contentType: string;
  sizeBytes: number;
  etag?: string | null;
}

export interface R2ListedRawObject {
  key: string;
  sizeBytes: number;
  lastModified: string | null;
  etag: string | null;
  publicUrl: string | null;
}

const MULTIPART_THRESHOLD_BYTES = 25 * 1024 * 1024; // 25 MB
const MULTIPART_PART_BYTES = 10 * 1024 * 1024; // 10 MB per part
const MAX_UPLOAD_RETRIES = 3;

function resolveBackendBaseUrl(): string {
  const prefs = getPreferences();
  const r2 = prefs.r2;
  if (r2.backendMode === 'edge-function') {
    const supa = getActiveSupabaseConfig();
    if (!supa?.url) {
      throw new Error('Supabase URL is required for Edge Function R2 mode.');
    }
    const fnName = (r2.edgeFunctionName || 'r2-media').trim().replace(/^\/+|\/+$/g, '');
    return `${supa.url}/functions/v1/${fnName}`;
  }
  if (r2.backendMode === 'custom-endpoint') {
    const custom = r2.customEndpointUrl.trim().replace(/\/+$/, '');
    if (!custom) {
      throw new Error('Custom Cloudflare R2 Presign Endpoint URL is not configured in Settings.');
    }
    return custom;
  }
  return '/api/r2';
}

async function getAdminAuthHeaders(): Promise<Record<string, string>> {
  const supabase = getSupabaseClient();
  const supaCfg = getActiveSupabaseConfig();
  const prefs = getPreferences();
  const {
    data: { session },
  } = await supabase.auth.getSession();

  if (!session?.access_token) {
    throw new Error('Administrator session expired. Please sign in again.');
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${session.access_token}`,
    'Content-Type': 'application/json',
  };

  if (supaCfg) {
    headers.apikey = supaCfg.publishableKey;
    headers['x-supabase-url'] = supaCfg.url;
    headers['x-supabase-apikey'] = supaCfg.publishableKey;
  }
  if (prefs.r2.bucketName) {
    headers['x-r2-bucket'] = prefs.r2.bucketName;
  }
  if (prefs.r2.publicUrl) {
    headers['x-r2-public-url'] = prefs.r2.publicUrl;
  }
  return headers;
}

async function r2ApiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const base = resolveBackendBaseUrl();
  const headers = await getAdminAuthHeaders();
  const targetUrl = `${base}${path.startsWith('/') ? path : `/${path}`}`;

  let res: Response;
  try {
    res = await fetch(targetUrl, {
      ...init,
      headers: {
        ...headers,
        ...(init?.headers ?? {}),
      },
    });
  } catch (err) {
    throw new Error(
      err instanceof Error
        ? `Unable to reach R2 backend (${base}): ${err.message}`
        : `Unable to reach R2 backend (${base}).`
    );
  }

  const text = await res.text().catch(() => '');
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const errMsg =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: string }).error === 'string'
        ? (parsed as { error: string }).error
        : text || `R2 API request failed (${res.status}).`;
    throw new Error(errMsg);
  }

  return (parsed ?? {}) as T;
}

export interface BackendStorageMonitoringResponse {
  collectedAt: string;
  r2: {
    available: boolean;
    accountIdConfigured: boolean;
    activeBucketName: string;
    publicUrl: string;
    hasHardLimit: false;
    billingPeriodStart: string;
    billingPeriodEnd: string;
    elapsedMonthFraction: number;
    totalStorageBytes: number | null;
    payloadSizeBytes: number | null;
    metadataSizeBytes: number | null;
    objectCount: number | null;
    pendingUploadCount: number | null;
    videoCount: number | null;
    videoBytes: number | null;
    imageCount: number | null;
    imageBytes: number | null;
    thumbnailCount: number | null;
    thumbnailBytes: number | null;
    profilePictureCount: number | null;
    profilePictureBytes: number | null;
    otherImageCount: number | null;
    otherImageBytes: number | null;
    otherCount: number | null;
    otherBytes: number | null;
    uploadBandwidthBytes: number | null;
    downloadBandwidthBytes: number | null;
    bandwidthAvailable: boolean;
    bandwidthUnavailableReason?: string;
    bandwidthWindowStart: string | null;
    bandwidthWindowEnd: string | null;
    metricsSource: 'graphql+s3' | 'graphql' | 's3-only' | 'unavailable';
    metricsReportedAt: string | null;
    inventoryScannedAt: string | null;
    inventoryTruncated: boolean;
    freeTierAllowanceBytes: number | null;
    estimatedGbMonthUsed: number | null;
    freeAllowanceGbMonth: number;
    gbMonthIsEstimated: boolean;
    allowanceSource: 'cloudflare-free-tier' | 'server-env' | 'none';
    graphqlStatus: 'ok' | 'unconfigured' | 'error';
    graphqlError?: string;
    buckets: R2BucketMonitoringMetric[];
    monthlyStorageSeries: Array<{
      date: string;
      payloadBytes: number;
      metadataBytes: number;
      totalBytes: number;
      objectCount: number;
    }>;
    monthlyUploads: {
      available: boolean;
      billingPeriodStart: string;
      billingPeriodEnd: string;
      newObjectCount: number | null;
      videoCount: number | null;
      thumbnailCount: number | null;
      imageCount: number | null;
      otherCount: number | null;
      totalBytesUploaded: number | null;
      truncated: boolean;
      dailySeries: Array<{
        date: string;
        totalCount: number;
        totalBytes: number;
        videoCount: number;
        thumbnailCount: number;
        imageCount: number;
        otherCount: number;
      }>;
      unavailableReason?: string;
    };
    operations: {
      available: boolean;
      billingPeriodStart: string;
      billingPeriodEnd: string;
      classACount: number | null;
      classAFreeAllowance: number;
      classBCount: number | null;
      classBFreeAllowance: number;
      readRequests: number | null;
      writeRequests: number | null;
      deleteRequests: number | null;
      otherRequests: number | null;
      dailySeries: Array<{
        date: string;
        classACount: number;
        classBCount: number;
        deleteCount: number;
      }>;
      unavailableReason?: string;
    };
    egress: {
      available: boolean;
      billingPeriodStart: string;
      billingPeriodEnd: string;
      uploadIngressBytes: number | null;
      downloadEgressBytes: number | null;
      freeAllowanceLabel: string;
      egressCostUsd: number;
      billingModelNote: string;
      unavailableReason?: string;
    };
    unavailableReason?: string;
  };
  supabaseInfra: {
    projectRef: string | null;
    projectRegion: string | null;
    projectStatus: string | null;
    planName: string | null;
    allocatedDiskBytes: number | null;
    diskSource: 'management-api' | 'server-config' | 'unavailable';
    diskType: string | null;
    diskFsTotalBytes: number | null;
    diskFsUsedBytes: number | null;
    diskFsFreeBytes: number | null;
    diskFsUsedPercent: number | null;
    diskMeasuredAt: string | null;
    capacityUnavailableReason?: string;
    storageQuotaBytes: number | null;
    storageQuotaSource: 'server-config' | 'unavailable';
    storageQuotaUnavailableReason?: string;
    network: {
      available: boolean;
      billingPeriodStart: string;
      billingPeriodEnd: string;
      totalEgressBytes: number | null;
      cachedEgressBytes: number | null;
      uncachedEgressBytes: number | null;
      egressQuotaBytes: number | null;
      egressQuotaSource: 'server-config' | 'unavailable';
      apiRequestsCount: number | null;
      apiRequestsWindowLabel: string | null;
      apiRequestsSeries: Array<{ date: string; requests: number }>;
      unavailableReason?: string;
    };
  };
}

export async function getR2Status(): Promise<R2StatusResponse> {
  return r2ApiRequest<R2StatusResponse>('/status', { method: 'GET' });
}

export async function fetchBackendStorageMonitoring(): Promise<BackendStorageMonitoringResponse> {
  const { r2 } = getPreferences();
  const params = new URLSearchParams({
    videosPrefix: r2.videosPrefix || 'videos',
    thumbnailsPrefix: r2.thumbnailsPrefix || 'thumbnails',
    avatarsPrefix: r2.avatarsPrefix || 'avatars',
    mediaPrefix: r2.mediaPrefix || 'media',
  });
  return r2ApiRequest<BackendStorageMonitoringResponse>(`/monitoring?${params.toString()}`, {
    method: 'GET',
  });
}

export async function listR2ObjectsFromBackend(prefix = ''): Promise<{
  bucket: string;
  publicUrl: string;
  objects: StorageObjectItem[];
  truncated: boolean;
}> {
  const q = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
  const data = await r2ApiRequest<{
    bucket: string;
    publicUrl: string;
    objects: R2ListedRawObject[];
    truncated?: boolean;
  }>(`/objects${q}`, { method: 'GET' });

  const items: StorageObjectItem[] = (data.objects ?? []).map((o) => {
    const cleanKey = o.key.replace(/^\/+/, '');
    const name = cleanKey.split('/').pop() || cleanKey;
    const lower = name.toLowerCase();
    let mimeType = 'application/octet-stream';
    if (/\.(mp4|m4v)$/.test(lower)) mimeType = 'video/mp4';
    else if (lower.endsWith('.mov')) mimeType = 'video/quicktime';
    else if (lower.endsWith('.webm')) mimeType = 'video/webm';
    else if (lower.endsWith('.mkv')) mimeType = 'video/x-matroska';
    else if (/\.(jpg|jpeg)$/.test(lower)) mimeType = 'image/jpeg';
    else if (lower.endsWith('.png')) mimeType = 'image/png';
    else if (lower.endsWith('.webp')) mimeType = 'image/webp';
    else if (lower.endsWith('.gif')) mimeType = 'image/gif';
    else if (lower.endsWith('.avif')) mimeType = 'image/avif';

    return {
      id: cleanKey,
      bucket: data.bucket || 'cloudflare-r2',
      name,
      path: cleanKey,
      sizeBytes: o.sizeBytes,
      mimeType,
      createdAt: o.lastModified,
      updatedAt: o.lastModified,
      publicUrl: o.publicUrl,
      provider: 'r2',
    };
  });

  items.sort((a, b) => {
    const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return tb - ta;
  });

  return {
    bucket: data.bucket,
    publicUrl: data.publicUrl,
    objects: items,
    truncated: Boolean(data.truncated),
  };
}

export async function deleteR2Keys(keys: string[]): Promise<string[]> {
  const clean = Array.from(new Set(keys.map((k) => k.trim().replace(/^\/+/, '')).filter(Boolean)));
  if (clean.length === 0) return [];
  const res = await r2ApiRequest<{ deleted: string[] }>('/delete', {
    method: 'POST',
    body: JSON.stringify({ keys: clean }),
  });
  return res.deleted ?? clean;
}

export async function headR2Key(key: string): Promise<{
  exists: boolean;
  sizeBytes: number | null;
  contentType: string | null;
  publicUrl: string | null;
}> {
  return r2ApiRequest('/head', {
    method: 'POST',
    body: JSON.stringify({ key }),
  });
}

export async function migrateUrlViaBackendToR2(params: {
  sourceUrl: string;
  targetKey: string;
  fallbackContentType?: string;
}): Promise<{
  key: string;
  publicUrl: string | null;
  sizeBytes: number;
  contentType: string;
  verified: boolean;
}> {
  return r2ApiRequest('/migrate-url', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function xhrPutWithProgress(params: {
  url: string;
  body: Blob;
  contentType?: string;
  onProgress?: (loaded: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<{ etag: string | null }> {
  return new Promise((resolve, reject) => {
    if (params.signal?.aborted) {
      reject(new Error('Upload cancelled.'));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', params.url, true);
    if (params.contentType) {
      xhr.setRequestHeader('Content-Type', params.contentType);
    }

    const onAbort = () => {
      xhr.abort();
      reject(new Error('Upload cancelled.'));
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) {
        params.onProgress?.(evt.loaded, evt.total);
      }
    };

    xhr.onload = () => {
      params.signal?.removeEventListener('abort', onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader('etag') || xhr.getResponseHeader('ETag');
        resolve({ etag: etag ? etag.replace(/^"+|"+$/g, '') : null });
      } else {
        const detail = xhr.responseText ? `: ${xhr.responseText.slice(0, 180)}` : '';
        reject(new Error(`Cloudflare R2 upload failed (${xhr.status})${detail}`));
      }
    };

    xhr.onerror = () => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(
        new Error(
          'Network or CORS error uploading directly to Cloudflare R2. Verify your R2 bucket CORS policy allows PUT from this origin and exposes ETag.'
        )
      );
    };

    xhr.onabort = () => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(new Error('Upload aborted.'));
    };

    xhr.send(params.body);
  });
}

async function runWithRetries<T>(fn: () => Promise<T>, maxRetries = MAX_UPLOAD_RETRIES): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (msg.includes('cancelled') || msg.includes('aborted') || msg.includes('unsupported') || msg.includes('exceeds')) {
        throw err;
      }
      if (attempt < maxRetries) {
        await sleep(600 * Math.pow(2, attempt - 1));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Upload failed after retries.');
}

function guessExtension(fileName: string | undefined, contentType: string, category: R2MediaCategory): string {
  const rawExt = fileName?.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? '';
  if (rawExt && rawExt.length <= 5) return rawExt;
  if (contentType.includes('mp4')) return 'mp4';
  if (contentType.includes('quicktime')) return 'mov';
  if (contentType.includes('webm')) return category === 'video' ? 'webm' : 'webp';
  if (contentType.includes('png')) return 'png';
  if (contentType.includes('webp')) return 'webp';
  if (contentType.includes('gif')) return 'gif';
  if (category === 'video') return 'mp4';
  return 'jpg';
}

export function buildR2ObjectKey(params: {
  category: R2MediaCategory;
  ownerOrSubfolder?: string;
  fileName?: string;
  contentType: string;
}): string {
  const { r2 } = getPreferences();
  const ext = guessExtension(params.fileName, params.contentType, params.category);
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 8);
  const sub = (params.ownerOrSubfolder ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '');

  let rootPrefix = r2.mediaPrefix || 'media';
  let subFolder = sub;

  if (params.category === 'video') {
    rootPrefix = r2.videosPrefix || 'videos';
  } else if (params.category === 'thumbnail') {
    rootPrefix = r2.thumbnailsPrefix || 'thumbnails';
  } else if (params.category === 'avatar') {
    rootPrefix = r2.avatarsPrefix || 'avatars';
    subFolder = subFolder || 'users';
  } else if (params.category === 'post-image') {
    subFolder = subFolder || 'posts';
  } else if (params.category === 'cover') {
    subFolder = subFolder || 'covers';
  } else if (params.category === 'banner') {
    subFolder = subFolder || 'banners';
  } else if (params.category === 'chat-media') {
    subFolder = subFolder || 'chat';
  }

  return [rootPrefix, subFolder, `${ts}_${rand}.${ext}`].filter(Boolean).join('/');
}

export async function uploadFileToR2(params: {
  file: Blob | File;
  fileName?: string;
  contentType?: string;
  category: R2MediaCategory;
  ownerOrSubfolder?: string;
  objectKey?: string;
  onProgress?: (stage: string, percent: number) => void;
  signal?: AbortSignal;
}): Promise<R2UploadResult> {
  const fileName = params.fileName ?? (params.file instanceof File ? params.file.name : undefined);
  const contentType =
    (params.contentType || params.file.type || (params.category === 'video' ? 'video/mp4' : 'image/jpeg'))
      .split(';')[0]
      .trim()
      .toLowerCase();

  const key =
    params.objectKey ||
    buildR2ObjectKey({
      category: params.category,
      ownerOrSubfolder: params.ownerOrSubfolder,
      fileName,
      contentType,
    });

  const totalBytes = params.file.size;
  if (totalBytes <= 0) {
    throw new Error('Cannot upload an empty file (0 bytes).');
  }

  // Standard single-PUT presigned upload for files <= 25 MB
  if (totalBytes <= MULTIPART_THRESHOLD_BYTES) {
    params.onProgress?.('Requesting secure Cloudflare R2 upload URL…', 5);
    const presigned = await r2ApiRequest<{
      uploadUrl: string;
      key: string;
      bucket: string;
      contentType: string;
      publicUrl: string | null;
    }>('/presign', {
      method: 'POST',
      body: JSON.stringify({
        key,
        contentType,
        sizeBytes: totalBytes,
        category: params.category,
      }),
    });

    if (!presigned.publicUrl) {
      throw new Error(
        'Cloudflare R2 Public CDN URL (R2_PUBLIC_URL) is not configured. Configure R2_PUBLIC_URL on the server or in Settings.'
      );
    }

    const { etag } = await runWithRetries(() =>
      xhrPutWithProgress({
        url: presigned.uploadUrl,
        body: params.file,
        contentType: presigned.contentType || contentType,
        signal: params.signal,
        onProgress: (loaded, total) => {
          const pct = Math.min(98, Math.max(8, Math.round((loaded / Math.max(1, total)) * 90) + 8));
          params.onProgress?.(`Uploading to Cloudflare R2 (${Math.round((loaded / Math.max(1, total)) * 100)}%)…`, pct);
        },
      })
    );

    params.onProgress?.('Uploaded to Cloudflare R2', 100);
    return {
      key: presigned.key,
      bucket: presigned.bucket,
      publicUrl: presigned.publicUrl,
      contentType: presigned.contentType || contentType,
      sizeBytes: totalBytes,
      etag,
    };
  }

  // Multipart S3 Upload for large video files (> 25 MB)
  params.onProgress?.('Initializing Cloudflare R2 multipart upload…', 4);
  const started = await r2ApiRequest<{
    uploadId: string;
    key: string;
    bucket: string;
    contentType: string;
    publicUrl: string | null;
  }>('/multipart/start', {
    method: 'POST',
    body: JSON.stringify({
      key,
      contentType,
      sizeBytes: totalBytes,
      category: params.category,
    }),
  });

  if (!started.publicUrl) {
    await r2ApiRequest('/multipart/abort', {
      method: 'POST',
      body: JSON.stringify({ key: started.key, uploadId: started.uploadId }),
    }).catch(() => undefined);
    throw new Error('Cloudflare R2 Public CDN URL (R2_PUBLIC_URL) is not configured.');
  }

  const totalParts = Math.ceil(totalBytes / MULTIPART_PART_BYTES);
  const completedParts: Array<{ partNumber: number; etag: string }> = [];
  let uploadedBytes = 0;

  try {
    for (let partIndex = 0; partIndex < totalParts; partIndex++) {
      const partNumber = partIndex + 1;
      const start = partIndex * MULTIPART_PART_BYTES;
      const end = Math.min(totalBytes, start + MULTIPART_PART_BYTES);
      const chunk = params.file.slice(start, end);

      const { url: partUrl } = await r2ApiRequest<{ url: string }>('/multipart/sign-part', {
        method: 'POST',
        body: JSON.stringify({
          key: started.key,
          uploadId: started.uploadId,
          partNumber,
        }),
      });

      const { etag } = await runWithRetries(() =>
        xhrPutWithProgress({
          url: partUrl,
          body: chunk,
          signal: params.signal,
          onProgress: (loaded) => {
            const overall = uploadedBytes + loaded;
            const pct = Math.min(96, Math.max(6, Math.round((overall / totalBytes) * 90) + 6));
            params.onProgress?.(
              `Uploading to Cloudflare R2 (part ${partNumber}/${totalParts})…`,
              pct
            );
          },
        })
      );

      if (!etag) {
        throw new Error(
          'Cloudflare R2 did not expose the ETag header on multipart part upload. Ensure your R2 bucket CORS configuration includes "ETag" in ExposeHeaders.'
        );
      }

      uploadedBytes += chunk.size;
      completedParts.push({ partNumber, etag });
    }

    params.onProgress?.('Finalizing Cloudflare R2 multipart upload…', 98);
    const completed = await r2ApiRequest<{ key: string; publicUrl: string | null; etag?: string | null }>(
      '/multipart/complete',
      {
        method: 'POST',
        body: JSON.stringify({
          key: started.key,
          uploadId: started.uploadId,
          parts: completedParts,
        }),
      }
    );

    params.onProgress?.('Uploaded to Cloudflare R2', 100);
    return {
      key: completed.key,
      bucket: started.bucket,
      publicUrl: completed.publicUrl || started.publicUrl,
      contentType: started.contentType || contentType,
      sizeBytes: totalBytes,
      etag: completed.etag,
    };
  } catch (err) {
    await r2ApiRequest('/multipart/abort', {
      method: 'POST',
      body: JSON.stringify({ key: started.key, uploadId: started.uploadId }),
    }).catch(() => undefined);
    throw err;
  }
}

export function isSupabaseStorageUrl(url: string): boolean {
  return /\/storage\/v1\/object\/(?:public|sign|authenticated)\//i.test(url);
}

export function inferR2KeyFromUrlOrPath(urlOrPath: string, extraPublicBase?: string): string | null {
  const raw = (urlOrPath ?? '').trim();
  if (!raw || isSupabaseStorageUrl(raw)) return null;

  if (!/^https?:\/\//i.test(raw)) {
    const clean = raw.replace(/^\/+/, '');
    return clean || null;
  }

  const prefs = getPreferences();
  const candidates = [prefs.r2.publicUrl, extraPublicBase]
    .map((u) => (u ?? '').trim().replace(/\/+$/, ''))
    .filter(Boolean);

  for (const base of candidates) {
    if (raw.startsWith(`${base}/`)) {
      return decodeURIComponent(raw.slice(base.length + 1).split('?')[0]);
    }
  }

  try {
    const parsed = new URL(raw);
    if (parsed.hostname.endsWith('.r2.dev') || parsed.hostname.endsWith('.r2.cloudflarestorage.com')) {
      return decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    }
    const cleanPath = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    const prefixes = [
      prefs.r2.videosPrefix,
      prefs.r2.thumbnailsPrefix,
      prefs.r2.avatarsPrefix,
      prefs.r2.mediaPrefix,
      'videos',
      'thumbnails',
      'avatars',
      'media',
    ].filter(Boolean);
    if (prefixes.some((p) => cleanPath.startsWith(`${p}/`))) {
      return cleanPath;
    }
  } catch {
    return null;
  }

  return null;
}

export function isR2MediaUrl(url: string, extraPublicBase?: string): boolean {
  if (!url) return false;
  if (isSupabaseStorageUrl(url)) return false;
  return inferR2KeyFromUrlOrPath(url, extraPublicBase) !== null;
}

export async function syncR2ConfigToSupabase(r2: R2StoragePreferences): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.rpc('admin_set_r2_settings', {
    p_config: {
      backendMode: r2.backendMode,
      bucketName: r2.bucketName,
      publicUrl: r2.publicUrl,
      customEndpointUrl: r2.customEndpointUrl,
      edgeFunctionName: r2.edgeFunctionName,
      videosPrefix: r2.videosPrefix,
      thumbnailsPrefix: r2.thumbnailsPrefix,
      avatarsPrefix: r2.avatarsPrefix,
      mediaPrefix: r2.mediaPrefix,
    },
  });
  if (error) {
    const msg = error.message.toLowerCase();
    const isMissingRpc =
      msg.includes('could not find the function') ||
      msg.includes('does not exist') ||
      error.code === 'PGRST202' ||
      error.code === '42883';
    if (!isMissingRpc) {
      throw new Error(error.message);
    }
  }
}

export async function pullR2ConfigFromSupabase(): Promise<R2StoragePreferences | null> {
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase.rpc('admin_get_r2_settings');
    if (error || !data || typeof data !== 'object') return null;
    const remote = data as Partial<R2StoragePreferences>;
    if (!remote.bucketName && !remote.publicUrl && !remote.customEndpointUrl && !remote.backendMode) {
      return null;
    }
    const prefs = getPreferences();
    const merged: R2StoragePreferences = {
      backendMode:
        remote.backendMode === 'edge-function' || remote.backendMode === 'custom-endpoint'
          ? remote.backendMode
          : prefs.r2.backendMode,
      bucketName: (remote.bucketName ?? prefs.r2.bucketName).trim(),
      publicUrl: (remote.publicUrl ?? prefs.r2.publicUrl).trim().replace(/\/+$/, ''),
      customEndpointUrl: (remote.customEndpointUrl ?? prefs.r2.customEndpointUrl).trim().replace(/\/+$/, ''),
      edgeFunctionName: (remote.edgeFunctionName ?? prefs.r2.edgeFunctionName).trim() || 'r2-media',
      videosPrefix: (remote.videosPrefix ?? prefs.r2.videosPrefix).trim() || 'videos',
      thumbnailsPrefix: (remote.thumbnailsPrefix ?? prefs.r2.thumbnailsPrefix).trim() || 'thumbnails',
      avatarsPrefix: (remote.avatarsPrefix ?? prefs.r2.avatarsPrefix).trim() || 'avatars',
      mediaPrefix: (remote.mediaPrefix ?? prefs.r2.mediaPrefix).trim() || 'media',
    };
    savePreferences({ ...prefs, r2: merged });
    return merged;
  } catch {
    return null;
  }
}
