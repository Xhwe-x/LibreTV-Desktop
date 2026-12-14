'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import { api } from '@/lib/client-api';
import { copyToClipboard } from '@/lib/clipboard';
import { Header } from '@/components/header';
import type { LiveStreamInfo } from '@/components/live-player';
const LivePlayer = dynamic(() => import('@/components/live-player').then((m) => m.LivePlayer), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center bg-black">
      <Spinner size="lg" tone="onDark" />
    </div>
  ),
});
import { LiveChannelList, type LiveChannelItem } from '@/components/live-channel-list';
import { LiveEpgPanel } from '@/components/live-epg-panel';
import { Spinner } from '@/components/states';
import { Icon } from '@/components/icon';
import { useAuth } from '@/components/auth';
import { allLiveSources, useAppStore } from '@/lib/store';
import {
  hasTauriBridge,
  isModalDialogOpen,
  openSettings,
  setDesktopCompactMode,
  toggleDesktopCompact,
  useUiShell,
} from '@/lib/ui-shell';
import { cn } from '@/lib/utils';
import { SmartImage } from '@/components/smart-image';

const LIVE_THEATER_KEY = 'libretv-live-theater';

export default function LivePage() {
  return (
    <Suspense>
      <LiveContent />
    </Suspense>
  );
}

function LiveContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const liveSelectedUrls = useAppStore((s) => s.liveSelectedUrls);
  const liveEnvSources = useAppStore((s) => s.liveEnvSources);
  const liveSubscriptions = useAppStore((s) => s.liveSubscriptions);
  const liveFavorites = useAppStore((s) => s.liveFavorites);
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const volumeBoost = useAppStore((s) => s.volumeBoost);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const { verified, desktop } = useAuth();
  const desktopCompact = useUiShell((s) => s.desktopCompact);

  const [copied, setCopied] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [theater, setTheater] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);
  const [streamInfo, setStreamInfo] = useState<LiveStreamInfo | null>(null);
  const [canCompact, setCanCompact] = useState(false);
  const [hasPrevChannel, setHasPrevChannel] = useState(false);
  const [prevChannelName, setPrevChannelName] = useState('');

  const filteredRef = useRef<LiveChannelItem[]>([]);
  const currentChannelRef = useRef<LiveChannelItem | undefined>(undefined);
  const lastChannelRef = useRef<LiveChannelItem | null>(null);

  useEffect(() => {
    setCanCompact(desktop || hasTauriBridge());
    try {
      setTheater(localStorage.getItem(LIVE_THEATER_KEY) === '1');
    } catch {
      /* 忽略 */
    }
  }, [desktop]);

  const toggleTheater = useCallback(() => {
    setTheater((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LIVE_THEATER_KEY, next ? '1' : '0');
      } catch {
        /* 忽略 */
      }
      return next;
    });
  }, []);

  const sources = useMemo(() => {
    const selected = new Set(liveSelectedUrls);
    return allLiveSources({ liveEnvSources, liveSubscriptions }).filter((s) => selected.has(s.url));
  }, [liveSelectedUrls, liveEnvSources, liveSubscriptions]);

  const playlistsQuery = useQuery({
    queryKey: ['livePlaylists', sources.map((s) => s.url).join('|')],
    queryFn: async () => {
      const results = await Promise.allSettled(sources.map((s) => api.livePlaylist(s.url)));
      return sources.map((source, i) => ({ source, result: results[i] }));
    },
    enabled: verified && sources.length > 0,
    staleTime: 10 * 60_000,
  });

  const { channels, groups, failedCount } = useMemo(() => {
    const list: LiveChannelItem[] = [];
    const seen = new Set<string>();
    let failed = 0;
    for (const { source, result } of playlistsQuery.data ?? []) {
      if (result.status !== 'fulfilled') {
        failed++;
        continue;
      }
      for (const c of result.value.channels) {
        if (seen.has(c.url)) continue;
        seen.add(c.url);
        list.push({ ...c, epg: source.epg, sourceUrl: source.url });
      }
    }
    const sortedGroups = [...new Set(list.map((c) => c.group).filter((g): g is string => Boolean(g)))].sort(
      (a, b) => a.localeCompare(b, 'zh')
    );
    return { channels: list, groups: sortedGroups, failedCount: failed };
  }, [playlistsQuery.data]);

  const currentUrl = searchParams.get('url') || '';
  const currentChannel = useMemo(() => {
    const found = channels.find((c) => c.url === currentUrl);
    if (found) return found;
    if (!currentUrl) return undefined;
    return {
      id: searchParams.get('tvgId') || currentUrl,
      url: currentUrl,
      name: searchParams.get('name') || '未知频道',
      group: searchParams.get('group') || undefined,
      tvgId: searchParams.get('tvgId') || undefined,
      epg: searchParams.get('epg') || undefined,
    } as LiveChannelItem;
  }, [channels, currentUrl, searchParams]);

  useEffect(() => {
    setLogoFailed(false);
    setStreamInfo(null);
  }, [currentChannel?.url]);
  useEffect(() => {
    currentChannelRef.current = currentChannel;
  }, [currentChannel]);

  const selectChannel = useCallback(
    (c: LiveChannelItem) => {
      const cur = currentChannelRef.current;
      if (cur && cur.url !== c.url) {
        lastChannelRef.current = cur;
        setHasPrevChannel(true);
        setPrevChannelName(cur.name);
      }
      const sp = new URLSearchParams({ url: c.url, name: c.name });
      if (c.group) sp.set('group', c.group);
      if (c.tvgId) sp.set('tvgId', c.tvgId);
      if (c.epg) sp.set('epg', c.epg);
      router.replace(`/live?${sp.toString()}`, { scroll: false });
      useAppStore.getState().addLiveRecent({
        url: c.url,
        name: c.name,
        logo: c.logo,
        group: c.group,
        tvgId: c.tvgId,
        epg: c.epg,
        sourceUrl: c.sourceUrl,
      });
    },
    [router]
  );

  const handleFilteredChange = useCallback((list: LiveChannelItem[]) => {
    filteredRef.current = list;
  }, []);

  const switchChannelByOffset = useCallback(
    (delta: 1 | -1) => {
      const list = filteredRef.current;
      if (list.length === 0) return;
      const nowUrl = new URLSearchParams(window.location.search).get('url') || '';
      const idx = list.findIndex((c) => c.url === nowUrl);
      const next =
        idx === -1 ? (delta === 1 ? 0 : list.length - 1) : (idx + delta + list.length) % list.length;
      selectChannel(list[next]);
    },
    [selectChannel]
  );

  const goPrevChannel = useCallback(() => switchChannelByOffset(-1), [switchChannelByOffset]);
  const goNextChannel = useCallback(() => switchChannelByOffset(1), [switchChannelByOffset]);

  const backToPrevChannel = useCallback(() => {
    const prev = lastChannelRef.current;
    if (!prev) return;
    lastChannelRef.current = null;
    setHasPrevChannel(false);
    setPrevChannelName('');
    selectChannel(prev);
  }, [selectChannel]);

  // 全局键盘：↑↓ 换台、Backspace 回上一台、T 折叠频道栏（严格模态隔离）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isModalDialogOpen()) return;
      if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable) return;
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (target.closest('[data-channel-list]')) return;
      }
      if (e.key === 't' || e.key === 'T') {
        if (target?.closest('button')) return;
        e.preventDefault();
        toggleTheater();
        return;
      }
      const isChannelKey = e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Backspace';
      if (!isChannelKey) return;
      e.preventDefault();
      if (e.key === 'Backspace') backToPrevChannel();
      else switchChannelByOffset(e.key === 'ArrowDown' ? 1 : -1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [switchChannelByOffset, backToPrevChannel, toggleTheater]);

  const handleSelect = useCallback(
    (c: LiveChannelItem) => {
      selectChannel(c);
      setListOpen(false);
    },
    [selectChannel]
  );

  if (!verified) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <div className="flex-1 flex items-center justify-center">
          <p className="text-faint text-sm">等待访问验证...</p>
        </div>
      </div>
    );
  }

  const logo = currentChannel?.logo;
  const isFavorite = currentChannel ? liveFavorites.includes(currentChannel.url) : false;
  const hasAnyLiveConfigured = liveEnvSources.length + liveSubscriptions.length > 0;

  return (
    <div className="min-h-screen flex flex-col">
      {!desktopCompact && <Header showSearch />}

      <main className={cn('flex-1 max-w-7xl w-full mx-auto', desktopCompact ? 'p-0' : 'px-4 py-4')}>
        <div
          className={cn(
            'grid gap-4',
            desktopCompact || theater ? 'grid-cols-1' : 'grid-cols-1 lg:grid-cols-[1fr_320px]'
          )}
        >
          {/* 主栏：播放器 + 频道信息条 + 节目单 */}
          <div className="min-w-0">
            <div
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
                    {currentChannel?.name || '直播'}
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
                <LivePlayer
                  url={currentUrl}
                  title={currentChannel?.name || '直播'}
                  onPrevChannel={goPrevChannel}
                  onNextChannel={goNextChannel}
                  volumeBoost={volumeBoost}
                  onStreamInfo={setStreamInfo}
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center gap-3 bg-black px-6 text-center">
                  <span className="live-dot" />
                  <p className="text-white/75 text-sm max-w-md leading-relaxed">
                    {sources.length === 0
                      ? hasAnyLiveConfigured
                        ? '所有直播源均已停用，请在设置中勾选启用'
                        : '尚未配置直播源（M3U 订阅）'
                      : playlistsQuery.isLoading
                        ? '频道列表加载中…'
                        : '从右侧选择一个频道开始观看'}
                  </p>
                  {sources.length === 0 && (
                    <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
                      <button
                        type="button"
                        className="btn-primary btn-sm"
                        onClick={() =>
                          openSettings({
                            primary: 'sources',
                            secondary: 'live',
                            autoAdd: !hasAnyLiveConfigured,
                          })
                        }
                      >
                        {hasAnyLiveConfigured ? '启用直播源' : '添加 M3U 直播源'}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm !bg-white/10 !text-white !border-white/20 hover:!bg-white/20"
                        onClick={() => openSettings({ primary: 'sources', secondary: 'subs' })}
                      >
                        导入数据源订阅
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 频道信息与控制条（小窗态隐藏） */}
            {!desktopCompact && (
              <>
                <div className="bg-surface-raised border border-line rounded-xl p-3 mt-3 flex flex-wrap items-center gap-3">
                  {currentChannel ? (
                    <>
                      <div className="w-10 h-10 shrink-0 rounded-lg bg-chip flex items-center justify-center overflow-hidden">
                        {logo && !logoFailed ? (
                          <SmartImage
                            url={logo}
                            mode={imageProxyMode}
                            customProxy={customImageProxy}
                            alt=""
                            className="w-full h-full object-contain"
                            onExhausted={() => setLogoFailed(true)}
                          />
                        ) : (
                          <span className="text-xs font-semibold text-faint">
                            {currentChannel.name.slice(0, 1)}
                          </span>
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="live-dot shrink-0" />
                          <h1 className="text-sm font-semibold text-content truncate">{currentChannel.name}</h1>
                          {currentChannel.group && (
                            <span className="tag bg-chip text-muted shrink-0">{currentChannel.group}</span>
                          )}
                          {streamInfo && (
                            <span className="tag bg-accent/15 text-accent shrink-0">
                              {streamInfo.engine}
                              {streamInfo.proxied ? ' · 本机代理' : ''}
                            </span>
                          )}
                        </div>
                      </div>
                    </>
                  ) : (
                    <div className="flex-1 min-w-0 text-xs text-muted">
                      {channels.length > 0 ? `已加载 ${channels.length} 个频道` : '直播控制台'}
                    </div>
                  )}

                  <div className="flex items-center gap-1 shrink-0 ml-auto">
                    {currentChannel && (
                      <>
                        <button
                          type="button"
                          className={cn(
                            'rounded-md p-2 transition-colors',
                            hasPrevChannel
                              ? 'text-muted hover:text-accent hover:bg-hover'
                              : 'text-faint/40 cursor-default'
                          )}
                          aria-label="上一个频道"
                          title={hasPrevChannel ? `上一个频道：${prevChannelName} (Backspace)` : '暂无上一个频道'}
                          onClick={backToPrevChannel}
                        >
                          <Icon name="undo" className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                          aria-label="上一台"
                          title="上一台 (↑)"
                          onClick={goPrevChannel}
                        >
                          <Icon name="chevronLeft" className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                          aria-label="下一台"
                          title="下一台 (↓)"
                          onClick={goNextChannel}
                        >
                          <Icon name="chevronRight" className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          className={cn(
                            'rounded-md p-2 transition-colors',
                            isFavorite ? 'text-warning' : 'text-muted hover:text-warning hover:bg-hover'
                          )}
                          aria-label={isFavorite ? '取消收藏' : '收藏'}
                          title={isFavorite ? '取消收藏' : '收藏'}
                          onClick={() => useAppStore.getState().toggleLiveFavorite(currentChannel.url)}
                        >
                          <svg
                            className="w-4 h-4"
                            fill={isFavorite ? 'currentColor' : 'none'}
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.783-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"
                            />
                          </svg>
                        </button>
                        <button
                          type="button"
                          className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                          aria-label="复制播放地址"
                          title={`复制播放地址：${currentChannel.url}`}
                          onClick={async () => {
                            const ok = await copyToClipboard(currentChannel.url);
                            if (ok) {
                              setCopied(true);
                              setTimeout(() => setCopied(false), 1500);
                            }
                          }}
                        >
                          {copied ? (
                            <span className="text-[10px] text-success font-medium">已复制</span>
                          ) : (
                            <Icon name="copy" className="w-4 h-4" />
                          )}
                        </button>
                      </>
                    )}

                    {canCompact && currentChannel && (
                      <button
                        type="button"
                        className="rounded-md p-2 text-muted hover:text-accent hover:bg-hover transition-colors"
                        aria-label="置顶小窗"
                        title="切换置顶小窗 (Alt+P)"
                        onClick={() => void toggleDesktopCompact()}
                      >
                        <Icon name="pin" className="w-4 h-4" />
                      </button>
                    )}

                    {/* 桌面端剧场折叠；中窄屏直接呼出频道抽屉 */}
                    <button
                      type="button"
                      className={cn(
                        'hidden lg:inline-flex btn-ghost btn-sm ml-1',
                        theater && 'border-accent bg-accent/10 text-accent'
                      )}
                      onClick={toggleTheater}
                      title="折叠 / 展开频道侧栏 (T)"
                    >
                      <Icon name="sidebar" className="w-3.5 h-3.5" />
                      {theater ? '显示频道栏' : '剧场'}
                    </button>
                    <button
                      type="button"
                      className="lg:hidden btn-ghost btn-sm ml-1"
                      onClick={() => setListOpen(true)}
                    >
                      <Icon name="list" className="w-3.5 h-3.5" />
                      频道 ({channels.length})
                    </button>
                  </div>
                </div>

                {currentChannel && (
                  <section className="bg-surface-raised border border-line rounded-xl p-3 mt-3">
                    <h2 className="text-sm font-semibold text-content mb-2.5">节目单</h2>
                    <LiveEpgPanel epgUrl={currentChannel.epg} tvgId={currentChannel.tvgId} />
                  </section>
                )}
              </>
            )}
          </div>

          {/* 移动端与中屏抽屉遮罩 */}
          {!desktopCompact && listOpen && (
            <div
              className="fixed inset-0 z-30 bg-black/50 lg:hidden"
              aria-hidden="true"
              onClick={() => setListOpen(false)}
            />
          )}

          {/* 频道侧栏（桌面非剧场态常驻 sticky；窄屏底部抽屉；小窗态隐藏） */}
          {!desktopCompact && (
            <aside
              className={cn(
                'bg-surface-raised border border-line flex-col overflow-hidden',
                'fixed inset-x-0 bottom-0 z-40 h-[75vh] rounded-t-2xl shadow-2xl',
                listOpen ? 'flex' : 'hidden',
                !theater &&
                  'lg:sticky lg:top-20 lg:flex lg:h-[calc(100vh-6.5rem)] lg:rounded-xl lg:shadow-none'
              )}
            >
              <div className="flex items-center justify-between px-3 pt-3 pb-1 shrink-0 lg:hidden">
                <span className="text-sm font-semibold text-content">频道列表</span>
                <button
                  type="button"
                  className="rounded-md p-1.5 text-muted hover:text-content hover:bg-hover transition-colors"
                  aria-label="关闭频道列表"
                  onClick={() => setListOpen(false)}
                >
                  <Icon name="close" className="w-4 h-4" />
                </button>
              </div>
              <div className="flex-1 min-h-0 flex flex-col">
                {playlistsQuery.isLoading && channels.length === 0 ? (
                  <div className="flex-1 flex items-center justify-center">
                    <Spinner size="lg" />
                  </div>
                ) : (
                  <LiveChannelList
                    channels={channels}
                    groups={groups}
                    currentUrl={currentUrl}
                    onSelect={handleSelect}
                    onFilteredChange={handleFilteredChange}
                  />
                )}
                {(failedCount > 0 || sources.length === 0) && (
                  <div className="flex items-center justify-between gap-2 text-[10px] text-faint px-3 py-1.5 border-t border-line shrink-0">
                    <span>
                      {sources.length === 0
                        ? hasAnyLiveConfigured
                          ? '所有直播源均已停用'
                          : '暂无直播源'
                        : `${failedCount > 0 ? `${failedCount} 个订阅拉取失败 · ` : ''}共 ${sources.length} 个已启用源`}
                    </span>
                    <button
                      type="button"
                      className="text-accent hover:underline shrink-0"
                      onClick={() => openSettings({ primary: 'sources', secondary: 'live' })}
                    >
                      去管理
                    </button>
                  </div>
                )}
              </div>
            </aside>
          )}
        </div>
      </main>
    </div>
  );
}
