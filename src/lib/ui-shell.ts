'use client';

import { create } from 'zustand';

/**
 * 全局 UI 壳层控制器（非持久化）：
 * - 统一管理设置、观看历史、下载管理、快捷键速查四个全站浮层，
 *   让首页、播放页（/watch）、直播页（/live）与各引导横幅都能一步直达目标面板；
 * - 同步活跃下载数（驱动顶栏/播放页图标角标）；
 * - 封装 Tauri 桌面端安全桥接（置顶小窗、外链系统浏览器打开、桌面窗口偏好），
 *   纯 Web 环境下全部优雅降级，不影响网页部署运行。
 */

export type SettingsPrimaryTab = 'sources' | 'prefs' | 'desktop' | 'data';
export type SettingsSecondaryTab = 'vod' | 'live' | 'subs' | 'playback' | 'image' | 'home' | 'window' | 'io';

export interface SettingsTarget {
  primary?: SettingsPrimaryTab;
  secondary?: SettingsSecondaryTab;
  /** 打开点播源或直播源面板时是否自动展开「添加」表单 */
  autoAdd?: boolean;
}

export interface DesktopPrefs {
  /** 关闭主窗口时的行为：tray=最小化到托盘，exit=直接退出 */
  closeAction: 'tray' | 'exit';
  /** 隐藏窗口到托盘时是否自动暂停视频/音频 */
  pauseOnHide: boolean;
}

export interface DesktopWindowState {
  compact: boolean;
  alwaysOnTop: boolean;
}

export const DEFAULT_DESKTOP_PREFS: DesktopPrefs = {
  closeAction: 'tray',
  pauseOnHide: true,
};

interface UiShellState {
  settingsOpen: boolean;
  settingsTarget: SettingsTarget | null;
  /** 递增序号：即使目标 tab 未变也能触发消费（如再次请求 autoAdd） */
  settingsNonce: number;
  historyOpen: boolean;
  downloadsOpen: boolean;
  shortcutsOpen: boolean;
  /** 进行中 + 排队中的下载任务数（供导航角标展示） */
  activeDownloads: number;
  /** Tauri 桌面版是否处于「置顶小窗（紧凑迷你）」状态 */
  desktopCompact: boolean;
  /** 服务端 /api/status 声明的桌面运行态 */
  isDesktopRuntime: boolean;
  desktopVersion: string | null;

  openSettings: (target?: SettingsTarget) => void;
  closeSettings: () => void;
  consumeSettingsTarget: () => void;
  openHistory: () => void;
  closeHistory: () => void;
  openDownloads: () => void;
  closeDownloads: () => void;
  openShortcuts: () => void;
  closeShortcuts: () => void;
  setActiveDownloads: (count: number) => void;
  setDesktopCompact: (compact: boolean) => void;
  setRuntimeInfo: (info: { desktop: boolean; desktopVersion: string | null }) => void;
}

export const useUiShell = create<UiShellState>((set) => ({
  settingsOpen: false,
  settingsTarget: null,
  settingsNonce: 0,
  historyOpen: false,
  downloadsOpen: false,
  shortcutsOpen: false,
  activeDownloads: 0,
  desktopCompact: false,
  isDesktopRuntime: false,
  desktopVersion: null,

  openSettings: (target) => {
    exitNativeFullscreenIfNeeded();
    set((s) => ({
      settingsOpen: true,
      settingsTarget: target ?? null,
      settingsNonce: s.settingsNonce + 1,
    }));
  },
  closeSettings: () => set({ settingsOpen: false }),
  consumeSettingsTarget: () => set({ settingsTarget: null }),
  openHistory: () => {
    exitNativeFullscreenIfNeeded();
    set({ historyOpen: true });
  },
  closeHistory: () => set({ historyOpen: false }),
  openDownloads: () => {
    exitNativeFullscreenIfNeeded();
    set({ downloadsOpen: true });
  },
  closeDownloads: () => set({ downloadsOpen: false }),
  openShortcuts: () => {
    exitNativeFullscreenIfNeeded();
    set({ shortcutsOpen: true });
  },
  closeShortcuts: () => set({ shortcutsOpen: false }),
  setActiveDownloads: (count) => set({ activeDownloads: Math.max(0, count) }),
  setDesktopCompact: (compact) => set({ desktopCompact: compact }),
  setRuntimeInfo: ({ desktop, desktopVersion }) => set({ isDesktopRuntime: desktop, desktopVersion }),
}));

/** 打开应用级弹窗/抽屉前自动退出浏览器原生全屏，防止弹窗被原生全屏顶层遮挡 */
export function exitNativeFullscreenIfNeeded(): void {
  if (typeof document === 'undefined') return;
  if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
    void document.exitFullscreen().catch(() => {});
  }
}

/** 任意位置快捷打开设置，可指定目标一级/二级页签 */
export function openSettings(target?: SettingsTarget): void {
  useUiShell.getState().openSettings(target);
}

/** 任意位置快捷打开观看历史 */
export function openHistory(): void {
  useUiShell.getState().openHistory();
}

