use super::*;
use crate::ssh::session::{AuthMethod, SessionHop};

fn hop(id: &str, host: &str, port: u16) -> SessionHop {
    SessionHop {
        connection_id: id.into(),
        host: host.into(),
        port,
        user: "alice".into(),
        auth: AuthMethod::Password,
        identity_file: None,
    }
}

fn grants(hops: Vec<SessionHop>) -> Arc<Grants> {
    let grants = Grants::new(&SessionTarget { hops: hops.clone() }, Path::new(""));
    for hop in hops {
        grants.accept(
            AuthBinding::for_hop(&hop, None),
            SecretKind::Password,
            Zeroizing::new(hop.connection_id),
        );
    }
    grants
}

const TOKEN: &str = "0123456789abcdef0123456789abcdef";
const OTHER: &str = "0123456789abcdef0123456789abcdee";
const PROMPT: &str = "alice@one.test's password: ";

#[cfg(windows)]
async fn connect(name: &str) -> impl AsyncRead + AsyncWrite + Unpin {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match tokio::net::windows::named_pipe::ClientOptions::new().open(name) {
                Ok(pipe) => break pipe,
                Err(err) if err.raw_os_error() == Some(231) => tokio::task::yield_now().await,
                Err(err) => panic!("test pipe connection: {err}"),
            }
        }
    })
    .await
    .unwrap()
}

#[cfg(unix)]
async fn connect(name: &str) -> impl AsyncRead + AsyncWrite + Unpin {
    tokio::net::UnixStream::connect(name).await.unwrap()
}

async fn request(name: &str, token: &str, prompt: &str) -> Vec<u8> {
    let mut stream = connect(name).await;
    stream.write_all(token.as_bytes()).await.unwrap();
    stream.write_u32_le(prompt.len() as u32).await.unwrap();
    stream.write_all(prompt.as_bytes()).await.unwrap();
    let mut response = vec![0; stream.read_u32_le().await.unwrap() as usize];
    stream.read_exact(&mut response).await.unwrap();
    if !response.is_empty() {
        stream.write_u8(1).await.unwrap();
    }
    response
}

