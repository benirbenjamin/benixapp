import crypto from 'crypto';
import { query } from './db/db';
import { verifyToken, authenticateToken, requireAdminRole, AuthenticatedRequest } from './auth/auth';

let schemaReady = false;

async function ensureNotificationCenterSchema(): Promise<void> {
  if (schemaReady) return;
  await query(`
    CREATE TABLE IF NOT EXISTS notification_center (
      id VARCHAR(255) PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      message TEXT NOT NULL,
      action_url TEXT,
      target_type VARCHAR(20) DEFAULT 'all',
      target_user_ids JSONB,
      is_active BOOLEAN DEFAULT true,
      start_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP WITH TIME ZONE,
      auto_close BOOLEAN DEFAULT false,
      auto_close_seconds INT DEFAULT 8,
      show_frequency_per_day INT DEFAULT 3,
      created_by VARCHAR(255),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => {});
  await query(`
    CREATE TABLE IF NOT EXISTS notification_center_views (
      id VARCHAR(255) PRIMARY KEY,
      notification_id VARCHAR(255) NOT NULL,
      viewer_user_id VARCHAR(255),
      viewer_name VARCHAR(255),
      viewer_email VARCHAR(255),
      visitor_id VARCHAR(255),
      is_authenticated BOOLEAN DEFAULT false,
      ip_address VARCHAR(255),
      location TEXT,
      user_agent TEXT,
      viewed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => {});
  await query(`
    CREATE TABLE IF NOT EXISTS notification_center_viewer_state (
      id VARCHAR(255) PRIMARY KEY,
      notification_id VARCHAR(255) NOT NULL,
      viewer_key VARCHAR(255) NOT NULL,
      viewer_user_id VARCHAR(255),
      day VARCHAR(10),
      shows_today INT DEFAULT 0,
      last_shown_at TIMESTAMP WITH TIME ZONE,
      next_show_at TIMESTAMP WITH TIME ZONE,
      dismissed_forever BOOLEAN DEFAULT false,
      dismissed_at TIMESTAMP WITH TIME ZONE,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(notification_id, viewer_key)
    )
  `).catch(() => {});
  await query('CREATE INDEX IF NOT EXISTS idx_ncenter_active ON notification_center(is_active, expires_at)').catch(() => {});
  await query('CREATE INDEX IF NOT EXISTS idx_ncenter_views_notif ON notification_center_views(notification_id, viewed_at DESC)').catch(() => {});
  await query('CREATE INDEX IF NOT EXISTS idx_ncenter_state_notif ON notification_center_viewer_state(notification_id)').catch(() => {});
  schemaReady = true;
}

function getClientIp(req: any): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req.ip || req.socket?.remoteAddress || '').trim();
}

function getLocation(req: any, timezone?: string): string {
  const city = req.headers['x-vercel-ip-city'];
  const region = req.headers['x-vercel-ip-region'];
  const country = req.headers['x-vercel-ip-country'];
  const parts = [city, region, country]
    .filter(Boolean)
    .map((v: any) => {
      try {
        return decodeURIComponent(String(v));
      } catch {
        return String(v);
      }
    });
  if (parts.length) return parts.join(', ');
  if (timezone) return String(timezone);
  return 'Unknown location';
}

function parseTargets(raw: any): string[] {
  if (Array.isArray(raw)) return raw.map((v) => String(v).trim()).filter(Boolean);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((v) => String(v).trim()).filter(Boolean);
    } catch {}
  }
  return [];
}

