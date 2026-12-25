//! Read only local image references actually present in an authorized source.
//! No HTTP fetches, filesystem enumeration of the KB, or vision requests.
use super::*;
use ::time::{format_description::well_known::Rfc3339, OffsetDateTime};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use percent_encoding::percent_decode_str;
use regex::Regex;
use std::{
    collections::{HashMap, HashSet},
    fs,
    sync::LazyLock,
};

const MAX_BYTES: usize = 4 << 20;
const HASH_LIMIT: usize = 20 << 20;
fn unavailable(message: &str) -> ToolError {
    ToolError::new("raw_image_unavailable", message)
}
fn mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

fn cached(cache: &Path, hash: &str) -> Option<String> {
    let bucket = files::inside(cache, &hash[..2]).ok()?;
    let load = |name: &str| {
        let bytes = files::read(&bucket, name, 1 << 20).ok()?;
        let value: Value = serde_json::from_slice(&bytes).ok()?;
        if value["imageHash"] != hash {
            return None;
        }
        let text = value["text"].as_str()?.trim();
        if text.is_empty() {
            return None;
        }
        let time = value["createdAt"]
            .as_str()
            .and_then(|s| OffsetDateTime::parse(s, &Rfc3339).ok())
            .map(|v| v.unix_timestamp_nanos())
            .or_else(|| {
                bucket
                    .join(name)
                    .metadata()
                    .ok()?
                    .modified()
                    .ok()?
                    .duration_since(std::time::UNIX_EPOCH)
                    .ok()
                    .map(|d| d.as_nanos() as i128)
            })
            .unwrap_or(0);
        Some((time, text.to_string()))
    };
    if let Some((_, text)) = load(&format!("{hash}.json")) {
        return Some(text);
    }
    fs::read_dir(&bucket)
        .ok()?
        .flatten()
        .filter_map(|item| {
            let name = item.file_name().into_string().ok()?;
            let key = name
                .strip_prefix(hash)?
                .strip_prefix('.')?
                .strip_suffix(".json")?;
            if key.len() != 12
                || !key
                    .bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            {
                return None;
            }
            load(&name)
        })
        .max_by_key(|(t, _)| *t)
        .map(|(_, s)| s)
}

// Match extractImageRefs' balanced Markdown destinations. Quotes after a space
// are optional titles. Only the returned source strings can be selected.
fn closing(input: &[u8], start: usize, left: u8, right: u8) -> Option<usize> {
    let mut depth = 1;
    let mut at = start;
    while at < input.len() {
        let b = input[at];
        if b == b'\\' {
            at += 2;
            continue;
        }
        if b == left {
            depth += 1
        }
        if b == right {
            depth -= 1;
            if depth == 0 {
                return Some(at);
            }
        }
        at += 1
    }
    None
}
fn refs(body: &str) -> ToolResult<Vec<(String, Option<String>)>> {
    static TITLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\s+(?:"[^"]*"|'[^']*')$"#).unwrap());
    static ESC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\\([()\\])").unwrap());
    static TAG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)<(?:img|image)\b[^>]*>").unwrap());
    static SRC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)(?:src|token)\s*=\s*(?:"([^"']+)"|'([^"']+)')"#).unwrap()
    });
    static ALT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"!\[([^\]]*)\]\(\s*([^\s)]+)").unwrap());
    let mut seen = HashSet::new();
    let mut found = vec![];
    let mut push = |src: &str| -> ToolResult<()> {
        let src = src.trim().replace("&amp;", "&");
        let lower = src.to_ascii_lowercase();
        if src.is_empty()
            || ["http:", "https:", "file:", "mailto:", "data:", "#", "/"]
                .iter()
                .any(|p| lower.starts_with(p))
        {
            return Ok(());
        }
        if found.len() >= 10000 {
            return Err(unavailable("图片引用数量超过上限"));
        }
        if seen.insert(src.clone()) {
            found.push(src)
        }
        Ok(())
    };
    let mut start = 0;
    let mut work = 0;
    while let Some(open) = body[start..].find("![") {
        start += open + 2;
        let input = body.as_bytes();
        let close = closing(input, start, b'[', b']').unwrap_or(input.len());
        work += close - start;
        if work > body.len().saturating_mul(4) {
            return Err(unavailable("图片引用格式无效"));
        }
        if input.get(close + 1) != Some(&b'(') {
            continue;
        }
        let from = close + 2;
        let end = closing(input, from, b'(', b')').unwrap_or(input.len());
        work += end - from;
        if end == input.len() {
            continue;
        }
        let dest = TITLE.replace(body[from..end].trim(), "");
        let dest = dest
            .strip_prefix('<')
            .and_then(|s| s.strip_suffix('>'))
            .unwrap_or(&dest);
        push(&ESC.replace_all(dest, "$1"))?;
        start = end + 1;
    }
    for tag in TAG.find_iter(body) {
        if let Some(m) = SRC.captures(tag.as_str()) {
            push(m.get(1).or_else(|| m.get(2)).unwrap().as_str())?
        }
    }
    let mut alts = HashMap::new();
    for m in ALT.captures_iter(body) {
        if !m[1].is_empty() {
            alts.entry(m[2].to_string())
                .or_insert_with(|| m[1].to_string());
        }
    }
    Ok(found
        .into_iter()
        .map(|s| {
            let alt = alts.remove(&s);
            (s, alt)
        })
        .collect())
}

