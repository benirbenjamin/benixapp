/**
 * Lightweight FX helper for converting collected amounts into RWF.
 *
 * BenixPay merchant wallets are RWF-denominated, but pawaPay can collect in
 * many local currencies. We convert at settlement so the ledger stays coherent.
 *
 * Live rates are pulled from open.er-api.com (USD base) and cached for an hour.
 * A static benchmark table is used when the API is unreachable, and individual
 * currencies can be overridden with env vars such as `FX_KES_RWF=11.2`.
 */

const RATE_TTL_MS = 60 * 60 * 1000;

// Approximate benchmark rates to RWF, used only if the live API is unavailable.
const FALLBACK_TO_RWF: Record<string, number> = {
  RWF: 1,
  USD: 1420,
  EUR: 1540,
  GBP: 1810,
  KES: 11,
  UGX: 0.38,
  NGN: 0.9,
  TZS: 0.55,
  XOF: 2.35,
  XAF: 2.35,
  CDF: 0.5,
  ETB: 11,
  GHS: 95,
  LSL: 75,
  MWK: 0.82,
  MZN: 22,
  SLE: 62,
  ZMW: 52,
  ZAR: 76
};

let cachedUsdRates: { rates: Record<string, number>; timestamp: number } | null = null;

async function fetchUsdRates(): Promise<Record<string, number>> {
  if (cachedUsdRates && Date.now() - cachedUsdRates.timestamp < RATE_TTL_MS) {
    return cachedUsdRates.rates;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: controller.signal });
    if (!res.ok) throw new Error(`FX API HTTP ${res.status}`);
    const body: any = await res.json();
    const rates = body?.rates;
    if (rates && typeof rates.RWF === 'number' && rates.RWF > 0) {
      cachedUsdRates = { rates, timestamp: Date.now() };
      return rates;
    }
    throw new Error('FX API returned no RWF rate');
  } finally {
    clearTimeout(timer);
  }
}

export async function getRateToRwf(currency: string): Promise<number> {
  const code = String(currency || 'RWF').toUpperCase();
  if (code === 'RWF') return 1;

  const envOverride = Number(process.env[`FX_${code}_RWF`]);
  if (Number.isFinite(envOverride) && envOverride > 0) return envOverride;

  try {
    const rates = await fetchUsdRates();
    const usdToCurrency = Number(rates[code]);
    const usdToRwf = Number(rates.RWF);
    if (usdToCurrency > 0 && usdToRwf > 0) {
      return usdToRwf / usdToCurrency;
    }
  } catch {
    // fall through to benchmark table
  }

  return FALLBACK_TO_RWF[code] || 1;
}

export async function convertToRwf(
  amount: number,
  currency: string
): Promise<{ amount: number; currency: string; rate: number }> {
  const rate = await getRateToRwf(currency);
  return {
    amount: Math.round(Number(amount || 0) * rate * 100) / 100,
    currency: 'RWF',
    rate
  };
}
