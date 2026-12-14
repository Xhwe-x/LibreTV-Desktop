'use client';

import { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Drawer } from './drawer';
import { ConfirmDialog } from './confirm-dialog';
import { EmptyState, LoadingState } from './states';
import { Icon } from './icon';
import { SmartImage } from './smart-image';
import {
  db,
  clearAllHistory,
  removeHistory,
  upsertHistory,
  MAX_HISTORY,
  type HistoryEntry,
} from '@/lib/db';
import { buildWatchUrl, cn, formatRelativeTime, formatTime } from '@/lib/utils';
import { useToast } from './toast';
import { resolveSource, useAppStore } from '@/lib/store';

const VISIBLE_LIMIT = 50;

type HistoryFilter = 'all' | 'unfinished' | 'finished';

/**
 * 观看历史面板（IndexedDB 实时查询）：
 * - 支持全部 / 未看完 / 已看完快速筛选与关键字搜索；
 * - 显示来源名称，源已删除时明确标出并提供「搜同名片源」兜底入口；
 * - 点击续播自动关闭抽屉（兼容播放页内唤起场景）。
 */
export function HistoryPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const history = useLiveQuery(
    () => db.history.orderBy('timestamp').reverse().limit(MAX_HISTORY).toArray(),
    [open]
  );
  const { toast } = useToast();
  const [confirmClear, setConfirmClear] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<HistoryFilter>('all');

  useEffect(() => {
    if (!open) {
      setQuery('');
      setFilter('all');
    }
  }, [open]);

  const keyword = query.trim().toLowerCase();
  const visible = useMemo(() => {
    let list = history ?? [];
    if (filter === 'unfinished') {
      list = list.filter((h) => !(h.duration > 0 && h.playbackPosition >= h.duration * 0.95));
    } else if (filter === 'finished') {
      list = list.filter((h) => h.duration > 0 && h.playbackPosition >= h.duration * 0.95);
    }
    if (keyword) {
      return list.filter((h) => h.title.toLowerCase().includes(keyword));
    }
    return list.slice(0, VISIBLE_LIMIT);
  }, [history, keyword, filter]);

  const total = history?.length ?? 0;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="观看历史"
      width="max-w-lg"
      mobileFull
      subheader={
        total > 0 ? (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Icon
                  name="search"
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-faint pointer-events-none"
                />
                <input
                  type="text"
                  className="w-full h-9 pl-8 pr-8 rounded-lg border border-line bg-chip text-sm text-content placeholder:text-faint focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
                  placeholder="搜索观看历史..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="搜索观看历史"
                />
                {query && (
                  <button
                    type="button"
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded-full text-faint hover:text-content hover:bg-hover transition-colors"
                    onClick={() => setQuery('')}
                    aria-label="清空搜索"
                  >
                    <Icon name="close" className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="shrink-0 px-2 py-1.5 rounded-md text-xs text-faint hover:text-danger hover:bg-hover transition-colors"
                onClick={() => setConfirmClear(true)}
              >
                清空历史
              </button>
            </div>
            <div className="flex items-center gap-1">
              {(
                [
                  ['all', `全部 ${total}`],
                  ['unfinished', '未看完'],
                  ['finished', '已看完'],
                ] as [HistoryFilter, string][]
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={cn(
                    'chip',
                    filter === id
                      ? 'bg-accent/15 text-accent font-medium'
                      : 'text-muted hover:text-content hover:bg-hover'
                  )}
                  onClick={() => setFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        ) : undefined
      }
    >
      {!history ? (
        <LoadingState />
      ) : total === 0 ? (
        <EmptyState variant="plain" title="暂无观看记录" />
      ) : visible.length === 0 ? (
        <EmptyState
          variant="plain"
          title={keyword ? `没有匹配「${query.trim()}」的观看记录` : '该筛选下暂无观看记录'}
        />
      ) : (
        <>
          {!keyword && filter === 'all' && total > VISIBLE_LIMIT && (
            <p className="text-xs text-faint mb-2">
              共 {total} 条记录，仅显示最近 {VISIBLE_LIMIT} 条，可用上方搜索查找更早的记录
            </p>
          )}
          <ul className="space-y-2">
            {visible.map((item) => (
              <HistoryItem key={`${item.sourceKey}_${item.vodId}`} item={item} onNavigate={onClose} />
            ))}
          </ul>
        </>
      )}

      <ConfirmDialog
        open={confirmClear}
        danger
        title="清空全部观看历史？"
        message={history ? `将删除 ${history.length} 条观看记录，此操作不可撤销。` : undefined}
        confirmLabel="清空"
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => {
          void clearAllHistory().then(() => toast('观看历史已清空', 'success'));
          setConfirmClear(false);
        }}
      />
    </Drawer>
  );
}

function HistoryItem({ item, onNavigate }: { item: HistoryEntry; onNavigate: () => void }) {
  const router = useRouter();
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

  const hasDuration = item.duration > 0;
  const completed = hasDuration && item.playbackPosition >= item.duration * 0.95;
  const hasPercent = item.playbackPosition > 10 && hasDuration && !completed;
  const percent = hasDuration ? Math.min(100, Math.round((item.playbackPosition / item.duration) * 100)) : 0;

  const href = buildWatchUrl({
    sourceKey: item.sourceKey,
    vodId: item.vodId,
    index: item.episodeIndex,
    title: item.title,
    sourceUrl: source?.url,
    detail: source?.detail,
    position: hasPercent ? item.playbackPosition : undefined,
  });

  const remove = () => {
    void removeHistory(item.sourceKey, item.vodId).then(() => {
      toast('已删除该记录', 'info', {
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
            }).then(() => toast('已恢复', 'success'));
          },
        },
      });
    });
  };

  return (
    <li className="relative group">
      <Link
        href={sourceMissing ? `/?s=${encodeURIComponent(item.title)}` : href}
        onClick={() => {
          if (!sourceMissing) {
            upsertHistory({ ...item, timestamp: Date.now() }).catch(() => {});
          }
          onNavigate();
        }}
        className="block bg-card border border-line/70 hover:bg-hover rounded-lg p-3 pr-10 transition-colors"
      >
        <div className="flex items-center gap-3">
          {item.pic && !imgFailed ? (
            <SmartImage
              url={item.pic}
              mode={imageProxyMode}
              customProxy={customImageProxy}
              alt=""
              className="w-10 h-14 shrink-0 object-cover rounded bg-chip"
              onExhausted={() => setImgFailed(true)}
            />
          ) : (
            <div className="w-10 h-14 rounded bg-chip flex items-center justify-center shrink-0">
              <svg className="w-4 h-4 text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M7 4v16m10-16v16M7 8h10M7 12h10"
                />
              </svg>
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="text-sm font-medium text-content truncate">{item.title}</span>
              {completed && (
                <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-success/15 text-success">
                  已看完
                </span>
              )}
              {sourceMissing && (
                <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-warning/15 text-warning">
                  源已失效
                </span>
              )}
            </div>
            <div className="text-xs text-faint mt-0.5 flex items-center gap-1.5 flex-wrap">
              {source?.name && <span className="text-muted truncate max-w-[110px]">{source.name}</span>}
              {item.totalEpisodes > 0 && (
                <span>
                  {source?.name ? '· ' : ''}第 {item.episodeIndex + 1}/{item.totalEpisodes} 集
                </span>
              )}
              {hasPercent && (
                <span>
                  · {formatTime(item.playbackPosition)} ({percent}%)
                </span>
              )}
              <span>· {formatRelativeTime(item.timestamp)}</span>
            </div>
            {(hasPercent || completed) && (
              <div className="mt-1.5 h-1 bg-hover rounded-full overflow-hidden">
                <div
                  className={cn('h-full', completed ? 'bg-success' : 'bg-accent')}
                  style={{ width: `${completed ? 100 : percent}%` }}
                />
              </div>
            )}
            {sourceMissing && (
              <button
                type="button"
                className="mt-1.5 text-[11px] text-accent hover:underline"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onNavigate();
                  router.push(`/?s=${encodeURIComponent(item.title)}`);
                }}
              >
                搜索同名片源 →
              </button>
            )}
          </div>
        </div>
      </Link>
      <button
        type="button"
        className={cn(
          'absolute right-2 top-2 p-2 rounded-full text-faint hover:text-danger hover:bg-chip',
          'opacity-0 group-hover:opacity-100 focus:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity'
        )}
        aria-label="删除记录"
        title="删除记录（可在提示中撤销）"
        onClick={remove}
      >
        <Icon name="close" className="w-4 h-4" />
      </button>
    </li>
  );
}
