'use client';

import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Icon } from './icon';

// —— Toast ——
// 位置避开顶部 h-14 导航栏（top-16），支持并行堆叠、鼠标悬停暂停自动消失（方便点击撤销）与手动关闭。

export type ToastType = 'error' | 'success' | 'info' | 'warning';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  /** 操作按钮，例如删除后的「撤销」或零源引导的「去配置」；点击后该条提示立即消失 */
  action?: ToastAction;
  /** 展示时长（ms）；带 action 的操作默认 6000，普通提示默认 3200 */
  duration?: number;
}

interface ToastItem {
  id: number;
  message: string;
  type: ToastType;
  action?: ToastAction;
  duration: number;
}

interface TimerState {
  timer?: ReturnType<typeof setTimeout>;
  remaining: number;
  startedAt: number;
}

interface ToastContextValue {
  toast: (message: string, type?: ToastType, options?: ToastOptions) => void;
}

const ToastContext = createContext<ToastContextValue>({ toast: () => {} });

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

// 用实心底色（-solid，深一档）：保证白字对比度达标（普通语义色配白字仅 2-3:1）
const TYPE_STYLES: Record<ToastType, string> = {
  error: 'bg-danger-solid',
  success: 'bg-success-solid',
  info: 'bg-info-solid',
  warning: 'bg-warning-solid',
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const idRef = useRef(0);
  const timersRef = useRef(new Map<number, TimerState>());

  const dismiss = useCallback((id: number) => {
    const entry = timersRef.current.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    timersRef.current.delete(id);
    setItems((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const scheduleDismiss = useCallback(
    (id: number, delayMs: number) => {
      const existing = timersRef.current.get(id);
      if (existing?.timer) clearTimeout(existing.timer);
      const safeDelay = Math.max(400, delayMs);
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setItems((prev) => prev.filter((t) => t.id !== id));
      }, safeDelay);
      timersRef.current.set(id, { timer, remaining: safeDelay, startedAt: Date.now() });
    },
    []
  );

  const pauseTimer = useCallback((id: number) => {
    const entry = timersRef.current.get(id);
    if (!entry?.timer) return;
    clearTimeout(entry.timer);
    const elapsed = Date.now() - entry.startedAt;
    entry.timer = undefined;
    entry.remaining = Math.max(800, entry.remaining - elapsed);
  }, []);

  const resumeTimer = useCallback(
    (id: number) => {
      const entry = timersRef.current.get(id);
      if (!entry || entry.timer) return;
      scheduleDismiss(id, entry.remaining);
    },
    [scheduleDismiss]
  );

  const toast = useCallback(
    (message: string, type: ToastType = 'info', options?: ToastOptions) => {
      const id = ++idRef.current;
      const duration = options?.duration ?? (options?.action ? 6000 : 3200);
      setItems((prev) => {
        const kept = prev.slice(-3);
        const dropped = prev.slice(0, Math.max(0, prev.length - 3));
        for (const d of dropped) {
          const entry = timersRef.current.get(d.id);
          if (entry?.timer) clearTimeout(entry.timer);
          timersRef.current.delete(d.id);
        }
        return [...kept, { id, message, type, action: options?.action, duration }];
      });
      scheduleDismiss(id, duration);
    },
    [scheduleDismiss]
  );

  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[100] flex flex-col gap-2 items-center pointer-events-none px-4 w-full max-w-lg">
        {items.map((t) => (
          <div
            key={t.id}
            role={t.type === 'error' ? 'alert' : 'status'}
            onMouseEnter={() => pauseTimer(t.id)}
            onMouseLeave={() => resumeTimer(t.id)}
            className={cn(
              'pl-4 pr-2.5 py-2.5 rounded-lg shadow-xl text-white text-sm max-w-md animate-slide-up',
              'flex items-center gap-2.5 pointer-events-auto border border-white/15',
              TYPE_STYLES[t.type]
            )}
          >
            <span className="leading-snug">{t.message}</span>
            {t.action && (
              <button
                type="button"
                className="shrink-0 rounded px-2 py-0.5 bg-white/15 hover:bg-white/25 text-xs font-medium transition-colors"
                onClick={() => {
                  dismiss(t.id);
                  t.action?.onClick();
                }}
              >
                {t.action.label}
              </button>
            )}
            <button
              type="button"
              aria-label="关闭提示"
              className="shrink-0 rounded p-1 text-white/75 hover:text-white hover:bg-white/15 transition-colors"
              onClick={() => dismiss(t.id)}
            >
              <Icon name="close" className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
