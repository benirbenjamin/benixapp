import axios from 'axios';

/**
 * Native Vercel hosting adapter.
 *
 * This lets Benix Cloud deploy customer GitHub projects directly to the
 * platform's Vercel account/team, even when the control plane itself is running
 * on Vercel and no Coolify VPS is connected.
 */

export interface VercelAdapterConfig {
  token?: string;
  teamId?: string;
  projectPrefix?: string;
}

export interface VercelDeploymentParams {
  name: string;
  framework: string;
  sourceType: 'github' | 'zip';
  gitRepoUrl?: string;
  gitBranch?: string;
  repoId?: number | string;
  buildCommand?: string;
  startCommand?: string;
  outputDirectory?: string;
  rootDir?: string;
  envVariables?: Record<string, string>;
}

export interface VercelDeploymentInfo {
  id: string;
  url: string;
  projectId?: string;
  readyState: string;
  createdAt?: number;
  buildingAt?: number;
  errorMessage?: string;
}

function slugify(value: string): string {
  return String(value || 'app')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/(^-|-$)+/g, '')
    .slice(0, 60) || 'app';
}

export class VercelAdapter {
  private token: string;
  private teamId: string;
  private projectPrefix: string;
  private baseUrl = 'https://api.vercel.com';

  constructor(config?: VercelAdapterConfig) {
    this.token = String(config?.token || process.env.VERCEL_TOKEN || process.env.VERCEL_ACCESS_TOKEN || '').trim();
    this.teamId = String(config?.teamId || process.env.VERCEL_TEAM_ID || '').trim();
    this.projectPrefix = String(config?.projectPrefix || process.env.VERCEL_PROJECT_PREFIX || 'benix').trim();
  }

  isConfigured(): boolean {
    return Boolean(this.token);
  }

  private getHeaders() {
    return {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': 'application/json'
    };
  }

  private withTeam(path: string): string {
    if (!this.teamId) return path;
    return `${path}${path.includes('?') ? '&' : '?'}teamId=${encodeURIComponent(this.teamId)}`;
  }

  private describeError(error: any): string {
    const status = error?.response?.status;
    const body = error?.response?.data;
    const message =
      (body && typeof body === 'object' ? body.error?.message || body.message || body.error || JSON.stringify(body) : body) ||
      error?.message ||
      'Unknown Vercel API error';
    return status ? `Vercel API ${status}: ${message}` : String(message);
  }

  private frameworkSlug(framework: string): string | undefined {
    const key = String(framework || '').toLowerCase();
    const map: Record<string, string> = {
      nodejs: 'other',
      nextjs: 'nextjs',
      react: 'create-react-app',
      static: 'other',
      python: 'python',
      docker: 'docker'
    };
    return map[key];
  }

  private parseGithubRepo(url: string): { org: string; repo: string } {
    const match =
      String(url || '').match(/github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?/i) ||
      String(url || '').match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (!match) throw new Error('Invalid GitHub repository URL for Vercel deployment.');
    return { org: match[1], repo: match[2].replace(/\.git$/, '') };
  }

