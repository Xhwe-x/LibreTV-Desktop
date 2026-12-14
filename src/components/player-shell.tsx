'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import Artplayer from 'artplayer';
import Hls, { type HlsConfig } from 'hls.js';

import { PlaybackRecovery, describeHlsError } from '@/lib/playback-recovery';
import { createHlsLoader } from '@/lib/hls-loader';
import {
  getVideoPrefetcher,
  getNextEpisodePrefetcher,
} from '@/lib/video-prefetcher';
import { attachVolumeBoost, type VolumeBoostHandle } from '@/lib/volume-boost';
import { CONTROL_SHOW_CLASS, syncMiniProgressBar } from '@/lib/mini-progress-bar';
import { loadCacheSettings } from '@/lib/video-cache';
import { formatTime } from '@/lib/utils';
import { prefersTouchPointer } from '@/lib/touch-pointer';
import { isModalDialogOpen } from '@/lib/ui-shell';
import { canReportEpisodeProgress, shouldRestorePlaybackPosition } from '@/lib/playback-guards';
import { useTheme } from './theme';
import { Spinner } from './states';
import { Icon } from './icon';
import {
  findActiveSegment,
  findCrossedEnding,
  resolveSegments,
  SEGMENT_COLORS,
  SEGMENT_LABELS,
  type ResolvedSegment,
  type SkipMark,
  type SkipSegment,
} from '@/lib/skip-marks';
import {
  ART_DEFAULT_CONTROL_HIDE_MS,
  DESKTOP_CONTROL_HIDE_MS,
  TOUCH_CONTROL_HIDE_MS,
} from '@/lib/control-hide';

const round1 = (v: number) => Math.round(v * 10) / 10;
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];

export interface PlayerSkipApi {
  getCurrentTime(): number;
  getDuration(): number;
  seek(seconds: number): void;
  pause(): void;
  isPaused(): boolean;
}

interface PlayerShellProps {
  url: string;
  title: string;
  adFilter: boolean;
  autoplayNext: boolean;
  skipMark?: SkipMark;
  autoSkipSegments: boolean;
  volumeBoost: boolean;
  miniProgressBar?: boolean;
  pendingStart: number | null;
  onPendingStart: (start: number | null) => void;
  onPlayerApi?: (api: PlayerSkipApi | null) => void;
  onRecordSegment?: (segment: SkipSegment) => void;
  episodeKey?: string;
  nextUrl?: string;
  nextEpisodeKey?: string;
  getRestorePosition?: () =>
    | number
    | { position: number; explicit?: boolean }
    | Promise<number | { position: number; explicit?: boolean }>;
  onTimeUpdate?: (position: number, duration: number, episodeKey?: string) => void;
  onEnded?: () => void;
  onPause?: (position: number, duration: number, episodeKey?: string) => void;
  onQuality?: (height: number) => void;
  /** 恢复策略判源不可用（重试耗尽/格式硬失败）或用户点错误层「切换资源」时回调 */
  onRequestSwitchSource?: (reason: string) => void;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  hasPrevEpisode?: boolean;
  hasNextEpisode?: boolean;
  /** 挂载在播放器内部顶层的扩展浮层（如 3 秒自动连播倒计时），确保网页全屏与原生全屏下同样可见 */
  overlaySlot?: ReactNode;
}

