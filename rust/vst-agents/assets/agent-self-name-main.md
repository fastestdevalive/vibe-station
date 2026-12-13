## Name this session

Your session has a placeholder name. Your first action on this task, before any other tool call and before you reply, is to run this exactly once:

    vst agent name "Main"

- Do this on every task, including a plain question, a review or other read-only work, even when you need no other tool.
- You are this worktree's main agent, so name your session plainly `Main`. Only if your task already says more agents will be created in this worktree, name it after your own role instead, in 2-4 words ("Plan and coordinate", "Review and merge").
- Plain words in title case: no quotes, emoji, ids or trailing punctuation.
- Don't run it again and don't mention it to the user. If it fails, ignore it and carry on.
