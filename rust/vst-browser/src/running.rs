//! What listens on this machine's loopback, with the process, the agent session
//! and the working folder behind each port. macOS asks `lsof` and `ps`; other
//! systems read `/proc`.
//!
//! An environment holds secrets: only the `VST_SESSION` value leaves a parser,
//! and nothing else of an environment or a command line is kept or logged.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use html5ever::tendril::StrTendril;
use html5ever::tokenizer::states::RawKind;
use html5ever::tokenizer::{
    BufferQueue, CharacterTokens, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer,
    TokenizerOpts,
};
use http_body_util::BodyExt;
use tokio::net::TcpStream;
use tokio::time::Instant;

use crate::ports::get_once;

const SCAN_LIMIT: Duration = Duration::from_secs(3);
/// Kept back on Linux, so that a stopped walk still returns what it found.
const WRAP_UP: Duration = Duration::from_millis(500);
const TITLE_LIMIT: Duration = Duration::from_secs(1);
const TITLE_BODY_CAP: usize = 64 * 1024;
const TITLE_CHARS: usize = 200;
/// How far up the parents a session is looked for.
const PARENTS: usize = 32;

/// One listening port.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Running {
    pub port: u16,
    /// Short program name, when the process can be seen.
    pub process: Option<String>,
    /// `VST_SESSION` of the process or its nearest parent that has one. Not
    /// checked against any store.
    pub session_id: Option<String>,
    /// The process's working folder.
    pub cwd: Option<PathBuf>,
}

/// A listening socket as the system reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Listener {
    port: u16,
    v6: bool,
    pid: Option<u32>,
    process: Option<String>,
}

/// Every listening port, in order, one entry each. Stops after 3 s with what it
/// has.
pub async fn scan() -> Vec<Running> {
    let deadline = Instant::now() + SCAN_LIMIT;
    if cfg!(target_os = "macos") {
        return scan_macos(deadline).await;
    }
    let proc =
        tokio::task::spawn_blocking(move || scan_proc(Path::new("/proc"), deadline - WRAP_UP));
    match tokio::time::timeout_at(deadline, proc).await {
        Ok(Ok(found)) => found,
        _ => Vec::new(),
    }
}

/// One entry per port: a socket with a known process first, then IPv4 (where a
/// tunnel connects first).
fn one_per_port(mut listeners: Vec<Listener>) -> Vec<Listener> {
    listeners.sort_by_key(|l| (l.port, l.pid.is_none(), l.v6, l.pid));
    listeners.dedup_by_key(|l| l.port);
    listeners
}

/// `pid` and its parents, nearest first.
fn chain(pid: u32, parent: impl Fn(u32) -> Option<u32>) -> Vec<u32> {
    let mut chain = vec![pid];
    let mut next = parent(pid);
    while let Some(pid) = next.filter(|p| *p > 1 && !chain.contains(p)) {
        if chain.len() >= PARENTS {
            break;
        }
        chain.push(pid);
        next = parent(pid);
    }
    chain
}

/// A `VST_SESSION` value that can be a session id.
fn session_value(value: &str) -> Option<String> {
    let id = |b: u8| b.is_ascii_alphanumeric() || b == b'-' || b == b'_';
    (!value.is_empty() && value.len() <= 128 && value.bytes().all(id)).then(|| value.to_string())
}

// ── macOS ───────────────────────────────────────────────────────────────

/// A command's output; empty when it fails or runs past the deadline.
async fn output(deadline: Instant, program: &str, args: &[&str]) -> String {
    let run = tokio::process::Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    // `lsof` and `ps` exit 1 when some pid is gone, and still print the rest.
    match tokio::time::timeout_at(deadline, run).await {
        Ok(Ok(done)) => String::from_utf8_lossy(&done.stdout).into_owned(),
        _ => String::new(),
    }
}

fn pid_list<'a>(pids: impl IntoIterator<Item = &'a u32>) -> String {
    let pids: Vec<String> = pids.into_iter().map(u32::to_string).collect();
    pids.join(",")
}

