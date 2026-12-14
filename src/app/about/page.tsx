'use client';

import { Header } from '@/components/header';
import { SiteFooter } from '@/components/site-footer';
import { useAuth } from '@/components/auth';
import { openSettings, openShortcuts } from '@/lib/ui-shell';

interface ShortcutGroup {
  title: string;
  items: { keys: string[]; desc: string }[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: '全局导航',
    items: [
      { keys: ['Ctrl', 'K'], desc: '聚焦顶部搜索框（或直接按 /）' },
      { keys: ['Ctrl', ','], desc: '打开设置面板' },
      { keys: ['Ctrl', 'H'], desc: '打开观看历史' },
      { keys: ['Ctrl', 'J'], desc: '打开下载管理' },
      { keys: ['?'], desc: '随时呼出快捷键速查弹窗' },
      { keys: ['Alt', 'P'], desc: '桌面端切换置顶小窗（迷你模式）' },
      { keys: ['Ctrl', 'Shift', 'F12'], desc: '桌面端全局老板键：一键隐藏 / 呼出窗口' },
    ],
  },
  {
    title: '点播播放器',
    items: [
      { keys: ['Space'], desc: '播放 / 暂停' },
      { keys: ['←', '→'], desc: '快退 / 快进 5 秒（按住 → 可临时 3 倍速）' },
      { keys: ['Shift', '←/→'], desc: '快退 / 快进 30 秒' },
      { keys: ['↑', '↓'], desc: '音量 +5% / -5%' },
      { keys: ['M'], desc: '静音 / 取消静音' },
      { keys: ['W'], desc: '网页全屏' },
      { keys: ['F'], desc: '系统全屏' },
      { keys: ['T'], desc: '剧场模式（折叠右侧选集栏）' },
      { keys: ['[', ']', '\\'], desc: '倍速 -0.25× / +0.25× / 恢复 1×' },
      { keys: ['0–9'], desc: '跳转至全片 0%–90% 位置' },
      { keys: ['Alt', '←/→'], desc: '上一集 / 下一集' },
      { keys: ['Shift', 'I/O/S/E'], desc: '标记片头 / 片尾 / 中段起点与终点' },
    ],
  },
  {
    title: '电视直播',
    items: [
      { keys: ['↑', '↓'], desc: '上一个 / 下一个频道' },
      { keys: ['Backspace'], desc: '快速切回上一个频道' },
      { keys: ['Space'], desc: '暂停 / 恢复并追回实时流' },
      { keys: ['R'], desc: '重新加载当前频道流' },
      { keys: ['T'], desc: '展开 / 收起频道列表栏' },
    ],
  },
];

export default function AboutPage() {
  const { version, desktop, desktopVersion } = useAuth();
  const coreVer = version || '2.24.0';

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main className="flex-1 max-w-3xl w-full mx-auto px-4 py-8 sm:py-10 space-y-8">
        <section className="card p-5 sm:p-6 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h1 className="text-xl font-bold text-content">
                {desktop ? '关于 LibreTV Desktop' : '关于 LibreTV'}
              </h1>
              <p className="text-xs text-faint mt-0.5">
                {desktop
                  ? `桌面客户端 v${desktopVersion || '0.1.0'} · 内核基于 LibreTV v${coreVer}`
                  : `版本 v${coreVer}`}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button type="button" className="btn-ghost btn-sm" onClick={() => openShortcuts()}>
                快捷键速查 (?)
              </button>
              <button type="button" className="btn-primary btn-sm" onClick={() => openSettings()}>
                打开设置
              </button>
            </div>
          </div>
          <p className="text-sm text-muted leading-relaxed">
            {desktop
              ? 'LibreTV Desktop 是面向 Windows 桌面端深度定制的本地影视聚合与电视直播播放器。应用在你的电脑本机（127.0.0.1）运行轻量服务，支持多点播源并行搜索、M3U 直播与节目单、置顶小窗、离线整集下载与快捷键操作，无需注册、无内嵌广告。'
              : 'LibreTV 是一个免费的在线视频搜索与观看平台。输入片名即可在多个点播源中聚合搜索，无需注册、无内嵌广告、不存储任何视频文件。所有播放内容均来自第三方公开接口。'}
          </p>
        </section>

        <section className="space-y-4">
          <h2 className="text-base font-semibold text-content">键盘快捷键</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {SHORTCUT_GROUPS.map((group) => (
              <div
                key={group.title}
                className="card p-4 space-y-2.5 md:first:col-span-2"
              >
                <h3 className="text-xs font-semibold text-accent uppercase tracking-wider">
                  {group.title}
                </h3>
                <ul className="space-y-1.5">
                  {group.items.map((item) => (
                    <li
                      key={item.desc}
                      className="flex items-center justify-between gap-3 text-xs"
                    >
                      <span className="text-muted">{item.desc}</span>
                      <span className="flex items-center gap-1 shrink-0">
                        {item.keys.map((k) => (
                          <kbd
                            key={k}
                            className="px-1.5 py-0.5 rounded border border-line bg-chip text-[11px] font-mono text-content"
                          >
                            {k}
                          </kbd>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-content">隐私与本地存储</h2>
          <p className="text-sm text-muted leading-relaxed">
            {desktop
              ? '你的点播源、直播源、观看进度、搜索历史与离线分片缓存全部保存在本机（浏览器 IndexedDB / Cache Storage 与本地应用配置目录），不会上传至任何第三方服务器。可在「设置 → 配置与存储」随时导出备份或单项清理。'
              : '你的搜索历史、观看进度等数据仅保存在本设备浏览器中（IndexedDB），不会上传到服务器。聚合搜索请求由服务端代理转发，第三方数据源不会看到你的 IP 地址。'}
          </p>
        </section>

        <section className="space-y-2">
          <h2 className="text-base font-semibold text-content">免责声明</h2>
          <p className="text-sm text-faint leading-relaxed">
            本项目不存储、不制作任何视频内容，仅提供第三方公开接口的聚合与播放能力。
            请尊重版权，所有内容的合法性由对应数据源负责。
          </p>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}
