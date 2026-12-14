'use client';

import { useEffect, useState } from 'react';
import { useAuth } from '@/components/auth';
import { openExternalUrl } from '@/lib/ui-shell';

const UPSTREAM_REPO_URL = 'https://github.com/LibreSpark/LibreTV';
const UPSTREAM_TAGS_API = 'https://api.github.com/repos/LibreSpark/LibreTV/tags?per_page=1';

type UpstreamUpdate = { status: 'checking' | 'latest' | 'newer'; latest?: string };

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function useUpstreamUpdate(current: string | null, enabled: boolean): UpstreamUpdate | null {
  const [state, setState] = useState<UpstreamUpdate | null>(enabled ? { status: 'checking' } : null);
  useEffect(() => {
    if (!enabled || !current || current === 'dev') {
      setState(null);
      return;
    }
    const cacheKey = `upstream-latest-tag:${current}`;
    const cached = sessionStorage.getItem(cacheKey);
    if (cached) {
      setState(
        compareVersions(cached, current) > 0
          ? { status: 'newer', latest: cached }
          : { status: 'latest' }
      );
      return;
    }
    let alive = true;
    fetch(UPSTREAM_TAGS_API)
      .then((r) => (r.ok ? r.json() : []))
      .then((tags: { name?: string }[]) => {
        const name = tags[0]?.name?.replace(/^v/, '');
        if (!name || !alive) return;
        try {
          sessionStorage.setItem(cacheKey, name);
        } catch {
          /* 忽略 */
        }
        setState(
          compareVersions(name, current) > 0
            ? { status: 'newer', latest: name }
            : { status: 'latest' }
        );
      })
      .catch(() => {
        if (alive) setState(null);
      });
    return () => {
      alive = false;
    };
  }, [current, enabled]);
  return state;
}

function UpdateTip({ update }: { update: UpstreamUpdate | null }) {
  const tip =
    update === null
      ? null
      : update.status === 'newer'
        ? `发现上游新版本 v${update.latest}`
        : update.status === 'latest'
          ? '已是最新版本'
          : '正在检测更新…';
  if (!tip) return null;
  return (
    <span className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1.5 hidden -translate-x-1/2 whitespace-nowrap rounded-md border border-line bg-chip px-2 py-1 text-faint shadow-sm group-hover:block">
      {tip}
    </span>
  );
}

/** 全站统一页脚：区分桌面版与网页版版本号，外链经安全桥接在系统浏览器打开 */
export function SiteFooter() {
  const { version, desktop, desktopVersion } = useAuth();
  const upstreamUpdate = useUpstreamUpdate(version, !desktop);

  return (
    <footer className="border-t border-line py-4">
      <p className="text-center text-xs text-faint">
        {desktop && (
          <>
            <span className="text-muted font-medium">
              LibreTV Desktop{desktopVersion ? ` v${desktopVersion}` : ''}
            </span>
            {' · 基于 '}
          </>
        )}
        <a
          href={UPSTREAM_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            if (desktop) {
              e.preventDefault();
              void openExternalUrl(UPSTREAM_REPO_URL);
            }
          }}
          className="group relative inline-block hover:text-accent transition-colors"
        >
          LibreTV{version ? ` v${version}` : ''}
          {!desktop && version && <UpdateTip update={upstreamUpdate} />}
        </a>
        {' · '}
        AGPL-3.0 License
      </p>
    </footer>
  );
}
