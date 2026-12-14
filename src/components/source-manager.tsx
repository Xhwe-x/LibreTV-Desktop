'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Drawer } from './drawer';
import { ConfirmDialog } from './confirm-dialog';
import { Dropdown, type DropdownOption } from './dropdown';
import { Icon, type IconName } from './icon';
import { LiveSourceManager } from './live-source-manager';
import {
  HealthBadge,
  SearchInput,
  SectionTitle,
  SelectRow,
  TestBadge,
  ToggleRow,
  Switch,
  useSourceTests,
  type TestState,
} from './settings-shared';
import {
  loadCacheSettings,
  saveCacheSettings,
  getCacheSummary,
  clearVideoCache,
  type CacheSummary,
} from '@/lib/video-cache';
import { EmptyState, Spinner } from './states';
import { useSourceProbe } from './use-source-probe';
import { useFocusTrap } from './use-focus-trap';
import {
  allLiveSources,
  isInDisabledSubscription,
  isSourceDisabled,
  keyBelongsToSubscription,
  resolveSource,
  subKeyPrefix,
  useAppStore,
} from '@/lib/store';
import type { SourceConfig } from '@/lib/types';
import { useToast } from './toast';
import { formatRelativeTime, hostnameOf, validateSourceUrl, cn } from '@/lib/utils';
import {
  clearAllHistory,
  clearLiveProbeResultsDb,
  clearSearchHistory,
  db,
  exportConfig,
  getLocalDataStats,
  importConfig,
  parseAndValidateConfigBackup,
  restoreSearchHistory,
} from '@/lib/db';
import { copyToClipboard } from '@/lib/clipboard';
import { useAuth } from './auth';
import { api } from '@/lib/client-api';
import { AUTO_REFRESH_MAX_FAIL_STREAK, syncSourceSubscription } from '@/lib/subscription-sync';
import {
  DOUBAN_NAME_MAX_LENGTH,
  DOUBAN_TAG_MAX_LENGTH,
  MAX_DOUBAN_CATEGORIES,
  type DoubanCategory,
} from '@/lib/douban-categories';
import { describeParseStats } from '@/lib/tvbox-parser';
import {
  DEFAULT_DESKTOP_PREFS,
  getDesktopPrefs,
  hasTauriBridge,
  resetDesktopWindowBounds,
  saveDesktopPrefs,
  toggleDesktopCompact,
  useUiShell,
  type DesktopPrefs,
  type SettingsPrimaryTab,
  type SettingsSecondaryTab,
} from '@/lib/ui-shell';

/**
 * 全局设置面板：
 * - 桌面端（≥768px）：居中双栏模态对话框（左侧分组侧栏导航 + 右侧独立滚动内容区），空间利用率最高；
 * - 移动端 / 桌面置顶小窗（<768px）：自动退化为近全屏底部 Drawer，避免窄屏双栏拥挤；
 * - 支持 useUiShell 任意位置直达指定面板（如「添加点播源」「打开桌面窗口设置」等）。
 */

type PrimaryTab = SettingsPrimaryTab;
type SecondaryTab = SettingsSecondaryTab;

interface NavItem {
  id: SecondaryTab;
  primary: PrimaryTab;
  label: string;
  icon: IconName;
  desktopOnly?: boolean;
}

interface NavGroup {
  id: PrimaryTab;
  label: string;
  icon: IconName;
  desktopOnly?: boolean;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'sources',
    label: '源管理',
    icon: 'link',
    items: [
      { id: 'vod', primary: 'sources', label: '点播源', icon: 'link' },
      { id: 'live', primary: 'sources', label: '直播源', icon: 'tv' },
      { id: 'subs', primary: 'sources', label: '数据源订阅', icon: 'refresh' },
    ],
  },
  {
    id: 'prefs',
    label: '偏好设置',
    icon: 'gear',
    items: [
      { id: 'playback', primary: 'prefs', label: '播放与过滤', icon: 'play' },
      { id: 'image', primary: 'prefs', label: '封面图加载', icon: 'image' },
      { id: 'home', primary: 'prefs', label: '首页与内容', icon: 'home' },
    ],
  },
  {
    id: 'desktop',
    label: '桌面端',
    icon: 'desktop',
    desktopOnly: true,
    items: [{ id: 'window', primary: 'desktop', label: '窗口与托盘', icon: 'desktop', desktopOnly: true }],
  },
  {
    id: 'data',
    label: '数据',
    icon: 'database',
    items: [{ id: 'io', primary: 'data', label: '配置与存储', icon: 'database' }],
  },
];

const SECONDARY_TO_PRIMARY: Record<SecondaryTab, PrimaryTab> = {
  vod: 'sources',
  live: 'sources',
  subs: 'sources',
  playback: 'prefs',
  image: 'prefs',
  home: 'prefs',
  window: 'desktop',
  io: 'data',
};

const TAB_STORAGE_KEY = 'libretv-settings-tab';

function useIsDesktopLayout(): boolean {
  const [desktopLayout, setDesktopLayout] = useState(true);
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)');
    setDesktopLayout(mq.matches);
    const handler = (e: MediaQueryListEvent) => setDesktopLayout(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  return desktopLayout;
}

