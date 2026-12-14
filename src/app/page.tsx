'use client';

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Header } from '@/components/header';
import { ContinueWatchingBar } from '@/components/continue-watching';
import { RecommendSection } from '@/components/douban-section';
import { DetailModal } from '@/components/detail-modal';
import { AggregatedCard, aggregateResults, type AggregatedGroup } from '@/components/video-card';
import { Dropdown } from '@/components/dropdown';
import { useAppStore, resolveSource, isInDisabledSubscription, isSourceDisabled } from '@/lib/store';
import { openSettings } from '@/lib/ui-shell';
import { qualityKey } from '@/lib/quality';
import { api } from '@/lib/client-api';
import type { SearchResultItem, SourceSearchOutcome } from '@/lib/types';
import { SearchHistoryDropdown, useSearchHistory } from '@/components/search-history';
import { cn, formatDisableTtl, validateSourceUrl } from '@/lib/utils';
import { useToast } from '@/components/toast';
import { EmptyState } from '@/components/states';
import { Icon } from '@/components/icon';
import { SiteFooter } from '@/components/site-footer';

const RESULT_PAGE_SIZE = 60;

type ResultSort = 'relevance' | 'sources' | 'quality' | 'year';

export default function HomePage() {
  return (
    <Suspense>
      <HomeContent />
    </Suspense>
  );
}

function HomeContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { toast } = useToast();
  const urlQuery = searchParams.get('s') || '';

  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const yellowFilter = useAppStore((s) => s.yellowFilter);
  const sourceHealth = useAppStore((s) => s.sourceHealth);
  const subscriptions = useAppStore((s) => s.subscriptions);

  const [input, setInput] = useState(urlQuery);
  const [detailState, setDetailState] = useState<{
    item: SearchResultItem;
    groupItems: SearchResultItem[];
  } | null>(null);
  const [streamedOutcomes, setStreamedOutcomes] = useState<SourceSearchOutcome[]>([]);
  const [sortBy, setSortBy] = useState<ResultSort>('relevance');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [healthBannerExpanded, setHealthBannerExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // URL 驱动搜索：返回首页（urlQuery 变空）时同步清空输入框
  useEffect(() => {
    setInput(urlQuery);
    setSortBy('relevance');
    setTypeFilter('all');
    setHealthBannerExpanded(false);
  }, [urlQuery]);

  const sourceName = (key: string) =>
    customAPIs.find((a) => a.key === key)?.name ??
    envSources.find((a) => a.key === key)?.name ??
    key;

  const selectedSources = useMemo(() => {
    const seen = new Set<string>();
    return selectedKeys
      .map((key) => resolveSource({ customAPIs, envSources }, key))
      .filter((s): s is NonNullable<typeof s> => {
        if (!s || !validateSourceUrl(s.url) || seen.has(s.key)) return false;
        seen.add(s.key);
        return true;
      })
      .filter((s) => !isSourceDisabled({ sourceHealth }, s.key))
      .filter((s) => !isInDisabledSubscription({ subscriptions }, s.key));
  }, [customAPIs, envSources, selectedKeys, sourceHealth, subscriptions]);

  const disabledSources = useMemo(
    () => selectedKeys.filter((key) => isSourceDisabled({ sourceHealth }, key)),
    [selectedKeys, sourceHealth]
  );
  const offSubscriptionSources = useMemo(
    () =>
      selectedKeys.filter(
        (key) => !isSourceDisabled({ sourceHealth }, key) && isInDisabledSubscription({ subscriptions }, key)
      ),
    [selectedKeys, sourceHealth, subscriptions]
  );

  const hasAnyVodSource = customAPIs.length + envSources.length > 0;

  const searchQuery = useQuery({
    queryKey: ['search', urlQuery, selectedKeys, yellowFilter],
    queryFn: ({ signal }) => {
      setStreamedOutcomes([]);
      return api.search(urlQuery.slice(0, 100), selectedSources, yellowFilter, {
        signal,
        onSource: (outcome) => {
          setStreamedOutcomes((prev) => [...prev, outcome]);
          for (const ev of useAppStore.getState().recordSourceHealth([outcome])) {
            toast(
              ev.permanent
                ? `「${sourceName(ev.key)}」多次失败，已停止参与搜索`
                : `「${sourceName(ev.key)}」连续超时/失败，已停用 ${formatDisableTtl(ev.ttlMs ?? 0)}`,
              'warning',
              {
                action: {
                  label: '管理源',
                  onClick: () => openSettings({ primary: 'sources', secondary: 'vod' }),
                },
              }
            );
          }
        },
      });
    },
    enabled: Boolean(urlQuery) && selectedSources.length > 0,
    staleTime: 300_000,
  });

  const searchHistory = useSearchHistory(input);

  const runSearch = (q: string) => {
    const query = q.trim().slice(0, 100);
    if (!query) {
      toast('请输入搜索内容', 'info');
      inputRef.current?.focus();
      return;
    }
    if (selectedSources.length === 0) {
      toast(
        hasAnyVodSource ? '当前没有启用的点播源，请先勾选或恢复' : '尚未添加点播源，请先配置数据源',
        'warning',
        {
          action: {
            label: '去配置',
            onClick: () =>
              openSettings({
                primary: 'sources',
                secondary: hasAnyVodSource ? 'vod' : 'subs',
              }),
          },
        }
      );
      return;
    }
    router.push(`/?s=${encodeURIComponent(query)}`, { scroll: false });
    searchHistory.record(query);
  };

  const pickHistory = (text: string) => {
    setInput(text);
    searchHistory.close();
    runSearch(text);
  };

  const isSearching = Boolean(urlQuery) && searchQuery.isFetching && !searchQuery.data;
  const streamedList = useMemo(
    () => streamedOutcomes.flatMap((o) => o.list),
    [streamedOutcomes]
  );
  const list = useMemo(
    () => searchQuery.data?.list ?? (isSearching ? streamedList : []),
    [searchQuery.data, isSearching, streamedList]
  );
  const failures =
    searchQuery.data?.failures ??
    streamedOutcomes
      .filter((o) => !o.ok)
      .map((o) => ({ sourceKey: o.sourceKey, error: o.error || '请求失败', timedOut: o.timedOut }));

  const groups = useMemo(() => aggregateResults(list), [list]);

  // 动态提取分类筛选胶囊（按出现频次降序，最多显示前 10 个）
  const typeOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const g of groups) {
      if (!g.typeName) continue;
      counts.set(g.typeName, (counts.get(g.typeName) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10);
  }, [groups]);

  // 筛选 + 排序后的结果集
  const displayGroups = useMemo(() => {
    let out: AggregatedGroup[] =
      typeFilter === 'all' ? groups : groups.filter((g) => g.typeName === typeFilter);
    if (sortBy === 'relevance') return out;
    const qualityMap = useAppStore.getState().qualityMap;
    const bestQualityOf = (g: AggregatedGroup) =>
      g.items.reduce((max, it) => Math.max(max, qualityMap[qualityKey(it.sourceKey, it.vodId)]?.height ?? 0), 0);
    const yearOf = (g: AggregatedGroup) => parseInt(g.year || '0', 10) || 0;
    out = [...out];
    if (sortBy === 'sources') {
      out.sort((a, b) => b.items.length - a.items.length);
    } else if (sortBy === 'quality') {
      out.sort((a, b) => bestQualityOf(b) - bestQualityOf(a) || b.items.length - a.items.length);
    } else if (sortBy === 'year') {
      out.sort((a, b) => yearOf(b) - yearOf(a) || b.items.length - a.items.length);
    }
    return out;
  }, [groups, typeFilter, sortBy]);

  const [visibleCount, setVisibleCount] = useState(RESULT_PAGE_SIZE);
  const visibleGroups = useMemo(
    () => displayGroups.slice(0, visibleCount),
    [displayGroups, visibleCount]
  );
  useEffect(() => setVisibleCount(RESULT_PAGE_SIZE), [displayGroups]);

  const progressPercent =
    selectedSources.length > 0
      ? Math.min(100, Math.round((streamedOutcomes.length / selectedSources.length) * 100))
      : 0;

  const healthIssueCount = failures.length + disabledSources.length + offSubscriptionSources.length;

  return (
    <div className="min-h-screen flex flex-col">
      <Header />

      <main className="relative flex-1 max-w-7xl w-full mx-auto px-4 py-6">
        {!urlQuery && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-[380px] -z-10"
            style={{
              background:
                'radial-gradient(60% 60% at 50% 0%, rgba(0,184,230,0.11) 0%, rgba(0,184,230,0.03) 45%, transparent 75%)',
            }}
          />
        )}

        {/* 搜索区 */}
        <section className={cn('flex flex-col items-center', urlQuery ? 'mb-5' : 'mt-4 sm:mt-6 mb-7')}>
          {!urlQuery && (
            <header className="text-center mb-5">
              <h1 className="text-4xl sm:text-5xl font-bold brand-gradient tracking-tight">LibreTV</h1>
            </header>
          )}
          {urlQuery && <h1 className="sr-only">LibreTV 视频搜索</h1>}
          <div ref={searchHistory.containerRef} className="relative w-full max-w-2xl">
            <form
              className="w-full"
              onSubmit={(e) => {
                e.preventDefault();
                runSearch(input);
              }}
            >
              <div
                className={cn(
                  'flex items-stretch min-h-12 pl-4 border',
                  'transition-[background-color,border-color,border-radius] duration-200',
                  searchHistory.visible
                    ? 'rounded-t-xl rounded-b-none border-accent border-b-line bg-surface-raised'
                    : 'rounded-xl border-line bg-chip focus-within:border-accent focus-within:ring-1 focus-within:ring-accent/40'
                )}
              >
                <input
                  ref={inputRef}
                  data-global-search
                  className="flex-1 min-w-0 pr-2 bg-transparent text-sm text-content placeholder:text-faint focus:outline-none"
                  placeholder="输入影片名称搜索…（按 / 或 Ctrl+K 聚焦）"
                  value={input}
                  maxLength={100}
                  onChange={(e) => {
                    setInput(e.target.value);
                    searchHistory.resetActive();
                  }}
                  onFocus={searchHistory.onFocus}
                  onKeyDown={(e) => searchHistory.onKeyDown(e, pickHistory)}
                  role="combobox"
                  aria-label="搜索影片"
                  aria-expanded={searchHistory.visible}
                  aria-controls="home-search-history"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    searchHistory.visible && searchHistory.activeIndex >= 0
                      ? `home-search-history-${searchHistory.activeIndex}`
                      : undefined
                  }
                />
                {input && (
                  <button
                    type="button"
                    className="shrink-0 self-center mr-1 p-1.5 rounded-full text-faint hover:text-content hover:bg-hover transition-colors"
                    onClick={() => {
                      setInput('');
                      searchHistory.resetActive();
                      inputRef.current?.focus();
                    }}
                    aria-label="清空"
                  >
                    <Icon name="close" className="w-4 h-4" />
                  </button>
                )}
                <button
                  type="submit"
                  className={cn(
                    'btn-primary shrink-0 px-4 font-medium transition-[background-color,filter] active:brightness-90',
                    '!rounded-l-none',
                    searchHistory.visible ? '!rounded-tr-xl !rounded-br-none' : '!rounded-r-xl'
                  )}
                >
                  <Icon name="search" className="w-4 h-4" />
                  搜索
                </button>
              </div>
            </form>

            {searchHistory.visible && (
              <SearchHistoryDropdown
                id="home-search-history"
                matches={searchHistory.matches}
                activeIndex={searchHistory.activeIndex}
                onPick={pickHistory}
                onRemove={searchHistory.remove}
                onClearAll={searchHistory.clearAll}
              />
            )}
          </div>
        </section>

        {/* 零源首次配置强引导卡片（桌面端无预置源时，一屏可见、一步直达配置） */}
        {!urlQuery && selectedSources.length === 0 && (
          <section className="max-w-3xl mx-auto mb-7 rounded-xl border border-accent/35 bg-surface-raised/80 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 mb-1">
                <Icon name="link" className="w-4 h-4 text-accent shrink-0" />
                <h2 className="text-sm font-semibold text-content">
                  {hasAnyVodSource ? '当前没有启用的点播源' : '欢迎使用 LibreTV — 先添加数据源即可开始搜索'}
                </h2>
              </div>
              <p className="text-xs text-muted leading-relaxed">
                {hasAnyVodSource
                  ? '你已添加的点播源目前处于未勾选、订阅停用或异常停用状态，启用后即可参与聚合搜索。'
                  : '本应用不预置任何采集站与直播源。推荐使用「数据源订阅」一次性导入点播源与直播源，或手动添加单个 Apple CMS 采集接口。'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {hasAnyVodSource ? (
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  onClick={() => openSettings({ primary: 'sources', secondary: 'vod' })}
                >
                  管理点播源
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    onClick={() => openSettings({ primary: 'sources', secondary: 'subs' })}
                  >
                    导入数据源订阅
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => openSettings({ primary: 'sources', secondary: 'vod', autoAdd: true })}
                  >
                    手动添加点播源
                  </button>
                </>
              )}
            </div>
          </section>
        )}

        {/* 搜索结果区 */}
        {urlQuery && (
          <section aria-label="搜索结果" className="mb-10">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
              <h2 className="text-sm text-muted">
                “<span className="text-content font-medium">{urlQuery}</span>” 的搜索结果
                {isSearching ? (
                  <span className="text-faint tabular-nums">
                    （已就绪 {streamedOutcomes.length}/{selectedSources.length} 源 · 命中 {groups.length} 部）
                  </span>
                ) : (
                  searchQuery.data && (
                    <span className="text-faint tabular-nums">
                      （{displayGroups.length}
                      {displayGroups.length !== groups.length ? `/${groups.length}` : ''} 部影片 · {list.length} 条结果
                      {failures.length > 0 && `，${failures.length} 源失败`}）
                    </span>
                  )
                )}
              </h2>
              <div className="flex items-center gap-2">
                {groups.length > 1 && (
                  <Dropdown
                    ariaLabel="搜索结果排序"
                    value={sortBy}
                    onChange={(v) => setSortBy(v as ResultSort)}
                    className="[&>button]:!py-1 [&>button]:!px-2.5 [&>button]:text-xs"
                    options={[
                      { value: 'relevance', label: '默认相关' },
                      { value: 'sources', label: '来源最多' },
                      { value: 'quality', label: '画质最高' },
                      { value: 'year', label: '年份最新' },
                    ]}
                  />
                )}
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => router.push('/', { scroll: false })}
                >
                  返回发现
                </button>
              </div>
            </div>

            {/* 流式搜索平滑进度条 */}
            {isSearching && (
              <div className="h-1 w-full rounded-full bg-chip overflow-hidden mb-3">
                <div
                  className="h-full bg-accent transition-[width] duration-200"
                  style={{ width: `${Math.max(8, progressPercent)}%` }}
                />
              </div>
            )}

            {/* 动态分类筛选胶囊 */}
            {typeOptions.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5 mb-3">
                <button
                  type="button"
                  className={cn(
                    'chip',
                    typeFilter === 'all'
                      ? 'bg-accent text-on-accent font-medium'
                      : 'bg-chip text-muted hover:text-content hover:bg-hover'
                  )}
                  onClick={() => setTypeFilter('all')}
                >
                  全部分类 ({groups.length})
                </button>
                {typeOptions.map(([name, count]) => (
                  <button
                    key={name}
                    type="button"
                    className={cn(
                      'chip',
                      typeFilter === name
                        ? 'bg-accent text-on-accent font-medium'
                        : 'bg-chip text-muted hover:text-content hover:bg-hover'
                    )}
                    onClick={() => setTypeFilter((cur) => (cur === name ? 'all' : name))}
                  >
                    {name} {count}
                  </button>
                ))}
              </div>
            )}

            {/* 合并的紧凑可折叠源状态条 */}
            {healthIssueCount > 0 && (
              <div className="mb-3 rounded-lg border border-line bg-chip/70 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    className="flex items-center gap-1.5 text-muted hover:text-content transition-colors"
                    onClick={() => setHealthBannerExpanded((v) => !v)}
                    aria-expanded={healthBannerExpanded}
                  >
                    <Icon name="alert" className="w-3.5 h-3.5 text-warning shrink-0" />
                    <span>
                      {[
                        failures.length > 0 && `${failures.length} 个源本次请求失败`,
                        disabledSources.length > 0 && `${disabledSources.length} 个源已自动停用`,
                        offSubscriptionSources.length > 0 && `${offSubscriptionSources.length} 个源所属订阅已关闭`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    <Icon
                      name="chevronDown"
                      className={cn('w-3.5 h-3.5 text-faint transition-transform', healthBannerExpanded && 'rotate-180')}
                    />
                  </button>
                  <button
                    type="button"
                    className="text-accent hover:underline shrink-0"
                    onClick={() => openSettings({ primary: 'sources', secondary: 'vod' })}
                  >
                    管理 / 恢复点播源
                  </button>
                </div>

                {healthBannerExpanded && (
                  <div className="mt-2 pt-2 border-t border-line space-y-1.5 text-[11px] text-faint">
                    {failures.length > 0 && (
                      <div className="flex flex-wrap gap-x-3 gap-y-1">
                        <span className="text-muted">请求失败：</span>
                        {failures.map((f) => (
                          <span key={f.sourceKey} className={f.timedOut ? 'text-warning' : 'text-faint'}>
                            {f.timedOut ? '⏱' : '✗'} {sourceName(f.sourceKey)}
                            {f.timedOut ? ' 超时' : ''}
                          </span>
                        ))}
                      </div>
                    )}
                    {disabledSources.length > 0 && (
                      <div>
                        <span className="text-muted">异常停用：</span>
                        {disabledSources.map((key) => sourceName(key)).join('、')}
                      </div>
                    )}
                    {offSubscriptionSources.length > 0 && (
                      <div>
                        <span className="text-muted">订阅已停用：</span>
                        {offSubscriptionSources.map((key) => sourceName(key)).join('、')}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {selectedSources.length === 0 ? (
              <NoSourceGuide hasSources={hasAnyVodSource} />
            ) : displayGroups.length > 0 ? (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-start">
                  {visibleGroups.map((group) => (
                    <AggregatedCard
                      key={group.key}
                      group={group}
                      sources={selectedSources}
                      onOpen={(item, groupItems) => setDetailState({ item, groupItems })}
                    />
                  ))}
                </div>
                {displayGroups.length > visibleCount && (
                  <div className="flex justify-center mt-4">
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => setVisibleCount((v) => v + RESULT_PAGE_SIZE)}
                    >
                      加载更多（还有 {displayGroups.length - visibleCount} 部）
                    </button>
                  </div>
                )}
              </>
            ) : isSearching ? (
              <ResultsSkeleton />
            ) : (
              <EmptyState
                icon="search"
                title={typeFilter !== 'all' ? `「${typeFilter}」分类下暂无匹配结果` : '没有找到匹配的结果'}
                description={typeFilter !== 'all' ? '可切换回全部分类查看' : '请尝试更换关键词或检查已启用的点播源'}
                action={
                  typeFilter !== 'all' ? (
                    <button type="button" className="btn-ghost btn-sm" onClick={() => setTypeFilter('all')}>
                      显示全部分类
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => openSettings({ primary: 'sources', secondary: 'vod' })}
                    >
                      管理点播源
                    </button>
                  )
                }
                className="!py-16"
              />
            )}
          </section>
        )}

        {/* 首页：继续观看 + 推荐内容（无搜索词时展示） */}
        {!urlQuery && (
          <>
            <ContinueWatchingBar />
            <RecommendSection
              onPick={(title) => {
                setInput(title);
                runSearch(title);
              }}
            />
          </>
        )}
      </main>

      <SiteFooter />

      <DetailModal
        item={detailState?.item ?? null}
        groupItems={detailState?.groupItems}
        sources={selectedSources}
        onClose={() => setDetailState(null)}
      />
    </div>
  );
}

function ResultsSkeleton() {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="card flex h-36 overflow-hidden">
          <div className="w-[105px] sm:w-[116px] shrink-0 bg-chip animate-pulse" />
          <div className="flex-1 p-2.5 space-y-2">
            <div className="h-4 w-3/4 rounded bg-chip animate-pulse" />
            <div className="h-3 w-1/2 rounded bg-chip animate-pulse" />
            <div className="h-3 w-full rounded bg-chip animate-pulse" />
          </div>
        </div>
      ))}
    </div>
  );
}

function NoSourceGuide({ hasSources = false }: { hasSources?: boolean }) {
  return (
    <div className="border border-dashed border-line rounded-xl p-10 text-center max-w-lg mx-auto">
      <h3 className="text-content font-medium mb-2">{hasSources ? '尚未启用可用点播源' : '先添加一个点播源'}</h3>
      <p className="text-sm text-muted leading-relaxed mb-4">
        {hasSources
          ? '请在设置中勾选或恢复要参与搜索的点播源，然后重新搜索。'
          : 'LibreTV 不内置任何采集站。你可以导入远程数据源订阅，或手动添加一个 Apple CMS 采集站 API。'}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {hasSources ? (
          <button
            type="button"
            className="btn-primary btn-sm"
            onClick={() => openSettings({ primary: 'sources', secondary: 'vod' })}
          >
            打开点播源设置
          </button>
        ) : (
          <>
            <button
              type="button"
              className="btn-primary btn-sm"
              onClick={() => openSettings({ primary: 'sources', secondary: 'subs' })}
            >
              导入数据源订阅
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => openSettings({ primary: 'sources', secondary: 'vod', autoAdd: true })}
            >
              手动添加点播源
            </button>
          </>
        )}
      </div>
    </div>
  );
}
