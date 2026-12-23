//! Which hosts keep their terminals when the app goes away without arming them.
//!
//! A host that will not acknowledge an arm (its token was lost, see `host_token`) still
//! treats a disconnect without `Shutdown` as a crash and holds its live sessions for
//! `LOCAL_HOLD_ACTIVE_SECS`, the window an offload arms. It says nothing about why it did
//! not acknowledge, though, and the other reason is that it cannot outlive the app: that
//! host ends its sessions on the same disconnect. So the promise in its record counts
//! only for a host that has already outlived an app, one this process did not start.

use super::{advertised_retention, HostConnectionOrigin, HostRetention};
use std::collections::HashSet;
use std::sync::Mutex;
use termflow_pty_protocol::{HostRecord, CAP_SHUTDOWN_CONTROL, LOCAL_HOLD_ACTIVE_SECS};

/// Every host process this app started. A later connection to one of them is an adoption
/// too (after a dropped pipe), but it proves nothing about outliving an app.
static STARTED_HERE: Mutex<Option<HashSet<u32>>> = Mutex::new(None);

pub(super) fn note_started_here(pid: u32) {
    STARTED_HERE.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashSet::new).insert(pid);
}

fn started_here(pid: u32) -> bool {
    STARTED_HERE.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|pids| pids.contains(&pid))
}

/// Whether the host serving this connection will hold its terminals if the app exits
/// without arming it. `record` is the one the connection was made from.
pub fn connection_holds_unarmed(
    origin: HostConnectionOrigin,
    record: Option<&HostRecord>,
    server_pid: Option<u32>,
) -> bool {
    holds_unarmed(origin, record, server_pid, started_here)
}

fn holds_unarmed(
    origin: HostConnectionOrigin,
    record: Option<&HostRecord>,
    server_pid: Option<u32>,
    started_here: impl Fn(u32) -> bool,
) -> bool {
    let Some(record) = record.filter(|r| server_pid == Some(r.pid)) else {
        return false;
    };
    origin == HostConnectionOrigin::Adopted
        && !started_here(record.pid)
        && record.capabilities & CAP_SHUTDOWN_CONTROL != 0
        && matches!(advertised_retention(record), HostRetention::Bounded { active_secs } if active_secs >= LOCAL_HOLD_ACTIVE_SECS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use termflow_pty_protocol::{LifecycleContract, RetentionPolicy, CAP_LIFECYCLE_CONTRACT};

    const PID: u32 = 500;

    fn record() -> HostRecord {
        HostRecord {
            format: 1,
            instance_id: 7,
            pid: PID,
            proto_min: 1,
            proto_max: 1,
            endpoint: "ep".into(),
            capabilities: CAP_SHUTDOWN_CONTROL | CAP_LIFECYCLE_CONTRACT,
            lifecycle: Some(LifecycleContract {
                version: 1,
                retention: RetentionPolicy::Bounded { active_secs: LOCAL_HOLD_ACTIVE_SECS },
            }),
            build_id: None,
        }
    }

    fn adopted(record: Option<HostRecord>, server_pid: Option<u32>) -> bool {
        holds_unarmed(HostConnectionOrigin::Adopted, record.as_ref(), server_pid, |_| false)
    }

    #[test]
    fn a_host_that_outlived_an_app_and_promises_the_window_holds() {
        assert!(adopted(Some(record()), Some(PID)));
    }

    #[test]
    fn each_missing_piece_of_evidence_is_a_no() {
        assert!(!adopted(None, Some(PID)), "no record");
        assert!(!adopted(Some(record()), Some(PID + 1)), "another process's record");
        assert!(!adopted(Some(record()), None), "unknown server");
        assert!(!adopted(Some(HostRecord { capabilities: CAP_LIFECYCLE_CONTRACT, ..record() }), Some(PID)),
            "a host without Shutdown reads every disconnect as a quit");
        assert!(!adopted(Some(HostRecord { capabilities: CAP_SHUTDOWN_CONTROL, ..record() }), Some(PID)),
            "the lifecycle contract is not advertised");
        assert!(!adopted(Some(HostRecord { lifecycle: None, ..record() }), Some(PID)), "no lifecycle");
        let short = LifecycleContract {
            version: 1,
            retention: RetentionPolicy::Bounded { active_secs: LOCAL_HOLD_ACTIVE_SECS - 1 },
        };
        assert!(!adopted(Some(HostRecord { lifecycle: Some(short), ..record() }), Some(PID)), "a shorter window than an offload's");
    }

    #[test]
    fn a_host_this_process_started_has_not_outlived_an_app() {
        let r = record();
        assert!(!holds_unarmed(HostConnectionOrigin::SpawnedHere, Some(&r), Some(PID), |_| false));
        assert!(!holds_unarmed(HostConnectionOrigin::Adopted, Some(&r), Some(PID), |pid| pid == PID), "re-adopted after a dropped pipe");
    }

    #[test]
    fn started_pids_are_remembered() {
        // Above any pid the OS hands out, so no other test's host can have it.
        let pid = u32::MAX - 7;
        assert!(!started_here(pid));
        note_started_here(pid);
        assert!(started_here(pid));
    }
}
