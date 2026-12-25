//! omp's fork: a side `omp --mode rpc` process resumes the source chat and
//! writes a copy (`fork`) or a branch that stops before a user message
//! (`branch`). The new file lands in the source's store and is moved to the
//! target session's, where `omp acp` looks for it.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use vst_types::ChatIds;

use super::{
    chat_ids, first_removed_entry, program_args, with_args, ForkError, ForkPoint, ForkRequest,
};

const TIMEOUT: Duration = Duration::from_secs(60);
const EXIT_TIMEOUT: Duration = Duration::from_secs(5);

pub async fn fork(req: ForkRequest) -> Result<ChatIds, ForkError> {
    let source = req.source_id()?;
    let mut rpc = Rpc::start(&req, source)?;
    let copied = tokio::time::timeout(TIMEOUT, copy(&mut rpc, &req.point)).await;
    let (id, file) = copied.map_err(|_| {
        tracing::warn!(session_id = %req.source_session_id, command = %rpc.pending, "omp fork timed out");
        ForkError::Failed(format!("omp {}: no answer in {TIMEOUT:?}", rpc.pending))
    })??;
    if id == source {
        return Err(ForkError::Failed(
            "omp did not start a new chat".to_string(),
        ));
    }
    // The file is moved only once nothing can write to it.
    rpc.stop().await;
    let dir = crate::omp::session_dir(&req.cwd, &req.target_session_id);
    move_into(&file, &dir)
        .await
        .map_err(|e| ForkError::Failed(format!("omp: cannot move the forked chat: {e}")))?;
    Ok(chat_ids(&id))
}

/// Make the copy and return the new chat's id and file.
async fn copy(rpc: &mut Rpc, point: &ForkPoint) -> Result<(String, PathBuf), ForkError> {
    let command = match point {
        ForkPoint::Whole => json!({ "type": "fork" }),
        ForkPoint::AfterTurn {
            kept_user_texts,
            removed_user_text,
            ..
        } => {
            let data = rpc.call(json!({ "type": "get_branch_messages" })).await?;
            let entry = branch_entry(&data, kept_user_texts, removed_user_text)?;
            json!({ "type": "branch", "entryId": entry })
        }
    };
    if rpc.call(command).await?["cancelled"] == true {
        return Err(ForkError::Failed("omp cancelled the fork".to_string()));
    }
    let state = rpc.call(json!({ "type": "get_state" })).await?;
    match (state["sessionId"].as_str(), state["sessionFile"].as_str()) {
        (Some(id), Some(file)) => Ok((id.to_string(), PathBuf::from(file))),
        _ => Err(ForkError::Failed("omp reported no new chat".to_string())),
    }
}

/// The `entryId` of the first removed message in a `get_branch_messages` reply.
/// Branching at it keeps everything before it.
fn branch_entry<'a>(
    data: &'a Value,
    kept_user_texts: &[String],
    removed_user_text: &str,
) -> Result<&'a str, ForkError> {
    let messages = data["messages"]
        .as_array()
        .ok_or(ForkError::PointNotFound)?;
    let texts: Vec<&str> = messages
        .iter()
        .map(|m| m["text"].as_str().unwrap_or_default())
        .collect();
    first_removed_entry(&texts, kept_user_texts, removed_user_text)
        .and_then(|index| messages[index]["entryId"].as_str())
        .ok_or(ForkError::PointNotFound)
}

async fn move_into(file: &Path, dir: &Path) -> std::io::Result<()> {
    let Some(name) = file.file_name() else {
        return Err(std::io::ErrorKind::InvalidInput.into());
    };
    if file.parent() == Some(dir) {
        return Ok(());
    }
    tokio::fs::create_dir_all(dir).await?;
    let target = dir.join(name);
    if tokio::fs::rename(file, &target).await.is_err() {
        // Another filesystem.
        tokio::fs::copy(file, &target).await?;
        tokio::fs::remove_file(file).await?;
    }
    Ok(())
}

/// A running `omp --mode rpc`. Dropping it kills the process.
struct Rpc {
    child: Child,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
    requests: u32,
    /// The command last sent, named when the time limit runs out.
    pending: String,
}

impl Rpc {
    /// The source's ACP launch in RPC mode: same store, model and config.
    fn start(req: &ForkRequest, source: &str) -> Result<Self, ForkError> {
        let launch = &req.launch;
        let mut args = vec!["--mode".to_string(), "rpc".to_string()];
        // Without the leading `acp` subcommand.
        args.extend(program_args(launch).iter().skip(1).cloned());
        args.extend(["--resume".to_string(), source.to_string()]);
        let mut child = Command::new(&launch.command)
            .args(with_args(launch, args))
            .current_dir(&launch.cwd)
            .envs(&launch.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| ForkError::Failed(format!("omp: {e}")))?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            return Err(ForkError::Failed("omp: no pipes".to_string()));
        };
        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout).lines(),
            requests: 0,
            pending: String::new(),
        })
    }

    /// Send one command and return its `data`, skipping events.
    async fn call(&mut self, mut command: Value) -> Result<Value, ForkError> {
        self.requests += 1;
        let id = self.requests.to_string();
        command["id"] = id.clone().into();
        let name = command["type"].as_str().unwrap_or_default().to_string();
        self.pending.clone_from(&name);
        let failed = |why: &str| ForkError::Failed(format!("omp {name}: {why}"));
        self.stdin
            .write_all(format!("{command}\n").as_bytes())
            .await
            .map_err(|_| failed("the process is gone"))?;
        while let Ok(Some(line)) = self.stdout.next_line().await {
            let Ok(mut reply) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if reply["type"] != "response" || reply["id"] != id.as_str() {
                continue;
            }
            // The error text can quote chat text, so it is not passed on.
            if reply["success"] != true {
                return Err(failed("refused"));
            }
            return Ok(reply["data"].take());
        }
        Err(failed("the process ended without an answer"))
    }

    /// Close stdin and wait for the exit, killing a process that stays.
    async fn stop(self) {
        let Self {
            mut child, stdin, ..
        } = self;
        drop(stdin);
        if tokio::time::timeout(EXIT_TIMEOUT, child.wait())
            .await
            .is_err()
        {
            // Already gone is fine.
            let _ = child.kill().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shape omp 18.20.0 answered `get_branch_messages` with.
    fn reply() -> Value {
        json!({ "messages": [
            { "entryId": "21b7b2e5", "text": "go on" },
            { "entryId": "eb73241f", "text": "go on" },
            { "entryId": "12220c42", "text": "look at this\n\nAttached files:\n- a.png" },
        ] })
    }

    #[test]
    fn the_branch_point_is_the_first_removed_message() {
        let entry = |kept: &[&str], removed: &str| {
            let kept: Vec<String> = kept.iter().map(|s| s.to_string()).collect();
            branch_entry(&reply(), &kept, removed).map(str::to_string)
        };
        // The same text twice is picked by order.
        assert_eq!(entry(&[], "go on").unwrap(), "21b7b2e5");
        assert_eq!(entry(&["go on"], "go on").unwrap(), "eb73241f");
        // Blocks appended to the prompt do not break the match.
        assert_eq!(entry(&["go on"], "look at this").unwrap(), "12220c42");
        for missing in ["go", "never sent", ""] {
            assert!(matches!(entry(&[], missing), Err(ForkError::PointNotFound)));
        }
    }
}
