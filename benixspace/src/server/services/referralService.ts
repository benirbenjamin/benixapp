import { query } from '../db/db';
import { WalletService } from './walletService';
import crypto from 'crypto';

export class ReferralService {
  private static schemaReady = false;

  static async ensureSchema(): Promise<void> {
    if (this.schemaReady) return;
    await query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS referred_by_id VARCHAR(255)').catch(() => {});
    await query('ALTER TABLE core_users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(100)').catch(() => {});
    await query(`
      CREATE TABLE IF NOT EXISTS core_referrals (
        id VARCHAR(255) PRIMARY KEY,
        referrer_id VARCHAR(255) NOT NULL,
        referred_id VARCHAR(255) NOT NULL,
        qualifying_action VARCHAR(255),
        reward_amount NUMERIC(15,2) DEFAULT 0,
        status VARCHAR(50) DEFAULT 'pending',
        credited_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `).catch(() => {});
    await query('ALTER TABLE core_referrals ADD COLUMN IF NOT EXISTS qualifying_action VARCHAR(255)').catch(() => {});
    await query('ALTER TABLE core_referrals ADD COLUMN IF NOT EXISTS reward_amount NUMERIC(15,2) DEFAULT 0').catch(() => {});
    await query('ALTER TABLE core_referrals ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT \'pending\'').catch(() => {});
    await query('ALTER TABLE core_referrals ADD COLUMN IF NOT EXISTS credited_at TIMESTAMP WITH TIME ZONE').catch(() => {});
    await query('ALTER TABLE core_referrals ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP').catch(() => {});
    this.schemaReady = true;
  }

  /**
   * Reads the configured referral reward amount from the database.
   */
  static async getRewardAmount(): Promise<number> {
    await this.ensureSchema();
    const keys = [
      'referral_reward_amount',
      'referral_reward',
      'referral_bonus_amount',
      'referral_commission_amount',
      'referral_commission'
    ];
    const pick = (rows: any[]): number => {
      for (const key of keys) {
        const row = rows.find((r) => r.key === key);
        const n = Number(row?.value);
        if (Number.isFinite(n) && n > 0) return n;
      }
      return 0;
    };
    try {
      const q = `SELECT key, value FROM %TABLE% WHERE key IN (${keys.map((k) => `'${k}'`).join(',')})`;
      const sysRows = (await query(q.replace('%TABLE%', 'system_settings')).catch(() => ({ rows: [] }))).rows || [];
      const coreRows = (await query(q.replace('%TABLE%', 'core_system_settings')).catch(() => ({ rows: [] }))).rows || [];
      const direct = pick(sysRows) || pick(coreRows);
      if (direct > 0) return direct;
    } catch {}
    try {
      const pa = await query("SELECT value FROM core_system_settings WHERE key = 'platform_all_apps' LIMIT 1");
      if (pa.rowCount && pa.rows[0]?.value) {
        const parsed = typeof pa.rows[0].value === 'string' ? JSON.parse(pa.rows[0].value) : pa.rows[0].value;
        const candidates = [
          parsed?.referral_reward_amount,
          parsed?.referral_reward,
          parsed?.referral?.reward_amount,
          parsed?.referral?.reward,
          parsed?.system?.referral_reward_amount,
          parsed?.system?.referral_reward
        ];
        for (const c of candidates) {
          const n = Number(c);
          if (Number.isFinite(n) && n > 0) return n;
        }
      }
    } catch {}
    return 50;
  }

  /**
   * Generates or fetches unique referral code for a user
   */
  static async getReferralCode(userId: string): Promise<string> {
    const res = await query('SELECT referral_code FROM core_users WHERE id = $1', [userId]);
    if (res.rowCount > 0 && res.rows[0].referral_code) {
      return res.rows[0].referral_code;
    }

    const code = 'REF-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    await query('UPDATE core_users SET referral_code = $1 WHERE id = $2', [code, userId]);
    return code;
  }

