//! Only an exact, registered sibling of the source Markdown may be opened.
//! Authenticate the file again before reusing the last parsed workbook.
mod format;
mod query;
mod sheet;
mod xml;
use super::*;
use engine::{invalid, number, ToolError, ToolResult};
use raw::catalog::{placeholder, Catalog, Entry};
use regex::Regex;
use sha2::{Digest, Sha256};
use sheet::{Sheet, Strings};
use std::{collections::HashMap, sync::LazyLock};
use xml::{attr, require, Node, Package};

struct Book {
    sheets: Vec<Sheet>,
    mixed: bool,
}
struct Cached {
    digest: String,
    book: Book,
}
#[derive(Default)]
pub struct Cache(Option<Cached>);

fn problem(reason: &str, message: &str) -> ToolError {
    ToolError::new("raw_workbook_unreadable", message).reason(reason)
}
fn unsupported() -> ToolError {
    problem(
        "unsupported_format",
        "工作簿包含当前原生阅读器不支持的格式，请使用桌面兼容阅读器。",
    )
    .compatibility()
}

fn bytes(c: &Catalog, e: &Entry) -> ToolResult<Vec<u8>> {
    static HEADER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?m)^\s+source_workbook:\s*("[^\n]+")\s*$"#).unwrap());
    static MARKER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)^\s+source_workbook\s*:").unwrap());
    let header = e
        .header(&c.root, 8 << 20)
        .map_err(|_| ToolError::new("raw_unreadable", "源文档不可读取，请重新同步后重试"))?;
    if placeholder(&header) {
        return Err(ToolError::new(
            "raw_workbook_unavailable",
            "此来源只有飞书权限受限占位内容，没有可读取的工作簿或原文。",
        )
        .reason("permission_denied_placeholder"));
    }
    if !MARKER.is_match(&header) {
        return Err(ToolError::new(
            "raw_workbook_unavailable",
            "此源文档没有可用的已纳管 Excel；可使用 raw_read 阅读现有文本和 CSV。",
        ));
    }
    let unsafe_path = || {
        problem(
            "missing_or_unsafe_path",
            "已登记的 Excel 路径无效或文件不可读取；可使用 raw_read 查看已有文本和 CSV。",
        )
    };
    let name = HEADER
        .captures(&header)
        .and_then(|m| serde_json::from_str::<String>(&m[1]).ok())
        .ok_or_else(unsafe_path)?;
    let (prefix, basename) = e
        .path
        .rsplit_once('/')
        .map_or((String::new(), e.path.as_str()), |(dir, base)| {
            (format!("{dir}/"), base)
        });
    let stem = if basename.to_ascii_lowercase().ends_with(".md") {
        &basename[..basename.len() - 3]
    } else {
        basename
    };
    if name != format!("{stem}.xlsx") || name.contains(['/', '\\']) {
        return Err(unsafe_path());
    }
    let rel = format!("{prefix}{name}");
    let file = files::inside(&c.root, &rel).map_err(|_| unsafe_path())?;
    let missing = || {
        problem(
            "missing_or_unreadable",
            "已登记的 Excel 文件缺失或不可读取；可使用 raw_read 查看已有文本和 CSV。",
        )
    };
    let meta = file.metadata().map_err(|_| missing())?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(problem("invalid_file", "Excel 文件为空或不是普通文件。"));
    }
    if meta.len() > 64 << 20 {
        return Err(problem(
            "file_too_large",
            "Excel 文件超过 64 MiB 读取上限；可使用 raw_read 查看已有文本和 CSV。",
        ));
    }
    files::read(&c.root, &rel, 64 << 20).map_err(|_| missing())
}

