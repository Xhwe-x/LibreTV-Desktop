'use client';

import Link from 'next/link';
import { useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ThemeToggle } from './theme';
import { Icon, type IconName } from './icon';
import { SearchHistoryDropdown, useSearchHistory } from './search-history';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/lib/store';
import { openDownloads, openHistory, openSettings, openShortcuts, useUiShell } from '@/lib/ui-shell';

/** 顶部导航：Logo、主模块导航、搜索框（首页外）、历史、下载（带角标）、设置（零源提示点） */
export function Header({ showSearch = false }: { showSearch?: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const activeDownloads = useUiShell((s) => s.activeDownloads);
  const customCount = useAppStore((s) => s.customAPIs.length);
  const envCount = useAppStore((s) => s.envSources.length);
  const liveCount = useAppStore((s) => s.liveSubscriptions.length + s.liveEnvSources.length);
  const needsSourceSetup = customCount + envCount === 0 && liveCount === 0;

  /** 移动端（<sm）折叠菜单：窄屏放不下全部导航项与图标按钮 */
  const [menuOpen, setMenuOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchHistory = useSearchHistory(query);

  const closeMenu = () => setMenuOpen(false);

  const submitSearch = (text: string) => {
    const q = text.trim().slice(0, 100);
    if (!q) return;
    searchHistory.close();
    closeMenu();
    router.push(`/?s=${encodeURIComponent(q)}`, { scroll: false });
    searchHistory.record(q);
  };

  const pickHistory = (text: string) => {
    setQuery(text);
    submitSearch(text);
  };

  return (
    <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
      <div className="max-w-7xl mx-auto px-4 h-14 flex items-center gap-2 sm:gap-3">
        <Link href="/" aria-label="LibreTV 首页" className="flex items-center gap-2 shrink-0 group">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/icons/icon-512.png" alt="LibreTV" className="w-7 h-7 rounded-lg" />
          <span className="hidden md:inline font-bold text-sm tracking-tight brand-gradient">LibreTV</span>
        </Link>

        {/* 主导航分组：靠近 Logo 形成稳定桌面导航栏 */}
        <nav aria-label="主导航" className="hidden sm:flex items-center gap-1 ml-1">
          <HeaderLink href="/" active={pathname === '/'}>
            发现
          </HeaderLink>
          <HeaderLink href="/live" active={pathname === '/live'}>
            直播
          </HeaderLink>
          <HeaderLink href="/about" active={pathname === '/about'}>
            关于
          </HeaderLink>
        </nav>

        {showSearch && (
          <form
            className="flex-1 max-w-md hidden sm:block ml-2"
            onSubmit={(e) => {
              e.preventDefault();
              submitSearch(query);
            }}
          >
            <div ref={searchHistory.containerRef} className="relative">
              <Icon
                name="search"
                className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-faint pointer-events-none"
              />
              <input
                data-global-search
                className={cn(
                  'input w-full h-9 !pl-9 !pr-8',
                  searchHistory.visible &&
                    'rounded-b-none border-accent border-b-line bg-surface-raised focus-visible:ring-0'
                )}
                aria-label="搜索影片"
                placeholder="搜索影片... (Ctrl+K)"
                value={query}
                maxLength={100}
                onChange={(e) => {
                  setQuery(e.target.value);
                  searchHistory.resetActive();
                }}
                onFocus={searchHistory.onFocus}
                onKeyDown={(e) => searchHistory.onKeyDown(e, pickHistory)}
                role="combobox"
                aria-expanded={searchHistory.visible}
                aria-controls="header-search-history"
                aria-autocomplete="list"
                aria-activedescendant={
                  searchHistory.visible && searchHistory.activeIndex >= 0
                    ? `header-search-history-${searchHistory.activeIndex}`
                    : undefined
                }
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-full text-faint hover:text-content hover:bg-hover transition-colors"
                  onClick={() => {
                    setQuery('');
                    searchHistory.resetActive();
                  }}
                >
                  <Icon name="close" className="w-3.5 h-3.5" />
                </button>
              )}
              {searchHistory.visible && (
                <SearchHistoryDropdown
                  id="header-search-history"
                  matches={searchHistory.matches}
                  activeIndex={searchHistory.activeIndex}
                  onPick={pickHistory}
                  onRemove={searchHistory.remove}
                  onClearAll={searchHistory.clearAll}
                />
              )}
            </div>
          </form>
        )}

        {/* 占位推开右侧操作区 */}
        <div className="flex-1" />

        {/* 桌面 / 平板：右侧工具栏 */}
        <div className="hidden sm:flex items-center gap-1 shrink-0">
          <IconButton label="快捷键速查 (?)" onClick={openShortcuts}>
            <Icon name="keyboard" />
          </IconButton>
          <ThemeToggle />
          <IconButton label="观看历史 (Ctrl+H)" onClick={openHistory}>
            <Icon name="clock" />
          </IconButton>
          <IconButton
            label={activeDownloads > 0 ? `下载管理（${activeDownloads} 个进行中）` : '下载管理 (Ctrl+J)'}
            onClick={openDownloads}
            badge={activeDownloads > 0 ? activeDownloads : undefined}
          >
            <Icon name="download" />
          </IconButton>
          <IconButton
            label={needsSourceSetup ? '设置（尚未添加数据源）' : '设置 (Ctrl+,)'}
            onClick={() => openSettings()}
            dot={needsSourceSetup}
          >
            <Icon name="gear" />
          </IconButton>
        </div>

        {/* 手机：设置直接露出，其余收进汉堡菜单 */}
        <div className="sm:hidden flex items-center gap-1 shrink-0">
          <IconButton
            label="设置"
            dot={needsSourceSetup}
            onClick={() => {
              closeMenu();
              openSettings();
            }}
          >
            <Icon name="gear" />
          </IconButton>
          <IconButton
            label={menuOpen ? '关闭菜单' : '打开菜单'}
            expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <Icon name={menuOpen ? 'close' : 'menu'} />
          </IconButton>
        </div>
      </div>

      {/* 手机折叠菜单 */}
      {menuOpen && (
        <nav
          aria-label="主菜单"
          className="sm:hidden border-t border-line bg-surface/95 backdrop-blur px-3 py-2 pb-[calc(0.5rem_+_env(safe-area-inset-bottom))] animate-fade-in"
        >
          <div className="grid grid-cols-2 gap-1.5">
            <MenuRow href="/" active={pathname === '/'} icon="home" onNavigate={closeMenu}>
              发现
            </MenuRow>
            <MenuRow href="/live" active={pathname === '/live'} icon="tv" onNavigate={closeMenu}>
              直播
            </MenuRow>
            <MenuAction
              icon="clock"
              onClick={() => {
                closeMenu();
                openHistory();
              }}
            >
              观看历史
            </MenuAction>
            <MenuAction
              icon="download"
              onClick={() => {
                closeMenu();
                openDownloads();
              }}
            >
              下载管理{activeDownloads > 0 ? ` (${activeDownloads})` : ''}
            </MenuAction>
            <MenuRow href="/about" active={pathname === '/about'} icon="alert" onNavigate={closeMenu}>
              关于
            </MenuRow>
            <MenuAction
              icon="keyboard"
              onClick={() => {
                closeMenu();
                openShortcuts();
              }}
            >
              快捷键
            </MenuAction>
          </div>
          <div className="mt-1.5 flex items-center justify-between rounded-lg bg-chip px-3 py-2">
            <span className="text-xs text-muted">外观主题</span>
            <ThemeToggle />
          </div>
        </nav>
      )}
    </header>
  );
}

