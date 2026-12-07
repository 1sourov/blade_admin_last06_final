import { createClient } from '@supabase/supabase-js';
import type {
  AccountStatus,
  ActiveUserSession,
  AdminRecord,
  AppUser,
  AutoScannerBatchSize,
  AutoScannerIntervalMinutes,
  AutoScannerRunLog,
  AutoScannerStatusResponse,
  CategoryRecord,
  CommentRecord,
  DashboardMetrics,
  DeletionStrategy,
  ModerationActionTaken,
  ModerationClassification,
  ModerationEngineStatus,
  ModerationFrameSummary,
  ModerationPolicySettings,
  ModerationQueueSnapshot,
  ModerationScanHistoryRecord,
  ReportRecord,
  SchemaInspectionResult,
  StorageAlertLevel,
  StorageAlertNotice,
  StorageBucketSummary,
  StorageMonitoringOverview,
  StorageObjectItem,
  StorageStats,
  SupabaseTableSizeMetric,
  TimeSeriesPoint,
  UserTableMapping,
  VerificationRequestRecord,
  VerificationState,
  VideoRecord,
  VideoScanStatus,
  VideoStatus,
  VideoTableMapping,
  VideoVisibility,
} from '../types/blade';
import {
  getActiveSupabaseConfig,
  getPreferences,
  getSupabaseClient,
  savePreferences,
} from '../lib/supabaseClient';
import { slugifyCategory } from '../lib/formatters';
import {
  deleteR2Keys,
  fetchBackendStorageMonitoring,
  getR2Status,
  inferR2KeyFromUrlOrPath,
  isR2MediaUrl,
  isSupabaseStorageUrl,
  listR2ObjectsFromBackend,
  migrateUrlViaBackendToR2,
  uploadFileToR2,
  type BackendStorageMonitoringResponse,
} from './r2Storage';

function getNum(row: Record<string, unknown>, col: string | null): number {
  if (!col) return 0;
  const val = row[col];
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '' && !Number.isNaN(Number(val))) {
    return Number(val);
  }
  return 0;
}

function getStr(row: Record<string, unknown>, col: string | null): string {
  if (!col) return '';
  const val = row[col];
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return String(val);
  return '';
}

export const HEARTBEAT_ONLINE_WINDOW_MS = 2 * 60 * 1000;

export const ACTIVITY_TIMESTAMP_COLS = [
  'last_active_at',
  'last_seen_at',
  'last_heartbeat_at',
  'last_online_at',
  'last_activity_at',
  'last_seen',
  'last_active',
  'seen_at',
  'online_at',
] as const;

export function extractLatestUserActivityTs(
  row: Record<string, unknown>,
  primaryCol?: string | null
): string | null {
  const candidates = primaryCol
    ? [primaryCol, ...ACTIVITY_TIMESTAMP_COLS.filter((c) => c !== primaryCol)]
    : [...ACTIVITY_TIMESTAMP_COLS];
  let bestStr: string | null = null;
  let bestMs = -Infinity;
  for (const col of candidates) {
    const raw = row[col];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const ms = new Date(raw).getTime();
    if (!Number.isNaN(ms) && ms > bestMs) {
      bestMs = ms;
      bestStr = raw;
    }
  }
  return bestStr;
}

export function extractPresenceUserIds(channel: {
  presenceState: () => Record<string, unknown[]>;
}): string[] {
  const state = channel.presenceState();
  const ids = new Set<string>();
  for (const [key, metas] of Object.entries(state)) {
    if (!Array.isArray(metas) || metas.length === 0) {
      if (key) ids.add(key);
      continue;
    }
    let addedFromMeta = false;
    let sawOnlyObserver = true;
    for (const rawMeta of metas) {
      const meta = (rawMeta && typeof rawMeta === 'object' ? rawMeta : {}) as Record<
        string,
        unknown
      >;
      if (meta.role === 'admin_observer') {
        continue;
      }
      sawOnlyObserver = false;
      const candidate =
        (meta.user_id as string | undefined) ||
        (meta.userId as string | undefined) ||
        (meta.uid as string | undefined) ||
        (meta.id as string | undefined);
      if (typeof candidate === 'string' && candidate.trim()) {
        ids.add(candidate.trim());
        addedFromMeta = true;
      }
    }
    if (!sawOnlyObserver && !addedFromMeta && key) {
      ids.add(key);
    }
  }
  return Array.from(ids);
}

export function extractPresenceSessions(channel: {
  presenceState: () => Record<string, unknown[]>;
}): ActiveUserSession[] {
  const state = channel.presenceState();
  const byUser = new Map<string, ActiveUserSession>();
  for (const [key, metas] of Object.entries(state)) {
    if (!Array.isArray(metas) || metas.length === 0) continue;
    for (const rawMeta of metas) {
      const meta = (rawMeta && typeof rawMeta === 'object' ? rawMeta : {}) as Record<
        string,
        unknown
      >;
      if (meta.role === 'admin_observer') continue;
      const uid = String(
        meta.user_id || meta.userId || meta.uid || meta.id || key || ''
      ).trim();
      if (!uid) continue;
      const currentVideoId =
        String(meta.current_video_id || meta.video_id || meta.videoId || '').trim() || null;
      const currentVideoTitle =
        String(meta.current_video_title || meta.video_title || meta.videoTitle || '').trim() || null;
      const sessionStartedAt =
        String(meta.session_started_at || meta.started_at || meta.online_at || '').trim() || null;
      const lastActiveAt =
        String(meta.last_active_at || meta.last_seen_at || meta.online_at || '').trim() ||
        new Date().toISOString();
      const rawStatus = String(meta.status || '').toLowerCase().trim();
      const status: ActiveUserSession['status'] =
        rawStatus === 'watching' || currentVideoId ? 'watching' : 'online';
      byUser.set(uid, {
        userId: uid,
        userName: String(meta.user_name || meta.full_name || meta.name || '').trim(),
        username: String(meta.username || '').trim(),
        avatarUrl: String(meta.avatar_url || meta.avatarUrl || '').trim(),
        currentVideoId,
        currentVideoTitle,
        sessionStartedAt,
        lastActiveAt,
        status,
        device: String(meta.device || meta.device_model || '').trim(),
        platform: String(meta.platform || meta.os || '').trim(),
      });
    }
  }
  return Array.from(byUser.values());
}

export function detectClientDeviceInfo(): { device: string; platform: string } {
  if (typeof navigator === 'undefined') {
    return { device: 'Admin Web', platform: 'Web' };
  }
  const ua = navigator.userAgent || '';
  let platform = 'Web';
  if (/Android/i.test(ua)) platform = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) platform = 'iOS';
  else if (/Windows/i.test(ua)) platform = 'Windows Web';
  else if (/Mac OS X|Macintosh/i.test(ua)) platform = 'macOS Web';
  else if (/Linux/i.test(ua)) platform = 'Linux Web';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';

  return { device: `${platform} (${browser})`, platform };
}

export async function sendVideoWatchHeartbeat(params: {
  videoId?: string | null;
  videoTitle?: string | null;
  isOnline?: boolean;
  status?: 'watching' | 'online' | 'offline';
  device?: string;
  platform?: string;
  presenceTable?: string | null;
}): Promise<void> {
  const supabase = getSupabaseClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.user) return;

  const isOnline = params.isOnline ?? true;
  const info = detectClientDeviceInfo();
  const device = params.device ?? info.device;
  const platform = params.platform ?? info.platform;
  const nextStatus =
    params.status ?? (!isOnline ? 'offline' : params.videoId ? 'watching' : 'online');

  const { error } = await supabase.rpc('user_heartbeat', {
    p_is_online: isOnline,
    p_video_id: params.videoId ?? null,
    p_video_title: params.videoTitle ?? null,
    p_status: nextStatus,
    p_device: device,
    p_platform: platform,
  });

  if (!error) return;

  // Backward compatible fallback for pre-v5 1-arg user_heartbeat(boolean)
  const msg = error.message.toLowerCase();
  if (
    error.code === 'PGRST202' ||
    error.code === '42883' ||
    msg.includes('could not find the function')
  ) {
    await supabase.rpc('user_heartbeat', { p_is_online: isOnline }).then(
      () => undefined,
      () => undefined
    );
    const pt = params.presenceTable || 'user_presence';
    const nowIso = new Date().toISOString();
    if (isOnline) {
      await supabase
        .from(pt)
        .upsert(
          {
            user_id: session.user.id,
            current_video_id: params.videoId ?? null,
            current_video_title: params.videoTitle ?? null,
            status: nextStatus,
            is_online: true,
            device,
            platform,
            last_active_at: nowIso,
            ended_at: null,
            updated_at: nowIso,
          },
          { onConflict: 'user_id' }
        )
        .then(
          () => undefined,
          () => undefined
        );
    } else {
      await supabase
        .from(pt)
        .update({
          is_online: false,
          status: 'offline',
          current_video_id: null,
          current_video_title: null,
          ended_at: nowIso,
          updated_at: nowIso,
        })
        .eq('user_id', session.user.id)
        .then(
          () => undefined,
          () => undefined
        );
    }
  }
}

// ---------------------------------------------------------------------------
// SHARED REALTIME PRESENCE & IMMEDIATE APP-ENTRY SESSION TRACKING
// ---------------------------------------------------------------------------

const PRESENCE_CHANNEL_NAMES = [
  'blade-online-users',
  'online-users',
  'presence',
  'active-users',
  'video-watchers',
] as const;

type PresenceSubscriber = (ids: string[], sessions: ActiveUserSession[]) => void;

const presenceSubscribers = new Set<PresenceSubscriber>();
let managedPresenceChannels: ReturnType<ReturnType<typeof getSupabaseClient>['channel']>[] = [];
let managedClientSignature = '';
let localTrackedPayload: Record<string, unknown> | null = null;
let localAppSessionStartedAt: string | null = null;

function computeMergedPresenceSnapshot(): {
  ids: string[];
  sessions: ActiveUserSession[];
} {
  const ids = new Set<string>();
  const sessions = new Map<string, ActiveUserSession>();

  for (const ch of managedPresenceChannels) {
    for (const id of extractPresenceUserIds(ch)) {
      ids.add(id);
    }
    for (const sess of extractPresenceSessions(ch)) {
      ids.add(sess.userId);
      sessions.set(sess.userId, sess);
    }
  }

  // Ensure local entering user is reflected immediately even before server presence echo completes
  if (localTrackedPayload && typeof localTrackedPayload.user_id === 'string') {
    const uid = localTrackedPayload.user_id;
    ids.add(uid);
    if (!sessions.has(uid)) {
      sessions.set(uid, {
        userId: uid,
        userName: String(localTrackedPayload.user_name ?? ''),
        username: String(localTrackedPayload.username ?? ''),
        avatarUrl: String(localTrackedPayload.avatar_url ?? ''),
        currentVideoId: null,
        currentVideoTitle: null,
        sessionStartedAt:
          typeof localTrackedPayload.session_started_at === 'string'
            ? localTrackedPayload.session_started_at
            : null,
        lastActiveAt:
          typeof localTrackedPayload.last_active_at === 'string'
            ? localTrackedPayload.last_active_at
            : new Date().toISOString(),
        status: 'online',
        device: String(localTrackedPayload.device ?? ''),
        platform: String(localTrackedPayload.platform ?? ''),
      });
    }
  }

  return {
    ids: Array.from(ids),
    sessions: Array.from(sessions.values()),
  };
}

function notifyPresenceSubscribers(): void {
  const snap = computeMergedPresenceSnapshot();
  for (const cb of presenceSubscribers) {
    cb(snap.ids, snap.sessions);
  }
}

function ensureManagedPresenceChannels(): void {
  const cfg = getActiveSupabaseConfig();
  if (!cfg) return;
  const sig = `${cfg.url}::${cfg.publishableKey}`;
  const supabase = getSupabaseClient();

  if (managedPresenceChannels.length > 0 && managedClientSignature === sig) {
    return;
  }

  if (managedPresenceChannels.length > 0) {
    for (const ch of managedPresenceChannels) {
      void supabase.removeChannel(ch);
    }
    managedPresenceChannels = [];
  }

  managedClientSignature = sig;
  managedPresenceChannels = PRESENCE_CHANNEL_NAMES.map((name) => {
    const ch = supabase.channel(name);
    ch.on('presence', { event: 'sync' }, notifyPresenceSubscribers)
      .on('presence', { event: 'join' }, notifyPresenceSubscribers)
      .on('presence', { event: 'leave' }, notifyPresenceSubscribers)
      .subscribe((status) => {
        if (status === 'SUBSCRIBED' && name === 'blade-online-users' && localTrackedPayload) {
          void ch.track(localTrackedPayload).catch(() => undefined);
        }
      });
    return ch;
  });
}

function cleanupManagedPresenceChannelsIfIdle(): void {
  if (presenceSubscribers.size > 0 || localTrackedPayload !== null) return;
  if (managedPresenceChannels.length === 0) return;
  try {
    const supabase = getSupabaseClient();
    for (const ch of managedPresenceChannels) {
      void supabase.removeChannel(ch);
    }
  } catch {
    // Ignore if config cleared
  }
  managedPresenceChannels = [];
  managedClientSignature = '';
}

export function subscribeOnlinePresence(callback: PresenceSubscriber): () => void {
  presenceSubscribers.add(callback);
  ensureManagedPresenceChannels();
  const snap = computeMergedPresenceSnapshot();
  callback(snap.ids, snap.sessions);

  return () => {
    presenceSubscribers.delete(callback);
    cleanupManagedPresenceChannelsIfIdle();
  };
}

export async function sendAppEntryHeartbeat(schema?: SchemaInspectionResult | null): Promise<void> {
  const supabase = getSupabaseClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.user) return;

  const info = detectClientDeviceInfo();
  await sendVideoWatchHeartbeat({
    videoId: null,
    videoTitle: null,
    isOnline: true,
    status: 'online',
    device: info.device,
    platform: info.platform,
    presenceTable: schema?.presenceTable ?? 'user_presence',
  });

  // Also ensure users table reflects immediate entry even before SQL v6 is executed
  if (schema?.users) {
    const u = schema.users;
    const nowIso = new Date().toISOString();
    const updatePayload: Record<string, unknown> = {};
    if (u.lastActiveCol) updatePayload[u.lastActiveCol] = nowIso;
    if (u.onlineCol) updatePayload[u.onlineCol] = true;
    if (Object.keys(updatePayload).length > 0) {
      await supabase
        .from(u.table)
        .update(updatePayload)
        .eq(u.idCol, session.user.id)
        .then(
          () => undefined,
          () => undefined
        );
    }
  }
}

export async function startAppEntryPresence(
  schema?: SchemaInspectionResult | null,
  admin?: AdminRecord | null
): Promise<void> {
  const supabase = getSupabaseClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.user) return;

  const nowIso = new Date().toISOString();
  if (!localAppSessionStartedAt) {
    localAppSessionStartedAt = nowIso;
  }
  const info = detectClientDeviceInfo();
  const meta = (session.user.user_metadata ?? {}) as Record<string, unknown>;
  const displayName =
    (typeof meta.full_name === 'string' && meta.full_name.trim()) ||
    (typeof meta.name === 'string' && meta.name.trim()) ||
    admin?.username ||
    session.user.email ||
    session.user.id;
  const username =
    admin?.username ||
    (typeof meta.username === 'string' ? meta.username.trim() : '') ||
    '';
  const avatarUrl =
    (typeof meta.avatar_url === 'string' && meta.avatar_url.trim()) || '';

  localTrackedPayload = {
    user_id: session.user.id,
    user_name: displayName,
    username,
    email: session.user.email ?? '',
    avatar_url: avatarUrl,
    status: 'online',
    session_started_at: localAppSessionStartedAt,
    last_active_at: nowIso,
    device: info.device,
    platform: info.platform,
  };

  ensureManagedPresenceChannels();
  const primaryChannel = managedPresenceChannels[0];
  if (primaryChannel) {
    void primaryChannel.track(localTrackedPayload).catch(() => undefined);
  }
  notifyPresenceSubscribers();

  await sendAppEntryHeartbeat(schema);
}

export async function stopAppEntryPresence(schema?: SchemaInspectionResult | null): Promise<void> {
  localTrackedPayload = null;
  localAppSessionStartedAt = null;
  const primaryChannel = managedPresenceChannels[0];
  if (primaryChannel) {
    await primaryChannel.untrack().catch(() => undefined);
  }
  notifyPresenceSubscribers();

  await sendVideoWatchHeartbeat({
    isOnline: false,
    status: 'offline',
    presenceTable: schema?.presenceTable ?? 'user_presence',
  }).catch(() => undefined);

  cleanupManagedPresenceChannelsIfIdle();
}

export function sendOfflineBeacon(): void {
  localTrackedPayload = null;
  localAppSessionStartedAt = null;
  const primaryChannel = managedPresenceChannels[0];
  if (primaryChannel) {
    void primaryChannel.untrack().catch(() => undefined);
  }
  notifyPresenceSubscribers();

  const cfg = getActiveSupabaseConfig();
  if (!cfg || typeof fetch === 'undefined') return;
  try {
    const supabase = getSupabaseClient();
    void supabase.auth.getSession().then(({ data: { session } }) => {
      if (!session?.access_token) return;
      void fetch(`${cfg.url}/rest/v1/rpc/user_heartbeat`, {
        method: 'POST',
        keepalive: true,
        headers: {
          apikey: cfg.publishableKey,
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ p_is_online: false, p_status: 'offline' }),
      }).catch(() => undefined);
    });
  } catch {
    // Ignore errors during page unload
  }
}

export function isUserHeartbeatOnline(
  lastActiveAt: string | null | undefined,
  onlineFlag?: boolean | null
): boolean {
  if (onlineFlag === false) return false;
  if (!lastActiveAt) return false;
  const ts = new Date(lastActiveAt).getTime();
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts <= HEARTBEAT_ONLINE_WINDOW_MS;
}

function normalizeUser(row: Record<string, unknown>, m: UserTableMapping): AppUser {
  const rawStatus = m.statusCol ? String(row[m.statusCol] ?? '').toLowerCase() : '';
  const isBlocked = m.blockedCol ? Boolean(row[m.blockedCol]) : false;
  const isSuspended = m.suspendedCol ? Boolean(row[m.suspendedCol]) : false;

  let accountStatus: AccountStatus = 'active';
  if (rawStatus === 'deleted') accountStatus = 'deleted';
  else if (rawStatus === 'blocked' || rawStatus === 'banned' || isBlocked)
    accountStatus = 'blocked';
  else if (rawStatus === 'suspended' || isSuspended) accountStatus = 'suspended';

  const rawVerifyStatus = m.verificationStatusCol
    ? String(row[m.verificationStatusCol] ?? '').toLowerCase()
    : '';
  const boolVerified = m.verifiedCol ? Boolean(row[m.verifiedCol]) : false;

  let verificationStatus: VerificationState = 'unverified';
  if (
    rawVerifyStatus === 'verified' ||
    rawVerifyStatus === 'approved' ||
    (boolVerified && (!rawVerifyStatus || rawVerifyStatus === 'none' || rawVerifyStatus === 'unverified'))
  ) {
    verificationStatus = 'verified';
  } else if (
    rawVerifyStatus === 'pending' ||
    rawVerifyStatus === 'requested' ||
    rawVerifyStatus === 'submitted'
  ) {
    verificationStatus = 'pending';
  } else if (rawVerifyStatus === 'rejected' || rawVerifyStatus === 'declined') {
    verificationStatus = 'rejected';
  } else if (rawVerifyStatus === 'revoked') {
    verificationStatus = 'revoked';
  }

  const lastActiveAt = extractLatestUserActivityTs(row, m.lastActiveCol);
  const rawOnlineFlag = m.onlineCol
    ? (row[m.onlineCol] as boolean | null | undefined)
    : ('is_online' in row
        ? (row.is_online as boolean | null | undefined)
        : 'online' in row
        ? (row.online as boolean | null | undefined)
        : undefined);

  return {
    id: String(row[m.idCol] ?? ''),
    name: getStr(row, m.nameCol),
    username: getStr(row, m.usernameCol),
    email: getStr(row, m.emailCol),
    phone: getStr(row, m.phoneCol),
    avatarUrl: getStr(row, m.avatarCol),
    bio: getStr(row, m.bioCol),
    isVerified: boolVerified || verificationStatus === 'verified',
    verificationStatus,
    accountStatus,
    followersCount: getNum(row, m.followersCountCol),
    followingCount: getNum(row, m.followingCountCol),
    videoCount: getNum(row, m.videosCountCol),
    totalViews: getNum(row, m.viewsCountCol),
    totalLikes: 0,
    totalComments: 0,
    joinedAt: m.createdAtCol ? (row[m.createdAtCol] as string | null) ?? null : null,
    lastActiveAt,
    isOnline: isUserHeartbeatOnline(lastActiveAt, rawOnlineFlag),
    raw: row,
  };
}

function isTruthyFlag(val: unknown): boolean {
  if (val === true || val === 1) return true;
  if (typeof val === 'string') {
    const s = val.toLowerCase().trim();
    return s === 'true' || s === 't' || s === '1' || s === 'yes';
  }
  return false;
}

function isExplicitFalseFlag(val: unknown): boolean {
  if (val === false || val === 0) return true;
  if (typeof val === 'string') {
    const s = val.toLowerCase().trim();
    return s === 'false' || s === 'f' || s === '0' || s === 'no';
  }
  return false;
}

function normalizeVideo(
  row: Record<string, unknown>,
  m: VideoTableMapping,
  ownersById: Map<string, AppUser>,
  categoriesById: Map<string, CategoryRecord>
): VideoRecord {
  const ownerId = String(row[m.ownerIdCol] ?? '');
  const owner = ownersById.get(ownerId);
  const categoryId = m.categoryIdCol ? ((row[m.categoryIdCol] as string | null) ?? null) : null;
  const categoryFromMap = categoryId ? categoriesById.get(categoryId)?.name : undefined;
  const rawHashtags = m.hashtagsCol ? row[m.hashtagsCol] : null;
  let hashtags: string[] = [];
  if (Array.isArray(rawHashtags)) {
    hashtags = rawHashtags.map((h) => String(h).trim()).filter(Boolean);
  } else if (typeof rawHashtags === 'string') {
    hashtags = rawHashtags
      .split(/[\s,]+/)
      .map((h) => h.trim())
      .filter(Boolean);
  }

  const rawStatus = String(
    (m.statusCol ? row[m.statusCol] : undefined) ??
      row.status ??
      row.moderation_status ??
      'published'
  )
    .toLowerCase()
    .trim();
  const rawModStatus = String(row.moderation_status ?? '').toLowerCase().trim();

  const isFlagBlocked =
    isTruthyFlag(m.isBlockedCol ? row[m.isBlockedCol] : undefined) ||
    isTruthyFlag(row.is_blocked) ||
    isTruthyFlag(row.blocked);
  const isFlagHidden =
    isTruthyFlag(m.isHiddenCol ? row[m.isHiddenCol] : undefined) ||
    isTruthyFlag(row.is_hidden) ||
    isTruthyFlag(row.hidden);
  const isFlagDeleted =
    isTruthyFlag(row.is_deleted) || isTruthyFlag(row.deleted);
  const isUnpublishedBool =
    isExplicitFalseFlag(row.is_active) ||
    isExplicitFalseFlag(row.is_visible) ||
    isExplicitFalseFlag(row.is_published) ||
    isExplicitFalseFlag(row.is_public);

  let status: VideoStatus = 'published';
  if (isFlagBlocked || rawStatus === 'blocked' || rawModStatus === 'blocked') {
    status = 'blocked';
  } else if (
    isFlagDeleted ||
    rawStatus === 'deleted' ||
    rawStatus === 'removed' ||
    rawModStatus === 'deleted'
  ) {
    status = 'deleted';
  } else if (
    isFlagHidden ||
    rawStatus === 'hidden' ||
    rawModStatus === 'hidden' ||
    (isUnpublishedBool && rawStatus !== 'draft')
  ) {
    status = 'hidden';
  } else if (rawStatus === 'draft') {
    status = 'draft';
  }

  const rawVis = (
    m.visibilityCol ? String(row[m.visibilityCol] ?? 'public') : 'public'
  ).toLowerCase();
  const visibility: VideoVisibility =
    rawVis === 'followers' || rawVis === 'private' ? rawVis : 'public';

  const rawConfidence =
    (m.adultConfidenceCol ? row[m.adultConfidenceCol] : undefined) ?? row.adult_confidence;
  const parsedConfidence =
    typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)
      ? rawConfidence
      : typeof rawConfidence === 'string' && rawConfidence.trim() !== '' && !Number.isNaN(Number(rawConfidence))
      ? Number(rawConfidence)
      : null;

  const isAdultFlagged =
    isTruthyFlag(m.isAdultFlaggedCol ? row[m.isAdultFlaggedCol] : undefined) ||
    isTruthyFlag(row.is_adult_flagged);
  const adultScannedAt = (() => {
    const val =
      (m.adultScannedAtCol ? row[m.adultScannedAtCol] : undefined) ?? row.adult_scanned_at;
    return typeof val === 'string' && val.trim() ? val : null;
  })();

  const rawModClass = String(
    (m.moderationClassificationCol ? row[m.moderationClassificationCol] : undefined) ??
      row.moderation_classification ??
      ''
  )
    .toLowerCase()
    .trim();
  let moderationClassification: ModerationClassification = 'unscanned';
  if (
    rawModClass === 'safe' ||
    rawModClass === 'adult_content' ||
    rawModClass === 'suspicious' ||
    rawModClass === 'pending_review' ||
    rawModClass === 'unscanned'
  ) {
    moderationClassification = rawModClass;
  } else if (isAdultFlagged) {
    moderationClassification = 'adult_content';
  } else if (adultScannedAt) {
    moderationClassification = 'safe';
  }

  const autoBlocked =
    isTruthyFlag(m.autoBlockedCol ? row[m.autoBlockedCol] : undefined) ||
    isTruthyFlag(row.auto_blocked);
  const blockedReason =
    getStr(row, m.blockedReasonCol) ||
    (typeof row.blocked_reason === 'string' ? row.blocked_reason : '');
  const blockedAt = (() => {
    const val = (m.blockedAtCol ? row[m.blockedAtCol] : undefined) ?? row.blocked_at;
    return typeof val === 'string' && val.trim() ? val : null;
  })();
  const rawFrames = (m.adultScanFramesCol ? row[m.adultScanFramesCol] : undefined) ?? row.adult_scan_frames;
  const adultScanFrames = Array.isArray(rawFrames)
    ? (rawFrames as ModerationFrameSummary[])
    : undefined;

  const rawScanStatus = String(
    (m.scanStatusCol ? row[m.scanStatusCol] : undefined) ?? row.scan_status ?? ''
  )
    .toUpperCase()
    .trim();
  let scanStatus: VideoScanStatus;
  if (
    rawScanStatus === 'NOT_SCANNED' ||
    rawScanStatus === 'SCANNING' ||
    rawScanStatus === 'SAFE' ||
    rawScanStatus === 'ADULT_DETECTED' ||
    rawScanStatus === 'BLOCKED' ||
    rawScanStatus === 'SCAN_FAILED'
  ) {
    scanStatus = rawScanStatus;
  } else if (status === 'blocked' || autoBlocked) {
    scanStatus = 'BLOCKED';
  } else if (
    isAdultFlagged ||
    moderationClassification === 'adult_content' ||
    moderationClassification === 'suspicious' ||
    moderationClassification === 'pending_review'
  ) {
    scanStatus = 'ADULT_DETECTED';
  } else if (adultScannedAt) {
    scanStatus = 'SAFE';
  } else {
    scanStatus = 'NOT_SCANNED';
  }

  const scanLockedAt = (() => {
    const val = (m.scanLockedAtCol ? row[m.scanLockedAtCol] : undefined) ?? row.scan_locked_at;
    return typeof val === 'string' && val.trim() ? val : null;
  })();
  const rawAttempts = (m.scanAttemptsCol ? row[m.scanAttemptsCol] : undefined) ?? row.scan_attempts;
  const scanAttempts =
    typeof rawAttempts === 'number' && Number.isFinite(rawAttempts)
      ? rawAttempts
      : Number(rawAttempts ?? 0) || 0;
  const scanError =
    getStr(row, m.scanErrorCol) || (typeof row.scan_error === 'string' ? row.scan_error : '');
  const rawMode = String(
    (m.scannedByModeCol ? row[m.scannedByModeCol] : undefined) ?? row.scanned_by_mode ?? ''
  )
    .toLowerCase()
    .trim();
  const scannedByMode: 'manual' | 'automatic' | null =
    rawMode === 'automatic' ? 'automatic' : rawMode === 'manual' ? 'manual' : null;

  return {
    id: String(row[m.idCol] ?? ''),
    ownerId,
    ownerName: owner?.name || '',
    ownerUsername: owner?.username || '',
    ownerAvatarUrl: owner?.avatarUrl || '',
    ownerVerified: owner?.isVerified || false,
    videoUrl: getStr(row, m.videoUrlCol),
    storagePath: getStr(row, m.storagePathCol),
    r2Key: getStr(row, m.r2KeyCol),
    thumbnailUrl: getStr(row, m.thumbnailUrlCol),
    thumbnailPath: getStr(row, m.thumbnailPathCol),
    thumbnailKey: getStr(row, m.thumbnailKeyCol),
    storageProvider: getStr(row, m.storageProviderCol),
    caption: getStr(row, m.captionCol),
    description: getStr(row, m.descriptionCol),
    hashtags,
    categoryId,
    categoryName: getStr(row, m.categoryNameCol) || categoryFromMap || '',
    status,
    visibility,
    viewsCount: getNum(row, m.viewsCol),
    likesCount: getNum(row, m.likesCol),
    commentsCount: getNum(row, m.commentsCol),
    durationSeconds: m.durationCol ? (row[m.durationCol] as number | null) ?? null : null,
    isAdultFlagged,
    adultFlagReason: getStr(row, m.adultFlagReasonCol) || (typeof row.adult_flag_reason === 'string' ? row.adult_flag_reason : ''),
    adultFlagCategory: getStr(row, m.adultFlagCategoryCol) || (typeof row.adult_flag_category === 'string' ? row.adult_flag_category : ''),
    adultConfidence: parsedConfidence,
    adultScannedAt,
    moderationClassification,
    autoBlocked,
    blockedReason,
    blockedAt,
    adultScanFrames,
    scanStatus,
    scanLockedAt,
    scanAttempts,
    scanError,
    scannedByMode,
    createdAt: m.createdAtCol ? (row[m.createdAtCol] as string | null) ?? null : null,
    raw: row,
  };
}

