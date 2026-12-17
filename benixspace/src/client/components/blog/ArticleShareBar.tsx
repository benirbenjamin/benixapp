import React, { useMemo, useState } from 'react';
import { Share2, Link2, Check, MessageCircle, Send, Mail, Smartphone, Gift } from 'lucide-react';
import { FacebookIcon, TwitterIcon } from '../common/SocialIcons';
import { trackArticleShare } from '../../services/api';

const LinkedInIcon: React.FC<{ className?: string }> = ({ className = 'w-3.5 h-3.5' }) => (
  <svg className={className} fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M20.45 20.45h-3.56v-5.57c0-1.33-.03-3.04-1.85-3.04-1.86 0-2.14 1.45-2.14 2.94v5.67H9.34V9h3.42v1.56h.05c.48-.9 1.64-1.85 3.37-1.85 3.6 0 4.27 2.37 4.27 5.46v6.28zM5.34 7.43a2.06 2.06 0 1 1 0-4.13 2.06 2.06 0 0 1 0 4.13zM7.12 20.45H3.55V9h3.57v11.45zM22.22 0H1.77C.79 0 0 .77 0 1.72v20.56C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.72V1.72C24 .77 23.2 0 22.22 0z" />
  </svg>
);

interface ArticleShareBarProps {
  articleId: number | string;
  title: string;
  slug: string;
  summary?: string;
  shareReward?: number;
}

export const ArticleShareBar: React.FC<ArticleShareBarProps> = ({
  articleId,
  title,
  slug,
  summary,
  shareReward
}) => {
  const [copied, setCopied] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');

  const shareUrl = useMemo(() => {
    if (typeof window === 'undefined') return `/blog/${slug}`;
    return `${window.location.origin}/blog/${slug}`;
  }, [slug]);

  const shareText = summary ? `${title} — ${summary}` : title;

  const flash = (msg: string) => {
    setStatusMsg(msg);
    setTimeout(() => setStatusMsg(''), 3500);
  };

  const rewardHint = async (platform: string) => {
    try {
      const res = await trackArticleShare(articleId, platform);
      if (res?.credited && Number(res?.amount || 0) > 0) {
        flash(`🎉 Share & Earn: ${res.amount} RWF credited to your wallet!`);
      }
    } catch {}
  };

  const openShare = (platform: string, url: string) => {
    rewardHint(platform);
    window.open(url, '_blank', 'noopener,noreferrer,width=640,height=640');
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      flash('Link copied to clipboard!');
      await rewardHint('copy');
      setTimeout(() => setCopied(false), 2200);
    } catch {
      flash('Could not copy link. Please copy it manually.');
    }
  };

  const handleNativeShare = async () => {
    if (typeof navigator !== 'undefined' && (navigator as any).share) {
      try {
        await (navigator as any).share({ title, text: shareText, url: shareUrl });
        await rewardHint('apps');
        return;
      } catch {}
    }
    // Fallback: copy link when native app share is unavailable
    await handleCopy();
  };

  const encodedUrl = encodeURIComponent(shareUrl);
  const encodedText = encodeURIComponent(shareText);

  const socials = [
    {
      key: 'whatsapp',
      label: 'WhatsApp',
      color: 'bg-emerald-500 hover:bg-emerald-400 text-white',
      icon: <MessageCircle className="w-3.5 h-3.5" />,
      url: `https://wa.me/?text=${encodeURIComponent(`${shareText} ${shareUrl}`)}`
    },
    {
      key: 'facebook',
      label: 'Facebook',
      color: 'bg-blue-600 hover:bg-blue-500 text-white',
      icon: <FacebookIcon className="w-3.5 h-3.5" />,
      url: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`
    },
    {
      key: 'x',
      label: 'X',
      color: 'bg-slate-900 hover:bg-slate-700 text-white',
      icon: <TwitterIcon className="w-3.5 h-3.5" />,
      url: `https://twitter.com/intent/tweet?text=${encodedText}&url=${encodedUrl}`
    },
    {
      key: 'telegram',
      label: 'Telegram',
      color: 'bg-sky-500 hover:bg-sky-400 text-white',
      icon: <Send className="w-3.5 h-3.5" />,
      url: `https://t.me/share/url?url=${encodedUrl}&text=${encodedText}`
    },
    {
      key: 'linkedin',
      label: 'LinkedIn',
      color: 'bg-sky-700 hover:bg-sky-600 text-white',
      icon: <LinkedInIcon className="w-3.5 h-3.5" />,
      url: `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}`
    },
    {
      key: 'email',
      label: 'Email',
      color: 'bg-amber-500 hover:bg-amber-400 text-slate-950',
      icon: <Mail className="w-3.5 h-3.5" />,
      url: `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(`${shareText} ${shareUrl}`)}`
    }
  ];

  return (
    <div className="rounded-3xl border border-slate-200 bg-gradient-to-br from-slate-50 to-sky-50/60 p-5 sm:p-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="w-9 h-9 rounded-xl bg-sky-600 text-white flex items-center justify-center shadow-md">
            <Share2 className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5">
              Share &amp; Earn
              <Gift className="w-3.5 h-3.5 text-emerald-600" />
            </h3>
            <p className="text-[11px] text-slate-500">
              Share this article on social media or any app.
              {shareReward && shareReward > 0 ? ` Earn ${shareReward} RWF per platform per day when signed in.` : ''}
            </p>
          </div>
        </div>
        {statusMsg && (
          <span className="text-[11px] font-bold text-emerald-700 bg-emerald-100 border border-emerald-200 px-3 py-1.5 rounded-full">
            {statusMsg}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {socials.map((s) => (
          <button
            key={s.key}
            type="button"
            onClick={() => openShare(s.key, s.url)}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-[11px] font-extrabold transition-all active:scale-95 shadow-sm ${s.color}`}
            title={`Share on ${s.label}`}
          >
            {s.icon}
            <span>{s.label}</span>
          </button>
        ))}

        <button
          type="button"
          onClick={handleNativeShare}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-[11px] font-extrabold bg-gradient-to-r from-violet-600 to-fuchsia-600 hover:from-violet-500 hover:to-fuchsia-500 text-white transition-all active:scale-95 shadow-sm"
          title="Share to any app on your device"
        >
          <Smartphone className="w-3.5 h-3.5" />
          <span>Share to Apps</span>
        </button>

        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-[11px] font-extrabold bg-white border border-slate-300 hover:border-sky-400 text-slate-700 hover:text-sky-700 transition-all active:scale-95 shadow-sm"
          title="Copy article link"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Link2 className="w-3.5 h-3.5" />}
          <span>{copied ? 'Copied!' : 'Copy Link'}</span>
        </button>
      </div>
    </div>
  );
};
