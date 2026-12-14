#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rand::Rng;
use std::{
    error::Error,
    fs,
    io::{BufRead, BufReader},
    net::{Ipv4Addr, SocketAddrV4, TcpListener},
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{Cookie, NewWindowResponse, WebviewWindowBuilder},
    LogicalSize, Manager, PhysicalPosition, PhysicalSize, Url, WebviewUrl,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

type AnyError = Box<dyn Error>;
const HOST: &str = "127.0.0.1";
const PORT: u16 = 48627;
const BASE: &str = "http://127.0.0.1:48627";
const DEFAULT_WIDTH: f64 = 1240.0;
const DEFAULT_HEIGHT: f64 = 820.0;
const COMPACT_WIDTH: f64 = 600.0;
const COMPACT_HEIGHT: f64 = 338.0;
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Clone, Debug)]
struct WindowBounds {
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    maximized: bool,
}

#[derive(Clone, Debug)]
struct DesktopPrefs {
    close_action: String,
    pause_on_hide: bool,
    bounds: Option<WindowBounds>,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            close_action: "tray".to_string(),
            pause_on_hide: true,
            bounds: None,
        }
    }
}

#[derive(Default)]
struct RuntimeState {
    child: Option<Child>,
    prefs: DesktopPrefs,
    compact: bool,
    pre_compact_bounds: Option<WindowBounds>,
    starting: bool,
    last_startup_error: Option<String>,
}

#[derive(Default)]
struct DesktopState(Mutex<RuntimeState>);

impl DesktopState {
    fn stop(&self) {
        let child = self.0.lock().ok().and_then(|mut s| s.child.take());
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn prefs_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("desktop-prefs.json"))
}

fn load_prefs(app: &tauri::AppHandle) -> DesktopPrefs {
    let Some(path) = prefs_path(app) else {
        return DesktopPrefs::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return DesktopPrefs::default();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return DesktopPrefs::default();
    };
    let close_action = match val.get("closeAction").and_then(|v| v.as_str()) {
        Some("exit") => "exit".to_string(),
        _ => "tray".to_string(),
    };
    let pause_on_hide = val
        .get("pauseOnHide")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let bounds = val.get("bounds").and_then(|b| {
        let width = b.get("width")?.as_u64()? as u32;
        let height = b.get("height")?.as_u64()? as u32;
        let x = b.get("x")?.as_i64()? as i32;
        let y = b.get("y")?.as_i64()? as i32;
        let maximized = b.get("maximized").and_then(|v| v.as_bool()).unwrap_or(false);
        if (460..=7680).contains(&width)
            && (320..=4320).contains(&height)
            && (-10000..=20000).contains(&x)
            && (-10000..=20000).contains(&y)
        {
            Some(WindowBounds {
                width,
                height,
                x,
                y,
                maximized,
            })
        } else {
            None
        }
    });
    DesktopPrefs {
        close_action,
        pause_on_hide,
        bounds,
    }
}

fn save_prefs(app: &tauri::AppHandle, prefs: &DesktopPrefs) -> Result<(), String> {
    let path = prefs_path(app).ok_or_else(|| "无法定位桌面配置目录".to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录：{e}"))?;
    }
    let bounds_json = prefs.bounds.as_ref().map(|b| {
        serde_json::json!({
            "width": b.width,
            "height": b.height,
            "x": b.x,
            "y": b.y,
            "maximized": b.maximized,
        })
    });
    let payload = serde_json::json!({
        "closeAction": prefs.close_action,
        "pauseOnHide": prefs.pause_on_hide,
        "bounds": bounds_json,
    });
    let text = serde_json::to_string_pretty(&payload).map_err(|e| format!("配置序列化失败：{e}"))?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, &text).map_err(|e| format!("桌面偏好写入磁盘失败：{e}"))?;
    if fs::rename(&tmp_path, &path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        fs::write(&path, &text).map_err(|e| format!("桌面偏好写入磁盘失败：{e}"))?;
    }
    Ok(())
}

fn capture_bounds(win: &tauri::WebviewWindow) -> Option<WindowBounds> {
    if win.is_minimized().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) {
        return None;
    }
    let maximized = win.is_maximized().unwrap_or(false);
    let size = win.inner_size().ok()?;
    let pos = win.outer_position().ok()?;
    // Windows 最小化时坐标会落在 -32000，必须过滤避免污染持久化位置
    if size.width < 460 || size.height < 320 || pos.x <= -10000 || pos.y <= -10000 {
        return None;
    }
    Some(WindowBounds {
        width: size.width,
        height: size.height,
        x: pos.x,
        y: pos.y,
        maximized,
    })
}

