import React, { useEffect, useRef, useState } from 'react';
import { AdSenseUnit } from '../common/AdSenseUnit';
import { ADS_CONFIG } from '../../config/ads';
import {
  getSubmittedBannerAd,
  getSubmittedVideoAd,
  getEffectiveBannerOnlyAd,
  canUseHardcodedAd,
  markHardcodedAdUsed,
  SponsorAdItem
} from '../../config/sponsorAds';

interface SmartAdSlotProps {
  slot?: string;
  format?: 'auto' | 'fluid' | 'rectangle' | 'autorelaxed' | 'horizontal';
  layoutKey?: string;
  className?: string;
  minHeight?: number;
  maxHeight?: number;
  label?: string;
  seed?: number;
  /** Probability (0-1) of preferring Google over a submitted ad. */
  googleShare?: number;
  theme?: 'dark' | 'light';
}

type Phase = 'loading' | 'google' | 'submitted' | 'hidden';

// Share one short-lived request across every slot mounted in the same page so
// pages with many placements do not hammer /api/ads/active.
let activeAdsCache: { at: number; ads: any[] } | null = null;
let activeAdsInFlight: Promise<any[]> | null = null;
const ACTIVE_ADS_TTL_MS = 15000;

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

/**
 * Non-intrusive ad slot that:
 *  - shows Google AdSense more often than submitted ads
 *  - collapses when no ad loads (never leaves a blank box)
 *  - falls back from Google to a submitted ad, then to hardcoded inventory
 *  - hides immediately when the advertiser's wallet/budget pauses the campaign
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
  googleShare = 0.7,
  theme = 'dark'
}) => {
  const [phase, setPhase] = useState<Phase>('loading');
  const [submittedAd, setSubmittedAd] = useState<SponsorAdItem | null>(null);
  const [googleFilled, setGoogleFilled] = useState(false);
  const [googleUnfilled, setGoogleUnfilled] = useState(false);

  const preferGoogleRef = useRef<boolean>(Math.random() < googleShare);
  const seedRef = useRef<number>(seed ?? Math.floor(Math.random() * 1000));
  const trackedRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    fetchActiveAds().then((ads) => {
      if (cancelled) return;
      const idx = seedRef.current;

      let submitted = getSubmittedBannerAd(ads, idx) || getSubmittedVideoAd(ads, idx);
      if (!submitted && canUseHardcodedAd()) {
        submitted = getEffectiveBannerOnlyAd([], idx);
        markHardcodedAdUsed();
      }

      if (submitted) setSubmittedAd(submitted);

      if (preferGoogleRef.current || !submitted) {
        setPhase('google');
      } else {
        setPhase('submitted');
      }
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // If Google doesn't fill, fall back to the submitted ad or collapse.
  useEffect(() => {
    if (phase !== 'google' || !googleUnfilled) return;
    if (submittedAd) setPhase('submitted');
    else setPhase('hidden');
  }, [phase, googleUnfilled, submittedAd]);

  // Track a submitted-ad impression once per mount/ad. If the backend pauses
  // the campaign (daily cap / insufficient wallet), hide it immediately.
  useEffect(() => {
    if (phase !== 'submitted' || !submittedAd?.id) return;
    if (trackedRef.current === submittedAd.id) return;
    trackedRef.current = submittedAd.id;
    fetch('/api/ads/track-impression', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ adId: submittedAd.id })
    })
      .then((res) => res.json())
      .then((data) => {
        if (data?.paused || data?.success === false) {
          removeAdFromCache(submittedAd.id);
          setPhase('hidden');
        }
      })
      .catch(() => {});
  }, [phase, submittedAd?.id]);

  if (phase === 'loading' || phase === 'hidden') return null;

  if (phase === 'google') {
    return (
      <div className={`relative w-full ${googleFilled ? className : 'h-0 overflow-hidden'}`}>
        <div className={googleFilled ? 'w-full' : 'absolute inset-x-0 top-0 opacity-0 pointer-events-none'}>
          <AdSenseUnit
            slot={slot}
            clientId={ADS_CONFIG.CLIENT_ID}
            format={format}
            layoutKey={layoutKey}
            responsive={true}
            minHeight={minHeight}
            maxHeight={maxHeight}
            timeoutMs={6000}
            onStatusChange={(status) => {
              if (status === 'filled') {
                setGoogleFilled(true);
                setGoogleUnfilled(false);
              } else {
                setGoogleUnfilled(true);
              }
            }}
          />
        </div>
      </div>
    );
  }

  if (!submittedAd) return null;

  const handleClick = async () => {
    try {
      const res = await fetch('/api/ads/track-click', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adId: submittedAd.id })
      });
      const data = await res.json().catch(() => ({}));
      if (data?.paused) {
        removeAdFromCache(submittedAd.id);
        setPhase('hidden');
      }
    } catch {
      // ignore tracking failures
    }
    if (submittedAd.targetUrl) {
      window.open(submittedAd.targetUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const isVideo = submittedAd.mediaType === 'video' && Boolean(submittedAd.videoUrl);
  const isLight = theme === 'light';

  return (
    <div className={`w-full ${className}`}>
      <button
        type="button"
        onClick={handleClick}
        className={`group w-full text-left rounded-2xl border overflow-hidden transition-colors ${
          isLight
            ? 'border-slate-200 bg-white hover:border-amber-400 shadow-sm'
            : 'border-slate-800 bg-[#0E131E] hover:border-amber-500/40'
        }`}
        style={{ maxHeight }}
      >
        <div
          className={`flex items-center justify-between px-3 py-1.5 text-[9px] font-bold uppercase tracking-widest ${
            isLight ? 'text-slate-400' : 'text-slate-500'
          }`}
        >
          <span>{label}</span>
          <span className="text-amber-500">Ad</span>
        </div>
        {isVideo ? (
          <video
            src={submittedAd.videoUrl}
            poster={submittedAd.mediaUrl}
            muted
            autoPlay
            loop
            playsInline
            className="w-full h-36 object-cover"
          />
        ) : (
          <img
            src={submittedAd.mediaUrl}
            alt={submittedAd.title}
            className="w-full h-32 object-cover"
            loading="lazy"
          />
        )}
        <div className="p-3 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className={`text-xs font-bold truncate ${isLight ? 'text-slate-900' : 'text-white'}`}>
              {submittedAd.title}
            </p>
            <p className={`text-[10px] truncate ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
              {submittedAd.description}
            </p>
          </div>
          <span className="shrink-0 px-2.5 py-1 rounded-lg bg-amber-500 text-black text-[10px] font-black">
            {submittedAd.ctaText || 'Learn More'}
          </span>
        </div>
      </button>
    </div>
  );
};
