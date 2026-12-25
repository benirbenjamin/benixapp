import crypto from 'crypto';
import http from 'http';
import https from 'https';
import { query } from '../db/db';
import { WalletService } from './walletService';
import { BenixPayNotificationService } from './benixPayNotificationService';
import { convertToRwf } from './fxService';

/**
 * SSRF and Private Network Protection
 * Blocks localhost, loopbacks, link-local, carrier-grade NAT, and RFC1918 private subnets
 */
export function isSafeWebhookUrl(inputUrl: string): boolean {
  try {
    const parsed = new URL(inputUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const hostname = parsed.hostname.toLowerCase();

    // Check local/loopback
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '0.0.0.0') return false;
    if (hostname.endsWith('.local') || hostname.endsWith('.internal') || hostname.endsWith('.lan') || hostname.endsWith('.test')) return false;

    // Check IP patterns
    if (/^10\./.test(hostname)) return false;
    if (/^192\.168\./.test(hostname)) return false;
    if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname)) return false;
    if (/^169\.254\./.test(hostname)) return false;
    if (/^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./.test(hostname)) return false;
    if (/^127\./.test(hostname)) return false;

    return true;
  } catch {
    return false;
  }
}

export function maskSecretKey(key?: string | null): string {
  if (!key) return '';
  if (key.length <= 16) return '••••••••••••••••';
  return `${key.slice(0, 11)}••••••••${key.slice(-4)}`;
}

export function hashSecretKey(key: string): string {
  return crypto.createHash('sha256').update(key.trim()).digest('hex');
}

export function calculateBenixPayFee(
  amount: number,
  feePercent: number = 4.5,
  feeBearer: 'merchant' | 'customer' = 'merchant',
  gatewayFeeAmount: number = 0
): { customerPays: number; feeAmount: number; gatewayFeeAmount: number; netAmount: number } {
  const rawPercent = Number(feePercent);
  const percent = Number.isFinite(rawPercent) ? Math.min(100, Math.max(0, rawPercent)) : 4.5;
  const rate = percent / 100;
  const round = (n: number) => Math.round(n * 100) / 100;

  const orderAmount = round(Number(amount) || 0);
  const platformFee = round(orderAmount * rate);
  const gatewayFee = round(Math.max(0, Number(gatewayFeeAmount) || 0));

  if (feeBearer === 'customer') {
    // The customer pays the order amount plus the platform commission and the
    // gateway fee. The merchant receives the full order amount.
    const customerPays = round(orderAmount + platformFee + gatewayFee);
    return {
      customerPays,
      feeAmount: platformFee,
      gatewayFeeAmount: gatewayFee,
      netAmount: orderAmount
    };
  }

  // Merchant absorbs the platform commission and the gateway fee.
  const netAmount = round(Math.max(0, orderAmount - platformFee - gatewayFee));
  return {
    customerPays: orderAmount,
    feeAmount: platformFee,
    gatewayFeeAmount: gatewayFee,
    netAmount
  };
}

export interface BenixPayFeeSettings {
  platform_percent: number;
  gateway_percent: {
    pawapay: number;
    flutterwave: number;
  };
}

const DEFAULT_BENIXPAY_FEE_SETTINGS: BenixPayFeeSettings = {
  platform_percent: 4.5,
  gateway_percent: { pawapay: 0, flutterwave: 0 }
};

let feeSettingsTableReady = false;

async function ensureFeeSettingsTable(): Promise<void> {
  if (feeSettingsTableReady) return;
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key VARCHAR(255) PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
    feeSettingsTableReady = true;
  } catch {
    // Read/write helpers fall back to defaults if the table is unavailable.
  }
}

function normalizePercent(value: any, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) return fallback;
  return Math.round(n * 1000) / 1000;
}

/**
 * Platform commission and gateway-fee pass-through settings, editable in the
 * Benix Pay admin. Stored in `system_settings` under one JSON key.
 */
export async function getBenixPayFeeSettings(): Promise<BenixPayFeeSettings> {
  await ensureFeeSettingsTable();
  try {
    const res = await query("SELECT value FROM system_settings WHERE key = 'benixpay_fee_settings' LIMIT 1");
    if (res.rowCount > 0 && res.rows[0]?.value) {
      const parsed = JSON.parse(res.rows[0].value);
      return {
        platform_percent: normalizePercent(
          parsed?.platform_percent,
          DEFAULT_BENIXPAY_FEE_SETTINGS.platform_percent
        ),
        gateway_percent: {
          pawapay: normalizePercent(parsed?.gateway_percent?.pawapay, 0),
          flutterwave: normalizePercent(parsed?.gateway_percent?.flutterwave, 0)
        }
      };
    }
  } catch {
    // fall through to defaults
  }
  return { ...DEFAULT_BENIXPAY_FEE_SETTINGS, gateway_percent: { ...DEFAULT_BENIXPAY_FEE_SETTINGS.gateway_percent } };
}

