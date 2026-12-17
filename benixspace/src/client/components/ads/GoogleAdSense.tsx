import React from 'react';
import { SmartAdSlot } from './SmartAdSlot';

interface GoogleAdSenseProps {
  slot?: string;
  format?: 'auto' | 'fluid' | 'rectangle' | 'autorelaxed' | 'horizontal';
  responsive?: boolean;
  className?: string;
  layoutKey?: string;
  minHeight?: number;
  maxHeight?: number;
  theme?: 'dark' | 'light';
}

export const GoogleAdSense: React.FC<GoogleAdSenseProps> = ({
  slot,
  format = 'auto',
  className = '',
  layoutKey,
  minHeight = 90,
  maxHeight = 250,
  theme = 'dark'
}) => {
  return (
    <SmartAdSlot
      slot={slot}
      format={format}
      layoutKey={layoutKey}
      className={className}
      minHeight={minHeight}
      maxHeight={maxHeight}
      theme={theme}
      label="Sponsored"
    />
  );
};
