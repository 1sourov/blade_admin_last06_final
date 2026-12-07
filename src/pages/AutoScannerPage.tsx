import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  Eye,
  Film,
  History,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Square,
  Timer,
  Trash2,
  Zap,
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
import {
  deleteVideoRecord,
  fetchAllVideosForAdultScan,
  fetchAutoScannerStatus,
  fetchModerationScanHistory,
  startAutoScanner,
  stopAutoScanner,
  triggerAutoScannerCycle,
  unblockApproveVideo,
  updateAutoScannerConfig,
} from '../services/adminApi';
import type {
  AutoScannerBatchSize,
  AutoScannerIntervalMinutes,
  AutoScannerStatusResponse,
  ModerationScanHistoryRecord,
  SchemaInspectionResult,
  VideoRecord,
  VideoScanStatus,
} from '../types/blade';

interface AutoScannerPageProps {
  schema: SchemaInspectionResult;
  onSelectUser: (userId: string) => void;
  onSchemaUpdated?: (next: SchemaInspectionResult) => void;
}

type AutoScannerTab = 'unscanned' | 'scanned' | 'adult_blocked' | 'runs';

function resolveScanStatus(v: VideoRecord): VideoScanStatus {
  if (v.scanStatus) return v.scanStatus;
  if (v.status === 'blocked' || v.autoBlocked) return 'BLOCKED';
  if (
    v.isAdultFlagged ||
    v.moderationClassification === 'adult_content' ||
    v.moderationClassification === 'suspicious' ||
    v.moderationClassification === 'pending_review'
  ) {
    return 'ADULT_DETECTED';
  }
  if (v.adultScannedAt) return 'SAFE';
  return 'NOT_SCANNED';
}

function ScanStatusBadge({ video }: { video: VideoRecord }) {
  const st = resolveScanStatus(video);
  if (st === 'SAFE') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded">
        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
        SAFE
      </span>
    );
  }
  if (st === 'BLOCKED') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold text-red-700 bg-red-50 border border-red-200 rounded">
        <Ban className="w-3 h-3 shrink-0" />
        BLOCKED
      </span>
    );
  }
  if (st === 'ADULT_DETECTED') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded">
        <ShieldAlert className="w-3 h-3 shrink-0" />
        ADULT DETECTED
      </span>
    );
  }
  if (st === 'SCANNING') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-semibold text-zinc-900 bg-zinc-100 border border-zinc-300 rounded">
        <Loader2 className="w-3 h-3 animate-spin text-red-600 shrink-0" />
        SCANNING
      </span>
    );
  }
  if (st === 'SCAN_FAILED') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-red-700 bg-red-50 border border-red-200 rounded">
        <AlertTriangle className="w-3 h-3 shrink-0" />
        SCAN FAILED
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-zinc-600 bg-zinc-100 border border-zinc-200 rounded">
      <Clock className="w-3 h-3 shrink-0" />
      NOT SCANNED
    </span>
  );
}

function formatCountdown(
  nextIso: string | null,
  enabled: boolean,
  running: boolean,
  nowMs: number
): string {
  if (running) return 'Scanning batch now';
  if (!enabled) return 'Paused (OFF)';
  if (!nextIso) return 'Scheduled';
  const target = Date.parse(nextIso);
  if (Number.isNaN(target)) return 'Scheduled';
  const diffSec = Math.max(0, Math.round((target - nowMs) / 1000));
  if (diffSec === 0) return 'Starting shortly';
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return m > 0 ? `in ${m}m ${s.toString().padStart(2, '0')}s` : `in ${s}s`;
}

