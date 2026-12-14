import Dexie, { type EntityTable } from 'dexie';
import type { SourceConfig } from './types';
// 仅类型引入：store.ts 运行时会引用本模块，反向只取类型不会形成运行时循环
import type { LiveProbeEntry } from './store';
import { PERSIST_KEY, flushPendingPersist } from './persist-storage';

/**
 * IndexedDB 持久化（替代旧版 localStorage 数据库）：
 * - 观看历史不再冗余存储全集 URL 列表（旧版长剧 × 50 条极易撑爆 5MB 配额），
 *   只存定位信息（sourceKey+vodId+index），进入播放页时按需重新拉详情，
 *   顺带免费获得「剧集更新同步」能力。
 * - v2：直播测活缓存从 localStorage（随 zustand persist 整体重写）迁入独立表，
 *   高频写入不再拖累设置快照的序列化。
 */

export interface HistoryEntry {
  /** 主键：`${sourceKey}_${vodId}` */
  id: string;
  sourceKey: string;
  sourceUrl?: string;
  vodId: string;
  title: string;
  pic?: string;
  episodeIndex: number;
  totalEpisodes: number;
  playbackPosition: number;
  duration: number;
  timestamp: number;
}

export interface ProgressEntry {
  key: string; // `${sourceKey}_${vodId}_${episodeIndex}`
  position: number;
  duration: number;
  updatedAt: number;
}

export interface SearchHistoryEntry {
  text: string;
  timestamp: number;
}

export interface SegmentMetaEntry {
  /** Cache Storage 中的 key（归一化的分片绝对地址，或同源代理地址） */
  key: string;
  /** 所属剧集：`${source}:${vodId}:${episodeIndex}`，用于按集淘汰 */
  episodeKey: string;
  /** 片段序号（1 基，便于排查） */
  index: number;
  bytes: number;
  /** 预取时记录的真实耗时（毫秒），loader 命中缓存时合成进 hls.js stats 防 ABR 误判 */
  costMs: number;
  lastAccess: number;
}

export type DownloadStatus = 'waiting' | 'downloading' | 'paused' | 'completed' | 'error';

export interface DownloadTaskEntry {
  id: string;
  /** 播放页 m3u8 地址（直连或代理形式，入队时的原样） */
  url: string;
  title: string;
  /** 输出格式 */
  format: 'TS' | 'MP4';
  status: DownloadStatus;
  /**
   * 是否已确认落盘：FS Access 直写为 true；内存聚合只能「发起」浏览器下载、
   * 拿不到任何回执，故为 false（issue #977）。旧记录没有这个字段，
   * 按 undefined 处理——等同已完成，不再补判。
   */
  savedToDisk?: boolean;
  finished: number;
  total: number;
  errorNum: number;
  createdAt: number;
  updatedAt: number;
}

export const db = new Dexie('libretv') as Dexie & {
  history: EntityTable<HistoryEntry, 'id'>;
  progress: EntityTable<ProgressEntry, 'key'>;
  searchHistory: EntityTable<SearchHistoryEntry, 'text'>;
  liveProbe: EntityTable<LiveProbeEntry & { url: string }, 'url'>;
  segmentMeta: EntityTable<SegmentMetaEntry, 'key'>;
  downloads: EntityTable<DownloadTaskEntry, 'id'>;
};

db.version(1).stores({
  history: 'id, timestamp',
  progress: 'key, updatedAt',
  searchHistory: 'text, timestamp',
});

// v2 仅新增表；Dexie 会自动继承低版本的表结构
db.version(2).stores({
  liveProbe: 'url',
});

// v3：视频片段缓存元数据（Cache Storage 存字节、这里存 LRU 索引）与离线下载任务
db.version(3).stores({
  segmentMeta: 'key, episodeKey, lastAccess',
  downloads: 'id, createdAt',
});

export const MAX_HISTORY = 100;
export const MAX_SEARCH_HISTORY = 10;

export async function upsertHistory(entry: Omit<HistoryEntry, 'id'>): Promise<void> {
  const id = `${entry.sourceKey}_${entry.vodId}`;
  const existing = await db.history.get(id);
  const merged: HistoryEntry = {
    ...existing,
    ...entry,
    id,
    playbackPosition: entry.playbackPosition > 10 ? entry.playbackPosition : existing?.playbackPosition ?? 0,
    duration: entry.duration || existing?.duration || 0,
    timestamp: Date.now(),
  };
  await db.history.put(merged);
  // 淘汰最旧记录
  const count = await db.history.count();
  if (count > MAX_HISTORY) {
    const oldest = await db.history.orderBy('timestamp').limit(count - MAX_HISTORY).toArray();
    await db.history.bulkDelete(oldest.map((o) => o.id));
  }
}