// ---------------------------------------------------------------------------
// AUTHENTICATION & FIRST-RUN ADMIN BOOTSTRAP
// ---------------------------------------------------------------------------

export async function checkAdminSetupStatus(): Promise<{
  hasAdmin: boolean;
  migrationMissing: boolean;
}> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('check_admin_setup_status');
  if (error) {
    const msg = error.message.toLowerCase();
    if (
      msg.includes('could not find the function') ||
      msg.includes('does not exist') ||
      error.code === 'PGRST202' ||
      error.code === '42883'
    ) {
      return { hasAdmin: false, migrationMissing: true };
    }
    throw new Error(error.message);
  }
  const hasAdmin = Boolean((data as { has_admin?: boolean } | null)?.has_admin);
  return { hasAdmin, migrationMissing: false };
}

export class AdminUnauthorizedError extends Error {
  reason: 'not_admin' | 'deactivated' | 'db_error';
  email: string;
  userId: string;

  constructor(
    message: string,
    opts: { reason: 'not_admin' | 'deactivated' | 'db_error'; email: string; userId: string }
  ) {
    super(message);
    this.name = 'AdminUnauthorizedError';
    this.reason = opts.reason;
    this.email = opts.email;
    this.userId = opts.userId;
  }
}

function mapAdminRow(
  row: Record<string, unknown>,
  lastSignInAt?: string | null
): AdminRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    email: String(row.email ?? ''),
    username: String(row.username ?? ''),
    role: (row.role as AdminRecord['role']) || 'admin',
    isActive: Boolean(row.is_active),
    createdAt: (row.created_at as string | null) ?? null,
    lastSignInAt: lastSignInAt ?? null,
  };
}

async function verifySignedInAdmin(user: {
  id: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
  last_sign_in_at?: string | null;
}): Promise<AdminRecord> {
  const supabase = getSupabaseClient();
  const userEmail = (user.email ?? '').trim();

  // 1. Prefer SECURITY DEFINER RPC (handles email-relinked accounts & zero-active-admin bootstrap atomically)
  const { data: rpcData, error: rpcErr } = await supabase.rpc('verify_current_blade_admin');
  if (!rpcErr && rpcData && typeof rpcData === 'object') {
    const res = rpcData as {
      authorized?: boolean;
      reason?: string;
      email?: string;
      user_id?: string;
      admin?: Record<string, unknown>;
    };
    if (res.authorized && res.admin) {
      return mapAdminRow(res.admin, user.last_sign_in_at ?? null);
    }

    const email = (res.email || userEmail).trim();
    const userId = res.user_id || user.id;
    await supabase.auth.signOut();

    if (res.reason === 'deactivated') {
      throw new AdminUnauthorizedError(
        'Unauthorized: This BLADE administrator account is currently deactivated.',
        { reason: 'deactivated', email, userId }
      );
    }

    throw new AdminUnauthorizedError(
      'Unauthorized: This account does not have BLADE administrator privileges.',
      { reason: 'not_admin', email, userId }
    );
  }

  // Only fall back when the v8 RPC does not exist yet
  if (rpcErr) {
    const rpcMsg = rpcErr.message.toLowerCase();
    const rpcMissing =
      rpcErr.code === 'PGRST202' ||
      rpcErr.code === '42883' ||
      rpcMsg.includes('could not find the function') ||
      rpcMsg.includes('does not exist');
    if (!rpcMissing) {
      await supabase.auth.signOut();
      throw new AdminUnauthorizedError(rpcErr.message, {
        reason: 'db_error',
        email: userEmail,
        userId: user.id,
      });
    }
  }

  // 2. Fallback verification for pre-v8 schemas: check by user_id first (without filtering is_active so we detect deactivated state)
  const { data: byUidRow, error: adminErr } = await supabase
    .from('blade_admins')
    .select('*')
    .eq('user_id', user.id)
    .maybeSingle();

  if (adminErr) {
    await supabase.auth.signOut();
    const msg = adminErr.message.toLowerCase();
    const tableMissing =
      adminErr.code === '42P01' ||
      adminErr.code === 'PGRST205' ||
      msg.includes('does not exist') ||
      msg.includes('schema cache');
    throw new AdminUnauthorizedError(
      tableMissing
        ? 'BLADE admin authorization table (blade_admins) is missing. Run SQL Setup first.'
        : `Admin verification failed: ${adminErr.message}`,
      { reason: 'db_error', email: userEmail, userId: user.id }
    );
  }

  let matchedRow = byUidRow as Record<string, unknown> | null;

  // Also check active row by email if user_id query found nothing
  if (!matchedRow && userEmail) {
    const { data: byEmailRow } = await supabase
      .from('blade_admins')
      .select('*')
      .ilike('email', userEmail)
      .maybeSingle();
    if (byEmailRow) {
      matchedRow = byEmailRow as Record<string, unknown>;
    }
  }

  if (matchedRow && Boolean(matchedRow.is_active)) {
    return mapAdminRow(matchedRow, user.last_sign_in_at ?? null);
  }

  // 3. Attempt first-admin claim ONLY if zero active admins exist
  const status = await checkAdminSetupStatus().catch(() => ({
    hasAdmin: true,
    migrationMissing: false,
  }));

  if (!status.hasAdmin && !status.migrationMissing) {
    const usernameMeta =
      (user.user_metadata?.username as string | undefined) ||
      (userEmail ? userEmail.split('@')[0] : 'blade_admin');
    const { error: bootErr } = await supabase.rpc('bootstrap_first_admin', {
      p_username: usernameMeta,
    });
    if (!bootErr) {
      const { data: claimedRow } = await supabase
        .from('blade_admins')
        .select('*')
        .eq('user_id', user.id)
        .eq('is_active', true)
        .maybeSingle();
      if (claimedRow) {
        return mapAdminRow(claimedRow as Record<string, unknown>, user.last_sign_in_at ?? null);
      }
    } else if (bootErr.message.toLowerCase().includes('already exists')) {
      await supabase.auth.signOut();
      throw new AdminUnauthorizedError(
        'An inactive admin row exists in blade_admins. Run the updated v8 SQL migration or reactivate the admin row in Supabase SQL Editor.',
        { reason: 'deactivated', email: userEmail, userId: user.id }
      );
    }
  }

  await supabase.auth.signOut();
  if (matchedRow && !matchedRow.is_active) {
    throw new AdminUnauthorizedError(
      'Unauthorized: This BLADE administrator account is currently deactivated.',
      { reason: 'deactivated', email: userEmail, userId: user.id }
    );
  }

  throw new AdminUnauthorizedError(
    'Unauthorized: This account does not have BLADE administrator privileges.',
    { reason: 'not_admin', email: userEmail, userId: user.id }
  );
}

export async function createFirstAdminAccount(params: {
  email: string;
  username: string;
  password: string;
}): Promise<{ needsEmailConfirmation: boolean; alreadyRegistered?: boolean }> {
  const supabase = getSupabaseClient();
  const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
    email: params.email.trim(),
    password: params.password,
    options: {
      data: {
        username: params.username.trim(),
      },
    },
  });

  if (signUpError) {
    if (signUpError.message.toLowerCase().includes('already registered')) {
      return { needsEmailConfirmation: false, alreadyRegistered: true };
    }
    throw new Error(signUpError.message);
  }

  // Supabase returns empty identities array when email already exists and confirmation is ON
  if (
    signUpData.user &&
    Array.isArray(signUpData.user.identities) &&
    signUpData.user.identities.length === 0
  ) {
    return { needsEmailConfirmation: false, alreadyRegistered: true };
  }

  if (!signUpData.session) {
    // Email confirmation enabled on Supabase Auth project.
    return { needsEmailConfirmation: true };
  }

  const { error: bootError } = await supabase.rpc('bootstrap_first_admin', {
    p_username: params.username.trim(),
  });
  if (bootError) {
    await supabase.auth.signOut();
    throw new Error(bootError.message);
  }

  // Redirect to the normal login screen after first admin account is created
  await supabase.auth.signOut();
  return { needsEmailConfirmation: false };
}

export async function signInAsAdmin(params: {
  identifier: string;
  password: string;
}): Promise<AdminRecord> {
  const supabase = getSupabaseClient();
  const rawIdentifier = params.identifier.trim();
  let emailToUse = rawIdentifier;

  if (!rawIdentifier.includes('@')) {
    const { data: resolvedEmail, error: resolveErr } = await supabase.rpc(
      'resolve_admin_login_email',
      { p_identifier: rawIdentifier }
    );
    if (resolveErr) {
      throw new Error(resolveErr.message);
    }
    if (!resolvedEmail || typeof resolvedEmail !== 'string') {
      throw new Error(
        'No active administrator found matching that username. Try signing in with your email address.'
      );
    }
    emailToUse = resolvedEmail;
  }

  const { data: authData, error: signInError } = await supabase.auth.signInWithPassword({
    email: emailToUse,
    password: params.password,
  });

  if (signInError || !authData.user) {
    throw new Error(signInError?.message || 'Invalid login credentials.');
  }

  return verifySignedInAdmin({
    id: authData.user.id,
    email: authData.user.email ?? emailToUse,
    user_metadata: authData.user.user_metadata,
    last_sign_in_at: authData.user.last_sign_in_at ?? null,
  });
}

export async function restoreAdminSession(): Promise<AdminRecord | null> {
  const supabase = getSupabaseClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.user) return null;

  try {
    return await verifySignedInAdmin({
      id: session.user.id,
      email: session.user.email,
      user_metadata: session.user.user_metadata,
      last_sign_in_at: session.user.last_sign_in_at ?? null,
    });
  } catch {
    await supabase.auth.signOut().catch(() => undefined);
    return null;
  }
}

export async function signOutAdmin(): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.auth.signOut();
  if (error) throw new Error(error.message);
}

// ---------------------------------------------------------------------------
// STORAGE STATS & FILE MANAGEMENT
// ---------------------------------------------------------------------------

const ONE_GB_BYTES = 1024 * 1024 * 1024;

function computeStorageAlertLevel(usagePercent: number | null): StorageAlertLevel {
  if (usagePercent === null || !Number.isFinite(usagePercent)) return 'unknown';
  if (usagePercent >= 95) return 'critical';
  if (usagePercent >= 85) return 'high';
  if (usagePercent >= 70) return 'warning';
  return 'normal';
}

function resolveConfiguredThresholdBytes(serverQuotaBytes?: number | null): number | null {
  if (
    typeof serverQuotaBytes === 'number' &&
    Number.isFinite(serverQuotaBytes) &&
    serverQuotaBytes > 0
  ) {
    return serverQuotaBytes;
  }

  const prefs = getPreferences();
  if (
    typeof prefs.storageQuotaGb === 'number' &&
    Number.isFinite(prefs.storageQuotaGb) &&
    prefs.storageQuotaGb > 0
  ) {
    return Math.round(prefs.storageQuotaGb * ONE_GB_BYTES);
  }

  return null;
}

