import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import https from 'https';
import { query } from '../db/db';
import { authenticateToken, requireAdminRole, AuthenticatedRequest } from '../auth/auth';
import {
  BenixPayService,
  isSafeWebhookUrl,
  maskSecretKey,
  calculateBenixPayFee,
  getBenixPayFeeSettings,
  saveBenixPayFeeSettings,
  getGatewayFeeAmount
} from '../services/benixPayService';
import { BenixPayNotificationService } from '../services/benixPayNotificationService';
import {
  getPawaPayConfig,
  normalizePawaPayPhone,
  predictPawaPayProvider,
  initiatePawaPayDeposit,
  checkPawaPayDepositStatus,
  getPawaPayDepositOptions,
  getPawaPayWalletBalances,
  testPawaPayConnection,
  PawaPayDepositOption
} from '../services/pawaPayService';

export const benixPayRouter = Router();

// In-Memory Rate Limiter for Checkout API and Payment Submissions
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

function rateLimiter(limit: number = 30, windowMs: number = 60000) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = rateLimitMap.get(ip);

    if (!entry || now > entry.resetAt) {
      rateLimitMap.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (entry.count >= limit) {
      return res.status(429).json({
        success: false,
        error: 'Too many requests. Please slow down.'
      });
    }

    entry.count++;
    next();
  };
}

function serializeBenixPayCredential(c: any, merchantId: string) {
  return {
    id: c.id,
    app_name: c.app_name,
    test_public_key: c.test_public_key,
    test_secret_key_masked: maskSecretKey(String(c.test_public_key || '').replace('_pub_', '_sec_')),
    live_public_key: c.live_public_key,
    live_secret_key_masked: maskSecretKey(String(c.live_public_key || '').replace('_pub_', '_sec_')),
    webhook_url: c.webhook_url || null,
    webhook_secret: c.webhook_secret || null,
    fee_bearer: c.fee_bearer || null,
    is_default: c.id === `bpc_${merchantId}`,
    created_at: c.created_at,
    updated_at: c.updated_at,
    last_used_at: c.last_used_at
  };
}

// Secret Key Authentication Middleware for Developer API
async function authenticateBenixPaySecret(req: Request, res: Response, next: NextFunction) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        error: 'Missing or invalid Authorization header. Expected Bearer <SECRET_KEY>'
      });
    }

    const secretKey = authHeader.replace('Bearer ', '').trim();
    const authResult = await BenixPayService.authenticateBySecretKey(secretKey);

    if (!authResult) {
      return res.status(401).json({
        success: false,
        error: 'Invalid API Secret Key.'
      });
    }

    (req as any).merchant = authResult.merchant;
    (req as any).payMode = authResult.mode;
    (req as any).credentialId = authResult.merchant.credential_id || null;
    next();
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

// =========================================================================
// 1. DEVELOPER REST API (v1)
// =========================================================================

/**
 * POST /api/v1/benixpay/checkout
 * External merchant endpoint to initialize a hosted checkout
 */
