//! Read only regular files under a canonical root. Resolve the allowlisted name
//! again on each access, including cache hits. No caller-supplied absolute paths.
use super::*;
use std::{fs, io::Read, path::Path};

fn invalid(part: &str) -> bool {
    let device = part
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    part.is_empty()
        || matches!(part, "." | "..")
        || part.contains(['\\', ':', '\0'])
        || matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((device.starts_with("COM") || device.starts_with("LPT"))
            && device.len() == 4
            && matches!(device.as_bytes()[3], b'1'..=b'9'))
}

pub fn inside(base: &Path, relative: &str) -> Result<PathBuf> {
    let mut path = base.to_owned();
    for part in relative.split('/') {
        if invalid(part) {
            return Err("invalid path".into());
        }
        path.push(part);
        if fs::symlink_metadata(&path)?.is_symlink() {
            return Err("link".into());
        }
    }
    let real = path.canonicalize()?;
    if !real.starts_with(base) {
        return Err("outside".into());
    }
    Ok(real)
}

pub fn open(base: &Path, name: &str, limit: u64) -> Result<fs::File> {
    let path = inside(base, name)?;
    if !path.is_file() {
        return Err("not file".into());
    }
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > limit {
        return Err("file size".into());
    }
    Ok(file)
}

pub fn read(base: &Path, name: &str, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    open(base, name, limit)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err("file grew".into());
    }
    Ok(bytes)
}
