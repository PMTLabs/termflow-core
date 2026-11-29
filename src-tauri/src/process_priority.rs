//! Windows: the processes a keystroke passes through run at Above-normal priority.
//!
//! A key crosses WebView2, this app, the PTY host and the console host before the shell sees
//! it, and the echo crosses them again. At Normal priority each hop queues for a core behind
//! the builds and agents running inside the terminals: measured 2026-11-28 with every core
//! busy, raising these processes took about 40 ms off the median key-to-screen time.
//!
//! Shells and what they start keep Normal priority. Windows only hands a parent's priority
//! down for Idle and Below-normal, so raising a parent does not raise its children.
//!
//! A periodic sweep rather than a hook at each spawn: WebView2 replaces its processes on its
//! own, a console host appears with every terminal, and a running PTY host may predate this
//! build.
#![cfg_attr(not(windows), allow(dead_code))]

use std::collections::BTreeSet;

/// One row of the OS process list.
struct Process {
    pid: u32,
    parent: u32,
    image: String,
}

/// The processes that carry keystrokes and output for this app: itself, the PTY hosts it is
/// connected to, the console hosts of those hosts and of its own local terminals, and its
/// WebView2 browser with that browser's processes. `browser` and the entries of `hosts` come
/// from the live connections, never from matching names, so another install is not touched.
fn pipeline(
    processes: &[Process],
    app: u32,
    browser: Option<u32>,
    hosts: &BTreeSet<u32>,
) -> BTreeSet<u32> {
    let mut found = BTreeSet::from([app]);
    found.extend(hosts);
    found.extend(browser);
    for process in processes {
        let image = |name: &str| process.image.eq_ignore_ascii_case(name);
        let console_host = (image("conhost.exe") || image("OpenConsole.exe"))
            && (process.parent == app || hosts.contains(&process.parent));
        let webview = image("msedgewebview2.exe") && browser == Some(process.parent);
        if console_host || webview {
            found.insert(process.pid);
        }
    }
    found.remove(&0);
    found
}

#[cfg(not(windows))]
pub(crate) fn spawn(_state: crate::state::AppState) {}

#[cfg(windows)]
pub(crate) use platform::spawn;

#[cfg(windows)]
mod platform {
    use super::{pipeline, Process};
    use crate::state::AppState;
    use std::{
        sync::{
            atomic::{AtomicU32, Ordering},
            Arc,
        },
        time::Duration,
    };
    use tauri::Manager;
    use windows::Win32::{
        Foundation::CloseHandle,
        System::{Diagnostics::ToolHelp::*, Threading::*},
    };

    /// How long a newly started pipeline process may stay at Normal priority.
    const SWEEP: Duration = Duration::from_secs(5);

    pub(crate) fn spawn(state: AppState) {
        tauri::async_runtime::spawn(async move {
            let browser = Arc::new(AtomicU32::new(0));
            loop {
                // Answered on the UI thread, so this sweep may still use the previous answer.
                ask_browser_pid(&state, browser.clone());
                let hosts = state.pty_host_pids();
                let browser = Some(browser.load(Ordering::Relaxed)).filter(|pid| *pid != 0);
                let swept = tokio::task::spawn_blocking(move || {
                    let processes = processes()?;
                    let targets = pipeline(&processes, std::process::id(), browser, &hosts);
                    Ok::<_, windows::core::Error>(targets.into_iter().filter(|p| raise(*p)).count())
                })
                .await;
                match swept {
                    Ok(Ok(0)) => {}
                    Ok(Ok(raised)) => {
                        log::info!("process_priority: raised {raised} process(es) to above normal")
                    }
                    Ok(Err(e)) => log::debug!("process_priority: process list failed: {e}"),
                    Err(e) => log::debug!("process_priority: sweep task failed: {e}"),
                }
                tokio::time::sleep(SWEEP).await;
            }
        });
    }

