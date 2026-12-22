//! An address the user set up themselves.

/// `https://host[:port]` without a trailing slash or `/mcp`, or `None` when
/// `input` is anything else.
pub fn origin(input: &str) -> Option<String> {
    let url = url::Url::parse(input.trim()).ok()?;
    let bare = url.scheme() == "https"
        && matches!(url.path(), "/" | "/mcp" | "/mcp/")
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    let host = url.host_str()?;
    bare.then(|| match url.port() {
        Some(port) => format!("https://{host}:{port}"),
        None => format!("https://{host}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_origins() {
        assert_eq!(origin(" https://A.com/ ").as_deref(), Some("https://a.com"));
        assert_eq!(
            origin("https://a.com:8443").as_deref(),
            Some("https://a.com:8443")
        );
        // The connector address, as shown in the app.
        assert_eq!(
            origin("https://a.com/mcp/").as_deref(),
            Some("https://a.com")
        );
        for bad in [
            "http://a.com",
            "a.com",
            "https://a.com/other",
            "https://u@a.com",
            "https://a.com?x=1",
        ] {
            assert_eq!(origin(bad), None, "{bad}");
        }
    }
}
