'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/client-api';
import type { SourceConfig, SearchResultItem } from '@/lib/types';
import { buildWatchUrl, cn } from '@/lib/utils';
import { useAppStore, resolveSource } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import { useToast } from './toast';
import { Icon } from './icon';
import { EmptyState, LoadingState, Spinner } from './states';
import { useFocusTrap } from './use-focus-trap';
import { QualityBadge } from './quality-badge';
import { useQualityProbe } from './use-quality-probe';

/**
 * 换源面板（桌面对比列表 + 流式增量渲染 + 无缝保留当前播放秒数）：
 * - 流式搜索：先返回的源立刻测速并展示，不再等最慢的源超时 10 秒才亮出画面；
 * - 纵向对比列表：一眼对比全部源的「画质 / 延迟 / 集数 / 状态」，双击或点击右侧按钮直切；
 * - 切源保留播放进度：自动携带当前秒数 ?position= 跳转。
 */

interface Candidate {
  source: SourceConfig;
  result: SearchResultItem;
  testing: boolean;
  ms?: number;
  ok?: boolean;
  episodes?: number;
  error?: string;
}

type SortMode = 'smart' | 'speed' | 'quality';

const candidateKey = (c: Candidate) => `${c.source.key}_${c.result.vodId}`;

const isCurrentCandidate = (c: Candidate, sourceKey: string, vodId: string) =>
  c.source.key === sourceKey && String(c.result.vodId) === String(vodId);

