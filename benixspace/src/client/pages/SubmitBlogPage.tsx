import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { SeoHead } from '../components/common/SeoHead';
import { RichTextEditor } from '../components/admin/RichTextEditor';
import { useAuth } from '../context/AuthContext';
import { getAuthToken, fetchCategories, submitBlogArticle, fetchMyBlogSubmissions } from '../services/api';
import { Article } from '../types';
import {
  Edit3, Upload, AlertCircle, CheckCircle2, Loader2, Gift, Eye, MousePointerClick,
  DollarSign, Clock, Check, ExternalLink, Share2, Wallet
} from 'lucide-react';

export const SubmitBlogPage: React.FC = () => {
  const { user, refreshWallet } = useAuth();

  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [content, setContent] = useState('');
  const [category, setCategory] = useState('Community News');
  const [tagsText, setTagsText] = useState('');
  const [authorName, setAuthorName] = useState(user?.name || '');
  const [featuredImage, setFeaturedImage] = useState('');
  const [uploadingFeatured, setUploadingFeatured] = useState(false);

  const [categories, setCategories] = useState<string[]>(['Community News', 'Technology', 'Software Development', 'Digital Marketing & SEO', 'NebeluRw News']);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const [submissions, setSubmissions] = useState<Article[]>([]);
  const [settings, setSettings] = useState({ rewardPerArticle: 50, shareReward: 5, cpmReward: 500, cpcReward: 5 });
  const [loadingMine, setLoadingMine] = useState(false);

  const loadMine = async () => {
    if (!user) return;
    setLoadingMine(true);
    try {
      const data = await fetchMyBlogSubmissions();
      setSubmissions(data.submissions || []);
      if (data.settings) setSettings(data.settings);
    } catch {
      // ignore
    } finally {
      setLoadingMine(false);
    }
  };

  useEffect(() => {
    fetchCategories()
      .then((cats) => {
        if (cats && cats.length > 0) setCategories(cats);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (user) {
      setAuthorName((prev) => prev || user.name || '');
      loadMine();
    }
  }, [user]);

  const handleFeaturedImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Please choose an image file (PNG, JPG or WebP).');
      return;
    }
    setUploadingFeatured(true);
    setError('');
    try {
      const b64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (event) => {
          const img = new Image();
          img.onload = () => {
            const canvas = document.createElement('canvas');
            const maxDim = 1400;
            let w = img.width;
            let h = img.height;
            if (w > maxDim || h > maxDim) {
              if (w > h) {
                h = Math.round((h * maxDim) / w);
                w = maxDim;
              } else {
                w = Math.round((w * maxDim) / h);
                h = maxDim;
              }
            }
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx?.drawImage(img, 0, 0, w, h);
            resolve(canvas.toDataURL('image/jpeg', 0.85));
          };
          img.onerror = () => reject(new Error('Invalid image file.'));
          img.src = event.target?.result as string;
        };
        reader.onerror = () => reject(new Error('Could not read image file.'));
        reader.readAsDataURL(file);
      });

      let finalUrl = b64;
      try {
        const token = getAuthToken();
        const res = await fetch('/api/upload/article-media', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ imageBase64: b64, filename: file.name })
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.url) finalUrl = data.url;
      } catch {}

      setFeaturedImage(finalUrl);
    } catch (err: any) {
      setError(err.message || 'Failed to process image.');
    } finally {
      setUploadingFeatured(false);
      e.target.value = '';
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    if (!title.trim() || !content.trim()) {
      setError('Please provide an article title and body content.');
      return;
    }
    setSubmitting(true);
    try {
      const tags = tagsText
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await submitBlogArticle({
        title: title.trim(),
        summary: summary.trim(),
        content,
        category,
        tags,
        featured_image_url: featuredImage,
        author_name: authorName.trim() || undefined
      });
      setSuccess(res?.message || 'Article submitted for review. You will be notified once approved.');
      setTitle('');
      setSummary('');
      setContent('');
      setTagsText('');
      setFeaturedImage('');
      await loadMine();
      if (refreshWallet) refreshWallet().catch(() => {});
    } catch (err: any) {
      setError(err.message || 'Failed to submit article.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!user) {
    return (
      <>
        <SeoHead title="Submit a Blog Article — BenixSpace" description="Sign in to submit your blog article and earn rewards when approved." />
        <div className="min-h-[70vh] bg-slate-50 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white rounded-3xl border border-slate-200 shadow-xl p-8 text-center space-y-4">
            <Edit3 className="w-12 h-12 text-sky-600 mx-auto" />
            <h1 className="text-2xl font-black text-slate-900">Sign in to submit your article</h1>
            <p className="text-sm text-slate-600">
              Create a free BenixSpace account or log in to submit blog articles, track their approval, and earn wallet rewards.
            </p>
            <Link to="/dashboard" className="inline-flex px-6 py-3 rounded-2xl bg-sky-600 hover:bg-sky-500 text-white font-black text-sm">
              Go to Login / Dashboard
            </Link>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <SeoHead title="Submit a Blog Article & Earn — BenixSpace" description="Submit your news article, get it reviewed and published, and earn wallet rewards and ad revenue." />

      <div className="bg-slate-50 min-h-screen py-10 font-sans">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <Link to="/blog" className="text-xs font-bold text-sky-600 hover:underline">← Back to Blog</Link>
              <h1 className="text-3xl sm:text-4xl font-black text-slate-950 tracking-tight mt-2 flex items-center gap-2">
                <Edit3 className="w-7 h-7 text-sky-600" /> Write &amp; Earn
              </h1>
              <p className="text-sm text-slate-600 mt-1">
                Submit a blog post with images. When an admin reviews, approves, and publishes it, your wallet is credited.
              </p>
            </div>
            <div className="rounded-2xl bg-emerald-50 border border-emerald-200 p-4 text-emerald-800 shrink-0">
              <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider">
                <Gift className="w-4 h-4" /> Approval Reward
              </div>
              <div className="text-2xl font-black mt-1">{settings.rewardPerArticle} RWF</div>
              <div className="text-[11px] mt-0.5">per approved article</div>
            </div>
          </div>

          {error && (
            <div className="p-4 rounded-2xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" /> <span>{error}</span>
            </div>
          )}
          {success && (
            <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-semibold flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" /> <span>{success}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="rounded-3xl bg-white border border-slate-200 shadow-xl p-6 sm:p-8 space-y-5">
            <div className="space-y-1">
              <label className="text-xs font-bold uppercase tracking-wider text-slate-500">Article Title</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. How BenixSpace is transforming digital payments in Rwanda"
                className="w-full p-3.5 rounded-2xl bg-slate-50 border border-slate-200 text-slate-900 text-base font-bold focus:outline-none focus:ring-2 focus:ring-sky-500"
                required
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="text-xs font-bold uppercase tracking-wider text-slate-500">Category</label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  className="w-full p-3 rounded-xl bg-slate-50 border border-slate-200 text-slate-900 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-sky-500"
                >
                  {categories.map((cat) => (
                    <option key={cat} value={cat}>{cat}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold uppercase tracking-wider text-slate-500">Your Display Author Name</label>
                <input
                  type="text"
                  value={authorName}
                  onChange={(e) => setAuthorName(e.target.value)}
                  className="w-full p-3 rounded-xl bg-slate-50 border border-slate-200 text-slate-900 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold uppercase tracking-wider text-slate-500">Tags (comma separated)</label>
              <input
                type="text"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="Rwanda, Tech, Fintech, Benix Pay"
                className="w-full p-3 rounded-xl bg-slate-50 border border-slate-200 text-slate-900 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-bold uppercase tracking-wider text-slate-500">Featured Cover Image</label>
                <label className={`cursor-pointer inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-white text-[11px] font-bold shadow-md transition-all ${uploadingFeatured ? 'bg-purple-800 opacity-70' : 'bg-purple-600 hover:bg-purple-500'}`}>
                  <Upload className="w-3.5 h-3.5" />
                  <span>{uploadingFeatured ? 'Uploading...' : 'Upload Image'}</span>
                  <input type="file" accept="image/*" className="hidden" disabled={uploadingFeatured} onChange={handleFeaturedImageUpload} />
                </label>
              </div>
              {featuredImage ? (
                <div className="rounded-2xl overflow-hidden border border-slate-200 bg-black aspect-video max-h-60 flex items-center justify-center">
                  <img src={featuredImage} alt="Featured preview" className="w-full h-full object-contain" />
                </div>
              ) : (
                <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-6 text-center text-xs text-slate-500">
                  Upload a cover image or paste an image URL below.
                </div>
              )}
              <input
                type="text"
                value={featuredImage}
                onChange={(e) => setFeaturedImage(e.target.value)}
                placeholder="Image URL or upload from your device"
                className="w-full p-3 rounded-xl bg-slate-50 border border-slate-200 text-slate-900 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-bold uppercase tracking-wider text-slate-500">Short Summary</label>
              <textarea
                rows={3}
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="A short summary shown on the blog listing and search results..."
                className="w-full p-3 rounded-xl bg-slate-50 border border-slate-200 text-slate-900 text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>

            <div className="space-y-2">
              <label className="text-xs font-bold uppercase tracking-wider text-slate-500">Article Content (Rich text + images)</label>
              <RichTextEditor value={content} onChange={setContent} />
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-slate-100">
              <p className="text-[11px] text-slate-500 flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-amber-500" />
                Your article goes to the admin review queue. You&apos;ll get an in-app notification once approved.
              </p>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-2xl bg-sky-600 hover:bg-sky-500 text-white font-black text-xs shadow-lg shadow-sky-600/25 transition-all active:scale-95 disabled:opacity-60"
              >
                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Edit3 className="w-4 h-4" />}
                <span>{submitting ? 'Submitting...' : 'Submit Article for Approval'}</span>
              </button>
            </div>
          </form>

          {/* My Submissions */}
          <div className="rounded-3xl bg-white border border-slate-200 shadow-xl p-6 sm:p-8 space-y-4">
            <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <h2 className="text-lg font-black text-slate-900 flex items-center gap-2">
                <Wallet className="w-5 h-5 text-sky-600" /> My Submissions
              </h2>
              <span className="text-[11px] font-bold text-slate-500">{submissions.length} article(s)</span>
            </div>

            {loadingMine ? (
              <div className="py-8 text-center text-xs text-slate-500 font-semibold">Loading your submissions...</div>
            ) : submissions.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-500">
                You haven&apos;t submitted any articles yet. Use the form above to send your first story!
              </div>
            ) : (
              <div className="space-y-3">
                {submissions.map((art) => {
                  const status = String(art.status || '').toLowerCase();
                  const isApproved = status === 'published' && art.approved !== false;
                  return (
                    <div key={art.id} className="rounded-2xl border border-slate-200 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50/60">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`text-[10px] px-2 py-0.5 rounded-full font-black uppercase border ${
                            isApproved
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : status === 'rejected'
                              ? 'bg-red-50 text-red-700 border-red-200'
                              : 'bg-amber-50 text-amber-700 border-amber-200'
                          }`}>
                            {isApproved ? 'Approved & Published' : status === 'pending_review' ? 'Pending Review' : status === 'rejected' ? 'Rejected' : status || 'Pending'}
                          </span>
                          {art.reward_paid && Number(art.reward_amount || 0) > 0 && (
                            <span className="text-[10px] px-2 py-0.5 rounded-full font-black bg-emerald-100 text-emerald-800 border border-emerald-200 flex items-center gap-1">
                              <Check className="w-3 h-3" /> Reward paid: {Number(art.reward_amount || 0)} RWF
                            </span>
                          )}
                        </div>
                        <h3 className="text-sm font-extrabold text-slate-900 mt-1.5 truncate">{art.title}</h3>
                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 mt-1">
                          <span className="flex items-center gap-1"><Eye className="w-3 h-3" /> {Number(art.views_count || 0)} views</span>
                          <span className="flex items-center gap-1"><MousePointerClick className="w-3 h-3" /> {Number(art.ad_impressions || 0)} ad impressions / {Number(art.ad_clicks || 0)} clicks</span>
                          <span className="flex items-center gap-1"><DollarSign className="w-3 h-3" /> Ad earnings: {Number(art.ad_earnings || 0).toFixed(2)} RWF</span>
                          <span className="flex items-center gap-1"><Share2 className="w-3 h-3" /> {Number(art.share_count || 0)} shares</span>
                        </div>
                      </div>
                      {isApproved && (
                        <Link
                          to={`/blog/${art.slug}`}
                          className="shrink-0 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-black"
                        >
                          View Article <ExternalLink className="w-3 h-3" />
                        </Link>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="rounded-2xl bg-sky-50 border border-sky-100 p-4 text-[11px] text-slate-600 leading-relaxed">
              <strong className="text-slate-900">How ads earn for you:</strong> When your approved article displays ads, you earn
              <strong> {settings.cpmReward} RWF CPM</strong> (per 1,000 impressions) and <strong>{settings.cpcReward} RWF CPC</strong> (per click)
              as a monetized user, credited automatically to your BenixSpace wallet. You also earn <strong>{settings.shareReward} RWF</strong> each time you share your article to a platform (once per day per platform).
            </div>
          </div>
        </div>
      </div>
    </>
  );
};
