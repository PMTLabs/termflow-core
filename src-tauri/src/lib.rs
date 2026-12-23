pub mod sibling_coord;
pub mod identity_index;
pub mod state;
pub mod console_window;
pub mod context_menu;
pub mod webview_power;
#[cfg(test)]
mod child_process_gate_census_tests;
mod memory_trim;
mod process_priority;
mod webview_recovery;
mod checked_counter;
pub mod session_notify;
pub mod app_config;
pub mod profile;
pub mod instance_lock;
pub mod net_ports;
pub mod window_registry;
mod history_store;
pub mod canvas_store;
// Terminal Automations (plan 028). ONE `automation*` prefix for the whole feature, chosen so it
// cannot be confused with `spawn_pipeline_watchdog` below — that one watches the output PIPELINE for
// a stalled consumer and is unrelated.
pub mod automation;
pub mod automation_commands;
pub mod automation_engine;
pub mod automation_store;
mod automation_secret;
pub mod automation_validation;
pub mod automation_webhook;
pub mod canvas_endpoints;
pub mod network_commands;
pub mod pty_manager;
pub mod pty_host_client;
mod helper_identity;
// Elevated ("Open admin Tab") sidecar (plan 045). GUI-hosted reversed-dial
// pipe + UAC launch — see the module doc for why the direction is inverted.
pub mod elevated_host;
pub mod commands;
pub mod ssh;
#[cfg(feature = "velopack-updates")]
pub mod updater;
pub mod update_policy;
pub mod open_commands;
pub mod api_server;
pub mod event_bus;
pub mod recording_service;
pub mod recording_endpoints;
pub mod search_service;
pub mod search_endpoints;
pub mod layout_manager;
pub mod layout_endpoints;
pub mod tmux_manager;
pub mod fabric_manager;
pub mod peer_commands;
mod gpu_preference;
mod native_notify;
mod panic_hook;
mod shell_integration;
mod mcp_sidecar;
mod output_pipeline;
mod history_flush;
mod tray;
mod relaunch;
mod window_restore;
mod window_lifetime;
mod startup_failure;

use tauri::{Manager, Emitter, RunEvent, WindowEvent};

use tokio::sync::broadcast;
use crate::state::{AppState, McpProcess, McpProcessHandle};
use std::io::Write;
use std::time::Duration;

use clap::Parser;

// Boot-path modules split out of this file (pure move, feature/lib-split): the mod
// bodies live in their own files, but callers throughout the crate still reach these
// as `crate::<name>` exactly as before the split.
pub(crate) use mcp_sidecar::mcp_respawn_needed;
pub use mcp_sidecar::respawn_mcp;
pub(crate) use output_pipeline::{spawn_output_consumer, spawn_pipeline_watchdog};
pub(crate) use history_flush::{flush_all_history, history_db_path, spawn_history_flush_task};
pub(crate) use tray::build_tray;
pub(crate) use window_restore::{restore_windows, show_or_focus_main_window};

fn exit_after_main_window_creation_failure(app: &tauri::AppHandle, error: impl std::fmt::Display) {
    let startup_failure::MainWindowFailureAction::ExitPreservingPtyHosts { exit_code } =
        startup_failure::main_window_failure_action();
    log::error!(
        "Main window webview creation failed: {error}. Exiting with status {exit_code}; existing PTY hosts and shells will be preserved."
    );
    startup_failure::request_exit_code(exit_code);
    app.exit(exit_code);
}

/// Check the native creation result after the configured window request has been
/// processed by Wry. The Tauri wrapper exists before that asynchronous request
/// succeeds; a runtime window query is the first operation that can distinguish
/// a successful native window from Wry's logged-and-dropped creation failure.
fn schedule_main_window_creation_probe(app: &tauri::AppHandle, headless: bool) {
    if headless {
        return;
    }

    let Some(main) = app.get_webview_window("main") else {
        exit_after_main_window_creation_failure(
            app,
            "Tauri did not register the configured main window",
        );
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = main.is_visible() {
            exit_after_main_window_creation_failure(&app, error);
        }
    });
}

/// Gracefully shutdown the MCP server process
/// Whether an MCP sidecar/legacy process is currently held.
///
/// Mirrors `fabric_manager::fabric_alive`. Needed so a restart that MOVES the API port does
/// not resurrect a sidecar the user deliberately stopped — "the API moved" is a reason to
/// re-point a running forwarder, never a reason to start one.
pub(crate) fn mcp_alive(state: &AppState) -> bool {
    state.mcp_process.lock().map(|g| g.is_present()).unwrap_or(false)
}

/// Private stdin line protocol understood only by our spawned MCP child. It is
/// intentionally not an HTTP/MCP method, so an MCP client cannot kill its host.
const MCP_SHUTDOWN_COMMAND: &[u8] = b"TERMFLOW_SHUTDOWN\n";
/// The Node/Bun sidecar allocates 750 ms to close transports and 750 ms to close
/// HTTP. Two seconds includes scheduler/pipe slack; every shutdown path also
/// uses a bounded termination confirmation before it reports completion.
const MCP_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

fn wait_for_legacy_exit(handle: &mut std::process::Child, timeout: Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        match handle.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(e) => {
                log::warn!("[MCP] Failed to poll legacy MCP Server: {e}");
                return false;
            }
        }
    }
    false
}

fn should_force_kill_after_graceful_wait(completed: bool) -> bool {
    !completed
}

pub(crate) fn shutdown_mcp_server(state: &AppState) {
    match state.mcp_process.lock() {
        Ok(mut slot) => {
            if let Some(process) = slot.take() {
                shutdown_mcp_handle(process);
            }
        }
        Err(_) => log::error!("[MCP] process slot lock poisoned during shutdown; unable to inspect ownership"),
    }
}

/// Stop only the child that belongs to a lifecycle operation's generation.
pub(crate) fn shutdown_mcp_generation(state: &AppState, generation: u64) {
    match state.mcp_process.lock() {
        Ok(mut slot) => {
            if let Some(process) = slot.take_if_current(generation) {
                shutdown_mcp_handle(process);
            }
        }
        Err(_) => log::error!("[MCP] process slot lock poisoned during generation shutdown; unable to inspect ownership"),
    }
}

