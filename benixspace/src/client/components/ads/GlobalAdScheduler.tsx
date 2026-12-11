import React, { useEffect, useRef, useState } from 'react';
import { UniversalMediaAdOverlay } from './UniversalMediaAdOverlay';

/**
 * Site-wide ad cadence:
 *  - first ad 1 minute after visiting the site
 *  - then one ad every 10 minutes
 * Video ads are attempted first, then Google banner, then custom ads.
 */
export const GlobalAdScheduler: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const adActiveRef = useRef(false);
  const timerRef = useRef<any>(null);

  useEffect(() => {
    const onActive = () => {
      adActiveRef.current = true;
    };
    const onInactive = () => {
      adActiveRef.current = false;
    };

    window.addEventListener('benix:ad-active', onActive);
    window.addEventListener('benix:ad-inactive', onInactive);
    return () => {
      window.removeEventListener('benix:ad-active', onActive);
      window.removeEventListener('benix:ad-inactive', onInactive);
    };
  }, []);

  useEffect(() => {
    const schedule = (delay: number) => {
      timerRef.current = setTimeout(() => {
        // Do not interrupt another ad/modal or a hidden tab.
        if (!adActiveRef.current && !document.hidden) {
          setIsOpen(true);
        }
        schedule(10 * 60 * 1000);
      }, delay);
    };

    schedule(60 * 1000);
    return () => clearTimeout(timerRef.current);
  }, []);

  return (
    <UniversalMediaAdOverlay
      isOpen={isOpen}
      onClose={() => setIsOpen(false)}
      mediaType="video"
      title="BenixSpace"
      countdownDuration={15}
      minCloseSeconds={8}
      forceVideoAd={true}
    />
  );
};
