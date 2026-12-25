import React, { useEffect, useState } from 'react';
import {
  Bell,
  RefreshCw,
  Trash2,
  Eye,
  CheckCircle2,
  XCircle,
  Send,
  Users,
  Clock,
  MapPin,
  X
} from 'lucide-react';
import { getAuthToken } from '../../services/api';

interface CenterNotificationItem {
  id: string;
  title: string;
  message: string;
  action_url?: string | null;
  target_type: 'all' | 'selected';
  target_user_ids?: string[];
  is_active: boolean;
  is_currently_active?: boolean;
  start_at?: string;
  expires_at?: string | null;
  auto_close?: boolean;
  auto_close_seconds?: number;
  show_frequency_per_day?: number;
  total_views?: number;
  unique_viewers?: number;
  logged_in_views?: number;
  guest_views?: number;
  dismissals?: number;
  created_at: string;
}

interface AdminUserLite {
  id: string;
  name?: string;
  email?: string;
  channel_name?: string;
}

export const AdminNotificationCenter: React.FC = () => {
  const [notifications, setNotifications] = useState<CenterNotificationItem[]>([]);
  const [users, setUsers] = useState<AdminUserLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [actionUrl, setActionUrl] = useState('');
  const [targetType, setTargetType] = useState<'all' | 'selected'>('all');
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
  const [userSearch, setUserSearch] = useState('');
  const [durationHours, setDurationHours] = useState(24);
  const [autoClose, setAutoClose] = useState(false);
  const [autoCloseSeconds, setAutoCloseSeconds] = useState(8);
  const [frequencyPerDay, setFrequencyPerDay] = useState(3);

  const [analytics, setAnalytics] = useState<any | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);

  const authHeaders = () => {
    const token = getAuthToken();
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  };

  const loadNotifications = async () => {
    try {
      setLoading(true);
      const res = await fetch('/api/admin/notifications/center', { headers: authHeaders() });
      const data = await res.json();
      setNotifications(Array.isArray(data.notifications) ? data.notifications : []);
    } catch (err: any) {
      setMsg({ type: 'error', text: err?.message || 'Could not load notifications.' });
    } finally {
      setLoading(false);
    }
  };

  const loadUsers = async () => {
    try {
      const res = await fetch('/api/admin/users', { headers: authHeaders() });
      const data = await res.json();
      const list = Array.isArray(data?.users) ? data.users : Array.isArray(data) ? data : [];
      setUsers(list);
    } catch {}
  };

  useEffect(() => {
    loadNotifications();
    loadUsers();
  }, []);

  const handleCreate = async () => {
    if (!title.trim() || !message.trim()) {
      setMsg({ type: 'error', text: 'Title and message are required.' });
      return;
    }
    if (targetType === 'selected' && selectedUserIds.length === 0) {
      setMsg({ type: 'error', text: 'Select at least one user for a targeted notification.' });
      return;
    }
    setSending(true);
    setMsg(null);
    try {
      const res = await fetch('/api/admin/notifications/center', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          title: title.trim(),
          message: message.trim(),
          action_url: actionUrl.trim() || null,
          target_type: targetType,
          target_user_ids: targetType === 'selected' ? selectedUserIds : [],
          duration_hours: Number(durationHours) || 24,
          auto_close: autoClose,
          auto_close_seconds: Number(autoCloseSeconds) || 8,
          show_frequency_per_day: Number(frequencyPerDay) || 3
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create notification.');
      setTitle('');
      setMessage('');
      setActionUrl('');
      setSelectedUserIds([]);
      setTargetType('all');
      setMsg({ type: 'success', text: 'Notification center campaign published. It will pop up for selected users.' });
      await loadNotifications();
    } catch (err: any) {
      setMsg({ type: 'error', text: err?.message || 'Failed to create notification.' });
    } finally {
      setSending(false);
    }
  };

  const handleToggle = async (item: CenterNotificationItem) => {
    try {
      const res = await fetch(`/api/admin/notifications/center/${item.id}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ is_active: !item.is_active })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Update failed.');
      await loadNotifications();
    } catch (err: any) {
      setMsg({ type: 'error', text: err?.message || 'Update failed.' });
    }
  };

  const handleDelete = async (item: CenterNotificationItem) => {
    if (!window.confirm(`Delete notification "${item.title}" and its analytics?`)) return;
    try {
      const res = await fetch(`/api/admin/notifications/center/${item.id}`, {
        method: 'DELETE',
        headers: authHeaders()
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Delete failed.');
      await loadNotifications();
    } catch (err: any) {
      setMsg({ type: 'error', text: err?.message || 'Delete failed.' });
    }
  };

  const openAnalytics = async (item: CenterNotificationItem) => {
    try {
      setAnalyticsLoading(true);
      setAnalytics({ loading: true, notification: item });
      const res = await fetch(`/api/admin/notifications/center/${item.id}/analytics`, { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Could not load analytics.');
      setAnalytics(data);
    } catch (err: any) {
      setMsg({ type: 'error', text: err?.message || 'Could not load analytics.' });
      setAnalytics(null);
    } finally {
      setAnalyticsLoading(false);
    }
  };

  const toggleUserSelection = (id: string) => {
    setSelectedUserIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const filteredUsers = users.filter((u) => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return true;
    return `${u.name || ''} ${u.email || ''} ${u.channel_name || ''}`.toLowerCase().includes(q);
  });

  return (
    <div className="space-y-6">
      {msg && (
        <div className={`p-3 rounded-xl border text-xs font-bold flex items-center justify-between ${
          msg.type === 'success'
            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
            : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
        }`}>
          <span>{msg.text}</span>
          <button type="button" onClick={() => setMsg(null)} className="text-slate-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Create Notification */}
      <div className="p-6 rounded-3xl bg-[#131926] border border-slate-800 shadow-xl space-y-4">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Bell className="w-5 h-5 text-blue-400" />
            <div>
              <h3 className="text-sm font-black text-white">Create Notification Center Campaign</h3>
              <p className="text-[11px] text-slate-400">Shows as a popup with a bottom ad. Users see it on app open and up to 3 random times/day while active.</p>
            </div>
          </div>
          <button
            type="button"
            onClick={loadNotifications}
            className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label className="text-[11px] font-bold text-slate-400 uppercase">Title *</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. New Creator Payout Rates"
              className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-[11px] font-bold text-slate-400 uppercase">Action Link (Optional)</label>
            <input
              type="text"
              value={actionUrl}
              onChange={(e) => setActionUrl(e.target.value)}
              placeholder="/dashboard or https://..."
              className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="text-[11px] font-bold text-slate-400 uppercase">Message *</label>
          <textarea
            rows={3}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Write the notification shown to users..."
            className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="space-y-1.5">
            <label className="text-[11px] font-bold text-slate-400 uppercase">Audience</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setTargetType('all')}
                className={`p-2.5 rounded-xl border text-xs font-bold ${
                  targetType === 'all' ? 'bg-blue-600/20 border-blue-500 text-blue-200' : 'bg-slate-900 border-slate-700 text-slate-400'
                }`}
              >
                All Users
              </button>
              <button
                type="button"
                onClick={() => setTargetType('selected')}
                className={`p-2.5 rounded-xl border text-xs font-bold ${
                  targetType === 'selected' ? 'bg-blue-600/20 border-blue-500 text-blue-200' : 'bg-slate-900 border-slate-700 text-slate-400'
                }`}
              >
                Specific Users
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-[11px] font-bold text-slate-400 uppercase">Active Duration (Hours)</label>
            <input
              type="number"
              min="1"
              value={durationHours}
              onChange={(e) => setDurationHours(Number(e.target.value) || 24)}
              className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[11px] font-bold text-slate-400 uppercase">Popups Per Day</label>
            <input
              type="number"
              min="1"
              max="20"
              value={frequencyPerDay}
              onChange={(e) => setFrequencyPerDay(Number(e.target.value) || 3)}
              className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[11px] font-bold text-slate-400 uppercase">Auto Close</label>
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-2 text-xs text-slate-300 font-bold">
                <input
                  type="checkbox"
                  checked={autoClose}
                  onChange={(e) => setAutoClose(e.target.checked)}
                />
                Enabled
              </label>
              <input
                type="number"
                min="1"
                max="600"
                disabled={!autoClose}
                value={autoCloseSeconds}
                onChange={(e) => setAutoCloseSeconds(Number(e.target.value) || 8)}
                className="w-20 px-2 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white text-xs disabled:opacity-40"
                title="Auto close seconds"
              />
              <span className="text-[10px] text-slate-500">sec</span>
            </div>
          </div>
        </div>

        {targetType === 'selected' && (
          <div className="p-4 rounded-2xl bg-slate-950/60 border border-slate-800 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[11px] font-bold text-slate-400 uppercase flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5" /> Select Users ({selectedUserIds.length} selected)
              </label>
              <input
                type="text"
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="Search users..."
                className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white text-[11px]"
              />
            </div>
            <div className="max-h-48 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-2">
              {filteredUsers.slice(0, 100).map((u) => {
                const sel = selectedUserIds.includes(u.id);
                return (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => toggleUserSelection(u.id)}
                    className={`text-left p-2.5 rounded-xl border text-xs transition ${
                      sel ? 'bg-blue-600/20 border-blue-500 text-blue-200' : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    <div className="font-bold truncate">{u.channel_name || u.name || 'User'}</div>
                    <div className="text-[10px] text-slate-500 truncate">{u.email || u.id}</div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={handleCreate}
          disabled={sending}
          className="w-full sm:w-auto px-6 py-3 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-black text-xs flex items-center justify-center gap-2 disabled:opacity-50 transition"
        >
          {sending ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          {sending ? 'Publishing...' : 'Publish Notification'}
        </button>
      </div>

      {/* Existing Notifications */}
      <div className="p-6 rounded-3xl bg-[#131926] border border-slate-800 shadow-xl space-y-4">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <h3 className="text-sm font-black text-white flex items-center gap-2">
            <Bell className="w-4 h-4 text-emerald-400" /> Notification Center Campaigns ({notifications.length})
          </h3>
        </div>

        {loading ? (
          <div className="p-8 text-center text-slate-400 text-xs flex items-center justify-center gap-2">
            <RefreshCw className="w-4 h-4 animate-spin" /> Loading...
          </div>
        ) : notifications.length === 0 ? (
          <div className="p-8 text-center text-slate-500 text-xs">No notification center campaigns yet.</div>
        ) : (
          <div className="space-y-3">
            {notifications.map((n) => (
              <div key={n.id} className="p-4 rounded-2xl bg-slate-950/60 border border-slate-800 space-y-3">
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-white text-sm">{n.title}</span>
                      {n.is_currently_active ? (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] font-black uppercase">
                          Active
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-slate-400 text-[10px] font-black uppercase">
                          Inactive / Expired
                        </span>
                      )}
                      <span className="px-2 py-0.5 rounded-full bg-blue-500/10 border border-blue-500/30 text-blue-300 text-[10px] font-bold">
                        {n.target_type === 'selected' ? `${(n.target_user_ids || []).length} selected user(s)` : 'All users'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 whitespace-pre-line">{n.message}</p>
                    <div className="flex flex-wrap gap-3 text-[10px] text-slate-500 pt-1">
                      <span className="flex items-center gap-1"><Clock className="w-3 h-3" /> Expires: {n.expires_at ? new Date(n.expires_at).toLocaleString() : 'Never'}</span>
                      <span>Popups/day: {n.show_frequency_per_day || 3}</span>
                      <span>Auto close: {n.auto_close ? `${n.auto_close_seconds || 8}s` : 'Off'}</span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => openAnalytics(n)}
                      className="px-3 py-2 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 border border-blue-500/30 text-blue-300 text-xs font-bold flex items-center gap-1.5"
                    >
                      <Eye className="w-3.5 h-3.5" /> Analytics ({n.total_views || 0})
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggle(n)}
                      className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold"
                    >
                      {n.is_active ? 'Pause' : 'Activate'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(n)}
                      className="p-2 rounded-xl bg-rose-600/20 hover:bg-rose-600/30 text-rose-300"
                      title="Delete"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[10px]">
                  <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
                    <span className="text-slate-500 block">Total Views</span>
                    <strong className="text-white text-sm">{n.total_views || 0}</strong>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
                    <span className="text-slate-500 block">Unique Viewers</span>
                    <strong className="text-white text-sm">{n.unique_viewers || 0}</strong>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
                    <span className="text-slate-500 block">Logged-in</span>
                    <strong className="text-emerald-400 text-sm">{n.logged_in_views || 0}</strong>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
                    <span className="text-slate-500 block">Guest Views</span>
                    <strong className="text-amber-400 text-sm">{n.guest_views || 0}</strong>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
                    <span className="text-slate-500 block">Don't Show Again</span>
                    <strong className="text-rose-300 text-sm">{n.dismissals || 0}</strong>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Analytics Modal */}
      {analytics && (
        <div className="fixed inset-0 z-[210] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-4xl max-h-[88vh] overflow-y-auto rounded-3xl bg-[#0F141F] border border-slate-800 p-6 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-black text-white flex items-center gap-2">
                  <Bell className="w-4 h-4 text-blue-400" /> {analytics.notification?.title || 'Notification'} — Viewer Analytics
                </h3>
                <p className="text-[11px] text-slate-400">Who saw this notification, when, and from where.</p>
              </div>
              <button type="button" onClick={() => setAnalytics(null)} className="p-1.5 rounded-lg text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            {analyticsLoading || analytics.loading ? (
              <div className="p-10 text-center text-slate-400 text-xs flex items-center justify-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin" /> Loading analytics...
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                  <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800">
                    <span className="text-[10px] text-slate-500 uppercase font-bold block">Total Views</span>
                    <strong className="text-xl text-white">{analytics.summary?.total_views || 0}</strong>
                  </div>
                  <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800">
                    <span className="text-[10px] text-slate-500 uppercase font-bold block">Unique Viewers</span>
                    <strong className="text-xl text-white">{analytics.summary?.unique_viewers || 0}</strong>
                  </div>
                  <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800">
                    <span className="text-[10px] text-slate-500 uppercase font-bold block">Logged-in</span>
                    <strong className="text-xl text-emerald-400">{analytics.summary?.logged_in_views || 0}</strong>
                  </div>
                  <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800">
                    <span className="text-[10px] text-slate-500 uppercase font-bold block">Guest</span>
                    <strong className="text-xl text-amber-400">{analytics.summary?.guest_views || 0}</strong>
                  </div>
                  <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800">
                    <span className="text-[10px] text-slate-500 uppercase font-bold block">"Don't show again"</span>
                    <strong className="text-xl text-rose-300">{analytics.summary?.dismissals || 0}</strong>
                  </div>
                </div>

                <div className="rounded-2xl border border-slate-800 overflow-hidden">
                  <div className="overflow-x-auto max-h-96 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-950/80 text-slate-400 sticky top-0">
                        <tr>
                          <th className="p-3">Viewer</th>
                          <th className="p-3">Account</th>
                          <th className="p-3">Viewed At</th>
                          <th className="p-3">Location</th>
                          <th className="p-3">IP</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60">
                        {(analytics.views || []).map((v: any) => (
                          <tr key={v.id} className="hover:bg-slate-900/60">
                            <td className="p-3">
                              {v.is_authenticated ? (
                                <div>
                                  <div className="font-bold text-white">{v.name || 'Member'}</div>
                                  <div className="text-[10px] text-slate-500">{v.email || v.user_id}</div>
                                </div>
                              ) : (
                                <div>
                                  <div className="font-bold text-amber-300">Guest (not logged in)</div>
                                  <div className="text-[10px] text-slate-500">{v.visitor_id || 'anonymous'}</div>
                                </div>
                              )}
                            </td>
                            <td className="p-3">
                              {v.is_authenticated ? (
                                <span className="inline-flex items-center gap-1 text-emerald-400 text-[10px] font-bold">
                                  <CheckCircle2 className="w-3 h-3" /> Signed in
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-amber-400 text-[10px] font-bold">
                                  <XCircle className="w-3 h-3" /> Guest
                                </span>
                              )}
                            </td>
                            <td className="p-3 text-slate-300 whitespace-nowrap">
                              {v.viewed_at ? new Date(v.viewed_at).toLocaleString() : '—'}
                            </td>
                            <td className="p-3 text-slate-300">
                              <span className="inline-flex items-center gap-1"><MapPin className="w-3 h-3 text-slate-500" /> {v.location || 'Unknown'}</span>
                            </td>
                            <td className="p-3 font-mono text-[10px] text-slate-500">{v.ip_address || '—'}</td>
                          </tr>
                        ))}
                        {(!analytics.views || analytics.views.length === 0) && (
                          <tr>
                            <td colSpan={5} className="p-8 text-center text-slate-500 text-xs">
                              No views recorded yet.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