fn image_path(c: &Catalog, e: &Entry, src: &str) -> Option<String> {
    for (i, b) in src.bytes().enumerate() {
        if b == b'%'
            && !src
                .as_bytes()
                .get(i + 1..i + 3)
                .is_some_and(|s| s.iter().all(u8::is_ascii_hexdigit))
        {
            return None;
        }
    }
    let decoded = percent_decode_str(src).decode_utf8().ok()?;
    if decoded.starts_with('/')
        || decoded.contains(['\\', ':', '\0'])
        || decoded.split('/').any(|s| s == "..")
    {
        return None;
    }
    let name = decoded
        .split('/')
        .filter(|s| !matches!(*s, "" | "."))
        .collect::<Vec<_>>()
        .join("/");
    if name.is_empty() {
        return None;
    }
    let prefix = &e.path[..e.path.rfind('/').map_or(0, |i| i + 1)];
    let rel = format!("{prefix}{name}");
    files::inside(&c.root, &rel).ok().map(|_| rel)
}

struct Images<'a> {
    c: &'a Catalog,
    cache: Option<PathBuf>,
    books: &'a mut workbook::Cache,
}
impl Images<'_> {
    fn info(
        &self,
        src: &str,
        alt: Option<&str>,
        sheet: Option<&str>,
        bytes: Option<&[u8]>,
    ) -> Value {
        describe(self.cache.as_deref(), src, alt, sheet, bytes)
    }
    fn document(&self, e: &Entry, src: &str, alt: Option<&str>) -> Value {
        let mut info = json!({"src":src,"origin":"document","available":false});
        if let Some(alt) = alt {
            info["alt"] = json!(alt)
        }
        let Some(rel) = image_path(self.c, e, src) else {
            info["reason"] = json!("missing_or_outside_root");
            return info;
        };
        if let Ok(meta) = self.c.root.join(&rel).metadata() {
            if !meta.is_file() {
                info["reason"] = json!("not_file");
                return info;
            }
            if meta.len() > HASH_LIMIT as u64 {
                return self.info(src, alt, None, None);
            }
        }
        match files::read(&self.c.root, &rel, HASH_LIMIT as u64) {
            Ok(bytes) => self.info(src, alt, None, Some(&bytes)),
            Err(_) => {
                info["reason"] = json!("unreadable");
                info
            }
        }
    }
    fn list(&mut self, e: &Entry, body: &str) -> ToolResult<(Vec<Value>, &'static str)> {
        let mut images = vec![];
        let mut size = 0;
        let mut add = |image: Value| {
            size += image.to_string().len();
            if size > 32 << 20 {
                return Err(unavailable("图片清单超过上限"));
            }
            images.push(image);
            Ok(())
        };
        for (src, alt) in refs(body)? {
            add(self.document(e, &src, alt.as_deref()))?
        }
        let cache = self.cache.as_deref();
        let status = match self.books.pictures(self.c, e, None, |src, sheet, bytes| {
            add(describe(cache, src, None, Some(sheet), bytes))
        }) {
            Ok(()) => "checked",
            Err(err) if err.detail["code"] == "raw_workbook_unavailable" => "not_available",
            Err(err) if err.detail["code"] == "raw_image_unavailable" || err.compatibility => {
                return Err(err)
            }
            Err(_) => "unreadable",
        };
        Ok((images, status))
    }
}