#[tokio::test]
async fn private_endpoint_denies_wrong_token_host_kind_and_reuse() {
    let grants = grants(vec![
        hop("jump-answer", "one.test", 22),
        hop("target-answer", "two.test", 2222),
    ]);
    let (listener, name) = platform::Listener::bind().unwrap();
    let server = tokio::spawn(async move { listener.serve(TOKEN, &grants).await });
    assert!(request(&name, OTHER, PROMPT).await.is_empty());
    assert!(request(&name, TOKEN, "alice@wrong.test's password: ")
        .await
        .is_empty());
    assert!(
        request(&name, TOKEN, "Enter passphrase for key 'one.test': ")
            .await
            .is_empty()
    );
    assert_eq!(request(&name, TOKEN, PROMPT).await, b"jump-answer");
    assert!(request(&name, TOKEN, PROMPT).await.is_empty());
    assert_eq!(
        request(&name, TOKEN, "alice@two.test's password: ").await,
        b"target-answer"
    );
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn expired_revoked_and_ambiguous_grants_release_nothing() {
    let expired = grants(vec![hop("expired", "one.test", 22)]);
    let now = Instant::now();
    assert!(expired.take(PROMPT, now + TTL).is_none());
    assert!(!expired.has_answer());

    let replaced = grants(vec![hop("replaced", "one.test", 22)]);
    replaced.clear();
    assert!(replaced.take(PROMPT, now).is_none());
    assert!(replaced.1.is_cancelled());

    let ambiguous = grants(vec![
        hop("jump-answer", "one.test", 22),
        hop("target-answer", "ONE.TEST", 2222),
    ]);
    assert!(ambiguous.take(PROMPT, now).is_none());
}

#[tokio::test]
async fn passphrase_matches_only_the_full_identity_path() {
    let mut key = hop("key", "one.test", 22);
    key.auth = AuthMethod::Key;
    key.identity_file = Some("some key".into());
    let grants = Grants::new(
        &SessionTarget {
            hops: vec![key.clone()],
        },
        Path::new(""),
    );
    grants.accept(
        AuthBinding::for_hop(&key, Some("fingerprint".into())),
        SecretKind::Passphrase,
        Zeroizing::new("key-answer".into()),
    );
    assert!(grants.take(PROMPT, Instant::now()).is_none());
    assert!(grants
        .take("Enter passphrase for key 'some': ", Instant::now())
        .is_none());
    assert_eq!(
        grants
            .take("Enter passphrase for key 'some key': ", Instant::now())
            .as_deref()
            .map(String::as_str),
        Some("key-answer")
    );
}

/// Prompt text from keyboard-interactive is chosen by the server, so a hostile
/// jump host could imitate the target's password prompt. The saved launch must
/// never try that method, even when the server offers nothing else.
// The sync child-process gate must outlive every awaited ssh child.
#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn real_openssh_never_tries_server_worded_prompts() {
    let _gate = crate::pty_host_client::test_dirs::child_process_gate();
    use crate::ssh::launch_argv::build_launch_argv;
    use crate::ssh::{store::Auth, target::{Hop, ResolvedTarget}};
    use crate::ssh::session::KnownHostsPaths;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Spoof(Arc<AtomicUsize>);
    impl russh::server::Handler for Spoof {
        type Error = russh::Error;
        async fn auth_keyboard_interactive<'a>(
            &'a mut self,
            _: &str,
            _: &str,
            _: Option<russh::server::Response<'a>>,
        ) -> Result<russh::server::Auth, Self::Error> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(russh::server::Auth::reject())
        }
    }

    let host = russh::keys::PrivateKey::from(
        russh::keys::ssh_key::private::Ed25519Keypair::from_seed(&[7; 32]),
    );
    let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = tcp.local_addr().unwrap().port();
    let home = std::env::temp_dir().join(format!("tf-spoof-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&home).unwrap();
    let trust = home.join("known_hosts");
    std::fs::write(
        &trust,
        format!("[127.0.0.1]:{port} {}\n", host.public_key().to_openssh().unwrap()),
    )
    .unwrap();
    let tries = Arc::new(AtomicUsize::new(0));
    let mut methods = russh::MethodSet::empty();
    methods.push(russh::MethodKind::KeyboardInteractive);
    let config = Arc::new(russh::server::Config {
        keys: vec![host],
        methods,
        auth_rejection_time: Duration::ZERO,
        auth_rejection_time_initial: Some(Duration::ZERO),
        ..Default::default()
    });
    let counter = tries.clone();
    let accept = tokio::spawn(async move {
        while let Ok((stream, _)) = tcp.accept().await {
            let (config, spoof) = (config.clone(), Spoof(counter.clone()));
            tokio::spawn(async move {
                if let Ok(session) = russh::server::run_stream(config, stream, spoof).await {
                    let _ = session.await;
                }
            });
        }
    });
    #[cfg(windows)]
    let ssh = crate::pty_manager::ssh_shell::system_shell(r"OpenSSH\ssh.exe").unwrap();
    #[cfg(unix)]
    let ssh = std::env::var("TERMFLOW_TEST_SSH").unwrap_or_else(|_| "/usr/bin/ssh".into());

    // The last case is the control: it proves this server would be reached.
    for (auth, control) in [
        (Auth::Password, false),
        (Auth::KeyFile, false),
        (Auth::Agent, false),
        (Auth::Password, true),
    ] {
        let target = ResolvedTarget {
            hops: vec![Hop {
                connection_id: "target".into(),
                host: "127.0.0.1".into(),
                port,
                user: "alice".into(),
                identity_file: (auth == Auth::KeyFile).then(|| "missing-key".into()),
                auth,
            }],
            extra_options: vec![],
        };
        let paths = KnownHostsPaths { target: trust.to_str().unwrap().into(), jump: None };
        let argv = build_launch_argv(&target, &paths, &ssh, &home).unwrap().copyable_argv().unwrap().unwrap();
        let mut command = tokio::process::Command::new(&ssh);
        if control {
            command.args(["-o", "PreferredAuthentications=keyboard-interactive"]);
        }
        let output = tokio::time::timeout(
            Duration::from_secs(20),
            command
                .args(&argv[1..])
                .env("SSH_ASKPASS_REQUIRE", "never")
                .env_remove("SSH_AUTH_SOCK")
                .stdin(std::process::Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await
        .expect("ssh must stop")
        .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("Permission denied"), "{stderr}");
        assert_eq!(tries.load(Ordering::SeqCst) > 0, control, "{stderr}");
    }
    accept.abort();
    let _ = std::fs::remove_dir_all(home);
}
