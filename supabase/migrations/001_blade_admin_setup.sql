-- ============================================================================
-- BLADE ADMIN PANEL — Canonical Non-Destructive Supabase Migration
-- Safe to run on an existing Android short-video Supabase database.
-- Inspects/reuses existing tables and uses ADD COLUMN IF NOT EXISTS.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.blade_admins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL,
  username text NOT NULL,
  role text NOT NULL DEFAULT 'admin' CHECK (role IN ('super_admin', 'admin', 'moderator')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.blade_admins ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.is_blade_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.blade_admins
    WHERE user_id = auth.uid()
      AND is_active = true
  );
$$;

CREATE OR REPLACE FUNCTION public.check_admin_setup_status()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'has_admin', EXISTS (SELECT 1 FROM public.blade_admins WHERE is_active = true)
  );
$$;

CREATE OR REPLACE FUNCTION public.bootstrap_first_admin(p_username text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_email text;
  v_clean_username text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication session required to create first admin.';
  END IF;

  PERFORM pg_advisory_xact_lock(928374651);

  IF EXISTS (SELECT 1 FROM public.blade_admins WHERE is_active = true) THEN
    RAISE EXCEPTION 'Admin account already exists. Normal users cannot self-promote.';
  END IF;

  SELECT email INTO v_email FROM auth.users WHERE id = v_uid;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'Authenticated user record not found.';
  END IF;

  v_clean_username := COALESCE(NULLIF(trim(p_username), ''), split_part(v_email, '@', 1));

  INSERT INTO public.blade_admins (user_id, email, username, role, is_active)
  VALUES (v_uid, lower(trim(v_email)), v_clean_username, 'super_admin', true)
  ON CONFLICT (user_id) DO UPDATE
    SET email = EXCLUDED.email,
        username = EXCLUDED.username,
        role = 'super_admin',
        is_active = true,
        updated_at = now();

  RETURN jsonb_build_object(
    'ok', true,
    'user_id', v_uid,
    'email', lower(trim(v_email)),
    'username', v_clean_username,
    'role', 'super_admin'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_current_blade_admin()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_email text;
  v_meta_username text;
  v_admin public.blade_admins%ROWTYPE;
  v_has_active boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('authorized', false, 'reason', 'not_authenticated');
  END IF;

  SELECT
    email,
    COALESCE(NULLIF(trim(raw_user_meta_data->>'username'), ''), split_part(email, '@', 1))
  INTO v_email, v_meta_username
  FROM auth.users
  WHERE id = v_uid;

  IF v_email IS NULL THEN
    RETURN jsonb_build_object('authorized', false, 'reason', 'not_authenticated');
  END IF;

  SELECT EXISTS (SELECT 1 FROM public.blade_admins WHERE is_active = true) INTO v_has_active;

  SELECT * INTO v_admin FROM public.blade_admins WHERE user_id = v_uid LIMIT 1;

  IF FOUND THEN
    IF v_admin.is_active THEN
      IF lower(COALESCE(v_admin.email, '')) <> lower(v_email) THEN
        UPDATE public.blade_admins
          SET email = lower(v_email), updated_at = now()
          WHERE id = v_admin.id
          RETURNING * INTO v_admin;
      END IF;
      RETURN jsonb_build_object('authorized', true, 'admin', to_jsonb(v_admin));
    END IF;

    IF NOT v_has_active THEN
      UPDATE public.blade_admins
        SET is_active = true,
            role = 'super_admin',
            email = lower(v_email),
            updated_at = now()
        WHERE id = v_admin.id
        RETURNING * INTO v_admin;
      RETURN jsonb_build_object('authorized', true, 'admin', to_jsonb(v_admin));
    END IF;

    RETURN jsonb_build_object(
      'authorized', false,
      'reason', 'deactivated',
      'user_id', v_uid,
      'email', v_email
    );
  END IF;

  SELECT * INTO v_admin
  FROM public.blade_admins
  WHERE lower(email) = lower(trim(v_email))
    AND is_active = true
  ORDER BY created_at ASC
  LIMIT 1;

  IF FOUND THEN
    UPDATE public.blade_admins
      SET user_id = v_uid,
          email = lower(trim(v_email)),
          updated_at = now()
      WHERE id = v_admin.id
      RETURNING * INTO v_admin;
    RETURN jsonb_build_object('authorized', true, 'admin', to_jsonb(v_admin));
  END IF;

  PERFORM pg_advisory_xact_lock(928374651);
  IF NOT EXISTS (SELECT 1 FROM public.blade_admins WHERE is_active = true) THEN
    INSERT INTO public.blade_admins (user_id, email, username, role, is_active)
    VALUES (v_uid, lower(trim(v_email)), COALESCE(NULLIF(v_meta_username, ''), split_part(v_email, '@', 1)), 'super_admin', true)
    ON CONFLICT (user_id) DO UPDATE
      SET email = EXCLUDED.email,
          username = EXCLUDED.username,
          role = 'super_admin',
          is_active = true,
          updated_at = now()
    RETURNING * INTO v_admin;
    RETURN jsonb_build_object('authorized', true, 'admin', to_jsonb(v_admin));
  END IF;

  RETURN jsonb_build_object(
    'authorized', false,
    'reason', 'not_admin',
    'user_id', v_uid,
    'email', v_email
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_admin_login_email(p_identifier text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT email
  FROM public.blade_admins
  WHERE is_active = true
    AND (lower(email) = lower(trim(p_identifier)) OR lower(username) = lower(trim(p_identifier)))
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.add_blade_admin_by_email(
  p_email text,
  p_username text DEFAULT NULL,
  p_role text DEFAULT 'admin'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_target_uid uuid;
  v_clean_role text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.blade_admins
    WHERE user_id = auth.uid() AND is_active = true AND role IN ('super_admin', 'admin')
  ) THEN
    RAISE EXCEPTION 'Only active admins can add administrators.';
  END IF;

  v_clean_role := CASE WHEN p_role IN ('super_admin', 'admin', 'moderator') THEN p_role ELSE 'admin' END;

  SELECT id INTO v_target_uid FROM auth.users WHERE lower(email) = lower(trim(p_email)) LIMIT 1;
  IF v_target_uid IS NULL THEN
    RAISE EXCEPTION 'No Supabase Auth user found with email %', p_email;
  END IF;

  INSERT INTO public.blade_admins (user_id, email, username, role, is_active)
  VALUES (
    v_target_uid,
    lower(trim(p_email)),
    COALESCE(NULLIF(trim(p_username), ''), split_part(lower(trim(p_email)), '@', 1)),
    v_clean_role,
    true
  )
  ON CONFLICT (user_id) DO UPDATE
    SET role = EXCLUDED.role,
        is_active = true,
        updated_at = now();

  RETURN jsonb_build_object('ok', true, 'user_id', v_target_uid, 'email', lower(trim(p_email)));
END;
$$;

CREATE OR REPLACE FUNCTION public.inspect_blade_schema()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, information_schema, pg_catalog
AS $$
DECLARE
  v_tables jsonb;
  v_rpcs jsonb;
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  SELECT COALESCE(jsonb_object_agg(t.table_name, t.cols), '{}'::jsonb)
  INTO v_tables
  FROM (
    SELECT
      c.table_name,
      jsonb_agg(jsonb_build_object('name', c.column_name, 'type', c.data_type) ORDER BY c.ordinal_position) AS cols
    FROM information_schema.columns c
    JOIN information_schema.tables tb
      ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
    WHERE c.table_schema = 'public'
      AND tb.table_type = 'BASE TABLE'
    GROUP BY c.table_name
  ) t;

  SELECT COALESCE(jsonb_agg(p.proname), '[]'::jsonb)
  INTO v_rpcs
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public';

  RETURN jsonb_build_object('tables', v_tables, 'rpcs', v_rpcs);
END;
$$;

DROP POLICY IF EXISTS "blade_admins_read_own_or_admin" ON public.blade_admins;
CREATE POLICY "blade_admins_read_own_or_admin"
  ON public.blade_admins FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.is_blade_admin());

DROP POLICY IF EXISTS "blade_admins_manage_by_admin" ON public.blade_admins;
CREATE POLICY "blade_admins_manage_by_admin"
  ON public.blade_admins FOR ALL TO authenticated
  USING (public.is_blade_admin())
  WITH CHECK (public.is_blade_admin());

GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.blade_admins TO authenticated;
GRANT EXECUTE ON FUNCTION public.check_admin_setup_status() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_admin_login_email(text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bootstrap_first_admin(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.verify_current_blade_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.add_blade_admin_by_email(text, text, text) TO authenticated;

CREATE TABLE IF NOT EXISTS public.blade_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.blade_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "blade_settings_admin_all" ON public.blade_settings;
CREATE POLICY "blade_settings_admin_all"
  ON public.blade_settings FOR ALL TO authenticated
  USING (public.is_blade_admin())
  WITH CHECK (public.is_blade_admin());

CREATE OR REPLACE FUNCTION public.admin_set_storage_quota(p_quota_bytes bigint DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF p_quota_bytes IS NULL OR p_quota_bytes <= 0 THEN
    DELETE FROM public.blade_settings WHERE key = 'storage_quota_bytes';
    RETURN jsonb_build_object('ok', true, 'quota_bytes', NULL);
  END IF;

  INSERT INTO public.blade_settings (key, value, updated_at)
  VALUES ('storage_quota_bytes', to_jsonb(p_quota_bytes), now())
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = now();

  RETURN jsonb_build_object('ok', true, 'quota_bytes', p_quota_bytes);
END;
$$;

ALTER TABLE IF EXISTS public.profiles ADD COLUMN IF NOT EXISTS avatar_r2_key text;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS r2_key text;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS thumbnail_key text;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS storage_provider text;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS is_adult_flagged boolean NOT NULL DEFAULT false;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS adult_flag_reason text;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS adult_flag_category text;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS adult_confidence numeric;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS adult_scanned_at timestamptz;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS moderation_classification text NOT NULL DEFAULT 'unscanned';
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS auto_blocked boolean NOT NULL DEFAULT false;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS blocked_reason text;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS blocked_at timestamptz;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS reviewed_by uuid;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS adult_scan_frames jsonb;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS scan_status text NOT NULL DEFAULT 'NOT_SCANNED';
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS scan_locked_at timestamptz;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS scan_locked_by text;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS scan_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS scan_error text;
ALTER TABLE IF EXISTS public.videos ADD COLUMN IF NOT EXISTS scanned_by_mode text;

DO $$
BEGIN
  UPDATE public.videos
  SET scan_status = CASE
    WHEN COALESCE(is_blocked, false) = true OR COALESCE(auto_blocked, false) = true OR lower(COALESCE(status, '')) = 'blocked' THEN 'BLOCKED'
    WHEN COALESCE(is_adult_flagged, false) = true OR lower(COALESCE(moderation_classification, '')) IN ('adult_content', 'suspicious', 'pending_review') THEN 'ADULT_DETECTED'
    WHEN adult_scanned_at IS NOT NULL THEN 'SAFE'
    ELSE 'NOT_SCANNED'
  END
  WHERE scan_status IS NULL
     OR (
       scan_status = 'NOT_SCANNED'
       AND (
         adult_scanned_at IS NOT NULL
         OR COALESCE(is_blocked, false) = true
         OR COALESCE(auto_blocked, false) = true
         OR lower(COALESCE(status, '')) = 'blocked'
         OR COALESCE(is_adult_flagged, false) = true
       )
     );
EXCEPTION WHEN others THEN
  NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_blade_videos_scan_status ON public.videos(scan_status, adult_scanned_at, scan_attempts);

CREATE TABLE IF NOT EXISTS public.moderation_scan_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id text NOT NULL,
  video_caption text,
  classification text NOT NULL,
  confidence numeric,
  category text,
  action_taken text NOT NULL,
  engine text NOT NULL,
  frames_analyzed integer NOT NULL DEFAULT 0,
  reason text,
  actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_blade_mod_history_created ON public.moderation_scan_history(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_blade_mod_history_video ON public.moderation_scan_history(video_id);

ALTER TABLE public.moderation_scan_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "blade_mod_history_admin_all" ON public.moderation_scan_history;
CREATE POLICY "blade_mod_history_admin_all"
  ON public.moderation_scan_history FOR ALL TO authenticated
  USING (public.is_blade_admin())
  WITH CHECK (public.is_blade_admin());

CREATE TABLE IF NOT EXISTS public.auto_scanner_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger_type text NOT NULL DEFAULT 'scheduled',
  status text NOT NULL DEFAULT 'running',
  batch_size integer NOT NULL DEFAULT 25,
  interval_minutes integer NOT NULL DEFAULT 5,
  claimed_count integer NOT NULL DEFAULT 0,
  scanned_count integer NOT NULL DEFAULT 0,
  safe_count integer NOT NULL DEFAULT 0,
  adult_detected_count integer NOT NULL DEFAULT 0,
  auto_blocked_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  error_message text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_blade_auto_scanner_runs_started ON public.auto_scanner_runs(started_at DESC);

ALTER TABLE public.auto_scanner_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "blade_auto_scanner_runs_admin_all" ON public.auto_scanner_runs;
CREATE POLICY "blade_auto_scanner_runs_admin_all"
  ON public.auto_scanner_runs FOR ALL TO authenticated
  USING (public.is_blade_admin())
  WITH CHECK (public.is_blade_admin());

CREATE OR REPLACE FUNCTION public.admin_set_r2_settings(p_config jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sanitized jsonb;
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  v_sanitized := jsonb_build_object(
    'backendMode', COALESCE(NULLIF(trim(p_config->>'backendMode'), ''), 'server'),
    'bucketName', COALESCE(trim(p_config->>'bucketName'), ''),
    'publicUrl', regexp_replace(COALESCE(trim(p_config->>'publicUrl'), ''), '/+$', ''),
    'customEndpointUrl', regexp_replace(COALESCE(trim(p_config->>'customEndpointUrl'), ''), '/+$', ''),
    'edgeFunctionName', COALESCE(NULLIF(trim(p_config->>'edgeFunctionName'), ''), 'r2-media'),
    'videosPrefix', COALESCE(NULLIF(trim(both '/' from COALESCE(p_config->>'videosPrefix', '')), ''), 'videos'),
    'thumbnailsPrefix', COALESCE(NULLIF(trim(both '/' from COALESCE(p_config->>'thumbnailsPrefix', '')), ''), 'thumbnails'),
    'avatarsPrefix', COALESCE(NULLIF(trim(both '/' from COALESCE(p_config->>'avatarsPrefix', '')), ''), 'avatars'),
    'mediaPrefix', COALESCE(NULLIF(trim(both '/' from COALESCE(p_config->>'mediaPrefix', '')), ''), 'media')
  );

  INSERT INTO public.blade_settings (key, value, updated_at)
  VALUES ('r2_config', v_sanitized, now())
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_at = now();

  RETURN jsonb_build_object('ok', true, 'config', v_sanitized);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_get_r2_settings()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_val jsonb;
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  SELECT value INTO v_val
  FROM public.blade_settings
  WHERE key = 'r2_config'
  LIMIT 1;

  RETURN COALESCE(v_val, '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_blade_storage_stats()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, storage
AS $$
DECLARE
  v_total_bytes bigint := 0;
  v_file_count bigint := 0;
  v_video_bytes bigint := 0;
  v_image_bytes bigint := 0;
  v_buckets jsonb := '[]'::jsonb;
  v_configured_quota bigint := NULL;
  v_effective_quota bigint := 1073741824;
  v_quota_is_default boolean := true;
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  SELECT
    COALESCE(SUM((o.metadata->>'size')::bigint), 0),
    COUNT(o.id),
    COALESCE(SUM(CASE WHEN COALESCE(o.metadata->>'mimetype', '') LIKE 'video/%' OR o.bucket_id ILIKE '%video%' THEN (o.metadata->>'size')::bigint ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN COALESCE(o.metadata->>'mimetype', '') LIKE 'image/%' OR o.bucket_id ILIKE '%thumb%' OR o.bucket_id ILIKE '%avatar%' THEN (o.metadata->>'size')::bigint ELSE 0 END), 0)
  INTO v_total_bytes, v_file_count, v_video_bytes, v_image_bytes
  FROM storage.objects o;

  SELECT COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'name', b.id,
      'is_public', b.public,
      'file_count', COALESCE(agg.cnt, 0),
      'bytes_used', COALESCE(agg.sz, 0)
    ))
    FROM storage.buckets b
    LEFT JOIN (
      SELECT bucket_id, COUNT(*) AS cnt, COALESCE(SUM((metadata->>'size')::bigint), 0) AS sz
      FROM storage.objects
      GROUP BY bucket_id
    ) agg ON agg.bucket_id = b.id
  ), '[]'::jsonb)
  INTO v_buckets;

  BEGIN
    SELECT NULLIF((value #>> '{}')::bigint, 0)
    INTO v_configured_quota
    FROM public.blade_settings
    WHERE key = 'storage_quota_bytes'
    LIMIT 1;
  EXCEPTION WHEN others THEN
    v_configured_quota := NULL;
  END;

  IF v_configured_quota IS NOT NULL AND v_configured_quota > 0 THEN
    v_effective_quota := v_configured_quota;
    v_quota_is_default := false;
  ELSIF v_total_bytes > 1073741824 THEN
    v_effective_quota := 107374182400;
    v_quota_is_default := true;
  ELSE
    v_effective_quota := 1073741824;
    v_quota_is_default := true;
  END IF;

  RETURN jsonb_build_object(
    'total_bytes', v_total_bytes,
    'quota_bytes', v_effective_quota,
    'available_bytes', GREATEST(0::bigint, v_effective_quota - v_total_bytes),
    'quota_is_default', v_quota_is_default,
    'file_count', v_file_count,
    'video_bytes', v_video_bytes,
    'image_bytes', v_image_bytes,
    'buckets', v_buckets
  );
END;
$$;

CREATE TABLE IF NOT EXISTS public.user_presence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  current_video_id text,
  current_video_title text,
  status text NOT NULL DEFAULT 'online',
  is_online boolean NOT NULL DEFAULT true,
  device text,
  platform text,
  session_started_at timestamptz NOT NULL DEFAULT now(),
  last_active_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS user_id uuid;
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS current_video_id text;
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS current_video_title text;
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'online';
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS is_online boolean NOT NULL DEFAULT true;
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS device text;
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS platform text;
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS session_started_at timestamptz DEFAULT now();
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS last_active_at timestamptz DEFAULT now();
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS ended_at timestamptz;
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();
ALTER TABLE public.user_presence ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();

DO $$
BEGIN
  BEGIN
    ALTER TABLE public.user_presence ALTER COLUMN id SET DEFAULT gen_random_uuid();
  EXCEPTION WHEN others THEN
    NULL;
  END;
  BEGIN
    UPDATE public.user_presence SET user_id = id WHERE user_id IS NULL;
  EXCEPTION WHEN others THEN
    NULL;
  END;
END $$;

DELETE FROM public.user_presence a
USING public.user_presence b
WHERE a.user_id IS NOT NULL
  AND a.user_id = b.user_id
  AND (
    COALESCE(a.last_active_at, a.updated_at, a.created_at, '-infinity'::timestamptz)
      < COALESCE(b.last_active_at, b.updated_at, b.created_at, '-infinity'::timestamptz)
    OR (
      COALESCE(a.last_active_at, a.updated_at, a.created_at, '-infinity'::timestamptz)
        = COALESCE(b.last_active_at, b.updated_at, b.created_at, '-infinity'::timestamptz)
      AND a.ctid < b.ctid
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_blade_user_presence_unique_user
  ON public.user_presence(user_id)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_blade_user_presence_live
  ON public.user_presence(is_online, last_active_at DESC);

CREATE OR REPLACE FUNCTION public.get_blade_migration_version()
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT 16;
$$;

CREATE OR REPLACE FUNCTION public.blade_safe_ts(p_val text)
RETURNS timestamptz
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF p_val IS NULL OR trim(p_val) = '' THEN
    RETURN NULL;
  END IF;
  RETURN p_val::timestamptz;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.blade_extract_latest_ts(p_row jsonb)
RETURNS timestamptz
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT NULLIF(GREATEST(
    COALESCE(public.blade_safe_ts(p_row->>'last_active_at'), '-infinity'::timestamptz),
    COALESCE(public.blade_safe_ts(p_row->>'last_seen_at'), '-infinity'::timestamptz),
    COALESCE(public.blade_safe_ts(p_row->>'last_heartbeat_at'), '-infinity'::timestamptz),
    COALESCE(public.blade_safe_ts(p_row->>'last_online_at'), '-infinity'::timestamptz),
    COALESCE(public.blade_safe_ts(p_row->>'last_activity_at'), '-infinity'::timestamptz),
    COALESCE(public.blade_safe_ts(p_row->>'last_seen'), '-infinity'::timestamptz),
    COALESCE(public.blade_safe_ts(p_row->>'last_active'), '-infinity'::timestamptz),
    COALESCE(public.blade_safe_ts(p_row->>'seen_at'), '-infinity'::timestamptz),
    COALESCE(public.blade_safe_ts(p_row->>'online_at'), '-infinity'::timestamptz)
  ), '-infinity'::timestamptz);
$$;

DROP FUNCTION IF EXISTS public.blade_get_presence_rows();
CREATE OR REPLACE FUNCTION public.blade_get_presence_rows()
RETURNS TABLE(
  uid text,
  ts timestamptz,
  is_online boolean,
  current_video_id text,
  current_video_title text,
  session_started_at timestamptz,
  status text,
  device text,
  platform text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  t text;
  pt_candidates text[] := ARRAY['user_presence', 'active_users', 'user_sessions', 'online_users', 'presence'];
BEGIN
  FOREACH t IN ARRAY pt_candidates
  LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      RETURN QUERY EXECUTE format($q$
        SELECT
          COALESCE(
            NULLIF(to_jsonb(p)->>'user_id', ''),
            NULLIF(to_jsonb(p)->>'profile_id', ''),
            NULLIF(to_jsonb(p)->>'uid', ''),
            NULLIF(to_jsonb(p)->>'id', '')
          ) AS uid,
          COALESCE(
            public.blade_extract_latest_ts(to_jsonb(p)),
            public.blade_safe_ts(to_jsonb(p)->>'updated_at'),
            public.blade_safe_ts(to_jsonb(p)->>'created_at')
          ) AS ts,
          lower(COALESCE(to_jsonb(p)->>'is_online', to_jsonb(p)->>'online', 'true')) IN ('true', 't', '1', 'yes') AS is_online,
          COALESCE(
            NULLIF(to_jsonb(p)->>'current_video_id', ''),
            NULLIF(to_jsonb(p)->>'video_id', ''),
            NULLIF(to_jsonb(p)->>'watching_video_id', '')
          ) AS current_video_id,
          COALESCE(
            NULLIF(to_jsonb(p)->>'current_video_title', ''),
            NULLIF(to_jsonb(p)->>'video_title', '')
          ) AS current_video_title,
          COALESCE(
            public.blade_safe_ts(to_jsonb(p)->>'session_started_at'),
            public.blade_safe_ts(to_jsonb(p)->>'started_at'),
            public.blade_safe_ts(to_jsonb(p)->>'created_at')
          ) AS session_started_at,
          COALESCE(
            NULLIF(to_jsonb(p)->>'status', ''),
            CASE
              WHEN COALESCE(NULLIF(to_jsonb(p)->>'current_video_id', ''), NULLIF(to_jsonb(p)->>'video_id', '')) IS NOT NULL
              THEN 'watching'
              ELSE 'online'
            END
          ) AS status,
          COALESCE(
            NULLIF(to_jsonb(p)->>'device', ''),
            NULLIF(to_jsonb(p)->>'device_name', ''),
            NULLIF(to_jsonb(p)->>'device_model', '')
          ) AS device,
          COALESCE(
            NULLIF(to_jsonb(p)->>'platform', ''),
            NULLIF(to_jsonb(p)->>'os', '')
          ) AS platform
        FROM public.%I p
      $q$, t);
    END IF;
  END LOOP;
END;
$$;

DROP FUNCTION IF EXISTS public.user_heartbeat(boolean);
CREATE OR REPLACE FUNCTION public.user_heartbeat(
  p_is_online boolean DEFAULT true,
  p_video_id text DEFAULT NULL,
  p_video_title text DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_device text DEFAULT NULL,
  p_platform text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_online boolean := COALESCE(p_is_online, true);
  v_vid text := NULLIF(trim(COALESCE(p_video_id, '')), '');
  v_vtitle text := NULLIF(trim(COALESCE(p_video_title, '')), '');
  v_device text := NULLIF(trim(COALESCE(p_device, '')), '');
  v_platform text := NULLIF(trim(COALESCE(p_platform, '')), '');
  v_status text;
  v_now timestamptz := now();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required for heartbeat.';
  END IF;

  IF v_online AND v_vid IS NOT NULL AND v_vtitle IS NULL THEN
    BEGIN
      SELECT NULLIF(trim(COALESCE(to_jsonb(v)->>'caption', to_jsonb(v)->>'title', '')), '')
      INTO v_vtitle
      FROM public.videos v
      WHERE v.id::text = v_vid
      LIMIT 1;
    EXCEPTION WHEN others THEN
      NULL;
    END;
  END IF;

  v_status := CASE
    WHEN NOT v_online THEN 'offline'
    WHEN NULLIF(trim(COALESCE(p_status, '')), '') IS NOT NULL THEN lower(trim(p_status))
    WHEN v_vid IS NOT NULL THEN 'watching'
    ELSE 'online'
  END;

  IF v_online THEN
    UPDATE public.profiles u
    SET last_active_at = v_now,
        is_online = true
    WHERE u.id::text = v_uid::text
       OR COALESCE(to_jsonb(u)->>'user_id', '') = v_uid::text;

    IF NOT FOUND THEN
      BEGIN
        INSERT INTO public.profiles (id, last_active_at, is_online)
        VALUES (v_uid, v_now, true)
        ON CONFLICT (id) DO UPDATE
          SET last_active_at = v_now,
              is_online = true;
      EXCEPTION WHEN others THEN
        NULL;
      END;
    END IF;

    UPDATE public.user_presence p
    SET
      user_id = COALESCE(p.user_id, v_uid),
      is_online = true,
      status = v_status,
      current_video_id = COALESCE(v_vid, CASE WHEN v_status = 'watching' THEN p.current_video_id ELSE NULL END),
      current_video_title = COALESCE(v_vtitle, CASE WHEN v_vid IS NULL AND v_status <> 'watching' THEN NULL ELSE p.current_video_title END),
      device = COALESCE(v_device, p.device),
      platform = COALESCE(v_platform, p.platform),
      session_started_at = CASE
        WHEN p.is_online = true
             AND p.ended_at IS NULL
             AND COALESCE(p.last_active_at, p.updated_at, p.created_at, '-infinity'::timestamptz) >= v_now - interval '2 minutes'
        THEN COALESCE(p.session_started_at, v_now)
        ELSE v_now
      END,
      last_active_at = v_now,
      ended_at = NULL,
      updated_at = v_now
    WHERE p.user_id = v_uid OR p.id::text = v_uid::text;

    IF NOT FOUND THEN
      BEGIN
        INSERT INTO public.user_presence (
          user_id, current_video_id, current_video_title, status, is_online,
          device, platform, session_started_at, last_active_at, ended_at, updated_at
        )
        VALUES (
          v_uid, v_vid, v_vtitle, v_status, true,
          v_device, v_platform, v_now, v_now, NULL, v_now
        );
      EXCEPTION WHEN unique_violation THEN
        UPDATE public.user_presence
        SET
          is_online = true,
          status = v_status,
          current_video_id = COALESCE(v_vid, current_video_id),
          current_video_title = COALESCE(v_vtitle, current_video_title),
          device = COALESCE(v_device, device),
          platform = COALESCE(v_platform, platform),
          last_active_at = v_now,
          ended_at = NULL,
          updated_at = v_now
        WHERE user_id = v_uid;
      WHEN others THEN
        INSERT INTO public.user_presence (
          id, user_id, current_video_id, current_video_title, status, is_online,
          device, platform, session_started_at, last_active_at, ended_at, updated_at
        )
        VALUES (
          v_uid, v_uid, v_vid, v_vtitle, v_status, true,
          v_device, v_platform, v_now, v_now, NULL, v_now
        )
        ON CONFLICT (id) DO UPDATE SET
          user_id = v_uid,
          is_online = true,
          status = EXCLUDED.status,
          current_video_id = COALESCE(EXCLUDED.current_video_id, public.user_presence.current_video_id),
          current_video_title = COALESCE(EXCLUDED.current_video_title, public.user_presence.current_video_title),
          device = COALESCE(EXCLUDED.device, public.user_presence.device),
          platform = COALESCE(EXCLUDED.platform, public.user_presence.platform),
          last_active_at = v_now,
          ended_at = NULL,
          updated_at = v_now;
      END;
    END IF;
  ELSE
    UPDATE public.profiles u
    SET is_online = false
    WHERE u.id::text = v_uid::text
       OR COALESCE(to_jsonb(u)->>'user_id', '') = v_uid::text;

    UPDATE public.user_presence p
    SET
      is_online = false,
      status = 'offline',
      current_video_id = NULL,
      current_video_title = NULL,
      ended_at = v_now,
      updated_at = v_now
    WHERE p.user_id = v_uid OR p.id::text = v_uid::text;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'user_id', v_uid,
    'is_online', v_online,
    'status', v_status,
    'current_video_id', v_vid,
    'ts', v_now
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.start_video_watch_session(
  p_video_id text,
  p_video_title text DEFAULT NULL,
  p_device text DEFAULT NULL,
  p_platform text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.user_heartbeat(true, p_video_id, p_video_title, 'watching', p_device, p_platform);
$$;

CREATE OR REPLACE FUNCTION public.stop_video_watch_session(
  p_video_id text DEFAULT NULL,
  p_keep_online boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF COALESCE(p_keep_online, false) THEN
    RETURN public.user_heartbeat(true, NULL, NULL, 'online', NULL, NULL);
  END IF;
  RETURN public.user_heartbeat(false, p_video_id, NULL, 'offline', NULL, NULL);
END;
$$;

CREATE OR REPLACE FUNCTION public.blade_get_auth_session_activity()
RETURNS TABLE(uid text, ts timestamptz, user_agent text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
BEGIN
  RETURN QUERY
  SELECT
    s.user_id::text AS uid,
    NULLIF(GREATEST(
      COALESCE(public.blade_safe_ts(to_jsonb(s)->>'refreshed_at'), '-infinity'::timestamptz),
      COALESCE(s.updated_at, '-infinity'::timestamptz),
      COALESCE(s.created_at, '-infinity'::timestamptz)
    ), '-infinity'::timestamptz) AS ts,
    COALESCE(NULLIF(to_jsonb(s)->>'user_agent', ''), '') AS user_agent
  FROM auth.sessions s
  WHERE s.user_id IS NOT NULL
    AND (
      public.blade_safe_ts(to_jsonb(s)->>'not_after') IS NULL
      OR public.blade_safe_ts(to_jsonb(s)->>'not_after') > now()
    );
EXCEPTION WHEN others THEN
  RETURN;
END;
$$;

CREATE OR REPLACE FUNCTION public.blade_touch_user_on_auth_session()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_now timestamptz := now();
BEGIN
  IF NEW.user_id IS NOT NULL THEN
    UPDATE public.profiles u
    SET last_active_at = v_now,
        is_online = true
    WHERE u.id::text = NEW.user_id::text
       OR COALESCE(to_jsonb(u)->>'user_id', '') = NEW.user_id::text;

    INSERT INTO public.user_presence (
      user_id, status, is_online, session_started_at, last_active_at, ended_at, updated_at
    )
    VALUES (
      NEW.user_id, 'online', true, v_now, v_now, NULL, v_now
    )
    ON CONFLICT (user_id) WHERE user_id IS NOT NULL DO UPDATE SET
      is_online = true,
      status = COALESCE(NULLIF(public.user_presence.status, 'offline'), 'online'),
      session_started_at = CASE
        WHEN public.user_presence.is_online = true
             AND public.user_presence.ended_at IS NULL
             AND COALESCE(public.user_presence.last_active_at, public.user_presence.updated_at, '-infinity'::timestamptz) >= v_now - interval '2 minutes'
        THEN COALESCE(public.user_presence.session_started_at, v_now)
        ELSE v_now
      END,
      last_active_at = v_now,
      ended_at = NULL,
      updated_at = v_now;
  END IF;
  RETURN NEW;
EXCEPTION WHEN others THEN
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_blade_touch_user_on_auth_session ON auth.sessions;
  CREATE TRIGGER trg_blade_touch_user_on_auth_session
    AFTER INSERT OR UPDATE ON auth.sessions
    FOR EACH ROW
    EXECUTE FUNCTION public.blade_touch_user_on_auth_session();
EXCEPTION WHEN insufficient_privilege OR others THEN
  NULL;
END $$;

CREATE OR REPLACE FUNCTION public.get_blade_activity_stats()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_total bigint;
  v_live bigint;
  v_today bigint;
  v_week bigint;
  v_new_today bigint;
  v_live_ids jsonb;
  v_live_sessions jsonb;
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  UPDATE public.user_presence p
  SET
    is_online = false,
    status = 'offline',
    current_video_id = NULL,
    current_video_title = NULL,
    ended_at = COALESCE(p.ended_at, p.last_active_at, p.updated_at, now()),
    updated_at = now()
  WHERE p.is_online = true
    AND COALESCE(
      public.blade_extract_latest_ts(to_jsonb(p)),
      p.last_active_at,
      p.updated_at,
      p.created_at
    ) < now() - interval '2 minutes';

  WITH presence_agg AS (
    SELECT
      uid,
      MAX(ts) AS pres_ts,
      BOOL_OR(is_online AND ts >= now() - interval '2 minutes') AS pres_live
    FROM public.blade_get_presence_rows()
    WHERE uid IS NOT NULL
    GROUP BY uid
  ),
  auth_sess_agg AS (
    SELECT uid, MAX(ts) AS auth_sess_ts
    FROM public.blade_get_auth_session_activity()
    WHERE uid IS NOT NULL
    GROUP BY uid
  ),
  eff AS (
    SELECT
      u.id::text AS id_text,
      NULLIF(GREATEST(
        COALESCE(public.blade_extract_latest_ts(to_jsonb(u)), '-infinity'::timestamptz),
        COALESCE(pa.pres_ts, '-infinity'::timestamptz),
        COALESCE(asa.auth_sess_ts, '-infinity'::timestamptz),
        COALESCE(au.last_sign_in_at, '-infinity'::timestamptz)
      ), '-infinity'::timestamptz) AS eff_ts,
      COALESCE(pa.pres_live, false) AS pres_live
    FROM public.profiles u
    LEFT JOIN presence_agg pa
      ON pa.uid = u.id::text OR pa.uid = COALESCE(NULLIF(to_jsonb(u)->>'user_id', ''), '')
    LEFT JOIN auth_sess_agg asa
      ON asa.uid = u.id::text OR asa.uid = COALESCE(NULLIF(to_jsonb(u)->>'user_id', ''), '')
    LEFT JOIN auth.users au
      ON au.id::text = u.id::text OR au.id::text = COALESCE(NULLIF(to_jsonb(u)->>'user_id', ''), '')
  )
  UPDATE public.profiles u
  SET is_online = false
  FROM eff
  WHERE u.id::text = eff.id_text
    AND u.is_online = true
    AND NOT eff.pres_live
    AND (eff.eff_ts IS NULL OR eff.eff_ts < now() - interval '2 minutes');

  WITH presence_latest AS (
    SELECT DISTINCT ON (uid)
      uid,
      ts AS pres_ts,
      (is_online AND ts >= now() - interval '2 minutes') AS pres_live,
      current_video_id,
      current_video_title,
      session_started_at,
      status AS pres_status,
      device,
      platform
    FROM public.blade_get_presence_rows()
    WHERE uid IS NOT NULL
    ORDER BY uid, ts DESC NULLS LAST
  ),
  presence_agg AS (
    SELECT
      uid,
      MAX(ts) AS pres_ts,
      BOOL_OR(is_online AND ts >= now() - interval '2 minutes') AS pres_live
    FROM public.blade_get_presence_rows()
    WHERE uid IS NOT NULL
    GROUP BY uid
  ),
  auth_sess_agg AS (
    SELECT
      uid,
      MAX(ts) AS auth_sess_ts,
      MAX(user_agent) AS user_agent
    FROM public.blade_get_auth_session_activity()
    WHERE uid IS NOT NULL
    GROUP BY uid
  ),
  user_eval AS (
    SELECT
      u.id::text AS id_text,
      true AS in_users_table,
      COALESCE(
        NULLIF(to_jsonb(u)->>'full_name', ''),
        NULLIF(to_jsonb(u)->>'display_name', ''),
        NULLIF(to_jsonb(u)->>'name', ''),
        NULLIF(to_jsonb(u)->>'username', ''),
        au.email,
        u.id::text
      ) AS user_name,
      COALESCE(NULLIF(to_jsonb(u)->>'username', ''), NULLIF(to_jsonb(u)->>'handle', ''), '') AS username,
      COALESCE(
        NULLIF(to_jsonb(u)->>'avatar_url', ''),
        NULLIF(to_jsonb(u)->>'profile_image', ''),
        NULLIF(to_jsonb(u)->>'photo_url', ''),
        ''
      ) AS avatar_url,
      u.created_at,
      public.blade_extract_latest_ts(to_jsonb(u)) AS user_ts,
      NULLIF(GREATEST(
        COALESCE(au.last_sign_in_at, '-infinity'::timestamptz),
        COALESCE(asa.auth_sess_ts, '-infinity'::timestamptz)
      ), '-infinity'::timestamptz) AS auth_ts,
      pa.pres_ts,
      COALESCE(pa.pres_live, false) AS pres_live,
      u.is_online,
      pl.current_video_id,
      COALESCE(
        pl.current_video_title,
        NULLIF(to_jsonb(vid)->>'caption', ''),
        NULLIF(to_jsonb(vid)->>'title', '')
      ) AS current_video_title,
      COALESCE(pl.session_started_at, pa.pres_ts, asa.auth_sess_ts, public.blade_extract_latest_ts(to_jsonb(u))) AS session_started_at,
      pl.pres_status,
      COALESCE(pl.device, '') AS device,
      COALESCE(pl.platform, '') AS platform,
      NULLIF(GREATEST(
        COALESCE(public.blade_extract_latest_ts(to_jsonb(u)), '-infinity'::timestamptz),
        COALESCE(pa.pres_ts, '-infinity'::timestamptz),
        COALESCE(asa.auth_sess_ts, '-infinity'::timestamptz),
        COALESCE(au.last_sign_in_at, '-infinity'::timestamptz)
      ), '-infinity'::timestamptz) AS eff_ts
    FROM public.profiles u
    LEFT JOIN presence_agg pa
      ON pa.uid = u.id::text OR pa.uid = COALESCE(NULLIF(to_jsonb(u)->>'user_id', ''), '')
    LEFT JOIN presence_latest pl
      ON pl.uid = u.id::text OR pl.uid = COALESCE(NULLIF(to_jsonb(u)->>'user_id', ''), '')
    LEFT JOIN auth_sess_agg asa
      ON asa.uid = u.id::text OR asa.uid = COALESCE(NULLIF(to_jsonb(u)->>'user_id', ''), '')
    LEFT JOIN public.videos vid
      ON pl.current_video_id IS NOT NULL AND vid.id::text = pl.current_video_id
    LEFT JOIN auth.users au
      ON au.id::text = u.id::text OR au.id::text = COALESCE(NULLIF(to_jsonb(u)->>'user_id', ''), '')
  ),
  orphan_live_eval AS (
    SELECT
      au.id::text AS id_text,
      false AS in_users_table,
      COALESCE(
        NULLIF(au.raw_user_meta_data->>'full_name', ''),
        NULLIF(au.raw_user_meta_data->>'name', ''),
        NULLIF(au.raw_user_meta_data->>'username', ''),
        au.email,
        au.id::text
      ) AS user_name,
      COALESCE(NULLIF(au.raw_user_meta_data->>'username', ''), '') AS username,
      COALESCE(NULLIF(au.raw_user_meta_data->>'avatar_url', ''), '') AS avatar_url,
      au.created_at,
      NULL::timestamptz AS user_ts,
      NULLIF(GREATEST(
        COALESCE(au.last_sign_in_at, '-infinity'::timestamptz),
        COALESCE(asa.auth_sess_ts, '-infinity'::timestamptz)
      ), '-infinity'::timestamptz) AS auth_ts,
      pa.pres_ts,
      COALESCE(pa.pres_live, false) AS pres_live,
      true AS is_online,
      pl.current_video_id,
      COALESCE(
        pl.current_video_title,
        NULLIF(to_jsonb(vid)->>'caption', ''),
        NULLIF(to_jsonb(vid)->>'title', '')
      ) AS current_video_title,
      COALESCE(pl.session_started_at, pa.pres_ts, asa.auth_sess_ts) AS session_started_at,
      pl.pres_status,
      COALESCE(pl.device, '') AS device,
      COALESCE(pl.platform, '') AS platform,
      NULLIF(GREATEST(
        COALESCE(pa.pres_ts, '-infinity'::timestamptz),
        COALESCE(asa.auth_sess_ts, '-infinity'::timestamptz),
        COALESCE(au.last_sign_in_at, '-infinity'::timestamptz)
      ), '-infinity'::timestamptz) AS eff_ts
    FROM auth.users au
    LEFT JOIN presence_agg pa ON pa.uid = au.id::text
    LEFT JOIN presence_latest pl ON pl.uid = au.id::text
    LEFT JOIN auth_sess_agg asa ON asa.uid = au.id::text
    LEFT JOIN public.videos vid
      ON pl.current_video_id IS NOT NULL AND vid.id::text = pl.current_video_id
    WHERE NOT EXISTS (SELECT 1 FROM user_eval ue WHERE ue.id_text = au.id::text)
      AND (
        COALESCE(pa.pres_live, false)
        OR COALESCE(asa.auth_sess_ts, '-infinity'::timestamptz) >= now() - interval '2 minutes'
      )
  ),
  combined_eval AS (
    SELECT * FROM user_eval
    UNION ALL
    SELECT * FROM orphan_live_eval
  ),
  live_calc AS (
    SELECT
      *,
      (
        pres_live
        OR (
          eff_ts >= now() - interval '2 minutes'
          AND (
            COALESCE(is_online, true) = true
            OR (auth_ts IS NOT NULL AND auth_ts >= now() - interval '2 minutes' AND (user_ts IS NULL OR auth_ts > user_ts) AND (pres_ts IS NULL OR auth_ts > pres_ts))
          )
        )
      ) AS is_live_now
    FROM combined_eval
  )
  SELECT
    COUNT(*) FILTER (WHERE in_users_table),
    COUNT(*) FILTER (WHERE is_live_now),
    COALESCE(jsonb_agg(id_text) FILTER (WHERE is_live_now), '[]'::jsonb),
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'user_id', id_text,
          'user_name', user_name,
          'username', username,
          'avatar_url', avatar_url,
          'current_video_id', current_video_id,
          'current_video_title', current_video_title,
          'session_started_at', session_started_at,
          'last_active_at', eff_ts,
          'status', CASE
            WHEN current_video_id IS NOT NULL OR lower(COALESCE(pres_status, '')) = 'watching' THEN 'watching'
            ELSE 'online'
          END,
          'device', device,
          'platform', platform
        )
        ORDER BY eff_ts DESC NULLS LAST
      ) FILTER (WHERE is_live_now),
      '[]'::jsonb
    ),
    COUNT(*) FILTER (WHERE eff_ts >= date_trunc('day', now())),
    COUNT(*) FILTER (WHERE eff_ts >= now() - interval '7 days'),
    COUNT(*) FILTER (WHERE in_users_table AND created_at >= date_trunc('day', now()))
  INTO v_total, v_live, v_live_ids, v_live_sessions, v_today, v_week, v_new_today
  FROM live_calc;

  RETURN jsonb_build_object(
    'total_users', COALESCE(v_total, 0),
    'live_active_users', COALESCE(v_live, 0),
    'live_user_ids', COALESCE(v_live_ids, '[]'::jsonb),
    'live_sessions', COALESCE(v_live_sessions, '[]'::jsonb),
    'active_users_today', COALESCE(v_today, 0),
    'active_users_7d', COALESCE(v_week, 0),
    'offline_users', GREATEST(0, COALESCE(v_total, 0) - COALESCE(v_live, 0)),
    'new_users_today', COALESCE(v_new_today, 0)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.blade_protect_user_moderation_cols()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old jsonb := to_jsonb(OLD);
  v_new jsonb := to_jsonb(NEW);
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_blade_admin() THEN
    IF (v_new->>'status') IS DISTINCT FROM (v_old->>'status')
       OR (v_new->>'account_status') IS DISTINCT FROM (v_old->>'account_status')
       OR (v_new->>'is_blocked') IS DISTINCT FROM (v_old->>'is_blocked')
       OR (v_new->>'blocked') IS DISTINCT FROM (v_old->>'blocked')
       OR (v_new->>'is_banned') IS DISTINCT FROM (v_old->>'is_banned')
       OR (v_new->>'banned') IS DISTINCT FROM (v_old->>'banned')
       OR (v_new->>'is_suspended') IS DISTINCT FROM (v_old->>'is_suspended')
       OR (v_new->>'is_verified') IS DISTINCT FROM (v_old->>'is_verified')
       OR (v_new->>'verification_status') IS DISTINCT FROM (v_old->>'verification_status') THEN
      RAISE EXCEPTION 'Only administrators can modify account block or verification status.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_blade_protect_user_moderation_cols ON public.profiles;
CREATE TRIGGER trg_blade_protect_user_moderation_cols
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.blade_protect_user_moderation_cols();

CREATE OR REPLACE FUNCTION public.is_video_publicly_visible(p_row jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  IF p_row IS NULL THEN
    RETURN false;
  END IF;

  IF lower(COALESCE(p_row->>'is_blocked', 'false')) IN ('true', 't', '1', 'yes')
     OR lower(COALESCE(p_row->>'blocked', 'false')) IN ('true', 't', '1', 'yes')
     OR lower(COALESCE(p_row->>'auto_blocked', 'false')) IN ('true', 't', '1', 'yes')
     OR lower(COALESCE(p_row->>'is_hidden', 'false')) IN ('true', 't', '1', 'yes')
     OR lower(COALESCE(p_row->>'hidden', 'false')) IN ('true', 't', '1', 'yes')
     OR lower(COALESCE(p_row->>'is_deleted', 'false')) IN ('true', 't', '1', 'yes')
     OR lower(COALESCE(p_row->>'deleted', 'false')) IN ('true', 't', '1', 'yes') THEN
    RETURN false;
  END IF;

  IF lower(COALESCE(p_row->>'moderation_classification', '')) IN ('adult_content', 'suspicious', 'pending_review') THEN
    RETURN false;
  END IF;

  IF (p_row ? 'is_active' AND lower(COALESCE(p_row->>'is_active', 'true')) IN ('false', 'f', '0', 'no'))
     OR (p_row ? 'is_visible' AND lower(COALESCE(p_row->>'is_visible', 'true')) IN ('false', 'f', '0', 'no'))
     OR (p_row ? 'is_published' AND lower(COALESCE(p_row->>'is_published', 'true')) IN ('false', 'f', '0', 'no'))
     OR (p_row ? 'is_public' AND lower(COALESCE(p_row->>'is_public', 'true')) IN ('false', 'f', '0', 'no')) THEN
    RETURN false;
  END IF;

  IF lower(COALESCE(NULLIF(p_row->>'status', ''), NULLIF(p_row->>'moderation_status', ''), 'published'))
       IN ('blocked', 'hidden', 'deleted', 'removed', 'banned', 'rejected', 'disabled', 'suspended') THEN
    RETURN false;
  END IF;

  RETURN true;
END;
$$;

DROP FUNCTION IF EXISTS public.admin_set_video_moderation(uuid, text);
DROP FUNCTION IF EXISTS public.admin_set_video_moderation(text, text);
CREATE OR REPLACE FUNCTION public.admin_set_video_moderation(
  p_video_id text,
  p_status text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, information_schema
AS $$
DECLARE
  v_clean text := lower(trim(COALESCE(p_status, 'published')));
  v_is_hidden boolean := (v_clean = 'hidden');
  v_is_blocked boolean := (v_clean = 'blocked');
  v_is_public boolean := (v_clean IN ('published', 'active'));
  v_cols text[];
  v_sets text[] := ARRAY[]::text[];
  v_flag_sets text[] := ARRAY[]::text[];
  v_updated text;
BEGIN
  IF NOT (public.is_blade_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF v_clean NOT IN ('published', 'active', 'hidden', 'blocked', 'draft') THEN
    RAISE EXCEPTION 'Invalid video status: %', p_status;
  END IF;

  SELECT array_agg(column_name::text)
  INTO v_cols
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'videos';

  IF 'status' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('status = %L', v_clean)); END IF;
  IF 'moderation_status' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('moderation_status = %L', v_clean)); END IF;

  IF 'is_hidden' = ANY(v_cols) THEN v_flag_sets := array_append(v_flag_sets, format('is_hidden = %L', v_is_hidden)); END IF;
  IF 'hidden' = ANY(v_cols) THEN v_flag_sets := array_append(v_flag_sets, format('hidden = %L', v_is_hidden)); END IF;
  IF 'is_blocked' = ANY(v_cols) THEN v_flag_sets := array_append(v_flag_sets, format('is_blocked = %L', v_is_blocked)); END IF;
  IF 'blocked' = ANY(v_cols) THEN v_flag_sets := array_append(v_flag_sets, format('blocked = %L', v_is_blocked)); END IF;
  IF 'is_active' = ANY(v_cols) THEN v_flag_sets := array_append(v_flag_sets, format('is_active = %L', v_is_public)); END IF;
  IF 'is_visible' = ANY(v_cols) THEN v_flag_sets := array_append(v_flag_sets, format('is_visible = %L', v_is_public)); END IF;
  IF 'is_published' = ANY(v_cols) THEN v_flag_sets := array_append(v_flag_sets, format('is_published = %L', v_is_public)); END IF;
  IF 'is_public' = ANY(v_cols) THEN v_flag_sets := array_append(v_flag_sets, format('is_public = %L', v_is_public)); END IF;
  IF 'updated_at' = ANY(v_cols) THEN v_flag_sets := array_append(v_flag_sets, 'updated_at = now()'); END IF;

  v_sets := v_sets || v_flag_sets;

  IF array_length(v_sets, 1) IS NULL THEN
    RAISE EXCEPTION 'No moderation columns found on public.videos.';
  END IF;

  BEGIN
    EXECUTE format(
      'UPDATE public.videos SET %s WHERE id::text = trim($1) RETURNING id::text',
      array_to_string(v_sets, ', ')
    )
    INTO v_updated
    USING p_video_id;
  EXCEPTION WHEN check_violation OR invalid_text_representation OR datatype_mismatch THEN
    IF array_length(v_flag_sets, 1) IS NULL THEN
      RAISE;
    END IF;
    EXECUTE format(
      'UPDATE public.videos SET %s WHERE id::text = trim($1) RETURNING id::text',
      array_to_string(v_flag_sets, ', ')
    )
    INTO v_updated
    USING p_video_id;
  END;

  IF v_updated IS NULL THEN
    RAISE EXCEPTION 'Video % not found.', p_video_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_updated,
    'status', v_clean,
    'is_hidden', v_is_hidden,
    'is_blocked', v_is_blocked,
    'is_public', v_is_public
  );
END;
$$;

DROP FUNCTION IF EXISTS public.admin_set_video_adult_flag(text, boolean, text, text, numeric, timestamptz);
CREATE OR REPLACE FUNCTION public.admin_set_video_adult_flag(
  p_video_id text,
  p_is_flagged boolean,
  p_reason text DEFAULT NULL,
  p_category text DEFAULT NULL,
  p_confidence numeric DEFAULT NULL,
  p_scanned_at timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, information_schema
AS $$
DECLARE
  v_vid text := trim(COALESCE(p_video_id, ''));
  v_cols text[];
  v_sets text[] := ARRAY[]::text[];
  v_updated text;
BEGIN
  IF NOT (public.is_blade_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF v_vid = '' THEN
    RAISE EXCEPTION 'Video ID is required.';
  END IF;

  SELECT array_agg(column_name::text)
  INTO v_cols
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'videos';

  IF 'is_adult_flagged' = ANY(v_cols) THEN
    v_sets := array_append(v_sets, format('is_adult_flagged = %L', COALESCE(p_is_flagged, false)));
  END IF;
  IF 'adult_flag_reason' = ANY(v_cols) THEN
    v_sets := array_append(v_sets, format('adult_flag_reason = %L', CASE WHEN COALESCE(p_is_flagged, false) THEN NULLIF(trim(COALESCE(p_reason, '')), '') ELSE NULL END));
  END IF;
  IF 'adult_flag_category' = ANY(v_cols) THEN
    v_sets := array_append(v_sets, format('adult_flag_category = %L', CASE WHEN COALESCE(p_is_flagged, false) THEN NULLIF(trim(COALESCE(p_category, '')), '') ELSE NULL END));
  END IF;
  IF 'adult_confidence' = ANY(v_cols) THEN
    v_sets := array_append(v_sets, format('adult_confidence = %L', CASE WHEN p_confidence IS NOT NULL THEN p_confidence ELSE NULL END));
  END IF;
  IF 'adult_scanned_at' = ANY(v_cols) THEN
    v_sets := array_append(v_sets, format('adult_scanned_at = %L::timestamptz', COALESCE(p_scanned_at, now())));
  END IF;

  IF array_length(v_sets, 1) IS NULL THEN
    RAISE EXCEPTION 'Adult content moderation columns not found on public.videos.';
  END IF;

  EXECUTE format(
    'UPDATE public.videos SET %s WHERE id::text = $1 RETURNING id::text',
    array_to_string(v_sets, ', ')
  )
  INTO v_updated
  USING v_vid;

  IF v_updated IS NULL THEN
    RAISE EXCEPTION 'Video % not found.', v_vid;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_updated,
    'is_adult_flagged', COALESCE(p_is_flagged, false),
    'adult_scanned_at', COALESCE(p_scanned_at, now())
  );
END;
$$;

DROP FUNCTION IF EXISTS public.admin_record_moderation_result(text, text, boolean, numeric, text, text, text, text, integer, boolean, boolean, jsonb, timestamptz);
DROP FUNCTION IF EXISTS public.admin_record_moderation_result(text, text, boolean, numeric, text, text, text, text, integer, boolean, boolean, jsonb, timestamptz, text);
CREATE OR REPLACE FUNCTION public.admin_record_moderation_result(
  p_video_id text,
  p_classification text DEFAULT 'safe',
  p_is_adult_flagged boolean DEFAULT false,
  p_confidence numeric DEFAULT NULL,
  p_category text DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_action_taken text DEFAULT 'safe',
  p_engine text DEFAULT 'nudenet-local-onnx',
  p_frames_analyzed integer DEFAULT 0,
  p_auto_block boolean DEFAULT false,
  p_quarantine boolean DEFAULT false,
  p_frame_summaries jsonb DEFAULT '[]'::jsonb,
  p_scanned_at timestamptz DEFAULT now(),
  p_scanned_by_mode text DEFAULT 'manual'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, information_schema
AS $$
DECLARE
  v_vid text := trim(COALESCE(p_video_id, ''));
  v_class text := lower(trim(COALESCE(p_classification, 'safe')));
  v_scan_status text;
  v_mode text := CASE WHEN lower(trim(COALESCE(p_scanned_by_mode, 'manual'))) = 'automatic' THEN 'automatic' ELSE 'manual' END;
  v_cols text[];
  v_sets text[] := ARRAY[]::text[];
  v_updated text;
  v_caption text := '';
BEGIN
  IF NOT (public.is_blade_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF v_vid = '' THEN
    RAISE EXCEPTION 'Video ID is required.';
  END IF;

  IF v_class NOT IN ('safe', 'adult_content', 'suspicious', 'pending_review', 'unscanned') THEN
    v_class := CASE WHEN COALESCE(p_is_adult_flagged, false) THEN 'adult_content' ELSE 'safe' END;
  END IF;

  v_scan_status := CASE
    WHEN COALESCE(p_auto_block, false) THEN 'BLOCKED'
    WHEN COALESCE(p_is_adult_flagged, false) OR v_class IN ('adult_content', 'suspicious', 'pending_review') THEN 'ADULT_DETECTED'
    ELSE 'SAFE'
  END;

  SELECT array_agg(column_name::text)
  INTO v_cols
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'videos';

  IF 'is_adult_flagged' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('is_adult_flagged = %L', COALESCE(p_is_adult_flagged, false))); END IF;
  IF 'adult_flag_reason' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('adult_flag_reason = %L', NULLIF(trim(COALESCE(p_reason, '')), ''))); END IF;
  IF 'adult_flag_category' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('adult_flag_category = %L', NULLIF(trim(COALESCE(p_category, '')), ''))); END IF;
  IF 'adult_confidence' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('adult_confidence = %L', p_confidence)); END IF;
  IF 'adult_scanned_at' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('adult_scanned_at = %L::timestamptz', COALESCE(p_scanned_at, now()))); END IF;
  IF 'moderation_classification' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('moderation_classification = %L', v_class)); END IF;
  IF 'adult_scan_frames' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('adult_scan_frames = %L::jsonb', COALESCE(p_frame_summaries, '[]'::jsonb)::text)); END IF;
  IF 'scan_status' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('scan_status = %L', v_scan_status)); END IF;
  IF 'scan_locked_at' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'scan_locked_at = NULL'); END IF;
  IF 'scan_locked_by' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'scan_locked_by = NULL'); END IF;
  IF 'scan_error' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'scan_error = NULL'); END IF;
  IF 'scanned_by_mode' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('scanned_by_mode = %L', v_mode)); END IF;

  IF COALESCE(p_auto_block, false) THEN
    IF 'auto_blocked' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'auto_blocked = true'); END IF;
    IF 'blocked_reason' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('blocked_reason = %L', NULLIF(trim(COALESCE(p_reason, '')), ''))); END IF;
    IF 'blocked_at' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'blocked_at = now()'); END IF;
  ELSIF v_class = 'safe' THEN
    IF 'auto_blocked' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'auto_blocked = false'); END IF;
  END IF;

  IF array_length(v_sets, 1) IS NOT NULL THEN
    EXECUTE format(
      'UPDATE public.videos SET %s WHERE id::text = $1 RETURNING id::text, COALESCE(caption, title, '''')',
      array_to_string(v_sets, ', ')
    )
    INTO v_updated, v_caption
    USING v_vid;
  END IF;

  IF COALESCE(p_auto_block, false) THEN
    PERFORM public.admin_set_video_moderation(v_vid, 'blocked');
  ELSIF COALESCE(p_quarantine, false) THEN
    PERFORM public.admin_set_video_moderation(v_vid, 'hidden');
  END IF;

  INSERT INTO public.moderation_scan_history (
    video_id, video_caption, classification, confidence, category,
    action_taken, engine, frames_analyzed, reason, actor_id, created_at
  ) VALUES (
    v_vid,
    NULLIF(v_caption, ''),
    v_class,
    p_confidence,
    NULLIF(trim(COALESCE(p_category, '')), ''),
    COALESCE(NULLIF(trim(COALESCE(p_action_taken, '')), ''), 'safe'),
    COALESCE(NULLIF(trim(COALESCE(p_engine, '')), ''), 'nudenet-local-onnx'),
    GREATEST(0, COALESCE(p_frames_analyzed, 0)),
    NULLIF(trim(COALESCE(p_reason, '')), ''),
    auth.uid(),
    COALESCE(p_scanned_at, now())
  );

  RETURN jsonb_build_object(
    'ok', true,
    'id', COALESCE(v_updated, v_vid),
    'classification', v_class,
    'scan_status', v_scan_status,
    'scanned_by_mode', v_mode,
    'auto_blocked', COALESCE(p_auto_block, false),
    'quarantined', COALESCE(p_quarantine, false)
  );
END;
$$;

DROP FUNCTION IF EXISTS public.worker_claim_unscanned_videos(integer, text, integer);
CREATE OR REPLACE FUNCTION public.worker_claim_unscanned_videos(
  p_batch_size integer DEFAULT 25,
  p_worker_id text DEFAULT 'blade-auto-worker',
  p_lock_timeout_seconds integer DEFAULT 300
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(50, COALESCE(p_batch_size, 25)));
  v_timeout integer := GREATEST(60, LEAST(3600, COALESCE(p_lock_timeout_seconds, 300)));
  v_worker text := COALESCE(NULLIF(trim(COALESCE(p_worker_id, '')), ''), 'blade-auto-worker');
  v_claimed jsonb := '[]'::jsonb;
BEGIN
  IF NOT (public.is_blade_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  UPDATE public.videos
  SET scan_status = 'NOT_SCANNED',
      scan_locked_at = NULL,
      scan_locked_by = NULL
  WHERE scan_status = 'SCANNING'
    AND scan_locked_at IS NOT NULL
    AND scan_locked_at < (now() - make_interval(secs => v_timeout));

  WITH candidates AS (
    SELECT v.id AS vid
    FROM public.videos v
    WHERE COALESCE(v.scan_status, 'NOT_SCANNED') IN ('NOT_SCANNED', 'SCAN_FAILED')
      AND v.adult_scanned_at IS NULL
      AND COALESCE(v.scan_attempts, 0) < 3
      AND COALESCE(v.is_blocked, false) = false
      AND COALESCE(v.auto_blocked, false) = false
      AND lower(COALESCE(v.status, '')) <> 'blocked'
      AND COALESCE((to_jsonb(v)->>'is_deleted')::boolean, false) = false
    ORDER BY COALESCE((to_jsonb(v)->>'created_at')::timestamptz, '-infinity'::timestamptz) DESC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.videos t
    SET scan_status = 'SCANNING',
        scan_locked_at = now(),
        scan_locked_by = v_worker,
        scan_attempts = COALESCE(t.scan_attempts, 0) + 1,
        scan_error = NULL
    FROM candidates c
    WHERE t.id = c.vid
    RETURNING to_jsonb(t) AS row_json
  )
  SELECT COALESCE(jsonb_agg(row_json), '[]'::jsonb)
  INTO v_claimed
  FROM claimed;

  RETURN COALESCE(v_claimed, '[]'::jsonb);
END;
$$;

DROP FUNCTION IF EXISTS public.worker_mark_video_scan_failed(text, text, text, text);
CREATE OR REPLACE FUNCTION public.worker_mark_video_scan_failed(
  p_video_id text,
  p_error text DEFAULT NULL,
  p_worker_id text DEFAULT NULL,
  p_mode text DEFAULT 'automatic'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_vid text := trim(COALESCE(p_video_id, ''));
  v_mode text := CASE WHEN lower(trim(COALESCE(p_mode, 'automatic'))) = 'automatic' THEN 'automatic' ELSE 'manual' END;
  v_updated text;
  v_attempts integer := 0;
  v_caption text := '';
BEGIN
  IF NOT (public.is_blade_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF v_vid = '' THEN
    RAISE EXCEPTION 'Video ID is required.';
  END IF;

  UPDATE public.videos
  SET scan_status = 'SCAN_FAILED',
      scan_locked_at = NULL,
      scan_locked_by = NULL,
      scan_error = NULLIF(left(trim(COALESCE(p_error, '')), 500), ''),
      scanned_by_mode = v_mode
  WHERE id::text = v_vid
  RETURNING id::text, COALESCE(scan_attempts, 0), COALESCE(caption, title, '')
  INTO v_updated, v_attempts, v_caption;

  INSERT INTO public.moderation_scan_history (
    video_id, video_caption, classification, confidence, category,
    action_taken, engine, frames_analyzed, reason, actor_id, created_at
  ) VALUES (
    v_vid,
    NULLIF(v_caption, ''),
    'scan_failed',
    NULL,
    'none',
    'scan_failed',
    'nudenet-local-onnx-ts',
    0,
    COALESCE(NULLIF(left(trim(COALESCE(p_error, '')), 500), ''), 'Video scan failed.'),
    auth.uid(),
    now()
  );

  RETURN jsonb_build_object(
    'ok', (v_updated IS NOT NULL),
    'id', COALESCE(v_updated, v_vid),
    'scan_status', 'SCAN_FAILED',
    'scan_attempts', v_attempts
  );
END;
$$;

DROP FUNCTION IF EXISTS public.admin_get_auto_scanner_runs(integer);
CREATE OR REPLACE FUNCTION public.admin_get_auto_scanner_runs(p_limit integer DEFAULT 40)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows jsonb := '[]'::jsonb;
  v_lim integer := GREATEST(1, LEAST(200, COALESCE(p_limit, 40)));
BEGIN
  IF NOT (public.is_blade_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  SELECT COALESCE(jsonb_agg(row_obj), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT jsonb_build_object(
      'id', r.id::text,
      'trigger_type', r.trigger_type,
      'status', r.status,
      'batch_size', r.batch_size,
      'interval_minutes', r.interval_minutes,
      'claimed_count', r.claimed_count,
      'scanned_count', r.scanned_count,
      'safe_count', r.safe_count,
      'adult_detected_count', r.adult_detected_count,
      'auto_blocked_count', r.auto_blocked_count,
      'failed_count', r.failed_count,
      'error_message', COALESCE(r.error_message, ''),
      'started_at', r.started_at,
      'completed_at', r.completed_at
    ) AS row_obj
    FROM public.auto_scanner_runs r
    ORDER BY r.started_at DESC
    LIMIT v_lim
  ) s;

  RETURN COALESCE(v_rows, '[]'::jsonb);
END;
$$;

DROP FUNCTION IF EXISTS public.admin_unblock_approve_video(text, text);
CREATE OR REPLACE FUNCTION public.admin_unblock_approve_video(
  p_video_id text,
  p_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, information_schema
AS $$
DECLARE
  v_vid text := trim(COALESCE(p_video_id, ''));
  v_cols text[];
  v_sets text[] := ARRAY[]::text[];
  v_updated text;
  v_caption text := '';
BEGIN
  IF NOT (public.is_blade_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF v_vid = '' THEN
    RAISE EXCEPTION 'Video ID is required.';
  END IF;

  SELECT array_agg(column_name::text)
  INTO v_cols
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'videos';

  IF 'is_adult_flagged' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'is_adult_flagged = false'); END IF;
  IF 'adult_flag_reason' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'adult_flag_reason = NULL'); END IF;
  IF 'adult_flag_category' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'adult_flag_category = ''none'''); END IF;
  IF 'moderation_classification' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'moderation_classification = ''safe'''); END IF;
  IF 'scan_status' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'scan_status = ''SAFE'''); END IF;
  IF 'scan_locked_at' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'scan_locked_at = NULL'); END IF;
  IF 'scan_locked_by' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'scan_locked_by = NULL'); END IF;
  IF 'scan_error' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'scan_error = NULL'); END IF;
  IF 'auto_blocked' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'auto_blocked = false'); END IF;
  IF 'blocked_reason' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'blocked_reason = NULL'); END IF;
  IF 'blocked_at' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'blocked_at = NULL'); END IF;
  IF 'reviewed_by' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('reviewed_by = %L::uuid', auth.uid())); END IF;
  IF 'reviewed_at' = ANY(v_cols) THEN v_sets := array_append(v_sets, 'reviewed_at = now()'); END IF;

  PERFORM public.admin_set_video_moderation(v_vid, 'published');

  IF array_length(v_sets, 1) IS NOT NULL THEN
    EXECUTE format(
      'UPDATE public.videos SET %s WHERE id::text = $1 RETURNING id::text, COALESCE(caption, title, '''')',
      array_to_string(v_sets, ', ')
    )
    INTO v_updated, v_caption
    USING v_vid;
  END IF;

  INSERT INTO public.moderation_scan_history (
    video_id, video_caption, classification, confidence, category,
    action_taken, engine, frames_analyzed, reason, actor_id, created_at
  ) VALUES (
    v_vid,
    NULLIF(v_caption, ''),
    'safe',
    0,
    'none',
    'manual_unblocked',
    'admin-review',
    0,
    COALESCE(NULLIF(trim(COALESCE(p_note, '')), ''), 'Manually unblocked and approved by administrator.'),
    auth.uid(),
    now()
  );

  RETURN jsonb_build_object('ok', true, 'id', COALESCE(v_updated, v_vid), 'status', 'published', 'classification', 'safe', 'scan_status', 'SAFE');
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_get_moderation_history(p_limit integer DEFAULT 150)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows jsonb := '[]'::jsonb;
  v_lim integer := GREATEST(1, LEAST(500, COALESCE(p_limit, 150)));
BEGIN
  IF NOT (public.is_blade_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  SELECT COALESCE(jsonb_agg(row_obj), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT jsonb_build_object(
      'id', h.id::text,
      'video_id', h.video_id,
      'video_caption', COALESCE(h.video_caption, ''),
      'classification', h.classification,
      'confidence', h.confidence,
      'category', COALESCE(h.category, 'none'),
      'action_taken', h.action_taken,
      'engine', h.engine,
      'frames_analyzed', h.frames_analyzed,
      'reason', COALESCE(h.reason, ''),
      'actor_id', h.actor_id::text,
      'created_at', h.created_at
    ) AS row_obj
    FROM public.moderation_scan_history h
    ORDER BY h.created_at DESC
    LIMIT v_lim
  ) s;

  RETURN COALESCE(v_rows, '[]'::jsonb);
END;
$$;

DROP FUNCTION IF EXISTS public.admin_hard_delete_video(text);
CREATE OR REPLACE FUNCTION public.admin_hard_delete_video(p_video_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, information_schema
AS $$
DECLARE
  v_vid text := trim(COALESCE(p_video_id, ''));
  v_deleted integer := 0;
  v_tbl text;
  v_col text;
  v_cols text[];
  v_child_tables text[] := ARRAY[
    'reports', 'video_reports', 'content_reports', 'abuse_reports',
    'comments', 'video_comments', 'post_comments',
    'likes', 'video_likes', 'post_likes', 'notifications', 'user_notifications'
  ];
  v_vid_cols text[] := ARRAY['video_id', 'post_id', 'reel_id', 'reported_video_id', 'target_video_id'];
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF v_vid = '' THEN
    RAISE EXCEPTION 'Video ID is required.';
  END IF;

  FOREACH v_tbl IN ARRAY v_child_tables
  LOOP
    IF to_regclass(format('public.%I', v_tbl)) IS NOT NULL THEN
      SELECT array_agg(column_name::text)
      INTO v_cols
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = v_tbl;

      FOREACH v_col IN ARRAY v_vid_cols
      LOOP
        IF v_col = ANY(v_cols) THEN
          BEGIN
            EXECUTE format('DELETE FROM public.%I WHERE %I::text = $1', v_tbl, v_col)
            USING v_vid;
          EXCEPTION WHEN others THEN NULL;
          END;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  DELETE FROM public.videos WHERE id::text = v_vid;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN jsonb_build_object('ok', true, 'id', v_vid, 'deleted', v_deleted > 0);
END;
$$;

DROP FUNCTION IF EXISTS public.admin_set_user_status(uuid, text);
CREATE OR REPLACE FUNCTION public.admin_set_user_status(
  p_user_id text,
  p_status text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, information_schema
AS $$
DECLARE
  v_clean text := lower(trim(COALESCE(p_status, 'active')));
  v_is_blocked boolean := (v_clean = 'blocked');
  v_is_suspended boolean := (v_clean = 'suspended');
  v_is_active boolean := (v_clean = 'active');
  v_cols text[];
  v_sets text[] := ARRAY[]::text[];
  v_updated text;
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF v_clean NOT IN ('active', 'blocked', 'suspended') THEN
    RAISE EXCEPTION 'Invalid user account status: %', p_status;
  END IF;

  SELECT array_agg(column_name::text)
  INTO v_cols
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'profiles';

  IF 'status' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('status = %L', v_clean)); END IF;
  IF 'account_status' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('account_status = %L', v_clean)); END IF;
  IF 'is_blocked' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('is_blocked = %L', v_is_blocked)); END IF;
  IF 'blocked' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('blocked = %L', v_is_blocked)); END IF;
  IF 'is_banned' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('is_banned = %L', v_is_blocked)); END IF;
  IF 'banned' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('banned = %L', v_is_blocked)); END IF;
  IF 'is_suspended' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('is_suspended = %L', v_is_suspended)); END IF;
  IF 'suspended' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('suspended = %L', v_is_suspended)); END IF;
  IF 'is_active' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('is_active = %L', v_is_active)); END IF;
  IF 'blocked_at' = ANY(v_cols) THEN
    IF v_is_blocked THEN
      v_sets := array_append(v_sets, 'blocked_at = now()');
    ELSE
      v_sets := array_append(v_sets, 'blocked_at = NULL');
    END IF;
  END IF;

  BEGIN
    EXECUTE format(
      'UPDATE public.profiles SET %s WHERE id::text = trim($1) RETURNING id::text',
      array_to_string(v_sets, ', ')
    )
    INTO v_updated
    USING p_user_id;
  EXCEPTION WHEN check_violation THEN
    v_sets := ARRAY[]::text[];
    IF 'is_blocked' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('is_blocked = %L', v_is_blocked)); END IF;
    IF 'blocked' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('blocked = %L', v_is_blocked)); END IF;
    IF 'is_banned' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('is_banned = %L', v_is_blocked)); END IF;
    IF 'banned' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('banned = %L', v_is_blocked)); END IF;
    IF 'is_suspended' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('is_suspended = %L', v_is_suspended)); END IF;
    IF 'is_active' = ANY(v_cols) THEN v_sets := array_append(v_sets, format('is_active = %L', v_is_active)); END IF;
    EXECUTE format(
      'UPDATE public.profiles SET %s WHERE id::text = trim($1) RETURNING id::text',
      array_to_string(v_sets, ', ')
    )
    INTO v_updated
    USING p_user_id;
  END;

  IF v_updated IS NULL THEN
    RAISE EXCEPTION 'User % not found.', p_user_id;
  END IF;

  RETURN jsonb_build_object('ok', true, 'id', v_updated, 'status', v_clean, 'is_blocked', v_is_blocked);
END;
$$;

CREATE OR REPLACE FUNCTION public.is_current_user_active_unblocked()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row jsonb;
  v_uid text := auth.uid()::text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN true;
  END IF;

  SELECT to_jsonb(u)
  INTO v_row
  FROM public.profiles u
  WHERE u.id::text = v_uid
     OR COALESCE(to_jsonb(u)->>'user_id', '') = v_uid
  LIMIT 1;

  IF v_row IS NULL THEN
    RETURN true;
  END IF;

  IF COALESCE((v_row->>'is_blocked')::boolean, false) = true
     OR COALESCE((v_row->>'blocked')::boolean, false) = true
     OR COALESCE((v_row->>'is_banned')::boolean, false) = true
     OR COALESCE((v_row->>'banned')::boolean, false) = true
     OR COALESCE((v_row->>'is_suspended')::boolean, false) = true
     OR COALESCE((v_row->>'suspended')::boolean, false) = true THEN
    RETURN false;
  END IF;

  IF v_row ? 'is_active' AND COALESCE((v_row->>'is_active')::boolean, true) = false THEN
    RETURN false;
  END IF;

  IF lower(COALESCE(v_row->>'status', v_row->>'account_status', 'active')) IN ('blocked', 'banned', 'suspended', 'deleted') THEN
    RETURN false;
  END IF;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_create_user(
  p_full_name text,
  p_email text,
  p_phone text,
  p_username text DEFAULT NULL,
  p_avatar_url text DEFAULT NULL,
  p_bio text DEFAULT NULL,
  p_status text DEFAULT 'active',
  p_verification_status text DEFAULT 'unverified',
  p_password text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions, information_schema
AS $$
DECLARE
  v_name text := trim(COALESCE(p_full_name, ''));
  v_email text := lower(trim(COALESCE(p_email, '')));
  v_phone text := trim(COALESCE(p_phone, ''));
  v_username text := NULLIF(regexp_replace(lower(trim(COALESCE(p_username, ''))), '^@+', ''), '');
  v_avatar text := NULLIF(trim(COALESCE(p_avatar_url, '')), '');
  v_bio text := NULLIF(trim(COALESCE(p_bio, '')), '');
  v_status text := lower(trim(COALESCE(p_status, 'active')));
  v_verify text := lower(trim(COALESCE(p_verification_status, 'unverified')));
  v_password text := COALESCE(NULLIF(trim(COALESCE(p_password, '')), ''), encode(gen_random_bytes(16), 'hex'));
  v_new_uid uuid := gen_random_uuid();
  v_is_blocked boolean;
  v_is_suspended boolean;
  v_is_active boolean;
  v_is_verified boolean;
  v_cols text[];
  v_ins_cols text[] := ARRAY[]::text[];
  v_ins_vals text[] := ARRAY[]::text[];
  v_upd_sets text[] := ARRAY[]::text[];
  v_dup_exists boolean := false;
  v_norm_phone text := regexp_replace(v_phone, '[^0-9+]', '', 'g');
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF v_name = '' THEN
    RAISE EXCEPTION 'Full name is required.';
  END IF;
  IF v_email = '' OR v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' THEN
    RAISE EXCEPTION 'Please enter a valid email address.';
  END IF;
  IF length(regexp_replace(v_phone, '[^0-9]', '', 'g')) < 7 THEN
    RAISE EXCEPTION 'Please enter a valid phone number.';
  END IF;
  IF v_status NOT IN ('active', 'blocked', 'suspended') THEN
    v_status := 'active';
  END IF;
  IF v_verify NOT IN ('none', 'unverified', 'not_verified', 'pending', 'verified', 'approved', 'rejected', 'revoked') THEN
    v_verify := 'unverified';
  END IF;

  IF EXISTS (SELECT 1 FROM auth.users au WHERE lower(au.email) = v_email) THEN
    RAISE EXCEPTION 'A user with email "%" already exists.', v_email;
  END IF;
  IF EXISTS (
    SELECT 1 FROM auth.users au
    WHERE NULLIF(au.phone, '') IS NOT NULL
      AND regexp_replace(au.phone, '[^0-9+]', '', 'g') = v_norm_phone
  ) THEN
    RAISE EXCEPTION 'A user with phone number "%" already exists.', v_phone;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.profiles u
    WHERE lower(COALESCE(to_jsonb(u)->>'email', to_jsonb(u)->>'email_address', '')) = v_email
  ) INTO v_dup_exists;
  IF v_dup_exists THEN
    RAISE EXCEPTION 'A user profile with email "%" already exists.', v_email;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.profiles u
    WHERE regexp_replace(COALESCE(to_jsonb(u)->>'phone', to_jsonb(u)->>'phone_number', to_jsonb(u)->>'mobile', ''), '[^0-9+]', '', 'g') = v_norm_phone
  ) INTO v_dup_exists;
  IF v_dup_exists THEN
    RAISE EXCEPTION 'A user profile with phone number "%" already exists.', v_phone;
  END IF;

  IF v_username IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.profiles u
      WHERE lower(COALESCE(to_jsonb(u)->>'username', to_jsonb(u)->>'handle', to_jsonb(u)->>'user_name', '')) = v_username
    ) INTO v_dup_exists;
    IF v_dup_exists THEN
      RAISE EXCEPTION 'Username "@%" is already taken.', v_username;
    END IF;
  END IF;

  INSERT INTO auth.users (
    instance_id,
    id,
    aud,
    role,
    email,
    encrypted_password,
    email_confirmed_at,
    phone,
    phone_confirmed_at,
    raw_app_meta_data,
    raw_user_meta_data,
    created_at,
    updated_at,
    confirmation_token,
    recovery_token,
    email_change_token_new,
    email_change
  ) VALUES (
    '00000000-0000-0000-0000-000000000000'::uuid,
    v_new_uid,
    'authenticated',
    'authenticated',
    v_email,
    crypt(v_password, gen_salt('bf')),
    now(),
    NULLIF(v_phone, ''),
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    jsonb_build_object(
      'full_name', v_name,
      'name', v_name,
      'username', COALESCE(v_username, split_part(v_email, '@', 1)),
      'phone', v_phone,
      'avatar_url', COALESCE(v_avatar, '')
    ),
    now(),
    now(),
    '',
    '',
    '',
    ''
  );

  BEGIN
    INSERT INTO auth.identities (
      id,
      user_id,
      identity_data,
      provider,
      provider_id,
      last_sign_in_at,
      created_at,
      updated_at
    ) VALUES (
      gen_random_uuid(),
      v_new_uid,
      jsonb_build_object('sub', v_new_uid::text, 'email', v_email),
      'email',
      v_new_uid::text,
      now(),
      now(),
      now()
    );
  EXCEPTION WHEN others THEN
    NULL;
  END;

  v_is_blocked := (v_status = 'blocked');
  v_is_suspended := (v_status = 'suspended');
  v_is_active := (v_status = 'active');
  v_is_verified := (v_verify = 'verified');

  SELECT array_agg(column_name::text)
  INTO v_cols
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'profiles';

  v_ins_cols := array_append(v_ins_cols, 'id');
  v_ins_vals := array_append(v_ins_vals, format('%L::uuid', v_new_uid));

  IF 'full_name' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'full_name');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_name));
    v_upd_sets := array_append(v_upd_sets, format('full_name = %L', v_name));
  ELSIF 'display_name' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'display_name');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_name));
    v_upd_sets := array_append(v_upd_sets, format('display_name = %L', v_name));
  ELSIF 'name' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'name');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_name));
    v_upd_sets := array_append(v_upd_sets, format('name = %L', v_name));
  END IF;

  IF 'username' = ANY(v_cols) AND v_username IS NOT NULL THEN
    v_ins_cols := array_append(v_ins_cols, 'username');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_username));
    v_upd_sets := array_append(v_upd_sets, format('username = %L', v_username));
  END IF;

  IF 'email' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'email');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_email));
    v_upd_sets := array_append(v_upd_sets, format('email = %L', v_email));
  END IF;

  IF 'phone' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'phone');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_phone));
    v_upd_sets := array_append(v_upd_sets, format('phone = %L', v_phone));
  END IF;

  IF v_avatar IS NOT NULL AND 'avatar_url' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'avatar_url');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_avatar));
    v_upd_sets := array_append(v_upd_sets, format('avatar_url = %L', v_avatar));
  END IF;

  IF v_bio IS NOT NULL AND 'bio' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'bio');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_bio));
    v_upd_sets := array_append(v_upd_sets, format('bio = %L', v_bio));
  END IF;

  IF 'status' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'status');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_status));
    v_upd_sets := array_append(v_upd_sets, format('status = %L', v_status));
  END IF;
  IF 'is_blocked' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'is_blocked');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_is_blocked));
    v_upd_sets := array_append(v_upd_sets, format('is_blocked = %L', v_is_blocked));
  END IF;
  IF 'is_suspended' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'is_suspended');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_is_suspended));
    v_upd_sets := array_append(v_upd_sets, format('is_suspended = %L', v_is_suspended));
  END IF;
  IF 'is_active' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'is_active');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_is_active));
    v_upd_sets := array_append(v_upd_sets, format('is_active = %L', v_is_active));
  END IF;
  IF 'is_verified' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'is_verified');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_is_verified));
    v_upd_sets := array_append(v_upd_sets, format('is_verified = %L', v_is_verified));
  END IF;
  IF 'verification_status' = ANY(v_cols) THEN
    v_ins_cols := array_append(v_ins_cols, 'verification_status');
    v_ins_vals := array_append(v_ins_vals, format('%L', v_verify));
    v_upd_sets := array_append(v_upd_sets, format('verification_status = %L', v_verify));
  END IF;

  BEGIN
    EXECUTE format(
      'INSERT INTO public.profiles (%s) VALUES (%s) ON CONFLICT (id) DO UPDATE SET %s',
      array_to_string(v_ins_cols, ', '),
      array_to_string(v_ins_vals, ', '),
      array_to_string(v_upd_sets, ', ')
    );
  EXCEPTION WHEN check_violation THEN
    EXECUTE format(
      'INSERT INTO public.profiles (%s) VALUES (%s) ON CONFLICT (id) DO UPDATE SET %s',
      array_to_string(array_remove(v_ins_cols, 'verification_status'), ', '),
      array_to_string(
        (SELECT array_agg(val) FROM unnest(v_ins_cols) WITH ORDINALITY c(col, ord)
         JOIN unnest(v_ins_vals) WITH ORDINALITY v(val, vord) ON c.ord = v.vord
         WHERE c.col <> 'verification_status'),
        ', '
      ),
      array_to_string(
        (SELECT array_agg(s) FROM unnest(v_upd_sets) s WHERE s NOT LIKE 'verification_status = %'),
        ', '
      )
    );
  END;

  RETURN jsonb_build_object(
    'ok', true,
    'id', v_new_uid,
    'full_name', v_name,
    'username', v_username,
    'email', v_email,
    'phone', v_phone,
    'avatar_url', v_avatar,
    'status', v_status,
    'verification_status', v_verify
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_user_verification(
  p_user_id text,
  p_status text,
  p_request_id text DEFAULT NULL,
  p_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, information_schema
AS $$
DECLARE
  v_uid text := trim(COALESCE(p_user_id, ''));
  v_raw_state text := lower(trim(COALESCE(p_status, 'unverified')));
  v_state text;
  v_is_verified boolean := false;
  v_cols text[] := ARRAY[]::text[];
  v_vr_cols text[] := ARRAY[]::text[];
  v_status_candidates text[];
  v_cand text;
  v_updated integer := 0;
  v_keep_id text;
  v_vr_tbl text;
  v_vr_candidates text[] := ARRAY[
    'verification_requests',
    'verifications',
    'user_verifications',
    'creator_verifications'
  ];
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;
  IF v_uid = '' THEN
    RAISE EXCEPTION 'User ID is required.';
  END IF;

  IF v_raw_state IN ('verified', 'approved', 'true') THEN
    v_state := 'verified';
    v_is_verified := true;
    v_status_candidates := ARRAY['verified', 'approved'];
  ELSIF v_raw_state = 'pending' THEN
    v_state := 'pending';
    v_status_candidates := ARRAY['pending'];
  ELSIF v_raw_state = 'rejected' THEN
    v_state := 'rejected';
    v_status_candidates := ARRAY['rejected'];
  ELSIF v_raw_state = 'revoked' THEN
    v_state := 'revoked';
    v_status_candidates := ARRAY['revoked', 'unverified', 'none'];
  ELSE
    v_state := 'unverified';
    v_status_candidates := ARRAY['unverified', 'none', 'not_verified', 'revoked'];
  END IF;

  IF to_regclass('public.profiles') IS NOT NULL THEN
    SELECT COALESCE(array_agg(column_name::text), ARRAY[]::text[])
    INTO v_cols
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles';

    IF 'is_verified' = ANY(v_cols) THEN
      UPDATE public.profiles SET is_verified = v_is_verified WHERE id::text = v_uid;
      GET DIAGNOSTICS v_updated = ROW_COUNT;
    END IF;
    IF 'verification_status' = ANY(v_cols) THEN
      FOREACH v_cand IN ARRAY v_status_candidates
      LOOP
        BEGIN
          UPDATE public.profiles SET verification_status = v_cand WHERE id::text = v_uid;
          GET DIAGNOSTICS v_updated = ROW_COUNT;
          EXIT;
        EXCEPTION WHEN check_violation THEN
          CONTINUE;
        END;
      END LOOP;
    END IF;
  END IF;

  FOREACH v_vr_tbl IN ARRAY v_vr_candidates
  LOOP
    IF to_regclass(format('public.%I', v_vr_tbl)) IS NOT NULL THEN
      SELECT COALESCE(array_agg(column_name::text), ARRAY[]::text[])
      INTO v_vr_cols
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = v_vr_tbl;

      IF 'user_id' = ANY(v_vr_cols) AND 'status' = ANY(v_vr_cols) THEN
        v_keep_id := NULLIF(trim(COALESCE(p_request_id, '')), '');
        IF v_keep_id IS NULL AND 'id' = ANY(v_vr_cols) THEN
          EXECUTE format('SELECT id::text FROM public.%I WHERE user_id::text = $1 LIMIT 1', v_vr_tbl)
          INTO v_keep_id USING v_uid;
        END IF;

        FOREACH v_cand IN ARRAY v_status_candidates
        LOOP
          BEGIN
            IF v_keep_id IS NOT NULL AND 'id' = ANY(v_vr_cols) THEN
              EXECUTE format('UPDATE public.%I SET status = $1 WHERE id::text = $2', v_vr_tbl)
              USING v_cand, v_keep_id;
              EXECUTE format('DELETE FROM public.%I WHERE user_id::text = $1 AND id::text <> $2', v_vr_tbl)
              USING v_uid, v_keep_id;
            ELSE
              EXECUTE format('INSERT INTO public.%I (user_id, status) VALUES ($1::uuid, $2)', v_vr_tbl)
              USING v_uid, v_cand;
            END IF;
            EXIT;
          EXCEPTION WHEN check_violation THEN
            CONTINUE;
          WHEN unique_violation THEN
            EXECUTE format('UPDATE public.%I SET status = $1 WHERE user_id::text = $2', v_vr_tbl)
            USING v_cand, v_uid;
            EXIT;
          END;
        END LOOP;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'user_id', v_uid, 'status', v_state, 'is_verified', v_is_verified, 'updated_rows', v_updated);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_get_verification_requests()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rows jsonb := '[]'::jsonb;
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;
  IF to_regclass('public.verification_requests') IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(t)), '[]'::jsonb) INTO v_rows FROM public.verification_requests t;
  END IF;
  RETURN COALESCE(v_rows, '[]'::jsonb);
END;
$$;

DROP FUNCTION IF EXISTS public.admin_delete_user(uuid);
DROP FUNCTION IF EXISTS public.admin_delete_user(text);
CREATE OR REPLACE FUNCTION public.admin_delete_user(p_user_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, information_schema
AS $$
DECLARE
  v_target text := trim(COALESCE(p_user_id, ''));
  v_profile_id text;
  v_auth_uid text;
  v_avatar_url text;
  v_avatar_r2_key text;
  v_video_assets jsonb := '[]'::jsonb;
  v_video_ids text[] := ARRAY[]::text[];
  v_cols text[];
  v_deleted_count integer := 0;
  v_tbl text;
  v_seen text[] := ARRAY[]::text[];
  v_child_tables text[] := ARRAY[
    'user_presence', 'active_users', 'user_sessions', 'online_users', 'presence',
    'verification_requests', 'verifications', 'user_verifications', 'creator_verifications',
    'likes', 'video_likes', 'post_likes', 'comment_likes',
    'followers', 'follows', 'user_follows', 'subscriptions',
    'notifications', 'user_notifications',
    'messages', 'chat_messages', 'direct_messages', 'chats', 'conversations',
    'comments', 'video_comments', 'post_comments'
  ];
  v_uid_cols text[] := ARRAY[
    'user_id', 'profile_id', 'author_id', 'creator_id', 'sender_id', 'recipient_id',
    'receiver_id', 'follower_id', 'following_id', 'followed_id', 'target_user_id', 'actor_id', 'uid'
  ];
  v_vid_cols text[] := ARRAY['video_id', 'post_id', 'reel_id', 'reported_video_id', 'target_video_id'];
  v_col text;
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  IF v_target = '' THEN
    RAISE EXCEPTION 'User ID is required.';
  END IF;

  IF auth.uid() IS NOT NULL AND auth.uid()::text = v_target THEN
    RAISE EXCEPTION 'You cannot delete your own active administrator account.';
  END IF;

  IF to_regclass('public.profiles') IS NOT NULL THEN
    SELECT
      u.id::text,
      COALESCE(NULLIF(to_jsonb(u)->>'user_id', ''), u.id::text),
      NULLIF(COALESCE(
        to_jsonb(u)->>'avatar_url',
        to_jsonb(u)->>'profile_image',
        to_jsonb(u)->>'photo_url',
        to_jsonb(u)->>'avatar',
        to_jsonb(u)->>'image_url',
        ''
      ), ''),
      NULLIF(COALESCE(
        to_jsonb(u)->>'avatar_r2_key',
        to_jsonb(u)->>'avatar_key',
        to_jsonb(u)->>'photo_key',
        ''
      ), '')
    INTO v_profile_id, v_auth_uid, v_avatar_url, v_avatar_r2_key
    FROM public.profiles u
    WHERE u.id::text = v_target
       OR COALESCE(to_jsonb(u)->>'user_id', '') = v_target
    LIMIT 1;
  END IF;

  v_auth_uid := COALESCE(NULLIF(v_auth_uid, ''), v_target);

  IF auth.uid() IS NOT NULL AND auth.uid()::text = v_auth_uid THEN
    RAISE EXCEPTION 'You cannot delete your own active administrator account.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.blade_admins
    WHERE user_id::text = v_target OR user_id::text = v_auth_uid
  ) THEN
    RAISE EXCEPTION 'Cannot delete a BLADE administrator account from User Management. Deactivate or remove their admin role first.';
  END IF;

  IF to_regclass('public.videos') IS NOT NULL THEN
    SELECT
      COALESCE(array_agg(v.id::text), ARRAY[]::text[]),
      COALESCE(jsonb_agg(jsonb_build_object(
        'video_url', COALESCE(to_jsonb(v)->>'video_url', to_jsonb(v)->>'media_url', to_jsonb(v)->>'url', ''),
        'storage_path', COALESCE(to_jsonb(v)->>'storage_path', to_jsonb(v)->>'r2_key', to_jsonb(v)->>'video_key', to_jsonb(v)->>'video_path', to_jsonb(v)->>'file_path', ''),
        'r2_key', COALESCE(to_jsonb(v)->>'r2_key', to_jsonb(v)->>'video_key', to_jsonb(v)->>'object_key', ''),
        'thumbnail_url', COALESCE(to_jsonb(v)->>'thumbnail_url', to_jsonb(v)->>'thumb_url', to_jsonb(v)->>'cover_url', ''),
        'thumbnail_path', COALESCE(to_jsonb(v)->>'thumbnail_path', to_jsonb(v)->>'thumbnail_key', to_jsonb(v)->>'thumb_path', to_jsonb(v)->>'cover_path', ''),
        'thumbnail_key', COALESCE(to_jsonb(v)->>'thumbnail_key', to_jsonb(v)->>'thumb_key', ''),
        'storage_provider', COALESCE(to_jsonb(v)->>'storage_provider', '')
      )), '[]'::jsonb)
    INTO v_video_ids, v_video_assets
    FROM public.videos v
    WHERE v.user_id::text IN (v_target, v_auth_uid);
  END IF;

  IF to_regclass('public.reports') IS NOT NULL THEN
    SELECT array_agg(column_name::text)
    INTO v_cols
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'reports';

    FOREACH v_col IN ARRAY ARRAY['reporter_id', 'reported_user_id', 'target_user_id', 'user_id', 'reported_by', 'offender_id']
    LOOP
      IF v_col = ANY(v_cols) THEN
        BEGIN
          EXECUTE format('UPDATE public.reports SET %I = NULL WHERE %I::text IN ($1, $2)', v_col, v_col)
          USING v_target, v_auth_uid;
        EXCEPTION WHEN not_null_violation OR others THEN
          BEGIN
            EXECUTE format('DELETE FROM public.reports WHERE %I::text IN ($1, $2)', v_col)
            USING v_target, v_auth_uid;
          EXCEPTION WHEN others THEN NULL;
          END;
        END;
      END IF;
    END LOOP;

    IF array_length(v_video_ids, 1) IS NOT NULL THEN
      FOREACH v_col IN ARRAY ARRAY['reported_video_id', 'video_id', 'post_id', 'target_video_id']
      LOOP
        IF v_col = ANY(v_cols) THEN
          BEGIN
            EXECUTE format('UPDATE public.reports SET %I = NULL WHERE %I::text = ANY($1)', v_col, v_col)
            USING v_video_ids;
          EXCEPTION WHEN not_null_violation OR others THEN
            BEGIN
              EXECUTE format('DELETE FROM public.reports WHERE %I::text = ANY($1)', v_col)
              USING v_video_ids;
            EXCEPTION WHEN others THEN NULL;
            END;
          END;
        END IF;
      END LOOP;
    END IF;
  END IF;

  FOREACH v_tbl IN ARRAY v_child_tables
  LOOP
    IF v_tbl = ANY(v_seen) THEN
      CONTINUE;
    END IF;
    v_seen := array_append(v_seen, v_tbl);

    IF to_regclass(format('public.%I', v_tbl)) IS NOT NULL THEN
      SELECT array_agg(column_name::text)
      INTO v_cols
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = v_tbl;

      IF array_length(v_video_ids, 1) IS NOT NULL THEN
        FOREACH v_col IN ARRAY v_vid_cols
        LOOP
          IF v_col = ANY(v_cols) THEN
            BEGIN
              EXECUTE format('DELETE FROM public.%I WHERE %I::text = ANY($1)', v_tbl, v_col)
              USING v_video_ids;
            EXCEPTION WHEN others THEN NULL;
            END;
          END IF;
        END LOOP;
      END IF;

      FOREACH v_col IN ARRAY v_uid_cols
      LOOP
        IF v_col = ANY(v_cols) THEN
          BEGIN
            EXECUTE format('DELETE FROM public.%I WHERE %I::text IN ($1, $2)', v_tbl, v_col)
            USING v_target, v_auth_uid;
          EXCEPTION WHEN others THEN NULL;
          END;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  IF to_regclass('public.videos') IS NOT NULL THEN
    DELETE FROM public.videos WHERE user_id::text IN (v_target, v_auth_uid);
  END IF;

  IF to_regclass('public.profiles') IS NOT NULL THEN
    DELETE FROM public.profiles u
    WHERE u.id::text = v_target
       OR COALESCE(to_jsonb(u)->>'user_id', '') IN (v_target, v_auth_uid);
    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;
  END IF;

  BEGIN
    DELETE FROM auth.sessions WHERE user_id::text IN (v_target, v_auth_uid);
  EXCEPTION WHEN others THEN NULL;
  END;
  BEGIN
    DELETE FROM auth.refresh_tokens WHERE user_id::text IN (v_target, v_auth_uid);
  EXCEPTION WHEN others THEN NULL;
  END;
  BEGIN
    DELETE FROM auth.identities WHERE user_id::text IN (v_target, v_auth_uid);
  EXCEPTION WHEN others THEN NULL;
  END;
  BEGIN
    DELETE FROM auth.users WHERE id::text IN (v_target, v_auth_uid);
    IF v_deleted_count = 0 THEN
      GET DIAGNOSTICS v_deleted_count = ROW_COUNT;
    END IF;
  EXCEPTION WHEN others THEN NULL;
  END;

  IF v_deleted_count = 0 AND v_profile_id IS NULL THEN
    RAISE EXCEPTION 'User % not found.', p_user_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'deleted_user_id', COALESCE(v_profile_id, v_target),
    'auth_user_id', v_auth_uid,
    'deleted_videos', COALESCE(array_length(v_video_ids, 1), 0),
    'avatar_url', v_avatar_url,
    'avatar_r2_key', v_avatar_r2_key,
    'video_assets', COALESCE(v_video_assets, '[]'::jsonb)
  );
END;
$$;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_presence ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "blade_admin_full_user_presence" ON public.user_presence;
CREATE POLICY "blade_admin_full_user_presence"
  ON public.user_presence FOR ALL TO authenticated
  USING (public.is_blade_admin())
  WITH CHECK (public.is_blade_admin());

DROP POLICY IF EXISTS "blade_user_own_user_presence" ON public.user_presence;
CREATE POLICY "blade_user_own_user_presence"
  ON public.user_presence FOR ALL TO authenticated
  USING (auth.uid() = user_id OR auth.uid()::text = id::text)
  WITH CHECK (auth.uid() = user_id OR auth.uid()::text = id::text);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'profiles' AND cmd IN ('SELECT', 'ALL') AND permissive = 'PERMISSIVE'
  ) THEN
    EXECUTE 'CREATE POLICY "blade_public_read_profiles" ON public.profiles FOR SELECT TO anon, authenticated USING (true)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'videos' AND cmd IN ('SELECT', 'ALL') AND permissive = 'PERMISSIVE'
  ) THEN
    EXECUTE 'CREATE POLICY "blade_public_read_videos" ON public.videos FOR SELECT TO anon, authenticated USING (true)';
  END IF;
END $$;

DROP POLICY IF EXISTS "blade_admin_full_profiles" ON public.profiles;
CREATE POLICY "blade_admin_full_profiles"
  ON public.profiles FOR ALL TO authenticated
  USING (public.is_blade_admin())
  WITH CHECK (public.is_blade_admin());

DROP POLICY IF EXISTS "blade_restrict_blocked_user_profile_update" ON public.profiles;
CREATE POLICY "blade_restrict_blocked_user_profile_update"
  ON public.profiles AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (public.is_blade_admin() OR public.is_current_user_active_unblocked())
  WITH CHECK (public.is_blade_admin() OR public.is_current_user_active_unblocked());

DROP POLICY IF EXISTS "blade_admin_full_videos" ON public.videos;
CREATE POLICY "blade_admin_full_videos"
  ON public.videos FOR ALL TO authenticated
  USING (public.is_blade_admin())
  WITH CHECK (public.is_blade_admin());

DROP POLICY IF EXISTS "blade_restrict_blocked_hidden_videos" ON public.videos;
CREATE POLICY "blade_restrict_blocked_hidden_videos"
  ON public.videos AS RESTRICTIVE FOR SELECT TO anon, authenticated
  USING (
    public.is_blade_admin()
    OR public.is_video_publicly_visible(to_jsonb(videos))
  );

DROP POLICY IF EXISTS "blade_restrict_blocked_user_video_write" ON public.videos;
CREATE POLICY "blade_restrict_blocked_user_video_write"
  ON public.videos AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (public.is_blade_admin() OR public.is_current_user_active_unblocked());

DROP POLICY IF EXISTS "blade_restrict_blocked_user_video_update" ON public.videos;
CREATE POLICY "blade_restrict_blocked_user_video_update"
  ON public.videos AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (public.is_blade_admin() OR public.is_current_user_active_unblocked())
  WITH CHECK (public.is_blade_admin() OR public.is_current_user_active_unblocked());

DROP POLICY IF EXISTS "blade_restrict_blocked_user_video_delete" ON public.videos;
CREATE POLICY "blade_restrict_blocked_user_video_delete"
  ON public.videos AS RESTRICTIVE FOR DELETE TO authenticated
  USING (public.is_blade_admin() OR public.is_current_user_active_unblocked());

DO $$
DECLARE
  v_rec record;
BEGIN
  FOR v_rec IN
    SELECT DISTINCT v.view_name
    FROM information_schema.view_table_usage v
    WHERE v.view_schema = 'public'
      AND v.table_schema = 'public'
      AND v.table_name IN ('videos', 'profiles')
  LOOP
    BEGIN
      EXECUTE format('ALTER VIEW public.%I SET (security_invoker = true)', v_rec.view_name);
    EXCEPTION WHEN others THEN
      NULL;
    END;
  END LOOP;
END $$;

ALTER TABLE public.profiles REPLICA IDENTITY FULL;
ALTER TABLE public.videos REPLICA IDENTITY FULL;
ALTER TABLE public.user_presence REPLICA IDENTITY FULL;

DO $$
DECLARE
  t text;
  rt_tables text[] := ARRAY['profiles', 'videos', 'blade_admins', 'user_presence', 'active_users', 'user_sessions', 'online_users', 'presence'];
BEGIN
  FOREACH t IN ARRAY rt_tables
  LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      BEGIN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
      EXCEPTION WHEN duplicate_object OR feature_not_supported OR object_not_in_prerequisite_state THEN
        NULL;
      END;
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  t text;
  admin_tables text[] := ARRAY[
    'profiles', 'videos', 'user_presence', 'blade_settings', 'moderation_scan_history', 'auto_scanner_runs',
    'verification_requests', 'verifications', 'user_verifications', 'creator_verifications',
    'categories', 'comments', 'reports'
  ];
BEGIN
  FOREACH t IN ARRAY admin_tables
  LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO authenticated', t);
      IF t IN ('verification_requests', 'verifications', 'user_verifications', 'creator_verifications') THEN
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS "blade_admin_full_%s" ON public.%I', t, t);
        EXECUTE format(
          'CREATE POLICY "blade_admin_full_%s" ON public.%I FOR ALL TO authenticated USING (public.is_blade_admin()) WITH CHECK (public.is_blade_admin())',
          t, t
        );
      END IF;
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.get_blade_storage_monitoring()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, storage, auth, pg_catalog
AS $$
DECLARE
  v_db_name text := current_database();
  v_db_bytes bigint := 0;
  v_top_tables jsonb := '[]'::jsonb;
  v_storage_bytes bigint := 0;
  v_storage_files bigint := 0;
  v_storage_images bigint := 0;
  v_storage_videos bigint := 0;
  v_storage_other bigint := 0;
  v_storage_buckets jsonb := '[]'::jsonb;
  v_mau_count bigint := NULL;
  v_today_key text := to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD');
  v_month_start timestamptz := date_trunc('month', now() AT TIME ZONE 'utc');
  v_history_raw jsonb := '[]'::jsonb;
  v_history jsonb := '[]'::jsonb;
  v_first_bytes bigint := NULL;
  v_first_date text := NULL;
  v_db_growth_bytes bigint := NULL;
  v_db_growth_period text := NULL;
BEGIN
  IF NOT public.is_blade_admin() THEN
    RAISE EXCEPTION 'Admin privileges required.';
  END IF;

  SELECT pg_catalog.pg_database_size(current_database())
  INTO v_db_bytes;

  BEGIN
    SELECT COALESCE(value, '[]'::jsonb)
    INTO v_history_raw
    FROM public.blade_settings
    WHERE key = 'db_size_history'
    LIMIT 1;

    IF jsonb_typeof(v_history_raw) IS DISTINCT FROM 'array' THEN
      v_history_raw := '[]'::jsonb;
    END IF;

    SELECT COALESCE((
      SELECT jsonb_agg(jsonb_build_object('date', d, 'used_bytes', b) ORDER BY d ASC)
      FROM (
        SELECT d, b
        FROM (
          SELECT (elem->>'date') AS d, (elem->>'used_bytes')::bigint AS b
          FROM jsonb_array_elements(v_history_raw) AS elem
          WHERE (elem->>'date') IS NOT NULL
            AND (elem->>'date') <> v_today_key
            AND (elem->>'used_bytes') ~ '^\d+$'
          UNION ALL
          SELECT v_today_key AS d, v_db_bytes AS b
        ) combined
        ORDER BY d DESC
        LIMIT 60
      ) trimmed
    ), '[]'::jsonb)
    INTO v_history;

    INSERT INTO public.blade_settings (key, value, updated_at)
    VALUES ('db_size_history', v_history, now())
    ON CONFLICT (key) DO UPDATE
      SET value = EXCLUDED.value,
          updated_at = now();

    IF jsonb_array_length(v_history) >= 2 THEN
      v_first_date := v_history->0->>'date';
      v_first_bytes := (v_history->0->>'used_bytes')::bigint;
      v_db_growth_bytes := v_db_bytes - v_first_bytes;
      v_db_growth_period := format('Since %s', v_first_date);
    END IF;
  EXCEPTION WHEN others THEN
    v_history := '[]'::jsonb;
    v_db_growth_bytes := NULL;
    v_db_growth_period := NULL;
  END;

  SELECT COALESCE((
    SELECT jsonb_agg(row_data)
    FROM (
      SELECT jsonb_build_object(
        'table_name', c.relname,
        'row_estimate', GREATEST(c.reltuples::bigint, 0),
        'total_bytes', pg_catalog.pg_total_relation_size(c.oid),
        'table_bytes', pg_catalog.pg_relation_size(c.oid),
        'index_bytes', pg_catalog.pg_indexes_size(c.oid)
      ) AS row_data
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
      ORDER BY pg_catalog.pg_total_relation_size(c.oid) DESC
      LIMIT 12
    ) t
  ), '[]'::jsonb)
  INTO v_top_tables;

  BEGIN
    SELECT
      COALESCE(SUM((o.metadata->>'size')::bigint), 0),
      COUNT(o.id),
      COUNT(o.id) FILTER (
        WHERE lower(coalesce(o.metadata->>'mimetype', '')) LIKE 'image/%'
           OR lower(o.name) ~ '\.(jpg|jpeg|png|webp|gif|avif|heic|heif|svg|bmp)$'
      ),
      COUNT(o.id) FILTER (
        WHERE lower(coalesce(o.metadata->>'mimetype', '')) LIKE 'video/%'
           OR lower(o.name) ~ '\.(mp4|m4v|mov|webm|mkv|3gp|avi|mpeg|mpg|ogv)$'
      )
    INTO v_storage_bytes, v_storage_files, v_storage_images, v_storage_videos
    FROM storage.objects o;

    v_storage_other := GREATEST(0::bigint, COALESCE(v_storage_files, 0) - COALESCE(v_storage_images, 0) - COALESCE(v_storage_videos, 0));

    SELECT COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'name', b.id,
        'is_public', b.public,
        'file_count', COALESCE(agg.cnt, 0),
        'bytes_used', COALESCE(agg.sz, 0)
      ) ORDER BY COALESCE(agg.sz, 0) DESC, b.id ASC)
      FROM storage.buckets b
      LEFT JOIN (
        SELECT bucket_id, COUNT(*) AS cnt, COALESCE(SUM((metadata->>'size')::bigint), 0) AS sz
        FROM storage.objects
        GROUP BY bucket_id
      ) agg ON agg.bucket_id = b.id
    ), '[]'::jsonb)
    INTO v_storage_buckets;
  EXCEPTION WHEN others THEN
    v_storage_bytes := NULL;
    v_storage_files := NULL;
    v_storage_images := NULL;
    v_storage_videos := NULL;
    v_storage_other := NULL;
    v_storage_buckets := '[]'::jsonb;
  END;

  BEGIN
    SELECT COUNT(DISTINCT active_uid)
    INTO v_mau_count
    FROM (
      SELECT id AS active_uid
      FROM auth.users
      WHERE last_sign_in_at >= v_month_start
      UNION
      SELECT user_id AS active_uid
      FROM auth.sessions
      WHERE COALESCE(updated_at, refreshed_at, created_at) >= v_month_start
    ) u;
  EXCEPTION WHEN others THEN
    v_mau_count := NULL;
  END;

  RETURN jsonb_build_object(
    'database_name', v_db_name,
    'db_used_bytes', v_db_bytes,
    'db_growth_bytes', v_db_growth_bytes,
    'db_growth_period', v_db_growth_period,
    'db_history', v_history,
    'top_tables', v_top_tables,
    'storage_used_bytes', v_storage_bytes,
    'storage_file_count', v_storage_files,
    'storage_image_count', v_storage_images,
    'storage_video_count', v_storage_videos,
    'storage_other_count', v_storage_other,
    'storage_buckets', v_storage_buckets,
    'monthly_active_users', v_mau_count,
    'measured_at', now()
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_blade_migration_version() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_user_verification(text, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_verification_requests() TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_delete_user(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_video_adult_flag(text, boolean, text, text, numeric, timestamptz) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_record_moderation_result(text, text, boolean, numeric, text, text, text, text, integer, boolean, boolean, jsonb, timestamptz, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.worker_claim_unscanned_videos(integer, text, integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.worker_mark_video_scan_failed(text, text, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_auto_scanner_runs(integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_unblock_approve_video(text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_moderation_history(integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_hard_delete_video(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_blade_storage_monitoring() TO authenticated;

COMMIT;
