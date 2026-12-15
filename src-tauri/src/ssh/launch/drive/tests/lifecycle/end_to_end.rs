//! 066 T10: a saved launch end to end. The real 067 engine asks for trust, the
//! real instrumented default shell receives the typed command, and the outer
//! `ssh` is a recording executable that logs its argv and the trust file as it
//! was at exec, then hands the same argv to the real OpenSSH. A fake outer
//! alone cannot pass: the real client must log in with that trust file.
// The shared child-process gate is a std mutex (sync tests take it too) and is
// meant to outlive every awaited real child; each #[tokio::test] owns its runtime.
#![allow(clippy::await_holding_lock)]
use super::*;
use crate::pty_manager::ssh_shell::posix::tests::launch_tests::compile_argv_recorder;
use std::path::Path;

/// Same guard as the T1 real-OpenSSH oracles: required, never skipped.
fn real_ssh() -> String {
    #[cfg(windows)]
    {
        let ssh = crate::pty_manager::ssh_shell::system_shell(r"OpenSSH\ssh.exe").unwrap();
        assert!(Path::new(&ssh).is_file(), "required native Windows OpenSSH is missing: {ssh}");
        ssh
    }
    #[cfg(not(windows))]
    {
        std::env::var("TERMFLOW_TEST_SSH").unwrap_or_else(|_| "/usr/bin/ssh".into())
    }
}

struct Recorded {
    f: Fixture,
    shell: NativeShell,
    log: PathBuf,
    real: String,
    accept: tokio::task::JoinHandle<()>,
}
impl Drop for Recorded {
    fn drop(&mut self) { self.accept.abort(); }
}

/// The T5 local fixture, unpinned, with the recording `ssh` as the port's
/// executable and the fake server also listening on real loopback TCP.
async fn recorded(tcp: TcpListener, port: u16, profile: (String, Vec<String>)) -> Recorded {
    let mut f = keyed(port);
    // An allowlisted option the config oracle must see in the real client.
    f.store.transact(|store| {
        store.connections[0].extra_options = vec![("ServerAliveInterval".into(), "10".into())];
        Ok(())
    }, |_| {}).unwrap();
    let recorder = compile_argv_recorder(&f.port.home);
    let log = f.port.home.join("ssh invocations.jsonl");
    let real = real_ssh();
    Arc::get_mut(&mut f.port).unwrap().ssh = Some(recorder.to_str().unwrap().into());
    let env = vec![
        ("TF_ARGV_LOG".to_owned(), log.to_str().unwrap().to_owned()),
        ("TF_TRUST_FILE".to_owned(), f.trust_path.to_str().unwrap().to_owned()),
        ("TF_ARGV_EXEC".to_owned(), real.clone()),
    ];
    let server = f.server.clone();
    let accept = tokio::spawn(async move {
        while let Ok((stream, _)) = tcp.accept().await {
            server.clone().start(Box::new(stream));
        }
    });
    let (cg, staged) = f.stage();
    let mut shell = NativeShell::spawn(instrument_profile(&f, env, profile));
    shell.bind(&f, cg, &staged);
    let p = Arc::get_mut(&mut f.port).unwrap();
    p.writer = Arc::new(std::sync::Mutex::new(Box::new(Tee(shell.writer.clone(), p.record.clone()))));
    shell.prompt(f.keys(), true).await;
    Recorded { f, shell, log, real, accept }
}

#[derive(Clone, Copy)]
enum CredentialCase { Password, Key, Jump, Fallback }

#[tokio::test]
async fn real_openssh_password_and_remembered_reconnect_use_one_sign_in() {
    credential_launch(CredentialCase::Password, default_profile()).await;
}

#[tokio::test]
async fn real_openssh_encrypted_key_uses_one_sign_in() {
    credential_launch(CredentialCase::Key, default_profile()).await;
}

#[tokio::test]
async fn real_openssh_proxy_uses_each_hops_password_once() {
    credential_launch(CredentialCase::Jump, default_profile()).await;
}

#[tokio::test]
async fn real_openssh_wrong_answer_reprompts_without_console_echo() {
    credential_launch(CredentialCase::Fallback, default_profile()).await;
}

#[cfg(windows)]
#[tokio::test]
async fn real_openssh_askpass_from_git_bash() {
    credential_launch(CredentialCase::Password, git_bash_profile()).await;
}

