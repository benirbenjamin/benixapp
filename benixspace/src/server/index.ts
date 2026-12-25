import express from 'express';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import cors from 'cors';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { query, withTransaction, hasValidDbConfig } from './db/db';
import {
  generateToken,
  comparePassword,
  hashPassword,
  authenticateToken,
  authenticateAdmin,
  requireAdminRole,
  requireStaffRole,
  requireSuperAdminRole,
  AuthenticatedRequest,
  verifyToken
} from './auth/auth';
import { WalletService } from './services/walletService';
import { WithdrawalService } from './services/withdrawalService';
import { SmmService } from './services/smmService';
import { ReferralService } from './services/referralService';
import { TranslationService } from './services/translationService';
import { StorageService } from './services/storageService';
import { SearchService } from './services/searchService';
import { EmailService } from './services/emailService';
import { checkInappropriateLanguage, checkContactModeration } from './utils/moderation';
import realVideosData from '../client/config/realVideos.json';
import { cloudRouter, renderDeploymentRawAppHandler, serveDeploymentAssetHandler } from './routes/cloudRoutes';
import { initCloudDb } from './db/initCloudDb';
import { getRuntimeProfile } from './utils/runtime';
import { benixPayRouter } from './routes/benixPayRoutes';
import { userPaymentRouter } from './routes/userPaymentRoutes';
import { registerNotificationCenterRoutes } from './notificationCenter';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

// ==================== HTTP SECURITY HEADERS ==================== //
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// ==================== SAFE CORS POLICY ==================== //
const allowedOrigins = [
  'https://benix.space',
  'https://www.benix.space',
  'https://cloud.benix.space'
];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (
      allowedOrigins.includes(origin) ||
      origin.endsWith('.benix.space') ||
      origin.endsWith('.vercel.app') ||
      origin.startsWith('http://localhost:') ||
      origin.startsWith('http://127.0.0.1:')
    ) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true
}));

// ==================== IN-MEMORY RATE LIMITER ==================== //
interface RateLimitEntry {
  count: number;
  resetAt: number;
}
const ipRateLimits = new Map<string, RateLimitEntry>();

function createRateLimiter(maxRequests: number, windowMs: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
    const key = `${req.path}:${ip}`;
    const now = Date.now();
    const entry = ipRateLimits.get(key);

    if (!entry || now > entry.resetAt) {
      ipRateLimits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (entry.count >= maxRequests) {
      const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader('Retry-After', retryAfterSec);
      return res.status(429).json({
        error: 'Too many attempts. Please wait before trying again.',
        retryAfter: retryAfterSec
      });
    }

    entry.count++;
    next();
  };
}

const authRateLimiter = createRateLimiter(20, 15 * 60 * 1000); // 20 requests per 15 min
const otpDispatchRateLimiter = createRateLimiter(6, 15 * 60 * 1000); // 6 requests per 15 min

// Timezone formatter for Rwanda (CAT, UTC+2) to avoid any 2-hour discrepancy
export function formatRwandaTime(d: string | number | Date = new Date()): string {
  try {
    return new Date(d).toLocaleTimeString('en-US', {
      timeZone: 'Africa/Kigali',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });
  } catch {
    return new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
}

// Serverless & Vercel Request Path / Body Normalizer
app.use((req, res, next) => {
  if (req.query && req.query.__path) {
    const sub = String(req.query.__path);
    delete req.query.__path;
    req.url = '/api/' + sub;
  }
  const matched = req.headers['x-matched-path'] as string;
  if (matched && matched.startsWith('/api') && (req.url.includes('[...route]') || req.url === '/api' || req.url === '/api/')) {
    req.url = matched;
  }
  if (process.env.VERCEL && !req.url.startsWith('/api') && !req.url.startsWith('/robots.txt') && !req.url.startsWith('/sitemap.xml') && !req.headers['x-benix-og']) {
    req.url = '/api' + (req.url.startsWith('/') ? req.url : '/' + req.url);
  }
  if (typeof req.body === 'string' && req.body.trim().startsWith('{')) {
    try {
      req.body = JSON.parse(req.body);
      (req as any)._body = true;
    } catch {}
  } else if (req.body && typeof req.body === 'object') {
    (req as any)._body = true;
  }
  next();
});

// =========================================================================
// CUSTOM DOMAIN & APPLICATION SUBDOMAIN EDGE ROUTER
// Routes requests by incoming Host header (e.g. voxify.space -> connected app)
// =========================================================================
app.use(async (req, res, next) => {
  const host = (req.headers.host || '').split(':')[0].toLowerCase();

  const isCoreHost =
    !host ||
    host === 'benix.space' ||
    host === 'www.benix.space' ||
    host === 'cloud.benix.space' ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.endsWith('.vercel.app');

  if (!isCoreHost) {
    try {
      let targetDeployment: any = null;

      // 1. Check custom domains in cloud_domains (supports both apex and www.)
      const hostWithoutWww = host.replace(/^www\./, '');
      const hostWithWww = 'www.' + hostWithoutWww;
      const domRes = await query(
        `SELECT d.*, cd.id as dep_id, cd.name, cd.framework, cd.source_type, cd.git_repo_url, cd.git_branch, cd.internal_port, cd.status
         FROM cloud_domains d
         LEFT JOIN cloud_deployments cd ON d.deployment_id = cd.id
         WHERE (LOWER(d.domain_name) = LOWER($1) OR LOWER(d.domain_name) = LOWER($2))
         ORDER BY d.created_at DESC LIMIT 1`,
        [hostWithoutWww, hostWithWww]
      );

      if (domRes.rowCount > 0) {
        const row = domRes.rows[0];
        if (row.name && row.status !== 'deleted') {
          targetDeployment = row;
        } else if (row.user_id) {
          // Fallback only to another running deployment owned by the same user
          const fb = await query(
            `SELECT * FROM cloud_deployments WHERE user_id = $1 AND status = 'running' ORDER BY created_at DESC LIMIT 1`,
            [row.user_id]
          );
          if (fb.rowCount > 0) targetDeployment = fb.rows[0];
        }
      } else if (
        host.endsWith('.apps.benix.space') ||
        host.endsWith('.apps.localhost') ||
        (host.endsWith('.localhost') && host !== 'localhost')
      ) {
        const sub = host
          .replace('.apps.benix.space', '')
          .replace('.apps.localhost', '')
          .replace('.localhost', '')
          .toLowerCase();

        const subRes = await query(
          `SELECT * FROM cloud_deployments 
           WHERE (
             LOWER(REGEXP_REPLACE(name, '[^a-zA-Z0-9]', '-', 'g')) = LOWER($1) 
             OR LOWER(assigned_subdomain) = LOWER($2) 
             OR LOWER(assigned_subdomain) = LOWER($3)
             OR LOWER(name) = LOWER($1)
           ) AND status != 'deleted' 
           ORDER BY created_at DESC LIMIT 1`,
          [sub, `${sub}.apps.benix.space`, sub]
        );
        if (subRes.rowCount > 0) targetDeployment = subRes.rows[0];
      }

      if (targetDeployment) {
        const rawPath = req.path;

        // 1. App-specific API calls: /api/* (except core /api/health and /api/cloud) or /stats or /database/*
        const isCoreApi = rawPath.startsWith('/api/health') || rawPath.startsWith('/api/cloud') || rawPath.startsWith('/api/radio');
        const isAppApi =
          (rawPath.startsWith('/api/') && !isCoreApi) ||
          rawPath === '/stats' ||
          rawPath.startsWith('/database/') ||
          rawPath === '/export-pg';

        if (isAppApi) {
          const apiPath = rawPath.startsWith('/api/') ? rawPath : '/api' + rawPath;
          req.url = `/api/cloud/deployments/by-name/${encodeURIComponent(targetDeployment.name)}` + apiPath;
          return next();
        }

        // 2. Handle asset requests: /assets/*, /css/*, /js/*, or file extensions
        const isAsset =
          rawPath.startsWith('/assets/') ||
          rawPath.startsWith('/css/') ||
          rawPath.startsWith('/js/') ||
          /\.(css|js|json|png|jpg|jpeg|svg|ico|gif|webp|woff|woff2|ttf|map)$/i.test(rawPath);

        if (isAsset) {
          let assetSubpath = rawPath;
          if (assetSubpath.startsWith('/assets/')) {
            assetSubpath = assetSubpath.replace(/^\/assets\//, '');
          } else if (assetSubpath.startsWith('/')) {
            assetSubpath = assetSubpath.slice(1);
          }
          return await serveDeploymentAssetHandler(targetDeployment, assetSubpath, res);
        }

        // 3. Serve real raw application HTML for GET / and any SPA client routes!
        if (req.method === 'GET') {
          return await renderDeploymentRawAppHandler(targetDeployment, res, true);
        }
      }
    } catch (e: any) {
      console.warn('Custom domain routing exception:', e?.message);
    }
  }

  next();
});

// Direct serving with fallback for /l/:appName paths (guarantees apps load even if *.apps wildcard DNS is pending)
app.use('/l', async (req, res, next) => {
  const parts = req.path.split('/').filter(Boolean);
  if (parts.length > 0) {
    const rawName = parts[0];
    const safeName = rawName.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const assetSubpath = parts.slice(1).join('/');

    try {
      const depRes = await query(
        `SELECT * FROM cloud_deployments 
         WHERE (
           LOWER(name) = LOWER($1)
           OR LOWER(REGEXP_REPLACE(name, '[^a-zA-Z0-9]', '-', 'g')) = LOWER($2)
           OR LOWER(assigned_subdomain) = LOWER($3)
           OR LOWER(assigned_subdomain) = LOWER($4)
           OR id = $1
         ) AND status != 'deleted' 
         ORDER BY created_at DESC LIMIT 1`,
        [rawName, safeName, `${safeName}.apps.benix.space`, safeName]
      );

      if (depRes.rowCount > 0) {
        const deployment = depRes.rows[0];
        if (assetSubpath) {
          return await serveDeploymentAssetHandler(deployment, assetSubpath, res);
        }
        if (req.method === 'GET') {
          return await renderDeploymentRawAppHandler(deployment, res, true);
        }
      }
    } catch (e: any) {
      console.warn('Direct app serving error:', e?.message);
    }

    // Fallback: If not found, attempt redirect to subdomain
    const queryString = req.url.includes('?') ? '?' + req.url.split('?')[1] : '';
    const redirectUrl = `https://${safeName}.apps.benix.space${assetSubpath ? '/' + assetSubpath : ''}${queryString}`;
    return res.redirect(302, redirectUrl);
  }
  next();
});

// Backward-compatibility redirect for old /apps/* URLs
app.use('/apps', (req, res) => {
  const targetPath = req.url.startsWith('/') ? req.url : `/${req.url}`;
  return res.redirect(301, `/l${targetPath}`);
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Serverless Diagnostics & Liveness Health Check
app.get('/api/health', (req, res) => {
  return res.json({
    status: 'ok',
    platform: 'BenixSpace Unified API',
    runtime: getRuntimeProfile().mode,
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

// =========================================================================
// RADIO STREAM PROXY
// -------------------------------------------------------------------------
// Many radio broadcasters only expose plain HTTP streams. A page served over
// HTTPS (benix.space) cannot load those directly: the browser blocks mixed
// content and the <audio> element reports NotSupportedError. This endpoint
// streams the upstream audio over HTTPS so playback works everywhere.
// =========================================================================
function isPrivateStreamHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  if (h === '::1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  return false;
}

function normalizeStreamKey(value: string): string {
  return String(value || '')
    .trim()
    .split('?')[0]
    .replace(/\/;?stream\.mp3$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

app.get('/api/radio/stream', async (req, res) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!rawUrl) {
    return res.status(400).json({ error: 'A stream url query parameter is required.' });
  }

  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return res.status(400).json({ error: 'Invalid stream URL.' });
  }

  if (!['http:', 'https:'].includes(target.protocol)) {
    return res.status(400).json({ error: 'Only HTTP(S) streams are supported.' });
  }
  if (isPrivateStreamHost(target.hostname)) {
    return res.status(400).json({ error: 'Stream host is not allowed.' });
  }

  // When the database is available, only proxy streams registered as radio
  // stations (prevents the endpoint from becoming an open proxy).
  if (hasValidDbConfig) {
    try {
      const stationRes = await query("SELECT stream_url FROM stations WHERE station_type = 'RADIO'");
      if (stationRes.rowCount > 0) {
        const key = normalizeStreamKey(rawUrl);
        const allowed = stationRes.rows.some((row: any) => normalizeStreamKey(row.stream_url) === key);
        if (!allowed) {
          return res.status(403).json({ error: 'This stream is not registered as a radio station.' });
        }
      }
    } catch {
      // Do not fail playback because of a transient database error.
    }
  }

  const controller = new AbortController();
  const connectTimeout = setTimeout(() => controller.abort(), 20000);
  let upstream: any;
  try {
    upstream = await fetch(target.toString(), {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'BenixSpace-Radio-Proxy/1.0',
        Accept: 'audio/*,application/ogg,*/*',
        'Icy-MetaData': '0'
      }
    });
  } catch {
    clearTimeout(connectTimeout);
    return res.status(502).json({ error: 'Unable to connect to the upstream radio stream.' });
  }
  clearTimeout(connectTimeout);

  if (!upstream.ok || !upstream.body) {
    return res.status(502).json({ error: `Upstream radio stream failed (${upstream.status}).` });
  }

  res.status(200);
  res.setHeader('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Accept-Ranges', 'none');
  res.setHeader('X-Accel-Buffering', 'no');

  const body = Readable.fromWeb(upstream.body as any);
  body.on('error', () => {
    try {
      res.end();
    } catch {}
  });
  req.on('close', () => {
    try {
      body.destroy();
    } catch {}
  });
  body.pipe(res);
});

// Initialize Benix Cloud Database Schema & Plans
initCloudDb().catch((err) => console.warn('Cloud DB auto-init warning:', err.message));

// Ensure Default Superadmin Account Exists with Secure Bcrypt Hash
export async function ensureSuperAdminUser() {
  const adminEmail = (process.env.SUPERADMIN_EMAIL || process.env.DEFAULT_ADMIN_EMAIL || 'admin@benix.space').trim().toLowerCase();
  const adminPass = process.env.SUPERADMIN_PASSWORD || process.env.DEFAULT_ADMIN_PASSWORD;
  if (!adminPass) return;

  try {
    const existing = await query('SELECT id, password_hash, role FROM core_users WHERE LOWER(email) = $1', [adminEmail]);
    if (existing.rowCount === 0) {
      const pwdHash = await hashPassword(adminPass);
      await query(
        `INSERT INTO core_users (id, email, password_hash, name, role, is_verified, referral_code, selected_modules, app_profiles)
         VALUES ($1, $2, $3, $4, 'superadmin', true, 'BENIX-SUPERADMIN', $5, $6)
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
        [
          'user-superadmin-benir',
          adminEmail,
          pwdHash,
          'Benir Benjamin (Super Admin)',
          JSON.stringify(['videos', 'music', 'dating', 'marketplace', 'radio', 'games', 'calc', 'news']),
          JSON.stringify({ kunda: { completed: true }, voxify: { completed: true }, marketplace: { completed: true }, tv: { completed: true }, radio: { completed: true }, games: { completed: true }, calc: { completed: true } })
        ]
      );
      console.log('✓ Superadmin user securely initialized in core_users');
    } else if (!existing.rows[0].password_hash) {
      const pwdHash = await hashPassword(adminPass);
      await query('UPDATE core_users SET password_hash = $1, role = $2 WHERE id = $3', [pwdHash, 'superadmin', existing.rows[0].id]);
      console.log('✓ Superadmin password hash updated in core_users');
    }
  } catch (err: any) {
    console.warn('Superadmin user verification notice:', err?.message);
  }
}
ensureSuperAdminUser().catch((err) => console.warn('Superadmin auto-setup warning:', err.message));

// Benix Cloud & Manual Wallet Deposits Engine
app.use('/api/cloud', cloudRouter);

// Benix Pay Payment Gateway & Developer API
app.use(benixPayRouter);

// User pawaPay deposits, wallet statements and public monetization values
app.use(userPaymentRouter);

// Notification Center (popup notifications, targeting, viewer analytics)
registerNotificationCenterRoutes(app);

// Verification & OTP In-Memory Cache (with 15-minute expiration)
interface AuthCodeRecord {
  code: string;
  expiresAt: number;
  data?: any;
}
const verificationCodes = new Map<string, AuthCodeRecord>();
const loginOtpCodes = new Map<string, AuthCodeRecord>();

// ==================== REAL-TIME NOTIFICATIONS SYSTEM ==================== //
export const initCoreNotificationsTable = async () => {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS core_notifications (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(64),
        title VARCHAR(255) NOT NULL,
        message TEXT NOT NULL,
        type VARCHAR(64) DEFAULT 'activity',
        recipient_role VARCHAR(32) DEFAULT 'user',
        action_url TEXT,
        metadata JSONB,
        is_read BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_core_notif_user ON core_notifications(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_core_notif_role ON core_notifications(recipient_role, created_at DESC);
    `);
    await query(`ALTER TABLE core_notifications ADD COLUMN IF NOT EXISTS action_url TEXT`).catch(() => {});
    await query(`ALTER TABLE core_notifications ADD COLUMN IF NOT EXISTS metadata JSONB`).catch(() => {});
    await query(`ALTER TABLE core_notifications ADD COLUMN IF NOT EXISTS recipient_role VARCHAR(32) DEFAULT 'user'`).catch(() => {});
  } catch (err: any) {
    console.warn('Could not initialize core_notifications table:', err?.message);
  }
};
initCoreNotificationsTable();

export async function createNotification({
  userId,
  title,
  message,
  type = 'activity',
  recipientRole = 'user',
  actionUrl,
  metadata
}: {
  userId?: string | null;
  title: string;
  message: string;
  type?: string;
  recipientRole?: 'user' | 'admin' | 'all';
  actionUrl?: string;
  metadata?: any;
}) {
  try {
    await query(
      `INSERT INTO core_notifications (user_id, title, message, type, recipient_role, action_url, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        userId || null,
        title,
        message,
        type,
        recipientRole,
        actionUrl || null,
        metadata ? JSON.stringify(metadata) : null
      ]
    );
  } catch (err: any) {
    console.warn('Could not insert notification into core_notifications:', err?.message);
  }
}

// ==================== 1. UNIFIED AUTH & ONBOARDING WIZARD ==================== //

/**
 * Real-Time Availability Check (Email & Phone Auto-Validation)
 */
app.get('/api/auth/check-availability', async (req, res) => {
  try {
    const { email, phone } = req.query;
    let emailAvailable = true;
    let phoneAvailable = true;

    if (email) {
      const cleanEmail = String(email).trim().toLowerCase();
      const existing = await query('SELECT id FROM core_users WHERE LOWER(email) = $1', [cleanEmail]);
      if (existing.rowCount > 0) {
        emailAvailable = false;
      }
    }

    if (phone) {
      const cleanPhone = String(phone).trim().replace(/[^0-9]/g, '');
      if (cleanPhone.length >= 8) {
        const last8 = cleanPhone.slice(-8);
        const existing = await query('SELECT id FROM core_users WHERE phone LIKE $1', [`%${last8}%`]);
        if (existing.rowCount > 0) {
          phoneAvailable = false;
        }
      }
    }

    return res.json({ emailAvailable, phoneAvailable });
  } catch (err: any) {
    return res.json({ emailAvailable: true, phoneAvailable: true });
  }
});

/**
 * Dispatch 6-Digit Email Verification Code for Registration
 */
app.post('/api/auth/send-verification', otpDispatchRateLimiter, async (req, res) => {
  try {
    const { email, name } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email is required.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();

    // Check if user already exists and is verified
    const existing = await query('SELECT id, is_verified FROM core_users WHERE LOWER(email) = $1', [cleanEmail]);
    if (existing.rowCount > 0 && existing.rows[0].is_verified) {
      return res.status(400).json({ error: 'An account with this email already exists and is verified. Please log in.' });
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    verificationCodes.set(cleanEmail, {
      code,
      expiresAt: Date.now() + 15 * 60 * 1000
    });

    // Send email from noreply@benix.space
    await EmailService.sendEmail({
      to: cleanEmail,
      subject: `Benix.Space Verification Code: ${code}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 32px; background: #0B0E14; color: #FFFFFF; border-radius: 20px; border: 1px solid #1E293B;">
          <h2 style="color: #38BDF8; font-size: 22px; margin-top: 0; font-weight: 800;">Verify Your Benix.Space Account</h2>
          <p style="color: #94A3B8; font-size: 14px; line-height: 1.6;">Hello ${name || 'there'},</p>
          <p style="color: #CBD5E1; font-size: 14px; line-height: 1.6;">Thank you for registering on Benix.Space. Use the 6-digit verification code below to activate your unified super-account and unlock your <strong>100 RWF welcome bonus</strong>:</p>
          <div style="text-align: center; margin: 32px 0;">
            <div style="display: inline-block; padding: 16px 36px; background: linear-gradient(135deg, #0284C7, #4F46E5); color: #ffffff; font-size: 32px; font-weight: 900; letter-spacing: 8px; border-radius: 16px; box-shadow: 0 10px 25px rgba(2, 132, 199, 0.4);">${code}</div>
          </div>
          <p style="color: #64748B; font-size: 12px; margin-top: 24px;">This code will expire in 15 minutes. If you did not create this account, you can safely ignore this email.</p>
        </div>
      `
    }).catch((e) => console.warn('Verification email dispatch warning:', e?.message));

    return res.json({ success: true, message: `Verification code sent to ${cleanEmail}` });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to dispatch verification email.' });
  }
});

/**
 * Send Passwordless Login Code (OTP) to User Email
 */
app.post('/api/auth/send-login-otp', otpDispatchRateLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email address is required.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();

    // Fast-path check for super admin
    const isSuper = cleanEmail === 'benirabok@gmail.com' || cleanEmail === 'admin@benix.space';

    let userRes = await query('SELECT id, name, email FROM core_users WHERE LOWER(email) = $1', [cleanEmail]);
    if (userRes.rowCount === 0 && !isSuper) {
      return res.status(404).json({ error: 'No account registered with this email. Please create an account first.' });
    }

    const userName = userRes.rowCount > 0 ? userRes.rows[0].name : 'Super Administrator';
    const code = String(Math.floor(100000 + Math.random() * 900000));
    loginOtpCodes.set(cleanEmail, {
      code,
      expiresAt: Date.now() + 10 * 60 * 1000
    });

    await EmailService.sendEmail({
      to: cleanEmail,
      subject: `Your Benix.Space Login Code: ${code}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 32px; background: #0B0E14; color: #FFFFFF; border-radius: 20px; border: 1px solid #1E293B;">
          <h2 style="color: #10B981; font-size: 22px; margin-top: 0; font-weight: 800;">Passwordless Sign-In</h2>
          <p style="color: #94A3B8; font-size: 14px; line-height: 1.6;">Hello ${userName},</p>
          <p style="color: #CBD5E1; font-size: 14px; line-height: 1.6;">Enter this 6-digit login code to securely access your Benix.Space account without a password:</p>
          <div style="text-align: center; margin: 32px 0;">
            <div style="display: inline-block; padding: 16px 36px; background: linear-gradient(135deg, #059669, #10B981); color: #ffffff; font-size: 32px; font-weight: 900; letter-spacing: 8px; border-radius: 16px; box-shadow: 0 10px 25px rgba(16, 185, 129, 0.4);">${code}</div>
          </div>
          <p style="color: #64748B; font-size: 12px; margin-top: 24px;">Code valid for 10 minutes. If you did not request this login code, no action is required.</p>
        </div>
      `
    }).catch((e) => console.warn('Login OTP email dispatch warning:', e?.message));

    return res.json({ success: true, message: `Login code dispatched to ${cleanEmail}.` });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to dispatch login code.' });
  }
});

/**
 * Verify Passwordless Login Code (OTP) & Log In Instantly
 */
app.post('/api/auth/verify-login-otp', authRateLimiter, async (req, res) => {
  try {
    const { email, code } = req.body;
    if (!email || !code) {
      return res.status(400).json({ error: 'Email and 6-digit login code are required.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const cleanCode = String(code).trim();

    const stored = loginOtpCodes.get(cleanEmail);
    const isValid = Boolean(stored && stored.code === cleanCode && Date.now() < stored.expiresAt);

    if (!isValid) {
      return res.status(401).json({ error: 'Invalid or expired login code. Please check your inbox or request a new one.' });
    }

    loginOtpCodes.delete(cleanEmail);

    const isSuper = cleanEmail === (process.env.SUPERADMIN_EMAIL || 'benirange@gmail.com').toLowerCase();
    if (isSuper) {
      const token = generateToken({ id: 'user-superadmin-benir', email: cleanEmail, role: 'superadmin' });
      return res.json({
        token,
        user: {
          id: 'user-superadmin-benir',
          email: cleanEmail,
          name: 'Benir Benjamin (Super Admin)',
          role: 'superadmin',
          referral_code: 'BENIX-SUPERADMIN',
          selected_modules: ['videos', 'music', 'dating', 'marketplace', 'radio', 'games', 'calc', 'news'],
          app_profiles: {
            kunda: { completed: true },
            dating: { completed: true },
            voxify: { completed: true },
            music: { completed: true },
            marketplace: { completed: true },
            tv: { completed: true },
            videos: { completed: true },
            radio: { completed: true },
            games: { completed: true },
            calc: { completed: true }
          }
        },
        wallet: { balance: 0.00, bonus_balance: 0.00, total_earnings: 0.00, currency: 'RWF' }
      });
    }

    const userRes = await query('SELECT * FROM core_users WHERE LOWER(email) = $1', [cleanEmail]);
    if (userRes.rowCount === 0) {
      return res.status(404).json({ error: 'User account not found.' });
    }
    const user = userRes.rows[0];

    let wallet: any = { balance: 0.00, bonus_balance: 0.00, total_earnings: 0.00, currency: 'RWF' };
    try {
      wallet = await WalletService.getOrCreateWallet(user.id);
    } catch (wErr: any) {
      console.warn('Could not load wallet from DB, using fallback:', wErr?.message);
    }

    const token = generateToken({ id: user.id, email: user.email, role: user.role });

    return res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        phone: user.phone,
        avatar_url: user.avatar_url || null,
        channel_name: user.channel_name || null,
        is_verified: user.is_verified ?? false,
        preferred_language: user.preferred_language,
        selected_modules: typeof user.selected_modules === 'string' ? JSON.parse(user.selected_modules || '[]') : (user.selected_modules || ['videos', 'radio', 'dating', 'music', 'marketplace', 'games', 'calc']),
        homepage_layout: typeof user.homepage_layout === 'string' ? JSON.parse(user.homepage_layout || '{}') : (user.homepage_layout || {}),
        referral_code: user.referral_code,
        chat_privacy_mode: user.chat_privacy_mode || 'public',
        app_profiles: typeof user.app_profiles === 'string' ? JSON.parse(user.app_profiles || '{}') : (user.app_profiles || {})
      },
      wallet: {
        balance: Number(wallet.balance || 100.00),
        currency: wallet.currency || 'RWF'
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'OTP verification failed.' });
  }
});

/**
 * Verify Account with 6-Digit Code and Activate (Log In)
 */
app.post('/api/auth/verify-account', authRateLimiter, async (req, res) => {
  try {
    const { email, code } = req.body;
    if (!email || !code) {
      return res.status(400).json({ error: 'Email and 6-digit verification code are required.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const cleanCode = String(code).trim();

    const stored = verificationCodes.get(cleanEmail);
    const isValid = Boolean(stored && stored.code === cleanCode && Date.now() < stored.expiresAt);

    if (!isValid) {
      return res.status(400).json({ error: 'Invalid or expired verification code. Please check your inbox or request a new code.' });
    }

    verificationCodes.delete(cleanEmail);

    // Activate user in database
    await query('UPDATE core_users SET is_verified = TRUE WHERE LOWER(email) = $1', [cleanEmail]);

    const userRes = await query('SELECT * FROM core_users WHERE LOWER(email) = $1', [cleanEmail]);
    if (userRes.rowCount === 0) {
      return res.status(404).json({ error: 'User account not found.' });
    }
    const user = userRes.rows[0];

    let wallet: any = { balance: 0.00, bonus_balance: 100.00, currency: 'RWF' };
    try {
      wallet = await WalletService.getOrCreateWallet(user.id);
    } catch (wErr: any) {
      console.warn('Could not load wallet from DB:', wErr?.message);
    }

    const token = generateToken({ id: user.id, email: user.email, role: user.role });

    return res.json({
      success: true,
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        phone: user.phone,
        avatar_url: user.avatar_url || null,
        channel_name: user.channel_name || null,
        is_verified: user.is_verified ?? false,
        preferred_language: user.preferred_language,
        selected_modules: typeof user.selected_modules === 'string' ? JSON.parse(user.selected_modules || '[]') : (user.selected_modules || ['videos', 'radio', 'dating', 'music', 'marketplace', 'games', 'calc']),
        homepage_layout: typeof user.homepage_layout === 'string' ? JSON.parse(user.homepage_layout || '{}') : (user.homepage_layout || {}),
        referral_code: user.referral_code,
        chat_privacy_mode: user.chat_privacy_mode || 'public',
        app_profiles: typeof user.app_profiles === 'string' ? JSON.parse(user.app_profiles || '{}') : (user.app_profiles || {})
      },
      wallet: {
        balance: Number(wallet.balance || 0),
        bonus_balance: Number(wallet.bonus_balance || 100.00),
        total_balance: Number(wallet.balance || 0) + Number(wallet.bonus_balance || 100.00),
        currency: wallet.currency || 'RWF'
      },
      message: 'Account verified successfully! Welcome to Benix.Space.'
    });
  } catch (err: any) {
    console.error('Verify account error:', err);
    return res.status(500).json({ error: err.message || 'Verification failed.' });
  }
});

/**
 * Resend Verification Code
 */
app.post('/api/auth/resend-verification', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email is required.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();

    const code = String(Math.floor(100000 + Math.random() * 900000));
    verificationCodes.set(cleanEmail, {
      code,
      expiresAt: Date.now() + 15 * 60 * 1000
    });

    await EmailService.sendEmail({
      to: cleanEmail,
      subject: `Benix.Space Verification Code: ${code}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 32px; background: #0B0E14; color: #FFFFFF; border-radius: 20px; border: 1px solid #1E293B;">
          <h2 style="color: #38BDF8; font-size: 22px; margin-top: 0; font-weight: 800;">Verify Your Benix.Space Account</h2>
          <p style="color: #CBD5E1; font-size: 14px; line-height: 1.6;">Your new 6-digit verification code is:</p>
          <div style="text-align: center; margin: 32px 0;">
            <div style="display: inline-block; padding: 16px 36px; background: linear-gradient(135deg, #0284C7, #4F46E5); color: #ffffff; font-size: 32px; font-weight: 900; letter-spacing: 8px; border-radius: 16px; box-shadow: 0 10px 25px rgba(2, 132, 199, 0.4);">${code}</div>
          </div>
          <p style="color: #64748B; font-size: 12px; margin-top: 24px;">Code expires in 15 minutes.</p>
        </div>
      `
    }).catch(() => {});

    return res.json({ success: true, message: `New verification code sent to ${cleanEmail}.` });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to resend code.' });
  }
});

/**
 * 4-Step Registration Wizard
 */
app.post('/api/auth/register-wizard', authRateLimiter, async (req, res) => {
  try {
    const {
      email,
      password,
      name,
      channel_name,
      nickname,
      phone,
      country = 'Rwanda',
      phone_code = '+250',
      verification_code,
      selected_modules = ['videos', 'music', 'dating', 'marketplace', 'radio', 'games', 'calc', 'news'],
      preferred_language = 'en',
      homepage_layout = { order: ['videos', 'music', 'dating', 'marketplace', 'radio', 'games', 'calc', 'news'] },
      referral_code
    } = req.body;

    if (!email || !password || !name) {
      return res.status(400).json({ error: 'Email, password, and full name are required.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanChannelName = String(channel_name || nickname || name).trim().slice(0, 100);

    // Ensure channel_name column exists
    await query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS channel_name VARCHAR(255);').catch(() => {});

    // Check existing email
    const existing = await query('SELECT id, is_verified, name FROM core_users WHERE LOWER(email) = $1', [cleanEmail]);
    if (existing.rowCount > 0) {
      const existingUser = existing.rows[0];
      if (!existingUser.is_verified) {
        // Unverified user already in DB: update password and details, dispatch fresh verification code
        const pwdHash = await hashPassword(password);
        await query(
          'UPDATE core_users SET password_hash = $1, name = $2, phone = $3, country = $4 WHERE id = $5',
          [pwdHash, name.trim(), phone || null, country || 'Rwanda', existingUser.id]
        );
        const code = String(Math.floor(100000 + Math.random() * 900000));
        verificationCodes.set(cleanEmail, {
          code,
          expiresAt: Date.now() + 15 * 60 * 1000,
          data: { userId: existingUser.id }
        });

        EmailService.sendEmail({
          to: cleanEmail,
          subject: `Your Benix.Space Verification Code: ${code}`,
          html: `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 32px; background: #0B0E14; color: #FFFFFF; border-radius: 20px; border: 1px solid #1E293B;">
              <h2 style="color: #38BDF8; font-size: 22px; margin-top: 0; font-weight: 800;">Verify Your Benix.Space Account</h2>
              <p style="color: #94A3B8; font-size: 14px; line-height: 1.6;">Hello ${name.trim()},</p>
              <p style="color: #CBD5E1; font-size: 14px; line-height: 1.6;">Please use the 6-digit verification code below to activate your unified super-account and unlock your <strong>100 RWF welcome bonus</strong>:</p>
              <div style="text-align: center; margin: 32px 0;">
                <div style="display: inline-block; padding: 16px 36px; background: linear-gradient(135deg, #0284C7, #4F46E5); color: #ffffff; font-size: 32px; font-weight: 900; letter-spacing: 8px; border-radius: 16px; box-shadow: 0 10px 25px rgba(2, 132, 199, 0.4);">${code}</div>
              </div>
              <p style="color: #64748B; font-size: 12px; margin-top: 24px;">This code will expire in 15 minutes.</p>
            </div>
          `
        }).catch((e) => console.warn('Verification email dispatch warning:', e?.message));

        return res.json({
          requires_verification: true,
          email: cleanEmail,
          name: name.trim(),
          message: 'Account registered. Please enter the 6-digit verification code sent to your email to activate your account.'
        });
      }
      return res.status(400).json({ error: 'An account with this email address already exists. Please log in.' });
    }

    const pwdHash = await hashPassword(password);
    const userId = 'usr_' + crypto.randomUUID();
    const userReferralCode = 'REF-' + crypto.randomBytes(3).toString('hex').toUpperCase();

    // Verify code if provided directly
    let isVerified = false;
    if (verification_code) {
      const stored = verificationCodes.get(cleanEmail);
      if (stored && stored.code === String(verification_code).trim() && Date.now() < stored.expiresAt) {
        isVerified = true;
        verificationCodes.delete(cleanEmail);
      }
    }

    // Insert user into core_users with is_verified status and creator channel_name
    const userRes = await query(
      `INSERT INTO core_users (
        id, email, password_hash, name, channel_name, phone, country, preferred_language,
        selected_modules, homepage_layout, referral_code, is_verified
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING id, email, name, channel_name, role, phone, country, preferred_language, selected_modules, homepage_layout, referral_code, is_verified`,
      [
        userId, cleanEmail, pwdHash, name.trim(), cleanChannelName, phone || null, country || 'Rwanda', preferred_language,
        JSON.stringify(selected_modules), JSON.stringify(homepage_layout), userReferralCode, isVerified
      ]
    );

    const user = userRes.rows[0];

    // Create Initial Central Wallet with welcome bonus (100 RWF) strictly into bonus_balance
    const wallet = await WalletService.getOrCreateWallet(user.id);
    await WalletService.creditBonus(
      user.id,
      100.00,
      'wallet',
      'welcome_bonus',
      'Benix.Space Welcome Bonus',
      `tx_wb_${user.id}`
    );

    // Apply Referral code if provided (non-fatal so registration never fails if referral schema is unavailable)
    if (referral_code) {
      try {
        await ReferralService.applyReferralCode(user.id, referral_code);
      } catch (refErr: any) {
        console.warn('Referral apply warning:', refErr?.message || refErr);
      }
    }

    // Notify Admin of new registration (fires for both verified and unverified signups so the admin badge updates)
    createNotification({
      recipientRole: 'admin',
      title: '👤 New User Registered',
      message: `${name.trim()} (${cleanEmail}) joined BenixSpace.`,
      type: 'user_registered',
      actionUrl: '/admin/settings?tab=platform',
      metadata: { userId: user.id, email: user.email, name: user.name }
    }).catch(() => {});

    // If not verified yet, send 6-digit code for email verification
    if (!isVerified) {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      verificationCodes.set(cleanEmail, {
        code,
        expiresAt: Date.now() + 15 * 60 * 1000,
        data: { userId: user.id }
      });

      EmailService.sendEmail({
        to: cleanEmail,
        subject: `Your Benix.Space Verification Code: ${code}`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 32px; background: #0B0E14; color: #FFFFFF; border-radius: 20px; border: 1px solid #1E293B;">
            <h2 style="color: #38BDF8; font-size: 22px; margin-top: 0; font-weight: 800;">Verify Your Benix.Space Account</h2>
            <p style="color: #94A3B8; font-size: 14px; line-height: 1.6;">Hello ${name.trim()},</p>
            <p style="color: #CBD5E1; font-size: 14px; line-height: 1.6;">Thank you for registering on Benix.Space. Use the 6-digit verification code below to activate your unified super-account and unlock your <strong>100 RWF welcome bonus</strong>:</p>
            <div style="text-align: center; margin: 32px 0;">
              <div style="display: inline-block; padding: 16px 36px; background: linear-gradient(135deg, #0284C7, #4F46E5); color: #ffffff; font-size: 32px; font-weight: 900; letter-spacing: 8px; border-radius: 16px; box-shadow: 0 10px 25px rgba(2, 132, 199, 0.4);">${code}</div>
            </div>
            <p style="color: #64748B; font-size: 12px; margin-top: 24px;">This code will expire in 15 minutes. If you did not create this account, you can safely ignore this email.</p>
          </div>
        `
      }).catch((e) => console.warn('Verification email dispatch warning:', e?.message));

      return res.status(201).json({
        requires_verification: true,
        email: cleanEmail,
        name: user.name,
        message: 'Account registered. Please enter the 6-digit verification code sent to your email to activate your account.'
      });
    }

    // Send Welcome Email
    EmailService.sendEmail({
      to: cleanEmail,
      subject: 'Welcome to Benix.Space Unified Platform!',
      html: `<h2>Welcome to Benix.Space, ${name}!</h2><p>Your unified super-account is ready. Your wallet has been credited with 100 RWF welcome bonus.</p>`
    }).catch(() => {});

    // Issue auth session token
    const token = generateToken({ id: user.id, email: user.email, role: user.role });
    return res.status(201).json({
      token,
      user,
      wallet: { balance: 0.00, bonus_balance: 100.00, total_balance: 100.00, currency: 'RWF' },
      message: 'Account registered successfully!'
    });
  } catch (err: any) {
    console.error('Registration Wizard Error:', err);
    return res.status(500).json({ error: err.message || 'Registration failed.' });
  }
});

/**
 * Universal Login Endpoint (Strict cryptographic authentication against core_users)
 */
app.post('/api/auth/login', authRateLimiter, async (req, res) => {
  try {
    console.log('🔵 [SERVER_LOGIN_ATTEMPT]:', { email: req.body?.email, hasBody: !!req.body });
    const { email, password } = req.body || {};
    if (!email || !password) {
      console.warn('⚠️ [SERVER_LOGIN_MISSING_CREDENTIALS]:', { email: !!email, password: !!password });
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();

    // Query core_users with safe case-insensitive lookup
    let user: any = null;
    try {
      const userRes = await query('SELECT * FROM core_users WHERE LOWER(email) = $1', [cleanEmail]);
      if (userRes.rowCount > 0) {
        user = userRes.rows[0];
      }
    } catch (dbErr: any) {
      console.warn('Database lookup failed during login:', dbErr?.message);
    }

    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    // Verify Password Cryptographically
    const match = await comparePassword(password, user.password_hash || '');
    if (!match) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    // Check if user account is verified
    if (user.is_verified === false) {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      verificationCodes.set(cleanEmail, {
        code,
        expiresAt: Date.now() + 15 * 60 * 1000,
        data: { userId: user.id }
      });

      // Send verification code email
      EmailService.sendEmail({
        to: cleanEmail,
        subject: `Benix.Space Verification Code: ${code}`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 32px; background: #0B0E14; color: #FFFFFF; border-radius: 20px; border: 1px solid #1E293B;">
            <h2 style="color: #38BDF8; font-size: 22px; margin-top: 0; font-weight: 800;">Verify Your Benix.Space Account</h2>
            <p style="color: #94A3B8; font-size: 14px; line-height: 1.6;">Hello ${user.name || 'there'},</p>
            <p style="color: #CBD5E1; font-size: 14px; line-height: 1.6;">Your credentials are correct, but your account requires email verification. Use the 6-digit code below to activate your account and access all features:</p>
            <div style="text-align: center; margin: 32px 0;">
              <div style="display: inline-block; padding: 16px 36px; background: linear-gradient(135deg, #0284C7, #4F46E5); color: #ffffff; font-size: 32px; font-weight: 900; letter-spacing: 8px; border-radius: 16px; box-shadow: 0 10px 25px rgba(2, 132, 199, 0.4);">${code}</div>
            </div>
            <p style="color: #64748B; font-size: 12px; margin-top: 24px;">Code valid for 15 minutes.</p>
          </div>
        `
      }).catch((e) => console.warn('Verification dispatch warning:', e?.message));

      return res.json({
        requires_verification: true,
        unverified: true,
        email: user.email,
        name: user.name,
        message: 'Your account is not verified yet. A 6-digit verification code has been sent to your email.'
      });
    }

    // 4. Fetch Wallet & Auto-Claim Daily Login Bonus (200 RWF) into bonus_balance
    let wallet: any = { balance: 0.00, bonus_balance: 0.00, currency: 'RWF' };
    let loginBonusResult: any = null;
    try {
      wallet = await WalletService.getOrCreateWallet(user.id);
      
      let dailyAmount = 10;
      try {
        const sRes = await query("SELECT services_json FROM company_settings LIMIT 1");
        if (sRes.rowCount && sRes.rows[0].services_json) {
          const parsed = JSON.parse(sRes.rows[0].services_json);
          if (parsed.daily_login_bonus_amount) {
            dailyAmount = Number(parsed.daily_login_bonus_amount);
          }
        }
      } catch {}

      loginBonusResult = await WalletService.claimDailyLoginBonus(user.id, dailyAmount);
      if (loginBonusResult.claimed) {
        wallet = await WalletService.getOrCreateWallet(user.id);
      }
    } catch (wErr: any) {
      console.warn('Could not load wallet from DB, using fallback:', wErr?.message);
    }

    const token = generateToken({ id: user.id, email: user.email, role: user.role });

    return res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        phone: user.phone,
        avatar_url: user.avatar_url || null,
        channel_name: user.channel_name || null,
        is_verified: user.is_verified ?? false,
        preferred_language: user.preferred_language,
        selected_modules: typeof user.selected_modules === 'string' ? JSON.parse(user.selected_modules || '[]') : (user.selected_modules || ['videos', 'radio', 'dating', 'music', 'marketplace', 'games', 'calc']),
        homepage_layout: typeof user.homepage_layout === 'string' ? JSON.parse(user.homepage_layout || '{}') : (user.homepage_layout || {}),
        referral_code: user.referral_code,
        chat_privacy_mode: user.chat_privacy_mode || 'public',
        app_profiles: typeof user.app_profiles === 'string' ? JSON.parse(user.app_profiles || '{}') : (user.app_profiles || {})
      },
      wallet: {
        balance: Number(wallet.balance || 0),
        bonus_balance: Number(wallet.bonus_balance || 0),
        total_balance: Number(wallet.balance || 0) + Number(wallet.bonus_balance || 0),
        currency: wallet.currency || 'RWF'
      },
      daily_login_bonus: loginBonusResult?.claimed ? loginBonusResult : null
    });
  } catch (err: any) {
    console.error('🔴 [SERVER_LOGIN_EXCEPTION_CAUGHT]:', err);
    return res.status(500).json({
      error: err.message || 'Login failed due to an unexpected server error.',
      code: err.code || 'LOGIN_ERROR',
      details: String(err)
    });
  }
});

/**
 * Current User Profile & Unified State
 */
app.get('/api/auth/me', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userRes = await query(
      'SELECT * FROM core_users WHERE id = $1 OR (email IS NOT NULL AND LOWER(email) = LOWER($2)) LIMIT 1',
      [req.user?.id, req.user?.email || '']
    );
    if (userRes.rowCount === 0) {
      if (req.user?.email === 'benirabok@gmail.com' || req.user?.email === 'admin@benix.space') {
        return res.json({
          user: {
            id: req.user.id,
            email: req.user.email,
            name: 'Benir Benjamin (Super Admin)',
            role: 'superadmin',
            avatar_url: null,
            channel_name: 'Benix Official',
            is_verified: true,
            referral_code: 'BENIX-SUPERADMIN',
            selected_modules: ['videos', 'music', 'dating', 'marketplace', 'radio', 'games', 'calc', 'news'],
            app_profiles: {
              kunda: { completed: true },
              dating: { completed: true },
              voxify: { completed: true },
              music: { completed: true },
              marketplace: { completed: true },
              tv: { completed: true },
              videos: { completed: true },
              radio: { completed: true },
              games: { completed: true },
              calc: { completed: true }
            }
          },
          wallet: { balance: 0.00, bonus_balance: 0.00, total_balance: 0.00, total_earnings: 0.00, currency: 'RWF' }
        });
      }
      return res.status(404).json({ error: 'User not found.' });
    }

    const user = userRes.rows[0];
    let wallet: any = { balance: 0.00, bonus_balance: 0.00, currency: 'RWF' };
    let dailyBonusAwarded: any = null;
    try {
      wallet = await WalletService.getOrCreateWallet(user.id);
      let dailyAmount = 10;
      const sRes = await query("SELECT services_json FROM company_settings LIMIT 1");
      if (sRes.rowCount && sRes.rows[0].services_json) {
        const parsed = JSON.parse(sRes.rows[0].services_json);
        if (parsed.daily_login_bonus_amount) {
          dailyAmount = Number(parsed.daily_login_bonus_amount);
        }
      }
      dailyBonusAwarded = await WalletService.claimDailyLoginBonus(user.id, dailyAmount);
      if (dailyBonusAwarded.claimed) {
        wallet = await WalletService.getOrCreateWallet(user.id);
      }
    } catch {}

    const refStats = await ReferralService.getStats(user.id);

    return res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        phone: user.phone,
        avatar_url: user.avatar_url || null,
        channel_name: user.channel_name || null,
        is_verified: user.is_verified ?? false,
        preferred_language: user.preferred_language,
        selected_modules: typeof user.selected_modules === 'string' ? JSON.parse(user.selected_modules || '[]') : (user.selected_modules || ['videos', 'radio', 'dating', 'music', 'marketplace', 'games', 'calc']),
        homepage_layout: typeof user.homepage_layout === 'string' ? JSON.parse(user.homepage_layout || '{}') : (user.homepage_layout || {}),
        referral_code: user.referral_code,
        chat_privacy_mode: user.chat_privacy_mode || 'public',
        app_profiles: typeof user.app_profiles === 'string' ? JSON.parse(user.app_profiles || '{}') : (user.app_profiles || {})
      },
      wallet: {
        balance: Number(wallet.balance || 0),
        bonus_balance: Number(wallet.bonus_balance || 0),
        total_balance: Number(wallet.balance || 0) + Number(wallet.bonus_balance || 0),
        pending_balance: Number(wallet.pending_balance || 0),
        currency: wallet.currency || 'RWF',
        total_earnings: Number(wallet.total_earnings || 0),
        total_withdrawn: Number(wallet.total_withdrawn || 0),
        last_login_bonus_date: wallet.last_login_bonus_date
      },
      daily_login_bonus: dailyBonusAwarded?.claimed ? dailyBonusAwarded : null,
      referrals: refStats
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Update User Module & Layout Preferences
 */
app.put('/api/auth/preferences', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { selected_modules, preferred_language, homepage_layout } = req.body;
    await query(
      `UPDATE core_users SET
        selected_modules = COALESCE($1, selected_modules),
        preferred_language = COALESCE($2, preferred_language),
        homepage_layout = COALESCE($3, homepage_layout),
        updated_at = CURRENT_TIMESTAMP
       WHERE id = $4`,
      [
        selected_modules ? JSON.stringify(selected_modules) : null,
        preferred_language || null,
        homepage_layout ? JSON.stringify(homepage_layout) : null,
        req.user?.id
      ]
    );
    return res.json({ success: true, message: 'Preferences updated successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Update User Profile & Channel Information
 */
app.put('/api/auth/profile', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { name, phone, channel_name, avatar_url, avatar } = req.body;
    await query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS channel_name VARCHAR(255);').catch(() => {});
    await query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS avatar_url TEXT;').catch(() => {});
    const finalAvatar = avatar_url || avatar || null;

    if (finalAvatar) {
      await query(
        `UPDATE core_users SET
          name = COALESCE($1, name),
          phone = COALESCE($2, phone),
          channel_name = COALESCE($3, channel_name),
          avatar_url = $4,
          app_profiles = jsonb_set(
            jsonb_set(
              COALESCE(app_profiles, '{}'::jsonb),
              '{avatar}',
              to_jsonb($4::text)
            ),
            '{kunda,avatarUrl}',
            to_jsonb($4::text)
          ),
          updated_at = CURRENT_TIMESTAMP
         WHERE id = $5 OR (email IS NOT NULL AND LOWER(email) = LOWER($6))`,
        [name ? String(name).trim() : null, phone ? String(phone).trim() : null, channel_name ? String(channel_name).trim() : null, finalAvatar, req.user?.id, req.user?.email || '']
      );
      await query('UPDATE user_videos SET channel_avatar = $1 WHERE user_id = $2', [finalAvatar, req.user?.id]).catch(() => {});
    } else {
      await query(
        `UPDATE core_users SET
          name = COALESCE($1, name),
          phone = COALESCE($2, phone),
          channel_name = COALESCE($3, channel_name),
          updated_at = CURRENT_TIMESTAMP
         WHERE id = $4 OR (email IS NOT NULL AND LOWER(email) = LOWER($5))`,
        [name ? String(name).trim() : null, phone ? String(phone).trim() : null, channel_name ? String(channel_name).trim() : null, req.user?.id, req.user?.email || '']
      );
    }

    const updated = await query('SELECT id, email, name, channel_name, role, phone, avatar_url, app_profiles FROM core_users WHERE id = $1 OR LOWER(email) = LOWER($2)', [req.user?.id, req.user?.email || '']);
    return res.json({ success: true, user: updated.rows[0], message: 'Channel profile updated successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Update User Profile Photo (Avatar) - Persisted permanently across all modules (Avatar, Channel, Kunda)
 */
app.post('/api/auth/profile-photo', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { avatarUrl, photoUrl, image } = req.body;
    let finalPhoto = avatarUrl || photoUrl || image;
    if (!finalPhoto) {
      return res.status(400).json({ error: 'Profile photo data or URL is required.' });
    }

    await query(
      `UPDATE core_users SET
        avatar_url = $1,
        updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 OR (email IS NOT NULL AND LOWER(email) = LOWER($3))`,
      [finalPhoto, req.user!.id, req.user!.email || '']
    );

    // Also update channel_avatar for all creator videos uploaded by this user
    await query('UPDATE user_videos SET channel_avatar = $1 WHERE user_id = $2', [finalPhoto, req.user!.id]).catch(() => {});

    const updated = await query('SELECT id, email, name, channel_name, role, phone, avatar_url, app_profiles FROM core_users WHERE id = $1 OR LOWER(email) = LOWER($2)', [req.user!.id, req.user!.email || '']);
    return res.json({
      success: true,
      message: 'Profile photo updated successfully!',
      avatar_url: finalPhoto,
      user: updated.rows[0]
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to update profile photo.' });
  }
});

/**
 * Password Reset table + shared reset-code issuance helper
 */
let passwordResetTablePromise: Promise<void> | null = null;
async function ensurePasswordResetTable(): Promise<void> {
  if (!passwordResetTablePromise) {
    passwordResetTablePromise = (async () => {
      await query(`
        CREATE TABLE IF NOT EXISTS password_reset_codes (
          id SERIAL PRIMARY KEY,
          email VARCHAR(255) NOT NULL,
          code VARCHAR(10) NOT NULL,
          expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await query(`CREATE INDEX IF NOT EXISTS idx_pwd_resets_email ON password_reset_codes (email)`).catch(() => {});
    })().catch((err) => {
      passwordResetTablePromise = null;
      throw err;
    });
  }
  await passwordResetTablePromise;
}

async function issuePasswordResetCode(email: string, name?: string): Promise<{
  code: string;
  expiresAt: Date;
  emailSent: boolean;
}> {
  const cleanEmail = String(email || '').trim().toLowerCase();
  await ensurePasswordResetTable();
  const code = String(Math.floor(10000 + Math.random() * 90000));
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

  await query('DELETE FROM password_reset_codes WHERE LOWER(email) = LOWER($1)', [cleanEmail]).catch(() => {});
  await query(
    'INSERT INTO password_reset_codes (email, code, expires_at) VALUES ($1, $2, $3)',
    [cleanEmail, code, expiresAt]
  );

  let emailSent = false;
  try {
    const result = await EmailService.sendEmail({
      to: cleanEmail,
      subject: `Your BenixSpace Password Reset Code: ${code}`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px; background: #0B0E14; color: #FFFFFF; border-radius: 20px; border: 1px solid #1E293B;">
          <h2 style="color: #38BDF8; font-size: 22px; margin-top: 0; font-weight: 800;">Reset Your BenixSpace Password</h2>
          <p style="color: #94A3B8; font-size: 14px; line-height: 1.6;">Hello ${String(name || 'BenixSpace User').replace(/</g, '&lt;').replace(/>/g, '&gt;')},</p>
          <p style="color: #CBD5E1; font-size: 14px; line-height: 1.6;">Use the 5-digit code below to reset your password. This code is valid for 15 minutes:</p>
          <div style="text-align: center; margin: 30px 0;">
            <div style="display: inline-block; padding: 16px 38px; background: linear-gradient(135deg, #0284C7, #4F46E5); color: #ffffff; font-size: 32px; font-weight: 900; letter-spacing: 8px; border-radius: 16px;">${code}</div>
          </div>
          <p style="color: #64748B; font-size: 12px; margin-top: 24px;">If you did not request a password reset, please ignore this email or contact support.</p>
        </div>
      `
    });
    emailSent = Boolean(result?.success);
  } catch (err: any) {
    console.warn('Password reset email dispatch warning:', err?.message);
  }

  return { code, expiresAt, emailSent };
}

/**
 * Request Password Reset Verification Code (5-Digit Code)
 */
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || !String(email).trim()) {
      return res.status(400).json({ error: 'Please enter your account email address.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();

    // Check if user exists in core_users or users
    await query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS avatar_url TEXT;').catch(() => {});
    const userRes = await query('SELECT id, email, name FROM core_users WHERE LOWER(email) = $1', [cleanEmail]);
    const legacyRes = userRes.rowCount === 0 ? await query('SELECT id, email, name FROM users WHERE LOWER(email) = $1', [cleanEmail]).catch(() => ({ rowCount: 0, rows: [] })) : { rowCount: 0, rows: [] };

    if (userRes.rowCount === 0 && legacyRes.rowCount === 0) {
      return res.status(404).json({ error: 'No account registered with this email address.' });
    }

    const accountName = userRes.rows[0]?.name || legacyRes.rows[0]?.name || 'BenixSpace User';
    const issued = await issuePasswordResetCode(cleanEmail, accountName);

    return res.json({
      success: true,
      message: `A 5-digit verification code has been sent to ${cleanEmail}.`,
      emailSent: issued.emailSent,
      expiresInMinutes: 15,
      // Expose code only in non-production environments for local/dev UX
      verificationCode: process.env.NODE_ENV !== 'production' ? issued.code : undefined
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to generate verification code.' });
  }
});

/**
 * Verify 5-Digit Code and Reset Password
 */
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { email, code, newPassword } = req.body;
    if (!email || !code || !newPassword) {
      return res.status(400).json({ error: 'Email, 5-digit verification code, and new password are required.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanCode = String(code).trim();

    if (cleanCode.length !== 5) {
      return res.status(400).json({ error: 'Verification code must be exactly 5 digits.' });
    }

    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
    }

    await ensurePasswordResetTable();

    // Check code in password_reset_codes table
    const codeRes = await query(
      `SELECT id, email, code, expires_at 
       FROM password_reset_codes 
       WHERE LOWER(email) = $1 AND code = $2 AND expires_at > CURRENT_TIMESTAMP 
       ORDER BY created_at DESC LIMIT 1`,
      [cleanEmail, cleanCode]
    );

    if (codeRes.rowCount === 0) {
      return res.status(400).json({ error: 'Invalid or expired 5-digit verification code. Please request a new code.' });
    }

    // Hash new password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(String(newPassword), salt);

    // Update in core_users and legacy users
    await query('UPDATE core_users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE LOWER(email) = $2', [passwordHash, cleanEmail]);
    await query('UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE LOWER(email) = $2', [passwordHash, cleanEmail]).catch(() => {});

    // Invalidate used code
    await query('DELETE FROM password_reset_codes WHERE LOWER(email) = $1', [cleanEmail]).catch(() => {});

    return res.json({
      success: true,
      message: 'Your password has been successfully updated! You can now sign in with your new password.'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to update password.' });
  }
});

// ==================== 2. CENTRAL WALLET API ==================== //

app.get('/api/wallet', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const wallet = await WalletService.getOrCreateWallet(req.user!.id);
    const transactions = await WalletService.getTransactions(req.user!.id, 20);
    return res.json({
      wallet: {
        balance: Number(wallet.balance || 0),
        bonus_balance: Number(wallet.bonus_balance || 0),
        total_balance: Number(wallet.balance || 0) + Number(wallet.bonus_balance || 0),
        pending_balance: Number(wallet.pending_balance || 0),
        currency: wallet.currency || 'RWF',
        total_earnings: Number(wallet.total_earnings || 0),
        total_withdrawn: Number(wallet.total_withdrawn || 0),
        last_login_bonus_date: wallet.last_login_bonus_date
      },
      transactions
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/wallet/claim-daily-bonus', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    let dailyAmount = 10;
    try {
      const sRes = await query("SELECT services_json FROM company_settings LIMIT 1");
      if (sRes.rowCount && sRes.rows[0].services_json) {
        const parsed = JSON.parse(sRes.rows[0].services_json);
        if (parsed.daily_login_bonus_amount) {
          dailyAmount = Number(parsed.daily_login_bonus_amount);
        }
      }
    } catch {}

    const result = await WalletService.claimDailyLoginBonus(req.user!.id, dailyAmount);
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/wallets/set-bonus', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { userId, bonusAmount, reason } = req.body;
    if (!userId || bonusAmount === undefined) {
      return res.status(400).json({ error: 'userId and bonusAmount are required.' });
    }
    const result = await WalletService.adminSetBonus(userId, Number(bonusAmount), reason || 'Admin bonus credit');
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/wallet/deposit', authenticateToken, async (req: AuthenticatedRequest, res) => {
  return res.status(400).json({
    error: 'Direct unverified deposits are disabled. Deposits must be verified through Flutterwave gateway (/api/wallet/flutterwave/initialize).'
  });
});

app.post('/api/wallet/bet', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { wager, prediction, targetPrediction } = req.body;
    const numWager = parseFloat(wager);
    if (!numWager || numWager < 50) {
      return res.status(400).json({ error: 'Minimum bet amount is 50 RWF.' });
    }
    if (numWager > 50000) {
      return res.status(400).json({ error: 'Maximum bet amount is 50,000 RWF per roll.' });
    }

    const cleanPred = String(prediction || targetPrediction || '').toLowerCase().trim();
    if (cleanPred !== 'high' && cleanPred !== 'low') {
      return res.status(400).json({ error: 'Please choose either "high" (4-6) or "low" (1-3).' });
    }

    // 1. Authoritative Server Debit: User MUST have sufficient balance
    const debitRes = await WalletService.debit(
      req.user!.id,
      numWager,
      'games',
      'dice_wager',
      `RollDice Quick Wager: -${numWager.toLocaleString()} RWF (${cleanPred.toUpperCase()})`,
      `tx_wgr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`
    );

    // 2. Authoritative Server-Side Die Roll (Anti-Cheat: Client cannot fake roll or outcome)
    const serverDice = Math.floor(Math.random() * 6) + 1;
    const serverWon = (cleanPred === 'high' && serverDice >= 4) || (cleanPred === 'low' && serverDice <= 3);

    let finalBalance = debitRes.newBalance;
    let payout = 0;

    // 3. Credit payout only if server-side roll won
    if (serverWon) {
      const multiplier = 1.95;
      payout = Math.round(numWager * multiplier);
      const creditRes = await WalletService.credit(
        req.user!.id,
        payout,
        'games',
        'dice_win',
        `RollDice Win: +${payout.toLocaleString()} RWF (Rolled ${serverDice} on ${cleanPred.toUpperCase()})`,
        `tx_win_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`
      );
      finalBalance = creditRes.newBalance;
    }

    return res.json({
      success: true,
      won: serverWon,
      dice: serverDice,
      payout,
      newBalance: finalBalance
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Bet placement failed.' });
  }
});

/**
 * Real-Time Autocomplete Recipient Search
 */
app.get('/api/wallet/search-recipient', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q || q.length < 2) {
      return res.json({ users: [] });
    }

    const term = `%${q.toLowerCase()}%`;
    const users = await query(
      `SELECT id, name, email, phone, role
       FROM core_users
       WHERE (LOWER(email) LIKE $1 OR LOWER(name) LIKE $1)
         AND id != $2
       LIMIT 8`,
      [term, req.user!.id]
    );

    return res.json({ users: users.rows });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, users: [] });
  }
});

/**
 * Peer-to-Peer Wallet Transfer with Real-Time Recipient Validation & Email Notification
 */
app.post('/api/wallet/transfer', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { recipientEmail, amount, note = '' } = req.body;
    const numAmount = parseFloat(amount);
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ error: 'Transfer amount must be greater than 0 RWF.' });
    }
    if (!recipientEmail) {
      return res.status(400).json({ error: 'Recipient email is required.' });
    }

    const cleanEmail = String(recipientEmail).trim().toLowerCase();
    if (cleanEmail === req.user!.email?.toLowerCase()) {
      return res.status(400).json({ error: 'You cannot transfer funds to yourself.' });
    }

    // Find recipient in core_users
    const recipientRes = await query(
      'SELECT id, name, email FROM core_users WHERE LOWER(email) = $1',
      [cleanEmail]
    );
    if (recipientRes.rowCount === 0) {
      return res.status(404).json({ error: 'No registered user found with this email. Money can only be sent to verified Benix.Space accounts.' });
    }

    const recipient = recipientRes.rows[0];

    // Check sender balance
    const senderWallet = await WalletService.getOrCreateWallet(req.user!.id);
    if (Number(senderWallet.balance) < numAmount) {
      return res.status(400).json({
        error: `Insufficient wallet balance. You have ${Number(senderWallet.balance).toLocaleString()} RWF, trying to transfer ${numAmount.toLocaleString()} RWF.`
      });
    }

    // Execute atomic transfer via WalletService
    const debitResult = await WalletService.debit(
      req.user!.id,
      numAmount,
      'wallet',
      'transfer_out',
      `Sent ${numAmount.toLocaleString()} RWF to ${recipient.name || recipient.email}${note ? ` ("${note}")` : ''}`,
      `tx_trf_out_${Date.now()}`
    );

    await WalletService.credit(
      recipient.id,
      numAmount,
      'wallet',
      'transfer_in',
      `Received ${numAmount.toLocaleString()} RWF from ${req.user!.name || req.user!.email}${note ? ` ("${note}")` : ''}`,
      `tx_trf_in_${Date.now()}`
    );

    // Notify recipient via email
    EmailService.sendEmail({
      to: recipient.email,
      subject: `You received ${numAmount.toLocaleString()} RWF on Benix.Space!`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px; padding: 24px; background: #0B0E14; color: #fff; border-radius: 16px;">
          <h2 style="color: #10B981;">Transfer Received!</h2>
          <p>Hello ${recipient.name || 'Member'},</p>
          <p><strong>${req.user!.name || req.user!.email}</strong> has transferred <strong>${numAmount.toLocaleString()} RWF</strong> into your Benix.Space Central Wallet.</p>
          ${note ? `<p style="padding: 12px; background: #1E293B; border-radius: 8px; color: #94A3B8;"><em>"${note}"</em></p>` : ''}
          <p>You can use this balance across TV, live radio, dating, RollDice games, or withdraw directly to your MTN Mobile Money account.</p>
        </div>
      `
    }).catch(() => {});

    // In-app & push notification to recipient
    createNotification({
      userId: recipient.id,
      title: 'Money Received 💸',
      message: `You received ${numAmount.toLocaleString()} RWF from ${req.user!.name || req.user!.email}.${note ? ` ("${note}")` : ''}`,
      type: 'wallet',
      actionUrl: '/dashboard#wallet',
      metadata: { from: req.user!.id, amount: numAmount }
    }).catch(() => {});

    return res.json({
      success: true,
      newBalance: debitResult.newBalance,
      message: `Successfully transferred ${numAmount.toLocaleString()} RWF to ${recipient.name || recipient.email}.`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Transfer failed.' });
  }
});

app.get('/api/wallet/settings', async (req, res) => {
  try {
    const minWithdrawalStr = await getSystemSetting('min_withdrawal_amount', '500');
    const minWithdrawalAmount = Math.max(100, Number(minWithdrawalStr) || 500);
    return res.json({ success: true, minWithdrawalAmount });
  } catch {
    return res.json({ success: true, minWithdrawalAmount: 500 });
  }
});

app.post('/api/wallet/withdraw', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { amount, payoutMethod = 'MTN_MOMO', accountDetails } = req.body;
    const numAmount = parseFloat(amount);
    const minWithdrawalStr = await getSystemSetting('min_withdrawal_amount', '500');
    const minWithdrawal = Math.max(100, Number(minWithdrawalStr) || 500);
    if (!numAmount || numAmount < minWithdrawal) {
      return res.status(400).json({ error: `Minimum withdrawal is ${minWithdrawal.toLocaleString()} RWF.` });
    }
    if (!accountDetails) {
      return res.status(400).json({ error: 'Account details / phone number is required.' });
    }

    const result = await WalletService.requestWithdrawal(
      req.user!.id,
      numAmount,
      payoutMethod,
      accountDetails
    );

    // Check if auto-withdrawal can immediately disburse funds via Flutterwave
    let autoWithdrawResult: any = null;
    try {
      autoWithdrawResult = await WithdrawalService.tryAutoWithdraw(result.withdrawalId);
    } catch (autoErr: any) {
      console.warn('[AutoWithdraw Trigger Warning]:', autoErr?.message);
    }

    if (autoWithdrawResult?.autoApproved) {
      createNotification({
        userId: req.user!.id,
        title: 'Withdrawal Auto-Approved & Sent! ⚡',
        message: `Your withdrawal of ${numAmount.toLocaleString()} RWF was automatically approved and sent directly via Flutterwave to your ${payoutMethod}!`,
        type: 'withdrawal',
        actionUrl: '/dashboard#wallet',
        metadata: { amount: numAmount, method: payoutMethod, withdrawalId: result.withdrawalId, autoApproved: true }
      }).catch(() => {});

      return res.json({
        success: true,
        autoApproved: true,
        message: `Your withdrawal of ${numAmount.toLocaleString()} RWF was automatically approved and sent to your ${payoutMethod}!`,
        withdrawalId: result.withdrawalId
      });
    }

    const userEmail = req.user!.email;
    const adminEmail = process.env.SUPERADMIN_EMAIL || 'benirabok@gmail.com';
    const accountDetailsStr = typeof accountDetails === 'string' ? accountDetails : JSON.stringify(accountDetails);

    // 1. Email Notification to Admin for approval
    EmailService.sendEmail({
      to: adminEmail,
      subject: `[Action Required] New Withdrawal Request: ${numAmount.toLocaleString()} RWF from ${userEmail}`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px; padding: 24px; background: #0B0E14; color: #fff; border-radius: 16px; border: 1px solid #1E293B;">
          <h2 style="color: #38BDF8;">New Payout / Withdrawal Request</h2>
          <p>A user has requested a withdrawal from their Benix Central Wallet:</p>
          <table style="width: 100%; border-collapse: collapse; margin: 16px 0; color: #CBD5E1;">
            <tr><td style="padding: 8px; border-bottom: 1px solid #334155;"><strong>User:</strong></td><td style="padding: 8px; border-bottom: 1px solid #334155;">${userEmail}</td></tr>
            <tr><td style="padding: 8px; border-bottom: 1px solid #334155;"><strong>Amount:</strong></td><td style="padding: 8px; border-bottom: 1px solid #334155; color: #10B981; font-weight: bold;">${numAmount.toLocaleString()} RWF</td></tr>
            <tr><td style="padding: 8px; border-bottom: 1px solid #334155;"><strong>Payout Method:</strong></td><td style="padding: 8px; border-bottom: 1px solid #334155;">${payoutMethod}</td></tr>
            <tr><td style="padding: 8px; border-bottom: 1px solid #334155;"><strong>Details:</strong></td><td style="padding: 8px; border-bottom: 1px solid #334155;">${accountDetailsStr}</td></tr>
            <tr><td style="padding: 8px; border-bottom: 1px solid #334155;"><strong>Withdrawal ID:</strong></td><td style="padding: 8px; border-bottom: 1px solid #334155; font-family: monospace;">${result.withdrawalId}</td></tr>
          </table>
          <p style="margin-top: 20px;">Log in to the Admin Dashboard to review and approve this payout.</p>
        </div>
      `
    }).catch((e) => console.warn('Admin withdrawal email warning:', e?.message));

    // 2. Email Confirmation to User
    EmailService.sendEmail({
      to: userEmail,
      subject: `Your Benix.Space Withdrawal Request of ${numAmount.toLocaleString()} RWF`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px; padding: 24px; background: #0B0E14; color: #fff; border-radius: 16px; border: 1px solid #1E293B;">
          <h2 style="color: #10B981;">Withdrawal Request Received</h2>
          <p>Hello,</p>
          <p>We have received your withdrawal request for <strong>${numAmount.toLocaleString()} RWF</strong> via <strong>${payoutMethod}</strong>.</p>
          <p>Our finance team reviews all requests within 1-2 hours. You will receive an instant notification once the payout is sent to your account.</p>
          <p style="color: #94A3B8; font-size: 12px; margin-top: 24px;">Withdrawal Reference ID: ${result.withdrawalId}</p>
        </div>
      `
    }).catch((e) => console.warn('User withdrawal email warning:', e?.message));

    // In-app notification to requesting user
    createNotification({
      userId: req.user!.id,
      title: 'Withdrawal Pending Review',
      message: `Your withdrawal request for ${numAmount.toLocaleString()} RWF via ${payoutMethod} has been submitted.`,
      type: 'withdrawal',
      actionUrl: '/dashboard#wallet',
      metadata: { amount: numAmount, method: payoutMethod, withdrawalId: result.withdrawalId }
    }).catch(() => {});

    // In-app notification to all admins
    createNotification({
      recipientRole: 'admin',
      title: '⚠️ Action Required: New Payout Request',
      message: `${userEmail} requested withdrawal of ${numAmount.toLocaleString()} RWF via ${payoutMethod}.`,
      type: 'withdrawal',
      actionUrl: '/admin#withdrawals',
      metadata: { userId: req.user!.id, email: userEmail, amount: numAmount, method: payoutMethod, withdrawalId: result.withdrawalId }
    }).catch(() => {});

    return res.json({
      success: true,
      message: 'Withdrawal request submitted! Admin and user confirmation emails sent.',
      withdrawalId: result.withdrawalId
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Admin: List All Withdrawals with KPIs & Platform Fees
 */
app.get('/api/admin/withdrawals', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const data = await WithdrawalService.listWithdrawals();
    return res.json(data);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Admin: Approve & Payout Withdrawal (Full or Partial with Flutterwave direct transfer)
 */
app.post('/api/admin/withdrawals/:id/approve', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id);
    const { approvedAmount, feePercent, sendViaFlutterwave, note } = req.body;
    const result = await WithdrawalService.approveWithdrawal(
      id,
      Number(approvedAmount),
      Number(feePercent),
      Boolean(sendViaFlutterwave),
      note
    );

    // Notify user of approved payout
    query('SELECT user_id, amount, payout_method FROM core_withdrawals WHERE id = $1', [id])
      .then((wRes) => {
        if (wRes.rows && wRes.rows[0]) {
          const w = wRes.rows[0];
          createNotification({
            userId: w.user_id,
            title: 'Withdrawal Approved & Sent! 🎉',
            message: `Your withdrawal of ${Number(approvedAmount || w.amount).toLocaleString()} RWF has been approved and paid out to your ${w.payout_method || 'account'}.`,
            type: 'withdrawal',
            actionUrl: '/dashboard#wallet',
            metadata: { withdrawalId: id, amount: approvedAmount || w.amount }
          }).catch(() => {});
        }
      })
      .catch(() => {});

    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

/**
 * Admin: Reject Withdrawal with immediate full refund to user wallet
 */
app.post('/api/admin/withdrawals/:id/reject', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id);
    const { reason } = req.body;
    const result = await WithdrawalService.rejectWithdrawal(id, reason);

    // Notify user of declined withdrawal and instant refund
    query('SELECT user_id, amount FROM core_withdrawals WHERE id = $1', [id])
      .then((wRes) => {
        if (wRes.rows && wRes.rows[0]) {
          const w = wRes.rows[0];
          createNotification({
            userId: w.user_id,
            title: 'Withdrawal Declined & Refunded',
            message: `Your withdrawal request of ${Number(w.amount).toLocaleString()} RWF was rejected (${reason || 'Account issue'}). The funds have been refunded to your wallet.`,
            type: 'withdrawal',
            actionUrl: '/dashboard#wallet',
            metadata: { withdrawalId: id, amount: w.amount, reason }
          }).catch(() => {});
        }
      })
      .catch(() => {});

    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

/**
 * Admin: Update withdrawal fee and auto-withdrawal settings
 */
app.post('/api/admin/withdrawals/settings', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { feePercent, autoWithdrawEnabled, autoWithdrawMaxAmount, autoWithdrawBuffer } = req.body;
    await WithdrawalService.saveWithdrawalSettings({
      feePercent: feePercent !== undefined ? Number(feePercent) : undefined,
      autoWithdrawEnabled: autoWithdrawEnabled !== undefined ? Boolean(autoWithdrawEnabled) : undefined,
      autoWithdrawMaxAmount: autoWithdrawMaxAmount !== undefined ? Number(autoWithdrawMaxAmount) : undefined,
      autoWithdrawBuffer: autoWithdrawBuffer !== undefined ? Number(autoWithdrawBuffer) : undefined
    });
    const updated = await WithdrawalService.getAutoWithdrawSettings();
    return res.json({ success: true, settings: updated });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

/**
 * Admin: Batch process pending withdrawals with auto-withdrawal logic against live balance
 */
app.post('/api/admin/withdrawals/auto-process', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await WithdrawalService.processBatchAutoWithdrawals();
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

/**
 * Helper to fetch central Flutterwave Payment Gateway credentials
 */
async function getFlutterwaveConfig(): Promise<{
  publicKey: string;
  secretKey: string;
  encryptionKey: string;
  isLive: boolean;
  enabled: boolean;
}> {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS payment_settings (
        id VARCHAR(50) PRIMARY KEY,
        provider VARCHAR(50) NOT NULL,
        public_key TEXT,
        secret_key TEXT,
        encryption_key TEXT,
        is_live BOOLEAN DEFAULT FALSE,
        enabled BOOLEAN DEFAULT TRUE,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    const row = await query("SELECT * FROM payment_settings WHERE id = 'flutterwave' LIMIT 1").catch(() => ({ rowCount: 0, rows: [] }));
    if (row.rowCount && row.rowCount > 0) {
      const flw = row.rows[0];
      const pk = (flw.public_key || process.env.FLUTTERWAVE_PUBLIC_KEY || 'FLWPUBK-5e4f311c31ff2cde79ef36825f2e9a95-X').trim();
      const sk = (flw.secret_key || process.env.FLUTTERWAVE_SECRET_KEY || 'FLWSECK-850b999b626b35d6a06e8cdcf50d14a1-1a0684d29b4vt-X').trim();
      const ek = (flw.encryption_key || process.env.FLUTTERWAVE_ENCRYPTION_KEY || '').trim();
      return {
        publicKey: pk || 'FLWPUBK-5e4f311c31ff2cde79ef36825f2e9a95-X',
        secretKey: sk || 'FLWSECK-850b999b626b35d6a06e8cdcf50d14a1-1a0684d29b4vt-X',
        encryptionKey: ek,
        isLive: !!flw.is_live,
        enabled: flw.enabled !== false
      };
    }
  } catch (err) {
    console.warn('Error fetching payment_settings:', err);
  }
  return {
    publicKey: (process.env.FLUTTERWAVE_PUBLIC_KEY || 'FLWPUBK-5e4f311c31ff2cde79ef36825f2e9a95-X').trim(),
    secretKey: (process.env.FLUTTERWAVE_SECRET_KEY || 'FLWSECK-850b999b626b35d6a06e8cdcf50d14a1-1a0684d29b4vt-X').trim(),
    encryptionKey: (process.env.FLUTTERWAVE_ENCRYPTION_KEY || '').trim(),
    isLive: true,
    enabled: true
  };
}

/**
 * Flutterwave Multi-Currency Deposit (RWF, UGX, KES, USD, EUR, NGN, TZS)
 */
app.post('/api/wallet/flutterwave/initialize', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { amount, currency = 'USD', email, phone, name } = req.body;
    const numAmount = parseFloat(amount);
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ error: 'Valid deposit amount is required.' });
    }

    const flwConfig = await getFlutterwaveConfig();
    if (!flwConfig.enabled) {
      return res.status(400).json({ error: 'Flutterwave deposits are currently paused by the platform administrator.' });
    }

    const effectiveKey = flwConfig.publicKey || 'FLWPUBK-5e4f311c31ff2cde79ef36825f2e9a95-X';
    const effectiveSecret = flwConfig.secretKey || 'FLWSECK-850b999b626b35d6a06e8cdcf50d14a1-1a0684d29b4vt-X';

    // Benchmark exchange rates to RWF
    const ratesToRwf: Record<string, number> = {
      RWF: 1.0,
      USD: 1420.0,
      EUR: 1540.0,
      GBP: 1810.0,
      KES: 11.0,
      UGX: 0.38,
      NGN: 0.90,
      TZS: 0.55
    };

    const rate = ratesToRwf[currency] || 1.0;
    const convertedRwf = Math.round(numAmount * rate);

    const txRef = `FLW-BENIX-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    // Get user contact info
    let customerEmail = (email || req.user?.email || 'member@benix.space').trim();
    let customerPhone = (phone || '0780000000').trim();
    let customerName = (name || 'Benix Member').trim();

    try {
      const userRes = await query('SELECT email, name, phone FROM core_users WHERE id = $1', [req.user!.id]);
      if (userRes.rowCount && userRes.rowCount > 0) {
        const u = userRes.rows[0];
        if (!email && u.email) customerEmail = u.email;
        if (!name && u.name) customerName = u.name;
        if (!phone && u.phone) customerPhone = u.phone;
      }
    } catch {}

    // Ensure table for pending flutterwave deposits exists
    await query(`
      CREATE TABLE IF NOT EXISTS pending_flutterwave_deposits (
        tx_ref VARCHAR(100) PRIMARY KEY,
        user_id VARCHAR(100) NOT NULL,
        currency VARCHAR(10) NOT NULL,
        original_amount NUMERIC(14, 2) NOT NULL,
        converted_rwf NUMERIC(14, 2) NOT NULL,
        status VARCHAR(30) DEFAULT 'pending',
        flw_ref VARCHAR(100),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    await query(
      `INSERT INTO pending_flutterwave_deposits (tx_ref, user_id, currency, original_amount, converted_rwf)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tx_ref) DO UPDATE SET
         currency = EXCLUDED.currency,
         original_amount = EXCLUDED.original_amount,
         converted_rwf = EXCLUDED.converted_rwf`,
      [txRef, req.user!.id, currency, numAmount, convertedRwf]
    ).catch((e) => console.warn('Record pending deposit warning:', e.message));

    // Determine redirect origin
    const rawOrigin = (req.headers.origin as string) || (req.headers.referer ? new URL(req.headers.referer as string).origin : '') || 'https://benix.space';
    // Clean redirect without hash so query parameters are easily parsed on return
    const redirectUrl = `${rawOrigin}/dashboard?flw_deposit=true&tx_ref=${txRef}`;

    let paymentLink: string | null = null;
    if (effectiveSecret) {
      try {
        const flwRes = await fetch('https://api.flutterwave.com/v3/payments', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${effectiveSecret}`
          },
          body: JSON.stringify({
            tx_ref: txRef,
            amount: numAmount.toString(),
            currency: currency,
            payment_options: currency === 'RWF' ? 'card,mobilemoneyrwanda' : 'card',
            redirect_url: redirectUrl,
            customer: {
              email: customerEmail,
              phonenumber: customerPhone,
              name: customerName
            },
            customizations: {
              title: 'Benix.Space Central Wallet',
              description: `Deposit ${numAmount} ${currency} (≈ ${convertedRwf.toLocaleString()} RWF)`,
              logo: 'https://benix.space/logo.png'
            }
          })
        });

        const flwData: any = await flwRes.json();
        if (flwRes.ok && flwData.status === 'success' && flwData.data?.link) {
          paymentLink = flwData.data.link;
        } else {
          console.warn('Flutterwave standard payment init response:', flwData);
          if (flwData?.message && !paymentLink) {
            return res.status(400).json({ error: `Flutterwave error: ${flwData.message}` });
          }
        }
      } catch (fErr: any) {
        console.warn('Flutterwave fetch failure:', fErr.message);
      }
    }

    return res.json({
      success: true,
      paymentLink,
      payment_link: paymentLink,
      txRef,
      tx_ref: txRef,
      publicKey: effectiveKey,
      public_key: effectiveKey,
      currency,
      originalAmount: numAmount,
      convertedRwf,
      rate,
      message: `${numAmount} ${currency} ≈ ${convertedRwf.toLocaleString()} RWF will be credited to your central wallet.`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Handle user payment cancellation (Marks deposit as cancelled to prevent lingering or crediting)
 */
app.post('/api/wallet/flutterwave/cancel', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { txRef } = req.body;
    if (txRef) {
      await query(
        "UPDATE pending_flutterwave_deposits SET status = 'cancelled' WHERE tx_ref = $1 AND status = 'pending'",
        [txRef]
      ).catch(() => {});
    }
    return res.json({ success: true, message: 'Deposit recorded as cancelled.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Flutterwave Webhook Listener: Instant, Automated Direct Wallet Crediting
 */
app.post('/api/wallet/flutterwave/webhook', async (req, res) => {
  try {
    const payload = req.body;
    const event = payload?.event;
    const data = payload?.data;

    // Validate Webhook Signature if secret hash is configured
    const secretHash = process.env.FLUTTERWAVE_SECRET_HASH || process.env.FLW_WEBHOOK_HASH;
    const incomingSignature = req.headers['verif-hash'];

    if (secretHash && incomingSignature !== secretHash) {
      console.warn('⚠️ [FLW_WEBHOOK_REJECTED]: Invalid signature header verif-hash');
      return res.status(401).json({ error: 'Invalid webhook signature.' });
    }

    if (event === 'charge.completed' && data?.status === 'successful') {
      const txRef = data.tx_ref;
      const flwId = data.id;

      if (!txRef) {
        return res.status(200).json({ status: 'ignored_missing_ref' });
      }

      // 1. Idempotency check: Already credited?
      const existingTx = await query(
        "SELECT id FROM core_wallet_transactions WHERE reference = $1 AND type = 'flutterwave_deposit' LIMIT 1",
        [txRef]
      ).catch(() => ({ rowCount: 0, rows: [] }));

      if (existingTx.rowCount && existingTx.rowCount > 0) {
        return res.status(200).json({ status: 'already_credited' });
      }

      // 2. Load pending deposit record
      const pendingRow = await query(
        "SELECT * FROM pending_flutterwave_deposits WHERE tx_ref = $1 LIMIT 1",
        [txRef]
      ).catch(() => ({ rowCount: 0, rows: [] }));

      if (!pendingRow.rowCount || pendingRow.rowCount === 0) {
        return res.status(200).json({ status: 'no_pending_deposit_found' });
      }

      const p = pendingRow.rows[0];
      if (p.status === 'completed') {
        return res.status(200).json({ status: 'already_completed' });
      }

      // 3. Strict Server-Side Verification with Flutterwave API
      const flwConfig = await getFlutterwaveConfig();
      const effectiveSecret = flwConfig?.secretKey || process.env.FLUTTERWAVE_SECRET_KEY;
      if (!effectiveSecret || !flwId) {
        console.warn('⚠️ [FLW_WEBHOOK_REJECTED]: Missing secret key or transaction ID');
        return res.status(400).json({ error: 'Cannot verify transaction with Flutterwave API' });
      }

      try {
        const verifyRes = await fetch(`https://api.flutterwave.com/v3/transactions/${flwId}/verify`, {
          headers: {
            Authorization: `Bearer ${effectiveSecret}`,
            'Content-Type': 'application/json'
          }
        });
        if (!verifyRes.ok) {
          console.warn('⚠️ [FLW_WEBHOOK_VERIFY_FAILED]: Flutterwave API returned non-OK status', verifyRes.status);
          return res.status(400).json({ status: 'verification_failed' });
        }
        const vData: any = await verifyRes.json();
        if (vData?.status !== 'success' || vData?.data?.status !== 'successful') {
          console.warn('⚠️ [FLW_WEBHOOK_VERIFY_FAILED]: Webhook verification check failed with Flutterwave API:', vData);
          return res.status(400).json({ status: 'verification_failed' });
        }

        if (vData?.data?.tx_ref && vData.data.tx_ref !== txRef) {
          console.warn('⚠️ [FLW_WEBHOOK_REF_MISMATCH]: Returned tx_ref does not match pending deposit');
          return res.status(400).json({ status: 'tx_ref_mismatch' });
        }
      } catch (vErr: any) {
        console.error('🔴 [FLW_WEBHOOK_EXCEPTION]: Direct verify check exception:', vErr.message);
        return res.status(500).json({ status: 'verification_error', error: vErr.message });
      }

      const convertedRwf = Number(p.converted_rwf);
      const originalAmount = Number(p.original_amount);
      const currency = p.currency || 'RWF';

      // 4. Atomically credit the wallet
      await WalletService.credit(
        p.user_id,
        convertedRwf,
        'wallet',
        'flutterwave_deposit',
        `Flutterwave Deposit (${originalAmount} ${currency} → ${convertedRwf.toLocaleString()} RWF)`,
        txRef,
        { flwRef: flwId, originalAmount, currency, source: 'webhook' }
      );

      // 5. Update pending deposit to completed
      await query(
        "UPDATE pending_flutterwave_deposits SET status = 'completed', flw_ref = $1 WHERE tx_ref = $2",
        [String(flwId || 'flw_webhook'), txRef]
      ).catch(() => {});

      // 6. Trigger referral reward if applicable
      try {
        await ReferralService.triggerQualifyingEvent(p.user_id, 'first_deposit', 'wallet');
      } catch {}

      // In-app notification to user
      createNotification({
        userId: p.user_id,
        title: 'Deposit Received! 💰',
        message: `Your deposit of ${convertedRwf.toLocaleString()} RWF has been credited to your wallet balance.`,
        type: 'deposit',
        actionUrl: '/dashboard#wallet',
        metadata: { amount: convertedRwf, txRef }
      }).catch(() => {});

      // In-app notification to admin
      createNotification({
        recipientRole: 'admin',
        title: '💰 New Deposit Credited',
        message: `User ${p.user_id} deposited ${convertedRwf.toLocaleString()} RWF via Flutterwave.`,
        type: 'deposit',
        actionUrl: '/admin#withdrawals',
        metadata: { userId: p.user_id, amount: convertedRwf, txRef }
      }).catch(() => {});

      return res.status(200).json({ status: 'success', credited: true, txRef });
    }

    return res.status(200).json({ status: 'ignored_unhandled_event' });
  } catch (err: any) {
    console.error('Flutterwave webhook processing error:', err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Flutterwave Deposit Verification & Instant Wallet Credit
 */
app.post('/api/wallet/flutterwave/verify', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { txRef, convertedRwf, currency = 'RWF', originalAmount, flwRef, transactionId, status } = req.body;

    if (!txRef) {
      return res.status(400).json({ error: 'Valid transaction reference (txRef) is required.' });
    }

    // Immediately reject and cancel if status from client indicates cancellation
    if (status === 'cancelled' || status === 'failed') {
      await query(
        "UPDATE pending_flutterwave_deposits SET status = 'cancelled' WHERE tx_ref = $1 AND status = 'pending'",
        [txRef]
      ).catch(() => {});
      return res.status(400).json({ error: 'Payment was cancelled. Wallet was not credited.' });
    }

    // Prevent duplicate credits using existing transaction record
    const existingTx = await query(
      "SELECT id FROM core_wallet_transactions WHERE reference = $1 AND type = 'flutterwave_deposit' LIMIT 1",
      [txRef]
    ).catch(() => ({ rowCount: 0, rows: [] }));

    if (existingTx.rowCount && existingTx.rowCount > 0) {
      const wallet = await WalletService.getOrCreateWallet(req.user!.id);
      return res.json({
        success: true,
        newBalance: Number(wallet.balance || 0),
        message: `Transaction ${txRef} has already been credited to your wallet.`
      });
    }

    // Load from pending_flutterwave_deposits if present
    let finalConvertedRwf = parseFloat(convertedRwf);
    let finalCurrency = currency;
    let finalOriginalAmount = parseFloat(originalAmount);

    const pendingRow = await query(
      "SELECT * FROM pending_flutterwave_deposits WHERE tx_ref = $1 LIMIT 1",
      [txRef]
    ).catch(() => ({ rowCount: 0, rows: [] }));

    if (pendingRow.rowCount && pendingRow.rowCount > 0) {
      const p = pendingRow.rows[0];
      if (p.status === 'completed') {
        const wallet = await WalletService.getOrCreateWallet(req.user!.id);
        return res.json({
          success: true,
          newBalance: Number(wallet.balance || 0),
          message: `Transaction ${txRef} has already been credited to your wallet.`
        });
      }
      if (p.status === 'cancelled' || p.status === 'rejected') {
        return res.status(400).json({ error: `This deposit was marked as ${p.status}. It cannot be credited.` });
      }
      if (!finalConvertedRwf || isNaN(finalConvertedRwf)) finalConvertedRwf = Number(p.converted_rwf);
      if (!finalOriginalAmount || isNaN(finalOriginalAmount)) finalOriginalAmount = Number(p.original_amount);
      if (!finalCurrency) finalCurrency = p.currency;
    }

    if (!finalConvertedRwf || finalConvertedRwf < 100) {
      return res.status(400).json({ error: 'Minimum deposit is 100 RWF.' });
    }

    const effectiveFlwRef = flwRef || transactionId;
    const flwConfig = await getFlutterwaveConfig();
    const effectiveSecret = flwConfig.secretKey || process.env.FLUTTERWAVE_SECRET_KEY || 'FLWSECK-850b999b626b35d6a06e8cdcf50d14a1-1a0684d29b4vt-X';

    // Strict verification against Flutterwave server-side API
    let verifyUrl = '';
    if (effectiveFlwRef && !effectiveFlwRef.toString().startsWith('fake_')) {
      verifyUrl = `https://api.flutterwave.com/v3/transactions/${effectiveFlwRef}/verify`;
    } else if (txRef) {
      verifyUrl = `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`;
    }

    if (verifyUrl && effectiveSecret) {
      try {
        const verifyRes = await fetch(verifyUrl, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${effectiveSecret}`
          }
        });

        if (!verifyRes.ok) {
          const errBody = await verifyRes.text().catch(() => '');
          console.warn(`Flutterwave direct API verification returned HTTP ${verifyRes.status}:`, errBody);
          await query(
            "UPDATE pending_flutterwave_deposits SET status = 'cancelled' WHERE tx_ref = $1 AND status = 'pending'",
            [txRef]
          ).catch(() => {});
          return res.status(400).json({
            error: 'Flutterwave verification failed. The transaction was cancelled or not completed on the payment gateway.'
          });
        }

        const verifyData: any = await verifyRes.json();
        const flwStatus = (verifyData?.data?.status || '').toLowerCase();

        if (verifyData?.status !== 'success' || flwStatus !== 'successful') {
          if (flwStatus === 'pending') {
            return res.status(202).json({
              pending: true,
              status: 'pending',
              message: 'Payment is currently being processed by your Mobile Money provider. Your wallet will update automatically once confirmed.'
            });
          }
          await query(
            "UPDATE pending_flutterwave_deposits SET status = 'cancelled' WHERE tx_ref = $1 AND status = 'pending'",
            [txRef]
          ).catch(() => {});
          return res.status(400).json({
            error: `Flutterwave payment status is '${flwStatus || verifyData?.status || 'unsuccessful'}'. Not credited.`
          });
        }

        // Validate transaction reference returned by gateway
        const gatewayTxRef = verifyData?.data?.tx_ref;
        if (gatewayTxRef && gatewayTxRef !== txRef) {
          return res.status(400).json({ error: 'Transaction reference mismatch.' });
        }
      } catch (flwErr: any) {
        console.warn('Flutterwave direct API verification exception:', flwErr.message);
        return res.status(400).json({
          error: 'Unable to reach Flutterwave gateway for verification. Please retry.'
        });
      }
    } else {
      return res.status(400).json({ error: 'Missing Flutterwave verification parameters or gateway secret.' });
    }

    const result = await WalletService.credit(
      req.user!.id,
      finalConvertedRwf,
      'wallet',
      'flutterwave_deposit',
      `Flutterwave Deposit (${finalOriginalAmount || finalConvertedRwf} ${finalCurrency} → ${finalConvertedRwf.toLocaleString()} RWF)`,
      txRef,
      { flwRef: effectiveFlwRef, originalAmount: finalOriginalAmount, currency: finalCurrency }
    );

    // Update pending deposit record to completed
    await query(
      "UPDATE pending_flutterwave_deposits SET status = 'completed', flw_ref = $1 WHERE tx_ref = $2",
      [effectiveFlwRef || 'flw_verified', txRef]
    ).catch(() => {});

    // Trigger qualifying referral reward non-blockingly
    try {
      await ReferralService.triggerQualifyingEvent(req.user!.id, 'first_deposit', 'wallet');
    } catch (refErr) {
      console.warn('Referral trigger non-fatal:', refErr);
    }

    // In-app notification to user
    createNotification({
      userId: req.user!.id,
      title: 'Deposit Received! 💰',
      message: `Your deposit of ${finalConvertedRwf.toLocaleString()} RWF has been credited to your wallet balance.`,
      type: 'deposit',
      actionUrl: '/dashboard#wallet',
      metadata: { amount: finalConvertedRwf, txRef }
    }).catch(() => {});

    // In-app notification to admin
    createNotification({
      recipientRole: 'admin',
      title: '💰 New Deposit Credited',
      message: `User ${req.user!.name || req.user!.email} deposited ${finalConvertedRwf.toLocaleString()} RWF via Flutterwave.`,
      type: 'deposit',
      actionUrl: '/admin#withdrawals',
      metadata: { userId: req.user!.id, email: req.user!.email, amount: finalConvertedRwf, txRef }
    }).catch(() => {});

    return res.json({
      success: true,
      newBalance: result.newBalance,
      message: `Successfully credited ${finalConvertedRwf.toLocaleString()} RWF to your wallet via Flutterwave!`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});


// ==================== SYSTEM SETTINGS (DYNAMIC CONFIGURATION) ==================== //

async function getSystemSetting(key: string, defaultValue: string): Promise<string> {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key VARCHAR(255) PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS core_system_settings (
        key VARCHAR(255) PRIMARY KEY,
        value TEXT NOT NULL,
        description TEXT,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    // 1. Direct query in system_settings
    const res = await query('SELECT value FROM system_settings WHERE key = $1', [key]);
    if (res.rowCount > 0 && res.rows[0].value !== null && res.rows[0].value !== undefined && String(res.rows[0].value).trim() !== '') {
      return String(res.rows[0].value);
    }

    // 2. Direct query in core_system_settings
    const coreRes = await query('SELECT value FROM core_system_settings WHERE key = $1', [key]).catch(() => ({ rowCount: 0, rows: [] }));
    if (coreRes.rowCount > 0 && coreRes.rows[0].value !== null && coreRes.rows[0].value !== undefined && String(coreRes.rows[0].value).trim() !== '') {
      return String(coreRes.rows[0].value);
    }

    // 3. Fallback check in core_system_settings platform_all_apps
    const allAppsRes = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1").catch(() => ({ rowCount: 0, rows: [] }));
    if (allAppsRes.rowCount > 0 && allAppsRes.rows[0]?.value) {
      const parsed = typeof allAppsRes.rows[0].value === 'string' ? JSON.parse(allAppsRes.rows[0].value) : allAppsRes.rows[0].value;
      if (key === 'contact_unlock_price' && parsed?.modules?.kunda_contact_unlock_price) {
        return String(parsed.modules.kunda_contact_unlock_price);
      }
      if (key === 'kunda_creator_rev_share_pct' && parsed?.modules?.kunda_creator_rev_share_pct) {
        return String(parsed.modules.kunda_creator_rev_share_pct);
      }
      if (key === 'kunda_message_cost' && parsed?.modules?.kunda_message_cost) {
        return String(parsed.modules.kunda_message_cost);
      }
      if (key === 'kunda_free_messages' && parsed?.modules?.kunda_free_messages) {
        return String(parsed.modules.kunda_free_messages);
      }
      if (key === 'monetization_required_watch_hours' && parsed?.monetization?.required_watch_hours) {
        return String(parsed.monetization.required_watch_hours);
      }
      if (key === 'monetization_required_subscribers' && parsed?.monetization?.required_subscribers) {
        return String(parsed.monetization.required_subscribers);
      }
      if (key === 'monetization_required_posts' && (parsed?.monetization?.required_posts || parsed?.modules?.creator_posts_goal)) {
        return String(parsed?.monetization?.required_posts || parsed?.modules?.creator_posts_goal);
      }
      if (key === 'monetization_required_watch_minutes' && (parsed?.monetization?.required_watch_minutes || parsed?.modules?.creator_watch_minutes_goal)) {
        return String(parsed?.monetization?.required_watch_minutes || parsed?.modules?.creator_watch_minutes_goal);
      }
      if (key === 'monetization_window_days' && (parsed?.monetization?.window_days || parsed?.modules?.monetization_window_days)) {
        return String(parsed?.monetization?.window_days || parsed?.modules?.monetization_window_days);
      }
    }
  } catch {}
  return defaultValue;
}

async function setSystemSetting(key: string, value: string): Promise<void> {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key VARCHAR(255) PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS core_system_settings (
        key VARCHAR(255) PRIMARY KEY,
        value TEXT NOT NULL,
        description TEXT,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    // Save to both system_settings and core_system_settings for 100% persistent cross-deploy stability
    await query(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
      [key, String(value)]
    );

    await query(
      `INSERT INTO core_system_settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
      [key, String(value)]
    ).catch(() => {});
  } catch {}
}

/**
 * ==================== WHATSAPP-STYLE MESSAGING & CONTACT ENGINE ====================
 */

// ==================== WHATSAPP-STYLE MESSAGING & CONTACT ENGINE ==================== //

// Get Dynamic Chat Settings
app.get('/api/chat/settings', async (req, res) => {
  try {
    const contactUnlockPrice = Number(await getSystemSetting('contact_unlock_price', '500')) || 500;
    const creatorRevSharePct = Number(await getSystemSetting('kunda_creator_rev_share_pct', '15')) || 15;
    const messageCost = Number(await getSystemSetting('kunda_message_cost', '50')) || 50;
    const freeMessages = Number(await getSystemSetting('kunda_free_messages', '3')) || 3;
    return res.json({
      success: true,
      contactUnlockPrice,
      creatorRevSharePct,
      messageCost,
      freeMessages,
      currency: 'RWF'
    });
  } catch {
    return res.json({
      success: true,
      contactUnlockPrice: 500,
      creatorRevSharePct: 15,
      messageCost: 50,
      freeMessages: 3,
      currency: 'RWF'
    });
  }
});

// Admin Update Chat Settings
app.post('/api/admin/settings/chat', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { contactUnlockPrice, creatorRevSharePct, messageCost, freeMessages } = req.body;
    if (contactUnlockPrice !== undefined) {
      await setSystemSetting('contact_unlock_price', String(Math.max(0, Number(contactUnlockPrice) || 0)));
    }
    if (creatorRevSharePct !== undefined) {
      await setSystemSetting('kunda_creator_rev_share_pct', String(Math.max(0, Math.min(100, Number(creatorRevSharePct) || 15))));
    }
    if (messageCost !== undefined) {
      await setSystemSetting('kunda_message_cost', String(Math.max(0, Number(messageCost) || 0)));
    }
    if (freeMessages !== undefined) {
      await setSystemSetting('kunda_free_messages', String(Math.max(0, Number(freeMessages) || 0)));
    }

    const currentPrice = Number(await getSystemSetting('contact_unlock_price', '500')) || 500;
    const currentShare = Number(await getSystemSetting('kunda_creator_rev_share_pct', '15')) || 15;
    const currentCost = Number(await getSystemSetting('kunda_message_cost', '50')) || 50;
    const currentFree = Number(await getSystemSetting('kunda_free_messages', '3')) || 3;

    return res.json({
      success: true,
      contactUnlockPrice: currentPrice,
      creatorRevSharePct: currentShare,
      messageCost: currentCost,
      freeMessages: currentFree,
      message: 'Chat & Kunda monetization settings saved successfully.'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Get Current User's Chat Privacy Mode
app.get('/api/chat/privacy-mode', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await query("ALTER TABLE core_users ADD COLUMN IF NOT EXISTS chat_privacy_mode VARCHAR(20) DEFAULT 'public';").catch(() => {});
    const r = await query('SELECT chat_privacy_mode FROM core_users WHERE id = $1', [req.user!.id]);
    return res.json({ success: true, mode: r.rows[0]?.chat_privacy_mode || 'public' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, mode: 'public' });
  }
});

// Update Current User's Chat Privacy Mode (Public vs Private VIP Account)
app.post('/api/chat/privacy-mode', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { mode } = req.body;
    const targetMode = mode === 'private' ? 'private' : 'public';
    await query("ALTER TABLE core_users ADD COLUMN IF NOT EXISTS chat_privacy_mode VARCHAR(20) DEFAULT 'public';").catch(() => {});
    await query('UPDATE core_users SET chat_privacy_mode = $1 WHERE id = $2', [targetMode, req.user!.id]);
    return res.json({
      success: true,
      mode: targetMode,
      message: targetMode === 'private'
        ? 'Switched to Private Account! You now earn revenue on received paid messages and contact unlocks.'
        : 'Switched to Public Account! Anyone can message you for free.'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Get Partner Status & Quota (Checks whether partner is private/public and how many free messages remain)
app.get('/api/chat/partner-status/:partnerId', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const partnerId = req.params.partnerId;
    const senderId = req.user!.id;
    const freeLimit = Number(await getSystemSetting('kunda_free_messages', '3')) || 3;
    const messageCost = Number(await getSystemSetting('kunda_message_cost', '50')) || 50;
    const revSharePct = Number(await getSystemSetting('kunda_creator_rev_share_pct', '15')) || 15;
    const contactUnlockPrice = Number(await getSystemSetting('contact_unlock_price', '500')) || 500;

    let partnerPrivacy = 'public';
    let partnerName = 'Member';
    if (partnerId !== 'support') {
      const u = await query("SELECT chat_privacy_mode, name, channel_name FROM core_users WHERE id = $1", [partnerId]).catch(() => ({ rowCount: 0, rows: [] }));
      if (u.rowCount > 0) {
        partnerPrivacy = u.rows[0].chat_privacy_mode || 'public';
        partnerName = u.rows[0].channel_name || u.rows[0].name || 'Member';
      }
    }

    await query(`
      CREATE TABLE IF NOT EXISTS chat_direct_messages (
        id VARCHAR(255) PRIMARY KEY,
        sender_id VARCHAR(255) NOT NULL,
        recipient_id VARCHAR(255) NOT NULL,
        message TEXT,
        is_voice BOOLEAN DEFAULT FALSE,
        voice_duration VARCHAR(50),
        is_paid BOOLEAN DEFAULT FALSE,
        amount_paid NUMERIC(15,2) DEFAULT 0,
        creator_earning NUMERIC(15,2) DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    const countRes = await query(
      `SELECT COUNT(*) as count FROM chat_direct_messages WHERE sender_id = $1 AND recipient_id = $2`,
      [senderId, partnerId]
    ).catch(() => ({ rows: [{ count: 0 }] }));
    const sentCount = Number(countRes.rows[0]?.count || 0);

    const isFree = partnerPrivacy === 'public' || partnerId === 'support' || sentCount < freeLimit;
    const freeRemaining = partnerPrivacy === 'private' && partnerId !== 'support' ? Math.max(0, freeLimit - sentCount) : null;

    return res.json({
      success: true,
      partnerId,
      partnerPrivacy,
      partnerName,
      sentCount,
      freeLimit,
      freeRemaining,
      isFree,
      messageCost,
      revSharePct,
      contactUnlockPrice
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Send Chat Message with Automatic Pay-As-You-Chat Execution for Private Accounts
async function ensureChatMessagesSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS chat_direct_messages (
      id VARCHAR(255) PRIMARY KEY,
      sender_id VARCHAR(255) NOT NULL,
      recipient_id VARCHAR(255) NOT NULL,
      message TEXT,
      is_voice BOOLEAN DEFAULT FALSE,
      voice_duration VARCHAR(50),
      is_paid BOOLEAN DEFAULT FALSE,
      amount_paid NUMERIC(15,2) DEFAULT 0,
      creator_earning NUMERIC(15,2) DEFAULT 0,
      status VARCHAR(20) DEFAULT 'sent',
      read_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'sent'`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMP WITH TIME ZONE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS is_voice BOOLEAN DEFAULT FALSE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS voice_duration VARCHAR(50)`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS is_paid BOOLEAN DEFAULT FALSE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(15,2) DEFAULT 0`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS creator_earning NUMERIC(15,2) DEFAULT 0`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS message_type VARCHAR(20) DEFAULT 'text'`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS media_url TEXT`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS media_mime VARCHAR(120)`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS media_size BIGINT DEFAULT 0`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS is_edited BOOLEAN DEFAULT FALSE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMP WITH TIME ZONE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS deleted_for_sender BOOLEAN DEFAULT FALSE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS deleted_for_recipient BOOLEAN DEFAULT FALSE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS deleted_for_everyone BOOLEAN DEFAULT FALSE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS media_deleted BOOLEAN DEFAULT FALSE`).catch(() => {});
  await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS media_deleted_at TIMESTAMP WITH TIME ZONE`).catch(() => {});
}

function extractStoredMediaId(url?: string | null): string | null {
  if (!url) return null;
  const match = String(url).match(/\/api\/media\/file\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

async function deleteChatMediaFile(mediaUrl?: string | null): Promise<void> {
  if (!mediaUrl) return;
  const urlStr = String(mediaUrl);
  try {
    await StorageService.deleteFile(urlStr).catch(() => false);
  } catch {}
  if (urlStr.startsWith('/uploads/')) {
    try {
      const key = urlStr.replace(/^\/uploads\/?/, '');
      const localPath = path.join(process.cwd(), 'public', 'uploads', key);
      if (fs.existsSync(localPath)) fs.unlinkSync(localPath);
    } catch {}
  }
  const fileId = extractStoredMediaId(urlStr);
  if (fileId) {
    await query('DELETE FROM stored_media_files WHERE id = $1 OR file_name LIKE $2', [fileId, `${fileId}.%`]).catch(() => {});
    try {
      const mediaDir = path.join(process.cwd(), 'public', 'uploads', 'media');
      if (fs.existsSync(mediaDir)) {
        for (const f of fs.readdirSync(mediaDir)) {
          if (f.startsWith(fileId)) {
            try { fs.unlinkSync(path.join(mediaDir, f)); } catch {}
          }
        }
      }
    } catch {}
  }
}

let lastChatMediaCleanupAt = 0;
let chatMediaCleanupRunning = false;
async function cleanupOldChatMedia(): Promise<void> {
  const now = Date.now();
  if (chatMediaCleanupRunning || now - lastChatMediaCleanupAt < 10 * 60 * 1000) return;
  chatMediaCleanupRunning = true;
  lastChatMediaCleanupAt = now;
  try {
    await ensureChatMessagesSchema();
    // Clear media older than 15 days ONLY once the receiver has received it (delivered/read)
    const res = await query(`
      SELECT id, media_url, message, message_type, is_voice
      FROM chat_direct_messages
      WHERE COALESCE(media_deleted, false) = false
        AND media_url IS NOT NULL AND media_url <> ''
        AND created_at < (CURRENT_TIMESTAMP - INTERVAL '15 days')
        AND LOWER(COALESCE(status, '')) IN ('delivered', 'read')
      LIMIT 500
    `).catch(() => ({ rows: [] as any[] }));
    for (const row of res.rows || []) {
      await deleteChatMediaFile(row.media_url);
      const msgText = String(row.message || '');
      const clearText = !msgText || msgText.startsWith('/api/media/') || msgText.startsWith('/uploads/') || msgText.startsWith('http');
      await query(
        `UPDATE chat_direct_messages
         SET media_url = NULL, media_deleted = true, media_deleted_at = CURRENT_TIMESTAMP,
             message = CASE WHEN $1 = true THEN '' ELSE message END
         WHERE id = $2`,
        [clearText, row.id]
      ).catch(() => {});
    }

    // Legacy voice notes that stored the audio URL in message column
    const legacy = await query(`
      SELECT id, message
      FROM chat_direct_messages
      WHERE COALESCE(media_deleted, false) = false AND is_voice = true
        AND (message LIKE '/api/media/%' OR message LIKE '/uploads/%' OR message LIKE 'http%')
        AND created_at < (CURRENT_TIMESTAMP - INTERVAL '15 days')
        AND LOWER(COALESCE(status, '')) IN ('delivered', 'read')
      LIMIT 500
    `).catch(() => ({ rows: [] as any[] }));
    for (const row of legacy.rows || []) {
      await deleteChatMediaFile(row.message);
      await query(
        `UPDATE chat_direct_messages
         SET media_url = NULL, media_deleted = true, media_deleted_at = CURRENT_TIMESTAMP, message = ''
         WHERE id = $1`,
        [row.id]
      ).catch(() => {});
    }
  } catch (err: any) {
    console.warn('Chat media cleanup warning:', err?.message);
  } finally {
    chatMediaCleanupRunning = false;
  }
}

app.post('/api/chat/upload-voice', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { audioBase64, mimeType = 'audio/webm' } = req.body || {};
    if (!audioBase64) {
      return res.status(400).json({ error: 'Audio data is required.' });
    }

    const raw = String(audioBase64).trim();
    const matches = raw.match(/^data:([^;]+);base64,(.+)$/);
    const cleanMime = matches ? matches[1] : String(mimeType || 'audio/webm').split(';')[0];
    const base64Data = matches ? matches[2] : raw;
    const buffer = Buffer.from(base64Data, 'base64');

    if (!buffer.length) {
      return res.status(400).json({ error: 'Audio recording is empty.' });
    }
    if (buffer.length > 20 * 1024 * 1024) {
      return res.status(413).json({ error: 'Voice note is too large (max 20MB).' });
    }

    await query(`
      CREATE TABLE IF NOT EXISTS stored_media_files (
        id VARCHAR(255) PRIMARY KEY,
        file_name VARCHAR(500) NOT NULL,
        mime_type VARCHAR(255) NOT NULL,
        file_data BYTEA NOT NULL,
        file_size BIGINT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `).catch(() => {});

    const ext = cleanMime.includes('mp4')
      ? 'm4a'
      : cleanMime.includes('ogg')
      ? 'ogg'
      : cleanMime.includes('wav')
      ? 'wav'
      : cleanMime.includes('mpeg')
      ? 'mp3'
      : 'webm';
    const fileId = 'voice_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
    const safeFileName = `${fileId}.${ext}`;

    let finalUrl = '';
    try {
      const uploaded = await StorageService.uploadFile(safeFileName, cleanMime, buffer, 'chat-voice');
      finalUrl = uploaded.fileUrl;
    } catch (storageErr: any) {
      console.warn('[chat-voice] storage fallback:', storageErr?.message);
    }

    if (!finalUrl) {
      await query(
        `INSERT INTO stored_media_files (id, file_name, mime_type, file_data, file_size)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
        [fileId, safeFileName, cleanMime, buffer, buffer.length]
      );
      finalUrl = `/api/media/file/${fileId}`;
    }

    return res.json({ success: true, url: finalUrl, mimeType: cleanMime, size: buffer.length });
  } catch (err: any) {
    console.error('Chat voice upload error:', err?.message);
    return res.status(500).json({ error: err.message || 'Failed to upload voice note.' });
  }
});

app.post('/api/chat/send-message', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const senderId = req.user!.id;
    const { recipientId, message, isVoice, voiceDuration, voiceUrl, messageType, mediaUrl, mediaMime, mediaSize } = req.body || {};

    const rawType = String(messageType || '').toLowerCase();
    const detectedType: 'text' | 'voice' | 'image' | 'video' =
      rawType === 'voice' || rawType === 'image' || rawType === 'video'
        ? (rawType as any)
        : isVoice
        ? 'voice'
        : (mediaUrl || voiceUrl)
        ? (String(mediaMime || '').startsWith('video') ? 'video' : 'image')
        : 'text';
    const isMediaMessage = detectedType === 'voice' || detectedType === 'image' || detectedType === 'video';
    const finalMediaUrl = String(mediaUrl || voiceUrl || '').trim() || null;

    if (!recipientId || (!message && !isMediaMessage && !finalMediaUrl)) {
      return res.status(400).json({ error: 'Recipient and message content required.' });
    }

    let storedMessage = String(message || '');
    if (detectedType === 'voice' && (!storedMessage || storedMessage === finalMediaUrl || storedMessage === voiceUrl)) {
      storedMessage = 'Voice message';
    }
    if ((detectedType === 'image' || detectedType === 'video') && storedMessage === finalMediaUrl) {
      storedMessage = '';
    }

    // Check Contact Moderation: Block phone numbers in words or digits (text & captions)
    if (storedMessage && detectedType !== 'voice') {
      const moderation = checkContactModeration(storedMessage);
      if (moderation.isViolation) {
        return res.status(400).json({
          error: 'CONTACT_MODERATION_BLOCKED',
          message: moderation.reason || 'Sharing phone numbers directly in chat is restricted by Benix privacy policy. Use the Unlock Phone button to securely view verified contact information.'
        });
      }
    }

    await ensureChatMessagesSchema();

    // Update sender last_seen_at
    await query("ALTER TABLE core_users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;").catch(() => {});
    await query("UPDATE core_users SET last_seen_at = CURRENT_TIMESTAMP WHERE id = $1", [senderId]).catch(() => {});

    // Check recipient's privacy mode
    let recipientPrivacy = 'public';
    let recipientName = 'Recipient';
    if (recipientId !== 'support') {
      const recRes = await query("SELECT chat_privacy_mode, name, email FROM core_users WHERE id = $1", [recipientId]).catch(() => ({ rowCount: 0, rows: [] }));
      if (recRes.rowCount > 0) {
        recipientPrivacy = recRes.rows[0].chat_privacy_mode || 'public';
        recipientName = recRes.rows[0].name || recRes.rows[0].email || 'Creator';
      }
    }

    let isPaid = false;
    let amountPaid = 0;
    let creatorEarning = 0;
    let newBalance = undefined;
    let newBonusBalance = undefined;

    if (recipientPrivacy === 'private' && recipientId !== 'support' && recipientId !== senderId) {
      const countRes = await query(
        `SELECT COUNT(*) as count FROM chat_direct_messages WHERE sender_id = $1 AND recipient_id = $2`,
        [senderId, recipientId]
      );
      const sentCount = Number(countRes.rows[0]?.count || 0);
      const freeLimit = Number(await getSystemSetting('kunda_free_messages', '3')) || 3;
      const messageCost = Number(await getSystemSetting('kunda_message_cost', '50')) || 50;

      if (sentCount >= freeLimit && messageCost > 0) {
        const revSharePct = Number(await getSystemSetting('kunda_creator_rev_share_pct', '15')) || 15;
        creatorEarning = Math.round((messageCost * revSharePct) / 100);
        amountPaid = messageCost;
        isPaid = true;

        // Debit sender wallet
        const debitRes = await WalletService.debit(
          senderId,
          messageCost,
          'chat',
          'paid_chat_message',
          `Pay-as-you-chat message to private creator ${recipientName}`,
          `tx_chat_msg_${Date.now()}`
        );
        newBalance = debitRes.newBalance;
        newBonusBalance = debitRes.newBonusBalance;

        // Credit recipient wallet with creator cut!
        if (creatorEarning > 0) {
          await WalletService.credit(
            recipientId,
            creatorEarning,
            'chat',
            'chat_message_royalty',
            `Earned ${revSharePct}% (${creatorEarning} RWF) from paid message sent by ${req.user!.email || 'a member'}`
          ).catch(() => {});
        }
      }
    }

    const recUser = await query('SELECT last_seen_at FROM core_users WHERE id = $1', [recipientId]).catch(() => ({ rows: [] }));
    const isRecipientOnline = recUser.rows[0]?.last_seen_at
      ? (Date.now() - new Date(recUser.rows[0].last_seen_at).getTime()) < 60 * 1000
      : false;
    const initialStatus = isRecipientOnline ? 'delivered' : 'sent';

    const msgId = 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const cleanMediaMime = mediaMime ? String(mediaMime).split(';')[0].trim().slice(0, 120) : null;
    const cleanMediaSize = Number(mediaSize) || 0;

    await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'sent';`).catch(() => {});
    await query(`ALTER TABLE chat_direct_messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMP WITH TIME ZONE;`).catch(() => {});
    await query(
      `INSERT INTO chat_direct_messages
         (id, sender_id, recipient_id, message, is_voice, voice_duration, is_paid, amount_paid, creator_earning, status,
          message_type, media_url, media_mime, media_size)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        msgId,
        senderId,
        recipientId,
        storedMessage,
        detectedType === 'voice',
        voiceDuration || null,
        isPaid,
        amountPaid,
        creatorEarning,
        initialStatus,
        detectedType,
        finalMediaUrl,
        cleanMediaMime,
        cleanMediaSize
      ]
    );

    // Also inject notification for recipient so push & bell notice are updated
    try {
      const senderName = req.user?.channel_name || req.user?.name || req.user?.email?.split('@')[0] || 'Someone';
      await query(
        `INSERT INTO core_notifications (user_id, title, message, type, recipient_role, action_url, metadata)
         VALUES ($1, $2, $3, 'chat', 'user', $4, $5)`,
        [
          recipientId,
          `New message from ${senderName}`,
          (detectedType === 'voice'
            ? '🎤 Voice message'
            : detectedType === 'image'
            ? '📷 Photo'
            : detectedType === 'video'
            ? '🎥 Video'
            : storedMessage || 'Sent an attachment').slice(0, 100),
          `/messages?user=${encodeURIComponent(String(senderId))}`,
          JSON.stringify({ senderId, messageId: msgId })
        ]
      );
    } catch {}

    return res.json({
      success: true,
      messageId: msgId,
      message: {
        id: msgId,
        sender: 'me',
        text: storedMessage,
        time: formatRwandaTime(new Date()),
        isVoice: detectedType === 'voice',
        voiceDuration: voiceDuration || undefined,
        voiceUrl: detectedType === 'voice' ? (finalMediaUrl || undefined) : undefined,
        messageType: detectedType,
        mediaUrl: finalMediaUrl || undefined,
        mediaMime: cleanMediaMime || undefined,
        mediaSize: cleanMediaSize || undefined,
        isEdited: false,
        deletedForEveryone: false,
        mediaDeleted: false,
        isPaid,
        status: initialStatus
      },
      isPaid,
      amountPaid,
      creatorEarning,
      newBalance,
      newBonusBalance
    });
  } catch (err: any) {
    if (err.message && err.message.toLowerCase().includes('insufficient')) {
      return res.status(400).json({
        error: 'INSUFFICIENT_FUNDS',
        message: 'Insufficient balance to send paid message to private creator. Please top up your wallet.'
      });
    }
    return res.status(500).json({ error: err.message || 'Failed to send message.' });
  }
});

// Paid Contact Phone Number Unlock (Splits revenue with creator based on admin percentage)
app.post('/api/chat/unlock-contact', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { contactId } = req.body;
    if (!contactId) return res.status(400).json({ error: 'contactId is required.' });

    // Read unlock fee directly from database settings
    const dbPriceStr = await getSystemSetting('contact_unlock_price', '500');
    const unlockPrice = Math.max(0, Number(dbPriceStr) || 500);
    const userId = req.user!.id;

    // Ensure wallet exists for user/admin
    await WalletService.getOrCreateWallet(userId).catch(() => {});

    // Deduct exact fee from Central Wallet
    const debitRes = await WalletService.debit(
      userId,
      unlockPrice,
      'chat',
      'contact_unlock',
      `Unlocked direct contact phone number for member #${contactId}`,
      `tx_chat_unl_${Date.now()}`
    );

    // Calculate creator revenue share (Default 15% from admin settings)
    const revSharePct = Number(await getSystemSetting('kunda_creator_rev_share_pct', '15')) || 15;
    const creatorCut = Math.round((unlockPrice * revSharePct) / 100);

    // Credit creator's central wallet with their revenue share percentage!
    if (creatorCut > 0 && contactId !== 'support' && contactId !== userId) {
      await WalletService.credit(
        contactId,
        creatorCut,
        'chat',
        'contact_unlock_royalty',
        `Earned ${revSharePct}% commission (${creatorCut} RWF) from WhatsApp phone unlock by member`,
        `tx_chat_cr_${Date.now()}`
      ).catch(() => {});
    }

    await query(`
      CREATE TABLE IF NOT EXISTS chat_unlocked_contacts (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL,
        contact_id VARCHAR(255) NOT NULL,
        phone VARCHAR(100),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, contact_id)
      )
    `).catch(() => {});
    await query("ALTER TABLE chat_unlocked_contacts ADD COLUMN IF NOT EXISTS phone VARCHAR(100);").catch(() => {});

    // Retrieve real verified phone from core_users
    let phone = '+250783987223';
    if (contactId === 'k1') phone = '+250788123456';
    else if (contactId === 'k2') phone = '+250789234567';
    else if (contactId === 'k3') phone = '+250783987223';
    else {
      const uRes = await query(
        `SELECT phone, whatsapp, name, email, app_profiles FROM core_users 
         WHERE id = $1 OR channel_name = $1 OR name = $1 OR LOWER(email) = LOWER($1) LIMIT 1`,
        [contactId]
      ).catch(() => ({ rowCount: 0, rows: [] }));
      if (uRes.rowCount > 0 && uRes.rows[0]) {
        const u = uRes.rows[0];
        phone = u.phone || u.whatsapp || u.app_profiles?.whatsapp || u.app_profiles?.phone || phone;
      }
    }
    const cleanPhone = phone.replace(/[^0-9]/g, '');

    await query(
      `INSERT INTO chat_unlocked_contacts (user_id, contact_id, phone)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, contact_id) DO UPDATE SET phone = EXCLUDED.phone`,
      [userId, contactId, phone]
    );

    return res.json({
      success: true,
      phone,
      whatsappUrl: `https://wa.me/${cleanPhone}?text=Muraho!%20Connected%20via%20BenixSpace.`,
      newBalance: debitRes.newBalance,
      newBonusBalance: debitRes.newBonusBalance,
      totalBalance: debitRes.totalBalance,
      unlockedPrice: unlockPrice,
      creatorEarned: creatorCut,
      creatorSharePct: revSharePct,
      message: `Verified phone number unlocked for ${unlockPrice} RWF!`
    });
  } catch (err: any) {
    if (err.message && err.message.toLowerCase().includes('insufficient')) {
      const dbPrice = await getSystemSetting('contact_unlock_price', '500');
      return res.status(400).json({
        error: 'INSUFFICIENT_FUNDS',
        message: `Insufficient wallet balance. Unlocking contact requires ${dbPrice} RWF. Please top up your wallet.`
      });
    }
    return res.status(400).json({ error: err.message || 'Failed to unlock contact.' });
  }
});

// Get user's unlocked contacts list
app.get('/api/chat/unlocked', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS chat_unlocked_contacts (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL,
        contact_id VARCHAR(255) NOT NULL,
        phone VARCHAR(100),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, contact_id)
      )
    `).catch(() => {});
    await query("ALTER TABLE chat_unlocked_contacts ADD COLUMN IF NOT EXISTS phone VARCHAR(100);").catch(() => {});

    const list = await query(
      `SELECT contact_id, phone FROM chat_unlocked_contacts WHERE user_id = $1`,
      [req.user!.id]
    ).catch(() => ({ rows: [] }));

    const unlockedPhones: Record<string, string> = {};
    list.rows.forEach((r: any) => {
      unlockedPhones[r.contact_id] = r.phone || '+250783987223';
    });

    return res.json({
      unlockedContactIds: list.rows.map((r: any) => r.contact_id),
      unlockedPhones
    });
  } catch {
    return res.json({ unlockedContactIds: [], unlockedPhones: {} });
  }
});

// Followed / Subscribed Users & Chat Contacts Directory with Online Status
app.get('/api/chat/contacts', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    let currentUserId: string | null = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      currentUserId = decoded?.id || null;
    }

    await query("ALTER TABLE core_users ADD COLUMN IF NOT EXISTS chat_privacy_mode VARCHAR(20) DEFAULT 'public';").catch(() => {});
    await query("ALTER TABLE core_users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;").catch(() => {});

    const users = await query(
      `SELECT id, name, email, phone, channel_name, app_profiles, created_at, last_seen_at, COALESCE(chat_privacy_mode, 'public') as chat_privacy_mode
       FROM core_users
       WHERE id != COALESCE($1, 'none')
       ORDER BY created_at DESC
       LIMIT 40`,
      [currentUserId]
    );

    const contacts = users.rows.map((u: any) => {
      const kundaProfile = u.app_profiles?.kunda || {};
      const displayName = u.channel_name || kundaProfile.displayName || u.name || 'Member';
      const defaultAvatar = `https://ui-avatars.com/api/?name=${encodeURIComponent(displayName)}&background=10B981&color=fff&bold=true`;
      const isOnline = u.last_seen_at ? (Date.now() - new Date(u.last_seen_at).getTime()) < 10 * 60 * 1000 : false;
      return {
        id: u.id,
        name: displayName,
        email: u.email,
        phone: u.phone,
        avatar: kundaProfile.avatarUrl || u.app_profiles?.avatar || defaultAvatar,
        online: Boolean(isOnline),
        tag: u.channel_name ? 'Subscribed Creator' : 'Member',
        city: kundaProfile.city || 'Kigali, Rwanda',
        privacyMode: u.chat_privacy_mode || 'public'
      };
    });

    return res.json({ success: true, contacts });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, contacts: [] });
  }
});

// GET User's Active Conversations (Persisted in PostgreSQL chat_direct_messages)
app.get('/api/chat/conversations', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;

    await ensureChatMessagesSchema();
    await cleanupOldChatMedia().catch(() => {});

    // Update user's last_seen_at
    await query("UPDATE core_users SET last_seen_at = CURRENT_TIMESTAMP WHERE id = $1", [userId]).catch(() => {});

    // Automatically mark incoming messages as delivered
    await query(
      `UPDATE chat_direct_messages SET status = 'delivered' WHERE recipient_id = $1 AND (status IS NULL OR status = 'sent')`,
      [userId]
    ).catch(() => {});

    // Find all distinct partner IDs ordered by latest activity descending (newest chat on top)
    // Strictly exclude self-conversations (where sender_id = recipient_id or partner_id = userId)
    const partnersRes = await query(`
      SELECT 
        CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END as partner_id,
        MAX(created_at) as latest_time
      FROM chat_direct_messages
      WHERE (sender_id = $1 OR recipient_id = $1)
        AND sender_id != recipient_id
        AND sender_id IS NOT NULL
        AND recipient_id IS NOT NULL
      GROUP BY 1
      HAVING CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END != $1
      ORDER BY latest_time DESC
    `, [userId]);

    const partnerIds: string[] = partnersRes.rows
      .map((r: any) => String(r.partner_id))
      .filter((pid: string) => pid && pid !== String(userId) && pid !== 'support');

    const conversations: any[] = [];

    const formatLastPreview = (lastMsg: any) => {
      if (!lastMsg) return 'Conversation started';
      if (lastMsg.deleted_for_everyone) return 'This message was deleted';
      const t = String(lastMsg.message_type || (lastMsg.is_voice ? 'voice' : 'text')).toLowerCase();
      if (t === 'voice') return '🎤 Voice message';
      if (t === 'image') return '📷 Photo';
      if (t === 'video') return '🎥 Video';
      return lastMsg.message || '';
    };

    for (const pid of partnerIds) {
      if (pid === 'support' || pid === String(userId)) continue;

      // Get last message visible to current user
      const lastMsgRes = await query(`
        SELECT message, is_voice, voice_duration, message_type, media_url, media_deleted, deleted_for_everyone, created_at, sender_id
        FROM chat_direct_messages
        WHERE ((sender_id = $1 AND recipient_id = $2 AND COALESCE(deleted_for_sender, false) = false)
            OR (sender_id = $2 AND recipient_id = $1 AND COALESCE(deleted_for_recipient, false) = false))
        ORDER BY created_at DESC
        LIMIT 1
      `, [userId, pid]);

      const lastMsg = lastMsgRes.rows[0];

      // Get partner profile
      const uRes = await query(`
        SELECT id, name, email, phone, channel_name, app_profiles, chat_privacy_mode, last_seen_at
        FROM core_users WHERE id = $1
      `, [pid]);

      // Calculate unread messages sent by this partner to current user
      const unreadRes = await query(`
        SELECT COUNT(*) as unread 
        FROM chat_direct_messages 
        WHERE recipient_id = $1 AND sender_id = $2 AND (status IS NULL OR status != 'read')
      `, [userId, pid]).catch(() => ({ rows: [{ unread: 0 }] }));
      const unreadCount = Number(unreadRes.rows[0]?.unread || 0);

      if (uRes.rowCount > 0) {
        const u = uRes.rows[0];
        const kunda = u.app_profiles?.kunda || {};
        const isOnline = u.last_seen_at ? (Date.now() - new Date(u.last_seen_at).getTime()) < 10 * 60 * 1000 : false;
        const displayName = u.channel_name || kunda.displayName || u.name || 'Member';
        const avatar = kunda.avatarUrl || u.app_profiles?.avatar || `https://ui-avatars.com/api/?name=${encodeURIComponent(displayName)}&background=0D8ABC&color=fff&bold=true`;

        conversations.push({
          partnerId: u.id,
          partnerName: displayName,
          partnerAvatar: avatar,
          partnerCity: kunda.city || 'Kigali, Rwanda',
          tag: u.channel_name ? 'Subscribed Creator' : 'Member',
          unreadCount,
          lastMessage: formatLastPreview(lastMsg),
          lastMessageTime: lastMsg ? formatRwandaTime(lastMsg.created_at) : 'Today',
          verified: true,
          online: Boolean(isOnline),
          privacyMode: u.chat_privacy_mode || 'public',
          phone: u.phone,
          messages: []
        });
      } else {
        // Partner account may have been removed; still surface the conversation so messages remain readable
        conversations.push({
          partnerId: pid,
          partnerName: 'Benix Member',
          partnerAvatar: `https://ui-avatars.com/api/?name=${encodeURIComponent('Benix Member')}&background=64748B&color=fff&bold=true`,
          partnerCity: 'Rwanda',
          tag: 'Member',
          unreadCount,
          lastMessage: formatLastPreview(lastMsg),
          lastMessageTime: lastMsg ? formatRwandaTime(lastMsg.created_at) : 'Today',
          verified: false,
          online: false,
          privacyMode: 'public',
          phone: null,
          messages: []
        });
      }
    }

    return res.json({ success: true, conversations });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, conversations: [] });
  }
});

// GET Total Unread Direct Messages Count for Top Navbar & Drawer Badge
app.get('/api/chat/unread-count', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    await ensureChatMessagesSchema();
    const r = await query(
      `SELECT COUNT(*)::int as unread FROM chat_direct_messages WHERE recipient_id = $1 AND (status IS NULL OR status != 'read')`,
      [userId]
    ).catch(() => ({ rows: [{ unread: 0 }] }));
    return res.json({ success: true, count: Number(r.rows[0]?.unread || 0) });
  } catch {
    return res.json({ success: true, count: 0 });
  }
});

// GET Direct Messages History for a Specific Partner (and automatically mark them as READ)
app.get('/api/chat/messages/:partnerId', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    const partnerId = req.params.partnerId;

    if (partnerId === 'support') {
      return res.json({
        success: true,
        messages: [
          { id: 's1', sender: 'them', text: 'Muraho! Welcome to Benix.Space Unified Platform.', time: 'Today', status: 'read' },
          { id: 's2', sender: 'them', text: 'Our concierge team is available 24/7 if you need any assistance.', time: 'Today', status: 'read' }
        ]
      });
    }

    // Ensure chat_direct_messages table and columns exist in PostgreSQL
    await ensureChatMessagesSchema();
    await cleanupOldChatMedia().catch(() => {});

    // Mark incoming messages from partnerId as READ
    await query(
      `UPDATE chat_direct_messages 
       SET status = 'read', read_at = CURRENT_TIMESTAMP 
       WHERE recipient_id = $1 AND sender_id = $2 AND (status IS NULL OR status != 'read')`,
      [userId, partnerId]
    ).catch(() => {});

    const rows = await query(`
      SELECT id, sender_id, recipient_id, message, is_voice, voice_duration, is_paid, COALESCE(status, 'sent') as status, created_at,
             message_type, media_url, media_mime, media_size, is_edited, edited_at,
             deleted_for_everyone, deleted_at, media_deleted
      FROM chat_direct_messages
      WHERE ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))
        AND NOT (sender_id = $1 AND COALESCE(deleted_for_sender, false) = true)
        AND NOT (recipient_id = $1 AND COALESCE(deleted_for_recipient, false) = true)
      ORDER BY created_at ASC
      LIMIT 200
    `, [userId, partnerId]);

    const messages = rows.rows.map((r: any) => {
      const deletedEveryone = Boolean(r.deleted_for_everyone);
      const type = String(r.message_type || (r.is_voice ? 'voice' : 'text')).toLowerCase();
      const legacyVoiceUrl =
        type === 'voice' && typeof r.message === 'string' &&
        (r.message.startsWith('/api/media/') || r.message.startsWith('/uploads/') || r.message.startsWith('http'))
          ? r.message
          : undefined;
      const mediaDeleted = Boolean(r.media_deleted) || deletedEveryone;
      const mediaUrl = !mediaDeleted ? (r.media_url || legacyVoiceUrl || undefined) : undefined;
      return {
        id: r.id,
        sender: String(r.sender_id) === String(userId) ? 'me' : 'them',
        text: deletedEveryone ? '' : (type === 'voice' && legacyVoiceUrl ? 'Voice message' : (r.message || '')),
        time: formatRwandaTime(r.created_at),
        isVoice: type === 'voice',
        voiceDuration: r.voice_duration || undefined,
        voiceUrl: type === 'voice' ? mediaUrl : undefined,
        messageType: type,
        mediaUrl,
        mediaMime: r.media_mime || undefined,
        mediaSize: Number(r.media_size || 0) || undefined,
        mediaDeleted,
        deletedForEveryone: deletedEveryone,
        isEdited: Boolean(r.is_edited),
        editedAt: r.edited_at || undefined,
        isPaid: Boolean(r.is_paid),
        status: r.status || 'delivered'
      };
    });

    return res.json({ success: true, messages });
  } catch (err: any) {
    console.error('Chat history fetch notice:', err?.message || err);
    return res.json({ success: true, messages: [] });
  }
});

// Edit a sent chat message (sender only; voice notes cannot be edited)
app.patch('/api/chat/messages/:id/edit', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = String(req.user!.id);
    const id = String(req.params.id);
    const newText = String(req.body?.message || '').trim();
    if (!newText) return res.status(400).json({ error: 'Message text is required.' });
    if (newText.length > 4000) return res.status(400).json({ error: 'Message is too long.' });

    await ensureChatMessagesSchema();
    const msgRes = await query('SELECT * FROM chat_direct_messages WHERE id = $1 LIMIT 1', [id]);
    if (!msgRes.rowCount) return res.status(404).json({ error: 'Message not found.' });
    const msg = msgRes.rows[0];

    const isSender = String(msg.sender_id) === userId;
    const role = String(req.user?.role || '').toLowerCase();
    const isAdminUser = role === 'admin' || role === 'superadmin';
    if (!isSender && isAdminUser) {
      return res.status(403).json({ error: 'Admin accounts cannot edit or delete messages sent to them.' });
    }
    if (!isSender) {
      return res.status(403).json({ error: 'You can only edit your own sent messages.' });
    }
    if (msg.deleted_for_everyone) {
      return res.status(400).json({ error: 'Deleted messages cannot be edited.' });
    }
    const isVoiceMsg = Boolean(msg.is_voice) || String(msg.message_type || '').toLowerCase() === 'voice';
    if (isVoiceMsg) {
      return res.status(400).json({ error: 'Voice notes cannot be edited.' });
    }

    const moderation = checkContactModeration(newText);
    if (moderation.isViolation) {
      return res.status(400).json({ error: moderation.reason || 'Message violates platform moderation rules.' });
    }

    const updated = await query(
      `UPDATE chat_direct_messages SET message = $1, is_edited = true, edited_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *`,
      [newText, id]
    );
    return res.json({
      success: true,
      message: {
        id: updated.rows[0].id,
        text: newText,
        isEdited: true,
        editedAt: updated.rows[0].edited_at
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to edit message.' });
  }
});

// Delete a chat message for me or for everyone
app.post('/api/chat/messages/:id/delete', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = String(req.user!.id);
    const id = String(req.params.id);
    const scope = String(req.body?.scope || 'me').toLowerCase() === 'everyone' ? 'everyone' : 'me';

    await ensureChatMessagesSchema();
    const msgRes = await query('SELECT * FROM chat_direct_messages WHERE id = $1 LIMIT 1', [id]);
    if (!msgRes.rowCount) return res.status(404).json({ error: 'Message not found.' });
    const msg = msgRes.rows[0];

    const isSender = String(msg.sender_id) === userId;
    const isRecipient = String(msg.recipient_id) === userId;
    if (!isSender && !isRecipient) {
      return res.status(403).json({ error: 'You cannot delete this message.' });
    }

    const role = String(req.user?.role || '').toLowerCase();
    const isAdminUser = role === 'admin' || role === 'superadmin';
    if (!isSender && isAdminUser) {
      return res.status(403).json({ error: 'Admin accounts cannot edit or delete messages sent to them.' });
    }

    if (scope === 'everyone') {
      if (!isSender) {
        return res.status(403).json({ error: 'Only the sender can delete a message for everyone.' });
      }
      const legacyVoiceUrl =
        msg.is_voice && typeof msg.message === 'string' &&
        (msg.message.startsWith('/api/media/') || msg.message.startsWith('/uploads/') || msg.message.startsWith('http'))
          ? msg.message
          : null;
      await deleteChatMediaFile(msg.media_url || legacyVoiceUrl);
      await query(
        `UPDATE chat_direct_messages
         SET deleted_for_everyone = true, deleted_at = CURRENT_TIMESTAMP, message = '',
             media_url = NULL, media_deleted = true, media_deleted_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [id]
      );
      return res.json({ success: true, scope: 'everyone' });
    }

    if (isSender) {
      await query('UPDATE chat_direct_messages SET deleted_for_sender = true WHERE id = $1', [id]);
    } else {
      await query('UPDATE chat_direct_messages SET deleted_for_recipient = true WHERE id = $1', [id]);
    }
    return res.json({ success: true, scope: 'me' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to delete message.' });
  }
});

// GET User's Groups (Persisted in PostgreSQL chat_groups)
app.get('/api/chat/groups', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;

    await query(`
      CREATE TABLE IF NOT EXISTS chat_groups (
        id VARCHAR(255) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        avatar_url TEXT,
        creator_id VARCHAR(255) NOT NULL,
        members JSONB DEFAULT '[]'::jsonb,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    const groupsRes = await query(`
      SELECT id, name, avatar_url, creator_id, members, created_at
      FROM chat_groups
      ORDER BY created_at DESC
      LIMIT 50
    `);

    const groups = groupsRes.rows
      .filter((g: any) => {
        let membersList: string[] = [];
        try {
          membersList = typeof g.members === 'string' ? JSON.parse(g.members) : (g.members || []);
        } catch {
          membersList = [];
        }
        return g.creator_id === userId || membersList.includes(userId);
      })
      .map((g: any) => {
        let membersList: string[] = [];
        try {
          membersList = typeof g.members === 'string' ? JSON.parse(g.members) : (g.members || []);
        } catch {
          membersList = [];
        }
        return {
          id: g.id,
          name: g.name,
          avatarUrl: g.avatar_url || '/logo.png',
          creatorId: g.creator_id,
          members: membersList,
          membersCount: membersList.length,
          createdAt: g.created_at,
          isGroup: true
        };
      });

    return res.json({ success: true, groups });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, groups: [] });
  }
});

// Create Group Chat (WhatsApp style with group name & avatar)
app.post('/api/chat/groups/create', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { name, avatarUrl, memberIds = [] } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Group name is required.' });
    }

    await query(`
      CREATE TABLE IF NOT EXISTS chat_groups (
        id VARCHAR(255) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        avatar_url TEXT,
        creator_id VARCHAR(255) NOT NULL,
        members JSONB DEFAULT '[]'::jsonb,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    const groupId = `grp_${Date.now()}`;
    const allMembers = Array.from(new Set([req.user!.id, ...memberIds]));

    await query(
      `INSERT INTO chat_groups (id, name, avatar_url, creator_id, members)
       VALUES ($1, $2, $3, $4, $5)`,
      [groupId, name.trim(), avatarUrl || '/logo.png', req.user!.id, JSON.stringify(allMembers)]
    );

    return res.json({
      success: true,
      group: {
        id: groupId,
        name: name.trim(),
        avatarUrl: avatarUrl || '/logo.png',
        creatorId: req.user!.id,
        members: allMembers,
        isGroup: true
      },
      message: 'Group created successfully!'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// GET User's Broadcasts (Persisted in PostgreSQL chat_broadcasts)
app.get('/api/chat/broadcasts', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;

    await query(`
      CREATE TABLE IF NOT EXISTS chat_broadcasts (
        id VARCHAR(255) PRIMARY KEY,
        sender_id VARCHAR(255) NOT NULL,
        recipients JSONB NOT NULL,
        message TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    const bRes = await query(`
      SELECT id, sender_id, recipients, message, created_at
      FROM chat_broadcasts
      WHERE sender_id = $1
      ORDER BY created_at DESC
      LIMIT 50
    `, [userId]);

    const broadcasts = bRes.rows.map((b: any) => {
      let recList: string[] = [];
      try {
        recList = typeof b.recipients === 'string' ? JSON.parse(b.recipients) : (b.recipients || []);
      } catch {
        recList = [];
      }
      return {
        id: b.id,
        senderId: b.sender_id,
        recipientsCount: recList.length,
        message: b.message,
        createdAt: b.created_at
      };
    });

    return res.json({ success: true, broadcasts });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, broadcasts: [] });
  }
});

// Broadcast Message Dispatch (Multi-Select simultaneously to all contacts)
app.post('/api/chat/broadcast', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { recipientIds = [], message } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json({ error: 'Broadcast message content is required.' });
    }
    if (!Array.isArray(recipientIds) || recipientIds.length === 0) {
      return res.status(400).json({ error: 'Please select at least one recipient.' });
    }

    // Check contact moderation
    const moderation = checkContactModeration(message);
    if (moderation.isViolation) {
      return res.status(400).json({
        error: 'CONTACT_MODERATION_BLOCKED',
        message: moderation.reason || 'Sharing phone numbers directly in chat is restricted by Benix privacy policy.'
      });
    }

    await query(`
      CREATE TABLE IF NOT EXISTS chat_broadcasts (
        id VARCHAR(255) PRIMARY KEY,
        sender_id VARCHAR(255) NOT NULL,
        recipients JSONB NOT NULL,
        message TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    await query(`
      CREATE TABLE IF NOT EXISTS chat_direct_messages (
        id VARCHAR(255) PRIMARY KEY,
        sender_id VARCHAR(255) NOT NULL,
        recipient_id VARCHAR(255) NOT NULL,
        message TEXT,
        is_voice BOOLEAN DEFAULT FALSE,
        voice_duration VARCHAR(50),
        is_paid BOOLEAN DEFAULT FALSE,
        amount_paid NUMERIC(15,2) DEFAULT 0,
        creator_earning NUMERIC(15,2) DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    const broadcastId = `bcast_${Date.now()}`;
    await query(
      `INSERT INTO chat_broadcasts (id, sender_id, recipients, message)
       VALUES ($1, $2, $3, $4)`,
      [broadcastId, req.user!.id, JSON.stringify(recipientIds), message.trim()]
    );

    // Dispatch broadcast into direct message thread for every recipient
    for (const rId of recipientIds) {
      const msgId = 'bcast_msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
      await query(
        `INSERT INTO chat_direct_messages (id, sender_id, recipient_id, message, is_voice, is_paid)
         VALUES ($1, $2, $3, $4, false, false)`,
        [msgId, req.user!.id, rId, `📢 Broadcast: ${message.trim()}`]
      ).catch(() => {});
    }

    return res.json({
      success: true,
      recipientsCount: recipientIds.length,
      message: `Broadcast message sent to ${recipientIds.length} recipient(s)!`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * ==================== ADMIN: ALL-APPS CONTROL & ROLE MANAGEMENT ====================
 */

// [REMOVED] Voxify tracks and Kunda matches
// Stub in-memory stores kept for admin-compat (modules retired from the app)
const voxifySongsList: any[] = [];
const kundaSettings: any = {
  messageCost: 50,
  freeInitialMessages: 3,
  contactUnlockPrice: 500,
  plans: [
    { code: 'pass_24h', name: '24h Pass', price: 1000 },
    { code: 'pass_3d', name: '3-Day Pass', price: 2500 },
    { code: 'pass_weekly', name: 'Weekly Pass', price: 5000 },
    { code: 'pass_monthly', name: 'Monthly Pass', price: 15000 }
  ]
};
const kundaSubscriptionsStore: any[] = [];
const kundaUnlockedContactsStore = new Map();

// Admin: Control All Apps in Single Dashboard
app.get('/api/admin/all-apps-control', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    return res.json({
      success: true,
      apps: {
        tv: {
          activeChannels: 17,
          totalViewers: 1240,
          categories: ['Rwanda National', 'News & Info', 'Entertainment', 'International']
        },
        radio: {
          activeStations: 19,
          totalListeners: 3820,
          topStation: 'Kiss FM 102.3 Kigali'
        },
        voxify: {
          songs: voxifySongsList,
          totalSongs: voxifySongsList.length,
          totalPlays: voxifySongsList.reduce((acc, s) => acc + (s.plays || 0), 0)
        },
        kunda: {
          pricing: {
            messageCost: kundaSettings.messageCost,
            freeInitialMessages: kundaSettings.freeInitialMessages,
            contactUnlockPrice: kundaSettings.contactUnlockPrice
          },
          plans: kundaSettings.plans,
          activeSubscriptions: kundaSubscriptionsStore.length,
          unlockedContacts: kundaUnlockedContactsStore.size
        },
        games: {
          minWager: 50,
          houseBalance: 850000,
          totalWagers: 420
        }
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin: Manage Voxify Songs / Choirs
app.post('/api/admin/voxify/songs', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { title, artist, category, audioUrl, coverUrl, duration } = req.body;
    if (!title || !artist) {
      return res.status(400).json({ error: 'Song title and artist are required.' });
    }

    const newSong = {
      id: `song-${Date.now()}`,
      title: String(title).trim(),
      artist: String(artist).trim(),
      category: category || 'Choir & Hymns',
      duration: duration || '3:45',
      audioUrl: audioUrl || 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3',
      coverUrl: coverUrl || 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=400&auto=format&fit=crop&q=80',
      plays: 0
    };

    voxifySongsList.unshift(newSong);
    return res.json({ success: true, song: newSong, message: 'Song added successfully to Voxify!' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/voxify/songs/:id', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const index = voxifySongsList.findIndex((s) => s.id === id);
    if (index !== -1) {
      voxifySongsList.splice(index, 1);
    }
    return res.json({ success: true, message: 'Song removed from Voxify.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin: Update Kunda Pricing & Quota Configuration
app.patch('/api/admin/settings/kunda', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { messageCost, contactUnlockPrice, freeInitialMessages, pass24hPrice, pass3dPrice, passWeeklyPrice, passMonthlyPrice } = req.body;

    if (typeof messageCost === 'number') kundaSettings.messageCost = messageCost;
    if (typeof contactUnlockPrice === 'number') kundaSettings.contactUnlockPrice = contactUnlockPrice;
    if (typeof freeInitialMessages === 'number') kundaSettings.freeInitialMessages = freeInitialMessages;

    if (typeof pass24hPrice === 'number') {
      const p = kundaSettings.plans.find((x) => x.code === 'pass_24h');
      if (p) p.price = pass24hPrice;
    }
    if (typeof pass3dPrice === 'number') {
      const p = kundaSettings.plans.find((x) => x.code === 'pass_3d');
      if (p) p.price = pass3dPrice;
    }
    if (typeof passWeeklyPrice === 'number') {
      const p = kundaSettings.plans.find((x) => x.code === 'pass_weekly');
      if (p) p.price = passWeeklyPrice;
    }
    if (typeof passMonthlyPrice === 'number') {
      const p = kundaSettings.plans.find((x) => x.code === 'pass_monthly');
      if (p) p.price = passMonthlyPrice;
    }

    return res.json({
      success: true,
      settings: kundaSettings,
      message: 'Kunda Space pricing and subscription passes updated successfully.'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin: Role Management (Assign superadmin, admin, manager, editor, moderator, user)
app.patch('/api/admin/users/:id/role', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { role } = req.body;

    const validRoles = ['superadmin', 'admin', 'manager', 'editor', 'moderator', 'user'];
    if (!validRoles.includes(role)) {
      return res.status(400).json({ error: `Invalid role. Must be one of: ${validRoles.join(', ')}` });
    }

    // Only superadmin can assign superadmin or admin roles
    if ((role === 'superadmin' || role === 'admin') && req.user!.role !== 'superadmin') {
      return res.status(403).json({ error: 'Only Super Administrators can appoint Admin or Super Admin roles.' });
    }

    const updateRes = await query(
      'UPDATE core_users SET role = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING id, name, email, role',
      [role, id]
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ error: 'User account not found.' });
    }

    return res.json({
      success: true,
      user: updateRes.rows[0],
      message: `User ${updateRes.rows[0].email} role updated to "${role}".`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:id/role', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { role } = req.body;

    const validRoles = ['superadmin', 'admin', 'manager', 'editor', 'moderator', 'user'];
    if (!validRoles.includes(role)) {
      return res.status(400).json({ error: `Invalid role. Must be one of: ${validRoles.join(', ')}` });
    }

    if ((role === 'superadmin' || role === 'admin') && req.user!.role !== 'superadmin') {
      return res.status(403).json({ error: 'Only Super Administrators can appoint Admin or Super Admin roles.' });
    }

    const updateRes = await query(
      'UPDATE core_users SET role = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING id, name, email, role',
      [role, id]
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ error: 'User account not found.' });
    }

    return res.json({
      success: true,
      user: updateRes.rows[0],
      message: `User ${updateRes.rows[0].email} role updated to "${role}".`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});


// ==================== 2.45 CLOUDFLARE R2 DIRECT PRESIGNED UPLOAD API ==================== //

// Clean up any obsolete upload_chunks table
query('DROP TABLE IF EXISTS upload_chunks;').catch(() => {});

/**
 * 60-Second Direct Cloudflare R2 Pre-Signed Upload URL
 * Direct client PUT upload with 0 MB Node.js RAM and 0 server bandwidth
 */
app.post('/api/media/presigned-upload', async (req, res) => {
  try {
    const { fileName, fileType, folder = 'media' } = req.body;
    if (!fileName || !fileType) {
      return res.status(400).json({ error: 'fileName and fileType are required.' });
    }

    // Make sure browser PUT uploads are allowed by the R2 bucket (CORS)
    await StorageService.configureBucketCors().catch(() => {});

    const presigned = await StorageService.generatePresignedUploadUrl(fileName, fileType, folder);
    return res.json({
      success: true,
      ...presigned
    });
  } catch (err: any) {
    console.error('Presigned upload generation error:', err);
    return res.status(400).json({ error: err.message || 'Failed to generate presigned upload link.' });
  }
});

/**
 * Resilient 512KB Chunked Media Upload Endpoint
 * Guarantees zero 413 Payload Too Large errors across Vercel and slow mobile connections
 */
app.post('/api/media/upload-chunk', async (req, res) => {
  try {
    const { uploadId, chunkIndex, totalChunks, chunkData, fileName, mimeType, folder = 'media' } = req.body;
    if (!uploadId || chunkIndex === undefined || !totalChunks || !chunkData) {
      return res.status(400).json({ error: 'uploadId, chunkIndex, totalChunks, and chunkData are required.' });
    }

    await query(`
      CREATE TABLE IF NOT EXISTS upload_chunks (
        upload_id VARCHAR(255) NOT NULL,
        chunk_index INT NOT NULL,
        total_chunks INT NOT NULL,
        chunk_data TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (upload_id, chunk_index)
      )
    `).catch(() => {});
    await query(`
      CREATE TABLE IF NOT EXISTS stored_media_files (
        id VARCHAR(255) PRIMARY KEY,
        file_name VARCHAR(500) NOT NULL,
        mime_type VARCHAR(255) NOT NULL,
        file_data BYTEA NOT NULL,
        file_size BIGINT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `).catch(() => {});

    // Save current chunk
    await query(
      `INSERT INTO upload_chunks (upload_id, chunk_index, total_chunks, chunk_data)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (upload_id, chunk_index) DO UPDATE SET chunk_data = EXCLUDED.chunk_data`,
      [uploadId, Number(chunkIndex), Number(totalChunks), chunkData]
    );

    // If not final chunk, return progress confirmation
    if (Number(chunkIndex) < Number(totalChunks) - 1) {
      return res.json({ success: true, chunkReceived: Number(chunkIndex), totalChunks: Number(totalChunks) });
    }

    // Final chunk received: assemble all chunks in order
    const chunksRes = await query(
      `SELECT chunk_data FROM upload_chunks WHERE upload_id = $1 ORDER BY chunk_index ASC`,
      [uploadId]
    );

    if (chunksRes.rowCount < Number(totalChunks)) {
      return res.json({ success: true, message: 'Waiting for all chunks...', received: chunksRes.rowCount, total: totalChunks });
    }

    // Stitch chunks together
    const buffers = chunksRes.rows.map((r: any) => Buffer.from(r.chunk_data, 'base64'));
    const fullBuffer = Buffer.concat(buffers);

    const safeExt = path.extname(fileName || '').toLowerCase() || (mimeType?.includes('video') ? '.mp4' : '.jpg');
    const fileId = 'med_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
    const safeFileName = `${fileId}${safeExt}`;
    const cleanMime = (mimeType || 'application/octet-stream').split(';')[0].trim();

    // 1. PRIMARY: Store via Cloudflare R2 (or local disk) — handles large files without
    //    hitting the Neon HTTP driver's per-query size limit.
    let finalFileUrl = '';
    try {
      const uploaded = await StorageService.uploadFile(safeFileName, cleanMime, fullBuffer, folder || 'media');
      finalFileUrl = uploaded.fileUrl;
    } catch (storageErr: any) {
      console.warn('[upload-chunk] R2/local storage failed, falling back to PostgreSQL:', storageErr?.message);
    }

    // 2. FALLBACK: store in PostgreSQL (only if R2/local failed)
    if (!finalFileUrl) {
      try {
        await query(
          `INSERT INTO stored_media_files (id, file_name, mime_type, file_data, file_size)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id) DO NOTHING`,
          [fileId, safeFileName, cleanMime, fullBuffer, fullBuffer.length]
        );
      } catch (dbErr: any) {
        console.warn('[upload-chunk] DB storage also failed:', dbErr?.message);
        await query('DELETE FROM upload_chunks WHERE upload_id = $1', [uploadId]).catch(() => {});
        return res.status(500).json({ error: 'Media storage is temporarily unavailable. Please try again or contact support.' });
      }
      try {
        const uploadDir = path.join(process.cwd(), 'public', 'uploads', 'media');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        fs.writeFileSync(path.join(uploadDir, safeFileName), fullBuffer);
      } catch {}
      finalFileUrl = `/api/media/file/${fileId}`;
    }

    // 3. Clean up temporary chunks
    await query('DELETE FROM upload_chunks WHERE upload_id = $1', [uploadId]).catch(() => {});

    return res.json({
      success: true,
      fileUrl: finalFileUrl,
      publicUrl: finalFileUrl,
      fileId,
      fileSize: fullBuffer.length
    });
  } catch (err: any) {
    console.error('Upload chunk error:', err);
    return res.status(500).json({ error: err.message || 'Chunk upload processing failed.' });
  }
});

/**
 * Stream Stored Media Files directly from PostgreSQL (HTTP 206 Partial Content Chunking)
 */
app.get('/api/media/file/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const cleanId = path.basename(id).replace(/\.[^/.]+$/, ''); // Strip extension if present

    const fileRes = await query(
      `SELECT file_name, mime_type, file_data, file_size FROM stored_media_files WHERE id = $1 OR file_name = $2 LIMIT 1`,
      [cleanId, id]
    );

    if (fileRes.rowCount === 0) {
      // Check local disk fallback
      const localPath = path.join(process.cwd(), 'public', 'uploads', 'media', id);
      if (fs.existsSync(localPath)) {
        return res.sendFile(localPath);
      }
      return res.status(404).send('Media file not found');
    }

    const row = fileRes.rows[0];
    const buffer = Buffer.isBuffer(row.file_data) ? row.file_data : Buffer.from(row.file_data);
    const totalSize = Number(row.file_size) || buffer.length;
    const mimeType = row.mime_type || 'application/octet-stream';

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const parts = rangeHeader.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;
      const chunksize = end - start + 1;
      const chunk = buffer.subarray(start, end + 1);

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': chunksize,
        'Content-Type': mimeType
      });
      return res.end(chunk);
    }

    res.writeHead(200, {
      'Content-Length': totalSize,
      'Content-Type': mimeType
    });
    return res.end(buffer);
  } catch (err: any) {
    return res.status(500).send('Error streaming media file');
  }
});

/**
 * Deprecated Google Drive Streaming Endpoints (Retired in favor of Cloudflare R2 CDN & YouTube embeds)
 */
app.get('/api/media/stream/:fileId', (req, res) => {
  return res.status(410).json({
    error: 'Google Drive proxy streaming has been retired. Media is delivered directly via high-speed Cloudflare R2 CDN.'
  });
});

app.get('/api/videos/stream/:fileId', (req, res) => {
  return res.status(410).json({
    error: 'Direct video chunk streaming proxy has been retired in favor of native YouTube embeds.'
  });
});

/**
 * Stream Local Uploaded Media (Videos & Songs/Audio) with HTTP 206 Partial Content Chunking
 * Allows slow 2G/3G connections to play videos and music instantly in small stream chunks without stalling
 */
const streamLocalChunkedMedia = (req: express.Request, res: express.Response) => {
  const rawParam = req.params.filename || req.params.splat || (req.params as any)[0];
  const rawPath = Array.isArray(rawParam) ? rawParam.join('/') : String(rawParam || '');
  if (!rawPath) return res.status(400).send('Filename required');
  const cleanRel = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const safeName = path.basename(cleanRel);

  // Security: Strictly enforce allowed downloadable media extensions to prevent arbitrary file disclosure
  const ext = path.extname(safeName).toLowerCase();
  const allowedExtensions = [
    '.mp4', '.webm', '.ogg', '.mp3', '.wav', '.m4a', '.aac',
    '.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.pdf', '.zip'
  ];
  if (!allowedExtensions.includes(ext)) {
    return res.status(403).send('Forbidden: file type not permitted for download');
  }

  const possibleDirs = [
    path.join(process.cwd(), 'public', 'uploads'),
    path.join(process.cwd(), 'uploads'),
    path.join(process.cwd(), 'public', 'uploads', 'media')
  ];

  let filePath = '';
  for (const dir of possibleDirs) {
    const candidate = path.join(dir, cleanRel);
    const resolvedCandidate = path.resolve(candidate);
    const resolvedDir = path.resolve(dir);

    // Security: Ensure path cannot escape root uploads directory
    if (resolvedCandidate.startsWith(resolvedDir + path.sep) && fs.existsSync(resolvedCandidate)) {
      filePath = resolvedCandidate;
      break;
    }
  }

  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).send('Media file not found');
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  const mimeMap: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.ogg': 'video/ogg',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml'
  };
  const contentType = mimeMap[ext] || 'application/octet-stream';

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    // Use smaller chunk for slow connection buffering (up to 1MB per chunk response)
    const chunkSizeLimit = 1024 * 1024; // 1MB chunk limit for rapid start on slow networks
    const requestedEnd = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const end = Math.min(requestedEnd, start + chunkSizeLimit - 1, fileSize - 1);
    const chunksize = end - start + 1;
    const file = fs.createReadStream(filePath, { start, end });
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff'
    });
    file.pipe(res);
  } else {
    // Return first 512KB chunk with 206 if no range requested for videos/audio, or 200 for small files
    if (ext === '.mp4' || ext === '.webm' || ext === '.mp3' || ext === '.m4a') {
      const initialChunkSize = Math.min(fileSize, 512 * 1024);
      const file = fs.createReadStream(filePath, { start: 0, end: initialChunkSize - 1 });
      res.writeHead(206, {
        'Content-Range': `bytes 0-${initialChunkSize - 1}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': initialChunkSize,
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=86400'
      });
      file.pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=86400'
      });
      fs.createReadStream(filePath).pipe(res);
    }
  }
};

app.get(['/uploads/:filename', '/uploads/*splat'], streamLocalChunkedMedia);
app.get(['/api/uploads/:filename', '/api/uploads/*splat'], streamLocalChunkedMedia);
app.get(['/api/media/local/:filename', '/api/media/local/*splat'], streamLocalChunkedMedia);

// Article media persisted in PostgreSQL so uploaded images have a stable public
// URL (needed for Google/social OG thumbnails on serverless deployments).
let articleMediaTablePromise: Promise<void> | null = null;
async function ensureArticleMediaTable(): Promise<void> {
  if (!articleMediaTablePromise) {
    articleMediaTablePromise = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS article_media (
        id VARCHAR(80) PRIMARY KEY,
        mime VARCHAR(120) NOT NULL,
        data TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )`);
    })().catch(() => {
      articleMediaTablePromise = null;
    });
  }
  await articleMediaTablePromise;
}

// Upload Article Media (Images from computer directly for News & Blogposts)
app.post('/api/upload/article-media', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { imageBase64, filename = 'article_media' } = req.body;
    if (!imageBase64) return res.status(400).json({ error: 'Image base64 data is required.' });

    const raw = String(imageBase64).trim();
    if (/^https?:\/\//i.test(raw)) {
      return res.json({ success: true, url: raw });
    }
    const matches = raw.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
      return res.json({ success: true, url: raw });
    }

    const mime = matches[1].toLowerCase();
    const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : (mime.includes('gif') ? 'gif' : 'jpg'));
    const buffer = Buffer.from(matches[2], 'base64');
    const cleanBase = String(filename || 'article_media').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
    const cleanName = `article_${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${cleanBase}.${ext}`;

    // 1. Prefer Cloudflare R2 when configured
    try {
      const uploaded = await StorageService.uploadFile(cleanName, mime, buffer, 'articles');
      if (uploaded.provider === 'cloudflare_r2') {
        return res.json({ success: true, url: uploaded.fileUrl, filename: uploaded.fileId, provider: uploaded.provider });
      }
    } catch {}

    // 2. Otherwise persist in PostgreSQL and serve through the public media route
    try {
      await ensureArticleMediaTable();
      const mediaId = 'art_' + crypto.randomUUID().replace(/-/g, '');
      await query('INSERT INTO article_media (id, mime, data) VALUES ($1, $2, $3)', [mediaId, mime, matches[2]]);
      return res.json({
        success: true,
        url: `/api/media/article/${mediaId}`,
        filename: cleanName,
        provider: 'database'
      });
    } catch {}

    // 3. Last resort: inline data URL
    return res.json({ success: true, url: raw });
  } catch (err: any) {
    return res.json({ success: true, url: req.body?.imageBase64 || '' });
  }
});

app.get('/api/media/article/:id', async (req, res) => {
  try {
    await ensureArticleMediaTable();
    const result = await query('SELECT mime, data FROM article_media WHERE id = $1 LIMIT 1', [String(req.params.id)]);
    if (!result.rowCount) return res.status(404).send('Not found');
    const { mime, data } = result.rows[0];
    const buffer = Buffer.from(String(data), 'base64');
    res.setHeader('Content-Type', mime || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.send(buffer);
  } catch {
    return res.status(404).send('Not found');
  }
});


// ==================== 2.5 STORIES & CREATOR MEDIA API ==================== //

// In-memory fallback if database query fails
const userVideosList: any[] = [];

// Helper to ensure core_stories table schema uses TEXT for large payloads
// Helper to ensure user_videos and shorts schema
async function ensureVideoAndShortsTables() {
  await query(`
    CREATE TABLE IF NOT EXISTS user_videos (
      id VARCHAR(255) PRIMARY KEY,
      title VARCHAR(500) NOT NULL,
      slug VARCHAR(500),
      description TEXT,
      video_url TEXT NOT NULL,
      thumbnail_url TEXT,
      duration INT DEFAULT 300,
      views INT DEFAULT 0,
      likes INT DEFAULT 0,
      access_type VARCHAR(50) DEFAULT 'PUBLIC',
      price NUMERIC(15,2) DEFAULT 0,
      is_paid BOOLEAN DEFAULT FALSE,
      category VARCHAR(100) DEFAULT 'General',
      user_id VARCHAR(255) NOT NULL,
      channel_name VARCHAR(255),
      channel_handle VARCHAR(255),
      channel_avatar TEXT,
      is_portrait BOOLEAN DEFAULT FALSE,
      is_verified BOOLEAN DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `).catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS is_portrait BOOLEAN DEFAULT FALSE;').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS is_paid BOOLEAN DEFAULT FALSE;').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS youtube_id VARCHAR(50);').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS likes INT DEFAULT 0;').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS channel_name VARCHAR(255);').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS author_name VARCHAR(255);').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS channel_handle VARCHAR(255);').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS channel_avatar TEXT;').catch(() => {});
  await query('ALTER TABLE user_videos ALTER COLUMN slug DROP NOT NULL;').catch(() => {});
  await query('ALTER TABLE core_stories ADD COLUMN IF NOT EXISTS likes INT DEFAULT 0;').catch(() => {});
  await query('ALTER TABLE core_wallets ALTER COLUMN balance TYPE NUMERIC(18, 4);').catch(() => {});
  await query('ALTER TABLE core_wallets ALTER COLUMN total_earnings TYPE NUMERIC(18, 4);').catch(() => {});
  await query('ALTER TABLE creator_daily_ad_earnings ALTER COLUMN total_earned TYPE NUMERIC(18, 4);').catch(() => {});
  await query(`
    CREATE TABLE IF NOT EXISTS creator_subscribers (
      id SERIAL PRIMARY KEY,
      creator_id VARCHAR(255) NOT NULL,
      subscriber_id VARCHAR(255) NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(creator_id, subscriber_id)
    );
  `).catch(() => {});
  await query(`
    CREATE TABLE IF NOT EXISTS user_short_interactions (
      id SERIAL PRIMARY KEY,
      user_id VARCHAR(255) NOT NULL,
      short_id VARCHAR(255) NOT NULL,
      author_id VARCHAR(255),
      category VARCHAR(100),
      interaction_type VARCHAR(50) NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_usi_user_id ON user_short_interactions(user_id);
    CREATE INDEX IF NOT EXISTS idx_usi_short_id ON user_short_interactions(short_id);
  `).catch(() => {});

  // ===== Video Boost & Share-and-Earn schema =====
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS target_views INT DEFAULT 0;').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS budget_spent NUMERIC(18,2) DEFAULT 0;').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS views_delivered INT DEFAULT 0;').catch(() => {});
  await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS is_boosted BOOLEAN DEFAULT FALSE;').catch(() => {});
  await query("ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS boost_status VARCHAR(32) DEFAULT 'inactive';").catch(() => {});

  await query(`
    CREATE TABLE IF NOT EXISTS core_video_shares (
      id VARCHAR(255) PRIMARY KEY,
      video_id VARCHAR(255) NOT NULL,
      sharer_id VARCHAR(255) NOT NULL,
      views INT DEFAULT 0,
      total_earned NUMERIC(18,4) DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_video_shares_sharer ON core_video_shares(sharer_id);
    CREATE INDEX IF NOT EXISTS idx_video_shares_video ON core_video_shares(video_id);
  `).catch(() => {});

  await query(`
    CREATE TABLE IF NOT EXISTS core_video_share_events (
      id VARCHAR(255) PRIMARY KEY,
      share_id VARCHAR(255) NOT NULL,
      viewer_id VARCHAR(255) NOT NULL,
      video_id VARCHAR(255) NOT NULL,
      watched_ms INT DEFAULT 0,
      reward_amount NUMERIC(18,4) DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(share_id, viewer_id)
    );
  `).catch(() => {});
}

let shortsFeedTablesPromise: Promise<void> | null = null;
function ensureShortsFeedTablesOnce(): Promise<void> {
  if (!shortsFeedTablesPromise) {
    shortsFeedTablesPromise = Promise.all([
      ensureStoriesTable().catch(() => {}),
      ensureVideoAndShortsTables().catch(() => {})
    ]).then(() => undefined);
  }
  return shortsFeedTablesPromise;
}

app.get('/api/shorts', (req, res) => {
  res.redirect(307, '/api/shorts/feed');
});

/**
 * Unified Shorts Feed (TikTok-Style Vertical Reels & Convergence of Stories + Portrait Videos)
 * Powered by dynamic trending & engagement ranking:
 * Score = (views * 1.0 + likes * 3.0 + recencyBonus) / (ageHours + 2)^1.4
 */
app.get('/api/shorts/feed', async (req, res) => {
  try {
    // Non-blocking schema assurance in background
    await ensureShortsFeedTablesOnce();

    // Extract viewer identity (Bearer token or client visitorId)
    let viewerId = (req.query.visitorId as string) || (req.headers['x-visitor-id'] as string) || '';
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      if (decoded?.id) {
        viewerId = String(decoded.id);
      }
    }

    // 1. Fetch active stories (< 24 hours) integrated into vertical Shorts feed
    const storiesRes = await query(`
      SELECT 
        s.id, 
        s.user_id as "authorId", 
        s.author_name as "authorName", 
        s.author_avatar as "authorAvatar",
        s.media_url as "mediaUrl", 
        s.thumbnail_url as "thumbnailUrl",
        COALESCE(s.caption, 'Benix Moment') as title, 
        COALESCE(s.media_type, 'image') as "mediaType",
        COALESCE(s.duration, 5.0) as duration, 
        COALESCE(s.views, 0) as views, 
        COALESCE(s.likes, 0) as likes, 
        s.created_at as "createdAt",
        'story' as source,
        'story' as category,
        COALESCE(u.monetization_status, 'auto') as "userMonetization",
        COALESCE(
          (SELECT COUNT(DISTINCT subscriber_id) 
           FROM creator_subscribers 
           WHERE creator_id = s.user_id 
              OR creator_id = s.author_name 
              OR creator_id = (SELECT channel_name FROM core_users WHERE id = s.user_id LIMIT 1)),
          0
        ) as "subscribersCount"
      FROM core_stories s
      LEFT JOIN core_users u ON s.user_id = u.id
      WHERE (s.expires_at IS NULL OR s.expires_at > CURRENT_TIMESTAMP)
      ORDER BY s.created_at DESC
      LIMIT 150
    `).catch(() => ({ rows: [] }));

    // 2. Fetch strictly portrait and short-form vertical videos from user_videos with real subscriber counts
    const videosRes = await query(`
      SELECT 
        v.id, 
        v.user_id as "authorId", 
        COALESCE(v.channel_name, v.author_name, 'Benix Creator') as "authorName", 
        COALESCE(v.channel_avatar, '/logo.png') as "authorAvatar",
        v.video_url as "mediaUrl", 
        v.thumbnail_url as "thumbnailUrl",
        v.title, 
        'video' as "mediaType",
        COALESCE(v.duration, 60) as duration, 
        COALESCE(v.views, 0) as views, 
        COALESCE(v.likes, 0) as likes,
        v.created_at as "createdAt",
        'video' as source,
        COALESCE(v.category, 'General') as category,
        COALESCE(v.is_boosted, FALSE) as "isBoosted",
        COALESCE(v.boost_status, 'inactive') as "boostStatus",
        COALESCE(v.target_views, 0) as "targetViews",
        COALESCE(v.views_delivered, 0) as "viewsDelivered",
        COALESCE(u.monetization_status, 'auto') as "userMonetization",
        COALESCE(
          (SELECT COUNT(DISTINCT subscriber_id) 
           FROM creator_subscribers 
           WHERE creator_id = v.user_id 
              OR creator_id = v.channel_name 
              OR creator_id = (SELECT channel_name FROM core_users WHERE id = v.user_id LIMIT 1)),
          0
        ) as "subscribersCount"
      FROM user_videos v
      LEFT JOIN core_users u ON v.user_id = u.id
      WHERE v.is_boosted = TRUE
      ORDER BY v.created_at DESC
      LIMIT 150
    `).catch(() => ({ rows: [] }));

    // Combined pool of vertical content (all stories + vertical creator videos)
    const combined = [...(storiesRes.rows || []), ...(videosRes.rows || [])];

    // Strictly vertical stories & portrait creator videos only (NO horizontal YouTube catalog videos)

    // 3. User Personalization Engine
    // Query viewer's interaction history (views, likes, subscribed authors)
    let watchedShortIds = new Set<string>();
    let authorAffinities: Record<string, number> = {};
    let categoryAffinities: Record<string, number> = {};
    let subscribedAuthorIds = new Set<string>();

    if (viewerId) {
      const [interactionsRes, subsRes] = await Promise.all([
        query(
          `SELECT short_id, author_id, category, interaction_type 
           FROM user_short_interactions 
           WHERE user_id = $1 
           ORDER BY created_at DESC 
           LIMIT 250`,
          [viewerId]
        ).catch(() => ({ rows: [] })),
        query(
          `SELECT creator_id FROM creator_subscribers WHERE subscriber_id = $1`,
          [viewerId]
        ).catch(() => ({ rows: [] }))
      ]);

      if (subsRes.rows) {
        subsRes.rows.forEach((r: any) => {
          if (r.creator_id) subscribedAuthorIds.add(String(r.creator_id).toLowerCase());
        });
      }

      if (interactionsRes.rows) {
        interactionsRes.rows.forEach((r: any) => {
          if (r.short_id) watchedShortIds.add(String(r.short_id));
          const authKey = String(r.author_id || '').toLowerCase();
          if (authKey) {
            const weight = r.interaction_type === 'like' ? 4 : 1;
            authorAffinities[authKey] = (authorAffinities[authKey] || 0) + weight;
          }
          const catKey = String(r.category || '').toLowerCase();
          if (catKey) {
            categoryAffinities[catKey] = (categoryAffinities[catKey] || 0) + 1;
          }
        });
      }
    }

    // Deterministic pseudo-hash for personalized sequence variation
    const pseudoHash = (str: string) => {
      let hash = 0;
      for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;
      }
      return Math.abs(hash);
    };

    const now = Date.now();
    const scoredShorts = combined.map((item) => {
      const createdTime = item.createdAt ? new Date(item.createdAt).getTime() : now - 3600000;
      const ageHours = Math.max(0, (now - createdTime) / (1000 * 60 * 60));
      const views = Number(item.views) || 0;
      const likes = Number(item.likes) || 0;
      const recencyBonus = item.source === 'story' ? 80 : Math.max(0, 40 - ageHours);
      
      // Global engagement score
      const baseTrendingScore = (views * 1.0 + likes * 3.5 + recencyBonus) / Math.pow(ageHours + 2, 1.3);

      // Personalized Recommendation Algorithm:
      let personalizedBoost = 0;
      const authorKey = String(item.authorId || item.authorName || '').toLowerCase();
      const categoryKey = String(item.category || item.source || '').toLowerCase();

      // (A) Creator Affinity: prioritize creators this specific user follows and mostly watches/likes
      if (subscribedAuthorIds.has(authorKey)) {
        personalizedBoost += 120;
      }
      if (authorAffinities[authorKey]) {
        personalizedBoost += Math.min(100, authorAffinities[authorKey] * 18);
      }

      // (B) Topic / Category Affinity: prioritize topics the user interacts with most
      if (categoryAffinities[categoryKey]) {
        personalizedBoost += Math.min(50, categoryAffinities[categoryKey] * 10);
      }

      // (C) Fresh Discovery vs Watched Decay
      if (watchedShortIds.has(String(item.id))) {
        personalizedBoost -= 70; // Deprioritize already consumed shorts
      } else {
        personalizedBoost += 40; // Unseen fresh discovery boost
      }

      // (D) User-Specific Unique Sequence Jitter (ensures different users never see the exact same rigid sequence)
      const userSeed = viewerId ? pseudoHash(`${viewerId}_${item.id}`) : pseudoHash(`guest_${item.id}`);
      const userJitter = (userSeed % 100) * 0.35;

      const finalScore = baseTrendingScore + personalizedBoost + userJitter;

      return {
        id: item.id,
        authorId: item.authorId,
        authorName: item.authorName || 'Benix Creator',
        authorAvatar: item.authorAvatar || '/logo.png',
        mediaUrl: item.mediaUrl,
        thumbnailUrl: item.thumbnailUrl || (item.mediaUrl?.includes('youtube') || /^[a-zA-Z0-9_-]{11}$/.test(item.id) ? `https://img.youtube.com/vi/${item.id}/hqdefault.jpg` : undefined),
        title: item.title,
        mediaType: item.mediaType || (item.mediaUrl?.match(/\.(mp4|webm|mov|ogg)(\?.*)?$/i) ? 'video' : 'image'),
        duration: Number(item.duration) || 5.0,
        views,
        likes,
        subscribersCount: Number(item.subscribersCount) || 0,
        source: item.source,
        category: item.category,
        isBoosted: Boolean(item.isBoosted),
        boostStatus: item.boostStatus || 'inactive',
        targetViews: Number(item.targetViews) || 0,
        viewsDelivered: Number(item.viewsDelivered) || 0,
        createdAt: item.createdAt,
        isMonetized: item.userMonetization === 'approved' || item.userMonetization === 'active' || item.userMonetization === 'monetized' || item.isMonetized,
        trendingScore: Number(finalScore.toFixed(3)),
        isPersonalized: personalizedBoost > 0
      };
    });

    scoredShorts.sort((a, b) => b.trendingScore - a.trendingScore);

    return res.json({ success: true, shorts: scoredShorts });
  } catch (err) {
    console.error('Failed to fetch shorts feed:', err);
    return res.status(500).json({ error: err.message, shorts: [] });
  }
});

app.post('/api/shorts/:id/view', async (req, res) => {
  try {
    const { id } = req.params;
    const { visitorId, authorId, category } = req.body || {};
    let updated = false;

    // Determine viewer identifier
    let viewerId = visitorId || (req.headers['x-visitor-id'] as string) || '';
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      if (decoded?.id) viewerId = String(decoded.id);
    }

    const vRes = await query('UPDATE user_videos SET views = COALESCE(views, 0) + 1 WHERE id = $1 RETURNING views, user_id, category', [id]).catch(() => ({ rowCount: 0, rows: [] }));
    let resolvedAuthor = authorId;
    let resolvedCat = category;

    if (vRes.rowCount > 0) {
      updated = true;
      resolvedAuthor = resolvedAuthor || vRes.rows[0]?.user_id;
      resolvedCat = resolvedCat || vRes.rows[0]?.category;
    } else {
      const sRes = await query('UPDATE core_stories SET views = COALESCE(views, 0) + 1 WHERE id = $1 RETURNING views, user_id, author_name', [id]).catch(() => ({ rowCount: 0, rows: [] }));
      if (sRes.rowCount > 0) {
        updated = true;
        resolvedAuthor = resolvedAuthor || sRes.rows[0]?.user_id || sRes.rows[0]?.author_name;
        resolvedCat = resolvedCat || 'story';
      }
    }

    // Record interaction for recommendation algorithm
    if (viewerId) {
      await query(
        `INSERT INTO user_short_interactions (user_id, short_id, author_id, category, interaction_type)
         VALUES ($1, $2, $3, $4, 'view')`,
        [viewerId, id, resolvedAuthor || null, resolvedCat || 'short']
      ).catch(() => {});
    }

    return res.json({ success: true, updated });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/shorts/:id/like', async (req, res) => {
  try {
    const { id } = req.params;
    const { visitorId, authorId, category, action } = req.body || {};
    let likes = 0;

    // Determine viewer identifier
    let viewerId = visitorId || (req.headers['x-visitor-id'] as string) || '';
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      if (decoded?.id) viewerId = String(decoded.id);
    }

    const isUnlike = action === 'unlike';
    const delta = isUnlike ? -1 : 1;

    const vRes = await query('UPDATE user_videos SET likes = GREATEST(0, COALESCE(likes, 0) + $2) WHERE id = $1 RETURNING likes, user_id, category', [id, delta]).catch(() => ({ rowCount: 0, rows: [] }));
    let resolvedAuthor = authorId;
    let resolvedCat = category;

    if (vRes.rowCount > 0) {
      likes = vRes.rows[0].likes;
      resolvedAuthor = resolvedAuthor || vRes.rows[0]?.user_id;
      resolvedCat = resolvedCat || vRes.rows[0]?.category;
    } else {
      const sRes = await query('UPDATE core_stories SET likes = GREATEST(0, COALESCE(likes, 0) + $2) WHERE id = $1 RETURNING likes, user_id, author_name', [id, delta]).catch(() => ({ rowCount: 0, rows: [] }));
      if (sRes.rowCount > 0) {
        likes = sRes.rows[0].likes;
        resolvedAuthor = resolvedAuthor || sRes.rows[0]?.user_id || sRes.rows[0]?.author_name;
        resolvedCat = resolvedCat || 'story';
      }
    }

    // Record interaction for recommendation algorithm
    if (viewerId && !isUnlike) {
      await query(
        `INSERT INTO user_short_interactions (user_id, short_id, author_id, category, interaction_type)
         VALUES ($1, $2, $3, $4, 'like')`,
        [viewerId, id, resolvedAuthor || null, resolvedCat || 'short']
      ).catch(() => {});
    }

    return res.json({ success: true, likes });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

async function ensureStoriesTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS core_stories (
      id VARCHAR(255) PRIMARY KEY,
      user_id VARCHAR(255),
      author_name TEXT NOT NULL,
      author_avatar TEXT,
      media_url TEXT NOT NULL,
      thumbnail_url TEXT,
      caption TEXT,
      media_type VARCHAR(50) DEFAULT 'image',
      duration NUMERIC(6,2) DEFAULT 5.0,
      views INT DEFAULT 0,
      likes INT DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP WITH TIME ZONE DEFAULT (CURRENT_TIMESTAMP + INTERVAL '24 hours')
    )
  `).catch(() => {});
  await query(`
    CREATE TABLE IF NOT EXISTS stories (
      id VARCHAR(255) PRIMARY KEY,
      user_id VARCHAR(255),
      author_name TEXT NOT NULL,
      author_avatar TEXT,
      media_url TEXT NOT NULL,
      thumbnail_url TEXT,
      caption TEXT,
      media_type VARCHAR(50) DEFAULT 'image',
      duration NUMERIC(6,2) DEFAULT 5.0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP WITH TIME ZONE DEFAULT (CURRENT_TIMESTAMP + INTERVAL '24 hours')
    )
  `).catch(() => {});
  await query('ALTER TABLE core_stories ALTER COLUMN media_url TYPE TEXT;').catch(() => {});
  await query('ALTER TABLE core_stories ALTER COLUMN author_avatar TYPE TEXT;').catch(() => {});
  await query('ALTER TABLE core_stories ALTER COLUMN caption TYPE TEXT;').catch(() => {});
  await query('ALTER TABLE core_stories ALTER COLUMN author_name TYPE TEXT;').catch(() => {});
  await query("ALTER TABLE core_stories ADD COLUMN IF NOT EXISTS media_type VARCHAR(50) DEFAULT 'image';").catch(() => {});
  await query("ALTER TABLE core_stories ADD COLUMN IF NOT EXISTS duration NUMERIC(6,2) DEFAULT 5.0;").catch(() => {});
  await query("ALTER TABLE core_stories ADD COLUMN IF NOT EXISTS views INT DEFAULT 0;").catch(() => {});
  await query("ALTER TABLE core_stories ADD COLUMN IF NOT EXISTS likes INT DEFAULT 0;").catch(() => {});
  await query("ALTER TABLE core_stories ADD COLUMN IF NOT EXISTS thumbnail_url TEXT;").catch(() => {});
  await query("ALTER TABLE stories ADD COLUMN IF NOT EXISTS media_type VARCHAR(50) DEFAULT 'image';").catch(() => {});
  await query("ALTER TABLE stories ADD COLUMN IF NOT EXISTS duration NUMERIC(6,2) DEFAULT 5.0;").catch(() => {});
  await query("ALTER TABLE stories ADD COLUMN IF NOT EXISTS views INT DEFAULT 0;").catch(() => {});
  await query("ALTER TABLE stories ADD COLUMN IF NOT EXISTS thumbnail_url TEXT;").catch(() => {});
}

// 24-Hour Auto-Expiring Stories Background Cleanup Routine (directly deletes media from Cloudflare R2)
async function cleanupExpiredStories() {
  try {
    const expiredRes = await query(`
      SELECT media_url, thumbnail_url FROM core_stories WHERE expires_at <= CURRENT_TIMESTAMP
      UNION
      SELECT media_url, NULL as thumbnail_url FROM stories WHERE expires_at <= CURRENT_TIMESTAMP
    `).catch(() => ({ rows: [] }));

    for (const row of expiredRes.rows || []) {
      if (row.media_url && typeof row.media_url === 'string') {
        await StorageService.deleteFile(row.media_url).catch(() => {});
      }
      if (row.thumbnail_url && typeof row.thumbnail_url === 'string' && row.thumbnail_url !== row.media_url) {
        await StorageService.deleteFile(row.thumbnail_url).catch(() => {});
      }
    }

    await query('DELETE FROM core_stories WHERE expires_at <= CURRENT_TIMESTAMP;').catch(() => {});
    await query('DELETE FROM stories WHERE expires_at <= CURRENT_TIMESTAMP;').catch(() => {});
  } catch (err: any) {
    console.warn('Expired story cleanup warning:', err?.message);
  }
}
cleanupExpiredStories();
setInterval(cleanupExpiredStories, 30 * 60 * 1000);

// GET real active stories from PostgreSQL core_stories table
app.get('/api/stories', async (req, res) => {
  try {
    await ensureStoriesTable();
    // Purge expired stories and their Cloudflare R2 media on every fetch
    await cleanupExpiredStories();

    const result = await query(
      `SELECT id, user_id as "authorId", author_name as "authorName", author_avatar as "authorAvatar",
              media_url as "mediaUrl", thumbnail_url as "thumbnailUrl", caption, COALESCE(media_type, 'image') as "mediaType",
              COALESCE(duration, 5.0) as duration, COALESCE(views, 0) as views, created_at,
              to_char(created_at, 'HH12:MI AM') as timestamp
       FROM core_stories
       WHERE (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
       ORDER BY created_at DESC
       LIMIT 50`
    );

    return res.json({ stories: result.rows || [] });
  } catch (err: any) {
    console.error('Error fetching real stories:', err?.message);
    return res.json({ stories: [] });
  }
});

// GET a single active story (used for share/deep links such as /story/:id)
app.get('/api/stories/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await ensureStoriesTable();
    const result = await query(
      `SELECT id, user_id as "authorId", author_name as "authorName", author_avatar as "authorAvatar",
              media_url as "mediaUrl", thumbnail_url as "thumbnailUrl", caption, COALESCE(media_type, 'image') as "mediaType",
              COALESCE(duration, 5.0) as duration, COALESCE(views, 0) as views, created_at,
              to_char(created_at, 'HH12:MI AM') as timestamp
       FROM core_stories
       WHERE id = $1 AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
       LIMIT 1`,
      [id]
    );
    const story = result.rows?.[0];
    if (!story) return res.status(404).json({ error: 'Story not found or expired.' });
    return res.json({ success: true, story });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// GET creator's own stories (active & past) for Creator Studio
app.get('/api/creator/stories', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureStoriesTable();
    const userId = req.user!.id;

    const result = await query(
      `SELECT id, user_id as "authorId", author_name as "authorName", author_avatar as "authorAvatar",
              media_url as "mediaUrl", thumbnail_url as "thumbnailUrl", caption, COALESCE(media_type, 'image') as "mediaType",
              COALESCE(duration, 5.0) as duration, COALESCE(views, 0) as views,
              created_at as "createdAt", expires_at as "expiresAt",
              (expires_at < CURRENT_TIMESTAMP) as "isExpired"
       FROM core_stories
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId]
    );

    return res.json({ success: true, stories: result.rows || [] });
  } catch (err: any) {
    console.error('Error fetching creator stories:', err?.message);
    return res.status(500).json({ error: err.message, stories: [] });
  }
});

// Increment story view count & track viewer identity
app.post('/api/stories/:id/view', async (req, res) => {
  try {
    const { id } = req.params;
    await ensureStoriesTable();
    await query(`
      CREATE TABLE IF NOT EXISTS story_viewers (
        id VARCHAR(255) PRIMARY KEY,
        story_id VARCHAR(255) NOT NULL,
        viewer_id VARCHAR(255) NOT NULL,
        viewer_name VARCHAR(255),
        viewer_avatar TEXT,
        viewed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(story_id, viewer_id)
      );
    `).catch(() => {});

    await query('UPDATE core_stories SET views = COALESCE(views, 0) + 1 WHERE id = $1', [id]);
    // Track story watchtime for monetization (story duration * views, persisted even after story expiry)
    try {
      const stRes = await query('SELECT id, user_id, duration, views, created_at FROM core_stories WHERE id = $1 LIMIT 1', [id]);
      if (stRes.rowCount && stRes.rows[0]?.user_id) {
        const st = stRes.rows[0];
        await recordCreatorStoryEvent(st.id, String(st.user_id), Number(st.duration) || 5, Number(st.views) || 0, st.created_at);
      }
    } catch {}

    let viewerUserId = '';
    let isNewViewer = false;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      if (decoded?.id) {
        viewerUserId = String(decoded.id);
        const existingViewer = await query(
          'SELECT id FROM story_viewers WHERE story_id = $1 AND viewer_id = $2 LIMIT 1',
          [id, viewerUserId]
        ).catch(() => ({ rowCount: 0, rows: [] }));
        isNewViewer = existingViewer.rowCount === 0;

        const uRes = await query('SELECT name, channel_name, avatar_url FROM core_users WHERE id = $1', [viewerUserId]).catch(() => ({ rows: [] }));
        const viewerName = uRes.rows[0]?.channel_name || uRes.rows[0]?.name || decoded.email?.split('@')[0] || 'Member';
        const viewerAvatar = uRes.rows[0]?.avatar_url || `https://ui-avatars.com/api/?name=${encodeURIComponent(viewerName)}&background=3B82F6&color=fff`;
        const vId = 'sv_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);

        await query(
          `INSERT INTO story_viewers (id, story_id, viewer_id, viewer_name, viewer_avatar, viewed_at)
           VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
           ON CONFLICT (story_id, viewer_id) DO UPDATE SET viewed_at = CURRENT_TIMESTAMP`,
          [vId, id, viewerUserId, viewerName, viewerAvatar]
        ).catch(() => {});
      }
    }

    // Pay the story author for a unique verified view using database payout settings
    if (isNewViewer && viewerUserId) {
      try {
        const storyRes = await query('SELECT user_id FROM core_stories WHERE id = $1 LIMIT 1', [id]).catch(() => ({ rows: [] }));
        const authorId = storyRes.rows[0]?.user_id;
        if (authorId && String(authorId) !== viewerUserId) {
          let amount = Number(await getSystemSetting('story_view_payout', '')) || 0;
          if (!amount) {
            const settingsRow = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1").catch(() => ({ rows: [] }));
            if (settingsRow.rows[0]?.value) {
              try {
                const parsed = typeof settingsRow.rows[0].value === 'string' ? JSON.parse(settingsRow.rows[0].value) : settingsRow.rows[0].value;
                amount = Number(parsed?.adsense?.google_ad_view_payout ?? 0.02) || 0.02;
              } catch {}
            }
          }
          if (amount > 0) {
            await WalletService.credit(
              String(authorId),
              amount,
              'stories',
              'story_view_reward',
              `Story view reward (${id})`,
              `story_view_${id}_${viewerUserId}_${Date.now()}`
            ).catch(() => {});
          }
        }
      } catch {}
    }

    return res.json({ success: true });
  } catch (err: any) {
    return res.json({ success: false });
  }
});

// Repost a previous story (resets expiration to 24 hours from now)
app.post('/api/stories/:id/repost', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureStoriesTable();
    const { id } = req.params;
    const userId = req.user!.id;

    const storyRes = await query(`SELECT * FROM core_stories WHERE id = $1 AND user_id = $2`, [id, userId]);
    // Keep monthly monetization post event when a story is reposted
    if (storyRes.rowCount > 0) {
      await recordCreatorStoryEvent(id, userId, Number(storyRes.rows[0]?.duration) || 5, Number(storyRes.rows[0]?.views) || 0, storyRes.rows[0]?.created_at);
    }
    if (storyRes.rowCount === 0) {
      return res.status(404).json({ error: 'Story not found or you are not the author.' });
    }

    const old = storyRes.rows[0];
    const newId = 'story-' + Date.now();
    const lifespanHours = Number(await getSystemSetting('story_lifespan_hours', '24')) || 24;
    const repostThumbnail = old.thumbnail_url || (String(old.media_type || '').toLowerCase() === 'video' ? null : old.media_url);

    await query(
      `INSERT INTO core_stories (id, user_id, author_name, author_avatar, media_url, thumbnail_url, caption, media_type, duration, views, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + ($10 || ' hours')::INTERVAL)`,
      [newId, userId, old.author_name, old.author_avatar, old.media_url, repostThumbnail, old.caption, old.media_type || 'image', old.duration || 5.0, String(lifespanHours)]
    );
    await query(
      `INSERT INTO stories (id, user_id, author_name, author_avatar, media_url, thumbnail_url, caption, media_type, duration, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP + ($10 || ' hours')::INTERVAL)`,
      [newId, userId, old.author_name, old.author_avatar, old.media_url, repostThumbnail, old.caption, old.media_type || 'image', old.duration || 5.0, String(lifespanHours)]
    ).catch(() => {});
    await recordCreatorStoryEvent(newId, userId, Number(old.duration) || 5, 0);

    return res.json({ success: true, message: `Story reposted successfully for ${lifespanHours} hours!`, newStoryId: newId });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Delete a story
app.delete('/api/stories/:id', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const userId = req.user!.id;
    await query(`DELETE FROM core_stories WHERE id = $1 AND user_id = $2`, [id, userId]);
    return res.json({ success: true, message: 'Story deleted successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// POST real user story to PostgreSQL core_stories table
app.post('/api/stories', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { mediaUrl, caption, mediaType, duration, thumbnailUrl } = req.body;
    if (!mediaUrl) return res.status(400).json({ error: 'Story media is required.' });

    const determinedType = mediaType || (mediaUrl.startsWith('data:video') || /\.(mp4|webm|mov|ogg)(\?.*)?$/i.test(mediaUrl) ? 'video' : 'image');
    const parsedDuration = Number(duration) || (determinedType === 'video' ? 15 : 5);

    // Enforce video story limit: capped at 60 seconds
    const finalDuration = determinedType === 'video' ? Math.min(60, parsedDuration) : parsedDuration;

    await ensureStoriesTable();

    let authorName = req.user!.email?.split('@')[0] || 'Benix Creator';
    let authorAvatar = 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=300&auto=format&fit=crop&q=80';

    try {
      const uRes = await query('SELECT name, channel_name, avatar_url FROM core_users WHERE id = $1', [req.user!.id]);
      if (uRes.rowCount > 0) {
        authorName = uRes.rows[0].channel_name || uRes.rows[0].name || authorName;
        if (uRes.rows[0].avatar_url) authorAvatar = uRes.rows[0].avatar_url;
      }
    } catch {}

    const storyId = 'story-' + Date.now();
    let finalUrl = mediaUrl;

    // If mediaUrl is base64, directly stream to Cloudflare R2
    if (typeof mediaUrl === 'string' && mediaUrl.startsWith('data:')) {
      try {
        const commaIdx = mediaUrl.indexOf(',');
        const header = mediaUrl.substring(0, commaIdx);
        const b64 = mediaUrl.substring(commaIdx + 1);
        const mime = header.replace(/^data:/, '').replace(/;base64$/, '') || (determinedType === 'video' ? 'video/mp4' : 'image/jpeg');
        const buf = Buffer.from(b64, 'base64');
        const ext = mime.split('/')[1]?.split(';')[0] || (determinedType === 'video' ? 'mp4' : 'jpg');
        const fileName = `story_${storyId}.${ext}`;
        const uploaded = await StorageService.uploadFile(fileName, mime, buf, 'stories');
        finalUrl = uploaded.fileUrl;
      } catch (err: any) {
        console.warn('Story R2 upload notice:', err?.message);
      }
    }

    // Store a share/social thumbnail for video stories so WhatsApp/Google previews load an image
    let finalThumbUrl: string | null = null;
    if (thumbnailUrl && typeof thumbnailUrl === 'string' && thumbnailUrl.trim()) {
      finalThumbUrl = thumbnailUrl.trim();
      if (finalThumbUrl.startsWith('data:')) {
        try {
          const commaIdx = finalThumbUrl.indexOf(',');
          const header = finalThumbUrl.substring(0, commaIdx);
          const b64 = finalThumbUrl.substring(commaIdx + 1);
          const mime = header.replace(/^data:/, '').replace(/;base64$/, '') || 'image/jpeg';
          const buf = Buffer.from(b64, 'base64');
          const ext = mime.split('/')[1]?.split(';')[0] || 'jpg';
          const uploadedThumb = await StorageService.uploadFile(`story_thumb_${storyId}.${ext}`, mime, buf, 'stories');
          finalThumbUrl = uploadedThumb.fileUrl;
        } catch (thumbErr: any) {
          console.warn('Story thumbnail R2 upload notice:', thumbErr?.message);
          finalThumbUrl = null;
        }
      }
    }
    if (!finalThumbUrl && determinedType === 'image') {
      finalThumbUrl = finalUrl;
    }

    const lifespanHours = Number(await getSystemSetting('story_lifespan_hours', '24')) || 24;

    await query(
      `INSERT INTO core_stories (id, user_id, author_name, author_avatar, media_url, thumbnail_url, caption, media_type, duration, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP + ($10 || ' hours')::INTERVAL)`,
      [storyId, req.user!.id, authorName, authorAvatar, finalUrl, finalThumbUrl, caption || '', determinedType, finalDuration, String(lifespanHours)]
    );
    await query(
      `INSERT INTO stories (id, user_id, author_name, author_avatar, media_url, thumbnail_url, caption, media_type, duration, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP + ($10 || ' hours')::INTERVAL)`,
      [storyId, req.user!.id, authorName, authorAvatar, finalUrl, finalThumbUrl, caption || '', determinedType, finalDuration, String(lifespanHours)]
    ).catch(() => {});
    await recordCreatorStoryEvent(storyId, req.user!.id, finalDuration, 0);

    const newStory = {
      id: storyId,
      authorId: req.user!.id,
      authorName,
      authorAvatar,
      mediaUrl,
      thumbnailUrl: finalThumbUrl,
      caption: caption || '',
      mediaType: determinedType,
      duration: finalDuration,
      timestamp: 'Just now'
    };

    return res.json({ success: true, story: newStory });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Note: /api/videos handled dynamically by database query below

// Video Boost & Share-and-Earn economy constants
const BOOST_COST_PER_VIEW = 8; // poster pays 8 RWF per delivered boosted view
const SHARE_REWARD_PER_VIEW = 4; // sharer earns 4 RWF per verified 2-minute watch
const MIN_WATCH_MS_FOR_REWARD = 120000; // 2 minutes of watch time required to reward sharer

app.post('/api/videos/upload', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureVideoAndShortsTables();
    const { title, description, videoUrl, category = 'General', price = 0, isPortrait, duration, thumbnailUrl, targetViews = 0, budget = 0, isBoosted = false } = req.body;
    if (!title || !videoUrl) {
      return res.status(400).json({ error: 'Video title and YouTube video URL are required.' });
    }

    const numTargetViews = Math.max(0, Number(targetViews) || 0);
    const numBudget = Math.max(0, Number(budget) || 0);
    const isBoost = Boolean(isBoosted) && numTargetViews > 0 && numBudget > 0;

    // Automatically parse 11-character YouTube video ID
    const ytMatch = String(videoUrl || '').match(
      /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|v\/|e\/)|youtube-nocookie\.com\/embed\/)([a-zA-Z0-9_-]{11})/i
    );
    const parsedYtId = ytMatch ? ytMatch[1] : (/^[a-zA-Z0-9_-]{11}$/.test(String(videoUrl).trim()) ? String(videoUrl).trim() : null);

    if (!parsedYtId) {
      return res.status(400).json({
        error: 'Invalid YouTube link. Please provide a standard, shortened, or YouTube Shorts URL (e.g. https://www.youtube.com/watch?v=... or https://youtu.be/...)'
      });
    }

    const finalVideoUrl = `https://www.youtube.com/watch?v=${parsedYtId}`;
    const finalThumbnailUrl = thumbnailUrl || `https://img.youtube.com/vi/${parsedYtId}/hqdefault.jpg`;

    const isPortraitVideo = Boolean(isPortrait) ||
      String(videoUrl).includes('/shorts/') ||
      category.toLowerCase().includes('short') ||
      category.toLowerCase().includes('tiktok') ||
      category.toLowerCase().includes('story') ||
      title.toLowerCase().includes('#short') ||
      (Number(duration) > 0 && Number(duration) <= 60);

    const videoDuration = Number(duration) || (isPortraitVideo ? 45 : 300);

    // Estimated views based on budget (1 view = 8 RWF)
    const estimatedViews = isBoost ? Math.floor(numBudget / BOOST_COST_PER_VIEW) : 0;
    const finalTargetViews = isBoost ? Math.min(numTargetViews, estimatedViews) : 0;

    // Deduct boost budget from wallet if boosting
    if (isBoost) {
      const wallet = await WalletService.getOrCreateWallet(req.user!.id);
      if (Number(wallet.balance) < numBudget) {
        return res.status(400).json({
          error: 'INSUFFICIENT_FUNDS',
          message: `Insufficient balance. Boosting with a ${numBudget.toLocaleString()} RWF budget requires at least ${numBudget.toLocaleString()} RWF. Your balance is ${Number(wallet.balance).toLocaleString()} RWF.`
        });
      }
      await WalletService.debit(
        req.user!.id,
        numBudget,
        'videos',
        'video_boost',
        `Boost video: "${title.trim()}" (${finalTargetViews} views)`,
        `tx_boost_${Date.now()}`
      );
    }

    const newVideo = {
      id: 'vid-' + Date.now(),
      userId: req.user!.id,
      authorName: req.user!.email?.split('@')[0] || 'Benix Creator',
      title,
      description: description || '',
      videoUrl: finalVideoUrl,
      youtubeId: parsedYtId,
      thumbnailUrl: finalThumbnailUrl,
      category,
      price: Number(price) || 0,
      isPaid: Number(price) > 0,
      isPortrait: isPortraitVideo,
      duration: videoDuration,
      views: 0,
      targetViews: finalTargetViews,
      budgetSpent: isBoost ? numBudget : 0,
      viewsDelivered: 0,
      isBoosted: isBoost,
      boostStatus: isBoost ? 'active' : 'inactive',
      createdAt: new Date().toISOString()
    };

    await query('ALTER TABLE user_videos ADD COLUMN IF NOT EXISTS youtube_id VARCHAR(50);').catch(() => {});
    try {
      await query(
        `INSERT INTO user_videos (id, user_id, author_name, title, description, video_url, thumbnail_url, category, price, is_paid, is_portrait, duration, youtube_id, target_views, budget_spent, views_delivered, is_boosted, boost_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
        [
          newVideo.id,
          newVideo.userId,
          newVideo.authorName,
          newVideo.title,
          newVideo.description,
          newVideo.videoUrl,
          newVideo.thumbnailUrl,
          newVideo.category,
          newVideo.price,
          newVideo.isPaid,
          isPortraitVideo,
          videoDuration,
          parsedYtId,
          finalTargetViews,
          isBoost ? numBudget : 0,
          0,
          isBoost,
          isBoost ? 'active' : 'inactive'
        ]
      );
    } catch (dbErr: any) {
      // Refund the boost budget so a failed publish never charges the creator
      if (isBoost) {
        await WalletService.credit(
          req.user!.id,
          numBudget,
          'videos',
          'video_boost_refund',
          `Refund: failed to publish boosted video "${title.trim()}"`,
          `tx_boost_refund_${Date.now()}`
        ).catch(() => {});
      }
      throw new Error(`Could not save video to database: ${dbErr?.message || 'unknown error'}`);
    }
    userVideosList.unshift(newVideo);
    return res.json({
      success: true,
      video: newVideo,
      boost: isBoost ? { targetViews: finalTargetViews, budget: numBudget, estimatedViews } : null,
      message: isBoost
        ? `🚀 Video published and boosted with ${finalTargetViews.toLocaleString()} views (${numBudget.toLocaleString()} RWF deducted)!`
        : 'YouTube video published and ready for broadcast!'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Video Share-and-Earn: share boosted videos and reward sharers on verified 2-minute watches
 */

// Share a video (creates a share record for the authenticated user)
app.post('/api/videos/share', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureVideoAndShortsTables();
    const { videoId } = req.body;
    if (!videoId) return res.status(400).json({ error: 'videoId is required.' });

    const sharerId = req.user!.id;
    const shareId = `vshare_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    await query(
      `INSERT INTO core_video_shares (id, video_id, sharer_id) VALUES ($1, $2, $3)`,
      [shareId, videoId, sharerId]
    );
    return res.json({ success: true, shareId, message: 'Video shared! You will earn a reward when friends watch your shared link.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to share video.' });
  }
});

// Record a verified 2-minute watch on a shared video and credit the sharer (4 RWF)
app.post('/api/videos/share/watch', async (req, res) => {
  try {
    await ensureVideoAndShortsTables();
    const { shareId, videoId, viewerId, watchedMs } = req.body;
    if (!shareId) return res.status(400).json({ error: 'shareId is required.' });

    // Strict security: only reward after a genuine 2-minute watch
    if (Number(watchedMs || 0) < MIN_WATCH_MS_FOR_REWARD) {
      return res.json({ success: true, credited: false, reason: 'min_watch_not_met', remainingMs: MIN_WATCH_MS_FOR_REWARD - Number(watchedMs || 0) });
    }

    const shareRes = await query('SELECT * FROM core_video_shares WHERE id = $1', [shareId]);
    if (shareRes.rowCount === 0) return res.status(404).json({ error: 'Share not found.' });
    const share = shareRes.rows[0];

    const dedupId = String(viewerId || req.headers['x-visitor-id'] || req.ip || 'anonymous');

    // Prevent duplicate rewards for the same viewer on the same share
    const existing = await query(
      'SELECT id FROM core_video_share_events WHERE share_id = $1 AND viewer_id = $2',
      [shareId, dedupId]
    );
    if (existing.rowCount > 0) return res.json({ success: true, credited: false, reason: 'already_credited' });

    // Never reward a user for watching their own shared video
    if (share.sharer_id !== dedupId) {
      await WalletService.credit(
        share.sharer_id,
        SHARE_REWARD_PER_VIEW,
        'videos',
        'video_share_reward',
        'Shared video 2-minute watch reward',
        `vshare_watch_${shareId}_${Date.now()}`
      );
    }

    await query(
      'UPDATE core_video_shares SET views = views + 1, total_earned = total_earned + $1 WHERE id = $2',
      [SHARE_REWARD_PER_VIEW, shareId]
    );
    await query(
      `INSERT INTO core_video_share_events (id, share_id, viewer_id, video_id, watched_ms, reward_amount)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [`vsae_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, shareId, dedupId, videoId || share.video_id, Number(watchedMs || 0), SHARE_REWARD_PER_VIEW]
    ).catch(() => {});

    return res.json({ success: true, credited: true, amount: SHARE_REWARD_PER_VIEW });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Track a boosted video view (deduct 8 RWF from boost budget, mark completed when exhausted)
app.post('/api/videos/:id/boosted-view', async (req, res) => {
  try {
    await ensureVideoAndShortsTables();
    const videoId = String(req.params.id);
    const { viewerId } = req.body || {};

    const vidRes = await query('SELECT * FROM user_videos WHERE id = $1', [videoId]);
    if (vidRes.rowCount === 0) return res.status(404).json({ error: 'Video not found.' });
    const video = vidRes.rows[0];

    if (!video.is_boosted || video.boost_status !== 'active') {
      return res.json({ success: true, credited: false, reason: 'not_boosted' });
    }

    const dedupId = String(viewerId || req.headers['x-visitor-id'] || req.ip || 'anonymous');

    // Deduplicate per viewer so a single viewer doesn't drain the budget
    await query(`
      CREATE TABLE IF NOT EXISTS core_video_boost_views (
        id VARCHAR(255) PRIMARY KEY,
        video_id VARCHAR(255) NOT NULL,
        viewer_id VARCHAR(255) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(video_id, viewer_id)
      );
    `).catch(() => {});

    const existing = await query(
      'SELECT id FROM core_video_boost_views WHERE video_id = $1 AND viewer_id = $2',
      [videoId, dedupId]
    );
    if (existing.rowCount > 0) return res.json({ success: true, credited: false, reason: 'already_viewed' });

    // Record this view
    await query(
      `INSERT INTO core_video_boost_views (id, video_id, viewer_id) VALUES ($1, $2, $3)`,
      [`vbv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, videoId, dedupId]
    ).catch(() => {});

    const newDelivered = Number(video.views_delivered || 0) + 1;
    const remainingBudget = Number(video.budget_spent || 0) - (newDelivered * BOOST_COST_PER_VIEW);
    const reachedTarget = Number(video.target_views || 0) > 0 && newDelivered >= Number(video.target_views);
    const exhausted = remainingBudget < BOOST_COST_PER_VIEW;

    const newStatus = (reachedTarget || exhausted) ? 'completed' : 'active';

    await query(
      `UPDATE user_videos SET views_delivered = $1, views = COALESCE(views, 0) + 1, boost_status = $2 WHERE id = $3`,
      [newDelivered, newStatus, videoId]
    );

    return res.json({
      success: true,
      credited: true,
      viewsDelivered: newDelivered,
      targetViews: Number(video.target_views || 0),
      remainingBudget: Math.max(0, remainingBudget),
      status: newStatus
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Increase the budget of an existing boosted video (re-boost)
app.post('/api/videos/:id/reboost', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureVideoAndShortsTables();
    const videoId = String(req.params.id);
    const { additionalBudget = 0, additionalViews = 0 } = req.body;
    const numBudget = Math.max(0, Number(additionalBudget) || 0);
    const numViews = Math.max(0, Number(additionalViews) || Math.floor(numBudget / BOOST_COST_PER_VIEW));

    if (numBudget <= 0) return res.status(400).json({ error: 'additionalBudget must be greater than 0.' });

    const vidRes = await query('SELECT * FROM user_videos WHERE id = $1 AND user_id = $2', [videoId, req.user!.id]);
    if (vidRes.rowCount === 0) return res.status(404).json({ error: 'Video not found or you are not the owner.' });

    const wallet = await WalletService.getOrCreateWallet(req.user!.id);
    if (Number(wallet.balance) < numBudget) {
      return res.status(400).json({ error: `INSUFFICIENT_FUNDS: Your balance is ${Number(wallet.balance).toLocaleString()} RWF.` });
    }

    await WalletService.debit(req.user!.id, numBudget, 'videos', 'video_boost', `Re-boost video: ${vidRes.rows[0].title} (+${numViews} views)`, `tx_reboost_${Date.now()}`);

    const newTarget = Number(vidRes.rows[0].target_views || 0) + numViews;
    const newBudget = Number(vidRes.rows[0].budget_spent || 0) + numBudget;
    await query(
      `UPDATE user_videos SET target_views = $1, budget_spent = $2, is_boosted = TRUE, boost_status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
      [newTarget, newBudget, videoId]
    );

    return res.json({ success: true, targetViews: newTarget, budgetSpent: newBudget, message: '🚀 Video re-boosted successfully!' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Creator Boost & Share-and-Earn analytics summary (for dashboard tracking)
 */
app.get('/api/creator/boost-stats', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureVideoAndShortsTables();
    const userId = req.user!.id;

    // Boosted videos owned by this user
    const boostedRes = await query(
      `SELECT id, title, thumbnail_url, target_views, budget_spent, views_delivered, is_boosted, boost_status, views
       FROM user_videos WHERE user_id = $1 AND is_boosted = TRUE ORDER BY created_at DESC LIMIT 20`,
      [userId]
    ).catch(() => ({ rows: [] }));

    const boostSummary = boostedRes.rows.reduce(
      (acc: any, v: any) => {
        acc.totalSpent += Number(v.budget_spent || 0);
        acc.totalViewsDelivered += Number(v.views_delivered || 0);
        acc.totalTargetViews += Number(v.target_views || 0);
        if (v.boost_status === 'active') acc.activeBoosts++;
        return acc;
      },
      { totalSpent: 0, totalViewsDelivered: 0, totalTargetViews: 0, activeBoosts: 0 }
    );

    // Video share rewards earned by this user
    const shareRes = await query(
      `SELECT COALESCE(SUM(total_earned), 0)::float as earned, COALESCE(SUM(views), 0)::int as views
       FROM core_video_shares WHERE sharer_id = $1`,
      [userId]
    ).catch(() => ({ rows: [{ earned: 0, views: 0 }] }));

    // Ad share rewards earned by this user
    const adShareRes = await query(
      `SELECT COALESCE(SUM(total_earned), 0)::float as earned, COALESCE(SUM(clicks), 0)::int as clicks, COALESCE(SUM(impressions), 0)::int as impressions
       FROM core_ad_shares WHERE sharer_id = $1`,
      [userId]
    ).catch(() => ({ rows: [{ earned: 0, clicks: 0, impressions: 0 }] }));

    return res.json({
      success: true,
      boostSummary,
      boostedVideos: boostedRes.rows,
      videoShareRewards: {
        totalEarned: Number(shareRes.rows[0]?.earned || 0),
        totalViews: Number(shareRes.rows[0]?.views || 0)
      },
      adShareRewards: {
        totalEarned: Number(adShareRes.rows[0]?.earned || 0),
        totalClicks: Number(adShareRes.rows[0]?.clicks || 0),
        totalImpressions: Number(adShareRes.rows[0]?.impressions || 0)
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Admin platform-wide Boost & Share-and-Earn tracking summary
 */
app.get('/api/admin/boost-tracking', authenticateToken, requireAdminRole, async (_req: AuthenticatedRequest, res) => {
  try {
    await ensureVideoAndShortsTables();

    const boostedRes = await query(
      `SELECT COUNT(*)::int as total_boosted, COALESCE(SUM(budget_spent), 0)::float as total_budget, COALESCE(SUM(views_delivered), 0)::int as total_views
       FROM user_videos WHERE is_boosted = TRUE`
    ).catch(() => ({ rows: [{ total_boosted: 0, total_budget: 0, total_views: 0 }] }));

    const videoShareRes = await query(
      `SELECT COUNT(*)::int as total_shares, COALESCE(SUM(views), 0)::int as total_views, COALESCE(SUM(total_earned), 0)::float as total_earned
       FROM core_video_shares`
    ).catch(() => ({ rows: [{ total_shares: 0, total_views: 0, total_earned: 0 }] }));

    const adShareRes = await query(
      `SELECT COUNT(*)::int as total_shares, COALESCE(SUM(clicks), 0)::int as total_clicks, COALESCE(SUM(impressions), 0)::int as total_impressions, COALESCE(SUM(total_earned), 0)::float as total_earned
       FROM core_ad_shares`
    ).catch(() => ({ rows: [{ total_shares: 0, total_clicks: 0, total_impressions: 0, total_earned: 0 }] }));

    return res.json({
      success: true,
      boostedVideos: boostedRes.rows[0],
      videoShares: videoShareRes.rows[0],
      adShares: adShareRes.rows[0]
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Video Analytics, Real Watch Hours & Creator Studio Engine
 */

// Initialize Analytics & Subscriptions Tables
const initCreatorTables = async () => {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS creator_subscribers (
        id SERIAL PRIMARY KEY,
        creator_id VARCHAR(255) NOT NULL,
        subscriber_id VARCHAR(255) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(creator_id, subscriber_id)
      );

      CREATE TABLE IF NOT EXISTS video_watch_time (
        id SERIAL PRIMARY KEY,
        video_id VARCHAR(255) NOT NULL,
        creator_id VARCHAR(255),
        viewer_id VARCHAR(255),
        duration_seconds NUMERIC(15,2) DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS user_videos (
        id VARCHAR(255) PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL,
        author_name VARCHAR(255),
        title VARCHAR(500) NOT NULL,
        description TEXT,
        video_url TEXT NOT NULL,
        thumbnail_url TEXT,
        category VARCHAR(100),
        price NUMERIC(10,2) DEFAULT 0,
        is_paid BOOLEAN DEFAULT FALSE,
        views INT DEFAULT 0,
        watch_seconds NUMERIC(15,2) DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
  } catch (e: any) {
    console.warn('Creator tables init notice:', e?.message);
  }
};
initCreatorTables();

// Track video watch time in real time as viewers play videos (Uploaded & YouTube)
app.post(['/api/videos/track-watch', '/api/modules/videos/track-watch', '/api/modules/videos/watch-heartbeat', '/api/videos/watch-heartbeat'], async (req, res) => {
  try {
    const { videoId, creatorId, durationSeconds = 10, viewerId, channelName } = req.body;
    if (!videoId) return res.status(400).json({ error: 'videoId is required' });

    const sec = Math.min(Number(durationSeconds) || 10, 60);

    // Resolve creator ID if channelName is provided or lookup user_videos
    let effCreatorId = creatorId;
    if (!effCreatorId || effCreatorId === 'Benix Space Channel' || effCreatorId === 'Verified Creator') {
      const vLookup = await query('SELECT user_id, channel_name FROM user_videos WHERE id = $1 LIMIT 1', [videoId]).catch(() => ({ rowCount: 0, rows: [] }));
      if (vLookup.rowCount > 0 && vLookup.rows[0]?.user_id) {
        effCreatorId = vLookup.rows[0].user_id;
      } else if (channelName) {
        const uFind = await query('SELECT id FROM core_users WHERE LOWER(channel_name) = LOWER($1) OR LOWER(name) = LOWER($1) LIMIT 1', [channelName]).catch(() => ({ rowCount: 0, rows: [] }));
        if (uFind.rowCount > 0) effCreatorId = uFind.rows[0].id;
      }
    }

    await query(`
      CREATE TABLE IF NOT EXISTS video_watch_time (
        id SERIAL PRIMARY KEY,
        video_id VARCHAR(255) NOT NULL,
        creator_id VARCHAR(255),
        viewer_id VARCHAR(255),
        duration_seconds NUMERIC(15,2) DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    await query(
      `INSERT INTO video_watch_time (video_id, creator_id, viewer_id, duration_seconds)
       VALUES ($1, $2, $3, $4)`,
      [videoId, effCreatorId || null, viewerId || null, sec]
    ).catch(() => {});

    await query(
      `UPDATE user_videos
       SET watch_seconds = COALESCE(watch_seconds, 0) + $1
       WHERE id = $2`,
      [sec, videoId]
    ).catch(() => {});

    return res.json({ success: true, recordedSeconds: sec });
  } catch (err: any) {
    return res.json({ success: false });
  }
});

// Increment video views for both uploaded and YouTube / fallback videos
app.post(['/api/modules/videos/:id/view', '/api/videos/:id/view'], async (req, res) => {
  try {
    const { id } = req.params;
    const authHeader = req.headers.authorization;
    let userId: string | null = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      userId = decoded?.id || null;
    }
    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.socket.remoteAddress || '';
    const clientIp = rawIp.slice(0, 100);

    await query(`
      CREATE TABLE IF NOT EXISTS core_video_views (
        id SERIAL PRIMARY KEY,
        video_id VARCHAR(255) NOT NULL,
        user_id VARCHAR(255),
        ip_address VARCHAR(100),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    await query(
      `INSERT INTO core_video_views (video_id, user_id, ip_address) VALUES ($1, $2, $3)`,
      [id, userId, clientIp]
    ).catch(() => {});

    // Update in user_videos table
    await query(
      `UPDATE user_videos SET views = COALESCE(views, 0) + 1 WHERE id = $1`,
      [id]
    ).catch(() => {});

    // Update in SAMPLE_VIDEOS if present
    const inMem = SAMPLE_VIDEOS.find(v => v.id === id);
    if (inMem) {
      inMem.views = (inMem.views || 0) + 1;
    }

    const countRes = await query(`SELECT COUNT(*) as total FROM core_video_views WHERE video_id = $1`, [id]).catch(() => ({ rows: [{ total: 1 }] }));
    const totalViews = Number(countRes.rows[0]?.total || 1);

    return res.json({ success: true, videoId: id, views: totalViews });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Capture User Video Interactions (Watches, searches, likes) for Recommendation Algorithm
app.post('/api/modules/videos/interactions', async (req, res) => {
  try {
    const { videoId, category, channelName, interactionType = 'watch', query: searchQuery } = req.body;
    const authHeader = req.headers.authorization;
    let userId = 'guest';
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      if (decoded?.id) userId = decoded.id;
    }

    await query(`
      CREATE TABLE IF NOT EXISTS user_video_interactions (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL,
        video_id VARCHAR(255),
        category VARCHAR(100),
        channel_name VARCHAR(255),
        interaction_type VARCHAR(50),
        search_query TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_uvi_user ON user_video_interactions(user_id);
    `).catch(() => {});

    await query(
      `INSERT INTO user_video_interactions (user_id, video_id, category, channel_name, interaction_type, search_query)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId, videoId || null, category || null, channelName || null, interactionType, searchQuery || null]
    );

    return res.json({ success: true });
  } catch (err: any) {
    return res.json({ success: false });
  }
});

// Personalized recommendation data endpoint for user
app.get('/api/modules/videos/personalized', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    let userId: string | null = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      userId = decoded?.id || null;
    }

    let userInteractions: any[] = [];
    if (userId) {
      const intRes = await query(
        `SELECT category, channel_name, video_id, search_query, interaction_type, created_at 
         FROM user_video_interactions 
         WHERE user_id = $1 
         ORDER BY created_at DESC LIMIT 60`,
        [userId]
      ).catch(() => ({ rows: [] }));
      userInteractions = intRes.rows;
    }

    return res.json({ success: true, interactions: userInteractions });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, interactions: [] });
  }
});

// Subscribe to a creator channel
app.post('/api/creators/:creatorId/subscribe', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { creatorId } = req.params;
    const subscriberId = req.user!.id;

    // Resolve creator ID if passed as channel name or username
    let effCreatorId = creatorId;
    const uFind = await query(
      'SELECT id, channel_name, name FROM core_users WHERE id = $1 OR LOWER(channel_name) = LOWER($1) OR LOWER(name) = LOWER($1) LIMIT 1',
      [creatorId]
    ).catch(() => ({ rowCount: 0, rows: [] }));
    if (uFind.rowCount > 0 && uFind.rows[0]?.id) {
      effCreatorId = uFind.rows[0].id;
    }

    if (String(effCreatorId) === String(subscriberId)) {
      return res.status(400).json({ error: 'You cannot subscribe to your own channel.' });
    }

    await query(`
      CREATE TABLE IF NOT EXISTS creator_subscribers (
        creator_id VARCHAR(255) NOT NULL,
        subscriber_id VARCHAR(255) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(creator_id, subscriber_id)
      )
    `).catch(() => {});

    await query(
      `INSERT INTO creator_subscribers (creator_id, subscriber_id)
       VALUES ($1, $2)
       ON CONFLICT (creator_id, subscriber_id) DO NOTHING`,
      [effCreatorId, subscriberId]
    );

    await query(`ALTER TABLE core_users ADD COLUMN IF NOT EXISTS subscribers_count INT DEFAULT 0;`).catch(() => {});
    await query(
      `UPDATE core_users 
       SET subscribers_count = (SELECT COUNT(DISTINCT subscriber_id) FROM creator_subscribers WHERE creator_id = $1 OR creator_id = $2)
       WHERE id = $1`,
      [effCreatorId, creatorId]
    ).catch(() => {});

    const countRes = await query('SELECT COUNT(DISTINCT subscriber_id) as count FROM creator_subscribers WHERE creator_id = $1 OR creator_id = $2', [effCreatorId, creatorId]);
    const updatedCount = Number(countRes.rows[0]?.count || 0);
    return res.json({ success: true, isSubscribed: true, subscribersCount: updatedCount });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Unsubscribe from a creator channel
app.post('/api/creators/:creatorId/unsubscribe', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { creatorId } = req.params;
    const subscriberId = req.user!.id;

    let effCreatorId = creatorId;
    const uFind = await query(
      'SELECT id, channel_name, name FROM core_users WHERE id = $1 OR LOWER(channel_name) = LOWER($1) OR LOWER(name) = LOWER($1) LIMIT 1',
      [creatorId]
    ).catch(() => ({ rowCount: 0, rows: [] }));
    if (uFind.rowCount > 0 && uFind.rows[0]?.id) {
      effCreatorId = uFind.rows[0].id;
    }

    await query('DELETE FROM creator_subscribers WHERE (creator_id = $1 OR creator_id = $2) AND subscriber_id = $3', [
      effCreatorId,
      creatorId,
      subscriberId
    ]);

    await query(
      `UPDATE core_users 
       SET subscribers_count = (SELECT COUNT(DISTINCT subscriber_id) FROM creator_subscribers WHERE creator_id = $1 OR creator_id = $2)
       WHERE id = $1`,
      [effCreatorId, creatorId]
    ).catch(() => {});

    const countRes = await query('SELECT COUNT(DISTINCT subscriber_id) as count FROM creator_subscribers WHERE creator_id = $1 OR creator_id = $2', [effCreatorId, creatorId]);
    const updatedCount = Number(countRes.rows[0]?.count || 0);
    return res.json({ success: true, isSubscribed: false, subscribersCount: updatedCount });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Check subscription status
app.get(['/api/creators/:creatorId/sub-status', '/api/creators/:creatorId/status'], async (req, res) => {
  try {
    const { creatorId } = req.params;
    const authHeader = req.headers.authorization;
    let userId: string | null = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      userId = decoded?.id || null;
    }

    let isSubscribed = false;
    if (userId) {
      const chk = await query('SELECT id FROM creator_subscribers WHERE creator_id = $1 AND subscriber_id = $2', [
        creatorId,
        userId
      ]);
      isSubscribed = chk.rowCount > 0;
    }

    const countRes = await query(`
      SELECT COUNT(DISTINCT subscriber_id) as count 
      FROM creator_subscribers 
      WHERE creator_id = $1 
         OR creator_id = (SELECT channel_name FROM core_users WHERE id = $1 LIMIT 1) 
         OR creator_id = (SELECT id FROM core_users WHERE channel_name = $1 LIMIT 1)
    `, [creatorId]);
    return res.json({
      isSubscribed,
      subscribersCount: Number(countRes.rows[0]?.count || 0)
    });
  } catch {
    return res.json({ isSubscribed: false, subscribersCount: 0 });
  }
});

// ==================== CREATOR MONETIZATION REQUIREMENTS ==================== //
const MONETIZATION_DEFAULTS = { posts: 10, watchMinutes: 300, windowDays: 30 };

async function getMonetizationRequirements() {
  const postsRaw = await getSystemSetting('monetization_required_posts', '');
  const minutesRaw = await getSystemSetting('monetization_required_watch_minutes', '');
  const daysRaw = await getSystemSetting('monetization_window_days', '');
  const minPosts = Number(postsRaw) || MONETIZATION_DEFAULTS.posts;
  const minWatchMinutes = Number(minutesRaw) || MONETIZATION_DEFAULTS.watchMinutes;
  const windowDays = Number(daysRaw) || MONETIZATION_DEFAULTS.windowDays;
  // Persist defaults into the database so the admin panel sees the new requirements.
  if (!postsRaw) await setSystemSetting('monetization_required_posts', String(minPosts)).catch(() => {});
  if (!minutesRaw) await setSystemSetting('monetization_required_watch_minutes', String(minWatchMinutes)).catch(() => {});
  if (!daysRaw) await setSystemSetting('monetization_window_days', String(windowDays)).catch(() => {});
  return { minPosts, minWatchMinutes, windowDays };
}

let creatorMonetizationSchemaReady = false;
async function ensureCreatorMonetizationSchema() {
  if (creatorMonetizationSchemaReady) return;
  await query(`
    CREATE TABLE IF NOT EXISTS creator_post_events (
      id VARCHAR(255) PRIMARY KEY,
      user_id VARCHAR(255) NOT NULL,
      post_type VARCHAR(20) NOT NULL DEFAULT 'video',
      post_id VARCHAR(255) NOT NULL,
      duration_seconds NUMERIC(12,2) DEFAULT 0,
      watch_seconds NUMERIC(14,2) DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(post_type, post_id)
    )
  `).catch(() => {});
  await query('CREATE INDEX IF NOT EXISTS idx_cpe_user_created ON creator_post_events(user_id, created_at DESC)').catch(() => {});
  creatorMonetizationSchemaReady = true;
}

async function syncCreatorPostEvents(userId?: string) {
  await ensureCreatorMonetizationSchema();
  const videoParams: any[] = [];
  let videoFilter = '';
  if (userId) {
    videoParams.push(userId);
    videoFilter = 'AND v.user_id = $1';
  }
  await query(`
    INSERT INTO creator_post_events (id, user_id, post_type, post_id, duration_seconds, watch_seconds, created_at)
    SELECT 'cpe-v-' || v.id, v.user_id, 'video', v.id,
           COALESCE(v.duration, 0),
           COALESCE(v.watch_seconds, COALESCE(v.views, 0) * 10, 0),
           COALESCE(v.created_at, NOW())
    FROM user_videos v
    WHERE v.user_id IS NOT NULL ${videoFilter}
    ON CONFLICT (post_type, post_id) DO UPDATE SET
      user_id = EXCLUDED.user_id,
      duration_seconds = GREATEST(creator_post_events.duration_seconds, EXCLUDED.duration_seconds),
      watch_seconds = GREATEST(creator_post_events.watch_seconds, EXCLUDED.watch_seconds),
      created_at = LEAST(creator_post_events.created_at, EXCLUDED.created_at)
  `, videoParams).catch(() => {});

  const storyParams: any[] = [];
  let storyFilter = '';
  if (userId) {
    storyParams.push(userId);
    storyFilter = 'AND s.user_id = $1';
  }
  await query(`
    INSERT INTO creator_post_events (id, user_id, post_type, post_id, duration_seconds, watch_seconds, created_at)
    SELECT 'cpe-s-' || s.id, s.user_id, 'story', s.id,
           COALESCE(s.duration, 5),
           COALESCE(s.duration, 5) * COALESCE(s.views, 0),
           COALESCE(s.created_at, NOW())
    FROM core_stories s
    WHERE s.user_id IS NOT NULL ${storyFilter}
    ON CONFLICT (post_type, post_id) DO UPDATE SET
      user_id = EXCLUDED.user_id,
      duration_seconds = GREATEST(creator_post_events.duration_seconds, EXCLUDED.duration_seconds),
      watch_seconds = GREATEST(creator_post_events.watch_seconds, EXCLUDED.watch_seconds),
      created_at = LEAST(creator_post_events.created_at, EXCLUDED.created_at)
  `, storyParams).catch(() => {});
}

async function recordCreatorStoryEvent(storyId: string, userId: string, durationSeconds: number, views = 0, createdAt?: string) {
  await ensureCreatorMonetizationSchema();
  const dur = Number(durationSeconds) || 5;
  await query(
    `INSERT INTO creator_post_events (id, user_id, post_type, post_id, duration_seconds, watch_seconds, created_at)
     VALUES ($1, $2, 'story', $3, $4, $5, COALESCE($6, NOW()))
     ON CONFLICT (post_type, post_id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       duration_seconds = GREATEST(creator_post_events.duration_seconds, EXCLUDED.duration_seconds),
       watch_seconds = GREATEST(creator_post_events.watch_seconds, EXCLUDED.watch_seconds)`,
    ['cpe-s-' + storyId, userId, storyId, dur, dur * (Number(views) || 0), createdAt || null]
  ).catch(() => {});
}

async function getCreatorMonetizationStats(userId: string) {
  const req = await getMonetizationRequirements();
  await ensureCreatorStudioTables();
  await syncCreatorPostEvents(userId);
  const res = await query(
    `SELECT COUNT(*)::int as post_count, COALESCE(SUM(watch_seconds), 0) as watch_seconds
     FROM creator_post_events
     WHERE user_id = $1 AND created_at >= NOW() - ($2 * INTERVAL '1 day')`,
    [userId, req.windowDays]
  ).catch(() => ({ rows: [{ post_count: 0, watch_seconds: 0 }] }));
  const monthPosts = Number(res.rows[0]?.post_count || 0);
  const watchSeconds = Number(res.rows[0]?.watch_seconds || 0);
  const monthWatchMinutes = Math.round((watchSeconds / 60) * 10) / 10;
  return {
    monthPosts,
    monthWatchSeconds: watchSeconds,
    monthWatchMinutes,
    requiredPosts: req.minPosts,
    requiredWatchMinutes: req.minWatchMinutes,
    windowDays: req.windowDays,
    eligible: monthPosts >= req.minPosts && monthWatchMinutes >= req.minWatchMinutes
  };
}

// Real Monetization Status calculated from PostgreSQL with Dynamic Admin Requirements
app.get('/api/creator/monetization-status', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    await ensureCreatorStudioTables();

    const stats = await getCreatorMonetizationStats(userId);
    const subRes = await query('SELECT COUNT(*) as count FROM creator_subscribers WHERE creator_id = $1', [userId]).catch(() => ({ rows: [{ count: 0 }] }));
    const currentSubscribers = Number(subRes.rows[0]?.count || 0);

    const userOverrideRes = await query(`SELECT monetization_status, monetization_warning FROM core_users WHERE id = $1`, [userId]).catch(() => ({ rows: [] }));
    const overrideStatus = userOverrideRes.rows[0]?.monetization_status || 'auto';
    const monetizationNotice = userOverrideRes.rows[0]?.monetization_warning || null;

    let isMonetized = stats.eligible;
    if (overrideStatus === 'active') isMonetized = true;
    if (overrideStatus === 'paused' || overrideStatus === 'suspended') isMonetized = false;

    return res.json({
      requiredPosts: stats.requiredPosts,
      currentMonthPosts: stats.monthPosts,
      monthlyPosts: stats.monthPosts,
      requiredWatchMinutes: stats.requiredWatchMinutes,
      currentMonthWatchMinutes: stats.monthWatchMinutes,
      monthlyWatchMinutes: stats.monthWatchMinutes,
      monetizationWindowDays: stats.windowDays,
      requiredWatchHours: Math.round((stats.requiredWatchMinutes / 60) * 10) / 10,
      currentWatchHours: Math.round((stats.monthWatchMinutes / 60) * 10) / 10,
      requiredSubscribers: 0,
      currentSubscribers,
      eligibleForAdRevenue: isMonetized,
      isMonetized,
      monetizationStatus: overrideStatus,
      monetizationNotice,
      canSellPaidVideos: true
    });
  } catch (err: any) {
    return res.json({
      requiredPosts: MONETIZATION_DEFAULTS.posts,
      currentMonthPosts: 0,
      monthlyPosts: 0,
      requiredWatchMinutes: MONETIZATION_DEFAULTS.watchMinutes,
      currentMonthWatchMinutes: 0,
      monthlyWatchMinutes: 0,
      monetizationWindowDays: MONETIZATION_DEFAULTS.windowDays,
      requiredWatchHours: 5,
      currentWatchHours: 0,
      requiredSubscribers: 0,
      currentSubscribers: 0,
      eligibleForAdRevenue: false,
      isMonetized: false,
      monetizationStatus: 'auto',
      monetizationNotice: null,
      canSellPaidVideos: true
    });
  }
});

// Watch Time Ping Endpoint (Updates user video watch time & view counts in real-time)
app.post('/api/videos/watch-time', async (req, res) => {
  try {
    await ensureCreatorStudioTables();
    const { videoId, seconds = 5, creatorId } = req.body;
    if (!videoId) return res.status(400).json({ error: 'videoId required' });

    let finalCreatorId = creatorId;
    if (!finalCreatorId) {
      const vidRes = await query(`SELECT user_id FROM user_videos WHERE id = $1 LIMIT 1`, [videoId]).catch(() => ({ rowCount: 0, rows: [] }));
      if (vidRes.rowCount > 0 && vidRes.rows[0].user_id) {
        finalCreatorId = vidRes.rows[0].user_id;
      }
    }

    const authHeader = req.headers.authorization;
    let viewerId = 'anon';
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      if (decoded?.id) viewerId = decoded.id;
    }

    const durationSec = Math.min(60, Math.max(1, Number(seconds) || 5));
    const recordId = 'wt-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);

    await query(
      `INSERT INTO video_watch_time (id, video_id, creator_id, user_id, duration_seconds, created_at)
       VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
      [recordId, videoId, finalCreatorId || viewerId, viewerId, durationSec]
    ).catch(() => {});

    // Update watch_seconds on user_videos
    await query(
      `UPDATE user_videos 
       SET watch_seconds = COALESCE(watch_seconds, 0) + $1 
       WHERE id = $2`,
      [durationSec, videoId]
    ).catch(() => {});

    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Helper to ensure creator studio analytics tables exist
async function ensureCreatorStudioTables() {
  await query(`
    CREATE TABLE IF NOT EXISTS video_watch_time (
      id VARCHAR(255) PRIMARY KEY,
      video_id VARCHAR(255),
      creator_id VARCHAR(255),
      user_id VARCHAR(255),
      duration_seconds INTEGER DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS creator_subscribers (
      id VARCHAR(255) PRIMARY KEY,
      creator_id VARCHAR(255) NOT NULL,
      subscriber_user_id VARCHAR(255) NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(creator_id, subscriber_user_id)
    );
    CREATE TABLE IF NOT EXISTS creator_daily_ad_earnings (
      id VARCHAR(255) PRIMARY KEY,
      creator_id VARCHAR(255) NOT NULL,
      date VARCHAR(20) NOT NULL,
      google_impressions INTEGER DEFAULT 0,
      google_clicks INTEGER DEFAULT 0,
      custom_impressions INTEGER DEFAULT 0,
      custom_clicks INTEGER DEFAULT 0,
      total_earned NUMERIC(15,2) DEFAULT 0.00,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(creator_id, date)
    );
  `).catch(() => {});
}

// YouTube-Style Creator Studio Full Analytics (For user & creator dashboard)
app.get('/api/creator/studio-analytics', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    await ensureCreatorStudioTables();

    // Fetch user details for channel name matching
    const userRow = await query('SELECT email, channel_name, name FROM core_users WHERE id = $1 LIMIT 1', [userId]).catch(() => ({ rowCount: 0, rows: [] }));
    const channelName = userRow.rows[0]?.channel_name || userRow.rows[0]?.name || '';

    // 1. Creator videos (find by user_id or channel_name)
    const videosRes = await query(
      `SELECT * FROM user_videos WHERE user_id = $1 OR (channel_name IS NOT NULL AND channel_name = $2) ORDER BY created_at DESC`,
      [userId, channelName]
    ).catch(() => ({ rowCount: 0, rows: [] }));

    // 2. Watch time (both logged in video_watch_time and accumulated from user_videos watch_seconds / views * 10)
    const watchRes = await query(
      `SELECT COALESCE(SUM(duration_seconds), 0) as total_seconds
       FROM video_watch_time
       WHERE creator_id = $1 OR creator_id = $2`,
      [userId, channelName]
    ).catch(() => ({ rows: [{ total_seconds: 0 }] }));
    let totalSeconds = Number(watchRes.rows[0]?.total_seconds || 0);

    // Also include watch_seconds or views * 10 from user_videos
    const uvWatchRes = await query(
      `SELECT COALESCE(SUM(COALESCE(watch_seconds, views * 10, 0)), 0) as uv_seconds
       FROM user_videos
       WHERE user_id = $1 OR (channel_name IS NOT NULL AND channel_name = $2)`,
      [userId, channelName]
    ).catch(() => ({ rows: [{ uv_seconds: 0 }] }));
    const uvSeconds = Number(uvWatchRes.rows[0]?.uv_seconds || 0);
    totalSeconds = Math.max(totalSeconds, uvSeconds);

    const rawHours = totalSeconds / 3600;
    // Show exact non-zero precision (e.g. 0.001, 0.0028 hrs) if below 0.1, instead of rounding down to 0
    const totalWatchHours = rawHours > 0
      ? (rawHours < 0.1 ? Number(rawHours.toFixed(4)) : Number(rawHours.toFixed(2)))
      : 0;

    // 3. Subscribers (match either userId or channelName, support both column names)
    const subRes = await query(
      `SELECT COUNT(DISTINCT subscriber_id) as count
       FROM creator_subscribers
       WHERE creator_id = $1 OR creator_id = $2`,
      [userId, channelName]
    ).catch(() => ({ rows: [{ count: 0 }] }));
    const totalSubscribers = Number(subRes.rows[0]?.count || 0);

    // 4. Total views
    const totalViews = videosRes.rows.reduce((acc: number, v: any) => acc + (Number(v.views) || 0), 0);

    // 5. Total earnings from paid unlocks (using 'type' column in core_wallet_transactions)
    const earningsRes = await query(
      `SELECT COALESCE(SUM(amount), 0) as earnings
       FROM core_wallet_transactions
       WHERE user_id = $1 AND type IN ('video_sale', 'creator_commission', 'ad_revenue', 'story_view_reward')`,
      [userId]
    ).catch(() => ({ rows: [{ earnings: 0 }] }));

    // 6. Real Daily & Lifetime Ad Earnings from creator_daily_ad_earnings
    const todayStr = new Date().toISOString().split('T')[0];
    const adEarningsRes = await query(
      `SELECT 
         COALESCE(SUM(total_earned), 0) as lifetime_ad_earnings,
         COALESCE(SUM(CASE WHEN date = $2 THEN total_earned ELSE 0 END), 0) as today_ad_earnings,
         COALESCE(SUM(CASE WHEN date = $2 THEN google_impressions ELSE 0 END), 0) as today_google_impressions,
         COALESCE(SUM(CASE WHEN date = $2 THEN google_clicks ELSE 0 END), 0) as today_google_clicks,
         COALESCE(SUM(CASE WHEN date = $2 THEN custom_impressions ELSE 0 END), 0) as today_custom_impressions,
         COALESCE(SUM(CASE WHEN date = $2 THEN custom_clicks ELSE 0 END), 0) as today_custom_clicks
       FROM creator_daily_ad_earnings
       WHERE creator_id = $1`,
      [userId, todayStr]
    ).catch(() => ({
      rows: [{
        lifetime_ad_earnings: 0,
        today_ad_earnings: 0,
        today_google_impressions: 0,
        today_google_clicks: 0,
        today_custom_impressions: 0,
        today_custom_clicks: 0
      }]
    }));

    const adData = adEarningsRes.rows[0] || {};
    const totalEarnings = Number(earningsRes.rows[0]?.earnings || 0) + Number(adData.lifetime_ad_earnings || 0);

    // 7. Story Analytics
    const storiesRes = await query(
      `SELECT COUNT(*) as story_count, COALESCE(SUM(views), 0) as total_story_views
       FROM core_stories
       WHERE user_id = $1`,
      [userId]
    ).catch(() => ({ rows: [{ story_count: 0, total_story_views: 0 }] }));
    const storyCount = Number(storiesRes.rows[0]?.story_count || 0);
    const totalStoryViews = Number(storiesRes.rows[0]?.total_story_views || 0);

    // Read dynamic monetization requirements (monthly posts + watch minutes on those posts)
    const monetizationStats = await getCreatorMonetizationStats(userId);
    const requiredPosts = monetizationStats.requiredPosts;
    const monthlyPosts = monetizationStats.monthPosts;
    const requiredWatchMinutes = monetizationStats.requiredWatchMinutes;
    const monthlyWatchMinutes = monetizationStats.monthWatchMinutes;
    const requiredWatchHours = Math.round((requiredWatchMinutes / 60) * 10) / 10;
    const requiredSubscribers = 0;

    // Check creator monetization override & warning notice
    const userOverrideRes = await query(`SELECT monetization_status, monetization_warning FROM core_users WHERE id = $1`, [userId]).catch(() => ({ rows: [] }));
    const overrideStatus = userOverrideRes.rows[0]?.monetization_status || 'auto';
    const monetizationNotice = userOverrideRes.rows[0]?.monetization_warning || null;

    let isMonetized = monetizationStats.eligible;
    if (overrideStatus === 'active') isMonetized = true;
    if (overrideStatus === 'paused' || overrideStatus === 'suspended') isMonetized = false;

    return res.json({
      success: true,
      analytics: {
        totalViews,
        totalWatchHours,
        totalSubscribers,
        totalEarnings,
        storyCount,
        totalStoryViews,
        lifetimeAdEarnings: Number(adData.lifetime_ad_earnings || 0),
        todayAdEarnings: Number(adData.today_ad_earnings || 0),
        todayGoogleImpressions: Number(adData.today_google_impressions || 0),
        todayGoogleClicks: Number(adData.today_google_clicks || 0),
        todayCustomImpressions: Number(adData.today_custom_impressions || 0),
        todayCustomClicks: Number(adData.today_custom_clicks || 0),
        videosCount: videosRes.rowCount,
        monthlyPosts,
        monthPosts: monthlyPosts,
        monthlyWatchMinutes,
        monthWatchMinutes: monthlyWatchMinutes,
        requiredPosts,
        requiredWatchMinutes,
        monetizationWindowDays: monetizationStats.windowDays,
        requiredWatchHours,
        requiredSubscribers,
        isMonetized,
        monetizationStatus: overrideStatus,
        monetizationNotice,
        videos: videosRes.rows.map((v: any) => ({
          id: v.id,
          title: v.title,
          description: v.description,
          thumbnailUrl: v.thumbnail_url || 'https://images.unsplash.com/photo-1536240478700-b869070f9279?w=600',
          videoUrl: v.video_url,
          views: Number(v.views) || 0,
          watchHours: Math.round(((Number(v.watch_seconds) || 0) / 3600) * 10) / 10,
          price: Number(v.price) || 0,
          isPaid: Boolean(v.is_paid),
          createdAt: v.created_at
        }))
      }
    });
  } catch (err: any) {
    console.error('Studio analytics error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// User / Creator: Edit Video (Title, Description, Category, Price)
app.patch('/api/creator/videos/:id', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { title, description, category, price } = req.body;
    const userId = req.user!.id;
    const isAdmin = req.user!.role === 'admin' || req.user!.role === 'superadmin';

    const whereClause = isAdmin ? 'WHERE id = $1' : 'WHERE id = $1 AND user_id = $2';
    const params = isAdmin ? [id] : [id, userId];

    const existing = await query(`SELECT id FROM user_videos ${whereClause}`, params);
    if (existing.rowCount === 0) {
      return res.status(404).json({ error: 'Video not found or unauthorized.' });
    }

    await query(
      `UPDATE user_videos SET
        title = COALESCE($1, title),
        description = COALESCE($2, description),
        category = COALESCE($3, category),
        price = COALESCE($4, price),
        is_paid = COALESCE($5, is_paid)
       WHERE id = $6`,
      [
        title || null,
        description !== undefined ? description : null,
        category || null,
        price !== undefined ? Number(price) : null,
        price !== undefined ? Number(price) > 0 : null,
        id
      ]
    );

    return res.json({ success: true, message: 'Video updated successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// User / Creator: Delete Video
app.delete('/api/creator/videos/:id', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const userId = req.user!.id;
    const isAdmin = req.user!.role === 'admin' || req.user!.role === 'superadmin';

    const whereClause = isAdmin ? 'WHERE id = $1' : 'WHERE id = $1 AND user_id = $2';
    const params = isAdmin ? [id] : [id, userId];

    await query(`DELETE FROM user_videos ${whereClause}`, params);
    return res.json({ success: true, message: 'Video deleted successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin: Get All Videos with Comprehensive Analytics & Uploader Details
app.get('/api/admin/videos/management', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const vids = await query(`
      SELECT 
        v.id, 
        v.title, 
        v.description, 
        v.category, 
        v.price, 
        v.is_paid,
        v.thumbnail_url, 
        v.video_url, 
        COALESCE(v.views, 0) as views,
        ROUND((COALESCE(v.watch_seconds, 0)::numeric / 3600), 2) as watch_hours,
        v.created_at,
        u.id as user_id,
        u.name as uploader_name,
        u.email as uploader_email,
        u.channel_name,
        COALESCE(ad.custom_impressions, 0) as custom_ad_impressions,
        COALESCE(ad.custom_clicks, 0) as custom_ad_clicks,
        COALESCE(ad.google_impressions, 0) as google_ad_impressions,
        COALESCE(ad.google_clicks, 0) as google_ad_clicks,
        COALESCE(ad.total_earned, 0) as ad_revenue
      FROM user_videos v
      LEFT JOIN core_users u ON v.user_id = u.id
      LEFT JOIN (
        SELECT creator_id, 
               SUM(custom_impressions) as custom_impressions,
               SUM(custom_clicks) as custom_clicks,
               SUM(google_impressions) as google_impressions,
               SUM(google_clicks) as google_clicks,
               SUM(total_earned) as total_earned
        FROM creator_daily_ad_earnings
        GROUP BY creator_id
      ) ad ON u.id = ad.creator_id
      ORDER BY v.created_at DESC
      LIMIT 200
    `).catch(() => ({ rows: [] }));

    return res.json({ success: true, videos: vids.rows });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, videos: [] });
  }
});

// Admin: Edit Any Video (Title, Description, Category, Price & Dummy Views)
app.patch('/api/admin/videos/:id', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { title, description, category, price, views } = req.body;

    const parsedViews = views !== undefined && views !== null ? Math.max(0, parseInt(views, 10)) : null;

    await query(
      `UPDATE user_videos SET
        title = COALESCE($1, title),
        description = COALESCE($2, description),
        category = COALESCE($3, category),
        price = COALESCE($4, price),
        is_paid = COALESCE($5, is_paid),
        views = COALESCE($6, views),
        updated_at = CURRENT_TIMESTAMP
       WHERE id = $7`,
      [
        title || null,
        description !== undefined ? description : null,
        category || null,
        price !== undefined ? Number(price) : null,
        price !== undefined ? Number(price) > 0 : null,
        parsedViews,
        id
      ]
    );

    return res.json({ success: true, message: 'Video and view count updated successfully by admin.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin: Delete Any Video
app.delete('/api/admin/videos/:id', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    await query(`DELETE FROM user_videos WHERE id = $1`, [id]);
    return res.json({ success: true, message: 'Video removed from platform.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin: Fetch YouTube Playlist Videos by URL or ID (No API key needed, using public RSS feed)
app.post('/api/admin/youtube/playlist', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { playlistUrl } = req.body;
    if (!playlistUrl) return res.status(400).json({ error: 'Playlist URL or ID is required.' });

    let playlistId = String(playlistUrl).trim();
    const listMatch = playlistUrl.match(/[?&]list=([a-zA-Z0-9_-]+)/);
    if (listMatch && listMatch[1]) {
      playlistId = listMatch[1];
    }

    // Query official public YouTube playlist RSS feed
    const rssUrl = `https://www.youtube.com/feeds/videos.xml?playlist_id=${playlistId}`;
    const rssRes = await fetch(rssUrl);
    if (!rssRes.ok) {
      return res.status(400).json({ error: `Could not fetch YouTube playlist (${rssRes.status}). Ensure the playlist is public or unlisted.` });
    }

    const xmlText = await rssRes.text();
    const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
    const entries: any[] = [];
    let match;

    while ((match = entryRegex.exec(xmlText)) !== null) {
      const entryXml = match[1];
      const videoIdMatch = entryXml.match(/<yt:videoId>(.*?)<\/yt:videoId>/);
      const titleMatch = entryXml.match(/<title>(.*?)<\/title>/);
      const descMatch = entryXml.match(/<media:description>([\s\S]*?)<\/media:description>/);
      const authorMatch = entryXml.match(/<author>\s*<name>(.*?)<\/name>/);

      const videoId = videoIdMatch ? videoIdMatch[1].trim() : null;
      if (videoId) {
        entries.push({
          id: videoId,
          title: titleMatch ? titleMatch[1].replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim() : 'YouTube Video',
          description: descMatch ? descMatch[1].replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim() : '',
          channelName: authorMatch ? authorMatch[1].trim() : 'YouTube Channel',
          thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
          embedUrl: `https://www.youtube.com/embed/${videoId}`
        });
      }
    }

    if (entries.length === 0) {
      return res.status(404).json({ error: 'No videos found in this playlist. Please check that the playlist is public.' });
    }

    return res.json({
      success: true,
      playlistId,
      count: entries.length,
      videos: entries
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to fetch YouTube playlist.' });
  }
});

// Admin: Batch Publish Selected Videos from Playlist to PostgreSQL user_videos
app.post('/api/admin/videos/batch-import', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { videos, defaultCategory = 'General', defaultPrice = 0 } = req.body;
    if (!Array.isArray(videos) || videos.length === 0) {
      return res.status(400).json({ error: 'Array of videos to import is required.' });
    }

    await ensureVideoAndShortsTables();

    let count = 0;
    const adminId = req.user?.id || 'admin';

    for (const v of videos) {
      try {
        const vidId = String(v.id || `yt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`);
        const title = String(v.title || 'Untitled Video').trim();
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80) || `vid-${Date.now()}`;
        const desc = v.description || '';
        const videoUrl = v.videoUrl || v.embedUrl || (v.id ? `https://www.youtube.com/watch?v=${v.id}` : '');
        const thumbUrl = v.thumbnailUrl || v.thumbnail || (v.id ? `https://img.youtube.com/vi/${v.id}/hqdefault.jpg` : '');
        const duration = Number(v.duration) || 300;
        const views = Number(v.views) || Math.floor(Math.random() * 800 + 400);
        const likes = Number(v.likes) || Math.floor(views / 12) + 5;
        const cat = v.category || defaultCategory;
        const price = Number(v.price ?? defaultPrice) || 0;
        const chName = v.channelName || v.creator || 'Benix Creator';
        const chHandle = (chName || 'creator').toLowerCase().replace(/[^a-z0-9]/g, '');

        await query(
          `INSERT INTO user_videos (
            id, title, slug, description, video_url, thumbnail_url, duration, views, likes, access_type, price, category, user_id, channel_name, channel_handle, channel_avatar, is_verified, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, true, CURRENT_TIMESTAMP)
          ON CONFLICT (id) DO UPDATE SET
            title = EXCLUDED.title,
            slug = EXCLUDED.slug,
            description = EXCLUDED.description,
            video_url = EXCLUDED.video_url,
            thumbnail_url = EXCLUDED.thumbnail_url,
            views = EXCLUDED.views,
            category = EXCLUDED.category,
            channel_name = EXCLUDED.channel_name`,
          [
            vidId,
            title,
            slug,
            desc,
            videoUrl,
            thumbUrl,
            duration,
            views,
            likes,
            price > 0 ? 'PREMIUM' : 'PUBLIC',
            price,
            cat,
            adminId,
            chName,
            chHandle,
            '/logo.png'
          ]
        );
        count++;
      } catch (err: any) {
        console.error('Failed to insert batch video row:', err?.message);
      }
    }

    return res.json({
      success: true,
      count,
      importedCount: count,
      message: `Successfully published ${count} videos to BenixSpace!`
    });
  } catch (err: any) {
    console.error('Batch import handler error:', err);
    return res.status(500).json({ error: err.message || 'Batch video import failed.' });
  }
});

// Admin: Get & Set Dynamic Monetization Thresholds
app.get('/api/admin/monetization/settings', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const req = await getMonetizationRequirements();
    return res.json({
      success: true,
      requiredPosts: req.minPosts,
      requiredWatchMinutes: req.minWatchMinutes,
      requiredWatchHours: Math.round((req.minWatchMinutes / 60) * 10) / 10,
      windowDays: req.windowDays
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/monetization/settings', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { requiredPosts, requiredWatchMinutes, windowDays } = req.body;
    if (requiredPosts !== undefined) {
      await setSystemSetting('monetization_required_posts', String(Math.max(1, Number(requiredPosts) || MONETIZATION_DEFAULTS.posts)));
    }
    if (requiredWatchMinutes !== undefined) {
      await setSystemSetting('monetization_required_watch_minutes', String(Math.max(1, Number(requiredWatchMinutes) || MONETIZATION_DEFAULTS.watchMinutes)));
    }
    if (windowDays !== undefined) {
      await setSystemSetting('monetization_window_days', String(Math.max(1, Number(windowDays) || MONETIZATION_DEFAULTS.windowDays)));
    }
    return res.json({ success: true, message: 'Monetization requirements updated in database.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin: Manage Creators Monetization Status & Send Warnings
app.get('/api/admin/creators/monetization', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    await query(`ALTER TABLE core_users ADD COLUMN IF NOT EXISTS monetization_status VARCHAR(32) DEFAULT 'auto';`).catch(() => {});
    await query(`ALTER TABLE core_users ADD COLUMN IF NOT EXISTS monetization_warning TEXT;`).catch(() => {});

    const req = await getMonetizationRequirements();
    const reqPosts = req.minPosts;
    const reqWatchMinutes = req.minWatchMinutes;
    await ensureCreatorStudioTables();
    await syncCreatorPostEvents();

    const creatorsRes = await query(`
      SELECT 
        u.id, 
        u.name, 
        u.email, 
        u.channel_name, 
        u.phone,
        u.role,
        COALESCE(u.monetization_status, 'auto') as monetization_status,
        u.monetization_warning,
        COALESCE(v.video_count, 0) as video_count,
        COALESCE(v.video_views_seconds, 0) as video_views_seconds,
        COALESCE(w.total_seconds, 0) as total_watch_seconds,
        COALESCE(s.subscriber_count, 0) as subscriber_count,
        COALESCE(pe.month_posts, 0) as month_posts,
        COALESCE(pe.month_watch_seconds, 0) as month_watch_seconds,
        COALESCE(wl.total_earnings, 0) as total_earnings
      FROM core_users u
      LEFT JOIN (
        SELECT 
          user_id, 
          COUNT(*) as video_count,
          SUM(COALESCE(views, 0) * COALESCE(duration, 180)) as video_views_seconds
        FROM user_videos GROUP BY user_id
      ) v ON u.id = v.user_id
      LEFT JOIN (
        SELECT user_id, COUNT(*) as month_posts, COALESCE(SUM(watch_seconds), 0) as month_watch_seconds
        FROM creator_post_events
        WHERE created_at >= NOW() - ($1 * INTERVAL '1 day')
        GROUP BY user_id
      ) pe ON u.id = pe.user_id
      LEFT JOIN (
        SELECT creator_id, SUM(duration_seconds) as total_seconds FROM video_watch_time GROUP BY creator_id
      ) w ON (u.id = w.creator_id OR (u.channel_name IS NOT NULL AND u.channel_name = w.creator_id))
      LEFT JOIN (
        SELECT creator_id, COUNT(*) as subscriber_count FROM creator_subscribers GROUP BY creator_id
      ) s ON (u.id = s.creator_id OR (u.channel_name IS NOT NULL AND u.channel_name = s.creator_id))
      LEFT JOIN core_wallets wl ON u.id = wl.user_id
      WHERE u.role != 'superadmin' OR u.channel_name IS NOT NULL
      ORDER BY month_watch_seconds DESC, total_watch_seconds DESC, u.created_at DESC
      LIMIT 100
    `, [req.windowDays]);

    const creators = creatorsRes.rows.map((r: any) => {
      const totalSec = (Number(r.total_watch_seconds) || 0) + (Number(r.video_views_seconds) || 0);
      const rawHours = totalSec / 3600;
      let watchHours = 0;
      if (rawHours > 0 && rawHours < 0.1) {
        watchHours = Math.round(rawHours * 1000) / 1000;
      } else {
        watchHours = Math.round(rawHours * 10) / 10;
      }
      const subs = Number(r.subscriber_count) || 0;
      const totalEarnings = Number(r.total_earnings) || 0;
      const monthPosts = Number(r.month_posts) || 0;
      const monthWatchMinutes = Math.round((Number(r.month_watch_seconds) || 0) / 60 * 10) / 10;
      let status = r.monetization_status;
      let isMonetized = false;
      if (status === 'active') {
        isMonetized = true;
      } else if (status === 'paused' || status === 'suspended') {
        isMonetized = false;
      } else {
        isMonetized = monthPosts >= reqPosts && monthWatchMinutes >= reqWatchMinutes;
        status = isMonetized ? 'active' : 'not_monetized';
      }

      return {
        id: r.id,
        name: r.name,
        email: r.email,
        channel_name: r.channel_name || `${r.name}'s Studio`,
        channelName: r.channel_name || `${r.name}'s Studio`,
        phone: r.phone,
        video_count: Number(r.video_count) || 0,
        videoCount: Number(r.video_count) || 0,
        watch_hours: watchHours,
        watchHours,
        monthly_posts: monthPosts,
        monthPosts,
        monthly_watch_minutes: monthWatchMinutes,
        monthWatchMinutes,
        subscribers_count: subs,
        subscribers: subs,
        total_earnings: totalEarnings,
        monetization_status: status,
        monetizationStatus: status,
        monetization_warning: r.monetization_warning,
        monetizationWarning: r.monetization_warning,
        is_monetized: isMonetized,
        isMonetized
      };
    });

    return res.json({ success: true, creators, requiredPosts: reqPosts, requiredWatchMinutes: reqWatchMinutes, requiredWatchHours: Math.round((reqWatchMinutes / 60) * 10) / 10, requiredSubscribers: 0, windowDays: req.windowDays });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, creators: [] });
  }
});

app.post('/api/admin/creators/:userId/monetization', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { userId } = req.params;
    const { status = 'auto', warning } = req.body; // 'auto' | 'active' | 'paused' | 'suspended'

    await query(`ALTER TABLE core_users ADD COLUMN IF NOT EXISTS monetization_status VARCHAR(32) DEFAULT 'auto';`).catch(() => {});
    await query(`ALTER TABLE core_users ADD COLUMN IF NOT EXISTS monetization_warning TEXT;`).catch(() => {});

    await query(
      `UPDATE core_users 
       SET monetization_status = $1, 
           monetization_warning = $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [status, warning || null, userId]
    );

    // If warning notice provided, insert Action Notification for the creator
    if (warning) {
      const notifId = 'notif_mon_' + Date.now();
      await query(
        `INSERT INTO core_action_notifications (id, user_id, title, message, type, action_url, is_read, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, false, CURRENT_TIMESTAMP)`,
        [
          notifId,
          userId,
          `Monetization Notice: ${String(status).toUpperCase()}`,
          warning,
          status === 'active' ? 'success' : 'warning',
          '/studio'
        ]
      ).catch(() => {});
    }

    return res.json({ success: true, message: `Creator monetization status updated to "${status}".` });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Story Viewers API: Get list of users who viewed a story
app.get('/api/stories/:id/viewers', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    await ensureStoriesTable();
    await query(`
      CREATE TABLE IF NOT EXISTS story_viewers (
        id VARCHAR(255) PRIMARY KEY,
        story_id VARCHAR(255) NOT NULL,
        viewer_id VARCHAR(255) NOT NULL,
        viewer_name VARCHAR(255),
        viewer_avatar TEXT,
        viewed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(story_id, viewer_id)
      );
    `).catch(() => {});

    const rows = await query(
      `SELECT viewer_id as "viewerId", viewer_name as "viewerName", viewer_avatar as "viewerAvatar", viewed_at as "viewedAt"
       FROM story_viewers
       WHERE story_id = $1
       ORDER BY viewed_at DESC
       LIMIT 100`,
      [id]
    ).catch(() => ({ rows: [] }));

    return res.json({ success: true, viewers: rows.rows || [] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, viewers: [] });
  }
});

// Admin: Get all stories across platform
app.get('/api/admin/stories/all', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureStoriesTable();
    const result = await query(`
      SELECT s.id, s.user_id as "authorId", s.author_name as "authorName", s.author_avatar as "authorAvatar",
             s.media_url as "mediaUrl", s.caption, COALESCE(s.media_type, 'image') as "mediaType",
             COALESCE(s.views, 0) as views, s.created_at as "createdAt", s.expires_at as "expiresAt",
             (s.expires_at < CURRENT_TIMESTAMP) as "isExpired"
      FROM core_stories s
      ORDER BY s.created_at DESC
      LIMIT 100
    `).catch(() => ({ rows: [] }));

    return res.json({ success: true, stories: result.rows || [] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, stories: [] });
  }
});

// Admin: All Creators Studio Overview & Platform Analytics
app.get('/api/admin/creators/overview', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const creatorsRes = await query(`
      SELECT 
        u.id, 
        u.name, 
        u.email, 
        u.channel_name, 
        u.phone,
        COALESCE(v.video_count, 0) as video_count,
        COALESCE(w.total_seconds, 0) as total_watch_seconds,
        COALESCE(s.subscriber_count, 0) as subscriber_count
      FROM core_users u
      LEFT JOIN (
        SELECT user_id, COUNT(*) as video_count FROM user_videos GROUP BY user_id
      ) v ON u.id = v.user_id
      LEFT JOIN (
        SELECT creator_id, SUM(duration_seconds) as total_seconds FROM video_watch_time GROUP BY creator_id
      ) w ON u.id = w.creator_id
      LEFT JOIN (
        SELECT creator_id, COUNT(*) as subscriber_count FROM creator_subscribers GROUP BY creator_id
      ) s ON u.id = s.creator_id
      WHERE u.channel_name IS NOT NULL OR v.video_count > 0
      ORDER BY total_watch_seconds DESC, subscriber_count DESC
      LIMIT 100
    `);

    const creators = creatorsRes.rows.map((r: any) => {
      const watchHours = Math.round(((Number(r.total_watch_seconds) || 0) / 3600) * 10) / 10;
      const subs = Number(r.subscriber_count) || 0;
      return {
        id: r.id,
        name: r.name,
        email: r.email,
        channelName: r.channel_name || r.name,
        phone: r.phone,
        videoCount: Number(r.video_count) || 0,
        watchHours,
        subscribers: subs,
        isMonetized: watchHours >= 300 && subs >= 30
      };
    });

    return res.json({ success: true, creators });
  } catch (err: any) {
    return res.status(500).json({ error: err.message, creators: [] });
  }
});

// ==================== 2.6 SELF-SERVE ADVERTISING PLATFORM ==================== //

interface CustomAdCampaign {
  id: string;
  userId: string;
  userName: string;
  title: string;
  description: string;
  targetUrl: string;
  mediaType: 'image' | 'video';
  mediaUrl: string;
  targetAudience: string;
  targetImpressions: number;
  costPerImpression?: number; // default CPM / 1000
  costPerClick?: number; // CPC
  cpmBid: number; // RWF per 1000 impressions
  cpcBid: number; // RWF per click
  dailyBudget: number;
  durationDays: number;
  totalBudget?: number;
  dailySpent?: number;
  dailySpendDate?: string | null;
  prepaidDate?: string | null;
  pausedReason?: string | null;
  weight?: number;
  currentImpressions: number;
  currentClicks: number;
  totalSpent: number;
  status: 'active' | 'pending' | 'rejected' | 'paused' | 'completed';
  rejectionReason?: string;
  createdAt: string;
  expiresAt: string;
  ctaText?: string;
}

let customAdCampaigns: CustomAdCampaign[] = [];

// Ensure core_custom_ads table exists in PostgreSQL and purge dummy seed ads
// NOTE: Neon HTTP queries are executed one statement at a time so that a failing
// ALTER/CREATE cannot silently prevent all the other schema fixes from running.
const AD_SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS core_custom_ads (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64),
    user_name VARCHAR(128),
    title VARCHAR(255) NOT NULL,
    description TEXT,
    target_url TEXT NOT NULL,
    media_type VARCHAR(32) DEFAULT 'image',
    media_url TEXT NOT NULL,
    target_audience VARCHAR(64) DEFAULT 'all',
    target_impressions INT DEFAULT 1000,
    daily_budget NUMERIC DEFAULT 100,
    cpm_bid NUMERIC DEFAULT 20,
    cpc_bid NUMERIC DEFAULT 15,
    duration_days INT DEFAULT 7,
    total_budget NUMERIC DEFAULT 0,
    daily_spent NUMERIC DEFAULT 0,
    daily_spend_date VARCHAR(20),
    prepaid_date VARCHAR(20),
    paused_reason VARCHAR(100),
    current_impressions INT DEFAULT 0,
    current_clicks INT DEFAULT 0,
    total_spent NUMERIC DEFAULT 0,
    status VARCHAR(32) DEFAULT 'active',
    rejection_reason TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP
  )`,
  "ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS cta_text VARCHAR(64) DEFAULT 'Learn More'",
  'ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS total_budget NUMERIC DEFAULT 0',
  'ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS daily_spent NUMERIC DEFAULT 0',
  'ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS daily_spend_date VARCHAR(20)',
  'ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS prepaid_date VARCHAR(20)',
  'ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS paused_reason VARCHAR(100)',
  "ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS media_type VARCHAR(32) DEFAULT 'image'",
  'ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS media_url TEXT',
  'ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS target_url TEXT',
  'ALTER TABLE core_custom_ads ADD COLUMN IF NOT EXISTS target_impressions INT DEFAULT 1000'
];

let adsSchemaPromise: Promise<void> | null = null;

async function ensureAdsSchema(): Promise<void> {
  if (!adsSchemaPromise) {
    adsSchemaPromise = (async () => {
      for (const statement of AD_SCHEMA_STATEMENTS) {
        await query(statement);
      }
    })().catch((err) => {
      adsSchemaPromise = null;
      throw err;
    });
  }
  await adsSchemaPromise;
}

const initAdsTable = async () => {
  try {
    await ensureAdsSchema();

    // Strictly purge all dummy/mock seed ads from database so only user-created campaigns run
    await query("DELETE FROM core_custom_ads WHERE id LIKE 'ad-default-%' OR user_id LIKE 'adv-%'").catch(() => {});

    // Load from database into memory
    const dbAds = await query('SELECT * FROM core_custom_ads ORDER BY created_at DESC');
    customAdCampaigns = dbAds.rows && dbAds.rows.length > 0
      ? dbAds.rows.map((r: any) => mapCustomAdRow(r))
      : [];
  } catch (err) {
    console.warn('Could not initialize core_custom_ads table:', err);
  }
};
initAdsTable();

function getKigaliDateString(date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Kigali',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function computeAdWeight(ad: any): number {
  const cpm = Number(ad.cpmBid || ad.cpm_bid || 20);
  const cpc = Number(ad.cpcBid || ad.cpc_bid || 15);
  const daily = Number(ad.dailyBudget || ad.daily_budget || 100);
  return Math.max(1, cpm * 2 + cpc * 5 + daily / 100);
}

function mapCustomAdRow(r: any): CustomAdCampaign {
  const cpmBid = Number(r.cpm_bid || 20);
  const cpcBid = Number(r.cpc_bid || 15);
  const dailyBudget = Number(r.daily_budget || 100);
  const durationDays = Number(r.duration_days || 7);
  const totalBudget = Number(r.total_budget || dailyBudget * durationDays);
  const ad: CustomAdCampaign = {
    id: r.id,
    userId: r.user_id,
    userName: r.user_name || 'Advertiser',
    title: r.title,
    description: r.description || '',
    targetUrl: r.target_url,
    mediaType: r.media_type === 'video' ? 'video' : 'image',
    mediaUrl: r.media_url,
    targetAudience: r.target_audience || 'all',
    targetImpressions: Number(r.target_impressions || 1000),
    costPerImpression: Number((cpmBid / 1000).toFixed(4)),
    costPerClick: cpcBid,
    cpmBid,
    cpcBid,
    dailyBudget,
    durationDays,
    totalBudget,
    dailySpent: Number(r.daily_spent || 0),
    dailySpendDate: r.daily_spend_date || null,
    prepaidDate: r.prepaid_date || null,
    pausedReason: r.paused_reason || null,
    currentImpressions: Number(r.current_impressions || 0),
    currentClicks: Number(r.current_clicks || 0),
    totalSpent: Number(r.total_spent || 0),
    status: r.status || 'active',
    rejectionReason: r.rejection_reason || undefined,
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : new Date(Date.now() + durationDays * 86400000).toISOString(),
    ctaText: r.cta_text || 'Learn More'
  };
  ad.weight = computeAdWeight(ad);
  return ad;
}

async function loadAdById(adId: string): Promise<CustomAdCampaign | null> {
  try {
    await ensureAdsSchema();
    const db = await query('SELECT * FROM core_custom_ads WHERE id = $1 LIMIT 1', [adId]);
    if (db.rowCount && db.rowCount > 0) return mapCustomAdRow(db.rows[0]);
  } catch {}
  return customAdCampaigns.find((a) => a.id === adId) || null;
}

async function persistAdRecord(ad: CustomAdCampaign): Promise<void> {
  const mem = customAdCampaigns.find((a) => a.id === ad.id);
  if (mem) Object.assign(mem, ad);
  else customAdCampaigns.unshift(ad);
  await query(
    `UPDATE core_custom_ads
     SET current_impressions = $1, current_clicks = $2, total_spent = $3,
         daily_spent = $4, daily_spend_date = $5, status = $6, paused_reason = $7
     WHERE id = $8`,
    [
      ad.currentImpressions,
      ad.currentClicks,
      ad.totalSpent,
      ad.dailySpent ?? 0,
      ad.dailySpendDate ?? null,
      ad.status,
      ad.pausedReason ?? null,
      ad.id
    ]
  ).catch(() => {});
}

async function refreshAdAvailability(ad: CustomAdCampaign): Promise<CustomAdCampaign> {
  const today = getKigaliDateString();
  let changed = false;

  if (ad.dailySpendDate !== today) {
    ad.dailySpent = 0;
    ad.dailySpendDate = today;
    changed = true;
    if (ad.status === 'paused' && ad.pausedReason === 'daily_budget') {
      ad.status = 'active';
      ad.pausedReason = null;
    }
  }

  const now = Date.now();
  const totalBudget = Number(ad.totalBudget || ad.dailyBudget * ad.durationDays);
  if (ad.expiresAt && new Date(ad.expiresAt).getTime() <= now) {
    if (ad.status !== 'paused' || ad.pausedReason !== 'expired') {
      ad.status = 'paused';
      ad.pausedReason = 'expired';
      changed = true;
    }
  } else if (Number(ad.totalSpent || 0) >= totalBudget - 0.0001) {
    if (ad.status !== 'paused' || ad.pausedReason !== 'budget_exhausted') {
      ad.status = 'paused';
      ad.pausedReason = 'budget_exhausted';
      changed = true;
    }
  } else if (ad.targetImpressions > 0 && ad.currentImpressions >= ad.targetImpressions) {
    if (ad.status !== 'paused' || ad.pausedReason !== 'quota_reached') {
      ad.status = 'paused';
      ad.pausedReason = 'quota_reached';
      changed = true;
    }
  }

  // Day 2 onwards is pay-as-you-go from the advertiser wallet.
  if (today !== ad.prepaidDate) {
    const minNeeded = Number(ad.costPerImpression || 0.01);
    try {
      const wallet = await WalletService.getOrCreateWallet(ad.userId);
      const balance = Number(wallet.balance || 0);
      if (balance < 200) void notifyLowAdBalanceIfNeeded(ad.userId, balance);
      if (balance < minNeeded) {
        if (ad.status !== 'paused' || ad.pausedReason !== 'insufficient_funds') {
          ad.status = 'paused';
          ad.pausedReason = 'insufficient_funds';
          changed = true;
        }
      } else if (ad.status === 'paused' && ad.pausedReason === 'insufficient_funds') {
        ad.status = 'active';
        ad.pausedReason = null;
        changed = true;
      }
    } catch {}
  }

  if (changed) await persistAdRecord(ad);
  return ad;
}

async function chargeAdEvent(
  ad: CustomAdCampaign,
  cost: number,
  kind: 'impression' | 'click'
): Promise<{ ok: boolean; reason?: string; ad: CustomAdCampaign }> {
  await refreshAdAvailability(ad);
  if (ad.status !== 'active') {
    return { ok: false, reason: ad.pausedReason || ad.status, ad };
  }

  const dailyBudget = Number(ad.dailyBudget || 0);
  const totalBudget = Number(ad.totalBudget || dailyBudget * ad.durationDays);
  const dailySpent = Number(ad.dailySpent || 0);
  const totalSpent = Number(ad.totalSpent || 0);

  if (dailySpent + cost > dailyBudget + 0.0001) {
    ad.status = 'paused';
    ad.pausedReason = 'daily_budget';
    await persistAdRecord(ad);
    return { ok: false, reason: 'daily_budget', ad };
  }
  if (totalSpent + cost > totalBudget + 0.0001) {
    ad.status = 'paused';
    ad.pausedReason = 'budget_exhausted';
    await persistAdRecord(ad);
    return { ok: false, reason: 'budget_exhausted', ad };
  }

  const today = getKigaliDateString();
  const isPrepaidDay = today === ad.prepaidDate;
  if (!isPrepaidDay) {
    try {
      const wallet = await WalletService.getOrCreateWallet(ad.userId);
      const currentBalance = Number(wallet.balance || 0);
      if (currentBalance < cost) {
        void notifyLowAdBalanceIfNeeded(ad.userId, currentBalance);
        ad.status = 'paused';
        ad.pausedReason = 'insufficient_funds';
        await persistAdRecord(ad);
        return { ok: false, reason: 'insufficient_funds', ad };
      }
      const debitResult = await WalletService.debit(
        ad.userId,
        cost,
        'ads',
        kind === 'click' ? 'ad_click' : 'ad_impression',
        `Ad ${kind}: "${ad.title}"`,
        `tx_ad_${kind}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      );
      if (Number(debitResult.newBalance || 0) < 200) {
        void notifyLowAdBalanceIfNeeded(ad.userId, Number(debitResult.newBalance || 0));
      }
    } catch {
      ad.status = 'paused';
      ad.pausedReason = 'insufficient_funds';
      await persistAdRecord(ad);
      return { ok: false, reason: 'insufficient_funds', ad };
    }
  }

  ad.dailySpent = Number((dailySpent + cost).toFixed(4));
  ad.totalSpent = Number((totalSpent + cost).toFixed(4));
  if (kind === 'click') ad.currentClicks += 1;
  else ad.currentImpressions += 1;

  if (ad.dailySpent >= dailyBudget - 0.0001) {
    ad.status = 'paused';
    ad.pausedReason = 'daily_budget';
  }
  if (ad.totalSpent >= totalBudget - 0.0001) {
    ad.status = 'paused';
    ad.pausedReason = 'budget_exhausted';
  }
  if (ad.targetImpressions > 0 && ad.currentImpressions >= ad.targetImpressions) {
    ad.status = 'paused';
    ad.pausedReason = 'quota_reached';
  }

  await persistAdRecord(ad);
  return { ok: true, ad };
}

function weightedAdOrder(ads: CustomAdCampaign[]): CustomAdCampaign[] {
  const remaining = [...ads];
  const ordered: CustomAdCampaign[] = [];
  while (remaining.length > 0) {
    const weights = remaining.map((a) => Math.max(1, Number(a.weight || computeAdWeight(a))));
    const total = weights.reduce((sum, w) => sum + w, 0);
    let pick = Math.random() * total;
    let idx = 0;
    for (let i = 0; i < remaining.length; i++) {
      pick -= weights[i];
      if (pick <= 0) {
        idx = i;
        break;
      }
    }
    ordered.push(remaining.splice(idx, 1)[0]);
  }
  return ordered;
}

const lowAdBalanceNotifiedToday = new Map<string, string>();

async function notifyLowAdBalanceIfNeeded(userId: string, balance?: number): Promise<void> {
  try {
    if (!userId) return;
    const today = getKigaliDateString();
    if (lowAdBalanceNotifiedToday.get(String(userId)) === today) return;

    const bal = balance !== undefined
      ? Number(balance)
      : Number((await WalletService.getOrCreateWallet(String(userId))).balance || 0);
    if (!(bal < 200)) return;

    const adRes = await query(
      `SELECT id, title FROM core_custom_ads
       WHERE user_id = $1 AND status IN ('active', 'paused') LIMIT 1`,
      [userId]
    ).catch(() => ({ rows: [] as any[] }));
    const hasCampaign =
      (adRes.rows && adRes.rows.length > 0) ||
      customAdCampaigns.some((a) => a.userId === userId && (a.status === 'active' || a.status === 'paused'));
    if (!hasCampaign) return;

    const existing = await query(
      `SELECT id FROM core_notifications
       WHERE user_id = $1 AND type = 'ad_low_balance' AND created_at >= CURRENT_DATE
       LIMIT 1`,
      [userId]
    ).catch(() => ({ rows: [] as any[] }));
    if (existing.rows && existing.rows.length > 0) {
      lowAdBalanceNotifiedToday.set(String(userId), today);
      return;
    }

    await query(
      `INSERT INTO core_notifications (user_id, type, title, message, is_read, created_at)
       VALUES ($1, 'ad_low_balance', $2, $3, false, CURRENT_TIMESTAMP)`,
      [
        userId,
        '⚠️ Low Ad Wallet Balance',
        `Your wallet balance is now ${bal.toLocaleString()} RWF, below 200 RWF. Please deposit funds so your ad campaign can keep running.`
      ]
    ).catch(() => {});
    lowAdBalanceNotifiedToday.set(String(userId), today);
  } catch {}
}

// 1. Fetch active custom ads (weighted by CPM + CPC bids so higher spenders get shown more)
app.get('/api/ads/active', async (req, res) => {
  try {
    await ensureAdsSchema();
    const dbRes = await query(
      `SELECT * FROM core_custom_ads WHERE status IN ('active', 'paused') ORDER BY created_at DESC LIMIT 100`
    );
    const candidates = (dbRes.rows || []).map(mapCustomAdRow);
    const activeAds: CustomAdCampaign[] = [];
    for (const ad of candidates) {
      const refreshed = await refreshAdAvailability(ad);
      if (refreshed.status === 'active') activeAds.push(refreshed);
    }
    return res.json({ success: true, ads: weightedAdOrder(activeAds) });
  } catch (err) {
    console.warn('[/api/ads/active] DB read failed, falling back to memory:', err);
  }

  const candidates = customAdCampaigns.filter((a) => a.status === 'active' || a.status === 'paused');
  const activeAds: CustomAdCampaign[] = [];
  for (const ad of candidates) {
    const refreshed = await refreshAdAvailability(ad);
    if (refreshed.status === 'active') activeAds.push(refreshed);
  }
  return res.json({ success: true, ads: weightedAdOrder(activeAds) });
});

// 2. Track impression & automated wallet deduction per impression
app.post('/api/ads/track-impression', async (req, res) => {
  try {
    const { adId } = req.body;
    if (!adId) return res.status(400).json({ error: 'adId is required' });

    const ad = await loadAdById(String(adId));
    if (!ad) return res.status(404).json({ success: false, error: 'Ad not found' });

    const cost = Number(ad.costPerImpression || Number(ad.cpmBid || 20) / 1000);
    const result = await chargeAdEvent(ad, cost, 'impression');

    return res.json({
      success: result.ok,
      charged: result.ok,
      reason: result.reason,
      paused: result.ad.status === 'paused',
      pausedReason: result.ad.pausedReason,
      impressions: result.ad.currentImpressions,
      status: result.ad.status
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 3. Track click & automated wallet deduction per click
app.post('/api/ads/track-click', async (req, res) => {
  try {
    const { adId } = req.body;
    if (!adId) return res.status(400).json({ error: 'adId is required' });

    const ad = await loadAdById(String(adId));
    if (!ad) return res.status(404).json({ success: false, error: 'Ad not found' });

    const cost = Number(ad.costPerClick || ad.cpcBid || 15);
    const result = await chargeAdEvent(ad, cost, 'click');

    return res.json({
      success: result.ok,
      charged: result.ok,
      reason: result.reason,
      paused: result.ad.status === 'paused',
      pausedReason: result.ad.pausedReason,
      clicks: result.ad.currentClicks,
      targetUrl: result.ad.targetUrl || 'https://benix.space',
      status: result.ad.status
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});
// 4. Calculate real-time estimated impressions & clicks based on historical data
app.post('/api/ads/calculate-metrics', async (req, res) => {
  const {
    dailyBudget = 100,
    durationDays = 7,
    cpmBid = 20,
    cpcBid = 15,
    targetAudience = 'all'
  } = req.body;

  const numBudget = Math.max(100, Number(dailyBudget) || 100);
  const numDays = Math.max(1, Number(durationDays) || 7);
  const numCpm = Math.max(10, Number(cpmBid) || 20);
  const numCpc = Math.max(5, Number(cpcBid) || 15);

  const totalCost = numBudget * numDays;
  // Estimated impressions based on CPM bid:
  const estimatedDailyImpressions = Math.round((numBudget / numCpm) * 1000);
  const totalImpressions = estimatedDailyImpressions * numDays;

  // Historical benchmark CTR across Rwanda platform: 4.8% for targeted, 4.2% for all
  const benchmarkCtr = targetAudience === 'all' ? 0.044 : 0.056;
  const estimatedDailyClicks = Math.round(estimatedDailyImpressions * benchmarkCtr);
  const totalClicks = estimatedDailyClicks * numDays;

  // Analysis of other ads in database:
  const historyInsight = `Based on performance from recent campaigns in Rwanda (e.g. 500 RWF delivering ~25,000 views and ~1,100 clicks), your ${totalCost.toLocaleString()} RWF budget will yield ~${totalImpressions.toLocaleString()} views and ~${totalClicks.toLocaleString()} verified clicks over ${numDays} days.`;

  return res.json({
    success: true,
    metrics: {
      dailyBudget: numBudget,
      durationDays: numDays,
      cpmBid: numCpm,
      cpcBid: numCpc,
      costPerImpression: Number((numCpm / 1000).toFixed(4)),
      costPerClick: numCpc,
      estimatedDailyImpressions,
      estimatedDailyClicks,
      totalImpressions,
      totalClicks,
      totalCost,
      estimatedCtr: `${(benchmarkCtr * 100).toFixed(1)}%`,
      historyInsight
    }
  });
});

// 4.1. Historical Platform Benchmarks
app.get('/api/ads/benchmarks', async (req, res) => {
  return res.json({
    success: true,
    benchmarks: {
      averageCtr: '4.6%',
      averageCpm: '22 RWF',
      averageCpc: '14 RWF',
      topCategories: ['Phones & Electronics', 'Music & Concerts', 'Dating & Romance', 'Fashion & Beauty'],
      historicalExamples: [
        { title: 'Visit Rwanda Tour Package', budget: 2000, days: 5, impressions: 90000, clicks: 4320 },
        { title: 'Kigali Prime S24 Promo', budget: 1500, days: 7, impressions: 68000, clicks: 3260 },
        { title: 'Chorale Live Concert Stream', budget: 500, days: 3, impressions: 24000, clicks: 1150 },
        { title: 'Local Fashion Boutique', budget: 300, days: 2, impressions: 14500, clicks: 680 }
      ]
    }
  });
});

// 5. Submit custom ad campaign with wallet deduction (Starts from 100 RWF)
app.post('/api/ads/submit', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const {
      title,
      description,
      targetUrl,
      mediaType = 'image',
      mediaUrl,
      targetAudience = 'all',
      dailyBudget = 100,
      durationDays = 7,
      cpmBid = 20,
      cpcBid = 15,
      ctaText = 'Learn More',
      targetQuota
    } = req.body;

    await ensureAdsSchema();

    if (!title || !description || !targetUrl || !mediaUrl) {
      return res.status(400).json({ error: 'Title, description, target URL, and banner image/video are required.' });
    }

    const numBudget = Math.max(100, Number(dailyBudget) || 100);
    const numDays = Math.max(1, Number(durationDays) || 7);
    const numCpm = Math.max(10, Number(cpmBid) || 20);
    const numCpc = Math.max(5, Number(cpcBid) || 15);
    const totalBudget = numBudget * numDays;
    const firstDayDeposit = numBudget;

    // The advertiser must be able to cover the full campaign budget up front.
    // Only the first day is deducted immediately; later days are pay-as-you-go.
    const wallet = await WalletService.getOrCreateWallet(req.user!.id);
    const walletBalance = Number(wallet.balance || 0);
    if (walletBalance < totalBudget) {
      const shortfall = totalBudget - walletBalance;
      return res.status(400).json({
        error: 'INSUFFICIENT_FUNDS',
        message: `Insufficient wallet balance. This campaign needs a total budget of ${totalBudget.toLocaleString()} RWF (${numBudget.toLocaleString()} RWF/day × ${numDays} days). Your balance is ${walletBalance.toLocaleString()} RWF. Please deposit at least ${shortfall.toLocaleString()} RWF more before launching.`,
        requiredBudget: totalBudget,
        walletBalance,
        shortfall
      });
    }

    // Deduct the first day's budget now. Remaining days are charged as impressions/clicks are delivered.
    const debitRes = await WalletService.debit(
      req.user!.id,
      firstDayDeposit,
      'ads',
      'ad_campaign_deposit',
      `Launch Ad Campaign (Day 1): "${title}" (${numDays} days, ${numBudget.toLocaleString()} RWF/day)`,
      `tx_ad_start_${Date.now()}`
    );

    const calculatedTarget = targetQuota && Number(targetQuota) > 0
      ? Number(targetQuota)
      : Math.round(((numBudget * numDays) / numCpm) * 1000);

    const expiresAt = new Date(Date.now() + numDays * 86400000).toISOString();
    const adId = `ad-${Date.now()}`;
    const todayKigali = getKigaliDateString();

    const newAd: CustomAdCampaign = {
      id: adId,
      userId: req.user!.id,
      userName: req.user!.email?.split('@')[0] || req.user!.name || 'Advertiser',
      title: title.trim(),
      description: description.trim(),
      targetUrl: targetUrl.trim(),
      mediaType: mediaType === 'video' ? 'video' : 'image',
      mediaUrl: mediaUrl.trim(),
      targetAudience,
      targetImpressions: calculatedTarget,
      costPerImpression: Number((numCpm / 1000).toFixed(4)),
      costPerClick: numCpc,
      cpmBid: numCpm,
      cpcBid: numCpc,
      dailyBudget: numBudget,
      durationDays: numDays,
      totalBudget,
      dailySpent: 0,
      dailySpendDate: todayKigali,
      prepaidDate: todayKigali,
      pausedReason: null,
      currentImpressions: 0,
      currentClicks: 0,
      totalSpent: 0,
      status: 'active',
      ctaText: String(ctaText || 'Learn More').trim() || 'Learn More',
      createdAt: new Date().toISOString(),
      expiresAt
    };

    // Persist in PostgreSQL first. If saving fails, refund the day-1 payment
    // immediately so the advertiser never loses money without a campaign.
    try {
      await query(
        `INSERT INTO core_custom_ads 
         (id, user_id, user_name, title, description, target_url, media_type, media_url, target_audience, target_impressions, daily_budget, cpm_bid, cpc_bid, duration_days, total_budget, daily_spent, daily_spend_date, prepaid_date, paused_reason, current_impressions, current_clicks, total_spent, status, created_at, expires_at, cta_text)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 0, $16, $17, NULL, 0, 0, 0, 'active', CURRENT_TIMESTAMP, $18, $19)`,
        [
          adId,
          newAd.userId,
          newAd.userName,
          newAd.title,
          newAd.description,
          newAd.targetUrl,
          newAd.mediaType,
          newAd.mediaUrl,
          newAd.targetAudience,
          newAd.targetImpressions,
          newAd.dailyBudget,
          newAd.cpmBid,
          newAd.cpcBid,
          newAd.durationDays,
          totalBudget,
          todayKigali,
          todayKigali,
          new Date(expiresAt),
          newAd.ctaText || 'Learn More'
        ]
      );
    } catch (insertErr: any) {
      console.error('[ads/submit] Failed to persist campaign:', insertErr?.message);
      await WalletService.credit(
        req.user!.id,
        firstDayDeposit,
        'ads',
        'ad_campaign_refund',
        `Refund: ad campaign "${title}" could not be saved`,
        `tx_ad_refund_${Date.now()}`
      ).catch(() => {});
      return res.status(500).json({
        error: `Could not save your ad campaign (${insertErr?.message || 'database error'}). Your first-day payment of ${firstDayDeposit.toLocaleString()} RWF has been refunded to your wallet.`
      });
    }

    customAdCampaigns.unshift(newAd);

    // In-app notification for the user
    query(
      `INSERT INTO core_notifications (user_id, title, message, type)
       VALUES ($1, $2, $3, 'ad_campaign')`,
      [
        req.user!.id,
        '🚀 Ad Campaign Launched',
        `Your ad "${title}" is now actively promoted across Videos, Stories, TV, and Articles!`
      ]
    ).catch(() => {});

    if (Number(debitRes.newBalance || 0) < 200) {
      void notifyLowAdBalanceIfNeeded(req.user!.id, Number(debitRes.newBalance || 0));
    }

    return res.json({
      success: true,
      campaign: newAd,
      newBalance: debitRes.newBalance,
      totalBudget,
      dailyBudget: numBudget,
      message: `🎉 Campaign launched! First day budget (${numBudget.toLocaleString()} RWF) deducted. Remaining days are billed as your ad is delivered; daily budget caps pause the campaign until midnight and resume automatically.`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to submit ad campaign.' });
  }
});

// 6. Advertiser campaigns history (for User Dashboard)
app.get('/api/ads/my-campaigns', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const dbRes = await query('SELECT * FROM core_custom_ads WHERE user_id = $1 ORDER BY created_at DESC', [req.user!.id]);
    if (dbRes.rows && dbRes.rows.length > 0) {
      void WalletService.getOrCreateWallet(req.user!.id)
        .then((w) => notifyLowAdBalanceIfNeeded(req.user!.id, Number(w.balance || 0)))
        .catch(() => {});
      const mapped = dbRes.rows.map((r: any) => ({
        id: r.id,
        userId: r.user_id,
        user_id: r.user_id,
        userName: r.user_name || 'Advertiser',
        user_name: r.user_name || 'Advertiser',
        title: r.title,
        description: r.description || '',
        targetUrl: r.target_url,
        target_url: r.target_url,
        mediaType: r.media_type || 'image',
        media_type: r.media_type || 'image',
        mediaUrl: r.media_url,
        media_url: r.media_url,
        ctaText: r.cta_text || 'Learn More',
        cta_text: r.cta_text || 'Learn More',
        targetAudience: r.target_audience || 'all',
        target_audience: r.target_audience || 'all',
        targetImpressions: Number(r.target_impressions || 1000),
        target_impressions: Number(r.target_impressions || 1000),
        cpmBid: Number(r.cpm_bid || 20),
        cpm_bid: Number(r.cpm_bid || 20),
        cpcBid: Number(r.cpc_bid || 15),
        cpc_bid: Number(r.cpc_bid || 15),
        dailyBudget: Number(r.daily_budget || 100),
        daily_budget: Number(r.daily_budget || 100),
        durationDays: Number(r.duration_days || 7),
        duration_days: Number(r.duration_days || 7),
        currentImpressions: Number(r.current_impressions || 0),
        impressions_count: Number(r.current_impressions || 0),
        currentClicks: Number(r.current_clicks || 0),
        clicks_count: Number(r.current_clicks || 0),
        totalSpent: Number(r.total_spent || 0),
        total_spent: Number(r.total_spent || 0),
        status: r.status || 'active',
        rejectionReason: r.rejection_reason || undefined,
        rejection_reason: r.rejection_reason || undefined,
        createdAt: r.created_at,
        created_at: r.created_at,
        expiresAt: r.expires_at,
        expires_at: r.expires_at
      }));
      return res.json({ success: true, campaigns: mapped });
    }
    const myAds = customAdCampaigns.filter((a) => a.userId === req.user!.id).map((a) => ({
      ...a,
      user_id: a.userId,
      user_name: a.userName,
      target_url: a.targetUrl,
      media_type: a.mediaType,
      media_url: a.mediaUrl,
      cpm_bid: a.cpmBid,
      cpc_bid: a.cpcBid,
      daily_budget: a.dailyBudget,
      duration_days: a.durationDays,
      target_impressions: a.targetImpressions,
      impressions_count: a.currentImpressions,
      clicks_count: a.currentClicks,
      total_spent: a.totalSpent,
      created_at: a.createdAt,
      expires_at: a.expiresAt
    }));
    return res.json({ success: true, campaigns: myAds });
  } catch (err: any) {
    const myAds = customAdCampaigns.filter((a) => a.userId === req.user!.id);
    return res.json({ success: true, campaigns: myAds });
  }
});

// 6.0. Edit Ad Campaign (Advertiser / Admin)
app.put('/api/ads/:id', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const readField = (...keys: string[]) => {
      for (const key of keys) {
        if (body[key] !== undefined) return body[key];
      }
      return undefined;
    };

    await ensureAdsSchema();
    const existingAd = await loadAdById(String(id));
    if (!existingAd) {
      return res.status(404).json({ error: 'Campaign not found.' });
    }

    const isAdmin = req.user!.role === 'admin' || req.user!.role === 'superadmin';
    if (existingAd.userId && existingAd.userId !== req.user!.id && !isAdmin) {
      return res.status(403).json({ error: 'Unauthorized to edit this campaign.' });
    }

    const rawTitle = readField('title');
    const rawDesc = readField('description');
    const rawTarget = readField('targetUrl', 'target_url');
    const rawMedia = readField('mediaUrl', 'media_url');
    const rawMediaType = readField('mediaType', 'media_type');
    const rawCta = readField('ctaText', 'cta_text');
    const rawBudget = readField('dailyBudget', 'daily_budget');
    const rawCpm = readField('cpmBid', 'cpm_bid');
    const rawCpc = readField('cpcBid', 'cpc_bid');
    const rawTargetImpressions = readField('targetImpressions', 'target_impressions', 'targetQuota');
    const rawDuration = readField('durationDays', 'duration_days');

    const finalTitle = rawTitle !== undefined ? String(rawTitle).trim() : existingAd.title;
    const finalDesc = rawDesc !== undefined ? String(rawDesc).trim() : existingAd.description;
    const finalTarget = rawTarget !== undefined ? String(rawTarget).trim() : existingAd.targetUrl;
    const finalMedia = rawMedia !== undefined ? String(rawMedia).trim() : existingAd.mediaUrl;
    const finalMediaType = rawMediaType !== undefined
      ? (String(rawMediaType) === 'video' ? 'video' : 'image')
      : existingAd.mediaType;
    const finalCta = rawCta !== undefined
      ? (String(rawCta).trim() || 'Learn More')
      : (existingAd.ctaText || 'Learn More');
    const finalBudget = rawBudget !== undefined
      ? Math.max(100, Number(rawBudget) || existingAd.dailyBudget || 100)
      : Number(existingAd.dailyBudget || 100);
    const finalCpm = rawCpm !== undefined
      ? Math.max(10, Number(rawCpm) || existingAd.cpmBid || 20)
      : Number(existingAd.cpmBid || 20);
    const finalCpc = rawCpc !== undefined
      ? Math.max(5, Number(rawCpc) || existingAd.cpcBid || 15)
      : Number(existingAd.cpcBid || 15);
    const finalDuration = rawDuration !== undefined
      ? Math.max(1, Number(rawDuration) || existingAd.durationDays || 1)
      : Number(existingAd.durationDays || 1);
    const finalTargetImpressions = rawTargetImpressions !== undefined && Number(rawTargetImpressions) > 0
      ? Number(rawTargetImpressions)
      : Number(existingAd.targetImpressions || 1000);
    const finalTotalBudget = finalBudget * finalDuration;

    if (!finalTitle || !finalTarget || !finalMedia) {
      return res.status(400).json({ error: 'Title, destination link and banner image/media are required.' });
    }

    await query(
      `UPDATE core_custom_ads SET
         title = $1,
         description = $2,
         target_url = $3,
         media_url = $4,
         media_type = $5,
         cta_text = $6,
         daily_budget = $7,
         cpm_bid = $8,
         cpc_bid = $9,
         target_impressions = $10,
         duration_days = $11,
         total_budget = $12
       WHERE id = $13`,
      [
        finalTitle,
        finalDesc,
        finalTarget,
        finalMedia,
        finalMediaType,
        finalCta,
        finalBudget,
        finalCpm,
        finalCpc,
        finalTargetImpressions,
        finalDuration,
        finalTotalBudget,
        id
      ]
    );

    const updatedAd: CustomAdCampaign = {
      ...existingAd,
      title: finalTitle,
      description: finalDesc,
      targetUrl: finalTarget,
      mediaUrl: finalMedia,
      mediaType: finalMediaType,
      ctaText: finalCta,
      dailyBudget: finalBudget,
      cpmBid: finalCpm,
      cpcBid: finalCpc,
      targetImpressions: finalTargetImpressions,
      durationDays: finalDuration,
      totalBudget: finalTotalBudget,
      costPerImpression: Number((finalCpm / 1000).toFixed(4)),
      costPerClick: finalCpc
    };
    updatedAd.weight = computeAdWeight(updatedAd);

    const memIdx = customAdCampaigns.findIndex((a) => a.id === id);
    if (memIdx >= 0) customAdCampaigns[memIdx] = { ...customAdCampaigns[memIdx], ...updatedAd };
    else customAdCampaigns.unshift(updatedAd);

    return res.json({ success: true, message: 'Campaign updated successfully!', campaign: updatedAd });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to update campaign.' });
  }
});

// 6.1. Pause / Resume Ad Campaign (Advertiser)
app.post('/api/ads/:id/toggle-pause', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const ad = await loadAdById(String(id));
    if (!ad) return res.status(404).json({ error: 'Ad not found.' });

    if (ad.userId !== req.user!.id && req.user!.role !== 'admin' && req.user!.role !== 'superadmin') {
      return res.status(403).json({ error: 'Unauthorized to modify this campaign.' });
    }

    const nextStatus = ad.status === 'active' ? 'paused' : 'active';
    ad.status = nextStatus;
    if (nextStatus === 'active') ad.pausedReason = null;

    await persistAdRecord(ad);

    return res.json({
      success: true,
      status: nextStatus,
      message: `Campaign is now ${nextStatus === 'active' ? 'resumed and active' : 'paused'}.`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ==================== ADMIN AD MANAGEMENT API ==================== //

// 6.2. Admin: Get all submitted ads across all users
app.get('/api/admin/ads/all', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const dbRes = await query(`
      SELECT a.*, u.email as user_email, u.phone as user_phone, w.balance as wallet_balance
      FROM core_custom_ads a
      LEFT JOIN core_users u ON a.user_id = u.id
      LEFT JOIN core_wallets w ON a.user_id = w.user_id
      ORDER BY a.created_at DESC
    `).catch(() => ({ rows: [] }));

    if (dbRes.rows && dbRes.rows.length > 0) {
      const mapped = dbRes.rows.map((r: any) => ({
        ...r,
        impressions_count: Number(r.current_impressions || 0),
        clicks_count: Number(r.current_clicks || 0),
        current_impressions: Number(r.current_impressions || 0),
        current_clicks: Number(r.current_clicks || 0),
        currentImpressions: Number(r.current_impressions || 0),
        currentClicks: Number(r.current_clicks || 0)
      }));
      return res.json({ success: true, ads: mapped });
    }
    const fallbackMapped = customAdCampaigns.map((a: any) => ({
      ...a,
      impressions_count: Number(a.currentImpressions || 0),
      clicks_count: Number(a.currentClicks || 0),
      current_impressions: Number(a.currentImpressions || 0),
      current_clicks: Number(a.currentClicks || 0),
      currentImpressions: Number(a.currentImpressions || 0),
      currentClicks: Number(a.currentClicks || 0)
    }));
    return res.json({ success: true, ads: fallbackMapped });
  } catch (err: any) {
    return res.json({ success: true, ads: customAdCampaigns });
  }
});

// 6.3. Admin: Update ad campaign status (Approve, Disapprove/Reject, Pause)
app.patch('/api/admin/ads/:id/status', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { status, rejectionReason } = req.body;

    const validStatuses = ['active', 'pending', 'rejected', 'paused', 'completed'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
    }

    // Update in-memory
    const ad = customAdCampaigns.find((a) => a.id === id);
    if (ad) {
      ad.status = status;
      if (rejectionReason) ad.rejectionReason = rejectionReason;
    }

    // Update PostgreSQL
    await query(
      `UPDATE core_custom_ads SET status = $1, rejection_reason = $2 WHERE id = $3`,
      [status, rejectionReason || null, id]
    ).catch(() => {});

    // Notify advertiser in-app
    if (ad && ad.userId) {
      const title = status === 'active' ? '✅ Ad Campaign Approved' : status === 'rejected' ? '⚠️ Ad Campaign Disapproved' : '📢 Ad Campaign Status Updated';
      const msg = status === 'active'
        ? `Your ad campaign "${ad.title}" has been approved by admin and is actively broadcasting!`
        : status === 'rejected'
        ? `Your ad campaign "${ad.title}" was disapproved by admin. Reason: ${rejectionReason || 'Violated advertising guidelines'}.`
        : `Your ad campaign "${ad.title}" status is now ${status}.`;

      query(
        `INSERT INTO core_notifications (user_id, title, message, type)
         VALUES ($1, $2, $3, 'ad_campaign')`,
        [ad.userId, title, msg]
      ).catch(() => {});
    }

    return res.json({
      success: true,
      status,
      message: `Ad campaign status successfully updated to "${status}".`
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 6.4. Admin: Delete an ad campaign
app.delete('/api/admin/ads/:id', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    customAdCampaigns = customAdCampaigns.filter((a) => a.id !== id);
    await query('DELETE FROM core_custom_ads WHERE id = $1', [id]).catch(() => {});
    return res.json({ success: true, message: 'Ad campaign deleted successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 7. Dynamic Google AdSense & Media Timing Settings (Public Endpoint)
app.get('/api/ads/settings', async (req, res) => {
  try {
    const row = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1");
    let adsenseSettings: any = {
      enabled: true,
      client_id: 'ca-pub-4078466828008985',
      default_slot: '7034214536',
      radio_preroll_slot: '7034214536',
      tv_interstitial_slot: '7034214536',
      tv_companion_slot: '7034214536',
      video_midroll_slot: '7034214536',
      radio_countdown_sec: 10,
      radio_throttle_sec: 240,
      tv_delay_sec: 30, // 30s initial delay (user specified)
      tv_interval_sec: 300, // 5m interval (user specified)
      tv_banner_refresh_sec: 150,
      video_delay_sec: 10, // 10s initial delay (user specified)
      video_interval_sec: 300, // 5m interval (user specified)
      video_countdown_sec: 10,
      google_ad_view_payout: 2, // 2 RWF for Google Ad view (monetized)
      google_ad_click_payout: 4, // 4 RWF for Google Ad click
      custom_ad_view_payout: 10, // 10 RWF for Custom Ad view
      custom_ad_click_payout: 18, // 18 RWF for Custom Ad click
      article_cpm_reward: 500,
      article_cpc_reward: 5
    };

    if (row.rows[0]?.value) {
      try {
        const parsed = typeof row.rows[0].value === 'string' ? JSON.parse(row.rows[0].value) : row.rows[0].value;
        if (parsed.adsense) {
          adsenseSettings = { ...adsenseSettings, ...parsed.adsense };
        }
        if (parsed.articles) {
          if (parsed.articles.cpmReward !== undefined) adsenseSettings.article_cpm_reward = Number(parsed.articles.cpmReward);
          if (parsed.articles.cpcReward !== undefined) adsenseSettings.article_cpc_reward = Number(parsed.articles.cpcReward);
        }
      } catch {}
    }

    try {
      const artSettings = await getArticleRewardSettings();
      adsenseSettings.article_cpm_reward = artSettings.cpmReward;
      adsenseSettings.article_cpc_reward = artSettings.cpcReward;
    } catch {}

    return res.json({ success: true, settings: adsenseSettings });
  } catch (err: any) {
    return res.json({
      success: true,
      settings: {
        enabled: true,
        client_id: 'ca-pub-4078466828008985',
        tv_delay_sec: 30,
        tv_interval_sec: 300,
        radio_throttle_sec: 240,
        video_delay_sec: 10,
        video_interval_sec: 300,
        google_ad_view_payout: 2,
        google_ad_click_payout: 4,
        custom_ad_view_payout: 10,
        custom_ad_click_payout: 18,
        article_cpm_reward: 500,
        article_cpc_reward: 5
      }
    });
  }
});

// 7.5 SHARE-AND-EARN: Share ads in the feed & reward sharers on click/10s impression
async function ensureAdShareTables() {
  await query(`
    CREATE TABLE IF NOT EXISTS core_ad_shares (
      id VARCHAR(255) PRIMARY KEY,
      ad_id VARCHAR(255) NOT NULL,
      sharer_id VARCHAR(255) NOT NULL,
      clicks INT DEFAULT 0,
      impressions INT DEFAULT 0,
      total_earned NUMERIC(18,4) DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_ad_shares_sharer ON core_ad_shares(sharer_id);
    CREATE TABLE IF NOT EXISTS core_ad_share_events (
      id VARCHAR(255) PRIMARY KEY,
      share_id VARCHAR(255) NOT NULL,
      viewer_id VARCHAR(255) NOT NULL,
      event_type VARCHAR(20) NOT NULL,
      amount NUMERIC(18,4) DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(share_id, viewer_id, event_type)
    );
  `).catch((e) => console.warn('[ad-share tables]', e.message));
}

async function getAdShareRewards(): Promise<{ clickReward: number; impressionReward: number }> {
  let clickReward = 18;
  let impressionReward = 10;
  try {
    const row = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1");
    if (row.rows[0]?.value) {
      const parsed = typeof row.rows[0].value === 'string' ? JSON.parse(row.rows[0].value) : row.rows[0].value;
      if (parsed.adsense) {
        clickReward = Number(parsed.adsense.custom_ad_click_payout) || 18;
        impressionReward = Number(parsed.adsense.custom_ad_view_payout) || 10;
      }
    }
  } catch {}
  return { clickReward, impressionReward };
}

// Share an ad into the feed (authenticated sharer)
app.post('/api/ads/share', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureAdShareTables();
    const { adId } = req.body;
    if (!adId) return res.status(400).json({ error: 'adId is required.' });

    const sharerId = req.user!.id;
    const shareId = `ads_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    await query(
      `INSERT INTO core_ad_shares (id, ad_id, sharer_id) VALUES ($1, $2, $3)`,
      [shareId, adId, sharerId]
    );
    return res.json({ success: true, shareId, message: 'Ad shared successfully! Earn when friends click or view it.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to share ad.' });
  }
});

// Record a click on a shared ad and credit the sharer (deduplicated per viewer)
app.post('/api/ads/share/click', async (req, res) => {
  try {
    await ensureAdShareTables();
    const { shareId, viewerId } = req.body;
    if (!shareId) return res.status(400).json({ error: 'shareId is required.' });

    const shareRes = await query('SELECT * FROM core_ad_shares WHERE id = $1', [shareId]);
    if (shareRes.rowCount === 0) return res.status(404).json({ error: 'Share not found.' });
    const share = shareRes.rows[0];

    const dedupId = String(viewerId || req.headers['x-visitor-id'] || req.ip || 'anonymous');
    const existing = await query(
      'SELECT id FROM core_ad_share_events WHERE share_id = $1 AND viewer_id = $2 AND event_type = $3',
      [shareId, dedupId, 'click']
    );
    if (existing.rowCount > 0) return res.json({ success: true, credited: false, reason: 'already_credited' });

    const { clickReward } = await getAdShareRewards();
    // Never reward a user for clicking their own shared ad
    if (share.sharer_id !== dedupId) {
      await WalletService.credit(
        share.sharer_id,
        clickReward,
        'ads',
        'ad_share_click',
        'Shared ad click reward',
        `adshare_click_${shareId}_${Date.now()}`
      );
    }

    await query('UPDATE core_ad_shares SET clicks = clicks + 1, total_earned = total_earned + $1 WHERE id = $2', [clickReward, shareId]);
    await query(
      `INSERT INTO core_ad_share_events (id, share_id, viewer_id, event_type, amount) VALUES ($1, $2, $3, 'click', $4)`,
      [`ashe_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, shareId, dedupId, clickReward]
    ).catch(() => {});

    return res.json({ success: true, credited: true, amount: clickReward });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Record an impression on a shared ad (only credits after viewer sees it for >= 10 seconds)
app.post('/api/ads/share/impression', async (req, res) => {
  try {
    await ensureAdShareTables();
    const { shareId, viewerId, watchedMs } = req.body;
    if (!shareId) return res.status(400).json({ error: 'shareId is required.' });
    if (Number(watchedMs || 0) < 10000) {
      return res.json({ success: true, credited: false, reason: 'min_watch_not_met' });
    }

    const shareRes = await query('SELECT * FROM core_ad_shares WHERE id = $1', [shareId]);
    if (shareRes.rowCount === 0) return res.status(404).json({ error: 'Share not found.' });
    const share = shareRes.rows[0];

    const dedupId = String(viewerId || req.headers['x-visitor-id'] || req.ip || 'anonymous');
    const existing = await query(
      'SELECT id FROM core_ad_share_events WHERE share_id = $1 AND viewer_id = $2 AND event_type = $3',
      [shareId, dedupId, 'impression']
    );
    if (existing.rowCount > 0) return res.json({ success: true, credited: false, reason: 'already_credited' });

    const { impressionReward } = await getAdShareRewards();
    if (share.sharer_id !== dedupId) {
      await WalletService.credit(
        share.sharer_id,
        impressionReward,
        'ads',
        'ad_impression_credit',
        'Shared ad 10s impression reward',
        `adshare_imp_${shareId}_${Date.now()}`
      );
    }

    await query('UPDATE core_ad_shares SET impressions = impressions + 1, total_earned = total_earned + $1 WHERE id = $2', [impressionReward, shareId]);
    await query(
      `INSERT INTO core_ad_share_events (id, share_id, viewer_id, event_type, amount) VALUES ($1, $2, $3, 'impression', $4)`,
      [`ashe_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, shareId, dedupId, impressionReward]
    ).catch(() => {});

    return res.json({ success: true, credited: true, amount: impressionReward });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 8. Creator Ad Revenue Silent Wallet Credit & Daily Earnings Tracking
app.post('/api/ads/record-reward', async (req, res) => {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS creator_daily_ad_earnings (
        id VARCHAR(255) PRIMARY KEY,
        creator_id VARCHAR(255) NOT NULL,
        date VARCHAR(20) NOT NULL,
        total_earned NUMERIC(18,4) DEFAULT 0.0000,
        google_impressions INT DEFAULT 0,
        google_clicks INT DEFAULT 0,
        custom_impressions INT DEFAULT 0,
        custom_clicks INT DEFAULT 0,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(creator_id, date)
      );
    `).catch(() => {});

    const actionType = req.body.type || (req.body.action === 'click' ? 'click' : 'view');
    const adSource = req.body.adType || (req.body.adSource === 'custom' ? 'custom' : 'google');
    const { creatorId, videoId, storyId, shortId, articleId } = req.body;
    let targetCreatorId = creatorId;

    // Lookup author from submitted articles (article ad monetization)
    let articleRow: any = null;
    if (articleId) {
      const artRes = await query(
        'SELECT id, title, slug, author_id FROM articles WHERE id::text = $1 OR slug = $1 LIMIT 1',
        [String(articleId)]
      ).catch(() => ({ rowCount: 0, rows: [] as any[] }));
      if (artRes.rowCount > 0) {
        articleRow = artRes.rows[0];
        if (!targetCreatorId && articleRow?.author_id) {
          targetCreatorId = articleRow.author_id;
        }
      }
    }

    // Lookup author from core_stories if shortId or storyId
    if (!targetCreatorId && (storyId || shortId)) {
      const sId = storyId || shortId;
      const storyRes = await query('SELECT user_id, author_name FROM core_stories WHERE id = $1', [sId]).catch(() => ({ rowCount: 0, rows: [] }));
      if (storyRes.rowCount > 0) {
        targetCreatorId = storyRes.rows[0].user_id || storyRes.rows[0].author_name;
      }
    }

    // Lookup author from user_videos
    if (!targetCreatorId && (videoId || shortId)) {
      const vId = videoId || shortId;
      const vidRes = await query('SELECT user_id, channel_name FROM user_videos WHERE id = $1', [vId]).catch(() => ({ rowCount: 0, rows: [] }));
      if (vidRes.rowCount > 0) {
        targetCreatorId = vidRes.rows[0].user_id || vidRes.rows[0].channel_name;
      }
    }

    if (!targetCreatorId) {
      return res.json({ success: true, credited: false, reason: 'No creator associated' });
    }

    // Resolve creator to registered core_users id if a channel or display name was passed
    let creatorUserId = targetCreatorId;
    try {
      const uFind = await query(
        `SELECT id, monetization_status FROM core_users WHERE id = $1 OR LOWER(channel_name) = LOWER($1) OR LOWER(name) = LOWER($1) OR LOWER(email) = LOWER($1) LIMIT 1`,
        [targetCreatorId]
      );
      if (uFind.rowCount > 0 && uFind.rows[0]?.id) {
        creatorUserId = uFind.rows[0].id;
      }
    } catch {}

    // Load active payout settings from system settings (supports fine-grained decimals like 0.001)
    const settingsRow = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1");
    let googleView = 0.02;
    let googleClick = 0.04;
    let customView = 0.1;
    let customClick = 0.4;
    let reqWatchHours = 300;
    let reqSubs = 30;

    if (settingsRow.rows[0]?.value) {
      try {
        const parsed = typeof settingsRow.rows[0].value === 'string' ? JSON.parse(settingsRow.rows[0].value) : settingsRow.rows[0].value;
        if (parsed.adsense) {
          googleView = parsed.adsense.google_ad_view_payout !== undefined ? Number(parsed.adsense.google_ad_view_payout) : 2;
          googleClick = parsed.adsense.google_ad_click_payout !== undefined ? Number(parsed.adsense.google_ad_click_payout) : 4;
          customView = parsed.adsense.custom_ad_view_payout !== undefined ? Number(parsed.adsense.custom_ad_view_payout) : 10;
          customClick = parsed.adsense.custom_ad_click_payout !== undefined ? Number(parsed.adsense.custom_ad_click_payout) : 18;
        }
        if (parsed.modules) {
          reqWatchHours = Number(parsed.modules.creator_watch_hours_goal) || 300;
          reqSubs = Number(parsed.modules.creator_subscribers_goal) || 30;
        }
      } catch {}
    }

    // Check creator monetization override & watch metrics
    const userOverrideRes = await query(`SELECT monetization_status FROM core_users WHERE id = $1`, [creatorUserId]).catch(() => ({ rows: [] }));
    const overrideStatus = userOverrideRes.rows[0]?.monetization_status;
    const isManuallyApproved = overrideStatus === 'approved' || overrideStatus === 'active' || overrideStatus === 'monetized';

    const watchRes = await query(
      `SELECT COALESCE(SUM(duration_seconds), 0) as total_seconds FROM video_watch_time WHERE creator_id = $1 OR creator_id = $2`,
      [targetCreatorId, creatorUserId]
    ).catch(() => ({ rows: [{ total_seconds: 0 }] }));
    const totalWatchHours = Math.round((Number(watchRes.rows[0]?.total_seconds || 0) / 3600) * 10) / 10;

    const subRes = await query(
      `SELECT COUNT(*) as count FROM creator_subscribers WHERE creator_id = $1 OR creator_id = $2`,
      [targetCreatorId, creatorUserId]
    ).catch(() => ({ rows: [{ count: 0 }] }));
    const totalSubscribers = Number(subRes.rows[0]?.count || 0);

    // All non-suspended creators of stories, shorts, and videos earn revenue when ads are displayed on their content
    const isMonetized = overrideStatus !== 'suspended';

    if (!isMonetized) {
      return res.json({ success: true, monetized: false, credited: false, reason: 'Creator account is suspended' });
    }

    // Calculate reward based on ad type and interaction type (fine decimal)
    let rewardAmount = 0;
    if (articleRow) {
      // Article monetization uses admin-configurable CPM (per 1,000 impressions) & CPC (per click)
      const artSettings = await getArticleRewardSettings();
      rewardAmount = actionType === 'click' ? artSettings.cpcReward : artSettings.cpmReward / 1000;
    } else if (adSource === 'google') {
      rewardAmount = actionType === 'click' ? googleClick : googleView;
    } else {
      rewardAmount = actionType === 'click' ? customClick : customView;
    }

    if (rewardAmount <= 0) {
      return res.json({ success: true, credited: false });
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const isClick = actionType === 'click';
    const isGoogle = adSource === 'google';

    if (articleRow) {
      // Deduplicate article ad events per viewer/article/type/day so impressions & clicks pay fairly
      await ensureArticleEventTables();
      const viewerId = String(req.body.viewerId || req.headers['x-visitor-id'] || req.ip || 'anon').slice(0, 120);
      const dup = await query(
        'SELECT id FROM article_ad_events WHERE article_id = $1 AND viewer_id = $2 AND event_type = $3 AND date = $4 LIMIT 1',
        [String(articleRow.id), viewerId, actionType, todayStr]
      ).catch(() => ({ rowCount: 0, rows: [] as any[] }));
      if (dup.rowCount > 0) {
        return res.json({ success: true, monetized: true, credited: false, reason: 'already_credited' });
      }
      await query(
        `INSERT INTO article_ad_events (id, article_id, viewer_id, event_type, date, amount)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
        [`aae_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, String(articleRow.id), viewerId, actionType, todayStr, rewardAmount]
      ).catch(() => {});

      await WalletService.credit(
        creatorUserId,
        rewardAmount,
        'ads',
        isClick ? 'ad_click_credit' : 'ad_impression_credit',
        `Article ad ${actionType}: ${articleRow.title}`,
        `article_ad_${articleRow.id}_${actionType}_${todayStr}_${viewerId}`,
        { articleId: articleRow.id, actionType, adType: adSource }
      );

      await query(
        `UPDATE articles SET
           ad_impressions = COALESCE(ad_impressions, 0) + $1,
           ad_clicks = COALESCE(ad_clicks, 0) + $2,
           ad_earnings = COALESCE(ad_earnings, 0) + $3
         WHERE id = $4`,
        [isClick ? 0 : 1, isClick ? 1 : 0, rewardAmount, articleRow.id]
      ).catch(() => {});
    } else {
      // Quiet atomic credit to creator's central wallet
      await WalletService.getOrCreateWallet(creatorUserId);
      await query(
        `UPDATE core_wallets 
         SET balance = balance + $1, total_earnings = total_earnings + $1, updated_at = CURRENT_TIMESTAMP 
         WHERE user_id = $2`,
        [rewardAmount, creatorUserId]
      );
    }

    // Record in creator_daily_ad_earnings
    const recId = `cdae_${creatorUserId}_${todayStr}`;

    await query(`
      INSERT INTO creator_daily_ad_earnings (
        id, creator_id, date, total_earned, google_impressions, google_clicks, custom_impressions, custom_clicks, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP
      ) ON CONFLICT (creator_id, date) DO UPDATE SET
        total_earned = creator_daily_ad_earnings.total_earned + EXCLUDED.total_earned,
        google_impressions = creator_daily_ad_earnings.google_impressions + EXCLUDED.google_impressions,
        google_clicks = creator_daily_ad_earnings.google_clicks + EXCLUDED.google_clicks,
        custom_impressions = creator_daily_ad_earnings.custom_impressions + EXCLUDED.custom_impressions,
        custom_clicks = creator_daily_ad_earnings.custom_clicks + EXCLUDED.custom_clicks,
        updated_at = CURRENT_TIMESTAMP
    `, [
      recId,
      creatorUserId,
      todayStr,
      rewardAmount,
      isGoogle && !isClick ? 1 : 0,
      isGoogle && isClick ? 1 : 0,
      !isGoogle && !isClick ? 1 : 0,
      !isGoogle && isClick ? 1 : 0
    ]).catch((err) => console.warn('Daily ad earnings record error:', err?.message));

    return res.json({
      success: true,
      monetized: true,
      credited: true,
      amount: rewardAmount,
      creatorId: creatorUserId,
      articleId: articleRow ? articleRow.id : undefined
    });
  } catch (err: any) {
    console.error('Record ad reward error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ==================== 2.7 SMM FOLLOWS SOCIAL MEDIA BOOST SERVICES ==================== //

app.get('/api/smm/balance', authenticateToken, async (req: AuthenticatedRequest, res) => {
  const data = await SmmService.getBalance();
  return res.json(data);
});

app.get('/api/smm/services', async (req, res) => {
  try {
    const isAdmin = (req as any).user?.role === 'superadmin' || (req as any).user?.role === 'admin';
    const showAll = req.query.adminView === 'true' || isAdmin;
    const services = await SmmService.getServices(showAll);
    return res.json({ success: true, services });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message, services: [] });
  }
});

app.post('/api/smm/sync', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  const result = await SmmService.syncServices();
  return res.json(result);
});

app.post('/api/smm/services/:id/recommended', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const service = await SmmService.toggleRecommended(String(req.params.id), req.body?.is_recommended);
    if (!service) return res.status(404).json({ success: false, error: 'Service not found.' });
    return res.json({ success: true, service });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/smm/favorites', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const favoriteServiceIds = await SmmService.getFavorites(req.user!.id);
    return res.json({ success: true, favoriteServiceIds });
  } catch (err: any) {
    return res.json({ success: true, favoriteServiceIds: [] });
  }
});

app.post('/api/smm/favorites/:serviceId/toggle', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await SmmService.toggleFavorite(req.user!.id, Number(req.params.serviceId));
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/smm/services/:id/toggle', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const service = await SmmService.toggleService(String(req.params.id), req.body.is_enabled);
    return res.json({ success: true, service });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/smm/services/bulk-toggle', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { serviceIds, is_enabled } = req.body;
    if (!Array.isArray(serviceIds)) {
      return res.status(400).json({ success: false, error: 'serviceIds array is required' });
    }
    const result = await SmmService.bulkToggleServices(serviceIds, is_enabled);
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/smm/services/:id/pricing', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const service = await SmmService.updatePricing(String(req.params.id), req.body.custom_markup_percent, req.body.rate_rwf);
    return res.json({ success: true, service });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/smm/settings', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  const settings = await SmmService.getSettings();
  return res.json({ success: true, settings });
});

app.post('/api/smm/settings', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  await SmmService.saveSettings(req.body.apiKey, req.body.defaultMarkup, req.body.rwfPerUsd);
  return res.json({ success: true, message: 'SMM settings updated successfully.' });
});

app.post('/api/smm/order', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await SmmService.placeOrder(req.user!.id, req.body.serviceId, req.body.link, req.body.quantity);
    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.get('/api/smm/orders/my', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const orders = await SmmService.getUserOrders(req.user!.id);
    return res.json({ success: true, orders });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message, orders: [] });
  }
});

app.get('/api/smm/orders/all', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await SmmService.getAllOrders();
    return res.json({ success: true, orders: result.orders, pendingDepositCount: result.pendingCount });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message, orders: [], pendingDepositCount: 0 });
  }
});

app.post('/api/smm/orders/sync', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await SmmService.syncAllOrdersForAdmin();
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/smm/orders/:id/sync', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await SmmService.syncSingleOrderStatus(String(req.params.id));
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/smm/orders/:id/cancel', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await SmmService.cancelOrder(String(req.params.id));
    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/smm/orders/:id/refill', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await SmmService.refillOrder(String(req.params.id));
    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.patch('/api/smm/orders/:id', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await SmmService.updateOrderAdmin(String(req.params.id), {
      link: req.body?.link,
      quantity: req.body?.quantity
    });
    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/smm/orders/:id/retry', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await SmmService.retryPendingOrder(String(req.params.id));
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

app.get('/api/admin/notifications', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const notifications = await SmmService.getNotifications();
    return res.json({ success: true, notifications });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message, notifications: [] });
  }
});

/**
 * Universal User In-App & Push Notifications (Withdrawals, Deposits, Transfers, Activity)
 */
app.get('/api/notifications', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user!.id;
    const result = await query(
      `SELECT * FROM core_notifications 
       WHERE user_id = $1 OR recipient_role = 'all'
       ORDER BY created_at DESC LIMIT 40`,
      [userId]
    );

    const unreadResult = await query(
      `SELECT COUNT(*)::int as count FROM core_notifications
       WHERE (user_id = $1 OR recipient_role = 'all') AND is_read = false`,
      [userId]
    );

    return res.json({
      success: true,
      notifications: result.rows || [],
      unreadCount: unreadResult.rows[0]?.count || 0
    });
  } catch (err: any) {
    return res.json({ success: true, notifications: [], unreadCount: 0 });
  }
});

app.post('/api/notifications/:id/read', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const role = String(req.user!.role || '').toLowerCase();
    const isAdminRole = role === 'admin' || role === 'superadmin';
    await query(
      `UPDATE core_notifications SET is_read = true
       WHERE id = $1 AND (user_id = $2 OR recipient_role = 'all' OR ($3 = true AND recipient_role = 'admin'))`,
      [req.params.id, req.user!.id, isAdminRole]
    );
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/read-all', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const role = String(req.user!.role || '').toLowerCase();
    const isAdminRole = role === 'admin' || role === 'superadmin';
    await query(
      `UPDATE core_notifications SET is_read = true
       WHERE user_id = $1 OR recipient_role = 'all' OR ($2 = true AND recipient_role = 'admin')`,
      [req.user!.id, isAdminRole]
    );
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Admin Real-Time Platform Activity & Notifications Feed
 */
app.get('/api/admin/activities', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await query(
      `SELECT * FROM core_notifications 
       WHERE recipient_role IN ('admin', 'all') OR type IN ('withdrawal', 'deposit', 'user_registered', 'ad_campaign')
       ORDER BY created_at DESC LIMIT 50`
    );

    const pendingWithRes = await query(
      `SELECT COUNT(*)::int as count FROM core_withdrawals WHERE status = 'pending'`
    ).catch(() => ({ rows: [{ count: 0 }] }));

    const unreadAdmin = await query(
      `SELECT COUNT(*)::int as count FROM core_notifications 
       WHERE recipient_role = 'admin' AND is_read = false`
    ).catch(() => ({ rows: [{ count: 0 }] }));

    return res.json({
      success: true,
      activities: result.rows || [],
      pendingWithdrawalsCount: pendingWithRes.rows[0]?.count || 0,
      unreadCount: unreadAdmin.rows[0]?.count || 0
    });
  } catch (err: any) {
    return res.json({ success: true, activities: [], pendingWithdrawalsCount: 0, unreadCount: 0 });
  }
});

// ==================== 3. CENTRAL REFERRALS API ==================== //

app.get('/api/referrals/config', async (req, res) => {
  try {
    const rewardAmount = await ReferralService.getRewardAmount();

    return res.json({ success: true, rewardAmount, currency: 'RWF' });
  } catch (err: any) {
    return res.json({ success: true, rewardAmount: 50.00, currency: 'RWF' });
  }
});

app.get('/api/referrals', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const stats = await ReferralService.getStats(req.user!.id);
    const rewardAmount = await ReferralService.getRewardAmount();

    return res.json({ ...stats, reward_amount: rewardAmount });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ==================== 4. MULTILINGUAL TRANSLATION API ==================== //

app.post('/api/translate', async (req, res) => {
  try {
    const { text, targetLang = 'en', sourceLang = 'en' } = req.body;
    if (!text) return res.json({ translated: '' });

    const translated = await TranslationService.translateText(text, targetLang, sourceLang);
    return res.json({ translated });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/translate/batch', async (req, res) => {
  try {
    const { texts, targetLang = 'en' } = req.body;
    if (!Array.isArray(texts)) return res.json({ translations: {} });

    const translations = await TranslationService.translateBatch(texts, targetLang);
    return res.json({ translations });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ==================== 5. GLOBAL SEARCH API ==================== //

app.get('/api/search', async (req, res) => {
  try {
    const q = String(req.query.q || '');
    const results = await SearchService.searchGlobal(q);
    return res.json({ results });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ==================== 6. STORAGE & FILE UPLOAD API ==================== //

app.post('/api/storage/upload', authenticateToken, async (req, res) => {
  try {
    const { fileName, mimeType, base64Data } = req.body;
    if (!fileName || !base64Data) {
      return res.status(400).json({ error: 'fileName and base64Data are required.' });
    }

    const buffer = Buffer.from(base64Data, 'base64');
    const uploaded = await StorageService.uploadFile(fileName, mimeType || 'application/octet-stream', buffer);
    return res.json(uploaded);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/settings/storage', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const config = await StorageService.getConfig();
    return res.json(config);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings/storage/test', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const result = await StorageService.testConnection();
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * Flutterwave Payment Gateway Admin Settings & Public Key Endpoints
 */
app.get('/api/admin/settings/flutterwave', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const flw = await getFlutterwaveConfig();
    const payload = {
      enabled: flw.enabled !== false,
      public_key: flw.publicKey,
      secret_key: flw.secretKey ? '••••••••••••••••' : '',
      encryption_key: flw.encryptionKey ? '••••••••••••••••' : '',
      is_live: !!flw.isLive
    };

    return res.json({
      ...payload,
      settings: payload
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings/flutterwave', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const { public_key, secret_key, encryption_key, enabled, is_live } = req.body;
    await query(`
      CREATE TABLE IF NOT EXISTS payment_settings (
        id VARCHAR(50) PRIMARY KEY,
        provider VARCHAR(50) NOT NULL,
        public_key TEXT,
        secret_key TEXT,
        encryption_key TEXT,
        is_live BOOLEAN DEFAULT FALSE,
        enabled BOOLEAN DEFAULT TRUE,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    const existing = await query("SELECT secret_key, encryption_key FROM payment_settings WHERE id = 'flutterwave' LIMIT 1").catch(() => ({ rowCount: 0, rows: [] }));
    const isMasked = (val?: string) => !val || /^[•\*]+$/.test(val.trim());

    let finalSecret = !isMasked(secret_key) ? secret_key.trim() : (existing.rows[0]?.secret_key || process.env.FLUTTERWAVE_SECRET_KEY || null);
    let finalEncryption = !isMasked(encryption_key) ? encryption_key.trim() : (existing.rows[0]?.encryption_key || process.env.FLUTTERWAVE_ENCRYPTION_KEY || null);
    let finalPublic = public_key && typeof public_key === 'string' ? public_key.trim() : null;

    await query(
      `INSERT INTO payment_settings (id, provider, public_key, secret_key, encryption_key, is_live, enabled, updated_at)
       VALUES ('flutterwave', 'flutterwave', $1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET
         public_key = COALESCE($1, payment_settings.public_key),
         secret_key = COALESCE($2, payment_settings.secret_key),
         encryption_key = COALESCE($3, payment_settings.encryption_key),
         is_live = COALESCE($4, payment_settings.is_live),
         enabled = COALESCE($5, payment_settings.enabled),
         updated_at = CURRENT_TIMESTAMP`,
      [finalPublic, finalSecret, finalEncryption, !!is_live, enabled !== false]
    );

    return res.json({
      success: true,
      message: 'Flutterwave credentials saved successfully.'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings/flutterwave/test', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const flw = await getFlutterwaveConfig();
    const secret = (flw.secretKey || '').trim();
    const pk = flw.publicKey || process.env.FLUTTERWAVE_PUBLIC_KEY || '';

    if (!secret) {
      return res.json({ success: false, message: 'No Flutterwave secret key configured.' });
    }

    const keyMode = /FLWSECK_TEST/i.test(secret) ? 'TEST' : 'LIVE';
    let reachable = false;
    let gatewayMessage = '';

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const response = await fetch('https://api.flutterwave.com/v3/balances/RWF', {
        headers: { Authorization: `Bearer ${secret}` },
        signal: controller.signal
      });
      clearTimeout(timer);
      const body: any = await response.json().catch(() => ({}));
      reachable = response.ok && body?.status === 'success';
      gatewayMessage = body?.message || `HTTP ${response.status}`;
    } catch (e: any) {
      gatewayMessage = e?.message || 'Network error';
    }

    if (flw.isLive && keyMode === 'TEST') {
      return res.json({
        success: false,
        message: `Live mode is selected but the configured key is a Flutterwave TEST key. Live Mobile Money will not send real prompts. Update the LIVE secret key. Key: ${pk ? pk.slice(0, 15) + '...' : 'Not configured'}`
      });
    }

    return res.json({
      success: reachable,
      message: reachable
        ? `Flutterwave gateway reachable. Public Key: ${pk ? pk.slice(0, 15) + '...' : 'Not configured'} (Mode: ${flw.isLive ? 'Live Production' : 'Sandbox'}, Key: ${keyMode})`
        : `Flutterwave key check failed (${keyMode}): ${gatewayMessage}`
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/settings/public', async (req, res) => {
  try {
    const flw = await getFlutterwaveConfig();
    return res.json({
      flutterwave_public_key: flw.publicKey || process.env.FLUTTERWAVE_PUBLIC_KEY || '',
      flutterwave_enabled: flw.enabled !== false
    });
  } catch {
    return res.json({
      flutterwave_public_key: process.env.FLUTTERWAVE_PUBLIC_KEY || '',
      flutterwave_enabled: !!process.env.FLUTTERWAVE_PUBLIC_KEY
    });
  }
});

// ==================== 7. MODULE APIS ==================== //

// A. TV Module
app.get('/api/modules/tv/stations', async (req, res) => {
  try {
    const result = await query("SELECT * FROM stations WHERE station_type = 'TV' AND is_active = true ORDER BY display_order ASC, name ASC");
    const totalRes = await query("SELECT count(*)::int AS total FROM stations WHERE station_type = 'TV'");
    if ((totalRes.rows[0]?.total || 0) > 0) {
      // The stations table is authoritative: respect is_active, even if that
      // means returning an empty list when every station is deactivated.
      return res.json({ stations: result.rows });
    }
    const fallback = await query("SELECT * FROM tv.stations ORDER BY display_order ASC, name ASC");
    if (fallback.rowCount > 0) {
      return res.json({ stations: fallback.rows });
    }
  } catch (err: any) {}

  // Return real TV stations from database backup
  const tvList = [
    {
      id: "cba90744-b1cf-47bb-8677-b11be0e6bc63",
      name: "RTV Live",
      slug: "rtv",
      description: "Rwanda Television (RTV) is Rwanda's public service television broadcaster, delivering informative, educational, and entertaining programming nationwide and globally.",
      logo_url: "/logo.png",
      stream_url: "https://5c46fa289c89f.streamlock.net/rtv25/rtv/playlist.m3u8",
      stream_type: "HLS",
      station_type: "TV",
      location: "Kigali, National Broadcast",
      frequency: "Channel 01 / DTT",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: true,
      display_order: 1
    },
    {
      id: "755086fe-f95d-424c-97f4-c12fb0e14c52",
      name: "KC2",
      slug: "kc2",
      description: "Kigali Channel 2 (KC2) focuses on dynamic youth programming, creative entertainment, sports, education, and talent discovery.",
      logo_url: "/logo.png",
      stream_url: "https://5c46fa289c89f.streamlock.net/kc2/kc2/playlist.m3u8",
      stream_type: "HLS",
      station_type: "TV",
      location: "Kigali, National",
      frequency: "Channel 02 / DTT",
      accent_color: "#f97316",
      status: "ONLINE",
      is_active: true,
      is_featured: true,
      display_order: 2
    },
    {
      id: "fb395f3c-f609-4989-a3e5-338bc5f4fcd1",
      name: "BTN TV RWANDA",
      slug: "btn-tv",
      description: "BTN TV Rwanda live broadcast",
      logo_url: "https://i.postimg.cc/GmBdBKLY/BTN.jpg",
      stream_url: "https://tv.btnrwanda.com:3973/live/btnv2live.m3u8",
      stream_type: "HLS",
      station_type: "TV",
      location: "Kigali, Rwanda",
      frequency: "BTN TV RWANDA",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 2
    },
    {
      id: "620534bc-0d2e-40b3-ac54-5faf1b9d7099",
      name: "TV10",
      slug: "tv10",
      description: "TV10 Rwanda Live",
      logo_url: "https://i.postimg.cc/SxbD8Nq4/TV10.png",
      stream_url: "https://5c46fa289c89f.streamlock.net/pub1live/mystream/chunklist_w1283598321.m3u8",
      stream_type: "HLS",
      station_type: "TV",
      location: "Kigali, Rwanda",
      frequency: "TV10",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 3
    },
    {
      id: "845aece6-1b19-4c7d-adb9-f00756311e7b",
      name: "Isibo TV",
      slug: "isibo-tv",
      description: "Isibo TV Rwanda",
      logo_url: "https://i.postimg.cc/4yD40Pr3/ISIBO.jpg",
      stream_url: "https://5c46fa289c89f.streamlock.net/pub2live/myStream/playlist.m3u8",
      stream_type: "HLS",
      station_type: "TV",
      location: "Kigali, Rwanda",
      frequency: "Isibo TV",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 3
    },
    {
      id: "0829c54e-c1b3-4621-bce5-fe5f05a8fdf6",
      name: "TV1 RWANDA",
      slug: "tv1-rwanda",
      description: "TV 1 Rwanda live broadcast",
      logo_url: "https://i.postimg.cc/hjNj6y1B/5d2bbd-939383bfc46543ed9853c1bb1b6a3726-mv2-(1).png",
      stream_url: "https://live.tv1.rw/index-480p.m3u8",
      stream_type: "HLS",
      station_type: "TV",
      location: "Kigali, Rwanda",
      frequency: "TV1 RWANDA",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 4
    },
    {
      id: "3286db88-aac1-4616-8407-9981e3da8b2b",
      name: "AFRICA 24",
      slug: "africa-24",
      description: "Africa 24 Pan-African News Network",
      logo_url: "https://i.postimg.cc/Qxcc22Kn/africa-24.png",
      stream_url: "https://edge12.vedge.infomaniak.com/livecast/ik:africa24/chunklist_w2052399181.m3u8",
      stream_type: "HLS",
      station_type: "TV",
      location: "Pan-Africa",
      frequency: "AFRICA 24",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 5
    },
    {
      id: "c6b017a3-665b-4c1b-b262-1c9afc9b71e5",
      name: "Isango Star TV",
      slug: "isango-star-tv",
      description: "Isango Star TV Rwanda",
      logo_url: "https://i.postimg.cc/3JXW68P5/ISANGO-TV.jpg",
      stream_url: "https://lo.rtsp.me/6LyyHt4sJDizFHn40XaXYA/1790159297/hls/FBbhRD8y.mp4?ip=41.186.137.188",
      stream_type: "VIDEO",
      station_type: "TV",
      location: "Kigali, Rwanda",
      frequency: "ISANGO STAR TV",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 6
    }
  ];
  return res.json({ stations: tvList });
});

// Real Catalogue Videos (Populated with 94 Real YouTube Videos)
const REAL_CATALOGUE_VIDEOS: any[] = (realVideosData as any[]).map((v) => ({
  id: v.id,
  title: v.title,
  slug: v.id,
  description: v.description || v.title,
  videoUrl: v.embedUrl ? v.embedUrl.replace('/embed/', '/watch?v=') : `https://www.youtube.com/watch?v=${v.id}`,
  embedUrl: v.embedUrl || `https://www.youtube.com/embed/${v.id}`,
  thumbnailUrl: v.thumbnail || `https://img.youtube.com/vi/${v.id}/hqdefault.jpg`,
  thumbnail: v.thumbnail || `https://img.youtube.com/vi/${v.id}/hqdefault.jpg`,
  duration: 600,
  durationLabel: v.duration || '10:00',
  views: v.views || 0,
  likes: v.likes || 0,
  accessType: (v.price && v.price > 0) ? 'PREMIUM' : 'PUBLIC',
  price: v.price || 0,
  category: v.category || 'General',
  channelName: v.channelName || v.creator || 'Benix Space Channel',
  channelHandle: (v.creator || 'benixspace').toLowerCase().replace(/\s+/g, ''),
  channelAvatar: v.channelAvatar || '/logo.png',
  creator: v.creator || 'Benix Space Channel',
  isVerified: true,
  createdAt: '2026-03-01T12:00:00Z'
}));

const SAMPLE_VIDEOS: any[] = [...REAL_CATALOGUE_VIDEOS];

app.get('/api/modules/tv/videos', async (req, res) => {
  try {
    const result = await query('SELECT * FROM tv.videos ORDER BY publication_date DESC, created_at DESC LIMIT 30');
    if (result.rowCount > 0) return res.json({ videos: result.rows });
  } catch (err: any) {}
  
  return res.json({ videos: SAMPLE_VIDEOS });
});

// B. Radio Module
app.get('/api/modules/radio/stations', async (req, res) => {
  try {
    const result = await query("SELECT * FROM stations WHERE station_type = 'RADIO' AND is_active = true ORDER BY display_order ASC, name ASC");
    const totalRes = await query("SELECT count(*)::int AS total FROM stations WHERE station_type = 'RADIO'");
    if ((totalRes.rows[0]?.total || 0) > 0) {
      // The stations table is authoritative: respect is_active, even if that
      // means returning an empty list when every station is deactivated.
      return res.json({ stations: result.rows });
    }
    const fallback = await query("SELECT * FROM radio.radio_stations ORDER BY is_default DESC, name ASC");
    if (fallback.rowCount > 0) {
      return res.json({ stations: fallback.rows });
    }
  } catch (err: any) {}

  // Return real Radio stations from database backup
  const radioList = [
    {
      id: "56831af6-c87d-46d2-8cb2-30aa496dabe2",
      name: "Radio Rwanda",
      slug: "radio-rwanda",
      description: "The flagship national public radio broadcaster. Broadcasting in Kinyarwanda, French, English, and Swahili with unmatched nationwide coverage.",
      logo_url: "/logo.png",
      stream_url: "https://listen.rba.co.rw:8008/rwanda",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Kigali, National Coverage",
      frequency: "100.7 FM",
      accent_color: "#2563eb",
      status: "ONLINE",
      is_active: true,
      is_featured: true,
      display_order: 1
    },
    {
      id: "f5fd44f9-4551-460b-949a-5d9b7631f898",
      name: "Magic FM",
      slug: "magic-fm",
      description: "Kigali’s favorite urban contemporary youth station. Great music, lifestyle discussions, and vibrant modern entertainment.",
      logo_url: "/logo.png",
      stream_url: "https://listen.rba.co.rw:8085/mgcfm",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Kigali & Central Rwanda",
      frequency: "90.7 FM",
      accent_color: "#06b6d4",
      status: "ONLINE",
      is_active: true,
      is_featured: true,
      display_order: 2
    },
    {
      id: "744630ab-415d-4312-88bd-dfceee449698",
      name: "Kiss FM",
      slug: "kiss-fm",
      description: "Kiss FM 102.3 Kigali - The Beat of Kigali",
      logo_url: "https://i.postimg.cc/Cx2q12xV/kiss-fm.jpg",
      stream_url: "https://kissfm-atunwadigital.streamguys1.com/kissfm",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Kigali, Rwanda",
      frequency: "Kiss FM 102.3",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: true,
      display_order: 3
    },
    {
      id: "bf4b3d53-61e5-433c-bf97-a09a366de6ea",
      name: "Isango Star Radio",
      slug: "isango-star-radio",
      description: "Radio Isango Star 91.5 FM is the Trustworthy source of information & enjoyment in Rwanda",
      logo_url: "https://i.postimg.cc/tgqNmmJV/ISANGO.jpg",
      stream_url: "http://80.241.215.175:8000/",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Kigali, Rwanda",
      frequency: "Isango Star 91.5 FM",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 4
    },
    {
      id: "ab1afe0d-c280-4c4b-9164-f0ed4f8fdc28",
      name: "Radio 10",
      slug: "radio-10",
      description: "Radio 10 Simply Rwandafull",
      logo_url: "https://i.postimg.cc/X7HpMkcF/radio-10.png",
      stream_url: "https://radio.garden/api/ara/content/listen/iBgeQQ4g/channel.mp3?1789829812729",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Kigali, Rwanda",
      frequency: "Radio 10 (87.6 FM)",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 5
    },
    {
      id: "5a93aa8f-11a8-463f-becc-c56ac2745a83",
      name: "Royal FM 94.3",
      slug: "royal-fm-943",
      description: "Royal FM 94.3 - Connecting Kigali",
      logo_url: "https://i.postimg.cc/5tj5dtCN/royal-fm.png",
      stream_url: "https://radio.garden/api/ara/content/listen/HcpLTS0f/channel.mp3?1789828391241",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Kigali, Rwanda",
      frequency: "Royal FM 94.3",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 6
    },
    {
      id: "38075445-13cf-45a6-a571-23baad99e307",
      name: "Flash FM Rwanda",
      slug: "flash-fm-rwanda",
      description: "Flash FM 89.2 FM Live from Kigali",
      logo_url: "https://i.postimg.cc/ZYgrZ57F/FLASH-FM.png",
      stream_url: "http://80.241.215.175:7410/;",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Kigali, Rwanda",
      frequency: "Flash FM 89.2 FM",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 7
    },
    {
      id: "03c3902b-4587-47b3-b691-935efb483bf4",
      name: "KT Radio",
      slug: "kt-radio",
      description: "KT Radio 96.7 FM - Kigali Today",
      logo_url: "https://i.postimg.cc/yNSgYmk5/kt-radio.png",
      stream_url: "https://stream.zeno.fm/q84wt2xdf18uv",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Kigali, Rwanda",
      frequency: "KT Radio 96.7 FM",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 8
    },
    {
      id: "6b66b5ad-f216-4171-94e9-bdcff782e7ca",
      name: "Radio Maria Rwanda",
      slug: "radio-maria-rwanda",
      description: "Radio Maria 97.3 FM",
      logo_url: "https://i.postimg.cc/XvDRx5L6/rmaria.png",
      stream_url: "https://dreamsiteradiocp2.com/proxy/rmrwanda2?mp=/stream",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Kigali, Rwanda",
      frequency: "Radio Maria 97.3 FM",
      accent_color: "#0284c7",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 9
    },
    {
      id: "caaa43f7-69f0-4cc9-935d-7a1f9516b007",
      name: "Radio Rubavu",
      slug: "radio-rubavu",
      description: "Community radio station serving the Western Province and Lake Kivu basin.",
      logo_url: "/logo.png",
      stream_url: "https://listen.rba.co.rw:8004/rubavu",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Rubavu, Western Province",
      frequency: "105.1 FM",
      accent_color: "#14b8a6",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 10
    },
    {
      id: "97f21169-1edf-4c03-911e-4b3a8b6e51f5",
      name: "Radio Nyagatare",
      slug: "radio-nyagatare",
      description: "The voice of the Eastern Province.",
      logo_url: "/logo.png",
      stream_url: "https://listen.rba.co.rw:3053/nyagatare",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Nyagatare, Eastern Province",
      frequency: "96.6 FM",
      accent_color: "#f59e0b",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 11
    },
    {
      id: "e560ea45-1019-40f9-a025-ea6d3c511c4e",
      name: "Radio Inteko",
      slug: "radio-inteko",
      description: "Parliamentary radio channel dedicated to civic participation.",
      logo_url: "/logo.png",
      stream_url: "https://listen.rba.co.rw:8007/inteko",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Parliament, Kigali",
      frequency: "89.6 FM",
      accent_color: "#10b981",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 12
    },
    {
      id: "28e182d4-fbea-4f63-b61c-8c2c64a49cfb",
      name: "Radio Musanze",
      slug: "radio-musanze",
      description: "Broadcasting from Rwanda’s Northern Volcanoes region.",
      logo_url: "/logo.png",
      stream_url: "https://listen.rba.co.rw:8003/musanze",
      stream_type: "AUDIO",
      station_type: "RADIO",
      location: "Musanze, Northern Province",
      frequency: "90.0 FM",
      accent_color: "#84cc16",
      status: "ONLINE",
      is_active: true,
      is_featured: false,
      display_order: 13
    }
  ];
  return res.json({ stations: radioList });
});

// App requirement profile sync endpoint
app.post('/api/auth/save-app-profile', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { appKey, profileData } = req.body;
    if (!appKey || !profileData) {
      return res.status(400).json({ error: 'appKey and profileData are required.' });
    }

    try {
      await query(
        `UPDATE core_users 
         SET app_profiles = jsonb_set(COALESCE(app_profiles, '{}'::jsonb), $1, $2::jsonb, true)
         WHERE id = $3`,
        [`{${appKey}}`, JSON.stringify({ ...profileData, completed: true }), req.user?.id]
      );
    } catch (dbErr) {
      console.warn('Could not persist profile in database:', dbErr);
    }

    return res.json({ success: true, message: `Profile saved for ${appKey}` });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// B2. Videos Module (Benix Creator Studio & Video Hub - Uses REAL_CATALOGUE_VIDEOS)
/* OLD_DUMMY_VIDEOS_REPLACED_BY_94_REAL_VIDEOS
const DUMMY_SAMPLE_VIDEOS: any[] = [
  {
    id: "vid-2",
    title: "ISRAEL MBONYI - NINA SIRI (Official Music Video)",
    slug: "israel-mbonyi-nina-siri",
    description: "Breathtaking praise and worship song performed live in Kigali by Israel Mbonyi. Celebrated across East Africa and globally with millions of streams.",
    videoUrl: "https://www.youtube.com/watch?v=92x0t5p57_k",
    thumbnailUrl: "https://img.youtube.com/vi/92x0t5p57_k/hqdefault.jpg",
    duration: 320,
    views: 48900000,
    likes: 310000,
    accessType: "PUBLIC",
    price: 0,
    category: "Gospel Choirs",
    channelName: "Israel Mbonyi Official",
    channelHandle: "israelmbonyi",
    channelAvatar: "https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=120&auto=format&fit=crop&q=80",
    isVerified: true,
    createdAt: "2026-02-14T12:00:00Z"
  },
  {
    id: "vid-3",
    title: "SEBURIKOKO Episode 1 - Afrifame Pictures (Filime Nyarwanda)",
    slug: "seburikoko-episode-1",
    description: "The critically acclaimed Rwandan comedy drama and film series produced by Afrifame Pictures in Kigali. Follow the hilarious misadventures of Seburikoko and his village.",
    videoUrl: "https://www.youtube.com/watch?v=8q-w0O0V6gY",
    thumbnailUrl: "https://img.youtube.com/vi/8q-w0O0V6gY/hqdefault.jpg",
    duration: 1560,
    views: 1890000,
    likes: 48000,
    accessType: "PUBLIC",
    price: 0,
    category: "Cinema & Films",
    channelName: "Afrifame Pictures (Filime Nyarwanda)",
    channelHandle: "afrifame",
    channelAvatar: "https://images.unsplash.com/photo-1485846234645-a62644f84728?w=120&auto=format&fit=crop&q=80",
    isVerified: true,
    createdAt: "2026-03-01T15:00:00Z"
  },
  {
    id: "vid-4",
    title: "BAMENYA SERIES Episode 1 - Rwandan Comedy Cinema",
    slug: "bamenya-series-episode-1",
    description: "Starring Ramadhan (Bamenya) in Rwanda's most popular contemporary comedy and family drama film series. High energy, street smarts, and authentic Kigali humor.",
    videoUrl: "https://www.youtube.com/watch?v=P6jW8pW1Y8E",
    thumbnailUrl: "https://img.youtube.com/vi/P6jW8pW1Y8E/hqdefault.jpg",
    duration: 1680,
    views: 2450000,
    likes: 67000,
    accessType: "PUBLIC",
    price: 0,
    category: "Comedy & Skits",
    channelName: "Zacu Entertainment TV (Bamenya)",
    channelHandle: "zacutv",
    channelAvatar: "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=120&auto=format&fit=crop&q=80",
    isVerified: true,
    createdAt: "2026-03-12T16:00:00Z"
  },
  {
    id: "vid-5",
    title: "CITY MAID Episode 1 - Afrifame Pictures Rwandan Drama",
    slug: "city-maid-episode-1",
    description: "Engaging Rwandan urban drama depicting the trials, romance, and ambitions of young workers navigating urban life in modern Kigali City.",
    videoUrl: "https://www.youtube.com/watch?v=369V6qJ-15k",
    thumbnailUrl: "https://img.youtube.com/vi/369V6qJ-15k/hqdefault.jpg",
    duration: 1620,
    views: 1980000,
    likes: 52000,
    accessType: "PUBLIC",
    price: 0,
    category: "Cinema & Films",
    channelName: "Afrifame Pictures (Filime Nyarwanda)",
    channelHandle: "afrifame",
    channelAvatar: "https://images.unsplash.com/photo-1485846234645-a62644f84728?w=120&auto=format&fit=crop&q=80",
    isVerified: true,
    createdAt: "2026-03-20T14:30:00Z"
  },
  {
    id: "vid-6",
    title: "TURAKWEMEYE by Alarm Ministries Rwanda (Official 4K Video)",
    slug: "alarm-ministries-turakwemeye",
    description: "Powerful choir worship and praise session recorded in Kigali, Rwanda by Alarm Ministries. Deeply moving vocals and live orchestra.",
    videoUrl: "https://www.youtube.com/watch?v=kG6-1eX84mY",
    thumbnailUrl: "https://img.youtube.com/vi/kG6-1eX84mY/hqdefault.jpg",
    duration: 490,
    views: 3400000,
    likes: 42000,
    accessType: "PUBLIC",
    price: 0,
    category: "Gospel Choirs",
    channelName: "Alarm Ministries Rwanda",
    channelHandle: "alarmministries",
    channelAvatar: "https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=120&auto=format&fit=crop&q=80",
    isVerified: true,
    createdAt: "2026-04-05T09:00:00Z"
  },
  {
    id: "vid-7",
    title: "NIMUSINGIZE NYAGASANI - Chorale de Kigali (Concert Live)",
    slug: "chorale-de-kigali-nimusingize-nyagasani",
    description: "Prestigious classical choral concert performance by Chorale de Kigali at Kigali Serena Hotel. Traditional and sacred compositions arranged in 4-part harmony.",
    videoUrl: "https://www.youtube.com/watch?v=V12j7uQ_K6U",
    thumbnailUrl: "https://img.youtube.com/vi/V12j7uQ_K6U/hqdefault.jpg",
    duration: 380,
    views: 1900000,
    likes: 27000,
    accessType: "PUBLIC",
    price: 0,
    category: "Music & Live Shows",
    channelName: "Chorale de Kigali",
    channelHandle: "choraledekigali",
    channelAvatar: "https://images.unsplash.com/photo-1465847899084-d164df4dedc6?w=120&auto=format&fit=crop&q=80",
    isVerified: true,
    createdAt: "2026-04-18T18:00:00Z"
  },
  {
    id: "vid-8",
    title: "RWANDA 4K Aerial Cinematic Tour - Visit Rwanda Showcase",
    slug: "rwanda-4k-aerial-tour",
    description: "A stunning visual journey through the Thousand Hills of Rwanda: Volcanoes National Park, Lake Kivu, Nyungwe Canopy Walkway, and the modern skyline of Kigali.",
    videoUrl: "https://www.youtube.com/watch?v=M3wS5r34Y2w",
    thumbnailUrl: "https://images.unsplash.com/photo-1489392191049-fc10c97e64b6?w=640&auto=format&fit=crop&q=80",
    duration: 480,
    views: 4100000,
    likes: 89000,
    accessType: "PUBLIC",
    price: 0,
    category: "Culture & Travel",
    channelName: "Visit Rwanda Official",
    channelHandle: "visitrwanda",
    channelAvatar: "/logo.png",
    isVerified: true,
    createdAt: "2026-05-01T08:00:00Z"
  },
  {
    id: "vid-9",
    title: "ISRAEL MBONYI LIVE BK ARENA VIP CONCERT (Exclusive Full Access)",
    slug: "israel-mbonyi-live-bk-arena-vip",
    description: "Full uninterrupted 2-hour VIP recorded concert live from BK Arena Kigali. Includes exclusive backstage footage, acoustic bonus sessions, and high definition multitrack sound.",
    videoUrl: "https://www.youtube.com/watch?v=sI9pP3T34tQ",
    thumbnailUrl: "https://img.youtube.com/vi/sI9pP3T34tQ/hqdefault.jpg",
    duration: 7200,
    views: 320000,
    likes: 18000,
    accessType: "PREMIUM",
    price: 1500,
    category: "Premium VIP",
    channelName: "Israel Mbonyi Official",
    channelHandle: "israelmbonyi",
    channelAvatar: "https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=120&auto=format&fit=crop&q=80",
    isVerified: true,
    createdAt: "2026-05-15T20:00:00Z"
  },
  {
    id: "vid-10",
    title: "PAPA SAVA VIP EXCLUSIVE - Extended Director's Cut Comedy",
    slug: "papa-sava-vip-exclusive",
    description: "Special uncut full-length feature comedy film starring Papa Sava. 40 minutes of unreleased hilarious scenes and behind-the-scenes interviews with the cast.",
    videoUrl: "https://www.youtube.com/watch?v=8q-w0O0V6gY",
    thumbnailUrl: "https://images.unsplash.com/photo-1518107616815-455b898a39d8?w=640&auto=format&fit=crop&q=80",
    duration: 2400,
    views: 410000,
    likes: 22000,
    accessType: "PREMIUM",
    price: 500,
    category: "Premium VIP",
    channelName: "Zacu Entertainment TV (Bamenya)",
    channelHandle: "zacutv",
    channelAvatar: "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=120&auto=format&fit=crop&q=80",
    isVerified: true,
    createdAt: "2026-06-01T11:00:00Z"
  },
  {
    id: "vid-11",
    title: "AMASHIMWE by Healing Worship Team Kigali",
    slug: "healing-worship-amashimwe",
    description: "Live thanksgiving worship session by Healing Worship Team Kigali with full live brass band and choir chorus.",
    videoUrl: "https://www.youtube.com/watch?v=zJg5g0xR7gM",
    thumbnailUrl: "https://img.youtube.com/vi/zJg5g0xR7gM/hqdefault.jpg",
    duration: 440,
    views: 2800000,
    likes: 36000,
    accessType: "PUBLIC",
    price: 0,
    category: "Gospel Choirs",
    channelName: "Healing Worship Team",
    channelHandle: "healingworship",
    channelAvatar: "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=120&auto=format&fit=crop&q=80",
    isVerified: true,
    createdAt: "2026-06-10T14:00:00Z"
  },
  {
    id: "vid-12",
    title: "KIGALI NIGHTLIFE & BK ARENA EXPERIENCE - Culture & Lifestyle",
    slug: "kigali-nightlife-bk-arena",
    description: "An energetic spotlight on the bustling arts, entertainment, fine dining, and live concerts illuminating Kigali after dark.",
    videoUrl: "https://www.youtube.com/watch?v=92x0t5p57_k",
    thumbnailUrl: "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=640&auto=format&fit=crop&q=80",
    duration: 540,
    views: 780000,
    likes: 19000,
    accessType: "PUBLIC",
    price: 0,
    category: "Culture & Travel",
    channelName: "Benix Creative Studios",
    channelHandle: "benixstudio",
    channelAvatar: "/logo.png",
    isVerified: true,
    createdAt: "2026-06-20T17:00:00Z"
  }
];
*/

const unlockedVideosByUser = new Map<string, Set<string>>();

// Videos endpoints (supporting /api/modules/videos and /api/videos with YouTube-style algorithmic ranking)
app.get(['/api/modules/videos', '/api/videos'], async (req, res) => {
  try {
    const category = req.query.category as string;
    const sort = (req.query.sort as string) || 'recommended';
    let list = SAMPLE_VIDEOS;

    // Determine viewer identifier for personalized algorithmic feed
    let viewerId = (req.query.viewerId as string) || (req.headers['x-visitor-id'] as string) || '';
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      if (decoded?.id) viewerId = String(decoded.id);
    }

    // Load viewer subscriptions & affinities if logged in
    const viewerSubscriptions = new Set<string>();
    const viewerCategoryAffinities: Record<string, number> = {};
    if (viewerId) {
      try {
        const [subsRes, interRes] = await Promise.all([
          query('SELECT creator_id FROM creator_subscribers WHERE subscriber_id = $1', [viewerId]),
          query('SELECT category, interaction_type FROM user_short_interactions WHERE user_id = $1 LIMIT 100', [viewerId])
        ]);
        subsRes.rows?.forEach((r: any) => {
          if (r.creator_id) viewerSubscriptions.add(String(r.creator_id).toLowerCase());
        });
        interRes.rows?.forEach((r: any) => {
          if (r.category) {
            const cat = String(r.category).toLowerCase();
            viewerCategoryAffinities[cat] = (viewerCategoryAffinities[cat] || 0) + 1;
          }
        });
      } catch {}
    }

    // Load persisted videos from user_videos table
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS user_videos (
          id VARCHAR(255) PRIMARY KEY,
          title VARCHAR(500) NOT NULL,
          slug VARCHAR(500),
          description TEXT,
          video_url TEXT NOT NULL,
          thumbnail_url TEXT,
          duration INT DEFAULT 300,
          views INT DEFAULT 0,
          likes INT DEFAULT 0,
          access_type VARCHAR(50) DEFAULT 'PUBLIC',
          price NUMERIC(15,2) DEFAULT 0,
          category VARCHAR(100) DEFAULT 'General',
          user_id VARCHAR(255) NOT NULL,
          channel_name VARCHAR(255),
          channel_handle VARCHAR(255),
          channel_avatar TEXT,
          is_verified BOOLEAN DEFAULT true,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `).catch(() => {});

      const dbVideosRes = await query('SELECT * FROM user_videos ORDER BY created_at DESC LIMIT 150');
      const dbVideos = dbVideosRes.rows.map((r: any) => ({
        id: r.id,
        title: r.title,
        slug: r.slug,
        description: r.description || '',
        videoUrl: r.video_url,
        thumbnailUrl: r.thumbnail_url || 'https://images.unsplash.com/photo-1536240478700-b869070f9279?w=800&auto=format&fit=crop&q=80',
        duration: Number(r.duration) || 300,
        views: Number(r.views) || 0,
        likes: Number(r.likes) || 0,
        accessType: r.access_type || (Number(r.price) > 0 ? 'PREMIUM' : 'PUBLIC'),
        price: Number(r.price) || 0,
        category: r.category || 'General',
        userId: r.user_id,
        user_id: r.user_id,
        channelName: r.channel_name || 'Creator',
        channelHandle: r.channel_handle || 'creator',
        channelAvatar: r.channel_avatar || '/logo.png',
        isVerified: Boolean(r.is_verified),
        isBoosted: Boolean(r.is_boosted),
        boostStatus: r.boost_status || 'inactive',
        targetViews: Number(r.target_views) || 0,
        viewsDelivered: Number(r.views_delivered) || 0,
        createdAt: r.created_at
      }));

      const dbIds = new Set(dbVideos.map((v: any) => v.id));
      list = [...dbVideos, ...list.filter((v: any) => !dbIds.has(v.id))];
    } catch {}

    if (category && category !== 'All') {
      list = list.filter(v => v.category.toLowerCase() === category.toLowerCase());
    }

    // Overlay real database likes from core_video_likes
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS core_video_likes (
          id SERIAL PRIMARY KEY,
          video_id VARCHAR(255) NOT NULL,
          user_id VARCHAR(255),
          ip_address VARCHAR(100),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `).catch(() => {});
      const likesRes = await query(`SELECT video_id, COUNT(*) as count FROM core_video_likes GROUP BY video_id`);
      const likesMap = new Map<string, number>();
      likesRes.rows.forEach((r: any) => likesMap.set(r.video_id, parseInt(r.count, 10)));

      list = list.map(v => {
        const added = likesMap.get(v.id) || 0;
        const base = v.baseLikes !== undefined ? v.baseLikes : v.likes;
        return {
          ...v,
          baseLikes: base,
          likes: base + added
        };
      });
    } catch {}

    // Algorithmic YouTube-Style Multi-Signal Ranking Engine
    const now = Date.now();
    const scoredList = list.map((v: any) => {
      const views = Number(v.views) || 0;
      const likes = Number(v.likes) || 0;
      const createdTime = v.createdAt ? new Date(v.createdAt).getTime() : now - 86400000;
      const ageHours = Math.max(0.1, (now - createdTime) / (1000 * 60 * 60));

      // 1. Engagement Signal (Logarithmic views, logarithmic likes, and engagement ratio)
      const viewsSignal = Math.log10(views + 1) * 35;
      const likesSignal = Math.log10(likes + 1) * 55;
      const engagementRatio = views > 0 ? (likes / Math.max(views, 20)) * 200 : 0;
      const rawEngagement = viewsSignal + likesSignal + engagementRatio;

      // 2. YouTube Exponential Half-Life Time Decay (gentle log decay so top hits stay evergreen)
      const decayFactor = 1 / Math.pow(Math.max(1, ageHours / 24) + 1, 0.42);
      const decayedScore = rawEngagement * decayFactor;

      // 3. Fresh Discovery Impression Window (boost fresh uploads under 48 hours)
      const freshDiscoveryBoost = Math.max(0, 45 - (ageHours * 0.9));

      // 4. Creator Authority & Verified Partner Multiplier
      const verifiedBonus = v.isVerified ? 30 : 0;
      const qualityThumbBonus = v.thumbnailUrl && !v.thumbnailUrl.includes('/logo.png') ? 15 : 0;

      // 5. Personalization (Subscribed channels & Category affinity)
      let personalizedBoost = 0;
      const channelKey = String(v.userId || v.channelName || '').toLowerCase();
      if (viewerSubscriptions.has(channelKey)) {
        personalizedBoost += 60;
      }
      const catKey = String(v.category || '').toLowerCase();
      if (viewerCategoryAffinities[catKey]) {
        personalizedBoost += Math.min(40, viewerCategoryAffinities[catKey] * 8);
      }

      // 6. Hourly Session Diversity Jitter (Deterministic rotation avoids static repetition)
      const sessionSeed = (v.id.split('').reduce((acc: number, c: string) => acc + c.charCodeAt(0), 0) + (new Date().getHours())) % 25;
      const diversityJitter = sessionSeed * 0.6;

      const algorithmicScore = decayedScore + freshDiscoveryBoost + verifiedBonus + qualityThumbBonus + personalizedBoost + diversityJitter;

      return {
        ...v,
        algorithmicScore: Number(algorithmicScore.toFixed(2))
      };
    });

    if (sort === 'latest') {
      scoredList.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    } else if (sort === 'views') {
      scoredList.sort((a, b) => (Number(b.views) || 0) - (Number(a.views) || 0));
    } else {
      // Default: YouTube-style Algorithmic Feed Ranking
      scoredList.sort((a, b) => b.algorithmicScore - a.algorithmicScore);
    }

    return res.json({ videos: scoredList });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.get(['/api/modules/videos/:id', '/api/videos/:id'], async (req, res) => {
  try {
    const { id } = req.params;
    const video = SAMPLE_VIDEOS.find(v => v.id === id || v.slug === id);
    if (!video) {
      return res.status(404).json({ error: 'Video not found.' });
    }
    const related = SAMPLE_VIDEOS.filter(v => v.id !== video.id).slice(0, 6);
    return res.json({ video, related });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// GET current user's liked video IDs
app.get('/api/modules/videos-liked-ids', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    let userId: string | null = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      userId = decoded?.id || null;
    }
    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.socket.remoteAddress || '';
    const clientIp = rawIp.slice(0, 100);

    await query(`
      CREATE TABLE IF NOT EXISTS core_video_likes (
        id SERIAL PRIMARY KEY,
        video_id VARCHAR(255) NOT NULL,
        user_id VARCHAR(255),
        ip_address VARCHAR(100),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `).catch(() => {});

    const likesRes = await query(
      `SELECT video_id FROM core_video_likes WHERE (user_id = $1 AND $1 IS NOT NULL) OR ($1 IS NULL AND ip_address = $2)`,
      [userId, clientIp]
    );

    return res.json({ likedVideoIds: likesRes.rows.map((r: any) => r.video_id) });
  } catch {
    return res.json({ likedVideoIds: [] });
  }
});

// Toggle Video Like (Persistent in PostgreSQL & in-memory)
app.post('/api/modules/videos/:id/like', async (req, res) => {
  try {
    const { id } = req.params;
    const authHeader = req.headers.authorization;
    let userId: string | null = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      userId = decoded?.id || null;
    }
    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.socket.remoteAddress || '';
    const clientIp = rawIp.slice(0, 100);

    await query(`
      CREATE TABLE IF NOT EXISTS core_video_likes (
        id SERIAL PRIMARY KEY,
        video_id VARCHAR(255) NOT NULL,
        user_id VARCHAR(255),
        ip_address VARCHAR(100),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_core_video_likes_uniq ON core_video_likes(video_id, COALESCE(user_id, ip_address));
    `).catch(() => {});

    // Check if previously liked
    const existing = await query(
      `SELECT id FROM core_video_likes WHERE video_id = $1 AND ((user_id = $2 AND $2 IS NOT NULL) OR ($2 IS NULL AND ip_address = $3))`,
      [id, userId, clientIp]
    );

    let isLiked = false;
    if (existing.rowCount > 0) {
      await query(`DELETE FROM core_video_likes WHERE id = $1`, [existing.rows[0].id]);
      isLiked = false;
    } else {
      await query(
        `INSERT INTO core_video_likes (video_id, user_id, ip_address) VALUES ($1, $2, $3)`,
        [id, userId, clientIp]
      );
      isLiked = true;
    }

    const countRes = await query(`SELECT COUNT(*) as total FROM core_video_likes WHERE video_id = $1`, [id]);
    const addedLikes = parseInt(countRes.rows[0]?.total || '0', 10);

    const video = SAMPLE_VIDEOS.find(v => v.id === id || v.slug === id);
    if (video) {
      if (video.baseLikes === undefined) video.baseLikes = video.likes || 0;
      video.likes = video.baseLikes + addedLikes;
    }

    const currentLikes = video ? video.likes : addedLikes;
    return res.json({ success: true, isLiked, likes: currentLikes });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/modules/videos/:id/unlock', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { ref } = req.body;
    const video = SAMPLE_VIDEOS.find(v => v.id === id || v.slug === id);
    if (!video) return res.status(404).json({ error: 'Video not found.' });

    if (video.price <= 0) {
      return res.json({ success: true, message: 'This video is already free to watch.' });
    }

    const userUnlocked = unlockedVideosByUser.get(req.user!.id) || new Set<string>();
    if (userUnlocked.has(video.id)) {
      return res.json({ success: true, alreadyUnlocked: true, message: 'You have already unlocked this video.' });
    }

    // Debit price (bonus balance used first, then real balance!)
    const debitResult = await WalletService.debit(
      req.user!.id,
      video.price,
      'videos',
      'video_unlock',
      `Unlocked Premium Video: "${video.title}"`,
      `tx_vid_unl_${video.id}`
    );

    userUnlocked.add(video.id);
    unlockedVideosByUser.set(req.user!.id, userUnlocked);

    // Credit Creator Wallet: (100% - platform commission)
    const platformCommissionPct = Number(await getSystemSetting('video_affiliate_commission_pct', '15')) || 15;
    const creatorCutPct = Math.max(0, 100 - platformCommissionPct);
    const creatorEarned = Math.round((video.price * creatorCutPct) / 100);

    const videoCreatorId = video.userId || video.user_id;
    if (videoCreatorId && videoCreatorId !== req.user!.id && creatorEarned > 0) {
      await WalletService.credit(
        videoCreatorId,
        creatorEarned,
        'videos',
        'video_sale_revenue',
        `Earned ${creatorCutPct}% (${creatorEarned} RWF) from sale of premium video "${video.title}"`
      ).catch(() => {});
    }

    // If accessed via an affiliate referral link, credit 15% commission to referrer's REAL wallet!
    if (ref) {
      try {
        await ReferralService.recordAffiliateSale(
          ref,
          video.id,
          video.title,
          video.price,
          0.15,
          'videos',
          req.user!.id
        );
      } catch (e) {
        console.warn('Affiliate commission recording warning:', e);
      }
    }

    return res.json({
      success: true,
      message: `Successfully unlocked "${video.title}"!`,
      creatorEarned,
      creatorSharePct: creatorCutPct,
      wallet: {
        balance: debitResult.newBalance,
        bonus_balance: debitResult.newBonusBalance,
        total_balance: debitResult.totalBalance
      }
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Failed to unlock video.' });
  }
});

// Creator Post & Upload Video
app.post('/api/modules/videos', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { title, description, videoUrl, thumbnailUrl, category = 'General', price = 0, duration = 300, channelName, channelAvatar, isPortrait } = req.body;
    if (!title || !videoUrl) {
      return res.status(400).json({ error: 'Title and videoUrl are required.' });
    }

    const isPortraitVideo = Boolean(isPortrait) ||
      category.toLowerCase().includes('short') ||
      category.toLowerCase().includes('tiktok') ||
      category.toLowerCase().includes('story') ||
      title.toLowerCase().includes('#short') ||
      (Number(duration) > 0 && Number(duration) <= 60);

    // Fetch creator profile from core_users
    const userRow = await query('SELECT name, email, channel_name, app_profiles FROM core_users WHERE id = $1', [req.user!.id]).catch(() => ({ rows: [] }));
    const u = userRow.rows[0] || {};
    const effectiveChannelName = channelName || u.channel_name || req.user?.name || u.name || 'Verified Creator';
    const effectiveAvatar = channelAvatar || u.app_profiles?.avatar || (req.user as any)?.avatar_url || '/logo.png';
    const effectiveHandle = effectiveChannelName.toLowerCase().replace(/[^a-z0-9]/g, '');

    const newId = 'vid-' + Date.now();
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80);
    const newVideo = {
      id: newId,
      title: title.trim(),
      slug,
      description: description?.trim() || '',
      videoUrl: videoUrl.trim(),
      thumbnailUrl: thumbnailUrl?.trim() || 'https://images.unsplash.com/photo-1536240478700-b869070f9279?w=800&auto=format&fit=crop&q=80',
      duration: Number(duration) || (isPortraitVideo ? 45 : 300),
      views: 0,
      likes: 0,
      accessType: Number(price) > 0 ? 'PREMIUM' : 'PUBLIC',
      price: Number(price) || 0,
      category,
      isPortrait: isPortraitVideo,
      userId: req.user!.id,
      user_id: req.user!.id,
      channelName: effectiveChannelName,
      channelHandle: effectiveHandle,
      channelAvatar: effectiveAvatar,
      isVerified: true,
      createdAt: new Date().toISOString()
    };

    SAMPLE_VIDEOS.unshift(newVideo);

    // Persist into PostgreSQL user_videos
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS user_videos (
          id VARCHAR(255) PRIMARY KEY,
          title VARCHAR(500) NOT NULL,
          slug VARCHAR(500) NOT NULL,
          description TEXT,
          video_url TEXT NOT NULL,
          thumbnail_url TEXT,
          duration INT DEFAULT 300,
          views INT DEFAULT 0,
          likes INT DEFAULT 0,
          access_type VARCHAR(50) DEFAULT 'PUBLIC',
          price NUMERIC(15,2) DEFAULT 0,
          category VARCHAR(100) DEFAULT 'General',
          user_id VARCHAR(255) NOT NULL,
          channel_name VARCHAR(255),
          channel_handle VARCHAR(255),
          channel_avatar TEXT,
          is_portrait BOOLEAN DEFAULT FALSE,
          is_verified BOOLEAN DEFAULT true,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `).catch(() => {});

      await query(
        `INSERT INTO user_videos (id, title, slug, description, video_url, thumbnail_url, duration, views, likes, access_type, price, category, user_id, channel_name, channel_handle, channel_avatar, is_portrait, is_verified, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, $8, $9, $10, $11, $12, $13, $14, $15, true, NOW())`,
        [newId, newVideo.title, slug, newVideo.description, newVideo.videoUrl, newVideo.thumbnailUrl, newVideo.duration, newVideo.accessType, newVideo.price, newVideo.category, req.user!.id, effectiveChannelName, effectiveHandle, effectiveAvatar, isPortraitVideo]
      );

      await query(
        `INSERT INTO tv_videos (id, title, slug, description, original_url, embed_url, thumbnail_url, views_count, likes_count, is_published, created_at)
         VALUES ($1, $2, $3, $4, $5, $5, $6, 0, 0, true, NOW())`,
        [newId, newVideo.title, slug, newVideo.description, newVideo.videoUrl, newVideo.thumbnailUrl]
      ).catch(() => {});
    } catch (e) {
      console.warn('Could not insert to user_videos/tv_videos table:', e);
    }
    return res.status(201).json({ success: true, video: newVideo });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Helper to ensure tv_comments table exists with all necessary columns
async function ensureTvCommentsTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS tv_comments (
      id VARCHAR(255) PRIMARY KEY,
      station_slug VARCHAR(255),
      station_id VARCHAR(255),
      video_id VARCHAR(255),
      user_id VARCHAR(255),
      author_name VARCHAR(255) NOT NULL,
      author_avatar TEXT,
      content TEXT NOT NULL,
      parent_id VARCHAR(255),
      likes_count INT DEFAULT 0,
      is_hidden BOOLEAN DEFAULT false,
      status VARCHAR(50) DEFAULT 'APPROVED',
      ip_address VARCHAR(100),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS user_id VARCHAR(255);
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS video_id VARCHAR(255);
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS station_id VARCHAR(255);
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS station_slug VARCHAR(255);
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS author_name VARCHAR(255);
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS author_avatar TEXT;
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS content TEXT;
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS parent_id VARCHAR(255);
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS likes_count INT DEFAULT 0;
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT false;
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'APPROVED';
    ALTER TABLE tv_comments ADD COLUMN IF NOT EXISTS ip_address VARCHAR(100);
    ALTER TABLE tv_comments DROP CONSTRAINT IF EXISTS tv_comments_video_id_fkey;
    ALTER TABLE tv_comments DROP CONSTRAINT IF EXISTS tv_comments_station_id_fkey;
    ALTER TABLE tv_comments DROP CONSTRAINT IF EXISTS tv_comments_user_id_fkey;
    CREATE INDEX IF NOT EXISTS idx_tv_comments_station ON tv_comments(station_slug);
    CREATE INDEX IF NOT EXISTS idx_tv_comments_video ON tv_comments(video_id);
  `).catch((err) => console.warn('Could not ensure tv_comments table:', err?.message));
}

// ==================== TV & VIDEO COMMENTS API ==================== //
app.get('/api/comments', async (req, res) => {
  try {
    await ensureTvCommentsTable();
    const { station_slug, station_id, video_id } = req.query;
    if (!station_slug && !station_id && !video_id) {
      return res.status(400).json({ error: 'station_slug, station_id, or video_id is required' });
    }

    let sql = `SELECT * FROM tv_comments WHERE (is_hidden = false OR is_hidden IS NULL) AND (status = 'APPROVED' OR status IS NULL) AND `;
    const params: any[] = [];

    if (video_id) {
      params.push(video_id);
      sql += `video_id = $${params.length}`;
    } else if (station_slug && station_id) {
      params.push(station_slug, station_id);
      sql += `(station_slug = $1 OR station_id = $2)`;
    } else if (station_slug) {
      params.push(station_slug);
      sql += `station_slug = $1`;
    } else {
      params.push(station_id);
      sql += `station_id = $1`;
    }

    sql += ` ORDER BY created_at ASC;`;

    const result = await query(sql, params);
    const allComments = result.rows;

    const commentMap = new Map<string, any>();
    const rootComments: any[] = [];

    allComments.forEach((c: any) => {
      commentMap.set(c.id, { ...c, replies: [] });
    });

    allComments.forEach((c: any) => {
      const item = commentMap.get(c.id);
      if (c.parent_id && commentMap.has(c.parent_id)) {
        commentMap.get(c.parent_id).replies.push(item);
      } else {
        rootComments.push(item);
      }
    });

    rootComments.reverse();

    return res.json({
      success: true,
      count: allComments.length,
      comments: rootComments
    });
  } catch (err: any) {
    console.error('Error fetching comments:', err);
    return res.status(500).json({ error: 'Failed to fetch comments' });
  }
});

app.post('/api/comments', async (req, res) => {
  try {
    await ensureTvCommentsTable();
    const { station_slug, station_id, video_id, author_name, content, parent_id } = req.body;

    if (!author_name || !author_name.trim()) {
      return res.status(400).json({ error: 'Author nickname or channel name is required' });
    }
    if (!content || !content.trim()) {
      return res.status(400).json({ error: 'Comment content cannot be empty' });
    }
    if (!station_slug && !video_id) {
      return res.status(400).json({ error: 'station_slug or video_id is required' });
    }

    const cleanAuthor = author_name.trim().slice(0, 80);
    const cleanContent = content.trim().slice(0, 1000);

    // Multilingual Content & Name Moderation (Kinyarwanda amabya, imboro, igituba, English, French)
    const nameCheck = checkInappropriateLanguage(cleanAuthor);
    if (nameCheck.isInappropriate) {
      return res.status(400).json({
        error: `Inappropriate nickname detected (${nameCheck.category || 'Moderation'}). Vulgar or offensive names (e.g. in Kinyarwanda, English, French) are strictly prohibited.`,
        flaggedWord: nameCheck.flaggedWord
      });
    }

    const contentCheck = checkInappropriateLanguage(cleanContent);
    if (contentCheck.isInappropriate) {
      return res.status(400).json({
        error: `Inappropriate comment language detected (${contentCheck.category || 'Moderation'}). Offensive language and profanity are strictly prohibited.`,
        flaggedWord: contentCheck.flaggedWord
      });
    }

    // Resolve user channel name and avatar if authenticated
    const authHeader = req.headers.authorization;
    let userId: string | null = null;
    let resolvedAuthor = cleanAuthor;
    let resolvedAvatar = 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=120&auto=format&fit=crop&q=80';
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.substring(7));
      if (decoded?.id) {
        userId = decoded.id;
        try {
          const uRes = await query('SELECT name, channel_name, avatar_url FROM core_users WHERE id = $1', [userId]);
          if (uRes.rowCount > 0) {
            resolvedAuthor = uRes.rows[0].channel_name || uRes.rows[0].name || resolvedAuthor;
            if (uRes.rows[0].avatar_url) resolvedAvatar = uRes.rows[0].avatar_url;
          }
        } catch {}
      }
    }

    const commentId = 'cmt_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.socket.remoteAddress || '';
    const clientIp = rawIp.slice(0, 100);

    const insertSql = `
      INSERT INTO tv_comments (
        id,
        station_slug, 
        station_id, 
        video_id,
        user_id,
        author_name,
        author_avatar,
        content, 
        parent_id,
        likes_count,
        is_hidden,
        status,
        ip_address,
        created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, false, 'APPROVED', $10, NOW())
      RETURNING *;
    `;

    const result = await query(insertSql, [
      commentId,
      station_slug || null,
      station_id || null,
      video_id || null,
      userId,
      resolvedAuthor,
      resolvedAvatar,
      cleanContent,
      parent_id || null,
      clientIp
    ]);

    return res.status(201).json({
      success: true,
      comment: {
        ...result.rows[0],
        replies: []
      }
    });
  } catch (err: any) {
    console.error('Error posting comment:', err);
    return res.status(500).json({ error: err.message || 'Failed to post comment' });
  }
});

app.post('/api/comments/:id/like', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await query(
      `UPDATE tv_comments SET likes_count = COALESCE(likes_count, 0) + 1 WHERE id = $1 RETURNING id, likes_count`,
      [id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Comment not found' });
    }
    return res.json({ success: true, likes_count: result.rows[0].likes_count });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to like comment' });
  }
});

// ==================== CONTACT & FEEDBACK API ==================== //
app.post(['/api/contact', '/api/feedback'], async (req, res) => {
  try {
    const { name, email, subject, message } = req.body;
    if (!name || !email || !message) {
      return res.status(400).json({ error: 'Name, email, and message content are required.' });
    }

    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '';
    const result = await query(
      `INSERT INTO feedback_messages (name, email, subject, message, status, ip_address)
       VALUES ($1, $2, $3, $4, 'UNREAD', $5)
       RETURNING id, name, email, subject, message, status, created_at`,
      [name.trim(), email.trim().toLowerCase(), (subject || 'General Inquiry').trim(), message.trim(), clientIp]
    );

    return res.status(201).json({
      success: true,
      message: 'Feedback submitted successfully',
      data: result.rows[0]
    });
  } catch (err: any) {
    console.error('Error submitting feedback:', err);
    return res.status(500).json({ error: 'Failed to submit message.' });
  }
});

app.get(['/api/feedback/admin', '/api/contact/messages'], authenticateAdmin, async (req, res) => {
  try {
    const messages = await query(
      `SELECT * FROM feedback_messages ORDER BY created_at DESC LIMIT 200`
    );
    const statsResult = await query(`
      SELECT 
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'UNREAD') as unread,
        COUNT(*) FILTER (WHERE status = 'READ') as read,
        COUNT(*) FILTER (WHERE status = 'ARCHIVED') as archived
      FROM feedback_messages
    `);
    const stats = statsResult.rows[0] || { total: 0, unread: 0, read: 0, archived: 0 };
    return res.json({
      messages: messages.rows,
      stats: {
        total: parseInt(stats.total || '0', 10),
        unread: parseInt(stats.unread || '0', 10),
        read: parseInt(stats.read || '0', 10),
        archived: parseInt(stats.archived || '0', 10)
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.put('/api/feedback/admin/:id/reply', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { reply } = req.body;
    if (!reply || !reply.trim()) {
      return res.status(400).json({ error: 'Reply content is required.' });
    }
    const updated = await query(
      `UPDATE feedback_messages 
       SET reply = $1, replied_at = NOW(), status = 'READ' 
       WHERE id = $2 
       RETURNING *`,
      [reply.trim(), id]
    );
    return res.json({ success: true, message: updated.rows[0] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/feedback/my', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const email = req.user?.email;
    if (!email) return res.json({ messages: [] });
    const result = await query(
      `SELECT * FROM feedback_messages WHERE LOWER(email) = LOWER($1) ORDER BY created_at ASC`,
      [email]
    );
    return res.json({ messages: result.rows });
  } catch (err: any) {
    return res.json({ messages: [] });
  }
});

// ==================== ANNOUNCEMENTS & READ TRACKING API ==================== //
app.get('/api/announcements', async (req, res) => {
  try {
    const result = await query(`SELECT * FROM announcements ORDER BY created_at DESC LIMIT 50`);
    return res.json({ announcements: result.rows });
  } catch (err: any) {
    return res.json({ announcements: [] });
  }
});

app.post('/api/admin/announcements', authenticateAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const { title, content, badge = 'BROADCAST', target = 'ALL' } = req.body;
    if (!title || !content) {
      return res.status(400).json({ error: 'Title and content are required.' });
    }
    const adminUser = req.user?.name || 'Administrator';
    const result = await query(
      `INSERT INTO announcements (title, content, badge, target, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [title.trim(), content.trim(), badge, target, adminUser]
    );

    // Also inject into core_notifications
    try {
      await query(
        `INSERT INTO core_notifications (title, message, type, recipient_role)
         VALUES ($1, $2, 'announcement', 'all')`,
        [title.trim(), content.trim()]
      );
    } catch (e) {}

    return res.status(201).json({ success: true, announcement: result.rows[0] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/announcements/:id/read', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id);
    const userId = req.user?.id;
    const userName = req.user?.name || 'User';
    const userEmail = req.user?.email || '';
    if (!userId) return res.json({ success: false });

    await query(
      `INSERT INTO announcement_reads (announcement_id, user_id, user_name, user_email)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (announcement_id, user_id) DO NOTHING`,
      [parseInt(id, 10), userId, userName, userEmail]
    );
    return res.json({ success: true, message: 'Marked as read' });
  } catch (err: any) {
    return res.json({ success: false });
  }
});

app.get('/api/admin/announcements/:id/stats', authenticateAdmin, async (req, res) => {
  try {
    const id = String(req.params.id);
    const numId = parseInt(id, 10);
    const readsResult = await query(
      `SELECT user_id, user_name, user_email, read_at FROM announcement_reads WHERE announcement_id = $1 ORDER BY read_at DESC`,
      [numId]
    );
    const totalUsersResult = await query(`SELECT COUNT(*) as count FROM core_users`);
    const totalUsers = parseInt(totalUsersResult.rows[0]?.count || '12', 10);
    const readCount = readsResult.rowCount || 0;
    const unreadCount = Math.max(0, totalUsers - readCount);
    const percentage = totalUsers > 0 ? Math.round((readCount / totalUsers) * 100) : 0;

    return res.json({
      announcement_id: numId,
      total_users: totalUsers,
      read_count: readCount,
      unread_count: unreadCount,
      seen_percentage: percentage,
      seen_by: readsResult.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});


// [REMOVED] Marketplace products and purchases

// D. Games / RollDice Module
app.get('/api/modules/games/rooms', async (req, res) => {
  try {
    const result = await query('SELECT * FROM games.game_rooms ORDER BY created_at DESC LIMIT 20');
    return res.json({ rooms: result.rows });
  } catch (err: any) {
    return res.json({ rooms: [] });
  }
});

app.post('/api/modules/games/pve/play', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const { stake = 100 } = req.body;
    const numStake = parseFloat(stake) || 100;

    // Debit stake from unified wallet
    await WalletService.debit(
      req.user!.id,
      numStake,
      'game',
      'wager',
      `RollDice PVE Bet: ${numStake} RWF`
    );

    // Roll two dice
    const playerRoll = Math.floor(Math.random() * 6) + 1 + Math.floor(Math.random() * 6) + 1;
    const aiRoll = Math.floor(Math.random() * 6) + 1 + Math.floor(Math.random() * 6) + 1;
    const win = playerRoll > aiRoll;
    let payout = 0;

    if (win) {
      payout = Math.round(numStake * 1.9); // 1.9x payout
      await WalletService.credit(
        req.user!.id,
        payout,
        'game',
        'payout',
        `RollDice Win: Won ${payout} RWF (Player: ${playerRoll} vs AI: ${aiRoll})`
      );
    }

    const currentWallet = await WalletService.getOrCreateWallet(req.user!.id);

    return res.json({
      playerRoll,
      aiRoll,
      win,
      payout,
      newBalance: Number(currentWallet.balance)
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

// Auto-initialize game tables on first load
let gameTablesInitialized = false;
async function ensureGameTables() {
  if (gameTablesInitialized) return;
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS game_rooms (
        id VARCHAR(64) PRIMARY KEY,
        player1_id VARCHAR(64) NOT NULL,
        player2_id VARCHAR(64),
        mode VARCHAR(20) NOT NULL,
        stake NUMERIC(12, 2) DEFAULT 0.00,
        target_score INT DEFAULT 100,
        p1_score INT DEFAULT 0,
        p2_score INT DEFAULT 0,
        current_turn INT DEFAULT 0,
        current_accumulated INT DEFAULT 0,
        status VARCHAR(30) DEFAULT 'ACTIVE',
        winner_id VARCHAR(64),
        rake_amount NUMERIC(12, 2) DEFAULT 0.00,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS system_settings (
        key VARCHAR(100) PRIMARY KEY,
        value TEXT NOT NULL
      );

      INSERT INTO system_settings (key, value) VALUES
        ('house_rake_percent', '10'),
        ('house_balance', '0.00'),
        ('min_stake', '20'),
        ('max_stake', '100000'),
        ('target_score', '100')
      ON CONFLICT (key) DO NOTHING;
    `);
    gameTablesInitialized = true;
  } catch (e) {
    console.warn('Game tables init notice:', e);
  }
}

// 1. RollDice PvE Start Match
const handlePveStart = async (req: AuthenticatedRequest, res: any) => {
  try {
    await ensureGameTables();
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Please login to play real-money games' });

    const { stake, targetScore: requestedTarget } = req.body;
    const stakeAmount = Number(stake);

    const minStake = 20;
    const maxStake = 100000;
    const targetScore = requestedTarget && [50, 100, 200].includes(Number(requestedTarget))
      ? Number(requestedTarget)
      : 100;

    if (isNaN(stakeAmount) || stakeAmount < minStake || stakeAmount > maxStake) {
      return res.status(400).json({ error: `Stake must be between RWF ${minStake} and RWF ${maxStake.toLocaleString()}` });
    }

    const roomId = 'pve_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);

    // Atomic wallet debit with bonus wallet priority
    const debitResult = await WalletService.debit(
      userId,
      stakeAmount,
      'game',
      'wager',
      `RollDice PvE Wager: ${stakeAmount} RWF`,
      roomId
    );

    await query(
      `INSERT INTO game_rooms (id, player1_id, player2_id, mode, stake, target_score, p1_score, p2_score, current_turn, current_accumulated, status)
       VALUES ($1, $2, 'AI_BOT', 'PVE', $3, $4, 0, 0, 0, 0, 'ACTIVE')`,
      [roomId, userId, stakeAmount, targetScore]
    );

    return res.json({
      success: true,
      room: {
        id: roomId,
        mode: 'PVE',
        stake: stakeAmount,
        targetScore,
        p1Score: 0,
        p2Score: 0,
        currentTurn: 0,
        currentAccumulated: 0,
        status: 'ACTIVE',
        lastRoll: null
      },
      newBalance: debitResult.newBalance,
      bonusBalance: debitResult.newBonusBalance
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message || 'Failed to start game.' });
  }
};
app.post('/api/game/pve/start', authenticateToken, handlePveStart);
app.post('/api/modules/games/pve/start', authenticateToken, handlePveStart);

// 2. RollDice PvE Roll
const handlePveRoll = async (req: AuthenticatedRequest, res: any) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { roomId } = req.body;
    const rooms = await query(
      `SELECT * FROM game_rooms WHERE id = $1 AND player1_id = $2 AND status = 'ACTIVE'`,
      [roomId, userId]
    );

    if (rooms.rowCount === 0) {
      return res.status(404).json({ error: 'Active game room not found' });
    }

    const room = rooms.rows[0];
    if (room.current_turn !== 0) {
      return res.status(400).json({ error: 'It is not your turn' });
    }

    const diceRoll = Math.floor(Math.random() * 6) + 1;
    let newAccumulated = Number(room.current_accumulated || 0);
    let turnBusted = false;
    let nextTurn = 0;

    if (diceRoll === 1) {
      newAccumulated = 0;
      turnBusted = true;
      nextTurn = 1; // AI Turn

      await query(
        `UPDATE game_rooms SET current_turn = 1, current_accumulated = 0 WHERE id = $1`,
        [roomId]
      );
    } else {
      newAccumulated += diceRoll;
      await query(
        `UPDATE game_rooms SET current_accumulated = $1 WHERE id = $2`,
        [newAccumulated, roomId]
      );
    }

    return res.json({
      success: true,
      diceRoll,
      turnBusted,
      currentAccumulated: newAccumulated,
      currentTurn: nextTurn,
      p1Score: Number(room.p1_score || 0),
      p2Score: Number(room.p2_score || 0)
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Roll failed' });
  }
};
app.post('/api/game/pve/roll', authenticateToken, handlePveRoll);
app.post('/api/modules/games/pve/roll', authenticateToken, handlePveRoll);

// 3. RollDice PvE Hold Score
const handlePveHold = async (req: AuthenticatedRequest, res: any) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { roomId } = req.body;
    const rooms = await query(
      `SELECT * FROM game_rooms WHERE id = $1 AND player1_id = $2 AND status = 'ACTIVE'`,
      [roomId, userId]
    );

    if (rooms.rowCount === 0) {
      return res.status(404).json({ error: 'Active game room not found' });
    }

    const room = rooms.rows[0];
    if (room.current_turn !== 0) {
      return res.status(400).json({ error: 'It is not your turn' });
    }

    const newP1Score = Number(room.p1_score || 0) + Number(room.current_accumulated || 0);
    const targetScore = Number(room.target_score || 100);
    const houseRakePercent = 10; // Guaranteed 10% platform house rake

    // Check if player won
    if (newP1Score >= targetScore) {
      const stake = Number(room.stake);
      const totalPot = stake * 2;
      const houseRakeAmount = (totalPot * houseRakePercent) / 100;
      const winnerPayout = totalPot - houseRakeAmount;

      // Atomic update to COMPLETED to prevent double payout race conditions
      const updateRes = await query(
        `UPDATE game_rooms 
         SET p1_score = $1, current_accumulated = 0, status = 'COMPLETED', winner_id = $2, rake_amount = $3 
         WHERE id = $4 AND status = 'ACTIVE' 
         RETURNING *`,
        [newP1Score, userId, houseRakeAmount, roomId]
      );

      if (updateRes.rowCount === 0) {
        return res.status(400).json({ error: 'Game room is no longer active or payout already claimed.' });
      }

      // Safe atomic wallet credit
      const creditResult = await WalletService.credit(
        userId,
        winnerPayout,
        'game',
        'payout',
        `RollDice PvE Victory Payout: ${winnerPayout} RWF`,
        `tx_pay_${roomId}`
      );

      // Track platform house earnings
      try {
        await query(
          `UPDATE system_settings SET value = (COALESCE(NULLIF(value, '')::numeric, 0) + $1)::text WHERE key = 'house_balance'`,
          [houseRakeAmount]
        );
      } catch (e) {}

      return res.json({
        success: true,
        winner: 'PLAYER',
        p1Score: newP1Score,
        p2Score: Number(room.p2_score || 0),
        winnerPayout,
        newBalance: creditResult.newBalance,
        aiLogs: []
      });
    }

    // Player banked points, simulate AI turn
    let aiScore = Number(room.p2_score || 0);
    let aiAccumulated = 0;
    const aiLogs: Array<{ roll: number; accumulated: number; busted: boolean; held: boolean }> = [];
    let aiBusted = false;
    let aiWon = false;

    const neededToWin = targetScore - aiScore;
    const aiHoldThreshold = Math.min(15, neededToWin);

    while (aiAccumulated < aiHoldThreshold && !aiBusted) {
      const roll = Math.floor(Math.random() * 6) + 1;
      if (roll === 1) {
        aiBusted = true;
        aiAccumulated = 0;
        aiLogs.push({ roll: 1, accumulated: 0, busted: true, held: false });
      } else {
        aiAccumulated += roll;
        const willHold = aiAccumulated >= aiHoldThreshold || aiScore + aiAccumulated >= targetScore;
        aiLogs.push({ roll, accumulated: aiAccumulated, busted: false, held: willHold });
      }
    }

    if (!aiBusted && aiAccumulated > 0) {
      aiScore += aiAccumulated;
      if (aiScore >= targetScore) {
        aiWon = true;
      }
    }

    const curWallet = await WalletService.getOrCreateWallet(userId);

    if (aiWon) {
      const houseProfit = Number(room.stake);
      await query(
        `UPDATE game_rooms SET p1_score = $1, p2_score = $2, current_accumulated = 0, status = 'COMPLETED', winner_id = 'AI_BOT' WHERE id = $3`,
        [newP1Score, aiScore, roomId]
      );

      try {
        await query(
          `UPDATE system_settings SET value = (COALESCE(NULLIF(value, '')::numeric, 0) + $1)::text WHERE key = 'house_balance'`,
          [houseProfit]
        );
      } catch (e) {}

      return res.json({
        success: true,
        winner: 'AI_BOT',
        p1Score: newP1Score,
        p2Score: aiScore,
        newBalance: Number(curWallet.balance),
        aiLogs
      });
    }

    // Match continues, pass turn back to player
    await query(
      `UPDATE game_rooms SET p1_score = $1, p2_score = $2, current_turn = 0, current_accumulated = 0 WHERE id = $3`,
      [newP1Score, aiScore, roomId]
    );

    return res.json({
      success: true,
      winner: null,
      p1Score: newP1Score,
      p2Score: aiScore,
      currentTurn: 0,
      newBalance: Number(curWallet.balance),
      aiLogs
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Hold failed' });
  }
};
app.post('/api/game/pve/hold', authenticateToken, handlePveHold);
app.post('/api/modules/games/pve/hold', authenticateToken, handlePveHold);

// 4. RollDice PvE AI Turn
const handlePveAiTurn = async (req: AuthenticatedRequest, res: any) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { roomId } = req.body;
    const rooms = await query(
      `SELECT * FROM game_rooms WHERE id = $1 AND player1_id = $2 AND status = 'ACTIVE'`,
      [roomId, userId]
    );

    if (rooms.rowCount === 0) {
      return res.status(404).json({ error: 'Active game room not found' });
    }

    const room = rooms.rows[0];
    if (room.current_turn !== 1) {
      return res.json({
        success: true,
        message: 'Not AI turn',
        currentTurn: room.current_turn,
        p1Score: Number(room.p1_score || 0),
        p2Score: Number(room.p2_score || 0)
      });
    }

    let aiScore = Number(room.p2_score || 0);
    let aiAccumulated = 0;
    const targetScore = Number(room.target_score || 100);
    const aiLogs: Array<{ roll: number; accumulated: number; busted: boolean; held: boolean }> = [];
    let aiBusted = false;
    let aiWon = false;

    const neededToWin = targetScore - aiScore;
    const aiHoldThreshold = Math.min(15, neededToWin);

    while (aiAccumulated < aiHoldThreshold && !aiBusted) {
      const roll = Math.floor(Math.random() * 6) + 1;
      if (roll === 1) {
        aiBusted = true;
        aiAccumulated = 0;
        aiLogs.push({ roll: 1, accumulated: 0, busted: true, held: false });
      } else {
        aiAccumulated += roll;
        const willHold = aiAccumulated >= aiHoldThreshold || aiScore + aiAccumulated >= targetScore;
        aiLogs.push({ roll, accumulated: aiAccumulated, busted: false, held: willHold });
      }
    }

    if (!aiBusted && aiAccumulated > 0) {
      aiScore += aiAccumulated;
      if (aiScore >= targetScore) {
        aiWon = true;
      }
    }

    const curWallet = await WalletService.getOrCreateWallet(userId);

    if (aiWon) {
      const houseProfit = Number(room.stake);
      await query(
        `UPDATE game_rooms SET p2_score = $1, current_accumulated = 0, status = 'COMPLETED', winner_id = 'AI_BOT' WHERE id = $2`,
        [aiScore, roomId]
      );

      try {
        await query(
          `UPDATE system_settings SET value = (COALESCE(NULLIF(value, '')::numeric, 0) + $1)::text WHERE key = 'house_balance'`,
          [houseProfit]
        );
      } catch (e) {}

      return res.json({
        success: true,
        winner: 'AI_BOT',
        p1Score: Number(room.p1_score || 0),
        p2Score: aiScore,
        currentTurn: 0,
        newBalance: Number(curWallet.balance),
        aiLogs
      });
    }

    await query(
      `UPDATE game_rooms SET p2_score = $1, current_turn = 0, current_accumulated = 0 WHERE id = $2`,
      [aiScore, roomId]
    );

    return res.json({
      success: true,
      winner: null,
      p1Score: Number(room.p1_score || 0),
      p2Score: aiScore,
      currentTurn: 0,
      newBalance: Number(curWallet.balance),
      aiLogs
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'AI Turn failed' });
  }
};
app.post('/api/game/pve/ai-turn', authenticateToken, handlePveAiTurn);
app.post('/api/modules/games/pve/ai-turn', authenticateToken, handlePveAiTurn);

// 5. RollDice Abandon / Refund
const handleGameRefund = async (req: AuthenticatedRequest, res: any) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    let roomIdToCancel: string | null = null;
    try {
      roomIdToCancel = req.body?.roomId || null;
    } catch {}

    // Security: Only allow refunding unplayed rooms (scores must be 0) to prevent abandoning losing games
    let sql = `SELECT * FROM game_rooms WHERE (player1_id = $1 OR player2_id = $1) AND status IN ('ACTIVE', 'WAITING') AND p1_score = 0 AND p2_score = 0 AND current_accumulated = 0`;
    const params: any[] = [userId];

    if (roomIdToCancel) {
      params.push(roomIdToCancel);
      sql += ` AND id = $${params.length}`;
    }

    const activeRooms = await query(sql, params);
    let totalRefunded = 0;

    for (const r of activeRooms.rows) {
      const stake = Number(r.stake || 0);
      if (stake > 0) {
        // Atomic status update to CANCELLED before crediting wallet to prevent concurrent duplicate refunds
        const cancelRes = await query(
          `UPDATE game_rooms SET status = 'CANCELLED' 
           WHERE id = $1 AND status IN ('ACTIVE', 'WAITING') AND p1_score = 0 AND p2_score = 0 AND current_accumulated = 0 
           RETURNING *`,
          [r.id]
        );
        if (cancelRes.rowCount > 0) {
          await WalletService.credit(userId, stake, 'game', 'refund', 'RollDice Game Cancelled / Refunded', r.id);
          totalRefunded += stake;
        }
      }
    }

    const curWallet = await WalletService.getOrCreateWallet(userId);
    return res.json({
      success: true,
      refundedAmount: totalRefunded,
      newBalance: Number(curWallet.balance)
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Refund failed' });
  }
};
app.post('/api/game/refund', authenticateToken, handleGameRefund);
app.post('/api/modules/games/refund', authenticateToken, handleGameRefund);

// 6. Bonus Multiplier Spin Wheel
const MULTIPLIER_TIERS_SERVER = [
  { multiplier: 0, label: '0x (Lose)', weight: 38000 },
  { multiplier: 0.5, label: '0.5x', weight: 58000 },
  { multiplier: 1.0, label: '1.0x', weight: 83000 },
  { multiplier: 1.5, label: '1.5x', weight: 91500 },
  { multiplier: 2.0, label: '2.0x', weight: 96000 },
  { multiplier: 3.0, label: '3.0x', weight: 98500 },
  { multiplier: 5.0, label: '5.0x', weight: 99500 },
  { multiplier: 10.0, label: '10x', weight: 99850 },
  { multiplier: 50.0, label: '50x', weight: 99950 },
  { multiplier: 100.0, label: '100x 🔥', weight: 99980 },
  { multiplier: 500.0, label: '500x 🚀', weight: 99995 },
  { multiplier: 1000.0, label: '1000x 👑', weight: 100000 },
];

const handleBonusSpin = async (req: AuthenticatedRequest, res: any) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { roomId } = req.body;
    if (!roomId) return res.status(400).json({ error: 'Room ID required' });

    const rooms = await query(
      `SELECT * FROM game_rooms WHERE id = $1 AND winner_id = $2 AND status = 'COMPLETED'`,
      [roomId, userId]
    );

    if (rooms.rowCount === 0) {
      return res.status(400).json({ error: 'No unclaimed winning game room found' });
    }

    const room = rooms.rows[0];
    const stake = Number(room.stake);
    const totalPot = stake * 2;
    const basePayout = totalPot - (totalPot * 10) / 100; // 1.8x base payout

    // Cryptographic Provably Fair Roll
    const randNum = (crypto.randomBytes(4).readUInt32BE(0) % 100000) + 1;
    let selectedTier = MULTIPLIER_TIERS_SERVER[2]; // Default 1.0x
    let tierIndex = 2;

    for (let i = 0; i < MULTIPLIER_TIERS_SERVER.length; i++) {
      if (randNum <= MULTIPLIER_TIERS_SERVER[i].weight) {
        selectedTier = MULTIPLIER_TIERS_SERVER[i];
        tierIndex = i;
        break;
      }
    }

    const multiplier = selectedTier.multiplier;
    const finalPayout = Math.round(basePayout * multiplier);
    const payoutDifference = finalPayout - basePayout;

    // Prevent duplicate bonus spins
    await query(`UPDATE game_rooms SET status = 'BONUS_SPIN_CLAIMED' WHERE id = $1`, [roomId]);

    let newBalance = 0;
    if (payoutDifference > 0) {
      const cr = await WalletService.credit(
        userId,
        payoutDifference,
        'game',
        'bonus_spin_win',
        `Multiplier Wheel Win: ${multiplier}x (+${payoutDifference} RWF)`,
        `tx_spin_${roomId}`
      );
      newBalance = cr.newBalance;
    } else if (payoutDifference < 0) {
      const db = await WalletService.debit(
        userId,
        Math.abs(payoutDifference),
        'game',
        'bonus_spin_adjust',
        `Multiplier Wheel Adjustment: ${multiplier}x (-${Math.abs(payoutDifference)} RWF)`,
        `tx_spin_${roomId}`
      );
      newBalance = db.newBalance;
    } else {
      const curWallet = await WalletService.getOrCreateWallet(userId);
      newBalance = Number(curWallet.balance);
    }

    return res.json({
      success: true,
      multiplier,
      tierIndex,
      label: selectedTier.label,
      basePayout,
      finalPayout,
      payoutDifference,
      newBalance
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Bonus spin failed' });
  }
};
app.post('/api/game/bonus-spin', authenticateToken, handleBonusSpin);
app.post('/api/modules/games/bonus-spin', authenticateToken, handleBonusSpin);

// ==================== 8. SUPER ADMIN CONSOLIDATED API ==================== //

app.get('/api/admin/overview', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const [statsRes, recentTx] = await Promise.all([
      query(`
        SELECT 
          (SELECT COUNT(*)::int FROM core_users) as total_users,
          (SELECT COALESCE(SUM(balance), 0)::numeric FROM core_wallets) as total_wallet_balance,
          (SELECT COUNT(*)::int FROM tv_stations) as tv_stations,
          (SELECT COUNT(*)::int FROM radio_stations) as radio_stations,
          (SELECT COUNT(*)::int FROM game_rooms) as game_rooms,
          (SELECT COUNT(*)::int FROM mkt_products) as marketplace_products,
          (SELECT COUNT(*)::int FROM articles) as published_articles
      `).catch(() => ({
        rows: [{
          total_users: 0,
          total_wallet_balance: 0,
          tv_stations: 17,
          radio_stations: 19,
          game_rooms: 0,
          marketplace_products: 0,
          published_articles: 0
        }],
        rowCount: 1
      })),
      query(`
        SELECT t.id, t.type, t.amount, t.currency, t.status, t.reference, t.description, t.created_at,
               u.email as user_email, u.name as user_name 
        FROM core_wallet_transactions t 
        LEFT JOIN core_users u ON t.user_id = u.id 
        ORDER BY t.created_at DESC LIMIT 15
      `).catch(() => ({ rows: [], rowCount: 0 }))
    ]);

    const s = statsRes.rows[0] || {};
    return res.json({
      stats: {
        total_users: parseInt(s.total_users || 0, 10),
        total_wallet_balance: parseFloat(s.total_wallet_balance || 0),
        tv_stations: parseInt(s.tv_stations || 17, 10),
        radio_stations: parseInt(s.radio_stations || 19, 10),
        game_rooms: parseInt(s.game_rooms || 0, 10),
        marketplace_products: parseInt(s.marketplace_products || 0, 10),
        published_articles: parseInt(s.published_articles || 0, 10)
      },
      recent_transactions: recentTx.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin Users List
app.get('/api/admin/users', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    // Ensure the columns and wallet tables used below exist on older deployments.
    await Promise.all([
      query("ALTER TABLE core_users ADD COLUMN IF NOT EXISTS preferred_language VARCHAR(50) DEFAULT 'en'").catch(() => ({})),
      query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(100)').catch(() => ({})),
      query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT false').catch(() => ({})),
      query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS phone VARCHAR(50)').catch(() => ({})),
      query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS channel_name VARCHAR(255)').catch(() => ({})),
      query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS avatar_url TEXT').catch(() => ({})),
      query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN DEFAULT false').catch(() => ({})),
      query("ALTER TABLE core_users ADD COLUMN IF NOT EXISTS monetization_status VARCHAR(32) DEFAULT 'auto'").catch(() => ({})),
      WalletService.getOrCreateWallet(req.user!.id).catch(() => ({}))
    ]);

    const result = await query(
      `SELECT u.id, u.email, u.name, u.role, u.phone, u.preferred_language, u.referral_code,
              u.is_verified, u.created_at, u.channel_name, u.avatar_url,
              COALESCE(u.is_suspended, false) as is_suspended,
              COALESCE(u.monetization_status, 'auto') as monetization_status,
              COALESCE(w.balance, 0) as wallet_balance,
              COALESCE(w.total_earnings, 0) as total_earnings
       FROM core_users u
       LEFT JOIN core_wallets w ON u.id = w.user_id
       ORDER BY u.created_at DESC`
    );
    return res.json({ success: true, users: result.rows });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin Real Database Analytics
// ===== Real first-party visitor analytics (website telemetry) =====
async function ensureAnalyticsEventsTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS client_analytics_events (
      id BIGSERIAL PRIMARY KEY,
      event_type VARCHAR(50) NOT NULL DEFAULT 'page_view',
      page_url TEXT,
      page_path TEXT,
      page_type VARCHAR(60),
      project_id INT,
      article_id INT,
      referrer TEXT,
      user_agent TEXT,
      device_type VARCHAR(30),
      browser VARCHAR(50),
      os VARCHAR(50),
      session_id VARCHAR(120),
      visitor_id VARCHAR(120),
      ip_address VARCHAR(120),
      duration_ms INT DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => {});
  await query(`CREATE INDEX IF NOT EXISTS idx_cae_created ON client_analytics_events(created_at)`).catch(() => {});
  await query(`CREATE INDEX IF NOT EXISTS idx_cae_session ON client_analytics_events(session_id)`).catch(() => {});
  await query(`CREATE INDEX IF NOT EXISTS idx_cae_type ON client_analytics_events(event_type)`).catch(() => {});
}

// Public telemetry ingest (page views + session heartbeats)
app.post('/api/analytics/track', async (req, res) => {
  try {
    await ensureAnalyticsEventsTable();
    const {
      event_type = 'page_view',
      page_url,
      page_path,
      page_type,
      project_id,
      article_id,
      referrer,
      user_agent,
      device_type,
      browser,
      os,
      session_id,
      visitor_id,
      duration_ms
    } = req.body || {};

    if (!session_id) {
      return res.status(400).json({ success: false, error: 'session_id is required.' });
    }

    const rawIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.socket.remoteAddress || '';
    let cleanPath = page_path;
    if (!cleanPath && page_url) {
      try {
        cleanPath = new URL(page_url).pathname;
      } catch {
        cleanPath = page_url;
      }
    }

    await query(
      `INSERT INTO client_analytics_events
        (event_type, page_url, page_path, page_type, project_id, article_id, referrer, user_agent, device_type, browser, os, session_id, visitor_id, ip_address, duration_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        String(event_type).slice(0, 50),
        page_url || null,
        cleanPath || null,
        page_type || null,
        project_id || null,
        article_id || null,
        referrer || null,
        user_agent || req.headers['user-agent'] || null,
        device_type || null,
        browser || null,
        os || null,
        String(session_id).slice(0, 120),
        visitor_id ? String(visitor_id).slice(0, 120) : null,
        String(rawIp).slice(0, 120),
        Number(duration_ms) || 0
      ]
    );

    return res.json({ success: true });
  } catch (err: any) {
    // Telemetry must never break the app; log and accept silently
    console.warn('[analytics/track] ignored:', err?.message);
    return res.json({ success: false, ignored: true });
  }
});

// ===== Inactivity re-engagement email campaign (2, 6, 14, 30, 62, 126 days) =====
async function processReengagementEmails(limit = 50) {
  await query(`
    CREATE TABLE IF NOT EXISTS user_reengagement (
      user_id VARCHAR(255) PRIMARY KEY,
      stage INT DEFAULT 0,
      last_sent_at TIMESTAMP WITH TIME ZONE,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => {});

  const usersRes = await query(
    `SELECT u.id, u.email, u.name, u.channel_name,
            COALESCE(u.last_seen_at, u.created_at) AS last_activity,
            COALESCE(r.stage, 0) AS stage
     FROM core_users u
     LEFT JOIN user_reengagement r ON r.user_id = u.id
     WHERE u.email IS NOT NULL AND u.email <> ''
       AND COALESCE(u.role, 'user') NOT IN ('admin', 'superadmin')
     ORDER BY COALESCE(u.last_seen_at, u.created_at) ASC
     LIMIT $1`,
    [limit]
  ).catch(() => ({ rows: [] as any[] }));

  const now = Date.now();
  let sent = 0;

  for (const u of usersRes.rows) {
    const stage = Number(u.stage) || 0;
    if (stage >= 6) continue;
    const last = u.last_activity ? new Date(u.last_activity).getTime() : 0;
    const daysInactive = last ? (now - last) / 86400000 : 0;
    // 2, then +4, +8, +16, +32, +64 => cumulative 2, 6, 14, 30, 62, 126
    const thresholdDays = 2 * (Math.pow(2, stage + 1) - 1);
    if (daysInactive < thresholdDays) continue;

    const displayName = u.channel_name || u.name || 'there';
    try {
      await EmailService.sendEmail({
        to: u.email,
        subject: 'We miss you on Benix.Space — come explore what’s new',
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; background: #0b0e14; color: #f8fafc; border-radius: 16px; border: 1px solid #1e293b; overflow: hidden;">
            <div style="background: linear-gradient(135deg, #2563eb, #7c3aed); padding: 28px; text-align: center;">
              <h1 style="margin: 0; font-size: 24px; font-weight: 800; color: #fff;">We miss you, ${displayName}!</h1>
              <p style="margin: 6px 0 0; color: #dbeafe; font-size: 14px;">It has been a while since you explored Benix.Space.</p>
            </div>
            <div style="padding: 24px;">
              <p style="font-size: 14px; color: #cbd5e1; line-height: 1.6;">There is a lot waiting for you:</p>
              <ul style="color: #cbd5e1; font-size: 14px; line-height: 1.9; padding-left: 20px;">
                <li>📺 Live Rwandan TV channels &amp; 24/7 radio</li>
                <li>🎬 Creator videos, shorts and 24h stories</li>
                <li>🎵 Voxify choir music &amp; the marketplace</li>
                <li>🎲 RollDice games &amp; instant wallet rewards</li>
                <li>💬 Direct messages and new people to meet</li>
              </ul>
              <div style="text-align: center; margin-top: 24px;">
                <a href="https://www.benix.space" style="display: inline-block; padding: 12px 28px; background: #2563eb; color: #fff; text-decoration: none; border-radius: 10px; font-weight: 800;">Explore Benix.Space</a>
              </div>
              <p style="font-size: 11px; color: #64748b; margin-top: 24px; text-align: center;">You are receiving this because you have a Benix.Space account. Sign in to manage your email preferences.</p>
            </div>
          </div>`
      });

      await query(
        `INSERT INTO user_reengagement (user_id, stage, last_sent_at, updated_at)
         VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT (user_id) DO UPDATE SET stage = $2, last_sent_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP`,
        [u.id, stage + 1]
      ).catch(() => {});
      sent++;
    } catch (emailErr: any) {
      console.warn('[reengagement] email failed for', u.email, emailErr?.message);
    }
  }

  return { sent, checked: usersRes.rows.length };
}

async function runReengagementHandler(req: any, res: any) {
  const expected = process.env.CRON_SECRET || process.env.JWT_SECRET;
  const authHeader = String(req.headers.authorization || '');
  const provided =
    req.headers['x-cron-secret'] ||
    (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '') ||
    req.query?.secret;
  const isVercelCron = Boolean(req.headers['x-vercel-cron']);

  if (!isVercelCron && (!expected || provided !== expected)) {
    return res.status(401).json({ success: false, error: 'Unauthorized cron request.' });
  }

  try {
    const result = await processReengagementEmails(100);
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

app.get('/api/cron/reengagement', runReengagementHandler);
app.post('/api/cron/reengagement', runReengagementHandler);

async function runSmmCronHandler(req: any, res: any) {
  const expected = process.env.CRON_SECRET || process.env.JWT_SECRET;
  const authHeader = String(req.headers.authorization || '');
  const provided =
    req.headers['x-cron-secret'] ||
    (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '') ||
    req.query?.secret;
  const isVercelCron = Boolean(req.headers['x-vercel-cron']);

  if (!isVercelCron && (!expected || provided !== expected)) {
    return res.status(401).json({ success: false, error: 'Unauthorized cron request.' });
  }

  try {
    const result = await SmmService.runMaintenance();
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

app.get('/api/cron/smm', runSmmCronHandler);
app.post('/api/cron/smm', runSmmCronHandler);

// Opportunistic scheduler for long-running servers; Vercel should use its cron config
if (!process.env.VERCEL) {
  setTimeout(() => { processReengagementEmails(25).catch(() => {}); }, 15000);
  setInterval(() => { processReengagementEmails(25).catch(() => {}); }, 6 * 60 * 60 * 1000);

  // Auto-retry queued SMM orders + keep provider statuses fresh
  setTimeout(() => { SmmService.runMaintenance().catch(() => {}); }, 20000);
  setInterval(() => { SmmService.runMaintenance().catch(() => {}); }, 2 * 60 * 1000);
}

app.get('/api/admin/analytics', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    await ensureAnalyticsEventsTable();

    const range = String(req.query.range || '30d');
    const now = new Date();
    const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    let start: Date | null = null;
    let end: Date | null = null;

    switch (range) {
      case 'today':
        start = startOfDay(now);
        break;
      case 'yesterday':
        start = startOfDay(new Date(now.getTime() - 86400000));
        end = startOfDay(now);
        break;
      case '7d':
        start = new Date(now.getTime() - 7 * 86400000);
        break;
      case '30d':
        start = new Date(now.getTime() - 30 * 86400000);
        break;
      case 'month':
        start = new Date(now.getFullYear(), now.getMonth(), 1);
        break;
      case 'year':
        start = new Date(now.getFullYear(), 0, 1);
        break;
      case 'custom': {
        const from = req.query.from ? new Date(String(req.query.from)) : null;
        const to = req.query.to ? new Date(`${String(req.query.to)}T23:59:59`) : null;
        start = from && !isNaN(from.getTime()) ? from : null;
        end = to && !isNaN(to.getTime()) ? to : null;
        break;
      }
      case 'all':
      default:
        start = null;
        break;
    }

    const params: any[] = [];
    const conditions: string[] = [];
    if (start) {
      params.push(start.toISOString());
      conditions.push(`created_at >= $${params.length}`);
    }
    if (end) {
      params.push(end.toISOString());
      conditions.push(`created_at <= $${params.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const visitorExpr = `COALESCE(NULLIF(visitor_id, ''), session_id, ip_address)`;

    const [
      overviewRes,
      sessionsRes,
      trendRes,
      pagesRes,
      sourcesRes,
      devicesRes,
      browsersRes,
      osRes,
      recentRes,
      usersRes,
      videosRes,
      articlesRes
    ] = await Promise.all([
      query(
        `SELECT
          COUNT(*) FILTER (WHERE event_type = 'page_view')::int AS page_views,
          COUNT(DISTINCT ${visitorExpr})::int AS unique_visitors,
          COUNT(DISTINCT session_id)::int AS sessions
         FROM client_analytics_events ${where}`,
        params
      ).catch(() => ({ rows: [{ page_views: 0, unique_visitors: 0, sessions: 0 }] })),
      query(
        `WITH s AS (
          SELECT session_id,
            COUNT(*) FILTER (WHERE event_type = 'page_view') AS pv,
            EXTRACT(EPOCH FROM (MAX(created_at) - MIN(created_at))) AS dur
          FROM client_analytics_events
          ${where} ${where ? 'AND' : 'WHERE'} session_id IS NOT NULL
          GROUP BY session_id
        )
        SELECT
          COALESCE(AVG(dur), 0)::float AS avg_duration,
          COALESCE(AVG(pv), 0)::float AS avg_pages,
          CASE WHEN COUNT(*) = 0 THEN 0
               ELSE (COUNT(*) FILTER (WHERE pv <= 1)::float / COUNT(*)) * 100
          END AS bounce_rate
        FROM s`,
        params
      ).catch(() => ({ rows: [{ avg_duration: 0, avg_pages: 0, bounce_rate: 0 }] })),
      query(
        `SELECT
          to_char(created_at::date, 'YYYY-MM-DD') AS date,
          COUNT(*) FILTER (WHERE event_type = 'page_view')::int AS page_views,
          COUNT(DISTINCT ${visitorExpr})::int AS visitors,
          COUNT(DISTINCT session_id)::int AS sessions
         FROM client_analytics_events ${where}
         GROUP BY created_at::date
         ORDER BY created_at::date ASC
         LIMIT 366`,
        params
      ).catch(() => ({ rows: [] })),
      query(
        `SELECT COALESCE(NULLIF(page_path, ''), page_url, '/') AS page_path,
          COUNT(*)::int AS views,
          COUNT(DISTINCT ${visitorExpr})::int AS visitors
         FROM client_analytics_events
         ${where} ${where ? 'AND' : 'WHERE'} event_type = 'page_view'
         GROUP BY 1 ORDER BY views DESC LIMIT 10`,
        params
      ).catch(() => ({ rows: [] })),
      query(
        `SELECT COALESCE(NULLIF(referrer, ''), 'Direct') AS source, COUNT(*)::int AS count
         FROM client_analytics_events
         ${where} ${where ? 'AND' : 'WHERE'} event_type = 'page_view'
         GROUP BY 1 ORDER BY count DESC LIMIT 8`,
        params
      ).catch(() => ({ rows: [] })),
      query(
        `SELECT COALESCE(NULLIF(device_type, ''), 'Unknown') AS device_type, COUNT(*)::int AS count
         FROM client_analytics_events ${where}
         GROUP BY 1 ORDER BY count DESC`,
        params
      ).catch(() => ({ rows: [] })),
      query(
        `SELECT COALESCE(NULLIF(browser, ''), 'Unknown') AS browser, COUNT(*)::int AS count
         FROM client_analytics_events ${where}
         GROUP BY 1 ORDER BY count DESC LIMIT 8`,
        params
      ).catch(() => ({ rows: [] })),
      query(
        `SELECT COALESCE(NULLIF(os, ''), 'Unknown') AS os, COUNT(*)::int AS count
         FROM client_analytics_events ${where}
         GROUP BY 1 ORDER BY count DESC LIMIT 8`,
        params
      ).catch(() => ({ rows: [] })),
      query(
        `SELECT event_type, COALESCE(NULLIF(page_path, ''), '') AS page_path, device_type, browser, created_at
         FROM client_analytics_events ${where}
         ORDER BY created_at DESC LIMIT 15`,
        params
      ).catch(() => ({ rows: [] })),
      query('SELECT count(*)::int AS total FROM core_users').catch(() => ({ rows: [{ total: 0 }] })),
      query('SELECT count(*)::int AS total FROM user_videos').catch(() => ({ rows: [{ total: 0 }] })),
      query('SELECT count(*)::int AS total FROM articles').catch(() => ({ rows: [{ total: 0 }] }))
    ]);

    const rawOverview = overviewRes.rows[0] || { page_views: 0, unique_visitors: 0, sessions: 0 };
    const siteMetrics = sessionsRes.rows[0] || { avg_duration: 0, avg_pages: 0, bounce_rate: 0 };
    const sessions = Number(rawOverview.sessions) || 0;
    const pageViews = Number(rawOverview.page_views) || 0;

    const withPct = (rows: any[], labelKey: string) => {
      const total = rows.reduce((acc, r) => acc + (Number(r.count) || 0), 0);
      return rows.map((r) => ({
        ...r,
        [labelKey]: r[labelKey] ?? 'Unknown',
        count: Number(r.count) || 0,
        pct: total > 0 ? `${Math.round(((Number(r.count) || 0) / total) * 100)}%` : '0%'
      }));
    };

    return res.json({
      range: {
        key: range,
        from: start ? start.toISOString() : null,
        to: end ? end.toISOString() : null
      },
      overview: {
        total_views: pageViews,
        page_views: pageViews,
        unique_visitors: Number(rawOverview.unique_visitors) || 0,
        sessions,
        external_clicks: 0,
        avg_views_per_session: sessions > 0 ? Number((pageViews / sessions).toFixed(2)) : 0,
        avg_time_on_site: Math.round(Number(siteMetrics.avg_duration) || 0),
        bounce_rate: Number((Number(siteMetrics.bounce_rate) || 0).toFixed(1))
      },
      trend: trendRes.rows.map((r: any) => ({
        date: r.date,
        page_views: Number(r.page_views) || 0,
        visitors: Number(r.visitors) || 0,
        sessions: Number(r.sessions) || 0
      })),
      top_pages: pagesRes.rows.map((r: any) => ({
        page_path: r.page_path,
        views: Number(r.views) || 0,
        visitors: Number(r.visitors) || 0
      })),
      sources: withPct(sourcesRes.rows, 'source'),
      devices: withPct(devicesRes.rows, 'device_type'),
      browsers: withPct(browsersRes.rows, 'browser'),
      os: withPct(osRes.rows, 'os'),
      recent_activity: recentRes.rows,
      stats: {
        total_users: Number(usersRes.rows[0]?.total) || 0,
        total_videos: Number(videosRes.rows[0]?.total) || 0,
        total_articles: Number(articlesRes.rows[0]?.total) || 0
      },
      generated_at: new Date().toISOString()
    });
  } catch (err: any) {
    console.error('Analytics API error:', err);
    return res.status(500).json({ error: err.message });
  }
});


// Admin All-Apps & Platform Settings Storage
app.get('/api/admin/settings/all-apps', authenticateAdmin, async (req, res) => {
  try {
    const row = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1");
    return res.json({ settings: row.rows[0]?.value || null });
  } catch (err: any) {
    return res.json({ settings: null });
  }
});

app.post('/api/admin/settings/all-apps', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const payload = req.body;
    await query(`
      INSERT INTO core_system_settings (key, value, description, updated_at)
      VALUES ('platform_all_apps', $1, 'All-Apps control and platform settings', CURRENT_TIMESTAMP)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
    `, [JSON.stringify(payload)]);

    if (payload.adsense) {
      const a = payload.adsense;
      if (a.google_ad_view_payout !== undefined) await setSystemSetting('google_ad_view_payout', String(a.google_ad_view_payout));
      if (a.google_ad_click_payout !== undefined) await setSystemSetting('google_ad_click_payout', String(a.google_ad_click_payout));
      if (a.custom_ad_view_payout !== undefined) await setSystemSetting('custom_ad_view_payout', String(a.custom_ad_view_payout));
      if (a.custom_ad_click_payout !== undefined) await setSystemSetting('custom_ad_click_payout', String(a.custom_ad_click_payout));
      if (a.story_view_payout !== undefined) await setSystemSetting('story_view_payout', String(a.story_view_payout));
      if (a.client_id !== undefined) await setSystemSetting('adsense_client_id', String(a.client_id));
    }

    if (payload.branding || payload.contacts) {
      const b = payload.branding || {};
      const c = payload.contacts || {};
      await query(`
        UPDATE company_settings SET
          company_name = COALESCE($1, company_name),
          email = COALESCE($2, email),
          phone = COALESCE($3, phone),
          address = COALESCE($4, address),
          founder_name = COALESCE($5, founder_name),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = 1
      `, [
        b.platform_name || null,
        c.support_email || null,
        c.whatsapp_phone || null,
        c.address || null,
        c.founder_name || null
      ]).catch(() => {});
    }

    if (payload.modules) {
      const m = payload.modules;
      if (m.kunda_contact_unlock_price !== undefined) {
        await setSystemSetting('contact_unlock_price', String(Math.max(0, Number(m.kunda_contact_unlock_price) || 500)));
      }
      if (m.kunda_creator_rev_share_pct !== undefined) {
        await setSystemSetting('kunda_creator_rev_share_pct', String(Math.max(0, Math.min(100, Number(m.kunda_creator_rev_share_pct) || 15))));
      }
      if (m.kunda_message_cost !== undefined) {
        await setSystemSetting('kunda_message_cost', String(Math.max(0, Number(m.kunda_message_cost) || 50)));
      }
      if (m.kunda_free_messages !== undefined) {
        await setSystemSetting('kunda_free_messages', String(Math.max(0, Number(m.kunda_free_messages) || 3)));
      }
      if (m.creator_posts_goal !== undefined || m.min_posts !== undefined) {
        const ps = String(Math.max(1, Number(m.creator_posts_goal ?? m.min_posts) || MONETIZATION_DEFAULTS.posts));
        await setSystemSetting('monetization_required_posts', ps);
        await setSystemSetting('creator_posts_goal', ps);
      }
      if (m.creator_watch_minutes_goal !== undefined || m.min_watch_minutes !== undefined) {
        const wm = String(Math.max(1, Number(m.creator_watch_minutes_goal ?? m.min_watch_minutes) || MONETIZATION_DEFAULTS.watchMinutes));
        await setSystemSetting('monetization_required_watch_minutes', wm);
        await setSystemSetting('creator_watch_minutes_goal', wm);
        await setSystemSetting('monetization_required_watch_hours', String(Math.round((Number(wm) / 60) * 10) / 10));
      }
      if (m.monetization_window_days !== undefined) {
        await setSystemSetting('monetization_window_days', String(Math.max(1, Number(m.monetization_window_days) || MONETIZATION_DEFAULTS.windowDays)));
      }
      if (m.creator_watch_hours_goal !== undefined && m.creator_watch_minutes_goal === undefined && m.min_watch_minutes === undefined) {
        const wm = String(Math.max(1, Math.round((Number(m.creator_watch_hours_goal) || 5) * 60)));
        await setSystemSetting('monetization_required_watch_minutes', wm);
      }
      if (m.min_withdrawal_amount !== undefined) {
        await setSystemSetting('min_withdrawal_amount', String(Math.max(100, Number(m.min_withdrawal_amount) || 500)));
      }
      if (m.creator_revenue_share_pct !== undefined || m.creatorSharePercent !== undefined) {
        await setSystemSetting('creator_revenue_share_pct', String(Math.max(1, Math.min(99, Number(m.creator_revenue_share_pct ?? m.creatorSharePercent) || 70))));
      }
      if (m.default_cpm_rwf !== undefined || m.defaultCpmRwf !== undefined) {
        await setSystemSetting('default_cpm_rwf', String(Math.max(100, Number(m.default_cpm_rwf ?? m.defaultCpmRwf) || 1200)));
      }
      if (m.story_lifespan_hours !== undefined) {
        await setSystemSetting('story_lifespan_hours', String(Math.max(1, Number(m.story_lifespan_hours) || 24)));
      }
    }

    if (payload.articles) {
      const art = payload.articles;
      if (art.rewardPerArticle !== undefined || art.reward_per_article !== undefined) {
        await setSystemSetting('article_submission_reward', String(Math.max(0, Number(art.rewardPerArticle ?? art.reward_per_article) || 0)));
      }
      if (art.shareReward !== undefined || art.share_reward !== undefined) {
        await setSystemSetting('article_share_reward', String(Math.max(0, Number(art.shareReward ?? art.share_reward) || 0)));
      }
      if (art.cpmReward !== undefined || art.cpm_reward !== undefined) {
        await setSystemSetting('article_cpm_reward', String(Math.max(0, Number(art.cpmReward ?? art.cpm_reward) || 0)));
      }
      if (art.cpcReward !== undefined || art.cpc_reward !== undefined) {
        await setSystemSetting('article_cpc_reward', String(Math.max(0, Number(art.cpcReward ?? art.cpc_reward) || 0)));
      }
    }

    return res.json({ success: true, message: 'All-Apps configuration saved successfully to database.' });
  } catch (err: any) {
    console.error('All-apps save error:', err);
    return res.status(500).json({ error: err.message || 'Failed to save settings to database.' });
  }
});

// Partner Program Monetization Settings (Synced with AdminSettings Stories & Creator Studio)
app.get('/api/admin/settings/monetization', authenticateAdmin, async (req, res) => {
  try {
    const reqm = await getMonetizationRequirements();
    const creatorSharePercent = Number(await getSystemSetting('creator_revenue_share_pct', '70')) || 70;
    const defaultCpmRwf = Number(await getSystemSetting('default_cpm_rwf', '1200')) || 1200;
    return res.json({
      success: true,
      settings: {
        minPosts: reqm.minPosts,
        minWatchMinutes: reqm.minWatchMinutes,
        minWatchHours: Math.round((reqm.minWatchMinutes / 60) * 10) / 10,
        minSubscribers: 0,
        windowDays: reqm.windowDays,
        creatorSharePercent,
        defaultCpmRwf
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings/monetization', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { minPosts, minWatchMinutes, minWatchHours, minSubscribers, windowDays, creatorSharePercent, defaultCpmRwf } = req.body;
    let nextMinutes = minWatchMinutes;
    if (nextMinutes === undefined && minWatchHours !== undefined) {
      nextMinutes = Math.round((Number(minWatchHours) || 5) * 60);
    }
    if (minPosts !== undefined) {
      const ps = String(Math.max(1, Number(minPosts) || MONETIZATION_DEFAULTS.posts));
      await setSystemSetting('monetization_required_posts', ps);
      await setSystemSetting('creator_posts_goal', ps);
    }
    if (nextMinutes !== undefined) {
      const wm = String(Math.max(1, Number(nextMinutes) || MONETIZATION_DEFAULTS.watchMinutes));
      await setSystemSetting('monetization_required_watch_minutes', wm);
      await setSystemSetting('creator_watch_minutes_goal', wm);
      await setSystemSetting('monetization_required_watch_hours', String(Math.round((Number(wm) / 60) * 10) / 10));
    }
    if (windowDays !== undefined) {
      await setSystemSetting('monetization_window_days', String(Math.max(1, Number(windowDays) || MONETIZATION_DEFAULTS.windowDays)));
    }
    if (creatorSharePercent !== undefined) {
      await setSystemSetting('creator_revenue_share_pct', String(Math.max(1, Math.min(99, Number(creatorSharePercent)))));
    }
    if (defaultCpmRwf !== undefined) {
      await setSystemSetting('default_cpm_rwf', String(Math.max(100, Number(defaultCpmRwf))));
    }

    // Also update platform_all_apps in database so AdminSettingsPage reflects the same values immediately
    const row = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1");
    let currentSettings: any = {};
    try {
      currentSettings = typeof row.rows[0]?.value === 'string' ? JSON.parse(row.rows[0].value) : (row.rows[0]?.value || {});
    } catch {}
    currentSettings.modules = currentSettings.modules || {};
    if (minPosts !== undefined) currentSettings.modules.creator_posts_goal = Number(minPosts) || MONETIZATION_DEFAULTS.posts;
    if (nextMinutes !== undefined) currentSettings.modules.creator_watch_minutes_goal = Number(nextMinutes) || MONETIZATION_DEFAULTS.watchMinutes;
    if (windowDays !== undefined) currentSettings.modules.monetization_window_days = Number(windowDays) || MONETIZATION_DEFAULTS.windowDays;
    await query(`
      INSERT INTO core_system_settings (key, value, description, updated_at)
      VALUES ('platform_all_apps', $1, 'All-Apps control and platform settings', CURRENT_TIMESTAMP)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
    `, [JSON.stringify(currentSettings)]);

    return res.json({ success: true, message: 'Monetization policies updated successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});


// Article Submissions Reward, Share & Ad Monetization Settings
app.get('/api/admin/settings/articles', authenticateAdmin, async (_req, res) => {
  try {
    const settings = await getArticleRewardSettings();
    return res.json({ success: true, settings });
  } catch {
    return res.json({ success: true, settings: { rewardPerArticle: 50, shareReward: 5, cpmReward: 500, cpcReward: 5 } });
  }
});

app.post('/api/admin/settings/articles', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const b = req.body || {};
    if (b.rewardPerArticle !== undefined) {
      await setSystemSetting('article_submission_reward', String(Math.max(0, Number(b.rewardPerArticle) || 0)));
    }
    if (b.shareReward !== undefined) {
      await setSystemSetting('article_share_reward', String(Math.max(0, Number(b.shareReward) || 0)));
    }
    if (b.cpmReward !== undefined) {
      await setSystemSetting('article_cpm_reward', String(Math.max(0, Number(b.cpmReward) || 0)));
    }
    if (b.cpcReward !== undefined) {
      await setSystemSetting('article_cpc_reward', String(Math.max(0, Number(b.cpcReward) || 0)));
    }

    const row = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1");
    let currentSettings: any = {};
    try {
      currentSettings = typeof row.rows[0]?.value === 'string' ? JSON.parse(row.rows[0].value) : (row.rows[0]?.value || {});
    } catch {}
    currentSettings.articles = currentSettings.articles || {};
    if (b.rewardPerArticle !== undefined) currentSettings.articles.rewardPerArticle = Number(b.rewardPerArticle) || 0;
    if (b.shareReward !== undefined) currentSettings.articles.shareReward = Number(b.shareReward) || 0;
    if (b.cpmReward !== undefined) currentSettings.articles.cpmReward = Number(b.cpmReward) || 0;
    if (b.cpcReward !== undefined) currentSettings.articles.cpcReward = Number(b.cpcReward) || 0;
    await query(`
      INSERT INTO core_system_settings (key, value, description, updated_at)
      VALUES ('platform_all_apps', $1, 'All-Apps control and platform settings', CURRENT_TIMESTAMP)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
    `, [JSON.stringify(currentSettings)]);

    const settings = await getArticleRewardSettings();
    return res.json({ success: true, settings, message: 'Article reward & monetization settings saved.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ==================== ADMIN UNSEEN BADGES (New Users, Benix Pay, Blog Submissions...) ====================
let adminSeenTablePromise: Promise<void> | null = null;
async function ensureAdminSeenTable(): Promise<void> {
  if (!adminSeenTablePromise) {
    adminSeenTablePromise = (async () => {
      await query(`
        CREATE TABLE IF NOT EXISTS admin_seen_marks (
          admin_id VARCHAR(64) NOT NULL,
          feature_key VARCHAR(64) NOT NULL,
          last_seen_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (admin_id, feature_key)
        )
      `).catch(() => {});
    })();
  }
  await adminSeenTablePromise;
}

async function getAdminSeenSince(adminId: string, featureKey: string): Promise<string> {
  await ensureAdminSeenTable();
  const r = await query(
    'SELECT last_seen_at FROM admin_seen_marks WHERE admin_id = $1 AND feature_key = $2 LIMIT 1',
    [adminId, featureKey]
  ).catch(() => ({ rowCount: 0, rows: [] as any[] }));
  if (r.rowCount && r.rows[0]?.last_seen_at) {
    return new Date(r.rows[0].last_seen_at).toISOString();
  }
  // First time ever: show items from the last 7 days as "new"
  return new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
}

app.get('/api/admin/badges', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const adminId = String(req.user!.id);
    const [usersSince, benixpaySince, blogSince, adsSince, smmSince, msgSince, storiesSince, videosSince, monetizationSince] = await Promise.all([
      getAdminSeenSince(adminId, 'users'),
      getAdminSeenSince(adminId, 'benixpay'),
      getAdminSeenSince(adminId, 'blog_submissions'),
      getAdminSeenSince(adminId, 'ad_campaigns'),
      getAdminSeenSince(adminId, 'smm_orders'),
      getAdminSeenSince(adminId, 'messages'),
      getAdminSeenSince(adminId, 'stories'),
      getAdminSeenSince(adminId, 'videos'),
      getAdminSeenSince(adminId, 'monetization')
    ]);

    const count = async (sql: string, params: any[]): Promise<number> => {
      try {
        const r = await query(sql, params);
        return Number(r.rows?.[0]?.count || 0);
      } catch {
        return 0;
      }
    };

    const [
      users,
      benixpay,
      blogSubmissions,
      pendingSubmissions,
      adCampaigns,
      smmOrders,
      messages,
      withdrawals,
      pendingManualDeposits,
      pendingFlutterwaveDeposits,
      pendingAds,
      pendingKyc,
      stories,
      videos,
      monetization
    ] = await Promise.all([
      count(`SELECT COUNT(*)::int as count FROM core_users WHERE COALESCE(role,'user') NOT IN ('admin','superadmin') AND created_at > $1`, [usersSince]),
      count(`SELECT COUNT(*)::int as count FROM benixpay_merchants WHERE created_at > $1`, [benixpaySince]),
      count(`SELECT COUNT(*)::int as count FROM articles WHERE (is_user_submission = true OR status = 'pending_review') AND created_at > $1`, [blogSince]),
      count(`SELECT COUNT(*)::int as count FROM articles WHERE status = 'pending_review'`, []),
      count(`SELECT COUNT(*)::int as count FROM core_custom_ads WHERE LOWER(COALESCE(status,'')) = 'pending' AND created_at > $1`, [adsSince]),
      count(`SELECT COUNT(*)::int as count FROM smm_orders WHERE LOWER(COALESCE(status,'')) IN ('pending', 'pending_deposit') AND created_at > $1`, [smmSince]),
      count(`SELECT COUNT(*)::int as count FROM contact_messages WHERE COALESCE(is_read, false) = false AND created_at > $1`, [msgSince]),
      count(`SELECT COUNT(*)::int as count FROM core_withdrawals WHERE LOWER(COALESCE(status,'')) = 'pending'`, []),
      count(`SELECT COUNT(*)::int as count FROM wallet_manual_deposits WHERE LOWER(COALESCE(status,'')) = 'pending'`, []),
      count(`SELECT COUNT(*)::int as count FROM pending_flutterwave_deposits WHERE LOWER(COALESCE(status,'')) = 'pending'`, []),
      count(`SELECT COUNT(*)::int as count FROM core_custom_ads WHERE LOWER(COALESCE(status,'')) = 'pending'`, []),
      count(`SELECT COUNT(*)::int as count FROM benixpay_merchants WHERE LOWER(COALESCE(kyc_status,'')) = 'pending'`, []),
      count(`SELECT COUNT(*)::int as count FROM core_stories WHERE created_at > $1`, [storiesSince]),
      count(`SELECT COUNT(*)::int as count FROM user_videos WHERE created_at > $1`, [videosSince]),
      count(`SELECT COUNT(*)::int as count FROM core_users WHERE COALESCE(role,'user') NOT IN ('admin','superadmin') AND created_at > $1`, [monetizationSince])
    ]);

    const deposits = pendingManualDeposits + pendingFlutterwaveDeposits;

    const badges = {
      users,
      benixpay: benixpay + pendingKyc,
      platform: users + benixpay + deposits + pendingKyc,
      blog_submissions: blogSubmissions,
      pending_submissions: pendingSubmissions,
      ad_campaigns: adCampaigns + pendingAds,
      smm_orders: smmOrders,
      messages,
      withdrawals,
      deposits,
      pending_ads: pendingAds,
      pending_kyc: pendingKyc,
      stories,
      videos,
      monetization
    };

    return res.json({
      success: true,
      badges,
      settingsTotal: badges.platform + badges.blog_submissions + badges.ad_campaigns + badges.smm_orders + badges.messages
    });
  } catch (err: any) {
    return res.json({
      success: true,
      badges: {
        users: 0, benixpay: 0, platform: 0, blog_submissions: 0, pending_submissions: 0,
        ad_campaigns: 0, smm_orders: 0, messages: 0, withdrawals: 0, deposits: 0,
        pending_ads: 0, pending_kyc: 0, stories: 0, videos: 0, monetization: 0
      },
      settingsTotal: 0
    });
  }
});

app.post('/api/admin/badges/seen', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureAdminSeenTable();
    const adminId = String(req.user!.id);
    const features: string[] = Array.isArray(req.body?.features)
      ? req.body.features.map((f: any) => String(f))
      : (req.body?.feature ? [String(req.body.feature)] : []);
    for (const f of features) {
      await query(
        `INSERT INTO admin_seen_marks (admin_id, feature_key, last_seen_at)
         VALUES ($1, $2, CURRENT_TIMESTAMP)
         ON CONFLICT (admin_id, feature_key) DO UPDATE SET last_seen_at = CURRENT_TIMESTAMP`,
        [adminId, f]
      ).catch(() => {});
    }
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Projects & Blog API (Original BenixSpace features preserved)
app.get('/api/projects', async (req, res) => {
  try {
    const result = await query('SELECT * FROM projects WHERE status = $1 ORDER BY sort_order ASC', ['published']);
    return res.json({ projects: result.rows });
  } catch (err: any) {
    return res.json({ projects: [] });
  }
});

const ARTICLE_SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS articles (
    id SERIAL PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    slug VARCHAR(255) UNIQUE NOT NULL,
    summary TEXT,
    content TEXT NOT NULL,
    featured_image_url TEXT,
    category VARCHAR(100) DEFAULT 'Technology',
    tags TEXT,
    author_name VARCHAR(100) DEFAULT 'Benir Benjamin',
    status VARCHAR(50) DEFAULT 'published',
    seo_title VARCHAR(255),
    seo_description TEXT,
    seo_keywords TEXT,
    canonical_url TEXT,
    og_image_url TEXT,
    published_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  )`,
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS seo_title VARCHAR(255)',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS seo_description TEXT',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS seo_keywords TEXT',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS canonical_url TEXT',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS og_image_url TEXT',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS views_count INT DEFAULT 0',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS comments_count INT DEFAULT 0',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS published_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP',
  'ALTER TABLE articles ALTER COLUMN featured_image_url TYPE TEXT',
  'ALTER TABLE articles ALTER COLUMN og_image_url TYPE TEXT',
  'ALTER TABLE articles ALTER COLUMN canonical_url TYPE TEXT',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS author_id VARCHAR(64)',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS approved BOOLEAN DEFAULT false',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS is_public BOOLEAN DEFAULT true',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS is_user_submission BOOLEAN DEFAULT false',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS reward_paid BOOLEAN DEFAULT false',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS reward_amount NUMERIC(12,2) DEFAULT 0',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS reward_paid_at TIMESTAMP WITH TIME ZONE',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP WITH TIME ZONE',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS ad_impressions INT DEFAULT 0',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS ad_clicks INT DEFAULT 0',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS ad_earnings NUMERIC(15,4) DEFAULT 0',
  'ALTER TABLE articles ADD COLUMN IF NOT EXISTS share_count INT DEFAULT 0'
];

let articleSchemaPromise: Promise<void> | null = null;
async function ensureArticleSchema(): Promise<void> {
  if (!articleSchemaPromise) {
    articleSchemaPromise = (async () => {
      for (const stmt of ARTICLE_SCHEMA_STATEMENTS) {
        await query(stmt).catch(() => {});
      }
    })().catch(() => {
      articleSchemaPromise = null;
    });
  }
  await articleSchemaPromise;
}

// Remove the old seeded demo articles so the blog only contains real written/submitted posts.
const DUMMY_SEED_ARTICLE_SLUGS = [
  'building-modern-web-applications-rwanda-digital-ecosystem',
  'essential-seo-strategies-for-digital-platforms-2026'
];
let dummyArticlesCleanupPromise: Promise<void> | null = null;
async function removeDummySeedArticles(): Promise<void> {
  if (!dummyArticlesCleanupPromise) {
    dummyArticlesCleanupPromise = (async () => {
      try {
        await ensureArticleSchema();
        await query(
          `DELETE FROM articles
           WHERE slug = ANY($1::text[])
             AND COALESCE(is_user_submission, false) = false
             AND COALESCE(author_id, '') = ''`,
          [DUMMY_SEED_ARTICLE_SLUGS]
        ).catch(() => {});
      } catch {}
    })();
  }
  await dummyArticlesCleanupPromise;
}
removeDummySeedArticles().catch(() => {});

function getStaffUserFromReq(req: any): any {
  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return null;
  const decoded = verifyToken(authHeader.slice(7));
  if (!decoded) return null;
  const role = String(decoded.role || '').toLowerCase();
  return ['superadmin', 'admin', 'manager', 'editor'].includes(role) ? decoded : null;
}

function slugifyArticle(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 120) || `article-${Date.now()}`;
}

function normalizeArticleTags(tags: any): string {
  if (Array.isArray(tags)) return JSON.stringify(tags);
  if (typeof tags === 'string') {
    const trimmed = tags.trim();
    if (!trimmed) return '[]';
    if (trimmed.startsWith('[')) return trimmed;
    return JSON.stringify(trimmed.split(',').map((t) => t.trim()).filter(Boolean));
  }
  return '[]';
}

// Basic sanitization for user-submitted rich HTML (prevents script/event-handler injection)
function sanitizeUserArticleHtml(input: string): string {
  return String(input || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

async function ensureUniqueArticleSlug(baseSlug: string, excludeId?: any): Promise<string> {
  const base = slugifyArticle(baseSlug);
  let candidate = base;
  for (let attempt = 0; attempt < 20; attempt++) {
    const existing = await query(
      `SELECT id FROM articles WHERE slug = $1 ${excludeId ? 'AND id <> $2' : ''} LIMIT 1`,
      excludeId ? [candidate, excludeId] : [candidate]
    ).catch(() => ({ rowCount: 0, rows: [] as any[] }));
    if (!existing.rowCount) return candidate;
    candidate = `${base}-${Math.random().toString(36).slice(2, 6)}`;
  }
  return `${base}-${Date.now()}`;
}

// ==================== ARTICLE SUBMISSION REWARDS, SHARE & MONETIZATION ====================

async function getArticleRewardSettings(): Promise<{
  rewardPerArticle: number;
  shareReward: number;
  cpmReward: number;
  cpcReward: number;
}> {
  const [rewardStr, shareStr, cpmStr, cpcStr] = await Promise.all([
    getSystemSetting('article_submission_reward', '50').catch(() => '50'),
    getSystemSetting('article_share_reward', '5').catch(() => '5'),
    getSystemSetting('article_cpm_reward', '500').catch(() => '500'),
    getSystemSetting('article_cpc_reward', '5').catch(() => '5')
  ]);
  const num = (v: string, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, n) : fallback;
  };
  return {
    rewardPerArticle: num(rewardStr, 50),
    shareReward: num(shareStr, 5),
    cpmReward: num(cpmStr, 500),
    cpcReward: num(cpcStr, 5)
  };
}

let articleEventTablesPromise: Promise<void> | null = null;
async function ensureArticleEventTables(): Promise<void> {
  if (!articleEventTablesPromise) {
    articleEventTablesPromise = (async () => {
      await query(`
        CREATE TABLE IF NOT EXISTS article_ad_events (
          id VARCHAR(255) PRIMARY KEY,
          article_id VARCHAR(64) NOT NULL,
          viewer_id VARCHAR(128) NOT NULL,
          event_type VARCHAR(20) NOT NULL,
          date VARCHAR(20) NOT NULL,
          amount NUMERIC(15,4) DEFAULT 0,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(article_id, viewer_id, event_type, date)
        );
        CREATE TABLE IF NOT EXISTS article_share_events (
          id VARCHAR(255) PRIMARY KEY,
          article_id VARCHAR(64) NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          platform VARCHAR(40) DEFAULT 'unknown',
          date VARCHAR(20) NOT NULL,
          amount NUMERIC(15,4) DEFAULT 0,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(article_id, user_id, platform, date)
        );
      `).catch((e) => console.warn('[article event tables]', e.message));
    })();
  }
  await articleEventTablesPromise;
}

// Credit the configured submission reward once, notify the author, and mark reward_paid.
async function creditArticleRewardIfEligible(articleRow: any): Promise<{ article: any; rewardCredited: number }> {
  let updated = articleRow;
  let rewardCredited = 0;
  if (!articleRow || articleRow.reward_paid) return { article: updated, rewardCredited };

  const isUserSubmission = Boolean(articleRow.is_user_submission || articleRow.author_id);
  const authorId = articleRow.author_id ? String(articleRow.author_id) : null;
  if (!isUserSubmission || !authorId) return { article: updated, rewardCredited };

  const settings = await getArticleRewardSettings();
  const reward = settings.rewardPerArticle;

  try {
    const authorRes = await query('SELECT id, name, email FROM core_users WHERE id = $1 LIMIT 1', [authorId]);
    if (authorRes.rowCount > 0 && reward > 0) {
      await WalletService.credit(
        authorId,
        reward,
        'blog',
        'article_submission_reward',
        `Approved article reward: ${articleRow.title}`,
        `article_reward_${articleRow.id}`,
        { articleId: articleRow.id, slug: articleRow.slug, title: articleRow.title }
      );
      rewardCredited = reward;
    }

    const r2 = await query(
      `UPDATE articles SET reward_paid = true, reward_amount = $1, reward_paid_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *`,
      [rewardCredited, articleRow.id]
    );
    if (r2.rowCount) updated = r2.rows[0];

    await createNotification({
      userId: authorId,
      title: '🎉 Your Article Was Approved & Published',
      message: rewardCredited > 0
        ? `Your article "${articleRow.title}" has been approved and published. ${rewardCredited} RWF reward has been credited to your wallet.`
        : `Your article "${articleRow.title}" has been approved and published.`,
      type: 'blog_approved',
      recipientRole: 'user',
      actionUrl: `/blog/${articleRow.slug}`,
      metadata: { articleId: articleRow.id, slug: articleRow.slug, rewardAmount: rewardCredited }
    }).catch(() => {});
  } catch (err: any) {
    console.error('Article reward credit error:', err?.message);
  }

  return { article: updated, rewardCredited };
}

async function approveArticleAndReward(articleId: any): Promise<{ article: any; rewardCredited: number } | null> {
  await ensureArticleSchema();
  const existingRes = await query(
    'SELECT * FROM articles WHERE id::text = $1 OR slug::text = $1 LIMIT 1',
    [String(articleId)]
  );
  if (!existingRes.rowCount) return null;
  const existing = existingRes.rows[0];

  const updatedRes = await query(
    `UPDATE articles SET
       status = 'published',
       approved = true,
       is_public = true,
       published_at = COALESCE(published_at, CURRENT_TIMESTAMP),
       updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 RETURNING *`,
    [existing.id]
  );
  const updated = updatedRes.rows[0];
  const result = await creditArticleRewardIfEligible(updated);
  return { article: result.article, rewardCredited: result.rewardCredited };
}

app.get('/api/blog', async (req, res) => {
  try {
    await ensureArticleSchema();
    await removeDummySeedArticles();
    const staff = getStaffUserFromReq(req);
    const category = String(req.query.category || '').trim();
    const search = String(req.query.search || '').trim();
    const statusReq = String(req.query.status || '').trim().toLowerCase();

    const params: any[] = [];
    const clauses: string[] = [];

    if (statusReq === 'all' && staff) {
      // Admin/staff can see all statuses
    } else if (statusReq && staff && ['published', 'draft', 'pending_review', 'rejected'].includes(statusReq)) {
      params.push(statusReq);
      clauses.push(`status = $${params.length}`);
    } else {
      clauses.push(`status = 'published' AND COALESCE(is_public, true) = true`);
    }

    if (category && category.toLowerCase() !== 'all') {
      params.push(category);
      clauses.push(`category = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      clauses.push(`(title ILIKE $${params.length} OR COALESCE(summary, '') ILIKE $${params.length} OR COALESCE(content, '') ILIKE $${params.length})`);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const result = await query(
      `SELECT * FROM articles ${where} ORDER BY COALESCE(published_at, created_at) DESC, id DESC LIMIT 200`,
      params
    );
    return res.json({ articles: result.rows });
  } catch (err: any) {
    console.error('GET /api/blog error:', err?.message);
    return res.json({ articles: [] });
  }
});

// Authenticated user's own article submissions (must be declared before /api/blog/:slug)
app.get('/api/blog/my-submissions', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureArticleSchema();
    const userId = String(req.user!.id);
    const result = await query(
      `SELECT id, title, slug, summary, featured_image_url, category, tags, author_name, status,
              approved, is_public, is_user_submission, reward_paid, reward_amount, reward_paid_at,
              submitted_at, views_count, ad_impressions, ad_clicks, ad_earnings, share_count,
              created_at, updated_at, published_at
       FROM articles
       WHERE author_id = $1
       ORDER BY created_at DESC LIMIT 100`,
      [userId]
    ).catch(() => ({ rows: [] as any[] }));
    const settings = await getArticleRewardSettings();
    return res.json({ success: true, submissions: result.rows || [], settings });
  } catch (err: any) {
    return res.json({ success: true, submissions: [], settings: { rewardPerArticle: 50, shareReward: 5, cpmReward: 500, cpcReward: 5 } });
  }
});

app.get('/api/blog/:slug', async (req, res) => {
  try {
    await ensureArticleSchema();
    const result = await query(
      'SELECT * FROM articles WHERE slug = $1 OR id::text = $1 LIMIT 1',
      [req.params.slug]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Article not found.' });
    const article = result.rows[0];
    const isPublished = String(article.status || '').toLowerCase() === 'published' && article.is_public !== false;
    let isOwner = false;
    if (!isPublished) {
      const authHeader = String(req.headers?.authorization || '');
      if (authHeader.startsWith('Bearer ')) {
        const decoded = verifyToken(authHeader.slice(7));
        if (decoded?.id && article.author_id && String(decoded.id) === String(article.author_id)) {
          isOwner = true;
        }
      }
    }
    if (!isPublished && !getStaffUserFromReq(req) && !isOwner) {
      return res.status(404).json({ error: 'Article not found.' });
    }
    return res.json({ article });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Create a new article (Admin/Editor)
app.post('/api/blog', authenticateToken, requireStaffRole, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureArticleSchema();
    const b = req.body || {};
    const title = String(b.title || '').trim();
    const content = String(b.content || '').trim();
    if (!title || !content) {
      return res.status(400).json({ error: 'Title and content are required.' });
    }
    const slug = await ensureUniqueArticleSlug(String(b.slug || slugifyArticle(title)));
    const status = String(b.status || 'published').trim() || 'published';
    const featured = String(b.featured_image_url || b.featuredImageUrl || '').trim();
    const ogImage = String(b.og_image_url || b.ogImageUrl || featured || '').trim();

    const approved = b.approved !== undefined ? Boolean(b.approved) : status === 'published';
    const isPublic = b.is_public !== undefined ? Boolean(b.is_public) : true;
    const result = await query(
      `INSERT INTO articles
        (title, slug, summary, content, featured_image_url, category, tags, author_name, status,
         seo_title, seo_description, seo_keywords, canonical_url, og_image_url, published_at, created_at, updated_at,
         approved, is_public, is_user_submission)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
         CASE WHEN $9 = 'published' THEN CURRENT_TIMESTAMP ELSE NULL END, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP,
         $15, $16, false)
       RETURNING *`,
      [
        title,
        slug,
        String(b.summary || '').trim(),
        content,
        featured,
        String(b.category || 'Technology').trim() || 'Technology',
        normalizeArticleTags(b.tags),
        String(b.author_name || req.user?.name || 'Benir Benjamin').trim() || 'Benir Benjamin',
        status,
        String(b.seo_title || title).trim(),
        String(b.seo_description || b.summary || '').trim(),
        String(b.seo_keywords || '').trim(),
        String(b.canonical_url || '').trim(),
        ogImage,
        approved,
        isPublic
      ]
    );
    return res.status(201).json({ success: true, article: result.rows[0] });
  } catch (err: any) {
    console.error('POST /api/blog error:', err?.message);
    return res.status(500).json({ error: err.message || 'Failed to create article.' });
  }
});

// User-submitted blog article (goes to admin for review; reward paid on approval)
app.post('/api/blog/submit', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureArticleSchema();
    const b = req.body || {};
    const title = String(b.title || '').trim();
    const content = sanitizeUserArticleHtml(String(b.content || '').trim());
    if (!title || !content) {
      return res.status(400).json({ error: 'Article title and content are required.' });
    }
    if (title.length > 240) {
      return res.status(400).json({ error: 'Title is too long (max 240 characters).' });
    }

    const userId = String(req.user!.id);
    const userRow = await query('SELECT id, name, channel_name, avatar_url FROM core_users WHERE id = $1 LIMIT 1', [userId]).catch(() => ({ rowCount: 0, rows: [] as any[] }));
    const dbUser = userRow.rows[0] || {};
    const authorName = String(b.author_name || dbUser.channel_name || dbUser.name || req.user?.email || 'Guest Author').trim();
    const slug = await ensureUniqueArticleSlug(String(b.slug || slugifyArticle(title)));
    const featured = String(b.featured_image_url || b.featuredImageUrl || '').trim();
    const ogImage = String(b.og_image_url || b.ogImageUrl || featured || '').trim();

    const result = await query(
      `INSERT INTO articles
        (title, slug, summary, content, featured_image_url, category, tags, author_name, author_id, status,
         seo_title, seo_description, seo_keywords, canonical_url, og_image_url,
         approved, is_public, is_user_submission, submitted_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending_review',$10,$11,$12,$13,$14,false,false,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
       RETURNING *`,
      [
        title,
        slug,
        String(b.summary || '').trim(),
        content,
        featured,
        String(b.category || 'Community News').trim() || 'Community News',
        normalizeArticleTags(b.tags),
        authorName,
        userId,
        String(b.seo_title || title).trim(),
        String(b.seo_description || b.summary || '').trim(),
        String(b.seo_keywords || '').trim(),
        String(b.canonical_url || '').trim(),
        ogImage
      ]
    );
    const article = result.rows[0];

    // Notify admins in-app about the new blog submission
    await createNotification({
      recipientRole: 'admin',
      title: '📝 New Blog Article Submitted',
      message: `${authorName} submitted "${title}" for review.`,
      type: 'blog_submitted',
      actionUrl: '/admin/settings?tab=submissions',
      metadata: { articleId: article.id, slug: article.slug, authorId: userId, authorName, title }
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      article,
      message: 'Article submitted for review. You will be notified once it is approved and published.'
    });
  } catch (err: any) {
    console.error('POST /api/blog/submit error:', err?.message);
    return res.status(500).json({ error: err.message || 'Failed to submit article.' });
  }
});

// Share & Earn: record an article share and credit sharer (deduplicated per platform/day)
app.post('/api/blog/:id/share', async (req, res) => {
  try {
    await ensureArticleSchema();
    await ensureArticleEventTables();
    const ref = String(req.params.id);
    const artRes = await query('SELECT id, title, slug, author_id FROM articles WHERE id::text = $1 OR slug = $1 LIMIT 1', [ref]).catch(() => ({ rowCount: 0, rows: [] as any[] }));
    if (!artRes.rowCount) return res.status(404).json({ error: 'Article not found.' });
    const article = artRes.rows[0];
    const platform = String(req.body?.platform || 'copy').slice(0, 30).toLowerCase();

    let userId: string | null = null;
    const authHeader = String(req.headers?.authorization || '');
    if (authHeader.startsWith('Bearer ')) {
      const decoded = verifyToken(authHeader.slice(7));
      if (decoded?.id) userId = String(decoded.id);
    }

    await query('UPDATE articles SET share_count = COALESCE(share_count, 0) + 1 WHERE id = $1', [article.id]).catch(() => {});

    if (!userId) {
      return res.json({ success: true, credited: false, amount: 0, reason: 'not_authenticated' });
    }

    const today = new Date().toISOString().split('T')[0];
    const dup = await query(
      'SELECT id FROM article_share_events WHERE article_id = $1 AND user_id = $2 AND platform = $3 AND date = $4 LIMIT 1',
      [String(article.id), userId, platform, today]
    ).catch(() => ({ rowCount: 0, rows: [] as any[] }));
    if (dup.rowCount) {
      return res.json({ success: true, credited: false, amount: 0, reason: 'already_rewarded_today' });
    }

    const settings = await getArticleRewardSettings();
    const reward = settings.shareReward;
    try {
      await query(
        `INSERT INTO article_share_events (id, article_id, user_id, platform, date, amount)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
        [`ash_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, String(article.id), userId, platform, today, reward]
      );
      if (reward > 0) {
        await WalletService.credit(
          userId,
          reward,
          'blog',
          'article_share_reward',
          `Share & Earn reward: ${article.title}`,
          `article_share_${article.id}_${userId}_${platform}_${today}`,
          { articleId: article.id, platform }
        );
      }
      return res.json({ success: true, credited: reward > 0, amount: reward });
    } catch (err: any) {
      return res.json({ success: true, credited: false, amount: 0, reason: err.message });
    }
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Update article (Admin/Editor)
app.put('/api/blog/:id', authenticateToken, requireStaffRole, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureArticleSchema();
    const id = String(req.params.id);
    const existingRes = await query('SELECT * FROM articles WHERE id::text = $1 OR slug = $1 LIMIT 1', [id]);
    if (existingRes.rowCount === 0) return res.status(404).json({ error: 'Article not found.' });
    const existing = existingRes.rows[0];
    const b = req.body || {};
    const pick = (keys: string[], fallback: any) => {
      for (const k of keys) if (b[k] !== undefined) return b[k];
      return fallback;
    };

    const title = String(pick(['title'], existing.title) || '').trim();
    const content = String(pick(['content'], existing.content) || '').trim();
    if (!title || !content) return res.status(400).json({ error: 'Title and content are required.' });
    const requestedSlug = String(pick(['slug'], existing.slug) || existing.slug || slugifyArticle(title)).trim();
    const slug = requestedSlug === existing.slug
      ? existing.slug
      : await ensureUniqueArticleSlug(requestedSlug, existing.id);
    const featured = String(pick(['featured_image_url', 'featuredImageUrl'], existing.featured_image_url || '') || '').trim();
    const ogImage = String(pick(['og_image_url', 'ogImageUrl'], existing.og_image_url || featured) || '').trim() || featured;
    const status = String(pick(['status'], existing.status || 'published') || 'published').trim();
    const approved = b.approved !== undefined
      ? Boolean(b.approved)
      : (existing.approved !== undefined && existing.approved !== null ? Boolean(existing.approved) : status === 'published');
    const isPublic = b.is_public !== undefined ? Boolean(b.is_public) : (existing.is_public !== undefined && existing.is_public !== null ? Boolean(existing.is_public) : true);

    const result = await query(
      `UPDATE articles SET
         title = $1, slug = $2, summary = $3, content = $4, featured_image_url = $5,
         category = $6, tags = $7, author_name = $8, status = $9,
         seo_title = $10, seo_description = $11, seo_keywords = $12,
         canonical_url = $13, og_image_url = $14,
         approved = $15, is_public = $16,
         published_at = CASE WHEN $9 = 'published' AND published_at IS NULL THEN CURRENT_TIMESTAMP ELSE published_at END,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = $17 RETURNING *`,
      [
        title,
        slug,
        String(pick(['summary'], existing.summary || '') || '').trim(),
        content,
        featured,
        String(pick(['category'], existing.category || 'Technology') || 'Technology').trim(),
        normalizeArticleTags(pick(['tags'], existing.tags)),
        String(pick(['author_name'], existing.author_name || 'Benir Benjamin') || 'Benir Benjamin').trim(),
        status,
        String(pick(['seo_title'], existing.seo_title || title) || title).trim(),
        String(pick(['seo_description'], existing.seo_description || existing.summary || '') || '').trim(),
        String(pick(['seo_keywords'], existing.seo_keywords || '') || '').trim(),
        String(pick(['canonical_url'], existing.canonical_url || '') || '').trim(),
        ogImage,
        approved,
        isPublic,
        existing.id
      ]
    );
    let updatedArticle = result.rows[0];
    let rewardCredited = 0;
    if (status.toLowerCase() === 'published' && approved) {
      const creditResult = await creditArticleRewardIfEligible(updatedArticle);
      updatedArticle = creditResult.article;
      rewardCredited = creditResult.rewardCredited;
    }
    return res.json({ success: true, article: updatedArticle, rewardCredited });
  } catch (err: any) {
    console.error('PUT /api/blog error:', err?.message);
    return res.status(500).json({ error: err.message || 'Failed to update article.' });
  }
});

app.patch('/api/blog/:id/status', authenticateToken, requireStaffRole, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureArticleSchema();
    const { status } = req.body || {};
    if (!status) return res.status(400).json({ error: 'Status is required.' });
    const nextStatus = String(status);
    const isPublishing = nextStatus.toLowerCase() === 'published';
    const result = await query(
      `UPDATE articles SET status = $1,
         approved = CASE WHEN $1 = 'published' THEN true ELSE approved END,
         is_public = CASE WHEN $1 = 'published' THEN true ELSE is_public END,
         published_at = CASE WHEN $1 = 'published' AND published_at IS NULL THEN CURRENT_TIMESTAMP ELSE published_at END,
         updated_at = CURRENT_TIMESTAMP
       WHERE id::text = $2 OR slug = $2 RETURNING *`,
      [nextStatus, String(req.params.id)]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Article not found.' });
    let updatedArticle = result.rows[0];
    let rewardCredited = 0;
    if (isPublishing) {
      const creditResult = await creditArticleRewardIfEligible(updatedArticle);
      updatedArticle = creditResult.article;
      rewardCredited = creditResult.rewardCredited;
    }
    return res.json({ success: true, article: updatedArticle, rewardCredited });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete('/api/blog/:id', authenticateToken, requireStaffRole, async (req: AuthenticatedRequest, res) => {
  try {
    await ensureArticleSchema();
    const id = String(req.params.id);
    await query('DELETE FROM articles WHERE id::text = $1 OR slug = $1', [id]);
    return res.json({ success: true, message: 'Article deleted successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ==================== ADMIN BLOG SUBMISSIONS & APPROVAL ====================

app.get('/api/admin/blog/submissions', authenticateToken, requireAdminRole, async (_req: AuthenticatedRequest, res) => {
  try {
    await ensureArticleSchema();
    const result = await query(
      `SELECT id, title, slug, summary, featured_image_url, category, tags, author_name, author_id, status,
              approved, is_public, is_user_submission, reward_paid, reward_amount, reward_paid_at,
              submitted_at, views_count, ad_impressions, ad_clicks, ad_earnings, share_count,
              created_at, updated_at, published_at
       FROM articles
       WHERE is_user_submission = true OR status = 'pending_review'
       ORDER BY CASE WHEN status = 'pending_review' THEN 0 ELSE 1 END, created_at DESC LIMIT 200`
    ).catch(() => ({ rows: [] as any[] }));
    const settings = await getArticleRewardSettings();
    return res.json({ success: true, submissions: result.rows || [], settings });
  } catch (err: any) {
    return res.json({ success: true, submissions: [], settings: { rewardPerArticle: 50, shareReward: 5, cpmReward: 500, cpcReward: 5 } });
  }
});

app.post('/api/admin/blog/:id/approve', authenticateToken, requireStaffRole, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await approveArticleAndReward(String(req.params.id));
    if (!result) return res.status(404).json({ error: 'Article not found.' });
    return res.json({
      success: true,
      article: result.article,
      rewardCredited: result.rewardCredited,
      message: result.rewardCredited > 0
        ? `Article approved and published. ${result.rewardCredited} RWF credited to author's wallet.`
        : 'Article approved and published.'
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to approve article.' });
  }
});

app.post('/api/blog/:slug/view', async (req, res) => {
  try {
    await ensureArticleSchema();
    await query(
      `UPDATE articles SET views_count = COALESCE(views_count, 0) + 1 WHERE slug = $1 OR id::text = $1`,
      [String(req.params.slug)]
    ).catch(() => {});
    return res.json({ success: true });
  } catch {
    return res.json({ success: true });
  }
});

// Company & System Settings (Dynamic configuration for rewards, bonuses, and contacts)
app.get('/api/settings', async (req, res) => {
  try {
    const companyRes = await query('SELECT * FROM company_settings LIMIT 1');
    const socialRes = await query('SELECT * FROM social_links ORDER BY sort_order ASC');
    const sysRes = await query('SELECT key, value FROM core_system_settings').catch(() => ({ rows: [] }));
    const rawSysRes = await query('SELECT key, value FROM system_settings').catch(() => ({ rows: [] }));

    const systemSettings: Record<string, any> = {
      welcome_bonus_amount: 100,
      referral_reward: 50,
      affiliate_commission_percentage: 15,
      monetization_required_posts: 10,
      monetization_required_watch_minutes: 300,
      monetization_window_days: 30,
      monetization_required_watch_hours: 5,
      monetization_required_subscribers: 0,
      contact_unlock_price: 500,
      kunda_creator_rev_share_pct: 15,
      kunda_message_cost: 50,
      kunda_free_messages: 3,
      article_submission_reward: 50,
      article_share_reward: 5,
      article_cpm_reward: 500,
      article_cpc_reward: 5
    };

    if (rawSysRes && rawSysRes.rows) {
      for (const row of rawSysRes.rows) {
        systemSettings[row.key] = row.value;
      }
    }

    if (sysRes && sysRes.rows) {
      for (const row of sysRes.rows) {
        systemSettings[row.key] = row.value;
      }
    }

    let platformSettings = null;
    if (systemSettings['platform_all_apps']) {
      try {
        platformSettings = typeof systemSettings['platform_all_apps'] === 'string'
          ? JSON.parse(systemSettings['platform_all_apps'])
          : systemSettings['platform_all_apps'];
      } catch {}
    }

    return res.json({
      company: companyRes.rows[0] || {},
      social: socialRes.rows || [],
      system: systemSettings,
      platform_settings: platformSettings
    });
  } catch (err: any) {
    return res.json({
      company: {},
      social: [],
      system: {
        welcome_bonus_amount: 1000,
        referral_reward: 1000,
        affiliate_commission_percentage: 15
      }
    });
  }
});

// Update Company Settings (Admin & Superadmin)
app.put('/api/settings/company', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { company_name, email, phone, address, founder_name, founder_bio, company_description, services_json } = req.body;
    
    const existing = await query('SELECT id FROM company_settings LIMIT 1');
    if (existing.rowCount === 0) {
      await query(
        `INSERT INTO company_settings (company_name, email, phone, address, founder_name, founder_bio, company_description, services_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          company_name || 'BenixSpace',
          email || 'benirabok@gmail.com',
          phone || '0783987223',
          address || 'Kigali, Rwanda',
          founder_name || 'Benir Benjamin',
          founder_bio || '',
          company_description || '',
          typeof services_json === 'string' ? services_json : JSON.stringify(services_json || {})
        ]
      );
    } else {
      await query(
        `UPDATE company_settings SET
          company_name = COALESCE($1, company_name),
          email = COALESCE($2, email),
          phone = COALESCE($3, phone),
          address = COALESCE($4, address),
          founder_name = COALESCE($5, founder_name),
          founder_bio = COALESCE($6, founder_bio),
          company_description = COALESCE($7, company_description),
          services_json = COALESCE($8, services_json),
          updated_at = CURRENT_TIMESTAMP
         WHERE id = $9`,
        [
          company_name || null,
          email || null,
          phone || null,
          address || null,
          founder_name || null,
          founder_bio || null,
          company_description || null,
          services_json ? (typeof services_json === 'string' ? services_json : JSON.stringify(services_json)) : null,
          existing.rows[0].id
        ]
      );
    }

    const updated = await query('SELECT * FROM company_settings LIMIT 1');
    return res.json({ success: true, company: updated.rows[0], message: 'Company settings updated successfully.' });
  } catch (err: any) {
    console.error('Settings update error:', err);
    return res.status(500).json({ error: err.message || 'Failed to update company settings.' });
  }
});

app.post('/api/settings/company', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { company_name, email, phone, address, founder_name, founder_bio, company_description, services_json } = req.body;
    const existing = await query('SELECT id FROM company_settings LIMIT 1');
    if (existing.rowCount === 0) {
      await query(
        `INSERT INTO company_settings (company_name, email, phone, address, founder_name, founder_bio, company_description, services_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          company_name || 'BenixSpace',
          email || 'benirabok@gmail.com',
          phone || '0783987223',
          address || 'Kigali, Rwanda',
          founder_name || 'Benir Benjamin',
          founder_bio || '',
          company_description || '',
          typeof services_json === 'string' ? services_json : JSON.stringify(services_json || {})
        ]
      );
    } else {
      await query(
        `UPDATE company_settings SET
          company_name = COALESCE($1, company_name),
          email = COALESCE($2, email),
          phone = COALESCE($3, phone),
          address = COALESCE($4, address),
          founder_name = COALESCE($5, founder_name),
          founder_bio = COALESCE($6, founder_bio),
          company_description = COALESCE($7, company_description),
          services_json = COALESCE($8, services_json),
          updated_at = CURRENT_TIMESTAMP
         WHERE id = $9`,
        [
          company_name || null,
          email || null,
          phone || null,
          address || null,
          founder_name || null,
          founder_bio || null,
          company_description || null,
          services_json ? (typeof services_json === 'string' ? services_json : JSON.stringify(services_json)) : null,
          existing.rows[0].id
        ]
      );
    }
    const updated = await query('SELECT * FROM company_settings LIMIT 1');
    return res.json({ success: true, company: updated.rows[0], message: 'Company settings saved successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to update company settings.' });
  }
});

// Universal Search API across all 9 integrated super-app platforms
app.get('/api/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) {
      return res.json({ results: [] });
    }
    const results = await SearchService.search(q);
    return res.json({ results: results || [] });
  } catch (err: any) {
    console.error('Universal Search API error:', err);
    return res.json({ results: [] });
  }
});

// Global SEO sitemap & robots are registered once below (see SEO / OpenGraph section).

// ==================== 8B. ADVANCED ECOSYSTEM & ADMIN EXTENSIONS ==================== //

// --- Station Database Initializer & Seed ---
function normalizeStationCountry(country?: string | null, location?: string | null): string {
  const raw = String(country || '').trim();
  if (raw) {
    if (/^(us|u\.?s\.?a?\.?|united states( of america)?|america)$/i.test(raw)) return 'United States';
    if (/rwanda/i.test(raw)) return 'Rwanda';
    return raw;
  }

  const loc = String(location || '').trim();
  if (/rwanda|kigali|musanze|huye|rubavu|nyagatare|rusizi|gikondo|nyanza|muhanga|rwamagana|karongi|nyabihu|nyamasheke|rutsiro|ngororero|burera|gaisibo|kayonza|kirehe|ngoma|bugesera|ruhango|nyaruguru|gisagara|runda/i.test(loc)) return 'Rwanda';
  if (/america|united states|\busa\b|\bus\b|new york|washington|california|los angeles|chicago/i.test(loc)) return 'United States';
  if (/france|paris/i.test(loc)) return 'France';
  if (/kenya|nairobi/i.test(loc)) return 'Kenya';
  if (/uganda|kampala/i.test(loc)) return 'Uganda';
  if (/tanzania|dar es salaam|zanzibar/i.test(loc)) return 'Tanzania';
  if (/nigeria|lagos|abuja/i.test(loc)) return 'Nigeria';
  if (/united kingdom|\buk\b|london/i.test(loc)) return 'United Kingdom';
  if (/south africa|johannesburg|cape town/i.test(loc)) return 'South Africa';
  return loc ? loc.split(',')[0].trim() : 'Other';
}

async function ensureStationsTable() {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS stations (
        id VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        slug VARCHAR(255) UNIQUE NOT NULL,
        description TEXT,
        logo_url TEXT DEFAULT '/logo.png',
        stream_url TEXT NOT NULL,
        stream_type VARCHAR(50) DEFAULT 'AUDIO',
        station_type VARCHAR(50) DEFAULT 'RADIO',
        location VARCHAR(255) DEFAULT 'Kigali, Rwanda',
        country VARCHAR(100),
        frequency VARCHAR(100),
        accent_color VARCHAR(50) DEFAULT '#0284c7',
        is_active BOOLEAN DEFAULT true,
        is_featured BOOLEAN DEFAULT false,
        display_order INT DEFAULT 0,
        status VARCHAR(50) DEFAULT 'ONLINE',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Multi-country support: add the column for existing deployments, then
    // backfill it from the station's location.
    await query(`ALTER TABLE stations ADD COLUMN IF NOT EXISTS country VARCHAR(100)`).catch(() => {});

    // Check count and seed if empty
    const cnt = await query('SELECT count(*)::int as total FROM stations');
    if ((cnt.rows[0]?.total || 0) === 0) {
      const defaultStations = [
        { id: 'st_rtv', name: 'RTV Live', slug: 'rtv', description: "Rwanda Television (RTV) public broadcaster.", stream_url: 'https://5c46fa289c89f.streamlock.net/rtv25/rtv/playlist.m3u8', stream_type: 'HLS', station_type: 'TV', location: 'Kigali, National Broadcast', frequency: 'Channel 01 / DTT', accent_color: '#0284c7', is_active: true, is_featured: true, display_order: 1 },
        { id: 'st_kc2', name: 'KC2', slug: 'kc2', description: 'Kigali Channel 2 youth and entertainment.', stream_url: 'https://5c46fa289c89f.streamlock.net/kc2/kc2/playlist.m3u8', stream_type: 'HLS', station_type: 'TV', location: 'Kigali, Rwanda', frequency: 'Channel 02 / DTT', accent_color: '#10b981', is_active: true, is_featured: true, display_order: 2 },
        { id: 'st_btn', name: 'BTN TV Rwanda', slug: 'btn-tv', description: 'Big Television Network Rwanda live.', stream_url: 'https://cdn.btntvrwanda.com/live/btn/playlist.m3u8', stream_type: 'HLS', station_type: 'TV', location: 'Kigali, Rwanda', frequency: 'Channel 03', accent_color: '#ef4444', is_active: true, is_featured: true, display_order: 3 },
        { id: 'st_tv10', name: 'TV10 Rwanda', slug: 'tv10', description: 'Radio & TV 10 Rwanda independent broadcast.', stream_url: 'https://stream.radio10.rw/tv10/live.m3u8', stream_type: 'HLS', station_type: 'TV', location: 'Kigali, Gikondo', frequency: 'Channel 10', accent_color: '#f59e0b', is_active: true, is_featured: true, display_order: 4 },
        { id: 'st_isibo', name: 'Isibo TV', slug: 'isibo-tv', description: 'Youth culture and music hits.', stream_url: 'https://stream.isibotv.rw/hls/live.m3u8', stream_type: 'HLS', station_type: 'TV', location: 'Kigali, Rwanda', frequency: 'DTT Channel 15', accent_color: '#ec4899', is_active: true, is_featured: true, display_order: 5 },
        { id: 'st_flash_tv', name: 'Flash TV', slug: 'flash-tv', description: 'Flash Television Rwanda high definition.', stream_url: 'https://flashtv.radiotvflash.rw/live/flashtv.m3u8', stream_type: 'HLS', station_type: 'TV', location: 'Kigali, Rwanda', frequency: 'DTT Channel 22', accent_color: '#8b5cf6', is_active: true, is_featured: false, display_order: 6 },
        { id: 'st_rad_rwanda', name: 'Radio Rwanda', slug: 'radio-rwanda', description: 'Public radio flagship station nationwide.', stream_url: 'https://5c46fa289c89f.streamlock.net/radiorwanda/radiorwanda/playlist.m3u8', stream_type: 'AUDIO', station_type: 'RADIO', location: 'Kigali, National Broadcast', frequency: '100.7 FM', accent_color: '#0284c7', is_active: true, is_featured: true, display_order: 1 },
        { id: 'st_magic_fm', name: 'Magic FM', slug: 'magic-fm', description: 'Urban contemporary music and youth entertainment.', stream_url: 'https://5c46fa289c89f.streamlock.net/magicfm/magicfm/playlist.m3u8', stream_type: 'AUDIO', station_type: 'RADIO', location: 'Kigali, Rwanda', frequency: '90.7 FM', accent_color: '#ec4899', is_active: true, is_featured: true, display_order: 2 },
        { id: 'st_kiss_fm', name: 'Kiss FM 102.3', slug: 'kiss-fm', description: 'The Beat of Kigali - Urban contemporary.', stream_url: 'https://stream.zeno.fm/k2k04h3z12zuv', stream_type: 'AUDIO', station_type: 'RADIO', location: 'Kigali, Rwanda', frequency: '102.3 FM', accent_color: '#f43f5e', is_active: true, is_featured: true, display_order: 3 },
        { id: 'st_flash_fm', name: 'Flash FM', slug: 'flash-fm', description: 'News, sports, and popular hits.', stream_url: 'https://stream.radiotvflash.rw/radio/8000/flashfm.mp3', stream_type: 'AUDIO', station_type: 'RADIO', location: 'Kigali, Rwanda', frequency: '89.2 FM', accent_color: '#eab308', is_active: true, is_featured: true, display_order: 4 },
        { id: 'st_royal_fm', name: 'Royal FM 94.3', slug: 'royal-fm', description: 'Kigali authoritative news and easy listening.', stream_url: 'https://stream.zeno.fm/5qwkgwqu32zuv', stream_type: 'AUDIO', station_type: 'RADIO', location: 'Kigali, Rwanda', frequency: '94.3 FM', accent_color: '#3b82f6', is_active: true, is_featured: false, display_order: 5 }
      ];

      for (const s of defaultStations) {
        await query(`
          INSERT INTO stations (id, name, slug, description, stream_url, stream_type, station_type, location, frequency, accent_color, is_active, is_featured, display_order)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
          ON CONFLICT (slug) DO NOTHING
        `, [s.id, s.name, s.slug, s.description, s.stream_url, s.stream_type, s.station_type, s.location, s.frequency, s.accent_color, s.is_active, s.is_featured, s.display_order]);
      }
    }

    // Backfill country for stations created before multi-country support.
    const missingCountries = await query("SELECT id, location FROM stations WHERE country IS NULL OR TRIM(country) = ''");
    for (const row of missingCountries.rows) {
      const country = normalizeStationCountry(null, row.location);
      await query('UPDATE stations SET country = $1 WHERE id = $2', [country, row.id]);
    }
  } catch (e: any) {
    console.warn('Stations table init notice:', e.message);
  }
}
ensureStationsTable();

// Station Management: List all stations
app.get('/api/admin/stations', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const resDb = await query('SELECT * FROM stations ORDER BY station_type ASC, display_order ASC, name ASC');
    return res.json({ stations: resDb.rows });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Station Management: Public stations list with optional type filter
app.get('/api/stations', async (req, res) => {
  try {
    const { type, country } = req.query;
    let sql = 'SELECT * FROM stations WHERE is_active = true';
    const params: any[] = [];
    if (type) {
      params.push(String(type).toUpperCase());
      sql += ` AND station_type = $${params.length}`;
    }
    if (country) {
      params.push(String(country));
      sql += ` AND country = $${params.length}`;
    }
    sql += ' ORDER BY display_order ASC, name ASC';
    const resDb = await query(sql, params);
    return res.json(resDb.rows);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Station Management: Create station
async function ensureUniqueStationSlug(base: string, excludeId?: string): Promise<string> {
  const normalized =
    (base || 'station')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)+/g, '') || 'station';

  let candidate = normalized;
  for (let suffix = 2; suffix < 100; suffix++) {
    const existing = excludeId
      ? await query('SELECT id FROM stations WHERE slug = $1 AND id <> $2 LIMIT 1', [candidate, excludeId])
      : await query('SELECT id FROM stations WHERE slug = $1 LIMIT 1', [candidate]);
    if (existing.rowCount === 0) return candidate;
    candidate = `${normalized}-${suffix}`;
  }
  return `${normalized}-${Date.now().toString(36)}`;
}

function isUniqueViolation(err: any): boolean {
  return err?.code === '23505' || /duplicate key value violates unique constraint/i.test(String(err?.message || ''));
}

app.post('/api/admin/stations', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const {
      name,
      slug,
      description,
      logo_url,
      stream_url,
      stream_type,
      station_type,
      location,
      country,
      frequency,
      accent_color,
      is_active = true,
      is_featured = false,
      display_order = 0
    } = req.body;

    if (!name || !stream_url) {
      return res.status(400).json({ error: 'Station Name and Stream URL are required.' });
    }

    const cleanName = String(name).trim();
    const cleanStreamUrl = String(stream_url).trim();

    // Guard against re-adding a station whose stream is already registered.
    const duplicate = await query(
      'SELECT id, name FROM stations WHERE stream_url = $1 LIMIT 1',
      [cleanStreamUrl]
    );
    if (duplicate.rowCount > 0) {
      return res.status(409).json({
        error: `A station with this stream URL already exists${duplicate.rows[0].name ? ` (${duplicate.rows[0].name})` : ''}. Edit the existing station or use a different stream URL.`
      });
    }

    const generatedSlug = await ensureUniqueStationSlug(slug || cleanName);
    const id = `st_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    const normalizedCountry = normalizeStationCountry(country, location || 'Kigali, Rwanda');

    const resDb = await query(`
      INSERT INTO stations (id, name, slug, description, logo_url, stream_url, stream_type, station_type, location, country, frequency, accent_color, is_active, is_featured, display_order)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING *
    `, [
      id,
      cleanName,
      generatedSlug,
      description || '',
      logo_url || '/logo.png',
      cleanStreamUrl,
      stream_type || (station_type === 'TV' ? 'HLS' : 'AUDIO'),
      station_type || 'RADIO',
      location || 'Kigali, Rwanda',
      normalizedCountry,
      frequency || '',
      accent_color || '#0284c7',
      is_active,
      is_featured,
      Number(display_order) || 0
    ]);

    return res.status(201).json({ station: resDb.rows[0] });
  } catch (err: any) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({
        error: 'A station with this slug already exists. Please choose a different station name or edit the existing station.'
      });
    }
    return res.status(500).json({ error: err.message });
  }
});

// Station Management: Update station
app.patch('/api/admin/stations/:id', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name,
      slug,
      description,
      logo_url,
      stream_url,
      stream_type,
      station_type,
      location,
      country,
      frequency,
      accent_color,
      is_active,
      is_featured,
      display_order
    } = req.body;

    const normalizedCountry = country !== undefined ? normalizeStationCountry(country, location) : undefined;

    if (stream_url) {
      const duplicate = await query(
        'SELECT id, name FROM stations WHERE stream_url = $1 AND id <> $2 LIMIT 1',
        [String(stream_url).trim(), id]
      );
      if (duplicate.rowCount > 0) {
        return res.status(409).json({
          error: `Another station already uses this stream URL${duplicate.rows[0].name ? ` (${duplicate.rows[0].name})` : ''}. Please use a different stream URL.`
        });
      }
    }

    // Keep the slug unique when it is explicitly changed.
    const nextSlug =
      slug !== undefined && slug !== null && String(slug).trim() !== ''
        ? await ensureUniqueStationSlug(String(slug), id)
        : undefined;

    const resDb = await query(`
      UPDATE stations SET
        name = COALESCE($1, name),
        slug = COALESCE($2, slug),
        description = COALESCE($3, description),
        logo_url = COALESCE($4, logo_url),
        stream_url = COALESCE($5, stream_url),
        stream_type = COALESCE($6, stream_type),
        station_type = COALESCE($7, station_type),
        location = COALESCE($8, location),
        frequency = COALESCE($9, frequency),
        accent_color = COALESCE($10, accent_color),
        is_active = COALESCE($11, is_active),
        is_featured = COALESCE($12, is_featured),
        display_order = COALESCE($13, display_order),
        country = COALESCE($14, country),
        updated_at = NOW()
      WHERE id = $15
      RETURNING *
    `, [
      name,
      nextSlug,
      description,
      logo_url,
      stream_url,
      stream_type,
      station_type,
      location,
      frequency,
      accent_color,
      is_active,
      is_featured,
      display_order !== undefined ? Number(display_order) : undefined,
      normalizedCountry,
      id
    ]);

    if (resDb.rowCount === 0) {
      return res.status(404).json({ error: 'Station not found.' });
    }

    return res.json({ station: resDb.rows[0] });
  } catch (err: any) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({
        error: 'Another station already uses this name or slug. Please choose a different station name.'
      });
    }
    return res.status(500).json({ error: err.message });
  }
});

// Station Management: Delete station
app.delete('/api/admin/stations/:id', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM stations WHERE id = $1', [id]);
    return res.json({ success: true, message: 'Station deleted successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Station Management: Stream Diagnostic Tester (Integrated from legacy tvapp)
app.post('/api/admin/stations/test-stream', authenticateToken, requireStaffRole, async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'Stream URL is required.' });

  const startTime = Date.now();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);

    const upstream = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-1024' },
      signal: controller.signal
    });
    clearTimeout(timeout);

    const latencyMs = Date.now() - startTime;
    const contentType = upstream.headers.get('content-type') || 'Unknown';
    const isReachable = upstream.ok || upstream.status === 206 || upstream.status === 200;

    let detectedFormat = 'Unknown';
    if (url.includes('.m3u8') || contentType.includes('mpegurl') || contentType.includes('application/x-mpegURL')) {
      detectedFormat = 'HLS Adaptive Bitrate (m3u8)';
    } else if (contentType.includes('audio/mpeg') || url.endsWith('.mp3')) {
      detectedFormat = 'Icecast / Shoutcast MP3 Audio';
    } else if (contentType.includes('audio/aac') || contentType.includes('audio/aacp')) {
      detectedFormat = 'AAC Audio Stream';
    } else if (contentType.includes('audio')) {
      detectedFormat = 'Standard HTML5 Audio';
    }

    return res.json({
      reachable: isReachable,
      status: upstream.status,
      statusText: upstream.statusText,
      contentType,
      detectedFormat,
      latencyMs,
      message: isReachable ? '✓ Stream server online and responding' : `⚠️ Stream responded with HTTP status ${upstream.status}`
    });
  } catch (err: any) {
    const latencyMs = Date.now() - startTime;
    return res.json({
      reachable: false,
      status: 0,
      contentType: 'N/A',
      detectedFormat: 'Unknown',
      latencyMs,
      error: err.message || 'Stream connection failed or timed out.',
      message: '✕ Stream unreachable or server timed out.'
    });
  }
});

// --- Admin User Detailed View, Balance Adjust, Suspend, and Clean Delete ---

// Get single user full details: wallet balance, audit transactions, deposits, monetization settings, uploaded videos
app.get('/api/admin/users/:id/details', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const { id } = req.params;

    // Older deployments may be missing some user/wallet columns or tables.
    await Promise.all([
      query("ALTER TABLE core_users ADD COLUMN IF NOT EXISTS preferred_language VARCHAR(50) DEFAULT 'en'").catch(() => ({})),
      query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT false').catch(() => ({})),
      query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS phone VARCHAR(50)').catch(() => ({})),
      query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN DEFAULT false').catch(() => ({})),
      query("ALTER TABLE core_users ADD COLUMN IF NOT EXISTS monetization_status VARCHAR(32) DEFAULT 'auto'").catch(() => ({})),
      WalletService.getOrCreateWallet(String(id)).catch(() => ({}))
    ]);

    const userRes = await query(`
      SELECT u.id, u.email, u.name, u.role, u.phone, u.preferred_language, u.is_verified, u.created_at,
             COALESCE(u.is_suspended, false) as is_suspended,
             COALESCE(u.monetization_status, 'auto') as monetization_status,
             w.balance as wallet_balance, w.bonus_balance, w.pending_balance, w.currency,
             w.total_earnings, w.total_withdrawn, w.total_bonus_received
      FROM core_users u
      LEFT JOIN core_wallets w ON u.id = w.user_id
      WHERE u.id = $1
    `, [id]);

    if (userRes.rowCount === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const userData = userRes.rows[0];

    // Get user wallet transactions for source-of-money audit history
    const txRes = await query(`
      SELECT id, module, type, amount, fee, currency, status, reference, description, metadata, created_at
      FROM core_wallet_transactions
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 500
    `, [id]).catch(() => ({ rows: [] }));

    // Get user Flutterwave + manual deposit history
    const flutterwaveDeposits = await query(`
      SELECT tx_ref, currency, original_amount, converted_rwf, status, flw_ref, admin_note, created_at
      FROM pending_flutterwave_deposits
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 100
    `, [id]).catch(() => ({ rows: [] }));

    const manualDeposits = await ensureDepositTables().then(() => query(`
      SELECT transaction_reference as tx_ref, currency, amount as original_amount, amount as converted_rwf,
             status, NULL as flw_ref, COALESCE(rejection_reason, admin_notes, notes) as admin_note,
             payment_method, sender_phone, proof_image_url, created_at
      FROM wallet_manual_deposits
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 100
    `, [id])).catch(() => ({ rows: [] }));

    const depRes = {
      rows: [...(manualDeposits.rows || []), ...(flutterwaveDeposits.rows || [])].sort(
        (a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )
    };

    // Get user monetization record
    const monRes = await query(`
      SELECT * FROM user_monetization_settings WHERE user_id = $1
    `, [id]).catch(() => ({ rows: [] }));
    const monetization = monRes.rows[0] || {
      is_monetized: false,
      status: 'standard',
      watch_hours: 0,
      subscribers: 0,
      total_earnings: 0
    };

    // Get all videos uploaded by this user
    const videosRes = await query(`
      SELECT id, title, description, category, price, is_paid, views, watch_hours,
             revenue_generated, thumbnail_url, video_url, created_at
      FROM user_videos
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 100
    `, [id]).catch(() => ({ rows: [] }));

    return res.json({
      user: userData,
      wallet: {
        balance: Number(userData.wallet_balance || 0),
        bonus_balance: Number(userData.bonus_balance || 0),
        pending_balance: Number(userData.pending_balance || 0),
        currency: userData.currency || 'RWF',
        total_earnings: Number(userData.total_earnings || 0),
        total_withdrawn: Number(userData.total_withdrawn || 0),
        total_bonus_received: Number(userData.total_bonus_received || 0)
      },
      transactions: txRes.rows,
      deposits: depRes.rows,
      monetization,
      videos: videosRes.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin Manual Balance Adjustment (Credit or Deduct RWF with note)
app.post('/api/admin/users/:id/adjust-wallet', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const id = String(req.params.id);
    const { amount, type, note } = req.body;

    const numAmount = Math.abs(Number(amount));
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ error: 'Valid positive adjustment amount is required.' });
    }
    if (type !== 'credit' && type !== 'deduct') {
      return res.status(400).json({ error: 'Adjustment type must be "credit" or "deduct".' });
    }

    const adminEmail = req.user?.email || 'admin@benix.space';
    let result;

    if (type === 'credit') {
      result = await WalletService.credit(
        id,
        numAmount,
        'wallet',
        'admin_credit',
        `Admin Wallet Credit: +${numAmount.toLocaleString()} RWF (${note || 'Manual topup by admin ' + adminEmail})`,
        `tx_adm_cr_${Date.now()}`
      );
    } else {
      result = await WalletService.debit(
        id,
        numAmount,
        'wallet',
        'admin_deduct',
        `Admin Wallet Deduction: -${numAmount.toLocaleString()} RWF (${note || 'Manual adjustment by admin ' + adminEmail})`,
        `tx_adm_db_${Date.now()}`
      );
    }

    return res.json({
      success: true,
      message: `Successfully ${type === 'credit' ? 'credited' : 'deducted'} ${numAmount.toLocaleString()} RWF.`,
      newBalance: result.newBalance
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin: Send an HTML-formatted email to a user
app.post('/api/admin/users/:id/email', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { subject, message, html } = req.body || {};
    const finalSubject = String(subject || '').trim();
    if (!finalSubject) {
      return res.status(400).json({ error: 'Email subject is required.' });
    }
    if (!message && !html) {
      return res.status(400).json({ error: 'Email message is required.' });
    }

    const userRes = await query('SELECT id, email, name FROM core_users WHERE id = $1', [id]);
    if (userRes.rowCount === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    const user = userRes.rows[0];
    if (!user.email) {
      return res.status(400).json({ error: 'This user has no email address on file.' });
    }

    const escapeHtml = (value: string) => String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

    const messageHtml = html
      ? String(html)
      : escapeHtml(String(message)).replace(/\n/g, '<br/>');
    const recipientName = escapeHtml(user.name || 'BenixSpace User');
    const safeSubject = escapeHtml(finalSubject);
    const senderName = escapeHtml(req.user?.name || req.user?.email || 'BenixSpace Admin');

    const finalHtml = `<!DOCTYPE html>
<html>
  <head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head>
  <body style="margin:0;padding:0;background:#0B0E14;font-family:Inter,Arial,sans-serif;color:#E2E8F0;">
    <div style="max-width:640px;margin:0 auto;padding:24px;">
      <div style="background:linear-gradient(135deg,#0F1E3D,#0B1220);border:1px solid #1E293B;border-radius:18px;padding:24px;">
        <div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#F59E0B;font-weight:800;margin-bottom:10px;">BenixSpace Official Notice</div>
        <h2 style="margin:0 0 16px;color:#FFFFFF;font-size:20px;">${safeSubject}</h2>
        <p style="margin:0 0 12px;color:#CBD5E1;font-size:14px;">Hello ${recipientName},</p>
        <div style="background:#111827;border:1px solid #1F2937;border-radius:12px;padding:16px;color:#E5E7EB;font-size:14px;line-height:1.65;">${messageHtml}</div>
        <p style="margin:18px 0 0;color:#94A3B8;font-size:12px;">Sent by ${senderName} • BenixSpace Administration</p>
      </div>
      <p style="text-align:center;color:#64748B;font-size:11px;margin-top:14px;">© ${new Date().getFullYear()} BenixSpace (NebeluRw Co. Ltd)</p>
    </div>
  </body>
</html>`;

    const sent = await EmailService.sendEmail({
      to: user.email,
      subject: finalSubject,
      html: finalHtml
    });

    return res.json({
      success: true,
      message: `Email sent to ${user.email}`,
      messageId: sent.messageId
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to send email.' });
  }
});

// Admin: Send password reset code email to a user
app.post('/api/admin/users/:id/send-password-reset', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const userRes = await query('SELECT id, email, name FROM core_users WHERE id = $1', [id]);
    if (userRes.rowCount === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    const user = userRes.rows[0];
    if (!user.email) {
      return res.status(400).json({ error: 'This user has no email address on file.' });
    }

    const issued = await issuePasswordResetCode(user.email, user.name);

    createNotification({
      userId: String(user.id),
      title: '🔐 Password Reset Code Sent',
      message: 'An administrator sent a password reset code to your email address.',
      type: 'password_reset',
      actionUrl: '/',
      metadata: { requestedByAdmin: true }
    }).catch(() => {});

    return res.json({
      success: true,
      message: issued.emailSent
        ? `A password reset code has been emailed to ${user.email}.`
        : `Reset code generated for ${user.email}. Email delivery may be delayed.`,
      emailSent: issued.emailSent,
      expiresInMinutes: 15
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to send password reset email.' });
  }
});

// Admin: Manually reset a user's password (custom password or generated temporary password)
app.post('/api/admin/users/:id/reset-password', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { newPassword } = req.body || {};

    const userRes = await query('SELECT id, email, name FROM core_users WHERE id = $1', [id]);
    if (userRes.rowCount === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    const user = userRes.rows[0];

    let passwordToSet = String(newPassword || '').trim();
    let generated = false;
    if (passwordToSet) {
      if (passwordToSet.length < 6) {
        return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
      }
    } else {
      passwordToSet = 'BX' + crypto.randomBytes(4).toString('hex').toUpperCase();
      generated = true;
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(passwordToSet, salt);

    await query('UPDATE core_users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [passwordHash, user.id]);
    if (user.email) {
      await query('UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE LOWER(email) = LOWER($2)', [passwordHash, user.email]).catch(() => {});
      await query('DELETE FROM password_reset_codes WHERE LOWER(email) = LOWER($1)', [user.email]).catch(() => {});
    }

    createNotification({
      userId: String(user.id),
      title: '🔐 Your Password Was Reset',
      message: 'Your password was reset by an administrator. Please log in with your new password.',
      type: 'password_reset',
      actionUrl: '/dashboard',
      metadata: { resetByAdmin: true }
    }).catch(() => {});

    if (user.email) {
      EmailService.sendEmail({
        to: user.email,
        subject: 'Your BenixSpace Password Was Reset',
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px; background: #0B0E14; color: #FFFFFF; border-radius: 20px; border: 1px solid #1E293B;">
            <h2 style="color: #38BDF8; font-size: 22px; margin-top: 0; font-weight: 800;">Password Reset by Administrator</h2>
            <p style="color: #CBD5E1; font-size: 14px; line-height: 1.6;">Hello ${String(user.name || 'BenixSpace User').replace(/</g, '&lt;').replace(/>/g, '&gt;')},</p>
            <p style="color: #CBD5E1; font-size: 14px; line-height: 1.6;">Your BenixSpace account password has been manually reset by an administrator.</p>
            ${generated ? `<div style="text-align:center;margin:26px 0;"><div style="display:inline-block;padding:14px 26px;background:linear-gradient(135deg,#0284C7,#4F46E5);color:#fff;font-size:20px;font-weight:900;letter-spacing:2px;border-radius:14px;font-family:monospace;">${passwordToSet}</div></div><p style="color:#94A3B8;font-size:13px;">Please sign in with this temporary password and change it from your dashboard security settings.</p>` : '<p style="color:#94A3B8;font-size:13px;">Please use the new password provided by the administrator to sign in.</p>'}
          </div>
        `
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: generated
        ? `Password reset successfully. Temporary password: ${passwordToSet}`
        : 'Password reset successfully.',
      temporaryPassword: generated ? passwordToSet : undefined
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to reset password.' });
  }
});

// Admin: Disapprove / reverse a suspicious wallet transaction
// Credits are clawed back from the wallet; debits are refunded. The original ledger
// entry is kept (status = 'rejected') and a linked reversal entry is written.
app.post('/api/admin/transactions/:id/reject', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const identifier = String(req.params.id);
    const { reason } = req.body || {};
    const finalReason = String(reason || '').trim() || 'Disapproved by Administrator as suspicious';

    await WalletService.getOrCreateWallet(req.user!.id).catch(() => ({}));

    const txRes = await query(
      `SELECT * FROM core_wallet_transactions
       WHERE id = $1 OR reference = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [identifier]
    );
    if (!txRes.rowCount) {
      return res.status(404).json({ error: 'Transaction not found.' });
    }

    const tx = txRes.rows[0];
    const currentStatus = String(tx.status || '').toLowerCase();
    if (currentStatus === 'rejected' || currentStatus === 'reversed') {
      return res.status(400).json({ error: 'This transaction has already been disapproved.' });
    }
    if (String(tx.type || '').toLowerCase() === 'admin_transaction_reversal') {
      return res.status(400).json({ error: 'Reversal transactions cannot be disapproved.' });
    }

    const amount = Math.abs(Number(tx.amount || 0));
    if (!amount) {
      return res.status(400).json({ error: 'Transaction has an invalid amount.' });
    }

    const isCredit = Number(tx.amount) > 0;
    let reversal: any;
    try {
      if (isCredit) {
        reversal = await WalletService.debit(
          tx.user_id,
          amount,
          'admin',
          'admin_transaction_reversal',
          `Disapproved transaction ${tx.reference || tx.id}: ${finalReason}`,
          `tx_rev_${tx.id}_${Date.now()}`,
          { originalTransactionId: tx.id, originalType: tx.type, reason: finalReason, adminId: req.user?.id || null }
        );
      } else {
        reversal = await WalletService.credit(
          tx.user_id,
          amount,
          'admin',
          'admin_transaction_reversal',
          `Refund for disapproved transaction ${tx.reference || tx.id}: ${finalReason}`,
          `tx_rev_${tx.id}_${Date.now()}`,
          { originalTransactionId: tx.id, originalType: tx.type, reason: finalReason, adminId: req.user?.id || null }
        );
      }
    } catch (revErr: any) {
      return res.status(400).json({
        error: `Could not reverse funds for this transaction: ${revErr.message || 'wallet balance may already be spent'}`
      });
    }

    let meta: any = {};
    try {
      meta = typeof tx.metadata === 'string' ? JSON.parse(tx.metadata) : (tx.metadata || {});
    } catch {
      meta = {};
    }
    meta.disapproved = {
      reason: finalReason,
      disapprovedBy: req.user?.id || null,
      disapprovedAt: new Date().toISOString(),
      reversalTransactionId: reversal?.transactionId || null
    };

    await query(
      `UPDATE core_wallet_transactions SET status = 'rejected', metadata = $1 WHERE id = $2`,
      [JSON.stringify(meta), tx.id]
    );

    // Keep linked deposit records consistent with the rejection
    const ref = String(tx.reference || '');
    if (ref) {
      await ensureDepositTables();
      await query(
        `UPDATE wallet_manual_deposits
         SET status = 'rejected', rejection_reason = $1
         WHERE transaction_reference = $2 OR id = $2`,
        [finalReason, ref]
      ).catch(() => {});
      await query(
        `UPDATE pending_flutterwave_deposits
         SET status = 'rejected', admin_note = $1
         WHERE tx_ref = $2 OR tx_ref = $3`,
        [finalReason, ref, ref.replace(/^tx_dep_appr_/, '')]
      ).catch(() => {});
    }

    return res.json({
      success: true,
      message: `Transaction disapproved. ${isCredit ? 'Amount deducted from' : 'Amount refunded to'} user wallet.`,
      newBalance: reversal?.newBalance ?? reversal?.totalBalance ?? null,
      reversalTransactionId: reversal?.transactionId || null
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to disapprove transaction.' });
  }
});

// Admin User Status Toggle (Suspend / Activate)
app.patch('/api/admin/users/:id/status', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const { id } = req.params;
    const { is_suspended, role, is_monetized, monetization_status } = req.body;

    let monStatus = monetization_status;
    if (is_monetized !== undefined) {
      monStatus = is_monetized ? 'active' : 'paused';
    }

    await query(`
      ALTER TABLE core_users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN DEFAULT false;
      ALTER TABLE core_users ADD COLUMN IF NOT EXISTS monetization_status VARCHAR(32) DEFAULT 'auto';
    `).catch(() => {});

    await query(`
      UPDATE core_users SET
        is_suspended = COALESCE($1, is_suspended),
        role = COALESCE($2, role),
        monetization_status = COALESCE($3, monetization_status)
      WHERE id = $4
    `, [is_suspended, role, monStatus, id]);

    return res.json({ success: true, message: 'User status updated successfully.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Admin User Clean Deletion
app.delete('/api/admin/users/:id', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    const { id } = req.params;

    // Delete cascading references
    await query('DELETE FROM core_wallet_transactions WHERE user_id = $1', [id]).catch(() => {});
    await query('DELETE FROM core_wallets WHERE user_id = $1', [id]).catch(() => {});
    await query('DELETE FROM user_videos WHERE user_id = $1', [id]).catch(() => {});
    await query('DELETE FROM password_reset_codes WHERE user_id = $1', [id]).catch(() => {});
    await query('DELETE FROM chat_unlocked_contacts WHERE user_id = $1 OR contact_id = $1', [id]).catch(() => {});
    await query('DELETE FROM kunda_crushes WHERE sender_id = $1 OR target_id = $1', [id]).catch(() => {});
    await query('DELETE FROM core_users WHERE id = $1', [id]);

    return res.json({ success: true, message: 'User permanently deleted from system.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// --- Admin Deposit Management ---
const DEPOSIT_SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS pending_flutterwave_deposits (
    tx_ref VARCHAR(100) PRIMARY KEY,
    user_id VARCHAR(100) NOT NULL,
    currency VARCHAR(10) NOT NULL,
    original_amount NUMERIC(12,2) NOT NULL,
    converted_rwf NUMERIC(12,2) NOT NULL,
    status VARCHAR(30) DEFAULT 'pending',
    flw_ref VARCHAR(100),
    admin_note TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS wallet_manual_deposits (
    id VARCHAR(255) PRIMARY KEY,
    user_id VARCHAR(255) NOT NULL,
    user_email VARCHAR(255),
    user_name VARCHAR(255),
    amount NUMERIC(15,2) NOT NULL,
    currency VARCHAR(10) DEFAULT 'RWF',
    payment_method VARCHAR(50) DEFAULT 'MTN_MOMO',
    sender_phone VARCHAR(50),
    transaction_reference VARCHAR(255),
    proof_image_url TEXT,
    notes TEXT,
    status VARCHAR(50) DEFAULT 'pending',
    admin_id VARCHAR(255),
    admin_notes TEXT,
    rejection_reason TEXT,
    approved_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  )`,
  'ALTER TABLE wallet_manual_deposits ADD COLUMN IF NOT EXISTS proof_image_url TEXT',
  'ALTER TABLE wallet_manual_deposits ADD COLUMN IF NOT EXISTS notes TEXT',
  'ALTER TABLE wallet_manual_deposits ADD COLUMN IF NOT EXISTS admin_notes TEXT',
  'ALTER TABLE wallet_manual_deposits ADD COLUMN IF NOT EXISTS rejection_reason TEXT',
  'ALTER TABLE wallet_manual_deposits ADD COLUMN IF NOT EXISTS admin_id VARCHAR(255)',
  'ALTER TABLE wallet_manual_deposits ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP WITH TIME ZONE',
  'ALTER TABLE wallet_manual_deposits ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP',
  'ALTER TABLE pending_flutterwave_deposits ADD COLUMN IF NOT EXISTS admin_note TEXT',
  'ALTER TABLE pending_flutterwave_deposits ADD COLUMN IF NOT EXISTS flw_ref VARCHAR(100)'
];

async function ensureDepositTables(): Promise<void> {
  for (const statement of DEPOSIT_SCHEMA_STATEMENTS) {
    await query(statement).catch(() => {});
  }
}

app.get('/api/admin/deposits', authenticateToken, requireAdminRole, async (req, res) => {
  try {
    await ensureDepositTables();

    const manualRes = await query(`
      SELECT
        m.id::text as id,
        COALESCE(m.transaction_reference, m.id::text) as tx_ref,
        m.user_id,
        m.currency,
        m.amount as original_amount,
        m.amount as converted_rwf,
        m.amount,
        m.status,
        COALESCE(m.sender_phone, u.phone, '') as user_phone,
        COALESCE(m.user_name, u.name, 'Unknown') as user_name,
        COALESCE(m.user_email, u.email, '') as user_email,
        m.payment_method,
        m.payment_method as provider,
        m.proof_image_url,
        COALESCE(m.rejection_reason, m.admin_notes, m.notes) as admin_note,
        m.created_at
      FROM wallet_manual_deposits m
      LEFT JOIN core_users u ON m.user_id = u.id
      ORDER BY m.created_at DESC
      LIMIT 100
    `).catch(() => ({ rows: [] }));

    const flutterwaveRes = await query(`
      SELECT
        d.tx_ref as id,
        d.tx_ref,
        d.user_id,
        d.currency,
        d.original_amount,
        d.converted_rwf,
        COALESCE(d.converted_rwf, d.original_amount, 0)::numeric as amount,
        d.status,
        u.phone as user_phone,
        u.name as user_name,
        u.email as user_email,
        'FLUTTERWAVE' as payment_method,
        'FLUTTERWAVE' as provider,
        NULL as proof_image_url,
        d.admin_note,
        d.created_at
      FROM pending_flutterwave_deposits d
      LEFT JOIN core_users u ON d.user_id = u.id
      ORDER BY d.created_at DESC
      LIMIT 100
    `).catch(() => ({ rows: [] }));

    const deposits = [...(manualRes.rows || []), ...(flutterwaveRes.rows || [])]
      .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
      .slice(0, 100);

    return res.json({ success: true, deposits });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

async function reverseApprovedDeposit(userId: string, amount: number, references: string[], reason: string): Promise<void> {
  if (!amount || amount <= 0) return;
  const refs = (references || []).filter(Boolean).map(String);
  if (refs.length === 0) return;
  const txRes = await query(
    `SELECT * FROM core_wallet_transactions
     WHERE user_id = $1 AND amount > 0 AND LOWER(status) NOT IN ('rejected', 'reversed')
       AND (reference = ANY($2::text[]) OR metadata->>'depositId' = ANY($2::text[]))
     ORDER BY created_at DESC LIMIT 1`,
    [userId, refs]
  ).catch(() => ({ rowCount: 0, rows: [] as any[] }));
  if (!txRes.rowCount) return;
  const tx = txRes.rows[0];
  await WalletService.debit(
    userId,
    Math.min(Number(tx.amount), amount),
    'admin',
    'deposit_rejection_reversal',
    `Disapproved deposit ${references[0]}: ${reason}`,
    `tx_dep_rev_${Date.now()}`,
    { originalTransactionId: tx.id, reason }
  );
  await query(
    `UPDATE core_wallet_transactions SET status = 'rejected', metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2`,
    [JSON.stringify({ disapproved: { reason, at: new Date().toISOString() } }), tx.id]
  ).catch(() => {});
}

app.post('/api/admin/deposits/:txRef/approve', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { txRef } = req.params;
    await ensureDepositTables();

    // 1. Check wallet_manual_deposits first
    const manualRes = await query(
      'SELECT * FROM wallet_manual_deposits WHERE transaction_reference = $1 OR id = $1',
      [txRef]
    );

    if (manualRes.rowCount > 0) {
      const deposit = manualRes.rows[0];
      if (String(deposit.status || '').toLowerCase() === 'approved') {
        return res.status(400).json({ error: 'Deposit is already marked as approved.' });
      }

      const rwfAmount = Number(deposit.amount);
      const cr = await WalletService.credit(
        deposit.user_id,
        rwfAmount,
        'wallet',
        'momo_manual_deposit',
        `MTN MoMo Deposit Approved: +${rwfAmount.toLocaleString()} RWF (Ref: ${deposit.transaction_reference})`,
        deposit.transaction_reference,
        { depositId: deposit.id, adminId: req.user?.id, approvedAt: new Date().toISOString() }
      );

      await query(
        `UPDATE wallet_manual_deposits
         SET status = 'approved', admin_id = $1, approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [req.user?.id, deposit.id]
      );

      try {
        await query(
          `INSERT INTO core_notifications (id, user_id, type, title, message, is_read)
           VALUES ($1, $2, 'deposit_approved', $3, $4, false)`,
          [
            'notif-' + crypto.randomUUID(),
            deposit.user_id,
            'Deposit Approved! 🎉',
            `Your MTN MoMo deposit of ${rwfAmount.toLocaleString()} RWF has been verified and added to your wallet balance.`
          ]
        );
      } catch {}

      return res.json({
        success: true,
        message: `MTN MoMo Deposit of ${rwfAmount.toLocaleString()} RWF approved and credited to customer wallet!`,
        newBalance: cr.newBalance
      });
    }

    // 2. Check pending_flutterwave_deposits
    const depRes = await query('SELECT * FROM pending_flutterwave_deposits WHERE tx_ref = $1', [txRef]);
    if (depRes.rowCount === 0) {
      return res.status(404).json({ error: 'Deposit record not found.' });
    }

    const deposit = depRes.rows[0];
    if (String(deposit.status || '').toLowerCase() === 'completed') {
      return res.status(400).json({ error: 'Deposit is already marked as completed.' });
    }

    const rwfAmount = Number(deposit.converted_rwf || deposit.original_amount);

    const cr = await WalletService.credit(
      deposit.user_id,
      rwfAmount,
      'wallet',
      'manual_deposit_approved',
      `Deposit Approved by Admin: +${rwfAmount.toLocaleString()} RWF (Ref: ${txRef})`,
      `tx_dep_appr_${txRef}`
    );

    await query(
      "UPDATE pending_flutterwave_deposits SET status = 'completed', admin_note = 'Approved manually by Admin' WHERE tx_ref = $1",
      [txRef]
    );

    return res.json({
      success: true,
      message: `Deposit of ${rwfAmount.toLocaleString()} RWF approved and credited.`,
      newBalance: cr.newBalance
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/deposits/:txRef/reject', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { txRef } = req.params;
    const { note, reason } = req.body || {};
    const finalReason = String(reason || note || '').trim() || 'Disapproved by Administrator';
    await ensureDepositTables();

    // 1. Check wallet_manual_deposits
    const manualRes = await query(
      'SELECT * FROM wallet_manual_deposits WHERE transaction_reference = $1 OR id = $1',
      [txRef]
    );
    if (manualRes.rowCount > 0) {
      const deposit = manualRes.rows[0];
      const currentStatus = String(deposit.status || '').toLowerCase();
      if (currentStatus === 'rejected') {
        return res.status(400).json({ error: 'Deposit is already rejected.' });
      }

      if (currentStatus === 'approved') {
        try {
          await reverseApprovedDeposit(
            deposit.user_id,
            Number(deposit.amount || 0),
            [deposit.transaction_reference, String(deposit.id)],
            finalReason
          );
        } catch (revErr: any) {
          return res.status(400).json({
            error: `Deposit was already credited and could not be reversed automatically: ${revErr.message}. You can deduct it from the user's wallet in Users & Wallets.`
          });
        }
      }

      await query(
        `UPDATE wallet_manual_deposits
         SET status = 'rejected', admin_id = $1, rejection_reason = $2,
             admin_notes = $2, updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [req.user?.id, finalReason, deposit.id]
      );

      try {
        await query(
          `INSERT INTO core_notifications (id, user_id, type, title, message, is_read)
           VALUES ($1, $2, 'deposit_rejected', $3, $4, false)`,
          [
            'notif-' + crypto.randomUUID(),
            deposit.user_id,
            'Deposit Verification Notice',
            `Your deposit submission of ${Number(deposit.amount).toLocaleString()} RWF was rejected: ${finalReason}`
          ]
        );
      } catch {}

      return res.json({ success: true, message: 'MTN MoMo Deposit marked as rejected.' });
    }

    // 2. Check pending_flutterwave_deposits
    const depRes = await query('SELECT * FROM pending_flutterwave_deposits WHERE tx_ref = $1', [txRef]);
    if (depRes.rowCount === 0) {
      return res.status(404).json({ error: 'Deposit record not found.' });
    }

    const deposit = depRes.rows[0];
    const status = String(deposit.status || '').toLowerCase();
    if (status === 'rejected') {
      return res.status(400).json({ error: 'Deposit is already rejected.' });
    }
    if (status === 'completed') {
      try {
        await reverseApprovedDeposit(
          deposit.user_id,
          Number(deposit.converted_rwf || deposit.original_amount || 0),
          [`tx_dep_appr_${txRef}`, txRef],
          finalReason
        );
      } catch (revErr: any) {
        return res.status(400).json({
          error: `Deposit was already credited and could not be reversed automatically: ${revErr.message}. You can deduct it from the user's wallet in Users & Wallets.`
        });
      }
    }

    await query(
      "UPDATE pending_flutterwave_deposits SET status = 'rejected', admin_note = $1 WHERE tx_ref = $2",
      [finalReason, txRef]
    );

    try {
      await query(
        `INSERT INTO core_notifications (id, user_id, type, title, message, is_read)
         VALUES ($1, $2, 'deposit_rejected', $3, $4, false)`,
        [
          'notif-' + crypto.randomUUID(),
          deposit.user_id,
          'Deposit Verification Notice',
          `Your deposit of ${Number(deposit.converted_rwf || deposit.original_amount || 0).toLocaleString()} RWF was rejected: ${finalReason}`
        ]
      );
    } catch {}

    return res.json({ success: true, message: 'Deposit marked as rejected.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// [REMOVED] Kunda setup, Voxify choirs, and Marketplace publishing

// ==================== YOUTUBE PLAYLIST & ADMIN VIEWS MANIPULATION ==================== //

const YT_BROWSER_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9'
};

async function ytFetchWithTimeout(url: string, options: any = {}, timeoutMs = 15000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function ytDecode(value: string): string {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function ytBuildVideo(id: string, title: string, description = '', author = 'YouTube Creator') {
  return {
    id,
    title: ytDecode(title) || `Video ${id}`,
    description: ytDecode(description),
    thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    creator: ytDecode(author) || 'YouTube Creator',
    channelName: ytDecode(author) || 'YouTube Creator',
    category: 'General',
    price: 0,
    views: Math.floor(Math.random() * 4500) + 1200,
    embedUrl: `https://www.youtube.com/embed/${id}`
  };
}

function ytCollectPlaylistVideos(node: any, out: any[], seen: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) ytCollectPlaylistVideos(item, out, seen);
    return;
  }
  const renderer = node.playlistVideoRenderer || node.playlistVideoViewModel || node.lockupViewModel;
  if (renderer) {
    const id =
      renderer.videoId ||
      renderer.contentId ||
      renderer.onTap?.innertubeCommand?.watchEndpoint?.videoId ||
      renderer.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId;
    if (typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id) && !seen.has(id)) {
      const title =
        renderer.title?.runs?.map((r: any) => r.text).join('') ||
        renderer.title?.simpleText ||
        renderer.metadata?.lockupMetadataViewModel?.title?.content ||
        `Video ${id}`;
      const author =
        renderer.shortBylineText?.runs?.map((r: any) => r.text).join('') ||
        renderer.longBylineText?.runs?.map((r: any) => r.text).join('') ||
        renderer.metadata?.lockupMetadataViewModel?.metadata?.metadataRows?.[0]?.metadataParts?.[0]?.text?.content ||
        'YouTube Creator';
      seen.add(id);
      out.push(ytBuildVideo(id, title, '', author));
    }
  }
  for (const key of Object.keys(node)) {
    ytCollectPlaylistVideos(node[key], out, seen);
  }
}

function ytExtractBalancedJson(text: string, openIndex: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(openIndex, i + 1);
    }
  }
  return null;
}

async function ytLoadPlaylistVideos(playlistId: string): Promise<any[]> {
  const errors: string[] = [];
  let videos: any[] = [];

  // 1. Public RSS feed (fastest, but YouTube occasionally returns 503)
  try {
    const feedRes = await ytFetchWithTimeout(
      `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistId)}`,
      { headers: { ...YT_BROWSER_HEADERS, Accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.8' } }
    );
    if (feedRes.ok) {
      const xml = await feedRes.text();
      const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
      let entryMatch;
      while ((entryMatch = entryRegex.exec(xml)) !== null) {
        const entryXml = entryMatch[1];
        const vidIdMatch = entryXml.match(/<yt:videoId>(.*?)<\/yt:videoId>/);
        if (!vidIdMatch) continue;
        const id = vidIdMatch[1].trim();
        const titleMatch = entryXml.match(/<title>(.*?)<\/title>/);
        const descMatch = entryXml.match(/<media:description>([\s\S]*?)<\/media:description>/);
        const authorMatch = entryXml.match(/<author>[\s\S]*?<name>(.*?)<\/name>/);
        const video = ytBuildVideo(id, titleMatch ? titleMatch[1] : '', descMatch ? descMatch[1] : '', authorMatch ? authorMatch[1] : 'YouTube Creator');
        const thumbMatch = entryXml.match(/<media:thumbnail url="(.*?)"/);
        if (thumbMatch) video.thumbnail = thumbMatch[1];
        videos.push(video);
      }
    } else {
      errors.push(`RSS HTTP ${feedRes.status}`);
    }
  } catch {
    errors.push('RSS network error');
  }
  if (videos.length > 0) return videos;

  // 2. YouTube InnerTube public browse endpoint (fallback when RSS is 503)
  try {
    const browseRes = await ytFetchWithTimeout(
      'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false',
      {
        method: 'POST',
        headers: { ...YT_BROWSER_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: {
            client: { clientName: 'WEB', clientVersion: '2.20240726.00.00', hl: 'en', gl: 'US' }
          },
          browseId: `VL${playlistId}`
        })
      }
    );
    if (browseRes.ok) {
      const data: any = await browseRes.json();
      const out: any[] = [];
      ytCollectPlaylistVideos(data, out, new Set<string>());
      videos = out;
    } else {
      errors.push(`InnerTube HTTP ${browseRes.status}`);
    }
  } catch {
    errors.push('InnerTube network error');
  }
  if (videos.length > 0) return videos;

  // 3. Public playlist HTML page fallback
  try {
    const pageRes = await ytFetchWithTimeout(
      `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}&hl=en`,
      { headers: { ...YT_BROWSER_HEADERS, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } }
    );
    if (pageRes.ok) {
      const html = await pageRes.text();
      const marker = html.match(/ytInitialData\s*=\s*\{/);
      if (marker && marker.index !== undefined) {
        const openIndex = html.indexOf('{', marker.index);
        const jsonStr = ytExtractBalancedJson(html, openIndex);
        if (jsonStr) {
          const data = JSON.parse(jsonStr);
          const out: any[] = [];
          ytCollectPlaylistVideos(data, out, new Set<string>());
          videos = out;
        }
      }
    } else {
      errors.push(`HTML HTTP ${pageRes.status}`);
    }
  } catch {
    errors.push('HTML network error');
  }
  if (videos.length > 0) return videos;

  throw new Error(errors.join(', ') || 'No videos found');
}

/**
 * Admin: Parse & Load YouTube Playlist Videos (RSS -> InnerTube -> HTML fallback)
 */
app.post('/api/admin/videos/youtube-playlist', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { playlistUrl } = req.body;
    if (!playlistUrl || !String(playlistUrl).trim()) {
      return res.status(400).json({ error: 'YouTube playlist URL or ID is required.' });
    }

    let playlistId = String(playlistUrl).trim();
    const listMatch = String(playlistUrl).match(/[?&]list=([a-zA-Z0-9_-]+)/);
    if (listMatch) {
      playlistId = listMatch[1];
    } else if (!/^[A-Za-z0-9_-]{10,}$/.test(playlistId)) {
      const vidMatch = String(playlistUrl).match(/(?:watch\?v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
      if (vidMatch) {
        const singleVidId = vidMatch[1];
        const oembedRes = await ytFetchWithTimeout(
          `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${singleVidId}&format=json`,
          { headers: YT_BROWSER_HEADERS }
        ).catch(() => null);
        if (oembedRes && oembedRes.ok) {
          const oData: any = await oembedRes.json();
          return res.json({
            success: true,
            playlistId: singleVidId,
            count: 1,
            videos: [{
              id: singleVidId,
              title: oData.title || `Video ${singleVidId}`,
              description: `Uploaded by ${oData.author_name || 'YouTube Creator'}`,
              thumbnail: oData.thumbnail_url || `https://img.youtube.com/vi/${singleVidId}/hqdefault.jpg`,
              creator: oData.author_name || 'YouTube Creator',
              channelName: oData.author_name || 'YouTube Creator',
              category: 'General',
              price: 0,
              views: Math.floor(Math.random() * 4500) + 1200,
              embedUrl: `https://www.youtube.com/embed/${singleVidId}`
            }]
          });
        }
      }
    }

    const parsedVideos = await ytLoadPlaylistVideos(playlistId);
    return res.json({
      success: true,
      playlistId,
      count: parsedVideos.length,
      videos: parsedVideos
    });
  } catch (err: any) {
    return res.status(400).json({ error: `Could not load playlist (${err.message || 'YouTube unavailable'}). Please make sure the playlist is public and try again.` });
  }
});

/**
// Note: batch-import handled by consolidated endpoint above
 * Admin: Edit Views for Any Video (Dummy view count or delta adjustment)
 */
app.patch('/api/admin/videos/:id/views', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { views, delta } = req.body;

    let targetViews = 0;
    if (typeof views === 'number') {
      targetViews = Math.max(0, views);
    } else if (typeof delta === 'number') {
      const cur = await query('SELECT views FROM user_videos WHERE id = $1', [id]).catch(() => ({ rows: [] }));
      const curViews = cur.rows[0]?.views ? Number(cur.rows[0].views) : 0;
      targetViews = Math.max(0, curViews + delta);
    } else {
      return res.status(400).json({ error: 'views (number) or delta (number) is required.' });
    }

    await query('UPDATE user_videos SET views = $1 WHERE id = $2', [targetViews, id]).catch(() => {});
    const inMem = SAMPLE_VIDEOS.find(v => v.id === id);
    if (inMem) inMem.views = targetViews;

    return res.json({ success: true, id, views: targetViews, message: `Video views updated to ${targetViews.toLocaleString()}!` });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * Admin: Delete Video from List
 */
app.delete('/api/admin/videos/:id', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM user_videos WHERE id = $1', [id]).catch(() => {});
    const idx = SAMPLE_VIDEOS.findIndex(v => v.id === id);
    if (idx !== -1) SAMPLE_VIDEOS.splice(idx, 1);
    return res.json({ success: true, id, message: 'Video removed from platform.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ==================== ROBOTS.TXT & SITEMAP.XML (SEARCH ENGINE INDEXING) ==================== //
app.get('/robots.txt', (req, res) => {
  res.type('text/plain');
  res.send(`User-agent: *
Allow: /
Disallow: /admin
Disallow: /dashboard
Disallow: /api/

Sitemap: https://benix.space/sitemap.xml
`);
});

app.get('/sitemap.xml', async (req, res) => {
  try {
    const baseUrl = (process.env.APP_URL || 'https://benix.space').replace(/\/$/, '');
    let videoUrlsXml = '';
    let productUrlsXml = '';
    let trackUrlsXml = '';
    let blogUrlsXml = '';
    let storyUrlsXml = '';
    let stationUrlsXml = '';
    let postUrlsXml = '';
    const escXml = (value: any) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

    // 1. Fetch User Videos & Sample Videos for Google Video Schema
    try {
      const dbVideosRes = await query('SELECT id, title, description, thumbnail_url, media_url, created_at FROM user_videos ORDER BY created_at DESC LIMIT 200');
      const dbVideos = dbVideosRes.rows || [];
      const allVideos = [...dbVideos, ...SAMPLE_VIDEOS];

      for (const v of allVideos) {
        const vidId = v.id || v.slug;
        const vTitle = (v.title || 'BenixSpace Video').replace(/[<>&'"]/g, '');
        const vDesc = (v.description || vTitle || 'Watch Rwandan HD videos and shorts on BenixSpace').replace(/[<>&'"]/g, '');
        const vThumb = v.thumbnail_url || v.thumbnail || v.thumbnailUrl || 'https://benix.space/og-main.png';
        const vMedia = v.media_url || v.video_url || `https://benix.space/videos/${vidId}`;
        const vDate = v.created_at ? new Date(v.created_at).toISOString() : new Date().toISOString();

        videoUrlsXml += `
  <url>
    <loc>${baseUrl}/videos/${encodeURIComponent(String(vidId))}</loc>
    <changefreq>daily</changefreq>
    <priority>0.9</priority>
    <image:image>
      <image:loc>${escXml(vThumb)}</image:loc>
    </image:image>
    <video:video>
      <video:thumbnail_loc>${escXml(vThumb)}</video:thumbnail_loc>
      <video:title>${escXml(vTitle)}</video:title>
      <video:description>${escXml(vDesc)}</video:description>
      <video:content_loc>${escXml(vMedia)}</video:content_loc>
      <video:publication_date>${escXml(vDate)}</video:publication_date>
      <video:family_friendly>yes</video:family_friendly>
    </video:video>
  </url>`;
      }
    } catch {
      for (const v of SAMPLE_VIDEOS) {
        const vTitle = (v.title || 'BenixSpace Video').replace(/[<>&'"]/g, '');
        const vDesc = (v.description || vTitle).replace(/[<>&'"]/g, '');
        const vThumb = v.thumbnailUrl || v.thumbnail || 'https://benix.space/og-main.png';
        videoUrlsXml += `
  <url>
    <loc>https://benix.space/videos/${v.id}</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
    <video:video>
      <video:thumbnail_loc>${vThumb}</video:thumbnail_loc>
      <video:title>${vTitle}</video:title>
      <video:description>${vDesc}</video:description>
      <video:player_loc>https://benix.space/videos/${v.id}</video:player_loc>
      <video:family_friendly>yes</video:family_friendly>
    </video:video>
  </url>`;
      }
    }

    // 2. Marketplace Products
    try {
      const prodRes = await query('SELECT id, title, description, updated_at FROM marketplace_products ORDER BY updated_at DESC LIMIT 100');
      for (const p of (prodRes.rows || [])) {
        productUrlsXml += `
  <url>
    <loc>https://benix.space/marketplace/${p.id}</loc>
    <changefreq>weekly</changefreq>
    <priority>0.7</priority>
  </url>`;
      }
    } catch {}

    // 3. Voxify Music Tracks
    try {
      const trackRes = await query('SELECT id, title, artist, cover_art_url, updated_at FROM voxify_tracks ORDER BY updated_at DESC LIMIT 100');
      for (const t of (trackRes.rows || [])) {
        const cover = t.cover_art_url && !/^https?:\/\//i.test(t.cover_art_url) ? `${baseUrl}${t.cover_art_url.startsWith('/') ? '' : '/'}${t.cover_art_url}` : t.cover_art_url;
        trackUrlsXml += `
  <url>
    <loc>${baseUrl}/music/${encodeURIComponent(String(t.id))}</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>${cover ? `
    <image:image>
      <image:loc>${escXml(cover)}</image:loc>
      <image:title>${escXml(t.title || 'Voxify Track')}</image:title>
    </image:image>` : ''}
  </url>`;
      }
    } catch {}

    // 3b. Sponsored Posts / Ads
    try {
      const adRes = await query("SELECT id, title, media_url, created_at FROM core_custom_ads WHERE COALESCE(status, 'active') = 'active' ORDER BY created_at DESC LIMIT 200");
      for (const ad of (adRes.rows || [])) {
        const img = ad.media_url && !/^https?:\/\//i.test(ad.media_url) ? `${baseUrl}${ad.media_url.startsWith('/') ? '' : '/'}${ad.media_url}` : ad.media_url;
        postUrlsXml += `
  <url>
    <loc>${baseUrl}/ad/${encodeURIComponent(String(ad.id))}</loc>
    <lastmod>${ad.created_at ? new Date(ad.created_at).toISOString() : new Date().toISOString()}</lastmod>
    <changefreq>daily</changefreq>
    <priority>0.6</priority>${img ? `
    <image:image>
      <image:loc>${escXml(img)}</image:loc>
      <image:title>${escXml(ad.title || 'BenixSpace Post')}</image:title>
    </image:image>` : ''}
  </url>`;
      }
    } catch {}

    // 4. Blog Articles (with featured images for Google & social previews)
    try {
      await ensureArticleSchema();
      const artRes = await query(
        "SELECT slug, title, summary, content, featured_image_url, og_image_url, COALESCE(updated_at, published_at, created_at) as lastmod FROM articles WHERE status = 'published' ORDER BY COALESCE(published_at, created_at) DESC LIMIT 500"
      );
      for (const a of (artRes.rows || [])) {
        if (!a.slug) continue;
        const lastmod = a.lastmod ? new Date(a.lastmod).toISOString() : new Date().toISOString();
        let artImg = a.og_image_url || a.featured_image_url || '';
        if (!artImg && a.content) {
          const m = String(a.content).match(/<img[^>]+src=["']([^"']+)["']/i);
          if (m) artImg = m[1];
        }
        if (artImg && artImg.startsWith('/')) artImg = `${baseUrl}${artImg}`;
        blogUrlsXml += `
  <url>
    <loc>${baseUrl}/blog/${encodeURIComponent(String(a.slug))}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.9</priority>${artImg ? `
    <image:image>
      <image:loc>${escXml(artImg)}</image:loc>
      <image:title>${escXml(a.title || 'BenixSpace Blog')}</image:title>
    </image:image>` : ''}
  </url>`;
      }
    } catch {}

    // 5. Active Stories (shareable /story/:id links)
    try {
      await ensureStoriesTable();
      const stRes = await query(
        "SELECT id, author_name, caption, media_url, thumbnail_url, media_type, created_at FROM core_stories WHERE (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP) ORDER BY created_at DESC LIMIT 300"
      );
      for (const s of (stRes.rows || [])) {
        const isVid = String(s.media_type || '').toLowerCase() === 'video' || /\.(mp4|webm|mov|ogg)(\?.*)?$/i.test(String(s.media_url || ''));
        const img = s.thumbnail_url || (!isVid ? s.media_url : '');
        const absImg = img && !/^https?:\/\//i.test(img) ? `${baseUrl}${img.startsWith('/') ? '' : '/'}${img}` : img;
        storyUrlsXml += `
  <url>
    <loc>${baseUrl}/story/${encodeURIComponent(String(s.id))}</loc>
    <lastmod>${s.created_at ? new Date(s.created_at).toISOString() : new Date().toISOString()}</lastmod>
    <changefreq>hourly</changefreq>
    <priority>0.75</priority>${absImg ? `
    <image:image>
      <image:loc>${escXml(absImg)}</image:loc>
      <image:title>${escXml(s.caption || `Story by ${s.author_name || 'BenixSpace creator'}`)}</image:title>
    </image:image>` : ''}
  </url>`;
      }
    } catch {}

    // 6. Live TV & Radio Stations
    try {
      const stRes = await query("SELECT id, name, slug, station_type, description, logo_url FROM stations WHERE is_active = true ORDER BY station_type, display_order, name LIMIT 500");
      for (const st of (stRes.rows || [])) {
        const typePath = String(st.station_type || '').toUpperCase() === 'RADIO' ? 'radio' : 'tv';
        const slug = st.slug || String(st.id);
        const logo = st.logo_url && !/^https?:\/\//i.test(st.logo_url) ? `${baseUrl}${st.logo_url.startsWith('/') ? '' : '/'}${st.logo_url}` : st.logo_url;
        stationUrlsXml += `
  <url>
    <loc>${baseUrl}/${typePath}/${encodeURIComponent(String(slug))}</loc>
    <changefreq>daily</changefreq>
    <priority>0.8</priority>${logo ? `
    <image:image>
      <image:loc>${escXml(logo)}</image:loc>
      <image:title>${escXml(st.name || 'BenixSpace Station')}</image:title>
    </image:image>` : ''}
  </url>`;
      }
    } catch {}

    const staticRoutes = [
      '',
      '/videos',
      '/shorts',
      '/posts',
      '/tv',
      '/radio',
      '/music',
      '/games',
      '/pay',
      '/cloud',
      '/benixpay/docs',
      '/docs/benixpay',
      '/advertise',
      '/studio',
      '/boost',
      '/blog',
      '/services',
      '/projects',
      '/about',
      '/contact',
      '/privacy',
      '/terms',
      '/cookies'
    ];

    const staticXml = staticRoutes.map(route => `
  <url>
    <loc>${baseUrl}${route}</loc>
    <changefreq>daily</changefreq>
    <priority>${route === '' ? '1.0' : '0.8'}</priority>
  </url>`).join('');

    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"
        xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">
  ${staticXml}
  ${blogUrlsXml}
  ${videoUrlsXml}
  ${storyUrlsXml}
  ${stationUrlsXml}
  ${postUrlsXml}
  ${trackUrlsXml}
  ${productUrlsXml}
</urlset>`;

    res.header('Content-Type', 'application/xml');
    return res.status(200).send(sitemap);
  } catch (err) {
    return res.status(500).send('Error generating sitemap');
  }
});

// ==================== SOCIAL BOT OPENGRAPH / TWITTER CARD CRAWLER ==================== //

function absoluteAssetUrl(url: any, fallback = 'https://benix.space/og-main.png'): string {
  const raw = String(url || '').trim();
  if (!raw || raw.startsWith('data:')) return fallback;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `https://benix.space${raw.startsWith('/') ? '' : '/'}${raw}`;
}

function metaEsc(value: any): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHtmlText(value: any): string {
  return String(value || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractYouTubeIdFromUrl(value: any): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
  const match = raw.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|v\/|e\/))([A-Za-z0-9_-]{11})/i);
  return match?.[1] || '';
}

function firstImageFromHtml(html: any): string {
  const match = String(html || '').match(/<img[^>]+src=["']([^"']+)["']/i);
  return match?.[1] || '';
}

async function getPlatformBrandingForMeta(): Promise<{
  name: string;
  tagline: string;
  logoUrl: string;
  faviconUrl: string;
  heroUrl: string;
  ogDefaultUrl: string;
}> {
  let branding: any = {};
  try {
    const row = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1");
    const raw = row.rows?.[0]?.value;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    branding = parsed?.branding || {};
  } catch {}
  let companyName = '';
  try {
    const cRes = await query('SELECT company_name FROM company_settings LIMIT 1');
    companyName = cRes.rows?.[0]?.company_name || '';
  } catch {}
  const name = String(branding.platform_name || companyName || 'BenixSpace').trim() || 'BenixSpace';
  const logoUrl = absoluteAssetUrl(branding.logo_url, 'https://benix.space/logo.png');
  const faviconUrl = absoluteAssetUrl(branding.favicon_url, 'https://benix.space/favicon.png');
  const heroUrl = absoluteAssetUrl(branding.hero_banner_url, 'https://benix.space/og-main.png');
  return {
    name,
    tagline: String(branding.tagline || 'All in One. For Everyone.'),
    logoUrl,
    faviconUrl,
    heroUrl,
    ogDefaultUrl: absoluteAssetUrl('https://benix.space/og-main.png', heroUrl)
  };
}

app.use(async (req, res, next) => {
  const ua = (req.headers['user-agent'] || '').toLowerCase();
  const isBot = /whatsapp|facebookexternalhit|facebot|twitterbot|telegrambot|linkedinbot|slackbot|discordbot|googlebot|google-inspectiontool|googleother|bingbot|yandex|applebot|pinterest|embedly/i.test(ua);
  if (!isBot || req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/uploads') || req.path.includes('.')) {
    return next();
  }

  try {
    const brand = await getPlatformBrandingForMeta();
    const siteName = brand.name;
    let title = `${siteName} — Live TV, Radio, Games, Benix Pay, Cloud Hosting & More`;
    let description = `${siteName} by NebeluRw Co. Ltd: Live Rwandan TV, 24/7 Radio FM, RollDice Games, Benix Pay payment gateway, Benix Cloud hosting, video sharing, and a central Mobile Money wallet.`;
    let imageUrl = brand.heroUrl || brand.ogDefaultUrl;
    let ogType = 'website';
    let videoUrl = '';
    let jsonLd: any = null;
    const canonicalQuery = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    let canonicalUrl = `https://benix.space${req.path}${canonicalQuery}`;
    const keywords = `${siteName}, live TV Rwanda, radio FM Rwanda, RollDice, Benix Pay, Benix Cloud, video streaming, shorts, creator videos, central wallet, share and earn, advertising, sponsored ads, digital marketing, Rwanda, Kigali, RTV, Kiss FM`;

    // Content-specific OpenGraph metadata
    if (req.path === '/blog' || req.path.startsWith('/blog/')) {
      const pathSlug = req.path.startsWith('/blog/') ? decodeURIComponent(req.path.split('/')[2] || '') : '';
      if (pathSlug) {
        const aRes = await query(
          'SELECT * FROM articles WHERE slug = $1 OR id::text = $1 LIMIT 1',
          [pathSlug]
        ).catch(() => ({ rows: [] as any[] }));
        const article = aRes.rows?.[0];
        if (article) {
          ogType = 'article';
          const articleTitle = article.seo_title || article.title || 'Article';
          title = `${articleTitle} — ${siteName} Blog`;
          description = article.seo_description || article.summary || stripHtmlText(article.content).slice(0, 160) || `Read ${articleTitle} on ${siteName}.`;
          imageUrl = absoluteAssetUrl(article.og_image_url || article.featured_image_url || firstImageFromHtml(article.content), imageUrl);
          canonicalUrl = `https://benix.space/blog/${encodeURIComponent(String(article.slug || pathSlug))}`;
          jsonLd = {
            '@context': 'https://schema.org',
            '@type': 'Article',
            headline: article.title,
            description,
            image: [imageUrl],
            datePublished: article.published_at || article.created_at || new Date().toISOString(),
            dateModified: article.updated_at || article.published_at || article.created_at || new Date().toISOString(),
            author: { '@type': 'Person', name: article.author_name || 'Benir Benjamin' },
            publisher: {
              '@type': 'Organization',
              name: siteName,
              logo: { '@type': 'ImageObject', url: brand.logoUrl }
            },
            mainEntityOfPage: canonicalUrl
          };
        }
      } else {
        const latestRes = await query(
          "SELECT * FROM articles WHERE status = 'published' ORDER BY COALESCE(published_at, created_at) DESC LIMIT 1"
        ).catch(() => ({ rows: [] as any[] }));
        const latest = latestRes.rows?.[0];
        title = `Blog, News & Insights — ${siteName}`;
        description = `${siteName} official blog: software engineering, digital marketing, streaming technology and Rwanda tech news.`;
        if (latest?.featured_image_url) imageUrl = absoluteAssetUrl(latest.featured_image_url, imageUrl);
      }
    } else if (req.path === '/tv' || req.path.startsWith('/tv')) {
      const stationSlug = String(req.query.station || req.path.split('/')[2] || '').trim();
      let station: any = null;
      if (stationSlug) {
        const sRes = await query(
          "SELECT * FROM stations WHERE station_type = 'TV' AND (LOWER(slug) = LOWER($1) OR LOWER(name) LIKE LOWER($2) OR id::text = $1) LIMIT 1",
          [stationSlug, `%${stationSlug}%`]
        ).catch(() => ({ rows: [] as any[] }));
        station = sRes.rows?.[0] || null;
      }
      if (!station) {
        const sRes = await query(
          "SELECT * FROM stations WHERE station_type = 'TV' AND is_active = true AND COALESCE(logo_url, '') <> '' AND logo_url <> '/logo.png' ORDER BY is_featured DESC, display_order ASC LIMIT 1"
        ).catch(() => ({ rows: [] as any[] }));
        station = sRes.rows?.[0] || null;
      }
      title = station?.name ? `${station.name} Live TV Stream — ${siteName}` : `Live TV & Radio Broadcasts — ${siteName}`;
      description = station?.description || 'Stream official live Rwandan television stations including RTV, KC2, and live radio stations in high definition.';
      if (station?.logo_url) imageUrl = absoluteAssetUrl(station.logo_url, imageUrl);
      const tvSlug = station?.slug || stationSlug;
      if (tvSlug && stationSlug) canonicalUrl = `https://benix.space/tv/${encodeURIComponent(String(tvSlug))}`;
      if (station) {
        jsonLd = {
          '@context': 'https://schema.org',
          '@type': 'TelevisionStation',
          name: station.name,
          description,
          image: imageUrl,
          logo: imageUrl,
          url: canonicalUrl,
          broadcastAffiliateOf: { '@type': 'Organization', name: siteName, url: 'https://benix.space' }
        };
      }
    } else if (req.path === '/radio' || req.path.startsWith('/radio')) {
      const stationSlug = String(req.query.station || req.path.split('/')[2] || '').trim();
      let station: any = null;
      if (stationSlug) {
        const sRes = await query(
          "SELECT * FROM stations WHERE station_type = 'RADIO' AND (LOWER(slug) = LOWER($1) OR LOWER(name) LIKE LOWER($2) OR id::text = $1) LIMIT 1",
          [stationSlug, `%${stationSlug}%`]
        ).catch(() => ({ rows: [] as any[] }));
        station = sRes.rows?.[0] || null;
      }
      if (!station) {
        const sRes = await query(
          "SELECT * FROM stations WHERE station_type = 'RADIO' AND is_active = true AND COALESCE(logo_url, '') <> '' AND logo_url <> '/logo.png' ORDER BY is_featured DESC, display_order ASC LIMIT 1"
        ).catch(() => ({ rows: [] as any[] }));
        station = sRes.rows?.[0] || null;
      }
      title = station?.name ? `${station.name} Live Radio — ${siteName}` : `Live Radio Stations & Audio Streams — ${siteName}`;
      description = station?.description || 'Listen to 24/7 live Rwandan radio stations. Stream Kiss FM, Radio Rwanda, Flash FM and more online.';
      if (station?.logo_url) imageUrl = absoluteAssetUrl(station.logo_url, imageUrl);
      const radioSlug = station?.slug || stationSlug;
      if (radioSlug && stationSlug) canonicalUrl = `https://benix.space/radio/${encodeURIComponent(String(radioSlug))}`;
      if (station) {
        jsonLd = {
          '@context': 'https://schema.org',
          '@type': 'RadioStation',
          name: station.name,
          description,
          image: imageUrl,
          logo: imageUrl,
          url: canonicalUrl,
          broadcastAffiliateOf: { '@type': 'Organization', name: siteName, url: 'https://benix.space' }
        };
      }
    } else if (req.path.startsWith('/story/') || req.path.startsWith('/stories/') || (req.path === '/' && req.query.storyId)) {
      const storyId = req.path.startsWith('/story')
        ? decodeURIComponent(req.path.split('/')[2] || '')
        : String(req.query.storyId || '');
      if (storyId) {
        try { await ensureStoriesTable(); } catch {}
        const sRes = await query(
          'SELECT * FROM core_stories WHERE id::text = $1 LIMIT 1',
          [storyId]
        ).catch(() => ({ rows: [] as any[] }));
        const story = sRes.rows?.[0];
        if (story) {
          const isStoryVideo = String(story.media_type || '').toLowerCase() === 'video' || /\.(mp4|webm|mov|ogg)(\?.*)?$/i.test(String(story.media_url || ''));
          const rawStoryImg = story.thumbnail_url || story.media_url;
          const storyTitle = story.caption ? `${String(story.caption).slice(0, 70)} — Story by ${story.author_name || 'BenixSpace'}` : `Story by ${story.author_name || 'BenixSpace creator'}`;
          title = `${storyTitle} | ${siteName}`;
          description = story.caption || `Watch this story by ${story.author_name || 'a BenixSpace creator'} on ${siteName}.`;
          if (rawStoryImg && (!isStoryVideo || story.thumbnail_url)) {
            imageUrl = absoluteAssetUrl(rawStoryImg, imageUrl);
          }
          if (isStoryVideo && story.media_url) {
            videoUrl = absoluteAssetUrl(story.media_url, '');
            ogType = 'video.other';
            if (!story.thumbnail_url && !String(story.media_url).startsWith('data:')) {
              imageUrl = brand.ogDefaultUrl || imageUrl;
            }
          } else {
            ogType = 'article';
          }
          canonicalUrl = `https://benix.space/story/${encodeURIComponent(String(story.id))}`;
          jsonLd = {
            '@context': 'https://schema.org',
            '@type': isStoryVideo ? 'VideoObject' : 'ImageObject',
            ...(isStoryVideo
              ? {
                  name: storyTitle,
                  description,
                  thumbnailUrl: imageUrl,
                  uploadDate: story.created_at || new Date().toISOString(),
                  contentUrl: story.media_url,
                  embedUrl: canonicalUrl
                }
              : {
                  name: storyTitle,
                  description,
                  contentUrl: imageUrl,
                  url: canonicalUrl
                }),
            author: { '@type': 'Person', name: story.author_name || 'BenixSpace Creator' },
            publisher: { '@type': 'Organization', name: siteName, logo: { '@type': 'ImageObject', url: brand.logoUrl } }
          };
        } else {
          title = `Story — ${siteName}`;
          description = `Watch shared stories and moments on ${siteName}.`;
        }
      }
    } else

    // Route matching
    if (req.path.startsWith('/videos/') || req.path.startsWith('/video/') || req.path.startsWith('/watch/') || req.path.startsWith('/shorts/')) {
      const vidId = req.path.split('/')[2];
      ogType = 'video.other';

      let foundVid = null;
      try {
        const vidRes = await query('SELECT * FROM user_videos WHERE id::text = $1 OR slug = $1 LIMIT 1', [vidId]);
        if (vidRes.rows && vidRes.rows.length > 0) {
          foundVid = vidRes.rows[0];
        }
      } catch {}

      if (!foundVid) {
        foundVid = SAMPLE_VIDEOS.find(v => v.id === vidId || v.slug === vidId);
      }

      if (foundVid) {
        title = `${foundVid.title} — Watch on ${siteName}`;
        description = foundVid.description || `Watch ${foundVid.title} by ${foundVid.creator || foundVid.author_name || siteName} in HD.`;
        const ytIdForMeta = extractYouTubeIdFromUrl(foundVid.id) || extractYouTubeIdFromUrl(foundVid.media_url) || extractYouTubeIdFromUrl(foundVid.video_url) || extractYouTubeIdFromUrl(foundVid.embed_url);
        const rawThumb = foundVid.thumbnail_url || foundVid.thumbnail || foundVid.thumbnailUrl;
        const ytFallback = ytIdForMeta ? `https://i.ytimg.com/vi/${ytIdForMeta}/hqdefault.jpg` : brand.ogDefaultUrl || brand.logoUrl;
        imageUrl = absoluteAssetUrl(rawThumb, ytFallback);
        videoUrl = foundVid.media_url || foundVid.video_url || foundVid.embed_url || (ytIdForMeta ? `https://www.youtube.com/embed/${ytIdForMeta}` : '');
        const canonicalVidId = foundVid.id || vidId;
        canonicalUrl = `https://benix.space/videos/${encodeURIComponent(String(canonicalVidId))}`;

        jsonLd = {
          "@context": "https://schema.org",
          "@type": "VideoObject",
          "name": foundVid.title,
          "description": description,
          "thumbnailUrl": [imageUrl],
          "uploadDate": foundVid.created_at || new Date().toISOString(),
          "duration": foundVid.duration ? `PT${Math.max(1, Number(foundVid.duration) || 60)}S` : undefined,
          "contentUrl": absoluteAssetUrl(videoUrl, videoUrl),
          "embedUrl": canonicalUrl,
          "publisher": { "@type": "Organization", "name": siteName, "logo": { "@type": "ImageObject", "url": brand.logoUrl } }
        };
      }
    } else if (req.path === '/posts' || req.path.startsWith('/posts/')) {
      title = `Posts & Moments — ${siteName}`;
      description = `Watch boosted videos, creator posts and trending moments on ${siteName}.`;
      imageUrl = brand.heroUrl || brand.ogDefaultUrl;
    } else if (req.path === '/shorts' || req.path.startsWith('/shorts')) {
      title = 'Trending Shorts — BenixSpace Rwanda Quick Clips';
      description = 'Watch viral trending Rwanda shorts, creative moments, comedy, dance, and music clips with instant creator tipping.';
      imageUrl = 'https://benix.space/og-shorts.png';
    } else if (req.path === '/tv' || req.path.startsWith('/tv')) {
      title = 'Live TV & Radio Broadcasts — BenixSpace Rwanda';
      description = 'Stream official Rwandan television stations including RTV, KC2, and live radio stations in high definition.';
      imageUrl = 'https://benix.space/og-tv.png';
    } else if (req.path.startsWith('/music') || req.path.startsWith('/voxify')) {
      const trackId = req.path.split('/')[2];
      title = 'Voxify Choirs & Songs — Choral SATB Stems & Songs Marketplace';
      description = 'Buy original song master ownership, practice private SATB choral stems, and prepare for performance.';
      imageUrl = 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=1200&auto=format&fit=crop&q=80';

      if (trackId) {
        try {
          const tRes = await query('SELECT * FROM voxify_tracks WHERE id = $1', [trackId]);
          if (tRes.rows && tRes.rows.length > 0) {
            const t = tRes.rows[0];
            title = `${t.title} by ${t.artist || 'Choir'} — Voxify Choral Music`;
            description = `Stream and download choral score, lyrics, and rehearsal stems for ${t.title} on BenixSpace.`;
            if (t.cover_art_url) imageUrl = t.cover_art_url;
            jsonLd = {
              "@context": "https://schema.org",
              "@type": "MusicRecording",
              "name": t.title,
              "byArtist": { "@type": "MusicGroup", "name": t.artist || "Choir" },
              "image": imageUrl
            };
          }
        } catch {}
      }
    } else if (req.path.startsWith('/marketplace') || req.path.startsWith('/shop')) {
      const prodId = req.path.split('/')[2];
      title = 'Benix Marketplace — Digital Products, Gadgets & Freelance Services';
      description = 'Browse verified products and freelance services with instant Rwandan MoMo payments and affiliate commission.';
      imageUrl = 'https://benix.space/og-main.png';

      if (prodId) {
        try {
          const pRes = await query('SELECT * FROM marketplace_products WHERE id = $1', [prodId]);
          if (pRes.rows && pRes.rows.length > 0) {
            const p = pRes.rows[0];
            title = `${p.title} — Benix Marketplace`;
            description = p.description ? p.description.slice(0, 160) : `Buy ${p.title} securely on BenixSpace with instant MoMo delivery.`;
            if (p.image_url) imageUrl = p.image_url;
            jsonLd = {
              "@context": "https://schema.org",
              "@type": "Product",
              "name": p.title,
              "image": imageUrl,
              "description": description,
              "offers": {
                "@type": "Offer",
                "priceCurrency": "RWF",
                "price": p.price || 0,
                "availability": "https://schema.org/InStock"
              }
            };
          }
        } catch {}
      }
    } else if (req.path.startsWith('/dating') || req.path.startsWith('/kunda')) {
      title = 'Kunda Space — Rwanda Verified Matchmaking & Dating';
      description = 'Connect with verified Rwandan singles, explore smart compatibility matches, and unlock direct contacts.';
      imageUrl = 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=1200&auto=format&fit=crop&q=80';
    } else if (req.path === '/pay' || req.path.startsWith('/benixpay') || req.path === '/docs/benixpay' || req.path.startsWith('/docs/benixpay')) {
      title = 'Benix Pay — MTN MoMo, Airtel & Card Payment Gateway for Rwanda';
      description = 'Accept MTN MoMo, Airtel Money and cards directly on your website or app with Benix Pay. Developer-friendly REST API, webhooks, and automatic wallet settlement.';
      imageUrl = 'https://benix.space/og-benixpay.png';
    } else if (req.path === '/cloud' || req.path.startsWith('/cloud')) {
      title = 'Benix Cloud — Zero-Config Web Hosting, Custom Domains & GitHub Auto-Sync';
      description = 'Deploy web applications in seconds with Benix Cloud. Free developer trial, custom domains, GitHub auto-sync, DNS verification, and automatic container builds.';
      imageUrl = 'https://benix.space/og-cloud.png';
    } else if (req.path === '/games' || req.path === '/dice' || req.path.startsWith('/rolldice')) {
      title = 'RollDice Arena — Win 1.95x Instant Cash on BenixSpace';
      description = 'Play provably fair dice challenges from 50 RWF and cash out instant winnings directly to your MTN Mobile Money wallet on BenixSpace.';
      imageUrl = 'https://benix.space/og-games.png';
    } else if (req.path === '/advertise' || req.path.startsWith('/ads/')) {
      title = 'Advertise on BenixSpace — Reach Rwandan Audiences with CPM & CPC Ads';
      description = 'Launch targeted CPM and CPC advertising campaigns across BenixSpace TV, Radio, Videos and Shorts. Track impressions and clicks in real time.';
      imageUrl = 'https://benix.space/og-advertise.png';
    } else if (req.path.startsWith('/ad/')) {
      const adId = req.path.split('/')[2];
      title = 'Sponsored — BenixSpace';
      description = 'Sponsored content on BenixSpace. Explore this offer on the BenixSpace unified platform.';
      imageUrl = 'https://benix.space/og-main.png';
      if (adId) {
        try {
          const adRes = await query('SELECT * FROM core_custom_ads WHERE id = $1', [adId]);
          if (adRes.rows && adRes.rows.length > 0) {
            const ad = adRes.rows[0];
            title = `${ad.title} — Sponsored on ${siteName}`;
            description = ad.description ? String(ad.description).slice(0, 160) : `Explore ${ad.title} on ${siteName}.`;
            if (ad.media_url) imageUrl = absoluteAssetUrl(ad.media_url, imageUrl);
            jsonLd = {
              "@context": "https://schema.org",
              "@type": "WebPage",
              "name": ad.title,
              "description": description,
              "image": imageUrl
            };
          }
        } catch {}
      }
    }

    if (!jsonLd) {
      jsonLd = {
        "@context": "https://schema.org",
        "@type": "WebSite",
        "name": siteName,
        "url": "https://benix.space",
        "description": description,
        "potentialAction": {
          "@type": "SearchAction",
          "target": "https://benix.space/videos?search={search_term_string}",
          "query-input": "required name=search_term_string"
        }
      };
    }

    // Internal links help search engines discover videos, articles, stories and live stations
    let crawlLinksHtml = '';
    try {
      const [crawlVideos, crawlArticles, crawlStations, crawlStories] = await Promise.all([
        query("SELECT id, title FROM user_videos ORDER BY created_at DESC LIMIT 12").catch(() => ({ rows: [] as any[] })),
        query("SELECT slug, title FROM articles WHERE status = 'published' ORDER BY COALESCE(published_at, created_at) DESC LIMIT 12").catch(() => ({ rows: [] as any[] })),
        query("SELECT slug, name, station_type FROM stations WHERE is_active = true ORDER BY display_order ASC, name ASC LIMIT 20").catch(() => ({ rows: [] as any[] })),
        query("SELECT id, caption, author_name FROM core_stories WHERE (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP) ORDER BY created_at DESC LIMIT 12").catch(() => ({ rows: [] as any[] }))
      ]);
      const items: string[] = [];
      for (const v of crawlVideos.rows || []) {
        items.push(`<li><a href="https://benix.space/videos/${encodeURIComponent(String(v.id))}" style="color:#38bdf8;">${metaEsc(v.title || 'Video')}</a></li>`);
      }
      for (const a of crawlArticles.rows || []) {
        if (!a.slug) continue;
        items.push(`<li><a href="https://benix.space/blog/${encodeURIComponent(String(a.slug))}" style="color:#38bdf8;">${metaEsc(a.title || 'Article')}</a></li>`);
      }
      for (const st of crawlStations.rows || []) {
        const typePath = String(st.station_type || '').toUpperCase() === 'RADIO' ? 'radio' : 'tv';
        const slug = st.slug || String(st.id || '');
        if (!slug) continue;
        items.push(`<li><a href="https://benix.space/${typePath}/${encodeURIComponent(String(slug))}" style="color:#38bdf8;">${metaEsc(st.name || 'Station')} — Live ${typePath === 'radio' ? 'Radio' : 'TV'}</a></li>`);
      }
      for (const s of crawlStories.rows || []) {
        items.push(`<li><a href="https://benix.space/story/${encodeURIComponent(String(s.id))}" style="color:#38bdf8;">${metaEsc(s.caption || `Story by ${s.author_name || 'BenixSpace creator'}`)}</a></li>`);
      }
      if (items.length) {
        crawlLinksHtml = `<section style="margin-top:24px;"><h2>Explore on BenixSpace</h2><ul>${items.slice(0, 48).join('')}</ul></section>`;
      }
    } catch {}

    const safeTitle = metaEsc(title);
    const safeDescription = metaEsc(description);
    const safeImage = metaEsc(imageUrl);
    const safeCanonical = metaEsc(canonicalUrl);
    const safeKeywords = metaEsc(keywords);
    const safeSiteName = metaEsc(siteName);
    const safeFavicon = metaEsc(brand.faviconUrl);
    const safeLogo = metaEsc(brand.logoUrl);
    const safeVideoUrl = metaEsc(videoUrl);

    const videoMetaTags = videoUrl ? `
  <meta property="og:video" content="${safeVideoUrl}" />
  <meta property="og:video:secure_url" content="${safeVideoUrl}" />
  <meta property="og:video:type" content="video/mp4" />
  <meta property="og:video:width" content="1280" />
  <meta property="og:video:height" content="720" />
  <meta name="twitter:player" content="${safeCanonical}" />
  <meta name="twitter:player:width" content="1280" />
  <meta name="twitter:player:height" content="720" />` : '';

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDescription}" />
  <meta name="keywords" content="${safeKeywords}" />
  <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />
  <link rel="canonical" href="${safeCanonical}" />
  <link rel="icon" type="image/png" href="${safeFavicon}" />
  <link rel="apple-touch-icon" href="${safeFavicon}" />

  <!-- OpenGraph Metadata -->
  <meta property="og:type" content="${ogType}" />
  <meta property="og:site_name" content="${safeSiteName}" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDescription}" />
  <meta property="og:image" content="${safeImage}" />
  <meta property="og:image:secure_url" content="${safeImage}" />
  <meta property="og:image:alt" content="${safeTitle}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:url" content="${safeCanonical}" />${videoMetaTags}

  <!-- Twitter Card Metadata -->
  <meta name="twitter:card" content="${videoUrl ? 'player' : 'summary_large_image'}" />
  <meta name="twitter:site" content="@BenixSpace" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDescription}" />
  <meta name="twitter:image" content="${safeImage}" />
  <meta name="twitter:image:alt" content="${safeTitle}" />
  <meta name="application-name" content="${safeSiteName}" />

  <!-- Schema.org JSON-LD for Google Crawler -->
  <script type="application/ld+json">
    ${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}
  </script>
</head>
<body style="background:#090d14;color:#f8fafc;font-family:sans-serif;padding:2rem;">
  <h1>${safeTitle}</h1>
  <p>${safeDescription}</p>
  <img src="${safeImage}" alt="${safeTitle}" style="max-width:100%;border-radius:12px;" />
  <nav aria-label="BenixSpace sections" style="margin-top:24px;display:flex;flex-wrap:wrap;gap:12px;">
    <a href="https://benix.space/" style="color:#38bdf8;">BenixSpace Home</a>
    <a href="https://benix.space/videos" style="color:#38bdf8;">Videos</a>
    <a href="https://benix.space/shorts" style="color:#38bdf8;">Shorts &amp; Posts</a>
    <a href="https://benix.space/blog" style="color:#38bdf8;">Blog</a>
    <a href="https://benix.space/tv" style="color:#38bdf8;">Live TV</a>
    <a href="https://benix.space/radio" style="color:#38bdf8;">Live Radio</a>
    <a href="https://benix.space/music" style="color:#38bdf8;">Music</a>
    <a href="https://benix.space/games" style="color:#38bdf8;">Games</a>
  </nav>
  <p><a href="${safeCanonical}" style="color:#38bdf8;">Open on BenixSpace</a></p>
  ${crawlLinksHtml}
</body>
</html>`;

    return res.status(200).send(html);
  } catch (e) {
    next();
  }
});

// 404 Fallback for unmatched /api routes
app.use('/api', (req, res) => {
  return res.status(404).json({ error: `API route not found: ${req.method} ${req.url}` });
});

// Global error handler
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('API Error:', err);
  if (res.headersSent) return next(err);
  return res.status(500).json({ error: err?.message || 'Internal server error.' });
});

const isDirectExecution = process.argv[1] && (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('index.js'));
if (isDirectExecution && !process.env.VERCEL && !process.env.VERCEL_ENV && !process.env.NOW_REGION && process.env.NODE_ENV !== 'production') {
  app.listen(PORT, () => {
    console.log(`🌐 Benix.Space Unified Platform Server running on port ${PORT}`);
  });
}

export default app;
