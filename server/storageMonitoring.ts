import {
  listR2Objects,
  resolveR2Config,
  type R2ServerConfig,
} from './r2Client';

export interface ServerR2BucketMetric {
  name: string;
  location: string | null;
  storageClass: string | null;
  creationDate: string | null;
  payloadSizeBytes: number | null;
  metadataSizeBytes: number | null;
  totalStorageBytes: number | null;
  objectCount: number | null;
  uploadCount: number | null;
  uploadBandwidthBytes: number | null;
  downloadBandwidthBytes: number | null;
  reportedAt: string | null;
  source: 'graphql' | 's3-scan' | 'rest';
}

export interface ServerR2MonthlyStoragePoint {
  date: string;
  payloadBytes: number;
  metadataBytes: number;
  totalBytes: number;
  objectCount: number;
}

export interface ServerR2MonthlyUploadDayPoint {
  date: string;
  totalCount: number;
  totalBytes: number;
  videoCount: number;
  thumbnailCount: number;
  imageCount: number;
  otherCount: number;
}

export interface ServerR2OperationDayPoint {
  date: string;
  classACount: number;
  classBCount: number;
  deleteCount: number;
}

export interface ServerStorageMonitoringPayload {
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
    buckets: ServerR2BucketMetric[];
    monthlyStorageSeries: ServerR2MonthlyStoragePoint[];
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
      dailySeries: ServerR2MonthlyUploadDayPoint[];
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
      dailySeries: ServerR2OperationDayPoint[];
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

export interface MediaPrefixHints {
  videosPrefix: string;
  thumbnailsPrefix: string;
  avatarsPrefix: string;
  mediaPrefix: string;
}

const ONE_GB_BYTES = 1024 * 1024 * 1024;
const CLOUDFLARE_R2_FREE_STORAGE_GB_MONTH = 10;
const CLOUDFLARE_R2_FREE_CLASS_A_MONTHLY = 1_000_000;
const CLOUDFLARE_R2_FREE_CLASS_B_MONTHLY = 10_000_000;

const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|3gp|avi|mpeg|mpg|ogv)$/i;
const IMAGE_EXT_RE = /\.(jpg|jpeg|png|webp|gif|avif|heic|heif|svg|bmp)$/i;

const CLASS_A_ACTIONS = new Set([
  'PutObject',
  'CopyObject',
  'CompleteMultipartUpload',
  'CreateMultipartUpload',
  'UploadPart',
  'UploadPartCopy',
  'ListBuckets',
  'ListObjects',
  'ListObjectsV2',
  'ListMultipartUploads',
  'ListParts',
  'PutBucketCors',
  'PutBucketEncryption',
  'PutBucketLifecycleConfiguration',
  'PutBucketPublicAccess',
  'PutEventNotificationConfig',
  'RestoreObject',
]);

const WRITE_ACTIONS = new Set([
  'PutObject',
  'CopyObject',
  'CompleteMultipartUpload',
  'CreateMultipartUpload',
  'UploadPart',
  'UploadPartCopy',
]);

const CLASS_B_ACTIONS = new Set([
  'GetObject',
  'HeadObject',
  'HeadBucket',
  'GetBucketEncryption',
  'GetBucketLocation',
  'GetBucketCors',
  'GetBucketLifecycleConfiguration',
  'UsageSummary',
]);

const DELETE_ACTIONS = new Set([
  'DeleteObject',
  'DeleteObjects',
  'AbortMultipartUpload',
  'DeleteBucket',
  'DeleteBucketCors',
  'DeleteBucketEncryption',
  'DeleteBucketLifecycleConfiguration',
]);

function parsePositiveEnvNumber(name: string): number | null {
  const raw = (process.env[name] ?? '').trim();
  if (!raw) return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
}

function parsePositiveEnvGb(name: string): number | null {
  const num = parsePositiveEnvNumber(name);
  return num !== null ? Math.round(num * ONE_GB_BYTES) : null;
}

function getUtcBillingMonthWindow(now = new Date()): {
  startIso: string;
  endIso: string;
  startMs: number;
  elapsedFraction: number;
  daysInMonth: number;
} {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const startDate = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
  const nextMonthDate = new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0));
  const startMs = startDate.getTime();
  const fullMonthMs = nextMonthDate.getTime() - startMs;
  const elapsedMs = Math.max(60_000, now.getTime() - startMs);
  const daysInMonth = Math.round(fullMonthMs / 86_400_000);
  const elapsedFraction = Math.min(1, Math.max(0.01, elapsedMs / fullMonthMs));
  return {
    startIso: startDate.toISOString(),
    endIso: now.toISOString(),
    startMs,
    elapsedFraction,
    daysInMonth,
  };
}

function inferR2AccountId(cfg: R2ServerConfig): string {
  if (cfg.accountId) return cfg.accountId;
  if (cfg.endpoint) {
    const m = cfg.endpoint.match(/https?:\/\/([a-f0-9]{20,})\.r2\.cloudflarestorage\.com/i);
    if (m?.[1]) return m[1];
  }
  return '';
}

function extractSupabaseProjectRef(supabaseUrl: string): string | null {
  try {
    const parsed = new URL(supabaseUrl);
    const m = parsed.hostname.match(/^([a-z0-9]{15,30})\.supabase\.(?:co|in|net)$/i);
    return m?.[1] ?? null;
  } catch {
    return null;
  }
}

