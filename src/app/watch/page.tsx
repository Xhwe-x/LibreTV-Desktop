'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center bg-black">
      <Spinner size="lg" tone="onDark" />
    </div>
  ),
});
import { EmptyState, LoadingState, Spinner } from '@/components/states';
import { SwitchSourceModal } from '@/components/switch-source';
import { SkipMarkPanel } from '@/components/skip-mark-panel';
import { ThemeToggle } from '@/components/theme';
import {
  endingTailSeconds,
  skipMarkKey,
  validateSegment,
  withEndingTail,
  type SkipSegment,
} from '@/lib/skip-marks';
import type { PlayerSkipApi } from '@/components/player-shell';
import { useToast } from '@/components/toast';
import { enqueueDownload } from '@/components/download-manager';
import { Icon } from '@/components/icon';
import { useAuth } from '@/components/auth';
import { resolveSource, useAppStore } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import {
  exitNativeFullscreenIfNeeded,
  hasTauriBridge,
  isModalDialogOpen,
  openDownloads,
  openHistory,
  openSettings,
  openShortcuts,
  setDesktopCompactMode,
  toggleDesktopCompact,
  useUiShell,
} from '@/lib/ui-shell';
import {
  resolveAutoplayCountdownAction,
  resolveProgressTargetIndex,
} from '@/lib/playback-guards';
import {
  clearProgress,
  getProgressMapForVod,
  progressKeyOf,
  saveProgress,
  updateHistoryProgress,
  upsertHistory,
  db,
} from '@/lib/db';
import { cn, formatTime } from '@/lib/utils';

const THEATER_STORAGE_KEY = 'libretv-watch-theater';
const EPISODE_CHUNK = 50;

export default function WatchPage() {
  return (
    <Suspense>
      <WatchContent />
    </Suspense>
  );
}

function WatchContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const store = useAppStore();
  const { verified, desktop } = useAuth();
  const { toast } = useToast();
  const activeDownloads = useUiShell((s) => s.activeDownloads);
  const desktopCompact = useUiShell((s) => s.desktopCompact);

  const sourceKey = searchParams.get('source') || '';
  const vodId = searchParams.get('id') || '';
  const directUrl = searchParams.get('url') || '';
  const titleParam = searchParams.get('title') || '';
  const indexParam = parseInt(searchParams.get('index') || '0', 10) || 0;

  const [reversed, setReversed] = useState(false);
  const [theater, setTheater] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [skipPanelOpen, setSkipPanelOpen] = useState(false);
  const [infoExpanded, setInfoExpanded] = useState(false);
  const [chunkIndex, setChunkIndex] = useState(0);
  const [jumpInput, setJumpInput] = useState('');
  const [batchMode, setBatchMode] = useState(false);
  const [selectedEps, setSelectedEps] = useState<Set<number>>(new Set());
  const [progressMap, setProgressMap] = useState<Record<number, { position: number; duration: number }>>({});
  /** 播完/跳过片尾时的 3 秒连播倒计时（可点立即播放或取消） */
  const [nextCountdown, setNextCountdown] = useState<number | null>(null);

  const playerApiRef = useRef<PlayerSkipApi | null>(null);
  const playerFrameRef = useRef<HTMLDivElement | null>(null);
  /** 一次性消费换源带来的 ?position= 参数，避免后续重试/重新加载当前源时又跳回旧秒数 */
  const consumedUrlPosRef = useRef('');
  const [sheetMaxHeight, setSheetMaxHeight] = useState<number | undefined>(undefined);
  const [canCompact, setCanCompact] = useState(false);

  useEffect(() => {
    setCanCompact(desktop || hasTauriBridge());
    try {
      setTheater(localStorage.getItem(THEATER_STORAGE_KEY) === '1');
    } catch {
      /* 忽略 */
    }
  }, [desktop]);

  const toggleTheater = useCallback(() => {
    setTheater((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(THEATER_STORAGE_KEY, next ? '1' : '0');
      } catch {
        /* 忽略 */
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (!skipPanelOpen) return;
    const measure = () => {
      if (window.matchMedia('(min-width: 1024px)').matches) {
        setSheetMaxHeight(undefined);
        return;
      }
      const box = playerFrameRef.current?.getBoundingClientRect();
      if (!box) {
        setSheetMaxHeight(undefined);
        return;
      }
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      const room = viewport - box.bottom - 12;
      setSheetMaxHeight(Math.round(Math.max(160, Math.min(viewport * 0.6, room))));
    };
    measure();
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [skipPanelOpen]);

  const source = resolveSource(store, sourceKey, {
    url: searchParams.get('sourceUrl') || undefined,
    detail: searchParams.get('detail') || undefined,
  });

  const detailQuery = useQuery({
    queryKey: ['detail', sourceKey, vodId, source?.url],
    queryFn: ({ signal }) => api.detail(vodId, source!, signal),
    enabled: Boolean(source && vodId && verified),
    staleTime: 5 * 60_000,
  });

  const episodes = useMemo(() => detailQuery.data?.episodes ?? [], [detailQuery.data]);
  const episodeNames = useMemo(() => detailQuery.data?.episodeNames ?? [], [detailQuery.data]);
  const videoInfo = detailQuery.data?.videoInfo;
  const videoTitle = titleParam || videoInfo?.title || '未知视频';

  const currentUrl = useMemo(() => {
    if (episodes.length > 0) {
      const idx = Math.min(Math.max(indexParam, 0), episodes.length - 1);
      return episodes[idx] || directUrl;
    }
    return directUrl;
  }, [episodes, indexParam, directUrl]);

  const currentIndex = useMemo(() => {
    if (episodes.length > 0) return Math.min(Math.max(indexParam, 0), episodes.length - 1);
    return indexParam;
  }, [episodes, indexParam]);

  const epLabel = useCallback(
    (idx: number) => episodeNames[idx]?.trim() || `第${idx + 1}集`,
    [episodeNames]
  );

  // 加载各集已看进度（用于在剧集列表标出微进度条）
  useEffect(() => {
    if (!sourceKey || !vodId) return;
    let alive = true;
    void getProgressMapForVod(sourceKey, vodId)
      .then((map) => {
        if (alive) setProgressMap(map);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [sourceKey, vodId, currentIndex]);

  // 自动切换到当前集所在的 50 集分段
  useEffect(() => {
    if (episodes.length > EPISODE_CHUNK) {
      const posInOrder = reversed ? episodes.length - 1 - currentIndex : currentIndex;
      setChunkIndex(Math.floor(Math.max(0, posInOrder) / EPISODE_CHUNK));
    } else {
      setChunkIndex(0);
    }
  }, [currentIndex, episodes.length, reversed]);

  const skipMarkFallback = `${sourceKey}:${vodId || currentUrl}`;
  const markKey = useMemo(
    () => skipMarkKey(videoTitle, skipMarkFallback),
    [videoTitle, skipMarkFallback]
  );
  const skipMark = store.skipMarks[markKey];
  const markedCount = skipMark?.segments.length ?? 0;

  const [pendingStart, setPendingStart] = useState<number | null>(null);
  useEffect(() => {
    setPendingStart(null);
    setNextCountdown(null);
  }, [sourceKey, vodId, currentIndex]);

  const goEpisode = useCallback(
    (index: number) => {
      setNextCountdown(null);
      const sp = new URLSearchParams(searchParams.toString());
      sp.set('index', String(index));
      sp.set('url', episodes[index] || directUrl);
      sp.delete('position');
      router.replace(`/watch?${sp.toString()}`, { scroll: false });
    },
    [router, searchParams, episodes, directUrl]
  );

  const getRestorePosition = useCallback(async () => {
    const urlPos = parseInt(searchParams.get('position') || '0', 10) || 0;
    const urlPosToken = urlPos > 0 ? `${sourceKey}:${vodId}:${currentIndex}:${urlPos}` : '';
    if (urlPos > 0 && consumedUrlPosRef.current !== urlPosToken) {
      consumedUrlPosRef.current = urlPosToken;
      // 首次消费后立即从地址栏剥离 position，防止看到 90s 再点重试时被旧的 ?position=7 覆盖
      if (typeof window !== 'undefined') {
        try {
          const u = new URL(window.location.href);
          if (u.searchParams.has('position')) {
            u.searchParams.delete('position');
            window.history.replaceState(window.history.state, '', `${u.pathname}${u.search}${u.hash}`);
          }
        } catch {
          /* 忽略 */
        }
      }
      return { position: urlPos, explicit: true };
    }
    if (!vodId) return { position: 0, explicit: false };
    const entry = await db.progress.get(progressKeyOf(sourceKey, vodId, currentIndex));
    return { position: entry?.position ?? 0, explicit: false };
  }, [searchParams, sourceKey, vodId, currentIndex]);

  useEffect(() => {
    if (!verified || !sourceKey || !currentUrl) return;
    const timer = setTimeout(() => {
      upsertHistory({
        sourceKey,
        sourceUrl: source?.url,
        vodId: vodId || currentUrl,
        title: videoTitle,
        pic: detailQuery.data?.videoInfo?.cover,
        episodeIndex: currentIndex,
        totalEpisodes: episodes.length,
        playbackPosition: 0,
        duration: 0,
        timestamp: Date.now(),
      }).catch(() => {});
    }, 2000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verified, sourceKey, vodId, currentIndex, videoTitle, currentUrl]);

  // 打开换源弹窗或跳过标记面板前退出原生全屏，避免被原生全屏顶层遮挡
  useEffect(() => {
    if (switchOpen || skipPanelOpen) exitNativeFullscreenIfNeeded();
  }, [switchOpen, skipPanelOpen]);

  const handleProgress = useCallback(
    (position: number, duration: number, reportedEpisodeKey?: string) => {
      if (!vodId) return;
      const targetIndex = resolveProgressTargetIndex({
        sourceKey,
        vodId,
        currentIndex,
        reportedEpisodeKey,
      });
      if (targetIndex === null) return;
      saveProgress(sourceKey, vodId, targetIndex, position, duration).catch(() => {});
      // 只有当前正在观看的集才更新总观看历史游标，避免切集瞬间 A 集尾进度把历史指针拽回 A 集
      if (targetIndex === currentIndex) {
        updateHistoryProgress(sourceKey, vodId || currentUrl, position, duration).catch(() => {});
      }
      setProgressMap((prev) => ({ ...prev, [targetIndex]: { position, duration } }));
    },
    [sourceKey, vodId, currentIndex, currentUrl]
  );

  // 自动连播 3 秒可视化倒计时：倒计时期间若用户关闭「自动连播」，立刻取消绝不切集
  useEffect(() => {
    const decision = resolveAutoplayCountdownAction({
      autoplayNext: store.autoplayNext,
      countdown: nextCountdown,
      currentIndex,
      totalEpisodes: episodes.length,
    });
    if (decision.action === 'noop') return;
    if (decision.action === 'cancel') {
      setNextCountdown(null);
      return;
    }
    if (decision.action === 'advance') {
      goEpisode(decision.nextIndex);
      setNextCountdown(null);
      return;
    }
    const timer = setTimeout(() => setNextCountdown(decision.nextCountdown), 1000);
    return () => clearTimeout(timer);
  }, [store.autoplayNext, nextCountdown, currentIndex, episodes.length, goEpisode]);

  const handleEnded = useCallback(() => {
    if (vodId) clearProgress(sourceKey, vodId, currentIndex).catch(() => {});
    if (store.autoplayNext && currentIndex < episodes.length - 1) {
      setNextCountdown(3);
    }
  }, [store.autoplayNext, currentIndex, episodes.length, sourceKey, vodId]);

  // 播放中途断流或错误层「切换资源」触发换源弹窗（先退出原生全屏并落盘当前集进度）
  const handleRequestSwitchSource = useCallback(
    (reason: string) => {
      exitNativeFullscreenIfNeeded();
      const apiInst = playerApiRef.current;
      if (apiInst) {
        const pos = apiInst.getCurrentTime();
        const dur = apiInst.getDuration();
        if (pos > 3 && dur > 0) handleProgress(pos, dur, `${sourceKey}:${vodId}:${currentIndex}`);
      }
      if (reason !== 'manual') {
        toast('当前播放源异常，已为你打开换源面板', 'warning');
      }
      setSwitchOpen(true);
    },
    [handleProgress, toast, sourceKey, vodId, currentIndex]
  );

  const handleRecordSegment = useCallback(
    (raw: SkipSegment) => {
      const duration = playerApiRef.current?.getDuration() ?? 0;
      const existing = useAppStore.getState().skipMarks[markKey]?.segments ?? [];
      const segment = withEndingTail(raw, duration);
      const error = validateSegment(segment, duration, existing);
      if (error) {
        toast(error, 'error');
        return;
      }
      useAppStore.getState().setSkipMark(markKey, [...existing, segment]);
      const label =
        segment.type === 'opening' ? '片头结束' : segment.type === 'ending' ? '片尾开始' : '中段片段';
      const tail = endingTailSeconds(segment);
      const hint =
        segment.type === 'middle'
          ? useAppStore.getState().autoSkipSegments
            ? '，命中时将自动跳过'
            : '，命中时显示跳过按钮'
          : segment.type === 'ending' && tail !== null
            ? `，最后 ${formatTime(tail)} 会被跳过（各集按本集时长倒算起点）`
            : '';
      toast(`已记录${label}${hint}`, 'success');
    },
    [markKey, toast]
  );

  // Alt+←/→ 切集 + T 切换剧场模式（模态隔离）
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (isModalDialogOpen()) return;
      const target = e.target as HTMLElement | null;
      const inEditable = Boolean(
        target &&
          (target.isContentEditable ||
            target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT')
      );
      if (inEditable) return;

      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        if (e.key === 'ArrowLeft' && currentIndex > 0) {
          e.preventDefault();
          goEpisode(currentIndex - 1);
        } else if (e.key === 'ArrowRight' && currentIndex < episodes.length - 1) {
          e.preventDefault();
          goEpisode(currentIndex + 1);
        }
        return;
      }
      if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === 't' || e.key === 'T')) {
        if (target?.closest('button')) return;
        e.preventDefault();
        toggleTheater();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [currentIndex, episodes.length, goEpisode, toggleTheater]);

  const orderedEpisodes = useMemo(
    () => (reversed ? episodes.map((_, i) => episodes.length - 1 - i) : episodes.map((_, i) => i)),
    [episodes, reversed]
  );

  const chunkCount = episodes.length > EPISODE_CHUNK ? Math.ceil(episodes.length / EPISODE_CHUNK) : 1;
  const safeChunk = Math.min(chunkIndex, Math.max(0, chunkCount - 1));
  const chunkEpisodes = useMemo(() => {
    if (chunkCount <= 1) return orderedEpisodes;
    const start = safeChunk * EPISODE_CHUNK;
    return orderedEpisodes.slice(start, start + EPISODE_CHUNK);
  }, [orderedEpisodes, chunkCount, safeChunk]);

  const hasNamedLabels = useMemo(
    () => episodeNames.some((n) => n.length > 4 && !/^\d+$/.test(n)),
    [episodeNames]
  );

  const toggleSelectEp = (idx: number) => {
    setSelectedEps((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const startBatchDownload = () => {
    if (selectedEps.size === 0) return;
    const ordered = [...selectedEps].sort((a, b) => a - b);
    for (const idx of ordered) {
      const u = episodes[idx];
      if (!u) continue;
      enqueueDownload({
        url: u,
        title: `${videoTitle}${episodes.length > 1 ? ` ${epLabel(idx)}` : ''}`,
      });
    }
    setBatchMode(false);
    setSelectedEps(new Set());
  };

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-faint text-sm">等待访问验证...</p>
      </div>
    );
  }

  if (!source) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-center max-w-md space-y-3">
          <h1 className="text-content font-semibold text-lg">点播源不存在</h1>
          <p className="text-sm text-muted">
            该视频来自点播源「{sourceKey}」，但它可能已被删除。可搜索同名片源或重新添加该源。
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {titleParam && (
              <Link href={`/?s=${encodeURIComponent(titleParam)}`} className="btn-primary">
                搜索同名片源
              </Link>
            )}
            <button
              type="button"
              className="btn-ghost"
              onClick={() => openSettings({ primary: 'sources', secondary: 'vod' })}
            >
              管理点播源
            </button>
            <Link href="/" className="btn-ghost">
              返回首页
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const metaChips = [videoInfo?.typeName, videoInfo?.year, videoInfo?.area].filter(Boolean) as string[];
  const hasInfo = Boolean(metaChips.length > 0 || videoInfo?.director || videoInfo?.actor || videoInfo?.desc);

  return (
    <div className="min-h-screen flex flex-col">
      {/* 正常态顶栏（桌面置顶小窗态下自动隐藏，播放器 100% 铺满视口） */}
      {!desktopCompact && (
        <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
          <div className="max-w-7xl mx-auto px-3 sm:px-4 h-14 flex items-center gap-1.5 sm:gap-2.5">
            <BackButton />
            <HomeButton />
            <div className="min-w-0 flex-1">
              <h1 className="text-sm font-semibold text-content truncate" title={videoTitle}>
                {videoTitle}
              </h1>
              <p className="text-xs text-faint truncate">
                {source.name}
                {episodes.length > 0 && ` · ${epLabel(currentIndex)} (${currentIndex + 1}/${episodes.length})`}
              </p>
            </div>
            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  if (!currentUrl) return;
                  enqueueDownload({
                    url: currentUrl,
                    title: `${videoTitle}${episodes.length > 1 ? ` ${epLabel(currentIndex)}` : ''}`,
                  });
                }}
              >
                <Icon name="download" className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">下载本集</span>
              </button>
              <button type="button" className="btn-primary btn-sm" onClick={() => setSwitchOpen(true)}>
                切换资源
              </button>

              <span className="hidden md:inline-block h-4 w-px bg-line mx-1" aria-hidden />

              {canCompact && (
                <button
                  type="button"
                  className="hidden sm:inline-flex p-2 rounded-md text-muted hover:text-accent hover:bg-hover transition-colors"
                  title="切换置顶小窗 (Alt+P)"
                  aria-label="切换置顶小窗"
                  onClick={() => void toggleDesktopCompact()}
                >
                  <Icon name="pin" />
                </button>
              )}
              <button
                type="button"
                className="relative p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
                title={activeDownloads > 0 ? `下载管理（${activeDownloads} 个进行中）` : '下载管理 (Ctrl+J)'}
                aria-label="下载管理"
                onClick={openDownloads}
              >
                <Icon name="list" />
                {activeDownloads > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-accent text-on-accent text-[10px] font-bold flex items-center justify-center tabular-nums">
                    {activeDownloads > 9 ? '9+' : activeDownloads}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="hidden sm:inline-flex p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
                title="观看历史 (Ctrl+H)"
                aria-label="观看历史"
                onClick={openHistory}
              >
                <Icon name="clock" />
              </button>
              <button
                type="button"
                className="hidden md:inline-flex p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
                title="快捷键速查 (?)"
                aria-label="快捷键速查"
                onClick={openShortcuts}
              >
                <Icon name="keyboard" />
              </button>
              <div className="hidden md:block">
                <ThemeToggle />
              </div>
              <button
                type="button"
                className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
                title="设置 (Ctrl+,)"
                aria-label="设置"
                onClick={() => openSettings()}
              >
                <Icon name="gear" />
              </button>
            </div>
          </div>
        </header>
      )}

      <main className={cn('flex-1 max-w-7xl w-full mx-auto', desktopCompact ? 'p-0' : 'px-4 py-4')}>
        <div
          className={cn(
            'grid gap-4',
            desktopCompact || theater ? 'grid-cols-1' : 'grid-cols-1 lg:grid-cols-[1fr_320px]'
          )}
        >
          <div className="min-w-0">
            {/* 播放器主容器：桌面置顶小窗下 100% 铺满视口，顶部悬停浮现极简还原条 */}
            <div
              ref={playerFrameRef}
              className={cn(
                'relative bg-black overflow-hidden group/compact',
                desktopCompact
                  ? 'fixed inset-0 z-[45] rounded-none'
                  : cn('aspect-video rounded-xl border border-line/60 shadow-lg', theater && 'max-h-[calc(100vh-11rem)] mx-auto w-full')
              )}
            >
              {desktopCompact && (
                <div className="absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-2 px-3 py-2 bg-gradient-to-b from-black/80 to-transparent opacity-0 group-hover/compact:opacity-100 transition-opacity pointer-events-none">
                  <span className="text-xs font-medium text-white truncate">
                    {videoTitle}
                    {episodes.length > 1 ? ` · ${epLabel(currentIndex)}` : ''}
                  </span>
                  <button
                    type="button"
                    className="pointer-events-auto shrink-0 inline-flex items-center gap-1 rounded-full bg-white/15 hover:bg-white/25 px-2.5 py-1 text-[11px] text-white backdrop-blur-sm transition-colors"
                    onClick={() => void setDesktopCompactMode(false)}
                    title="退出置顶小窗并还原窗口 (Alt+P)"
                  >
                    <Icon name="pin" className="w-3.5 h-3.5 text-accent" />
                    还原窗口
                  </button>
                </div>
              )}

              {currentUrl ? (
                <PlayerShell
                  url={currentUrl}
                  title={videoTitle}
                  adFilter={store.adFilter}
                  autoplayNext={store.autoplayNext}
                  skipMark={skipMark}
                  autoSkipSegments={store.autoSkipSegments}
                  volumeBoost={store.volumeBoost}
                  miniProgressBar={store.miniProgressBar}
                  pendingStart={pendingStart}
                  onPendingStart={setPendingStart}
                  onPlayerApi={(apiInst) => {
                    playerApiRef.current = apiInst;
                  }}
                  onRecordSegment={handleRecordSegment}
                  onRequestSwitchSource={handleRequestSwitchSource}
                  episodeKey={`${sourceKey}:${vodId}:${currentIndex}`}
                  nextUrl={currentIndex + 1 < episodes.length ? episodes[currentIndex + 1] : undefined}
                  nextEpisodeKey={
                    currentIndex + 1 < episodes.length ? `${sourceKey}:${vodId}:${currentIndex + 1}` : undefined
                  }
                  getRestorePosition={getRestorePosition}
                  onTimeUpdate={handleProgress}
                  onPause={handleProgress}
                  onEnded={handleEnded}
                  hasPrevEpisode={currentIndex > 0}
                  hasNextEpisode={episodes.length > 0 && currentIndex < episodes.length - 1}
                  onPrevEpisode={() => goEpisode(currentIndex - 1)}
                  onNextEpisode={() => goEpisode(currentIndex + 1)}
                  onQuality={(height) => {
                    if (!sourceKey || !vodId) return;
                    useAppStore.getState().setQuality({
                      [qualityKey(sourceKey, vodId)]: { height, from: 'play', timestamp: Date.now() },
                    });
                  }}
                  overlaySlot={
                    store.autoplayNext && nextCountdown !== null && currentIndex < episodes.length - 1 ? (
                      <div className="absolute bottom-14 right-4 z-[70] rounded-xl border border-white/15 bg-black/85 backdrop-blur-md p-3 text-white shadow-2xl animate-slide-up max-w-xs">
                        <p className="text-xs text-white/75">
                          即将连播下一集 ·{' '}
                          <span className="text-accent font-semibold tabular-nums">{nextCountdown}s</span>
                        </p>
                        <p className="text-sm font-medium truncate mt-0.5">{epLabel(currentIndex + 1)}</p>
                        <div className="flex items-center gap-2 mt-2.5">
                          <button
                            type="button"
                            className="btn-primary btn-sm"
                            onClick={() => goEpisode(currentIndex + 1)}
                          >
                            立即播放
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm !bg-white/10 !text-white !border-white/20"
                            onClick={() => setNextCountdown(null)}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    ) : null
                  }
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  {detailQuery.isLoading ? (
                    <Spinner size="lg" tone="onDark" />
                  ) : (
                    <div className="text-center space-y-2 px-4">
                      <p className="text-white/70 text-sm">
                        {detailQuery.isError ? '视频加载失败，请尝试切换其他资源' : '无可用播放地址'}
                      </p>
                      <button type="button" className="btn-primary btn-sm" onClick={() => setSwitchOpen(true)}>
                        切换资源
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 播放操作栏（小窗态隐藏） */}
            {!desktopCompact && (
              <>
                <div className="flex flex-wrap items-center gap-2 mt-3">
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={currentIndex <= 0}
                    onClick={() => goEpisode(currentIndex - 1)}
                  >
                    上一集
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={episodes.length === 0 || currentIndex >= episodes.length - 1}
                    onClick={() => goEpisode(currentIndex + 1)}
                  >
                    下一集
                  </button>
                  <button
                    type="button"
                    className={cn('btn-ghost btn-sm', skipPanelOpen && 'border-accent bg-accent/10 text-accent')}
                    aria-expanded={skipPanelOpen}
                    aria-haspopup="dialog"
                    onClick={() => setSkipPanelOpen((v) => !v)}
                    title={
                      markedCount > 0
                        ? `本剧已标记 ${markedCount} 段${skipMark?.enabled === false ? '（本剧跳过已关闭）' : ''}`
                        : '标记片头 / 中段 / 片尾，供本剧各集自动跳过'
                    }
                  >
                    跳过标记{markedCount > 0 ? ` (${markedCount})` : ''}
                    {markedCount > 0 && skipMark?.enabled === false && (
                      <span className="ml-1 inline-block size-1.5 rounded-full bg-faint" aria-label="本剧跳过已关闭" />
                    )}
                  </button>
                  <button
                    type="button"
                    className={cn('hidden lg:inline-flex btn-ghost btn-sm', theater && 'border-accent bg-accent/10 text-accent')}
                    onClick={toggleTheater}
                    title="切换剧场宽屏模式 (T)"
                  >
                    <Icon name="sidebar" className="w-3.5 h-3.5" />
                    {theater ? '退出剧场' : '剧场模式'}
                  </button>
                  <label className="flex items-center gap-1.5 text-xs text-muted ml-auto cursor-pointer select-none">
                    <input
                      type="checkbox"
                      className="h-3.5 w-3.5 accent-accent"
                      checked={store.autoplayNext}
                      onChange={(e) => store.updateSettings({ autoplayNext: e.target.checked })}
                    />
                    自动连播
                  </label>
                </div>

                {/* 折叠式影片详情卡（零额外请求，直接复用 detailQuery） */}
                {hasInfo && (
                  <section className="mt-3 rounded-xl border border-line bg-surface-raised p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <span className="text-xs font-semibold text-content">影片信息</span>
                        {metaChips.map((chip) => (
                          <span key={chip} className="tag bg-chip text-muted">
                            {chip}
                          </span>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="text-xs text-accent hover:underline shrink-0"
                        onClick={() => setInfoExpanded((v) => !v)}
                      >
                        {infoExpanded ? '收起详情' : '展开详情'}
                      </button>
                    </div>
                    {infoExpanded && (
                      <div className="mt-2.5 pt-2.5 border-t border-line space-y-1.5 text-xs text-muted animate-fade-in">
                        {videoInfo?.director && (
                          <p>
                            <span className="text-faint">导演：</span>
                            <span className="text-content">{videoInfo.director}</span>
                          </p>
                        )}
                        {videoInfo?.actor && (
                          <p>
                            <span className="text-faint">主演：</span>
                            <span className="text-content">{videoInfo.actor}</span>
                          </p>
                        )}
                        {videoInfo?.desc && (
                          <p className="leading-relaxed pt-1">{videoInfo.desc}</p>
                        )}
                      </div>
                    )}
                  </section>
                )}

                <SkipMarkPanel
                  open={skipPanelOpen}
                  onClose={() => setSkipPanelOpen(false)}
                  markKey={markKey}
                  pendingStart={pendingStart}
                  onPendingStart={setPendingStart}
                  mobileMaxHeight={sheetMaxHeight}
                  getPlayerClock={() => {
                    const apiInst = playerApiRef.current;
                    if (!apiInst) return null;
                    return {
                      currentTime: apiInst.getCurrentTime(),
                      duration: apiInst.getDuration(),
                      seek: (s) => apiInst.seek(s),
                      pause: () => apiInst.pause(),
                      isPaused: () => apiInst.isPaused(),
                    };
                  }}
                />
              </>
            )}
          </div>

          {/* 剧集侧栏 / 剧场底部选集栏（小窗态隐藏） */}
          {!desktopCompact && (
            <aside className="bg-surface-raised border border-line rounded-xl p-3 h-fit">
              <div className="flex flex-wrap items-center justify-between gap-1.5 mb-2.5">
                <h2 className="text-sm font-semibold text-content">
                  剧集列表{episodes.length > 0 && `（${episodes.length}）`}
                </h2>
                <div className="flex items-center gap-1 shrink-0">
                  {episodes.length > 1 && (
                    <button
                      type="button"
                      className={cn('btn-ghost btn-sm !px-2', batchMode && 'border-accent text-accent bg-accent/10')}
                      onClick={() => {
                        setBatchMode((v) => !v);
                        setSelectedEps(new Set());
                      }}
                      title="批量选集下载"
                    >
                      <Icon name="download" className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {episodes.length > 1 && (
                    <button
                      type="button"
                      className="btn-ghost btn-sm !px-2"
                      onClick={() => setReversed((v) => !v)}
                      aria-label={reversed ? '切换为正序排列' : '切换为倒序排列'}
                      title={reversed ? '切换为正序' : '切换为倒序'}
                    >
                      <Icon
                        name="arrowDown"
                        className={cn('w-3.5 h-3.5 transition-transform', reversed && 'rotate-180')}
                      />
                      {reversed ? '正序' : '倒序'}
                    </button>
                  )}
                </div>
              </div>

              {/* 长剧集快速跳集 */}
              {episodes.length > 20 && (
                <form
                  className="flex items-center gap-1.5 mb-2.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const n = parseInt(jumpInput.trim(), 10);
                    if (Number.isFinite(n) && n >= 1 && n <= episodes.length) {
                      goEpisode(n - 1);
                      setJumpInput('');
                    } else {
                      toast(`请输入 1–${episodes.length} 之间的集数`, 'warning');
                    }
                  }}
                >
                  <input
                    className="input flex-1 !py-1 !px-2.5 text-xs"
                    placeholder={`快速跳集 (1–${episodes.length})`}
                    value={jumpInput}
                    onChange={(e) => setJumpInput(e.target.value)}
                    aria-label="输入集数跳转"
                  />
                  <button type="submit" className="btn-ghost btn-sm shrink-0">
                    跳转
                  </button>
                </form>
              )}

              {/* 批量下载操作条 */}
              {batchMode && episodes.length > 0 && (
                <div className="flex items-center justify-between gap-1.5 mb-2.5 p-2 rounded-lg bg-chip text-xs">
                  <button
                    type="button"
                    className="text-muted hover:text-content"
                    onClick={() => {
                      const allPicked = chunkEpisodes.every((idx) => selectedEps.has(idx));
                      setSelectedEps((prev) => {
                        const next = new Set(prev);
                        for (const idx of chunkEpisodes) {
                          if (allPicked) next.delete(idx);
                          else next.add(idx);
                        }
                        return next;
                      });
                    }}
                  >
                    {chunkEpisodes.every((idx) => selectedEps.has(idx)) ? '取消本段全选' : '全选本段'}
                  </button>
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    disabled={selectedEps.size === 0}
                    onClick={startBatchDownload}
                  >
                    下载所选 ({selectedEps.size})
                  </button>
                </div>
              )}

              {/* 50 集区间分段标签 */}
              {chunkCount > 1 && (
                <div className="flex flex-wrap gap-1 mb-2.5">
                  {Array.from({ length: chunkCount }, (_, i) => {
                    const from = i * EPISODE_CHUNK + 1;
                    const to = Math.min(episodes.length, (i + 1) * EPISODE_CHUNK);
                    const label = reversed
                      ? `${episodes.length - (from - 1)}-${episodes.length - (to - 1)}`
                      : `${from}-${to}`;
                    return (
                      <button
                        key={i}
                        type="button"
                        className={cn(
                          'chip',
                          i === safeChunk
                            ? 'bg-accent text-on-accent font-medium'
                            : 'bg-chip text-muted hover:text-content hover:bg-hover'
                        )}
                        onClick={() => setChunkIndex(i)}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              )}

              {episodes.length === 0 ? (
                detailQuery.isLoading ? (
                  <LoadingState />
                ) : (
                  <EmptyState variant="plain" title={detailQuery.isError ? '获取剧集失败' : '暂无剧集信息'} />
                )
              ) : (
                <div
                  className={cn(
                    'grid gap-1.5 max-h-[60vh] overflow-y-auto scrollbar-thin pr-1',
                    theater
                      ? hasNamedLabels
                        ? 'grid-cols-2 sm:grid-cols-4 lg:grid-cols-6'
                        : 'grid-cols-6 sm:grid-cols-10 lg:grid-cols-12'
                      : hasNamedLabels
                        ? 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-2'
                        : 'grid-cols-6 sm:grid-cols-8 lg:grid-cols-4'
                  )}
                >
                  {chunkEpisodes.map((realIndex) => {
                    const prog = progressMap[realIndex];
                    const pct =
                      prog && prog.duration > 0
                        ? Math.min(100, Math.round((prog.position / prog.duration) * 100))
                        : 0;
                    const label = episodeNames[realIndex]?.trim() || String(realIndex + 1);
                    return (
                      <EpisodeButton
                        key={realIndex}
                        label={label}
                        title={
                          prog && prog.position > 5
                            ? `${epLabel(realIndex)}（已看到 ${formatTime(prog.position)}）`
                            : epLabel(realIndex)
                        }
                        active={!batchMode && realIndex === currentIndex}
                        checked={batchMode && selectedEps.has(realIndex)}
                        progressPct={batchMode ? 0 : pct}
                        onClick={() => (batchMode ? toggleSelectEp(realIndex) : goEpisode(realIndex))}
                      />
                    );
                  })}
                </div>
              )}

              <div className="hidden md:flex items-center justify-between gap-2 mt-3 pt-2.5 border-t border-line text-[10px] text-faint">
                <span className="leading-relaxed">
                  Space 暂停 · ←/→ 5s · 长按 → 3x · M 静音 · F/W 全屏 · T 剧场
                </span>
                <button
                  type="button"
                  className="shrink-0 text-accent hover:underline"
                  onClick={openShortcuts}
                >
                  全部 (?)
                </button>
              </div>
            </aside>
          )}
        </div>
      </main>

      {switchOpen && (
        <SwitchSourceModal
          currentTitle={videoTitle}
          currentSourceKey={sourceKey}
          currentVodId={vodId}
          currentIndex={currentIndex}
          getCurrentTime={() => playerApiRef.current?.getCurrentTime() ?? 0}
          onClose={() => setSwitchOpen(false)}
        />
      )}
    </div>
  );
}

function EpisodeButton({
  label,
  title,
  active,
  checked,
  progressPct,
  onClick,
}: {
  label: string;
  title: string;
  active: boolean;
  checked: boolean;
  progressPct: number;
  onClick: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return (
    <button
      ref={ref}
      type="button"
      title={title}
      className={cn(
        'relative btn btn-sm !px-1.5 overflow-hidden',
        active
          ? 'episode-active font-medium'
          : checked
            ? 'bg-accent/15 border border-accent text-accent font-medium'
            : 'btn-ghost'
      )}
      onClick={onClick}
    >
      <span className="truncate">{label}</span>
      {!active && progressPct > 2 && (
        <span
          aria-hidden
          className="absolute bottom-0 left-0 h-[2px] bg-accent"
          style={{ width: `${progressPct}%` }}
        />
      )}
    </button>
  );
}

function BackButton() {
  const router = useRouter();
  return (
    <button
      type="button"
      className="p-2 -ml-1 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      onClick={() => {
        if (window.history.length > 1) router.back();
        else router.push('/');
      }}
      aria-label="返回"
    >
      <Icon name="chevronLeft" />
    </button>
  );
}

function HomeButton() {
  return (
    <Link
      href="/"
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      aria-label="回首页"
      title="回首页"
    >
      <Icon name="home" />
    </Link>
  );
}
