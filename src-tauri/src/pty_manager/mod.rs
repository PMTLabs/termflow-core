mod cwd;
#[path = "cwd/osc7.rs"]
pub(crate) mod osc7;
mod procinfo;
pub(crate) use procinfo::native_process_birth;
mod profiles;
pub(crate) mod ps_hook_file;
mod spawn;
mod local_process;
mod spawn_spec;
pub mod ssh_helpers;
pub(crate) mod ssh_shell;
pub mod input_gate;

pub(crate) use cwd::exit_cwd_for;
pub use cwd::{get_process_cwd, get_process_cwd_with, parse_osc_cwd};
pub use procinfo::{
    command_line_for, detect_agent, foreground_command_lines, get_foreground_agent,
    get_foreground_agent_with_exe, get_foreground_process_info, session_at_bare_prompt,
};
pub use profiles::{
    add_custom_profile, delete_custom_profile, get_available_shells, get_profile,
    load_custom_profiles, save_custom_profiles, update_custom_profile, ProfilesConfig,
    ShellProfile,
};
pub use spawn::{ensure_bundled_conpty, spawn_terminal};
pub use local_process::{kill_process_tree, LocalProcess};
pub use spawn_spec::{
    build_spawn_spec, shell_emits_prompt_osc, FOREIGN_TERMINAL_ENV, HOST_CONTROL_ENV,
};
