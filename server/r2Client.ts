import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

export interface R2ServerConfig {
  accountId: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  publicUrl: string;
  region: string;
}

export interface R2StatusSummary {
  configured: boolean;
  reachable: boolean;
  bucketName: string;
  publicUrl: string;
  endpointHost: string;
  missingEnvVars: string[];
  connectivityError?: string;
}

export interface R2ListedObject {
  key: string;
  sizeBytes: number;
  lastModified: string | null;
  etag: string | null;
  publicUrl: string | null;
}

const MAX_PRESIGN_EXPIRY_SEC = 900; // 15 minutes
const EMPTY_SHA256 = crypto.createHash('sha256').update('').digest('hex');

export function resolveR2Config(overrides?: {
  bucketName?: string | null;
  publicUrl?: string | null;
}): R2ServerConfig {
  const accountId = (process.env.R2_ACCOUNT_ID ?? '').trim();
  const rawEndpoint = (process.env.R2_ENDPOINT ?? '').trim().replace(/\/+$/, '');
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY ?? '').trim();
  const envBucket = (process.env.R2_BUCKET_NAME ?? '').trim();
  const envPublicUrl = (process.env.R2_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  const region = (process.env.R2_REGION ?? 'auto').trim() || 'auto';

  let endpoint = rawEndpoint;
  if (!endpoint && accountId) {
    endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  }

  let bucketName = envBucket;
  const overrideBucket = (overrides?.bucketName ?? '').trim();
  if (!bucketName && overrideBucket && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(overrideBucket)) {
    bucketName = overrideBucket;
  }

  let publicUrl = envPublicUrl;
  const overridePublic = (overrides?.publicUrl ?? '').trim().replace(/\/+$/, '');
  if (!publicUrl && overridePublic && /^https?:\/\/[^/\s]+/i.test(overridePublic)) {
    publicUrl = overridePublic;
  }

  return {
    accountId,
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucketName,
    publicUrl,
    region,
  };
}

export function getMissingR2EnvVars(cfg: R2ServerConfig): string[] {
  const missing: string[] = [];
  if (!cfg.endpoint) missing.push('R2_ACCOUNT_ID or R2_ENDPOINT');
  if (!cfg.accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!cfg.secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  if (!cfg.bucketName) missing.push('R2_BUCKET_NAME');
  if (!cfg.publicUrl) missing.push('R2_PUBLIC_URL');
  return missing;
}

export function sanitizeR2Key(rawKey: string): string {
  const cleaned = rawKey
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/')
    .trim();

  if (!cleaned) {
    throw new Error('Object key is required.');
  }
  if (cleaned.length > 900) {
    throw new Error('Object key exceeds maximum allowed length.');
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error('Invalid R2 object key path.');
    }
    if (/[\x00-\x1f\x7f]/.test(seg)) {
      throw new Error('Object key contains invalid control characters.');
    }
  }
  return segments.join('/');
}

