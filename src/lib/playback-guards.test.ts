import { describe, expect, it } from 'vitest';
import {
  canReportEpisodeProgress,
  nextLiveFallbackStage,
  reconcileStaleDownloadStatus,
  resolveAutoplayCountdownAction,
  resolveCurrentEpgProgram,
  resolveProgressTargetIndex,
  shouldCommitDownloadCompletion,
  shouldRestorePlaybackPosition,
} from './playback-guards';

describe('点播分集进度隔离（防 A 集迟到进度覆盖 B 集）', () => {
  it('底层承载的 episodeKey 与当前目标集不一致时，拒绝上报进度', () => {
    expect(
      canReportEpisodeProgress({
        loadedEpisodeKey: 's1:vod1:0',
        currentEpisodeKey: 's1:vod1:1',
        restored: true,
        playbackStarted: true,
        ended: false,
        duration: 2400,
      })
    ).toBe(false);
  });

  it('未完成恢复、未起播或已播完时，拒绝上报进度', () => {
    const base = {
      loadedEpisodeKey: 's1:vod1:1',
      currentEpisodeKey: 's1:vod1:1',
      restored: true,
      playbackStarted: true,
      ended: false,
      duration: 2400,
    };
    expect(canReportEpisodeProgress({ ...base, restored: false })).toBe(false);
    expect(canReportEpisodeProgress({ ...base, playbackStarted: false })).toBe(false);
    expect(canReportEpisodeProgress({ ...base, ended: true })).toBe(false);
    expect(canReportEpisodeProgress({ ...base, duration: 0 })).toBe(false);
    expect(canReportEpisodeProgress(base)).toBe(true);
  });

  it('A 集切集前尾进度携带 A 集 episodeKey 时严格落回 A 集，绝不覆盖 B 集', () => {
    expect(
      resolveProgressTargetIndex({
        sourceKey: 's1',
        vodId: 'vod1',
        currentIndex: 1, // 已切到 B 集
        reportedEpisodeKey: 's1:vod1:0', // A 集的迟到/切换前上报
      })
    ).toBe(0);

    // 跨片源/跨剧的错配 key 直接丢弃
    expect(
      resolveProgressTargetIndex({
        sourceKey: 's1',
        vodId: 'vod1',
        currentIndex: 1,
        reportedEpisodeKey: 's2:vod999:0',
      })
    ).toBeNull();
  });
});

describe('自动连播倒计时守卫（防关闭自动连播后仍切集）', () => {
  it('倒计时进行中甚至到达 0 秒时，一旦关闭 autoplayNext 必须立即取消而非切集', () => {
    expect(
      resolveAutoplayCountdownAction({
        autoplayNext: false,
        countdown: 2,
        currentIndex: 0,
        totalEpisodes: 10,
      })
    ).toEqual({ action: 'cancel' });

    expect(
      resolveAutoplayCountdownAction({
        autoplayNext: false,
        countdown: 0,
        currentIndex: 0,
        totalEpisodes: 10,
      })
    ).toEqual({ action: 'cancel' });
  });

  it('开启 autoplayNext 时正常倒计时并在 0 秒推进下一集；最后一集直接取消', () => {
    expect(
      resolveAutoplayCountdownAction({
        autoplayNext: true,
        countdown: 3,
        currentIndex: 0,
        totalEpisodes: 3,
      })
    ).toEqual({ action: 'tick', nextCountdown: 2 });

    expect(
      resolveAutoplayCountdownAction({
        autoplayNext: true,
        countdown: 0,
        currentIndex: 0,
        totalEpisodes: 3,
      })
    ).toEqual({ action: 'advance', nextIndex: 1 });

    expect(
      resolveAutoplayCountdownAction({
        autoplayNext: true,
        countdown: 0,
        currentIndex: 2,
        totalEpisodes: 3,
      })
    ).toEqual({ action: 'cancel' });
  });
});