function classifyR2Key(
  key: string,
  prefixes: MediaPrefixHints
): {
  kind: 'video' | 'image' | 'other';
  isThumbnail: boolean;
  isProfilePicture: boolean;
} {
  const clean = key.replace(/^\/+/, '').toLowerCase();
  const vPref = (prefixes.videosPrefix || 'videos').replace(/^\/+|\/+$/g, '').toLowerCase();
  const tPref = (prefixes.thumbnailsPrefix || 'thumbnails').replace(/^\/+|\/+$/g, '').toLowerCase();
  const aPref = (prefixes.avatarsPrefix || 'avatars').replace(/^\/+|\/+$/g, '').toLowerCase();

  const isThumbHint =
    clean.startsWith(`${tPref}/`) ||
    clean.includes('/thumbnails/') ||
    clean.includes('/thumb/') ||
    /_thumb\./.test(clean) ||
    /thumbnail/.test(clean);
  const isAvatarHint =
    clean.startsWith(`${aPref}/`) ||
    clean.includes('/avatars/') ||
    clean.includes('/avatar/') ||
    clean.includes('/profile/') ||
    clean.includes('/pfp/');

  if (VIDEO_EXT_RE.test(clean) || (clean.startsWith(`${vPref}/`) && !IMAGE_EXT_RE.test(clean))) {
    return { kind: 'video', isThumbnail: false, isProfilePicture: false };
  }

  if (IMAGE_EXT_RE.test(clean) || isThumbHint || isAvatarHint) {
    return {
      kind: 'image',
      isThumbnail: isThumbHint,
      isProfilePicture: isAvatarHint && !isThumbHint,
    };
  }

  return { kind: 'other', isThumbnail: false, isProfilePicture: false };
}

interface CloudflareRestBucket {
  name: string;
  creation_date?: string;
  location?: string;
  storage_class?: string;
}

async function fetchCloudflareR2BucketsRest(
  accountId: string,
  apiToken: string
): Promise<CloudflareRestBucket[]> {
  const buckets: CloudflareRestBucket[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < 5; page++) {
    const qs = cursor ? `?per_page=100&cursor=${encodeURIComponent(cursor)}` : '?per_page=100';
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/buckets${qs}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
      }
    );

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Cloudflare R2 buckets API failed (${res.status}): ${txt.slice(0, 180)}`);
    }

    const json = (await res.json()) as {
      success?: boolean;
      errors?: Array<{ message?: string }>;
      result?: { buckets?: CloudflareRestBucket[] } | CloudflareRestBucket[];
      result_info?: { cursor?: string };
    };

    if (json.success === false) {
      const errMsg = json.errors?.map((e) => e.message).filter(Boolean).join('; ') || 'API error';
      throw new Error(`Cloudflare R2 buckets API rejected request: ${errMsg}`);
    }

    const list = Array.isArray(json.result)
      ? json.result
      : Array.isArray(json.result?.buckets)
      ? json.result.buckets
      : [];
    buckets.push(...list);

    const nextCursor = json.result_info?.cursor;
    if (!nextCursor) break;
    cursor = nextCursor;
  }

  return buckets;
}

async function executeCloudflareGraphql(
  apiToken: string,
  query: string,
  variables: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Cloudflare GraphQL API failed (${res.status}): ${txt.slice(0, 180)}`);
  }

  const json = (await res.json()) as {
    data?: Record<string, unknown>;
    errors?: Array<{ message?: string }>;
  };

  if (Array.isArray(json.errors) && json.errors.length > 0) {
    const msg = json.errors.map((e) => e.message).filter(Boolean).join('; ');
    throw new Error(msg || 'Cloudflare GraphQL returned an error.');
  }

  return json.data ?? {};
}

interface GraphqlBucketStorage {
  bucketName: string;
  datetime: string;
  payloadSize: number;
  metadataSize: number;
  objectCount: number;
  uploadCount: number;
}

async function fetchCloudflareR2GraphqlStorage(
  accountId: string,
  apiToken: string,
  monthStartIso: string
): Promise<{
  buckets: Map<string, GraphqlBucketStorage>;
  reportedAt: string | null;
  dailySeries: ServerR2MonthlyStoragePoint[];
}> {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const sinceIso = monthStartIso < sevenDaysAgo ? monthStartIso : sevenDaysAgo;

  const query = `
    query BladeR2StorageMetrics($accountTag: String!, $since: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          r2StorageAdaptiveGroups(
            limit: 3000
            orderBy: [datetime_DESC]
            filter: { datetime_geq: $since }
          ) {
            dimensions {
              datetime
              bucketName
            }
            max {
              payloadSize
              metadataSize
              objectCount
              uploadCount
            }
          }
        }
      }
    }
  `;

  const data = await executeCloudflareGraphql(apiToken, query, {
    accountTag: accountId,
    since: sinceIso,
  });

  const viewer = (data.viewer ?? {}) as {
    accounts?: Array<{
      r2StorageAdaptiveGroups?: Array<{
        dimensions?: { datetime?: string; bucketName?: string };
        max?: {
          payloadSize?: number;
          metadataSize?: number;
          objectCount?: number;
          uploadCount?: number;
        };
      }>;
    }>;
  };

  const groups = viewer.accounts?.[0]?.r2StorageAdaptiveGroups ?? [];
  const latestByBucket = new Map<string, GraphqlBucketStorage>();
  const latestPerBucketDate = new Map<string, GraphqlBucketStorage>();
  const monthDatePrefix = monthStartIso.slice(0, 10);
  let latestTimestamp: string | null = null;

  for (const row of groups) {
    const bucketName = (row.dimensions?.bucketName ?? '').trim();
    const dt = (row.dimensions?.datetime ?? '').trim();
    if (!bucketName || !dt) continue;

    const payloadSize = Number(row.max?.payloadSize ?? 0);
    const metadataSize = Number(row.max?.metadataSize ?? 0);
    const objectCount = Number(row.max?.objectCount ?? 0);
    const uploadCount = Number(row.max?.uploadCount ?? 0);

    if (!latestByBucket.has(bucketName)) {
      latestByBucket.set(bucketName, {
        bucketName,
        datetime: dt,
        payloadSize,
        metadataSize,
        objectCount,
        uploadCount,
      });
    }

    const dayKey = dt.slice(0, 10);
    if (dayKey >= monthDatePrefix) {
      const composite = `${bucketName}::${dayKey}`;
      if (!latestPerBucketDate.has(composite)) {
        latestPerBucketDate.set(composite, {
          bucketName,
          datetime: dt,
          payloadSize,
          metadataSize,
          objectCount,
          uploadCount,
        });
      }
    }

    if (!latestTimestamp || dt > latestTimestamp) {
      latestTimestamp = dt;
    }
  }

  const byDate = new Map<string, ServerR2MonthlyStoragePoint>();
  for (const snap of latestPerBucketDate.values()) {
    const dayKey = snap.datetime.slice(0, 10);
    const cur = byDate.get(dayKey) ?? {
      date: dayKey,
      payloadBytes: 0,
      metadataBytes: 0,
      totalBytes: 0,
      objectCount: 0,
    };
    cur.payloadBytes += snap.payloadSize;
    cur.metadataBytes += snap.metadataSize;
    cur.totalBytes += snap.payloadSize + snap.metadataSize;
    cur.objectCount += snap.objectCount;
    byDate.set(dayKey, cur);
  }

  const dailySeries = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));

  return { buckets: latestByBucket, reportedAt: latestTimestamp, dailySeries };
}

