import { describe, expect, it } from 'vitest';
import { DEFAULT_DOWNLOAD_SETTINGS, normalizeDownloadSettings } from './download-settings';

describe('normalizeDownloadSettings', () => {
  it('缺省与非法输入回落到默认值（proxy=false, defaultFormat=MP4）', () => {
    expect(normalizeDownloadSettings(undefined)).toEqual(DEFAULT_DOWNLOAD_SETTINGS);
    expect(normalizeDownloadSettings({ proxy: 'yes', defaultFormat: 'MKV' })).toEqual({
      proxy: false,
      defaultFormat: 'MP4',
    });
  });

  it('保留合法的 proxy 与 TS 格式配置', () => {
    expect(normalizeDownloadSettings({ proxy: true, defaultFormat: 'TS' })).toEqual({
      proxy: true,
      defaultFormat: 'TS',
    });
  });
});
