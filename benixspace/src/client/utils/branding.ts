export interface PlatformBranding {
  logo_url: string;
  favicon_url: string;
  hero_banner_url: string;
  platform_name: string;
  tagline: string;
}

export const DEFAULT_PLATFORM_BRANDING: PlatformBranding = {
  logo_url: '/logo.png',
  favicon_url: '/favicon.png',
  hero_banner_url: 'https://images.unsplash.com/photo-1593784991095-a205069470b6?w=1200&auto=format&fit=crop&q=80',
  platform_name: 'BenixSpace',
  tagline: 'All in One. For Everyone.'
};

export function getStoredBranding(): PlatformBranding {
  let branding: any = {};
  try {
    const raw = localStorage.getItem('benix_platform_settings');
    if (raw) {
      const parsed = JSON.parse(raw);
      branding = parsed?.branding || {};
    }
  } catch {}
  let logo = '';
  let favicon = '';
  try {
    logo = localStorage.getItem('benix_platform_logo') || '';
    favicon = localStorage.getItem('benix_platform_favicon') || '';
  } catch {}
  return {
    ...DEFAULT_PLATFORM_BRANDING,
    ...branding,
    logo_url: logo || branding.logo_url || DEFAULT_PLATFORM_BRANDING.logo_url,
    favicon_url: favicon || branding.favicon_url || DEFAULT_PLATFORM_BRANDING.favicon_url
  };
}

export function applyPlatformFavicon(faviconUrl?: string) {
  if (typeof document === 'undefined') return;
  const href = faviconUrl || getStoredBranding().favicon_url || '/favicon.png';
  document
    .querySelectorAll('link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]')
    .forEach((el) => el.remove());

  const addLink = (rel: string) => {
    const link = document.createElement('link');
    link.rel = rel;
    link.href = href;
    if (href.startsWith('data:')) return;
    document.head.appendChild(link);
  };

  // Always apply as icon (data URLs work fine in browsers)
  const icon = document.createElement('link');
  icon.rel = 'icon';
  icon.href = href;
  document.head.appendChild(icon);
  addLink('shortcut icon');
  addLink('apple-touch-icon');
}

export function applyBrandingToDocument(partial?: Partial<PlatformBranding>) {
  const merged: PlatformBranding = { ...getStoredBranding(), ...(partial || {}) };
  try {
    const existingRaw = localStorage.getItem('benix_platform_settings');
    const existing = existingRaw ? JSON.parse(existingRaw) : {};
    existing.branding = { ...(existing.branding || {}), ...merged };
    localStorage.setItem('benix_platform_settings', JSON.stringify(existing));
    localStorage.setItem('benix_platform_logo', merged.logo_url);
    localStorage.setItem('benix_platform_favicon', merged.favicon_url);
  } catch {}
  applyPlatformFavicon(merged.favicon_url);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('benix:branding-updated', { detail: merged }));
  }
}

export async function syncBrandingFromServer(): Promise<void> {
  try {
    const res = await fetch('/api/settings');
    if (!res.ok) return;
    const data = await res.json();
    const srvBranding = data?.platform_settings?.branding;
    if (srvBranding && typeof srvBranding === 'object') {
      applyBrandingToDocument(srvBranding);
      return;
    }
    applyPlatformFavicon(getStoredBranding().favicon_url);
  } catch {
    applyPlatformFavicon(getStoredBranding().favicon_url);
  }
}
