import React, { useState, useEffect } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useUpload } from '../../context/UploadContext';
import { uploadFileInChunks } from '../../utils/chunkedUpload';
import { notificationSound } from '../../utils/notificationSound';
import {
  X,
  Plus,
  Video,
  Camera,
  Upload,
  DollarSign,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  HardDrive,
  Clock,
  Users,
  ShieldCheck,
  Eye,
  Film,
  Link as LinkIcon,
  Search,
  FileVideo,
  Zap,
  Megaphone
} from 'lucide-react';
import { SubmitAdModal } from './SubmitAdModal';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  initialTab?: 'story' | 'video';
}

/**
 * Client-side Canvas Image Compression
 * Scales image to maximum 1080px and applies 0.75 JPEG compression
 * Drastically reduces memory usage, upload payload, and fits cleanly into PostgreSQL
 */
const compressImage = (file: File, maxDimension = 1080, quality = 0.75): Promise<string> => {
  return new Promise((resolve) => {
    if (!file.type.startsWith('image/')) {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target?.result as string);
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
      return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;
        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(e.target?.result as string);
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const compressedBase64 = canvas.toDataURL('image/jpeg', quality);
        resolve(compressedBase64);
      };
      img.onerror = () => resolve(e.target?.result as string);
      img.src = e.target?.result as string;
    };
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
};

/**
 * Capture an automatic high-definition snapshot frame from a video file
 * Used as automatic video thumbnail if creator doesn't upload a custom one
 */
const generateThumbnailFromVideo = (file: File): Promise<string> => {
  return new Promise((resolve) => {
    try {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.muted = true;
      video.playsInline = true;
      const objectUrl = URL.createObjectURL(file);
      video.src = objectUrl;

      let resolved = false;
      const cleanup = () => {
        if (!resolved) {
          resolved = true;
          URL.revokeObjectURL(objectUrl);
        }
      };

      video.onloadeddata = () => {
        video.currentTime = Math.min(1.5, Math.max(0.2, (video.duration || 3) * 0.2));
      };

      video.onseeked = () => {
        try {
          const canvas = document.createElement('canvas');
          const srcW = video.videoWidth || 640;
          const srcH = video.videoHeight || 360;
          const maxW = 640;
          const scale = srcW > maxW ? maxW / srcW : 1;
          canvas.width = Math.max(1, Math.round(srcW * scale));
          canvas.height = Math.max(1, Math.round(srcH * scale));
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
            cleanup();
            resolve(dataUrl);
            return;
          }
        } catch {}
        cleanup();
        resolve('');
      };

      video.onerror = () => {
        cleanup();
        resolve('');
      };

      setTimeout(() => {
        cleanup();
        resolve('');
      }, 5000);
    } catch {
      resolve('');
    }
  });
};

