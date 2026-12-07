// Supabase Edge Function for Cloudflare R2 Media Storage (BLADE Admin Panel)
// Deploy with: supabase functions deploy r2-media
// Set secrets with:
//   supabase secrets set R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... R2_BUCKET_NAME=... R2_PUBLIC_URL=...

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response> | Response): void;
};

interface R2Config {
  accountId: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  publicUrl: string;
  region: string;
}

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

const textEncoder = new TextEncoder();
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'authorization, x-client-info, apikey, content-type, x-supabase-url, x-supabase-apikey, x-r2-bucket, x-r2-public-url',
    'Vary': 'Origin',
  };
}

function jsonResponse(req: Request, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(req),
    },
  });
}

function sanitizeKey(rawKey: string): string {
  const cleaned = rawKey
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/')
    .trim();
  if (!cleaned || cleaned.length > 900) {
    throw new Error('Invalid R2 object key.');
  }
  const segs = cleaned.split('/');
  for (const s of segs) {
    if (!s || s === '.' || s === '..' || /[\x00-\x1f\x7f]/.test(s)) {
      throw new Error('Invalid R2 object key path.');
    }
  }
  return segs.join('/');
}

function encodeS3Path(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

function resolveConfig(req: Request, body?: Record<string, unknown>): R2Config {
  const accountId = (Deno.env.get('R2_ACCOUNT_ID') ?? '').trim();
  const rawEndpoint = (Deno.env.get('R2_ENDPOINT') ?? '').trim().replace(/\/+$/, '');
  const endpoint = rawEndpoint || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
  const accessKeyId = (Deno.env.get('R2_ACCESS_KEY_ID') ?? '').trim();
  const secretAccessKey = (Deno.env.get('R2_SECRET_ACCESS_KEY') ?? '').trim();
  const region = (Deno.env.get('R2_REGION') ?? 'auto').trim() || 'auto';

  const overrideBucket = String(body?.bucketName ?? req.headers.get('x-r2-bucket') ?? '').trim();
  let bucketName = (Deno.env.get('R2_BUCKET_NAME') ?? '').trim();
  if (!bucketName && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(overrideBucket)) {
    bucketName = overrideBucket;
  }

  const overridePublic = String(body?.publicUrl ?? req.headers.get('x-r2-public-url') ?? '')
    .trim()
    .replace(/\/+$/, '');
  let publicUrl = (Deno.env.get('R2_PUBLIC_URL') ?? '').trim().replace(/\/+$/, '');
  if (!publicUrl && /^https?:\/\/[^/\s]+/i.test(overridePublic)) {
    publicUrl = overridePublic;
  }

  return { accountId, endpoint, accessKeyId, secretAccessKey, bucketName, publicUrl, region };
}

function missingEnvVars(cfg: R2Config): string[] {
  const missing: string[] = [];
  if (!cfg.endpoint) missing.push('R2_ACCOUNT_ID or R2_ENDPOINT');
  if (!cfg.accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!cfg.secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  if (!cfg.bucketName) missing.push('R2_BUCKET_NAME');
  if (!cfg.publicUrl) missing.push('R2_PUBLIC_URL');
  return missing;
}

function buildPublicUrl(publicBase: string, key: string): string | null {
  const base = publicBase.trim().replace(/\/+$/, '');
  if (!base) return null;
  return `${base}/${encodeS3Path(sanitizeKey(key))}`;
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const raw = typeof data === 'string' ? textEncoder.encode(data) : data;
  const bytes = new Uint8Array(raw.byteLength);
  bytes.set(raw);
  const hash = await crypto.subtle.digest('SHA-256', bytes.buffer);
  return toHex(hash);
}

async function hmacSha256(key: ArrayBuffer | Uint8Array | string, msg: string): Promise<ArrayBuffer> {
  const rawKey = typeof key === 'string' ? textEncoder.encode(key) : key;
  const keyBytes = rawKey instanceof Uint8Array ? new Uint8Array(rawKey) : new Uint8Array(rawKey);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes.buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return crypto.subtle.sign('HMAC', cryptoKey, textEncoder.encode(msg));
}

async function getSigningKey(secret: string, dateStamp: string, region: string): Promise<ArrayBuffer> {
  const kDate = await hmacSha256(`AWS4${secret}`, dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, 's3');
  return hmacSha256(kService, 'aws4_request');
}

function formatAmzDates(date = new Date()): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function buildCanonicalQuery(params: Record<string, string | undefined>): string {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? '')}`)
    .join('&');
}

function buildObjectEndpoint(cfg: R2Config, key?: string): { url: URL; host: string; canonicalUri: string } {
  const base = new URL(cfg.endpoint);
  const basePath = base.pathname.replace(/\/+$/, '');
  const suffix = key ? `/${encodeS3Path(sanitizeKey(key))}` : '';
  const fullPath = `${basePath}/${encodeURIComponent(cfg.bucketName)}${suffix}`.replace(/\/{2,}/g, '/');
  const url = new URL(`${base.origin}${fullPath}`);
  return { url, host: url.host, canonicalUri: url.pathname };
}

async function presignS3Url(params: {
  config: R2Config;
  method: 'PUT' | 'GET' | 'HEAD' | 'DELETE';
  key: string;
  query?: Record<string, string | undefined>;
  expiresInSeconds?: number;
}): Promise<string> {
  const { config, method, key, query = {}, expiresInSeconds = 900 } = params;
  const expires = Math.max(60, Math.min(900, Math.floor(expiresInSeconds)));
  const { url, host, canonicalUri } = buildObjectEndpoint(config, key);
  const { amzDate, dateStamp } = formatAmzDates();
  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const allQuery: Record<string, string | undefined> = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };

  const canonicalQuery = buildCanonicalQuery(allQuery);
  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQuery}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256Hex(canonicalRequest)}`;
  const signingKey = await getSigningKey(config.secretAccessKey, dateStamp, config.region);
  const signature = toHex(await hmacSha256(signingKey, stringToSign));

  return `${url.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

async function signedS3Fetch(params: {
  config: R2Config;
  method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD';
  key?: string;
  query?: Record<string, string | undefined>;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
}): Promise<Response> {
  const { config, method, key, query = {}, headers = {}, body } = params;
  const { url, host, canonicalUri } = buildObjectEndpoint(config, key);
  const canonicalQuery = buildCanonicalQuery(query);
  const payloadHash = body ? await sha256Hex(body) : EMPTY_SHA256;
  const { amzDate, dateStamp } = formatAmzDates();
  const scope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const hdrMap: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  for (const [k, v] of Object.entries(headers)) hdrMap[k.toLowerCase()] = v.trim();
  const sortedKeys = Object.keys(hdrMap).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${hdrMap[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256Hex(canonicalRequest)}`;
  const signingKey = await getSigningKey(config.secretAccessKey, dateStamp, config.region);
  const signature = toHex(await hmacSha256(signingKey, stringToSign));

  const target = canonicalQuery ? `${url.origin}${canonicalUri}?${canonicalQuery}` : `${url.origin}${canonicalUri}`;
  let fetchBody: string | ArrayBuffer | undefined;
  if (typeof body === 'string') {
    fetchBody = body;
  } else if (body) {
    const copy = new Uint8Array(body.byteLength);
    copy.set(body);
    fetchBody = copy.buffer;
  }
  return fetch(target, {
    method,
    headers: {
      ...headers,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: fetchBody,
  });
}

function decodeXml(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function xmlTag(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? decodeXml(m[1].trim()) : null;
}

function validateMedia(mimeType: string, sizeBytes?: number, category?: string): string {
  const cleanMime = mimeType.split(';')[0].trim().toLowerCase();
  const isVideo = ALLOWED_VIDEO_MIME_TYPES.has(cleanMime);
  const isImage = ALLOWED_IMAGE_MIME_TYPES.has(cleanMime);
  const isAudio = ALLOWED_AUDIO_MIME_TYPES.has(cleanMime);
  if (!isVideo && !isImage && !isAudio) {
    throw new Error(`Unsupported MIME type "${cleanMime}".`);
  }
  if ((category === 'video' || category === 'videos') && !isVideo) {
    throw new Error(`Expected video MIME type, got "${cleanMime}".`);
  }
  if (
    (category === 'thumbnail' || category === 'thumbnails' || category === 'avatar' || category === 'avatars' || category === 'image') &&
    !isImage
  ) {
    throw new Error(`Expected image MIME type, got "${cleanMime}".`);
  }
  if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes)) {
    const max = isVideo ? 2 * 1024 * 1024 * 1024 : isImage ? 25 * 1024 * 1024 : 200 * 1024 * 1024;
    if (sizeBytes <= 0 || sizeBytes > max) {
      throw new Error('File size is invalid or exceeds limit.');
    }
  }
  return cleanMime;
}

