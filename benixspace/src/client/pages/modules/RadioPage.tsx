import React, { useState, useEffect, useMemo } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { usePlayer } from '../../context/PlayerContext';
import { fetchRadioStations, deriveStationCountry, type Station } from '../../services/mediaService';
import { AppAccessWizardModal } from '../../components/modals/AppAccessWizardModal';
import { CompanionAdBanner } from '../../components/ads/CompanionAdBanner';
import { SmartAdSlot } from '../../components/ads/SmartAdSlot';
import { SeoHead } from '../../components/common/SeoHead';
import { ShareSheet } from '../../components/common/ShareSheet';
import {
  Radio,
  Play,
  Pause,
  Search,
  Sparkles,
  Volume2,
  Tv,
  Heart,
  Share2,
  ChevronRight,
  Headphones,
  Signal,
  Flame,
  Globe,
  ArrowLeft
} from 'lucide-react';

const GENRES = [
  { id: 'all', label: 'All Frequencies' },
  { id: 'kigali', label: 'Kigali Hits' },
  { id: 'news', label: 'News & Talk' },
  { id: 'gospel', label: 'Faith & Gospel' },
  { id: 'national', label: 'Public & Regional' }
];

export const RadioPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { slug: routeSlug } = useParams<{ slug?: string }>();
  const { user, hasAppProfile } = useAuth();
  const { playStation, currentStation, isPlaying } = usePlayer();

  const [stations, setStations] = useState<Station[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedGenre, setSelectedGenre] = useState<string>('all');
  const [selectedCountry, setSelectedCountry] = useState<string>('default');

  // Currently playing stream in persistent audio
  const [activeStation, setActiveStation] = useState<Station | null>(null);
  const [shareStation, setShareStation] = useState<Station | null>(null);
  const [wizardTarget, setWizardTarget] = useState<string | null>(null);
  const [favoriteSlugs, setFavoriteSlugs] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('benix_fav_radio') || '[]');
    } catch {
      return [];
    }
  });

  // Open & play target radio station from search query param (e.g. /radio?station=kiss-fm or /radio/kiss-fm)
  useEffect(() => {
    const targetSlug = searchParams.get('station') || routeSlug;
    if (targetSlug && stations.length > 0) {
      const match = stations.find(
        (s) =>
          s.slug.toLowerCase() === targetSlug.toLowerCase() ||
          String(s.id).toLowerCase() === targetSlug.toLowerCase() ||
          s.name.toLowerCase().includes(targetSlug.toLowerCase())
      );
      if (match) {
        setActiveStation(match);
        playStation(match);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
  }, [searchParams, routeSlug, stations, playStation]);

  useEffect(() => {
    async function load() {
      try {
        const radioData = await fetchRadioStations();
        setStations(radioData);
        if (radioData.length > 0 && !activeStation) {
          // Pre-select Kiss FM or first station for quick player
          setActiveStation(radioData[0]);
        }
      } catch (err) {
        console.error('Error loading radio stations:', err);
      } finally {
        setLoading(false);
      }
    }
    load();
  }, []);

  const toggleFavorite = (e: React.MouseEvent, slug: string) => {
    e.stopPropagation();
    if (!user) {
      setWizardTarget('radio');
      return;
    }
    setFavoriteSlugs((prev) => {
      const updated = prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug];
      localStorage.setItem('benix_fav_radio', JSON.stringify(updated));
      return updated;
    });
  };

  const handlePlayStation = (station: Station) => {
    setActiveStation(station);
    try {
      const slug = station.slug || String(station.id);
      window.history.replaceState({}, '', `/radio/${encodeURIComponent(slug)}`);
    } catch {}
    if (!user) {
      playStation(station);
    } else if (!hasAppProfile('radio')) {
      setWizardTarget('radio');
    } else {
      playStation(station);
    }
  };

  const stationShareUrl = (station: Station) => {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://benix.space';
    return `${origin}/radio/${encodeURIComponent(station.slug || String(station.id))}`;
  };

  const countryOptions = useMemo(() => {
    const set = new Set(stations.map((s) => deriveStationCountry(s.country, s.location)));
    const priority = ['Rwanda', 'United States'];
    return Array.from(set).sort((a, b) => {
      const ai = priority.indexOf(a);
      const bi = priority.indexOf(b);
      if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      return a.localeCompare(b);
    });
  }, [stations]);

  const filteredStations = stations.filter((st) => {
    const stationCountry = deriveStationCountry(st.country, st.location);
    if (selectedCountry === 'default') {
      if (stationCountry !== 'Rwanda' && stationCountry !== 'United States') return false;
    } else if (selectedCountry !== 'all' && stationCountry !== selectedCountry) {
      return false;
    }

    const matchesSearch =
      st.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (st.frequency && st.frequency.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (st.description && st.description.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (st.location && st.location.toLowerCase().includes(searchQuery.toLowerCase()));

    if (!matchesSearch) return false;

    if (selectedGenre === 'all') return true;
    if (selectedGenre === 'kigali') {
      return st.location?.toLowerCase().includes('kigali') || st.slug.includes('kiss') || st.slug.includes('royal');
    }
    if (selectedGenre === 'news') {
      return st.name.toLowerCase().includes('rwanda') || st.slug.includes('kt-radio') || st.slug.includes('radio-10') || st.slug.includes('flash');
    }
    if (selectedGenre === 'gospel') {
      return st.slug.includes('maria') || st.description?.toLowerCase().includes('faith') || st.description?.toLowerCase().includes('gospel');
    }
    if (selectedGenre === 'national') {
      return st.slug.includes('rwanda') || st.slug.includes('salus') || st.location?.toLowerCase().includes('huye');
    }
    return true;
  });

  return (
    <div className="bg-[#0B0E14] text-slate-100 min-h-screen pb-28 font-sans selection:bg-purple-600 selection:text-white">
      <SeoHead
        title={activeStation?.name ? `${activeStation.name} Live Radio — BenixSpace` : "Live Radio Stations & Audio Streams — BenixSpace"}
        description={activeStation?.description || "Listen to 24/7 live Rwandan radio stations. Stream Kiss FM, Radio Rwanda, Flash FM, Radio 10, Royal FM, KT Radio, and Radio Maria online in pristine quality."}
        ogImage={activeStation?.logo_url || stations[0]?.logo_url || undefined}
        canonicalUrl={activeStation?.slug ? `https://benix.space/radio/${encodeURIComponent(activeStation.slug)}` : undefined}
      />

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 space-y-6">
        
        {/* Prominent Back to Home Button */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <Link
            to="/"
            className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-2xl bg-[#121824] hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-800 text-xs font-bold transition-all shadow-md shrink-0"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Home</span>
          </Link>

          <span className="text-[11px] sm:text-xs text-amber-400 font-bold flex items-center gap-1.5 bg-[#121824] px-2.5 sm:px-3 py-1.5 rounded-xl border border-slate-800 max-w-full">
            <Radio className="w-3.5 h-3.5 text-purple-400 shrink-0" />
            <span className="truncate">Continuous Background Radio Active</span>
          </span>
        </div>
        
        {/* Top Hero Banner with Audio Visualizer */}
        <div className="relative rounded-3xl overflow-hidden border border-slate-800 bg-gradient-to-br from-[#181126] via-[#100D1C] to-[#0B0E14] shadow-2xl p-6 sm:p-10">
          <div className="absolute top-0 right-0 -mr-16 -mt-16 w-80 h-80 rounded-full bg-purple-600/10 blur-3xl pointer-events-none" />
          <div className="absolute bottom-0 left-1/3 -mb-16 w-72 h-72 rounded-full bg-pink-600/10 blur-3xl pointer-events-none" />

          <div className="relative z-10 flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
            <div className="space-y-4 max-w-2xl">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-black uppercase tracking-wider bg-purple-600 text-white shadow-lg shadow-purple-600/30">
                  <Signal className="w-3.5 h-3.5 animate-pulse" />
                  Live On Air 24/7
                </span>
                <span className="px-3 py-1 rounded-full text-xs font-semibold bg-purple-500/10 text-purple-400 border border-purple-500/20">
                  High-Fidelity Icecast Streams
                </span>
                <span className="px-3 py-1 rounded-full text-xs font-semibold bg-slate-800 text-slate-300">
                  {stations.length} Real Radios
                </span>
              </div>

              <h1 className="text-3xl sm:text-5xl font-black tracking-tight text-white leading-tight">
                Stream Your Favorite <br />
                <span className="bg-gradient-to-r from-purple-400 via-pink-300 to-indigo-400 bg-clip-text text-transparent">
                  FM Radios & Shows Live
                </span>
              </h1>

              <p className="text-sm sm:text-base text-slate-400 leading-relaxed">
                Connect directly to official radio station streams in Kigali, across Rwanda, and worldwide. Enjoy music, morning talk shows, breaking news, and sports commentary.
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-2">
                {activeStation && (
                  <button
                    onClick={() => handlePlayStation(activeStation)}
                    className="px-6 py-3.5 rounded-2xl bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 text-white font-bold text-sm shadow-xl shadow-purple-600/25 flex items-center gap-2.5 transition-all transform active:scale-95"
                  >
                    <Play className="w-4 h-4 fill-white" />
                    Listen to {activeStation.name}
                  </button>
                )}
                <button
                  onClick={() => navigate('/tv')}
                  className="px-5 py-3.5 rounded-2xl bg-[#1A1828] hover:bg-[#252038] text-slate-200 font-semibold text-sm border border-slate-700/60 flex items-center gap-2 transition-all"
                >
                  <Tv className="w-4 h-4 text-blue-400" />
                  Switch to Live TV
                </button>
              </div>
            </div>

            {/* Currently Selected Station Card */}
            {activeStation && (
              <div className="w-full md:w-80 p-5 rounded-2xl bg-[#1D172E]/90 border border-purple-500/30 shadow-2xl backdrop-blur-md">
                <div className="flex items-center gap-4 mb-4">
                  <div className="w-16 h-16 rounded-2xl bg-slate-900 border border-purple-500/40 p-2 flex items-center justify-center overflow-hidden flex-shrink-0 shadow-lg">
                    {activeStation.logo_url ? (
                      <img
                        src={activeStation.logo_url}
                        alt={activeStation.name}
                        className="w-full h-full object-contain"
                        onError={(e) => {
                          (e.currentTarget as HTMLImageElement).src = '/logo.png';
                        }}
                      />
                    ) : (
                      <Radio className="w-8 h-8 text-purple-400" />
                    )}
                  </div>
                  <div>
                    <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-purple-500/20 text-purple-300 border border-purple-500/30">
                      NOW BROADCASTING
                    </span>
                    <h4 className="font-extrabold text-base text-white mt-1">
                      {activeStation.name}
                    </h4>
                    <p className="text-xs text-purple-300 font-bold">{activeStation.frequency || 'FM'}</p>
                  </div>
                </div>

                {/* Animated Audio Equalizer */}
                <div className="flex items-end justify-center gap-1.5 h-10 bg-black/40 rounded-xl p-2 border border-purple-500/20 mb-4">
                  {[40, 75, 55, 95, 60, 85, 45, 100, 70, 90, 50, 65].map((h, i) => (
                    <div
                      key={i}
                      className="w-1.5 bg-gradient-to-t from-purple-600 to-pink-400 rounded-full animate-pulse"
                      style={{
                        height: `${h}%`,
                        animationDelay: `${(i * 120) % 800}ms`,
                        animationDuration: '600ms'
                      }}
                    />
                  ))}
                </div>

                <button
                  onClick={() => handlePlayStation(activeStation)}
                  className="w-full py-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs flex items-center justify-center gap-2 transition-all shadow-md"
                >
                  <Headphones className="w-4 h-4" />
                  Open Live Audio Player
                </button>
                <button
                  onClick={() => setShareStation(activeStation)}
                  className="w-full mt-2 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs flex items-center justify-center gap-2 transition-all border border-slate-700"
                  title={`Share ${activeStation.name}`}
                >
                  <Share2 className="w-4 h-4 text-emerald-400" />
                  Share Station on WhatsApp
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Live Radio Broadcast Sponsor Banner */}
        <div className="max-w-5xl mx-auto">
          <CompanionAdBanner label="Live Radio Stream Partner" />
        </div>

        {/* Search & Genre Filters */}
        <div className="flex flex-col md:flex-row items-center justify-between gap-4">
          {/* Genres */}
          <div className="flex items-center gap-2 overflow-x-auto w-full md:w-auto pb-2 md:pb-0 scrollbar-none">
            {GENRES.map((g) => (
              <button
                key={g.id}
                onClick={() => setSelectedGenre(g.id)}
                className={`px-4 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                  selectedGenre === g.id
                    ? 'bg-purple-600 text-white shadow-lg shadow-purple-600/20'
                    : 'bg-[#131926] text-slate-400 hover:text-white hover:bg-[#1a2234] border border-slate-800'
                }`}
              >
                {g.label}
              </button>
            ))}
          </div>

          {/* Country + Search */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full md:w-auto">
            <div className="relative w-full sm:w-56">
              <Globe className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                value={selectedCountry}
                onChange={(e) => setSelectedCountry(e.target.value)}
                className="w-full pl-10 pr-3 py-2.5 rounded-2xl bg-[#131926] border border-slate-800 text-xs text-white focus:outline-none focus:border-purple-500 transition-all appearance-none"
              >
                <option value="default">Rwanda &amp; US (Default)</option>
                <option value="all">All Countries</option>
                {countryOptions.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>

            <div className="relative w-full md:w-72">
              <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search by name, FM or city..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-10 pr-4 py-2.5 rounded-2xl bg-[#131926] border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-purple-500 transition-all"
              />
            </div>
          </div>
        </div>

        {/* Inline responsive ad (compact, Google + submitted rotation) */}
        <div className="my-6 max-w-4xl mx-auto w-full">
          <SmartAdSlot format="auto" minHeight={90} maxHeight={250} label="Sponsored" />
        </div>

        {/* Stations Grid */}
        <div>
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <Radio className="w-5 h-5 text-purple-400" />
              <h2 className="text-xl font-extrabold text-white">
                {selectedCountry === 'default'
                  ? 'Live Radios — Rwanda & US'
                  : selectedCountry === 'all'
                  ? 'All Live Radio Stations'
                  : `Live Radio — ${selectedCountry}`}{' '}
                ({filteredStations.length})
              </h2>
            </div>
            <span className="text-xs text-slate-400">
              Direct Icecast / Shoutcast Streams
            </span>
          </div>

          {loading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {[...Array(8)].map((_, i) => (
                <div key={i} className="h-44 rounded-3xl bg-[#131926] animate-pulse border border-slate-800/80" />
              ))}
            </div>
          ) : filteredStations.length === 0 ? (
            <div className="text-center py-16 p-8 rounded-3xl bg-[#131926] border border-slate-800 text-slate-400">
              <Radio className="w-12 h-12 mx-auto text-slate-600 mb-3" />
              <p className="font-bold text-white text-base">No radio stations found</p>
              <p className="text-xs text-slate-500 mt-1">Try another frequency or name filter.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {filteredStations.map((station, idx) => {
                const isFav = favoriteSlugs.includes(station.slug);
                const isCurrent = activeStation?.slug === station.slug;

                return (
                  <React.Fragment key={station.id || station.slug}>
                  <div
                    onClick={() => handlePlayStation(station)}
                    className={`group rounded-3xl p-5 border transition-all duration-300 flex flex-col justify-between cursor-pointer ${
                      isCurrent
                        ? 'bg-[#181126] border-purple-500/70 shadow-xl shadow-purple-900/20'
                        : 'bg-[#131926] border-slate-800/80 hover:border-purple-500/50 hover:shadow-xl'
                    }`}
                  >
                    <div>
                      {/* Top Header of Card */}
                      <div className="flex items-start justify-between gap-3 mb-4">
                        <div className="w-14 h-14 rounded-2xl bg-gradient-to-b from-slate-900 to-[#0A0D14] p-2 flex items-center justify-center border border-slate-800 group-hover:border-purple-500/40 transition-colors shadow-inner overflow-hidden">
                          {station.logo_url ? (
                            <img
                              src={station.logo_url}
                              alt={station.name}
                              className="w-full h-full object-contain group-hover:scale-110 transition-transform"
                              onError={(e) => {
                                (e.currentTarget as HTMLImageElement).src = '/logo.png';
                              }}
                            />
                          ) : (
                            <Radio className="w-6 h-6 text-purple-400" />
                          )}
                        </div>

                        <div className="flex items-center gap-1.5">
                          {station.frequency && (
                            <span className="px-2.5 py-1 rounded-full text-[11px] font-black bg-purple-600/20 text-purple-300 border border-purple-500/30">
                              {station.frequency}
                            </span>
                          )}
                          <button
                            onClick={(e) => toggleFavorite(e, station.slug)}
                            className="w-7 h-7 rounded-full bg-black/40 flex items-center justify-center text-slate-400 hover:text-pink-500 transition-colors"
                          >
                            <Heart className={`w-3.5 h-3.5 ${isFav ? 'fill-pink-500 text-pink-500' : ''}`} />
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setShareStation(station);
                            }}
                            className="w-7 h-7 rounded-full bg-black/40 flex items-center justify-center text-slate-400 hover:text-purple-300 transition-colors"
                            title={`Share ${station.name}`}
                          >
                            <Share2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Station Title & Details */}
                      <div>
                        <h3 className="font-extrabold text-sm text-white group-hover:text-purple-400 transition-colors line-clamp-1">
                          {station.name}
                        </h3>
                        <p className="text-xs text-slate-400 mt-1 line-clamp-2 leading-relaxed">
                          {station.description || '24/7 Live Radio stream from Kigali, Rwanda.'}
                        </p>
                      </div>
                    </div>

                    {/* Bottom Action Footer */}
                    <div className="mt-4 pt-3 border-t border-slate-800/80 flex items-center justify-between">
                      <span className="text-[11px] text-slate-500 flex items-center gap-1">
                        <Globe className="w-3 h-3" />
                        {station.location || 'Rwanda'}
                      </span>

                      <button className="text-xs font-bold text-purple-400 group-hover:text-purple-300 flex items-center gap-1 transition-colors">
                        <Play className="w-3 h-3 fill-purple-400" />
                        Play Stream
                      </button>
                    </div>
                  </div>
                  {idx % 8 === 4 && (
                    <SmartAdSlot
                      variant="card"
                      format="rectangle"
                      minHeight={180}
                      maxHeight={340}
                      label="Sponsored"
                      rotateSeconds={20}
                    />
                  )}
                  </React.Fragment>
                );
              })}
            </div>
          )}
        </div>

        {/* Bottom inline ad slot */}
        <div className="my-4 max-w-4xl mx-auto w-full">
          <SmartAdSlot format="horizontal" minHeight={70} maxHeight={170} label="Sponsored" />
        </div>

        {/* Non-Logged In Callout Banner */}
        {!user && (
          <div className="p-6 sm:p-8 rounded-3xl bg-gradient-to-r from-purple-950/60 via-[#131926] to-pink-950/60 border border-purple-500/20 flex flex-col md:flex-row items-center justify-between gap-6">
            <div className="space-y-1 text-center md:text-left">
              <h3 className="text-lg font-black text-white">Join BenixSpace for Live Song Requests & Chats</h3>
              <p className="text-xs text-slate-400">
                Register with your WhatsApp phone and country to vote in radio charts, send live studio greetings, and save your presets.
              </p>
            </div>
            <button
              onClick={() => setWizardTarget('radio')}
              className="px-6 py-3 rounded-2xl bg-purple-600 hover:bg-purple-500 text-white font-extrabold text-xs shadow-lg shadow-purple-600/30 whitespace-nowrap transition-all"
            >
              Sign Up in 10 Seconds
            </button>
          </div>
        )}

      </div>

      {/* Access Wizard Modal for Radio Preferences */}
      <AppAccessWizardModal
        isOpen={!!wizardTarget}
        targetAppKey={wizardTarget}
        onClose={() => setWizardTarget(null)}
        onSuccess={() => {
          setWizardTarget(null);
        }}
      />

      <ShareSheet
        open={!!shareStation}
        onClose={() => setShareStation(null)}
        url={shareStation ? stationShareUrl(shareStation) : ''}
        title={shareStation ? `${shareStation.name} — Live Radio on BenixSpace` : 'Live Radio on BenixSpace'}
        text={shareStation?.description}
        imageUrl={shareStation?.logo_url}
      />
    </div>
  );
};
