import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  Cpu,
  Database,
  Eye,
  Film,
  History,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  ScanSearch,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Timer,
  Trash2,
} from 'lucide-react';
import { SqlSetupModal } from '../components/SqlSetupModal';
import { Avatar } from '../components/ui/Avatar';
import { ConfirmModal } from '../components/ui/ConfirmModal';
import { KpiGridSkeleton, TableSkeleton } from '../components/ui/Skeletons';
import { VideoStatusLabel } from '../components/ui/StatusText';
import { useToast } from '../components/ui/ToastProvider';
import { VideoPlayerModal } from '../components/ui/VideoPlayerModal';
import {
  formatCompactNumber,
  formatDate,
  formatDateTime,
  isSafeHttpUrl,
} from '../lib/formatters';
import { inspectSupabaseSchema } from '../lib/schemaInspector';
import { getSupabaseClient } from '../lib/supabaseClient';
import {
  DEFAULT_MODERATION_POLICY_SETTINGS,
  clearCompletedModerationQueue,
  deleteVideoRecord,
  enqueueBackgroundModerationScan,
  fetchAllVideosForAdultScan,
  fetchAutoScannerStatus,
  fetchModerationEngineStatus,
  fetchModerationQueueStatus,
  fetchModerationScanHistory,
  fetchModerationSettings,
  hardDeleteVideosBatch,
  manualBlockAdultVideo,
  normalizeModerationPolicySettings,
  saveModerationSettings,
  scanVideoForAdultContent,
  startAutoScanner,
  stopAutoScanner,
  subscribeModerationRealtimeStream,
  unblockApproveVideo,
} from '../services/adminApi';
import type {
  AutoScannerStatusResponse,
  ModerationClassification,
  ModerationEngineStatus,
  ModerationPolicySettings,
  ModerationQueueSnapshot,
  ModerationScanHistoryRecord,
  SchemaInspectionResult,
  VideoRecord,
} from '../types/blade';

interface ModerationPageProps {
  schema: SchemaInspectionResult;
  onSelectUser: (userId: string) => void;
  onSchemaUpdated?: (next: SchemaInspectionResult) => void;
}

type ModerationTab = 'all' | 'adult' | 'blocked' | 'safe' | 'history' | 'settings';

function resolveEffectiveClassification(v: VideoRecord): ModerationClassification {
  if (v.moderationClassification && v.moderationClassification !== 'unscanned') {
    return v.moderationClassification;
  }
  if (v.isAdultFlagged) return 'adult_content';
  if (v.adultScannedAt) return 'safe';
  return 'unscanned';
}

function isVideoBlocked(v: VideoRecord): boolean {
  return v.status === 'blocked' || Boolean(v.autoBlocked);
}

function isVideoPendingReview(v: VideoRecord): boolean {
  const cls = resolveEffectiveClassification(v);
  return cls === 'suspicious' || cls === 'pending_review';
}

function ClassificationBadge({ video }: { video: VideoRecord }) {
  const cls = resolveEffectiveClassification(video);
  const blocked = isVideoBlocked(video);

  if (cls === 'adult_content' || video.isAdultFlagged) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold text-red-700 bg-red-50 border border-red-200 rounded">
        <ShieldAlert className="w-3 h-3 shrink-0" />
        {blocked ? 'Adult · Auto-Blocked' : 'Adult Content'}
      </span>
    );
  }
  if (cls === 'suspicious') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded">
        {video.status === 'hidden' ? 'Restricted · Suspicious' : 'Suspicious'}
      </span>
    );
  }
  if (cls === 'pending_review') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded">
        Restricted · Manual Review
      </span>
    );
  }
  if (cls === 'safe') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded">
        <ShieldCheck className="w-3 h-3 shrink-0" />
        Safe · Approved
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium text-zinc-600 bg-zinc-100 border border-zinc-200 rounded">
      Unscanned
    </span>
  );
}

function ActionTakenLabel({ action }: { action: string }) {
  const norm = action.toLowerCase();
  if (norm === 'auto_blocked') {
    return <span className="font-semibold text-red-700">Auto-Blocked</span>;
  }
  if (norm === 'manual_blocked') {
    return <span className="font-semibold text-red-700">Manual Block</span>;
  }
  if (norm === 'quarantined') {
    return <span className="font-semibold text-amber-700">Quarantined (Hidden)</span>;
  }
  if (norm === 'flagged_only') {
    return <span className="font-semibold text-red-600">Flagged for Review</span>;
  }
  if (norm === 'manual_unblocked' || norm === 'approved_safe') {
    return <span className="font-semibold text-emerald-700">Unblocked &amp; Approved</span>;
  }
  if (norm === 'safe') {
    return <span className="font-semibold text-emerald-700">Marked Safe</span>;
  }
  return <span className="font-medium text-zinc-700">{action || 'Scanned'}</span>;
}