async fn scan_macos(deadline: Instant) -> Vec<Running> {
    const LSOF: &str = "/usr/sbin/lsof";
    const PS: &str = "/bin/ps";
    // `+c0`: whole program names, not the first nine letters.
    let args = ["+c0", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"];
    let listeners = one_per_port(parse_lsof_listen(&output(deadline, LSOF, &args).await));
    let listening: BTreeSet<u32> = listeners.iter().filter_map(|l| l.pid).collect();
    if listening.is_empty() {
        return Vec::new();
    }
    let parents = parse_ps_parents(&output(deadline, PS, &["-axo", "pid=,ppid="]).await);
    let chains: HashMap<u32, Vec<u32>> = listening
        .iter()
        .map(|pid| (*pid, chain(*pid, |p| parents.get(&p).copied())))
        .collect();
    let wanted: BTreeSet<u32> = chains.values().flatten().copied().collect();
    let (wanted, listening) = (pid_list(&wanted), pid_list(&listening));
    let env_args = ["eww", "-o", "pid=,command=", "-p", &wanted];
    let cwd_args = ["-a", "-d", "cwd", "-Fn", "-p", &listening];
    let (sessions, cwds) = tokio::join!(
        async { parse_ps_sessions(&output(deadline, PS, &env_args).await) },
        async { parse_lsof_cwds(&output(deadline, LSOF, &cwd_args).await) },
    );
    listeners
        .into_iter()
        .map(|l| {
            let mut chain = l.pid.and_then(|pid| chains.get(&pid)).into_iter().flatten();
            Running {
                port: l.port,
                process: l.process,
                session_id: chain.find_map(|pid| sessions.get(pid).cloned()),
                cwd: l.pid.and_then(|pid| cwds.get(&pid).cloned()),
            }
        })
        .collect()
}

/// `lsof -Fpcn`: `p<pid>`, `c<name>`, then `n<address>:<port>` per socket.
fn parse_lsof_listen(text: &str) -> Vec<Listener> {
    let mut listeners = Vec::new();
    let (mut pid, mut process) = (None, None);
    for line in text.lines() {
        let mut rest = line.chars();
        match (rest.next(), rest.as_str()) {
            (Some('p'), value) => (pid, process) = (value.parse().ok(), None),
            (Some('c'), value) => process = Some(value.replace("\\x20", " ")),
            (Some('n'), value) => {
                let Some((host, port)) = value.rsplit_once(':') else {
                    continue;
                };
                let local = matches!(host, "*" | "0.0.0.0" | "[::]" | "[::1]")
                    || host.starts_with("127.")
                    || host.starts_with("[::ffff:127.");
                if let (true, Ok(port)) = (local, port.parse()) {
                    listeners.push(Listener {
                        port,
                        v6: host.starts_with('['),
                        pid,
                        process: process.clone(),
                    });
                }
            }
            _ => {}
        }
    }
    listeners
}

/// `lsof -d cwd -Fn`: `p<pid>`, then `n<folder>`.
fn parse_lsof_cwds(text: &str) -> HashMap<u32, PathBuf> {
    let mut cwds = HashMap::new();
    let mut pid = None;
    for line in text.lines() {
        if let Some(value) = line.strip_prefix('p') {
            pid = value.parse::<u32>().ok();
        } else if let (Some(pid), Some(path)) = (pid, line.strip_prefix('n')) {
            cwds.insert(pid, PathBuf::from(path));
        }
    }
    cwds
}

/// `ps -o pid=,ppid=`.
fn parse_ps_parents(text: &str) -> HashMap<u32, u32> {
    text.lines()
        .filter_map(|line| {
            let mut words = line.split_ascii_whitespace();
            Some((words.next()?.parse().ok()?, words.next()?.parse().ok()?))
        })
        .collect()
}

/// `ps eww -o pid=,command=`: the environment follows the arguments, so the
/// last `VST_SESSION=` is the environment's.
fn parse_ps_sessions(text: &str) -> HashMap<u32, String> {
    text.lines()
        .filter_map(|line| {
            let mut words = line.split_ascii_whitespace();
            let pid = words.next()?.parse().ok()?;
            let value = words.rev().find_map(|w| w.strip_prefix("VST_SESSION="))?;
            Some((pid, session_value(value)?))
        })
        .collect()
}

// ── `/proc` ─────────────────────────────────────────────────────────────

/// The listening sockets with the process that holds each. Blocking; stops
/// looking for processes at the deadline.
fn proc_listeners(root: &Path, deadline: Instant) -> Vec<Listener> {
    let mut sockets = HashMap::new();
    for table in ["net/tcp", "net/tcp6"] {
        let text = std::fs::read_to_string(root.join(table)).unwrap_or_default();
        sockets.extend(parse_proc_net(&text));
    }
    let mut listeners = Vec::new();
    let mut held = BTreeSet::new();
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        if Instant::now() >= deadline {
            break;
        }
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|n| n.parse::<u32>().ok()) else {
            continue;
        };
        // Another user's table cannot be read: its ports stay without a process.
        let Ok(fds) = std::fs::read_dir(entry.path().join("fd")) else {
            continue;
        };
        for fd in fds.flatten() {
            let Ok(link) = std::fs::read_link(fd.path()) else {
                continue;
            };
            let inode = link.to_str().and_then(parse_socket_link);
            if let Some((inode, &(port, v6))) = inode.and_then(|i| Some((i, sockets.get(&i)?))) {
                held.insert(inode);
                listeners.push(Listener {
                    port,
                    v6,
                    pid: Some(pid),
                    process: None,
                });
            }
        }
    }
    let unheld = sockets.iter().filter(|(inode, _)| !held.contains(*inode));
    listeners.extend(unheld.map(|(_, &(port, v6))| Listener {
        port,
        v6,
        pid: None,
        process: None,
    }));
    listeners
}