export async function updateHistoryProgress(
  sourceKey: string,
  vodId: string,
  position: number,
  duration: number
): Promise<void> {
  const id = `${sourceKey}_${vodId}`;
  const existing = await db.history.get(id);
  if (!existing) return;
  if (Math.abs(existing.playbackPosition - position) < 2 && Math.abs(existing.duration - duration) < 2) return;
  await db.history.update(id, {
    playbackPosition: position,
    duration,
    timestamp: Date.now(),
  });
}

export async function removeHistory(sourceKey: string, vodId: string): Promise<void> {
  await db.history.delete(`${sourceKey}_${vodId}`);
}

export async function clearAllHistory(): Promise<void> {
  // 一并清进度表：否则从历史重新打开时可能取到已清空的旧进度
  await Promise.all([db.history.clear(), db.progress.clear()]);
}

export function progressKeyOf(sourceKey: string, vodId: string, episodeIndex: number): string {
  return `${sourceKey}_${vodId}_${episodeIndex}`;
}

export async function saveProgress(sourceKey: string, vodId: string, episodeIndex: number, position: number, duration: number): Promise<void> {
  if (!duration || position < 1) return;
  await db.progress.put({
    key: progressKeyOf(sourceKey, vodId, episodeIndex),
    position,
    duration,
    updatedAt: Date.now(),
  });
}

export async function clearProgress(sourceKey: string, vodId: string, episodeIndex: number): Promise<void> {
  await db.progress.delete(progressKeyOf(sourceKey, vodId, episodeIndex));
}

/** 读取某部影片的观看历史记录（供详情弹窗「继续播放」与首页使用） */
export async function getHistoryEntry(sourceKey: string, vodId: string): Promise<HistoryEntry | undefined> {
  return db.history.get(`${sourceKey}_${vodId}`);
}

/** 读取某部影片所有分集的进度映射（episodeIndex -> { position, duration }） */
export async function getProgressMapForVod(
  sourceKey: string,
  vodId: string
): Promise<Record<number, { position: number; duration: number }>> {
  const prefix = `${sourceKey}_${vodId}_`;
  const rows = await db.progress.where('key').startsWith(prefix).toArray();
  const out: Record<number, { position: number; duration: number }> = {};
  for (const row of rows) {
    const idx = parseInt(row.key.slice(prefix.length), 10);
    if (Number.isFinite(idx) && idx >= 0) {
      out[idx] = { position: row.position, duration: row.duration };
    }
  }
  return out;
}

/** 汇总本机 IndexedDB 各表条数，供「设置 → 数据与存储」展示与单项清理 */
export async function getLocalDataStats(): Promise<{
  history: number;
  searchHistory: number;
  liveProbe: number;
  downloads: number;
}> {
  const [history, searchHistory, liveProbe, downloads] = await Promise.all([
    db.history.count().catch(() => 0),
    db.searchHistory.count().catch(() => 0),
    db.liveProbe.count().catch(() => 0),
    db.downloads.count().catch(() => 0),
  ]);
  return { history, searchHistory, liveProbe, downloads };
}

export async function addSearchHistory(text: string): Promise<void> {
  const t = text.trim().slice(0, 50);
  if (!t) return;
  await db.searchHistory.put({ text: t, timestamp: Date.now() });
  const count = await db.searchHistory.count();
  if (count > MAX_SEARCH_HISTORY) {
    const oldest = await db.searchHistory.orderBy('timestamp').limit(count - MAX_SEARCH_HISTORY).toArray();
    await db.searchHistory.bulkDelete(oldest.map((o) => o.text));
  }
}

export async function removeSearchHistory(text: string): Promise<void> {
  await db.searchHistory.delete(text);
}

export async function clearSearchHistory(): Promise<void> {
  await db.searchHistory.clear();
}

/** 撤销「清空搜索记录」：按原时间戳回填，保持原有顺序 */
export async function restoreSearchHistory(entries: SearchHistoryEntry[]): Promise<void> {
  if (entries.length === 0) return;
  await db.searchHistory.bulkPut(entries);
}

// —— 直播测活缓存（TTL 过滤由调用方负责，本层只管存取） ——

export async function loadLiveProbeResults(): Promise<Record<string, LiveProbeEntry>> {
  const rows = await db.liveProbe.toArray();
  const out: Record<string, LiveProbeEntry> = {};
  for (const r of rows) out[r.url] = r;
  return out;
}

