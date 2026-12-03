import React, { useState, useEffect, useCallback } from 'react';
import {
  CreditCard,
  RefreshCw,
  Check,
  X,
  Search,
  ShieldCheck,
  ShieldAlert,
  ExternalLink,
  Users,
  Wallet,
  TrendingUp,
  Clock,
  CheckCircle2,
  XCircle,
  FileText,
  Eye,
  Zap,
  Globe,
  AlertTriangle
} from 'lucide-react';
import { getAuthToken } from '../../services/api';

interface BenixPayAdminStats {
  totalMerchants: number;
  liveMerchants: number;
  pendingKyc: number;
  totalTransactions: number;
  grossVolume: number;
  feeRevenue: number;
  netSettled: number;
  liveTransactions: number;
  liveGrossVolume: number;
  liveFeeRevenue: number;
}

export const BenixPayAdminPanel: React.FC = () => {
  const [stats, setStats] = useState<BenixPayAdminStats | null>(null);
  const [merchants, setMerchants] = useState<any[]>([]);
  const [transactions, setTransactions] = useState<any[]>([]);
  const [pawaOverview, setPawaOverview] = useState<any | null>(null);
  const [pawaLoading, setPawaLoading] = useState(false);
  const [feeSettings, setFeeSettings] = useState<{
    platform_percent: number;
    gateway_percent: { pawapay: number; flutterwave: number };
  }>({ platform_percent: 4.5, gateway_percent: { pawapay: 0, flutterwave: 0 } });
  const [feeSaving, setFeeSaving] = useState(false);
  const [feeMessage, setFeeMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [txLoading, setTxLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [statusMsg, setStatusMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [kycActionId, setKycActionId] = useState<string | null>(null);
  const [kycNotes, setKycNotes] = useState('');
  const [kycDetail, setKycDetail] = useState<any | null>(null);

  const authHeaders = () => {
    const token = getAuthToken();
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  };

  const loadStats = useCallback(async () => {
    try {
      const res = await fetch('/api/benixpay/admin/stats', { headers: authHeaders() });
      const data = await res.json();
      if (data.success) setStats(data.stats);
    } catch (err: any) {
      console.warn('Could not load Benix Pay stats:', err?.message);
    }
  }, []);

  const loadMerchants = useCallback(async () => {
    try {
      const res = await fetch('/api/benixpay/admin/merchants', { headers: authHeaders() });
      const data = await res.json();
      if (data.success) setMerchants(data.merchants || []);
    } catch (err: any) {
      console.warn('Could not load Benix Pay merchants:', err?.message);
    }
  }, []);

  const loadTransactions = useCallback(async () => {
    try {
      setTxLoading(true);
      const res = await fetch('/api/benixpay/admin/transactions', { headers: authHeaders() });
      const data = await res.json();
      if (data.success) setTransactions(data.transactions || []);
    } catch (err: any) {
      console.warn('Could not load Benix Pay transactions:', err?.message);
    } finally {
      setTxLoading(false);
    }
  }, []);

  const loadPawaPayOverview = useCallback(async () => {
    try {
      setPawaLoading(true);
      const res = await fetch('/api/benixpay/admin/pawapay/overview', { headers: authHeaders() });
      const data = await res.json();
      if (data.success) setPawaOverview(data);
    } catch (err: any) {
      console.warn('Could not load pawaPay overview:', err?.message);
    } finally {
      setPawaLoading(false);
    }
  }, []);

  const loadFeeSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/benixpay/admin/fee-settings', { headers: authHeaders() });
      const data = await res.json();
      if (data.success && data.settings) {
        setFeeSettings({
          platform_percent: Number(data.settings.platform_percent ?? 4.5),
          gateway_percent: {
            pawapay: Number(data.settings.gateway_percent?.pawapay ?? 0),
            flutterwave: Number(data.settings.gateway_percent?.flutterwave ?? 0)
          }
        });
      }
    } catch (err: any) {
      console.warn('Could not load fee settings:', err?.message);
    }
  }, []);

  const saveFeeSettings = async () => {
    setFeeSaving(true);
    setFeeMessage('');
    try {
      const res = await fetch('/api/benixpay/admin/fee-settings', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(feeSettings)
      });
      const data = await res.json();
      if (data.success) {
        setFeeSettings({
          platform_percent: Number(data.settings.platform_percent ?? feeSettings.platform_percent),
          gateway_percent: {
            pawapay: Number(data.settings.gateway_percent?.pawapay ?? feeSettings.gateway_percent.pawapay),
            flutterwave: Number(data.settings.gateway_percent?.flutterwave ?? feeSettings.gateway_percent.flutterwave)
          }
        });
        setFeeMessage('Fee settings saved.');
      } else {
        setFeeMessage(data.error || 'Could not save fee settings.');
      }
    } catch (err: any) {
      setFeeMessage(err?.message || 'Could not save fee settings.');
    } finally {
      setFeeSaving(false);
      setTimeout(() => setFeeMessage(''), 4000);
    }
  };

  useEffect(() => {
    const loadAll = async () => {
      setLoading(true);
      await Promise.all([loadStats(), loadMerchants(), loadTransactions()]);
      setLoading(false);
      // Load the pawaPay dashboard separately so a slow gateway call does not
      // block the rest of the admin panel.
      loadPawaPayOverview();
      loadFeeSettings();
    };
    loadAll();
  }, [loadStats, loadMerchants, loadTransactions, loadPawaPayOverview, loadFeeSettings]);

  const handleKycDecision = async (merchantId: string, approve: boolean) => {
    const action = approve ? 'approve' : 'decline';
    if (!window.confirm(`Are you sure you want to ${action} Live Mode for this merchant?`)) return;

    setKycActionId(merchantId);
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/benixpay/admin/merchants/${encodeURIComponent(merchantId)}/kyc`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ approve, notes: kycNotes })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Failed to ${action} KYC`);

      setStatusMsg({
        type: 'success',
        text: data.message || `Merchant ${approve ? 'approved' : 'declined'} successfully.`
      });
      setKycNotes('');
      await Promise.all([loadMerchants(), loadStats()]);
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err.message });
    } finally {
      setKycActionId(null);
    }
  };

  const filteredMerchants = merchants.filter((m) => {
    const q = search.toLowerCase();
    return !q || (m.business_name || '').toLowerCase().includes(q) || (m.business_email || '').toLowerCase().includes(q) || (m.id || '').toLowerCase().includes(q);
  });

  const kycData = kycDetail
    ? typeof kycDetail.kyc_data === 'string'
      ? (() => { try { return JSON.parse(kycDetail.kyc_data); } catch { return {}; } })()
      : (kycDetail.kyc_data || {})
    : {};
  const companyDocuments: string[] = Array.isArray(kycData.company_documents)
    ? kycData.company_documents
    : Array.isArray(kycData.document_urls)
    ? kycData.document_urls
    : [];
  const isImageUrl = (url: string) => /^data:image\//i.test(url) || /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(url);

  const kycDocuments = [
    { label: 'National ID — Front', url: kycData.id_front_url || (kycData.document_urls && kycData.document_urls[0]) || '' },
    { label: 'National ID — Back', url: kycData.id_back_url || '' },
    { label: 'Passport Photo', url: kycData.passport_photo_url || '' }
  ];

  if (loading) {
    return (
      <div className="p-12 text-center text-slate-400 flex flex-col items-center justify-center">
        <RefreshCw className="w-8 h-8 animate-spin text-blue-500 mb-2" />
        <p className="text-xs font-semibold">Loading Benix Pay Admin Control Center...</p>
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Status Banner */}
      {statusMsg && (
        <div className={`p-4 rounded-2xl border text-xs font-bold flex items-center justify-between ${
          statusMsg.type === 'success'
            ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
            : 'bg-rose-500/15 border-rose-500/30 text-rose-300'
        }`}>
          <span>{statusMsg.text}</span>
          <button onClick={() => setStatusMsg(null)} className="text-slate-400 hover:text-white">✕</button>
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-5 rounded-2xl bg-[#0B0E14] border border-slate-800 flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-blue-500/20 text-blue-400 flex items-center justify-center border border-blue-500/30">
            <Users className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[10px] text-slate-400 uppercase font-bold block">Merchants</span>
            <span className="text-lg font-black text-white">{stats?.totalMerchants ?? 0}</span>
            <span className="text-[10px] text-emerald-400 font-bold block">{stats?.liveMerchants ?? 0} Live</span>
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-[#0B0E14] border border-slate-800 flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-500/20 text-amber-400 flex items-center justify-center border border-amber-500/30">
            <ShieldAlert className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[10px] text-slate-400 uppercase font-bold block">Pending KYC</span>
            <span className="text-lg font-black text-white">{stats?.pendingKyc ?? 0}</span>
            <span className="text-[10px] text-slate-500 font-bold block">Awaiting review</span>
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-[#0B0E14] border border-slate-800 flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-500/20 text-emerald-400 flex items-center justify-center border border-emerald-500/30">
            <TrendingUp className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[10px] text-slate-400 uppercase font-bold block">Gross Volume</span>
            <span className="text-lg font-black text-white">{(stats?.grossVolume ?? 0).toLocaleString()}</span>
            <span className="text-[10px] text-slate-500 font-bold block">{stats?.totalTransactions ?? 0} txns</span>
          </div>
        </div>

        <div className="p-5 rounded-2xl bg-[#0B0E14] border border-slate-800 flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-purple-500/20 text-purple-400 flex items-center justify-center border border-purple-500/30">
            <Wallet className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[10px] text-slate-400 uppercase font-bold block">Platform Fees</span>
            <span className="text-lg font-black text-white">{(stats?.feeRevenue ?? 0).toLocaleString()}</span>
            <span className="text-[10px] text-slate-500 font-bold block">{(stats?.netSettled ?? 0).toLocaleString()} settled</span>
          </div>
        </div>
      </div>

      {/* pawaPay Gateway Dashboard */}
      <div className="p-6 rounded-2xl bg-[#0F141F] border border-violet-500/30 space-y-5 shadow-xl">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Zap className="w-4 h-4 text-violet-400" />
            <h3 className="text-sm font-bold text-white">pawaPay Multi-Country Gateway</h3>
            <span className="text-[9px] font-black uppercase tracking-wider text-violet-300 bg-violet-500/10 border border-violet-500/30 px-2 py-0.5 rounded-full">Default</span>
          </div>
          <div className="flex items-center gap-3">
            <a
              href="/admin/settings"
              className="text-xs text-violet-300 hover:text-violet-200 flex items-center gap-1"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Configure</span>
            </a>
            <button
              onClick={loadPawaPayOverview}
              disabled={pawaLoading}
              className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition"
              title="Refresh pawaPay overview"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${pawaLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {pawaLoading && !pawaOverview ? (
          <div className="p-8 text-center text-slate-400 text-xs flex items-center justify-center gap-2">
            <RefreshCw className="w-4 h-4 animate-spin text-violet-400" />
            <span>Loading pawaPay gateway data...</span>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-[10px] font-bold">
              <span className={`px-2 py-0.5 rounded-full border ${
                pawaOverview?.config?.configured
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                  : 'bg-amber-500/10 border-amber-500/30 text-amber-400'
              }`}>
                {pawaOverview?.config?.configured ? 'Token configured' : 'Token missing'}
              </span>
              <span className="px-2 py-0.5 rounded-full border bg-slate-800 border-slate-700 text-slate-300 uppercase">
                {pawaOverview?.config?.is_live ? 'Live' : 'Sandbox'}
              </span>
              <span className={`px-2 py-0.5 rounded-full border ${
                pawaOverview?.config?.enabled
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                  : 'bg-rose-500/10 border-rose-500/30 text-rose-400'
              }`}>
                {pawaOverview?.config?.enabled ? 'Enabled' : 'Paused'}
              </span>
              {pawaOverview?.config?.callback_url && (
                <span className="px-2 py-0.5 rounded-full border bg-slate-900 border-slate-700 text-slate-400 font-mono truncate max-w-[320px]">
                  {pawaOverview.config.callback_url}
                </span>
              )}
            </div>

            {pawaOverview?.gateway_error && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{pawaOverview.gateway_error}</span>
              </div>
            )}

            {/* pawaPay KPIs */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              {[
                { label: 'pawaPay Transactions', value: Number(pawaOverview?.stats?.total || 0).toLocaleString(), hint: `${Number(pawaOverview?.stats?.gross_volume || 0).toLocaleString()} gross` },
                { label: 'Successful', value: Number(pawaOverview?.stats?.successful || 0).toLocaleString(), hint: `${Number(pawaOverview?.stats?.failed || 0).toLocaleString()} failed` },
                { label: 'Pending', value: Number(pawaOverview?.stats?.pending || 0).toLocaleString(), hint: 'Awaiting approval' },
                { label: 'Settled to Wallets', value: `${Number(pawaOverview?.stats?.settled_rwf || 0).toLocaleString()} RWF`, hint: `${Number(pawaOverview?.stats?.fee_rwf || 0).toLocaleString()} RWF fees` }
              ].map((k) => (
                <div key={k.label} className="p-3.5 rounded-xl bg-[#0B0E14] border border-slate-800">
                  <span className="text-[10px] text-slate-400 uppercase font-bold block">{k.label}</span>
                  <span className="text-base font-black text-white">{k.value}</span>
                  <span className="text-[10px] text-slate-500 font-bold block">{k.hint}</span>
                </div>
              ))}
            </div>

            {/* pawaPay wallet balances */}
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Wallet className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-xs font-bold text-slate-300">pawaPay Wallet Balances</span>
              </div>
              {Array.isArray(pawaOverview?.balances) && pawaOverview.balances.length > 0 ? (
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
                  {pawaOverview.balances.map((b: any, idx: number) => (
                    <div key={`${b.country}-${idx}`} className="p-3 rounded-xl bg-[#0B0E14] border border-slate-800">
                      <span className="text-[10px] text-slate-400 font-bold block">{b.country || '—'}</span>
                      <span className="text-sm font-black text-emerald-400">{Number(b.balance || 0).toLocaleString()} {b.currency}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="p-3 rounded-xl bg-[#0B0E14] border border-slate-800 text-[11px] text-slate-500">
                  No pawaPay wallet balances available.
                </div>
              )}
            </div>

            {/* Enabled destinations */}
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Globe className="w-3.5 h-3.5 text-violet-400" />
                <span className="text-xs font-bold text-slate-300">Enabled Destinations</span>
                <span className="text-[10px] text-slate-500">
                  {pawaOverview?.availability?.countries?.length || 0} countries ·{' '}
                  {pawaOverview?.availability?.operational || 0} operational /{' '}
                  {pawaOverview?.availability?.providers || 0} providers
                </span>
              </div>
              {Array.isArray(pawaOverview?.availability?.countries) && pawaOverview.availability.countries.length > 0 ? (
                <div className="max-h-48 overflow-y-auto space-y-2 pr-1">
                  {pawaOverview.availability.countries.map((c: any) => (
                    <div key={c.country} className="p-3 rounded-xl bg-[#0B0E14] border border-slate-800">
                      <div className="flex items-center gap-2 mb-1.5">
                        <span className="text-xs font-bold text-white">{c.country_name}</span>
                        <span className="text-[10px] font-mono text-slate-500">{c.country} (+{c.prefix})</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {c.providers.map((p: any) => (
                          <span
                            key={`${c.country}:${p.provider}`}
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                              p.status === 'OPERATIONAL'
                                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                                : 'bg-slate-800 border-slate-700 text-slate-400'
                            }`}
                          >
                            {p.provider_name} · {p.currency} · {p.status}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="p-3 rounded-xl bg-[#0B0E14] border border-slate-800 text-[11px] text-slate-500">
                  No pawaPay destinations are configured on this account.
                </div>
              )}
            </div>

            {/* Volume by currency */}
            {Array.isArray(pawaOverview?.currencies) && pawaOverview.currencies.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {pawaOverview.currencies.map((c: any) => (
                  <span key={c.currency} className="text-[10px] font-bold px-2.5 py-1 rounded-xl bg-slate-900 border border-slate-700 text-slate-300">
                    {c.currency}: {Number(c.volume || 0).toLocaleString()} ({c.successful}/{c.total})
                  </span>
                ))}
              </div>
            )}

            {/* Recent pawaPay transactions */}
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <CreditCard className="w-3.5 h-3.5 text-blue-400" />
                <span className="text-xs font-bold text-slate-300">Recent pawaPay Transactions</span>
              </div>
              {Array.isArray(pawaOverview?.recent) && pawaOverview.recent.length > 0 ? (
                <div className="overflow-x-auto max-h-[320px] overflow-y-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-900/60 border-b border-slate-800 text-slate-400 uppercase font-mono text-[10px] sticky top-0">
                      <tr>
                        <th className="p-2.5">Date</th>
                        <th className="p-2.5">Merchant / Order</th>
                        <th className="p-2.5">Destination</th>
                        <th className="p-2.5">Amount</th>
                        <th className="p-2.5">Settled</th>
                        <th className="p-2.5">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {pawaOverview.recent.map((t: any) => (
                        <tr key={t.id} className="hover:bg-slate-900/30 transition">
                          <td className="p-2.5 text-slate-500 whitespace-nowrap">
                            {t.created_at ? new Date(t.created_at).toLocaleDateString() : '—'}
                          </td>
                          <td className="p-2.5">
                            <div className="font-bold text-white">{t.business_name || '—'}</div>
                            <div className="text-[10px] font-mono text-slate-500">#{t.order_reference}</div>
                          </td>
                          <td className="p-2.5 font-mono text-[10px] text-violet-300">
                            {String(t.payment_method || '—').replace(/^pawapay:/, '')}
                          </td>
                          <td className="p-2.5 font-bold text-white whitespace-nowrap">
                            {Number(t.amount).toLocaleString()} {t.currency}
                          </td>
                          <td className="p-2.5 text-emerald-400 whitespace-nowrap">
                            {t.settlement_amount != null ? `${Number(t.settlement_amount).toLocaleString()} ${t.settlement_currency || 'RWF'}` : '—'}
                          </td>
                          <td className="p-2.5">
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                              t.status === 'successful'
                                ? 'bg-emerald-500/20 text-emerald-400'
                                : t.status === 'failed'
                                ? 'bg-rose-500/20 text-rose-400'
                                : 'bg-amber-500/20 text-amber-400'
                            }`}>
                              {t.status}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="p-3 rounded-xl bg-[#0B0E14] border border-slate-800 text-[11px] text-slate-500">
                  No pawaPay transactions yet.
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Commission & Gateway Fees */}
      <div className="p-6 rounded-2xl bg-[#0F141F] border border-emerald-500/30 space-y-4 shadow-xl">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-emerald-400" />
            <h3 className="text-sm font-bold text-white">Commission & Gateway Fees</h3>
          </div>
          {feeMessage && <span className="text-[11px] font-bold text-emerald-400">{feeMessage}</span>}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs font-semibold">
          <div>
            <label className="text-slate-400 block mb-1">Platform commission (%)</label>
            <input
              type="number"
              min="0"
              max="100"
              step="0.01"
              value={feeSettings.platform_percent}
              onChange={(e) =>
                setFeeSettings((s) => ({ ...s, platform_percent: Number(e.target.value) }))
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-white font-mono focus:outline-none focus:border-emerald-500"
            />
            <span className="text-[10px] text-slate-500 mt-1 block">Always earned by Benix Pay on the order amount.</span>
          </div>

          <div>
            <label className="text-slate-400 block mb-1">pawaPay gateway fee (%)</label>
            <input
              type="number"
              min="0"
              max="100"
              step="0.01"
              value={feeSettings.gateway_percent.pawapay}
              onChange={(e) =>
                setFeeSettings((s) => ({
                  ...s,
                  gateway_percent: { ...s.gateway_percent, pawapay: Number(e.target.value) }
                }))
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-white font-mono focus:outline-none focus:border-emerald-500"
            />
            <span className="text-[10px] text-slate-500 mt-1 block">Pass-through estimate for pawaPay deductions.</span>
          </div>

          <div>
            <label className="text-slate-400 block mb-1">Flutterwave gateway fee (%)</label>
            <input
              type="number"
              min="0"
              max="100"
              step="0.01"
              value={feeSettings.gateway_percent.flutterwave}
              onChange={(e) =>
                setFeeSettings((s) => ({
                  ...s,
                  gateway_percent: { ...s.gateway_percent, flutterwave: Number(e.target.value) }
                }))
              }
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-white font-mono focus:outline-none focus:border-emerald-500"
            />
            <span className="text-[10px] text-slate-500 mt-1 block">Pass-through estimate for Flutterwave deductions.</span>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-[10px] text-slate-500 leading-relaxed max-w-xl">
            If the merchant selected <strong>customer</strong> as fee bearer, the commission and gateway fee are added to the customer total and the merchant receives the full order amount. If <strong>merchant</strong> is selected, both are deducted from the merchant settlement. The platform commission is always recorded as revenue.
          </p>
          <button
            type="button"
            onClick={saveFeeSettings}
            disabled={feeSaving}
            className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-lg shadow-emerald-600/30 transition-all disabled:opacity-50 shrink-0"
          >
            {feeSaving ? 'Saving...' : 'Save Fee Settings'}
          </button>
        </div>
      </div>

      {/* Merchant KYC Review Table */}
      <div className="p-6 rounded-2xl bg-[#0F141F] border border-slate-800 space-y-4 shadow-xl">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <h3 className="text-sm font-bold text-white">Merchant KYC & Live Mode Approval</h3>
          </div>
          <div className="relative w-full sm:w-72">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              placeholder="Search merchants..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8 pr-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white w-full focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        {filteredMerchants.length === 0 ? (
          <div className="p-8 text-center text-slate-500 text-xs">
            No merchants registered yet. Once users create Benix Pay accounts, they will appear here.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900/60 border-b border-slate-800 text-slate-400 uppercase font-mono text-[10px]">
                <tr>
                  <th className="p-3">Merchant</th>
                  <th className="p-3">Business Email</th>
                  <th className="p-3">KYC Status</th>
                  <th className="p-3">Live Mode</th>
                  <th className="p-3">Created</th>
                  <th className="p-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {filteredMerchants.map((m) => (
                  <tr key={m.id} className="hover:bg-slate-900/30 transition">
                    <td className="p-3">
                      <div className="font-bold text-white">{m.business_name}</div>
                      <div className="text-[10px] text-slate-400 font-mono">{m.id}</div>
                    </td>
                    <td className="p-3 text-slate-400">{m.business_email || '—'}</td>
                    <td className="p-3">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase inline-flex items-center gap-1 ${
                        m.kyc_status === 'approved'
                          ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                          : m.kyc_status === 'pending'
                          ? 'bg-amber-500/15 text-amber-400 border border-amber-500/30'
                          : m.kyc_status === 'rejected'
                          ? 'bg-rose-500/15 text-rose-400 border border-rose-500/30'
                          : 'bg-slate-800 text-slate-400 border border-slate-700'
                      }`}>
                        {m.kyc_status === 'pending' && <Clock className="w-3 h-3" />}
                        {m.kyc_status === 'approved' && <CheckCircle2 className="w-3 h-3" />}
                        {m.kyc_status === 'rejected' && <XCircle className="w-3 h-3" />}
                        <span>{m.kyc_status || 'unsubmitted'}</span>
                      </span>
                    </td>
                    <td className="p-3">
                      {m.is_live_enabled ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">Enabled</span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-slate-800 text-slate-400 border border-slate-700">Sandbox Only</span>
                      )}
                    </td>
                    <td className="p-3 text-slate-500 text-[11px] whitespace-nowrap">
                      {m.created_at ? new Date(m.created_at).toLocaleDateString() : '—'}
                    </td>
                    <td className="p-3">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={() => setKycDetail(m)}
                          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-[11px] flex items-center gap-1 transition"
                        >
                          <Eye className="w-3 h-3" />
                          View KYC
                        </button>
                        {m.kyc_status === 'pending' && (
                          <>
                            <button
                              onClick={() => handleKycDecision(m.id, true)}
                              disabled={kycActionId === m.id}
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[11px] flex items-center gap-1 transition disabled:opacity-50"
                            >
                              {kycActionId === m.id ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                              Approve
                            </button>
                            <button
                              onClick={() => handleKycDecision(m.id, false)}
                              disabled={kycActionId === m.id}
                              className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold text-[11px] flex items-center gap-1 transition disabled:opacity-50"
                            >
                              <X className="w-3 h-3" />
                              Decline
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Transaction Ledger */}
      <div className="p-6 rounded-2xl bg-[#0F141F] border border-slate-800 space-y-4 shadow-xl">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CreditCard className="w-4 h-4 text-blue-400" />
            <h3 className="text-sm font-bold text-white">Platform Transaction Ledger</h3>
          </div>
          <div className="flex items-center gap-3">
            <a
              href="/docs/benixpay"
              target="_blank"
              rel="noreferrer"
              className="text-xs text-blue-400 hover:text-blue-300 flex items-center gap-1"
            >
              <FileText className="w-3.5 h-3.5" />
              <span>API Docs</span>
              <ExternalLink className="w-3 h-3" />
            </a>
            <button
              onClick={loadTransactions}
              disabled={txLoading}
              className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition"
              title="Refresh transactions"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${txLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {transactions.length === 0 ? (
          <div className="p-8 text-center text-slate-500 text-xs">
            No Benix Pay transactions recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-900/60 border-b border-slate-800 text-slate-400 uppercase font-mono text-[10px] sticky top-0">
                <tr>
                  <th className="p-3">Txn ID</th>
                  <th className="p-3">Merchant</th>
                  <th className="p-3">Environment</th>
                  <th className="p-3">Amount</th>
                  <th className="p-3">Fee</th>
                  <th className="p-3">Net</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {transactions.map((t) => (
                  <tr key={t.id} className="hover:bg-slate-900/30 transition">
                    <td className="p-3 font-mono text-slate-300">{t.id}</td>
                    <td className="p-3 text-white font-bold">{t.business_name || t.merchant_id}</td>
                    <td className="p-3">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                        t.mode === 'live' ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30' : 'bg-amber-500/15 text-amber-400 border border-amber-500/30'
                      }`}>
                        {t.mode}
                      </span>
                    </td>
                    <td className="p-3 font-bold text-white">{Number(t.amount).toLocaleString()} {t.currency}</td>
                    <td className="p-3 text-rose-400">{Number(t.fee_amount).toLocaleString()}</td>
                    <td className="p-3 text-emerald-400">{Number(t.net_amount).toLocaleString()}</td>
                    <td className="p-3">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        t.status === 'successful'
                          ? 'bg-emerald-500/20 text-emerald-400'
                          : t.status === 'failed'
                          ? 'bg-rose-500/20 text-rose-400'
                          : 'bg-amber-500/20 text-amber-400'
                      }`}>
                        {t.status}
                      </span>
                    </td>
                    <td className="p-3 text-slate-500 text-[11px] whitespace-nowrap">
                      {new Date(t.created_at).toLocaleDateString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* KYC Detail Viewer */}
      {kycDetail && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-3xl max-h-[92vh] overflow-y-auto bg-[#0F141F] border border-slate-800 rounded-3xl p-6 space-y-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-white">KYC review — {kycDetail.business_name}</h3>
                <p className="text-xs text-slate-400">{kycDetail.business_email || '—'} · Merchant ID: {kycDetail.id}</p>
              </div>
              <button onClick={() => setKycDetail(null)} className="p-2 rounded-xl bg-slate-800 text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-slate-400 block text-[10px] uppercase font-bold">KYC Status</span>
                <span className="text-white font-bold capitalize">{kycDetail.kyc_status || 'unsubmitted'}</span>
              </div>
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-slate-400 block text-[10px] uppercase font-bold">Live Mode</span>
                <span className="text-white font-bold">{kycDetail.is_live_enabled ? 'Enabled' : 'Sandbox'}</span>
              </div>
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-slate-400 block text-[10px] uppercase font-bold">Submitted</span>
                <span className="text-white font-bold">{kycDetail.kyc_submitted_at ? new Date(kycDetail.kyc_submitted_at).toLocaleString() : '—'}</span>
              </div>
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-slate-400 block text-[10px] uppercase font-bold">Reviewed</span>
                <span className="text-white font-bold">{kycDetail.kyc_reviewed_at ? new Date(kycDetail.kyc_reviewed_at).toLocaleString() : '—'}</span>
              </div>
            </div>

            <div className="space-y-3">
              <h4 className="text-xs font-black uppercase tracking-wider text-slate-300">Uploaded documents</h4>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {kycDocuments.map((doc) => (
                  <div key={doc.label} className="p-3 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
                    <span className="text-[10px] font-bold uppercase text-slate-400 block">{doc.label}</span>
                    {doc.url ? (
                      isImageUrl(doc.url) ? (
                        <a href={doc.url} target="_blank" rel="noreferrer" className="block">
                          <img src={doc.url} alt={doc.label} className="w-full h-32 object-contain rounded-lg bg-black/40 border border-slate-700" />
                        </a>
                      ) : (
                        <a href={doc.url} target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300 text-xs font-bold flex items-center gap-1">
                          <FileText className="w-3.5 h-3.5" /> Open document <ExternalLink className="w-3 h-3" />
                        </a>
                      )
                    ) : (
                      <span className="text-[11px] text-slate-500">Not provided</span>
                    )}
                  </div>
                ))}
              </div>

              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
                <span className="text-[10px] font-bold uppercase text-slate-400 block">Company documents (optional)</span>
                {companyDocuments.length === 0 ? (
                  <span className="text-[11px] text-slate-500">No company documents attached.</span>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {companyDocuments.map((url, idx) => (
                      <a key={idx} href={url} target="_blank" rel="noreferrer" className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-blue-300 text-[11px] font-bold flex items-center gap-1">
                        <FileText className="w-3 h-3" /> Document {idx + 1}
                      </a>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {kycDetail.kyc_notes && (
              <p className="text-xs text-slate-400 p-3 rounded-xl bg-slate-900 border border-slate-800">
                <strong className="text-slate-300">Review notes:</strong> {kycDetail.kyc_notes}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <button onClick={() => setKycDetail(null)} className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300 font-bold text-xs">Close</button>
              {kycDetail.kyc_status === 'pending' && (
                <>
                  <button
                    onClick={() => { const id = kycDetail.id; setKycDetail(null); handleKycDecision(id, false); }}
                    disabled={kycActionId === kycDetail.id}
                    className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs disabled:opacity-50"
                  >
                    Decline
                  </button>
                  <button
                    onClick={() => { const id = kycDetail.id; setKycDetail(null); handleKycDecision(id, true); }}
                    disabled={kycActionId === kycDetail.id}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs disabled:opacity-50"
                  >
                    Approve & Enable Live
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default BenixPayAdminPanel;