export function AutoScannerPage({
  schema,
  onSelectUser,
  onSchemaUpdated,
}: AutoScannerPageProps) {
  const { pushToast } = useToast();

  const [activeTab, setActiveTab] = useState<AutoScannerTab>('unscanned');
  const [scannedSubFilter, setScannedSubFilter] = useState<'all' | 'SAFE' | 'ADULT'>('all');
  const [searchTerm, setSearchTerm] = useState('');

  const [videos, setVideos] = useState<VideoRecord[]>([]);
  const [status, setStatus] = useState<AutoScannerStatusResponse | null>(null);
  const [history, setHistory] = useState<ModerationScanHistoryRecord[]>([]);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyControl, setBusyControl] = useState(false);
  const [busyVideoId, setBusyVideoId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [previewVideo, setPreviewVideo] = useState<VideoRecord | null>(null);
  const [videoToDelete, setVideoToDelete] = useState<VideoRecord | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [showSqlModal, setShowSqlModal] = useState(false);

  const wasRunningRef = useRef(false);

  const needsAutoScannerSqlV16 =
    !schema.rawRpcs.includes('worker_claim_unscanned_videos') ||
    !schema.rawRpcs.includes('worker_mark_video_scan_failed') ||
    !schema.rawRpcs.includes('admin_get_auto_scanner_runs') ||
    !schema.rawTables.auto_scanner_runs ||
    (schema.migrationVersion ?? 0) < 16;

  const loadAll = useCallback(
    async (silent = false) => {
      if (!silent) {
        if (videos.length === 0) setLoading(true);
        else setRefreshing(true);
      }
      setError(null);
      try {
        const [allVideos, scannerStatus, scanHistory] = await Promise.all([
          fetchAllVideosForAdultScan(schema),
          fetchAutoScannerStatus(),
          fetchModerationScanHistory(120).catch(() => []),
        ]);
        setVideos(allVideos);
        setStatus(scannerStatus);
        setHistory(scanHistory);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Failed to load automatic scanner dashboard.';
        setError(msg);
        if (!silent) {
          pushToast({ title: 'Load failed', description: msg, variant: 'error' });
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [pushToast, schema, videos.length]
  );

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!status?.config.enabled) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [status?.config.enabled]);

  useEffect(() => {
    const running = Boolean(status?.progress.running);
    const enabled = Boolean(status?.config.enabled);
    const intervalMs = running ? 2500 : enabled ? 5000 : 15000;

    const timer = setInterval(() => {
      void fetchAutoScannerStatus()
        .then((nextStatus) => {
          setStatus(nextStatus);
          const nowRunning = nextStatus.progress.running;
          if (wasRunningRef.current && !nowRunning) {
            void loadAll(true);
          }
          wasRunningRef.current = nowRunning;
        })
        .catch(() => undefined);
    }, intervalMs);

    return () => clearInterval(timer);
  }, [loadAll, status?.config.enabled, status?.progress.running]);

  const metrics = useMemo(() => {
    let unscannedCount = 0;
    let scanningCount = 0;
    let safeCount = 0;
    let adultDetectedCount = 0;
    let autoBlockedCount = 0;
    let failedCount = 0;

    for (const v of videos) {
      if (v.status === 'deleted') continue;
      const st = resolveScanStatus(v);
      if (st === 'NOT_SCANNED') {
        unscannedCount += 1;
      } else if (st === 'SCANNING') {
        scanningCount += 1;
      } else if (st === 'SCAN_FAILED') {
        failedCount += 1;
        if ((v.scanAttempts ?? 0) < 3) {
          unscannedCount += 1;
        }
      } else if (st === 'SAFE') {
        safeCount += 1;
      } else if (st === 'BLOCKED') {
        adultDetectedCount += 1;
        autoBlockedCount += 1;
      } else if (st === 'ADULT_DETECTED') {
        adultDetectedCount += 1;
        if (v.autoBlocked || v.status === 'blocked') {
          autoBlockedCount += 1;
        }
      }
    }

    return {
      totalVideos: videos.filter((v) => v.status !== 'deleted').length,
      unscannedCount,
      scanningCount,
      safeCount,
      adultDetectedCount,
      autoBlockedCount,
      failedCount,
      alreadyScannedCount: safeCount + adultDetectedCount,
    };
  }, [videos]);

  const unscannedVideos = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return videos.filter((v) => {
      if (v.status === 'deleted') return false;
      const st = resolveScanStatus(v);
      if (st !== 'NOT_SCANNED' && st !== 'SCANNING' && st !== 'SCAN_FAILED') {
        return false;
      }
      if (!q) return true;
      return (
        v.caption.toLowerCase().includes(q) ||
        v.id.toLowerCase().includes(q) ||
        v.ownerUsername.toLowerCase().includes(q) ||
        v.ownerName.toLowerCase().includes(q)
      );
    });
  }, [searchTerm, videos]);

  const alreadyScannedVideos = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return videos.filter((v) => {
      if (v.status === 'deleted') return false;
      const st = resolveScanStatus(v);
      if (st !== 'SAFE' && st !== 'ADULT_DETECTED' && st !== 'BLOCKED') {
        return false;
      }
      if (scannedSubFilter === 'SAFE' && st !== 'SAFE') return false;
      if (scannedSubFilter === 'ADULT' && st !== 'ADULT_DETECTED' && st !== 'BLOCKED') return false;
      if (!q) return true;
      return (
        v.caption.toLowerCase().includes(q) ||
        v.id.toLowerCase().includes(q) ||
        v.ownerUsername.toLowerCase().includes(q) ||
        v.ownerName.toLowerCase().includes(q)
      );
    });
  }, [scannedSubFilter, searchTerm, videos]);

  const adultAndBlockedVideos = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return videos.filter((v) => {
      if (v.status === 'deleted') return false;
      const st = resolveScanStatus(v);
      if (
        st !== 'ADULT_DETECTED' &&
        st !== 'BLOCKED' &&
        v.status !== 'blocked' &&
        !v.isAdultFlagged
      ) {
        return false;
      }
      if (!q) return true;
      return (
        v.caption.toLowerCase().includes(q) ||
        v.id.toLowerCase().includes(q) ||
        v.ownerUsername.toLowerCase().includes(q) ||
        v.ownerName.toLowerCase().includes(q)
      );
    });
  }, [searchTerm, videos]);

  const handleToggleEnabled = async () => {
    if (!status) return;
    setBusyControl(true);
    try {
      const next = status.config.enabled
        ? await stopAutoScanner()
        : await startAutoScanner({
            intervalMinutes: status.config.intervalMinutes,
            batchSize: status.config.batchSize,
            runImmediately: true,
            schema,
          });
      setStatus(next);
      wasRunningRef.current = next.progress.running;
      pushToast({
        title: next.config.enabled ? 'Automatic Scanner ON' : 'Automatic Scanner OFF',
        description: next.config.enabled
          ? `Scanning up to ${next.config.batchSize} new unscanned videos every ${next.config.intervalMinutes} minutes.`
          : 'Background automatic scheduling stopped.',
        variant: next.config.enabled ? 'success' : 'info',
      });
    } catch (err) {
      pushToast({
        title: 'Toggle failed',
        description: err instanceof Error ? err.message : 'Could not toggle automatic scanner.',
        variant: 'error',
      });
    } finally {
      setBusyControl(false);
    }
  };

  const handleStart = async () => {
    setBusyControl(true);
    try {
      const next = await startAutoScanner({
        intervalMinutes: status?.config.intervalMinutes ?? 5,
        batchSize: status?.config.batchSize ?? 25,
        runImmediately: true,
        schema,
      });
      setStatus(next);
      wasRunningRef.current = next.progress.running;
      pushToast({
        title: 'Automatic Scanning Started',
        description: `Running batch of ${next.config.batchSize} unscanned videos every ${next.config.intervalMinutes} min.`,
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Start failed',
        description: err instanceof Error ? err.message : 'Could not start automatic scanner.',
        variant: 'error',
      });
    } finally {
      setBusyControl(false);
    }
  };

  const handleStop = async () => {
    setBusyControl(true);
    try {
      const next = await stopAutoScanner();
      setStatus(next);
      pushToast({
        title: 'Automatic Scanning Stopped',
        description: 'Scheduled background cycles have been paused.',
        variant: 'info',
      });
    } catch (err) {
      pushToast({
        title: 'Stop failed',
        description: err instanceof Error ? err.message : 'Could not stop automatic scanner.',
        variant: 'error',
      });
    } finally {
      setBusyControl(false);
    }
  };

  const handleTriggerBatchNow = async () => {
    setBusyControl(true);
    try {
      const res = await triggerAutoScannerCycle();
      setStatus(res.snapshot);
      wasRunningRef.current = res.snapshot.progress.running;
      pushToast({
        title: res.started ? 'Automatic batch started' : 'Cycle already running',
        description: res.started
          ? `Claiming up to ${res.snapshot.config.batchSize} new unscanned videos.`
          : 'Waiting for the active automatic batch to complete.',
        variant: res.started ? 'success' : 'info',
      });
    } catch (err) {
      pushToast({
        title: 'Batch trigger failed',
        description: err instanceof Error ? err.message : 'Could not start batch cycle.',
        variant: 'error',
      });
    } finally {
      setBusyControl(false);
    }
  };

  const handleChangeInterval = async (intervalMinutes: AutoScannerIntervalMinutes) => {
    setBusyControl(true);
    try {
      const next = await updateAutoScannerConfig({ intervalMinutes, schema });
      setStatus(next);
      pushToast({
        title: `Scan interval set to ${intervalMinutes} minutes`,
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Update failed',
        description: err instanceof Error ? err.message : 'Could not update interval.',
        variant: 'error',
      });
    } finally {
      setBusyControl(false);
    }
  };

  const handleChangeBatchSize = async (batchSize: AutoScannerBatchSize) => {
    setBusyControl(true);
    try {
      const next = await updateAutoScannerConfig({ batchSize, schema });
      setStatus(next);
      pushToast({
        title: `Batch limit set to ${batchSize} videos per cycle`,
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Update failed',
        description: err instanceof Error ? err.message : 'Could not update batch size.',
        variant: 'error',
      });
    } finally {
      setBusyControl(false);
    }
  };

  const handleUnblockApprove = async (video: VideoRecord) => {
    setBusyVideoId(video.id);
    try {
      await unblockApproveVideo(
        schema,
        video,
        'Manually unblocked and marked Safe from Auto Scanner.'
      );
      await loadAll(true);
      pushToast({
        title: 'Video unblocked & approved',
        description: 'Public visibility restored and marked SAFE.',
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Unblock failed',
        description: err instanceof Error ? err.message : 'Could not unblock video.',
        variant: 'error',
      });
    } finally {
      setBusyVideoId(null);
    }
  };

  const handleConfirmDeleteSingle = async () => {
    if (!videoToDelete) return;
    setActionBusy(true);
    try {
      await deleteVideoRecord(schema, videoToDelete, 'hard');
      setVideos((prev) => prev.filter((item) => item.id !== videoToDelete.id));
      pushToast({
        title: 'Video permanently deleted',
        description: 'Removed from Cloudflare R2/Storage and database records.',
        variant: 'success',
      });
      setVideoToDelete(null);
    } catch (err) {
      pushToast({
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Failed to delete video.',
        variant: 'error',
      });
    } finally {
      setActionBusy(false);
    }
  };

  const cfg = status?.config;
  const prog = status?.progress;
  const pct =
    prog && prog.totalInBatch > 0
      ? Math.min(100, Math.round((prog.processedInBatch / prog.totalInBatch) * 100))
      : 0;

  const currentList =
    activeTab === 'unscanned'
      ? unscannedVideos
      : activeTab === 'scanned'
        ? alreadyScannedVideos
        : activeTab === 'adult_blocked'
          ? adultAndBlockedVideos
          : [];

  return (
    <div className="space-y-6 max-w-7xl">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="font-display text-2xl font-bold text-zinc-950">
              AUTOMATIC VIDEO SCANNER
            </h1>
            <span
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-bold border rounded ${
                cfg?.enabled
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-zinc-100 text-zinc-600 border-zinc-200'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  cfg?.enabled ? 'bg-emerald-600 animate-pulse' : 'bg-zinc-400'
                }`}
              />
              {cfg?.enabled ? 'ON' : 'OFF'}
            </span>
          </div>
          <p className="text-sm text-zinc-600 mt-0.5">
            Scheduled backend worker using local TypeScript AI (FFmpeg + ONNX NudeNet) — scans ONLY
            new unscanned videos in controlled batches without disturbing Manual Scanner.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!cfg?.enabled ? (
            <button
              type="button"
              disabled={busyControl || loading}
              onClick={() => void handleStart()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md transition-colors disabled:opacity-50"
            >
              {busyControl ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Play className="w-3.5 h-3.5" />
              )}
              Start Automatic Scanning
            </button>
          ) : (
            <button
              type="button"
              disabled={busyControl}
              onClick={() => void handleStop()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md transition-colors disabled:opacity-50"
            >
              <Square className="w-3.5 h-3.5" />
              Stop Automatic Scanning
            </button>
          )}

          <button
            type="button"
            disabled={busyControl || Boolean(prog?.running)}
            onClick={() => void handleTriggerBatchNow()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border border-zinc-300 bg-white hover:bg-zinc-50 text-zinc-800 rounded-md transition-colors disabled:opacity-50"
          >
            <Zap className="w-3.5 h-3.5 text-red-600" />
            {prog?.running ? 'Batch Running…' : `Scan Batch Now (${cfg?.batchSize ?? 25})`}
          </button>

          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading || refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border border-zinc-200 bg-white hover:bg-zinc-50 text-zinc-700 rounded-md disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Automatic Scheduler Control Panel */}
      <div className="bg-white border border-zinc-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-zinc-100">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-md bg-zinc-950 text-white">
              <Timer className="w-4 h-4 text-red-500" />
            </div>
            <div>
              <div className="text-sm font-bold text-zinc-950">Scheduler Configuration</div>
              <div className="text-xs text-zinc-500 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="inline-flex items-center gap-1 font-mono">
                  <Cpu className="w-3 h-3 text-emerald-600" />
                  nudenet-local-onnx-ts (Free Local TS AI)
                </span>
                <span>·</span>
                <span>
                  Backend Auth:{' '}
                  {status?.credentialSource === 'service-role'
                    ? '24/7 Service Key'
                    : status?.credentialSource === 'delegated-admin-session'
                      ? 'Synced Admin Session'
                      : 'Waiting for Admin Session'}
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={busyControl}
            onClick={() => void handleToggleEnabled()}
            className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-bold rounded-md border transition-colors ${
              cfg?.enabled
                ? 'bg-emerald-600 text-white border-emerald-700 hover:bg-emerald-700'
                : 'bg-zinc-100 text-zinc-800 border-zinc-300 hover:bg-zinc-200'
            }`}
          >
            <span>Automatic Scanner: {cfg?.enabled ? 'ON' : 'OFF'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          {/* Interval selector */}
          <div className="space-y-2">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-zinc-500">
              Scan Interval
            </label>
            <div className="grid grid-cols-3 gap-2">
              {([2, 5, 10] as AutoScannerIntervalMinutes[]).map((mins) => {
                const active = (cfg?.intervalMinutes ?? 5) === mins;
                return (
                  <button
                    key={mins}
                    type="button"
                    disabled={busyControl}
                    onClick={() => void handleChangeInterval(mins)}
                    className={`py-2 px-2 text-xs font-semibold rounded-md border transition-colors tabular-nums ${
                      active
                        ? 'bg-zinc-950 text-white border-zinc-950'
                        : 'bg-white text-zinc-700 border-zinc-200 hover:border-zinc-400'
                    }`}
                  >
                    {mins} min
                  </button>
                );
              })}
            </div>
          </div>

          {/* Videos Per Batch selector */}
          <div className="space-y-2">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-zinc-500">
              Videos Per Batch
            </label>
            <div className="grid grid-cols-2 gap-2">
              {([20, 25] as AutoScannerBatchSize[]).map((size) => {
                const active = (cfg?.batchSize ?? 25) === size;
                return (
                  <button
                    key={size}
                    type="button"
                    disabled={busyControl}
                    onClick={() => void handleChangeBatchSize(size)}
                    className={`py-2 px-3 text-xs font-semibold rounded-md border transition-colors tabular-nums ${
                      active
                        ? 'bg-zinc-950 text-white border-zinc-950'
                        : 'bg-white text-zinc-700 border-zinc-200 hover:border-zinc-400'
                    }`}
                  >
                    {size} videos
                  </button>
                );
              })}
            </div>
          </div>

          {/* Timing summary */}
          <div className="grid grid-cols-2 gap-3 bg-zinc-50 border border-zinc-200 rounded-md p-3">
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                Last Scan Time
              </div>
              <div className="text-xs font-semibold text-zinc-900 mt-1 tabular-nums">
                {cfg?.lastScanAt ? formatDateTime(cfg.lastScanAt) : 'Never run'}
              </div>
            </div>
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                Next Scan Time
              </div>
              <div className="text-xs font-semibold text-zinc-900 mt-1 tabular-nums">
                {formatCountdown(
                  cfg?.nextScanAt ?? null,
                  Boolean(cfg?.enabled),
                  Boolean(prog?.running),
                  nowMs
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Live Cycle Progress Indicator */}
        {prog?.running && (
          <div className="bg-zinc-950 text-white rounded-md p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 font-semibold">
                <Loader2 className="w-4 h-4 animate-spin text-red-500" />
                <span>
                  Running {prog.triggerMode === 'manual_trigger' ? 'Manual Batch' : 'Scheduled Cycle'}
                  : {prog.processedInBatch} / {prog.totalInBatch} videos
                </span>
              </div>
              <div className="text-zinc-400 tabular-nums">
                Safe: {prog.safeInBatch} · Adult: {prog.adultInBatch} · Auto-Blocked:{' '}
                {prog.blockedInBatch} · Failed: {prog.failedInBatch}
              </div>
            </div>
            <div className="w-full h-2 bg-zinc-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-red-600 transition-all duration-300"
                style={{ width: `${Math.max(4, pct)}%` }}
              />
            </div>
            {prog.currentVideoId && (
              <div className="text-[11px] text-zinc-400 truncate">
                Currently scanning:{' '}
                <span className="text-white font-medium">
                  {prog.currentVideoCaption || prog.currentVideoId}
                </span>{' '}
                <span className="font-mono text-zinc-500">({prog.currentVideoId})</span>
              </div>
            )}
          </div>
        )}

        {cfg?.lastError && (
          <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>Last cycle notice: {cfg.lastError}</span>
          </div>
        )}
      </div>

      {/* SQL Migration v16 Banner */}
      {needsAutoScannerSqlV16 && (
        <div className="bg-white border border-zinc-300 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
          <div className="text-xs space-y-1">
            <div className="font-bold text-zinc-950 text-sm">
              Supabase SQL Migration v16 Recommended for Atomic Batch Locking &amp; Cycle Logs
            </div>
            <p className="text-zinc-600">
              Adds <span className="font-mono">scan_status</span>,{' '}
              <span className="font-mono">worker_claim_unscanned_videos()</span> (PostgreSQL{' '}
              <span className="font-mono">FOR UPDATE SKIP LOCKED</span>), retry tracking, and{' '}
              <span className="font-mono">auto_scanner_runs</span> table.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowSqlModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-red-600 hover:bg-red-700 text-white rounded-md whitespace-nowrap shrink-0"
          >
            <Database className="w-3.5 h-3.5" />
            Open SQL Migration v16
          </button>
        </div>
      )}

      {error && (
        <div className="p-4 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* 11 Required Dashboard Metrics */}
      {loading ? (
        <KpiGridSkeleton count={6} />
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="bg-white border border-zinc-200 rounded-lg p-4">
            <div className="text-[11px] font-medium text-zinc-500">Scanner Status</div>
            <div
              className={`text-xl font-bold mt-2 ${
                cfg?.enabled ? 'text-emerald-700' : 'text-zinc-950'
              }`}
            >
              {cfg?.enabled ? 'ON' : 'OFF'}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1">
              {prog?.running ? 'Cycle Active' : cfg?.enabled ? 'Scheduled' : 'Stopped'}
            </div>
          </div>

          <div className="bg-white border border-zinc-200 rounded-lg p-4">
            <div className="text-[11px] font-medium text-zinc-500">Scan Interval</div>
            <div className="text-xl font-bold text-zinc-950 mt-2 tabular-nums">
              {cfg?.intervalMinutes ?? 5} min
            </div>
            <div className="text-[11px] text-zinc-500 mt-1 tabular-nums">
              Batch limit: {cfg?.batchSize ?? 25}
            </div>
          </div>

          <div className="bg-white border border-zinc-200 rounded-lg p-4">
            <div className="text-[11px] font-medium text-zinc-500">Last Cycle Scanned</div>
            <div className="text-xl font-bold text-zinc-950 mt-2 tabular-nums">
              {formatCompactNumber(cfg?.lastCycleScannedCount ?? 0)}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1 truncate">
              {cfg?.lastScanAt ? formatDate(cfg.lastScanAt) : 'No cycle yet'}
            </div>
          </div>

          <div className="bg-white border border-zinc-200 rounded-lg p-4">
            <div className="text-[11px] font-medium text-zinc-500">Total Auto-Scanned</div>
            <div className="text-xl font-bold text-zinc-950 mt-2 tabular-nums">
              {formatCompactNumber(cfg?.totalAutoScanned ?? 0)}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1 tabular-nums">
              {formatCompactNumber(metrics.alreadyScannedCount)} scanned total
            </div>
          </div>

          <button
            type="button"
            onClick={() => setActiveTab('unscanned')}
            className="text-left bg-white border border-zinc-200 hover:border-zinc-400 rounded-lg p-4 transition-colors"
          >
            <div className="text-[11px] font-medium text-zinc-500">New Unscanned Videos</div>
            <div className="text-xl font-bold text-zinc-950 mt-2 tabular-nums">
              {formatCompactNumber(metrics.unscannedCount)}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1 tabular-nums">
              {metrics.scanningCount > 0 ? `${metrics.scanningCount} scanning now` : 'Pending queue'}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('adult_blocked')}
            className="text-left bg-white border border-red-200 hover:border-red-400 rounded-lg p-4 transition-colors"
          >
            <div className="text-[11px] font-medium text-red-700">Adult Videos Detected</div>
            <div className="text-xl font-bold text-red-600 mt-2 tabular-nums">
              {formatCompactNumber(metrics.adultDetectedCount)}
            </div>
            <div className="text-[11px] text-red-700 mt-1 tabular-nums">
              {formatCompactNumber(metrics.autoBlockedCount)} auto-blocked
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveTab('scanned');
              setScannedSubFilter('SAFE');
            }}
            className="text-left bg-white border border-emerald-200 hover:border-emerald-400 rounded-lg p-4 transition-colors"
          >
            <div className="text-[11px] font-medium text-emerald-700 flex items-center gap-1">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Safe Videos
            </div>
            <div className="text-xl font-bold text-emerald-700 mt-2 tabular-nums">
              {formatCompactNumber(metrics.safeCount)}
            </div>
            <div className="text-[11px] text-emerald-700 mt-1">Skipped in future cycles</div>
          </button>

          <div className="bg-white border border-zinc-200 rounded-lg p-4">
            <div className="text-[11px] font-medium text-zinc-500">Auto-Blocked Videos</div>
            <div className="text-xl font-bold text-zinc-950 mt-2 tabular-nums">
              {formatCompactNumber(metrics.autoBlockedCount)}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1">Hidden from public</div>
          </div>

          <button
            type="button"
            onClick={() => setActiveTab('unscanned')}
            className="text-left bg-white border border-zinc-200 hover:border-zinc-400 rounded-lg p-4 transition-colors"
          >
            <div className="text-[11px] font-medium text-zinc-500">Failed Scans</div>
            <div className="text-xl font-bold text-red-600 mt-2 tabular-nums">
              {formatCompactNumber(metrics.failedCount)}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1">Auto-retry up to 3x</div>
          </button>

          <div className="bg-white border border-zinc-200 rounded-lg p-4">
            <div className="text-[11px] font-medium text-zinc-500">Last Scan Time</div>
            <div className="text-sm font-bold text-zinc-950 mt-2 tabular-nums truncate">
              {cfg?.lastScanAt ? formatDateTime(cfg.lastScanAt) : '—'}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1 truncate">
              {cfg?.lastCycleSafeCount ?? 0} safe · {cfg?.lastCycleBlockedCount ?? 0} blocked
            </div>
          </div>

          <div className="bg-white border border-zinc-200 rounded-lg p-4 col-span-2 sm:col-span-1 lg:col-span-2">
            <div className="text-[11px] font-medium text-zinc-500">Next Scheduled Scan</div>
            <div className="text-sm font-bold text-zinc-950 mt-2 tabular-nums">
              {formatCountdown(
                cfg?.nextScanAt ?? null,
                Boolean(cfg?.enabled),
                Boolean(prog?.running),
                nowMs
              )}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1 truncate">
              {cfg?.nextScanAt && cfg.enabled
                ? formatDateTime(cfg.nextScanAt)
                : 'Enable scanner to schedule'}
            </div>
          </div>
        </div>
      )}

      {/* Navigation Tabs + Search */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'unscanned' as const, label: 'Unscanned New Videos', count: unscannedVideos.length },
            {
              id: 'scanned' as const,
              label: 'Already Scanned Videos',
              count: alreadyScannedVideos.length,
            },
            {
              id: 'adult_blocked' as const,
              label: 'Adult & Blocked Videos',
              count: adultAndBlockedVideos.length,
            },
            {
              id: 'runs' as const,
              label: 'Scan Cycle Logs & History',
              count: status?.recentRuns.length ?? 0,
              icon: History,
            },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-colors ${
                  active
                    ? 'bg-zinc-950 text-white'
                    : 'bg-white text-zinc-700 border border-zinc-200 hover:bg-zinc-50'
                }`}
              >
                {Icon && <Icon className="w-3.5 h-3.5" />}
                <span>{tab.label}</span>
                <span
                  className={`px-1.5 py-0.5 text-[10px] rounded tabular-nums ${
                    active ? 'bg-zinc-800 text-zinc-200' : 'bg-zinc-100 text-zinc-600'
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        {activeTab !== 'runs' && (
          <div className="flex items-center gap-2">
            {activeTab === 'scanned' && (
              <div className="inline-flex border border-zinc-200 rounded-md overflow-hidden bg-white">
                {(['all', 'SAFE', 'ADULT'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setScannedSubFilter(f)}
                    className={`px-2.5 py-1.5 text-[11px] font-semibold ${
                      scannedSubFilter === f
                        ? 'bg-zinc-900 text-white'
                        : 'text-zinc-600 hover:bg-zinc-50'
                    }`}
                  >
                    {f === 'all' ? 'All Scanned' : f === 'SAFE' ? 'Safe Only' : 'Adult & Blocked'}
                  </button>
                ))}
              </div>
            )}

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search caption, ID, creator…"
                className="pl-8 pr-3 py-1.5 text-xs border border-zinc-200 rounded-md bg-white w-56 focus:outline-none focus:border-zinc-400"
              />
            </div>
          </div>
        )}
      </div>

      {/* TAB 1/2/3: VIDEO QUEUE / ALREADY SCANNED / ADULT & BLOCKED */}
      {activeTab !== 'runs' && (
        <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
          {loading ? (
            <div className="p-4">
              <TableSkeleton rows={6} />
            </div>
          ) : currentList.length === 0 ? (
            <div className="p-12 text-center space-y-2">
              <Film className="w-8 h-8 text-zinc-300 mx-auto" />
              <div className="text-sm font-semibold text-zinc-900">
                {activeTab === 'unscanned'
                  ? 'No unscanned videos waiting in queue'
                  : activeTab === 'scanned'
                    ? 'No already scanned videos match your filter'
                    : 'No adult or blocked videos detected'}
              </div>
              <p className="text-xs text-zinc-500">
                {activeTab === 'unscanned'
                  ? 'All uploaded videos have already been scanned or blocked. Newly uploaded videos will appear here automatically.'
                  : 'Videos processed by either the Automatic or Manual Scanner appear here with their status.'}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                    <th className="py-3 px-4">Video</th>
                    <th className="py-3 px-4">Creator</th>
                    <th className="py-3 px-4">Scan Status</th>
                    <th className="py-3 px-4">Mode &amp; Score</th>
                    <th className="py-3 px-4">Visibility</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 text-sm">
                  {currentList.map((v) => {
                    const st = resolveScanStatus(v);
                    const safeThumb = isSafeHttpUrl(v.thumbnailUrl) ? v.thumbnailUrl : '';
                    const isBusy = busyVideoId === v.id;
                    const blocked = v.status === 'blocked' || Boolean(v.autoBlocked);

                    return (
                      <tr key={v.id} className="hover:bg-zinc-50/80 transition-colors">
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => setPreviewVideo(v)}
                              className="w-14 h-10 rounded bg-zinc-900 overflow-hidden shrink-0 flex items-center justify-center relative group"
                            >
                              {safeThumb ? (
                                <img
                                  src={safeThumb}
                                  alt={v.caption || 'Video'}
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <Film className="w-4 h-4 text-zinc-500" />
                              )}
                              <span className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
                                <Play className="w-4 h-4 text-white" />
                              </span>
                            </button>
                            <div className="min-w-0 max-w-[230px]">
                              <div className="font-semibold text-zinc-950 truncate flex items-center gap-1.5">
                                {st === 'SAFE' && (
                                  <CheckCircle2
                                    className="w-4 h-4 text-emerald-600 shrink-0"
                                    aria-label="Successfully scanned Safe"
                                  />
                                )}
                                <span className="truncate">{v.caption || 'Untitled video'}</span>
                              </div>
                              <div className="text-[11px] text-zinc-500 font-mono truncate">
                                {v.id}
                              </div>
                              <div className="text-[11px] text-zinc-500">
                                Uploaded {formatDate(v.createdAt)}
                                {(v.scanAttempts ?? 0) > 0 && st === 'SCAN_FAILED'
                                  ? ` · Attempt ${v.scanAttempts}/3`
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

                        <td className="py-3 px-4 max-w-[280px]">
                          <ScanStatusBadge video={v} />
                          {v.scanError && st === 'SCAN_FAILED' && (
                            <p
                              className="text-[11px] text-red-600 mt-1 line-clamp-2"
                              title={v.scanError}
                            >
                              {v.scanError}
                            </p>
                          )}
                          {(v.blockedReason || v.adultFlagReason) && st !== 'SAFE' && (
                            <p
                              className="text-[11px] text-zinc-600 mt-1 line-clamp-2"
                              title={v.blockedReason || v.adultFlagReason}
                            >
                              {v.blockedReason || v.adultFlagReason}
                            </p>
                          )}
                          {v.adultScannedAt && (
                            <div className="text-[10px] text-zinc-400 mt-0.5">
                              Scanned {formatDateTime(v.adultScannedAt)}
                            </div>
                          )}
                        </td>

                        <td className="py-3 px-4">
                          <div className="text-xs font-semibold text-zinc-800 capitalize">
                            {v.scannedByMode ?? (v.adultScannedAt ? 'manual' : '—')}
                          </div>
                          {typeof v.adultConfidence === 'number' && (
                            <div
                              className={`text-xs font-bold tabular-nums mt-0.5 ${
                                v.adultConfidence >= 75
                                  ? 'text-red-600'
                                  : v.adultConfidence >= 45
                                    ? 'text-amber-700'
                                    : 'text-emerald-700'
                              }`}
                            >
                              {v.adultConfidence}% adult score
                            </div>
                          )}
                        </td>

                        <td className="py-3 px-4">
                          <VideoStatusLabel status={v.status} />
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

                            {(blocked || v.status === 'hidden' || st === 'ADULT_DETECTED') && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleUnblockApprove(v)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-emerald-700 border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 rounded whitespace-nowrap"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                Unblock &amp; Approve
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

      {/* TAB 4: SCAN CYCLE LOGS & HISTORY */}
      {activeTab === 'runs' && (
        <div className="space-y-6">
          <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-zinc-200 bg-zinc-50 flex items-center justify-between">
              <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-700">
                Automatic Scan Cycle Logs
              </h2>
              <span className="text-xs text-zinc-500 tabular-nums">
                {status?.recentRuns.length ?? 0} recent cycles
              </span>
            </div>
            {!status || status.recentRuns.length === 0 ? (
              <div className="p-8 text-center text-xs text-zinc-500">
                No automatic scan cycles have run yet. Click &ldquo;Start Automatic Scanning&rdquo;
                or &ldquo;Scan Batch Now&rdquo; to execute the first batch.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                      <th className="py-2.5 px-4">Started</th>
                      <th className="py-2.5 px-4">Trigger</th>
                      <th className="py-2.5 px-4">Status</th>
                      <th className="py-2.5 px-4">Batch Limit</th>
                      <th className="py-2.5 px-4">Found / Scanned</th>
                      <th className="py-2.5 px-4">Safe</th>
                      <th className="py-2.5 px-4">Adult / Blocked</th>
                      <th className="py-2.5 px-4">Failed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100">
                    {status.recentRuns.map((run) => (
                      <tr key={run.id} className="hover:bg-zinc-50/70">
                        <td className="py-2.5 px-4 tabular-nums text-zinc-700">
                          {formatDateTime(run.startedAt)}
                        </td>
                        <td className="py-2.5 px-4 font-semibold text-zinc-900">
                          {run.triggerMode === 'manual_trigger'
                            ? 'Manual Batch Trigger'
                            : 'Scheduled Interval'}
                        </td>
                        <td className="py-2.5 px-4">
                          <span
                            className={`font-bold uppercase ${
                              run.status === 'completed'
                                ? 'text-emerald-700'
                                : run.status === 'failed'
                                  ? 'text-red-600'
                                  : 'text-zinc-900'
                            }`}
                          >
                            {run.status}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 tabular-nums">{run.batchSize}</td>
                        <td className="py-2.5 px-4 tabular-nums font-semibold">
                          {run.foundUnscanned} found / {run.scannedCount} scanned
                        </td>
                        <td className="py-2.5 px-4 tabular-nums text-emerald-700 font-semibold">
                          {run.safeCount}
                        </td>
                        <td className="py-2.5 px-4 tabular-nums text-red-600 font-semibold">
                          {run.adultDetectedCount} detected / {run.blockedCount} blocked
                        </td>
                        <td className="py-2.5 px-4 tabular-nums text-zinc-600">
                          {run.failedCount}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-zinc-200 bg-zinc-50 flex items-center justify-between">
              <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-700">
                Recent Per-Video Moderation Events
              </h2>
              <span className="text-xs text-zinc-500 tabular-nums">{history.length} records</span>
            </div>
            {history.length === 0 ? (
              <div className="p-8 text-center text-xs text-zinc-500">
                No per-video scan events recorded yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                      <th className="py-2.5 px-4">Time</th>
                      <th className="py-2.5 px-4">Video</th>
                      <th className="py-2.5 px-4">Result</th>
                      <th className="py-2.5 px-4">Confidence</th>
                      <th className="py-2.5 px-4">Engine</th>
                      <th className="py-2.5 px-4">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-100">
                    {history.slice(0, 60).map((item) => (
                      <tr key={item.id} className="hover:bg-zinc-50/70">
                        <td className="py-2.5 px-4 tabular-nums text-zinc-600 whitespace-nowrap">
                          {formatDateTime(item.createdAt)}
                        </td>
                        <td className="py-2.5 px-4 max-w-[200px]">
                          <div className="font-semibold text-zinc-900 truncate">
                            {item.caption || 'Untitled video'}
                          </div>
                          <div className="font-mono text-[10px] text-zinc-500 truncate">
                            {item.videoId}
                          </div>
                        </td>
                        <td className="py-2.5 px-4 font-semibold uppercase">
                          <span
                            className={
                              item.classification === 'safe'
                                ? 'text-emerald-700'
                                : 'text-red-600'
                            }
                          >
                            {item.actionTaken || item.classification}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 tabular-nums">
                          {item.confidence !== null ? `${item.confidence}%` : '—'}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-zinc-600">{item.engine}</td>
                        <td className="py-2.5 px-4 text-zinc-600 max-w-[260px] truncate">
                          {item.reason || '—'}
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

      {previewVideo && (
        <VideoPlayerModal video={previewVideo} onClose={() => setPreviewVideo(null)} />
      )}

      <ConfirmModal
        open={Boolean(videoToDelete)}
        title="Permanently Delete Video"
        description={
          videoToDelete
            ? `Permanently delete "${videoToDelete.caption || videoToDelete.id}" from Cloudflare R2/Storage and the database? Automatic Scanner never deletes videos automatically.`
            : ''
        }
        confirmLabel="Permanently Delete"
        destructive
        loading={actionBusy}
        onCancel={() => setVideoToDelete(null)}
        onConfirm={() => void handleConfirmDeleteSingle()}
      />

      <SqlSetupModal
        open={showSqlModal}
        schema={schema}
        onClose={() => setShowSqlModal(false)}
        onRecheck={() => {
          setShowSqlModal(false);
          void inspectSupabaseSchema().then((fresh) => {
            onSchemaUpdated?.(fresh);
            void loadAll(true);
          });
        }}
      />
    </div>
  );
}
