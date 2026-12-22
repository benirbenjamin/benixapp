import React, { useEffect, useRef, useState } from 'react';
import { AdSenseUnit } from '../common/AdSenseUnit';
import { ADS_CONFIG, isCustomAdTurn } from '../../config/ads';
import { SponsorAdItem } from '../../config/sponsorAds';

interface SmartAdSlotProps {
  slot?: string;
  format?: 'auto' | 'fluid' | 'rectangle' | 'autorelaxed' | 'horizontal';
  layoutKey?: string;
  className?: string;
  minHeight?: number;
  maxHeight?: number;
  label?: string;
  seed?: number;
  /** Kept for compatibility; rotation is step-based and Google-dominant. */
  googleShare?: number;
  theme?: 'dark' | 'light';
  /** Visual style: inline banner or a card matching TV/video grid cards. */
  variant?: 'banner' | 'card';
  /** How long each ad stays visible before sliding to the next rotation. */
  rotateSeconds?: number;
  /** When set, ad impressions/clicks earn ad revenue for the article's author. */
  articleId?: string | number;
}

type Kind = 'idle' | 'google' | 'custom' | 'hidden';

// Shared cache so a page with many ad slots only calls /api/ads/active once.
let activeAdsCache: { at: number; ads: any[] } | null = null;
let activeAdsInFlight: Promise<any[]> | null = null;
const ACTIVE_ADS_TTL_MS = 15000;

// Global sequence makes the initial ad mix balanced across slots on the same page,
// and the cursor cycles through every custom ad (ranked by CPM/CPC) instead of
// repeatedly showing a single campaign.
let globalSlotSequence = 0;
let globalCustomCursor = 0;

function getArticleAdViewerId(): string {
  try {
    let id = localStorage.getItem('benix_visitor_id');
    if (!id) {
      id = 'v_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem('benix_visitor_id', id);
    }
    return id;
  } catch {
    return 'anon';
  }
}

function removeAdFromCache(adId?: string) {
  if (!adId) {
    activeAdsCache = null;
    return;
  }
  if (activeAdsCache) {
    activeAdsCache = {
      at: activeAdsCache.at,
      ads: activeAdsCache.ads.filter((ad) => String(ad?.id) !== String(adId))
    };
  }
}

function fetchActiveAds(): Promise<any[]> {
  if (activeAdsCache && Date.now() - activeAdsCache.at < ACTIVE_ADS_TTL_MS) {
    return Promise.resolve(activeAdsCache.ads);
  }
  if (!activeAdsInFlight) {
    activeAdsInFlight = fetch('/api/ads/active')
      .then((res) => res.json())
      .then((data) => {
        const ads = Array.isArray(data?.ads) ? data.ads : [];
        activeAdsCache = { at: Date.now(), ads };
        return ads;
      })
      .catch(() => [])
      .finally(() => {
        activeAdsInFlight = null;
      });
  }
  return activeAdsInFlight;
}

function adScore(ad: any): number {
  if (ad?.weight !== undefined && Number(ad.weight) > 0) return Number(ad.weight);
  const cpm = Number(ad?.cpmBid ?? ad?.cpm_bid ?? 20);
  const cpc = Number(ad?.cpcBid ?? ad?.cpc_bid ?? 15);
  const daily = Number(ad?.dailyBudget ?? ad?.daily_budget ?? 100);
  return Math.max(1, cpm * 2 + cpc * 5 + daily / 100);
}

function toSponsorAd(ad: any, index: number): SponsorAdItem {
  const mediaUrl = ad.mediaUrl || ad.media_url || '/logo.png';
  const declaredType = ad.mediaType || ad.media_type;
  const isVideo =
    declaredType === 'video' ||
    Boolean(ad.videoUrl) ||
    /\.(mp4|webm|mov)(\?.*)?$/i.test(String(mediaUrl));
  return {
    id: ad.id || `custom-ad-${index}`,
    title: ad.title || 'Sponsored Partner',
    description: ad.description || 'Promoted sponsor • Supporting BenixSpace',
    mediaUrl,
    videoUrl: isVideo ? (ad.videoUrl || mediaUrl) : undefined,
    mediaType: isVideo ? 'video' : 'image',
    targetUrl: ad.targetUrl || ad.target_url || '/dashboard#wallet',
    ctaText: ad.ctaText || ad.cta_text || 'Learn More'
  };
}

