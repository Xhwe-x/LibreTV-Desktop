'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Drawer } from './drawer';
import { Icon } from './icon';
import { useToast } from './toast';
import { useAuth } from './auth';
import { db, type DownloadStatus, type DownloadTaskEntry } from '@/lib/db';
import {
  PauseResumeController,
  clearDownloadChunks,
  runDownloadJob,
  supportsChunkCache,
  type DownloadProgress,
} from '@/lib/m3u8-downloader';
import {
  loadDownloadSettings,
  saveDownloadSettings,
  type DownloadFormat,
} from '@/lib/download-settings';
import {
  createMemoryTarget,
  detectSavingCapability,
  pickSaveTarget,
  releaseSavedBlob,
  triggerBrowserDownload,
  type SaveTarget,
} from '@/lib/download-saver';
import { Switch } from './settings-shared';
import { openDownloads, useUiShell } from '@/lib/ui-shell';
import {
  reconcileStaleDownloadStatus,
  shouldCommitDownloadCompletion,
} from '@/lib/playback-guards';
import { cn } from '@/lib/utils';

/**
 * 全局下载管理器（UI 采用本站 Drawer 模式，状态与 useUiShell 联动）：
 * - 入口：顶栏 / 播放页下载按钮（角标实时反映进行中 + 排队任务数）、播放页/详情弹窗批量入队；
 * - 并发：全局最多同时进行 3 个任务，其余排队（waiting）；
 * - 独立目标表：使用 taskId → SaveTarget 的 Map 管理待启任务的保存目标，避免多集同时入队互覆；
 * - 真暂停/继续：在途任务暂停后点击继续直接恢复 PauseResumeController，无需重新选文件；
 * - 实时速率与阶段反馈：展示百分比、阶段（解析中 / 下载中 / 转封装中）与估算速率。
 */

const MAX_CONCURRENT_DOWNLOADS = 3;
const PROGRESS_PERSIST_INTERVAL_MS = 1000;
const ADD_TASK_EVENT = 'libretv:add-download';
const SHOW_MANAGER_EVENT = 'libretv:show-download-manager';
export const DOWNLOADS_UPDATED_EVENT = 'libretv:downloads-updated';

export interface AddDownloadPayload {
  url: string;
  title: string;
  format?: DownloadFormat;
}

interface RunningHandle {
  abort: AbortController;
  pause: PauseResumeController;
  target: SaveTarget;
}

