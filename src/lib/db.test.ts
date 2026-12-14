import { describe, expect, it, vi } from 'vitest';
import {
  importConfig,
  normalizeImportedHistoryItem,
  parseAndValidateConfigBackup,
  recoverPendingConfigImport,
  type HistoryEntry,
  type ImportConfigAdapter,
  type ProgressEntry,
} from './db';
import { PERSIST_KEY } from './persist-storage';

function makeMockAdapter(initial: {
  settings?: string | null;
  wal?: string | null;
  sentinelTxId?: number | null;
  history?: HistoryEntry[];
  progress?: ProgressEntry[];
  failOnDbWrite?: boolean;
  failOnSetSettings?: boolean;
}) {
  let settings: string | null = initial.settings ?? null;
  let wal: string | null = initial.wal ?? null;
  let sentinelTxId: number | null = initial.sentinelTxId ?? null;
  let history: HistoryEntry[] = structuredClone(initial.history ?? []);
  let progress: ProgressEntry[] = structuredClone(initial.progress ?? []);
  const replaceSpy = vi.fn(async (nextH: HistoryEntry[], nextP: ProgressEntry[], txId?: number) => {
    if (initial.failOnDbWrite) {
      throw new Error('IndexedDB 写入失败');
    }
    history = structuredClone(nextH);
    progress = structuredClone(nextP);
    sentinelTxId = txId ?? null;
  });
  const setSettingsSpy = vi.fn((raw: string) => {
    if (initial.failOnSetSettings) {
      throw new Error('QuotaExceededError');
    }
    settings = raw;
  });

  const adapter: ImportConfigAdapter = {
    flushPendingPersist: vi.fn(),
    getSettings: () => settings,
    setSettings: setSettingsSpy,
    removeSettings: () => {
      settings = null;
    },
    getWal: () => wal,
    setWal: (raw: string) => {
      wal = raw;
    },
    removeWal: () => {
      wal = null;
    },
    getImportSentinel: async () => sentinelTxId,
    clearImportSentinel: async () => {
      sentinelTxId = null;
    },
    snapshotHistoryAndProgress: async () => ({
      history: structuredClone(history),
      progress: structuredClone(progress),
    }),
    replaceHistoryAndProgressAtomically: replaceSpy,
  };

  return {
    adapter,
    replaceSpy,
    setSettingsSpy,
    readState: () => ({ settings, wal, sentinelTxId, history, progress }),
  };
}

const EXISTING_HISTORY: HistoryEntry[] = [
  {
    id: 'srcA_100',
    sourceKey: 'srcA',
    vodId: '100',
    title: '旧片',
    episodeIndex: 0,
    totalEpisodes: 12,
    playbackPosition: 320,
    duration: 2400,
    timestamp: 1700000000000,
  },
];

const EXISTING_PROGRESS: ProgressEntry[] = [
  {
    key: 'srcA_100_0',
    position: 320,
    duration: 2400,
    updatedAt: 1700000000000,
  },
];

describe('normalizeImportedHistoryItem', () => {
  it('完整保留 v2 导出格式的全部字段（回归：旧导入逻辑曾把 v2 历史整批丢弃）', () => {
    const entry = normalizeImportedHistoryItem({
      sourceKey: 'custom_1',
      sourceUrl: 'https://api.example.com/vod',
      vodId: '9876',
      title: '流浪地球',
      pic: 'https://img.example.com/a.jpg',
      episodeIndex: 3,
      totalEpisodes: 24,
      playbackPosition: 615,
      duration: 2700,
      timestamp: 1700000000000,
    });
    expect(entry).toEqual({
      id: 'custom_1_9876',
      sourceKey: 'custom_1',
      sourceUrl: 'https://api.example.com/vod',
      vodId: '9876',
      title: '流浪地球',
      pic: 'https://img.example.com/a.jpg',
      episodeIndex: 3,
      totalEpisodes: 24,
      playbackPosition: 615,
      duration: 2700,
      timestamp: 1700000000000,
    });
  });

  it('向后兼容旧版 v1 历史格式（sourceCode / vod_id / episodes）', () => {
    const entry = normalizeImportedHistoryItem(
      {
        sourceCode: 'heimuer',
        vod_id: 42,
        title: '三体',
        episodes: ['https://a/1.m3u8', 'https://a/2.m3u8'],
        episodeIndex: 1,
        playbackPosition: 120,
        duration: 1800,
      },
      123456
    );
    expect(entry).toEqual({
      id: 'heimuer_42',
      sourceKey: 'heimuer',
      sourceUrl: undefined,
      vodId: '42',
      title: '三体',
      pic: undefined,
      episodeIndex: 1,
      totalEpisodes: 2,
      playbackPosition: 120,
      duration: 1800,
      timestamp: 123456,
    });
  });

  it('缺少源或影片 ID 时返回 null', () => {
    expect(normalizeImportedHistoryItem({ title: '空' })).toBeNull();
    expect(normalizeImportedHistoryItem({ sourceKey: 's1' })).toBeNull();
  });
});

