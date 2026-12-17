export interface SponsorAdItem {
  id: string;
  title: string;
  description: string;
  mediaUrl: string;
  videoUrl?: string;
  mediaType?: 'image' | 'video';
  targetUrl: string;
  ctaText: string;
}

export const DEFAULT_SPONSOR_ADS: SponsorAdItem[] = [
  {
    id: 'smm-boost-sponsor',
    title: 'SMM Follows & Growth Boost',
    description: 'Grow YouTube, Instagram, TikTok & Spotify with instant verified delivery.',
    mediaUrl: 'https://images.unsplash.com/photo-1611162617474-5b21e879e113?w=600&auto=format&fit=crop&q=80',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4',
    mediaType: 'video',
    targetUrl: '/dashboard#smm',
    ctaText: 'Boost Now'
  },
  {
    id: 'central-wallet-sponsor',
    title: 'BenixSpace Central Wallet',
    description: 'Deposit securely via MTN & Airtel MoMo, unlock creator chats, and earn rewards.',
    mediaUrl: 'https://images.unsplash.com/photo-1559526324-4b87b5e36e44?w=600&auto=format&fit=crop&q=80',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4',
    mediaType: 'video',
    targetUrl: '/dashboard#wallet',
    ctaText: 'Open Wallet'
  },
  {
    id: 'rolldice-arena-sponsor',
    title: 'RollDice Arena • Win 1.9x',
    description: 'Play live provably fair dice games and double your payout instantly.',
    mediaUrl: 'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=600&auto=format&fit=crop&q=80',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerJoyBlazes.mp4',
    mediaType: 'video',
    targetUrl: '/games',
    ctaText: 'Play & Win'
  },
  {
    id: 'creator-studio-sponsor',
    title: 'Benix Creator Studio',
    description: 'Upload videos, stories & music. Earn real ad revenue directly to your wallet.',
    mediaUrl: 'https://images.unsplash.com/photo-1574717024653-61fd2cf4d44d?w=600&auto=format&fit=crop&q=80',
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerMeltdowns.mp4',
    mediaType: 'video',
    targetUrl: '/studio',
    ctaText: 'Start Earning'
  }
];

export const DEFAULT_BANNER_ONLY_ADS: SponsorAdItem[] = DEFAULT_SPONSOR_ADS.map(ad => ({
  ...ad,
  mediaType: 'image' as const,
  videoUrl: undefined
}));

function adWeight(ad: any): number {
  if (ad?.weight && Number(ad.weight) > 0) return Number(ad.weight);
  const cpm = Number(ad?.cpmBid || 20);
  const cpc = Number(ad?.cpcBid || 15);
  const daily = Number(ad?.dailyBudget || 100);
  return Math.max(1, cpm * 2 + cpc * 5 + daily / 100);
}

function pickWeightedAd(list: any[], seed: number = 0): any {
  if (!list || list.length === 0) return null;
  const weights = list.map(adWeight);
  const total = weights.reduce((sum, w) => sum + w, 0);
  let target = (((Math.abs(seed) * 9301 + 49297) % 233280) / 233280) * total;
  for (let i = 0; i < list.length; i++) {
    target -= weights[i];
    if (target <= 0) return list[i];
  }
  return list[list.length - 1];
}

export const getEffectiveCustomAd = (
  customAds: any[],
  slotIndex: number = 0
): SponsorAdItem | null => {
  if (customAds && customAds.length > 0) {
    const ad = pickWeightedAd(customAds, slotIndex);
    return {
      id: ad.id || `custom-ad-${slotIndex}`,
      title: ad.title || 'Sponsored Partner',
      description: ad.description || 'Promoted sponsor • Creator earns ad revenue',
      mediaUrl: ad.mediaUrl || '/logo.png',
      videoUrl: ad.videoUrl || (ad.mediaType === 'video' ? ad.mediaUrl : undefined),
      mediaType: ad.mediaType || (ad.mediaUrl?.includes('.mp4') ? 'video' : 'image'),
      targetUrl: ad.targetUrl || '/dashboard#wallet',
      ctaText: ad.ctaText || 'Learn More'
    };
  }
  // Never return null: fall back to the built-in sponsor inventory
  return DEFAULT_SPONSOR_ADS[Math.floor(slotIndex) % DEFAULT_SPONSOR_ADS.length];
};

/**
 * Returns a submitted video ad only (no hardcoded fallback).
 */
