import http from 'http';
import https from 'https';
import { query } from '../db/db';
import { WalletService } from './walletService';
import { EmailService } from './emailService';

async function getSystemSetting(key: string, defaultValue?: string): Promise<string | null> {
  const res = await query('SELECT value FROM system_settings WHERE key = $1', [key]).catch(() => ({ rowCount: 0, rows: [] }));
  if (res.rowCount > 0 && res.rows[0].value !== null && res.rows[0].value !== undefined && String(res.rows[0].value).trim() !== '') {
    return String(res.rows[0].value);
  }
  const coreRes = await query('SELECT value FROM core_system_settings WHERE key = $1', [key]).catch(() => ({ rowCount: 0, rows: [] }));
  if (coreRes.rowCount > 0 && coreRes.rows[0].value !== null && coreRes.rows[0].value !== undefined && String(coreRes.rows[0].value).trim() !== '') {
    return String(coreRes.rows[0].value);
  }
  return defaultValue !== undefined ? defaultValue : null;
}

async function setSystemSetting(key: string, value: string): Promise<void> {
  await query(
    `INSERT INTO system_settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
    [key, value]
  ).catch(() => {});
  await query(
    `INSERT INTO core_system_settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
    [key, value]
  ).catch(() => {});
}

// Memory cache for exchange rate
let cachedRate: { rate: number; timestamp: number } | null = null;

// Memory cache for SMM services list (10-minute cache to eliminate slow DB scans & speed up page load)
let cachedServicesList: { all: any[] | null; enabled: any[] | null; timestamp: number } = {
  all: null,
  enabled: null,
  timestamp: 0
};
const SERVICES_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

// Concurrency guards for background provider calls
let tablesEnsuredPromise: Promise<void> | null = null;
let pendingSweepInFlight = false;
let statusSyncInFlight = false;
const userMaintenanceAt = new Map<string, number>();

// User-facing status mapping for provider statuses
const PROVIDER_STATUS_MAP: Record<string, string> = {
  pending: 'processing',
  queued: 'processing',
  processing: 'processing',
  'in progress': 'in_progress',
  inprogress: 'in_progress',
  in_progress: 'in_progress',
  completed: 'completed',
  complete: 'completed',
  partial: 'partial',
  canceled: 'canceled',
  cancelled: 'canceled',
  refunded: 'refunded'
};

export function invalidateSmmServicesCache() {
  cachedServicesList = { all: null, enabled: null, timestamp: 0 };
}

/**
 * Intelligent Platform & Subcategory Extractor for SMM services
 * Splits complex category strings into a primary platform (TikTok, YouTube, etc.)
 * and a clean subcategory (e.g. "Story Services", "Followers", "Likes", "Video Views")
 */
export function parsePlatformAndSubcategory(categoryStr: string, serviceName: string = ''): { platform: string; subcategory: string } {
  const cat = (categoryStr || '').trim();
  const lowerCat = cat.toLowerCase();
  const lowerName = (serviceName || '').toLowerCase();
  const combined = `${lowerCat} ${lowerName}`;

  let platform = 'Other Services';
  if (combined.includes('tiktok')) {
    platform = 'TikTok';
  } else if (combined.includes('youtube') || combined.includes('yt ')) {
    platform = 'YouTube';
  } else if (combined.includes('instagram') || combined.includes('ig ')) {
    platform = 'Instagram';
  } else if (combined.includes('facebook') || combined.includes('fb ')) {
    platform = 'Facebook';
  } else if (combined.includes('twitter') || combined.includes('x.com') || combined.includes('x boost') || lowerCat.includes('twitter')) {
    platform = 'Twitter / X';
  } else if (combined.includes('spotify') || combined.includes('audiomack') || combined.includes('deezer') || combined.includes('boomplay') || combined.includes('apple music') || combined.includes('podcast')) {
    platform = 'Music & Audio';
  } else if (combined.includes('telegram')) {
    platform = 'Telegram';
  } else if (combined.includes('threads')) {
    platform = 'Threads';
  } else if (combined.includes('linkedin')) {
    platform = 'LinkedIn';
  } else if (combined.includes('discord')) {
    platform = 'Discord';
  } else if (combined.includes('website') || combined.includes('traffic') || combined.includes('seo')) {
    platform = 'Web Traffic';
  }

  // Derive human-readable subcategory
  let subcategory = cat;
  if (platform !== 'Other Services') {
    const cleanSub = cat
      .replace(new RegExp(`^\\W*${platform.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&')}\\W*[-–—:]?\\W*`, 'i'), '')
      .replace(/^[-–—:]\s*/, '')
      .trim();
    if (cleanSub.length > 2) {
      subcategory = cleanSub;
    }
  }

  return { platform, subcategory };
}

export class SmmService {
  /**
   * Real-time currency exchange rate API (USD to RWF)
   * Fetches live rate from open exchange API with 1-hour cache and DB fallback
   */
  static async getLiveExchangeRate(): Promise<number> {
    const ONE_HOUR = 3600000;
    if (cachedRate && Date.now() - cachedRate.timestamp < ONE_HOUR) {
      return cachedRate.rate;
    }

    try {
      const liveRate = await new Promise<number>((resolve, reject) => {
        https.get('https://open.er-api.com/v6/latest/USD', (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try {
              const json = JSON.parse(data);
              const rwf = json.rates?.RWF;
              if (typeof rwf === 'number' && rwf > 500) {
                resolve(Number(rwf.toFixed(2)));
              } else {
                reject(new Error('Invalid RWF rate in response'));
              }
            } catch (e) {
              reject(e);
            }
          });
        }).on('error', reject);
      });