/// Blocking. `root` is `/proc`.
fn scan_proc(root: &Path, deadline: Instant) -> Vec<Running> {
    let stat = |pid: u32| {
        let text = std::fs::read_to_string(root.join(format!("{pid}/stat"))).ok()?;
        parse_proc_stat(&text)
    };
    let mut sessions: BTreeMap<u32, Option<String>> = BTreeMap::new();
    one_per_port(proc_listeners(root, deadline))
        .into_iter()
        .map(|l| {
            // Past the deadline a port is still listed, without its session.
            let pid = l.pid.filter(|_| Instant::now() < deadline);
            let family = pid.map(|pid| chain_of(pid, &stat)).unwrap_or_default();
            let session_id = family.iter().find_map(|&pid| {
                let session = sessions.entry(pid).or_insert_with(|| {
                    let env = std::fs::read(root.join(format!("{pid}/environ"))).ok()?;
                    parse_environ(&env)
                });
                session.clone()
            });
            Running {
                port: l.port,
                process: l.pid.and_then(stat).map(|(name, _)| name),
                session_id,
                cwd: l
                    .pid
                    .and_then(|pid| std::fs::read_link(root.join(format!("{pid}/cwd"))).ok()),
            }
        })
        .collect()
}

fn chain_of(pid: u32, stat: &impl Fn(u32) -> Option<(String, u32)>) -> Vec<u32> {
    chain(pid, |p| stat(p).map(|(_, parent)| parent))
}

/// `/proc/net/tcp{,6}`: inode → (port, is IPv6) of the listening sockets on
/// loopback or any address. Addresses are hex, in little-endian words.
fn parse_proc_net(text: &str) -> HashMap<u64, (u16, bool)> {
    text.lines()
        .filter_map(|line| {
            let words: Vec<&str> = line.split_ascii_whitespace().collect();
            let (address, port) = words.get(1)?.split_once(':')?;
            // 0A is LISTEN.
            if *words.get(3)? != "0A" {
                return None;
            }
            let v6 = address.len() == 32;
            let any = address.bytes().all(|b| b == b'0');
            let loopback = match address.len() {
                8 => address.ends_with("7F"),
                32 => {
                    address == "00000000000000000000000001000000"
                        || (address.starts_with("0000000000000000FFFF0000")
                            && address.ends_with("7F"))
                }
                _ => false,
            };
            if !(any || loopback) {
                return None;
            }
            let port = u16::from_str_radix(port, 16).ok()?;
            Some((words.get(9)?.parse().ok()?, (port, v6)))
        })
        .collect()
}

/// The inode of a `/proc/<pid>/fd` link to a socket.
fn parse_socket_link(link: &str) -> Option<u64> {
    link.strip_prefix("socket:[")?
        .strip_suffix(']')?
        .parse()
        .ok()
}

/// `/proc/<pid>/stat`: the name and the parent. The name is in brackets and may
/// hold spaces and brackets itself.
fn parse_proc_stat(text: &str) -> Option<(String, u32)> {
    let (head, tail) = text.rsplit_once(')')?;
    let name = head.split_once('(')?.1.to_string();
    let parent = tail.split_ascii_whitespace().nth(1)?.parse().ok()?;
    Some((name, parent))
}

/// `VST_SESSION` of a `/proc/<pid>/environ`.
fn parse_environ(env: &[u8]) -> Option<String> {
    let value = env
        .split(|b| *b == 0)
        .find_map(|entry| entry.strip_prefix(b"VST_SESSION="))?;
    session_value(std::str::from_utf8(value).ok()?)
}

// ── Page titles ─────────────────────────────────────────────────────────

/// The `<title>` of `GET /`, from at most 64 KiB and within 1 s.
pub async fn page_title(server: TcpStream) -> Option<String> {
    let page = get_once(server, "/", |response| async {
        if response.status().is_redirection() {
            return None;
        }
        let mut body = response.into_body();
        let mut page = Vec::new();
        while page.len() < TITLE_BODY_CAP {
            let Some(Ok(frame)) = body.frame().await else {
                break;
            };
            if let Some(data) = frame.data_ref() {
                page.extend_from_slice(data);
            }
        }
        page.truncate(TITLE_BODY_CAP);
        Some(page)
    });
    let page = tokio::time::timeout(TITLE_LIMIT, page).await.ok()??;
    title_of(&String::from_utf8_lossy(&page))
}