fn describe(
    cache: Option<&Path>,
    src: &str,
    alt: Option<&str>,
    sheet: Option<&str>,
    bytes: Option<&[u8]>,
) -> Value {
    let mut info = if let Some(name) = sheet {
        json!({"src":src,"origin":"workbook","sheet":name,"available":false})
    } else {
        json!({"src":src,"origin":"document","available":false})
    };
    if let Some(alt) = alt {
        info["alt"] = json!(alt)
    }
    let Some(bytes) = bytes else {
        info["reason"] = json!("too_large");
        return info;
    };
    let hash = hex::encode(Sha256::digest(bytes));
    let kind = mime(bytes);
    if bytes.len() > MAX_BYTES {
        info["reason"] = json!("too_large")
    } else {
        info["available"] = json!(kind.is_some())
    }
    info["imageHash"] = json!(hash);
    if let Some(kind) = kind {
        info["mimeType"] = json!(kind)
    } else if bytes.len() <= MAX_BYTES {
        info["reason"] = json!("unsupported_format")
    }
    if let Some(text) = cache.and_then(|dir| cached(dir, &hash)) {
        info["description"] = json!(text)
    }
    info
}
fn truncate(info: &mut Value, limit: usize) {
    if let Some(text) = info["description"].as_str() {
        if units(text) > limit {
            let short =
                String::from_utf16_lossy(&text.encode_utf16().take(limit).collect::<Vec<_>>());
            info["description"] = json!(short);
            info["descriptionTruncated"] = json!(true);
        }
    }
}

impl Images<'_> {
    fn read(&mut self, e: &Entry, body: &str, args: &Value, budget: usize) -> ToolResult<Value> {
        static WORKBOOK: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^workbook:([0-9]+):([0-9]+)$").unwrap());
        let src = args["src"]
            .as_str()
            .ok_or_else(|| invalid("src 参数无效"))?;
        let binary = args["includeImage"] != false;
        let cache = self.cache.as_deref();
        let mut base = self.c.base();
        raw::extend(&mut base, e.fields());
        base.as_object_mut().unwrap().shift_remove("relPath");
        let mut finish = |bytes: &[u8], alt: Option<&str>, sheet: Option<&str>| -> ToolResult<()> {
            if binary && bytes.len() > MAX_BYTES {
                return Err(unavailable(if sheet.is_some() {
                    "图片超过 4 MiB"
                } else {
                    "图片不可读或超过 4 MiB"
                }));
            }
            let mut info = describe(cache, src, alt, sheet, Some(bytes));
            if !info["mimeType"].is_string() {
                return Err(unavailable("图片格式不受支持"));
            }
            if args
                .get("imageHash")
                .is_some_and(|h| h != &info["imageHash"])
            {
                return Err(ToolError::new(
                    "raw_changed",
                    "图片已变化，请重新查询图片列表",
                ));
            }
            if sheet.is_none() && bytes.len() > MAX_BYTES {
                info.as_object_mut().unwrap().shift_remove("alt");
            }
            truncate(&mut info, (budget / 2).min(4000));
            base["image"] = info;
            if binary {
                base["data"] = json!(STANDARD.encode(bytes))
            }
            Ok(())
        };
        if let Some(m) = WORKBOOK.captures(src) {
            let unknown = || unavailable("图片不属于该工作表");
            let target = (
                m[1].parse().map_err(|_| unknown())?,
                m[2].parse().map_err(|_| unknown())?,
            );
            self.books
                .pictures(self.c, e, Some(target), |_, sheet, bytes| {
                    finish(
                        bytes.ok_or_else(|| unavailable("图片超过 4 MiB"))?,
                        None,
                        Some(sheet),
                    )
                })?;
            if base.get("image").is_none() {
                return Err(unknown());
            }
        } else {
            let (_, alt) = refs(body)?
                .into_iter()
                .find(|(s, _)| s == src)
                .ok_or_else(|| unavailable("图片不属于此源文档"))?;
            let rel =
                image_path(self.c, e, src).ok_or_else(|| unavailable("本地图片缺失或路径越界"))?;
            let bytes = files::read(
                &self.c.root,
                &rel,
                if binary { MAX_BYTES } else { HASH_LIMIT } as u64,
            )
            .map_err(|_| unavailable("图片不可读或超过 4 MiB"))?;
            finish(&bytes, alt.as_deref(), None)?;
        }
        Ok(base)
    }

    fn search(&mut self, args: &Value, budget: usize) -> ToolResult<Value> {
        let prefix = args["pathPrefix"]
            .as_str()
            .unwrap_or("")
            .trim_end_matches('/');
        let selected: Vec<_> = self
            .c
            .entries
            .iter()
            .filter(|e| {
                prefix.is_empty()
                    || e.path == prefix
                    || e.path
                        .strip_prefix(prefix)
                        .is_some_and(|v| v.starts_with('/'))
            })
            .collect();
        let start = number(args, "sourceOffset", 0);
        if start > selected.len() {
            return Err(invalid("sourceOffset 超出源文档范围"));
        }
        let end = (start + number(args, "maxSources", 25)).min(selected.len());
        let chunk = &selected[start..end];
        let query = query::parse(args["query"].as_str().unwrap_or(""));
        let mut unreadable = 0;
        let mut books = 0;
        let mut hits = vec![];
        let mut size = 0;
        for e in chunk {
            let Ok(content) = e.content(&self.c.root, false) else {
                unreadable += 1;
                continue;
            };
            let (images, status) = self.list(e, &content.body)?;
            if status == "unreadable" {
                books += 1
            }
            for mut image in images {
                let mut haystack = format!("{} {}", e.title, e.path);
                for k in ["src", "alt", "sheet", "description"] {
                    haystack.push(' ');
                    haystack.push_str(image[k].as_str().unwrap_or(""))
                }
                let lower = haystack.to_lowercase();
                let score = query.iter().filter(|q| lower.contains(q.as_str())).count();
                if score == 0 {
                    continue;
                }
                truncate(&mut image, 1000);
                let mut item = e.fields();
                raw::extend(&mut item, image);
                item["score"] = json!(score);
                size += item.to_string().len();
                if size > 32 << 20 {
                    return Err(unavailable("图片检索结果过大，请缩小 maxSources"));
                }
                hits.push(item)
            }
        }
        let locale = env::var("KB_MCP_LOCALE")
            .ok()
            .and_then(|v| v.parse::<icu_locale_core::Locale>().ok());
        let collator = icu_collator::Collator::try_new(
            locale.map(Into::into).unwrap_or_default(),
            Default::default(),
        )
        .map_err(|_| invalid("排序设置无效"))?;
        hits.sort_by(|a, b| {
            let compare = |k: &str| {
                collator.compare(a[k].as_str().unwrap_or(""), b[k].as_str().unwrap_or(""))
            };
            b["score"]
                .as_u64()
                .cmp(&a["score"].as_u64())
                .then_with(|| compare("relPath"))
                .then_with(|| compare("src"))
        });
        let sources: Vec<_> = chunk.iter().map(|e| [&e.token, &e.path]).collect();
        let digest = hex::encode(Sha256::digest(
            serde_json::to_vec(&(sources, &hits)).unwrap(),
        ));
        let hash = check_hash(
            args,
            "catalogHash",
            digest,
            "图片搜索结果已变化，请重新查询",
        )?;
        let mut base = self.c.base();
        raw::extend(
            &mut base,
            json!({"sourceOffset":start,"scannedSources":chunk.len(),"unreadableCount":unreadable,"unreadableWorkbooks":books,
            "catalogHash":hash,"nextSourceOffset":(end<selected.len()).then_some(end),
            "note":"检索文档引用与工作簿内嵌图片的名称、工作表、替代文字和已有识图缓存；无缓存图片不能按视觉内容检索。图表或形状不作为图片。"}),
        );
        page(hits, base, "images", args, 30, budget)
    }
}

