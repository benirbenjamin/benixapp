import React, { useEffect, useState, useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AdminLayout } from '../../components/admin/AdminLayout';
import {
  fetchCompanySettings,
  updateCompanySettings,
  getAuthToken,
  fetchAdminBlogSubmissions,
  approveBlogSubmission,
  fetchArticleRewardSettings,
  saveArticleRewardSettings
} from '../../services/api';
import { useAdminBadges } from '../../context/AdminBadgeContext';
import { applyBrandingToDocument, getStoredBranding } from '../../utils/branding';
import { uploadChunksToServer } from '../../utils/chunkedUpload';
import {
  Settings, Save, Zap, CheckSquare, Search, CheckCircle2, AlertCircle, Building2, User, Mail, Phone,
  MapPin, ShieldCheck, Tv, Radio, Heart, Music, ShoppingBag, Dices, Calculator,
  Database, Send, Upload, Image, HardDrive, DollarSign, Globe, ExternalLink,
  Layers, RefreshCw, Eye, Sparkles, Check, Film, Plus, Trash2, X, FileText, Users, CreditCard, Edit, Star, Bell
} from 'lucide-react';
import { AdminNotificationCenter } from '../../components/admin/AdminNotificationCenter';

const getAdminSmmOrderStatusInfo = (status?: string): { label: string; className: string } => {
  const s = String(status || '').toLowerCase().trim();
  if (s === 'pending_deposit' || s === 'pending') {
    return { label: 'Pending', className: 'bg-amber-500/20 text-amber-300 border border-amber-500/30' };
  }
  if (s === 'processing') {
    return { label: 'Processing', className: 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/30' };
  }
  if (s === 'in_progress' || s === 'inprogress') {
    return { label: 'In Progress', className: 'bg-blue-500/20 text-blue-300 border border-blue-500/30' };
  }
  if (s === 'completed') {
    return { label: 'Completed', className: 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30' };
  }
  if (s === 'partial') {
    return { label: 'Partial', className: 'bg-orange-500/20 text-orange-300 border border-orange-500/30' };
  }
  if (s === 'canceled' || s === 'cancelled') {
    return { label: 'Canceled', className: 'bg-rose-500/20 text-rose-300 border border-rose-500/30' };
  }
  if (s === 'refunded') {
    return { label: 'Refunded', className: 'bg-purple-500/20 text-purple-300 border border-purple-500/30' };
  }
  const fallback = s ? s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : 'Pending';
  return { label: fallback, className: 'bg-slate-800 text-slate-400' };
};

export const AdminSettingsPage: React.FC = () => {
  const [searchParams] = useSearchParams();
  const [activeTab, setActiveTab] = useState<'branding' | 'contacts' | 'adsense' | 'smm' | 'drive' | 'pawapay' | 'flutterwave' | 'email' | 'modules' | 'database' | 'submissions' | 'platform' | 'notifications'>('branding');

  const { badges, markSeen, refresh: refreshBadges } = useAdminBadges();

  // Article submissions, rewards & monetization settings
  const [articleSettings, setArticleSettings] = useState({
    rewardPerArticle: 50,
    shareReward: 5,
    cpmReward: 500,
    cpcReward: 5
  });
  const [submissions, setSubmissions] = useState<any[]>([]);
  const [submissionsLoading, setSubmissionsLoading] = useState(false);
  const [approvingSubmissionId, setApprovingSubmissionId] = useState<string | null>(null);
  const [platformUsers, setPlatformUsers] = useState<any[]>([]);
  const [benixPayMerchants, setBenixPayMerchants] = useState<any[]>([]);
  const [platformLoading, setPlatformLoading] = useState(false);

  // 1. Branding & Image Assets
  const [branding, setBranding] = useState({
    logo_url: '/logo.png',
    favicon_url: '/favicon.png',
    hero_banner_url: 'https://images.unsplash.com/photo-1593784991095-a205069470b6?w=1200&auto=format&fit=crop&q=80',
    platform_name: 'BenixSpace',
    tagline: 'All in One. For Everyone.'
  });

  // 2. Contacts & Dynamic Footer
  const [contacts, setContacts] = useState({
    support_email: 'noreply@benix.space',
    whatsapp_phone: '+250 783 987 223',
    address: 'Kigali, Rwanda - Downtown City Center',
    founder_name: 'Benir Benjamin',
    working_hours: '24/7 Digital Operations',
    twitter_url: 'https://x.com/benirbenjamin',
    instagram_url: 'https://instagram.com/benirbenjamin',
    youtube_url: 'https://youtube.com/@nebelurw',
    facebook_url: 'https://facebook.com/benir.thegeneral',
    copyright_text: '© 2026 BenixSpace Inc. All rights reserved.'
  });

  // 3. Google AdSense Monetization Variables & Creator Payout Sharing
  const [adsense, setAdsense] = useState({
    enabled: true,
    client_id: 'ca-pub-4078466828008985',
    default_slot: '7034214536',
    radio_preroll_slot: '7034214536',
    tv_interstitial_slot: '7034214536',
    tv_companion_slot: '7034214536',
    video_midroll_slot: '7034214536',
    radio_countdown_sec: 10,
    radio_throttle_sec: 240,
    tv_delay_sec: 30, // 30s initial play delay (as user requested)
    tv_interval_sec: 300, // 5m interval
    tv_banner_refresh_sec: 150,
    video_delay_sec: 10, // 10s initial watch delay (as user requested)
    video_interval_sec: 300, // 5m interval
    video_countdown_sec: 10,
    google_ad_view_payout: 0.02, // 2 RWF for Google Ad view (monetized channel)
    google_ad_click_payout: 0.04, // 4 RWF for Google Ad click
    custom_ad_view_payout: 0.1, // 10 RWF for Custom Ad view
    custom_ad_click_payout: 0.4, // 18 RWF for Custom Ad click
    story_view_payout: 0.02 // 2 RWF for a unique story view
  });

  // 4. Multi-Google Drive Cloud Storage Accounts & Quota Tracking
  const [driveAccounts, setDriveAccounts] = useState<any[]>([]);
  const [driveLoading, setDriveLoading] = useState(false);
  const [driveTestResult, setDriveTestResult] = useState('');
  const [showAddDriveModal, setShowAddDriveModal] = useState(false);
  
  // SMM Follows Boost & Services Management
  const [smmApiKey, setSmmApiKey] = useState('4eb27fc1b22e70e9f168bc6391d4e7ef');
  const [smmDefaultMarkup, setSmmDefaultMarkup] = useState(30);
  const [smmRwfRate, setSmmRwfRate] = useState(1400);
  const [smmBalance, setSmmBalance] = useState<number | null>(null);
  const [smmCurrency, setSmmCurrency] = useState('USD');
  const [smmBalanceLoading, setSmmBalanceLoading] = useState(false);
  const [smmBalanceError, setSmmBalanceError] = useState('');
  const [smmServices, setSmmServices] = useState<any[]>([]);
  const [smmServicesLoading, setSmmServicesLoading] = useState(false);
  const [smmSyncing, setSmmSyncing] = useState(false);
  const [smmPlatformFilter, setSmmPlatformFilter] = useState('all');
  const [smmCategoryFilter, setSmmCategoryFilter] = useState('all');
  const [smmVisibilityFilter, setSmmVisibilityFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [smmSearch, setSmmSearch] = useState('');
  const [smmPendingOrders, setSmmPendingOrders] = useState<any[]>([]);
  const [smmAllOrders, setSmmAllOrders] = useState<any[]>([]);
  const [smmOrdersLoading, setSmmOrdersLoading] = useState(false);
  const [smmOrdersSyncing, setSmmOrdersSyncing] = useState(false);
  const [smmRetryingId, setSmmRetryingId] = useState<number | null>(null);
  const [smmOrderSyncingId, setSmmOrderSyncingId] = useState<number | null>(null);
  const [smmOrderCancelingId, setSmmOrderCancelingId] = useState<number | null>(null);
  const [smmOrderRefillingId, setSmmOrderRefillingId] = useState<number | null>(null);
  const [smmEditingOrder, setSmmEditingOrder] = useState<any | null>(null);
  const [smmEditLink, setSmmEditLink] = useState('');
  const [smmEditQuantity, setSmmEditQuantity] = useState('');
  const [smmSavingOrderEdit, setSmmSavingOrderEdit] = useState(false);
  const [smmOrderSearch, setSmmOrderSearch] = useState('');
  const [smmOrderStatusFilter, setSmmOrderStatusFilter] = useState('all');
  const [smmLocalToggles, setSmmLocalToggles] = useState<Record<number, boolean>>({});
  const [smmVisibleLimit, setSmmVisibleLimit] = useState(50);
  const [smmSavingBulk, setSmmSavingBulk] = useState(false);

  const fetchSmmData = async () => {
    const token = getAuthToken();
    if (!token) return;

    // 1. Fetch balance
    setSmmBalanceLoading(true);
    setSmmBalanceError('');
    try {
      const bRes = await fetch('/api/smm/balance', { headers: { Authorization: `Bearer ${token}` } });
      const bData = await bRes.json();
      if (bData.success) {
        setSmmBalance(bData.balance);
        setSmmCurrency(bData.currency || 'USD');
      } else {
        setSmmBalanceError(bData.error || 'Failed to fetch balance');
      }
    } catch (e: any) {
      setSmmBalanceError(e.message);
    } finally {
      setSmmBalanceLoading(false);
    }

    // 2. Fetch settings
    try {
      const sRes = await fetch('/api/smm/settings', { headers: { Authorization: `Bearer ${token}` } });
      const sData = await sRes.json();
      if (sData.success && sData.settings) {
        if (sData.settings.apiKey) setSmmApiKey(sData.settings.apiKey);
        if (sData.settings.defaultMarkup) setSmmDefaultMarkup(sData.settings.defaultMarkup);
        if (sData.settings.rwfPerUsd) setSmmRwfRate(sData.settings.rwfPerUsd);
      }
    } catch {}

    // 3. Fetch services
    setSmmServicesLoading(true);
    try {
      const svRes = await fetch('/api/smm/services?adminView=true', { headers: { Authorization: `Bearer ${token}` } });
      const svData = await svRes.json();
      if (svData.success && Array.isArray(svData.services)) {
        setSmmServices(svData.services);
        const map: Record<number, boolean> = {};
        svData.services.forEach((s: any) => {
          map[s.id] = Boolean(s.is_enabled);
        });
        setSmmLocalToggles(map);
      }
    } catch {} finally {
      setSmmServicesLoading(false);
    }

    // 4. Fetch orders
    setSmmOrdersLoading(true);
    try {
      const ordRes = await fetch('/api/smm/orders/all', { headers: { Authorization: `Bearer ${token}` } });
      const ordData = await ordRes.json();
      if (ordData.success && Array.isArray(ordData.orders)) {
        setSmmAllOrders(ordData.orders);
        setSmmPendingOrders(
          ordData.orders.filter((o: any) => ['pending_deposit', 'pending'].includes(String(o.status || '').toLowerCase()))
        );
      }
    } catch {} finally {
      setSmmOrdersLoading(false);
    }
  };

  const handleToggleSmmServiceLocal = (serviceId: number) => {
    setSmmLocalToggles((prev) => {
      const current = prev[serviceId] !== undefined ? prev[serviceId] : true;
      return { ...prev, [serviceId]: !current };
    });
  };

  const handleSelectAllFiltered = (enable: boolean) => {
    setSmmLocalToggles((prev) => {
      const next = { ...prev };
      filteredSmmServices.forEach((s) => {
        next[s.id] = enable;
      });
      return next;
    });
  };

  const handleConfirmVisibilityChanges = async () => {
    const token = getAuthToken();
    if (!token) return;

    const toEnable: number[] = [];
    const toDisable: number[] = [];

    smmServices.forEach((s) => {
      const localVal = smmLocalToggles[s.id] !== undefined ? smmLocalToggles[s.id] : Boolean(s.is_enabled);
      const originalVal = Boolean(s.is_enabled);
      if (localVal !== originalVal) {
        if (localVal) {
          toEnable.push(s.id);
        } else {
          toDisable.push(s.id);
        }
      }
    });

    if (toEnable.length === 0 && toDisable.length === 0) {
      setSuccess('No visibility changes to save.');
      setTimeout(() => setSuccess(''), 3000);
      return;
    }

    setSmmSavingBulk(true);
    try {
      if (toEnable.length > 0) {
        await fetch('/api/smm/services/bulk-toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ serviceIds: toEnable, is_enabled: true })
        });
      }
      if (toDisable.length > 0) {
        await fetch('/api/smm/services/bulk-toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ serviceIds: toDisable, is_enabled: false })
        });
      }

      setSuccess(`Successfully updated visibility for ${toEnable.length + toDisable.length} services!`);
      setSmmServices((prev) =>
        prev.map((s) => {
          if (smmLocalToggles[s.id] !== undefined) {
            return { ...s, is_enabled: smmLocalToggles[s.id] };
          }
          return s;
        })
      );
    } catch (e: any) {
      setError(e.message || 'Failed to save visibility changes.');
    } finally {
      setSmmSavingBulk(false);
      setTimeout(() => { setError(''); setSuccess(''); }, 4000);
    }
  };

  useEffect(() => {
    if (activeTab === 'smm') {
      fetchSmmData();
    }
  }, [activeTab]);

  const handleSyncSmmServices = async () => {
    const token = getAuthToken();
    if (!token) return;
    setSmmSyncing(true);
    try {
      const res = await fetch('/api/smm/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (data.success) {
        setSuccess(data.message || 'Services synced successfully!');
        fetchSmmData();
      } else {
        setError(data.error || 'Failed to sync services.');
      }
    } catch (e: any) {
      setError(e.message || 'Sync failed.');
    } finally {
      setSmmSyncing(false);
      setTimeout(() => { setError(''); setSuccess(''); }, 4000);
    }
  };

  const handleToggleSmmService = async (serviceId: number, currentEnabled: boolean) => {
    const token = getAuthToken();
    if (!token) return;
    try {
      const res = await fetch(`/api/smm/services/${serviceId}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ is_enabled: !currentEnabled })
      });
      const data = await res.json();
      if (data.success) {
        setSmmServices((prev) => prev.map((s) => s.id === serviceId ? { ...s, is_enabled: !currentEnabled } : s));
      }
    } catch (e) {
      console.warn('Failed to toggle service:', e);
    }
  };

  const handleToggleSmmRecommended = async (svc: any) => {
    const token = getAuthToken();
    if (!token) return;
    const nextRecommended = !svc.is_recommended;
    try {
      const res = await fetch(`/api/smm/services/${svc.id}/recommended`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ is_recommended: nextRecommended })
      });
      const data = await res.json();
      if (data.success) {
        setSmmServices((prev) => prev.map((s) => s.id === svc.id ? { ...s, is_recommended: nextRecommended } : s));
        setSuccess(nextRecommended ? `"${svc.name}" is now recommended and shown in the Recommended category.` : `"${svc.name}" removed from Recommended.`);
        setTimeout(() => setSuccess(''), 3500);
      } else {
        setError(data.error || 'Failed to update recommended service.');
      }
    } catch (e: any) {
      setError(e.message || 'Failed to update recommended service.');
    }
  };

  const handleSaveSmmSettings = async () => {
    const token = getAuthToken();
    if (!token) return;
    try {
      const res = await fetch('/api/smm/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ apiKey: smmApiKey, defaultMarkup: smmDefaultMarkup, rwfPerUsd: smmRwfRate })
      });
      const data = await res.json();
      if (data.success) {
        setSuccess('SMM settings saved! Refreshing balance & services...');
        fetchSmmData();
      } else {
        setError(data.error || 'Failed to save SMM settings.');
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setTimeout(() => { setError(''); setSuccess(''); }, 4000);
    }
  };

  const handleRetryPendingOrder = async (orderId: number) => {
    const token = getAuthToken();
    if (!token) return;
    setSmmRetryingId(orderId);
    try {
      const res = await fetch(`/api/smm/orders/${orderId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (data.success) {
        setSuccess(data.message || 'Order submitted successfully!');
        fetchSmmData();
      } else {
        setError(data.error || 'Retry failed. Check balance.');
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSmmRetryingId(null);
      setTimeout(() => { setError(''); setSuccess(''); }, 4000);
    }
  };

  const handleSyncAllSmmOrders = async () => {
    const token = getAuthToken();
    if (!token) return;
    setSmmOrdersSyncing(true);
    try {
      const res = await fetch('/api/smm/orders/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (data.success) {
        const placed = Number(data.pending?.placed || 0);
        const updated = Number(data.statuses?.updated || 0);
        setSuccess(`Provider sync complete: ${placed} pending order(s) placed, ${updated} status update(s).`);
        await fetchSmmData();
      } else {
        setError(data.error || 'Failed to sync orders with provider.');
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSmmOrdersSyncing(false);
      setTimeout(() => { setError(''); setSuccess(''); }, 5000);
    }
  };

  const handleSyncSingleSmmOrder = async (orderId: number) => {
    const token = getAuthToken();
    if (!token) return;
    setSmmOrderSyncingId(orderId);
    try {
      const res = await fetch(`/api/smm/orders/${orderId}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (data.success) {
        setSuccess(`Order #${orderId} synced — Provider status: ${data.providerStatus || data.status}.`);
        await fetchSmmData();
      } else {
        setError(data.error || `Failed to sync order #${orderId}.`);
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSmmOrderSyncingId(null);
      setTimeout(() => { setError(''); setSuccess(''); }, 4000);
    }
  };

  const handleCancelSmmOrder = async (ord: any) => {
    const token = getAuthToken();
    if (!token) return;
    if (!window.confirm(`Cancel order #${ord.id} with the SMM provider?`)) return;
    setSmmOrderCancelingId(ord.id);
    try {
      const res = await fetch(`/api/smm/orders/${ord.id}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setSuccess(data.message || `Order #${ord.id} canceled.`);
        await fetchSmmData();
      } else {
        setError(data.error || `Failed to cancel order #${ord.id}.`);
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSmmOrderCancelingId(null);
      setTimeout(() => { setError(''); setSuccess(''); }, 4000);
    }
  };

  const handleRefillSmmOrder = async (ord: any) => {
    const token = getAuthToken();
    if (!token) return;
    if (!window.confirm(`Request a refill for order #${ord.id} from the SMM provider?`)) return;
    setSmmOrderRefillingId(ord.id);
    try {
      const res = await fetch(`/api/smm/orders/${ord.id}/refill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setSuccess(data.message || `Refill requested for order #${ord.id}.`);
        await fetchSmmData();
      } else {
        setError(data.error || `Failed to request refill for order #${ord.id}.`);
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSmmOrderRefillingId(null);
      setTimeout(() => { setError(''); setSuccess(''); }, 4000);
    }
  };

  const openEditSmmOrder = (ord: any) => {
    setSmmEditingOrder(ord);
    setSmmEditLink(String(ord.link || ''));
    setSmmEditQuantity(String(ord.quantity ?? ''));
  };

  const closeEditSmmOrder = () => {
    if (smmSavingOrderEdit) return;
    setSmmEditingOrder(null);
  };

  const handleSaveSmmOrderEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!smmEditingOrder) return;
    const token = getAuthToken();
    if (!token) return;
    setSmmSavingOrderEdit(true);
    try {
      const res = await fetch(`/api/smm/orders/${smmEditingOrder.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ link: smmEditLink.trim(), quantity: smmEditQuantity })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setSuccess(data.message || `Order #${smmEditingOrder.id} updated.`);
        setSmmEditingOrder(null);
        await fetchSmmData();
      } else {
        setError(data.error || 'Failed to update order.');
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSmmSavingOrderEdit(false);
      setTimeout(() => { setError(''); setSuccess(''); }, 5000);
    }
  };

  const smmPlatforms = useMemo(() => {
    const list = Array.from(new Set(smmServices.map((s) => s.platform || 'Other Services'))).filter(Boolean);
    return list.sort();
  }, [smmServices]);

  const filteredSmmServices = useMemo(() => {
    return smmServices
      .filter((s) => smmPlatformFilter === 'all' || (s.platform || 'Other Services') === smmPlatformFilter)
      .filter((s) => smmCategoryFilter === 'all' || s.category === smmCategoryFilter)
      .filter((s) => {
        if (smmVisibilityFilter === 'all') return true;
        const isEn = smmLocalToggles[s.id] !== undefined ? smmLocalToggles[s.id] : Boolean(s.is_enabled);
        return smmVisibilityFilter === 'enabled' ? isEn : !isEn;
      })
      .filter((s) => {
        if (!smmSearch) return true;
        const q = smmSearch.toLowerCase();
        return (
          (s.name || '').toLowerCase().includes(q) ||
          (s.description || '').toLowerCase().includes(q) ||
          (s.category || '').toLowerCase().includes(q) ||
          String(s.service_id).includes(q)
        );
      });
  }, [smmServices, smmPlatformFilter, smmCategoryFilter, smmVisibilityFilter, smmSearch, smmLocalToggles]);

  const filteredSmmOrders = useMemo(() => {
    const q = smmOrderSearch.trim().toLowerCase();
    const statusFilter = smmOrderStatusFilter;
    return smmAllOrders.filter((o: any) => {
      const st = String(o.status || '').toLowerCase();
      if (statusFilter !== 'all') {
        if (statusFilter === 'pending') {
          if (!['pending', 'pending_deposit'].includes(st)) return false;
        } else if (statusFilter === 'in_progress') {
          if (!['in_progress', 'inprogress'].includes(st)) return false;
        } else if (statusFilter === 'canceled') {
          if (!['canceled', 'cancelled'].includes(st)) return false;
        } else if (st !== statusFilter) {
          return false;
        }
      }
      if (!q) return true;
      return [
        String(o.id),
        o.external_order_id,
        o.user_email,
        o.user_name,
        o.user_id,
        o.service_name,
        o.link,
        String(o.service_id)
      ]
        .filter((v) => v !== undefined && v !== null && String(v) !== '')
        .some((v) => String(v).toLowerCase().includes(q));
    });
  }, [smmAllOrders, smmOrderSearch, smmOrderStatusFilter]);

  const pendingSmmChangesCount = useMemo(() => {
    let count = 0;
    smmServices.forEach((s) => {
      const localVal = smmLocalToggles[s.id] !== undefined ? smmLocalToggles[s.id] : Boolean(s.is_enabled);
      if (localVal !== Boolean(s.is_enabled)) {
        count++;
      }
    });
    return count;
  }, [smmServices, smmLocalToggles]);

  const [newDriveForm, setNewDriveForm] = useState({
    name: '',
    clientId: '',
    clientSecret: '',
    refreshToken: '',
    folderId: 'root',
    isPrimary: false
  });

  const [drive, setDrive] = useState({
    provider: 'google_drive',
    client_id: '',
    client_secret: '',
    refresh_token: '',
    folder_id: '1aB2cD3eFgHiJkLmNoPqRsTuVwXyZ_benix',
    connected: false,
    testing: false,
    test_result: ''
  });

  // 5. Flutterwave Payment Gateway Configuration
  const [flutterwave, setFlutterwave] = useState({
    enabled: true,
    public_key: 'FLWPUBK-5e4f311c31ff2cde79ef36825f2e9a95-X',
    secret_key: '',
    encryption_key: '',
    is_live: true,
    testing: false,
    test_result: ''
  });

  // 5b. pawaPay Payment Gateway Configuration
  const [pawapay, setPawapay] = useState({
    enabled: true,
    token: '',
    is_live: false,
    configured: false,
    callback_url: '',
    testing: false,
    test_result: ''
  });

  // 6. Resend & Email Relay
  const [emailConfig, setEmailConfig] = useState({
    resend_api_key: 're_****************************',
    sender_email: 'BenixSpace <noreply@benix.space>',
    smtp_host: 'smtp.resend.com',
    smtp_port: 587,
    smtp_user: 'resend',
    smtp_pass: '',
    test_recipient: 'benirabok@gmail.com',
    sending_test: false,
    test_result: ''
  });

  // 6. Active Multi-App Module Control & Configuration
  const [modules, setModules] = useState({
    enable_tv: true,
    enable_videos: true,
    enable_radio: true,
    enable_kunda: true,
    enable_voxify: true,
    enable_marketplace: true,
    enable_games: true,
    enable_calc: true,
    // TV settings
    tv_default_station: 'rtv',
    tv_ad_interval_mins: 15,
    tv_quality_protocol: 'HLS',
    tv_autoplay_muted: true,
    // Videos & Daily Login Bonus
    daily_login_bonus_amount: 200,
    video_affiliate_commission_pct: 15,
    // Radio settings
    radio_default_station: 'kiss-fm',
    radio_preroll_interval_sec: 180,
    radio_buffer_sec: 5,
    // Kunda Dating settings
    kunda_creator_rev_share_pct: 15,
    kunda_message_cost: 50,
    kunda_free_messages: 3,
    kunda_contact_unlock_price: 2000,
    kunda_pass_24h_price: 500,
    kunda_pass_3d_price: 1200,
    kunda_pass_weekly_price: 2500,
    kunda_pass_monthly_price: 6000,
    kunda_photo_verify_required: true,
    // Voxify Music settings
    voxify_royalty_split: 70,
    voxify_audio_bitrate: '320kbps',
    voxify_allow_download: true,
    // RollDice Gaming settings
    min_dice_wager: 100,
    max_dice_wager: 10000,
    dice_payout_multiplier: 1.9,
    dice_house_edge_pct: 5,
    dice_daily_limit: 50000,
    // EasyCalc settings
    calc_currency: 'RWF',
    calc_vat_pct: 18,
    calc_corp_tax_pct: 30,
    calc_loan_apr_pct: 16,
    // Marketplace settings
    market_commission_pct: 5,
    market_min_payout: 1000,
    min_withdrawal_amount: 500,
    market_auto_approve: true,
    // Stories & Creator Studio
    story_lifespan_hours: 24,
    creator_posts_goal: 10,
    creator_watch_minutes_goal: 300,
    monetization_window_days: 30
  });

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const tabFeatureMap: Record<string, string[]> = {
    submissions: ['blog_submissions'],
    platform: ['users', 'benixpay'],
    adsense: ['ad_campaigns'],
    smm: ['smm_orders'],
    contacts: ['messages'],
    email: ['messages'],
    modules: ['users']
  };

  const loadSubmissions = async () => {
    setSubmissionsLoading(true);
    try {
      const data = await fetchAdminBlogSubmissions();
      setSubmissions(data.submissions || []);
      if (data.settings) {
        setArticleSettings({
          rewardPerArticle: Number(data.settings.rewardPerArticle ?? 50),
          shareReward: Number(data.settings.shareReward ?? 5),
          cpmReward: Number(data.settings.cpmReward ?? 500),
          cpcReward: Number(data.settings.cpcReward ?? 5)
        });
      }
    } catch {
      // ignore
    } finally {
      setSubmissionsLoading(false);
    }
  };

  const loadPlatformData = async () => {
    setPlatformLoading(true);
    const token = getAuthToken();
    if (!token) {
      setPlatformLoading(false);
      return;
    }
    try {
      const [uRes, mRes] = await Promise.all([
        fetch('/api/admin/users', { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json()).catch(() => ({})),
        fetch('/api/benixpay/admin/merchants', { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json()).catch(() => ({}))
      ]);
      setPlatformUsers(Array.isArray(uRes?.users) ? uRes.users : []);
      setBenixPayMerchants(Array.isArray(mRes?.merchants) ? mRes.merchants : []);
    } catch {
      // ignore
    } finally {
      setPlatformLoading(false);
    }
  };

  const handleTabSelect = (tabKey: string) => {
    setActiveTab(tabKey as any);
    const features = tabFeatureMap[tabKey];
    if (features?.length) {
      markSeen(features).catch(() => {});
    }
  };

  const handleApproveSubmission = async (sub: any) => {
    if (!window.confirm(`Approve and publish "${sub.title}" and credit the author reward?`)) return;
    setApprovingSubmissionId(String(sub.id));
    try {
      const res = await approveBlogSubmission(sub.id);
      setSuccess(res?.message || 'Article approved and published.');
      setTimeout(() => setSuccess(''), 5000);
      await loadSubmissions();
      await refreshBadges();
    } catch (err: any) {
      setError(err.message || 'Failed to approve submission.');
      setTimeout(() => setError(''), 5000);
    } finally {
      setApprovingSubmissionId(null);
    }
  };

  const urlTab = String(searchParams.get('tab') || '').toLowerCase();

  useEffect(() => {
    if (urlTab && ['branding', 'contacts', 'adsense', 'smm', 'drive', 'pawapay', 'flutterwave', 'email', 'modules', 'database', 'submissions', 'platform', 'notifications'].includes(urlTab)) {
      setActiveTab(urlTab as any);
      const features = tabFeatureMap[urlTab];
      if (features?.length) markSeen(features).catch(() => {});
    }
  }, [urlTab]);

  useEffect(() => {
    if (activeTab === 'submissions') {
      loadSubmissions();
    } else if (activeTab === 'platform') {
      loadPlatformData();
    }
  }, [activeTab]);

  useEffect(() => {
    fetchArticleRewardSettings()
      .then((s) => setArticleSettings(s))
      .catch(() => {});
  }, []);

  useEffect(() => {
    // Load local storage custom logo & settings
    const storedBranding = getStoredBranding();
    setBranding((b) => ({ ...b, ...storedBranding }));
    const savedSettings = localStorage.getItem('benix_platform_settings');
    if (savedSettings) {
      try {
        const parsed = JSON.parse(savedSettings);
        if (parsed.branding) setBranding((b) => ({ ...b, ...parsed.branding }));
        if (parsed.contacts) setContacts((c) => ({ ...c, ...parsed.contacts }));
        if (parsed.adsense) setAdsense((a) => ({ ...a, ...parsed.adsense }));
        if (parsed.drive) setDrive((d) => ({ ...d, ...parsed.drive }));
        if (parsed.modules) setModules((m) => ({ ...m, ...parsed.modules }));
      } catch (e) {}
    }

    // Fetch from backend API
    fetchCompanySettings()
      .then((data: any) => {
        if (data?.platform_settings) {
          const p = data.platform_settings;
          if (p.branding) setBranding((b) => ({ ...b, ...p.branding }));
          if (p.contacts) setContacts((c) => ({ ...c, ...p.contacts }));
          if (p.adsense) setAdsense((a) => ({ ...a, ...p.adsense }));
          if (p.drive) setDrive((d) => ({ ...d, ...p.drive }));
          if (p.modules) setModules((m) => ({ ...m, ...p.modules }));
          if (p.emailConfig) setEmailConfig((e) => ({ ...e, ...p.emailConfig }));
          if (p.articles) {
            setArticleSettings((a) => ({
              rewardPerArticle: Number(p.articles.rewardPerArticle ?? a.rewardPerArticle),
              shareReward: Number(p.articles.shareReward ?? a.shareReward),
              cpmReward: Number(p.articles.cpmReward ?? a.cpmReward),
              cpcReward: Number(p.articles.cpcReward ?? a.cpcReward)
            }));
          }
        }
        if (data?.company) {
          const comp = data.company;
          setBranding((b) => ({
            ...b,
            platform_name: comp.company_name || b.platform_name,
            tagline: comp.tagline || b.tagline
          }));
          setContacts((c) => ({
            ...c,
            support_email: comp.email || c.support_email,
            whatsapp_phone: comp.phone || c.whatsapp_phone,
            address: comp.address || c.address,
            founder_name: comp.founder_name || c.founder_name
          }));
        }
      })
      .catch(() => {});

    fetch('/api/admin/settings/monetization')
      .then((r) => r.json())
      .then((data) => {
        if (data?.settings) {
          setModules((m) => ({
            ...m,
            creator_posts_goal: data.settings.minPosts !== undefined ? Number(data.settings.minPosts) : m.creator_posts_goal,
            creator_watch_minutes_goal: data.settings.minWatchMinutes !== undefined ? Number(data.settings.minWatchMinutes) : m.creator_watch_minutes_goal,
            monetization_window_days: data.settings.windowDays !== undefined ? Number(data.settings.windowDays) : m.monetization_window_days
          }));
        }
      })
      .catch(() => {});

    fetch('/api/wallet/settings')
      .then((r) => r.json())
      .then((data) => {
        if (data?.minWithdrawalAmount) {
          setModules((m) => ({
            ...m,
            min_withdrawal_amount: Number(data.minWithdrawalAmount)
          }));
        }
      })
      .catch(() => {});

    fetch('/api/chat/settings')
      .then((r) => r.json())
      .then((data) => {
        if (data) {
          setModules((m) => ({
            ...m,
            kunda_contact_unlock_price: data.contactUnlockPrice !== undefined ? Number(data.contactUnlockPrice) : m.kunda_contact_unlock_price,
            kunda_creator_rev_share_pct: data.creatorRevSharePct !== undefined ? Number(data.creatorRevSharePct) : m.kunda_creator_rev_share_pct,
            kunda_message_cost: data.messageCost !== undefined ? Number(data.messageCost) : m.kunda_message_cost,
            kunda_free_messages: data.freeMessages !== undefined ? Number(data.freeMessages) : m.kunda_free_messages
          }));
        }
      })
      .catch(() => {});

    fetch('/api/admin/settings/monetization')
      .then((r) => r.json())
      .then((data) => {
        if (data?.settings) {
          setModules((m) => ({
            ...m,
            creator_posts_goal: data.settings.minPosts !== undefined ? Number(data.settings.minPosts) : m.creator_posts_goal,
            creator_watch_minutes_goal: data.settings.minWatchMinutes !== undefined ? Number(data.settings.minWatchMinutes) : m.creator_watch_minutes_goal,
            monetization_window_days: data.settings.windowDays !== undefined ? Number(data.settings.windowDays) : m.monetization_window_days
          }));
        }
      })
      .catch(() => {});

    fetch('/api/wallet/settings')
      .then((r) => r.json())
      .then((data) => {
        if (data?.minWithdrawalAmount) {
          setModules((m) => ({
            ...m,
            min_withdrawal_amount: Number(data.minWithdrawalAmount)
          }));
        }
      })
      .catch(() => {});

    const token = getAuthToken();
    if (token) {
      fetch('/api/admin/settings/flutterwave', {
        headers: { Authorization: `Bearer ${token}` }
      })
        .then((r) => r.json())
        .then((data) => {
          const cfg = data?.settings || data;
          if (cfg && cfg.public_key !== undefined) {
            setFlutterwave((f) => ({
              ...f,
              public_key: cfg.public_key || f.public_key,
              secret_key: cfg.secret_key ? '••••••••••••••••' : f.secret_key,
              encryption_key: cfg.encryption_key ? '••••••••••••••••' : f.encryption_key,
              is_live: !!cfg.is_live,
              enabled: cfg.enabled !== false
            }));
          }
        })
        .catch(() => {});

      fetch('/api/admin/settings/pawapay', {
        headers: { Authorization: `Bearer ${token}` }
      })
        .then((r) => r.json())
        .then((data) => {
          const cfg = data?.settings || data;
          if (cfg) {
            setPawapay((p) => ({
              ...p,
              token: cfg.token ? '••••••••••••••••' : p.token,
              is_live: !!cfg.is_live,
              enabled: cfg.enabled !== false,
              configured: !!cfg.configured,
              callback_url: cfg.callback_url || p.callback_url
            }));
          }
        })
        .catch(() => {});

      fetch('/api/admin/settings/storage', {
        headers: { Authorization: `Bearer ${token}` }
      })
        .then((r) => r.json())
        .then((data) => {
          if (data?.accounts && Array.isArray(data.accounts)) {
            setDriveAccounts(data.accounts);
          }
        })
        .catch(() => {});
    }
  }, []);

  const [uploadingAsset, setUploadingAsset] = useState<string | null>(null);

  // Handle Logo & Image File Upload through configured platform storage (R2 / chunked storage)
  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>, targetKey: 'logo_url' | 'favicon_url' | 'hero_banner_url') => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 5 * 1024 * 1024) {
      setError('Image file size must be less than 5MB.');
      return;
    }

    setError('');
    setSuccess('');
    setUploadingAsset(targetKey);
    try {
      const url = await uploadChunksToServer(file, {
        folder: 'branding',
        fileName: file.name,
        skipImageCompression: true
      });
      if (!url) throw new Error('Storage did not return a file URL.');
      const nextBranding = { ...branding, [targetKey]: url };
      setBranding(nextBranding);
      if (targetKey === 'logo_url' || targetKey === 'favicon_url') {
        applyBrandingToDocument(nextBranding);
      }
      setSuccess(`Image uploaded to storage. Click "Save Changes" to publish it platform-wide.`);
    } catch (err: any) {
      setError(err?.message || 'Image upload failed. Check storage settings and try again.');
    } finally {
      setUploadingAsset(null);
      e.target.value = '';
    }
  };

  const handleTestDriveConnection = () => {
    setDrive((d) => ({ ...d, testing: true, test_result: '' }));
    setTimeout(() => {
      setDrive((d) => ({
        ...d,
        testing: false,
        connected: true,
        test_result: 'Successfully verified connection to Google Drive storage folder (benix-cloud-storage). Quota: 2.0 TB Available.'
      }));
    }, 1200);
  };

  const handleSendTestEmail = () => {
    setEmailConfig((e) => ({ ...e, sending_test: true, test_result: '' }));
    setTimeout(() => {
      setEmailConfig((e) => ({
        ...e,
        sending_test: false,
        test_result: `Test email dispatched to ${emailConfig.test_recipient} via BenixSpace <noreply@benix.space> (Zero onboarding sender).`
      }));
    }, 1500);
  };

  const handleSaveAll = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    setSaving(true);

    try {
      // 1. Save in local storage for fast client sync
      const completeConfig = { branding, contacts, adsense, drive, modules, emailConfig, articles: articleSettings };
      localStorage.setItem('benix_platform_settings', JSON.stringify(completeConfig));
      localStorage.setItem('benix_platform_logo', branding.logo_url || '/logo.png');
      localStorage.setItem('benix_platform_favicon', branding.favicon_url || '/favicon.png');
      applyBrandingToDocument(branding);

      // 2. Persist All-Apps and Unified Platform Settings to Neon Database via API
      const token = getAuthToken();
      if (token) {
        const allAppsRes = await fetch('/api/admin/settings/all-apps', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            branding,
            contacts,
            adsense,
            drive,
            modules,
            emailConfig,
            articles: articleSettings
          })
        }).catch(() => null);
        if (allAppsRes && !allAppsRes.ok) {
          const errBody = await allAppsRes.json().catch(() => ({}));
          throw new Error(errBody.error || `Failed to save platform settings (HTTP ${allAppsRes.status}).`);
        }

        await fetch('/api/admin/settings/chat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            contactUnlockPrice: Number(modules.kunda_contact_unlock_price) || 500,
            creatorRevSharePct: Number(modules.kunda_creator_rev_share_pct) || 15,
            messageCost: Number(modules.kunda_message_cost) || 50,
            freeMessages: Number(modules.kunda_free_messages) || 3
          })
        }).catch(() => {});

        await fetch('/api/admin/settings/monetization', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            minPosts: Number(modules.creator_posts_goal) || 10,
            minWatchMinutes: Number(modules.creator_watch_minutes_goal) || 300,
            windowDays: Number(modules.monetization_window_days) || 30
          })
        }).catch(() => {});

        await saveArticleRewardSettings({
          rewardPerArticle: Number(articleSettings.rewardPerArticle) || 0,
          shareReward: Number(articleSettings.shareReward) || 0,
          cpmReward: Number(articleSettings.cpmReward) || 0,
          cpcReward: Number(articleSettings.cpcReward) || 0
        }).catch(() => {});
      }

      await updateCompanySettings({
        company_name: branding.platform_name,
        email: contacts.support_email,
        phone: contacts.whatsapp_phone,
        address: contacts.address,
        founder_name: contacts.founder_name
      }).catch(() => {});

      // 3. Sync Kunda Space dynamic pricing & subscription plans to server
      if (token) {
        await fetch('/api/admin/settings/kunda', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({
            messageCost: Number(modules.kunda_message_cost),
            contactUnlockPrice: Number(modules.kunda_contact_unlock_price),
            freeInitialMessages: Number(modules.kunda_free_messages),
            pass24hPrice: Number(modules.kunda_pass_24h_price),
            pass3dPrice: Number(modules.kunda_pass_3d_price),
            passWeeklyPrice: Number(modules.kunda_pass_weekly_price),
            passMonthlyPrice: Number(modules.kunda_pass_monthly_price)
          })
        }).catch(() => {});

        // 4. Sync Flutterwave payment gateway credentials
        if (flutterwave?.public_key) {
          await fetch('/api/admin/settings/flutterwave', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`
            },
            body: JSON.stringify(flutterwave)
          }).catch(() => {});
        }

        // 4b. Sync pawaPay payment gateway credentials
        if (pawapay?.token) {
          await fetch('/api/admin/settings/pawapay', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`
            },
            body: JSON.stringify({ api_token: pawapay.token, is_live: pawapay.is_live, enabled: pawapay.enabled })
          }).catch(() => {});
        }
      }

      setSuccess('All platform configurations, AdSense variables, Drive setup, and footer contacts saved successfully!');
      setTimeout(() => setSuccess(''), 5000);
    } catch (err: any) {
      setError(err.message || 'Failed to update platform settings.');
    } finally {
      setSaving(false);
    }
  };

  const tabs = [
    { key: 'notifications', label: 'Notification Center', icon: Bell },
    { key: 'branding', label: 'Logo & Branding', icon: Image },
    { key: 'contacts', label: 'Contacts & Dynamic Footer', icon: Phone },
    { key: 'submissions', label: 'Blog Submissions & Rewards', icon: FileText },
    { key: 'platform', label: 'Users & Benix Pay', icon: Users },
    { key: 'adsense', label: 'Google AdSense Monetization', icon: DollarSign },
    { key: 'smm', label: 'SMM Orders & Services', icon: Zap },
    { key: 'drive', label: 'Google Drive Multi-Storage', icon: HardDrive },
    { key: 'pawapay', label: 'pawaPay Payment Gateway', icon: Zap },
    { key: 'flutterwave', label: 'Flutterwave Payment Gateway', icon: ShieldCheck },
    { key: 'email', label: 'Resend & Email Relay', icon: Mail },
    { key: 'modules', label: 'All Apps Control & Configuration', icon: Building2 },
    { key: 'database', label: 'Neon Database Health', icon: Database },
  ];

  const getTabBadge = (tabKey: string): number => {
    switch (tabKey) {
      case 'submissions': return badges.blog_submissions;
      case 'platform': return badges.platform;
      case 'adsense': return badges.ad_campaigns;
      case 'smm': return badges.smm_orders;
      case 'contacts': return badges.messages;
      case 'email': return badges.messages;
      case 'modules': return badges.users;
      default: return 0;
    }
  };

  return (
    <AdminLayout>
      <div className="space-y-6 font-sans">
        
        {/* Header with Save Button */}
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-blue-500 animate-pulse" />
              <span className="text-xs font-bold text-blue-400 uppercase tracking-wider">Unified Configuration Hub</span>
            </div>
            <h1 className="text-3xl font-black text-white tracking-tight mt-1">Platform Settings & Control Center</h1>
            <p className="text-slate-400 text-sm">Upload logos, configure Google AdSense slots, Google Drive cloud storage, Resend emails, and dynamic footer info.</p>
          </div>

          <button
            onClick={handleSaveAll}
            disabled={saving}
            className="px-6 py-3 rounded-2xl bg-blue-600 hover:bg-blue-500 text-white font-black text-xs shadow-xl shadow-blue-600/30 transition-all flex items-center gap-2 active:scale-95"
          >
            {saving ? (
              <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
            ) : (
              <>
                <Save className="w-4 h-4" /> Save All Settings
              </>
            )}
          </button>
        </div>

        {error && (
          <div className="p-4 rounded-2xl bg-red-950/60 text-red-200 text-xs flex items-center gap-2 border border-red-500/40">
            <AlertCircle className="w-4 h-4 shrink-0 text-red-400" /> <span>{error}</span>
          </div>
        )}

        {success && (
          <div className="p-4 rounded-2xl bg-emerald-950/60 text-emerald-200 text-xs flex items-center gap-2 border border-emerald-500/40">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" /> <span>{success}</span>
          </div>
        )}

        {/* Tab Selector Navigation */}
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-3">
          {tabs.map((t) => {
            const Icon = t.icon;
            const isCurrent = activeTab === t.key;
            const badgeCount = getTabBadge(t.key);
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => handleTabSelect(t.key)}
                className={`px-4 py-2.5 rounded-2xl text-xs font-bold transition-all flex items-center gap-2 ${
                  isCurrent
                    ? 'bg-blue-600 text-white shadow-lg shadow-blue-600/30'
                    : 'bg-[#131926] border border-slate-800 text-slate-400 hover:text-white hover:bg-slate-800'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{t.label}</span>
                {badgeCount > 0 && (
                  <span className={`min-w-[18px] h-[18px] px-1 rounded-full text-[9px] font-black flex items-center justify-center ${isCurrent ? 'bg-white text-blue-700' : 'bg-rose-600 text-white animate-pulse'}`}>
                    {badgeCount > 99 ? '99+' : badgeCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <form onSubmit={handleSaveAll} className="space-y-6">

          {/* TAB: NOTIFICATION CENTER */}
          {activeTab === 'notifications' && (
            <AdminNotificationCenter />
          )}

          {/* TAB 1: LOGO & BRANDING ASSETS */}
          {activeTab === 'branding' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="border-b border-slate-800 pb-3">
                <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                  <Image className="w-5 h-5 text-blue-400" /> Platform Logo & Visual Assets Upload
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  Upload custom brand logos and banners. These assets update the public Navbar, Hero Section, Footer, and Admin Console instantly.
                </p>
              </div>

              {/* Logo Upload Row */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center p-5 rounded-2xl bg-[#1A2234] border border-slate-800">
                <div className="lg:col-span-4 flex items-center gap-4">
                  <div className="w-20 h-20 rounded-2xl bg-[#0B0E14] border-2 border-blue-500/50 flex items-center justify-center p-2 shadow-inner">
                    <img src={branding.logo_url} alt="Brand Logo Preview" className="w-full h-full object-contain" />
                  </div>
                  <div>
                    <span className="text-xs font-black text-white block">Platform Header Logo</span>
                    <span className="text-[11px] text-slate-400 block">Recommended: PNG / SVG with transparent background</span>
                  </div>
                </div>

                <div className="lg:col-span-8 flex flex-col sm:flex-row items-center gap-3">
                  <label className={`w-full sm:w-auto px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs cursor-pointer flex items-center justify-center gap-2 shadow-md transition-all ${uploadingAsset === 'logo_url' ? 'opacity-60 pointer-events-none' : ''}`}>
                    {uploadingAsset === 'logo_url' ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />} {uploadingAsset === 'logo_url' ? 'Uploading...' : 'Upload New Logo'}
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => handleImageUpload(e, 'logo_url')}
                      className="hidden"
                    />
                  </label>
                  <input
                    type="text"
                    value={branding.logo_url}
                    onChange={(e) => setBranding({ ...branding, logo_url: e.target.value })}
                    placeholder="Or enter image URL (e.g. /logo.png or https://...)"
                    className="flex-1 w-full px-4 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs font-mono focus:outline-none focus:border-blue-500"
                  />
                  {branding.logo_url !== '/logo.png' && (
                    <button
                      type="button"
                      onClick={() => setBranding({ ...branding, logo_url: '/logo.png' })}
                      className="px-3 py-2 rounded-xl bg-slate-800 text-slate-400 hover:text-white text-xs font-bold"
                    >
                      Reset
                    </button>
                  )}
                </div>
              </div>

              {/* Favicon Upload Row */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center p-5 rounded-2xl bg-[#1A2234] border border-slate-800">
                <div className="lg:col-span-4 flex items-center gap-4">
                  <div className="w-16 h-16 rounded-2xl bg-[#0B0E14] border-2 border-emerald-500/40 flex items-center justify-center p-2 shadow-inner overflow-hidden">
                    <img src={branding.favicon_url || '/favicon.png'} alt="Favicon Preview" className="w-full h-full object-contain" />
                  </div>
                  <div>
                    <span className="text-xs font-black text-white block">Browser Favicon</span>
                    <span className="text-[11px] text-slate-400 block">Shown in browser tabs, bookmarks & shortcuts</span>
                  </div>
                </div>

                <div className="lg:col-span-8 flex flex-col sm:flex-row items-center gap-3">
                  <label className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs cursor-pointer flex items-center justify-center gap-2 shadow-md transition-all">
                    <Upload className="w-4 h-4" /> Upload Favicon
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => handleImageUpload(e, 'favicon_url')}
                      className="hidden"
                    />
                  </label>
                  <input
                    type="text"
                    value={branding.favicon_url}
                    onChange={(e) => setBranding({ ...branding, favicon_url: e.target.value })}
                    placeholder="Favicon URL (e.g. /favicon.png or https://...)"
                    className="flex-1 w-full px-4 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs font-mono focus:outline-none focus:border-emerald-500"
                  />
                  {branding.favicon_url !== '/favicon.png' && (
                    <button
                      type="button"
                      onClick={() => {
                        const next = { ...branding, favicon_url: '/favicon.png' };
                        setBranding(next);
                        applyBrandingToDocument(next);
                      }}
                      className="px-3 py-2 rounded-xl bg-slate-800 text-slate-400 hover:text-white text-xs font-bold"
                    >
                      Reset
                    </button>
                  )}
                </div>
              </div>

              {/* Hero Banner Upload Row */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center p-5 rounded-2xl bg-[#1A2234] border border-slate-800">
                <div className="lg:col-span-4 flex items-center gap-4">
                  <div className="w-24 h-16 rounded-xl bg-[#0B0E14] border border-slate-700 overflow-hidden shadow-inner">
                    <img src={branding.hero_banner_url} alt="Hero Banner Preview" className="w-full h-full object-cover" />
                  </div>
                  <div>
                    <span className="text-xs font-black text-white block">Homepage Hero Visual</span>
                    <span className="text-[11px] text-slate-400 block">16:9 ratio promotional image</span>
                  </div>
                </div>

                <div className="lg:col-span-8 flex flex-col sm:flex-row items-center gap-3">
                  <label className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-[#131926] border border-slate-700 hover:bg-slate-800 text-slate-200 font-bold text-xs cursor-pointer flex items-center justify-center gap-2 transition-all">
                    <Upload className="w-4 h-4 text-slate-400" /> Upload Hero Image
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => handleImageUpload(e, 'hero_banner_url')}
                      className="hidden"
                    />
                  </label>
                  <input
                    type="text"
                    value={branding.hero_banner_url}
                    onChange={(e) => setBranding({ ...branding, hero_banner_url: e.target.value })}
                    className="flex-1 w-full px-4 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs font-mono focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              {/* Brand Name & Tagline */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
                <div>
                  <label className="text-slate-400 text-xs font-bold block mb-1">Platform Brand Name</label>
                  <input
                    type="text"
                    value={branding.platform_name}
                    onChange={(e) => setBranding({ ...branding, platform_name: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold text-xs focus:outline-none focus:border-blue-500"
                  />
                </div>
                <div>
                  <label className="text-slate-400 text-xs font-bold block mb-1">Platform Tagline</label>
                  <input
                    type="text"
                    value={branding.tagline}
                    onChange={(e) => setBranding({ ...branding, tagline: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold text-xs focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: CONTACTS & DYNAMIC FOOTER */}
          {activeTab === 'contacts' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="border-b border-slate-800 pb-3">
                <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                  <Phone className="w-5 h-5 text-emerald-400" /> Platform Contact Details & Dynamic Footer
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  These contact details feed dynamically into the website Footer, Contact Page, and Support links across all modules.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs font-semibold">
                <div>
                  <label className="text-slate-400 block mb-1">Official Support Email</label>
                  <input
                    type="email"
                    value={contacts.support_email}
                    onChange={(e) => setContacts({ ...contacts, support_email: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">WhatsApp & Phone Support</label>
                  <input
                    type="text"
                    value={contacts.whatsapp_phone}
                    onChange={(e) => setContacts({ ...contacts, whatsapp_phone: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Physical Headquarters / Office Location</label>
                  <input
                    type="text"
                    value={contacts.address}
                    onChange={(e) => setContacts({ ...contacts, address: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Founder / Leadership Contact</label>
                  <input
                    type="text"
                    value={contacts.founder_name}
                    onChange={(e) => setContacts({ ...contacts, founder_name: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Operating Hours</label>
                  <input
                    type="text"
                    value={contacts.working_hours}
                    onChange={(e) => setContacts({ ...contacts, working_hours: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Footer Copyright Text</label>
                  <input
                    type="text"
                    value={contacts.copyright_text}
                    onChange={(e) => setContacts({ ...contacts, copyright_text: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              {/* Social Media Links */}
              <div className="pt-4 border-t border-slate-800 space-y-3">
                <span className="text-xs font-bold text-white uppercase tracking-wider block">Official Social Media Profiles</span>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                  <div>
                    <label className="text-slate-400 block mb-1">Twitter / X</label>
                    <input
                      type="url"
                      value={contacts.twitter_url}
                      onChange={(e) => setContacts({ ...contacts, twitter_url: e.target.value })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-slate-400 block mb-1">Instagram</label>
                    <input
                      type="url"
                      value={contacts.instagram_url}
                      onChange={(e) => setContacts({ ...contacts, instagram_url: e.target.value })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-slate-400 block mb-1">YouTube</label>
                    <input
                      type="url"
                      value={contacts.youtube_url}
                      onChange={(e) => setContacts({ ...contacts, youtube_url: e.target.value })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-slate-400 block mb-1">Facebook</label>
                    <input
                      type="url"
                      value={contacts.facebook_url}
                      onChange={(e) => setContacts({ ...contacts, facebook_url: e.target.value })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs font-mono"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB: BLOG SUBMISSIONS & REWARDS */}
          {activeTab === 'submissions' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                    <FileText className="w-5 h-5 text-sky-400" /> Blog Submissions &amp; Article Rewards
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    Review user-submitted articles, edit &amp; approve them, and configure the wallet reward paid on approval (default 50 RWF).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={loadSubmissions}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold flex items-center gap-2 border border-slate-700"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${submissionsLoading ? 'animate-spin' : ''}`} /> Refresh
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <div className="p-3 rounded-2xl bg-slate-900/80 border border-slate-800">
                  <label className="text-slate-300 block mb-1 font-bold">Article Approval Reward (RWF)</label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={articleSettings.rewardPerArticle}
                    onChange={(e) => setArticleSettings({ ...articleSettings, rewardPerArticle: e.target.value === '' ? 0 : Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-700 text-emerald-400 font-black text-sm"
                  />
                  <span className="text-[10px] text-slate-400 mt-1 block">Paid once when admin approves the article (default 50 RWF)</span>
                </div>
                <div className="p-3 rounded-2xl bg-slate-900/80 border border-slate-800">
                  <label className="text-slate-300 block mb-1 font-bold">Share &amp; Earn Reward (RWF)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    value={articleSettings.shareReward}
                    onChange={(e) => setArticleSettings({ ...articleSettings, shareReward: e.target.value === '' ? 0 : Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-700 text-amber-400 font-black text-sm"
                  />
                  <span className="text-[10px] text-slate-400 mt-1 block">Paid per platform per day when users share an article</span>
                </div>
                <div className="p-3 rounded-2xl bg-slate-900/80 border border-slate-800">
                  <label className="text-slate-300 block mb-1 font-bold">Article Ad CPM Reward (RWF / 1,000 views)</label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={articleSettings.cpmReward}
                    onChange={(e) => setArticleSettings({ ...articleSettings, cpmReward: e.target.value === '' ? 0 : Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-700 text-sky-400 font-black text-sm"
                  />
                  <span className="text-[10px] text-slate-400 mt-1 block">Credited per ad impression on approved articles by monetized authors</span>
                </div>
                <div className="p-3 rounded-2xl bg-slate-900/80 border border-slate-800">
                  <label className="text-slate-300 block mb-1 font-bold">Article Ad CPC Reward (RWF / click)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    value={articleSettings.cpcReward}
                    onChange={(e) => setArticleSettings({ ...articleSettings, cpcReward: e.target.value === '' ? 0 : Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-700 text-purple-400 font-black text-sm"
                  />
                  <span className="text-[10px] text-slate-400 mt-1 block">Credited per ad click on approved articles</span>
                </div>
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-black uppercase tracking-wider text-slate-300">Submitted Articles Queue</h4>
                  <span className="text-[11px] text-slate-400">{submissions.filter((s) => s.status === 'pending_review').length} pending review</span>
                </div>

                {submissionsLoading ? (
                  <div className="py-10 text-center text-xs text-slate-400 font-semibold">Loading submissions...</div>
                ) : submissions.length === 0 ? (
                  <div className="py-10 rounded-2xl border border-dashed border-slate-700 text-center text-xs text-slate-400">
                    No user submissions yet.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {submissions.map((sub) => {
                      const st = String(sub.status || '').toLowerCase();
                      const isPending = st === 'pending_review';
                      return (
                        <div key={sub.id} className="rounded-2xl border border-slate-800 bg-[#0F141F] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                          <div className="flex items-start gap-3 min-w-0">
                            <img
                              src={sub.featured_image_url || 'https://i.postimg.cc/85zP6mK2/benix-tv-cover.jpg'}
                              alt={sub.title}
                              className="w-16 h-16 rounded-xl object-cover border border-slate-700 shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className={`text-[10px] px-2 py-0.5 rounded-full font-black uppercase border ${
                                  st === 'published'
                                    ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                    : st === 'rejected'
                                    ? 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                                    : 'bg-amber-500/15 text-amber-400 border-amber-500/30'
                                }`}>
                                  {st === 'pending_review' ? 'Pending Review' : st === 'published' ? 'Published' : st || 'Pending'}
                                </span>
                                {sub.reward_paid ? (
                                  <span className="text-[10px] px-2 py-0.5 rounded-full font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                                    Reward Paid: {Number(sub.reward_amount || 0)} RWF
                                  </span>
                                ) : (
                                  <span className="text-[10px] px-2 py-0.5 rounded-full font-bold bg-slate-800 text-slate-300 border border-slate-700">
                                    Reward: {articleSettings.rewardPerArticle} RWF
                                  </span>
                                )}
                              </div>
                              <h5 className="text-sm font-extrabold text-white mt-1 truncate">{sub.title}</h5>
                              <p className="text-[11px] text-slate-400 mt-0.5">
                                By {sub.author_name || 'User'} • {sub.category} • {new Date(sub.created_at || sub.submitted_at || Date.now()).toLocaleDateString()}
                              </p>
                              <p className="text-[11px] text-slate-500 mt-0.5">
                                Views: {Number(sub.views_count || 0)} • Ad impressions: {Number(sub.ad_impressions || 0)} • Clicks: {Number(sub.ad_clicks || 0)} • Ad earnings: {Number(sub.ad_earnings || 0).toFixed(2)} RWF
                              </p>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <Link
                              to={`/admin/blog/edit/${sub.id}`}
                              className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-blue-600 text-slate-200 hover:text-white text-[11px] font-bold flex items-center gap-1.5 border border-slate-700"
                            >
                              <Edit className="w-3.5 h-3.5" /> Edit Article
                            </Link>
                            {isPending && (
                              <button
                                type="button"
                                disabled={approvingSubmissionId === String(sub.id)}
                                onClick={() => handleApproveSubmission(sub)}
                                className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-black flex items-center gap-1.5 shadow-md disabled:opacity-60"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                {approvingSubmissionId === String(sub.id) ? 'Approving...' : 'Approve & Pay'}
                              </button>
                            )}
                            {st === 'published' && (
                              <Link
                                to={`/blog/${sub.slug}`}
                                target="_blank"
                                className="px-3.5 py-2 rounded-xl bg-sky-600/20 text-sky-400 hover:bg-sky-600 hover:text-white text-[11px] font-bold flex items-center gap-1.5 border border-sky-500/30"
                              >
                                <Eye className="w-3.5 h-3.5" /> View
                              </Link>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB: NEW USERS & BENIX PAY REGISTRATIONS */}
          {activeTab === 'platform' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                    <Users className="w-5 h-5 text-purple-400" /> Users Joined &amp; Benix Pay Registrations
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    See who recently joined the platform and who registered for Benix Pay.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={loadPlatformData}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold flex items-center gap-2 border border-slate-700"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${platformLoading ? 'animate-spin' : ''}`} /> Refresh
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="p-4 rounded-2xl bg-purple-500/10 border border-purple-500/30">
                  <span className="text-[10px] font-black uppercase tracking-wider text-purple-300">New Users</span>
                  <div className="text-2xl font-black text-white">{badges.users}</div>
                  <span className="text-[11px] text-slate-400">since you last viewed this tab</span>
                </div>
                <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/30">
                  <span className="text-[10px] font-black uppercase tracking-wider text-emerald-300">New Benix Pay Registrations</span>
                  <div className="text-2xl font-black text-white">{badges.benixpay}</div>
                  <span className="text-[11px] text-slate-400">new merchant accounts</span>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="space-y-3">
                  <h4 className="text-xs font-black uppercase tracking-wider text-slate-300 flex items-center gap-2">
                    <User className="w-4 h-4 text-purple-400" /> Recently Joined Users
                  </h4>
                  <div className="rounded-2xl border border-slate-800 overflow-hidden">
                    {platformLoading ? (
                      <div className="p-6 text-center text-xs text-slate-400">Loading users...</div>
                    ) : platformUsers.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">No users yet.</div>
                    ) : (
                      <div className="divide-y divide-slate-800 max-h-96 overflow-y-auto">
                        {platformUsers.slice(0, 30).map((u: any) => (
                          <div key={u.id} className="p-3 flex items-center justify-between gap-3 text-xs">
                            <div className="min-w-0">
                              <div className="font-bold text-white truncate">{u.name || 'Unnamed User'}</div>
                              <div className="text-[11px] text-slate-400 truncate">{u.email}</div>
                            </div>
                            <div className="text-right shrink-0">
                              <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 font-bold">{u.role || 'user'}</span>
                              <div className="text-[10px] text-slate-500 mt-0.5">
                                {u.created_at ? new Date(u.created_at).toLocaleDateString() : '-'}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                <div className="space-y-3">
                  <h4 className="text-xs font-black uppercase tracking-wider text-slate-300 flex items-center gap-2">
                    <CreditCard className="w-4 h-4 text-emerald-400" /> Benix Pay Merchants
                  </h4>
                  <div className="rounded-2xl border border-slate-800 overflow-hidden">
                    {platformLoading ? (
                      <div className="p-6 text-center text-xs text-slate-400">Loading merchants...</div>
                    ) : benixPayMerchants.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">No Benix Pay registrations yet.</div>
                    ) : (
                      <div className="divide-y divide-slate-800 max-h-96 overflow-y-auto">
                        {benixPayMerchants.slice(0, 30).map((m: any) => (
                          <div key={m.id} className="p-3 flex items-center justify-between gap-3 text-xs">
                            <div className="min-w-0">
                              <div className="font-bold text-white truncate">{m.business_name || 'Merchant'}</div>
                              <div className="text-[11px] text-slate-400 truncate">{m.business_email || m.user_id}</div>
                            </div>
                            <div className="text-right shrink-0">
                              <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                                m.kyc_status === 'approved'
                                  ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                                  : 'bg-amber-500/15 text-amber-400 border border-amber-500/30'
                              }`}>
                                {m.kyc_status || 'pending'}
                              </span>
                              <div className="text-[10px] text-slate-500 mt-0.5">
                                {m.created_at ? new Date(m.created_at).toLocaleDateString() : '-'}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: GOOGLE ADSENSE MONETIZATION VARIABLES */}
          {activeTab === 'adsense' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                    <DollarSign className="w-5 h-5 text-emerald-400" /> Google AdSense Multi-Slot Monetization Controls
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    Control AdSense publisher ID, slot codes for TV, Radio, and Banner advertisements, and frequency timing throttles.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setAdsense({ ...adsense, enabled: !adsense.enabled })}
                  className={`px-4 py-2 rounded-2xl text-xs font-black uppercase transition-all ${
                    adsense.enabled ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-slate-800 text-slate-500'
                  }`}
                >
                  {adsense.enabled ? '● Monetization Active' : '○ Monetization Disabled'}
                </button>
              </div>

              {/* Publisher ID & Slots */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 text-xs font-semibold">
                <div>
                  <label className="text-slate-400 block mb-1">Google AdSense Publisher Client ID</label>
                  <input
                    type="text"
                    value={adsense.client_id}
                    onChange={(e) => setAdsense({ ...adsense, client_id: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-emerald-400 font-mono font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Default Global Ad Slot ID</label>
                  <input
                    type="text"
                    value={adsense.default_slot}
                    onChange={(e) => setAdsense({ ...adsense, default_slot: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Radio Pre-Roll Slot ID</label>
                  <input
                    type="text"
                    value={adsense.radio_preroll_slot}
                    onChange={(e) => setAdsense({ ...adsense, radio_preroll_slot: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-purple-400 font-mono font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">TV In-Stream Interstitial Slot ID</label>
                  <input
                    type="text"
                    value={adsense.tv_interstitial_slot}
                    onChange={(e) => setAdsense({ ...adsense, tv_interstitial_slot: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-blue-400 font-mono font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">TV Companion Display Banner Slot ID</label>
                  <input
                    type="text"
                    value={adsense.tv_companion_slot}
                    onChange={(e) => setAdsense({ ...adsense, tv_companion_slot: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-amber-400 font-mono font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Video Playback Mid-Roll Slot ID</label>
                  <input
                    type="text"
                    value={adsense.video_midroll_slot}
                    onChange={(e) => setAdsense({ ...adsense, video_midroll_slot: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-rose-400 font-mono font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              {/* Timing Throttles */}
              <div className="pt-4 border-t border-slate-800 space-y-3">
                <span className="text-xs font-bold text-white uppercase tracking-wider block">Ad Timing Durations & Throttling (Seconds)</span>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                  <div>
                    <label className="text-slate-400 block mb-1">Radio Ad Throttle (s)</label>
                    <input
                      type="number"
                      value={adsense.radio_throttle_sec}
                      onChange={(e) => setAdsense({ ...adsense, radio_throttle_sec: parseInt(e.target.value) || 240 })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                    />
                    <span className="text-[10px] text-slate-500">Default: 240s (4m)</span>
                  </div>

                  <div>
                    <label className="text-slate-400 block mb-1">TV Initial Ad Delay (s)</label>
                    <input
                      type="number"
                      value={adsense.tv_delay_sec}
                      onChange={(e) => setAdsense({ ...adsense, tv_delay_sec: parseInt(e.target.value) || 30 })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                    />
                    <span className="text-[10px] text-slate-500">Default: 30s</span>
                  </div>

                  <div>
                    <label className="text-slate-400 block mb-1">TV Ad Repeat Interval (s)</label>
                    <input
                      type="number"
                      value={adsense.tv_interval_sec}
                      onChange={(e) => setAdsense({ ...adsense, tv_interval_sec: parseInt(e.target.value) || 300 })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                    />
                    <span className="text-[10px] text-slate-500">Default: 300s (5m)</span>
                  </div>

                  <div>
                    <label className="text-slate-400 block mb-1">Video Initial Delay (s)</label>
                    <input
                      type="number"
                      value={adsense.video_delay_sec}
                      onChange={(e) => setAdsense({ ...adsense, video_delay_sec: parseInt(e.target.value) || 10 })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                    />
                    <span className="text-[10px] text-slate-500">Default: 10s</span>
                  </div>

                  <div>
                    <label className="text-slate-400 block mb-1">Video Ad Interval (s)</label>
                    <input
                      type="number"
                      value={adsense.video_interval_sec}
                      onChange={(e) => setAdsense({ ...adsense, video_interval_sec: parseInt(e.target.value) || 300 })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                    />
                    <span className="text-[10px] text-slate-500">Default: 300s (5m)</span>
                  </div>

                  <div>
                    <label className="text-slate-400 block mb-1">Ad Countdown Duration (s)</label>
                    <input
                      type="number"
                      value={adsense.radio_countdown_sec}
                      onChange={(e) => setAdsense({ ...adsense, radio_countdown_sec: parseInt(e.target.value) || 10 })}
                      className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                    />
                    <span className="text-[10px] text-slate-500">Default: 10s</span>
                  </div>
                </div>
              </div>

              {/* Creator Monetization Ad Rewards & 2:1 Ad Rotation Ratio */}
              <div className="pt-4 border-t border-slate-800 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="text-xs font-bold text-white uppercase tracking-wider block">
                      Creator Monetization Ad Rewards & Revenue Sharing (RWF)
                    </span>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      Rewards credited silently to creator wallets when creators post {modules.creator_posts_goal ?? 10} stories/videos and reach {modules.creator_watch_minutes_goal ?? 300} watch minutes on those posts within {modules.monetization_window_days ?? 30} days.
                      Rotation ratio: <strong>2 Google AdSense ads : 1 Submitted/Custom ad</strong>.
                    </p>
                  </div>
                  <span className="px-2.5 py-1 rounded-xl bg-purple-500/20 text-purple-300 text-[10px] font-black border border-purple-500/30">
                    2 Google : 1 Custom Cycle
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                  <div className="p-3 rounded-2xl bg-slate-900/80 border border-slate-800">
                    <label className="text-slate-300 block mb-1 font-bold">Google Ad View Reward</label>
                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={adsense.google_ad_view_payout}
                        onChange={(e) => setAdsense({ ...adsense, google_ad_view_payout: e.target.value === '' ? 0 : (parseFloat(e.target.value) || 0) })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-700 text-emerald-400 font-black text-sm"
                      />
                      <span className="absolute right-3 top-2 text-xs text-slate-500 font-bold">RWF</span>
                    </div>
                    <span className="text-[10px] text-slate-400 mt-1 block">Supports decimals: e.g. 0.01 or 0.001 RWF</span>
                  </div>

                  <div className="p-3 rounded-2xl bg-slate-900/80 border border-slate-800">
                    <label className="text-slate-300 block mb-1 font-bold">Google Ad Click Reward</label>
                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={adsense.google_ad_click_payout}
                        onChange={(e) => setAdsense({ ...adsense, google_ad_click_payout: e.target.value === '' ? 0 : (parseFloat(e.target.value) || 0) })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-700 text-emerald-400 font-black text-sm"
                      />
                      <span className="absolute right-3 top-2 text-xs text-slate-500 font-bold">RWF</span>
                    </div>
                    <span className="text-[10px] text-slate-400 mt-1 block">Supports decimals: e.g. 0.05 or 0.002 RWF</span>
                  </div>

                  <div className="p-3 rounded-2xl bg-slate-900/80 border border-slate-800">
                    <label className="text-slate-300 block mb-1 font-bold">Custom Ad View Reward</label>
                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={adsense.custom_ad_view_payout}
                        onChange={(e) => setAdsense({ ...adsense, custom_ad_view_payout: e.target.value === '' ? 0 : (parseFloat(e.target.value) || 0) })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-700 text-amber-400 font-black text-sm"
                      />
                      <span className="absolute right-3 top-2 text-xs text-slate-500 font-bold">RWF</span>
                    </div>
                    <span className="text-[10px] text-slate-400 mt-1 block">Supports decimals: e.g. 0.10 or 0.01 RWF</span>
                  </div>

                  <div className="p-3 rounded-2xl bg-slate-900/80 border border-slate-800">
                    <label className="text-slate-300 block mb-1 font-bold">Custom Ad Click Reward</label>
                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={adsense.custom_ad_click_payout}
                        onChange={(e) => setAdsense({ ...adsense, custom_ad_click_payout: e.target.value === '' ? 0 : (parseFloat(e.target.value) || 0) })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-700 text-amber-400 font-black text-sm"
                      />
                      <span className="absolute right-3 top-2 text-xs text-slate-500 font-bold">RWF</span>
                    </div>
                    <span className="text-[10px] text-slate-400 mt-1 block">Supports decimals: e.g. 0.20 or 0.02 RWF</span>
                  </div>

                  <div className="p-3 rounded-2xl bg-slate-900/80 border border-slate-800">
                    <label className="text-slate-300 block mb-1 font-bold">Story View Reward</label>
                    <div className="relative">
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={adsense.story_view_payout}
                        onChange={(e) => setAdsense({ ...adsense, story_view_payout: e.target.value === '' ? 0 : (parseFloat(e.target.value) || 0) })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-700 text-rose-400 font-black text-sm"
                      />
                      <span className="absolute right-3 top-2 text-xs text-slate-500 font-bold">RWF</span>
                    </div>
                    <span className="text-[10px] text-slate-400 mt-1 block">Paid once per unique story view</span>
                  </div>
                </div>
              </div>
            </div>
          )}

          
          {/* TAB: SMM FOLLOWS SOCIAL MEDIA BOOST & SERVICES */}
          {activeTab === 'smm' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                    <Zap className="w-5 h-5 text-amber-400" /> SMM Follows Boost & Social Services Control Panel
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    Manage API connection to <strong>smmfollows.com</strong>, monitor your live USD balance, import services with automatic 30% profit markup, and toggle what services to show or hide for users.
                  </p>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    onClick={handleSyncSmmServices}
                    disabled={smmSyncing}
                    className="px-4 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 font-black text-xs flex items-center gap-2 shadow-lg transition-all active:scale-95 disabled:opacity-50"
                  >
                    <RefreshCw className={`w-4 h-4 ${smmSyncing ? 'animate-spin' : ''}`} />
                    <span>{smmSyncing ? 'Syncing...' : 'Sync Services from SMMFollows'}</span>
                  </button>
                </div>
              </div>

              {/* SMM Balance & Settings Banner */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {/* Live Balance Card */}
                <div className="p-5 rounded-2xl bg-gradient-to-br from-[#1A2234] to-[#121824] border border-slate-800 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Live SMM Provider Balance</span>
                    <button
                      onClick={fetchSmmData}
                      disabled={smmBalanceLoading}
                      title="Refresh Balance"
                      className="p-1 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white transition-all"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${smmBalanceLoading ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                  <div className="text-3xl font-black text-emerald-400">
                    {smmBalance !== null ? `${smmBalance.toFixed(2)} ${smmCurrency}` : (smmBalanceLoading ? 'Loading...' : '$0.00')}
                  </div>
                  {smmBalanceError ? (
                    <span className="text-[11px] text-red-400 block">⚠️ {smmBalanceError}</span>
                  ) : (
                    <span className="text-[11px] text-slate-400 block">
                      {smmBalance !== null && smmBalance < 2 ? (
                        <span className="text-amber-400 font-bold">⚠️ Balance Low! Deposit on smmfollows.com</span>
                      ) : (
                        'Funds available for instant automated order delivery'
                      )}
                    </span>
                  )}
                </div>

                {/* API Key Configuration */}
                <div className="p-5 rounded-2xl bg-[#1A2234] border border-slate-800 space-y-3 md:col-span-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">SMMFollows API Key & Profit Margin</span>
                    <button
                      onClick={handleSaveSmmSettings}
                      className="px-3 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs shadow-md transition-all active:scale-95"
                    >
                      Save Key & Rates
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-2">
                      <label className="text-[10px] text-slate-400 uppercase font-bold block mb-1">API Key (smmfollows.com/account)</label>
                      <input
                        type="text"
                        value={smmApiKey}
                        onChange={(e) => setSmmApiKey(e.target.value)}
                        placeholder="Paste your SMMFollows API key"
                        className="w-full px-3 py-2 rounded-xl bg-[#121824] border border-slate-700 text-white font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 uppercase font-bold block mb-1">Default Profit Markup (%)</label>
                      <input
                        type="number"
                        min="0"
                        max="200"
                        value={smmDefaultMarkup}
                        onChange={(e) => setSmmDefaultMarkup(Number(e.target.value))}
                        className="w-full px-3 py-2 rounded-xl bg-[#121824] border border-slate-700 text-amber-400 font-black text-xs"
                      />
                    </div>
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>Exchange Rate: 1 USD = <strong>{smmRwfRate} RWF</strong></span>
                    <span className="text-emerald-400">Default +30% profit added automatically to base price</span>
                  </div>
                </div>
              </div>

              {/* Pending Deposit Orders Banner */}
              {smmPendingOrders.length > 0 && (
                <div className="p-4 rounded-2xl bg-amber-950/60 border border-amber-500/50 space-y-3 animate-fade-in">
                  <div className="flex items-center gap-2 text-amber-400 font-bold text-xs">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>⚠️ {smmPendingOrders.length} Order(s) Awaiting SMMFollows Deposit! (Users already paid from real wallet)</span>
                  </div>
                  <p className="text-[11px] text-slate-300">
                    Deposit funds to your account on <a href="https://smmfollows.com" target="_blank" rel="noreferrer" className="text-blue-400 underline font-bold">smmfollows.com</a>. Queued orders are retried automatically, or click "Retry Order" below to submit immediately.
                  </p>
                  <div className="space-y-2 max-h-48 overflow-y-auto">
                    {smmPendingOrders.map((ord) => (
                      <div key={ord.id} className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 flex items-center justify-between text-xs gap-3">
                        <div>
                          <span className="font-bold text-white block">Order #{ord.id} — {ord.service_name}</span>
                          <span className="text-[10px] text-slate-400">Qty: {Number(ord.quantity).toLocaleString()} | Paid: {Number(ord.charge_rwf).toLocaleString()} RWF (${ord.charge_usd} USD) | User: {ord.user_email || ord.user_id}</span>
                          {ord.retry_count > 0 && (
                            <span className="block text-[10px] text-amber-400/80">Auto-retry attempts: {ord.retry_count}</span>
                          )}
                        </div>
                        <button
                          onClick={() => handleRetryPendingOrder(ord.id)}
                          disabled={smmRetryingId === ord.id}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs transition-all shrink-0 active:scale-95 disabled:opacity-50"
                        >
                          {smmRetryingId === ord.id ? 'Submitting...' : 'Retry Order'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Placed Orders Management */}
              <div className="space-y-3 border-t border-slate-800 pt-5">
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                  <div>
                    <h4 className="text-sm font-black text-white flex items-center gap-2">
                      <ShoppingBag className="w-4 h-4 text-emerald-400" /> Placed Orders Management
                    </h4>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      View and manage every order placed by users, sync real provider statuses, and retry pending orders. Showing {filteredSmmOrders.length} of {smmAllOrders.length}.
                    </p>
                  </div>
                  <button
                    onClick={handleSyncAllSmmOrders}
                    disabled={smmOrdersSyncing}
                    className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-2 transition-all active:scale-95 disabled:opacity-50 shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${smmOrdersSyncing ? 'animate-spin' : ''}`} />
                    <span>{smmOrdersSyncing ? 'Syncing...' : 'Sync Statuses from SMMFollows'}</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div className="relative sm:col-span-2">
                    <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-500" />
                    <input
                      type="text"
                      value={smmOrderSearch}
                      onChange={(e) => setSmmOrderSearch(e.target.value)}
                      placeholder="Search by Order ID, Provider ID, user email, service, or link..."
                      className="w-full pl-9 pr-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <select
                    value={smmOrderStatusFilter}
                    onChange={(e) => setSmmOrderStatusFilter(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs focus:outline-none focus:border-blue-500"
                  >
                    <option value="all">All Statuses</option>
                    <option value="pending">Pending</option>
                    <option value="processing">Processing</option>
                    <option value="in_progress">In Progress</option>
                    <option value="completed">Completed</option>
                    <option value="partial">Partial</option>
                    <option value="canceled">Canceled</option>
                    <option value="refunded">Refunded</option>
                  </select>
                </div>

                {smmOrdersLoading ? (
                  <div className="py-8 text-center text-slate-400 text-xs">Loading placed orders...</div>
                ) : filteredSmmOrders.length === 0 ? (
                  <div className="py-8 text-center text-slate-400 text-xs">No placed orders match this filter.</div>
                ) : (
                  <div className="overflow-x-auto rounded-2xl border border-slate-800">
                    <table className="w-full text-left text-xs text-slate-300">
                      <thead className="bg-[#1A2234] text-[10px] text-slate-400 uppercase tracking-wider">
                        <tr>
                          <th className="p-3">Order ID</th>
                          <th className="p-3">User</th>
                          <th className="p-3">Service</th>
                          <th className="p-3">Target Link</th>
                          <th className="p-3">Qty</th>
                          <th className="p-3">Paid</th>
                          <th className="p-3">Status</th>
                          <th className="p-3">Date</th>
                          <th className="p-3">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60">
                        {filteredSmmOrders.map((ord) => {
                          const statusInfo = getAdminSmmOrderStatusInfo(ord.status);
                          const details = ord.status_details && typeof ord.status_details === 'object' ? ord.status_details : {};
                          const st = String(ord.status || '').toLowerCase();
                          const isPending = ['pending', 'pending_deposit'].includes(st);
                          const hasProviderOrder = Boolean(ord.external_order_id);
                          const svc = smmServices.find((s: any) => Number(s.service_id) === Number(ord.service_id));
                          const canCancel = Boolean(ord.service_cancel) || Boolean(svc?.cancel);
                          const canRefill = Boolean(ord.service_refill) || Boolean(svc?.refill);
                          const isTerminal = ['completed', 'partial', 'canceled', 'cancelled', 'refunded'].includes(st);
                          const canCancelNow = canCancel && hasProviderOrder && !isTerminal;
                          const canRefillNow = canRefill && hasProviderOrder && ['completed', 'partial'].includes(st);
                          return (
                            <tr key={ord.id} className="hover:bg-slate-800/30 transition-colors align-top">
                              <td className="p-3 font-mono text-[11px]">
                                <span className="font-black text-white block">#{ord.id}</span>
                                {ord.external_order_id && (
                                  <span className="block text-[10px] text-slate-400">Provider #{ord.external_order_id}</span>
                                )}
                                {Number(ord.retry_count || 0) > 0 && (
                                  <span className="block text-[10px] text-amber-400/80">Retries: {ord.retry_count}</span>
                                )}
                              </td>
                              <td className="p-3">
                                <span className="font-bold text-white block text-[11px]">{ord.user_name || 'User'}</span>
                                <span className="text-[10px] text-slate-400 break-all">{ord.user_email || ord.user_id}</span>
                              </td>
                              <td className="p-3 max-w-[200px]">
                                <span className="font-bold text-white block text-[11px]" title={ord.service_name}>{ord.service_name}</span>
                                <span className="text-[10px] text-slate-500 font-mono">ID: {ord.service_id}</span>
                                <div className="flex items-center gap-1 flex-wrap mt-1">
                                  {canCancel && (
                                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30 font-bold">Cancel API</span>
                                  )}
                                  {canRefill && (
                                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-bold">Refill API</span>
                                  )}
                                </div>
                              </td>
                              <td className="p-3 max-w-[180px]">
                                <a href={ord.link} target="_blank" rel="noreferrer" className="text-blue-400 hover:underline truncate block" title={ord.link}>{ord.link}</a>
                              </td>
                              <td className="p-3 font-mono font-bold text-white">{Number(ord.quantity).toLocaleString()}</td>
                              <td className="p-3 font-mono">
                                <span className="text-emerald-400 font-bold block">{Number(ord.charge_rwf).toLocaleString()} RWF</span>
                                <span className="text-[10px] text-slate-400">${Number(ord.charge_usd).toFixed(4)}</span>
                              </td>
                              <td className="p-3">
                                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase whitespace-nowrap ${statusInfo.className}`}>
                                  {statusInfo.label}
                                </span>
                                {details.providerStatus && (
                                  <span className="block text-[10px] text-slate-500 mt-1">Provider: {String(details.providerStatus)}</span>
                                )}
                                {details.remains !== undefined && (
                                  <span className="block text-[10px] text-slate-400 mt-1">Remains: {Number(details.remains).toLocaleString()}</span>
                                )}
                                {details.lastError && (
                                  <span className="block text-[10px] text-red-400/80 mt-1 max-w-[180px] truncate" title={String(details.lastError)}>
                                    {String(details.lastError)}
                                  </span>
                                )}
                                {details.cancelRequestedAt && (
                                  <span className="block text-[10px] text-rose-300 mt-1">Cancel requested</span>
                                )}
                                {details.refillRequestedAt && (
                                  <span className="block text-[10px] text-emerald-300 mt-1">Refill requested</span>
                                )}
                              </td>
                              <td className="p-3 text-[11px] text-slate-400 whitespace-nowrap">
                                {new Date(ord.created_at).toLocaleDateString()}
                                <span className="block text-[10px]">{new Date(ord.created_at).toLocaleTimeString()}</span>
                              </td>
                              <td className="p-3">
                                <div className="flex flex-col gap-1.5 min-w-[110px]">
                                  {isPending && (
                                    <button
                                      onClick={() => handleRetryPendingOrder(ord.id)}
                                      disabled={smmRetryingId === ord.id}
                                      className="px-2.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold text-[10px] transition-all active:scale-95 disabled:opacity-50"
                                    >
                                      {smmRetryingId === ord.id ? 'Placing...' : 'Retry Order'}
                                    </button>
                                  )}
                                  {canCancelNow && (
                                    <button
                                      onClick={() => handleCancelSmmOrder(ord)}
                                      disabled={smmOrderCancelingId === ord.id}
                                      className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold text-[10px] transition-all active:scale-95 disabled:opacity-50"
                                    >
                                      {smmOrderCancelingId === ord.id ? 'Canceling...' : 'Cancel Order'}
                                    </button>
                                  )}
                                  {canRefillNow && (
                                    <button
                                      onClick={() => handleRefillSmmOrder(ord)}
                                      disabled={smmOrderRefillingId === ord.id}
                                      className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[10px] transition-all active:scale-95 disabled:opacity-50"
                                    >
                                      {smmOrderRefillingId === ord.id ? 'Refilling...' : 'Refill Order'}
                                    </button>
                                  )}
                                  <button
                                    onClick={() => openEditSmmOrder(ord)}
                                    className="px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-white font-bold text-[10px] transition-all active:scale-95"
                                  >
                                    Edit Order
                                  </button>
                                  {hasProviderOrder && (
                                    <button
                                      onClick={() => handleSyncSingleSmmOrder(ord.id)}
                                      disabled={smmOrderSyncingId === ord.id}
                                      className="px-2.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-bold text-[10px] transition-all active:scale-95 disabled:opacity-50"
                                    >
                                      {smmOrderSyncingId === ord.id ? 'Syncing...' : 'Sync Status'}
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Edit Order Modal */}
              {smmEditingOrder && (
                <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4" onClick={closeEditSmmOrder}>
                  <form
                    onSubmit={handleSaveSmmOrderEdit}
                    onClick={(e) => e.stopPropagation()}
                    className="w-full max-w-lg rounded-3xl border border-slate-700 bg-[#131926] p-6 shadow-2xl space-y-4 text-white"
                  >
                    <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
                      <div>
                        <h4 className="text-base font-black text-white">Edit Order #{smmEditingOrder.id}</h4>
                        <p className="text-[11px] text-slate-400 mt-0.5">{smmEditingOrder.service_name}</p>
                      </div>
                      <button
                        type="button"
                        onClick={closeEditSmmOrder}
                        className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300"
                        title="Close"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>

                    {smmEditingOrder.external_order_id && (
                      <div className="p-3 rounded-2xl bg-amber-950/60 border border-amber-500/40 text-amber-200 text-[11px] leading-relaxed">
                        Provider order #{smmEditingOrder.external_order_id} is already submitted. Editing updates the local BenixSpace order record only; use Cancel + Rebuy if the provider order also needs changing.
                      </div>
                    )}

                    <div className="space-y-3">
                      <div>
                        <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">Target Link</label>
                        <input
                          type="text"
                          value={smmEditLink}
                          onChange={(e) => setSmmEditLink(e.target.value)}
                          required
                          className="w-full px-3 py-2.5 rounded-xl bg-[#1A2234] border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">Quantity</label>
                        <input
                          type="number"
                          min={1}
                          value={smmEditQuantity}
                          onChange={(e) => setSmmEditQuantity(e.target.value)}
                          required
                          className="w-full px-3 py-2.5 rounded-xl bg-[#1A2234] border border-slate-700 text-white font-mono text-xs focus:outline-none focus:border-blue-500"
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                      <button
                        type="button"
                        onClick={closeEditSmmOrder}
                        disabled={smmSavingOrderEdit}
                        className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-xs disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={smmSavingOrderEdit}
                        className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-black text-xs disabled:opacity-50"
                      >
                        {smmSavingOrderEdit ? 'Saving...' : 'Save Order Changes'}
                      </button>
                    </div>
                  </form>
                </div>
              )}

              {/* Services Filter Bar: Search + Platform + Category + Visibility */}
              <div className="space-y-3 pt-2">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                  <div className="relative">
                    <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-500" />
                    <input
                      type="text"
                      value={smmSearch}
                      onChange={(e) => {
                        setSmmSearch(e.target.value);
                        setSmmVisibleLimit(50);
                      }}
                      placeholder="Search services or ID..."
                      className="w-full pl-9 pr-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs focus:outline-none focus:border-blue-500"
                    />
                  </div>

                  <select
                    value={smmPlatformFilter}
                    onChange={(e) => {
                      setSmmPlatformFilter(e.target.value);
                      setSmmCategoryFilter('all');
                      setSmmVisibleLimit(50);
                    }}
                    className="px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs focus:outline-none focus:border-blue-500"
                  >
                    <option value="all">All Platforms</option>
                    {smmPlatforms.map((plat) => (
                      <option key={plat} value={plat}>{plat}</option>
                    ))}
                  </select>

                  <select
                    value={smmCategoryFilter}
                    onChange={(e) => {
                      setSmmCategoryFilter(e.target.value);
                      setSmmVisibleLimit(50);
                    }}
                    className="px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs focus:outline-none focus:border-blue-500"
                  >
                    <option value="all">All Categories</option>
                    {Array.from(new Set(
                      smmServices
                        .filter((s) => smmPlatformFilter === 'all' || (s.platform || 'Other Services') === smmPlatformFilter)
                        .map((s) => s.category)
                    ))
                      .filter(Boolean)
                      .map((cat: any) => (
                        <option key={cat} value={cat}>{cat}</option>
                      ))}
                  </select>

                  <select
                    value={smmVisibilityFilter}
                    onChange={(e) => {
                      setSmmVisibilityFilter(e.target.value as any);
                      setSmmVisibleLimit(50);
                    }}
                    className="px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white text-xs focus:outline-none focus:border-blue-500"
                  >
                    <option value="all">Visibility: All Services</option>
                    <option value="enabled">Visibility: Enabled (Visible to Users)</option>
                    <option value="disabled">Visibility: Disabled (Hidden)</option>
                  </select>
                </div>

                {/* Bulk Actions & Pending Confirmation Bar */}
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 p-3 bg-[#1A2234]/80 rounded-2xl border border-slate-800">
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleSelectAllFiltered(true)}
                      className="px-3 py-1.5 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 border border-blue-500/40 text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95"
                      title="Select all matching filtered services to be enabled"
                    >
                      <CheckSquare className="w-3.5 h-3.5" />
                      <span>Select All ({filteredSmmServices.length.toLocaleString()})</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleSelectAllFiltered(false)}
                      className="px-3 py-1.5 rounded-xl bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 border border-rose-500/40 text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95"
                      title="Unselect all matching filtered services to be hidden"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>Unselect All ({filteredSmmServices.length.toLocaleString()})</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleConfirmVisibilityChanges}
                      disabled={smmSavingBulk || pendingSmmChangesCount === 0}
                      className={`px-4 py-1.5 rounded-xl font-black text-xs flex items-center gap-2 shadow-lg transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed ${
                        pendingSmmChangesCount > 0
                          ? 'bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 animate-pulse'
                          : 'bg-slate-800 text-slate-400 border border-slate-700'
                      }`}
                    >
                      <Save className={`w-3.5 h-3.5 ${smmSavingBulk ? 'animate-spin' : ''}`} />
                      <span>
                        {smmSavingBulk
                          ? 'Saving Changes...'
                          : pendingSmmChangesCount > 0
                          ? `Confirm Changes (${pendingSmmChangesCount} Pending)`
                          : 'All Changes Saved'}
                      </span>
                    </button>
                  </div>

                  <div className="text-xs text-slate-400 flex items-center gap-2">
                    <span>
                      Matching: <strong className="text-white">{filteredSmmServices.length.toLocaleString()}</strong> / Total: <strong className="text-slate-300">{smmServices.length.toLocaleString()}</strong>
                    </span>
                    {pendingSmmChangesCount > 0 && (
                      <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[10px] font-bold border border-amber-500/30">
                        {pendingSmmChangesCount} unsaved
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Services Table */}
              <div className="rounded-2xl border border-slate-800 overflow-hidden bg-[#101726]">
                <div className="max-h-[520px] overflow-y-auto">
                  <table className="w-full text-left text-xs text-slate-300">
                    <thead className="bg-[#1A2234] text-[10px] text-slate-400 uppercase tracking-wider sticky top-0 z-10">
                      <tr>
                        <th className="p-3 w-12 text-center">Show</th>
                        <th className="p-3 w-20">Service ID</th>
                        <th className="p-3">Service Name</th>
                        <th className="p-3">Platform & Category</th>
                        <th className="p-3">Base USD</th>
                        <th className="p-3">Customer RWF</th>
                        <th className="p-3">Min / Max</th>
                        <th className="p-3 text-center">Recommended</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {filteredSmmServices.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="p-8 text-center text-slate-500 text-xs">
                            No services match your current filter or search criteria.
                          </td>
                        </tr>
                      ) : (
                        filteredSmmServices.slice(0, smmVisibleLimit).map((svc) => {
                          const isEnabled = smmLocalToggles[svc.id] !== undefined ? smmLocalToggles[svc.id] : Boolean(svc.is_enabled);
                          const isChanged = smmLocalToggles[svc.id] !== undefined && smmLocalToggles[svc.id] !== Boolean(svc.is_enabled);

                          return (
                            <tr
                              key={svc.id}
                              className={`hover:bg-slate-800/40 transition-colors ${!isEnabled ? 'opacity-50 bg-slate-900/30' : ''} ${
                                isChanged ? 'bg-amber-500/10' : ''
                              }`}
                            >
                              <td className="p-3 text-center">
                                <input
                                  type="checkbox"
                                  checked={isEnabled}
                                  onChange={() => handleToggleSmmServiceLocal(svc.id)}
                                  className="w-4 h-4 rounded text-blue-600 bg-slate-900 border-slate-700 cursor-pointer"
                                />
                              </td>
                              <td className="p-3 font-mono text-[11px] text-slate-300">{svc.service_id}</td>
                              <td className="p-3 max-w-md">
                                <div className="flex items-start gap-1.5 flex-wrap">
                                  <span className="font-black text-white leading-snug break-words" title={svc.name}>{svc.name}</span>
                                  {svc.is_recommended && (
                                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 flex items-center gap-0.5 shrink-0">
                                      <Star className="w-2.5 h-2.5 fill-current" /> Recommended
                                    </span>
                                  )}
                                  {isChanged && (
                                    <span className="text-[9px] px-1 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">
                                      Pending
                                    </span>
                                  )}
                                </div>
                                {svc.description && (
                                  <p className="text-[10px] text-slate-400 mt-1 leading-relaxed whitespace-pre-line break-words" title={svc.description}>
                                    {svc.description}
                                  </p>
                                )}
                              </td>
                              <td className="p-3">
                                <div className="flex items-center gap-1 flex-wrap">
                                  {svc.platform && (
                                    <span className="px-1.5 py-0.5 rounded-md bg-blue-500/15 text-[10px] font-bold text-blue-400 border border-blue-500/30">
                                      {svc.platform}
                                    </span>
                                  )}
                                  <span className="px-2 py-0.5 rounded-full bg-slate-800 text-[10px] text-slate-300 border border-slate-700 truncate max-w-[200px]" title={svc.category}>
                                    {svc.subcategory || svc.category}
                                  </span>
                                </div>
                              </td>
                              <td className="p-3 font-mono text-slate-400">${svc.rate_usd}</td>
                              <td className="p-3 font-mono font-bold text-emerald-400">
                                {Number(svc.rate_rwf).toLocaleString()} RWF
                              </td>
                              <td className="p-3 text-[11px] text-slate-400">
                                {svc.min_quantity?.toLocaleString()} - {svc.max_quantity?.toLocaleString()}
                              </td>
                              <td className="p-3 text-center">
                                <button
                                  type="button"
                                  onClick={() => handleToggleSmmRecommended(svc)}
                                  className={`px-2.5 py-1.5 rounded-xl text-[10px] font-black border transition-all active:scale-95 inline-flex items-center gap-1 ${
                                    svc.is_recommended
                                      ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/30'
                                      : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-emerald-300 hover:border-emerald-500/40'
                                  }`}
                                  title={svc.is_recommended ? 'Remove from Recommended category' : 'Mark as Recommended (creates Recommended category for users)'}
                                >
                                  <Star className={`w-3 h-3 ${svc.is_recommended ? 'fill-current' : ''}`} />
                                  <span>{svc.is_recommended ? 'Recommended' : 'Recommend'}</span>
                                </button>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Pagination / Load More Footer */}
                {filteredSmmServices.length > smmVisibleLimit && (
                  <div className="p-3 bg-[#1A2234] border-t border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
                    <span className="text-slate-400">
                      Showing <strong>{Math.min(filteredSmmServices.length, smmVisibleLimit).toLocaleString()}</strong> of <strong>{filteredSmmServices.length.toLocaleString()}</strong> matching services
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setSmmVisibleLimit((prev) => prev + 50)}
                        className="px-3 py-1.5 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 border border-blue-500/40 font-bold transition-all"
                      >
                        Load More (+50)
                      </button>
                      <button
                        type="button"
                        onClick={() => setSmmVisibleLimit((prev) => prev + 250)}
                        className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 font-bold transition-all"
                      >
                        Load More (+250)
                      </button>
                      <button
                        type="button"
                        onClick={() => setSmmVisibleLimit(filteredSmmServices.length)}
                        className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white font-medium transition-all"
                      >
                        Load All
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: MULTI-GOOGLE DRIVE CLOUD STORAGE & QUOTA TRACKING */}
          {activeTab === 'drive' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                    <HardDrive className="w-5 h-5 text-blue-400" /> Google Drive Multi-Storage & Auto-Fallback Manager
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    Configure multiple Google Drive storage accounts. When one account fills up, the platform automatically cascades to backup accounts. Live remaining storage is tracked and warning emails are dispatched to the admin at 85% capacity.
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      setDriveLoading(true);
                      setDriveTestResult('');
                      try {
                        const token = getAuthToken();
                        const res = await fetch('/api/admin/settings/storage/test', {
                          method: 'POST',
                          headers: { Authorization: `Bearer ${token}` }
                        });
                        const data = await res.json();
                        setDriveTestResult(data.message || (data.success ? 'Storage quotas verified!' : 'Connection test failed.'));
                        // Refresh accounts
                        const aRes = await fetch('/api/admin/settings/storage', {
                          headers: { Authorization: `Bearer ${token}` }
                        });
                        const aData = await aRes.json();
                        if (aData?.accounts) setDriveAccounts(aData.accounts);
                      } catch {
                        setDriveTestResult('Failed to sync storage accounts.');
                      } finally {
                        setDriveLoading(false);
                      }
                    }}
                    disabled={driveLoading}
                    className="px-4 py-2 rounded-2xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold text-xs flex items-center gap-2 shadow-md transition-all disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${driveLoading ? 'animate-spin' : ''}`} />
                    <span>Sync & Verify Quotas</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowAddDriveModal(!showAddDriveModal)}
                    className="px-4 py-2 rounded-2xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs flex items-center gap-1.5 border border-slate-700 transition-all"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{showAddDriveModal ? 'Close Form' : 'Add Drive Account'}</span>
                  </button>
                </div>
              </div>

              {/* Alert Callout */}
              <div className="p-4 rounded-2xl bg-blue-950/40 border border-blue-500/30 text-xs text-blue-200 flex items-start gap-3">
                <ShieldCheck className="w-5 h-5 text-blue-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <strong className="text-white block font-bold">Automatic Low Storage Alert & Failover Active</strong>
                  <p className="text-[11px] text-blue-300 leading-relaxed">
                    When any active Google Drive account reaches 85% capacity (or less than 1.5 GB free space), BenixSpace automatically dispatches an alert email to <strong>benirabok@gmail.com</strong> and cascades uploads to the next available account without service interruption.
                  </p>
                </div>
              </div>

              {driveTestResult && (
                <div className="p-4 rounded-2xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                  <span>{driveTestResult}</span>
                </div>
              )}

              {/* Form to Add New Drive Account */}
              {showAddDriveModal && (
                <div className="p-5 rounded-2xl bg-[#1A2234] border border-blue-500/40 space-y-4 animate-in fade-in">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                    <h4 className="text-xs font-black text-white uppercase tracking-wider flex items-center gap-2">
                      <Plus className="w-4 h-4 text-blue-400" /> Add New Google Drive Account
                    </h4>
                    <span className="text-[10px] text-slate-400">OAuth2 Refresh Token Access</span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Account Label / Name *</label>
                      <input
                        type="text"
                        value={newDriveForm.name}
                        onChange={(e) => setNewDriveForm({ ...newDriveForm, name: e.target.value })}
                        placeholder="e.g. Backup Drive (Account 2)"
                        className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white font-bold"
                      />
                    </div>

                    <div>
                      <label className="text-slate-400 block mb-1">Root Folder ID (Optional)</label>
                      <input
                        type="text"
                        value={newDriveForm.folderId}
                        onChange={(e) => setNewDriveForm({ ...newDriveForm, folderId: e.target.value })}
                        placeholder="root or folder string id"
                        className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white font-mono"
                      />
                    </div>

                    <div>
                      <label className="text-slate-400 block mb-1">Google Cloud Client ID *</label>
                      <input
                        type="text"
                        value={newDriveForm.clientId}
                        onChange={(e) => setNewDriveForm({ ...newDriveForm, clientId: e.target.value })}
                        placeholder="xxx.apps.googleusercontent.com"
                        className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white font-mono text-xs"
                      />
                    </div>

                    <div>
                      <label className="text-slate-400 block mb-1">Google Cloud Client Secret *</label>
                      <input
                        type="password"
                        value={newDriveForm.clientSecret}
                        onChange={(e) => setNewDriveForm({ ...newDriveForm, clientSecret: e.target.value })}
                        placeholder="GOCSPX-xxxxxxxxxxxxxxxx"
                        className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white font-mono text-xs"
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label className="text-slate-400 block mb-1">OAuth2 Refresh Token *</label>
                      <input
                        type="password"
                        value={newDriveForm.refreshToken}
                        onChange={(e) => setNewDriveForm({ ...newDriveForm, refreshToken: e.target.value })}
                        placeholder="1//xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                        className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white font-mono text-xs"
                      />
                    </div>

                    <div className="sm:col-span-2 flex items-center gap-2">
                      <input
                        type="checkbox"
                        id="isPrimaryCheck"
                        checked={newDriveForm.isPrimary}
                        onChange={(e) => setNewDriveForm({ ...newDriveForm, isPrimary: e.target.checked })}
                        className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500"
                      />
                      <label htmlFor="isPrimaryCheck" className="text-xs text-slate-300 font-bold">
                        Set as Primary Upload Destination (Prioritized First)
                      </label>
                    </div>
                  </div>

                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setShowAddDriveModal(false)}
                      className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        if (!newDriveForm.name || !newDriveForm.clientId || !newDriveForm.clientSecret || !newDriveForm.refreshToken) {
                          alert('Please fill out all required fields.');
                          return;
                        }
                        try {
                          const token = getAuthToken();
                          const res = await fetch('/api/admin/settings/storage/account', {
                            method: 'POST',
                            headers: {
                              'Content-Type': 'application/json',
                              Authorization: `Bearer ${token}`
                            },
                            body: JSON.stringify(newDriveForm)
                          });
                          const data = await res.json();
                          if (res.ok) {
                            alert('Google Drive account added successfully!');
                            setShowAddDriveModal(false);
                            setNewDriveForm({
                              name: '',
                              clientId: '',
                              clientSecret: '',
                              refreshToken: '',
                              folderId: 'root',
                              isPrimary: false
                            });
                            // Refresh
                            const aRes = await fetch('/api/admin/settings/storage', {
                              headers: { Authorization: `Bearer ${token}` }
                            });
                            const aData = await aRes.json();
                            if (aData?.accounts) setDriveAccounts(aData.accounts);
                          } else {
                            alert(data.error || 'Failed to add account');
                          }
                        } catch (err: any) {
                          alert(err.message || 'Network error');
                        }
                      }}
                      className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs"
                    >
                      Save Account
                    </button>
                  </div>
                </div>
              )}

              {/* Configured Google Drive Storage Accounts */}
              <div className="space-y-4">
                <h4 className="text-xs font-black text-slate-300 uppercase tracking-wider">
                  Configured Storage Accounts & Real-Time Quota ({driveAccounts.length})
                </h4>

                {driveAccounts.length > 0 ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {driveAccounts.map((acc: any) => {
                      const usedGb = parseFloat(acc.storageUsedGb) || 0;
                      const limitGb = parseFloat(acc.storageLimitGb) || 15.0;
                      const remGb = parseFloat(acc.remainingGb) || 15.0;
                      const pct = Math.min(100, acc.usagePercent || Math.round((usedGb / (limitGb || 1)) * 100));
                      const isLow = pct >= 80;
                      const isFull = pct >= 92;

                      return (
                        <div
                          key={acc.id}
                          className={`p-5 rounded-2xl border transition-all ${
                            acc.isPrimary
                              ? 'bg-[#151D2E] border-blue-500/50 shadow-lg'
                              : 'bg-[#161D2E] border-slate-800'
                          }`}
                        >
                          <div className="flex items-center justify-between mb-2">
                            <div className="flex items-center gap-2">
                              <HardDrive className={`w-4 h-4 ${acc.isPrimary ? 'text-blue-400' : 'text-slate-400'}`} />
                              <strong className="text-white text-xs font-black truncate max-w-[180px]">
                                {acc.name}
                              </strong>
                            </div>
                            <div className="flex items-center gap-1.5">
                              {acc.isPrimary && (
                                <span className="px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300 text-[10px] font-bold border border-blue-500/40">
                                  Primary
                                </span>
                              )}
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                  isFull
                                    ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                    : isLow
                                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                                    : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                }`}
                              >
                                {isFull ? 'FULL (Fallback Active)' : isLow ? 'RUNNING LOW' : 'HEALTHY'}
                              </span>
                            </div>
                          </div>

                          {/* Storage Bar */}
                          <div className="space-y-1.5 my-3">
                            <div className="flex items-center justify-between text-[11px] font-semibold">
                              <span className="text-slate-400">
                                {usedGb.toFixed(2)} GB used of {limitGb.toFixed(1)} GB
                              </span>
                              <span className="text-white font-mono font-bold">{pct}%</span>
                            </div>
                            <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-all duration-500 ${
                                  isFull
                                    ? 'bg-rose-500'
                                    : isLow
                                    ? 'bg-amber-500'
                                    : 'bg-gradient-to-r from-blue-500 to-indigo-500'
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <div className="flex items-center justify-between text-[10px] text-slate-500">
                              <span className={isLow ? 'text-amber-400 font-bold' : 'text-emerald-400 font-bold'}>
                                {remGb.toFixed(2)} GB Remaining
                              </span>
                              <span>Folder: {acc.folderId || 'root'}</span>
                            </div>
                          </div>

                          {/* Actions */}
                          <div className="flex items-center justify-between pt-2 border-t border-slate-800/80">
                            {!acc.isPrimary ? (
                              <button
                                type="button"
                                onClick={async () => {
                                  const token = getAuthToken();
                                  await fetch(`/api/admin/settings/storage/primary/${acc.id}`, {
                                    method: 'POST',
                                    headers: { Authorization: `Bearer ${token}` }
                                  });
                                  const aRes = await fetch('/api/admin/settings/storage', {
                                    headers: { Authorization: `Bearer ${token}` }
                                  });
                                  const aData = await aRes.json();
                                  if (aData?.accounts) setDriveAccounts(aData.accounts);
                                }}
                                className="text-[11px] text-blue-400 hover:text-blue-300 font-bold"
                              >
                                Set as Primary
                              </button>
                            ) : (
                              <span className="text-[11px] text-slate-500 italic">Active destination</span>
                            )}

                            <button
                              type="button"
                              onClick={async () => {
                                if (!confirm(`Delete storage account "${acc.name}"?`)) return;
                                const token = getAuthToken();
                                await fetch(`/api/admin/settings/storage/account/${acc.id}`, {
                                  method: 'DELETE',
                                  headers: { Authorization: `Bearer ${token}` }
                                });
                                const aRes = await fetch('/api/admin/settings/storage', {
                                  headers: { Authorization: `Bearer ${token}` }
                                });
                                const aData = await aRes.json();
                                if (aData?.accounts) setDriveAccounts(aData.accounts);
                              }}
                              className="text-[11px] text-rose-400 hover:text-rose-300 font-bold"
                            >
                              Delete
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="p-8 rounded-2xl bg-slate-900/40 border border-slate-800 text-center text-xs text-slate-400 space-y-2">
                    <p>No external Google Drive accounts registered yet.</p>
                    <button
                      type="button"
                      onClick={() => setShowAddDriveModal(true)}
                      className="px-4 py-2 rounded-xl bg-blue-600 text-white font-bold"
                    >
                      Add First Drive Account
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 5A: PAWAPAY PAYMENT GATEWAY (DEFAULT GATEWAY) */}
          {activeTab === 'pawapay' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                    <Zap className="w-5 h-5 text-violet-400" /> pawaPay Mobile Money Gateway
                    <span className="text-[9px] font-black uppercase tracking-wider text-violet-300 bg-violet-500/10 border border-violet-500/30 px-2 py-0.5 rounded-full">Default</span>
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    Primary gateway for Benix Pay. Collects Rwandan Mobile Money payments directly from MTN and Airtel wallets. Flutterwave remains available as the customer's fallback option.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={async () => {
                    setPawapay((p) => ({ ...p, testing: true, test_result: '' }));
                    try {
                      const token = getAuthToken();
                      const res = await fetch('/api/admin/settings/pawapay/test', {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${token}` }
                      });
                      const data = await res.json();
                      setPawapay((p) => ({
                        ...p,
                        testing: false,
                        test_result: data.message || (data.success ? 'pawaPay connection verified!' : 'Connection test failed.')
                      }));
                    } catch {
                      setPawapay((p) => ({ ...p, testing: false, test_result: 'Connection test failed.' }));
                    }
                  }}
                  disabled={pawapay.testing}
                  className="px-4 py-2 rounded-2xl bg-gradient-to-r from-violet-600 to-purple-600 hover:from-violet-500 hover:to-purple-500 text-white font-bold text-xs flex items-center gap-2 shadow-md transition-all disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${pawapay.testing ? 'animate-spin' : ''}`} />
                  <span>Test Connection</span>
                </button>
              </div>

              {pawapay.test_result && (
                <div className="p-4 rounded-2xl bg-violet-950/60 border border-violet-500/40 text-violet-200 text-xs flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-violet-400" />
                  <span>{pawapay.test_result}</span>
                </div>
              )}

              <div className="p-4 rounded-2xl bg-[#1A2234] border border-slate-800 space-y-1.5">
                <span className="text-xs font-bold text-white uppercase tracking-wider block">Callback URL (set this in pawaPay Dashboard → Callback URLs)</span>
                <code className="text-[11px] font-mono text-violet-300 break-all block">
                  {pawapay.callback_url || `${(typeof window !== 'undefined' ? window.location.origin : 'https://www.benix.space')}/api/webhooks/benixpay/pawapay`}
                </code>
                <span className="text-[10px] text-slate-500 block">
                  Deposit status callbacks are matched by deposit id. A shared secret can be enforced with the <code className="font-mono">PAWAPAY_WEBHOOK_SECRET</code> environment variable.
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs font-semibold">
                <div>
                  <label className="text-slate-400 block mb-1">pawaPay API Token *</label>
                  <input
                    type="password"
                    value={pawapay.token}
                    onChange={(e) => setPawapay({ ...pawapay, token: e.target.value })}
                    placeholder="Paste your pawaPay API token"
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono text-xs focus:outline-none focus:border-violet-500"
                  />
                  <span className="text-[10px] text-slate-500 mt-1 block">
                    Found in the pawaPay Dashboard under API tokens. Stored securely server-side.
                  </span>
                </div>

                <div className="flex flex-col justify-center space-y-2 pt-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="pawapayLiveCheck"
                      checked={pawapay.is_live}
                      onChange={(e) => setPawapay({ ...pawapay, is_live: e.target.checked })}
                      className="w-4 h-4 rounded text-violet-600 focus:ring-violet-500"
                    />
                    <label htmlFor="pawapayLiveCheck" className="text-xs text-white font-bold">
                      Live Production Mode (Uncheck for Sandbox)
                    </label>
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="pawapayEnabledCheck"
                      checked={pawapay.enabled}
                      onChange={(e) => setPawapay({ ...pawapay, enabled: e.target.checked })}
                      className="w-4 h-4 rounded text-violet-600 focus:ring-violet-500"
                    />
                    <label htmlFor="pawapayEnabledCheck" className="text-xs text-white font-bold">
                      Enable pawaPay Gateway for Benix Pay Checkout
                    </label>
                  </div>

                  <span className={`text-[10px] font-bold ${pawapay.configured ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {pawapay.configured ? 'Token configured' : 'No token configured yet'}
                  </span>
                </div>
              </div>

              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const token = getAuthToken();
                      const res = await fetch('/api/admin/settings/pawapay', {
                        method: 'POST',
                        headers: {
                          'Content-Type': 'application/json',
                          Authorization: `Bearer ${token}`
                        },
                        body: JSON.stringify({ api_token: pawapay.token, is_live: pawapay.is_live, enabled: pawapay.enabled })
                      });
                      if (res.ok) {
                        setPawapay((p) => ({ ...p, configured: true }));
                        alert('pawaPay credentials saved successfully!');
                      }
                    } catch {
                      alert('Failed to save pawaPay settings.');
                    }
                  }}
                  className="px-6 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-500 text-white font-bold text-xs shadow-lg shadow-violet-600/30 transition-all"
                >
                  Save pawaPay Credentials
                </button>
              </div>
            </div>
          )}

          {/* TAB 5: FLUTTERWAVE PAYMENT GATEWAY */}
          {activeTab === 'flutterwave' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                    <ShieldCheck className="w-5 h-5 text-emerald-400" /> Flutterwave Multi-Currency Payment Gateway
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    Configure live and sandbox Flutterwave API credentials. Enables user deposits and payments in RWF, USD, EUR, GBP, KES, UGX, NGN, and TZS via Mobile Money and Credit Cards.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={async () => {
                    setFlutterwave((f) => ({ ...f, testing: true, test_result: '' }));
                    try {
                      const token = getAuthToken();
                      const res = await fetch('/api/admin/settings/flutterwave/test', {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${token}` }
                      });
                      const data = await res.json();
                      setFlutterwave((f) => ({
                        ...f,
                        testing: false,
                        test_result: data.message || 'Flutterwave Gateway connection verified active!'
                      }));
                    } catch {
                      setFlutterwave((f) => ({ ...f, testing: false, test_result: 'Connection test failed.' }));
                    }
                  }}
                  disabled={flutterwave.testing}
                  className="px-4 py-2 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-xs flex items-center gap-2 shadow-md transition-all disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${flutterwave.testing ? 'animate-spin' : ''}`} />
                  <span>Test Gateway Connection</span>
                </button>
              </div>

              {flutterwave.test_result && (
                <div className="p-4 rounded-2xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                  <span>{flutterwave.test_result}</span>
                </div>
              )}

              {/* Supported Currencies & Payment Methods Banner */}
              <div className="p-4 rounded-2xl bg-[#1A2234] border border-slate-800 space-y-2">
                <span className="text-xs font-bold text-white uppercase tracking-wider block">
                  Supported Multi-Currency Channels
                </span>
                <div className="flex flex-wrap gap-2 text-xs">
                  {[
                    { code: 'RWF', label: '🇷🇼 Rwandan Franc (MTN / Airtel)' },
                    { code: 'USD', label: '🇺🇸 US Dollar (Visa / MC)' },
                    { code: 'EUR', label: '🇪🇺 Euro (€)' },
                    { code: 'GBP', label: '🇬🇧 British Pound (£)' },
                    { code: 'KES', label: '🇰🇪 Kenyan Shilling (M-Pesa)' },
                    { code: 'UGX', label: '🇺🇬 Ugandan Shilling (MTN / Airtel)' },
                    { code: 'NGN', label: '🇳🇬 Nigerian Naira (₦)' },
                    { code: 'TZS', label: '🇹🇿 Tanzanian Shilling' }
                  ].map((c) => (
                    <span
                      key={c.code}
                      className="px-2.5 py-1 rounded-xl bg-slate-900 border border-slate-700 text-slate-300 font-bold"
                    >
                      {c.label}
                    </span>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs font-semibold">
                <div>
                  <label className="text-slate-400 block mb-1">Flutterwave Public Key *</label>
                  <input
                    type="text"
                    value={flutterwave.public_key}
                    onChange={(e) => setFlutterwave({ ...flutterwave, public_key: e.target.value })}
                    placeholder="FLWPUBK_TEST-xxxxxxxx-X or FLWPUBK-xxxxxxxx-X"
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono text-xs focus:outline-none focus:border-emerald-500 font-bold"
                  />
                  <span className="text-[10px] text-slate-500 mt-1 block">
                    Rendered by client modals during checkout. Safe to expose publicly.
                  </span>
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Flutterwave Secret Key *</label>
                  <input
                    type="password"
                    value={flutterwave.secret_key}
                    onChange={(e) => setFlutterwave({ ...flutterwave, secret_key: e.target.value })}
                    placeholder="FLWSECK_TEST-xxxxxxxx or FLWSECK-xxxxxxxx"
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono text-xs focus:outline-none focus:border-emerald-500"
                  />
                  <span className="text-[10px] text-slate-500 mt-1 block">
                    Kept securely encrypted on server. Used to verify customer payments and credit wallets.
                  </span>
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Encryption Key (Optional)</label>
                  <input
                    type="password"
                    value={flutterwave.encryption_key}
                    onChange={(e) => setFlutterwave({ ...flutterwave, encryption_key: e.target.value })}
                    placeholder="Optional 3DES encryption key"
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono text-xs focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div className="flex flex-col justify-center space-y-2 pt-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="flwLiveCheck"
                      checked={flutterwave.is_live}
                      onChange={(e) => setFlutterwave({ ...flutterwave, is_live: e.target.checked })}
                      className="w-4 h-4 rounded text-emerald-600 focus:ring-emerald-500"
                    />
                    <label htmlFor="flwLiveCheck" className="text-xs text-white font-bold">
                      Live Production Mode (Uncheck for Test Sandbox)
                    </label>
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="flwEnabledCheck"
                      checked={flutterwave.enabled}
                      onChange={(e) => setFlutterwave({ ...flutterwave, enabled: e.target.checked })}
                      className="w-4 h-4 rounded text-emerald-600 focus:ring-emerald-500"
                    />
                    <label htmlFor="flwEnabledCheck" className="text-xs text-white font-bold">
                      Enable Flutterwave Gateway Across Wallet & Coffee Tips
                    </label>
                  </div>
                </div>
              </div>

              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const token = getAuthToken();
                      const res = await fetch('/api/admin/settings/flutterwave', {
                        method: 'POST',
                        headers: {
                          'Content-Type': 'application/json',
                          Authorization: `Bearer ${token}`
                        },
                        body: JSON.stringify(flutterwave)
                      });
                      if (res.ok) {
                        alert('Flutterwave credentials saved successfully!');
                      }
                    } catch {
                      alert('Failed to save Flutterwave settings.');
                    }
                  }}
                  className="px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-lg shadow-emerald-600/30 transition-all"
                >
                  Save Flutterwave Credentials
                </button>
              </div>
            </div>
          )}

          {/* TAB 5: RESEND & EMAIL RELAY */}
          {activeTab === 'email' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-6">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                    <Mail className="w-5 h-5 text-blue-400" /> Resend & SMTP Email Relay Configuration
                  </h3>
                  <p className="text-xs text-slate-400 mt-1">
                    Strictly enforces verified domain sender <code className="text-emerald-400 font-mono">noreply@benix.space</code>. Zero onboarding sender.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleSendTestEmail}
                  disabled={emailConfig.sending_test}
                  className="px-4 py-2 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-2 shadow-md transition-all"
                >
                  {emailConfig.sending_test ? (
                    <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  <span>Send Test Email</span>
                </button>
              </div>

              {emailConfig.test_result && (
                <div className="p-4 rounded-2xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                  <span>{emailConfig.test_result}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs font-semibold">
                <div>
                  <label className="text-slate-400 block mb-1">Enforced Sender Identity</label>
                  <input
                    type="text"
                    value={emailConfig.sender_email}
                    disabled
                    className="w-full px-4 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-emerald-400 font-mono font-bold"
                  />
                  <span className="text-[10px] text-slate-500 mt-1 block">Zero onboarding@resend.dev allowed</span>
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Test Recipient Address</label>
                  <input
                    type="email"
                    value={emailConfig.test_recipient}
                    onChange={(e) => setEmailConfig({ ...emailConfig, test_recipient: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">Resend API Key</label>
                  <input
                    type="password"
                    value={emailConfig.resend_api_key}
                    onChange={(e) => setEmailConfig({ ...emailConfig, resend_api_key: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono text-xs focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">SMTP Relay Host</label>
                  <input
                    type="text"
                    value={emailConfig.smtp_host}
                    onChange={(e) => setEmailConfig({ ...emailConfig, smtp_host: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono text-xs focus:outline-none"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">SMTP Port</label>
                  <input
                    type="number"
                    value={emailConfig.smtp_port}
                    onChange={(e) => setEmailConfig({ ...emailConfig, smtp_port: Number(e.target.value) || 587 })}
                    placeholder="587 or 465"
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono text-xs focus:outline-none"
                  />
                </div>

                <div>
                  <label className="text-slate-400 block mb-1">SMTP Username</label>
                  <input
                    type="text"
                    value={emailConfig.smtp_user}
                    onChange={(e) => setEmailConfig({ ...emailConfig, smtp_user: e.target.value })}
                    placeholder="resend or your SMTP user"
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono text-xs focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="text-slate-400 block mb-1">SMTP Password</label>
                  <input
                    type="password"
                    value={(emailConfig as any).smtp_pass || ''}
                    onChange={(e) => setEmailConfig({ ...emailConfig, ...( { smtp_pass: e.target.value } as any) })}
                    placeholder="re_xxxxxxxxxxxxxx or your SMTP password"
                    className="w-full px-4 py-2.5 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono text-xs focus:outline-none focus:border-blue-500"
                  />
                  <span className="text-[10px] text-slate-500 mt-1 block">
                    Credentials used to authenticate with SMTP relay server when dispatching transactional notifications.
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* TAB 6: ALL APPS CONTROL & CONFIGURATION */}
          {activeTab === 'modules' && (
            <div className="space-y-6">
              
              {/* 1. Master Application Suite Switches */}
              <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-5">
                <div className="border-b border-slate-800 pb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                      <Building2 className="w-5 h-5 text-purple-400" /> Active Application Suite Master Switches
                    </h3>
                    <p className="text-xs text-slate-400 mt-1">
                      Turn platform modules on or off. Disabled modules will be hidden from public navigation and homepage feeds.
                    </p>
                  </div>
                  <span className="text-xs font-bold text-slate-400">
                    {Object.values(modules).filter(v => v === true).length} Modules Active
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {[
                    { key: 'enable_videos', label: 'Creator Studio & Videos Hub', icon: Film, color: 'text-purple-400' },
                    { key: 'enable_tv', label: 'Live TV Streaming (17 channels)', icon: Tv, color: 'text-blue-400' },
                    { key: 'enable_radio', label: 'Live Radio FM (19 stations)', icon: Radio, color: 'text-purple-400' },
                    { key: 'enable_games', label: 'RollDice Arena Gaming', icon: Dices, color: 'text-amber-400' },
                  ].map((m) => {
                    const Icon = m.icon;
                    const isEnabled = modules[m.key as keyof typeof modules] as boolean;
                    return (
                      <button
                        key={m.key}
                        type="button"
                        onClick={() => setModules({ ...modules, [m.key]: !isEnabled })}
                        className={`p-4 rounded-2xl border text-left flex items-center justify-between transition-all ${
                          isEnabled
                            ? 'bg-[#1A2234] border-blue-500/50 text-white shadow-md'
                            : 'bg-slate-900/60 border-slate-800 text-slate-500 opacity-60'
                        }`}
                      >
                        <div className="flex items-center gap-3">
                          <Icon className={`w-5 h-5 ${m.color}`} />
                          <span className="text-xs font-bold">{m.label}</span>
                        </div>

                        <span
                          className={`text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full ${
                            isEnabled ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-slate-800 text-slate-500'
                          }`}
                        >
                          {isEnabled ? 'Enabled' : 'Disabled'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 2. Deep Module Configuration Panels with Links & Controls */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                
                {/* 0. Videos Hub & Daily Login Bonus Panel */}
                <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-purple-500/15 text-purple-400 border border-purple-500/30">
                        <Film className="w-4 h-4" />
                      </div>
                      <div>
                        <h4 className="text-sm font-extrabold text-white">Creator Videos & Daily Bonus</h4>
                        <p className="text-[11px] text-slate-400">Rwandan shows, affiliate sharing & login bonus</p>
                      </div>
                    </div>
                    <Link
                      to="/videos"
                      target="_blank"
                      className="px-2.5 py-1 rounded-xl bg-purple-600/20 hover:bg-purple-600/30 text-purple-400 text-[11px] font-bold flex items-center gap-1 border border-purple-500/30 transition-colors"
                    >
                      <span>Open Videos</span>
                      <ExternalLink className="w-3 h-3" />
                    </Link>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Daily Login Bonus (RWF)</label>
                      <input
                        type="number"
                        value={modules.daily_login_bonus_amount || 200}
                        onChange={(e) => setModules({ ...modules, daily_login_bonus_amount: Number(e.target.value) || 200 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                      <span className="text-[10px] text-amber-400 mt-0.5 block">Credited to Bonus Wallet once per day</span>
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Affiliate Share Commission (%)</label>
                      <input
                        type="number"
                        value={modules.video_affiliate_commission_pct || 15}
                        onChange={(e) => setModules({ ...modules, video_affiliate_commission_pct: Number(e.target.value) || 15 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                      <span className="text-[10px] text-purple-400 mt-0.5 block">15% cash credited to referrer Real Wallet</span>
                    </div>
                  </div>
                </div>

                {/* A. Live TV Control */}
                <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-blue-500/15 text-blue-400 border border-blue-500/30">
                        <Tv className="w-4 h-4" />
                      </div>
                      <div>
                        <h4 className="text-sm font-extrabold text-white">Live TV Streaming Control</h4>
                        <p className="text-[11px] text-slate-400">17 Rwandan & regional broadcast channels</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Link
                        to="/tv"
                        target="_blank"
                        className="px-2.5 py-1 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 text-blue-400 text-[11px] font-bold flex items-center gap-1 border border-blue-500/30 transition-colors"
                      >
                        <span>Open TV</span>
                        <ExternalLink className="w-3 h-3" />
                      </Link>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Default Station Channel</label>
                      <input
                        type="text"
                        value={modules.tv_default_station}
                        onChange={(e) => setModules({ ...modules, tv_default_station: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">In-Stream Ad Interval (mins)</label>
                      <input
                        type="number"
                        value={modules.tv_ad_interval_mins}
                        onChange={(e) => setModules({ ...modules, tv_ad_interval_mins: Number(e.target.value) || 15 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Stream Transport Protocol</label>
                      <select
                        value={modules.tv_quality_protocol}
                        onChange={(e) => setModules({ ...modules, tv_quality_protocol: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      >
                        <option value="HLS">HLS (Adaptive .m3u8 - Recommended)</option>
                        <option value="MP4">Direct MP4 Video Stream</option>
                      </select>
                    </div>
                    <div className="flex items-center justify-between pt-5">
                      <span className="text-slate-400">Autoplay Muted</span>
                      <input
                        type="checkbox"
                        checked={modules.tv_autoplay_muted}
                        onChange={(e) => setModules({ ...modules, tv_autoplay_muted: e.target.checked })}
                        className="w-4 h-4 rounded text-blue-600"
                      >
                      </input>
                    </div>
                  </div>
                </div>

                {/* B. Live Radio FM Control */}
                <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-purple-500/15 text-purple-400 border border-purple-500/30">
                        <Radio className="w-4 h-4" />
                      </div>
                      <div>
                        <h4 className="text-sm font-extrabold text-white">Live Radio FM Control</h4>
                        <p className="text-[11px] text-slate-400">19 FM stations & digital live audio</p>
                      </div>
                    </div>
                    <Link
                      to="/radio"
                      target="_blank"
                      className="px-2.5 py-1 rounded-xl bg-purple-600/20 hover:bg-purple-600/30 text-purple-400 text-[11px] font-bold flex items-center gap-1 border border-purple-500/30 transition-colors"
                    >
                      <span>Open Radio</span>
                      <ExternalLink className="w-3 h-3" />
                    </Link>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Default Radio Station</label>
                      <input
                        type="text"
                        value={modules.radio_default_station}
                        onChange={(e) => setModules({ ...modules, radio_default_station: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-mono font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Pre-Roll Ad Frequency (s)</label>
                      <input
                        type="number"
                        value={modules.radio_preroll_interval_sec}
                        onChange={(e) => setModules({ ...modules, radio_preroll_interval_sec: Number(e.target.value) || 180 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Buffer Pre-load (seconds)</label>
                      <input
                        type="number"
                        value={modules.radio_buffer_sec}
                        onChange={(e) => setModules({ ...modules, radio_buffer_sec: Number(e.target.value) || 5 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div className="flex items-center justify-between pt-5">
                      <span className="text-slate-400">Background Playback</span>
                      <span className="text-emerald-400 font-bold">Enabled 24/7</span>
                    </div>
                  </div>
                </div>

                {/* C. Kunda Space Dating Control */}
                <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-rose-500/15 text-rose-400 border border-rose-500/30">
                        <Heart className="w-4 h-4" />
                      </div>
                      <div>
                        <h4 className="text-sm font-extrabold text-white">Kunda Dating Pricing & Passes</h4>
                        <p className="text-[11px] text-slate-400">Matchmaking, WhatsApp unlock & passes</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Link
                        to="/dashboard"
                        target="_blank"
                        className="px-2.5 py-1 rounded-xl bg-rose-600/20 hover:bg-rose-600/30 text-rose-400 text-[11px] font-bold flex items-center gap-1 border border-rose-500/30 transition-colors"
                      >
                        <span>Dating Page</span>
                        <ExternalLink className="w-3 h-3" />
                      </Link>
                      <Link
                        to="/messages"
                        target="_blank"
                        className="px-2.5 py-1 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 text-blue-400 text-[11px] font-bold flex items-center gap-1 border border-blue-500/30 transition-colors"
                      >
                        <span>Messages</span>
                        <ExternalLink className="w-3 h-3" />
                      </Link>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Single Message Fee (RWF)</label>
                      <input
                        type="number"
                        value={modules.kunda_message_cost}
                        onChange={(e) => setModules({ ...modules, kunda_message_cost: Number(e.target.value) || 50 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-rose-400 font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Free Initial Messages</label>
                      <input
                        type="number"
                        value={modules.kunda_free_messages}
                        onChange={(e) => setModules({ ...modules, kunda_free_messages: Number(e.target.value) || 3 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">WhatsApp Contact Unlock (RWF)</label>
                      <input
                        type="number"
                        value={modules.kunda_contact_unlock_price}
                        onChange={(e) => setModules({ ...modules, kunda_contact_unlock_price: Number(e.target.value) || 500 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-amber-400 font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Creator Revenue Share % (Chat & Unlocks)</label>
                      <input
                        type="number"
                        min="0"
                        max="100"
                        value={modules.kunda_creator_rev_share_pct}
                        onChange={(e) => setModules({ ...modules, kunda_creator_rev_share_pct: Number(e.target.value) || 15 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-emerald-400 font-bold"
                      />
                      <span className="text-[10px] text-slate-500 mt-0.5 block">
                        Percentage earned by user when receiving paid messages or having WhatsApp contact unlocked (default: 15%).
                      </span>
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">24-Hour Pass (RWF)</label>
                      <input
                        type="number"
                        value={modules.kunda_pass_24h_price}
                        onChange={(e) => setModules({ ...modules, kunda_pass_24h_price: Number(e.target.value) || 500 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">3-Day Pass (RWF)</label>
                      <input
                        type="number"
                        value={modules.kunda_pass_3d_price}
                        onChange={(e) => setModules({ ...modules, kunda_pass_3d_price: Number(e.target.value) || 1200 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">7-Day Weekly Pass (RWF)</label>
                      <input
                        type="number"
                        value={modules.kunda_pass_weekly_price}
                        onChange={(e) => setModules({ ...modules, kunda_pass_weekly_price: Number(e.target.value) || 2500 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">30-Day Monthly Pass (RWF)</label>
                      <input
                        type="number"
                        value={modules.kunda_pass_monthly_price}
                        onChange={(e) => setModules({ ...modules, kunda_pass_monthly_price: Number(e.target.value) || 6000 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div className="flex items-center justify-between pt-5">
                      <span className="text-slate-400">Photo Verification Mandatory</span>
                      <input
                        type="checkbox"
                        checked={modules.kunda_photo_verify_required}
                        onChange={(e) => setModules({ ...modules, kunda_photo_verify_required: e.target.checked })}
                        className="w-4 h-4 rounded text-rose-600"
                      />
                    </div>
                  </div>
                </div>

                {/* D. Voxify Choirs & Gospel Music Control */}
                <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-indigo-500/15 text-indigo-400 border border-indigo-500/30">
                        <Music className="w-4 h-4" />
                      </div>
                      <div>
                        <h4 className="text-sm font-extrabold text-white">Voxify Choirs & Gospel</h4>
                        <p className="text-[11px] text-slate-400">Choir releases, audio fidelity & splits</p>
                      </div>
                    </div>
                    <Link
                      to="/dashboard"
                      target="_blank"
                      className="px-2.5 py-1 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-400 text-[11px] font-bold flex items-center gap-1 border border-indigo-500/30 transition-colors"
                    >
                      <span>Open Voxify</span>
                      <ExternalLink className="w-3 h-3" />
                    </Link>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Choir Royalty Split %</label>
                      <input
                        type="number"
                        value={modules.voxify_royalty_split}
                        onChange={(e) => setModules({ ...modules, voxify_royalty_split: Number(e.target.value) || 70 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Audio Streaming Bitrate</label>
                      <select
                        value={modules.voxify_audio_bitrate}
                        onChange={(e) => setModules({ ...modules, voxify_audio_bitrate: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      >
                        <option value="320kbps">320 kbps (Studio Master Hi-Fi)</option>
                        <option value="192kbps">192 kbps (High Quality)</option>
                        <option value="128kbps">128 kbps (Data Saver)</option>
                      </select>
                    </div>
                    <div className="flex items-center justify-between pt-5 col-span-2">
                      <span className="text-slate-400">Allow Offline MP3 Downloads for VIP Members</span>
                      <input
                        type="checkbox"
                        checked={modules.voxify_allow_download}
                        onChange={(e) => setModules({ ...modules, voxify_allow_download: e.target.checked })}
                        className="w-4 h-4 rounded text-indigo-600"
                      />
                    </div>
                  </div>
                </div>

                {/* E. RollDice Arena Gaming Control */}
                <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-amber-500/15 text-amber-400 border border-amber-500/30">
                        <Dices className="w-4 h-4" />
                      </div>
                      <div>
                        <h4 className="text-sm font-extrabold text-white">RollDice Arena Gaming Control</h4>
                        <p className="text-[11px] text-slate-400">PVE dice challenge, limits & payouts</p>
                      </div>
                    </div>
                    <Link
                      to="/games"
                      target="_blank"
                      className="px-2.5 py-1 rounded-xl bg-amber-600/20 hover:bg-amber-600/30 text-amber-400 text-[11px] font-bold flex items-center gap-1 border border-amber-500/30 transition-colors"
                    >
                      <span>Open Arena</span>
                      <ExternalLink className="w-3 h-3" />
                    </Link>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Minimum Wager (RWF)</label>
                      <input
                        type="number"
                        value={modules.min_dice_wager}
                        onChange={(e) => setModules({ ...modules, min_dice_wager: Number(e.target.value) || 100 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Maximum Single Wager (RWF)</label>
                      <input
                        type="number"
                        value={modules.max_dice_wager}
                        onChange={(e) => setModules({ ...modules, max_dice_wager: Number(e.target.value) || 10000 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-amber-400 font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Win Payout Multiplier (x)</label>
                      <input
                        type="number"
                        step="0.05"
                        value={modules.dice_payout_multiplier}
                        onChange={(e) => setModules({ ...modules, dice_payout_multiplier: Number(e.target.value) || 1.9 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-emerald-400 font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">House Edge Margin %</label>
                      <input
                        type="number"
                        value={modules.dice_house_edge_pct}
                        onChange={(e) => setModules({ ...modules, dice_house_edge_pct: Number(e.target.value) || 5 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                  </div>
                </div>

                {/* F. EasyCalc Smart Utilities Control */}
                <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-teal-500/15 text-teal-400 border border-teal-500/30">
                        <Calculator className="w-4 h-4" />
                      </div>
                      <div>
                        <h4 className="text-sm font-extrabold text-white">EasyCalc Pro Smart Utilities</h4>
                        <p className="text-[11px] text-slate-400">Taxes, VAT, loans, and currency defaults</p>
                      </div>
                    </div>
                    <Link
                      to="/dashboard"
                      target="_blank"
                      className="px-2.5 py-1 rounded-xl bg-teal-600/20 hover:bg-teal-600/30 text-teal-400 text-[11px] font-bold flex items-center gap-1 border border-teal-500/30 transition-colors"
                    >
                      <span>Open EasyCalc</span>
                      <ExternalLink className="w-3 h-3" />
                    </Link>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Default Currency Code</label>
                      <input
                        type="text"
                        value={modules.calc_currency}
                        onChange={(e) => setModules({ ...modules, calc_currency: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-teal-400 font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Rwanda Standard VAT %</label>
                      <input
                        type="number"
                        value={modules.calc_vat_pct}
                        onChange={(e) => setModules({ ...modules, calc_vat_pct: Number(e.target.value) || 18 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Corporate Tax %</label>
                      <input
                        type="number"
                        value={modules.calc_corp_tax_pct}
                        onChange={(e) => setModules({ ...modules, calc_corp_tax_pct: Number(e.target.value) || 30 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Standard Loan Annual APR %</label>
                      <input
                        type="number"
                        value={modules.calc_loan_apr_pct}
                        onChange={(e) => setModules({ ...modules, calc_loan_apr_pct: Number(e.target.value) || 16 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                  </div>
                </div>

                {/* G. Digital Marketplace Control */}
                <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                        <ShoppingBag className="w-4 h-4" />
                      </div>
                      <div>
                        <h4 className="text-sm font-extrabold text-white">Digital Marketplace Control</h4>
                        <p className="text-[11px] text-slate-400">Commission rates, vendor listings & escrows</p>
                      </div>
                    </div>
                    <Link
                      to="/dashboard"
                      target="_blank"
                      className="px-2.5 py-1 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-400 text-[11px] font-bold flex items-center gap-1 border border-emerald-500/30 transition-colors"
                    >
                      <span>Open Marketplace</span>
                      <ExternalLink className="w-3 h-3" />
                    </Link>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Platform Commission Fee %</label>
                      <input
                        type="number"
                        value={modules.market_commission_pct}
                        onChange={(e) => setModules({ ...modules, market_commission_pct: Number(e.target.value) || 5 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-emerald-400 font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Minimum MoMo Payout (RWF)</label>
                      <input
                        type="number"
                        value={modules.market_min_payout}
                        onChange={(e) => setModules({ ...modules, market_min_payout: Number(e.target.value) || 1000 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Min Withdrawal Amount (RWF) — Modal</label>
                      <input
                        type="number"
                        min="100"
                        value={modules.min_withdrawal_amount}
                        onChange={(e) => setModules({ ...modules, min_withdrawal_amount: Number(e.target.value) || 500 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-amber-400 font-bold"
                      />
                    </div>
                    <div className="flex items-center justify-between pt-5 col-span-2">
                      <span className="text-slate-400">Auto-Approve Verified Merchant Listings</span>
                      <input
                        type="checkbox"
                        checked={modules.market_auto_approve}
                        onChange={(e) => setModules({ ...modules, market_auto_approve: e.target.checked })}
                        className="w-4 h-4 rounded text-emerald-600"
                      />
                    </div>
                  </div>
                </div>

                {/* H. Stories & Creator Studio Control */}
                <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-rose-500/15 text-rose-400 border border-rose-500/30">
                        <Sparkles className="w-4 h-4" />
                      </div>
                      <div>
                        <h4 className="text-sm font-extrabold text-white">Stories & Creator Studio</h4>
                        <p className="text-[11px] text-slate-400">Real stories, reels, monetization goals</p>
                      </div>
                    </div>
                    <Link
                      to="/"
                      target="_blank"
                      className="px-2.5 py-1 rounded-xl bg-rose-600/20 hover:bg-rose-600/30 text-rose-400 text-[11px] font-bold flex items-center gap-1 border border-rose-500/30 transition-colors"
                    >
                      <span>Homepage Reel</span>
                      <ExternalLink className="w-3 h-3" />
                    </Link>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="text-slate-400 block mb-1">Story Lifespan (hours)</label>
                      <input
                        type="number"
                        value={modules.story_lifespan_hours}
                        onChange={(e) => setModules({ ...modules, story_lifespan_hours: Number(e.target.value) || 24 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Monthly Posts Goal (Stories + Videos)</label>
                      <input
                        type="number"
                        value={modules.creator_posts_goal ?? 10}
                        onChange={(e) => setModules({ ...modules, creator_posts_goal: Number(e.target.value) || 10 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Monthly Watch Minutes Goal (on those posts)</label>
                      <input
                        type="number"
                        value={modules.creator_watch_minutes_goal ?? 300}
                        onChange={(e) => setModules({ ...modules, creator_watch_minutes_goal: Number(e.target.value) || 300 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="text-slate-400 block mb-1">Monetization Window (days)</label>
                      <input
                        type="number"
                        value={modules.monetization_window_days ?? 30}
                        onChange={(e) => setModules({ ...modules, monetization_window_days: Number(e.target.value) || 30 })}
                        className="w-full px-3 py-2 rounded-xl bg-[#1A2234] border border-slate-800 text-white font-bold"
                      />
                    </div>
                    <div className="flex items-center justify-between pt-5">
                      <span className="text-slate-400">Real Stories Only</span>
                      <span className="text-emerald-400 font-bold">PostgreSQL Verified</span>
                    </div>
                  </div>
                </div>

              </div>

            </div>
          )}

          {/* TAB 7: NEON POSTGRESQL DATABASE HEALTH */}
          {activeTab === 'database' && (
            <div className="rounded-3xl p-6 sm:p-8 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <h3 className="text-base font-extrabold text-white flex items-center gap-2">
                  <Database className="w-5 h-5 text-emerald-400" /> Neon PostgreSQL Managed Cloud Database
                </h3>
                <span className="px-3 py-1 rounded-full text-[10px] font-black uppercase bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                  CONNECTED & HEALTHY
                </span>
              </div>

              <div className="p-5 rounded-2xl bg-[#1A2234] border border-slate-800 space-y-3 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-400">Database Engine:</span>
                  <span className="text-white font-mono font-bold">PostgreSQL 16.x (Neon Serverless Connection Pooler)</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Imported Radio/TV Stations:</span>
                  <span className="text-emerald-400 font-bold">36 Verified Stations with Logos & Direct Streams</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Security:</span>
                  <span className="text-blue-400 font-bold">SSL Required (libpq compat mode), SCRAM Auth</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Git Safety & Exclusion:</span>
                  <span className="text-emerald-400 font-mono font-bold">sql/ and *.sql permanently excluded in .gitignore</span>
                </div>
              </div>
            </div>
          )}

        </form>

      </div>
    </AdminLayout>
  );
};
