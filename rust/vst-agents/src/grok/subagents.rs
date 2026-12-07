//! Grok subagent tray parsing — fixture-driven only (R6).

use vst_tasks::TaskObservation;
use vst_types::NormalizedEvent;

/// No captured subagent notification fixture in v1 ⇒ empty observations.
pub fn grok_task_observations(_ev: &NormalizedEvent) -> Vec<TaskObservation> {
    Vec::new()
}