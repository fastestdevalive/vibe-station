//! The replay rules: what counts as "the agent wrote all of it".

use vst_checkpoints::replay::{explained, lineage, Content, Op, Step};

fn file(text: &str) -> Content {
    Content {
        mode: 0o100_644,
        bytes: text.as_bytes().to_vec(),
    }
}

fn edit(old: &str, new: &str, old_start: Option<u32>) -> Step {
    Step::Edit {
        old_text: Some(old.into()),
        new_text: new.into(),
        old_start,
    }
}

/// name, before, after, steps, explained?
type Case = (
    &'static str,
    Option<&'static str>,
    Option<&'static str>,
    Vec<Step>,
    bool,
);

#[test]
fn replay_table() {
    let whole = |new: &str| Step::Edit {
        old_text: None,
        new_text: new.into(),
        old_start: None,
    };
    let cases: Vec<Case> = vec![
        (
            "two edits in order",
            Some("a\nb\n"),
            Some("A\nB!\n"),
            vec![edit("a", "A", None), edit("b", "B!", None)],
            true,
        ),
        (
            "trimmed hunk picks the nearest match",
            Some("x\n1\n2\nx\n"),
            Some("x\n1\n2\ny\n"),
            vec![edit("x\n", "y\n", Some(4))],
            true,
        ),
        (
            "replace all",
            Some("x x\n"),
            Some("y y\n"),
            vec![edit("x", "y", None)],
            true,
        ),
        ("new file", None, Some("hi\n"), vec![whole("hi\n")], true),
        ("delete", Some("a\n"), None, vec![Step::Delete], true),
        (
            "your line elsewhere",
            Some("a\nb\n"),
            Some("mine\nA\nb\n"),
            vec![edit("a", "A", Some(1))],
            false,
        ),
        (
            "formatter pass",
            Some("f( a )\n"),
            Some("g(b)\n"),
            vec![edit("f( a )", "g( b )", None)],
            false,
        ),
        (
            "cut diff",
            Some("a\n"),
            Some("abcdef\n"),
            vec![edit("a", "abc (diff omitted)", None)],
            false,
        ),
        (
            "whole-file write over an existing file",
            Some("a\n"),
            Some("b\n"),
            vec![whole("b\n")],
            false,
        ),
        ("no diff at all", Some("a\n"), Some("b\n"), vec![], false),
    ];
    for (name, before, after, steps, expected) in cases {
        let (before, after) = (before.map(file), after.map(file));
        assert_eq!(
            explained(before.as_ref(), after.as_ref(), &steps),
            expected,
            "{name}"
        );
    }
}

#[test]
fn move_then_edit_follows_the_file() {
    let ops = [
        Op::Move {
            from: "old".into(),
            to: "new".into(),
        },
        Op::Change {
            path: "new".into(),
            step: edit("a", "b", None),
        },
    ];

    let (origin, steps) = lineage(&ops, "new");
    assert_eq!(origin, "old");
    assert!(explained(Some(&file("a\n")), Some(&file("b\n")), &steps));

    // Nothing is left under the old name.
    let (origin, steps) = lineage(&ops, "old");
    assert_eq!(origin, "old");
    assert!(explained(Some(&file("a\n")), None, &steps));
}