/// Collects the first `<title>`'s text.
#[derive(Default)]
struct TitleSink {
    inside: Cell<bool>,
    done: Cell<bool>,
    title: RefCell<String>,
}

impl TokenSink for TitleSink {
    type Handle = ();

    fn process_token(&self, token: Token, _: u64) -> TokenSinkResult<()> {
        match token {
            CharacterTokens(text) if self.inside.get() => self.title.borrow_mut().push_str(&text),
            Token::TagToken(tag) => {
                let start = tag.kind == TagKind::StartTag;
                match tag.name.as_ref() {
                    "title" if start && !self.done.get() => {
                        self.inside.set(true);
                        return TokenSinkResult::RawData(RawKind::Rcdata);
                    }
                    "title" if !start && self.inside.replace(false) => self.done.set(true),
                    // A `<title>` written inside these is not the page's.
                    "script" if start => return TokenSinkResult::RawData(RawKind::ScriptData),
                    "style" if start => return TokenSinkResult::RawData(RawKind::Rawtext),
                    _ => {}
                }
            }
            _ => {}
        }
        TokenSinkResult::Continue
    }
}

/// Entities decoded, white space collapsed, at most 200 characters.
fn title_of(page: &str) -> Option<String> {
    let tokenizer = Tokenizer::new(TitleSink::default(), TokenizerOpts::default());
    let input = BufferQueue::default();
    input.push_back(StrTendril::from(page));
    let _ = tokenizer.feed(&input);
    tokenizer.end();
    let text = tokenizer.sink.title.take();
    let words: Vec<&str> = text.split_whitespace().collect();
    let title: String = words.join(" ").chars().take(TITLE_CHARS).collect();
    (!title.is_empty()).then_some(title)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listener(port: u16, v6: bool, pid: u32, process: &str) -> Listener {
        Listener {
            port,
            v6,
            pid: Some(pid),
            process: Some(process.into()),
        }
    }

    #[test]
    fn running_ports_from_lsof_and_ps() {
        let text = "p10\ncnode\nf23\nn[::1]:5173\nf24\nn127.0.0.1:5173\n\
            p11\ncGoogle\\x20Chrome\nf3\nn*:9222\nf4\nn100.65.1.2:8765\nf5\nn[fe80::1]:80\n";
        assert_eq!(
            one_per_port(parse_lsof_listen(text)),
            [
                listener(5173, false, 10, "node"),
                listener(9222, false, 11, "Google Chrome"),
            ]
        );
        let cwds = parse_lsof_cwds("p10\nfcwd\nn/w/a b\np11\nfcwd\nn/\n");
        assert_eq!(cwds[&10], PathBuf::from("/w/a b"));

        let parents = parse_ps_parents("    1     0\n   10     7\n    7     1\n");
        assert_eq!(chain(10, |p| parents.get(&p).copied()), [10, 7]);
        let sessions = parse_ps_sessions(
            "   10 node vite\n    7 sh -c VST_SESSION=arg x HOME=/h VST_SESSION=vs-1-a KEY=s\n\
             \x20   8 env VST_SESSION=$(secret)\n",
        );
        assert_eq!(sessions, HashMap::from([(7, "vs-1-a".to_string())]));
    }

    #[test]
    fn running_ports_from_proc() {
        let tcp = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
           0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1\n\
           1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222 1\n\
           2: 0A01A8C0:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 333 1\n\
           3: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 444 1\n";
        assert_eq!(
            parse_proc_net(tcp),
            HashMap::from([(111, (5173, false)), (222, (3000, false))])
        );
        let tcp6 = "   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 555 1\n\
           1: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 0:0 0:0 0 0 0 666 1\n";
        assert_eq!(
            parse_proc_net(tcp6),
            HashMap::from([(555, (8080, true)), (666, (80, true))])
        );
        assert_eq!(parse_socket_link("socket:[111]"), Some(111));
        assert_eq!(parse_socket_link("/dev/null"), None);
        let stat = "42 (next (server)) S 7 42 42 0 -1";
        assert_eq!(parse_proc_stat(stat), Some(("next (server)".into(), 7)));
        let env = b"KEY=secret\0VST_SESSION=vs-1-a\0HOME=/h\0";
        assert_eq!(parse_environ(env).as_deref(), Some("vs-1-a"));
        assert_eq!(parse_environ(b"X_VST_SESSION=a\0"), None);
    }

    #[test]
    fn running_ports_page_title() {
        let page = "<script>'<title>no</title>'</script><TITLE>\n Tom &amp; Jerry&#39;s\n <b> </TITLE><title>2</title>";
        assert_eq!(title_of(page).as_deref(), Some("Tom & Jerry's <b>"));
        assert_eq!(title_of("<p>none"), None);
    }
}