export async function updateStorageQuotaGb(quotaGb: number | null): Promise<number | null> {
  const prefs = getPreferences();
  const normalizedGb =
    typeof quotaGb === 'number' && Number.isFinite(quotaGb) && quotaGb > 0
      ? Number(quotaGb.toFixed(2))
      : null;

  savePreferences({
    ...prefs,
    storageQuotaGb: normalizedGb,
  });

  const quotaBytes = normalizedGb ? Math.round(normalizedGb * ONE_GB_BYTES) : null;
  const supabase = getSupabaseClient();
  const { error } = await supabase.rpc('admin_set_storage_quota', {
    p_quota_bytes: quotaBytes,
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

  return quotaBytes;
}

export async function fetchStorageStats(): Promise<StorageStats> {
  const prefs = getPreferences();
  try {
    const listed = await listR2ObjectsFromBackend('');
    let totalBytes = 0;
    let videoBytes = 0;
    let imageBytes = 0;

    const prefixStats = new Map<string, { fileCount: number; bytesUsed: number }>();
    const knownPrefixes = [
      prefs.r2.videosPrefix,
      prefs.r2.thumbnailsPrefix,
      prefs.r2.avatarsPrefix,
      prefs.r2.mediaPrefix,
    ];
    for (const kp of knownPrefixes) {
      if (kp) prefixStats.set(kp, { fileCount: 0, bytesUsed: 0 });
    }

    for (const obj of listed.objects) {
      const size = Number(obj.sizeBytes ?? 0);
      totalBytes += size;
      if (obj.mimeType.startsWith('video/')) {
        videoBytes += size;
      } else if (obj.mimeType.startsWith('image/')) {
        imageBytes += size;
      }

      const firstSegment = obj.path.includes('/') ? obj.path.split('/')[0] : 'root';
      const entry = prefixStats.get(firstSegment) ?? { fileCount: 0, bytesUsed: 0 };
      entry.fileCount += 1;
      entry.bytesUsed += size;
      prefixStats.set(firstSegment, entry);
    }

    // Never invent a hard R2 bucket limit; only report an allowance if explicitly configured
    const configuredThreshold = resolveConfiguredThresholdBytes(null);
    const buckets: StorageBucketSummary[] = Array.from(prefixStats.entries()).map(([name, st]) => ({
      name,
      isPublic: Boolean(listed.publicUrl),
      fileCount: st.fileCount,
      bytesUsed: st.bytesUsed,
    }));

    return {
      available: true,
      provider: 'cloudflare-r2',
      bucketName: listed.bucket,
      publicUrl: listed.publicUrl,
      truncated: listed.truncated,
      totalBytesUsed: totalBytes,
      totalBytesQuota: configuredThreshold,
      quotaIsDefault: false,
      videoBytesUsed: videoBytes,
      imageBytesUsed: imageBytes,
      otherBytesUsed: Math.max(0, totalBytes - videoBytes - imageBytes),
      fileCount: listed.objects.length,
      buckets,
    };
  } catch (err) {
    let reason = err instanceof Error ? err.message : 'Unable to retrieve storage information.';
    try {
      const status = await getR2Status();
      if (status.missingEnvVars.length > 0) {
        reason = `Cloudflare R2 server variables not set: ${status.missingEnvVars.join(', ')}. Configure them in your server environment or switch to Edge Function / Custom Worker mode in Settings.`;
      } else if (status.connectivityError) {
        reason = status.connectivityError;
      }
    } catch {
      // Keep original error message
    }
    return {
      available: false,
      provider: 'cloudflare-r2',
      totalBytesUsed: null,
      totalBytesQuota: null,
      videoBytesUsed: null,
      imageBytesUsed: null,
      otherBytesUsed: null,
      fileCount: null,
      buckets: [],
      unavailableReason: reason,
    };
  }
}

export async function fetchCompleteStorageOverview(): Promise<StorageMonitoringOverview> {
  const supabase = getSupabaseClient();
  const prefs = getPreferences();
  const lastUpdatedAt = new Date().toISOString();

  const now = new Date();
  const fallbackMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
  const fallbackMonthEnd = now.toISOString();

  const [backendResult, dbRpcResult] = await Promise.allSettled([
    fetchBackendStorageMonitoring(),
    supabase.rpc('get_blade_storage_monitoring'),
  ]);

  let backend: BackendStorageMonitoringResponse | null = null;
  let backendError: string | undefined;
  if (backendResult.status === 'fulfilled') {
    backend = backendResult.value;
  } else {
    backendError =
      backendResult.reason instanceof Error
        ? backendResult.reason.message
        : 'Unable to retrieve storage information from monitoring backend.';
  }

  // Parse Supabase PostgreSQL + Supabase Storage + MAU metrics strictly from verified RPC output
  let dbAvailable = false;
  let dbName: string | null = null;
  let dbUsedBytes: number | null = null;
  let dbGrowthBytes: number | null = null;
  let dbGrowthPercent: number | null = null;
  let dbGrowthPeriodLabel: string | null = null;
  let dbHistory: Array<{ date: string; usedBytes: number }> = [];
  let dbMeasuredAt: string | null = null;
  let topTables: SupabaseTableSizeMetric[] = [];
  let dbUnavailableReason: string | undefined;

  let storageAvailable = false;
  let storageUsedBytes: number | null = null;
  let storageFileCount: number | null = null;
  let storageImageCount: number | null = null;
  let storageVideoCount: number | null = null;
  let storageOtherFileCount: number | null = null;
  let storageBuckets: StorageBucketSummary[] = [];
  let storageMeasuredAt: string | null = null;
  let storageUnavailableReason: string | undefined;

  let monthlyActiveUsers: number | null = null;
  let mauSource: 'auth-db' | 'unavailable' = 'unavailable';

  if (dbRpcResult.status === 'fulfilled') {
    const { data, error } = dbRpcResult.value;
    if (!error && data && typeof data === 'object') {
      const raw = data as {
        database_name?: unknown;
        db_used_bytes?: unknown;
        db_growth_bytes?: unknown;
        db_growth_period?: unknown;
        db_history?: Array<{ date?: unknown; used_bytes?: unknown }>;
        top_tables?: Array<{
          table_name?: unknown;
          row_estimate?: unknown;
          total_bytes?: unknown;
          table_bytes?: unknown;
          index_bytes?: unknown;
        }>;
        storage_used_bytes?: unknown;
        storage_file_count?: unknown;
        storage_image_count?: unknown;
        storage_video_count?: unknown;
        storage_other_count?: unknown;
        storage_buckets?: Array<{
          name?: unknown;
          is_public?: unknown;
          file_count?: unknown;
          bytes_used?: unknown;
        }>;
        monthly_active_users?: unknown;
        measured_at?: unknown;
      };

      if (typeof raw.db_used_bytes === 'number' && Number.isFinite(raw.db_used_bytes)) {
        dbAvailable = true;
        dbUsedBytes = raw.db_used_bytes;
        dbName = typeof raw.database_name === 'string' ? raw.database_name : null;
        dbMeasuredAt = typeof raw.measured_at === 'string' ? raw.measured_at : lastUpdatedAt;

        if (Array.isArray(raw.db_history)) {
          dbHistory = raw.db_history
            .filter(
              (pt) =>
                typeof pt.date === 'string' &&
                typeof pt.used_bytes === 'number' &&
                Number.isFinite(pt.used_bytes)
            )
            .map((pt) => ({
              date: String(pt.date),
              usedBytes: Number(pt.used_bytes),
            }));
        }

        if (
          typeof raw.db_growth_bytes === 'number' &&
          Number.isFinite(raw.db_growth_bytes) &&
          dbHistory.length >= 2
        ) {
          dbGrowthBytes = raw.db_growth_bytes;
          const baseBytes = dbHistory[0].usedBytes;
          dbGrowthPercent = baseBytes > 0 ? (raw.db_growth_bytes / baseBytes) * 100 : null;
          dbGrowthPeriodLabel =
            typeof raw.db_growth_period === 'string' ? raw.db_growth_period : null;
        }

        if (Array.isArray(raw.top_tables)) {
          topTables = raw.top_tables.map((t) => ({
            tableName: String(t.table_name ?? 'unknown'),
            rowEstimate: typeof t.row_estimate === 'number' ? t.row_estimate : null,
            totalBytes: Number(t.total_bytes ?? 0),
            tableBytes: Number(t.table_bytes ?? 0),
            indexBytes: Number(t.index_bytes ?? 0),
          }));
        }
      } else {
        dbUnavailableReason = 'Unable to retrieve storage information from PostgreSQL.';
      }

      if (typeof raw.storage_used_bytes === 'number' && Number.isFinite(raw.storage_used_bytes)) {
        storageAvailable = true;
        storageUsedBytes = raw.storage_used_bytes;
        storageFileCount =
          typeof raw.storage_file_count === 'number' ? raw.storage_file_count : null;
        storageImageCount =
          typeof raw.storage_image_count === 'number' ? raw.storage_image_count : null;
        storageVideoCount =
          typeof raw.storage_video_count === 'number' ? raw.storage_video_count : null;
        storageOtherFileCount =
          typeof raw.storage_other_count === 'number' ? raw.storage_other_count : null;
        storageMeasuredAt = typeof raw.measured_at === 'string' ? raw.measured_at : lastUpdatedAt;
        if (Array.isArray(raw.storage_buckets)) {
          storageBuckets = raw.storage_buckets.map((b) => ({
            name: String(b.name ?? ''),
            isPublic: Boolean(b.is_public),
            fileCount: typeof b.file_count === 'number' ? b.file_count : null,
            bytesUsed: typeof b.bytes_used === 'number' ? b.bytes_used : null,
          }));
        }
      } else {
        storageUnavailableReason = 'Unable to retrieve storage information for Supabase Storage.';
      }

      if (
        typeof raw.monthly_active_users === 'number' &&
        Number.isFinite(raw.monthly_active_users)
      ) {
        monthlyActiveUsers = raw.monthly_active_users;
        mauSource = 'auth-db';
      }
    } else {
      const msg = error?.message ?? '';
      const isMissingV13 =
        msg.toLowerCase().includes('could not find the function') ||
        msg.toLowerCase().includes('does not exist') ||
        error?.code === 'PGRST202' ||
        error?.code === '42883';

      dbUnavailableReason = isMissingV13
        ? 'SQL Migration v13 is required to query PostgreSQL database size (get_blade_storage_monitoring).'
        : msg || 'Unable to retrieve storage information.';

      if (isMissingV13) {
        const legacyRes = await supabase.rpc('get_blade_storage_stats');
        if (!legacyRes.error && legacyRes.data && typeof legacyRes.data === 'object') {
          const lRaw = legacyRes.data as {
            total_bytes?: unknown;
            file_count?: unknown;
            buckets?: Array<{
              name?: unknown;
              is_public?: unknown;
              file_count?: unknown;
              bytes_used?: unknown;
            }>;
          };
          if (typeof lRaw.total_bytes === 'number') {
            storageAvailable = true;
            storageUsedBytes = lRaw.total_bytes;
            storageFileCount = typeof lRaw.file_count === 'number' ? lRaw.file_count : null;
            storageMeasuredAt = lastUpdatedAt;
            storageBuckets = Array.isArray(lRaw.buckets)
              ? lRaw.buckets.map((b) => ({
                  name: String(b.name ?? ''),
                  isPublic: Boolean(b.is_public),
                  fileCount: typeof b.file_count === 'number' ? b.file_count : null,
                  bytesUsed: typeof b.bytes_used === 'number' ? b.bytes_used : null,
                }))
              : [];
          }
        } else {
          storageUnavailableReason = 'Unable to retrieve storage information for Supabase Storage.';
        }
      } else {
        storageUnavailableReason = msg || 'Unable to retrieve storage information.';
      }
    }
  } else {
    dbUnavailableReason = 'Unable to retrieve storage information.';
    storageUnavailableReason = 'Unable to retrieve storage information.';
  }

  // Supabase Database capacity & remaining space
  const infra = backend?.supabaseInfra;
  const allocatedDiskBytes = infra?.allocatedDiskBytes ?? null;
  const effectiveDbUsedForPct =
    infra?.diskFsUsedBytes !== null && infra?.diskFsUsedBytes !== undefined
      ? infra.diskFsUsedBytes
      : dbUsedBytes;
  const remainingDiskBytes =
    allocatedDiskBytes !== null && effectiveDbUsedForPct !== null
      ? Math.max(0, allocatedDiskBytes - effectiveDbUsedForPct)
      : null;
  const dbUsagePercent =
    allocatedDiskBytes !== null && allocatedDiskBytes > 0 && effectiveDbUsedForPct !== null
      ? Math.min(100, (effectiveDbUsedForPct / allocatedDiskBytes) * 100)
      : null;
  const dbAlertLevel = computeStorageAlertLevel(dbUsagePercent);

  const dbStatusLabel =
    dbAlertLevel === 'critical'
      ? 'Critical Usage (>=95%)'
      : dbAlertLevel === 'high'
      ? 'High Usage (>=85%)'
      : dbAlertLevel === 'warning'
      ? 'Warning (>=70%)'
      : dbAlertLevel === 'normal'
      ? 'Normal'
      : dbAvailable
      ? 'Active (Limit Unverified)'
      : 'Unavailable';

  // Cloudflare R2 Storage & Free Monthly GB-Month Allowance
  const r2Raw = backend?.r2;
  const adminThresholdBytes =
    typeof prefs.storageQuotaGb === 'number' && prefs.storageQuotaGb > 0
      ? Math.round(prefs.storageQuotaGb * ONE_GB_BYTES)
      : null;

  const freeAllowanceGbMonth =
    adminThresholdBytes !== null
      ? adminThresholdBytes / ONE_GB_BYTES
      : r2Raw?.freeAllowanceGbMonth ?? 10;
  const freeTierAllowanceBytes =
    adminThresholdBytes ?? r2Raw?.freeTierAllowanceBytes ?? Math.round(freeAllowanceGbMonth * ONE_GB_BYTES);
  const allowanceSource: 'cloudflare-free-tier' | 'server-env' | 'admin-threshold' | 'none' =
    adminThresholdBytes !== null
      ? 'admin-threshold'
      : r2Raw?.allowanceSource ?? 'cloudflare-free-tier';

  const r2TotalBytes = r2Raw?.totalStorageBytes ?? null;
  const freeTierAllowanceRemainingBytes =
    freeTierAllowanceBytes !== null && r2TotalBytes !== null
      ? Math.max(0, freeTierAllowanceBytes - r2TotalBytes)
      : null;
  const freeTierUsagePercent =
    freeTierAllowanceBytes !== null && freeTierAllowanceBytes > 0 && r2TotalBytes !== null
      ? Math.min(100, (r2TotalBytes / freeTierAllowanceBytes) * 100)
      : null;

  const estimatedGbMonthUsed = r2Raw?.estimatedGbMonthUsed ?? null;
  const estimatedRemainingGbMonth =
    estimatedGbMonthUsed !== null
      ? Math.max(0, freeAllowanceGbMonth - estimatedGbMonthUsed)
      : null;
  const gbMonthUsagePercent =
    estimatedGbMonthUsed !== null && freeAllowanceGbMonth > 0
      ? Math.min(100, (estimatedGbMonthUsed / freeAllowanceGbMonth) * 100)
      : null;

  const r2AlertLevel = computeStorageAlertLevel(gbMonthUsagePercent ?? freeTierUsagePercent);

  // Cloudflare R2 Operations (Class A & Class B)
  const opsRaw = r2Raw?.operations;
  const classAFreeAllowance = opsRaw?.classAFreeAllowance ?? 1_000_000;
  const classBFreeAllowance = opsRaw?.classBFreeAllowance ?? 10_000_000;
  const classACount = opsRaw?.classACount ?? null;
  const classBCount = opsRaw?.classBCount ?? null;
  const classARemaining =
    classACount !== null ? Math.max(0, classAFreeAllowance - classACount) : null;
  const classBRemaining =
    classBCount !== null ? Math.max(0, classBFreeAllowance - classBCount) : null;
  const classAUsagePercent =
    classACount !== null && classAFreeAllowance > 0
      ? Math.min(100, (classACount / classAFreeAllowance) * 100)
      : null;
  const classBUsagePercent =
    classBCount !== null && classBFreeAllowance > 0
      ? Math.min(100, (classBCount / classBFreeAllowance) * 100)
      : null;

  // Supabase Storage
  const storageQuotaBytes = infra?.storageQuotaBytes ?? null;
  const storageRemainingBytes =
    storageQuotaBytes !== null && storageUsedBytes !== null
      ? Math.max(0, storageQuotaBytes - storageUsedBytes)
      : null;
  const storageUsagePercent =
    storageQuotaBytes !== null && storageQuotaBytes > 0 && storageUsedBytes !== null
      ? Math.min(100, (storageUsedBytes / storageQuotaBytes) * 100)
      : null;
  const storageAlertLevel = computeStorageAlertLevel(storageUsagePercent);

  // Supabase Network / Egress
  const netRaw = infra?.network;
  const egressQuotaBytes = netRaw?.egressQuotaBytes ?? null;
  const totalEgressBytes = netRaw?.totalEgressBytes ?? null;
  const remainingEgressBytes =
    egressQuotaBytes !== null && totalEgressBytes !== null
      ? Math.max(0, egressQuotaBytes - totalEgressBytes)
      : null;
  const egressUsagePercent =
    egressQuotaBytes !== null && egressQuotaBytes > 0 && totalEgressBytes !== null
      ? Math.min(100, (totalEgressBytes / egressQuotaBytes) * 100)
      : null;

  // Build alerts ONLY when verified quota/capacity exists and threshold >= 70%
  const alerts: StorageAlertNotice[] = [];
  if (
    dbUsagePercent !== null &&
    (dbAlertLevel === 'warning' || dbAlertLevel === 'high' || dbAlertLevel === 'critical')
  ) {
    alerts.push({
      id: 'alert-supabase-db',
      source: 'supabase-db',
      level: dbAlertLevel,
      title:
        dbAlertLevel === 'critical'
          ? '95% Critical Usage Warning — Supabase Database'
          : dbAlertLevel === 'high'
          ? '85% High Usage Warning — Supabase Database'
          : '70% Usage Warning — Supabase Database',
      message: `PostgreSQL database / disk usage has reached ${dbUsagePercent.toFixed(1)}% of verified allocated disk capacity.`,
      usagePercent: dbUsagePercent,
    });
  }
  const r2PctForAlert = gbMonthUsagePercent ?? freeTierUsagePercent;
  if (
    r2PctForAlert !== null &&
    (r2AlertLevel === 'warning' || r2AlertLevel === 'high' || r2AlertLevel === 'critical')
  ) {
    alerts.push({
      id: 'alert-cloudflare-r2',
      source: 'cloudflare-r2',
      level: r2AlertLevel,
      title:
        r2AlertLevel === 'critical'
          ? '95% Critical Allowance Warning — Cloudflare R2'
          : r2AlertLevel === 'high'
          ? '85% High Allowance Warning — Cloudflare R2'
          : '70% Allowance Warning — Cloudflare R2',
      message: `Cloudflare R2 storage has reached ${r2PctForAlert.toFixed(1)}% of the configured ${allowanceSource === 'admin-threshold' ? 'alert threshold' : 'monthly free-tier allowance'}.`,
      usagePercent: r2PctForAlert,
    });
  }
  if (
    storageUsagePercent !== null &&
    (storageAlertLevel === 'warning' ||
      storageAlertLevel === 'high' ||
      storageAlertLevel === 'critical')
  ) {
    alerts.push({
      id: 'alert-supabase-storage',
      source: 'supabase-storage',
      level: storageAlertLevel,
      title:
        storageAlertLevel === 'critical'
          ? '95% Critical Usage Warning — Supabase Storage'
          : storageAlertLevel === 'high'
          ? '85% High Usage Warning — Supabase Storage'
          : '70% Usage Warning — Supabase Storage',
      message: `Supabase Storage buckets have reached ${storageUsagePercent.toFixed(1)}% of configured plan quota.`,
      usagePercent: storageUsagePercent,
    });
  }

  return {
    lastUpdatedAt,
    supabaseDatabase: {
      available: dbAvailable,
      databaseName: dbName,
      usedBytes: dbUsedBytes,
      allocatedDiskBytes,
      remainingDiskBytes,
      usagePercent: dbUsagePercent,
      growthBytes: dbGrowthBytes,
      growthPercent: dbGrowthPercent,
      growthPeriodLabel: dbGrowthPeriodLabel,
      history: dbHistory,
      diskSource: infra?.diskSource ?? 'unavailable',
      diskType: infra?.diskType ?? null,
      diskFsTotalBytes: infra?.diskFsTotalBytes ?? null,
      diskFsUsedBytes: infra?.diskFsUsedBytes ?? null,
      diskFsFreeBytes: infra?.diskFsFreeBytes ?? null,
      diskFsUsedPercent: infra?.diskFsUsedPercent ?? null,
      diskMeasuredAt: infra?.diskMeasuredAt ?? null,
      dbMeasuredAt,
      alertLevel: dbAlertLevel,
      statusLabel: dbStatusLabel,
      topTables,
      unavailableReason: dbUnavailableReason,
      capacityUnavailableReason: infra?.capacityUnavailableReason ?? backendError,
    },
    supabaseStorage: {
      available: storageAvailable,
      usedBytes: storageUsedBytes,
      fileCount: storageFileCount,
      imageCount: storageImageCount,
      videoCount: storageVideoCount,
      otherFileCount: storageOtherFileCount,
      quotaBytes: storageQuotaBytes,
      remainingBytes: storageRemainingBytes,
      usagePercent: storageUsagePercent,
      quotaSource: infra?.storageQuotaSource ?? 'unavailable',
      alertLevel: storageAlertLevel,
      buckets: storageBuckets,
      measuredAt: storageMeasuredAt,
      unavailableReason: storageUnavailableReason,
      quotaUnavailableReason: infra?.storageQuotaUnavailableReason,
    },
    supabaseNetwork: {
      available: netRaw?.available ?? false,
      billingPeriodStart: netRaw?.billingPeriodStart ?? fallbackMonthStart,
      billingPeriodEnd: netRaw?.billingPeriodEnd ?? fallbackMonthEnd,
      totalEgressBytes,
      cachedEgressBytes: netRaw?.cachedEgressBytes ?? null,
      uncachedEgressBytes: netRaw?.uncachedEgressBytes ?? null,
      egressQuotaBytes,
      remainingEgressBytes,
      egressUsagePercent,
      egressQuotaSource: netRaw?.egressQuotaSource ?? 'unavailable',
      apiRequestsCount: netRaw?.apiRequestsCount ?? null,
      apiRequestsWindowLabel: netRaw?.apiRequestsWindowLabel ?? null,
      apiRequestsSeries: netRaw?.apiRequestsSeries ?? [],
      alertLevel: computeStorageAlertLevel(egressUsagePercent),
      unavailableReason: netRaw?.unavailableReason ?? backendError,
    },
    supabaseOther: {
      monthlyActiveUsers,
      mauSource,
      apiRequestsCount: netRaw?.apiRequestsCount ?? null,
      planName: infra?.planName ?? null,
      region: infra?.projectRegion ?? null,
      status: infra?.projectStatus ?? null,
      projectRef: infra?.projectRef ?? null,
      limitsNote:
        !infra?.allocatedDiskBytes && !infra?.storageQuotaBytes && !netRaw?.egressQuotaBytes
          ? 'Configure read-only SUPABASE_ACCESS_TOKEN or plan env limits on the server to display full plan quotas.'
          : undefined,
    },
    cloudflareR2: {
      available: r2Raw?.available ?? false,
      accountIdConfigured: r2Raw?.accountIdConfigured ?? false,
      activeBucketName: r2Raw?.activeBucketName || prefs.r2.bucketName,
      publicUrl: r2Raw?.publicUrl || prefs.r2.publicUrl,
      hasHardLimit: false,
      billingPeriodStart: r2Raw?.billingPeriodStart ?? fallbackMonthStart,
      billingPeriodEnd: r2Raw?.billingPeriodEnd ?? fallbackMonthEnd,
      elapsedMonthFraction: r2Raw?.elapsedMonthFraction ?? 0.1,
      totalStorageBytes: r2TotalBytes,
      payloadSizeBytes: r2Raw?.payloadSizeBytes ?? null,
      metadataSizeBytes: r2Raw?.metadataSizeBytes ?? null,
      objectCount: r2Raw?.objectCount ?? null,
      pendingUploadCount: r2Raw?.pendingUploadCount ?? null,
      videoCount: r2Raw?.videoCount ?? null,
      videoBytes: r2Raw?.videoBytes ?? null,
      imageCount: r2Raw?.imageCount ?? null,
      imageBytes: r2Raw?.imageBytes ?? null,
      thumbnailCount: r2Raw?.thumbnailCount ?? null,
      thumbnailBytes: r2Raw?.thumbnailBytes ?? null,
      profilePictureCount: r2Raw?.profilePictureCount ?? null,
      profilePictureBytes: r2Raw?.profilePictureBytes ?? null,
      otherImageCount: r2Raw?.otherImageCount ?? null,
      otherImageBytes: r2Raw?.otherImageBytes ?? null,
      otherCount: r2Raw?.otherCount ?? null,
      otherBytes: r2Raw?.otherBytes ?? null,
      uploadBandwidthBytes: r2Raw?.uploadBandwidthBytes ?? null,
      downloadBandwidthBytes: r2Raw?.downloadBandwidthBytes ?? null,
      bandwidthAvailable: r2Raw?.bandwidthAvailable ?? false,
      bandwidthUnavailableReason: r2Raw?.bandwidthUnavailableReason,
      bandwidthWindowStart: r2Raw?.bandwidthWindowStart ?? null,
      bandwidthWindowEnd: r2Raw?.bandwidthWindowEnd ?? null,
      metricsSource: r2Raw?.metricsSource ?? 'unavailable',
      metricsReportedAt: r2Raw?.metricsReportedAt ?? null,
      inventoryScannedAt: r2Raw?.inventoryScannedAt ?? null,
      inventoryTruncated: r2Raw?.inventoryTruncated ?? false,
      freeTierAllowanceBytes,
      freeTierAllowanceRemainingBytes,
      freeTierUsagePercent,
      estimatedGbMonthUsed,
      freeAllowanceGbMonth,
      estimatedRemainingGbMonth,
      gbMonthUsagePercent,
      gbMonthIsEstimated: r2Raw?.gbMonthIsEstimated ?? true,
      allowanceSource,
      alertLevel: r2AlertLevel,
      graphqlStatus: r2Raw?.graphqlStatus ?? 'unconfigured',
      graphqlError: r2Raw?.graphqlError,
      buckets: r2Raw?.buckets ?? [],
      monthlyStorageSeries: r2Raw?.monthlyStorageSeries ?? [],
      monthlyUploads: r2Raw?.monthlyUploads ?? {
        available: false,
        billingPeriodStart: fallbackMonthStart,
        billingPeriodEnd: fallbackMonthEnd,
        newObjectCount: null,
        videoCount: null,
        thumbnailCount: null,
        imageCount: null,
        otherCount: null,
        totalBytesUploaded: null,
        truncated: false,
        dailySeries: [],
        unavailableReason: backendError ?? 'Unable to retrieve monthly upload stats.',
      },
      operations: {
        available: opsRaw?.available ?? false,
        billingPeriodStart: opsRaw?.billingPeriodStart ?? fallbackMonthStart,
        billingPeriodEnd: opsRaw?.billingPeriodEnd ?? fallbackMonthEnd,
        classACount,
        classAFreeAllowance,
        classARemaining,
        classAUsagePercent,
        classAAlertLevel: computeStorageAlertLevel(classAUsagePercent),
        classBCount,
        classBFreeAllowance,
        classBRemaining,
        classBUsagePercent,
        classBAlertLevel: computeStorageAlertLevel(classBUsagePercent),
        readRequests: opsRaw?.readRequests ?? null,
        writeRequests: opsRaw?.writeRequests ?? null,
        deleteRequests: opsRaw?.deleteRequests ?? null,
        otherRequests: opsRaw?.otherRequests ?? null,
        dailySeries: opsRaw?.dailySeries ?? [],
        unavailableReason: opsRaw?.unavailableReason ?? backendError,
      },
      egress: r2Raw?.egress ?? {
        available: false,
        billingPeriodStart: fallbackMonthStart,
        billingPeriodEnd: fallbackMonthEnd,
        uploadIngressBytes: r2Raw?.uploadBandwidthBytes ?? null,
        downloadEgressBytes: r2Raw?.downloadBandwidthBytes ?? null,
        freeAllowanceLabel: 'Unlimited ($0 free egress on R2)',
        egressCostUsd: 0,
        billingModelNote:
          'Cloudflare R2 charges $0.00/GB for data egress on all plans, separate from Supabase egress.',
        unavailableReason: backendError,
      },
      unavailableReason: r2Raw?.unavailableReason ?? backendError,
    },
    alerts,
  };
}

export async function listBucketObjects(
  bucketOrPrefix: string,
  prefix = ''
): Promise<StorageObjectItem[]> {
  const effectivePrefix =
    prefix || (bucketOrPrefix && bucketOrPrefix !== 'all' && bucketOrPrefix !== 'root' ? `${bucketOrPrefix.replace(/^\/+|\/+$/g, '')}/` : '');
  const res = await listR2ObjectsFromBackend(effectivePrefix);
  if (bucketOrPrefix === 'root') {
    return res.objects.filter((o) => !o.path.includes('/'));
  }
  return res.objects;
}

export async function deleteStorageObject(_bucket: string, path: string): Promise<void> {
  await deleteR2Keys([path]);
}

export interface LegacyMediaCandidate {
  id: string;
  table: string;
  recordId: string;
  fieldType: 'video' | 'thumbnail' | 'avatar' | 'verification_doc';
  label: string;
  sourceUrl: string;
  legacyBucket: string | null;
  legacyPath: string | null;
  targetR2Key: string;
  ownerId: string;
}

export async function scanLegacyMediaForMigration(
  schema: SchemaInspectionResult
): Promise<LegacyMediaCandidate[]> {
  const supabase = getSupabaseClient();
  const prefs = getPreferences();
  const candidates: LegacyMediaCandidate[] = [];

  const toSafeExt = (url: string, fallback: string) => {
    const clean = url.split('?')[0];
    const ext = clean.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? '';
    return ext && ext.length <= 5 ? ext : fallback;
  };

  if (schema.videos) {
    const v = schema.videos;
    const { data } = await supabase.from(v.table).select('*').limit(1000);
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const id = String(row[v.idCol] ?? '');
      const ownerId = String(row[v.ownerIdCol] ?? 'shared');
      const caption = getStr(row, v.captionCol) || id;
      const vidUrl = getStr(row, v.videoUrlCol);
      const thumbUrl = getStr(row, v.thumbnailUrlCol);

      if (vidUrl && vidUrl.startsWith('http') && !isR2MediaUrl(vidUrl, prefs.r2.publicUrl)) {
        const supaLoc = inferStorageLocation(vidUrl, prefs.videoBucket);
        candidates.push({
          id: `${v.table}:${id}:video`,
          table: v.table,
          recordId: id,
          fieldType: 'video',
          label: `Video: ${caption}`,
          sourceUrl: vidUrl,
          legacyBucket: isSupabaseStorageUrl(vidUrl) ? supaLoc?.bucket ?? null : null,
          legacyPath: isSupabaseStorageUrl(vidUrl) ? supaLoc?.path ?? null : null,
          targetR2Key: `${prefs.r2.videosPrefix}/${ownerId}/${id}.${toSafeExt(vidUrl, 'mp4')}`,
          ownerId,
        });
      }

      if (thumbUrl && thumbUrl.startsWith('http') && !isR2MediaUrl(thumbUrl, prefs.r2.publicUrl)) {
        const supaLoc = inferStorageLocation(thumbUrl, prefs.thumbnailBucket);
        candidates.push({
          id: `${v.table}:${id}:thumbnail`,
          table: v.table,
          recordId: id,
          fieldType: 'thumbnail',
          label: `Thumbnail: ${caption}`,
          sourceUrl: thumbUrl,
          legacyBucket: isSupabaseStorageUrl(thumbUrl) ? supaLoc?.bucket ?? null : null,
          legacyPath: isSupabaseStorageUrl(thumbUrl) ? supaLoc?.path ?? null : null,
          targetR2Key: `${prefs.r2.thumbnailsPrefix}/${ownerId}/${id}_thumb.${toSafeExt(thumbUrl, 'jpg')}`,
          ownerId,
        });
      }
    }
  }

  if (schema.users) {
    const u = schema.users;
    const { data } = await supabase.from(u.table).select('*').limit(1000);
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const id = String(row[u.idCol] ?? '');
      const name = getStr(row, u.nameCol) || getStr(row, u.usernameCol) || id;
      const avatarUrl = getStr(row, u.avatarCol);
      if (avatarUrl && avatarUrl.startsWith('http') && !isR2MediaUrl(avatarUrl, prefs.r2.publicUrl)) {
        const supaLoc = inferStorageLocation(avatarUrl, prefs.avatarBucket);
        candidates.push({
          id: `${u.table}:${id}:avatar`,
          table: u.table,
          recordId: id,
          fieldType: 'avatar',
          label: `Avatar: ${name}`,
          sourceUrl: avatarUrl,
          legacyBucket: isSupabaseStorageUrl(avatarUrl) ? supaLoc?.bucket ?? null : null,
          legacyPath: isSupabaseStorageUrl(avatarUrl) ? supaLoc?.path ?? null : null,
          targetR2Key: `${prefs.r2.avatarsPrefix}/${id}/avatar.${toSafeExt(avatarUrl, 'jpg')}`,
          ownerId: id,
        });
      }
    }
  }

  if (schema.verifications && schema.verifications.documentUrlCol) {
    const vr = schema.verifications;
    const { data } = await supabase.from(vr.table).select('*').limit(500);
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const id = String(row[vr.idCol] ?? '');
      const uid = String(row[vr.userIdCol] ?? 'unknown');
      const docUrl = getStr(row, vr.documentUrlCol);
      if (docUrl && docUrl.startsWith('http') && !isR2MediaUrl(docUrl, prefs.r2.publicUrl)) {
        const supaLoc = inferStorageLocation(docUrl, 'verifications');
        candidates.push({
          id: `${vr.table}:${id}:doc`,
          table: vr.table,
          recordId: id,
          fieldType: 'verification_doc',
          label: `Verification Doc: ${uid}`,
          sourceUrl: docUrl,
          legacyBucket: isSupabaseStorageUrl(docUrl) ? supaLoc?.bucket ?? null : null,
          legacyPath: isSupabaseStorageUrl(docUrl) ? supaLoc?.path ?? null : null,
          targetR2Key: `${prefs.r2.mediaPrefix}/verifications/${uid}/${id}.${toSafeExt(docUrl, 'jpg')}`,
          ownerId: uid,
        });
      }
    }
  }

  return candidates;
}

export async function migrateLegacyMediaItem(
  schema: SchemaInspectionResult,
  item: LegacyMediaCandidate
): Promise<{
  r2Key: string;
  r2PublicUrl: string;
  sizeBytes: number;
  verified: boolean;
}> {
  const transferred = await migrateUrlViaBackendToR2({
    sourceUrl: item.sourceUrl,
    targetKey: item.targetR2Key,
    fallbackContentType: item.fieldType === 'video' ? 'video/mp4' : 'image/jpeg',
  });

  if (!transferred.verified || !transferred.publicUrl) {
    throw new Error('R2 upload verification failed. Database record was not modified.');
  }

  const supabase = getSupabaseClient();
  const payload: Record<string, unknown> = {};
  let idCol = 'id';

  if (item.fieldType === 'video' && schema.videos) {
    idCol = schema.videos.idCol;
    if (schema.videos.videoUrlCol) payload[schema.videos.videoUrlCol] = transferred.publicUrl;
    if (schema.videos.storagePathCol) payload[schema.videos.storagePathCol] = transferred.key;
    if (schema.videos.r2KeyCol) payload[schema.videos.r2KeyCol] = transferred.key;
    if (schema.videos.storageProviderCol) payload[schema.videos.storageProviderCol] = 'cloudflare-r2';
  } else if (item.fieldType === 'thumbnail' && schema.videos) {
    idCol = schema.videos.idCol;
    if (schema.videos.thumbnailUrlCol) payload[schema.videos.thumbnailUrlCol] = transferred.publicUrl;
    if (schema.videos.thumbnailPathCol) payload[schema.videos.thumbnailPathCol] = transferred.key;
    if (schema.videos.thumbnailKeyCol) payload[schema.videos.thumbnailKeyCol] = transferred.key;
  } else if (item.fieldType === 'avatar' && schema.users) {
    idCol = schema.users.idCol;
    if (schema.users.avatarCol) payload[schema.users.avatarCol] = transferred.publicUrl;
    if (schema.users.avatarKeyCol) payload[schema.users.avatarKeyCol] = transferred.key;
  } else if (item.fieldType === 'verification_doc' && schema.verifications?.documentUrlCol) {
    idCol = schema.verifications.idCol;
    payload[schema.verifications.documentUrlCol] = transferred.publicUrl;
  }

  if (Object.keys(payload).length === 0) {
    throw new Error('No compatible database columns found to update media URL.');
  }

  const { error } = await supabase.from(item.table).update(payload).eq(idCol, item.recordId);
  if (error) {
    await deleteR2Keys([transferred.key]).catch(() => undefined);
    throw new Error(`Database update failed after R2 transfer: ${error.message}`);
  }

  return {
    r2Key: transferred.key,
    r2PublicUrl: transferred.publicUrl,
    sizeBytes: transferred.sizeBytes,
    verified: true,
  };
}

export async function deleteLegacySupabaseSourceObject(bucket: string, path: string): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.storage.from(bucket).remove([path]);
  if (error) throw new Error(error.message);
}

// ---------------------------------------------------------------------------
// DASHBOARD & REALTIME ANALYTICS
// ---------------------------------------------------------------------------

function getDetectedUserActivityCols(schema: SchemaInspectionResult): string[] {
  const u = schema.users;
  if (!u) return [];
  const rawCols = schema.rawTables[u.table]?.columns ?? {};
  const existingKeys = new Set(Object.keys(rawCols).map((k) => k.toLowerCase()));
  const cols: string[] = [];
  if (u.lastActiveCol) cols.push(u.lastActiveCol);
  for (const cand of ACTIVITY_TIMESTAMP_COLS) {
    const matched = Object.keys(rawCols).find((k) => k.toLowerCase() === cand.toLowerCase());
    if (matched && !cols.includes(matched)) {
      cols.push(matched);
    } else if (!matched && existingKeys.size === 0 && cand === 'last_active_at' && !cols.includes(cand)) {
      cols.push(cand);
    }
  }
  return cols;
}

async function fetchPresenceTableLiveIds(
  schema: SchemaInspectionResult,
  cutoffIso: string
): Promise<string[]> {
  const tableName = schema.presenceTable ?? 'user_presence';
  const supabase = getSupabaseClient();
  const pTable = schema.rawTables[tableName];
  const colNames = pTable ? Object.keys(pTable.columns) : [];
  const findC = (cands: string[]) =>
    colNames.find((k) => cands.some((c) => c.toLowerCase() === k.toLowerCase()));

  const tsCol =
    findC([
      'last_seen_at',
      'last_active_at',
      'last_heartbeat_at',
      'last_online_at',
      'updated_at',
      'last_seen',
      'created_at',
    ]) ?? (colNames.length === 0 ? 'last_active_at' : undefined);
  const uidCol = findC(['user_id', 'profile_id', 'uid', 'id']) ?? 'user_id';
  const onlineCol =
    findC(['is_online', 'online']) ?? (colNames.length === 0 ? 'is_online' : undefined);

  if (!tsCol && !onlineCol) return [];

  let q = supabase.from(tableName).select('*').limit(1000);
  if (tsCol) {
    q = q.gte(tsCol, cutoffIso);
  } else if (onlineCol) {
    q = q.eq(onlineCol, true);
  }
  const { data, error } = await q;
  if (error || !data) return [];

  const cutoffMs = new Date(cutoffIso).getTime();
  const ids = new Set<string>();
  for (const row of data as unknown as Record<string, unknown>[]) {
    const onlineVal = onlineCol ? row[onlineCol] : undefined;
    if (onlineVal === false) continue;
    if (tsCol && typeof row[tsCol] === 'string') {
      const ms = new Date(row[tsCol] as string).getTime();
      if (!Number.isNaN(ms) && ms < cutoffMs) continue;
    }
    const uid =
      (row[uidCol] as string | undefined) ||
      (row.user_id as string | undefined) ||
      (row.profile_id as string | undefined) ||
      (row.id as string | undefined);
    if (typeof uid === 'string' && uid.trim()) {
      ids.add(uid.trim());
    }
  }
  return Array.from(ids);
}

async function fetchFallbackLiveUserIdsFromTable(
  schema: SchemaInspectionResult,
  cutoffIso: string
): Promise<string[]> {
  const u = schema.users;
  if (!u) return [];
  const activityCols = getDetectedUserActivityCols(schema);
  if (activityCols.length === 0) return [];
  const supabase = getSupabaseClient();
  const selectCols = Array.from(
    new Set([u.idCol, ...(u.onlineCol ? [u.onlineCol] : []), ...activityCols])
  ).join(',');
  const orExpr = activityCols.map((c) => `${c}.gte.${cutoffIso}`).join(',');
  const { data, error } = await supabase.from(u.table).select(selectCols).or(orExpr).limit(1000);
  if (error || !data) return [];
  const ids: string[] = [];
  for (const row of data as unknown as Record<string, unknown>[]) {
    const ts = extractLatestUserActivityTs(row, u.lastActiveCol);
    const rawOnline = u.onlineCol ? (row[u.onlineCol] as boolean | null | undefined) : undefined;
    if (isUserHeartbeatOnline(ts, rawOnline)) {
      const id = String(row[u.idCol] ?? '').trim();
      if (id) ids.push(id);
    }
  }
  return ids;
}

export async function fetchLiveUserIds(schema: SchemaInspectionResult): Promise<string[]> {
  const supabase = getSupabaseClient();
  const twoMinutesAgoIso = new Date(Date.now() - HEARTBEAT_ONLINE_WINDOW_MS).toISOString();
  const [{ data, error }, presenceTableIds] = await Promise.all([
    supabase.rpc('get_blade_activity_stats'),
    fetchPresenceTableLiveIds(schema, twoMinutesAgoIso),
  ]);

  const parsed = !error && data && typeof data === 'object'
    ? (data as { live_user_ids?: unknown })
    : null;

  if (parsed && Array.isArray(parsed.live_user_ids)) {
    const merged = new Set<string>([
      ...parsed.live_user_ids.map((id) => String(id)).filter(Boolean),
      ...presenceTableIds,
    ]);
    return Array.from(merged);
  }

  const fallbackIds = await fetchFallbackLiveUserIdsFromTable(schema, twoMinutesAgoIso);
  return Array.from(new Set<string>([...fallbackIds, ...presenceTableIds]));
}