fn shutdown_mcp_handle(process: McpProcess) {
            match process.handle {
                McpProcessHandle::Legacy(mut handle) => {
                    log::info!("[MCP] Gracefully shutting down MCP Server (PID: {})...", handle.id());
                    let wrote = handle.stdin.as_mut().map(|stdin| stdin.write_all(MCP_SHUTDOWN_COMMAND)).transpose();
                    if let Err(e) = wrote {
                        log::warn!("[MCP] Failed to send legacy shutdown command: {}", e);
                    }
                    let completed = wait_for_legacy_exit(&mut handle, MCP_SHUTDOWN_TIMEOUT);
                    if should_force_kill_after_graceful_wait(completed) {
                        log::warn!("[MCP] Legacy shutdown exceeded {:?}; force-killing", MCP_SHUTDOWN_TIMEOUT);
                        let killed = match handle.kill() {
                            Ok(()) => true,
                            Err(e) => {
                            log::warn!("[MCP] Failed to kill legacy MCP Server: {}", e);
                                false
                            }
                        };
                        if !wait_for_legacy_exit(&mut handle, MCP_SHUTDOWN_TIMEOUT) {
                            log::warn!("[MCP] Legacy MCP Server termination unconfirmed after force-kill (kill_succeeded={killed})");
                        }
                    }
                }
                McpProcessHandle::Sidecar { mut child, terminated } => {
                    log::info!("[MCP] Gracefully shutting down MCP Server sidecar (PID: {})...", child.pid());
                    if let Err(e) = child.write(MCP_SHUTDOWN_COMMAND) {
                        log::warn!("[MCP] Failed to send sidecar shutdown command: {}", e);
                    }
                    let completed = terminated.recv_timeout(MCP_SHUTDOWN_TIMEOUT).is_ok();
                    if should_force_kill_after_graceful_wait(completed) {
                        log::warn!("[MCP] Sidecar shutdown exceeded {:?}; force-killing", MCP_SHUTDOWN_TIMEOUT);
                        let killed = match child.kill() {
                            Ok(()) => true,
                            Err(e) => {
                            log::warn!("[MCP] Failed to kill sidecar MCP Server: {}", e);
                                false
                            }
                        };
                        if terminated.recv_timeout(MCP_SHUTDOWN_TIMEOUT).is_err() {
                            log::warn!("[MCP] Sidecar MCP Server termination unconfirmed after force-kill (kill_succeeded={killed})");
                        }
                    }
                }
            }

            log::info!("[MCP] MCP Server shutdown sequence finished");
}

#[cfg(test)]
mod mcp_shutdown_tests {
    use super::{should_force_kill_after_graceful_wait, wait_for_legacy_exit};
    use std::time::Duration;

    #[test]
    fn only_an_incomplete_graceful_wait_requires_force_kill() {
        assert!(!should_force_kill_after_graceful_wait(true));
        assert!(should_force_kill_after_graceful_wait(false));
    }

    #[test]
    fn force_kill_confirmation_deadline_does_not_wait_forever_for_a_live_legacy_child() {
        let _gate = crate::pty_host_client::test_dirs::child_process_gate();
        // Launch one process, not a shell with a surviving grandchild.
        let mut child = crate::pty_host_client::real_process::OwnedChild(if cfg!(windows) {
            std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 10"])
                .spawn()
        } else {
            std::process::Command::new("sleep").arg("10").spawn()
        }.unwrap());
        let started = std::time::Instant::now();
        assert!(!wait_for_legacy_exit(&mut child, Duration::from_millis(75)));
        assert!(started.elapsed() < Duration::from_secs(1));
        child.kill().unwrap();
        child.0.wait().expect("reap the legacy test child");
    }
}

#[derive(Parser, Debug)]
#[command(author, version, about, long_about = None)]
struct Args {
   /// Run in headless mode (no GUI)
   #[arg(long, default_value_t = false)]
   headless: bool,
   /// Override the API server port for THIS run. Runtime-only; not persisted.
   /// This no longer bypasses single-instance (D6) — use `--profile` for a
   /// second instance, which picks free ports on its own.
   #[arg(long)]
   api_port: Option<u16>,
   /// Override the MCP server port for THIS run. Runtime-only; not persisted.
   #[arg(long)]
   mcp_port: Option<u16>,
   /// Run as a named instance with its own config, history, shells and ports.
   /// Launching the same profile twice focuses the existing window.
   #[arg(long, value_parser = crate::profile::sanitize_arg)]
   profile: Option<String>,
   /// Open a new terminal rooted at this folder.
   #[arg(long = "path")]
   path: Option<String>,
   /// Positional fallback used by file managers and command-line users.
   #[arg(value_name = "PATH")]
   positional_path: Option<String>,
   /// Set by a self-relaunch: wait for this predecessor pid to exit (returns the
   /// moment it is gone; 5-minute ceiling) before taking the single-instance
   /// lock, so we do not relay to a process that is on its way out and vanish
   /// with it.
   #[arg(long = "relaunch-after")]
   relaunch_after: Option<u32>,
}

/// What `on_second_launch` should do with a relayed second-launch argv:
/// open a path in a new window, or just focus/raise the existing one.
#[derive(Debug, Clone, PartialEq, Eq)]
enum RelayAction {
    OpenPath(String),
    Focus,
}

/// Pure decision extracted from `on_second_launch`'s closure body so it is
/// unit-testable without a live `AppHandle` (the closure itself needs one).
/// Implements EXACTLY the closure's own logic — a re-parse of the relayed
/// argv, `path.or(positional_path)` — so a future edit to one cannot drift
/// from the other unnoticed.
fn relay_action(argv: Vec<String>) -> RelayAction {
    match Args::try_parse_from(argv)
        .ok()
        .and_then(|args| args.path.or(args.positional_path))
    {
        Some(path) => RelayAction::OpenPath(path),
        None => RelayAction::Focus,
    }
}

#[cfg(test)]
mod cli_args_tests {
    use super::{Args, RelayAction};
    use clap::Parser;

    #[test]
    fn parses_port_overrides() {
        let a = Args::try_parse_from(["app", "--api-port", "42041", "--mcp-port", "42042"]).unwrap();
        assert_eq!(a.api_port, Some(42041));
        assert_eq!(a.mcp_port, Some(42042));
    }

    #[test]
    fn ports_default_to_none() {
        let a = Args::try_parse_from(["app"]).unwrap();
        assert_eq!(a.api_port, None);
        assert_eq!(a.mcp_port, None);
        assert!(!a.headless);
    }

    #[test]
    fn rejects_an_unsafe_profile_at_parse_time() {
        // The value reaches Path::join, a pipe name and a mutex name, so a bad
        // one must never get as far as identity resolution.
        assert_eq!(
            Args::try_parse_from(["app", "--profile", "Work"]).unwrap().profile.as_deref(),
            Some("work")
        );
        assert!(Args::try_parse_from(["app", "--profile", "../etc"]).is_err());
        assert!(Args::try_parse_from(["app", "--profile", ""]).is_err());
        assert_eq!(Args::try_parse_from(["app"]).unwrap().profile, None);
    }

