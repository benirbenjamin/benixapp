export const CHAT_MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB hard limit

export function formatBytes(bytes: number): string {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Compress an image for chat before upload (canvas -> JPEG, target tens/low hundreds of KB)
 */
export async function compressChatImage(file: File, maxDimension = 1280, quality = 0.72): Promise<File> {
  const compress = (dim: number, q: number): Promise<Blob> =>
    new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          let width = img.width;
          let height = img.height;
          if (width > dim || height > dim) {
            if (width > height) {
              height = Math.round((height * dim) / width);
              width = dim;
            } else {
              width = Math.round((width * dim) / height);
              height = dim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, width);
          canvas.height = Math.max(1, height);
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(file);
            return;
          }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => resolve(blob || file), 'image/jpeg', q);
        };
        img.onerror = () => resolve(file);
        img.src = e.target?.result as string;
      };
      reader.onerror = () => resolve(file);
      reader.readAsDataURL(file);
    });

  let blob = await compress(maxDimension, quality);
  if (blob.size > 500 * 1024) {
    blob = await compress(Math.min(maxDimension, 1080), 0.6);
  }
  if (blob.size > 900 * 1024) {
    blob = await compress(Math.min(maxDimension, 900), 0.5);
  }
  const outType = blob.type || 'image/jpeg';
  const ext = outType.includes('png') ? 'png' : outType.includes('webp') ? 'webp' : 'jpg';
  return new File([blob], `chat_image_${Date.now()}.${ext}`, { type: outType });
}

/**
 * Compress a video in the browser using canvas + MediaRecorder (lower resolution & bitrate).
 * Falls back to the original file if the browser cannot re-encode it.
 */
export async function compressChatVideo(
  file: File,
  onProgress?: (percent: number) => void
): Promise<File> {
  if (typeof document === 'undefined' || typeof MediaRecorder === 'undefined') return file;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: File) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      const video = document.createElement('video');
      video.preload = 'auto';
      video.playsInline = true;
      video.muted = false;
      const objectUrl = URL.createObjectURL(file);
      video.src = objectUrl;

      const cleanup = (audioCtx?: AudioContext | null) => {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {}
        try {
          audioCtx?.close().catch(() => {});
        } catch {}
      };

      video.onloadedmetadata = () => {
        let audioCtx: AudioContext | null = null;
        try {
          const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
          const maxWidth = 540;
          const rawW = video.videoWidth || 640;
          const rawH = video.videoHeight || 360;
          const scale = rawW > maxWidth ? maxWidth / rawW : 1;
          const width = Math.max(2, Math.round(rawW * scale));
          const height = Math.max(2, Math.round(rawH * scale));

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            cleanup();
            finish(file);
            return;
          }

          const stream = canvas.captureStream ? canvas.captureStream(24) : null;
          if (!stream) {
            cleanup();
            finish(file);
            return;
          }

          // Capture original audio track (routed only to recorder stream, not speakers)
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
          } catch {
            try {
              video.muted = true;
            } catch {}
          }

          const mimeCandidates = [
            'video/webm;codecs=vp8,opus',
            'video/webm;codecs=vp8',
            'video/webm',
            'video/mp4'
          ];
          let mimeType = '';
          for (const t of mimeCandidates) {
            try {
              if (MediaRecorder.isTypeSupported(t)) {
                mimeType = t;
                break;
              }
            } catch {}
          }
          if (!mimeType) {
            cleanup(audioCtx);
            finish(file);
            return;
          }

          const hasAudio = stream.getAudioTracks().length > 0;
          let recorder: MediaRecorder;
          try {
            recorder = new MediaRecorder(stream, {
              mimeType,
              videoBitsPerSecond: 450000,
              ...(hasAudio ? { audioBitsPerSecond: 48000 } : {})
            });
          } catch {
            cleanup(audioCtx);
            finish(file);
            return;
          }

          const chunks: Blob[] = [];
          recorder.ondataavailable = (e) => {
            if (e.data && e.data.size > 0) chunks.push(e.data);
          };
          recorder.onstop = () => {
            cleanup(audioCtx);
            const blob = new Blob(chunks, { type: mimeType });
            const cleanType = mimeType.split(';')[0];
            const ext = cleanType.includes('mp4') ? 'mp4' : 'webm';
            if (!blob.size) {
              finish(file);
              return;
            }
            const compressed = new File([blob], `chat_video_${Date.now()}.${ext}`, { type: cleanType });
            if (compressed.size > CHAT_MAX_VIDEO_BYTES) {
              finish(file);
              return;
            }
            if (onProgress) onProgress(100);
            // Prefer compressed output if smaller, otherwise keep original
            finish(compressed.size < file.size ? compressed : file);
          };

          let started = false;
          const startRecorder = () => {
            if (started) return;
            started = true;
            try {
              recorder.start(200);
            } catch {
              cleanup(audioCtx);
              finish(file);
              return;
            }
            const renderLoop = () => {
              if (video.paused || video.ended) {
                if (video.ended || video.currentTime >= duration) {
                  try {
                    video.pause();
                  } catch {}
                  if (recorder.state !== 'inactive') {
                    try {
                      recorder.stop();
                    } catch {
                      cleanup(audioCtx);
                      finish(file);
                    }
                  }
                }
                return;
              }
              try {
                ctx.drawImage(video, 0, 0, width, height);
              } catch {}
              if (onProgress && duration > 0) {
                onProgress(Math.min(99, Math.max(0, Math.round((video.currentTime / duration) * 100))));
              }
              requestAnimationFrame(renderLoop);
            };
            renderLoop();
          };

          video.onended = () => {
            try {
              video.pause();
            } catch {}
            if (recorder.state !== 'inactive') {
              try {
                recorder.stop();
              } catch {
                cleanup(audioCtx);
                finish(file);
              }
            }
          };

          video
            .play()
            .then(() => startRecorder())
            .catch(() => {
              cleanup(audioCtx);
              finish(file);
            });
        } catch {
          cleanup(audioCtx);
          finish(file);
        }
      };

      video.onerror = () => {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {}
        finish(file);
      };

      setTimeout(() => {
        if (!settled) {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {}
          finish(file);
        }
      }, 5 * 60 * 1000);
    } catch {
      finish(file);
    }
  });
}