describe('parseAndValidateConfigBackup & importConfig 原子校验与回滚', () => {
  it('坏备份（坏 JSON / 坏设置段 / 坏历史条目）在写入前直接拒绝，旧设置与旧历史毫发无损', async () => {
    const cases = [
      '{not-json',
      JSON.stringify({ name: 'OtherApp', data: {} }),
      JSON.stringify({ name: 'LibreTV-Settings', data: { [PERSIST_KEY]: '{broken' } }),
      JSON.stringify({ name: 'LibreTV-Settings', data: { viewingHistory: '{broken' } }),
      JSON.stringify({ name: 'LibreTV-Settings', data: { viewingHistory: '{}' } }),
      JSON.stringify({
        name: 'LibreTV-Settings',
        data: {
          [PERSIST_KEY]: JSON.stringify({ state: { adFilter: false } }),
          viewingHistory: JSON.stringify([
            { sourceKey: 'ok', vodId: '1', title: '正常' },
            null,
          ]),
        },
      }),
      JSON.stringify({
        name: 'LibreTV-Settings',
        data: {
          viewingHistory: JSON.stringify([{ title: '缺少 sourceKey 和 vodId' }]),
        },
      }),
    ];

    for (const badBackup of cases) {
      const mock = makeMockAdapter({
        settings: JSON.stringify({ state: { adFilter: true } }),
        history: EXISTING_HISTORY,
        progress: EXISTING_PROGRESS,
      });
      await expect(importConfig(badBackup, mock.adapter)).rejects.toThrow();
      expect(mock.replaceSpy).not.toHaveBeenCalled();
      expect(mock.setSettingsSpy).not.toHaveBeenCalled();
      expect(mock.readState().history).toEqual(EXISTING_HISTORY);
      expect(mock.readState().progress).toEqual(EXISTING_PROGRESS);
      expect(mock.readState().settings).toBe(JSON.stringify({ state: { adFilter: true } }));
      expect(mock.readState().wal).toBeNull();
    }
  });

  it('IndexedDB 事务写盘失败时，旧设置与旧历史完整保留且清理 WAL', async () => {
    const validBackup = JSON.stringify({
      name: 'LibreTV-Settings',
      data: {
        [PERSIST_KEY]: JSON.stringify({ state: { adFilter: false } }),
        viewingHistory: JSON.stringify([
          { sourceKey: 'newS', vodId: '999', title: '新片', playbackPosition: 100, duration: 1000 },
        ]),
      },
    });
    const mock = makeMockAdapter({
      settings: JSON.stringify({ state: { adFilter: true } }),
      history: EXISTING_HISTORY,
      progress: EXISTING_PROGRESS,
      failOnDbWrite: true,
    });

    await expect(importConfig(validBackup, mock.adapter)).rejects.toThrow('IndexedDB 写入失败');
    expect(mock.readState().settings).toBe(JSON.stringify({ state: { adFilter: true } }));
    expect(mock.readState().history).toEqual(EXISTING_HISTORY);
    expect(mock.readState().progress).toEqual(EXISTING_PROGRESS);
    expect(mock.readState().wal).toBeNull();
  });

  it('localStorage 写入失败（如配额满）时，自动回滚已提交的 IndexedDB 历史与进度', async () => {
    const validBackup = JSON.stringify({
      name: 'LibreTV-Settings',
      data: {
        [PERSIST_KEY]: JSON.stringify({ state: { adFilter: false } }),
        viewingHistory: JSON.stringify([
          { sourceKey: 'newS', vodId: '999', title: '新片', playbackPosition: 100, duration: 1000 },
        ]),
      },
    });
    const mock = makeMockAdapter({
      settings: JSON.stringify({ state: { adFilter: true } }),
      history: EXISTING_HISTORY,
      progress: EXISTING_PROGRESS,
      failOnSetSettings: true,
    });

    await expect(importConfig(validBackup, mock.adapter)).rejects.toThrow('QuotaExceededError');
    expect(mock.replaceSpy).toHaveBeenCalledTimes(2);
    expect(mock.readState().history).toEqual(EXISTING_HISTORY);
    expect(mock.readState().progress).toEqual(EXISTING_PROGRESS);
    expect(mock.readState().settings).toBe(JSON.stringify({ state: { adFilter: true } }));
    expect(mock.readState().wal).toBeNull();
  });

  it('合法备份全量通过校验并原子写入设置、历史与分集进度，完成后清理 WAL 与哨兵', async () => {
    const newSettings = JSON.stringify({ state: { adFilter: false, customAPIs: [] } });
    const backup = JSON.stringify({
      name: 'LibreTV-Settings',
      data: {
        [PERSIST_KEY]: newSettings,
        viewingHistory: JSON.stringify([
          {
            sourceKey: 'newS',
            vodId: '88',
            title: '新剧',
            episodeIndex: 2,
            totalEpisodes: 10,
            playbackPosition: 450,
            duration: 2000,
            timestamp: 1700001000000,
          },
        ]),
      },
    });
    const parsed = parseAndValidateConfigBackup(backup);
    expect(parsed.historyEntries).toHaveLength(1);
    expect(parsed.progressEntries).toEqual([
      { key: 'newS_88_2', position: 450, duration: 2000, updatedAt: 1700001000000 },
    ]);

    const mock = makeMockAdapter({
      settings: JSON.stringify({ state: { adFilter: true } }),
      history: EXISTING_HISTORY,
      progress: EXISTING_PROGRESS,
    });
    await importConfig(backup, mock.adapter);
    expect(mock.readState().settings).toBe(newSettings);
    expect(mock.readState().history).toHaveLength(1);
    expect(mock.readState().history[0].id).toBe('newS_88');
    expect(mock.readState().progress).toEqual([
      { key: 'newS_88_2', position: 450, duration: 2000, updatedAt: 1700001000000 },
    ]);
    expect(mock.readState().wal).toBeNull();
    expect(mock.readState().sentinelTxId).toBeNull();
  });
});

