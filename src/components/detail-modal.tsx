'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/client-api';
import type { SearchResultItem, SourceConfig, VideoDetail } from '@/lib/types';
import { buildWatchUrl, cn, formatTime } from '@/lib/utils';
import { formatRemarks } from '@/lib/remarks';
import { qualityKey } from '@/lib/quality';
import { SmartImage } from './smart-image';
import { useAppStore, resolveSource } from '@/lib/store';
import { useToast } from './toast';
import {
  addSearchHistory,
  getHistoryEntry,
  getProgressMapForVod,
  type HistoryEntry,
} from '@/lib/db';
import { copyToClipboard } from '@/lib/clipboard';
import { enqueueDownload } from './download-manager';
import { EmptyState, ErrorState, LoadingState } from './states';
import { useFocusTrap } from './use-focus-trap';
import { QualityBadge } from './quality-badge';
import { useQualityProbe } from './use-quality-probe';
import { Icon } from './icon';

/** 每段展示的集数（长剧集自动出现区间标签） */
const EPISODE_CHUNK = 50;

/**
 * 增强版详情弹窗：
 * - 顶部多源切换栏（实时画质探测，弹窗内直接对比切换来源）；
 * - 明确主操作按钮（「继续播放」或「立即播放」），「复制链接」退为次操作；
 * - 分集真实名称 + 50 集区间分段 + 已看进度微条 + 批量选集下载；
 * - 简介可展开/收起；加载失败支持一键重试。
 */
