const RELOAD_GUARD_KEY = 'benix_chunk_reload_at';
const RELOAD_COOLDOWN_MS = 15000;

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '');
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Loading chunk [\w-]+ failed|ChunkLoadError/i.test(
    message
  );
}

export function reloadOnceForChunkError(): boolean {
  if (typeof window === 'undefined') return false;

  try {
    const lastReloadAt = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || 0);
    if (lastReloadAt && Date.now() - lastReloadAt < RELOAD_COOLDOWN_MS) {
      return false;
    }
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
  } catch {
    // If sessionStorage is unavailable, still attempt a single reload.
  }

  window.location.reload();
  return true;
}
