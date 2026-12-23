//! Ending a host's terminals without its `Shutdown`.
//!
//! A host whose token was lost (see `host_token`) refuses `Shutdown` and would hold its
//! terminals as after a crash, so a quit would leave them running with no window. Closing
//! a session needs no token, and a host left with none ends itself when the app goes.

use super::PtyHostClient;
use crate::pty_manager::native_process_birth;
use std::time::Duration;

const LIST_BOUND: Duration = Duration::from_millis(1500);
/// The host kills in the background and does not wait for it when it exits, so the
/// connection has to stay open until the shells are gone.
const GONE_BOUND: Duration = Duration::from_secs(10);
const GONE_STEP: Duration = Duration::from_millis(50);

impl PtyHostClient {
    /// Close every session the host lists and wait for the shells to end. Nothing the
    /// host sends is used after this. False if the host did not answer or a shell is
    /// still running at the end of the bound.
    pub async fn end_every_session(&self) -> bool {
        let Some(sessions) = self.list_sessions_within(LIST_BOUND).await else { return false };
        let keys: Vec<String> = sessions.iter().map(|s| s.tab_id.clone()).collect();
        let binding = self.sessions.lock().unwrap().clone();
        if !binding.keys.close_all_and_disconnect(binding.channel, binding.epoch, &keys) {
            return false;
        }
        // Frames are handled in order: this answer shows the closes were, and were not still
        // queued here when the connection is closed.
        if !self.disarm().await {
            return false;
        }
        let running = || sessions.iter().any(|s| s.alive && s.pid != 0 && native_process_birth(s.pid).is_some());
        let deadline = tokio::time::Instant::now() + GONE_BOUND;
        while running() {
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(GONE_STEP).await;
        }
        true
    }
}
