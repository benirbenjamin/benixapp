/**
 * Browsers block insecure (http://) media when the app itself is served over
 * HTTPS, which surfaces as `NotSupportedError: Failed to load because no
 * supported source was found`. Relay those audio streams through the same
 * origin `/api/radio/stream` proxy so they are delivered over HTTPS.
 */
export function toPlayableAudioStreamUrl(rawUrl: string): string {
  const url = String(rawUrl || '').trim();
  if (!url) return '';

  if (typeof window !== 'undefined' && window.location.protocol === 'https:' && /^http:\/\//i.test(url)) {
    return `/api/radio/stream?url=${encodeURIComponent(url)}`;
  }

  return url;
}
