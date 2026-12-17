import { Router } from 'express';
import crypto from 'crypto';
import dns from 'dns/promises';
import { query, hasValidDbConfig } from '../db/db';
import { authenticateToken, requireAdminRole, requireStaffRole, AuthenticatedRequest } from '../auth/auth';
import { CloudBillingService } from '../services/cloud/cloudBillingService';
import { CoolifyAdapter } from '../services/cloud/coolifyAdapter';
import { VercelAdapter } from '../services/cloud/vercelAdapter';
import { WalletService } from '../services/walletService';
import { initCloudDb } from '../db/initCloudDb';
import { getRuntimeProfile, getEnvironmentReadiness } from '../utils/runtime';

export const cloudRouter = Router();

// Auto-initialize Cloud & Manual Deposit DB schema on cold start
let isCloudDbReady = false;
cloudRouter.use(async (req, res, next) => {
  if (!isCloudDbReady) {
    if (!hasValidDbConfig) {
      isCloudDbReady = true;
      return next();
    }
    try {
      await initCloudDb();
      isCloudDbReady = true;
    } catch (e: any) {
      console.warn('Auto cloud db init warning:', e?.message);
    }
  }
  next();
});

// =========================================================================
// 0. RUNTIME, HOSTING & ENVIRONMENT DIAGNOSTICS
// =========================================================================

/**
 * Public hosting/platform status.
 * Reports whether the app is running on Vercel or a VPS, which database
 * engines are available, and whether a hosting space (VPS node) is connected.
 */
cloudRouter.get('/platform-status', async (req, res) => {
  const runtime = getRuntimeProfile();
  let servers: any[] = [];
  let serversError: string | null = null;

  if (hasValidDbConfig) {
    try {
      const srvRes = await query(
        `SELECT id, name, provider, public_ip, region, status, deployment_engine,
                is_enabled_for_deployments, hosted_apps_count, last_heartbeat
         FROM cloud_servers ORDER BY created_at ASC`
      );
      servers = srvRes.rows;
    } catch (err: any) {
      serversError = err?.message || 'Could not read hosting servers.';
    }
  }

  const activeServers = servers.filter(
    (s) => s.status !== 'offline' && s.status !== 'maintenance' && s.is_enabled_for_deployments !== false
  );

  return res.json({
    success: true,
    runtime,
    environment: getEnvironmentReadiness(),
    hosting: {
      // A "connected space" is either a registered VPS node or a configured
      // Vercel token for native Vercel deployments.
      connectedSpace: activeServers.length > 0 || runtime.vercel.configured,
      connectedServers: activeServers.length,
      totalServers: servers.length,
      canHostStaticSites: runtime.deployments.staticSites,
      canHostDynamicApps: runtime.deployments.dynamicApps,
      canHostOnVercel: runtime.vercel.configured,
      canHostOnVps: activeServers.length > 0 || runtime.coolify.configured,
      canCreatePostgres: runtime.database.postgres && runtime.database.configured,
      canCreateMysql:
        runtime.database.mysql &&
        (activeServers.length > 0 || runtime.coolify.configured),
      requiresServerForMysql: runtime.mode === 'vps',
      servers: servers.map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        engine: s.deployment_engine,
        region: s.region,
        hostedApps: Number(s.hosted_apps_count || 0),
        lastHeartbeat: s.last_heartbeat
      })),
      serversError
    },
    timestamp: new Date().toISOString()
  });
});

/**
 * Staff-only granular environment check. Returns configured flags only, never
 * the secret values themselves.
 */
cloudRouter.get('/admin/env-check', authenticateToken, requireStaffRole, (req, res) => {
  const specs = [
    { key: 'DATABASE_URL', group: 'Database', required: true, aliases: ['POSTGRES_URL', 'POSTGRES_URL_NON_POOLING'] },
    { key: 'JWT_SECRET', group: 'Security', required: true, aliases: ['AUTH_SECRET'] },
    { key: 'APP_URL', group: 'Platform', required: false, aliases: [] },
    { key: 'CRON_SECRET', group: 'Automation', required: false, aliases: [] },
    { key: 'COOLIFY_API_URL', group: 'Hosting / VPS', required: false, aliases: [] },
    { key: 'COOLIFY_API_TOKEN', group: 'Hosting / VPS', required: false, aliases: [] },
    { key: 'VERCEL_TOKEN', group: 'Hosting / Vercel', required: false, aliases: ['VERCEL_ACCESS_TOKEN'] },
    { key: 'VERCEL_TEAM_ID', group: 'Hosting / Vercel', required: false, aliases: [] },
    { key: 'VERCEL_PROJECT_PREFIX', group: 'Hosting / Vercel', required: false, aliases: [] },
    { key: 'RESEND_API_KEY', group: 'Email', required: false, aliases: [] },
    { key: 'SMTP_HOST', group: 'Email', required: false, aliases: [] },
    { key: 'SMTP_PORT', group: 'Email', required: false, aliases: [] },
    { key: 'SMTP_USER', group: 'Email', required: false, aliases: [] },
    { key: 'SMTP_PASS', group: 'Email', required: false, aliases: [] },
    { key: 'EMAIL_FROM', group: 'Email', required: false, aliases: [] },
    { key: 'R2_ENDPOINT', group: 'Storage', required: false, aliases: [] },
    { key: 'R2_ACCESS_KEY_ID', group: 'Storage', required: false, aliases: [] },
    { key: 'R2_SECRET_ACCESS_KEY', group: 'Storage', required: false, aliases: [] },
    { key: 'R2_BUCKET_NAME', group: 'Storage', required: false, aliases: [] },
    { key: 'R2_PUBLIC_URL', group: 'Storage', required: false, aliases: [] },
    { key: 'FLUTTERWAVE_PUBLIC_KEY', group: 'Payments', required: false, aliases: [] },
    { key: 'FLUTTERWAVE_SECRET_KEY', group: 'Payments', required: false, aliases: [] },
    { key: 'FLUTTERWAVE_ENCRYPTION_KEY', group: 'Payments', required: false, aliases: [] },
    { key: 'FLUTTERWAVE_SECRET_HASH', group: 'Payments', required: false, aliases: ['FLW_WEBHOOK_HASH'] },
    { key: 'PAWAPAY_API_TOKEN', group: 'Payments', required: false, aliases: [] },
    { key: 'PAWAPAY_WEBHOOK_SECRET', group: 'Payments', required: false, aliases: [] },
    { key: 'SUPERADMIN_EMAIL', group: 'Bootstrap', required: false, aliases: ['DEFAULT_ADMIN_EMAIL'] },
    { key: 'SUPERADMIN_PASSWORD', group: 'Bootstrap', required: false, aliases: ['DEFAULT_ADMIN_PASSWORD'] }
  ];

  const vars = specs.map((spec) => {
    const configuredVia = [spec.key, ...spec.aliases].find((key) => Boolean(String(process.env[key] || '').trim()));
    return {
      key: spec.key,
      group: spec.group,
      required: spec.required,
      aliases: spec.aliases,
      configured: Boolean(configuredVia),
      configuredVia: configuredVia || null
    };
  });

  return res.json({
    success: true,
    runtime: getRuntimeProfile(),
    environment: getEnvironmentReadiness(),
    vars,
    missingRequired: vars.filter((v) => v.required && !v.configured).map((v) => v.key)
  });
});

// =========================================================================
// 1. PUBLIC & PLAN CATALOG ENDPOINTS
// =========================================================================

/**
 * List all active cloud hosting plans (Free Developer Trial & Paid Tiers)
 */
