//! Per-generation grants from successful app-channel authentication. A launch
//! borrows the grants via one private listener, without serializing any answer.
use super::{
    auth::{AuthBinding, SecretKind},
    session::{engine_runtime, identity_path, SessionTarget},
    store::bare_host,
};
use parking_lot::Mutex;
use std::{
    io,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};
mod helper;
pub(crate) mod wire;
pub use helper::askpass_exit_code;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

const TTL: Duration = Duration::from_secs(90);

struct Slot {
    connection: String,
    kind: SecretKind,
    prompt: Option<String>,
    answer: Option<Grant>,
}
struct Grant {
    _binding: AuthBinding,
    expires: Instant,
    value: Zeroizing<String>,
}

pub(super) struct Grants(Mutex<Vec<Slot>>, CancellationToken);

impl Grants {
    pub(super) fn new(target: &SessionTarget, home: &Path) -> Arc<Self> {
        use super::session::AuthMethod;
        Arc::new(Self(
            Mutex::new(
                target
                    .hops
                    .iter()
                    .filter_map(|hop| {
                        let (kind, prompt) = match hop.auth {
                            AuthMethod::Agent => return None,
                            AuthMethod::Password => {
                                let host = bare_host(&hop.host).to_ascii_lowercase();
                                // OpenSSH caps the interpolated username and hostname. Never
                                // match a truncated or locale-dependent identity.
                                let safe = |s: &str| {
                                    s.bytes()
                                        .all(|b| b.is_ascii_alphanumeric() || b".-_:%".contains(&b))
                                };
                                let prompt = (hop.user.len() <= 30
                                    && host.len() <= 128
                                    && safe(&hop.user)
                                    && safe(&host))
                                .then(|| format!("{}@{}'s password: ", hop.user, host));
                                (SecretKind::Password, prompt)
                            }
                            AuthMethod::Key => {
                                let prompt = hop.identity_file.as_ref().and_then(|identity| {
                                    let path = identity_path(home, identity);
                                    let path = path.to_str()?;
                                    key_prompt(path)
                                });
                                (SecretKind::Passphrase, prompt)
                            }
                        };
                        Some(Slot {
                            connection: hop.connection_id.clone(),
                            kind,
                            prompt,
                            answer: None,
                        })
                    })
                    .collect(),
            ),
            CancellationToken::new(),
        ))
    }

    pub(super) fn accept(
        self: &Arc<Self>,
        binding: AuthBinding,
        kind: SecretKind,
        value: Zeroizing<String>,
    ) {
        if value.is_empty() || value.len() > wire::MAX_ANSWER || value.contains(['\r', '\n', '\0'])
        {
            return;
        }
        let expires = Instant::now() + TTL;
        let mut slots = self.0.lock();
        let Some(slot) = slots
            .iter_mut()
            .find(|s| s.connection == binding.connection_id && s.kind == kind)
        else {
            return;
        };
        if slot.prompt.is_none() {
            return;
        }
        slot.answer = Some(Grant {
            _binding: binding,
            expires,
            value,
        });
        let grants = Arc::downgrade(self);
        engine_runtime().spawn(async move {
            tokio::time::sleep_until(expires.into()).await;
            if let Some(grants) = grants.upgrade() {
                for slot in &mut *grants.0.lock() {
                    if slot
                        .answer
                        .as_ref()
                        .is_some_and(|grant| grant.expires <= Instant::now())
                    {
                        slot.answer = None;
                    }
                }
            }
        });
    }

    pub(super) fn clear(&self) {
        // Remove matchers as well: no cancelled or replaced entry can restage an answer.
        self.1.cancel();
        self.0.lock().clear();
    }

    fn has_answer(&self) -> bool {
        self.0.lock().iter().any(|slot| {
            slot.answer
                .as_ref()
                .is_some_and(|g| g.expires > Instant::now())
        })
    }

    fn take(&self, prompt: &str, now: Instant) -> Option<Zeroizing<String>> {
        let kind = if prompt.starts_with("Enter passphrase for key '") {
            SecretKind::Passphrase
        } else {
            SecretKind::Password
        };
        #[cfg(windows)]
        let normalized;
        #[cfg(windows)]
        let prompt = if kind == SecretKind::Passphrase {
            normalized = prompt.replace('\\', "/");
            &normalized
        } else {
            prompt
        };
        let mut slots = self.0.lock();
        // Unknown/truncated matchers of the same kind may alias an exact one.
        if slots
            .iter()
            .any(|slot| slot.kind == kind && slot.prompt.is_none())
        {
            return None;
        }
        let mut matches = slots
            .iter_mut()
            .filter(|slot| slot.kind == kind && slot.prompt.as_deref() == Some(prompt));
        let slot = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        slot.answer
            .take()
            .filter(|grant| grant.expires > now)
            .map(|grant| grant.value)
    }
}

