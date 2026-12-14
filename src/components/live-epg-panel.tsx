'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { cn } from '@/lib/utils';
import type { EpgProgram } from '@/lib/types';
import { resolveCurrentEpgProgram } from '@/lib/playback-guards';
import { EmptyState, ErrorState, Spinner } from './states';
import { Icon } from './icon';

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function LiveEpgPanel({ epgUrl, tvgId }: { epgUrl?: string; tvgId?: string }) {
  const [now, setNow] = useState(() => Date.now());
  const [expandedDesc, setExpandedDesc] = useState(false);
  const [showFullSchedule, setShowFullSchedule] = useState(false);
  const refetchedStopRef = useRef(0);
  const refetchedAtRef = useRef(0);
  /** 跨过最后一档节目或手动重试时置 true，让下一次请求带 force=1 绕过服务端 6h 缓存 */
  const forceNextFetchRef = useRef(false);

  // 切台时重置展开状态与跨天重拉标记
  useEffect(() => {
    setExpandedDesc(false);
    setShowFullSchedule(false);
    refetchedStopRef.current = 0;
    refetchedAtRef.current = 0;
    forceNextFetchRef.current = false;
  }, [epgUrl, tvgId]);

  // 定时推进时钟：每 15 秒刷新一次当前节目与进度条，避免跨节目时滞后过久
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [epgUrl, tvgId]);

  const enabled = Boolean(epgUrl && tvgId);
  const epgQuery = useQuery({
    queryKey: ['liveEpg', epgUrl, tvgId],
    queryFn: ({ signal }) => {
      const force = forceNextFetchRef.current;
      forceNextFetchRef.current = false;
      return api.liveEpg(epgUrl!, tvgId!, force, signal);
    },
    enabled,
    staleTime: 10 * 60_000,
  });

  const data = epgQuery.data;
  const allPrograms: EpgProgram[] = data?.programs ?? [];
  // 按当前时钟 now 动态计算正在播出的节目，跨节目边界即时切换而非卡在首次请求快照
  const current = resolveCurrentEpgProgram(allPrograms, now, data?.current);

  // 当前节目切到下一档时收起旧节目的简介展开态
  const currentProgramId = current ? `${current.start}-${current.title}` : '';
  useEffect(() => {
    setExpandedDesc(false);
  }, [currentProgramId]);

  // 跨天或当前已超过已缓存节目单最晚结束时间时，强制带 force=1 重新拉取最新节目单（5 分钟冷却防死循环）
  const lastProgramStop = allPrograms.length > 0 ? allPrograms[allPrograms.length - 1].stop : 0;
  const refetchRef = useRef(epgQuery.refetch);
  refetchRef.current = epgQuery.refetch;
  useEffect(() => {
    if (!enabled || !lastProgramStop) return;
    if (now >= lastProgramStop) {
      const sameBoundary = refetchedStopRef.current === lastProgramStop;
      const cooledDown = now - refetchedAtRef.current >= 5 * 60_000;
      if (!sameBoundary || cooledDown) {
        refetchedStopRef.current = lastProgramStop;
        refetchedAtRef.current = now;
        forceNextFetchRef.current = true;
        void refetchRef.current();
      }
    }
  }, [enabled, lastProgramStop, now]);

  if (!enabled) {
    return (
      <EmptyState
        variant="plain"
        title="该频道未配置节目单数据（需来源订阅提供 EPG 地址且频道带 tvg-id）"
        className="!py-4"
      />
    );
  }

  if (epgQuery.isLoading) {
    return (
      <div className="flex items-center justify-center py-6">
        <Spinner size="sm" />
      </div>
    );
  }

  if (epgQuery.isError) {
    return (
      <ErrorState
        message="节目单加载失败"
        onRetry={() => {
          forceNextFetchRef.current = true;
          void epgQuery.refetch();
        }}
        className="!py-4"
      />
    );
  }

  const upcoming: EpgProgram[] = allPrograms.filter((p) => p.start > now);
  const visibleList = showFullSchedule ? allPrograms : upcoming.slice(0, 5);

  const progress =
    current && current.stop > current.start
      ? Math.min(100, Math.max(0, ((now - current.start) / (current.stop - current.start)) * 100))
      : 0;

  return (
    <div className="space-y-3">
      {current ? (
        <div className="bg-card border border-line rounded-lg p-3">
          <div className="flex items-center gap-2 mb-1.5">
            <span className="text-[10px] font-semibold text-danger bg-danger/10 px-1.5 py-0.5 rounded-full">
              正在播出
            </span>
            <span className="text-[10px] text-faint tabular-nums">
              {fmtTime(current.start)} - {fmtTime(current.stop)}
            </span>
          </div>
          {current.desc ? (
            <button
              type="button"
              className="flex items-center justify-between gap-2 text-sm font-medium text-content w-full text-left hover:text-accent transition-colors"
              aria-expanded={expandedDesc}
              onClick={() => setExpandedDesc((v) => !v)}
            >
              <span className="truncate">{current.title}</span>
              <Icon
                name="chevronDown"
                className={cn('w-3.5 h-3.5 shrink-0 text-faint transition-transform', expandedDesc && 'rotate-180')}
              />
            </button>
          ) : (
            <p className="text-sm font-medium text-content">{current.title}</p>
          )}
          {current.desc && expandedDesc && (
            <p className="text-xs text-muted mt-1.5 leading-relaxed animate-fade-in">{current.desc}</p>
          )}
          <div className="mt-2.5 h-1 rounded-full bg-chip overflow-hidden">
            <div
              className="h-full bg-accent rounded-full transition-all duration-500"
              style={{ width: `${progress}%` }}
            />
          </div>
          <div className="flex justify-between text-[10px] text-faint mt-1 tabular-nums">
            <span>{fmtTime(current.start)}</span>
            <span>{Math.round(progress)}%</span>
            <span>{fmtTime(current.stop)}</span>
          </div>
        </div>
      ) : (
        <p className="text-xs text-faint text-center py-2">当前时段暂无节目数据</p>
      )}

      {visibleList.length > 0 && (
        <div>
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <h4 className="text-xs font-semibold text-content">
              {showFullSchedule ? `今日完整节目单（${allPrograms.length}）` : '接下来'}
            </h4>
            {allPrograms.length > 5 && (
              <button
                type="button"
                className="text-[11px] text-accent hover:underline"
                onClick={() => setShowFullSchedule((v) => !v)}
              >
                {showFullSchedule ? '仅看接下来' : `查看全部 (${allPrograms.length})`}
              </button>
            )}
          </div>
          <ul className={cn('space-y-1', showFullSchedule && 'max-h-64 overflow-y-auto scrollbar-thin pr-1')}>
            {visibleList.map((p) => {
              const isNow = Boolean(current && p.start === current.start && p.title === current.title);
              const isPast = p.stop <= now;
              return (
                <li
                  key={`${p.start}-${p.title}`}
                  className={cn(
                    'flex items-center gap-2 text-xs px-2 py-1.5 rounded-md transition-colors',
                    isNow
                      ? 'bg-accent/10 text-accent font-medium'
                      : isPast
                        ? 'text-faint opacity-60'
                        : 'text-muted hover:bg-hover'
                  )}
                  title={p.desc || p.title}
                >
                  <span className="tabular-nums shrink-0 opacity-80">{fmtTime(p.start)}</span>
                  <span className={cn('truncate', isNow ? 'text-accent' : isPast ? 'text-faint' : 'text-content')}>
                    {p.title}
                  </span>
                  {isNow && <span className="ml-auto text-[10px] shrink-0">播出中</span>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
