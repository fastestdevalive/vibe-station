//! This computer only: the public server's own loopback address.

pub fn origin(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}
