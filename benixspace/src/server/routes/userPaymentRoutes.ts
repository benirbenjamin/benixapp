import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { query } from '../db/db';
import { authenticateToken, AuthenticatedRequest } from '../auth/auth';
import { WalletService } from '../services/walletService';
import { EmailService } from '../services/emailService';
import {
  getPawaPayConfig,
  getPawaPayDepositOptions,
  normalizePawaPayPhone,
  predictPawaPayProvider,
  initiatePawaPayDeposit,
  checkPawaPayDepositStatus
} from '../services/pawaPayService';
import { convertToRwf } from '../services/fxService';
import { getBenixPayFeeSettings } from '../services/benixPayService';

export const userPaymentRouter = Router();

// Auth is required for wallet deposits but optional for public coffee donations.
function optionalAuth(req: Request, res: Response, next: any) {
  if (!req.headers.authorization) return next();
  return authenticateToken(req as AuthenticatedRequest, res, next);
}

let tablesReady = false;

async function ensurePaymentTables(): Promise<void> {
  if (tablesReady) return;
  await query(`
    CREATE TABLE IF NOT EXISTS pending_pawapay_deposits (
      tx_ref VARCHAR(100) PRIMARY KEY,
      user_id VARCHAR(100) NOT NULL,
      purpose VARCHAR(40) DEFAULT 'wallet_deposit',
      currency VARCHAR(10) NOT NULL,
      original_amount NUMERIC(14,2) NOT NULL,
      converted_rwf NUMERIC(14,2) NOT NULL,
      status VARCHAR(30) DEFAULT 'pending',
      pawapay_deposit_id VARCHAR(100),
      phone VARCHAR(40),
      provider VARCHAR(60),
      country VARCHAR(10),
      metadata JSONB,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => {});
  await query(`
    CREATE TABLE IF NOT EXISTS coffee_donations (
      id VARCHAR(100) PRIMARY KEY,
      user_id VARCHAR(100),
      donor_name TEXT,
      donor_email TEXT,
      donor_phone TEXT,
      message TEXT,
      amount NUMERIC(14,2) NOT NULL,
      currency VARCHAR(10) NOT NULL,
      cups INT DEFAULT 1,
      gateway VARCHAR(30) DEFAULT 'pawapay',
      reference VARCHAR(120) UNIQUE NOT NULL,
      status VARCHAR(30) DEFAULT 'completed',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => {});
  tablesReady = true;
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function formatPawaPayAmount(amount: number, decimals: string): string {
  const value = decimals === 'NONE' ? Math.round(amount) : round2(amount);
  return String(value);
}

function reportPeriod(from?: string, to?: string): { from: string; to: string; label: string } {
  const now = new Date();
  const start = from
    ? new Date(from)
    : new Date(now.getFullYear(), now.getMonth(), 1);
  const end = to ? new Date(to) : new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
  return {
    from: start.toISOString(),
    to: end.toISOString(),
    label: `${start.toLocaleDateString()} – ${end.toLocaleDateString()}`
  };
}

async function loadWalletTransactions(userId: string, from: string, to: string, type?: string) {
  const params: any[] = [userId, from, to];
  let sql = `
    SELECT id, module, type, amount, fee, currency, status, reference, description, metadata, created_at
    FROM core_wallet_transactions
    WHERE user_id = $1 AND created_at >= $2 AND created_at <= $3
  `;
  if (type && type !== 'all') {
    params.push(type);
    sql += ` AND type = $${params.length}`;
  }
  sql += ' ORDER BY created_at DESC';
  const res = await query(sql, params);
  return res.rows;
}

function summarizeTransactions(transactions: any[]) {
  let credits = 0;
  let debits = 0;
  for (const t of transactions) {
    const amount = Number(t.amount || 0);
    if (amount >= 0) credits += amount;
    else debits += Math.abs(amount);
  }
  return {
    credits: round2(credits),
    debits: round2(debits),
    net: round2(credits - debits),
    count: transactions.length
  };
}

const safePdfText = (value: any) => String(value ?? '').replace(/[^\x20-\x7E]/g, ' ');

async function buildWalletReportPdf(params: {
  user: any;
  wallet: any;
  transactions: any[];
  totals: ReturnType<typeof summarizeTransactions>;
  periodLabel: string;
}): Promise<Buffer> {
  const { user, wallet, transactions, totals, periodLabel } = params;
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  let page = pdf.addPage([595, 842]);
  let y = 800;

  const ensureSpace = () => {
    if (y < 60) {
      page = pdf.addPage([595, 842]);
      y = 800;
    }
  };

  const line = (text: string, options?: { size?: number; bold?: boolean; color?: [number, number, number] }) => {
    ensureSpace();
    const size = options?.size || 9;
    page.drawText(safePdfText(text).slice(0, 120), {
      x: 40,
      y,
      size,
      font: options?.bold ? bold : font,
      color: options?.color ? rgb(options.color[0], options.color[1], options.color[2]) : rgb(0.12, 0.16, 0.22)
    });
    y -= size + 6;
  };

  line('BenixSpace Wallet Statement', { size: 18, bold: true, color: [0.06, 0.4, 0.3] });
  line(`Member: ${user.name || 'Member'} (${user.email || 'N/A'})`, { size: 10 });
  line(`Period: ${periodLabel}`, { size: 10 });
  line(`Closing wallet balance: ${Number(wallet?.balance || 0).toLocaleString()} RWF`, { size: 11, bold: true });
  line(
    `Period credits: ${totals.credits.toLocaleString()} RWF   |   Debits: ${totals.debits.toLocaleString()} RWF   |   Net: ${totals.net.toLocaleString()} RWF`,
    { size: 9 }
  );
  y -= 10;
  line('Date', { size: 9, bold: true });
  line('Type / Description', { size: 9, bold: true });
  line('Amount (RWF)', { size: 9, bold: true });
  y -= 2;

  for (const t of transactions.slice(0, 120)) {
    const date = t.created_at ? new Date(t.created_at).toLocaleDateString() : '—';
    const amount = Number(t.amount || 0);
    line(`${date}  |  ${t.type || 'wallet'}  |  ${t.description || ''}`, { size: 8 });
    line(`${amount >= 0 ? '+' : ''}${amount.toLocaleString()} RWF`, {
      size: 8,
      color: amount >= 0 ? [0.05, 0.45, 0.25] : [0.6, 0.15, 0.15]
    });
  }

  if (transactions.length > 120) {
    line(`… ${transactions.length - 120} more transactions available in the dashboard.`, { size: 8 });
  }

  const bytes = await pdf.save();
  return Buffer.from(bytes);
}

function reportHtml(user: any, wallet: any, totals: any, periodLabel: string) {
  return `
    <div style="font-family:Arial,sans-serif;background:#0b0e14;color:#f8fafc;padding:24px;border-radius:16px;">
      <h2 style="color:#34d399;margin-top:0;">Your BenixSpace Wallet Report</h2>
      <p>Hello ${user.name || 'Member'}, here is your statement for <strong>${periodLabel}</strong>.</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;">
        <tr><td style="padding:8px;border-bottom:1px solid #1e293b;">Closing balance</td><td style="padding:8px;border-bottom:1px solid #1e293b;text-align:right;"><strong>${Number(wallet?.balance || 0).toLocaleString()} RWF</strong></td></tr>
        <tr><td style="padding:8px;border-bottom:1px solid #1e293b;">Credits</td><td style="padding:8px;border-bottom:1px solid #1e293b;text-align:right;color:#34d399;">+${totals.credits.toLocaleString()} RWF</td></tr>
        <tr><td style="padding:8px;border-bottom:1px solid #1e293b;">Debits</td><td style="padding:8px;border-bottom:1px solid #1e293b;text-align:right;color:#f87171;">-${totals.debits.toLocaleString()} RWF</td></tr>
        <tr><td style="padding:8px;border-bottom:1px solid #1e293b;">Net movement</td><td style="padding:8px;border-bottom:1px solid #1e293b;text-align:right;">${totals.net.toLocaleString()} RWF</td></tr>
        <tr><td style="padding:8px;">Transactions</td><td style="padding:8px;text-align:right;">${totals.count}</td></tr>
      </table>
      <p style="color:#94a3b8;font-size:12px;">The full PDF statement is attached. You can also download it anytime from your Wallet page.</p>
    </div>
  `;
}

async function getWalletForUser(userId: string) {
  const res = await query('SELECT * FROM core_wallets WHERE user_id = $1 LIMIT 1', [userId]);
  return res.rows[0] || { balance: 0 };
}

async function processCompletedPawaPay(txRef: string) {
  const upd = await query(
    `UPDATE pending_pawapay_deposits
     SET status = 'completed', updated_at = NOW()
     WHERE tx_ref = $1 AND status = 'pending'
     RETURNING *`,
    [txRef]
  );

  if (upd.rowCount === 0) {
    const existing = await query('SELECT * FROM pending_pawapay_deposits WHERE tx_ref = $1', [txRef]);
    return { processed: false, deposit: existing.rows[0] || null };
  }

  const deposit = upd.rows[0];
  if (deposit.purpose === 'coffee_donation') {
    await query(
      `INSERT INTO coffee_donations (id, user_id, donor_name, donor_email, donor_phone, message, amount, currency, cups, gateway, reference, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pawapay', $10, 'completed')
       ON CONFLICT (reference) DO NOTHING`,
      [
        'coffee-' + crypto.randomUUID(),
        deposit.user_id,
        deposit.metadata?.donor_name || null,
        deposit.metadata?.donor_email || null,
        deposit.phone,
        deposit.metadata?.message || null,
        deposit.original_amount,
        deposit.currency,
        Number(deposit.metadata?.cups || 1),
        deposit.tx_ref
      ]
    ).catch(() => {});
    return { processed: true, deposit, coffee: true };
  }

  const credit = await WalletService.credit(
    deposit.user_id,
    Number(deposit.converted_rwf),
    'wallet',
    'pawapay_deposit',
    `pawaPay deposit (${deposit.currency} ${Number(deposit.original_amount).toLocaleString()})`,
    deposit.tx_ref,
    {
      gateway: 'pawapay',
      pawapayDepositId: deposit.pawapay_deposit_id,
      country: deposit.country,
      provider: deposit.provider
    }
  );

  return { processed: true, deposit, newBalance: credit.newBalance };
}

async function refreshPawaPayStatus(txRef: string) {
  const res = await query('SELECT * FROM pending_pawapay_deposits WHERE tx_ref = $1', [txRef]);
  if (res.rowCount === 0) return null;
  const row = res.rows[0];
  if (row.status === 'completed') return row;

  const config = await getPawaPayConfig();
  if (!config.configured || !row.pawapay_deposit_id) return row;

  const status = await checkPawaPayDepositStatus(row.pawapay_deposit_id, config);
  if (status.status !== 'FOUND' || !status.data) return row;

  const state = String(status.data.status || '').toUpperCase();
  if (state === 'COMPLETED') {
    await processCompletedPawaPay(txRef);
  } else if (state === 'FAILED') {
    await query(
      `UPDATE pending_pawapay_deposits SET status = 'failed', updated_at = NOW() WHERE tx_ref = $1 AND status = 'pending'`,
      [txRef]
    ).catch(() => {});
  }

  const refreshed = await query('SELECT * FROM pending_pawapay_deposits WHERE tx_ref = $1', [txRef]);
  return refreshed.rows[0] || row;
}

/* =========================================================================
 * pawaPay user payments (wallet top-up + coffee)
 * ========================================================================= */

userPaymentRouter.get('/api/payments/pawapay/options', async (req: Request, res: Response) => {
  try {
    const currency = String(req.query.currency || 'RWF').toUpperCase();
    const config = await getPawaPayConfig();
    if (!config.configured || !config.enabled) {
      return res.json({
        success: true,
        available: false,
        currency,
        options: [],
        reason: !config.configured ? 'not_configured' : 'disabled'
      });
    }

    const raw = await getPawaPayDepositOptions(config, currency);
    const options = raw.map((o) => ({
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

    return res.json({
      success: true,
      available: options.some((o) => o.supported),
      currency,
      options,
      reason: options.some((o) => o.supported) ? null : 'no_providers'
    });
  } catch (err: any) {
    return res.json({ success: true, available: false, options: [], reason: 'gateway_unavailable', message: err.message });
  }
});

userPaymentRouter.post('/api/payments/pawapay/initialize', optionalAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    await ensurePaymentTables();
    const purpose = req.body?.purpose === 'coffee_donation' ? 'coffee_donation' : 'wallet_deposit';
    if (purpose === 'wallet_deposit') {
      return res.status(400).json({
        success: false,
        error: 'Wallet deposits are only supported via Flutterwave. Use /api/wallet/flutterwave/initialize.'
      });
    }
    const userId = req.user?.id || 'guest';
    const {
      amount,
      currency = 'RWF',
      phone,
      country,
      provider,
      donor_name,
      donor_email,
      message,
      cups
    } = req.body;

    const numAmount = Number(amount);
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ success: false, error: 'A valid amount is required.' });
    }

    const code = String(currency).toUpperCase();
    const config = await getPawaPayConfig();
    if (!config.configured || !config.enabled) {
      return res.status(400).json({ success: false, error: 'pawaPay is not available right now. Please use Flutterwave.' });
    }

    const options = await getPawaPayDepositOptions(config, code);
    const operational = options.filter((o) => o.status === 'OPERATIONAL' && o.auth_type === 'PROVIDER_AUTH');
    if (operational.length === 0) {
      return res.status(400).json({ success: false, error: `pawaPay does not support ${code} payments right now.` });
    }

    const requestedCountry = String(country || '').toUpperCase();
    const requestedProvider = String(provider || '').toUpperCase();
    let option = operational.find(
      (o) => (!requestedProvider || o.provider === requestedProvider) && (!requestedCountry || o.country === requestedCountry)
    );
    if (!option && requestedCountry && !requestedProvider) {
      option = operational.find((o) => o.country === requestedCountry);
    }
    if (!option && operational.length === 1) option = operational[0];
    if (!option) {
      return res.status(400).json({ success: false, error: 'Please choose a country and Mobile Money provider.' });
    }

    const normalizedPhone = normalizePawaPayPhone(phone || (req.user as any)?.phone, option.prefix);
    let finalProvider = option.provider;
    const prediction = await predictPawaPayProvider(normalizedPhone, config);
    if (prediction?.provider) {
      const predicted = operational.find(
        (o) => o.provider === prediction.provider && (!prediction.country || o.country === prediction.country)
      );
      if (predicted) {
        option = predicted;
        finalProvider = predicted.provider;
      }
    }

    const min = Number(option.min_amount || 0);
    const max = Number(option.max_amount || Number.MAX_SAFE_INTEGER);
    if (numAmount < min || numAmount > max) {
      return res.status(400).json({
        success: false,
        error: `Amount must be between ${min.toLocaleString()} and ${max.toLocaleString()} ${code}.`
      });
    }

    const converted = await convertToRwf(numAmount, code);
    const txRef = `PAWA-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const depositId = crypto.randomUUID();
    const safePurpose = purpose;

    await query(
      `INSERT INTO pending_pawapay_deposits
        (tx_ref, user_id, purpose, currency, original_amount, converted_rwf, status, pawapay_deposit_id, phone, provider, country, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9, $10, $11)`,
      [
        txRef,
        userId,
        safePurpose,
        code,
        round2(numAmount),
        round2(converted.amount),
        depositId,
        normalizedPhone,
        finalProvider,
        option.country,
        JSON.stringify({
          donor_name: donor_name || req.user?.name || null,
          donor_email: donor_email || req.user?.email || null,
          message: message || null,
          cups: Number(cups) || 1,
          fxRate: converted.rate
        })
      ]
    );

    const result = await initiatePawaPayDeposit({
      config,
      depositId,
      phoneNumber: prediction?.phoneNumber || normalizedPhone,
      provider: finalProvider,
      amount: formatPawaPayAmount(numAmount, option.decimals),
      currency: code,
      customerMessage: safePurpose === 'coffee_donation' ? 'Buy Coffee' : 'Benix Wallet',
      clientReferenceId: txRef,
      metadata: { txRef, purpose: safePurpose }
    });

    if (result.status === 'REJECTED') {
      await query(`UPDATE pending_pawapay_deposits SET status = 'failed', updated_at = NOW() WHERE tx_ref = $1`, [txRef]).catch(() => {});
      return res.status(400).json({
        success: false,
        error: result.failureReason?.failureMessage || 'pawaPay rejected the payment request.',
        failure: result.failureReason || null
      });
    }

    return res.json({
      success: true,
      tx_ref: txRef,
      deposit_id: depositId,
      status: result.status,
      provider: finalProvider,
      country: option.country,
      currency: code,
      amount: numAmount,
      converted_rwf: round2(converted.amount),
      phone_number: prediction?.phoneNumber || normalizedPhone,
      message: 'Payment prompt sent. Approve it with your Mobile Money PIN.'
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message || 'Could not initiate pawaPay payment.' });
  }
});

userPaymentRouter.get('/api/payments/pawapay/status', optionalAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    await ensurePaymentTables();
    const txRef = String(req.query.txRef || '').trim();
    if (!txRef) return res.status(400).json({ success: false, error: 'txRef is required.' });

    const own = req.user
      ? await query('SELECT * FROM pending_pawapay_deposits WHERE tx_ref = $1 AND user_id = $2', [txRef, req.user.id])
      : await query("SELECT * FROM pending_pawapay_deposits WHERE tx_ref = $1 AND purpose = 'coffee_donation'", [txRef]);
    if (own.rowCount === 0) return res.status(404).json({ success: false, error: 'Payment not found.' });

    const refreshed = await refreshPawaPayStatus(txRef);
    const wallet = req.user && refreshed?.status === 'completed' && refreshed?.purpose !== 'coffee_donation'
      ? await getWalletForUser(req.user.id)
      : null;

    return res.json({
      success: true,
      status: refreshed?.status || 'pending',
      tx_ref: txRef,
      purpose: refreshed?.purpose,
      currency: refreshed?.currency,
      amount: Number(refreshed?.original_amount || 0),
      converted_rwf: Number(refreshed?.converted_rwf || 0),
      newBalance: wallet ? Number(wallet.balance || 0) : undefined
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

userPaymentRouter.post('/api/payments/pawapay/cancel', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    await ensurePaymentTables();
    const txRef = String(req.body?.txRef || '').trim();
    if (txRef) {
      await query(
        `UPDATE pending_pawapay_deposits SET status = 'cancelled', updated_at = NOW() WHERE tx_ref = $1 AND user_id = $2 AND status = 'pending'`,
        [txRef, req.user!.id]
      ).catch(() => {});
    }
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

userPaymentRouter.post('/api/webhooks/pawapay', async (req: Request, res: Response) => {
  try {
    await ensurePaymentTables();
    const body = req.body || {};
    const depositId = body.depositId;
    if (!depositId) return res.status(200).send('Missing depositId, ignored');

    const rowRes = await query('SELECT * FROM pending_pawapay_deposits WHERE pawapay_deposit_id = $1', [depositId]);
    if (rowRes.rowCount === 0) return res.status(200).send('Unknown deposit, ignored');

    const row = rowRes.rows[0];
    const config = await getPawaPayConfig();
    if (config.configured) {
      const verified = await checkPawaPayDepositStatus(depositId, config);
      if (verified.status === 'NOT_FOUND') return res.status(200).send('Not found at pawaPay, ignored');
      const state = String(verified.data?.status || '').toUpperCase();
      if (state === 'COMPLETED') {
        await processCompletedPawaPay(row.tx_ref);
      } else if (state === 'FAILED') {
        await query(
          `UPDATE pending_pawapay_deposits SET status = 'failed', updated_at = NOW() WHERE tx_ref = $1 AND status = 'pending'`,
          [row.tx_ref]
        ).catch(() => {});
      }
    }

    return res.status(200).send('Callback processed');
  } catch (err: any) {
    console.error('[User pawaPay Webhook]', err);
    return res.status(500).send('Internal error');
  }
});

/* =========================================================================
 * Wallet history + statements
 * ========================================================================= */

userPaymentRouter.get('/api/wallet/transactions', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const type = String(req.query.type || 'all');
    const from = req.query.from ? new Date(String(req.query.from)).toISOString() : '1970-01-01T00:00:00.000Z';
    const to = req.query.to ? new Date(String(req.query.to)).toISOString() : new Date().toISOString();

    const params: any[] = [userId, from, to];
    let where = ' WHERE user_id = $1 AND created_at >= $2 AND created_at <= $3';
    if (type !== 'all') {
      params.push(type);
      where += ` AND type = $${params.length}`;
    }

    const countRes = await query(`SELECT COUNT(*)::int as total FROM core_wallet_transactions ${where}`, params);
    const rows = await query(
      `SELECT id, module, type, amount, fee, currency, status, reference, description, metadata, created_at
       FROM core_wallet_transactions ${where}
       ORDER BY created_at DESC
       LIMIT ${limit} OFFSET ${offset}`,
      params
    );

    return res.json({
      success: true,
      transactions: rows.rows,
      total: Number(countRes.rows[0]?.total || 0),
      limit,
      offset
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

userPaymentRouter.get('/api/wallet/report', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const period = reportPeriod(req.query.from as string, req.query.to as string);
    const userRes = await query('SELECT id, name, email FROM core_users WHERE id = $1', [req.user!.id]);
    const user = userRes.rows[0] || { name: 'Member', email: req.user!.email };
    const wallet = await getWalletForUser(req.user!.id);
    const transactions = await loadWalletTransactions(req.user!.id, period.from, period.to);
    const totals = summarizeTransactions(transactions);

    if (String(req.query.format || 'pdf').toLowerCase() === 'json') {
      return res.json({ success: true, period, wallet, totals, transactions });
    }

    const pdf = await buildWalletReportPdf({ user, wallet, transactions, totals, periodLabel: period.label });
    const filename = `benixspace-wallet-${period.from.slice(0, 10)}-${period.to.slice(0, 10)}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(pdf);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

userPaymentRouter.post('/api/wallet/report/email', authenticateToken, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const period = reportPeriod(req.body?.from, req.body?.to);
    const userRes = await query('SELECT id, name, email FROM core_users WHERE id = $1', [req.user!.id]);
    const user = userRes.rows[0] || { name: 'Member', email: req.user!.email };
    const to = String(req.body?.email || user.email || '').trim();
    if (!to || !to.includes('@')) {
      return res.status(400).json({ success: false, error: 'A valid recipient email is required.' });
    }

    const wallet = await getWalletForUser(req.user!.id);
    const transactions = await loadWalletTransactions(req.user!.id, period.from, period.to);
    const totals = summarizeTransactions(transactions);
    const pdf = await buildWalletReportPdf({ user, wallet, transactions, totals, periodLabel: period.label });

    const result = await EmailService.sendEmail({
      to,
      subject: `Your BenixSpace wallet report (${period.label})`,
      html: reportHtml(user, wallet, totals, period.label),
      attachments: [
        {
          filename: `benixspace-wallet-${period.from.slice(0, 10)}-${period.to.slice(0, 10)}.pdf`,
          content: pdf.toString('base64')
        }
      ]
    });

    return res.json({ success: result.success, message: `Report sent to ${to}.` });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* =========================================================================
 * Monthly wallet reports (cron)
 * ========================================================================= */

userPaymentRouter.get('/api/cron/monthly-wallet-reports', async (req: Request, res: Response) => {
  try {
    const secret = (process.env.CRON_SECRET || '').trim();
    if (secret) {
      const auth = String(req.headers.authorization || '');
      const provided = auth.startsWith('Bearer ') ? auth.slice(7) : String(req.query.secret || '');
      if (provided !== secret) return res.status(401).json({ error: 'Unauthorized' });
    }

    await ensurePaymentTables();
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);
    const period = { from: start.toISOString(), to: end.toISOString(), label: `${start.toLocaleDateString()} – ${end.toLocaleDateString()}` };
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const dryRun = String(req.query.dryRun || '') === 'true';

    const usersRes = await query(
      `SELECT u.id, u.name, u.email
       FROM core_users u
       JOIN core_wallets w ON w.user_id = u.id
       WHERE u.email IS NOT NULL AND u.email <> ''
       ORDER BY u.created_at ASC
       LIMIT ${limit}`
    );

    let sent = 0;
    for (const user of usersRes.rows) {
      const wallet = await getWalletForUser(user.id);
      const transactions = await loadWalletTransactions(user.id, period.from, period.to);
      const totals = summarizeTransactions(transactions);
      if (totals.count === 0) continue;
      if (!dryRun) {
        const pdf = await buildWalletReportPdf({ user, wallet, transactions, totals, periodLabel: period.label });
        await EmailService.sendEmail({
          to: user.email,
          subject: `Your monthly BenixSpace wallet report (${period.label})`,
          html: reportHtml(user, wallet, totals, period.label),
          attachments: [
            {
              filename: `benixspace-monthly-wallet-${period.from.slice(0, 7)}.pdf`,
              content: pdf.toString('base64')
            }
          ]
        }).catch(() => {});
      }
      sent++;
    }

    return res.json({ success: true, period, processed: sent, dryRun });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/* =========================================================================
 * Public monetization values for the About page
 * ========================================================================= */

userPaymentRouter.get('/api/public/monetization', async (_req: Request, res: Response) => {
  try {
    const allAppsRes = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1").catch(() => ({ rows: [] as any[] }));
    let allApps: any = {};
    try {
      allApps = allAppsRes.rows[0]?.value
        ? typeof allAppsRes.rows[0].value === 'string'
          ? JSON.parse(allAppsRes.rows[0].value)
          : allAppsRes.rows[0].value
        : {};
    } catch {
      allApps = {};
    }

    const servicesRes = await query('SELECT services_json FROM company_settings LIMIT 1').catch(() => ({ rows: [] as any[] }));
    let services: any = {};
    try {
      services = servicesRes.rows[0]?.services_json ? JSON.parse(servicesRes.rows[0].services_json) : {};
    } catch {
      services = {};
    }

    const setting = async (key: string, fallback: string) => {
      const r = await query('SELECT value FROM system_settings WHERE key = $1 LIMIT 1', [key]).catch(() => ({ rows: [] as any[] }));
      return r.rows[0]?.value ?? fallback;
    };

    const modules = allApps?.modules || {};
    const adsense = allApps?.adsense || {};
    const feeSettings = await getBenixPayFeeSettings();

    const values = {
      referral_reward: Number(await setting('referral_reward_amount', '50')),
      daily_login_bonus: Number(services.daily_login_bonus_amount ?? 100),
      minimum_withdrawal: Number(await setting('min_withdrawal_amount', '500')),
      creator_rev_share_pct: Number(modules.kunda_creator_rev_share_pct ?? 15),
      contact_unlock_price: Number(modules.kunda_contact_unlock_price ?? 500),
      message_cost: Number(modules.kunda_message_cost ?? 50),
      free_messages: Number(modules.kunda_free_messages ?? 3),
      creator_posts_goal: Number(modules.creator_posts_goal ?? 10),
      creator_watch_minutes_goal: Number(modules.creator_watch_minutes_goal ?? 300),
      monetization_window_days: Number(modules.monetization_window_days ?? 30),
      creator_watch_hours_goal: Number(modules.creator_watch_minutes_goal ? Number(modules.creator_watch_minutes_goal) / 60 : 5),
      creator_subscribers_goal: 0,
      google_ad_view_payout: Number(adsense.google_ad_view_payout ?? 2),
      google_ad_click_payout: Number(adsense.google_ad_click_payout ?? 4),
      custom_ad_view_payout: Number(adsense.custom_ad_view_payout ?? 10),
      custom_ad_click_payout: Number(adsense.custom_ad_click_payout ?? 18),
      story_view_payout: Number(modules.story_view_payout ?? adsense.google_ad_view_payout ?? 2),
      benixpay_commission_pct: feeSettings.platform_percent,
      benixpay_pawapay_fee_pct: feeSettings.gateway_percent.pawapay,
      benixpay_flutterwave_fee_pct: feeSettings.gateway_percent.flutterwave
    };

    return res.json({ success: true, values });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});
