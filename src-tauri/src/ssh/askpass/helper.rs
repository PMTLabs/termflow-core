//! Early OpenSSH helper mode. stdout belongs to ssh, never to the console.
use super::wire;
use std::io::{self, Write};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::{Zeroize, Zeroizing};

/// The only entry called before updater, PTY or GUI initialization.
pub fn askpass_exit_code() -> Option<i32> {
    std::env::var_os(wire::ENDPOINT)?;
    // Never write an answer to a terminal. Keep a duplicate of ssh's pipe on
    // Windows: attaching to the parent console may replace standard handles.
    let Ok(out) = answer_writer() else {
        return Some(1);
    };
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build()
    else {
        return Some(1);
    };
    Some(runtime.block_on(run(out)))
}

async fn run(mut out: impl Write) -> i32 {
    let Some(prompt) = std::env::args_os().nth(1) else {
        return 1;
    };
    let prompt = prompt.to_string_lossy();
    let answer = tokio::time::timeout(wire::IO_TIMEOUT, request(&prompt))
        .await
        .ok()
        .flatten();
    let answer = match answer.map_or_else(|| console::prompt(&prompt), Ok) {
        Ok(answer) => answer,
        Err(error) => {
            if error.kind() != io::ErrorKind::Interrupted {
                eprintln!("TermFlow could not read from the SSH console: {error}");
            }
            return 1;
        }
    };
    if out
        .write_all(&answer)
        .and_then(|()| out.write_all(b"\n"))
        .and_then(|()| out.flush())
        .is_ok()
    {
        0
    } else {
        1
    }
}