  /**
   * Applies referral attribution during registration
   */
  static async applyReferralCode(newUserId: string, referralCode: string): Promise<boolean> {
    if (!referralCode) return false;
    await this.ensureSchema();
    const cleanCode = String(referralCode).trim();
    if (!cleanCode) return false;

    // Find referrer (case-insensitive, also allow user ID)
    const refRes = await query(
      `SELECT id FROM core_users
       WHERE UPPER(TRIM(COALESCE(referral_code, ''))) = UPPER($1) OR id = $1
       LIMIT 1`,
      [cleanCode]
    );
    if (refRes.rowCount === 0) return false;

    const referrerId = refRes.rows[0].id;
    if (referrerId === newUserId) return false; // Prevent self-referral

    // Prevent duplicate attribution
    const existing = await query('SELECT id FROM core_referrals WHERE referred_id = $1 LIMIT 1', [newUserId]);
    if (existing.rowCount && existing.rowCount > 0) return false;
    const linked = await query('SELECT referred_by_id FROM core_users WHERE id = $1', [newUserId]).catch(() => ({ rowCount: 0, rows: [] as any[] }));
    if (linked.rows?.[0]?.referred_by_id) return false;

    // Link user to referrer (non-fatal if legacy schema)
    await query('UPDATE core_users SET referred_by_id = $1 WHERE id = $2', [referrerId, newUserId]).catch((e) => {
      console.warn('Referral attribution link warning:', e?.message);
    });

    const rewardAmount = await this.getRewardAmount();
    const refRecordId = 'ref-' + crypto.randomUUID();

    let credited = false;
    try {
      await WalletService.credit(
        referrerId,
        rewardAmount,
        'referral',
        'referral_reward',
        `Referral Reward: New user registered with your code`,
        `tx_ref_reg_${newUserId}`,
        { referralId: refRecordId, referredUserId: newUserId, action: 'registration', rateSource: 'db' }
      );
      credited = true;
    } catch (e: any) {
      console.warn('Referral credit error:', e?.message || e);
    }

    await query(
      `INSERT INTO core_referrals (id, referrer_id, referred_id, qualifying_action, reward_amount, status, credited_at)
       VALUES ($1, $2, $3, 'registration', $4, $5, $6)`,
      [refRecordId, referrerId, newUserId, rewardAmount, credited ? 'approved' : 'pending', credited ? new Date() : null]
    ).catch((e) => console.warn('Referral record insert warning:', e?.message));

    return true;
  }

  /**
   * Credits any approved/pending registration or first-deposit referral rewards that
   * were never credited to the referrer's wallet (also repairs historic signups).
   */
  static async reconcileReferralRewards(referrerId?: string): Promise<number> {
    await this.ensureSchema();

    // Recover attribution links that exist on core_users but never produced a referral record.
    try {
      const linkedParams: any[] = [];
      let linkedWhere = `u.referred_by_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM core_referrals r WHERE r.referred_id = u.id)`;
      if (referrerId) {
        linkedParams.push(referrerId);
        linkedWhere += ` AND u.referred_by_id = $${linkedParams.length}`;
      }
      const linked = await query(
        `SELECT u.id, u.referred_by_id FROM core_users u WHERE ${linkedWhere} LIMIT 500`,
        linkedParams
      ).catch(() => ({ rows: [] as any[] }));
      if (linked.rows.length) {
        const rewardAmount = await this.getRewardAmount();
        for (const u of linked.rows) {
          await query(
            `INSERT INTO core_referrals (id, referrer_id, referred_id, qualifying_action, reward_amount, status)
             VALUES ($1, $2, $3, 'registration', $4, 'pending')`,
            ['ref-' + crypto.randomUUID(), u.referred_by_id, u.id, rewardAmount]
          ).catch(() => {});
        }
      }
    } catch {}

    const params: any[] = [];
    let where = `WHERE COALESCE(status, 'pending') IN ('approved', 'pending')
      AND COALESCE(qualifying_action, 'registration') IN ('registration', 'first_deposit')`;
    if (referrerId) {
      params.push(referrerId);
      where += ` AND referrer_id = $${params.length}`;
    }
    const rowsRes = await query(`SELECT * FROM core_referrals ${where} ORDER BY created_at ASC LIMIT 500`, params).catch(() => ({ rows: [] as any[] }));
    if (!rowsRes.rows.length) return 0;

    const configured = await this.getRewardAmount();
    let creditedCount = 0;
    for (const r of rowsRes.rows) {
      const refKey = r.qualifying_action === 'first_deposit' ? `tx_ref_rew_${r.id}` : `tx_ref_reg_${r.referred_id}`;
      try {
        const txRes = await query('SELECT id FROM core_wallet_transactions WHERE reference = $1 LIMIT 1', [refKey]).catch(() => ({ rowCount: 0, rows: [] as any[] }));
        if (txRes.rowCount && txRes.rowCount > 0) {
          // Already credited; just ensure the referral row is approved.
          if (r.status !== 'approved') {
            await query(`UPDATE core_referrals SET status = 'approved', credited_at = COALESCE(credited_at, CURRENT_TIMESTAMP) WHERE id = $1`, [r.id]).catch(() => {});
          }
          continue;
        }
        const amount = configured > 0 ? configured : (Number(r.reward_amount) || 50);
        await WalletService.credit(
          r.referrer_id,
          amount,
          'referral',
          'referral_reward',
          r.qualifying_action === 'first_deposit'
            ? `Referral Reward: New user completed first_deposit in wallet`
            : `Referral Reward: New user registered with your code`,
          refKey,
          { referralId: r.id, referredUserId: r.referred_id, action: r.qualifying_action || 'registration', reconciled: true }
        );
        await query(
          `UPDATE core_referrals SET status = 'approved', reward_amount = $1, credited_at = CURRENT_TIMESTAMP WHERE id = $2`,
          [amount, r.id]
        ).catch(() => {});
        creditedCount++;
      } catch (e: any) {
        console.warn('Referral reconcile credit warning:', e?.message || e);
      }
    }
    return creditedCount;
  }