export function SwitchSourceModal({
  currentTitle,
  currentSourceKey,
  currentVodId,
  currentIndex,
  getCurrentTime,
  onClose,
}: {
  currentTitle: string;
  currentSourceKey: string;
  currentVodId: string;
  currentIndex: number;
  /** 读取当前播放秒数，换到同集新源时无缝断点续播 */
  getCurrentTime?: () => number;
  onClose: () => void;
}) {
  const store = useAppStore();
  const router = useRouter();
  const { toast } = useToast();
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [searchDoneCount, setSearchDoneCount] = useState(0);
  const [searchFinished, setSearchFinished] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>('smart');
  const [retestingKey, setRetestingKey] = useState('');
  const retestAbortRef = useRef<AbortController | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useFocusTrap(true, panelRef);

  const sources = useMemo(() => {
    const seen = new Set<string>();
    return store.selectedKeys
      .map((key) => resolveSource(store, key))
      .filter((s): s is SourceConfig => {
        if (!s || seen.has(s.key)) return false;
        seen.add(s.key);
        return true;
      });
  }, [store]);

  const { qualities, probing, progress, probe, retry } = useQualityProbe(sources);
  const probeRef = useRef(probe);
  probeRef.current = probe;

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setCandidates([]);
    setSearchDoneCount(0);
    setSearchFinished(false);

    const seenKeys = new Set<string>();
    const title = currentTitle.trim();
    const sourceMap = new Map(sources.map((s) => [s.key, s]));

    const ingestHit = (s: SourceConfig, hit: SearchResultItem) => {
      const key = `${s.key}_${hit.vodId}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      const item: Candidate = { source: s, result: hit, testing: true };
      setCandidates((prev) => [...prev, item]);

      void api.detailSpeed(hit.vodId, s, controller.signal).then((r) => {
        if (cancelled) return;
        const episodes = r.detail?.episodes.length ?? 0;
        setCandidates((prev) =>
          prev.map((x) =>
            candidateKey(x) === key
              ? { ...x, testing: false, ok: r.ok, ms: r.ms, episodes, error: r.ok ? undefined : r.error }
              : x
          )
        );
        if (r.ok) {
          probeRef.current([hit]);
        }
      });
    };

    (async () => {
      try {
        const res = await api.search(currentTitle, sources, store.yellowFilter, {
          signal: controller.signal,
          onSource: (outcome) => {
            if (cancelled) return;
            setSearchDoneCount((n) => n + 1);
            if (!outcome.ok) return;
            const s = sourceMap.get(outcome.sourceKey);
            if (!s) return;
            const exact =
              outcome.list.find((r) => (r.name || '').trim() === title) ??
              outcome.list.find((r) => (r.name || '').trim().startsWith(title));
            if (exact) ingestHit(s, exact);
          },
        });
        if (cancelled) return;
        // 缓存命中时服务端只推 done 不推 source，这里补扫一次 res.list
        for (const s of sources) {
          const hits = res.list.filter((r) => r.sourceKey === s.key);
          const exact =
            hits.find((r) => (r.name || '').trim() === title) ??
            hits.find((r) => (r.name || '').trim().startsWith(title));
          if (exact) ingestHit(s, exact);
        }
        setSearchDoneCount(sources.length);
        setSearchFinished(true);
      } catch (err) {
        const aborted = err instanceof DOMException && err.name === 'AbortError';
        if (!cancelled && !aborted) {
          toast(err instanceof Error ? err.message : '换源搜索失败', 'error');
          setSearchFinished(true);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      retestAbortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTitle, store.yellowFilter]);

  const sorted = useMemo(() => {
    const heightOf = (c: Candidate) => qualities[qualityKey(c.source.key, c.result.vodId)]?.height ?? 0;
    const hasEnoughEps = (c: Candidate) => (c.episodes ?? 0) > currentIndex;

    return [...candidates].sort((a, b) => {
      const aCurrent = isCurrentCandidate(a, currentSourceKey, currentVodId);
      const bCurrent = isCurrentCandidate(b, currentSourceKey, currentVodId);
      if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;

      // 可用排前、测速中次之、失败垫底
      const rankOf = (c: Candidate) => (c.ok ? 0 : c.testing ? 1 : 2);
      const rDiff = rankOf(a) - rankOf(b);
      if (rDiff !== 0) return rDiff;

      if (sortMode === 'quality') {
        const qDiff = heightOf(b) - heightOf(a);
        if (qDiff !== 0) return qDiff;
        return (a.ms ?? 99_999) - (b.ms ?? 99_999);
      }
      if (sortMode === 'speed') {
        return (a.ms ?? 99_999) - (b.ms ?? 99_999);
      }
      // smart 综合推荐：集数够当前集 > 高画质分档 > 低延迟
      const epDiff = Number(hasEnoughEps(b)) - Number(hasEnoughEps(a));
      if (epDiff !== 0) return epDiff;
      const tierOf = (h: number) => (h >= 1080 ? 3 : h >= 720 ? 2 : h > 0 ? 1 : 0);
      const tDiff = tierOf(heightOf(b)) - tierOf(heightOf(a));
      if (tDiff !== 0) return tDiff;
      return (a.ms ?? 99_999) - (b.ms ?? 99_999);
    });
  }, [candidates, currentSourceKey, currentVodId, currentIndex, qualities, sortMode]);

  const retest = async (c: Candidate) => {
    const key = candidateKey(c);
    setRetestingKey(key);
    retestAbortRef.current?.abort();
    const controller = new AbortController();
    retestAbortRef.current = controller;
    try {
      const r = await api.detailSpeed(c.result.vodId, c.source, controller.signal);
      if (controller.signal.aborted) return;
      setCandidates((prev) =>
        prev.map((x) =>
          candidateKey(x) === key
            ? {
                ...x,
                testing: false,
                ok: r.ok,
                ms: r.ms,
                episodes: r.detail?.episodes.length ?? 0,
                error: r.ok ? undefined : r.error,
              }
            : x
        )
      );
      if (r.ok) retry([c.result]);
    } finally {
      if (retestAbortRef.current === controller) {
        retestAbortRef.current = null;
        setRetestingKey('');
      }
    }
  };

  const switchTo = (c: Candidate) => {
    if (!c.episodes) {
      toast('该源无可用播放资源', 'warning');
      return;
    }
    const sameEpisode = currentIndex < c.episodes;
    const targetIndex = sameEpisode ? currentIndex : 0;
    const pos = sameEpisode ? Math.floor(getCurrentTime?.() ?? 0) : 0;
    onClose();
    router.push(
      buildWatchUrl({
        sourceKey: c.source.key,
        vodId: c.result.vodId,
        index: targetIndex,
        title: c.result.name || currentTitle,
        sourceUrl: c.source.url,
        detail: c.source.detail,
        position: pos > 3 ? pos : undefined,
      })
    );
  };

  const testingCount = candidates.filter((c) => c.testing).length;
  const okCount = candidates.filter((c) => c.ok).length;
  const searchPct = sources.length > 0 ? Math.min(100, Math.round((searchDoneCount / sources.length) * 100)) : 100;

  return (
    <div
      className="fixed inset-0 z-[65] flex items-end sm:items-center justify-center bg-black/80 sm:py-8 sm:px-4 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="bg-surface-raised border border-line rounded-t-2xl sm:rounded-2xl w-full max-w-3xl shadow-2xl p-5 pb-[calc(1.25rem_+_env(safe-area-inset-bottom))] sm:pb-5 max-h-[90vh] flex flex-col overflow-hidden animate-slide-up outline-none"
        role="dialog"
        aria-modal="true"
        aria-label={`换源：${currentTitle}`}
      >
        {/* 标题与状态栏 */}
        <div className="shrink-0 mb-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base sm:text-lg font-semibold text-content truncate" title={currentTitle}>
              切换资源 · {currentTitle}
            </h2>
            <p className="text-xs text-faint mt-0.5 tabular-nums">
              {!searchFinished
                ? `搜索源站 ${searchDoneCount}/${sources.length} · 已找到 ${candidates.length} 个来源…`
                : testingCount > 0
                  ? `测速中（剩余 ${testingCount} 个）· 已可用 ${okCount} 个`
                  : `共 ${sorted.length} 个来源 · ${okCount} 个可用${
                      progress.total > 0 && progress.done < progress.total
                        ? ` · 画质探测 ${progress.done}/${progress.total}`
                        : progress.best
                          ? ` · 最高 ${progress.best}`
                          : ''
                    }`}
            </p>
          </div>
          <button
            type="button"
            className="p-1.5 rounded-md text-muted hover:text-content hover:bg-hover transition-colors shrink-0"
            onClick={onClose}
            aria-label="关闭"
          >
            <Icon name="close" />
          </button>
        </div>

        {/* 流式搜索/测速进度条 */}
        {(!searchFinished || testingCount > 0) && (
          <div className="h-1 w-full rounded-full bg-chip overflow-hidden mb-3 shrink-0">
            <div
              className="h-full bg-accent transition-[width] duration-200"
              style={{ width: `${Math.max(10, searchPct)}%` }}
            />
          </div>
        )}

        {/* 排序切换 */}
        {sorted.length > 1 && (
          <div className="flex items-center justify-between gap-2 mb-3 shrink-0">
            <div className="flex items-center gap-1">
              {(
                [
                  ['smart', '综合推荐'],
                  ['speed', '速度最快'],
                  ['quality', '画质最高'],
                ] as [SortMode, string][]
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={cn(
                    'chip',
                    sortMode === mode
                      ? 'bg-accent text-on-accent font-medium'
                      : 'bg-chip text-muted hover:text-content hover:bg-hover'
                  )}
                  onClick={() => setSortMode(mode)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="hidden sm:inline text-[11px] text-faint">双击可用行可立即切换并保留进度</span>
          </div>
        )}

        {/* 纵向对比列表 */}
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden scrollbar-thin pr-0.5">
          {!searchFinished && sorted.length === 0 ? (
            <LoadingState label={`正在并行搜索 ${sources.length} 个点播源…`} />
          ) : sorted.length === 0 ? (
            <EmptyState
              variant="plain"
              title="其他点播源未找到同名资源"
            />
          ) : (
            <ul className="space-y-2">
              {sorted.map((c) => {
                const key = candidateKey(c);
                const isCurrent = isCurrentCandidate(c, currentSourceKey, currentVodId);
                const qKey = qualityKey(c.source.key, c.result.vodId);
                const shortEpisodes = !c.testing && typeof c.episodes === 'number' && c.episodes > 0 && c.episodes <= currentIndex;
                const canSwitch = !isCurrent && !c.testing && Boolean(c.episodes);

                return (
                  <li
                    key={key}
                    onDoubleClick={() => {
                      if (canSwitch) switchTo(c);
                    }}
                    className={cn(
                      'rounded-xl border px-3.5 py-2.5 transition-colors flex flex-wrap sm:flex-nowrap items-center gap-2.5',
                      isCurrent
                        ? 'border-accent/60 bg-accent/10'
                        : c.ok
                          ? 'border-line bg-card hover:border-accent/50 hover:bg-hover/40'
                          : 'border-line/70 bg-card/60 opacity-85'
                    )}
                  >
                    {/* 源名与状态 */}
                    <div className="min-w-0 flex-1 basis-full sm:basis-auto">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-medium text-content truncate" title={c.source.name}>
                          {c.source.name}
                        </span>
                        {isCurrent && (
                          <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-accent text-on-accent font-medium">
                            播放中
                          </span>
                        )}
                        <QualityBadge
                          entry={qualities[qKey]}
                          loading={probing[qKey]}
                          onRetry={() => retry([c.result])}
                        />
                      </div>
                      {!c.testing && !c.ok && c.error && (
                        <p className="text-[11px] text-danger/90 truncate mt-0.5" title={c.error}>
                          {c.error}
                        </p>
                      )}
                    </div>

                    {/* 延迟与集数对比列 */}
                    <div className="flex items-center gap-3 shrink-0 text-xs tabular-nums">
                      {c.testing ? (
                        <span className="inline-flex items-center gap-1.5 text-faint">
                          <Spinner size="sm" />
                          测速中
                        </span>
                      ) : (
                        <>
                          <span
                            className={cn(
                              'inline-flex items-center gap-1 font-medium min-w-[4.25rem]',
                              !c.ok
                                ? 'text-danger'
                                : (c.ms ?? 0) > 2000
                                  ? 'text-warning'
                                  : 'text-success'
                            )}
                          >
                            <span
                              className={cn(
                                'w-1.5 h-1.5 rounded-full shrink-0',
                                !c.ok
                                  ? 'bg-danger'
                                  : (c.ms ?? 0) > 2000
                                    ? 'bg-warning'
                                    : 'bg-success'
                              )}
                            />
                            {c.ok ? `${c.ms}ms` : '不可用'}
                          </span>
                          <span
                            className={cn(
                              'min-w-[4rem] text-right',
                              shortEpisodes ? 'text-warning font-medium' : 'text-muted'
                            )}
                            title={
                              shortEpisodes
                                ? `该源仅有 ${c.episodes} 集，切换后将回到第 1 集`
                                : undefined
                            }
                          >
                            {c.episodes ? `${c.episodes} 集` : '无资源'}
                          </span>
                        </>
                      )}
                    </div>

                    {/* 操作按钮 */}
                    <div className="flex items-center gap-1.5 shrink-0 ml-auto sm:ml-0">
                      {!c.testing && !c.ok && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          disabled={retestingKey === key}
                          onClick={() => void retest(c)}
                        >
                          {retestingKey === key ? '重测中…' : '重测'}
                        </button>
                      )}
                      {isCurrent ? (
                        <span className="text-xs text-accent px-2">当前源</span>
                      ) : (
                        <button
                          type="button"
                          className={cn('btn-sm', c.ok ? 'btn-primary' : 'btn-ghost')}
                          disabled={!canSwitch}
                          onClick={() => switchTo(c)}
                        >
                          {shortEpisodes ? '切至第1集' : '切换'}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
