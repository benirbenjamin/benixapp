import React, { useEffect, useState } from 'react';
import { ADS_CONFIG } from '../../config/ads';
import { SmartAdSlot } from './SmartAdSlot';

interface CompanionAdBannerProps {
  slot?: string;
  label?: string;
  className?: string;
  refreshIntervalSeconds?: number;
}

export const CompanionAdBanner: React.FC<CompanionAdBannerProps> = ({
  slot = ADS_CONFIG.SLOTS.TV_COMPANION_BANNER,
  label = 'Stream Sponsor Advertisement',
  className = '',
  refreshIntervalSeconds = ADS_CONFIG.TV_BANNER_REFRESH_SECONDS || 150
}) => {
  const [adKey, setAdKey] = useState<number>(0);

  // Auto-refresh banner ad periodically to maximize publisher RPM
  useEffect(() => {
    if (!refreshIntervalSeconds || refreshIntervalSeconds <= 0) return;

    const interval = setInterval(() => {
      setAdKey((prev) => prev + 1);
    }, refreshIntervalSeconds * 1000);

    return () => clearInterval(interval);
  }, [refreshIntervalSeconds]);

  return (
    <div className={`w-full ${className}`}>
      <SmartAdSlot
        key={adKey}
        slot={slot}
        format="horizontal"
        minHeight={90}
        maxHeight={250}
        label={label}
      />
    </div>
  );
};
