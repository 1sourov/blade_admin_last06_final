export type NavSection =
  | 'dashboard'
  | 'users'
  | 'user-details'
  | 'videos'
  | 'moderation'
  | 'auto-scanner'
  | 'upload-video'
  | 'verification'
  | 'reports'
  | 'comments'
  | 'categories'
  | 'storage'
  | 'analytics'
  | 'admins'
  | 'settings';

export type DeletionStrategy = 'soft' | 'hard';

export interface SupabaseConnectionConfig {
  url: string;
  publishableKey: string;
}

export type R2BackendMode = 'server' | 'edge-function' | 'custom-endpoint';

export interface R2StoragePreferences {
  backendMode: R2BackendMode;
  bucketName: string;
  publicUrl: string;
  customEndpointUrl: string;
  edgeFunctionName: string;
  videosPrefix: string;
  thumbnailsPrefix: string;
  avatarsPrefix: string;
  mediaPrefix: string;
}

export interface AdminPanelPreferences {
  videoBucket: string;
  thumbnailBucket: string;
  avatarBucket: string;
  deletionStrategy: DeletionStrategy;
  storageQuotaGb: number | null;
  r2: R2StoragePreferences;
}

export interface TableColumnInfo {
  name: string;
  type: string;
  format?: string;
  required?: boolean;
}

export interface InspectedTable {
  name: string;
  columns: Record<string, TableColumnInfo>;
}

export interface UserTableMapping {
  table: string;
  idCol: string;
  nameCol: string | null;
  usernameCol: string | null;
  emailCol: string | null;
  phoneCol: string | null;
  avatarCol: string | null;
  avatarKeyCol: string | null;
  bioCol: string | null;
  verifiedCol: string | null;
  verificationStatusCol: string | null;
  statusCol: string | null;
  blockedCol: string | null;
  suspendedCol: string | null;
  followersCountCol: string | null;
  followingCountCol: string | null;
  videosCountCol: string | null;
  viewsCountCol: string | null;
  createdAtCol: string | null;
  lastActiveCol: string | null;
  onlineCol: string | null;
}

export interface VideoTableMapping {
  table: string;
  idCol: string;
  ownerIdCol: string;
  videoUrlCol: string | null;
  storagePathCol: string | null;
  r2KeyCol: string | null;
  thumbnailUrlCol: string | null;
  thumbnailPathCol: string | null;
  thumbnailKeyCol: string | null;
  storageProviderCol: string | null;
  captionCol: string | null;
  descriptionCol: string | null;
  hashtagsCol: string | null;
  categoryIdCol: string | null;
  categoryNameCol: string | null;
  statusCol: string | null;
  isHiddenCol: string | null;
  isBlockedCol: string | null;
  visibilityCol: string | null;
  viewsCol: string | null;
  likesCol: string | null;
  commentsCol: string | null;
  durationCol: string | null;
  isAdultFlaggedCol: string | null;
  adultFlagReasonCol: string | null;
  adultFlagCategoryCol: string | null;
  adultConfidenceCol: string | null;
  adultScannedAtCol: string | null;
  moderationClassificationCol: string | null;
  autoBlockedCol: string | null;
  blockedReasonCol: string | null;
  blockedAtCol: string | null;
  adultScanFramesCol: string | null;
  scanStatusCol: string | null;
  scanLockedAtCol: string | null;
  scanAttemptsCol: string | null;
  scanErrorCol: string | null;
  scannedByModeCol: string | null;
  createdAtCol: string | null;
}

export interface CategoryTableMapping {
  table: string;
  idCol: string;
  nameCol: string;
  slugCol: string | null;
  descriptionCol: string | null;
  enabledCol: string | null;
  sortOrderCol: string | null;
  createdAtCol: string | null;
}

export interface CommentTableMapping {
  table: string;
  idCol: string;
  videoIdCol: string;
  userIdCol: string;
  contentCol: string;
  createdAtCol: string | null;
}

export interface ReportTableMapping {
  table: string;
  idCol: string;
  reporterIdCol: string | null;
  reportedUserIdCol: string | null;
  reportedVideoIdCol: string | null;
  reasonCol: string | null;
  detailsCol: string | null;
  statusCol: string | null;
  createdAtCol: string | null;
  resolvedAtCol: string | null;
}