    #[test]
    fn parses_path_flag_and_positional() {
        // --path flag
        let a = Args::try_parse_from(["app", "--path", "C:/proj"]).unwrap();
        assert_eq!(a.path.as_deref(), Some("C:/proj"));
        assert_eq!(a.positional_path, None);
        // positional fallback (file managers pass the folder as a bare arg)
        let b = Args::try_parse_from(["app", "/home/user/proj"]).unwrap();
        assert_eq!(b.path, None);
        assert_eq!(b.positional_path.as_deref(), Some("/home/user/proj"));
        // `--path` wins when both are given (matches `args.path.or(positional_path)`)
        let c = Args::try_parse_from(["app", "--path", "A", "B"]).unwrap();
        assert_eq!(c.path.as_deref(), Some("A"));
        assert_eq!(c.positional_path.as_deref(), Some("B"));
        // absent
        let d = Args::try_parse_from(["app"]).unwrap();
        assert_eq!(d.path, None);
        assert_eq!(d.positional_path, None);
    }

    #[test]
    fn relaunch_after_parses_and_does_not_break_relay_reparse() {
        let a = Args::try_parse_from(["app", "--relaunch-after", "123"]).unwrap();
        assert_eq!(a.relaunch_after, Some(123));

        // Combined with another flag, both survive.
        let b = Args::try_parse_from([
            "app",
            "--profile",
            "work",
            "--relaunch-after",
            "5",
        ])
        .unwrap();
        assert_eq!(b.profile.as_deref(), Some("work"));
        assert_eq!(b.relaunch_after, Some(5));

        // Absent by default.
        let c = Args::try_parse_from(["app"]).unwrap();
        assert_eq!(c.relaunch_after, None);

        // `on_second_launch`'s re-parse relies on `path`/`positional_path`
        // staying `None` when only `--relaunch-after` is given, so a relayed
        // argv carrying it is still treated as "focus only".
        let d = Args::try_parse_from(["app", "--relaunch-after", "123"]).unwrap();
        assert_eq!(d.path, None);
        assert_eq!(d.positional_path, None);
    }