export const getSubmittedVideoAd = (
  customAds: any[],
  slotIndex: number = 0
): SponsorAdItem | null => {
  const videoCustomAds = (customAds || []).filter(
    (a) => a.mediaType === 'video' || a.videoUrl || (a.mediaUrl && a.mediaUrl.endsWith('.mp4'))
  );
  if (videoCustomAds.length === 0) return null;
  const ad = pickWeightedAd(videoCustomAds, slotIndex);
  return {
    id: ad.id || `custom-video-ad-${slotIndex}`,
    title: ad.title || 'Sponsored Video Partner',
    description: ad.description || 'Promoted video ad • Supporting creator monetization',
    mediaUrl: ad.mediaUrl || '/logo.png',
    videoUrl: ad.videoUrl || ad.mediaUrl,
    mediaType: 'video',
    targetUrl: ad.targetUrl || '/dashboard#wallet',
    ctaText: ad.ctaText || 'Learn More'
  };
};

/**
 * Returns a submitted banner/image ad only (no hardcoded fallback).
 */
export const getSubmittedBannerAd = (
  customAds: any[],
  slotIndex: number = 0
): SponsorAdItem | null => {
  const bannerAds = (customAds || []).filter(
    (a) => a.mediaType !== 'video' && (!a.mediaUrl || !a.mediaUrl.endsWith('.mp4'))
  );
  if (bannerAds.length === 0) return null;
  const ad = pickWeightedAd(bannerAds, slotIndex);
  return {
    id: ad.id || `custom-banner-ad-${slotIndex}`,
    title: ad.title || 'Sponsored Partner',
    description: ad.description || 'Promoted sponsor • Creator earns ad revenue',
    mediaUrl: ad.mediaUrl || '/logo.png',
    mediaType: 'image',
    targetUrl: ad.targetUrl || '/dashboard#wallet',
    ctaText: ad.ctaText || 'Learn More'
  };
};

const HARDCODED_AD_COOLDOWN_MS = 30 * 60 * 1000;

/** Hardcoded inventory is a last resort and should not appear often. */
export function canUseHardcodedAd(): boolean {
  try {
    const last = Number(localStorage.getItem('benix_last_hardcoded_ad') || 0);
    return !last || Date.now() - last > HARDCODED_AD_COOLDOWN_MS;
  } catch {
    return true;
  }
}

export function markHardcodedAdUsed(): void {
  try {
    localStorage.setItem('benix_last_hardcoded_ad', String(Date.now()));
  } catch {}
}

/**
 * Strictly returns a video ad (for Video playing, TV broadcast, and Single Ad Load)
 */
export const getEffectiveVideoAd = (
  customAds: any[],
  slotIndex: number = 0
): SponsorAdItem | null => {
  const videoCustomAds = (customAds || []).filter(
    (a) => a.mediaType === 'video' || a.videoUrl || (a.mediaUrl && a.mediaUrl.endsWith('.mp4'))
  );
  if (videoCustomAds.length > 0) {
    const ad = pickWeightedAd(videoCustomAds, slotIndex);
    return {
      id: ad.id || `custom-video-ad-${slotIndex}`,
      title: ad.title || 'Sponsored Video Partner',
      description: ad.description || 'Promoted video ad • Supporting creator monetization',
      mediaUrl: ad.mediaUrl || '/logo.png',
      videoUrl: ad.videoUrl || ad.mediaUrl,
      mediaType: 'video',
      targetUrl: ad.targetUrl || '/dashboard#wallet',
      ctaText: ad.ctaText || 'Learn More'
    };
  }
  const fallbackVideos = DEFAULT_SPONSOR_ADS.filter((a) => a.mediaType === 'video');
  return fallbackVideos[Math.floor(slotIndex) % fallbackVideos.length] || DEFAULT_SPONSOR_ADS[0];
};

/**
 * Strictly returns an image/banner card (for Bottom of Stories and Bottom of Shorts - NEVER VIDEO)
 */
export const getEffectiveBannerOnlyAd = (
  customAds: any[],
  slotIndex: number = 0
): SponsorAdItem | null => {
  const nonVideoAds = (customAds || []).filter(
    (a) => a.mediaType !== 'video' && (!a.mediaUrl || !a.mediaUrl.endsWith('.mp4'))
  );
  if (nonVideoAds.length > 0) {
    const ad = pickWeightedAd(nonVideoAds, slotIndex);
    return {
      id: ad.id || `custom-banner-ad-${slotIndex}`,
      title: ad.title || 'Sponsored Partner',
      description: ad.description || 'Promoted sponsor • Creator earns ad revenue',
      mediaUrl: ad.mediaUrl || '/logo.png',
      mediaType: 'image',
      targetUrl: ad.targetUrl || '/dashboard#wallet',
      ctaText: ad.ctaText || 'Learn More'
    };
  }
  // Never return null: fall back to the built-in banner inventory
  return DEFAULT_BANNER_ONLY_ADS[Math.floor(slotIndex) % DEFAULT_BANNER_ONLY_ADS.length];
};
