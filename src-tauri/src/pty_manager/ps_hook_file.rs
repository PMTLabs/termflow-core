//! Runs the PowerShell prompt hook from a script file, so PowerShell 7 still prints its banner.
//!
//! PowerShell writes "PowerShell 7.x" early in startup, but not when started with `-Command`,
//! which is how the hook is normally injected. Started with `-File` it keeps the banner.
//!
//! Script files can be blocked by execution policy, so a `pwsh` only gets `-File` after a probe
//! has run the hook file with that exact executable. Until then, and on any failure, it gets
//! `-Command` as before. Windows PowerShell 5.1 blocks scripts by default and is never probed.
//!
//! Never used for an elevated shell: the file is writable by the user's other programs.
#![cfg_attr(not(windows), allow(dead_code))]

use super::spawn_spec::PS_CWD_INTEGRATION;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

pub(crate) const FILE_NAME: &str = "termflow-prompt-hook.ps1";
#[cfg(windows)]
const PROBE_OK: &str = "termflow-hook-ok";

static SCRIPT: OnceLock<PathBuf> = OnceLock::new();
/// Executables the probe has passed for, as given by the profile.
static ALLOWED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn is_pwsh(shell: &str) -> bool {
    // Split by hand: `Path` does not treat `\` as a separator off Windows.
    let name = shell.rsplit(['\\', '/']).next().unwrap_or(shell);
    name.eq_ignore_ascii_case("pwsh.exe") || name.eq_ignore_ascii_case("pwsh")
}

fn write_script(dir: &Path) -> std::io::Result<PathBuf> {
    let path = dir.join(FILE_NAME);
    if std::fs::read(&path).is_ok_and(|current| current == PS_CWD_INTEGRATION.as_bytes()) {
        return Ok(path);
    }
    std::fs::create_dir_all(dir)?;
    // A shell may be reading the file: replace it in one step rather than truncating it.
    let staged = dir.join(format!("{FILE_NAME}.{}.tmp", std::process::id()));
    std::fs::write(&staged, PS_CWD_INTEGRATION)?;
    std::fs::rename(&staged, &path).inspect_err(|_| {
        let _ = std::fs::remove_file(&staged);
    })?;
    Ok(path)
}

/// Write the script into `dir` and probe each distinct `pwsh` in `shells`, off the calling thread.
#[cfg(windows)]
pub(crate) fn install(dir: PathBuf, shells: impl FnOnce() -> Vec<String> + Send + 'static) {
    std::thread::spawn(move || {
        let path = match write_script(&dir) {
            Ok(path) => path,
            Err(e) => return log::warn!("ps_hook_file: could not write the hook script: {e}"),
        };
        let path = SCRIPT.get_or_init(|| path);
        let shells: HashSet<String> = shells().into_iter().filter(|s| is_pwsh(s)).collect();
        for shell in shells {
            let allowed = probe(&shell, path);
            log::info!("ps_hook_file: {shell}: script file allowed={allowed}");
            if allowed {
                ALLOWED.lock().unwrap().get_or_insert_default().insert(shell);
            }
        }
    });
}

#[cfg(windows)]
fn probe(shell: &str, script: &Path) -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // `&` applies the same execution-policy check as `-File`, and lets the probe report back.
    let script = script.to_string_lossy().replace('\'', "''");
    std::process::Command::new(shell)
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
        .arg(format!("$ErrorActionPreference = 'Stop'; & '{script}'; '{PROBE_OK}'"))
        .stdin(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .is_ok_and(|out| out.status.success() && String::from_utf8_lossy(&out.stdout).contains(PROBE_OK))
}

/// The two arguments after `-NoExit` that run the prompt hook in `shell`.
pub(crate) fn hook_args(shell: &str) -> [String; 2] {
    let allowed = ALLOWED.lock().unwrap().as_ref().is_some_and(|set| set.contains(shell));
    hook_args_for(SCRIPT.get().filter(|_| allowed).map(PathBuf::as_path))
}

fn hook_args_for(script: Option<&Path>) -> [String; 2] {
    match script {
        Some(path) => ["-File".into(), path.to_string_lossy().into_owned()],
        None => ["-Command".into(), PS_CWD_INTEGRATION.into()],
    }
}

/// Switch a spec built with the `-Command` hook to the script file, where that is allowed.
pub(crate) fn upgrade(shell: &str, args: &mut [String]) {
    if let [.., flag, hook] = args {
        if flag == "-Command" && hook == PS_CWD_INTEGRATION {
            [*flag, *hook] = hook_args(shell);
        }
    }
}

/// Whether `flag arg` is the pair [`hook_args`] adds for a script file.
pub(crate) fn is_hook_file_arg(flag: &str, arg: &str) -> bool {
    flag == "-File" && arg.rsplit(['\\', '/']).next() == Some(FILE_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_powershell_7_is_eligible() {
        assert!(is_pwsh(r"C:\Users\a\AppData\Local\Microsoft\WindowsApps\pwsh.exe"));
        assert!(is_pwsh("PWSH.EXE"));
        assert!(!is_pwsh(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"));
        assert!(!is_pwsh(r"C:\pwsh\other.exe"));
    }

    #[test]
    fn an_unprobed_shell_keeps_the_command_hook() {
        let mut args: Vec<String> = ["-NoExit", "-Command", PS_CWD_INTEGRATION].map(Into::into).into();
        let before = args.clone();
        upgrade("never-probed-pwsh.exe", &mut args);
        assert_eq!(args, before);
    }

    #[test]
    fn a_probed_shell_gets_the_file_and_its_own_command_is_left_alone() {
        let shell = r"C:\ps-hook-test\pwsh.exe";
        let script = SCRIPT.get_or_init(|| PathBuf::from(FILE_NAME)).to_string_lossy().into_owned();
        ALLOWED.lock().unwrap().get_or_insert_default().insert(shell.into());

        let mut args: Vec<String> = ["-NoExit", "-Command", PS_CWD_INTEGRATION].map(Into::into).into();
        upgrade(shell, &mut args);
        assert_eq!(args, ["-NoExit", "-File", script.as_str()]);

        let mut own: Vec<String> = ["-Command", "Get-Date"].map(Into::into).into();
        upgrade(shell, &mut own);
        assert_eq!(own, ["-Command", "Get-Date"]);
    }

    #[test]
    fn the_script_is_written_and_a_changed_one_is_replaced() {
        let dir = std::env::temp_dir().join(format!("tf-ps-hook-{}", std::process::id()));
        let path = write_script(&dir).unwrap();
        std::fs::write(&path, "old").unwrap();
        assert_eq!(write_script(&dir).unwrap(), path);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), PS_CWD_INTEGRATION);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "no staging file is left");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
