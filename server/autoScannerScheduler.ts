import crypto from 'node:crypto';
import type {
  AutoScannerBatchSize,
  AutoScannerConfig,
  AutoScannerIntervalMinutes,
  AutoScannerProgressState,
  AutoScannerRunLog,
  AutoScannerStatusResponse,
} from '../src/types/blade';
import {
  analyzeVideoModeration,
  DEFAULT_MODERATION_SETTINGS,
  normalizeModerationSettings,
  persistVerdictFromServerQueue,
  type ModerationPolicySettings,
  type ModerationScanInput,
  type ModerationScanVerdict,
} from './moderationQueue';

export interface AutoScannerSchemaHints {
  videosTable?: string;
  videoIdCol?: string;
  videoUrlCol?: string;
  thumbnailCol?: string;
  captionCol?: string;
}

export interface DelegatedAdminSessionInput {
  supabaseUrl: string;
  supabaseApiKey: string;
  accessToken: string;
  refreshToken?: string;
  adminUserId: string;
}

interface DelegatedAdminSession extends DelegatedAdminSessionInput {
  expiresAtMs: number;
}

interface WorkerSupabaseAuth {
  supabaseUrl: string;
  supabaseApiKey: string;
  adminToken: string;
  adminUserId: string;
  mode: 'service-role' | 'delegated-admin-session';
}

export const DEFAULT_AUTO_SCANNER_CONFIG: AutoScannerConfig = {
  enabled: false,
  intervalMinutes: 5,
  batchSize: 25,
  lastScanAt: null,
  nextScanAt: null,
  lastCycleScannedCount: 0,
  lastCycleFoundCount: 0,
  lastCycleAdultCount: 0,
  lastCycleBlockedCount: 0,
  lastCycleSafeCount: 0,
  lastCycleFailedCount: 0,
  totalAutoScanned: 0,
  lastError: null,
};

function sanitizeIntervalMinutes(val: unknown): AutoScannerIntervalMinutes {
  const n = Number(val);
  if (n === 2 || n === 5 || n === 10) return n;
  return 5;
}

function sanitizeBatchSize(val: unknown): AutoScannerBatchSize {
  const n = Number(val);
  if (n === 20 || n === 25) return n;
  return 25;
}

function sanitizeSchemaHints(raw?: Partial<AutoScannerSchemaHints> | null): AutoScannerSchemaHints | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cleanIdent = (v: unknown) => {
    if (typeof v !== 'string') return undefined;
    const trimmed = v.trim();
    return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(trimmed) ? trimmed : undefined;
  };
  const hints: AutoScannerSchemaHints = {
    videosTable: cleanIdent(raw.videosTable),
    videoIdCol: cleanIdent(raw.videoIdCol),
    videoUrlCol: cleanIdent(raw.videoUrlCol),
    thumbnailCol: cleanIdent(raw.thumbnailCol),
    captionCol: cleanIdent(raw.captionCol),
  };
  return Object.values(hints).some(Boolean) ? hints : undefined;
}

function decodeJwtExpiryMs(token: string): number {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return Date.now() + 45 * 60 * 1000;
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(payloadJson) as { exp?: unknown };
    if (typeof parsed.exp === 'number' && Number.isFinite(parsed.exp)) {
      return parsed.exp * 1000;
    }
  } catch {
    // Fallback lifetime
  }
  return Date.now() + 45 * 60 * 1000;
}

