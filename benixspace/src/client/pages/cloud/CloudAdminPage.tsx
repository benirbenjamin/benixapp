import { AdminLayout } from '../../components/admin/AdminLayout';
import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import {
  Server,
  Cloud,
  CheckCircle2,
  XCircle,
  Clock,
  ShieldCheck,
  RefreshCw,
  Plus,
  ArrowLeft,
  Cpu,
  HardDrive,
  Activity,
  Layers,
  Edit2,
  Sliders,
  DollarSign,
  Users,
  Search,
  Wifi,
  Save
} from 'lucide-react';
import { getAuthToken } from '../../services/api';

export const CloudAdminPage: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'users' | 'deposits' | 'servers' | 'plans'>('users');
  const [loading, setLoading] = useState(true);
  const [pendingDeposits, setPendingDeposits] = useState<any[]>([]);
  const [servers, setServers] = useState<any[]>([]);
  const [plans, setPlans] = useState<any[]>([]);
  const [hostingUsers, setHostingUsers] = useState<any[]>([]);
  const [userSearch, setUserSearch] = useState('');
  const [usersLoading, setUsersLoading] = useState(false);
  const [userPlanDrafts, setUserPlanDrafts] = useState<Record<string, string>>({});
  const [savingUserId, setSavingUserId] = useState<string | null>(null);
  const [testingServerId, setTestingServerId] = useState<string | null>(null);
  const [platformStatus, setPlatformStatus] = useState<any>(null);

  const [viewingProofUrl, setViewingProofUrl] = useState<string | null>(null);

  // Modals & Forms
  const [showAddServerModal, setShowAddServerModal] = useState(false);
  const [serverName, setServerName] = useState('');
  const [serverIp, setServerIp] = useState('');
  const [serverProvider, setServerProvider] = useState('Ubuntu VPS');
  const [serverCoolifyUrl, setServerCoolifyUrl] = useState('');
  const [serverCoolifyToken, setServerCoolifyToken] = useState('');
  const [addingServer, setAddingServer] = useState(false);

  // Edit Plan Modal with Full Attributes
  const [editingPlan, setEditingPlan] = useState<any>(null);
  const [planName, setPlanName] = useState<string>('');
  const [planDescription, setPlanDescription] = useState<string>('');
  const [planPrice, setPlanPrice] = useState<number>(0);
  const [planBillingCycle, setPlanBillingCycle] = useState<string>('monthly');
  const [planTrialDays, setPlanTrialDays] = useState<number>(60);
  const [planMaxApps, setPlanMaxApps] = useState<number>(1);
  const [planVcpuLimit, setPlanVcpuLimit] = useState<number>(1.0);
  const [planRamMb, setPlanRamMb] = useState<number>(1024);
  const [planStorageGb, setPlanStorageGb] = useState<number>(5);
  const [planMaxDatabases, setPlanMaxDatabases] = useState<number>(1);
  const [planCustomDomains, setPlanCustomDomains] = useState<number>(1);
  const [planFreeSsl, setPlanFreeSsl] = useState<boolean>(true);
  const [planBackups, setPlanBackups] = useState<boolean>(false);
  const [planPrioritySupport, setPlanPrioritySupport] = useState<boolean>(false);
  const [planIsActive, setPlanIsActive] = useState<boolean>(true);
  const [savingPlan, setSavingPlan] = useState(false);

  const handleOpenEditPlan = (plan: any) => {
    setEditingPlan(plan);
    setPlanName(plan.name || '');
    setPlanDescription(plan.description || '');
    setPlanPrice(Number(plan.price_rwf) || 0);
    setPlanBillingCycle(plan.billing_cycle || (plan.is_trial ? 'trial' : 'monthly'));
    setPlanTrialDays(Number(plan.trial_duration_days) || 60);
    setPlanMaxApps(Number(plan.max_apps) ?? 1);
    setPlanVcpuLimit(Number(plan.vcpu_limit) ?? 1.0);
    setPlanRamMb(Number(plan.ram_mb) || 1024);
    setPlanStorageGb(Number(plan.storage_gb) || 5);
    setPlanMaxDatabases(Number(plan.max_databases) ?? 1);
    setPlanCustomDomains(Number(plan.custom_domains_allowed) ?? 1);
    setPlanFreeSsl(Boolean(plan.has_free_ssl));
    setPlanBackups(Boolean(plan.has_backups));
    setPlanPrioritySupport(Boolean(plan.has_priority_support));
    setPlanIsActive(plan.is_active !== false);
  };

  const handleDeleteServer = async (id: string, name: string) => {
    if (!window.confirm(`Are you sure you want to remove server "${name}" from registry?`)) return;
    try {
      const res = await fetch(`/api/cloud/admin/servers/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${getAuthToken()}` }
      });
      const json = await res.json();
      if (json.success) {
        await fetchAdminData();
      } else {
        alert(json.error || 'Failed to delete server');
      }
    } catch (e: any) {
      alert(e.message);
    }
  };

  const fetchHostingUsers = async (search = userSearch) => {
    setUsersLoading(true);
    try {
      const headers = { Authorization: `Bearer ${getAuthToken()}` };
      const qs = new URLSearchParams({ filter: 'hosting', limit: '200' });
      if (search.trim()) qs.set('search', search.trim());
      const res = await fetch(`/api/cloud/admin/users?${qs.toString()}`, { headers });
      const json = await res.json();
      if (json.success) {
        const list = json.users || [];
        setHostingUsers(list);
        setUserPlanDrafts((prev) => {
          const next = { ...prev };
          for (const u of list) {
            if (!(u.id in next)) next[u.id] = u.subscription?.planId || '';
          }
          return next;
        });
      } else if (json.error) {
        console.warn('Failed to load hosting users:', json.error);
      }
    } catch (err: any) {
      console.warn('Error fetching hosting users:', err.message);
    } finally {
      setUsersLoading(false);
    }
  };

  const fetchAdminData = async () => {
    try {
      const headers = { Authorization: `Bearer ${getAuthToken()}` };
      const [depRes, srvRes, plansRes, usersRes, statusRes] = await Promise.all([
        fetch('/api/cloud/admin/deposits/pending', { headers }).then((r) => r.json()),
        fetch('/api/cloud/admin/servers', { headers }).then((r) => r.json()),
        fetch('/api/cloud/plans').then((r) => r.json()),
        fetch('/api/cloud/admin/users?filter=hosting&limit=200', { headers })
          .then((r) => r.json())
          .catch(() => ({ success: false })),
        fetch('/api/cloud/platform-status')
          .then((r) => r.json())
          .catch(() => null)
      ]);

      if (depRes.success) setPendingDeposits(depRes.deposits || []);
      if (srvRes.success) setServers(srvRes.servers || []);
      if (plansRes.success) setPlans(plansRes.plans || []);
      if (usersRes.success) {
        const list = usersRes.users || [];
        setHostingUsers(list);
        setUserPlanDrafts((prev) => {
          const next = { ...prev };
          for (const u of list) {
            if (!(u.id in next)) next[u.id] = u.subscription?.planId || '';
          }
          return next;
        });
      }
      if (statusRes && statusRes.success) setPlatformStatus(statusRes);
    } catch (err) {
      console.warn('Error fetching admin cloud data:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAdminData();
  }, []);

  const handleApproveDeposit = async (id: string, amount: number, ref: string) => {
    if (!window.confirm(`Are you sure you want to approve this deposit of ${amount.toLocaleString()} RWF (Ref: ${ref})? This will immediately credit the customer's wallet.`)) {
      return;
    }

    try {
      const res = await fetch(`/api/cloud/admin/deposits/${id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getAuthToken()}`
        }
      });
      const json = await res.json();
      if (json.success) {
        alert(json.message);
        await fetchAdminData();
      } else {
        alert(json.error || 'Failed to approve deposit.');
      }
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleRejectDeposit = async (id: string) => {
    const reason = window.prompt('Enter rejection reason for customer:', 'Transaction reference could not be verified in MTN MoMo statements.');
    if (!reason) return;

    try {
      const res = await fetch(`/api/cloud/admin/deposits/${id}/reject`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getAuthToken()}`
        },
        body: JSON.stringify({ reason })
      });
      const json = await res.json();
      if (json.success) {
        alert(json.message);
        await fetchAdminData();
      } else {
        alert(json.error || 'Failed to reject deposit.');
      }
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleAddServerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddingServer(true);

    try {
      const res = await fetch('/api/cloud/admin/servers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getAuthToken()}`
        },
        body: JSON.stringify({
          name: serverName,
          provider: serverProvider,
          publicIp: serverIp,
          coolifyApiUrl: serverCoolifyUrl,
          coolifyApiToken: serverCoolifyToken
        })
      });
      const json = await res.json();
      if (json.success) {
        setShowAddServerModal(false);
        setServerName('');
        setServerIp('');
        setServerCoolifyUrl('');
        setServerCoolifyToken('');
        await fetchAdminData();
      } else {
        alert(json.error || 'Failed to register server.');
      }
    } catch (err: any) {
      alert(err.message);
    } finally {
      setAddingServer(false);
    }
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPlan) return;
    setSavingPlan(true);

    try {
      const res = await fetch(`/api/cloud/admin/plans/${editingPlan.id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getAuthToken()}`
        },
        body: JSON.stringify({
          name: planName,
          description: planDescription,
          priceRwf: planPrice,
          billingCycle: planBillingCycle,
          trialDurationDays: planTrialDays,
          maxApps: planMaxApps,
          vcpuLimit: planVcpuLimit,
          ramMb: planRamMb,
          storageGb: planStorageGb,
          maxDatabases: planMaxDatabases,
          customDomainsAllowed: planCustomDomains,
          hasFreeSsl: planFreeSsl,
          hasBackups: planBackups,
          hasPrioritySupport: planPrioritySupport,
          isActive: planIsActive
        })
      });
      const json = await res.json();
      if (json.success) {
        setEditingPlan(null);
        await fetchAdminData();
      } else {
        alert(json.error || 'Failed to update plan.');
      }
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSavingPlan(false);
    }
  };

  const handleUpdateUserPlan = async (userId: string) => {
    const planId = userPlanDrafts[userId];
    if (!planId) {
      alert('Please select a hosting plan first.');
      return;
    }
    setSavingUserId(userId);
    try {
      const res = await fetch(`/api/cloud/admin/users/${userId}/plan`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getAuthToken()}`
        },
        body: JSON.stringify({ planId, months: 1 })
      });
      const json = await res.json();
      if (json.success) {
        await fetchHostingUsers();
      } else {
        alert(json.error || 'Failed to update hosting plan.');
      }
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSavingUserId(null);
    }
  };

  const handleCancelUserPlan = async (userId: string, name: string) => {
    if (!window.confirm(`Cancel hosting access for ${name}? Existing apps and databases are preserved, but the user will no longer have a plan.`)) {
      return;
    }
    setSavingUserId(userId);
    try {
      const res = await fetch(`/api/cloud/admin/users/${userId}/plan`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${getAuthToken()}` }
      });
      const json = await res.json();
      if (json.success) {
        await fetchHostingUsers();
      } else {
        alert(json.error || 'Failed to cancel hosting plan.');
      }
    } catch (err: any) {
      alert(err.message);
    } finally {
      setSavingUserId(null);
    }
  };

  const handleTestServer = async (serverId: string) => {
    setTestingServerId(serverId);
    try {
      const res = await fetch(`/api/cloud/admin/servers/${serverId}/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getAuthToken()}` }
      });
      const json = await res.json();
      alert(json.message || (json.success ? 'Server connection successful.' : 'Server connection failed.'));
      await fetchAdminData();
    } catch (err: any) {
      alert(err.message);
    } finally {
      setTestingServerId(null);
    }
  };

  const formatPeriodEnd = (value: string | null | undefined) => {
    if (!value) return '—';
    try {
      return new Date(value).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
    } catch {
      return '—';
    }
  };

  const runtimeMode = platformStatus?.runtime?.mode;
  const databaseCaps = platformStatus?.runtime?.database;
  const hostingCaps = platformStatus?.hosting;

  return (
    <AdminLayout>
      <div className="p-4 sm:p-8 max-w-7xl mx-auto w-full space-y-6">
        {/* Cloud Admin Header Banner */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-slate-800">
          <div>
            <div className="flex items-center gap-2">
              <span className="px-2.5 py-0.5 rounded-full bg-blue-500/10 border border-blue-500/30 text-blue-400 text-[10px] font-black uppercase tracking-wider">
                Control Plane & VPS Hub
              </span>
            </div>
            <h1 className="text-2xl font-black text-white mt-1">
              Benix Cloud Administrator Infrastructure
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">
              Manage connected Coolify VPS nodes, review pending MTN MoMo wallet deposits, and adjust hosting tiers.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={fetchAdminData}
              className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 font-bold flex items-center gap-1.5 transition border border-slate-700"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* RUNTIME / HOSTING CAPABILITY BANNER */}
        {platformStatus && (
          <div className="rounded-2xl border border-white/10 bg-white/[0.02] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span
                className={`px-2.5 py-0.5 rounded-full font-bold ${
                  runtimeMode === 'vercel'
                    ? 'bg-black text-white border border-white/20'
                    : 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30'
                }`}
              >
                {runtimeMode === 'vercel' ? 'Vercel Serverless' : 'VPS / Self-Hosted'}
              </span>
              <span className="text-slate-400">
                PostgreSQL:{' '}
                <strong className={databaseCaps?.postgres ? 'text-emerald-400' : 'text-rose-400'}>
                  {databaseCaps?.postgres ? 'Available' : 'Unavailable'}
                </strong>
                {' • '}MySQL/MariaDB:{' '}
                <strong className={databaseCaps?.mysql ? 'text-emerald-400' : 'text-slate-500'}>
                  {databaseCaps?.mysql ? 'Available' : 'Unavailable on Vercel'}
                </strong>
                {' • '}Connected VPS:{' '}
                <strong className={hostingCaps?.connectedServers ? 'text-emerald-400' : 'text-amber-400'}>
                  {hostingCaps?.connectedServers ?? 0}
                </strong>
                {' • '}Vercel hosting:{' '}
                <strong className={hostingCaps?.canHostOnVercel ? 'text-emerald-400' : 'text-slate-500'}>
                  {hostingCaps?.canHostOnVercel ? 'Available' : 'Not configured'}
                </strong>
              </span>
            </div>
            <div className="text-[11px] text-slate-500 max-w-xl">
              {runtimeMode === 'vercel'
                ? 'Vercel hosting is available for GitHub projects when VERCEL_TOKEN is set. Static sites also use the edge proxy, and PostgreSQL schemas live in the platform database. Connect a VPS for MySQL and container-based apps.'
                : 'Customer apps run on Vercel (when VERCEL_TOKEN is set) or connected VPS nodes. PostgreSQL databases are isolated schemas inside the platform database.'}
            </div>
          </div>
        )}

        {/* Tabs */}
        <div className="border-b border-slate-800 flex items-center gap-2 overflow-x-auto">
        <button
          onClick={() => setActiveTab('users')}
          className={`py-3 px-4 text-xs font-bold border-b-2 flex items-center gap-2 ${
            activeTab === 'users' ? 'border-emerald-500 text-white' : 'border-transparent text-slate-400'
          }`}
        >
          <Users className="w-3.5 h-3.5 text-emerald-400" />
          <span>Hosting Users ({hostingUsers.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('deposits')}
          className={`py-3 px-4 text-xs font-bold border-b-2 flex items-center gap-2 ${
            activeTab === 'deposits' ? 'border-amber-500 text-white' : 'border-transparent text-slate-400'
          }`}
        >
          <Clock className="w-3.5 h-3.5 text-amber-400" />
          <span>Pending MoMo Deposits ({pendingDeposits.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('servers')}
          className={`py-3 px-4 text-xs font-bold border-b-2 flex items-center gap-2 ${
            activeTab === 'servers' ? 'border-blue-500 text-white' : 'border-transparent text-slate-400'
          }`}
        >
          <Server className="w-3.5 h-3.5 text-blue-400" />
          <span>Multi-VPS Cluster ({servers.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('plans')}
          className={`py-3 px-4 text-xs font-bold border-b-2 flex items-center gap-2 ${
            activeTab === 'plans' ? 'border-purple-500 text-white' : 'border-transparent text-slate-400'
          }`}
        >
          <Sliders className="w-3.5 h-3.5 text-purple-400" />
          <span>Plan & Trial Configurator</span>
        </button>
      </div>

      <main className="flex-1 p-4 sm:p-8 max-w-7xl mx-auto w-full">
        {/* HOSTING USERS TAB */}
        {activeTab === 'users' && (
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-lg font-bold text-white">Hosting Customers</h3>
                <p className="text-xs text-slate-400">
                  Assign or change plans, extend subscriptions, and cancel hosting access for your customers.
                </p>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  fetchHostingUsers(userSearch);
                }}
                className="flex items-center gap-2"
              >
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    placeholder="Search name, email, or user ID"
                    className="pl-9 pr-3 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-emerald-500 w-64"
                  />
                </div>
                <button
                  type="submit"
                  disabled={usersLoading}
                  className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 font-bold border border-slate-700 disabled:opacity-50"
                >
                  {usersLoading ? 'Searching...' : 'Search'}
                </button>
              </form>
            </div>

            {hostingUsers.length === 0 ? (
              <div className="bg-white/[0.02] border border-white/10 rounded-2xl p-12 text-center text-xs text-slate-500">
                No hosting customers found. Users appear here after they start a trial, subscribe to a plan, or deploy an app.
              </div>
            ) : (
              <div className="space-y-3">
                {hostingUsers.map((u: any) => {
                  const sub = u.subscription;
                  const draft = userPlanDrafts[u.id] ?? '';
                  return (
                    <div key={u.id} className="bg-white/[0.02] border border-white/10 rounded-2xl p-5">
                      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <h4 className="font-bold text-sm text-white">{u.name}</h4>
                            <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/5 border border-white/10 text-slate-400 font-semibold uppercase">
                              {u.role}
                            </span>
                            {sub?.isTrial && (
                              <span className="text-[10px] px-2 py-0.5 rounded-full bg-purple-500/10 border border-purple-500/30 text-purple-400 font-bold uppercase">
                                Trial
                              </span>
                            )}
                            {sub?.status && (
                              <span
                                className={`text-[10px] px-2 py-0.5 rounded-full font-bold uppercase border ${
                                  sub.status === 'active'
                                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                                    : sub.status === 'trialing'
                                      ? 'bg-sky-500/10 border-sky-500/30 text-sky-400'
                                      : 'bg-amber-500/10 border-amber-500/30 text-amber-400'
                                }`}
                              >
                                {sub.status}
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-slate-400 mt-0.5">
                            {u.email} • User ID: <span className="font-mono">{u.id}</span>
                          </div>
                          <div className="text-xs text-slate-400 mt-2">
                            Plan: <strong className="text-white">{sub?.planName || 'No active plan'}</strong>
                            {' • '}Apps: <strong className="text-white">{u.usage?.deployments ?? 0}</strong>
                            {' • '}Databases: <strong className="text-white">{u.usage?.databases ?? 0}</strong>
                            {' • '}Domains: <strong className="text-white">{u.usage?.domains ?? 0}</strong>
                            {' • '}Ends: <strong className="text-white">{formatPeriodEnd(sub?.currentPeriodEnd)}</strong>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <select
                            value={draft}
                            onChange={(e) =>
                              setUserPlanDrafts((prev) => ({ ...prev, [u.id]: e.target.value }))
                            }
                            className="px-3 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-emerald-500"
                          >
                            <option value="">Select plan...</option>
                            {plans.map((p: any) => (
                              <option key={p.id} value={p.id}>
                                {p.name}
                                {Number(p.price_rwf) === 0
                                  ? ' (Free)'
                                  : ` — ${Number(p.price_rwf).toLocaleString()} RWF/mo`}
                              </option>
                            ))}
                          </select>

                          <button
                            type="button"
                            onClick={() => handleUpdateUserPlan(u.id)}
                            disabled={savingUserId === u.id || !draft}
                            className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white flex items-center gap-1.5 disabled:opacity-50"
                          >
                            <Save className="w-3.5 h-3.5" />
                            <span>{savingUserId === u.id ? 'Saving...' : 'Apply Plan'}</span>
                          </button>

                          {sub && (
                            <button
                              type="button"
                              onClick={() => handleCancelUserPlan(u.id, u.name)}
                              disabled={savingUserId === u.id}
                              className="px-3 py-2 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 text-xs font-bold border border-rose-500/20 disabled:opacity-50"
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* PENDING MOMO DEPOSITS TAB */}
        {activeTab === 'deposits' && (
          <div className="space-y-6">
            <div className="bg-amber-500/10 border border-amber-500/20 rounded-2xl p-4 text-xs text-slate-300">
              <strong className="text-amber-300 font-bold block mb-1">
                Strict Admin Verification Required:
              </strong>
              These customers sent money to <strong>0783987223</strong>. Check your MTN Mobile Money SMS statement. Clicking <strong>Approve</strong> will immediately credit the customer's wallet balance.
            </div>

            <div className="bg-white/[0.02] border border-white/10 rounded-2xl overflow-hidden">
              {pendingDeposits.length === 0 ? (
                <div className="p-12 text-center text-xs text-slate-500">
                  🎉 No pending manual deposits awaiting approval. All requests are up to date!
                </div>
              ) : (
                <div className="divide-y divide-white/5">
                  {pendingDeposits.map((dep) => (
                    <div key={dep.id} className="p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-extrabold text-base text-white">
                            {Number(dep.amount).toLocaleString()} RWF
                          </span>
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-400 font-bold uppercase animate-pulse">
                            Pending Review
                          </span>
                        </div>
                        <div className="text-xs text-slate-300 mt-1">
                          User: <strong>{dep.user_name}</strong> ({dep.user_email})
                        </div>
                        <div className="text-xs text-slate-400 mt-0.5 font-mono">
                          Sender Phone: <strong className="text-white">{dep.sender_phone}</strong> • MTN MoMo Ref:{' '}
                          <strong className="text-emerald-400">{dep.transaction_reference}</strong>
                        </div>
                        {dep.proof_image_url && (
                          <div className="mt-3">
                            <button
                              type="button"
                              onClick={() => setViewingProofUrl(dep.proof_image_url)}
                              className="inline-flex items-center gap-2 p-1.5 pr-3 rounded-xl bg-black/40 border border-white/10 hover:border-emerald-500/50 transition-colors text-left"
                            >
                              <img
                                src={dep.proof_image_url}
                                alt="Payment Proof"
                                className="w-12 h-12 rounded-lg object-cover border border-white/10 shrink-0"
                              />
                              <div>
                                <span className="text-xs font-bold text-emerald-400 block">
                                  View Uploaded Screenshot 🔍
                                </span>
                                <span className="text-[10px] text-slate-400">Click to inspect receipt</span>
                              </div>
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          onClick={() => handleApproveDeposit(dep.id, Number(dep.amount), dep.transaction_reference)}
                          className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 font-bold text-xs text-white shadow flex items-center gap-1.5"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Approve & Credit Wallet</span>
                        </button>
                        <button
                          onClick={() => handleRejectDeposit(dep.id)}
                          className="px-3.5 py-2 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 font-bold text-xs flex items-center gap-1.5"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          <span>Reject</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* MULTI-VPS CLUSTER TAB */}
        {activeTab === 'servers' && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-white">Registered VPS Nodes</h3>
                <p className="text-xs text-slate-400">Manage connected Ubuntu VPS servers running Coolify & Docker.</p>
              </div>
              <button
                onClick={() => setShowAddServerModal(true)}
                className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 font-bold text-xs text-white flex items-center gap-2 shadow"
              >
                <Plus className="w-4 h-4" />
                <span>Register VPS Server</span>
              </button>
            </div>

            {servers.length === 0 ? (
              <div className="bg-white/[0.02] border border-white/10 rounded-2xl p-8 text-center space-y-3">
                <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto">
                  <Server className="w-6 h-6" />
                </div>
                <h4 className="font-bold text-base text-white">Cloud-Native Serverless Runtime Active</h4>
                <p className="text-xs text-slate-400 max-w-md mx-auto">
                  Applications and PostgreSQL databases run directly on Benix Cloud's managed high-availability cloud infrastructure. No dummy or local servers needed.
                </p>
                <button
                  onClick={() => setShowAddServerModal(true)}
                  className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs text-white font-semibold inline-flex items-center gap-2"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Connect Real VPS Server</span>
                </button>
              </div>
            ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {servers.map((srv) => (
                <div key={srv.id} className="bg-white/[0.02] border border-white/10 rounded-2xl p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400">
                        <Server className="w-5 h-5" />
                      </div>
                      <div>
                        <h4 className="font-bold text-sm text-white">{srv.name}</h4>
                        <div className="text-[11px] text-slate-400">{srv.region} • IP: {srv.public_ip}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs px-2.5 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 font-semibold">
                        ● {srv.status}
                      </span>
                      <button
                        onClick={() => handleTestServer(srv.id)}
                        disabled={testingServerId === srv.id}
                        className="px-2.5 py-1.5 rounded-lg bg-sky-500/10 hover:bg-sky-500/20 text-sky-400 text-[11px] font-bold flex items-center gap-1.5 disabled:opacity-50"
                        title="Test Coolify connection"
                      >
                        <Wifi className={`w-3 h-3 ${testingServerId === srv.id ? 'animate-pulse' : ''}`} />
                        <span>{testingServerId === srv.id ? 'Testing...' : 'Test'}</span>
                      </button>
                      <button
                        onClick={() => handleDeleteServer(srv.id, srv.name)}
                        className="p-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400"
                        title="Delete Server"
                      >
                        ✕
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-3 pt-2 text-center text-xs">
                    <div className="bg-black/30 p-2.5 rounded-xl border border-white/5">
                      <div className="text-slate-400 text-[10px]">CPU Cores</div>
                      <div className="font-bold text-white text-sm mt-0.5">{srv.cpu_cores} vCPU</div>
                    </div>
                    <div className="bg-black/30 p-2.5 rounded-xl border border-white/5">
                      <div className="text-slate-400 text-[10px]">RAM Capacity</div>
                      <div className="font-bold text-white text-sm mt-0.5">{srv.ram_total_mb / 1024} GB</div>
                    </div>
                    <div className="bg-black/30 p-2.5 rounded-xl border border-white/5">
                      <div className="text-slate-400 text-[10px]">Disk Space</div>
                      <div className="font-bold text-white text-sm mt-0.5">{srv.disk_total_gb} GB</div>
                    </div>
                  </div>

                  <div className="text-[11px] text-slate-400 pt-2 border-t border-white/5 flex items-center justify-between">
                    <span>Active Containers: <strong>{srv.hosted_apps_count || 0}</strong></span>
                    <span>Engine: <strong className="uppercase">{srv.deployment_engine}</strong></span>
                  </div>
                </div>
              ))}
            </div>
            )}
          </div>
        )}

        {/* PLAN & TRIAL CONFIGURATOR TAB */}
        {activeTab === 'plans' && (
          <div className="space-y-6">
            <div>
              <h3 className="text-lg font-bold text-white">Dynamic Hosting Tiers & Free Trial Configurator</h3>
              <p className="text-xs text-slate-400">Adjust the Free Trial duration (e.g. 60 or 90 days), storage limits, and monthly prices.</p>
            </div>

            <div className="bg-white/[0.02] border border-white/10 rounded-2xl overflow-hidden divide-y divide-white/5">
              {plans.map((p) => (
                <div key={p.id} className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h4 className="font-bold text-sm text-white">{p.name}</h4>
                      {p.is_trial && (
                        <span className="text-[10px] px-2.5 py-0.5 rounded-full bg-purple-500/10 border border-purple-500/30 text-purple-400 font-bold uppercase">
                          Free Trial Tier
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-400 mt-1">
                      Price: <strong className="text-white">{p.price_rwf === 0 ? 'FREE' : `${p.price_rwf.toLocaleString()} RWF/mo`}</strong> • Storage: <strong className="text-white">{p.storage_gb} GB</strong> • Max DBs: <strong className="text-white">{p.max_databases === -1 ? 'Unlimited' : p.max_databases}</strong> • Addon Domains: <strong className="text-white">{p.custom_domains_allowed === -1 ? 'Unlimited' : (p.custom_domains_allowed ?? 1)}</strong>
                    </div>
                    {p.is_trial && (
                      <div className="text-xs text-purple-300 mt-0.5">
                        Trial Duration: <strong>{p.trial_duration_days} Days</strong>
                      </div>
                    )}
                  </div>

                  <button
                    onClick={() => handleOpenEditPlan(p)}
                    className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs font-semibold text-slate-300 flex items-center gap-1.5 shrink-0"
                  >
                    <Edit2 className="w-3.5 h-3.5 text-blue-400" />
                    <span>Edit Tier</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>

      {/* ADD SERVER MODAL */}
      {showAddServerModal && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 backdrop-blur-sm">
          <div className="bg-[#121620] border border-white/10 rounded-2xl p-6 max-w-lg w-full shadow-2xl">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-bold text-base text-white">Register VPS Server</h3>
              <button onClick={() => setShowAddServerModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <form onSubmit={handleAddServerSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">Server Name</label>
                <input
                  type="text"
                  required
                  value={serverName}
                  onChange={(e) => setServerName(e.target.value)}
                  placeholder="e.g. VPS Node 2 (Frankfurt)"
                  className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-sm text-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Public IP Address</label>
                  <input
                    type="text"
                    required
                    value={serverIp}
                    onChange={(e) => setServerIp(e.target.value)}
                    placeholder="194.xxx.xxx.xxx"
                    className="w-full px-3.5 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Provider</label>
                  <input
                    type="text"
                    value={serverProvider}
                    onChange={(e) => setServerProvider(e.target.value)}
                    className="w-full px-3.5 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">Coolify API URL</label>
                <input
                  type="url"
                  value={serverCoolifyUrl}
                  onChange={(e) => setServerCoolifyUrl(e.target.value)}
                  placeholder="http://194.xxx.xxx.xxx:8000"
                  className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-sm text-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">Coolify API Bearer Token</label>
                <input
                  type="password"
                  value={serverCoolifyToken}
                  onChange={(e) => setServerCoolifyToken(e.target.value)}
                  placeholder="Bearer token from Coolify security settings"
                  className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-sm text-white focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowAddServerModal(false)}
                  className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs font-semibold text-slate-400"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={addingServer}
                  className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 font-bold text-xs text-white disabled:opacity-50"
                >
                  {addingServer ? 'Registering...' : 'Register Server'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* EDIT PLAN MODAL WITH COMPLETE ATTRIBUTES */}
      {editingPlan && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 backdrop-blur-sm overflow-y-auto">
          <div className="bg-[#121620] border border-white/10 rounded-2xl p-6 max-w-2xl w-full shadow-2xl my-8">
            <div className="flex items-center justify-between pb-3 border-b border-white/10 mb-4">
              <div>
                <h3 className="font-bold text-base text-white">Edit Plan: {editingPlan.name}</h3>
                <p className="text-xs text-slate-400">Configure pricing, quotas, hardware allocations, and feature flags.</p>
              </div>
              <button onClick={() => setEditingPlan(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <form onSubmit={handleSavePlan} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Plan Display Name</label>
                  <input
                    type="text"
                    required
                    value={planName}
                    onChange={(e) => setPlanName(e.target.value)}
                    className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-purple-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Price (RWF)</label>
                  <input
                    type="number"
                    required
                    value={planPrice}
                    onChange={(e) => setPlanPrice(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-purple-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">Plan Description</label>
                <textarea
                  rows={2}
                  value={planDescription}
                  onChange={(e) => setPlanDescription(e.target.value)}
                  className="w-full px-3.5 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:border-purple-500 resize-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Billing Cycle</label>
                  <select
                    value={planBillingCycle}
                    onChange={(e) => setPlanBillingCycle(e.target.value)}
                    className="w-full px-3 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none"
                  >
                    <option value="monthly">Monthly</option>
                    <option value="yearly">Yearly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="trial">Trial</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Trial Days (If Trial)</label>
                  <input
                    type="number"
                    value={planTrialDays}
                    onChange={(e) => setPlanTrialDays(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Max Apps (-1 = Unlimited)</label>
                  <input
                    type="number"
                    value={planMaxApps}
                    onChange={(e) => setPlanMaxApps(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">vCPU Limit</label>
                  <input
                    type="number"
                    step="0.1"
                    value={planVcpuLimit}
                    onChange={(e) => setPlanVcpuLimit(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">RAM (MB)</label>
                  <input
                    type="number"
                    value={planRamMb}
                    onChange={(e) => setPlanRamMb(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Storage (GB)</label>
                  <input
                    type="number"
                    value={planStorageGb}
                    onChange={(e) => setPlanStorageGb(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Max DBs (-1 = Unltd)</label>
                  <input
                    type="number"
                    value={planMaxDatabases}
                    onChange={(e) => setPlanMaxDatabases(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">Custom Domains (-1 = Unltd)</label>
                  <input
                    type="number"
                    value={planCustomDomains}
                    onChange={(e) => setPlanCustomDomains(Number(e.target.value))}
                    className="w-full px-3.5 py-2.5 bg-black/40 border border-white/10 rounded-xl text-xs text-white focus:outline-none"
                  />
                </div>

                <div className="flex flex-col justify-end space-y-2 pt-1">
                  <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={planFreeSsl}
                      onChange={(e) => setPlanFreeSsl(e.target.checked)}
                      className="rounded accent-purple-500"
                    />
                    <span>Include Free Let's Encrypt SSL</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={planBackups}
                      onChange={(e) => setPlanBackups(e.target.checked)}
                      className="rounded accent-purple-500"
                    />
                    <span>Automated Daily Backups</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={planPrioritySupport}
                      onChange={(e) => setPlanPrioritySupport(e.target.checked)}
                      className="rounded accent-purple-500"
                    />
                    <span>Priority 24/7 SLA Support</span>
                  </label>
                </div>
              </div>

              <div className="pt-2 flex items-center justify-between border-t border-white/10">
                <label className="flex items-center gap-2 cursor-pointer text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={planIsActive}
                    onChange={(e) => setPlanIsActive(e.target.checked)}
                    className="rounded accent-purple-500"
                  />
                  <span>Active & Published in Pricing Catalog</span>
                </label>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingPlan(null)}
                    className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-xs font-semibold text-slate-400"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingPlan}
                    className="px-5 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 font-bold text-xs text-white disabled:opacity-50"
                  >
                    {savingPlan ? 'Saving...' : 'Save All Plan Changes'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* PROOF SCREENSHOT LIGHTBOX MODAL */}
      {viewingProofUrl && (
        <div
          onClick={() => setViewingProofUrl(null)}
          className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-4 backdrop-blur-md cursor-pointer"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-[#121620] border border-white/10 rounded-2xl p-4 max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl cursor-default"
          >
            <div className="flex items-center justify-between pb-3 border-b border-white/5 mb-3">
              <h4 className="font-bold text-sm text-white">Payment Proof Screenshot</h4>
              <button
                onClick={() => setViewingProofUrl(null)}
                className="text-slate-400 hover:text-white px-2 py-1 rounded-lg"
              >
                ✕ Close
              </button>
            </div>
            <div className="flex-1 overflow-auto flex items-center justify-center bg-black/60 rounded-xl p-2">
              <img
                src={viewingProofUrl}
                alt="Uploaded Payment Receipt"
                className="max-h-[75vh] w-auto object-contain rounded-lg"
              />
            </div>
          </div>
        </div>
      )}
      </div>
    </AdminLayout>
  );
};
