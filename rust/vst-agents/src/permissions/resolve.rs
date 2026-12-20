//! Pure permission precedence, spawn clamping, and can't-ask launch decisions.
//!
//! No I/O, no settings reads, no harness-specific knowledge.

use vst_types::{
    AskSupport, EffectivePermission, LaunchDecision, PermissionChoice, PermissionLevel,
    PermissionSource,
};

/// Whether the launch is creating a new agent (or moving an agent) vs
/// relaunching an existing one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LaunchKind {
    New,
    Relaunch,
}

/// Resolve the effective permission level from agent → worktree → global.
pub fn resolve(
    agent: PermissionChoice,
    worktree: PermissionChoice,
    global: PermissionLevel,
) -> EffectivePermission {
    if let Some(level) = choice_to_level(agent) {
        return EffectivePermission {
            level,
            source: PermissionSource::Agent,
        };
    }
    if let Some(level) = choice_to_level(worktree) {
        return EffectivePermission {
            level,
            source: PermissionSource::Worktree,
        };
    }
    EffectivePermission {
        level: global,
        source: PermissionSource::Global,
    }
}

fn choice_to_level(choice: PermissionChoice) -> Option<PermissionLevel> {
    match choice {
        PermissionChoice::Inherit => None,
        PermissionChoice::AutoApprove => Some(PermissionLevel::AutoApprove),
        PermissionChoice::Ask => Some(PermissionLevel::Ask),
    }
}

/// Clamp a spawned child's effective level to at least the caller's level.
///
/// `PermissionLevel` orders `AutoApprove < Ask`, so `max` prevents an Ask
/// caller from spawning an AutoApprove child.
pub fn clamp(caller: PermissionLevel, child: PermissionLevel) -> PermissionLevel {
    std::cmp::max(caller, child)
}

