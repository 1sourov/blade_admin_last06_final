import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowRightLeft,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Cloud,
  Copy,
  Database,
  ExternalLink,
  Film,
  FolderOpen,
  Globe,
  HardDrive,
  Image as ImageIcon,
  Info,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  ShieldAlert,
  Trash2,
  Upload,
  UserCircle2,
  Users,
  X,
} from 'lucide-react';
import { SqlSetupModal } from '../components/SqlSetupModal';
import { ConfirmModal } from '../components/ui/ConfirmModal';
import { TableSkeleton } from '../components/ui/Skeletons';
import {
  R2DailyUploadsChart,
  R2MonthlyStorageChart,
  R2OperationsTrendChart,
  StorageSizeTrendChart,
  SupabaseApiRequestsChart,
} from '../components/ui/StorageCharts';
import { useToast } from '../components/ui/ToastProvider';
import {
  formatBytes,
  formatCompactNumber,
  formatDateTime,
  formatExactNumber,
  formatStorageUnits,
  isSafeHttpUrl,
} from '../lib/formatters';
import { inspectSupabaseSchema } from '../lib/schemaInspector';
import { getPreferences } from '../lib/supabaseClient';
import {
  deleteLegacySupabaseSourceObject,
  deleteStorageObject,
  fetchCompleteStorageOverview,
  listBucketObjects,
  migrateLegacyMediaItem,
  scanLegacyMediaForMigration,
  updateStorageQuotaGb,
  type LegacyMediaCandidate,
} from '../services/adminApi';
import { uploadFileToR2, type R2MediaCategory, type R2UploadResult } from '../services/r2Storage';
import type {
  SchemaInspectionResult,
  StorageAlertLevel,
  StorageMonitoringOverview,
  StorageObjectItem,
} from '../types/blade';

interface StoragePageProps {
  schema: SchemaInspectionResult;
  onOpenSettings?: () => void;
  onSchemaUpdated?: (next: SchemaInspectionResult) => void;
}

const UPLOAD_CATEGORIES: Array<{ id: R2MediaCategory; label: string }> = [
  { id: 'post-image', label: 'Post Image' },
  { id: 'cover', label: 'Cover Photo' },
  { id: 'banner', label: 'Banner' },
  { id: 'chat-media', label: 'Chat Media' },
  { id: 'avatar', label: 'Profile Avatar' },
  { id: 'thumbnail', label: 'Video Thumbnail' },
  { id: 'video', label: 'Video File' },
  { id: 'media', label: 'General Media' },
];

function progressBarTone(level: StorageAlertLevel): string {
  if (level === 'critical') return 'bg-red-600';
  if (level === 'high' || level === 'warning') return 'bg-amber-500';
  if (level === 'normal') return 'bg-emerald-600';
  return 'bg-zinc-300';
}

function statusMeta(
  level: StorageAlertLevel,
  unavailableLabel = 'Data unavailable'
): {
  textClass: string;
  label: string;
  Icon: typeof CheckCircle2;
} {
  if (level === 'critical') {
    return { textClass: 'text-red-700', label: 'Critical (>=95%)', Icon: ShieldAlert };
  }
  if (level === 'high') {
    return { textClass: 'text-amber-700', label: 'Approaching Limit (>=85%)', Icon: AlertTriangle };
  }
  if (level === 'warning') {
    return { textClass: 'text-amber-700', label: 'Approaching Allowance (>=70%)', Icon: AlertCircle };
  }
  if (level === 'normal') {
    return { textClass: 'text-emerald-700', label: 'Normal Usage', Icon: CheckCircle2 };
  }
  return { textClass: 'text-zinc-500', label: unavailableLabel, Icon: Info };
}

function InfoTooltip({ text }: { text: string }) {
  return (
    <span className="relative group inline-flex items-center align-middle ml-1">
      <button
        type="button"
        tabIndex={0}
        aria-label={text}
        className="text-zinc-400 hover:text-zinc-700 focus:outline-none"
      >
        <Info className="w-3.5 h-3.5" />
      </button>
      <span
        role="tooltip"
        className="pointer-events-none opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 z-30 w-64 px-2.5 py-1.5 text-[11px] font-normal leading-snug text-white bg-zinc-950 rounded shadow-lg"
      >
        {text}
      </span>
    </span>
  );
}

function QuotaProgressBar({
  label,
  percent,
  level,
  unavailableText = 'Data unavailable',
  rightSummary,
}: {
  label: string;
  percent: number | null | undefined;
  level: StorageAlertLevel;
  unavailableText?: string;
  rightSummary?: string | null;
}) {
  const hasPct = percent !== null && percent !== undefined && Number.isFinite(percent);
  return (
    <div>
      <div className="flex items-center justify-between text-[11px] text-zinc-600 mb-1 tabular-nums">
        <span>{label}</span>
        <span className="font-semibold text-zinc-950">
          {hasPct
            ? rightSummary ?? `${percent.toFixed(1)}%`
            : unavailableText}
        </span>
      </div>
      <div className="h-2 w-full bg-zinc-100 rounded-full overflow-hidden">
        <div
          className={`h-full rounded-full transition-all ${
            hasPct ? progressBarTone(level) : 'bg-zinc-200'
          }`}
          style={{
            width: hasPct ? `${Math.max(2, Math.min(100, Math.round(percent)))}%` : '0%',
          }}
        />
      </div>
    </div>
  );
}