async function fetchCloudflareR2Operations(
  accountId: string,
  apiToken: string,
  monthStartIso: string,
  monthEndIso: string
): Promise<{
  available: boolean;
  classACount: number | null;
  classBCount: number | null;
  readRequests: number | null;
  writeRequests: number | null;
  deleteRequests: number | null;
  otherRequests: number | null;
  dailySeries: ServerR2OperationDayPoint[];
  responseObjectSizeBytes: number | null;
  responseObjectSizePerBucket: Map<string, number>;
  unavailableReason?: string;
}> {
  const startDate = monthStartIso.slice(0, 10);
  const endDate = monthEndIso.slice(0, 10);

  const runOpsQuery = async (withDateAndBucket: boolean) => {
    const dims = withDateAndBucket ? 'actionType\n date\n bucketName' : 'actionType\n bucketName';
    const filter = withDateAndBucket
      ? '{ date_geq: $startDate, date_leq: $endDate }'
      : '{ datetime_geq: $startIso, datetime_leq: $endIso }';
    const sig = withDateAndBucket
      ? '($accountTag: String!, $startDate: Date!, $endDate: Date!)'
      : '($accountTag: String!, $startIso: Time!, $endIso: Time!)';

    const query = `
      query BladeR2Operations${sig} {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            r2OperationsAdaptiveGroups(
              limit: 5000
              filter: ${filter}
            ) {
              dimensions {
                ${dims}
              }
              sum {
                requests
                responseObjectSize
              }
            }
          }
        }
      }
    `;

    const vars = withDateAndBucket
      ? { accountTag: accountId, startDate, endDate }
      : { accountTag: accountId, startIso: monthStartIso, endIso: monthEndIso };

    const data = await executeCloudflareGraphql(apiToken, query, vars);
    const viewer = (data.viewer ?? {}) as {
      accounts?: Array<{
        r2OperationsAdaptiveGroups?: Array<{
          dimensions?: { actionType?: string; date?: string; bucketName?: string };
          sum?: { requests?: number; responseObjectSize?: number };
        }>;
      }>;
    };
    return viewer.accounts?.[0]?.r2OperationsAdaptiveGroups ?? [];
  };

  try {
    let rows: Array<{
      dimensions?: { actionType?: string; date?: string; bucketName?: string };
      sum?: { requests?: number; responseObjectSize?: number };
    }>;

    try {
      rows = await runOpsQuery(true);
    } catch {
      rows = await runOpsQuery(false);
    }

    let classACount = 0;
    let classBCount = 0;
    let readRequests = 0;
    let writeRequests = 0;
    let deleteRequests = 0;
    let otherRequests = 0;
    let responseObjectSizeBytes = 0;
    const responseObjectSizePerBucket = new Map<string, number>();
    const dayMap = new Map<string, ServerR2OperationDayPoint>();

    for (const r of rows) {
      const action = (r.dimensions?.actionType ?? '').trim();
      const dateStr = (r.dimensions?.date ?? '').trim();
      const bucketName = (r.dimensions?.bucketName ?? '').trim() || 'default';
      const reqs = Number(r.sum?.requests ?? 0);
      const respBytes = Number(r.sum?.responseObjectSize ?? 0);

      responseObjectSizeBytes += respBytes;
      responseObjectSizePerBucket.set(
        bucketName,
        (responseObjectSizePerBucket.get(bucketName) ?? 0) + respBytes
      );

      let bucketKind: 'A' | 'B' | 'delete' | 'other' = 'other';
      if (DELETE_ACTIONS.has(action) || action.startsWith('Delete')) {
        deleteRequests += reqs;
        bucketKind = 'delete';
      } else if (CLASS_B_ACTIONS.has(action)) {
        classBCount += reqs;
        readRequests += reqs;
        bucketKind = 'B';
      } else if (CLASS_A_ACTIONS.has(action)) {
        classACount += reqs;
        if (WRITE_ACTIONS.has(action)) {
          writeRequests += reqs;
        }
        bucketKind = 'A';
      } else {
        otherRequests += reqs;
      }

      if (dateStr) {
        const entry = dayMap.get(dateStr) ?? {
          date: dateStr,
          classACount: 0,
          classBCount: 0,
          deleteCount: 0,
        };
        if (bucketKind === 'A') entry.classACount += reqs;
        else if (bucketKind === 'B') entry.classBCount += reqs;
        else if (bucketKind === 'delete') entry.deleteCount += reqs;
        dayMap.set(dateStr, entry);
      }
    }

    const dailySeries = Array.from(dayMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    return {
      available: true,
      classACount,
      classBCount,
      readRequests,
      writeRequests,
      deleteRequests,
      otherRequests,
      dailySeries,
      responseObjectSizeBytes,
      responseObjectSizePerBucket,
    };
  } catch (err) {
    return {
      available: false,
      classACount: null,
      classBCount: null,
      readRequests: null,
      writeRequests: null,
      deleteRequests: null,
      otherRequests: null,
      dailySeries: [],
      responseObjectSizeBytes: null,
      responseObjectSizePerBucket: new Map(),
      unavailableReason:
        err instanceof Error
          ? err.message
          : 'Unable to retrieve Cloudflare R2 operation counts from GraphQL Analytics.',
    };
  }
}

async function fetchCloudflareR2Bandwidth(
  accountId: string,
  apiToken: string,
  monthStartIso: string,
  monthEndIso: string,
  opsFallback: Awaited<ReturnType<typeof fetchCloudflareR2Operations>>
): Promise<{
  available: boolean;
  windowStart: string | null;
  windowEnd: string | null;
  uploadBytes: number | null;
  downloadBytes: number | null;
  perBucket: Map<string, { uploadBytes: number | null; downloadBytes: number | null }>;
  unavailableReason?: string;
}> {
  try {
    const bwQuery = `
      query BladeR2Bandwidth($accountTag: String!, $start: Time!, $end: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            r2BandwidthUsageAdaptiveGroups(
              limit: 200
              filter: { datetime_geq: $start, datetime_leq: $end }
            ) {
              dimensions {
                bucketName
              }
              sum {
                uploadBytes
                downloadBytes
              }
            }
          }
        }
      }
    `;
    const data = await executeCloudflareGraphql(apiToken, bwQuery, {
      accountTag: accountId,
      start: monthStartIso,
      end: monthEndIso,
    });
    const viewer = (data.viewer ?? {}) as {
      accounts?: Array<{
        r2BandwidthUsageAdaptiveGroups?: Array<{
          dimensions?: { bucketName?: string };
          sum?: { uploadBytes?: number; downloadBytes?: number };
        }>;
      }>;
    };

    const rows = viewer.accounts?.[0]?.r2BandwidthUsageAdaptiveGroups ?? [];
    const perBucket = new Map<string, { uploadBytes: number | null; downloadBytes: number | null }>();
    let totalUp = 0;
    let totalDown = 0;

    for (const r of rows) {
      const name = (r.dimensions?.bucketName ?? '').trim() || 'default';
      const up = Number(r.sum?.uploadBytes ?? 0);
      const down = Number(r.sum?.downloadBytes ?? 0);
      totalUp += up;
      totalDown += down;
      const prev = perBucket.get(name) ?? { uploadBytes: 0, downloadBytes: 0 };
      perBucket.set(name, {
        uploadBytes: (prev.uploadBytes ?? 0) + up,
        downloadBytes: (prev.downloadBytes ?? 0) + down,
      });
    }

    return {
      available: true,
      windowStart: monthStartIso,
      windowEnd: monthEndIso,
      uploadBytes: totalUp,
      downloadBytes: totalDown,
      perBucket,
    };
  } catch (bwErr) {
    if (opsFallback.available && opsFallback.responseObjectSizeBytes !== null) {
      const perBucket = new Map<string, { uploadBytes: number | null; downloadBytes: number | null }>();
      for (const [bName, bytes] of opsFallback.responseObjectSizePerBucket.entries()) {
        perBucket.set(bName, { uploadBytes: null, downloadBytes: bytes });
      }
      return {
        available: true,
        windowStart: monthStartIso,
        windowEnd: monthEndIso,
        uploadBytes: null,
        downloadBytes: opsFallback.responseObjectSizeBytes,
        perBucket,
        unavailableReason:
          'Upload ingress bytes not exposed by current Cloudflare GraphQL plan; showing download egress bytes.',
      };
    }

    return {
      available: false,
      windowStart: monthStartIso,
      windowEnd: monthEndIso,
      uploadBytes: null,
      downloadBytes: null,
      perBucket: new Map(),
      unavailableReason:
        bwErr instanceof Error
          ? bwErr.message
          : 'Unable to retrieve Cloudflare R2 bandwidth metrics.',
    };
  }
}

async function fetchSupabaseInfraMetrics(
  supabaseUrl: string,
  monthStartIso: string,
  monthEndIso: string
): Promise<ServerStorageMonitoringPayload['supabaseInfra']> {
  const projectRef = supabaseUrl ? extractSupabaseProjectRef(supabaseUrl) : null;
  const supaToken = (process.env.SUPABASE_ACCESS_TOKEN ?? '').trim();
  const envDiskBytes = parsePositiveEnvGb('SUPABASE_DB_DISK_GB');
  const storageQuotaBytes = parsePositiveEnvGb('SUPABASE_STORAGE_QUOTA_GB');
  const egressQuotaBytes = parsePositiveEnvGb('SUPABASE_EGRESS_QUOTA_GB');

  let projectRegion: string | null = null;
  let projectStatus: string | null = null;
  let planName: string | null = null;

  let allocatedDiskBytes: number | null = envDiskBytes;
  let diskSource: 'management-api' | 'server-config' | 'unavailable' = envDiskBytes
    ? 'server-config'
    : 'unavailable';
  let diskType: string | null = null;
  let diskFsTotalBytes: number | null = null;
  let diskFsUsedBytes: number | null = null;
  let diskFsFreeBytes: number | null = null;
  let diskFsUsedPercent: number | null = null;
  let diskMeasuredAt: string | null = null;
  let capacityUnavailableReason: string | undefined;

  let apiRequestsCount: number | null = null;
  let apiRequestsWindowLabel: string | null = null;
  let apiRequestsSeries: Array<{ date: string; requests: number }> = [];
  let networkUnavailableReason: string | undefined;

  if (supaToken && projectRef) {
    const authHeaders = {
      Authorization: `Bearer ${supaToken}`,
      'Content-Type': 'application/json',
    };

    try {
      const [projectRes, diskCfgRes, diskUtilRes, apiCountsRes] = await Promise.all([
        fetch(`https://api.supabase.com/v1/projects/${projectRef}`, { headers: authHeaders }).catch(
          () => null
        ),
        fetch(`https://api.supabase.com/v1/projects/${projectRef}/config/disk`, {
          headers: authHeaders,
        }),
        fetch(`https://api.supabase.com/v1/projects/${projectRef}/config/disk/util`, {
          headers: authHeaders,
        }),
        fetch(
          `https://api.supabase.com/v1/projects/${projectRef}/analytics/endpoints/usage.api-counts?interval=1day`,
          { headers: authHeaders }
        ).catch(() => null),
      ]);

      if (projectRes?.ok) {
        const projJson = (await projectRes.json().catch(() => null)) as {
          region?: string;
          status?: string;
          organization_id?: string;
        } | null;
        if (typeof projJson?.region === 'string') projectRegion = projJson.region;
        if (typeof projJson?.status === 'string') projectStatus = projJson.status;
      }

      if (diskCfgRes.ok) {
        const cfgJson = (await diskCfgRes.json().catch(() => null)) as {
          attributes?: { size_gb?: number; type?: string };
          size_gb?: number;
          type?: string;
        } | null;
        const sizeGb = cfgJson?.attributes?.size_gb ?? cfgJson?.size_gb;
        const type = cfgJson?.attributes?.type ?? cfgJson?.type ?? null;
        if (typeof sizeGb === 'number' && Number.isFinite(sizeGb) && sizeGb > 0) {
          allocatedDiskBytes = Math.round(sizeGb * ONE_GB_BYTES);
          diskSource = 'management-api';
        }
        if (typeof type === 'string' && type.trim()) {
          diskType = type.trim();
        }
      } else if (!envDiskBytes) {
        capacityUnavailableReason = `Supabase disk config API returned ${diskCfgRes.status}.`;
      }

      if (diskUtilRes.ok) {
        const utilJson = (await diskUtilRes.json().catch(() => null)) as {
          metrics?: {
            fs_size?: number;
            fs_avail?: number;
            fs_used?: number;
          };
          fs_size?: number;
          total_bytes?: number;
          used_bytes?: number;
          free_bytes?: number;
          used_percentage?: number;
          timestamp?: string;
        } | null;

        const m = utilJson?.metrics;
        const total =
          typeof utilJson?.total_bytes === 'number'
            ? utilJson.total_bytes
            : typeof utilJson?.fs_size === 'number'
            ? utilJson.fs_size
            : typeof m?.fs_size === 'number'
            ? m.fs_size
            : null;
        const used =
          typeof utilJson?.used_bytes === 'number'
            ? utilJson.used_bytes
            : typeof m?.fs_used === 'number'
            ? m.fs_used
            : null;
        const free =
          typeof utilJson?.free_bytes === 'number'
            ? utilJson.free_bytes
            : typeof m?.fs_avail === 'number'
            ? m.fs_avail
            : total !== null && used !== null
            ? Math.max(0, total - used)
            : null;

        if (total !== null && total > 0) {
          diskFsTotalBytes = total;
          if (!allocatedDiskBytes) {
            allocatedDiskBytes = total;
            diskSource = 'management-api';
          }
        }
        if (used !== null && used >= 0) {
          diskFsUsedBytes = used;
        }
        if (free !== null && free >= 0) {
          diskFsFreeBytes = free;
        }
        if (typeof utilJson?.used_percentage === 'number' && Number.isFinite(utilJson.used_percentage)) {
          diskFsUsedPercent = utilJson.used_percentage;
        } else if (diskFsTotalBytes && diskFsUsedBytes !== null) {
          diskFsUsedPercent = (diskFsUsedBytes / diskFsTotalBytes) * 100;
        }
        if (typeof utilJson?.timestamp === 'string' && utilJson.timestamp) {
          diskMeasuredAt = utilJson.timestamp;
        }
      }

      if (apiCountsRes?.ok) {
        const apiJson = (await apiCountsRes.json().catch(() => null)) as {
          result?: Array<{
            timestamp?: string;
            total_rest_requests?: number;
            total_auth_requests?: number;
            total_storage_requests?: number;
            total_realtime_requests?: number;
            count?: number;
          }>;
        } | null;
        const rows = Array.isArray(apiJson?.result) ? apiJson.result : [];
        if (rows.length > 0) {
          let sum = 0;
          const byDate = new Map<string, number>();
          for (const row of rows) {
            const count =
              typeof row.count === 'number'
                ? row.count
                : Number(row.total_rest_requests ?? 0) +
                  Number(row.total_auth_requests ?? 0) +
                  Number(row.total_storage_requests ?? 0) +
                  Number(row.total_realtime_requests ?? 0);
            sum += count;
            if (typeof row.timestamp === 'string' && row.timestamp) {
              const dKey = row.timestamp.slice(0, 10);
              byDate.set(dKey, (byDate.get(dKey) ?? 0) + count);
            }
          }
          apiRequestsCount = sum;
          apiRequestsWindowLabel = 'Recent API analytics window';
          apiRequestsSeries = Array.from(byDate.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([date, requests]) => ({ date, requests }));
        }
      }

      networkUnavailableReason =
        'Supabase Management API does not expose real-time project egress byte counters (cached/uncached) on standard PAT endpoints.';
    } catch (err) {
      if (!envDiskBytes) {
        capacityUnavailableReason =
          err instanceof Error ? err.message : 'Unable to query Supabase Management API.';
      }
      networkUnavailableReason =
        err instanceof Error ? err.message : 'Unable to query Supabase Management API network telemetry.';
    }
  } else {
    if (!envDiskBytes) {
      capacityUnavailableReason =
        'Not provided by API: configure read-only SUPABASE_ACCESS_TOKEN or SUPABASE_DB_DISK_GB on the server to verify allocated disk capacity.';
    }
    networkUnavailableReason =
      'Not provided by API: configure read-only SUPABASE_ACCESS_TOKEN for API analytics or SUPABASE_EGRESS_QUOTA_GB for included egress quota.';
  }

  return {
    projectRef,
    projectRegion,
    projectStatus,
    planName,
    allocatedDiskBytes,
    diskSource,
    diskType,
    diskFsTotalBytes,
    diskFsUsedBytes,
    diskFsFreeBytes,
    diskFsUsedPercent,
    diskMeasuredAt,
    capacityUnavailableReason,
    storageQuotaBytes,
    storageQuotaSource: storageQuotaBytes ? 'server-config' : 'unavailable',
    storageQuotaUnavailableReason: storageQuotaBytes
      ? undefined
      : 'Not provided by API: plan Supabase Storage quota requires SUPABASE_STORAGE_QUOTA_GB configured on the server.',
    network: {
      available: apiRequestsCount !== null,
      billingPeriodStart: monthStartIso,
      billingPeriodEnd: monthEndIso,
      totalEgressBytes: null,
      cachedEgressBytes: null,
      uncachedEgressBytes: null,
      egressQuotaBytes,
      egressQuotaSource: egressQuotaBytes ? 'server-config' : 'unavailable',
      apiRequestsCount,
      apiRequestsWindowLabel,
      apiRequestsSeries,
      unavailableReason: networkUnavailableReason,
    },
  };
}

export async function getServerStorageMonitoring(params: {
  r2Overrides?: { bucketName?: string; publicUrl?: string };
  supabaseUrl: string;
  prefixes?: Partial<MediaPrefixHints>;
}): Promise<ServerStorageMonitoringPayload> {
  const cfg = resolveR2Config(params.r2Overrides);
  const accountId = inferR2AccountId(cfg);
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN ?? '').trim();

  const billingWindow = getUtcBillingMonthWindow();

  const envAllowanceGb = parsePositiveEnvNumber('R2_FREE_ALLOWANCE_GB');
  const freeAllowanceGbMonth = envAllowanceGb ?? CLOUDFLARE_R2_FREE_STORAGE_GB_MONTH;
  const freeTierAllowanceBytes = Math.round(freeAllowanceGbMonth * ONE_GB_BYTES);
  const allowanceSource: 'cloudflare-free-tier' | 'server-env' = envAllowanceGb
    ? 'server-env'
    : 'cloudflare-free-tier';

  const classAFreeAllowance = Math.round(
    parsePositiveEnvNumber('R2_CLASS_A_ALLOWANCE') ?? CLOUDFLARE_R2_FREE_CLASS_A_MONTHLY
  );
  const classBFreeAllowance = Math.round(
    parsePositiveEnvNumber('R2_CLASS_B_ALLOWANCE') ?? CLOUDFLARE_R2_FREE_CLASS_B_MONTHLY
  );

  const prefixHints: MediaPrefixHints = {
    videosPrefix: params.prefixes?.videosPrefix || 'videos',
    thumbnailsPrefix: params.prefixes?.thumbnailsPrefix || 'thumbnails',
    avatarsPrefix: params.prefixes?.avatarsPrefix || 'avatars',
    mediaPrefix: params.prefixes?.mediaPrefix || 'media',
  };

  const supabaseInfra = await fetchSupabaseInfraMetrics(
    params.supabaseUrl,
    billingWindow.startIso,
    billingWindow.endIso
  );

  let graphqlStatus: 'ok' | 'unconfigured' | 'error' = 'unconfigured';
  let graphqlError: string | undefined;
  let metricsReportedAt: string | null = null;
  let restBuckets: CloudflareRestBucket[] = [];
  let gqlStorageMap = new Map<string, GraphqlBucketStorage>();
  let monthlyStorageSeries: ServerR2MonthlyStoragePoint[] = [];

  let opsRes: Awaited<ReturnType<typeof fetchCloudflareR2Operations>> = {
    available: false,
    classACount: null,
    classBCount: null,
    readRequests: null,
    writeRequests: null,
    deleteRequests: null,
    otherRequests: null,
    dailySeries: [],
    responseObjectSizeBytes: null,
    responseObjectSizePerBucket: new Map(),
    unavailableReason:
      'Configure read-only CLOUDFLARE_API_TOKEN on the server to retrieve R2 GraphQL operations.',
  };

  let bandwidthRes: Awaited<ReturnType<typeof fetchCloudflareR2Bandwidth>> = {
    available: false,
    windowStart: billingWindow.startIso,
    windowEnd: billingWindow.endIso,
    uploadBytes: null,
    downloadBytes: null,
    perBucket: new Map(),
    unavailableReason:
      'Configure read-only CLOUDFLARE_API_TOKEN on the server to retrieve R2 bandwidth metrics.',
  };

  if (apiToken && accountId) {
    try {
      const [restList, gqlStorage, ops] = await Promise.all([
        fetchCloudflareR2BucketsRest(accountId, apiToken).catch(() => [] as CloudflareRestBucket[]),
        fetchCloudflareR2GraphqlStorage(accountId, apiToken, billingWindow.startIso),
        fetchCloudflareR2Operations(
          accountId,
          apiToken,
          billingWindow.startIso,
          billingWindow.endIso
        ),
      ]);
      restBuckets = restList;
      gqlStorageMap = gqlStorage.buckets;
      monthlyStorageSeries = gqlStorage.dailySeries;
      metricsReportedAt = gqlStorage.reportedAt;
      opsRes = ops;
      bandwidthRes = await fetchCloudflareR2Bandwidth(
        accountId,
        apiToken,
        billingWindow.startIso,
        billingWindow.endIso,
        ops
      );
      graphqlStatus = 'ok';
    } catch (err) {
      graphqlStatus = 'error';
      graphqlError =
        err instanceof Error
          ? err.message
          : 'Unable to retrieve Cloudflare R2 GraphQL Analytics metrics.';
    }
  } else if (apiToken && !accountId) {
    graphqlStatus = 'error';
    graphqlError = 'R2_ACCOUNT_ID is required for Cloudflare GraphQL Analytics API.';
  }

  // Gather unique bucket names to inspect via S3 without double-counting
  const bucketNames = new Set<string>();
  if (cfg.bucketName) bucketNames.add(cfg.bucketName);
  for (const rb of restBuckets) {
    if (rb.name) bucketNames.add(rb.name);
  }
  for (const gb of gqlStorageMap.keys()) {
    bucketNames.add(gb);
  }

  let s3Available = false;
  let s3ScannedBytes = 0;
  let s3ScannedCount = 0;
  let s3Truncated = false;
  let s3Error: string | undefined;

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

  // Monthly uploads strictly filtered to current UTC billing month (lastModified >= monthStartMs)
  let monthNewObjectCount = 0;
  let monthVideoCount = 0;
  let monthThumbnailCount = 0;
  let monthImageCount = 0;
  let monthOtherCount = 0;
  let monthTotalBytesUploaded = 0;
  const monthlyUploadDayMap = new Map<string, ServerR2MonthlyUploadDayPoint>();

  const s3PerBucket = new Map<string, { objectCount: number; totalBytes: number }>();

  const canQueryS3 = Boolean(cfg.endpoint && cfg.accessKeyId && cfg.secretAccessKey);
  if (canQueryS3 && bucketNames.size > 0) {
    const scanTargets = Array.from(bucketNames).slice(0, 10);
    for (const bName of scanTargets) {
      try {
        const listed = await listR2Objects({ ...cfg, bucketName: bName }, { maxObjects: 25000 });
        s3Available = true;
        if (listed.truncated) s3Truncated = true;

        let bucketBytes = 0;
        for (const obj of listed.objects) {
          const size = Number(obj.sizeBytes ?? 0);
          bucketBytes += size;
          s3ScannedBytes += size;
          s3ScannedCount += 1;

          const cls = classifyR2Key(obj.key, prefixHints);
          if (cls.kind === 'video') {
            videoCount += 1;
            videoBytes += size;
          } else if (cls.kind === 'image') {
            imageCount += 1;
            imageBytes += size;
            if (cls.isThumbnail) {
              thumbnailCount += 1;
              thumbnailBytes += size;
            } else if (cls.isProfilePicture) {
              profilePictureCount += 1;
              profilePictureBytes += size;
            } else {
              otherImageCount += 1;
              otherImageBytes += size;
            }
          } else {
            otherCount += 1;
            otherBytes += size;
          }

          if (obj.lastModified) {
            const parsedMs = Date.parse(obj.lastModified);
            if (Number.isFinite(parsedMs) && parsedMs >= billingWindow.startMs) {
              const dateKey = new Date(parsedMs).toISOString().slice(0, 10);
              monthNewObjectCount += 1;
              monthTotalBytesUploaded += size;

              const dayRow = monthlyUploadDayMap.get(dateKey) ?? {
                date: dateKey,
                totalCount: 0,
                totalBytes: 0,
                videoCount: 0,
                thumbnailCount: 0,
                imageCount: 0,
                otherCount: 0,
              };
              dayRow.totalCount += 1;
              dayRow.totalBytes += size;

              if (cls.kind === 'video') {
                monthVideoCount += 1;
                dayRow.videoCount += 1;
              } else if (cls.kind === 'image') {
                if (cls.isThumbnail) {
                  monthThumbnailCount += 1;
                  dayRow.thumbnailCount += 1;
                } else {
                  monthImageCount += 1;
                  dayRow.imageCount += 1;
                }
              } else {
                monthOtherCount += 1;
                dayRow.otherCount += 1;
              }

              monthlyUploadDayMap.set(dateKey, dayRow);
            }
          }
        }
        s3PerBucket.set(bName, { objectCount: listed.objects.length, totalBytes: bucketBytes });
      } catch (err) {
        if (bName === cfg.bucketName && !s3Available) {
          s3Error = err instanceof Error ? err.message : 'Unable to scan R2 bucket.';
        }
      }
    }
  } else if (!canQueryS3 && graphqlStatus !== 'ok') {
    s3Error =
      'Unable to retrieve storage information: configure R2 credentials (R2_ACCOUNT_ID/R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME) or CLOUDFLARE_API_TOKEN on the server.';
  }

  // Merge non-double-counted bucket metrics
  const restMetaMap = new Map(restBuckets.map((b) => [b.name, b]));
  const mergedBuckets: ServerR2BucketMetric[] = [];
  for (const bName of bucketNames) {
    const gql = gqlStorageMap.get(bName);
    const s3 = s3PerBucket.get(bName);
    const rest = restMetaMap.get(bName);
    const bw = bandwidthRes.perBucket.get(bName);

    const payloadSizeBytes = gql ? gql.payloadSize : s3 ? s3.totalBytes : null;
    const metadataSizeBytes = gql ? gql.metadataSize : null;
    const totalStorageBytes = gql
      ? gql.payloadSize + gql.metadataSize
      : s3
      ? s3.totalBytes
      : null;

    mergedBuckets.push({
      name: bName,
      location: rest?.location ?? null,
      storageClass: rest?.storage_class ?? null,
      creationDate: rest?.creation_date ?? null,
      payloadSizeBytes,
      metadataSizeBytes,
      totalStorageBytes,
      objectCount: gql ? gql.objectCount : s3 ? s3.objectCount : null,
      uploadCount: gql ? gql.uploadCount : null,
      uploadBandwidthBytes: bw?.uploadBytes ?? null,
      downloadBandwidthBytes: bw?.downloadBytes ?? null,
      reportedAt: gql?.datetime || (s3 ? new Date().toISOString() : null),
      source: gql ? 'graphql' : s3 ? 's3-scan' : 'rest',
    });
  }

  const gqlHasData = gqlStorageMap.size > 0;
  let totalPayloadBytes: number | null = null;
  let totalMetadataBytes: number | null = null;
  let totalStorageBytes: number | null = null;
  let totalObjectCount: number | null = null;
  let pendingUploadCount: number | null = null;

  if (gqlHasData) {
    totalPayloadBytes = 0;
    totalMetadataBytes = 0;
    totalObjectCount = 0;
    pendingUploadCount = 0;
    for (const g of gqlStorageMap.values()) {
      totalPayloadBytes += g.payloadSize;
      totalMetadataBytes += g.metadataSize;
      totalObjectCount += g.objectCount;
      pendingUploadCount += g.uploadCount;
    }
    totalStorageBytes = totalPayloadBytes + totalMetadataBytes;
  } else if (s3Available) {
    totalPayloadBytes = s3ScannedBytes;
    totalStorageBytes = s3ScannedBytes;
    totalObjectCount = s3ScannedCount;
  }

  // Estimate GB-month consumed so far in the current UTC billing month
  let estimatedGbMonthUsed: number | null = null;
  if (monthlyStorageSeries.length > 0) {
    const avgBytes =
      monthlyStorageSeries.reduce((acc, p) => acc + p.totalBytes, 0) / monthlyStorageSeries.length;
    estimatedGbMonthUsed = (avgBytes / ONE_GB_BYTES) * billingWindow.elapsedFraction;
  } else if (totalStorageBytes !== null) {
    estimatedGbMonthUsed = (totalStorageBytes / ONE_GB_BYTES) * billingWindow.elapsedFraction;
  }

  const r2Available = gqlHasData || s3Available;
  const metricsSource =
    gqlHasData && s3Available
      ? 'graphql+s3'
      : gqlHasData
      ? 'graphql'
      : s3Available
      ? 's3-only'
      : 'unavailable';

  const monthlyUploadDailySeries = Array.from(monthlyUploadDayMap.values()).sort((a, b) =>
    a.date.localeCompare(b.date)
  );

  return {
    collectedAt: new Date().toISOString(),
    r2: {
      available: r2Available,
      accountIdConfigured: Boolean(accountId),
      activeBucketName: cfg.bucketName,
      publicUrl: cfg.publicUrl,
      hasHardLimit: false,
      billingPeriodStart: billingWindow.startIso,
      billingPeriodEnd: billingWindow.endIso,
      elapsedMonthFraction: billingWindow.elapsedFraction,
      totalStorageBytes,
      payloadSizeBytes: totalPayloadBytes,
      metadataSizeBytes: totalMetadataBytes,
      objectCount: totalObjectCount,
      pendingUploadCount,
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
      uploadBandwidthBytes: bandwidthRes.uploadBytes,
      downloadBandwidthBytes: bandwidthRes.downloadBytes,
      bandwidthAvailable: bandwidthRes.available,
      bandwidthUnavailableReason: bandwidthRes.unavailableReason,
      bandwidthWindowStart: bandwidthRes.windowStart,
      bandwidthWindowEnd: bandwidthRes.windowEnd,
      metricsSource,
      metricsReportedAt,
      inventoryScannedAt: s3Available ? new Date().toISOString() : null,
      inventoryTruncated: s3Truncated,
      freeTierAllowanceBytes,
      estimatedGbMonthUsed,
      freeAllowanceGbMonth,
      gbMonthIsEstimated: true,
      allowanceSource,
      graphqlStatus,
      graphqlError,
      buckets: mergedBuckets,
      monthlyStorageSeries,
      monthlyUploads: {
        available: s3Available,
        billingPeriodStart: billingWindow.startIso,
        billingPeriodEnd: billingWindow.endIso,
        newObjectCount: s3Available ? monthNewObjectCount : null,
        videoCount: s3Available ? monthVideoCount : null,
        thumbnailCount: s3Available ? monthThumbnailCount : null,
        imageCount: s3Available ? monthImageCount : null,
        otherCount: s3Available ? monthOtherCount : null,
        totalBytesUploaded: s3Available ? monthTotalBytesUploaded : null,
        truncated: s3Truncated,
        dailySeries: monthlyUploadDailySeries,
        unavailableReason: s3Available
          ? undefined
          : 'Monthly upload breakdown requires S3 bucket inventory credentials.',
      },
      operations: {
        available: opsRes.available,
        billingPeriodStart: billingWindow.startIso,
        billingPeriodEnd: billingWindow.endIso,
        classACount: opsRes.classACount,
        classAFreeAllowance,
        classBCount: opsRes.classBCount,
        classBFreeAllowance,
        readRequests: opsRes.readRequests,
        writeRequests: opsRes.writeRequests,
        deleteRequests: opsRes.deleteRequests,
        otherRequests: opsRes.otherRequests,
        dailySeries: opsRes.dailySeries,
        unavailableReason: opsRes.unavailableReason,
      },
      egress: {
        available: bandwidthRes.available,
        billingPeriodStart: billingWindow.startIso,
        billingPeriodEnd: billingWindow.endIso,
        uploadIngressBytes: bandwidthRes.uploadBytes,
        downloadEgressBytes: bandwidthRes.downloadBytes,
        freeAllowanceLabel: 'Unlimited ($0 free egress on R2)',
        egressCostUsd: 0,
        billingModelNote:
          'Cloudflare R2 charges $0.00/GB for data egress on all plans, separate from Supabase egress.',
        unavailableReason: bandwidthRes.unavailableReason,
      },
      unavailableReason: r2Available
        ? undefined
        : graphqlError || s3Error || 'Unable to retrieve storage information.',
    },
    supabaseInfra,
  };
}