  /**
   * Credits referral reward upon verified qualifying event (first deposit, purchase, or bet)
   */
  static async triggerQualifyingEvent(
    userId: string,
    action: string,
    module: string
  ): Promise<boolean> {
    await this.ensureSchema();
    // Check if user was referred and has a pending referral reward
    const pendingRef = await query(
      `SELECT * FROM core_referrals 
       WHERE referred_id = $1 AND status = 'pending' 
       ORDER BY created_at ASC LIMIT 1`,
      [userId]
    );

    if (pendingRef.rowCount === 0) {
      // Nothing pending, but make sure any historic uncredited reward is credited.
      await this.reconcileReferralRewards().catch(() => 0);
      return false;
    }

    const ref = pendingRef.rows[0];
    const configured = await this.getRewardAmount();
    const rewardAmount = configured > 0 ? configured : (Number(ref.reward_amount) || 50);
    const txRef = `tx_ref_rew_${ref.id}`;

    try {
      await WalletService.credit(
        ref.referrer_id,
        rewardAmount,
        'referral',
        'commission',
        `Referral Reward: New user completed ${action} in ${module}`,
        txRef,
        { referralId: ref.id, referredUserId: userId, action, module }
      );
    } catch (e: any) {
      console.warn('Referral qualifying credit warning:', e?.message || e);
      return false;
    }

    // Mark referral as credited
    await query(
      `UPDATE core_referrals 
       SET status = 'approved', qualifying_action = $1, reward_amount = $2, credited_at = CURRENT_TIMESTAMP 
       WHERE id = $3`,
      [action, rewardAmount, ref.id]
    );

    return true;
  }

  /**
   * Get referral performance statistics for a user
   */
  static async getStats(userId: string): Promise<any> {
    await this.ensureSchema();
    await this.reconcileReferralRewards(userId).catch(() => 0);
    const code = await this.getReferralCode(userId);
    const referrals = await query(
      `SELECT r.*, u.name as referred_name, u.email as referred_email 
       FROM core_referrals r 
       JOIN core_users u ON r.referred_id = u.id 
       WHERE r.referrer_id = $1 
       ORDER BY r.created_at DESC`,
      [userId]
    );

    const totalReferrals = referrals.rowCount;
    const approvedReferrals = referrals.rows.filter((r: any) => r.status === 'approved').length;
    const totalEarnings = referrals.rows
      .filter((r: any) => r.status === 'approved')
      .reduce((sum: number, r: any) => sum + Number(r.reward_amount || 0), 0);

    return {
      referral_code: code,
      referral_link: `https://benix.space/?ref=${code}`,
      total_referrals: totalReferrals,
      approved_referrals: approvedReferrals,
      total_earnings: totalEarnings,
      history: referrals.rows
    };
  }

  /**
   * Credits Affiliate Commission to Referrer when a purchase or unlock happens via shareable link
   * Earned money ALWAYS goes to real wallet balance (never to bonus wallet).
   */
  static async recordAffiliateSale(
    referrerCodeOrId: string,
    itemId: string,
    itemTitle: string,
    saleAmount: number,
    commissionRate: number = 0.10,
    module: string = 'marketplace',
    buyerUserId?: string
  ): Promise<{ success: boolean; commissionAmount: number; referrerId: string } | null> {
    if (!referrerCodeOrId) return null;
    await this.ensureSchema();

    // Locate referrer
    const cleanRef = String(referrerCodeOrId).trim();
    const refUser = await query(
      'SELECT id, name, email FROM core_users WHERE referral_code = $1 OR id = $1 LIMIT 1',
      [cleanRef]
    );

    if (refUser.rowCount === 0) return null;
    const referrer = refUser.rows[0];

    // Prevent self-commission
    if (buyerUserId && referrer.id === buyerUserId) return null;

    const commissionAmount = Math.max(100, Math.round(saleAmount * commissionRate));

    // Credit referrer's real wallet balance
    await WalletService.credit(
      referrer.id,
      commissionAmount,
      module,
      'affiliate_commission',
      `Affiliate Commission (${Math.round(commissionRate * 100)}%): Shared link sale for "${itemTitle}"`,
      `tx_aff_${Date.now()}_${itemId}`
    );

    // Record into core_referrals for auditing
    const refRecordId = 'ref-sale-' + crypto.randomUUID();
    await query(
      `INSERT INTO core_referrals 
       (id, referrer_id, referred_id, qualifying_action, reward_amount, status, credited_at)
       VALUES ($1, $2, $3, $4, $5, 'approved', CURRENT_TIMESTAMP)`,
      [
        refRecordId,
        referrer.id,
        buyerUserId || referrer.id,
        `sale_${module}_${itemId}`,
        commissionAmount
      ]
    ).catch(() => {});

    return {
      success: true,
      commissionAmount,
      referrerId: referrer.id
    };
  }
}
