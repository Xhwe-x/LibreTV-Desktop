'use client';

import { useEffect, useMemo, useState } from 'react';
import { useAppStore } from '@/lib/store';
import { useToast } from './toast';
import { useAuth } from './auth';
import { api } from '@/lib/client-api';
import { formatRelativeTime, hostnameOf, validateSourceUrl, cn } from '@/lib/utils';
import { SearchInput, SectionTitle, TestBadge, useSourceTests } from './settings-shared';
import { EmptyState, Spinner } from './states';
import { Icon } from './icon';

/**
 * 直播源管理（嵌入设置面板）：M3U 订阅的添加 / 探活 / 原位编辑 / 移除 / M3U 导出。
 * 采用上下双行卡片布局，保证名称不被挤截，导出采用 fetch + Blob 下载兼容桌面 WebView2。
 */

type LiveFilter = 'all' | 'enabled' | 'disabled' | 'sub' | 'manual';

const LIVE_FILTERS: { id: LiveFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'enabled', label: '已启用' },
  { id: 'disabled', label: '未勾选' },
  { id: 'sub', label: '来自订阅' },
  { id: 'manual', label: '手动添加' },
];

interface LiveRow {
  url: string;
  label: string;
  epgUrl?: string;
  preset: boolean;
  lastSync?: number;
  fromSubscriptions: string[];
}

