import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowDownLeft,
  ArrowUpRight,
  ArrowRightLeft,
  Wallet as WalletIcon,
  Download,
  Mail,
  RefreshCw,
  Smartphone,
  CreditCard,
  ChevronLeft,
  ChevronRight,
  Loader2,
  CalendarDays,
  FileText,
  ShieldCheck,
  XCircle,
  CheckCircle2
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { SeoHead } from '../components/common/SeoHead';
import { WalletModal } from '../components/modals/WalletModal';
import { SmartAdSlot } from '../components/ads/SmartAdSlot';

interface CurrencyOption {
  code: string;
  name: string;
  symbol: string;
  rateToRwf: number;
}

const CURRENCIES: CurrencyOption[] = [
  { code: 'RWF', name: 'Rwandan Franc', symbol: 'FRw', rateToRwf: 1 },
  { code: 'USD', name: 'US Dollar', symbol: '$', rateToRwf: 1420 },
  { code: 'EUR', name: 'Euro', symbol: '€', rateToRwf: 1540 },
  { code: 'GBP', name: 'British Pound', symbol: '£', rateToRwf: 1810 },
  { code: 'KES', name: 'Kenyan Shilling', symbol: 'KSh', rateToRwf: 11 },
  { code: 'UGX', name: 'Ugandan Shilling', symbol: 'UGX', rateToRwf: 0.38 },
  { code: 'NGN', name: 'Nigerian Naira', symbol: '₦', rateToRwf: 0.9 },
  { code: 'TZS', name: 'Tanzanian Shilling', symbol: 'TZS', rateToRwf: 0.55 }
];

const TX_TYPES = [
  { value: 'all', label: 'All transactions' },
  { value: 'pawapay_deposit', label: 'pawaPay deposits' },
  { value: 'flutterwave_deposit', label: 'Flutterwave deposits' },
  { value: 'withdrawal_request', label: 'Withdrawals' },
  { value: 'transfer_sent', label: 'Transfers sent' },
  { value: 'transfer_received', label: 'Transfers received' },
  { value: 'creator_commission', label: 'Creator earnings' },
  { value: 'merchant_settlement', label: 'Merchant settlements' },
  { value: 'daily_login_bonus', label: 'Daily bonuses' },
  { value: 'reward', label: 'Rewards' }
];

interface PawaOption {
  country: string;
  country_name: string;
  prefix: string;
  provider: string;
  provider_name: string;
  currency: string;
  supported: boolean;
  status: string;
  min_amount?: string;
  max_amount?: string;
  decimals?: string;
}