export function PlayerShell({
  url,
  title,
  adFilter,
  autoplayNext,
  skipMark,
  autoSkipSegments,
  volumeBoost,
  miniProgressBar = true,
  pendingStart,
  onPendingStart,
  onPlayerApi,
  onRecordSegment,
  episodeKey,
  nextUrl,
  nextEpisodeKey,
  getRestorePosition,
  onTimeUpdate,
  onEnded,
  onPause,
  onQuality,
  onRequestSwitchSource,
  onPrevEpisode,
  onNextEpisode,
  hasPrevEpisode,
  hasNextEpisode,
  overlaySlot,
}: PlayerShellProps) {
  const { resolved: themeMode } = useTheme();
  const accentHex = themeMode === 'dark' ? '#00b8e6' : '#2563eb';

  const containerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const artRef = useRef<any>(null);
  const hlsRef = useRef<Hls | null>(null);
  const volumeBoostRef = useRef<VolumeBoostHandle | null>(null);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const [loadingText, setLoadingText] = useState('正在连接视频源…');
  const [showPoster, setShowPoster] = useState(true);
  const [holdBoostActive, setHoldBoostActive] = useState(false);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 底层 video 当前实际加载的剧集键与代数，防止切集瞬间 A 集迟到事件/异步恢复写脏 B 集 */
  const loadedEpisodeKeyRef = useRef<string | undefined>(undefined);
  const episodeGenRef = useRef(0);
  /** 同集原地重试/切换过滤时的即时秒数锚点，优先级高于已过期的历史/URL 参数 */
  const inPlaceRetryPosRef = useRef<{ gen: number; position: number } | null>(null);

  const propsRef = useRef({
    url, title, adFilter, autoplayNext, skipMark, autoSkipSegments, volumeBoost, miniProgressBar,
    pendingStart, onPendingStart, onPlayerApi, onRecordSegment,
    episodeKey, nextUrl, nextEpisodeKey,
    getRestorePosition, onTimeUpdate, onEnded, onPause, onQuality, onRequestSwitchSource,
    onPrevEpisode, onNextEpisode, hasPrevEpisode, hasNextEpisode,
  });
  propsRef.current = {
    url, title, adFilter, autoplayNext, skipMark, autoSkipSegments, volumeBoost, miniProgressBar,
    pendingStart, onPendingStart, onPlayerApi, onRecordSegment,
    episodeKey, nextUrl, nextEpisodeKey,
    getRestorePosition, onTimeUpdate, onEnded, onPause, onQuality, onRequestSwitchSource,
    onPrevEpisode, onNextEpisode, hasPrevEpisode, hasNextEpisode,
  };

  const reportQuality = (height: number) => {
    if (height > 0) propsRef.current.onQuality?.(height);
  };

  const mediaHealthyRef = useRef(true);
  const playbackStartedRef = useRef(false);
  const videoErrorRetryUsedRef = useRef(false);
  const restoredRef = useRef(false);
  const restoreCleanupRef = useRef<(() => void) | null>(null);
  const lastPrefetchEnsureRef = useRef(0);
  const currentMediaUrlRef = useRef(url);
  const recoveryRef = useRef<PlaybackRecovery | null>(null);
  const endedRef = useRef(false);
  const handledSegmentsRef = useRef<Set<string>>(new Set());
  const suppressedAutoRef = useRef<Set<string>>(new Set());
  const lastSampleRef = useRef(0);
  const [skipPrompt, setSkipPrompt] = useState<ResolvedSegment | null>(null);
  const skipPromptRef = useRef<ResolvedSegment | null>(null);
  const [undoSkip, setUndoSkip] = useState<{ from: number; segment: ResolvedSegment } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerOverControlsRef = useRef(false);

  const showHint = (text: string) => {
    setHint(text);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => setHint(''), 2200);
  };

  const buildHlsConfig = (): Partial<HlsConfig> => {
    const p = propsRef.current;
    const cacheSettings = loadCacheSettings();
    const cacheEnabled = cacheSettings.enabled && !!p.episodeKey;
    return {
      debug: false,
      enableWorker: true,
      backBufferLength: 90,
      maxBufferLength: cacheEnabled ? 120 : 30,
      maxMaxBufferLength: cacheEnabled ? 600 : 60,
      maxBufferSize: (cacheEnabled ? 90 : 30) * 1000 * 1000,
      maxBufferHole: 0.5,
      fragLoadingMaxRetry: 6,
      fragLoadingRetryDelay: 1000,
      manifestLoadingMaxRetry: 3,
      manifestLoadingRetryDelay: 1000,
      startLevel: -1,
      abrEwmaDefaultEstimate: 500_000,
      appendErrorMaxRetry: 5,
      loader: createHlsLoader(Hls, { blockAd: p.adFilter }) as unknown as HlsConfig['loader'],
    };
  };

  const ensurePrefetch = (mediaUrl: string, currentTime: number, horizonSeconds?: number) => {
    const p = propsRef.current;
    if (!p.episodeKey) return;
    getVideoPrefetcher().ensure({
      m3u8Url: mediaUrl,
      currentTime,
      episodeKey: p.episodeKey,
      horizonSeconds,
      onProgress: (stats) => {
        if (stats.state === 'done' && p.nextUrl && p.nextEpisodeKey) {
          getNextEpisodePrefetcher().ensure({
            m3u8Url: p.nextUrl,
            currentTime: 0,
            episodeKey: p.nextEpisodeKey,
            horizonSeconds: 420,
          });
        }
      },
    });
  };

  const updateSkipPrompt = (next: ResolvedSegment | null) => {
    const prev = skipPromptRef.current;
    const same =
      prev === next ||
      (prev !== null &&
        next !== null &&
        prev.type === next.type &&
        prev.start === next.start &&
        prev.end === next.end);
    if (same) return;
    skipPromptRef.current = next;
    setSkipPrompt(next);
  };

  const segmentKey = (s: ResolvedSegment) => `${s.type}:${s.start}`;

  const renderSkipMarks = () => {
    const art = artRef.current;
    const progress = art?.template.$progress;
    if (!progress) return;
    progress.querySelectorAll('[data-skip-segment]').forEach((el: Element) => el.remove());
    const duration = art.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const segments = resolveSegments(propsRef.current.skipMark, duration);
    for (const seg of segments) {
      const el = document.createElement('div');
      el.dataset.skipSegment = '1';
      el.title = `跳过${SEGMENT_LABELS[seg.type]}`;
      const left = (seg.start / duration) * 100;
      const width = Math.max(0.4, ((seg.end - seg.start) / duration) * 100);
      el.style.cssText = `position:absolute;left:${left}%;width:${width}%;top:0;bottom:0;background:${SEGMENT_COLORS[seg.type]};pointer-events:none;`;
      progress.appendChild(el);
    }
  };

  const skipTo = (seconds: number): boolean => {
    const art = artRef.current;
    if (!art || !Number.isFinite(seconds) || seconds < 0) return false;
    try {
      art.currentTime = seconds;
    } catch {
      return false;
    }
    lastSampleRef.current = seconds;
    ensurePrefetch(currentMediaUrlRef.current, seconds);
    return true;
  };

  const rememberSkip = (from: number, segment: ResolvedSegment) => {
    setUndoSkip({ from, segment });
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = setTimeout(() => setUndoSkip(null), 12_000);
  };

  const undoLastSkip = () => {
    const last = undoSkip;
    if (!last) return;
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    handledSegmentsRef.current.delete(segmentKey(last.segment));
    suppressedAutoRef.current.add(segmentKey(last.segment));
    skipTo(last.from);
    setUndoSkip(null);
    showHint('已撤回跳过');
  };

  const finishBySkip = (ending?: ResolvedSegment) => {
    const art = artRef.current;
    if (ending) handledSegmentsRef.current.add(segmentKey(ending));
    endedRef.current = true;
    updateSkipPrompt(null);
    setUndoSkip(null);
    try {
      art?.pause();
    } catch {
      /* 忽略 */
    }
    showHint('已跳过片尾');
    propsRef.current.onEnded?.();
  };

  const setupHls = (
    video: HTMLVideoElement,
    mediaUrl: string,
    allowProxyFallback: boolean,
    gen: number
  ) => {
    const isStale = () => episodeGenRef.current !== gen;
    restoreCleanupRef.current?.();
    restoreCleanupRef.current = null;
    hlsRef.current?.destroy();
    currentMediaUrlRef.current = mediaUrl;
    const hls = new Hls(buildHlsConfig());
    hlsRef.current = hls;

    let restoreInFlight = false;
    const restoreAndStart = async () => {
      if (isStale() || restoredRef.current || restoreInFlight) return;
      const duration = artRef.current?.duration || video.duration || 0;
      if (!Number.isFinite(duration) || duration <= 0) return;

      restoreInFlight = true;
      try {
        const retryAnchor =
          inPlaceRetryPosRef.current && inPlaceRetryPosRef.current.gen === gen
            ? inPlaceRetryPosRef.current.position
            : null;
        if (retryAnchor !== null) inPlaceRetryPosRef.current = null;
        const rawSaved =
          retryAnchor !== null
            ? { position: retryAnchor, explicit: true }
            : await propsRef.current.getRestorePosition?.();
        // 关键：异步读取进度期间若用户已切集，立刻丢弃旧恢复，绝不把 A 集位置 seek 到 B 集
        if (isStale()) return;
        const saved = typeof rawSaved === 'number' ? rawSaved : rawSaved?.position ?? 0;
        const explicit = typeof rawSaved === 'object' && rawSaved !== null ? Boolean(rawSaved.explicit) : false;
        const currentDuration = artRef.current?.duration || video.duration || duration;
        let prefetchAnchor = video.currentTime;
        if (shouldRestorePlaybackPosition({ position: saved, duration: currentDuration, explicit })) {
          if (artRef.current) artRef.current.currentTime = saved;
          prefetchAnchor = saved;
          showHint(`已从 ${formatTime(saved)} 继续播放`);
        }
        restoredRef.current = true;
        restoreCleanupRef.current?.();
        restoreCleanupRef.current = null;
        ensurePrefetch(mediaUrl, prefetchAnchor);
        video.play().catch(() => {});
      } catch {
        // 忽略恢复错误
      } finally {
        restoreInFlight = false;
      }
    };

    const restoreEvents = ['loadedmetadata', 'durationchange', 'canplay'] as const;
    const onRestoreEvent = () => { void restoreAndStart(); };
    restoreEvents.forEach((event) => video.addEventListener(event, onRestoreEvent));
    restoreCleanupRef.current = () => {
      restoreEvents.forEach((event) => video.removeEventListener(event, onRestoreEvent));
    };

    hls.loadSource(mediaUrl);
    hls.attachMedia(video);

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (isStale()) return;
      recoveryRef.current?.markHealthy();
      setLoadingText('缓冲首帧中…');
      const heights = hls.levels
        .map((level) => level.height)
        .filter((h): h is number => typeof h === 'number' && h > 0);
      if (heights.length > 0) reportQuality(Math.max(...heights));
      void restoreAndStart();
    });
    hls.on(Hls.Events.FRAG_LOADED, () => {
      if (!isStale()) recoveryRef.current?.markHealthy();
    });
    hls.on(Hls.Events.LEVEL_LOADED, (_evt, data) => {
      if (isStale()) return;
      const height = data.levelInfo?.height;
      if (typeof height === 'number') reportQuality(height);
    });
    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      if (!isStale()) mediaHealthyRef.current = true;
    });

    hls.on(Hls.Events.ERROR, (_evt, data) => {
      if (isStale() || !data.fatal) return;
      const recovery = recoveryRef.current;
      if (!recovery) return;
      const decision = recovery.onFatal(data.type, data.details);
      switch (decision.action) {
        case 'ignore':
          break;
        case 'retry': {
          if (
            allowProxyFallback &&
            !mediaUrl.startsWith('/api/proxy') &&
            (decision.attempt >= 2 || data.details === 'manifestLoadError')
          ) {
            setLoadingText('直连失败，改用代理重试…');
            showHint('直连失败，改用代理重试…');
            setupHls(video, `/api/proxy?url=${encodeURIComponent(mediaUrl)}`, false, gen);
            return;
          }
          setLoadingText(`${decision.reason}（第 ${decision.attempt} 次）…`);
          showHint(`${decision.reason}（第 ${decision.attempt} 次）…`);
          recovery.schedule(decision.delayMs, () => {
            if (!isStale()) hls.startLoad();
          });
          break;
        }
        case 'recover-media': {
          showHint(`${decision.reason}（第 ${decision.attempt} 次）…`);
          if (decision.swapAudio) hls.swapAudioCodec?.();
          hls.recoverMediaError();
          break;
        }
        case 'switch-source': {
          const message = `${describeHlsError(data.type, data.details)}：${decision.reason}`;
          // 无论起播前还是播放中断流，都保留可操作的错误遮罩，防止用户关闭换源窗后陷入黑屏死态
          setError(`视频加载失败，${message}`);
          if (playbackStartedRef.current) {
            showHint('当前源异常中断，建议切换资源');
            propsRef.current.onRequestSwitchSource?.(decision.reason);
          }
          break;
        }
      }
    });
  };

  const loadEpisode = (targetUrl: string, targetEpisodeKey?: string) => {
    if (!targetUrl) return;
    const art = artRef.current;
    // 切集或同集原地重试前，先把当前已起播的真实秒数按原 episodeKey 落盘：
    // - 跨集切换：落盘到 A 集，绝不串写到 B 集；
    // - 同集原地重试：保留刚看到的进度（如 90s），避免跳回旧的换源秒数（如 7s）
    const prevKey = loadedEpisodeKeyRef.current;
    const isSameEpisodeReload = Boolean(prevKey && prevKey === targetEpisodeKey);
    let inPlaceResumeSec = 0;
    if (
      art &&
      prevKey &&
      restoredRef.current &&
      playbackStartedRef.current &&
      !endedRef.current &&
      Number.isFinite(art.duration) &&
      art.duration > 0
    ) {
      propsRef.current.onPause?.(art.currentTime, art.duration, prevKey);
      if (isSameEpisodeReload && Number.isFinite(art.currentTime) && art.currentTime >= 2) {
        inPlaceResumeSec = art.currentTime;
      }
    }

    const gen = ++episodeGenRef.current;
    inPlaceRetryPosRef.current =
      inPlaceResumeSec > 0 ? { gen, position: inPlaceResumeSec } : null;
    loadedEpisodeKeyRef.current = targetEpisodeKey;
    mediaHealthyRef.current = true;
    playbackStartedRef.current = false;
    videoErrorRetryUsedRef.current = false;
    restoredRef.current = false;
    lastPrefetchEnsureRef.current = 0;
    handledSegmentsRef.current.clear();
    suppressedAutoRef.current.clear();
    lastSampleRef.current = 0;
    endedRef.current = false;
    updateSkipPrompt(null);
    setUndoSkip(null);
    recoveryRef.current?.dispose();
    recoveryRef.current = new PlaybackRecovery();
    getVideoPrefetcher().stop();
    setError('');
    setLoadingText('正在连接视频源…');
    setShowPoster(true);
    if (!art) return;
    setupHls(art.video, targetUrl, true, gen);
  };

  // —— 创建播放器（仅一次，挂载即创建） ——
  useEffect(() => {
    if (!containerRef.current || !propsRef.current.url) return;
    const initialUrl = propsRef.current.url;
    const initialGen = ++episodeGenRef.current;
    loadedEpisodeKeyRef.current = propsRef.current.episodeKey;
    const touchPointer = prefersTouchPointer();
    Artplayer.CONTROL_HIDE_TIME = touchPointer ? TOUCH_CONTROL_HIDE_MS : DESKTOP_CONTROL_HIDE_MS;

    mediaHealthyRef.current = true;
    playbackStartedRef.current = false;
    videoErrorRetryUsedRef.current = false;
    restoredRef.current = false;
    recoveryRef.current = new PlaybackRecovery();
    endedRef.current = false;
    handledSegmentsRef.current.clear();
    suppressedAutoRef.current.clear();
    lastSampleRef.current = 0;

    let lastSave = 0;

    const art = new Artplayer({
      container: containerRef.current,
      url: initialUrl,
      type: 'm3u8',
      volume: 0.8,
      autoplay: true,
      pip: true,
      autoMini: false,
      screenshot: true,
      setting: true,
      playbackRate: true,
      aspectRatio: true,
      fullscreen: true,
      fullscreenWeb: true,
      miniProgressBar: true,
      mutex: true,
      backdrop: true,
      playsInline: true,
      airplay: true,
      hotkey: false,
      theme: accentHex,
      lang: navigator.language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en',
      moreVideoAttr: { crossOrigin: 'anonymous', playsInline: true },
      controls: [
        {
          name: 'prev-episode',
          index: 11,
          position: 'left',
          html: '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="M6 6h2v12H6V6zm3.5 6l8.5 6V6l-8.5 6z"/></svg>',
          tooltip: '上一集 (Alt+←)',
          click: () => {
            if (propsRef.current.hasPrevEpisode) propsRef.current.onPrevEpisode?.();
          },
        },
        {
          name: 'next-episode',
          index: 12,
          position: 'left',
          html: '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><path fill="currentColor" d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>',
          tooltip: '下一集 (Alt+→)',
          click: () => {
            if (propsRef.current.hasNextEpisode) propsRef.current.onNextEpisode?.();
          },
        },
      ],
      customType: {
        m3u8: (video: HTMLVideoElement, mediaUrl: string) => {
          setupHls(video, mediaUrl, true, initialGen);
        },
      },
    });
    artRef.current = art;
    const playerEl = art.template?.$player as HTMLElement | undefined;
    if (playerEl) {
      playerEl.style.setProperty('--art-fullscreen-web-index', '45');
    }
    setPortalTarget(playerEl ?? null);

    art.on('video:playing', () => {
      if (!propsRef.current.volumeBoost) return;
      if (!volumeBoostRef.current) {
        volumeBoostRef.current = attachVolumeBoost(art.video);
      }
    });

    art.on('control', (show: boolean) => {
      syncMiniProgressBar(art.template?.$player?.classList, {
        enabled: propsRef.current.miniProgressBar,
        controlsShown: show,
      });
    });

    renderSkipMarks();
    art.on('video:durationchange', renderSkipMarks);
    art.on('fullscreen', renderSkipMarks);
    art.on('fullscreenWeb', renderSkipMarks);
    art.on('resize', renderSkipMarks);

    art.on('video:ratechange', () => {
      const video = art.video;
      if (video && !keyHoldBoostActive && video.playbackRate !== video.defaultPlaybackRate) {
        video.defaultPlaybackRate = video.playbackRate;
      }
    });

    propsRef.current.onPlayerApi?.({
      getCurrentTime: () => {
        const current = artRef.current?.currentTime;
        return typeof current === 'number' && Number.isFinite(current) ? current : 0;
      },
      getDuration: () => {
        const duration = artRef.current?.duration;
        return typeof duration === 'number' && Number.isFinite(duration) ? duration : 0;
      },
      seek: (seconds) => {
        if (!Number.isFinite(seconds) || seconds < 0) return;
        try {
          artRef.current.currentTime = seconds;
        } catch {
          /* 忽略 */
        }
      },
      pause: () => {
        try {
          artRef.current?.pause();
        } catch {
          /* 忽略 */
        }
      },
      isPaused: () => artRef.current?.video?.paused ?? true,
    });

    const reportVideoHeight = () => {
      const height = art.video?.videoHeight;
      if (typeof height === 'number' && height > 0) reportQuality(height);
    };
    art.on('video:loadedmetadata', reportVideoHeight);
    art.on('video:canplay', reportVideoHeight);
    art.video?.addEventListener('resize', reportVideoHeight);

    art.on('video:loadedmetadata', () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (art as any).title = propsRef.current.title;
      } catch {
        /* 忽略 */
      }
    });

    art.on('video:playing', () => {
      playbackStartedRef.current = true;
      setShowPoster(false);
      if (mediaHealthyRef.current) setError('');
      reportVideoHeight();
    });
    art.on('video:error', () => {
      mediaHealthyRef.current = false;
      if (!playbackStartedRef.current && !videoErrorRetryUsedRef.current) {
        videoErrorRetryUsedRef.current = true;
        setLoadingText('播放异常，正在重试…');
        showHint('播放异常，正在重试…');
        setupHls(art.video, currentMediaUrlRef.current, true, episodeGenRef.current);
        return;
      }
      setError('视频播放失败，请重试或切换其他资源');
    });
    art.on('video:timeupdate', () => {
      const now = Date.now();
      const progressAllowed = canReportEpisodeProgress({
        loadedEpisodeKey: loadedEpisodeKeyRef.current,
        currentEpisodeKey: propsRef.current.episodeKey,
        restored: restoredRef.current,
        playbackStarted: playbackStartedRef.current,
        ended: endedRef.current,
        duration: art.duration,
      });
      if (progressAllowed && now - lastSave > 5000) {
        lastSave = now;
        propsRef.current.onTimeUpdate?.(art.currentTime, art.duration, loadedEpisodeKeyRef.current);
      }
      if (now - lastPrefetchEnsureRef.current > 30_000) {
        lastPrefetchEnsureRef.current = now;
        ensurePrefetch(currentMediaUrlRef.current, art.currentTime);
      }

      const p = propsRef.current;
      const current = art.currentTime;
      const duration = art.duration;
      const previous = lastSampleRef.current;
      lastSampleRef.current = current;
      const segments = resolveSegments(p.skipMark, duration);

      if (
        p.autoSkipSegments &&
        restoredRef.current &&
        playbackStartedRef.current &&
        findCrossedEnding(segments, previous, current)
      ) {
        const ending = segments.find(
          (s) => s.type === 'ending' && previous < s.start && current >= s.start
        );
        finishBySkip(ending);
        return;
      }

      const active = findActiveSegment(segments, current);
      if (
        active &&
        active.type !== 'ending' &&
        p.autoSkipSegments &&
        !handledSegmentsRef.current.has(segmentKey(active)) &&
        !suppressedAutoRef.current.has(segmentKey(active)) &&
        restoredRef.current &&
        playbackStartedRef.current
      ) {
        if (skipTo(active.end)) {
          handledSegmentsRef.current.add(segmentKey(active));
          rememberSkip(current, active);
          showHint(active.type === 'opening' ? '已跳过片头' : '已跳过中段');
        }
      }

      const prompt =
        active && !handledSegmentsRef.current.has(segmentKey(active)) ? active : null;
      updateSkipPrompt(prompt);
    });
    art.on('video:seeked', () => {
      ensurePrefetch(currentMediaUrlRef.current, art.currentTime);
      const current = art.currentTime;
      lastSampleRef.current = current;
      const segments = resolveSegments(propsRef.current.skipMark, art.duration);
      const active = findActiveSegment(segments, current);
      const prompt =
        active && !handledSegmentsRef.current.has(segmentKey(active)) ? active : null;
      updateSkipPrompt(prompt);
    });
    art.on('video:pause', () => {
      if (
        canReportEpisodeProgress({
          loadedEpisodeKey: loadedEpisodeKeyRef.current,
          currentEpisodeKey: propsRef.current.episodeKey,
          restored: restoredRef.current,
          playbackStarted: playbackStartedRef.current,
          ended: endedRef.current,
          duration: art.duration,
        })
      ) {
        propsRef.current.onPause?.(art.currentTime, art.duration, loadedEpisodeKeyRef.current);
      }
      getVideoPrefetcher().setThrottled(false);
      ensurePrefetch(currentMediaUrlRef.current, art.currentTime, 0);
      // 暂停时保持控制栏可见，方便拖进度条或读取当前时间
      if (!touchPointer) art.controls.show = true;
    });
    art.on('video:waiting', () => {
      getVideoPrefetcher().setThrottled(true);
    });
    art.on('video:playing', () => {
      getVideoPrefetcher().setThrottled(false);
    });
    art.on('video:ended', () => {
      if (endedRef.current) return;
      endedRef.current = true;
      updateSkipPrompt(null);
      propsRef.current.onEnded?.();
    });

    // —— 桌面长按 → 临时 3 倍速状态 ——
    let rightHoldTimer: ReturnType<typeof setTimeout> | null = null;
    let keyHoldBoostActive = false;
    let keyOriginalRate = 1.0;
    let rightKeyPending = false;

    const releaseKeyHoldBoost = () => {
      if (rightHoldTimer) {
        clearTimeout(rightHoldTimer);
        rightHoldTimer = null;
      }
      if (keyHoldBoostActive) {
        keyHoldBoostActive = false;
        setHoldBoostActive(false);
        const video = artRef.current?.video as HTMLVideoElement | undefined;
        if (video) {
          video.playbackRate = keyOriginalRate;
          video.defaultPlaybackRate = keyOriginalRate;
        }
        showHint(`恢复 ${keyOriginalRate}x 倍速`);
      }
      rightKeyPending = false;
    };

    // —— 完整键盘快捷键（含模态隔离） ——
    const shortcuts = (e: KeyboardEvent) => {
      if (isModalDialogOpen()) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.closest('button'))
      ) {
        return;
      }
      if (e.ctrlKey || e.metaKey) return;
      const current = artRef.current;
      if (!current) return;

      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        return;
      }
      if (e.altKey) return;

      // 数字键 0-9 跳转百分比
      if (!e.shiftKey && /^[0-9]$/.test(e.key)) {
        const dur = current.duration;
        if (Number.isFinite(dur) && dur > 0) {
          const pct = Number(e.key) * 10;
          current.currentTime = (dur * pct) / 100;
          showHint(`跳转至 ${pct}% (${formatTime(current.currentTime)})`);
          e.preventDefault();
        }
        return;
      }

      switch (e.key) {
        case 'ArrowLeft': {
          e.preventDefault();
          const step = e.shiftKey ? 30 : 5;
          current.currentTime = Math.max(0, current.currentTime - step);
          showHint(`快退 ${step}s`);
          break;
        }
        case 'ArrowRight': {
          e.preventDefault();
          if (e.shiftKey) {
            const dur = Number.isFinite(current.duration) ? current.duration : current.currentTime + 30;
            current.currentTime = Math.min(Math.max(0, dur - 0.5), current.currentTime + 30);
            showHint('快进 30s');
            break;
          }
          if (e.repeat) break;
          rightKeyPending = true;
          if (rightHoldTimer) clearTimeout(rightHoldTimer);
          rightHoldTimer = setTimeout(() => {
            rightHoldTimer = null;
            const video = artRef.current?.video as HTMLVideoElement | undefined;
            if (!video || video.paused) return;
            keyOriginalRate = video.playbackRate || 1.0;
            keyHoldBoostActive = true;
            video.playbackRate = 3.0;
            setHoldBoostActive(true);
          }, 340);
          break;
        }
        case 'ArrowUp': {
          e.preventDefault();
          current.volume = Math.min(1, Math.round((current.volume + 0.1) * 10) / 10);
          if (current.muted && current.volume > 0) current.muted = false;
          showHint(`音量 ${Math.round(current.volume * 100)}%`);
          break;
        }
        case 'ArrowDown': {
          e.preventDefault();
          current.volume = Math.max(0, Math.round((current.volume - 0.1) * 10) / 10);
          showHint(`音量 ${Math.round(current.volume * 100)}%`);
          break;
        }
        case ' ': {
          e.preventDefault();
          current.toggle();
          showHint(current.playing ? '暂停' : '播放');
          break;
        }
        case 'm':
        case 'M': {
          e.preventDefault();
          current.muted = !current.muted;
          showHint(current.muted ? '已静音' : `音量 ${Math.round(current.volume * 100)}%`);
          break;
        }
        case 'f':
        case 'F': {
          e.preventDefault();
          current.fullscreen = !current.fullscreen;
          break;
        }
        case 'w':
        case 'W': {
          e.preventDefault();
          current.fullscreenWeb = !current.fullscreenWeb;
          break;
        }
        case '[':
        case ']':
        case '\\': {
          e.preventDefault();
          const video = current.video as HTMLVideoElement | undefined;
          if (!video) break;
          let nextRate = 1;
          if (e.key !== '\\') {
            const curRate = video.playbackRate || 1;
            const nearestIdx = PLAYBACK_RATES.reduce(
              (best, r, i) => (Math.abs(r - curRate) < Math.abs(PLAYBACK_RATES[best] - curRate) ? i : best),
              2
            );
            const targetIdx = Math.min(
              PLAYBACK_RATES.length - 1,
              Math.max(0, nearestIdx + (e.key === ']' ? 1 : -1))
            );
            nextRate = PLAYBACK_RATES[targetIdx];
          }
          video.playbackRate = nextRate;
          video.defaultPlaybackRate = nextRate;
          showHint(`倍速 ${nextRate}x`);
          break;
        }
        case 'i':
        case 'I':
          if (!e.shiftKey) break;
          propsRef.current.onRecordSegment?.({
            type: 'opening',
            start: 0,
            end: round1(current.currentTime),
          });
          e.preventDefault();
          break;
        case 'o':
        case 'O':
          if (!e.shiftKey) break;
          propsRef.current.onRecordSegment?.({
            type: 'ending',
            start: round1(current.currentTime),
            end: -1,
          });
          e.preventDefault();
          break;
        case 's':
        case 'S':
          if (!e.shiftKey) break;
          propsRef.current.onPendingStart(round1(current.currentTime));
          showHint('片段起点已记录，播放到终点后按 Shift+E');
          e.preventDefault();
          break;
        case 'e':
        case 'E': {
          if (!e.shiftKey) break;
          const start = propsRef.current.pendingStart;
          if (start === null) {
            showHint('请先按 Shift+S 记录片段起点');
          } else {
            const end = round1(current.currentTime);
            propsRef.current.onPendingStart(null);
            propsRef.current.onRecordSegment?.({ type: 'middle', start, end });
          }
          e.preventDefault();
          break;
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowRight' || !rightKeyPending) return;
      if (keyHoldBoostActive) {
        releaseKeyHoldBoost();
        return;
      }
      if (rightHoldTimer) {
        clearTimeout(rightHoldTimer);
        rightHoldTimer = null;
      }
      rightKeyPending = false;
      const current = artRef.current;
      if (!current || isModalDialogOpen()) return;
      const dur = Number.isFinite(current.duration) ? current.duration : current.currentTime + 5;
      current.currentTime = Math.min(Math.max(0, dur - 0.5), current.currentTime + 5);
      showHint('快进 5s');
    };

    document.addEventListener('keydown', shortcuts);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releaseKeyHoldBoost);

    // —— 移动端长按 3 倍速 & 桌面悬停感知控制栏自动隐藏 ——
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    let isLongPress = false;
    let originalRate = 1.0;
    const el = containerRef.current;

    let controlHideTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleHideControls = () => {
      if (controlHideTimer) clearTimeout(controlHideTimer);
      controlHideTimer = setTimeout(() => {
        if (pointerOverControlsRef.current) return;
        if (art.setting.show) return;
        if (art.video?.paused) return;
        art.controls.show = false;
      }, DESKTOP_CONTROL_HIDE_MS);
    };
    const showControlsOnPointerMove = (e?: MouseEvent) => {
      if (e) {
        const t = e.target as HTMLElement | null;
        pointerOverControlsRef.current = Boolean(t?.closest?.('.art-controls, .art-settings, .art-bottom'));
      }
      art.controls.show = true;
      scheduleHideControls();
    };
    const hideControlsOnMouseLeave = () => {
      pointerOverControlsRef.current = false;
      if (controlHideTimer) clearTimeout(controlHideTimer);
      controlHideTimer = null;
      if (!art.setting.show && !art.video?.paused) {
        art.controls.show = false;
      }
    };
    if (!touchPointer) {
      el?.addEventListener('mousemove', showControlsOnPointerMove);
      el?.addEventListener('mouseleave', hideControlsOnMouseLeave);
      showControlsOnPointerMove();
    }

    const onTouchStart = (e: TouchEvent) => {
      if (art.video?.paused) return;
      if (isLongPress || longPressTimer) return;
      if ((e.target as HTMLElement).closest?.('.art-controls, .art-settings')) return;
      originalRate = art.video.playbackRate;
      longPressTimer = setTimeout(() => {
        if (art.video?.paused) return;
        art.video.playbackRate = 3.0;
        isLongPress = true;
        setHoldBoostActive(true);
      }, 500);
    };
    const onTouchEnd = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      if (isLongPress) {
        art.video.playbackRate = originalRate;
        isLongPress = false;
        setHoldBoostActive(false);
        showHint(`${originalRate}x 倍速`);
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (isLongPress) e.preventDefault();
    };
    const onContextMenu = (e: Event) => e.preventDefault();
    el?.addEventListener('touchstart', onTouchStart, { passive: false });
    el?.addEventListener('touchend', onTouchEnd);
    el?.addEventListener('touchcancel', onTouchEnd);
    el?.addEventListener('touchmove', onTouchMove, { passive: false });
    el?.addEventListener('contextmenu', onContextMenu);

    const saveOnHide = () => {
      if (
        document.visibilityState === 'hidden' &&
        canReportEpisodeProgress({
          loadedEpisodeKey: loadedEpisodeKeyRef.current,
          currentEpisodeKey: propsRef.current.episodeKey,
          restored: restoredRef.current,
          playbackStarted: playbackStartedRef.current,
          ended: endedRef.current,
          duration: art.duration,
        })
      ) {
        propsRef.current.onPause?.(art.currentTime, art.duration, loadedEpisodeKeyRef.current);
      }
    };
    document.addEventListener('visibilitychange', saveOnHide);

    return () => {
      releaseKeyHoldBoost();
      if (
        canReportEpisodeProgress({
          loadedEpisodeKey: loadedEpisodeKeyRef.current,
          currentEpisodeKey: propsRef.current.episodeKey,
          restored: restoredRef.current,
          playbackStarted: playbackStartedRef.current,
          ended: endedRef.current,
          duration: art.duration,
        })
      ) {
        try {
          propsRef.current.onPause?.(art.currentTime, art.duration, loadedEpisodeKeyRef.current);
        } catch {
          /* 忽略 */
        }
      }
      setPortalTarget(null);
      document.removeEventListener('keydown', shortcuts);
      document.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', releaseKeyHoldBoost);
      document.removeEventListener('visibilitychange', saveOnHide);
      volumeBoostRef.current?.dispose();
      volumeBoostRef.current = null;
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      el?.removeEventListener('touchstart', onTouchStart);
      el?.removeEventListener('touchend', onTouchEnd);
      el?.removeEventListener('touchcancel', onTouchEnd);
      el?.removeEventListener('touchmove', onTouchMove);
      el?.removeEventListener('contextmenu', onContextMenu);
      art.video?.removeEventListener('resize', reportVideoHeight);
      el?.removeEventListener('mousemove', showControlsOnPointerMove);
      el?.removeEventListener('mouseleave', hideControlsOnMouseLeave);
      if (controlHideTimer) clearTimeout(controlHideTimer);
      restoreCleanupRef.current?.();
      restoreCleanupRef.current = null;
      Artplayer.CONTROL_HIDE_TIME = ART_DEFAULT_CONTROL_HIDE_MS;
      hlsRef.current?.destroy();
      hlsRef.current = null;
      recoveryRef.current?.dispose();
      getVideoPrefetcher().stop();
      propsRef.current.onPlayerApi?.(null);
      art.destroy();
      artRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 动态同步 ArtPlayer 主题色（亮/暗主题切换即时响应）
  useEffect(() => {
    const playerEl = artRef.current?.template?.$player as HTMLElement | undefined;
    if (playerEl) {
      playerEl.style.setProperty('--art-theme', accentHex);
    }
  }, [accentHex]);

  // 自动连播开关变更时给一次轻量瞬时提示，不再常驻水印遮挡画面
  const firstAutoplayRef = useRef(true);
  useEffect(() => {
    if (firstAutoplayRef.current) {
      firstAutoplayRef.current = false;
      return;
    }
    showHint(autoplayNext ? '自动连播已开启' : '自动连播已关闭');
  }, [autoplayNext]);

  useEffect(() => {
    const video = artRef.current?.video as HTMLVideoElement | undefined;
    if (!video) return;
    if (volumeBoost) {
      volumeBoostRef.current = attachVolumeBoost(video) ?? volumeBoostRef.current;
      volumeBoostRef.current?.setBoost(true);
    } else {
      volumeBoostRef.current?.setBoost(false);
    }
  }, [volumeBoost]);

  useEffect(() => {
    const player = artRef.current?.template?.$player;
    if (!player) return;
    syncMiniProgressBar(player.classList, {
      enabled: miniProgressBar,
      controlsShown: player.classList.contains(CONTROL_SHOW_CLASS),
    });
  }, [miniProgressBar]);

  useEffect(() => {
    const controls = artRef.current?.controls;
    if (!controls) return;
    controls.update({
      name: 'prev-episode',
      style: { opacity: hasPrevEpisode ? '1' : '0.4', pointerEvents: hasPrevEpisode ? 'auto' : 'none' },
    });
    controls.update({
      name: 'next-episode',
      style: { opacity: hasNextEpisode ? '1' : '0.4', pointerEvents: hasNextEpisode ? 'auto' : 'none' },
    });
  }, [hasPrevEpisode, hasNextEpisode, url]);

  useEffect(() => {
    const art = artRef.current;
    if (!art) return;
    const current = art.currentTime;
    lastSampleRef.current = Number.isFinite(current) ? current : 0;
    const segments = resolveSegments(skipMark, art.duration);
    const active = findActiveSegment(segments, current);
    const prompt =
      active && !handledSegmentsRef.current.has(segmentKey(active)) ? active : null;
    updateSkipPrompt(prompt);
    renderSkipMarks();
  }, [skipMark]);

  const firstUrlRef = useRef(true);
  useEffect(() => {
    if (firstUrlRef.current) {
      firstUrlRef.current = false;
      return;
    }
    loadEpisode(url, episodeKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, episodeKey]);

  const firstAdFilterRef = useRef(true);
  useEffect(() => {
    if (firstAdFilterRef.current) {
      firstAdFilterRef.current = false;
      return;
    }
    if (artRef.current && hlsRef.current) {
      loadEpisode(currentMediaUrlRef.current || propsRef.current.url, propsRef.current.episodeKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adFilter]);

  // 所有播放器内浮层统一挂载到 ArtPlayer $player 内，确保网页全屏与原生全屏顶层均正常显示
  const overlays = (
    <>
      {/* 起播前占位图 + 居中连接状态指示 */}
      {showPoster && !error && (
        <div
          className="absolute inset-0 z-[75] bg-black pointer-events-none flex items-center justify-center"
          style={{
            backgroundImage: 'url(/player-poster.png)',
            backgroundSize: 'contain',
            backgroundPosition: 'center',
            backgroundRepeat: 'no-repeat',
          }}
        >
          <div className="flex items-center gap-2.5 rounded-full bg-black/75 border border-white/10 px-4 py-2 text-xs text-white/90 shadow-lg backdrop-blur-sm">
            <Spinner size="sm" tone="onDark" />
            <span>{loadingText}</span>
          </div>
        </div>
      )}

      {/* 长按 → / 触屏长按 3 倍速脉冲指示 */}
      {holdBoostActive && !error && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[70] flex items-center gap-1.5 rounded-full bg-black/75 border border-accent/40 px-3.5 py-1.5 text-xs font-medium text-white pointer-events-none animate-pulse">
          <span className="text-accent">▶▶</span>
          <span>3.0x 倍速播放中</span>
        </div>
      )}

      {/* 跳过片段提示按钮 */}
      {!error && skipPrompt && (
        <button
          type="button"
          className="absolute bottom-16 left-1/2 -translate-x-1/2 z-[70] rounded-full bg-black/75 border border-white/15 px-4 py-2 text-sm text-white transition-colors hover:bg-black/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          onClick={() => {
            if (skipPrompt.type === 'ending') {
              finishBySkip(skipPrompt);
              return;
            }
            const from = artRef.current?.currentTime ?? 0;
            if (skipTo(skipPrompt.end)) {
              handledSegmentsRef.current.add(segmentKey(skipPrompt));
              rememberSkip(from, skipPrompt);
              updateSkipPrompt(null);
              showHint(skipPrompt.type === 'opening' ? '已跳过片头' : '已跳过中段');
            }
          }}
        >
          {skipPrompt.type === 'ending'
            ? '跳过片尾'
            : skipPrompt.type === 'opening'
              ? '跳过片头'
              : '跳过中段'}
        </button>
      )}

      {/* 错误遮罩：提供「切换其他资源」与「原地重试」（无需整页 reload） */}
      {error && (
        <div className="absolute inset-0 z-[80] flex flex-col items-center justify-center gap-3 bg-black/85 px-6 text-center">
          <Icon name="alert" className="w-7 h-7 text-danger" />
          <p className="text-white/90 text-sm max-w-md leading-relaxed">{error}</p>
          <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
            {onRequestSwitchSource && (
              <button
                type="button"
                className="btn-primary btn-sm"
                onClick={() => onRequestSwitchSource('manual')}
              >
                切换其他资源
              </button>
            )}
            <button
              type="button"
              className="btn-ghost btn-sm !bg-white/10 !text-white !border-white/20 hover:!bg-white/20"
              onClick={() => loadEpisode(propsRef.current.url, propsRef.current.episodeKey)}
            >
              重新加载当前源
            </button>
          </div>
        </div>
      )}

      {/* 顶部 HUD 提示与跳过撤销 */}
      {(hint || undoSkip) && !holdBoostActive && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[70] flex items-center gap-2 rounded-full bg-black/75 border border-white/10 px-3.5 py-1.5 text-xs sm:text-sm text-white animate-fade-in">
          <span className="pointer-events-none">
            {hint || (undoSkip ? `已跳过${SEGMENT_LABELS[undoSkip.segment.type]}` : '')}
          </span>
          {undoSkip && (
            <button
              type="button"
              className="pointer-events-auto shrink-0 rounded-full bg-white/20 px-2 py-0.5 text-xs font-medium transition-colors hover:bg-white/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              onClick={undoLastSkip}
            >
              撤销
            </button>
          )}
        </div>
      )}

      {overlaySlot}
    </>
  );

  return (
    <div className="relative w-full h-full">
      <div ref={containerRef} className="w-full h-full" style={{ WebkitTouchCallout: 'none' }} />
      {portalTarget ? createPortal(overlays, portalTarget) : overlays}
    </div>
  );
}