export function SourceManagerDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { desktop } = useAuth();
  const isDesktopEnv = desktop || hasTauriBridge();
  const isDesktopLayout = useIsDesktopLayout();
  const store = useAppStore();

  const settingsTarget = useUiShell((s) => s.settingsTarget);
  const settingsNonce = useUiShell((s) => s.settingsNonce);
  const consumeSettingsTarget = useUiShell((s) => s.consumeSettingsTarget);

  const [primary, setPrimary] = useState<PrimaryTab>('sources');
  const [secondary, setSecondary] = useState<Record<PrimaryTab, SecondaryTab>>({
    sources: 'vod',
    prefs: 'playback',
    desktop: 'window',
    data: 'io',
  });
  const [vodAutoAddNonce, setVodAutoAddNonce] = useState(0);
  const [liveAutoAddNonce, setLiveAutoAddNonce] = useState(0);

  const panelRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const visibleGroups = useMemo(
    () => NAV_GROUPS.filter((g) => !g.desktopOnly || isDesktopEnv),
    [isDesktopEnv]
  );

  // 挂载后恢复上次停留页签
  useEffect(() => {
    try {
      const raw = localStorage.getItem(TAB_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as {
        primary?: PrimaryTab;
        secondary?: Partial<Record<PrimaryTab, SecondaryTab>>;
      };
      const migratedSubs = saved.secondary?.data === 'subs';
      let targetPrimary: PrimaryTab = migratedSubs && saved.primary === 'data' ? 'sources' : saved.primary ?? 'sources';
      if (targetPrimary === 'desktop' && !isDesktopEnv) targetPrimary = 'prefs';
      if (NAV_GROUPS.some((g) => g.id === targetPrimary)) setPrimary(targetPrimary);
      setSecondary((prev) => {
        const next = { ...prev };
        if (migratedSubs) next.sources = 'subs';
        for (const group of NAV_GROUPS) {
          const v = saved.secondary?.[group.id];
          if (v && group.items.some((item) => item.id === v)) next[group.id] = v;
        }
        return next;
      });
    } catch {
      /* 忽略损坏记录 */
    }
  }, [isDesktopEnv]);

  useEffect(() => {
    try {
      localStorage.setItem(TAB_STORAGE_KEY, JSON.stringify({ primary, secondary }));
    } catch {
      /* 忽略 */
    }
  }, [primary, secondary]);

  // 消费来自全局 openSettings({ primary, secondary, autoAdd }) 的直达请求
  useEffect(() => {
    if (!open || !settingsTarget) return;
    let nextSec = settingsTarget.secondary;
    let nextPri = settingsTarget.primary ?? (nextSec ? SECONDARY_TO_PRIMARY[nextSec] : undefined);

    if (nextPri === 'desktop' && !isDesktopEnv) {
      nextPri = 'prefs';
      nextSec = 'playback';
    }
    if (nextPri) {
      const group = NAV_GROUPS.find((g) => g.id === nextPri);
      if (group) {
        setPrimary(nextPri);
        const resolvedSec =
          nextSec && group.items.some((i) => i.id === nextSec) ? nextSec : group.items[0].id;
        setSecondary((prev) => ({ ...prev, [nextPri!]: resolvedSec }));
        if (settingsTarget.autoAdd) {
          if (resolvedSec === 'vod') setVodAutoAddNonce((n) => n + 1);
          if (resolvedSec === 'live') setLiveAutoAddNonce((n) => n + 1);
        }
      }
    }
    consumeSettingsTarget();
  }, [open, settingsTarget, settingsNonce, isDesktopEnv, consumeSettingsTarget]);

  const activePrimary: PrimaryTab = primary === 'desktop' && !isDesktopEnv ? 'prefs' : primary;
  const current = secondary[activePrimary];

  // 桌面双栏模态：切换面板时内容区滚回顶部
  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [current]);

  // 桌面双栏模态：焦点陷阱、锁定背景滚动与 Esc 关闭
  const modalActive = open && isDesktopLayout;
  useFocusTrap(modalActive, panelRef);

  useEffect(() => {
    if (!modalActive) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('[role="alertdialog"]')) return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [modalActive, onClose]);

  const selectItem = (item: NavItem) => {
    setPrimary(item.primary);
    setSecondary((prev) => ({ ...prev, [item.primary]: item.id }));
  };

  // 左侧侧栏徽章统计
  const vodTotal = store.envSources.length + store.customAPIs.length;
  const vodEnabled = [...store.envSources, ...store.customAPIs].filter((s) =>
    store.selectedKeys.includes(s.key)
  ).length;
  const liveTotal = store.liveEnvSources.length + store.liveSubscriptions.length;
  const liveEnabled = store.liveSelectedUrls.length;
  const subsCount = store.subscriptions.length;

  const badgeOf = (id: SecondaryTab): string | undefined => {
    if (id === 'vod' && vodTotal > 0) return `${vodEnabled}/${vodTotal}`;
    if (id === 'live' && liveTotal > 0) return `${liveEnabled}/${liveTotal}`;
    if (id === 'subs' && subsCount > 0) return String(subsCount);
    return undefined;
  };

  const activeNavMeta = visibleGroups.flatMap((g) => g.items).find((i) => i.id === current);

  const panelBody = (
    <>
      {current === 'vod' && <VodSourcesPanel autoAddNonce={vodAutoAddNonce} />}
      {current === 'live' && <LiveSourceManager autoAddNonce={liveAutoAddNonce} />}
      {current === 'subs' && <SourceSubscriptions />}
      {current === 'playback' && <PlaybackPanel />}
      {current === 'image' && <ImagePanel />}
      {current === 'home' && <HomePanel />}
      {current === 'window' && isDesktopEnv && <DesktopWindowPanel />}
      {current === 'io' && <DataAndStoragePanel />}
    </>
  );

  // 移动端或 600px 桌面置顶小窗：使用近全屏底部 Drawer
  if (!isDesktopLayout) {
    const primaryTabs = visibleGroups.map((g) => ({ id: g.id, label: g.label, icon: g.icon }));
    const activeGroup = visibleGroups.find((g) => g.id === activePrimary) ?? visibleGroups[0];
    const secondaryTabs = activeGroup.items.map((i) => ({ id: i.id, label: i.label }));
    return (
      <Drawer
        open={open}
        onClose={onClose}
        title="设置"
        resetScrollKey={current}
        mobileFull
        subheader={
          <div className="space-y-2">
            <TabRow
              tabs={primaryTabs}
              value={activePrimary}
              onChange={(p) => setPrimary(p)}
              variant="primary"
              ariaLabel="设置分类"
            />
            {secondaryTabs.length > 1 && (
              <TabRow
                tabs={secondaryTabs}
                value={current}
                onChange={(id) => setSecondary((prev) => ({ ...prev, [activePrimary]: id }))}
                variant="secondary"
                ariaLabel="设置项"
              />
            )}
          </div>
        }
      >
        {panelBody}
      </Drawer>
    );
  }

  // 桌面端（≥768px）：居中双栏模态框（左侧分组导航 + 右侧独立滚动内容区）
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-black/65 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl h-[min(84vh,680px)] rounded-2xl border border-line bg-surface-raised shadow-2xl flex flex-col overflow-hidden outline-none"
      >
        {/* 顶部栏 */}
        <div className="shrink-0 h-12 px-5 border-b border-line flex items-center justify-between gap-3 bg-surface-raised">
          <div className="flex items-center gap-2 min-w-0">
            <Icon name="gear" className="w-4 h-4 text-accent shrink-0" />
            <h2 className="text-sm font-semibold text-content">设置</h2>
            {activeNavMeta && (
              <>
                <span className="text-faint">/</span>
                <span className="text-xs text-muted truncate">{activeNavMeta.label}</span>
              </>
            )}
          </div>
          <button
            type="button"
            className="p-1.5 rounded-lg text-muted hover:text-content hover:bg-hover transition-colors"
            onClick={onClose}
            aria-label="关闭设置"
            title="关闭 (Esc)"
          >
            <Icon name="close" className="w-4 h-4" />
          </button>
        </div>

        {/* 双栏主体 */}
        <div className="flex-1 min-h-0 flex">
          {/* 左侧分组导航 */}
          <nav
            aria-label="设置分组导航"
            className="w-48 lg:w-52 shrink-0 border-r border-line bg-surface/50 p-3 overflow-y-auto scrollbar-thin space-y-4"
          >
            {visibleGroups.map((group) => (
              <div key={group.id}>
                <div className="px-2.5 mb-1.5 text-[11px] font-medium text-faint tracking-wide">
                  {group.label}
                </div>
                <ul className="space-y-0.5">
                  {group.items.map((item) => {
                    const active = item.id === current;
                    const badge = badgeOf(item.id);
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => selectItem(item)}
                          aria-current={active ? 'page' : undefined}
                          className={cn(
                            'w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs transition-colors text-left',
                            active
                              ? 'bg-accent/12 text-accent font-medium'
                              : 'text-muted hover:text-content hover:bg-hover'
                          )}
                        >
                          <Icon name={item.icon} className="w-4 h-4 shrink-0" />
                          <span className="flex-1 truncate">{item.label}</span>
                          {badge && (
                            <span
                              className={cn(
                                'text-[10px] px-1.5 py-0.5 rounded-full tabular-nums shrink-0',
                                active ? 'bg-accent/15 text-accent' : 'bg-chip text-faint'
                              )}
                            >
                              {badge}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>

          {/* 右侧独立滚动内容区 */}
          <div
            ref={contentRef}
            className="flex-1 min-w-0 overflow-y-auto overscroll-contain scrollbar-thin px-6 py-5"
          >
            {panelBody}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 移动端一级/二级导航条（role=tablist，支持 roving tabIndex 与左右方向键移动焦点） */
function TabRow<T extends string>({
  tabs,
  value,
  onChange,
  variant,
  ariaLabel,
}: {
  tabs: { id: T; label: string; icon?: IconName }[];
  value: T;
  onChange: (id: T) => void;
  variant: 'primary' | 'secondary';
  ariaLabel: string;
}) {
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (dir: 1 | -1) => {
    const idx = tabs.findIndex((t) => t.id === value);
    const nextIdx = (idx + dir + tabs.length) % tabs.length;
    onChange(tabs[nextIdx].id);
    btnRefs.current[nextIdx]?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn('flex w-full gap-1', variant === 'primary' && 'p-0.5 bg-chip rounded-lg')}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          move(1);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          move(-1);
        }
      }}
    >
      {tabs.map((t, i) => {
        const active = t.id === value;
        return (
          <button
            key={t.id}
            ref={(el) => {
              btnRefs.current[i] = el;
            }}
            type="button"
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            className={cn(
              'flex-1 min-w-0 inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-md transition-colors',
              variant === 'primary'
                ? cn(
                    'px-2 py-1.5 text-xs',
                    active ? 'bg-surface-raised text-accent font-medium shadow-sm' : 'text-muted hover:text-content'
                  )
                : cn(
                    'px-2.5 py-1 text-xs',
                    active ? 'bg-accent/10 text-accent font-medium' : 'text-muted hover:text-content hover:bg-hover'
                  )
            )}
            onClick={() => onChange(t.id)}
          >
            {t.icon && <Icon name={t.icon} className="w-3.5 h-3.5" />}
            {t.label}
          </button>
        );
      })}
    </div>
  );
}

// —— 点播源面板 ——

type VodFilter = 'all' | 'enabled' | 'unselected' | 'disabled' | 'sub' | 'manual';

const VOD_FILTERS: { id: VodFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'enabled', label: '已启用' },
  { id: 'unselected', label: '未勾选' },
  { id: 'disabled', label: '异常停用' },
  { id: 'sub', label: '来自订阅' },
  { id: 'manual', label: '手动添加' },
];

function VodSourcesPanel({ autoAddNonce }: { autoAddNonce?: number }) {
  const store = useAppStore();
  const { desktop } = useAuth();
  const { toast } = useToast();
  const [editing, setEditing] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<VodFilter>('all');
  const { tests, runTest } = useSourceTests();
  const { progress, probe, cancel, isProbing } = useSourceProbe();

  useEffect(() => {
    if (!autoAddNonce) return;
    setEditing('__new__');
  }, [autoAddNonce]);

  const envKeys = useMemo(() => new Set(store.envSources.map((s) => s.key)), [store.envSources]);
  const all = useMemo(() => [...store.envSources, ...store.customAPIs], [store.envSources, store.customAPIs]);

  const disabledCount = useMemo(
    () => all.filter((s) => isSourceDisabled(store, s.key)).length,
    [all, store]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter((s) => {
      const fromSub = s.key.startsWith('sub_');
      const selected = store.selectedKeys.includes(s.key);
      const disabled = isSourceDisabled(store, s.key);
      const subDisabled = isInDisabledSubscription(store, s.key);
      if (filter === 'enabled' && !(selected && !disabled && !subDisabled)) return false;
      if (filter === 'unselected' && selected) return false;
      if (filter === 'disabled' && !disabled) return false;
      if (filter === 'sub' && !fromSub) return false;
      if (filter === 'manual' && (fromSub || envKeys.has(s.key))) return false;
      if (!q) return true;
      return s.name.toLowerCase().includes(q) || s.url.toLowerCase().includes(q);
    });
  }, [all, query, filter, store, envKeys]);

  const visibleKeys = filtered.map((s) => s.key);
  const allSelected = visibleKeys.length > 0 && visibleKeys.every((k) => store.selectedKeys.includes(k));

  const toggleAll = () => {
    if (allSelected) {
      store.setSelectedKeys(store.selectedKeys.filter((k) => !visibleKeys.includes(k)));
      return;
    }
    const eligible = filtered.filter((s) => !(s.isAdult && store.yellowFilter)).map((s) => s.key);
    const skipped = filtered.length - eligible.length;
    store.setSelectedKeys([...new Set([...store.selectedKeys, ...eligible])]);
    if (skipped > 0) toast(`已启用 ${eligible.length} 个；${skipped} 个成人源因过滤开启被跳过`, 'info');
  };

  const runAll = async () => {
    if (isProbing) return;
    const result = await probe(filtered.map((s) => ({ key: s.key, url: s.url })));
    if (!result) return;
    toast(`测活完成：${result.ok}/${result.total} 个可用`, result.ok === result.total ? 'success' : 'info');
  };

  const restoreAll = () => {
    const keys = filtered.filter((s) => isSourceDisabled(store, s.key)).map((s) => s.key);
    if (keys.length === 0) return;
    keys.forEach((k) => useAppStore.getState().clearSourceHealth(k));
    toast(`已恢复 ${keys.length} 个异常停用的源`, 'success');
  };

  const empty = store.envSources.length === 0 && store.customAPIs.length === 0;

  return (
    <section>
      <SectionTitle
        title="点播源"
        hint={empty ? 'Apple CMS 采集站接口' : `共 ${all.length} 个 · 已勾选 ${all.filter((s) => store.selectedKeys.includes(s.key)).length}`}
        extra={
          <button type="button" className="btn-primary btn-sm" onClick={() => setEditing('__new__')}>
            <Icon name="plus" className="w-3.5 h-3.5" />
            添加 API
          </button>
        }
      />

      <SourceForm
        visible={editing === '__new__'}
        onCancel={() => setEditing(null)}
        onSubmit={(data) => {
          store.addCustomApi(data);
          setEditing(null);
          toast(`已添加点播源「${data.name}」`, 'success');
        }}
      />

      {empty && editing !== '__new__' ? (
        <EmptyState
          icon="link"
          title="还没有添加任何点播源"
          description="添加一个 Apple CMS 采集站 API 即可开始搜索影片；也可到「数据源订阅」一次导入点播源与直播源"
          action={
            <button type="button" className="btn-primary btn-sm" onClick={() => setEditing('__new__')}>
              添加第一个点播源
            </button>
          }
        />
      ) : (
        <>
          <div className="space-y-2 mb-3">
            <SearchInput value={query} onChange={setQuery} placeholder="搜索名称或地址" />
            <div className="flex flex-wrap items-center gap-1">
              {VOD_FILTERS.map((f) => {
                const active = filter === f.id;
                const warnBadge = f.id === 'disabled' && disabledCount > 0;
                return (
                  <button
                    key={f.id}
                    type="button"
                    className={cn(
                      'chip',
                      active
                        ? 'bg-accent/10 text-accent font-medium'
                        : warnBadge
                          ? 'text-warning hover:bg-warning/10'
                          : 'text-muted hover:text-content hover:bg-hover'
                    )}
                    onClick={() => setFilter(f.id)}
                    aria-pressed={active}
                  >
                    {f.label}
                    {warnBadge && <span className="ml-1 tabular-nums">({disabledCount})</span>}
                  </button>
                );
              })}
              <span className="ml-auto text-[11px] text-faint">显示 {filtered.length} 个</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn-ghost btn-sm" onClick={toggleAll} disabled={filtered.length === 0}>
                {allSelected ? '取消全选' : '全部勾选'}
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => void runAll()}
                disabled={filtered.length === 0 || isProbing}
              >
                {isProbing ? '测活中…' : '批量测活'}
              </button>
              {filter === 'disabled' && filtered.length > 0 && (
                <button type="button" className="btn-ghost btn-sm text-accent" onClick={restoreAll}>
                  全部恢复
                </button>
              )}
            </div>
            {progress && (
              <div className="flex items-center gap-2 rounded-lg bg-chip/60 px-2.5 py-1.5 text-[11px] text-muted">
                <div className="flex-1 h-1.5 bg-surface rounded-full overflow-hidden">
                  <div
                    className="h-full bg-accent transition-[width] duration-200"
                    style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }}
                  />
                </div>
                <span className="tabular-nums shrink-0">
                  {progress.done}/{progress.total} · 可用 {progress.ok}
                  {formatEta(progress.done, progress.total, progress.startedAt)}
                </span>
                <button type="button" className="btn-ghost btn-sm !py-0.5 !px-2 shrink-0" onClick={cancel}>
                  取消
                </button>
              </div>
            )}
          </div>

          {filtered.length === 0 ? (
            <EmptyState variant="plain" title="没有符合条件的点播源" />
          ) : (
            <ul className="space-y-2">
              {filtered.map((source) => (
                <VodSourceRow
                  key={source.key}
                  api={source}
                  isEnv={envKeys.has(source.key)}
                  desktop={desktop}
                  editing={editing === source.key}
                  onEdit={setEditing}
                  onCancelEdit={() => setEditing(null)}
                  onUpdate={(data) => {
                    store.updateCustomApi(source.key, data);
                    setEditing(null);
                    toast('点播源已更新', 'success');
                  }}
                  testState={tests[source.key]}
                  onTest={() =>
                    runTest(source.key, async () => {
                      const r = await api.testSource(source.url);
                      useAppStore.getState().recordSourceHealth([
                        { sourceKey: source.key, ok: r.ok, ms: r.ms, error: r.error, list: [] },
                      ]);
                      return r;
                    })
                  }
                />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function formatEta(done: number, total: number, startedAt: number): string {
  if (done <= 0 || done >= total) return '';
  const elapsed = Date.now() - startedAt;
  const remainSec = Math.max(0, Math.round(((elapsed / done) * (total - done)) / 1000));
  return remainSec > 0 ? ` · 约 ${remainSec}s` : '';
}

/** 单条点播源行：双行结构避免名称被徽章与操作按钮挤截 */
function VodSourceRow({
  api,
  isEnv,
  desktop,
  editing,
  onEdit,
  onCancelEdit,
  onUpdate,
  testState,
  onTest,
}: {
  api: SourceConfig;
  isEnv: boolean;
  desktop: boolean;
  editing: boolean;
  onEdit: (key: string) => void;
  onCancelEdit: () => void;
  onUpdate: (data: { name: string; url: string; detail?: string; isAdult?: boolean }) => void;
  testState?: TestState;
  onTest: () => void;
}) {
  const selected = useAppStore((s) => s.selectedKeys.includes(api.key));
  const yellowFilter = useAppStore((s) => s.yellowFilter);
  const { toast } = useToast();
  const fromSubscription = api.key.startsWith('sub_');
  const adultBlocked = !!api.isAdult && yellowFilter;

  const remove = () => {
    const snapshot = useAppStore.getState().removeCustomApi(api.key);
    if (!snapshot) return;
    toast(`已移除「${api.name}」`, 'info', {
      action: {
        label: '撤销',
        onClick: () => {
          const ok = useAppStore.getState().restoreCustomApi(snapshot);
          toast(ok ? '已恢复' : '恢复失败：该源位置已被重新占用', ok ? 'success' : 'warning');
        },
      },
    });
  };

  if (editing) {
    return (
      <li className="bg-card rounded-lg p-3 border border-accent/30">
        <SourceForm visible initial={api} onCancel={onCancelEdit} onSubmit={onUpdate} />
      </li>
    );
  }

  return (
    <li
      className={cn(
        'bg-card rounded-lg p-3 border border-line/60 transition-colors hover:bg-hover/40',
        !selected && 'opacity-70'
      )}
    >
      {/* 第一行：勾选框 + 完整源名称/来源徽章 + 健康度状态 */}
      <div className="flex items-center gap-2.5">
        <input
          type="checkbox"
          className="h-4 w-4 accent-accent shrink-0"
          checked={selected}
          onChange={() => useAppStore.getState().toggleSourceSelected(api.key)}
          disabled={adultBlocked}
          title={adultBlocked ? '成人内容过滤开启中，需先关闭过滤才能启用此源' : undefined}
          aria-label={`选择 ${api.name}`}
        />
        <div className="flex-1 min-w-0 flex items-center gap-1.5">
          <span className="text-sm font-medium text-content truncate">{api.name}</span>
          {api.isAdult && <span className="text-pink-400 text-[11px] shrink-0">(18+)</span>}
          {isEnv && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-chip text-faint shrink-0">
              {desktop ? '预置' : '部署者预置'}
            </span>
          )}
          {fromSubscription && (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded bg-accent/10 text-accent shrink-0"
              title="来自数据源订阅，重新同步时此源的名称/地址会以订阅内容为准"
            >
              订阅
            </span>
          )}
        </div>
        <HealthBadge sourceKey={api.key} />
      </div>

      {/* 第二行：API 地址 + 测速/编辑/删除按钮 */}
      <div className="mt-1.5 pl-6 flex items-center justify-between gap-2">
        <div className="text-xs text-faint truncate min-w-0">{api.url}</div>
        <div className="flex items-center gap-0.5 shrink-0">
          <TestBadge
            state={testState}
            onTest={onTest}
            title="测试可用性（搜索耗时与结果量）"
            badgeWhenOk={({ ms }) => `✓ ${ms}ms`}
          />
          {!isEnv &&
            (fromSubscription ? (
              <>
                <button
                  type="button"
                  className="rounded-md p-1.5 text-muted/30 cursor-not-allowed"
                  disabled
                  aria-label="订阅源不可单独编辑"
                  title="该源来自订阅，修改会在下次同步时被覆盖；请修改远端订阅后重新同步"
                >
                  <Icon name="edit" className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  className="rounded-md p-1.5 text-muted/30 cursor-not-allowed"
                  disabled
                  aria-label="订阅源不可单独删除"
                  title="该源来自订阅，单独删除会在下次同步时恢复；请到「数据源订阅」删除整个订阅"
                >
                  <Icon name="trash" className="w-3.5 h-3.5" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-accent"
                  onClick={() => onEdit(api.key)}
                  aria-label="编辑"
                  title="编辑"
                >
                  <Icon name="edit" className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-danger"
                  onClick={remove}
                  aria-label="删除"
                  title="移除（可在提示中撤销）"
                >
                  <Icon name="trash" className="w-3.5 h-3.5" />
                </button>
              </>
            ))}
        </div>
      </div>
    </li>
  );
}

// —— 偏好设置面板 ——

function PlaybackPanel() {
  const store = useAppStore();
  const { toast } = useToast();
  const [clearMarksOpen, setClearMarksOpen] = useState(false);
  const markCount = Object.keys(store.skipMarks).length;
  return (
    <section>
      <SectionTitle title="播放与过滤" hint="控制广告过滤、连播、自动跳过片头片尾与本地缓存" />
      <div className="space-y-3">
        <ToggleRow
          label="广告切片过滤"
          description="剔除播放列表中的广告分片段落（按分片 URL 特征、片头插入与长片间超短中插识别，不动 DISCONTINUITY 时间轴）"
          checked={store.adFilter}
          onChange={(v) => store.updateSettings({ adFilter: v })}
        />
        <ToggleRow
          label="自动连播"
          description="单集播放结束后展示 3 秒倒计时并自动播放下一集"
          checked={store.autoplayNext}
          onChange={(v) => store.updateSettings({ autoplayNext: v })}
        />
        <ToggleRow
          label="自动跳过片段"
          description="命中片头/中段标记时跳到片段末尾，命中片尾标记时结束本集（标记在播放页「跳过标记」中设置）"
          checked={store.autoSkipSegments}
          onChange={(v) => store.updateSettings({ autoSkipSegments: v })}
        />
        <ToggleRow
          label="音量增强"
          description="音量拉到 100% 仍偏小时开启：经 Web Audio 增益链把输出再放大约 1.8 倍并软限幅防破音"
          checked={store.volumeBoost}
          onChange={(v) => store.updateSettings({ volumeBoost: v })}
        />
        <ToggleRow
          label="底部细进度条"
          description="控制栏收起后在画面底边常驻一条 3px 进度线，不开控件也能查看播放进度"
          checked={store.miniProgressBar}
          onChange={(v) => store.updateSettings({ miniProgressBar: v })}
        />
      </div>

      {markCount > 0 && (
        <div className="flex items-center justify-between gap-3 pt-3 mt-3 border-t border-line">
          <div className="min-w-0">
            <div className="text-sm text-content">跳过片段标记</div>
            <div className="text-xs text-faint">已记录 {markCount} 部；在播放页「跳过标记」中设置，可逐剧关闭</div>
          </div>
          <button type="button" className="btn-ghost btn-sm shrink-0" onClick={() => setClearMarksOpen(true)}>
            清除全部
          </button>
        </div>
      )}

      <ConfirmDialog
        open={clearMarksOpen}
        danger
        title="清除全部跳过片段？"
        message={`将删除已记录的 ${markCount} 部剧的跳过片段，之后播放不再自动跳过；可重新在播放页标记。`}
        confirmLabel="清除全部"
        onCancel={() => setClearMarksOpen(false)}
        onConfirm={() => {
          store.clearAllSkipMarks();
          setClearMarksOpen(false);
          toast('已清除全部跳过片段标记', 'success');
        }}
      />

      <VideoCachePanel />
    </section>
  );
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

/** 片段缓存：开启/关闭 + 用量展示 + 清理 */
function VideoCachePanel() {
  const { toast } = useToast();
  const [enabled, setEnabled] = useState(() => loadCacheSettings().enabled);
  const [summary, setSummary] = useState<CacheSummary>({ segments: 0, bytes: 0, episodes: 0 });
  const [clearing, setClearing] = useState(false);

  const refresh = useCallback(() => {
    void getCacheSummary().then(setSummary);
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return (
    <div className="space-y-3 pt-3 mt-3 border-t border-line">
      <ToggleRow
        label="片段本地缓存"
        description="暂停或观看时把后续分片缓存到本机，二次播放与断网卡顿时直接命中（不计入配置导出）"
        checked={enabled}
        onChange={(v) => {
          const next = saveCacheSettings({ enabled: v });
          setEnabled(next.enabled);
        }}
      />
      <div className="flex items-center justify-between text-xs text-faint">
        <span>
          已缓存 {summary.segments} 个分片 · {formatBytes(summary.bytes)} · {summary.episodes} 集
        </span>
        <button
          type="button"
          className="btn-ghost btn-sm !text-xs"
          disabled={clearing || summary.segments === 0}
          onClick={async () => {
            setClearing(true);
            await clearVideoCache();
            refresh();
            setClearing(false);
            toast('已清理视频片段缓存', 'success');
          }}
        >
          清理缓存
        </button>
      </div>
    </div>
  );
}

function ImagePanel() {
  const store = useAppStore();
  const { desktop } = useAuth();
  const mode = store.imageProxyMode;
  const description: Record<'direct' | 'proxy' | 'custom', string> = desktop
    ? {
        direct: '优先原站直连加载封面；豆瓣海报自动切换公共镜像，加载失败时自动回退到本机代理',
        proxy: '优先通过本机服务转发封面并处理防盗链，加载最稳定，不消耗任何外部服务器流量',
        custom: '使用你填写的自定义转发模板加载封面图',
      }
    : {
        direct: '原站直连；豆瓣封面自动换公共镜像，仍失败回退内置代理。最省服务器流量',
        proxy: '封面优先经本站服务器转发并伪装来源，失败自动回退公共镜像/直连。最稳定，消耗服务器流量',
        custom: '使用你填写的模板转发封面图',
      };

  const options: DropdownOption[] = desktop
    ? [
        { value: 'direct', label: '直连优先', hint: '失败自动回退本机代理' },
        { value: 'proxy', label: '本机代理', hint: '最稳定（推荐）' },
        { value: 'custom', label: '自定义', hint: '自建转发模板' },
      ]
    : [
        { value: 'direct', label: '直连优先', hint: '最省服务器流量' },
        { value: 'proxy', label: '内置代理', hint: '最稳定' },
        { value: 'custom', label: '自定义', hint: '自建转发模板' },
      ];

  return (
    <section>
      <SectionTitle title="封面图加载" hint="解决部分源站海报防盗链或加载缓慢的问题" />
      <div className="space-y-3">
        <SelectRow
          label="加载方式"
          value={mode}
          description={description[mode]}
          onChange={(v) => store.updateSettings({ imageProxyMode: v as 'direct' | 'proxy' | 'custom' })}
          options={options}
        />
        {mode === 'custom' && <CustomProxyInput />}
      </div>
    </section>
  );
}

function CustomProxyInput() {
  const value = useAppStore((s) => s.customImageProxy);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const [draft, setDraft] = useState(value);

  useEffect(() => setDraft(value), [value]);

  useEffect(() => {
    if (draft === value) return;
    const timer = setTimeout(() => updateSettings({ customImageProxy: draft }), 300);
    return () => clearTimeout(timer);
  }, [draft, value, updateSettings]);

  return (
    <input
      className="input w-full"
      aria-label="自定义代理模板"
      placeholder="代理模板，如 https://p.example.com/?url={url}"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
    />
  );
}

function HomePanel() {
  const store = useAppStore();
  return (
    <section>
      <SectionTitle title="首页与内容过滤" hint="配置首页发现榜单与内容过滤偏好" />
      <div className="space-y-3">
        <ToggleRow
          label="成人内容过滤"
          description="过滤“伦理片”等分类的结果，并禁用标记为 18+ 的点播源"
          checked={store.yellowFilter}
          onChange={(v) => store.updateSettings({ yellowFilter: v })}
        />
        <ToggleRow
          label="首页推荐"
          description="在首页展示热门影视、豆瓣或新番推荐内容"
          checked={store.doubanEnabled}
          onChange={(v) => store.updateSettings({ doubanEnabled: v })}
        />
        <SelectRow
          label="默认推荐数据源"
          description="首页顶部也可随时一键切换三个榜单源"
          value={store.recommendSource}
          onChange={(v) => store.updateSettings({ recommendSource: v as 'douban' | 'bangumi' | 'hot-list' })}
          options={[
            { value: 'hot-list', label: '影视榜单', hint: '豆瓣周榜 / 百度热播' },
            { value: 'douban', label: '豆瓣热门', hint: '热门电影与剧集' },
            { value: 'bangumi', label: '新番放送', hint: 'Bangumi 每日放送' },
          ]}
        />
        <DoubanCategoryEditor />
      </div>
    </section>
  );
}

const DOUBAN_TYPE_OPTIONS: DropdownOption[] = [
  { value: 'movie', label: '电影' },
  { value: 'tv', label: '剧集' },
];

function DoubanCategoryEditor() {
  const categories = useAppStore((s) => s.doubanCategories);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const replace = (next: DoubanCategory[]) => updateSettings({ doubanCategories: next });
  const patchAt = (index: number, patch: Partial<DoubanCategory>) =>
    replace(categories.map((c, i) => (i === index ? { ...c, ...patch } : c)));

  const add = () => {
    if (categories.length >= MAX_DOUBAN_CATEGORIES) return;
    replace([
      ...categories,
      {
        id: `cat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: '新栏目',
        type: 'movie',
        tag: '热门',
      },
    ]);
  };

  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= categories.length) return;
    const next = [...categories];
    [next[index], next[target]] = [next[target], next[index]];
    replace(next);
  };

  return (
    <div className="rounded-xl border border-line bg-card/50 p-3 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-medium text-content">自定义豆瓣推荐栏目</p>
          <p className="text-[11px] text-faint mt-0.5">留空则使用内置分类；在「豆瓣热门」视图下生效</p>
        </div>
        <button
          type="button"
          className="btn-ghost btn-sm shrink-0 disabled:opacity-40"
          onClick={add}
          disabled={categories.length >= MAX_DOUBAN_CATEGORIES}
        >
          添加栏目
        </button>
      </div>

      {categories.length === 0 ? (
        <p className="text-[11px] text-faint">当前使用内置分类（热门 / 华语 / 韩国 / 美剧 …）</p>
      ) : (
        <div className="space-y-1.5">
          {categories.map((c, i) => (
            <div key={c.id} className="flex items-center gap-1.5 rounded-lg bg-surface/60 p-1.5">
              <input
                className="input !py-1 !px-2 !rounded-lg text-xs w-24 shrink-0"
                aria-label={`栏目 ${i + 1} 名称`}
                placeholder="栏目名"
                maxLength={DOUBAN_NAME_MAX_LENGTH}
                value={c.name}
                onChange={(e) => patchAt(i, { name: e.target.value })}
              />
              <Dropdown
                value={c.type}
                onChange={(v) => patchAt(i, { type: v === 'tv' ? 'tv' : 'movie' })}
                options={DOUBAN_TYPE_OPTIONS}
                ariaLabel={`栏目 ${i + 1} 类型`}
                className="w-16 shrink-0 [&>button]:!py-1 [&>button]:!px-1.5 [&>button]:!text-xs [&>button]:!rounded-lg"
              />
              <input
                className="input !py-1 !px-2 !rounded-lg text-xs flex-1 min-w-0"
                aria-label={`栏目 ${i + 1} 豆瓣标签`}
                placeholder="豆瓣标签，如 悬疑"
                maxLength={DOUBAN_TAG_MAX_LENGTH}
                value={c.tag}
                onChange={(e) => patchAt(i, { tag: e.target.value })}
              />
              <button
                type="button"
                className="shrink-0 rounded-md px-1.5 py-1 text-xs text-muted transition-colors hover:bg-hover hover:text-content disabled:opacity-30"
                aria-label={`栏目 ${i + 1} 上移`}
                onClick={() => move(i, -1)}
                disabled={i === 0}
              >
                ↑
              </button>
              <button
                type="button"
                className="shrink-0 rounded-md px-1.5 py-1 text-xs text-muted transition-colors hover:bg-hover hover:text-content disabled:opacity-30"
                aria-label={`栏目 ${i + 1} 下移`}
                onClick={() => move(i, 1)}
                disabled={i === categories.length - 1}
              >
                ↓
              </button>
              <button
                type="button"
                className="shrink-0 rounded-md px-1.5 py-1 text-xs text-muted transition-colors hover:bg-danger/10 hover:text-danger"
                aria-label={`删除栏目 ${i + 1}`}
                onClick={() => replace(categories.filter((_, j) => j !== i))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {categories.length > 0 && (
        <button
          type="button"
          className="text-[11px] text-muted hover:text-content"
          onClick={() => replace([])}
        >
          清空并恢复内置分类
        </button>
      )}
    </div>
  );
}

// —— 桌面端窗口与托盘面板 ——

function DesktopWindowPanel() {
  const { version, desktopVersion } = useAuth();
  const { toast } = useToast();
  const desktopCompact = useUiShell((s) => s.desktopCompact);
  const [prefs, setPrefs] = useState<DesktopPrefs>(DEFAULT_DESKTOP_PREFS);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void getDesktopPrefs().then((p) => {
      if (!alive) return;
      setPrefs(p);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  const updatePref = async (patch: Partial<DesktopPrefs>) => {
    const previous = prefs;
    setPrefs({ ...previous, ...patch });
    const res = await saveDesktopPrefs(patch, previous);
    setPrefs(res.prefs);
    if (res.ok) {
      toast('桌面窗口偏好已保存', 'success');
    } else {
      toast(res.error || '桌面窗口偏好保存失败，请检查配置目录权限', 'error');
    }
  };

  const onToggleCompact = async () => {
    setBusy(true);
    const next = await toggleDesktopCompact();
    setBusy(false);
    toast(next ? '已切换为置顶小窗（按 Alt+P 恢复）' : '已恢复常规窗口', 'info');
  };

  const onResetBounds = async () => {
    setBusy(true);
    const ok = await resetDesktopWindowBounds();
    setBusy(false);
    toast(ok ? '主窗口尺寸与位置已重置' : '未能连接桌面窗口桥接', ok ? 'success' : 'warning');
  };

  return (
    <section className="space-y-5">
      <SectionTitle
        title="窗口与托盘"
        hint={`LibreTV Desktop v${desktopVersion || '0.1.0'} · 内核 LibreTV v${version || '2.24.0'}`}
      />

      <div className={cn('space-y-3', loading && 'opacity-60 pointer-events-none')}>
        <SelectRow
          label="关闭主窗口时"
          description={
            prefs.closeAction === 'tray'
              ? '点击右上角 × 时隐藏到系统托盘，点击托盘图标可快速恢复'
              : '点击右上角 × 时直接结束程序并关闭本地服务'
          }
          value={prefs.closeAction}
          onChange={(v) => void updatePref({ closeAction: v === 'exit' ? 'exit' : 'tray' })}
          options={[
            { value: 'tray', label: '最小化到托盘', hint: '推荐，随时一键呼出' },
            { value: 'exit', label: '直接退出程序', hint: '同步关闭本地服务' },
          ]}
        />
        <ToggleRow
          label="隐藏到托盘时自动暂停播放"
          description="通过关闭按钮、托盘菜单或全局老板键隐藏窗口时，自动暂停当前视频与直播声音"
          checked={prefs.pauseOnHide}
          onChange={(v) => void updatePref({ pauseOnHide: v })}
        />
      </div>

      {/* 窗口快捷操作 */}
      <div className="card p-3.5 space-y-3">
        <div>
          <div className="text-sm font-medium text-content">窗口状态与布局</div>
          <div className="text-xs text-faint mt-0.5">
            窗口尺寸与位置会自动记忆；进入置顶小窗时会自动进入沉浸播片视图，退出时原样还原。
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={busy}
            onClick={() => void onToggleCompact()}
          >
            <Icon name="pin" className="w-3.5 h-3.5" />
            {desktopCompact ? '退出置顶小窗 (Alt+P)' : '切换置顶小窗 (Alt+P)'}
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={busy}
            onClick={() => void onResetBounds()}
          >
            <Icon name="desktop" className="w-3.5 h-3.5" />
            重置窗口大小与位置
          </button>
        </div>
      </div>

      {/* 桌面专属快捷键说明 */}
      <div className="card p-3.5 space-y-2">
        <div className="text-xs font-medium text-content">桌面端专属快捷键</div>
        <ul className="space-y-1.5 text-xs text-muted">
          <li className="flex items-center justify-between gap-2">
            <span>全局老板键（系统任意界面隐藏 / 呼出窗口）</span>
            <kbd className="px-1.5 py-0.5 rounded border border-line bg-chip font-mono text-[11px] text-content">
              Ctrl + Shift + F12
            </kbd>
          </li>
          <li className="flex items-center justify-between gap-2">
            <span>切换置顶小窗（16:9 迷你画中画）</span>
            <kbd className="px-1.5 py-0.5 rounded border border-line bg-chip font-mono text-[11px] text-content">
              Alt + P
            </kbd>
          </li>
          <li className="flex items-center justify-between gap-2">
            <span>系统托盘图标单击</span>
            <span className="text-faint">快速显示并聚焦主窗口</span>
          </li>
        </ul>
      </div>
    </section>
  );
}

// —— 数据源订阅面板 ——

const REFRESH_OPTIONS: DropdownOption[] = [
  { value: 'off', label: '手动', hint: '只在点 ⟳ 时同步' },
  { value: '1', label: '每天', hint: '打开应用时检查' },
  { value: '3', label: '每 3 天' },
  { value: '7', label: '每 7 天' },
  { value: '14', label: '每 14 天' },
  { value: '30', label: '每 30 天' },
];

function SourceSubscriptions() {
  const store = useAppStore();
  const { toast } = useToast();
  const [subUrl, setSubUrl] = useState('');
  const [addingSub, setAddingSub] = useState(false);
  const [syncing, setSyncing] = useState<Set<string>>(new Set());
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);

  const sync = async (url: string, isNewAdd = false) => {
    if (isNewAdd) setAddingSub(true);
    setSyncing((prev) => new Set(prev).add(url));
    try {
      const { vodCount, liveCount, stats } = await syncSourceSubscription(url);
      const detail = describeParseStats(stats, { includeSamples: false });
      const formatLabel =
        stats?.format === 'tvbox'
          ? '（TVBOX 配置）'
          : stats?.format === 'source-catalog'
            ? '（接口源列表）'
            : '';
      toast(
        `已同步 ${vodCount} 个点播源、${liveCount} 个直播源${formatLabel}${detail ? `；${detail}` : ''}`,
        'success'
      );
      if (isNewAdd) setSubUrl('');
    } catch (err) {
      toast(err instanceof Error ? err.message : '订阅同步失败', 'error');
    } finally {
      if (isNewAdd) setAddingSub(false);
      setSyncing((prev) => {
        const next = new Set(prev);
        next.delete(url);
        return next;
      });
    }
  };

  const addAndSync = () => {
    const url = subUrl.trim();
    if (!validateSourceUrl(url)) {
      toast('订阅地址需以 http:// 或 https:// 开头', 'warning');
      return;
    }
    void sync(url, true);
  };

  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState<{
    url: string;
    provider: string;
    sources: number;
    liveSources: number;
  } | null>(null);

  const publish = async () => {
    const seen = new Set<string>();
    const sources = store.selectedKeys
      .map((key) => resolveSource(store, key))
      .filter((s): s is SourceConfig => !!s && validateSourceUrl(s.url) && !isSourceDisabled(store, s.key))
      .filter((s) => {
        const key = s.url.replace(/\/+$/, '');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(({ name, url }) => ({ name, url }));

    const liveSeen = new Set<string>();
    const liveSources = allLiveSources(store)
      .filter((s) => store.liveSelectedUrls.includes(s.url))
      .filter((s) => {
        if (liveSeen.has(s.url)) return false;
        liveSeen.add(s.url);
        return true;
      })
      .map(({ name, url, epg }) => ({ name: name || hostnameOf(url), url, epg }));

    if (sources.length === 0 && liveSources.length === 0) {
      toast('没有已勾选启用的源可发布', 'warning');
      return;
    }

    setPublishing(true);
    try {
      const result = await api.publishSourceList({ name: 'LibreTV-SourceList', sources, liveSources });
      setPublished(result);
      toast(`已发布 ${result.sources} 个点播源、${result.liveSources} 个直播源到 ${result.provider}`, 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : '发布失败', 'error');
    } finally {
      setPublishing(false);
    }
  };

  const copyPublished = () => {
    if (!published) return;
    copyToClipboard(published.url).then((ok) =>
      ok ? toast('订阅链接已复制', 'success') : toast('复制失败，请手动选中复制', 'warning')
    );
  };

  const exportSources = () => {
    const all = [...store.envSources, ...store.customAPIs];
    const seen = new Set<string>();
    const sources = all
      .filter((s) => {
        const u = s.url.replace(/\/+$/, '');
        if (seen.has(u)) return false;
        seen.add(u);
        return true;
      })
      .map(({ name, url, detail, isAdult }) => ({ name, url, detail, isAdult }));

    const liveSeen = new Set<string>();
    const liveSources = [...store.liveEnvSources, ...store.liveSubscriptions]
      .filter((s) => {
        if (liveSeen.has(s.url)) return false;
        liveSeen.add(s.url);
        return true;
      })
      .map(({ name, url, epg }) => ({ name: name || hostnameOf(url), url, epg }));

    const payload = { name: 'LibreTV-SourceList', version: 2, exportedAt: Date.now(), sources, liveSources };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `LibreTV-SourceList_${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast(`已导出 ${sources.length} 个点播源、${liveSources.length} 个直播源，托管后即可被他人订阅`, 'success');
  };

  const deleteImpact = (url: string) => {
    const prefix = subKeyPrefix(url);
    return {
      vod: store.customAPIs.filter((a) => keyBelongsToSubscription(a.key, prefix)).length,
      live: store.liveSubscriptions.filter((s) => s.fromSubscriptions.includes(url)).length,
    };
  };

  return (
    <section>
      <SectionTitle
        title="数据源订阅 / 分享"
        hint="支持 LibreTV 源列表、TVBOX 配置与接口目录 JSON"
        extra={
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={exportSources}
              disabled={
                store.customAPIs.length +
                  store.envSources.length +
                  store.liveSubscriptions.length +
                  store.liveEnvSources.length ===
                0
              }
            >
              导出数据源
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => void publish()}
              disabled={publishing}
              title="把当前已勾选启用的源上传到公开粘贴板，生成可直接订阅的链接"
            >
              {publishing ? '发布中…' : '发布为链接'}
            </button>
          </div>
        }
      />

      {published && (
        <div className="mb-3 rounded-lg border border-line bg-chip/60 p-2.5">
          <div className="flex items-center gap-1.5">
            <input
              readOnly
              value={published.url}
              className="input flex-1 min-w-0 !py-1.5 text-xs"
              aria-label="已发布的订阅地址"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="btn-ghost btn-sm shrink-0" onClick={copyPublished}>
              复制
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm shrink-0"
              onClick={() => {
                setSubUrl(published.url);
                void sync(published.url, true);
              }}
            >
              直接订阅
            </button>
          </div>
          <p className="mt-1.5 text-[11px] text-faint leading-relaxed">
            已发布到 {published.provider}（{published.sources} 个点播源、{published.liveSources} 个直播源）。
            链接内容公开可读，粘贴板也可能随时清理——长期使用建议自行托管。
          </p>
        </div>
      )}

      <div className="flex gap-2 mb-3">
        <input
          className="input flex-1 min-w-0"
          placeholder="订阅地址（LibreTV 源列表或 TVBOX 配置的 JSON URL）"
          value={subUrl}
          onChange={(e) => setSubUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') addAndSync();
          }}
        />
        <button
          type="button"
          className="btn-primary btn-sm shrink-0"
          disabled={!subUrl.trim() || addingSub}
          onClick={addAndSync}
        >
          {addingSub ? '同步中…' : '订阅'}
        </button>
      </div>

      {store.subscriptions.length === 0 ? (
        <p className="text-xs text-faint leading-relaxed">
          一份订阅可同时下发点播源与直播源，支持 LibreTV 源列表与 TVBOX 配置（仅导入可直接使用的接口，Spider 类站点自动跳过）；
          「导出数据源」生成的 JSON 托管到任意 URL 即可分享给他人订阅。
        </p>
      ) : (
        <ul className="space-y-2">
          {store.subscriptions.map((sub) => {
            const vodCount = store.customAPIs.filter((a) =>
              keyBelongsToSubscription(a.key, subKeyPrefix(sub.url))
            ).length;
            const liveCount = store.liveSubscriptions.filter((s) => s.fromSubscriptions.includes(sub.url)).length;
            const isSyncing = syncing.has(sub.url);
            const paused = Boolean(
              sub.refreshDays && (sub.failStreak ?? 0) >= AUTO_REFRESH_MAX_FAIL_STREAK
            );
            const nextAt =
              sub.refreshDays && sub.lastSync ? sub.lastSync + sub.refreshDays * 86_400_000 : undefined;
            const remainingMs = nextAt ? nextAt - Date.now() : 0;
            return (
              <li
                key={sub.url}
                className={cn(
                  'bg-card rounded-lg p-3 border border-line/60 transition-colors hover:bg-hover/40',
                  sub.enabled === false && 'opacity-70'
                )}
              >
                <div className="flex items-start gap-2.5">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium text-content truncate">
                      {sub.name || hostnameOf(sub.url)}
                    </div>
                    <div className="text-xs text-faint truncate mt-0.5">
                      {sub.url}
                      {sub.lastSync && ` · 同步于 ${formatRelativeTime(sub.lastSync)}`}
                    </div>
                    <div className="mt-1.5 flex items-center gap-1 flex-wrap">
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-accent/10 text-accent">
                        点播 {vodCount}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-accent/10 text-accent">
                        直播 {liveCount}
                      </span>
                      {sub.enabled === false && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-warning/15 text-warning">
                          已停用
                        </span>
                      )}
                      {sub.lastStatus === 'error' ? (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded bg-danger/15 text-danger"
                          title={sub.lastError}
                        >
                          上次同步失败
                        </span>
                      ) : sub.lastStatus === 'ok' && sub.lastCounts ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-success/15 text-success">
                          上次导入 {sub.lastCounts.vod} 点播 / {sub.lastCounts.live} 直播
                        </span>
                      ) : null}
                    </div>
                    {sub.lastStatus === 'error' && sub.lastError && (
                      <p className="text-[11px] text-danger mt-1 break-all">{sub.lastError}</p>
                    )}
                    <div className="mt-2 flex items-center gap-1.5 flex-wrap text-[11px] text-faint">
                      <Icon name="clock" className="w-3 h-3 shrink-0" />
                      <span>自动刷新</span>
                      <Dropdown
                        value={sub.refreshDays ? String(sub.refreshDays) : 'off'}
                        onChange={(v) =>
                          store.setSubscriptionRefreshDays(sub.url, v === 'off' ? undefined : Number(v))
                        }
                        options={REFRESH_OPTIONS}
                        ariaLabel="自动刷新周期"
                        className="[&>button]:!py-0.5 [&>button]:!pl-2 [&>button]:!pr-1.5 [&>button]:text-[11px]"
                      />
                      {paused ? (
                        <span className="text-warning">
                          已暂停：连续失败 {sub.failStreak} 次，手动同步成功即恢复
                        </span>
                      ) : remainingMs > 0 ? (
                        <span>约 {Math.max(1, Math.ceil(remainingMs / 86_400_000))} 天后刷新</span>
                      ) : sub.refreshDays ? (
                        <span>下次启动时刷新</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <Switch
                      checked={sub.enabled !== false}
                      onChange={(v) => store.setSubscriptionEnabled(sub.url, v)}
                      label={sub.enabled === false ? '启用该订阅' : '停用该订阅'}
                      title={
                        sub.enabled === false
                          ? '当前已停用（其源不参与搜索），点击启用'
                          : '停用后该订阅下的源暂不参与搜索；已导入的数据与各源勾选状态都保留'
                      }
                    />
                    <button
                      type="button"
                      className="rounded-md p-2 shrink-0 text-muted transition-colors hover:bg-hover hover:text-accent disabled:opacity-40"
                      disabled={isSyncing}
                      onClick={() => void sync(sub.url)}
                      aria-label="重新同步"
                      title="重新同步（以远端列表为准，整体替换该订阅名下的点播源与直播源）"
                    >
                      {isSyncing ? <Spinner size="sm" /> : <Icon name="refresh" className="w-4 h-4" />}
                    </button>
                    <button
                      type="button"
                      className="rounded-md p-2 shrink-0 text-muted transition-colors hover:bg-hover hover:text-danger"
                      onClick={() => setPendingDelete(sub.url)}
                      aria-label="删除订阅"
                      title="删除订阅及其导入的点播源与直播源（保留收藏的频道）"
                    >
                      <Icon name="trash" className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        danger
        title="删除该订阅？"
        message={
          pendingDelete
            ? (() => {
                const impact = deleteImpact(pendingDelete);
                const parts: string[] = [];
                if (impact.vod > 0) parts.push(`${impact.vod} 个点播源`);
                if (impact.live > 0) parts.push(`${impact.live} 个直播源`);
                return parts.length > 0
                  ? `将同时删除该订阅导入的 ${parts.join(' 与 ')}；你收藏的频道会保留。`
                  : '该订阅当前未导入任何源，删除后不影响其他数据。';
              })()
            : undefined
        }
        confirmLabel="删除订阅"
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const url = pendingDelete;
          if (url) useAppStore.getState().removeSubscription(url);
          setPendingDelete(null);
          toast('订阅已删除', 'success');
        }}
      />
    </section>
  );
}

// —— 数据与本机存储面板 ——

type ConfirmClearKind = 'history' | 'skipMarks' | 'resetPrefs' | null;

function DataAndStoragePanel() {
  const store = useAppStore();
  const { toast } = useToast();
  const { verified, openLogin } = useAuth();
  const [pendingImport, setPendingImport] = useState<{ file: File; summary: string } | null>(null);
  const [confirmClear, setConfirmClear] = useState<ConfirmClearKind>(null);
  const [stats, setStats] = useState({ history: 0, searchHistory: 0, liveProbe: 0, downloads: 0 });
  const [cacheSummary, setCacheSummary] = useState<CacheSummary>({ segments: 0, bytes: 0, episodes: 0 });
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const refreshStats = useCallback(() => {
    void Promise.all([getLocalDataStats(), getCacheSummary()]).then(([s, c]) => {
      setStats(s);
      setCacheSummary(c);
    });
  }, []);

  useEffect(() => {
    refreshStats();
  }, [refreshStats]);

  const markCount = Object.keys(store.skipMarks).length;

  const doExport = async () => {
    if (verified === false) {
      openLogin();
      return;
    }
    try {
      const json = await exportConfig();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `LibreTV-Settings_${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast('配置已导出', 'success');
    } catch {
      toast('导出失败', 'error');
    }
  };

  const pickImport = async (file: File) => {
    try {
      const summary = summarizeConfig(await file.text());
      setPendingImport({ file, summary });
    } catch (err) {
      toast(err instanceof Error ? err.message : '导入失败', 'error');
    }
  };

  const confirmImport = async () => {
    if (!pendingImport) return;
    try {
      await importConfig(await pendingImport.file.text());
      setPendingImport(null);
      toast('配置导入成功，即将刷新页面', 'success');
      setTimeout(() => window.location.reload(), 1200);
    } catch (err) {
      toast(err instanceof Error ? err.message : '导入失败', 'error');
    }
  };

  const clearSearchesWithUndo = async () => {
    setBusyKey('search');
    try {
      const snapshot = await db.searchHistory.toArray();
      await clearSearchHistory();
      refreshStats();
      toast('已清空搜索历史', 'info', {
        action: {
          label: '撤销',
          onClick: () => {
            void restoreSearchHistory(snapshot).then(() => {
              refreshStats();
              toast('已恢复搜索历史', 'success');
            });
          },
        },
      });
    } finally {
      setBusyKey(null);
    }
  };

  const clearLiveProbes = async () => {
    setBusyKey('liveProbe');
    try {
      store.clearLiveProbeResults();
      await clearLiveProbeResultsDb();
      refreshStats();
      toast('已清空直播测活缓存', 'success');
    } finally {
      setBusyKey(null);
    }
  };

  const clearCache = async () => {
    setBusyKey('videoCache');
    try {
      await clearVideoCache();
      refreshStats();
      toast('已清理视频片段缓存', 'success');
    } finally {
      setBusyKey(null);
    }
  };

  const runConfirmedClear = async () => {
    const kind = confirmClear;
    setConfirmClear(null);
    if (kind === 'history') {
      await clearAllHistory();
      refreshStats();
      toast('已清空全部观看历史与播放进度', 'success');
    } else if (kind === 'skipMarks') {
      store.clearAllSkipMarks();
      toast('已清空全部跳过片段标记', 'success');
    } else if (kind === 'resetPrefs') {
      store.updateSettings({
        adFilter: true,
        autoplayNext: true,
        autoSkipSegments: true,
        volumeBoost: false,
        miniProgressBar: true,
        yellowFilter: true,
        doubanEnabled: true,
        recommendSource: 'hot-list',
        doubanCategories: [],
        imageProxyMode: 'direct',
        customImageProxy: '',
      });
      toast('已恢复默认偏好设置（你的数据源与历史均已保留）', 'success');
    }
  };

  return (
    <section className="space-y-5">
      <div>
        <SectionTitle
          title="配置导入导出"
          hint="整机备份与迁移（包含点播源、直播源、订阅、偏好设置与观看历史）"
        />
        <div className="flex gap-2">
          <button type="button" className="btn-ghost flex-1 text-xs" onClick={() => void doExport()}>
            <Icon name="download" className="w-3.5 h-3.5" />
            导出配置 (.json)
          </button>
          <label className="btn-ghost flex-1 text-xs cursor-pointer">
            <Icon name="plus" className="w-3.5 h-3.5" />
            导入配置 (.json)
            <input
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void pickImport(f);
                e.target.value = '';
              }}
            />
          </label>
        </div>
      </div>

      {/* 本机数据概览与单项清理 */}
      <div className="pt-4 border-t border-line space-y-2.5">
        <SectionTitle
          title="本机数据概览与清理"
          hint="所有数据均保存在本机，可按项独立清理"
          extra={
            <button type="button" className="btn-ghost btn-sm !text-xs" onClick={refreshStats}>
              刷新统计
            </button>
          }
        />

        <div className="divide-y divide-line rounded-xl border border-line bg-card/50 overflow-hidden">
          <StorageRow
            label="观看历史与进度"
            detail={`${stats.history} 部影片记录`}
            actionLabel="清空"
            danger
            disabled={stats.history === 0}
            onAction={() => setConfirmClear('history')}
          />
          <StorageRow
            label="搜索历史"
            detail={`${stats.searchHistory} 条关键词`}
            actionLabel="清空"
            disabled={stats.searchHistory === 0 || busyKey === 'search'}
            onAction={() => void clearSearchesWithUndo()}
          />
          <StorageRow
            label="直播频道测活缓存"
            detail={`${stats.liveProbe} 条频道探测结果`}
            actionLabel="清空"
            disabled={stats.liveProbe === 0 || busyKey === 'liveProbe'}
            onAction={() => void clearLiveProbes()}
          />
          <StorageRow
            label="视频片段本地缓存"
            detail={`${cacheSummary.segments} 个分片 · ${formatBytes(cacheSummary.bytes)} · ${cacheSummary.episodes} 集`}
            actionLabel="清理"
            disabled={cacheSummary.segments === 0 || busyKey === 'videoCache'}
            onAction={() => void clearCache()}
          />
          <StorageRow
            label="剧集跳过片段标记"
            detail={`${markCount} 部剧集`}
            actionLabel="清空"
            danger
            disabled={markCount === 0}
            onAction={() => setConfirmClear('skipMarks')}
          />
          <StorageRow
            label="偏好设置"
            detail="恢复播放、过滤、封面与首页默认项（保留数据源与历史）"
            actionLabel="恢复默认"
            onAction={() => setConfirmClear('resetPrefs')}
          />
        </div>
      </div>

      <ConfirmDialog
        open={pendingImport !== null}
        danger
        title="导入配置并覆盖当前数据？"
        message={
          pendingImport
            ? `${pendingImport.summary}。导入后将立即刷新页面，当前设备上的配置与观看历史会被覆盖。`
            : undefined
        }
        confirmLabel="导入并覆盖"
        onCancel={() => setPendingImport(null)}
        onConfirm={confirmImport}
      />

      <ConfirmDialog
        open={confirmClear !== null}
        danger={confirmClear !== 'resetPrefs'}
        title={
          confirmClear === 'history'
            ? '清空全部观看历史？'
            : confirmClear === 'skipMarks'
              ? '清空全部跳过片段标记？'
              : '恢复默认偏好设置？'
        }
        message={
          confirmClear === 'history'
            ? `将删除全部 ${stats.history} 条观看记录与分集播放进度，操作不可撤销。`
            : confirmClear === 'skipMarks'
              ? `将删除已标记的 ${markCount} 部剧集的片头/片尾/中段跳过设置。`
              : '将重置播放、过滤、封面与首页偏好为出厂默认值；你的点播源、直播源、订阅与观看历史不会被删除。'
        }
        confirmLabel={confirmClear === 'resetPrefs' ? '恢复默认' : '确认清空'}
        onCancel={() => setConfirmClear(null)}
        onConfirm={() => void runConfirmedClear()}
      />
    </section>
  );
}

function StorageRow({
  label,
  detail,
  actionLabel,
  danger,
  disabled,
  onAction,
}: {
  label: string;
  detail: string;
  actionLabel: string;
  danger?: boolean;
  disabled?: boolean;
  onAction: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
      <div className="min-w-0">
        <div className="text-xs font-medium text-content">{label}</div>
        <div className="text-[11px] text-faint truncate">{detail}</div>
      </div>
      <button
        type="button"
        disabled={disabled}
        onClick={onAction}
        className={cn(
          'btn-ghost btn-sm !text-xs shrink-0',
          danger && !disabled && 'text-danger hover:bg-danger/10 hover:text-danger'
        )}
      >
        {actionLabel}
      </button>
    </div>
  );
}

/** 校验并解析配置文件概要：先走全量校验，坏备份在选择文件阶段即拒绝，不进入覆盖确认 */
function summarizeConfig(text: string): string {
  const parsed = parseAndValidateConfigBackup(text);
  const parts: string[] = [];
  if (parsed.settingsRaw) {
    const state = (JSON.parse(parsed.settingsRaw) as { state?: Record<string, unknown> }).state ?? {};
    const vod = Array.isArray(state.customAPIs) ? state.customAPIs.length : 0;
    const live = Array.isArray(state.liveSubscriptions) ? state.liveSubscriptions.length : 0;
    const subs = Array.isArray(state.subscriptions) ? state.subscriptions.length : 0;
    parts.push(`${vod} 个点播源`, `${live} 个直播源`, `${subs} 个订阅`);
  }
  if (parsed.historyEntries) {
    parts.push(`${parsed.historyEntries.length} 条观看历史`);
  }
  return parts.length > 0 ? `该文件包含 ${parts.join('、')}` : '该文件未包含可导入的数据';
}

function SourceForm({
  visible,
  initial,
  onCancel,
  onSubmit,
}: {
  visible: boolean;
  initial?: { key: string; name: string; url: string; detail?: string; isAdult?: boolean };
  onCancel: () => void;
  onSubmit: (data: { name: string; url: string; detail?: string; isAdult?: boolean }) => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [url, setUrl] = useState(initial?.url ?? '');
  const [detail, setDetail] = useState(initial?.detail ?? '');
  const [isAdult, setIsAdult] = useState(initial?.isAdult ?? false);
  const { toast } = useToast();

  useEffect(() => {
    if (visible) {
      setName(initial?.name ?? '');
      setUrl(initial?.url ?? '');
      setDetail(initial?.detail ?? '');
      setIsAdult(initial?.isAdult ?? false);
    }
  }, [visible, initial]);

  if (!visible) return null;

  const submit = () => {
    const n = name.trim();
    const u = url.trim().replace(/\/+$/, '');
    if (!n || !u) {
      toast('请输入 API 名称和链接', 'warning');
      return;
    }
    if (!validateSourceUrl(u)) {
      toast('API 链接需以 http:// 或 https:// 开头', 'warning');
      return;
    }
    onSubmit({ name: n, url: u, detail: detail.trim() || undefined, isAdult });
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className={cn('space-y-2 border border-line rounded-lg p-3 bg-chip', !initial && 'mb-3')}
    >
      <input
        className="input w-full"
        aria-label="点播源名称"
        placeholder="名称"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <input
        className="input w-full"
        aria-label="API 地址"
        placeholder="API 地址，如 https://example.com/api.php/provide/vod"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <input
        className="input w-full"
        aria-label="详情页地址（可选）"
        placeholder="详情页地址（可选），如 https://example.com"
        value={detail}
        onChange={(e) => setDetail(e.target.value)}
      />
      <label className="flex items-center gap-2 text-xs text-muted">
        <input
          type="checkbox"
          className="h-3.5 w-3.5 accent-pink-500"
          checked={isAdult}
          onChange={(e) => setIsAdult(e.target.checked)}
        />
        标记为成人内容源（受成人过滤控制）
      </label>
      <div className="flex gap-2 justify-end">
        <button type="button" className="btn-ghost btn-sm" onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="btn-primary btn-sm">
          {initial ? '更新' : '添加'}
        </button>
      </div>
    </form>
  );
}