export const WalletPage: React.FC = () => {
  const { user, wallet, token, updateWalletBalance } = useAuth();
  const navigate = useNavigate();

  const [actionTab, setActionTab] = useState<'withdraw' | 'transfer' | null>(null);

  const [transactions, setTransactions] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [typeFilter, setTypeFilter] = useState('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [historyLoading, setHistoryLoading] = useState(true);
  const pageSize = 20;

  const [depositCurrency, setDepositCurrency] = useState<CurrencyOption>(CURRENCIES[0]);
  const [gateway, setGateway] = useState<'pawapay' | 'flutterwave'>('pawapay');
  const [amount, setAmount] = useState('');
  const [phone, setPhone] = useState(user?.phone || '');
  const [depositEmail, setDepositEmail] = useState(user?.email || '');
  const [depositing, setDepositing] = useState(false);
  const [depositMsg, setDepositMsg] = useState<{ text: string; error?: boolean } | null>(null);

  const [pawaOptions, setPawaOptions] = useState<PawaOption[]>([]);
  const [pawaOptionsLoading, setPawaOptionsLoading] = useState(false);
  const [pawaCountry, setPawaCountry] = useState('');
  const [pawaProvider, setPawaProvider] = useState('');

  const [reportEmail, setReportEmail] = useState(user?.email || '');
  const [reportMsg, setReportMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [reportLoading, setReportLoading] = useState(false);

  const balance = Number(wallet?.balance || 0);
  const totalBalance = Number((wallet as any)?.total_balance ?? wallet?.balance ?? 0);

  const supportedOptions = pawaOptions.filter((o) => o.supported);
  const countries = useMemo(() => {
    const map = new Map<string, { country: string; country_name: string; prefix: string }>();
    for (const o of supportedOptions) {
      if (!map.has(o.country)) {
        map.set(o.country, { country: o.country, country_name: o.country_name, prefix: o.prefix });
      }
    }
    return Array.from(map.values());
  }, [pawaOptions]);
  const countryOptions = supportedOptions.filter((o) => o.country === pawaCountry);
  const selectedOption = countryOptions.find((o) => o.provider === pawaProvider) || countryOptions[0];

  const loadTransactions = async (nextPage = page) => {
    if (!token) return;
    setHistoryLoading(true);
    try {
      const params = new URLSearchParams();
      params.set('limit', String(pageSize));
      params.set('offset', String(nextPage * pageSize));
      params.set('type', typeFilter);
      if (from) params.set('from', new Date(from).toISOString());
      if (to) params.set('to', new Date(`${to}T23:59:59`).toISOString());
      const res = await fetch(`/api/wallet/transactions?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (data.success) {
        setTransactions(data.transactions || []);
        setTotal(Number(data.total || 0));
        setPage(nextPage);
      }
    } catch {
      // ignore
    } finally {
      setHistoryLoading(false);
    }
  };

  useEffect(() => {
    if (!user) {
      navigate('/');
      return;
    }
    loadTransactions(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, token]);

  // Refresh the wallet balance from the server on mount.
  useEffect(() => {
    if (!token) return;
    fetch('/api/wallet', { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => {
        if (data?.wallet?.balance !== undefined) updateWalletBalance(data.wallet.balance);
      })
      .catch(() => {});
  }, [token, updateWalletBalance]);

  useEffect(() => {
    if (!user) return;
    // Apply filters when they change.
    loadTransactions(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typeFilter, from, to]);

  // Load pawaPay destinations for the selected currency.
  useEffect(() => {
    if (!user || gateway !== 'pawapay') return;
    let cancelled = false;
    (async () => {
      setPawaOptionsLoading(true);
      try {
        const res = await fetch(`/api/payments/pawapay/options?currency=${encodeURIComponent(depositCurrency.code)}`);
        const data = await res.json();
        if (cancelled) return;
        const opts: PawaOption[] = Array.isArray(data.options) ? data.options : [];
        setPawaOptions(opts);
        const supported = opts.filter((o) => o.supported);
        if (supported.length > 0) {
          setPawaCountry((prev) => (prev && supported.some((o) => o.country === prev) ? prev : supported[0].country));
          setPawaProvider((prev) => (prev && supported.some((o) => o.provider === prev) ? prev : supported[0].provider));
        }
      } catch {
        if (!cancelled) setPawaOptions([]);
      } finally {
        if (!cancelled) setPawaOptionsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user, gateway, depositCurrency.code]);

  // Verify a Flutterwave redirect return.
  useEffect(() => {
    if (!token) return;
    const params = new URLSearchParams(window.location.search);
    const txRef = params.get('tx_ref') || params.get('txRef');
    const transactionId = params.get('transaction_id') || undefined;
    if (!txRef && !transactionId) return;

    let pending: any = {};
    try {
      pending = JSON.parse(sessionStorage.getItem('benix_pending_deposit') || '{}');
    } catch {}

    (async () => {
      setDepositMsg({ text: 'Verifying your Flutterwave payment...' });
      try {
        const res = await fetch('/api/wallet/flutterwave/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            txRef: txRef || pending.txRef,
            transactionId,
            convertedRwf: pending.convertedRwf,
            currency: pending.currency,
            originalAmount: pending.originalAmount,
            status: params.get('status') || undefined
          })
        });
        const data = await res.json();
        if (res.ok && data.success) {
          if (data.newBalance !== undefined) updateWalletBalance(data.newBalance);
          setDepositMsg({ text: data.message || 'Deposit credited successfully.' });
          sessionStorage.removeItem('benix_pending_deposit');
          loadTransactions(0);
        } else {
          setDepositMsg({ text: data.error || 'Payment verification failed.', error: true });
        }
      } catch (err: any) {
        setDepositMsg({ text: err.message || 'Verification error.', error: true });
      }
      window.history.replaceState({}, document.title, '/wallet');
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const pollPawaPay = async (txRef: string, attempt = 1) => {
    if (!token) return;
    try {
      const res = await fetch(`/api/payments/pawapay/status?txRef=${encodeURIComponent(txRef)}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await res.json();
      if (data.success && data.status === 'completed') {
        if (data.newBalance !== undefined) updateWalletBalance(data.newBalance);
        setDepositMsg({ text: `Deposit credited! New balance: ${Number(data.newBalance || 0).toLocaleString()} RWF.` });
        setAmount('');
        setDepositing(false);
        loadTransactions(0);
        return;
      }
      if (data.success && (data.status === 'failed' || data.status === 'cancelled')) {
        setDepositMsg({ text: 'The Mobile Money payment was not completed.', error: true });
        setDepositing(false);
        return;
      }
      if (attempt >= 30) {
        setDepositMsg({ text: 'Still waiting for provider confirmation. Your wallet will update automatically once approved.', error: false });
        setDepositing(false);
        return;
      }
      setTimeout(() => pollPawaPay(txRef, attempt + 1), 4000);
    } catch {
      if (attempt < 30) setTimeout(() => pollPawaPay(txRef, attempt + 1), 5000);
      else setDepositing(false);
    }
  };

  const handlePawaPayDeposit = async () => {
    setDepositMsg(null);
    const num = Number(amount);
    if (!num || num <= 0) {
      setDepositMsg({ text: 'Enter a valid deposit amount.', error: true });
      return;
    }
    if (!selectedOption) {
      setDepositMsg({ text: 'Choose a country and Mobile Money provider.', error: true });
      return;
    }
    setDepositing(true);
    try {
      const res = await fetch('/api/payments/pawapay/initialize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          amount: num,
          currency: depositCurrency.code,
          phone,
          country: pawaCountry,
          provider: pawaProvider,
          purpose: 'wallet_deposit'
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setDepositMsg({ text: data.error || 'Could not initiate pawaPay deposit.', error: true });
        setDepositing(false);
        return;
      }
      setDepositMsg({ text: data.message || 'Approval prompt sent to your phone.' });
      pollPawaPay(data.tx_ref);
    } catch (err: any) {
      setDepositMsg({ text: err.message || 'Deposit failed.', error: true });
      setDepositing(false);
    }
  };

  const handleFlutterwaveDeposit = async () => {
    setDepositMsg(null);
    const num = Number(amount);
    if (!num || num <= 0) {
      setDepositMsg({ text: 'Enter a valid deposit amount.', error: true });
      return;
    }
    setDepositing(true);
    try {
      const res = await fetch('/api/wallet/flutterwave/initialize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          amount: num,
          currency: depositCurrency.code,
          email: depositEmail || user?.email,
          phone: phone || user?.phone || '0780000000',
          name: user?.name || 'Benix Member'
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setDepositMsg({ text: data.error || 'Could not start Flutterwave deposit.', error: true });
        setDepositing(false);
        return;
      }
      const paymentLink = data.paymentLink || data.payment_link;
      if (paymentLink) {
        sessionStorage.setItem(
          'benix_pending_deposit',
          JSON.stringify({
            txRef: data.txRef || data.tx_ref,
            convertedRwf: Math.round(num * depositCurrency.rateToRwf),
            currency: depositCurrency.code,
            originalAmount: num
          })
        );
        window.location.href = paymentLink;
        return;
      }
      setDepositMsg({
        text: 'Flutterwave did not return a hosted checkout link. Please use the classic wallet modal for Flutterwave.',
        error: true
      });
      setDepositing(false);
    } catch (err: any) {
      setDepositMsg({ text: err.message || 'Flutterwave deposit failed.', error: true });
      setDepositing(false);
    }
  };

  const downloadReport = async () => {
    if (!token) return;
    setReportLoading(true);
    setReportMsg(null);
    try {
      const params = new URLSearchParams();
      if (from) params.set('from', new Date(from).toISOString());
      if (to) params.set('to', new Date(`${to}T23:59:59`).toISOString());
      const res = await fetch(`/api/wallet/report?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!res.ok) throw new Error('Could not generate report.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `benixspace-wallet-${new Date().toISOString().slice(0, 10)}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setReportMsg({ text: 'PDF report downloaded.' });
    } catch (err: any) {
      setReportMsg({ text: err.message || 'Report failed.', error: true });
    } finally {
      setReportLoading(false);
    }
  };

  const emailReport = async () => {
    if (!token) return;
    setReportLoading(true);
    setReportMsg(null);
    try {
      const payload: any = { email: reportEmail || user?.email };
      if (from) payload.from = new Date(from).toISOString();
      if (to) payload.to = new Date(`${to}T23:59:59`).toISOString();
      const res = await fetch('/api/wallet/report/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Could not send report.');
      setReportMsg({ text: data.message || 'Report sent to your email.' });
    } catch (err: any) {
      setReportMsg({ text: err.message || 'Could not send report.', error: true });
    } finally {
      setReportLoading(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  if (!user) return null;

  return (
    <div className="bg-[#0B0E14] text-slate-100 min-h-screen pb-24 font-sans">
      <SeoHead
        title="Central Wallet & Statements — BenixSpace"
        description="Top up your BenixSpace wallet with pawaPay or Flutterwave, review every transaction, and download or email a full PDF statement."
      />

      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 space-y-6">
        <div className="flex items-center justify-between gap-3">
          <Link
            to="/dashboard"
            className="inline-flex items-center gap-2 px-4 py-2 rounded-2xl bg-[#121824] hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-800 text-xs font-bold transition-all"
          >
            <ChevronLeft className="w-4 h-4" />
            <span>Back to Dashboard</span>
          </Link>
          <span className="text-[11px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 px-3 py-1.5 rounded-full flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5" />
            Atomic wallet ledger
          </span>
        </div>

        {/* Balance header */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="md:col-span-2 rounded-3xl p-6 bg-gradient-to-br from-emerald-600/20 via-[#121824] to-[#0F141F] border border-emerald-500/30 shadow-xl">
            <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-300 block">Central Wallet Balance</span>
            <div className="text-3xl sm:text-4xl font-black text-white mt-1">
              {balance.toLocaleString()} <span className="text-lg text-emerald-400">RWF</span>
            </div>
            <span className="text-xs text-slate-400 mt-1 block">
              Total including bonuses: {totalBalance.toLocaleString()} RWF
            </span>
            <div className="flex flex-wrap gap-2 mt-4">
              <button
                onClick={() => setActionTab('withdraw')}
                className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs border border-slate-700 flex items-center gap-1.5"
              >
                <ArrowUpRight className="w-4 h-4" /> Withdraw
              </button>
              <button
                onClick={() => setActionTab('transfer')}
                className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs border border-slate-700 flex items-center gap-1.5"
              >
                <ArrowRightLeft className="w-4 h-4" /> Transfer
              </button>
              <button
                onClick={() => loadTransactions(page)}
                className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-xs border border-slate-700 flex items-center gap-1.5"
              >
                <RefreshCw className="w-4 h-4" /> Refresh
              </button>
            </div>
          </div>

          <div className="rounded-3xl p-6 bg-[#121824] border border-slate-800 shadow-xl space-y-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block">Monthly Reports</span>
            <p className="text-xs text-slate-400 leading-relaxed">
              A statement is emailed automatically on the 1st of every month. You can also download or email a custom date range below.
            </p>
            <div className="flex items-center gap-2 text-[11px] text-emerald-400 font-bold">
              <CalendarDays className="w-3.5 h-3.5" />
              Automatic monthly PDF statements
            </div>
          </div>
        </div>

        {/* Sponsored slot */}
        <div className="max-w-4xl mx-auto w-full">
          <SmartAdSlot format="auto" minHeight={90} maxHeight={220} label="Sponsored" />
        </div>

        {/* Deposit */}
        <div className="rounded-3xl p-6 bg-[#0F141F] border border-slate-800 space-y-4 shadow-xl">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <ArrowDownLeft className="w-4 h-4 text-emerald-400" /> Top Up Wallet
            </h2>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setGateway('pawapay')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all ${
                  gateway === 'pawapay'
                    ? 'bg-violet-500/15 border-violet-500 text-violet-200'
                    : 'bg-slate-900 border-slate-800 text-slate-400'
                }`}
              >
                pawaPay
              </button>
              <button
                onClick={() => setGateway('flutterwave')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-all ${
                  gateway === 'flutterwave'
                    ? 'bg-blue-500/15 border-blue-500 text-blue-200'
                    : 'bg-slate-900 border-slate-800 text-slate-400'
                }`}
              >
                Flutterwave
              </button>
            </div>
          </div>

          {depositMsg && (
            <div
              className={`p-3 rounded-xl text-xs flex items-center gap-2 ${
                depositMsg.error
                  ? 'bg-rose-500/10 border border-rose-500/30 text-rose-300'
                  : 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-300'
              }`}
            >
              {depositMsg.error ? <XCircle className="w-4 h-4 shrink-0" /> : <CheckCircle2 className="w-4 h-4 shrink-0" />}
              <span>{depositMsg.text}</span>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {CURRENCIES.map((c) => (
              <button
                key={c.code}
                onClick={() => setDepositCurrency(c)}
                className={`p-2 rounded-xl border text-xs font-bold ${
                  depositCurrency.code === c.code
                    ? 'border-emerald-500 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-800 bg-[#161D2E] text-slate-400'
                }`}
              >
                {c.code}
              </button>
            ))}
          </div>

          <div>
            <label className="text-[11px] font-bold text-slate-400 block mb-1">
              Amount ({depositCurrency.code})
              {depositCurrency.code !== 'RWF' && (
                <span className="text-emerald-400 ml-2 font-mono">
                  ≈ {Math.round((Number(amount) || 0) * depositCurrency.rateToRwf).toLocaleString()} RWF
                </span>
              )}
            </label>
            <input
              type="number"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder={depositCurrency.code === 'RWF' ? 'e.g. 5000' : 'e.g. 10'}
              className="w-full px-4 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-sm font-bold focus:outline-none focus:border-emerald-500"
            />
          </div>

          {gateway === 'pawapay' ? (
            <div className="space-y-3">
              {pawaOptionsLoading ? (
                <div className="text-xs text-slate-400 flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" /> Loading pawaPay providers...
                </div>
              ) : supportedOptions.length === 0 ? (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs">
                  No pawaPay provider is available for {depositCurrency.code}. Use Flutterwave instead.
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="text-[11px] font-bold text-slate-400 block mb-1">Country</label>
                      <select
                        value={pawaCountry}
                        onChange={(e) => {
                          setPawaCountry(e.target.value);
                          const first = supportedOptions.find((o) => o.country === e.target.value);
                          if (first) setPawaProvider(first.provider);
                        }}
                        className="w-full px-3 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs font-bold focus:outline-none"
                      >
                        {countries.map((c) => (
                          <option key={c.country} value={c.country}>
                            {c.country_name} (+{c.prefix})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="text-[11px] font-bold text-slate-400 block mb-1">Provider</label>
                      <select
                        value={pawaProvider}
                        onChange={(e) => setPawaProvider(e.target.value)}
                        className="w-full px-3 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs font-bold focus:outline-none"
                      >
                        {countryOptions.map((o) => (
                          <option key={o.provider} value={o.provider}>
                            {o.provider_name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="text-[11px] font-bold text-slate-400 block mb-1">
                      {selectedOption?.provider_name || 'Mobile Money'} Phone Number
                      {selectedOption ? ` (+${selectedOption.prefix})` : ''}
                    </label>
                    <input
                      type="tel"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="078xxxxxxx"
                      className="w-full px-3 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs focus:outline-none focus:border-violet-500"
                    />
                  </div>
                  <button
                    onClick={handlePawaPayDeposit}
                    disabled={depositing}
                    className="w-full py-3 rounded-xl bg-gradient-to-r from-violet-600 to-purple-600 text-white font-bold text-xs disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {depositing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Smartphone className="w-4 h-4" />}
                    {depositing ? 'Waiting for Mobile Money approval...' : 'Top Up with pawaPay'}
                  </button>
                </>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-bold text-slate-400 block mb-1">Receipt Email</label>
                  <input
                    type="email"
                    value={depositEmail}
                    onChange={(e) => setDepositEmail(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-slate-400 block mb-1">Phone</label>
                  <input
                    type="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs focus:outline-none"
                  />
                </div>
              </div>
              <button
                onClick={handleFlutterwaveDeposit}
                disabled={depositing}
                className="w-full py-3 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 text-white font-bold text-xs disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {depositing ? <Loader2 className="w-4 h-4 animate-spin" /> : <CreditCard className="w-4 h-4" />}
                Top Up with Flutterwave
              </button>
            </div>
          )}
        </div>

        {/* Report controls */}
        <div className="rounded-3xl p-6 bg-[#0F141F] border border-slate-800 space-y-4 shadow-xl">
          <div className="flex items-center gap-2">
            <FileText className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-bold text-white">Download or Email Statement</h2>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">From</label>
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-full px-3 py-2 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs" />
            </div>
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">To</label>
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-full px-3 py-2 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs" />
            </div>
            <div>
              <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1">Send to email</label>
              <input type="email" value={reportEmail} onChange={(e) => setReportEmail(e.target.value)} className="w-full px-3 py-2 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs" />
            </div>
          </div>
          {reportMsg && (
            <div className={`text-xs ${reportMsg.error ? 'text-rose-400' : 'text-emerald-400'}`}>{reportMsg.text}</div>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              onClick={downloadReport}
              disabled={reportLoading}
              className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs flex items-center gap-1.5 disabled:opacity-50"
            >
              <Download className="w-4 h-4" /> Download PDF
            </button>
            <button
              onClick={emailReport}
              disabled={reportLoading}
              className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs border border-slate-700 flex items-center gap-1.5 disabled:opacity-50"
            >
              <Mail className="w-4 h-4" /> Email Report
            </button>
          </div>
        </div>

        {/* Full transaction history */}
        <div className="rounded-3xl p-6 bg-[#0F141F] border border-slate-800 space-y-4 shadow-xl">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <WalletIcon className="w-4 h-4 text-emerald-400" />
              <h2 className="text-sm font-bold text-white">Full Transaction History</h2>
              <span className="text-[10px] text-slate-400 font-bold">{total.toLocaleString()} records</span>
            </div>
            <div className="flex items-center gap-2">
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                className="px-3 py-2 rounded-xl bg-[#161D2E] border border-slate-700 text-xs text-white font-bold"
              >
                {TX_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
              <button onClick={() => loadTransactions(page)} className="p-2 rounded-xl bg-slate-800 text-slate-300 hover:text-white">
                <RefreshCw className={`w-4 h-4 ${historyLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {historyLoading && transactions.length === 0 ? (
            <div className="p-10 text-center text-slate-500 text-xs flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading transactions...
            </div>
          ) : transactions.length === 0 ? (
            <div className="p-10 text-center text-slate-500 text-xs">No transactions for this period.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-900/60 text-slate-400 uppercase font-mono text-[10px]">
                  <tr>
                    <th className="p-3">Date</th>
                    <th className="p-3">Type</th>
                    <th className="p-3">Description</th>
                    <th className="p-3 text-right">Amount</th>
                    <th className="p-3">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {transactions.map((t) => {
                    const amt = Number(t.amount || 0);
                    return (
                      <tr key={t.id} className="hover:bg-slate-900/30">
                        <td className="p-3 text-slate-400 whitespace-nowrap">
                          {t.created_at ? new Date(t.created_at).toLocaleString() : '—'}
                        </td>
                        <td className="p-3 font-mono text-[10px] text-slate-300">{t.type}</td>
                        <td className="p-3 text-slate-300 max-w-xs truncate">{t.description || '—'}</td>
                        <td className={`p-3 text-right font-bold whitespace-nowrap ${amt >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {amt >= 0 ? '+' : ''}{amt.toLocaleString()} RWF
                        </td>
                        <td className="p-3">
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-slate-800 text-slate-300">
                            {t.status}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="flex items-center justify-between pt-2">
            <span className="text-[11px] text-slate-500">
              Page {page + 1} of {totalPages}
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={() => loadTransactions(Math.max(0, page - 1))}
                disabled={page === 0}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 text-xs font-bold disabled:opacity-40 flex items-center gap-1"
              >
                <ChevronLeft className="w-3.5 h-3.5" /> Prev
              </button>
              <button
                onClick={() => loadTransactions(Math.min(totalPages - 1, page + 1))}
                disabled={page >= totalPages - 1}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 text-xs font-bold disabled:opacity-40 flex items-center gap-1"
              >
                Next <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {actionTab && (
        <WalletModal
          isOpen={!!actionTab}
          onClose={() => setActionTab(null)}
          initialTab={actionTab}
        />
      )}
    </div>
  );
};
