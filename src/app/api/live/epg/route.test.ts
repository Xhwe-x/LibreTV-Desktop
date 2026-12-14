import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => null,
  jsonError: (message: string, status: number) =>
    new Response(JSON.stringify({ error: message }), { status }),
}));

vi.mock('@/lib/ssrf', () => ({
  checkLiveUrlAllowed: vi.fn(async () => ({ ok: true })),
}));

const fetchUpstreamMock = vi.fn();
vi.mock('@/lib/fetch-utils', () => ({
  fetchUpstream: (...args: unknown[]) => fetchUpstreamMock(...args),
}));

import { GET } from './route';

function fmtXmltvDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0000`;
}

function makeXmltv(channel: string, startMs: number, stopMs: number, title: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <programme start="${fmtXmltvDate(startMs)}" stop="${fmtXmltvDate(stopMs)}" channel="${channel}">
    <title>${title}</title>
  </programme>
</tv>`;
}

describe('GET /api/live/epg 缓存与跨档强制刷新', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T10:00:00Z'));
    fetchUpstreamMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('带 force=1 时绕过 6 小时缓存立刻抓取最新节目单', async () => {
    const now = Date.now();
    const epgUrl = 'https://epg.example.com/force-test.xml';
    fetchUpstreamMock
      .mockResolvedValueOnce(new Response(makeXmltv('cctv1', now - 1000, now + 3600_000, '旧节目')))
      .mockResolvedValueOnce(new Response(makeXmltv('cctv1', now - 1000, now + 3600_000, '新节目')));

    const r1 = await GET(new Request(`http://localhost/api/live/epg?url=${encodeURIComponent(epgUrl)}&channel=cctv1`));
    const d1 = (await r1.json()) as { current?: { title: string } };
    expect(d1.current?.title).toBe('旧节目');
    expect(fetchUpstreamMock).toHaveBeenCalledTimes(1);

    // 常规命中缓存
    const r2 = await GET(new Request(`http://localhost/api/live/epg?url=${encodeURIComponent(epgUrl)}&channel=cctv1`));
    const d2 = (await r2.json()) as { current?: { title: string } };
    expect(d2.current?.title).toBe('旧节目');
    expect(fetchUpstreamMock).toHaveBeenCalledTimes(1);

    // force=1 强制绕过缓存获取最新节目单
    const r3 = await GET(
      new Request(`http://localhost/api/live/epg?url=${encodeURIComponent(epgUrl)}&channel=cctv1&force=1`)
    );
    const d3 = (await r3.json()) as { current?: { title: string } };
    expect(d3.current?.title).toBe('新节目');
    expect(fetchUpstreamMock).toHaveBeenCalledTimes(2);
  });

  it('最后一档节目已过期且超过冷却期后，即便未传 force=1 也会自动回源更新而非返回旧缓存', async () => {
    const now = Date.now();
    const epgUrl = 'https://epg.example.com/expired-test.xml';
    // 第一轮节目在 2 分钟后结束
    fetchUpstreamMock
      .mockResolvedValueOnce(new Response(makeXmltv('cctv2', now - 60_000, now + 120_000, '今日最后一档')))
      .mockResolvedValueOnce(new Response(makeXmltv('cctv2', now + 120_000, now + 3600_000, '次日首档')));

    const r1 = await GET(new Request(`http://localhost/api/live/epg?url=${encodeURIComponent(epgUrl)}&channel=cctv2`));
    const d1 = (await r1.json()) as { current?: { title: string } };
    expect(d1.current?.title).toBe('今日最后一档');
    expect(fetchUpstreamMock).toHaveBeenCalledTimes(1);

    // 时钟推进 3 分钟：最后一档已结束，且距离上次抓取已超过 60 秒冷却
    vi.advanceTimersByTime(180_000);

    const r2 = await GET(new Request(`http://localhost/api/live/epg?url=${encodeURIComponent(epgUrl)}&channel=cctv2`));
    const d2 = (await r2.json()) as { current?: { title: string } };
    expect(d2.current?.title).toBe('次日首档');
    expect(fetchUpstreamMock).toHaveBeenCalledTimes(2);
  });
});