export interface VerificationTableMapping {
  table: string;
  idCol: string;
  userIdCol: string;
  statusCol: string;
  noteCol: string | null;
  documentUrlCol: string | null;
  createdAtCol: string | null;
  reviewedAtCol: string | null;
}

export interface SchemaInspectionResult {
  inspectedAt: string;
  rawTables: Record<string, InspectedTable>;
  rawRpcs: string[];
  hasAdminTable: boolean;
  hasSetupStatusRpc: boolean;
  hasBootstrapRpc: boolean;
  hasStorageStatsRpc: boolean;
  users: UserTableMapping | null;
  videos: VideoTableMapping | null;
  categories: CategoryTableMapping | null;
  comments: CommentTableMapping | null;
  reports: ReportTableMapping | null;
  verifications: VerificationTableMapping | null;
  likesTable: string | null;
  followersTable: string | null;
  notificationsTable: string | null;
  presenceTable: string | null;
  migrationVersion?: number;
  missingCapabilities: string[];
}

export type AccountStatus = 'active' | 'blocked' | 'suspended' | 'deleted';
export type VerificationState = 'unverified' | 'pending' | 'verified' | 'rejected' | 'revoked';
export type VideoStatus = 'draft' | 'published' | 'hidden' | 'blocked' | 'deleted';
export type VideoVisibility = 'public' | 'followers' | 'private';

export interface AppUser {
  id: string;
  name: string;
  username: string;
  email: string;
  phone: string;
  avatarUrl: string;
  bio: string;
  isVerified: boolean;
  verificationStatus: VerificationState;
  accountStatus: AccountStatus;
  followersCount: number;
  followingCount: number;
  videoCount: number;
  totalViews: number;
  totalLikes: number;
  totalComments: number;
  joinedAt: string | null;
  lastActiveAt: string | null;
  isOnline: boolean;
  raw: Record<string, unknown>;
}

export type ModerationClassification =
  | 'unscanned'
  | 'safe'
  | 'adult_content'
  | 'suspicious'
  | 'pending_review';

export type ModerationActionTaken =
  | 'safe'
  | 'auto_blocked'
  | 'flagged_only'
  | 'quarantined'
  | 'pending_review'
  | 'manual_unblocked'
  | 'manual_blocked'
  | 'approved_safe'
  | 'scan_error';

export interface ModerationFrameSummary {
  frameIndex: number;
  timestampSeconds: number;
  topLabel: string;
  explicitScore: number;
  suggestiveScore: number;
  labels: string[];
}

export interface ModerationPolicySettings {
  autoScanOnUpload: boolean;
  autoBlockEnabled: boolean;
  adultConfidenceThreshold: number;
  suspiciousConfidenceThreshold: number;
  quarantineUncertain: boolean;
  framesPerVideo: number;
  useGeminiFallback: boolean;
}

export interface ModerationScanHistoryRecord {
  id: string;
  videoId: string;
  caption: string;
  classification: ModerationClassification;
  confidence: number | null;
  category: string;
  actionTaken: ModerationActionTaken | string;
  engine: string;
  framesAnalyzed: number | null;
  reason: string;
  actorId: string | null;
  createdAt: string;
}

