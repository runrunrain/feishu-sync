//! A disposable, content-addressed negative index. A missing UTF-8 trigram can
//! skip normalizing a document. A possible match always requires exact search.
//! No directory, authorization decision, body, file name or snippet is persisted.
use super::*;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::{collections::HashMap, fs, io::Write, path::Path};
use tempfile::NamedTempFile;

const MAGIC: &[u8] = b"FSKBNG01";
const LIMIT: usize = 32 * 1024 * 1024;
const HOT_LIMIT: usize = 16 << 20;
const MAX_DOCS: usize = 50_000;
const MAX_FILTER: usize = 64 * 1024;
type Key = [u8; 32];

#[derive(Clone, Copy)]
pub enum Flavor {
    Published,
    Raw,
}

#[derive(Default)]
pub struct Index {
    file: Option<PathBuf>,
    filters: HashMap<Key, Vec<u8>>,
    size: usize,
    dirty: bool,
    // This hot tier is memory-only, size-capped and dropped when idle.
    hot: HashMap<Key, Arc<str>>,
    hot_bytes: usize,
}

fn key(text: &str, flavor: Flavor) -> Key {
    let mut hasher = Sha256::new();
    hasher.update([flavor as u8]);
    hasher.update(text.as_bytes());
    hasher.finalize().into()
}
fn bits(bytes: &[u8], len: usize) -> impl Iterator<Item = (usize, u8)> + '_ {
    bytes.windows(3).map(move |w| {
        let v = u32::from_le_bytes([w[0], w[1], w[2], 0]).wrapping_mul(0x9e3779b1);
        let h = (v ^ (v >> 16)) as usize;
        ((h >> 3) & (len - 1), 1u8 << (h & 7))
    })
}
fn make_filter(s: &str) -> Vec<u8> {
    let len = (s.len() / 24).clamp(64, MAX_FILTER).next_power_of_two();
    let mut data = vec![0u8; len];
    for (i, b) in bits(s.as_bytes(), len) {
        data[i] |= b
    }
    data
}
fn possible(filter: &[u8], term: &str) -> bool {
    bits(term.as_bytes(), filter.len()).all(|(i, b)| filter[i] & b != 0)
}

impl Index {
    pub fn open(home: &Path) -> Self {
        let Ok(dir) = home.canonicalize() else {
            return Self::default();
        };
        let file = dir.join("kb-search-index.bin");
        let mut index = Self::default();
        if fs::symlink_metadata(&file)
            .is_ok_and(|m| m.file_type().is_file() && m.len() <= LIMIT as u64)
        {
            if let Ok(data) = files::read(&dir, "kb-search-index.bin", LIMIT as u64) {
                index = Self::decode(&data).unwrap_or_default();
            }
        }
        index.file = Some(file);
        index
    }

    fn decode(data: &[u8]) -> Option<Self> {
        let (payload, sum) = data.split_at_checked(data.len().checked_sub(32)?)?;
        if Sha256::digest(payload).as_slice() != sum {
            return None;
        }
        let mut rest = payload.strip_prefix(MAGIC)?;
        let mut index = Self::default();
        while !rest.is_empty() {
            let key = rest.get(..32)?.try_into().ok()?;
            let len = u32::from_le_bytes(rest.get(32..36)?.try_into().ok()?) as usize;
            if !(64..=MAX_FILTER).contains(&len)
                || !len.is_power_of_two()
                || index.filters.len() >= MAX_DOCS
            {
                return None;
            }
            let (filter, next) = rest[36..].split_at_checked(len)?;
            if index.filters.insert(key, filter.to_vec()).is_some() {
                return None;
            }
            index.size += 36 + len;
            rest = next;
        }
        Some(index)
    }