describe('recoverPendingConfigImport 进程中断重启恢复（2-Phase WAL）', () => {
  it('模拟进程在 IndexedDB 提交后、localStorage 写盘前被强杀：重启恢复自动补完新设置，达成「新设置 + 新历史」一致', async () => {
    const oldSettings = JSON.stringify({ state: { adFilter: true } });
    const newSettings = JSON.stringify({ state: { adFilter: false, customAPIs: [{ key: 'k1' }] } });
    const newHistory: HistoryEntry[] = [
      {
        id: 'newS_77',
        sourceKey: 'newS',
        vodId: '77',
        title: '新备份影片',
        episodeIndex: 1,
        totalEpisodes: 8,
        playbackPosition: 200,
        duration: 1800,
        timestamp: 1700002000000,
      },
    ];
    // 复现隔离 Chrome 中途强杀后的落盘状态：WAL 与 IndexedDB 新历史+哨兵已落盘，PERSIST_KEY 仍为旧设置
    const txId = 1700002000123;
    const mock = makeMockAdapter({
      settings: oldSettings,
      wal: JSON.stringify({ txId, settingsRaw: newSettings }),
      sentinelTxId: txId,
      history: newHistory,
      progress: [],
    });

    const firstBoot = await recoverPendingConfigImport(mock.adapter);
    expect(firstBoot).toEqual({ recovered: true, applied: 'committed' });
    expect(mock.readState().settings).toBe(newSettings);
    expect(mock.readState().history).toEqual(newHistory);
    expect(mock.readState().wal).toBeNull();
    expect(mock.readState().sentinelTxId).toBeNull();

    // 第二次重启幂等：无 WAL，保持一致状态不变
    const secondBoot = await recoverPendingConfigImport(mock.adapter);
    expect(secondBoot).toEqual({ recovered: false, applied: 'none' });
    expect(mock.readState().settings).toBe(newSettings);
  });

  it('模拟进程在 IndexedDB 提交前被强杀（WAL 已写但哨兵未提交）：重启清理 WAL，保持「旧设置 + 旧历史」一致', async () => {
    const oldSettings = JSON.stringify({ state: { adFilter: true } });
    const newSettings = JSON.stringify({ state: { adFilter: false } });
    const mock = makeMockAdapter({
      settings: oldSettings,
      wal: JSON.stringify({ txId: 999888, settingsRaw: newSettings }),
      sentinelTxId: null, // IndexedDB 尚未提交
      history: EXISTING_HISTORY,
      progress: EXISTING_PROGRESS,
    });

    const boot = await recoverPendingConfigImport(mock.adapter);
    expect(boot).toEqual({ recovered: false, applied: 'aborted' });
    expect(mock.readState().settings).toBe(oldSettings);
    expect(mock.readState().history).toEqual(EXISTING_HISTORY);
    expect(mock.readState().wal).toBeNull();
  });
});