/** 任意位置快捷打开下载管理 */
export function openDownloads(): void {
  useUiShell.getState().openDownloads();
}

/** 任意位置快捷打开快捷键速查 */
export function openShortcuts(): void {
  useUiShell.getState().openShortcuts();
}

/** 当前是否存在模态弹窗或确认框（播放器与页面快捷键需让位，避免误控后台播放） */
export function isModalDialogOpen(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]'));
}

// —— Tauri v2 原生桌面壳安全桥接（无额外 npm 依赖，直接走 __TAURI_INTERNALS__） ——

interface TauriInternals {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getTauriInternals(): TauriInternals | null {
  if (typeof window === 'undefined') return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  return internals && typeof internals.invoke === 'function' ? internals : null;
}

/** 是否运行在 Tauri WebView2 桌面壳中（客户端同步检测） */
export function hasTauriBridge(): boolean {
  return getTauriInternals() !== null;
}

export async function invokeDesktop<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T | null> {
  const tauri = getTauriInternals();
  if (!tauri) return null;
  try {
    return await tauri.invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

export type DesktopInvokeResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

/** 保留错误详情的桌面 IPC 调用，供需要向用户诚实反馈失败的写盘操作使用 */
export async function invokeDesktopResult<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<DesktopInvokeResult<T>> {
  const tauri = getTauriInternals();
  if (!tauri) {
    return { ok: false, error: '当前未连接到桌面窗口桥接，设置未能写入磁盘' };
  }
  try {
    const data = await tauri.invoke<T>(cmd, args);
    return { ok: true, data };
  } catch (err) {
    const message =
      typeof err === 'string'
        ? err
        : err instanceof Error
          ? err.message
          : '桌面偏好写入失败';
    return { ok: false, error: message || '桌面偏好写入失败' };
  }
}

/** 切换桌面置顶小窗（紧凑迷你模式），返回最新小窗状态 */
export async function toggleDesktopCompact(): Promise<boolean> {
  const res = await invokeDesktop<DesktopWindowState>('desktop_toggle_compact');
  if (res && typeof res.compact === 'boolean') {
    useUiShell.getState().setDesktopCompact(res.compact);
    return res.compact;
  }
  return useUiShell.getState().desktopCompact;
}

/** 显式设置桌面置顶小窗状态 */
export async function setDesktopCompactMode(enabled: boolean): Promise<boolean> {
  const res = await invokeDesktop<DesktopWindowState>('desktop_set_compact', { enabled });
  if (res && typeof res.compact === 'boolean') {
    useUiShell.getState().setDesktopCompact(res.compact);
    return res.compact;
  }
  return useUiShell.getState().desktopCompact;
}

/** 查询当前窗口小窗态 */
export async function syncDesktopWindowState(): Promise<void> {
  const res = await invokeDesktop<DesktopWindowState>('desktop_get_state');
  if (res && typeof res.compact === 'boolean') {
    useUiShell.getState().setDesktopCompact(res.compact);
  }
}

/** 读取桌面壳持久化偏好（关闭转托盘、隐藏自动暂停） */
export async function getDesktopPrefs(): Promise<DesktopPrefs> {
  const res = await invokeDesktop<Partial<DesktopPrefs>>('desktop_get_prefs');
  return {
    closeAction: res?.closeAction === 'exit' ? 'exit' : 'tray',
    pauseOnHide: res?.pauseOnHide !== false,
  };
}

/** 保存桌面壳偏好：严格以桌面端落盘结果为准，绝不在写盘失败时误报已保存 */
export async function saveDesktopPrefs(
  patch: Partial<DesktopPrefs>,
  base?: DesktopPrefs
): Promise<{ ok: boolean; prefs: DesktopPrefs; error?: string }> {
  const current = base ?? (await getDesktopPrefs());
  const next: DesktopPrefs = { ...current, ...patch };
  const res = await invokeDesktopResult<Partial<DesktopPrefs>>('desktop_set_prefs', { prefs: next });
  if (!res.ok) {
    return { ok: false, prefs: current, error: res.error };
  }
  return {
    ok: true,
    prefs: {
      closeAction: res.data?.closeAction === 'exit' ? 'exit' : next.closeAction,
      pauseOnHide: res.data?.pauseOnHide !== undefined ? Boolean(res.data.pauseOnHide) : next.pauseOnHide,
    },
  };
}

/** 重置主窗口尺寸与位置到默认值 */
export async function resetDesktopWindowBounds(): Promise<boolean> {
  const res = await invokeDesktop<boolean>('desktop_reset_window');
  if (res !== null) useUiShell.getState().setDesktopCompact(false);
  return res !== null;
}

/** 在系统默认浏览器中安全打开 http(s) 外链（纯 Web 环境退化为 window.open） */
export async function openExternalUrl(url: string): Promise<void> {
  if (!/^https?:\/\//i.test(url)) return;
  if (hasTauriBridge()) {
    await invokeDesktop('desktop_open_external', { url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}
