import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Database,
  RefreshCw,
  Save,
  ShieldCheck,
} from 'lucide-react';
import { SqlSetupModal } from '../components/SqlSetupModal';
import { useToast } from '../components/ui/ToastProvider';
import { inspectSupabaseSchema } from '../lib/schemaInspector';
import {
  getActiveSupabaseConfig,
  getPreferences,
  savePreferences,
  saveSupabaseConfig,
  validateSupabaseInputs,
} from '../lib/supabaseClient';
import { updateStorageQuotaGb } from '../services/adminApi';
import {
  getR2Status,
  syncR2ConfigToSupabase,
  type R2StatusResponse,
} from '../services/r2Storage';
import type {
  AdminPanelPreferences,
  R2BackendMode,
  SchemaInspectionResult,
} from '../types/blade';

interface SettingsPageProps {
  schema: SchemaInspectionResult;
  onSchemaUpdated: (next: SchemaInspectionResult) => void;
}

const R2_CORS_SNIPPET = `[
  {
    "AllowedOrigins": [
      "https://ais-dev-7cx2pwspmcrtisqyiqa3iy-865696741061.asia-northeast1.run.app",
      "https://ais-pre-7cx2pwspmcrtisqyiqa3iy-865696741061.asia-northeast1.run.app",
      "http://localhost:3000"
    ],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["content-type", "x-amz-*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]`;

