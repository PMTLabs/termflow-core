//! The lifecycle token of one host, kept beside that host's discovery record.
//!
//! A host keeps for its whole life the token it was started with, and it can outlive
//! many runs of the app. The shared token lives in the temp directory, which the OS is
//! free to clean: once that file is lost a new token is made, and every host already
//! running silently refuses the frames that need one (`ArmDetach`, `Shutdown`, the MCP
//! hold), so its terminals can no longer be kept alive. A file in the host's own
//! directory lasts as long as the host does.

use std::path::Path;

const FILE_NAME: &str = "host.token";

/// The token for the host on `endpoint`: its own file's, created from the shared token
/// the first time the host is met. `TERMFLOW_PTY_TOKEN` wins over both, and when the
/// file cannot be read or made the shared token is the answer.
pub fn resolve_token_for(endpoint: &str) -> String {
    if let Some(token) = super::token_from_env() {
        return token;
    }
    let Some(dir) = super::runtime_host_dir() else {
        return super::resolve_token();
    };
    let generation = super::generation_of_endpoint(endpoint);
    let path = super::endpoints::host_file_for(&dir, generation.as_deref(), FILE_NAME);
    token_in(&path, super::resolve_token)
}

/// The token kept in `path`. A missing file is created holding `seed`'s; one that
/// exists is never replaced, because a running host may be using what it says.
fn token_in(path: &Path, seed: impl FnOnce() -> String) -> String {
    if let Some(token) = read(path) {
        return token;
    }
    let seed = seed();
    if let Err(e) = create_once(path, &seed) {
        log::warn!("[HOTSWAP] could not keep the host token in {} ({e}); using the shared one", path.display());
    }
    // Another instance may have created the file first: its token is the host's.
    read(path).unwrap_or(seed)
}

fn read(path: &Path) -> Option<String> {
    let token = std::fs::read_to_string(path).ok()?.trim().to_string();
    (!token.is_empty()).then_some(token)
}

/// Publish `token` at `path` complete or not at all, and only if nothing is there yet.
/// The directory is never created: it belongs to the host's installer.
fn create_once(path: &Path, token: &str) -> std::io::Result<()> {
    let staged = path.with_file_name(format!(".{FILE_NAME}.tmp-{}", uuid::Uuid::new_v4()));
    super::write_token_owner_only(&staged, token);
    // That write reports nothing, and a cut-off token must never be published.
    let result = if read(&staged).as_deref() == Some(token) {
        std::fs::hard_link(&staged, path)
    } else {
        Err(std::io::Error::other("the token could not be written"))
    };
    let _ = std::fs::remove_file(&staged);
    match result {
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_dirs::tempdir;
    use super::*;

    #[test]
    fn a_hosts_token_outlives_the_shared_one_it_was_made_from() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        assert_eq!(token_in(&path, || "first".into()), "first");
        assert_eq!(token_in(&path, || "replaced".into()), "first", "the shared token changed, the host's did not");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "no staging file is left behind");
    }

    #[test]
    fn every_racing_instance_ends_up_with_the_one_published_token() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        let start = std::sync::Barrier::new(8);
        let tokens: Vec<String> = std::thread::scope(|s| {
            let racers: Vec<_> = (0..8)
                .map(|n| {
                    let (path, start) = (&path, &start);
                    s.spawn(move || {
                        token_in(path, || {
                            // Everyone has seen the file missing before anyone creates it.
                            start.wait();
                            format!("token-{n}")
                        })
                    })
                })
                .collect();
            racers.into_iter().map(|r| r.join().unwrap()).collect()
        });
        let kept = std::fs::read_to_string(&path).unwrap();
        assert!(tokens.iter().all(|t| *t == kept), "{tokens:?} but the file says {kept}");
    }

    #[test]
    fn without_a_usable_file_the_shared_token_is_used() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("no-such-generation");
        assert_eq!(token_in(&missing.join(FILE_NAME), || "shared".into()), "shared");
        assert!(!missing.exists(), "the host's directory is not made here");

        let empty = dir.path().join(FILE_NAME);
        std::fs::write(&empty, "").unwrap();
        assert_eq!(token_in(&empty, || "shared".into()), "shared");
    }

    #[cfg(unix)]
    #[test]
    fn only_the_owner_can_read_the_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        token_in(&path, || "t".into());
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