async fn credential_launch(case: CredentialCase, profile: (String, Vec<String>)) {
    let _gate = crate::pty_host_client::test_dirs::child_process_gate();
    let (tcp, port) = listener().await;
    let mut server = Server::new(1, "alice");
    let passphrase = "spikepass";
    let private_key = include_str!("../../../../fixtures/client_enc");
    if matches!(case, CredentialCase::Key) {
        server.client = russh::keys::decode_secret_key(private_key, Some(passphrase)).unwrap().public_key().clone();
    }
    let target_port = if matches!(case, CredentialCase::Jump) {
        server.target = Some(Box::new(Server::new(2, "destination")));
        if port == 2222 { 2223 } else { 2222 }
    } else { port };
    let mut f = Fixture::unplaced(server.clone(), Arc::new(MemoryStreams(server.clone())));
    let identity = matches!(case, CredentialCase::Key).then(|| {
        // Use the same private owner-only fixture publisher as the existing
        // OpenSSH key tests; this file contains the encrypted key, not its password.
        f.port.helper_root().unwrap().publish(ProcessIdentity::capture(std::process::id()).unwrap(),
            HelperKind::AttemptPayload, "json", private_key.as_bytes()).unwrap()
    });
    f.store.transact(|store| {
        let row = &mut store.connections[0];
        row.host = "127.0.0.1".into();
        row.port = target_port;
        if let Some(identity) = &identity {
            row.auth = Auth::KeyFile;
            row.identity_file = Some(identity.path().to_str().unwrap().into());
        }
        if matches!(case, CredentialCase::Jump) {
            let jump = &mut store.connections[1];
            jump.host = "127.0.0.1".into();
            jump.port = port;
        }
        Ok(())
    }, |_| {}).unwrap();
    let mut trust = format!("{} {}\n", lookup_token("127.0.0.1", port), server.host.public_key().to_openssh().unwrap());
    if let Some(target) = &server.target {
        trust += &format!("{} {}\n", lookup_token("127.0.0.1", target_port), target.host.public_key().to_openssh().unwrap());
    }
    f.seed(&trust);
    let app = format!("termflow-app{}", std::env::consts::EXE_SUFFIX);
    let helper = std::env::var_os("TERMFLOW_TEST_ASKPASS").map(PathBuf::from).or_else(|| {
        // Cargo can place the library test in deps/ or deeper in build/app/*/out/.
        let test = std::env::current_exe().ok()?;
        test.ancestors().skip(1).map(|dir| dir.join(&app)).find(|path| path.is_file())
    }).expect("build termflow-app before the real OpenSSH askpass tests");
    let p = Arc::get_mut(&mut f.port).unwrap();
    p.native_bare = true;
    p.askpass = Some(helper);
    p.ssh = Some(real_ssh());
    let manual_password = "manual-fallback-canary";
    if matches!(case, CredentialCase::Fallback) {
        server.password = manual_password.into();
        server.retry_password = true;
    }
    let accept = tokio::spawn(async move {
        while let Ok((stream, _)) = tcp.accept().await { server.clone().start(Box::new(stream)); }
    });
    let (f, mut shell) = local_with_profile(f, profile).await;
    let mut attempt = f.open();
    f.register(&attempt);
    let first_prompt = f.phase(SessionState::NeedsSecret).await;
    assert!(f.tick(&attempt));
    f.zero();
    match case {
        CredentialCase::Key => f.secret(&first_prompt, passphrase, true).unwrap(),
        CredentialCase::Password | CredentialCase::Fallback => f.secret(&first_prompt, &f.server.password, true).unwrap(),
        CredentialCase::Jump => {
            assert_eq!(first_prompt.prompt_target.as_ref().unwrap().hop, "jump");
            f.secret(&first_prompt, &f.server.password, false).unwrap();
            let target = tokio::time::timeout(DEADLINE, async {
                loop {
                    let v = f.sessions.state(LEAF, false).unwrap();
                    if v.state == SessionState::NeedsSecret && v.prompt_id != first_prompt.prompt_id { break v; }
                    tokio::time::sleep(CHECK_INTERVAL).await;
                }
            }).await.unwrap();
            assert_eq!(target.prompt_target.as_ref().unwrap().hop, "target");
            f.secret(&target, &f.server.target.as_ref().unwrap().password, false).unwrap();
        }
    }
    let count = if matches!(case, CredentialCase::Password) { 2 } else { 1 };
    for round in 0..count {
        f.auth_complete().await;
        tokio::time::timeout(DEADLINE, async {
            while f.tick(&attempt) { tokio::time::sleep(CHECK_INTERVAL).await; }
        }).await.unwrap();
        let writes = String::from_utf8(f.typed_bytes()).unwrap();
        let (argv, snapshot) = {
            let attempts = f.launches.0.lock();
            let entry = &attempts[LEAF];
            let payload = entry.payload.as_ref().unwrap();
            assert!(payload.askpass.is_some());
            (payload.encoded.argv().to_vec(), entry.snapshot.clone())
        };
        if matches!(case, CredentialCase::Fallback) {
            tokio::time::timeout(DEADLINE, async {
                while !String::from_utf8_lossy(&shell.visible).contains("'s password:") {
                    let bytes = shell.output.recv().await.expect("shell exited before fallback prompt");
                    shell.feed(f.keys(), bytes, false);
                }
            }).await.unwrap_or_else(|_| panic!("askpass must fall back to the controlling console; PTY output: {}",
                String::from_utf8_lossy(&shell.visible)));
            // Simulate a human answering the native no-echo prompt, not the
            // app relaying a stored value to the terminal.
            shell.writer.lock().unwrap().write_all(format!("{manual_password}\r").as_bytes()).unwrap();
        }
        shell.prompt(f.keys(), true).await;
        let visible = String::from_utf8_lossy(&shell.visible);
        let target = f.server.target.as_deref().unwrap_or(&f.server);
        assert_eq!(target.counters.ptys.load(Ordering::SeqCst), round + 1, "{visible}");
        assert!(visible.contains("launch-shell-ok") && !visible.contains("Enter passphrase for key"), "{visible}");
        assert_eq!(visible.contains("'s password:"), matches!(case, CredentialCase::Fallback));
        let rendered = json!([argv, snapshot, *f.port.events.lock(), *f.session_events.0.lock()]).to_string();
        let secrets = [&f.server.password[..], &target.password[..], passphrase, manual_password];
        for evidence in [writes.as_str(), rendered.as_str(), &visible] {
            assert!(secrets.iter().all(|secret| !evidence.contains(secret)));
        }
        assert_files_redacted(f.port.helper_root().unwrap().path(), &secrets);
        if round + 1 < count {
            attempt = f.reference(&reconnect_core(f.keys(), &f.sessions, LEAF).unwrap());
            f.register(&attempt);
        }
    }
    let prompts = f.session_events.0.lock().iter().filter(|v| v.state == SessionState::NeedsSecret).count();
    assert_eq!(prompts, if matches!(case, CredentialCase::Jump) { 2 } else { 1 });
    f.shutdown().await;
    accept.abort();
}