impl Book {
    fn parse(pkg: &mut Package<'_>) -> Result<Self> {
        let owner = "xl/workbook.xml";
        let relations = pkg.relationships(owner)?;
        let mut parts = vec![];
        let mut date1904 = false;
        pkg.visit(owner, |tag, node| {
            match (tag, node) {
                (b"workbookPr", Node::Open(e)) => {
                    date1904 = matches!(attr(e, b"date1904")?.as_deref(), Some("1" | "true"))
                }
                (b"sheet", Node::Open(e)) => {
                    if parts.len() >= 4096 {
                        return Err("sheet count".into());
                    }
                    let rel = relations
                        .get(&require(e, b"r:id")?)
                        .ok_or("missing sheet")?;
                    let part = rel.internal(owner, "/worksheet")?;
                    let state = attr(e, b"state")?.unwrap_or_else(|| "visible".into());
                    parts.push((part, require(e, b"name")?, state))
                }
                _ => {}
            }
            Ok(())
        })?;
        let styles = format::Styles::read(pkg, date1904)?;
        let strings = Strings::read(pkg)?;
        let mut sheets = vec![];
        let mut remaining = 1_000_000;
        for (part, name, state) in parts {
            sheets.push(Sheet::parse(
                pkg,
                &part,
                name,
                state,
                &strings,
                &styles,
                &mut remaining,
            )?);
        }
        Ok(Self {
            sheets,
            mixed: strings.mixed,
        })
    }
}

impl Cache {
    fn load(&mut self, c: &Catalog, e: &Entry) -> ToolResult<(Vec<u8>, &Cached)> {
        let data = bytes(c, e)?;
        let digest = hex::encode(Sha256::digest(&data));
        if !self.0.as_ref().is_some_and(|cache| cache.digest == digest) {
            self.0 = None;
            let mut pkg = Package::open(&data)?;
            let book = Book::parse(&mut pkg).map_err(|_| unsupported())?;
            if book.sheets.is_empty() {
                return Err(problem(
                    "empty_workbook",
                    "Excel 工作簿没有可读取的工作表。",
                ));
            }
            self.0 = Some(Cached {
                digest: digest.clone(),
                book,
            });
        }
        Ok((data, self.0.as_ref().unwrap()))
    }

    // Accept only images in worksheet drawing relationships. The caller
    // cannot name an arbitrary ZIP member, even one under xl/media.
    pub fn pictures(
        &mut self,
        c: &Catalog,
        e: &Entry,
        only: Option<(usize, usize)>,
        mut visit: impl FnMut(&str, &str, Option<&[u8]>) -> ToolResult<()>,
    ) -> ToolResult<()> {
        let (data, loaded) = self.load(c, e)?;
        let mut package = Package::open(&data)?;
        for (index, sheet) in loaded.book.sheets.iter().enumerate() {
            let mut seen = std::collections::HashSet::new();
            for (id, part) in &sheet.images {
                if !seen.insert(id) || only.is_some_and(|pair| pair != (index, *id)) {
                    continue;
                }
                let bytes = package.picture(part).map_err(|_| unsupported())?;
                visit(
                    &format!("workbook:{index}:{id}"),
                    &sheet.name,
                    bytes.as_deref(),
                )?;
            }
        }
        Ok(())
    }

    pub fn call(
        &mut self,
        c: &Catalog,
        e: &Entry,
        name: &str,
        args: &Value,
        budget: usize,
    ) -> ToolResult<Value> {
        let (data, loaded) = self.load(c, e)?;
        let digest = loaded.digest.clone();
        let book = &loaded.book;
        drop(data);
        let mut base = c.base();
        raw::extend(&mut base, e.fields());
        base["contentHash"] = json!(raw::check_hash(
            args,
            "contentHash",
            digest,
            "Excel 文件已变化，请从第一页重新读取"
        )?);
        base["note"]=json!("来自本地已纳管 Excel；公式使用文件中的缓存结果，不重新计算。图表或形状不转换为单元格。");
        if book.mixed {
            base["workbookCompatibility"] = json!("mixed_shared_string_prefix")
        }
        book.query(name, args, base, budget)
    }
}
