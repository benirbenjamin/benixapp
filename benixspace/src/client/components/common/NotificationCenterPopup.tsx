import React, { useEffect, useRef, useState } from 'react';
import { Bell, X, ExternalLink } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { getAuthToken } from '../../services/api';
import { SmartAdSlot } from '../ads/SmartAdSlot';

interface CenterNotification {
  id: string;
  title: string;
  message: string;
  action_url?: string | null;
  auto_close?: boolean;
  auto_close_seconds?: number;
  expires_at?: string | null;
  show_frequency_per_day?: number;
}

function getVisitorId(): string {
  try {
    let id = localStorage.getItem('benix_visitor_id');
    if (!id) {
      id = 'guest_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      localStorage.setItem('benix_visitor_id', id);
    }
    return id;
  } catch {
    return 'guest_fallback';
  }
}

export const NotificationCenterPopup: React.FC = () => {
  const { token } = useAuth();
  const [notification, setNotification] = useState<CenterNotification | null>(null);
  const [visible, setVisible] = useState(false);
  const [autoCountdown, setAutoCountdown] = useState<number | null>(null);
  const countdownTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const closePopup = () => {
    setVisible(false);
    setAutoCountdown(null);
    if (countdownTimer.current) {
      clearInterval(countdownTimer.current);
      countdownTimer.current = null;
    }
  };

  const dismissForever = async () => {
    if (!notification) {
      closePopup();
      return;
    }
    try {
      const authToken = token || getAuthToken();
      await fetch(`/api/notifications/center/${encodeURIComponent(notification.id)}/dismiss`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
        },
        body: JSON.stringify({
          visitor_id: getVisitorId(),
          timezone: (() => {
            try {
              return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
            } catch {
              return '';
            }
          })()
        })
      });
    } catch {
      // still close locally
    }
    closePopup();
    setNotification(null);
  };

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const checkForNotification = async () => {
      try {
        const authToken = token || getAuthToken();
        const tz = (() => {
          try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
          } catch {
            return '';
          }
        })();
        const visitorId = getVisitorId();
        const res = await fetch(
          `/api/notifications/center/active?visitor_id=${encodeURIComponent(visitorId)}&timezone=${encodeURIComponent(tz)}&locale=${encodeURIComponent(navigator.language || '')}`,
          {
            headers: authToken ? { Authorization: `Bearer ${authToken}` } : {}
          }
        );
        const data = await res.json();
        if (cancelled) return;
        if (data?.notification) {
          setNotification(data.notification);
          setVisible(true);
        }
        const delaySec = Math.max(30, Math.min(3600, Number(data?.next_check_seconds) || 300));
        timer = setTimeout(checkForNotification, delaySec * 1000);
      } catch {
        if (!cancelled) timer = setTimeout(checkForNotification, 300000);
      }
    };

    checkForNotification();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [token]);

  // Auto-close countdown when admin enabled it
  useEffect(() => {
    if (!visible || !notification?.auto_close) {
      setAutoCountdown(null);
      if (countdownTimer.current) {
        clearInterval(countdownTimer.current);
        countdownTimer.current = null;
      }
      return;
    }
    const seconds = Math.max(1, Number(notification.auto_close_seconds) || 8);
    setAutoCountdown(seconds);
    let remaining = seconds;
    countdownTimer.current = setInterval(() => {
      remaining -= 1;
      setAutoCountdown(remaining > 0 ? remaining : 0);
      if (remaining <= 0) {
        closePopup();
      }
    }, 1000);
    return () => {
      if (countdownTimer.current) {
        clearInterval(countdownTimer.current);
        countdownTimer.current = null;
      }
    };
  }, [visible, notification?.id, notification?.auto_close, notification?.auto_close_seconds]);

  // Allow the same notification to surface again later if scheduled
  useEffect(() => {
    if (!visible && notification) {
      setNotification(null);
    }
  }, [visible, notification]);

  if (!visible || !notification) return null;

  return (
    <div className="fixed inset-0 z-[200] bg-black/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
      <div className="w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-3xl bg-[#0F141F] border border-blue-500/40 shadow-2xl animate-in zoom-in-95 my-auto">
        <div className="p-4 border-b border-slate-800 flex items-start justify-between gap-3 bg-gradient-to-r from-blue-950/40 to-transparent">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-2xl bg-blue-500/20 border border-blue-500/40 flex items-center justify-center text-blue-300 shrink-0">
              <Bell className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-black text-white leading-snug">{notification.title}</h3>
              {autoCountdown !== null && (
                <span className="text-[10px] text-slate-400 font-semibold">Auto-closing in {autoCountdown}s</span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={closePopup}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
            aria-label="Close notification"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <p className="text-sm text-slate-200 leading-relaxed whitespace-pre-line">{notification.message}</p>

          {notification.action_url && (
            <a
              href={notification.action_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition"
            >
              <span>Open Link</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          )}

          <div className="rounded-xl overflow-hidden border border-slate-800 bg-[#0B0F18] p-1.5 max-h-[84px] flex items-center justify-center">
            <SmartAdSlot format="auto" minHeight={50} maxHeight={80} label="Sponsored" />
          </div>

          <div className="flex flex-col sm:flex-row gap-2 pt-1">
            <button
              type="button"
              onClick={closePopup}
              className="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs transition"
            >
              OK
            </button>
            <button
              type="button"
              onClick={dismissForever}
              className="flex-1 py-2.5 rounded-xl bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/40 text-rose-300 font-bold text-xs transition"
            >
              Don't show again
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
