'use client';

import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '@/lib/store';
import { openSettings } from '@/lib/ui-shell';
import {
  SEGMENT_COLORS,
  SEGMENT_LABELS,
  endingTailSeconds,
  nudgeSegment,
  nudgeSegmentEdge,
  resolveSegment,
  validateSegment,
  withEndingTail,
  type ResolvedSegment,
  type SkipSegment,
  type SkipSegmentType,
} from '@/lib/skip-marks';
import { cn, formatTime, parseTimeInput } from '@/lib/utils';
import { useToast } from './toast';
import { Drawer } from './drawer';
import { Icon } from './icon';

interface PlayerClock {
  currentTime: number;
  duration: number;
  seek(seconds: number): void;
  pause(): void;
  isPaused(): boolean;
}

const SEGMENT_TYPES: SkipSegmentType[] = ['opening', 'middle', 'ending'];
const round1 = (v: number) => Math.round(v * 10) / 10;

function describeRange(seg: SkipSegment, range: ResolvedSegment | null): string {
  if (seg.type === 'ending') {
    const tail = endingTailSeconds(seg);
    if (tail !== null) {
      return range ? `最后 ${formatTime(tail)} · 本集 ${formatTime(range.start)} 起` : `最后 ${formatTime(tail)}`;
    }
    return `${formatTime(range?.start ?? seg.start)} → 结尾`;
  }
  const start = range?.start ?? seg.start;
  const end = range?.end ?? seg.end;
  return `${formatTime(start)} → ${formatTime(end)}`;
}