  /**
   * Create a new Vercel deployment from a GitHub repository.
   */
  async createDeployment(params: VercelDeploymentParams): Promise<VercelDeploymentInfo> {
    if (!this.isConfigured()) {
      throw new Error('VERCEL_TOKEN is not configured. Add it to the environment to enable Vercel hosting.');
    }
    if (params.sourceType !== 'github' || !params.gitRepoUrl) {
      throw new Error('Vercel hosting supports GitHub repositories. Use a VPS/Coolify node for ZIP archives.');
    }

    const { org, repo } = this.parseGithubRepo(params.gitRepoUrl);
    const projectName = `${this.projectPrefix}-${slugify(params.name)}`.slice(0, 100);
    const env = Object.entries(params.envVariables || {})
      .filter(([key]) => key && key.trim())
      .map(([key, value]) => ({
        key: key.trim(),
        value: String(value ?? ''),
        target: ['production', 'preview'],
        type: 'plain'
      }));

    const body: any = {
      name: projectName,
      target: 'production',
      gitSource: {
        type: 'github',
        org,
        repo,
        ref: params.gitBranch || 'main',
        ...(params.repoId ? { repoId: params.repoId } : {})
      },
      projectSettings: {
        ...(this.frameworkSlug(params.framework) ? { framework: this.frameworkSlug(params.framework) } : {}),
        ...(params.buildCommand ? { buildCommand: params.buildCommand } : {}),
        ...(params.outputDirectory ? { outputDirectory: params.outputDirectory } : {}),
        ...(params.rootDir && params.rootDir !== '/' ? { rootDirectory: params.rootDir } : {})
      },
      ...(env.length > 0 ? { env } : {})
    };

    try {
      const response = await axios.post(this.withTeam(`${this.baseUrl}/v13/deployments`), body, {
        headers: this.getHeaders(),
        timeout: 30000
      });
      const data = response.data || {};
      if (!data.id) {
        throw new Error('Vercel did not return a deployment ID.');
      }
      return {
        id: String(data.id),
        url: data.url ? `https://${data.url}` : '',
        projectId: data.projectId ? String(data.projectId) : undefined,
        readyState: String(data.readyState || 'QUEUED').toUpperCase(),
        createdAt: data.createdAt,
        buildingAt: data.buildingAt
      };
    } catch (error: any) {
      if (error?.message === 'Vercel did not return a deployment ID.') throw error;
      throw new Error(this.describeError(error));
    }
  }

  /**
   * Fetch current deployment state.
   */
  async getDeployment(deploymentId: string): Promise<VercelDeploymentInfo | null> {
    if (!this.isConfigured() || !deploymentId) return null;
    try {
      const response = await axios.get(this.withTeam(`${this.baseUrl}/v13/deployments/${deploymentId}`), {
        headers: this.getHeaders(),
        timeout: 15000
      });
      const data = response.data || {};
      return {
        id: String(data.id || deploymentId),
        url: data.url ? `https://${data.url}` : '',
        projectId: data.projectId ? String(data.projectId) : undefined,
        readyState: String(data.readyState || '').toUpperCase(),
        createdAt: data.createdAt,
        buildingAt: data.buildingAt,
        errorMessage: data.errorMessage || data.error?.message
      };
    } catch {
      return null;
    }
  }

  /**
   * Fetch build/runtime events and turn them into readable logs.
   */
  async getDeploymentLogs(deploymentId: string): Promise<string> {
    if (!this.isConfigured() || !deploymentId) return '';
    const endpoints = [
      `/v2/deployments/${deploymentId}/events?direction=forward&limit=100`,
      `/v3/deployments/${deploymentId}/events?direction=forward&limit=100`
    ];

    for (const endpoint of endpoints) {
      try {
        const response = await axios.get(this.withTeam(`${this.baseUrl}${endpoint}`), {
          headers: this.getHeaders(),
          timeout: 15000
        });
        const data = response.data;
        const events = Array.isArray(data) ? data : data?.events || [];
        if (!Array.isArray(events) || events.length === 0) continue;

        const lines = events
          .map((event: any) => {
            const text =
              event.text ||
              event.payload?.text ||
              event.message ||
              (event.type ? `[${event.type}]` : '');
            if (!text) return '';
            const created = event.created || event.date;
            const time = created ? new Date(created).toISOString() : '';
            return time ? `[${time}] ${text}` : String(text);
          })
          .filter(Boolean);

        if (lines.length > 0) return lines.join('\n');
      } catch {}
    }

    return '';
  }

  async deleteDeployment(deploymentId: string): Promise<boolean> {
    if (!this.isConfigured() || !deploymentId) return false;
    try {
      await axios.delete(this.withTeam(`${this.baseUrl}/v13/deployments/${deploymentId}`), {
        headers: this.getHeaders(),
        timeout: 15000
      });
      return true;
    } catch {
      return false;
    }
  }
}
