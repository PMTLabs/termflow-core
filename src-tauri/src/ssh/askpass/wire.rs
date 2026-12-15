//! Local SSH askpass wire constants. One request per connection: token, prompt
//! length (u32 LE), prompt. Response: length (u32 LE; zero means denied), answer.
//! The client acknowledges a nonempty answer before the server closes the pipe.
pub const ENDPOINT: &str = "TERMFLOW_SSH_ASKPASS_ENDPOINT";
pub const TOKEN: &str = "TERMFLOW_SSH_ASKPASS_TOKEN";
pub const TOKEN_LEN: usize = 32;
pub const MAX_PROMPT: usize = 4096;
pub const MAX_ANSWER: usize = 4096;
pub const IO_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);
