/**
 * 播放、直播容错与下载状态机的纯函数守卫（供组件与单元测试共用）：
 * - 点播进度归属隔离：杜绝 A 集迟到的 timeupdate / pause / 异步恢复覆盖 B 集进度；
 * - 自动连播倒计时决策：倒计时期间关闭「自动连播」必须立即中止，绝不切集；
 * - 直播回退链路：直连 → 代理 → 原生代理 有界推进，且每阶段独立重置超时计时器；
 * - 下载队列恢复与取消结算：刷新后残留的 downloading/waiting 归位为 paused，已取消任务绝不误报完成。
 */

export const LIVE_STAGE_TIMEOUT_MS = 15_000;

export interface EpisodeProgressCheck {
  loadedEpisodeKey: string | undefined;
  currentEpisodeKey: string | undefined;
  restored: boolean;
  playbackStarted: boolean;
  ended: boolean;
  duration: number;
}

/** 仅当底层播放器当前承载的剧集与目标一致、且已完成进度恢复并正常起播时，才允许上报进度 */
export function canReportEpisodeProgress(check: EpisodeProgressCheck): boolean {
  if (!check.loadedEpisodeKey || !check.currentEpisodeKey) return false;
  if (check.loadedEpisodeKey !== check.currentEpisodeKey) return false;
  if (!check.restored || !check.playbackStarted || check.ended) return false;
  return Number.isFinite(check.duration) && check.duration > 0;
}

/**
 * 解析进度上报归属的分集下标：
 * - 无 reportedEpisodeKey 时归属当前集；
 * - 有 reportedEpisodeKey 且前缀 `${sourceKey}:${vodId}:` 一致时，严格写入其真实下标（即便已切到 B 集，A 集尾帧也只落到 A 集，绝不覆盖 B 集）；
 * - 跨剧/跨源错配时直接丢弃（返回 null）。
 */
export function resolveProgressTargetIndex(params: {
  sourceKey: string;
  vodId: string;
  currentIndex: number;
  reportedEpisodeKey?: string;
}): number | null {
  const { sourceKey, vodId, currentIndex, reportedEpisodeKey } = params;
  if (!reportedEpisodeKey) return currentIndex;
  const prefix = `${sourceKey}:${vodId}:`;
  if (!reportedEpisodeKey.startsWith(prefix)) return null;
  const parsed = Number.parseInt(reportedEpisodeKey.slice(prefix.length), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

export type AutoplayCountdownDecision =
  | { action: 'noop' }
  | { action: 'cancel' }
  | { action: 'tick'; nextCountdown: number }
  | { action: 'advance'; nextIndex: number };

/** 自动连播 3 秒倒计时状态推进：若中途关闭「自动连播」，必须立刻取消而不切集 */
export function resolveAutoplayCountdownAction(params: {
  autoplayNext: boolean;
  countdown: number | null;
  currentIndex: number;
  totalEpisodes: number;
}): AutoplayCountdownDecision {
  const { autoplayNext, countdown, currentIndex, totalEpisodes } = params;
  if (countdown === null) return { action: 'noop' };
  if (!autoplayNext || currentIndex >= totalEpisodes - 1) {
    return { action: 'cancel' };
  }
  if (countdown <= 0) {
    return { action: 'advance', nextIndex: currentIndex + 1 };
  }
  return { action: 'tick', nextCountdown: countdown - 1 };
}

export type LivePlayStage =
  | 'hls-direct'
  | 'hls-proxy'
  | 'flv-direct'
  | 'flv-proxy'
  | 'native-direct'
  | 'native-proxy';

/** 直播起播前的有界容错回退表：不走回头路（如代理失败后不再回退重连已失败的直连） */
export function nextLiveFallbackStage(current: LivePlayStage): LivePlayStage | null {
  switch (current) {
    case 'hls-direct':
      return 'hls-proxy';
    case 'hls-proxy':
      return 'native-proxy';
    case 'flv-direct':
      return 'flv-proxy';
    case 'flv-proxy':
      return null;
    case 'native-direct':
      return 'native-proxy';
    case 'native-proxy':
      return null;
  }
}

export type PersistedDownloadStatus = 'waiting' | 'downloading' | 'paused' | 'completed' | 'error';

/**
 * 页面刷新/重启后校正持久化下载任务状态：
 * 内存中无活跃运行句柄且无保存目标的 downloading / waiting 任务，一律归位为 paused，
 * 避免刷新后永久卡在「下载中」或无目标启动报错。
 */
export function reconcileStaleDownloadStatus(
  status: PersistedDownloadStatus,
  hasRunningHandle: boolean,
  hasPendingTarget: boolean
): PersistedDownloadStatus {
  if (status === 'downloading' && !hasRunningHandle) return 'paused';
  if (status === 'waiting' && !hasRunningHandle && !hasPendingTarget) return 'paused';
  return status;
}

/** 下载 Promise 结算时是否允许落库为已完成并提示成功：已中止或记录已删时一律拒绝 */
export function shouldCommitDownloadCompletion(params: {
  aborted: boolean;
  recordExists: boolean;
}): boolean {
  return !params.aborted && params.recordExists;
}

/**
 * 判定起播时是否应跳转到目标续播位置：
 * - explicit=true（如换源携带的 ?position=4..10s）：只要 >= 2 秒且距片尾留余量即精确续播；
 * - explicit=false（普通历史自动恢复）：维持 > 10 秒阈值，避免刚点开几秒又重新跳转打断体验。
 */
export function shouldRestorePlaybackPosition(params: {
  position: number;
  duration: number;
  explicit?: boolean;
}): boolean {
  const { position, duration, explicit = false } = params;
  if (!Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0) return false;
  const minThreshold = explicit ? 2 : 10;
  const passesMin = explicit ? position >= minThreshold : position > minThreshold;
  return passesMin && position < duration - 2;
}

export interface EpgTimeSlot {
  start: number;
  stop: number;
  title: string;
}

/**
 * 按当前本地时钟 now 从完整节目单中动态解析「正在播出」的节目，
 * 避免依赖首次请求时服务端快照的 data.current 导致跨节目边界后一直卡在旧节目 100%。
 */
export function resolveCurrentEpgProgram<T extends EpgTimeSlot>(
  programs: T[],
  now: number,
  serverCurrent?: T
): T | undefined {
  const active = programs.find((p) => p.start <= now && p.stop > now);
  if (active) return active;
  if (serverCurrent && serverCurrent.start <= now && serverCurrent.stop > now) {
    return serverCurrent;
  }
  return undefined;
}