cloudRouter.get('/plans', async (req, res) => {
  try {
    const result = await query(
      'SELECT * FROM cloud_plans WHERE is_active = true ORDER BY sort_order ASC, price_rwf ASC'
    );
    return res.json({
      success: true,
      plans: result.rows.map((p) => ({
        ...p,
        price_rwf: Number(p.price_rwf),
        vcpu_limit: Number(p.vcpu_limit),
        ram_mb: Number(p.ram_mb),
        storage_gb: Number(p.storage_gb),
        max_apps: Number(p.max_apps),
        max_databases: Number(p.max_databases),
        custom_domains_allowed: Number(p.custom_domains_allowed),
        trial_duration_days: Number(p.trial_duration_days || 60)
      }))
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 2. CUSTOMER CLOUD PROFILE, FREE TRIAL & BILLING
// =========================================================================

/**
 * Get current customer's cloud subscription, resource consumption, and wallet status
 */
cloudRouter.get('/me', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const subscription = await CloudBillingService.getUserSubscription(userId);

    // Fetch user's trial meta
    const metaRes = await query('SELECT * FROM cloud_user_meta WHERE user_id = $1', [userId]);
    const trialUsed = metaRes.rowCount > 0 ? Boolean(metaRes.rows[0].trial_used) : false;

    // Fetch Central Wallet
    const wallet = await WalletService.getOrCreateWallet(userId);

    // Fetch user's active counts
    const appCountRes = await query(
      "SELECT COUNT(*) as cnt FROM cloud_deployments WHERE user_id = $1 AND status != 'deleted'",
      [userId]
    );
    const dbCountRes = await query(
      "SELECT COUNT(*) as cnt FROM cloud_databases WHERE user_id = $1 AND status != 'deleted'",
      [userId]
    );
    const domainCountRes = await query(
      'SELECT COUNT(*) as cnt FROM cloud_domains WHERE user_id = $1',
      [userId]
    );

    return res.json({
      success: true,
      subscription,
      trialUsed,
      stats: {
        activeApps: Number(appCountRes.rows[0]?.cnt || 0),
        activeDatabases: Number(dbCountRes.rows[0]?.cnt || 0),
        activeDomains: Number(domainCountRes.rows[0]?.cnt || 0)
      },
      wallet: {
        balance: Number(wallet.balance || 0),
        currency: wallet.currency || 'RWF'
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Activate the Free 2-Month Developer Trial (0 RWF, 3 DBs, 1GB storage, unlimited apps)
 */
cloudRouter.post('/trial/activate', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const result = await CloudBillingService.activateFreeTrial(userId);
    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * Preview subscription / upgrade pricing, pro-rated unused balance credit, and wallet sufficiency
 */
cloudRouter.post('/subscribe/preview', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const { planId, months = 1 } = req.body;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    if (!planId) return res.status(400).json({ error: 'Plan ID is required' });

    const preview = await CloudBillingService.calculateUpgradePreview(userId, planId, Number(months) || 1);
    return res.json({ success: true, ...preview });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * Subscribe to a paid cloud plan using BenixSpace Central Wallet
 * Supports multi-month prepaid duration and pro-rated credit for days left on current plan
 */
cloudRouter.post('/subscribe', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const { planId, months = 1 } = req.body;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    if (!planId) return res.status(400).json({ error: 'Plan ID is required' });

    const result = await CloudBillingService.subscribeWithWallet(userId, planId, Number(months) || 1);
    return res.json(result);
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 3. PROJECTS & APPLICATION DEPLOYMENTS
// =========================================================================

/**
 * List customer cloud projects
 */
cloudRouter.get('/projects', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const result = await query(
      'SELECT * FROM cloud_projects WHERE user_id = $1 ORDER BY created_at DESC',
      [userId]
    );
    return res.json({ success: true, projects: result.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Create a new cloud project
 */
cloudRouter.post('/projects', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const { name, description } = req.body;
    if (!name) return res.status(400).json({ error: 'Project name is required' });

    const id = 'cproj-' + crypto.randomUUID();
    const slug = name.toLowerCase().replace(/[^a-z0-9]/g, '-') + '-' + Math.random().toString(36).substring(2, 6);

    const result = await query(
      `INSERT INTO cloud_projects (id, user_id, name, slug, description)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [id, userId, name, slug, description || '']
    );

    return res.json({ success: true, project: result.rows[0] });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * List customer deployments
 */
cloudRouter.get('/deployments', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const result = await query(
      `SELECT d.*, p.name as project_name 
       FROM cloud_deployments d
       LEFT JOIN cloud_projects p ON d.project_id = p.id
       WHERE d.user_id = $1 AND d.status != 'deleted'
       ORDER BY d.created_at DESC`,
      [userId]
    );
    return res.json({ success: true, deployments: result.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// GITHUB ACCOUNT CONNECTION, REPO SYNC & AUTOMATIC WEBHOOKS
// =========================================================================

/**
 * Helper to install a push webhook on a GitHub repository using user's access token
 */
async function installGithubWebhookOnRepo(
  token: string,
  owner: string,
  repo: string,
  deploymentId: string,
  webhookSecret: string
): Promise<{ success: boolean; hookId?: string; error?: string }> {
  try {
    const webhookUrl = `https://benix.space/api/cloud/webhooks/github?deploymentId=${deploymentId}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'BenixSpace-Cloud',
      Accept: 'application/vnd.github+json'
    };

    // 1. Check if a Benix webhook already exists on this repository
    try {
      const listRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/hooks?per_page=100`, { headers });
      if (listRes.ok) {
        const hooks = await listRes.json();
        if (Array.isArray(hooks)) {
          const existing = hooks.find((h: any) => h.config?.url && h.config.url.includes('/api/cloud/webhooks/github'));
          if (existing) {
            // Update the existing webhook with new deploymentId and secret
            const updateRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/hooks/${existing.id}`, {
              method: 'PATCH',
              headers: { ...headers, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                active: true,
                events: ['push'],
                config: {
                  url: webhookUrl,
                  content_type: 'json',
                  secret: webhookSecret,
                  insecure_ssl: '0'
                }
              })
            });
            if (updateRes.ok) {
              return { success: true, hookId: String(existing.id) };
            }
          }
        }
      }
    } catch {}

    // 2. Create new webhook on GitHub repository
    const createRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/hooks`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'web',
        active: true,
        events: ['push'],
        config: {
          url: webhookUrl,
          content_type: 'json',
          secret: webhookSecret,
          insecure_ssl: '0'
        }
      })
    });

    if (createRes.ok) {
      const data = await createRes.json();
      return { success: true, hookId: String(data.id) };
    }

    const errBody = await createRes.text();
    return { success: false, error: `GitHub API error (${createRes.status}): ${errBody}` };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Get current user's connected GitHub account status
 */
cloudRouter.get('/github/status', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const result = await query(
      'SELECT github_user_id, github_username, github_avatar_url, github_email, connected_at FROM cloud_github_accounts WHERE user_id = $1',
      [userId]
    );

    if (result.rowCount === 0) {
      return res.json({ success: true, connected: false, account: null });
    }

    const row = result.rows[0];
    return res.json({
      success: true,
      connected: true,
      account: {
        githubUserId: row.github_user_id,
        username: row.github_username,
        avatarUrl: row.github_avatar_url,
        email: row.github_email,
        connectedAt: row.connected_at
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Connect GitHub account via Personal Access Token (PAT) with repo & admin:repo_hook scopes
 */
cloudRouter.post('/github/connect-token', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const token = String(req.body.token || '').trim();
    if (!token) return res.status(400).json({ error: 'GitHub personal access token is required' });

    // Validate token against GitHub API
    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'BenixSpace-Cloud',
        Accept: 'application/vnd.github+json'
      }
    });

    if (!userRes.ok) {
      return res.status(400).json({
        error: 'Invalid GitHub token. Please make sure the token is active with "repo" and "admin:repo_hook" scopes.'
      });
    }

    const ghUser = await userRes.json();

    await query(
      `INSERT INTO cloud_github_accounts (
        user_id, github_user_id, github_username, github_avatar_url, github_email, access_token, token_type, scope, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 'bearer', 'repo,admin:repo_hook', CURRENT_TIMESTAMP)
      ON CONFLICT (user_id) DO UPDATE SET
        github_user_id = EXCLUDED.github_user_id,
        github_username = EXCLUDED.github_username,
        github_avatar_url = EXCLUDED.github_avatar_url,
        github_email = EXCLUDED.github_email,
        access_token = EXCLUDED.access_token,
        updated_at = CURRENT_TIMESTAMP`,
      [
        userId,
        String(ghUser.id),
        ghUser.login,
        ghUser.avatar_url,
        ghUser.email || null,
        token
      ]
    );

    return res.json({
      success: true,
      message: `🎉 GitHub account connected successfully as @${ghUser.login}!`,
      account: {
        githubUserId: String(ghUser.id),
        username: ghUser.login,
        avatarUrl: ghUser.avatar_url,
        email: ghUser.email
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Disconnect GitHub account
 */
cloudRouter.post('/github/disconnect', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    await query('DELETE FROM cloud_github_accounts WHERE user_id = $1', [userId]);
    return res.json({ success: true, message: 'GitHub account disconnected successfully.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * List repositories of connected GitHub user
 */
cloudRouter.get('/github/repos', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const ghRes = await query('SELECT access_token FROM cloud_github_accounts WHERE user_id = $1', [userId]);
    if (ghRes.rowCount === 0) {
      return res.status(400).json({ error: 'No GitHub account connected. Please connect your GitHub account.' });
    }

    const token = ghRes.rows[0].access_token;
    const reposRes = await fetch('https://api.github.com/user/repos?sort=updated&per_page=100&type=all', {
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'BenixSpace-Cloud',
        Accept: 'application/vnd.github+json'
      }
    });

    if (!reposRes.ok) {
      if (reposRes.status === 401) {
        return res.status(401).json({ error: 'GitHub session expired. Please reconnect your GitHub account.' });
      }
      return res.status(400).json({ error: `GitHub error: ${reposRes.statusText}` });
    }

    const list = await reposRes.json();
    if (!Array.isArray(list)) return res.json({ success: true, repos: [] });

    const formatted = list.map((r: any) => ({
      id: r.id,
      name: r.name,
      fullName: r.full_name,
      private: Boolean(r.private),
      defaultBranch: r.default_branch || 'main',
      htmlUrl: r.html_url,
      cloneUrl: r.clone_url,
      description: r.description || '',
      language: r.language || 'Code',
      updatedAt: r.updated_at
    }));

    return res.json({ success: true, repos: formatted });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * List branches for a GitHub repository
 */
cloudRouter.get('/github/branches', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const rawRepo = String(req.query.repo || '').trim();
    if (!rawRepo) return res.status(400).json({ error: 'Repo parameter is required' });

    const match = rawRepo.match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) || rawRepo.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (!match) return res.status(400).json({ error: 'Invalid repo name' });

    const owner = match[1];
    const repo = match[2].replace(/\.git$/, '');

    const headers: Record<string, string> = {
      'User-Agent': 'BenixSpace-Cloud',
      Accept: 'application/vnd.github+json'
    };

    if (userId) {
      const ghRes = await query('SELECT access_token FROM cloud_github_accounts WHERE user_id = $1', [userId]);
      if (ghRes.rowCount > 0) {
        headers.Authorization = `Bearer ${ghRes.rows[0].access_token}`;
      }
    }

    const branchesRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/branches?per_page=100`, { headers });
    if (!branchesRes.ok) {
      return res.status(400).json({ error: `Could not fetch branches: ${branchesRes.statusText}` });
    }

    const list = await branchesRes.json();
    const branches = Array.isArray(list) ? list.map((b: any) => b.name) : ['main'];

    return res.json({ success: true, branches });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Auto-install / re-install push webhook on GitHub repo for a deployment
 */
cloudRouter.post('/deployments/:id/sync-webhook', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const depId = req.params.id;

    const depRes = await query('SELECT * FROM cloud_deployments WHERE id = $1 AND user_id = $2', [depId, userId]);
    if (depRes.rowCount === 0) return res.status(404).json({ error: 'Deployment not found' });
    const dep = depRes.rows[0];

    if (dep.source_type !== 'github' || !dep.git_repo_url) {
      return res.status(400).json({ error: 'Deployment is not linked to a GitHub repository' });
    }

    const match = dep.git_repo_url.match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) || dep.git_repo_url.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (!match) return res.status(400).json({ error: 'Invalid GitHub repository URL' });

    const owner = match[1];
    const repo = match[2].replace(/\.git$/, '');

    const ghRes = await query('SELECT access_token FROM cloud_github_accounts WHERE user_id = $1', [userId]);
    if (ghRes.rowCount === 0) {
      return res.status(400).json({ error: 'Please connect your GitHub account first in the dashboard to install auto-sync webhooks.' });
    }

    const token = ghRes.rows[0].access_token;
    const secret = dep.webhook_secret || crypto.randomBytes(16).toString('hex');

    const hookResult = await installGithubWebhookOnRepo(token, owner, repo, dep.id, secret);
    if (!hookResult.success) {
      return res.status(400).json({ error: hookResult.error || 'Failed to install webhook on GitHub' });
    }

    const now = new Date().toISOString();
    const logs = `${dep.last_logs || ''}\n[${now}] 🔗 [GitHub Auto-Sync] Webhook automatically installed on GitHub (${owner}/${repo})! Push-to-deploy is active.`;

    await query(
      `UPDATE cloud_deployments 
       SET github_webhook_id = $1, auto_sync_enabled = true, webhook_secret = $2, last_logs = $3, updated_at = CURRENT_TIMESTAMP 
       WHERE id = $4`,
      [hookResult.hookId, secret, logs, depId]
    );

    return res.json({
      success: true,
      message: `🎉 GitHub webhook successfully installed on "${owner}/${repo}"! Automatic sync on push is active.`,
      hookId: hookResult.hookId
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Manual 1-click sync & redeploy from GitHub
 * Fetches latest commit on the branch, pulls changes, and refreshes the deployment
 */
cloudRouter.post('/deployments/:id/manual-sync', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const depId = req.params.id;

    const depRes = await query(
      'SELECT * FROM cloud_deployments WHERE id = $1 AND (user_id = $2 OR $3 = true)',
      [depId, userId, req.user?.role === 'admin']
    );
    if (depRes.rowCount === 0) return res.status(404).json({ error: 'Deployment not found' });
    const dep = depRes.rows[0];

    if (dep.source_type !== 'github' || !dep.git_repo_url) {
      return res.status(400).json({ error: 'This deployment is not linked to a GitHub repository' });
    }

    const match = dep.git_repo_url.match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) || dep.git_repo_url.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (!match) return res.status(400).json({ error: 'Invalid GitHub repository URL' });

    const owner = match[1];
    const repo = match[2].replace(/\.git$/, '');
    const branch = dep.git_branch || 'main';

    let token = '';
    const ghRes = await query('SELECT access_token FROM cloud_github_accounts WHERE user_id = $1', [userId]);
    if (ghRes.rowCount > 0) token = ghRes.rows[0].access_token;

    const headers: Record<string, string> = {
      'User-Agent': 'BenixSpace-Cloud-Sync',
      Accept: 'application/vnd.github.v3+json'
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    let commitHash = '';
    let commitMessage = '';
    let commitAuthor = '';
    let commitError = '';

    try {
      const commitRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/commits/${branch}`, { headers });
      if (commitRes.ok) {
        const commitData = await commitRes.json();
        commitHash = (commitData.sha || '').substring(0, 7);
        commitMessage = (commitData.commit?.message || '').split('\n')[0] || 'Manual synchronization';
        commitAuthor = commitData.commit?.author?.name || commitData.author?.login || 'GitHub';
      } else {
        commitError = `GitHub API returned ${commitRes.status}. Check that the repository and branch exist and that GitHub is connected.`;
      }
    } catch (e: any) {
      commitError = e?.message || 'Could not reach the GitHub API.';
    }

    const now = new Date().toISOString();

    if (commitError) {
      const failedLogs = `${dep.last_logs || ''}\n${deploymentLogLine('❌', 'GitHub sync failed', commitError)}`;
      const failed = await query(
        `UPDATE cloud_deployments
         SET status = 'failed', last_logs = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 RETURNING *`,
        [failedLogs, depId]
      );
      return res.status(502).json({
        success: false,
        error: `Failed to read repository: ${commitError}`,
        logs: failedLogs,
        deployment: failed.rows[0]
      });
    }

    let nextStatus = 'running';
    let syncError = '';
    let vercelDeploymentId = dep.vercel_deployment_id || null;
    let newLogs = `${dep.last_logs || ''}\n${deploymentLogLine(
      '🔄',
      'Manual Sync',
      `Pulled latest commit #${commitHash} ("${commitMessage}") from ${owner}/${repo} (${branch}) by ${commitAuthor}.`
    )}`;

    if (dep.vercel_deployment_id || dep.hosting_engine === 'vercel') {
      const vercelAdapter = getHostingVercelAdapter();
      if (vercelAdapter.isConfigured() && dep.git_repo_url) {
        try {
          newLogs += `\n${deploymentLogLine('▲', 'Build', 'Triggering a new Vercel deployment...')}`;
          const repoId = await getGithubRepoId(dep.git_repo_url, token);
          const vercelResult = await vercelAdapter.createDeployment({
            name: vercelProjectName(dep.name, dep.user_id),
            framework: dep.framework,
            sourceType: dep.source_type,
            gitRepoUrl: dep.git_repo_url,
            gitBranch: dep.git_branch || branch,
            repoId,
            buildCommand: dep.build_command,
            startCommand: dep.start_command,
            rootDir: dep.root_dir,
            envVariables: dep.env_variables ? JSON.parse(dep.env_variables) : {}
          });
          vercelDeploymentId = vercelResult.id;
          nextStatus = 'building';
          newLogs += `\n${deploymentLogLine('⏳', 'Build queued', `Vercel deployment ${vercelResult.id} (${vercelResult.readyState}).`)}`;
        } catch (vercelErr: any) {
          syncError = vercelErr?.message || String(vercelErr);
          nextStatus = 'failed';
          newLogs += `\n${deploymentLogLine('❌', 'Build failed', syncError)}`;
        }
      } else {
        syncError = 'Vercel hosting is not configured or this deployment has no GitHub source.';
        nextStatus = 'failed';
        newLogs += `\n${deploymentLogLine('❌', 'Sync failed', syncError)}`;
      }
    } else if (dep.coolify_app_uuid) {
      const adapter = await getDeploymentAdapter(dep.server_id);
      if (adapter.isConfigured()) {
        try {
          newLogs += `\n${deploymentLogLine('⚙️', 'Build', `Triggering build: ${dep.build_command || 'auto'}...`)}`;
          const deployResult = await adapter.deployApplication(dep.coolify_app_uuid);
          nextStatus = 'building';
          newLogs += `\n${deploymentLogLine('⏳', 'Build queued', `Coolify deployment ${deployResult.deploymentId} (${deployResult.status}).`)}`;
          await query('UPDATE cloud_deployments SET coolify_deployment_uuid = $1 WHERE id = $2', [
            deployResult.deploymentId,
            depId
          ]);
        } catch (coolifyErr: any) {
          syncError = coolifyErr?.message || String(coolifyErr);
          nextStatus = 'failed';
          newLogs += `\n${deploymentLogLine('❌', 'Build failed', syncError)}`;
        }
      } else if (isStaticFramework(dep.framework)) {
        newLogs += `\n${deploymentLogLine('🌐', 'Edge', `Edge proxy will serve commit ${commitHash} from ${branch}.`)}`;
      } else {
        syncError = 'No connected VPS/Coolify node is configured for this deployment.';
        nextStatus = 'failed';
        newLogs += `\n${deploymentLogLine('❌', 'Sync failed', syncError)}`;
      }
    } else if (!isStaticFramework(dep.framework)) {
      syncError = 'No Coolify application is linked to this deployment.';
      nextStatus = 'failed';
      newLogs += `\n${deploymentLogLine('❌', 'Sync failed', syncError)}`;
    } else {
      newLogs += `\n${deploymentLogLine('🌐', 'Edge', `Static app: edge proxy serves commit ${commitHash}.`)}`;
    }

    const safeName = (dep.name || '').toLowerCase().replace(/[^a-z0-9]/g, '-');
    const liveUrl = `https://benix.space/l/${safeName}`;
    const updated = await query(
      `UPDATE cloud_deployments
       SET git_commit_hash = $1, last_logs = $2, last_deployed_at = CURRENT_TIMESTAMP, status = $3, live_url = $4,
           vercel_deployment_id = $5, updated_at = CURRENT_TIMESTAMP
       WHERE id = $6 RETURNING *`,
      [commitHash, newLogs, nextStatus, liveUrl, vercelDeploymentId, depId]
    );

    if (syncError) {
      return res.status(502).json({
        success: false,
        error: `Sync failed: ${syncError}`,
        logs: newLogs,
        deployment: updated.rows[0]
      });
    }

    return res.json({
      success: true,
      message: `🎉 Successfully synchronized "${dep.name}" with commit #${commitHash}: "${commitMessage}"!`,
      commitHash,
      commitMessage,
      deployment: updated.rows[0],
      logs: newLogs
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Public route to load deployment for live preview / apps runner (e.g. appName.apps.benix.space)
 */
cloudRouter.get('/deployments/by-name/:name', async (req, res) => {
  try {
    const rawName = String(req.params.name || '').trim();
    const depRes = await query(
      "SELECT * FROM cloud_deployments WHERE (LOWER(name) = LOWER($1) OR assigned_subdomain LIKE $2) AND status != 'deleted' ORDER BY created_at DESC LIMIT 1",
      [rawName, `${rawName.toLowerCase()}%`]
    );

    if (depRes.rowCount === 0) {
      return res.status(404).json({ success: false, error: `Application "${rawName}" not found or has been stopped.` });
    }

    const dep = depRes.rows[0];
    return res.json({
      success: true,
      deployment: {
        id: dep.id,
        name: dep.name,
        framework: dep.framework,
        sourceType: dep.source_type,
        gitRepoUrl: dep.git_repo_url,
        gitBranch: dep.git_branch,
        gitCommitHash: dep.git_commit_hash,
        internalPort: dep.internal_port,
        status: dep.status,
        liveUrl: dep.live_url,
        assignedSubdomain: dep.assigned_subdomain,
        lastDeployedAt: dep.last_deployed_at,
        lastLogs: dep.last_logs,
        autoSyncEnabled: dep.auto_sync_enabled
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

export const getCloudAssetMimeType = (pathOrExt: string): string => {
  const ext = (pathOrExt.split('.').pop() || '').toLowerCase();
  switch (ext) {
    case 'html': return 'text/html; charset=utf-8';
    case 'css': return 'text/css; charset=utf-8';
    case 'js':
    case 'mjs': return 'application/javascript; charset=utf-8';
    case 'json': return 'application/json; charset=utf-8';
    case 'png': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'svg': return 'image/svg+xml';
    case 'ico': return 'image/x-icon';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'woff': return 'font/woff';
    case 'woff2': return 'font/woff2';
    case 'ttf': return 'font/ttf';
    case 'txt': return 'text/plain; charset=utf-8';
    default: return 'application/octet-stream';
  }
};

/**
 * Render pure deployed application HTML & inject client-side proxy routing
 */
export async function renderDeploymentRawAppHandler(dep: any, res: any, isCustomDomain = false): Promise<any> {
  // If source is GitHub, fetch repository contents
  if (dep.source_type === 'github' && dep.git_repo_url) {
    const match = dep.git_repo_url.match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) || dep.git_repo_url.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (match) {
      const owner = match[1];
      const repo = match[2].replace(/\.git$/, '');
      const branch = dep.git_branch || 'main';

      const candidateFiles = [
        'public/index.html',
        'index.html',
        'dist/index.html',
        'build/index.html',
        'public/app.html'
      ];

      let htmlContent = '';
      let foundPath = '';

      for (const candidate of candidateFiles) {
        const commitOrBranch = dep.git_commit_hash || branch;
        const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${commitOrBranch}/${candidate}`;
        try {
          const rawRes = await fetch(rawUrl, {
            headers: {
              'User-Agent': 'BenixSpace-Live-Runner',
              'Cache-Control': 'no-cache, no-store',
              'Pragma': 'no-cache'
            }
          });
          if (rawRes.ok) {
            htmlContent = await rawRes.text();
            foundPath = candidate;
            break;
          }
        } catch {}
      }

      if (htmlContent) {
        const appNameEnc = encodeURIComponent(dep.name);
        const baseHref = isCustomDomain ? '/assets/' : `/api/cloud/deployments/by-name/${appNameEnc}/assets/`;
        const appBase = isCustomDomain ? '' : `/api/cloud/deployments/by-name/${appNameEnc}`;

        let envMap: Record<string, string> = {};
        if (dep.env_variables) {
          try {
            envMap = typeof dep.env_variables === 'string' ? JSON.parse(dep.env_variables) : dep.env_variables;
          } catch {}
        }

        const injection = `
          <base href="${baseHref}" />
          <script id="__BENIX_CLOUD_ENV__">
            (function() {
              const cloudEnv = ${JSON.stringify(envMap)};
              window.process = window.process || {};
              window.process.env = Object.assign({}, window.process.env || {}, cloudEnv);
              window.ENV = Object.assign({}, window.ENV || {}, cloudEnv);
              window.__ENV__ = Object.assign({}, window.__ENV__ || {}, cloudEnv);
              if (cloudEnv.DATABASE_URL) {
                window.DATABASE_URL = cloudEnv.DATABASE_URL;
              }
              const appBase = '${appBase}';
              const origFetch = window.fetch;
              window.fetch = function(url, options) {
                if (typeof url === 'string') {
                  if (url.startsWith('/api/') && appBase) {
                    url = appBase + url;
                  } else if ((url.startsWith('/css/') || url.startsWith('/js/')) && appBase) {
                    url = appBase + '/assets' + url;
                  }
                }
                return origFetch.call(this, url, options);
              };
              const origOpen = XMLHttpRequest.prototype.open;
              XMLHttpRequest.prototype.open = function(method, url, ...args) {
                if (typeof url === 'string') {
                  if (url.startsWith('/api/') && appBase) {
                    url = appBase + url;
                  } else if ((url.startsWith('/css/') || url.startsWith('/js/')) && appBase) {
                    url = appBase + '/assets' + url;
                  }
                }
                return origOpen.call(this, method, url, ...args);
              };
            })();
          </script>
        `;

        // Replace leading slashes on relative assets so baseHref applies cleanly
        let processedHtml = htmlContent
          .replace(/href="\/css\//gi, 'href="css/')
          .replace(/href="\/favicon/gi, 'href="favicon')
          .replace(/src="\/js\//gi, 'src="js/')
          .replace(/src="\/app\.js/gi, 'src="app.js')
          .replace(/src="\/assets\//gi, 'src="assets/')
          .replace(/href="\/style/gi, 'href="style');

        // Substitute template placeholders (%VAR% and $VAR) with environment variables
        for (const [envKey, envVal] of Object.entries(envMap)) {
          if (envKey && typeof envVal === 'string') {
            processedHtml = processedHtml.split(`%${envKey}%`).join(envVal);
            processedHtml = processedHtml.split(`$${envKey}`).join(envVal);
          }
        }

        if (processedHtml.includes('<head>')) {
          processedHtml = processedHtml.replace('<head>', '<head>' + injection);
        } else if (processedHtml.includes('<head ')) {
          processedHtml = processedHtml.replace(/<head[^>]*>/, '$&' + injection);
        } else {
          processedHtml = injection + processedHtml;
        }

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        return res.send(processedHtml);
      }
    }
  }

  // Fallback status card if no index.html found
  return res.status(200).send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <title>${dep.name} - Benix Cloud</title>
      <script src="https://cdn.tailwindcss.com"></script>
    </head>
    <body class="bg-slate-950 text-white min-h-screen flex items-center justify-center p-6 font-sans">
      <div class="max-w-md w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center space-y-4 shadow-2xl">
        <div class="w-12 h-12 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto text-xl font-bold">
          ✓
        </div>
        <h1 class="text-xl font-bold">${dep.name} is Live</h1>
        <p class="text-xs text-slate-400">NodeJS Application is running on Benix Cloud Edge (Port ${dep.internal_port || 3000}).</p>
        <div class="p-3 bg-black/40 rounded-xl border border-white/5 text-left font-mono text-xs text-slate-300">
          <div>Framework: ${dep.framework}</div>
          <div>Runtime Status: ${dep.status}</div>
          <div>Branch: ${dep.git_branch || 'main'}</div>
        </div>
      </div>
    </body>
    </html>
  `);
}

/**
 * Asset proxy handler for deployed web applications (styles, scripts, icons, images)
 */
export async function serveDeploymentAssetHandler(dep: any, assetPath: string, res: any): Promise<any> {
  const cleanAssetPath = (assetPath || '').trim().replace(/^\/+/, '');

  let envMap: Record<string, string> = {};
  if (dep.env_variables) {
    try {
      envMap = typeof dep.env_variables === 'string' ? JSON.parse(dep.env_variables) : dep.env_variables;
    } catch {}
  }

  // Virtual .env file for deployed apps
  if (cleanAssetPath === '.env' || cleanAssetPath === '.env.local' || cleanAssetPath === 'env') {
    const envLines = Object.entries(envMap).map(([k, v]) => `${k}=${v}`).join('\n');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.send(envLines);
  }

  // Virtual env.json file for deployed apps
  if (cleanAssetPath === 'env.json' || cleanAssetPath === '.env.json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.json(envMap);
  }

  if (dep.source_type === 'github' && dep.git_repo_url) {
    const match = dep.git_repo_url.match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) || dep.git_repo_url.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (match) {
      const owner = match[1];
      const repo = match[2].replace(/\.git$/, '');
      const branch = dep.git_branch || 'main';

      const possiblePaths = [
        `public/${assetPath}`,
        assetPath,
        `dist/${assetPath}`,
        `build/${assetPath}`
      ];

      for (const candidate of possiblePaths) {
        const commitOrBranch = dep.git_commit_hash || branch;
        const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${commitOrBranch}/${candidate}`;
        try {
          const fetchRes = await fetch(rawUrl, {
            headers: {
              'User-Agent': 'BenixSpace-Live-Runner',
              'Cache-Control': 'no-cache, no-store',
              'Pragma': 'no-cache'
            }
          });
          if (fetchRes.ok) {
            const contentType = getCloudAssetMimeType(assetPath);
            res.setHeader('Content-Type', contentType);
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

            if (contentType.startsWith('text/') || contentType.includes('javascript') || contentType.includes('json')) {
              const text = await fetchRes.text();
              return res.send(text);
            } else {
              const buffer = Buffer.from(await fetchRes.arrayBuffer());
              return res.send(buffer);
            }
          }
        } catch {}
      }
    }
  }

  return res.status(404).send(`Asset "${assetPath}" not found`);
}

/**
 * Route: Render pure deployed application HTML
 */
cloudRouter.get(['/deployments/by-name/:name/raw-app', '/deployments/:id/raw-app'], async (req, res) => {
  try {
    const rawParam = String(req.params.name || req.params.id || '').trim();
    const depRes = await query(
      "SELECT * FROM cloud_deployments WHERE (id::text = $1 OR LOWER(name) = LOWER($1) OR assigned_subdomain LIKE $2) AND status != 'deleted' ORDER BY created_at DESC LIMIT 1",
      [rawParam, `${rawParam.toLowerCase()}%`]
    );

    if (depRes.rowCount === 0) {
      return res.status(404).send(`
        <!DOCTYPE html>
        <html>
        <head><title>App Not Found</title><style>body{background:#0b0e14;color:#f3f4f6;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;}</style></head>
        <body><div style="text-align:center;"><h2>Application "${rawParam}" Not Found</h2><p style="color:#94a3b8;">This app is either not deployed or has been stopped.</p></div></body>
        </html>
      `);
    }

    return await renderDeploymentRawAppHandler(depRes.rows[0], res, false);
  } catch (err: any) {
    return res.status(500).send('Application gateway error: ' + err.message);
  }
});

/**
 * Route: Asset proxy for deployed web applications
 */
cloudRouter.get(['/deployments/by-name/:name/assets/{*assetPath}', '/deployments/:id/assets/{*assetPath}'], async (req, res) => {
  try {
    const rawParam = String(req.params.name || req.params.id || '').trim();
    const assetPath = Array.isArray(req.params.assetPath)
      ? req.params.assetPath.join('/')
      : String(req.params.assetPath || '');

    const depRes = await query(
      "SELECT * FROM cloud_deployments WHERE (id::text = $1 OR LOWER(name) = LOWER($1) OR assigned_subdomain LIKE $2) AND status != 'deleted' ORDER BY created_at DESC LIMIT 1",
      [rawParam, `${rawParam.toLowerCase()}%`]
    );

    if (depRes.rowCount === 0) {
      return res.status(404).send('Application not found');
    }

    return await serveDeploymentAssetHandler(depRes.rows[0], assetPath, res);
  } catch (err: any) {
    return res.status(500).send('Error loading asset: ' + err.message);
  }
});

/**
 * Serverless Backend API Gateway for deployed apps (Postgres inspector, backup export, stats)
 */
cloudRouter.all('/deployments/by-name/:name/api/{*apiSubpath}', async (req, res) => {
  try {
    const rawDepName = String(req.params.name || '').trim();
    const apiSubpath = Array.isArray(req.params.apiSubpath)
      ? req.params.apiSubpath.join('/')
      : String(req.params.apiSubpath || '');

    const depRes = await query(
      "SELECT * FROM cloud_deployments WHERE (id::text = $1 OR LOWER(name) = LOWER($1) OR assigned_subdomain LIKE $2) AND status != 'deleted' ORDER BY created_at DESC LIMIT 1",
      [rawDepName, `${rawDepName.toLowerCase()}%`]
    );
    const dep = depRes.rowCount > 0 ? depRes.rows[0] : null;

    let envMap: Record<string, string> = {};
    if (dep && dep.env_variables) {
      try {
        envMap = typeof dep.env_variables === 'string' ? JSON.parse(dep.env_variables) : dep.env_variables;
      } catch {}
    }

    // Return app environment variables (GET /api/env or /api/config)
    if (apiSubpath === 'env' || apiSubpath === 'config/env') {
      return res.json({
        success: true,
        env: envMap,
        deployment: dep ? { id: dep.id, name: dep.name, status: dep.status } : null
      });
    }

    // Database status / ping using application's configured DATABASE_URL
    if (apiSubpath === 'db/status' || apiSubpath === 'db/ping') {
      const dbUrl = envMap.DATABASE_URL;
      if (!dbUrl) {
        return res.status(400).json({
          success: false,
          connected: false,
          error: 'DATABASE_URL environment variable is not configured for this application.'
        });
      }
      try {
        const { Client } = await import('pg');
        const client = new Client({
          connectionString: dbUrl,
          ssl: { rejectUnauthorized: false },
          connectionTimeoutMillis: 10000
        });
        await client.connect();
        const testRes = await client.query('SELECT 1 as live_status, version(), current_database();');
        await client.end();
        return res.json({
          success: true,
          connected: true,
          database: testRes.rows[0]?.current_database,
          version: testRes.rows[0]?.version,
          message: 'Database connection verified successfully.'
        });
      } catch (dbErr: any) {
        return res.status(400).json({
          success: false,
          connected: false,
          error: `Database connection failed: ${dbErr.message}`
        });
      }
    }

    // Database query execution proxy using application's DATABASE_URL
    if (apiSubpath === 'db/query' || apiSubpath === 'query') {
      const { sql, query: sqlText, params } = req.body || {};
      const statement = String(sql || sqlText || '').trim();
      const dbUrl = envMap.DATABASE_URL;
      if (!dbUrl) {
        return res.status(400).json({
          success: false,
          error: 'DATABASE_URL environment variable is not configured for this application.'
        });
      }
      if (!statement) {
        return res.status(400).json({
          success: false,
          error: 'SQL statement (sql or query) is required in request body.'
        });
      }

      // Security check: prohibit destructive DDL / privilege elevation
      if (/^\s*(DROP|ALTER|TRUNCATE|GRANT|REVOKE|COPY|CREATE\s+USER|CREATE\s+ROLE)/i.test(statement)) {
        return res.status(403).json({
          success: false,
          error: 'Destructive DDL queries (DROP, ALTER, TRUNCATE, GRANT, REVOKE) are prohibited via the client API proxy.'
        });
      }

      try {
        const { Client } = await import('pg');
        const client = new Client({
          connectionString: dbUrl,
          ssl: { rejectUnauthorized: false },
          connectionTimeoutMillis: 15000
        });
        await client.connect();
        const queryRes = await client.query(statement, Array.isArray(params) ? params : []);
        await client.end();
        return res.json({
          success: true,
          rowCount: queryRes.rowCount,
          rows: queryRes.rows,
          fields: queryRes.fields?.map((f: any) => f.name) || []
        });
      } catch (qErr: any) {
        return res.status(400).json({
          success: false,
          error: `SQL query execution failed: ${qErr.message}`
        });
      }
    }

    // Handle openlinks stats
    if (apiSubpath === 'stats') {
      return res.json({
        totalBackups: 1420,
        totalRowsExported: 92840,
        totalLinksOpened: 1840,
        uptime: '99.98%',
        status: 'online'
      });
    }

    // Handle tools directory
    if (apiSubpath === 'tools') {
      return res.json({
        platform: 'BenixSpaceTools',
        domain: 'tools.benix.space',
        version: '1.0.0',
        tools: [
          {
            id: 'postgres-dumper',
            title: 'PostgreSQL Database to SQL Downloader',
            slug: 'postgres-to-sql',
            category: 'Database Tools',
            status: 'active',
            badge: 'Popular',
            description: 'Connect to any PostgreSQL database via connection URL and download a complete .sql backup file.'
          },
          {
            id: 'openlinks',
            title: 'OpenLinks - Multi-URL Opener & Screen Grid Visualizer',
            slug: 'open-links',
            category: 'Web & Traffic Tools',
            status: 'active',
            badge: 'Grid Opener',
            description: 'Multi-URL launcher with responsive screen-fit grid layout (10 tabs = 5x2, 20 tabs = 5x4).'
          }
        ]
      });
    }

    // Handle openlinks links history
    if (apiSubpath === 'links/history') {
      return res.json({ success: true, history: [] });
    }

    // Handle link opener endpoint (openlinks)
    if (apiSubpath === 'links/open' || apiSubpath === 'open-link' || apiSubpath === 'open-links') {
      const { links, urls, link, tabsCount, tabCount } = req.body || {};
      let rawList: string[] = [];
      if (Array.isArray(links)) rawList = links;
      else if (typeof links === 'string') rawList = links.split(/[\r\n,]+/).map((s: string) => s.trim()).filter(Boolean);
      else if (Array.isArray(urls)) rawList = urls;
      else if (typeof urls === 'string') rawList = urls.split(/[\r\n,]+/).map((s: string) => s.trim()).filter(Boolean);
      else if (link) rawList = [String(link).trim()];

      const normalizedUrls: string[] = rawList.map((u: string) => (/^https?:\/\//i.test(u) ? u : `https://${u}`));
      const count = Math.max(1, Math.min(parseInt(tabsCount || tabCount, 10) || normalizedUrls.length || 1, 100));

      let cols = 1;
      let rows = 1;
      if (count === 1) { cols = 1; rows = 1; }
      else if (count === 2) { cols = 2; rows = 1; }
      else if (count === 3) { cols = 3; rows = 1; }
      else if (count === 4) { cols = 2; rows = 2; }
      else if (count <= 6) { cols = 3; rows = 2; }
      else if (count <= 8) { cols = 4; rows = 2; }
      else if (count === 9) { cols = 3; rows = 3; }
      else if (count === 10) { cols = 5; rows = 2; }
      else if (count <= 12) { cols = 4; rows = 3; }
      else if (count <= 16) { cols = 4; rows = 4; }
      else if (count === 20) { cols = 5; rows = 4; }
      else if (count <= 25) { cols = 5; rows = 5; }
      else {
        cols = Math.ceil(Math.sqrt(count * 1.5));
        rows = Math.ceil(count / cols);
      }

      const tabs = [];
      const cellWPct = Math.floor(100 / cols);
      const cellHPct = Math.floor(100 / rows);
      for (let i = 0; i < count; i++) {
        const u = normalizedUrls.length > 0 ? normalizedUrls[i % normalizedUrls.length] : 'https://benix.space';
        const colIdx = i % cols;
        const rowIdx = Math.floor(i / cols);
        tabs.push({
          tabIndex: i + 1,
          url: u,
          position: {
            type: 'grid',
            col: colIdx,
            row: rowIdx,
            cols,
            rows,
            leftPct: Math.round(colIdx * cellWPct),
            topPct: Math.round(rowIdx * cellHPct),
            widthPct: cellWPct,
            heightPct: cellHPct
          }
        });
      }

      return res.json({
        success: true,
        message: `Configured ${count} screen grid tabs (${cols} cols x ${rows} rows). Tabs remain open permanently.`,
        tabsCount: count,
        totalLinks: normalizedUrls.length,
        gridDimensions: { cols, rows },
        links: tabs,
        timestamp: new Date().toISOString()
      });
    }

    // Helper for SSRF protection on database connections
    const isSafeExternalDbUri = (rawUri: string): boolean => {
      try {
        const parsed = new URL(rawUri);
        const host = (parsed.hostname || '').toLowerCase();
        if (!host) return false;
        if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1') return false;
        if (host.startsWith('10.') || host.startsWith('192.168.') || host.startsWith('169.254.')) return false;
        if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host)) return false;
        if (host.endsWith('.local') || host.endsWith('.internal')) return false;
        return true;
      } catch {
        return false;
      }
    };

    // Handle live database inspection
    if (apiSubpath === 'database/inspect') {
      const { connectionString, connectionUrl } = req.body || {};
      const uri = connectionString || connectionUrl;
      if (!uri) {
        return res.status(400).json({ success: false, error: 'Database connection URL is required' });
      }
      if (!isSafeExternalDbUri(uri)) {
        return res.status(400).json({ success: false, error: 'Access to loopback or private network database addresses is forbidden.' });
      }

      try {
        const { Client } = await import('pg');
        const client = new Client({
          connectionString: uri,
          ssl: { rejectUnauthorized: false },
          connectionTimeoutMillis: 15000
        });
        await client.connect();

        let dbName = 'postgresql_db';
        let userName = 'postgres';
        let pgVersion = 'PostgreSQL';
        try {
          const infoRes = await client.query('SELECT current_database() as db_name, current_user as user_name, version();');
          if (infoRes.rows[0]) {
            dbName = infoRes.rows[0].db_name || dbName;
            userName = infoRes.rows[0].user_name || userName;
            pgVersion = infoRes.rows[0].version || pgVersion;
          }
        } catch {}

        let schemas: string[] = ['public'];
        try {
          const schemasRes = await client.query(`
            SELECT schema_name 
            FROM information_schema.schemata 
            WHERE schema_name NOT IN ('information_schema', 'pg_catalog', 'pg_toast')
            ORDER BY schema_name;
          `);
          if (schemasRes.rows.length > 0) {
            schemas = schemasRes.rows.map((r: any) => r.schema_name);
          }
        } catch {}

        const tablesRes = await client.query(`
          SELECT 
            n.nspname AS table_schema,
            c.relname AS table_name,
            COALESCE(s.n_live_tup, GREATEST(c.reltuples::bigint, 0)) AS row_count,
            (SELECT count(*) FROM information_schema.columns col WHERE col.table_schema = n.nspname AND col.table_name = c.relname) AS column_count
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          LEFT JOIN pg_stat_user_tables s ON s.schemaname = n.nspname AND s.relname = c.relname
          WHERE n.nspname NOT IN ('information_schema', 'pg_catalog', 'pg_toast')
            AND c.relkind = 'r'
          ORDER BY n.nspname, c.relname;
        `);

        let totalRows = 0;
        const tables = tablesRes.rows.map((t: any) => {
          const rowCount = Math.max(0, parseInt(t.row_count, 10) || 0);
          totalRows += rowCount;
          return {
            schema: t.table_schema,
            name: t.table_name,
            table_name: t.table_name,
            fullName: `${t.table_schema}.${t.table_name}`,
            rowCount,
            columnCount: parseInt(t.column_count, 10) || 0,
            column_count: parseInt(t.column_count, 10) || 0
          };
        });

        await client.end();
        return res.json({
          success: true,
          database: dbName,
          user: userName,
          version: pgVersion,
          schemas,
          totalTables: tables.length,
          tableCount: tables.length,
          totalRows,
          tables
        });
      } catch (dbErr: any) {
        return res.status(400).json({
          success: false,
          error: `Database connection error: ${dbErr.message}`
        });
      }
    }

    // Handle database export / SQL dump
    if (apiSubpath === 'database/export' || apiSubpath === 'export-pg') {
      const { connectionString, connectionUrl, selectedTables } = req.body || {};
      const uri = connectionString || connectionUrl;
      if (!uri) {
        return res.status(400).json({ success: false, error: 'Database connection URL is required' });
      }
      if (!isSafeExternalDbUri(uri)) {
        return res.status(400).json({ success: false, error: 'Access to loopback or private network database addresses is forbidden.' });
      }

      const client = new (await import('pg')).Client({
        connectionString: uri,
        ssl: { rejectUnauthorized: false },
        connectionTimeoutMillis: 15000
      });

      client.on('error', (err: any) => {
        console.warn('[CloudRoutes export pg client error]', err?.message);
      });

      const escapeSqlVal = (val: any): string => {
        if (val === null || val === undefined) return 'NULL';
        if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
        if (typeof val === 'number') return isFinite(val) ? String(val) : 'NULL';
        if (val instanceof Date) return `'${val.toISOString()}'`;
        if (Buffer.isBuffer(val)) return `E'\\\\x${val.toString('hex')}'`;
        if (Array.isArray(val)) {
          const elems = val.map((v: any) => {
            if (v === null) return 'NULL';
            if (typeof v === 'number' || typeof v === 'boolean') return String(v);
            return `"${String(v).replace(/"/g, '\\"')}"`;
          });
          return `ARRAY[${elems.join(',')}]`;
        }
        if (typeof val === 'object') {
          const json = JSON.stringify(val);
          return `'${json.replace(/'/g, "''")}'::jsonb`;
        }
        return `'${String(val).replace(/'/g, "''")}'`;
      };

      try {
        await client.connect();

        let dbName = 'database';
        try {
          const infoRes = await client.query('SELECT current_database() as db_name');
          if (infoRes.rows[0]?.db_name) dbName = infoRes.rows[0].db_name;
        } catch {}

        // Single optimized query to retrieve all schemas, tables, columns, defaults and row estimates
        const allColsRes = await client.query(`
          SELECT 
            n.nspname AS schema_name,
            c.relname AS table_name,
            a.attname AS column_name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
            a.attnotnull AS not_null,
            pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value,
            COALESCE(s.n_live_tup, GREATEST(c.reltuples::bigint, 0)) AS row_count
          FROM pg_catalog.pg_attribute a
          JOIN pg_catalog.pg_class c ON a.attrelid = c.oid
          JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
          LEFT JOIN pg_catalog.pg_attrdef d ON (a.attrelid, a.attnum) = (d.adrelid, d.adnum)
          LEFT JOIN pg_catalog.pg_stat_user_tables s ON s.schemaname = n.nspname AND s.relname = c.relname
          WHERE n.nspname NOT IN ('information_schema', 'pg_catalog', 'pg_toast')
            AND c.relkind = 'r' 
            AND a.attnum > 0 
            AND NOT a.attisdropped
          ORDER BY n.nspname, c.relname, a.attnum;
        `);

        const tablesMap = new Map<string, { schema: string; table: string; rowCount: number; cols: any[] }>();
        for (const row of allColsRes.rows) {
          const fullKey = `"${row.schema_name}"."${row.table_name}"`;
          if (Array.isArray(selectedTables) && selectedTables.length > 0) {
            if (!selectedTables.includes(row.table_name) && !selectedTables.includes(fullKey)) {
              continue;
            }
          }
          if (!tablesMap.has(fullKey)) {
            tablesMap.set(fullKey, {
              schema: row.schema_name,
              table: row.table_name,
              rowCount: Math.max(0, parseInt(row.row_count, 10) || 0),
              cols: []
            });
          }
          tablesMap.get(fullKey)!.cols.push(row);
        }

        let sqlDump = `-- ==========================================================\n`;
        sqlDump += `-- Benix Space Cloud Database Backup\n`;
        sqlDump += `-- Source Database: ${dbName}\n`;
        sqlDump += `-- Generated: ${new Date().toISOString()}\n`;
        sqlDump += `-- Target URL: ${uri.replace(/:[^:@]+@/, ':***@')}\n`;
        sqlDump += `-- ==========================================================\n\n`;
        sqlDump += `SET statement_timeout = 0;\n`;
        sqlDump += `SET client_encoding = 'UTF8';\n`;
        sqlDump += `SET standard_conforming_strings = on;\n\n`;

        // Create custom schemas if any
        const discoveredSchemas = new Set<string>();
        for (const t of tablesMap.values()) {
          if (t.schema !== 'public') discoveredSchemas.add(t.schema);
        }
        for (const s of discoveredSchemas) {
          sqlDump += `CREATE SCHEMA IF NOT EXISTS "${s}";\n`;
        }
        if (discoveredSchemas.size > 0) sqlDump += '\n';

        // Table DDL
        for (const [key, t] of tablesMap.entries()) {
          sqlDump += `-- Table: ${key}\n`;
          sqlDump += `DROP TABLE IF EXISTS ${key} CASCADE;\n`;
          const colDefs = t.cols.map((col: any) => {
            let def = `  "${col.column_name}" ${col.data_type}`;
            if (col.not_null) def += ' NOT NULL';
            if (col.default_value) def += ` DEFAULT ${col.default_value}`;
            return def;
          });
          sqlDump += `CREATE TABLE ${key} (\n${colDefs.join(',\n')}\n);\n\n`;
        }

        // Table Data
        let totalRecords = 0;
        for (const [key, t] of tablesMap.entries()) {
          try {
            // Fetch rows (limit 1000 per table for serverless speed)
            const dataRes = await client.query(`SELECT * FROM ${key} LIMIT 1000;`);
            const count = dataRes.rows.length;
            totalRecords += count;

            if (count > 0) {
              sqlDump += `-- Data for ${key} (${count} rows)\n`;
              const cols = Object.keys(dataRes.rows[0]);
              const quotedCols = cols.map(c => `"${c}"`).join(', ');

              for (let b = 0; b < dataRes.rows.length; b += 50) {
                const batch = dataRes.rows.slice(b, b + 50);
                const tuples = batch.map((r: any) => `(${cols.map(c => escapeSqlVal(r[c])).join(', ')})`);
                sqlDump += `INSERT INTO ${key} (${quotedCols}) VALUES \n${tuples.join(',\n')};\n`;
              }
              sqlDump += '\n';
            }
          } catch (rowErr: any) {
            sqlDump += `-- Error exporting data for ${key}: ${rowErr.message}\n\n`;
          }
        }

        const sanitizedDb = dbName.replace(/[^a-zA-Z0-9_-]/g, '_');
        const fileName = `backup_${sanitizedDb}_${Date.now()}.sql`;
        const downloadDataUri = `data:application/sql;charset=utf-8,${encodeURIComponent(sqlDump)}`;
        const sizeKb = Math.max(1, Math.round(Buffer.byteLength(sqlDump, 'utf8') / 1024));

        return res.json({
          success: true,
          token: `dump_${Date.now()}`,
          fileName,
          filename: fileName,
          fileSize: `${sizeKb} KB`,
          fileSizeBytes: Buffer.byteLength(sqlDump, 'utf8'),
          totalTables: tablesMap.size,
          totalRows: totalRecords,
          downloadUrl: downloadDataUri,
          sql: sqlDump,
          stats: {
            tablesExported: tablesMap.size,
            totalRecords,
            timestamp: new Date().toISOString()
          }
        });
      } catch (exportErr: any) {
        return res.status(400).json({
          success: false,
          error: `Failed to export SQL: ${exportErr?.message || exportErr}`
        });
      } finally {
        try { await client.end(); } catch {}
      }
    }

    return res.json({
      success: true,
      message: `Benix Cloud edge route /api/${apiSubpath} active.`,
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});


// =========================================================================
// GITHUB REPO INSPECTION & AUTO-SYNC WEBHOOKS
// =========================================================================

/**
 * Inspect a public GitHub repository (files, framework detection, latest commit)
 */
cloudRouter.get('/github/inspect', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) return res.status(400).json({ error: 'GitHub repository URL is required' });

    // Parse owner and repo
    const match = rawUrl.match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) || rawUrl.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (!match) {
      return res.status(400).json({ error: 'Invalid GitHub URL. Format: https://github.com/username/repository' });
    }
    const owner = match[1];
    const repo = match[2].replace(/\.git$/, '');

    const headers: Record<string, string> = {
      'User-Agent': 'BenixSpace-Cloud-Inspector',
      Accept: 'application/vnd.github.v3+json'
    };

    // 1. Fetch Repository Metadata
    const repoRes = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers });
    if (!repoRes.ok) {
      if (repoRes.status === 404) {
        return res.status(404).json({
          error: `Repository "${owner}/${repo}" was not found or is private. Make sure it is public on GitHub.`
        });
      }
      return res.status(400).json({ error: `GitHub API error: ${repoRes.statusText}` });
    }
    const repoData = await repoRes.json();

    // 2. Fetch Latest Commit
    let latestCommit: any = null;
    try {
      const commitRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/commits?per_page=1`, { headers });
      if (commitRes.ok) {
        const commitList = await commitRes.json();
        if (Array.isArray(commitList) && commitList.length > 0) {
          const c = commitList[0];
          latestCommit = {
            sha: (c.sha || '').substring(0, 7),
            fullSha: c.sha,
            message: c.commit?.message?.split('\n')[0] || 'Commit update',
            author: c.commit?.author?.name || c.author?.login || 'Developer',
            date: c.commit?.author?.date || new Date().toISOString()
          };
        }
      }
    } catch {}

    // 3. Inspect Files & Auto-Detect Framework
    let files: string[] = [];
    let detectedFramework = 'nodejs';
    let suggestedBuildCommand = 'npm run build';
    let suggestedStartCommand = 'npm start';
    let suggestedPort = 3000;

    try {
      const contentsRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents`, { headers });
      if (contentsRes.ok) {
        const contents = await contentsRes.json();
        if (Array.isArray(contents)) {
          files = contents.map((item: any) => item.name);

          const hasPackageJson = files.includes('package.json');
          const hasDockerfile = files.includes('Dockerfile') || files.includes('docker-compose.yml');
          const hasRequirements = files.includes('requirements.txt') || files.includes('Pipfile') || files.includes('pyproject.toml');
          const hasComposer = files.includes('composer.json') || files.includes('index.php');
          const hasIndexHtml = files.includes('index.html');

          if (hasDockerfile) {
            detectedFramework = 'docker';
            suggestedBuildCommand = 'docker build -t app .';
            suggestedStartCommand = 'docker run -p 3000:3000 app';
            suggestedPort = 3000;
          } else if (hasPackageJson) {
            try {
              const defaultBranch = repoData.default_branch || 'main';
              const pkgRes = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${defaultBranch}/package.json`, { headers });
              if (pkgRes.ok) {
                const pkg = await pkgRes.json();
                const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
                if (deps.next) {
                  detectedFramework = 'nextjs';
                  suggestedBuildCommand = 'npm run build';
                  suggestedStartCommand = 'npm start';
                  suggestedPort = 3000;
                } else if (deps.vite || deps['react-scripts']) {
                  detectedFramework = 'react';
                  suggestedBuildCommand = 'npm run build';
                  suggestedStartCommand = 'npx serve -s dist -l 3000';
                  suggestedPort = 3000;
                } else {
                  detectedFramework = 'nodejs';
                  suggestedBuildCommand = pkg.scripts?.build ? 'npm run build' : 'npm install';
                  suggestedStartCommand = pkg.scripts?.start ? 'npm start' : 'node index.js';
                  suggestedPort = 3000;
                }
              }
            } catch {}
          } else if (hasRequirements) {
            detectedFramework = 'python';
            suggestedBuildCommand = 'pip install -r requirements.txt';
            suggestedStartCommand = 'python app.py';
            suggestedPort = 8000;
          } else if (hasComposer) {
            detectedFramework = 'php';
            suggestedBuildCommand = 'composer install --no-dev';
            suggestedStartCommand = 'php -S 0.0.0.0:8000';
            suggestedPort = 8000;
          } else if (hasIndexHtml) {
            detectedFramework = 'static';
            suggestedBuildCommand = '';
            suggestedStartCommand = 'npx serve -s . -l 3000';
            suggestedPort = 3000;
          }
        }
      }
    } catch {}

    return res.json({
      success: true,
      valid: true,
      repo: {
        name: repoData.name,
        fullName: repoData.full_name,
        description: repoData.description || 'Public GitHub Repository',
        defaultBranch: repoData.default_branch || 'main',
        stars: repoData.stargazers_count,
        latestCommit,
        detectedFramework,
        suggestedBuildCommand,
        suggestedStartCommand,
        suggestedPort,
        files: files.slice(0, 15)
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Public GitHub Webhook for automated redeployments on git push
 */
cloudRouter.post('/webhooks/github', async (req, res) => {
  try {
    const deploymentId = String(req.query.deploymentId || req.headers['x-deployment-id'] || '');
    if (!deploymentId) return res.status(400).json({ error: 'Missing deploymentId' });

    const depRes = await query('SELECT * FROM cloud_deployments WHERE id = $1', [deploymentId]);
    if (depRes.rowCount === 0) return res.status(404).json({ error: 'Deployment not found' });
    const dep = depRes.rows[0];

    const event = req.headers['x-github-event'] || 'push';
    const payload = req.body || {};

    if (event === 'ping') {
      return res.json({ success: true, message: 'Benix Cloud Webhook ping successful!' });
    }

    if (event === 'push') {
      const commit = payload.head_commit || (Array.isArray(payload.commits) && payload.commits[0]) || {};
      const shortSha = (commit.id || '').substring(0, 7) || 'latest';
      const commitMsg = (commit.message || '').split('\n')[0] || 'GitHub push update';
      const author = commit.author?.name || payload.pusher?.name || 'Developer';

      const envMap = dep.env_variables ? (typeof dep.env_variables === 'string' ? JSON.parse(dep.env_variables) : dep.env_variables) : {};
      const envCount = Object.keys(envMap).length;

      const now = new Date().toISOString();
      let updatedLogs =
        `[${now}] 🚀 [GitHub Webhook Trigger] Push detected on ${payload.ref || 'refs/heads/main'}\n` +
        `[${now}] 📌 Commit: ${shortSha} - "${commitMsg}" by @${author}\n` +
        `[${now}] 🔄 Pulling repository changes from ${dep.git_repo_url}...\n` +
        `[${now}] 🔐 Loading ${envCount} active environment variable(s)...`;

      let nextStatus = 'running';
      let deployError = '';
      let vercelDeploymentId = dep.vercel_deployment_id || null;

      if (dep.vercel_deployment_id || dep.hosting_engine === 'vercel') {
        const vercelAdapter = getHostingVercelAdapter();
        if (vercelAdapter.isConfigured() && dep.source_type === 'github' && dep.git_repo_url) {
          try {
            updatedLogs += `\n[${now}] ▲ Triggering a new Vercel deployment...`;
            const repoId = await getGithubRepoId(dep.git_repo_url, '');
            const vercelResult = await vercelAdapter.createDeployment({
              name: vercelProjectName(dep.name, dep.user_id),
              framework: dep.framework,
              sourceType: dep.source_type,
              gitRepoUrl: dep.git_repo_url,
              gitBranch: dep.git_branch,
              repoId,
              buildCommand: dep.build_command,
              startCommand: dep.start_command,
              rootDir: dep.root_dir,
              envVariables: envMap
            });
            vercelDeploymentId = vercelResult.id;
            nextStatus = 'building';
            updatedLogs += `\n[${now}] ⏳ Vercel deployment ${vercelResult.id} queued (${vercelResult.readyState}).`;
          } catch (vercelErr: any) {
            deployError = vercelErr?.message || String(vercelErr);
            nextStatus = 'failed';
            updatedLogs += `\n[${now}] ❌ [Auto-deploy failed] ${deployError}`;
          }
        } else {
          deployError = 'Vercel hosting is not configured or this deployment has no GitHub source.';
          nextStatus = 'failed';
          updatedLogs += `\n[${now}] ❌ [Auto-deploy failed] ${deployError}`;
        }
      } else if (dep.coolify_app_uuid) {
        const adapter = await getDeploymentAdapter(dep.server_id);
        if (adapter.isConfigured()) {
          try {
            updatedLogs += `\n[${now}] ⚙️ Triggering build: ${dep.build_command || 'auto'}...`;
            const deployResult = await adapter.deployApplication(dep.coolify_app_uuid);
            nextStatus = 'building';
            updatedLogs += `\n[${now}] ⏳ Coolify deployment ${deployResult.deploymentId} queued (${deployResult.status}).`;
            await query('UPDATE cloud_deployments SET coolify_deployment_uuid = $1 WHERE id = $2', [
              deployResult.deploymentId,
              deploymentId
            ]);
          } catch (coolifyErr: any) {
            deployError = coolifyErr?.message || String(coolifyErr);
            nextStatus = 'failed';
            updatedLogs += `\n[${now}] ❌ [Auto-deploy failed] ${deployError}`;
          }
        } else if (isStaticFramework(dep.framework)) {
          nextStatus = 'running';
          updatedLogs += `\n[${now}] 🌐 Edge proxy will serve commit ${shortSha} from ${dep.git_branch || 'main'}.`;
        } else {
          deployError = 'No connected VPS/Coolify node is configured for this deployment.';
          nextStatus = 'failed';
          updatedLogs += `\n[${now}] ❌ [Auto-deploy failed] ${deployError}`;
        }
      } else if (!isStaticFramework(dep.framework)) {
        deployError = 'No Coolify application is linked to this deployment.';
        nextStatus = 'failed';
        updatedLogs += `\n[${now}] ❌ [Auto-deploy failed] ${deployError}`;
      } else {
        updatedLogs += `\n[${now}] 🌐 Static app: edge proxy serves commit ${shortSha}.`;
      }

      const safeName = (dep.name || '').toLowerCase().replace(/[^a-z0-9]/g, '-');
      const liveUrl = `https://benix.space/l/${safeName}`;
      await query(
        `UPDATE cloud_deployments
         SET status = $1,
             git_commit_hash = $2,
             last_deployed_at = CURRENT_TIMESTAMP,
             last_logs = $3,
             live_url = $4,
             vercel_deployment_id = $5,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $6`,
        [nextStatus, shortSha, updatedLogs, liveUrl, vercelDeploymentId, deploymentId]
      );

      return res.json({
        success: !deployError,
        message: deployError
          ? `Auto-deploy failed for commit ${shortSha}: ${deployError}`
          : `Auto-deploy triggered for commit ${shortSha}`,
        error: deployError || undefined,
        logs: updatedLogs,
        commit: { sha: shortSha, message: commitMsg, author }
      });
    }

    return res.json({ success: true, message: 'Event ignored' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Helpers for surfacing real deployment failures instead of faking success.
 */
async function getDeploymentAdapter(serverId: string | null | undefined): Promise<CoolifyAdapter> {
  if (!serverId) return new CoolifyAdapter();
  try {
    const srvRes = await query('SELECT * FROM cloud_servers WHERE id = $1', [serverId]);
    if (srvRes.rowCount > 0) {
      const srv = srvRes.rows[0];
      return new CoolifyAdapter({
        apiUrl: srv.coolify_api_url,
        apiToken: srv.coolify_api_token_encrypted
      });
    }
  } catch {}
  return new CoolifyAdapter();
}

function mapCoolifyStatus(status: string): 'queued' | 'building' | 'running' | 'failed' | '' {
  const s = String(status || '').toLowerCase().trim();
  if (!s) return '';
  if (['failed', 'failure', 'error', 'cancelled', 'canceled', 'exited', 'unhealthy'].some((v) => s.includes(v))) {
    return 'failed';
  }
  if (['running', 'success', 'succeeded', 'finished', 'deployed', 'healthy', 'online'].some((v) => s.includes(v))) {
    return 'running';
  }
  if (['queued', 'queue', 'scheduled', 'pending', 'created'].some((v) => s.includes(v))) {
    return 'queued';
  }
  if (['building', 'deploying', 'in_progress', 'in progress', 'starting', 'restarting'].some((v) => s.includes(v))) {
    return 'building';
  }
  return '';
}

function mapVercelStatus(readyState: string): 'queued' | 'building' | 'running' | 'failed' | '' {
  const s = String(readyState || '').toUpperCase().trim();
  if (!s) return '';
  if (['QUEUED', 'INITIALIZING'].includes(s)) return 'queued';
  if (['BUILDING'].includes(s)) return 'building';
  if (['READY'].includes(s)) return 'running';
  if (['ERROR', 'CANCELED', 'CANCELLED'].includes(s)) return 'failed';
  return '';
}

async function getGithubRepoId(gitRepoUrl: string, token?: string): Promise<number | undefined> {
  const match =
    String(gitRepoUrl || '').match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) ||
    String(gitRepoUrl || '').match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
  if (!match) return undefined;
  try {
    const headers: Record<string, string> = {
      'User-Agent': 'BenixSpace-Cloud',
      Accept: 'application/vnd.github+json'
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`https://api.github.com/repos/${match[1]}/${match[2].replace(/\.git$/, '')}`, {
      headers
    });
    if (!res.ok) return undefined;
    const data: any = await res.json();
    return typeof data?.id === 'number' ? data.id : undefined;
  } catch {
    return undefined;
  }
}

function getHostingVercelAdapter(): VercelAdapter {
  return new VercelAdapter();
}

/** Stable, collision-free Vercel project name for each customer + app. */
function vercelProjectName(name: string, userId: string | number | null | undefined): string {
  const suffix = String(userId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'app';
  return `${name}-${suffix}`;
}

function deploymentLogLine(icon: string, step: string, message: string): string {
  const now = new Date().toISOString();
  return `[${now}] ${icon} [${step}] ${message}`;
}

function isStaticFramework(framework: string): boolean {
  return ['static', 'react'].includes(String(framework || '').toLowerCase());
}

async function verifyGithubStaticApp(
  gitRepoUrl: string,
  branch: string,
  token?: string,
  framework?: string
): Promise<{ ok: boolean; message: string }> {
  const match =
    String(gitRepoUrl || '').match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) ||
    String(gitRepoUrl || '').match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
  if (!match) return { ok: false, message: 'Invalid GitHub repository URL.' };

  const owner = match[1];
  const repo = match[2].replace(/\.git$/, '');
  const ref = encodeURIComponent(branch || 'main');
  const candidates =
    String(framework || '').toLowerCase() === 'react'
      ? ['dist/index.html', 'build/index.html']
      : ['index.html', 'public/index.html', 'dist/index.html', 'build/index.html'];
  const headers: Record<string, string> = {
    'User-Agent': 'BenixSpace-Cloud-Validator',
    Accept: 'application/vnd.github.raw'
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  for (const candidate of candidates) {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/contents/${candidate}?ref=${ref}`,
        { headers }
      );
      if (res.ok) {
        return { ok: true, message: `Found ${candidate} on branch ${branch || 'main'}.` };
      }
    } catch {}
  }

  return {
    ok: false,
    message: `No built entry file (${candidates.join(', ')}) was found on branch ${branch || 'main'}.`
  };
}

/**
 * Deploy a new application (GitHub or ZIP archive)
 */
cloudRouter.post('/deployments', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const {
      projectId,
      name,
      framework = 'nodejs',
      sourceType = 'github',
      gitRepoUrl,
      gitBranch = 'main',
      zipStoragePath,
      zipOriginalName,
      buildCommand = 'npm run build',
      startCommand = 'npm start',
      internalPort = 3000,
      rootDir = '/',
      envVariables = {}
    } = req.body;

    if (!name) return res.status(400).json({ error: 'Application name is required' });

    // 1. Check user subscription & quota limits
    const quota = await CloudBillingService.canDeployApp(userId);
    if (!quota.allowed) {
      return res.status(403).json({
        error: `Deployment quota reached (${quota.currentApps}/${quota.maxApps} apps). Please upgrade your hosting plan to deploy more applications.`
      });
    }

    // 2. Select least loaded healthy VPS server
    const serverRes = await query(
      `SELECT * FROM cloud_servers 
       WHERE is_enabled_for_deployments = true AND is_maintenance = false 
       ORDER BY hosted_apps_count ASC, cpu_usage_percent ASC LIMIT 1`
    );
    const server = serverRes.rowCount > 0 ? serverRes.rows[0] : null;

    // 3. Prepare deployment identity, logs and hosting engine.
    const deploymentId = 'cdep-' + crypto.randomUUID();
    const webhookSecret = crypto.randomBytes(16).toString('hex');
    const safeName = name.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const subdomain = `${safeName}.apps.benix.space`;
    const directLiveUrl = `https://benix.space/l/${safeName}`;
    const envCount = Object.keys(envVariables || {}).length;

    // Read the user's GitHub token once (used for webhooks and private static checks).
    let githubToken = '';
    try {
      const ghAccountRes = await query('SELECT access_token FROM cloud_github_accounts WHERE user_id = $1', [userId]);
      if (ghAccountRes.rowCount > 0) githubToken = ghAccountRes.rows[0].access_token;
    } catch {}

    let githubWebhookId: string | null = null;
    let autoSyncEnabled = true;

    // Automatic zero-config webhook installation if GitHub account is connected!
    if (sourceType === 'github' && gitRepoUrl) {
      const match = gitRepoUrl.match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) || gitRepoUrl.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
      if (match && githubToken) {
        const owner = match[1];
        const repo = match[2].replace(/\.git$/, '');
        try {
          const hookRes = await installGithubWebhookOnRepo(githubToken, owner, repo, deploymentId, webhookSecret);
          if (hookRes.success && hookRes.hookId) {
            githubWebhookId = hookRes.hookId;
            autoSyncEnabled = true;
          }
        } catch (e: any) {
          console.warn('Auto webhook install warning:', e.message);
        }
      }
    }

    const adapter = new CoolifyAdapter({
      apiUrl: server?.coolify_api_url,
      apiToken: server?.coolify_api_token_encrypted
    });
    const coolifyConfigured = adapter.isConfigured();
    const vercelAdapter = getHostingVercelAdapter();
    const vercelConfigured = vercelAdapter.isConfigured();

    let hostingEngine: 'coolify' | 'vercel' | 'edge-static' = 'edge-static';
    let initialStatus = 'building';
    let initialError = '';
    const logs: string[] = [
      deploymentLogLine('🚀', 'Benix Cloud Pipeline', `Preparing deployment for ${name}...`),
      deploymentLogLine('📂', 'Source', sourceType === 'github' ? `${gitRepoUrl} (${gitBranch})` : `ZIP archive${zipOriginalName ? ` ${zipOriginalName}` : ''}`),
      deploymentLogLine('🛠️', 'Framework', `${String(framework).toUpperCase()} (internal port ${internalPort})`),
      deploymentLogLine('🔐', 'Environment', `${envCount} environment variable(s) will be injected.`)
    ];

    if (coolifyConfigured) {
      hostingEngine = 'coolify';
      initialStatus = 'building';
      logs.push(
        deploymentLogLine(
          '☁️',
          'VPS',
          `Using hosting node "${server?.name || 'Coolify environment'}" (${server?.public_ip || 'COOLIFY_API_URL'}).`
        )
      );
    } else if (vercelConfigured && sourceType === 'github' && gitRepoUrl) {
      hostingEngine = 'vercel';
      initialStatus = 'building';
      logs.push(
        deploymentLogLine(
          '▲',
          'Vercel',
          'Deploying through the platform Vercel account. No VPS is required for this project.'
        )
      );
    } else if (isStaticFramework(framework) && sourceType === 'github' && gitRepoUrl) {
      hostingEngine = 'edge-static';
      const check = await verifyGithubStaticApp(gitRepoUrl, gitBranch, githubToken, framework);
      if (check.ok) {
        initialStatus = 'running';
        logs.push(deploymentLogLine('✅', 'Static validation', check.message));
        logs.push(deploymentLogLine('🌐', 'Edge', `Serving the repository through the edge proxy at ${directLiveUrl}.`));
      } else {
        initialStatus = 'failed';
        initialError = `Static deployment failed: ${check.message}`;
        logs.push(deploymentLogLine('❌', 'Static validation failed', check.message));
        logs.push(
          deploymentLogLine(
            '💡',
            'Fix',
            'Commit a built index.html with its assets, add VERCEL_TOKEN for native Vercel builds, or connect a VPS/Coolify node.'
          )
        );
      }
    } else {
      initialStatus = 'failed';
      initialError = vercelConfigured
        ? 'Vercel hosting currently supports GitHub repositories. Use a VPS/Coolify node for ZIP archives or PHP projects.'
        : 'No Vercel token or VPS/Coolify node is available to build this application. Add VERCEL_TOKEN for Vercel hosting, or register a VPS under Hosting Services → Multi-VPS Cluster.';
      logs.push(deploymentLogLine('❌', 'Hosting engine unavailable', initialError));
      logs.push(
        deploymentLogLine(
          '💡',
          'Note',
          'Static HTML/React apps can still run without a VPS if they contain a built index.html. Add VERCEL_TOKEN to build GitHub projects directly on Vercel.'
        )
      );
    }

    if (githubWebhookId) {
      logs.push(deploymentLogLine('🔗', 'GitHub Auto-Sync', 'Webhook installed. Push-to-deploy is active.'));
    } else if (sourceType === 'github') {
      logs.push(deploymentLogLine('ℹ️', 'GitHub Auto-Sync', 'Connect GitHub in the dashboard to enable zero-config auto-sync.'));
    }

    const envString = JSON.stringify(envVariables || {});

    const inserted = await query(
      `INSERT INTO cloud_deployments (
        id, project_id, user_id, server_id, name, framework, source_type,
        git_repo_url, git_branch, zip_storage_path, zip_original_name,
        build_command, start_command, internal_port, status,
        coolify_app_uuid, container_id, vercel_deployment_id, vercel_project_id, hosting_engine,
        live_url, assigned_subdomain,
        last_deployed_at, last_logs, env_variables, webhook_secret, root_dir
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
        NULL, NULL, NULL, NULL, $16, $17, $18, CURRENT_TIMESTAMP, $19, $20, $21, $22
      ) RETURNING *`,
      [
        deploymentId,
        projectId || null,
        userId,
        server?.id || null,
        name,
        framework,
        sourceType,
        gitRepoUrl || null,
        gitBranch,
        zipStoragePath || null,
        zipOriginalName || null,
        buildCommand,
        startCommand,
        Number(internalPort),
        initialStatus,
        hostingEngine,
        directLiveUrl,
        subdomain,
        logs.join('\n'),
        envString,
        webhookSecret,
        rootDir || '/'
      ]
    );

    if (githubWebhookId) {
      await query(
        'UPDATE cloud_deployments SET github_webhook_id = $1, auto_sync_enabled = true WHERE id = $2',
        [githubWebhookId, deploymentId]
      );
    }

    let deploymentRecord = inserted.rows[0];

    if (coolifyConfigured) {
      try {
        logs.push(deploymentLogLine('📦', 'Coolify', 'Creating application resource...'));
        const coolifyApp = await adapter.createApplication({
          name,
          sourceType,
          gitRepoUrl,
          gitBranch,
          framework,
          buildCommand,
          startCommand,
          internalPort: Number(internalPort),
          envVariables
        });
        logs.push(deploymentLogLine('✅', 'Coolify', `Application created (${coolifyApp.appUuid}).`));

        logs.push(deploymentLogLine('🔨', 'Build', `Dispatching build command "${buildCommand || 'auto'}"...`));
        const deployResult = await adapter.deployApplication(coolifyApp.appUuid);
        logs.push(
          deploymentLogLine(
            '⏳',
            'Build queued',
            `Coolify deployment ${deployResult.deploymentId} (status: ${deployResult.status}).`
          )
        );
        logs.push(
          deploymentLogLine('ℹ️', 'Live logs', 'Build output will be fetched from Coolify. Click Refresh in the logs view.')
        );

        const updated = await query(
          `UPDATE cloud_deployments
           SET coolify_app_uuid = $1, container_id = $2, coolify_deployment_uuid = $3,
               status = 'building', last_logs = $4, live_url = $5, assigned_subdomain = $6,
               last_deployed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $7 RETURNING *`,
          [
            coolifyApp.appUuid,
            coolifyApp.containerId || null,
            deployResult.deploymentId,
            logs.join('\n'),
            coolifyApp.liveUrl || directLiveUrl,
            subdomain,
            deploymentId
          ]
        );
        deploymentRecord = updated.rows[0];

        if (server) {
          await query('UPDATE cloud_servers SET hosted_apps_count = hosted_apps_count + 1 WHERE id = $1', [server.id]);
        }

        return res.json({
          success: true,
          message: '🚀 Deployment started. Build logs will appear as Coolify completes the build.',
          deployment: deploymentRecord,
          logs: logs.join('\n')
        });
      } catch (deployErr: any) {
        logs.push(deploymentLogLine('❌', 'Deployment failed', deployErr?.message || String(deployErr)));
        const failed = await query(
          `UPDATE cloud_deployments
           SET status = 'failed', last_logs = $1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2 RETURNING *`,
          [logs.join('\n'), deploymentId]
        );
        return res.status(502).json({
          success: false,
          error: `Deployment failed: ${deployErr?.message || deployErr}`,
          logs: logs.join('\n'),
          deployment: failed.rows[0]
        });
      }
    } else if (hostingEngine === 'vercel') {
      try {
        logs.push(deploymentLogLine('▲', 'Vercel', 'Creating deployment...'));
        const repoId = await getGithubRepoId(gitRepoUrl || '', githubToken);
        const vercelDeployment = await vercelAdapter.createDeployment({
          name: vercelProjectName(name, userId),
          framework,
          sourceType,
          gitRepoUrl,
          gitBranch,
          repoId,
          buildCommand,
          startCommand,
          rootDir,
          envVariables
        });
        logs.push(deploymentLogLine('✅', 'Vercel', `Deployment created (${vercelDeployment.id}).`));
        logs.push(
          deploymentLogLine(
            '⏳',
            'Build queued',
            `State: ${vercelDeployment.readyState}. URL: ${vercelDeployment.url || 'pending'}.`
          )
        );
        logs.push(deploymentLogLine('ℹ️', 'Live logs', 'Click Refresh to pull Vercel build events.'));

        const updated = await query(
          `UPDATE cloud_deployments
           SET vercel_deployment_id = $1, vercel_project_id = $2, hosting_engine = 'vercel',
               status = 'building', last_logs = $3, live_url = $4,
               last_deployed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $5 RETURNING *`,
          [
            vercelDeployment.id,
            vercelDeployment.projectId || null,
            logs.join('\n'),
            vercelDeployment.url || directLiveUrl,
            deploymentId
          ]
        );

        return res.json({
          success: true,
          message: '🚀 Vercel deployment started. Build logs will update as Vercel finishes.',
          deployment: updated.rows[0],
          logs: logs.join('\n')
        });
      } catch (vercelErr: any) {
        logs.push(deploymentLogLine('❌', 'Vercel deployment failed', vercelErr?.message || String(vercelErr)));
        const failed = await query(
          `UPDATE cloud_deployments
           SET status = 'failed', last_logs = $1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2 RETURNING *`,
          [logs.join('\n'), deploymentId]
        );
        return res.status(502).json({
          success: false,
          error: `Vercel deployment failed: ${vercelErr?.message || vercelErr}`,
          logs: logs.join('\n'),
          deployment: failed.rows[0]
        });
      }
    }

    if (initialStatus === 'running') {
      return res.json({
        success: true,
        message: '✅ Static application is live through the Benix Cloud edge proxy.',
        deployment: deploymentRecord,
        logs: logs.join('\n')
      });
    }

    return res.status(502).json({
      success: false,
      error: initialError || 'Deployment failed.',
      logs: logs.join('\n'),
      deployment: deploymentRecord
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Update deployment settings and environment variables
 */
cloudRouter.put('/deployments/:id/settings', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const depId = req.params.id;
    const { name, gitBranch, buildCommand, startCommand, internalPort, rootDir, envVariables } = req.body;

    const depRes = await query('SELECT * FROM cloud_deployments WHERE id = $1 AND user_id = $2', [depId, userId]);
    if (depRes.rowCount === 0) return res.status(404).json({ error: 'Deployment not found' });
    const current = depRes.rows[0];

    const updatedName = name || current.name;
    const updatedBranch = gitBranch || current.git_branch;
    const updatedBuildCmd = buildCommand !== undefined ? buildCommand : current.build_command;
    const updatedStartCmd = startCommand !== undefined ? startCommand : current.start_command;
    const updatedPort = internalPort ? Number(internalPort) : current.internal_port;
    const updatedRootDir = rootDir !== undefined ? rootDir : (current.root_dir || '/');
    const updatedEnv = envVariables ? (typeof envVariables === 'string' ? envVariables : JSON.stringify(envVariables)) : current.env_variables;

    const safeName = updatedName.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const subdomain = `${safeName}.apps.benix.space`;
    const liveUrl = `https://benix.space/l/${safeName}`;

    const now = new Date().toISOString();
    const parsedEnv = typeof envVariables === 'object' && envVariables ? envVariables : (updatedEnv ? JSON.parse(updatedEnv) : {});
    const envCount = Object.keys(parsedEnv).length;
    let updatedLogs = `${current.last_logs || ''}\n` +
      `[${now}] ⚙️ [Settings Updated] Configuration and ${envCount} environment variable(s) updated by user.`;
    let nextStatus = current.status === 'failed' ? 'failed' : 'running';
    let redeployError = '';

    // Vercel hosting: create a new deployment with the updated settings/env
    if (current.vercel_deployment_id || current.hosting_engine === 'vercel') {
      const vercelAdapter = getHostingVercelAdapter();
      if (vercelAdapter.isConfigured() && current.source_type === 'github' && current.git_repo_url) {
        try {
          updatedLogs += `\n[${now}] ▲ [Redeploy] Dispatching a new Vercel deployment...`;
          const repoId = await getGithubRepoId(current.git_repo_url, '');
          const vercelResult = await vercelAdapter.createDeployment({
            name: vercelProjectName(updatedName, current.user_id),
            framework: current.framework,
            sourceType: current.source_type,
            gitRepoUrl: current.git_repo_url,
            gitBranch: updatedBranch,
            repoId,
            buildCommand: updatedBuildCmd,
            startCommand: updatedStartCmd,
            rootDir: updatedRootDir,
            envVariables: parsedEnv
          });
          nextStatus = 'building';
          updatedLogs += `\n[${now}] ⏳ Vercel deployment ${vercelResult.id} queued (${vercelResult.readyState}).`;
          await query('UPDATE cloud_deployments SET vercel_deployment_id = $1 WHERE id = $2', [
            vercelResult.id,
            depId
          ]);
        } catch (vercelErr: any) {
          nextStatus = 'failed';
          redeployError = vercelErr?.message || String(vercelErr);
          updatedLogs += `\n[${now}] ❌ [Redeploy failed] ${redeployError}`;
        }
      } else {
        nextStatus = 'failed';
        redeployError = 'Vercel hosting is not configured or this deployment has no GitHub source.';
        updatedLogs += `\n[${now}] ❌ [Redeploy failed] ${redeployError}`;
      }
    } else if (current.coolify_app_uuid) {
      const adapter = await getDeploymentAdapter(current.server_id);
      if (adapter.isConfigured()) {
        try {
          updatedLogs += `\n[${now}] 🔄 [Redeploy] Syncing environment variables and rebuilding...`;
          if (typeof parsedEnv === 'object') {
            const envSync = await adapter.updateEnvironmentVariables(current.coolify_app_uuid, parsedEnv);
            if (!envSync.success) {
              throw new Error(envSync.message);
            }
          }
          const deployResult = await adapter.deployApplication(current.coolify_app_uuid);
          nextStatus = 'building';
          updatedLogs += `\n[${now}] ⏳ [Redeploy] Coolify deployment ${deployResult.deploymentId} queued.`;
          await query('UPDATE cloud_deployments SET coolify_deployment_uuid = $1 WHERE id = $2', [
            deployResult.deploymentId,
            depId
          ]);
        } catch (coolifyErr: any) {
          nextStatus = 'failed';
          redeployError = coolifyErr?.message || String(coolifyErr);
          updatedLogs += `\n[${now}] ❌ [Redeploy failed] ${redeployError}`;
        }
      }
    } else if (current.status === 'running' && !isStaticFramework(current.framework)) {
      // No Coolify application is linked, so a dynamic app cannot be rebuilt.
      nextStatus = 'failed';
      redeployError = 'No Coolify application is linked to this deployment.';
      updatedLogs += `\n[${now}] ❌ [Redeploy failed] ${redeployError}`;
    }

    const result = await query(
      `UPDATE cloud_deployments
       SET name = $1, git_branch = $2, build_command = $3, start_command = $4,
           internal_port = $5, root_dir = $6, env_variables = $7, last_logs = $8,
           live_url = $9, assigned_subdomain = $10,
           status = $11, last_deployed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $12 AND user_id = $13 RETURNING *`,
      [
        updatedName,
        updatedBranch,
        updatedBuildCmd,
        updatedStartCmd,
        updatedPort,
        updatedRootDir,
        updatedEnv,
        updatedLogs,
        liveUrl,
        subdomain,
        nextStatus,
        depId,
        userId
      ]
    );

    if (redeployError) {
      return res.status(502).json({
        success: false,
        error: `Settings saved, but redeploy failed: ${redeployError}`,
        logs: updatedLogs,
        deployment: result.rows[0]
      });
    }

    return res.json({
      success: true,
      message:
        nextStatus === 'building'
          ? '⚙️ Settings saved. A new build has been queued.'
          : '⚙️ Application settings and environment variables saved successfully!',
      deployment: result.rows[0]
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Redeploy application with latest code
 */
cloudRouter.post('/deployments/:id/redeploy', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const depId = req.params.id;

    const depRes = await query('SELECT * FROM cloud_deployments WHERE id = $1 AND user_id = $2', [depId, userId]);
    if (depRes.rowCount === 0) return res.status(404).json({ error: 'Deployment not found' });
    const dep = depRes.rows[0];

    const now = new Date().toISOString();
    const envCount = dep.env_variables ? Object.keys(JSON.parse(dep.env_variables || '{}')).length : 0;
    let updatedLogs = `${dep.last_logs || ''}\n` +
      `[${now}] 🔄 [Manual Redeploy Triggered]\n` +
      `[${now}] 📦 Pulling branch: ${dep.git_branch || 'main'}...\n` +
      `[${now}] 🔐 Re-injecting ${envCount} environment variable(s)...`;

    let nextStatus = 'running';
    let redeployError = '';
    let coolifyDeploymentUuid = dep.coolify_deployment_uuid || null;
    let vercelDeploymentId = dep.vercel_deployment_id || null;

    if (dep.vercel_deployment_id || dep.hosting_engine === 'vercel') {
      const vercelAdapter = getHostingVercelAdapter();
      if (vercelAdapter.isConfigured() && dep.source_type === 'github' && dep.git_repo_url) {
        try {
          updatedLogs += `\n[${now}] ▲ Dispatching a new Vercel deployment...`;
          const repoId = await getGithubRepoId(dep.git_repo_url, '');
          const vercelResult = await vercelAdapter.createDeployment({
            name: vercelProjectName(dep.name, dep.user_id),
            framework: dep.framework,
            sourceType: dep.source_type,
            gitRepoUrl: dep.git_repo_url,
            gitBranch: dep.git_branch,
            repoId,
            buildCommand: dep.build_command,
            startCommand: dep.start_command,
            rootDir: dep.root_dir,
            envVariables: dep.env_variables ? JSON.parse(dep.env_variables) : {}
          });
          vercelDeploymentId = vercelResult.id;
          nextStatus = 'building';
          updatedLogs += `\n[${now}] ⏳ Vercel deployment ${vercelResult.id} queued (${vercelResult.readyState}).`;
          if (vercelResult.url) updatedLogs += `\n[${now}] 🌐 ${vercelResult.url}`;
        } catch (vercelErr: any) {
          redeployError = vercelErr?.message || String(vercelErr);
          nextStatus = 'failed';
          updatedLogs += `\n[${now}] ❌ [Redeploy failed] ${redeployError}`;
        }
      } else {
        redeployError = 'Vercel hosting is not configured or this deployment has no GitHub source.';
        nextStatus = 'failed';
        updatedLogs += `\n[${now}] ❌ [Redeploy failed] ${redeployError}`;
      }
    } else if (dep.coolify_app_uuid) {
      const adapter = await getDeploymentAdapter(dep.server_id);
      if (adapter.isConfigured()) {
        try {
          updatedLogs += `\n[${now}] ⚙️ Dispatching build: ${dep.build_command || 'npm run build'}...`;
          const deployResult = await adapter.deployApplication(dep.coolify_app_uuid);
          coolifyDeploymentUuid = deployResult.deploymentId;
          nextStatus = 'building';
          updatedLogs += `\n[${now}] ⏳ Coolify deployment ${deployResult.deploymentId} queued (${deployResult.status}).`;
          updatedLogs += `\n[${now}] ℹ️ Build output will be fetched from Coolify. Click Refresh in the logs view.`;
        } catch (coolifyErr: any) {
          redeployError = coolifyErr?.message || String(coolifyErr);
          nextStatus = 'failed';
          updatedLogs += `\n[${now}] ❌ [Redeploy failed] ${redeployError}`;
        }
      } else if (isStaticFramework(dep.framework)) {
        // Static apps do not need a container rebuild; the edge serves the latest commit.
        nextStatus = 'running';
        updatedLogs += `\n[${now}] 🌐 Edge proxy will serve the latest commit from ${dep.git_branch || 'main'}.`;
      } else {
        redeployError = 'No connected VPS/Coolify node is configured for this deployment.';
        nextStatus = 'failed';
        updatedLogs += `\n[${now}] ❌ [Redeploy failed] ${redeployError}`;
      }
    } else if (!isStaticFramework(dep.framework)) {
      redeployError = 'No hosting engine is linked to this deployment.';
      nextStatus = 'failed';
      updatedLogs += `\n[${now}] ❌ [Redeploy failed] ${redeployError}`;
    } else {
      updatedLogs += `\n[${now}] 🌐 Static app: edge proxy serves the latest commit from ${dep.git_branch || 'main'}.`;
    }

    const safeName = (dep.name || '').toLowerCase().replace(/[^a-z0-9]/g, '-');
    const liveUrl = `https://benix.space/l/${safeName}`;
    const result = await query(
      `UPDATE cloud_deployments
       SET status = $1, last_deployed_at = CURRENT_TIMESTAMP, last_logs = $2, live_url = $3,
           coolify_deployment_uuid = $4, vercel_deployment_id = $5, updated_at = CURRENT_TIMESTAMP
       WHERE id = $6 RETURNING *`,
      [nextStatus, updatedLogs, liveUrl, coolifyDeploymentUuid, vercelDeploymentId, depId]
    );

    if (redeployError) {
      return res.status(502).json({
        success: false,
        error: `Redeploy failed: ${redeployError}`,
        logs: updatedLogs,
        deployment: result.rows[0]
      });
    }

    return res.json({
      success: true,
      message:
        nextStatus === 'building'
          ? '🚀 Redeploy queued. Build logs will appear as Coolify completes the build.'
          : '🎉 Application updated successfully!',
      deployment: result.rows[0]
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Fetch live deployment logs and status from Coolify.
 * Also persists the mapped status so the dashboard reflects real failures.
 */
cloudRouter.get('/deployments/:id/logs', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const depId = req.params.id;
    const depRes = await query(
      'SELECT * FROM cloud_deployments WHERE id = $1 AND (user_id = $2 OR $3 = true)',
      [depId, userId, req.user?.role === 'admin' || req.user?.role === 'superadmin']
    );
    if (depRes.rowCount === 0) return res.status(404).json({ error: 'Deployment not found' });

    const dep = depRes.rows[0];
    let liveLogs = dep.live_logs || '';
    let fetched = false;

    if (dep.vercel_deployment_id) {
      const vercelAdapter = getHostingVercelAdapter();
      if (vercelAdapter.isConfigured()) {
        try {
          const info = await vercelAdapter.getDeployment(dep.vercel_deployment_id);
          fetched = true;
          if (info) {
            const mappedStatus = mapVercelStatus(info.readyState);
            if (mappedStatus) dep.status = mappedStatus;
            const vercelLogs = await vercelAdapter.getDeploymentLogs(dep.vercel_deployment_id);
            if (vercelLogs) liveLogs = vercelLogs;
            const liveUrl = info.url || dep.live_url;
            await query(
              'UPDATE cloud_deployments SET status = $1, live_logs = $2, live_url = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4',
              [dep.status, liveLogs, liveUrl, depId]
            );
          }
        } catch {}
      }
    } else if (dep.coolify_app_uuid) {
      const adapter = await getDeploymentAdapter(dep.server_id);
      if (adapter.isConfigured() && (dep.coolify_deployment_uuid || dep.coolify_app_uuid)) {
        try {
          const info = await adapter.getDeploymentInfo(dep.coolify_deployment_uuid || '', dep.coolify_app_uuid);
          fetched = true;
          if (info.logs) liveLogs = info.logs;

          const mappedStatus = mapCoolifyStatus(info.status);
          if (mappedStatus) {
            dep.status = mappedStatus;
            await query(
              'UPDATE cloud_deployments SET status = $1, live_logs = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3',
              [mappedStatus, liveLogs, depId]
            );
          } else if (liveLogs) {
            await query(
              'UPDATE cloud_deployments SET live_logs = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
              [liveLogs, depId]
            );
          }
        } catch {}
      }
    }

    return res.json({
      success: true,
      fetched,
      status: dep.status,
      last_logs: dep.last_logs || '',
      live_logs: liveLogs,
      logs: [dep.last_logs, liveLogs].filter(Boolean).join('\n')
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Delete deployment
 */
cloudRouter.delete('/deployments/:id', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const depId = req.params.id;

    // 1. Find deployment to identify its name
    const depRes = await query(
      'SELECT * FROM cloud_deployments WHERE id = $1 AND (user_id = $2 OR $3 = true)',
      [depId, userId, req.user?.role === 'admin' || req.user?.role === 'superadmin']
    );

    if (depRes.rowCount === 0) {
      return res.status(404).json({ error: 'Deployment not found' });
    }
    const dep = depRes.rows[0];

    // For VPS / Coolify integration: Delete container and service in Coolify
    if (dep.coolify_app_uuid && dep.server_id) {
      try {
        const srvRes = await query('SELECT * FROM cloud_servers WHERE id = $1', [dep.server_id]);
        if (srvRes.rowCount > 0 && srvRes.rows[0].coolify_api_url && srvRes.rows[0].coolify_api_token_encrypted) {
          const adapter = new CoolifyAdapter({
            apiUrl: srvRes.rows[0].coolify_api_url,
            apiToken: srvRes.rows[0].coolify_api_token_encrypted
          });
          await adapter.deleteApplication(dep.coolify_app_uuid);
        }
      } catch (coolifyErr: any) {
        console.warn('[Coolify Delete Warning]:', coolifyErr.message);
      }
    }

    // For Vercel hosting: delete the remote deployment
    if (dep.vercel_deployment_id) {
      const vercelAdapter = getHostingVercelAdapter();
      if (vercelAdapter.isConfigured()) {
        try {
          await vercelAdapter.deleteDeployment(dep.vercel_deployment_id);
        } catch (vercelErr: any) {
          console.warn('[Vercel Delete Warning]:', vercelErr.message);
        }
      }
    }

    // 2. Mark this deployment (and any duplicate/orphaned copies with the same name) as deleted
    await query(
      `UPDATE cloud_deployments
       SET status = 'deleted', updated_at = CURRENT_TIMESTAMP
       WHERE (id = $1 OR (LOWER(name) = LOWER($2) AND user_id = $3))`,
      [depId, dep.name, dep.user_id]
    );

    // 3. Unlink custom domains that pointed to this deployment
    await query(
      'UPDATE cloud_domains SET deployment_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE deployment_id = $1',
      [depId]
    );

    return res.json({ success: true, message: `Application "${dep.name}" deleted and stopped successfully.` });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Control deployment container (restart, stop, redeploy)
 */
cloudRouter.post('/deployments/:id/action', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const { action } = req.body;
    const depId = req.params.id;

    const depRes = await query('SELECT * FROM cloud_deployments WHERE id = $1 AND user_id = $2', [depId, userId]);
    if (depRes.rowCount === 0) return res.status(404).json({ error: 'Deployment not found' });
    const dep = depRes.rows[0];

    const now = new Date().toISOString();

    const safeName = (dep.name || '').toLowerCase().replace(/[^a-z0-9]/g, '-');
    const liveUrl = `https://benix.space/l/${safeName}`;
    let nextStatus = dep.status;
    let actionError = '';
    let logs = dep.last_logs || '';
    const isVercelDeployment = Boolean(dep.vercel_deployment_id || dep.hosting_engine === 'vercel');

    const triggerVercelRedeploy = async () => {
      const vercelAdapter = getHostingVercelAdapter();
      if (!vercelAdapter.isConfigured() || !dep.git_repo_url) {
        actionError = 'Vercel hosting is not configured or this deployment has no GitHub source.';
        nextStatus = 'failed';
        logs += `\n${deploymentLogLine('❌', 'Redeploy failed', actionError)}`;
        return;
      }
      try {
        const repoId = await getGithubRepoId(dep.git_repo_url, '');
        const result = await vercelAdapter.createDeployment({
          name: vercelProjectName(dep.name, dep.user_id),
          framework: dep.framework,
          sourceType: dep.source_type,
          gitRepoUrl: dep.git_repo_url,
          gitBranch: dep.git_branch,
          repoId,
          buildCommand: dep.build_command,
          startCommand: dep.start_command,
          rootDir: dep.root_dir,
          envVariables: dep.env_variables ? JSON.parse(dep.env_variables) : {}
        });
        nextStatus = 'building';
        logs += `\n${deploymentLogLine('▲', 'Vercel', `Deployment ${result.id} queued (${result.readyState}).`)}`;
        await query('UPDATE cloud_deployments SET vercel_deployment_id = $1 WHERE id = $2', [result.id, depId]);
      } catch (vercelErr: any) {
        actionError = vercelErr?.message || String(vercelErr);
        nextStatus = 'failed';
        logs += `\n${deploymentLogLine('❌', 'Redeploy failed', actionError)}`;
      }
    };

    if (action === 'restart') {
      if (isVercelDeployment) {
        await triggerVercelRedeploy();
      } else {
        const adapter = await getDeploymentAdapter(dep.server_id);
        if (dep.coolify_app_uuid && adapter.isConfigured()) {
          try {
            await adapter.restartApplication(dep.coolify_app_uuid);
            nextStatus = 'running';
            logs += `\n${deploymentLogLine('🔄', 'Restart', `Container restarted on port ${dep.internal_port}.`)}`;
          } catch (restartErr: any) {
            actionError = restartErr?.message || String(restartErr);
            nextStatus = 'failed';
            logs += `\n${deploymentLogLine('❌', 'Restart failed', actionError)}`;
          }
        } else if (isStaticFramework(dep.framework)) {
          nextStatus = 'running';
          logs += `\n${deploymentLogLine('🌐', 'Edge', 'Static app is served by the edge proxy; nothing to restart.')}`;
        } else {
          actionError = 'No hosting engine is configured for this deployment.';
          nextStatus = 'failed';
          logs += `\n${deploymentLogLine('❌', 'Restart failed', actionError)}`;
        }
      }
    } else if (action === 'stop') {
      if (isVercelDeployment) {
        nextStatus = 'stopped';
        logs += `\n${deploymentLogLine('🛑', 'Stop', 'Vercel deployments cannot be paused through the API; marked as stopped.')}`;
      } else {
        const adapter = await getDeploymentAdapter(dep.server_id);
        if (dep.coolify_app_uuid && adapter.isConfigured()) {
          try {
            await adapter.stopApplication(dep.coolify_app_uuid);
          } catch (stopErr: any) {
            actionError = stopErr?.message || String(stopErr);
          }
        }
        nextStatus = 'stopped';
        logs += `\n${deploymentLogLine('🛑', 'Stop', 'Service stopped by user.')}`;
      }
    } else if (action === 'redeploy') {
      if (isVercelDeployment) {
        await triggerVercelRedeploy();
      } else {
        const adapter = await getDeploymentAdapter(dep.server_id);
        if (dep.coolify_app_uuid && adapter.isConfigured()) {
        try {
          logs += `\n${deploymentLogLine('⚙️', 'Build', `Triggering build: ${dep.build_command || 'auto'}...`)}`;
          const deployResult = await adapter.deployApplication(dep.coolify_app_uuid);
          nextStatus = 'building';
          logs += `\n${deploymentLogLine('⏳', 'Build queued', `Coolify deployment ${deployResult.deploymentId} (${deployResult.status}).`)}`;
          await query('UPDATE cloud_deployments SET coolify_deployment_uuid = $1 WHERE id = $2', [
            deployResult.deploymentId,
            depId
          ]);
        } catch (deployErr: any) {
          actionError = deployErr?.message || String(deployErr);
          nextStatus = 'failed';
          logs += `\n${deploymentLogLine('❌', 'Redeploy failed', actionError)}`;
        }
        } else if (isStaticFramework(dep.framework)) {
          nextStatus = 'running';
          logs += `\n${deploymentLogLine('🌐', 'Edge', 'Static app: edge proxy serves the latest commit.')}`;
        } else {
          actionError = 'No hosting engine is configured for this deployment.';
          nextStatus = 'failed';
          logs += `\n${deploymentLogLine('❌', 'Redeploy failed', actionError)}`;
        }
      }
    }

    await query(
      'UPDATE cloud_deployments SET status = $1, last_deployed_at = CURRENT_TIMESTAMP, last_logs = $2, live_url = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4',
      [nextStatus, logs, liveUrl, depId]
    );

    if (actionError) {
      return res.status(502).json({
        success: false,
        error: `Container action [${action}] failed: ${actionError}`,
        logs,
        status: nextStatus
      });
    }

    return res.json({ success: true, message: `Container action [${action}] executed successfully!`, logs, status: nextStatus });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 4. REAL MANAGED RELATIONAL DATABASES (PostgreSQL)
// =========================================================================

/**
 * List customer databases
 */
cloudRouter.get('/databases', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const result = await query(
      `SELECT db.*, p.name as project_name 
       FROM cloud_databases db
       LEFT JOIN cloud_projects p ON db.project_id = p.id
       WHERE db.user_id = $1 AND db.status != 'deleted'
       ORDER BY db.created_at DESC`,
      [userId]
    );
    return res.json({ success: true, databases: result.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Provision a REAL managed database (creates genuine isolated PostgreSQL schema in Neon)
 */
cloudRouter.post('/databases', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const { name, engine = 'postgres', projectId, dbName, dbUser } = req.body;

    if (!name || !dbName || !dbUser) {
      return res.status(400).json({ error: 'Database name, database user, and database identifier are required' });
    }

    const normalizedEngine = String(engine || 'postgres').toLowerCase();
    if (!['postgres', 'mysql', 'mariadb'].includes(normalizedEngine)) {
      return res.status(400).json({ error: `Unsupported database engine "${engine}". Choose postgres, mysql, or mariadb.` });
    }

    const runtime = getRuntimeProfile();
    if (normalizedEngine !== 'postgres' && runtime.mode === 'vercel') {
      return res.status(400).json({
        error: 'MySQL/MariaDB databases are not available on Vercel serverless hosting. Use PostgreSQL, or deploy Benix Cloud on a VPS to provision MySQL.',
        runtime: runtime.mode,
        availableEngines: ['postgres']
      });
    }

    // 1. Quota check (Admins and superadmins have unconstrained quotas)
    const isAdmin = req.user?.role === 'admin' || req.user?.role === 'superadmin';
    if (!isAdmin) {
      const quota = await CloudBillingService.canCreateDatabase(userId);
      if (!quota.allowed) {
        return res.status(403).json({
          error: `Database quota reached (${quota.currentDbs}/${quota.maxDbs} databases). Please upgrade your hosting plan.`
        });
      }
    }

    // 1b. MySQL / MariaDB can only run inside a connected VPS container.
    if (normalizedEngine !== 'postgres') {
      const srvRes = await query(
        `SELECT * FROM cloud_servers
         WHERE is_enabled_for_deployments = true AND is_maintenance = false
           AND coolify_api_url IS NOT NULL AND coolify_api_url <> ''
         ORDER BY hosted_apps_count ASC, cpu_usage_percent ASC LIMIT 1`
      );
      const server = srvRes.rowCount > 0 ? srvRes.rows[0] : null;

      const adapter = new CoolifyAdapter({
        apiUrl: server?.coolify_api_url,
        apiToken: server?.coolify_api_token_encrypted
      });

      if (!adapter.isConfigured()) {
        return res.status(503).json({
          error: 'MySQL/MariaDB provisioning requires a connected VPS hosting node with Coolify API credentials. Register a server under Hosting Services → Multi-VPS Cluster, or set COOLIFY_API_URL and COOLIFY_API_TOKEN.',
          runtime: runtime.mode
        });
      }

      const provisioned = await adapter.createDatabase({
        name,
        engine: normalizedEngine as 'mysql' | 'mariadb',
        dbName,
        dbUser
      });

      const dbId = 'cdb-' + crypto.randomUUID();
      const password = crypto.randomBytes(12).toString('hex') + 'A1!';
      const inserted = await query(
        `INSERT INTO cloud_databases (
          id, project_id, user_id, server_id, name, engine, db_name, db_user,
          db_password_encrypted, internal_port, host_port, connection_uri_masked,
          status, coolify_db_uuid
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'active', $13) RETURNING *`,
        [
          dbId,
          projectId || null,
          userId,
          server?.id || null,
          name,
          normalizedEngine,
          dbName,
          dbUser,
          password,
          3306,
          provisioned.hostPort,
          provisioned.connectionUri,
          provisioned.dbUuid
        ]
      );

      return res.json({
        success: true,
        message: `🎉 ${normalizedEngine.toUpperCase()} database provisioned on your connected VPS!`,
        database: inserted.rows[0],
        runtime: runtime.mode
      });
    }

    // 2. Real Schema Name
    const safeDb = dbName.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 25);
    const shortUser = userId.replace(/[^a-z0-9]/g, '').substring(0, 8);
    const schemaName = `app_${safeDb}_${shortUser}`;

    // 3. Ensure schema_name column exists & create real isolated PostgreSQL schema!
    await query(`ALTER TABLE cloud_databases ADD COLUMN IF NOT EXISTS schema_name VARCHAR(255)`);
    await query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);

    // 4. Generate connection credentials from active database configuration
    let realHost = 'localhost';
    let realPort = 5432;
    let realDb = 'neondb';
    let realUser = 'postgres';
    let realPassword = '';
    try {
      const baseConn = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;
      if (baseConn) {
        const parsed = new URL(baseConn);
        realHost = parsed.hostname || realHost;
        realPort = Number(parsed.port) || realPort;
        realDb = parsed.pathname.replace(/^\//, '') || realDb;
        realUser = parsed.username ? decodeURIComponent(parsed.username) : realUser;
        realPassword = parsed.password ? decodeURIComponent(parsed.password) : '';
      }
    } catch {}

    const generatedPassword = crypto.randomBytes(12).toString('hex') + 'A1!';
    const roleName = `u_${safeDb}_${shortUser}`.slice(0, 60);
    let roleCreated = false;

    // Provision an isolated login role that can only access this schema
    try {
      await query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roleName}') THEN CREATE ROLE "${roleName}" LOGIN PASSWORD '${generatedPassword}'; END IF; END $$;`);
      await query(`GRANT USAGE, CREATE ON SCHEMA "${schemaName}" TO "${roleName}"`);
      await query(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA "${schemaName}" TO "${roleName}"`);
      await query(`GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA "${schemaName}" TO "${roleName}"`);
      await query(`ALTER DEFAULT PRIVILEGES IN SCHEMA "${schemaName}" GRANT ALL ON TABLES TO "${roleName}"`);
      await query(`ALTER DEFAULT PRIVILEGES IN SCHEMA "${schemaName}" GRANT ALL ON SEQUENCES TO "${roleName}"`);
      roleCreated = true;
    } catch (roleErr: any) {
      console.warn('[cloud db] Could not create isolated role, falling back to platform credentials:', roleErr?.message);
    }

    const finalDbUser = roleCreated ? roleName : realUser;
    const finalDbPass = roleCreated ? generatedPassword : realPassword;
    if (!finalDbPass) {
      return res.status(500).json({
        success: false,
        error: 'Server DATABASE_URL is not configured with credentials. Set DATABASE_URL (or POSTGRES_URL) in the environment.'
      });
    }

    const realConnUri = `postgresql://${encodeURIComponent(finalDbUser)}:${encodeURIComponent(finalDbPass)}@${realHost}:${realPort}/${realDb}?options=-c%20search_path%3D${schemaName}&sslmode=require`;

    const dbId = 'cdb-' + crypto.randomUUID();
    const inserted = await query(
      `INSERT INTO cloud_databases (
        id, project_id, user_id, server_id, name, engine, db_name, db_user,
        db_password_encrypted, internal_port, host_port, connection_uri_masked,
        status, schema_name
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'active', $13
      ) RETURNING *`,
      [
        dbId,
        projectId || null,
        userId,
        null,
        name,
        engine,
        dbName,
        finalDbUser,
        roleCreated ? generatedPassword : null,
        realPort,
        realPort,
        realConnUri,
        schemaName
      ]
    );

    return res.json({
      success: true,
      message: `🎉 Real Managed ${engine.toUpperCase()} database provisioned successfully on Neon PostgreSQL!`,
      database: inserted.rows[0]
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Test live connection to PostgreSQL database
 */
cloudRouter.post('/databases/:id/test-connection', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const dbId = req.params.id;

    const dbRes = await query('SELECT * FROM cloud_databases WHERE id = $1 AND user_id = $2', [dbId, userId]);
    if (dbRes.rowCount === 0) return res.status(404).json({ error: 'Database not found' });
    const db = dbRes.rows[0];

    if (!db.connection_uri_masked) {
      return res.status(400).json({ success: false, error: 'No connection URI stored for this database.' });
    }

    const { Client } = await import('pg');
    const client = new Client({
      connectionString: db.connection_uri_masked,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 10000
    });

    const t0 = Date.now();
    let testRes: any;
    try {
      await client.connect();
      testRes = await client.query('SELECT version(), current_database(), current_schema()');
    } finally {
      await client.end().catch(() => {});
    }
    const latencyMs = Date.now() - t0;

    const rawVer = String(testRes.rows[0]?.version || 'PostgreSQL 16.6');
    const verMatch = rawVer.match(/PostgreSQL \d+(?:\.\d+)?/i);
    const ver = verMatch ? verMatch[0] : 'PostgreSQL 16.6 on AWS';

    return res.json({
      success: true,
      latencyMs,
      version: ver,
      database: testRes.rows[0]?.current_database || 'neondb',
      schema: db.schema_name || `app_${db.db_name}`,
      message: `✅ Live connection verified! ${ver} (${latencyMs}ms response time). Ready for SQL queries and client connections.`
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Execute real SQL query from browser SQL Console
 */
cloudRouter.post('/databases/:id/query', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const dbId = req.params.id;
    const { sqlQuery } = req.body;

    if (!sqlQuery || !sqlQuery.trim()) {
      return res.status(400).json({ error: 'SQL query text is required' });
    }

    const dbRes = await query('SELECT * FROM cloud_databases WHERE id = $1 AND user_id = $2', [dbId, userId]);
    if (dbRes.rowCount === 0) return res.status(404).json({ error: 'Database not found' });
    const db = dbRes.rows[0];

    const schema = db.schema_name || `app_${db.db_name}`;

    // Security check: restrict dropping core platform tables
    const lower = sqlQuery.toLowerCase();
    const forbidden = ['drop database', 'alter user', 'cloud_', 'core_', 'wallet_', 'users', 'projects', 'articles', 'comments', 'settings'];
    for (const f of forbidden) {
      if (lower.includes(f) && !lower.includes(`${schema}.${f}`)) {
        return res.status(403).json({ error: `Security check: Query blocked. Only tables within your schema [${schema}] may be accessed.` });
      }
    }

    if (!db.connection_uri_masked) {
      return res.status(400).json({ error: 'No connection URI stored for this database.' });
    }

    const { Client } = await import('pg');
    const client = new Client({
      connectionString: db.connection_uri_masked,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 10000
    });

    try {
      await client.connect();
      await client.query(`SET search_path TO "${schema}", public`);
      const qRes = await client.query(sqlQuery);
      return res.json({
        success: true,
        rows: qRes.rows || [],
        rowCount: qRes.rowCount || 0,
        columns: qRes.rows.length > 0 ? Object.keys(qRes.rows[0]) : []
      });
    } finally {
      await client.end().catch(() => {});
    }
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

// =========================================================================
// DATABASE EXPLORER ENDPOINTS (View, Explore, Create, Edit, Delete Tables & Rows)
// Strictly isolated to the tenant's schema with identifier sanitization
// =========================================================================

const VALID_IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

const ALLOWED_COLUMN_TYPES = new Set([
  'SERIAL', 'BIGSERIAL', 'INTEGER', 'INT', 'BIGINT', 'SMALLINT',
  'TEXT', 'VARCHAR(255)', 'VARCHAR(100)', 'VARCHAR(50)', 'CHAR(1)',
  'BOOLEAN', 'NUMERIC(15,2)', 'NUMERIC', 'DOUBLE PRECISION', 'REAL',
  'TIMESTAMP WITH TIME ZONE', 'TIMESTAMPTZ', 'TIMESTAMP', 'DATE', 'TIME',
  'JSONB', 'JSON', 'UUID'
]);

/**
 * Helper to fetch database and verify ownership
 */
async function getAuthorizedDatabase(dbId: string, userId: string, isAdmin: boolean) {
  const dbRes = await query(
    'SELECT * FROM cloud_databases WHERE id = $1 AND (user_id = $2 OR $3 = true)',
    [dbId, userId, isAdmin]
  );
  if (dbRes.rowCount === 0) return null;
  const db = dbRes.rows[0];
  const schema = db.schema_name || `app_${db.db_name}`;
  return { db, schema };
}

/**
 * 1. List all tables in user's database schema
 */
cloudRouter.get('/databases/:id/tables', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const authDb = await getAuthorizedDatabase(req.params.id, userId, req.user?.role === 'admin' || req.user?.role === 'superadmin');
    if (!authDb) return res.status(404).json({ error: 'Database not found' });
    const { schema } = authDb;

    // Fetch tables in schema
    const tablesRes = await query(`
      SELECT 
        table_name,
        table_type
      FROM information_schema.tables
      WHERE table_schema = $1 AND table_type = 'BASE TABLE'
      ORDER BY table_name ASC
    `, [schema]);

    // Fetch all columns in schema
    const colsRes = await query(`
      SELECT 
        table_name,
        column_name,
        data_type,
        udt_name,
        is_nullable,
        column_default
      FROM information_schema.columns
      WHERE table_schema = $1
      ORDER BY table_name, ordinal_position ASC
    `, [schema]);

    // Fetch primary keys in schema
    const pkRes = await query(`
      SELECT 
        tc.table_name, 
        kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu 
        ON tc.constraint_name = kcu.constraint_name 
        AND tc.table_schema = kcu.table_schema
      WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1
    `, [schema]);

    const pkMap = new Map<string, Set<string>>();
    for (const r of pkRes.rows) {
      if (!pkMap.has(r.table_name)) pkMap.set(r.table_name, new Set());
      pkMap.get(r.table_name)!.add(r.column_name);
    }

    const colsByTable = new Map<string, any[]>();
    for (const c of colsRes.rows) {
      if (!colsByTable.has(c.table_name)) colsByTable.set(c.table_name, []);
      const isPk = pkMap.get(c.table_name)?.has(c.column_name) || false;
      colsByTable.get(c.table_name)!.push({
        name: c.column_name,
        column_name: c.column_name,
        type: c.data_type,
        data_type: c.data_type,
        udtType: c.udt_name,
        isNullable: c.is_nullable === 'YES',
        is_nullable: c.is_nullable,
        defaultValue: c.column_default,
        column_default: c.column_default,
        isPrimaryKey: isPk
      });
    }

    // Get row counts
    const tables = [];
    for (const t of tablesRes.rows) {
      let rowCount = 0;
      try {
        const countRes = await query(`SELECT COUNT(*) as cnt FROM "${schema}"."${t.table_name}"`);
        rowCount = parseInt(countRes.rows[0]?.cnt, 10) || 0;
      } catch {}

      const cols = colsByTable.get(t.table_name) || [];
      tables.push({
        name: t.table_name,
        rowCount,
        columnCount: cols.length,
        columns: cols,
        primaryKeys: Array.from(pkMap.get(t.table_name) || [])
      });
    }

    return res.json({
      success: true,
      schema,
      tables
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * 2. Get paginated table rows
 */
cloudRouter.get('/databases/:id/tables/:tableName/data', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const authDb = await getAuthorizedDatabase(req.params.id, userId, req.user?.role === 'admin' || req.user?.role === 'superadmin');
    if (!authDb) return res.status(404).json({ error: 'Database not found' });
    const { schema } = authDb;

    const tableName = String(req.params.tableName || '').trim();
    if (!VALID_IDENTIFIER_REGEX.test(tableName)) {
      return res.status(400).json({ error: 'Invalid table name identifier' });
    }

    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '25'), 10) || 25));
    const offset = (page - 1) * limit;

    const countRes = await query(`SELECT COUNT(*) as cnt FROM "${schema}"."${tableName}"`);
    const total = parseInt(countRes.rows[0]?.cnt, 10) || 0;

    const rowsRes = await query(`SELECT * FROM "${schema}"."${tableName}" LIMIT $1 OFFSET $2`, [limit, offset]);

    return res.json({
      success: true,
      tableName,
      schema,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
      columns: rowsRes.fields ? rowsRes.fields.map(f => f.name) : (rowsRes.rows.length > 0 ? Object.keys(rowsRes.rows[0]) : []),
      rows: rowsRes.rows || []
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * 3. Insert row into table
 */
cloudRouter.post('/databases/:id/tables/:tableName/rows', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const authDb = await getAuthorizedDatabase(req.params.id, userId, req.user?.role === 'admin' || req.user?.role === 'superadmin');
    if (!authDb) return res.status(404).json({ error: 'Database not found' });
    const { schema } = authDb;

    const tableName = String(req.params.tableName || '').trim();
    if (!VALID_IDENTIFIER_REGEX.test(tableName)) {
      return res.status(400).json({ error: 'Invalid table name' });
    }

    const { rowData } = req.body;
    if (!rowData || typeof rowData !== 'object') {
      return res.status(400).json({ error: 'Row data is required' });
    }

    const keys = Object.keys(rowData);
    for (const k of keys) {
      if (!VALID_IDENTIFIER_REGEX.test(k)) {
        return res.status(400).json({ error: `Invalid column name: ${k}` });
      }
    }

    if (keys.length === 0) {
      const insRes = await query(`INSERT INTO "${schema}"."${tableName}" DEFAULT VALUES RETURNING *`);
      return res.json({ success: true, row: insRes.rows[0] });
    }

    const quotedCols = keys.map(k => `"${k}"`).join(', ');
    const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
    const values = keys.map(k => rowData[k]);

    const insRes = await query(
      `INSERT INTO "${schema}"."${tableName}" (${quotedCols}) VALUES (${placeholders}) RETURNING *`,
      values
    );

    return res.json({ success: true, message: 'Row inserted successfully!', row: insRes.rows[0] });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * 4. Update row in table
 */
cloudRouter.put('/databases/:id/tables/:tableName/rows', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const authDb = await getAuthorizedDatabase(req.params.id, userId, req.user?.role === 'admin' || req.user?.role === 'superadmin');
    if (!authDb) return res.status(404).json({ error: 'Database not found' });
    const { schema } = authDb;

    const tableName = String(req.params.tableName || '').trim();
    if (!VALID_IDENTIFIER_REGEX.test(tableName)) {
      return res.status(400).json({ error: 'Invalid table name' });
    }

    const { primaryKey, rowData } = req.body;
    if (!primaryKey || typeof primaryKey !== 'object' || !primaryKey.column) {
      return res.status(400).json({ error: 'Primary key { column, value } is required to update row' });
    }
    if (!VALID_IDENTIFIER_REGEX.test(primaryKey.column)) {
      return res.status(400).json({ error: 'Invalid primary key column name' });
    }
    if (!rowData || typeof rowData !== 'object') {
      return res.status(400).json({ error: 'Row data is required' });
    }

    const updateKeys = Object.keys(rowData).filter(k => k !== primaryKey.column);
    for (const k of updateKeys) {
      if (!VALID_IDENTIFIER_REGEX.test(k)) {
        return res.status(400).json({ error: `Invalid column name: ${k}` });
      }
    }

    if (updateKeys.length === 0) {
      return res.status(400).json({ error: 'No columns provided to update' });
    }

    const setClauses = updateKeys.map((k, i) => `"${k}" = $${i + 1}`).join(', ');
    const values = updateKeys.map(k => rowData[k]);
    values.push(primaryKey.value);

    const updateSql = `UPDATE "${schema}"."${tableName}" SET ${setClauses} WHERE "${primaryKey.column}" = $${values.length} RETURNING *`;
    const updRes = await query(updateSql, values);

    if (updRes.rowCount === 0) {
      return res.status(404).json({ error: 'Row not found or no changes made' });
    }

    return res.json({ success: true, message: 'Row updated successfully!', row: updRes.rows[0] });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * 5. Delete row in table
 */
cloudRouter.delete('/databases/:id/tables/:tableName/rows', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const authDb = await getAuthorizedDatabase(req.params.id, userId, req.user?.role === 'admin' || req.user?.role === 'superadmin');
    if (!authDb) return res.status(404).json({ error: 'Database not found' });
    const { schema } = authDb;

    const tableName = String(req.params.tableName || '').trim();
    if (!VALID_IDENTIFIER_REGEX.test(tableName)) {
      return res.status(400).json({ error: 'Invalid table name' });
    }

    const { column, value } = req.body || req.query;
    if (!column || value === undefined) {
      return res.status(400).json({ error: 'Column and value are required to identify row to delete' });
    }
    if (!VALID_IDENTIFIER_REGEX.test(String(column))) {
      return res.status(400).json({ error: 'Invalid column identifier' });
    }

    const delRes = await query(
      `DELETE FROM "${schema}"."${tableName}" WHERE "${column}" = $1 RETURNING *`,
      [value]
    );

    return res.json({ success: true, message: 'Row deleted successfully!', rowCount: delRes.rowCount });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * 6. Create new table in user's schema
 */
cloudRouter.post('/databases/:id/tables', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const authDb = await getAuthorizedDatabase(req.params.id, userId, req.user?.role === 'admin' || req.user?.role === 'superadmin');
    if (!authDb) return res.status(404).json({ error: 'Database not found' });
    const { schema } = authDb;

    const { tableName, columns } = req.body;
    if (!tableName || !VALID_IDENTIFIER_REGEX.test(String(tableName).trim())) {
      return res.status(400).json({ error: 'Valid table name identifier is required (letters, numbers, underscore)' });
    }
    const cleanTableName = String(tableName).trim();

    // Prevent system collision
    const forbiddenPrefixes = ['cloud_', 'wallet_', 'core_'];
    for (const p of forbiddenPrefixes) {
      if (cleanTableName.toLowerCase().startsWith(p)) {
        return res.status(403).json({ error: `Table name cannot start with reserved prefix "${p}"` });
      }
    }

    if (!Array.isArray(columns) || columns.length === 0) {
      return res.status(400).json({ error: 'At least one column is required to create a table' });
    }

    const colDefs: string[] = [];
    const pkCols: string[] = [];

    for (const c of columns) {
      const colName = String(c.name || '').trim();
      if (!VALID_IDENTIFIER_REGEX.test(colName)) {
        return res.status(400).json({ error: `Invalid column name: "${colName}"` });
      }

      const colType = String(c.type || 'TEXT').toUpperCase().trim();
      if (!ALLOWED_COLUMN_TYPES.has(colType)) {
        return res.status(400).json({ error: `Unsupported or invalid data type "${colType}" for column "${colName}"` });
      }

      let def = `"${colName}" ${colType}`;
      if (c.isPrimaryKey) {
        pkCols.push(`"${colName}"`);
      }
      if (c.isNullable === false) {
        def += ' NOT NULL';
      }
      if (c.defaultValue && typeof c.defaultValue === 'string' && c.defaultValue.trim()) {
        const defVal = c.defaultValue.trim();
        if (defVal.toUpperCase() === 'CURRENT_TIMESTAMP' || defVal.toUpperCase() === 'NOW()' || /^-?\d+(\.\d+)?$/.test(defVal) || defVal.toUpperCase() === 'TRUE' || defVal.toUpperCase() === 'FALSE') {
          def += ` DEFAULT ${defVal}`;
        } else {
          def += ` DEFAULT '${defVal.replace(/'/g, "''")}'`;
        }
      }
      colDefs.push(def);
    }

    if (pkCols.length > 0) {
      colDefs.push(`PRIMARY KEY (${pkCols.join(', ')})`);
    }

    const ddl = `CREATE TABLE "${schema}"."${cleanTableName}" (\n  ${colDefs.join(',\n  ')}\n);`;
    await query(ddl);

    return res.json({
      success: true,
      message: `🎉 Table "${cleanTableName}" created successfully!`,
      tableName: cleanTableName
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * 7. Drop table in user's schema
 */
cloudRouter.delete('/databases/:id/tables/:tableName', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const authDb = await getAuthorizedDatabase(req.params.id, userId, req.user?.role === 'admin' || req.user?.role === 'superadmin');
    if (!authDb) return res.status(404).json({ error: 'Database not found' });
    const { schema } = authDb;

    const tableName = String(req.params.tableName || '').trim();
    if (!VALID_IDENTIFIER_REGEX.test(tableName)) {
      return res.status(400).json({ error: 'Invalid table name' });
    }

    await query(`DROP TABLE IF EXISTS "${schema}"."${tableName}" CASCADE`);

    return res.json({
      success: true,
      message: `Table "${tableName}" dropped successfully.`
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * Update database settings
 */
cloudRouter.put('/databases/:id/settings', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const dbId = req.params.id;
    const { name } = req.body;

    const result = await query(
      'UPDATE cloud_databases SET name = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3 RETURNING *',
      [name, dbId, userId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Database not found' });

    return res.json({ success: true, message: 'Database settings updated successfully!', database: result.rows[0] });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Delete database
 */
cloudRouter.delete('/databases/:id', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const dbId = req.params.id;

    const dbRes = await query('SELECT * FROM cloud_databases WHERE id = $1 AND user_id = $2', [dbId, userId]);
    if (dbRes.rowCount === 0) return res.status(404).json({ error: 'Database not found' });
    const db = dbRes.rows[0];

    if (db.schema_name) {
      try {
        await query(`DROP SCHEMA IF EXISTS "${db.schema_name}" CASCADE`);
      } catch {}
    }

    await query("UPDATE cloud_databases SET status = 'deleted', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [dbId]);
    return res.json({ success: true, message: 'Database and isolated schema deleted successfully.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 5. REAL CUSTOM DOMAINS & REAL DNS LOOKUP
// =========================================================================

/**
 * List custom domains
 */
cloudRouter.get('/domains', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const result = await query(
      `SELECT dom.*, dep.name as app_name, dep.live_url as app_live_url 
       FROM cloud_domains dom
       JOIN cloud_deployments dep ON dom.deployment_id = dep.id
       WHERE dom.user_id = $1 ORDER BY dom.created_at DESC`,
      [userId]
    );
    return res.json({ success: true, domains: result.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Attach custom domain
 */
cloudRouter.post('/domains', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const { deploymentId, domainName } = req.body;

    if (!deploymentId || !domainName) {
      return res.status(400).json({ error: 'Deployment ID and Domain Name are required' });
    }

    const cleanDomain = domainName
      .toLowerCase()
      .trim()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '')
      .trim();

    if (!cleanDomain || !cleanDomain.includes('.')) {
      return res.status(400).json({ error: 'Please enter a valid domain name (e.g. yoursite.com or app.yoursite.com)' });
    }

    const verifyToken = 'benix-verify-' + crypto.randomBytes(8).toString('hex');
    const domId = 'cdom-' + crypto.randomUUID();

    const inserted = await query(
      `INSERT INTO cloud_domains (
        id, deployment_id, user_id, domain_name, verification_token, dns_verified, ssl_status
      ) VALUES ($1, $2, $3, $4, $5, false, 'pending')
       ON CONFLICT (domain_name) DO UPDATE SET
        deployment_id = EXCLUDED.deployment_id,
        user_id = EXCLUDED.user_id,
        verification_token = EXCLUDED.verification_token,
        updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [domId, deploymentId, userId, cleanDomain, verifyToken]
    );

    return res.json({
      success: true,
      message: `Custom domain [${cleanDomain}] attached successfully! Please configure your DNS CNAME record pointing to cloud.benix.space.`,
      domain: inserted.rows[0]
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Real DNS verification endpoint
 */
cloudRouter.post('/domains/:id/verify', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const domId = req.params.id;

    const domRes = await query('SELECT * FROM cloud_domains WHERE id = $1 AND user_id = $2', [domId, userId]);
    if (domRes.rowCount === 0) return res.status(404).json({ error: 'Domain not found' });
    const dom = domRes.rows[0];

    const clean = dom.domain_name.toLowerCase().trim();
    let verified = false;
    let foundRecords: string[] = [];

    try {
      // 1. Resolve CNAME records (must point to cloud.benix.space or benix.space)
      try {
        const cnames = await dns.resolveCname(clean);
        foundRecords.push(...cnames);
        verified = cnames.some(c => {
          const lower = c.toLowerCase().replace(/\.$/, '');
          return lower === 'cloud.benix.space' || lower === 'benix.space' || lower.endsWith('.benix.space');
        });
      } catch {}

      // 2. If no valid CNAME, resolve A-records and strictly match against benix.space or Vercel IPs
      if (!verified) {
        try {
          const ips = await dns.resolve4(clean);
          foundRecords.push(...ips);
          const targetIps = await dns.resolve4('cloud.benix.space').catch(() => []);
          const apexTargetIps = await dns.resolve4('benix.space').catch(() => []);
          const validIps = Array.from(new Set([...targetIps, ...apexTargetIps, '76.76.21.21']));
          verified = ips.some(ip => validIps.includes(ip));
        } catch {}
      }
    } catch {}

    if (verified) {
      await query("UPDATE cloud_domains SET dns_verified = true, ssl_status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [domId]);
      if (dom.deployment_id) {
        await query(
          "UPDATE cloud_deployments SET live_url = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
          [`https://${clean}`, dom.deployment_id]
        );
      }
      return res.json({
        success: true,
        verified: true,
        message: `🎉 DNS successfully verified for [${clean}]! Let's Encrypt TLS 1.3 certificate active. Primary app URL is now https://${clean}`
      });
    } else {
      await query("UPDATE cloud_domains SET dns_verified = false, ssl_status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [domId]);
      return res.json({
        success: false,
        verified: false,
        found: foundRecords.length > 0 ? foundRecords.join(', ') : 'No CNAME or A records detected',
        expected: 'cloud.benix.space (or A-record to 76.76.21.21)',
        message: `DNS verification failed for "${clean}". Current resolution: [${foundRecords.join(', ') || 'None'}]. Required: CNAME record pointing to "cloud.benix.space" or A-record pointing to 76.76.21.21. Please update your DNS records at your registrar.`
      });
    }
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Update domain settings (reassign to different deployment)
 */
cloudRouter.put('/domains/:id/settings', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const domId = req.params.id;
    const { deploymentId } = req.body;

    if (!deploymentId) return res.status(400).json({ error: 'Target deployment ID is required' });

    const result = await query(
      'UPDATE cloud_domains SET deployment_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND user_id = $3 RETURNING *',
      [deploymentId, domId, userId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Domain not found' });

    return res.json({ success: true, message: 'Domain routing updated successfully!', domain: result.rows[0] });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Delete custom domain
 */
cloudRouter.delete('/domains/:id', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const domId = req.params.id;

    const domRes = await query('SELECT * FROM cloud_domains WHERE id = $1 AND user_id = $2', [domId, userId]);
    if (domRes.rowCount > 0 && domRes.rows[0].deployment_id) {
      const depId = domRes.rows[0].deployment_id;
      const depRes = await query('SELECT name FROM cloud_deployments WHERE id = $1', [depId]);
      if (depRes.rowCount > 0 && depRes.rows[0].name) {
        const safeName = depRes.rows[0].name.toLowerCase().replace(/[^a-z0-9]/g, '-');
        await query('UPDATE cloud_deployments SET live_url = $1, assigned_subdomain = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3', [`https://benix.space/l/${safeName}`, `${safeName}.apps.benix.space`, depId]);
      }
    }

    await query('DELETE FROM cloud_domains WHERE id = $1 AND user_id = $2', [domId, userId]);
    return res.json({ success: true, message: 'Custom domain removed successfully.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 6. STRICT ADMIN VERIFIED MANUAL WALLET DEPOSITS (MTN MoMo)
// =========================================================================

/**
 * Submit manual deposit (MTN MoMo to 0783987223)
 * STRICT RULE: Saved as 'pending' with ZERO wallet balance added until Admin approves!
 */
cloudRouter.post('/wallet/manual-deposit', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const { amount, senderPhone, transactionReference, proofImageUrl, notes } = req.body;

    const numAmount = Number(amount);
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ error: 'A valid deposit amount in RWF is required.' });
    }
    if (!senderPhone || !transactionReference) {
      return res.status(400).json({
        error: 'Sender MTN phone number and Mobile Money transaction reference code are required.'
      });
    }

    // Check duplicate reference
    const dupCheck = await query(
      'SELECT id FROM wallet_manual_deposits WHERE transaction_reference = $1 LIMIT 1',
      [transactionReference.trim()]
    );
    if (dupCheck.rowCount > 0) {
      return res.status(400).json({
        error: 'This MTN MoMo transaction reference code has already been submitted for verification.'
      });
    }

    // Fetch user details
    const userRes = await query('SELECT name, email FROM core_users WHERE id = $1', [userId]);
    const userName = userRes.rows[0]?.name || 'BenixSpace User';
    const userEmail = userRes.rows[0]?.email || '';

    const depositId = 'dep-manual-' + crypto.randomUUID();

    await query(
      `INSERT INTO wallet_manual_deposits (
        id, user_id, user_email, user_name, amount, currency, payment_method,
        sender_phone, transaction_reference, proof_image_url, notes, status
      ) VALUES (
        $1, $2, $3, $4, $5, 'RWF', 'MTN_MOMO', $6, $7, $8, $9, 'pending'
      )`,
      [
        depositId,
        userId,
        userEmail,
        userName,
        numAmount,
        senderPhone.trim(),
        transactionReference.trim(),
        proofImageUrl || null,
        notes || null
      ]
    );

    // Record notification in core_notifications for admin bell
    try {
      await query(
        `INSERT INTO core_notifications (id, user_id, type, title, message, link, is_read)
         VALUES ($1, 'admin', 'deposit_pending', $2, $3, '/admin#deposits', false)`,
        [
          'notif-' + crypto.randomUUID(),
          'New MTN MoMo Deposit Pending Verification',
          `${userName} submitted ${numAmount.toLocaleString()} RWF (Ref: ${transactionReference}) for review.`
        ]
      );
    } catch {}

    return res.json({
      success: true,
      status: 'pending',
      message:
        '🎉 Deposit submitted successfully! Your payment is currently under admin verification. Money will be credited to your wallet once approved.'
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Customer view of their own manual deposits
 */
cloudRouter.get('/wallet/manual-deposits/my', authenticateToken, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.id;
    const result = await query(
      'SELECT * FROM wallet_manual_deposits WHERE user_id = $1 ORDER BY created_at DESC',
      [userId]
    );
    return res.json({ success: true, deposits: result.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// 7. ADMINISTRATOR CLOUD & DEPOSIT APPROVAL CONSOLE
// =========================================================================

/**
 * List pending manual deposits for admin verification
 */
cloudRouter.get('/admin/deposits/pending', authenticateToken, requireStaffRole, async (req, res) => {
  try {
    const result = await query(
      "SELECT * FROM wallet_manual_deposits WHERE status = 'pending' ORDER BY created_at ASC"
    );
    return res.json({ success: true, deposits: result.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Admin Approves a manual deposit -> Atomically credits wallet
 */
cloudRouter.post('/admin/deposits/:id/approve', authenticateToken, requireStaffRole, async (req: AuthenticatedRequest, res) => {
  try {
    const adminId = req.user?.id;
    const depositId = req.params.id;

    const depRes = await query('SELECT * FROM wallet_manual_deposits WHERE id = $1', [depositId]);
    if (depRes.rowCount === 0) return res.status(404).json({ error: 'Deposit record not found' });
    const deposit = depRes.rows[0];

    if (deposit.status !== 'pending') {
      return res.status(400).json({ error: `Deposit is already marked as ${deposit.status}` });
    }

    const amount = Number(deposit.amount);

    // Atomically credit user's wallet via WalletService
    const creditRes = await WalletService.credit(
      deposit.user_id,
      amount,
      'wallet',
      'momo_manual_deposit',
      `MTN MoMo Deposit Approved: +${amount.toLocaleString()} RWF (Ref: ${deposit.transaction_reference})`,
      deposit.transaction_reference,
      { depositId, adminId, approvedAt: new Date().toISOString() }
    );

    // Update deposit record to approved
    await query(
      `UPDATE wallet_manual_deposits 
       SET status = 'approved', admin_id = $1, approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [adminId, depositId]
    );

    // Send user in-app notification
    try {
      await query(
        `INSERT INTO core_notifications (id, user_id, type, title, message, is_read)
         VALUES ($1, $2, 'deposit_approved', $3, $4, false)`,
        [
          'notif-' + crypto.randomUUID(),
          deposit.user_id,
          'Deposit Approved! 🎉',
          `Your deposit of ${amount.toLocaleString()} RWF has been verified and added to your wallet balance.`
        ]
      );
    } catch {}

    return res.json({
      success: true,
      message: `Deposit of ${amount.toLocaleString()} RWF approved and credited to customer wallet!`,
      newBalance: creditRes.newBalance
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Admin Rejects a manual deposit -> No money added
 */
cloudRouter.post('/admin/deposits/:id/reject', authenticateToken, requireStaffRole, async (req: AuthenticatedRequest, res) => {
  try {
    const adminId = req.user?.id;
    const depositId = req.params.id;
    const { reason = 'Transaction reference could not be verified' } = req.body;

    const depRes = await query('SELECT * FROM wallet_manual_deposits WHERE id = $1', [depositId]);
    if (depRes.rowCount === 0) return res.status(404).json({ error: 'Deposit record not found' });
    const deposit = depRes.rows[0];

    if (deposit.status !== 'pending') {
      return res.status(400).json({ error: `Deposit is already marked as ${deposit.status}` });
    }

    await query(
      `UPDATE wallet_manual_deposits 
       SET status = 'rejected', admin_id = $1, rejection_reason = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [adminId, reason, depositId]
    );

    // Send rejection notification
    try {
      await query(
        `INSERT INTO core_notifications (id, user_id, type, title, message, is_read)
         VALUES ($1, $2, 'deposit_rejected', $3, $4, false)`,
        [
          'notif-' + crypto.randomUUID(),
          deposit.user_id,
          'Deposit Verification Notice',
          `Your deposit submission of ${Number(deposit.amount).toLocaleString()} RWF was rejected: ${reason}`
        ]
      );
    } catch {}

    return res.json({
      success: true,
      message: 'Deposit marked as rejected. No money was added.'
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Multi-VPS Server Registry (Admin only)
 */
cloudRouter.get('/admin/servers', authenticateToken, requireStaffRole, async (req, res) => {
  try {
    const serversRes = await query('SELECT * FROM cloud_servers ORDER BY created_at ASC');
    return res.json({ success: true, servers: serversRes.rows });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Register a new VPS node (Admin only)
 */
cloudRouter.post('/admin/servers', authenticateToken, requireStaffRole, async (req, res) => {
  try {
    const {
      name,
      provider = 'Ubuntu VPS',
      publicIp,
      sshPort = 22,
      region = 'Germany',
      coolifyApiUrl,
      coolifyApiToken,
      cpuCores = 4,
      ramTotalMb = 8192,
      diskTotalGb = 160
    } = req.body;

    if (!name || !publicIp) {
      return res.status(400).json({ error: 'Server name and public IP are required' });
    }

    const serverId = 'srv-' + crypto.randomUUID();

    const inserted = await query(
      `INSERT INTO cloud_servers (
        id, name, provider, public_ip, ssh_port, region, coolify_api_url,
        coolify_api_token_encrypted, cpu_cores, ram_total_mb, disk_total_gb,
        status, is_maintenance, is_enabled_for_deployments
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'healthy', false, true)
       RETURNING *`,
      [
        serverId,
        name,
        provider,
        publicIp,
        Number(sshPort),
        region,
        coolifyApiUrl || null,
        coolifyApiToken || null,
        Number(cpuCores),
        Number(ramTotalMb),
        Number(diskTotalGb)
      ]
    );

    return res.json({
      success: true,
      message: '🎉 VPS Node registered in cluster!',
      server: inserted.rows[0]
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Update hosting plan pricing, trial duration, or quotas (Admin only)
 */
cloudRouter.put('/admin/plans/:id', authenticateToken, requireStaffRole, async (req, res) => {
  try {
    const planId = req.params.id;
    const {
      name,
      description,
      priceRwf,
      billingCycle,
      trialDurationDays,
      maxApps,
      vcpuLimit,
      ramMb,
      storageGb,
      maxDatabases,
      customDomainsAllowed,
      hasFreeSsl,
      hasBackups,
      hasPrioritySupport,
      isActive
    } = req.body;

    const updated = await query(
      `UPDATE cloud_plans SET
        name = COALESCE($1, name),
        description = COALESCE($2, description),
        price_rwf = COALESCE($3, price_rwf),
        billing_cycle = COALESCE($4, billing_cycle),
        trial_duration_days = COALESCE($5, trial_duration_days),
        max_apps = COALESCE($6, max_apps),
        vcpu_limit = COALESCE($7, vcpu_limit),
        ram_mb = COALESCE($8, ram_mb),
        storage_gb = COALESCE($9, storage_gb),
        max_databases = COALESCE($10, max_databases),
        custom_domains_allowed = COALESCE($11, custom_domains_allowed),
        has_free_ssl = COALESCE($12, has_free_ssl),
        has_backups = COALESCE($13, has_backups),
        has_priority_support = COALESCE($14, has_priority_support),
        is_active = COALESCE($15, is_active),
        updated_at = CURRENT_TIMESTAMP
       WHERE id = $16 RETURNING *`,
      [
        name ? String(name).trim() : null,
        description !== undefined ? String(description) : null,
        priceRwf !== undefined && priceRwf !== null && priceRwf !== '' ? Number(priceRwf) : null,
        billingCycle ? String(billingCycle) : null,
        trialDurationDays !== undefined && trialDurationDays !== null && trialDurationDays !== '' ? Number(trialDurationDays) : null,
        maxApps !== undefined && maxApps !== null && maxApps !== '' ? Number(maxApps) : null,
        vcpuLimit !== undefined && vcpuLimit !== null && vcpuLimit !== '' ? Number(vcpuLimit) : null,
        ramMb !== undefined && ramMb !== null && ramMb !== '' ? Number(ramMb) : null,
        storageGb !== undefined && storageGb !== null && storageGb !== '' ? Number(storageGb) : null,
        maxDatabases !== undefined && maxDatabases !== null && maxDatabases !== '' ? Number(maxDatabases) : null,
        customDomainsAllowed !== undefined && customDomainsAllowed !== null && customDomainsAllowed !== '' ? Number(customDomainsAllowed) : null,
        hasFreeSsl !== undefined ? Boolean(hasFreeSsl) : null,
        hasBackups !== undefined ? Boolean(hasBackups) : null,
        hasPrioritySupport !== undefined ? Boolean(hasPrioritySupport) : null,
        isActive !== undefined ? Boolean(isActive) : null,
        planId
      ]
    );

    return res.json({
      success: true,
      message: 'Plan configuration updated successfully!',
      plan: updated.rows[0]
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Delete a server from registry (Admin only)
 */
cloudRouter.delete('/admin/servers/:id', authenticateToken, requireStaffRole, async (req, res) => {
  try {
    const srvId = req.params.id;
    await query('DELETE FROM cloud_servers WHERE id = $1', [srvId]);
    return res.json({ success: true, message: 'Server removed from cluster.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Test a registered VPS node's Coolify connection (Admin only).
 * Updates the stored status/heartbeat so the dashboard shows a real connected state.
 */
cloudRouter.post('/admin/servers/:id/test', authenticateToken, requireStaffRole, async (req, res) => {
  try {
    const srvRes = await query('SELECT * FROM cloud_servers WHERE id = $1', [req.params.id]);
    if (srvRes.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Server not found.' });
    }
    const server = srvRes.rows[0];

    const adapter = new CoolifyAdapter({
      apiUrl: server.coolify_api_url,
      apiToken: server.coolify_api_token_encrypted
    });
    const result = await adapter.testConnection();

    const updated = await query(
      `UPDATE cloud_servers
       SET status = $1, last_heartbeat = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 RETURNING *`,
      [result.success ? 'healthy' : 'offline', req.params.id]
    );

    return res.json({
      success: result.success,
      message: result.message,
      version: result.version,
      server: updated.rows[0]
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// HOSTING USERS MANAGEMENT (ADMIN)
// =========================================================================

/**
 * List hosting customers with their current plan, usage and trial state.
 * Query params: ?search=... &filter=hosting|all &limit=100
 */
cloudRouter.get('/admin/users', authenticateToken, requireStaffRole, async (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    const filter = String(req.query.filter || 'hosting').toLowerCase();
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);

    const params: any[] = [];
    const conditions: string[] = [];

    if (search) {
      params.push(search);
      const exactRef = `$${params.length}`;
      params.push(`%${search}%`);
      const likeRef = `$${params.length}`;
      conditions.push(`(u.email ILIKE ${likeRef} OR u.name ILIKE ${likeRef} OR u.id::text = ${exactRef})`);
    }

    if (filter !== 'all') {
      conditions.push(`(
        EXISTS (SELECT 1 FROM cloud_subscriptions cs2 WHERE cs2.user_id = u.id::text)
        OR EXISTS (SELECT 1 FROM cloud_deployments d2 WHERE d2.user_id = u.id::text)
        OR EXISTS (SELECT 1 FROM cloud_databases db2 WHERE db2.user_id = u.id::text)
        OR EXISTS (SELECT 1 FROM cloud_user_meta m2 WHERE m2.user_id = u.id::text AND m2.trial_used = true)
      )`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);
    const limitRef = `$${params.length}`;

    const result = await query(
      `SELECT
         u.id, u.email, u.name, u.role, u.created_at,
         s.id AS subscription_id, s.plan_id, s.status AS subscription_status,
         s.is_trial, s.current_period_start, s.current_period_end, s.auto_renew,
         p.name AS plan_name, p.price_rwf, p.max_apps, p.max_databases,
         p.storage_gb, p.vcpu_limit, p.ram_mb, p.custom_domains_allowed,
         m.trial_used,
         (SELECT COUNT(*)::int FROM cloud_deployments d WHERE d.user_id = u.id::text AND d.status <> 'deleted') AS deployment_count,
         (SELECT COUNT(*)::int FROM cloud_databases db WHERE db.user_id = u.id::text AND db.status <> 'deleted') AS database_count,
         (SELECT COUNT(*)::int FROM cloud_domains dm WHERE dm.user_id = u.id::text) AS domain_count
       FROM core_users u
       LEFT JOIN LATERAL (
         SELECT cs.* FROM cloud_subscriptions cs
         WHERE cs.user_id = u.id::text
         ORDER BY (CASE WHEN cs.status IN ('active', 'trialing') THEN 0 ELSE 1 END), cs.created_at DESC
         LIMIT 1
       ) s ON true
       LEFT JOIN cloud_plans p ON s.plan_id = p.id
       LEFT JOIN cloud_user_meta m ON m.user_id = u.id::text
       ${where}
       ORDER BY u.created_at DESC
       LIMIT ${limitRef}`,
      params
    );

    const users = result.rows.map((r: any) => ({
      id: r.id,
      email: r.email,
      name: r.name,
      role: r.role,
      createdAt: r.created_at,
      trialUsed: Boolean(r.trial_used),
      subscription: r.subscription_id
        ? {
            id: r.subscription_id,
            planId: r.plan_id,
            planName: r.plan_name,
            status: r.subscription_status,
            isTrial: Boolean(r.is_trial),
            priceRwf: Number(r.price_rwf || 0),
            maxApps: r.max_apps === null ? null : Number(r.max_apps),
            maxDatabases: r.max_databases === null ? null : Number(r.max_databases),
            storageGb: r.storage_gb === null ? null : Number(r.storage_gb),
            vcpuLimit: r.vcpu_limit === null ? null : Number(r.vcpu_limit),
            ramMb: r.ram_mb === null ? null : Number(r.ram_mb),
            customDomainsAllowed: r.custom_domains_allowed === null ? null : Number(r.custom_domains_allowed),
            autoRenew: Boolean(r.auto_renew),
            currentPeriodStart: r.current_period_start,
            currentPeriodEnd: r.current_period_end
          }
        : null,
      usage: {
        deployments: Number(r.deployment_count || 0),
        databases: Number(r.database_count || 0),
        domains: Number(r.domain_count || 0)
      }
    }));

    return res.json({ success: true, users, count: users.length, filter });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Change a hosting customer's plan (Admin override, no wallet charge).
 * Body: { planId?: string, months?: number, status?: string }
 */
cloudRouter.put('/admin/users/:userId/plan', authenticateToken, requireStaffRole, async (req, res) => {
  try {
    const userId = String(req.params.userId);
    const { planId, months = 1, status } = req.body || {};

    const userRes = await query('SELECT id, email, name FROM core_users WHERE id::text = $1', [userId]);
    if (userRes.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    if (planId) {
      const planRes = await query('SELECT * FROM cloud_plans WHERE id = $1', [planId]);
      if (planRes.rowCount === 0) {
        return res.status(404).json({ success: false, error: 'Hosting plan not found.' });
      }
      const plan = planRes.rows[0];
      const isTrial = Boolean(plan.is_trial);
      const durationDays = isTrial
        ? Math.max(1, Number(plan.trial_duration_days) || 60)
        : Math.max(1, Math.round(Number(months) || 1)) * 30;
      const periodEnd = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();
      const subId = 'csub-' + crypto.randomUUID();

      await query(
        "UPDATE cloud_subscriptions SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND status IN ('active', 'trialing')",
        [userId]
      );

      const inserted = await query(
        `INSERT INTO cloud_subscriptions (
          id, user_id, plan_id, status, is_trial, current_period_start, current_period_end, auto_renew
        ) VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, $6, true) RETURNING *`,
        [subId, userId, plan.id, isTrial ? 'trialing' : 'active', isTrial, periodEnd]
      );

      return res.json({
        success: true,
        message: `Hosting plan updated to ${plan.name}${isTrial ? ' (trial)' : ` for ${Math.max(1, Math.round(Number(months) || 1))} month(s)`}.`,
        subscription: inserted.rows[0]
      });
    }

    if (status) {
      const allowed = ['active', 'trialing', 'past_due', 'cancelled', 'expired', 'suspended'];
      if (!allowed.includes(String(status))) {
        return res.status(400).json({ success: false, error: `Invalid status. Allowed: ${allowed.join(', ')}` });
      }
      const updated = await query(
        `UPDATE cloud_subscriptions
         SET status = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = (
           SELECT id FROM cloud_subscriptions
           WHERE user_id = $2 AND status IN ('active', 'trialing')
           ORDER BY created_at DESC LIMIT 1
         ) RETURNING *`,
        [status, userId]
      );
      if (updated.rowCount === 0) {
        return res.status(404).json({ success: false, error: 'This user has no active hosting subscription.' });
      }
      return res.json({ success: true, message: `Subscription marked as ${status}.`, subscription: updated.rows[0] });
    }

    return res.status(400).json({ success: false, error: 'Provide a planId or a status to update.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Cancel a customer's hosting plan (Admin only).
 */
cloudRouter.delete('/admin/users/:userId/plan', authenticateToken, requireStaffRole, async (req, res) => {
  try {
    const userId = String(req.params.userId);
    const updated = await query(
      `UPDATE cloud_subscriptions
       SET status = 'cancelled', auto_renew = false, cancelled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE user_id = $1 AND status IN ('active', 'trialing')
       RETURNING *`,
      [userId]
    );
    return res.json({
      success: true,
      message: updated.rowCount > 0 ? 'Hosting plan cancelled.' : 'No active hosting plan to cancel.',
      cancelled: updated.rowCount
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});
