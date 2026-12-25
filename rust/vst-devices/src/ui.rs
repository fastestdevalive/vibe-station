//! The element list shared by the platforms: building one element from pixel or
//! point bounds, and making ids unique. Names and ids are screen content: never
//! log them.

use std::collections::HashMap;

use vst_types::devices::{UiElement, UiRect};

/// Edges of an element in the same unit as the screen size given to [`element`].
#[derive(Clone, Copy, Debug)]
pub(crate) struct Bounds {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

/// `None` when nothing of the element is on the screen.
pub(crate) fn element(
    id: Option<String>,
    name: String,
    role: String,
    bounds: Bounds,
    screen: (u32, u32),
    depth: u32,
) -> Option<UiElement> {
    let (w, h) = (f64::from(screen.0), f64::from(screen.1));
    if w <= 0.0 || h <= 0.0 {
        return None;
    }
    let part = |v: f64, of: f64| (v / of).clamp(0.0, 1.0) as f32;
    let (x1, y1) = (part(bounds.left, w), part(bounds.top, h));
    let (x2, y2) = (part(bounds.right, w), part(bounds.bottom, h));
    (x2 > x1 && y2 > y1).then(|| UiElement {
        id: id.filter(|i| !i.is_empty()),
        name,
        role,
        rect: UiRect {
            x: x1,
            y: y1,
            w: x2 - x1,
            h: y2 - y1,
        },
        depth,
        clickable: false,
        file: None,
        line: None,
    })
}

/// Rewrites depths as the number of listed ancestors, so that the nearest
/// earlier element with a smaller depth is always a true ancestor. Every node
/// goes through [`Ancestors::list`] in tree order, listed or not.
#[derive(Default)]
pub(crate) struct Ancestors(Vec<(u32, bool)>);

impl Ancestors {
    pub fn list(&mut self, depth: u32, element: Option<UiElement>) -> Option<UiElement> {
        while self.0.last().is_some_and(|above| above.0 >= depth) {
            self.0.pop();
        }
        let listed = self.0.iter().filter(|above| above.1).count() as u32;
        self.0.push((depth, element.is_some()));
        element.map(|e| UiElement { depth: listed, ..e })
    }
}

/// Lists repeat an id: the second is `id#2`, the third `id#3`.
pub(crate) fn number_repeats(elements: &mut [UiElement]) {
    let mut seen: HashMap<String, u32> = HashMap::new();
    for element in elements {
        let Some(id) = &mut element.id else { continue };
        let n = seen.entry(id.clone()).or_default();
        *n += 1;
        if *n > 1 {
            *id = format!("{id}#{n}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(id: &str, left: f64) -> Option<UiElement> {
        let bounds = Bounds {
            left,
            top: 0.0,
            right: left + 200.0,
            bottom: 100.0,
        };
        element(
            Some(id.into()),
            String::new(),
            String::new(),
            bounds,
            (1000, 1000),
            0,
        )
    }

    #[test]
    fn clipped_to_the_screen_and_repeats_numbered() {
        assert!(at("row", 1000.0).is_none(), "off screen");
        let mut list: Vec<UiElement> = [at("row", 900.0), at("row", 0.0)]
            .into_iter()
            .flatten()
            .collect();
        number_repeats(&mut list);
        assert!((list[0].rect.w - 0.1).abs() < 1e-6);
        assert_eq!(list[1].id.as_deref(), Some("row#2"));
    }
}