    /// `relay_action` is what `on_second_launch`'s closure actually calls to
    /// decide "open path" vs "focus" (extracted so it is testable without a
    /// live `AppHandle`). The test above only pins that `Args` parses these
    /// argvs; it never exercises the DECISION the closure makes from the
    /// parse result, so a mishandled decision (e.g. treating a path as
    /// "focus", or vice versa) could regress unnoticed with every existing
    /// test green.
    #[test]
    fn relay_action_matches_on_second_launchs_decision() {
        use super::relay_action;

        // relaunch-after alone: no path anywhere → Focus.
        assert_eq!(
            relay_action(vec!["app".into(), "--relaunch-after".into(), "123".into()]),
            RelayAction::Focus
        );

        // relaunch-after combined with --path: the path still wins.
        assert_eq!(
            relay_action(vec![
                "app".into(),
                "--relaunch-after".into(),
                "123".into(),
                "--path".into(),
                "X".into(),
            ]),
            RelayAction::OpenPath("X".into())
        );

        // A named profile plus a positional path: positional_path is used
        // when --path is absent.
        assert_eq!(
            relay_action(vec![
                "app".into(),
                "--profile".into(),
                "w".into(),
                "Y".into(),
            ]),
            RelayAction::OpenPath("Y".into())
        );

        // An argv clap cannot parse (`try_parse_from` returns Err) must fail
        // SAFE — Focus, not a panic and not a phantom path.
        assert_eq!(
            relay_action(vec!["app".into(), "--bogus".into()]),
            RelayAction::Focus
        );
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  // Install FIRST, before anything that could panic, so a startup panic is
  // still written to the log (with a backtrace) instead of dying silently.
  panic_hook::install();

  let args = Args::parse();

  // A self-relaunch (plan 044): wait out our predecessor before anything else
  // — including identity resolution — runs, so the single-instance lock (built
  // into the identity-scoped plugin below) never contends with a process that
  // is on its way out. Logged later via `relaunch::replay_outcome` once
  // `tauri_plugin_log` is live; this runs long before that.
  if let Some(pid) = args.relaunch_after {
    relaunch::wait_for_predecessor(pid);
  }

  // Resolve the instance identity BEFORE anything resolves a path. Every mutable
  // artifact name flows from it (app_config::dev_file), so a late resolution
  // would silently write the wrong profile's files.
  let identity = match profile::ProfileIdentity::resolve(
    args.profile.as_deref(),
    profile::elevation(),
    app_config::is_dev(),
  ) {
    Ok(id) => id,
    Err(e) => {
      eprintln!("TermFlow: {e}");
      std::process::exit(2);
    }
  };
  profile::set_current(identity.clone());

  let is_headless = args.headless;
  // Runtime-only port overrides (B5): applied to the loaded config before binding,
  // never persisted — so a second instance can start on free ports without touching
  // the shared config.json.
  let cli_api_port = args.api_port;
  let cli_mcp_port = args.mcp_port;
  let initial_open_path = args.path.or(args.positional_path);

  // Hoisted so the log target can be named from the real product name rather
  // than a second hardcoded copy of it.
  let context = tauri::generate_context!();
  let log_file_name = identity.scoped_stem(&context.package_info().name);

  let mut builder = tauri::Builder::default();
  #[cfg(desktop)]
  {
    // Single-instance is enforced per PROFILE IDENTITY (channel, name, integrity),
    // and unconditionally for GUI processes — the `--api-port`/`--mcp-port` bypass
    // is gone (D6): it existed only as the pre-profile escape hatch for a second
    // instance, and letting two processes share one identity puts them back on one
    // pipe, lock and pair of ports.
    //
    // Two exemptions remain, both deliberate:
    //   * headless — no window to focus, so there is nothing to relay to;
    //   * dev builds — a debug build must be able to run beside the installed
    //     release used for production. Dev is isolated by its own channel
    //     ("dev"), so it never shares an artifact with release anyway.
    // In both cases two processes CAN share one identity and would contend for
    // its pipe; that is the accepted cost of each exemption.
    if !crate::app_config::is_dev() && !args.headless {
      let on_second_launch = |app: &tauri::AppHandle, argv: Vec<String>, _cwd: String| {
        match relay_action(argv) {
          RelayAction::OpenPath(path) => {
            if let Err(e) = commands::open_new_window(app, Some(path)) {
              log::error!("Open in TermFlow failed: {}", e);
            } else {
              commands::refresh_menu(app);
            }
          }
          RelayAction::Focus => {
            // No path → a plain relaunch while already running: focus/raise (or recreate)
            // a window. Reuse the robust helper, which falls back to any real window and
            // creates one if none exist (e.g. tray-only or the main window was detached).
            show_or_focus_main_window(app);
          }
        }
      };

      #[cfg(windows)]
      {
        builder = builder.plugin(instance_lock::init(&identity, Box::new(on_second_launch)));
      }
      // Unix keeps the identifier-keyed plugin, which is exactly the previous
      // behaviour for the primary profile. A named profile there is unenforced
      // for now — see instance_lock.rs.
      #[cfg(not(windows))]
      if identity.is_primary() {
        builder = builder.plugin(tauri_plugin_single_instance::init(on_second_launch));
      }
    }
  }

  builder
    .plugin(
      tauri_plugin_log::Builder::default()
        // Same two targets the plugin defaults to, but with the log-dir file
        // named per profile so two instances never fight over one rotating
        // file. The default identity yields the product name unchanged.
        .targets([
          tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
          tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
            file_name: Some(log_file_name),
          }),
        ])
        .level(log::LevelFilter::Info)  // Only INFO and above
        .level_for("tokio_tungstenite", log::LevelFilter::Warn)
        .level_for("tungstenite", log::LevelFilter::Warn)
        .level_for("hyper", log::LevelFilter::Warn)
        .level_for("reqwest", log::LevelFilter::Warn)
        .level_for("tower_http", log::LevelFilter::Warn)
        .build()
    )
    // Required for app_handle.shell().sidecar(...) used to launch the MCP server.
    // Without this the shell plugin state is unmanaged and `.shell()` panics
    // ("state() called before manage()"), silently killing the MCP launch task.
    .plugin(tauri_plugin_shell::init())
    // Native clipboard access (read/write) used by the renderer's paste path so it
    // never calls navigator.clipboard — which prompts the WebView clipboard popup.
    .plugin(tauri_plugin_clipboard_manager::init())
    // Native file picker for the Settings "Default editor" Browse… button.
    .plugin(tauri_plugin_dialog::init())
    // OS notifications (Plan 010): a native toast when a pairing request arrives
    // while no window is focused (tray/background mode).
    .plugin(tauri_plugin_notification::init())
    // Launch-at-login (Settings → Startup & Integration). LaunchAgent on macOS; Run
    // key on Windows; autostart .desktop on Linux. No launch args — a login start is
    // a normal GUI launch. Enable/disable/isEnabled are driven from the renderer.
    .plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        None,
    ))
    .manage(memory_trim::MemoryTrim::default())
    .on_page_load(|webview, payload| memory_trim::on_page_load(webview, payload.event()))
    .setup(move |app| {
        // Resolved before the builder ran, so it could not be logged then.
        gpu_preference::log_resolution();
        relaunch::replay_outcome();

        // Unpackaged Windows apps need an AUMID registered before WinRT can
        // attribute and deliver native toast notifications. On macOS this claims the
        // notification bundle identity, which MUST happen before anything else in the
        // process notifies (mac-notification-sys guards it with a one-shot). Idempotent
        // and deliberately non-fatal so a registry policy cannot prevent launch.
        if let Err(e) = crate::native_notify::register_app_for_notifications(app.handle()) {
            log::warn!("Failed to register native notification identity: {}", e);
        }

        // Handle headless mode
        if is_headless {
            if let Some(window) = app.get_webview_window("main") {
                if let Err(e) = window.hide() {
                    log::error!("Failed to hide window in headless mode: {}", e);
                }
            } else {
                 // Try get_webview_window for Tauri v2 if get_window fails/not found? 
                 // Actually get_window is generic method on Manager. 
                 // In v2 it returns WebviewWindow. In v1 Window.
            }
            println!("Starting in HEADLESS mode (GUI hidden)");
        }

        // Channel for PTY output, shared by ALL terminals. Capacity must absorb
        // multi-terminal output bursts: at 100 slots a single `cargo build` could
        // fill it in milliseconds and Lagged receivers silently drop chunks
        // (WS clients + the terminal:data emit). 2048 × ≤4KB chunks ≈ 8MB cap.
        let (tx, _rx) = broadcast::channel(2048);

        // Load this instance's persisted network config (dev vs prod isolated by
        // filename + default ports). A freshly-generated token is persisted here.
        let mut network = crate::app_config::load_or_init(&app.handle());
        // Apply runtime-only CLI port overrides (not persisted) so a second instance
        // can launch on free ports without editing the shared config.
        if let Some(p) = cli_api_port {
            log::info!("[CONFIG] --api-port override: {} -> {}", network.api_port, p);
            network.api_port = p;
        }
        if let Some(p) = cli_mcp_port {
            log::info!("[CONFIG] --mcp-port override: {} -> {}", network.mcp_port, p);
            network.mcp_port = p;
        }
        // D5: an elevated instance authenticates on loopback, with a token minted
        // for THIS launch and never written to disk. A persisted token would sit
        // in a file any medium-integrity process owned by this user can read,
        // which would defeat the whole point of requiring one.
        let elevated =
            crate::profile::current().integrity == crate::profile::Integrity::High;
        if elevated {
            network.auth_token = crate::app_config::generate_token();
            log::info!("[CONFIG] elevated instance: minted a per-launch API token");
        }
        log::info!(
            "[CONFIG] instance={} api_port={} mcp_port={} expose={}",
            crate::app_config::instance_config_name(),
            network.api_port, network.mcp_port, network.expose_on_network
        );

        // Initialize AppState with app handle + network config
        let state = AppState::new(tx, app.handle().clone(), network.clone());

        if let Some(path) = initial_open_path.clone() {
            match state.pending_open_path.lock() {
                Ok(mut pending) => *pending = Some(path),
                Err(e) => log::error!("Failed to store pending open path: {}", e),
            }
        }

        // A dev build must not rewrite the installed app's right-click entry to point at itself.
        if !is_headless && !app_config::is_dev() {
            shell_integration::refresh_if_installed();
        }

        // Manage state in Tauri
        app.manage(crate::ssh::metrics::watch::WatchRegistry::native(
            state.host_table.keys().clone(),
            state.ssh_sessions.clone(),
            app.handle().clone(),
        ));
        app.manage(state.clone());
        let edit_root = ssh::sftp::edit::edit_root(app.handle())?;
        let ssh_edits = std::sync::Arc::new(ssh::sftp::edit::EditRegistry::with_sink(
            edit_root,
            std::sync::Arc::new(ssh::sftp::watch::TokioClock),
            std::sync::Arc::new(ssh::sftp::edit::AppEditEvents(app.handle().clone())),
        ));
        if let Err(error) = ssh_edits.load_recovered() {
            log::warn!("Could not recover SSH editor copies: {error}");
        }
        state.ssh_sessions.set_edit_registry(&ssh_edits);
        app.manage(ssh_edits.clone());
        // The edit poller spawns onto tokio; enter Tauri's runtime for that call instead of
        // a second setup spawn (the setup closure owns exactly one boot task).
        {
            let _runtime = tauri::async_runtime::handle().inner().enter();
            ssh_edits.start(state.ssh_sessions.clone());
        }
        // Tauri has already built the configured window before calling setup.
        if let Some(main) = app.get_webview_window("main") {
            let build = window_lifetime::reserve(app.handle(), "main")?;
            window_lifetime::commit(build, &main)?;
        }

        // Advertise this instance BEFORE the servers come up: even before endpoints
        // are bound (or if binding fails), this is still a running sibling, and the
        // updater must see it (Task 17). Re-published with the real ports once they are bound.
        let publish_record = |api_port, mcp_port| {
            let id = crate::profile::current();
            let rec = crate::net_ports::InstanceRecord {
                profile: id.key(),
                pid: std::process::id(),
                api_port,
                mcp_port,
                // Only an elevated instance needs a token published, and the file
                // it goes into carries a HIGH integrity label so a medium process
                // of this user cannot read it back (D5).
                token: (id.integrity == crate::profile::Integrity::High)
                    .then(|| network.auth_token.clone()),
            };
            if let Err(e) = crate::net_ports::publish(&rec, elevated) {
                log::warn!("[NET] could not publish the instance record: {e}");
            }
        };
        publish_record(None, None);

        // Seed the background-mode flag from persisted settings (Plan 010) BEFORE any
        // window can close, so the exit guard reads the user's saved choice. The
        // renderer re-hydrates the same value into its toggle at boot.
        if let Some(keep) =
            crate::app_config::read_bool_setting(&app.handle(), "keepRunningInBackground")
        {
            state
                .keep_running_in_background
                .store(keep, std::sync::atomic::Ordering::Relaxed);
        }

        // Plan 047: the loopback proxy exemption defaults ON; only an explicit saved
        // `false` turns it off. Seeded before the first spawn can happen.
        if let Some(exempt) =
            crate::app_config::read_bool_setting(&app.handle(), "exemptLoopbackFromProxy")
        {
            state
                .exempt_loopback_from_proxy
                .store(exempt, std::sync::atomic::Ordering::Relaxed);
        }

        // System tray (Plan 010): reuse the app's window icon (no new asset). Left-
        // click shows/focuses the main window; the menu offers Show / Peers / Quit.
        // Failure is non-fatal — the app still runs without a tray.
        if let Err(e) = build_tray(app.handle()) {
            log::warn!("Failed to build system tray: {}", e);
        }

        // Build the app menu (File > New Window, Edit, and a Window submenu that
        // lists every open window). Rebuilt on window create/destroy/title-change.
        commands::refresh_menu(&app.handle());

        // Cancel the WebView2 right-click menu (Windows) on the primary window so
        // only TermFlow's own React menus appear. New windows install the same
        // filter at build time.
        if let Some(main) = app.get_webview_window("main") {
            // The main window's title comes from tauri.conf.json, so mark it here.
            // Every later update goes through set_window_title, which decorates too.
            let _ = main.set_title(&crate::profile::decorate_title("TermFlow"));
            crate::context_menu::install(&main);
            crate::webview_recovery::install(&main);
            // Detect RDP/console session switches (Windows) and tell the renderer to
            // suppress the resulting ConPTY repaint burst — otherwise the activity
            // bell rings on every tab when you return to the machine. The DOM
            // visibilitychange path does NOT cover session connect/disconnect.
            crate::session_notify::install(&main, app.handle().clone());
        }

        // Plan 018: recreate every window that was open at the last quit.
        //
        // `tauri.conf.json` declares exactly one window, so slot 0 binds to the
        // already-created `main`; slots 1..N are built here. This must run
        // AFTER `app.manage(state)` (the tracker lives in AppState) and after
        // `main` is titled, so a restored window is configured identically to
        // one opened during the session.
        restore_windows(app.handle());
        state.begin_host_restore_sweep(app.webview_windows().keys().cloned());

        // Get app handle for emitting events
        let app_handle = app.handle().clone();
        
        // Spawn API Server (REST + WebSocket on one port) from the loaded config. The
        // MCP sidecar is started INSIDE this task, only after the API-ownership check
        // passes — see the conflict branch below for why.
        let api_state = state.clone();
        let api_net = network.clone();
        let mcp_app_handle = app_handle.clone();
        let mcp_net = network.clone();
        // App handle for the fabric peering sidecar, spawned alongside MCP once the
        // API port is confirmed ours (the fabric calls back into the local API).
        let fabric_app_handle = app_handle.clone();
        let (api_sd_tx, api_sd_rx) = tokio::sync::oneshot::channel();
        if let Ok(mut g) = api_state.api_shutdown.lock() {
            *g = Some(api_sd_tx);
        }
        tauri::async_runtime::spawn(async move {
            // Boot network initialization acquires network_op_lock so it is fully serialized
            // with any concurrent set_network_config / rotate_auth_token / stop_network.
            let _op = api_state.network_op_lock.lock().await;
            let host = if api_net.expose_on_network { [0, 0, 0, 0] } else { [127, 0, 0, 1] };
            // Adopt the surviving pty-hosts and learn whether one holds the MCP port for the agents
            // (plan 056). The wait is bounded, and the holder keeps serving until the sidecar takes
            // the port over below.
            let mcp_io = crate::state::mcp_reclaim::AppBootIo { app: mcp_app_handle, state: api_state.clone() };
            let prepared = crate::state::mcp_reclaim::prepare_reclaim(
                &mcp_io,
                crate::state::mcp_reclaim::BootInputs {
                    own_id: api_state.instance_id.clone(),
                    cfg: mcp_net,
                    reclaim: api_state.mcp_reclaim.clone(),
                },
            )
            .await;
            // Bind-and-RETAIN, walking forward from the configured port. A probe
            // followed by a separate bind leaves a window in which a sibling can
            // take the port, and `SO_REUSEADDR` (needed for the hot-restart
            // rebind) means our bind would then SUCCEED and hijack it — silently
            // rerouting the other instance's MCP tool calls into this app. With
            // per-profile instances, two apps starting at once is normal.
            //
            // The fallback port is NEVER written back to the config: `network`
            // stays what the user configured, `effective_endpoints` records what
            // we actually got.
            let picked = crate::net_ports::bind_api_listener(
                host,
                api_net.api_port,
                crate::net_ports::DEFAULT_SPAN,
                &api_state.instance_id,
                prepared.reserved(),
            )
            .await;
            match picked {
                Some(crate::net_ports::Picked { port: api_port, bound: listener }) => {
                    // Bound successfully → the API port is genuinely ours. Publish
                    // it BEFORE anything derived from it is built: `mcp_env` used to
                    // read a config clone captured before binding, so a fallback
                    // port left the MCP sidecar forwarding to the OTHER instance's
                    // API. Same for the fabric and the renderer.
                    api_state.effective_endpoints.write().api_port = Some(api_port);

                    // Only start the MCP sidecar (which forwards every tool call
                    // to this API) after binding the API, so a bind failure can never
                    // leave a sidecar advertising our instanceId while pointing at a port
                    // we don't own. It is launched with the EFFECTIVE ports, on the port the
                    // pty-host held when one did and the configuration still asks for it.
                    let mcp_effective_port = crate::state::mcp_reclaim::start_mcp(prepared, api_port, &mcp_io).await;

                    api_state.effective_endpoints.write().mcp_port = mcp_effective_port;
                    log::info!(
                        "[NET] effective endpoints: api={api_port} (configured {}) mcp={:?} (configured {})",
                        api_net.api_port, mcp_effective_port, api_net.mcp_port
                    );

                    // Re-advertise with the ports we actually got, so a sibling
                    // (or the user) can find this instance without guessing.
                    if let Err(e) = crate::net_ports::publish(
                        &crate::net_ports::InstanceRecord {
                            profile: crate::profile::current().key(),
                            pid: std::process::id(),
                            api_port: Some(api_port),
                            mcp_port: mcp_effective_port,
                            token: (crate::profile::current().integrity
                                == crate::profile::Integrity::High)
                                .then(|| api_net.auth_token.clone()),
                        },
                        crate::profile::current().integrity == crate::profile::Integrity::High,
                    ) {
                        log::warn!("[NET] could not republish the instance record: {e}");
                    }

                    // Spawn the peering fabric sidecar. Spawn failure (binary absent /
                    // not bundled) is logged and NON-FATAL — the open-core app runs
                    // fine with peering "not installed".
                    //
                    // Only the primary instance runs it: the fabric owns machine-wide
                    // singletons (its identity keypair in the OS keychain and its peer
                    // listener port), which are not profile-scoped. A second profile
                    // starting one would contend for both.
                    if crate::profile::current().is_primary() {
                        if let Err(e) =
                            crate::fabric_manager::start_fabric(fabric_app_handle, api_state.clone())
                                .await
                        {
                            log::warn!(
                                "[FABRIC] termflow-fabric not started (peering not installed): {}",
                                e
                            );
                        }
                    } else {
                        log::info!(
                            "[FABRIC] Not started: profile '{}' is not the primary instance",
                            crate::profile::current().name
                        );
                    }

                    // Release network_op_lock before entering the serving loop so concurrent
                    // mutations (e.g. set_network_config) are not blocked.
                    drop(_op);

                    crate::api_server::start_api_server(
                        api_state,
                        listener,
                        api_net.expose_on_network,
                        api_sd_rx,
                    )
                    .await;
                }
                None => {
                    drop(_op);
                    // MCP is not started; a claim boot still holds goes back to its host.
                    drop(prepared);
                    let _ = api_state.app_handle.emit("server-status:changed", ());
                    log::error!(
                        "API could not bind any port near {} — the REST/WebSocket API and MCP are \
                         NOT running. Change the port in Settings > Connections.",
                        api_net.api_port
                    );
                }
            }
        });

        // Spawn the PTY Output Listener (consumer generation 0) and the stall
        // watchdog that auto-heals it (respawn + repaint) if it ever wedges.
        // The consumer subscribes to the broadcast channel via state.output_tx.
        spawn_output_consumer(state.clone(), 0);
        spawn_pipeline_watchdog(state.clone());

        // Open the scrollback DB and start the 30s throttled flush task.
        if let Some(db) = history_db_path(&app.handle()) {
            state.history_store.init(&db);
            // Same file, its own connection. Inside the `if let` because `history_db_path`
            // returns an Option — there is no path to hand it when the DB is unavailable,
            // and the store stays disabled, reporting Err rather than an empty graph.
            state.canvas_store.init(&db);
            state.automation_store.init(&db);
            // Backlog 011: cap the global command history at startup.
            state.history_store.prune_commands(5000);
            // Stream 4: per-directory usage has higher (command,dir) cardinality; cap larger.
            state.history_store.prune_dir_usage(20000);
        }
        spawn_history_flush_task(state.clone());
        // Keep typing responsive while the terminals' own programs load the CPU.
        process_priority::spawn(state.clone());
        // Not when this whole instance is elevated: see `ps_hook_file`.
        #[cfg(windows)]
        if crate::profile::current().integrity != crate::profile::Integrity::High {
            match app.path().app_local_data_dir() {
                Ok(dir) => pty_manager::ps_hook_file::install(dir, || {
                    pty_manager::get_available_shells().into_iter().map(|shell| shell.path).collect()
                }),
                Err(e) => log::warn!("ps_hook_file: no local data folder: {e}"),
            }
        }
        // Terminal Automations (plan 028 §2.1): the tap, the evaluator and the targeting tick.
        automation_engine::spawn(state.clone());

        // Runtime-level webview build errors are logged by Wry but do not abort the run loop.
        // Probe after setup so a missing main window releases the instance lock and record.
        schedule_main_window_creation_probe(app.handle(), is_headless);

        Ok(())
    })
    .manage(crate::ssh::store::Store::new(crate::ssh::store::store_path()))
    .invoke_handler(crate::ssh_handlers![
        commands::ssh_terminal_launch,
        commands::ssh_terminal_cancel_launch,
        commands::ssh_terminal_launch_state,
        commands::create_terminal,
        commands::adopt_console_window,
        commands::set_terminal_owning_tab,
        commands::set_terminal_display_label,
        commands::set_terminal_title_color,
        automation_commands::list_automations,
        automation_commands::get_automation_runtime,
        automation_commands::load_automation_log,
        automation_commands::list_watchable_terminals,
        automation_commands::preview_automation_targets,
        automation_commands::dry_run_automation,
        automation_commands::save_automation,
        automation_commands::add_automation_target,
        automation_commands::remove_automation_target,
        automation_commands::set_automation_verbose,
        automation_commands::delete_automation,
        automation_commands::duplicate_automation,
        automation_commands::set_automation_enabled,
        automation_commands::reset_automation,
        automation_commands::rearm_automation,
        commands::restart_for_update,
        commands::hotswap_available,
        commands::connected_host_retention,
        commands::update_available,
        commands::take_reattach_prompt_hook,
        commands::probe_reattach_prompt_gate,
        commands::check_for_updates,
        commands::update_and_restart,
        commands::get_active_window,
        commands::set_active_window,
        commands::open_settings_in_main_window,
        commands::get_terminal_cwd,
        commands::get_terminal_cwds,
        commands::resolve_terminal_path,
        commands::get_os_build_number,
        commands::macos_permission_status,
        commands::request_macos_permission,
        open_commands::open_permission_pane,
        open_commands::open_external,
        open_commands::open_path,
        open_commands::open_in_editor,
        open_commands::open_legal_document,
        commands::write_terminal,
        commands::resize_terminal,
        commands::get_terminal_size,
        commands::get_terminal_generations,
        commands::get_shell_profiles,
        commands::add_shell_profile,
        commands::delete_shell_profile,
        commands::read_legal_document,
        // Snippets import/export (plan/029 §8.3). Tauri IPC only by design (D10) —
        // see the note above the two functions in commands.rs before adding a route.
        commands::export_snippets_file,
        commands::import_snippets_file,
        commands::quit_app,
        commands::get_profile,
        commands::get_admin_tab_support,
        commands::save_config,
        commands::merge_config,
        commands::load_config,
        commands::close_terminal,
        commands::prune_terminal_history,
        commands::add_command_history,
        commands::rename_terminal_history,
        commands::load_command_history,
        commands::delete_command_history,
        commands::add_command_dir_usage,
        commands::load_command_dir_usage,
        commands::show_activity_notification,
        commands::check_connection_health,
        commands::generate_api_token,
        network_commands::get_network_config,
        network_commands::get_effective_endpoints,
        network_commands::set_network_config,
        network_commands::rotate_auth_token,
        network_commands::list_network_interfaces,
        network_commands::stop_servers,
        network_commands::start_servers,
        commands::diag_log,
        commands::confirm_close_app,
        commands::close_quits_app,
        commands::get_window_session_id,
        commands::list_window_session_ids,
        commands::register_page,
        commands::pane_op,
        commands::wait_transfer_taken,
        commands::create_admitted_terminal,
        commands::close_process,
        commands::flush_session_ack,
        commands::create_detached_window,
        commands::begin_global_pane_drag,
        commands::claim_global_pane_drag,
        commands::resolve_orphan_global_drag,
        commands::cancel_global_pane_drag,
        commands::show_drag_preview,
        commands::move_drag_preview,
        commands::hide_drag_preview,
        commands::resolve_tab_drop,
        commands::create_new_window,
        commands::take_pending_open_path,
        shell_integration::install_file_manager_integration,
        shell_integration::uninstall_file_manager_integration,
        shell_integration::is_file_manager_integration_installed,
        commands::get_executable_icon,
        commands::refresh_window_menu,
        commands::set_window_title,
        commands::close_self_window,
        commands::open_devtools,
        commands::set_keep_running_in_background,
        commands::set_exempt_loopback_from_proxy,
        peer_commands::fabric_status,
        peer_commands::peers_list,
        peer_commands::pending_approvals_list,
        peer_commands::pairing_code_create,
        peer_commands::peer_add,
        peer_commands::peer_approve,
        peer_commands::peer_revoke,
        peer_commands::peer_set_grant,
        peer_commands::set_accept_peers,
        peer_commands::peer_set_fleet_exec
    ])
    .on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if id == "new_window" {
            match commands::open_new_window(app, None) {
                Ok(_) => commands::refresh_menu(app),
                Err(e) => log::error!("New Window failed: {}", e),
            }
        } else if let Some(label) = id.strip_prefix("focus:") {
            // Window menu entry: bring that window to the front.
            if let Some(w) = app.get_webview_window(label) {
                crate::webview_power::restore_and_focus(&w);
            }
        }
    })
    .on_window_event(|window, event| {
        match event {
            WindowEvent::Focused(focused) => memory_trim::focused(window, *focused),
            WindowEvent::Resized(_) => memory_trim::resized(window),
            WindowEvent::Destroyed => memory_trim::destroyed(window),
            _ => {}
        }
        // Intercept the native window close so the frontend can show an in-app
        // confirmation dialog. The actual exit happens via confirm_close_app.
        if let WindowEvent::CloseRequested { api, .. } = event {
            let app = window.app_handle();
            // Background mode (Plan 010): when "keep running in background" is on and
            // this is the LAST real window, hide it to the tray instead of prompting
            // to quit — the process (and peering) stays alive and the tray brings it
            // back. Earlier windows still go through the normal confirm-close flow.
            // Gated on a tray existing so we never hide the only window with no way
            // to reopen it.
            if window.label() != "drag-preview" && app.tray_by_id("main-tray").is_some() {
                let keep = app
                    .try_state::<AppState>()
                    .map(|s| {
                        s.keep_running_in_background
                            .load(std::sync::atomic::Ordering::Relaxed)
                    })
                    .unwrap_or(false);
                if keep {
                    let real_windows = app
                        .webview_windows()
                        .keys()
                        .filter(|l| l.as_str() != "drag-preview")
                        .count();
                    if real_windows <= 1 {
                        api.prevent_close();
                        match window.hide() {
                            Ok(()) => memory_trim::request(app, memory_trim::Trigger::Hidden),
                            Err(e) => log::warn!("Failed to hide window to tray: {}", e),
                        }
                        return;
                    }
                }
            }
            api.prevent_close();
            // The frontend's global `listen` receives this in EVERY window
            // regardless of emit target, so we carry the closing window's label in
            // the payload and each window ignores it unless it's the target.
            let label = window.label().to_string();
            if let Err(e) = window.emit("app:close-requested", label.clone()) {
                log::warn!("Failed to emit app:close-requested for {}: {}", label, e);
            }
        }
        // A window went away — drop its recorded title and refresh the Window menu
        // so it no longer lists it.
        if let WindowEvent::Destroyed = event {
            let app = window.app_handle();
            // Outside the AppState block on purpose: this cache is a plain module-level
            // call filter, and a label reused by a later window must not inherit this
            // one's "already hidden" and skip its first real put_IsVisible.
            crate::webview_power::forget(window.label());
            if let Some(state) = app.try_state::<AppState>() {
                state.window_titles.remove(window.label());
                // Plan 018: a closed window must not be recreated at the next
                // start. Persisted immediately, not debounced — the process may
                // exit before any later tick.
                state.windows.forget(window.label());
                // Canvas node geometry is a per-window renderer projection, never
                // durable — unlike the window registry above, which IS the thing
                // that must survive to recreate this window's peers.
                state.canvas_nodes.write().remove(window.label());
                // If the window that just closed was the API/MCP target, re-point the
                // active window at a still-live window and notify every window so their
                // titlebar indicators don't strand on a dead label.
                if state.active_window.read().as_str() == window.label() {
                    let resolved = state.resolve_active_window_label_excluding(window.label());
                    *state.active_window.write() = resolved.clone();
                    use tauri::Emitter;
                    let _ = app.emit("active-window:changed", resolved);
                }
                // Same reassignment for the Settings host: if the window that just
                // closed was "main", promote another live window so the next
                // "Open Settings" (from anywhere) targets a window that still exists.
                if state.main_window.read().as_str() == window.label() {
                    let resolved = state.resolve_main_window_label_excluding(window.label());
                    *state.main_window.write() = resolved;
                }
            }
            commands::refresh_menu(app);
            // Quit the whole app once the last *real* window is gone. Without this,
            // closing the final window via the destroy path (or dragging out its
            // last tab) leaves the process alive — the hidden `drag-preview` window
            // keeps it running — which orphans the backend + MCP sidecar (lingering
            // processes, a held API port). Only the preview may remain → exit.
            if window.label() != "drag-preview" {
                let real_windows = app
                    .webview_windows()
                    .keys()
                    .filter(|l| l.as_str() != "drag-preview")
                    .count();
                if real_windows == 0 {
                    // Background mode (Plan 010): if "keep running in background" is on
                    // and a tray exists to bring the app back, stay alive (peering
                    // keeps running) instead of exiting. This covers destroy paths that
                    // bypass CloseRequested's hide (tab tear-off, close_self_window).
                    let keep = app
                        .try_state::<AppState>()
                        .map(|s| {
                            s.keep_running_in_background
                                .load(std::sync::atomic::Ordering::Relaxed)
                        })
                        .unwrap_or(false);
                    if keep && app.tray_by_id("main-tray").is_some() {
                        log::info!(
                            "Last window destroyed but keep-running-in-background is on; staying alive in the tray."
                        );
                    } else {
                        log::info!("Last window destroyed; exiting app to avoid orphaned processes.");
                        // Via the disarm choke point: an orphaned pty-host holding
                        // armed sessions is exactly the orphan this branch exists
                        // to prevent, and this path never touches flush_then_exit.
                        commands::disarm_then_exit(app);
                    }
                }
            }
        }
        // Focus changed — refresh so the active window's checkmark moves.
        if let WindowEvent::Focused(true) = event {
            commands::refresh_menu(window.app_handle());
            if let Some(state) = window.app_handle().try_state::<AppState>() {
                state.windows.note_focus(window.label());
            }
        }

        // Hand WebView2 the "not on screen" signal while minimized, which it does not work
        // out for itself the way a standalone Chromium window does (see `webview_power`).
        //
        // Tauri exposes no Minimized event, so this listens to every event that can mean
        // the minimized state just changed and asks the window itself. Deliberately MORE
        // triggers than strictly needed: a missed hide costs some CPU, a missed restore
        // shows a blank window, so the restore path must not depend on one event arriving.
        // `webview_power::sync` filters repeats, which matters because Moved/Resized fire
        // per frame during a drag.
        if matches!(
            event,
            WindowEvent::Focused(_) | WindowEvent::Moved(_) | WindowEvent::Resized(_)
        ) {
            if let Some(w) = window.app_handle().get_webview_window(window.label()) {
                crate::webview_power::sync(&w);
            }
        }
        // Plan 018: track geometry so windows come back where they were. Both
        // events fire per frame while dragging, so the write is debounced inside
        // the tracker — only the in-memory record updates here.
        if matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_)) {
            if let Some(state) = window.app_handle().try_state::<AppState>() {
                // A window the registry never registered is skipped BEFORE any geometry
                // is read. `note_geometry` already drops it (it resolves the label to an
                // id first and returns on a miss), but merely REACHING that guard costs
                // an `is_maximized()` — and on macOS that is a MUTATING query: to ask
                // AppKit whether a borderless window is zoomed, tao swaps its style mask
                // to Titled|Resizable and back, and each swap rebuilds the whole
                // NSThemeFrame (title bar, traffic lights, their SwiftUI layout).
                //
                // The `drag-preview` window is borderless and is moved once per frame for
                // the entire length of a tab drag, so paying that here pegged the main
                // thread at 100% and froze the app until it was force-quit — for a value
                // `note_geometry` then threw away. Cheap for a registered window, ruinous
                // for this one, so the label check comes first.
                if state.windows.id_for_label(window.label()).is_some() {
                    if let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) {
                        state.windows.note_geometry(
                            window.label(),
                            pos.x,
                            pos.y,
                            size.width,
                            size.height,
                            window.is_maximized().unwrap_or(false),
                        );
                    }
                    state.windows.persist_if_due();
                }
            }
        }
    })
    .build(gpu_preference::apply_to_context(context))
    .expect("error while building tauri application")
    .run(|app_handle, event| {
        // An OS-initiated quit (macOS Cmd+Q / the menu's Quit / the Dock's Quit; a session
        // end elsewhere) arrives as `ExitRequested { code: None }` and, left alone, goes
        // straight to `Exit` - which stops the sidecars but never tells the pty-host the
        // disconnect is final, so the shells (and any agent CLI under them) live on with no
        // window, kept alive in the Dock as "Stop Running in Background". The window-close
        // and tray-Quit paths do release the hosts; this one skipped them. Route it through
        // the same `flush_then_exit` choke point. Its own `app.exit(0)` comes back here with
        // `code: Some(0)` and is let through.
        //
        // Only while a window exists: the last window going away is already handled by the
        // `Destroyed` branch above (including keep-running-in-background), and intercepting
        // that one would quit an app that is meant to stay in the tray.
        if let RunEvent::ExitRequested { code: None, api, .. } = &event {
            if !app_handle.webview_windows().is_empty() {
                api.prevent_exit();
                commands::flush_then_exit(app_handle);
            }
        }
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<AppState>() {
                // Plan 028 §2.1: the ONLY writer of the automation engine's stop flag, and it runs
                // FIRST. The three loops check it at the top of every iteration and a send checks it
                // before its first write, so a quit leaves every send either unstarted or complete —
                // but only for the sends that had not started when the flag was set. Below
                // `flush_all_history` (30 s of scrollback) and two sidecar shutdowns, the engine went
                // on evaluating and could START a send through the whole of them.
                //
                // There is no log flush to perform here. Plan §7.5's table planned an internal batch
                // buffer flushed every 2 s and synchronously on Exit; M1 shipped
                // `AutomationStore::append` as write-through — the INSERT happens inside the call —
                // and did not record the change. Write-through is the better end state (a row that
                // exists is already committed, and there is no 2 s window a crash can lose) and it
                // makes §7.5's actual requirement — each entry keeping its own decision timestamp
                // rather than a flush-time `now` — trivially true. Corrected in the plan.
                state.automations.stop();
                if let Some(edits) = app_handle.try_state::<std::sync::Arc<ssh::sftp::edit::EditRegistry>>() {
                    tauri::async_runtime::block_on(edits.shutdown());
                }
                tauri::async_runtime::block_on(state.ssh_sessions.shutdown());
                // Persist every terminal's scrollback before the process dies.
                flush_all_history(&state);
                // Gracefully shutdown MCP server on app exit
                shutdown_mcp_server(&state);
                // Gracefully shutdown the peering fabric sidecar on app exit.
                crate::fabric_manager::shutdown_fabric(&state);
            }
            // Stop advertising this instance. A crash leaves the record behind,
            // which is why readers treat a dead pid as stale rather than trusting
            // the file's existence.
            crate::net_ports::retract(&crate::profile::current().key());
            // The runtime exits with status 0 whatever `exit(code)` was given, so a
            // startup failure that asked for a non-zero status applies it here, after
            // the cleanup above has run.
            if let Some(code) = startup_failure::requested_exit_code() {
                // Tauri runs this itself once the callback returns; do it here so
                // the tray icon and window resources are released before the exit.
                app_handle.cleanup_before_exit();
                std::process::exit(code);
            }
        }
    });
}