      cachedRate = { rate: liveRate, timestamp: Date.now() };
      await setSystemSetting('rwf_per_usd', String(liveRate));
      return liveRate;
    } catch (err: any) {
      console.warn('Live exchange rate API failed, checking stored fallback:', err.message);
      const dbRateStr = await getSystemSetting('rwf_per_usd', '1480');
      const fallback = parseFloat(dbRateStr || '1480') || 1480;
      cachedRate = { rate: fallback, timestamp: Date.now() };
      return fallback;
    }
  }

  static async ensureTables(): Promise<void> {
    if (tablesEnsuredPromise) return tablesEnsuredPromise;
    tablesEnsuredPromise = this.runEnsureTables();
    return tablesEnsuredPromise;
  }

  private static async runEnsureTables(): Promise<void> {
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS smm_services (
          id SERIAL PRIMARY KEY,
          service_id INT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          description TEXT,
          category TEXT NOT NULL,
          type TEXT DEFAULT 'Default',
          rate_usd NUMERIC(12, 4) NOT NULL,
          rate_rwf NUMERIC(12, 2) NOT NULL,
          min_quantity INT DEFAULT 10,
          max_quantity INT DEFAULT 100000,
          refill BOOLEAN DEFAULT FALSE,
          cancel BOOLEAN DEFAULT FALSE,
          is_enabled BOOLEAN DEFAULT TRUE,
          custom_markup_percent NUMERIC(5, 2) DEFAULT 30.00,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )
      `).catch(() => {});

      await query(`
        CREATE TABLE IF NOT EXISTS smm_orders (
          id SERIAL PRIMARY KEY,
          user_id VARCHAR(255) NOT NULL,
          service_id INT NOT NULL,
          service_name TEXT NOT NULL,
          category TEXT NOT NULL,
          link TEXT NOT NULL,
          quantity INT NOT NULL,
          charge_rwf NUMERIC(15, 2) NOT NULL,
          charge_usd NUMERIC(12, 4) NOT NULL,
          external_order_id VARCHAR(100),
          status VARCHAR(50) DEFAULT 'pending',
          status_details JSONB,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )
      `).catch(() => {});

      await query(`
        CREATE TABLE IF NOT EXISTS admin_notifications (
          id SERIAL PRIMARY KEY,
          type VARCHAR(50) NOT NULL,
          title TEXT NOT NULL,
          message TEXT NOT NULL,
          metadata JSONB,
          is_read BOOLEAN DEFAULT FALSE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )
      `).catch(() => {});

      // Auto-retry + provider status sync columns
      await query(`ALTER TABLE smm_orders ADD COLUMN IF NOT EXISTS retry_count INT DEFAULT 0`).catch(() => {});
      await query(`ALTER TABLE smm_orders ADD COLUMN IF NOT EXISTS last_retry_at TIMESTAMP WITH TIME ZONE`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_smm_orders_status ON smm_orders(status, last_retry_at)`).catch(() => {});

      // Add high-performance indexes on smm_services
      await query(`
        CREATE INDEX IF NOT EXISTS idx_smm_services_enabled ON smm_services(is_enabled, category);
        CREATE INDEX IF NOT EXISTS idx_smm_services_cat ON smm_services(category);
      `).catch(() => {});

      // Recommended services flag, description, + per-user favorites
      await query(`ALTER TABLE smm_services ADD COLUMN IF NOT EXISTS is_recommended BOOLEAN DEFAULT FALSE`).catch(() => {});
      try {
        await query(`ALTER TABLE smm_services ADD COLUMN IF NOT EXISTS description TEXT`);
      } catch (descErr: any) {
        console.warn('Could not add smm_services.description column:', descErr?.message);
      }
      await query(`
        CREATE TABLE IF NOT EXISTS smm_favorites (
          id SERIAL PRIMARY KEY,
          user_id VARCHAR(255) NOT NULL,
          service_id INT NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(user_id, service_id)
        )
      `).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_smm_favorites_user ON smm_favorites(user_id)`).catch(() => {});
    } catch (err: any) {
      tablesEnsuredPromise = null;
      console.warn('ensureTables non-fatal:', err.message);
    }
  }

  static async callApi(action: string, extraParams: Record<string, any> = {}): Promise<any> {
    const apiKey = (await getSystemSetting('smm_api_key')) || '4eb27fc1b22e70e9f168bc6391d4e7ef';
    const apiUrl = (await getSystemSetting('smm_api_url')) || 'https://smmfollows.com/api/v2';

    const params = new URLSearchParams({
      key: apiKey.trim(),
      action: action.trim(),
      ...Object.fromEntries(
        Object.entries(extraParams).map(([k, v]) => [k, String(v !== undefined && v !== null ? v : '')])
      )
    });
    const postData = params.toString();

    const doRequest = (targetUrl: string, redirectsLeft: number): Promise<any> =>
      new Promise((resolve) => {
        try {
          const urlObj = new URL(targetUrl);
          const isHttps = urlObj.protocol === 'https:';
          const client = isHttps ? https : http;

          const req = client.request(
            {
              hostname: urlObj.hostname,
              port: urlObj.port || (isHttps ? 443 : 80),
              path: urlObj.pathname + (urlObj.search || ''),
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(postData),
                'Accept': 'application/json, text/plain, */*',
                'User-Agent': 'BenixSpace/2.0'
              }
            },
            (res) => {
              const statusCode = res.statusCode || 0;
              const location = res.headers?.location;
              // Follow provider redirects (e.g. http->https or www/apex domain changes) and re-POST params
              if ([301, 302, 303, 307, 308].includes(statusCode) && location && redirectsLeft > 0) {
                res.resume();
                try {
                  const nextUrl = new URL(String(location), targetUrl).toString();
                  resolve(doRequest(nextUrl, redirectsLeft - 1));
                } catch {
                  resolve({ error: 'Invalid redirect from SMM provider.', httpStatus: statusCode });
                }
                return;
              }

              let body = '';
              res.on('data', (c) => (body += c));
              res.on('end', () => {
                try {
                  const parsed = JSON.parse(body);
                  resolve(parsed);
                } catch {
                  console.warn(`[SMM API] Non-JSON response for action "${action}" (HTTP ${statusCode}):`, body.slice(0, 300));
                  resolve({
                    error: `Unexpected response from SMM provider (HTTP ${statusCode}).`,
                    raw: body.slice(0, 1000),
                    httpStatus: statusCode
                  });
                }
              });
            }
          );

          req.setTimeout(10000, () => {
            req.destroy(new Error('SMM API timeout'));
            resolve({ error: 'SMM API connection timed out.' });
          });

          req.on('error', (err) => {
            resolve({ error: err.message || 'Network error contacting SMM provider.' });
          });

          req.write(postData);
          req.end();
        } catch (err: any) {
          resolve({ error: err.message || 'Invalid API URL' });
        }
      });

    return doRequest(apiUrl, 3);
  }

  private static extractProviderOrderId(res: any): string | null {
    if (!res || typeof res !== 'object' || res.error) return null;
    const oid = res.order;
    if (oid === undefined || oid === null) return null;
    const str = String(oid).trim();
    if (!str || str === '0' || str.toLowerCase() === 'false') return null;
    return str;
  }

  private static mapProviderStatus(rawStatus: any): string | null {
    const raw = String(rawStatus ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!raw) return null;
    return PROVIDER_STATUS_MAP[raw] || raw.replace(/\s+/g, '_');
  }

  private static async resolveAdminAlertEmail(): Promise<string> {
    const envEmail = process.env.SUPERADMIN_EMAIL || process.env.DEFAULT_ADMIN_EMAIL;
    if (envEmail && envEmail.trim()) return envEmail.trim();
    try {
      const adminRes = await query(
        `SELECT email FROM core_users
         WHERE LOWER(COALESCE(role, '')) IN ('superadmin', 'admin')
           AND email IS NOT NULL AND email <> ''
         ORDER BY CASE WHEN LOWER(COALESCE(role, '')) = 'superadmin' THEN 0 ELSE 1 END, created_at ASC
         LIMIT 1`
      );
      const dbEmail = adminRes.rows?.[0]?.email;
      if (dbEmail && String(dbEmail).trim()) return String(dbEmail).trim();
    } catch {}
    return 'benirabok@gmail.com';
  }

  static async alertAdminLowBalance(details: {
    orderId?: number;
    userId: string;
    serviceName: string;
    chargeUsd: number;
    chargeRwf: number;
    currentBalance?: number | string;
    reason?: string;
    depositRequired?: boolean;
  }): Promise<void> {
    const adminEmail = await this.resolveAdminAlertEmail();
    const balDisplay = details.currentBalance !== undefined ? `$${details.currentBalance}` : 'unavailable';
    const orderLabel = details.orderId ? `Order #${details.orderId}` : 'An SMM order';
    const adminMsg = `⚠️ SMM Balance Alert! ${orderLabel} for user #${details.userId} ("${details.serviceName}") costs $${details.chargeUsd} USD (${details.chargeRwf.toLocaleString()} RWF). Current SMM balance: ${balDisplay}. Please deposit funds on https://smmfollows.com so the queued order can be placed automatically.`;

    await query(
      `INSERT INTO admin_notifications (type, title, message, metadata)
       VALUES ('low_smm_balance', '⚠️ SMM Deposit Required', $1, $2)`,
      [adminMsg, JSON.stringify(details)]
    ).catch(() => {});

    try {
      await EmailService.sendEmail({
        to: adminEmail,
        subject: `🚨 Action Required: Deposit SMM Balance on SMMFollows.com`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background: #0f172a; color: #f8fafc; border-radius: 16px; border: 2px solid #ef4444;">
            <h2 style="color: #ef4444; margin-top: 0;">⚠️ SMM Follows Balance Low - Deposit Required</h2>
            <p style="font-size: 15px; line-height: 1.6; color: #cbd5e1;">
              A user placed a Social Media Boost order, but your balance on <strong>smmfollows.com</strong> is low or insufficient.
            </p>
            <div style="background: #1e293b; padding: 16px; border-radius: 12px; margin: 16px 0; border: 1px solid #334155;">
              ${details.orderId ? `<p style="margin: 6px 0;"><strong>Order ID:</strong> #${details.orderId}</p>` : ''}
              <p style="margin: 6px 0;"><strong>Service:</strong> ${details.serviceName}</p>
              <p style="margin: 6px 0;"><strong>Required Cost (USD):</strong> $${details.chargeUsd}</p>
              <p style="margin: 6px 0;"><strong>Paid by User (RWF):</strong> ${details.chargeRwf.toLocaleString()} RWF (debited from user's real wallet)</p>
              <p style="margin: 6px 0;"><strong>Current SMM Balance:</strong> ${balDisplay}</p>
              ${details.reason ? `<p style="margin: 6px 0;"><strong>Reason:</strong> ${String(details.reason).slice(0, 300)}</p>` : ''}
              <p style="margin: 6px 0;"><strong>Order Status:</strong> Shown to user as <span style="color: #f59e0b; font-weight: bold;">Pending</span></p>
            </div>
            <p style="font-size: 14px; color: #94a3b8;">
              Please log into <a href="https://smmfollows.com" style="color: #38bdf8;">smmfollows.com</a>, deposit funds, and BenixSpace will automatically place the queued order on the next retry check (no manual action needed).
            </p>
          </div>
        `
      });
    } catch (err: any) {
      console.warn('Failed to send SMM balance email alert:', err.message);
    }
  }

  static async getBalance(): Promise<{ success: boolean; balance: number; currency: string; error?: string }> {
    try {
      const data = await this.callApi('balance');
      if (data?.error) {
        return { success: false, balance: 0, currency: 'USD', error: data.error };
      }
      return { success: true, balance: Number(data?.balance || 0), currency: data?.currency || 'USD' };
    } catch (err: any) {
      return { success: false, balance: 0, currency: 'USD', error: err.message };
    }
  }

  static async seedDefaultServicesIfEmpty(): Promise<void> {
    try {
      const countRes = await query('SELECT COUNT(*) as count FROM smm_services');
      const count = Number(countRes.rows[0]?.count || 0);
      if (count > 0) return;

      const rwfRate = await this.getLiveExchangeRate();
      const markup = 30; // 30% default profit

      const defaultServices = [
        { service_id: 101, name: 'Instagram Followers (HQ Real & Active - High Retention)', category: 'Instagram Boost', rate_usd: 1.20, min: 50, max: 50000, refill: true },
        { service_id: 102, name: 'Instagram Likes (Instant Delivery - Non-Drop)', category: 'Instagram Boost', rate_usd: 0.45, min: 20, max: 20000, refill: true },
        { service_id: 103, name: 'Instagram Reels Views + Reach Boost', category: 'Instagram Boost', rate_usd: 0.15, min: 100, max: 500000, refill: true },
        { service_id: 201, name: 'TikTok Followers (Real Organic Worldwide Profiles)', category: 'TikTok Boost', rate_usd: 1.60, min: 50, max: 100000, refill: true },
        { service_id: 202, name: 'TikTok Likes & Hearts (Fast Delivery)', category: 'TikTok Boost', rate_usd: 0.35, min: 50, max: 50000, refill: true },
        { service_id: 203, name: 'TikTok Video Views (Viral Algorithm Booster)', category: 'TikTok Boost', rate_usd: 0.10, min: 200, max: 1000000, refill: true },
        { service_id: 301, name: 'YouTube Subscribers (Real Profiles - Non-Drop 30-Day)', category: 'YouTube Growth', rate_usd: 4.80, min: 50, max: 10000, refill: true },
        { service_id: 302, name: 'YouTube Video Views (High Retention - Monetizable)', category: 'YouTube Growth', rate_usd: 1.90, min: 100, max: 100000, refill: true },
        { service_id: 303, name: 'YouTube Watch Hours (4000h Monetization Booster)', category: 'YouTube Growth', rate_usd: 12.00, min: 100, max: 4000, refill: true },
        { service_id: 401, name: 'Facebook Page Likes & Real Followers', category: 'Facebook Growth', rate_usd: 2.10, min: 50, max: 25000, refill: true },
        { service_id: 402, name: 'Facebook Post Likes & Reactions', category: 'Facebook Growth', rate_usd: 0.60, min: 50, max: 10000, refill: true },
        { service_id: 501, name: 'X / Twitter Followers (Worldwide Active)', category: 'X (Twitter) Boost', rate_usd: 3.20, min: 50, max: 20000, refill: true },
        { service_id: 502, name: 'X / Twitter Retweets & Likes Combo', category: 'X (Twitter) Boost', rate_usd: 1.10, min: 25, max: 10000, refill: true },
        { service_id: 601, name: 'Telegram Channel Members (Zero Drop - Guaranteed)', category: 'Telegram Channels', rate_usd: 1.40, min: 50, max: 50000, refill: true },
        { service_id: 701, name: 'Spotify Music Plays (Royalties Eligible Streams)', category: 'Music & Audio', rate_usd: 1.80, min: 500, max: 100000, refill: true }
      ];

      const hasDescription = await this.hasDescriptionColumn();
      for (const s of defaultServices) {
        const rateRwf = Math.ceil(s.rate_usd * rwfRate * (1 + markup / 100));
        const description = `${s.name} — professional ${s.category} service delivered automatically with fast start and reliable completion.`;
        try {
          if (hasDescription) {
            await query(
              `INSERT INTO smm_services (
                service_id, name, description, category, type, rate_usd, rate_rwf, min_quantity, max_quantity, refill, cancel, is_enabled, custom_markup_percent
              ) VALUES ($1, $2, $3, $4, 'Default', $5, $6, $7, $8, $9, FALSE, TRUE, $10)
              ON CONFLICT (service_id) DO NOTHING`,
              [s.service_id, s.name, description, s.category, s.rate_usd, rateRwf, s.min, s.max, s.refill, markup]
            );
          } else {
            await query(
              `INSERT INTO smm_services (
                service_id, name, category, type, rate_usd, rate_rwf, min_quantity, max_quantity, refill, cancel, is_enabled, custom_markup_percent
              ) VALUES ($1, $2, $3, 'Default', $4, $5, $6, $7, $8, FALSE, TRUE, $9)
              ON CONFLICT (service_id) DO NOTHING`,
              [s.service_id, s.name, s.category, s.rate_usd, rateRwf, s.min, s.max, s.refill, markup]
            );
          }
        } catch (err: any) {
          console.warn('seedDefaultServicesIfEmpty row skipped:', err?.message);
        }
      }
    } catch (e: any) {
      console.warn('seedDefaultServicesIfEmpty non-fatal:', e.message);
    }
  }

  private static async hasDescriptionColumn(): Promise<boolean> {
    try {
      await query('SELECT description FROM smm_services LIMIT 0');
      return true;
    } catch {
      return false;
    }
  }

  private static async fetchServiceRows(showAll: boolean): Promise<any[]> {
    const queryFor = (columnsSql: string) =>
      showAll
        ? `SELECT ${columnsSql} FROM smm_services ORDER BY category ASC, rate_rwf ASC`
        : `SELECT ${columnsSql} FROM smm_services WHERE is_enabled = TRUE ORDER BY category ASC, rate_rwf ASC`;

    const baseColumns = 'id, service_id, name, category, type, rate_usd, rate_rwf, min_quantity, max_quantity, refill, cancel, is_enabled, custom_markup_percent';
    const fullColumns = `id, service_id, name, description, category, type, rate_usd, rate_rwf, min_quantity, max_quantity, refill, cancel, is_enabled, is_recommended, custom_markup_percent`;
    const noDescColumns = `id, service_id, name, NULL::TEXT AS description, category, type, rate_usd, rate_rwf, min_quantity, max_quantity, refill, cancel, is_enabled, is_recommended, custom_markup_percent`;
    const minimalColumns = `id, service_id, name, NULL::TEXT AS description, category, type, rate_usd, rate_rwf, min_quantity, max_quantity, refill, cancel, is_enabled, FALSE AS is_recommended, custom_markup_percent`;

    try {
      const res = await query(queryFor(fullColumns));
      return res.rows || [];
    } catch (fullErr: any) {
      console.warn('[SMM] Full services query failed, retrying without description:', fullErr?.message);
      try {
        const res = await query(queryFor(noDescColumns));
        return res.rows || [];
      } catch (noDescErr: any) {
        console.warn('[SMM] Services query without description failed, retrying minimal columns:', noDescErr?.message);
        const res = await query(queryFor(minimalColumns));
        return res.rows || [];
      }
    }
  }

  static async getServices(showAll: boolean = false): Promise<any[]> {
    await this.ensureTables();
    const now = Date.now();
    if (showAll && cachedServicesList.all && now - cachedServicesList.timestamp < SERVICES_CACHE_TTL) {
      return cachedServicesList.all;
    }
    if (!showAll && cachedServicesList.enabled && now - cachedServicesList.timestamp < SERVICES_CACHE_TTL) {
      return cachedServicesList.enabled;
    }

    try {
      let rows = await this.fetchServiceRows(showAll);

      if (rows.length === 0 && !showAll) {
        await this.seedDefaultServicesIfEmpty();
        rows = await this.fetchServiceRows(showAll);
      }

      // Enrich with intelligent platform and cleaned subcategory
      const enriched = rows.map((svc: any) => {
        const { platform, subcategory } = parsePlatformAndSubcategory(svc.category, svc.name);
        return {
          ...svc,
          platform,
          subcategory
        };
      });

      if (enriched.length > 0) {
        if (showAll) {
          cachedServicesList.all = enriched;
        } else {
          cachedServicesList.enabled = enriched;
        }
        cachedServicesList.timestamp = now;
      }

      return enriched;
    } catch (err: any) {
      console.warn('SMM getServices failed:', err?.message);
      return [];
    }
  }

  static async syncServices(): Promise<{ success: boolean; count: number; error?: string; message?: string }> {
    await this.ensureTables();
    const services = await this.callApi('services');
    if (!Array.isArray(services)) {
      await this.seedDefaultServicesIfEmpty();
      const currentServices = await this.getServices(true);
      return {
        success: currentServices.length > 0,
        count: currentServices.length,
        error: services?.error ? `SMM Provider response: ${services.error}` : 'Unable to sync live services. Initial services catalog active.'
      };
    }

    const defaultMarkup = Number(await getSystemSetting('smm_default_markup_percent', '30')) || 30;
    const rwfRate = await this.getLiveExchangeRate();

    let syncedCount = 0;
    const hasDescription = await this.hasDescriptionColumn();
    for (const s of services) {
      if (!s.service || !s.name) continue;
      const rateUsd = Number(s.rate || 0);
      const rateRwf = Math.ceil(rateUsd * rwfRate * (1 + defaultMarkup / 100));
      const description = String(s.desc ?? s.description ?? s.note ?? s.details ?? s.info ?? '').trim();

      try {
        if (hasDescription) {
          await query(
            `INSERT INTO smm_services (
              service_id, name, description, category, type, rate_usd, rate_rwf, min_quantity, max_quantity, refill, cancel, custom_markup_percent
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            ON CONFLICT (service_id) DO UPDATE SET
              name = EXCLUDED.name,
              description = COALESCE(NULLIF(EXCLUDED.description, ''), smm_services.description),
              category = EXCLUDED.category,
              type = EXCLUDED.type,
              rate_usd = EXCLUDED.rate_usd,
              rate_rwf = CASE 
                WHEN smm_services.custom_markup_percent IS NOT NULL 
                THEN CEIL(EXCLUDED.rate_usd * $13 * (1 + smm_services.custom_markup_percent / 100))
                ELSE EXCLUDED.rate_rwf
              END,
              min_quantity = EXCLUDED.min_quantity,
              max_quantity = EXCLUDED.max_quantity,
              refill = EXCLUDED.refill,
              cancel = EXCLUDED.cancel,
              updated_at = CURRENT_TIMESTAMP`,
            [
              Number(s.service),
              s.name,
              description,
              s.category || 'General',
              s.type || 'Default',
              rateUsd,
              rateRwf,
              parseInt(s.min) || 10,
              parseInt(s.max) || 100000,
              Boolean(s.refill),
              Boolean(s.cancel),
              defaultMarkup,
              rwfRate
            ]
          );
        } else {
          await query(
            `INSERT INTO smm_services (
              service_id, name, category, type, rate_usd, rate_rwf, min_quantity, max_quantity, refill, cancel, custom_markup_percent
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            ON CONFLICT (service_id) DO UPDATE SET
              name = EXCLUDED.name,
              category = EXCLUDED.category,
              type = EXCLUDED.type,
              rate_usd = EXCLUDED.rate_usd,
              rate_rwf = CASE 
                WHEN smm_services.custom_markup_percent IS NOT NULL 
                THEN CEIL(EXCLUDED.rate_usd * $12 * (1 + smm_services.custom_markup_percent / 100))
                ELSE EXCLUDED.rate_rwf
              END,
              min_quantity = EXCLUDED.min_quantity,
              max_quantity = EXCLUDED.max_quantity,
              refill = EXCLUDED.refill,
              cancel = EXCLUDED.cancel,
              updated_at = CURRENT_TIMESTAMP`,
            [
              Number(s.service),
              s.name,
              s.category || 'General',
              s.type || 'Default',
              rateUsd,
              rateRwf,
              parseInt(s.min) || 10,
              parseInt(s.max) || 100000,
              Boolean(s.refill),
              Boolean(s.cancel),
              defaultMarkup,
              rwfRate
            ]
          );
        }
        syncedCount++;
      } catch (err: any) {
        console.warn('SMM sync row failed:', err?.message);
      }
    }

    invalidateSmmServicesCache();
    return { success: true, count: syncedCount, message: `Successfully synced ${syncedCount} services from SMMFollows.` };
  }

  static async toggleService(id: string | number, isEnabled?: boolean): Promise<any> {
    await this.ensureTables();
    let res;
    if (isEnabled !== undefined) {
      res = await query('UPDATE smm_services SET is_enabled = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *', [Boolean(isEnabled), id]);
    } else {
      res = await query('UPDATE smm_services SET is_enabled = NOT is_enabled, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *', [id]);
    }
    invalidateSmmServicesCache();
    return res.rows[0];
  }

  static async toggleRecommended(id: string | number, isRecommended?: boolean): Promise<any> {
    await this.ensureTables();
    let res;
    if (isRecommended !== undefined) {
      res = await query('UPDATE smm_services SET is_recommended = $1, updated_at = CURRENT_TIMESTAMP WHERE id::text = $2 OR service_id::text = $2 RETURNING *', [Boolean(isRecommended), String(id)]);
    } else {
      res = await query('UPDATE smm_services SET is_recommended = NOT COALESCE(is_recommended, FALSE), updated_at = CURRENT_TIMESTAMP WHERE id::text = $1 OR service_id::text = $1 RETURNING *', [String(id)]);
    }
    invalidateSmmServicesCache();
    return res.rows[0];
  }

  static async getFavorites(userId: string): Promise<number[]> {
    await this.ensureTables();
    const res = await query('SELECT service_id FROM smm_favorites WHERE user_id = $1 ORDER BY created_at DESC', [String(userId)]).catch(() => ({ rows: [] as any[] }));
    return (res.rows || []).map((r: any) => Number(r.service_id)).filter((n: number) => Number.isFinite(n));
  }

  static async toggleFavorite(userId: string, serviceId: number): Promise<{ favoriteServiceIds: number[]; isFavorite: boolean }> {
    await this.ensureTables();
    const sid = Number(serviceId);
    if (!Number.isFinite(sid)) {
      return { favoriteServiceIds: await this.getFavorites(userId), isFavorite: false };
    }
    const existing = await query('SELECT id FROM smm_favorites WHERE user_id = $1 AND service_id = $2 LIMIT 1', [String(userId), sid]).catch(() => ({ rowCount: 0 }));
    let isFavorite = false;
    if (existing.rowCount && existing.rowCount > 0) {
      await query('DELETE FROM smm_favorites WHERE user_id = $1 AND service_id = $2', [String(userId), sid]).catch(() => {});
      isFavorite = false;
    } else {
      await query('INSERT INTO smm_favorites (user_id, service_id) VALUES ($1, $2) ON CONFLICT (user_id, service_id) DO NOTHING', [String(userId), sid]).catch(() => {});
      isFavorite = true;
    }
    return { favoriteServiceIds: await this.getFavorites(userId), isFavorite };
  }

  static async bulkToggleServices(serviceIds: number[], isEnabled: boolean): Promise<{ success: boolean; count: number }> {
    await this.ensureTables();
    if (!Array.isArray(serviceIds) || serviceIds.length === 0) {
      return { success: true, count: 0 };
    }
    const res = await query(
      'UPDATE smm_services SET is_enabled = $1, updated_at = CURRENT_TIMESTAMP WHERE id = ANY($2::int[])',
      [Boolean(isEnabled), serviceIds]
    );
    invalidateSmmServicesCache();
    return { success: true, count: res.rowCount || 0 };
  }

  static async updatePricing(id: string | number, markup?: number, rateRwf?: number): Promise<any> {
    await this.ensureTables();
    const rwfRate = await this.getLiveExchangeRate();
    let res;
    if (markup !== undefined) {
      res = await query(
        `UPDATE smm_services 
         SET custom_markup_percent = $1, 
             rate_rwf = CEIL(rate_usd * $2 * (1 + $1 / 100)),
             updated_at = CURRENT_TIMESTAMP 
         WHERE id = $3 RETURNING *`,
        [Number(markup), rwfRate, id]
      );
    } else if (rateRwf !== undefined) {
      res = await query('UPDATE smm_services SET rate_rwf = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *', [Number(rateRwf), id]);
    }
    invalidateSmmServicesCache();
    return res?.rows[0];
  }

  static async getSettings(): Promise<any> {
    const apiKey = (await getSystemSetting('smm_api_key')) || '4eb27fc1b22e70e9f168bc6391d4e7ef';
    const apiUrl = (await getSystemSetting('smm_api_url')) || 'https://smmfollows.com/api/v2';
    const defaultMarkup = Number(await getSystemSetting('smm_default_markup_percent', '30')) || 30;
    const rwfPerUsd = await this.getLiveExchangeRate();
    return { apiKey, apiUrl, defaultMarkup, rwfPerUsd };
  }

  static async saveSettings(apiKey?: string, defaultMarkup?: number, rwfPerUsd?: number): Promise<void> {
    if (apiKey !== undefined) await setSystemSetting('smm_api_key', String(apiKey).trim());
    if (defaultMarkup !== undefined) await setSystemSetting('smm_default_markup_percent', String(defaultMarkup));
    if (rwfPerUsd !== undefined) await setSystemSetting('rwf_per_usd', String(rwfPerUsd));
    invalidateSmmServicesCache();
  }

  static async placeOrder(userId: string, serviceId: number | string, link: string, quantity: number): Promise<any> {
    await this.ensureTables();
    const qty = parseInt(String(quantity));
    const sRes = await query('SELECT * FROM smm_services WHERE (id = $1 OR service_id = $1) AND is_enabled = TRUE', [serviceId]);
    if (sRes.rowCount === 0) {
      throw new Error('Selected service is currently unavailable or disabled.');
    }

    const svc = sRes.rows[0];
    if (qty < svc.min_quantity || qty > svc.max_quantity) {
      throw new Error(`Quantity must be between ${svc.min_quantity.toLocaleString()} and ${svc.max_quantity.toLocaleString()}.`);
    }

    const chargeRwf = Math.ceil(Number(svc.rate_rwf) * (qty / 1000));
    const chargeUsd = Number((Number(svc.rate_usd) * (qty / 1000)).toFixed(4));

    // 1. Debit User's Real Wallet Strictly (never from bonus wallet)
    await WalletService.debit(
      userId,
      chargeRwf,
      'smm',
      'smm_boost_order',
      `Social Boost: ${svc.name} (${qty.toLocaleString()})`,
      `smm_ord_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      { service_id: svc.service_id, service_name: svc.name, quantity: qty, target_link: link, charge_usd: chargeUsd }
    );

    const createPendingOrder = async (details: Record<string, any>) => {
      const ordRes = await query(
        `INSERT INTO smm_orders (
          user_id, service_id, service_name, category, link, quantity, charge_rwf, charge_usd, status, status_details
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending_deposit', $9) RETURNING *`,
        [
          userId,
          svc.service_id,
          svc.name,
          svc.category,
          link.trim(),
          qty,
          chargeRwf,
          chargeUsd,
          JSON.stringify(details)
        ]
      );
      const order = ordRes.rows[0];

      await this.alertAdminLowBalance({
        orderId: order.id,
        userId,
        serviceName: svc.name,
        chargeUsd,
        chargeRwf,
        currentBalance: details.currentBalance,
        reason: details.reason,
        depositRequired: true
      });

      return {
        success: true,
        order,
        orderId: order.id,
        status: 'pending_deposit',
        displayStatus: 'Pending',
        message: `Order #${order.id} received — Status: Pending. It will be placed automatically once the SMM provider balance is available.`
      };
    };

    // 2. Check SMM Provider USD balance
    let smmBal: any = null;
    try {
      smmBal = await this.callApi('balance');
    } catch {}

    const balanceKnown = Boolean(
      smmBal && !smmBal.error && smmBal.balance !== undefined && smmBal.balance !== null && Number.isFinite(Number(smmBal.balance))
    );
    const currentUsdBal = balanceKnown ? Number(smmBal.balance) : undefined;

    // 3. Insufficient provider balance: queue order as pending & email admin to deposit
    if (balanceKnown && Number(currentUsdBal) < chargeUsd) {
      return await createPendingOrder({
        reason: 'insufficient_provider_balance',
        currentBalance: currentUsdBal
      });
    }

    // 4. Attempt to place immediately on provider (also when balance endpoint is unavailable)
    const addRes = await this.callApi('add', {
      service: svc.service_id,
      link: link.trim(),
      quantity: qty
    });
    const externalOrderId = this.extractProviderOrderId(addRes);

    if (externalOrderId) {
      const ordRes = await query(
        `INSERT INTO smm_orders (
          user_id, service_id, service_name, category, link, quantity, charge_rwf, charge_usd, external_order_id, status, status_details
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'processing', $10) RETURNING *`,
        [
          userId,
          svc.service_id,
          svc.name,
          svc.category,
          link.trim(),
          qty,
          chargeRwf,
          chargeUsd,
          externalOrderId,
          JSON.stringify({ providerResponse: addRes, providerStatus: addRes?.status || null })
        ]
      );
      const order = ordRes.rows[0];
      return {
        success: true,
        order,
        orderId: order.id,
        status: 'processing',
        externalOrderId,
        message: `Order #${order.id} received — Status: Processing (Provider Order #${externalOrderId}).`
      };
    }

    // 5. Provider rejected/did not accept the order: show Pending to the user, alert admin, auto-retry later
    return await createPendingOrder({
      reason: addRes?.error || 'provider_order_failed',
      currentBalance: currentUsdBal,
      providerBalanceError: smmBal?.error || null,
      providerResponse: addRes || null
    });
  }

  private static async submitOrderToProvider(ord: any): Promise<{ success: boolean; externalOrderId?: string; error?: string }> {
    const addRes = await this.callApi('add', {
      service: ord.service_id,
      link: ord.link,
      quantity: ord.quantity
    });
    const externalOrderId = this.extractProviderOrderId(addRes);

    if (externalOrderId) {
      await query(
        `UPDATE smm_orders
         SET external_order_id = $1,
             status = 'processing',
             retry_count = COALESCE(retry_count, 0) + 1,
             last_retry_at = CURRENT_TIMESTAMP,
             status_details = (CASE WHEN status_details IS NULL OR jsonb_typeof(status_details) <> 'object' THEN '{}'::jsonb ELSE status_details END) || $2::jsonb,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [
          externalOrderId,
          JSON.stringify({
            providerResponse: addRes,
            providerStatus: addRes?.status || null,
            placedByAutoRetry: true,
            lastError: null
          }),
          ord.id
        ]
      );
      return { success: true, externalOrderId };
    }

    const errMsg = addRes?.error || (addRes?.raw ? 'Unexpected response from SMM provider.' : 'Provider did not accept order.');
    await query(
      `UPDATE smm_orders
       SET retry_count = COALESCE(retry_count, 0) + 1,
           last_retry_at = CURRENT_TIMESTAMP,
           status_details = (CASE WHEN status_details IS NULL OR jsonb_typeof(status_details) <> 'object' THEN '{}'::jsonb ELSE status_details END) || $1::jsonb,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [
        JSON.stringify({
          lastError: errMsg,
          lastAttemptAt: new Date().toISOString(),
          providerResponse: addRes || null
        }),
        ord.id
      ]
    ).catch(() => {});

    return { success: false, error: errMsg };
  }

  /**
   * Automatically retries orders that are waiting on provider balance / provider acceptance.
   * Runs from background scheduler, cron endpoint, and on user/admin order refreshes.
   */
  static async processPendingOrders(options: { userId?: string; limit?: number } = {}): Promise<{
    success: boolean;
    attempted: number;
    placed: number;
    failed: number;
    skipped: number;
    balance?: number | null;
  }> {
    await this.ensureTables();
    if (pendingSweepInFlight) {
      return { success: true, attempted: 0, placed: 0, failed: 0, skipped: 0 };
    }
    pendingSweepInFlight = true;
    const deadline = Date.now() + 45_000;

    try {
      const limit = Math.max(1, Math.min(Number(options.limit) || 20, 50));
      const params: any[] = [];
      let where = `status IN ('pending_deposit', 'pending')
        AND (external_order_id IS NULL OR external_order_id = '')
        AND (last_retry_at IS NULL OR last_retry_at < CURRENT_TIMESTAMP - INTERVAL '30 seconds')`;
      if (options.userId) {
        params.push(options.userId);
        where += ` AND user_id = $${params.length}`;
      }
      params.push(limit);

      const pending = await query(
        `SELECT * FROM smm_orders WHERE ${where} ORDER BY created_at ASC LIMIT $${params.length}`,
        params
      );
      if (!pending.rowCount) {
        return { success: true, attempted: 0, placed: 0, failed: 0, skipped: 0 };
      }

      let providerBalance: number | null = null;
      let balanceKnown = false;
      try {
        const balRes = await this.callApi('balance');
        if (balRes && !balRes.error && balRes.balance !== undefined && balRes.balance !== null && Number.isFinite(Number(balRes.balance))) {
          providerBalance = Number(balRes.balance);
          balanceKnown = true;
        }
      } catch {}

      let remaining = balanceKnown ? providerBalance : null;
      let attempted = 0;
      let placed = 0;
      let failed = 0;
      let skipped = 0;

      for (const ord of pending.rows) {
        if (Date.now() > deadline) {
          skipped++;
          continue;
        }
        const cost = Number(ord.charge_usd || 0);
        if (balanceKnown && remaining !== null && cost > remaining) {
          skipped++;
          continue;
        }

        // Atomically claim the order so concurrent processes do not submit it twice
        const claim = await query(
          `UPDATE smm_orders
           SET last_retry_at = CURRENT_TIMESTAMP
           WHERE id = $1
             AND status IN ('pending_deposit', 'pending')
             AND (external_order_id IS NULL OR external_order_id = '')
             AND (last_retry_at IS NULL OR last_retry_at < CURRENT_TIMESTAMP - INTERVAL '30 seconds')
           RETURNING *`,
          [ord.id]
        );
        if (!claim.rowCount) {
          skipped++;
          continue;
        }

        attempted++;
        const res = await this.submitOrderToProvider(claim.rows[0]);
        if (res.success) {
          placed++;
          if (remaining !== null) remaining = Math.max(0, remaining - cost);
        } else {
          failed++;
          const err = String(res.error || '').toLowerCase();
          if (err.includes('insufficient') || err.includes('not enough') || err.includes('balance') || err.includes('funds')) {
            break;
          }
        }
      }

      return { success: true, attempted, placed, failed, skipped, balance: remaining };
    } finally {
      pendingSweepInFlight = false;
    }
  }

  /**
   * Syncs real provider statuses for submitted orders via the SMM API status action.
   */
  static async refreshOrderStatuses(options: { userId?: string; limit?: number; force?: boolean } = {}): Promise<{
    success: boolean;
    checked: number;
    updated: number;
  }> {
    await this.ensureTables();
    if (statusSyncInFlight) {
      return { success: true, checked: 0, updated: 0 };
    }
    statusSyncInFlight = true;
    const deadline = Date.now() + 45_000;

    try {
      const limit = Math.max(1, Math.min(Number(options.limit) || 15, 50));
      const params: any[] = [];
      let where = `external_order_id IS NOT NULL AND external_order_id <> ''
        AND LOWER(COALESCE(status, '')) NOT IN ('completed', 'partial', 'canceled', 'cancelled', 'refunded')`;
      if (!options.force) {
        where += ` AND (updated_at IS NULL OR updated_at < CURRENT_TIMESTAMP - INTERVAL '20 seconds')`;
      }
      if (options.userId) {
        params.push(options.userId);
        where += ` AND user_id = $${params.length}`;
      }
      params.push(limit);

      const rowsRes = await query(
        `SELECT * FROM smm_orders WHERE ${where} ORDER BY updated_at ASC NULLS FIRST LIMIT $${params.length}`,
        params
      );

      let updated = 0;
      for (const ord of rowsRes.rows) {
        if (Date.now() > deadline) break;
        const statusRes = await this.callApi('status', { order: ord.external_order_id });
        if (!statusRes || statusRes.error || typeof statusRes !== 'object') {
          await query('UPDATE smm_orders SET updated_at = CURRENT_TIMESTAMP WHERE id = $1', [ord.id]).catch(() => {});
          continue;
        }

        const rawStatus = statusRes.status ?? statusRes.Status ?? '';
        const mappedStatus = this.mapProviderStatus(rawStatus);
        if (!mappedStatus) {
          await query('UPDATE smm_orders SET updated_at = CURRENT_TIMESTAMP WHERE id = $1', [ord.id]).catch(() => {});
          continue;
        }

        const detailsPatch: Record<string, any> = {
          providerStatus: String(rawStatus),
          lastStatusSyncAt: new Date().toISOString()
        };
        if (statusRes.start_count !== undefined) detailsPatch.start_count = statusRes.start_count;
        if (statusRes.remains !== undefined) detailsPatch.remains = statusRes.remains;
        if (statusRes.charge !== undefined) detailsPatch.charge = statusRes.charge;

        await query(
          `UPDATE smm_orders
           SET status = $1,
               status_details = (CASE WHEN status_details IS NULL OR jsonb_typeof(status_details) <> 'object' THEN '{}'::jsonb ELSE status_details END) || $2::jsonb,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $3`,
          [mappedStatus, JSON.stringify(detailsPatch), ord.id]
        );
        if (mappedStatus !== ord.status) updated++;
      }

      return { success: true, checked: rowsRes.rows.length, updated };
    } finally {
      statusSyncInFlight = false;
    }
  }

  private static extractProviderActionError(res: any, action: 'cancel' | 'refill'): string | null {
    if (res === undefined || res === null) return 'No response received from SMM provider.';
    if (typeof res === 'string') return res.trim() || null;
    if (typeof res !== 'object') return null;
    if (res.error) return String(res.error);

    const items = Array.isArray(res) ? res : [res];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.error) return String(item.error);
      const info = item[action];
      if (info && typeof info === 'object') {
        if (info.error) return String(info.error);
        if (info.is_possible === false) {
          return String(info.reason || info.message || `Provider says this order cannot be ${action === 'cancel' ? 'canceled' : 'refilled'}.`);
        }
      }
    }

    if (!Array.isArray(res) && res.raw) return 'Unexpected response from SMM provider.';
    return null;
  }

  static async cancelOrder(orderId: number | string): Promise<{ success: boolean; message: string; providerResponse?: any }> {
    await this.ensureTables();
    const ordRes = await query(
      `SELECT o.*, s.cancel AS service_cancel
       FROM smm_orders o
       LEFT JOIN smm_services s ON s.service_id = o.service_id
       WHERE o.id = $1`,
      [orderId]
    );
    if (ordRes.rowCount === 0) throw new Error('Order not found');
    const ord = ordRes.rows[0];

    if (ord.service_cancel === false) {
      throw new Error('Cancellation is not available for this service in the provider API.');
    }
    if (!ord.external_order_id) {
      throw new Error('Order has not been submitted to the provider yet.');
    }
    const currentStatus = String(ord.status || '').toLowerCase();
    if (['canceled', 'cancelled', 'refunded'].includes(currentStatus)) {
      return { success: true, message: `Order #${orderId} is already canceled.` };
    }

    const providerRes = await this.callApi('cancel', { orders: ord.external_order_id });
    const providerError = this.extractProviderActionError(providerRes, 'cancel');
    if (providerError) throw new Error(providerError);

    await query(
      `UPDATE smm_orders
       SET status = 'canceled',
           status_details = (CASE WHEN status_details IS NULL OR jsonb_typeof(status_details) <> 'object' THEN '{}'::jsonb ELSE status_details END) || $1::jsonb,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [
        JSON.stringify({
          cancelRequestedAt: new Date().toISOString(),
          providerCancelResponse: providerRes
        }),
        orderId
      ]
    );

    return {
      success: true,
      message: `Cancel request sent to provider for order #${orderId} (Provider #${ord.external_order_id}).`,
      providerResponse: providerRes
    };
  }

  static async refillOrder(orderId: number | string): Promise<{ success: boolean; message: string; providerResponse?: any }> {
    await this.ensureTables();
    const ordRes = await query(
      `SELECT o.*, s.refill AS service_refill
       FROM smm_orders o
       LEFT JOIN smm_services s ON s.service_id = o.service_id
       WHERE o.id = $1`,
      [orderId]
    );
    if (ordRes.rowCount === 0) throw new Error('Order not found');
    const ord = ordRes.rows[0];

    if (ord.service_refill === false) {
      throw new Error('Refill is not available for this service in the provider API.');
    }
    if (!ord.external_order_id) {
      throw new Error('Order has not been submitted to the provider yet.');
    }
    const currentStatus = String(ord.status || '').toLowerCase();
    if (['canceled', 'cancelled', 'refunded'].includes(currentStatus)) {
      throw new Error('Canceled or refunded orders cannot be refilled.');
    }

    const providerRes = await this.callApi('refill', { orders: ord.external_order_id });
    const providerError = this.extractProviderActionError(providerRes, 'refill');
    if (providerError) throw new Error(providerError);

    await query(
      `UPDATE smm_orders
       SET status_details = (CASE WHEN status_details IS NULL OR jsonb_typeof(status_details) <> 'object' THEN '{}'::jsonb ELSE status_details END) || $1::jsonb,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [
        JSON.stringify({
          refillRequestedAt: new Date().toISOString(),
          providerRefillResponse: providerRes
        }),
        orderId
      ]
    );

    return {
      success: true,
      message: `Refill request sent to provider for order #${orderId} (Provider #${ord.external_order_id}).`,
      providerResponse: providerRes
    };
  }

  static async updateOrderAdmin(
    orderId: number | string,
    updates: { link?: string; quantity?: number | string }
  ): Promise<{ success: boolean; order: any; message: string }> {
    await this.ensureTables();
    const ordRes = await query('SELECT * FROM smm_orders WHERE id = $1', [orderId]);
    if (ordRes.rowCount === 0) throw new Error('Order not found');
    const ord = ordRes.rows[0];

    const newLink = updates.link !== undefined ? String(updates.link).trim() : String(ord.link || '').trim();
    if (!newLink) throw new Error('Order link cannot be empty.');
    if (newLink.length > 2000) throw new Error('Order link is too long.');

    let newQuantity = Number(ord.quantity);
    if (updates.quantity !== undefined) {
      const parsed = parseInt(String(updates.quantity), 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error('Quantity must be a positive whole number.');
      }
      newQuantity = parsed;
    }

    const svcRes = await query('SELECT min_quantity, max_quantity FROM smm_services WHERE service_id = $1', [ord.service_id]);
    if (svcRes.rowCount > 0) {
      const minQty = Number(svcRes.rows[0].min_quantity || 1);
      const maxQty = Number(svcRes.rows[0].max_quantity || 1000000000);
      if (newQuantity < minQty || newQuantity > maxQty) {
        throw new Error(`Quantity must be between ${minQty.toLocaleString()} and ${maxQty.toLocaleString()} for this service.`);
      }
    }

    const updated = await query(
      `UPDATE smm_orders
       SET link = $1,
           quantity = $2,
           status_details = (CASE WHEN status_details IS NULL OR jsonb_typeof(status_details) <> 'object' THEN '{}'::jsonb ELSE status_details END) || $3::jsonb,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4
       RETURNING *`,
      [
        newLink,
        newQuantity,
        JSON.stringify({
          editedByAdminAt: new Date().toISOString(),
          previousLink: ord.link,
          previousQuantity: ord.quantity
        }),
        orderId
      ]
    );

    const note = ord.external_order_id
      ? ` Local order record updated. Provider order #${ord.external_order_id} was not modified (use Cancel + Rebuy if needed).`
      : '';
    return {
      success: true,
      order: updated.rows[0],
      message: `Order #${orderId} updated successfully.${note}`
    };
  }

  static async runMaintenance(): Promise<any> {
    const pending = await this.processPendingOrders({ limit: 20 });
    const statuses = await this.refreshOrderStatuses({ limit: 20 });
    return { pending, statuses };
  }

  static async syncAllOrdersForAdmin(): Promise<any> {
    const pending = await this.processPendingOrders({ limit: 20 });
    const statuses = await this.refreshOrderStatuses({ limit: 50, force: true });
    return { pending, statuses };
  }

  static async syncSingleOrderStatus(orderId: number | string): Promise<{ success: boolean; status: string; providerStatus?: string }> {
    await this.ensureTables();
    const ordRes = await query('SELECT * FROM smm_orders WHERE id = $1', [orderId]);
    if (ordRes.rowCount === 0) throw new Error('Order not found');
    const ord = ordRes.rows[0];
    if (!ord.external_order_id) {
      throw new Error('Order has not been submitted to the provider yet.');
    }

    const statusRes = await this.callApi('status', { order: ord.external_order_id });
    if (!statusRes || statusRes.error || typeof statusRes !== 'object') {
      throw new Error(statusRes?.error || 'Unable to fetch provider status.');
    }
    const rawStatus = statusRes.status ?? statusRes.Status ?? '';
    const mappedStatus = this.mapProviderStatus(rawStatus);
    if (!mappedStatus) throw new Error('Provider returned an unknown status.');

    const detailsPatch: Record<string, any> = {
      providerStatus: String(rawStatus),
      lastStatusSyncAt: new Date().toISOString()
    };
    if (statusRes.start_count !== undefined) detailsPatch.start_count = statusRes.start_count;
    if (statusRes.remains !== undefined) detailsPatch.remains = statusRes.remains;
    if (statusRes.charge !== undefined) detailsPatch.charge = statusRes.charge;

    await query(
      `UPDATE smm_orders
       SET status = $1,
           status_details = (CASE WHEN status_details IS NULL OR jsonb_typeof(status_details) <> 'object' THEN '{}'::jsonb ELSE status_details END) || $2::jsonb,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [mappedStatus, JSON.stringify(detailsPatch), ord.id]
    );

    return { success: true, status: mappedStatus, providerStatus: String(rawStatus) };
  }

  private static async maybeRunUserMaintenance(userId: string, maxAgeMs = 20000): Promise<void> {
    const lastRun = userMaintenanceAt.get(String(userId)) || 0;
    if (Date.now() - lastRun < maxAgeMs) return;
    userMaintenanceAt.set(String(userId), Date.now());
    try {
      await this.processPendingOrders({ userId, limit: 5 });
      await this.refreshOrderStatuses({ userId, limit: 5 });
    } catch (err: any) {
      console.warn('SMM user maintenance non-fatal:', err?.message);
    }
  }

  static async getUserOrders(userId: string): Promise<any[]> {
    await this.ensureTables();
    try {
      await this.maybeRunUserMaintenance(userId);
      const res = await query('SELECT * FROM smm_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [userId]);
      return res.rows;
    } catch {
      return [];
    }
  }

  static async getAllOrders(): Promise<{ orders: any[]; pendingCount: number }> {
    await this.ensureTables();
    try {
      const ordRes = await query(`
        SELECT o.*, u.email as user_email, u.name as user_name,
               COALESCE(s.refill, FALSE) as service_refill,
               COALESCE(s.cancel, FALSE) as service_cancel
        FROM smm_orders o 
        LEFT JOIN core_users u ON o.user_id = u.id 
        LEFT JOIN smm_services s ON s.service_id = o.service_id
        ORDER BY o.created_at DESC 
        LIMIT 200
      `);
      const pRes = await query("SELECT COUNT(*) as count FROM smm_orders WHERE LOWER(COALESCE(status, '')) IN ('pending_deposit', 'pending')");
      return {
        orders: ordRes.rows,
        pendingCount: Number(pRes.rows[0]?.count || 0)
      };
    } catch {
      return { orders: [], pendingCount: 0 };
    }
  }

  static async retryPendingOrder(orderId: number | string): Promise<{ success: boolean; message: string }> {
    await this.ensureTables();
    const ordRes = await query('SELECT * FROM smm_orders WHERE id = $1', [orderId]);
    if (ordRes.rowCount === 0) throw new Error('Order not found');

    const ord = ordRes.rows[0];
    if (ord.external_order_id) {
      return { success: true, message: `Order #${orderId} was already submitted to provider as #${ord.external_order_id}.` };
    }

    const res = await this.submitOrderToProvider(ord);
    if (res.success) {
      return { success: true, message: `Order #${orderId} submitted to provider as #${res.externalOrderId}!` };
    }
    throw new Error(res.error || 'Provider rejected order submission. Check balance or credentials.');
  }

  static async getNotifications(): Promise<any[]> {
    await this.ensureTables();
    try {
      const res = await query('SELECT * FROM admin_notifications ORDER BY created_at DESC LIMIT 30');
      return res.rows;
    } catch {
      return [];
    }
  }
}
