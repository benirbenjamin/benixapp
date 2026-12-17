import React, { useEffect, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { AdminLayout } from '../../components/admin/AdminLayout';
import { RichTextEditor } from '../../components/admin/RichTextEditor';
import { SeoAssistantPanel } from '../../components/admin/SeoAssistantPanel';
import { fetchArticleBySlug, fetchArticles, saveArticle, fetchCategories, addCategory, editCategory, getAuthToken } from '../../services/api';
import { Article } from '../../types';
import { ArrowLeft, Save, Plus, Edit2, CheckCircle2, AlertCircle, X, FolderPlus } from 'lucide-react';

export const AdminBlogEditPage: React.FC = () => {
  const { id } = useParams<{ id?: string }>();
  const isEdit = !!id;
  const navigate = useNavigate();

  const [formData, setFormData] = useState<Partial<Article>>({
    title: '',
    slug: '',
    summary: '',
    content: '',
    featured_image_url: 'https://i.postimg.cc/85zP6mK2/benix-tv-cover.jpg',
    og_image_url: '',
    category: 'Technology',
    tags: ['NebeluRw', 'Tech'],
    author_name: 'Benir Benjamin',
    status: 'published',
    approved: true,
    is_public: true,
    seo_title: '',
    seo_description: '',
    seo_keywords: ''
  });

  const [categories, setCategories] = useState<string[]>(['Technology', 'Software Development', 'Digital Marketing & SEO', 'NebeluRw News']);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [uploadingFeatured, setUploadingFeatured] = useState(false);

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

      setFormData((prev) => ({ ...prev, featured_image_url: finalUrl, og_image_url: finalUrl }));
      setSuccess('Featured image uploaded. Click Save Article to publish the changes.');
    } catch (err: any) {
      setError(err.message || 'Failed to process image.');
    } finally {
      setUploadingFeatured(false);
      e.target.value = '';
    }
  };

  // Category Modal States
  const [showAddCatModal, setShowAddCatModal] = useState(false);
  const [newCatInput, setNewCatInput] = useState('');
  const [catActionLoading, setCatActionLoading] = useState(false);

  const [showEditCatModal, setShowEditCatModal] = useState(false);
  const [editingCatOld, setEditingCatOld] = useState('');
  const [editingCatNew, setEditingCatNew] = useState('');

  useEffect(() => {
    async function loadCats() {
      try {
        const catList = await fetchCategories();
        if (catList && catList.length > 0) {
          setCategories(catList);
        }
      } catch (err) {
        console.error('Failed to load categories:', err);
      }
    }
    loadCats();
  }, []);

  useEffect(() => {
    if (isEdit && id) {
      setLoading(true);
      async function loadArticle() {
        try {
          const all = await fetchArticles({ status: 'all' });
          const target = all.find((a) => String(a.id) === String(id) || a.slug === id);
          if (target) {
            setFormData({
              ...target,
              tags: typeof target.tags === 'string' ? JSON.parse(target.tags || '[]') : target.tags
            });
          }
        } catch (err) {
          setError('Failed to load article details.');
        } finally {
          setLoading(false);
        }
      }
      loadArticle();
    }
  }, [id, isEdit]);

  const handleTitleChange = (newTitle: string) => {
    const slugified = newTitle
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-');

    setFormData((prev) => ({
      ...prev,
      title: newTitle,
      slug: prev.slug || slugified,
      seo_title: prev.seo_title || newTitle
    }));
  };

  const handleCategorySelectChange = (val: string) => {
    if (val === '__ADD_NEW__') {
      setShowAddCatModal(true);
    } else {
      setFormData({ ...formData, category: val });
    }
  };

  const handleAddNewCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCatInput.trim()) return;
    setCatActionLoading(true);
    try {
      const updated = await addCategory(newCatInput.trim());
      setCategories(updated);
      setFormData((prev) => ({ ...prev, category: newCatInput.trim() }));
      setNewCatInput('');
      setShowAddCatModal(false);
    } catch (err) {
      alert('Failed to add new category.');
    } finally {
      setCatActionLoading(false);
    }
  };

  const handleSaveEditCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingCatNew.trim() || !editingCatOld) return;
    setCatActionLoading(true);
    try {
      const updated = await editCategory(editingCatOld, editingCatNew.trim());
      setCategories(updated);
      if (formData.category === editingCatOld) {
        setFormData((prev) => ({ ...prev, category: editingCatNew.trim() }));
      }
      setShowEditCatModal(false);
    } catch (err) {
      alert('Failed to edit category.');
    } finally {
      setCatActionLoading(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccess('');

    if (!formData.title || !formData.slug || !formData.content) {
      setError('Title, Slug, and Content are required.');
      return;
    }

    setSaving(true);
    try {
      await saveArticle({
        ...formData,
        og_image_url: formData.og_image_url || formData.featured_image_url || ''
      }, isEdit);
      setSuccess('Article saved successfully!');
      setTimeout(() => navigate('/admin/blog'), 1000);
    } catch (err: any) {
      setError(err.message || 'Failed to save article.');
    } finally {
      setSaving(false);
    }
  };

  const handleApproveAndPublish = async () => {
    setError('');
    setSuccess('');
    if (!formData.title || !formData.slug || !formData.content) {
      setError('Title, Slug, and Content are required before approving.');
      return;
    }
    setSaving(true);
    try {
      const res: any = await saveArticle({
        ...formData,
        status: 'published',
        approved: true,
        is_public: true,
        og_image_url: formData.og_image_url || formData.featured_image_url || ''
      }, isEdit);
      if (res?.rewardCredited && Number(res.rewardCredited) > 0) {
        setSuccess(`Approved & published! ${res.rewardCredited} RWF reward credited to the author's wallet.`);
      } else {
        setSuccess('Article approved and published successfully!');
      }
      setTimeout(() => navigate('/admin/blog'), 1200);
    } catch (err: any) {
      setError(err.message || 'Failed to approve article.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <AdminLayout>
        <div className="py-20 text-center">
          <div className="w-10 h-10 border-4 border-sky-500 border-t-transparent rounded-full animate-spin mx-auto" />
        </div>
      </AdminLayout>
    );
  }

  return (
    <AdminLayout>
      <div className="space-y-6 font-sans">
        
        {/* Header */}
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="flex items-center gap-3">
            <Link to="/admin/blog" className="p-2.5 rounded-xl bg-slate-800 text-slate-300 hover:text-white hover:bg-slate-700 border border-slate-700/60">
              <ArrowLeft className="w-4 h-4" />
            </Link>
            <div>
              <h1 className="text-2xl sm:text-3xl font-black text-white">
                {isEdit ? 'Edit Blog Article' : 'Write New Article'}
              </h1>
              <p className="text-slate-400 text-xs">Craft SEO-friendly content for BenixSpace digital blog.</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleApproveAndPublish}
              disabled={saving}
              className="px-5 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-lg shadow-emerald-600/25 transition-all flex items-center gap-2"
              title="Publish, mark approved & public, and credit author reward"
            >
              {saving ? (
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" /> Approve &amp; Publish
                </>
              )}
            </button>
            <button
              onClick={handleSave}
              disabled={saving}
              className="px-6 py-3 rounded-2xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs shadow-lg shadow-blue-600/30 transition-all flex items-center gap-2"
            >
              {saving ? (
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
              ) : (
                <>
                  <Save className="w-4 h-4" /> Save Article
                </>
              )}
            </button>
          </div>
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

        {/* Form & SEO Assistant 2-Column Layout */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
          
          {/* Main Article Editor Form (7 cols) */}
          <div className="lg:col-span-7 space-y-6">
            
            <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
              <div className="space-y-1">
                <label className="text-xs font-bold uppercase tracking-wider text-slate-400">Article Title</label>
                <input
                  type="text"
                  value={formData.title || ''}
                  onChange={(e) => handleTitleChange(e.target.value)}
                  placeholder="e.g. Building Scalable Web Applications for Rwanda"
                  className="w-full p-3.5 rounded-2xl bg-[#1A2234] border border-slate-700 text-white text-base font-bold focus:outline-none focus:border-blue-500 placeholder-slate-500"
                  required
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-xs font-bold uppercase tracking-wider text-slate-400">URL Slug</label>
                  <input
                    type="text"
                    value={formData.slug || ''}
                    onChange={(e) => setFormData({ ...formData, slug: e.target.value })}
                    className="w-full p-3 rounded-xl bg-[#1A2234] border border-slate-700 text-white text-xs font-mono focus:outline-none focus:border-blue-500"
                    required
                  />
                </div>

                {/* Dynamic Category Selector + Add / Edit options */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold uppercase tracking-wider text-slate-400">Category</label>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingCatOld(formData.category || categories[0]);
                        setEditingCatNew(formData.category || categories[0]);
                        setShowEditCatModal(true);
                      }}
                      className="text-[11px] font-semibold text-blue-400 hover:underline flex items-center gap-1"
                    >
                      <Edit2 className="w-3 h-3" /> Edit Name
                    </button>
                  </div>

                  <select
                    value={formData.category || categories[0]}
                    onChange={(e) => handleCategorySelectChange(e.target.value)}
                    className="w-full p-3 rounded-xl bg-[#1A2234] border border-slate-700 text-white text-xs font-semibold focus:outline-none focus:border-blue-500"
                  >
                    {categories.map((cat) => (
                      <option key={cat} value={cat} className="bg-slate-900 text-white">
                        {cat}
                      </option>
                    ))}
                    <option value="__ADD_NEW__" className="font-bold text-blue-400 bg-slate-900">
                      + Add New Category...
                    </option>
                  </select>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-slate-400">Featured Cover Image / Thumbnail</label>
                  <label className={`cursor-pointer inline-flex items-center gap-1.5 px-3 py-1 rounded-xl text-white text-[11px] font-bold shadow-md transition-all ${uploadingFeatured ? 'bg-purple-800 opacity-70' : 'bg-purple-600 hover:bg-purple-500'}`}>
                    <span>{uploadingFeatured ? 'Uploading...' : 'Upload from Computer'}</span>
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      disabled={uploadingFeatured}
                      onChange={handleFeaturedImageUpload}
                    />
                  </label>
                </div>
                <div className="rounded-2xl overflow-hidden border border-slate-700 bg-black aspect-video max-h-56 flex items-center justify-center">
                  {formData.featured_image_url ? (
                    <img
                      src={formData.featured_image_url}
                      alt="Featured preview"
                      className="w-full h-full object-contain"
                    />
                  ) : (
                    <span className="text-[11px] text-slate-500">No featured image selected</span>
                  )}
                </div>
                <input
                  type="text"
                  value={formData.featured_image_url || ''}
                  onChange={(e) => setFormData({ ...formData, featured_image_url: e.target.value, og_image_url: e.target.value })}
                  placeholder="Image URL or upload from computer"
                  className="w-full p-3 rounded-xl bg-[#1A2234] border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500 placeholder-slate-500"
                />
                <p className="text-[10px] text-slate-500">
                  This image is used on the article page, in Google/article previews, and as the social share thumbnail.
                </p>
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold uppercase tracking-wider text-slate-400">Article Summary (Meta Description)</label>
                <textarea
                  rows={3}
                  value={formData.summary || ''}
                  onChange={(e) => setFormData({ ...formData, summary: e.target.value, seo_description: e.target.value })}
                  placeholder="Short summary describing the key takeaway..."
                  className="w-full p-3 rounded-xl bg-[#1A2234] border border-slate-700 text-white text-xs leading-relaxed focus:outline-none focus:border-blue-500 placeholder-slate-500"
                />
              </div>
            </div>

            {/* Rich Text Editor */}
            <div className="space-y-2">
              <label className="text-xs font-bold uppercase tracking-wider text-slate-400">Article Body Content (Rich HTML)</label>
              <RichTextEditor
                value={formData.content || ''}
                onChange={(html) => setFormData({ ...formData, content: html })}
              />
            </div>

            {/* Publication Settings */}
            <div className="rounded-3xl p-6 border border-slate-800 bg-[#131926] shadow-xl space-y-4">
              <h3 className="text-sm font-bold text-white uppercase tracking-wider">Publishing Controls</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-xs font-bold uppercase text-slate-400">Author Name</label>
                  <input
                    type="text"
                    value={formData.author_name || 'Benir Benjamin'}
                    onChange={(e) => setFormData({ ...formData, author_name: e.target.value })}
                    className="w-full p-3 rounded-xl bg-[#1A2234] border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-bold uppercase text-slate-400">Status</label>
                  <select
                    value={formData.status || 'published'}
                    onChange={(e) => {
                      const nextStatus = e.target.value;
                      setFormData({
                        ...formData,
                        status: nextStatus as any,
                        ...(nextStatus === 'published' ? { approved: true, is_public: true } : {})
                      });
                    }}
                    className="w-full p-3 rounded-xl bg-[#1A2234] border border-slate-700 text-white text-xs font-semibold focus:outline-none focus:border-blue-500"
                  >
                    <option value="published" className="bg-slate-900 text-white">Published</option>
                    <option value="pending_review" className="bg-slate-900 text-white">Pending Review</option>
                    <option value="draft" className="bg-slate-900 text-white">Draft</option>
                    <option value="rejected" className="bg-slate-900 text-white">Rejected</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
                <label className="flex items-center justify-between gap-3 p-3 rounded-xl bg-[#1A2234] border border-slate-700 cursor-pointer">
                  <span className="text-xs font-bold text-slate-300">Approved by Admin</span>
                  <input
                    type="checkbox"
                    checked={Boolean(formData.approved)}
                    onChange={(e) => setFormData({ ...formData, approved: e.target.checked })}
                    className="w-4 h-4 rounded text-emerald-600"
                  />
                </label>
                <label className="flex items-center justify-between gap-3 p-3 rounded-xl bg-[#1A2234] border border-slate-700 cursor-pointer">
                  <span className="text-xs font-bold text-slate-300">Public (Visible on Blog)</span>
                  <input
                    type="checkbox"
                    checked={formData.is_public !== false}
                    onChange={(e) => setFormData({ ...formData, is_public: e.target.checked })}
                    className="w-4 h-4 rounded text-sky-600"
                  />
                </label>
              </div>

              {formData.is_user_submission && (
                <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/30 text-[11px] text-emerald-200">
                  User submission {formData.author_id ? `• Author ID: ${formData.author_id}` : ''}.{' '}
                  {formData.reward_paid
                    ? `Reward already paid: ${Number(formData.reward_amount || 0)} RWF.`
                    : 'Saving as Published + Approved will credit the configured article reward to the author wallet and notify them in-app.'}
                </div>
              )}
            </div>

          </div>

          {/* Intelligent SEO Assistant Side Panel (5 cols) */}
          <div className="lg:col-span-5 space-y-6">
            <SeoAssistantPanel
              title={formData.title || ''}
              metaDescription={formData.summary || ''}
              content={formData.content || ''}
              keywords={formData.seo_keywords || ''}
              slug={formData.slug || ''}
              featuredImageUrl={formData.featured_image_url || ''}
              onSelectKeyword={(kwd) => {
                const existing = formData.seo_keywords ? formData.seo_keywords + ', ' : '';
                setFormData({ ...formData, seo_keywords: existing + kwd });
              }}
              onInsertLink={(url, text) => {
                const linkHtml = `<a href="${url}" class="text-blue-400 font-semibold hover:underline">${text}</a>`;
                setFormData({ ...formData, content: (formData.content || '') + ' ' + linkHtml });
              }}
            />
          </div>

        </div>

      </div>

      {/* MODAL: ADD NEW CATEGORY */}
      {showAddCatModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4">
          <div className="bg-[#131926] rounded-3xl p-6 sm:p-8 max-w-md w-full shadow-2xl space-y-5 border border-slate-800 text-white">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <FolderPlus className="w-5 h-5 text-blue-400" />
                <h3 className="font-extrabold text-white text-lg">Add New Blog Category</h3>
              </div>
              <button onClick={() => setShowAddCatModal(false)} className="p-1 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleAddNewCategory} className="space-y-4">
              <div className="space-y-1">
                <label className="text-xs font-bold uppercase text-slate-400">Category Name</label>
                <input
                  type="text"
                  value={newCatInput}
                  onChange={(e) => setNewCatInput(e.target.value)}
                  placeholder="e.g. Artificial Intelligence, Cloud Services..."
                  className="w-full p-3 rounded-xl bg-[#1A2234] border border-slate-700 text-white text-xs font-semibold focus:outline-none focus:border-blue-500 placeholder-slate-500"
                  autoFocus
                  required
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddCatModal(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300 hover:text-white font-semibold text-xs"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={catActionLoading}
                  className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs shadow-md transition-all"
                >
                  {catActionLoading ? 'Saving...' : 'Add Category'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: EDIT EXISTING CATEGORY */}
      {showEditCatModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4">
          <div className="bg-[#131926] rounded-3xl p-6 sm:p-8 max-w-md w-full shadow-2xl space-y-5 border border-slate-800 text-white">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Edit2 className="w-5 h-5 text-blue-400" />
                <h3 className="font-extrabold text-white text-lg">Edit Category Name</h3>
              </div>
              <button onClick={() => setShowEditCatModal(false)} className="p-1 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEditCategory} className="space-y-4">
              <div className="space-y-1">
                <label className="text-xs font-bold uppercase text-slate-400">Current Category</label>
                <input
                  type="text"
                  value={editingCatOld}
                  disabled
                  className="w-full p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs text-slate-400"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold uppercase text-slate-400">New Category Name</label>
                <input
                  type="text"
                  value={editingCatNew}
                  onChange={(e) => setEditingCatNew(e.target.value)}
                  className="w-full p-3 rounded-xl bg-[#1A2234] border border-slate-700 text-white text-xs font-semibold focus:outline-none focus:border-blue-500"
                  required
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowEditCatModal(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300 hover:text-white font-semibold text-xs"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={catActionLoading}
                  className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs shadow-md transition-all"
                >
                  {catActionLoading ? 'Saving...' : 'Update Category'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

    </AdminLayout>
  );
};