describe('直播容错回退链（有界推进，避免切代理后死循环或转圈）', () => {
  it('HLS 回退链单调收敛：hls-direct -> hls-proxy -> native-proxy -> 终止（不再回退直连）', () => {
    const seq: string[] = [];
    let stage: ReturnType<typeof nextLiveFallbackStage> = 'hls-direct';
    while (stage) {
      seq.push(stage);
      stage = nextLiveFallbackStage(stage);
    }
    expect(seq).toEqual(['hls-direct', 'hls-proxy', 'native-proxy']);
  });

  it('FLV 与原生流均严格单调收敛到终止态', () => {
    expect(nextLiveFallbackStage('flv-direct')).toBe('flv-proxy');
    expect(nextLiveFallbackStage('flv-proxy')).toBeNull();
    expect(nextLiveFallbackStage('native-direct')).toBe('native-proxy');
    expect(nextLiveFallbackStage('native-proxy')).toBeNull();
  });
});

describe('下载刷新自愈与取消结算守卫', () => {
  it('刷新后无活跃句柄的 downloading / waiting 任务自动归位为 paused，不再卡死在下载中', () => {
    expect(reconcileStaleDownloadStatus('downloading', false, false)).toBe('paused');
    expect(reconcileStaleDownloadStatus('waiting', false, false)).toBe('paused');
    // 正在运行的任务与本会话已选保存目标的排队任务保持原态
    expect(reconcileStaleDownloadStatus('downloading', true, false)).toBe('downloading');
    expect(reconcileStaleDownloadStatus('waiting', false, true)).toBe('waiting');
    expect(reconcileStaleDownloadStatus('completed', false, false)).toBe('completed');
    expect(reconcileStaleDownloadStatus('error', false, false)).toBe('error');
  });

  it('已取消或记录已删的任务绝不允许提交为 completed / 误报成功', () => {
    expect(shouldCommitDownloadCompletion({ aborted: true, recordExists: true })).toBe(false);
    expect(shouldCommitDownloadCompletion({ aborted: false, recordExists: false })).toBe(false);
    expect(shouldCommitDownloadCompletion({ aborted: true, recordExists: false })).toBe(false);
    expect(shouldCommitDownloadCompletion({ aborted: false, recordExists: true })).toBe(true);
  });
});

describe('换源 4-10 秒显式续播与普通历史恢复阈值', () => {
  it('换源显式传入 ?position=4..10 秒时精确续播，不再被 >10s 阈值丢弃', () => {
    expect(shouldRestorePlaybackPosition({ position: 4, duration: 2400, explicit: true })).toBe(true);
    expect(shouldRestorePlaybackPosition({ position: 10, duration: 2400, explicit: true })).toBe(true);
    expect(shouldRestorePlaybackPosition({ position: 1, duration: 2400, explicit: true })).toBe(false);
    expect(shouldRestorePlaybackPosition({ position: 2399, duration: 2400, explicit: true })).toBe(false);
  });

  it('普通历史自动恢复仍保持 >10s 阈值，避免刚开播几秒误跳转', () => {
    expect(shouldRestorePlaybackPosition({ position: 6, duration: 2400, explicit: false })).toBe(false);
    expect(shouldRestorePlaybackPosition({ position: 10, duration: 2400, explicit: false })).toBe(false);
    expect(shouldRestorePlaybackPosition({ position: 11, duration: 2400, explicit: false })).toBe(true);
  });
});

describe('EPG 跨节目动态切换', () => {
  const programs = [
    { start: 1000, stop: 2000, title: '节目 A' },
    { start: 2000, stop: 3000, title: '节目 B' },
  ];

  it('时间越过节目 A 结束边界后，即便服务端快照仍指向节目 A 也立刻切到节目 B', () => {
    expect(resolveCurrentEpgProgram(programs, 1500, programs[0])?.title).toBe('节目 A');
    expect(resolveCurrentEpgProgram(programs, 2000, programs[0])?.title).toBe('节目 B');
    expect(resolveCurrentEpgProgram(programs, 2500, programs[0])?.title).toBe('节目 B');
  });

  it('已超过全部已缓存节目结束时间时返回 undefined，不再停留在旧节目 100%', () => {
    expect(resolveCurrentEpgProgram(programs, 3100, programs[0])).toBeUndefined();
  });
});
