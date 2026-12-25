//! Stream individual OOXML parts straight from the bounded ZIP. No filesystem
//! extraction, entity declarations, external targets or formula execution.
use super::*;
use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use std::io::{BufReader, Cursor, Read};
use zip::ZipArchive;

pub enum Node<'a> {
    Open(&'a BytesStart<'a>),
    Close,
    Text(&'a str),
}
pub fn attr(node: &BytesStart<'_>, key: &[u8]) -> Result<Option<String>> {
    Ok(node
        .try_get_attribute(key)?
        .map(|a| a.unescape_value().map(|v| v.into_owned()))
        .transpose()?)
}
pub fn require(node: &BytesStart<'_>, key: &[u8]) -> Result<String> {
    attr(node, key)?.ok_or_else(|| "missing attribute".into())
}

const EXPANDED: u64 = 256 << 20;
pub struct Package<'a> {
    zip: ZipArchive<Cursor<&'a [u8]>>,
    remaining: u64,
    pub media: HashMap<String, usize>,
}

impl<'a> Package<'a> {
    pub fn open(bytes: &'a [u8]) -> ToolResult<Self> {
        let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(|_| {
            problem(
                "invalid_archive",
                "Excel 文件的 ZIP 结构无法解析；可使用 raw_read 查看已有文本和 CSV。",
            )
        })?;
        let too_large = || {
            problem(
                "expanded_too_large",
                "Excel 解压内容超过读取上限；可使用 raw_read 查看已有文本和 CSV。",
            )
        };
        if zip.len() > 10_000 {
            return Err(too_large());
        }
        let mut remaining = EXPANDED;
        for i in 0..zip.len() {
            let part = zip.by_index_raw(i).map_err(|_| {
                problem(
                    "invalid_archive",
                    "Excel 文件的 ZIP 结构无法解析；可使用 raw_read 查看已有文本和 CSV。",
                )
            })?;
            remaining = remaining.checked_sub(part.size()).ok_or_else(too_large)?;
        }
        if zip.index_for_name("[Content_Types].xml").is_none()
            || zip.index_for_name("xl/workbook.xml").is_none()
        {
            return Err(problem(
                "invalid_archive",
                "Excel 文件缺少必要的工作簿结构。",
            ));
        }
        // ExcelJS image ids are the media part order in the original archive.
        static MEDIA: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^xl/media/[a-zA-Z0-9]+[.][a-zA-Z0-9]{3,4}$").unwrap());
        let media = zip
            .file_names()
            .filter(|s| MEDIA.is_match(s))
            .enumerate()
            .map(|(i, s)| (s.to_string(), i))
            .collect();
        Ok(Self {
            media,
            zip,
            remaining: EXPANDED,
        })
    }

    pub fn picture(&mut self, name: &str) -> Result<Option<Vec<u8>>> {
        if !self.media.contains_key(name) {
            return Err("not media".into());
        }
        let part = self.zip.by_name(name)?;
        let size = part.size();
        if size > 20 << 20 {
            return Ok(None);
        }
        self.remaining = self.remaining.checked_sub(size).ok_or("media size")?;
        let mut data = Vec::with_capacity(size as usize);
        part.take(size + 1).read_to_end(&mut data)?;
        if data.len() != size as usize {
            return Err("media size".into());
        }
        Ok(Some(data))
    }

    pub fn has(&self, name: &str) -> bool {
        self.zip.index_for_name(name).is_some()
    }

    pub fn visit(
        &mut self,
        name: &str,
        mut consume: impl FnMut(&[u8], Node<'_>) -> Result<()>,
    ) -> Result<()> {
        let part = self.zip.by_name(name)?;
        let size = part.size();
        self.remaining = self.remaining.checked_sub(size).ok_or("expanded limit")?;
        let mut reader = Reader::from_reader(BufReader::new(part.take(size + 1)));
        reader.config_mut().expand_empty_elements = true;
        let mut buf = Vec::new();
        let mut depth = 0usize;
        let mut root = false;
        loop {
            match reader.read_event_into(&mut buf)? {
                Event::Start(e) => {
                    if depth == 0 && root {
                        return Err("duplicate root".into());
                    }
                    root = true;
                    depth += 1;
                    if depth > 128 {
                        return Err("deep XML".into());
                    }
                    consume(e.local_name().as_ref(), Node::Open(&e))?;
                }
                Event::End(e) => {
                    depth = depth.checked_sub(1).ok_or("unbalanced XML")?;
                    consume(e.local_name().as_ref(), Node::Close)?;
                }
                Event::Text(e) => consume(b"", Node::Text(&e.xml_content()?))?,
                Event::CData(e) => consume(b"", Node::Text(&e.decode()?))?,
                Event::GeneralRef(e) => {
                    let escaped = format!("&{};", e.decode()?);
                    consume(b"", Node::Text(&quick_xml::escape::unescape(&escaped)?))?;
                }
                Event::DocType(_) => return Err("DTD".into()),
                Event::Eof => break,
                _ => {}
            }
            buf.clear();
        }
        if !root || depth != 0 || reader.buffer_position() != size {
            return Err("truncated XML".into());
        }
        Ok(())
    }

    pub fn relationships(&mut self, owner: &str) -> Result<HashMap<String, Relationship>> {
        let (dir, part) = owner.rsplit_once('/').ok_or("owner")?;
        let name = format!("{dir}/_rels/{part}.rels");
        let mut map = HashMap::new();
        if !self.has(&name) {
            return Ok(map);
        }
        self.visit(&name, |tag, node| {
            if let (b"Relationship", Node::Open(r)) = (tag, node) {
                let id = require(r, b"Id")?;
                let kind = require(r, b"Type")?;
                let target = require(r, b"Target")?;
                let external = attr(r, b"TargetMode")?.as_deref() == Some("External");
                if map.len() >= 100_000
                    || map
                        .insert(
                            id,
                            Relationship {
                                kind,
                                target,
                                external,
                            },
                        )
                        .is_some()
                {
                    return Err("relations limit".into());
                }
            }
            Ok(())
        })?;
        Ok(map)
    }
}

pub struct Relationship {
    kind: String,
    pub target: String,
    external: bool,
}
impl Relationship {
    pub fn internal(&self, owner: &str, kind: &str) -> Result<String> {
        if self.external || !self.kind.ends_with(kind) || self.target.contains([':', '\\', '\0']) {
            return Err("invalid relation".into());
        }
        let mut path: Vec<&str> = if self.target.starts_with('/') {
            vec![]
        } else {
            owner
                .rsplit_once('/')
                .ok_or("owner")?
                .0
                .split('/')
                .collect()
        };
        for s in self.target.split('/') {
            match s {
                "" | "." => {}
                ".." => {
                    path.pop().ok_or("path")?;
                }
                s => path.push(s),
            }
        }
        if path.first() != Some(&"xl") {
            return Err("relation outside xl".into());
        }
        Ok(path.join("/"))
    }
    pub fn link(&self) -> Result<&str> {
        if !self.kind.ends_with("/hyperlink") {
            return Err("not hyperlink".into());
        }
        Ok(&self.target)
    }
}