export function encodeS3Path(key: string): string {
  return key
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function buildR2PublicUrl(publicBaseUrl: string, key: string): string | null {
  const base = publicBaseUrl.trim().replace(/\/+$/, '');
  if (!base) return null;
  return `${base}/${encodeS3Path(sanitizeR2Key(key))}`;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function getSigningKey(secretAccessKey: string, dateStamp: string, region: string, service = 's3'): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function formatAmzDates(date = new Date()): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function buildCanonicalQuery(params: Record<string, string | undefined>): string {
  return Object.entries(params)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? '')}`)
    .join('&');
}

function buildObjectEndpoint(cfg: R2ServerConfig, key?: string): { url: URL; host: string; canonicalUri: string } {
  const base = new URL(cfg.endpoint);
  const basePath = base.pathname.replace(/\/+$/, '');
  const objectSuffix = key ? `/${encodeS3Path(sanitizeR2Key(key))}` : '';
  const fullPath = `${basePath}/${encodeURIComponent(cfg.bucketName)}${objectSuffix}`.replace(/\/{2,}/g, '/');
  const url = new URL(`${base.origin}${fullPath}`);
  return {
    url,
    host: url.host,
    canonicalUri: url.pathname,
  };
}

export function presignS3Url(params: {
  config: R2ServerConfig;
  method: 'PUT' | 'GET' | 'HEAD' | 'DELETE';
  key: string;
  query?: Record<string, string | undefined>;
  expiresInSeconds?: number;
}): string {
  const { config, method, key, query = {}, expiresInSeconds = 900 } = params;
  const missing = getMissingR2EnvVars({ ...config, publicUrl: config.publicUrl || 'https://placeholder.local' });
  if (missing.length > 0) {
    throw new Error(`Cloudflare R2 is not configured on the server. Missing: ${missing.join(', ')}`);
  }

  const expires = Math.max(60, Math.min(MAX_PRESIGN_EXPIRY_SEC, Math.floor(expiresInSeconds)));
  const { url, host, canonicalUri } = buildObjectEndpoint(config, key);
  const { amzDate, dateStamp } = formatAmzDates();
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const allQuery: Record<string, string | undefined> = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };

  const canonicalQuery = buildCanonicalQuery(allQuery);
  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(config.secretAccessKey, dateStamp, config.region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  return `${url.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

async function signedS3Fetch(params: {
  config: R2ServerConfig;
  method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD';
  key?: string;
  query?: Record<string, string | undefined>;
  headers?: Record<string, string>;
  body?: Buffer | string;
}): Promise<Response> {
  const { config, method, key, query = {}, headers = {}, body } = params;
  if (!config.endpoint || !config.accessKeyId || !config.secretAccessKey || !config.bucketName) {
    throw new Error('Cloudflare R2 server credentials (R2_ACCOUNT_ID/R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME) are incomplete.');
  }

  const { url, host, canonicalUri } = buildObjectEndpoint(config, key);
  const canonicalQuery = buildCanonicalQuery(query);
  const payloadHash = body ? sha256Hex(body) : EMPTY_SHA256;
  const { amzDate, dateStamp } = formatAmzDates();
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const signedHeadersMap: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  for (const [k, v] of Object.entries(headers)) {
    signedHeadersMap[k.toLowerCase()] = v.trim();
  }

  const sortedHeaderKeys = Object.keys(signedHeadersMap).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${signedHeadersMap[k]}\n`).join('');
  const signedHeadersList = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersList,
    payloadHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(config.secretAccessKey, dateStamp, config.region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  const requestHeaders: Record<string, string> = {
    ...headers,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeadersList}, Signature=${signature}`,
  };

  const targetUrl = canonicalQuery ? `${url.origin}${canonicalUri}?${canonicalQuery}` : `${url.origin}${canonicalUri}`;
  return fetch(targetUrl, {
    method,
    headers: requestHeaders,
    body: body ? (typeof body === 'string' ? body : new Uint8Array(body)) : undefined,
  });
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function extractXmlTag(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? decodeXmlEntities(m[1].trim()) : null;
}

function extractS3ErrorMessage(xml: string, status: number): string {
  const code = extractXmlTag(xml, 'Code');
  const msg = extractXmlTag(xml, 'Message');
  if (code || msg) {
    return `Cloudflare R2 error (${status}): ${[code, msg].filter(Boolean).join(' - ')}`;
  }
  return `Cloudflare R2 request failed with status ${status}.`;
}

export async function checkR2ConnectionStatus(config: R2ServerConfig): Promise<R2StatusSummary> {
  const missingEnvVars = getMissingR2EnvVars(config);
  let endpointHost = '';
  try {
    if (config.endpoint) endpointHost = new URL(config.endpoint).host;
  } catch {
    endpointHost = config.endpoint;
  }

  if (!config.endpoint || !config.accessKeyId || !config.secretAccessKey || !config.bucketName) {
    return {
      configured: false,
      reachable: false,
      bucketName: config.bucketName,
      publicUrl: config.publicUrl,
      endpointHost,
      missingEnvVars,
    };
  }

  try {
    const res = await signedS3Fetch({
      config,
      method: 'GET',
      query: { 'list-type': '2', 'max-keys': '1' },
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return {
        configured: missingEnvVars.length === 0,
        reachable: false,
        bucketName: config.bucketName,
        publicUrl: config.publicUrl,
        endpointHost,
        missingEnvVars,
        connectivityError: extractS3ErrorMessage(txt, res.status),
      };
    }
    return {
      configured: missingEnvVars.length === 0,
      reachable: true,
      bucketName: config.bucketName,
      publicUrl: config.publicUrl,
      endpointHost,
      missingEnvVars,
    };
  } catch (err) {
    return {
      configured: missingEnvVars.length === 0,
      reachable: false,
      bucketName: config.bucketName,
      publicUrl: config.publicUrl,
      endpointHost,
      missingEnvVars,
      connectivityError: err instanceof Error ? err.message : 'Unable to reach R2 endpoint.',
    };
  }
}

export async function listR2Objects(
  config: R2ServerConfig,
  options?: { prefix?: string; maxObjects?: number }
): Promise<{ objects: R2ListedObject[]; truncated: boolean }> {
  const prefix = options?.prefix ? options.prefix.replace(/^\/+/, '') : '';
  const maxObjects = Math.max(1, Math.min(25000, options?.maxObjects ?? 2500));
  const objects: R2ListedObject[] = [];
  let continuationToken: string | undefined;
  let truncated = false;

  while (objects.length < maxObjects) {
    const remaining = Math.min(1000, maxObjects - objects.length);
    const res = await signedS3Fetch({
      config,
      method: 'GET',
      query: {
        'list-type': '2',
        'max-keys': String(remaining),
        prefix: prefix || undefined,
        'continuation-token': continuationToken,
      },
    });
    const xml = await res.text();
    if (!res.ok) {
      throw new Error(extractS3ErrorMessage(xml, res.status));
    }

    const contentBlocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];
    for (const block of contentBlocks) {
      const key = extractXmlTag(block, 'Key');
      if (!key) continue;
      const sizeRaw = Number(extractXmlTag(block, 'Size') ?? '0');
      const lastModified = extractXmlTag(block, 'LastModified');
      const etag = extractXmlTag(block, 'ETag')?.replace(/^"|"$/g, '') ?? null;
      objects.push({
        key,
        sizeBytes: Number.isFinite(sizeRaw) ? sizeRaw : 0,
        lastModified,
        etag,
        publicUrl: buildR2PublicUrl(config.publicUrl, key),
      });
    }

    const isTruncated = extractXmlTag(xml, 'IsTruncated') === 'true';
    const nextToken = extractXmlTag(xml, 'NextContinuationToken');
    if (isTruncated && nextToken && objects.length < maxObjects) {
      continuationToken = nextToken;
    } else {
      truncated = isTruncated;
      break;
    }
  }

  return { objects, truncated };
}

export async function headR2Object(
  config: R2ServerConfig,
  key: string
): Promise<{ exists: boolean; sizeBytes: number | null; contentType: string | null; etag: string | null }> {
  const cleanKey = sanitizeR2Key(key);
  const res = await signedS3Fetch({
    config,
    method: 'HEAD',
    key: cleanKey,
  });
  if (res.status === 404) {
    return { exists: false, sizeBytes: null, contentType: null, etag: null };
  }
  if (!res.ok) {
    throw new Error(`Cloudflare R2 HEAD failed with status ${res.status}.`);
  }
  const len = Number(res.headers.get('content-length') ?? '');
  return {
    exists: true,
    sizeBytes: Number.isFinite(len) ? len : null,
    contentType: res.headers.get('content-type'),
    etag: res.headers.get('etag')?.replace(/^"|"$/g, '') ?? null,
  };
}

export async function deleteR2Objects(config: R2ServerConfig, keys: string[]): Promise<{ deleted: string[] }> {
  const cleanKeys = Array.from(new Set(keys.map((k) => sanitizeR2Key(k))));
  if (cleanKeys.length === 0) return { deleted: [] };

  for (const key of cleanKeys) {
    const res = await signedS3Fetch({
      config,
      method: 'DELETE',
      key,
    });
    if (!res.ok && res.status !== 204 && res.status !== 404) {
      const txt = await res.text().catch(() => '');
      throw new Error(extractS3ErrorMessage(txt, res.status));
    }
  }
  return { deleted: cleanKeys };
}

export async function startR2MultipartUpload(params: {
  config: R2ServerConfig;
  key: string;
  contentType: string;
  cacheControl?: string;
}): Promise<{ uploadId: string; key: string; publicUrl: string | null }> {
  const cleanKey = sanitizeR2Key(params.key);
  const headers: Record<string, string> = {
    'content-type': params.contentType,
  };
  if (params.cacheControl) {
    headers['cache-control'] = params.cacheControl;
  }

  const res = await signedS3Fetch({
    config: params.config,
    method: 'POST',
    key: cleanKey,
    query: { uploads: '' },
    headers,
  });
  const xml = await res.text();
  if (!res.ok) {
    throw new Error(extractS3ErrorMessage(xml, res.status));
  }
  const uploadId = extractXmlTag(xml, 'UploadId');
  if (!uploadId) {
    throw new Error('Cloudflare R2 did not return a multipart UploadId.');
  }
  return {
    uploadId,
    key: cleanKey,
    publicUrl: buildR2PublicUrl(params.config.publicUrl, cleanKey),
  };
}

export async function completeR2MultipartUpload(params: {
  config: R2ServerConfig;
  key: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string }>;
}): Promise<{ key: string; publicUrl: string | null; etag: string | null }> {
  const cleanKey = sanitizeR2Key(params.key);
  const sortedParts = [...params.parts]
    .filter((p) => Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.etag.trim() !== '')
    .sort((a, b) => a.partNumber - b.partNumber);

  if (sortedParts.length === 0) {
    throw new Error('At least one uploaded part is required to complete multipart upload.');
  }

  const xmlParts = sortedParts
    .map((p) => {
      const cleanTag = p.etag.trim().replace(/^"+|"+$/g, '').replace(/[<>&]/g, '');
      return `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${cleanTag}"</ETag></Part>`;
    })
    .join('');
  const body = `<CompleteMultipartUpload>${xmlParts}</CompleteMultipartUpload>`;

  const res = await signedS3Fetch({
    config: params.config,
    method: 'POST',
    key: cleanKey,
    query: { uploadId: params.uploadId },
    headers: { 'content-type': 'application/xml' },
    body,
  });
  const xml = await res.text();
  if (!res.ok) {
    throw new Error(extractS3ErrorMessage(xml, res.status));
  }

  return {
    key: cleanKey,
    publicUrl: buildR2PublicUrl(params.config.publicUrl, cleanKey),
    etag: extractXmlTag(xml, 'ETag')?.replace(/^"|"$/g, '') ?? null,
  };
}

export async function abortR2MultipartUpload(params: {
  config: R2ServerConfig;
  key: string;
  uploadId: string;
}): Promise<void> {
  const cleanKey = sanitizeR2Key(params.key);
  const res = await signedS3Fetch({
    config: params.config,
    method: 'DELETE',
    key: cleanKey,
    query: { uploadId: params.uploadId },
  });
  if (!res.ok && res.status !== 204 && res.status !== 404) {
    const xml = await res.text().catch(() => '');
    throw new Error(extractS3ErrorMessage(xml, res.status));
  }
}

export async function putR2Buffer(params: {
  config: R2ServerConfig;
  key: string;
  buffer: Buffer;
  contentType: string;
  cacheControl?: string;
}): Promise<{ key: string; publicUrl: string | null; etag: string | null }> {
  const cleanKey = sanitizeR2Key(params.key);
  const headers: Record<string, string> = {
    'content-type': params.contentType,
    'content-length': String(params.buffer.byteLength),
  };
  if (params.cacheControl) {
    headers['cache-control'] = params.cacheControl;
  }

  const res = await signedS3Fetch({
    config: params.config,
    method: 'PUT',
    key: cleanKey,
    headers,
    body: params.buffer,
  });
  if (!res.ok) {
    const xml = await res.text().catch(() => '');
    throw new Error(extractS3ErrorMessage(xml, res.status));
  }
  return {
    key: cleanKey,
    publicUrl: buildR2PublicUrl(params.config.publicUrl, cleanKey),
    etag: res.headers.get('etag')?.replace(/^"|"$/g, '') ?? null,
  };
}

function isDisallowedIpAddress(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^::ffff:/, '');
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(normalized)) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafeRemoteMediaUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid source media URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS media URLs are permitted for server-side migration.');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname === 'metadata.google.internal'
  ) {
    throw new Error('Internal or local hostnames are blocked.');
  }

  if (net.isIP(hostname) !== 0) {
    if (isDisallowedIpAddress(hostname)) {
      throw new Error('Private or loopback IP addresses are blocked.');
    }
    return parsed;
  }

  const resolved = await dns.lookup(hostname, { all: true });
  if (resolved.length === 0) {
    throw new Error('Unable to resolve source media hostname.');
  }
  for (const addr of resolved) {
    if (isDisallowedIpAddress(addr.address)) {
      throw new Error('Source media hostname resolves to a restricted network address.');
    }
  }
  return parsed;
}