    /// Every window shares one browser process, so any window can answer.
    fn ask_browser_pid(state: &AppState, into: Arc<AtomicU32>) {
        let Some(window) = state.app_handle.webview_windows().into_values().next() else {
            return;
        };
        let asked = window.with_webview(move |webview| unsafe {
            let mut pid = 0;
            let answered = webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.BrowserProcessId(&mut pid));
            if answered.is_ok() {
                into.store(pid, Ordering::Relaxed);
            }
        });
        if let Err(e) = asked {
            log::debug!("process_priority: webview not reachable: {e}");
        }
    }

    fn processes() -> windows::core::Result<Vec<Process>> {
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?;
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut found = Vec::new();
            let mut next = Process32FirstW(snapshot, &mut entry);
            // The walk ends with ERROR_NO_MORE_FILES; a shorter list only delays a raise
            // until the next sweep.
            while next.is_ok() {
                let end = entry.szExeFile.iter().position(|&c| c == 0);
                let name = &entry.szExeFile[..end.unwrap_or(entry.szExeFile.len())];
                found.push(Process {
                    pid: entry.th32ProcessID,
                    parent: entry.th32ParentProcessID,
                    image: String::from_utf16_lossy(name),
                });
                next = Process32NextW(snapshot, &mut entry);
            }
            let _ = CloseHandle(snapshot);
            Ok(found)
        }
    }

    /// Move one process from Normal to Above-normal; true when it moved. Any other class was
    /// chosen by someone (the user, or Chromium for a background renderer) and stays. A
    /// process we may not open, such as the elevated PTY host, is left as it is.
    pub(super) fn raise(pid: u32) -> bool {
        unsafe {
            let Ok(process) = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION,
                false,
                pid,
            ) else {
                return false;
            };
            let raised = GetPriorityClass(process) == NORMAL_PRIORITY_CLASS.0
                && SetPriorityClass(process, ABOVE_NORMAL_PRIORITY_CLASS).is_ok();
            let _ = CloseHandle(process);
            raised
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(pid: u32, parent: u32, image: &str) -> Process {
        Process {
            pid,
            parent,
            image: image.to_string(),
        }
    }

    const APP: u32 = 10;
    const HOST: u32 = 20;
    const BROWSER: u32 = 30;

    fn machine() -> Vec<Process> {
        vec![
            row(APP, 1, "termflow.exe"),
            row(HOST, APP, "termflow-pty-host.exe"),
            row(21, HOST, "OpenConsole.exe"),
            row(22, HOST, "pwsh.exe"),
            row(23, 22, "node.exe"),
            row(24, 22, "conhost.exe"),
            row(BROWSER, APP, "msedgewebview2.exe"),
            row(31, BROWSER, "msedgewebview2.exe"),
            row(11, APP, "conhost.exe"),
            row(12, APP, "termflow-mcp-server.exe"),
            // Another install: same image names, none of them ours.
            row(40, 1, "termflow-pty-host.exe"),
            row(41, 40, "OpenConsole.exe"),
            row(50, 1, "msedgewebview2.exe"),
            row(51, 50, "msedgewebview2.exe"),
        ]
    }

    #[test]
    fn raises_the_keystroke_path_and_nothing_else() {
        let found = pipeline(&machine(), APP, Some(BROWSER), &BTreeSet::from([HOST]));
        // Not the shell (22), what it started (23, 24), the MCP sidecar (12) or the other
        // install (40, 41, 50, 51).
        assert_eq!(found, BTreeSet::from([APP, 11, HOST, 21, BROWSER, 31]));
    }

    #[test]
    fn a_host_that_outlived_the_app_that_started_it_is_still_raised() {
        let processes = vec![
            row(HOST, 999, "termflow-pty-host.exe"),
            row(21, HOST, "openconsole.exe"),
        ];
        let found = pipeline(&processes, APP, None, &BTreeSet::from([HOST]));
        assert_eq!(found, BTreeSet::from([APP, HOST, 21]));
    }

    #[test]
    fn no_browser_answer_selects_no_webview() {
        let found = pipeline(&machine(), APP, None, &BTreeSet::new());
        assert_eq!(found, BTreeSet::from([APP, 11]));
    }

    #[cfg(windows)]
    #[test]
    fn raise_moves_only_a_normal_priority_process() {
        use std::os::windows::process::CommandExt;
        let _gate = crate::pty_host_client::test_dirs::child_process_gate();
        const IDLE: u32 = 0x40;
        const NORMAL: u32 = 0x20;
        let start = |class: u32| {
            std::process::Command::new("cmd.exe")
                .args(["/c", "pause"])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .creation_flags(class)
                .spawn()
                .expect("start cmd.exe")
        };
        let (mut normal, mut idle) = (start(NORMAL), start(IDLE));
        let first = platform::raise(normal.id());
        let second = platform::raise(normal.id());
        let idle_moved = platform::raise(idle.id());
        let _ = (normal.kill(), idle.kill());
        let _ = (normal.wait(), idle.wait());
        assert!(first, "a Normal process is raised");
        assert!(!second, "an already raised process is left alone");
        assert!(!idle_moved, "an Idle process keeps its class");
    }
}
