'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { ToastProvider } from './toast';
import { AuthProvider } from './auth';
import { ThemeProvider } from './theme';
import { GlobalDownloadManager } from './download-manager';
import { SourceManagerDrawer } from './source-manager';
import { HistoryPanel } from './history-panel';
import { ShortcutHelpModal } from './shortcut-help-modal';
import { useAppStore, hydrateLiveProbeResults } from '@/lib/store';
import { recoverPendingConfigImport } from '@/lib/db';
import { api, STATUS_QUERY_KEY } from '@/lib/client-api';
import { applyEnvPresets } from '@/lib/subscription-sync';
import {
  exitNativeFullscreenIfNeeded,
  hasTauriBridge,
  isModalDialogOpen,
  syncDesktopWindowState,
  toggleDesktopCompact,
  useUiShell,
} from '@/lib/ui-shell';

/**
 * 全站常驻浮层 + 全局快捷键 + 桌面置顶小窗状态桥接。
 * 放在 AuthProvider 内部，确保设置/历史面板可读取 useAuth 与 useToast，
 * 同时让不渲染 Header 的页面（如 /watch）也能随时唤起设置、历史与下载面板。
 */
function GlobalShellHost() {
  const settingsOpen = useUiShell((s) => s.settingsOpen);
  const closeSettings = useUiShell((s) => s.closeSettings);
  const historyOpen = useUiShell((s) => s.historyOpen);
  const closeHistory = useUiShell((s) => s.closeHistory);
  const desktopCompact = useUiShell((s) => s.desktopCompact);

  // 同步 .desktop-compact 根类名，供 globals.css 精确调整小窗播放器控件
  useEffect(() => {
    document.documentElement.classList.toggle('desktop-compact', desktopCompact);
    return () => {
      document.documentElement.classList.remove('desktop-compact');
    };
  }, [desktopCompact]);

  // 桌面壳状态同步：启动读取一次 + 接收 Tauri 托盘触发的小窗切换回调
  useEffect(() => {
    const win = window as unknown as { __libretvOnCompact?: (compact: boolean) => void };
    win.__libretvOnCompact = (compact: boolean) => {
      useUiShell.getState().setDesktopCompact(Boolean(compact));
    };
    if (hasTauriBridge()) {
      void syncDesktopWindowState();
    }
    return () => {
      delete win.__libretvOnCompact;
    };
  }, []);

  // 全局快捷键：Ctrl+, 设置 / Ctrl+H 历史 / Ctrl+J 下载 / Ctrl+K 或 / 聚焦搜索 / ? 快捷键表 / Alt+P 置顶小窗
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inEditable = Boolean(
        target &&
          (target.isContentEditable ||
            target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT')
      );

      // Ctrl/Cmd 组合快捷键（尽量全局可用）
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === ',') {
          e.preventDefault();
          const ui = useUiShell.getState();
          if (ui.settingsOpen) ui.closeSettings();
          else ui.openSettings();
          return;
        }
        if (key === 'k') {
          const searchEl = document.querySelector<HTMLInputElement>('[data-global-search]');
          if (searchEl) {
            e.preventDefault();
            exitNativeFullscreenIfNeeded();
            searchEl.focus();
            searchEl.select();
          }
          return;
        }
        if (key === 'h' && !inEditable) {
          e.preventDefault();
          const ui = useUiShell.getState();
          if (ui.historyOpen) ui.closeHistory();
          else ui.openHistory();
          return;
        }
        if (key === 'j' && !inEditable) {
          e.preventDefault();
          const ui = useUiShell.getState();
          if (ui.downloadsOpen) ui.closeDownloads();
          else ui.openDownloads();
          return;
        }
      }

      // Alt+P：桌面版切换置顶小窗
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'p' && hasTauriBridge()) {
        e.preventDefault();
        void toggleDesktopCompact();
        return;
      }

      if (inEditable || e.ctrlKey || e.metaKey || e.altKey) return;

      // / 聚焦搜索框（无模态窗时）
      if (e.key === '/' && !isModalDialogOpen()) {
        const searchEl = document.querySelector<HTMLInputElement>('[data-global-search]');
        if (searchEl) {
          e.preventDefault();
          exitNativeFullscreenIfNeeded();
          searchEl.focus();
        }
        return;
      }

      // ? 打开/关闭快捷键速查
      if (e.key === '?') {
        const ui = useUiShell.getState();
        if (ui.shortcutsOpen) {
          e.preventDefault();
          ui.closeShortcuts();
        } else if (!isModalDialogOpen()) {
          e.preventDefault();
          ui.openShortcuts();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <>
      <SourceManagerDrawer open={settingsOpen} onClose={closeSettings} />
      <HistoryPanel open={historyOpen} onClose={closeHistory} />
      <ShortcutHelpModal />
    </>
  );
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 60_000 },
        },
      })
  );

  // store 配置了 skipHydration：挂载后先执行配置导入中断恢复（WAL），
  // 再从 localStorage 恢复 store，保证进程中途退出后重启仍保持「设置与历史一致」。
  useEffect(() => {
    recoverPendingConfigImport()
      .catch(() => undefined)
      .then(() => useAppStore.persist.rehydrate())
      .then(() => {
        void hydrateLiveProbeResults();
        return queryClient.fetchQuery({ queryKey: STATUS_QUERY_KEY, queryFn: () => api.status() });
      })
      .then((d) => {
        if (d) {
          useUiShell.getState().setRuntimeInfo({
            desktop: Boolean(d.desktop),
            desktopVersion: d.desktopVersion ?? null,
          });
          return applyEnvPresets(d);
        }
      })
      .catch(() => {});
  }, [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <ToastProvider>
          <GlobalDownloadManager />
          <AuthProvider>
            {children}
            <GlobalShellHost />
          </AuthProvider>
        </ToastProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
