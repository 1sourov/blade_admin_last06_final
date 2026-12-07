import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Database,
  Edit3,
  Eye,
  EyeOff,
  Film,
  Loader2,
  Play,
  RotateCcw,
  ScanSearch,
  Search,
  ShieldAlert,
  ShieldOff,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { SqlSetupModal } from '../components/SqlSetupModal';
import { Avatar } from '../components/ui/Avatar';
import { ConfirmModal } from '../components/ui/ConfirmModal';
import { TableSkeleton } from '../components/ui/Skeletons';
import { VideoStatusLabel, VisibilityLabel } from '../components/ui/StatusText';
import { useToast } from '../components/ui/ToastProvider';
import { VideoPlayerModal } from '../components/ui/VideoPlayerModal';
import { formatCompactNumber, formatDate, isSafeHttpUrl } from '../lib/formatters';
import { inspectSupabaseSchema } from '../lib/schemaInspector';
import { getPreferences, getSupabaseClient } from '../lib/supabaseClient';
import {
  deleteVideoRecord,
  fetchAllFlaggedAdultVideos,
  fetchAllVideosForAdultScan,
  fetchCategories,
  fetchFlaggedAdultVideosCount,
  fetchVideosPage,
  hardDeleteVideosBatch,
  scanVideoForAdultContent,
  setVideoAdultFlag,
  updateVideoRecord,
} from '../services/adminApi';
import { isR2MediaUrl } from '../services/r2Storage';
import type {
  CategoryRecord,
  SchemaInspectionResult,
  VideoRecord,
  VideoStatus,
  VideoVisibility,
} from '../types/blade';

interface VideosPageProps {
  schema: SchemaInspectionResult;
  onSelectUser: (userId: string) => void;
  onNavigateUpload: () => void;
  onSchemaUpdated?: (next: SchemaInspectionResult) => void;
}

const PAGE_SIZE = 20;