export function SkipMarkPanel({
  open,
  onClose,
  markKey,
  pendingStart,
  onPendingStart,
  getPlayerClock,
  mobileMaxHeight,
}: {
  open: boolean;
  onClose: () => void;
  markKey: string;
  pendingStart: number | null;
  onPendingStart: (start: number | null) => void;
  getPlayerClock: () => PlayerClock | null;
  mobileMaxHeight?: number;
}) {
  const mark = useAppStore((s) => s.skipMarks[markKey]);
  const setSkipMark = useAppStore((s) => s.setSkipMark);
  const setSkipMarkEnabled = useAppStore((s) => s.setSkipMarkEnabled);
  const clearSkipMark = useAppStore((s) => s.clearSkipMark);
  const autoSkipSegments = useAppStore((s) => s.autoSkipSegments);
  const { toast } = useToast();

  const segments = (mark?.segments ?? []).slice().sort((a, b) => a.start - b.start);
  const enabled = mark ? mark.enabled !== false : false;

  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [editStart, setEditStart] = useState('');
  const [editEnd, setEditEnd] = useState('');

  const clockFnRef = useRef(getPlayerClock);
  clockFnRef.current = getPlayerClock;
  const [clock, setClock] = useState({ current: 0, duration: 0, paused: true });
  useEffect(() => {
    if (!open) {
      setEditingIdx(null);
      return;
    }
    const tick = () => {
      const c = clockFnRef.current();
      setClock({
        current: c?.currentTime ?? 0,
        duration: c?.duration ?? 0,
        paused: c ? c.isPaused() : true,
      });
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [open]);

  const write = (next: SkipSegment[]) => setSkipMark(markKey, next);

  const pauseAndSnap = (): { t: number; duration: number } | null => {
    const c = getPlayerClock();
    if (!c) {
      toast('播放器尚未就绪，请稍后再试', 'warning');
      return null;
    }
    if (!c.isPaused()) c.pause();
    setClock({ current: c.currentTime, duration: c.duration, paused: true });
    return { t: round1(c.currentTime), duration: c.duration };
  };

  const tryRecord = (raw: SkipSegment, label: string, duration: number): boolean => {
    const segment = withEndingTail(raw, duration);
    const error = validateSegment(segment, duration, segments);
    if (error) {
      toast(error, 'error');
      return false;
    }
    write([...segments, segment]);
    const effect = autoSkipSegments
      ? segment.type === 'ending'
        ? '，越过起点后自动结束本集'
        : '，命中时将自动跳过'
      : segment.type === 'ending'
        ? '，命中时显示「跳过片尾」按钮'
        : '，命中时显示跳过按钮';
    const recordedTail = endingTailSeconds(segment);
    const at =
      segment.type === 'ending'
        ? recordedTail !== null
          ? `最后 ${formatTime(recordedTail)}`
          : formatTime(segment.start)
        : segment.type === 'middle'
          ? `${formatTime(segment.start)} → ${formatTime(segment.end)}`
          : formatTime(segment.end);
    toast(`已记录${label} ${at}${effect}`, 'success');
    return true;
  };

  const recordAt = (type: 'opening' | 'ending') => {
    const snap = pauseAndSnap();
    if (!snap) return;
    if (snap.t <= 0) {
      toast(type === 'opening' ? '请先播放到片头结束的位置' : '请先播放到片尾开始的位置', 'warning');
      return;
    }
    if (type === 'opening') tryRecord({ type, start: 0, end: snap.t }, '片头结束', snap.duration);
    else tryRecord({ type, start: snap.t, end: -1 }, '片尾开始', snap.duration);
  };

  const markMiddleStart = () => {
    const snap = pauseAndSnap();
    if (!snap) return;
    if (snap.t <= 0) {
      toast('请先播放到片段起点', 'warning');
      return;
    }
    onPendingStart(snap.t);
    toast(`已暂停并记录起点 ${formatTime(snap.t)}，播放到终点后点「标记中段终点」`, 'info');
  };

  const markMiddleEnd = () => {
    if (pendingStart === null) return;
    const snap = pauseAndSnap();
    if (!snap) return;
    if (snap.t <= pendingStart) {
      toast('终点需晚于起点', 'warning');
      return;
    }
    if (tryRecord({ type: 'middle', start: pendingStart, end: snap.t }, '中段片段', snap.duration)) {
      onPendingStart(null);
    }
  };

  const remove = (index: number) => {
    const seg = segments[index];
    if (!seg) return;
    const snapshot = [...segments];
    const wasDisabled = mark?.enabled === false;
    setEditingIdx(null);
    write(segments.filter((_, i) => i !== index));
    toast(`已删除${SEGMENT_LABELS[seg.type]}片段`, 'info', {
      action: {
        label: '撤销',
        onClick: () => {
          setSkipMark(markKey, snapshot);
          if (wasDisabled) setSkipMarkEnabled(markKey, false);
        },
      },
    });
  };

  const clearCurrentShow = () => {
    if (segments.length === 0) return;
    const snapshot = [...segments];
    const wasDisabled = mark?.enabled === false;
    setEditingIdx(null);
    clearSkipMark(markKey);
    toast('已清空本剧跳过标记', 'info', {
      action: {
        label: '撤销',
        onClick: () => {
          setSkipMark(markKey, snapshot);
          if (wasDisabled) setSkipMarkEnabled(markKey, false);
        },
      },
    });
  };

  const nudge = (index: number, delta: number, edge?: 'start' | 'end') => {
    const seg = segments[index];
    if (!seg) return;
    const clockNow = getPlayerClock();
    const duration = clockNow?.duration ?? 0;
    const changed = edge
      ? nudgeSegmentEdge(seg, edge, delta, duration)
      : nudgeSegment(seg, delta, duration);
    const others = segments.filter((_, i) => i !== index);
    const error = validateSegment(changed, duration, others);
    if (error) {
      toast(error, 'error');
      return;
    }
    write(segments.map((s, i) => (i === index ? changed : s)));
  };

  const beginEdit = (index: number) => {
    const seg = segments[index];
    if (!seg) return;
    const range = clock.duration > 0 ? resolveSegment(seg, clock.duration) : null;
    setEditingIdx(index);
    setEditStart(formatTime(range?.start ?? seg.start));
    setEditEnd(seg.type === 'ending' ? '' : formatTime(range?.end ?? seg.end));
  };

  const commitEdit = (index: number) => {
    const seg = segments[index];
    if (!seg) return;
    const clockNow = getPlayerClock();
    const duration = clockNow?.duration ?? 0;
    let next: SkipSegment;
    if (seg.type === 'opening') {
      const endSec = parseTimeInput(editEnd);
      if (endSec === null) {
        toast('请输入有效时间，如 01:30', 'warning');
        return;
      }
      next = { type: 'opening', start: 0, end: endSec };
    } else if (seg.type === 'ending') {
      const startSec = parseTimeInput(editStart);
      if (startSec === null) {
        toast('请输入有效时间，如 42:15', 'warning');
        return;
      }
      next = withEndingTail({ type: 'ending', start: startSec, end: -1 }, duration);
    } else {
      const sSec = parseTimeInput(editStart);
      const eSec = parseTimeInput(editEnd);
      if (sSec === null || eSec === null) {
        toast('请输入有效起止时间，如 12:30', 'warning');
        return;
      }
      next = { type: 'middle', start: sSec, end: eSec };
    }
    const others = segments.filter((_, i) => i !== index);
    const error = validateSegment(next, duration, others);
    if (error) {
      toast(error, 'error');
      return;
    }
    write(segments.map((s, i) => (i === index ? next : s)));
    setEditingIdx(null);
    toast('已更新边界时间', 'success');
  };

  const jump = (seg: SkipSegment, to: 'start' | 'end') => {
    const c = getPlayerClock();
    if (!c) {
      toast('播放器尚未就绪，请稍后再试', 'warning');
      return;
    }
    const range = resolveSegment(seg, c.duration);
    const start = range?.start ?? seg.start;
    const end = range?.end ?? (seg.type === 'ending' ? c.duration : seg.end);
    const target = to === 'start' ? start : Math.max(0, end - 1);
    c.pause();
    c.seek(target);
    setClock({ current: target, duration: c.duration, paused: true });
  };

  const currentKey = segments.find((s) => {
    const r = clock.duration > 0 ? resolveSegment(s, clock.duration) : null;
    if (clock.current < (r?.start ?? s.start)) return false;
    if (s.type === 'ending') return true;
    return clock.current < (r?.end ?? s.end);
  });

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="跳过标记"
      width="max-w-sm lg:max-w-[21rem]"
      modal={false}
      mobileSheet
      panelStyle={mobileMaxHeight ? { maxHeight: mobileMaxHeight } : undefined}
      footer={
        <div>
          <p className="mb-1.5 text-[11px] text-muted">记录（点击前自动暂停在当前画面）</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="btn-ghost btn-sm"
              title="把当前画面记为片头结束位置 (Shift+I)"
              onClick={() => recordAt('opening')}
            >
              记为片头结束
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              title="把当前画面记为片尾开始位置 (Shift+O)"
              onClick={() => recordAt('ending')}
            >
              记为片尾开始
            </button>
            {pendingStart === null ? (
              <button type="button" className="btn-ghost btn-sm" onClick={markMiddleStart}>
                标记中段起点
              </button>
            ) : (
              <>
                <button type="button" className="btn-primary btn-sm" onClick={markMiddleEnd}>
                  标记中段终点（自 {formatTime(pendingStart)}）
                </button>
                <button type="button" className="btn-ghost btn-sm" title="放弃这个起点" onClick={() => onPendingStart(null)}>
                  取消
                </button>
              </>
            )}
          </div>
        </div>
      }
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs text-muted">
            当前{' '}
            <span className="font-mono text-content">{formatTime(clock.current)}</span>
            <span className="text-muted"> / {formatTime(clock.duration)}</span>
            {clock.paused && <span className="ml-1 text-faint">· 已暂停</span>}
          </p>
          <p className="mt-1 text-[11px] text-muted">
            已标记 {segments.length} 段 · 按剧名对本剧各集与同名资源生效
          </p>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <label
            className={cn(
              'flex items-center gap-1.5 text-xs',
              mark ? 'cursor-pointer text-muted hover:text-content' : 'cursor-not-allowed text-faint'
            )}
            title={mark ? '关闭后保留标记但本剧不生效' : '还没有可开关的标记'}
          >
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-accent"
              checked={enabled}
              disabled={!mark}
              onChange={(e) => setSkipMarkEnabled(markKey, e.target.checked)}
            />
            本剧跳过
          </label>
          {segments.length > 0 && (
            <button
              type="button"
              className="text-[11px] text-faint hover:text-danger transition-colors"
              onClick={clearCurrentShow}
            >
              清空本剧
            </button>
          )}
        </div>
      </div>

      {segments.length === 0 ? (
        <p className="mt-3 rounded-lg border border-dashed border-line px-3 py-3 text-xs leading-relaxed text-muted">
          尚未标记跳过片段。播放到目标位置后，用下方按钮记录，或使用快捷键：
          Shift+I 片头结束 / Shift+O 片尾开始 / Shift+S · Shift+E 中段区间。
        </p>
      ) : (
        <ul className="mt-3 space-y-2">
          {segments.map((seg, i) => {
            const isCurrent = currentKey === seg;
            const sameTypeCount = segments.filter((s) => s.type === seg.type).length;
            const label =
              seg.type === 'middle' && sameTypeCount > 1
                ? `${SEGMENT_LABELS.middle}${segments.slice(0, i).filter((s) => s.type === 'middle').length + 1}`
                : SEGMENT_LABELS[seg.type];
            const range = clock.duration > 0 ? resolveSegment(seg, clock.duration) : null;
            const notApplied = clock.duration > 0 && !range;
            const isEditing = editingIdx === i;

            return (
              <li
                key={`${seg.type}:${seg.start}:${i}`}
                className={cn(
                  'relative rounded-lg border px-2.5 py-2 pr-8 transition-colors',
                  isCurrent ? 'border-accent/60 bg-chip/60' : 'border-line/70'
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 text-xs">
                    <span
                      aria-hidden
                      className="inline-block h-2 w-2 shrink-0 rounded-sm"
                      style={{ backgroundColor: SEGMENT_COLORS[seg.type] }}
                    />
                    <span className="text-muted">[{label}]</span>
                    <span className="font-mono text-content">{describeRange(seg, range)}</span>
                    {notApplied && <span className="shrink-0 text-[10px] text-faint">本集不生效</span>}
                  </span>
                  {isCurrent && <span className="shrink-0 text-[10px] text-accent">当前</span>}
                </div>

                {isEditing ? (
                  <form
                    className="mt-2 flex flex-wrap items-center gap-1.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      commitEdit(i);
                    }}
                  >
                    {seg.type !== 'opening' && (
                      <input
                        className="input !py-1 !px-2 text-xs font-mono w-20"
                        value={editStart}
                        onChange={(e) => setEditStart(e.target.value)}
                        placeholder="起点"
                        aria-label="起点时间"
                      />
                    )}
                    {seg.type === 'middle' && <span className="text-xs text-faint">→</span>}
                    {seg.type !== 'ending' && (
                      <input
                        className="input !py-1 !px-2 text-xs font-mono w-20"
                        value={editEnd}
                        onChange={(e) => setEditEnd(e.target.value)}
                        placeholder="终点"
                        aria-label="终点时间"
                      />
                    )}
                    <button type="submit" className="btn-primary btn-sm !py-1">
                      保存
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-sm !py-1"
                      onClick={() => setEditingIdx(null)}
                    >
                      取消
                    </button>
                  </form>
                ) : (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      title="跳到片段起点验证"
                      onClick={() => jump(seg, 'start')}
                    >
                      起点
                    </button>
                    {seg.type !== 'ending' && (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        title="跳到终点前 1 秒验证"
                        onClick={() => jump(seg, 'end')}
                      >
                        终点
                      </button>
                    )}
                    {seg.type === 'middle' ? (
                      <>
                        <button
                          type="button"
                          className="btn-ghost btn-sm !px-1.5"
                          title="起点提前 1 秒"
                          onClick={() => nudge(i, -1, 'start')}
                        >
                          起-1s
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm !px-1.5"
                          title="起点推后 1 秒"
                          onClick={() => nudge(i, 1, 'start')}
                        >
                          起+1s
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm !px-1.5"
                          title="终点提前 1 秒"
                          onClick={() => nudge(i, -1, 'end')}
                        >
                          终-1s
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm !px-1.5"
                          title="终点推后 1 秒"
                          onClick={() => nudge(i, 1, 'end')}
                        >
                          终+1s
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          title="边界提前 1 秒"
                          onClick={() => nudge(i, -1)}
                        >
                          -1s
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          title="边界推后 1 秒"
                          onClick={() => nudge(i, 1)}
                        >
                          +1s
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn-ghost btn-sm !px-1.5"
                      title="手动输入精确时间 (mm:ss)"
                      onClick={() => beginEdit(i)}
                    >
                      <Icon name="edit" className="w-3 h-3" />
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  className="absolute right-0.5 top-0.5 rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-danger"
                  title="删除（可在提示中撤销）"
                  aria-label={`删除${label}片段`}
                  onClick={() => remove(i)}
                >
                  <Icon name="close" className="h-3.5 w-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {/* 全局开关：直达偏好设置 */}
      <div className="mt-3 rounded-lg border border-line bg-surface px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted">全局 · 自动跳过片段</span>
          <span className={cn('text-xs font-medium', autoSkipSegments ? 'text-accent' : 'text-muted')}>
            {autoSkipSegments ? '已开启' : '已关闭'}
          </span>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-muted">
          {autoSkipSegments
            ? '命中片头/中段自动跳段，片尾结束本集（是否连播看「自动连播」）。'
            : '命中片段只显示按钮，不自动跳。'}
        </p>
        <button
          type="button"
          className="mt-1.5 text-[11px] text-accent hover:underline"
          onClick={() => openSettings({ primary: 'prefs', secondary: 'playback' })}
        >
          前往「设置 → 播放与过滤」修改 →
        </button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
        <span>进度条色带：</span>
        {SEGMENT_TYPES.map((t) => (
          <span key={t} className="inline-flex items-center gap-1">
            <span
              aria-hidden
              className="inline-block h-2 w-2 rounded-sm"
              style={{ backgroundColor: SEGMENT_COLORS[t] }}
            />
            {SEGMENT_LABELS[t]}
          </span>
        ))}
        <span className="w-full">跳过时播放器顶部会出现「撤销」，可回退刚跳过的那一次。</span>
      </div>
    </Drawer>
  );
}