async function resolveViewer(req: any): Promise<{
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  visitorId: string | null;
  viewerKey: string;
  isAuthenticated: boolean;
}> {
  let userId: string | null = null;
  let userName: string | null = null;
  let userEmail: string | null = null;
  const authHeader = req.headers?.authorization;
  if (authHeader && String(authHeader).startsWith('Bearer ')) {
    const decoded = verifyToken(String(authHeader).substring(7));
    if (decoded?.id) {
      userId = String(decoded.id);
      const uRes = await query('SELECT name, channel_name, email FROM core_users WHERE id = $1 LIMIT 1', [userId]).catch(() => ({ rows: [] as any[] }));
      const u = uRes.rows?.[0];
      userName = u?.channel_name || u?.name || decoded.email?.split('@')[0] || 'Member';
      userEmail = u?.email || decoded.email || null;
    }
  }
  const visitorIdRaw =
    req.body?.visitor_id ||
    req.body?.visitorId ||
    req.query?.visitor_id ||
    req.query?.visitorId ||
    req.headers['x-visitor-id'] ||
    null;
  const visitorId = visitorIdRaw ? String(visitorIdRaw).trim().slice(0, 120) : null;
  const fallbackGuest = 'guest_' + crypto.createHash('sha1').update(`${getClientIp(req)}|${req.headers['user-agent'] || ''}`).digest('hex').slice(0, 16);
  const viewerKey = userId ? `user:${userId}` : `guest:${visitorId || fallbackGuest}`;
  return { userId, userName, userEmail, visitorId: viewerIdOrFallback(visitorId, fallbackGuest), viewerKey, isAuthenticated: Boolean(userId) };
}

function viewerIdOrFallback(visitorId: string | null, fallback: string): string {
  return visitorId || fallback;
}

