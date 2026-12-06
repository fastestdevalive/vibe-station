//! Content-verified, resumable cache. HTTP is injected by the caller.
use crate::model::ModelFile;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

/// The transport must enforce HTTPS for redirects as well as the original URL.
/// A resumed response must report its actual starting byte, or zero when the
/// server ignores Range. The body must be bounded by the HTTP implementation.
pub struct Response<R> {
    pub start: u64,
    pub body: R,
}
pub trait Transport {
    type Body: Read;
    /// # Errors
    /// Returns transport or response validation errors.
    fn get(&self, url: &str, offset: u64) -> io::Result<Response<Self::Body>>;
}

fn verified(path: &Path, file: &ModelFile) -> io::Result<bool> {
    let mut input = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    if input.metadata()?.len() != file.length {
        return Ok(false);
    }
    let mut hash = Sha256::new();
    let mut buf = [0; 16384];
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    let checksummed = hash.finalize();
    Ok(checksummed
        .iter()
        .zip(file.sha256.as_bytes().chunks_exact(2))
        .all(|(byte, expected)| {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            expected == [HEX[(byte >> 4) as usize], HEX[(byte & 15) as usize]]
        }))
}

/// Returns a path only after verifying its exact size and hash. Callers must
/// serialize downloads for the same cache directory across processes.
///
/// # Errors
/// Returns an error when the pin is invalid, an I/O operation fails, or the
/// response cannot be verified against the pinned length and SHA-256.
pub fn load<T: Transport>(root: &Path, file: &ModelFile, transport: &T) -> io::Result<PathBuf> {
    // Defend this public boundary even if the caller did not parse a manifest.
    if file.name.is_empty()
        || file.name == "."
        || file.name == ".."
        || !file
            .name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        || !file.url.starts_with("https://")
        || file.sha256.len() != 64
        || !file
            .sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || file.length == 0
        || file.length == u64::MAX
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid model file",
        ));
    }
    fs::create_dir_all(root)?;
    let final_path = root.join(format!("{}-{}", file.sha256, file.name));
    let partial = root.join(format!("{}-{}.partial", file.sha256, file.name));
    if verified(&final_path, file)? {
        return Ok(final_path);
    }
    let mut offset = match fs::metadata(&partial) {
        Ok(meta) => meta.len(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => 0,
        Err(error) => return Err(error),
    };
    if offset > file.length {
        fs::remove_file(&partial)?;
        offset = 0;
    }
    if offset == file.length && verified(&partial, file)? {
        fs::rename(&partial, &final_path)?;
        return Ok(final_path);
    }
    if offset == file.length {
        fs::remove_file(&partial)?;
        offset = 0;
    }
    let mut response = transport.get(&file.url, offset)?;
    if response.start != offset && response.start != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "incorrect range response",
        ));
    }
    let mut out = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(response.start == 0)
        .append(response.start != 0)
        .open(&partial)?;
    let remaining = file.length - response.start;
    let copied = io::copy(&mut response.body.by_ref().take(remaining + 1), &mut out)?;
    out.flush()?;
    if copied > remaining {
        drop(out);
        fs::remove_file(&partial)?;
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "model response too large",
        ));
    }
    if copied != remaining {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "incomplete model response",
        ));
    }
    drop(out);
    if !verified(&partial, file)? {
        fs::remove_file(&partial)?;
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "model checksum mismatch",
        ));
    }
    fs::rename(&partial, &final_path)?;
    Ok(final_path)
}

#[cfg(test)]
mod tests {
    use crate::{loader, model};
    use std::{
        io::{self, Cursor},
        sync::Mutex,
    };
    struct Transport(Mutex<Vec<u64>>);
    impl loader::Transport for Transport {
        type Body = Cursor<Vec<u8>>;
        fn get(&self, _: &str, offset: u64) -> io::Result<loader::Response<Self::Body>> {
            self.0.lock().unwrap().push(offset);
            Ok(loader::Response {
                start: offset,
                body: Cursor::new(b"abc"[usize::try_from(offset).unwrap()..].to_vec()),
            })
        }
    }
    #[test]
    fn fixture_resume_and_verified_cache() {
        let manifest = model::Manifest::parse(include_str!("../data/fixture.toml")).unwrap();
        assert!(!manifest.production_ready);
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let f = &manifest.files[0];
        std::fs::write(root.join(format!("{}-{}.partial", f.sha256, f.name)), b"a").unwrap();
        let t = Transport(Mutex::new(vec![]));
        let path = loader::load(root, f, &t).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abc");
        assert_eq!(loader::load(root, f, &t).unwrap(), path);
        assert_eq!(*t.0.lock().unwrap(), vec![1]);
        std::fs::write(&path, b"bad").unwrap();
        assert_eq!(loader::load(root, f, &t).unwrap(), path);
        assert_eq!(std::fs::read(path).unwrap(), b"abc");
        assert_eq!(*t.0.lock().unwrap(), vec![1, 0]);
    }

    #[test]
    fn rejects_bad_checksum_without_publishing() {
        let manifest = model::Manifest::parse(include_str!("../data/fixture.toml")).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let mut file = manifest.files[0].clone();
        file.sha256 = "0".repeat(64);
        let transport = Transport(Mutex::new(vec![]));
        let error = loader::load(temp.path(), &file, &transport).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 0);
    }
    #[test]
    fn rejects_bad_manifest() {
        assert!(
            model::Manifest::parse("format_version=1\nproduction_ready=false\nfiles=[]").is_err()
        );
    }
}