export async function saveBenixPayFeeSettings(input: any): Promise<BenixPayFeeSettings> {
  const current = await getBenixPayFeeSettings();
  const platform = normalizePercent(input?.platform_percent, current.platform_percent);
  const pawapay = normalizePercent(input?.gateway_percent?.pawapay, current.gateway_percent.pawapay);
  const flutterwave = normalizePercent(input?.gateway_percent?.flutterwave, current.gateway_percent.flutterwave);

  const settings: BenixPayFeeSettings = {
    platform_percent: platform,
    gateway_percent: { pawapay, flutterwave }
  };

  await ensureFeeSettingsTable();
  await query(
    `INSERT INTO system_settings (key, value)
     VALUES ('benixpay_fee_settings', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [JSON.stringify(settings)]
  );

  return settings;
}

/**
 * Estimated gateway fee for a given amount. This is a configurable
 * pass-through so the 4.5% (or admin-configured) platform commission is not
 * consumed by pawaPay/Flutterwave deductions.
 */
export async function getGatewayFeeAmount(gateway: string, amount: number): Promise<number> {
  const settings = await getBenixPayFeeSettings();
  const key = gateway === 'flutterwave' ? 'flutterwave' : 'pawapay';
  const percent = settings.gateway_percent[key] || 0;
  return Math.round(Math.max(0, Number(amount) || 0) * (percent / 100) * 100) / 100;
}

export class BenixPayService {
  private static tablesReady = false;

  static async ensureTables(): Promise<void> {
    if (this.tablesReady) return;
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS benixpay_merchants (
          id VARCHAR(255) PRIMARY KEY,
          user_id VARCHAR(255) NOT NULL,
          business_name VARCHAR(255) NOT NULL,
          business_email VARCHAR(255),
          business_phone VARCHAR(50),
          test_public_key VARCHAR(255) UNIQUE NOT NULL,
          test_secret_key_hash VARCHAR(255) NOT NULL,
          live_public_key VARCHAR(255) UNIQUE NOT NULL,
          live_secret_key_hash VARCHAR(255) NOT NULL,
          webhook_url TEXT,
          webhook_secret VARCHAR(255),
          fee_bearer VARCHAR(20) DEFAULT 'merchant',
          fee_percent NUMERIC(5,2) DEFAULT 4.50,
          is_live_enabled BOOLEAN DEFAULT false,
          push_subscription JSONB,
          notify_on_payment BOOLEAN DEFAULT true,
          notify_email BOOLEAN DEFAULT true,
          kyc_status VARCHAR(50) DEFAULT 'unsubmitted',
          kyc_data JSONB,
          kyc_submitted_at TIMESTAMP WITH TIME ZONE,
          kyc_reviewed_at TIMESTAMP WITH TIME ZONE,
          kyc_notes TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        )
      `).catch((e) => console.warn('[BenixPay init merchants]', e.message));

      await query(`
        CREATE TABLE IF NOT EXISTS benixpay_transactions (
          id VARCHAR(255) PRIMARY KEY,
          merchant_id VARCHAR(255) NOT NULL,
          mode VARCHAR(20) NOT NULL,
          order_reference VARCHAR(255) NOT NULL,
          amount NUMERIC(15,2) NOT NULL CHECK (amount > 0),
          fee_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          net_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          customer_charged_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          currency VARCHAR(10) DEFAULT 'RWF',
          customer_email VARCHAR(255),
          customer_phone VARCHAR(50),
          payment_method VARCHAR(50),
          status VARCHAR(50) DEFAULT 'pending',
          flw_ref VARCHAR(255) UNIQUE,
          redirect_url TEXT,
          metadata JSONB,
          failure_reason TEXT,
          settled_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          CONSTRAINT unique_merchant_order UNIQUE (merchant_id, order_reference, mode)
        )
      `).catch((e) => console.warn('[BenixPay init transactions]', e.message));

      // Multi-gateway columns (pawaPay + Flutterwave). ALTERs keep existing deployments compatible.
      await query(`ALTER TABLE benixpay_transactions ADD COLUMN IF NOT EXISTS payment_gateway VARCHAR(30)`).catch(() => {});
      await query(`ALTER TABLE benixpay_transactions ADD COLUMN IF NOT EXISTS pawapay_deposit_id VARCHAR(255)`).catch(() => {});
      await query(`ALTER TABLE benixpay_transactions ADD COLUMN IF NOT EXISTS settlement_amount NUMERIC(15,2)`).catch(() => {});
      await query(`ALTER TABLE benixpay_transactions ADD COLUMN IF NOT EXISTS settlement_currency VARCHAR(10)`).catch(() => {});
      await query(`ALTER TABLE benixpay_transactions ADD COLUMN IF NOT EXISTS fx_rate NUMERIC(18,6)`).catch(() => {});
      await query(`ALTER TABLE benixpay_transactions ADD COLUMN IF NOT EXISTS gateway_fee_amount NUMERIC(15,2) DEFAULT 0`).catch(() => {});
      await query(`ALTER TABLE benixpay_transactions ADD COLUMN IF NOT EXISTS fee_bearer VARCHAR(20)`).catch(() => {});

      await query(`
        CREATE TABLE IF NOT EXISTS benixpay_credentials (
          id VARCHAR(255) PRIMARY KEY,
          merchant_id VARCHAR(255) NOT NULL,
          app_name VARCHAR(255) NOT NULL,
          test_public_key VARCHAR(255) UNIQUE NOT NULL,
          test_secret_key_hash VARCHAR(255) NOT NULL,
          live_public_key VARCHAR(255) UNIQUE NOT NULL,
          live_secret_key_hash VARCHAR(255) NOT NULL,
          webhook_url TEXT,
          webhook_secret VARCHAR(255),
          fee_bearer VARCHAR(20),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          last_used_at TIMESTAMP WITH TIME ZONE
        )
      `).catch((e) => console.warn('[BenixPay init credentials]', e.message));

      await query(`ALTER TABLE benixpay_credentials ADD COLUMN IF NOT EXISTS webhook_url TEXT`).catch(() => {});
      await query(`ALTER TABLE benixpay_credentials ADD COLUMN IF NOT EXISTS webhook_secret VARCHAR(255)`).catch(() => {});
      await query(`ALTER TABLE benixpay_credentials ADD COLUMN IF NOT EXISTS fee_bearer VARCHAR(20)`).catch(() => {});
      await query(`ALTER TABLE benixpay_transactions ADD COLUMN IF NOT EXISTS credential_id VARCHAR(255)`).catch(() => {});

      // Backfill a default credential for merchants created before named credentials existed.
      await query(`
        INSERT INTO benixpay_credentials (
          id, merchant_id, app_name,
          test_public_key, test_secret_key_hash,
          live_public_key, live_secret_key_hash,
          created_at
        )
        SELECT 'bpc_' || m.id, m.id, m.business_name,
               m.test_public_key, m.test_secret_key_hash,
               m.live_public_key, m.live_secret_key_hash,
               COALESCE(m.created_at, NOW())
        FROM benixpay_merchants m
        WHERE NOT EXISTS (SELECT 1 FROM benixpay_credentials c WHERE c.merchant_id = m.id)
        ON CONFLICT DO NOTHING
      `).catch(() => {});

      // Ensure every credential has a webhook secret; default credentials inherit
      // the merchant-level webhook URL/secret and fee bearer for compatibility.
      await query(`
        UPDATE benixpay_credentials c
        SET webhook_url = CASE WHEN c.id = 'bpc_' || m.id THEN COALESCE(c.webhook_url, m.webhook_url) ELSE c.webhook_url END,
            webhook_secret = COALESCE(c.webhook_secret, CASE WHEN c.id = 'bpc_' || m.id THEN m.webhook_secret END, 'bp_whsec_' || md5(random()::text || clock_timestamp()::text || c.id)),
            fee_bearer = COALESCE(c.fee_bearer, CASE WHEN c.id = 'bpc_' || m.id THEN m.fee_bearer END)
        FROM benixpay_merchants m
        WHERE c.merchant_id = m.id
          AND (c.webhook_secret IS NULL OR (c.id = 'bpc_' || m.id AND (c.webhook_url IS NULL OR c.fee_bearer IS NULL)))
      `).catch(() => {});

      await query(`CREATE INDEX IF NOT EXISTS idx_bp_merchants_user ON benixpay_merchants(user_id)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_txn_credential ON benixpay_transactions(credential_id)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_merchants_test_pub ON benixpay_merchants(test_public_key)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_merchants_live_pub ON benixpay_merchants(live_public_key)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_credentials_merchant ON benixpay_credentials(merchant_id)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_credentials_test_pub ON benixpay_credentials(test_public_key)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_credentials_live_pub ON benixpay_credentials(live_public_key)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_credentials_test_sec ON benixpay_credentials(test_secret_key_hash)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_credentials_live_sec ON benixpay_credentials(live_secret_key_hash)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_txn_merchant ON benixpay_transactions(merchant_id)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_txn_flw_ref ON benixpay_transactions(flw_ref)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_txn_status ON benixpay_transactions(status)`).catch(() => {});
      await query(`CREATE INDEX IF NOT EXISTS idx_bp_txn_pawapay ON benixpay_transactions(pawapay_deposit_id)`).catch(() => {});
      this.tablesReady = true;
    } catch (err: any) {
      console.warn('[BenixPay ensureTables]', err.message);
    }
  }

  /**
   * Generates secure API credentials for a merchant
   */
  static generateCredentials(): {
    testPublicKey: string;
    testSecretKey: string;
    livePublicKey: string;
    liveSecretKey: string;
    webhookSecret: string;
  } {
    const testPublicKey = `bp_test_pub_${crypto.randomBytes(16).toString('hex')}`;
    const testSecretKey = `bp_test_sec_${crypto.randomBytes(24).toString('hex')}`;
    const livePublicKey = `bp_live_pub_${crypto.randomBytes(16).toString('hex')}`;
    const liveSecretKey = `bp_live_sec_${crypto.randomBytes(24).toString('hex')}`;
    const webhookSecret = `bp_whsec_${crypto.randomBytes(20).toString('hex')}`;

    return { testPublicKey, testSecretKey, livePublicKey, liveSecretKey, webhookSecret };
  }

  /**
   * Registers a new merchant or returns existing
   */
  static async registerMerchant(userId: string, businessName: string, businessEmail?: string, feeBearer: 'merchant' | 'customer' = 'merchant'): Promise<{
    merchant: any;
    credentials?: {
      testPublicKey: string;
      testSecretKey: string;
      livePublicKey: string;
      liveSecretKey: string;
      webhookSecret: string;
    };
  }> {
    await this.ensureTables();

    // Check if user is already a registered merchant
    const existing = await query('SELECT * FROM benixpay_merchants WHERE user_id = $1', [userId]);
    if (existing.rowCount > 0) {
      return { merchant: existing.rows[0] };
    }

    const merchantId = `bpm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const creds = this.generateCredentials();

    const inserted = await query(
      `INSERT INTO benixpay_merchants (
        id, user_id, business_name, business_email,
        test_public_key, test_secret_key_hash,
        live_public_key, live_secret_key_hash,
        webhook_secret, fee_bearer, fee_percent, is_live_enabled
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 4.50, false)
      RETURNING *`,
      [
        merchantId,
        userId,
        businessName.trim(),
        businessEmail?.trim() || null,
        creds.testPublicKey,
        hashSecretKey(creds.testSecretKey),
        creds.livePublicKey,
        hashSecretKey(creds.liveSecretKey),
        creds.webhookSecret,
        feeBearer === 'customer' ? 'customer' : 'merchant'
      ]
    );

    await query(
      `INSERT INTO benixpay_credentials (
        id, merchant_id, app_name,
        test_public_key, test_secret_key_hash,
        live_public_key, live_secret_key_hash,
        webhook_secret, fee_bearer
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT DO NOTHING`,
      [
        `bpc_${merchantId}`,
        merchantId,
        businessName.trim(),
        creds.testPublicKey,
        hashSecretKey(creds.testSecretKey),
        creds.livePublicKey,
        hashSecretKey(creds.liveSecretKey),
        creds.webhookSecret,
        feeBearer === 'customer' ? 'customer' : 'merchant'
      ]
    ).catch(() => {});

    return {
      merchant: inserted.rows[0],
      credentials: creds // Plaintext shown once upon creation!
    };
  }

  /**
   * Ensures the merchant's default credential exists (used for legacy merchants).
   */
  static async ensureDefaultCredential(merchant: any): Promise<void> {
    await this.ensureTables();
    await query(
      `INSERT INTO benixpay_credentials (
        id, merchant_id, app_name,
        test_public_key, test_secret_key_hash,
        live_public_key, live_secret_key_hash,
        webhook_url, webhook_secret, fee_bearer, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11, NOW()))
      ON CONFLICT DO NOTHING`,
      [
        `bpc_${merchant.id}`,
        merchant.id,
        merchant.business_name || 'Default App',
        merchant.test_public_key,
        merchant.test_secret_key_hash,
        merchant.live_public_key,
        merchant.live_secret_key_hash,
        merchant.webhook_url || null,
        merchant.webhook_secret || `bp_whsec_${crypto.randomBytes(20).toString('hex')}`,
        merchant.fee_bearer || 'merchant',
        merchant.created_at
      ]
    ).catch(() => {});
  }

  /**
   * Lists all named API credentials for a merchant (default first).
   */
  static async listCredentials(merchant: any): Promise<any[]> {
    await this.ensureTables();
    await this.ensureDefaultCredential(merchant);
    const res = await query(
      `SELECT * FROM benixpay_credentials
       WHERE merchant_id = $1
       ORDER BY CASE WHEN id = $2 THEN 0 ELSE 1 END, created_at ASC`,
      [merchant.id, `bpc_${merchant.id}`]
    );
    return res.rows;
  }

  /**
   * Creates a new named API credential set for a merchant.
   */
  static async createCredential(merchantId: string, appName: string): Promise<{
    credential: any;
    credentials: {
      testPublicKey: string;
      testSecretKey: string;
      livePublicKey: string;
      liveSecretKey: string;
      webhookSecret: string;
    };
  }> {
    await this.ensureTables();
    const cleanName = String(appName || '').trim();
    if (!cleanName) throw new Error('App name is required.');

    const creds = this.generateCredentials();
    const id = `bpc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const inserted = await query(
      `INSERT INTO benixpay_credentials (
        id, merchant_id, app_name,
        test_public_key, test_secret_key_hash,
        live_public_key, live_secret_key_hash,
        webhook_secret
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *`,
      [
        id,
        merchantId,
        cleanName,
        creds.testPublicKey,
        hashSecretKey(creds.testSecretKey),
        creds.livePublicKey,
        hashSecretKey(creds.liveSecretKey),
        creds.webhookSecret
      ]
    );

    return {
      credential: inserted.rows[0],
      credentials: {
        testPublicKey: creds.testPublicKey,
        testSecretKey: creds.testSecretKey,
        livePublicKey: creds.livePublicKey,
        liveSecretKey: creds.liveSecretKey,
        webhookSecret: creds.webhookSecret
      }
    };
  }

  /**
   * Rotates the test or live key pair for one named credential.
   */
  static async rotateCredential(merchantId: string, credentialId: string, keyType: 'test' | 'live'): Promise<{
    publicKey: string;
    secretKey: string;
  }> {
    await this.ensureTables();
    const credRes = await query(
      'SELECT * FROM benixpay_credentials WHERE id = $1 AND merchant_id = $2',
      [credentialId, merchantId]
    );
    if (credRes.rowCount === 0) throw new Error('Credential not found.');

    const newPub = `bp_${keyType}_pub_${crypto.randomBytes(16).toString('hex')}`;
    const newSec = `bp_${keyType}_sec_${crypto.randomBytes(24).toString('hex')}`;
    const pubCol = keyType === 'test' ? 'test_public_key' : 'live_public_key';
    const secCol = keyType === 'test' ? 'test_secret_key_hash' : 'live_secret_key_hash';

    await query(
      `UPDATE benixpay_credentials
       SET ${pubCol} = $1, ${secCol} = $2, updated_at = NOW()
       WHERE id = $3 AND merchant_id = $4`,
      [newPub, hashSecretKey(newSec), credentialId, merchantId]
    );

    // Keep the legacy merchant columns in sync for the merchant's default credential.
    if (credentialId === `bpc_${merchantId}`) {
      await query(
        `UPDATE benixpay_merchants
         SET ${pubCol} = $1, ${secCol} = $2, updated_at = NOW()
         WHERE id = $3`,
        [newPub, hashSecretKey(newSec), merchantId]
      ).catch(() => {});
    }

    return { publicKey: newPub, secretKey: newSec };
  }

  /**
   * Revokes (deletes) a non-default named credential. Its keys stop working immediately.
   */
  static async revokeCredential(merchantId: string, credentialId: string): Promise<void> {
    await this.ensureTables();
    if (credentialId === `bpc_${merchantId}`) {
      throw new Error('The default credential cannot be deleted.');
    }
    const res = await query(
      'DELETE FROM benixpay_credentials WHERE id = $1 AND merchant_id = $2 RETURNING id',
      [credentialId, merchantId]
    );
    if (res.rowCount === 0) throw new Error('Credential not found.');
  }

  static async getCredential(merchantId: string, credentialId: string): Promise<any | null> {
    await this.ensureTables();
    const res = await query(
      'SELECT * FROM benixpay_credentials WHERE id = $1 AND merchant_id = $2 LIMIT 1',
      [credentialId, merchantId]
    );
    return res.rowCount ? res.rows[0] : null;
  }

  /**
   * Updates webhook URL and fee bearer for a specific named credential.
   */
  static async updateCredentialSettings(
    merchantId: string,
    credentialId: string,
    input: { webhook_url?: string | null; fee_bearer?: 'merchant' | 'customer' | null }
  ): Promise<any> {
    await this.ensureTables();
    const cred = await this.getCredential(merchantId, credentialId);
    if (!cred) throw new Error('Credential not found.');

    const webhookUrl = input.webhook_url !== undefined
      ? (String(input.webhook_url || '').trim() || null)
      : cred.webhook_url;
    const feeBearer = input.fee_bearer !== undefined && input.fee_bearer !== null
      ? (input.fee_bearer === 'customer' ? 'customer' : 'merchant')
      : cred.fee_bearer;

    const updated = await query(
      `UPDATE benixpay_credentials
       SET webhook_url = $1, fee_bearer = $2, updated_at = NOW()
       WHERE id = $3 AND merchant_id = $4
       RETURNING *`,
      [webhookUrl, feeBearer, credentialId, merchantId]
    );

    // Keep legacy merchant settings in sync for the default credential.
    if (credentialId === `bpc_${merchantId}`) {
      await query(
        `UPDATE benixpay_merchants
         SET webhook_url = $1, fee_bearer = COALESCE($2, fee_bearer), updated_at = NOW()
         WHERE id = $3`,
        [webhookUrl, feeBearer, merchantId]
      ).catch(() => {});
    }

    return updated.rows[0];
  }

  /**
   * Resolves the webhook target (URL + signing secret) for a transaction's app credential.
   */
  static async resolveWebhookTarget(merchant: any, txn: any): Promise<any> {
    const credentialId = txn?.credential_id || null;
    if (!credentialId) return merchant;
    try {
      const cred = await this.getCredential(merchant.id, credentialId);
      if (!cred) return merchant;
      return {
        ...merchant,
        webhook_url: cred.webhook_url || merchant.webhook_url,
        webhook_secret: cred.webhook_secret || merchant.webhook_secret,
        fee_bearer: cred.fee_bearer || merchant.fee_bearer,
        credential_id: cred.id
      };
    } catch {
      return merchant;
    }
  }

  /**
   * Retrieves merchant by User ID with masked secret keys
   */
  static async getMerchantByUserId(userId: string): Promise<any | null> {
    await this.ensureTables();
    const res = await query('SELECT * FROM benixpay_merchants WHERE user_id = $1', [userId]);
    if (res.rowCount === 0) return null;
    return res.rows[0];
  }

  /**
   * Rotates Test or Live API keys
   */
  static async rotateKeys(merchantId: string, keyType: 'test' | 'live'): Promise<{
    publicKey: string;
    secretKey: string;
  }> {
    await this.ensureTables();
    const merchantRes = await query('SELECT * FROM benixpay_merchants WHERE id = $1', [merchantId]);
    if (merchantRes.rowCount === 0) throw new Error('Merchant not found.');
    const merchant = merchantRes.rows[0];

    let newPub = '';
    let newSec = '';

    if (keyType === 'test') {
      newPub = `bp_test_pub_${crypto.randomBytes(16).toString('hex')}`;
      newSec = `bp_test_sec_${crypto.randomBytes(24).toString('hex')}`;
      await query(
        `UPDATE benixpay_merchants 
         SET test_public_key = $1, test_secret_key_hash = $2, updated_at = NOW() 
         WHERE id = $3`,
        [newPub, hashSecretKey(newSec), merchantId]
      );
      await query(
        `UPDATE benixpay_credentials
         SET test_public_key = $1, test_secret_key_hash = $2, updated_at = NOW()
         WHERE id = $3`,
        [newPub, hashSecretKey(newSec), `bpc_${merchantId}`]
      ).catch(() => {});
    } else {
      newPub = `bp_live_pub_${crypto.randomBytes(16).toString('hex')}`;
      newSec = `bp_live_sec_${crypto.randomBytes(24).toString('hex')}`;
      await query(
        `UPDATE benixpay_merchants 
         SET live_public_key = $1, live_secret_key_hash = $2, updated_at = NOW() 
         WHERE id = $3`,
        [newPub, hashSecretKey(newSec), merchantId]
      );
      await query(
        `UPDATE benixpay_credentials
         SET live_public_key = $1, live_secret_key_hash = $2, updated_at = NOW()
         WHERE id = $3`,
        [newPub, hashSecretKey(newSec), `bpc_${merchantId}`]
      ).catch(() => {});
    }

    // Trigger security notifications
    await BenixPayNotificationService.notifyKeysRotated(merchant, keyType);

    return { publicKey: newPub, secretKey: newSec };
  }

  /**
   * Authenticates a merchant by their Secret Key (Test or Live)
   */
  static async authenticateBySecretKey(secretKey: string): Promise<{ merchant: any; mode: 'sandbox' | 'live' } | null> {
    await this.ensureTables();
    const key = (secretKey || '').trim();
    if (!key) return null;

    const hash = hashSecretKey(key);
    const isTest = key.startsWith('bp_test_sec_');
    const isLive = key.startsWith('bp_live_sec_');
    if (!isTest && !isLive) return null;

    const hashCol = isTest ? 'test_secret_key_hash' : 'live_secret_key_hash';
    const mode = isTest ? 'sandbox' : 'live';

    // Named credentials take precedence (multiple apps per merchant).
    const credRes = await query(
      `SELECT c.id AS credential_id, c.app_name AS credential_app_name, m.*
       FROM benixpay_credentials c
       JOIN benixpay_merchants m ON m.id = c.merchant_id
       WHERE c.${hashCol} = $1
       LIMIT 1`,
      [hash]
    );
    if (credRes.rowCount > 0) {
      const row = credRes.rows[0];
      await query(
        'UPDATE benixpay_credentials SET last_used_at = NOW() WHERE id = $1',
        [row.credential_id]
      ).catch(() => {});
      return { merchant: row, mode };
    }

    // Fallback for legacy merchant-level keys that were not yet backfilled.
    const res = await query(`SELECT * FROM benixpay_merchants WHERE ${hashCol} = $1`, [hash]);
    if (res.rowCount > 0) return { merchant: res.rows[0], mode };

    return null;
  }

  /**
   * Creates a Benix Pay Checkout Transaction
   */
  static async createCheckoutTransaction(params: {
    merchant: any;
    mode: 'sandbox' | 'live';
    amount: number;
    currency?: string;
    order_reference: string;
    customer_email?: string;
    customer_phone?: string;
    redirect_url?: string;
    metadata?: any;
    credentialId?: string;
  }): Promise<any> {
    await this.ensureTables();
    const { merchant, mode, amount, currency = 'RWF', order_reference, customer_email, customer_phone, redirect_url, metadata } = params;
    const credentialId = params.credentialId || merchant.credential_id || null;
    let credential: any = null;
    if (credentialId) {
      credential = await this.getCredential(merchant.id, credentialId);
    }

    if (!amount || amount <= 0) {
      throw new Error('Transaction amount must be greater than 0.');
    }
    if (!order_reference || !order_reference.trim()) {
      throw new Error('order_reference is required.');
    }
    if (redirect_url && !isSafeWebhookUrl(redirect_url)) {
      throw new Error('Invalid or unsafe redirect_url provided.');
    }

    if (mode === 'live' && !merchant.is_live_enabled) {
      throw new Error('Merchant account is not activated for Live processing. Please submit KYC verification.');
    }

    // Check for duplicate order reference for this merchant in this mode
    const dupCheck = await query(
      'SELECT id, status FROM benixpay_transactions WHERE merchant_id = $1 AND order_reference = $2 AND mode = $3',
      [merchant.id, order_reference.trim(), mode]
    );
    if (dupCheck.rowCount > 0) {
      throw new Error(`Order reference "${order_reference}" already exists for this merchant (${dupCheck.rows[0].status}).`);
    }

    const feeSettings = await getBenixPayFeeSettings();
    const feePercent = feeSettings.platform_percent;
    const effectiveFeeBearer = credential?.fee_bearer || merchant.fee_bearer;
    const feeBearer = effectiveFeeBearer === 'customer' ? 'customer' : 'merchant';
    // Gateway fees are unknown until the customer picks a gateway in live mode.
    // This is the initial platform-fee estimate; the final quote is recomputed
    // at /pay time with the selected gateway's fee.
    const { customerPays, feeAmount, gatewayFeeAmount, netAmount } = calculateBenixPayFee(
      amount,
      feePercent,
      feeBearer,
      0
    );

    const txnId = `bp_txn_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    const inserted = await query(
      `INSERT INTO benixpay_transactions (
        id, merchant_id, credential_id, mode, order_reference,
        amount, fee_amount, net_amount, customer_charged_amount, gateway_fee_amount, fee_bearer,
        currency, customer_email, customer_phone,
        status, redirect_url, metadata
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'pending', $15, $16)
      RETURNING *`,
      [
        txnId,
        merchant.id,
        credentialId,
        mode,
        order_reference.trim(),
        amount,
        feeAmount,
        netAmount,
        customerPays,
        gatewayFeeAmount,
        feeBearer,
        currency.toUpperCase(),
        customer_email?.trim() || null,
        customer_phone?.trim() || null,
        redirect_url?.trim() || null,
        metadata ? JSON.stringify(metadata) : null
      ]
    );

    return inserted.rows[0];
  }

  /**
   * Atomic Settlement for Benix Pay Transaction
   * Prevents double credits and race conditions using strict atomic conditional updates
   */
  static async settleTransaction(params: {
    transactionId: string;
    flwRef: string;
    paymentMethod?: string;
  }): Promise<{ success: boolean; transaction: any; duplicateIgnored?: boolean }> {
    await this.ensureTables();
    const { transactionId, flwRef, paymentMethod = 'momo_mtn' } = params;

    // 1. Atomic update of transaction status: ONLY updates if status is still 'pending'
    const updateRes = await query(
      `UPDATE benixpay_transactions
       SET status = 'successful',
           flw_ref = $1,
           payment_method = $2,
           settled_at = NOW(),
           updated_at = NOW()
       WHERE id = $3 AND status = 'pending'
       RETURNING *`,
      [flwRef, paymentMethod, transactionId]
    );

    if (updateRes.rowCount === 0) {
      // Already settled or cancelled, return existing without re-crediting
      const current = await query('SELECT * FROM benixpay_transactions WHERE id = $1', [transactionId]);
      return { success: true, transaction: current.rows[0], duplicateIgnored: true };
    }

    const settledTxn = updateRes.rows[0];

    // 2. Convert non-RWF collections into RWF for the merchant wallet.
    //    pawaPay can collect in many local currencies while BenixPay wallets
    //    are RWF-denominated, so settlement needs an FX conversion.
    let settlementAmount = Number(settledTxn.net_amount);
    let settlementCurrency = settledTxn.currency || 'RWF';
    let fxRate = 1;
    if (settlementCurrency !== 'RWF') {
      try {
        const converted = await convertToRwf(settlementAmount, settlementCurrency);
        settlementAmount = converted.amount;
        settlementCurrency = converted.currency;
        fxRate = converted.rate;
      } catch (err: any) {
        console.warn('[BenixPay FX] Conversion failed, crediting original amount:', err?.message);
      }
    }

    await query(
      `UPDATE benixpay_transactions
       SET settlement_amount = $1, settlement_currency = $2, fx_rate = $3
       WHERE id = $4`,
      [settlementAmount, settlementCurrency, fxRate, settledTxn.id]
    ).catch(() => {});

    const settledTxnWithSettlement = {
      ...settledTxn,
      settlement_amount: settlementAmount,
      settlement_currency: settlementCurrency,
      fx_rate: fxRate
    };

    // 3. Fetch Merchant profile
    const mRes = await query('SELECT * FROM benixpay_merchants WHERE id = $1', [settledTxn.merchant_id]);
    const merchant = mRes.rows[0];

    // 4. Atomically Credit Merchant's Central Wallet (Only in live mode or simulation log)
    if (settledTxn.mode === 'live') {
      await WalletService.credit(
        merchant.user_id,
        settlementAmount,
        'benixPay',
        'merchant_settlement',
        `Benix Pay: ${merchant.business_name} (Order #${settledTxn.order_reference})`,
        settledTxn.flw_ref || settledTxn.id,
        {
          transactionId: settledTxn.id,
          orderReference: settledTxn.order_reference,
          feeAmount: settledTxn.fee_amount,
          grossAmount: settledTxn.amount,
          originalCurrency: settledTxn.currency,
          settlementCurrency,
          fxRate
        }
      );
    }

    // 5. Dispatch Multi-Channel Notifications (In-App, Native Web Push, HTML Email Receipts)
    await BenixPayNotificationService.notifyPaymentSuccess({
      merchant,
      transaction: settledTxnWithSettlement
    });

    // 6. Fire Outbound Signed Webhook to the app credential that created the sale
    const webhookTarget = await this.resolveWebhookTarget(merchant, settledTxnWithSettlement);
    if (webhookTarget.webhook_url && isSafeWebhookUrl(webhookTarget.webhook_url)) {
      this.dispatchWebhook(webhookTarget, 'payment.successful', settledTxnWithSettlement).catch((err) => {
        console.warn('[BenixPay Webhook Dispatch Error]', err.message);
      });
    }

    return { success: true, transaction: settledTxnWithSettlement };
  }

  /**
   * Marks a transaction failed or cancelled
   */
  static async failTransaction(params: {
    transactionId: string;
    status: 'failed' | 'cancelled';
    reason: string;
  }): Promise<any> {
    await this.ensureTables();
    const { transactionId, status, reason } = params;

    const res = await query(
      `UPDATE benixpay_transactions
       SET status = $1, failure_reason = $2, updated_at = NOW()
       WHERE id = $3 AND status = 'pending'
       RETURNING *`,
      [status, reason, transactionId]
    );

    if (res.rowCount === 0) return null;
    const txn = res.rows[0];

    const mRes = await query('SELECT * FROM benixpay_merchants WHERE id = $1', [txn.merchant_id]);
    const merchant = mRes.rows[0];

    await BenixPayNotificationService.notifyPaymentFailure({
      merchant,
      transaction: txn,
      status,
      reason
    });

    const webhookTarget = await this.resolveWebhookTarget(merchant, txn);
    if (webhookTarget.webhook_url && isSafeWebhookUrl(webhookTarget.webhook_url)) {
      this.dispatchWebhook(webhookTarget, `payment.${status}`, txn).catch(() => {});
    }

    return txn;
  }

  /**
   * Outbound Webhook Dispatcher
   * Cryptographically signs payload with HMAC-SHA256
   */
  static async dispatchWebhook(merchant: any, event: string, payloadData: any): Promise<{ success: boolean; statusCode?: number }> {
    if (!merchant.webhook_url || !isSafeWebhookUrl(merchant.webhook_url)) {
      return { success: false };
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      event,
      created_at: new Date().toISOString(),
      data: payloadData
    });

    const secret = merchant.webhook_secret || 'bp_whsec_default';
    const signaturePayload = `${timestamp}.${body}`;
    const signature = crypto.createHmac('sha256', secret).update(signaturePayload).digest('hex');

    return new Promise((resolve) => {
      try {
        const urlObj = new URL(merchant.webhook_url);
        const isHttps = urlObj.protocol === 'https:';
        const client = isHttps ? https : http;

        const req = client.request(
          {
            hostname: urlObj.hostname,
            port: urlObj.port || (isHttps ? 443 : 80),
            path: urlObj.pathname + (urlObj.search || ''),
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              'X-BenixPay-Signature': `t=${timestamp},v1=${signature}`,
              'User-Agent': 'BenixPay-Webhook/1.0'
            }
          },
          (res) => {
            resolve({ success: res.statusCode ? res.statusCode >= 200 && res.statusCode < 300 : false, statusCode: res.statusCode });
          }
        );

        req.setTimeout(8000, () => {
          req.destroy();
          resolve({ success: false });
        });

        req.on('error', () => {
          resolve({ success: false });
        });

        req.write(body);
        req.end();
      } catch {
        resolve({ success: false });
      }
    });
  }
}