fn is_bounds_visible(win: &tauri::WebviewWindow, b: &WindowBounds) -> bool {
    let Ok(monitors) = win.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    let probe_x = b.x + (b.width as i32 / 2).min(120);
    let probe_y = b.y + 40;
    monitors.iter().any(|m| {
        let pos = m.position();
        let size = m.size();
        probe_x >= pos.x
            && probe_x <= pos.x + size.width as i32
            && probe_y >= pos.y
            && probe_y <= pos.y + size.height as i32
    })
}

fn apply_bounds(win: &tauri::WebviewWindow, b: &WindowBounds) {
    let _ = win.set_size(PhysicalSize::new(b.width, b.height));
    let _ = win.set_position(PhysicalPosition::new(b.x, b.y));
    if b.maximized {
        let _ = win.maximize();
    }
}

fn pause_media(win: &tauri::WebviewWindow) {
    let _ = win.eval(
        "document.querySelectorAll('video,audio').forEach(function(e){try{e.pause()}catch(_){}})",
    );
}

fn toggle_media_playback(win: &tauri::WebviewWindow) {
    let _ = win.eval(
        "document.querySelectorAll('video').forEach(function(v){try{if(v.paused){v.play()}else{v.pause()}}catch(_){}})",
    );
}

fn notify_compact_state(win: &tauri::WebviewWindow, compact: bool) {
    let flag = if compact { "true" } else { "false" };
    let _ = win.eval(&format!(
        "window.__libretvOnCompact && window.__libretvOnCompact({flag})"
    ));
}

fn show_and_focus(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

fn hide_to_tray(app: &tauri::AppHandle) {
    let pause_on_hide = app
        .state::<DesktopState>()
        .0
        .lock()
        .map(|s| s.prefs.pause_on_hide)
        .unwrap_or(true);
    if let Some(win) = app.get_webview_window("main") {
        if pause_on_hide {
            pause_media(&win);
        }
        let _ = win.hide();
    }
}

fn toggle_visibility(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(false) {
            hide_to_tray(app);
        } else {
            show_and_focus(app);
        }
    }
}

