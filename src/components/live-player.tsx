'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Artplayer from 'artplayer';
import Hls, { type HlsConfig } from 'hls.js';
import { Spinner } from './states';
import { Icon } from './icon';
import { useTheme } from './theme';
import { useAuth } from './auth';
import { prefersTouchPointer } from '@/lib/touch-pointer';
import {
  ART_DEFAULT_CONTROL_HIDE_MS,
  DESKTOP_CONTROL_HIDE_MS,
  TOUCH_CONTROL_HIDE_MS,
} from '@/lib/control-hide';
import { attachVolumeBoost, type VolumeBoostHandle } from '@/lib/volume-boost';
import { isModalDialogOpen } from '@/lib/ui-shell';
import {
  LIVE_STAGE_TIMEOUT_MS,
  nextLiveFallbackStage,
  type LivePlayStage,
} from '@/lib/playback-guards';

/**
 * 直播播放器（与点播解耦，保持全屏不掉帧切台）：
 * - ArtPlayer 实例仅在挂载时创建一次；切台（url/retryNonce 变化）只切换底层流引擎，
 *   全屏与网页全屏下用 ↑↓ 或控制条换台不再被踢出全屏；
 * - 引擎分发：.m3u8 → hls.js；.flv → mpegts.js（按需加载）；mp4/webm → 原生 <video>；
 * - 补齐桌面直播快捷键：Space 暂停/追齐、F 全屏、W 网页全屏、M 静音、←/→ 音量、R 重载；
 * - LIVE 呼吸标识与控制栏显隐联动，全屏沉浸观影时不常驻遮挡画面。
 */

const STREAM_PROXY_BASE = '/api/live/stream?url=';

export function isFlvUrl(url: string): boolean {
  return /\.flv(\?|$)/i.test(url);
}

const NATIVE_MEDIA_RE = /\.(mp4|m4v|webm|ogv|ogg|mov)(\?|$)/i;

type Engine = 'hls' | 'flv' | 'native';

function engineOf(url: string): Engine {
  if (isFlvUrl(url)) return 'flv';
  if (NATIVE_MEDIA_RE.test(url)) return 'native';
  return 'hls';
}

function proxyUrl(url: string): string {
  return STREAM_PROXY_BASE + encodeURIComponent(url);
}

export interface LiveStreamInfo {
  engine: 'HLS' | 'FLV' | '原生';
  proxied: boolean;
}

interface LivePlayerProps {
  url: string;
  title: string;
  onPrevChannel?: () => void;
  onNextChannel?: () => void;
  volumeBoost: boolean;
  onStreamInfo?: (info: LiveStreamInfo) => void;
}