function HeaderLink({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      className={cn(
        'px-3 py-1.5 rounded-md text-sm font-medium transition-colors',
        active ? 'text-accent bg-accent/10' : 'text-muted hover:text-content hover:bg-hover'
      )}
    >
      {children}
    </Link>
  );
}

function IconButton({
  label,
  onClick,
  expanded,
  badge,
  dot,
  children,
}: {
  label: string;
  onClick: () => void;
  expanded?: boolean;
  badge?: number;
  dot?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className="relative p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      onClick={onClick}
    >
      {children}
      {badge !== undefined && badge > 0 && (
        <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-accent text-on-accent text-[10px] font-bold flex items-center justify-center tabular-nums shadow">
          {badge > 9 ? '9+' : badge}
        </span>
      )}
      {!badge && dot && (
        <span
          aria-hidden
          className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-accent ring-2 ring-surface animate-pulse"
        />
      )}
    </button>
  );
}

function MenuRow({
  href,
  active,
  icon,
  onNavigate,
  children,
}: {
  href: string;
  active: boolean;
  icon: IconName;
  onNavigate: () => void;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      onClick={onNavigate}
      className={cn(
        'flex items-center gap-2 rounded-lg px-3 py-2.5 text-sm transition-colors',
        active ? 'bg-accent/10 text-accent font-medium' : 'text-muted hover:bg-hover hover:text-content'
      )}
    >
      <Icon name={icon} className="w-4 h-4 shrink-0" />
      {children}
    </Link>
  );
}

function MenuAction({
  icon,
  onClick,
  children,
}: {
  icon: IconName;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-muted hover:bg-hover hover:text-content transition-colors text-left"
    >
      <Icon name={icon} className="w-4 h-4 shrink-0" />
      {children}
    </button>
  );
}