/// Decide whether a launch or relaunch can honour `effective` given `support`.
///
/// - New launch + Ask + Unsupported → `Refuse`.
/// - Relaunch + Ask + Unsupported + Agent-explicit → `Refuse`.
/// - Relaunch + Ask + Unsupported + Inherited (Worktree/Global) → `RunAutoApproveCannotAsk`.
/// - Ask + Pending (support probe still running) → `Refuse`, whatever the kind or source.
pub fn launch_decision(
    effective: EffectivePermission,
    support: AskSupport,
    kind: LaunchKind,
) -> LaunchDecision {
    match effective.level {
        PermissionLevel::AutoApprove => LaunchDecision::Run(PermissionLevel::AutoApprove),
        PermissionLevel::Ask => match support {
            AskSupport::Supported => LaunchDecision::Run(PermissionLevel::Ask),
            // A pending probe is never "can't ask": refuse, so an agent that
            // must Ask can't relaunch on Auto-approve while the check runs.
            AskSupport::Pending { .. } => LaunchDecision::Refuse,
            AskSupport::Unsupported { .. } => match kind {
                LaunchKind::New => LaunchDecision::Refuse,
                LaunchKind::Relaunch => match effective.source {
                    PermissionSource::Agent => LaunchDecision::Refuse,
                    PermissionSource::Worktree | PermissionSource::Global => {
                        LaunchDecision::RunAutoApproveCannotAsk
                    }
                },
            },
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const UNSUPPORTED: AskSupport = AskSupport::Unsupported {
        reason: "Not supported yet.",
    };

    #[test]
    fn resolve_precedence_agent_worktree_global() {
        assert_eq!(
            resolve(
                PermissionChoice::Inherit,
                PermissionChoice::Inherit,
                PermissionLevel::AutoApprove
            ),
            EffectivePermission {
                level: PermissionLevel::AutoApprove,
                source: PermissionSource::Global,
            }
        );
        assert_eq!(
            resolve(
                PermissionChoice::Inherit,
                PermissionChoice::Inherit,
                PermissionLevel::Ask
            ),
            EffectivePermission {
                level: PermissionLevel::Ask,
                source: PermissionSource::Global,
            }
        );
        assert_eq!(
            resolve(
                PermissionChoice::Inherit,
                PermissionChoice::Ask,
                PermissionLevel::AutoApprove
            ),
            EffectivePermission {
                level: PermissionLevel::Ask,
                source: PermissionSource::Worktree,
            }
        );
        assert_eq!(
            resolve(
                PermissionChoice::Inherit,
                PermissionChoice::AutoApprove,
                PermissionLevel::Ask
            ),
            EffectivePermission {
                level: PermissionLevel::AutoApprove,
                source: PermissionSource::Worktree,
            }
        );
        assert_eq!(
            resolve(
                PermissionChoice::AutoApprove,
                PermissionChoice::Ask,
                PermissionLevel::Ask
            ),
            EffectivePermission {
                level: PermissionLevel::AutoApprove,
                source: PermissionSource::Agent,
            }
        );
        assert_eq!(
            resolve(
                PermissionChoice::Ask,
                PermissionChoice::AutoApprove,
                PermissionLevel::AutoApprove
            ),
            EffectivePermission {
                level: PermissionLevel::Ask,
                source: PermissionSource::Agent,
            }
        );
    }

    #[test]
    fn clamp_never_loosens_below_caller() {
        assert_eq!(
            clamp(PermissionLevel::AutoApprove, PermissionLevel::AutoApprove),
            PermissionLevel::AutoApprove
        );
        assert_eq!(
            clamp(PermissionLevel::AutoApprove, PermissionLevel::Ask),
            PermissionLevel::Ask
        );
        assert_eq!(
            clamp(PermissionLevel::Ask, PermissionLevel::AutoApprove),
            PermissionLevel::Ask
        );
        assert_eq!(
            clamp(PermissionLevel::Ask, PermissionLevel::Ask),
            PermissionLevel::Ask
        );
    }

    #[test]
    fn launch_decision_table() {
        let cases = [
            // (effective level, source, support, kind, expected)
            (
                PermissionLevel::AutoApprove,
                PermissionSource::Global,
                UNSUPPORTED,
                LaunchKind::New,
                LaunchDecision::Run(PermissionLevel::AutoApprove),
            ),
            (
                PermissionLevel::AutoApprove,
                PermissionSource::Agent,
                AskSupport::Supported,
                LaunchKind::Relaunch,
                LaunchDecision::Run(PermissionLevel::AutoApprove),
            ),
            (
                PermissionLevel::Ask,
                PermissionSource::Agent,
                AskSupport::Supported,
                LaunchKind::New,
                LaunchDecision::Run(PermissionLevel::Ask),
            ),
            (
                PermissionLevel::Ask,
                PermissionSource::Worktree,
                AskSupport::Supported,
                LaunchKind::Relaunch,
                LaunchDecision::Run(PermissionLevel::Ask),
            ),
            // New + Ask + Unsupported => Refuse regardless of source
            (
                PermissionLevel::Ask,
                PermissionSource::Global,
                UNSUPPORTED,
                LaunchKind::New,
                LaunchDecision::Refuse,
            ),
            (
                PermissionLevel::Ask,
                PermissionSource::Worktree,
                UNSUPPORTED,
                LaunchKind::New,
                LaunchDecision::Refuse,
            ),
            (
                PermissionLevel::Ask,
                PermissionSource::Agent,
                UNSUPPORTED,
                LaunchKind::New,
                LaunchDecision::Refuse,
            ),
            // Relaunch + Ask + Unsupported + Inherited => RunAutoApproveCannotAsk
            (
                PermissionLevel::Ask,
                PermissionSource::Global,
                UNSUPPORTED,
                LaunchKind::Relaunch,
                LaunchDecision::RunAutoApproveCannotAsk,
            ),
            (
                PermissionLevel::Ask,
                PermissionSource::Worktree,
                UNSUPPORTED,
                LaunchKind::Relaunch,
                LaunchDecision::RunAutoApproveCannotAsk,
            ),
            // Relaunch + Ask + Unsupported + Agent-explicit => Refuse
            (
                PermissionLevel::Ask,
                PermissionSource::Agent,
                UNSUPPORTED,
                LaunchKind::Relaunch,
                LaunchDecision::Refuse,
            ),
        ];

        for (level, source, support, kind, expected) in cases {
            let eff = EffectivePermission { level, source };
            assert_eq!(
                launch_decision(eff, support, kind),
                expected,
                "failed for ({level:?}, {source:?}, {support:?}, {kind:?})"
            );
        }
    }

    #[test]
    fn a_pending_probe_never_runs_ask_as_auto_approve() {
        // While a support probe is still running, an agent that must Ask is
        // refused for every kind and source, inherited or explicit. It is
        // never `RunAutoApproveCannotAsk`.
        let pending = AskSupport::Pending {
            reason: "Still checking.",
        };
        for kind in [LaunchKind::New, LaunchKind::Relaunch] {
            for source in [
                PermissionSource::Agent,
                PermissionSource::Worktree,
                PermissionSource::Global,
            ] {
                let ask = EffectivePermission {
                    level: PermissionLevel::Ask,
                    source,
                };
                assert_eq!(
                    launch_decision(ask, pending, kind),
                    LaunchDecision::Refuse,
                    "({source:?}, {kind:?})"
                );
            }
        }
        // Auto-approve is unaffected by the probe.
        let auto = EffectivePermission {
            level: PermissionLevel::AutoApprove,
            source: PermissionSource::Global,
        };
        assert_eq!(
            launch_decision(auto, pending, LaunchKind::Relaunch),
            LaunchDecision::Run(PermissionLevel::AutoApprove)
        );
    }
}
