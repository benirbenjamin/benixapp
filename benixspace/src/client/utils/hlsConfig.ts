/**
 * Shared HLS tuning for live TV. Slow connections start on the lowest quality
 * level and keep a small buffer so playback begins quickly and does not stall.
 */

export function isSlowNetwork(): boolean {
  const nav = typeof navigator !== 'undefined' ? (navigator as any) : null;
  const conn = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
  return Boolean(
    conn?.saveData ||
      conn?.effectiveType === 'slow-2g' ||
      conn?.effectiveType === '2g' ||
      conn?.effectiveType === '3g' ||
      (conn?.downlink && conn.downlink < 1.8)
  );
}

export function buildHlsConfig(slow: boolean) {
  return {
    enableWorker: true,
    lowLatencyMode: false,

    // Keep a short buffer on slow links so the player can recover quickly.
    backBufferLength: slow ? 0 : 15,
    maxBufferLength: slow ? 6 : 20,
    maxMaxBufferLength: slow ? 10 : 40,
    maxBufferSize: (slow ? 8 : 20) * 1000 * 1000,
    maxStarvationDelay: slow ? 2 : 4,
    maxLoadingDelay: slow ? 3 : 5,

    // Be patient with fragment/manifest retries on unstable connections.
    fragLoadingMaxRetry: 12,
    fragLoadingRetryDelay: 500,
    manifestLoadingMaxRetry: 8,
    levelLoadingMaxRetry: 10,

    capLevelToPlayerSize: true,

    // Always begin on the lowest available level, then let ABR climb.
    startLevel: 0,
    startFragPrefetch: true,

    // Conservative initial bandwidth estimate avoids over-sized first segments.
    abrEwmaDefaultEstimate: slow ? 350000 : 700000,
    abrBandWidthFactor: 0.8,
    abrBandWidthUpFactor: 0.5,
    testBandwidth: false
  };
}