fn set_compact_mode(app: &tauri::AppHandle, enable: bool) -> serde_json::Value {
    let Some(win) = app.get_webview_window("main") else {
        return serde_json::json!({ "compact": false, "alwaysOnTop": false });
    };

    if enable {
        let captured = capture_bounds(&win);
        if let Ok(mut state) = app.state::<DesktopState>().0.lock() {
            if !state.compact {
                state.pre_compact_bounds = captured.or_else(|| state.prefs.bounds.clone());
            }
            state.compact = true;
        }
        let _ = win.set_fullscreen(false);
        let _ = win.unmaximize();
        let _ = win.set_always_on_top(true);
        let _ = win.set_size(LogicalSize::new(COMPACT_WIDTH, COMPACT_HEIGHT));
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        notify_compact_state(&win, true);
        serde_json::json!({ "compact": true, "alwaysOnTop": true })
    } else {
        let restore = app
            .state::<DesktopState>()
            .0
            .lock()
            .ok()
            .and_then(|mut state| {
                state.compact = false;
                state
                    .pre_compact_bounds
                    .take()
                    .or_else(|| state.prefs.bounds.clone())
            });
        let _ = win.set_always_on_top(false);
        if let Some(bounds) = restore.filter(|b| is_bounds_visible(&win, b)) {
            apply_bounds(&win, &bounds);
        } else {
            let _ = win.unmaximize();
            let _ = win.set_size(LogicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
            let _ = win.center();
        }
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        notify_compact_state(&win, false);
        serde_json::json!({ "compact": false, "alwaysOnTop": false })
    }
}

fn toggle_compact_mode(app: &tauri::AppHandle) -> serde_json::Value {
    let current = app
        .state::<DesktopState>()
        .0
        .lock()
        .map(|s| s.compact)
        .unwrap_or(false);
    set_compact_mode(app, !current)
}

fn open_external_url(raw: &str) -> Result<(), String> {
    let parsed = Url::parse(raw).map_err(|_| "无效的链接地址".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return Err("仅支持打开 http/https 外链".to_string()),
    }
    // 经 rundll32 调用系统默认浏览器，避免通过 cmd.exe 造成命令注入
    Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", parsed.as_str()])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("无法打开系统浏览器: {e}"))?;
    Ok(())
}

fn is_local_app_url(url: &Url) -> bool {
    if url.scheme() == "http" && url.host_str() == Some(HOST) && url.port() == Some(PORT) {
        return true;
    }
    url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost")
}

fn persist_current_state(app: &tauri::AppHandle) {
    let snapshot = app.state::<DesktopState>().0.lock().ok().map(|s| {
        let mut prefs = s.prefs.clone();
        if s.compact {
            if let Some(pre) = &s.pre_compact_bounds {
                prefs.bounds = Some(pre.clone());
            }
        }
        prefs
    });
    if let Some(prefs) = snapshot {
        if let Err(err) = save_prefs(app, &prefs) {
            eprintln!("persist desktop prefs failed: {err}");
        }
    }
}

fn start_server(app: &tauri::AppHandle) -> Result<Cookie<'static>, AnyError> {
    app.state::<DesktopState>().stop();
    let test = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, PORT))
        .map_err(|_| "本地端口 48627 已被其他程序占用，请关闭占用程序后点击「重试启动」。")?;
    drop(test);
    let password = format!(
        "{:032x}{:032x}",
        rand::rng().random::<u128>(),
        rand::rng().random::<u128>()
    );
    let proxy_secret = format!(
        "{:032x}{:032x}",
        rand::rng().random::<u128>(),
        rand::rng().random::<u128>()
    );
    let root = app.path().resource_dir()?.join("libretv-server");
    // externalBin is installed alongside the main executable without its target-triple suffix.
    let node = std::env::current_exe()?.with_file_name("node.exe");
    let mut cmd = Command::new(node);
    cmd.arg(root.join("desktop-bootstrap.cjs"))
        .current_dir(&root)
        .creation_flags(CREATE_NO_WINDOW)
        .env_clear()
        .envs(
            ["SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA"]
                .into_iter()
                .filter_map(|key| std::env::var_os(key).map(|v| (key, v))),
        )
        .env("NODE_ENV", "production")
        .env("NEXT_TELEMETRY_DISABLED", "1")
        .env("HOSTNAME", HOST)
        .env("PORT", PORT.to_string())
        .env("PASSWORD", &password)
        .env("PROXY_SECRET", proxy_secret)
        .env("COOKIE_SECURE", "false")
        .env("LIBRETV_DESKTOP", "1")
        .env("LIBRETV_DESKTOP_VERSION", env!("CARGO_PKG_VERSION"))
        .env("DEFAULT_SOURCES", "[]")
        .env("DEFAULT_LIVE_SOURCES", "[]")
        .env("DEFAULT_SUBSCRIPTIONS", "[]")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("无法启动本地 Node 服务：{e}"))?;
    let reader = child.stdout.take().ok_or("读取本地服务输出失败。")?;
    {
        let desktop = app.state::<DesktopState>();
        let mut guard = desktop
            .0
            .lock()
            .map_err(|_| "本地服务状态不可用。")?;
        guard.child = Some(child);
    }
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut ready = false;
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            if !ready && line.contains("Ready in") {
                ready = true;
                let _ = tx.send(());
            }
        }
    });
    rx.recv_timeout(Duration::from_secs(22))
        .map_err(|_| "本地服务启动超时，请点击「重试启动」或检查杀毒软件拦截。")?;
    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(4))
        .build()?;
    let status: serde_json::Value = client
        .get(format!("{BASE}/api/status"))
        .send()?
        .error_for_status()?
        .json()?;
    if status["passwordRequired"].as_bool() != Some(true) {
        return Err("本地服务健康检查失败。".into());
    }
    let resp = client
        .post(format!("{BASE}/api/auth"))
        .json(&serde_json::json!({ "password": password }))
        .send()?
        .error_for_status()?;
    let encoded_cookie = resp
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .ok_or("未收到本地会话。")?
        .to_str()?;
    let cookie = Cookie::parse(encoded_cookie.to_owned())?;
    if cookie.name() != "ltv_session" || cookie.value().is_empty() {
        return Err("本地会话无效。".into());
    }
    Ok(Cookie::build(("ltv_session", cookie.value().to_owned()))
        .domain(HOST)
        .path("/")
        .http_only(true)
        .same_site(tauri::webview::cookie::SameSite::Strict)
        .build())
}

