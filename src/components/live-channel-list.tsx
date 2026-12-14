'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { cn } from '@/lib/utils';
import { SmartImage } from './smart-image';
import { Dropdown } from './dropdown';
import { Icon } from './icon';
import { useAppStore } from '@/lib/store';
import { openSettings, openShortcuts } from '@/lib/ui-shell';
import {
  isSlowSource,
  matchesAlive,
  matchesKeyword,
  normalizeForSearch,
  sortChannels,
  type AliveFilter,
  type LiveSortMode,
} from '@/lib/live-channel-filter';
import { useLiveProbe, type ProbeResult } from './use-live-probe';
import type { LiveChannel } from '@/lib/types';
import { EmptyState } from './states';

const SEARCH_DEBOUNCE_MS = 200;

function formatProbeProgress(p: { done: number; total: number; startedAt: number }): string {
  const base = `${p.done}/${p.total}`;
  const remaining = p.total - p.done;
  if (remaining <= 0) return base;
  if (p.done <= 0) return `${base} · 估算中…`;
  const remainMin = Math.ceil((((Date.now() - p.startedAt) / p.done) * remaining) / 60000);
  return `${base} · 预计 ${Math.max(1, remainMin)} 分钟`;
}

export interface LiveChannelItem extends LiveChannel {
  epg?: string;
  sourceUrl?: string;
}

interface ChannelListProps {
  channels: LiveChannelItem[];
  groups: string[];
  currentUrl: string;
  onSelect: (channel: LiveChannelItem) => void;
  onFilteredChange?: (list: LiveChannelItem[]) => void;
}

type View = 'all' | 'fav' | 'recent';

type ListRow =
  | { kind: 'group'; key: string; group: string; label: string; count: number; expanded: boolean }
  | { kind: 'channel'; key: string; channel: LiveChannelItem };

function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