export const CreateMediaModal: React.FC<Props> = ({ isOpen, onClose, onSuccess, initialTab = 'story' }) => {
  const { user, token, updateProfile } = useAuth();
  const { startUpload } = useUpload();
  const [tab, setTab] = useState<'story' | 'video'>(initialTab);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; error?: boolean } | null>(null);

  useEffect(() => {
    if (isOpen && initialTab) {
      setTab(initialTab);
    }
  }, [isOpen, initialTab]);

  // Story Form State
  const [storyMediaUrl, setStoryMediaUrl] = useState('');
  const [selectedStoryFile, setSelectedStoryFile] = useState<File | null>(null);
  const [storyCaption, setStoryCaption] = useState('');
  const [storyPreview, setStoryPreview] = useState<string | null>(null);
  const [storyDuration, setStoryDuration] = useState<number>(15);
  const [storyTotalDuration, setStoryTotalDuration] = useState<number>(0);
  const [storyClipStart, setStoryClipStart] = useState<number>(0);
  const [isCompressingStory, setIsCompressingStory] = useState<boolean>(false);
  const [showSubmitAd, setShowSubmitAd] = useState<boolean>(false);

  // Video Form State
  const [channelNameInput, setChannelNameInput] = useState(user?.channel_name || user?.name || '');
  const [videoSourceMode, setVideoSourceMode] = useState<'youtube' | 'file'>('youtube');
  const [videoTitle, setVideoTitle] = useState('');
  const [videoDesc, setVideoDesc] = useState('');
  const [videoUrl, setVideoUrl] = useState('');
  const [selectedVideoFile, setSelectedVideoFile] = useState<File | null>(null);
  const [videoCategory, setVideoCategory] = useState('Entertainment & Movies');
  const [isPaidVideo, setIsPaidVideo] = useState(false);
  const [videoPrice, setVideoPrice] = useState('500');
  const [videoThumbnailUrl, setVideoThumbnailUrl] = useState('');
  const [isFetchingYouTube, setIsFetchingYouTube] = useState(false);
  const [selectedVideoFileName, setSelectedVideoFileName] = useState('');
  const [isVideoPortrait, setIsVideoPortrait] = useState(false);
  const [detectedVideoDuration, setDetectedVideoDuration] = useState(60);

  // Video Boost state (target views + budget, 1 view = 8 RWF)
  const [isBoostEnabled, setIsBoostEnabled] = useState(false);
  const [boostTargetViews, setBoostTargetViews] = useState('100');
  const [boostBudget, setBoostBudget] = useState('800');
  const BOOST_COST_PER_VIEW = 8;
  const estimatedBoostViews = isBoostEnabled
    ? Math.floor((parseFloat(boostBudget) || 0) / BOOST_COST_PER_VIEW)
    : 0;

  // Creator Monetization Criteria (loaded live from database)
  const [monetization, setMonetization] = useState<{
    requiredPosts: number;
    currentMonthPosts: number;
    requiredWatchMinutes: number;
    currentMonthWatchMinutes: number;
    monetizationWindowDays: number;
  }>({
    requiredPosts: 10,
    currentMonthPosts: 0,
    requiredWatchMinutes: 300,
    currentMonthWatchMinutes: 0,
    monetizationWindowDays: 30
  });

  useEffect(() => {
    if (isOpen && token) {
      fetch('/api/creator/monetization-status', {
        headers: { Authorization: `Bearer ${token}` }
      })
        .then((res) => res.json())
        .then((data) => {
          if (data.requiredPosts !== undefined || data.requiredWatchMinutes !== undefined) setMonetization(data);
        })
        .catch(() => {});
    }
  }, [isOpen, token]);

  if (!isOpen) return null;

  const formatSecs = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  // Client-Side Video Trimmer and Compressor for 60s Stories
  const trimAndCompressVideo = async (
    file: File,
    startTime: number,
    clipDuration = 60,
    onProgress?: (pct: number) => void
  ): Promise<File> => {
    return new Promise((resolve) => {
      try {
        const video = document.createElement('video');
        video.preload = 'auto';
        video.muted = false;
        video.playsInline = true;
        const objectUrl = URL.createObjectURL(file);
        video.src = objectUrl;

        video.onloadedmetadata = () => {
          let audioCtx: AudioContext | null = null;
          try {
            const width = Math.min(video.videoWidth || 540, 540);
            const height = Math.round((width * (video.videoHeight || 960)) / (video.videoWidth || 540));

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
              URL.revokeObjectURL(objectUrl);
              resolve(file);
              return;
            }

            const stream = canvas.captureStream ? canvas.captureStream(24) : null;
            if (!stream || typeof MediaRecorder === 'undefined') {
              URL.revokeObjectURL(objectUrl);
              resolve(file);
              return;
            }

            // Capture the original audio track so trimmed stories keep sound
            try {
              const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
              if (AudioCtx) {
                audioCtx = new AudioCtx();
                audioCtx.resume().catch(() => {});
                const sourceNode = audioCtx.createMediaElementSource(video);
                const destNode = audioCtx.createMediaStreamDestination();
                sourceNode.connect(destNode);
                destNode.stream.getAudioTracks().forEach((track) => stream.addTrack(track));
              }
            } catch (audioErr) {
              console.warn('Story audio capture unavailable:', audioErr);
            }

            const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
              ? 'video/webm;codecs=vp8,opus'
              : MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
              ? 'video/webm;codecs=vp8'
              : MediaRecorder.isTypeSupported('video/webm')
              ? 'video/webm'
              : 'video/mp4';
            const hasAudio = stream.getAudioTracks().length > 0;

            let recorder: MediaRecorder;
            try {
              recorder = new MediaRecorder(stream, {
                mimeType,
                videoBitsPerSecond: 800000,
                ...(hasAudio ? { audioBitsPerSecond: 128000 } : {})
              });
            } catch {
              URL.revokeObjectURL(objectUrl);
              resolve(file);
              return;
            }

            const chunks: Blob[] = [];
            recorder.ondataavailable = (e) => {
              if (e.data && e.data.size > 0) chunks.push(e.data);
            };

            const targetEnd = Math.min(video.duration, startTime + clipDuration);
            const totalClipTime = Math.max(1, targetEnd - startTime);

            recorder.onstop = () => {
              URL.revokeObjectURL(objectUrl);
              if (audioCtx) audioCtx.close().catch(() => {});
              const blob = new Blob(chunks, { type: mimeType });
              const ext = mimeType.includes('mp4') ? 'mp4' : 'webm';
              const cleanType = mimeType.split(';')[0];
              const trimmedFile = new File([blob], `story_${Date.now()}.${ext}`, { type: cleanType });
              resolve(trimmedFile);
            };

            video.currentTime = startTime;
            video.onseeked = () => {
              video.play().then(() => {
                recorder.start(100);

                const renderLoop = () => {
                  if (video.currentTime >= targetEnd || video.paused || video.ended) {
                    video.pause();
                    if (recorder.state === 'recording') recorder.stop();
                    return;
                  }
                  ctx.drawImage(video, 0, 0, width, height);
                  if (onProgress) {
                    const elapsed = video.currentTime - startTime;
                    const pct = Math.min(100, Math.max(0, Math.round((elapsed / totalClipTime) * 100)));
                    onProgress(pct);
                  }
                  requestAnimationFrame(renderLoop);
                };
                renderLoop();
              }).catch(() => {
                // Autoplay with sound blocked: keep the original file (audio intact)
                URL.revokeObjectURL(objectUrl);
                if (audioCtx) audioCtx.close().catch(() => {});
                resolve(file);
              });
            };
          } catch {
            URL.revokeObjectURL(objectUrl);
            if (audioCtx) audioCtx.close().catch(() => {});
            resolve(file);
          }
        };

        video.onerror = () => {
          URL.revokeObjectURL(objectUrl);
          resolve(file);
        };
      } catch {
        resolve(file);
      }
    });
  };

  // Handle Story File Upload with Fast Preview, Chunk Preparation & 60s Duration Limit
  const handleStoryFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const isVid = file.type.startsWith('video/') || /\.(mp4|webm|mov|ogg)$/i.test(file.name);
    if (isVid) {
      const tempVideo = document.createElement('video');
      tempVideo.preload = 'metadata';
      const objUrl = URL.createObjectURL(file);
      tempVideo.src = objUrl;
      tempVideo.onloadedmetadata = () => {
        URL.revokeObjectURL(objUrl);
        const dur = Math.round(tempVideo.duration || 0);
        setStoryTotalDuration(dur);
        setStoryClipStart(0);
        setStoryDuration(Math.min(60, dur || 15));

        setSelectedStoryFile(file);
        const objectUrl = URL.createObjectURL(file);
        setStoryPreview(objectUrl);
        setStoryMediaUrl(objectUrl);

        if (dur > 60) {
          setStatusMsg({
            text: `Selected video is ${dur}s. Pick your 60-second story cut using the slider or part buttons below. It will be compressed automatically on upload.`
          });
        } else {
          setStatusMsg({
            text: `Video clip ready: "${file.name}" (${dur}s, ${(file.size / (1024 * 1024)).toFixed(1)} MB)`
          });
        }
      };
      tempVideo.onerror = () => {
        URL.revokeObjectURL(objUrl);
        setSelectedStoryFile(file);
        const objectUrl = URL.createObjectURL(file);
        setStoryPreview(objectUrl);
        setStoryMediaUrl(objectUrl);
      };
      return;
    }

    setSelectedStoryFile(file);
    setStoryTotalDuration(0);
    setStoryClipStart(0);
    const objectUrl = URL.createObjectURL(file);
    setStoryPreview(objectUrl);
    setStoryMediaUrl(objectUrl);
    setStatusMsg({
      text: `Photo ready for story broadcast!`
    });
  };

  // Publish 24h Story in Background with Chunked Upload & Live Progress Line
  const handleCreateStory = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    if (!selectedStoryFile && !storyMediaUrl) {
      setStatusMsg({ text: 'Please upload a photo or short clip for your story.', error: true });
      return;
    }

    const title = storyCaption.trim() ? `Story: "${storyCaption.trim().slice(0, 24)}..."` : '24h Story';
    const captionToUpload = storyCaption.trim();
    const fileToUpload = selectedStoryFile;
    const fallbackUrl = storyMediaUrl;

    // Start background upload & close modal so user can browse freely
    startUpload(title, 'story', async (updateProgress) => {
      let finalMediaUrl = fallbackUrl;
      let storyThumbnailDataUrl = '';

      // If local file selected, cut/compress video or optimize photo, then upload in resilient chunks
      if (fileToUpload) {
        let processedFile = fileToUpload;
        const isVidStory = fileToUpload.type.startsWith('video/') || /\.(mp4|webm|mov|ogg)$/i.test(fileToUpload.name);

        if (isVidStory) {
          try {
            storyThumbnailDataUrl = await generateThumbnailFromVideo(processedFile);
          } catch {}
        }

        if (isVidStory && (storyTotalDuration > 60 || fileToUpload.size > 2 * 1024 * 1024)) {
          setIsCompressingStory(true);
          updateProgress(5);
          try {
            processedFile = await trimAndCompressVideo(fileToUpload, storyClipStart, Math.min(60, storyTotalDuration || 60), (pct) => {
              updateProgress(Math.round(5 + pct * 0.2));
            });
          } catch (e) {
            console.warn('Story video trim note:', e);
          } finally {
            setIsCompressingStory(false);
          }
        }

        updateProgress(25);
        try {
          finalMediaUrl = await uploadFileInChunks(processedFile, {
            folder: 'stories',
            onProgress: (pct) => updateProgress(Math.round(25 + pct * 0.65))
          });
        } catch (uploadErr: any) {
          console.error('Story chunked upload error:', uploadErr);
          throw new Error('Failed to upload media: ' + (uploadErr?.message || 'Please check your connection and retry.'));
        }
      }

      updateProgress(88);
      const isVidStory = (fileToUpload && fileToUpload.type.startsWith('video/')) ||
        (fileToUpload && /\.(mp4|webm|mov|ogg)$/i.test(fileToUpload.name)) ||
        finalMediaUrl.startsWith('data:video') ||
        /\.(mp4|webm|mov|ogg)(\?.*)?$/i.test(finalMediaUrl);

      const authToken = token || localStorage.getItem('benix_auth_token') || localStorage.getItem('benix_admin_token');
      const res = await fetch('/api/stories', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({
          mediaUrl: finalMediaUrl,
          caption: captionToUpload,
          mediaType: isVidStory ? 'video' : 'image',
          duration: isVidStory ? (storyDuration || 15) : undefined,
          thumbnailUrl: storyThumbnailDataUrl || undefined
        })
      });

      updateProgress(96);
      const text = await res.text();
      let data: any = {};
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(text.slice(0, 150) || 'Server returned invalid response');
      }

      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to publish story');
      }

      updateProgress(100);
      if (onSuccess) {
        try {
          onSuccess();
        } catch (err) {
          console.error('onSuccess callback notice:', err);
        }
      }
      return data;
    });

    onClose();
  };

  // Extract 11-Character YouTube Video ID (Standard, Shortened, and Shorts)
  const extractYouTubeId = (rawUrl: string): string | null => {
    if (!rawUrl) return null;
    const trimmed = rawUrl.trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
    const match = trimmed.match(
      /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|v\/|e\/)|youtube-nocookie\.com\/embed\/)([a-zA-Z0-9_-]{11})/i
    );
    return match ? match[1] : null;
  };

  // Fetch YouTube Metadata (Title, Author, Thumbnail) automatically via oEmbed
  const fetchYouTubeInfo = async (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return;

    const vidId = extractYouTubeId(trimmed);
    if (vidId) {
      setVideoThumbnailUrl(`https://img.youtube.com/vi/${vidId}/hqdefault.jpg`);
      if (trimmed.includes('/shorts/')) {
        setIsVideoPortrait(true);
        setVideoCategory('Trending Shorts');
      }
    }

    setIsFetchingYouTube(true);
    setStatusMsg({ text: 'Fetching YouTube title, description and thumbnail...' });

    try {
      const canonicalUrl = vidId ? `https://www.youtube.com/watch?v=${vidId}` : trimmed;
      let fetchedTitle = '';
      let fetchedAuthor = '';
      let fetchedThumb = vidId ? `https://img.youtube.com/vi/${vidId}/hqdefault.jpg` : '';

      // 1. Try official YouTube oEmbed API
      try {
        const ytRes = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`);
        if (ytRes.ok) {
          const ytData = await ytRes.json();
          fetchedTitle = ytData.title || '';
          fetchedAuthor = ytData.author_name || '';
          if (ytData.thumbnail_url) fetchedThumb = ytData.thumbnail_url;
        }
      } catch {}

      // 2. Fallback to noembed if title not obtained
      if (!fetchedTitle) {
        try {
          const noembedRes = await fetch(`https://noembed.com/embed?url=${encodeURIComponent(canonicalUrl)}`);
          if (noembedRes.ok) {
            const noembedData = await noembedRes.json();
            fetchedTitle = noembedData.title || '';
            fetchedAuthor = noembedData.author_name || '';
            if (noembedData.thumbnail_url) fetchedThumb = noembedData.thumbnail_url;
          }
        } catch {}
      }

      if (fetchedTitle) {
        setVideoTitle(fetchedTitle);
      }
      if (fetchedAuthor) {
        setVideoDesc(`Video by ${fetchedAuthor} — broadcasted on Benix.Space.`);
      }
      if (fetchedThumb) {
        setVideoThumbnailUrl(fetchedThumb);
      }

      if (fetchedTitle || vidId) {
        setStatusMsg({ text: '✨ Details loaded! You can freely edit the title and description below.' });
      } else {
        setStatusMsg({ text: 'Please enter a title for this video.' });
      }
    } catch {
      if (vidId) {
        setStatusMsg({ text: 'YouTube link detected. Please enter a title.' });
      }
    } finally {
      setIsFetchingYouTube(false);
    }
  };

  // Handle local video file selection
  const handleLocalVideoChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setSelectedVideoFile(file);
    setSelectedVideoFileName(file.name);
    // Use cleaned file name as initial title if empty
    if (!videoTitle) {
      const cleanName = file.name.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ');
      setVideoTitle(cleanName);
    }
    // Create object URL for local streaming/preview
    const objectUrl = URL.createObjectURL(file);
    setVideoUrl(objectUrl);
    setStatusMsg({ text: `Generating snapshot thumbnail from "${file.name}"...` });

    // Automatically generate snapshot thumbnail and detect portrait aspect ratio & duration from video frame
    try {
      const tempVideo = document.createElement('video');
      tempVideo.preload = 'metadata';
      const objUrl = URL.createObjectURL(file);
      tempVideo.src = objUrl;
      tempVideo.onloadedmetadata = () => {
        URL.revokeObjectURL(objUrl);
        const w = tempVideo.videoWidth || 0;
        const h = tempVideo.videoHeight || 0;
        const isPortrait = h > w;
        const dur = Math.round(tempVideo.duration || 60);
        setIsVideoPortrait(isPortrait);
        setDetectedVideoDuration(dur);
        if (isPortrait) {
          setVideoCategory((prev) => (prev === 'Entertainment & Movies' ? 'Trending Shorts' : prev));
        }
      };
      tempVideo.onerror = () => URL.revokeObjectURL(objUrl);
    } catch {}

    generateThumbnailFromVideo(file).then((snapshot) => {
      if (snapshot) {
        setVideoThumbnailUrl(snapshot);
        setStatusMsg({ text: `✓ Auto-generated thumbnail from "${file.name}"!` });
      } else {
        setStatusMsg({ text: `Selected local video: "${file.name}" (${(file.size / (1024 * 1024)).toFixed(1)} MB)` });
      }
    });
  };

  // Handle custom user-uploaded video thumbnail
  const handleCustomThumbnailChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImage(file, 1280, 0.82);
      if (compressed) {
        setVideoThumbnailUrl(compressed);
        setStatusMsg({ text: `✓ Custom thumbnail selected: "${file.name}"` });
      }
    } catch (err) {
      console.warn('Thumbnail upload error:', err);
    }
  };

  // Handle Video Broadcast submission (YouTube-Only System)
  const handleUploadVideo = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);

    if (!channelNameInput.trim()) {
      setStatusMsg({ text: 'Please set your Creator Channel Name first before publishing videos.', error: true });
      return;
    }

    const ytId = extractYouTubeId(videoUrl);
    if (!ytId) {
      setStatusMsg({ text: 'Please enter a valid YouTube video URL or Shorts link (e.g. https://youtu.be/... or https://youtube.com/watch?v=...)', error: true });
      return;
    }

    if (!videoTitle.trim()) {
      setStatusMsg({ text: 'Video Title is required.', error: true });
      return;
    }

    // Capture parameters for background upload
    const titleToUpload = videoTitle.trim();
    const descToUpload = videoDesc.trim();
    const categoryToUpload = videoCategory;
    const isPaidToUpload = isPaidVideo;
    const priceToUpload = isPaidVideo ? parseFloat(videoPrice) || 0 : 0;
    const channelNameToUpdate = channelNameInput.trim();
    const thumbToUpload = videoThumbnailUrl.trim() || `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
    const formattedUrl = `https://www.youtube-nocookie.com/embed/${ytId}`;
    const boostTargetViewsToUpload = isBoostEnabled ? (parseInt(boostTargetViews) || 0) : 0;
    const boostBudgetToUpload = isBoostEnabled ? (parseFloat(boostBudget) || 0) : 0;

    // Start background upload & close modal so user can browse anywhere
    startUpload(titleToUpload, 'video', async (updateProgress) => {
      updateProgress(20);

      // Save channel name if changed
      if (channelNameToUpdate !== user?.channel_name) {
        await updateProfile({ channel_name: channelNameToUpdate }).catch(() => {});
      }

      updateProgress(50);

      // 1. Post to module videos endpoint
      await fetch('/api/modules/videos', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          title: titleToUpload,
          description: descToUpload,
          videoUrl: formattedUrl,
          embedUrl: formattedUrl,
          thumbnailUrl: thumbToUpload,
          youtubeId: ytId,
          category: categoryToUpload,
          price: priceToUpload,
          channelName: channelNameToUpdate || user?.channel_name || user?.name,
          channelAvatar: user?.avatar_url || (user as any)?.app_profiles?.avatar || '/logo.png',
          isPortrait: isVideoPortrait,
          duration: detectedVideoDuration
        })
      }).catch(() => {});

      updateProgress(80);

      // 2. Also record in user video uploads
      const res = await fetch('/api/videos/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          title: titleToUpload,
          description: descToUpload,
          videoUrl: formattedUrl,
          embedUrl: formattedUrl,
          thumbnailUrl: thumbToUpload,
          youtubeId: ytId,
          category: categoryToUpload,
          price: priceToUpload,
          channelName: channelNameToUpdate || user?.channel_name || user?.name,
          channelAvatar: user?.avatar_url || (user as any)?.app_profiles?.avatar || '/logo.png',
          isPortrait: isVideoPortrait,
          duration: detectedVideoDuration,
          targetViews: boostTargetViewsToUpload,
          budget: boostBudgetToUpload,
          isBoosted: isBoostEnabled
        })
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to upload video');
      }

      updateProgress(100);
      if (onSuccess) {
        try {
          onSuccess();
        } catch (err) {
          console.error('onSuccess callback notice:', err);
        }
      }
      return data;
    });

    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/85 backdrop-blur-md animate-in fade-in duration-200">
      <div className="bg-[#0F1420] rounded-3xl shadow-2xl border border-slate-800 w-full max-w-lg overflow-hidden flex flex-col max-h-[92vh] text-white font-sans">
        
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-800 flex items-center justify-between bg-[#131926]">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-600 text-white flex items-center justify-center shadow-md">
              <Plus className="w-6 h-6 stroke-[2.5]" />
            </div>
            <div>
              <h3 className="text-base font-black text-white">Create on Benix.Space</h3>
              <p className="text-[11px] text-slate-400">Share 24h stories and broadcast YouTube videos</p>
            </div>
          </div>
          <button onClick={onClose} className="p-2 text-slate-400 hover:text-white rounded-full hover:bg-slate-800/60 transition-colors">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Controls: Story vs Video */}
        <div className="px-6 flex gap-2 border-b border-slate-800 pb-3 pt-3">
          <button
            onClick={() => { setTab('story'); setStatusMsg(null); }}
            className={`flex-1 py-2.5 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 ${
              tab === 'story'
                ? 'bg-gradient-to-r from-rose-500 to-pink-600 text-white shadow-lg shadow-rose-600/30'
                : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
            }`}
          >
            <Camera className="w-4 h-4" />
            <span>Post Story (24h)</span>
          </button>
          <button
            onClick={() => { setTab('video'); setStatusMsg(null); }}
            className={`flex-1 py-2.5 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 ${
              tab === 'video'
                ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-lg shadow-blue-600/30'
                : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
            }`}
          >
            <Video className="w-4 h-4" />
            <span>Broadcast Video</span>
          </button>
        </div>

        {/* Submit Ad Modal (opens from the Submit Ad action) */}
        <SubmitAdModal
          isOpen={showSubmitAd}
          onClose={() => setShowSubmitAd(false)}
          onOpenWallet={() => setShowSubmitAd(false)}
        />

        {/* Body Container */}
        <div className="p-6 overflow-y-auto flex-1 space-y-4">
          {statusMsg && (
            <div className={`p-3 rounded-xl text-xs flex items-center gap-2 ${statusMsg.error ? 'bg-red-950/60 text-red-200 border border-red-500/40' : 'bg-emerald-950/60 text-emerald-200 border border-emerald-500/40'}`}>
              {statusMsg.error ? <AlertCircle className="w-4 h-4 shrink-0 text-red-400" /> : <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />}
              <span>{statusMsg.text}</span>
            </div>
          )}

          {/* Submit Ad for getting leads */}
          <div className="p-3.5 rounded-2xl bg-gradient-to-r from-amber-950/60 to-[#121824] border border-amber-500/30 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Megaphone className="w-5 h-5 text-amber-400 shrink-0" />
              <div>
                <p className="text-xs font-bold text-white">Submit ad for getting leads</p>
                <p className="text-[10px] text-slate-400">Promote your business across BenixSpace.</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowSubmitAd(true)}
              className="px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-[11px] font-black shrink-0"
            >
              Submit Ad
            </button>
          </div>

          {/* TAB 1: POST STORY (With Canvas Compression) */}
          {tab === 'story' && (
            <form onSubmit={handleCreateStory} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-2">
                  Story Photo or Short Video Clip *
                </label>
                <div className="border-2 border-dashed border-slate-700 rounded-2xl p-4 text-center hover:border-pink-500 transition-colors bg-[#121824] relative overflow-hidden">
                  {storyPreview ? (
                    <div className="relative max-h-64 h-64 w-full mx-auto rounded-xl overflow-hidden shadow-lg border border-slate-700 bg-black flex items-center justify-center">
                      {(selectedStoryFile?.type.startsWith('video/') ||
                        (selectedStoryFile && /\.(mp4|webm|mov|ogg)$/i.test(selectedStoryFile.name)) ||
                        storyPreview.startsWith('data:video') ||
                        /\.(mp4|webm|mov|ogg)(\?.*)?$/i.test(storyPreview)) ? (
                        <video
                          id="story-preview-video"
                          src={storyPreview}
                          autoPlay
                          muted
                          playsInline
                          loop
                          controls
                          onTimeUpdate={(e) => {
                            const vid = e.currentTarget;
                            if (storyTotalDuration > 60 && vid.currentTime >= storyClipStart + 60) {
                              vid.currentTime = storyClipStart;
                            }
                          }}
                          className="w-full h-full object-contain"
                        />
                      ) : (
                        <img src={storyPreview} alt="Story Preview" className="w-full h-full object-contain" />
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setStoryPreview(null);
                          setStoryMediaUrl('');
                          setSelectedStoryFile(null);
                          setStoryTotalDuration(0);
                          setStoryClipStart(0);
                        }}
                        className="absolute top-2 right-2 p-1.5 rounded-full bg-black/70 text-white hover:bg-black transition-colors z-10"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  ) : (
                    <label className="cursor-pointer block py-6">
                      <Camera className="w-8 h-8 text-pink-400 mx-auto mb-2" />
                      <span className="text-xs font-bold text-white block">Click to select photo or clip</span>
                      <span className="text-[10px] text-slate-400 block mt-1">
                        Automatically compressed to high-efficiency format (max 1080px)
                      </span>
                      <input
                        type="file"
                        accept="image/*,video/*"
                        onChange={handleStoryFileChange}
                        className="hidden"
                      />
                    </label>
                  )}
                </div>

                {/* 60-Second Video Part Selection Slider */}
                {selectedStoryFile && storyTotalDuration > 60 && (
                  <div className="mt-3 p-3.5 bg-slate-900 border border-pink-500/30 rounded-2xl space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-pink-300 flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5" />
                        <span>Select 60-Second Story Segment</span>
                      </span>
                      <span className="font-mono text-[11px] text-pink-400 font-bold">
                        {formatSecs(storyClipStart)} - {formatSecs(Math.min(storyTotalDuration, storyClipStart + 60))} (60s max)
                      </span>
                    </div>

                    {/* Quick Part Buttons */}
                    <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                      <span className="text-[10px] text-slate-400 font-semibold shrink-0">Parts:</span>
                      {Array.from({ length: Math.ceil(storyTotalDuration / 60) }).map((_, idx) => {
                        const start = idx * 60;
                        const end = Math.min(storyTotalDuration, start + 60);
                        const isActive = Math.abs(storyClipStart - start) < 5;
                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => {
                              const newStart = Math.min(start, Math.max(0, storyTotalDuration - 60));
                              setStoryClipStart(newStart);
                              const vid = document.getElementById('story-preview-video') as HTMLVideoElement;
                              if (vid) vid.currentTime = newStart;
                            }}
                            className={`px-2.5 py-1 rounded-lg text-[10px] font-bold shrink-0 transition ${
                              isActive
                                ? 'bg-pink-600 text-white shadow'
                                : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                            }`}
                          >
                            Part {idx + 1} ({formatSecs(start)} - {formatSecs(end)})
                          </button>
                        );
                      })}
                    </div>

                    {/* Timeline Scrub Slider */}
                    <input
                      type="range"
                      min="0"
                      max={Math.max(0, storyTotalDuration - 60)}
                      step="1"
                      value={storyClipStart}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setStoryClipStart(val);
                        const vid = document.getElementById('story-preview-video') as HTMLVideoElement;
                        if (vid) vid.currentTime = val;
                      }}
                      className="w-full h-2 bg-slate-800 rounded-lg appearance-none cursor-pointer accent-pink-500"
                    />

                    <p className="text-[10px] text-slate-400 italic">
                      Drag the slider to adjust your 60-second cut. Upon upload, the video will be cut and compressed automatically.
                    </p>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-1">
                  Story Caption
                </label>
                <input
                  type="text"
                  value={storyCaption}
                  onChange={(e) => setStoryCaption(e.target.value)}
                  placeholder="Add an engaging caption to your story..."
                  className="w-full px-4 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs focus:outline-none focus:border-pink-500"
                />
              </div>

              <div className="p-3 rounded-2xl bg-pink-500/10 border border-pink-500/20 text-[11px] text-pink-300 flex items-center gap-2">
                <Clock className="w-4 h-4 shrink-0 text-pink-400" />
                <span>Your story will appear in the top Stories Bar on the homepage for 24 hours.</span>
              </div>

              <button
                type="submit"
                disabled={loading || !storyMediaUrl}
                className="w-full py-3.5 rounded-xl bg-gradient-to-r from-rose-500 to-pink-600 hover:from-rose-400 hover:to-pink-500 text-white font-bold text-xs shadow-lg shadow-rose-600/30 transition-all disabled:opacity-50"
              >
                {loading ? 'Publishing Story...' : 'Publish Story to Homepage'}
              </button>
            </form>
          )}

          {/* TAB 2: BROADCAST YOUTUBE VIDEO */}
          {tab === 'video' && (
            <form onSubmit={handleUploadVideo} className="space-y-4">
              
              {/* Single YouTube Video Input (Standard, Shortened, or Shorts) */}
              <div>
                <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-1">
                  YouTube Video or Shorts URL *
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={videoUrl}
                    onChange={(e) => {
                      const val = e.target.value;
                      setVideoUrl(val);
                      const id = extractYouTubeId(val);
                      if (id) {
                        setVideoThumbnailUrl(`https://img.youtube.com/vi/${id}/hqdefault.jpg`);
                        if (val.includes('/shorts/')) {
                          setIsVideoPortrait(true);
                          setVideoCategory('Trending Shorts');
                        }
                        fetchYouTubeInfo(val);
                      }
                    }}
                    onPaste={(e) => {
                      const pasted = e.clipboardData.getData('text');
                      if (pasted) {
                        const id = extractYouTubeId(pasted);
                        if (id) {
                          setVideoUrl(pasted);
                          setVideoThumbnailUrl(`https://img.youtube.com/vi/${id}/hqdefault.jpg`);
                          if (pasted.includes('/shorts/')) {
                            setIsVideoPortrait(true);
                            setVideoCategory('Trending Shorts');
                          }
                          setTimeout(() => fetchYouTubeInfo(pasted), 30);
                        }
                      }
                    }}
                    onBlur={() => fetchYouTubeInfo(videoUrl)}
                    placeholder="https://youtu.be/... or https://youtube.com/watch?v=... or /shorts/..."
                    required
                    className="flex-1 px-4 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500 font-mono"
                  />
                  <button
                    type="button"
                    disabled={isFetchingYouTube || !videoUrl.trim()}
                    onClick={() => fetchYouTubeInfo(videoUrl)}
                    className="px-3.5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs flex items-center gap-1.5 shrink-0 transition-colors disabled:opacity-50"
                  >
                    <Search className="w-3.5 h-3.5" />
                    <span>{isFetchingYouTube ? 'Fetching...' : 'Fetch Info'}</span>
                  </button>
                </div>
                <span className="text-[10px] text-slate-400 mt-1 block">
                  Accepts Standard, Shortened, and Shorts URLs — Title, duration, and thumbnail are auto-extracted.
                </span>
              </div>

              {/* Video Thumbnail (Auto-Generated Snapshot / Upload Custom / YouTube) */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider">
                    Video Thumbnail
                  </label>
                  <label className="text-[11px] text-blue-400 hover:text-blue-300 font-bold cursor-pointer flex items-center gap-1 transition-colors">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Upload Custom Thumbnail</span>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={handleCustomThumbnailChange}
                      className="hidden"
                    />
                  </label>
                </div>

                {videoThumbnailUrl ? (
                  <div className="flex items-center gap-3 p-3 bg-[#131926] border border-slate-800 rounded-2xl relative group">
                    <img
                      src={videoThumbnailUrl}
                      alt="Thumbnail Preview"
                      className="w-24 aspect-video rounded-xl object-cover border border-slate-700 shrink-0 shadow-md"
                    />
                    <div className="flex-1 min-w-0">
                      <span className="text-[10px] text-emerald-400 font-black uppercase tracking-wider block flex items-center gap-1">
                        <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                        {videoThumbnailUrl.startsWith('data:') ? 'Generated from Video / Custom Image' : 'Thumbnail Ready'}
                      </span>
                      <p className="text-xs font-bold text-white truncate mt-0.5">{videoTitle || 'Active Video Broadcast'}</p>
                      <label className="text-[10px] text-slate-400 hover:text-white cursor-pointer inline-block mt-1 underline">
                        Change image
                        <input
                          type="file"
                          accept="image/*"
                          onChange={handleCustomThumbnailChange}
                          className="hidden"
                        />
                      </label>
                    </div>
                  </div>
                ) : (
                  <label className="flex items-center justify-center gap-2 p-4 border border-dashed border-slate-700 rounded-2xl cursor-pointer hover:border-blue-500 bg-[#121824] transition-all">
                    <Camera className="w-4 h-4 text-blue-400" />
                    <span className="text-xs font-bold text-slate-300">Upload custom thumbnail (or automatically snapshot first frame)</span>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={handleCustomThumbnailChange}
                      className="hidden"
                    />
                  </label>
                )}
              </div>

              {/* Creator Channel Name Requirement */}
              <div>
                <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-1">
                  Creator Channel Name *
                </label>
                <div className="relative">
                  <Sparkles className="absolute left-3 top-2.5 w-4 h-4 text-purple-400" />
                  <input
                    type="text"
                    value={channelNameInput}
                    onChange={(e) => setChannelNameInput(e.target.value)}
                    placeholder="e.g. KigaliBeats, Isibo Creator, or @channel"
                    required
                    className="w-full pl-9 pr-4 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs focus:outline-none focus:border-purple-500 font-bold"
                  />
                </div>
                <span className="text-[10px] text-slate-400 mt-1 block">Your creator identity for this broadcast.</span>
              </div>

              {/* Editable Video Title */}
              <div>
                <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-1">
                  Video Title * (Editable)
                </label>
                <input
                  type="text"
                  value={videoTitle}
                  onChange={(e) => setVideoTitle(e.target.value)}
                  placeholder="e.g. Rwandan Premier League Highlights"
                  required
                  className="w-full px-4 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500 font-medium"
                />
              </div>

              {/* Editable Video Description */}
              <div>
                <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-1">
                  Video Description (Editable)
                </label>
                <textarea
                  rows={2}
                  value={videoDesc}
                  onChange={(e) => setVideoDesc(e.target.value)}
                  placeholder="Describe your video broadcast..."
                  className="w-full px-4 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-300 uppercase tracking-wider mb-1">
                  Broadcast Category
                </label>
                <select
                  value={videoCategory}
                  onChange={(e) => setVideoCategory(e.target.value)}
                  className="w-full px-3 py-2.5 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-xs focus:outline-none focus:border-blue-500 font-medium"
                >
                  <option value="Gospel & Choirs">Gospel & Choirs</option>
                  <option value="Series & Comedy">Series & Comedy</option>
                  <option value="Culture & Documentaries">Culture & Documentaries</option>
                  <option value="Music & Shows">Music & Shows</option>
                  <option value="Entertainment & Movies">Entertainment & Movies</option>
                  <option value="Sports">Sports Highlights</option>
                  <option value="Live TV">Live TV & News</option>
                </select>
              </div>

              {/* Pricing & Monetization Section */}
              <div className="p-4 rounded-2xl bg-[#121824] border border-slate-700 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <h4 className="text-xs font-extrabold text-white flex items-center gap-1.5">
                      <DollarSign className="w-4 h-4 text-emerald-400" />
                      Sell Video on Platform (Pay-to-Watch)
                    </h4>
                    <p className="text-[10px] text-slate-400">Users pay from their central wallet to unlock this video</p>
                  </div>
                  <input
                    type="checkbox"
                    id="paidVideoCheck"
                    checked={isPaidVideo}
                    onChange={(e) => setIsPaidVideo(e.target.checked)}
                    className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500"
                  />
                </div>

                {isPaidVideo && (
                  <div className="pt-2">
                    <label className="block text-[11px] font-bold text-slate-300 uppercase mb-1">
                      Price per Video Unlock (RWF)
                    </label>
                    <input
                      type="number"
                      value={videoPrice}
                      onChange={(e) => setVideoPrice(e.target.value)}
                      placeholder="e.g. 500"
                      className="w-full px-4 py-2 rounded-xl bg-[#161D2E] border border-slate-700 text-emerald-400 font-bold text-sm focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                )}
              </div>

              {/* Monthly Posts & Watch Minutes Monetization Criteria Card */}
              <div className="p-4 rounded-2xl bg-gradient-to-br from-[#162032] to-[#0E1524] border border-blue-500/30 space-y-2">
                <div className="flex items-center justify-between text-xs font-bold text-slate-300">
                  <span className="flex items-center gap-1.5 text-blue-400">
                    <Sparkles className="w-4 h-4" />
                    Ad Revenue Monetization Program
                  </span>
                  <span className="text-[10px] bg-blue-500/20 text-blue-300 px-2 py-0.5 rounded-full font-mono">
                    Criteria
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-3 text-[11px] pt-1">
                  <div className="p-2.5 rounded-xl bg-[#0F1420] border border-slate-800">
                    <span className="text-slate-400 block text-[10px]">Stories / Videos Posted ({monetization.monetizationWindowDays || 30}d)</span>
                    <strong className="text-white text-xs">{monetization.currentMonthPosts ?? 0}</strong>
                    <span className="text-slate-400"> / {monetization.requiredPosts ?? 10} posts</span>
                    <div className="w-full h-1.5 bg-slate-800 rounded-full mt-1.5 overflow-hidden">
                      <div
                        className="h-full bg-blue-500 rounded-full"
                        style={{ width: `${Math.min(100, ((monetization.currentMonthPosts ?? 0) / Math.max(1, monetization.requiredPosts ?? 10)) * 100)}%` }}
                      />
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-[#0F1420] border border-slate-800">
                    <span className="text-slate-400 block text-[10px]">Watch Minutes on Your Posts</span>
                    <strong className="text-white text-xs">{monetization.currentMonthWatchMinutes ?? 0}</strong>
                    <span className="text-slate-400"> / {monetization.requiredWatchMinutes ?? 300} min</span>
                    <div className="w-full h-1.5 bg-slate-800 rounded-full mt-1.5 overflow-hidden">
                      <div
                        className="h-full bg-emerald-500 rounded-full"
                        style={{ width: `${Math.min(100, ((monetization.currentMonthWatchMinutes ?? 0) / Math.max(1, monetization.requiredWatchMinutes ?? 300)) * 100)}%` }}
                      />
                    </div>
                  </div>
                </div>
                <p className="text-[10px] text-slate-400 pt-1">
                  Post at least {monetization.requiredPosts ?? 10} stories/videos and earn {monetization.requiredWatchMinutes ?? 300} watch minutes on those posts within {monetization.monetizationWindowDays || 30} days to unlock ad revenue paid automatically to your central wallet.
                </p>
              </div>

              {/* Video Boost: target views + budget (1 view = 8 RWF) */}
              <div className="p-4 rounded-2xl bg-[#0E1524] border border-amber-500/30 space-y-3">
                <label className="flex items-center justify-between cursor-pointer">
                  <span className="flex items-center gap-2 text-xs font-bold text-amber-400">
                    <Zap className="w-4 h-4" />
                    Boost Video & Share-to-Earn
                  </span>
                  <input
                    type="checkbox"
                    checked={isBoostEnabled}
                    onChange={(e) => setIsBoostEnabled(e.target.checked)}
                    className="w-4 h-4 accent-amber-500"
                  />
                </label>

                {isBoostEnabled && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">Target Views</label>
                        <input
                          type="number"
                          min="1"
                          value={boostTargetViews}
                          onChange={(e) => setBoostTargetViews(e.target.value)}
                          className="w-full px-3 py-2 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-sm focus:outline-none focus:border-amber-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">Budget (RWF)</label>
                        <input
                          type="number"
                          min="8"
                          step="8"
                          value={boostBudget}
                          onChange={(e) => setBoostBudget(e.target.value)}
                          className="w-full px-3 py-2 rounded-xl bg-[#161D2E] border border-slate-700 text-white text-sm focus:outline-none focus:border-amber-500"
                        />
                      </div>
                    </div>
                    <p className="text-[11px] text-emerald-400 font-bold">
                      Estimated views: {estimatedBoostViews.toLocaleString()} views
                    </p>
                    <p className="text-[10px] text-slate-400">
                      Your budget is deducted now. Sharers earn a reward for every verified watch. Boosted video disappears when budget or views are exhausted.
                    </p>
                  </>
                )}
              </div>

              <button
                type="submit"
                disabled={loading || !videoTitle.trim() || !videoUrl.trim()}
                className="w-full py-3.5 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold text-xs shadow-lg shadow-blue-600/30 transition-all disabled:opacity-50"
              >
                {loading ? 'Broadcasting Video...' : isBoostEnabled ? `Boost Video (${estimatedBoostViews.toLocaleString()} views)` : 'Broadcast Video to Creator Hub'}
              </button>
            </form>
          )}

        </div>

      </div>
    </div>
  );
};