export async function fetchDashboardMetrics(
  schema: SchemaInspectionResult
): Promise<DashboardMetrics> {
  const supabase = getSupabaseClient();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayIso = todayStart.toISOString();
  const twoMinutesAgoIso = new Date(Date.now() - HEARTBEAT_ONLINE_WINDOW_MS).toISOString();
  const sevenDaysAgoIso = new Date(Date.now() - 7 * 86400_000).toISOString();

  const u = schema.users;
  const v = schema.videos;
  const activityCols = getDetectedUserActivityCols(schema);

  // Query server-side live activity RPC if available (auto-expires >2min stale sessions)
  const activityRpcPromise = supabase.rpc('get_blade_activity_stats');

  const multiColCountQuery = (sinceIso: string) => {
    if (!u || activityCols.length === 0) return Promise.resolve({ count: null, error: null });
    const orExpr = activityCols.map((c) => `${c}.gte.${sinceIso}`).join(',');
    return supabase.from(u.table).select('*', { count: 'exact', head: true }).or(orExpr);
  };

  const [
    activityRpcRes,
    totalUsersRes,
    newUsersRes,
    activeTodayRes,
    activeUsers7dRes,
    verifiedUsersRes,
    blockedUsersRes,
    totalVideosRes,
    videosTodayRes,
    videoSumsRes,
    likesTableRes,
    commentsTableRes,
    followersTableRes,
    pendingVerifRes,
    storageStats,
    presenceTableIds,
  ] = await Promise.all([
    activityRpcPromise,
    u
      ? supabase.from(u.table).select('*', { count: 'exact', head: true })
      : Promise.resolve({ count: null, error: null }),
    u && u.createdAtCol
      ? supabase
          .from(u.table)
          .select('*', { count: 'exact', head: true })
          .gte(u.createdAtCol, todayIso)
      : Promise.resolve({ count: null, error: null }),
    multiColCountQuery(todayIso),
    multiColCountQuery(sevenDaysAgoIso),
    u && (u.verifiedCol || u.verificationStatusCol)
      ? u.verifiedCol
        ? supabase.from(u.table).select('*', { count: 'exact', head: true }).eq(u.verifiedCol, true)
        : supabase
            .from(u.table)
            .select('*', { count: 'exact', head: true })
            .eq(u.verificationStatusCol!, 'verified')
      : Promise.resolve({ count: null, error: null }),
    u && (u.statusCol || u.blockedCol)
      ? u.statusCol && u.blockedCol
        ? supabase
            .from(u.table)
            .select('*', { count: 'exact', head: true })
            .or(`${u.statusCol}.in.(blocked,banned),${u.blockedCol}.eq.true`)
        : u.statusCol
        ? supabase
            .from(u.table)
            .select('*', { count: 'exact', head: true })
            .in(u.statusCol, ['blocked', 'banned'])
        : supabase.from(u.table).select('*', { count: 'exact', head: true }).eq(u.blockedCol!, true)
      : Promise.resolve({ count: null, error: null }),
    v
      ? supabase.from(v.table).select('*', { count: 'exact', head: true })
      : Promise.resolve({ count: null, error: null }),
    v && v.createdAtCol
      ? supabase
          .from(v.table)
          .select('*', { count: 'exact', head: true })
          .gte(v.createdAtCol, todayIso)
      : Promise.resolve({ count: null, error: null }),
    v
      ? supabase
          .from(v.table)
          .select(
            [v.viewsCol, v.likesCol, v.commentsCol].filter(Boolean).join(',') || v.idCol
          )
          .limit(5000)
      : Promise.resolve({ data: null, error: null }),
    schema.likesTable
      ? supabase.from(schema.likesTable).select('*', { count: 'exact', head: true })
      : Promise.resolve({ count: null, error: null }),
    schema.comments
      ? supabase.from(schema.comments.table).select('*', { count: 'exact', head: true })
      : Promise.resolve({ count: null, error: null }),
    schema.followersTable
      ? supabase.from(schema.followersTable).select('*', { count: 'exact', head: true })
      : Promise.resolve({ count: null, error: null }),
    schema.verifications
      ? supabase
          .from(schema.verifications.table)
          .select('*', { count: 'exact', head: true })
          .eq(schema.verifications.statusCol, 'pending')
      : u && u.verificationStatusCol
      ? supabase
          .from(u.table)
          .select('*', { count: 'exact', head: true })
          .eq(u.verificationStatusCol, 'pending')
      : Promise.resolve({ count: null, error: null }),
    fetchStorageStats(),
    fetchPresenceTableLiveIds(schema, twoMinutesAgoIso),
  ]);

  let totalViews: number | null = null;
  let summedLikes = 0;
  let summedComments = 0;
  if (v && videoSumsRes && 'data' in videoSumsRes && Array.isArray(videoSumsRes.data)) {
    const rows = videoSumsRes.data as unknown as Record<string, unknown>[];
    if (v.viewsCol) {
      totalViews = rows.reduce((acc, r) => acc + getNum(r, v.viewsCol), 0);
    }
    if (v.likesCol) {
      summedLikes = rows.reduce((acc, r) => acc + getNum(r, v.likesCol), 0);
    }
    if (v.commentsCol) {
      summedComments = rows.reduce((acc, r) => acc + getNum(r, v.commentsCol), 0);
    }
  }

  let totalFollowers: number | null = followersTableRes.count ?? null;
  if (totalFollowers === null && u && u.followersCountCol) {
    const { data: fRows } = await supabase
      .from(u.table)
      .select(u.followersCountCol)
      .limit(5000);
    if (fRows) {
      totalFollowers = (fRows as unknown as Record<string, unknown>[]).reduce(
        (acc, r) => acc + getNum(r, u.followersCountCol),
        0
      );
    }
  }

  const rpcAct =
    !activityRpcRes.error && activityRpcRes.data && typeof activityRpcRes.data === 'object'
      ? (activityRpcRes.data as {
          total_users?: number;
          live_active_users?: number;
          live_user_ids?: unknown;
          live_sessions?: unknown;
          active_users_today?: number;
          active_users_7d?: number;
          offline_users?: number;
          new_users_today?: number;
        })
      : null;

  const hasRpcLiveIds = Boolean(rpcAct && Array.isArray(rpcAct.live_user_ids));
  const rpcLiveIds = hasRpcLiveIds
    ? (rpcAct!.live_user_ids as unknown[]).map((id) => String(id)).filter(Boolean)
    : [];

  // If v3+ RPC (returning live_user_ids) is not installed yet, also scan all detected activity timestamp columns
  const fallbackTableLiveIds = !hasRpcLiveIds
    ? await fetchFallbackLiveUserIdsFromTable(schema, twoMinutesAgoIso)
    : [];

  const mergedLiveIds = Array.from(
    new Set<string>([...rpcLiveIds, ...fallbackTableLiveIds, ...presenceTableIds])
  );

  const sessionMap = new Map<string, ActiveUserSession>();
  if (rpcAct && Array.isArray(rpcAct.live_sessions)) {
    for (const raw of rpcAct.live_sessions as Record<string, unknown>[]) {
      if (!raw || typeof raw !== 'object') continue;
      const uid = String(raw.user_id ?? '').trim();
      if (!uid || sessionMap.has(uid)) continue;
      const vid = String(raw.current_video_id ?? '').trim() || null;
      const st = String(raw.status ?? '').toLowerCase().trim();
      sessionMap.set(uid, {
        userId: uid,
        userName: String(raw.user_name ?? '').trim(),
        username: String(raw.username ?? '').trim(),
        avatarUrl: String(raw.avatar_url ?? '').trim(),
        currentVideoId: vid,
        currentVideoTitle: String(raw.current_video_title ?? '').trim() || null,
        sessionStartedAt:
          typeof raw.session_started_at === 'string' ? raw.session_started_at : null,
        lastActiveAt: typeof raw.last_active_at === 'string' ? raw.last_active_at : null,
        status: st === 'watching' || vid ? 'watching' : 'online',
        device: String(raw.device ?? '').trim(),
        platform: String(raw.platform ?? '').trim(),
      });
    }
  }

  // Enrich from presenceTable or fallback user rows if v5 live_sessions is absent or incomplete
  if (
    sessionMap.size < mergedLiveIds.length ||
    (!rpcAct?.live_sessions && (schema.presenceTable || mergedLiveIds.length > 0))
  ) {
    const extraSessions = await fetchLiveActiveSessions(schema, mergedLiveIds).catch(() => []);
    for (const s of extraSessions) {
      const existing = sessionMap.get(s.userId);
      if (!existing) {
        sessionMap.set(s.userId, s);
      } else {
        sessionMap.set(s.userId, {
          ...existing,
          currentVideoId: existing.currentVideoId ?? s.currentVideoId,
          currentVideoTitle: existing.currentVideoTitle ?? s.currentVideoTitle,
          sessionStartedAt: existing.sessionStartedAt ?? s.sessionStartedAt,
          device: existing.device || s.device,
          platform: existing.platform || s.platform,
          status:
            existing.currentVideoId || s.currentVideoId || s.status === 'watching'
              ? 'watching'
              : existing.status,
        });
      }
    }
  }

  const liveSessions = Array.from(sessionMap.values());

  const totalUsers = rpcAct?.total_users ?? totalUsersRes.count ?? null;
  const liveActiveUsers =
    totalUsers === null && !rpcAct && mergedLiveIds.length === 0
      ? null
      : hasRpcLiveIds
      ? mergedLiveIds.length
      : Math.max(rpcAct?.live_active_users ?? 0, mergedLiveIds.length);
  const activeUsersToday = Math.max(
    rpcAct?.active_users_today ?? 0,
    !activeTodayRes.error ? activeTodayRes.count ?? 0 : 0,
    mergedLiveIds.length
  );
  const activeUsers7d = Math.max(
    rpcAct?.active_users_7d ?? 0,
    !activeUsers7dRes.error ? activeUsers7dRes.count ?? 0 : 0,
    activeUsersToday
  );
  const offlineUsers =
    totalUsers !== null && liveActiveUsers !== null
      ? Math.max(0, totalUsers - liveActiveUsers)
      : rpcAct?.offline_users ?? null;
  const newUsersToday = rpcAct?.new_users_today ?? newUsersRes.count ?? null;

  return {
    totalUsers,
    liveActiveUsers,
    liveUserIds: mergedLiveIds,
    liveSessions,
    activeUsersToday: totalUsers !== null || activeUsersToday > 0 ? activeUsersToday : null,
    activeUsers7d: totalUsers !== null || activeUsers7d > 0 ? activeUsers7d : null,
    offlineUsers,
    newUsersToday,
    verifiedUsers: verifiedUsersRes.count ?? null,
    blockedUsers: blockedUsersRes.count ?? null,
    totalVideos: totalVideosRes.count ?? null,
    videosUploadedToday: videosTodayRes.count ?? null,
    totalViews,
    totalLikes: likesTableRes.count ?? (v?.likesCol ? summedLikes : null),
    totalComments: commentsTableRes.count ?? (v?.commentsCol ? summedComments : null),
    totalFollowers,
    pendingVerifications: pendingVerifRes.count ?? null,
    storage: storageStats,
  };
}

export async function fetchLiveActiveSessions(
  schema: SchemaInspectionResult,
  knownLiveUserIds: string[] = []
): Promise<ActiveUserSession[]> {
  const supabase = getSupabaseClient();
  const twoMinutesAgoIso = new Date(Date.now() - HEARTBEAT_ONLINE_WINDOW_MS).toISOString();
  const cutoffMs = new Date(twoMinutesAgoIso).getTime();

  const byUser = new Map<string, Partial<ActiveUserSession>>();

  if (schema.presenceTable) {
    const { data: presRows } = await supabase
      .from(schema.presenceTable)
      .select('*')
      .limit(500);
    if (presRows) {
      for (const r of presRows as unknown as Record<string, unknown>[]) {
        const isOnlineFlag =
          r.is_online !== false && r.online !== false && String(r.status ?? '').toLowerCase() !== 'offline';
        const tsStr =
          extractLatestUserActivityTs(r, 'last_active_at') ||
          (typeof r.updated_at === 'string' ? r.updated_at : null) ||
          (typeof r.created_at === 'string' ? r.created_at : null);
        const ms = tsStr ? new Date(tsStr).getTime() : NaN;
        if (!isOnlineFlag || Number.isNaN(ms) || ms < cutoffMs) continue;

        const uid = String(r.user_id || r.profile_id || r.uid || r.id || '').trim();
        if (!uid) continue;

        const prev = byUser.get(uid);
        const prevMs = prev?.lastActiveAt ? new Date(prev.lastActiveAt).getTime() : -Infinity;
        if (prev && prevMs >= ms) continue;

        const vid = String(r.current_video_id || r.video_id || r.watching_video_id || '').trim() || null;
        const vtitle = String(r.current_video_title || r.video_title || '').trim() || null;
        const st = String(r.status || '').toLowerCase().trim();
        byUser.set(uid, {
          userId: uid,
          currentVideoId: vid,
          currentVideoTitle: vtitle,
          sessionStartedAt:
            (typeof r.session_started_at === 'string' && r.session_started_at) ||
            (typeof r.started_at === 'string' && r.started_at) ||
            tsStr,
          lastActiveAt: tsStr,
          status: st === 'watching' || vid ? 'watching' : 'online',
          device: String(r.device || r.device_name || r.device_model || '').trim(),
          platform: String(r.platform || r.os || '').trim(),
        });
      }
    }
  }

  for (const uid of knownLiveUserIds) {
    if (uid && !byUser.has(uid)) {
      byUser.set(uid, {
        userId: uid,
        currentVideoId: null,
        currentVideoTitle: null,
        sessionStartedAt: null,
        lastActiveAt: null,
        status: 'online',
        device: '',
        platform: '',
      });
    }
  }

  const allUserIds = Array.from(byUser.keys());
  if (allUserIds.length === 0) return [];

  const userMap = new Map<string, AppUser>();
  if (schema.users) {
    const u = schema.users;
    const { data: uRows } = await supabase
      .from(u.table)
      .select('*')
      .in(u.idCol, allUserIds.slice(0, 200));
    if (uRows) {
      for (const ur of uRows as unknown as Record<string, unknown>[]) {
        const norm = normalizeUser(ur, u);
        userMap.set(norm.id, norm);
        if (typeof ur.user_id === 'string' && ur.user_id) {
          userMap.set(ur.user_id, norm);
        }
      }
    }
  }

  const videoIdsToResolve = Array.from(
    new Set(
      Array.from(byUser.values())
        .filter((s) => s.currentVideoId && !s.currentVideoTitle)
        .map((s) => s.currentVideoId!)
    )
  );
  const videoTitleMap = new Map<string, string>();
  if (schema.videos && videoIdsToResolve.length > 0) {
    const v = schema.videos;
    const { data: vRows } = await supabase
      .from(v.table)
      .select([v.idCol, v.captionCol].filter(Boolean).join(','))
      .in(v.idCol, videoIdsToResolve.slice(0, 200));
    if (vRows) {
      for (const vr of vRows as unknown as Record<string, unknown>[]) {
        const vid = String(vr[v.idCol] ?? '');
        const title = getStr(vr, v.captionCol);
        if (vid && title) videoTitleMap.set(vid, title);
      }
    }
  }

  const results: ActiveUserSession[] = [];
  for (const [uid, s] of byUser.entries()) {
    const user = userMap.get(uid);
    const vid = s.currentVideoId ?? null;
    const vtitle = s.currentVideoTitle ?? (vid ? videoTitleMap.get(vid) ?? null : null);
    results.push({
      userId: uid,
      userName: user?.name || user?.username || uid,
      username: user?.username || '',
      avatarUrl: user?.avatarUrl || '',
      currentVideoId: vid,
      currentVideoTitle: vtitle,
      sessionStartedAt: s.sessionStartedAt ?? user?.lastActiveAt ?? null,
      lastActiveAt: s.lastActiveAt ?? user?.lastActiveAt ?? null,
      status: s.status === 'watching' || vid ? 'watching' : 'online',
      device: s.device ?? '',
      platform: s.platform ?? '',
    });
  }

  results.sort((a, b) => {
    const ams = a.lastActiveAt ? new Date(a.lastActiveAt).getTime() : 0;
    const bms = b.lastActiveAt ? new Date(b.lastActiveAt).getTime() : 0;
    return bms - ams;
  });

  return results;
}

export async function fetchAnalyticsTimeSeries(
  schema: SchemaInspectionResult,
  days = 14
): Promise<TimeSeriesPoint[]> {
  const supabase = getSupabaseClient();
  const startDate = new Date();
  startDate.setHours(0, 0, 0, 0);
  startDate.setDate(startDate.getDate() - (days - 1));
  const startIso = startDate.toISOString();

  const buckets = new Map<string, TimeSeriesPoint>();
  for (let i = 0; i < days; i++) {
    const d = new Date(startDate);
    d.setDate(d.getDate() + i);
    const key = d.toISOString().slice(0, 10);
    buckets.set(key, {
      date: key,
      label: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      users: 0,
      videos: 0,
      views: 0,
      engagement: 0,
      activeUsers: 0,
    });
  }

  const u = schema.users;
  const v = schema.videos;

  const [userRows, videoRows] = await Promise.all([
    u && u.createdAtCol
      ? supabase
          .from(u.table)
          .select([u.createdAtCol, u.lastActiveCol].filter(Boolean).join(','))
          .gte(u.createdAtCol, startIso)
          .limit(5000)
      : Promise.resolve({ data: null }),
    v && v.createdAtCol
      ? supabase
          .from(v.table)
          .select(
            [v.createdAtCol, v.viewsCol, v.likesCol, v.commentsCol].filter(Boolean).join(',')
          )
          .gte(v.createdAtCol, startIso)
          .limit(5000)
      : Promise.resolve({ data: null }),
  ]);

  if (u && u.createdAtCol && userRows.data) {
    for (const row of userRows.data as unknown as Record<string, unknown>[]) {
      const created = String(row[u.createdAtCol] ?? '').slice(0, 10);
      const bucket = buckets.get(created);
      if (bucket) bucket.users += 1;

      if (u.lastActiveCol && row[u.lastActiveCol]) {
        const activeDay = String(row[u.lastActiveCol]).slice(0, 10);
        const activeBucket = buckets.get(activeDay);
        if (activeBucket) activeBucket.activeUsers += 1;
      } else if (bucket) {
        bucket.activeUsers += 1;
      }
    }
  }

  if (v && v.createdAtCol && videoRows.data) {
    for (const row of videoRows.data as unknown as Record<string, unknown>[]) {
      const created = String(row[v.createdAtCol] ?? '').slice(0, 10);
      const bucket = buckets.get(created);
      if (bucket) {
        bucket.videos += 1;
        bucket.views += getNum(row, v.viewsCol);
        bucket.engagement += getNum(row, v.likesCol) + getNum(row, v.commentsCol);
      }
    }
  }

  return Array.from(buckets.values());
}

// ---------------------------------------------------------------------------
// USERS MANAGEMENT & USER DETAILS
// ---------------------------------------------------------------------------

export interface UsersQueryParams {
  page: number;
  pageSize: number;
  search: string;
  statusFilter: 'all' | 'active' | 'blocked' | 'suspended';
  verificationFilter: 'all' | 'verified' | 'pending' | 'unverified';
  activityFilter?: 'all' | 'online' | 'offline';
  liveUserIds?: string[];
  sortBy: 'created_at' | 'followers' | 'videos' | 'views' | 'name' | 'last_active';
  sortDir: 'asc' | 'desc';
}

export async function fetchUsersPage(
  schema: SchemaInspectionResult,
  params: UsersQueryParams
): Promise<{ users: AppUser[]; total: number }> {
  const m = schema.users;
  if (!m) {
    throw new Error('No users or profiles table detected in Supabase schema.');
  }
  const supabase = getSupabaseClient();
  let query = supabase.from(m.table).select('*', { count: 'exact' });

  const term = params.search.trim();
  if (term) {
    const safeTerm = term.replace(/[,()]/g, ' ');
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(safeTerm);
    const searchCols = [m.nameCol, m.usernameCol, m.emailCol, m.phoneCol].filter(
      Boolean
    ) as string[];
    const orParts = searchCols.map((c) => `${c}.ilike.%${safeTerm}%`);
    if (isUuid) {
      orParts.push(`${m.idCol}.eq.${safeTerm}`);
    }
    if (orParts.length > 0) {
      query = query.or(orParts.join(','));
    }
  }

  if (params.statusFilter !== 'all') {
    if (params.statusFilter === 'blocked') {
      if (m.statusCol && m.blockedCol) {
        query = query.or(`${m.statusCol}.in.(blocked,banned),${m.blockedCol}.eq.true`);
      } else if (m.blockedCol) {
        query = query.eq(m.blockedCol, true);
      } else if (m.statusCol) {
        query = query.in(m.statusCol, ['blocked', 'banned']);
      }
    } else if (params.statusFilter === 'active') {
      if (m.statusCol) query = query.or(`${m.statusCol}.eq.active,${m.statusCol}.is.null`);
      if (m.blockedCol) query = query.or(`${m.blockedCol}.is.null,${m.blockedCol}.eq.false`);
    } else if (m.statusCol) {
      query = query.eq(m.statusCol, params.statusFilter);
    }
  }

  if (params.verificationFilter !== 'all') {
    if (params.verificationFilter === 'verified') {
      if (m.verifiedCol && m.verificationStatusCol) {
        query = query.or(`${m.verifiedCol}.eq.true,${m.verificationStatusCol}.eq.verified`);
      } else if (m.verifiedCol) {
        query = query.eq(m.verifiedCol, true);
      } else if (m.verificationStatusCol) {
        query = query.eq(m.verificationStatusCol, 'verified');
      }
    } else if (m.verificationStatusCol) {
      query = query.eq(m.verificationStatusCol, params.verificationFilter);
    } else if (m.verifiedCol) {
      query = query.eq(m.verifiedCol, false);
    }
  }

  if (params.activityFilter === 'online' && params.liveUserIds !== undefined) {
    if (params.liveUserIds.length === 0) {
      return { users: [], total: 0 };
    }
  }

  const hasSeparateUserIdCol =
    Boolean(schema.rawTables[m.table]?.columns['user_id']) && m.idCol !== 'user_id';

  const applyActivityFilter = (
    q: typeof query,
    useOnlineCol: boolean,
    useLastActive: boolean
  ) => {
    if (!params.activityFilter || params.activityFilter === 'all') {
      return q;
    }
    if (params.liveUserIds !== undefined) {
      const ids = params.liveUserIds;
      if (params.activityFilter === 'online') {
        if (hasSeparateUserIdCol) {
          const list = ids.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
          return q.or(`${m.idCol}.in.(${list}),user_id.in.(${list})`);
        }
        return q.in(m.idCol, ids);
      }
      if (params.activityFilter === 'offline') {
        if (ids.length === 0) return q;
        const list = `(${ids.map((id) => `"${id.replace(/"/g, '')}"`).join(',')})`;
        let next = q.not(m.idCol, 'in', list);
        if (hasSeparateUserIdCol) {
          next = next.not('user_id', 'in', list);
        }
        return next;
      }
    }

    if (!useLastActive || !m.lastActiveCol) {
      return q;
    }
    const twoMinutesAgoIso = new Date(Date.now() - HEARTBEAT_ONLINE_WINDOW_MS).toISOString();
    if (params.activityFilter === 'online') {
      let next = q.gte(m.lastActiveCol, twoMinutesAgoIso);
      if (useOnlineCol && m.onlineCol) {
        next = next.or(`${m.onlineCol}.is.null,${m.onlineCol}.eq.true`);
      }
      return next;
    }
    if (params.activityFilter === 'offline') {
      if (useOnlineCol && m.onlineCol) {
        return q.or(
          `${m.lastActiveCol}.is.null,${m.lastActiveCol}.lt.${twoMinutesAgoIso},${m.onlineCol}.eq.false`
        );
      }
      return q.or(`${m.lastActiveCol}.is.null,${m.lastActiveCol}.lt.${twoMinutesAgoIso}`);
    }
    return q;
  };

  let orderCol = m.createdAtCol || m.idCol;
  if (params.sortBy === 'followers' && m.followersCountCol) orderCol = m.followersCountCol;
  else if (params.sortBy === 'videos' && m.videosCountCol) orderCol = m.videosCountCol;
  else if (params.sortBy === 'views' && m.viewsCountCol) orderCol = m.viewsCountCol;
  else if (params.sortBy === 'last_active' && m.lastActiveCol) orderCol = m.lastActiveCol;
  else if (params.sortBy === 'name' && (m.nameCol || m.usernameCol))
    orderCol = m.nameCol || m.usernameCol || m.idCol;

  const from = (params.page - 1) * params.pageSize;
  const to = from + params.pageSize - 1;

  let { data, count, error } = await applyActivityFilter(query, true, true)
    .order(orderCol, { ascending: params.sortDir === 'asc' })
    .range(from, to);

  if (
    error &&
    (error.message.toLowerCase().includes('does not exist') ||
      error.message.toLowerCase().includes('schema cache') ||
      error.code === 'PGRST204' ||
      error.code === '42703')
  ) {
    if (params.activityFilter === 'online') {
      // Retry without onlineCol first; if lastActiveCol itself is missing, 0 online users
      const retryNoOnline = await applyActivityFilter(query, false, true)
        .order(m.createdAtCol || m.idCol, { ascending: params.sortDir === 'asc' })
        .range(from, to);
      if (!retryNoOnline.error) {
        data = retryNoOnline.data;
        count = retryNoOnline.count;
        error = null;
      } else {
        return { users: [], total: 0 };
      }
    } else {
      const retryNoActivity = await applyActivityFilter(query, false, false)
        .order(m.createdAtCol || m.idCol, { ascending: params.sortDir === 'asc' })
        .range(from, to);
      data = retryNoActivity.data;
      count = retryNoActivity.count;
      error = retryNoActivity.error;
    }
  }
  if (error) throw new Error(error.message);

  const users = ((data ?? []) as Record<string, unknown>[]).map((r) => normalizeUser(r, m));

  // Enrich real video counts & views per user from videos table if needed
  if (schema.videos && users.length > 0) {
    const v = schema.videos;
    const ids = users.map((u) => u.id);
    const { data: videoRows } = await supabase
      .from(v.table)
      .select([v.ownerIdCol, v.viewsCol, v.statusCol].filter(Boolean).join(','))
      .in(v.ownerIdCol, ids);

    if (videoRows) {
      const countMap = new Map<string, { cnt: number; views: number }>();
      for (const vr of videoRows as unknown as Record<string, unknown>[]) {
        const oid = String(vr[v.ownerIdCol] ?? '');
        const st = v.statusCol ? String(vr[v.statusCol] ?? '').toLowerCase() : 'published';
        if (st === 'deleted') continue;
        const curr = countMap.get(oid) ?? { cnt: 0, views: 0 };
        curr.cnt += 1;
        curr.views += getNum(vr, v.viewsCol);
        countMap.set(oid, curr);
      }
      for (const user of users) {
        const stats = countMap.get(user.id);
        if (stats) {
          user.videoCount = stats.cnt;
          if (!m.viewsCountCol || user.totalViews === 0) {
            user.totalViews = stats.views;
          }
        }
      }
    }
  }

  return { users, total: count ?? users.length };
}

export async function searchUsersMinimal(
  schema: SchemaInspectionResult,
  search: string
): Promise<AppUser[]> {
  const m = schema.users;
  if (!m) return [];
  const supabase = getSupabaseClient();
  let query = supabase.from(m.table).select('*').limit(30);
  const term = search.trim();
  if (term) {
    const cols = [m.nameCol, m.usernameCol, m.emailCol].filter(Boolean) as string[];
    if (cols.length > 0) {
      const safe = term.replace(/[,()]/g, ' ');
      query = query.or(cols.map((c) => `${c}.ilike.%${safe}%`).join(','));
    }
  }
  if (m.createdAtCol) query = query.order(m.createdAtCol, { ascending: false });
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => normalizeUser(r, m));
}