export function LiveChannelList({ channels, groups, currentUrl, onSelect, onFilteredChange }: ChannelListProps) {
  const liveFavorites = useAppStore((s) => s.liveFavorites);
  const liveRecent = useAppStore((s) => s.liveRecent);
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);

  const [view, setView] = useState<View>('all');
  /** 展开分组模式：null = 全折叠，'__all__' = 全部展开，其余为单个分组名 */
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const [keyword, setKeyword] = useState('');
  const debouncedKeyword = useDebouncedValue(keyword, SEARCH_DEBOUNCE_MS);
  const [sortMode, setSortMode] = useState<LiveSortMode>('default');
  const [aliveFilter, setAliveFilter] = useState<AliveFilter>('off');
  const [cursor, setCursor] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);
  const {
    results: probeResults,
    progress: probeProgress,
    probe,
    cancel: cancelProbe,
    clear: clearProbe,
    isProbing,
    hint: probeHint,
  } = useLiveProbe();

  const [, setProbeTick] = useState(0);
  useEffect(() => {
    if (!isProbing) return;
    const timer = setInterval(() => setProbeTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [isProbing]);

  const favSet = useMemo(() => new Set(liveFavorites), [liveFavorites]);
  const recentOrder = useMemo(() => new Map(liveRecent.map((r, i) => [r.url, i] as const)), [liveRecent]);
  const normalizedKeyword = useMemo(() => normalizeForSearch(debouncedKeyword.trim()), [debouncedKeyword]);

  const matched = useMemo(() => {
    let list: LiveChannelItem[];
    if (view === 'fav') {
      list = channels.filter((c) => favSet.has(c.url));
    } else if (view === 'recent') {
      list = liveRecent
        .map((r) => channels.find((c) => c.url === r.url))
        .filter((c): c is LiveChannelItem => Boolean(c));
    } else {
      list = channels;
    }
    if (normalizedKeyword) {
      list = list.filter((c) => matchesKeyword(c, normalizedKeyword));
    }
    return sortChannels(list, sortMode, { recentOrder, probeOf: (url) => probeResults.get(url) });
  }, [channels, favSet, liveRecent, view, normalizedKeyword, sortMode, recentOrder, probeResults]);

  const filtered = useMemo(
    () =>
      aliveFilter === 'off'
        ? matched
        : matched.filter((c) => matchesAlive(probeResults.get(c.url), aliveFilter)),
    [matched, aliveFilter, probeResults]
  );

  useEffect(() => {
    onFilteredChange?.(filtered);
  }, [filtered, onFilteredChange]);

  const accordion = view === 'all' && !normalizedKeyword;

  const rows = useMemo<ListRow[]>(() => {
    if (!accordion) {
      return filtered.map((c) => ({ kind: 'channel' as const, key: c.url, channel: c }));
    }
    const byGroup = new Map<string, LiveChannelItem[]>();
    for (const c of filtered) {
      const k = c.group || '';
      const bucket = byGroup.get(k);
      if (bucket) bucket.push(c);
      else byGroup.set(k, [c]);
    }
    const order = groups.filter((g) => byGroup.has(g));
    if (byGroup.has('')) order.push('');
    for (const k of byGroup.keys()) if (!order.includes(k)) order.push(k);

    const out: ListRow[] = [];
    for (const g of order) {
      const list = byGroup.get(g) ?? [];
      const isExpanded = expandedGroup === '__all__' || expandedGroup === g;
      out.push({
        kind: 'group',
        key: `g:${g || '__ungrouped__'}`,
        group: g,
        label: g || '未分组',
        count: list.length,
        expanded: isExpanded,
      });
      if (isExpanded) {
        for (const c of list) out.push({ kind: 'channel', key: c.url, channel: c });
      }
    }
    return out;
  }, [accordion, filtered, groups, expandedGroup]);

  const aliveCounts = useMemo(() => {
    let ok = 0;
    let green = 0;
    for (const c of matched) {
      const p = probeResults.get(c.url);
      if (!p?.ok) continue;
      ok++;
      if (matchesAlive(p, 'green')) green++;
    }
    return { ok, green };
  }, [matched, probeResults]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => listRef.current,
    estimateSize: (i) => {
      const row = rows[i];
      if (!row) return 47;
      return row.kind === 'group' ? 44 : row.channel.group ? 51 : 47;
    },
    overscan: 10,
    getItemKey: (i) => rows[i]?.key ?? i,
  });

  const expandedRef = useRef(expandedGroup);
  expandedRef.current = expandedGroup;

  const pendingScroll = useRef<{ kind: 'group'; group: string } | { kind: 'channel'; url: string } | null>(null);

  const toggleGroup = useCallback((g: string) => {
    const willExpand = expandedRef.current !== g;
    setExpandedGroup(willExpand ? g : null);
    pendingScroll.current = willExpand ? { kind: 'group', group: g } : null;
  }, []);

  useEffect(() => {
    setCursor(-1);
    pendingScroll.current = null;
    virtualizer.scrollToOffset(0);
  }, [view, sortMode, debouncedKeyword, aliveFilter, virtualizer]);

  const channelsRef = useRef(channels);
  channelsRef.current = channels;
  useEffect(() => {
    setCursor(-1);
    if (!currentUrl) return;
    const target = channelsRef.current.find((c) => c.url === currentUrl);
    if (target && expandedRef.current !== '__all__') setExpandedGroup(target.group || '');
    pendingScroll.current = { kind: 'channel', url: currentUrl };
  }, [currentUrl]);

  useEffect(() => {
    const pending = pendingScroll.current;
    if (!pending) return;
    const idx = rows.findIndex((r) =>
      pending.kind === 'group'
        ? r.kind === 'group' && r.group === pending.group
        : r.kind === 'channel' && r.channel.url === pending.url
    );
    if (idx < 0) return;
    pendingScroll.current = null;
    virtualizer.scrollToIndex(idx, { align: pending.kind === 'group' ? 'start' : 'center' });
  }, [rows, virtualizer, currentUrl]);

  const scrollToRow = useCallback(
    (index: number) => {
      if (index >= 0) virtualizer.scrollToIndex(index, { align: 'auto' });
    },
    [virtualizer]
  );

  const locateCurrent = () => {
    if (!currentUrl) return;
    const target = channels.find((c) => c.url === currentUrl);
    if (target && accordion && expandedGroup !== '__all__') {
      setExpandedGroup(target.group || '');
    }
    const idx = rows.findIndex((r) => r.kind === 'channel' && r.channel.url === currentUrl);
    if (idx >= 0) {
      virtualizer.scrollToIndex(idx, { align: 'center' });
    } else {
      pendingScroll.current = { kind: 'channel', url: currentUrl };
    }
  };

  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (rows.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const base = cursor === -1 ? (delta === 1 ? -1 : 0) : cursor;
      const next = Math.min(Math.max(base + delta, 0), rows.length - 1);
      setCursor(next);
      scrollToRow(next);
      if ((e.target as HTMLElement).closest('button')) listRef.current?.focus();
      return;
    }
    if (e.key === 'Enter' && cursor >= 0 && cursor < rows.length) {
      if ((e.target as HTMLElement).closest('button')) return;
      const row = rows[cursor];
      if (!row) return;
      e.preventDefault();
      if (row.kind === 'group') toggleGroup(row.group);
      else onSelect(row.channel);
    }
  };

  const removeRecent = useCallback((url: string) => {
    useAppStore.getState().removeLiveRecent(url);
  }, []);

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* 视图 tab + 快捷定位 */}
      <div className="flex items-center gap-1 px-3 pt-2.5 pb-2 border-b border-line shrink-0">
        {(
          [
            ['all', `全部${channels.length ? ` ${channels.length}` : ''}`],
            ['fav', `收藏${liveFavorites.length ? ` ${liveFavorites.length}` : ''}`],
            ['recent', '最近'],
          ] as [View, string][]
        ).map(([v, label]) => (
          <button
            key={v}
            type="button"
            className={cn(
              'px-2.5 py-1 rounded-md text-xs transition-colors',
              view === v ? 'bg-accent/15 text-accent font-medium' : 'text-muted hover:text-content hover:bg-hover'
            )}
            onClick={() => setView(v)}
          >
            {label}
          </button>
        ))}

        <div className="ml-auto flex items-center gap-0.5">
          {accordion && groups.length > 0 && (
            <button
              type="button"
              className="px-1.5 py-1 rounded text-[11px] text-faint hover:text-content hover:bg-hover transition-colors"
              onClick={() => setExpandedGroup((v) => (v === '__all__' ? null : '__all__'))}
              title={expandedGroup === '__all__' ? '折叠全部分组' : '展开全部分组'}
            >
              {expandedGroup === '__all__' ? '收起' : '展开'}
            </button>
          )}
          {currentUrl && (
            <button
              type="button"
              className="px-1.5 py-1 rounded text-[11px] text-accent hover:bg-accent/10 transition-colors"
              onClick={locateCurrent}
              title="滚动定位到正在播放的频道"
            >
              定位
            </button>
          )}
        </div>
      </div>

      {/* 搜索（带清空按钮）+ 排序 */}
      <div className="px-3 py-2 shrink-0 flex items-center gap-1.5">
        <div className="relative flex-1 min-w-0">
          <input
            className="input w-full !py-1.5 !pr-7 text-xs"
            placeholder="搜索频道 / tvg-id / 分组…"
            value={keyword}
            maxLength={60}
            onChange={(e) => setKeyword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' && rows.length > 0) {
                e.preventDefault();
                const first = rows.findIndex((r) => r.kind === 'channel');
                const target = first >= 0 ? first : 0;
                setCursor(target);
                scrollToRow(target);
                listRef.current?.focus();
              }
            }}
          />
          {keyword && (
            <button
              type="button"
              aria-label="清空频道搜索"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded-full text-faint hover:text-content hover:bg-hover transition-colors"
              onClick={() => setKeyword('')}
            >
              <Icon name="close" className="w-3 h-3" />
            </button>
          )}
        </div>
        <Dropdown
          className="shrink-0 [&>button]:!py-1.5 [&>button]:!px-2 [&>button]:text-xs"
          value={sortMode}
          ariaLabel="排序方式"
          onChange={(v) => setSortMode(v as LiveSortMode)}
          options={[
            { value: 'default', label: '默认' },
            { value: 'name', label: '名称' },
            { value: 'group', label: '分组' },
            { value: 'probe', label: '可用优先' },
            { value: 'recent', label: '最近看' },
          ]}
        />
      </div>

      {/* 测活 + 实时可用性筛选（测活进行中也支持边测边筛） */}
      <div className="flex items-center gap-1.5 px-3 pb-2 shrink-0 flex-wrap">
        <button
          type="button"
          className="btn-ghost btn-sm"
          disabled={isProbing || filtered.length === 0}
          onClick={() => void probe(filtered)}
          title="探测当前列表频道是否可播（分片级校验，结果 6 小时内有效）"
        >
          测活
        </button>
        {isProbing ? (
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={cancelProbe}
            title="中止本次测活，已完成的结果会保留"
          >
            取消
          </button>
        ) : (
          probeResults.size > 0 && (
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => {
                clearProbe();
                setAliveFilter('off');
              }}
              title="清除全部测活结果，并取消可用性筛选"
            >
              清除
            </button>
          )
        )}
        {probeResults.size > 0 && (
          <>
            <button
              type="button"
              className={cn(
                'shrink-0 px-2 py-0.5 rounded-full text-[10px] whitespace-nowrap transition-colors border',
                aliveFilter === 'green'
                  ? 'bg-accent text-on-accent border-accent font-medium'
                  : 'bg-chip text-muted border-line hover:text-content hover:bg-hover'
              )}
              onClick={() => setAliveFilter((v) => (v === 'green' ? 'off' : 'green'))}
              title="只看分片级验证通过的频道"
            >
              绿点 {aliveCounts.green}
            </button>
            <button
              type="button"
              className={cn(
                'shrink-0 px-2 py-0.5 rounded-full text-[10px] whitespace-nowrap transition-colors border',
                aliveFilter === 'ok'
                  ? 'bg-accent text-on-accent border-accent font-medium'
                  : 'bg-chip text-muted border-line hover:text-content hover:bg-hover'
              )}
              onClick={() => setAliveFilter((v) => (v === 'ok' ? 'off' : 'ok'))}
              title="看所有验证通过（含直链/清单级弱验证）的频道"
            >
              可播 {aliveCounts.ok}
            </button>
          </>
        )}
        {isProbing && probeProgress && (
          <span className="text-[10px] text-faint whitespace-nowrap w-full tabular-nums">
            探测中 {formatProbeProgress(probeProgress)}
          </span>
        )}
        {probeHint && <span className="text-[10px] text-faint w-full">{probeHint}</span>}
      </div>

      {/* 虚拟频道列表 */}
      <div
        ref={listRef}
        data-channel-list
        tabIndex={0}
        onKeyDown={onListKeyDown}
        className="flex-1 min-h-0 overflow-y-auto scrollbar-thin px-2 pb-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
      >
        {filtered.length === 0 ? (
          channels.length === 0 && view === 'all' ? (
            <EmptyState
              icon="tv"
              className="my-4"
              title="还没有可用的直播频道"
              description="添加 M3U 直播源或通过数据源订阅一键导入"
              action={
                <>
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    onClick={() => openSettings({ primary: 'sources', secondary: 'live', autoAdd: true })}
                  >
                    添加直播源
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => openSettings({ primary: 'sources', secondary: 'subs' })}
                  >
                    数据源订阅
                  </button>
                </>
              }
            />
          ) : (
            <EmptyState
              variant="plain"
              className="!py-10"
              title={
                view === 'fav'
                  ? '暂无收藏频道，点击频道右侧星标即可收藏'
                  : view === 'recent'
                    ? '暂无观看记录'
                    : aliveFilter !== 'off' && probeResults.size > 0
                      ? '没有匹配该可用性的频道，可放宽或清除筛选'
                      : '没有匹配的频道'
              }
            />
          )
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((vi) => {
              const row = rows[vi.index];
              if (!row) return null;
              return (
                <div
                  key={vi.key}
                  data-index={vi.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vi.start}px)`,
                    paddingBottom: 4,
                  }}
                >
                  {row.kind === 'group' ? (
                    <GroupRow
                      label={row.label}
                      count={row.count}
                      expanded={row.expanded}
                      cursor={cursor === vi.index}
                      onClick={() => toggleGroup(row.group)}
                    />
                  ) : (
                    <ChannelRow
                      channel={row.channel}
                      active={row.channel.url === currentUrl}
                      cursor={cursor === vi.index}
                      isFav={favSet.has(row.channel.url)}
                      probe={probeResults.get(row.channel.url)}
                      logo={row.channel.logo}
                      imageProxyMode={imageProxyMode}
                      customProxy={customImageProxy}
                      onSelect={onSelect}
                      onRemoveRecent={view === 'recent' ? removeRecent : undefined}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 底部快捷键提示条 */}
      <div className="hidden lg:flex items-center justify-between gap-2 px-3 py-1.5 border-t border-line text-[10px] text-faint shrink-0">
        <span>↑/↓ 换台 · Backspace 返回 · ←/→ 音量 · F 全屏</span>
        <button type="button" className="text-accent hover:underline shrink-0" onClick={openShortcuts}>
          ?
        </button>
      </div>
    </div>
  );
}

function GroupRow({
  label,
  count,
  expanded,
  cursor,
  onClick,
}: {
  label: string;
  count: number;
  expanded: boolean;
  cursor: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      className={cn(
        'w-full flex items-center gap-2 px-2 py-2 rounded-md text-left transition-colors',
        expanded ? 'bg-accent/10' : 'hover:bg-hover',
        cursor && 'ring-1 ring-accent/70'
      )}
      onClick={onClick}
    >
      <svg
        className={cn('w-3.5 h-3.5 shrink-0 text-muted transition-transform', expanded && 'rotate-90')}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        aria-hidden="true"
      >
        <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
      </svg>
      <span className="flex-1 min-w-0 truncate text-xs font-medium text-content">{label}</span>
      <span className="shrink-0 text-[10px] text-faint tabular-nums">{count}</span>
    </button>
  );
}

const ChannelRow = memo(function ChannelRow({
  channel,
  active,
  cursor,
  isFav,
  probe,
  logo,
  imageProxyMode,
  customProxy,
  onSelect,
  onRemoveRecent,
}: {
  channel: LiveChannelItem;
  active: boolean;
  cursor: boolean;
  isFav: boolean;
  probe?: ProbeResult;
  logo?: string;
  imageProxyMode: 'direct' | 'proxy' | 'custom';
  customProxy: string;
  onSelect: (channel: LiveChannelItem) => void;
  onRemoveRecent?: (url: string) => void;
}) {
  const [logoFailed, setLogoFailed] = useState(false);
  useEffect(() => setLogoFailed(false), [logo]);
  const isHevc = Boolean(probe?.codec && /hvc1|hev1|hevc/i.test(probe.codec));
  const slow = isSlowSource(probe);
  const weakLevel = probe?.ok && probe.level !== 'segment';
  const amber = Boolean(probe && (weakLevel || (!probe.ok && probe.timedOut) || slow));
  const dotClass = amber ? 'bg-warning' : probe?.ok ? 'bg-success' : 'bg-danger';
  const levelText =
    probe?.level === 'segment'
      ? '分片可用'
      : probe?.level === 'head'
        ? '直链可达（未验证可播性）'
        : '播放列表可达（无分片，未验证可播）';
  const speedText =
    probe?.kbps != null && probe.level === 'segment'
      ? ` · ≈${probe.kbps >= 1000 ? `${(probe.kbps / 1000).toFixed(1)}Mbps` : `${probe.kbps}kbps`}`
      : '';
  const probeTitle = probe
    ? probe.ok
      ? slow
        ? `源限速${speedText.replace(' · ', ' ')}，缓冲跟不上，可能无法流畅播放`
        : `${levelText}${speedText}${probe.ms != null && probe.level === 'segment' ? ` · 延迟 ${probe.ms}ms` : ''}${isHevc ? ' · H.265 编码' : ''}`
      : probe.timedOut
        ? `${probe.error || '探测超时'} · 源可能只是慢，可直接试播确认`
        : probe.error || '不可用'
    : undefined;

  return (
    <div data-url={channel.url}>
      <div
        className={cn(
          'group flex items-center gap-2.5 px-2 py-2 rounded-md cursor-pointer transition-colors relative',
          active ? 'bg-accent/10' : 'hover:bg-hover',
          cursor && 'ring-1 ring-accent/70'
        )}
        onClick={() => onSelect(channel)}
      >
        <span
          className={cn(
            'absolute left-0 top-1/2 -translate-y-1/2 w-[3px] rounded-full bg-accent transition-all duration-200',
            active ? 'h-5 opacity-100' : 'h-0 opacity-0'
          )}
        />
        <div className="w-7 h-7 shrink-0 rounded bg-chip flex items-center justify-center overflow-hidden">
          {logo && !logoFailed ? (
            <SmartImage
              url={logo}
              mode={imageProxyMode}
              customProxy={customProxy}
              alt=""
              className="w-full h-full object-contain"
              onExhausted={() => setLogoFailed(true)}
            />
          ) : (
            <span className="text-[10px] text-faint">{channel.name.slice(0, 1)}</span>
          )}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            {probe && (
              <span
                className={cn('w-1.5 h-1.5 rounded-full shrink-0', dotClass)}
                title={probeTitle}
              />
            )}
            <span className={cn('text-xs truncate', active ? 'text-accent font-medium' : 'text-content')}>
              {channel.name}
            </span>
            {isHevc && (
              <span
                className="shrink-0 rounded-full bg-warning/15 px-1.5 text-[10px] font-medium text-warning"
                title="H.265 编码"
              >
                H.265
              </span>
            )}
          </div>
          {channel.group && <div className="text-[10px] text-faint truncate">{channel.group}</div>}
        </div>
        {onRemoveRecent && (
          <button
            type="button"
            className={cn(
              'shrink-0 p-1 rounded transition-colors',
              'text-faint/60 opacity-60 lg:opacity-0 lg:group-hover:opacity-100 hover:text-danger'
            )}
            aria-label="删除该观看记录"
            title="删除该观看记录"
            onClick={(e) => {
              e.stopPropagation();
              onRemoveRecent(channel.url);
            }}
          >
            <Icon name="close" className="w-3.5 h-3.5" />
          </button>
        )}
        <button
          type="button"
          className={cn(
            'shrink-0 p-1 rounded transition-transform active:scale-125',
            isFav
              ? 'text-warning'
              : 'text-faint/60 opacity-60 lg:opacity-0 lg:group-hover:opacity-100 hover:text-warning'
          )}
          aria-label={isFav ? '取消收藏' : '收藏'}
          title={isFav ? '取消收藏' : '收藏'}
          onClick={(e) => {
            e.stopPropagation();
            useAppStore.getState().toggleLiveFavorite(channel.url);
          }}
        >
          <svg className="w-3.5 h-3.5" fill={isFav ? 'currentColor' : 'none'} stroke="currentColor" viewBox="0 0 24 24">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.783-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
            />
          </svg>
        </button>
      </div>
    </div>
  );
});
