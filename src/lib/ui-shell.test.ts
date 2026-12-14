import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DESKTOP_PREFS,
  exitNativeFullscreenIfNeeded,
  saveDesktopPrefs,
  useUiShell,
} from './ui-shell';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('saveDesktopPrefs 写盘失败诚实反馈与回滚', () => {
  it('无 Tauri 桥接时返回 ok=false 与错误原因，不误报已保存', async () => {
    vi.stubGlobal('window', {});
    const res = await saveDesktopPrefs({ closeAction: 'exit' }, DEFAULT_DESKTOP_PREFS);
    expect(res.ok).toBe(false);
    expect(res.prefs).toEqual(DEFAULT_DESKTOP_PREFS);
    expect(res.error).toBeTruthy();
  });

  it('桌面端写盘抛错时返回 ok=false 并保持旧偏好不变', async () => {
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async () => {
          throw '桌面偏好写入磁盘失败：拒绝访问';
        }),
      },
    });
    const prev = { closeAction: 'tray' as const, pauseOnHide: true };
    const res = await saveDesktopPrefs({ closeAction: 'exit' }, prev);
    expect(res.ok).toBe(false);
    expect(res.prefs).toEqual(prev);
    expect(res.error).toContain('拒绝访问');
  });

  it('桌面端写盘成功时返回 ok=true 与落盘后的偏好', async () => {
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async (_cmd: string, args?: { prefs?: Record<string, unknown> }) => args?.prefs),
      },
    });
    const res = await saveDesktopPrefs({ closeAction: 'exit', pauseOnHide: false }, DEFAULT_DESKTOP_PREFS);
    expect(res.ok).toBe(true);
    expect(res.prefs).toEqual({ closeAction: 'exit', pauseOnHide: false });
  });
});

describe('exitNativeFullscreenIfNeeded', () => {
  it('处于原生全屏时主动退出全屏，避免应用弹窗被顶层遮挡', () => {
    const exitFullscreen = vi.fn(async () => {});
    vi.stubGlobal('document', { fullscreenElement: {}, exitFullscreen });
    exitNativeFullscreenIfNeeded();
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
  });

  it('非全屏状态时不调用 exitFullscreen', () => {
    const exitFullscreen = vi.fn(async () => {});
    vi.stubGlobal('document', { fullscreenElement: null, exitFullscreen });
    exitNativeFullscreenIfNeeded();
    expect(exitFullscreen).not.toHaveBeenCalled();
  });

  it('通过 store action 打开 4 个全局弹窗（Ctrl+, / Ctrl+H / Ctrl+J / ?）均会主动退出原生全屏', () => {
    const exitFullscreen = vi.fn(async () => {});
    vi.stubGlobal('document', { fullscreenElement: {}, exitFullscreen });

    const ui = useUiShell.getState();
    ui.openSettings();
    ui.closeSettings();
    ui.openHistory();
    ui.closeHistory();
    ui.openDownloads();
    ui.closeDownloads();
    ui.openShortcuts();
    ui.closeShortcuts();

    expect(exitFullscreen).toHaveBeenCalledTimes(4);
  });
});
