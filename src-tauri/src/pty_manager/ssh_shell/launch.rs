//! Encode one foreground launch for an already instrumented shell. ProxyCommand
//! has a different interpreter (OpenSSH's login shell); do not use this encoder there.

use super::{adapter_error, classify, fish_quote, sh_quote, windows, Dialect, Paths};
use crate::pty_manager::ssh_helpers::{Helper, HelperKind, HelperRoot, HelperUse, ProcessIdentity};
use std::{io, path::Path};

pub(crate) struct EncodedLaunch {
    bytes: Vec<u8>,
    argv: Vec<String>,
    payload: Option<(Helper, HelperUse)>,
    intermediary: Option<Vec<String>>,
}

impl EncodedLaunch {
    /// Submit these bytes as one admitted write. Includes Enter, not a second command.
    pub(crate) fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Show the actual argv, not the private launcher's invocation.
    pub(crate) fn argv(&self) -> &[String] {
        &self.argv
    }

    pub(crate) fn intermediary(&self) -> Option<&[String]> {
        self.intermediary.as_deref()
    }

    /// Cancel/reconnect can retire the payload, but must keep its execution pin.
    pub(crate) fn retire_payload(&self) -> io::Result<()> {
        if let Some((helper, _)) = &self.payload {
            helper.cancel_attempt()?;
        }
        Ok(())
    }

    /// Only after positive evidence that the shell never received the command
    /// or the launcher and child have finished. Queue acceptance is not evidence.
    /// Dropping without this call conservatively leaves the in-flight pin.
    pub(crate) fn finish_after_quiescence(self) -> io::Result<()> {
        self.retire_payload()?;
        if let Some((_, usage)) = self.payload {
            usage.finish()?;
        }
        Ok(())
    }

    fn publish(
        &mut self,
        root: &HelperRoot,
        owner: ProcessIdentity,
        ext: &str,
        data: &[u8],
    ) -> io::Result<()> {
        let helper = root.publish(owner, HelperKind::AttemptPayload, ext, data)?;
        match helper.acquire() {
            Ok(usage) => self.payload = Some((helper, usage)),
            Err(error) => {
                let _ = helper.cancel_attempt();
                return Err(error);
            }
        }
        Ok(())
    }
}

/// `shell` is the executable of the registered adapter, not the selected
/// connection's login shell. `argv[0]` is the trusted, fixed executable path
/// in that runtime's spelling (e.g. `/c/...` for Git Bash). No argv value is
/// path-converted here. Terminal control characters cannot be typed literally.
pub(crate) fn encode_launch(
    shell: &str,
    argv: Vec<String>,
    root: &HelperRoot,
    owner: ProcessIdentity,
) -> io::Result<EncodedLaunch> {
    encode(shell, argv, root, owner, false, false, &[])
}

pub(crate) fn encode_launch_with_powershell_hook(
    shell: &str,
    argv: Vec<String>,
    root: &HelperRoot,
    owner: ProcessIdentity,
) -> io::Result<EncodedLaunch> {
    encode(shell, argv, root, owner, false, true, &[])
}

/// Native POSIX OpenSSH selects ProxyCommand's interpreter using SHELL.
/// Qualify a fixed Bourne interpreter for just this child, not the user's
/// interactive shell/environment (whose rc can replace SHELL).
#[cfg(unix)]
pub(crate) fn encode_launch_with_posix_proxy(
    shell: &str,
    argv: Vec<String>,
    root: &HelperRoot,
    owner: ProcessIdentity,
) -> io::Result<EncodedLaunch> {
    encode_with_child_env(shell, argv, root, owner, true, false, &[])
}

pub(crate) fn encode_with_child_env(
    shell: &str, argv: Vec<String>, root: &HelperRoot, owner: ProcessIdentity,
    posix_proxy: bool, powershell_hook: bool, env: &[(&str, String)],
) -> io::Result<EncodedLaunch> {
    if posix_proxy && (!Path::new("/usr/bin/env").is_file() || !Path::new("/bin/sh").is_file()) {
        return Err(adapter_error("fixed POSIX proxy interpreter unavailable"));
    }
    encode(shell, argv, root, owner, posix_proxy, powershell_hook, env)
}

