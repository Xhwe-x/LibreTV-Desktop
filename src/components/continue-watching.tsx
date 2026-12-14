'use client';

import { useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import Link from 'next/link';
import { db, removeHistory, upsertHistory, type HistoryEntry } from '@/lib/db';
import { resolveSource, useAppStore } from '@/lib/store';
import { buildWatchUrl, cn, formatRelativeTime, formatTime } from '@/lib/utils';
import { openHistory } from '@/lib/ui-shell';
import { SmartImage } from './smart-image';
import { Icon } from './icon';
import { useToast } from './toast';

/**
 * 首页「继续观看」横向滚动工作台：
 * 仅在存在观看记录时渲染，桌面端一键续播上次进度，省去反复打开侧栏历史的步骤。
 */
export function ContinueWatchingBar() {
  const items = useLiveQuery(() => db.history.orderBy('timestamp').reverse().limit(10).toArray(), []);
  const scrollerRef = useRef<HTMLDivElement>(null);

  if (!items || items.length === 0) return null;

  const scrollBy = (dir: -1 | 1) => {
    scrollerRef.current?.scrollBy({ left: dir * 520, behavior: 'smooth' });
  };

  return (
    <section aria-label="继续观看" className="mb-7">
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <div className="flex items-center gap-2">
          <Icon name="clock" className="w-4 h-4 text-accent" />
          <h2 className="text-sm font-semibold text-content">继续观看</h2>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="hidden sm:inline-flex p-1.5 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
            onClick={() => scrollBy(-1)}
            aria-label="向左滚动继续观看"
          >
            <Icon name="chevronLeft" className="w-4 h-4" />
          </button>
          <button
            type="button"
            className="hidden sm:inline-flex p-1.5 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
            onClick={() => scrollBy(1)}
            aria-label="向右滚动继续观看"
          >
            <Icon name="chevronRight" className="w-4 h-4" />
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm ml-1"
            onClick={openHistory}
          >
            查看全部
          </button>
        </div>
      </div>

      <div
        ref={scrollerRef}
        className="flex gap-2.5 overflow-x-auto pb-1.5 scrollbar-thin snap-x"
      >
        {items.map((item) => (
          <ContinueCard key={item.id} item={item} />
        ))}
      </div>
    </section>
  );
}

function ContinueCard({ item }: { item: HistoryEntry }) {
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const { toast } = useToast();
  const [imgFailed, setImgFailed] = useState(false);

  const source = resolveSource({ customAPIs, envSources }, item.sourceKey, {
    url: item.sourceUrl,
  });
  const sourceMissing = !source;

  const hasProgress = item.playbackPosition > 10 && item.duration > 0;
  const completed = hasProgress && item.playbackPosition >= item.duration * 0.95;
  const percent = hasProgress ? Math.min(100, Math.round((item.playbackPosition / item.duration) * 100)) : 0;

  const href = sourceMissing
    ? `/?s=${encodeURIComponent(item.title)}`
    : buildWatchUrl({
        sourceKey: item.sourceKey,
        vodId: item.vodId,
        index: item.episodeIndex,
        title: item.title,
        sourceUrl: source?.url,
        detail: source?.detail,
        position: hasProgress && !completed ? item.playbackPosition : undefined,
      });

  const handleRemove = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    void removeHistory(item.sourceKey, item.vodId).then(() => {
      toast(`已移除《${item.title}》的观看记录`, 'info', {
        action: {
          label: '撤销',
          onClick: () => {
            void upsertHistory({
              sourceKey: item.sourceKey,
              sourceUrl: item.sourceUrl,
              vodId: item.vodId,
              title: item.title,
              pic: item.pic,
              episodeIndex: item.episodeIndex,
              totalEpisodes: item.totalEpisodes,
              playbackPosition: item.playbackPosition,
              duration: item.duration,
              timestamp: item.timestamp,
            });
          },
        },
      });
    });
  };

  return (
    <div className="relative group shrink-0 w-[238px] sm:w-[252px] snap-start">
      <Link
        href={href}
        onClick={() => {
          if (!sourceMissing) {
            upsertHistory({ ...item, timestamp: Date.now() }).catch(() => {});
          }
        }}
        className="card flex items-center gap-2.5 p-2 pr-8 hover:border-accent/60 hover:bg-hover/40 transition-colors"
      >
        <div className="relative w-12 h-16 shrink-0 rounded-md overflow-hidden bg-chip flex items-center justify-center">
          {item.pic && !imgFailed ? (
            <SmartImage
              url={item.pic}
              mode={imageProxyMode}
              customProxy={customImageProxy}
              alt={item.title}
              className="w-full h-full object-cover"
              onExhausted={() => setImgFailed(true)}
            />
          ) : (
            <Icon name="play" className="w-4 h-4 text-faint" />
          )}
          <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
            <Icon name="play" className="w-5 h-5 text-white" />
          </div>
        </div>

        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold text-content truncate" title={item.title}>
            {item.title}
          </div>
          <div className="text-[11px] text-muted mt-0.5 truncate">
            {item.totalEpisodes > 1 ? `第 ${item.episodeIndex + 1}/${item.totalEpisodes} 集` : '正片'}
            {hasProgress && !completed && ` · ${formatTime(item.playbackPosition)}`}
            {completed && ' · 已看完'}
          </div>
          <div className="flex items-center gap-1.5 mt-0.5 text-[10px] text-faint">
            {sourceMissing ? (
              <span className="text-warning">源已失效 · 点击重搜</span>
            ) : (
              <>
                <span className="truncate max-w-[90px]">{source.name}</span>
                <span>·</span>
                <span className="shrink-0">{formatRelativeTime(item.timestamp)}</span>
              </>
            )}
          </div>
          {hasProgress && (
            <div className="mt-1.5 h-1 rounded-full bg-chip overflow-hidden">
              <div
                className={cn('h-full rounded-full', completed ? 'bg-success' : 'bg-accent')}
                style={{ width: `${percent}%` }}
              />
            </div>
          )}
        </div>
      </Link>

      <button
        type="button"
        aria-label={`移除 ${item.title}`}
        title="移除该记录"
        onClick={handleRemove}
        className="absolute top-1.5 right-1.5 p-1 rounded-md text-faint hover:text-danger hover:bg-hover opacity-0 group-hover:opacity-100 focus:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity"
      >
        <Icon name="close" className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
