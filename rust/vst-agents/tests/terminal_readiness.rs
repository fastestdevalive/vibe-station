//! Terminal readiness probes against the pane fixtures captured in spike C1
//! (`tests/fixtures/terminal_panes/<cli>/<state>.txt` + `<state>.cursor`).

use std::fs;
use std::path::PathBuf;

use vst_agents::plugin::AgentPlugin;
use vst_agents::registry::resolve_plugin;
use vst_types::{CliId, PaneSnapshot, TerminalReadiness};

/// (state, cursor fallback when the capture has no sidecar, expected readiness)
type Case = (&'static str, Option<(u16, u16)>, TerminalReadiness);

fn dir(cli: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/terminal_panes")
        .join(cli)
}

/// Load a fixture. A `<state>.cursor` sidecar holds `cursor_x cursor_y`; where
/// none was captured the caller's `fallback` is used.
fn load(cli: &str, state: &str, fallback: Option<(u16, u16)>) -> PaneSnapshot {
    let text = fs::read_to_string(dir(cli).join(format!("{state}.txt"))).unwrap();
    let (cursor_x, cursor_y) = match fs::read_to_string(dir(cli).join(format!("{state}.cursor"))) {
        Ok(s) => {
            let mut it = s.split_whitespace().map(|n| n.parse::<u16>().unwrap());
            (it.next().unwrap(), it.next().unwrap())
        }
        Err(_) => fallback.unwrap_or_else(|| panic!("{cli}/{state} has no cursor sidecar")),
    };
    PaneSnapshot {
        text,
        cursor_x,
        cursor_y,
    }
}

/// Run `plugin`'s readiness probe over every `table` row, then check the table
/// covers every fixture on disk for `cli` (so a new capture can't go untested).
fn assert_fixtures(cli: &str, plugin: &dyn AgentPlugin, table: &[Case]) {
    for (state, cursor, want) in table {
        let pane = load(cli, state, *cursor);
        assert_eq!(plugin.terminal_readiness(&pane), *want, "{cli}/{state}");
    }
    let mut on_disk: Vec<String> = fs::read_dir(dir(cli))
        .unwrap()
        .filter_map(|e| {
            let n = e.unwrap().file_name().into_string().unwrap();
            n.strip_suffix(".txt").map(str::to_string)
        })
        .collect();
    on_disk.sort();
    let mut covered: Vec<String> = table.iter().map(|(s, _, _)| s.to_string()).collect();
    covered.sort();
    assert_eq!(on_disk, covered, "{cli}: fixtures on disk vs table");
}

#[test]
fn claude_probe_matches_every_fixture() {
    use TerminalReadiness::*;
    let p = resolve_plugin(CliId::Claude);
    // `ready-empty-prompt` and `ready-after-turn` were captured without a
    // sidecar; both show an empty prompt on screen row 42 (the spike measured
    // x=2 for every empty prompt). `starting` is a half-drawn first frame.
    let table: &[Case] = &[
        ("ready-empty-prompt", Some((2, 42)), Ready),
        ("ready-empty-prompt-2", None, Ready),
        ("ready-after-turn", Some((2, 42)), Ready),
        ("ready-ghost-suggestion", None, Ready),
        ("after-approval-denied", None, Ready),
        ("starting", Some((2, 42)), Unknown),
        ("typed-text", None, Unknown),
        ("working", None, Unknown),
        ("working-typed-text", None, Unknown),
        ("pasted-collapsed", None, Unknown),
        ("approval-permission", None, AwaitingApproval),
        ("approval-trust-folder", Some((0, 0)), AwaitingApproval),
        ("approval-chrome-extension", Some((0, 0)), AwaitingApproval),
    ];
    assert_fixtures("claude", p.as_ref(), table);
}

#[test]
fn claude_probe_needs_the_cursor_on_an_empty_prompt() {
    let p = resolve_plugin(CliId::Claude);
    let mut pane = load("claude", "ready-empty-prompt-2", None);
    assert_eq!(p.terminal_readiness(&pane), TerminalReadiness::Ready);
    pane.cursor_x = 13; // text typed at the prompt
    assert_eq!(p.terminal_readiness(&pane), TerminalReadiness::Unknown);
    pane.cursor_x = 2;
    pane.cursor_y = 5; // cursor not on the prompt line
    assert_eq!(p.terminal_readiness(&pane), TerminalReadiness::Unknown);
    pane.cursor_y = 9999; // out of range never panics
    assert_eq!(p.terminal_readiness(&pane), TerminalReadiness::Unknown);
}

#[test]
fn claude_probe_footer_alone_is_busy() {
    let p = resolve_plugin(CliId::Claude);
    let mut pane = load("claude", "ready-empty-prompt-2", None);
    pane.text.push_str("\n  esc to interrupt");
    assert_eq!(p.terminal_readiness(&pane), TerminalReadiness::Unknown);
}

/// Replace screen row `row` (0-based) of `pane`.
fn with_row(pane: &mut PaneSnapshot, row: usize, new: &str) {
    let mut lines: Vec<String> = pane.text.lines().map(str::to_string).collect();
    lines[row] = new.to_string();
    pane.text = lines.join("\n");
}

#[test]
fn claude_probe_ignores_transcript_lines_that_look_like_a_dialog_or_the_busy_footer() {
    let p = resolve_plugin(CliId::Claude);
    // A user message "1. fix the parser" is drawn in the transcript as `❯ 1. ...`.
    let mut pane = load("claude", "ready-empty-prompt-2", None);
    with_row(&mut pane, 26, "❯ 1. fix the parser");
    assert_eq!(p.terminal_readiness(&pane), TerminalReadiness::Ready);
    // So can any transcript row quoting a dialog phrase.
    with_row(&mut pane, 26, "Do you want to proceed?");
    assert_eq!(p.terminal_readiness(&pane), TerminalReadiness::Ready);
    // `esc to interrupt` in the transcript (above the box) is not the footer.
    let mut pane = load("claude", "ready-empty-prompt-2", None);
    with_row(&mut pane, 28, "  esc to interrupt");
    assert_eq!(p.terminal_readiness(&pane), TerminalReadiness::Ready);
    // A real dialog still wins even with such a transcript row above it.
    let mut pane = load("claude", "approval-permission", None);
    with_row(&mut pane, 26, "❯ 1. fix the parser");
    assert_eq!(
        p.terminal_readiness(&pane),
        TerminalReadiness::AwaitingApproval
    );
}

#[test]
fn claude_terminal_delivery_caps_match_the_spike() {
    let caps = resolve_plugin(CliId::Claude).terminal_delivery().unwrap();
    assert_eq!(caps.settle_ms, 200);
    assert!(caps.multiline_ok);
    assert!(!caps.raw_lf);
}

#[test]
fn grok_probe_matches_every_fixture() {
    use TerminalReadiness::*;
    let p = resolve_plugin(CliId::Grok);
    assert!(p.terminal_delivery().is_none());
    let table: &[Case] = &[
        ("after-deny", None, Unknown),
        ("working", None, Unknown),
        ("approval-shell", None, AwaitingApproval),
        ("approval-edit", None, AwaitingApproval),
    ];
    assert_fixtures("grok", p.as_ref(), table);

    // Unfocused approval prompt (after Esc into scrollback) still blocks sends.
    let mut unfocused = load("grok", "approval-shell", None);
    unfocused.text = unfocused.text.replace(
        "2/4:select  │  Tab:next option  │  →:scope  │  Ctrl+c:cancel  │  Esc:scrollback",
        "Tab:permission  │  Ctrl+e:expand thinking  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts",
    );
    assert_eq!(p.terminal_readiness(&unfocused), AwaitingApproval);

    // Transcript quoting approval text while idle stays Unknown.
    let mut idle = load("grok", "after-deny", None);
    with_row(&mut idle, 10, "  ┃  2 (●) Yes, proceed");
    with_row(&mut idle, 11, "  2/4:select │ Tab:next option");
    assert_eq!(p.terminal_readiness(&idle), Unknown);
}

#[test]
fn omp_probe_matches_every_fixture() {
    use TerminalReadiness::*;
    let p = resolve_plugin(CliId::Omp);
    assert!(p.terminal_delivery().is_none());
    let table: &[Case] = &[
        ("idle", None, Unknown),
        ("after-deny", None, Unknown),
        ("approval-bash", None, AwaitingApproval),
        ("approval-write", None, AwaitingApproval),
        // omp 19.7.0: same approval box and footer.
        ("approval-write-19", None, AwaitingApproval),
        ("idle-19", None, Unknown),
    ];
    assert_fixtures("omp", p.as_ref(), table);

    // Transcript quoting an approval box while idle stays Unknown.
    let mut idle = load("omp", "after-deny", None);
    with_row(&mut idle, 15, "╭─ Allow tool: bash ────╮");
    with_row(&mut idle, 16, "│ ↑/↓ choose · ⏎ select · ⎋ deny │");
    with_row(&mut idle, 17, "╰───────────────────────╯");
    assert_eq!(p.terminal_readiness(&idle), Unknown);
}

#[test]
fn pi_probe_matches_every_fixture() {
    use TerminalReadiness::*;
    let p = resolve_plugin(CliId::Pi);
    assert!(p.terminal_delivery().is_none());
    let table: &[Case] = &[
        ("ready-empty-prompt", None, Unknown),
        ("typed-text", None, Unknown),
        ("pasted-multiline", None, Unknown),
        ("after-deny", None, Unknown),
        ("approval-bash", None, AwaitingApproval),
        ("approval-write", None, AwaitingApproval),
    ];
    assert_fixtures("pi", p.as_ref(), table);

    // Transcript quoting the extension prompt above the input box stays Unknown.
    let mut idle = load("pi", "after-deny", None);
    with_row(&mut idle, 18, " Allow tool: bash — echo hi");
    with_row(
        &mut idle,
        19,
        " ↑↓ navigate  enter select  escape/ctrl+c cancel",
    );
    assert_eq!(p.terminal_readiness(&idle), Unknown);
}

#[test]
fn codex_probe_matches_every_fixture() {
    use TerminalReadiness::*;
    let p = resolve_plugin(CliId::Codex);
    assert!(p.terminal_delivery().is_none());
    let table: &[Case] = &[
        ("ready-empty-prompt", None, Unknown),
        ("typed-text", None, Unknown),
        ("pasted-multiline", None, Unknown),
        ("after-deny", None, Unknown),
        ("approval-shell", None, AwaitingApproval),
        ("approval-edit", None, AwaitingApproval),
        ("approval-trust-folder", None, AwaitingApproval),
    ];
    assert_fixtures("codex", p.as_ref(), table);

    // Transcript quoting approval text while idle stays Unknown.
    let mut idle = load("codex", "after-deny", None);
    with_row(&mut idle, 12, "› 1. Yes, proceed (y)");
    with_row(&mut idle, 13, "  Press enter to confirm or esc to cancel");
    assert_eq!(p.terminal_readiness(&idle), Unknown);
}

#[test]
fn agy_probe_matches_every_fixture() {
    use TerminalReadiness::*;
    let p = resolve_plugin(CliId::Agy);
    assert!(p.terminal_delivery().is_none());
    let table: &[Case] = &[
        ("ready-empty-prompt", None, Unknown),
        ("typed-text", None, Unknown),
        ("pasted-multiline", None, Unknown),
        ("after-deny", None, Unknown),
        ("approval-shell", None, AwaitingApproval),
        ("approval-write", None, AwaitingApproval),
        ("approval-edit", None, AwaitingApproval),
        ("approval-trust-folder", None, AwaitingApproval),
    ];
    assert_fixtures("agy", p.as_ref(), table);

    // Highlighting option 2 (after pressing Down) still classifies as AwaitingApproval.
    let mut second_choice = load("agy", "approval-shell", None);
    second_choice.text = second_choice
        .text
        .replace("> 1. Yes, run command", "  1. Yes, run command")
        .replace("  2. No, cancel", "> 2. No, cancel");
    assert_eq!(p.terminal_readiness(&second_choice), AwaitingApproval);

    // Transcript quoting approval text while idle stays Unknown.
    let mut idle = load("agy", "after-deny", None);
    with_row(&mut idle, 12, "> 1. Yes, run command");
    with_row(&mut idle, 13, "  2. No, cancel");
    with_row(
        &mut idle,
        14,
        "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
    );
    assert_eq!(p.terminal_readiness(&idle), Unknown);
}

#[test]
fn opencode_probe_matches_every_fixture() {
    use TerminalReadiness::*;
    let p = resolve_plugin(CliId::Opencode);
    let table: &[Case] = &[
        ("ready-empty-prompt", None, Unknown),
        ("typed-text", None, Unknown),
        ("pasted-multiline", None, Unknown),
        ("after-deny", None, Unknown),
        ("approval-shell", None, AwaitingApproval),
        ("approval-write", None, AwaitingApproval),
        ("approval-edit", None, AwaitingApproval),
        // Real panes captured at 80x24, 120x45 and 160x45 (see `width_80`).
        ("approval-shell-80", None, AwaitingApproval),
        ("approval-shell-120", None, AwaitingApproval),
        ("approval-shell-160", None, AwaitingApproval),
        ("approval-write-80", None, AwaitingApproval),
        ("approval-write-120", None, AwaitingApproval),
        ("approval-write-160", None, AwaitingApproval),
    ];
    assert_fixtures("opencode", p.as_ref(), table);

    // Transcript quoting the button row while idle (composer below) stays Unknown.
    let mut idle = load("opencode", "after-deny", None);
    with_row(&mut idle, 5, "  ┃  △ Permission required");
    with_row(
        &mut idle,
        6,
        "  ┃   Allow once   Always allow   Reject      ctrl+f fullscreen  ⇆ select  enter confirm",
    );
    assert_eq!(p.terminal_readiness(&idle), Unknown);

    // The same with the hint cut at 80 columns: the composer below keeps a
    // transcript quote from matching.
    let mut cut = load("opencode", "after-deny", None);
    with_row(&mut cut, 5, "  ┃  △ Permission required");
    with_row(
        &mut cut,
        6,
        "  ┃   Allow once   Always allow   Reject  ctrl+f fullscreen  ⇆ select  enter con",
    );
    assert_eq!(p.terminal_readiness(&cut), Unknown);
    // Prose that only mentions the title, with no button row, is not a dialog.
    let mut prose = load("opencode", "after-deny", None);
    with_row(&mut prose, 5, "  ┃  the dialog says △ Permission required");
    assert_eq!(p.terminal_readiness(&prose), Unknown);

    // The button row without the title (some other screen) is not a dialog.
    let mut no_title = load("opencode", "approval-shell", None);
    with_row(&mut no_title, 32, "  ┃  something else");
    assert_eq!(p.terminal_readiness(&no_title), Unknown);
}

#[test]
fn cursor_probe_matches_every_fixture() {
    use TerminalReadiness::*;
    let p = resolve_plugin(CliId::Cursor);
    let table: &[Case] = &[
        ("ready-empty-prompt", None, Unknown),
        ("typed-text", None, Unknown),
        ("pasted-multiline", None, Unknown),
        ("after-deny", None, Unknown),
        ("approval-shell", None, AwaitingApproval),
        ("approval-shell-hook", None, AwaitingApproval),
        ("approval-trust-folder", None, AwaitingApproval),
    ];
    assert_fixtures("cursor", p.as_ref(), table);

    // Transcript quoting the dialog wording while idle (composer below) stays Unknown.
    let mut idle = load("cursor", "after-deny", None);
    with_row(&mut idle, 12, " Run this command?");
    with_row(&mut idle, 13, "  \u{2192} Run (once) (y)");
    with_row(
        &mut idle,
        14,
        "    Skip & tell the agent what to do instead (esc or n)",
    );
    assert_eq!(p.terminal_readiness(&idle), Unknown);

    // The skip row without the question is not the dialog.
    let mut partial = load("cursor", "approval-shell", None);
    partial.text = partial.text.replace("Run this command?", "Run what?");
    assert_eq!(p.terminal_readiness(&partial), Unknown);

    // A trust box that is not the last thing on screen is not the dialog.
    let mut trusted = load("cursor", "approval-trust-folder", None);
    with_row(&mut trusted, 30, "  Cursor Agent");
    assert_eq!(p.terminal_readiness(&trusted), Unknown);
}

#[test]
fn every_other_plugin_is_unsupported_and_never_ready() {
    for cli in [
        CliId::Cursor,
        CliId::Opencode,
        CliId::Agy,
        CliId::Codex,
        CliId::Pi,
        CliId::Omp,
        CliId::Grok,
    ] {
        let p = resolve_plugin(cli);
        assert!(p.terminal_delivery().is_none(), "{cli:?}");
        for sub in [
            "claude", "codex", "opencode", "pi", "agy", "grok", "omp", "cursor",
        ] {
            for e in fs::read_dir(dir(sub)).unwrap() {
                let n = e.unwrap().file_name().into_string().unwrap();
                if let Some(state) = n.strip_suffix(".txt") {
                    let pane = load(sub, state, Some((2, 42)));
                    let got = p.terminal_readiness(&pane);
                    assert_ne!(got, TerminalReadiness::Ready, "{cli:?} on {sub}/{state}");
                    let own_approval = match cli {
                        CliId::Agy => sub == "agy" && state.starts_with("approval-"),
                        CliId::Codex => sub == "codex" && state.starts_with("approval-"),
                        // cursor-agent 2026.12 is the Grok Build TUI: its dialogs read the same.
                        CliId::Grok => {
                            (sub == "grok" && state.starts_with("approval-"))
                                || (sub == "cursor" && state.starts_with("approval-"))
                        }
                        CliId::Omp => sub == "omp" && state.starts_with("approval-"),
                        CliId::Opencode => sub == "opencode" && state.starts_with("approval-"),
                        CliId::Pi => sub == "pi" && state.starts_with("approval-"),
                        CliId::Cursor => sub == "cursor" && state.starts_with("approval-"),
                        _ => false,
                    };
                    if !own_approval {
                        assert_eq!(got, TerminalReadiness::Unknown, "{cli:?} on {sub}/{state}");
                    }
                }
            }
        }
    }
}

#[test]
fn an_empty_pane_is_never_ready_or_awaiting_approval() {
    for cli in [CliId::Claude, CliId::Codex, CliId::Opencode, CliId::Grok] {
        assert_eq!(
            resolve_plugin(cli).terminal_readiness(&PaneSnapshot::default()),
            TerminalReadiness::Unknown,
            "{cli:?}"
        );
    }
}

/// Every harness detector, run over every fixture with each row cut at column
/// 80, must give the same answer as on the full pane. tmux gives a detached
/// agent an 80x24 pane (`vst-proc::tmux::new_session` passes no `-x/-y`), so a
/// detector that needs more width never fires there.
///
/// Cutting a wider capture is only an approximation of a real 80-column render
/// (the TUI would reflow), so a fixture is skipped, with the reason, only where
/// the cut removes content the prompt itself needs:
/// - `agy/approval-trust-folder`: the bottom status line is right-aligned past
///   column 80 in this 140-wide capture; cut off, the detector's "two lines
///   above the status line" anchor moves. A real 80-column agy draws it inside.
#[test]
fn width_80_every_detector_matches_every_fixture() {
    const SKIP: &[(&str, &str)] = &[("agy", "approval-trust-folder")];
    let clis = [
        ("claude", CliId::Claude),
        ("codex", CliId::Codex),
        ("grok", CliId::Grok),
        ("omp", CliId::Omp),
        ("pi", CliId::Pi),
        ("agy", CliId::Agy),
        ("cursor", CliId::Cursor),
        ("opencode", CliId::Opencode),
    ];
    let mut checked = 0;
    for (sub, cli) in clis {
        let p = resolve_plugin(cli);
        for e in fs::read_dir(dir(sub)).unwrap() {
            let n = e.unwrap().file_name().into_string().unwrap();
            let Some(state) = n.strip_suffix(".txt") else {
                continue;
            };
            if SKIP.contains(&(sub, state)) {
                continue;
            }
            let pane = load(sub, state, Some((2, 42)));
            let mut narrow = pane.clone();
            narrow.text = pane
                .text
                .lines()
                .map(|l| l.chars().take(80).collect::<String>())
                .collect::<Vec<_>>()
                .join("\n");
            assert_eq!(
                p.terminal_readiness(&narrow),
                p.terminal_readiness(&pane),
                "{sub}/{state} changes when cut at 80 columns"
            );
            checked += 1;
        }
    }
    assert!(checked > 60, "only {checked} fixtures checked");
}
