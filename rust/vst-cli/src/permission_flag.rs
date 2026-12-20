//! The `--permissions` flag, shared by every command that starts an agent.

use vst_types::PermissionChoice;

/// Parse a `--permissions` value. `None` (flag omitted) lets the daemon decide.
pub fn parse_permission_choice(value: Option<&str>) -> Result<Option<PermissionChoice>, String> {
    match value {
        None => Ok(None),
        Some("ask") => Ok(Some(PermissionChoice::Ask)),
        Some("auto-approve" | "auto_approve") => Ok(Some(PermissionChoice::AutoApprove)),
        Some("inherit") => Ok(Some(PermissionChoice::Inherit)),
        Some(other) => Err(format!(
            "--permissions must be 'ask', 'auto-approve' or 'inherit' (got '{other}')"
        )),
    }
}