async function verifyAdmin(req: Request): Promise<void> {
  const auth = req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) throw new Error('Unauthorized: Missing administrator token.');

  const supabaseUrl = (Deno.env.get('SUPABASE_URL') || req.headers.get('x-supabase-url') || '')
    .trim()
    .replace(/\/+$/, '');
  const apiKey = (
    Deno.env.get('SUPABASE_ANON_KEY') ||
    req.headers.get('x-supabase-apikey') ||
    req.headers.get('apikey') ||
    ''
  ).trim();

  if (!supabaseUrl || !apiKey) {
    throw new Error('Supabase URL & key required for admin authentication.');
  }

  const headers = { apikey: apiKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, { headers });
  if (!userRes.ok) throw new Error('Unauthorized: Invalid Supabase session.');
  const user = (await userRes.json().catch(() => null)) as { id?: string } | null;
  if (!user?.id) throw new Error('Unauthorized: Missing user id.');

  const verifyRpc = await fetch(`${supabaseUrl}/rest/v1/rpc/verify_current_blade_admin`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  if (verifyRpc.ok) {
    const res = (await verifyRpc.json().catch(() => null)) as { authorized?: boolean } | null;
    if (res?.authorized === true) return;
    throw new Error('Forbidden: Active BLADE administrator privileges required.');
  }

  const admRes = await fetch(
    `${supabaseUrl}/rest/v1/blade_admins?select=id&user_id=eq.${encodeURIComponent(user.id)}&is_active=eq.true&limit=1`,
    { headers }
  );
  if (admRes.ok) {
    const rows = (await admRes.json().catch(() => [])) as unknown[];
    if (Array.isArray(rows) && rows.length > 0) return;
  }
  throw new Error('Forbidden: Account lacks BLADE administrator privileges.');
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }

  try {
    await verifyAdmin(req);

    const url = new URL(req.url);
    const subPath = url.pathname.replace(/^.*\/r2-media/, '').replace(/\/+$/, '') || '/';
    const body =
      req.method === 'POST'
        ? ((await req.json().catch(() => ({}))) as Record<string, unknown>)
        : {};
    const cfg = resolveConfig(req, body);

    if (subPath === '/status' && req.method === 'GET') {
      const missing = missingEnvVars(cfg);
      let reachable = false;
      let connectivityError: string | undefined;
      if (cfg.endpoint && cfg.accessKeyId && cfg.secretAccessKey && cfg.bucketName) {
        const res = await signedS3Fetch({ config: cfg, method: 'GET', query: { 'list-type': '2', 'max-keys': '1' } });
        reachable = res.ok;
        if (!res.ok) connectivityError = `R2 check returned ${res.status}`;
      }
      return jsonResponse(req, 200, {
        configured: missing.length === 0,
        reachable,
        bucketName: cfg.bucketName,
        publicUrl: cfg.publicUrl,
        endpointHost: cfg.endpoint ? new URL(cfg.endpoint).host : '',
        missingEnvVars: missing,
        connectivityError,
      });
    }

    if (subPath === '/monitoring' && req.method === 'GET') {
      const accountId =
        cfg.accountId ||
        (cfg.endpoint.match(/https?:\/\/([a-f0-9]{20,})\.r2\.cloudflarestorage\.com/i)?.[1] ?? '');
      const cfToken = (Deno.env.get('CLOUDFLARE_API_TOKEN') ?? '').trim();
      const supaUrl = (Deno.env.get('SUPABASE_URL') || req.headers.get('x-supabase-url') || '')
        .trim()
        .replace(/\/+$/, '');
      const supaToken = (Deno.env.get('SUPABASE_ACCESS_TOKEN') ?? '').trim();

      const now = new Date();
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
      const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
      const monthStartIso = monthStart.toISOString();
      const monthEndIso = now.toISOString();
      const elapsedMonthFraction = Math.min(
        1,
        Math.max(0.01, (now.getTime() - monthStart.getTime()) / (nextMonth.getTime() - monthStart.getTime()))
      );

      const envAllowanceGb = Number((Deno.env.get('R2_FREE_ALLOWANCE_GB') ?? '').trim());
      const freeAllowanceGbMonth = Number.isFinite(envAllowanceGb) && envAllowanceGb > 0 ? envAllowanceGb : 10;
      const freeTierAllowanceBytes = Math.round(freeAllowanceGbMonth * 1024 * 1024 * 1024);
      const allowanceSource: 'cloudflare-free-tier' | 'server-env' =
        Number.isFinite(envAllowanceGb) && envAllowanceGb > 0 ? 'server-env' : 'cloudflare-free-tier';

      const envClassA = Number((Deno.env.get('R2_CLASS_A_ALLOWANCE') ?? '').trim());
      const envClassB = Number((Deno.env.get('R2_CLASS_B_ALLOWANCE') ?? '').trim());
      const classAFreeAllowance = Number.isFinite(envClassA) && envClassA > 0 ? Math.round(envClassA) : 1_000_000;
      const classBFreeAllowance = Number.isFinite(envClassB) && envClassB > 0 ? Math.round(envClassB) : 10_000_000;

      const envDiskGb = Number((Deno.env.get('SUPABASE_DB_DISK_GB') ?? '').trim());
      const envStorageQuotaGb = Number((Deno.env.get('SUPABASE_STORAGE_QUOTA_GB') ?? '').trim());
      const envEgressQuotaGb = Number((Deno.env.get('SUPABASE_EGRESS_QUOTA_GB') ?? '').trim());

      const vPref = (url.searchParams.get('videosPrefix') || 'videos').replace(/^\/+|\/+$/g, '').toLowerCase();
      const tPref = (url.searchParams.get('thumbnailsPrefix') || 'thumbnails').replace(/^\/+|\/+$/g, '').toLowerCase();
      const aPref = (url.searchParams.get('avatarsPrefix') || 'avatars').replace(/^\/+|\/+$/g, '').toLowerCase();

      let s3Available = false;
      let s3Bytes = 0;
      let s3Count = 0;
      let s3Truncated = false;
      let videoCount = 0;
      let videoBytes = 0;
      let imageCount = 0;
      let imageBytes = 0;
      let thumbnailCount = 0;
      let thumbnailBytes = 0;
      let profilePictureCount = 0;
      let profilePictureBytes = 0;
      let otherImageCount = 0;
      let otherImageBytes = 0;
      let otherCount = 0;
      let otherBytes = 0;

      let monthNewObjectCount = 0;
      let monthVideoCount = 0;
      let monthThumbnailCount = 0;
      let monthImageCount = 0;
      let monthOtherCount = 0;
      let monthTotalBytesUploaded = 0;
      const monthlyUploadDays = new Map<string, { date: string; totalCount: number; totalBytes: number; videoCount: number; thumbnailCount: number; imageCount: number; otherCount: number }>();

      if (cfg.endpoint && cfg.accessKeyId && cfg.secretAccessKey && cfg.bucketName) {
        let token: string | undefined;
        for (let page = 0; page < 15; page++) {
          const res = await signedS3Fetch({
            config: cfg,
            method: 'GET',
            query: { 'list-type': '2', 'max-keys': '1000', 'continuation-token': token },
          });
          if (!res.ok) break;
          s3Available = true;
          const xml = await res.text();
          const blocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];
          for (const b of blocks) {
            const key = xmlTag(b, 'Key');
            if (!key) continue;
            const sz = Number(xmlTag(b, 'Size') ?? '0');
            const lm = xmlTag(b, 'LastModified');
            s3Bytes += sz;
            s3Count += 1;
            const clean = key.replace(/^\/+/, '').toLowerCase();
            const isVid = /\.(mp4|m4v|mov|webm|mkv|3gp|avi|mpeg|mpg|ogv)$/i.test(clean) ||
              (clean.startsWith(`${vPref}/`) && !/\.(jpg|jpeg|png|webp|gif|avif|heic|heif|svg|bmp)$/i.test(clean));
            const isThumb = clean.startsWith(`${tPref}/`) || clean.includes('/thumb') || /_thumb\./.test(clean);
            const isAvatar = clean.startsWith(`${aPref}/`) || clean.includes('/avatar') || clean.includes('/profile/');
            const isImg = /\.(jpg|jpeg|png|webp|gif|avif|heic|heif|svg|bmp)$/i.test(clean) || isThumb || isAvatar;
            if (isVid) {
              videoCount += 1;
              videoBytes += sz;
            } else if (isImg) {
              imageCount += 1;
              imageBytes += sz;
              if (isThumb) {
                thumbnailCount += 1;
                thumbnailBytes += sz;
              } else if (isAvatar) {
                profilePictureCount += 1;
                profilePictureBytes += sz;
              } else {
                otherImageCount += 1;
                otherImageBytes += sz;
              }
            } else {
              otherCount += 1;
              otherBytes += sz;
            }

            if (lm) {
              const lmMs = Date.parse(lm);
              if (Number.isFinite(lmMs) && lmMs >= monthStart.getTime()) {
                const dKey = new Date(lmMs).toISOString().slice(0, 10);
                monthNewObjectCount += 1;
                monthTotalBytesUploaded += sz;
                const dRow = monthlyUploadDays.get(dKey) ?? {
                  date: dKey,
                  totalCount: 0,
                  totalBytes: 0,
                  videoCount: 0,
                  thumbnailCount: 0,
                  imageCount: 0,
                  otherCount: 0,
                };
                dRow.totalCount += 1;
                dRow.totalBytes += sz;
                if (isVid) {
                  monthVideoCount += 1;
                  dRow.videoCount += 1;
                } else if (isImg) {
                  if (isThumb) {
                    monthThumbnailCount += 1;
                    dRow.thumbnailCount += 1;
                  } else {
                    monthImageCount += 1;
                    dRow.imageCount += 1;
                  }
                } else {
                  monthOtherCount += 1;
                  dRow.otherCount += 1;
                }
                monthlyUploadDays.set(dKey, dRow);
              }
            }
          }
          const isTrunc = xmlTag(xml, 'IsTruncated') === 'true';
          const next = xmlTag(xml, 'NextContinuationToken') ?? undefined;
          if (!isTrunc || !next) break;
          token = next;
          if (page === 14) s3Truncated = true;
        }
      }

      let graphqlStatus: 'ok' | 'unconfigured' | 'error' = 'unconfigured';
      let graphqlError: string | undefined;
      let gqlPayload: number | null = null;
      let gqlMetadata: number | null = null;
      let gqlObjects: number | null = null;
      let gqlUploads: number | null = null;
      let gqlReportedAt: string | null = null;

      if (cfToken && accountId) {
        try {
          const sinceIso = monthStartIso;
          const gRes = await fetch('https://api.cloudflare.com/client/v4/graphql', {
            method: 'POST',
            headers: { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              query: `query($accountTag: String!, $since: Time!) {
                viewer {
                  accounts(filter: { accountTag: $accountTag }) {
                    r2StorageAdaptiveGroups(limit: 500, orderBy: [datetime_DESC], filter: { datetime_geq: $since }) {
                      dimensions { datetime bucketName }
                      max { payloadSize metadataSize objectCount uploadCount }
                    }
                  }
                }
              }`,
              variables: { accountTag: accountId, since: sinceIso },
            }),
          });
          if (!gRes.ok) throw new Error(`GraphQL HTTP ${gRes.status}`);
          const gJson = (await gRes.json()) as {
            data?: { viewer?: { accounts?: Array<{ r2StorageAdaptiveGroups?: Array<{ dimensions?: { datetime?: string; bucketName?: string }; max?: { payloadSize?: number; metadataSize?: number; objectCount?: number; uploadCount?: number } }> }> } };
            errors?: Array<{ message?: string }>;
          };
          if (gJson.errors?.length) throw new Error(gJson.errors[0]?.message || 'GraphQL error');
          const seen = new Set<string>();
          gqlPayload = 0;
          gqlMetadata = 0;
          gqlObjects = 0;
          gqlUploads = 0;
          for (const row of gJson.data?.viewer?.accounts?.[0]?.r2StorageAdaptiveGroups ?? []) {
            const bName = (row.dimensions?.bucketName ?? '').trim();
            if (!bName || seen.has(bName)) continue;
            seen.add(bName);
            gqlPayload += Number(row.max?.payloadSize ?? 0);
            gqlMetadata += Number(row.max?.metadataSize ?? 0);
            gqlObjects += Number(row.max?.objectCount ?? 0);
            gqlUploads += Number(row.max?.uploadCount ?? 0);
            const dt = row.dimensions?.datetime ?? '';
            if (dt && (!gqlReportedAt || dt > gqlReportedAt)) gqlReportedAt = dt;
          }
          graphqlStatus = 'ok';
        } catch (err) {
          graphqlStatus = 'error';
          graphqlError = err instanceof Error ? err.message : 'Cloudflare GraphQL error';
        }
      }

      const projectRef = supaUrl.match(/https?:\/\/([a-z0-9]{15,30})\.supabase\./i)?.[1] ?? null;
      let allocatedDiskBytes = Number.isFinite(envDiskGb) && envDiskGb > 0 ? Math.round(envDiskGb * 1024 * 1024 * 1024) : null;
      let diskSource: 'management-api' | 'server-config' | 'unavailable' = allocatedDiskBytes ? 'server-config' : 'unavailable';
      if (supaToken && projectRef) {
        const dRes = await fetch(`https://api.supabase.com/v1/projects/${projectRef}/config/disk`, {
          headers: { Authorization: `Bearer ${supaToken}` },
        }).catch(() => null);
        if (dRes?.ok) {
          const dJson = (await dRes.json().catch(() => null)) as { attributes?: { size_gb?: number }; size_gb?: number } | null;
          const gb = dJson?.attributes?.size_gb ?? dJson?.size_gb;
          if (typeof gb === 'number' && gb > 0) {
            allocatedDiskBytes = Math.round(gb * 1024 * 1024 * 1024);
            diskSource = 'management-api';
          }
        }
      }

      const totalStorageBytes = gqlPayload !== null ? gqlPayload + (gqlMetadata ?? 0) : s3Available ? s3Bytes : null;
      const estimatedGbMonthUsed =
        totalStorageBytes !== null ? (totalStorageBytes / (1024 * 1024 * 1024)) * elapsedMonthFraction : null;

      return jsonResponse(req, 200, {
        collectedAt: new Date().toISOString(),
        r2: {
          available: gqlPayload !== null || s3Available,
          accountIdConfigured: Boolean(accountId),
          activeBucketName: cfg.bucketName,
          publicUrl: cfg.publicUrl,
          hasHardLimit: false,
          billingPeriodStart: monthStartIso,
          billingPeriodEnd: monthEndIso,
          elapsedMonthFraction,
          totalStorageBytes,
          payloadSizeBytes: gqlPayload ?? (s3Available ? s3Bytes : null),
          metadataSizeBytes: gqlMetadata,
          objectCount: gqlObjects ?? (s3Available ? s3Count : null),
          pendingUploadCount: gqlUploads,
          videoCount: s3Available ? videoCount : null,
          videoBytes: s3Available ? videoBytes : null,
          imageCount: s3Available ? imageCount : null,
          imageBytes: s3Available ? imageBytes : null,
          thumbnailCount: s3Available ? thumbnailCount : null,
          thumbnailBytes: s3Available ? thumbnailBytes : null,
          profilePictureCount: s3Available ? profilePictureCount : null,
          profilePictureBytes: s3Available ? profilePictureBytes : null,
          otherImageCount: s3Available ? otherImageCount : null,
          otherImageBytes: s3Available ? otherImageBytes : null,
          otherCount: s3Available ? otherCount : null,
          otherBytes: s3Available ? otherBytes : null,
          uploadBandwidthBytes: null,
          downloadBandwidthBytes: null,
          bandwidthAvailable: false,
          bandwidthUnavailableReason: 'Use Express server mode with CLOUDFLARE_API_TOKEN for R2 operation & egress analytics.',
          bandwidthWindowStart: monthStartIso,
          bandwidthWindowEnd: monthEndIso,
          metricsSource: gqlPayload !== null && s3Available ? 'graphql+s3' : gqlPayload !== null ? 'graphql' : s3Available ? 's3-only' : 'unavailable',
          metricsReportedAt: gqlReportedAt,
          inventoryScannedAt: s3Available ? new Date().toISOString() : null,
          inventoryTruncated: s3Truncated,
          freeTierAllowanceBytes,
          estimatedGbMonthUsed,
          freeAllowanceGbMonth,
          gbMonthIsEstimated: true,
          allowanceSource,
          graphqlStatus,
          graphqlError,
          buckets: cfg.bucketName
            ? [
                {
                  name: cfg.bucketName,
                  location: null,
                  storageClass: null,
                  creationDate: null,
                  payloadSizeBytes: gqlPayload ?? (s3Available ? s3Bytes : null),
                  metadataSizeBytes: gqlMetadata,
                  totalStorageBytes,
                  objectCount: gqlObjects ?? (s3Available ? s3Count : null),
                  uploadCount: gqlUploads,
                  uploadBandwidthBytes: null,
                  downloadBandwidthBytes: null,
                  reportedAt: gqlReportedAt,
                  source: gqlPayload !== null ? 'graphql' : 's3-scan',
                },
              ]
            : [],
          monthlyStorageSeries: [],
          monthlyUploads: {
            available: s3Available,
            billingPeriodStart: monthStartIso,
            billingPeriodEnd: monthEndIso,
            newObjectCount: s3Available ? monthNewObjectCount : null,
            videoCount: s3Available ? monthVideoCount : null,
            thumbnailCount: s3Available ? monthThumbnailCount : null,
            imageCount: s3Available ? monthImageCount : null,
            otherCount: s3Available ? monthOtherCount : null,
            totalBytesUploaded: s3Available ? monthTotalBytesUploaded : null,
            truncated: s3Truncated,
            dailySeries: Array.from(monthlyUploadDays.values()).sort((a, b) => a.date.localeCompare(b.date)),
          },
          operations: {
            available: false,
            billingPeriodStart: monthStartIso,
            billingPeriodEnd: monthEndIso,
            classACount: null,
            classAFreeAllowance,
            classBCount: null,
            classBFreeAllowance,
            readRequests: null,
            writeRequests: null,
            deleteRequests: null,
            otherRequests: null,
            dailySeries: [],
            unavailableReason: 'Requires Express server mode with CLOUDFLARE_API_TOKEN for r2OperationsAdaptiveGroups.',
          },
          egress: {
            available: false,
            billingPeriodStart: monthStartIso,
            billingPeriodEnd: monthEndIso,
            uploadIngressBytes: null,
            downloadEgressBytes: null,
            freeAllowanceLabel: 'Unlimited ($0 free egress on R2)',
            egressCostUsd: 0,
            billingModelNote: 'Cloudflare R2 charges $0.00/GB for egress on all plans.',
          },
        },
        supabaseInfra: {
          projectRef,
          projectRegion: null,
          projectStatus: null,
          planName: null,
          allocatedDiskBytes,
          diskSource,
          diskType: null,
          diskFsTotalBytes: null,
          diskFsUsedBytes: null,
          diskFsFreeBytes: null,
          diskFsUsedPercent: null,
          diskMeasuredAt: null,
          storageQuotaBytes:
            Number.isFinite(envStorageQuotaGb) && envStorageQuotaGb > 0
              ? Math.round(envStorageQuotaGb * 1024 * 1024 * 1024)
              : null,
          storageQuotaSource:
            Number.isFinite(envStorageQuotaGb) && envStorageQuotaGb > 0 ? 'server-config' : 'unavailable',
          network: {
            available: false,
            billingPeriodStart: monthStartIso,
            billingPeriodEnd: monthEndIso,
            totalEgressBytes: null,
            cachedEgressBytes: null,
            uncachedEgressBytes: null,
            egressQuotaBytes:
              Number.isFinite(envEgressQuotaGb) && envEgressQuotaGb > 0
                ? Math.round(envEgressQuotaGb * 1024 * 1024 * 1024)
                : null,
            egressQuotaSource:
              Number.isFinite(envEgressQuotaGb) && envEgressQuotaGb > 0 ? 'server-config' : 'unavailable',
            apiRequestsCount: null,
            apiRequestsWindowLabel: null,
            apiRequestsSeries: [],
            unavailableReason: 'Not provided by API: configure SUPABASE_ACCESS_TOKEN on Express server.',
          },
        },
      });
    }

    if (subPath === '/presign' && req.method === 'POST') {
      const key = sanitizeKey(String(body.key ?? ''));
      const contentType = validateMedia(
        String(body.contentType ?? ''),
        typeof body.sizeBytes === 'number' ? body.sizeBytes : undefined,
        typeof body.category === 'string' ? body.category : undefined
      );
      const uploadUrl = await presignS3Url({ config: cfg, method: 'PUT', key, expiresInSeconds: 900 });
      return jsonResponse(req, 200, {
        uploadUrl,
        method: 'PUT',
        key,
        bucket: cfg.bucketName,
        contentType,
        publicUrl: buildPublicUrl(cfg.publicUrl, key),
        expiresInSeconds: 900,
      });
    }

    if (subPath === '/multipart/start' && req.method === 'POST') {
      const key = sanitizeKey(String(body.key ?? ''));
      const contentType = validateMedia(
        String(body.contentType ?? ''),
        typeof body.sizeBytes === 'number' ? body.sizeBytes : undefined,
        typeof body.category === 'string' ? body.category : undefined
      );
      const res = await signedS3Fetch({
        config: cfg,
        method: 'POST',
        key,
        query: { uploads: '' },
        headers: { 'content-type': contentType, 'cache-control': 'public, max-age=31536000, immutable' },
      });
      const xml = await res.text();
      if (!res.ok) throw new Error(`R2 start multipart failed (${res.status})`);
      const uploadId = xmlTag(xml, 'UploadId');
      if (!uploadId) throw new Error('R2 did not return UploadId.');
      return jsonResponse(req, 200, {
        uploadId,
        key,
        bucket: cfg.bucketName,
        contentType,
        publicUrl: buildPublicUrl(cfg.publicUrl, key),
      });
    }

    if (subPath === '/multipart/sign-part' && req.method === 'POST') {
      const key = sanitizeKey(String(body.key ?? ''));
      const uploadId = String(body.uploadId ?? '').trim();
      const partNumber = Number(body.partNumber);
      const signed = await presignS3Url({
        config: cfg,
        method: 'PUT',
        key,
        query: { partNumber: String(partNumber), uploadId },
        expiresInSeconds: 900,
      });
      return jsonResponse(req, 200, { url: signed, partNumber, key });
    }

    if (subPath === '/multipart/complete' && req.method === 'POST') {
      const key = sanitizeKey(String(body.key ?? ''));
      const uploadId = String(body.uploadId ?? '').trim();
      const parts = Array.isArray(body.parts) ? (body.parts as Array<{ partNumber: number; etag: string }>) : [];
      const xmlParts = parts
        .sort((a, b) => a.partNumber - b.partNumber)
        .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag.replace(/^"+|"+$/g, '')}"</ETag></Part>`)
        .join('');
      const res = await signedS3Fetch({
        config: cfg,
        method: 'POST',
        key,
        query: { uploadId },
        headers: { 'content-type': 'application/xml' },
        body: `<CompleteMultipartUpload>${xmlParts}</CompleteMultipartUpload>`,
      });
      const xml = await res.text();
      if (!res.ok) throw new Error(`R2 complete multipart failed (${res.status})`);
      return jsonResponse(req, 200, {
        key,
        publicUrl: buildPublicUrl(cfg.publicUrl, key),
        etag: xmlTag(xml, 'ETag')?.replace(/^"|"$/g, '') ?? null,
      });
    }

    if (subPath === '/multipart/abort' && req.method === 'POST') {
      const key = sanitizeKey(String(body.key ?? ''));
      const uploadId = String(body.uploadId ?? '').trim();
      await signedS3Fetch({ config: cfg, method: 'DELETE', key, query: { uploadId } });
      return jsonResponse(req, 200, { ok: true });
    }

    if (subPath === '/objects' && req.method === 'GET') {
      const prefix = url.searchParams.get('prefix') || '';
      const res = await signedS3Fetch({
        config: cfg,
        method: 'GET',
        query: { 'list-type': '2', 'max-keys': '1000', prefix: prefix || undefined },
      });
      const xml = await res.text();
      if (!res.ok) throw new Error(`R2 list failed (${res.status})`);
      const blocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];
      const objects = blocks
        .map((b) => {
          const key = xmlTag(b, 'Key');
          if (!key) return null;
          return {
            key,
            sizeBytes: Number(xmlTag(b, 'Size') ?? '0'),
            lastModified: xmlTag(b, 'LastModified'),
            etag: xmlTag(b, 'ETag')?.replace(/^"|"$/g, '') ?? null,
            publicUrl: buildPublicUrl(cfg.publicUrl, key),
          };
        })
        .filter(Boolean);
      return jsonResponse(req, 200, { bucket: cfg.bucketName, publicUrl: cfg.publicUrl, objects, truncated: false });
    }

    if (subPath === '/delete' && req.method === 'POST') {
      const keys = Array.isArray(body.keys) ? (body.keys as string[]).map(sanitizeKey) : [];
      for (const k of keys) {
        await signedS3Fetch({ config: cfg, method: 'DELETE', key: k });
      }
      return jsonResponse(req, 200, { deleted: keys });
    }

    if (subPath === '/head' && req.method === 'POST') {
      const key = sanitizeKey(String(body.key ?? ''));
      const res = await signedS3Fetch({ config: cfg, method: 'HEAD', key });
      return jsonResponse(req, 200, {
        exists: res.ok,
        sizeBytes: res.ok ? Number(res.headers.get('content-length') ?? '0') : null,
        contentType: res.headers.get('content-type'),
        key,
        publicUrl: buildPublicUrl(cfg.publicUrl, key),
      });
    }

    return jsonResponse(req, 404, { error: `Unknown r2-media route: ${subPath}` });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'R2 request failed.';
    const status = msg.startsWith('Unauthorized') ? 401 : msg.startsWith('Forbidden') ? 403 : 400;
    return jsonResponse(req, status, { error: msg });
  }
});