benixPayRouter.post('/api/v1/benixpay/checkout', rateLimiter(60, 60000), authenticateBenixPaySecret, async (req: Request, res: Response) => {
  try {
    const merchant = (req as any).merchant;
    const mode = (req as any).payMode;
    const {
      amount,
      currency = 'RWF',
      order_reference,
      customer_email,
      customer_phone,
      redirect_url,
      metadata
    } = req.body;

    if (!amount || isNaN(Number(amount)) || Number(amount) <= 0) {
      return res.status(400).json({ success: false, error: 'Field "amount" must be a positive number.' });
    }
    if (!order_reference || typeof order_reference !== 'string') {
      return res.status(400).json({ success: false, error: 'Field "order_reference" is required.' });
    }

    const transaction = await BenixPayService.createCheckoutTransaction({
      merchant,
      mode,
      amount: Number(amount),
      currency: String(currency).toUpperCase(),
      order_reference,
      customer_email,
      customer_phone,
      redirect_url,
      metadata,
      credentialId: (req as any).credentialId || undefined
    });

    const host = req.get('host') || 'benix.space';
    const protocol = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const checkoutUrl = `${protocol}://${host}/pay/${transaction.id}`;

    return res.status(201).json({
      success: true,
      mode: transaction.mode,
      payment_id: transaction.id,
      checkout_url: checkoutUrl,
      amount: Number(transaction.amount),
      customer_pays: Number(transaction.customer_charged_amount),
      fee_amount: Number(transaction.fee_amount),
      gateway_fee_amount: Number(transaction.gateway_fee_amount || 0),
      net_amount: Number(transaction.net_amount),
      fee_bearer: transaction.fee_bearer || null,
      currency: transaction.currency,
      order_reference: transaction.order_reference,
      created_at: transaction.created_at
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/benixpay/transactions/:id
 * External merchant endpoint to check payment status
 */
benixPayRouter.get('/api/v1/benixpay/transactions/:id', authenticateBenixPaySecret, async (req: Request, res: Response) => {
  try {
    const merchant = (req as any).merchant;
    const txnId = req.params.id;

    const resTxn = await query(
      'SELECT * FROM benixpay_transactions WHERE id = $1 AND merchant_id = $2',
      [txnId, merchant.id]
    );

    if (resTxn.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Transaction not found.' });
    }

    const t = resTxn.rows[0];
    return res.json({
      success: true,
      transaction: {
        id: t.id,
        mode: t.mode,
        order_reference: t.order_reference,
        amount: Number(t.amount),
        customer_charged_amount: Number(t.customer_charged_amount),
        fee_amount: Number(t.fee_amount),
        gateway_fee_amount: Number(t.gateway_fee_amount || 0),
        net_amount: Number(t.net_amount),
        fee_bearer: t.fee_bearer || null,
        currency: t.currency,
        status: t.status,
        customer_email: t.customer_email,
        customer_phone: t.customer_phone,
        payment_method: t.payment_method,
        payment_gateway: t.payment_gateway || null,
        settlement_amount: t.settlement_amount != null ? Number(t.settlement_amount) : null,
        settlement_currency: t.settlement_currency || null,
        settled_at: t.settled_at,
        created_at: t.created_at,
        metadata: t.metadata
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 2. HOSTED CHECKOUT PAGE PUBLIC ENDPOINTS
// =========================================================================

/**
 * GET /api/v1/benixpay/checkout/:id
 * Public checkout data for the customer payment page (/pay/:id)
 */
benixPayRouter.get('/api/v1/benixpay/checkout/:id', async (req: Request, res: Response) => {
  try {
    await BenixPayService.ensureTables();
    const txnId = req.params.id;

    const resTxn = await query(
      `SELECT t.*, m.business_name, m.business_email, m.is_live_enabled
       FROM benixpay_transactions t
       JOIN benixpay_merchants m ON t.merchant_id = m.id
       WHERE t.id = $1`,
      [txnId]
    );

    if (resTxn.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Checkout session not found or expired.' });
    }

    let t = resTxn.rows[0];

    // Reconcile pending pawaPay deposits with pawaPay (in case the callback is delayed).
    if (t.status === 'pending' && t.payment_gateway === 'pawapay' && t.pawapay_deposit_id) {
      await syncPawaPayTransaction(t.id);
      const refreshed = await query(
        `SELECT t.*, m.business_name, m.business_email, m.is_live_enabled
         FROM benixpay_transactions t
         JOIN benixpay_merchants m ON t.merchant_id = m.id
         WHERE t.id = $1`,
        [txnId]
      );
      if (refreshed.rowCount > 0) t = refreshed.rows[0];
    }

    // Reconcile pending Flutterwave checkout (card redirects and delayed callbacks).
    if (t.status === 'pending' && t.payment_gateway === 'flutterwave') {
      await syncFlutterwaveTransaction(t.id);
      const refreshed = await query(
        `SELECT t.*, m.business_name, m.business_email, m.is_live_enabled
         FROM benixpay_transactions t
         JOIN benixpay_merchants m ON t.merchant_id = m.id
         WHERE t.id = $1`,
        [txnId]
      );
      if (refreshed.rowCount > 0) t = refreshed.rows[0];
    }

    return res.json({
      success: true,
      checkout: {
        id: t.id,
        merchant_name: t.business_name,
        mode: t.mode,
        order_reference: t.order_reference,
        amount: Number(t.amount),
        customer_charged_amount: Number(t.customer_charged_amount),
        fee_amount: Number(t.fee_amount),
        gateway_fee_amount: Number(t.gateway_fee_amount || 0),
        net_amount: Number(t.net_amount),
        currency: t.currency,
        customer_email: t.customer_email,
        customer_phone: t.customer_phone,
        status: t.status,
        payment_gateway: t.payment_gateway || null,
        fee_bearer: t.fee_bearer || null,
        redirect_url: t.redirect_url,
        settled_at: t.settled_at,
        created_at: t.created_at
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/benixpay/checkout/:id/simulate
 * Interactive Sandbox Simulator endpoint (Allows testing Success, Insufficient Funds, and Cancel)
 */
benixPayRouter.post('/api/v1/benixpay/checkout/:id/simulate', rateLimiter(20, 60000), async (req: Request, res: Response) => {
  try {
    const txnId = String(req.params.id);
    const { outcome = 'successful', payment_method = 'momo_mtn', reason } = req.body;

    const resTxn = await query('SELECT * FROM benixpay_transactions WHERE id = $1', [txnId]);
    if (resTxn.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Checkout transaction not found.' });
    }

    const txn = resTxn.rows[0];
    if (txn.mode !== 'sandbox') {
      return res.status(400).json({ success: false, error: 'Simulation is only permitted in Sandbox Mode.' });
    }
    if (txn.status !== 'pending') {
      return res.status(400).json({ success: false, error: `Transaction is already ${txn.status}.` });
    }

    if (outcome === 'successful') {
      const flwRef = `sim_flw_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const settlement = await BenixPayService.settleTransaction({
        transactionId: txnId,
        flwRef,
        paymentMethod: payment_method
      });
      return res.json({
        success: true,
        status: 'successful',
        transaction: settlement.transaction,
        redirect_url: txn.redirect_url
      });
    } else {
      const failReason = reason || (outcome === 'cancelled' ? 'Payment cancelled by customer' : 'Insufficient mobile money balance');
      const failedTxn = await BenixPayService.failTransaction({
        transactionId: txnId,
        status: outcome === 'cancelled' ? 'cancelled' : 'failed',
        reason: failReason
      });
      return res.json({
        success: true,
        status: outcome,
        transaction: failedTxn,
        redirect_url: txn.redirect_url
      });
    }
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Small helper for Flutterwave REST calls (GET/POST)
 */
function flutterwaveRequest(method: 'GET' | 'POST', pathName: string, secret: string, body?: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = https.request(
      {
        hostname: 'api.flutterwave.com',
        path: pathName,
        method,
        headers: {
          Authorization: `Bearer ${secret}`,
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
        }
      },
      (resp) => {
        let data = '';
        resp.on('data', (c) => (data += c));
        resp.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve({ status: 'error', message: data });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Resolve the active Flutterwave secret key for a Benix Pay transaction.
 */
async function resolveBenixPayFlutterwaveSecret(mode: string): Promise<string> {
  const flwSetting = await query("SELECT secret_key FROM payment_settings WHERE id = 'flutterwave' LIMIT 1").catch(() => ({ rowCount: 0, rows: [] }));
  const envLiveKey = (process.env.FLUTTERWAVE_SECRET_KEY || '').trim();
  const isTestKey = (k: string) => /FLWSECK_TEST/i.test(k);
  let flwSecret = String(flwSetting.rows[0]?.secret_key || '').trim();
  if (!flwSecret) flwSecret = envLiveKey;
  if (mode === 'live' && isTestKey(flwSecret) && envLiveKey && !isTestKey(envLiveKey)) {
    flwSecret = envLiveKey;
  }
  return flwSecret;
}

/**
 * Reconcile a pending Flutterwave transaction by reference so card returns
 * settle even when the webhook is delayed or unavailable.
 */
const FLUTTERWAVE_SYNC_THROTTLE_MS = 8000;
const flutterwaveLastSync = new Map<string, number>();

async function syncFlutterwaveTransaction(transactionId: string): Promise<any | null> {
  const txnRes = await query('SELECT * FROM benixpay_transactions WHERE id = $1', [transactionId]);
  if (txnRes.rowCount === 0) return null;

  const txn = txnRes.rows[0];
  if (txn.status !== 'pending') return txn;

  const now = Date.now();
  const last = flutterwaveLastSync.get(transactionId) || 0;
  if (now - last < FLUTTERWAVE_SYNC_THROTTLE_MS) return txn;
  flutterwaveLastSync.set(transactionId, now);

  try {
    const secret = await resolveBenixPayFlutterwaveSecret(txn.mode);
    if (!secret) return txn;

    const verified: any = await flutterwaveRequest(
      'GET',
      `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txn.id)}`,
      secret
    );
    const data = verified?.data;
    if (verified?.status === 'success' && data) {
      const flwStatus = String(data.status || '').toLowerCase();
      if (flwStatus === 'successful') {
        const reportedMethod = String(data.payment_type || '').toLowerCase();
        const method = txn.payment_method === 'card' || reportedMethod.includes('card')
          ? 'card'
          : (txn.payment_method || 'momo_mtn');
        await BenixPayService.settleTransaction({
          transactionId: txn.id,
          flwRef: String(data.flw_ref || data.id || `flw_${Date.now()}`),
          paymentMethod: method
        });
      } else if (flwStatus === 'failed' || flwStatus === 'cancelled') {
        await BenixPayService.failTransaction({
          transactionId: txn.id,
          status: flwStatus === 'cancelled' ? 'cancelled' : 'failed',
          reason: data.processor_response || 'Payment failed at Flutterwave'
        });
      }
    }
  } catch (err: any) {
    console.warn('[BenixPay Flutterwave sync]', err?.message);
  }

  const refreshed = await query('SELECT * FROM benixpay_transactions WHERE id = $1', [transactionId]);
  return refreshed.rows[0] || txn;
}

/**
 * Reconcile a pending pawaPay transaction with pawaPay's API.
 *
 * pawaPay is asynchronous, and callbacks can be delayed or missed. The hosted
 * checkout polls this function so the transaction settles even if the webhook
 * never arrives. Throttled per transaction to avoid hammering pawaPay.
 */
const PAWAPAY_SYNC_THROTTLE_MS = 8000;
const pawapayLastSync = new Map<string, number>();

async function syncPawaPayTransaction(transactionId: string): Promise<any | null> {
  const txnRes = await query('SELECT * FROM benixpay_transactions WHERE id = $1', [transactionId]);
  if (txnRes.rowCount === 0) return null;

  const txn = txnRes.rows[0];
  if (txn.status !== 'pending' || !txn.pawapay_deposit_id) return txn;

  const now = Date.now();
  const last = pawapayLastSync.get(transactionId) || 0;
  if (now - last < PAWAPAY_SYNC_THROTTLE_MS) return txn;
  pawapayLastSync.set(transactionId, now);

  try {
    const config = await getPawaPayConfig();
    if (!config.configured) return txn;

    const result = await checkPawaPayDepositStatus(txn.pawapay_deposit_id, config);
    if (result.status !== 'FOUND' || !result.data) return txn;

    const data = result.data;
    const providerRef = data.providerTransactionId || data.depositId || txn.pawapay_deposit_id;

    if (data.status === 'COMPLETED') {
      await BenixPayService.settleTransaction({
        transactionId: txn.id,
        flwRef: String(providerRef),
        paymentMethod: data.payer?.accountDetails?.provider || 'pawapay'
      });
    } else if (data.status === 'FAILED') {
      await BenixPayService.failTransaction({
        transactionId: txn.id,
        status: 'failed',
        reason: data.failureReason?.failureMessage || 'Payment failed at pawaPay'
      });
    }
  } catch (err: any) {
    console.warn('[BenixPay pawaPay sync]', err?.message);
  }

  const refreshed = await query('SELECT * FROM benixpay_transactions WHERE id = $1', [transactionId]);
  return refreshed.rows[0] || txn;
}

/**
 * GET /api/v1/benixpay/checkout/:id/pawapay/options
 * Lists the pawaPay countries/providers enabled for this checkout's currency.
 * Used by the hosted checkout to render the multi-country selector.
 */
benixPayRouter.get('/api/v1/benixpay/checkout/:id/pawapay/options', async (req: Request, res: Response) => {
  try {
    await BenixPayService.ensureTables();
    const txnId = String(req.params.id);
    const resTxn = await query(
      'SELECT id, currency, mode, status FROM benixpay_transactions WHERE id = $1',
      [txnId]
    );
    if (resTxn.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Checkout session not found.' });
    }

    const txn = resTxn.rows[0];
    const currency = String(txn.currency || 'RWF').toUpperCase();
    const config = await getPawaPayConfig();

    if (!config.configured || !config.enabled) {
      return res.json({
        success: true,
        available: false,
        currency,
        mode: txn.mode,
        options: [],
        reason: !config.configured ? 'not_configured' : 'disabled'
      });
    }

    let rawOptions: PawaPayDepositOption[] = [];
    try {
      rawOptions = await getPawaPayDepositOptions(config, currency);
    } catch (err: any) {
      return res.json({
        success: true,
        available: false,
        currency,
        mode: txn.mode,
        options: [],
        reason: 'gateway_unavailable',
        message: err.message || 'Could not load pawaPay providers.'
      });
    }

    const options = rawOptions.map((o) => ({
      country: o.country,
      country_name: o.country_name,
      prefix: o.prefix,
      flag: o.flag,
      provider: o.provider,
      provider_name: o.provider_name,
      logo: o.logo,
      currency: o.currency,
      auth_type: o.auth_type,
      status: o.status,
      min_amount: o.min_amount,
      max_amount: o.max_amount,
      decimals: o.decimals,
      supported: o.status === 'OPERATIONAL' && o.auth_type === 'PROVIDER_AUTH'
    }));

    const available = options.some((o) => o.supported);
    return res.json({
      success: true,
      available,
      currency,
      mode: txn.mode,
      options,
      reason: available ? null : 'no_providers'
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/benixpay/checkout/:id/quote?gateway=pawapay|flutterwave
 * Returns the final charge breakdown for the selected gateway. Recomputes the
 * platform commission and the gateway-fee pass-through at pay time.
 */
benixPayRouter.get('/api/v1/benixpay/checkout/:id/quote', async (req: Request, res: Response) => {
  try {
    await BenixPayService.ensureTables();
    const txnId = String(req.params.id);
    const resTxn = await query(
      `SELECT t.*, m.fee_bearer AS merchant_fee_bearer
       FROM benixpay_transactions t
       JOIN benixpay_merchants m ON t.merchant_id = m.id
       WHERE t.id = $1`,
      [txnId]
    );
    if (resTxn.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Checkout session not found.' });
    }

    const txn = resTxn.rows[0];
    const requestedGateway = String(req.query.gateway || '').toLowerCase();
    let gateway: 'pawapay' | 'flutterwave';
    if (requestedGateway === 'flutterwave' || requestedGateway === 'pawapay') {
      gateway = requestedGateway;
    } else {
      const cfg = await getPawaPayConfig();
      gateway = cfg.configured && cfg.enabled ? 'pawapay' : 'flutterwave';
    }

    const currency = String(txn.currency || 'RWF').toUpperCase();
    const feeSettings = await getBenixPayFeeSettings();
    const feeBearer = (txn.merchant_fee_bearer ?? txn.fee_bearer) === 'customer' ? 'customer' : 'merchant';
    const gatewayFee = await getGatewayFeeAmount(gateway, Number(txn.amount));
    const quote = calculateBenixPayFee(
      Number(txn.amount),
      feeSettings.platform_percent,
      feeBearer,
      gatewayFee
    );

    return res.json({
      success: true,
      gateway,
      currency,
      status: txn.status,
      fee_bearer: feeBearer,
      platform_fee_percent: feeSettings.platform_percent,
      order_amount: Number(txn.amount),
      platform_fee: quote.feeAmount,
      gateway_fee: quote.gatewayFeeAmount,
      customer_pays: quote.customerPays,
      net_to_merchant: quote.netAmount
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/benixpay/checkout/:id/pay
 * Live Payment Initiation via pawaPay (default) or Flutterwave
 */
benixPayRouter.post('/api/v1/benixpay/checkout/:id/pay', rateLimiter(15, 60000), async (req: Request, res: Response) => {
  try {
    const txnId = String(req.params.id);
    await BenixPayService.ensureTables();
    const { phone_number, payment_method = 'momo_mtn' } = req.body;

    const resTxn = await query(
      `SELECT t.*, m.business_name, m.fee_bearer AS merchant_fee_bearer
       FROM benixpay_transactions t
       JOIN benixpay_merchants m ON t.merchant_id = m.id
       WHERE t.id = $1`,
      [txnId]
    );

    if (resTxn.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Transaction not found.' });
    }

    const txn = resTxn.rows[0];
    if (txn.status !== 'pending') {
      return res.status(400).json({ success: false, error: `Transaction is already ${txn.status}.` });
    }

    // In sandbox, redirect to simulator
    if (txn.mode === 'sandbox') {
      return res.json({
        success: true,
        mode: 'sandbox',
        requires_simulation: true,
        message: 'Sandbox transaction. Use the simulation controls to trigger test outcomes.'
      });
    }

    // Route to the customer's chosen gateway. pawaPay is the default/first
    // option when configured; legacy callers without a gateway fall back to
    // Flutterwave so existing integrations keep working.
    const requestedGateway = String(req.body.gateway || '').toLowerCase();
    let gateway: 'pawapay' | 'flutterwave';
    if (requestedGateway === 'flutterwave' || requestedGateway === 'pawapay') {
      gateway = requestedGateway;
    } else {
      const implicitConfig = await getPawaPayConfig();
      gateway = implicitConfig.configured && implicitConfig.enabled ? 'pawapay' : 'flutterwave';
    }

    const currency = String(txn.currency || 'RWF').toUpperCase();
    const feeSettings = await getBenixPayFeeSettings();
    const feeBearer = (txn.merchant_fee_bearer ?? txn.fee_bearer) === 'customer' ? 'customer' : 'merchant';
    const gatewayFeeAmount = await getGatewayFeeAmount(gateway, Number(txn.amount));
    const feeQuote = calculateBenixPayFee(
      Number(txn.amount),
      feeSettings.platform_percent,
      feeBearer,
      gatewayFeeAmount
    );
    const customerPays = feeQuote.customerPays;

    // Recompute the final charge with the selected gateway's pass-through fee.
    await query(
      `UPDATE benixpay_transactions
       SET payment_gateway = $1,
           customer_charged_amount = $2,
           fee_amount = $3,
           gateway_fee_amount = $4,
           net_amount = $5,
           fee_bearer = $6,
           updated_at = NOW()
       WHERE id = $7 AND status = $8`,
      [gateway, customerPays, feeQuote.feeAmount, feeQuote.gatewayFeeAmount, feeQuote.netAmount, feeBearer, txn.id, 'pending']
    ).catch(() => {});

    if (gateway === 'pawapay') {
      try {
        const config = await getPawaPayConfig();
        if (!config.enabled) {
          return res.status(400).json({ success: false, error: 'pawaPay payments are currently paused by the platform administrator.' });
        }
        if (!config.configured) {
          return res.status(500).json({ success: false, error: 'pawaPay is not configured yet. Please contact support or pay with Flutterwave.' });
        }

        // Ask pawaPay which providers/countries are enabled for this currency.
        let options: PawaPayDepositOption[] = [];
        try {
          options = await getPawaPayDepositOptions(config, currency);
        } catch (err: any) {
          return res.status(503).json({
            success: false,
            error: `Could not load pawaPay providers: ${err.message || 'gateway unavailable'}`
          });
        }

        // Only PIN/USSD providers are offered in this inline flow. Redirect
        // (Wave) and pre-auth (Orange BF) providers are excluded — customers
        // can use Flutterwave for those.
        const operational = options.filter(
          (o) => o.status === 'OPERATIONAL' && o.auth_type === 'PROVIDER_AUTH'
        );
        if (operational.length === 0) {
          return res.status(400).json({
            success: false,
            error: `pawaPay has no active Mobile Money provider for ${currency} payments. Please choose Flutterwave.`
          });
        }

        const requestedCountry = String(req.body.country || '').toUpperCase();
        const requestedProvider = String(req.body.provider || '').toUpperCase();

        let option = operational.find(
          (o) =>
            (!requestedProvider || o.provider === requestedProvider) &&
            (!requestedCountry || o.country === requestedCountry)
        );
        // If only the country was supplied, use its first operational provider.
        if (!option && requestedCountry && !requestedProvider) {
          option = operational.find((o) => o.country === requestedCountry);
        }
        // Legacy/simple clients: allow auto-selection when there is only one.
        if (!option && !requestedCountry && !requestedProvider && operational.length === 1) {
          option = operational[0];
        }

        if (!option) {
          return res.status(400).json({
            success: false,
            error: 'Please choose a country and Mobile Money provider for pawaPay.',
            options: operational.map((o) => ({
              country: o.country,
              country_name: o.country_name,
              prefix: o.prefix,
              provider: o.provider,
              provider_name: o.provider_name,
              currency: o.currency
            }))
          });
        }

        // Safety: if a previous pawaPay attempt exists, reconcile it before
        // starting a new deposit so a timed-out request can never double-charge.
        if (txn.pawapay_deposit_id) {
          let existing: any = null;
          try {
            existing = await checkPawaPayDepositStatus(txn.pawapay_deposit_id, config);
          } catch {
            return res.status(409).json({
              success: false,
              error: 'A previous pawaPay attempt could not be confirmed. Please wait a moment and retry, or choose Flutterwave.'
            });
          }

          if (existing?.status === 'FOUND' && existing.data) {
            const existingStatus = String(existing.data.status || '').toUpperCase();
            if (existingStatus === 'COMPLETED') {
              await BenixPayService.settleTransaction({
                transactionId: txn.id,
                flwRef: String(existing.data.providerTransactionId || existing.data.depositId || txn.pawapay_deposit_id),
                paymentMethod: existing.data.payer?.accountDetails?.provider || 'pawapay'
              });
              return res.json({
                success: true,
                status: 'successful',
                gateway: 'pawapay',
                already_paid: true,
                message: 'Payment already completed successfully.'
              });
            }

            if (existingStatus !== 'FAILED') {
              // ACCEPTED / PROCESSING / IN_RECONCILIATION — do not start another deposit.
              return res.json({
                success: true,
                status: 'pending',
                gateway: 'pawapay',
                deposit_id: txn.pawapay_deposit_id,
                pawapay_status: existingStatus || null,
                message: 'A payment request is already in progress. Approve the prompt on your phone.'
              });
            }
          }

          // FAILED or NOT_FOUND — safe to clear and issue a fresh deposit.
          await query(
            'UPDATE benixpay_transactions SET pawapay_deposit_id = NULL, updated_at = NOW() WHERE id = $1 AND status = $2',
            [txn.id, 'pending']
          ).catch(() => {});
        }

        const phone = normalizePawaPayPhone(phone_number || txn.customer_phone, option.prefix);
        let provider = option.provider;

        // Ask pawaPay to validate the MSISDN and predict the operator. If the
        // prediction maps to an enabled provider for this currency we use it,
        // otherwise we keep the customer's selection.
        const prediction = await predictPawaPayProvider(phone, config);
        if (prediction?.provider) {
          const predictedOption = operational.find(
            (o) =>
              o.provider === prediction.provider &&
              (!prediction.country || o.country === prediction.country)
          );
          if (predictedOption) {
            option = predictedOption;
            provider = predictedOption.provider;
          }
        }

        const rawAmount = Number(customerPays);
        const minAmount = Number(option.min_amount || 0);
        const maxAmount = Number(option.max_amount || Number.MAX_SAFE_INTEGER);
        if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
          return res.status(400).json({ success: false, error: 'Invalid transaction amount.' });
        }
        if (rawAmount < minAmount || rawAmount > maxAmount) {
          return res.status(400).json({
            success: false,
            error: `Amount must be between ${minAmount.toLocaleString()} and ${maxAmount.toLocaleString()} ${currency} for ${option.provider_name}.`
          });
        }

        // RWF and most mobile money wallets do not support decimals.
        const amountValue = option.decimals === 'NONE'
          ? Math.round(rawAmount)
          : Math.round(rawAmount * 100) / 100;
        if (amountValue <= 0) {
          return res.status(400).json({ success: false, error: 'Amount is too small for this provider.' });
        }
        const amount = String(amountValue);
        const depositId = crypto.randomUUID();

        // Persist the depositId BEFORE initiating — pawaPay requires this so
        // the payment can always be reconciled, even on network errors.
        await query(
          `UPDATE benixpay_transactions
           SET pawapay_deposit_id = $1, payment_gateway = $2, payment_method = $3, updated_at = NOW()
           WHERE id = $4 AND status = $5`,
          [depositId, 'pawapay', `pawapay:${provider}`, txn.id, 'pending']
        ).catch(() => {});

        const result = await initiatePawaPayDeposit({
          config,
          depositId,
          phoneNumber: prediction?.phoneNumber || phone,
          provider,
          amount,
          currency,
          customerMessage: 'Benix Pay',
          clientReferenceId: txn.order_reference,
          metadata: { orderId: txn.order_reference }
        });

        if (result.status === 'REJECTED') {
          // No funds moved — clear the deposit id so the customer can retry.
          await query(
            'UPDATE benixpay_transactions SET pawapay_deposit_id = NULL, updated_at = NOW() WHERE id = $1 AND status = $2',
            [txn.id, 'pending']
          ).catch(() => {});
          return res.status(400).json({
            success: false,
            error: result.failureReason?.failureMessage || 'pawaPay rejected the payment request.',
            pawapay_failure: result.failureReason || null
          });
        }

        return res.json({
          success: true,
          status: 'pending',
          gateway: 'pawapay',
          deposit_id: depositId,
          provider,
          country: option.country,
          phone_number: prediction?.phoneNumber || phone,
          pawapay_status: result.status,
          message:
            result.status === 'DUPLICATE_IGNORED'
              ? 'Payment request is already in progress. Approve the prompt on your phone.'
              : 'Payment prompt sent. Approve with your Mobile Money PIN.'
        });
      } catch (err: any) {
        return res.status(400).json({ success: false, error: err.message || 'pawaPay payment initiation failed.' });
      }
    }

    // Live Mode: resolve the Flutterwave secret key (never use a test key in live mode)
    const flwSetting = await query("SELECT secret_key FROM payment_settings WHERE id = 'flutterwave' LIMIT 1").catch(() => ({ rowCount: 0, rows: [] }));
    const envLiveKey = (process.env.FLUTTERWAVE_SECRET_KEY || '').trim();
    const isTestKey = (k: string) => /FLWSECK_TEST/i.test(k);
    let flwSecret = String(flwSetting.rows[0]?.secret_key || '').trim();
    if (!flwSecret) flwSecret = envLiveKey;
    if (txn.mode === 'live' && isTestKey(flwSecret) && envLiveKey && !isTestKey(envLiveKey)) {
      flwSecret = envLiveKey;
    }

    if (!flwSecret) {
      return res.status(500).json({ success: false, error: 'Master payment gateway is currently unconfigured. Contact support.' });
    }
    if (txn.mode === 'live' && isTestKey(flwSecret)) {
      return res.status(400).json({
        success: false,
        code: 'FLW_TEST_KEY_IN_LIVE_MODE',
        error: 'Live mode is using a Flutterwave TEST secret key, so no real Mobile Money prompt can be sent. Set the live secret key in Admin → Flutterwave Gateway.'
      });
    }

    const customerCharged = Number(customerPays);
    const chargeAmount = currency === 'RWF' ? Math.round(customerCharged) : Math.round(customerCharged * 100) / 100;
    const appBase = (process.env.APP_URL || 'https://www.benix.space').replace(/\/+$/, '');
    const requestedMethod = String(payment_method || 'momo_mtn').toLowerCase();

    // Card payments use Flutterwave Standard checkout so Visa/Mastercard is
    // offered directly instead of triggering a Mobile Money prompt.
    if (requestedMethod === 'card') {
      const cardRes: any = await flutterwaveRequest('POST', '/v3/payments', flwSecret, {
        tx_ref: txn.id,
        amount: chargeAmount,
        currency,
        payment_options: 'card',
        redirect_url: `${appBase}/pay/${txn.id}?flw_return=1`,
        customer: {
          email: txn.customer_email || 'checkout@benix.space',
          name: `Customer (${txn.business_name})`
        },
        customizations: {
          title: txn.business_name || 'Benix Pay',
          description: `Order #${txn.order_reference}`
        }
      });

      const cardLink = cardRes?.data?.link;
      if (cardRes?.status !== 'success' || !cardLink) {
        return res.status(400).json({
          success: false,
          error: cardRes?.message || 'Failed to initialize Flutterwave card checkout.',
          flutterwave: cardRes
        });
      }

      await query(
        "UPDATE benixpay_transactions SET payment_gateway = 'flutterwave', payment_method = 'card', updated_at = NOW() WHERE id = $1 AND status = 'pending'",
        [txn.id]
      ).catch(() => {});

      return res.json({
        success: true,
        status: 'pending',
        gateway: 'flutterwave',
        payment_method: 'card',
        message: 'Redirecting to Flutterwave secure card checkout...',
        redirect: cardLink
      });
    }

    // Normalize Rwandan mobile numbers to 250XXXXXXXXX (Flutterwave requirement)
    let cleanPhone = (phone_number || txn.customer_phone || '').replace(/[^0-9]/g, '');
    if (/^0\d{9}$/.test(cleanPhone)) cleanPhone = '250' + cleanPhone.slice(1);
    else if (/^7\d{8}$/.test(cleanPhone)) cleanPhone = '250' + cleanPhone;

    if (!/^250\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({
        success: false,
        error: 'A valid Rwandan phone number (e.g. 078xxxxxxx or 25078xxxxxxx) is required for Mobile Money.'
      });
    }

    const network = /airtel/i.test(String(payment_method)) ? 'AIRTEL' : 'MTN';

    // 1. Initiate the charge
    const flwRes: any = await flutterwaveRequest('POST', '/v3/charges?type=mobile_money_rwanda', flwSecret, {
      tx_ref: txn.id,
      amount: chargeAmount,
      currency,
      email: txn.customer_email || 'checkout@benix.space',
      phone_number: cleanPhone,
      network,
      fullname: `Customer (${txn.business_name})`,
      order_id: txn.order_reference,
      redirect_url: `${appBase}/pay/${txn.id}`
    });

    if (flwRes?.status !== 'success') {
      return res.status(400).json({
        success: false,
        error: flwRes?.message || 'Failed to initiate Mobile Money charge with network provider.',
        flutterwave: flwRes
      });
    }

    const flwData = flwRes.data || {};

    // Flutterwave often requires a CAPTCHA/verification redirect BEFORE creating the charge.
    // Return that redirect immediately; no transaction exists yet to verify.
    const authorizationRedirect =
      flwRes?.meta?.authorization?.redirect ||
      flwData?.link ||
      flwData?.redirect_url ||
      flwRes?.meta?.redirect ||
      null;

    if (authorizationRedirect) {
      return res.json({
        success: true,
        status: 'pending',
        message: 'Complete the Flutterwave verification to receive the Mobile Money prompt.',
        redirect: authorizationRedirect,
        flutterwave_status: flwData?.status || null
      });
    }

    // 2. No redirect: verify the charge actually exists before claiming a prompt was sent
    let verified: any = null;
    try {
      verified = await flutterwaveRequest(
        'GET',
        `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txn.id)}`,
        flwSecret
      );
    } catch (verifyErr: any) {
      console.warn('[BenixPay] Flutterwave verify failed:', verifyErr?.message);
    }

    const verifiedData = verified?.data || null;
    const providerRef = flwData.flw_ref || flwData.id || verifiedData?.flw_ref || verifiedData?.id || null;

    if (!providerRef && !verifiedData) {
      return res.status(400).json({
        success: false,
        code: 'FLW_CHARGE_NOT_CONFIRMED',
        error: 'Flutterwave did not confirm the charge, so no payment prompt was sent. Please check the gateway credentials/mode and try again.',
        flutterwave: flwRes
      });
    }

    // 3. Persist the provider reference
    if (providerRef) {
      await query(
        'UPDATE benixpay_transactions SET flw_ref = $1, payment_method = $2, updated_at = NOW() WHERE id = $3 AND status = $4',
        [String(providerRef), String(payment_method), txn.id, 'pending']
      ).catch(() => {});
    }

    return res.json({
      success: true,
      status: 'pending',
      message: 'Payment prompt sent to customer phone. Please authorize with your MoMo PIN.',
      flutterwave_status: flwData?.status || verifiedData?.status || null
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/webhooks/benixpay/flutterwave
 * Master Flutterwave Webhook Listener for Benix Pay
 */
benixPayRouter.post('/api/webhooks/benixpay/flutterwave', async (req: Request, res: Response) => {
  try {
    const signature = req.headers['verif-hash'];
    const expectedSecret = process.env.FLUTTERWAVE_SECRET_HASH || 'benix_pay_flw_secret';

    // Timing-safe signature check
    if (signature && typeof signature === 'string') {
      const sigBuf = Buffer.from(signature);
      const expBuf = Buffer.from(expectedSecret);
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        console.warn('[BenixPay FLW Webhook] Invalid signature received.');
        return res.status(401).send('Invalid signature');
      }
    }

    const body = req.body;
    const txRef = body?.data?.tx_ref;
    const flwRef = String(body?.data?.flw_ref || body?.data?.id || `flw_${Date.now()}`);
    const status = body?.data?.status;

    if (!txRef || !txRef.startsWith('bp_txn_')) {
      // Not a Benix Pay transaction
      return res.status(200).send('Not Benix Pay reference, ignored');
    }

    if (status === 'successful') {
      const reportedMethod = String(body?.data?.payment_type || '').toLowerCase();
      await BenixPayService.settleTransaction({
        transactionId: txRef,
        flwRef,
        paymentMethod: reportedMethod.includes('card') ? 'card' : (reportedMethod || 'momo_mtn')
      });
    } else if (status === 'failed' || status === 'cancelled') {
      await BenixPayService.failTransaction({
        transactionId: txRef,
        status: status === 'cancelled' ? 'cancelled' : 'failed',
        reason: body?.data?.processor_response || 'Payment declined by processor'
      });
    }

    return res.status(200).send('Webhook processed');
  } catch (err: any) {
    console.error('[BenixPay FLW Webhook Error]', err);
    return res.status(500).send('Internal error');
  }
});

/**
 * POST /api/webhooks/benixpay/pawapay
 * pawaPay deposit callback listener for Benix Pay.
 *
 * Configure this URL in the pawaPay dashboard (Callback URLs). If a shared
 * secret is set via PAWAPAY_WEBHOOK_SECRET, it must be provided as either the
 * `x-pawapay-secret` header or a `?secret=` query parameter.
 */
benixPayRouter.post('/api/webhooks/benixpay/pawapay', async (req: Request, res: Response) => {
  try {
    await BenixPayService.ensureTables();
    const expectedSecret = (process.env.PAWAPAY_WEBHOOK_SECRET || '').trim();
    if (expectedSecret) {
      const provided = String(req.get('x-pawapay-secret') || req.query.secret || '').trim();
      const a = Buffer.from(provided);
      const b = Buffer.from(expectedSecret);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        console.warn('[BenixPay pawaPay Webhook] Invalid secret received.');
        return res.status(401).send('Invalid signature');
      }
    }

    const body = req.body || {};
    const depositId = body?.depositId;
    if (!depositId) {
      return res.status(200).send('Missing depositId, ignored');
    }

    const txnRes = await query('SELECT * FROM benixpay_transactions WHERE pawapay_deposit_id = $1', [depositId]);
    if (txnRes.rowCount === 0) {
      // Not one of ours (or an older attempt id) — acknowledge so pawaPay stops retrying.
      return res.status(200).send('Unknown deposit, ignored');
    }

    const txn = txnRes.rows[0];
    let status = String(body?.status || '').toUpperCase();
    let providerRef = body?.providerTransactionId || depositId;
    let provider = body?.payer?.accountDetails?.provider || 'pawapay';
    let failureMessage = body?.failureReason?.failureMessage;

    // Never trust an unsigned payload alone: confirm the final status with
    // pawaPay before moving any money. This also makes forged callbacks inert.
    try {
      const config = await getPawaPayConfig();
      if (config.configured) {
        const verified = await checkPawaPayDepositStatus(depositId, config);
        if (verified.status === 'NOT_FOUND') {
          return res.status(200).send('Deposit not found at pawaPay, ignored');
        }
        if (verified.data) {
          status = String(verified.data.status || status).toUpperCase();
          providerRef = verified.data.providerTransactionId || providerRef;
          provider = verified.data.payer?.accountDetails?.provider || provider;
          failureMessage = verified.data.failureReason?.failureMessage || failureMessage;
        }
      }
    } catch (err: any) {
      console.warn('[BenixPay pawaPay Webhook] Status verification failed:', err?.message);
    }

    if (status === 'COMPLETED') {
      await BenixPayService.settleTransaction({
        transactionId: txn.id,
        flwRef: String(providerRef),
        paymentMethod: provider
      });
    } else if (status === 'FAILED') {
      await BenixPayService.failTransaction({
        transactionId: txn.id,
        status: 'failed',
        reason: failureMessage || 'Payment failed at pawaPay'
      });
    }
    // PROCESSING / IN_RECONCILIATION → leave pending; polling reconciles shortly.

    return res.status(200).send('Callback processed');
  } catch (err: any) {
    console.error('[BenixPay pawaPay Webhook Error]', err);
    return res.status(500).send('Internal error');
  }
});

// =========================================================================
// 3. MERCHANT DASHBOARD CONTROLS (Authenticated User)
// =========================================================================

/**
 * GET /api/benixpay/merchant/me
 */
benixPayRouter.get('/api/benixpay/merchant/me', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const merchant = await BenixPayService.getMerchantByUserId(userId);
    const feeSettings = await getBenixPayFeeSettings();

    if (!merchant) {
      return res.json({ success: true, registered: false, fee_settings: feeSettings });
    }

    const credentialRows = await BenixPayService.listCredentials(merchant);

    return res.json({
      success: true,
      registered: true,
      fee_settings: feeSettings,
      credentials: credentialRows.map((c) => serializeBenixPayCredential(c, merchant.id)),
      merchant: {
        ...merchant,
        // The platform commission is globally configurable in admin.
        fee_percent: feeSettings.platform_percent,
        platform_fee_percent: feeSettings.platform_percent,
        gateway_fee_percent: feeSettings.gateway_percent,
        test_secret_key_masked: maskSecretKey(merchant.test_public_key.replace('_pub_', '_sec_')),
        live_secret_key_masked: maskSecretKey(merchant.live_public_key.replace('_pub_', '_sec_'))
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/benixpay/merchant/register
 */
benixPayRouter.post('/api/benixpay/merchant/register', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const userEmail = req.user!.email;
    const { business_name, business_email = userEmail, fee_bearer = 'merchant' } = req.body;

    if (!business_name || !business_name.trim()) {
      return res.status(400).json({ success: false, error: 'Business name is required.' });
    }

    const result = await BenixPayService.registerMerchant(userId, business_name, business_email, fee_bearer);

    // In-app admin notification for a new Benix Pay merchant registration
    try {
      const uRes = await query('SELECT name, email FROM core_users WHERE id = $1 LIMIT 1', [userId]).catch(() => ({ rowCount: 0, rows: [] as any[] }));
      const who = uRes.rows?.[0]?.name || uRes.rows?.[0]?.email || userEmail || 'A user';
      await query(
        `INSERT INTO core_notifications (user_id, title, message, type, recipient_role, action_url, metadata)
         VALUES (NULL, $1, $2, 'benixpay_registration', 'admin', $3, $4)`,
        [
          '💳 New Benix Pay Registration',
          `${who} registered a Benix Pay merchant account: ${business_name}.`,
          '/admin/settings?tab=platform',
          JSON.stringify({ merchantId: result.merchant?.id, userId, businessName: business_name })
        ]
      ).catch(() => {});
    } catch {}

    return res.status(201).json({
      success: true,
      merchant: result.merchant,
      credentials: result.credentials // Shown once on creation so merchant can save securely!
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/benixpay/merchant/credentials
 * Lists all named API credential sets for the authenticated merchant.
 */
benixPayRouter.get('/api/benixpay/merchant/credentials', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const merchant = await BenixPayService.getMerchantByUserId(req.user!.id);
    if (!merchant) {
      return res.status(404).json({ success: false, error: 'Merchant not registered.' });
    }
    const rows = await BenixPayService.listCredentials(merchant);
    return res.json({
      success: true,
      credentials: rows.map((c) => serializeBenixPayCredential(c, merchant.id))
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/benixpay/merchant/credentials
 * Creates a new app credential set (app_name + test/live keys). Secrets are shown once.
 */
benixPayRouter.post('/api/benixpay/merchant/credentials', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const merchant = await BenixPayService.getMerchantByUserId(req.user!.id);
    if (!merchant) {
      return res.status(404).json({ success: false, error: 'Merchant not registered.' });
    }
    const appName = String(req.body?.app_name || '').trim();
    if (!appName) {
      return res.status(400).json({ success: false, error: 'app_name is required.' });
    }
    if (appName.length > 255) {
      return res.status(400).json({ success: false, error: 'app_name must be 255 characters or fewer.' });
    }

    const result = await BenixPayService.createCredential(merchant.id, appName);
    return res.status(201).json({
      success: true,
      credential: serializeBenixPayCredential(result.credential, merchant.id),
      credentials: result.credentials // Plaintext secrets shown once
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/benixpay/merchant/credentials/:id/settings
 * Updates the webhook URL and fee bearer for a specific app credential.
 */
benixPayRouter.put('/api/benixpay/merchant/credentials/:id/settings', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const merchant = await BenixPayService.getMerchantByUserId(req.user!.id);
    if (!merchant) {
      return res.status(404).json({ success: false, error: 'Merchant not registered.' });
    }

    const { webhook_url, fee_bearer } = req.body || {};
    if (webhook_url && !isSafeWebhookUrl(webhook_url)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or unsafe webhook URL. Localhost and private IP addresses are prohibited.'
      });
    }
    if (fee_bearer !== undefined && fee_bearer !== null && fee_bearer !== 'merchant' && fee_bearer !== 'customer') {
      return res.status(400).json({ success: false, error: 'fee_bearer must be "merchant" or "customer".' });
    }

    const updated = await BenixPayService.updateCredentialSettings(merchant.id, String(req.params.id), {
      webhook_url: webhook_url !== undefined ? webhook_url : undefined,
      fee_bearer: fee_bearer !== undefined ? fee_bearer : undefined
    });

    return res.json({
      success: true,
      credential: serializeBenixPayCredential(updated, merchant.id),
      message: 'App webhook settings saved successfully.'
    });
  } catch (err: any) {
    const status = /not found/i.test(err.message) ? 404 : 500;
    return res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/benixpay/merchant/credentials/:id/rotate
 * Rotates the test or live key pair for a single named credential.
 */
benixPayRouter.post('/api/benixpay/merchant/credentials/:id/rotate', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const merchant = await BenixPayService.getMerchantByUserId(req.user!.id);
    if (!merchant) {
      return res.status(404).json({ success: false, error: 'Merchant not registered.' });
    }

    let { keyType = 'test', mode } = req.body || {};
    if (mode === 'sandbox') keyType = 'test';
    if (mode === 'live') keyType = 'live';
    if (keyType !== 'test' && keyType !== 'live') {
      return res.status(400).json({ success: false, error: 'keyType must be "test" or "live".' });
    }

    const creds = await BenixPayService.rotateCredential(merchant.id, String(req.params.id), keyType);
    return res.json({
      success: true,
      credential_id: String(req.params.id),
      keyType,
      credentials: creds
    });
  } catch (err: any) {
    const status = /not found/i.test(err.message) ? 404 : 500;
    return res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/benixpay/merchant/credentials/:id
 * Revokes a named credential. Its keys stop working immediately.
 */
benixPayRouter.delete('/api/benixpay/merchant/credentials/:id', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const merchant = await BenixPayService.getMerchantByUserId(req.user!.id);
    if (!merchant) {
      return res.status(404).json({ success: false, error: 'Merchant not registered.' });
    }
    await BenixPayService.revokeCredential(merchant.id, String(req.params.id));
    return res.json({ success: true, message: 'Credential revoked.' });
  } catch (err: any) {
    const status = /not found/i.test(err.message) ? 404 : /default credential/i.test(err.message) ? 400 : 500;
    return res.status(status).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/benixpay/merchant/rotate-keys
 */
benixPayRouter.post(['/api/benixpay/merchant/rotate-keys', '/api/benixpay/merchant/keys/rotate'], authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    let { keyType = 'test', mode } = req.body;
    if (mode === 'sandbox') keyType = 'test';
    if (mode === 'live') keyType = 'live';

    if (keyType !== 'test' && keyType !== 'live') {
      return res.status(400).json({ success: false, error: 'keyType must be "test" or "live".' });
    }

    const merchant = await BenixPayService.getMerchantByUserId(userId);
    if (!merchant) {
      return res.status(404).json({ success: false, error: 'Merchant not registered.' });
    }

    const creds = await BenixPayService.rotateKeys(merchant.id, keyType);

    return res.json({
      success: true,
      keyType,
      credentials: creds // Plaintext shown once
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/benixpay/merchant/settings
 */
benixPayRouter.all(['/api/benixpay/merchant/settings'], authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const merchant = await BenixPayService.getMerchantByUserId(userId);
    if (!merchant) return res.status(404).json({ success: false, error: 'Merchant not found.' });

    const {
      business_name,
      business_email,
      webhook_url,
      fee_bearer,
      push_subscription,
      notify_on_payment
    } = req.body;

    if (webhook_url && !isSafeWebhookUrl(webhook_url)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or unsafe webhook URL. Localhost and private IP addresses are prohibited.'
      });
    }

    const updated = await query(
      `UPDATE benixpay_merchants
       SET business_name = COALESCE($1, business_name),
           business_email = COALESCE($2, business_email),
           webhook_url = COALESCE($3, webhook_url),
           fee_bearer = COALESCE($4, fee_bearer),
           push_subscription = COALESCE($5, push_subscription),
           notify_on_payment = COALESCE($6, notify_on_payment),
           updated_at = NOW()
       WHERE id = $7
       RETURNING *`,
      [
        business_name?.trim() || null,
        business_email?.trim() || null,
        webhook_url !== undefined ? webhook_url.trim() : null,
        fee_bearer === 'customer' ? 'customer' : (fee_bearer === 'merchant' ? 'merchant' : null),
        push_subscription ? JSON.stringify(push_subscription) : null,
        notify_on_payment !== undefined ? Boolean(notify_on_payment) : null,
        merchant.id
      ]
    );

    return res.json({
      success: true,
      merchant: updated.rows[0],
      message: 'Merchant settings saved successfully.'
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/benixpay/merchant/kyc/submit
 */
benixPayRouter.post(['/api/benixpay/merchant/kyc/submit', '/api/benixpay/merchant/kyc'], authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const merchant = await BenixPayService.getMerchantByUserId(userId);
    if (!merchant) return res.status(404).json({ success: false, error: 'Merchant not found.' });

    const { id_front_url, id_back_url, passport_photo_url, company_documents, business_reg_number, tin_number } = req.body;

    if (!id_front_url || !id_back_url || !passport_photo_url) {
      return res.status(400).json({
        success: false,
        error: 'National ID front, National ID back, and passport photo are required.'
      });
    }

    const kycPayload = {
      id_front_url,
      id_back_url,
      passport_photo_url,
      company_documents: Array.isArray(company_documents) ? company_documents : [],
      // Legacy optional fields kept for backward compatibility
      business_reg_number,
      tin_number,
      submitted_at: new Date().toISOString()
    };

    const updated = await query(
      `UPDATE benixpay_merchants
       SET kyc_status = 'pending',
           kyc_data = $1,
           kyc_submitted_at = NOW(),
           updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [JSON.stringify(kycPayload), merchant.id]
    );

    await BenixPayNotificationService.notifyKycSubmitted(updated.rows[0]);

    return res.json({
      success: true,
      merchant: updated.rows[0],
      message: 'KYC documents submitted. Our compliance team will review within 24 hours.'
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/benixpay/merchant/transactions
 */
benixPayRouter.get('/api/benixpay/merchant/transactions', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const merchant = await BenixPayService.getMerchantByUserId(userId);
    if (!merchant) return res.json({ success: true, transactions: [] });

    const mode = req.query.mode as string;
    const status = req.query.status as string;
    const search = req.query.search as string;

    let sql = 'SELECT * FROM benixpay_transactions WHERE merchant_id = $1';
    const params: any[] = [merchant.id];

    if (mode && mode !== 'all') {
      params.push(mode);
      sql += ` AND mode = $${params.length}`;
    }
    if (status && status !== 'all') {
      params.push(status);
      sql += ` AND status = $${params.length}`;
    }
    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      sql += ` AND (LOWER(order_reference) LIKE $${params.length} OR LOWER(id) LIKE $${params.length} OR LOWER(customer_email) LIKE $${params.length})`;
    }

    sql += ' ORDER BY created_at DESC LIMIT 100';

    const txns = await query(sql, params);
    return res.json({ success: true, transactions: txns.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/benixpay/merchant/test-webhook
 */
benixPayRouter.post('/api/benixpay/merchant/test-webhook', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const merchant = await BenixPayService.getMerchantByUserId(userId);
    if (!merchant) return res.status(404).json({ success: false, error: 'Merchant not found.' });

    const credentialId = String(req.body?.credential_id || '').trim();
    let webhookTarget: any = merchant;
    if (credentialId) {
      const cred = await BenixPayService.getCredential(merchant.id, credentialId);
      if (!cred) return res.status(404).json({ success: false, error: 'Credential not found.' });
      webhookTarget = {
        ...merchant,
        webhook_url: cred.webhook_url || merchant.webhook_url,
        webhook_secret: cred.webhook_secret || merchant.webhook_secret,
        credential_id: cred.id
      };
    }

    if (req.body?.webhook_url && isSafeWebhookUrl(req.body.webhook_url)) {
      webhookTarget = { ...webhookTarget, webhook_url: req.body.webhook_url.trim() };
    }

    if (!webhookTarget.webhook_url) {
      return res.status(400).json({ success: false, error: 'Please configure a Webhook URL first.' });
    }

    const testPayload = {
      test: true,
      message: 'This is a test webhook event from Benix Pay',
      merchant_id: merchant.id,
      credential_id: credentialId || null,
      timestamp: new Date().toISOString()
    };

    const startTime = Date.now();
    const result = await BenixPayService.dispatchWebhook(webhookTarget, 'test.ping', testPayload);
    const duration = Date.now() - startTime;

    return res.json({
      success: result.success,
      status_code: result.statusCode,
      latency_ms: duration,
      message: result.success
        ? `Test webhook delivered successfully in ${duration}ms (HTTP ${result.statusCode}).`
        : `Webhook endpoint returned HTTP ${result.statusCode || 'timeout/error'}.`
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/benixpay/vapid-public-key
 */
benixPayRouter.get('/api/benixpay/vapid-public-key', async (_req: Request, res: Response) => {
  try {
    const key = await BenixPayNotificationService.getVapidPublicKey();
    return res.json({ success: true, publicKey: key });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 4. ADMIN KYC APPROVAL / REJECTION ENDPOINTS
// =========================================================================

benixPayRouter.get('/api/benixpay/admin/merchants', authenticateToken, requireAdminRole, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const merchants = await query('SELECT * FROM benixpay_merchants ORDER BY created_at DESC');
    return res.json({ success: true, merchants: merchants.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

benixPayRouter.post('/api/benixpay/admin/merchants/:id/kyc', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { approve, notes } = req.body;
    const merchantId = req.params.id;

    const mRes = await query('SELECT * FROM benixpay_merchants WHERE id = $1', [merchantId]);
    if (mRes.rowCount === 0) return res.status(404).json({ success: false, error: 'Merchant not found.' });

    const isApproved = Boolean(approve);
    const updated = await query(
      `UPDATE benixpay_merchants
       SET is_live_enabled = $1,
           kyc_status = $2,
           kyc_reviewed_at = NOW(),
           kyc_notes = $3,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [isApproved, isApproved ? 'approved' : 'rejected', notes || null, merchantId]
    );

    await BenixPayNotificationService.notifyKycDecision(updated.rows[0], isApproved, notes);

    return res.json({
      success: true,
      merchant: updated.rows[0],
      message: `Merchant KYC ${isApproved ? 'Approved (Live Mode Active)' : 'Declined'}.`
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/benixpay/admin/stats
 * Aggregate platform-wide Benix Pay KPIs for the Admin Control Center
 */
benixPayRouter.get('/api/benixpay/admin/stats', authenticateToken, requireAdminRole, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    await BenixPayService.ensureTables();

    const merchantsRes = await query('SELECT COUNT(*)::int as total FROM benixpay_merchants').catch(() => ({ rows: [{ total: 0 }] }));
    const liveRes = await query('SELECT COUNT(*)::int as total FROM benixpay_merchants WHERE is_live_enabled = true').catch(() => ({ rows: [{ total: 0 }] }));
    const pendingKycRes = await query("SELECT COUNT(*)::int as total FROM benixpay_merchants WHERE kyc_status = 'pending'").catch(() => ({ rows: [{ total: 0 }] }));

    const txnsRes = await query(`
      SELECT
        COUNT(*)::int as total,
        COALESCE(SUM(CASE WHEN status = 'successful' THEN amount ELSE 0 END), 0)::float as gross_volume,
        COALESCE(SUM(CASE WHEN status = 'successful' THEN fee_amount ELSE 0 END), 0)::float as fee_revenue,
        COALESCE(SUM(CASE WHEN status = 'successful' THEN net_amount ELSE 0 END), 0)::float as net_settled
      FROM benixpay_transactions
    `).catch(() => ({ rows: [{ total: 0, gross_volume: 0, fee_revenue: 0, net_settled: 0 }] }));

    const liveTxnsRes = await query(`
      SELECT
        COUNT(*)::int as total,
        COALESCE(SUM(CASE WHEN status = 'successful' THEN amount ELSE 0 END), 0)::float as gross_volume,
        COALESCE(SUM(CASE WHEN status = 'successful' THEN fee_amount ELSE 0 END), 0)::float as fee_revenue
      FROM benixpay_transactions WHERE mode = 'live'
    `).catch(() => ({ rows: [{ total: 0, gross_volume: 0, fee_revenue: 0 }] }));

    return res.json({
      success: true,
      stats: {
        totalMerchants: Number(merchantsRes.rows[0]?.total || 0),
        liveMerchants: Number(liveRes.rows[0]?.total || 0),
        pendingKyc: Number(pendingKycRes.rows[0]?.total || 0),
        totalTransactions: Number(txnsRes.rows[0]?.total || 0),
        grossVolume: Number(txnsRes.rows[0]?.gross_volume || 0),
        feeRevenue: Number(txnsRes.rows[0]?.fee_revenue || 0),
        netSettled: Number(txnsRes.rows[0]?.net_settled || 0),
        liveTransactions: Number(liveTxnsRes.rows[0]?.total || 0),
        liveGrossVolume: Number(liveTxnsRes.rows[0]?.gross_volume || 0),
        liveFeeRevenue: Number(liveTxnsRes.rows[0]?.fee_revenue || 0)
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/benixpay/admin/transactions
 * Platform-wide transaction ledger with optional mode/status filters
 */
benixPayRouter.get('/api/benixpay/admin/transactions', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res: Response) => {
  try {
    await BenixPayService.ensureTables();

    const mode = req.query.mode as string;
    const status = req.query.status as string;
    const search = req.query.search as string;

    let sql = `
      SELECT t.*, m.business_name
      FROM benixpay_transactions t
      LEFT JOIN benixpay_merchants m ON t.merchant_id = m.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (mode && mode !== 'all') {
      params.push(mode);
      sql += ` AND t.mode = $${params.length}`;
    }
    if (status && status !== 'all') {
      params.push(status);
      sql += ` AND t.status = $${params.length}`;
    }
    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      sql += ` AND (LOWER(t.id) LIKE $${params.length} OR LOWER(t.order_reference) LIKE $${params.length} OR LOWER(t.customer_email) LIKE $${params.length} OR LOWER(m.business_name) LIKE $${params.length})`;
    }

    sql += ' ORDER BY t.created_at DESC LIMIT 200';

    const txns = await query(sql, params);
    return res.json({ success: true, transactions: txns.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 5. PAWAPAY GATEWAY ADMIN SETTINGS
// =========================================================================

/**
 * GET /api/admin/settings/pawapay
 */
benixPayRouter.get('/api/admin/settings/pawapay', authenticateToken, requireAdminRole, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const config = await getPawaPayConfig();
    const appBase = (process.env.APP_URL || 'https://www.benix.space').replace(/\/+$/, '');
    return res.json({
      success: true,
      settings: {
        enabled: config.enabled,
        token: config.token ? '••••••••••••••••' : '',
        is_live: config.isLive,
        configured: config.configured,
        base_url: config.baseUrl,
        callback_url: `${appBase}/api/webhooks/benixpay/pawapay`
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/admin/settings/pawapay
 * Saves the pawaPay API token and environment. The token is stored in the
 * shared payment_settings table (id = 'pawapay', secret_key = token).
 */
benixPayRouter.post('/api/admin/settings/pawapay', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { api_token, token, is_live, enabled } = req.body || {};
    const incomingToken = String(api_token || token || '').trim();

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
    `).catch(() => {});

    const existing = await query("SELECT secret_key FROM payment_settings WHERE id = 'pawapay' LIMIT 1").catch(() => ({ rowCount: 0, rows: [] as any[] }));
    const isMasked = (val?: string) => !val || /^[•\*]+$/.test(val.trim());
    const finalToken = !isMasked(incomingToken)
      ? incomingToken
      : (existing.rows[0]?.secret_key || process.env.PAWAPAY_API_TOKEN || null);

    await query(
      `INSERT INTO payment_settings (id, provider, public_key, secret_key, is_live, enabled, updated_at)
       VALUES ('pawapay', 'pawapay', NULL, $1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET
         secret_key = COALESCE($1, payment_settings.secret_key),
         is_live = COALESCE($2, payment_settings.is_live),
         enabled = COALESCE($3, payment_settings.enabled),
         updated_at = CURRENT_TIMESTAMP`,
      [finalToken, !!is_live, enabled !== false]
    );

    return res.json({ success: true, message: 'pawaPay settings saved successfully.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/admin/settings/pawapay/test
 */
benixPayRouter.post('/api/admin/settings/pawapay/test', authenticateToken, requireAdminRole, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const config = await getPawaPayConfig();
    if (!config.configured) {
      return res.json({ success: false, message: 'No pawaPay API token configured.' });
    }
    const result = await testPawaPayConnection(config);
    return res.json({ success: result.ok, message: result.message });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/benixpay/admin/pawapay/overview
 * Admin dashboard: gateway status, wallet balances, enabled destinations and
 * pawaPay transaction KPIs.
 */
benixPayRouter.get('/api/benixpay/admin/pawapay/overview', authenticateToken, requireAdminRole, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    await BenixPayService.ensureTables();
    const config = await getPawaPayConfig();
    const appBase = (process.env.APP_URL || 'https://www.benix.space').replace(/\/+$/, '');

    let balances: any[] = [];
    let gatewayError: string | null = null;
    let availability = {
      countries: [] as any[],
      providers: 0,
      operational: 0,
      unavailable: 0
    };

    if (config.configured) {
      try {
        balances = await getPawaPayWalletBalances(config);
      } catch (err: any) {
        gatewayError = err.message || 'Could not load pawaPay balances.';
      }

      try {
        const allOptions = await getPawaPayDepositOptions(config);
        const byCountry = new Map<string, any>();
        for (const o of allOptions) {
          if (!byCountry.has(o.country)) {
            byCountry.set(o.country, {
              country: o.country,
              country_name: o.country_name,
              prefix: o.prefix,
              flag: o.flag,
              providers: [] as any[]
            });
          }
          byCountry.get(o.country)!.providers.push({
            provider: o.provider,
            provider_name: o.provider_name,
            currency: o.currency,
            status: o.status,
            auth_type: o.auth_type
          });
        }
        availability = {
          countries: Array.from(byCountry.values()),
          providers: allOptions.length,
          operational: allOptions.filter((o) => o.status === 'OPERATIONAL').length,
          unavailable: allOptions.filter((o) => o.status !== 'OPERATIONAL').length
        };
      } catch (err: any) {
        gatewayError = gatewayError || err.message || 'Could not load pawaPay configuration.';
      }
    }

    const statsRes = await query(`
      SELECT
        COUNT(*)::int as total,
        COUNT(*) FILTER (WHERE status = 'successful')::int as successful,
        COUNT(*) FILTER (WHERE status = 'pending')::int as pending,
        COUNT(*) FILTER (WHERE status = 'failed')::int as failed,
        COALESCE(SUM(CASE WHEN status = 'successful' THEN settlement_amount ELSE 0 END), 0)::float as settled_rwf,
        COALESCE(SUM(CASE WHEN status = 'successful' THEN fee_amount * COALESCE(fx_rate, 1) ELSE 0 END), 0)::float as fee_rwf,
        COALESCE(SUM(CASE WHEN status = 'successful' THEN amount ELSE 0 END), 0)::float as gross_volume
      FROM benixpay_transactions
      WHERE payment_gateway = 'pawapay'
    `).catch(() => ({
      rows: [{ total: 0, successful: 0, pending: 0, failed: 0, settled_rwf: 0, fee_rwf: 0, gross_volume: 0 }]
    }));

    const currenciesRes = await query(`
      SELECT currency,
             COUNT(*)::int as total,
             COUNT(*) FILTER (WHERE status = 'successful')::int as successful,
             COALESCE(SUM(CASE WHEN status = 'successful' THEN amount ELSE 0 END), 0)::float as volume
      FROM benixpay_transactions
      WHERE payment_gateway = 'pawapay'
      GROUP BY currency
      ORDER BY total DESC
    `).catch(() => ({ rows: [] as any[] }));

    const recentRes = await query(`
      SELECT t.id, t.mode, t.order_reference, t.amount, t.currency, t.fee_amount, t.net_amount,
             t.settlement_amount, t.settlement_currency, t.status, t.payment_method,
             t.pawapay_deposit_id, t.created_at, t.settled_at, t.failure_reason,
             m.business_name
      FROM benixpay_transactions t
      LEFT JOIN benixpay_merchants m ON t.merchant_id = m.id
      WHERE t.payment_gateway = 'pawapay'
      ORDER BY t.created_at DESC
      LIMIT 25
    `).catch(() => ({ rows: [] as any[] }));

    return res.json({
      success: true,
      config: {
        configured: config.configured,
        enabled: config.enabled,
        is_live: config.isLive,
        base_url: config.baseUrl,
        callback_url: `${appBase}/api/webhooks/benixpay/pawapay`,
        token_masked: config.token ? maskSecretKey(config.token) : ''
      },
      balances,
      availability,
      stats: statsRes.rows[0] || {},
      currencies: currenciesRes.rows,
      recent: recentRes.rows,
      gateway_error: gatewayError
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/benixpay/admin/fee-settings
 * Platform commission and gateway-fee pass-through settings.
 */
benixPayRouter.get('/api/benixpay/admin/fee-settings', authenticateToken, requireAdminRole, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const settings = await getBenixPayFeeSettings();
    return res.json({ success: true, settings });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/benixpay/admin/fee-settings
 */
benixPayRouter.post('/api/benixpay/admin/fee-settings', authenticateToken, requireAdminRole, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const settings = await saveBenixPayFeeSettings(req.body || {});
    return res.json({
      success: true,
      settings,
      message: 'Benix Pay fee settings saved successfully.'
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});