export async function saveLiveProbeResults(entries: Record<string, LiveProbeEntry>): Promise<void> {
  const rows = Object.entries(entries).map(([url, e]) => ({ ...e, url }));
  if (rows.length > 0) await db.liveProbe.bulkPut(rows);
}

export async function clearLiveProbeResultsDb(): Promise<void> {
  await db.liveProbe.clear();
}

// —— 配置导入导出（兼容旧版 LibreTV-Settings JSON 结构的导出格式） ——

export async function exportConfig(): Promise<string> {
  // 导出前 flush：把节流缓冲中的最新设置落盘，避免导出的是 800ms 前的旧快照
  flushPendingPersist();
  const history = await db.history.toArray();
  const settings = localStorage.getItem(PERSIST_KEY);

  const data: Record<string, unknown> = {
    viewingHistory: JSON.stringify(history),
  };
  if (settings) data[PERSIST_KEY] = settings;

  return JSON.stringify({
    name: 'LibreTV-Settings',
    time: Date.now().toString(),
    cfgVer: '2.0.0',
    data,
  });
}

/** 兼容 v2（sourceKey/vodId/totalEpisodes）与旧版 v1（sourceCode/vod_id/episodes）的历史条目归一化 */
export function normalizeImportedHistoryItem(
  item: Record<string, unknown>,
  now = Date.now()
): HistoryEntry | null {
  const sourceKey = String(item.sourceKey || item.sourceCode || item.sourceName || '').trim();
  const vodId = String(item.vodId || item.vod_id || '').trim();
  const title = String(item.title || '未知视频');
  if (!sourceKey || !vodId) return null;
  const totalEpisodes =
    typeof item.totalEpisodes === 'number' && Number.isFinite(item.totalEpisodes) && item.totalEpisodes >= 0
      ? Math.floor(item.totalEpisodes)
      : Array.isArray(item.episodes)
        ? item.episodes.length
        : 0;
  const episodeIndex =
    typeof item.episodeIndex === 'number' && Number.isFinite(item.episodeIndex) && item.episodeIndex >= 0
      ? Math.floor(item.episodeIndex)
      : 0;
  const playbackPosition =
    typeof item.playbackPosition === 'number' && Number.isFinite(item.playbackPosition) && item.playbackPosition >= 0
      ? item.playbackPosition
      : 0;
  const duration =
    typeof item.duration === 'number' && Number.isFinite(item.duration) && item.duration >= 0
      ? item.duration
      : 0;
  const timestamp =
    typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) && item.timestamp > 0
      ? item.timestamp
      : now;
  return {
    id: `${sourceKey}_${vodId}`,
    sourceKey,
    sourceUrl: typeof item.sourceUrl === 'string' ? item.sourceUrl : undefined,
    vodId,
    title,
    pic: typeof item.pic === 'string' ? item.pic : undefined,
    episodeIndex,
    totalEpisodes,
    playbackPosition,
    duration,
    timestamp,
  };
}