function buildCustomPool(ads: any[]): SponsorAdItem[] {
  const valid = (ads || []).filter((ad) => ad && (ad.mediaUrl || ad.media_url));
  if (valid.length === 0) return [];

  const sorted = [...valid].sort((a, b) => adScore(b) - adScore(a));
  const minScore = adScore(sorted[sorted.length - 1]) || 1;
  const counts = sorted.map((ad) =>
    Math.max(1, Math.min(3, Math.round(adScore(ad) / minScore)))
  );

  // Interleaved pool: top-ranked ads are first and appear more often, but every
  // active custom ad still appears before the top one repeats.
  const pool: SponsorAdItem[] = [];
  const items = sorted.map((ad, idx) => toSponsorAd(ad, idx));
  let round = 0;
  while (true) {
    let added = false;
    for (let i = 0; i < items.length; i++) {
      if (round < counts[i]) {
        pool.push(items[i]);
        added = true;
      }
    }
    if (!added) break;
    round++;
  }
  return pool;
}

function pickNextCustomAd(ads: any[]): SponsorAdItem | null {
  const pool = buildCustomPool(ads);
  if (pool.length === 0) return null;
  const picked = pool[globalCustomCursor % pool.length];
  globalCustomCursor++;
  return picked;
}

/**
 * Viewport-lazy, sliding ad slot:
 *  - loads only when it approaches the viewport
 *  - keeps Google AdSense as the dominant ad (~95% of rotations)
 *  - shows custom ads only on rare scheduled rotations
 *  - slides between Google and custom ads on a timer
 *  - cycles through all active custom ads, ranked by CPM/CPC priority
 *  - collapses cleanly when Google is unfilled instead of prioritizing custom ads
 *  - responsive media (object-contain / aspect-video) and a card variant
 */