const MAX_SERVER_MIGRATE_BYTES = 250 * 1024 * 1024; // 250 MB safety bound per request
const MULTIPART_CHUNK_BYTES = 10 * 1024 * 1024;

export async function migrateRemoteUrlToR2(params: {
  config: R2ServerConfig;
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
  const safeUrl = await assertSafeRemoteMediaUrl(params.sourceUrl);
  const cleanKey = sanitizeR2Key(params.targetKey);

  const sourceRes = await fetch(safeUrl.toString(), {
    method: 'GET',
    redirect: 'follow',
  });
  if (!sourceRes.ok) {
    throw new Error(`Failed to fetch legacy media (${sourceRes.status} ${sourceRes.statusText}).`);
  }

  // Re-validate final URL after any redirects against SSRF
  if (sourceRes.url && sourceRes.url !== safeUrl.toString()) {
    await assertSafeRemoteMediaUrl(sourceRes.url);
  }

  const declaredLength = Number(sourceRes.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_SERVER_MIGRATE_BYTES) {
    throw new Error('File exceeds 250 MB single-request server migration limit.');
  }

  const arrayBuf = await sourceRes.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  if (buffer.byteLength === 0) {
    throw new Error('Legacy source file is empty (0 bytes).');
  }
  if (buffer.byteLength > MAX_SERVER_MIGRATE_BYTES) {
    throw new Error('File exceeds 250 MB single-request server migration limit.');
  }

  const contentType =
    (sourceRes.headers.get('content-type') ?? '').split(';')[0].trim() ||
    params.fallbackContentType ||
    'application/octet-stream';

  if (buffer.byteLength <= 25 * 1024 * 1024) {
    await putR2Buffer({
      config: params.config,
      key: cleanKey,
      buffer,
      contentType,
      cacheControl: 'public, max-age=31536000, immutable',
    });
  } else {
    const { uploadId } = await startR2MultipartUpload({
      config: params.config,
      key: cleanKey,
      contentType,
      cacheControl: 'public, max-age=31536000, immutable',
    });

    const parts: Array<{ partNumber: number; etag: string }> = [];
    try {
      let partNumber = 1;
      for (let offset = 0; offset < buffer.byteLength; offset += MULTIPART_CHUNK_BYTES) {
        const chunk = buffer.subarray(offset, Math.min(buffer.byteLength, offset + MULTIPART_CHUNK_BYTES));
        const res = await signedS3Fetch({
          config: params.config,
          method: 'PUT',
          key: cleanKey,
          query: { partNumber: String(partNumber), uploadId },
          headers: { 'content-length': String(chunk.byteLength) },
          body: chunk,
        });
        if (!res.ok) {
          const txt = await res.text().catch(() => '');
          throw new Error(extractS3ErrorMessage(txt, res.status));
        }
        const etag = res.headers.get('etag');
        if (!etag) {
          throw new Error(`Missing ETag from R2 for part ${partNumber}.`);
        }
        parts.push({ partNumber, etag });
        partNumber += 1;
      }
      await completeR2MultipartUpload({
        config: params.config,
        key: cleanKey,
        uploadId,
        parts,
      });
    } catch (err) {
      await abortR2MultipartUpload({ config: params.config, key: cleanKey, uploadId }).catch(() => undefined);
      throw err;
    }
  }

  const verifiedHead = await headR2Object(params.config, cleanKey);
  if (!verifiedHead.exists || verifiedHead.sizeBytes !== buffer.byteLength) {
    throw new Error('R2 upload verification failed: uploaded size mismatch.');
  }

  return {
    key: cleanKey,
    publicUrl: buildR2PublicUrl(params.config.publicUrl, cleanKey),
    sizeBytes: buffer.byteLength,
    contentType,
    verified: true,
  };
}