export function SettingsPage({ schema, onSchemaUpdated }: SettingsPageProps) {
  const { pushToast } = useToast();
  const activeConn = getActiveSupabaseConfig();

  const [url, setUrl] = useState(activeConn?.url ?? '');
  const [publishableKey, setPublishableKey] = useState(activeConn?.publishableKey ?? '');
  const [savingConn, setSavingConn] = useState(false);

  const [prefs, setPrefs] = useState<AdminPanelPreferences>(getPreferences());
  const [savingR2, setSavingR2] = useState(false);
  const [checkingR2, setCheckingR2] = useState(false);
  const [r2Status, setR2Status] = useState<R2StatusResponse | null>(null);
  const [r2StatusError, setR2StatusError] = useState<string | null>(null);
  const [showR2Guide, setShowR2Guide] = useState(false);
  const [showLegacyBuckets, setShowLegacyBuckets] = useState(false);

  const [inspecting, setInspecting] = useState(false);
  const [showSqlModal, setShowSqlModal] = useState(false);

  const handleSaveConnection = async (e: React.FormEvent) => {
    e.preventDefault();
    const errMsg = validateSupabaseInputs(url, publishableKey);
    if (errMsg) {
      pushToast({ title: 'Invalid Supabase credentials', description: errMsg, variant: 'error' });
      return;
    }

    setSavingConn(true);
    try {
      saveSupabaseConfig({ url, publishableKey });
      const nextSchema = await inspectSupabaseSchema();
      onSchemaUpdated(nextSchema);
      pushToast({
        title: 'Supabase connection updated',
        description: `Inspected ${Object.keys(nextSchema.rawTables).length} tables.`,
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Connection failed',
        description: err instanceof Error ? err.message : 'Unable to reach Supabase.',
        variant: 'error',
      });
    } finally {
      setSavingConn(false);
    }
  };

  const handleCheckR2Status = async () => {
    setCheckingR2(true);
    setR2StatusError(null);
    savePreferences(prefs);
    try {
      const status = await getR2Status();
      setR2Status(status);
      if (status.reachable) {
        pushToast({
          title: 'Cloudflare R2 connected',
          description: `Bucket "${status.bucketName}" is reachable.`,
          variant: 'success',
        });
      } else {
        pushToast({
          title: status.configured ? 'R2 connectivity issue' : 'R2 server environment incomplete',
          description:
            status.connectivityError ||
            (status.missingEnvVars.length > 0
              ? `Missing env vars: ${status.missingEnvVars.join(', ')}`
              : 'Unable to reach R2 bucket.'),
          variant: 'error',
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to check R2 backend status.';
      setR2StatusError(msg);
      pushToast({ title: 'R2 status check failed', description: msg, variant: 'error' });
    } finally {
      setCheckingR2(false);
    }
  };

  const handleSavePreferences = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingR2(true);
    savePreferences(prefs);
    try {
      await Promise.all([
        updateStorageQuotaGb(prefs.storageQuotaGb ?? null),
        syncR2ConfigToSupabase(prefs.r2),
      ]);
      pushToast({
        title: 'Cloudflare R2 settings & policies saved',
        description: 'Synced non-secret R2 bucket, CDN URL, and prefix settings to Supabase.',
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Saved locally, database sync failed',
        description: err instanceof Error ? err.message : 'Unable to sync settings to Supabase.',
        variant: 'error',
      });
    } finally {
      setSavingR2(false);
    }
  };

  const handleReinspect = async () => {
    setInspecting(true);
    try {
      const next = await inspectSupabaseSchema();
      onSchemaUpdated(next);
      pushToast({
        title: 'Schema re-inspected',
        description: `Detected ${Object.keys(next.rawTables).length} public tables.`,
        variant: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Schema inspection failed',
        description: err instanceof Error ? err.message : 'Inspection error.',
        variant: 'error',
      });
    } finally {
      setInspecting(false);
    }
  };

  const hasActivityRpcs =
    schema.rawRpcs.includes('user_heartbeat') &&
    schema.rawRpcs.includes('start_video_watch_session') &&
    schema.rawRpcs.includes('stop_video_watch_session') &&
    schema.rawRpcs.includes('get_blade_activity_stats') &&
    (schema.migrationVersion ?? 0) >= 9;
  const hasModerationEnforcement =
    schema.rawRpcs.includes('admin_set_video_moderation') &&
    schema.rawRpcs.includes('admin_set_user_status') &&
    schema.rawRpcs.includes('admin_set_user_verification') &&
    schema.rawRpcs.includes('admin_create_user') &&
    schema.rawRpcs.includes('admin_delete_user') &&
    schema.rawRpcs.includes('verify_current_blade_admin') &&
    schema.rawRpcs.includes('is_current_user_active_unblocked') &&
    schema.rawRpcs.includes('is_video_publicly_visible') &&
    (schema.migrationVersion ?? 0) >= 11;
  const hasR2SchemaV10 =
    (schema.migrationVersion ?? 0) >= 10 &&
    Boolean(schema.videos?.r2KeyCol) &&
    Boolean(schema.videos?.thumbnailKeyCol) &&
    Boolean(schema.videos?.storageProviderCol) &&
    Boolean(schema.users?.avatarKeyCol);
  const hasStorageMonitoringV12 =
    schema.rawRpcs.includes('get_blade_storage_monitoring') &&
    (schema.migrationVersion ?? 0) >= 12;
  const hasAdultModerationV15 =
    schema.rawRpcs.includes('admin_set_video_adult_flag') &&
    schema.rawRpcs.includes('admin_hard_delete_video') &&
    schema.rawRpcs.includes('admin_record_moderation_result') &&
    schema.rawRpcs.includes('admin_unblock_approve_video') &&
    Boolean(schema.rawTables.moderation_scan_history) &&
    Boolean(schema.videos?.isAdultFlaggedCol) &&
    (schema.migrationVersion ?? 0) >= 15;
  const hasAutoScannerV16 =
    schema.rawRpcs.includes('worker_claim_unscanned_videos') &&
    schema.rawRpcs.includes('worker_mark_video_scan_failed') &&
    schema.rawRpcs.includes('admin_get_auto_scanner_runs') &&
    Boolean(schema.rawTables.auto_scanner_runs) &&
    Boolean(schema.videos?.scanStatusCol) &&
    (schema.migrationVersion ?? 0) >= 16;

  return (
    <div className="space-y-6 max-w-5xl">
      <div>
        <h1 className="font-display text-2xl font-bold text-zinc-950">SETTINGS</h1>
        <p className="text-sm text-zinc-600 mt-0.5">
          Supabase connection, Cloudflare R2 media configuration, moderation policies, and live
          schema adapter.
        </p>
      </div>

      {/* Supabase Connection (ONLY 2 VALUES) */}
      <form
        onSubmit={handleSaveConnection}
        className="bg-white border border-zinc-200 rounded-lg p-6 space-y-4"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-bold text-zinc-950">Supabase Connection</h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Connects using only your Supabase Project URL and Publishable Key. No secret keys are
              accepted or stored.
            </p>
          </div>
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
            <ShieldCheck className="w-4 h-4" /> Publishable Key Only
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">
              Supabase Project URL
            </label>
            <input
              type="url"
              required
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">
              Supabase Publishable Key
            </label>
            <input
              type="text"
              required
              value={publishableKey}
              onChange={(e) => setPublishableKey(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
            />
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={savingConn}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5" />
            {savingConn ? 'Testing Connection…' : 'Save & Reconnect'}
          </button>
        </div>
      </form>

      {/* Cloudflare R2 Media Storage & Policy */}
      <form
        onSubmit={handleSavePreferences}
        className="bg-white border border-zinc-200 rounded-lg p-6 space-y-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-bold text-zinc-950 flex items-center gap-2">
              <Cloud className="w-4 h-4 text-red-600" />
              Cloudflare R2 Storage Configuration
            </h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              All videos, thumbnails, profile photos, and media uploads use Cloudflare R2. Signing
              credentials (<span className="font-mono">R2_ACCESS_KEY_ID</span> /{' '}
              <span className="font-mono">R2_SECRET_ACCESS_KEY</span>) are strictly stored on the
              server—never in browser code.
            </p>
          </div>
          <button
            type="button"
            disabled={checkingR2}
            onClick={() => void handleCheckR2Status()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold border border-zinc-300 bg-white hover:bg-zinc-50 rounded-md disabled:opacity-50 shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingR2 ? 'animate-spin' : ''}`} />
            {checkingR2 ? 'Checking R2…' : 'Check R2 Server Status'}
          </button>
        </div>

        {r2Status && (
          <div
            className={`p-3.5 rounded-md border text-xs space-y-1 ${
              r2Status.reachable
                ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                : 'bg-amber-50 border-amber-200 text-amber-950'
            }`}
          >
            <div className="font-semibold flex items-center gap-1.5">
              {r2Status.reachable ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              ) : (
                <AlertCircle className="w-4 h-4 text-amber-600" />
              )}
              {r2Status.reachable
                ? `Connected to Cloudflare R2 bucket "${r2Status.bucketName}" (${r2Status.endpointHost})`
                : r2Status.connectivityError || 'Cloudflare R2 server configuration incomplete'}
            </div>
            {r2Status.missingEnvVars.length > 0 && (
              <div className="font-mono text-[11px]">
                Missing server environment variables: {r2Status.missingEnvVars.join(', ')}
              </div>
            )}
            {r2Status.publicUrl && (
              <div className="font-mono text-[11px]">Public CDN URL: {r2Status.publicUrl}</div>
            )}
          </div>
        )}

        {r2StatusError && (
          <div className="p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-800">
            {r2StatusError}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">
              R2 Signing Backend Mode
            </label>
            <select
              value={prefs.r2.backendMode}
              onChange={(e) =>
                setPrefs((p) => ({
                  ...p,
                  r2: { ...p.r2, backendMode: e.target.value as R2BackendMode },
                }))
              }
              className="w-full px-3 py-2 text-xs border border-zinc-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-red-600"
            >
              <option value="server">Built-in Express Server (/api/r2)</option>
              <option value="edge-function">Supabase Edge Function (r2-media)</option>
              <option value="custom-endpoint">Custom Worker / Presign Endpoint URL</option>
            </select>
          </div>

          {prefs.r2.backendMode === 'edge-function' && (
            <div>
              <label className="block text-xs font-semibold text-zinc-900 mb-1">
                Edge Function Name
              </label>
              <input
                type="text"
                value={prefs.r2.edgeFunctionName}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    r2: { ...p.r2, edgeFunctionName: e.target.value },
                  }))
                }
                placeholder="r2-media"
                className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md"
              />
            </div>
          )}

          {prefs.r2.backendMode === 'custom-endpoint' && (
            <div className="md:col-span-2">
              <label className="block text-xs font-semibold text-zinc-900 mb-1">
                Custom Presign Endpoint Base URL
              </label>
              <input
                type="url"
                value={prefs.r2.customEndpointUrl}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    r2: { ...p.r2, customEndpointUrl: e.target.value },
                  }))
                }
                placeholder="https://media-api.yourdomain.com/r2"
                className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">
              R2 Bucket Name Override <span className="text-zinc-400 font-normal">(optional)</span>
            </label>
            <input
              type="text"
              value={prefs.r2.bucketName}
              onChange={(e) =>
                setPrefs((p) => ({
                  ...p,
                  r2: { ...p.r2, bucketName: e.target.value },
                }))
              }
              placeholder="Uses server R2_BUCKET_NAME if blank"
              className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md"
            />
          </div>

          <div className={prefs.r2.backendMode === 'server' ? '' : 'md:col-span-2'}>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">
              Public CDN URL Override <span className="text-zinc-400 font-normal">(optional)</span>
            </label>
            <input
              type="url"
              value={prefs.r2.publicUrl}
              onChange={(e) =>
                setPrefs((p) => ({
                  ...p,
                  r2: { ...p.r2, publicUrl: e.target.value },
                }))
              }
              placeholder="https://cdn.example.com"
              className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md"
            />
          </div>
        </div>

        {/* Folder Prefixes */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">Videos Prefix</label>
            <input
              type="text"
              value={prefs.r2.videosPrefix}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, r2: { ...p.r2, videosPrefix: e.target.value } }))
              }
              className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">
              Thumbnails Prefix
            </label>
            <input
              type="text"
              value={prefs.r2.thumbnailsPrefix}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, r2: { ...p.r2, thumbnailsPrefix: e.target.value } }))
              }
              className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">Avatars Prefix</label>
            <input
              type="text"
              value={prefs.r2.avatarsPrefix}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, r2: { ...p.r2, avatarsPrefix: e.target.value } }))
              }
              className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">Media Prefix</label>
            <input
              type="text"
              value={prefs.r2.mediaPrefix}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, r2: { ...p.r2, mediaPrefix: e.target.value } }))
              }
              className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">
              R2 Quota (GB)
            </label>
            <input
              type="number"
              min="0.1"
              step="any"
              placeholder="10 GB"
              value={prefs.storageQuotaGb ?? ''}
              onChange={(e) => {
                const raw = e.target.value.trim();
                const num = Number(raw);
                setPrefs((p) => ({
                  ...p,
                  storageQuotaGb: raw && Number.isFinite(num) && num > 0 ? num : null,
                }));
              }}
              className="w-full px-3 py-2 text-xs font-mono border border-zinc-300 rounded-md"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-zinc-900 mb-1">
              Video Delete Mode
            </label>
            <select
              value={prefs.deletionStrategy}
              onChange={(e) =>
                setPrefs((p) => ({
                  ...p,
                  deletionStrategy: e.target.value === 'soft' ? 'soft' : 'hard',
                }))
              }
              className="w-full px-2.5 py-2 text-xs border border-zinc-300 rounded-md bg-white"
            >
              <option value="hard">Hard (DB + R2)</option>
              <option value="soft">Soft (Keep R2)</option>
            </select>
          </div>
        </div>

        {/* Collapsible CORS & Env Guide + Legacy Migration Bucket Names */}
        <div className="space-y-2 pt-2 border-t border-zinc-100">
          <button
            type="button"
            onClick={() => setShowR2Guide((v) => !v)}
            className="flex items-center gap-1.5 text-xs font-semibold text-zinc-700 hover:text-zinc-950"
          >
            {showR2Guide ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            Server Environment Variables &amp; Cloudflare R2 CORS Setup Guide
          </button>
          {showR2Guide && (
            <div className="p-4 rounded-md bg-zinc-50 border border-zinc-200 space-y-3 text-xs text-zinc-700">
              <div>
                <div className="font-semibold text-zinc-900">Required Server Environment Variables</div>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Set these on your Node server (<span className="font-mono">.env</span>) or Supabase
                  Edge Function secrets (<span className="font-mono">supabase secrets set</span>):
                </p>
                <pre className="mt-1.5 p-2.5 rounded bg-zinc-950 text-zinc-100 font-mono text-[11px] overflow-x-auto">
{`R2_ACCOUNT_ID=your_cloudflare_account_id
R2_BUCKET_NAME=blade-media
R2_PUBLIC_URL=https://cdn.yourdomain.com
R2_ACCESS_KEY_ID=your_r2_access_key_id
R2_SECRET_ACCESS_KEY=your_r2_secret_access_key`}
                </pre>
              </div>
              <div>
                <div className="font-semibold text-zinc-900">Cloudflare R2 Bucket CORS Policy</div>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Direct browser uploads and &gt;25 MB multipart uploads require <span className="font-mono">PUT</span>{' '}
                  and <span className="font-mono">ExposeHeaders: [&quot;ETag&quot;]</span> in your R2 bucket CORS policy:
                </p>
                <pre className="mt-1.5 p-2.5 rounded bg-zinc-950 text-zinc-100 font-mono text-[11px] overflow-x-auto">
                  {R2_CORS_SNIPPET}
                </pre>
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowLegacyBuckets((v) => !v)}
            className="flex items-center gap-1.5 text-xs font-semibold text-zinc-500 hover:text-zinc-950"
          >
            {showLegacyBuckets ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
            Legacy Supabase Bucket Names (used only for migrating historical files)
          </button>
          {showLegacyBuckets && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 rounded-md bg-zinc-50 border border-zinc-200">
              <div>
                <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                  Legacy Videos Bucket
                </label>
                <input
                  type="text"
                  value={prefs.videoBucket}
                  onChange={(e) => setPrefs((p) => ({ ...p, videoBucket: e.target.value }))}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-zinc-300 rounded-md bg-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                  Legacy Thumbnails Bucket
                </label>
                <input
                  type="text"
                  value={prefs.thumbnailBucket}
                  onChange={(e) => setPrefs((p) => ({ ...p, thumbnailBucket: e.target.value }))}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-zinc-300 rounded-md bg-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-zinc-700 mb-1">
                  Legacy Avatars Bucket
                </label>
                <input
                  type="text"
                  value={prefs.avatarBucket}
                  onChange={(e) => setPrefs((p) => ({ ...p, avatarBucket: e.target.value }))}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-zinc-300 rounded-md bg-white"
                />
              </div>
            </div>
          )}
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={savingR2}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5" />
            {savingR2 ? 'Saving Settings…' : 'Save R2 & Moderation Settings'}
          </button>
        </div>
      </form>

      {/* Live Detected Schema Map */}
      <div className="bg-white border border-zinc-200 rounded-lg p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-bold text-zinc-950">
              Live Application Database Schema Mapping
            </h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Inspected {Object.keys(schema.rawTables).length} tables and {schema.rawRpcs.length}{' '}
              RPCs from your Supabase project.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleReinspect()}
              disabled={inspecting}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border border-zinc-300 rounded-md hover:bg-zinc-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${inspecting ? 'animate-spin' : ''}`} />
              Re-inspect Schema
            </button>
            <button
              type="button"
              onClick={() => setShowSqlModal(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md"
            >
              <Database className="w-3.5 h-3.5" />
              View Tailored SQL Migration
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
          {[
            {
              label: 'Users / Profiles',
              value: schema.users
                ? `${schema.users.table} (id: ${schema.users.idCol})`
                : 'Not detected',
              ok: Boolean(schema.users),
            },
            {
              label: 'Videos',
              value: schema.videos
                ? `${schema.videos.table} (owner FK: ${schema.videos.ownerIdCol})`
                : 'Not detected',
              ok: Boolean(schema.videos),
            },
            {
              label: 'Categories',
              value: schema.categories ? schema.categories.table : 'Not detected',
              ok: Boolean(schema.categories),
            },
            {
              label: 'Comments',
              value: schema.comments ? schema.comments.table : 'Not detected',
              ok: Boolean(schema.comments),
            },
            {
              label: 'Reports',
              value: schema.reports ? schema.reports.table : 'Not detected',
              ok: Boolean(schema.reports),
            },
            {
              label: 'Verifications',
              value: schema.verifications
                ? schema.verifications.table
                : 'Using user verification fields',
              ok: Boolean(schema.verifications || schema.users?.verifiedCol),
            },
            {
              label: 'Admin Authorization',
              value: schema.hasAdminTable ? 'blade_admins active' : 'Migration needed',
              ok: schema.hasAdminTable,
            },
            {
              label: 'Live App-Entry & Presence RPCs (v9)',
              value: hasActivityRpcs
                ? 'auth.sessions + user_heartbeat + live_sessions'
                : 'Run SQL migration v11 to enable',
              ok: hasActivityRpcs,
            },
            {
              label: 'Verification Permissions, User Lifecycle & RLS (v11)',
              value: hasModerationEnforcement
                ? 'admin_set_user_verification + admin_delete_user + RLS'
                : 'Run SQL migration v11 to grant & enforce',
              ok: hasModerationEnforcement,
            },
            {
              label: 'Cloudflare R2 Metadata Columns & Sync (v10)',
              value: hasR2SchemaV10
                ? 'r2_key + thumbnail_key + avatar_r2_key + storage_provider'
                : 'Run SQL migration v12 to enable',
              ok: hasR2SchemaV10,
            },
            {
              label: 'Storage Monitoring & Usage Analytics RPC (v13)',
              value: hasStorageMonitoringV12
                ? 'get_blade_storage_monitoring() v13 active'
                : 'Run SQL migration v14 to enable',
              ok: hasStorageMonitoringV12,
            },
            {
              label: 'Auto Adult Moderation, Auto-Block & Audit History (v15)',
              value: hasAdultModerationV15
                ? 'moderation_scan_history + auto-block RLS active'
                : 'Run SQL migration v16 to enable',
              ok: hasAdultModerationV15,
            },
            {
              label: 'Automatic Video Scanner Batch Locking & Runs (v16)',
              value: hasAutoScannerV16
                ? 'scan_status + worker_claim_unscanned_videos() active'
                : 'Run SQL migration v16 to enable',
              ok: hasAutoScannerV16,
            },
          ].map((row) => (
            <div key={row.label} className="p-3 rounded-md border border-zinc-200 bg-zinc-50">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-zinc-900">{row.label}</span>
                {row.ok && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />}
              </div>
              <div className="font-mono text-[11px] text-zinc-600 mt-1 truncate">{row.value}</div>
            </div>
          ))}
        </div>
      </div>

      <SqlSetupModal
        open={showSqlModal}
        schema={schema}
        onClose={() => setShowSqlModal(false)}
        onRecheck={() => {
          setShowSqlModal(false);
          void handleReinspect();
        }}
      />
    </div>
  );
}
