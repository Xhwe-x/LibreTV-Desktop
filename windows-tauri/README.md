# LibreTV Desktop
基于 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV) 的非官方 Tauri v2 桌面封装。原始提交：`ae1c250f6ac1e4474e33fa247d4048d954c03d3f`，上游版本 2.24.0。此归档是源码原型，不是 Windows 安装包。

## 技术方案
- 现有 Next.js 项目按官方 standalone 方式构建，前端与接口源码保持不改。Tauri 壳、Node 启动器、资源组装脚本放在 `windows-tauri/`，可单独迁到新仓库。发布时固定一次上游提交，测试过再升级，不在用户端直接拉 main。
- 应用自带 Node，只在 `127.0.0.1:48627` 启动；首版不需要账号、远程部署、自装 Node 或 Docker。应用与用户配置留在本机；在线源仍然需要联网。不预装点播、直播和订阅源。端口固定以保持现有浏览器存储的地址不变。
- 壳内已写入托盘菜单、关闭窗口转托盘、Ctrl+Shift+F12 显示／隐藏及暂停、当前窗口缩小置顶。小窗是同一播放页面，不新开另一个播放器；拖动、窗口尺寸、快捷键冲突和恢复焦点需 Win10/11 真机验收。
- HTTP 和 SOCKS5 代理暂未接入。仅设置 WebView2 或 HTTP_PROXY 不代表后端走代理；要分开验收搜索、直播、播放清单和分片，并保留上游对 DNS、私网地址和逐跳重定向的检查。代理失败不能未提示就回退为直连。
- PotPlayer 暂未接入。外部播放器没有 WebView 登录 Cookie；仅当选中的是公开直连媒体时才能简单转交 URL。依赖授权头的源需要受限的本机播放桥，不能把会话密码或持久密钥写到命令行。IINA 仅 macOS，内嵌 MPV 后置。
- 自动更新暂未接入。公开发布建议用 GitHub Releases，安装版本与上游版本分别记录。Tauri updater 需持久维护签名密钥，并发布带有效签名的安装文件和更新清单；与 Windows Authenticode 是两回事。安装程序默认轻量，只有机器缺 WebView2 时才联网补装。确实有隔离网络场景再单出 offlineInstaller 版。

## 构建（Windows x64 / PowerShell 7）
需要 Node.js 24.22.3、Rust stable、Visual Studio Build Tools（MSVC、Windows SDK）。从归档根目录运行：
```powershell
./windows-tauri/stage.ps1
node ./windows-tauri/smoke-sidecar.cjs ./windows-tauri/src-tauri/payload
Set-Location windows-tauri
rustup target add x86_64-pc-windows-msvc
npx --yes @tauri-apps/cli@2.11.4 build --target x86_64-pc-windows-msvc
```
也可在自己的仓库运行 `Windows Tauri desktop preview`，从 Actions 下载 NSIS 预览产物。这个工作流只输出产物，不修改 GitHub Releases。已通过 Windows x64 MSVC 目标的 Rust `cargo check --locked` 交叉检查，该检查不生成安装包。本地已验证 Next.js 生产构建、648 项上游测试（1 跳过）、sidecar 登录／无预置源／页面与静态资源／断开父进程管道即退出。还没有原生 Windows 的构建、安装和启动实测。

上游许可证 AGPL-3.0-or-later。公开分发时保留原许可、项目归属及对应源代码与构建脚本。

## Windows 验收
1. 在新 Win 10/11 x64 用户配置中安装，确认无需预装 Node 或 Docker。启动后应直达主界面。
2. 以有权限的测试源检查搜索、播放、退出再开后的历史；再试关闭转托盘、快捷键、置顶、完全退出后服务不再监听。
3. 测试升级和卸载。公开发布前另做媒体播放、代理路径、下载权限以及不向内网开放的检查。