fn assert_files_redacted(dir: &Path, secrets: &[&str]) {
    for file in std::fs::read_dir(dir).unwrap() {
        let file = file.unwrap();
        if file.file_type().unwrap().is_dir() { assert_files_redacted(&file.path(), secrets); }
        else if let Ok(bytes) = std::fs::read(file.path()) {
            let text = String::from_utf8_lossy(&bytes);
            assert!(secrets.iter().all(|secret| !text.contains(secret)), "unexpected credential in a launch file");
        }
    }
}

fn invocations(log: &Path) -> Vec<Value> {
    std::fs::read_to_string(log).unwrap_or_default().lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn config(ssh: &str, args: &[String]) -> Vec<String> {
    let output = std::process::Command::new(ssh).arg("-G").args(args)
        .stdin(std::process::Stdio::null()).output()
        .expect("required real OpenSSH executable missing");
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().lines().map(str::to_owned).collect()
}

// Mutation targets: drive.rs `eligible` admitting a Pending/Blocked gate (the
// recorded trust bytes are then empty, and the real client refuses the host);
// launch_argv.rs `hop_argv` dropping UserKnownHostsFile/StrictHostKeyChecking
// or extra options (the -G oracle and the real login fail).
#[tokio::test]
async fn saved_ssh_launch_trust_then_shell_argv_end_to_end() {
    saved_launch(default_profile()).await;
}

#[cfg(windows)]
#[tokio::test]
async fn saved_ssh_launch_git_bash_end_to_end() {
    saved_launch(git_bash_profile()).await;
}

async fn saved_launch(profile: (String, Vec<String>)) {
    let _gate = crate::pty_host_client::test_dirs::child_process_gate();
    let (tcp, port) = listener().await;
    let mut r = recorded(tcp, port, profile).await;
    let f = &r.f;
    let a = f.open();
    f.register(&a);
    let prompt = f.phase(SessionState::NeedsHostkey).await;
    assert!(f.tick(&a));
    assert_eq!(f.access(&a, Operation::Query).unwrap().stage, LaunchStage::WaitingTrust);
    f.zero();
    assert!(!r.log.exists(), "ssh ran before the host was trusted");

    f.trust(&prompt, true).unwrap();
    f.gate(Gate::Verified).await;
    tokio::time::timeout(DEADLINE, async {
        while f.tick(&a) {
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    }).await.expect("saved SSH launch did not finish dispatching");
    let typed = f.typed_bytes();
    assert_eq!(*f.port.record.bytes.lock(), typed);
    let argv = f.launches.0.lock()[LEAF].payload.as_ref().unwrap().encoded.argv().to_vec();
    let recorder = f.port.ssh.as_deref().unwrap();
    #[cfg(windows)]
    let recorder = posix::native_ssh_outer_path(&r.shell.adapter.as_ref().unwrap().spec.shell, recorder).unwrap();
    assert_eq!(argv[0], recorder);

    // The same shell returns to its prompt after the real client's session.
    r.shell.prompt(f.keys(), false).await;
    assert!(String::from_utf8_lossy(&r.shell.visible).contains("launch-shell-ok"));

    // Outer recording executable: exactly one exec, the exact encoded argv, and
    // the durable pin already in the receipt's trust file at exec time.
    let pinned = std::fs::read_to_string(&f.trust_path).unwrap();
    assert!(pinned.contains(&lookup_token("127.0.0.1", port)));
    let calls = invocations(&r.log);
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(calls[0]["argv"], json!(argv[1..]));
    assert_eq!(calls[0]["trust"], json!(pinned));

    // Real OpenSSH process oracle: the engine's verifier plus one terminal login
    // that allocated a PTY with this saved row's key and trust file.
    let counters = &f.server.counters;
    assert_eq!(counters.handshakes.load(Ordering::SeqCst), 2);
    assert_eq!(counters.ptys.load(Ordering::SeqCst), 1);
    assert!(counters.principals.lock().iter().all(|user| user == "alice"));

    // Real OpenSSH config/option oracle over the recorded argv.
    let lines = config(&r.real, &argv[1..]);
    let has = |line: &str| lines.iter().any(|l| l == line);
    assert!(has("hostname 127.0.0.1") && has(&format!("port {port}")) && has("user alice"), "{lines:?}");
    assert!(has("stricthostkeychecking true") || has("stricthostkeychecking yes"), "{lines:?}");
    assert!(has("serveraliveinterval 10") && has("permitlocalcommand no"), "{lines:?}");
    let trust = f.trust_path.to_str().unwrap().replace('\\', "/");
    assert!(lines.iter().any(|l| l.strip_prefix("userknownhostsfile ").is_some_and(|p| p.replace('\\', "/") == trust)), "{lines:?}");
    f.shutdown().await;
}

// Mutation target: drive.rs `eligible` (or the WaitingTrust branch of `tick`)
// dispatching while the gate is Blocked after the trust prompt is cancelled.
#[tokio::test]
async fn untrusted_cancel_has_zero_ssh_execs() {
    let _gate = crate::pty_host_client::test_dirs::child_process_gate();
    let (tcp, port) = listener().await;
    let mut r = recorded(tcp, port, default_profile()).await;
    let shell_id = ProcessIdentity::capture(r.shell.pid()).unwrap();
    let f = &r.f;
    let a = f.open();
    f.register(&a);
    let prompt = f.phase(SessionState::NeedsHostkey).await;
    assert!(f.tick(&a));
    f.trust(&prompt, false).unwrap();
    let view = f.phase(SessionState::Disconnected).await;
    assert_eq!(view.gate, Gate::Blocked);
    assert!(!f.tick(&a));
    let blocked = f.access(&a, Operation::Query).unwrap();
    assert_eq!((blocked.stage, blocked.error.unwrap().code), (LaunchStage::Blocked, Code::TrustBlocked));
    f.zero();
    // The shell still runs ordinary commands; none of them is ssh.
    r.shell.assert_shell_usable(&r.f, &shell_id).await;
    let f = &r.f;
    assert!(!f.tick(&a));
    assert!(invocations(&r.log).is_empty(), "the recording ssh executed");
    assert!(std::fs::read_to_string(&f.trust_path).unwrap_or_default().is_empty());
    assert_eq!(f.server.counters.handshakes.load(Ordering::SeqCst), 1);
    assert_eq!(f.server.counters.ptys.load(Ordering::SeqCst), 0);
    f.shutdown().await;
}