fn key_prompt(path: &str) -> Option<String> {
    if path.chars().any(char::is_control) {
        return None;
    }
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    // OpenSSH renders at most 100 bytes. If two configured paths share
    // that prefix, the retained matchers deny both, even after one is used.
    let shown = path.get(..path.len().min(100))?;
    Some(format!("Enter passphrase for key '{shown}': "))
}

/// Owns one endpoint and its revocation boundary. Only the endpoint name,
/// executable and random capability go into the shell's private launch data.
pub(super) struct Endpoint {
    vars: [(&'static str, String); 4],
    stop: CancellationToken,
    grants: Arc<Grants>,
}

impl Endpoint {
    pub(super) fn start(helper: &Path, grants: Arc<Grants>) -> io::Result<Option<Self>> {
        if !grants.has_answer() {
            return Ok(None);
        }
        let exe = helper
            .to_str()
            .filter(|s| !s.chars().any(char::is_control))
            .filter(|_| helper.is_absolute() && helper.is_file())
            .ok_or(io::ErrorKind::InvalidInput)?;
        let runtime = engine_runtime();
        let _enter = runtime.enter();
        let (listener, name) = platform::Listener::bind()?;
        let token = uuid::Uuid::new_v4().simple().to_string();
        let stop = CancellationToken::new();
        let endpoint = Self {
            vars: [
                ("SSH_ASKPASS", exe.into()),
                ("SSH_ASKPASS_REQUIRE", "force".into()),
                (wire::ENDPOINT, name),
                (wire::TOKEN, token.clone()),
            ],
            stop: stop.clone(),
            grants: grants.clone(),
        };
        runtime.spawn(async move {
            tokio::select! { biased;
                _ = stop.cancelled() => {},
                _ = grants.1.cancelled() => {},
                _ = tokio::time::sleep(TTL) => grants.clear(),
                _ = listener.serve(&token, &grants) => {},
            }
        });
        Ok(Some(endpoint))
    }

    pub(super) fn vars(&self) -> &[(&'static str, String)] {
        &self.vars
    }
    pub(super) fn revoke(&self) {
        self.grants.clear();
        self.stop.cancel();
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

async fn serve_one(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    token: &str,
    grants: &Grants,
) {
    let _ = tokio::time::timeout(wire::IO_TIMEOUT, async {
        let mut received = [0; wire::TOKEN_LEN];
        stream.read_exact(&mut received).await?;
        let len = stream.read_u32_le().await? as usize;
        if len > wire::MAX_PROMPT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut prompt = vec![0; len];
        stream.read_exact(&mut prompt).await?;
        let answer = if received == token.as_bytes() {
            std::str::from_utf8(&prompt)
                .ok()
                .and_then(|prompt| grants.take(prompt, Instant::now()))
        } else {
            None
        };
        stream
            .write_u32_le(answer.as_ref().map_or(0, |a| a.len() as u32))
            .await?;
        if let Some(answer) = answer {
            stream.write_all(answer.as_bytes()).await?;
        }
        // On Windows the peer must be able to drain the pipe before disconnect.
        let _ = stream.read_u8().await;
        Ok::<_, io::Error>(())
    })
    .await;
}

#[cfg(windows)]
mod platform {
    use super::*;
    use tokio::net::windows::named_pipe::NamedPipeServer;
    pub(super) struct Listener(NamedPipeServer);
    impl Listener {
        pub(super) fn bind() -> io::Result<(Self, String)> {
            let name = format!(
                r"\\.\pipe\termflow-ssh-askpass.{}",
                uuid::Uuid::new_v4().simple()
            );
            let server = crate::elevated_host::pipe_server::owner_only_pipe(&name)?;
            Ok((Self(server), name))
        }
        pub(super) async fn serve(mut self, token: &str, grants: &Grants) {
            while self.0.connect().await.is_ok() {
                serve_one(&mut self.0, token, grants).await;
                if self.0.disconnect().is_err() {
                    break;
                }
            }
        }
    }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::{fs, os::unix::fs::DirBuilderExt, path::PathBuf};
    use tokio::net::UnixListener;
    struct Directory(PathBuf);
    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = fs::remove_file(self.0.join("s"));
            let _ = fs::remove_dir(&self.0);
        }
    }
    pub(super) struct Listener(UnixListener, Directory);
    impl Listener {
        pub(super) fn bind() -> io::Result<(Self, String)> {
            let path =
                std::env::temp_dir().join(format!("tf-ask-{}", uuid::Uuid::new_v4().simple()));
            fs::DirBuilder::new().mode(0o700).create(&path)?;
            let dir = Directory(path);
            let path = dir.0.join("s");
            let name = path.to_str().ok_or(io::ErrorKind::InvalidInput)?.into();
            Ok((Self(UnixListener::bind(path)?, dir), name))
        }
        pub(super) async fn serve(self, token: &str, grants: &Grants) {
            let Self(listener, _directory) = self;
            while let Ok((mut stream, _)) = listener.accept().await {
                serve_one(&mut stream, token, grants).await;
            }
        }
    }
}

#[cfg(test)]
mod tests;