pub fn call(
    file: &Path,
    c: &Catalog,
    books: &mut workbook::Cache,
    name: &str,
    args: &Value,
    budget: usize,
) -> ToolResult<Value> {
    let cache = if file.ends_with("mcp/raw-catalog.json") {
        file.parent()
            .and_then(Path::parent)
            .and_then(|root| root.canonicalize().ok())
            .and_then(|home| files::inside(&home, "agent/vision-cache").ok())
    } else {
        None
    };
    let mut service = Images { c, books, cache };
    if name == "raw_search_images" {
        return service.search(args, budget);
    }
    let e = c.find(args)?;
    let content = e.content(&c.root, false).map_err(|_| {
        ToolError::new("raw_unreadable", "源文档或附件当前不可读，请重新同步后重试")
    })?;
    if name == "raw_read_image" {
        return service.read(e, &content.body, args, budget);
    }
    let (mut images, status) = service.list(e, &content.body)?;
    let hash = check_hash(
        args,
        "contentHash",
        hash_list(&images),
        "图片列表已变化，请重新查询",
    )?;
    for item in &mut images {
        truncate(item, 1000)
    }
    let mut base = c.base();
    raw::extend(&mut base, e.fields());
    raw::extend(
        &mut base,
        json!({"contentHash":hash,"workbookStatus":status,"note":"识别描述来自本机已有缓存；未命中不会触发模型调用。"}),
    );
    page(images, base, "images", args, 30, budget)
}