#[cfg(unix)]
fn answer_writer() -> io::Result<impl Write> {
    use std::os::fd::FromRawFd;
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    if unsafe { libc::fstat(libc::STDOUT_FILENO, stat.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { stat.assume_init() }.st_mode & libc::S_IFMT != libc::S_IFIFO {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let fd = unsafe { libc::fcntl(libc::STDOUT_FILENO, libc::F_DUPFD_CLOEXEC, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

#[cfg(windows)]
fn answer_writer() -> io::Result<impl Write> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::{
        Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS},
        Storage::FileSystem::{GetFileType, FILE_TYPE_PIPE},
        System::{
            Console::{GetStdHandle, STD_OUTPUT_HANDLE},
            Threading::GetCurrentProcess,
        },
    };
    unsafe {
        let inherited = GetStdHandle(STD_OUTPUT_HANDLE);
        if GetFileType(inherited) != FILE_TYPE_PIPE {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let process = GetCurrentProcess();
        let mut copy = std::ptr::null_mut();
        if DuplicateHandle(
            process,
            inherited,
            process,
            &mut copy,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(std::fs::File::from_raw_handle(copy))
    }
}

async fn request(prompt: &str) -> Option<Zeroizing<Vec<u8>>> {
    let token = std::env::var(wire::TOKEN).ok()?;
    let endpoint = std::env::var(wire::ENDPOINT).ok()?;
    if token.len() != wire::TOKEN_LEN || prompt.len() > wire::MAX_PROMPT {
        return None;
    }
    let mut stream = connect(&endpoint).await.ok()?;
    exchange(&mut stream, &token, prompt).await.ok()
}

async fn exchange(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    token: &str,
    prompt: &str,
) -> io::Result<Zeroizing<Vec<u8>>> {
    stream.write_all(token.as_bytes()).await?;
    stream.write_u32_le(prompt.len() as u32).await?;
    stream.write_all(prompt.as_bytes()).await?;
    let len = stream.read_u32_le().await? as usize;
    if !(1..=wire::MAX_ANSWER).contains(&len) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut answer = Zeroizing::new(vec![0; len]);
    stream.read_exact(&mut answer).await?;
    stream.write_u8(1).await?;
    Ok(answer)
}

#[cfg(unix)]
async fn connect(endpoint: &str) -> io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(endpoint).await
}

#[cfg(windows)]
async fn connect(endpoint: &str) -> io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    if !endpoint.starts_with(r"\\.\pipe\termflow-ssh-askpass.") {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    loop {
        match ClientOptions::new().open(endpoint) {
            Err(e)
                if e.raw_os_error()
                    == Some(windows_sys::Win32::Foundation::ERROR_PIPE_BUSY as i32) =>
            {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            result => return result,
        }
    }
}

fn safe_prompt(prompt: &str) -> String {
    prompt
        .chars()
        .filter(|c| !c.is_control())
        .take(wire::MAX_PROMPT)
        .collect()
}

#[cfg(unix)]
mod console {
    use super::*;
    use std::{fs::OpenOptions, io::Read, os::fd::AsRawFd};
    struct Restore(libc::c_int, libc::termios);
    impl Drop for Restore {
        fn drop(&mut self) {
            unsafe {
                libc::tcsetattr(self.0, libc::TCSANOW, &self.1);
            }
        }
    }
    pub(super) fn prompt(text: &str) -> io::Result<Zeroizing<Vec<u8>>> {
        let mut tty = OpenOptions::new().read(true).write(true).open("/dev/tty")?;
        let fd = tty.as_raw_fd();
        let mut old = std::mem::MaybeUninit::uninit();
        if unsafe { libc::tcgetattr(fd, old.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let old = unsafe { old.assume_init() };
        let mut raw = old;
        raw.c_lflag &= !(libc::ECHO | libc::ECHONL | libc::ICANON | libc::ISIG | libc::IEXTEN);
        raw.c_cc[libc::VMIN] = 1;
        raw.c_cc[libc::VTIME] = 0;
        if unsafe { libc::tcsetattr(fd, libc::TCSANOW, &raw) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let restore = Restore(fd, old);
        tty.write_all(safe_prompt(text).as_bytes())?;
        let answer = (|| {
            let mut answer = Zeroizing::new(Vec::<u8>::with_capacity(wire::MAX_ANSWER));
            let mut byte = Zeroizing::new([0u8]);
            loop {
                tty.read_exact(&mut *byte)?;
                match byte[0] {
                    b'\r' | b'\n' => return Ok(answer),
                    3 | 4 => return Err(io::ErrorKind::Interrupted.into()),
                    8 | 127 if !answer.is_empty() => loop {
                        let i = answer.len() - 1;
                        let continuation = answer[i] & 0xc0 == 0x80;
                        answer[i].zeroize();
                        answer.truncate(i);
                        if !continuation || answer.is_empty() {
                            break;
                        }
                    },
                    // Backspace on an empty answer must not become a hidden DEL.
                    32..=126 | 128..=255 if answer.len() < wire::MAX_ANSWER => answer.push(byte[0]),
                    _ => {}
                }
            }
        })();
        drop(restore);
        let _ = tty.write_all(b"\n");
        answer
    }
}

#[cfg(windows)]
mod console {
    use super::*;
    use std::{fs::OpenOptions, os::windows::io::AsRawHandle};
    use windows_sys::Win32::{Foundation::HANDLE, System::Console::*};
    struct Restore(HANDLE, u32);
    impl Drop for Restore {
        fn drop(&mut self) {
            unsafe {
                SetConsoleMode(self.0, self.1);
            }
        }
    }
    fn display(out: HANDLE, text: &str) -> io::Result<()> {
        let wide = text.encode_utf16().collect::<Vec<_>>();
        let mut written = 0;
        if unsafe {
            WriteConsoleW(
                out,
                wide.as_ptr().cast(),
                wide.len() as u32,
                &mut written,
                std::ptr::null(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    pub(super) fn prompt(text: &str) -> io::Result<Zeroizing<Vec<u8>>> {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        // Win32 OpenSSH may create a hidden console for askpass. Use ssh's
        // console, never an arbitrary inherited or newly allocated one.
        // This also covers the (initially unattached) GUI-subsystem build.
        unsafe {
            FreeConsole();
        }
        if unsafe { AttachConsole(ATTACH_PARENT_PROCESS) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let input = OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open("CONIN$")?;
        let output = OpenOptions::new()
            .write(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open("CONOUT$")?;
        let (input, output) = (input.as_raw_handle(), output.as_raw_handle());
        let mut old = 0;
        if unsafe { GetConsoleMode(input, &mut old) } == 0
            || unsafe {
                SetConsoleMode(
                    input,
                    old & !(ENABLE_ECHO_INPUT | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT),
                )
            } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let restore = Restore(input, old);
        display(output, &safe_prompt(text))?;
        let answer = (|| {
            let mut wide = Zeroizing::new(Vec::with_capacity(wire::MAX_ANSWER));
            let mut unit = Zeroizing::new(0u16);
            loop {
                let mut read = 0;
                if unsafe {
                    ReadConsoleW(
                        input,
                        (&mut *unit as *mut u16).cast(),
                        1,
                        &mut read,
                        std::ptr::null(),
                    )
                } == 0
                    || read != 1
                {
                    return Err(io::Error::last_os_error());
                }
                match *unit {
                    10 | 13 => {
                        let text =
                            String::from_utf16(&wide).map_err(|_| io::ErrorKind::InvalidData)?;
                        return Ok(Zeroizing::new(text.into_bytes()));
                    }
                    3 | 4 | 26 => return Err(io::ErrorKind::Interrupted.into()),
                    8 | 127 if !wide.is_empty() => {
                        let i = wide.len() - 1;
                        let pair = (0xdc00..=0xdfff).contains(&wide[i]) && i > 0;
                        wide[i].zeroize();
                        if pair {
                            wide[i - 1].zeroize();
                        }
                        wide.truncate(i - usize::from(pair));
                    }
                    32..=126 | 128..=65535 if wide.len() < wire::MAX_ANSWER => wide.push(*unit),
                    _ => {}
                }
            }
        })();
        drop(restore);
        let _ = display(output, "\r\n");
        answer
    }
}
