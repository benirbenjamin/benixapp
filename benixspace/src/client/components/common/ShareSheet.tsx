import React, { useMemo, useState } from 'react';
import { X, MessageCircle, Send, Link2, Check, Smartphone, Share2 } from 'lucide-react';
import { FacebookIcon, TwitterIcon } from './SocialIcons';

interface ShareSheetProps {
  open: boolean;
  onClose: () => void;
  url: string;
  title?: string;
  text?: string;
  imageUrl?: string;
  onShared?: (platform: string) => void;
}

/**
 * Reusable social share sheet with a prominent WhatsApp action so stories,
 * stations, posts and videos can be shared with rich link previews.
 */
export const ShareSheet: React.FC<ShareSheetProps> = ({
  open,
  onClose,
  url,
  title = 'BenixSpace',
  text,
  imageUrl,
  onShared
}) => {
  const [copied, setCopied] = useState(false);

  const shareUrl = useMemo(() => {
    if (!url) return '';
    if (/^https?:\/\//i.test(url)) return url;
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://benix.space';
    return `${origin}${url.startsWith('/') ? '' : '/'}${url}`;
  }, [url]);

  const shareText = text ? `${title} — ${text}` : title;
  const encodedUrl = encodeURIComponent(shareUrl);
  const encodedText = encodeURIComponent(shareText);
  const whatsappHref = `https://wa.me/?text=${encodeURIComponent(`${shareText} ${shareUrl}`)}`;

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      onShared?.('copy');
      setTimeout(() => setCopied(false), 2200);
    } catch {}
  };

  const nativeShare = async () => {
    if (typeof navigator !== 'undefined' && (navigator as any).share) {
      try {
        await (navigator as any).share({ title, text: shareText, url: shareUrl });
        onShared?.('native');
        onClose();
        return;
      } catch {}
    }
    window.open(whatsappHref, '_blank', 'noopener,noreferrer');
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[240] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl bg-[#0F141F] border border-slate-800 shadow-2xl overflow-hidden animate-in slide-in-from-bottom-4 sm:zoom-in-95"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center justify-center">
              <Share2 className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-black text-white">Share on BenixSpace</h3>
              <p className="text-[11px] text-slate-400">Send with a live thumbnail preview</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
            aria-label="Close share sheet"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="flex items-center gap-3 p-3 rounded-2xl bg-[#0B0F18] border border-slate-800">
            {imageUrl ? (
              <img
                src={imageUrl}
                alt={title}
                className="w-16 h-16 rounded-xl object-cover border border-slate-700 shrink-0"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).src = '/logo.png';
                }}
              />
            ) : (
              <div className="w-16 h-16 rounded-xl bg-slate-900 border border-slate-700 flex items-center justify-center text-slate-500 shrink-0">
                <Share2 className="w-6 h-6" />
              </div>
            )}
            <div className="min-w-0">
              <p className="text-xs font-bold text-white line-clamp-2">{title}</p>
              <p className="text-[10px] text-slate-500 truncate mt-0.5">{shareUrl}</p>
            </div>
          </div>

          <a
            href={whatsappHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => onShared?.('whatsapp')}
            className="w-full py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs flex items-center justify-center gap-2 shadow-lg shadow-emerald-600/25 transition"
          >
            <MessageCircle className="w-4 h-4" />
            Share on WhatsApp
          </a>

          <div className="grid grid-cols-4 gap-2">
            <a
              href={`https://t.me/share/url?url=${encodedUrl}&text=${encodedText}`}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => onShared?.('telegram')}
              className="flex flex-col items-center gap-1.5 py-2.5 rounded-2xl bg-[#111827] hover:bg-[#1a2436] border border-slate-800 text-slate-200 text-[10px] font-bold transition"
            >
              <Send className="w-4 h-4 text-sky-400" />
              Telegram
            </a>
            <a
              href={`https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => onShared?.('facebook')}
              className="flex flex-col items-center gap-1.5 py-2.5 rounded-2xl bg-[#111827] hover:bg-[#1a2436] border border-slate-800 text-slate-200 text-[10px] font-bold transition"
            >
              <FacebookIcon className="w-4 h-4 text-blue-500" />
              Facebook
            </a>
            <a
              href={`https://twitter.com/intent/tweet?text=${encodedText}&url=${encodedUrl}`}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => onShared?.('x')}
              className="flex flex-col items-center gap-1.5 py-2.5 rounded-2xl bg-[#111827] hover:bg-[#1a2436] border border-slate-800 text-slate-200 text-[10px] font-bold transition"
            >
              <TwitterIcon className="w-4 h-4 text-slate-200" />
              X
            </a>
            <button
              type="button"
              onClick={nativeShare}
              className="flex flex-col items-center gap-1.5 py-2.5 rounded-2xl bg-[#111827] hover:bg-[#1a2436] border border-slate-800 text-slate-200 text-[10px] font-bold transition"
            >
              <Smartphone className="w-4 h-4 text-violet-400" />
              More Apps
            </button>
          </div>

          <button
            type="button"
            onClick={copyLink}
            className="w-full py-2.5 rounded-2xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center justify-center gap-2 transition"
          >
            {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Link2 className="w-4 h-4" />}
            {copied ? 'Link Copied!' : 'Copy Link'}
          </button>
        </div>
      </div>
    </div>
  );
};