export async function fetchUserDetails(
  schema: SchemaInspectionResult,
  userId: string
): Promise<{ user: AppUser; videos: VideoRecord[] }> {
  const m = schema.users;
  if (!m) throw new Error('Users table not detected.');
  const supabase = getSupabaseClient();

  const { data: userRow, error: userErr } = await supabase
    .from(m.table)
    .select('*')
    .eq(m.idCol, userId)
    .single();

  if (userErr || !userRow) {
    throw new Error(userErr?.message || 'User record not found.');
  }

  const user = normalizeUser(userRow as Record<string, unknown>, m);
  let videos: VideoRecord[] = [];

  if (schema.videos) {
    const v = schema.videos;
    let vQuery = supabase.from(v.table).select('*').eq(v.ownerIdCol, userId);
    if (v.createdAtCol) vQuery = vQuery.order(v.createdAtCol, { ascending: false });
    const { data: videoRows, error: vidErr } = await vQuery;
    if (vidErr) throw new Error(vidErr.message);

    const categories = await fetchCategories(schema).catch(() => []);
    const catMap = new Map(categories.map((c) => [c.id, c]));
    const ownerMap = new Map([[user.id, user]]);

    videos = ((videoRows ?? []) as Record<string, unknown>[]).map((r) =>
      normalizeVideo(r, v, ownerMap, catMap)
    );

    user.videoCount = videos.filter((vid) => vid.status !== 'deleted').length;
    user.totalViews = videos.reduce((acc, vid) => acc + vid.viewsCount, 0);
    user.totalLikes = videos.reduce((acc, vid) => acc + vid.likesCount, 0);
    user.totalComments = videos.reduce((acc, vid) => acc + vid.commentsCount, 0);
  }

  return { user, videos };
}

export async function updateUserProfileFields(
  schema: SchemaInspectionResult,
  userId: string,
  updates: { name?: string; username?: string; bio?: string; phone?: string }
): Promise<void> {
  const m = schema.users;
  if (!m) throw new Error('Users table not detected.');
  const supabase = getSupabaseClient();
  const payload: Record<string, unknown> = {};
  if (m.nameCol && updates.name !== undefined) payload[m.nameCol] = updates.name.trim();
  if (m.usernameCol && updates.username !== undefined)
    payload[m.usernameCol] = updates.username.trim();
  if (m.bioCol && updates.bio !== undefined) payload[m.bioCol] = updates.bio.trim();
  if (m.phoneCol && updates.phone !== undefined) payload[m.phoneCol] = updates.phone.trim();

  if (Object.keys(payload).length === 0) {
    throw new Error('No editable columns available on this user table.');
  }

  const { error } = await supabase.from(m.table).update(payload).eq(m.idCol, userId);
  if (error) throw new Error(error.message);
}

export interface CreateAdminUserInput {
  fullName: string;
  username?: string;
  email: string;
  phone: string;
  avatarFile?: File | null;
  avatarUrl?: string;
  bio?: string;
  accountStatus: 'active' | 'blocked' | 'suspended';
  verificationStatus: 'unverified' | 'pending' | 'verified';
  password?: string;
}

