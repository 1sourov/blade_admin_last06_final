import type { NextFunction, Request, Response } from 'express';

export function resolveSupabaseAuthTarget(req: Request): { url: string; apiKey: string } {
  const envUrl = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const envKey = (
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ''
  ).trim();

  if (envUrl && envKey) {
    return { url: envUrl, apiKey: envKey };
  }

  const headerUrl = String(req.header('x-supabase-url') ?? '')
    .trim()
    .replace(/\/+$/, '');
  const headerKey = String(req.header('x-supabase-apikey') ?? '').trim();

  if (!headerUrl || !headerKey) {
    throw new Error('Supabase URL and Publishable Key are required for admin verification.');
  }

  let parsed: URL;
  try {
    parsed = new URL(headerUrl);
  } catch {
    throw new Error('Invalid Supabase project URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Invalid Supabase URL protocol.');
  }
  if (headerKey.startsWith('sb_secret_')) {
    throw new Error('Secret API keys are forbidden in admin client headers.');
  }

  return { url: headerUrl, apiKey: headerKey };
}

export async function requireBladeAdmin(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.header('authorization') ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      res.status(401).json({ error: 'Missing administrator Bearer token.' });
      return;
    }

    const { url: supabaseUrl, apiKey } = resolveSupabaseAuthTarget(req);
    res.locals.supabaseUrl = supabaseUrl;
    res.locals.supabaseApiKey = apiKey;
    res.locals.adminToken = token;

    const commonHeaders = {
      apikey: apiKey,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: commonHeaders,
    });
    if (!userRes.ok) {
      res.status(401).json({ error: 'Invalid or expired Supabase session.' });
      return;
    }
    const authUser = (await userRes.json().catch(() => null)) as { id?: string } | null;
    if (!authUser?.id) {
      res.status(401).json({ error: 'Unable to verify authenticated user identity.' });
      return;
    }
    res.locals.adminUserId = authUser.id;

    const verifyRpc = await fetch(`${supabaseUrl}/rest/v1/rpc/verify_current_blade_admin`, {
      method: 'POST',
      headers: commonHeaders,
      body: '{}',
    });

    if (verifyRpc.ok) {
      const payload = (await verifyRpc.json().catch(() => null)) as { authorized?: boolean } | null;
      if (payload?.authorized === true) {
        next();
        return;
      }
      res
        .status(403)
        .json({ error: 'Unauthorized: Active BLADE administrator privileges required.' });
      return;
    }

    // Fallback check against blade_admins if verify_current_blade_admin RPC hasn't been deployed yet
    const tableCheck = await fetch(
      `${supabaseUrl}/rest/v1/blade_admins?select=id,is_active,role&user_id=eq.${encodeURIComponent(
        authUser.id
      )}&is_active=eq.true&limit=1`,
      { method: 'GET', headers: commonHeaders }
    );
    if (tableCheck.ok) {
      const rows = (await tableCheck.json().catch(() => [])) as unknown[];
      if (Array.isArray(rows) && rows.length > 0) {
        next();
        return;
      }
    }

    res
      .status(403)
      .json({ error: 'Unauthorized: Account does not have BLADE administrator privileges.' });
  } catch (err) {
    res.status(401).json({
      error: err instanceof Error ? err.message : 'Administrator verification failed.',
    });
  }
}