export function LivePlayer({
  url,
  title,
  onPrevChannel,
  onNextChannel,
  volumeBoost,
  onStreamInfo,
}: LivePlayerProps) {
  const { resolved: themeMode } = useTheme();
  const { desktop } = useAuth();
  const accentHex = themeMode === 'dark' ? '#00b8e6' : '#2563eb';

  const containerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const artRef = useRef<any>(null);
  const hlsRef = useRef<Hls | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mpegtsRef = useRef<any>(null);
  const nativeCleanupRef = useRef<(() => void) | null>(null);
  const startTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamGenRef = useRef(0);
  const playbackStartedRef = useRef(false);
  const pointerOverControlsRef = useRef(false);

  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const [loading, setLoading] = useState(true);
  const [retryNonce, setRetryNonce] = useState(0);
  const [showPoster, setShowPoster] = useState(true);
  const [osdTitle, setOsdTitle] = useState('');
  const [controlsVisible, setControlsVisible] = useState(true);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);

  const osdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const volumeBoostRef = useRef<VolumeBoostHandle | null>(null);

  const propsRef = useRef({
    url,
    title,
    onPrevChannel,
    onNextChannel,
    volumeBoost,
    onStreamInfo,
    desktop,
  });
  propsRef.current = {
    url,
    title,
    onPrevChannel,
    onNextChannel,
    volumeBoost,
    onStreamInfo,
    desktop,
  };

  const showHint = (text: string) => {
    setHint(text);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => setHint(''), 2200);
  };

  const invalidateStreams = () => {
    streamGenRef.current += 1;
  };

  const clearStartTimer = () => {
    if (startTimerRef.current) {
      clearTimeout(startTimerRef.current);
      startTimerRef.current = null;
    }
  };

  const cleanupEngines = () => {
    hlsRef.current?.destroy();
    hlsRef.current = null;
    if (mpegtsRef.current) {
      try {
        mpegtsRef.current.pause();
      } catch {
        /* 忽略 */
      }
      try {
        mpegtsRef.current.destroy();
      } catch {
        /* 忽略 */
      }
      mpegtsRef.current = null;
    }
    if (nativeCleanupRef.current) {
      try {
        nativeCleanupRef.current();
      } catch {
        /* 忽略 */
      }
      nativeCleanupRef.current = null;
    }
    const video = artRef.current?.video as HTMLVideoElement | undefined;
    if (video) {
      try {
        video.removeAttribute('src');
        video.load();
      } catch {
        /* 忽略 */
      }
    }
  };

  /** 仅切换底层流引擎，绝不销毁 ArtPlayer 实例，从而在全屏/网页全屏下丝滑切台 */
  const loadStream = (targetUrl: string) => {
    const art = artRef.current;
    const video = art?.video as HTMLVideoElement | undefined;
    if (!art || !video || !targetUrl) return;

    const gen = ++streamGenRef.current;
    const isStale = () => streamGenRef.current !== gen;

    clearStartTimer();
    cleanupEngines();
    playbackStartedRef.current = false;
    setError('');
    setLoading(true);
    setShowPoster(true);

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (art as any).title = propsRef.current.title;
    } catch {
      /* 忽略 */
    }

    const failStream = (msg: string) => {
      if (isStale()) return;
      clearStartTimer();
      cleanupEngines();
      setLoading(false);
      setError(msg);
    };

    // 每个起播/回退阶段（直连、代理、原生代理）都独立重置有界超时，彻底避免切代理后无限转圈
    const armStageTimer = (timeoutMsg = '频道加载超时，可能该源已失效，请尝试其他频道') => {
      clearStartTimer();
      startTimerRef.current = setTimeout(() => {
        if (!playbackStartedRef.current && !isStale()) {
          failStream(timeoutMsg);
        }
      }, LIVE_STAGE_TIMEOUT_MS);
    };

    const handleAutoplayBlocked = (err: unknown) => {
      if (isStale()) return;
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError') {
        clearStartTimer();
        setLoading(false);
        setShowPoster(false);
        showHint('浏览器拦截了自动播放，请点击画面开始播放');
      }
    };

    const runStage = (stage: LivePlayStage, failMessage?: string) => {
      if (isStale()) return;
      if (stage === 'hls-direct' || stage === 'hls-proxy') {
        setupHls(stage === 'hls-proxy' ? proxyUrl(targetUrl) : targetUrl, stage);
      } else if (stage === 'flv-direct' || stage === 'flv-proxy') {
        void setupFlv(stage === 'flv-proxy' ? proxyUrl(targetUrl) : targetUrl, stage);
      } else {
        setupNative(stage === 'native-proxy' ? proxyUrl(targetUrl) : targetUrl, stage, failMessage);
      }
    };

    const setupNative = (mediaUrl: string, stage: 'native-direct' | 'native-proxy', failMessage?: string) => {
      if (isStale()) return;
      cleanupEngines();
      armStageTimer(failMessage);
      const proxied = stage === 'native-proxy';
      propsRef.current.onStreamInfo?.({ engine: '原生', proxied });
      const onError = () => {
        video.removeEventListener('error', onError);
        nativeCleanupRef.current = null;
        if (isStale()) return;
        const nextStage = nextLiveFallbackStage(stage);
        if (nextStage) {
          showHint('直连失败，改用代理重试…');
          runStage(nextStage, failMessage);
          return;
        }
        failStream(failMessage || '该地址不是可播放的直播流（内容可能是文件或错误提示）');
      };
      video.addEventListener('error', onError);
      nativeCleanupRef.current = () => video.removeEventListener('error', onError);
      video.src = mediaUrl;
      video.load();
      video.play().catch(handleAutoplayBlocked);
    };

    const setupHls = (mediaUrl: string, stage: 'hls-direct' | 'hls-proxy') => {
      if (isStale()) return;
      cleanupEngines();
      armStageTimer();
      propsRef.current.onStreamInfo?.({ engine: 'HLS', proxied: stage === 'hls-proxy' });
      let liveNetRetryCount = 0;
      let mediaRecoverCount = 0;
      const hlsConfig: Partial<HlsConfig> = {
        debug: false,
        enableWorker: true,
        liveSyncDurationCount: 3,
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: 20,
        maxMaxBufferLength: 40,
        manifestLoadingMaxRetry: 2,
        manifestLoadingRetryDelay: 1000,
        fragLoadingMaxRetry: 4,
        fragLoadingRetryDelay: 800,
      };
      const hls = new Hls(hlsConfig);
      hlsRef.current = hls;
      hls.loadSource(mediaUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, manifestData) => {
        if (isStale()) return;
        const videoCodecs = (manifestData.levels || []).map((l) => l.videoCodec || '').join(',');
        if (/hvc1|hev1|hevc/i.test(videoCodecs)) {
          const support = video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"');
          if (!support) {
            showHint(
              propsRef.current.desktop
                ? '该频道为 H.265 编码，可安装系统 HEVC 扩展或复制地址用 PotPlayer/VLC 播放'
                : '该频道为 H.265 编码，当前浏览器可能无法解码，建议用 Edge/Safari'
            );
          }
        }
        video.play().catch(handleAutoplayBlocked);
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (isStale() || !data.fatal) return;
        const httpCode = data.response?.code;
        const codeHint = httpCode ? `（HTTP ${httpCode}）` : '';
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (mediaRecoverCount < 2) {
            mediaRecoverCount++;
            hls.recoverMediaError();
            return;
          }
          failStream('直播流解码失败，可能该频道编码不受当前环境支持，请尝试其他频道');
          return;
        }
        if (!playbackStartedRef.current) {
          const nextStage = nextLiveFallbackStage(stage);
          if (nextStage === 'hls-proxy') {
            showHint('直连失败，改用代理重试…');
            runStage('hls-proxy');
            return;
          }
          if (nextStage === 'native-proxy') {
            showHint('HLS 解析失败，尝试原生代理播放…');
            runStage('native-proxy', `直播流加载失败${codeHint}，可能该频道已失效，请尝试其他频道`);
            return;
          }
          failStream(`直播流加载失败${codeHint}，可能该频道已失效，请尝试其他频道`);
          return;
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          liveNetRetryCount++;
          if (liveNetRetryCount > 5) {
            failStream(`直播流中断${codeHint}，该源可能已失效，请尝试其他频道`);
            return;
          }
          hls.startLoad();
        }
      });
    };

    const setupFlv = async (mediaUrl: string, stage: 'flv-direct' | 'flv-proxy') => {
      if (isStale()) return;
      cleanupEngines();
      armStageTimer();
      propsRef.current.onStreamInfo?.({ engine: 'FLV', proxied: stage === 'flv-proxy' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let Mpegts: any;
      try {
        Mpegts = (await import('mpegts.js')).default;
      } catch {
        failStream('FLV 播放模块加载失败，请检查网络后重试');
        return;
      }
      if (isStale()) return;
      if (!Mpegts.getFeatureList().mseLivePlayback) {
        failStream('当前环境不支持 FLV 直播播放');
        return;
      }
      const player = Mpegts.createPlayer(
        { type: 'flv', isLive: true, url: mediaUrl },
        {
          enableWorker: false,
          enableStashBuffer: false,
          stashInitialSize: 128,
          liveBufferLatencyChasing: true,
          lazyLoad: false,
        }
      );
      mpegtsRef.current = player;
      player.attachMediaElement(video);
      player.load();
      player.on(Mpegts.Events.ERROR, (errType: string) => {
        if (isStale()) return;
        const nextStage = !playbackStartedRef.current ? nextLiveFallbackStage(stage) : null;
        if (nextStage) {
          showHint('直连失败，改用代理重试…');
          runStage(nextStage);
          return;
        }
        failStream(`直播流加载失败（${errType}），请尝试其他频道`);
      });
      player.play().catch(handleAutoplayBlocked);
    };

    const engine = engineOf(targetUrl);
    if (engine === 'flv') runStage('flv-direct');
    else if (engine === 'native') runStage('native-direct');
    else runStage('hls-direct');
  };

  // 换台 OSD：显示频道名 2.5s
  useEffect(() => {
    if (!url) return;
    setOsdTitle(title);
    if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    osdTimerRef.current = setTimeout(() => setOsdTitle(''), 2500);
    return () => {
      if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    };
  }, [url, title]);

  // —— 挂载时仅创建一次 ArtPlayer ——
  useEffect(() => {
    if (!containerRef.current) return;
    const touchPointer = prefersTouchPointer();
    Artplayer.CONTROL_HIDE_TIME = touchPointer ? TOUCH_CONTROL_HIDE_MS : DESKTOP_CONTROL_HIDE_MS;

    const channelBtnSvg = (path: string) =>
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:18px;height:18px"><path d="${path}"/></svg>`;

    const controls = [
      {
        name: 'prev-channel',
        position: 'left' as const,
        index: 0,
        html: channelBtnSvg('M11 19l-7-7 7-7m8 14l-7-7 7-7'),
        tooltip: '上一台 (↑)',
        click: () => propsRef.current.onPrevChannel?.(),
      },
      {
        name: 'next-channel',
        position: 'left' as const,
        index: 1,
        html: channelBtnSvg('M13 5l7 7-7 7M5 5l7 7-7 7'),
        tooltip: '下一台 (↓)',
        click: () => propsRef.current.onNextChannel?.(),
      },
    ];

    const art = new Artplayer({
      container: containerRef.current,
      url: '',
      volume: 0.9,
      autoplay: true,
      pip: true,
      screenshot: false,
      setting: false,
      playbackRate: false,
      aspectRatio: false,
      fullscreen: true,
      fullscreenWeb: true,
      miniProgressBar: false,
      hotkey: false,
      mutex: true,
      backdrop: true,
      playsInline: true,
      airplay: true,
      theme: accentHex,
      controls,
      lang: navigator.language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en',
      moreVideoAttr: { playsInline: true },
    });
    artRef.current = art;
    const playerEl = art.template?.$player as HTMLElement | undefined;
    if (playerEl) {
      playerEl.style.setProperty('--art-fullscreen-web-index', '45');
    }
    setPortalTarget(playerEl ?? null);

    art.on('control', (show: boolean) => setControlsVisible(show));

    art.on('video:playing', () => {
      clearStartTimer();
      playbackStartedRef.current = true;
      setLoading(false);
      setShowPoster(false);
      setError('');
      if (propsRef.current.volumeBoost && !volumeBoostRef.current) {
        volumeBoostRef.current = attachVolumeBoost(art.video);
      }
    });

    art.on('video:error', () => {
      // hls / mpegts / native 均有各自错误回调，仅兜底未知情况
      if (!hlsRef.current && !mpegtsRef.current && !nativeCleanupRef.current) {
        setLoading(false);
        setError('视频播放失败，请尝试其他频道');
      }
    });

    art.on('ready', () => {
      try {
        const progress = art.controls?.progress as HTMLElement | undefined;
        if (progress) progress.style.display = 'none';
      } catch {
        /* 忽略 */
      }
    });

    // 桌面悬停感知控制栏自动隐藏（与点播一致，2200ms）
    const el = containerRef.current;
    let controlHideTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleHideControls = () => {
      if (controlHideTimer) clearTimeout(controlHideTimer);
      controlHideTimer = setTimeout(() => {
        if (pointerOverControlsRef.current) return;
        if (art.video?.paused) return;
        art.controls.show = false;
      }, DESKTOP_CONTROL_HIDE_MS);
    };
    const onMouseMove = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      pointerOverControlsRef.current = Boolean(t?.closest?.('.art-controls, .art-bottom'));
      art.controls.show = true;
      scheduleHideControls();
    };
    const onMouseLeave = () => {
      pointerOverControlsRef.current = false;
      if (controlHideTimer) clearTimeout(controlHideTimer);
      controlHideTimer = null;
      if (!art.video?.paused) art.controls.show = false;
    };
    if (!touchPointer) {
      el.addEventListener('mousemove', onMouseMove);
      el.addEventListener('mouseleave', onMouseLeave);
      scheduleHideControls();
    }

    // 直播播放器快捷键（模态隔离）
    const onKeyDown = (e: KeyboardEvent) => {
      if (isModalDialogOpen()) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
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
      const current = artRef.current;
      if (!current) return;

      switch (e.key) {
        case ' ': {
          e.preventDefault();
          if (current.video?.paused) {
            // 恢复直播时尝试追齐直播边缘
            const hls = hlsRef.current;
            if (hls && typeof hls.liveSyncPosition === 'number' && Number.isFinite(hls.liveSyncPosition)) {
              try {
                current.video.currentTime = hls.liveSyncPosition;
              } catch {
                /* 忽略 */
              }
            }
            current.play();
            showHint('恢复直播');
          } else {
            current.pause();
            showHint('已暂停');
          }
          break;
        }
        case 'ArrowLeft': {
          e.preventDefault();
          current.volume = Math.max(0, Math.round((current.volume - 0.1) * 10) / 10);
          showHint(`音量 ${Math.round(current.volume * 100)}%`);
          break;
        }
        case 'ArrowRight': {
          e.preventDefault();
          current.volume = Math.min(1, Math.round((current.volume + 0.1) * 10) / 10);
          if (current.muted && current.volume > 0) current.muted = false;
          showHint(`音量 ${Math.round(current.volume * 100)}%`);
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
        case 'r':
        case 'R': {
          e.preventDefault();
          showHint('正在重新加载频道…');
          setRetryNonce((n) => n + 1);
          break;
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);

    // 首次挂载后立即拉流
    if (propsRef.current.url) {
      loadStream(propsRef.current.url);
    }

    return () => {
      invalidateStreams();
      clearStartTimer();
      setPortalTarget(null);
      document.removeEventListener('keydown', onKeyDown);
      el.removeEventListener('mousemove', onMouseMove);
      el.removeEventListener('mouseleave', onMouseLeave);
      if (controlHideTimer) clearTimeout(controlHideTimer);
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
      if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
      cleanupEngines();
      volumeBoostRef.current?.dispose();
      volumeBoostRef.current = null;
      art.destroy();
      artRef.current = null;
      Artplayer.CONTROL_HIDE_TIME = ART_DEFAULT_CONTROL_HIDE_MS;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切台或手动重试：原地切流，不重建 ArtPlayer（全屏无感保持）
  const firstStreamRef = useRef(true);
  useEffect(() => {
    if (firstStreamRef.current) {
      firstStreamRef.current = false;
      return;
    }
    if (url) loadStream(url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, retryNonce]);

  // 动态同步主题高亮色
  useEffect(() => {
    const playerEl = artRef.current?.template?.$player as HTMLElement | undefined;
    if (playerEl) playerEl.style.setProperty('--art-theme', accentHex);
  }, [accentHex]);

  // 音量放大开关即时生效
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

  const overlays = (
    <>
      {showPoster && !error && (
        <div
          className="absolute inset-0 z-[72] bg-black pointer-events-none"
          style={{
            backgroundImage: 'url(/player-poster.png)',
            backgroundSize: 'contain',
            backgroundPosition: 'center',
            backgroundRepeat: 'no-repeat',
          }}
        />
      )}

      {/* LIVE 标识：随控制栏或换台 OSD 显现，全屏静看时淡出不挡画面 */}
      {!error && (controlsVisible || Boolean(osdTitle) || loading) && (
        <div className="absolute top-3 right-3 z-[75] flex items-center gap-1.5 bg-black/65 px-2.5 py-1 rounded-full pointer-events-none transition-opacity animate-fade-in">
          <span className="live-dot" />
          <span className="text-[10px] font-semibold text-white tracking-wider">LIVE</span>
        </div>
      )}

      {/* 换台 OSD（挂载在 $player 内，原生全屏与网页全屏下均正常显示） */}
      {osdTitle && !error && (
        <div className="absolute top-3 left-3 z-[75] flex items-center max-w-[70%] bg-black/70 border border-white/10 px-3 py-1.5 rounded-full pointer-events-none animate-fade-in">
          <span className="text-sm font-medium text-white truncate">{osdTitle}</span>
        </div>
      )}

      {loading && !error && (
        <div className="absolute inset-0 z-[76] flex items-center justify-center bg-black/40 pointer-events-none">
          <div className="flex items-center gap-2.5 rounded-full bg-black/75 border border-white/10 px-4 py-2 text-xs text-white/90">
            <Spinner size="sm" tone="onDark" />
            <span>正在连接直播流…</span>
          </div>
        </div>
      )}

      {error && (
        <div className="absolute inset-0 z-[80] flex flex-col items-center justify-center gap-3 bg-black/85 px-6 text-center">
          <Icon name="alert" className="w-7 h-7 text-danger" />
          <p className="text-white/90 text-sm max-w-md leading-relaxed">{error}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {onNextChannel && (
              <button type="button" className="btn-primary btn-sm" onClick={onNextChannel}>
                切下一台
              </button>
            )}
            <button
              type="button"
              className="btn-ghost btn-sm !bg-white/10 !text-white !border-white/20 hover:!bg-white/20"
              onClick={() => {
                setError('');
                setHint('');
                setRetryNonce((n) => n + 1);
              }}
            >
              重新加载
            </button>
          </div>
        </div>
      )}

      {hint && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-[78] bg-black/75 border border-white/10 text-white text-xs sm:text-sm px-3.5 py-1.5 rounded-full pointer-events-none animate-fade-in">
          {hint}
        </div>
      )}
    </>
  );

  return (
    <div className="relative w-full h-full">
      <div ref={containerRef} className="w-full h-full" />
      {portalTarget ? createPortal(overlays, portalTarget) : overlays}
    </div>
  );
}