interface LiveTaskMeta {
  stage: 'parsing' | 'downloading' | 'processing';
  speedBps: number;
  errorMsg?: string;
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  if (bps >= 1024) return `${Math.round(bps / 1024)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

export function DownloadManager({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const { desktop } = useAuth();
  const [tasks, setTasks] = useState<DownloadTaskEntry[]>([]);
  const [capability, setCapability] = useState<'fs-access' | 'memory'>('memory');
  const [chunkCache, setChunkCache] = useState(true);
  const [proxy, setProxy] = useState(false);
  const [defaultFormat, setDefaultFormat] = useState<DownloadFormat>('MP4');
  const [liveMeta, setLiveMeta] = useState<Record<string, LiveTaskMeta>>({});

  // 用 ref 镜像设置，确保「改用本机代理重试」等即时触发场景不会读到过期闭包值
  const proxyRef = useRef(false);
  const defaultFormatRef = useRef<DownloadFormat>('MP4');
  const pickingRef = useRef(false);

  const running = useRef(new Map<string, RunningHandle>());
  /** 待启动任务的保存目标（按 taskId 隔离，彻底解决批量入队互相覆盖的问题） */
  const pendingTargets = useRef(new Map<string, SaveTarget>());
  /** 内存聚合任务完成后的保存目标（taskId → target） */
  const savedTargets = useRef(new Map<string, SaveTarget>());

  const refresh = useCallback(() => {
    void db.downloads.orderBy('createdAt').reverse().toArray().then(setTasks);
  }, []);

  // 同步活跃任务数到全局顶栏角标
  useEffect(() => {
    const active = tasks.filter((t) => t.status === 'downloading' || t.status === 'waiting').length;
    useUiShell.getState().setActiveDownloads(active);
  }, [tasks]);

  // 刷新/重启恢复：把无活跃内存句柄且无保存目标的 downloading / waiting 任务校正为 paused，
  // 防止刷新后任务永远卡在「下载中」或打开抽屉时无目标启动报错
  const reconcileStaleTasks = useCallback(async () => {
    const all = await db.downloads.toArray();
    const now = Date.now();
    const fixes: Promise<number>[] = [];
    for (const t of all) {
      const nextStatus = reconcileStaleDownloadStatus(
        t.status,
        running.current.has(t.id),
        pendingTargets.current.has(t.id)
      );
      if (nextStatus !== t.status) {
        fixes.push(db.downloads.update(t.id, { status: nextStatus, updatedAt: now }));
      }
    }
    if (fixes.length > 0) await Promise.all(fixes);
    refresh();
  }, [refresh]);

  // 挂载时读取下载设置并校正上次刷新中断的遗留任务
  useEffect(() => {
    const settings = loadDownloadSettings();
    setProxy(settings.proxy);
    proxyRef.current = settings.proxy;
    setDefaultFormat(settings.defaultFormat);
    defaultFormatRef.current = settings.defaultFormat;
    void reconcileStaleTasks();
  }, [reconcileStaleTasks]);

  const updateEntry = useCallback(
    async (id: string, patch: Partial<DownloadTaskEntry>) => {
      await db.downloads.update(id, { ...patch, updatedAt: Date.now() });
      refresh();
    },
    [refresh]
  );

  // —— 任务启动：取回该 taskId 专属保存目标 → runDownloadJob ——
  const startTask = useCallback(
    async (entry: DownloadTaskEntry) => {
      if (running.current.has(entry.id)) return;
      const abort = new AbortController();
      const pause = new PauseResumeController();
      const preset = pendingTargets.current.get(entry.id);
      pendingTargets.current.delete(entry.id);
      const target: SaveTarget =
        preset ?? {
          kind: 'memory',
          filename: '',
          write: async () => {
            throw new Error('保存位置已失效，请点击「继续」重新选择');
          },
          close: async () => {},
          abort: async () => {},
          savedUrl: () => null,
        };
      running.current.set(entry.id, { abort, pause, target });
      setLiveMeta((prev) => ({
        ...prev,
        [entry.id]: { stage: 'parsing', speedBps: 0 },
      }));
      await updateEntry(entry.id, { status: 'downloading' });
      const savedToDisk = target.kind === 'fs';

      let lastPersistAt = 0;
      let sampleAt = Date.now();
      let sampleBytes = 0;
      let emaSpeed = 0;

      const onProgress = (p: DownloadProgress) => {
        if (abort.signal.aborted) return;
        const status: DownloadStatus =
          p.status === 'done' ? 'completed' : p.status === 'error' ? 'error' : 'downloading';
        const now = Date.now();

        // 计算滑动估算下载速率
        if (p.status === 'downloading' && typeof p.bytes === 'number') {
          const dt = (now - sampleAt) / 1000;
          if (dt >= 0.6) {
            const deltaBytes = Math.max(0, p.bytes - sampleBytes);
            const instant = deltaBytes / dt;
            emaSpeed = emaSpeed > 0 ? emaSpeed * 0.6 + instant * 0.4 : instant;
            sampleAt = now;
            sampleBytes = p.bytes;
          }
        }

        const stage: LiveTaskMeta['stage'] =
          p.status === 'processing'
            ? 'processing'
            : p.total === 0
              ? 'parsing'
              : 'downloading';

        setLiveMeta((prev) => ({
          ...prev,
          [entry.id]: {
            stage,
            speedBps: stage === 'downloading' ? emaSpeed : 0,
          },
        }));

        const patch: Partial<DownloadTaskEntry> =
          status === 'completed'
            ? { finished: p.current, total: p.total, status, savedToDisk }
            : { finished: p.current, total: p.total, status };
        setTasks((prev) => prev.map((t) => (t.id === entry.id ? { ...t, ...patch } : t)));
        if (p.status === 'downloading' && now - lastPersistAt < PROGRESS_PERSIST_INTERVAL_MS) return;
        lastPersistAt = now;
        void db.downloads.update(entry.id, { ...patch, updatedAt: now });
      };

      const job = runDownloadJob({
        taskId: entry.id,
        url: entry.url,
        title: entry.title,
        format: entry.format,
        signal: abort.signal,
        pause,
        proxy: proxyRef.current,
        onProgress,
        target,
      });

      void job
        .then(async () => {
          // 关键：runDownloadJob 遇到 signal.aborted 时正常返回而非 reject；
          // 必须先校验 aborted 与数据库记录仍存在，彻底杜绝取消任务误报「下载成功」
          const recordExists = Boolean(await db.downloads.get(entry.id));
          if (!shouldCommitDownloadCompletion({ aborted: abort.signal.aborted, recordExists })) {
            return;
          }
          if (!savedToDisk && target.savedUrl()) savedTargets.current.set(entry.id, target);
          await updateEntry(entry.id, { status: 'completed', savedToDisk });
          setLiveMeta((prev) => {
            const next = { ...prev };
            delete next[entry.id];
            return next;
          });
          void clearDownloadChunks(entry.id);
          toast(
            savedToDisk
              ? `《${entry.title}》已保存到所选位置`
              : `《${entry.title}》已生成，请在下载列表中确认；未保存可点「保存到设备」`,
            'success'
          );
        })
        .catch(async (err: Error) => {
          const recordExists = Boolean(await db.downloads.get(entry.id));
          if (!shouldCommitDownloadCompletion({ aborted: abort.signal.aborted, recordExists })) {
            return;
          }
          const errMsg = err instanceof Error ? err.message : '下载失败';
          setLiveMeta((prev) => ({
            ...prev,
            [entry.id]: { stage: 'downloading', speedBps: 0, errorMsg: errMsg },
          }));
          await updateEntry(entry.id, { status: 'error' });
          toast(`《${entry.title}》下载失败：${errMsg}`, 'error');
        })
        .finally(() => {
          running.current.delete(entry.id);
          scheduleNext();
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [toast, updateEntry]
  );

  // —— 全局并发调度 ——
  const scheduleNext = useCallback(() => {
    void (async () => {
      const runningCount = running.current.size;
      if (runningCount >= MAX_CONCURRENT_DOWNLOADS) return;
      const all = await db.downloads.orderBy('createdAt').toArray();
      const waiting = all.filter(
        (t) =>
          t.status === 'waiting' &&
          !running.current.has(t.id) &&
          pendingTargets.current.has(t.id)
      );
      for (const entry of waiting.slice(0, MAX_CONCURRENT_DOWNLOADS - runningCount)) {
        void startTask(entry);
      }
    })();
  }, [startTask]);

  // —— 事件：新增任务（支持单集手势选路径 + 批量连续入队） ——
  useEffect(() => {
    const onAdd = (e: Event) => {
      const detail = (e as CustomEvent<AddDownloadPayload>).detail;
      if (!detail?.url || !detail?.title) return;
      if (!supportsChunkCache()) {
        toast('当前环境不支持下载缓存（需通过 HTTPS 或本地桌面端访问），无法下载', 'error');
        return;
      }
      void (async () => {
        const format = detail.format ?? defaultFormatRef.current;
        const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const filename = `${detail.title}.${format.toLowerCase()}`;
        const entry: DownloadTaskEntry = {
          id,
          url: detail.url,
          title: detail.title,
          format,
          status: 'waiting',
          finished: 0,
          total: 0,
          errorNum: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };

        // 批量连续入队时若已有文件选择器正在打开，后续集直接走内存聚合，避免并发弹窗冲突
        let target: SaveTarget;
        if (pickingRef.current) {
          target = createMemoryTarget(filename);
        } else {
          pickingRef.current = true;
          try {
            target = await pickSaveTarget(filename);
          } catch (err) {
            if (err instanceof Error && err.message.includes('取消')) {
              toast('已取消下载', 'info');
              return;
            }
            target = createMemoryTarget(filename);
          } finally {
            pickingRef.current = false;
          }
        }

        pendingTargets.current.set(id, target);
        await db.downloads.put(entry);
        refresh();
        scheduleNext();
        toast(`《${detail.title}》已加入下载队列`, 'success');
      })();
    };

    window.addEventListener(ADD_TASK_EVENT, onAdd);
    return () => window.removeEventListener(ADD_TASK_EVENT, onAdd);
  }, [refresh, scheduleNext, toast]);

  // 抽屉打开时刷新保存能力、设置与列表，并自愈任何残留状态
  useEffect(() => {
    if (!isOpen) return;
    setCapability(detectSavingCapability());
    setChunkCache(supportsChunkCache());
    const settings = loadDownloadSettings();
    setProxy(settings.proxy);
    proxyRef.current = settings.proxy;
    setDefaultFormat(settings.defaultFormat);
    defaultFormatRef.current = settings.defaultFormat;
    void reconcileStaleTasks().then(() => scheduleNext());
  }, [isOpen, reconcileStaleTasks, scheduleNext]);

  const onToggleProxy = (next: boolean) => {
    const saved = saveDownloadSettings({ proxy: next });
    setProxy(saved.proxy);
    proxyRef.current = saved.proxy;
    toast(
      saved.proxy
        ? desktop
          ? '已开启本机代理下载，新任务将绕过跨域与防盗链'
          : '已开启下载中转，新任务经服务器转发'
        : '已关闭代理下载，新任务直连源站',
      'info'
    );
  };

  const onChangeFormat = (next: DownloadFormat) => {
    const saved = saveDownloadSettings({ defaultFormat: next });
    setDefaultFormat(saved.defaultFormat);
    defaultFormatRef.current = saved.defaultFormat;
    toast(`新任务默认输出格式已设为 ${saved.defaultFormat}`, 'info');
  };

  const onPauseResume = async (entry: DownloadTaskEntry) => {
    const handle = running.current.get(entry.id);
    if (handle && entry.status === 'downloading') {
      handle.pause.pause();
      await updateEntry(entry.id, { status: 'paused' });
      return;
    }
    // 修复：在途任务被暂停时，直接恢复同一个 PauseResumeController，无需重新选保存位置
    if (handle && entry.status === 'paused') {
      handle.pause.resume();
      await updateEntry(entry.id, { status: 'downloading' });
      return;
    }
    // 兜底：若状态漂移为 downloading 却无在途句柄，归位为 paused 并引导重选保存目标
    if (
      entry.status === 'downloading' ||
      entry.status === 'paused' ||
      entry.status === 'waiting' ||
      entry.status === 'error'
    ) {
      if (entry.status === 'waiting' && pendingTargets.current.has(entry.id)) {
        scheduleNext();
        return;
      }
      try {
        const target = await pickSaveTarget(`${entry.title}.${entry.format.toLowerCase()}`);
        pendingTargets.current.set(entry.id, target);
        await updateEntry(entry.id, { status: 'waiting' });
        scheduleNext();
      } catch (err) {
        if (err instanceof Error && err.message.includes('取消')) toast('已取消', 'info');
      }
    }
  };

  /** 失败任务在未开启代理时，一键切换为代理并立即重试 */
  const onRetryWithProxy = async (entry: DownloadTaskEntry) => {
    const saved = saveDownloadSettings({ proxy: true });
    setProxy(saved.proxy);
    proxyRef.current = saved.proxy;
    try {
      const target = await pickSaveTarget(`${entry.title}.${entry.format.toLowerCase()}`);
      pendingTargets.current.set(entry.id, target);
      await updateEntry(entry.id, { status: 'waiting' });
      scheduleNext();
      toast(
        desktop ? `已开启本机代理，正在重试《${entry.title}》` : `已开启中转代理，正在重试《${entry.title}》`,
        'info'
      );
    } catch (err) {
      if (err instanceof Error && err.message.includes('取消')) toast('已取消', 'info');
    }
  };

  const onPauseAll = async () => {
    const targets = tasks.filter((t) => t.status === 'downloading' && running.current.has(t.id));
    if (targets.length === 0) return;
    for (const t of targets) {
      running.current.get(t.id)?.pause.pause();
      await db.downloads.update(t.id, { status: 'paused', updatedAt: Date.now() });
    }
    refresh();
    toast(`已暂停 ${targets.length} 个进行中的任务`, 'info');
  };

  const onResumeAll = async () => {
    let resumedInPlace = 0;
    for (const t of tasks) {
      if (t.status === 'paused' && running.current.has(t.id)) {
        running.current.get(t.id)?.pause.resume();
        await db.downloads.update(t.id, { status: 'downloading', updatedAt: Date.now() });
        resumedInPlace++;
      }
    }
    refresh();
    scheduleNext();
    if (resumedInPlace > 0) {
      toast(`已继续 ${resumedInPlace} 个任务`, 'info');
    } else {
      const needPick = tasks.filter((t) => t.status === 'paused' && !running.current.has(t.id)).length;
      if (needPick > 0) {
        toast(`有 ${needPick} 个刷新前暂停的任务，请逐条点击「继续」重新选择保存位置`, 'info');
      }
    }
  };

  const onClearCompleted = async () => {
    const done = tasks.filter((t) => t.status === 'completed');
    if (done.length === 0) return;
    const safeToClear = done.filter((t) => t.savedToDisk !== false || !savedTargets.current.has(t.id));
    const keptUnsaved = done.length - safeToClear.length;
    for (const t of safeToClear) {
      await clearDownloadChunks(t.id);
      await db.downloads.delete(t.id);
    }
    refresh();
    if (keptUnsaved > 0) {
      toast(
        safeToClear.length > 0
          ? `已清理 ${safeToClear.length} 条记录；保留 ${keptUnsaved} 条待确认保存的任务`
          : `仍有 ${keptUnsaved} 条待确认保存的任务，确认保存后再单独删除`,
        'info'
      );
    } else {
      toast(`已清理 ${safeToClear.length} 条已完成记录`, 'success');
    }
  };

  const onResave = (entry: DownloadTaskEntry) => {
    const target = savedTargets.current.get(entry.id);
    const url = target?.savedUrl();
    if (!target || !url) {
      toast('暂存数据已失效，请重新下载', 'error');
      return;
    }
    triggerBrowserDownload(url, target.filename || `${entry.title}.${entry.format.toLowerCase()}`);
    toast(`已再次把《${entry.title}》交给浏览器保存，请在下载列表中确认`, 'info');
  };

  const onRedownload = async (entry: DownloadTaskEntry) => {
    try {
      const target = await pickSaveTarget(`${entry.title}.${entry.format.toLowerCase()}`);
      pendingTargets.current.set(entry.id, target);
      savedTargets.current.delete(entry.id);
      await updateEntry(entry.id, { status: 'waiting', finished: 0 });
      scheduleNext();
      toast(`《${entry.title}》已重新加入下载队列`, 'success');
    } catch (err) {
      if (err instanceof Error && err.message.includes('取消')) toast('已取消', 'info');
    }
  };

  const onCancel = async (entry: DownloadTaskEntry) => {
    const handle = running.current.get(entry.id);
    if (handle) {
      handle.abort.abort();
      // 唤醒处于暂停态的 worker 使其立刻退出，并中止未关闭的写入流
      handle.pause.destroy();
      void handle.target.abort().catch(() => {});
      running.current.delete(entry.id);
    }
    const queuedTarget = pendingTargets.current.get(entry.id);
    if (queuedTarget) {
      void queuedTarget.abort().catch(() => {});
      pendingTargets.current.delete(entry.id);
    }
    const pending = savedTargets.current.get(entry.id);
    if (pending) {
      releaseSavedBlob(pending);
      savedTargets.current.delete(entry.id);
    }
    setLiveMeta((prev) => {
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    await clearDownloadChunks(entry.id);
    await db.downloads.delete(entry.id);
    refresh();
    toast(
      pending
        ? `《${entry.title}》已删除记录，未确认保存的暂存内容同时丢弃`
        : entry.status === 'completed' || entry.status === 'error'
          ? `《${entry.title}》已删除下载记录`
          : `《${entry.title}》已取消下载`,
      'info'
    );
  };

  const statusLabel: Record<DownloadTaskEntry['status'], string> = {
    waiting: '排队中',
    downloading: '下载中',
    paused: '已暂停',
    completed: '已完成',
    error: '失败',
  };

  const entryLabel = (t: DownloadTaskEntry) => {
    if (t.status === 'completed' && t.savedToDisk === false) return '已生成，待保存';
    if (t.status === 'downloading') {
      const meta = liveMeta[t.id];
      if (meta?.stage === 'parsing') return '解析播放列表…';
      if (meta?.stage === 'processing') return '封装写出中…';
    }
    return statusLabel[t.status];
  };

  const counts = useMemo(() => {
    let downloading = 0;
    let pausedResumable = 0;
    let completed = 0;
    for (const t of tasks) {
      if (t.status === 'downloading') downloading++;
      if (t.status === 'paused' && running.current.has(t.id)) pausedResumable++;
      if (t.status === 'completed') completed++;
    }
    return { downloading, pausedResumable, completed };
  }, [tasks]);

  return (
    <Drawer open={isOpen} onClose={onClose} title="下载管理" width="max-w-lg" mobileFull>
      <div className="space-y-3">
        {/* 下载选项卡片：代理模式 + 默认输出格式 */}
        <div className="card p-3 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm text-content">
                {desktop ? '经本机代理下载（推荐）' : '经服务器中转下载'}
              </p>
              <p className="text-xs text-faint mt-0.5 leading-relaxed">
                {desktop
                  ? '播放列表与分片经本机 127.0.0.1 服务转发，绕过跨域与防盗链拦截，不消耗外部带宽。仅对之后开始的任务生效。'
                  : '直连被跨域 / 防盗链 / 混合内容拦下时开启：整集流量（含分片与密钥）经服务器转发，带宽由部署者承担。仅对之后开始的任务生效。'}
              </p>
            </div>
            <Switch
              checked={proxy}
              onChange={onToggleProxy}
              label={desktop ? '经本机代理下载' : '经服务器中转下载'}
            />
          </div>

          <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-line/70">
            <div className="min-w-0">
              <span className="text-xs text-content">默认输出格式</span>
              <span className="ml-2 text-[11px] text-faint">
                {defaultFormat === 'MP4' ? '兼容性最好' : '无需转封装，写入略快'}
              </span>
            </div>
            <div className="inline-flex rounded-lg bg-chip p-0.5 shrink-0">
              {(['MP4', 'TS'] as const).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => onChangeFormat(fmt)}
                  className={cn(
                    'px-2.5 py-1 rounded-md text-xs transition-colors',
                    defaultFormat === fmt
                      ? 'bg-surface-raised text-accent font-medium shadow-sm'
                      : 'text-muted hover:text-content'
                  )}
                >
                  {fmt}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* 环境能力说明 + 批量工具栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-faint">
            {capability === 'fs-access' ? '磁盘直写' : '内存聚合'}
            {chunkCache ? ' · 断点续传' : ' · 无断点缓存'} · 并发{' '}
            {Math.min(running.current.size, MAX_CONCURRENT_DOWNLOADS)}/{MAX_CONCURRENT_DOWNLOADS}
          </p>
          {tasks.length > 0 && (
            <div className="flex items-center gap-1.5">
              {counts.downloading > 0 && (
                <button
                  type="button"
                  className="btn-ghost btn-sm !text-xs"
                  onClick={() => void onPauseAll()}
                >
                  全部暂停
                </button>
              )}
              {counts.pausedResumable > 0 && (
                <button
                  type="button"
                  className="btn-ghost btn-sm !text-xs"
                  onClick={() => void onResumeAll()}
                >
                  全部继续
                </button>
              )}
              {counts.completed > 0 && (
                <button
                  type="button"
                  className="btn-ghost btn-sm !text-xs"
                  onClick={() => void onClearCompleted()}
                >
                  清理已完成
                </button>
              )}
            </div>
          )}
        </div>

        {tasks.length === 0 && (
          <div className="py-12 text-center text-sm text-faint">
            暂无下载任务。在详情弹窗或播放页选择剧集点击下载即可开始。
          </div>
        )}

        {tasks.map((t) => {
          const meta = liveMeta[t.id];
          const pct = t.total > 0 ? Math.min(100, Math.round((t.finished / t.total) * 100)) : 0;
          const speedText = t.status === 'downloading' && meta ? formatSpeed(meta.speedBps) : '';
          return (
            <div key={t.id} className="card p-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-content truncate">{t.title}</p>
                  <p className="text-xs text-faint mt-0.5 tabular-nums">
                    <span className="text-muted">{t.format.toUpperCase()}</span> ·{' '}
                    <span
                      className={cn(
                        t.status === 'error' && 'text-danger',
                        t.status === 'completed' && t.savedToDisk !== false && 'text-success',
                        t.status === 'downloading' && 'text-accent'
                      )}
                    >
                      {entryLabel(t)}
                    </span>
                    {t.total > 0 && (t.status === 'downloading' || t.status === 'paused') && (
                      <>
                        {' '}
                        · {pct}% ({t.finished}/{t.total})
                      </>
                    )}
                    {speedText && <> · {speedText}</>}
                  </p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {t.status === 'downloading' && (
                    <button
                      type="button"
                      className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                      onClick={() => void onPauseResume(t)}
                    >
                      暂停
                    </button>
                  )}
                  {(t.status === 'paused' || t.status === 'waiting' || t.status === 'error') && (
                    <button
                      type="button"
                      className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                      onClick={() => void onPauseResume(t)}
                    >
                      {t.status === 'error' ? '重试' : '继续'}
                    </button>
                  )}
                  {t.status === 'completed' && t.savedToDisk === false && savedTargets.current.has(t.id) && (
                    <button
                      type="button"
                      className="px-2 py-1 rounded bg-accent/15 hover:bg-accent/25 text-xs text-accent font-medium transition-colors"
                      onClick={() => onResave(t)}
                    >
                      保存到设备
                    </button>
                  )}
                  {t.status === 'completed' && t.savedToDisk === false && !savedTargets.current.has(t.id) && (
                    <button
                      type="button"
                      className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                      onClick={() => void onRedownload(t)}
                    >
                      重新下载
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="删除下载任务"
                    className="p-1.5 rounded bg-chip hover:bg-hover text-muted hover:text-danger transition-colors"
                    onClick={() => void onCancel(t)}
                  >
                    <Icon name="close" className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {t.status === 'error' && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-danger/10 px-2.5 py-1.5 text-xs">
                  <span className="text-danger/90 truncate flex-1 min-w-0" title={meta?.errorMsg}>
                    {meta?.errorMsg || '下载中断或源站拦截，可重试或开启代理'}
                  </span>
                  {!proxy && (
                    <button
                      type="button"
                      className="shrink-0 font-medium text-accent hover:underline"
                      onClick={() => void onRetryWithProxy(t)}
                    >
                      {desktop ? '改用本机代理重试' : '改用代理重试'}
                    </button>
                  )}
                </div>
              )}

              {t.status === 'completed' && t.savedToDisk === false && (
                <p className="text-xs text-faint">
                  {savedTargets.current.has(t.id)
                    ? '内存聚合无法确认是否落盘：请在下载列表中核对，未保存成功可再点「保存到设备」。'
                    : '暂存内容已随页面刷新丢失，需要整集重新下载。'}
                </p>
              )}

              {(t.status === 'downloading' || t.status === 'paused' || t.status === 'completed') && t.total > 0 && (
                <div className="h-1.5 rounded-full bg-chip overflow-hidden">
                  <div
                    className={cn(
                      'h-full transition-all duration-200',
                      t.status === 'completed' ? 'bg-success' : t.status === 'paused' ? 'bg-muted' : 'bg-accent'
                    )}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Drawer>
  );
}

/** 播放页 / 详情弹窗调用：把一集加入下载队列（建议在用户手势内调用） */
export function enqueueDownload(payload: AddDownloadPayload): void {
  window.dispatchEvent(new CustomEvent(ADD_TASK_EVENT, { detail: payload }));
}

/** 任意位置调用：打开下载管理器 */
export function requestShowDownloadManager(): void {
  openDownloads();
}

/** 全局挂载点：根布局渲染一次，与 useUiShell 联动并兼容历史自定义事件 */
export function GlobalDownloadManager() {
  const downloadsOpen = useUiShell((s) => s.downloadsOpen);
  const closeDownloads = useUiShell((s) => s.closeDownloads);
  useEffect(() => {
    const onShow = () => openDownloads();
    window.addEventListener(SHOW_MANAGER_EVENT, onShow);
    return () => window.removeEventListener(SHOW_MANAGER_EVENT, onShow);
  }, []);
  return <DownloadManager isOpen={downloadsOpen} onClose={closeDownloads} />;
}
