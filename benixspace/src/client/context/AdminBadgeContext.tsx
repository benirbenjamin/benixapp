import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { getAuthToken } from '../services/api';

export interface AdminBadges {
  users: number;
  benixpay: number;
  platform: number;
  blog_submissions: number;
  pending_submissions: number;
  ad_campaigns: number;
  smm_orders: number;
  messages: number;
  withdrawals: number;
  deposits: number;
  pending_ads: number;
  pending_kyc: number;
  stories: number;
  videos: number;
  monetization: number;
}

const EMPTY_BADGES: AdminBadges = {
  users: 0,
  benixpay: 0,
  platform: 0,
  blog_submissions: 0,
  pending_submissions: 0,
  ad_campaigns: 0,
  smm_orders: 0,
  messages: 0,
  withdrawals: 0,
  deposits: 0,
  pending_ads: 0,
  pending_kyc: 0,
  stories: 0,
  videos: 0,
  monetization: 0
};

interface AdminBadgeContextType {
  badges: AdminBadges;
  settingsTotal: number;
  refresh: () => Promise<void>;
  markSeen: (features: string[]) => Promise<void>;
}

const AdminBadgeContext = createContext<AdminBadgeContextType>({
  badges: EMPTY_BADGES,
  settingsTotal: 0,
  refresh: async () => {},
  markSeen: async () => {}
});

export const AdminBadgeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [badges, setBadges] = useState<AdminBadges>(EMPTY_BADGES);
  const [settingsTotal, setSettingsTotal] = useState<number>(0);

  const refresh = useCallback(async () => {
    const token = getAuthToken();
    if (!token) return;
    try {
      const res = await fetch('/api/admin/badges', {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await res.json().catch(() => ({}));
      if (data?.success && data?.badges) {
        setBadges({ ...EMPTY_BADGES, ...data.badges });
        setSettingsTotal(Number(data.settingsTotal || 0));
      }
    } catch {}
  }, []);

  const markSeen = useCallback(async (features: string[]) => {
    const token = getAuthToken();
    if (!token || !features.length) return;
    try {
      await fetch('/api/admin/badges/seen', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ features })
      });
    } catch {}
    await refresh();
  }, [refresh]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 15000);
    const onRefresh = () => refresh();
    window.addEventListener('benix:admin-badges-refresh', onRefresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('benix:admin-badges-refresh', onRefresh);
    };
  }, [refresh]);

  return (
    <AdminBadgeContext.Provider value={{ badges, settingsTotal, refresh, markSeen }}>
      {children}
    </AdminBadgeContext.Provider>
  );
};

export const useAdminBadges = () => useContext(AdminBadgeContext);