export function ModerationPage({
  schema,
  onSelectUser,
  onSchemaUpdated,
}: ModerationPageProps) {
  const { pushToast } = useToast();

  const [activeTab, setActiveTab] = useState<ModerationTab>('all');
  const [allSubFilter, setAllSubFilter] = useState<'all' | 'pending_review' | 'unscanned'>('all');
  const [searchTerm, setSearchTerm] = useState('');

  const [videos, setVideos] = useState<VideoRecord[]>([]);
  const [history, setHistory] = useState<ModerationScanHistoryRecord[]>([]);
  const [settings, setSettings] = useState<ModerationPolicySettings>({
    ...DEFAULT_MODERATION_POLICY_SETTINGS,
  });
  const [settingsDraft, setSettingsDraft] = useState<ModerationPolicySettings>({
    ...DEFAULT_MODERATION_POLICY_SETTINGS,
  });

  const [engineStatus, setEngineStatus] = useState<ModerationEngineStatus | null>(null);
  const [queueSnapshot, setQueueSnapshot] = useState<ModerationQueueSnapshot | null>(null);
  const [autoScannerStatus, setAutoScannerStatus] = useState<AutoScannerStatusResponse | null>(
    null
  );
  const [autoScannerBusy, setAutoScannerBusy] = useState(false);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [enqueuing, setEnqueuing] = useState(false);
  const [scanningVideoId, setScanningVideoId] = useState<string | null>(null);
  const [busyVideoId, setBusyVideoId] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmDeleteSelectedOpen, setConfirmDeleteSelectedOpen] = useState(false);
  const [confirmDeleteAllAdultOpen, setConfirmDeleteAllAdultOpen] = useState(false);
  const [bulkDeleteProgress, setBulkDeleteProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const [previewVideo, setPreviewVideo] = useState<VideoRecord | null>(null);
  const [videoToBlock, setVideoToBlock] = useState<VideoRecord | null>(null);
  const [videoToDelete, setVideoToDelete] = useState<VideoRecord | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [showSqlModal, setShowSqlModal] = useState(false);

  const prevProcessingCountRef = useRef<number>(0);
  const hasLoadedOnceRef = useRef<boolean>(false);

  const needsModerationSqlV15 =
    !schema.rawRpcs.includes('admin_record_moderation_result') ||
    !schema.rawRpcs.includes('admin_unblock_approve_video') ||
    !schema.rawRpcs.includes('admin_get_moderation_history') ||
    !schema.rawRpcs.includes('is_video_publicly_visible') ||
    !schema.rawTables.moderation_scan_history ||
    (schema.migrationVersion ?? 0) < 15;

  const loadAll = useCallback(
    async (silent = false) => {
      if (!silent) {
        if (!hasLoadedOnceRef.current) setLoading(true);
        else setRefreshing(true);
      }
      if (!silent) setError(null);
      try {
        const [allVideos, scanHistory, modSettings, statusRes, queueRes, autoRes] =
          await Promise.all([
            fetchAllVideosForAdultScan(schema),
            fetchModerationScanHistory(200).catch(() => []),
            fetchModerationSettings(),
            fetchModerationEngineStatus().catch(() => null),
            fetchModerationQueueStatus().catch(() => null),
            fetchAutoScannerStatus().catch(() => null),
          ]);

        hasLoadedOnceRef.current = true;
        setVideos(allVideos);
        setHistory(scanHistory);
        setSettings(modSettings);
        if (!silent) {
          setSettingsDraft(modSettings);
        }
        if (statusRes) {
          setEngineStatus(statusRes);
          setQueueSnapshot(statusRes.queue);
        } else if (queueRes) {
          setQueueSnapshot(queueRes);
        }
        if (autoRes) {
          setAutoScannerStatus(autoRes);
        }
      } catch (err) {
        if (!silent) {
          setError(err instanceof Error ? err.message : 'Failed to load moderation data.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [schema]
  );

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  // Realtime DB sync on videos & moderation_scan_history tables + SSE server push
  useEffect(() => {
    if (!schema.videos) return;
    const supabase = getSupabaseClient();
    const channel = supabase.channel('blade-moderation-realtime');

    channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: schema.videos.table },
      () => void loadAll(true)
    );

    if (schema.rawTables.moderation_scan_history) {
      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'moderation_scan_history' },
        () => void loadAll(true)
      );
    }

    channel.subscribe();

    const stopSse = subscribeModerationRealtimeStream({
      onScannerStatus: (nextStatus) => {
        setAutoScannerStatus(nextStatus);
      },
      onVideosUpdated: () => {
        void loadAll(true);
      },
    });

    // Silent safety-net sync so newly uploaded videos also appear without refresh if WebSocket drops
    const fallbackSyncTimer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void loadAll(true);
      }
    }, 10_000);

    return () => {
      clearInterval(fallbackSyncTimer);
      stopSse();
      void supabase.removeChannel(channel);
    };
  }, [schema.videos, schema.rawTables.moderation_scan_history, loadAll]);

  // Poll background moderation queue while jobs are queued or scanning
  const activeQueueCount =
    (queueSnapshot?.queued ?? 0) + (queueSnapshot?.processing ?? 0);

  useEffect(() => {
    const prevActive = prevProcessingCountRef.current;
    prevProcessingCountRef.current = activeQueueCount;
    if (prevActive > 0 && activeQueueCount === 0) {
      void loadAll(true);
    }
  }, [activeQueueCount, loadAll]);

  useEffect(() => {
    if (activeQueueCount <= 0) return;
    const interval = setInterval(() => {
      void fetchModerationQueueStatus()
        .then((snap) => {
          setQueueSnapshot(snap);
          void loadAll(true);
        })
        .catch(() => undefined);
    }, 2500);
    return () => clearInterval(interval);
  }, [activeQueueCount, loadAll]);

  // Computed KPI stats
  const kpis = useMemo(() => {
    let scannedCount = 0;
    let adultCount = 0;
    let autoBlockedCount = 0;
    let blockedTotalCount = 0;
    let safeCount = 0;
    let pendingReviewCount = 0;

    for (const v of videos) {
      const cls = resolveEffectiveClassification(v);
      if (v.adultScannedAt || cls !== 'unscanned') scannedCount += 1;
      if (cls === 'adult_content' || v.isAdultFlagged) adultCount += 1;
      if (v.autoBlocked || (v.status === 'blocked' && v.isAdultFlagged)) autoBlockedCount += 1;
      if (isVideoBlocked(v)) blockedTotalCount += 1;
      if (cls === 'safe') safeCount += 1;
      if (isVideoPendingReview(v)) pendingReviewCount += 1;
    }

    return {
      totalVideos: videos.length,
      scannedCount,
      adultCount,
      autoBlockedCount,
      blockedTotalCount,
      safeCount,
      pendingReviewCount,
      unscannedCount: Math.max(0, videos.length - scannedCount),
    };
  }, [videos]);

  const activeQueueIds = useMemo(
    () =>
      new Set([
        ...(queueSnapshot?.activeVideoIds ?? []),
        ...(autoScannerStatus?.progress.activeVideoIds ?? []),
      ]),
    [queueSnapshot, autoScannerStatus]
  );

  // Filtered list for the active video tab
  const filteredVideos = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();

    return videos.filter((v) => {
      const cls = resolveEffectiveClassification(v);
      const blocked = isVideoBlocked(v);

      if (activeTab === 'adult') {
        if (cls !== 'adult_content' && !v.isAdultFlagged) return false;
      } else if (activeTab === 'blocked') {
        if (!blocked) return false;
      } else if (activeTab === 'safe') {
        if (cls !== 'safe') return false;
      } else if (activeTab === 'all') {
        if (allSubFilter === 'pending_review' && !isVideoPendingReview(v)) return false;
        if (allSubFilter === 'unscanned' && (Boolean(v.adultScannedAt) || cls !== 'unscanned')) {
          return false;
        }
      }

      if (!term) return true;
      const haystack = [
        v.caption,
        v.description,
        v.ownerUsername,
        v.ownerName,
        v.categoryName,
        v.adultFlagReason,
        v.blockedReason ?? '',
        v.id,
        ...(v.detectedLabels ?? []),
      ]
        .join(' ')
        .toLowerCase();

      return haystack.includes(term);
    });
  }, [videos, activeTab, allSubFilter, searchTerm]);

  const filteredHistory = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    if (!term) return history;
    return history.filter((item) =>
      [item.caption, item.videoId, item.classification, item.actionTaken, item.reason, item.engine]
        .join(' ')
        .toLowerCase()
        .includes(term)
    );
  }, [history, searchTerm]);

  const adultVideosList = useMemo(
    () =>
      videos.filter((v) => {
        const cls = resolveEffectiveClassification(v);
        return cls === 'adult_content' || v.isAdultFlagged;
      }),
    [videos]
  );

  const handleEnqueueScan = async (onlyUnscanned: boolean) => {
    setEnqueuing(true);
    try {
      const targets = onlyUnscanned ? videos.filter((v) => !v.adultScannedAt) : videos;
      if (targets.length === 0) {
        pushToast({
          title: onlyUnscanned ? 'No unscanned videos pending' : 'No videos available',
          description: onlyUnscanned
            ? 'Every uploaded video already has a moderation scan record.'
            : 'Upload a video first to run scanning.',
          variant: 'info',
        });
        return;
      }

      const res = await enqueueBackgroundModerationScan(targets, settings, !onlyUnscanned);
      setQueueSnapshot(res.queue);
      pushToast({
        title: `Enqueued ${res.enqueuedCount} video(s) in background queue`,
        description:
          res.skippedDuplicates > 0
            ? `${res.skippedDuplicates} already queued/processed. FFmpeg + local NudeNet running automatically.`
            : 'FFmpeg frame extraction and local NudeNet moderation are running in background.',
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Unable to enqueue background scan',
        description: err instanceof Error ? err.message : 'Queue request failed.',
        variant: 'error',
      });
    } finally {
      setEnqueuing(false);
    }
  };

  const handleToggleAutoScanner = async () => {
    const nextEnabled = !autoScannerStatus?.config.enabled;
    setAutoScannerBusy(true);
    try {
      const updated = nextEnabled
        ? await startAutoScanner({ runImmediately: true, schema })
        : await stopAutoScanner();
      setAutoScannerStatus(updated);
      pushToast({
        title: nextEnabled ? 'Auto Scanner turned ON' : 'Auto Scanner turned OFF',
        description: nextEnabled
          ? 'Newly uploaded videos will be detected, scanned, and moderated automatically on the server.'
          : 'Background automatic scanning paused. Manual Scanner remains active.',
        variant: nextEnabled ? 'success' : 'info',
      });
    } catch (err) {
      pushToast({
        title: 'Failed to update Auto Scanner',
        description: err instanceof Error ? err.message : 'Unable to toggle Auto Scanner.',
        variant: 'error',
      });
    } finally {
      setAutoScannerBusy(false);
    }
  };

  const handleScanSingle = async (video: VideoRecord) => {
    setScanningVideoId(video.id);
    try {
      const verdict = await scanVideoForAdultContent(schema, video, undefined, settings);
      const cls = verdict.classification ?? (verdict.flagged ? 'adult_content' : 'safe');
      pushToast({
        title: verdict.autoBlocked
          ? `Adult Content Detected (${verdict.confidence}%) — Auto-Blocked`
          : verdict.quarantined
          ? `Uncertain Video (${verdict.confidence}%) — Quarantined for Review`
          : cls === 'adult_content'
          ? `Adult Content Flagged (${verdict.confidence}%)`
          : `Verified Safe (${verdict.confidence}% risk)`,
        description: verdict.reason || video.caption || video.id,
        variant: verdict.flagged || verdict.quarantined ? 'info' : 'success',
      });
      await loadAll(true);
    } catch (err) {
      pushToast({
        title: 'Video scan failed',
        description: err instanceof Error ? err.message : 'Unable to scan video.',
        variant: 'error',
      });
    } finally {
      setScanningVideoId(null);
    }
  };

  const handleUnblockApprove = async (video: VideoRecord) => {
    setBusyVideoId(video.id);
    try {
      await unblockApproveVideo(schema, video);
      pushToast({
        title: 'Video unblocked & approved as Safe',
        description: `${video.caption || video.id} is now published and visible.`,
        variant: 'success',
      });
      await loadAll(true);
    } catch (err) {
      pushToast({
        title: 'Unblock failed',
        description: err instanceof Error ? err.message : 'Unable to unblock video.',
        variant: 'error',
      });
    } finally {
      setBusyVideoId(null);
    }
  };

  const handleConfirmBlock = async () => {
    if (!videoToBlock) return;
    setActionBusy(true);
    try {
      await manualBlockAdultVideo(schema, videoToBlock);
      pushToast({
        title: 'Video blocked from normal users',
        description: videoToBlock.caption || videoToBlock.id,
        variant: 'info',
      });
      setVideoToBlock(null);
      await loadAll(true);
    } catch (err) {
      pushToast({
        title: 'Block action failed',
        description: err instanceof Error ? err.message : 'Unable to block video.',
        variant: 'error',
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleConfirmDeleteSingle = async () => {
    if (!videoToDelete) return;
    setActionBusy(true);
    try {
      await deleteVideoRecord(schema, videoToDelete, 'hard');
      pushToast({
        title: 'Video permanently deleted',
        description: 'Removed from database records and Cloudflare R2 / Supabase Storage.',
        variant: 'success',
      });
      setSelectedIds((prev) => {
        if (!prev.has(videoToDelete.id)) return prev;
        const next = new Set(prev);
        next.delete(videoToDelete.id);
        return next;
      });
      setVideoToDelete(null);
      await loadAll(true);
    } catch (err) {
      pushToast({
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Unable to delete video.',
        variant: 'error',
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleConfirmDeleteSelected = async () => {
    const targets = videos.filter((v) => selectedIds.has(v.id));
    if (targets.length === 0) {
      setConfirmDeleteSelectedOpen(false);
      return;
    }
    setBulkDeleteProgress({ done: 0, total: targets.length });
    try {
      const res = await hardDeleteVideosBatch(schema, targets, (done, tot) =>
        setBulkDeleteProgress({ done, total: tot })
      );
      setConfirmDeleteSelectedOpen(false);
      setSelectedIds(new Set());
      pushToast({
        title:
          res.failed.length > 0
            ? `Deleted ${res.deletedCount} video(s), ${res.failed.length} failed`
            : `${res.deletedCount} selected video(s) permanently deleted`,
        description:
          res.failed[0]?.error || 'Database records and storage media removed.',
        variant: res.failed.length > 0 ? 'error' : 'success',
      });
      await loadAll(true);
    } finally {
      setBulkDeleteProgress(null);
    }
  };

  const handleConfirmDeleteAllAdult = async () => {
    if (adultVideosList.length === 0) {
      setConfirmDeleteAllAdultOpen(false);
      return;
    }
    setBulkDeleteProgress({ done: 0, total: adultVideosList.length });
    try {
      const res = await hardDeleteVideosBatch(schema, adultVideosList, (done, tot) =>
        setBulkDeleteProgress({ done, total: tot })
      );
      setConfirmDeleteAllAdultOpen(false);
      setSelectedIds(new Set());
      pushToast({
        title:
          res.failed.length > 0
            ? `Deleted ${res.deletedCount} adult video(s), ${res.failed.length} failed`
            : `All ${res.deletedCount} adult video(s) deleted`,
        description:
          res.failed[0]?.error || 'Database records and storage media permanently removed.',
        variant: res.failed.length > 0 ? 'error' : 'success',
      });
      await loadAll(true);
    } finally {
      setBulkDeleteProgress(null);
    }
  };

  const handleSaveModerationSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const saved = await saveModerationSettings(settingsDraft);
      setSettings(saved);
      setSettingsDraft(saved);
      pushToast({
        title: 'Moderation & Auto-Block settings saved',
        description: `Auto-Block ${saved.autoBlockEnabled ? 'ON' : 'OFF'} at >=${saved.adultConfidenceThreshold}% confidence · ${saved.framesPerVideo} frames/video.`,
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Failed to save settings',
        description: err instanceof Error ? err.message : 'Database save error.',
        variant: 'error',
      });
    } finally {
      setSavingSettings(false);
    }
  };

  const toggleSelectRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allVisibleSelected =
    filteredVideos.length > 0 && filteredVideos.every((v) => selectedIds.has(v.id));

  const toggleSelectAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        filteredVideos.forEach((v) => next.delete(v.id));
      } else {
        filteredVideos.forEach((v) => next.add(v.id));
      }
      return next;
    });
  };

  const engineLabel =
    engineStatus?.activeLocalEngine === 'nudenet-local-onnx'
      ? 'NudeNet v3 ONNX (Local · Free)'
      : engineStatus?.activeLocalEngine === 'nudenet-python'
      ? 'NudeNet Python Worker (Local · Free)'
      : 'Local NudeNet Unavailable';

  const tabs: Array<{ id: ModerationTab; label: string; count?: number }> = [
    { id: 'all', label: 'All Videos', count: kpis.totalVideos },
    { id: 'adult', label: 'Adult Content', count: kpis.adultCount },
    { id: 'blocked', label: 'Blocked Videos', count: kpis.blockedTotalCount },
    { id: 'safe', label: 'Safe Videos', count: kpis.safeCount },
    { id: 'history', label: 'Scan History', count: history.length },
    { id: 'settings', label: 'Moderation Settings' },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-zinc-950">
            ADULT CONTENT &amp; AUTO-BLOCK
          </h1>
          <p className="text-sm text-zinc-600 mt-0.5">
            Automatic FFmpeg multi-frame extraction and local open-source NudeNet moderation.
            Adult videos are auto-blocked when thresholds are met and never deleted automatically.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void loadAll(false)}
            disabled={loading || refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-zinc-800 bg-white border border-zinc-300 rounded-md hover:bg-zinc-50 transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>

          <button
            type="button"
            disabled={enqueuing || loading}
            onClick={() => void handleEnqueueScan(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            {enqueuing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <ScanSearch className="w-3.5 h-3.5" />
            )}
            Scan Unscanned ({kpis.unscannedCount})
          </button>

          <button
            type="button"
            disabled={enqueuing || loading || kpis.totalVideos === 0}
            onClick={() => void handleEnqueueScan(false)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <ScanSearch className="w-3.5 h-3.5" />
            Force Rescan All
          </button>
        </div>
      </div>

      {/* Live AI Engine & Background Queue Strip */}
      <div className="bg-zinc-950 text-white border border-zinc-800 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-red-500 shrink-0" />
            <span className="text-zinc-400">Primary Engine:</span>
            <span className="font-semibold text-white">{engineLabel}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-zinc-400">FFmpeg / FFprobe:</span>
            <span
              className={`font-semibold ${
                engineStatus?.ffmpegAvailable && engineStatus?.ffprobeAvailable
                  ? 'text-emerald-400'
                  : 'text-amber-400'
              }`}
            >
              {engineStatus
                ? engineStatus.ffmpegAvailable && engineStatus.ffprobeAvailable
                  ? 'Ready'
                  : 'Missing binary'
                : 'Checking…'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-zinc-400">Auto-Block:</span>
            <span
              className={`font-semibold tabular-nums ${
                settings.autoBlockEnabled ? 'text-red-400' : 'text-zinc-300'
              }`}
            >
              {settings.autoBlockEnabled
                ? `ON (>=${settings.adultConfidenceThreshold}%)`
                : 'OFF (Flag Only)'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-zinc-400">Gemini Fallback:</span>
            <span className="font-medium text-zinc-300">
              {settings.useGeminiFallback
                ? engineStatus?.geminiFallbackConfigured
                  ? 'Enabled (Optional)'
                  : 'Enabled (No API key)'
                : 'Disabled (Local Only)'}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs tabular-nums">
          {activeQueueCount > 0 && (
            <span className="inline-flex items-center gap-1.5 text-red-400 font-semibold">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Background Queue: {queueSnapshot?.processing ?? 0} scanning ·{' '}
              {queueSnapshot?.queued ?? 0} queued
            </span>
          )}
          {queueSnapshot && (queueSnapshot.completed > 0 || queueSnapshot.failed > 0) && (
            <>
              <span className="text-zinc-400">
                Done: <strong className="text-white">{queueSnapshot.completed}</strong>
                {queueSnapshot.failed > 0 && (
                  <>
                    {' '}
                    · Failed: <strong className="text-amber-400">{queueSnapshot.failed}</strong>
                  </>
                )}
              </span>
              <button
                type="button"
                onClick={() =>
                  void clearCompletedModerationQueue()
                    .then(setQueueSnapshot)
                    .catch(() => undefined)
                }
                className="text-zinc-400 hover:text-white underline text-[11px]"
              >
                Clear queue log
              </button>
            </>
          )}
        </div>
      </div>

      {/* Separate Auto Scanner (Automatic Background Mode) Control */}
      <div className="bg-white border border-zinc-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <div
            className={`w-9 h-9 rounded-md flex items-center justify-center shrink-0 border ${
              autoScannerStatus?.config.enabled
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                : 'bg-zinc-100 border-zinc-200 text-zinc-600'
            }`}
          >
            <Timer className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-bold text-zinc-950">Auto Scanner</span>
              <span
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-bold rounded border ${
                  autoScannerStatus?.config.enabled
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-zinc-100 text-zinc-600 border-zinc-200'
                }`}
              >
                {autoScannerStatus?.progress.running && (
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                )}
                {autoScannerStatus?.config.enabled ? 'ON' : 'OFF'}
              </span>
              {autoScannerStatus && autoScannerStatus.config.totalAutoScanned > 0 && (
                <span className="text-xs text-zinc-500 tabular-nums">
                  {formatCompactNumber(autoScannerStatus.config.totalAutoScanned)} auto-scanned
                </span>
              )}
              {autoScannerStatus?.config.lastScanAt && (
                <span className="text-xs text-zinc-400">
                  · Last run {formatDateTime(autoScannerStatus.config.lastScanAt)}
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-600 mt-0.5">
              {autoScannerStatus?.progress.running
                ? `Auto-scanning in background (${autoScannerStatus.progress.processedInBatch}/${autoScannerStatus.progress.totalInBatch})…`
                : autoScannerStatus?.config.enabled
                  ? 'Runs in the server background even when the Admin Panel or browser is closed. Automatically detects, scans, approves Safe, blocks Adult, and restricts Uncertain uploads.'
                  : 'Paused. Turn ON to automatically detect, scan, and moderate newly uploaded videos in the server background without manual clicks.'}
            </p>
            {autoScannerStatus?.config.lastError && (
              <p className="text-xs text-red-600 mt-1">{autoScannerStatus.config.lastError}</p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(autoScannerStatus?.config.enabled)}
            aria-label="Toggle Auto Scanner"
            disabled={autoScannerBusy}
            onClick={() => void handleToggleAutoScanner()}
            className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold rounded-md border transition-colors disabled:opacity-50 ${
              autoScannerStatus?.config.enabled
                ? 'bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-600'
                : 'bg-zinc-950 hover:bg-zinc-800 text-white border-zinc-950'
            }`}
          >
            {autoScannerBusy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <span
                className={`w-2 h-2 rounded-full ${
                  autoScannerStatus?.config.enabled ? 'bg-white animate-pulse' : 'bg-zinc-400'
                }`}
              />
            )}
            {autoScannerStatus?.config.enabled ? 'Auto Scanner: ON' : 'Turn Auto Scanner ON'}
          </button>
        </div>
      </div>

      {/* SQL Migration v15 Banner */}
      {needsModerationSqlV15 && (
        <div className="bg-white border border-zinc-300 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
          <div className="text-xs space-y-1">
            <div className="font-bold text-zinc-950 text-sm">
              Supabase SQL Migration v15 Recommended for Full Auto-Block &amp; Audit History
            </div>
            <p className="text-zinc-600">
              Install <span className="font-mono">moderation_scan_history</span>,{' '}
              <span className="font-mono">admin_record_moderation_result()</span>,{' '}
              <span className="font-mono">admin_unblock_approve_video()</span>, and strict{' '}
              <span className="font-mono">is_video_publicly_visible()</span> RLS blocking so
              blocked or quarantined videos are inaccessible to normal users.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowSqlModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-red-600 hover:bg-red-700 text-white rounded-md whitespace-nowrap shrink-0"
          >
            <Database className="w-3.5 h-3.5" />
            Open SQL Migration v15
          </button>
        </div>
      )}

      {error && (
        <div className="p-4 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* 6 KPI Cards */}
      {loading ? (
        <KpiGridSkeleton count={6} />
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <button
            type="button"
            onClick={() => {
              setActiveTab('all');
              setAllSubFilter('all');
            }}
            className="text-left bg-white border border-zinc-200 hover:border-zinc-400 rounded-lg p-4 transition-colors"
          >
            <div className="text-xs font-medium text-zinc-500 truncate">Total Videos</div>
            <div className="text-2xl font-bold text-zinc-950 mt-2 tabular-nums">
              {formatCompactNumber(kpis.totalVideos)}
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveTab('all');
              setAllSubFilter('all');
            }}
            className="text-left bg-white border border-zinc-200 hover:border-zinc-400 rounded-lg p-4 transition-colors"
          >
            <div className="text-xs font-medium text-zinc-500 truncate">Total Scanned Videos</div>
            <div className="text-2xl font-bold text-zinc-950 mt-2 tabular-nums">
              {formatCompactNumber(kpis.scannedCount)}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('adult')}
            className="text-left bg-white border border-zinc-200 hover:border-red-500 rounded-lg p-4 transition-colors"
          >
            <div className="text-xs font-medium text-zinc-500 truncate">Adult Videos Detected</div>
            <div
              className={`text-2xl font-bold mt-2 tabular-nums ${
                kpis.adultCount > 0 ? 'text-red-600' : 'text-zinc-950'
              }`}
            >
              {formatCompactNumber(kpis.adultCount)}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('blocked')}
            className="text-left bg-white border border-zinc-200 hover:border-red-500 rounded-lg p-4 transition-colors"
          >
            <div className="text-xs font-medium text-zinc-500 truncate">
              Automatically Blocked Videos
            </div>
            <div
              className={`text-2xl font-bold mt-2 tabular-nums ${
                kpis.autoBlockedCount > 0 ? 'text-red-600' : 'text-zinc-950'
              }`}
            >
              {formatCompactNumber(kpis.autoBlockedCount)}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('safe')}
            className="text-left bg-white border border-zinc-200 hover:border-emerald-500 rounded-lg p-4 transition-colors"
          >
            <div className="text-xs font-medium text-zinc-500 truncate">Safe Videos</div>
            <div className="text-2xl font-bold text-emerald-700 mt-2 tabular-nums">
              {formatCompactNumber(kpis.safeCount)}
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveTab('all');
              setAllSubFilter('pending_review');
            }}
            className="text-left bg-white border border-zinc-200 hover:border-amber-500 rounded-lg p-4 transition-colors"
          >
            <div className="text-xs font-medium text-zinc-500 truncate">
              Pending Review Videos
            </div>
            <div
              className={`text-2xl font-bold mt-2 tabular-nums ${
                kpis.pendingReviewCount > 0 ? 'text-amber-700' : 'text-zinc-950'
              }`}
            >
              {formatCompactNumber(kpis.pendingReviewCount)}
            </div>
          </button>
        </div>
      )}

      {/* 6 Section Tabs */}
      <div className="border-b border-zinc-200 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 -mb-px">
          {tabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setActiveTab(tab.id);
                  setSelectedIds(new Set());
                }}
                className={`px-3.5 py-2.5 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap flex items-center gap-1.5 ${
                  active
                    ? 'border-red-600 text-zinc-950'
                    : 'border-transparent text-zinc-500 hover:text-zinc-900'
                }`}
              >
                <span>{tab.label}</span>
                {typeof tab.count === 'number' && (
                  <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                    ({tab.count})
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {activeTab === 'all' && (
          <div className="flex items-center gap-1.5 pb-2">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'pending_review', label: `Pending Review (${kpis.pendingReviewCount})` },
                { id: 'unscanned', label: `Unscanned (${kpis.unscannedCount})` },
              ] as const
            ).map((sub) => (
              <button
                key={sub.id}
                type="button"
                onClick={() => setAllSubFilter(sub.id)}
                className={`px-2.5 py-1 text-[11px] font-semibold rounded border transition-colors ${
                  allSubFilter === sub.id
                    ? 'bg-zinc-950 text-white border-zinc-950'
                    : 'bg-white text-zinc-700 border-zinc-300 hover:bg-zinc-50'
                }`}
              >
                {sub.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Search + Bulk Actions Bar (for video tabs & history) */}
      {activeTab !== 'settings' && (
        <div className="bg-white border border-zinc-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex-1 min-w-[240px]">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder={
                activeTab === 'history'
                  ? 'Filter scan history by video caption, ID, action, or reason…'
                  : 'Filter by caption, owner, video ID, NudeNet label, or reason…'
              }
              className="w-full pl-9 pr-3 py-2 text-sm border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {activeTab !== 'history' && selectedIds.size > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="px-3 py-1.5 text-xs font-medium text-zinc-700 border border-zinc-300 rounded-md hover:bg-zinc-50"
                >
                  Clear ({selectedIds.size})
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteSelectedOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Delete Selected ({selectedIds.size})
                </button>
              </>
            )}

            {activeTab === 'adult' && adultVideosList.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirmDeleteAllAdultOpen(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Delete All Adult Videos ({adultVideosList.length})
              </button>
            )}
          </div>
        </div>
      )}

      {/* TAB CONTENT: VIDEO TABLES */}
      {(activeTab === 'all' ||
        activeTab === 'adult' ||
        activeTab === 'blocked' ||
        activeTab === 'safe') && (
        <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
          {loading ? (
            <TableSkeleton rows={8} cols={7} />
          ) : filteredVideos.length === 0 ? (
            <div className="py-16 px-6 text-center">
              {activeTab === 'adult' || activeTab === 'blocked' ? (
                <ShieldCheck className="w-8 h-8 text-emerald-500 mx-auto" />
              ) : (
                <Film className="w-8 h-8 text-zinc-300 mx-auto" />
              )}
              <p className="text-sm font-semibold text-zinc-950 mt-3">
                {activeTab === 'adult'
                  ? 'No adult videos detected'
                  : activeTab === 'blocked'
                  ? 'No blocked videos'
                  : activeTab === 'safe'
                  ? 'No videos marked Safe yet'
                  : 'No videos match the active filter'}
              </p>
              <p className="text-xs text-zinc-500 mt-1">
                Click &ldquo;Scan Unscanned&rdquo; or &ldquo;Force Rescan All&rdquo; above to
                process uploaded videos with FFmpeg and local NudeNet.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-semibold text-zinc-500">
                    <th className="py-3 pl-4 pr-2 w-8">
                      <input
                        type="checkbox"
                        aria-label="Select all visible videos"
                        checked={allVisibleSelected}
                        onChange={toggleSelectAllVisible}
                        className="w-4 h-4 rounded border-zinc-300 text-red-600 focus:ring-red-600"
                      />
                    </th>
                    <th className="py-3 px-4">Video</th>
                    <th className="py-3 px-4">Owner</th>
                    <th className="py-3 px-4">Classification &amp; Detection Details</th>
                    <th className="py-3 px-4">Confidence</th>
                    <th className="py-3 px-4">Feed Status</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-200 text-sm">
                  {filteredVideos.map((v) => {
                    const thumb = isSafeHttpUrl(v.thumbnailUrl);
                    const cls = resolveEffectiveClassification(v);
                    const blocked = isVideoBlocked(v);
                    const isAdult = cls === 'adult_content' || v.isAdultFlagged;
                    const isScanning =
                      scanningVideoId === v.id || activeQueueIds.has(v.id);
                    const isBusy = busyVideoId === v.id;
                    const conf = v.adultConfidence;

                    return (
                      <tr
                        key={v.id}
                        className={`transition-colors ${
                          isAdult || blocked
                            ? 'bg-red-50/35 hover:bg-red-50/65'
                            : 'hover:bg-zinc-50'
                        }`}
                      >
                        <td className="py-3 pl-4 pr-2 align-middle">
                          <input
                            type="checkbox"
                            aria-label={`Select video ${v.caption || v.id}`}
                            checked={selectedIds.has(v.id)}
                            onChange={() => toggleSelectRow(v.id)}
                            className="w-4 h-4 rounded border-zinc-300 text-red-600 focus:ring-red-600"
                          />
                        </td>

                        <td className="py-3 px-4">
                          <div className="flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => setPreviewVideo(v)}
                              className={`w-11 h-14 rounded bg-zinc-950 overflow-hidden relative flex items-center justify-center border shrink-0 group ${
                                isAdult || blocked ? 'border-red-500' : 'border-zinc-200'
                              }`}
                              title="Inspect video"
                            >
                              {thumb ? (
                                <img
                                  src={thumb}
                                  alt={v.caption || 'Video thumbnail'}
                                  referrerPolicy="no-referrer"
                                  className={`w-full h-full object-cover ${
                                    isAdult || blocked
                                      ? 'blur-[3px] group-hover:blur-none transition-all'
                                      : ''
                                  }`}
                                />
                              ) : (
                                <Film className="w-4 h-4 text-zinc-500" />
                              )}
                              <span className="absolute inset-0 bg-black/35 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
                                <Play className="w-3.5 h-3.5 text-white fill-white" />
                              </span>
                            </button>
                            <div className="min-w-0 max-w-[220px]">
                              <div className="font-semibold text-zinc-950 truncate flex items-center gap-1.5">
                                {(v.scanStatus === 'SAFE' || cls === 'safe') && (
                                  <CheckCircle2
                                    className="w-3.5 h-3.5 text-emerald-600 shrink-0"
                                    aria-label="Successfully scanned Safe"
                                  />
                                )}
                                <span className="truncate">{v.caption || 'Untitled video'}</span>
                              </div>
                              <div className="text-[11px] text-zinc-500 font-mono truncate">
                                {v.id}
                              </div>
                              <div className="text-[11px] text-zinc-500 mt-0.5">
                                {formatDate(v.createdAt)}
                                {v.moderationFramesAnalyzed
                                  ? ` · ${v.moderationFramesAnalyzed} frames`
                                  : ''}
                              </div>
                            </div>
                          </div>
                        </td>

                        <td className="py-3 px-4">
                          <button
                            type="button"
                            onClick={() => v.ownerId && onSelectUser(v.ownerId)}
                            className="flex items-center gap-2 text-left group"
                          >
                            <Avatar
                              src={v.ownerAvatarUrl}
                              name={v.ownerName || v.ownerUsername || v.ownerId}
                              size="sm"
                            />
                            <span className="text-xs font-semibold text-zinc-900 group-hover:text-red-600 truncate max-w-[120px]">
                              {v.ownerUsername
                                ? `@${v.ownerUsername}`
                                : v.ownerName || v.ownerId.slice(0, 8)}
                            </span>
                          </button>
                        </td>

                        <td className="py-3 px-4 max-w-[300px]">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <ClassificationBadge video={v} />
                            {v.moderationEngine && (
                              <span className="text-[10px] font-mono text-zinc-500">
                                {v.moderationEngine}
                              </span>
                            )}
                          </div>
                          {(v.blockedReason || v.adultFlagReason) && (
                            <p
                              className="text-xs text-zinc-700 mt-1 line-clamp-2"
                              title={v.blockedReason || v.adultFlagReason}
                            >
                              {v.blockedReason || v.adultFlagReason}
                            </p>
                          )}
                          {v.detectedLabels && v.detectedLabels.length > 0 && (
                            <div className="text-[10px] font-mono text-red-700 mt-0.5 truncate">
                              Labels: {v.detectedLabels.join(', ')}
                            </div>
                          )}
                          {v.adultScannedAt && (
                            <div className="text-[10px] text-zinc-400 mt-0.5">
                              Scanned {formatDateTime(v.adultScannedAt)}
                            </div>
                          )}
                        </td>

                        <td className="py-3 px-4 w-36">
                          {conf !== null ? (
                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-xs font-bold tabular-nums">
                                <span
                                  className={
                                    isAdult || conf >= settings.adultConfidenceThreshold
                                      ? 'text-red-600'
                                      : isVideoPendingReview(v) ||
                                        (cls !== 'safe' &&
                                          conf >= settings.suspiciousConfidenceThreshold)
                                      ? 'text-amber-700'
                                      : 'text-emerald-700'
                                  }
                                >
                                  {conf}%
                                </span>
                                <span className="text-[10px] font-normal text-zinc-400">
                                  adult score
                                </span>
                              </div>
                              <div className="w-full h-1.5 bg-zinc-200 rounded-full overflow-hidden">
                                <div
                                  className={`h-full transition-all ${
                                    isAdult || conf >= settings.adultConfidenceThreshold
                                      ? 'bg-red-600'
                                      : isVideoPendingReview(v) ||
                                        (cls !== 'safe' &&
                                          conf >= settings.suspiciousConfidenceThreshold)
                                      ? 'bg-amber-500'
                                      : 'bg-emerald-600'
                                  }`}
                                  style={{ width: `${Math.min(100, Math.max(4, conf))}%` }}
                                />
                              </div>
                            </div>
                          ) : (
                            <span className="text-xs text-zinc-400">—</span>
                          )}
                        </td>

                        <td className="py-3 px-4">
                          <VideoStatusLabel status={v.status} />
                          {v.autoBlocked && v.blockedAt && (
                            <div className="text-[10px] text-red-600 mt-0.5">
                              Auto-blocked {formatDate(v.blockedAt)}
                            </div>
                          )}
                        </td>

                        <td className="py-3 px-4">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setPreviewVideo(v)}
                              title="Watch video"
                              className="p-1.5 text-zinc-600 hover:text-zinc-950 hover:bg-zinc-100 rounded"
                            >
                              <Eye className="w-4 h-4" />
                            </button>

                            <button
                              type="button"
                              disabled={isScanning || isBusy}
                              onClick={() => void handleScanSingle(v)}
                              title="Run FFmpeg + NudeNet scan now"
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-zinc-800 border border-zinc-300 bg-white hover:bg-zinc-100 rounded disabled:opacity-40 whitespace-nowrap"
                            >
                              {isScanning ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-red-600" />
                              ) : (
                                <ScanSearch className="w-3.5 h-3.5" />
                              )}
                              {isScanning ? 'Scanning' : 'Scan'}
                            </button>

                            {(blocked || v.status === 'hidden' || isAdult || isVideoPendingReview(v)) && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleUnblockApprove(v)}
                                title="Manually unblock and approve video as Safe"
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-emerald-700 border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 rounded transition-colors whitespace-nowrap"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                Unblock &amp; Approve
                              </button>
                            )}

                            {!blocked && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setVideoToBlock(v)}
                                title="Block video from normal users"
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-red-600 border border-red-200 bg-white hover:bg-red-50 rounded transition-colors whitespace-nowrap"
                              >
                                <Ban className="w-3.5 h-3.5" />
                                Block
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setVideoToDelete(v)}
                              title="Delete video permanently"
                              className="p-1.5 text-zinc-400 hover:text-red-600 hover:bg-red-50 rounded transition-colors"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB CONTENT: SCAN HISTORY */}
      {activeTab === 'history' && (
        <div className="space-y-4">
          {queueSnapshot && queueSnapshot.jobs.length > 0 && (
            <div className="bg-white border border-zinc-200 rounded-lg p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-700">
                  Recent Background Worker Jobs
                </h2>
                <span className="text-xs text-zinc-500 tabular-nums">
                  {queueSnapshot.processing} active · {queueSnapshot.queued} queued ·{' '}
                  {queueSnapshot.completed} completed
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                {queueSnapshot.jobs.slice(0, 6).map((job) => (
                  <div
                    key={job.jobId}
                    className="p-2.5 rounded border border-zinc-200 bg-zinc-50 text-xs flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-zinc-900 truncate">
                        {job.caption || job.videoId}
                      </div>
                      <div className="text-[11px] font-mono text-zinc-500 truncate">
                        {job.error ? job.error : `Attempts: ${job.attempts}`}
                      </div>
                    </div>
                    <span
                      className={`text-[11px] font-semibold capitalize shrink-0 ${
                        job.status === 'processing'
                          ? 'text-red-600'
                          : job.status === 'completed'
                          ? 'text-emerald-700'
                          : job.status === 'failed'
                          ? 'text-amber-700'
                          : 'text-zinc-600'
                      }`}
                    >
                      {job.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
            {filteredHistory.length === 0 ? (
              <div className="py-16 px-6 text-center">
                <History className="w-8 h-8 text-zinc-300 mx-auto" />
                <p className="text-sm font-semibold text-zinc-950 mt-3">
                  No moderation scan history recorded yet
                </p>
                <p className="text-xs text-zinc-500 mt-1">
                  Every automated scan, auto-block decision, quarantine, and manual admin unblock is
                  logged here.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-semibold text-zinc-500">
                      <th className="py-3 px-4">Timestamp</th>
                      <th className="py-3 px-4">Video</th>
                      <th className="py-3 px-4">Classification</th>
                      <th className="py-3 px-4 text-right">Confidence</th>
                      <th className="py-3 px-4">Action Taken</th>
                      <th className="py-3 px-4">Engine &amp; Frames</th>
                      <th className="py-3 px-4">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200 text-xs">
                    {filteredHistory.map((item) => (
                      <tr key={item.id} className="hover:bg-zinc-50">
                        <td className="py-3 px-4 text-zinc-600 whitespace-nowrap tabular-nums">
                          {formatDateTime(item.createdAt)}
                        </td>
                        <td className="py-3 px-4 max-w-[220px]">
                          <div className="font-semibold text-zinc-950 truncate">
                            {item.caption || 'Untitled video'}
                          </div>
                          <div className="font-mono text-[11px] text-zinc-500 truncate">
                            {item.videoId}
                          </div>
                        </td>
                        <td className="py-3 px-4 capitalize font-semibold text-zinc-900">
                          {item.classification.replace(/_/g, ' ')}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold tabular-nums">
                          {item.confidence !== null ? `${item.confidence}%` : '—'}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <ActionTakenLabel action={item.actionTaken} />
                        </td>
                        <td className="py-3 px-4 text-zinc-600 font-mono text-[11px] whitespace-nowrap">
                          {item.engine}
                          {item.framesAnalyzed ? ` · ${item.framesAnalyzed}f` : ''}
                        </td>
                        <td className="py-3 px-4 text-zinc-700 max-w-[320px]">
                          <div className="line-clamp-2" title={item.reason}>
                            {item.reason || '—'}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB CONTENT: MODERATION SETTINGS */}
      {activeTab === 'settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={handleSaveModerationSettings}
            className="lg:col-span-7 bg-white border border-zinc-200 rounded-lg p-6 space-y-6"
          >
            <div className="flex items-start justify-between gap-4 border-b border-zinc-200 pb-4">
              <div>
                <h2 className="text-base font-bold text-zinc-950 flex items-center gap-2">
                  <Settings2 className="w-4 h-4 text-red-600" />
                  Automatic Adult Detection &amp; Blocking Policy
                </h2>
                <p className="text-xs text-zinc-500 mt-0.5">
                  Configure thresholds and automated blocking rules enforced by the background
                  scanner and manual moderation actions.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSettingsDraft({ ...DEFAULT_MODERATION_POLICY_SETTINGS })}
                className="text-xs font-semibold text-zinc-600 hover:text-zinc-950 underline shrink-0"
              >
                Reset Defaults
              </button>
            </div>

            <div className="space-y-4">
              {/* Toggle: Auto Scan On Upload */}
              <label className="flex items-start justify-between gap-4 p-4 rounded-md border border-zinc-200 hover:bg-zinc-50 cursor-pointer">
                <div>
                  <div className="text-sm font-semibold text-zinc-950">
                    Automatic Background Scan on Upload
                  </div>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Automatically extract FFmpeg frames and run local NudeNet inference as soon as a
                    video is uploaded without waiting for manual admin clicks.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={settingsDraft.autoScanOnUpload}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      autoScanOnUpload: e.target.checked,
                    }))
                  }
                  className="w-5 h-5 mt-0.5 rounded border-zinc-300 text-red-600 focus:ring-red-600 shrink-0"
                />
              </label>

              {/* Toggle: Auto Block ON/OFF */}
              <label className="flex items-start justify-between gap-4 p-4 rounded-md border border-zinc-200 hover:bg-zinc-50 cursor-pointer">
                <div>
                  <div className="text-sm font-semibold text-zinc-950">
                    Auto-Block Adult Videos (ON / OFF)
                  </div>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Automatically set video status to <span className="font-mono">blocked</span> and
                    hide it from normal users whenever Adult Content confidence meets or exceeds the
                    blocking threshold. Videos are never deleted automatically.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={settingsDraft.autoBlockEnabled}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      autoBlockEnabled: e.target.checked,
                    }))
                  }
                  className="w-5 h-5 mt-0.5 rounded border-zinc-300 text-red-600 focus:ring-red-600 shrink-0"
                />
              </label>

              {/* Toggle: Quarantine Uncertain */}
              <label className="flex items-start justify-between gap-4 p-4 rounded-md border border-zinc-200 hover:bg-zinc-50 cursor-pointer">
                <div>
                  <div className="text-sm font-semibold text-zinc-950">
                    Quarantine Uncertain Videos for Manual Review
                  </div>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    Temporarily hide <span className="font-mono">Suspicious</span> or{' '}
                    <span className="font-mono">Pending Review</span> videos from public feeds
                    until an administrator approves or blocks them.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={settingsDraft.quarantineUncertain}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      quarantineUncertain: e.target.checked,
                    }))
                  }
                  className="w-5 h-5 mt-0.5 rounded border-zinc-300 text-red-600 focus:ring-red-600 shrink-0"
                />
              </label>

              {/* Sliders / Thresholds */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
                <div className="p-4 rounded-md border border-zinc-200 space-y-2">
                  <div className="flex items-center justify-between text-xs font-semibold text-zinc-900">
                    <span>Adult Auto-Block Threshold</span>
                    <span className="font-mono text-red-600 tabular-nums">
                      {settingsDraft.adultConfidenceThreshold}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={40}
                    max={99}
                    step={1}
                    value={settingsDraft.adultConfidenceThreshold}
                    onChange={(e) => {
                      const nextAdult = Number(e.target.value);
                      setSettingsDraft((prev) =>
                        normalizeModerationPolicySettings({
                          ...prev,
                          adultConfidenceThreshold: nextAdult,
                        })
                      );
                    }}
                    className="w-full accent-red-600"
                  />
                  <p className="text-[11px] text-zinc-500">
                    Videos scoring &gt;= this confidence are classified as{' '}
                    <strong>Adult Content</strong>.
                  </p>
                </div>

                <div className="p-4 rounded-md border border-zinc-200 space-y-2">
                  <div className="flex items-center justify-between text-xs font-semibold text-zinc-900">
                    <span>Suspicious Review Threshold</span>
                    <span className="font-mono text-amber-700 tabular-nums">
                      {settingsDraft.suspiciousConfidenceThreshold}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={20}
                    max={Math.max(20, settingsDraft.adultConfidenceThreshold - 5)}
                    step={1}
                    value={settingsDraft.suspiciousConfidenceThreshold}
                    onChange={(e) =>
                      setSettingsDraft((prev) =>
                        normalizeModerationPolicySettings({
                          ...prev,
                          suspiciousConfidenceThreshold: Number(e.target.value),
                        })
                      )
                    }
                    className="w-full accent-amber-600"
                  />
                  <p className="text-[11px] text-zinc-500">
                    Scores between Suspicious and Adult thresholds are queued for admin review.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="p-4 rounded-md border border-zinc-200 space-y-1.5">
                  <label className="block text-xs font-semibold text-zinc-900">
                    FFmpeg Frames Analyzed per Video
                  </label>
                  <input
                    type="number"
                    min={2}
                    max={16}
                    value={settingsDraft.framesPerVideo}
                    onChange={(e) =>
                      setSettingsDraft((prev) =>
                        normalizeModerationPolicySettings({
                          ...prev,
                          framesPerVideo: Number(e.target.value) || 8,
                        })
                      )
                    }
                    className="w-full px-3 py-2 text-sm font-mono border border-zinc-300 rounded-md"
                  />
                  <p className="text-[11px] text-zinc-500">
                    Evenly sampled across the full video duration (recommended: 8 frames).
                  </p>
                </div>

                <label className="flex items-start justify-between gap-3 p-4 rounded-md border border-zinc-200 hover:bg-zinc-50 cursor-pointer">
                  <div>
                    <div className="text-xs font-semibold text-zinc-950">
                      Optional Gemini Fallback
                    </div>
                    <p className="text-[11px] text-zinc-500 mt-1">
                      Disabled by default. Local NudeNet v3 ONNX always runs first; Gemini is only
                      used as an optional fallback if enabled and <span className="font-mono">GEMINI_API_KEY</span> is configured.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settingsDraft.useGeminiFallback}
                    onChange={(e) =>
                      setSettingsDraft((prev) => ({
                        ...prev,
                        useGeminiFallback: e.target.checked,
                      }))
                    }
                    className="w-4 h-4 mt-0.5 rounded border-zinc-300 text-red-600 focus:ring-red-600 shrink-0"
                  />
                </label>
              </div>
            </div>

            <div className="flex justify-end pt-2 border-t border-zinc-200">
              <button
                type="submit"
                disabled={savingSettings}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                {savingSettings ? 'Saving Policy…' : 'Save Moderation Settings'}
              </button>
            </div>
          </form>

          {/* Local Engine Diagnostics & Dependency Reference */}
          <div className="lg:col-span-5 space-y-4">
            <div className="bg-white border border-zinc-200 rounded-lg p-5 space-y-3">
              <h3 className="text-sm font-bold text-zinc-950">Local AI &amp; FFmpeg Diagnostics</h3>
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between py-1.5 border-b border-zinc-100">
                  <span className="text-zinc-600">FFmpeg Binary</span>
                  <span
                    className={`font-semibold ${
                      engineStatus?.ffmpegAvailable ? 'text-emerald-700' : 'text-red-600'
                    }`}
                  >
                    {engineStatus?.ffmpegAvailable ? 'Available' : 'Missing'}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5 border-b border-zinc-100">
                  <span className="text-zinc-600">FFprobe Binary</span>
                  <span
                    className={`font-semibold ${
                      engineStatus?.ffprobeAvailable ? 'text-emerald-700' : 'text-red-600'
                    }`}
                  >
                    {engineStatus?.ffprobeAvailable ? 'Available' : 'Missing'}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5 border-b border-zinc-100">
                  <span className="text-zinc-600">Local NudeNet v3 ONNX</span>
                  <span
                    className={`font-semibold ${
                      engineStatus?.localOnnxAvailable ? 'text-emerald-700' : 'text-red-600'
                    }`}
                  >
                    {engineStatus?.localOnnxAvailable ? 'Loaded (Free Local)' : 'Unavailable'}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5 border-b border-zinc-100">
                  <span className="text-zinc-600">Optional Python NudeNet Worker</span>
                  <span className="font-semibold text-zinc-700">
                    {engineStatus?.pythonNudenetAvailable ? 'Detected' : 'Not Installed (ONNX active)'}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5">
                  <span className="text-zinc-600">Automatic Deletion</span>
                  <span className="font-semibold text-emerald-700">Disabled (Admin Only)</span>
                </div>
              </div>
            </div>

            <div className="bg-zinc-950 text-zinc-100 border border-zinc-800 rounded-lg p-5 space-y-3 text-xs">
              <div className="font-bold text-white">Server Runtime &amp; Optional Packages</div>
              <p className="text-zinc-400 leading-relaxed">
                This dashboard runs free local AI moderation out of the box using{' '}
                <span className="font-mono text-zinc-200">ffmpeg</span>,{' '}
                <span className="font-mono text-zinc-200">onnxruntime-node</span>,{' '}
                <span className="font-mono text-zinc-200">sharp</span>, and the embedded NudeNet v3
                model (<span className="font-mono text-zinc-200">server/models/nudenet_320n.onnx</span>).
              </p>
              <pre className="p-3 rounded bg-black/60 border border-zinc-800 font-mono text-[11px] overflow-x-auto text-zinc-200">
{`# System dependency (Ubuntu/Debian)
apt-get install -y ffmpeg

# Node inference packages (already installed)
npm install onnxruntime-node sharp

# Optional Python NudeNet worker
pip install -r server/python/requirements.txt

# Optional env overrides
FFMPEG_PATH=/usr/bin/ffmpeg
FFPROBE_PATH=/usr/bin/ffprobe
GEMINI_API_KEY=optional_fallback_only`}
              </pre>
            </div>
          </div>
        </div>
      )}

      {/* Modals */}
      <VideoPlayerModal
        video={previewVideo}
        onClose={() => setPreviewVideo(null)}
        onOpenOwner={onSelectUser}
      />

      <ConfirmModal
        open={Boolean(videoToBlock)}
        title="Block Video"
        description={`Block "${videoToBlock?.caption || videoToBlock?.id}"? Normal users will be prevented from viewing this video, while it stays preserved in the database and Cloudflare R2 until an admin unblocks or deletes it.`}
        confirmLabel="Block Video"
        destructive
        loading={actionBusy}
        onConfirm={() => void handleConfirmBlock()}
        onCancel={() => setVideoToBlock(null)}
      />

      <ConfirmModal
        open={Boolean(videoToDelete)}
        title="Delete Video Permanently"
        description={`Permanently delete "${videoToDelete?.caption || videoToDelete?.id}"? This removes the database record and deletes its video and thumbnail files from Cloudflare R2 / Supabase Storage.`}
        confirmLabel="Delete Permanently"
        destructive
        loading={actionBusy}
        onConfirm={() => void handleConfirmDeleteSingle()}
        onCancel={() => setVideoToDelete(null)}
      />

      <ConfirmModal
        open={confirmDeleteSelectedOpen}
        title={`Delete ${selectedIds.size} Selected Video(s)`}
        description={`Permanently delete the ${selectedIds.size} selected video(s) from the database and Cloudflare R2 / Supabase Storage?`}
        confirmLabel={
          bulkDeleteProgress
            ? `Deleting ${bulkDeleteProgress.done}/${bulkDeleteProgress.total}…`
            : `Delete ${selectedIds.size} Selected`
        }
        destructive
        loading={Boolean(bulkDeleteProgress)}
        onConfirm={() => void handleConfirmDeleteSelected()}
        onCancel={() => {
          if (!bulkDeleteProgress) setConfirmDeleteSelectedOpen(false);
        }}
      />

      <ConfirmModal
        open={confirmDeleteAllAdultOpen}
        title={`Delete All Adult Videos (${adultVideosList.length})`}
        description={`Permanently delete ALL ${adultVideosList.length} detected adult video(s)? Every record will be deleted from Supabase and all media files will be removed from Cloudflare R2 / Supabase Storage.`}
        confirmLabel={
          bulkDeleteProgress
            ? `Deleting ${bulkDeleteProgress.done}/${bulkDeleteProgress.total}…`
            : `Delete All ${adultVideosList.length} Adult Videos`
        }
        destructive
        loading={Boolean(bulkDeleteProgress)}
        onConfirm={() => void handleConfirmDeleteAllAdult()}
        onCancel={() => {
          if (!bulkDeleteProgress) setConfirmDeleteAllAdultOpen(false);
        }}
      />

      <SqlSetupModal
        open={showSqlModal}
        schema={schema}
        onClose={() => setShowSqlModal(false)}
        onRecheck={async () => {
          setShowSqlModal(false);
          try {
            const next = await inspectSupabaseSchema();
            onSchemaUpdated?.(next);
            pushToast({ title: 'Supabase schema refreshed', variant: 'success' });
          } catch (err) {
            pushToast({
              title: 'Schema check failed',
              description: err instanceof Error ? err.message : 'Could not inspect schema.',
              variant: 'error',
            });
          }
        }}
      />
    </div>
  );
}
