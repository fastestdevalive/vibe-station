//! idb's `accessibility_info` JSON: elements with frames in points, nested
//! under `children` (or a flat list from an older companion).

use serde::Deserialize;
use serde_json::Value;
use vst_types::devices::UiElement;

use crate::ui::{element, Bounds};

#[derive(Default, Deserialize)]
#[serde(default)]
struct Node {
    r#type: Option<String>,
    #[serde(rename = "AXLabel")]
    label: Option<String>,
    #[serde(rename = "AXUniqueId")]
    id: Option<String>,
    #[serde(rename = "AXValue")]
    value: Option<Value>,
    frame: Option<Frame>,
    children: Vec<Node>,
}

#[derive(Deserialize)]
struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// `screen` is in points.
pub(super) fn parse(json: &str, screen: (u32, u32)) -> Option<Vec<UiElement>> {
    let roots: Vec<Node> = serde_json::from_str(json).ok()?;
    let mut elements = Vec::new();
    for root in roots {
        walk(root, 0, screen, &mut elements);
    }
    Some(elements)
}

fn walk(node: Node, depth: u32, screen: (u32, u32), out: &mut Vec<UiElement>) {
    let role = node.r#type.unwrap_or_default();
    let value = node.value.as_ref().and_then(Value::as_str);
    let name = node
        .label
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| value.unwrap_or_default().to_string());
    let id = node.id.filter(|i| !i.is_empty());
    let plain = matches!(role.as_str(), "" | "Other" | "Group");
    let before = out.len();
    if let Some(f) = node.frame {
        if !plain || !name.is_empty() || id.is_some() {
            let bounds = Bounds {
                left: f.x,
                top: f.y,
                right: f.x + f.width,
                bottom: f.y + f.height,
            };
            let clickable = [
                "Button",
                "Switch",
                "CheckBox",
                "RadioButton",
                "Tab",
                "Link",
                "TextField",
                "SecureTextField",
                "Slider",
                "MenuItem",
                "Cell",
            ]
            .contains(&role.as_str());
            let found = element(id, name, role, bounds, screen, depth);
            out.extend(found.map(|e| UiElement { clickable, ..e }));
        }
    }
    // Depth counts listed ancestors only, as on Android.
    let below = depth + u32::from(out.len() > before);
    for child in node.children {
        walk(child, below, screen, out);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_elements_in_points() {
        let json = r#"[{"type":"Application","AXLabel":"Maps","frame":{"x":0,"y":0,"width":400,"height":800},
            "children":[
              {"type":"Group","frame":{"x":0,"y":0,"width":400,"height":400},"children":[
                {"type":"TextField","AXUniqueId":"search","AXValue":"Find","frame":{"x":40,"y":80,"width":200,"height":40}}]}]}]"#;
        let got = parse(json, (400, 800)).expect("tree");
        assert_eq!(got.len(), 2);
        let field = &got[1];
        assert_eq!(
            (field.id.as_deref(), field.name.as_str(), field.depth),
            (Some("search"), "Find", 1)
        );
        assert_eq!((field.rect.x, field.rect.y, field.rect.w), (0.1, 0.1, 0.5));
        assert!(parse("{}", (1, 1)).is_none());
    }
}