    // A cache failure cannot make an authorized query fail or change its results.
    pub fn flush(&mut self) {
        if !self.dirty {
            return;
        }
        self.dirty = false;
        if let Some(file) = &self.file {
            let _ = self.write(file);
        }
    }
    fn write(&self, file: &Path) -> Result<()> {
        if fs::symlink_metadata(file).is_ok_and(|m| !m.file_type().is_file()) {
            return Err("unsafe index".into());
        }
        let dir = file.parent().ok_or("cache directory")?;
        let mut tmp = NamedTempFile::new_in(dir)?;
        let mut hash = Sha256::new();
        {
            let mut out = std::io::BufWriter::new(tmp.as_file_mut());
            let mut append = |part: &[u8]| -> std::io::Result<()> {
                hash.update(part);
                out.write_all(part)
            };
            append(MAGIC)?;
            for (key, filter) in &self.filters {
                append(key)?;
                append(&(filter.len() as u32).to_le_bytes())?;
                append(filter)?;
            }
            out.write_all(&hash.finalize())?;
            out.flush()?;
        }
        tmp.persist(file)?;
        Ok(())
    }

    pub fn reset(&mut self) {
        *self = Self {
            file: self.file.take(),
            ..Self::default()
        };
    }

    pub fn release_hot(&mut self) {
        self.hot = HashMap::new();
        self.hot_bytes = 0;
    }
    pub fn candidate(&mut self, text: &str, flavor: Flavor, terms: &[&str]) -> Option<Arc<str>> {
        let normalize = || match flavor {
            Flavor::Raw => text.to_lowercase(),
            Flavor::Published => reader::norm(text),
        };
        if terms.is_empty() {
            return None;
        }
        if text.len() < 256 {
            return Some(normalize().into());
        }
        let digest = key(text, flavor);
        let make = match self.filters.get(&digest) {
            Some(filter) if !terms.iter().any(|term| possible(filter, term)) => return None,
            Some(_) => false,
            None => true,
        };
        if let Some(hit) = self.hot.get(&digest) {
            return Some(hit.clone());
        }
        let normalized: Arc<str> = normalize().into();
        if make && self.filters.len() < MAX_DOCS && self.size + 100 + MAGIC.len() + 32 <= LIMIT {
            let filter = make_filter(&normalized);
            if self.size + 36 + filter.len() + MAGIC.len() + 32 <= LIMIT {
                self.size += 36 + filter.len();
                self.filters.insert(digest, filter);
                self.dirty = true;
            }
        }
        if self.hot_bytes + normalized.len() <= HOT_LIMIT && self.hot.len() < MAX_DOCS {
            self.hot_bytes += normalized.len();
            self.hot.insert(digest, normalized.clone());
        }
        Some(normalized)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn durable_bounded_and_disposable() {
        let home = tempfile::tempdir().unwrap();
        let body = "数字 ＡＢ 关键字\n".repeat(120);
        let mut index = Index::open(home.path());
        assert!(index
            .candidate(&body, Flavor::Published, &["ab 关键字"])
            .unwrap()
            .contains("ab 关键字"));
        index.flush();
        let file = home.path().join("kb-search-index.bin");
        let bytes = fs::read(&file).unwrap();
        assert!(!bytes.windows(6).any(|w| w == "关键".as_bytes()));
        let mut restored = Index::open(home.path());
        assert_eq!(restored.filters.len(), 1);
        assert!(restored
            .candidate(&body, Flavor::Published, &["unrelated"])
            .is_none());
        assert!(restored
            .candidate(&body, Flavor::Published, &["ab 关键字"])
            .is_some());
        assert!(restored.candidate(&body, Flavor::Raw, &["ａｂ"]).is_some());
        assert!(restored
            .candidate(&body.replace("数字", "变化"), Flavor::Published, &["变化"])
            .is_some());
        fs::write(&file, &bytes[1..]).unwrap();
        assert!(Index::open(home.path()).filters.is_empty());
    }
    #[test]
    fn filters_never_lose_substrings() {
        let s = "this is a 中文非ASCII test ß 科技 🚀".repeat(80);
        let filter = make_filter(&s);
        for (at, _) in s.char_indices() {
            assert!(possible(
                &filter,
                &s[at..].chars().take(10).collect::<String>()
            ));
        }
    }
}
