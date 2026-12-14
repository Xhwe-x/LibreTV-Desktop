/**
 * 下载相关设置的本地存储。
 *
 * 与视频缓存设置（video-cache.ts）分开放：两者语义与生命周期无关，
 * 共用一个 key 会让「清空视频缓存」之类的操作意外重置下载偏好。
 */

const SETTINGS_KEY = 'libretv-download-settings';

export type DownloadFormat = 'MP4' | 'TS';

export interface DownloadSettings {
  /**
   * 经服务端/本机中转下载：m3u8 与分片全部经 /api/proxy 转发，用于直连被 CORS /
   * 防盗链 / 混合内容拦下的源。网页部署开启后流量经服务器，故默认关闭；
   * 桌面端为本机代理，用户可随时按需开启。
   */
  proxy: boolean;
  /** 新建下载任务的默认封装格式（默认 MP4 兼容性最好；TS 无需转封装速度略快） */
  defaultFormat: DownloadFormat;
}

export const DEFAULT_DOWNLOAD_SETTINGS: DownloadSettings = {
  proxy: false,
  defaultFormat: 'MP4',
};

export function normalizeDownloadSettings(input: unknown): DownloadSettings {
  const raw = (input ?? {}) as Partial<DownloadSettings>;
  return {
    proxy: raw.proxy === true,
    defaultFormat: raw.defaultFormat === 'TS' ? 'TS' : 'MP4',
  };
}

export function loadDownloadSettings(): DownloadSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return normalizeDownloadSettings(raw ? JSON.parse(raw) : undefined);
  } catch {
    return { ...DEFAULT_DOWNLOAD_SETTINGS };
  }
}

export function saveDownloadSettings(next: Partial<DownloadSettings>): DownloadSettings {
  const merged = normalizeDownloadSettings({ ...loadDownloadSettings(), ...next });
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
  } catch {
    /* 隐私模式等场景忽略 */
  }
  return merged;
}
