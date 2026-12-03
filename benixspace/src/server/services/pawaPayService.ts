import { query } from '../db/db';

/**
 * pawaPay integration for Benix Pay.
 *
 * pawaPay is an aggregator for African mobile money operators (MMOs). Deposits
 * are collected asynchronously: you initiate a deposit, the customer approves a
 * PIN prompt on their handset, and the final status arrives via callback (or by
 * polling the check-deposit-status endpoint).
 *
 * Docs: https://docs.pawapay.io
 */

const SANDBOX_BASE_URL = 'https://api.sandbox.pawapay.io';
const LIVE_BASE_URL = 'https://api.pawapay.io';

export interface PawaPayConfig {
  token: string;
  isLive: boolean;
  enabled: boolean;
  baseUrl: string;
  configured: boolean;
}

let settingsTableReady = false;

async function ensurePaymentSettingsTable(): Promise<void> {
  if (settingsTableReady) return;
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
      )
    `);
    settingsTableReady = true;
  } catch {
    // Ignore — getPawaPayConfig falls back to environment variables and retries next call.
  }
}

/**
 * Resolves the pawaPay configuration from the admin-managed payment_settings
 * row (id = 'pawapay') with environment variables as a fallback.
 */
export async function getPawaPayConfig(): Promise<PawaPayConfig> {
  await ensurePaymentSettingsTable();

  let row: any = null;
  try {
    const res = await query("SELECT * FROM payment_settings WHERE id = 'pawapay' LIMIT 1");
    if (res.rowCount > 0) row = res.rows[0];
  } catch {
    // fall through to env
  }

  const envToken = (process.env.PAWAPAY_API_TOKEN || '').trim();
  const token = String(row?.secret_key || envToken).trim();

  const envLive = /^(1|true|live|production)$/i.test(String(process.env.PAWAPAY_LIVE || '').trim());
  const isLive = row ? Boolean(row.is_live) : envLive;
  const enabled = row ? row.enabled !== false : true;

  return {
    token,
    isLive,
    enabled,
    baseUrl: isLive ? LIVE_BASE_URL : SANDBOX_BASE_URL,
    configured: Boolean(token)
  };
}

interface PawaPayRequestOptions {
  method?: 'GET' | 'POST';
  body?: any;
  config: PawaPayConfig;
  timeoutMs?: number;
}

async function pawaPayRequest<T = any>(path: string, options: PawaPayRequestOptions): Promise<T> {
  const { method = 'GET', body, config, timeoutMs = 15000 } = options;

  if (!config.token) {
    throw new Error('pawaPay is not configured. Add your API token in Admin → Payment Gateways → pawaPay.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${config.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });

    const raw = await res.text();
    let parsed: any = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = { raw };
    }

    if (!res.ok) {
      const message =
        parsed?.failureReason?.failureMessage ||
        parsed?.message ||
        `pawaPay request failed (HTTP ${res.status}).`;
      throw new Error(message);
    }

    return parsed as T;
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error('pawaPay API timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalizes a phone number to pawaPay's MSISDN format using the country prefix.
 * Customers can enter a local number (with or without a leading 0); we prepend
 * the selected country's calling code when it is missing.
 */
export function normalizePawaPayPhone(input?: string | null, prefix: string = '250'): string {
  const cc = String(prefix || '250').replace(/[^0-9]/g, '');
  let phone = String(input || '').replace(/[^0-9]/g, '');

  if (!phone) {
    throw new Error('A valid phone number is required for Mobile Money.');
  }

  if (phone.startsWith(cc)) {
    // already in international format
  } else if (phone.startsWith('0')) {
    phone = `${cc}${phone.slice(1)}`;
  } else {
    phone = `${cc}${phone}`;
  }

  // MSISDN: country code + national number (usually 8-12 digits total).
  if (!new RegExp(`^${cc}\\d{6,12}$`).test(phone)) {
    throw new Error(`A valid ${cc} phone number is required for Mobile Money.`);
  }
  return phone;
}

/**
 * Maps the Benix checkout payment method to a pawaPay provider code.
 * Rwanda providers: MTN_MOMO_RWA and AIRTEL_RWA.
 */
export function resolvePawaPayProvider(paymentMethod?: string | null): string {
  const method = String(paymentMethod || '').toLowerCase();
  if (method.includes('airtel')) return 'AIRTEL_RWA';
  return 'MTN_MOMO_RWA';
}

/**
 * Uses pawaPay's predict-provider endpoint to validate the number and detect
 * the operator. Falls back to the locally-selected provider when the endpoint
 * is unavailable (e.g. sandbox numbers that aren't recognized).
 */
export async function predictPawaPayProvider(
  phoneNumber: string,
  config: PawaPayConfig
): Promise<{ provider: string; phoneNumber: string; country?: string } | null> {
  try {
    const result = await pawaPayRequest<{ provider?: string; phoneNumber?: string; country?: string }>('/v2/predict-provider', {
      method: 'POST',
      body: { phoneNumber },
      config,
      timeoutMs: 8000
    });
    if (result?.provider) {
      return {
        provider: result.provider,
        phoneNumber: result.phoneNumber || phoneNumber,
        country: result.country
      };
    }
  } catch {
    // Non-fatal: the caller already has a locally-normalized number/provider.
  }
  return null;
}

export interface InitiateDepositParams {
  config: PawaPayConfig;
  depositId: string;
  phoneNumber: string;
  provider: string;
  amount: number | string;
  currency: string;
  customerMessage?: string;
  clientReferenceId?: string;
  metadata?: Record<string, any>;
}

export interface PawaPayDepositStartResult {
  depositId: string;
  status: 'ACCEPTED' | 'REJECTED' | 'DUPLICATE_IGNORED' | string;
  nextStep?: string;
  created?: string;
  failureReason?: {
    failureCode?: string;
    failureMessage?: string;
  };
}

/**
 * Initiates a mobile money deposit (collection). This triggers the PIN prompt
 * on the customer's phone.
 */
export async function initiatePawaPayDeposit(
  params: InitiateDepositParams
): Promise<PawaPayDepositStartResult> {
  const { config, depositId, phoneNumber, provider, amount, currency, customerMessage, clientReferenceId, metadata } = params;

  const body: any = {
    depositId,
    amount: String(amount),
    currency: String(currency).toUpperCase(),
    payer: {
      type: 'MMO',
      accountDetails: {
        phoneNumber,
        provider
      }
    }
  };

  // customerMessage must be 4-22 alphanumeric/space chars if provided.
  const safeMessage = String(customerMessage || '')
    .replace(/[^a-zA-Z0-9 ]/g, '')
    .slice(0, 22)
    .trim();
  if (safeMessage.length >= 4) body.customerMessage = safeMessage;

  if (clientReferenceId) {
    body.clientReferenceId = String(clientReferenceId).slice(0, 255);
  }

  if (metadata && Object.keys(metadata).length > 0) {
    body.metadata = [metadata];
  }

  return pawaPayRequest<PawaPayDepositStartResult>('/v2/deposits', {
    method: 'POST',
    body,
    config
  });
}

export interface PawaPayDepositStatusResult {
  status: 'FOUND' | 'NOT_FOUND';
  data?: {
    depositId: string;
    status: 'COMPLETED' | 'FAILED' | 'PROCESSING' | 'IN_RECONCILIATION' | string;
    amount?: string;
    currency?: string;
    country?: string;
    payer?: { type?: string; accountDetails?: { phoneNumber?: string; provider?: string } };
    providerTransactionId?: string;
    failureReason?: { failureCode?: string; failureMessage?: string };
    created?: string;
  };
}

/**
 * Fetches the current status of a deposit from pawaPay.
 */
export async function checkPawaPayDepositStatus(
  depositId: string,
  config: PawaPayConfig
): Promise<PawaPayDepositStatusResult> {
  return pawaPayRequest<PawaPayDepositStatusResult>(`/v2/deposits/${encodeURIComponent(depositId)}`, {
    method: 'GET',
    config
  });
}

/**
 * Verifies the API token by querying the active configuration.
 * Used by the admin "Test connection" button.
 */
export async function testPawaPayConnection(config: PawaPayConfig): Promise<{ ok: boolean; message: string }> {
  try {
    const result = await pawaPayRequest<any>('/v2/active-conf?operationType=DEPOSIT', {
      method: 'GET',
      config,
      timeoutMs: 10000
    });
    const countries = Array.isArray(result?.countries) ? result.countries : [];
    const providerCount = countries.reduce(
      (sum: number, c: any) => sum + (Array.isArray(c?.providers) ? c.providers.length : 0),
      0
    );
    const mode = config.isLive ? 'LIVE' : 'SANDBOX';
    return {
      ok: true,
      message: `Connected to pawaPay ${mode} API. ${countries.length} deposit countr${countries.length === 1 ? 'y' : 'ies'} and ${providerCount} provider${providerCount === 1 ? '' : 's'} enabled.`
    };
  } catch (err: any) {
    return { ok: false, message: err?.message || 'Could not reach pawaPay.' };
  }
}

export interface PawaPayDepositOption {
  country: string;
  country_name: string;
  prefix: string;
  flag?: string;
  provider: string;
  provider_name: string;
  logo?: string;
  name_displayed_to_customer?: string;
  currency: string;
  currency_display?: string;
  auth_type: string;
  status: string;
  min_amount?: string;
  max_amount?: string;
  decimals: string;
}

const ACTIVE_CONF_TTL_MS = 5 * 60 * 1000;
const activeConfCache = new Map<string, { data: any; timestamp: number }>();

/**
 * Fetches (and briefly caches) the pawaPay active configuration describing the
 * countries, providers and currencies enabled on this account.
 */
export async function getPawaPayActiveConfig(config: PawaPayConfig): Promise<any> {
  const cacheKey = `${config.baseUrl}|${config.token.slice(-8)}`;
  const cached = activeConfCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < ACTIVE_CONF_TTL_MS) {
    return cached.data;
  }

  const data = await pawaPayRequest<any>('/v2/active-conf?operationType=DEPOSIT', {
    method: 'GET',
    config,
    timeoutMs: 12000
  });
  activeConfCache.set(cacheKey, { data, timestamp: Date.now() });
  return data;
}

/**
 * pawaPay's active-conf has appeared in two shapes: `operationTypes` as a map
 * ({"DEPOSIT": {...}}) and as an array ([{DEPOSIT:{...}}, {operationType:'PAYOUT'}])
 * depending on the endpoint/version. This normalizes both.
 */
function extractDepositEntry(currencyNode: any): any | null {
  const ops = currencyNode?.operationTypes;
  if (!ops) return null;

  if (Array.isArray(ops)) {
    for (const op of ops) {
      if (!op) continue;
      if (op.DEPOSIT) return op.DEPOSIT;
      if (op.operationType === 'DEPOSIT') return op;
    }
    return null;
  }

  if (typeof ops === 'object') {
    return ops.DEPOSIT || null;
  }
  return null;
}

/**
 * Flattens the active configuration into a list of deposit options that the
 * checkout page can present to the customer.
 */
export async function getPawaPayDepositOptions(
  config: PawaPayConfig,
  currency?: string
): Promise<PawaPayDepositOption[]> {
  const data = await getPawaPayActiveConfig(config);
  const wantedCurrency = currency ? String(currency).toUpperCase() : null;
  const options: PawaPayDepositOption[] = [];

  for (const country of Array.isArray(data?.countries) ? data.countries : []) {
    for (const provider of Array.isArray(country?.providers) ? country.providers : []) {
      for (const cur of Array.isArray(provider?.currencies) ? provider.currencies : []) {
        const deposit = extractDepositEntry(cur);
        if (!deposit) continue;

        const curCode = String(cur?.currency || '').toUpperCase();
        if (wantedCurrency && curCode !== wantedCurrency) continue;

        options.push({
          country: country.country,
          country_name: country.displayName?.en || country.country,
          prefix: String(country.prefix || ''),
          flag: country.flag,
          provider: provider.provider,
          provider_name: provider.displayName || provider.provider,
          logo: provider.logo,
          name_displayed_to_customer: provider.nameDisplayedToCustomer,
          currency: curCode,
          currency_display: cur.displayName,
          auth_type: deposit.authType || 'PROVIDER_AUTH',
          status: deposit.status || 'OPERATIONAL',
          min_amount: deposit.minTransactionLimit ?? deposit.minAmount,
          max_amount: deposit.maxTransactionLimit ?? deposit.maxAmount,
          decimals: deposit.decimalsInAmount || deposit.decimals || 'NONE'
        });
      }
    }
  }

  return options;
}

/**
 * Returns the pawaPay wallet balances for this account.
 */
export async function getPawaPayWalletBalances(config: PawaPayConfig): Promise<any[]> {
  const data = await pawaPayRequest<{ balances?: any[] }>('/v2/wallet-balances', {
    method: 'GET',
    config,
    timeoutMs: 12000
  });
  return Array.isArray(data?.balances) ? data.balances : [];
}