export function registerNotificationCenterRoutes(app: any): void {
  // Public/personal: fetch an active notification if this viewer is due to see one.
  app.get('/api/notifications/center/active', async (req: any, res: any) => {
    try {
      await ensureNotificationCenterSchema();
      const viewer = await resolveViewer(req);
      const timezone = String(req.query?.timezone || req.body?.timezone || '').trim() || undefined;
      const today = new Date().toISOString().slice(0, 10);
      const now = new Date();

      const notifsRes = await query(
        `SELECT * FROM notification_center
         WHERE COALESCE(is_active, true) = true
           AND COALESCE(start_at, created_at) <= NOW()
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY created_at DESC
         LIMIT 25`
      ).catch(() => ({ rows: [] as any[] }));

      for (const n of notifsRes.rows) {
        if (n.target_type === 'selected') {
          const targets = parseTargets(n.target_user_ids);
          const matches = Boolean(
            (viewer.userId && targets.includes(viewer.userId)) ||
            (viewer.userEmail && targets.some((t) => t.toLowerCase() === String(viewer.userEmail).toLowerCase()))
          );
          if (!matches) continue;
        }

        const stateRes = await query(
          'SELECT * FROM notification_center_viewer_state WHERE notification_id = $1 AND viewer_key = $2 LIMIT 1',
          [n.id, viewer.viewerKey]
        ).catch(() => ({ rows: [] as any[] }));
        let state = stateRes.rows?.[0];

        if (state?.dismissed_forever) continue;

        if (!state) {
          const stateId = 'ncs_' + crypto.randomUUID();
          const created = await query(
            `INSERT INTO notification_center_viewer_state
               (id, notification_id, viewer_key, viewer_user_id, day, shows_today, updated_at)
             VALUES ($1, $2, $3, $4, $5, 0, NOW())
             ON CONFLICT (notification_id, viewer_key) DO UPDATE SET
               viewer_user_id = COALESCE(EXCLUDED.viewer_user_id, notification_center_viewer_state.viewer_user_id)
             RETURNING *`,
            [stateId, n.id, viewer.viewerKey, viewer.userId, today]
          ).catch(() => ({ rows: [] as any[] }));
          state = created.rows?.[0];
          if (!state) continue;
        }

        if (state.day !== today) {
          await query(
            'UPDATE notification_center_viewer_state SET day = $1, shows_today = 0, next_show_at = NULL, updated_at = NOW() WHERE id = $2',
            [today, state.id]
          ).catch(() => {});
          state.day = today;
          state.shows_today = 0;
          state.next_show_at = null;
        }

        const freq = Math.max(1, Number(n.show_frequency_per_day) || 3);
        const showsToday = Number(state.shows_today) || 0;
        if (showsToday >= freq) continue;

        const nextShowAt = state.next_show_at ? new Date(state.next_show_at) : null;
        const dueNow = showsToday === 0 || (nextShowAt && nextShowAt.getTime() <= now.getTime());
        if (!dueNow) continue;

        const nextCount = showsToday + 1;
        let nextAt: Date | null = null;
        if (nextCount < freq) {
          const randMinutes = 90 + Math.floor(Math.random() * 300); // 1.5h - 6.5h
          let candidate = new Date(now.getTime() + randMinutes * 60000);
          const expires = n.expires_at ? new Date(n.expires_at) : null;
          if (expires && candidate.getTime() >= expires.getTime()) {
            candidate = new Date(expires.getTime() - 60000);
          }
          if (candidate.getTime() > now.getTime() + 15000) nextAt = candidate;
        }

        await query(
          `UPDATE notification_center_viewer_state
           SET day = $1, viewer_user_id = COALESCE($2, viewer_user_id),
               shows_today = $3, last_shown_at = NOW(), next_show_at = $4, updated_at = NOW()
           WHERE id = $5`,
          [today, viewer.userId, nextCount, nextAt, state.id]
        ).catch(() => {});

        await query(
          `INSERT INTO notification_center_views
             (id, notification_id, viewer_user_id, viewer_name, viewer_email, visitor_id, is_authenticated, ip_address, location, user_agent)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            'ncv_' + crypto.randomUUID(),
            n.id,
            viewer.userId,
            viewer.userName,
            viewer.userEmail,
            viewer.visitorId,
            viewer.isAuthenticated,
            getClientIp(req),
            getLocation(req, timezone),
            String(req.headers['user-agent'] || '').slice(0, 500)
          ]
        ).catch(() => {});

        const nextCheckSeconds = nextAt
          ? Math.max(30, Math.min(3600, Math.round((nextAt.getTime() - now.getTime()) / 1000)))
          : 300;

        return res.json({
          success: true,
          notification: {
            id: n.id,
            title: n.title,
            message: n.message,
            action_url: n.action_url || null,
            auto_close: Boolean(n.auto_close),
            auto_close_seconds: Number(n.auto_close_seconds) || 8,
            expires_at: n.expires_at,
            show_frequency_per_day: freq
          },
          next_check_seconds: nextCheckSeconds
        });
      }

      return res.json({ success: true, notification: null, next_check_seconds: 300 });
    } catch (err: any) {
      return res.json({ success: false, notification: null, next_check_seconds: 300, error: err.message });
    }
  });

  app.post('/api/notifications/center/:id/dismiss', async (req: any, res: any) => {
    try {
      await ensureNotificationCenterSchema();
      const notificationId = String(req.params.id);
      const viewer = await resolveViewer(req);
      const today = new Date().toISOString().slice(0, 10);
      await query(
        `INSERT INTO notification_center_viewer_state
           (id, notification_id, viewer_key, viewer_user_id, day, shows_today, dismissed_forever, dismissed_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 0, true, NOW(), NOW())
         ON CONFLICT (notification_id, viewer_key) DO UPDATE SET
           viewer_user_id = COALESCE(EXCLUDED.viewer_user_id, notification_center_viewer_state.viewer_user_id),
           dismissed_forever = true,
           dismissed_at = NOW(),
           updated_at = NOW()`,
        ['ncs_' + crypto.randomUUID(), notificationId, viewer.viewerKey, viewer.userId, today]
      );
      return res.json({ success: true, message: "Notification dismissed. It won't be shown again." });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ---------------- Admin Management & Analytics ---------------- //

  app.get('/api/admin/notifications/center', authenticateToken, requireAdminRole, async (_req: AuthenticatedRequest, res: any) => {
    try {
      await ensureNotificationCenterSchema();
      const list = await query(`
        SELECT n.*,
          COALESCE(v.total_views, 0) as total_views,
          COALESCE(v.unique_viewers, 0) as unique_viewers,
          COALESCE(v.logged_in_views, 0) as logged_in_views,
          COALESCE(v.guest_views, 0) as guest_views,
          COALESCE(d.dismissals, 0) as dismissals
        FROM notification_center n
        LEFT JOIN (
          SELECT notification_id,
            COUNT(*) as total_views,
            COUNT(DISTINCT COALESCE(viewer_user_id, visitor_id, ip_address)) as unique_viewers,
            COUNT(*) FILTER (WHERE is_authenticated = true) as logged_in_views,
            COUNT(*) FILTER (WHERE COALESCE(is_authenticated, false) = false) as guest_views
          FROM notification_center_views
          GROUP BY notification_id
        ) v ON v.notification_id = n.id
        LEFT JOIN (
          SELECT notification_id, COUNT(*) as dismissals
          FROM notification_center_viewer_state
          WHERE dismissed_forever = true
          GROUP BY notification_id
        ) d ON d.notification_id = n.id
        ORDER BY n.created_at DESC
        LIMIT 100
      `);
      const now = Date.now();
      const notifications = list.rows.map((n: any) => {
        const active = Boolean(n.is_active) && new Date(n.start_at || n.created_at).getTime() <= now && (!n.expires_at || new Date(n.expires_at).getTime() > now);
        return {
          ...n,
          target_user_ids: parseTargets(n.target_user_ids),
          is_currently_active: active,
          total_views: Number(n.total_views) || 0,
          unique_viewers: Number(n.unique_viewers) || 0,
          logged_in_views: Number(n.logged_in_views) || 0,
          guest_views: Number(n.guest_views) || 0,
          dismissals: Number(n.dismissals) || 0
        };
      });
      return res.json({ success: true, notifications });
    } catch (err: any) {
      return res.status(500).json({ success: false, notifications: [], error: err.message });
    }
  });

  app.post('/api/admin/notifications/center', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res: any) => {
    try {
      await ensureNotificationCenterSchema();
      const {
        title,
        message,
        action_url,
        target_type = 'all',
        target_user_ids = [],
        duration_hours,
        expires_at,
        auto_close = false,
        auto_close_seconds = 8,
        show_frequency_per_day = 3
      } = req.body || {};

      if (!title || !String(title).trim()) return res.status(400).json({ success: false, error: 'Notification title is required.' });
      if (!message || !String(message).trim()) return res.status(400).json({ success: false, error: 'Notification message is required.' });

      const targetType = target_type === 'selected' ? 'selected' : 'all';
      const targets = Array.isArray(target_user_ids)
        ? target_user_ids.map((v: any) => String(v).trim()).filter(Boolean)
        : [];
      if (targetType === 'selected' && targets.length === 0) {
        return res.status(400).json({ success: false, error: 'Choose at least one user for a targeted notification.' });
      }

      let finalExpires: Date | null = null;
      if (expires_at) {
        const d = new Date(expires_at);
        if (isNaN(d.getTime())) return res.status(400).json({ success: false, error: 'Invalid expiry date.' });
        finalExpires = d;
      } else {
        const hours = Math.max(0.1, Number(duration_hours) || 24);
        finalExpires = new Date(Date.now() + hours * 3600000);
      }

      const id = 'ncenter_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
      const inserted = await query(
        `INSERT INTO notification_center
           (id, title, message, action_url, target_type, target_user_ids, is_active, start_at, expires_at,
            auto_close, auto_close_seconds, show_frequency_per_day, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, true, NOW(), $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          id,
          String(title).trim(),
          String(message).trim(),
          action_url ? String(action_url).trim() : null,
          targetType,
          JSON.stringify(targets),
          finalExpires,
          Boolean(auto_close),
          Math.max(1, Math.min(600, Number(auto_close_seconds) || 8)),
          Math.max(1, Math.min(20, Number(show_frequency_per_day) || 3)),
          req.user?.id || null
        ]
      );
      return res.status(201).json({ success: true, notification: inserted.rows[0] });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.patch('/api/admin/notifications/center/:id', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res: any) => {
    try {
      await ensureNotificationCenterSchema();
      const id = String(req.params.id);
      const { is_active, title, message, action_url, auto_close, auto_close_seconds, show_frequency_per_day, duration_hours, expires_at } = req.body || {};
      const existingRes = await query('SELECT * FROM notification_center WHERE id = $1 LIMIT 1', [id]);
      if (!existingRes.rowCount) return res.status(404).json({ success: false, error: 'Notification not found.' });
      const existing = existingRes.rows[0];

      let finalExpires = existing.expires_at;
      if (expires_at !== undefined) {
        const d = new Date(expires_at);
        if (isNaN(d.getTime())) return res.status(400).json({ success: false, error: 'Invalid expiry date.' });
        finalExpires = d;
      } else if (duration_hours !== undefined) {
        finalExpires = new Date(Date.now() + Math.max(0.1, Number(duration_hours) || 24) * 3600000);
      }

      const updated = await query(
        `UPDATE notification_center SET
           is_active = COALESCE($1, is_active),
           title = COALESCE($2, title),
           message = COALESCE($3, message),
           action_url = COALESCE($4, action_url),
           auto_close = COALESCE($5, auto_close),
           auto_close_seconds = COALESCE($6, auto_close_seconds),
           show_frequency_per_day = COALESCE($7, show_frequency_per_day),
           expires_at = $8,
           updated_at = NOW()
         WHERE id = $9
         RETURNING *`,
        [
          is_active !== undefined ? Boolean(is_active) : null,
          title !== undefined ? String(title).trim() : null,
          message !== undefined ? String(message).trim() : null,
          action_url !== undefined ? (action_url ? String(action_url).trim() : null) : null,
          auto_close !== undefined ? Boolean(auto_close) : null,
          auto_close_seconds !== undefined ? Math.max(1, Math.min(600, Number(auto_close_seconds) || 8)) : null,
          show_frequency_per_day !== undefined ? Math.max(1, Math.min(20, Number(show_frequency_per_day) || 3)) : null,
          finalExpires,
          id
        ]
      );
      return res.json({ success: true, notification: updated.rows[0] });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.delete('/api/admin/notifications/center/:id', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res: any) => {
    try {
      await ensureNotificationCenterSchema();
      const id = String(req.params.id);
      await query('DELETE FROM notification_center_views WHERE notification_id = $1', [id]).catch(() => {});
      await query('DELETE FROM notification_center_viewer_state WHERE notification_id = $1', [id]).catch(() => {});
      await query('DELETE FROM notification_center WHERE id = $1', [id]);
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/admin/notifications/center/:id/analytics', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res: any) => {
    try {
      await ensureNotificationCenterSchema();
      const id = String(req.params.id);
      const notifRes = await query('SELECT * FROM notification_center WHERE id = $1 LIMIT 1', [id]);
      if (!notifRes.rowCount) return res.status(404).json({ success: false, error: 'Notification not found.' });
      const viewsRes = await query(
        `SELECT * FROM notification_center_views WHERE notification_id = $1 ORDER BY viewed_at DESC LIMIT 1000`,
        [id]
      ).catch(() => ({ rows: [] as any[] }));
      const stateRes = await query(
        `SELECT COUNT(*) FILTER (WHERE dismissed_forever = true)::int as dismissals,
                COUNT(DISTINCT viewer_key)::int as tracked_viewers
         FROM notification_center_viewer_state WHERE notification_id = $1`,
        [id]
      ).catch(() => ({ rows: [{ dismissals: 0, tracked_viewers: 0 }] }));

      const views = viewsRes.rows.map((v: any) => ({
        id: v.id,
        user_id: v.viewer_user_id,
        name: v.viewer_name,
        email: v.viewer_email,
        visitor_id: v.visitor_id,
        is_authenticated: Boolean(v.is_authenticated),
        ip_address: v.ip_address,
        location: v.location,
        user_agent: v.user_agent,
        viewed_at: v.viewed_at
      }));
      const uniqueKeys = new Set(views.map((v: any) => v.user_id || v.visitor_id || v.ip_address));
      return res.json({
        success: true,
        notification: notifRes.rows[0],
        summary: {
          total_views: views.length,
          unique_viewers: uniqueKeys.size,
          logged_in_views: views.filter((v: any) => v.is_authenticated).length,
          guest_views: views.filter((v: any) => !v.is_authenticated).length,
          dismissals: Number(stateRes.rows[0]?.dismissals || 0)
        },
        views
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
}
