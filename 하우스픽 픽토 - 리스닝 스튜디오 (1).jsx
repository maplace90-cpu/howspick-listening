import React, { useState, useEffect, useRef } from 'react';

// ============================================================================
// 1. 공통 아이콘 & 유틸리티
// ============================================================================
const IconLeft = ({ className = 'w-5 h-5' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="15 18 9 12 15 6" />
  </svg>
);

const IconRight = ({ className = 'w-5 h-5' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="9 18 15 12 9 6" />
  </svg>
);

const stripWeekPrefix = (title = '') => {
  if (!title) return 'Worksheet';
  return String(title).replace(/^\d+주차\s*[---:]?\s*/g, '').trim() || title;
};

const apiKey = ""; // 런타임 환경에서 자동 제공
const GEMINI_KEY_STORAGE_KEY = 'pictoSpeak_temp_gemini_api_key';

const getRuntimeApiKey = () => {
  if (apiKey && String(apiKey).trim()) return String(apiKey).trim();
  try {
    return String(window.localStorage.getItem(GEMINI_KEY_STORAGE_KEY) || '').trim();
  } catch (e) {
    return '';
  }
};

// [정적 자산 매핑] GitHub/Vercel의 public/images/listening/ 폴더에 52주 사진을 넣어두면 API 없이도 즉시 표시
const DEFAULT_LISTENING_IMAGES = {
  beginner: {
    '1주차 At the Restaurant': '/images/listening/beg-01.jpg',
    '2주차 At the Cafe': '/images/listening/beg-02.jpg'
  },
  intermediate: {
    '1주차 At the Restaurant': '/images/listening/int-01.jpg'
  }
};

// 주차 제목(예: '1주차 At the Cafe')에서 앞자리 번호를 뽑아 자동 정적 경로 생성
const getAutoStaticListeningImage = (levelKey = 'beginner', weekTitle = '') => {
  const exact = DEFAULT_LISTENING_IMAGES?.[levelKey]?.[weekTitle];
  if (exact) return exact;
  const match = String(weekTitle || '').match(/(\d+)\s*주차/);
  if (!match) return null;
  const num = String(parseInt(match[1], 10)).padStart(2, '0');
  const prefix = levelKey === 'intermediate' ? 'int' : 'beg';
  return `/images/listening/${prefix}-${num}.jpg`;
};

// ============================================================================
// 2. 원어민 음성 엔진 (Gemini 2.5 Flash TTS 'Kore' + 2단계 캐시 + 폴백)
// ============================================================================
const audioMemoryCache = { current: new Map() };
const audioInFlightMap = new Map();
let activeSoftAudio = null;
let activeSpeechSeq = 0;

const getAudioCacheKey = (text, voiceName = 'Kore') => `${voiceName}::${String(text || '').trim()}`;

const openAudioIdb = () =>
  new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = window.indexedDB.open('PictoSpeakAudioCacheDB', 1);
    req.onupgradeneeded = (e) => {
      const idb = e.target.result;
      if (!idb.objectStoreNames.contains('audioBlobs')) {
        idb.createObjectStore('audioBlobs');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const getCachedAudioBlobFromIdb = async (cacheKey) => {
  try {
    const idb = await openAudioIdb();
    return await new Promise((resolve) => {
      const tx = idb.transaction('audioBlobs', 'readonly');
      const req = tx.objectStore('audioBlobs').get(cacheKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch (e) {
    return null;
  }
};

const saveAudioBlobToIdb = async (cacheKey, blob) => {
  try {
    const idb = await openAudioIdb();
    await new Promise((resolve) => {
      const tx = idb.transaction('audioBlobs', 'readwrite');
      tx.objectStore('audioBlobs').put(blob, cacheKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch (e) {}
};

const fetchTtsWithRetry = async (url, options, retries = 2, delay = 600) => {
  try {
    const response = await fetch(url, options);
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    return response;
  } catch (error) {
    if (retries > 0) {
      await new Promise((res) => setTimeout(res, delay));
      return fetchTtsWithRetry(url, options, retries - 1, delay * 2);
    }
    throw error;
  }
};

const base64ToArrayBufferTts = (base64) => {
  const binaryString = window.atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
};

const pcm16ToWavBlob = (pcm16, sampleRate = 24000) => {
  const numChannels = 1;
  const byteRate = sampleRate * numChannels * 2;
  const blockAlign = numChannels * 2;
  const wavHeader = new ArrayBuffer(44);
  const view = new DataView(wavHeader);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcm16.byteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcm16.byteLength, true);
  const wavBytes = new Uint8Array(44 + pcm16.byteLength);
  wavBytes.set(new Uint8Array(wavHeader), 0);
  wavBytes.set(new Uint8Array(pcm16.buffer), 44);
  return new Blob([wavBytes], { type: 'audio/wav' });
};

const stopAllSpeech = () => {
  activeSpeechSeq += 1;
  if (activeSoftAudio) {
    try {
      activeSoftAudio.pause();
      activeSoftAudio.currentTime = 0;
    } catch (e) {}
    activeSoftAudio = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
};

const setActiveSpeechPlaybackRate = (rate = 1.0) => {
  const safeRate = Math.max(0.5, Math.min(1.5, Number(rate) || 1.0));
  if (activeSoftAudio) {
    try {
      activeSoftAudio.playbackRate = safeRate;
    } catch (e) {}
  }
};

const speakWithSoftWebSpeech = (text, seq, callbacks = {}, playbackRate = 1.0) => {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    if (callbacks.onError) callbacks.onError();
    return;
  }
  if (seq !== activeSpeechSeq) return;
  try {
    window.speechSynthesis.cancel();
  } catch (e) {}
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'en-US';
  utterance.pitch = 1.05;
  utterance.rate = Math.max(0.5, Math.min(1.5, 0.92 * (playbackRate || 1.0)));
  utterance.volume = 1.0;
  let finished = false;
  const finishOnce = (cb) => {
    if (finished) return;
    finished = true;
    if (seq === activeSpeechSeq && cb) cb();
  };
  utterance.onend = () => finishOnce(callbacks.onEnd);
  utterance.onerror = () => finishOnce(callbacks.onError || callbacks.onEnd);
  window.speechSynthesis.speak(utterance);
};

const buildPreloadedAudioElement = (blobUrl, cacheKey) => {
  const audio = new Audio(blobUrl);
  audio.preload = 'auto';
  audio.dataset.cacheKey = cacheKey;
  audioMemoryCache.current.set(cacheKey, audio);
  return audio;
};

const ensureGeminiAudioInMemory = (cleanText, voiceName = 'Kore') => {
  const cacheKey = getAudioCacheKey(cleanText, voiceName);
  if (audioMemoryCache.current.has(cacheKey)) {
    return Promise.resolve(audioMemoryCache.current.get(cacheKey));
  }
  if (audioInFlightMap.has(cacheKey)) {
    return audioInFlightMap.get(cacheKey);
  }
  const taskPromise = (async () => {
    try {
      const cachedBlob = await getCachedAudioBlobFromIdb(cacheKey);
      if (cachedBlob) {
        return buildPreloadedAudioElement(URL.createObjectURL(cachedBlob), cacheKey);
      }
      const activeKey = getRuntimeApiKey();
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${encodeURIComponent(activeKey)}`;
      const payload = {
        contents: [{ parts: [{ text: `Say this clearly and naturally in an expressive native English voice: ${cleanText}` }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } }
        }
      };
      const response = await fetchTtsWithRetry(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const result = await response.json();
      const part = result?.candidates?.[0]?.content?.parts?.[0];
      const audioData = part?.inlineData?.data;
      const mimeType = part?.inlineData?.mimeType || '';
      if (!audioData) throw new Error('No audio data returned');
      const sampleRate = parseInt((mimeType.match(/rate=(\d+)/) || [])[1] || '24000', 10);
      const pcm16 = new Int16Array(base64ToArrayBufferTts(audioData));
      const wavBlob = pcm16ToWavBlob(pcm16, sampleRate);
      await saveAudioBlobToIdb(cacheKey, wavBlob);
      return buildPreloadedAudioElement(URL.createObjectURL(wavBlob), cacheKey);
    } finally {
      audioInFlightMap.delete(cacheKey);
    }
  })();
  audioInFlightMap.set(cacheKey, taskPromise);
  return taskPromise;
};

const playReadyAudioInstance = (audio, mySeq, callbacks = {}, playbackRate = 1.0) => {
  if (mySeq !== activeSpeechSeq) return;
  try {
    audio.pause();
    audio.currentTime = 0;
  } catch (e) {}
  audio.playbackRate = playbackRate;
  activeSoftAudio = audio;
  audio.onended = () => {
    if (activeSoftAudio === audio) activeSoftAudio = null;
    if (mySeq === activeSpeechSeq && callbacks.onEnd) callbacks.onEnd();
  };
  audio.onerror = () => {
    if (activeSoftAudio === audio) activeSoftAudio = null;
    speakWithSoftWebSpeech(audio.dataset.cleanText || '', mySeq, callbacks, playbackRate);
  };
  audio.play().catch(() => {
    if (activeSoftAudio === audio) activeSoftAudio = null;
    speakWithSoftWebSpeech(audio.dataset.cleanText || '', mySeq, callbacks, playbackRate);
  });
};

const speakText = (text, _voiceStyle = 'Kore', callbacks = {}) => {
  const cleanText = String(text || '').trim();
  const playbackRate = callbacks?.playbackRate || 1.0;
  const preloadOnly = Boolean(callbacks?.preloadOnly);
  const voiceName = 'Kore';
  if (!cleanText) {
    if (callbacks.onEnd) callbacks.onEnd();
    return Promise.resolve();
  }
  const cacheKey = getAudioCacheKey(cleanText, voiceName);
  if (audioMemoryCache.current.has(cacheKey)) {
    const cachedAudio = audioMemoryCache.current.get(cacheKey);
    cachedAudio.dataset.cleanText = cleanText;
    if (preloadOnly) {
      if (callbacks.onEnd) callbacks.onEnd();
      return Promise.resolve();
    }
    stopAllSpeech();
    const mySeq = activeSpeechSeq;
    playReadyAudioInstance(cachedAudio, mySeq, callbacks, playbackRate);
    return Promise.resolve();
  }
  if (preloadOnly) {
    return ensureGeminiAudioInMemory(cleanText, voiceName)
      .then((audio) => {
        if (audio) audio.dataset.cleanText = cleanText;
        if (callbacks.onEnd) callbacks.onEnd();
      })
      .catch(() => {
        if (callbacks.onError) callbacks.onError();
      });
  }
  stopAllSpeech();
  const mySeq = activeSpeechSeq;
  return ensureGeminiAudioInMemory(cleanText, voiceName)
    .then((audio) => {
      if (!audio) throw new Error('Audio creation failed');
      audio.dataset.cleanText = cleanText;
      playReadyAudioInstance(audio, mySeq, callbacks, playbackRate);
    })
    .catch(() => {
      speakWithSoftWebSpeech(cleanText, mySeq, callbacks, playbackRate);
    });
};

// ============================================================================
// 3. 이미지 IndexedDB 저장소 & 주제별 AI 사진 자동 생성 (Gemini 3.1 Flash Image)
// ============================================================================
const idbHelper = {
  open: () =>
    new Promise((resolve, reject) => {
      const req = window.indexedDB.open('PictoSpeakListeningStandaloneDB', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('images')) db.createObjectStore('images');
        if (!db.objectStoreNames.contains('data')) db.createObjectStore('data');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }),
  saveImage: async (id, dataUrl) => {
    try {
      const db = await idbHelper.open();
      return new Promise((resolve) => {
        const tx = db.transaction('images', 'readwrite');
        tx.objectStore('images').put(dataUrl, id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (e) {}
  },
  getAllImages: async () => {
    try {
      const db = await idbHelper.open();
      return new Promise((resolve) => {
        const tx = db.transaction('images', 'readonly');
        const store = tx.objectStore('images');
        const reqKeys = store.getAllKeys();
        const reqVals = store.getAll();
        tx.oncomplete = () => {
          const result = {};
          (reqKeys.result || []).forEach((k, i) => {
            result[k] = reqVals.result[i];
          });
          resolve(result);
        };
        tx.onerror = () => resolve({});
      });
    } catch (e) {
      return {};
    }
  },
  saveData: async (key, data) => {
    try {
      const db = await idbHelper.open();
      return new Promise((resolve) => {
        const tx = db.transaction('data', 'readwrite');
        tx.objectStore('data').put(data, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (e) {}
  },
  getData: async (key) => {
    try {
      const db = await idbHelper.open();
      return new Promise((resolve) => {
        const tx = db.transaction('data', 'readonly');
        const req = tx.objectStore('data').get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }
};

const UNIFIED_ART_STYLE_SIGNATURE =
  "consistent children's picture book illustration by a single master illustrator, same cute young child character with round rosy cheeks, warm expressive eyes, neat dark brown hair, wearing a cozy soft pastel yellow-and-blue outfit, gentle hand-drawn ink outlines with warm watercolor and soft colored pencil texture, cozy sunlit lighting, clean simple warm cream background, Pixar and Studio Ghibli inspired storybook art, no text, no letters";

const processImageSource = (source, maxWidth = 1024, quality = 0.72) =>
  new Promise((resolve, reject) => {
    if (!source) {
      reject(new Error('유효한 이미지 소스가 없습니다.'));
      return;
    }
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        let width = img.naturalWidth || img.width;
        let height = img.naturalHeight || img.height;
        if (width > maxWidth) {
          height = Math.round((maxWidth / width) * height);
          width = maxWidth;
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas 컨텍스트 생성에 실패했습니다.'));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        let dataUrl = canvas.toDataURL('image/jpeg', quality);
        if (dataUrl.length > 850000) {
          dataUrl = canvas.toDataURL('image/jpeg', 0.55);
        }
        resolve(dataUrl);
      } catch (err) {
        if (typeof source === 'string' && /^https?:\/\//i.test(source)) {
          resolve(source);
        } else {
          reject(err);
        }
      }
    };
    img.onerror = () => reject(new Error('이미지를 불러오지 못했습니다. URL이나 네트워크를 확인해 주세요.'));
    img.src = source;
  });

const buildFolderPhotoPrompt = (folderName = '', variationIdx = 0) => {
  const cleanTheme = stripWeekPrefix(String(folderName || '').trim()) || 'daily life';
  const angleHints = [
    'natural lighting, clear subject, balanced wide view',
    'warm daylight, detailed focus on the main subject, lively atmosphere'
  ];
  const angle = angleHints[variationIdx % angleHints.length];
  return `A high-quality realistic photograph representing the theme of "${cleanTheme}", ${angle}, no text, high resolution`;
};

const generateFolderPhotoWithGemini = async (promptText) => {
  // 1) Vercel 배포 환경의 서버리스 라우트(/api/generate-image)가 있으면 우선 사용
  try {
    const proxyRes = await fetch('/api/generate-image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: promptText, aspectRatio: '4:3' })
    });
    if (proxyRes.ok) {
      const proxyData = await proxyRes.json();
      if (proxyData?.imageDataUrl) {
        return await processImageSource(proxyData.imageDataUrl, 1024, 0.7);
      }
      if (proxyData?.base64) {
        const mime = proxyData.mimeType || 'image/jpeg';
        return await processImageSource(`data:${mime};base64,${proxyData.base64}`, 1024, 0.7);
      }
    }
  } catch (e) {
    // 로컬/미리보기 등 프록시가 없는 환경에서는 직접 API 호출로 진행
  }

  // 2) 프록시가 없는 환경에서는 상단 테스트용 API 키로 Gemini 직접 호출
  const activeKey = getRuntimeApiKey();
  if (!activeKey) {
    throw new Error('상단 🔑 API 키 칸에 Gemini API 키를 입력하거나, 배포 환경에 /api/generate-image를 연결해 주세요.');
  }
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent?key=${encodeURIComponent(activeKey)}`;
  const retryDelays = [1200, 2400];
  let lastError = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [{ text: promptText }]
            }
          ],
          generationConfig: {
            responseModalities: ['IMAGE'],
            imageConfig: { aspectRatio: '4:3' }
          }
        })
      });
      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`API 오류 (${response.status})${errText ? `: ${errText.slice(0, 100)}` : ''}`);
      }
      const data = await response.json();
      const imgPart = data?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      if (!imgPart?.inlineData?.data) {
        throw new Error('이미지 데이터가 응답에 없습니다.');
      }
      const mimeType = imgPart.inlineData.mimeType || 'image/jpeg';
      const rawDataUrl = `data:${mimeType};base64,${imgPart.inlineData.data}`;
      return await processImageSource(rawDataUrl, 1024, 0.7);
    } catch (err) {
      lastError = err;
      if (attempt < retryDelays.length) {
        await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
      }
    }
  }
  throw lastError || new Error('사진 자동 생성에 실패했습니다.');
};

const resolveAutoFolderPhotos = async ({ folderName, customInput = '', count = 1, onProgress }) => {
  const trimmedInput = String(customInput || '').trim();
  const isUrl = /^https?:\/\/.+/i.test(trimmedInput);
  if (isUrl) {
    if (onProgress) onProgress('URL 사진 불러오는 중...');
    const compressedUrl = await processImageSource(trimmedInput, 1024, 0.7);
    return [compressedUrl];
  }
  const theme = trimmedInput || folderName || 'daily life';
  const total = Math.max(1, Math.min(2, Number(count) || 1));
  const generatedList = [];
  for (let i = 0; i < total; i++) {
    if (onProgress) {
      onProgress(total > 1 ? `사진 생성 중... (${i + 1}/${total})` : '사진 생성 중...');
    }
    const promptText = buildFolderPhotoPrompt(theme, i);
    const dataUrl = await generateFolderPhotoWithGemini(promptText);
    generatedList.push(dataUrl);
    if (i < total - 1) {
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
  }
  return generatedList;
};

// 원본과 동일한 FolderAutoPhotoBar 컴포넌트
const FolderAutoPhotoBar = ({ folderName, onSavePhotos, onNotify, accent = 'sky', compact = false }) => {
  const [inputVal, setInputVal] = useState('');
  const [photoCount, setPhotoCount] = useState(1);
  const [isGenerating, setIsGenerating] = useState(false);
  const [progressText, setProgressText] = useState('');
  const lockRef = useRef(false);

  const cleanFolderLabel = stripWeekPrefix(folderName || '');

  const handleGenerateClick = async () => {
    if (lockRef.current || isGenerating) return;
    lockRef.current = true;
    setIsGenerating(true);
    setProgressText('사진 생성 중...');
    try {
      const photos = await resolveAutoFolderPhotos({
        folderName,
        customInput: inputVal,
        count: photoCount,
        onProgress: (msg) => setProgressText(msg)
      });
      await onSavePhotos(photos, inputVal.trim());
      setInputVal('');
    } catch (err) {
      if (onNotify) onNotify(`사진 생성 오류: ${err?.message || '다시 시도해 주세요.'}`);
    } finally {
      setIsGenerating(false);
      setProgressText('');
      lockRef.current = false;
    }
  };

  return (
    <div className={`flex flex-wrap items-center gap-2 border-2 rounded-2xl ${compact ? 'px-3 py-2' : 'px-4 py-2.5'} bg-sky-50/90 border-sky-200`}>
      <input
        type="text"
        value={inputVal}
        disabled={isGenerating}
        onChange={(e) => setInputVal(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') handleGenerateClick(); }}
        placeholder={`키워드 또는 사진 URL (비우면 '${cleanFolderLabel}' 자동 생성)`}
        className="flex-1 min-w-[180px] rounded-xl px-3 py-1.5 text-xs font-bold outline-none border bg-white border-slate-200 text-slate-700 placeholder:text-slate-400 focus:border-sky-400 disabled:opacity-50"
      />
      <div className="flex items-center p-0.5 rounded-xl border shrink-0 bg-white border-slate-200">
        {[1, 2].map((cnt) => (
          <button
            key={cnt}
            type="button"
            disabled={isGenerating}
            onClick={() => setPhotoCount(cnt)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-black transition-all disabled:opacity-50 ${
              photoCount === cnt ? 'bg-sky-600 text-white' : 'bg-white text-sky-700 hover:bg-sky-100'
            }`}
          >
            {cnt}장
          </button>
        ))}
      </div>
      <button
        type="button"
        disabled={isGenerating}
        onClick={handleGenerateClick}
        className="bg-sky-600 hover:bg-sky-700 text-white font-black px-3.5 py-1.5 rounded-xl text-xs shadow-sm transition-all flex items-center gap-1.5 shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {isGenerating ? (
          <>
            <span className="inline-block w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin" />
            <span>{progressText || '사진 생성 중...'}</span>
          </>
        ) : (
          <span>✨ 폴더명으로 사진 자동 생성</span>
        )}
      </button>
    </div>
  );
};

// ============================================================================
// 4. 리스닝 전용 데이터 및 유틸리티 (원본 PDF 62~94쪽 기반)
// ============================================================================
const LISTENING_STOP_WORDS = new Set([
  'a', 'an', 'the', 'i', 'you', 'he', 'she', 'it', 'we', 'they', 'my',
  'your', 'his', 'her', 'our', 'their', 'is', 'am', 'are', 'was', 'were',
  'in', 'on', 'at', 'to', 'of', 'for', 'and', 'but', 'or', 'so', 'with', 'this', 'that', 'b'
]);

const stripSpeakerPrefix = (text = '') => String(text || '').replace(/^[AB]\s*:\s*/i, '').trim();
const isSpeakerToken = (token = '') => /^[AB]:$/i.test(String(token || '').trim());

const MOE_WORD_LOOKUP = {
  hamburger: '햄버거', orange: '오렌지', juice: '주스', drink: '마시다', chocolate: '초콜릿',
  small: '작은', large: '큰', lunch: '점심', pizza: '피자', movie: '영화', ticket: '표',
  book: '책', shelf: '선반', dragon: '용', bathroom: '화장실', cafe: '카페', train: '기차',
  platform: '승강장', bus: '버스', seat: '자리', school: '학교', teacher: '선생님', window: '창문',
  classroom: '교실', eraser: '지우개', library: '도서관', week: '주', park: '공원', swing: '그네',
  playground: '운동장', beach: '해변', water: '물', zoo: '동물원', elephant: '코끼리', monkey: '원숭이',
  museum: '박물관', dinosaur: '공룡', cookie: '쿠키', cart: '카트', breakfast: '아침', dinner: '저녁',
  family: '가족', friend: '친구', soccer: '축구', basketball: '농구', hobby: '취미', weather: '날씨',
  rain: '비', summer: '여름', winter: '겨울', sneakers: '운동화', birthday: '생일', present: '선물',
  doctor: '의사', hospital: '병원', throat: '목', cold: '감기', pencil: '연필', picnic: '소풍'
};

const LISTENING_BEGINNER_DIALOGUES = [
  { title: 'At the Restaurant', en: ['A: Can I have a hamburger, please?', 'B: Sure. Anything to drink?', 'A: Yes, orange juice, please.', "B: Okay, I'll bring it right out."], ko: ['A: 햄버거 하나 주시겠어요?', 'B: 물론이죠. 마실 것은요?', 'A: 네, 오렌지 주스 주세요.', 'B: 알겠습니다, 금방 가져다드릴게요.'] },
  { title: 'At the Cafe', en: ["A: I'd like a hot chocolate, please.", 'B: Small or large?', 'A: Small, please.', 'B: Here you go!'], ko: ['A: 핫초코 한 잔 주세요.', 'B: 스몰로 드릴까요, 라지로 드릴까요?', 'A: 스몰로 주세요.', 'B: 여기 있습니다!'] },
  { title: 'Ordering Food', en: ['A: What do you want for lunch?', 'B: I want pizza.', "A: Me too. Let's order two.", 'B: Good idea!'], ko: ['A: 점심으로 뭐 먹고 싶어?', 'B: 나 피자 먹고 싶어.', 'A: 나도. 두 판 시키자.', 'B: 좋은 생각이야!'] },
  { title: 'At the Movie Theater', en: ["A: Two tickets for the kids' movie, please.", "B: That's 16 dollars.", 'A: Here you are.', 'B: Enjoy the movie!'], ko: ['A: 어린이 영화 표 두 장 주세요.', 'B: 16달러입니다.', 'A: 여기 있습니다.', 'B: 영화 재밌게 보세요!'] },
  { title: 'At the Bookstore', en: ['A: Do you have this book?', "B: Yes, it's on that shelf.", 'A: Thank you. How much is it?', "B: It's 12 dollars."], ko: ['A: 이 책 있나요?', 'B: 네, 저 선반에 있습니다.', 'A: 감사합니다. 얼마인가요?', 'B: 12달러입니다.'] },
  { title: 'At the Airport', en: ['A: Where is the bathroom?', "B: It's over there, next to the cafe.", 'A: Thank you.', "B: You're welcome. Have a nice flight!"], ko: ['A: 화장실이 어디에 있나요?', 'B: 저쪽 카페 옆에 있습니다.', 'A: 감사합니다.', 'B: 천만에요. 즐거운 비행 되세요!'] },
  { title: 'At the Train Station', en: ['A: What time is the next train?', 'B: It leaves at 3:20.', 'A: Okay, thank you.', "B: It's at Platform 2."], ko: ['A: 다음 기차는 몇 시인가요?', 'B: 3시 20분에 출발합니다.', 'A: 알겠습니다, 감사합니다.', 'B: 2번 승강장입니다.'] },
  { title: 'At School', en: ['A: Good morning, teacher!', 'B: Good morning, everyone. Sit down, please.', 'A: Can I open the window?', 'B: Yes, go ahead.'], ko: ['A: 안녕하세요, 선생님!', 'B: 모두 안녕. 자리에 앉으세요.', 'A: 창문 열어도 될까요?', 'B: 응, 열어라.'] },
  { title: 'In the Classroom', en: ['A: Can I borrow your eraser?', 'B: Sure, here you are.', 'A: Thank you!', "B: You're welcome."], ko: ['A: 지우개 좀 빌려줄래?', 'B: 물론이지, 여기 있어.', 'A: 고마워!', 'B: 천만에.'] },
  { title: 'At the Library', en: ['A: Can I borrow this book?', 'B: Yes. Please bring it back next week.', 'A: Okay, thank you.', "B: You're welcome."], ko: ['A: 이 책 빌릴 수 있나요?', 'B: 네. 다음 주까지 반납해 주세요.', 'A: 네, 감사합니다.', 'B: 천만에요.'] },
  { title: 'At the Park', en: ["A: Let's play on the swings!", 'B: Okay! Race you there!', 'A: I win!', 'B: No fair, you started first!'], ko: ['A: 그네 타자!', 'B: 좋아! 누가 먼저 가나 시합하자!', 'A: 내가 이겼다!', 'B: 반칙이야, 네가 먼저 출발했잖아!'] },
  { title: 'At the Zoo', en: ['A: Look at the elephants!', "B: They're so big!", 'A: Can we see the monkeys next?', "B: Sure, they're over there."], ko: ['A: 저 코끼리들 좀 봐!', 'B: 엄청 크다!', 'A: 다음엔 원숭이 보러 갈까?', 'B: 그래, 저쪽에 있어.'] },
  { title: 'At the Museum', en: ["A: What's that?", "B: It's a dinosaur bone.", "A: Wow, it's huge!", 'B: Yeah, dinosaurs were really big.'], ko: ['A: 저게 뭐야?', 'B: 공룡 뼈야.', 'A: 우와, 엄청 크다!', 'B: 응, 공룡은 정말 컸어.'] },
  { title: 'At the Supermarket', en: ['A: Mom, can we buy cookies?', 'B: Only one box, okay?', 'A: Yay! Thank you!', 'B: Put it in the cart.'], ko: ['A: 엄마, 쿠키 사도 돼요?', 'B: 딱 한 상자만이야, 알았지?', 'A: 야호! 감사해요!', 'B: 카트에 넣어.'] },
  { title: 'At Home Morning Routine', en: ['A: Time to wake up!', 'B: Five more minutes...', "A: No, you'll be late for school.", "B: Okay, I'm getting up."], ko: ['A: 일어날 시간이야!', 'B: 5분만 더요...', 'A: 안돼, 학교 늦어.', 'B: 알았어요, 일어날게요.'] },
  { title: 'Going to the Doctor', en: ['A: My throat hurts.', 'B: Open your mouth, please.', 'A: Ahh...', 'B: You have a cold. Get lots of rest.'], ko: ['A: 목이 아파요.', 'B: 입을 아 벌려 보세요.', 'A: 아...', 'B: 감기에 걸렸네요. 푹 쉬세요.'] }
];

const LISTENING_INTERMEDIATE_DIALOGUES = [
  { title: 'At the Restaurant', en: ["A: Could I get a cheeseburger, please? I'd also like a medium order of fries.", 'B: Sure thing. Would you like anything to drink with that?', "A: Yes, I'll take an orange juice, please. Could you make it with no ice?", "B: No problem at all. I'll bring your food right out."], ko: ['A: 치즈버거 하나 주시겠어요? 감자튀김 미디엄 사이즈도 같이 주세요.', 'B: 물론이죠. 같이 드실 음료도 필요하신가요?', 'A: 네, 오렌지 주스로 주세요. 얼음은 빼주실 수 있나요?', 'B: 물론입니다. 음식은 금방 가져다드릴게요.'] },
  { title: 'At the Cafe', en: ["A: Hi, I'd like to order a hot chocolate, please. Can I get whipped cream on top?", 'B: Of course. What size would you like?', "A: I'll have a small one, please. Oh, and I'm having it here.", 'B: Got it. Your drink will be ready in a minute.'], ko: ['A: 안녕하세요, 핫초코 한 잔 주문할게요. 위에 휘핑크림도 올려주실 수 있나요?', 'B: 물론이죠. 사이즈는 어떤 걸로 드릴까요?', 'A: 스몰 사이즈로 주세요. 아, 그리고 매장에서 마시고 갈게요.', 'B: 알겠습니다. 음료는 1분 뒤에 준비됩니다.'] },
  { title: 'Ordering Food', en: ["A: What do you feel like eating for lunch? I'm starving right now.", "B: How about we order some pizza? I've been craving pepperoni all day.", "A: That sounds awesome. Let's get two large ones so we have enough.", "B: Great idea. I'll place the order on the app right now."], ko: ['A: 점심으로 뭐 먹고 싶어? 나 지금 엄청 배고파.', 'B: 피자 시켜 먹는 거 어때? 하루 종일 페퍼로니 피자가 먹고 싶었거든.', 'A: 완전 좋다. 넉넉하게 라지 사이즈로 두 판 시키자.', 'B: 좋은 생각이야. 내가 지금 앱으로 바로 주문할게.'] },
  { title: 'At the Zoo', en: ['A: Look over there at the elephants! One of them is spraying water with its trunk.', "B: Whoa, they're way bigger in real life! That's so cool.", "A: Should we go see the monkeys next? I heard they're really playful.", "B: Sure, let's head that way. Their exhibit is right around the corner."], ko: ['A: 저기 코끼리들 좀 봐! 한 마리가 코로 물을 뿜고 있어.', 'B: 와, 실제로 보니까 훨씬 크다! 진짜 멋지다.', 'A: 다음엔 원숭이 보러 갈까? 걔네 엄청 장난꾸러기래.', 'B: 좋아, 그쪽으로 가자. 원숭이 우리는 바로 모퉁이 돌면 있어.'] },
  { title: 'At the Museum', en: ['A: Hey, come look at this! Do you know what that giant thing is?', "B: According to the sign, it's a real T-Rex skeleton. It's over ten meters long.", 'A: That is unbelievable! Imagine seeing one of those in real life.', 'B: I know, right? Dinosaurs were seriously massive.'], ko: ['A: 야, 이거 좀 와서 봐! 저 거대한 게 뭔지 알아?', 'B: 안내판에 보니까 진짜 티라노사우루스 뼈대래. 길이가 10미터가 넘어.', 'A: 말도 안 돼! 저런 걸 실제로 본다고 상상해 봐.', 'B: 그치? 공룡들은 정말 어마어마하게 컸어.'] },
  { title: 'Weekend Plans', en: ["A: Finally, it's Friday! What are you up to this weekend?", "B: I'm going to the park with my family on Saturday. The weather is supposed to be really nice.", 'A: That sounds like a great way to relax. Are you bringing food?', "B: Yeah, we're having a big picnic. My mom is making kimbap in the morning."], ko: ['A: 드디어 금요일이다! 이번 주말에 뭐 할 거야?', 'B: 토요일에 가족들이랑 공원에 가. 날씨가 엄청 좋을 거래.', 'A: 쉬기에 진짜 좋은 계획이네. 음식도 싸 가는 거야?', 'B: 응, 거하게 소풍 가기로 했어. 아침에 엄마가 김밥 싸 주실 거야.'] }
];

const pickDefaultBlankIndices = (sentence = '', seed = 0) => {
  const words = String(sentence || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const candidates = words
    .map((w, idx) => ({ raw: w, clean: w.replace(/[^a-zA-Z0-9]/g, '').toLowerCase(), idx }))
    .filter((x) => !isSpeakerToken(x.raw) && x.clean.length >= 3 && !LISTENING_STOP_WORDS.has(x.clean));
  if (candidates.length === 0) {
    const nonSpeaker = words.map((w, idx) => ({ raw: w, idx })).filter((x) => !isSpeakerToken(x.raw));
    if (nonSpeaker.length === 0) return [];
    return [nonSpeaker[nonSpeaker.length - 1].idx];
  }
  const chosen = candidates[(seed + candidates.length - 1) % candidates.length];
  return [chosen.idx];
};

const renderListeningBlankedSentence = (sentence = '', blankIndices = []) => {
  const words = String(sentence || '').trim().split(/\s+/).filter(Boolean);
  const blankSet = new Set(blankIndices || []);
  return words
    .map((w, i) => {
      if (!blankSet.has(i) || isSpeakerToken(w)) return w;
      const punct = (w.match(/[.,!?...]+$/) || [''])[0];
      return `____${punct}`;
    })
    .join(' ');
};

const getListeningKeyWords6 = (item, weekTitle = '') => {
  if (!item) return [];
  const rawWords = item.words || item.keyWords || [];
  if (Array.isArray(rawWords) && rawWords.length > 0) {
    return rawWords.slice(0, 6).map((w) => ({
      en: typeof w === 'string' ? w : (w.en || w.word || ''),
      ko: typeof w === 'string' ? '' : (w.ko || w.meaning || '')
    }));
  }
  const cleanLines = (item.lines || []).map((ln) => stripSpeakerPrefix(ln)).join(' ');
  const tokens = cleanLines.replace(/[^a-zA-Z\s]/g, ' ').split(/\s+/).filter(Boolean);
  const stop = new Set([
    'the', 'a', 'an', 'is', 'am', 'are', 'was', 'were', 'in', 'on', 'at', 'to', 'of', 'for',
    'and', 'but', 'or', 'my', 'our', 'his', 'her', 'its', 'we', 'he', 'she', 'it', 'they',
    'i', 'you', 'me', 'us', 'with', 'from', 'that', 'this', 'very', 'so', 'yes', 'no', 'okay',
    'please', 'thank', 'thanks', 'sure', 'here', 'there', 'what', 'can', 'could', 'would', 'will',
    'just', 'really', 'have', 'get', 'got', 'going', 'want', 'like'
  ]);
  const unique = [];
  const seen = new Set();
  const titleWords = String(item.title || weekTitle || '').replace(/[^a-zA-Z\s]/g, ' ').split(/\s+/).filter(Boolean);
  for (const tw of titleWords) {
    const ltw = tw.toLowerCase();
    if (ltw.length < 3 || stop.has(ltw) || seen.has(ltw)) continue;
    seen.add(ltw);
    unique.push({ en: ltw, ko: MOE_WORD_LOOKUP[ltw] || '' });
    if (unique.length >= 6) break;
  }
  for (const t of tokens) {
    const lt = t.toLowerCase();
    if (lt.length < 3 || stop.has(lt) || seen.has(lt)) continue;
    seen.add(lt);
    unique.push({ en: lt, ko: MOE_WORD_LOOKUP[lt] || '' });
    if (unique.length >= 6) break;
  }
  while (unique.length < 6) {
    unique.push({ en: `word${unique.length + 1}`, ko: '' });
  }
  return unique.slice(0, 6);
};

const getListeningFrontLineText = (item, lIdx, useBlank, seed = 0) => {
  const ln = item?.lines?.[lIdx] || '';
  if (!useBlank) return ln;
  const savedBlanks = Array.isArray(item?.blanks?.[lIdx]) ? item.blanks[lIdx] : [];
  const targetIndices = savedBlanks.length > 0 ? savedBlanks : pickDefaultBlankIndices(ln, seed + lIdx);
  return renderListeningBlankedSentence(ln, targetIndices);
};

const parseBulkListeningDialogues = (rawText = '', levelKey = 'intermediate') => {
  const rawLines = String(rawText || '').split(/\r?\n/);
  const parsedSections = [];
  let currentSection = null;
  const pushCurrent = () => {
    if (currentSection && currentSection.lines.length > 0) parsedSections.push(currentSection);
  };
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const headerMatch = line.match(/^(\d+)\s*(?:\.|주차\s*[---:]?|\))\s*(.+)$/);
    const looksLikeDialogue = /^[A-Za-z]\s*:/.test(line) || line.includes(' / ');
    if (headerMatch && !looksLikeDialogue) {
      pushCurrent();
      currentSection = { weekNum: parseInt(headerMatch[1], 10), title: headerMatch[2].trim(), lines: [], koLines: [] };
      continue;
    }
    if (!currentSection) {
      currentSection = { weekNum: parsedSections.length + 1, title: `Topic ${parsedSections.length + 1}`, lines: [], koLines: [] };
    }
    const slashIdx = line.indexOf('/');
    if (slashIdx !== -1) {
      const enPart = line.slice(0, slashIdx).trim();
      const koPart = line.slice(slashIdx + 1).trim();
      if (enPart) {
        currentSection.lines.push(enPart);
        currentSection.koLines.push(koPart);
      }
    } else {
      currentSection.lines.push(line);
      currentSection.koLines.push('');
    }
  }
  pushCurrent();
  return parsedSections.map((sec, sIdx) => {
    const weekNum = sec.weekNum || sIdx + 1;
    const weekTitle = `${weekNum}주차 ${sec.title}`;
    const blanks = {};
    sec.lines.forEach((ln, lIdx) => { blanks[lIdx] = pickDefaultBlankIndices(ln, weekNum + lIdx); });
    return {
      weekNum,
      weekTitle,
      item: {
        id: `listen_${levelKey}_v3_${weekNum - 1}_0`,
        keyword: sec.title,
        title: sec.title,
        seedMod: weekNum,
        lines: sec.lines,
        koLines: sec.koLines,
        blanks
      }
    };
  });
};

const buildInitialListeningData = () => {
  const beginner = {};
  LISTENING_BEGINNER_DIALOGUES.forEach((dlg, wIdx) => {
    const weekTitle = `${wIdx + 1}주차 ${dlg.title}`;
    const blanks = {};
    dlg.en.forEach((ln, lIdx) => { blanks[lIdx] = pickDefaultBlankIndices(ln, wIdx + lIdx); });
    beginner[weekTitle] = [{
      id: `listen_beg_v2_${wIdx}_0`,
      keyword: dlg.title,
      title: dlg.title,
      seedMod: wIdx + 1,
      lines: [...dlg.en],
      koLines: [...dlg.ko],
      blanks
    }];
  });
  const intermediate = {};
  LISTENING_INTERMEDIATE_DIALOGUES.forEach((dlg, wIdx) => {
    const weekTitle = `${wIdx + 1}주차 ${dlg.title}`;
    const blanks = {};
    dlg.en.forEach((ln, lIdx) => { blanks[lIdx] = pickDefaultBlankIndices(ln, wIdx + lIdx + 3); });
    intermediate[weekTitle] = [{
      id: `listen_int_v3_${wIdx}_0`,
      keyword: dlg.title,
      title: dlg.title,
      seedMod: wIdx + 101,
      lines: [...dlg.en],
      koLines: [...dlg.ko],
      blanks
    }];
  });
  return { beginner, intermediate };
};

const normalizeListeningData = (raw) => {
  const defaults = buildInitialListeningData();
  if (!raw || typeof raw !== 'object') return defaults;
  if (raw.beginner || raw.intermediate) {
    return {
      beginner: { ...defaults.beginner, ...(raw.beginner || {}) },
      intermediate: { ...defaults.intermediate, ...(raw.intermediate || {}) }
    };
  }
  return defaults;
};

// ============================================================================
// 5. 메인 앱: 리스닝 단독 스튜디오 (원본 ListeningStandaloneModule 100% 이식)
// ============================================================================
export default function App() {
  const [listeningData, setListeningData] = useState(() => {
    try {
      const saved = window.localStorage.getItem('pictoSpeak_listening_v3');
      if (saved) return normalizeListeningData(JSON.parse(saved));
    } catch (e) {}
    return buildInitialListeningData();
  });

  const [customImages, setCustomImages] = useState({});
  const [activeLevel, setActiveLevel] = useState('beginner'); // 'beginner' | 'intermediate'
  const [activeWeek, setActiveWeek] = useState(null);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [showText, setShowText] = useState(false); // 기본 상태: 사진만 뜨고 문장은 가려져 있음
  const [hideSpeakerMode, setHideSpeakerMode] = useState('NONE'); // 'NONE' | 'A' | 'B'
  const [revealedSpeakers, setRevealedSpeakers] = useState({});
  const [showKorean, setShowKorean] = useState(false);
  const [blankMode, setBlankMode] = useState(false);
  const [revealedBlanks, setRevealedBlanks] = useState({});
  const [isEditing, setIsEditing] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [playingLineIdx, setPlayingLineIdx] = useState(null);
  const [isPlayingAll, setIsPlayingAll] = useState(false);
  const [isPreloading, setIsPreloading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [lastSpokenText, setLastSpokenText] = useState('');
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [listeningPdfFrontBlank, setListeningPdfFrontBlank] = useState(false);
  const [listeningPdfPages, setListeningPdfPages] = useState([]);
  const [listeningBatchModalOpen, setListeningBatchModalOpen] = useState(false);
  const [listeningSelectedWeeks, setListeningSelectedWeeks] = useState([]);
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [bulkTargetLevel, setBulkTargetLevel] = useState('beginner');
  const [bulkReplaceAll, setBulkReplaceAll] = useState(false);
  const [bulkInputText, setBulkInputText] = useState('');
  const [generatedPhotoVariants, setGeneratedPhotoVariants] = useState({});
  const [listenCardNewsOpen, setListenCardNewsOpen] = useState(false);
  const [listenCardNewsScope, setListenCardNewsScope] = useState('all'); // 'all' | 'words' | 'lines'
  const [listenCardNewsMode, setListenCardNewsMode] = useState('ko-en'); // 'ko-en' | 'en-ko' | 'blind'
  const [listenCardIdx, setListenCardIdx] = useState(0);
  const [listenCardRevealed, setListenCardRevealed] = useState(false);
  const [tempApiKey, setTempApiKey] = useState(() => {
    try {
      return window.localStorage.getItem(GEMINI_KEY_STORAGE_KEY) || '';
    } catch (e) {
      return '';
    }
  });
  const [toast, setToast] = useState('');

  const handleTempApiKeyChange = (val) => {
    setTempApiKey(val);
    try {
      const trimmed = val.trim();
      if (trimmed) window.localStorage.setItem(GEMINI_KEY_STORAGE_KEY, trimmed);
      else window.localStorage.removeItem(GEMINI_KEY_STORAGE_KEY);
    } catch (e) {}
  };

  const showToast = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2600);
  };

  useEffect(() => {
    idbHelper.getAllImages().then((imgs) => {
      if (imgs && Object.keys(imgs).length > 0) {
        setCustomImages((prev) => ({ ...imgs, ...prev }));
      }
    });
    idbHelper.getData('listeningData_v3').then((saved) => {
      if (saved) setListeningData((prev) => normalizeListeningData({ ...prev, ...saved }));
    });
  }, []);

  const persistListening = async (nextData) => {
    setListeningData(nextData);
    try {
      window.localStorage.setItem('pictoSpeak_listening_v3', JSON.stringify(nextData));
    } catch (e) {}
    await idbHelper.saveData('listeningData_v3', nextData);
  };

  const levelWeeksMap = listeningData[activeLevel] || {};
  const weekKeys = Object.keys(levelWeeksMap);
  const currentWeekItems = activeWeek ? (levelWeeksMap[activeWeek] || []) : [];
  const activeItem = currentWeekItems[selectedIdx] || null;
  const activeLines = activeItem?.lines || [];
  const activeKeyWords6 = getListeningKeyWords6(activeItem, activeWeek || '');

  const resolveListeningImage = (item, levelKey, weekTitle, idx) => {
    if (!item) return null;
    const listenPosKey = `pos_LISTENING_${levelKey}_${weekTitle}_${idx}`.replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
    const safeItemId = String(item.id || '').replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
    const staticFallback = getAutoStaticListeningImage(levelKey, weekTitle);
    return customImages[item.id] || customImages[safeItemId] || customImages[listenPosKey] || staticFallback;
  };

  const listenCardDeck = (() => {
    if (!activeItem) return [];
    const wordCards = activeKeyWords6.map((w, i) => ({
      kind: 'word',
      badge: `KEY WORD ${i + 1}/6`,
      en: w.en,
      ko: w.ko || w.en
    }));
    const lineCards = activeLines.map((ln, i) => ({
      kind: 'line',
      badge: `SENTENCE ${i + 1}/${activeLines.length}`,
      en: stripSpeakerPrefix(ln),
      rawEn: ln,
      ko: stripSpeakerPrefix(activeItem.koLines?.[i] || '') || stripSpeakerPrefix(ln)
    }));
    if (listenCardNewsScope === 'words') return wordCards;
    if (listenCardNewsScope === 'lines') return lineCards;
    return [...wordCards, ...lineCards];
  })();

  const handleStopAudio = () => {
    stopAllSpeech();
    setIsPlayingAll(false);
    setPlayingLineIdx(null);
  };

  const handlePlaySingleLine = (lineText, lIdx) => {
    const cleanSpeech = stripSpeakerPrefix(lineText);
    if (!cleanSpeech) return;
    handleStopAudio();
    setPlayingLineIdx(lIdx);
    setLastSpokenText(cleanSpeech);
    speakText(cleanSpeech, 'Kore', {
      playbackRate,
      onEnd: () => setPlayingLineIdx(null),
      onError: () => setPlayingLineIdx(null)
    });
  };

  const handlePlayAllLines = () => {
    if (!activeItem) return;
    handleStopAudio();
    const lines = activeItem.lines || [];
    if (lines.length === 0) return;
    setIsPlayingAll(true);
    let idx = 0;
    const playNext = () => {
      if (idx >= lines.length) {
        setIsPlayingAll(false);
        setPlayingLineIdx(null);
        return;
      }
      const cleanSpeech = stripSpeakerPrefix(lines[idx]);
      setPlayingLineIdx(idx);
      setLastSpokenText(cleanSpeech);
      speakText(cleanSpeech, 'Kore', {
        playbackRate,
        onEnd: () => {
          idx += 1;
          playNext();
        },
        onError: () => {
          setIsPlayingAll(false);
          setPlayingLineIdx(null);
        }
      });
    };
    playNext();
  };

  const handlePreloadWeekAudio = async () => {
    if (!activeWeek || isPreloading) return;
    setIsPreloading(true);
    showToast('핵심 문장 원어민 음성을 병렬로 미리 준비하고 있습니다... 🔊');
    try {
      const sentenceTasks = [];
      for (const it of currentWeekItems) {
        for (const ln of it.lines || []) {
          const cleanSpeech = stripSpeakerPrefix(ln);
          if (cleanSpeech) {
            sentenceTasks.push(speakText(cleanSpeech, 'Kore', { preloadOnly: true }));
          }
        }
      }
      await Promise.all(sentenceTasks);
      showToast('핵심 문장 프리로드 완료! 클릭 즉시 재생됩니다! ⚡');
    } catch (e) {
      showToast('일부 음성 프리로드에 실패했습니다.');
    } finally {
      setIsPreloading(false);
    }
  };

  useEffect(() => {
    if (!activeWeek || !activeItem) return;
    const lines = activeItem.lines || [];
    if (lines.length === 0) return;
    Promise.all(
      lines
        .map((ln) => stripSpeakerPrefix(ln))
        .filter(Boolean)
        .map((cleanSpeech) => speakText(cleanSpeech, 'Kore', { preloadOnly: true }).catch(() => {}))
    );
  }, [activeLevel, activeWeek, selectedIdx]);

  useEffect(() => {
    setActiveSpeechPlaybackRate(playbackRate);
  }, [playbackRate]);

  useEffect(() => {
    if (!activeWeek) return;
    const onKeyDown = (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)) return;
      if (e.code === 'KeyS') {
        e.preventDefault();
        if (lastSpokenText) {
          speakText(lastSpokenText, 'Kore', { playbackRate });
        } else if (activeItem?.lines?.[0]) {
          handlePlaySingleLine(activeItem.lines[0], 0);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeWeek, lastSpokenText, activeItem, playbackRate]);

  const handleDropImage = async (e, targetIdx = selectedIdx) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files || []).filter((f) => f.type.startsWith('image/'));
    if (files.length === 0 || !activeWeek) return;
    const targetItem = currentWeekItems[targetIdx];
    if (!targetItem) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = async () => {
        const canvas = document.createElement('canvas');
        const MAX = 480;
        let w = img.width;
        let h = img.height;
        if (w > h) { if (w > MAX) { h *= MAX / w; w = MAX; } }
        else { if (h > MAX) { w *= MAX / h; h = MAX; } }
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
        const safeId = String(targetItem.id).replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
        const listenPosKey = `pos_LISTENING_${activeLevel}_${activeWeek}_${targetIdx}`.replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
        setCustomImages((prev) => ({
          ...prev,
          [targetItem.id]: dataUrl,
          [safeId]: dataUrl,
          [listenPosKey]: dataUrl
        }));
        await idbHelper.saveImage(targetItem.id, dataUrl);
        await idbHelper.saveImage(safeId, dataUrl);
        await idbHelper.saveImage(listenPosKey, dataUrl);
        showToast('리스닝 사진이 저장되었습니다! 📸');
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(files[0]);
  };

  const handleSaveListeningAutoPhotos = async (photos) => {
    if (!activeWeek || !photos || photos.length === 0) return;
    const targetItem = currentWeekItems[selectedIdx] || currentWeekItems[0];
    if (!targetItem) return;
    const safeId = String(targetItem.id).replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
    const listenPosKey = `pos_LISTENING_${activeLevel}_${activeWeek}_${selectedIdx}`.replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
    setCustomImages((prev) => ({
      ...prev,
      [targetItem.id]: photos[0],
      [safeId]: photos[0],
      [listenPosKey]: photos[0]
    }));
    if (photos.length > 1) {
      setGeneratedPhotoVariants((prev) => ({ ...prev, [targetItem.id]: photos }));
    }
    await idbHelper.saveImage(targetItem.id, photos[0]);
    await idbHelper.saveImage(safeId, photos[0]);
    await idbHelper.saveImage(listenPosKey, photos[0]);
    showToast(`✨ '${stripWeekPrefix(activeWeek)}' 사진 ${photos.length}장이 생성 및 저장되었습니다! 📸`);
  };

  const handleSelectVariantPhoto = async (dataUrl) => {
    if (!activeWeek || !activeItem || !dataUrl) return;
    const safeId = String(activeItem.id).replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
    const listenPosKey = `pos_LISTENING_${activeLevel}_${activeWeek}_${selectedIdx}`.replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
    setCustomImages((prev) => ({
      ...prev,
      [activeItem.id]: dataUrl,
      [safeId]: dataUrl,
      [listenPosKey]: dataUrl
    }));
    await idbHelper.saveImage(activeItem.id, dataUrl);
    await idbHelper.saveImage(safeId, dataUrl);
    await idbHelper.saveImage(listenPosKey, dataUrl);
    showToast('선택한 사진으로 저장되었습니다! 📸');
  };

  const handleToggleWordBlank = (lIdx, wordIdx) => {
    if (!activeWeek || !activeItem) return;
    const words = String(activeItem.lines?.[lIdx] || '').trim().split(/\s+/).filter(Boolean);
    if (isSpeakerToken(words[wordIdx])) return;
    const next = JSON.parse(JSON.stringify(listeningData));
    const item = next[activeLevel][activeWeek][selectedIdx];
    if (!item.blanks) item.blanks = {};
    const curr = Array.isArray(item.blanks[lIdx]) ? [...item.blanks[lIdx]] : [];
    const exists = curr.includes(wordIdx);
    item.blanks[lIdx] = exists ? curr.filter((x) => x !== wordIdx) : [...curr, wordIdx].sort((a, b) => a - b);
    persistListening(next);
    setRevealedBlanks((prev) => {
      const copy = { ...prev };
      delete copy[`${selectedIdx}_${lIdx}_${wordIdx}`];
      return copy;
    });
  };

  const handleShuffleBlanks = () => {
    if (!activeWeek || !activeItem) return;
    const next = JSON.parse(JSON.stringify(listeningData));
    const item = next[activeLevel][activeWeek][selectedIdx];
    const newBlanks = {};
    (item.lines || []).forEach((ln, lIdx) => {
      const words = String(ln || '').trim().split(/\s+/).filter(Boolean);
      const candidates = words
        .map((w, i) => ({ raw: w, clean: w.replace(/[^a-zA-Z0-9]/g, '').toLowerCase(), i }))
        .filter((x) => !isSpeakerToken(x.raw) && x.clean.length >= 3 && !LISTENING_STOP_WORDS.has(x.clean));
      const nonSpeaker = words.map((w, i) => ({ raw: w, i })).filter((x) => !isSpeakerToken(x.raw)).map((x) => x.i);
      const pool = candidates.length > 0 ? candidates.map((c) => c.i) : nonSpeaker;
      const count = Math.max(1, Math.min(2, Math.round(pool.length * 0.35)));
      const shuffled = [...pool].sort(() => Math.random() - 0.5);
      newBlanks[lIdx] = shuffled.slice(0, count).sort((a, b) => a - b);
    });
    item.blanks = newBlanks;
    persistListening(next);
    setRevealedBlanks({});
    setBlankMode(true);
    setShowText(true);
    showToast('빈칸 위치를 새로 바꿨습니다! 🎲');
  };

  const handleClearBlanks = () => {
    if (!activeWeek || !activeItem) return;
    const next = JSON.parse(JSON.stringify(listeningData));
    const item = next[activeLevel][activeWeek][selectedIdx];
    const cleared = {};
    (item.lines || []).forEach((_, i) => { cleared[i] = []; });
    item.blanks = cleared;
    persistListening(next);
    setRevealedBlanks({});
    showToast('현재 카드의 빈칸을 모두 비웠습니다.');
  };

  const handleUpdateLine = (lIdx, field, val) => {
    if (!activeWeek || !activeItem) return;
    const next = JSON.parse(JSON.stringify(listeningData));
    const item = next[activeLevel][activeWeek][selectedIdx];
    if (!item[field]) item[field] = [];
    item[field][lIdx] = val;
    persistListening(next);
  };

  const handleApplyBulkListening = () => {
    const parsedList = parseBulkListeningDialogues(bulkInputText, bulkTargetLevel);
    if (parsedList.length === 0) {
      showToast('인식된 대화 문장이 없습니다. 형식을 확인해 주세요!');
      return;
    }
    const next = JSON.parse(JSON.stringify(listeningData));
    const currentMap = bulkReplaceAll ? {} : { ...(next[bulkTargetLevel] || {}) };
    parsedList.forEach(({ weekNum, weekTitle, item }) => {
      const existingSameNumKey = Object.keys(currentMap).find((k) => {
        const m = k.match(/^(\d+)주차/);
        return m && parseInt(m[1], 10) === weekNum;
      });
      if (existingSameNumKey && existingSameNumKey !== weekTitle) {
        delete currentMap[existingSameNumKey];
      }
      currentMap[weekTitle] = [item];
    });
    const sortedEntries = Object.entries(currentMap).sort(([a], [b]) => {
      const numA = parseInt((a.match(/^(\d+)주차/) || [])[1] || '9999', 10);
      const numB = parseInt((b.match(/^(\d+)주차/) || [])[1] || '9999', 10);
      if (numA !== numB) return numA - numB;
      return a.localeCompare(b, undefined, { numeric: true });
    });
    next[bulkTargetLevel] = Object.fromEntries(sortedEntries);
    persistListening(next);
    setActiveLevel(bulkTargetLevel);
    setActiveWeek(null);
    setSelectedIdx(0);
    setBulkModalOpen(false);
    setBulkInputText('');
    showToast(`${bulkTargetLevel === 'beginner' ? '초급' : '중급'} 폴더에 총 ${parsedList.length}개 주차 대화가 자동 배열되었습니다!`);
  };

  const downloadListeningPdf = async (targetSetsList = null) => {
    const setsToRender = Array.isArray(targetSetsList) && targetSetsList.length > 0
      ? targetSetsList
      : (activeWeek
          ? (currentWeekItems || []).map((it, idx) => ({ levelKey: activeLevel, weekTitle: activeWeek, itemIdx: idx, item: it }))
          : []);
    if (setsToRender.length === 0) {
      showToast('출력할 리스닝 세트가 없습니다.');
      return;
    }
    setIsExportingPdf(true);
    setListeningPdfPages(setsToRender);
    showToast(`양면 A4 리스닝 PDF (총 ${setsToRender.length * 2}페이지) 생성 중...`);
    const loadScript = (src) => new Promise((resolve) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      document.head.appendChild(s);
    });
    try {
      await loadScript('https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js');
      await loadScript('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js');
      await new Promise((r) => setTimeout(r, 550));
      const pdf = new window.jspdf.jsPDF('p', 'mm', 'a4');
      let pageCounter = 0;
      for (let sIdx = 0; sIdx < setsToRender.length; sIdx++) {
        const frontEl = document.getElementById(`listening-pdf-front-${sIdx}`);
        const backEl = document.getElementById(`listening-pdf-back-${sIdx}`);
        if (frontEl) {
          const frontCanvas = await window.html2canvas(frontEl, { scale: 2, useCORS: true, backgroundColor: '#ffffff', logging: false });
          if (pageCounter > 0) pdf.addPage();
          pdf.addImage(frontCanvas.toDataURL('image/jpeg', 0.96), 'JPEG', 0, 0, 210, 297);
          pageCounter += 1;
        }
        if (backEl) {
          const backCanvas = await window.html2canvas(backEl, { scale: 2, useCORS: true, backgroundColor: '#ffffff', logging: false });
          if (pageCounter > 0) pdf.addPage();
          pdf.addImage(backCanvas.toDataURL('image/jpeg', 0.96), 'JPEG', 0, 0, 210, 297);
          pageCounter += 1;
        }
      }
      const lvLabel = activeLevel === 'beginner' ? '초급' : '중급';
      const titleTag = setsToRender.length === 1 ? setsToRender[0].weekTitle : `${setsToRender.length}개세트모음`;
      const modeTag = listeningPdfFrontBlank ? '본문빈칸출력' : '본문전체출력';
      pdf.save(`HowSpeak_Listening_${lvLabel}_${titleTag}_${modeTag}.pdf`);
      showToast(`양면 리스닝 PDF (${pageCounter} 페이지) 다운로드 완료!`);
    } catch (e) {
      showToast('PDF 생성 중 오류가 발생했습니다.');
    } finally {
      setIsExportingPdf(false);
      setListeningPdfPages([]);
    }
  };

  const handleOpenListeningBatchModal = () => {
    setListeningSelectedWeeks(activeWeek ? [activeWeek] : weekKeys.slice(0, 1));
    setListeningBatchModalOpen(true);
  };

  const handleExecuteListeningBatchPdf = async () => {
    const setsToExport = [];
    weekKeys.forEach((wk) => {
      if (!listeningSelectedWeeks.includes(wk)) return;
      (levelWeeksMap[wk] || []).forEach((it, idx) => {
        setsToExport.push({ levelKey: activeLevel, weekTitle: wk, itemIdx: idx, item: it });
      });
    });
    if (setsToExport.length === 0) {
      showToast('최소 1개 이상의 주차를 선택해 주세요!');
      return;
    }
    setListeningBatchModalOpen(false);
    await downloadListeningPdf(setsToExport);
  };

  return (
    <div className="min-h-screen bg-slate-100 flex flex-col font-sans">
      {/* 상단 고정 네비게이션 */}
      <div className="bg-white shadow-sm px-6 py-3.5 flex flex-wrap items-center justify-between border-b border-slate-200 z-20 gap-3">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="px-4 py-2 rounded-xl font-black text-sm bg-sky-600 text-white shadow-sm flex items-center gap-2">
            <span>🎧</span>
            <span>하우스픽 픽토 · 리스닝</span>
          </div>
          <div className="flex bg-sky-50 p-1 rounded-xl border border-sky-200">
            <button
              type="button"
              onClick={() => { handleStopAudio(); setActiveLevel('beginner'); setActiveWeek(null); setSelectedIdx(0); }}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-black transition-all ${
                activeLevel === 'beginner' ? 'bg-sky-600 text-white shadow-sm' : 'text-sky-700 hover:bg-sky-100'
              }`}
            >
              🌱 초급 (생활 대화)
            </button>
            <button
              type="button"
              onClick={() => { handleStopAudio(); setActiveLevel('intermediate'); setActiveWeek(null); setSelectedIdx(0); }}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-black transition-all ${
                activeLevel === 'intermediate' ? 'bg-indigo-600 text-white shadow-sm' : 'text-indigo-700 hover:bg-indigo-100'
              }`}
            >
              🚀 중급 (심화 대화)
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1.5">
            <span className="text-xs font-black text-slate-600">🔑 API 키</span>
            <input
              type="password"
              value={tempApiKey}
              onChange={(e) => handleTempApiKeyChange(e.target.value)}
              placeholder="테스트용 입력"
              className="w-28 bg-transparent text-xs font-bold text-slate-800 outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => { setBulkTargetLevel(activeLevel); setBulkModalOpen(true); }}
            className="bg-emerald-600 hover:bg-emerald-700 text-white font-black px-3.5 py-2 rounded-xl text-xs shadow-sm"
          >
            📋 대량 넣기
          </button>

          {activeWeek && (
            <>
              <button
                type="button"
                onClick={handlePreloadWeekAudio}
                disabled={isPreloading}
                className="bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 font-black px-3 py-2 rounded-xl text-xs"
              >
                {isPreloading ? '준비 중...' : '⚡ 음성 미리 준비'}
              </button>
              <label
                onClick={() => setListeningPdfFrontBlank((prev) => !prev)}
                className="cursor-pointer bg-slate-50 hover:bg-slate-100 border border-slate-200 px-3 py-2 rounded-xl text-xs font-black text-slate-700 flex items-center gap-1.5 select-none"
              >
                <input type="checkbox" checked={listeningPdfFrontBlank} onChange={() => {}} className="w-3.5 h-3.5 accent-sky-600" />
                <span>{listeningPdfFrontBlank ? '🧩 본문 빈칸 출력' : '📖 본문 전체 출력'}</span>
              </label>
              <button
                type="button"
                onClick={() => downloadListeningPdf()}
                disabled={isExportingPdf}
                className="bg-sky-600 hover:bg-sky-700 text-white font-black px-4 py-2 rounded-xl text-xs shadow-sm disabled:opacity-50"
              >
                {isExportingPdf ? 'PDF 생성 중...' : '📄 PDF 다운로드'}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={handleOpenListeningBatchModal}
            disabled={isExportingPdf}
            className="bg-indigo-600 hover:bg-indigo-700 text-white font-black px-3.5 py-2 rounded-xl text-xs shadow-sm disabled:opacity-50"
          >
            📚 여러 주차 대량 PDF
          </button>
        </div>
      </div>

      {/* 본문 영역: 주차 폴더 목록 OR 전자칠판 2분할 리스닝 수업 화면 */}
      {!activeWeek ? (
        <div className="flex-1 overflow-y-auto p-6 md:p-8">
          <div className="max-w-7xl mx-auto">
            <div className="mb-6">
              <h2 className="text-3xl font-black text-slate-800">
                🎧 리스닝 {activeLevel === 'beginner' ? '초급 (생활 대화)' : '중급 (심화 대화)'}
              </h2>
              <p className="text-xs font-bold text-slate-500 mt-1">
                주차를 선택하면 사진만 먼저 표시되며, 듣기 · 문장 보기 · A/B 역할극 · 빈칸 조절 · 카드뉴스 · 양면 A4 PDF 다운로드를 바로 진행할 수 있습니다.
              </p>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-5">
              {weekKeys.map((wk) => {
                const firstIt = (levelWeeksMap[wk] || [])[0];
                const thumbSrc = resolveListeningImage(firstIt, activeLevel, wk, 0);
                return (
                  <button
                    key={wk}
                    onClick={() => {
                      handleStopAudio();
                      setActiveWeek(wk);
                      setSelectedIdx(0);
                      setShowText(false);
                      setShowKorean(false);
                      setBlankMode(false);
                      setRevealedBlanks({});
                      setIsEditing(false);
                    }}
                    className="bg-white p-4 rounded-[28px] shadow-sm hover:shadow-xl border-4 border-sky-50 hover:border-sky-400 hover:-translate-y-1 transition-all flex flex-col items-center justify-between aspect-square text-center"
                  >
                    <div className="w-16 h-16 rounded-2xl overflow-hidden border-2 border-sky-100 bg-sky-50 flex items-center justify-center">
                      {thumbSrc ? (
                        <img src={thumbSrc} alt={wk} className="w-full h-full object-cover" />
                      ) : (
                        <span className="text-2xl">🎧</span>
                      )}
                    </div>
                    <div className="text-sm font-black text-slate-800 line-clamp-2">{wk}</div>
                    <div className="text-[11px] font-bold text-sky-600">
                      {(levelWeeksMap[wk] || []).length}세트 · {(firstIt?.lines || []).length}문장
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-6">
          <div className="max-w-7xl mx-auto space-y-5">
            {/* 상단 주차 헤더 바 */}
            <div className="bg-white rounded-3xl p-4 shadow-sm border-2 border-sky-100 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3 flex-wrap">
                <button
                  onClick={() => { handleStopAudio(); setActiveWeek(null); }}
                  className="bg-slate-100 hover:bg-slate-200 px-4 py-2 rounded-xl font-black text-sm flex items-center gap-1"
                >
                  <IconLeft /> 주차 목록
                </button>
                <h2 className="text-2xl font-black text-slate-800">{activeWeek}</h2>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  onClick={() => {
                    setListenCardNewsScope('all');
                    setListenCardNewsMode('ko-en');
                    setListenCardIdx(0);
                    setListenCardRevealed(false);
                    setListenCardNewsOpen(true);
                  }}
                  className="bg-violet-600 hover:bg-violet-700 text-white font-black px-4 py-2 rounded-xl text-xs shadow-sm"
                >
                  🎴 카드뉴스 (단어6 + 문장)
                </button>
                <button
                  onClick={() => setIsEditing(!isEditing)}
                  className="bg-slate-800 hover:bg-slate-700 text-white font-black px-4 py-2 rounded-xl text-xs shadow-sm"
                >
                  {isEditing ? '✅ 수정 완료' : '✏️ 문장/단어 수정'}
                </button>
              </div>
            </div>

            {activeItem && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* 왼쪽(50%): 고화질 그림 + 드래그 교체 + AI 사진 생성 + 핵심 어휘 6개 */}
                <div className="bg-white rounded-[32px] p-5 shadow-sm border-2 border-slate-100 flex flex-col gap-4">
                  <div
                    onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={(e) => handleDropImage(e, selectedIdx)}
                    className={`relative aspect-[4/3] w-full rounded-3xl overflow-hidden border-4 transition-all bg-slate-100 flex items-center justify-center ${
                      dragOver ? 'border-sky-500 ring-4 ring-sky-200' : 'border-slate-100'
                    }`}
                  >
                    {resolveListeningImage(activeItem, activeLevel, activeWeek, selectedIdx) ? (
                      <img
                        src={resolveListeningImage(activeItem, activeLevel, activeWeek, selectedIdx)}
                        alt={activeItem.keyword}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="text-center p-6 space-y-2">
                        <div className="text-5xl">🖼️</div>
                        <p className="text-sm font-black text-slate-600">
                          아래 「✨ 폴더명으로 사진 자동 생성」 버튼을 누르거나<br />사진을 여기로 끌어다 놓으세요!
                        </p>
                      </div>
                    )}
                    <div className="absolute bottom-3 right-3 bg-black/60 backdrop-blur-sm text-white text-[11px] font-bold px-3 py-1 rounded-full">
                      📸 사진을 끌어다 놓으면 즉시 교체·저장됩니다
                    </div>
                  </div>

                  {/* 생성된 2장 선택 썸네일 */}
                  {(generatedPhotoVariants[activeItem.id] || []).length > 1 && (
                    <div className="flex items-center gap-2 bg-sky-50 p-2.5 rounded-2xl border border-sky-200">
                      <span className="text-xs font-black text-sky-800">생성된 후보:</span>
                      {generatedPhotoVariants[activeItem.id].map((vUrl, vIdx) => (
                        <button
                          key={vIdx}
                          type="button"
                          onClick={() => handleSelectVariantPhoto(vUrl)}
                          className="w-14 h-14 rounded-xl overflow-hidden border-2 border-sky-400 hover:scale-105 transition-transform"
                        >
                          <img src={vUrl} alt={`후보 ${vIdx + 1}`} className="w-full h-full object-cover" />
                        </button>
                      ))}
                    </div>
                  )}

                  {/* 폴더명 기반 AI 사진 자동 생성 바 */}
                  <FolderAutoPhotoBar
                    folderName={activeWeek}
                    accent="sky"
                    compact
                    onSavePhotos={handleSaveListeningAutoPhotos}
                    onNotify={showToast}
                  />

                  {/* 핵심 어휘 6개 (6 Key Words) */}
                  <div className="bg-emerald-50/70 rounded-2xl p-4 border-2 border-emerald-100">
                    <div className="flex items-center justify-between mb-2.5">
                      <span className="text-xs font-black text-emerald-800">🔑 핵심 어휘 6개 (클릭하여 발음 듣기)</span>
                      <button
                        onClick={() => {
                          setListenCardNewsScope('words');
                          setListenCardNewsMode('ko-en');
                          setListenCardIdx(0);
                          setListenCardRevealed(false);
                          setListenCardNewsOpen(true);
                        }}
                        className="text-[11px] font-black text-emerald-700 hover:underline"
                      >
                        🎴 단어 카드뉴스
                      </button>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {activeKeyWords6.map((kw, kIdx) => (
                        <div key={kIdx} className="bg-white border border-emerald-200 rounded-xl p-2.5">
                          {isEditing ? (
                            <div className="space-y-1">
                              <input
                                value={kw.en}
                                onChange={(e) => {
                                  const next = JSON.parse(JSON.stringify(listeningData));
                                  const baseWords = getListeningKeyWords6(next[activeLevel][activeWeek][selectedIdx], activeWeek);
                                  baseWords[kIdx] = { ...baseWords[kIdx], en: e.target.value };
                                  next[activeLevel][activeWeek][selectedIdx].words = baseWords;
                                  persistListening(next);
                                }}
                                className="w-full text-xs font-black text-slate-800 border-b border-emerald-300 outline-none"
                              />
                              <input
                                value={kw.ko}
                                onChange={(e) => {
                                  const next = JSON.parse(JSON.stringify(listeningData));
                                  const baseWords = getListeningKeyWords6(next[activeLevel][activeWeek][selectedIdx], activeWeek);
                                  baseWords[kIdx] = { ...baseWords[kIdx], ko: e.target.value };
                                  next[activeLevel][activeWeek][selectedIdx].words = baseWords;
                                  persistListening(next);
                                }}
                                className="w-full text-[11px] font-bold text-slate-500 outline-none"
                              />
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => speakText(kw.en, 'Kore', { playbackRate })}
                              className="w-full text-left flex items-center justify-between gap-1 hover:text-emerald-700"
                            >
                              <span className="text-sm font-black text-slate-800 truncate">{kw.en}</span>
                              <span className="text-xs font-bold text-slate-500 truncate">{kw.ko}</span>
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {/* 오른쪽(50%): 리스닝 컨트롤러 + 문장 가리기/보기/빈칸 조절 */}
                <div className="bg-white rounded-[32px] p-6 shadow-sm border-2 border-slate-100 flex flex-col justify-between gap-5">
                  <div className="space-y-4">
                    {/* 오디오 컨트롤 바 */}
                    <div className="bg-sky-50 rounded-2xl p-4 border-2 border-sky-100 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-2 flex-wrap">
                        {isPlayingAll ? (
                          <button onClick={handleStopAudio} className="bg-rose-500 hover:bg-rose-600 text-white font-black px-5 py-2.5 rounded-xl text-sm shadow-sm">
                            ⏹️ 재생 정지
                          </button>
                        ) : (
                          <button onClick={handlePlayAllLines} className="bg-sky-600 hover:bg-sky-700 text-white font-black px-5 py-2.5 rounded-xl text-sm shadow-sm">
                            🔊 전체 듣기
                          </button>
                        )}
                        <button
                          onClick={() => {
                            if (lastSpokenText) speakText(lastSpokenText, 'Kore', { playbackRate });
                            else if (activeLines[0]) handlePlaySingleLine(activeLines[0], 0);
                          }}
                          className="bg-white hover:bg-sky-100 text-sky-700 border border-sky-200 font-black px-3.5 py-2.5 rounded-xl text-xs"
                          title="단축키 S"
                        >
                          🔁 다시 듣기 (S)
                        </button>
                      </div>
                      <div className="flex items-center gap-1 bg-white p-1 rounded-xl border border-sky-200">
                        {[0.8, 1.0, 1.2].map((rate) => (
                          <button
                            key={rate}
                            onClick={() => setPlaybackRate(rate)}
                            className={`px-2.5 py-1 rounded-lg text-xs font-black ${
                              playbackRate === rate ? 'bg-sky-600 text-white' : 'text-slate-600 hover:bg-sky-50'
                            }`}
                          >
                            {rate}x
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* 단계 전환 & 빈칸 컨트롤 바 */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          onClick={() => {
                            const nextShow = !showText;
                            setShowText(nextShow);
                            if (!nextShow) {
                              setHideSpeakerMode('NONE');
                              setRevealedSpeakers({});
                            }
                          }}
                          className={`px-4 py-2 rounded-xl font-black text-xs transition-all ${
                            showText ? 'bg-slate-800 text-white' : 'bg-amber-500 hover:bg-amber-600 text-white'
                          }`}
                        >
                          {showText ? '🙈 문장 가리기 (사진만 보기)' : '👀 문장 확인하기'}
                        </button>

                        {showText && (
                          <>
                            <div className="flex items-center bg-slate-100 p-0.5 rounded-xl border border-slate-200">
                              <button
                                type="button"
                                onClick={() => { setHideSpeakerMode('NONE'); setRevealedSpeakers({}); }}
                                className={`px-2.5 py-1.5 rounded-lg font-black text-xs ${
                                  hideSpeakerMode === 'NONE' ? 'bg-white text-slate-800 shadow-sm' : 'text-slate-500'
                                }`}
                              >
                                👀 전체
                              </button>
                              <button
                                type="button"
                                onClick={() => { setHideSpeakerMode((p) => (p === 'A' ? 'NONE' : 'A')); setRevealedSpeakers({}); }}
                                className={`px-2.5 py-1.5 rounded-lg font-black text-xs ${
                                  hideSpeakerMode === 'A' ? 'bg-rose-500 text-white shadow-sm' : 'text-rose-600'
                                }`}
                              >
                                🙈 A만 가리기
                              </button>
                              <button
                                type="button"
                                onClick={() => { setHideSpeakerMode((p) => (p === 'B' ? 'NONE' : 'B')); setRevealedSpeakers({}); }}
                                className={`px-2.5 py-1.5 rounded-lg font-black text-xs ${
                                  hideSpeakerMode === 'B' ? 'bg-amber-500 text-white shadow-sm' : 'text-amber-700'
                                }`}
                              >
                                🙈 B만 가리기
                              </button>
                            </div>
                            <button
                              onClick={() => setBlankMode(!blankMode)}
                              className={`px-3.5 py-2 rounded-xl font-black text-xs border-2 ${
                                blankMode ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-indigo-700 border-indigo-200'
                              }`}
                            >
                              {blankMode ? '🧩 빈칸 모드 ON' : '🧩 빈칸 넣기'}
                            </button>
                            <button
                              onClick={handleShuffleBlanks}
                              className="bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 font-black px-3 py-2 rounded-xl text-xs"
                            >
                              🎲 빈칸 바꾸기
                            </button>
                            {blankMode && (
                              <button
                                onClick={handleClearBlanks}
                                className="bg-slate-100 hover:bg-slate-200 text-slate-600 font-black px-3 py-2 rounded-xl text-xs"
                              >
                                빈칸 비우기
                              </button>
                            )}
                            <button
                              onClick={() => setShowKorean(!showKorean)}
                              className="bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 font-black px-3 py-2 rounded-xl text-xs"
                            >
                              🇰🇷 해석 {showKorean ? '숨기기' : '보기'}
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {/* 문장 표시 영역 */}
                    {!showText && !isEditing ? (
                      <div className="min-h-[280px] rounded-3xl bg-slate-50 border-4 border-dashed border-slate-200 flex flex-col items-center justify-center p-8 text-center gap-4">
                        <div className="text-5xl">👂</div>
                        <div className="text-xl font-black text-slate-700">사진을 보며 원어민 음성을 먼저 들어보세요!</div>
                        <p className="text-xs font-bold text-slate-400">
                          오른쪽 문장은 가려져 있습니다. 위의 <strong>「👀 문장 확인하기」</strong> 버튼을 누르면 문장과 빈칸을 확인할 수 있습니다.
                        </p>
                        <div className="flex flex-wrap justify-center gap-2 mt-2">
                          {activeLines.map((ln, lIdx) => (
                            <button
                              key={lIdx}
                              onClick={() => handlePlaySingleLine(ln, lIdx)}
                              className={`px-4 py-2 rounded-xl text-xs font-black border-2 transition-all ${
                                playingLineIdx === lIdx
                                  ? 'bg-sky-600 text-white border-sky-600'
                                  : 'bg-white text-sky-700 border-sky-200 hover:bg-sky-50'
                              }`}
                            >
                              🔊 {lIdx + 1}번 문장 듣기
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {hideSpeakerMode !== 'NONE' && !isEditing && (
                          <div className="text-[11px] font-black text-rose-700 bg-rose-50 border border-rose-200 px-3 py-1.5 rounded-xl flex items-center justify-between">
                            <span>🎭 역할극 모드: <strong>{hideSpeakerMode}</strong>의 대사가 가려져 있습니다.</span>
                            <button type="button" onClick={() => { setHideSpeakerMode('NONE'); setRevealedSpeakers({}); }} className="underline ml-2">
                              모두 보이기
                            </button>
                          </div>
                        )}
                        {blankMode && !isEditing && (
                          <div className="text-[11px] font-bold text-indigo-600 bg-indigo-50 px-3 py-1.5 rounded-xl">
                            💡 단어를 클릭하면 빈칸([ ____ ])으로 바뀌고, 빈칸을 다시 클릭하면 정답이 공개됩니다!
                          </div>
                        )}
                        {activeLines.map((ln, lIdx) => {
                          const words = String(ln || '').trim().split(/\s+/).filter(Boolean);
                          const blankSet = new Set(activeItem.blanks?.[lIdx] || []);
                          const speakerMatch = String(ln || '').trim().match(/^([AB])\s*:/i);
                          const lineSpeaker = speakerMatch ? speakerMatch[1].toUpperCase() : (lIdx % 2 === 0 ? 'A' : 'B');
                          const spkRevKey = `${selectedIdx}_${lIdx}`;
                          const isSpeakerHidden = !isEditing && hideSpeakerMode === lineSpeaker && !revealedSpeakers[spkRevKey];

                          return (
                            <div
                              key={lIdx}
                              className={`p-4 rounded-2xl border-2 transition-all ${
                                playingLineIdx === lIdx ? 'bg-sky-50 border-sky-400' : 'bg-slate-50 border-slate-100'
                              }`}
                            >
                              {isEditing ? (
                                <div className="space-y-2">
                                  <input
                                    value={ln}
                                    onChange={(e) => handleUpdateLine(lIdx, 'lines', e.target.value)}
                                    className="w-full bg-white border border-sky-300 rounded-lg px-3 py-1.5 text-sm font-bold"
                                  />
                                  <input
                                    value={activeItem.koLines?.[lIdx] || ''}
                                    onChange={(e) => handleUpdateLine(lIdx, 'koLines', e.target.value)}
                                    placeholder="한글 해석 입력..."
                                    className="w-full bg-white border border-slate-200 rounded-lg px-3 py-1 text-xs font-bold"
                                  />
                                </div>
                              ) : isSpeakerHidden ? (
                                <div className="flex items-center justify-between gap-3">
                                  <div
                                    onClick={() => setRevealedSpeakers((p) => ({ ...p, [spkRevKey]: true }))}
                                    className={`flex-1 cursor-pointer rounded-xl border-2 border-dashed px-4 py-3 flex items-center justify-between ${
                                      lineSpeaker === 'A' ? 'bg-rose-50/80 border-rose-300' : 'bg-amber-50/80 border-amber-300'
                                    }`}
                                  >
                                    <div className="flex items-center gap-2.5">
                                      <span className="text-sky-600 font-black">{lIdx + 1}.</span>
                                      <span className={`px-2.5 py-0.5 rounded-lg text-xs font-black text-white ${lineSpeaker === 'A' ? 'bg-rose-500' : 'bg-amber-500'}`}>
                                        {lineSpeaker}:
                                      </span>
                                      <span className="text-sm font-black text-slate-600">
                                        🙈 {lineSpeaker} 대사 가려짐 (클릭해서 정답 보기)
                                      </span>
                                    </div>
                                    <span className="text-xs font-bold text-slate-400">👀 공개</span>
                                  </div>
                                  <button
                                    onClick={() => handlePlaySingleLine(ln, lIdx)}
                                    className="bg-white border border-sky-200 hover:bg-sky-100 text-sky-700 w-10 h-10 rounded-full font-black shrink-0"
                                  >
                                    🔊
                                  </button>
                                </div>
                              ) : (
                                <div className="flex items-start justify-between gap-3">
                                  <div className="flex-1">
                                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1.5 text-lg md:text-xl font-black text-slate-800 leading-relaxed">
                                      <span className="text-sky-600 mr-1">{lIdx + 1}.</span>
                                      {words.map((w, wIdx) => {
                                        if (isSpeakerToken(w)) {
                                          return (
                                            <span key={wIdx} className="px-2 py-0.5 rounded-lg bg-sky-100 text-sky-800 text-xs font-black mr-1">
                                              {w}
                                            </span>
                                          );
                                        }
                                        const isBlanked = blankMode && blankSet.has(wIdx);
                                        const revKey = `${selectedIdx}_${lIdx}_${wIdx}`;
                                        const isRevealed = Boolean(revealedBlanks[revKey]);
                                        if (isBlanked && !isRevealed) {
                                          return (
                                            <button
                                              key={wIdx}
                                              type="button"
                                              onClick={() => setRevealedBlanks((p) => ({ ...p, [revKey]: true }))}
                                              className="px-3 py-0.5 rounded-lg bg-amber-100 border-2 border-amber-400 text-amber-800 font-black text-base hover:bg-amber-200"
                                            >
                                              [ ____ ]
                                            </button>
                                          );
                                        }
                                        return (
                                          <span
                                            key={wIdx}
                                            onClick={() => {
                                              if (blankMode) handleToggleWordBlank(lIdx, wIdx);
                                              else handlePlaySingleLine(ln, lIdx);
                                            }}
                                            className={`cursor-pointer rounded px-1 transition-colors ${
                                              isBlanked && isRevealed
                                                ? 'bg-emerald-100 text-emerald-800 underline'
                                                : blankMode
                                                ? 'hover:bg-amber-100 hover:text-amber-800'
                                                : 'hover:text-sky-600'
                                            }`}
                                          >
                                            {w}
                                          </span>
                                        );
                                      })}
                                    </div>
                                    {showKorean && activeItem.koLines?.[lIdx] && (
                                      <div className="text-sm font-bold text-slate-500 mt-1.5 pl-5">
                                        {activeItem.koLines[lIdx]}
                                      </div>
                                    )}
                                  </div>
                                  <button
                                    onClick={() => handlePlaySingleLine(ln, lIdx)}
                                    className="bg-white border border-sky-200 hover:bg-sky-100 text-sky-700 w-10 h-10 rounded-full font-black shrink-0"
                                  >
                                    🔊
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 숨김 양면 A4 리스닝 PDF 렌더링 영역 */}
      {listeningPdfPages.length > 0 && (
        <div className="fixed top-0 left-0 opacity-0 pointer-events-none" style={{ zIndex: -100 }}>
          {listeningPdfPages.map((entry, sIdx) => {
            const currentSet = entry.item;
            const words6 = getListeningKeyWords6(currentSet, entry.weekTitle);
            const lines = (currentSet?.lines || []).slice(0, 4);
            const imgSrc = resolveListeningImage(currentSet, entry.levelKey, entry.weekTitle, entry.itemIdx);
            return (
              <React.Fragment key={`listen-pdf-pair-${sIdx}`}>
                <div
                  id={`listening-pdf-front-${sIdx}`}
                  className="bg-white font-sans flex flex-col justify-between text-slate-800"
                  style={{ width: '794px', height: '1122px', padding: '10mm 14mm', boxSizing: 'border-box' }}
                >
                  <div className="flex-1 flex flex-col justify-between gap-3">
                    <div className="border-b-[3px] border-sky-600 pb-2 flex items-end justify-between">
                      <div>
                        <div className="text-2xl font-black text-slate-900">How speak 영어</div>
                        <div className="text-xs font-extrabold text-sky-700">하우스픽 영어교습소 훈련자료 - Listening ({entry.weekTitle})</div>
                      </div>
                      <div className="text-xs font-bold text-slate-600">Name: ______________ / Date: ______________</div>
                    </div>
                    <div className="flex justify-center">
                      <div className="rounded-3xl overflow-hidden border-2 border-slate-300 bg-slate-50 flex items-center justify-center" style={{ width: '320px', height: '215px' }}>
                        {imgSrc ? <img src={imgSrc} alt={entry.weekTitle} className="w-full h-full object-cover" /> : <span className="text-slate-400 text-xs font-bold">No Image</span>}
                      </div>
                    </div>
                    <div className="border-2 border-emerald-200 rounded-2xl p-3 bg-emerald-50/35">
                      <div className="text-xs font-black text-emerald-800 mb-2">🔑 6 Key Words</div>
                      <div className="grid grid-cols-3 gap-2">
                        {words6.map((wObj, wIdx) => (
                          <div key={wIdx} className="bg-white border border-emerald-200 rounded-xl px-3 py-2 flex items-center justify-between text-xs">
                            <span className="font-black text-slate-800">{wObj.en}</span>
                            <span className="font-bold text-slate-500">{wObj.ko}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    <div className="border-2 border-sky-200 rounded-2xl p-3.5 bg-slate-50/50 space-y-2">
                      <div className="text-sm font-black text-sky-800 border-b border-sky-100 pb-1">
                        💬 Story &amp; Dialogue — {currentSet?.title || stripWeekPrefix(entry.weekTitle)}
                      </div>
                      {lines.map((ln, lIdx) => (
                        <div key={lIdx} className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm font-black text-slate-800">
                          {lIdx + 1}. {getListeningFrontLineText(currentSet, lIdx, listeningPdfFrontBlank, sIdx + lIdx + 1)}
                        </div>
                      ))}
                    </div>
                    <div className="border-2 border-amber-200 rounded-2xl p-3.5 bg-amber-50/30 flex-1 flex flex-col justify-between">
                      <div className="text-xs font-black text-amber-800">✍️ 따라 쓰기 (Copy &amp; Writing Practice)</div>
                      {lines.map((_, lIdx) => (
                        <div key={lIdx} className="flex items-end gap-2">
                          <span className="text-xs font-black text-amber-700 w-4">{lIdx + 1}.</span>
                          <div className="flex-1 border-b border-slate-500 h-7" />
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
                <div
                  id={`listening-pdf-back-${sIdx}`}
                  className="bg-white font-sans flex flex-col justify-between text-slate-800"
                  style={{ width: '210mm', height: '297mm', padding: '12mm 15mm', boxSizing: 'border-box' }}
                >
                  <div className="flex flex-col gap-4 flex-1">
                    <div className="border-b-[3px] border-indigo-600 pb-2.5 flex items-end justify-between">
                      <div>
                        <div className="text-2xl font-black text-slate-900">How speak 영어</div>
                        <div className="text-xs font-extrabold text-indigo-700">Listening Dictation ({entry.weekTitle})</div>
                      </div>
                      <div className="text-xs font-bold text-slate-600">Name: ______________ / Score: ____ / ____</div>
                    </div>
                    <div className="border-2 border-sky-300 rounded-3xl p-4 bg-sky-50/25 flex-1 flex flex-col justify-around">
                      <div className="text-base font-black text-sky-800">🎧 1차 받아쓰기 (1st Dictation)</div>
                      {lines.map((_, lIdx) => (
                        <div key={lIdx} className="flex items-end gap-2">
                          <span className="text-sm font-black text-sky-700 w-5">{lIdx + 1}.</span>
                          <div className="flex-1 border-b border-slate-500 h-8" />
                        </div>
                      ))}
                    </div>
                    <div className="border-2 border-indigo-300 rounded-3xl p-4 bg-indigo-50/25 flex-1 flex flex-col justify-around">
                      <div className="text-base font-black text-indigo-800">🎧 2차 받아쓰기 (2nd Dictation)</div>
                      {lines.map((_, lIdx) => (
                        <div key={lIdx} className="flex items-end gap-2">
                          <span className="text-sm font-black text-indigo-700 w-5">{lIdx + 1}.</span>
                          <div className="flex-1 border-b border-slate-500 h-8" />
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </React.Fragment>
            );
          })}
        </div>
      )}

      {/* 여러 주차 대량 PDF 선택 모달 */}
      {listeningBatchModalOpen && (
        <div className="fixed inset-0 bg-slate-900/80 backdrop-blur-sm z-[520] flex items-center justify-center p-4">
          <div className="bg-white rounded-[32px] p-6 max-w-2xl w-full shadow-2xl border-4 border-sky-200 flex flex-col gap-4 max-h-[88vh]">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-xl font-black text-slate-800">📚 리스닝 양면 워크시트 대량 출력 ({activeLevel === 'beginner' ? '초급' : '중급'})</h3>
              <button onClick={() => setListeningBatchModalOpen(false)} className="w-9 h-9 rounded-full bg-slate-100 hover:bg-rose-500 hover:text-white font-black">✕</button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 px-4 py-2.5 rounded-2xl border border-slate-200">
              <div className="flex gap-2">
                <button type="button" onClick={() => setListeningSelectedWeeks([...weekKeys])} className="px-3 py-1.5 rounded-xl bg-sky-600 text-white text-xs font-black">전체 선택 ({weekKeys.length}주)</button>
                <button type="button" onClick={() => setListeningSelectedWeeks([])} className="px-3 py-1.5 rounded-xl bg-white border border-slate-300 text-slate-600 text-xs font-black">선택 해제</button>
              </div>
              <label onClick={() => setListeningPdfFrontBlank((p) => !p)} className="cursor-pointer flex items-center gap-1.5 text-xs font-black text-slate-700">
                <input type="checkbox" checked={listeningPdfFrontBlank} onChange={() => {}} className="w-4 h-4 accent-amber-500" />
                <span>앞면 본문 빈칸 출력</span>
              </label>
            </div>
            <div className="flex-1 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 gap-2 p-1">
              {weekKeys.map((wk) => {
                const checked = listeningSelectedWeeks.includes(wk);
                return (
                  <label
                    key={wk}
                    onClick={() => setListeningSelectedWeeks((p) => (p.includes(wk) ? p.filter((x) => x !== wk) : [...p, wk]))}
                    className={`cursor-pointer p-2.5 rounded-xl border-2 text-xs font-black flex items-center gap-2 ${
                      checked ? 'bg-sky-50 border-sky-500 text-sky-900' : 'bg-white border-slate-200 text-slate-500'
                    }`}
                  >
                    <input type="checkbox" checked={checked} onChange={() => {}} className="w-4 h-4 accent-sky-600 shrink-0" />
                    <span className="truncate">{wk}</span>
                  </label>
                );
              })}
            </div>
            <div className="flex items-center justify-between pt-2 border-t border-slate-100">
              <span className="text-xs font-black text-sky-700">선택: {listeningSelectedWeeks.length}개 주차 (총 {listeningSelectedWeeks.length * 2}페이지)</span>
              <div className="flex gap-2">
                <button onClick={() => setListeningBatchModalOpen(false)} className="px-5 py-2.5 rounded-xl bg-slate-200 font-bold text-sm text-slate-700">취소</button>
                <button onClick={handleExecuteListeningBatchPdf} disabled={listeningSelectedWeeks.length === 0 || isExportingPdf} className="px-6 py-2.5 rounded-xl bg-sky-600 text-white font-black text-sm disabled:opacity-40">
                  📄 양면 PDF 다운로드
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 리스닝 전용 카드뉴스 모달 */}
      {listenCardNewsOpen && listenCardDeck.length > 0 && (() => {
        const safeIdx = Math.min(listenCardIdx, listenCardDeck.length - 1);
        const card = listenCardDeck[safeIdx];
        const imgSrc = activeItem ? resolveListeningImage(activeItem, activeLevel, activeWeek || '', selectedIdx) : null;
        return (
          <div className="fixed inset-0 bg-slate-900/90 backdrop-blur-md z-[530] flex flex-col justify-between p-4 md:p-8 select-none">
            <div className="max-w-5xl w-full mx-auto bg-white rounded-3xl p-4 shadow-xl border-2 border-violet-200 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-lg font-black text-slate-800 mr-2">🎴 리스닝 카드뉴스</span>
                {[{ id: 'all', label: '전체' }, { id: 'words', label: '🔑 단어 6개만' }, { id: 'lines', label: '💬 문장만' }].map((sc) => (
                  <button
                    key={sc.id}
                    onClick={() => { setListenCardNewsScope(sc.id); setListenCardIdx(0); setListenCardRevealed(false); }}
                    className={`px-3 py-1.5 rounded-xl text-xs font-black ${listenCardNewsScope === sc.id ? 'bg-violet-600 text-white' : 'bg-slate-100 text-slate-600'}`}
                  >
                    {sc.label}
                  </button>
                ))}
                <div className="h-4 w-px bg-slate-200 mx-1" />
                {[{ id: 'ko-en', label: '🇰🇷→🇺🇸' }, { id: 'en-ko', label: '🇺🇸→🇰🇷' }, { id: 'blind', label: '🎧 블라인드 듣기' }].map((md) => (
                  <button
                    key={md.id}
                    onClick={() => { setListenCardNewsMode(md.id); setListenCardRevealed(false); }}
                    className={`px-3 py-1.5 rounded-xl text-xs font-black ${listenCardNewsMode === md.id ? 'bg-sky-600 text-white' : 'bg-slate-100 text-slate-600'}`}
                  >
                    {md.label}
                  </button>
                ))}
              </div>
              <button onClick={() => setListenCardNewsOpen(false)} className="bg-slate-800 hover:bg-rose-600 text-white font-black px-4 py-2 rounded-xl text-xs">✕ 닫기</button>
            </div>
            <div className="flex-1 flex items-center justify-center my-4 max-w-5xl w-full mx-auto gap-4">
              <button onClick={() => { setListenCardIdx((i) => Math.max(0, i - 1)); setListenCardRevealed(false); }} disabled={safeIdx === 0} className="w-12 h-12 rounded-full bg-white/20 text-white flex items-center justify-center disabled:opacity-20 shrink-0"><IconLeft /></button>
              <div
                onClick={() => {
                  if (!listenCardRevealed) {
                    setListenCardRevealed(true);
                    speakText(card.en, 'Kore', { playbackRate });
                  } else if (safeIdx < listenCardDeck.length - 1) {
                    setListenCardIdx(safeIdx + 1);
                    setListenCardRevealed(false);
                  } else {
                    setListenCardIdx(0);
                    setListenCardRevealed(false);
                  }
                }}
                className="flex-1 bg-white rounded-[40px] p-8 shadow-2xl border-8 border-violet-200 min-h-[420px] flex flex-col justify-between cursor-pointer"
              >
                <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                  <span className="bg-violet-100 text-violet-700 font-black px-3.5 py-1 rounded-full text-xs">{card.badge}</span>
                  <span className="text-sm font-black text-slate-400">{safeIdx + 1} / {listenCardDeck.length}</span>
                </div>
                <div className="flex-1 flex flex-col md:flex-row items-center justify-center gap-8 py-4">
                  {imgSrc && (listenCardNewsMode !== 'blind' || listenCardRevealed) && (
                    <div className="w-48 h-48 md:w-60 md:h-60 rounded-3xl overflow-hidden border-4 border-slate-100 shadow-md shrink-0">
                      <img src={imgSrc} alt={card.en} className="w-full h-full object-cover" />
                    </div>
                  )}
                  <div className="flex-1 text-center space-y-5">
                    {listenCardNewsMode === 'blind' ? (
                      <>
                        <button type="button" onClick={(e) => { e.stopPropagation(); speakText(card.en, 'Kore', { playbackRate }); }} className="bg-sky-600 text-white font-black px-8 py-4 rounded-2xl text-xl shadow-lg">
                          🔊 원어민 음성 듣기
                        </button>
                        {listenCardRevealed ? (
                          <div className="space-y-2 pt-3">
                            <div className="text-3xl font-black text-slate-800">{card.rawEn || card.en}</div>
                            <div className="text-xl font-bold text-indigo-600">{card.ko}</div>
                          </div>
                        ) : (
                          <div className="text-lg font-bold text-slate-400">카드를 클릭하면 정답과 사진이 공개됩니다!</div>
                        )}
                      </>
                    ) : listenCardNewsMode === 'ko-en' ? (
                      <>
                        <div className="text-3xl md:text-4xl font-black text-slate-800">{card.ko}</div>
                        {listenCardRevealed ? (
                          <div className="space-y-3 pt-2">
                            <div className="text-3xl md:text-4xl font-black text-violet-600">{card.rawEn || card.en}</div>
                          </div>
                        ) : (
                          <div className="text-lg font-bold text-slate-300">클릭해서 영어 정답 확인</div>
                        )}
                      </>
                    ) : (
                      <>
                        <div className="text-3xl md:text-4xl font-black text-slate-800">{card.rawEn || card.en}</div>
                        {listenCardRevealed ? (
                          <div className="text-2xl md:text-3xl font-black text-emerald-600 pt-2">{card.ko}</div>
                        ) : (
                          <div className="text-lg font-bold text-slate-300">클릭해서 한글 뜻 확인</div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
              <button onClick={() => { setListenCardIdx((i) => Math.min(listenCardDeck.length - 1, i + 1)); setListenCardRevealed(false); }} disabled={safeIdx >= listenCardDeck.length - 1} className="w-12 h-12 rounded-full bg-white/20 text-white flex items-center justify-center disabled:opacity-20 shrink-0"><IconRight /></button>
            </div>
          </div>
        );
      })()}

      {/* 주차별 대량 넣기 모달 */}
      {bulkModalOpen && (
        <div className="fixed inset-0 bg-slate-900/80 backdrop-blur-sm z-[540] flex items-center justify-center p-4">
          <div className="bg-white rounded-[32px] p-6 max-w-2xl w-full shadow-2xl border-4 border-emerald-200 flex flex-col gap-4 max-h-[88vh]">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-xl font-black text-slate-800">📋 리스닝 대화 대량 넣기 (주차별 자동 배열)</h3>
                <p className="text-xs font-bold text-slate-500 mt-1">
                  <code>1. At the Restaurant</code> 제목과 <code>A: 영어 / A: 한글</code> 형식을 붙여넣으면 주차별 폴더에 자동 정렬됩니다.
                </p>
              </div>
              <button onClick={() => setBulkModalOpen(false)} className="w-9 h-9 rounded-full bg-slate-100 hover:bg-rose-500 hover:text-white font-black">✕</button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 p-3 rounded-2xl border border-slate-200">
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setBulkTargetLevel('beginner')} className={`px-3 py-1.5 rounded-xl text-xs font-black ${bulkTargetLevel === 'beginner' ? 'bg-sky-600 text-white' : 'bg-white border border-slate-200 text-slate-600'}`}>🌱 초급 폴더</button>
                <button type="button" onClick={() => setBulkTargetLevel('intermediate')} className={`px-3 py-1.5 rounded-xl text-xs font-black ${bulkTargetLevel === 'intermediate' ? 'bg-indigo-600 text-white' : 'bg-white border border-slate-200 text-slate-600'}`}>🚀 중급 폴더</button>
              </div>
              <label onClick={() => setBulkReplaceAll(!bulkReplaceAll)} className="cursor-pointer flex items-center gap-1.5 text-xs font-black text-slate-700">
                <input type="checkbox" checked={bulkReplaceAll} onChange={() => {}} className="w-4 h-4 accent-emerald-600" />
                <span>기존 목록 전체 교체</span>
              </label>
            </div>
            <textarea
              value={bulkInputText}
              onChange={(e) => setBulkInputText(e.target.value)}
              rows={9}
              placeholder={"1. At the Restaurant\nA: Can I have a hamburger, please? / A: 햄버거 하나 주시겠어요?\nB: Sure. Anything to drink? / B: 물론이죠. 마실 것은요?"}
              className="w-full bg-slate-50 border-2 border-slate-200 rounded-2xl p-4 text-xs font-bold outline-none focus:border-emerald-500 leading-relaxed"
            />
            <div className="flex items-center justify-between">
              <span className="text-xs font-black text-emerald-700">인식된 주차: {parseBulkListeningDialogues(bulkInputText, bulkTargetLevel).length}개 세트</span>
              <div className="flex gap-2">
                <button onClick={() => setBulkModalOpen(false)} className="px-5 py-2.5 rounded-xl bg-slate-200 font-bold text-sm text-slate-700">취소</button>
                <button onClick={handleApplyBulkListening} className="px-6 py-2.5 rounded-xl bg-emerald-600 text-white font-black text-sm shadow-md">주차별 폴더에 적용하기</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-6 right-6 bg-slate-800 text-white px-6 py-3 rounded-full font-bold shadow-2xl z-[560]">
          {toast}
        </div>
      )}
    </div>
  );
}