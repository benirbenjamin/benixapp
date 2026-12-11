/**
 * Runtime / hosting environment detection.
 *
 * Benix Cloud runs in two very different environments:
 *  - `vercel`: stateless serverless functions. Only the shared Neon PostgreSQL
 *    database is reachable, so customer databases are isolated schemas inside
 *    the platform database. MySQL/MariaDB cannot run here.
 *  - `vps`: a long lived Node process (VPS / cPanel / local). It can reach the
 *    platform database and, when Coolify is connected, it can also provision
 *    MySQL/MariaDB containers for customers.
 */

export type RuntimeMode = 'vercel' | 'vps';

export interface RuntimeProfile {
  mode: RuntimeMode;
  isServerless: boolean;
  isLocal: boolean;
  label: string;
  vercelEnv: string | null;
  region: string | null;
  nodeEnv: string;
  database: {
    configured: boolean;
    postgres: boolean;
    mysql: boolean;
    mariadb: boolean;
    postgresStrategy: 'shared-postgres-schema';
    mysqlStrategy: 'coolify-vps' | 'unavailable';
    mysqlProvisionable: boolean;
  };
  deployments: {
    staticSites: boolean;
    dynamicApps: boolean;
    engine: 'edge-static-proxy' | 'coolify-vps' | 'vercel';
    requiresConnectedServerForDynamicApps: boolean;
  };
  coolify: {
    configured: boolean;
    apiUrl: string | null;
  };
  vercel: {
    configured: boolean;
    teamId: string | null;
    projectPrefix: string;
  };
}

function readEnv(key: string): string {
  return String(process.env[key] || '').trim();
}

function hasDatabaseConfig(): boolean {
  return Boolean(readEnv('DATABASE_URL') || readEnv('POSTGRES_URL') || readEnv('POSTGRES_URL_NON_POOLING'));
}

export function detectRuntimeMode(): RuntimeMode {
  const forced = (readEnv('BENIX_HOST_MODE') || readEnv('HOSTING_MODE')).toLowerCase();
  if (forced === 'vercel' || forced === 'serverless') return 'vercel';
  if (forced === 'vps' || forced === 'standalone' || forced === 'self-hosted') return 'vps';

  if (readEnv('VERCEL') || readEnv('VERCEL_ENV') || readEnv('NOW_REGION')) {
    return 'vercel';
  }

  // By default, a plain Node process is treated as a self-hosted VPS runtime.
  return 'vps';
}

export function getRuntimeProfile(): RuntimeProfile {
  const mode = detectRuntimeMode();
  const isServerless = mode === 'vercel';
  const coolifyApiUrl = readEnv('COOLIFY_API_URL');
  const coolifyToken = readEnv('COOLIFY_API_TOKEN');
  const coolifyConfigured = Boolean(coolifyApiUrl && coolifyToken);
  const vercelToken = readEnv('VERCEL_TOKEN') || readEnv('VERCEL_ACCESS_TOKEN');
  const vercelConfigured = Boolean(vercelToken);
  const databaseConfigured = hasDatabaseConfig();

  // MySQL/MariaDB can only be provisioned from a long lived VPS runtime.
  const mysqlMode = mode === 'vps';

  return {
    mode,
    isServerless,
    isLocal: mode === 'vps' && readEnv('NODE_ENV') !== 'production',
    label: isServerless ? 'Vercel Serverless' : 'VPS / Self-Hosted',
    vercelEnv: readEnv('VERCEL_ENV') || null,
    region: readEnv('VERCEL_REGION') || readEnv('NOW_REGION') || null,
    nodeEnv: readEnv('NODE_ENV') || 'development',
    database: {
      configured: databaseConfigured,
      postgres: true,
      mysql: mysqlMode,
      mariadb: mysqlMode,
      postgresStrategy: 'shared-postgres-schema',
      mysqlStrategy: mysqlMode ? 'coolify-vps' : 'unavailable',
      mysqlProvisionable: mysqlMode && coolifyConfigured
    },
    deployments: {
      // Static sites can always be served by the platform edge proxy.
      staticSites: true,
      // Dynamic apps can run on Coolify (VPS) or deploy natively to Vercel.
      dynamicApps: coolifyConfigured || vercelConfigured || !isServerless,
      engine: coolifyConfigured ? 'coolify-vps' : vercelConfigured ? 'vercel' : 'edge-static-proxy',
      requiresConnectedServerForDynamicApps: !coolifyConfigured && !vercelConfigured
    },
    coolify: {
      configured: coolifyConfigured,
      apiUrl: coolifyApiUrl || null
    },
    vercel: {
      configured: vercelConfigured,
      teamId: readEnv('VERCEL_TEAM_ID') || null,
      projectPrefix: readEnv('VERCEL_PROJECT_PREFIX') || 'benix'
    }
  };
}

/**
 * Sanitized readiness summary (no secret values) suitable for public status
 * endpoints and admin dashboards.
 */
export function getEnvironmentReadiness() {
  const configured = (keys: string[]) => keys.some((key) => Boolean(readEnv(key)));

  return {
    database: configured(['DATABASE_URL', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING']),
    auth: configured(['JWT_SECRET', 'AUTH_SECRET']),
    email: configured(['RESEND_API_KEY']) || (configured(['SMTP_HOST']) && configured(['SMTP_USER']) && configured(['SMTP_PASS'])),
    storage: configured(['R2_ENDPOINT']) && configured(['R2_ACCESS_KEY_ID']) && configured(['R2_SECRET_ACCESS_KEY']),
    payments:
      (configured(['FLUTTERWAVE_SECRET_KEY']) || configured(['FLUTTERWAVE_PUBLIC_KEY'])) &&
      configured(['PAWAPAY_API_TOKEN']),
    coolify: configured(['COOLIFY_API_URL']) && configured(['COOLIFY_API_TOKEN']),
    vercel: configured(['VERCEL_TOKEN', 'VERCEL_ACCESS_TOKEN']),
    cron: configured(['CRON_SECRET']),
    appUrl: configured(['APP_URL'])
  };
}
