#![deny(unsafe_code)]

//! vst-proc — tmux/PTY/subprocess spawning behind a `PtyBackend` trait.
//!
//! This crate is the documented PTY/FFI boundary: it uses `#![deny(unsafe_code)]`
//! (not `forbid`) so a later part may add a documented, SAFETY-commented `unsafe`
//! block at the PTY syscall boundary. See daemon-rust-port arch doc Gotcha "vst-proc".
//!
//! Ports (part 02-process-pty, per `file-map.tsv`):
//! - `services/tmux.ts`            → [`tmux`] (`Tmux` command wrappers)
//! - `services/directPty.ts`       → [`pty`] (`PtyHandle`, `spawn_child`)
//! - `services/childStreams.ts`    → [`child_stdio`] (`classify_child_stdio_error`)
//! - `services/shell.ts`           → [`shell`] (`sq`)
//! - `services/resolveUseTmux.ts`  → [`resolve_use_tmux`]
//!
//! Public interface target (arch Entities & Modules row for `vst-proc`):
//! [`PtyHandle`], [`spawn_tmux`], [`spawn_child`], [`trait PtyBackend`].

pub mod child_stdio;
pub mod daemonize;
pub mod error;
pub mod flock;
pub mod path_lookup;
pub mod posix;
pub mod pty;
pub mod raw_fd_write;
pub mod resolve_use_tmux;
pub mod shell;
#[doc(hidden)]
pub mod test_support;
pub mod tmux;

pub use child_stdio::{classify_child_stdio_error, StdioErrorClass};
pub use daemonize::spawn_detached;
pub use error::{ProcError, TmuxError};
pub use flock::{try_lock_exclusive, try_lock_with_retry};
pub use posix::{effective_uid, free_bytes, kill_pid, pid_alive, raise_nofile_limit};
pub use pty::{
    spawn_child, spawn_child_subscribed, spawn_tmux, NativePtyBackend, PtyBackend, PtyHandle,
    SpawnChildOptions, TmuxSpawnOptions,
};
pub use raw_fd_write::write_borrowed_fd;
pub use resolve_use_tmux::resolve_use_tmux;
pub use shell::sq;
pub use tmux::{ListErrorClass, NewSessionOptions, PaneFlags, Tmux};