function pickFirstString(row: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = row[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function normalizeClaimedRow(
  row: Record<string, unknown>,
  hints?: AutoScannerSchemaHints
): {
  videoId: string;
  videoUrl: string;
  thumbnailUrl: string;
  caption: string;
  description: string;
  category: string;
  hashtags: string[];
  attempts: number;
} {
  const idKeys = [hints?.videoIdCol, 'id', 'video_id', 'uuid'].filter(Boolean) as string[];
  const urlKeys = [
    hints?.videoUrlCol,
    'video_url',
    'url',
    'media_url',
    'stream_url',
    'playback_url',
    'video_path',
    'file_url',
  ].filter(Boolean) as string[];
  const thumbKeys = [
    hints?.thumbnailCol,
    'thumbnail_url',
    'thumb_url',
    'poster_url',
    'cover_url',
    'thumbnail',
  ].filter(Boolean) as string[];
  const captionKeys = [hints?.captionCol, 'caption', 'title', 'name', 'description'].filter(
    Boolean
  ) as string[];

  const rawTags = row.hashtags ?? row.tags;
  const hashtags = Array.isArray(rawTags)
    ? rawTags.filter((x): x is string => typeof x === 'string').slice(0, 25)
    : [];

  return {
    videoId: pickFirstString(row, idKeys),
    videoUrl: pickFirstString(row, urlKeys),
    thumbnailUrl: pickFirstString(row, thumbKeys),
    caption: pickFirstString(row, captionKeys).slice(0, 500),
    description: pickFirstString(row, ['description', 'details', 'bio']).slice(0, 1000),
    category: pickFirstString(row, ['category', 'category_name']).slice(0, 120),
    hashtags,
    attempts: Number(row.scan_attempts ?? 0) || 0,
  };
}

export class AutoScannerScheduler {
  readonly workerId = `blade-auto-worker-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  private config: AutoScannerConfig = { ...DEFAULT_AUTO_SCANNER_CONFIG };
  private schemaHints: AutoScannerSchemaHints | undefined = undefined;
  private delegatedSession: DelegatedAdminSession | null = null;
  private tickerTimer: ReturnType<typeof setInterval> | null = null;
  private activeCyclePromise: Promise<AutoScannerRunLog | null> | null = null;
  private isInitialized = false;
  private hydratedFromDb = false;
  private readonly activeClaimedVideoIds = new Set<string>();
  private readonly sseSubscribers = new Set<(event: string, payload: unknown) => void>();
  private lastFeedDigest: string | null = null;
  private idleAfterEmptyDigest: string | null = null;
  private recentRunsCache: AutoScannerRunLog[] = [];
  private progress: AutoScannerProgressState = {
    running: false,
    currentRunId: null,
    triggerMode: null,
    startedAt: null,
    totalInBatch: 0,
    processedInBatch: 0,
    safeInBatch: 0,
    adultInBatch: 0,
    blockedInBatch: 0,
    failedInBatch: 0,
    currentVideoId: null,
    currentVideoCaption: null,
    activeVideoIds: [],
  };

  private analyzeFn: (input: ModerationScanInput) => Promise<ModerationScanVerdict> =
    analyzeVideoModeration;

  setAnalyzerForTest(fn?: (input: ModerationScanInput) => Promise<ModerationScanVerdict>): void {
    this.analyzeFn = fn ?? analyzeVideoModeration;
  }

  subscribeEvents(cb: (event: string, payload: unknown) => void): () => void {
    this.sseSubscribers.add(cb);
    return () => {
      this.sseSubscribers.delete(cb);
    };
  }

  private emitEvent(event: string, payload: unknown): void {
    for (const cb of this.sseSubscribers) {
      try {
        cb(event, payload);
      } catch {
        // Ignore disconnected listener errors
      }
    }
  }

  private emitCurrentStatus(): void {
    if (this.sseSubscribers.size === 0) return;
    const envAuth = this.getEnvServiceRoleAuth();
    const credentialSource = envAuth
      ? 'service-role'
      : this.delegatedSession
        ? 'delegated-admin-session'
        : 'none';
    this.emitEvent('scanner:status', {
      config: { ...this.config },
      progress: {
        ...this.progress,
        activeVideoIds: Array.from(this.activeClaimedVideoIds),
      },
      hasBackgroundCredentials: credentialSource !== 'none',
      credentialSource,
      workerId: this.workerId,
      recentRuns: this.recentRunsCache,
    });
  }

  init(): void {
    if (this.isInitialized) return;
    if (process.argv.some((arg) => arg === 'build')) return;
    this.isInitialized = true;

    this.tickerTimer = setInterval(() => {
      void this.tick();
    }, 5_000);
    this.tickerTimer.unref?.();

    const envAuth = this.getEnvServiceRoleAuth();
    if (envAuth) {
      void this.hydrateFromDatabase(envAuth).catch(() => undefined);
    }
  }

  destroy(): void {
    if (this.tickerTimer) {
      clearInterval(this.tickerTimer);
      this.tickerTimer = null;
    }
    this.sseSubscribers.clear();
    this.isInitialized = false;
  }

  captureAdminSession(session: DelegatedAdminSessionInput): void {
    if (!session.supabaseUrl || !session.supabaseApiKey || !session.accessToken) return;
    const prevRefresh =
      this.delegatedSession?.supabaseUrl === session.supabaseUrl &&
      this.delegatedSession?.adminUserId === session.adminUserId
        ? this.delegatedSession.refreshToken
        : undefined;

    this.delegatedSession = {
      supabaseUrl: session.supabaseUrl.replace(/\/+$/, ''),
      supabaseApiKey: session.supabaseApiKey,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken?.trim() || prevRefresh,
      expiresAtMs: decodeJwtExpiryMs(session.accessToken),
      adminUserId: session.adminUserId,
    };
  }

  private getEnvServiceRoleAuth(): WorkerSupabaseAuth | null {
    const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '')
      .trim()
      .replace(/\/+$/, '');
    const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if (!supabaseUrl || !serviceRoleKey) return null;

    return {
      supabaseUrl,
      supabaseApiKey: serviceRoleKey,
      adminToken: serviceRoleKey,
      adminUserId: this.delegatedSession?.adminUserId || 'service-role-worker',
      mode: 'service-role',
    };
  }

  private async resolveWorkerAuth(): Promise<WorkerSupabaseAuth | null> {
    const envAuth = this.getEnvServiceRoleAuth();
    if (envAuth) return envAuth;

    const session = this.delegatedSession;
    if (!session) return null;

    if (session.refreshToken && Date.now() >= session.expiresAtMs - 90_000) {
      try {
        const res = await fetch(`${session.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
          method: 'POST',
          headers: {
            apikey: session.supabaseApiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ refresh_token: session.refreshToken }),
        });
        if (res.ok) {
          const refreshed = (await res.json()) as {
            access_token?: string;
            refresh_token?: string;
          };
          if (refreshed.access_token) {
            session.accessToken = refreshed.access_token;
            session.expiresAtMs = decodeJwtExpiryMs(refreshed.access_token);
            if (refreshed.refresh_token) {
              session.refreshToken = refreshed.refresh_token;
            }
          }
        }
      } catch {
        // Keep active token
      }
    }

    if (Date.now() >= session.expiresAtMs + 5_000) {
      return null;
    }

    return {
      supabaseUrl: session.supabaseUrl,
      supabaseApiKey: session.supabaseApiKey,
      adminToken: session.accessToken,
      adminUserId: session.adminUserId,
      mode: 'delegated-admin-session',
    };
  }

  private headersFor(auth: WorkerSupabaseAuth): Record<string, string> {
    return {
      apikey: auth.supabaseApiKey,
      Authorization: `Bearer ${auth.adminToken}`,
      'Content-Type': 'application/json',
    };
  }

  private async readSetting<T>(auth: WorkerSupabaseAuth, key: string): Promise<T | null> {
    const res = await fetch(
      `${auth.supabaseUrl}/rest/v1/blade_settings?select=value&key=eq.${encodeURIComponent(key)}&limit=1`,
      { method: 'GET', headers: this.headersFor(auth) }
    );
    if (!res.ok) return null;
    const rows = (await res.json().catch(() => [])) as Array<{ value?: T }>;
    return rows[0]?.value ?? null;
  }

  private async writeSetting(
    auth: WorkerSupabaseAuth,
    key: string,
    value: unknown
  ): Promise<void> {
    await fetch(`${auth.supabaseUrl}/rest/v1/blade_settings?on_conflict=key`, {
      method: 'POST',
      headers: {
        ...this.headersFor(auth),
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify({
        key,
        value,
        updated_at: new Date().toISOString(),
      }),
    }).catch(() => undefined);
  }

  async hydrateFromDatabase(overrideAuth?: WorkerSupabaseAuth | null): Promise<void> {
    const auth = overrideAuth ?? (await this.resolveWorkerAuth());
    if (!auth) return;

    const stored = await this.readSetting<
      Partial<AutoScannerConfig> & { schemaHints?: AutoScannerSchemaHints }
    >(auth, 'auto_scanner_config');
    if (stored && typeof stored === 'object') {
      const enabled = typeof stored.enabled === 'boolean' ? stored.enabled : this.config.enabled;
      const intervalMinutes = sanitizeIntervalMinutes(
        stored.intervalMinutes ?? this.config.intervalMinutes
      );
      const batchSize = sanitizeBatchSize(stored.batchSize ?? this.config.batchSize);
      const nextScanAt =
        enabled && stored.nextScanAt
          ? stored.nextScanAt
          : enabled
            ? new Date(Date.now() + intervalMinutes * 60_000).toISOString()
            : null;

      this.config = {
        ...this.config,
        enabled,
        intervalMinutes,
        batchSize,
        lastScanAt: typeof stored.lastScanAt === 'string' ? stored.lastScanAt : this.config.lastScanAt,
        nextScanAt,
        lastCycleScannedCount:
          typeof stored.lastCycleScannedCount === 'number'
            ? stored.lastCycleScannedCount
            : this.config.lastCycleScannedCount,
        lastCycleFoundCount:
          typeof stored.lastCycleFoundCount === 'number'
            ? stored.lastCycleFoundCount
            : this.config.lastCycleFoundCount,
        lastCycleAdultCount:
          typeof stored.lastCycleAdultCount === 'number'
            ? stored.lastCycleAdultCount
            : this.config.lastCycleAdultCount,
        lastCycleBlockedCount:
          typeof stored.lastCycleBlockedCount === 'number'
            ? stored.lastCycleBlockedCount
            : this.config.lastCycleBlockedCount,
        lastCycleSafeCount:
          typeof stored.lastCycleSafeCount === 'number'
            ? stored.lastCycleSafeCount
            : this.config.lastCycleSafeCount,
        lastCycleFailedCount:
          typeof stored.lastCycleFailedCount === 'number'
            ? stored.lastCycleFailedCount
            : this.config.lastCycleFailedCount,
        totalAutoScanned:
          typeof stored.totalAutoScanned === 'number'
            ? stored.totalAutoScanned
            : this.config.totalAutoScanned,
        lastError: typeof stored.lastError === 'string' ? stored.lastError : this.config.lastError,
      };
      this.schemaHints = sanitizeSchemaHints(stored.schemaHints) ?? this.schemaHints;
    }

    const runs = await this.fetchRecentRuns(auth, 30);
    if (runs.length > 0) {
      this.recentRunsCache = runs;
    }
    this.hydratedFromDb = true;
  }

  async fetchRecentRuns(
    overrideAuth?: WorkerSupabaseAuth | null,
    limit = 30
  ): Promise<AutoScannerRunLog[]> {
    const auth = overrideAuth ?? (await this.resolveWorkerAuth());
    if (!auth) return this.recentRunsCache;

    try {
      const rpcRes = await fetch(`${auth.supabaseUrl}/rest/v1/rpc/admin_get_auto_scanner_runs`, {
        method: 'POST',
        headers: this.headersFor(auth),
        body: JSON.stringify({ p_limit: limit }),
      });

      if (rpcRes.ok) {
        const rows = (await rpcRes.json().catch(() => [])) as Array<Record<string, unknown>>;
        if (Array.isArray(rows)) {
          const mapped: AutoScannerRunLog[] = rows.map((r) => ({
            id: String(r.id ?? ''),
            triggerMode: String(r.trigger_type ?? 'scheduled'),
            status: String(r.status ?? 'completed'),
            intervalMinutes: Number(r.interval_minutes ?? 5),
            batchSize: Number(r.batch_size ?? 25),
            foundUnscanned: Number(r.claimed_count ?? 0),
            scannedCount: Number(r.scanned_count ?? 0),
            safeCount: Number(r.safe_count ?? 0),
            adultDetectedCount: Number(r.adult_detected_count ?? 0),
            blockedCount: Number(r.auto_blocked_count ?? 0),
            failedCount: Number(r.failed_count ?? 0),
            workerId: this.workerId,
            errorMessage:
              typeof r.error_message === 'string' && r.error_message ? r.error_message : null,
            startedAt: String(r.started_at ?? new Date().toISOString()),
            finishedAt:
              typeof r.completed_at === 'string' && r.completed_at ? r.completed_at : null,
          }));
          this.recentRunsCache = mapped;
          return mapped;
        }
      }
    } catch {
      // Fallback to blade_settings log array
    }

    const fallback = await this.readSetting<AutoScannerRunLog[]>(auth, 'auto_scanner_runs_fallback');
    if (Array.isArray(fallback)) {
      this.recentRunsCache = fallback.slice(0, limit);
      return this.recentRunsCache;
    }

    return this.recentRunsCache;
  }

  async getStatusSnapshot(): Promise<AutoScannerStatusResponse> {
    const auth = await this.resolveWorkerAuth();
    if (auth && !this.hydratedFromDb) {
      await this.hydrateFromDatabase(auth).catch(() => undefined);
    }

    const runs = auth ? await this.fetchRecentRuns(auth, 30) : this.recentRunsCache;

    return {
      config: { ...this.config },
      progress: {
        ...this.progress,
        activeVideoIds: Array.from(this.activeClaimedVideoIds),
      },
      hasBackgroundCredentials: Boolean(auth),
      credentialSource: auth?.mode ?? 'none',
      workerId: this.workerId,
      recentRuns: runs,
    };
  }

  async updateConfig(patch: {
    enabled?: unknown;
    intervalMinutes?: unknown;
    batchSize?: unknown;
    schemaHints?: Partial<AutoScannerSchemaHints> | null;
  }): Promise<AutoScannerStatusResponse> {
    const prevEnabled = this.config.enabled;
    const prevInterval = this.config.intervalMinutes;

    const nextEnabled =
      typeof patch.enabled === 'boolean' ? patch.enabled : this.config.enabled;
    const nextInterval =
      patch.intervalMinutes !== undefined
        ? sanitizeIntervalMinutes(patch.intervalMinutes)
        : this.config.intervalMinutes;
    const nextBatch =
      patch.batchSize !== undefined
        ? sanitizeBatchSize(patch.batchSize)
        : this.config.batchSize;
    if (patch.schemaHints !== undefined) {
      this.schemaHints = sanitizeSchemaHints(patch.schemaHints) ?? this.schemaHints;
    }

    let nextScanAt = this.config.nextScanAt;
    if (!nextEnabled) {
      nextScanAt = null;
    } else if (!prevEnabled || !nextScanAt || prevInterval !== nextInterval) {
      nextScanAt = new Date(Date.now() + nextInterval * 60_000).toISOString();
    }

    this.config = {
      ...this.config,
      enabled: nextEnabled,
      intervalMinutes: nextInterval,
      batchSize: nextBatch,
      nextScanAt,
    };

    if (nextEnabled && !prevEnabled) {
      this.idleAfterEmptyDigest = null;
    }

    const auth = await this.resolveWorkerAuth();
    if (auth) {
      await this.writeSetting(auth, 'auto_scanner_config', {
        ...this.config,
        schemaHints: this.schemaHints,
      });
    }

    const snapshot = await this.getStatusSnapshot();
    this.emitCurrentStatus();
    return snapshot;
  }

  async start(patch?: {
    intervalMinutes?: unknown;
    batchSize?: unknown;
    runImmediately?: boolean;
    schemaHints?: Partial<AutoScannerSchemaHints> | null;
  }): Promise<AutoScannerStatusResponse> {
    this.idleAfterEmptyDigest = null;
    await this.updateConfig({
      enabled: true,
      intervalMinutes: patch?.intervalMinutes,
      batchSize: patch?.batchSize,
      schemaHints: patch?.schemaHints,
    });

    if (patch?.runImmediately !== false && !this.activeCyclePromise) {
      void this.runCycle('scheduled').catch(() => undefined);
    }

    return this.getStatusSnapshot();
  }

  async stop(): Promise<AutoScannerStatusResponse> {
    await this.updateConfig({ enabled: false });
    return this.getStatusSnapshot();
  }

  async triggerNow(): Promise<{ started: boolean; snapshot: AutoScannerStatusResponse }> {
    this.idleAfterEmptyDigest = null;
    if (this.activeCyclePromise) {
      return { started: false, snapshot: await this.getStatusSnapshot() };
    }
    void this.runCycle('manual_trigger').catch(() => undefined);
    return { started: true, snapshot: await this.getStatusSnapshot() };
  }

  notifyUpload(): void {
    this.idleAfterEmptyDigest = null;
    this.lastFeedDigest = null;
    this.emitEvent('videos:updated', { at: new Date().toISOString(), reason: 'upload' });
    if (this.config.enabled && !this.activeCyclePromise) {
      void this.runCycle('scheduled').catch(() => undefined);
    }
  }

  private async inspectLatestFeed(
    auth: WorkerSupabaseAuth
  ): Promise<{ digest: string; hasUnscannedInLatest: boolean } | null> {
    try {
      const videosTable = this.schemaHints?.videosTable || 'videos';
      const idCol = this.schemaHints?.videoIdCol || 'id';
      let res = await fetch(
        `${auth.supabaseUrl}/rest/v1/${videosTable}?select=*&order=created_at.desc&limit=15`,
        { method: 'GET', headers: this.headersFor(auth) }
      );
      if (!res.ok) {
        res = await fetch(`${auth.supabaseUrl}/rest/v1/${videosTable}?select=*&limit=15`, {
          method: 'GET',
          headers: this.headersFor(auth),
        });
      }
      if (!res.ok) return null;
      const rows = (await res.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (!Array.isArray(rows)) return null;

      let hasUnscannedInLatest = false;
      const parts: string[] = [];
      for (const row of rows) {
        const vid = String(row[idCol] ?? row.id ?? row.video_id ?? '');
        const scanStatus = String(row.scan_status ?? '');
        const scannedAt = String(row.adult_scanned_at ?? '');
        const status = String(row.status ?? '');
        const attempts = Number(row.scan_attempts ?? 0) || 0;
        const isDeleted = row.is_deleted === true;
        const isBlocked =
          row.is_blocked === true ||
          row.auto_blocked === true ||
          status.toLowerCase() === 'blocked';
        parts.push(`${vid}:${status}:${scanStatus}:${scannedAt}:${attempts}`);

        if (
          vid &&
          !isDeleted &&
          !isBlocked &&
          !scannedAt &&
          attempts < 3 &&
          (!scanStatus || scanStatus === 'NOT_SCANNED' || scanStatus === 'SCAN_FAILED')
        ) {
          hasUnscannedInLatest = true;
        }
      }
      return { digest: parts.join(';'), hasUnscannedInLatest };
    } catch {
      return null;
    }
  }

  private async tick(): Promise<void> {
    if (!this.config.enabled && this.sseSubscribers.size === 0) return;
    const auth = await this.resolveWorkerAuth();
    if (!auth) return;

    if (!this.hydratedFromDb) {
      await this.hydrateFromDatabase(auth).catch(() => undefined);
    }

    const feedCheck = await this.inspectLatestFeed(auth);
    if (feedCheck) {
      if (this.lastFeedDigest !== null && feedCheck.digest !== this.lastFeedDigest) {
        this.lastFeedDigest = feedCheck.digest;
        this.idleAfterEmptyDigest = null;
        this.emitEvent('videos:updated', { at: new Date().toISOString(), reason: 'feed_changed' });
      } else if (this.lastFeedDigest === null) {
        this.lastFeedDigest = feedCheck.digest;
      }
    }

    if (!this.config.enabled || this.activeCyclePromise) return;

    const dueMs = this.config.nextScanAt ? Date.parse(this.config.nextScanAt) : 0;
    const shouldScanImmediately =
      Boolean(feedCheck?.hasUnscannedInLatest) ||
      this.idleAfterEmptyDigest === null ||
      this.idleAfterEmptyDigest !== this.lastFeedDigest;

    if (shouldScanImmediately || !dueMs || Date.now() >= dueMs) {
      await this.runCycle('scheduled');
    }
  }

  async runCycle(
    triggerMode: 'scheduled' | 'manual_trigger' | 'startup' = 'scheduled'
  ): Promise<AutoScannerRunLog | null> {
    if (this.activeCyclePromise) {
      return this.activeCyclePromise;
    }

    this.activeCyclePromise = this.executeCycleInternal(triggerMode).finally(() => {
      this.activeCyclePromise = null;
    });

    return this.activeCyclePromise;
  }

  private async insertRunStart(
    auth: WorkerSupabaseAuth,
    run: AutoScannerRunLog
  ): Promise<string> {
    try {
      const res = await fetch(`${auth.supabaseUrl}/rest/v1/auto_scanner_runs`, {
        method: 'POST',
        headers: {
          ...this.headersFor(auth),
          Prefer: 'return=representation',
        },
        body: JSON.stringify({
          trigger_type: run.triggerMode,
          status: run.status,
          batch_size: run.batchSize,
          interval_minutes: run.intervalMinutes,
          claimed_count: 0,
          scanned_count: 0,
          safe_count: 0,
          adult_detected_count: 0,
          auto_blocked_count: 0,
          failed_count: 0,
          started_at: run.startedAt,
        }),
      });
      if (res.ok) {
        const rows = (await res.json().catch(() => [])) as Array<{ id?: string }>;
        if (rows[0]?.id) return String(rows[0].id);
      }
    } catch {
      // Fallback to in-memory / blade_settings log
    }
    return run.id;
  }

  private async finalizeRunLog(
    auth: WorkerSupabaseAuth,
    run: AutoScannerRunLog,
    persistedInTable: boolean
  ): Promise<void> {
    if (persistedInTable) {
      await fetch(
        `${auth.supabaseUrl}/rest/v1/auto_scanner_runs?id=eq.${encodeURIComponent(run.id)}`,
        {
          method: 'PATCH',
          headers: {
            ...this.headersFor(auth),
            Prefer: 'return=minimal',
          },
          body: JSON.stringify({
            status: run.status,
            claimed_count: run.foundUnscanned,
            scanned_count: run.scannedCount,
            safe_count: run.safeCount,
            adult_detected_count: run.adultDetectedCount,
            auto_blocked_count: run.blockedCount,
            failed_count: run.failedCount,
            error_message: run.errorMessage,
            completed_at: run.finishedAt,
          }),
        }
      ).catch(() => undefined);
    }

    this.recentRunsCache = [
      run,
      ...this.recentRunsCache.filter((r) => r.id !== run.id),
    ].slice(0, 40);

    if (!persistedInTable) {
      await this.writeSetting(auth, 'auto_scanner_runs_fallback', this.recentRunsCache);
    }
  }

  private async claimUnscannedBatch(
    auth: WorkerSupabaseAuth,
    batchSize: AutoScannerBatchSize
  ): Promise<Array<ReturnType<typeof normalizeClaimedRow>>> {
    const rpcRes = await fetch(
      `${auth.supabaseUrl}/rest/v1/rpc/worker_claim_unscanned_videos`,
      {
        method: 'POST',
        headers: this.headersFor(auth),
        body: JSON.stringify({
          p_batch_size: batchSize,
          p_worker_id: this.workerId,
          p_lock_timeout_seconds: 300,
        }),
      }
    );

    if (rpcRes.ok) {
      const rows = (await rpcRes.json().catch(() => [])) as Array<Record<string, unknown>>;
      if (Array.isArray(rows)) {
        return rows
          .map((row) => normalizeClaimedRow(row, this.schemaHints))
          .filter((item) => Boolean(item.videoId))
          .slice(0, batchSize);
      }
      return [];
    }

    const videosTable = this.schemaHints?.videosTable || 'videos';
    let listRes = await fetch(
      `${auth.supabaseUrl}/rest/v1/${videosTable}?select=*&order=created_at.desc&limit=500`,
      { method: 'GET', headers: this.headersFor(auth) }
    );
    if (!listRes.ok) {
      listRes = await fetch(`${auth.supabaseUrl}/rest/v1/${videosTable}?select=*&limit=500`, {
        method: 'GET',
        headers: this.headersFor(auth),
      });
    }
    if (!listRes.ok) {
      throw new Error(`Failed to fetch unscanned videos queue (${listRes.status}).`);
    }

    const rows = (await listRes.json().catch(() => [])) as Array<Record<string, unknown>>;
    const fallbackFlags =
      (await this.readSetting<Record<string, Record<string, unknown>>>(
        auth,
        'adult_moderation_flags'
      )) ?? {};

    const candidates: Array<ReturnType<typeof normalizeClaimedRow>> = [];
    for (const row of rows) {
      const normalized = normalizeClaimedRow(row, this.schemaHints);
      if (!normalized.videoId) continue;
      if (this.activeClaimedVideoIds.has(normalized.videoId)) continue;

      const isDeleted = row.is_deleted === true;
      const isBlocked =
        row.is_blocked === true ||
        row.auto_blocked === true ||
        String(row.status ?? '').toLowerCase() === 'blocked';
      const fallback = fallbackFlags[normalized.videoId];
      const alreadyScanned = Boolean(row.adult_scanned_at) || Boolean(fallback?.scannedAt);
      const rawScanStatus =
        typeof row.scan_status === 'string'
          ? row.scan_status
          : typeof fallback?.scanStatus === 'string'
            ? fallback.scanStatus
            : alreadyScanned
              ? 'SAFE'
              : 'NOT_SCANNED';
      const attempts = Number(row.scan_attempts ?? fallback?.attempts ?? 0) || 0;

      if (isDeleted || isBlocked || alreadyScanned) continue;
      if (rawScanStatus !== 'NOT_SCANNED' && rawScanStatus !== 'SCAN_FAILED') continue;
      if (attempts >= 3) continue;

      candidates.push(normalized);
      if (candidates.length >= batchSize) break;
    }

    return candidates;
  }

  private async markVideoFailed(
    auth: WorkerSupabaseAuth,
    videoId: string,
    errorMsg: string
  ): Promise<void> {
    const rpcRes = await fetch(
      `${auth.supabaseUrl}/rest/v1/rpc/worker_mark_video_scan_failed`,
      {
        method: 'POST',
        headers: this.headersFor(auth),
        body: JSON.stringify({
          p_video_id: videoId,
          p_error: errorMsg.slice(0, 500),
          p_worker_id: this.workerId,
          p_mode: 'automatic',
        }),
      }
    ).catch(() => null);

    if (rpcRes?.ok) return;

    const flags =
      (await this.readSetting<Record<string, Record<string, unknown>>>(
        auth,
        'adult_moderation_flags'
      )) ?? {};
    const prevAttempts = Number(flags[videoId]?.attempts ?? 0) || 0;
    flags[videoId] = {
      ...(flags[videoId] ?? {}),
      scanStatus: 'SCAN_FAILED',
      scanError: errorMsg.slice(0, 500),
      scannedByMode: 'automatic',
      attempts: prevAttempts + 1,
      failedAt: new Date().toISOString(),
    };
    await this.writeSetting(auth, 'adult_moderation_flags', flags);
  }

  private async executeCycleInternal(
    triggerMode: 'scheduled' | 'manual_trigger' | 'startup'
  ): Promise<AutoScannerRunLog | null> {
    const auth = await this.resolveWorkerAuth();
    const startedAt = new Date().toISOString();
    const batchSize = this.config.batchSize;
    const intervalMinutes = this.config.intervalMinutes;

    if (!auth) {
      const msg =
        'Automatic scanner waiting for active Supabase admin session or server SUPABASE_SERVICE_ROLE_KEY.';
      this.config = {
        ...this.config,
        lastError: msg,
        nextScanAt: this.config.enabled
          ? new Date(Date.now() + intervalMinutes * 60_000).toISOString()
          : null,
      };
      return null;
    }

    const tempRunId = `run_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const runLog: AutoScannerRunLog = {
      id: tempRunId,
      triggerMode,
      status: 'running',
      intervalMinutes,
      batchSize,
      foundUnscanned: 0,
      scannedCount: 0,
      safeCount: 0,
      adultDetectedCount: 0,
      blockedCount: 0,
      failedCount: 0,
      workerId: this.workerId,
      errorMessage: null,
      startedAt,
      finishedAt: null,
    };

    const persistedRunId = await this.insertRunStart(auth, runLog);
    const persistedInTable = persistedRunId !== tempRunId;
    runLog.id = persistedRunId;

    this.progress = {
      running: true,
      currentRunId: runLog.id,
      triggerMode,
      startedAt,
      totalInBatch: 0,
      processedInBatch: 0,
      safeInBatch: 0,
      adultInBatch: 0,
      blockedInBatch: 0,
      failedInBatch: 0,
      currentVideoId: null,
      currentVideoCaption: null,
      activeVideoIds: [],
    };

    try {
      const rawPolicy = await this.readSetting<Partial<ModerationPolicySettings>>(
        auth,
        'adult_moderation_settings'
      );
      const policy: ModerationPolicySettings = {
        ...normalizeModerationSettings(rawPolicy ?? DEFAULT_MODERATION_SETTINGS),
        useGeminiFallback: false,
      };

      const batch = await this.claimUnscannedBatch(auth, batchSize);
      runLog.foundUnscanned = batch.length;
      this.progress.totalInBatch = batch.length;

      for (const item of batch) {
        this.activeClaimedVideoIds.add(item.videoId);
      }
      if (batch.length > 0) {
        this.idleAfterEmptyDigest = null;
        this.emitCurrentStatus();
        this.emitEvent('videos:updated', { at: new Date().toISOString(), reason: 'batch_claimed' });
      }

      const queue = [...batch];
      const concurrency = 2;

      const worker = async () => {
        while (queue.length > 0) {
          const item = queue.shift();
          if (!item) break;

          this.progress.currentVideoId = item.videoId;
          this.progress.currentVideoCaption = item.caption || item.videoId;
          this.emitCurrentStatus();

          try {
            if (!item.videoUrl && !item.thumbnailUrl) {
              throw new Error('Video record has no accessible video URL or thumbnail URL.');
            }

            const scanInput: ModerationScanInput = {
              videoId: item.videoId,
              videoUrl: item.videoUrl,
              thumbnailUrl: item.thumbnailUrl,
              caption: item.caption,
              description: item.description,
              category: item.category,
              hashtags: item.hashtags,
              forceRescan: false,
              forceTypeScriptOnnx: true,
              scannedByMode: 'automatic',
              settings: policy,
              supabaseAuth: {
                supabaseUrl: auth.supabaseUrl,
                supabaseApiKey: auth.supabaseApiKey,
                adminToken: auth.adminToken,
                adminUserId: auth.adminUserId,
              },
            };

            const verdict = await this.analyzeFn(scanInput);
            await persistVerdictFromServerQueue(scanInput, verdict);

            runLog.scannedCount += 1;
            if (verdict.autoBlocked) {
              runLog.blockedCount += 1;
              runLog.adultDetectedCount += 1;
              this.progress.blockedInBatch += 1;
              this.progress.adultInBatch += 1;
            } else if (verdict.flagged || verdict.classification !== 'safe') {
              runLog.adultDetectedCount += 1;
              this.progress.adultInBatch += 1;
            } else {
              runLog.safeCount += 1;
              this.progress.safeInBatch += 1;
            }
          } catch (err) {
            runLog.failedCount += 1;
            this.progress.failedInBatch += 1;
            const errMsg = err instanceof Error ? err.message : 'Automatic video scan failed.';
            await this.markVideoFailed(auth, item.videoId, errMsg);
          } finally {
            this.activeClaimedVideoIds.delete(item.videoId);
            this.progress.processedInBatch += 1;
            this.emitCurrentStatus();
            this.emitEvent('videos:updated', {
              at: new Date().toISOString(),
              videoId: item.videoId,
              reason: 'video_processed',
            });
          }
        }
      };

      if (batch.length > 0) {
        await Promise.all(
          Array.from({ length: Math.min(concurrency, batch.length) }, () => worker())
        );
      } else {
        this.idleAfterEmptyDigest = this.lastFeedDigest ?? '__empty__';
      }

      const completedAt = new Date().toISOString();
      runLog.status =
        runLog.failedCount > 0 && runLog.scannedCount === 0
          ? 'failed'
          : runLog.failedCount > 0
            ? 'partial'
            : 'completed';
      runLog.finishedAt = completedAt;

      this.config = {
        ...this.config,
        lastScanAt: completedAt,
        nextScanAt: this.config.enabled
          ? new Date(Date.now() + this.config.intervalMinutes * 60_000).toISOString()
          : null,
        lastCycleScannedCount: runLog.scannedCount,
        lastCycleFoundCount: runLog.foundUnscanned,
        lastCycleAdultCount: runLog.adultDetectedCount,
        lastCycleBlockedCount: runLog.blockedCount,
        lastCycleSafeCount: runLog.safeCount,
        lastCycleFailedCount: runLog.failedCount,
        totalAutoScanned: this.config.totalAutoScanned + runLog.scannedCount,
        lastError: null,
      };
    } catch (err) {
      const completedAt = new Date().toISOString();
      const message = err instanceof Error ? err.message : 'Automatic scanner cycle failed.';
      runLog.status = 'failed';
      runLog.errorMessage = message;
      runLog.finishedAt = completedAt;

      this.config = {
        ...this.config,
        lastScanAt: completedAt,
        nextScanAt: this.config.enabled
          ? new Date(Date.now() + this.config.intervalMinutes * 60_000).toISOString()
          : null,
        lastError: message,
      };
    } finally {
      this.progress = {
        ...this.progress,
        running: false,
        currentVideoId: null,
        currentVideoCaption: null,
        activeVideoIds: [],
      };
      await this.finalizeRunLog(auth, runLog, persistedInTable);
      await this.writeSetting(auth, 'auto_scanner_config', {
        ...this.config,
        schemaHints: this.schemaHints,
      });
      this.emitCurrentStatus();
    }

    return runLog;
  }
}

const GLOBAL_SCHEDULER_KEY = '__bladeAutoScannerScheduler';
const globalStore = globalThis as typeof globalThis & {
  [GLOBAL_SCHEDULER_KEY]?: AutoScannerScheduler;
};

export const autoScannerScheduler: AutoScannerScheduler =
  globalStore[GLOBAL_SCHEDULER_KEY] ??
  (globalStore[GLOBAL_SCHEDULER_KEY] = new AutoScannerScheduler());