export async function createAdminUser(
  schema: SchemaInspectionResult,
  input: CreateAdminUserInput
): Promise<AppUser> {
  const m = schema.users;
  if (!m) throw new Error('Users table not detected in Supabase schema.');

  const fullName = input.fullName.trim();
  const email = input.email.trim().toLowerCase();
  const phone = input.phone.trim();
  const username = (input.username ?? '').trim().replace(/^@+/, '').toLowerCase();
  const bio = (input.bio ?? '').trim();
  const password = (input.password ?? '').trim();

  if (!fullName) throw new Error('Full Name is required.');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Please enter a valid Email address.');
  }
  const phoneDigits = phone.replace(/\D/g, '');
  if (!phone || phoneDigits.length < 7) {
    throw new Error('Please enter a valid Phone Number (at least 7 digits).');
  }
  if (username && !/^[a-z0-9._-]{2,32}$/i.test(username)) {
    throw new Error('Username must be 2–32 characters (letters, numbers, ".", "_", or "-").');
  }
  if (password && password.length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }

  const supabase = getSupabaseClient();
  const prefs = getPreferences();

  // Pre-check duplicates in public users table before uploading any avatar
  if (m.emailCol) {
    const { data: dupEmail } = await supabase
      .from(m.table)
      .select(m.idCol)
      .ilike(m.emailCol, email)
      .limit(1);
    if (dupEmail && dupEmail.length > 0) {
      throw new Error(`A user with email "${email}" already exists.`);
    }
  }
  if (m.usernameCol && username) {
    const { data: dupUser } = await supabase
      .from(m.table)
      .select(m.idCol)
      .ilike(m.usernameCol, username)
      .limit(1);
    if (dupUser && dupUser.length > 0) {
      throw new Error(`Username "@${username}" is already taken.`);
    }
  }
  if (m.phoneCol) {
    const { data: dupPhone } = await supabase
      .from(m.table)
      .select(`${m.idCol},${m.phoneCol}`)
      .limit(1000);
    if (dupPhone) {
      const normalizedTarget = phone.replace(/[^0-9+]/g, '');
      const hasDupPhone = (dupPhone as unknown as Record<string, unknown>[]).some((row) => {
        const existing = String(row[m.phoneCol!] ?? '').replace(/[^0-9+]/g, '');
        return existing !== '' && (existing === normalizedTarget || existing.replace(/\D/g, '') === phoneDigits);
      });
      if (hasDupPhone) {
        throw new Error(`A user with phone number "${phone}" already exists.`);
      }
    }
  }

  // Upload profile photo directly to Cloudflare R2 if a file was selected
  let finalAvatarUrl = (input.avatarUrl ?? '').trim();
  let uploadedAvatarR2Key = '';
  if (input.avatarFile) {
    const uploaded = await uploadFileToR2({
      file: input.avatarFile,
      fileName: input.avatarFile.name,
      contentType: input.avatarFile.type || 'image/jpeg',
      category: 'avatar',
      ownerOrSubfolder: username || 'admin-created',
    });
    uploadedAvatarR2Key = uploaded.key;
    finalAvatarUrl = uploaded.publicUrl;
  }

  const rollbackAvatar = async () => {
    if (uploadedAvatarR2Key) {
      await deleteR2Keys([uploadedAvatarR2Key]).catch(() => undefined);
    }
  };

  // Primary path: secure SECURITY DEFINER admin_create_user RPC (creates auth.users + public users row atomically)
  const { data: rpcData, error: rpcErr } = await supabase.rpc('admin_create_user', {
    p_full_name: fullName,
    p_email: email,
    p_phone: phone,
    p_username: username || null,
    p_avatar_url: finalAvatarUrl || null,
    p_bio: bio || null,
    p_status: input.accountStatus,
    p_verification_status: input.verificationStatus,
    p_password: password || null,
  });

  if (!rpcErr && rpcData && typeof rpcData === 'object') {
    const createdId = String((rpcData as { id?: string }).id ?? '');
    if (createdId && uploadedAvatarR2Key && m.avatarKeyCol) {
      await supabase
        .from(m.table)
        .update({ [m.avatarKeyCol]: uploadedAvatarR2Key })
        .eq(m.idCol, createdId)
        .then(() => undefined, () => undefined);
    }
    if (createdId) {
      const { data: row } = await supabase
        .from(m.table)
        .select('*')
        .eq(m.idCol, createdId)
        .maybeSingle();
      if (row) {
        return normalizeUser(row as Record<string, unknown>, m);
      }
    }
    return {
      id: createdId,
      name: fullName,
      username,
      email,
      phone,
      avatarUrl: finalAvatarUrl,
      bio,
      isVerified: input.verificationStatus === 'verified',
      verificationStatus: input.verificationStatus,
      accountStatus: input.accountStatus,
      followersCount: 0,
      followingCount: 0,
      videoCount: 0,
      totalViews: 0,
      totalLikes: 0,
      totalComments: 0,
      joinedAt: new Date().toISOString(),
      lastActiveAt: null,
      isOnline: false,
      raw: (rpcData as Record<string, unknown>) ?? {},
    };
  }

  const rpcMsg = rpcErr?.message.toLowerCase() ?? '';
  const isMissingRpc =
    rpcErr?.code === 'PGRST202' ||
    rpcErr?.code === '42883' ||
    rpcMsg.includes('could not find the function') ||
    rpcMsg.includes('does not exist');
  const isRpcVerifyCheckConstraint =
    rpcErr?.code === '23514' ||
    (rpcMsg.includes('check constraint') && rpcMsg.includes('verification_status'));

  if (!isMissingRpc && !isRpcVerifyCheckConstraint && rpcErr) {
    await rollbackAvatar();
    throw new Error(rpcErr.message);
  }

  // Fallback if SQL migration hasn't been updated yet: create Auth user via non-persisting client
  const config = getActiveSupabaseConfig();
  if (!config) {
    await rollbackAvatar();
    throw new Error('Supabase connection is not configured.');
  }
  const ephemeralClient = createClient(config.url, config.publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  const tempPassword =
    password || `Blade_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;

  const { data: signUpData, error: signUpErr } = await ephemeralClient.auth.signUp({
    email,
    password: tempPassword,
    options: {
      data: {
        full_name: fullName,
        name: fullName,
        username: username || email.split('@')[0],
        phone,
        avatar_url: finalAvatarUrl,
      },
    },
  });

  if (signUpErr || !signUpData.user) {
    await rollbackAvatar();
    throw new Error(
      signUpErr?.message ||
        'Failed to create user. Run the BLADE SQL Migration v9 in Settings to enable admin_create_user().'
    );
  }

  const newUid = signUpData.user.id;
  const basePayload: Record<string, unknown> = {
    [m.idCol]: newUid,
  };
  if (m.nameCol) basePayload[m.nameCol] = fullName;
  if (m.usernameCol && username) basePayload[m.usernameCol] = username;
  if (m.emailCol) basePayload[m.emailCol] = email;
  if (m.phoneCol) basePayload[m.phoneCol] = phone;
  if (m.avatarCol && finalAvatarUrl) basePayload[m.avatarCol] = finalAvatarUrl;
  if (m.avatarKeyCol && uploadedAvatarR2Key) basePayload[m.avatarKeyCol] = uploadedAvatarR2Key;
  if (m.bioCol && bio) basePayload[m.bioCol] = bio;
  if (m.statusCol) basePayload[m.statusCol] = input.accountStatus;
  if (m.blockedCol) basePayload[m.blockedCol] = input.accountStatus === 'blocked';
  if (m.suspendedCol) basePayload[m.suspendedCol] = input.accountStatus === 'suspended';
  if (m.verifiedCol) basePayload[m.verifiedCol] = input.verificationStatus === 'verified';

  const verifyCandidates: Array<string | null> = m.verificationStatusCol
    ? input.verificationStatus === 'verified'
      ? ['verified', 'approved', null]
      : input.verificationStatus === 'pending'
      ? ['pending', 'requested', null]
      : ['unverified', 'none', 'not_verified', null]
    : [null];

  let upsertedRow: Record<string, unknown> | null = null;
  let lastUpsertErr: { message: string; code?: string } | null = null;

  for (const candidate of verifyCandidates) {
    const attemptPayload = { ...basePayload };
    if (m.verificationStatusCol && candidate !== null) {
      attemptPayload[m.verificationStatusCol] = candidate;
    }

    const { data, error } = await supabase
      .from(m.table)
      .upsert(attemptPayload, { onConflict: m.idCol })
      .select('*')
      .single();

    if (!error && data) {
      upsertedRow = data as Record<string, unknown>;
      lastUpsertErr = null;
      break;
    }

    lastUpsertErr = error;
    const msg = error?.message.toLowerCase() ?? '';
    const isVerifyCheckErr =
      error?.code === '23514' ||
      (msg.includes('check constraint') && msg.includes('verification_status'));
    if (!isVerifyCheckErr) {
      break;
    }
  }

  if (lastUpsertErr || !upsertedRow) {
    await rollbackAvatar();
    throw new Error(
      `Auth user created (${email}), but profile upsert failed: ${lastUpsertErr?.message || 'Unknown error'}. Run SQL Migration v10 for atomic admin_create_user().`
    );
  }

  return normalizeUser(upsertedRow, m);
}

export async function updateUserAvatarViaR2(
  schema: SchemaInspectionResult,
  user: AppUser,
  file: File,
  onProgress?: (stage: string, pct: number) => void
): Promise<{ avatarUrl: string; r2Key: string }> {
  const m = schema.users;
  if (!m || !m.avatarCol) throw new Error('User avatar column not detected in schema.');

  const uploaded = await uploadFileToR2({
    file,
    fileName: file.name,
    contentType: file.type || 'image/jpeg',
    category: 'avatar',
    ownerOrSubfolder: user.id,
    onProgress,
  });

  const supabase = getSupabaseClient();
  const payload: Record<string, unknown> = {
    [m.avatarCol]: uploaded.publicUrl,
  };
  if (m.avatarKeyCol) {
    payload[m.avatarKeyCol] = uploaded.key;
  }

  const { error } = await supabase.from(m.table).update(payload).eq(m.idCol, user.id);
  if (error) {
    await deleteR2Keys([uploaded.key]).catch(() => undefined);
    throw new Error(`Failed to save profile photo URL: ${error.message}`);
  }

  // Safely clean up old R2 avatar only after DB update succeeds
  const oldKey =
    (m.avatarKeyCol ? getStr(user.raw, m.avatarKeyCol) : '') ||
    inferR2KeyFromUrlOrPath(user.avatarUrl);
  if (oldKey && oldKey !== uploaded.key) {
    await deleteR2Keys([oldKey]).catch(() => undefined);
  }

  return { avatarUrl: uploaded.publicUrl, r2Key: uploaded.key };
}

export async function updateUserAccountStatus(
  schema: SchemaInspectionResult,
  userId: string,
  status: AccountStatus
): Promise<void> {
  const m = schema.users;
  if (!m) throw new Error('Users table not detected.');
  const supabase = getSupabaseClient();

  if (status === 'active' || status === 'blocked' || status === 'suspended') {
    const { error: rpcErr } = await supabase.rpc('admin_set_user_status', {
      p_user_id: userId,
      p_status: status,
    });
    if (!rpcErr) return;
    const msg = rpcErr.message.toLowerCase();
    const isMissingRpc =
      rpcErr.code === 'PGRST202' ||
      rpcErr.code === '42883' ||
      msg.includes('could not find the function') ||
      msg.includes('does not exist');
    if (!isMissingRpc) {
      throw new Error(rpcErr.message);
    }
  }

  const payload: Record<string, unknown> = {};
  if (m.statusCol) payload[m.statusCol] = status;
  if (m.blockedCol) payload[m.blockedCol] = status === 'blocked';
  if (m.suspendedCol) payload[m.suspendedCol] = status === 'suspended';

  if (Object.keys(payload).length === 0) {
    throw new Error(
      `Column "${m.table}.status" or "is_blocked" not found. Run the SQL migration to add account status columns.`
    );
  }

  const workingPayload = { ...payload };
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await supabase
      .from(m.table)
      .update(workingPayload)
      .eq(m.idCol, userId)
      .select(m.idCol);

    if (!error) {
      if (!data || data.length === 0) {
        throw new Error(
          `User status update was blocked by Supabase RLS (0 rows updated). Run the BLADE SQL Migration in Settings.`
        );
      }
      return;
    }

    const lower = error.message.toLowerCase();
    const removedKey = Object.keys(workingPayload).find(
      (col) =>
        lower.includes(`'${col.toLowerCase()}'`) ||
        lower.includes(`"${col.toLowerCase()}"`) ||
        (lower.includes('check constraint') && col === m.statusCol)
    );
    if (removedKey && Object.keys(workingPayload).length > 1) {
      delete workingPayload[removedKey];
      continue;
    }
    throw new Error(error.message);
  }
}

function getVerificationStatusCandidates(nextState: VerificationState): string[] {
  if (nextState === 'verified') return ['verified', 'approved'];
  if (nextState === 'pending') return ['pending', 'requested', 'submitted'];
  if (nextState === 'rejected') return ['rejected', 'declined', 'none', 'unverified'];
  if (nextState === 'revoked') return ['revoked', 'unverified', 'none', 'rejected', 'not_verified'];
  return ['unverified', 'none', 'not_verified'];
}

export async function updateUserVerification(
  schema: SchemaInspectionResult,
  userId: string,
  nextState: VerificationState,
  requestId?: string,
  note?: string
): Promise<void> {
  const m = schema.users;
  if (!m) throw new Error('Users table not detected.');
  const supabase = getSupabaseClient();
  const candidates = getVerificationStatusCandidates(nextState);

  // Primary path: SECURITY DEFINER RPC updates both users table & verification_requests atomically
  const { error: rpcErr } = await supabase.rpc('admin_set_user_verification', {
    p_user_id: userId,
    p_status: nextState,
    p_request_id: requestId ?? null,
    p_note: note ?? null,
  });

  if (!rpcErr) {
    return;
  }

  const rpcMsg = rpcErr.message.toLowerCase();
  const isMissingRpc =
    rpcErr.code === 'PGRST202' ||
    rpcErr.code === '42883' ||
    rpcMsg.includes('could not find the function') ||
    rpcMsg.includes('does not exist');

  if (!isMissingRpc) {
    throw new Error(rpcErr.message);
  }

  if (m.verifiedCol || m.verificationStatusCol) {
    const statusCandidates: Array<string | null> = m.verificationStatusCol
      ? m.verifiedCol
        ? [...candidates, null]
        : candidates
      : [null];

    let updated = false;
    let lastUserErr: { message: string; code?: string } | null = null;

    for (const candidate of statusCandidates) {
      const userPayload: Record<string, unknown> = {};
      if (m.verifiedCol) userPayload[m.verifiedCol] = nextState === 'verified';
      if (m.verificationStatusCol && candidate !== null) {
        userPayload[m.verificationStatusCol] = candidate;
      }
      if (Object.keys(userPayload).length === 0) continue;

      const { data: uUpdated, error: uErr } = await supabase
        .from(m.table)
        .update(userPayload)
        .eq(m.idCol, userId)
        .select(m.idCol);

      if (!uErr) {
        if (!uUpdated || uUpdated.length === 0) {
          throw new Error(
            'User verification update was blocked by Supabase RLS (0 rows modified). Run BLADE SQL Migration v11 in Settings.'
          );
        }
        updated = true;
        lastUserErr = null;
        break;
      }

      lastUserErr = uErr;
      const lower = uErr.message.toLowerCase();
      if (uErr.code !== '23514' && !lower.includes('check constraint')) {
        break;
      }
    }

    if (!updated && lastUserErr) {
      throw new Error(lastUserErr.message);
    }
  }

  if (schema.verifications) {
    const vr = schema.verifications;
    const nowIso = new Date().toISOString();
    const baseVrPayload: Record<string, unknown> = {};
    if (vr.noteCol && note !== undefined) baseVrPayload[vr.noteCol] = note;
    if (vr.reviewedAtCol) baseVrPayload[vr.reviewedAtCol] = nowIso;

    // Prevent duplicate verification records by checking existing rows for this user_id
    const { data: existingRows, error: vrSelectErr } = await supabase
      .from(vr.table)
      .select(vr.idCol)
      .eq(vr.userIdCol, userId);

    if (vrSelectErr) {
      const msgLower = vrSelectErr.message.toLowerCase();
      if (vrSelectErr.code === '42501' || msgLower.includes('permission denied')) {
        throw new Error(
          `Permission denied for table "${vr.table}". Run BLADE SQL Migration v11 (Open SQL Migration) to grant table privileges and install admin_set_user_verification().`
        );
      }
      throw new Error(vrSelectErr.message);
    }

    const existingList = (existingRows ?? []) as unknown as Record<string, unknown>[];

    let lastVrErr: { message: string; code?: string } | null = null;
    for (const candidate of candidates) {
      const vrPayload: Record<string, unknown> = {
        ...baseVrPayload,
        [vr.statusCol]: candidate,
      };

      if (existingList.length > 0) {
        const keepId = requestId || String(existingList[0][vr.idCol]);
        const { error: upErr } = await supabase
          .from(vr.table)
          .update(vrPayload)
          .eq(vr.idCol, keepId);
        if (!upErr) {
          const duplicateIds = existingList
            .map((r) => String(r[vr.idCol]))
            .filter((id) => id !== keepId);
          if (duplicateIds.length > 0) {
            await supabase.from(vr.table).delete().in(vr.idCol, duplicateIds);
          }
          lastVrErr = null;
          break;
        }
        lastVrErr = upErr;
        if (upErr.code !== '23514' && !upErr.message.toLowerCase().includes('check constraint')) {
          break;
        }
      } else if (requestId) {
        const { error: rErr } = await supabase
          .from(vr.table)
          .update(vrPayload)
          .eq(vr.idCol, requestId);
        if (!rErr) {
          lastVrErr = null;
          break;
        }
        lastVrErr = rErr;
        if (rErr.code !== '23514' && !rErr.message.toLowerCase().includes('check constraint')) {
          break;
        }
      } else {
        const insertRow: Record<string, unknown> = {
          [vr.userIdCol]: userId,
          ...vrPayload,
        };
        const { error: insErr } = await supabase.from(vr.table).insert(insertRow);
        if (!insErr) {
          lastVrErr = null;
          break;
        }
        lastVrErr = insErr;
        if (insErr.code !== '23514' && !insErr.message.toLowerCase().includes('check constraint')) {
          break;
        }
      }
    }

    if (lastVrErr) {
      if (
        lastVrErr.code === '42501' ||
        lastVrErr.message.toLowerCase().includes('permission denied')
      ) {
        throw new Error(
          `Permission denied for table "${vr.table}". Run BLADE SQL Migration v11 (Open SQL Migration) to grant table privileges and install admin_set_user_verification().`
        );
      }
      throw new Error(lastVrErr.message);
    }
  }
}

async function cleanupDeletedUserStorage(params: {
  avatarUrl?: string | null;
  avatarR2Key?: string | null;
  videoAssets?: Array<{
    video_url?: string | null;
    storage_path?: string | null;
    r2_key?: string | null;
    thumbnail_url?: string | null;
    thumbnail_path?: string | null;
    thumbnail_key?: string | null;
  }>;
}): Promise<void> {
  const supabase = getSupabaseClient();
  const prefs = getPreferences();
  const r2KeysToDelete = new Set<string>();
  const legacySupabaseByBucket = new Map<string, Set<string>>();

  const queueMediaCleanup = (
    keyOrPath: string | null | undefined,
    url: string | null | undefined,
    defaultLegacyBucket: string
  ) => {
    const rawUrl = (url ?? '').trim();
    const rawKey = (keyOrPath ?? '').trim();

    if (rawUrl && isSupabaseStorageUrl(rawUrl)) {
      const loc = inferStorageLocation(rawUrl, defaultLegacyBucket);
      if (loc?.path) {
        if (!legacySupabaseByBucket.has(loc.bucket)) {
          legacySupabaseByBucket.set(loc.bucket, new Set());
        }
        legacySupabaseByBucket.get(loc.bucket)!.add(loc.path);
      }
      return;
    }

    const r2Key =
      inferR2KeyFromUrlOrPath(rawKey, prefs.r2.publicUrl) ||
      inferR2KeyFromUrlOrPath(rawUrl, prefs.r2.publicUrl);
    if (r2Key) {
      r2KeysToDelete.add(r2Key);
    }
  };

  queueMediaCleanup(params.avatarR2Key, params.avatarUrl, prefs.avatarBucket);
  for (const v of params.videoAssets ?? []) {
    queueMediaCleanup(v.r2_key || v.storage_path, v.video_url, prefs.videoBucket);
    queueMediaCleanup(v.thumbnail_key || v.thumbnail_path, v.thumbnail_url, prefs.thumbnailBucket);
  }

  if (r2KeysToDelete.size > 0) {
    await deleteR2Keys(Array.from(r2KeysToDelete)).catch(() => undefined);
  }

  for (const [bucket, paths] of legacySupabaseByBucket.entries()) {
    const list = Array.from(paths);
    if (list.length === 0) continue;
    await supabase.storage.from(bucket).remove(list).catch(() => undefined);
  }
}

export async function deleteUserSafely(
  schema: SchemaInspectionResult,
  userId: string
): Promise<{ mode: 'deleted' | 'soft_deleted'; deletedVideos: number }> {
  const m = schema.users;
  if (!m) throw new Error('Users table not detected.');
  const supabase = getSupabaseClient();
  const cleanId = userId.trim();
  if (!cleanId) throw new Error('User ID is required.');

  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (session?.user?.id === cleanId) {
    throw new Error('You cannot delete your own active administrator account.');
  }

  // Prevent deleting any active/registered BLADE administrator account
  const { data: adminCheck } = await supabase
    .from('blade_admins')
    .select('id,user_id')
    .eq('user_id', cleanId)
    .maybeSingle();
  if (adminCheck) {
    throw new Error(
      'Cannot delete a BLADE administrator account from User Management. Deactivate them in Admin Management first.'
    );
  }

  // Primary path: atomic SECURITY DEFINER admin_delete_user RPC (cleans public rows + auth.users + sessions)
  const { data: rpcData, error: rpcErr } = await supabase.rpc('admin_delete_user', {
    p_user_id: cleanId,
  });

  if (!rpcErr && rpcData && typeof rpcData === 'object') {
    const parsed = rpcData as {
      deleted_videos?: number;
      avatar_url?: string | null;
      avatar_r2_key?: string | null;
      video_assets?: Array<{
        video_url?: string | null;
        storage_path?: string | null;
        r2_key?: string | null;
        thumbnail_url?: string | null;
        thumbnail_path?: string | null;
        thumbnail_key?: string | null;
      }>;
    };
    await cleanupDeletedUserStorage({
      avatarUrl: parsed.avatar_url,
      avatarR2Key: parsed.avatar_r2_key,
      videoAssets: parsed.video_assets,
    });
    return {
      mode: 'deleted',
      deletedVideos: Number(parsed.deleted_videos ?? 0),
    };
  }

  const rpcMsg = rpcErr?.message.toLowerCase() ?? '';
  const isMissingRpc =
    rpcErr?.code === 'PGRST202' ||
    rpcErr?.code === '42883' ||
    rpcMsg.includes('could not find the function') ||
    rpcMsg.includes('does not exist');

  if (rpcErr && !isMissingRpc) {
    throw new Error(rpcErr.message);
  }

  // Fallback if SQL migration v7 hasn't been executed yet: collect media, delete dependent rows, then delete user
  let avatarUrl: string | null = null;
  const { data: existingUser } = await supabase
    .from(m.table)
    .select('*')
    .eq(m.idCol, cleanId)
    .maybeSingle();

  const rawUser = (existingUser ?? null) as Record<string, unknown> | null;
  const authUid =
    rawUser && typeof rawUser.user_id === 'string' && rawUser.user_id.trim()
      ? rawUser.user_id.trim()
      : cleanId;
  if (rawUser && m.avatarCol) {
    avatarUrl = getStr(rawUser, m.avatarCol) || null;
  }

  const videoAssets: Array<{
    video_url?: string | null;
    storage_path?: string | null;
    thumbnail_url?: string | null;
    thumbnail_path?: string | null;
  }> = [];

  if (schema.videos) {
    const v = schema.videos;
    const { data: userVideos } = await supabase
      .from(v.table)
      .select('*')
      .eq(v.ownerIdCol, cleanId);
    if (userVideos) {
      for (const vr of userVideos as Record<string, unknown>[]) {
        videoAssets.push({
          video_url: getStr(vr, v.videoUrlCol),
          storage_path: getStr(vr, v.storagePathCol),
          thumbnail_url: getStr(vr, v.thumbnailUrlCol),
          thumbnail_path: getStr(vr, v.thumbnailPathCol),
        });
      }
      if (schema.comments) {
        const vidIds = (userVideos as Record<string, unknown>[])
          .map((vr) => String(vr[v.idCol] ?? ''))
          .filter(Boolean);
        if (vidIds.length > 0) {
          await supabase
            .from(schema.comments.table)
            .delete()
            .in(schema.comments.videoIdCol, vidIds)
            .then(
              () => undefined,
              () => undefined
            );
        }
      }
      await supabase
        .from(v.table)
        .delete()
        .eq(v.ownerIdCol, cleanId)
        .then(
          () => undefined,
          () => undefined
        );
    }
  }

  if (schema.comments) {
    await supabase
      .from(schema.comments.table)
      .delete()
      .eq(schema.comments.userIdCol, cleanId)
      .then(
        () => undefined,
        () => undefined
      );
  }
  if (schema.verifications) {
    await supabase
      .from(schema.verifications.table)
      .delete()
      .eq(schema.verifications.userIdCol, cleanId)
      .then(
        () => undefined,
        () => undefined
      );
  }
  if (schema.presenceTable) {
    await supabase
      .from(schema.presenceTable)
      .delete()
      .eq('user_id', authUid)
      .then(
        () => undefined,
        () => undefined
      );
  }

  const { data: deletedRows, error } = await supabase
    .from(m.table)
    .delete()
    .eq(m.idCol, cleanId)
    .select(m.idCol);

  if (error) {
    throw new Error(
      `${error.message}. Run SQL Migration v7 (Open SQL Migration) to enable full cascade deletion via admin_delete_user().`
    );
  }
  if (!deletedRows || deletedRows.length === 0) {
    throw new Error(
      'User deletion was blocked by Supabase RLS or foreign keys (0 rows deleted). Run SQL Migration v7 to install admin_delete_user().'
    );
  }

  await cleanupDeletedUserStorage({ avatarUrl, videoAssets });

  return {
    mode: 'deleted',
    deletedVideos: videoAssets.length,
  };
}

export async function deleteUsersBulk(
  schema: SchemaInspectionResult,
  userIds: string[]
): Promise<{
  deletedCount: number;
  failed: Array<{ userId: string; reason: string }>;
}> {
  const uniqueIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
  let deletedCount = 0;
  const failed: Array<{ userId: string; reason: string }> = [];

  for (const id of uniqueIds) {
    try {
      await deleteUserSafely(schema, id);
      deletedCount += 1;
    } catch (err) {
      failed.push({
        userId: id,
        reason: err instanceof Error ? err.message : 'Deletion failed',
      });
    }
  }

  return { deletedCount, failed };
}

// ---------------------------------------------------------------------------
// VIDEOS MANAGEMENT & ADMIN VIDEO UPLOAD
// ---------------------------------------------------------------------------

export interface AdultModerationFlagEntry {
  flagged: boolean;
  classification?: ModerationClassification;
  scanStatus?: VideoScanStatus;
  scanError?: string | null;
  scannedByMode?: 'manual' | 'automatic' | null;
  attempts?: number;
  actionTaken?: ModerationActionTaken | string;
  autoBlocked?: boolean;
  quarantined?: boolean;
  reason: string;
  category: string;
  confidence: number | null;
  engine?: string;
  framesAnalyzed?: number | null;
  detectedLabels?: string[];
  scannedAt: string;
}

const ADULT_FLAGS_SETTINGS_KEY = 'adult_moderation_flags';
const ADULT_MODERATION_SETTINGS_KEY = 'adult_moderation_settings';
const ADULT_MODERATION_HISTORY_KEY = 'adult_moderation_history';

export const DEFAULT_MODERATION_POLICY_SETTINGS: ModerationPolicySettings = {
  autoScanOnUpload: true,
  autoBlockEnabled: true,
  adultConfidenceThreshold: 75,
  suspiciousConfidenceThreshold: 45,
  quarantineUncertain: true,
  framesPerVideo: 8,
  useGeminiFallback: false,
};

export function normalizeModerationPolicySettings(
  raw?: Partial<ModerationPolicySettings> | null
): ModerationPolicySettings {
  const adultRaw = Number(
    raw?.adultConfidenceThreshold ?? DEFAULT_MODERATION_POLICY_SETTINGS.adultConfidenceThreshold
  );
  const adultConfidenceThreshold = Number.isFinite(adultRaw)
    ? Math.max(40, Math.min(99, Math.round(adultRaw)))
    : DEFAULT_MODERATION_POLICY_SETTINGS.adultConfidenceThreshold;

  const suspRaw = Number(
    raw?.suspiciousConfidenceThreshold ??
      DEFAULT_MODERATION_POLICY_SETTINGS.suspiciousConfidenceThreshold
  );
  const suspiciousConfidenceThreshold = Number.isFinite(suspRaw)
    ? Math.max(20, Math.min(adultConfidenceThreshold - 5, Math.round(suspRaw)))
    : Math.min(
        adultConfidenceThreshold - 5,
        DEFAULT_MODERATION_POLICY_SETTINGS.suspiciousConfidenceThreshold
      );

  const framesRaw = Number(raw?.framesPerVideo ?? DEFAULT_MODERATION_POLICY_SETTINGS.framesPerVideo);
  const framesPerVideo = Number.isFinite(framesRaw)
    ? Math.max(2, Math.min(16, Math.round(framesRaw)))
    : DEFAULT_MODERATION_POLICY_SETTINGS.framesPerVideo;

  return {
    autoScanOnUpload:
      typeof raw?.autoScanOnUpload === 'boolean'
        ? raw.autoScanOnUpload
        : DEFAULT_MODERATION_POLICY_SETTINGS.autoScanOnUpload,
    autoBlockEnabled:
      typeof raw?.autoBlockEnabled === 'boolean'
        ? raw.autoBlockEnabled
        : DEFAULT_MODERATION_POLICY_SETTINGS.autoBlockEnabled,
    adultConfidenceThreshold,
    suspiciousConfidenceThreshold,
    quarantineUncertain:
      typeof raw?.quarantineUncertain === 'boolean'
        ? raw.quarantineUncertain
        : DEFAULT_MODERATION_POLICY_SETTINGS.quarantineUncertain,
    framesPerVideo,
    useGeminiFallback:
      typeof raw?.useGeminiFallback === 'boolean'
        ? raw.useGeminiFallback
        : DEFAULT_MODERATION_POLICY_SETTINGS.useGeminiFallback,
  };
}

export async function fetchModerationSettings(): Promise<ModerationPolicySettings> {
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('blade_settings')
      .select('value')
      .eq('key', ADULT_MODERATION_SETTINGS_KEY)
      .maybeSingle();
    if (error || !data?.value || typeof data.value !== 'object' || Array.isArray(data.value)) {
      return { ...DEFAULT_MODERATION_POLICY_SETTINGS };
    }
    return normalizeModerationPolicySettings(data.value as Partial<ModerationPolicySettings>);
  } catch {
    return { ...DEFAULT_MODERATION_POLICY_SETTINGS };
  }
}

export async function saveModerationSettings(
  next: ModerationPolicySettings
): Promise<ModerationPolicySettings> {
  const normalized = normalizeModerationPolicySettings(next);
  const supabase = getSupabaseClient();
  const { error } = await supabase.from('blade_settings').upsert(
    {
      key: ADULT_MODERATION_SETTINGS_KEY,
      value: normalized,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'key' }
  );
  if (error) {
    throw new Error(error.message);
  }
  return normalized;
}

async function loadAdultFlagsFallbackMap(): Promise<Record<string, AdultModerationFlagEntry>> {
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('blade_settings')
      .select('value')
      .eq('key', ADULT_FLAGS_SETTINGS_KEY)
      .maybeSingle();
    if (error || !data?.value || typeof data.value !== 'object' || Array.isArray(data.value)) {
      return {};
    }
    return data.value as Record<string, AdultModerationFlagEntry>;
  } catch {
    return {};
  }
}

async function saveAdultFlagsFallbackMap(
  map: Record<string, AdultModerationFlagEntry>
): Promise<void> {
  try {
    const supabase = getSupabaseClient();
    await supabase.from('blade_settings').upsert(
      {
        key: ADULT_FLAGS_SETTINGS_KEY,
        value: map,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  } catch {
    // Non-fatal fallback persistence
  }
}

async function appendFallbackModerationHistory(entry: {
  videoId: string;
  caption: string;
  classification: ModerationClassification;
  confidence: number | null;
  category: string;
  actionTaken: ModerationActionTaken | string;
  engine: string;
  framesAnalyzed: number | null;
  reason: string;
}): Promise<void> {
  try {
    const supabase = getSupabaseClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const { data } = await supabase
      .from('blade_settings')
      .select('value')
      .eq('key', ADULT_MODERATION_HISTORY_KEY)
      .maybeSingle();

    const current = Array.isArray(data?.value)
      ? (data.value as Array<Record<string, unknown>>)
      : [];

    const next = [
      {
        id: `${entry.videoId}-${Date.now()}`,
        videoId: entry.videoId,
        caption: entry.caption,
        classification: entry.classification,
        confidence: entry.confidence,
        category: entry.category,
        actionTaken: entry.actionTaken,
        engine: entry.engine,
        framesAnalyzed: entry.framesAnalyzed ?? 0,
        reason: entry.reason,
        actorId: session?.user?.id ?? null,
        createdAt: new Date().toISOString(),
      },
      ...current,
    ].slice(0, 250);

    await supabase.from('blade_settings').upsert(
      {
        key: ADULT_MODERATION_HISTORY_KEY,
        value: next,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  } catch {
    // Non-fatal fallback history write
  }
}

function mergeFallbackAdultFlag(
  video: VideoRecord,
  fallbackMap: Record<string, AdultModerationFlagEntry>
): VideoRecord {
  const entry = fallbackMap[video.id];
  if (!entry) return video;

  // Prefer native DB scan fields when they exist & are at least as recent
  const nativeScanIsNewerOrSame =
    Boolean(video.adultScannedAt) &&
    Boolean(video.moderationClassification && video.moderationClassification !== 'unscanned') &&
    (!entry.scannedAt || (video.adultScannedAt ?? '') >= entry.scannedAt);

  if (nativeScanIsNewerOrSame) {
    return {
      ...video,
      moderationEngine: entry.engine || video.moderationEngine,
      detectedLabels: entry.detectedLabels ?? video.detectedLabels,
      moderationFramesAnalyzed: entry.framesAnalyzed ?? video.moderationFramesAnalyzed,
      scannedByMode: entry.scannedByMode ?? video.scannedByMode,
    };
  }

  const derivedClassification: ModerationClassification =
    entry.classification ||
    (entry.flagged ? 'adult_content' : entry.scannedAt ? 'safe' : video.moderationClassification ?? 'unscanned');

  const derivedScanStatus: VideoScanStatus =
    entry.scanStatus ||
    (entry.autoBlocked || video.status === 'blocked'
      ? 'BLOCKED'
      : entry.flagged ||
          derivedClassification === 'adult_content' ||
          derivedClassification === 'suspicious' ||
          derivedClassification === 'pending_review'
        ? 'ADULT_DETECTED'
        : entry.scannedAt
          ? 'SAFE'
          : video.scanStatus ?? 'NOT_SCANNED');

  return {
    ...video,
    isAdultFlagged: Boolean(entry.flagged),
    adultFlagReason: entry.reason || video.adultFlagReason,
    adultFlagCategory: entry.category || video.adultFlagCategory,
    adultConfidence: entry.confidence ?? video.adultConfidence,
    adultScannedAt: entry.scannedAt || video.adultScannedAt,
    moderationClassification: derivedClassification,
    autoBlocked: entry.autoBlocked ?? video.autoBlocked,
    blockedReason: entry.autoBlocked ? entry.reason || video.blockedReason : video.blockedReason,
    moderationEngine: entry.engine || video.moderationEngine,
    detectedLabels: entry.detectedLabels ?? video.detectedLabels,
    moderationFramesAnalyzed: entry.framesAnalyzed ?? video.moderationFramesAnalyzed,
    scanStatus: derivedScanStatus,
    scanError: entry.scanError ?? video.scanError,
    scanAttempts: entry.attempts ?? video.scanAttempts,
    scannedByMode: entry.scannedByMode ?? video.scannedByMode,
  };
}

export interface VideosQueryParams {
  page: number;
  pageSize: number;
  search: string;
  statusFilter: 'all' | VideoStatus;
  visibilityFilter: 'all' | VideoVisibility;
  categoryFilter: string;
  adultFlaggedOnly?: boolean;
  classificationFilter?: 'all' | ModerationClassification;
  sortBy: 'created_at' | 'views' | 'likes' | 'comments';
  sortDir: 'asc' | 'desc';
}

export async function fetchVideosPage(
  schema: SchemaInspectionResult,
  params: VideosQueryParams
): Promise<{ videos: VideoRecord[]; total: number }> {
  const v = schema.videos;
  if (!v) throw new Error('No videos table detected in Supabase schema.');
  const supabase = getSupabaseClient();

  const knownCols = new Set(
    Object.keys(schema.rawTables[v.table]?.columns ?? {}).map((c) => c.toLowerCase())
  );
  const nativeAdultCol =
    v.isAdultFlaggedCol || (knownCols.has('is_adult_flagged') ? 'is_adult_flagged' : null);
  const fallbackMap = await loadAdultFlagsFallbackMap();
  const fallbackFlaggedIds = Object.entries(fallbackMap)
    .filter(([, entry]) => entry?.flagged === true)
    .map(([id]) => id);

  if (params.adultFlaggedOnly && !nativeAdultCol && fallbackFlaggedIds.length === 0) {
    return { videos: [], total: 0 };
  }

  const buildVideoQuery = (useModerationFlags: boolean, skipStatusCol = false) => {
    let query = supabase.from(v.table).select('*', { count: 'exact' });
    const statusCol = skipStatusCol ? null : v.statusCol;

    if (params.adultFlaggedOnly) {
      if (useModerationFlags && nativeAdultCol) {
        query = query.eq(nativeAdultCol, true);
      } else if (fallbackFlaggedIds.length > 0) {
        query = query.in(v.idCol, fallbackFlaggedIds);
      } else {
        // Force 0 results cleanly if column doesn't exist and no fallback IDs are flagged
        query = query.is(v.idCol, null);
      }
    }

    if (params.statusFilter !== 'all') {
      if (params.statusFilter === 'blocked') {
        if (useModerationFlags && statusCol && v.isBlockedCol) {
          query = query.or(`${statusCol}.eq.blocked,${v.isBlockedCol}.eq.true`);
        } else if (useModerationFlags && v.isBlockedCol) {
          query = query.eq(v.isBlockedCol, true);
        } else if (statusCol) {
          query = query.eq(statusCol, 'blocked');
        }
      } else if (params.statusFilter === 'hidden') {
        if (useModerationFlags && statusCol && v.isHiddenCol) {
          query = query.or(`${statusCol}.eq.hidden,${v.isHiddenCol}.eq.true`);
        } else if (useModerationFlags && v.isHiddenCol) {
          query = query.eq(v.isHiddenCol, true);
        } else if (statusCol) {
          query = query.eq(statusCol, 'hidden');
        }
      } else if (params.statusFilter === 'published') {
        if (statusCol) {
          query = query.or(
            `${statusCol}.in.(published,active,approved,public),${statusCol}.is.null`
          );
        }
        if (useModerationFlags && v.isHiddenCol) {
          query = query.or(`${v.isHiddenCol}.is.null,${v.isHiddenCol}.eq.false`);
        }
        if (useModerationFlags && v.isBlockedCol) {
          query = query.or(`${v.isBlockedCol}.is.null,${v.isBlockedCol}.eq.false`);
        }
      } else if (statusCol) {
        query = query.eq(statusCol, params.statusFilter);
      }
    }
    if (params.classificationFilter && params.classificationFilter !== 'all') {
      const classCol =
        v.moderationClassificationCol ||
        (knownCols.has('moderation_classification') ? 'moderation_classification' : null);
      if (useModerationFlags && classCol) {
        query = query.eq(classCol, params.classificationFilter);
      }
    }
    if (params.visibilityFilter !== 'all' && v.visibilityCol) {
      query = query.eq(v.visibilityCol, params.visibilityFilter);
    }
    if (params.categoryFilter !== 'all') {
      if (v.categoryIdCol) {
        query = query.eq(v.categoryIdCol, params.categoryFilter);
      } else if (v.categoryNameCol) {
        query = query.eq(v.categoryNameCol, params.categoryFilter);
      }
    }
    return query;
  };

  let matchingOwnerIds: string[] = [];
  const term = params.search.trim();
  if (term && schema.users && (schema.users.usernameCol || schema.users.nameCol)) {
    const safe = term.replace(/[,()]/g, ' ');
    const u = schema.users;
    const uCols = [u.usernameCol, u.nameCol].filter(Boolean) as string[];
    const { data: matchedOwners } = await supabase
      .from(u.table)
      .select(u.idCol)
      .or(uCols.map((c) => `${c}.ilike.%${safe}%`).join(','))
      .limit(50);
    if (matchedOwners) {
      matchingOwnerIds = (matchedOwners as unknown as Record<string, unknown>[]).map((r) =>
        String(r[u.idCol])
      );
    }
  }

  const finalizeVideoQuery = (q: ReturnType<typeof buildVideoQuery>) => {
    let query = q;
    if (term) {
      const safe = term.replace(/[,()]/g, ' ');
      const searchCols = [v.captionCol, v.descriptionCol, v.categoryNameCol].filter(
        Boolean
      ) as string[];
      const orParts = searchCols.map((c) => `${c}.ilike.%${safe}%`);
      if (matchingOwnerIds.length > 0) {
        orParts.push(`${v.ownerIdCol}.in.(${matchingOwnerIds.join(',')})`);
      }
      if (orParts.length > 0) {
        query = query.or(orParts.join(','));
      }
    }

    let orderCol = v.createdAtCol || v.idCol;
    if (params.sortBy === 'views' && v.viewsCol) orderCol = v.viewsCol;
    else if (params.sortBy === 'likes' && v.likesCol) orderCol = v.likesCol;
    else if (params.sortBy === 'comments' && v.commentsCol) orderCol = v.commentsCol;

    query = query.order(orderCol, { ascending: params.sortDir === 'asc' });

    const from = (params.page - 1) * params.pageSize;
    const to = from + params.pageSize - 1;
    return query.range(from, to);
  };

  let { data, count, error } = await finalizeVideoQuery(buildVideoQuery(true, false));
  if (error) {
    const errLower = error.message.toLowerCase();
    if (error.code === '22P02' || errLower.includes('invalid input value for enum')) {
      const retryEnum = await finalizeVideoQuery(buildVideoQuery(true, true));
      data = retryEnum.data;
      count = retryEnum.count;
      error = retryEnum.error;
    } else if (
      errLower.includes('does not exist') ||
      errLower.includes('schema cache') ||
      error.code === 'PGRST204' ||
      error.code === '42703'
    ) {
      const retry = await finalizeVideoQuery(buildVideoQuery(false, false));
      data = retry.data;
      count = retry.count;
      error = retry.error;
    }
  }
  if (error) throw new Error(error.message);

  const rows = (data ?? []) as Record<string, unknown>[];
  const ownerIds = Array.from(new Set(rows.map((r) => String(r[v.ownerIdCol] ?? '')).filter(Boolean)));

  const ownerMap = new Map<string, AppUser>();
  if (schema.users && ownerIds.length > 0) {
    const u = schema.users;
    const { data: ownerRows } = await supabase.from(u.table).select('*').in(u.idCol, ownerIds);
    if (ownerRows) {
      for (const orow of ownerRows as Record<string, unknown>[]) {
        const normalized = normalizeUser(orow, u);
        ownerMap.set(normalized.id, normalized);
      }
    }
  }

  const categories = await fetchCategories(schema).catch(() => []);
  const catMap = new Map(categories.map((c) => [c.id, c]));

  const videos = rows.map((r) => mergeFallbackAdultFlag(normalizeVideo(r, v, ownerMap, catMap), fallbackMap));
  return { videos, total: count ?? videos.length };
}

function isPgArrayColumnType(typeStr?: string): boolean {
  const t = (typeStr ?? '').toLowerCase().trim();
  return t === 'array' || t.includes('[]') || t.startsWith('_') || t.includes('array');
}

function formatHashtagsForColumn(
  schema: SchemaInspectionResult,
  table: string,
  col: string,
  hashtags: string[]
): string[] | string {
  const colType = schema.rawTables[table]?.columns[col]?.type;
  if (isPgArrayColumnType(colType)) {
    return hashtags;
  }
  if ((colType ?? '').toLowerCase().includes('text') || (colType ?? '').toLowerCase().includes('char')) {
    return hashtags.join(' ');
  }
  return hashtags;
}

export async function updateVideoRecord(
  schema: SchemaInspectionResult,
  videoId: string,
  updates: {
    caption?: string;
    description?: string;
    hashtags?: string[];
    categoryId?: string | null;
    categoryName?: string;
    status?: VideoStatus;
    visibility?: VideoVisibility;
  }
): Promise<void> {
  const v = schema.videos;
  if (!v) throw new Error('Videos table not detected.');
  const supabase = getSupabaseClient();

  let moderationHandledByRpc = false;

  // Fast path: server-verified SECURITY DEFINER RPC (handles status + is_hidden + is_blocked + RLS)
  if (updates.status !== undefined && updates.status !== 'deleted') {
    const { error: rpcErr } = await supabase.rpc('admin_set_video_moderation', {
      p_video_id: videoId,
      p_status: updates.status,
    });
    if (!rpcErr) {
      moderationHandledByRpc = true;
    } else {
      const msg = rpcErr.message.toLowerCase();
      const isMissingRpc =
        rpcErr.code === 'PGRST202' ||
        rpcErr.code === '42883' ||
        msg.includes('could not find the function') ||
        msg.includes('does not exist');
      if (!isMissingRpc) {
        throw new Error(rpcErr.message);
      }
    }
  }

  const payload: Record<string, unknown> = {};

  if (v.captionCol && updates.caption !== undefined) payload[v.captionCol] = updates.caption;
  if (v.descriptionCol && updates.description !== undefined)
    payload[v.descriptionCol] = updates.description;
  if (v.hashtagsCol && updates.hashtags !== undefined) {
    payload[v.hashtagsCol] = formatHashtagsForColumn(
      schema,
      v.table,
      v.hashtagsCol,
      updates.hashtags
    );
  }
  if (v.categoryIdCol && updates.categoryId !== undefined)
    payload[v.categoryIdCol] = updates.categoryId || null;
  if (v.categoryNameCol && updates.categoryName !== undefined)
    payload[v.categoryNameCol] = updates.categoryName;
  if (!moderationHandledByRpc && updates.status !== undefined) {
    const knownCols = new Set(
      Object.keys(schema.rawTables[v.table]?.columns ?? {}).map((c) => c.toLowerCase())
    );
    const isHiddenVal = updates.status === 'hidden';
    const isBlockedVal = updates.status === 'blocked';
    const isPublicVal = updates.status === 'published';

    if (v.statusCol) payload[v.statusCol] = updates.status;
    if (knownCols.has('moderation_status') && v.statusCol !== 'moderation_status') {
      payload.moderation_status = updates.status;
    }
    if (v.isHiddenCol) payload[v.isHiddenCol] = isHiddenVal;
    if (knownCols.has('hidden') && v.isHiddenCol !== 'hidden') payload.hidden = isHiddenVal;
    if (v.isBlockedCol) payload[v.isBlockedCol] = isBlockedVal;
    if (knownCols.has('blocked') && v.isBlockedCol !== 'blocked') payload.blocked = isBlockedVal;
    if (knownCols.has('is_active')) payload.is_active = isPublicVal;
    if (knownCols.has('is_visible')) payload.is_visible = isPublicVal;
    if (knownCols.has('is_published')) payload.is_published = isPublicVal;
    if (knownCols.has('is_public')) payload.is_public = isPublicVal;
  }
  if (v.visibilityCol && updates.visibility !== undefined)
    payload[v.visibilityCol] = updates.visibility;

  if (Object.keys(payload).length === 0) {
    if (moderationHandledByRpc) return;
    throw new Error('No matching video columns found to update.');
  }

  const workingPayload = { ...payload };

  for (let attempt = 0; attempt < 8; attempt++) {
    const { data, error } = await supabase
      .from(v.table)
      .update(workingPayload)
      .eq(v.idCol, videoId)
      .select(v.idCol);

    if (!error) {
      if (!data || data.length === 0) {
        throw new Error(
          'Video update was blocked by Supabase RLS (0 rows modified). Run the BLADE SQL Migration in Settings to grant admin moderation permissions.'
        );
      }
      return;
    }

    const lower = error.message.toLowerCase();

    if (
      v.hashtagsCol &&
      updates.hashtags !== undefined &&
      lower.includes('malformed array literal')
    ) {
      workingPayload[v.hashtagsCol] = updates.hashtags;
      continue;
    }

    const isConstraintOrEnum =
      error.code === '22P02' ||
      error.code === '23514' ||
      lower.includes('check constraint') ||
      lower.includes('invalid input value for enum');

    if (isConstraintOrEnum) {
      const statusLikeCol = Object.keys(workingPayload).find(
        (col) => col === v.statusCol || col === 'status' || col === 'moderation_status'
      );
      if (statusLikeCol && Object.keys(workingPayload).length > 1) {
        delete workingPayload[statusLikeCol];
        continue;
      }
    }

    // Strip missing column from schema cache (e.g. is_hidden / is_blocked not migrated yet)
    const missingOrInvalidCol = Object.keys(workingPayload).find(
      (col) =>
        lower.includes(`'${col.toLowerCase()}'`) ||
        lower.includes(`"${col.toLowerCase()}"`)
    );
    if (missingOrInvalidCol && Object.keys(workingPayload).length > 1) {
      delete workingPayload[missingOrInvalidCol];
      continue;
    }

    throw new Error(error.message);
  }
}

function inferStorageLocation(
  urlOrPath: string,
  defaultBucket: string
): { bucket: string; path: string } | null {
  if (!urlOrPath) return null;
  const trimmed = urlOrPath.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('http')) {
    const clean = trimmed.replace(/^\/+/, '');
    if (defaultBucket && clean.startsWith(`${defaultBucket}/`)) {
      return { bucket: defaultBucket, path: clean.slice(defaultBucket.length + 1) };
    }
    return { bucket: defaultBucket, path: clean };
  }
  const match = trimmed.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+?)(?:\?|$)/);
  if (match) {
    return { bucket: match[1], path: decodeURIComponent(match[2]) };
  }
  return null;
}

export async function deleteVideoRecord(
  schema: SchemaInspectionResult,
  video: VideoRecord,
  strategy: DeletionStrategy
): Promise<void> {
  const v = schema.videos;
  if (!v) throw new Error('Videos table not detected.');
  const supabase = getSupabaseClient();
  const prefs = getPreferences();

  if (strategy === 'soft') {
    if (!v.statusCol) {
      throw new Error('Soft delete requires a status column on the videos table.');
    }
    const { error } = await supabase
      .from(v.table)
      .update({ [v.statusCol]: 'deleted' })
      .eq(v.idCol, video.id);
    if (error) throw new Error(error.message);
    return;
  }

  // Hard delete: remove DB record via admin_hard_delete_video RPC first (cleans FKs safely),
  // falling back to direct admin-authenticated DELETE if SQL v14 RPC isn't installed yet.
  let dbDeletedViaRpc = false;
  const { error: rpcErr } = await supabase.rpc('admin_hard_delete_video', {
    p_video_id: video.id,
  });
  if (!rpcErr) {
    dbDeletedViaRpc = true;
  } else {
    const lower = rpcErr.message.toLowerCase();
    const isMissingRpc =
      rpcErr.code === 'PGRST202' ||
      rpcErr.code === '42883' ||
      lower.includes('could not find the function') ||
      lower.includes('does not exist');
    if (!isMissingRpc) {
      throw new Error(rpcErr.message);
    }
  }

  if (!dbDeletedViaRpc) {
    const { data: deletedRows, error: dbErr } = await supabase
      .from(v.table)
      .delete()
      .eq(v.idCol, video.id)
      .select(v.idCol);
    if (dbErr) throw new Error(dbErr.message);
    if (!deletedRows || deletedRows.length === 0) {
      throw new Error(
        'Database record could not be deleted (RLS blocked or dependencies exist). Run SQL Migration v14 in Settings.'
      );
    }
  }

  // Clean up both Supabase Storage objects and Cloudflare R2 keys accurately
  const r2Keys = new Set<string>();
  const supaRemovals: Array<{ bucket: string; path: string }> = [];

  const isVideoSupa = isSupabaseStorageUrl(video.videoUrl);
  const isVideoExplicitR2 =
    Boolean(video.r2Key) ||
    video.storageProvider === 'cloudflare-r2' ||
    isR2MediaUrl(video.videoUrl, prefs.r2.publicUrl);

  if (isVideoSupa) {
    const urlLoc = inferStorageLocation(video.videoUrl, prefs.videoBucket);
    if (urlLoc) supaRemovals.push(urlLoc);
    if (video.storagePath && !isR2MediaUrl(video.storagePath, prefs.r2.publicUrl)) {
      const pathLoc = inferStorageLocation(video.storagePath, urlLoc?.bucket ?? prefs.videoBucket);
      if (pathLoc && (!urlLoc || pathLoc.path !== urlLoc.path || pathLoc.bucket !== urlLoc.bucket)) {
        supaRemovals.push(pathLoc);
      }
    }
  } else {
    const vidR2Key =
      inferR2KeyFromUrlOrPath(video.r2Key || video.storagePath, prefs.r2.publicUrl) ||
      inferR2KeyFromUrlOrPath(video.videoUrl, prefs.r2.publicUrl);
    if (vidR2Key) {
      r2Keys.add(vidR2Key);
    } else if (video.storagePath && !isVideoExplicitR2) {
      const fallbackLoc = inferStorageLocation(video.storagePath, prefs.videoBucket);
      if (fallbackLoc) supaRemovals.push(fallbackLoc);
    }
  }

  const isThumbSupa = isSupabaseStorageUrl(video.thumbnailUrl);
  if (isThumbSupa) {
    const tUrlLoc = inferStorageLocation(video.thumbnailUrl, prefs.thumbnailBucket);
    if (tUrlLoc) supaRemovals.push(tUrlLoc);
    if (video.thumbnailPath && !isR2MediaUrl(video.thumbnailPath, prefs.r2.publicUrl)) {
      const tPathLoc = inferStorageLocation(
        video.thumbnailPath,
        tUrlLoc?.bucket ?? prefs.thumbnailBucket
      );
      if (tPathLoc && (!tUrlLoc || tPathLoc.path !== tUrlLoc.path || tPathLoc.bucket !== tUrlLoc.bucket)) {
        supaRemovals.push(tPathLoc);
      }
    }
  } else {
    const thumbR2Key =
      inferR2KeyFromUrlOrPath(video.thumbnailKey || video.thumbnailPath, prefs.r2.publicUrl) ||
      inferR2KeyFromUrlOrPath(video.thumbnailUrl, prefs.r2.publicUrl);
    if (thumbR2Key) {
      r2Keys.add(thumbR2Key);
    }
  }

  for (const loc of supaRemovals) {
    await supabase.storage.from(loc.bucket).remove([loc.path]).catch(() => undefined);
  }

  if (r2Keys.size > 0) {
    await deleteR2Keys(Array.from(r2Keys)).catch(() => undefined);
  }

  // Clear any fallback adult moderation cache entry
  const fallbackMap = await loadAdultFlagsFallbackMap();
  if (fallbackMap[video.id]) {
    delete fallbackMap[video.id];
    await saveAdultFlagsFallbackMap(fallbackMap);
  }
}

export interface AdultContentScanVerdict {
  videoId: string;
  flagged: boolean;
  classification?: Exclude<ModerationClassification, 'unscanned'>;
  actionTaken?: ModerationActionTaken | string;
  autoBlocked?: boolean;
  quarantined?: boolean;
  category: string;
  severity: string;
  confidence: number;
  reason: string;
  engine?: string;
  framesAnalyzed?: number;
  detectedLabels?: string[];
  frameSummaries?: ModerationFrameSummary[];
  durationSeconds?: number | null;
  scannedAt: string;
  warnings?: string[];
  mediaInspected?: string[];
}

export async function setVideoAdultFlag(
  schema: SchemaInspectionResult,
  videoId: string,
  verdict: {
    flagged: boolean;
    reason?: string;
    category?: string;
    confidence?: number | null;
    scannedAt?: string;
    classification?: ModerationClassification;
    actionTaken?: string;
    autoBlocked?: boolean;
    quarantined?: boolean;
    engine?: string;
    framesAnalyzed?: number | null;
    detectedLabels?: string[];
  }
): Promise<void> {
  const v = schema.videos;
  if (!v) throw new Error('Videos table not detected.');
  const supabase = getSupabaseClient();
  const scannedAt = verdict.scannedAt || new Date().toISOString();

  // Attempt 1: SECURITY DEFINER RPC (SQL Migration v14+)
  let savedToVideoRow = false;
  const { error: rpcErr } = await supabase.rpc('admin_set_video_adult_flag', {
    p_video_id: videoId,
    p_is_flagged: Boolean(verdict.flagged),
    p_reason: verdict.flagged ? verdict.reason ?? null : null,
    p_category: verdict.flagged ? verdict.category ?? null : null,
    p_confidence: verdict.confidence ?? null,
    p_scanned_at: scannedAt,
  });

  if (!rpcErr) {
    savedToVideoRow = true;
  } else {
    const lower = rpcErr.message.toLowerCase();
    const missingRpc =
      rpcErr.code === 'PGRST202' ||
      rpcErr.code === '42883' ||
      lower.includes('could not find the function') ||
      lower.includes('does not exist');
    if (!missingRpc && !lower.includes('not found')) {
      throw new Error(rpcErr.message);
    }
  }

  // Attempt 2: Direct update if adult columns exist on videos table without RPC
  if (!savedToVideoRow) {
    const knownCols = new Set(
      Object.keys(schema.rawTables[v.table]?.columns ?? {}).map((c) => c.toLowerCase())
    );
    const flagCol = v.isAdultFlaggedCol || (knownCols.has('is_adult_flagged') ? 'is_adult_flagged' : null);
    if (flagCol) {
      const payload: Record<string, unknown> = {
        [flagCol]: Boolean(verdict.flagged),
      };
      const reasonCol = v.adultFlagReasonCol || (knownCols.has('adult_flag_reason') ? 'adult_flag_reason' : null);
      const catCol = v.adultFlagCategoryCol || (knownCols.has('adult_flag_category') ? 'adult_flag_category' : null);
      const confCol = v.adultConfidenceCol || (knownCols.has('adult_confidence') ? 'adult_confidence' : null);
      const scanCol = v.adultScannedAtCol || (knownCols.has('adult_scanned_at') ? 'adult_scanned_at' : null);

      if (reasonCol) payload[reasonCol] = verdict.flagged ? verdict.reason ?? null : null;
      if (catCol) payload[catCol] = verdict.flagged ? verdict.category ?? null : null;
      if (confCol) payload[confCol] = verdict.confidence ?? null;
      if (scanCol) payload[scanCol] = scannedAt;

      const { error: directErr } = await supabase.from(v.table).update(payload).eq(v.idCol, videoId);
      if (!directErr) {
        savedToVideoRow = true;
      }
    }
  }

  // Sync admin-only fallback store in blade_settings so flagged state persists even before running SQL v15
  const fallbackMap = await loadAdultFlagsFallbackMap();
  const classification: ModerationClassification =
    verdict.classification ?? (verdict.flagged ? 'adult_content' : 'safe');

  if (verdict.flagged || classification !== 'safe' || !savedToVideoRow) {
    fallbackMap[videoId] = {
      flagged: verdict.flagged,
      classification,
      actionTaken: verdict.actionTaken,
      autoBlocked: verdict.autoBlocked,
      quarantined: verdict.quarantined,
      reason: verdict.reason ?? '',
      category: verdict.category ?? (verdict.flagged ? 'pornography' : 'none'),
      confidence: verdict.confidence ?? null,
      engine: verdict.engine,
      framesAnalyzed: verdict.framesAnalyzed ?? null,
      detectedLabels: verdict.detectedLabels,
      scannedAt,
    };
  } else {
    delete fallbackMap[videoId];
  }
  await saveAdultFlagsFallbackMap(fallbackMap);
}

export async function recordVideoModerationResult(
  schema: SchemaInspectionResult,
  video: VideoRecord,
  verdict: AdultContentScanVerdict
): Promise<void> {
  const supabase = getSupabaseClient();
  const classification: Exclude<ModerationClassification, 'unscanned'> =
    verdict.classification ?? (verdict.flagged ? 'adult_content' : 'safe');
  const actionTaken: string =
    verdict.actionTaken ??
    (verdict.autoBlocked
      ? 'auto_blocked'
      : verdict.quarantined
      ? 'quarantined'
      : verdict.flagged
      ? 'flagged_only'
      : 'safe');

  // Attempt 1: Atomic SQL Migration v15 RPC (updates video, applies auto-block/quarantine, writes scan history)
  const { error: rpcErr } = await supabase.rpc('admin_record_moderation_result', {
    p_video_id: video.id,
    p_classification: classification,
    p_is_adult_flagged: Boolean(verdict.flagged),
    p_confidence: verdict.confidence ?? null,
    p_category: verdict.category || 'none',
    p_reason: verdict.reason || '',
    p_action_taken: actionTaken,
    p_engine: verdict.engine || 'nudenet-local-onnx',
    p_frames_analyzed: verdict.framesAnalyzed ?? 0,
    p_auto_block: Boolean(verdict.autoBlocked),
    p_quarantine: Boolean(verdict.quarantined),
    p_frame_summaries: verdict.frameSummaries ?? [],
    p_scanned_at: verdict.scannedAt || new Date().toISOString(),
  });

  if (!rpcErr) {
    const fallbackMap = await loadAdultFlagsFallbackMap();
    if (verdict.engine || (verdict.detectedLabels && verdict.detectedLabels.length > 0)) {
      fallbackMap[video.id] = {
        flagged: Boolean(verdict.flagged),
        classification,
        actionTaken,
        autoBlocked: Boolean(verdict.autoBlocked),
        quarantined: Boolean(verdict.quarantined),
        reason: verdict.reason || '',
        category: verdict.category || 'none',
        confidence: verdict.confidence ?? null,
        engine: verdict.engine,
        framesAnalyzed: verdict.framesAnalyzed ?? null,
        detectedLabels: verdict.detectedLabels,
        scannedAt: verdict.scannedAt || new Date().toISOString(),
      };
      await saveAdultFlagsFallbackMap(fallbackMap);
    }
    return;
  }

  // Fallback for pre-v15 DB: persist via v14 RPC / blade_settings + updateVideoRecord
  await setVideoAdultFlag(schema, video.id, {
    flagged: Boolean(verdict.flagged),
    classification,
    actionTaken,
    autoBlocked: Boolean(verdict.autoBlocked),
    quarantined: Boolean(verdict.quarantined),
    reason: verdict.reason,
    category: verdict.category,
    confidence: verdict.confidence,
    engine: verdict.engine,
    framesAnalyzed: verdict.framesAnalyzed ?? null,
    detectedLabels: verdict.detectedLabels,
    scannedAt: verdict.scannedAt,
  });

  if (verdict.autoBlocked) {
    await updateVideoRecord(schema, video.id, { status: 'blocked' }).catch(() => undefined);
  } else if (verdict.quarantined) {
    await updateVideoRecord(schema, video.id, { status: 'hidden' }).catch(() => undefined);
  }

  await appendFallbackModerationHistory({
    videoId: video.id,
    caption: video.caption || '',
    classification,
    confidence: verdict.confidence ?? null,
    category: verdict.category || 'none',
    actionTaken,
    engine: verdict.engine || 'nudenet-local-onnx',
    framesAnalyzed: verdict.framesAnalyzed ?? null,
    reason: verdict.reason || '',
  });
}

export async function unblockApproveVideo(
  schema: SchemaInspectionResult,
  video: VideoRecord,
  note?: string
): Promise<void> {
  const supabase = getSupabaseClient();
  const { error: rpcErr } = await supabase.rpc('admin_unblock_approve_video', {
    p_video_id: video.id,
    p_note: note ?? null,
  });

  if (rpcErr) {
    const lower = rpcErr.message.toLowerCase();
    const missingRpc =
      rpcErr.code === 'PGRST202' ||
      rpcErr.code === '42883' ||
      lower.includes('could not find the function') ||
      lower.includes('does not exist');
    if (!missingRpc) {
      throw new Error(rpcErr.message);
    }

    await updateVideoRecord(schema, video.id, { status: 'published' });
    await setVideoAdultFlag(schema, video.id, {
      flagged: false,
      classification: 'safe',
      actionTaken: 'manual_unblocked',
      autoBlocked: false,
      quarantined: false,
      reason: '',
      category: 'none',
      confidence: 0,
      scannedAt: new Date().toISOString(),
    });
    await appendFallbackModerationHistory({
      videoId: video.id,
      caption: video.caption || '',
      classification: 'safe',
      confidence: 0,
      category: 'none',
      actionTaken: 'manual_unblocked',
      engine: 'admin-review',
      framesAnalyzed: 0,
      reason: note || 'Manually unblocked and approved by administrator.',
    });
  } else {
    const fallbackMap = await loadAdultFlagsFallbackMap();
    if (fallbackMap[video.id]) {
      delete fallbackMap[video.id];
      await saveAdultFlagsFallbackMap(fallbackMap);
    }
  }
}

export async function manualBlockAdultVideo(
  schema: SchemaInspectionResult,
  video: VideoRecord,
  reason?: string
): Promise<void> {
  const cleanReason =
    (reason ?? '').trim() || video.adultFlagReason || 'Manually blocked by administrator.';
  await recordVideoModerationResult(schema, video, {
    videoId: video.id,
    flagged: true,
    classification: 'adult_content',
    actionTaken: 'manual_blocked',
    autoBlocked: true,
    quarantined: false,
    category: video.adultFlagCategory || 'pornography',
    severity: 'high',
    confidence: video.adultConfidence ?? 100,
    reason: cleanReason,
    engine: 'admin-review',
    framesAnalyzed: video.moderationFramesAnalyzed ?? 0,
    scannedAt: new Date().toISOString(),
  });
}

export async function fetchModerationScanHistory(
  limit = 150
): Promise<ModerationScanHistoryRecord[]> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('admin_get_moderation_history', {
    p_limit: limit,
  });

  if (!error && Array.isArray(data)) {
    return (data as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id ?? ''),
      videoId: String(row.video_id ?? ''),
      caption: String(row.video_caption ?? ''),
      classification: (String(row.classification ?? 'safe') as ModerationClassification),
      confidence:
        typeof row.confidence === 'number' && Number.isFinite(row.confidence)
          ? row.confidence
          : row.confidence !== null && row.confidence !== undefined && !Number.isNaN(Number(row.confidence))
          ? Number(row.confidence)
          : null,
      category: String(row.category ?? 'none'),
      actionTaken: String(row.action_taken ?? 'safe'),
      engine: String(row.engine ?? 'nudenet-local-onnx'),
      framesAnalyzed:
        typeof row.frames_analyzed === 'number' ? row.frames_analyzed : Number(row.frames_analyzed ?? 0) || 0,
      reason: String(row.reason ?? ''),
      actorId: typeof row.actor_id === 'string' ? row.actor_id : null,
      createdAt: String(row.created_at ?? new Date().toISOString()),
    }));
  }

  // Fallback to blade_settings history when v15 RPC isn't applied yet
  const { data: fallbackData } = await supabase
    .from('blade_settings')
    .select('value')
    .eq('key', ADULT_MODERATION_HISTORY_KEY)
    .maybeSingle();

  if (!Array.isArray(fallbackData?.value)) {
    return [];
  }

  return (fallbackData.value as Array<Record<string, unknown>>)
    .slice(0, limit)
    .map((row) => ({
      id: String(row.id ?? ''),
      videoId: String(row.videoId ?? row.video_id ?? ''),
      caption: String(row.caption ?? row.video_caption ?? ''),
      classification: String(row.classification ?? 'safe') as ModerationClassification,
      confidence: typeof row.confidence === 'number' ? row.confidence : null,
      category: String(row.category ?? 'none'),
      actionTaken: String(row.actionTaken ?? row.action_taken ?? 'safe'),
      engine: String(row.engine ?? 'nudenet-local-onnx'),
      framesAnalyzed: typeof row.framesAnalyzed === 'number' ? row.framesAnalyzed : 0,
      reason: String(row.reason ?? ''),
      actorId: typeof row.actorId === 'string' ? row.actorId : null,
      createdAt: String(row.createdAt ?? row.created_at ?? new Date().toISOString()),
    }));
}

async function buildModerationBackendHeaders(): Promise<Record<string, string>> {
  const supabase = getSupabaseClient();
  const supaCfg = getActiveSupabaseConfig();
  const {
    data: { session },
  } = await supabase.auth.getSession();

  if (!session?.access_token) {
    throw new Error('Administrator session expired. Please sign in again.');
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${session.access_token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (session.refresh_token) {
    headers['x-supabase-refresh-token'] = session.refresh_token;
  }
  if (supaCfg) {
    headers.apikey = supaCfg.publishableKey;
    headers['x-supabase-url'] = supaCfg.url;
    headers['x-supabase-apikey'] = supaCfg.publishableKey;
  }
  return headers;
}

function buildAutoScannerSchemaHints(schema?: SchemaInspectionResult | null) {
  const v = schema?.videos;
  if (!v) return undefined;
  return {
    videosTable: v.table,
    videoIdCol: v.idCol,
    videoUrlCol: v.videoUrlCol ?? undefined,
    thumbnailCol: v.thumbnailUrlCol ?? undefined,
    captionCol: v.captionCol ?? undefined,
  };
}

export async function fetchAutoScannerStatus(): Promise<AutoScannerStatusResponse> {
  const headers = await buildModerationBackendHeaders();
  const res = await fetch('/api/moderation/auto-scanner/status', {
    method: 'GET',
    headers,
    credentials: 'same-origin',
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as AutoScannerStatusResponse & { error?: string };
  if (!res.ok) {
    throw new Error(parsed.error || `Failed to inspect automatic scanner status (${res.status}).`);
  }
  return parsed;
}

export async function updateAutoScannerConfig(params: {
  enabled?: boolean;
  intervalMinutes?: AutoScannerIntervalMinutes;
  batchSize?: AutoScannerBatchSize;
  schema?: SchemaInspectionResult | null;
}): Promise<AutoScannerStatusResponse> {
  const headers = await buildModerationBackendHeaders();
  const res = await fetch('/api/moderation/auto-scanner/config', {
    method: 'POST',
    headers,
    credentials: 'same-origin',
    body: JSON.stringify({
      enabled: params.enabled,
      intervalMinutes: params.intervalMinutes,
      batchSize: params.batchSize,
      schemaHints: buildAutoScannerSchemaHints(params.schema),
    }),
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as AutoScannerStatusResponse & { error?: string };
  if (!res.ok) {
    throw new Error(parsed.error || `Failed to update automatic scanner configuration (${res.status}).`);
  }
  return parsed;
}

export async function startAutoScanner(params?: {
  intervalMinutes?: AutoScannerIntervalMinutes;
  batchSize?: AutoScannerBatchSize;
  runImmediately?: boolean;
  schema?: SchemaInspectionResult | null;
}): Promise<AutoScannerStatusResponse> {
  const headers = await buildModerationBackendHeaders();
  const res = await fetch('/api/moderation/auto-scanner/start', {
    method: 'POST',
    headers,
    credentials: 'same-origin',
    body: JSON.stringify({
      intervalMinutes: params?.intervalMinutes,
      batchSize: params?.batchSize,
      runImmediately: params?.runImmediately ?? true,
      schemaHints: buildAutoScannerSchemaHints(params?.schema),
    }),
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as AutoScannerStatusResponse & { error?: string };
  if (!res.ok) {
    throw new Error(parsed.error || `Failed to start automatic scanner (${res.status}).`);
  }
  return parsed;
}

export async function stopAutoScanner(): Promise<AutoScannerStatusResponse> {
  const headers = await buildModerationBackendHeaders();
  const res = await fetch('/api/moderation/auto-scanner/stop', {
    method: 'POST',
    headers,
    credentials: 'same-origin',
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as AutoScannerStatusResponse & { error?: string };
  if (!res.ok) {
    throw new Error(parsed.error || `Failed to stop automatic scanner (${res.status}).`);
  }
  return parsed;
}

export async function triggerAutoScannerCycle(): Promise<{
  started: boolean;
  snapshot: AutoScannerStatusResponse;
}> {
  const headers = await buildModerationBackendHeaders();
  const res = await fetch('/api/moderation/auto-scanner/trigger-now', {
    method: 'POST',
    headers,
    credentials: 'same-origin',
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as {
    started: boolean;
    snapshot: AutoScannerStatusResponse;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(parsed.error || `Failed to run automatic scanner batch (${res.status}).`);
  }
  return parsed;
}

export async function syncAutoScannerSession(
  schema?: SchemaInspectionResult | null
): Promise<AutoScannerStatusResponse | null> {
  try {
    const headers = await buildModerationBackendHeaders();
    const res = await fetch('/api/moderation/auto-scanner/sync-session', {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      body: JSON.stringify({
        schemaHints: buildAutoScannerSchemaHints(schema),
      }),
    });
    if (!res.ok) return null;
    const parsed = (await res.json().catch(() => ({}))) as { status?: AutoScannerStatusResponse };
    return parsed.status ?? null;
  } catch {
    return null;
  }
}

export async function fetchAutoScannerRuns(): Promise<AutoScannerRunLog[]> {
  const headers = await buildModerationBackendHeaders();
  const res = await fetch('/api/moderation/auto-scanner/runs', {
    method: 'GET',
    headers,
    credentials: 'same-origin',
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as { runs?: AutoScannerRunLog[]; error?: string };
  if (!res.ok) {
    throw new Error(parsed.error || `Failed to load automatic scanner runs (${res.status}).`);
  }
  return Array.isArray(parsed.runs) ? parsed.runs : [];
}

export async function notifyAutoScannerUpload(): Promise<void> {
  try {
    const headers = await buildModerationBackendHeaders();
    await fetch('/api/moderation/auto-scanner/notify-upload', {
      method: 'POST',
      headers,
      credentials: 'same-origin',
    });
  } catch {
    // Best-effort instant wake-up
  }
}

export function subscribeModerationRealtimeStream(handlers: {
  onScannerStatus?: (status: AutoScannerStatusResponse) => void;
  onVideosUpdated?: (payload: { at?: string; videoId?: string; reason?: string }) => void;
}): () => void {
  let closed = false;
  let activeController: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 2000;

  const connect = async () => {
    if (closed) return;
    const controller = new AbortController();
    activeController = controller;

    try {
      const baseHeaders = await buildModerationBackendHeaders();
      const res = await fetch('/api/moderation/auto-scanner/events', {
        method: 'GET',
        headers: {
          ...baseHeaders,
          Accept: 'text/event-stream',
        },
        credentials: 'same-origin',
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`SSE stream failed (${res.status})`);
      }

      backoffMs = 2000;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let splitIdx = buffer.indexOf('\n\n');
        while (splitIdx !== -1) {
          const rawFrame = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          splitIdx = buffer.indexOf('\n\n');

          if (!rawFrame.trim() || rawFrame.startsWith(':')) continue;

          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of rawFrame.split('\n')) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }

          const rawData = dataLines.join('\n');
          if (!rawData) continue;

          try {
            const parsed = JSON.parse(rawData) as unknown;
            if (eventName === 'scanner:status' && parsed && typeof parsed === 'object') {
              handlers.onScannerStatus?.(parsed as AutoScannerStatusResponse);
            } else if (eventName === 'videos:updated' && parsed && typeof parsed === 'object') {
              handlers.onVideosUpdated?.(
                parsed as { at?: string; videoId?: string; reason?: string }
              );
            }
          } catch {
            // Skip malformed SSE frame
          }
        }
      }
    } catch {
      // Reconnect cleanly below unless torn down
    } finally {
      if (!closed) {
        const delay = backoffMs;
        backoffMs = Math.min(10_000, Math.round(backoffMs * 1.5));
        reconnectTimer = setTimeout(() => {
          void connect();
        }, delay);
      }
    }
  };

  void connect();

  return () => {
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    activeController?.abort();
  };
}

export async function fetchModerationEngineStatus(): Promise<ModerationEngineStatus> {
  const headers = await buildModerationBackendHeaders();
  const res = await fetch('/api/moderation/status', {
    method: 'GET',
    headers,
    credentials: 'same-origin',
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as ModerationEngineStatus & { error?: string };
  if (!res.ok) {
    throw new Error(parsed.error || `Failed to inspect moderation engine status (${res.status}).`);
  }
  return parsed;
}

export async function fetchModerationQueueStatus(): Promise<ModerationQueueSnapshot> {
  const headers = await buildModerationBackendHeaders();
  const res = await fetch('/api/moderation/queue', {
    method: 'GET',
    headers,
    credentials: 'same-origin',
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as ModerationQueueSnapshot & { error?: string };
  if (!res.ok) {
    throw new Error(parsed.error || `Failed to fetch moderation queue (${res.status}).`);
  }
  return parsed;
}

export async function clearCompletedModerationQueue(): Promise<ModerationQueueSnapshot> {
  const headers = await buildModerationBackendHeaders();
  const res = await fetch('/api/moderation/queue/clear', {
    method: 'POST',
    headers,
    credentials: 'same-origin',
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as { queue?: ModerationQueueSnapshot; error?: string };
  if (!res.ok || !parsed.queue) {
    throw new Error(parsed.error || `Failed to clear moderation queue (${res.status}).`);
  }
  return parsed.queue;
}

export async function enqueueBackgroundModerationScan(
  videos: VideoRecord[],
  settings?: ModerationPolicySettings,
  forceRescan = false
): Promise<{
  enqueuedCount: number;
  skippedDuplicates: number;
  jobIds: string[];
  queue: ModerationQueueSnapshot;
}> {
  if (videos.length === 0) {
    const queue = await fetchModerationQueueStatus();
    return { enqueuedCount: 0, skippedDuplicates: 0, jobIds: [], queue };
  }

  const headers = await buildModerationBackendHeaders();
  const activeSettings = settings ?? (await fetchModerationSettings());

  const res = await fetch('/api/moderation/enqueue', {
    method: 'POST',
    headers,
    credentials: 'same-origin',
    body: JSON.stringify({
      forceRescan,
      settings: activeSettings,
      videos: videos.map((v) => ({
        videoId: v.id,
        videoUrl: v.videoUrl,
        thumbnailUrl: v.thumbnailUrl,
        caption: v.caption,
        description: v.description,
        hashtags: v.hashtags,
        category: v.categoryName,
        alreadyScannedAt: v.adultScannedAt,
      })),
    }),
  });
  const text = await res.text().catch(() => '');
  const parsed = JSON.parse(text || '{}') as {
    enqueuedCount: number;
    skippedDuplicates: number;
    jobIds: string[];
    queue: ModerationQueueSnapshot;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(parsed.error || `Failed to enqueue background moderation scan (${res.status}).`);
  }
  return parsed;
}

export async function scanVideoForAdultContent(
  schema: SchemaInspectionResult,
  video: VideoRecord,
  signal?: AbortSignal,
  settingsOverride?: ModerationPolicySettings
): Promise<AdultContentScanVerdict> {
  const [headers, activeSettings] = await Promise.all([
    buildModerationBackendHeaders(),
    settingsOverride ? Promise.resolve(settingsOverride) : fetchModerationSettings(),
  ]);

  const requestBody = JSON.stringify({
    videoId: video.id,
    videoUrl: video.videoUrl,
    thumbnailUrl: video.thumbnailUrl,
    caption: video.caption,
    description: video.description,
    hashtags: video.hashtags,
    category: video.categoryName,
    settings: activeSettings,
  });

  const postScanRequest = async (endpoint: string) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      signal,
      body: requestBody,
    });
    const rawText = await res.text().catch(() => '');
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const looksLikeHtml =
      contentType.includes('text/html') || /^\s*(<!doctype|<html)/i.test(rawText);

    let parsed: (AdultContentScanVerdict & { error?: string }) | null = null;
    if (rawText && !looksLikeHtml) {
      try {
        parsed = JSON.parse(rawText) as AdultContentScanVerdict & { error?: string };
      } catch {
        parsed = null;
      }
    }

    return { res, rawText, looksLikeHtml, parsed };
  };

  let attempt = await postScanRequest('/api/moderation/scan-video');
  if (attempt.looksLikeHtml || attempt.res.status === 404) {
    const fallbackAttempt = await postScanRequest('/api/r2/moderation/scan-video');
    if (!fallbackAttempt.looksLikeHtml && fallbackAttempt.res.status !== 404) {
      attempt = fallbackAttempt;
    }
  }

  const { res, rawText, looksLikeHtml, parsed } = attempt;

  if (looksLikeHtml) {
    throw new Error(
      'Moderation server returned an HTML page instead of JSON (session check or server route update pending). Please refresh the page and retry.'
    );
  }

  if (!res.ok || !parsed || typeof parsed.flagged !== 'boolean') {
    const snippet = rawText ? rawText.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
    throw new Error(
      parsed?.error ||
        (snippet
          ? `Adult content scan failed (${res.status}): ${snippet}`
          : `Adult content scan failed (${res.status}${res.statusText ? ` ${res.statusText}` : ''}).`)
    );
  }

  // Persist verdict, auto-block/quarantine action, and audit history (NEVER auto-deletes)
  await recordVideoModerationResult(schema, video, parsed);

  return parsed;
}

export async function fetchAllVideosForAdultScan(
  schema: SchemaInspectionResult,
  options?: { onlyUnscanned?: boolean }
): Promise<VideoRecord[]> {
  const all: VideoRecord[] = [];
  const batchSize = 100;
  let page = 1;
  let total = Infinity;

  while (all.length < total && page <= 50) {
    const res = await fetchVideosPage(schema, {
      page,
      pageSize: batchSize,
      search: '',
      statusFilter: 'all',
      visibilityFilter: 'all',
      categoryFilter: 'all',
      sortBy: 'created_at',
      sortDir: 'desc',
    });
    total = res.total;
    if (res.videos.length === 0) break;
    all.push(...res.videos);
    page += 1;
  }

  if (options?.onlyUnscanned) {
    return all.filter((v) => !v.adultScannedAt);
  }
  return all;
}

export async function fetchFlaggedAdultVideosCount(
  schema: SchemaInspectionResult
): Promise<number> {
  const v = schema.videos;
  if (!v) return 0;
  const supabase = getSupabaseClient();
  const knownCols = new Set(
    Object.keys(schema.rawTables[v.table]?.columns ?? {}).map((c) => c.toLowerCase())
  );
  const nativeAdultCol =
    v.isAdultFlaggedCol || (knownCols.has('is_adult_flagged') ? 'is_adult_flagged' : null);

  if (nativeAdultCol) {
    const { count, error } = await supabase
      .from(v.table)
      .select(v.idCol, { count: 'exact', head: true })
      .eq(nativeAdultCol, true);
    if (!error && typeof count === 'number') {
      return count;
    }
  }

  const fallbackMap = await loadAdultFlagsFallbackMap();
  return Object.values(fallbackMap).filter((entry) => entry?.flagged === true).length;
}

export async function fetchAllFlaggedAdultVideos(
  schema: SchemaInspectionResult
): Promise<VideoRecord[]> {
  const allFlagged: VideoRecord[] = [];
  const batchSize = 100;
  let page = 1;
  let total = Infinity;

  while (allFlagged.length < total && page <= 50) {
    const res = await fetchVideosPage(schema, {
      page,
      pageSize: batchSize,
      search: '',
      statusFilter: 'all',
      visibilityFilter: 'all',
      categoryFilter: 'all',
      adultFlaggedOnly: true,
      sortBy: 'created_at',
      sortDir: 'desc',
    });
    total = res.total;
    if (res.videos.length === 0) break;
    allFlagged.push(...res.videos);
    page += 1;
  }

  return allFlagged;
}

export async function hardDeleteVideosBatch(
  schema: SchemaInspectionResult,
  videos: VideoRecord[],
  onProgress?: (deleted: number, total: number) => void
): Promise<{ deletedCount: number; failed: Array<{ id: string; error: string }> }> {
  let deletedCount = 0;
  const failed: Array<{ id: string; error: string }> = [];

  for (let i = 0; i < videos.length; i += 1) {
    const video = videos[i];
    try {
      await deleteVideoRecord(schema, video, 'hard');
      deletedCount += 1;
    } catch (err) {
      failed.push({
        id: video.id,
        error: err instanceof Error ? err.message : 'Delete failed',
      });
    }
    onProgress?.(i + 1, videos.length);
  }

  return { deletedCount, failed };
}

export interface UploadAdminVideoParams {
  file: File;
  thumbnailBlob: Blob | null;
  ownerId: string;
  caption: string;
  description: string;
  hashtags: string[];
  categoryId: string | null;
  categoryName: string;
  visibility: VideoVisibility;
  status: VideoStatus;
  durationSeconds: number | null;
  onProgress?: (stage: string, percent: number) => void;
  signal?: AbortSignal;
}

export async function uploadVideoAsOwner(
  schema: SchemaInspectionResult,
  params: UploadAdminVideoParams
): Promise<VideoRecord> {
  const v = schema.videos;
  if (!v) throw new Error('Videos table not detected in Supabase schema.');
  if (!params.ownerId) throw new Error('Please select a real user as the Video Owner.');

  const supabase = getSupabaseClient();

  params.onProgress?.('Uploading video file to Cloudflare R2…', 5);
  const videoUpload = await uploadFileToR2({
    file: params.file,
    fileName: params.file.name,
    contentType: params.file.type || 'video/mp4',
    category: 'video',
    ownerOrSubfolder: params.ownerId,
    signal: params.signal,
    onProgress: (stage, pct) => {
      const scaled = params.thumbnailBlob ? Math.round(pct * 0.72) : Math.round(pct * 0.85);
      params.onProgress?.(stage, Math.max(5, scaled));
    },
  });

  let thumbnailUrl = '';
  let thumbnailKey = '';

  if (params.thumbnailBlob) {
    try {
      params.onProgress?.('Uploading video thumbnail to Cloudflare R2…', 76);
      const thumbUpload = await uploadFileToR2({
        file: params.thumbnailBlob,
        fileName: 'thumb.jpg',
        contentType: params.thumbnailBlob.type || 'image/jpeg',
        category: 'thumbnail',
        ownerOrSubfolder: params.ownerId,
        signal: params.signal,
        onProgress: (stage, pct) => {
          params.onProgress?.(stage, 76 + Math.round(pct * 0.14));
        },
      });
      thumbnailUrl = thumbUpload.publicUrl;
      thumbnailKey = thumbUpload.key;
    } catch (thumbErr) {
      await deleteR2Keys([videoUpload.key]).catch(() => undefined);
      throw new Error(
        `Thumbnail upload to Cloudflare R2 failed: ${thumbErr instanceof Error ? thumbErr.message : 'Upload aborted.'}`
      );
    }
  }

  params.onProgress?.('Saving video metadata & Cloudflare R2 CDN URLs in Supabase…', 92);

  const insertPayload: Record<string, unknown> = {
    [v.ownerIdCol]: params.ownerId,
  };

  if (v.videoUrlCol) insertPayload[v.videoUrlCol] = videoUpload.publicUrl;
  if (v.storagePathCol) insertPayload[v.storagePathCol] = videoUpload.key;
  if (v.r2KeyCol && v.r2KeyCol !== v.storagePathCol) insertPayload[v.r2KeyCol] = videoUpload.key;
  if (v.thumbnailUrlCol && thumbnailUrl) insertPayload[v.thumbnailUrlCol] = thumbnailUrl;
  if (v.thumbnailPathCol && thumbnailKey) insertPayload[v.thumbnailPathCol] = thumbnailKey;
  if (v.thumbnailKeyCol && v.thumbnailKeyCol !== v.thumbnailPathCol && thumbnailKey) {
    insertPayload[v.thumbnailKeyCol] = thumbnailKey;
  }
  if (v.storageProviderCol) insertPayload[v.storageProviderCol] = 'cloudflare-r2';
  if (v.captionCol) insertPayload[v.captionCol] = params.caption.trim();
  if (v.descriptionCol) insertPayload[v.descriptionCol] = params.description.trim();
  if (v.hashtagsCol) {
    if (params.hashtags.length > 0) {
      insertPayload[v.hashtagsCol] = formatHashtagsForColumn(
        schema,
        v.table,
        v.hashtagsCol,
        params.hashtags
      );
    } else if (isPgArrayColumnType(schema.rawTables[v.table]?.columns[v.hashtagsCol]?.type)) {
      insertPayload[v.hashtagsCol] = [];
    }
  }
  if (v.categoryIdCol && params.categoryId) insertPayload[v.categoryIdCol] = params.categoryId;
  if (v.categoryNameCol && params.categoryName)
    insertPayload[v.categoryNameCol] = params.categoryName;
  if (v.visibilityCol) insertPayload[v.visibilityCol] = params.visibility;
  if (v.statusCol) insertPayload[v.statusCol] = params.status;
  if (v.durationCol && params.durationSeconds !== null)
    insertPayload[v.durationCol] = params.durationSeconds;
  if (v.scanStatusCol) insertPayload[v.scanStatusCol] = 'NOT_SCANNED';

  const workingPayload = { ...insertPayload };
  let insertedRow: Record<string, unknown> | null = null;
  let insertErr: { message: string; code?: string } | null = null;

  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await supabase.from(v.table).insert(workingPayload).select('*').single();
    if (!res.error && res.data) {
      insertedRow = res.data as Record<string, unknown>;
      insertErr = null;
      break;
    }
    insertErr = res.error;
    const msg = res.error?.message.toLowerCase() ?? '';
    if (v.hashtagsCol && msg.includes('malformed array literal')) {
      workingPayload[v.hashtagsCol] = params.hashtags;
      continue;
    }
    if (
      v.hashtagsCol &&
      Array.isArray(workingPayload[v.hashtagsCol]) &&
      (msg.includes('cannot be matched') || msg.includes('invalid input syntax'))
    ) {
      workingPayload[v.hashtagsCol] = params.hashtags.join(' ');
      continue;
    }
    const missingOptionalCol = [
      v.r2KeyCol,
      v.thumbnailKeyCol,
      v.storageProviderCol,
      v.scanStatusCol,
    ].find(
      (col) => col && (msg.includes(`'${col.toLowerCase()}'`) || msg.includes(`"${col.toLowerCase()}"`))
    );
    if (missingOptionalCol && missingOptionalCol in workingPayload) {
      delete workingPayload[missingOptionalCol];
      continue;
    }
    break;
  }

  if (insertErr || !insertedRow) {
    // Rollback uploaded Cloudflare R2 objects so no orphaned media remains
    const keysToRemove = [videoUpload.key];
    if (thumbnailKey) keysToRemove.push(thumbnailKey);
    await deleteR2Keys(keysToRemove).catch(() => undefined);
    throw new Error(`Database insert failed: ${insertErr?.message || 'Unknown error'}`);
  }

  params.onProgress?.('Published to Cloudflare R2 & Supabase', 100);
  const normalized = normalizeVideo(insertedRow, v, new Map(), new Map());

  // Wake server watcher & Auto Scanner immediately, or fall back to upload queue when Auto Scanner is OFF
  void Promise.all([
    fetchAutoScannerStatus().catch(() => null),
    fetchModerationSettings().catch(() => null),
  ])
    .then(([autoStatus, modSettings]) => {
      void notifyAutoScannerUpload();
      if (!autoStatus?.config.enabled && modSettings?.autoScanOnUpload) {
        return enqueueBackgroundModerationScan([normalized], modSettings, false);
      }
      return undefined;
    })
    .catch(() => undefined);

  return normalized;
}

// ---------------------------------------------------------------------------
// CATEGORIES
// ---------------------------------------------------------------------------

export async function fetchCategories(schema: SchemaInspectionResult): Promise<CategoryRecord[]> {
  const c = schema.categories;
  if (!c) return [];
  const supabase = getSupabaseClient();
  let query = supabase.from(c.table).select('*');
  if (c.sortOrderCol) query = query.order(c.sortOrderCol, { ascending: true });
  else query = query.order(c.nameCol, { ascending: true });

  const { data, error } = await query;
  if (error) throw new Error(error.message);

  const cats: CategoryRecord[] = ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    id: String(r[c.idCol] ?? ''),
    name: getStr(r, c.nameCol),
    slug: getStr(r, c.slugCol) || slugifyCategory(getStr(r, c.nameCol)),
    description: getStr(r, c.descriptionCol),
    isEnabled: c.enabledCol ? Boolean(r[c.enabledCol]) : true,
    sortOrder: getNum(r, c.sortOrderCol),
    videoCount: null,
    createdAt: c.createdAtCol ? (r[c.createdAtCol] as string | null) ?? null : null,
  }));

  if (schema.videos && cats.length > 0) {
    const v = schema.videos;
    const countField = v.categoryIdCol || v.categoryNameCol;
    if (countField) {
      const { data: vidRows } = await supabase.from(v.table).select(countField).limit(5000);
      if (vidRows) {
        const counts = new Map<string, number>();
        for (const vr of vidRows as unknown as Record<string, unknown>[]) {
          const key = String(vr[countField] ?? '');
          if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        for (const cat of cats) {
          cat.videoCount =
            counts.get(v.categoryIdCol ? cat.id : cat.name) ?? 0;
        }
      }
    }
  }

  return cats;
}

export async function createCategory(
  schema: SchemaInspectionResult,
  input: { name: string; description: string; isEnabled: boolean; sortOrder: number }
): Promise<void> {
  const c = schema.categories;
  if (!c) throw new Error('Categories table not detected.');
  const supabase = getSupabaseClient();
  const payload: Record<string, unknown> = {
    [c.nameCol]: input.name.trim(),
  };
  if (c.slugCol) payload[c.slugCol] = slugifyCategory(input.name);
  if (c.descriptionCol) payload[c.descriptionCol] = input.description.trim();
  if (c.enabledCol) payload[c.enabledCol] = input.isEnabled;
  if (c.sortOrderCol) payload[c.sortOrderCol] = input.sortOrder;

  const { error } = await supabase.from(c.table).insert(payload);
  if (error) throw new Error(error.message);
}

export async function updateCategory(
  schema: SchemaInspectionResult,
  id: string,
  input: { name?: string; description?: string; isEnabled?: boolean; sortOrder?: number }
): Promise<void> {
  const c = schema.categories;
  if (!c) throw new Error('Categories table not detected.');
  const supabase = getSupabaseClient();
  const payload: Record<string, unknown> = {};
  if (input.name !== undefined) {
    payload[c.nameCol] = input.name.trim();
    if (c.slugCol) payload[c.slugCol] = slugifyCategory(input.name);
  }
  if (c.descriptionCol && input.description !== undefined)
    payload[c.descriptionCol] = input.description.trim();
  if (c.enabledCol && input.isEnabled !== undefined) payload[c.enabledCol] = input.isEnabled;
  if (c.sortOrderCol && input.sortOrder !== undefined) payload[c.sortOrderCol] = input.sortOrder;

  const { error } = await supabase.from(c.table).update(payload).eq(c.idCol, id);
  if (error) throw new Error(error.message);
}

export async function deleteCategorySafely(
  schema: SchemaInspectionResult,
  cat: CategoryRecord
): Promise<void> {
  const c = schema.categories;
  if (!c) throw new Error('Categories table not detected.');
  const supabase = getSupabaseClient();

  if (schema.videos) {
    const v = schema.videos;
    const matchCol = v.categoryIdCol || v.categoryNameCol;
    const matchVal = v.categoryIdCol ? cat.id : cat.name;
    if (matchCol) {
      const { count } = await supabase
        .from(v.table)
        .select('*', { count: 'exact', head: true })
        .eq(matchCol, matchVal);
      if (count && count > 0) {
        throw new Error(
          `Cannot delete category "${cat.name}" because ${count} real video(s) reference it. Disable it instead or reassign those videos first.`
        );
      }
    }
  }

  const { error } = await supabase.from(c.table).delete().eq(c.idCol, cat.id);
  if (error) throw new Error(error.message);
}

// ---------------------------------------------------------------------------
// VERIFICATIONS QUEUE
// ---------------------------------------------------------------------------

export async function fetchVerificationQueue(
  schema: SchemaInspectionResult,
  statusFilter: 'all' | VerificationState
): Promise<VerificationRequestRecord[]> {
  const supabase = getSupabaseClient();
  const byUserId = new Map<string, VerificationRequestRecord>();

  // 1. Load records from verification_requests table (if present)
  if (schema.verifications) {
    const vr = schema.verifications;
    let query = supabase.from(vr.table).select('*');
    if (vr.createdAtCol) query = query.order(vr.createdAtCol, { ascending: false });
    const { data, error } = await query.limit(500);
    let rows: Record<string, unknown>[] = [];
    if (!error) {
      rows = (data ?? []) as Record<string, unknown>[];
    } else if (
      error.code === '42501' ||
      error.message.toLowerCase().includes('permission denied')
    ) {
      const { data: rpcRows } = await supabase.rpc('admin_get_verification_requests');
      if (Array.isArray(rpcRows)) {
        rows = rpcRows as Record<string, unknown>[];
      }
    } else {
      throw new Error(error.message);
    }

    const userIds = Array.from(
      new Set(rows.map((r) => String(r[vr.userIdCol] ?? '')).filter(Boolean))
    );
    const userMap = new Map<string, AppUser>();
    if (schema.users && userIds.length > 0) {
      const u = schema.users;
      const { data: uRows } = await supabase.from(u.table).select('*').in(u.idCol, userIds);
      if (uRows) {
        for (const ur of uRows as Record<string, unknown>[]) {
          const norm = normalizeUser(ur, u);
          userMap.set(norm.id, norm);
        }
      }
    }

    for (const r of rows) {
      const uid = String(r[vr.userIdCol] ?? '');
      if (!uid || byUserId.has(uid)) continue; // Prevent duplicate user rows
      const user = userMap.get(uid);
      const rawStatus = String(r[vr.statusCol] ?? 'pending').toLowerCase();
      let status: VerificationState =
        rawStatus === 'verified' || rawStatus === 'approved'
          ? 'verified'
          : rawStatus === 'rejected'
          ? 'rejected'
          : rawStatus === 'revoked'
          ? 'revoked'
          : 'pending';

      // Keep in sync with user's authoritative verified flag if user is verified
      if (user?.isVerified) status = 'verified';

      byUserId.set(uid, {
        id: String(r[vr.idCol] ?? ''),
        userId: uid,
        userName: user?.name || '',
        userUsername: user?.username || '',
        userEmail: user?.email || '',
        userAvatarUrl: user?.avatarUrl || '',
        followersCount: user?.followersCount ?? 0,
        videoCount: user?.videoCount ?? 0,
        status,
        note: getStr(r, vr.noteCol),
        documentUrl: getStr(r, vr.documentUrlCol),
        createdAt: vr.createdAtCol ? (r[vr.createdAtCol] as string | null) ?? null : null,
        reviewedAt: vr.reviewedAtCol ? (r[vr.reviewedAtCol] as string | null) ?? null : null,
      });
    }
  }

  // 2. Merge verified / pending / rejected / revoked users directly from users table
  // Ensures any user verified from UsersPage or DB automatically appears in Verified Users!
  if (schema.users) {
    const u = schema.users;
    let uQuery = supabase.from(u.table).select('*').limit(500);
    if (u.verifiedCol && u.verificationStatusCol) {
      uQuery = uQuery.or(
        `${u.verifiedCol}.eq.true,${u.verificationStatusCol}.in.(pending,verified,rejected,revoked)`
      );
    } else if (u.verificationStatusCol) {
      uQuery = uQuery.in(u.verificationStatusCol, ['pending', 'verified', 'rejected', 'revoked']);
    } else if (u.verifiedCol) {
      uQuery = uQuery.eq(u.verifiedCol, true);
    }
    if (u.createdAtCol) uQuery = uQuery.order(u.createdAtCol, { ascending: false });

    const { data: uData } = await uQuery;
    if (uData) {
      for (const ur of uData as Record<string, unknown>[]) {
        const user = normalizeUser(ur, u);
        if (user.verificationStatus === 'unverified') continue;
        const existing = byUserId.get(user.id);
        if (existing) {
          if (user.isVerified) existing.status = 'verified';
          continue;
        }
        byUserId.set(user.id, {
          id: user.id,
          userId: user.id,
          userName: user.name,
          userUsername: user.username,
          userEmail: user.email,
          userAvatarUrl: user.avatarUrl,
          followersCount: user.followersCount,
          videoCount: user.videoCount,
          status: user.verificationStatus,
          note: '',
          documentUrl: '',
          createdAt: user.joinedAt,
          reviewedAt: null,
        });
      }
    }
  }

  const allRecords = Array.from(byUserId.values());
  if (statusFilter === 'all') return allRecords;
  return allRecords.filter((rec) => rec.status === statusFilter);
}

// ---------------------------------------------------------------------------
// COMMENTS
// ---------------------------------------------------------------------------

export async function fetchCommentsPage(
  schema: SchemaInspectionResult,
  page: number,
  pageSize: number,
  search: string
): Promise<{ comments: CommentRecord[]; total: number }> {
  const cm = schema.comments;
  if (!cm) return { comments: [], total: 0 };
  const supabase = getSupabaseClient();

  let query = supabase.from(cm.table).select('*', { count: 'exact' });
  const term = search.trim();
  if (term) {
    query = query.ilike(cm.contentCol, `%${term}%`);
  }
  if (cm.createdAtCol) query = query.order(cm.createdAtCol, { ascending: false });
  const from = (page - 1) * pageSize;
  query = query.range(from, from + pageSize - 1);

  const { data, count, error } = await query;
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as Record<string, unknown>[];

  const userIds = Array.from(new Set(rows.map((r) => String(r[cm.userIdCol] ?? '')).filter(Boolean)));
  const videoIds = Array.from(new Set(rows.map((r) => String(r[cm.videoIdCol] ?? '')).filter(Boolean)));

  const userMap = new Map<string, AppUser>();
  if (schema.users && userIds.length > 0) {
    const u = schema.users;
    const { data: uRows } = await supabase.from(u.table).select('*').in(u.idCol, userIds);
    if (uRows) {
      for (const ur of uRows as Record<string, unknown>[]) {
        const norm = normalizeUser(ur, u);
        userMap.set(norm.id, norm);
      }
    }
  }

  const videoMap = new Map<string, { caption: string; thumb: string }>();
  if (schema.videos && videoIds.length > 0) {
    const v = schema.videos;
    const { data: vRows } = await supabase
      .from(v.table)
      .select([v.idCol, v.captionCol, v.thumbnailUrlCol].filter(Boolean).join(','))
      .in(v.idCol, videoIds);
    if (vRows) {
      for (const vr of vRows as unknown as Record<string, unknown>[]) {
        videoMap.set(String(vr[v.idCol]), {
          caption: getStr(vr, v.captionCol),
          thumb: getStr(vr, v.thumbnailUrlCol),
        });
      }
    }
  }

  return {
    comments: rows.map((r) => {
      const uid = String(r[cm.userIdCol] ?? '');
      const vid = String(r[cm.videoIdCol] ?? '');
      const u = userMap.get(uid);
      const v = videoMap.get(vid);
      return {
        id: String(r[cm.idCol] ?? ''),
        videoId: vid,
        videoCaption: v?.caption || '',
        videoThumbnailUrl: v?.thumb || '',
        userId: uid,
        userName: u?.name || '',
        userUsername: u?.username || '',
        userAvatarUrl: u?.avatarUrl || '',
        content: getStr(r, cm.contentCol),
        createdAt: cm.createdAtCol ? (r[cm.createdAtCol] as string | null) ?? null : null,
      };
    }),
    total: count ?? rows.length,
  };
}

export async function deleteComment(
  schema: SchemaInspectionResult,
  commentId: string
): Promise<void> {
  const cm = schema.comments;
  if (!cm) throw new Error('Comments table not detected.');
  const supabase = getSupabaseClient();
  const { error } = await supabase.from(cm.table).delete().eq(cm.idCol, commentId);
  if (error) throw new Error(error.message);
}

// ---------------------------------------------------------------------------
// REPORTS
// ---------------------------------------------------------------------------

export async function fetchReportsPage(
  schema: SchemaInspectionResult,
  statusFilter: string
): Promise<ReportRecord[]> {
  const rp = schema.reports;
  if (!rp) return [];
  const supabase = getSupabaseClient();

  let query = supabase.from(rp.table).select('*');
  if (statusFilter !== 'all' && rp.statusCol) {
    query = query.eq(rp.statusCol, statusFilter);
  }
  if (rp.createdAtCol) query = query.order(rp.createdAtCol, { ascending: false });
  const { data, error } = await query.limit(200);
  if (error) throw new Error(error.message);

  const rows = (data ?? []) as Record<string, unknown>[];
  const userIds = new Set<string>();
  const videoIds = new Set<string>();
  for (const r of rows) {
    if (rp.reporterIdCol && r[rp.reporterIdCol]) userIds.add(String(r[rp.reporterIdCol]));
    if (rp.reportedUserIdCol && r[rp.reportedUserIdCol])
      userIds.add(String(r[rp.reportedUserIdCol]));
    if (rp.reportedVideoIdCol && r[rp.reportedVideoIdCol])
      videoIds.add(String(r[rp.reportedVideoIdCol]));
  }

  const userMap = new Map<string, AppUser>();
  if (schema.users && userIds.size > 0) {
    const u = schema.users;
    const { data: uRows } = await supabase
      .from(u.table)
      .select('*')
      .in(u.idCol, Array.from(userIds));
    if (uRows) {
      for (const ur of uRows as Record<string, unknown>[]) {
        const norm = normalizeUser(ur, u);
        userMap.set(norm.id, norm);
      }
    }
  }

  const videoMap = new Map<string, string>();
  if (schema.videos && videoIds.size > 0) {
    const v = schema.videos;
    const { data: vRows } = await supabase
      .from(v.table)
      .select([v.idCol, v.captionCol].filter(Boolean).join(','))
      .in(v.idCol, Array.from(videoIds));
    if (vRows) {
      for (const vr of vRows as unknown as Record<string, unknown>[]) {
        videoMap.set(String(vr[v.idCol]), getStr(vr, v.captionCol));
      }
    }
  }

  return rows.map((r) => {
    const repId = rp.reporterIdCol ? ((r[rp.reporterIdCol] as string | null) ?? null) : null;
    const targetUid = rp.reportedUserIdCol
      ? ((r[rp.reportedUserIdCol] as string | null) ?? null)
      : null;
    const targetVid = rp.reportedVideoIdCol
      ? ((r[rp.reportedVideoIdCol] as string | null) ?? null)
      : null;

    const rawStatus = (rp.statusCol ? String(r[rp.statusCol] ?? 'pending') : 'pending').toLowerCase();
    const status: ReportRecord['status'] =
      rawStatus === 'reviewing' || rawStatus === 'resolved' || rawStatus === 'rejected'
        ? rawStatus
        : 'pending';

    return {
      id: String(r[rp.idCol] ?? ''),
      reporterId: repId,
      reporterUsername: repId ? userMap.get(repId)?.username || userMap.get(repId)?.name || '' : '',
      reportedUserId: targetUid,
      reportedUsername: targetUid
        ? userMap.get(targetUid)?.username || userMap.get(targetUid)?.name || ''
        : '',
      reportedVideoId: targetVid,
      reportedVideoCaption: targetVid ? videoMap.get(targetVid) || '' : '',
      reason: getStr(r, rp.reasonCol),
      details: getStr(r, rp.detailsCol),
      status,
      createdAt: rp.createdAtCol ? (r[rp.createdAtCol] as string | null) ?? null : null,
      resolvedAt: rp.resolvedAtCol ? (r[rp.resolvedAtCol] as string | null) ?? null : null,
    };
  });
}

export async function updateReportStatus(
  schema: SchemaInspectionResult,
  reportId: string,
  status: ReportRecord['status']
): Promise<void> {
  const rp = schema.reports;
  if (!rp) throw new Error('Reports table not detected.');
  const supabase = getSupabaseClient();
  const payload: Record<string, unknown> = {};
  if (rp.statusCol) payload[rp.statusCol] = status;
  if (rp.resolvedAtCol && (status === 'resolved' || status === 'rejected')) {
    payload[rp.resolvedAtCol] = new Date().toISOString();
  }
  const { error } = await supabase.from(rp.table).update(payload).eq(rp.idCol, reportId);
  if (error) throw new Error(error.message);
}

// ---------------------------------------------------------------------------
// ADMIN MANAGEMENT
// ---------------------------------------------------------------------------

export async function fetchBladeAdmins(): Promise<AdminRecord[]> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('blade_admins')
    .select('*')
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);

  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    email: String(r.email ?? ''),
    username: String(r.username ?? ''),
    role: (r.role as AdminRecord['role']) || 'admin',
    isActive: Boolean(r.is_active),
    createdAt: (r.created_at as string | null) ?? null,
    lastSignInAt: null,
  }));
}

export async function addBladeAdmin(params: {
  email: string;
  username: string;
  role: AdminRecord['role'];
}): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.rpc('add_blade_admin_by_email', {
    p_email: params.email.trim(),
    p_username: params.username.trim(),
    p_role: params.role,
  });
  if (error) throw new Error(error.message);
}

export async function toggleBladeAdminActive(
  adminId: string,
  isActive: boolean,
  currentAdminUserId: string,
  targetUserId: string
): Promise<void> {
  if (!isActive && currentAdminUserId === targetUserId) {
    throw new Error('You cannot deactivate your own active administrator session.');
  }
  const supabase = getSupabaseClient();
  const { error } = await supabase
    .from('blade_admins')
    .update({ is_active: isActive, updated_at: new Date().toISOString() })
    .eq('id', adminId);
  if (error) throw new Error(error.message);
}
