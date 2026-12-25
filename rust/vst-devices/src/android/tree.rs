//! Parsers for the two Android element trees: our helper's JSON and
//! `uiautomator dump`'s XML. Containers that say nothing and can't be pressed
//! are left out.

use serde::Deserialize;
use vst_types::devices::UiElement;

use crate::ui::{element, Ancestors, Bounds};

/// One node as either source reports it.
#[derive(Default)]
struct Node {
    depth: u32,
    bounds: [i32; 4],
    class: String,
    id: String,
    text: String,
    description: String,
    clickable: bool,
}

impl Node {
    fn element(self, screen: (u32, u32)) -> Option<UiElement> {
        let named = !self.description.is_empty() || !self.text.is_empty();
        if !named && self.id.is_empty() && !self.clickable {
            return None;
        }
        let name = if self.description.is_empty() {
            self.text
        } else {
            self.description
        };
        let role = self.class.rsplit(['.', '$']).next().unwrap_or_default();
        let [left, top, right, bottom] = self.bounds.map(f64::from);
        let bounds = Bounds {
            left,
            top,
            right,
            bottom,
        };
        let found = element(
            Some(self.id),
            name,
            role.to_string(),
            bounds,
            screen,
            self.depth,
        );
        let clickable = self.clickable;
        found.map(|e| UiElement { clickable, ..e })
    }
}

#[derive(Deserialize)]
struct Dump {
    nodes: Vec<HelperNode>,
}

#[derive(Deserialize)]
struct HelperNode {
    d: u32,
    b: [i32; 4],
    #[serde(default)]
    c: String,
    #[serde(default)]
    i: String,
    #[serde(default)]
    t: String,
    #[serde(default)]
    n: String,
    #[serde(default)]
    k: bool,
}

/// The helper's answer. `None` when it is cut short or has no nodes at all: the
/// service isn't connected yet, or is paused by another test tool.
pub(super) fn parse_helper(json: &[u8], screen: (u32, u32)) -> Option<Vec<UiElement>> {
    let dump: Dump = serde_json::from_slice(json).ok()?;
    if dump.nodes.is_empty() {
        return None;
    }
    let mut ancestors = Ancestors::default();
    let elements = dump.nodes.into_iter().filter_map(|n| {
        let node = Node {
            depth: n.d,
            bounds: n.b,
            class: n.c,
            id: n.i,
            text: n.t,
            description: n.n,
            clickable: n.k,
        };
        ancestors.list(node.depth, node.element(screen))
    });
    Some(elements.collect())
}

/// `[x1,y1][x2,y2]`.
fn bounds(text: &str) -> Option<[i32; 4]> {
    let mut numbers = text
        .split(['[', ']', ','])
        .filter(|part| !part.is_empty())
        .map(str::parse);
    let mut next = || numbers.next()?.ok();
    Some([next()?, next()?, next()?, next()?])
}

/// `uiautomator dump /dev/stdout`: the XML, then a status line.
pub(super) fn parse_uiautomator(out: &str, screen: (u32, u32)) -> Option<Vec<UiElement>> {
    const END: &str = "</hierarchy>";
    let xml = &out[out.find("<?xml")?..out.rfind(END)? + END.len()];
    let document = roxmltree::Document::parse(xml).ok()?;
    let elements = document.descendants().filter(|n| n.has_tag_name("node"));
    let mut ancestors = Ancestors::default();
    let elements = elements.filter_map(|n| {
        let attribute = |name| n.attribute(name).unwrap_or_default().to_string();
        let password = attribute("password") == "true";
        let node = Node {
            // The node's ancestors are its parents, `hierarchy` and the root.
            depth: n.ancestors().filter(|a| a.has_tag_name("node")).count() as u32 - 1,
            bounds: bounds(n.attribute("bounds")?)?,
            class: attribute("class"),
            id: attribute("resource-id"),
            text: if password {
                String::new()
            } else {
                attribute("text")
            },
            description: attribute("content-desc"),
            clickable: attribute("clickable") == "true",
        };
        ancestors.list(node.depth, node.element(screen))
    });
    Some(elements.collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helper_answer_keeps_what_can_be_named_or_pressed() {
        let json = br#"{"nodes":[
            {"d":0,"b":[0,0,100,200],"c":"android.widget.FrameLayout"},
            {"d":1,"b":[10,20,60,40],"c":"android.widget.Button","i":"app:id/go","t":"Go","k":true},
            {"d":1,"b":[0,0,50,50],"n":"Close","t":"x"}
        ]}"#;
        let got = parse_helper(json, (100, 200)).expect("tree");
        assert_eq!(got.len(), 2);
        assert_eq!(
            (got[0].name.as_str(), got[0].role.as_str()),
            ("Go", "Button")
        );
        assert_eq!(
            (got[0].rect.x, got[0].rect.y, got[0].rect.w),
            (0.1, 0.1, 0.5)
        );
        assert_eq!(
            (got[1].name.as_str(), got[1].id.as_deref()),
            ("Close", None)
        );
        // A node that isn't listed never leaves its neighbour looking like a parent.
        let json = br#"{"nodes":[
            {"d":0,"b":[0,0,100,200],"i":"root"},
            {"d":1,"b":[0,0,100,40],"i":"row"},
            {"d":1,"b":[0,0,0,0]},
            {"d":2,"b":[0,0,10,10],"t":"inside"}
        ]}"#;
        let got = parse_helper(json, (100, 200)).expect("tree");
        assert_eq!(got.iter().map(|e| e.depth).collect::<Vec<_>>(), [0, 1, 1]);
        assert!(parse_helper(br#"{"nodes":[]}"#, (100, 200)).is_none());
        assert!(parse_helper(br#"{"nodes":[{"d":0"#, (100, 200)).is_none());
    }

    #[test]
    fn uiautomator_dump_with_its_status_line() {
        let out = "<?xml version='1.0' encoding='UTF-8' ?><hierarchy rotation=\"0\">\
            <node class=\"a.FrameLayout\" bounds=\"[0,0][100,200]\">\
            <node class=\"a.EditText\" text=\"secret\" password=\"true\" clickable=\"true\" bounds=\"[0,0][100,20]\"/>\
            <node class=\"a.TextView\" text=\"A &amp; B\" bounds=\"[0,20][100,40]\"/>\
            </node></hierarchy>UI hierchary dumped to: /dev/stdout\n";
        let got = parse_uiautomator(out, (100, 200)).expect("tree");
        assert_eq!(got.len(), 2);
        assert_eq!((got[0].name.as_str(), got[0].depth), ("", 0));
        assert_eq!(got[1].name, "A & B");
        assert!(parse_uiautomator("ERROR: could not get idle state.", (1, 1)).is_none());
    }
}