export function DetailModal({
  item,
  groupItems,
  sources,
  onClose,
}: {
  item: SearchResultItem | null;
  /** 同片聚合后的全部来源（可选；多于 1 项时弹窗顶部显示切源栏） */
  groupItems?: SearchResultItem[];
  /** 完整源配置，用于顶部多源栏的画质探测 */
  sources?: SourceConfig[];
  onClose: () => void;
}) {
  const store = useAppStore();
  const router = useRouter();
  const { toast } = useToast();

  const [activeItem, setActiveItem] = useState<SearchResultItem | null>(item);
  const [detail, setDetail] = useState<VideoDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retryNonce, setRetryNonce] = useState(0);
  const [reversed, setReversed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const [descExpanded, setDescExpanded] = useState(false);
  const [chunkIndex, setChunkIndex] = useState(0);
  const [historyEntry, setHistoryEntry] = useState<HistoryEntry | null>(null);
  const [progressMap, setProgressMap] = useState<Record<number, { position: number; duration: number }>>({});
  const [batchMode, setBatchMode] = useState(false);
  const [selectedEps, setSelectedEps] = useState<Set<number>>(new Set());

  const abortRef = useRef<AbortController | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useFocusTrap(Boolean(item), panelRef);

  const candidates = useMemo(() => {
    if (!item) return [];
    if (groupItems && groupItems.length > 1) return groupItems;
    return [item];
  }, [item, groupItems]);

  const { qualities, probing, probe, retry } = useQualityProbe(sources);

  // 打开新影片时重置本地状态并触发多源画质探测
  useEffect(() => {
    setActiveItem(item);
    setReversed(false);
    setDescExpanded(false);
    setChunkIndex(0);
    setBatchMode(false);
    setSelectedEps(new Set());
    if (item && candidates.length > 1) {
      probe(candidates);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item]);

  useEffect(() => setPosterFailed(false), [activeItem?.pic, store.imageProxyMode, store.customImageProxy]);

  // 弹窗打开期间锁定背景滚动
  useEffect(() => {
    if (!item) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [item]);

  // 拉取当前选中源的详情与本机观看进度
  useEffect(() => {
    if (!activeItem) {
      setDetail(null);
      setError('');
      setHistoryEntry(null);
      setProgressMap({});
      return;
    }
    const source = resolveSource(store, activeItem.sourceKey, {
      url: activeItem.sourceUrl,
      name: activeItem.sourceName,
    });
    if (!source) {
      setDetail(null);
      setError('点播源配置不存在（可能已被删除），请在设置中重新添加');
      return;
    }
    setLoading(true);
    setError('');
    setDetail(null);
    setSelectedEps(new Set());
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    Promise.all([
      getHistoryEntry(activeItem.sourceKey, activeItem.vodId).catch(() => undefined),
      getProgressMapForVod(activeItem.sourceKey, activeItem.vodId).catch(() => ({})),
    ]).then(([hist, map]) => {
      if (controller.signal.aborted) return;
      setHistoryEntry(hist ?? null);
      setProgressMap(map);
      if (hist && hist.episodeIndex >= EPISODE_CHUNK) {
        setChunkIndex(Math.floor(hist.episodeIndex / EPISODE_CHUNK));
      } else {
        setChunkIndex(0);
      }
    });

    api
      .detail(activeItem.vodId, source, controller.signal)
      .then((d) => setDetail(d))
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '获取详情失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeItem, retryNonce]);

  useEffect(() => {
    if (!item) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [item, onClose]);

  const totalEps = detail?.episodes.length ?? 0;

  const epLabel = (realIndex: number): string => {
    const raw = detail?.episodeNames?.[realIndex]?.trim();
    if (!raw) return String(realIndex + 1);
    return raw;
  };

  // 分段计算（> 50 集时启用，保持自然顺序索引区间，倒序仅反转段内或全局）
  const chunkCount = totalEps > EPISODE_CHUNK ? Math.ceil(totalEps / EPISODE_CHUNK) : 1;
  const safeChunk = Math.min(chunkIndex, Math.max(0, chunkCount - 1));

  const visibleIndices = useMemo(() => {
    if (totalEps === 0) return [];
    const all = Array.from({ length: totalEps }, (_, i) => (reversed ? totalEps - 1 - i : i));
    if (chunkCount <= 1) return all;
    const start = safeChunk * EPISODE_CHUNK;
    return all.slice(start, start + EPISODE_CHUNK);
  }, [totalEps, reversed, chunkCount, safeChunk]);

  if (!item || !activeItem) return null;

  const info = detail?.videoInfo;
  const resumeIndex =
    historyEntry && historyEntry.episodeIndex >= 0 && historyEntry.episodeIndex < totalEps
      ? historyEntry.episodeIndex
      : 0;
  const resumeProg = progressMap[resumeIndex];
  const hasResume =
    Boolean(historyEntry) &&
    totalEps > 0 &&
    (historyEntry!.episodeIndex > 0 || (resumeProg && resumeProg.position > 10));
  const resumePosition =
    resumeProg && resumeProg.duration > 0 && resumeProg.position < resumeProg.duration * 0.95
      ? resumeProg.position
      : historyEntry && historyEntry.episodeIndex === resumeIndex && historyEntry.playbackPosition > 10
        ? historyEntry.playbackPosition
        : undefined;

  const play = (index: number, position?: number) => {
    if (!detail || !detail.episodes[index]) return;
    addSearchHistory(activeItem.name).catch(() => {});
    onClose();
    router.push(
      buildWatchUrl({
        sourceKey: activeItem.sourceKey,
        vodId: activeItem.vodId,
        index,
        title: activeItem.name,
        sourceUrl: activeItem.sourceUrl,
        position,
      })
    );
  };

  const copyLinks = async () => {
    if (!detail) return;
    const ok = await copyToClipboard(detail.episodes.join('\n'));
    if (ok) toast('播放链接已复制', 'success');
    else toast('复制失败，请检查权限', 'error');
  };

  const toggleSelectEp = (idx: number) => {
    setSelectedEps((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const startBatchDownload = () => {
    if (!detail || selectedEps.size === 0) return;
    const ordered = [...selectedEps].sort((a, b) => a - b);
    for (const idx of ordered) {
      const epUrl = detail.episodes[idx];
      if (!epUrl) continue;
      const suffix = totalEps > 1 ? ` ${epLabel(idx)}` : '';
      enqueueDownload({
        url: epUrl,
        title: `${activeItem.name}${suffix}`,
      });
    }
    setBatchMode(false);
    setSelectedEps(new Set());
  };

  const remarks = formatRemarks(info?.remarks);
  const metaRows = [
    info?.typeName && ['类型', info.typeName],
    info?.year && ['年份', info.year],
    info?.area && ['地区', info.area],
    info?.director && ['导演', info.director],
    info?.actor && ['主演', info.actor],
    remarks && ['备注', remarks],
  ].filter(Boolean) as [string, string][];

  const isLongDesc = Boolean(info?.desc && info.desc.length > 90);
  // 分集名偏长（如「HD国语中字」「第01集 序章」）时放宽每列宽度
  const hasNamedLabels = Boolean(
    detail?.episodeNames?.some((n) => n.length > 4 && !/^\d+$/.test(n))
  );

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/80 sm:py-8 px-0 sm:px-4 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="bg-surface-raised border border-line rounded-t-2xl sm:rounded-2xl w-full max-w-3xl shadow-2xl animate-slide-up outline-none max-h-[92dvh] sm:max-h-[88vh] flex flex-col overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-label={`${activeItem.name} 详情`}
      >
        {/* 顶部标题栏 */}
        <div className="flex items-start justify-between gap-4 px-5 py-3.5 border-b border-line shrink-0">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-content break-words">{activeItem.name}</h2>
            <div className="flex items-center gap-2 text-xs text-faint mt-0.5">
              <span>{activeItem.sourceName}</span>
              {candidates.length > 1 && <span>· 共 {candidates.length} 个可用来源</span>}
            </div>
          </div>
          <button
            type="button"
            className="p-1.5 rounded-md text-muted hover:text-content hover:bg-hover shrink-0 transition-colors"
            onClick={onClose}
            aria-label="关闭"
          >
            <Icon name="close" />
          </button>
        </div>

        {/* 顶部多源切换栏（同片存在多个来源时就地切换对比） */}
        {candidates.length > 1 && (
          <div className="px-5 py-2.5 border-b border-line bg-card/50 shrink-0">
            <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-thin pb-0.5" role="tablist" aria-label="切换片源">
              {candidates.map((cand) => {
                const isCurrent =
                  cand.sourceKey === activeItem.sourceKey && cand.vodId === activeItem.vodId;
                const qKey = qualityKey(cand.sourceKey, cand.vodId);
                return (
                  <button
                    key={`${cand.sourceKey}_${cand.vodId}`}
                    type="button"
                    role="tab"
                    aria-selected={isCurrent}
                    className={cn(
                      'shrink-0 inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors',
                      isCurrent
                        ? 'border-accent bg-accent/15 text-accent font-medium'
                        : 'border-line bg-chip text-muted hover:text-content hover:bg-hover'
                    )}
                    onClick={() => {
                      if (!isCurrent) {
                        setActiveItem(cand);
                        setBatchMode(false);
                        setSelectedEps(new Set());
                      }
                    }}
                  >
                    <span className="max-w-[9rem] truncate">{cand.sourceName}</span>
                    <QualityBadge
                      entry={qualities[qKey]}
                      loading={probing[qKey]}
                      onRetry={() => retry([cand])}
                    />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 主内容滚动区 */}
        <div className="p-5 pt-4 pb-[calc(1.25rem_+_env(safe-area-inset-bottom))] sm:pb-5 flex-1 min-h-0 overflow-y-auto overscroll-contain scrollbar-thin">
          {loading && <LoadingState label="正在获取剧集信息..." />}

          {!loading && error && (
            <ErrorState
              message={error || '获取失败'}
              onRetry={() => setRetryNonce((n) => n + 1)}
              retryLabel="重新获取"
            />
          )}

          {!loading && !error && detail && (
            <>
              <div className="flex gap-4 mb-4">
                {(activeItem.pic || info?.cover) && !posterFailed && (
                  <SmartImage
                    url={activeItem.pic || info?.cover}
                    mode={store.imageProxyMode}
                    customProxy={store.customImageProxy}
                    alt={activeItem.name}
                    className="w-24 sm:w-32 aspect-[2/3] object-cover rounded-lg bg-chip shrink-0 self-start shadow"
                    loading="eager"
                    onExhausted={() => setPosterFailed(true)}
                  />
                )}
                <div className="min-w-0 flex-1 space-y-2.5">
                  {metaRows.length > 0 && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-xs sm:text-sm">
                      {metaRows.map(([k, v]) => (
                        <div key={k} className="truncate" title={`${k}: ${v}`}>
                          <span className="text-faint">{k}:</span>{' '}
                          <span className="text-content">{v}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {info?.desc && (
                    <div>
                      <p
                        className={cn(
                          'text-xs sm:text-sm text-muted leading-relaxed',
                          !descExpanded && 'line-clamp-3'
                        )}
                      >
                        {info.desc}
                      </p>
                      {isLongDesc && (
                        <button
                          type="button"
                          className="mt-1 text-xs text-accent hover:underline"
                          onClick={() => setDescExpanded((v) => !v)}
                        >
                          {descExpanded ? '收起简介' : '展开全文'}
                        </button>
                      )}
                    </div>
                  )}

                  {/* 主操作区：明确第一视觉重心为「播放/续播」 */}
                  {totalEps > 0 && (
                    <div className="pt-1 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="btn-primary font-medium"
                        onClick={() => play(resumeIndex, resumePosition)}
                      >
                        <Icon name="play" className="w-4 h-4" />
                        {hasResume
                          ? `继续播放 · ${epLabel(resumeIndex)}${resumePosition ? ` (${formatTime(resumePosition)})` : ''}`
                          : `立即播放${totalEps > 1 ? ` · ${epLabel(0)}` : ''}`}
                      </button>
                      <button
                        type="button"
                        className={cn('btn-ghost btn-sm', batchMode && 'border-accent text-accent bg-accent/10')}
                        onClick={() => {
                          setBatchMode((v) => !v);
                          setSelectedEps(new Set());
                        }}
                      >
                        <Icon name="download" className="w-3.5 h-3.5" />
                        {batchMode ? '退出批量下载' : '批量下载'}
                      </button>
                      <button type="button" className="btn-ghost btn-sm" onClick={copyLinks}>
                        <Icon name="copy" className="w-3.5 h-3.5" />
                        复制链接
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {totalEps > 0 ? (
                <div className="pt-3 border-t border-line">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-content">选集（共 {totalEps} 集）</h3>
                      {totalEps > 1 && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => setReversed((v) => !v)}
                          aria-label={reversed ? '切换为正序排列' : '切换为倒序排列'}
                        >
                          <Icon
                            name="arrowDown"
                            className={cn('w-3.5 h-3.5 transition-transform', reversed && 'rotate-180')}
                          />
                          {reversed ? '正序' : '倒序'}
                        </button>
                      )}
                    </div>

                    {batchMode && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => {
                            const allPicked = visibleIndices.every((idx) => selectedEps.has(idx));
                            setSelectedEps((prev) => {
                              const next = new Set(prev);
                              for (const idx of visibleIndices) {
                                if (allPicked) next.delete(idx);
                                else next.add(idx);
                              }
                              return next;
                            });
                          }}
                        >
                          {visibleIndices.every((idx) => selectedEps.has(idx)) ? '取消本段全选' : '全选本段'}
                        </button>
                        <button
                          type="button"
                          className="btn-primary btn-sm"
                          disabled={selectedEps.size === 0}
                          onClick={startBatchDownload}
                        >
                          开始下载 ({selectedEps.size})
                        </button>
                      </div>
                    )}
                  </div>

                  {/* 长剧集区间分段标签（每 50 集一段） */}
                  {chunkCount > 1 && (
                    <div className="flex flex-wrap gap-1.5 mb-3">
                      {Array.from({ length: chunkCount }, (_, i) => {
                        const from = i * EPISODE_CHUNK + 1;
                        const to = Math.min(totalEps, (i + 1) * EPISODE_CHUNK);
                        const label = reversed
                          ? `${totalEps - (from - 1)}-${totalEps - (to - 1)}`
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

                  <div
                    className={cn(
                      'grid gap-2 max-h-[38vh] overflow-y-auto scrollbar-thin pr-1',
                      hasNamedLabels
                        ? 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4'
                        : 'grid-cols-4 sm:grid-cols-6 md:grid-cols-8'
                    )}
                  >
                    {visibleIndices.map((realIndex) => {
                      const label = epLabel(realIndex);
                      const prog = progressMap[realIndex];
                      const pct =
                        prog && prog.duration > 0
                          ? Math.min(100, Math.round((prog.position / prog.duration) * 100))
                          : 0;
                      const isLastWatched = hasResume && realIndex === resumeIndex;
                      const isChecked = selectedEps.has(realIndex);
                      return (
                        <button
                          key={realIndex}
                          type="button"
                          title={
                            prog && prog.position > 5
                              ? `${label}（上次看到 ${formatTime(prog.position)}）`
                              : label
                          }
                          className={cn(
                            'relative btn btn-sm overflow-hidden text-center',
                            batchMode
                              ? isChecked
                                ? 'bg-accent/15 border border-accent text-accent font-medium'
                                : 'btn-ghost'
                              : isLastWatched
                                ? 'bg-accent/15 border border-accent text-accent font-medium'
                                : 'btn-ghost'
                          )}
                          onClick={() => (batchMode ? toggleSelectEp(realIndex) : play(realIndex))}
                        >
                          <span className="truncate">{label}</span>
                          {pct > 2 && !batchMode && (
                            <span
                              aria-hidden
                              className="absolute bottom-0 left-0 h-[2px] bg-accent"
                              style={{ width: `${pct}%` }}
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <EmptyState
                  icon="alert"
                  title="当前来源未找到可播资源"
                  description={
                    candidates.length > 1
                      ? '可直接在顶部切换到其他来源重试'
                      : '该视频可能暂时无法播放，请尝试其他视频'
                  }
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