export const SmartAdSlot: React.FC<SmartAdSlotProps> = ({
  slot = ADS_CONFIG.SLOTS.IN_FEED_BANNER,
  format = 'auto',
  layoutKey,
  className = '',
  minHeight = 90,
  maxHeight = 250,
  label = 'Sponsored',
  seed,
  theme = 'dark',
  variant = 'banner',
  rotateSeconds = 18,
  articleId
}) => {
  const [kind, setKind] = useState<Kind>('idle');
  const [customAd, setCustomAd] = useState<SponsorAdItem | null>(null);
  const [googleFilled, setGoogleFilled] = useState(false);
  const [googleUnfilled, setGoogleUnfilled] = useState(false);
  const [adsLoaded, setAdsLoaded] = useState(false);
  const [hasEntered, setHasEntered] = useState(false);
  const [isVisible, setIsVisible] = useState(false);
  const [cycle, setCycle] = useState(0);
  const [animKey, setAnimKey] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const slotStepRef = useRef<number | null>(null);
  const trackedRef = useRef<string | null>(null);
  const googleRewardKeyRef = useRef<string | null>(null);

  const sendArticleAdReward = (type: 'view' | 'click', adType: 'google' | 'custom') => {
    if (!articleId) return;
    fetch('/api/ads/record-reward', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        articleId,
        type,
        adType,
        viewerId: getArticleAdViewerId()
      })
    }).catch(() => {});
  };

  if (slotStepRef.current === null) {
    slotStepRef.current = globalSlotSequence++;
  }

  // Lazy start when the ad area approaches the viewport.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setHasEntered(true);
      setIsVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        setIsVisible(entry.isIntersecting);
        if (entry.isIntersecting) setHasEntered(true);
      },
      { rootMargin: '180px 0px', threshold: 0.01 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Choose Google or a ranked custom ad for each rotation step.
  useEffect(() => {
    if (!hasEntered) return;
    let cancelled = false;

    setAdsLoaded(false);
    setGoogleFilled(false);
    setGoogleUnfilled(false);
    trackedRef.current = null;

    const step = (slotStepRef.current ?? 0) + cycle;
    // Google-first: never start a fresh slot with custom; custom appears only once
    // every 20 rotations so Google AdSense stays dominant in articles and feeds.
    const preferCustom = cycle > 0 && isCustomAdTurn(step);

    fetchActiveAds().then((ads) => {
      if (cancelled) return;
      setAdsLoaded(true);

      const chooseCustom = (): boolean => {
        const next = pickNextCustomAd(ads);
        if (!next) return false;
        setCustomAd(next);
        setKind('custom');
        setAnimKey((k) => k + 1);
        return true;
      };

      if (preferCustom) {
        if (!chooseCustom()) {
          setKind('google');
          setAnimKey((k) => k + 1);
        }
      } else {
        setKind('google');
        setAnimKey((k) => k + 1);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [hasEntered, cycle]);

  // Rotate only while visible; stop when off-screen or tab hidden.
  useEffect(() => {
    if (!hasEntered || !isVisible) return;
    if (kind !== 'google' && kind !== 'custom') return;
    if (!rotateSeconds || rotateSeconds <= 0) return;

    const timer = setInterval(() => {
      if (document.hidden) return;
      setCycle((c) => c + 1);
    }, rotateSeconds * 1000);

    return () => clearInterval(timer);
  }, [hasEntered, isVisible, kind, rotateSeconds]);

  // Detect Google fill quickly so the loading cover disappears right away.
  useEffect(() => {
    if (kind !== 'google') return;
    setGoogleFilled(false);
    setGoogleUnfilled(false);

    const check = () => {
      const ins = rootRef.current?.querySelector('ins.adsbygoogle') as HTMLElement | null;
      if (!ins) return;
      const status = ins.getAttribute('data-ad-status');
      if (status === 'filled') {
        setGoogleFilled(true);
        setGoogleUnfilled(false);
      } else if (status === 'unfilled') {
        setGoogleUnfilled(true);
      } else {
        const iframe = ins.querySelector('iframe');
        if (iframe && iframe.offsetHeight > 10) {
          setGoogleFilled(true);
          setGoogleUnfilled(false);
        }
      }
    };
    const timer = setInterval(check, 300);
    return () => clearInterval(timer);
  }, [kind, animKey]);

  // If Google does not fill, do not replace it with a custom ad. Collapse this
  // rotation and request Google again on the next rotation so custom ads stay rare.
  useEffect(() => {
    if (kind !== 'google' || !googleUnfilled || !adsLoaded) return;
    setKind('hidden');
  }, [kind, googleUnfilled, adsLoaded]);

  // Track custom impression; hide and advance if the campaign was paused.
  useEffect(() => {
    if (kind !== 'custom' || !customAd?.id) return;
    if (trackedRef.current === customAd.id) return;
    trackedRef.current = customAd.id;
    fetch('/api/ads/track-impression', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adId: customAd.id })
    })
      .then((res) => res.json())
      .then((data) => {
        if (data?.paused || data?.success === false) {
          removeAdFromCache(customAd.id);
          setCustomAd(null);
          setCycle((c) => c + 1);
        } else {
          sendArticleAdReward('view', 'custom');
        }
      })
      .catch(() => {});
  }, [kind, customAd?.id]);

  const handleCustomClick = () => {
    if (!customAd) return;
    // Open the target synchronously inside the click gesture so popup blockers allow a new tab.
    const rawTarget = String(customAd.targetUrl || '').trim();
    const targetUrl = rawTarget
      ? /^https?:\/\//i.test(rawTarget) || rawTarget.startsWith('/')
        ? rawTarget
        : `https://${rawTarget}`
      : '';
    if (targetUrl) {
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    }
    sendArticleAdReward('click', 'custom');
    fetch('/api/ads/track-click', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adId: customAd.id })
    })
      .then((res) => res.json())
      .then((data) => {
        if (data?.paused) {
          removeAdFromCache(customAd.id);
          setCustomAd(null);
          setCycle((c) => c + 1);
        }
      })
      .catch(() => {});
  };

  const isLight = theme === 'light';
  const isCard = variant === 'card';
  const shellClass = isCard
    ? `w-full rounded-3xl border p-3 sm:p-4 ${
        isLight ? 'border-slate-200 bg-white' : 'border-slate-800/80 bg-[#131926]'
      }`
    : `w-full rounded-2xl border overflow-hidden ${
        isLight ? 'border-slate-200 bg-white' : 'border-slate-800 bg-[#0E131E]'
      }`;

  const renderPlaceholder = () => (
    <div
      className={`ad-slot-slide w-full rounded-2xl border flex items-center justify-center ${
        isLight ? 'border-slate-200 bg-slate-50' : 'border-slate-800 bg-[#0E131E]'
      }`}
      style={{ minHeight }}
    >
      <span className="text-[9px] font-bold uppercase tracking-widest text-slate-600 animate-pulse">
        {label}
      </span>
    </div>
  );

  const renderBody = () => {
    if (kind === 'idle' || kind === 'loading') {
      return hasEntered ? renderPlaceholder() : null;
    }
    if (kind === 'hidden') return null;

    if (kind === 'google') {
      return (
        <div
          key={`google-${animKey}`}
          onClick={() => sendArticleAdReward('click', 'google')}
          className={`ad-slot-slide relative w-full overflow-hidden ${shellClass}`}
          style={{ minHeight: isCard ? Math.max(minHeight, 180) : minHeight }}
        >
          <div className="w-full">
            <AdSenseUnit
              key={`g-${animKey}`}
              slot={slot}
              clientId={ADS_CONFIG.CLIENT_ID}
              format={isCard ? 'rectangle' : format}
              layoutKey={layoutKey}
              responsive={true}
              minHeight={isCard ? Math.max(minHeight, 180) : minHeight}
              maxHeight={maxHeight}
              timeoutMs={10000}
              className="my-0"
              onStatusChange={(status) => {
                if (status === 'filled') {
                  setGoogleFilled(true);
                  setGoogleUnfilled(false);
                  if (articleId && googleRewardKeyRef.current !== String(animKey)) {
                    googleRewardKeyRef.current = String(animKey);
                    sendArticleAdReward('view', 'google');
                  }
                } else {
                  setGoogleUnfilled(true);
                }
              }}
            />
          </div>
          {!googleFilled && (
            <div
              className={`pointer-events-none absolute inset-0 z-10 flex items-center justify-center ${
                isLight ? 'bg-white/85' : 'bg-[#0E131E]/85'
              }`}
            >
              <span className="text-[9px] font-bold uppercase tracking-widest text-slate-600 animate-pulse">
                {label}
              </span>
            </div>
          )}
        </div>
      );
    }

    if (!customAd) return null;
    const isVideo = customAd.mediaType === 'video' && Boolean(customAd.videoUrl);

    if (isCard) {
      return (
        <button
          key={`custom-${animKey}`}
          type="button"
          onClick={handleCustomClick}
          className={`ad-slot-slide group w-full text-left rounded-3xl border p-4 transition-all duration-300 flex flex-col justify-between ${
            isLight
              ? 'border-slate-200 bg-white hover:border-amber-400 shadow-sm'
              : 'border-slate-800/80 bg-[#131926] hover:border-amber-500/50 hover:shadow-2xl'
          }`}
        >
          <div>
            <div className="relative aspect-video w-full rounded-2xl bg-black border border-slate-800/80 overflow-hidden flex items-center justify-center mb-3">
              {isVideo ? (
                <video
                  src={customAd.videoUrl}
                  poster={customAd.mediaUrl}
                  muted
                  autoPlay
                  loop
                  playsInline
                  className="w-full h-full object-contain"
                />
              ) : (
                <img
                  src={customAd.mediaUrl}
                  alt={customAd.title}
                  className="w-full h-full object-contain"
                  loading="lazy"
                />
              )}
              <span className="absolute top-2 left-2 px-2 py-0.5 rounded-full text-[9px] font-black uppercase bg-amber-500 text-slate-950">
                {label}
              </span>
            </div>
            <div className="flex items-center justify-between text-[9px] font-bold uppercase tracking-widest text-slate-500 mb-1">
              <span>{label}</span>
              <span className="text-amber-400">Ad</span>
            </div>
            <h3 className={`font-extrabold text-sm line-clamp-2 ${isLight ? 'text-slate-900' : 'text-white'}`}>
              {customAd.title}
            </h3>
            <p className={`text-xs mt-1 line-clamp-2 leading-relaxed ${isLight ? 'text-slate-600' : 'text-slate-400'}`}>
              {customAd.description}
            </p>
          </div>
          <div className="mt-4 flex items-center justify-between gap-2">
            <span className={`text-[11px] font-bold ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
              Sponsored
            </span>
            <span className="shrink-0 px-3 py-1.5 rounded-xl bg-amber-500 group-hover:bg-amber-400 text-black text-[11px] font-black transition-colors">
              {customAd.ctaText || 'Learn More'}
            </span>
          </div>
        </button>
      );
    }

    return (
      <button
        key={`custom-${animKey}`}
        type="button"
        onClick={handleCustomClick}
        className={`ad-slot-slide group w-full text-left border overflow-hidden transition-colors ${shellClass} ${
          isLight ? 'hover:border-amber-400' : 'hover:border-amber-500/40'
        }`}
      >
        <div
          className={`flex items-center justify-between px-3 py-1.5 text-[9px] font-bold uppercase tracking-widest ${
            isLight ? 'text-slate-400' : 'text-slate-500'
          }`}
        >
          <span>{label}</span>
          <span className="text-amber-500">Ad</span>
        </div>
        <div
          className={`w-full overflow-hidden flex items-center justify-center ${isLight ? 'bg-slate-50' : 'bg-black'}`}
          style={{ maxHeight }}
        >
          {isVideo ? (
            <video
              src={customAd.videoUrl}
              poster={customAd.mediaUrl}
              muted
              autoPlay
              loop
              playsInline
              className="w-full h-auto object-contain"
              style={{ maxHeight, maxWidth: '100%' }}
            />
          ) : (
            <img
              src={customAd.mediaUrl}
              alt={customAd.title}
              className="w-full h-auto object-contain"
              style={{ maxHeight, maxWidth: '100%' }}
              loading="lazy"
            />
          )}
        </div>
        <div className="p-3 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className={`text-xs font-bold truncate ${isLight ? 'text-slate-900' : 'text-white'}`}>
              {customAd.title}
            </p>
            <p className={`text-[10px] truncate ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
              {customAd.description}
            </p>
          </div>
          <span className="shrink-0 px-2.5 py-1 rounded-lg bg-amber-500 text-black text-[10px] font-black">
            {customAd.ctaText || 'Learn More'}
          </span>
        </div>
      </button>
    );
  };

  return (
    <div ref={rootRef} className={`w-full ${className}`}>
      {renderBody()}
    </div>
  );
};