fn launch_sidecar(handle: tauri::AppHandle) -> bool {
    {
        let desktop = handle.state::<DesktopState>();
        let Ok(mut state) = desktop.0.lock() else {
            return false;
        };
        if state.starting {
            return false;
        }
        state.starting = true;
        state.last_startup_error = None;
    }

    if let Some(win) = handle.get_webview_window("main") {
        let _ = win.eval(
            "window.__setStartupStatus && window.__setStartupStatus('正在启动本地服务…')",
        );
    }

    thread::spawn(move || {
        let result = (|| -> Result<(), AnyError> {
            let cookie = start_server(&handle)?;
            let win = handle
                .get_webview_window("main")
                .ok_or("主窗口不可用。")?;
            win.set_cookie(cookie)?;
            win.navigate(BASE.parse()?)?;
            let _ = win.show();
            Ok(())
        })();

        if let Ok(mut state) = handle.state::<DesktopState>().0.lock() {
            state.starting = false;
        }

        if let Err(error) = result {
            let err_text = error.to_string();
            eprintln!("LibreTV Desktop startup error: {err_text}");
            handle.state::<DesktopState>().stop();
            if let Ok(mut state) = handle.state::<DesktopState>().0.lock() {
                state.last_startup_error = Some(err_text.clone());
            }
            if let Some(win) = handle.get_webview_window("main") {
                let msg_json =
                    serde_json::to_string(&err_text).unwrap_or_else(|_| "\"启动失败\"".into());
                let _ = win.eval(&format!(
                    "window.__PENDING_STARTUP_ERROR={msg_json};window.__setStartupError&&window.__setStartupError({msg_json})"
                ));
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }
    });
    true
}

// —— Tauri IPC 命令（与前端 src/lib/ui-shell.ts 一一对应） ——

#[tauri::command]
fn desktop_get_state(app: tauri::AppHandle) -> serde_json::Value {
    let compact = app
        .state::<DesktopState>()
        .0
        .lock()
        .map(|s| s.compact)
        .unwrap_or(false);
    let always_on_top = app
        .get_webview_window("main")
        .and_then(|w| w.is_always_on_top().ok())
        .unwrap_or(compact);
    serde_json::json!({
        "compact": compact,
        "alwaysOnTop": always_on_top,
    })
}

#[tauri::command]
fn desktop_toggle_compact(app: tauri::AppHandle) -> serde_json::Value {
    toggle_compact_mode(&app)
}

#[tauri::command]
fn desktop_set_compact(app: tauri::AppHandle, enabled: bool) -> serde_json::Value {
    set_compact_mode(&app, enabled)
}

#[tauri::command]
fn desktop_get_prefs(app: tauri::AppHandle) -> serde_json::Value {
    let prefs = app
        .state::<DesktopState>()
        .0
        .lock()
        .map(|s| s.prefs.clone())
        .unwrap_or_default();
    serde_json::json!({
        "closeAction": prefs.close_action,
        "pauseOnHide": prefs.pause_on_hide,
    })
}

#[tauri::command]
fn desktop_set_prefs(
    app: tauri::AppHandle,
    prefs: serde_json::Value,
) -> Result<serde_json::Value, String> {
    // 先在内存副本上构造新偏好并落盘，写盘失败时绝不污染内存状态、如实向前端返回错误
    let candidate = {
        let desktop = app.state::<DesktopState>();
        let state = desktop
            .0
            .lock()
            .map_err(|_| "桌面状态不可用".to_string())?;
        let mut next = state.prefs.clone();
        if let Some(action) = prefs.get("closeAction").and_then(|v| v.as_str()) {
            next.close_action = if action == "exit" {
                "exit".to_string()
            } else {
                "tray".to_string()
            };
        }
        if let Some(pause) = prefs.get("pauseOnHide").and_then(|v| v.as_bool()) {
            next.pause_on_hide = pause;
        }
        next
    };

    save_prefs(&app, &candidate)?;

    if let Ok(mut state) = app.state::<DesktopState>().0.lock() {
        state.prefs.close_action = candidate.close_action.clone();
        state.prefs.pause_on_hide = candidate.pause_on_hide;
    }

    Ok(serde_json::json!({
        "closeAction": candidate.close_action,
        "pauseOnHide": candidate.pause_on_hide,
    }))
}

#[tauri::command]
fn desktop_reset_window(app: tauri::AppHandle) -> bool {
    if let Ok(mut state) = app.state::<DesktopState>().0.lock() {
        state.compact = false;
        state.pre_compact_bounds = None;
        state.prefs.bounds = None;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_fullscreen(false);
        let _ = win.set_always_on_top(false);
        let _ = win.unmaximize();
        let _ = win.set_size(LogicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
        let _ = win.center();
        let _ = win.show();
        let _ = win.set_focus();
        notify_compact_state(&win, false);
    }
    persist_current_state(&app);
    true
}

#[tauri::command]
fn desktop_open_external(url: String) -> Result<(), String> {
    open_external_url(&url)
}

#[tauri::command]
fn desktop_get_startup_error(app: tauri::AppHandle) -> Option<String> {
    app.state::<DesktopState>()
        .0
        .lock()
        .ok()
        .and_then(|s| s.last_startup_error.clone())
}

#[tauri::command]
fn desktop_retry_startup(app: tauri::AppHandle) -> bool {
    launch_sidecar(app)
}

#[tauri::command]
fn desktop_exit_app(app: tauri::AppHandle) {
    persist_current_state(&app);
    app.state::<DesktopState>().stop();
    app.exit(0);
}

fn main() {
    let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::F12);
    let app = tauri::Builder::default()
        .manage(DesktopState::default())
        .invoke_handler(tauri::generate_handler![
            desktop_get_state,
            desktop_toggle_compact,
            desktop_set_compact,
            desktop_get_prefs,
            desktop_set_prefs,
            desktop_reset_window,
            desktop_open_external,
            desktop_get_startup_error,
            desktop_retry_startup,
            desktop_exit_app,
        ])
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_and_focus(app);
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_visibility(app);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let loaded_prefs = load_prefs(app.handle());
            let initial_bounds = loaded_prefs.bounds.clone();
            if let Ok(mut state) = app.state::<DesktopState>().0.lock() {
                state.prefs = loaded_prefs;
            }

            let show = MenuItem::with_id(app, "toggle", "显示 / 隐藏窗口", true, None::<&str>)?;
            let pin = MenuItem::with_id(app, "compact", "切换置顶小窗", true, None::<&str>)?;
            let media = MenuItem::with_id(app, "media", "暂停 / 继续播放", true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "exit", "退出 LibreTV Desktop", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &pin, &media, &exit])?;

            let mut tray = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("LibreTV Desktop")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => toggle_visibility(app),
                    "compact" => {
                        let _ = toggle_compact_mode(app);
                    }
                    "media" => {
                        if let Some(win) = app.get_webview_window("main") {
                            toggle_media_playback(&win);
                        }
                    }
                    "exit" => {
                        persist_current_state(app);
                        app.state::<DesktopState>().stop();
                        app.exit(0);
                    }
                    _ => (),
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => {
                        show_and_focus(tray.app_handle());
                    }
                    _ => (),
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("LibreTV Desktop")
                .visible(true)
                .inner_size(DEFAULT_WIDTH, DEFAULT_HEIGHT)
                .min_inner_size(460.0, 320.0)
                .center()
                .on_navigation(|url| {
                    if is_local_app_url(url) {
                        return true;
                    }
                    if matches!(url.scheme(), "http" | "https") {
                        let _ = open_external_url(url.as_str());
                    }
                    false
                })
                .on_new_window(|url, _| {
                    if !is_local_app_url(&url) && matches!(url.scheme(), "http" | "https") {
                        let _ = open_external_url(url.as_str());
                    }
                    NewWindowResponse::Deny
                })
                .build()?;

            if let Some(bounds) = initial_bounds.filter(|b| is_bounds_visible(&win, b)) {
                apply_bounds(&win, &bounds);
            }

            let event_win = win.clone();
            let event_app = app.handle().clone();
            win.on_window_event(move |event| match event {
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                    let is_compact = event_app
                        .state::<DesktopState>()
                        .0
                        .lock()
                        .map(|s| s.compact)
                        .unwrap_or(false);
                    if !is_compact {
                        let maximized = event_win.is_maximized().unwrap_or(false);
                        let captured = if maximized { None } else { capture_bounds(&event_win) };
                        if let Ok(mut state) = event_app.state::<DesktopState>().0.lock() {
                            if !state.compact {
                                if maximized {
                                    if let Some(ref mut prev) = state.prefs.bounds {
                                        prev.maximized = true;
                                    } else if let Some(b) = capture_bounds(&event_win) {
                                        state.prefs.bounds = Some(b);
                                    }
                                } else if let Some(b) = captured {
                                    state.prefs.bounds = Some(b);
                                }
                            }
                        }
                    }
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    persist_current_state(&event_app);
                    let close_action = event_app
                        .state::<DesktopState>()
                        .0
                        .lock()
                        .map(|s| s.prefs.close_action.clone())
                        .unwrap_or_else(|_| "tray".to_string());
                    if close_action == "exit" {
                        event_app.state::<DesktopState>().stop();
                        event_app.exit(0);
                    } else {
                        api.prevent_close();
                        hide_to_tray(&event_app);
                    }
                }
                _ => (),
            });

            if let Err(error) = app.global_shortcut().register(shortcut) {
                eprintln!("Ctrl+Shift+F12 unavailable: {error}");
            }

            launch_sidecar(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not initialize desktop");

    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            persist_current_state(handle);
            handle.state::<DesktopState>().stop();
        }
    });
}
