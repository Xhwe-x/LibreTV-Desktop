'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { openSettings } from '@/lib/ui-shell';
import { cn } from '@/lib/utils';
import type { DoubanItem } from '@/lib/types';
import {
  MOVIE_TAGS,
  TV_TAGS,
  normalizeDoubanCategories,
  type DoubanCategory,
} from '@/lib/douban-categories';
import { mergeRecommendationPages, nextRecommendationOffset, RECOMMEND_PAGE_SIZE } from '@/lib/recommendation-pages';
import { DoubanCard } from './video-card';
import { ErrorState } from './states';
import { Icon } from './icon';

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const SOURCE_TABS: { id: 'hot-list' | 'douban' | 'bangumi'; label: string }[] = [
  { id: 'hot-list', label: '影视榜单' },
  { id: 'douban', label: '豆瓣热门' },
  { id: 'bangumi', label: '新番放送' },
];

/** 当天星期几（1=周一 … 7=周日） */
function todayWeekday(): number {
  const day = new Date().getDay();
  return day === 0 ? 7 : day;
}

/**
 * 首页推荐区：
 * 顶部直接提供「影视榜单 / 豆瓣热门 / 新番放送」三源快速切换，并与设置项双向同步，
 * 无需进入设置三级菜单切换。
 */