export function StoragePage({ schema, onOpenSettings, onSchemaUpdated }: StoragePageProps) {
  const { pushToast } = useToast();
  const r2Prefs = getPreferences().r2;

  const [overview, setOverview] = useState<StorageMonitoringOverview | null>(null);
  const [monitoringError, setMonitoringError] = useState<string | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(true);
  const [refreshingOverview, setRefreshingOverview] = useState(false);
  const [autoRefreshMs, setAutoRefreshMs] = useState<number>(30_000);
  const [showSqlModal, setShowSqlModal] = useState(false);

  const [selectedPrefix, setSelectedPrefix] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [objects, setObjects] = useState<StorageObjectItem[]>([]);
  const [loadingObjects, setLoadingObjects] = useState(false);
  const [toDelete, setToDelete] = useState<StorageObjectItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [customQuotaInput, setCustomQuotaInput] = useState<string>(() => {
    const q = getPreferences().storageQuotaGb;
    return q ? String(q) : '';
  });
  const [savingQuota, setSavingQuota] = useState(false);

  // Direct Cloudflare R2 Media Upload State
  const [uploadCategory, setUploadCategory] = useState<R2MediaCategory>('post-image');
  const [uploadSubfolder, setUploadSubfolder] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadingMedia, setUploadingMedia] = useState(false);
  const [uploadStage, setUploadStage] = useState('');
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [lastUploaded, setLastUploaded] = useState<R2UploadResult | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);

  // Legacy Supabase -> Cloudflare R2 Migration State
  const [scanningLegacy, setScanningLegacy] = useState(false);
  const [legacyScanned, setLegacyScanned] = useState(false);
  const [legacyItems, setLegacyItems] = useState<LegacyMediaCandidate[]>([]);
  const [migratingId, setMigratingId] = useState<string | null>(null);
  const [migratingAll, setMigratingAll] = useState(false);
  const [migratedResults, setMigratedResults] = useState<
    Record<
      string,
      { r2Key: string; r2PublicUrl: string; sizeBytes: number; legacyDeleted?: boolean }
    >
  >({});
  const [migrationErrors, setMigrationErrors] = useState<Record<string, string>>({});
  const [deletingLegacyId, setDeletingLegacyId] = useState<string | null>(null);

  const needsStorageSqlV13 =
    !schema.rawRpcs.includes('get_blade_storage_monitoring') ||
    (schema.migrationVersion ?? 0) < 13;

  const loadOverview = useCallback(
    async (silent = false) => {
      if (silent) {
        setRefreshingOverview(true);
      } else {
        setLoadingOverview(true);
      }
      setMonitoringError(null);
      try {
        const data = await fetchCompleteStorageOverview();
        setOverview(data);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Unable to retrieve storage information.';
        setMonitoringError(msg);
        if (!silent) {
          pushToast({
            title: 'Storage monitoring failed',
            description: msg,
            variant: 'error',
          });
        }
      } finally {
        setLoadingOverview(false);
        setRefreshingOverview(false);
      }
    },
    [pushToast]
  );

  const loadObjects = useCallback(
    async (prefix: string) => {
      setLoadingObjects(true);
      try {
        const items = await listBucketObjects(prefix);
        setObjects(items);
      } catch (err) {
        setObjects([]);
        pushToast({
          title: 'Failed to list Cloudflare R2 objects',
          description: err instanceof Error ? err.message : 'Unable to reach R2 backend.',
          variant: 'error',
        });
      } finally {
        setLoadingObjects(false);
      }
    },
    [pushToast]
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    if (autoRefreshMs <= 0) return;
    const timer = setInterval(() => {
      void loadOverview(true);
    }, autoRefreshMs);
    return () => clearInterval(timer);
  }, [autoRefreshMs, loadOverview]);

  useEffect(() => {
    void loadObjects(selectedPrefix);
  }, [selectedPrefix, loadObjects]);

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      pushToast({ title: 'Copy failed', description: 'Clipboard unavailable.', variant: 'error' });
    }
  };

  const handleConfirmDelete = async () => {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await deleteStorageObject(toDelete.bucket, toDelete.path);
      pushToast({
        title: 'R2 object deleted',
        description: toDelete.path,
        variant: 'success',
      });
      setToDelete(null);
      await Promise.all([loadOverview(true), loadObjects(selectedPrefix)]);
    } catch (err) {
      pushToast({
        title: 'R2 delete failed',
        description: err instanceof Error ? err.message : 'Unable to remove object.',
        variant: 'error',
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleUpdateQuota = async (quotaGb: number | null) => {
    setSavingQuota(true);
    try {
      await updateStorageQuotaGb(quotaGb);
      setCustomQuotaInput(quotaGb ? String(quotaGb) : '');
      pushToast({
        title: quotaGb ? 'R2 threshold updated' : 'Using default 10 GB-month free allowance',
        description: quotaGb
          ? `Custom alert threshold set to ${quotaGb} GB-month.`
          : 'Reverted to Cloudflare R2 documented 10 GB-month free-tier allowance.',
        variant: 'success',
      });
      await loadOverview(true);
    } catch (err) {
      pushToast({
        title: 'Failed to save allowance threshold',
        description: err instanceof Error ? err.message : 'Unable to update threshold.',
        variant: 'error',
      });
    } finally {
      setSavingQuota(false);
    }
  };

  const executeDirectR2Upload = async () => {
    if (!uploadFile) {
      pushToast({ title: 'Select a media file first', variant: 'error' });
      return;
    }

    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setUploadError(null);
    setUploadingMedia(true);
    setUploadStage('Requesting Cloudflare R2 presigned upload…');
    setUploadPct(5);

    try {
      const result = await uploadFileToR2({
        file: uploadFile,
        fileName: uploadFile.name,
        contentType: uploadFile.type || undefined,
        category: uploadCategory,
        ownerOrSubfolder: uploadSubfolder.trim() || undefined,
        signal: controller.signal,
        onProgress: (stage, pct) => {
          setUploadStage(stage);
          setUploadPct(pct);
        },
      });
      setLastUploaded(result);
      setUploadFile(null);
      pushToast({
        title: 'Uploaded to Cloudflare R2',
        description: result.key,
        variant: 'success',
      });
      await Promise.all([loadOverview(true), loadObjects(selectedPrefix)]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'R2 upload failed.';
      setUploadError(msg);
      pushToast({ title: 'R2 upload failed', description: msg, variant: 'error' });
    } finally {
      uploadAbortRef.current = null;
      setUploadingMedia(false);
    }
  };

  const handleScanLegacy = async () => {
    setScanningLegacy(true);
    setMigrationErrors({});
    try {
      const items = await scanLegacyMediaForMigration(schema);
      setLegacyItems(items);
      setLegacyScanned(true);
      pushToast({
        title: 'Legacy media scan complete',
        description:
          items.length === 0
            ? 'All detected video, thumbnail, avatar, and verification URLs already point outside legacy storage.'
            : `Found ${items.length} media URL(s) ready to migrate to Cloudflare R2.`,
        variant: items.length === 0 ? 'success' : 'info',
      });
    } catch (err) {
      pushToast({
        title: 'Legacy scan failed',
        description: err instanceof Error ? err.message : 'Unable to scan database records.',
        variant: 'error',
      });
    } finally {
      setScanningLegacy(false);
    }
  };

  const handleMigrateSingle = async (item: LegacyMediaCandidate) => {
    setMigratingId(item.id);
    setMigrationErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    try {
      const res = await migrateLegacyMediaItem(schema, item);
      setMigratedResults((prev) => ({
        ...prev,
        [item.id]: {
          r2Key: res.r2Key,
          r2PublicUrl: res.r2PublicUrl,
          sizeBytes: res.sizeBytes,
        },
      }));
      pushToast({
        title: 'Migrated & verified in Cloudflare R2',
        description: res.r2Key,
        variant: 'success',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Migration failed.';
      setMigrationErrors((prev) => ({ ...prev, [item.id]: msg }));
      pushToast({ title: 'Migration failed', description: msg, variant: 'error' });
    } finally {
      setMigratingId(null);
    }
  };

  const handleMigrateAll = async () => {
    const pending = legacyItems.filter((item) => !migratedResults[item.id]);
    if (pending.length === 0) return;
    setMigratingAll(true);
    let succeeded = 0;
    for (const item of pending) {
      setMigratingId(item.id);
      try {
        const res = await migrateLegacyMediaItem(schema, item);
        succeeded += 1;
        setMigratedResults((prev) => ({
          ...prev,
          [item.id]: {
            r2Key: res.r2Key,
            r2PublicUrl: res.r2PublicUrl,
            sizeBytes: res.sizeBytes,
          },
        }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Migration failed.';
        setMigrationErrors((prev) => ({ ...prev, [item.id]: msg }));
      }
    }
    setMigratingId(null);
    setMigratingAll(false);
    pushToast({
      title: `Migrated ${succeeded} of ${pending.length} media file(s)`,
      description: 'Database URLs updated after R2 HEAD verification. Legacy files were preserved.',
      variant: succeeded === pending.length ? 'success' : 'info',
    });
    await Promise.all([loadOverview(true), loadObjects(selectedPrefix)]);
  };

  const handleDeleteLegacySource = async (item: LegacyMediaCandidate) => {
    if (!item.legacyBucket || !item.legacyPath || !migratedResults[item.id]) return;
    setDeletingLegacyId(item.id);
    try {
      await deleteLegacySupabaseSourceObject(item.legacyBucket, item.legacyPath);
      setMigratedResults((prev) => ({
        ...prev,
        [item.id]: { ...prev[item.id], legacyDeleted: true },
      }));
      pushToast({
        title: 'Legacy Supabase file removed',
        description: `${item.legacyBucket}/${item.legacyPath}`,
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Could not delete legacy file',
        description: err instanceof Error ? err.message : 'Storage delete denied.',
        variant: 'error',
      });
    } finally {
      setDeletingLegacyId(null);
    }
  };

  const prefixTabs = [
    { label: 'All Objects', prefix: '' },
    { label: 'Videos', prefix: `${r2Prefs.videosPrefix}/` },
    { label: 'Thumbnails', prefix: `${r2Prefs.thumbnailsPrefix}/` },
    { label: 'Avatars', prefix: `${r2Prefs.avatarsPrefix}/` },
    { label: 'Media / Posts / Chat', prefix: `${r2Prefs.mediaPrefix}/` },
  ];

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredObjects = normalizedSearch
    ? objects.filter(
        (o) =>
          o.path.toLowerCase().includes(normalizedSearch) ||
          o.mimeType.toLowerCase().includes(normalizedSearch)
      )
    : objects;

  const pendingLegacyCount = legacyItems.filter((item) => !migratedResults[item.id]).length;

  const db = overview?.supabaseDatabase;
  const supaStorage = overview?.supabaseStorage;
  const supaNet = overview?.supabaseNetwork;
  const supaOther = overview?.supabaseOther;
  const r2 = overview?.cloudflareR2;

  const dbStatusMeta = statusMeta(db?.alertLevel ?? 'unknown', 'Limit Unverified');
  const supaStorageStatusMeta = statusMeta(
    supaStorage?.alertLevel ?? 'unknown',
    'Quota Unverified'
  );
  const supaNetStatusMeta = statusMeta(supaNet?.alertLevel ?? 'unknown', 'Not provided by API');
  const r2StatusMeta = statusMeta(r2?.alertLevel ?? 'unknown', 'Measured (Uncapped)');
  const classAMeta = statusMeta(r2?.operations.classAAlertLevel ?? 'unknown', 'Unavailable');
  const classBMeta = statusMeta(r2?.operations.classBAlertLevel ?? 'unknown', 'Unavailable');

  const billingRangeLabel = r2
    ? `${r2.billingPeriodStart.slice(0, 10)} → ${r2.billingPeriodEnd.slice(0, 10)} UTC`
    : 'Current UTC Billing Month';

  return (
    <div className="space-y-8">
      {/* Top Page Header & Manual Controls */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-zinc-200 pb-5">
        <div>
          <h1 className="font-display text-2xl font-bold text-zinc-950">
            STORAGE &amp; USAGE MONITORING
          </h1>
          <p className="text-sm text-zinc-600 mt-0.5">
            Strictly separated live telemetry for Supabase infrastructure (Database, Storage,
            Network) and Cloudflare R2 media storage, monthly uploads, operations, and egress.
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-xs text-zinc-500 tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Clock className="w-3.5 h-3.5 text-zinc-400" />
              Last updated:{' '}
              <span className="font-medium text-zinc-800">
                {overview?.lastUpdatedAt ? formatDateTime(overview.lastUpdatedAt) : 'Loading…'}
              </span>
            </span>
            {supaOther?.projectRef && (
              <span>
                · Supabase Ref:{' '}
                <span className="font-mono text-zinc-700">{supaOther.projectRef}</span>
              </span>
            )}
            {r2?.activeBucketName && (
              <span>
                · Primary R2 Bucket:{' '}
                <span className="font-mono text-zinc-700">{r2.activeBucketName}</span>
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs bg-white border border-zinc-300 rounded-md text-zinc-700">
            <span className="text-zinc-500 font-medium">Auto-refresh</span>
            <select
              value={String(autoRefreshMs)}
              onChange={(e) => setAutoRefreshMs(Number(e.target.value))}
              className="bg-transparent font-semibold text-zinc-950 focus:outline-none"
            >
              <option value="0">Off</option>
              <option value="15000">15s</option>
              <option value="30000">30s</option>
              <option value="60000">60s</option>
            </select>
          </label>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold bg-white border border-zinc-300 rounded-md hover:bg-zinc-50"
            >
              <SettingsIcon className="w-3.5 h-3.5" /> R2 Settings
            </button>
          )}
          <button
            type="button"
            disabled={loadingOverview || refreshingOverview}
            onClick={() => {
              void loadOverview(false);
              void loadObjects(selectedPrefix);
            }}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md disabled:opacity-50"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${loadingOverview || refreshingOverview ? 'animate-spin' : ''}`}
            />
            Refresh
          </button>
        </div>
      </div>

      {/* SQL Migration v13 Notice */}
      {needsStorageSqlV13 && (
        <div className="bg-zinc-950 text-white rounded-lg p-4 flex flex-wrap items-center justify-between gap-4 border border-zinc-800">
          <div className="text-xs space-y-1">
            <div className="font-semibold text-sm">
              SQL Migration v13 Required for Complete Supabase Monitoring
            </div>
            <p className="text-zinc-300">
              Run non-destructive SQL migration v13 to enable{' '}
              <span className="font-mono">get_blade_storage_monitoring()</span> with exact{' '}
              <span className="font-mono">pg_database_size</span>, real DB growth snapshots,
              Supabase Storage image/video file counts, and Monthly Active Users.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowSqlModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-red-600 hover:bg-red-700 text-white rounded-md whitespace-nowrap shrink-0"
          >
            <Database className="w-3.5 h-3.5" />
            Open SQL Migration
          </button>
        </div>
      )}

      {/* Active Alerts (only when verified quota >= 70%) */}
      {overview && overview.alerts.length > 0 && (
        <div className="space-y-2">
          {overview.alerts.map((al) => {
            const isCrit = al.level === 'critical';
            return (
              <div
                key={al.id}
                className={`p-3.5 rounded-lg border flex items-start gap-2.5 text-xs ${
                  isCrit
                    ? 'bg-red-50 border-red-300 text-red-950'
                    : 'bg-amber-50 border-amber-300 text-amber-950'
                }`}
              >
                {isCrit ? (
                  <ShieldAlert className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                )}
                <div className="space-y-0.5">
                  <div className="font-bold">{al.title}</div>
                  <div>{al.message}</div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {monitoringError && (
        <div className="p-4 rounded-lg bg-red-50 border border-red-200 flex items-start gap-2 text-xs text-red-900">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <span>{monitoringError}</span>
        </div>
      )}

      {/* ===================================================================
          SECTION 1 (TOP): SUPABASE
         =================================================================== */}
      <section aria-labelledby="section-supabase-heading" className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-2 border-b border-zinc-200 pb-3">
          <div className="flex items-center gap-2.5">
            <span className="w-2.5 h-6 bg-emerald-600 rounded-sm shrink-0" aria-hidden="true" />
            <div>
              <h2
                id="section-supabase-heading"
                className="font-display text-lg font-bold tracking-tight text-zinc-950"
              >
                1. SUPABASE
              </h2>
              <p className="text-xs text-zinc-500">
                PostgreSQL database, Supabase Storage buckets, network/egress, and platform limits
                — strictly isolated from Cloudflare R2
              </p>
            </div>
          </div>
          <div className="text-[11px] text-zinc-500 tabular-nums">
            Billing window: {supaNet?.billingPeriodStart?.slice(0, 10) ?? '—'} →{' '}
            {supaNet?.billingPeriodEnd?.slice(0, 10) ?? '—'} UTC
          </div>
        </div>

        {/* 4 Distinct Supabase Sub-Categories: Database, Storage, Network/Bandwidth, Other Usage */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {/* A. Supabase Database */}
          <article className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Database className="w-4 h-4 text-emerald-700 shrink-0" />
                  <div>
                    <h3 className="text-sm font-bold text-zinc-950">
                      A. Supabase Database (PostgreSQL)
                      <InfoTooltip text="Measures actual PostgreSQL database size via pg_database_size, separate from Supabase Storage object buckets and Cloudflare R2." />
                    </h3>
                    <p className="text-[11px] text-zinc-500">
                      PostgreSQL database size vs verified disk / plan limit
                    </p>
                  </div>
                </div>
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-semibold ${dbStatusMeta.textClass}`}
                >
                  <dbStatusMeta.Icon className="w-3.5 h-3.5 shrink-0" />
                  <span>{loadingOverview && !overview ? 'Loading…' : dbStatusMeta.label}</span>
                </span>
              </div>

              {loadingOverview && !overview ? (
                <div className="space-y-2 py-3">
                  <div className="h-7 w-40 bg-zinc-100 rounded animate-pulse" />
                  <div className="h-2 w-full bg-zinc-100 rounded animate-pulse" />
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div>
                      <div className="text-[11px] text-zinc-500">Database Used</div>
                      <div className="text-2xl font-bold text-zinc-950 tabular-nums mt-0.5">
                        {db?.available && db.usedBytes !== null
                          ? formatBytes(db.usedBytes)
                          : 'Data unavailable'}
                      </div>
                      {db?.available && db.usedBytes !== null && (
                        <div className="text-xs text-zinc-500 tabular-nums mt-0.5">
                          {formatStorageUnits(db.usedBytes)}
                        </div>
                      )}
                    </div>
                    <div className="text-right">
                      <div className="text-[11px] text-zinc-500">Database Growth</div>
                      <div className="text-sm font-bold text-zinc-950 tabular-nums mt-0.5">
                        {db?.growthBytes !== null && db?.growthBytes !== undefined
                          ? `${db.growthBytes >= 0 ? '+' : ''}${formatBytes(db.growthBytes)}${
                              db.growthPercent !== null
                                ? ` (${db.growthPercent >= 0 ? '+' : ''}${db.growthPercent.toFixed(1)}%)`
                                : ''
                            }`
                          : 'Data unavailable'}
                      </div>
                      <div className="text-[11px] text-zinc-500 tabular-nums">
                        {db?.growthPeriodLabel ?? 'Requires >=2 daily snapshots'}
                      </div>
                    </div>
                  </div>

                  <QuotaProgressBar
                    label="Database Usage"
                    percent={db?.usagePercent}
                    level={db?.alertLevel ?? 'unknown'}
                    unavailableText="Data unavailable (limit unverified)"
                  />

                  <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-zinc-100 text-xs">
                    <div>
                      <dt className="text-[11px] text-zinc-500">Database Used</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {db?.usedBytes !== null && db?.usedBytes !== undefined
                          ? formatBytes(db.usedBytes)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Database Limit</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {db?.allocatedDiskBytes !== null && db?.allocatedDiskBytes !== undefined
                          ? formatBytes(db.allocatedDiskBytes)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Remaining</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {db?.remainingDiskBytes !== null && db?.remainingDiskBytes !== undefined
                          ? formatBytes(db.remainingDiskBytes)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Usage %</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {db?.usagePercent !== null && db?.usagePercent !== undefined
                          ? `${db.usagePercent.toFixed(1)}%`
                          : 'Data unavailable'}
                      </dd>
                    </div>
                  </dl>
                </>
              )}
            </div>

            <div className="pt-2 border-t border-zinc-100 space-y-1 text-[11px] text-zinc-500">
              {db?.databaseName && (
                <div>
                  Database: <span className="font-mono text-zinc-700">{db.databaseName}</span>
                  {db.diskType ? ` · Disk: ${db.diskType}` : ''}
                </div>
              )}
              {db?.unavailableReason && (
                <div className="text-amber-800">{db.unavailableReason}</div>
              )}
              {!db?.allocatedDiskBytes && db?.capacityUnavailableReason && (
                <div>{db.capacityUnavailableReason}</div>
              )}
            </div>
          </article>

          {/* B. Supabase Storage */}
          <article className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <FolderOpen className="w-4 h-4 text-emerald-700 shrink-0" />
                  <div>
                    <h3 className="text-sm font-bold text-zinc-950">
                      B. Supabase Storage (Buckets &amp; Objects)
                      <InfoTooltip text="Supabase Storage object buckets only. Completely separate from PostgreSQL database tables and Cloudflare R2." />
                    </h3>
                    <p className="text-[11px] text-zinc-500">
                      Bucket quota, file count, and image / video / other breakdown
                    </p>
                  </div>
                </div>
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-semibold ${supaStorageStatusMeta.textClass}`}
                >
                  <supaStorageStatusMeta.Icon className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {loadingOverview && !overview ? 'Loading…' : supaStorageStatusMeta.label}
                  </span>
                </span>
              </div>

              {loadingOverview && !overview ? (
                <div className="space-y-2 py-3">
                  <div className="h-7 w-40 bg-zinc-100 rounded animate-pulse" />
                  <div className="h-2 w-full bg-zinc-100 rounded animate-pulse" />
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div>
                      <div className="text-[11px] text-zinc-500">Supabase Storage Used</div>
                      <div className="text-2xl font-bold text-zinc-950 tabular-nums mt-0.5">
                        {supaStorage?.available && supaStorage.usedBytes !== null
                          ? formatBytes(supaStorage.usedBytes)
                          : 'Data unavailable'}
                      </div>
                      {supaStorage?.available && supaStorage.usedBytes !== null && (
                        <div className="text-xs text-zinc-500 tabular-nums mt-0.5">
                          {formatStorageUnits(supaStorage.usedBytes)}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-4 text-xs tabular-nums">
                      <div>
                        <div className="text-[11px] text-zinc-500">Buckets</div>
                        <div className="font-bold text-zinc-950">
                          {supaStorage ? formatExactNumber(supaStorage.buckets.length) : '—'}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-zinc-500">Stored Files</div>
                        <div className="font-bold text-zinc-950">
                          {supaStorage?.fileCount !== null && supaStorage?.fileCount !== undefined
                            ? formatExactNumber(supaStorage.fileCount)
                            : 'Data unavailable'}
                        </div>
                      </div>
                    </div>
                  </div>

                  <QuotaProgressBar
                    label="Supabase Storage Allowance"
                    percent={supaStorage?.usagePercent}
                    level={supaStorage?.alertLevel ?? 'unknown'}
                    unavailableText="Data unavailable (quota unverified)"
                  />

                  <dl className="grid grid-cols-3 sm:grid-cols-6 gap-2.5 pt-3 border-t border-zinc-100 text-xs">
                    <div>
                      <dt className="text-[11px] text-zinc-500">Allowance</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {supaStorage?.quotaBytes !== null && supaStorage?.quotaBytes !== undefined
                          ? formatBytes(supaStorage.quotaBytes)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Remaining</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {supaStorage?.remainingBytes !== null &&
                        supaStorage?.remainingBytes !== undefined
                          ? formatBytes(supaStorage.remainingBytes)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Usage %</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {supaStorage?.usagePercent !== null &&
                        supaStorage?.usagePercent !== undefined
                          ? `${supaStorage.usagePercent.toFixed(1)}%`
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Images</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {supaStorage?.imageCount !== null && supaStorage?.imageCount !== undefined
                          ? formatExactNumber(supaStorage.imageCount)
                          : 'Run v13'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Videos</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {supaStorage?.videoCount !== null && supaStorage?.videoCount !== undefined
                          ? formatExactNumber(supaStorage.videoCount)
                          : 'Run v13'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Other</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {supaStorage?.otherFileCount !== null &&
                        supaStorage?.otherFileCount !== undefined
                          ? formatExactNumber(supaStorage.otherFileCount)
                          : 'Run v13'}
                      </dd>
                    </div>
                  </dl>

                  {supaStorage && supaStorage.buckets.length > 0 && (
                    <div className="pt-2 border-t border-zinc-100 space-y-1">
                      <div className="text-[11px] font-semibold text-zinc-600">
                        File Usage by Bucket
                      </div>
                      <div className="divide-y divide-zinc-100 max-h-28 overflow-y-auto">
                        {supaStorage.buckets.map((b) => (
                          <div
                            key={b.name}
                            className="flex items-center justify-between text-xs py-1.5"
                          >
                            <span className="font-mono text-zinc-800 truncate">{b.name}</span>
                            <span className="text-[11px] text-zinc-500 tabular-nums whitespace-nowrap ml-2">
                              {b.fileCount !== null ? `${formatExactNumber(b.fileCount)} files` : '—'}{' '}
                              · {b.bytesUsed !== null ? formatBytes(b.bytesUsed) : '—'}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="pt-2 border-t border-zinc-100 space-y-1 text-[11px] text-zinc-500">
              {supaStorage?.unavailableReason && (
                <div className="text-amber-800">{supaStorage.unavailableReason}</div>
              )}
              {!supaStorage?.quotaBytes && supaStorage?.quotaUnavailableReason && (
                <div>{supaStorage.quotaUnavailableReason}</div>
              )}
            </div>
          </article>

          {/* C. Supabase Network / Bandwidth */}
          <article className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Globe className="w-4 h-4 text-emerald-700 shrink-0" />
                  <div>
                    <h3 className="text-sm font-bold text-zinc-950">
                      C. Supabase Network / Bandwidth
                      <InfoTooltip text="Supabase egress & network counters come strictly from official Management API / plan quota configuration. Cloudflare R2 $0 egress is reported separately below." />
                    </h3>
                    <p className="text-[11px] text-zinc-500">
                      Egress usage, included egress allowance, and cached vs uncached breakdown
                    </p>
                  </div>
                </div>
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-semibold ${supaNetStatusMeta.textClass}`}
                >
                  <supaNetStatusMeta.Icon className="w-3.5 h-3.5 shrink-0" />
                  <span>{supaNetStatusMeta.label}</span>
                </span>
              </div>

              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <div className="text-[11px] text-zinc-500">Supabase Egress Usage</div>
                  <div className="text-xl font-bold text-zinc-950 tabular-nums mt-0.5">
                    {supaNet?.totalEgressBytes !== null && supaNet?.totalEgressBytes !== undefined
                      ? formatBytes(supaNet.totalEgressBytes)
                      : 'Not provided by API'}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[11px] text-zinc-500">API Requests (Analytics)</div>
                  <div className="text-sm font-bold text-zinc-950 tabular-nums mt-0.5">
                    {supaNet?.apiRequestsCount !== null && supaNet?.apiRequestsCount !== undefined
                      ? formatExactNumber(supaNet.apiRequestsCount)
                      : 'Not provided by API'}
                  </div>
                </div>
              </div>

              <QuotaProgressBar
                label="Included Egress Allowance"
                percent={supaNet?.egressUsagePercent}
                level={supaNet?.alertLevel ?? 'unknown'}
                unavailableText="Not provided by API"
              />

              <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-zinc-100 text-xs">
                <div>
                  <dt className="text-[11px] text-zinc-500">Included Allowance</dt>
                  <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                    {supaNet?.egressQuotaBytes !== null && supaNet?.egressQuotaBytes !== undefined
                      ? formatBytes(supaNet.egressQuotaBytes)
                      : 'Not provided by API'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Remaining Egress</dt>
                  <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                    {supaNet?.remainingEgressBytes !== null &&
                    supaNet?.remainingEgressBytes !== undefined
                      ? formatBytes(supaNet.remainingEgressBytes)
                      : 'Data unavailable'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Cached Egress</dt>
                  <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                    {supaNet?.cachedEgressBytes !== null && supaNet?.cachedEgressBytes !== undefined
                      ? formatBytes(supaNet.cachedEgressBytes)
                      : 'Not provided by API'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Uncached Egress</dt>
                  <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                    {supaNet?.uncachedEgressBytes !== null &&
                    supaNet?.uncachedEgressBytes !== undefined
                      ? formatBytes(supaNet.uncachedEgressBytes)
                      : 'Not provided by API'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="pt-2 border-t border-zinc-100 text-[11px] text-zinc-500">
              {supaNet?.unavailableReason ??
                'Network metrics reflect official Supabase Management API availability.'}
            </div>
          </article>

          {/* D. Supabase Other Usage */}
          <article className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Users className="w-4 h-4 text-emerald-700 shrink-0" />
                  <div>
                    <h3 className="text-sm font-bold text-zinc-950">
                      D. Supabase Other Usage &amp; Project Resources
                      <InfoTooltip text="Aggregates verifiable Supabase project resources: disk utilization, Monthly Active Users (MAU) from auth records, API requests, and region." />
                    </h3>
                    <p className="text-[11px] text-zinc-500">
                      Disk usage, Monthly Active Users (MAU), API requests, and project limits
                    </p>
                  </div>
                </div>
                <span className="text-[11px] font-semibold text-zinc-600">
                  {supaOther?.status ?? 'Active'}
                </span>
              </div>

              <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3 text-xs">
                <div>
                  <dt className="text-[11px] text-zinc-500">Monthly Active Users (MAU)</dt>
                  <dd className="text-lg font-bold text-zinc-950 tabular-nums mt-0.5">
                    {supaOther?.monthlyActiveUsers !== null &&
                    supaOther?.monthlyActiveUsers !== undefined
                      ? formatExactNumber(supaOther.monthlyActiveUsers)
                      : 'Data unavailable'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Filesystem Disk Used</dt>
                  <dd className="text-lg font-bold text-zinc-950 tabular-nums mt-0.5">
                    {db?.diskFsUsedBytes !== null && db?.diskFsUsedBytes !== undefined
                      ? formatBytes(db.diskFsUsedBytes)
                      : 'Data unavailable'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">API Requests</dt>
                  <dd className="text-lg font-bold text-zinc-950 tabular-nums mt-0.5">
                    {supaOther?.apiRequestsCount !== null &&
                    supaOther?.apiRequestsCount !== undefined
                      ? formatCompactNumber(supaOther.apiRequestsCount)
                      : 'Not provided by API'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Storage Used</dt>
                  <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                    {supaStorage?.usedBytes !== null && supaStorage?.usedBytes !== undefined
                      ? formatBytes(supaStorage.usedBytes)
                      : 'Data unavailable'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Project Region</dt>
                  <dd className="font-semibold font-mono text-zinc-950 mt-0.5">
                    {supaOther?.region ?? 'Not provided by API'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Plan / Tier</dt>
                  <dd className="font-semibold text-zinc-950 mt-0.5">
                    {supaOther?.planName ?? 'Not provided by API'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="pt-2 border-t border-zinc-100 text-[11px] text-zinc-500">
              {supaOther?.limitsNote ??
                'All displayed values come directly from verified PostgreSQL queries or Supabase Management API.'}
            </div>
          </article>
        </div>

        {/* Supabase Real-Data Charts (only render data when verified points exist) & Largest Tables */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <StorageSizeTrendChart
            title="Supabase PostgreSQL Database History"
            subtitle="Verified daily pg_database_size snapshots recorded in blade_settings"
            points={(db?.history ?? []).map((h) => ({ date: h.date, bytes: h.usedBytes }))}
            accent="emerald"
            unavailableMessage="Requires at least 2 daily snapshots from get_blade_storage_monitoring() (v13). Daily size is recorded automatically each day you open Storage Monitoring."
            loading={loadingOverview && !overview}
          />
          <SupabaseApiRequestsChart
            series={supaNet?.apiRequestsSeries ?? []}
            loading={loadingOverview && !overview}
          />
        </div>

        {db && db.topTables.length > 0 && (
          <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-zinc-200 flex items-center justify-between">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-900">
                  Largest PostgreSQL Tables
                </h3>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Measured via <span className="font-mono">pg_total_relation_size</span> in{' '}
                  <span className="font-mono">public</span> schema
                </p>
              </div>
              <span className="text-[11px] text-zinc-500 tabular-nums">
                {db.topTables.length} tables
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-semibold text-zinc-500">
                    <th className="py-2.5 px-3">Table</th>
                    <th className="py-2.5 px-3 text-right">Est. Rows</th>
                    <th className="py-2.5 px-3 text-right">Data</th>
                    <th className="py-2.5 px-3 text-right">Indexes</th>
                    <th className="py-2.5 px-3 text-right">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-200">
                  {db.topTables.map((t) => (
                    <tr key={t.tableName} className="hover:bg-zinc-50">
                      <td className="py-2.5 px-3 font-mono font-semibold text-zinc-900">
                        {t.tableName}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-zinc-600">
                        {t.rowEstimate !== null ? formatExactNumber(t.rowEstimate) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-zinc-700">
                        {formatBytes(t.tableBytes)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-zinc-600">
                        {formatBytes(t.indexBytes)}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-zinc-950">
                        {formatBytes(t.totalBytes)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* ===================================================================
          SECTION 2 (BELOW SUPABASE): CLOUDFLARE R2
         =================================================================== */}
      <section aria-labelledby="section-r2-heading" className="space-y-4 pt-4 border-t-2 border-zinc-200">
        <div className="flex flex-wrap items-end justify-between gap-2 border-b border-zinc-200 pb-3">
          <div className="flex items-center gap-2.5">
            <span className="w-2.5 h-6 bg-red-600 rounded-sm shrink-0" aria-hidden="true" />
            <div>
              <h2
                id="section-r2-heading"
                className="font-display text-lg font-bold tracking-tight text-zinc-950"
              >
                2. CLOUDFLARE R2
              </h2>
              <p className="text-xs text-zinc-500">
                Primary media object storage, current billing-month uploads, Class A/B operations,
                and $0 egress telemetry — completely separate from Supabase
              </p>
            </div>
          </div>
          <div className="inline-flex items-center gap-1.5 text-[11px] text-zinc-600 tabular-nums">
            <Calendar className="w-3.5 h-3.5 text-zinc-400" />
            <span>Billing period: {billingRangeLabel}</span>
          </div>
        </div>

        {/* A. R2 Storage Overview & B. R2 Monthly Upload Statistics */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {/* A. R2 Storage Overview */}
          <article className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Cloud className="w-4 h-4 text-red-600 shrink-0" />
                  <div>
                    <h3 className="text-sm font-bold text-zinc-950">
                      A. R2 Storage Overview
                      <InfoTooltip text="Cloudflare R2 has no fixed maximum bucket capacity. The 10 GB-month allowance shown is Cloudflare's free-tier monthly storage allowance (time-weighted GB-month), NOT a hard storage limit or monthly upload limit." />
                    </h3>
                    <p className="text-[11px] text-zinc-500">
                      Cumulative stored data across all months (existing files stay billed until
                      deleted)
                    </p>
                  </div>
                </div>
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-semibold ${r2StatusMeta.textClass}`}
                >
                  <r2StatusMeta.Icon className="w-3.5 h-3.5 shrink-0" />
                  <span>{loadingOverview && !overview ? 'Loading…' : r2StatusMeta.label}</span>
                </span>
              </div>

              {loadingOverview && !overview ? (
                <div className="space-y-2 py-3">
                  <div className="h-7 w-40 bg-zinc-100 rounded animate-pulse" />
                  <div className="h-2 w-full bg-zinc-100 rounded animate-pulse" />
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div>
                      <div className="text-[11px] text-zinc-500">Total R2 Storage Used</div>
                      <div className="text-2xl font-bold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.available && r2.totalStorageBytes !== null
                          ? formatBytes(r2.totalStorageBytes)
                          : 'Data unavailable'}
                      </div>
                      {r2?.available && r2.totalStorageBytes !== null && (
                        <div className="text-xs text-zinc-500 tabular-nums mt-0.5">
                          {formatStorageUnits(r2.totalStorageBytes)}
                        </div>
                      )}
                    </div>
                    <div className="text-right">
                      <div className="text-[11px] text-zinc-500">
                        Total Stored Objects
                      </div>
                      <div className="text-xl font-bold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.objectCount !== null && r2?.objectCount !== undefined
                          ? `${formatExactNumber(r2.objectCount)}${
                              r2.inventoryTruncated ? '+' : ''
                            }`
                          : 'Data unavailable'}
                      </div>
                    </div>
                  </div>

                  <QuotaProgressBar
                    label={
                      r2?.allowanceSource === 'admin-threshold'
                        ? 'Custom Threshold Usage (GB-month · Estimated)'
                        : 'Monthly Free Storage Allowance (10 GB-month · Estimated)'
                    }
                    percent={r2?.gbMonthUsagePercent ?? r2?.freeTierUsagePercent}
                    level={r2?.alertLevel ?? 'unknown'}
                    unavailableText="Data unavailable"
                    rightSummary={
                      r2?.estimatedGbMonthUsed !== null && r2?.estimatedGbMonthUsed !== undefined
                        ? `${r2.estimatedGbMonthUsed.toFixed(3)} / ${r2.freeAllowanceGbMonth} GB-mo (${(
                            r2.gbMonthUsagePercent ?? 0
                          ).toFixed(1)}%)`
                        : undefined
                    }
                  />

                  <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2.5 pt-3 border-t border-zinc-100 text-xs">
                    <div>
                      <dt className="text-[11px] text-zinc-500">
                        Free Plan Allowance
                        <InfoTooltip text="Cloudflare R2 free tier includes 10 GB-month of storage per billing month (not a hard cap; additional storage is billed per GB-month)." />
                      </dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {r2 ? `${r2.freeAllowanceGbMonth} GB-month` : '10 GB-month'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Est. GB-Month So Far</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.estimatedGbMonthUsed !== null && r2?.estimatedGbMonthUsed !== undefined
                          ? `${r2.estimatedGbMonthUsed.toFixed(4)} GB-mo (Est.)`
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Est. Free Remaining</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.estimatedRemainingGbMonth !== null &&
                        r2?.estimatedRemainingGbMonth !== undefined
                          ? `${r2.estimatedRemainingGbMonth.toFixed(3)} GB-mo (Est.)`
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Payload Size</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.payloadSizeBytes !== null && r2?.payloadSizeBytes !== undefined
                          ? formatBytes(r2.payloadSizeBytes)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Metadata Size</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.metadataSizeBytes !== null && r2?.metadataSizeBytes !== undefined
                          ? formatBytes(r2.metadataSizeBytes)
                          : 'Not provided by API'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Pending Multipart</dt>
                      <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.pendingUploadCount !== null && r2?.pendingUploadCount !== undefined
                          ? formatExactNumber(r2.pendingUploadCount)
                          : 'Not provided by API'}
                      </dd>
                    </div>
                  </dl>
                </>
              )}
            </div>

            <div className="pt-2 border-t border-zinc-100 space-y-1 text-[11px] text-zinc-500">
              <div>
                Source: <span className="font-mono text-zinc-700">{r2?.metricsSource ?? '—'}</span>
                {r2?.metricsReportedAt ? ` · Analytics: ${formatDateTime(r2.metricsReportedAt)}` : ''}
              </div>
              {r2?.graphqlError && <div className="text-amber-800">{r2.graphqlError}</div>}
              {r2?.unavailableReason && <div className="text-red-700">{r2.unavailableReason}</div>}
            </div>
          </article>

          {/* B. R2 Monthly Upload Statistics */}
          <article className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Upload className="w-4 h-4 text-red-600 shrink-0" />
                  <div>
                    <h3 className="text-sm font-bold text-zinc-950">
                      B. R2 Monthly Upload Statistics (Current Month)
                      <InfoTooltip text="Counts ONLY objects with a LastModified timestamp inside the current UTC billing month. Objects uploaded in prior billing months are excluded from monthly uploads but still contribute to total R2 storage until deleted." />
                    </h3>
                    <p className="text-[11px] text-zinc-500">
                      New objects &amp; bytes uploaded since {billingRangeLabel.split(' ')[0]} UTC
                    </p>
                  </div>
                </div>
                <span className="text-[11px] font-semibold text-zinc-600 tabular-nums">
                  {r2?.monthlyUploads.available
                    ? r2.monthlyUploads.truncated
                      ? 'Sampled (Truncated)'
                      : 'Verified S3 Scan'
                    : 'Data unavailable'}
                </span>
              </div>

              {loadingOverview && !overview ? (
                <div className="space-y-2 py-3">
                  <div className="h-7 w-40 bg-zinc-100 rounded animate-pulse" />
                  <div className="h-12 w-full bg-zinc-100 rounded animate-pulse" />
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div>
                      <div className="text-[11px] text-zinc-500">
                        Data Uploaded This Billing Month
                      </div>
                      <div className="text-2xl font-bold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.monthlyUploads.available &&
                        r2.monthlyUploads.totalBytesUploaded !== null
                          ? formatBytes(r2.monthlyUploads.totalBytesUploaded)
                          : 'Data unavailable'}
                      </div>
                      {r2?.monthlyUploads.available &&
                        r2.monthlyUploads.totalBytesUploaded !== null && (
                          <div className="text-xs text-zinc-500 tabular-nums mt-0.5">
                            {formatStorageUnits(r2.monthlyUploads.totalBytesUploaded)}
                          </div>
                        )}
                    </div>
                    <div className="text-right">
                      <div className="text-[11px] text-zinc-500">New Objects This Month</div>
                      <div className="text-xl font-bold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.monthlyUploads.available &&
                        r2.monthlyUploads.newObjectCount !== null
                          ? `${formatExactNumber(r2.monthlyUploads.newObjectCount)}${
                              r2.monthlyUploads.truncated ? '+' : ''
                            }`
                          : 'Data unavailable'}
                      </div>
                    </div>
                  </div>

                  <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-zinc-100 text-xs">
                    <div>
                      <dt className="text-[11px] text-zinc-500">Videos Uploaded</dt>
                      <dd className="text-base font-bold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.monthlyUploads.videoCount !== null &&
                        r2?.monthlyUploads.videoCount !== undefined
                          ? formatExactNumber(r2.monthlyUploads.videoCount)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Thumbnails Uploaded</dt>
                      <dd className="text-base font-bold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.monthlyUploads.thumbnailCount !== null &&
                        r2?.monthlyUploads.thumbnailCount !== undefined
                          ? formatExactNumber(r2.monthlyUploads.thumbnailCount)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Images Uploaded</dt>
                      <dd className="text-base font-bold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.monthlyUploads.imageCount !== null &&
                        r2?.monthlyUploads.imageCount !== undefined
                          ? formatExactNumber(r2.monthlyUploads.imageCount)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Other Files</dt>
                      <dd className="text-base font-bold text-zinc-950 tabular-nums mt-0.5">
                        {r2?.monthlyUploads.otherCount !== null &&
                        r2?.monthlyUploads.otherCount !== undefined
                          ? formatExactNumber(r2.monthlyUploads.otherCount)
                          : 'Data unavailable'}
                      </dd>
                    </div>
                  </dl>
                </>
              )}
            </div>

            <div className="pt-2 border-t border-zinc-100 text-[11px] text-zinc-500">
              {r2?.monthlyUploads.unavailableReason ??
                'Existing objects from previous billing months remain stored across billing cycles unless deleted.'}
            </div>
          </article>
        </div>

        {/* Cumulative Stored R2 Media Breakdown (All Stored Objects) */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {[
            {
              label: 'Stored Videos',
              icon: Film,
              count: r2?.videoCount,
              bytes: r2?.videoBytes,
            },
            {
              label: 'All Stored Images',
              icon: ImageIcon,
              count: r2?.imageCount,
              bytes: r2?.imageBytes,
            },
            {
              label: 'Stored Thumbnails',
              icon: ImageIcon,
              count: r2?.thumbnailCount,
              bytes: r2?.thumbnailBytes,
            },
            {
              label: 'Stored Profile Pictures',
              icon: UserCircle2,
              count: r2?.profilePictureCount,
              bytes: r2?.profilePictureBytes,
            },
            {
              label: 'Other Stored Files',
              icon: HardDrive,
              count: r2?.otherCount,
              bytes: r2?.otherBytes,
            },
          ].map((card) => (
            <div key={card.label} className="bg-white border border-zinc-200 rounded-lg p-4">
              <div className="flex items-center justify-between gap-2 text-xs text-zinc-500">
                <span className="truncate">{card.label}</span>
                <card.icon className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
              </div>
              <div className="text-lg font-bold text-zinc-950 tabular-nums mt-1.5">
                {loadingOverview && !overview
                  ? '—'
                  : card.bytes !== null && card.bytes !== undefined
                  ? formatBytes(card.bytes)
                  : 'Data unavailable'}
              </div>
              <div className="text-[11px] text-zinc-500 tabular-nums mt-0.5">
                {card.count !== null && card.count !== undefined
                  ? `${formatCompactNumber(card.count)} objects${r2?.inventoryTruncated ? '+' : ''}`
                  : 'S3 scan required'}
              </div>
            </div>
          ))}
        </div>

        {/* C. R2 Requests and Operations & D. R2 Bandwidth and Egress */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {/* C. R2 Requests and Operations */}
          <article className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Activity className="w-4 h-4 text-red-600 shrink-0" />
                  <div>
                    <h3 className="text-sm font-bold text-zinc-950">
                      C. R2 Requests &amp; Operations
                      <InfoTooltip text="Measured directly via Cloudflare r2OperationsAdaptiveGroups. Class A (writes/lists: 1,000,000/mo free) and Class B (reads: 10,000,000/mo free) track API request volume, which differs from uploaded file counts." />
                    </h3>
                    <p className="text-[11px] text-zinc-500">
                      Class A (writes/lists), Class B (reads), and free delete requests this month
                    </p>
                  </div>
                </div>
                <span className="text-[11px] font-semibold text-zinc-600">
                  {r2?.operations.available ? 'GraphQL Verified' : 'Not provided by API'}
                </span>
              </div>

              <div className="space-y-3">
                <div>
                  <div className="flex items-center justify-between text-xs mb-1">
                    <span className="font-semibold text-zinc-900">
                      Class A Operations (Put / List / Multipart)
                    </span>
                    <span className={`text-[11px] font-semibold ${classAMeta.textClass}`}>
                      {classAMeta.label}
                    </span>
                  </div>
                  <QuotaProgressBar
                    label={`Free monthly allowance: ${formatExactNumber(
                      r2?.operations.classAFreeAllowance ?? 1_000_000
                    )}`}
                    percent={r2?.operations.classAUsagePercent}
                    level={r2?.operations.classAAlertLevel ?? 'unknown'}
                    unavailableText="Not provided by API"
                    rightSummary={
                      r2?.operations.classACount !== null &&
                      r2?.operations.classACount !== undefined
                        ? `${formatExactNumber(r2.operations.classACount)} used · ${formatExactNumber(
                            r2.operations.classARemaining
                          )} left (${(r2.operations.classAUsagePercent ?? 0).toFixed(2)}%)`
                        : undefined
                    }
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between text-xs mb-1">
                    <span className="font-semibold text-zinc-900">
                      Class B Operations (Get / Head)
                    </span>
                    <span className={`text-[11px] font-semibold ${classBMeta.textClass}`}>
                      {classBMeta.label}
                    </span>
                  </div>
                  <QuotaProgressBar
                    label={`Free monthly allowance: ${formatExactNumber(
                      r2?.operations.classBFreeAllowance ?? 10_000_000
                    )}`}
                    percent={r2?.operations.classBUsagePercent}
                    level={r2?.operations.classBAlertLevel ?? 'unknown'}
                    unavailableText="Not provided by API"
                    rightSummary={
                      r2?.operations.classBCount !== null &&
                      r2?.operations.classBCount !== undefined
                        ? `${formatExactNumber(r2.operations.classBCount)} used · ${formatExactNumber(
                            r2.operations.classBRemaining
                          )} left (${(r2.operations.classBUsagePercent ?? 0).toFixed(2)}%)`
                        : undefined
                    }
                  />
                </div>
              </div>

              <dl className="grid grid-cols-3 gap-3 pt-3 border-t border-zinc-100 text-xs">
                <div>
                  <dt className="text-[11px] text-zinc-500">Read Requests</dt>
                  <dd className="text-base font-bold text-zinc-950 tabular-nums mt-0.5">
                    {r2?.operations.readRequests !== null &&
                    r2?.operations.readRequests !== undefined
                      ? formatExactNumber(r2.operations.readRequests)
                      : 'Data unavailable'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Write Requests</dt>
                  <dd className="text-base font-bold text-zinc-950 tabular-nums mt-0.5">
                    {r2?.operations.writeRequests !== null &&
                    r2?.operations.writeRequests !== undefined
                      ? formatExactNumber(r2.operations.writeRequests)
                      : 'Data unavailable'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Delete Requests (Free)</dt>
                  <dd className="text-base font-bold text-zinc-950 tabular-nums mt-0.5">
                    {r2?.operations.deleteRequests !== null &&
                    r2?.operations.deleteRequests !== undefined
                      ? formatExactNumber(r2.operations.deleteRequests)
                      : 'Data unavailable'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="pt-2 border-t border-zinc-100 text-[11px] text-zinc-500">
              {r2?.operations.unavailableReason ??
                'Request counts track API operations (each multipart video upload issues multiple Class A part requests).'}
            </div>
          </article>

          {/* D. R2 Bandwidth and Egress */}
          <article className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Globe className="w-4 h-4 text-red-600 shrink-0" />
                  <div>
                    <h3 className="text-sm font-bold text-zinc-950">
                      D. R2 Bandwidth &amp; Egress
                      <InfoTooltip text="Cloudflare R2 provides unlimited free egress ($0/GB) across all plans. This section tracks actual R2 upload/download bytes for the current billing month, separate from Supabase egress." />
                    </h3>
                    <p className="text-[11px] text-zinc-500">
                      Current billing-month data transfer &amp; $0/GB R2 egress pricing model
                    </p>
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>$0 Egress Model</span>
                </span>
              </div>

              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <div className="text-[11px] text-zinc-500">
                    R2 Download Egress (Current Month)
                  </div>
                  <div className="text-2xl font-bold text-zinc-950 tabular-nums mt-0.5">
                    {r2?.egress.downloadEgressBytes !== null &&
                    r2?.egress.downloadEgressBytes !== undefined
                      ? formatBytes(r2.egress.downloadEgressBytes)
                      : 'Data unavailable'}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[11px] text-zinc-500">R2 Upload Ingress</div>
                  <div className="text-xl font-bold text-zinc-950 tabular-nums mt-0.5">
                    {r2?.egress.uploadIngressBytes !== null &&
                    r2?.egress.uploadIngressBytes !== undefined
                      ? formatBytes(r2.egress.uploadIngressBytes)
                      : 'Not provided by API'}
                  </div>
                </div>
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-zinc-100 text-xs">
                <div>
                  <dt className="text-[11px] text-zinc-500">R2 Egress Allowance</dt>
                  <dd className="font-semibold text-emerald-700 mt-0.5">
                    {r2?.egress.freeAllowanceLabel ?? 'Unlimited ($0 free egress on R2)'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-zinc-500">Egress Overage Fee</dt>
                  <dd className="font-semibold text-zinc-950 tabular-nums mt-0.5">
                    $0.00 / GB
                  </dd>
                </div>
              </dl>
            </div>

            <div className="pt-2 border-t border-zinc-100 space-y-1 text-[11px] text-zinc-500">
              <div>
                {r2?.egress.billingModelNote ??
                  'Cloudflare R2 charges $0.00/GB for data egress on all plans.'}
              </div>
              {r2?.egress.unavailableReason && (
                <div className="text-amber-800">{r2.egress.unavailableReason}</div>
              )}
            </div>
          </article>
        </div>

        {/* R2 Real-Data Charts (only render data curves when verified metrics exist) */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <R2MonthlyStorageChart
            series={r2?.monthlyStorageSeries ?? []}
            loading={loadingOverview && !overview}
          />
          <R2DailyUploadsChart
            series={r2?.monthlyUploads.dailySeries ?? []}
            available={r2?.monthlyUploads.available ?? false}
            unavailableReason={r2?.monthlyUploads.unavailableReason}
            loading={loadingOverview && !overview}
          />
          <R2OperationsTrendChart
            series={r2?.operations.dailySeries ?? []}
            available={r2?.operations.available ?? false}
            unavailableReason={r2?.operations.unavailableReason}
            loading={loadingOverview && !overview}
          />
        </div>

        {/* Multi-Bucket R2 Breakdown Table */}
        {r2 && r2.buckets.length > 0 && (
          <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-zinc-200 flex items-center justify-between">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-900">
                  Cloudflare R2 Buckets ({r2.buckets.length})
                </h3>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Deduplicated per-bucket storage, object count, and egress bytes
                </p>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-semibold text-zinc-500">
                    <th className="py-2.5 px-3">Bucket</th>
                    <th className="py-2.5 px-3 text-right">Objects</th>
                    <th className="py-2.5 px-3 text-right">Payload</th>
                    <th className="py-2.5 px-3 text-right">Total Used</th>
                    <th className="py-2.5 px-3 text-right">Month Egress</th>
                    <th className="py-2.5 px-3">Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-200">
                  {r2.buckets.map((b) => (
                    <tr key={b.name} className="hover:bg-zinc-50">
                      <td className="py-2.5 px-3 font-mono font-semibold text-zinc-900">
                        {b.name}
                        {b.location ? (
                          <span className="ml-1.5 text-[10px] font-normal text-zinc-500">
                            ({b.location})
                          </span>
                        ) : null}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-zinc-700">
                        {b.objectCount !== null ? formatExactNumber(b.objectCount) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-zinc-700">
                        {b.payloadSizeBytes !== null ? formatBytes(b.payloadSizeBytes) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-zinc-950">
                        {b.totalStorageBytes !== null ? formatBytes(b.totalStorageBytes) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-zinc-700">
                        {b.downloadBandwidthBytes !== null
                          ? formatBytes(b.downloadBandwidthBytes)
                          : '—'}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-zinc-500">
                        {b.source}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* ===================================================================
          R2 MANAGEMENT TOOLS (UPLOADER, THRESHOLDS, EXPLORER & MIGRATION)
         =================================================================== */}
      {/* Upload Any Media Directly to Cloudflare R2 */}
      <div className="bg-white border border-zinc-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-zinc-950">Upload Media Directly to Cloudflare R2</h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Upload post images, covers, banners, chat media, avatars, thumbnails, or videos via
              short-lived presigned URLs (multipart &gt;25 MB) and copy their CDN URL.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-3">
            <label className="block text-xs font-semibold text-zinc-900 mb-1">Media Type</label>
            <select
              value={uploadCategory}
              onChange={(e) => setUploadCategory(e.target.value as R2MediaCategory)}
              className="w-full px-3 py-2 text-xs border border-zinc-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-red-600"
            >
              {UPLOAD_CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-3">
            <label className="block text-xs font-semibold text-zinc-900 mb-1">
              Subfolder / User ID <span className="text-zinc-400 font-normal">(optional)</span>
            </label>
            <input
              type="text"
              value={uploadSubfolder}
              onChange={(e) => setUploadSubfolder(e.target.value)}
              placeholder="e.g. campaigns or user UUID"
              className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
            />
          </div>

          <div className="md:col-span-4">
            <label className="block text-xs font-semibold text-zinc-900 mb-1">Select File</label>
            <label className="flex items-center gap-2 px-3 py-2 text-xs border border-zinc-300 rounded-md bg-zinc-50 hover:border-red-600 cursor-pointer truncate">
              <Upload className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              <span className="truncate text-zinc-800">
                {uploadFile
                  ? `${uploadFile.name} (${formatBytes(uploadFile.size)})`
                  : 'Choose image, video, or audio file…'}
              </span>
              <input
                type="file"
                accept="image/*,video/*,audio/*"
                className="sr-only"
                onChange={(e) => {
                  setUploadError(null);
                  setUploadFile(e.target.files?.[0] ?? null);
                }}
              />
            </label>
          </div>

          <div className="md:col-span-2 flex items-center gap-2">
            {uploadingMedia ? (
              <button
                type="button"
                onClick={() => uploadAbortRef.current?.abort()}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-zinc-700 border border-zinc-300 hover:bg-zinc-50 rounded-md"
              >
                <X className="w-3.5 h-3.5" /> Cancel
              </button>
            ) : (
              <button
                type="button"
                disabled={!uploadFile}
                onClick={() => void executeDirectR2Upload()}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md disabled:opacity-40"
              >
                <Upload className="w-3.5 h-3.5" /> Upload to R2
              </button>
            )}
          </div>
        </div>

        {uploadingMedia && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-zinc-600">
              <span>{uploadStage}</span>
              <span className="tabular-nums font-mono">{uploadPct}%</span>
            </div>
            <div className="w-full h-2 bg-zinc-100 rounded-full overflow-hidden">
              <div
                className="h-full bg-red-600 transition-all duration-200"
                style={{ width: `${uploadPct}%` }}
              />
            </div>
          </div>
        )}

        {uploadError && !uploadingMedia && (
          <div className="p-3 rounded-md bg-red-50 border border-red-200 flex flex-wrap items-center justify-between gap-2 text-xs text-red-800">
            <span>{uploadError}</span>
            <button
              type="button"
              onClick={() => void executeDirectR2Upload()}
              className="px-2.5 py-1 text-xs font-semibold bg-red-600 text-white rounded hover:bg-red-700"
            >
              Retry
            </button>
          </div>
        )}

        {lastUploaded && (
          <div className="p-3 rounded-md bg-emerald-50 border border-emerald-200 space-y-1.5 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-emerald-900">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              Uploaded to Cloudflare R2 ({formatBytes(lastUploaded.sizeBytes)})
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-emerald-900">
              <span className="truncate">URL: {lastUploaded.publicUrl}</span>
              <button
                type="button"
                onClick={() => void handleCopy('last-url', lastUploaded.publicUrl)}
                className="inline-flex items-center gap-1 px-2 py-1 bg-white border border-emerald-300 rounded text-emerald-900 hover:bg-emerald-100 shrink-0"
              >
                {copiedId === 'last-url' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                Copy CDN URL
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-emerald-800">
              <span className="truncate">Key: {lastUploaded.key}</span>
              <button
                type="button"
                onClick={() => void handleCopy('last-key', lastUploaded.key)}
                className="inline-flex items-center gap-1 px-2 py-1 bg-white border border-emerald-300 rounded text-emerald-900 hover:bg-emerald-100 shrink-0"
              >
                {copiedId === 'last-key' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                Copy R2 Key
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Optional R2 Alert Threshold Selector */}
      <div className="bg-white border border-zinc-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="text-xs font-semibold text-zinc-950">
            Optional Cloudflare R2 Alert Threshold (GB-month)
          </div>
          <div className="text-xs text-zinc-500 mt-0.5">
            Cloudflare R2 defaults to the documented 10 GB-month free-tier allowance (not a hard
            bucket limit). Choose a custom GB-month budget below for 70% / 85% / 95% alerts.
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {[
            { label: 'Free Tier (10 GB)', gb: 10 },
            { label: '100 GB', gb: 100 },
            { label: '250 GB', gb: 250 },
            { label: '1 TB', gb: 1024 },
          ].map((preset) => {
            const active =
              r2?.allowanceSource === 'admin-threshold' &&
              r2.freeTierAllowanceBytes !== null &&
              Math.round(r2.freeTierAllowanceBytes / (1024 * 1024 * 1024)) === preset.gb;
            return (
              <button
                key={preset.gb}
                type="button"
                disabled={savingQuota}
                onClick={() => void handleUpdateQuota(preset.gb)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors ${
                  active
                    ? 'bg-zinc-950 text-white border-zinc-950'
                    : 'bg-white text-zinc-700 border-zinc-300 hover:bg-zinc-50'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
          <button
            type="button"
            disabled={savingQuota}
            onClick={() => void handleUpdateQuota(null)}
            className={`px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors ${
              r2?.allowanceSource !== 'admin-threshold'
                ? 'bg-zinc-950 text-white border-zinc-950'
                : 'bg-white text-zinc-700 border-zinc-300 hover:bg-zinc-50'
            }`}
          >
            Default (10 GB-mo Free)
          </button>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const parsed = Number(customQuotaInput);
              if (Number.isFinite(parsed) && parsed > 0) {
                void handleUpdateQuota(parsed);
              }
            }}
            className="flex items-center gap-1.5"
          >
            <input
              type="number"
              min="0.1"
              step="any"
              value={customQuotaInput}
              onChange={(e) => setCustomQuotaInput(e.target.value)}
              placeholder="Custom GB"
              className="w-24 px-2.5 py-1.5 text-xs border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
            />
            <button
              type="submit"
              disabled={savingQuota || !customQuotaInput || Number(customQuotaInput) <= 0}
              className="px-3 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md disabled:opacity-40"
            >
              Set GB
            </button>
          </form>
        </div>
      </div>

      {/* R2 Object Explorer */}
      <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-zinc-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {prefixTabs.map((tab) => (
              <button
                key={tab.label}
                type="button"
                onClick={() => setSelectedPrefix(tab.prefix)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors ${
                  selectedPrefix === tab.prefix
                    ? 'bg-zinc-950 text-white'
                    : 'bg-zinc-100 text-zinc-700 hover:bg-zinc-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-3">
            <div className="relative w-56">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter by key or MIME…"
                className="w-full pl-8 pr-3 py-1.5 text-xs border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
              />
            </div>
            <div className="text-xs text-zinc-500 tabular-nums whitespace-nowrap">
              {filteredObjects.length} objects
            </div>
          </div>
        </div>

        {loadingObjects ? (
          <TableSkeleton rows={6} cols={5} />
        ) : filteredObjects.length === 0 ? (
          <div className="py-14 px-6 text-center">
            <HardDrive className="w-8 h-8 text-zinc-300 mx-auto" />
            <p className="text-sm font-semibold text-zinc-950 mt-3">
              No objects found in Cloudflare R2
              {selectedPrefix ? ` under "${selectedPrefix}"` : ''}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-semibold text-zinc-500">
                  <th className="py-3 px-4">R2 Object Key</th>
                  <th className="py-3 px-4">MIME Type</th>
                  <th className="py-3 px-4 text-right">Size</th>
                  <th className="py-3 px-4">Last Modified</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 text-sm">
                {filteredObjects.map((obj) => {
                  const safeUrl = isSafeHttpUrl(obj.publicUrl);
                  return (
                    <tr key={obj.id} className="hover:bg-zinc-50">
                      <td className="py-3 px-4 font-mono text-xs text-zinc-900 max-w-md truncate">
                        {obj.path}
                      </td>
                      <td className="py-3 px-4 text-xs font-mono text-zinc-500">{obj.mimeType}</td>
                      <td className="py-3 px-4 text-right text-xs tabular-nums text-zinc-700">
                        {formatBytes(obj.sizeBytes)}
                      </td>
                      <td className="py-3 px-4 text-xs text-zinc-500 whitespace-nowrap tabular-nums">
                        {formatDateTime(obj.createdAt)}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center justify-end gap-1">
                          {safeUrl && (
                            <>
                              <button
                                type="button"
                                onClick={() => void handleCopy(`url:${obj.id}`, safeUrl)}
                                title="Copy public CDN URL"
                                className="p-1.5 text-zinc-500 hover:text-zinc-950 rounded"
                              >
                                {copiedId === `url:${obj.id}` ? (
                                  <Check className="w-4 h-4 text-emerald-600" />
                                ) : (
                                  <Copy className="w-4 h-4" />
                                )}
                              </button>
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                title="Open R2 CDN URL"
                                className="p-1.5 text-zinc-500 hover:text-zinc-950 rounded"
                              >
                                <ExternalLink className="w-4 h-4" />
                              </a>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => setToDelete(obj)}
                            title="Delete object from Cloudflare R2"
                            className="p-1.5 text-zinc-400 hover:text-red-600 hover:bg-red-50 rounded"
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

      {/* Legacy Media Migration (Supabase Storage -> Cloudflare R2) */}
      <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-zinc-200 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-zinc-950 flex items-center gap-2">
              <ArrowRightLeft className="w-4 h-4 text-red-600" />
              Legacy Media Migration (Supabase Storage / External → Cloudflare R2)
            </h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Scans existing database tables for non-R2 media URLs, copies them server-side into
              Cloudflare R2 with HEAD verification, and updates Supabase metadata URLs safely. Original
              legacy files are never auto-deleted.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={scanningLegacy || migratingAll}
              onClick={() => void handleScanLegacy()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border border-zinc-300 bg-white hover:bg-zinc-50 rounded-md disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${scanningLegacy ? 'animate-spin' : ''}`} />
              {scanningLegacy ? 'Scanning Database…' : 'Scan Database for Legacy Media'}
            </button>
            {pendingLegacyCount > 0 && (
              <button
                type="button"
                disabled={migratingAll}
                onClick={() => void handleMigrateAll()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md disabled:opacity-50"
              >
                <ArrowRightLeft className="w-3.5 h-3.5" />
                {migratingAll
                  ? 'Migrating…'
                  : `Migrate All (${pendingLegacyCount})`}
              </button>
            )}
          </div>
        </div>

        {legacyScanned && legacyItems.length === 0 ? (
          <div className="p-8 text-center text-xs text-zinc-600">
            <CheckCircle2 className="w-7 h-7 text-emerald-600 mx-auto mb-2" />
            All scanned video, thumbnail, avatar, and verification URLs are already on Cloudflare R2
            or compatible CDN storage.
          </div>
        ) : legacyItems.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-semibold text-zinc-500">
                  <th className="py-2.5 px-4">Record</th>
                  <th className="py-2.5 px-4">Type</th>
                  <th className="py-2.5 px-4">Current Source URL</th>
                  <th className="py-2.5 px-4">Target R2 Key</th>
                  <th className="py-2.5 px-4 text-right">Status / Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 text-xs">
                {legacyItems.map((item) => {
                  const done = migratedResults[item.id];
                  const errMsg = migrationErrors[item.id];
                  const busy = migratingId === item.id;
                  return (
                    <tr key={item.id} className="hover:bg-zinc-50">
                      <td className="py-2.5 px-4">
                        <div className="font-semibold text-zinc-900 truncate max-w-[190px]">
                          {item.label}
                        </div>
                        <div className="font-mono text-[11px] text-zinc-400">
                          {item.table} · {item.recordId.slice(0, 8)}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 font-mono text-zinc-700">{item.fieldType}</td>
                      <td className="py-2.5 px-4 font-mono text-zinc-500 max-w-[240px] truncate">
                        {item.sourceUrl}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-zinc-700 max-w-[240px] truncate">
                        {done ? done.r2Key : item.targetR2Key}
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        {done ? (
                          <div className="inline-flex items-center justify-end gap-2">
                            <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Migrated ({formatBytes(done.sizeBytes)})
                            </span>
                            {item.legacyBucket && item.legacyPath && !done.legacyDeleted && (
                              <button
                                type="button"
                                disabled={deletingLegacyId === item.id}
                                onClick={() => void handleDeleteLegacySource(item)}
                                className="px-2 py-1 text-[11px] font-semibold text-red-600 border border-red-200 hover:bg-red-50 rounded"
                              >
                                {deletingLegacyId === item.id
                                  ? 'Removing…'
                                  : 'Remove Legacy File'}
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="flex flex-col items-end gap-1">
                            <button
                              type="button"
                              disabled={busy || migratingAll}
                              onClick={() => void handleMigrateSingle(item)}
                              className="px-2.5 py-1 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded disabled:opacity-40"
                            >
                              {busy ? 'Migrating…' : 'Migrate to R2'}
                            </button>
                            {errMsg && (
                              <span className="text-[11px] text-red-600 max-w-[220px] truncate" title={errMsg}>
                                {errMsg}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      <ConfirmModal
        open={Boolean(toDelete)}
        title="Delete Cloudflare R2 Object"
        description={`Remove "${toDelete?.path}" from Cloudflare R2 bucket "${toDelete?.bucket}"? Any videos or profiles still referencing this URL will lose media playback.`}
        confirmLabel="Delete Object"
        destructive
        loading={deleting}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setToDelete(null)}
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
            await loadOverview(false);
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
