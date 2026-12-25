//! Rewrite a dev server's CSP so the injected bridge runs (and its screenshots
//! can load `data:` images) while the app's own scripts behave as before.

/// One `Content-Security-Policy` header value (possibly a comma-separated list
/// of policies) after rewriting.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Rewritten {
    /// `None`: drop the header.
    pub value: Option<String>,
    /// Whether the nonce was added to a policy.
    pub used_nonce: bool,
}

pub(crate) fn rewrite_csp(value: &str, nonce: &str) -> Rewritten {
    let mut used_nonce = false;
    let policies: Vec<String> = value
        .split(',')
        .filter_map(|policy| {
            let (policy, used) = rewrite_policy(policy, nonce);
            used_nonce |= used;
            (!policy.is_empty()).then_some(policy)
        })
        .collect();
    Rewritten {
        value: (!policies.is_empty()).then(|| policies.join(", ")),
        used_nonce,
    }
}

fn rewrite_policy(policy: &str, nonce: &str) -> (String, bool) {
    let mut directives: Vec<Vec<&str>> = policy
        .split(';')
        .map(|d| d.split_whitespace().collect::<Vec<_>>())
        .filter(|d| {
            d.first()
                .is_some_and(|name| !name.eq_ignore_ascii_case("frame-ancestors"))
        })
        .collect();
    let position = |name: &str| {
        directives
            .iter()
            .position(|d| d[0].eq_ignore_ascii_case(name))
    };
    let script = position("script-src-elem").or_else(|| position("script-src"));
    let effective = script.or_else(|| position("default-src"));
    let token = format!("'nonce-{nonce}'");
    let mut added = false;
    let mut extra: Vec<&str> = Vec::new();
    if let Some(i) = effective {
        let sources: Vec<String> = directives[i][1..]
            .iter()
            .map(|s| s.to_ascii_lowercase())
            .collect();
        let inline_allowed = sources.iter().any(|s| s == "'unsafe-inline'")
            && !sources.iter().any(|s| {
                s.starts_with("'nonce-") || s.starts_with("'sha") || s == "'strict-dynamic'"
            });
        if !inline_allowed {
            added = true;
            let not_none = |s: &&str| !s.eq_ignore_ascii_case("'none'");
            if script.is_some() {
                directives[i].retain(not_none);
                directives[i].push(&token);
            } else {
                extra.push("script-src");
                extra.extend(directives[i][1..].iter().copied().filter(not_none));
                extra.push(&token);
            }
        }
    }
    if !extra.is_empty() {
        directives.push(extra);
    }
    allow_data_images(&mut directives);
    let policy = directives
        .iter()
        .map(|d| d.join(" "))
        .collect::<Vec<_>>()
        .join("; ");
    (policy, added)
}

/// Screenshots and element picks draw through `data:` images.
fn allow_data_images(directives: &mut Vec<Vec<&str>>) {
    let position = |name: &str| {
        directives
            .iter()
            .position(|d| d[0].eq_ignore_ascii_case(name))
    };
    let (images, default) = (position("img-src"), position("default-src"));
    let Some(from) = images.or(default) else {
        return;
    };
    if directives[from][1..]
        .iter()
        .any(|s| s.eq_ignore_ascii_case("data:"))
    {
        return;
    }
    let mut sources = vec!["img-src"];
    sources.extend(
        directives[from][1..]
            .iter()
            .copied()
            .filter(|s| !s.eq_ignore_ascii_case("'none'")),
    );
    sources.push("data:");
    match images {
        Some(i) => directives[i] = sources,
        None => directives.push(sources),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_touches_what_blocks_the_bridge() {
        for (input, want) in [
            // No effective directive: nothing is added.
            ("object-src 'none'", Some("object-src 'none'")),
            (
                "script-src 'self' 'unsafe-inline'",
                Some("script-src 'self' 'unsafe-inline'"),
            ),
            (
                "default-src 'self' 'unsafe-inline'",
                Some("default-src 'self' 'unsafe-inline'; img-src 'self' 'unsafe-inline' data:"),
            ),
            (
                "script-src 'unsafe-inline' 'strict-dynamic'",
                Some("script-src 'unsafe-inline' 'strict-dynamic' 'nonce-N'"),
            ),
            ("script-src 'none'", Some("script-src 'nonce-N'")),
            (
                "script-src-elem 'self'; script-src 'self'; script-src-attr 'none'",
                Some("script-src-elem 'self' 'nonce-N'; script-src 'self'; script-src-attr 'none'"),
            ),
            (
                "default-src 'none'",
                Some("default-src 'none'; script-src 'nonce-N'; img-src data:"),
            ),
            ("img-src 'self'", Some("img-src 'self' data:")),
            ("img-src data: *", Some("img-src data: *")),
            (
                "default-src 'self', img-src *",
                Some("default-src 'self'; script-src 'self' 'nonce-N'; img-src 'self' data:, img-src * data:"),
            ),
            ("frame-ancestors 'none'", None),
        ] {
            assert_eq!(rewrite_csp(input, "N").value.as_deref(), want, "{input}");
        }
    }
}