export interface ParsedConfigBackup {
  settingsRaw?: string;
  historyEntries?: HistoryEntry[];
  progressEntries?: ProgressEntry[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * 全量校验备份文件（纯函数，无任何存储副作用）：
 * 任何外层 JSON、设置段或历史条目损坏都在写入任何存储前直接抛错，
 * 彻底杜绝「先清空旧数据、后解析失败」导致用户配置或历史丢失。
 */
export function parseAndValidateConfigBackup(content: string, now = Date.now()): ParsedConfigBackup {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new Error('配置文件不是合法的 JSON');
  }
  if (!isPlainObject(raw) || raw.name !== 'LibreTV-Settings') {
    throw new Error('配置文件格式不正确');
  }
  if (!isPlainObject(raw.data)) {
    throw new Error('配置文件缺少有效数据');
  }
  const data = raw.data;

  let settingsRaw: string | undefined;
  if (data[PERSIST_KEY] !== undefined) {
    if (typeof data[PERSIST_KEY] !== 'string') {
      throw new Error('配置文件中的设置数据格式不正确');
    }
    let parsedSettings: unknown;
    try {
      parsedSettings = JSON.parse(data[PERSIST_KEY]);
    } catch {
      throw new Error('配置文件中的设置数据已损坏');
    }
    if (!isPlainObject(parsedSettings) || (parsedSettings.state !== undefined && !isPlainObject(parsedSettings.state))) {
      throw new Error('配置文件中的设置结构无效');
    }
    settingsRaw = data[PERSIST_KEY];
  }

  let historyEntries: HistoryEntry[] | undefined;
  let progressEntries: ProgressEntry[] | undefined;
  if (data['viewingHistory'] !== undefined) {
    if (typeof data['viewingHistory'] !== 'string') {
      throw new Error('配置文件中的观看历史格式不正确');
    }
    let list: unknown;
    try {
      list = JSON.parse(data['viewingHistory']);
    } catch {
      throw new Error('配置文件中的观看历史已损坏');
    }
    if (!Array.isArray(list)) {
      throw new Error('配置文件中的观看历史格式无效');
    }

    const dedup = new Map<string, HistoryEntry>();
    const progressMap = new Map<string, ProgressEntry>();
    for (let i = 0; i < Math.min(list.length, MAX_HISTORY); i++) {
      const item = list[i];
      if (!isPlainObject(item)) {
        throw new Error(`配置文件中的第 ${i + 1} 条观看历史已损坏`);
      }
      const entry = normalizeImportedHistoryItem(item, now);
      if (!entry) {
        throw new Error(`配置文件中的第 ${i + 1} 条观看历史缺少片源或影片标识`);
      }
      dedup.set(entry.id, entry);
      if (entry.playbackPosition > 1 && entry.duration > 0) {
        progressMap.set(progressKeyOf(entry.sourceKey, entry.vodId, entry.episodeIndex), {
          key: progressKeyOf(entry.sourceKey, entry.vodId, entry.episodeIndex),
          position: entry.playbackPosition,
          duration: entry.duration,
          updatedAt: entry.timestamp,
        });
      }
    }
    historyEntries = [...dedup.values()];
    progressEntries = [...progressMap.values()];
  }

  return { settingsRaw, historyEntries, progressEntries };
}

/** 配置导入 2-Phase WAL 键（用于在「IndexedDB 提交后、localStorage 落盘前」发生进程强杀时启动自动恢复） */
export const IMPORT_WAL_KEY = 'libretv-import-pending';
/** 随新历史同事务写入 db.progress 的提交哨兵键，重启时据此判定 IndexedDB 事务是否已提交 */
export const IMPORT_TX_PROGRESS_KEY = '__libretv_import_tx__';

export interface ImportConfigAdapter {
  flushPendingPersist: () => void;
  getSettings: () => string | null;
  setSettings: (raw: string) => void;
  removeSettings: () => void;
  getWal: () => string | null;
  setWal: (raw: string) => void;
  removeWal: () => void;
  getImportSentinel: () => Promise<number | null>;
  clearImportSentinel: () => Promise<void>;
  snapshotHistoryAndProgress: () => Promise<{ history: HistoryEntry[]; progress: ProgressEntry[] }>;
  replaceHistoryAndProgressAtomically: (
    history: HistoryEntry[],
    progress: ProgressEntry[],
    txId?: number
  ) => Promise<void>;
}

const DEFAULT_IMPORT_ADAPTER: ImportConfigAdapter = {
  flushPendingPersist,
  getSettings: () => localStorage.getItem(PERSIST_KEY),
  setSettings: (raw) => localStorage.setItem(PERSIST_KEY, raw),
  removeSettings: () => localStorage.removeItem(PERSIST_KEY),
  getWal: () => {
    try {
      return localStorage.getItem(IMPORT_WAL_KEY);
    } catch {
      return null;
    }
  },
  setWal: (raw) => localStorage.setItem(IMPORT_WAL_KEY, raw),
  removeWal: () => {
    try {
      localStorage.removeItem(IMPORT_WAL_KEY);
    } catch {
      /* 忽略 */
    }
  },
  getImportSentinel: async () => {
    const row = await db.progress.get(IMPORT_TX_PROGRESS_KEY);
    return row && Number.isFinite(row.updatedAt) ? row.updatedAt : null;
  },
  clearImportSentinel: async () => {
    await db.progress.delete(IMPORT_TX_PROGRESS_KEY);
  },
  snapshotHistoryAndProgress: async () => {
    const [history, allProgress] = await Promise.all([db.history.toArray(), db.progress.toArray()]);
    return {
      history,
      progress: allProgress.filter((p) => p.key !== IMPORT_TX_PROGRESS_KEY),
    };
  },
  replaceHistoryAndProgressAtomically: async (history, progress, txId) => {
    await db.transaction('rw', db.history, db.progress, async () => {
      await db.history.clear();
      await db.progress.clear();
      if (history.length > 0) await db.history.bulkPut(history);
      const rows: ProgressEntry[] =
        txId !== undefined
          ? [...progress, { key: IMPORT_TX_PROGRESS_KEY, position: txId, duration: 0, updatedAt: txId }]
          : progress;
      if (rows.length > 0) await db.progress.bulkPut(rows);
    });
  },
};

/**
 * 启动期中断恢复（在 useAppStore.persist.rehydrate() 之前执行）：
 * - 若存在未清理的 WAL 且 IndexedDB 事务哨兵匹配，说明上次导入已完成新历史提交但在写入新设置前被强杀，
 *   此时自动补完 localStorage 新设置并清理 WAL/哨兵，保证重启后为一致的「新设置 + 新历史」；
 * - 若哨兵不存在或不匹配，说明 IndexedDB 未提交，清理过期 WAL 即可，保持一致的「旧设置 + 旧历史」。
 */
export async function recoverPendingConfigImport(
  adapter: ImportConfigAdapter = DEFAULT_IMPORT_ADAPTER
): Promise<{ recovered: boolean; applied: 'committed' | 'aborted' | 'none' }> {
  const raw = adapter.getWal();
  if (!raw) {
    await adapter.clearImportSentinel().catch(() => {});
    return { recovered: false, applied: 'none' };
  }

  let parsed: { txId?: unknown; settingsRaw?: unknown };
  try {
    parsed = JSON.parse(raw) as { txId?: unknown; settingsRaw?: unknown };
  } catch {
    adapter.removeWal();
    await adapter.clearImportSentinel().catch(() => {});
    return { recovered: false, applied: 'aborted' };
  }

  const txId = typeof parsed.txId === 'number' && Number.isFinite(parsed.txId) ? parsed.txId : null;
  const settingsRaw = typeof parsed.settingsRaw === 'string' ? parsed.settingsRaw : null;
  const sentinelTxId = await adapter.getImportSentinel().catch(() => null);

  if (txId !== null && settingsRaw !== null && sentinelTxId === txId) {
    adapter.flushPendingPersist();
    adapter.setSettings(settingsRaw);
    adapter.removeWal();
    await adapter.clearImportSentinel().catch(() => {});
    return { recovered: true, applied: 'committed' };
  }

  adapter.removeWal();
  await adapter.clearImportSentinel().catch(() => {});
  return { recovered: false, applied: 'aborted' };
}

export async function importConfig(
  content: string,
  adapter: ImportConfigAdapter = DEFAULT_IMPORT_ADAPTER
): Promise<void> {
  // 1. 先全量解析与校验：坏备份直接抛错，不触碰任何已有设置或历史
  const parsed = parseAndValidateConfigBackup(content);

  // 2. 写入前 flush 节流缓冲并快照旧数据，保证运行期错误可回滚、进程强杀可启动恢复
  adapter.flushPendingPersist();
  const prevSettings = adapter.getSettings();
  const needsHistoryReplace = parsed.historyEntries !== undefined;
  const needsCrossStoreWal = needsHistoryReplace && parsed.settingsRaw !== undefined;
  const prevDbSnapshot = needsHistoryReplace ? await adapter.snapshotHistoryAndProgress() : null;
  const txId = needsCrossStoreWal ? Date.now() * 1000 + Math.floor(Math.random() * 1000) : undefined;

  let dbCommitted = false;
  try {
    // 3. Phase 0：跨存储写入前先落 WAL（此时 IndexedDB 与 PERSIST_KEY 均未改动）
    if (needsCrossStoreWal && txId !== undefined) {
      adapter.setWal(JSON.stringify({ txId, settingsRaw: parsed.settingsRaw }));
    }

    // 4. Phase 1：IndexedDB 单事务原子替换，并同事务写入 txId 提交哨兵
    if (needsHistoryReplace) {
      await adapter.replaceHistoryAndProgressAtomically(
        parsed.historyEntries!,
        parsed.progressEntries ?? [],
        txId
      );
      dbCommitted = true;
    }

    // 5. Phase 2：写入 localStorage 新设置
    if (parsed.settingsRaw !== undefined) {
      adapter.setSettings(parsed.settingsRaw);
    }

    // 6. Phase 3：两侧均已提交，清理 WAL 与提交哨兵
    if (needsCrossStoreWal) {
      adapter.removeWal();
      await adapter.clearImportSentinel().catch(() => {});
    }
  } catch (err) {
    adapter.removeWal();
    // 回滚设置
    try {
      if (prevSettings === null) adapter.removeSettings();
      else adapter.setSettings(prevSettings);
    } catch {
      /* 回滚尽力而为 */
    }
    // 若 IndexedDB 已提交而后续 localStorage 写入失败，恢复旧历史与进度
    if (dbCommitted && prevDbSnapshot) {
      try {
        await adapter.replaceHistoryAndProgressAtomically(
          prevDbSnapshot.history,
          prevDbSnapshot.progress
        );
      } catch {
        /* 回滚尽力而为 */
      }
    }
    throw err;
  }
}

export type { SourceConfig };