export function LiveSourceManager({ autoAddNonce }: { autoAddNonce?: number }) {
  const store = useAppStore();
  const { desktop } = useAuth();
  const { toast } = useToast();
  const [adding, setAdding] = useState(false);
  /** 正在原位编辑的手动源 URL */
  const [editing, setEditing] = useState<string | null>(null);
  const [exportingUrl, setExportingUrl] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<LiveFilter>('all');
  const { tests, runTest } = useSourceTests();

  useEffect(() => {
    if (!autoAddNonce) return;
    setEditing(null);
    setAdding(true);
  }, [autoAddNonce]);

  const rows = useMemo<LiveRow[]>(() => {
    const preset: LiveRow[] = store.liveEnvSources.map((s) => ({
      url: s.url,
      label: s.name || hostnameOf(s.url),
      epgUrl: s.epg,
      preset: true,
      fromSubscriptions: [],
    }));
    const subs: LiveRow[] = store.liveSubscriptions.map((s) => ({
      url: s.url,
      label: s.name || hostnameOf(s.url),
      epgUrl: s.epg,
      preset: false,
      lastSync: s.lastSync,
      fromSubscriptions: s.fromSubscriptions,
    }));
    const all = [...preset, ...subs];
    const q = query.trim().toLowerCase();
    return all.filter((r) => {
      if (filter === 'enabled' && !store.liveSelectedUrls.includes(r.url)) return false;
      if (filter === 'disabled' && store.liveSelectedUrls.includes(r.url)) return false;
      if (filter === 'sub' && r.fromSubscriptions.length === 0) return false;
      if (filter === 'manual' && !(r.fromSubscriptions.length === 0 && !r.preset)) return false;
      if (!q) return true;
      return r.label.toLowerCase().includes(q) || r.url.toLowerCase().includes(q);
    });
  }, [store.liveEnvSources, store.liveSubscriptions, store.liveSelectedUrls, query, filter]);

  // 走 fetch + Blob + <a download> 导出 M3U，避免 Tauri WebView2 拦截 window.open 新窗口
  const exportM3u = async (row: LiveRow) => {
    if (exportingUrl) return;
    setExportingUrl(row.url);
    try {
      const res = await fetch(api.liveExportUrl(row.url), { credentials: 'same-origin' });
      if (!res.ok) {
        let msg = `导出失败 (HTTP ${res.status})`;
        try {
          const j = (await res.json()) as { error?: string };
          if (j.error) msg = j.error;
        } catch { /* 非 JSON 响应 */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const safeName = (row.label || 'live-channels').replace(/[\\/:*?"<>|]/g, '_');
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = `${safeName}.m3u`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(objUrl);
      }, 100);
      toast(`已导出「${row.label}」M3U 文件`, 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : '导出 M3U 失败', 'error');
    } finally {
      setExportingUrl(null);
    }
  };

  const allEnabled = rows.length > 0 && rows.every((r) => store.liveSelectedUrls.includes(r.url));
  const toggleAll = () => {
    const targets = rows
      .filter((r) => store.liveSelectedUrls.includes(r.url) === allEnabled)
      .map((r) => r.url);
    if (targets.length > 0) useAppStore.getState().toggleLiveSelectedMany(targets);
  };

  const removeWithUndo = (row: LiveRow) => {
    const snapshot = useAppStore.getState().removeLiveSubscription(row.url);
    if (!snapshot) return;
    if (editing === row.url) setEditing(null);
    toast(`已移除「${row.label}」`, 'info', {
      action: {
        label: '撤销',
        onClick: () => {
          useAppStore.getState().restoreLiveSubscription(snapshot);
          toast('已恢复', 'success');
        },
      },
    });
  };

  const totalCount = store.liveEnvSources.length + store.liveSubscriptions.length;
  const empty = totalCount === 0;

  return (
    <section>
      <SectionTitle
        title="直播源"
        hint={empty ? 'M3U 订阅 · 在「直播」页播放' : `共 ${totalCount} 个 · 已启用 ${store.liveSelectedUrls.length}`}
        extra={
          <button
            type="button"
            className="btn-primary btn-sm"
            onClick={() => {
              setEditing(null);
              setAdding(true);
            }}
          >
            <Icon name="plus" className="w-3.5 h-3.5" />
            添加直播源
          </button>
        }
      />

      <LiveSourceForm
        visible={adding}
        onCancel={() => setAdding(false)}
        onSubmit={(data) => {
          store.addLiveSubscription(data.url, data.name, data.epg);
          void runTest(data.url, () => api.liveTest(data.url));
          setAdding(false);
          toast(`已添加直播源「${data.name || hostnameOf(data.url)}」`, 'success');
        }}
      />

      {empty && !adding ? (
        <EmptyState
          icon="tv"
          title="还没有添加任何直播源"
          description={
            desktop
              ? '添加 M3U 地址后即可在「直播」页按分组浏览与播放频道；也可在「数据源订阅」中一次导入点播源与直播源。'
              : '添加 M3U 地址后即可在「直播」页按分组浏览与播放频道；也可在「数据源订阅」中一次导入点播源与直播源；部署者还可通过 DEFAULT_LIVE_SOURCES 环境变量预置。'
          }
          action={
            <button type="button" className="btn-primary btn-sm" onClick={() => setAdding(true)}>
              添加第一个直播源
            </button>
          }
        />
      ) : (
        <>
          <div className="space-y-2 mb-3">
            <SearchInput value={query} onChange={setQuery} placeholder="搜索名称或地址" />
            <div className="flex flex-wrap items-center gap-1">
              {LIVE_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className={cn(
                    'chip',
                    filter === f.id ? 'bg-accent/10 text-accent font-medium' : 'text-muted hover:text-content hover:bg-hover'
                  )}
                  onClick={() => setFilter(f.id)}
                  aria-pressed={filter === f.id}
                >
                  {f.label}
                </button>
              ))}
              <span className="ml-auto text-[11px] text-faint">显示 {rows.length} 个</span>
            </div>
            <button type="button" className="btn-ghost btn-sm" onClick={toggleAll} disabled={rows.length === 0}>
              {allEnabled ? '全部停用' : '全部启用'}
            </button>
          </div>

          {rows.length === 0 ? (
            <EmptyState variant="plain" title="没有符合条件的直播源" />
          ) : (
            <ul className="space-y-2">
              {rows.map((row) => {
                const enabled = store.liveSelectedUrls.includes(row.url);
                const fromSubscription = row.fromSubscriptions.length > 0;
                const editingRow = editing === row.url;
                const rawSub = editingRow ? store.liveSubscriptions.find((s) => s.url === row.url) : undefined;

                if (editingRow && rawSub) {
                  return (
                    <li key={row.url} className="bg-card rounded-lg p-3 border border-accent/30">
                      <LiveSourceForm
                        visible
                        initial={rawSub}
                        onCancel={() => setEditing(null)}
                        onSubmit={(data) => {
                          store.updateLiveSubscription(row.url, { name: data.name, epg: data.epg });
                          setEditing(null);
                          toast('直播源已更新', 'success');
                        }}
                      />
                    </li>
                  );
                }

                return (
                  <li
                    key={row.url}
                    className={cn(
                      'bg-card rounded-lg p-3 border border-line/60 transition-colors hover:bg-hover/40',
                      !enabled && 'opacity-70'
                    )}
                  >
                    {/* 第一行：勾选 + 名称与来源标签 + 测速状态 */}
                    <div className="flex items-center gap-2.5">
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-accent shrink-0"
                        checked={enabled}
                        onChange={() => useAppStore.getState().toggleLiveSelected(row.url)}
                        aria-label={enabled ? `停用 ${row.label}` : `启用 ${row.label}`}
                        title={enabled ? '已启用，取消勾选可停用' : '未勾选，勾选后生效'}
                      />
                      <div className="flex-1 min-w-0 flex items-center gap-1.5">
                        <span className="text-sm font-medium text-content truncate">{row.label}</span>
                        {row.preset && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-chip text-faint shrink-0">
                            {desktop ? '预置' : '部署者预置'}
                          </span>
                        )}
                        {fromSubscription && (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded bg-accent/10 text-accent shrink-0"
                            title={`来自 ${row.fromSubscriptions.length} 个数据源订阅`}
                          >
                            订阅
                          </span>
                        )}
                        {row.epgUrl && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-chip text-muted shrink-0">
                            EPG
                          </span>
                        )}
                      </div>
                      <TestBadge
                        state={tests[row.url]}
                        onTest={() => runTest(row.url, () => api.liveTest(row.url))}
                        title="拉取解析并测速（频道数量与耗时）"
                        badgeWhenOk={({ count }) => `✓ ${count ?? 0} 频道`}
                      />
                    </div>

                    {/* 第二行：URL 与同步时间 + 导出/编辑/删除 */}
                    <div className="mt-1.5 pl-6 flex items-center justify-between gap-2">
                      <div className="text-xs text-faint truncate min-w-0">
                        {row.url}
                        {row.lastSync && ` · 同步于 ${formatRelativeTime(row.lastSync)}`}
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-accent disabled:opacity-40"
                          onClick={() => void exportM3u(row)}
                          disabled={exportingUrl !== null}
                          aria-label="导出 M3U"
                          title="导出为标准 M3U 文件"
                        >
                          {exportingUrl === row.url ? (
                            <Spinner size="sm" />
                          ) : (
                            <Icon name="download" className="w-3.5 h-3.5" />
                          )}
                        </button>
                        {row.preset ? null : fromSubscription ? (
                          <>
                            <button
                              type="button"
                              className="rounded-md p-1.5 text-muted/30 cursor-not-allowed"
                              disabled
                              aria-label="订阅源不可单独编辑"
                              title="该源来自数据源订阅，修改会在下次同步时被覆盖；请修改远端订阅内容后重新同步"
                            >
                              <Icon name="edit" className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              className="rounded-md p-1.5 text-muted/30 cursor-not-allowed"
                              disabled
                              aria-label="订阅源不可单独删除"
                              title="该源来自数据源订阅；请到「数据源订阅」中删除整个订阅"
                            >
                              <Icon name="trash" className="w-3.5 h-3.5" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-accent"
                              onClick={() => {
                                setAdding(false);
                                setEditing(row.url);
                              }}
                              aria-label="编辑"
                              title="编辑名称与节目单地址"
                            >
                              <Icon name="edit" className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-danger"
                              onClick={() => removeWithUndo(row)}
                              aria-label="删除直播源"
                              title="移除（可在提示中撤销）"
                            >
                              <Icon name="trash" className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

/** 直播源表单：支持新增与原位编辑，按 Enter 提交；编辑时地址只读 */
function LiveSourceForm({
  visible,
  initial,
  onCancel,
  onSubmit,
}: {
  visible: boolean;
  initial?: { url: string; name?: string; epg?: string };
  onCancel: () => void;
  onSubmit: (data: { url: string; name?: string; epg?: string }) => void;
}) {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [epg, setEpg] = useState('');
  const { toast } = useToast();

  useEffect(() => {
    if (visible) {
      setUrl(initial?.url ?? '');
      setName(initial?.name ?? '');
      setEpg(initial?.epg ?? '');
    }
  }, [visible, initial]);

  if (!visible) return null;

  const submit = () => {
    if (initial) {
      onSubmit({ url: initial.url, name: name.trim() || undefined, epg: epg.trim() || undefined });
      return;
    }
    const u = url.trim();
    if (!validateSourceUrl(u)) {
      toast('订阅地址需以 http:// 或 https:// 开头', 'warning');
      return;
    }
    onSubmit({ url: u, name: name.trim() || undefined, epg: epg.trim() || undefined });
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
        className="input w-full disabled:opacity-60"
        aria-label="M3U 订阅地址"
        placeholder="M3U 订阅地址，如 https://example.com/list.m3u"
        value={url}
        maxLength={500}
        disabled={!!initial}
        title={initial ? '地址不可修改；如需更换请删除后重新添加' : undefined}
        onChange={(e) => setUrl(e.target.value)}
      />
      <input
        className="input w-full"
        aria-label="直播源名称（可选）"
        placeholder="名称（可选），如 我的频道列表"
        value={name}
        maxLength={50}
        onChange={(e) => setName(e.target.value)}
      />
      <input
        className="input w-full"
        aria-label="EPG 节目单地址（可选）"
        placeholder="EPG 节目单地址（可选，XMLTV xml/xml.gz）"
        value={epg}
        maxLength={500}
        onChange={(e) => setEpg(e.target.value)}
      />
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