export function VideosPage({
  schema,
  onSelectUser,
  onNavigateUpload,
  onSchemaUpdated,
}: VideosPageProps) {
  const { pushToast } = useToast();
  const [videos, setVideos] = useState<VideoRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [categories, setCategories] = useState<CategoryRecord[]>([]);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | VideoStatus>('all');
  const [visibilityFilter, setVisibilityFilter] = useState<'all' | VideoVisibility>('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [adultFlaggedOnly, setAdultFlaggedOnly] = useState(false);
  const [flaggedTotalCount, setFlaggedTotalCount] = useState(0);
  const [sortBy, setSortBy] = useState<'created_at' | 'views' | 'likes' | 'comments'>('created_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyVideoId, setBusyVideoId] = useState<string | null>(null);
  const [scanningVideoId, setScanningVideoId] = useState<string | null>(null);

  // Batch adult content scanning state (never auto-deletes)
  const [batchScanActive, setBatchScanActive] = useState(false);
  const [scanProgress, setScanProgress] = useState<{
    done: number;
    total: number;
    flaggedInRun: number;
    errorsInRun: number;
    currentCaption: string;
    lastError: string | null;
  } | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);

  // Multi-select checkboxes for individual/bulk deletion
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmDeleteSelectedOpen, setConfirmDeleteSelectedOpen] = useState(false);
  const [confirmDeleteAllFlaggedOpen, setConfirmDeleteAllFlaggedOpen] = useState(false);
  const [allFlaggedToDelete, setAllFlaggedToDelete] = useState<VideoRecord[]>([]);
  const [preparingDeleteAll, setPreparingDeleteAll] = useState(false);
  const [bulkDeleteProgress, setBulkDeleteProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const [previewVideo, setPreviewVideo] = useState<VideoRecord | null>(null);
  const [editingVideo, setEditingVideo] = useState<VideoRecord | null>(null);
  const [editCaption, setEditCaption] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editHashtags, setEditHashtags] = useState('');
  const [editStatus, setEditStatus] = useState<VideoStatus>('published');
  const [editVisibility, setEditVisibility] = useState<VideoVisibility>('public');
  const [editCategoryId, setEditCategoryId] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const [confirmModeration, setConfirmModeration] = useState<{
    video: VideoRecord;
    targetStatus: 'hidden' | 'blocked' | 'published';
  } | null>(null);
  const [moderationBusy, setModerationBusy] = useState(false);
  const [videoToDelete, setVideoToDelete] = useState<VideoRecord | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [showSqlModal, setShowSqlModal] = useState(false);

  const needsVideoModerationSql =
    !schema.rawRpcs.includes('admin_set_video_moderation') ||
    !schema.rawRpcs.includes('admin_set_video_adult_flag') ||
    !schema.rawRpcs.includes('admin_hard_delete_video') ||
    !schema.rawRpcs.includes('admin_record_moderation_result') ||
    !schema.rawRpcs.includes('admin_unblock_approve_video') ||
    !schema.rawRpcs.includes('is_video_publicly_visible') ||
    !schema.rawRpcs.includes('get_blade_migration_version') ||
    (schema.migrationVersion ?? 0) < 15 ||
    !schema.videos?.isHiddenCol ||
    !schema.videos?.isBlockedCol ||
    !schema.videos?.isAdultFlaggedCol;

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    void fetchCategories(schema)
      .then(setCategories)
      .catch(() => setCategories([]));
  }, [schema]);

  const refreshFlaggedCount = useCallback(async () => {
    try {
      const cnt = await fetchFlaggedAdultVideosCount(schema);
      setFlaggedTotalCount(cnt);
    } catch {
      // Ignore count refresh error
    }
  }, [schema]);

  const loadVideos = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const res = await fetchVideosPage(schema, {
          page,
          pageSize: PAGE_SIZE,
          search: debouncedSearch,
          statusFilter,
          visibilityFilter,
          categoryFilter,
          adultFlaggedOnly,
          sortBy,
          sortDir,
        });
        setVideos(res.videos);
        setTotal(res.total);
        setSelectedIds((prev) => {
          if (prev.size === 0) return prev;
          const visibleIds = new Set(res.videos.map((item) => item.id));
          const next = new Set<string>();
          prev.forEach((id) => {
            if (visibleIds.has(id)) next.add(id);
          });
          return next;
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load videos.');
      } finally {
        setLoading(false);
      }
      void refreshFlaggedCount();
    },
    [
      schema,
      page,
      debouncedSearch,
      statusFilter,
      visibilityFilter,
      categoryFilter,
      adultFlaggedOnly,
      sortBy,
      sortDir,
      refreshFlaggedCount,
    ]
  );

  useEffect(() => {
    void loadVideos(false);
  }, [loadVideos]);

  useEffect(() => {
    if (!schema.videos) return;
    const supabase = getSupabaseClient();
    const channel = supabase
      .channel('blade-videos-realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: schema.videos.table },
        () => void loadVideos(true)
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [schema.videos, loadVideos]);

  useEffect(() => {
    return () => {
      scanAbortRef.current?.abort();
    };
  }, []);

  const handleToggleAdultFilter = () => {
    setAdultFlaggedOnly((prev) => !prev);
    setSelectedIds(new Set());
    setPage(1);
  };

  const handleScanAllVideos = async (onlyUnscanned = false) => {
    if (batchScanActive) return;
    const controller = new AbortController();
    scanAbortRef.current = controller;
    setBatchScanActive(true);
    setScanProgress({
      done: 0,
      total: 0,
      flaggedInRun: 0,
      errorsInRun: 0,
      currentCaption: 'Loading uploaded videos…',
      lastError: null,
    });

    try {
      const queue = await fetchAllVideosForAdultScan(schema, { onlyUnscanned });
      if (controller.signal.aborted) return;

      if (queue.length === 0) {
        pushToast({
          title: onlyUnscanned ? 'No unscanned videos pending' : 'No videos to scan',
          description: onlyUnscanned
            ? 'All uploaded videos have already been scanned.'
            : 'Upload a video first to run adult content scanning.',
          variant: 'info',
        });
        setScanProgress(null);
        return;
      }

      let flaggedInRun = 0;
      let errorsInRun = 0;
      let lastError: string | null = null;

      setScanProgress({
        done: 0,
        total: queue.length,
        flaggedInRun: 0,
        errorsInRun: 0,
        currentCaption: queue[0]?.caption || queue[0]?.id || '',
        lastError: null,
      });

      for (let i = 0; i < queue.length; i += 1) {
        if (controller.signal.aborted) break;
        const vid = queue[i];
        setScanProgress({
          done: i,
          total: queue.length,
          flaggedInRun,
          errorsInRun,
          currentCaption: vid.caption || vid.id,
          lastError,
        });

        try {
          const verdict = await scanVideoForAdultContent(schema, vid, controller.signal);
          if (verdict.flagged) {
            flaggedInRun += 1;
          }
        } catch (err) {
          if (controller.signal.aborted) break;
          errorsInRun += 1;
          lastError = err instanceof Error ? err.message : 'Scan request failed.';
        }

        setScanProgress({
          done: i + 1,
          total: queue.length,
          flaggedInRun,
          errorsInRun,
          currentCaption: vid.caption || vid.id,
          lastError,
        });
      }

      await loadVideos(true);

      if (controller.signal.aborted) {
        pushToast({
          title: 'Adult content scan stopped',
          description: `Scanned partial batch. ${flaggedInRun} video(s) flagged — no videos were deleted automatically.`,
          variant: 'info',
        });
      } else if (errorsInRun > 0 && flaggedInRun === 0 && errorsInRun === queue.length) {
        pushToast({
          title: 'Adult content scan failed',
          description: lastError || 'Unable to scan videos. Check server Gemini configuration.',
          variant: 'error',
        });
      } else {
        pushToast({
          title: 'Adult content scan complete',
          description: `Scanned ${queue.length} video(s): ${flaggedInRun} flagged${
            errorsInRun > 0 ? `, ${errorsInRun} error(s)` : ''
          }. Review flagged videos manually — no videos were deleted automatically.`,
          variant: flaggedInRun > 0 ? 'info' : 'success',
        });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        pushToast({
          title: 'Unable to start adult content scan',
          description: err instanceof Error ? err.message : 'Failed to load videos for scanning.',
          variant: 'error',
        });
      }
    } finally {
      setBatchScanActive(false);
      scanAbortRef.current = null;
    }
  };

  const handleStopBatchScan = () => {
    scanAbortRef.current?.abort();
  };

  const handleScanSingleVideo = async (video: VideoRecord) => {
    setScanningVideoId(video.id);
    try {
      const verdict = await scanVideoForAdultContent(schema, video);
      pushToast({
        title: verdict.flagged ? 'Adult content detected & flagged' : 'Video scanned clean',
        description:
          verdict.reason ||
          (verdict.flagged
            ? 'Flagged for manual admin review (not deleted automatically).'
            : video.caption || video.id),
        variant: verdict.flagged ? 'info' : 'success',
      });
      await loadVideos(true);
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

  const handleDismissAdultFlag = async (video: VideoRecord) => {
    setBusyVideoId(video.id);
    try {
      await setVideoAdultFlag(schema, video.id, { flagged: false });
      pushToast({
        title: 'Adult content flag dismissed',
        description: video.caption || video.id,
        variant: 'success',
      });
      await loadVideos(true);
    } catch (err) {
      pushToast({
        title: 'Failed to clear flag',
        description: err instanceof Error ? err.message : 'Operation denied.',
        variant: 'error',
      });
    } finally {
      setBusyVideoId(null);
    }
  };

  const handleQuickStatus = async (video: VideoRecord, nextStatus: VideoStatus) => {
    setBusyVideoId(video.id);
    try {
      await updateVideoRecord(schema, video.id, { status: nextStatus });
      setVideos((prev) =>
        statusFilter !== 'all' && statusFilter !== nextStatus
          ? prev.filter((item) => item.id !== video.id)
          : prev.map((item) => (item.id === video.id ? { ...item, status: nextStatus } : item))
      );
      pushToast({
        title:
          nextStatus === 'hidden'
            ? 'Video hidden from public feed'
            : nextStatus === 'blocked'
            ? 'Video blocked'
            : 'Video published & visible',
        description: video.caption || video.id,
        variant: 'success',
      });
      await loadVideos(true);
    } catch (err) {
      pushToast({
        title: 'Status update failed',
        description: err instanceof Error ? err.message : 'Operation denied.',
        variant: 'error',
      });
    } finally {
      setBusyVideoId(null);
    }
  };

  const handleExecuteConfirmedModeration = async () => {
    if (!confirmModeration) return;
    setModerationBusy(true);
    try {
      await handleQuickStatus(confirmModeration.video, confirmModeration.targetStatus);
      setConfirmModeration(null);
    } finally {
      setModerationBusy(false);
    }
  };

  const handleConfirmDeleteVideo = async () => {
    if (!videoToDelete) return;
    setDeleteBusy(true);
    try {
      // Flagged adult content or Adult Content Filter deletions always permanently remove DB + Supabase Storage + R2 files
      const strategy =
        videoToDelete.isAdultFlagged || adultFlaggedOnly
          ? 'hard'
          : getPreferences().deletionStrategy;
      await deleteVideoRecord(schema, videoToDelete, strategy);
      pushToast({
        title:
          strategy === 'soft'
            ? 'Video marked deleted'
            : 'Video permanently deleted from DB & storage',
        description: videoToDelete.caption || videoToDelete.id,
        variant: 'success',
      });
      setSelectedIds((prev) => {
        if (!prev.has(videoToDelete.id)) return prev;
        const next = new Set(prev);
        next.delete(videoToDelete.id);
        return next;
      });
      setVideoToDelete(null);
      await loadVideos(true);
    } catch (err) {
      pushToast({
        title: 'Video delete failed',
        description: err instanceof Error ? err.message : 'Unable to delete video.',
        variant: 'error',
      });
    } finally {
      setDeleteBusy(false);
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

  const allOnPageSelected = videos.length > 0 && videos.every((v) => selectedIds.has(v.id));

  const toggleSelectAllOnPage = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) {
        videos.forEach((v) => next.delete(v.id));
      } else {
        videos.forEach((v) => next.add(v.id));
      }
      return next;
    });
  };

  const handleConfirmDeleteSelected = async () => {
    const selectedVideos = videos.filter((v) => selectedIds.has(v.id));
    if (selectedVideos.length === 0) {
      setConfirmDeleteSelectedOpen(false);
      return;
    }

    setBulkDeleteProgress({ done: 0, total: selectedVideos.length });
    try {
      const res = await hardDeleteVideosBatch(schema, selectedVideos, (done, tot) =>
        setBulkDeleteProgress({ done, total: tot })
      );
      setConfirmDeleteSelectedOpen(false);
      setSelectedIds(new Set());
      if (res.failed.length > 0) {
        pushToast({
          title: `Deleted ${res.deletedCount} video(s), ${res.failed.length} failed`,
          description: res.failed[0].error,
          variant: 'error',
        });
      } else {
        pushToast({
          title: `${res.deletedCount} selected video(s) deleted`,
          description: 'Removed from database records and Supabase Storage / Cloudflare R2.',
          variant: 'success',
        });
      }
      await loadVideos(true);
    } finally {
      setBulkDeleteProgress(null);
    }
  };

  const handleOpenDeleteAllFlagged = async () => {
    setPreparingDeleteAll(true);
    try {
      const flaggedList = await fetchAllFlaggedAdultVideos(schema);
      if (flaggedList.length === 0) {
        pushToast({
          title: 'No flagged videos found',
          description: 'There are currently no adult-flagged videos to delete.',
          variant: 'info',
        });
        await refreshFlaggedCount();
        return;
      }
      setAllFlaggedToDelete(flaggedList);
      setConfirmDeleteAllFlaggedOpen(true);
    } catch (err) {
      pushToast({
        title: 'Unable to prepare bulk deletion',
        description: err instanceof Error ? err.message : 'Failed to load flagged videos.',
        variant: 'error',
      });
    } finally {
      setPreparingDeleteAll(false);
    }
  };

  const handleConfirmDeleteAllFlagged = async () => {
    if (allFlaggedToDelete.length === 0) {
      setConfirmDeleteAllFlaggedOpen(false);
      return;
    }
    setBulkDeleteProgress({ done: 0, total: allFlaggedToDelete.length });
    try {
      const res = await hardDeleteVideosBatch(schema, allFlaggedToDelete, (done, tot) =>
        setBulkDeleteProgress({ done, total: tot })
      );
      setConfirmDeleteAllFlaggedOpen(false);
      setAllFlaggedToDelete([]);
      setSelectedIds(new Set());
      if (res.failed.length > 0) {
        pushToast({
          title: `Deleted ${res.deletedCount} flagged video(s), ${res.failed.length} failed`,
          description: res.failed[0].error,
          variant: 'error',
        });
      } else {
        pushToast({
          title: `All ${res.deletedCount} flagged video(s) deleted`,
          description: 'Permanently removed from database records and Supabase Storage / Cloudflare R2.',
          variant: 'success',
        });
      }
      await loadVideos(true);
    } finally {
      setBulkDeleteProgress(null);
    }
  };

  const openEdit = (video: VideoRecord) => {
    setEditingVideo(video);
    setEditCaption(video.caption);
    setEditDescription(video.description);
    setEditHashtags(video.hashtags.join(' '));
    setEditStatus(video.status);
    setEditVisibility(video.visibility);
    setEditCategoryId(video.categoryId ?? '');
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingVideo) return;
    setSavingEdit(true);
    try {
      const cat = categories.find((c) => c.id === editCategoryId);
      const hashtags = editHashtags
        .split(/[\s,]+/)
        .map((t) => t.trim())
        .filter(Boolean);

      await updateVideoRecord(schema, editingVideo.id, {
        caption: editCaption,
        description: editDescription,
        hashtags,
        status: editStatus,
        visibility: editVisibility,
        categoryId: cat?.id ?? null,
        categoryName: cat?.name ?? '',
      });

      pushToast({ title: 'Video updated', variant: 'success' });
      setEditingVideo(null);
      await loadVideos(true);
    } catch (err) {
      pushToast({
        title: 'Update failed',
        description: err instanceof Error ? err.message : 'Unable to save video changes.',
        variant: 'error',
      });
    } finally {
      setSavingEdit(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-zinc-950">ALL VIDEOS</h1>
          <p className="text-sm text-zinc-600 mt-0.5 tabular-nums">
            {total} {adultFlaggedOnly ? 'flagged adult' : ''} videos in{' '}
            <span className="font-mono">{schema.videos?.table ?? 'videos'}</span> · Adult scanning
            never deletes videos automatically.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1 p-1 bg-zinc-100 rounded-lg">
            {(['all', 'published', 'hidden', 'blocked'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => {
                  setStatusFilter(tab);
                  setPage(1);
                }}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md capitalize transition-colors whitespace-nowrap ${
                  statusFilter === tab
                    ? 'bg-white text-zinc-950 shadow-sm'
                    : 'text-zinc-600 hover:text-zinc-950'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleToggleAdultFilter}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-md border transition-colors whitespace-nowrap ${
              adultFlaggedOnly
                ? 'bg-red-600 text-white border-red-600 hover:bg-red-700'
                : flaggedTotalCount > 0
                ? 'bg-red-50 text-red-700 border-red-300 hover:bg-red-100'
                : 'bg-white text-zinc-800 border-zinc-300 hover:bg-zinc-50'
            }`}
          >
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
            <span>Adult Content Filter</span>
            <span
              className={`ml-0.5 px-1.5 py-0.5 text-[11px] font-mono rounded ${
                adultFlaggedOnly
                  ? 'bg-red-700 text-white'
                  : flaggedTotalCount > 0
                  ? 'bg-red-600 text-white'
                  : 'bg-zinc-100 text-zinc-700'
              }`}
            >
              {flaggedTotalCount}
            </span>
          </button>

          {batchScanActive ? (
            <button
              type="button"
              onClick={handleStopBatchScan}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-zinc-900 hover:bg-zinc-800 rounded-md transition-colors whitespace-nowrap"
            >
              <Square className="w-3.5 h-3.5 fill-white" />
              Stop Scan
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleScanAllVideos(false)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md transition-colors whitespace-nowrap"
            >
              <ScanSearch className="w-3.5 h-3.5" />
              Scan Videos for Adult Content
            </button>
          )}

          <button
            type="button"
            onClick={onNavigateUpload}
            className="px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md transition-colors whitespace-nowrap"
          >
            Upload Video
          </button>
        </div>
      </div>

      {/* Live Scan Progress Bar */}
      {scanProgress && (
        <div className="bg-zinc-950 text-white border border-zinc-800 rounded-lg p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs font-semibold">
              {batchScanActive ? (
                <Loader2 className="w-4 h-4 text-red-500 animate-spin shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
              <span>
                {batchScanActive
                  ? `Scanning uploaded videos (${scanProgress.done}/${scanProgress.total || '?'})`
                  : `Adult Content Scan Finished (${scanProgress.done}/${scanProgress.total})`}
              </span>
              {scanProgress.currentCaption && batchScanActive && (
                <span className="text-zinc-400 font-normal truncate max-w-[260px]">
                  · {scanProgress.currentCaption}
                </span>
              )}
            </div>
            <div className="flex items-center gap-3 text-xs tabular-nums">
              <span className="text-red-400 font-semibold">
                {scanProgress.flaggedInRun} flagged
              </span>
              {scanProgress.errorsInRun > 0 && (
                <span className="text-amber-400 font-semibold">
                  {scanProgress.errorsInRun} error(s)
                </span>
              )}
              {!batchScanActive && (
                <button
                  type="button"
                  onClick={() => setScanProgress(null)}
                  className="text-zinc-400 hover:text-white"
                  aria-label="Dismiss scan summary"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
          {scanProgress.total > 0 && (
            <div className="w-full h-1.5 bg-zinc-800 rounded overflow-hidden">
              <div
                className="h-full bg-red-600 transition-all duration-300"
                style={{
                  width: `${Math.min(
                    100,
                    Math.round((scanProgress.done / Math.max(1, scanProgress.total)) * 100)
                  )}%`,
                }}
              />
            </div>
          )}
          {scanProgress.lastError && (
            <p className="text-[11px] text-amber-300">Last error: {scanProgress.lastError}</p>
          )}
        </div>
      )}

      {/* Adult Content Moderation & Bulk Selection Action Bar */}
      {(adultFlaggedOnly || flaggedTotalCount > 0 || selectedIds.size > 0) && (
        <div
          className={`rounded-lg border p-4 flex flex-wrap items-center justify-between gap-3 ${
            adultFlaggedOnly
              ? 'bg-red-50 border-red-200'
              : 'bg-zinc-50 border-zinc-200'
          }`}
        >
          <div className="flex items-start gap-2.5 text-xs">
            <ShieldAlert
              className={`w-4 h-4 mt-0.5 shrink-0 ${
                flaggedTotalCount > 0 ? 'text-red-600' : 'text-zinc-500'
              }`}
            />
            <div>
              <div className="font-bold text-zinc-950">
                {adultFlaggedOnly
                  ? `Showing Flagged Adult Content Only (${flaggedTotalCount})`
                  : `Adult Content Moderation Queue (${flaggedTotalCount} flagged)`}
              </div>
              <p className="text-zinc-600 mt-0.5">
                Flagged videos are never deleted automatically. Review each item, select individual
                videos, or delete all flagged videos after confirmation. Deleting permanently removes
                database records and media files from Supabase Storage / Cloudflare R2.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {selectedIds.size > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="px-3 py-1.5 text-xs font-medium text-zinc-700 bg-white border border-zinc-300 hover:bg-zinc-100 rounded-md"
                >
                  Clear Selection ({selectedIds.size})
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

            {flaggedTotalCount > 0 && (
              <button
                type="button"
                disabled={preparingDeleteAll || batchScanActive}
                onClick={() => void handleOpenDeleteAllFlagged()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {preparingDeleteAll
                  ? 'Loading Flagged…'
                  : `Delete All Flagged (${flaggedTotalCount})`}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="bg-white border border-zinc-200 rounded-lg p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[230px]">
          <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by caption, owner username, or category…"
            className="w-full pl-9 pr-3 py-2 text-sm border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
          />
        </div>

        <select
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value as typeof statusFilter);
            setPage(1);
          }}
          className="px-3 py-2 text-sm border border-zinc-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-red-600"
        >
          <option value="all">All Statuses</option>
          <option value="published">Published</option>
          <option value="hidden">Hidden</option>
          <option value="blocked">Blocked</option>
          <option value="draft">Draft</option>
        </select>

        <select
          aria-label="Filter by visibility"
          value={visibilityFilter}
          onChange={(e) => {
            setVisibilityFilter(e.target.value as typeof visibilityFilter);
            setPage(1);
          }}
          className="px-3 py-2 text-sm border border-zinc-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-red-600"
        >
          <option value="all">All Visibility</option>
          <option value="public">Public</option>
          <option value="followers">Followers</option>
          <option value="private">Private</option>
        </select>

        {categories.length > 0 && (
          <select
            aria-label="Filter by category"
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              setPage(1);
            }}
            className="px-3 py-2 text-sm border border-zinc-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-red-600"
          >
            <option value="all">All Categories</option>
            {categories.map((c) => (
              <option key={c.id} value={schema.videos?.categoryIdCol ? c.id : c.name}>
                {c.name}
              </option>
            ))}
          </select>
        )}

        <select
          aria-label="Sort videos"
          value={`${sortBy}:${sortDir}`}
          onChange={(e) => {
            const [col, dir] = e.target.value.split(':');
            setSortBy(col as typeof sortBy);
            setSortDir(dir as 'asc' | 'desc');
            setPage(1);
          }}
          className="px-3 py-2 text-sm border border-zinc-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-red-600"
        >
          <option value="created_at:desc">Newest Uploads</option>
          <option value="created_at:asc">Oldest Uploads</option>
          <option value="views:desc">Most Viewed</option>
          <option value="likes:desc">Most Liked</option>
          <option value="comments:desc">Most Commented</option>
        </select>
      </div>

      {needsVideoModerationSql && (
        <div className="bg-zinc-950 text-white rounded-lg p-4 flex flex-wrap items-center justify-between gap-4 border border-zinc-800">
          <div className="text-xs space-y-1">
            <div className="font-semibold text-sm">
              Enable SQL Migration v15 for Automatic Adult Moderation, Auto-Block &amp; Hard Delete
            </div>
            <p className="text-zinc-300">
              Run the updated SQL migration to install{' '}
              <span className="font-mono">moderation_scan_history</span>,{' '}
              <span className="font-mono">admin_record_moderation_result()</span>,{' '}
              <span className="font-mono">admin_unblock_approve_video()</span>,{' '}
              <span className="font-mono">admin_hard_delete_video()</span>, and restrictive{' '}
              <span className="font-mono">is_video_publicly_visible()</span> policies.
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

      {error && (
        <div className="p-4 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">
          {error}
        </div>
      )}

      <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
        {loading ? (
          <TableSkeleton rows={8} cols={9} />
        ) : videos.length === 0 ? (
          <div className="py-16 px-6 text-center">
            {adultFlaggedOnly ? (
              <ShieldAlert className="w-8 h-8 text-emerald-500 mx-auto" />
            ) : (
              <Film className="w-8 h-8 text-zinc-300 mx-auto" />
            )}
            <p className="text-sm font-semibold text-zinc-950 mt-3">
              {adultFlaggedOnly ? 'No flagged adult videos found' : 'No videos found'}
            </p>
            <p className="text-xs text-zinc-500 mt-1">
              {adultFlaggedOnly
                ? 'Run "Scan Videos for Adult Content" above or toggle off Adult Content Filter to view all uploaded videos.'
                : debouncedSearch || statusFilter !== 'all' || visibilityFilter !== 'all'
                ? 'Try clearing your search or filters.'
                : 'Upload a video or wait for Android creators to publish content.'}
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
                      aria-label="Select all videos on this page"
                      checked={allOnPageSelected}
                      onChange={toggleSelectAllOnPage}
                      className="w-4 h-4 rounded border-zinc-300 text-red-600 focus:ring-red-600"
                    />
                  </th>
                  <th className="py-3 px-4">Thumbnail / Video</th>
                  <th className="py-3 px-4">Caption &amp; Moderation</th>
                  <th className="py-3 px-4">Owner</th>
                  <th className="py-3 px-4 text-right">Views</th>
                  <th className="py-3 px-4 text-right">Likes</th>
                  <th className="py-3 px-4 text-right">Comments</th>
                  <th className="py-3 px-4">Upload Date</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Visibility</th>
                  <th className="py-3 px-4 text-right">Moderation &amp; Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 text-sm">
                {videos.map((v) => {
                  const thumb = isSafeHttpUrl(v.thumbnailUrl);
                  const busy = busyVideoId === v.id;
                  const scanningThis = scanningVideoId === v.id;
                  const isSelected = selectedIds.has(v.id);
                  return (
                    <tr
                      key={v.id}
                      className={`transition-colors ${
                        v.isAdultFlagged
                          ? 'bg-red-50/40 hover:bg-red-50/75'
                          : isSelected
                          ? 'bg-zinc-50'
                          : 'hover:bg-zinc-50'
                      }`}
                    >
                      <td className="py-3 pl-4 pr-2 align-middle">
                        <input
                          type="checkbox"
                          aria-label={`Select video ${v.caption || v.id}`}
                          checked={isSelected}
                          onChange={() => toggleSelectRow(v.id)}
                          className="w-4 h-4 rounded border-zinc-300 text-red-600 focus:ring-red-600"
                        />
                      </td>
                      <td className="py-3 px-4">
                        <button
                          type="button"
                          onClick={() => setPreviewVideo(v)}
                          className={`w-12 h-16 rounded bg-zinc-950 overflow-hidden relative flex items-center justify-center border group ${
                            v.isAdultFlagged ? 'border-red-500 ring-1 ring-red-400' : 'border-zinc-200'
                          }`}
                          title="Play video"
                        >
                          {thumb ? (
                            <img
                              src={thumb}
                              alt={v.caption || 'Video thumbnail'}
                              referrerPolicy="no-referrer"
                              className={`w-full h-full object-cover ${
                                v.isAdultFlagged ? 'blur-[2px] group-hover:blur-none transition-all' : ''
                              }`}
                            />
                          ) : (
                            <Film className="w-4 h-4 text-zinc-500" />
                          )}
                          <span className="absolute inset-0 bg-black/35 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
                            <Play className="w-4 h-4 text-white fill-white" />
                          </span>
                        </button>
                      </td>
                      <td className="py-3 px-4 max-w-[280px]">
                        <div className="font-semibold text-zinc-950 truncate">
                          {v.caption || 'Untitled'}
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate mt-0.5">
                          {v.categoryName || 'Uncategorized'}
                          {v.hashtags.length > 0 && ` · ${v.hashtags.slice(0, 3).join(' ')}`}
                          {(v.storageProvider === 'cloudflare-r2' || isR2MediaUrl(v.videoUrl)) && (
                            <span className="ml-1.5 text-zinc-700 font-semibold">· R2</span>
                          )}
                        </div>
                        {v.isAdultFlagged ? (
                          <div className="mt-1.5 p-1.5 rounded bg-red-100/80 border border-red-200 text-[11px] text-red-900 space-y-0.5">
                            <div className="flex items-center gap-1 font-bold text-red-700">
                              <ShieldAlert className="w-3 h-3 shrink-0" />
                              <span>ADULT CONTENT FLAGGED</span>
                              {v.adultConfidence !== null && (
                                <span className="font-mono ml-auto">{v.adultConfidence}%</span>
                              )}
                            </div>
                            {v.adultFlagReason && (
                              <div className="text-red-800 line-clamp-2" title={v.adultFlagReason}>
                                {v.adultFlagReason}
                              </div>
                            )}
                          </div>
                        ) : (
                          v.adultScannedAt && (
                            <div className="mt-1 text-[10px] font-medium text-emerald-700 flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3 shrink-0" />
                              Scanned clean ({formatDate(v.adultScannedAt)})
                            </div>
                          )
                        )}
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
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-zinc-900 group-hover:text-red-600 truncate max-w-[130px]">
                              {v.ownerUsername
                                ? `@${v.ownerUsername}`
                                : v.ownerName || v.ownerId.slice(0, 8)}
                            </div>
                          </div>
                        </button>
                      </td>
                      <td className="py-3 px-4 text-right tabular-nums text-xs text-zinc-900">
                        {formatCompactNumber(v.viewsCount)}
                      </td>
                      <td className="py-3 px-4 text-right tabular-nums text-xs text-zinc-700">
                        {formatCompactNumber(v.likesCount)}
                      </td>
                      <td className="py-3 px-4 text-right tabular-nums text-xs text-zinc-700">
                        {formatCompactNumber(v.commentsCount)}
                      </td>
                      <td className="py-3 px-4 text-xs text-zinc-600 whitespace-nowrap tabular-nums">
                        {formatDate(v.createdAt)}
                      </td>
                      <td className="py-3 px-4">
                        <VideoStatusLabel status={v.status} />
                      </td>
                      <td className="py-3 px-4">
                        <VisibilityLabel visibility={v.visibility} />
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
                            disabled={scanningThis || batchScanActive}
                            onClick={() => void handleScanSingleVideo(v)}
                            title="Scan this video for adult content"
                            className="p-1.5 text-zinc-600 hover:text-zinc-950 hover:bg-zinc-100 rounded disabled:opacity-40"
                          >
                            {scanningThis ? (
                              <Loader2 className="w-4 h-4 animate-spin text-red-600" />
                            ) : (
                              <ScanSearch className="w-4 h-4" />
                            )}
                          </button>

                          {v.isAdultFlagged && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleDismissAdultFlag(v)}
                              title="Dismiss false-positive adult flag"
                              className="inline-flex items-center gap-1 px-2 py-1 text-xs font-semibold text-zinc-700 border border-zinc-300 bg-white hover:bg-zinc-100 rounded transition-colors whitespace-nowrap shrink-0"
                            >
                              <ShieldOff className="w-3.5 h-3.5" />
                              Dismiss
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => openEdit(v)}
                            title="Edit video"
                            className="p-1.5 text-zinc-600 hover:text-zinc-950 hover:bg-zinc-100 rounded"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>

                          {v.status === 'hidden' ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleQuickStatus(v, 'published')}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-emerald-700 border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 rounded transition-colors whitespace-nowrap shrink-0"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              Unhide
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                setConfirmModeration({ video: v, targetStatus: 'hidden' })
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-amber-800 border border-amber-200 bg-amber-50 hover:bg-amber-100 rounded transition-colors whitespace-nowrap shrink-0"
                            >
                              <EyeOff className="w-3.5 h-3.5" />
                              Hide
                            </button>
                          )}

                          {v.status === 'blocked' ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleQuickStatus(v, 'published')}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-emerald-700 border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 rounded transition-colors whitespace-nowrap shrink-0"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              Unblock
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                setConfirmModeration({ video: v, targetStatus: 'blocked' })
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-red-600 border border-red-200 hover:bg-red-50 rounded transition-colors whitespace-nowrap shrink-0"
                            >
                              <Ban className="w-3.5 h-3.5" />
                              Block
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setVideoToDelete(v)}
                            title="Delete video from database & storage"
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

        <div className="flex items-center justify-between px-4 py-3 border-t border-zinc-200 bg-zinc-50 text-xs text-zinc-600">
          <div className="tabular-nums">
            Page {page} of {totalPages} · {total} videos
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-zinc-300 rounded hover:bg-zinc-100 disabled:opacity-40"
            >
              <ChevronLeft className="w-3.5 h-3.5" /> Prev
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-zinc-300 rounded hover:bg-zinc-100 disabled:opacity-40"
            >
              Next <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Edit Video Modal */}
      {editingVideo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60">
          <div className="w-full max-w-lg bg-white border border-zinc-200 rounded-lg shadow-xl overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-200">
              <h3 className="text-base font-bold text-zinc-950">Edit Video</h3>
              <button
                type="button"
                onClick={() => setEditingVideo(null)}
                className="p-1 text-zinc-400 hover:text-zinc-950"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveEdit} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-zinc-900 mb-1">Caption</label>
                <input
                  type="text"
                  value={editCaption}
                  onChange={(e) => setEditCaption(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-900 mb-1">Description</label>
                <textarea
                  rows={3}
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-900 mb-1">Hashtags</label>
                <input
                  type="text"
                  value={editHashtags}
                  onChange={(e) => setEditHashtags(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
                />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-zinc-900 mb-1">Category</label>
                  <select
                    value={editCategoryId}
                    onChange={(e) => setEditCategoryId(e.target.value)}
                    className="w-full px-2.5 py-2 text-sm border border-zinc-300 rounded-md bg-white"
                  >
                    <option value="">None</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-900 mb-1">Status</label>
                  <select
                    value={editStatus}
                    onChange={(e) => setEditStatus(e.target.value as VideoStatus)}
                    className="w-full px-2.5 py-2 text-sm border border-zinc-300 rounded-md bg-white"
                  >
                    <option value="published">Published</option>
                    <option value="hidden">Hidden</option>
                    <option value="blocked">Blocked</option>
                    <option value="draft">Draft</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-zinc-900 mb-1">
                    Visibility
                  </label>
                  <select
                    value={editVisibility}
                    onChange={(e) => setEditVisibility(e.target.value as VideoVisibility)}
                    className="w-full px-2.5 py-2 text-sm border border-zinc-300 rounded-md bg-white"
                  >
                    <option value="public">Public</option>
                    <option value="followers">Followers</option>
                    <option value="private">Private</option>
                  </select>
                </div>
              </div>
              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingVideo(null)}
                  className="px-4 py-2 text-sm font-medium text-zinc-700 border border-zinc-300 rounded-md"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="px-4 py-2 text-sm font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md disabled:opacity-50"
                >
                  {savingEdit ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <VideoPlayerModal
        video={previewVideo}
        onClose={() => setPreviewVideo(null)}
        onOpenOwner={onSelectUser}
      />

      <ConfirmModal
        open={Boolean(confirmModeration)}
        title={confirmModeration?.targetStatus === 'blocked' ? 'Block Video' : 'Hide Video'}
        description={
          confirmModeration?.targetStatus === 'blocked'
            ? `Block "${confirmModeration.video.caption || confirmModeration.video.id}"? It will remain in storage and the database, but normal Android users will no longer be able to view or play it.`
            : `Hide "${confirmModeration?.video.caption || confirmModeration?.video.id}" from the Android public feed? The video stays preserved in the database and storage and can be unhidden anytime.`
        }
        confirmLabel={confirmModeration?.targetStatus === 'blocked' ? 'Block Video' : 'Hide Video'}
        destructive={confirmModeration?.targetStatus === 'blocked'}
        loading={moderationBusy}
        onConfirm={() => void handleExecuteConfirmedModeration()}
        onCancel={() => setConfirmModeration(null)}
      />

      <ConfirmModal
        open={Boolean(videoToDelete)}
        title="Delete Video"
        description={
          videoToDelete?.isAdultFlagged || adultFlaggedOnly
            ? `Permanently delete "${videoToDelete?.caption || videoToDelete?.id}"? This will remove the database record and permanently delete its video and thumbnail files from Supabase Storage and Cloudflare R2.`
            : `Delete "${videoToDelete?.caption || videoToDelete?.id}"? Based on your Settings deletion policy (${getPreferences().deletionStrategy}), hard deletion removes the database record and deletes the video/thumbnail files from Supabase Storage and Cloudflare R2.`
        }
        confirmLabel="Delete Video"
        destructive
        loading={deleteBusy}
        onConfirm={() => void handleConfirmDeleteVideo()}
        onCancel={() => setVideoToDelete(null)}
      />

      <ConfirmModal
        open={confirmDeleteSelectedOpen}
        title={`Delete ${selectedIds.size} Selected Video(s)`}
        description={`Permanently delete the ${selectedIds.size} selected video(s)? Every selected database record will be deleted and its video and thumbnail files will be permanently removed from Supabase Storage and Cloudflare R2.`}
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
        open={confirmDeleteAllFlaggedOpen}
        title={`Delete All Flagged Videos (${allFlaggedToDelete.length})`}
        description={`Permanently delete ALL ${allFlaggedToDelete.length} adult-content flagged video(s)? This removes every flagged video record from the database and deletes all associated media files from Supabase Storage and Cloudflare R2. This action cannot be undone.`}
        confirmLabel={
          bulkDeleteProgress
            ? `Deleting ${bulkDeleteProgress.done}/${bulkDeleteProgress.total}…`
            : `Delete All ${allFlaggedToDelete.length} Flagged`
        }
        destructive
        loading={Boolean(bulkDeleteProgress)}
        onConfirm={() => void handleConfirmDeleteAllFlagged()}
        onCancel={() => {
          if (!bulkDeleteProgress) {
            setConfirmDeleteAllFlaggedOpen(false);
            setAllFlaggedToDelete([]);
          }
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