fn encode(
    shell: &str,
    argv: Vec<String>,
    root: &HelperRoot,
    owner: ProcessIdentity,
    posix_proxy: bool,
    powershell_hook: bool,
    env: &[(&str, String)],
) -> io::Result<EncodedLaunch> {
    let exe = argv.first().ok_or_else(|| adapter_error("missing SSH executable"))?;
    if argv.iter().chain(env.iter().map(|(_, value)| value)).any(|arg| arg.chars().any(char::is_control)) {
        return Err(adapter_error("SSH argv or environment contains a terminal control character"));
    }
    let dialect = windows::dialect(shell);
    let posix = if dialect.is_none() { Some(classify(shell)?) } else { None };
    let absolute = if matches!(posix, Some((_, Paths::Msys | Paths::Cygwin))) {
        exe.starts_with('/') && !exe.starts_with("//")
    } else {
        Path::new(exe).is_absolute()
    };
    if !absolute {
        return Err(adapter_error("SSH executable path must be absolute"));
    }
    let mut launch = EncodedLaunch { bytes: Vec::new(), argv, payload: None, intermediary: None };
    let result = (|| -> io::Result<String> {
        match (dialect, posix) {
            (Some(true), _) => {
                let data = ps_payload(&launch.argv, env)?;
                launch.publish(root, owner, "json", &data)?;
                let path = launch.payload.as_ref().unwrap().1.path();
                let path = windows::literal_path(&path)?;
                let quoted = ps_quote(path)?;
                if powershell_hook {
                    let id = entry_id(Path::new(path))?;
                    Ok(format!(
                        "& ([scriptblock]$script:__termflowSshLaunch) '{id}'"
                    ))
                } else {
                    Ok(ps_launch(&format!("[IO.File]::ReadAllText({quoted})")))
                }
            }
            (Some(false), _) => {
                windows::literal_path(root.path())?;
                let (batch, intermediary) = cmd_batch(&launch.argv, env)?;
                launch.intermediary = intermediary;
                launch.publish(root, owner, "cmd", batch.as_bytes())?;
                let path = launch.payload.as_ref().unwrap().1.path();
                let path = windows::literal_path(&path)?;
                Ok(format!("\"{path}\""))
            }
            (None, Some((dialect, paths))) => {
                let quote = if dialect == Dialect::Fish { fish_quote } else { sh_typed_quote };
                let literal = launch.argv.iter().map(|arg| quote(arg)).collect::<Vec<_>>().join(" ");
                // MSYS rewrites path-like args when spawning a native Windows exe.
                // Disable that only in the launched process's environment.
                let prefix = if matches!(paths, Paths::Msys) {
                    "MSYS2_ARG_CONV_EXCL='*' MSYS_NO_PATHCONV=1 "
                } else {
                    ""
                };
                let mut child_env = String::new();
                if !env.is_empty() {
                    if matches!(paths, Paths::Msys) {
                        child_env.push_str("MSYS2_ENV_CONV_EXCL='SSH_ASKPASS;TERMFLOW_SSH_ASKPASS_ENDPOINT' ");
                    }
                    for (key, value) in env {
                        child_env.push_str(key);
                        child_env.push('=');
                        child_env.push_str(&quote(value));
                        child_env.push(' ');
                    }
                }
                let proxy = if posix_proxy { "/usr/bin/env SHELL=/bin/sh " } else { "" };
                let body = format!(
                    "builtin printf '\\033%s\\033[1G\\033[J' 8; {prefix}{child_env}command {proxy}{literal}\n"
                );
                let (ext, source) = match dialect {
                    Dialect::Fish => ("fish", "\\__tfssh"),
                    Dialect::Bash => ("sh", "\\__tfssh"),
                    Dialect::Zsh => ("sh", r#"builtin . "${__tfssh:?SSH launcher missing}""#),
                };
                // Write once through the same private publisher as the shell hooks:
                // owner-only 0600 in a sealed 0500 directory (ssh_helpers/unix.rs:176,248).
                if launch.publish(root, owner, ext, body.as_bytes()).is_ok() {
                    let (_, usage) = launch.payload.as_ref().unwrap();
                    if let Ok(id) = entry_id(&usage.path()) {
                        return Ok(format!("{source} {id}"));
                    }
                    // No bytes have been submitted; the unusable helper is quiescent.
                    if let Some((helper, usage)) = launch.payload.take() {
                        let _ = helper.cancel_attempt();
                        let _ = usage.finish();
                    }
                }
                if !env.is_empty() { return Err(adapter_error("SSH child environment requires a private payload")); }
                Ok(body.trim_end_matches('\n').to_owned())
            }
            _ => unreachable!("classified shell"),
        }
    })();
    match result {
        Ok(command) => {
            launch.bytes = command.into_bytes();
            launch.bytes.push(b'\r');
            Ok(launch)
        }
        Err(error) => {
            let _ = launch.finish_after_quiescence(); // no bytes left this function
            Err(error)
        }
    }
}

/// Typed bytes reach a line editor before the shell parser. bash's readline in a
/// non-UTF-8 locale (convert-meta, e.g. macOS bash 3.2 with no LANG) turns each
/// 8-bit byte into a Meta key binding, mangling the line and its quoting. Keep the
/// typed line ASCII: non-ASCII runs become `$'\ooo'` words joined to the adjacent
/// single-quoted ASCII words, which bash and zsh decode to the same argv bytes.
pub(super) fn sh_typed_quote(value: &str) -> String {
    if value.is_ascii() {
        return sh_quote(value);
    }
    let mut output = String::new();
    let mut ascii = String::new();
    for ch in value.chars() {
        if ch.is_ascii() {
            ascii.push(ch);
            continue;
        }
        if !ascii.is_empty() {
            output.push_str(&sh_quote(&ascii));
            ascii.clear();
        }
        output.push_str("$'");
        let mut bytes = [0; 4];
        for byte in ch.encode_utf8(&mut bytes).bytes() {
            output.push_str(&format!("\\{byte:03o}"));
        }
        output.push('\'');
    }
    if !ascii.is_empty() {
        output.push_str(&sh_quote(&ascii));
    }
    output
}

fn entry_id(path: &Path) -> io::Result<uuid::Uuid> {
    path.parent()
        .and_then(Path::file_name)
        .and_then(|entry| entry.to_str())
        .and_then(|entry| {
            uuid::Uuid::parse_str(entry)
                .ok()
                .filter(|id| id.to_string() == entry)
        })
        .ok_or_else(|| adapter_error("invalid SSH launch entry id"))
}

fn ps_quote(path: &str) -> io::Result<String> {
    if path.contains(['\u{2018}', '\u{2019}', '\u{201a}', '\u{201b}']) {
        return Err(adapter_error("unsafe SSH PowerShell payload path"));
    }
    Ok(format!("'{}'", path.replace('\'', "''")))
}

// Inline fixed code works under Restricted. The literal path is used only to
// read JSON data, not to execute a .ps1 or evaluate its contents. Its first action
// restores the cursor the ready hook saved at the prompt start and erases from there,
// so neither the local prompt nor this echoed command stays on screen. Column 1 first:
// a prompt theme that saves/restores the cursor itself (a right prompt) can replace
// that save with one on the same row, after the prompt text.
// Known limits: if that theme save lands on a later row (a multi-line or wrapped prompt),
// the rows above it stay. cmd prints its own blank line before each prompt while echo is
// on, before PROMPT (and so the save) renders; that row stays too. Erasing above the save
// is not done because it would delete real output whenever that row is not blank.
fn ps_launch(json_source: &str) -> String {
    format!("& {{ {} }}", ps_launch_body(json_source))
}

pub(super) fn ps_launch_body(json_source: &str) -> String {
    format!("[Console]::Write([string][char]27 + '8' + [string][char]27 + '[1G' + [string][char]27 + '[J'); \
        $data = ({json_source}) | ConvertFrom-Json; \
        $si = [System.Diagnostics.ProcessStartInfo]::new(); \
        $si.FileName = $data.exe; $si.UseShellExecute = $false; \
        $si.WorkingDirectory = $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath; \
        foreach ($item in $data.env) {{ $si.EnvironmentVariables[[string]$item[0]] = [string]$item[1] }}; \
        if ($null -ne $si.PSObject.Properties['ArgumentList']) {{ \
            foreach ($arg in $data.argv) {{ $si.ArgumentList.Add([string]$arg) }} \
        }} else {{ $si.Arguments = $data.crt }}; \
        $child = [System.Diagnostics.Process]::Start($si); \
        try {{ $child.WaitForExit(); $global:LASTEXITCODE = $child.ExitCode }} \
        finally {{ $child.Dispose() }}")
}

fn ps_payload(argv: &[String], env: &[(&str, String)]) -> io::Result<Vec<u8>> {
    let crt = crt_args(&argv[1..]);
    let preview = format!("{} {crt}", crt_arg(&argv[0]));
    if cfg!(windows) && preview.encode_utf16().count() >= 32767 {
        return Err(adapter_error("SSH argv exceeds the Windows native command line limit"));
    }
    serde_json::to_vec(&serde_json::json!({
        "exe": &argv[0], "argv": &argv[1..], "crt": crt, "preview": preview, "env": env,
    })).map_err(io::Error::other)
}

fn crt_args(args: &[String]) -> String {
    args.iter().map(|arg| crt_arg(arg)).collect::<Vec<_>>().join(" ")
}

// Always quote, including empty arguments. A literal quote needs 2n+1
// backslashes and the closing delimiter needs 2n for a run of n backslashes.
pub(crate) fn crt_arg(arg: &str) -> String {
    let mut output = String::from("\"");
    let mut slashes = 0;
    for ch in arg.chars() {
        if ch == '\\' {
            slashes += 1;
            continue;
        }
        output.extend(std::iter::repeat_n('\\', if ch == '"' { 2 * slashes + 1 } else { slashes }));
        slashes = 0;
        output.push(ch);
    }
    output.extend(std::iter::repeat_n('\\', 2 * slashes));
    output.push('"');
    output
}

fn cmd_batch(argv: &[String], env: &[(&str, String)]) -> io::Result<(String, Option<Vec<String>>)> {
    #[cfg(windows)]
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    // cmd reads batch text in the active console code page, not necessarily
    // UTF-8. Keep the batch ASCII. For Unicode, use the fixed system PS5.1
    // interpreter with inline fixed code and base64 JSON data. No chcp, policy
    // changes, script-file execution, or lossy OEM conversion.
    let (body, intermediary) = if !env.is_empty() || argv.iter().any(|arg| !arg.is_ascii()) {
        #[cfg(windows)]
        {
            let ps = super::super::system_shell("powershell.exe")?;
            if !ps.is_ascii() {
                return Err(adapter_error("SSH cmd Unicode launcher requires an ASCII system interpreter path"));
            }
            let data = STANDARD.encode(ps_payload(argv, env)?);
            let (code, prefix, suffix) = if env.is_empty() {
                (ps_launch(&format!("[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{data}'))")), String::new(), String::new())
            } else {
                // The capability stays in the private batch file, not on the
                // PowerShell process's command line. SETLOCAL contains the
                // path variable; remove it before building ssh's environment.
                let code = ps_launch("[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload))");
                (format!("$payload = [IO.File]::ReadAllLines($env:__TFSSH_BATCH)[-1]; Remove-Item Env:__TFSSH_BATCH; {code}"),
                    "@set \"__TFSSH_BATCH=%~f0\"\r\n".into(), format!("\r\n@exit /b\r\n{data}"))
            };
            let command = code.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>();
            let arg = STANDARD.encode(command);
            let body = format!("{prefix}@{} -NoLogo -NoProfile -EncodedCommand {arg}{suffix}", cmd_exe(&ps)?);
            (body, Some(vec![ps, "-NoLogo".into(), "-NoProfile".into(), "-EncodedCommand".into(), arg]))
        }
        #[cfg(not(windows))]
        {
            return Err(adapter_error("SSH cmd Unicode launcher requires Windows"));
        }
    } else {
        let exe = cmd_exe(&argv[0])?;
        let crt = crt_args(&argv[1..]);
        let args = cmd_escape(&crt);
        // Restore the hook's saved cursor, erase the prompt and the typed path, then step up
        // one row so echo's own line break lands back on that row. No command display.
        (format!("@echo \x1b8\x1b[1G\x1b[J\x1b[1A\r\n@{exe} {args}"), None)
    };
    if body.lines().any(|line| line.len() >= 8191) {
        return Err(adapter_error("SSH argv exceeds the cmd batch command line limit"));
    }
    Ok((format!("@setlocal DisableDelayedExpansion\r\n{body}\r\n"), intermediary))
}

fn cmd_exe(path: &str) -> io::Result<String> {
    let path = path.strip_prefix(r"\\?\").unwrap_or(path);
    if path.contains('"') || !Path::new(path).is_absolute() {
        return Err(adapter_error("unsafe SSH cmd executable path"));
    }
    // The executable token itself is quoted for cmd; batch percent expansion
    // still applies inside quotes. Delayed expansion is off in the batch.
    Ok(format!("\"{}\"", path.replace('%', "%%")))
}

fn cmd_escape(crt: &str) -> String {
    let mut escaped = String::new();
    for ch in crt.chars() {
        match ch {
            '%' => escaped.push_str("%%"),
            // Hide CRT quotes from cmd (which does not understand \"), and
            // protect every cmd metacharacter in that unquoted parse state.
            '"' | '^' | '&' | '|' | '<' | '>' | '(' | ')' => {
                escaped.push('^');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}