export function RecommendSection({ onPick }: { onPick: (title: string) => void }) {
  const doubanEnabled = useAppStore((s) => s.doubanEnabled);
  const recommendSource = useAppStore((s) => s.recommendSource);
  const updateSettings = useAppStore((s) => s.updateSettings);

  if (!doubanEnabled) return null;

  return (
    <section aria-label="首页推荐">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div
          role="tablist"
          aria-label="推荐数据源"
          className="inline-flex bg-chip rounded-lg p-0.5 border border-line/60"
        >
          {SOURCE_TABS.map((tab) => {
            const active = recommendSource === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={cn(
                  'px-3 py-1 rounded-md text-xs font-medium transition-colors',
                  active
                    ? 'bg-surface-raised text-accent shadow-sm'
                    : 'text-muted hover:text-content'
                )}
                onClick={() => updateSettings({ recommendSource: tab.id })}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          className="btn-ghost btn-sm text-faint hover:text-content"
          onClick={() => openSettings({ primary: 'prefs', secondary: 'home' })}
          title="配置自定义豆瓣栏目或关闭首页推荐"
        >
          <Icon name="gear" className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">推荐设置</span>
        </button>
      </div>

      {recommendSource === 'bangumi' ? (
        <BangumiView onPick={onPick} />
      ) : recommendSource === 'hot-list' ? (
        <HotListView onPick={onPick} />
      ) : (
        <DoubanView onPick={onPick} />
      )}
    </section>
  );
}

/** 豆瓣推荐：影视切换 + 标签筛选；设置里配置了自定义栏目时按栏目切换 */
function DoubanView({ onPick }: { onPick: (title: string) => void }) {
  const rawCategories = useAppStore((s) => s.doubanCategories);
  const categories = useMemo(() => normalizeDoubanCategories(rawCategories), [rawCategories]);
  const custom = categories.length > 0;
  const first = categories[0];
  const [activeId, setActiveId] = useState<string | null>(first?.id ?? null);
  const [type, setType] = useState<'movie' | 'tv'>(first?.type ?? 'movie');
  const [tag, setTag] = useState(first?.tag ?? '热门');
  const loadMoreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!custom) {
      if (activeId !== null) setActiveId(null);
      return;
    }
    if (!categories.some((c) => c.id === activeId)) {
      const next = categories[0];
      setActiveId(next.id);
      setType(next.type);
      setTag(next.tag);
    }
  }, [custom, categories, activeId]);

  const query = useInfiniteQuery({
    queryKey: ['douban-scroll', type, tag, RECOMMEND_PAGE_SIZE],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => api.douban(type, tag, pageParam, RECOMMEND_PAGE_SIZE, signal),
    getNextPageParam: (last, pages, offset) => nextRecommendationOffset(last, pages, offset),
    retry: false,
  });

  const tags = type === 'movie' ? MOVIE_TAGS : TV_TAGS;
  const items = useMemo(() => mergeRecommendationPages(query.data?.pages ?? []), [query.data]);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetching || isFetchNextPageError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage({ cancelRefetch: false });
      },
      { rootMargin: '600px 0px' }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, type, tag]);

  const switchType = (t: 'movie' | 'tv') => {
    if (t === type) return;
    setType(t);
    setTag('热门');
  };

  const selectCategory = (c: DoubanCategory) => {
    if (c.id === activeId) return;
    setActiveId(c.id);
    setType(c.type);
    setTag(c.tag);
  };

  return (
    <div>
      {!custom && (
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <div className="flex bg-chip rounded-lg p-0.5">
            <TypeButton active={type === 'movie'} onClick={() => switchType('movie')}>
              电影
            </TypeButton>
            <TypeButton active={type === 'tv'} onClick={() => switchType('tv')}>
              剧集
            </TypeButton>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {tags.map((t) => (
              <ChipButton key={t} active={t === tag} onClick={() => setTag(t)}>
                {t}
              </ChipButton>
            ))}
          </div>
        </div>
      )}

      {custom && (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {categories.map((c) => (
            <ChipButton key={c.id} active={c.id === activeId} onClick={() => selectCategory(c)}>
              {c.name}
            </ChipButton>
          ))}
        </div>
      )}

      {query.isError && items.length === 0 ? (
        <ErrorState message="豆瓣推荐加载失败，请稍后重试" onRetry={() => void query.refetch()} />
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : items.length === 0 ? (
        <p className="text-center text-sm text-faint py-8">该分类暂无推荐内容</p>
      ) : (
        <div
          data-recommendation-grid
          className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-3"
        >
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
      {items.length > 0 && (
        <div ref={loadMoreRef} data-recommendation-more className="text-center text-sm text-muted py-6">
          {query.isFetchingNextPage ? (
            <p role="status">正在加载更多推荐...</p>
          ) : query.isFetchNextPageError ? (
            <div role="status">
              <p>加载更多失败，已加载内容仍可浏览</p>
              <button
                type="button"
                className="btn-ghost btn-sm mt-2"
                onClick={() => void query.fetchNextPage({ cancelRefetch: false })}
              >
                重试加载更多
              </button>
            </div>
          ) : query.hasNextPage ? (
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => void query.fetchNextPage({ cancelRefetch: false })}
            >
              加载更多
            </button>
          ) : (
            <p role="status" className="text-xs text-faint">
              已显示全部 {items.length} 部推荐
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** Bangumi 每日放送：默认定位今天对应星期，支持查看全部与失败重试 */
function BangumiView({ onPick }: { onPick: (title: string) => void }) {
  const today = useMemo(() => todayWeekday(), []);
  const [weekday, setWeekday] = useState<number | 'all'>(today);

  const query = useQuery({
    queryKey: ['bangumi-calendar'],
    queryFn: ({ signal }) => api.bangumiCalendar(signal),
  });

  let items: DoubanItem[] = [];
  if (query.data) {
    items =
      weekday === 'all'
        ? query.data.days.flatMap((d) => d.items)
        : (query.data.days.find((d) => d.weekday === weekday)?.items ?? []);
  }

  return (
    <div>
      <div className="flex flex-wrap gap-1.5 mb-4">
        <ChipButton active={weekday === 'all'} onClick={() => setWeekday('all')}>
          全部
        </ChipButton>
        {WEEKDAYS.map((name, i) => {
          const dayNum = i + 1;
          const isToday = dayNum === today;
          return (
            <ChipButton key={name} active={weekday === dayNum} onClick={() => setWeekday(dayNum)}>
              {name}
              {isToday && <span className="ml-0.5 opacity-80">·今</span>}
            </ChipButton>
          );
        })}
      </div>

      {query.isError ? (
        <ErrorState message="新番放送表加载失败，请重试或切换其他推荐源" onRetry={() => void query.refetch()} />
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : items.length === 0 ? (
        <p className="text-center text-sm text-faint py-8">当日暂无放送数据</p>
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-3">
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </div>
  );
}

const HOT_LISTS = [
  { id: 'douban_movie_weekly', label: '电影周榜' },
  { id: 'douban_tv_chinese', label: '国产剧周榜' },
  { id: 'douban_tv_global', label: '海外剧周榜' },
  { id: 'douban_show_chinese', label: '国内综艺' },
  { id: 'douban_show_global', label: '海外综艺' },
  { id: 'baidu_teleplay', label: '百度热播剧' },
];

/** 影视热榜（60s API）：豆瓣五个周榜 + 百度热播剧，支持失败重试 */
function HotListView({ onPick }: { onPick: (title: string) => void }) {
  const [listId, setListId] = useState(HOT_LISTS[0].id);

  const query = useQuery({
    queryKey: ['hot-list', listId],
    queryFn: ({ signal }) => api.hotList(listId, signal),
  });

  const items = query.data?.items ?? [];

  return (
    <div>
      <div className="flex flex-wrap gap-1.5 mb-4">
        {HOT_LISTS.map((l) => (
          <ChipButton key={l.id} active={listId === l.id} onClick={() => setListId(l.id)}>
            {l.label}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <ErrorState message="影视榜单加载失败，请重试或切换其他推荐源" onRetry={() => void query.refetch()} />
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : items.length === 0 ? (
        <p className="text-center text-sm text-faint py-8">该榜单暂无数据</p>
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-3">
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </div>
  );
}

function GridSkeleton() {
  return (
    <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-3">
      {Array.from({ length: 14 }).map((_, i) => (
        <div key={i}>
          <div className="aspect-[2/3] rounded-lg bg-chip animate-pulse" />
          <div className="h-3 mt-2 rounded bg-chip animate-pulse" />
          <div className="h-2.5 mt-1 w-2/3 rounded bg-chip animate-pulse" />
        </div>
      ))}
    </div>
  );
}

function ChipButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      className={cn(
        'px-2.5 py-1 rounded-full text-xs transition-colors',
        active ? 'bg-accent text-on-accent font-medium' : 'bg-chip text-muted hover:text-content hover:bg-hover'
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function TypeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      className={cn(
        'px-3 py-1 rounded-md text-xs font-medium transition-colors',
        active ? 'bg-accent text-on-accent' : 'text-muted hover:text-content'
      )}
      onClick={onClick}
      aria-pressed={active}
    >
      {children}
    </button>
  );
}
