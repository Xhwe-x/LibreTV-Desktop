'use client';

import { useEffect, useRef } from 'react';
import { Icon } from './icon';
import { useFocusTrap } from './use-focus-trap';
import { useUiShell } from '@/lib/ui-shell';

interface ShortcutGroup {
  title: string;
  items: { keys: string[]; label: string }[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: '点播播放',
    items: [
      { keys: ['Space'], label: '播放 / 暂停' },
      { keys: ['←', '→'], label: '快退 / 快进 5 秒' },
      { keys: ['长按 →'], label: '临时 3 倍速快进（松手恢复）' },
      { keys: ['Shift', '←/→'], label: '快退 / 快进 30 秒' },
      { keys: ['↑', '↓'], label: '音量 +10% / -10%' },
      { keys: ['M'], label: '静音 / 取消静音' },
      { keys: ['[', ']'], label: '减慢 / 加快倍速（\\ 恢复 1x）' },
      { keys: ['0–9'], label: '跳转至 0%–90% 进度' },
      { keys: ['Alt', '←/→'], label: '上一集 / 下一集' },
      { keys: ['Shift', 'I / O'], label: '标记片头结束 / 片尾开始' },
      { keys: ['Shift', 'S / E'], label: '标记中段起点 / 中段终点' },
    ],
  },
  {
    title: '直播观看',
    items: [
      { keys: ['↑', '↓'], label: '上一台 / 下一台' },
      { keys: ['Backspace'], label: '切回上一个观看频道' },
      { keys: ['←', '→'], label: '音量 -10% / +10%' },
      { keys: ['Space'], label: '暂停 / 恢复并追齐直播' },
      { keys: ['M'], label: '静音 / 取消静音' },
      { keys: ['R'], label: '重新加载当前频道流' },
    ],
  },
  {
    title: '视图、全局与桌面',
    items: [
      { keys: ['F', 'W'], label: '系统全屏 / 网页全屏' },
      { keys: ['T'], label: '切换剧场模式（折叠/展开侧栏）' },
      { keys: ['Ctrl', 'K'], label: '聚焦搜索框（首页 / 直播页也可按 /）' },
      { keys: ['Ctrl', ','], label: '打开设置中心' },
      { keys: ['Ctrl', 'H'], label: '打开观看历史' },
      { keys: ['Ctrl', 'J'], label: '打开下载管理' },
      { keys: ['Alt', 'P'], label: '桌面置顶小窗（迷你沉浸模式）' },
      { keys: ['Ctrl', 'Shift', 'F12'], label: '全局老板键：暂停并隐藏/唤醒窗口' },
      { keys: ['?'], label: '打开 / 关闭本快捷键速查' },
    ],
  },
];

/** 全站快捷键速查弹窗（任意页面按 ? 呼出） */
export function ShortcutHelpModal() {
  const open = useUiShell((s) => s.shortcutsOpen);
  const close = useUiShell((s) => s.closeShortcuts);
  const panelRef = useRef<HTMLDivElement>(null);

  useFocusTrap(open, panelRef);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, close]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/75 p-4 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="快捷键速查"
        className="bg-surface-raised border border-line rounded-2xl w-full max-w-3xl max-h-[85vh] flex flex-col shadow-2xl animate-slide-up outline-none overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-line shrink-0">
          <div className="flex items-center gap-2">
            <Icon name="keyboard" className="w-5 h-5 text-accent" />
            <h2 className="text-base font-semibold text-content">快捷键速查</h2>
          </div>
          <button
            type="button"
            className="p-1.5 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
            onClick={close}
            aria-label="关闭"
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto scrollbar-thin grid grid-cols-1 md:grid-cols-2 gap-5">
          {SHORTCUT_GROUPS.map((group) => (
            <section
              key={group.title}
              className={group.title.includes('桌面') ? 'md:col-span-2' : undefined}
            >
              <h3 className="text-xs font-semibold uppercase tracking-wider text-accent mb-2.5">
                {group.title}
              </h3>
              <ul className="space-y-1.5">
                {group.items.map((item) => (
                  <li
                    key={item.label}
                    className="flex items-center justify-between gap-3 rounded-lg bg-card/70 border border-line/60 px-3 py-1.5 text-xs"
                  >
                    <span className="text-muted">{item.label}</span>
                    <span className="flex items-center gap-1 shrink-0">
                      {item.keys.map((k, idx) => (
                        <span key={`${k}-${idx}`} className="inline-flex items-center gap-1">
                          {idx > 0 && <span className="text-faint text-[10px]">+</span>}
                          <kbd className="rounded border border-line bg-chip px-1.5 py-0.5 font-mono text-[11px] text-content">
                            {k}
                          </kbd>
                        </span>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