export interface ModerationQueueJob {
  jobId: string;
  videoId: string;
  caption: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  attempts: number;
  enqueuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export interface ModerationQueueSnapshot {
  queued: number;
  processing: number;
  completed: number;
  failed: number;
  activeVideoIds: string[];
  jobs: ModerationQueueJob[];
}

export type VideoScanStatus =
  | 'NOT_SCANNED'
  | 'SCANNING'
  | 'SAFE'
  | 'ADULT_DETECTED'
  | 'BLOCKED'
  | 'SCAN_FAILED';

export type AutoScannerIntervalMinutes = 2 | 5 | 10;
export type AutoScannerBatchSize = 20 | 25;

export interface AutoScannerConfig {
  enabled: boolean;
  intervalMinutes: AutoScannerIntervalMinutes;
  batchSize: AutoScannerBatchSize;
  lastScanAt: string | null;
  nextScanAt: string | null;
  lastCycleScannedCount: number;
  lastCycleFoundCount: number;
  lastCycleAdultCount: number;
  lastCycleBlockedCount: number;
  lastCycleSafeCount: number;
  lastCycleFailedCount: number;
  totalAutoScanned: number;
  lastError: string | null;
}

export interface AutoScannerRunLog {
  id: string;
  triggerMode: 'scheduled' | 'manual_trigger' | 'startup' | string;
  status: 'running' | 'completed' | 'failed' | 'partial' | string;
  intervalMinutes: number;
  batchSize: number;
  foundUnscanned: number;
  scannedCount: number;
  safeCount: number;
  adultDetectedCount: number;
  blockedCount: number;
  failedCount: number;
  workerId: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface AutoScannerProgressState {
  running: boolean;
  currentRunId: string | null;
  triggerMode: string | null;
  startedAt: string | null;
  totalInBatch: number;
  processedInBatch: number;
  safeInBatch: number;
  adultInBatch: number;
  blockedInBatch: number;
  failedInBatch: number;
  currentVideoId: string | null;
  currentVideoCaption: string | null;
  activeVideoIds: string[];
}

export interface AutoScannerStatusResponse {
  config: AutoScannerConfig;
  progress: AutoScannerProgressState;
  hasBackgroundCredentials: boolean;
  credentialSource: 'service-role' | 'delegated-admin-session' | 'none';
  workerId: string;
  recentRuns: AutoScannerRunLog[];
}

export interface ModerationEngineStatus {
  configured: boolean;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  localOnnxAvailable: boolean;
  pythonNudenetAvailable: boolean;
  activeLocalEngine: 'nudenet-local-onnx' | 'nudenet-python' | 'unavailable';
  geminiFallbackConfigured: boolean;
  model: string;
  autoDeleteEnabled: boolean;
  queue: ModerationQueueSnapshot;
}

export interface VideoRecord {
  id: string;
  ownerId: string;
  ownerName: string;
  ownerUsername: string;
  ownerAvatarUrl: string;
  ownerVerified: boolean;
  videoUrl: string;
  storagePath: string;
  r2Key?: string;
  thumbnailUrl: string;
  thumbnailPath: string;
  thumbnailKey?: string;
  storageProvider?: string;
  caption: string;
  description: string;
  hashtags: string[];
  categoryId: string | null;
  categoryName: string;
  status: VideoStatus;
  visibility: VideoVisibility;
  viewsCount: number;
  likesCount: number;
  commentsCount: number;
  durationSeconds: number | null;
  isAdultFlagged: boolean;
  adultFlagReason: string;
  adultFlagCategory: string;
  adultConfidence: number | null;
  adultScannedAt: string | null;
  moderationClassification?: ModerationClassification;
  autoBlocked?: boolean;
  blockedReason?: string;
  blockedAt?: string | null;
  moderationEngine?: string;
  detectedLabels?: string[];
  moderationFramesAnalyzed?: number | null;
  adultScanFrames?: ModerationFrameSummary[];
  scanStatus?: VideoScanStatus;
  scanLockedAt?: string | null;
  scanAttempts?: number;
  scanError?: string;
  scannedByMode?: 'manual' | 'automatic' | string | null;
  createdAt: string | null;
  raw: Record<string, unknown>;
}

export interface CategoryRecord {
  id: string;
  name: string;
  slug: string;
  description: string;
  isEnabled: boolean;
  sortOrder: number;
  videoCount: number | null;
  createdAt: string | null;
}

export interface CommentRecord {
  id: string;
  videoId: string;
  videoCaption: string;
  videoThumbnailUrl: string;
  userId: string;
  userName: string;
  userUsername: string;
  userAvatarUrl: string;
  content: string;
  createdAt: string | null;
}

export interface ReportRecord {
  id: string;
  reporterId: string | null;
  reporterUsername: string;
  reportedUserId: string | null;
  reportedUsername: string;
  reportedVideoId: string | null;
  reportedVideoCaption: string;
  reason: string;
  details: string;
  status: 'pending' | 'reviewing' | 'resolved' | 'rejected';
  createdAt: string | null;
  resolvedAt: string | null;
}

export interface VerificationRequestRecord {
  id: string;
  userId: string;
  userName: string;
  userUsername: string;
  userEmail: string;
  userAvatarUrl: string;
  followersCount: number;
  videoCount: number;
  status: VerificationState;
  note: string;
  documentUrl: string;
  createdAt: string | null;
  reviewedAt: string | null;
}

export interface AdminRecord {
  id: string;
  userId: string;
  email: string;
  username: string;
  role: 'super_admin' | 'admin' | 'moderator';
  isActive: boolean;
  createdAt: string | null;
  lastSignInAt: string | null;
}

export interface StorageBucketSummary {
  name: string;
  isPublic: boolean;
  fileCount: number | null;
  bytesUsed: number | null;
}

export interface StorageObjectItem {
  id: string;
  bucket: string;
  name: string;
  path: string;
  sizeBytes: number | null;
  mimeType: string;
  createdAt: string | null;
  updatedAt: string | null;
  publicUrl: string | null;
  provider?: 'r2' | 'supabase';
}

export interface StorageStats {
  available: boolean;
  provider?: 'cloudflare-r2' | 'supabase';
  bucketName?: string;
  publicUrl?: string;
  truncated?: boolean;
  totalBytesUsed: number | null;
  totalBytesQuota: number | null;
  quotaIsDefault?: boolean;
  videoBytesUsed: number | null;
  imageBytesUsed: number | null;
  otherBytesUsed: number | null;
  fileCount: number | null;
  buckets: StorageBucketSummary[];
  unavailableReason?: string;
}

export type StorageAlertLevel = 'normal' | 'warning' | 'high' | 'critical' | 'unknown';

export interface StorageAlertNotice {
  id: string;
  source: 'supabase-db' | 'cloudflare-r2' | 'supabase-storage';
  level: 'warning' | 'high' | 'critical';
  title: string;
  message: string;
  usagePercent: number;
}

export interface SupabaseTableSizeMetric {
  tableName: string;
  rowEstimate: number | null;
  totalBytes: number;
  tableBytes: number;
  indexBytes: number;
}

export interface SupabaseDatabaseHistoryPoint {
  date: string;
  usedBytes: number;
}

export interface SupabaseDatabaseMonitoring {
  available: boolean;
  databaseName: string | null;
  usedBytes: number | null;
  allocatedDiskBytes: number | null;
  remainingDiskBytes: number | null;
  usagePercent: number | null;
  growthBytes: number | null;
  growthPercent: number | null;
  growthPeriodLabel: string | null;
  history: SupabaseDatabaseHistoryPoint[];
  diskSource: 'management-api' | 'server-config' | 'unavailable';
  diskType: string | null;
  diskFsTotalBytes: number | null;
  diskFsUsedBytes: number | null;
  diskFsFreeBytes: number | null;
  diskFsUsedPercent: number | null;
  diskMeasuredAt: string | null;
  dbMeasuredAt: string | null;
  alertLevel: StorageAlertLevel;
  statusLabel: string;
  topTables: SupabaseTableSizeMetric[];
  unavailableReason?: string;
  capacityUnavailableReason?: string;
}

export interface SupabaseNetworkMonitoring {
  available: boolean;
  billingPeriodStart: string | null;
  billingPeriodEnd: string | null;
  totalEgressBytes: number | null;
  cachedEgressBytes: number | null;
  uncachedEgressBytes: number | null;
  egressQuotaBytes: number | null;
  remainingEgressBytes: number | null;
  egressUsagePercent: number | null;
  egressQuotaSource: 'management-api' | 'server-config' | 'unavailable';
  apiRequestsCount: number | null;
  apiRequestsWindowLabel: string | null;
  apiRequestsSeries: Array<{ date: string; requests: number }>;
  alertLevel: StorageAlertLevel;
  unavailableReason?: string;
}

export interface SupabaseOtherUsageMonitoring {
  monthlyActiveUsers: number | null;
  mauSource: 'auth-db' | 'unavailable';
  apiRequestsCount: number | null;
  planName: string | null;
  region: string | null;
  status: string | null;
  projectRef: string | null;
  limitsNote?: string;
}

export interface R2BucketMonitoringMetric {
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

export interface R2MonthlyStoragePoint {
  date: string;
  payloadBytes: number;
  metadataBytes: number;
  totalBytes: number;
  objectCount: number;
}

export interface R2MonthlyUploadDayPoint {
  date: string;
  totalCount: number;
  totalBytes: number;
  videoCount: number;
  thumbnailCount: number;
  imageCount: number;
  otherCount: number;
}

export interface R2MonthlyUploadsSummary {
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
  dailySeries: R2MonthlyUploadDayPoint[];
  unavailableReason?: string;
}

export interface R2OperationDayPoint {
  date: string;
  classACount: number;
  classBCount: number;
  deleteCount: number;
}

export interface R2OperationsMonitoring {
  available: boolean;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  classACount: number | null;
  classAFreeAllowance: number;
  classARemaining: number | null;
  classAUsagePercent: number | null;
  classAAlertLevel: StorageAlertLevel;
  classBCount: number | null;
  classBFreeAllowance: number;
  classBRemaining: number | null;
  classBUsagePercent: number | null;
  classBAlertLevel: StorageAlertLevel;
  readRequests: number | null;
  writeRequests: number | null;
  deleteRequests: number | null;
  otherRequests: number | null;
  dailySeries: R2OperationDayPoint[];
  unavailableReason?: string;
}

export interface R2EgressMonitoring {
  available: boolean;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  uploadIngressBytes: number | null;
  downloadEgressBytes: number | null;
  freeAllowanceLabel: string;
  egressCostUsd: number;
  billingModelNote: string;
  unavailableReason?: string;
}

export interface CloudflareR2Monitoring {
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
  freeTierAllowanceRemainingBytes: number | null;
  freeTierUsagePercent: number | null;
  estimatedGbMonthUsed: number | null;
  freeAllowanceGbMonth: number;
  estimatedRemainingGbMonth: number | null;
  gbMonthUsagePercent: number | null;
  gbMonthIsEstimated: boolean;
  allowanceSource: 'cloudflare-free-tier' | 'server-env' | 'admin-threshold' | 'none';
  alertLevel: StorageAlertLevel;
  graphqlStatus: 'ok' | 'unconfigured' | 'error';
  graphqlError?: string;
  buckets: R2BucketMonitoringMetric[];
  monthlyStorageSeries: R2MonthlyStoragePoint[];
  monthlyUploads: R2MonthlyUploadsSummary;
  operations: R2OperationsMonitoring;
  egress: R2EgressMonitoring;
  unavailableReason?: string;
}

export interface SupabaseStorageMonitoring {
  available: boolean;
  usedBytes: number | null;
  fileCount: number | null;
  imageCount: number | null;
  videoCount: number | null;
  otherFileCount: number | null;
  quotaBytes: number | null;
  remainingBytes: number | null;
  usagePercent: number | null;
  quotaSource: 'server-config' | 'unavailable';
  alertLevel: StorageAlertLevel;
  buckets: StorageBucketSummary[];
  measuredAt: string | null;
  unavailableReason?: string;
  quotaUnavailableReason?: string;
}

export interface StorageMonitoringOverview {
  lastUpdatedAt: string;
  supabaseDatabase: SupabaseDatabaseMonitoring;
  supabaseStorage: SupabaseStorageMonitoring;
  supabaseNetwork: SupabaseNetworkMonitoring;
  supabaseOther: SupabaseOtherUsageMonitoring;
  cloudflareR2: CloudflareR2Monitoring;
  alerts: StorageAlertNotice[];
}

export interface ActiveUserSession {
  userId: string;
  userName: string;
  username: string;
  avatarUrl: string;
  currentVideoId: string | null;
  currentVideoTitle: string | null;
  sessionStartedAt: string | null;
  lastActiveAt: string | null;
  status: 'watching' | 'online' | 'idle' | 'offline';
  device: string;
  platform: string;
}

export interface DashboardMetrics {
  totalUsers: number | null;
  liveActiveUsers: number | null;
  liveUserIds?: string[];
  liveSessions?: ActiveUserSession[];
  activeUsersToday: number | null;
  activeUsers7d: number | null;
  offlineUsers: number | null;
  newUsersToday: number | null;
  verifiedUsers: number | null;
  blockedUsers: number | null;
  totalVideos: number | null;
  videosUploadedToday: number | null;
  totalViews: number | null;
  totalLikes: number | null;
  totalComments: number | null;
  totalFollowers: number | null;
  pendingVerifications: number | null;
  storage: StorageStats;
}

export interface TimeSeriesPoint {
  date: string;
  label: string;
  users: number;
  videos: number;
  views: number;
  engagement: number;
  activeUsers: number;
}
