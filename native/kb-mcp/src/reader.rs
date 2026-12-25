//! Portable stdio profile. Read only CURRENT and verified standard Markdown.
//! Raw tools require a separate explicit allowlist at process startup.
use super::*;
use crate::files::{inside, read};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::{self, BufRead, Read, Write},
    path::Path,
};
use unicode_normalization::UnicodeNormalization;

const TOOLS: [(&str, &str, &str); 4] = [
    ("published_list", "列出已校验的标准库文档及其路径。", ""),
    (
        "published_search",
        "按标题、路径和正文检索，多个关键词需同时命中。",
        "query",
    ),
    (
        "published_grep",
        "逐行匹配字面量，返回正文行号。",
        "pattern",
    ),
    (
        "published_read",
        "按清单中的路径读取正文，offset 为已跳过的行数。",
        "path",
    ),
];
pub fn tools() -> Value {
    let mut tools = vec![];
    for (name, desc, key) in TOOLS {
        let mut fields = json!({"offset":{"type":"integer","minimum":0},"limit":{"type":"integer","minimum":1,"maximum":100},
            "releaseId":{"type":"string","description":"翻页时传回上一页版本，版本变化后重新开始。"}});
        let mut required = vec![];
        if !key.is_empty() {
            fields[key] = json!({"type":"string","minLength":1});
            required.push(key);
        }
        tools.push(json!({"name":name,"description":desc,"annotations":{"readOnlyHint":true,"openWorldHint":false},
            "inputSchema":{"type":"object","additionalProperties":false,"properties":fields,"required":required}}));
    }
    json!({"tools":tools})
}

// The publishing contract hashes Markdown, then XLSX, then unique external
// attachment bytes in metadata order. A missing part invalidates the whole doc.
fn verify(dir: &Path, name: &str, text: &str, expected: &Value) -> Result<()> {
    use regex::Regex;
    use std::sync::LazyLock;
    static MARKER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?m)^\s+source_workbook: ("[^\n]+")\s*$"#).unwrap());
    static EXTERNAL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^attachments/[a-f0-9]{64}-[^/\\]+$").unwrap());
    let mut h = Sha256::new();
    h.update(text.as_bytes());
    if let Some(marker) = MARKER.captures(text) {
        let book: String = serde_json::from_str(&marker[1])?;
        if book.contains(['/', '\\']) || !book.to_ascii_lowercase().ends_with(".xlsx") {
            return Err("attachment".into());
        }
        let prefix = &name[..name.rfind('/').map_or(0, |i| i + 1)];
        let path = format!("{prefix}{book}");
        let mut remaining = 256u64 << 20;
        let mut append = |part: &str| -> Result<()> {
            let mut file = files::open(dir, part, remaining)?.take(remaining + 1);
            let mut buffer = [0u8; 65536];
            let mut count = 0u64;
            loop {
                let n = file.read(&mut buffer)?;
                if n == 0 {
                    break;
                }
                h.update(&buffer[..n]);
                count += n as u64;
            }
            remaining = remaining.checked_sub(count).ok_or("attachment size")?;
            Ok(())
        };
        append(&path)?;
        let metadata = format!("{path}.metadata.json");
        if dir.join(&metadata).try_exists()? {
            let value: Value = serde_json::from_slice(&read(dir, &metadata, 8 << 20)?)?;
            if !value["attachments"].is_null() {
                let mut seen = HashSet::new();
                for entry in value["attachments"].as_array().ok_or("attachments")? {
                    let rel = entry["relativePath"]
                        .as_str()
                        .filter(|s| EXTERNAL.is_match(s))
                        .ok_or("external")?;
                    if seen.insert(rel) {
                        append(&format!("{prefix}{rel}"))?
                    }
                }
            }
        }
    }
    if expected != &format!("sha256:{}", hex::encode(h.finalize())) {
        return Err("hash".into());
    }
    Ok(())
}

fn body(dir: &Path, doc: &Value) -> Result<String> {
    let name = doc["path"].as_str().ok_or("path")?;
    if !name.to_ascii_lowercase().ends_with(".md") {
        return Err("not markdown".into());
    }
    let body = String::from_utf8(read(dir, name, 16 << 20)?)?;
    verify(dir, name, &body, &doc["contentHash"])?;
    let text = if body.contains("\r\n") {
        body.replace("\r\n", "\n")
    } else {
        body
    };
    if let Some(rest) = text.strip_prefix("<!--\nfeishu_sync_kb:") {
        return Ok(rest
            .split_once("\n-->")
            .ok_or("header")?
            .1
            .trim_start()
            .to_owned());
    }
    Ok(text)
}

pub fn norm(s: &str) -> String {
    s.nfkc()
        .collect::<String>()
        .to_lowercase()
        .replace("**", "")
        .replace("__", "")
        .replace("~~", "")
        .replace('`', "")
        .replace('\t', " ")
}

pub fn query(root: &Path, params: &Value, index: &mut index::Index) -> Result<Value> {
    let root = &root.canonicalize()?;
    let name = params["name"].as_str().ok_or("tool")?;
    let (_, _, key) = TOOLS.iter().find(|t| t.0 == name).ok_or("tool")?;
    let args = &params["arguments"];
    if !args.is_null()
        && args
            .as_object()
            .ok_or("args")?
            .keys()
            .any(|k| !matches!(k.as_str(), "offset" | "limit" | "releaseId") && k != key)
    {
        return Err("field".into());
    }
    let offset = args
        .get("offset")
        .map_or(Some(0), Value::as_u64)
        .ok_or("offset")?;
    let limit = args
        .get("limit")
        .map_or(Some(20), Value::as_u64)
        .filter(|l| (1..=100).contains(l))
        .ok_or("limit")?;
    let input = args[*key].as_str().unwrap_or("");
    let needle = norm(input);
    if !key.is_empty() && (needle.trim().is_empty() || input.len() > 4096) {
        return Err("empty".into());
    }
    let terms: Vec<&str> = needle.split_whitespace().collect();
    let pointer: Value = serde_json::from_slice(&read(root, "CURRENT.json", 65536)?)?;
    let id = pointer["releaseId"]
        .as_str()
        .filter(|s| {
            s.len() <= 80
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
        .ok_or("pointer")?;
    if !pointer["publishedAt"].is_string() {
        return Err("pointer".into());
    }
    if args.get("releaseId").is_some_and(|v| v != id) {
        return Ok(failure("release_changed"));
    }
    let release = inside(root, &format!("releases/{id}"))?;
    let m: Value = serde_json::from_slice(&read(&release, "manifest.json", 32 << 20)?)?;
    let org = &m["organization"];
    if m["releaseId"] != id
        || !matches!(m["schemaVersion"].as_u64(), Some(1 | 2))
        || !m["buildId"].is_string()
        || !m["publishedAt"].is_string()
        || !m
            .get("baseReleaseId")
            .is_some_and(|v| v.is_null() || v.is_string())
        || !m.get("model").is_some_and(|v| v.is_null() || v.is_string())
        || !m["sourceSnapshot"].as_array().is_some_and(|sources| {
            sources.iter().all(|s| {
                s["objToken"].is_string() && s["title"].is_string() && s["relPath"].is_string()
            })
        })
        || !matches!(m["mode"].as_str(), Some("full" | "incremental"))
        || (m["schemaVersion"] == 2
            && (org["path"] != "knowledge.json"
                || !org["schemaVersion"].is_number()
                || !org["hash"].as_str().is_some_and(|h| !h.is_empty())
                || !matches!(org["coverageMode"].as_str(), Some("managed" | "mixed"))))
    {
        return Err("manifest".into());
    }
    let docs = inside(&release, "docs")?;
    let mut paths = HashSet::new();
    let mut ids = HashSet::new();
    let mut rows = Vec::new();
    let (mut total, mut skipped, mut size) = (0u64, 0usize, 0usize);
    let mut push = |row: Value| {
        if total >= offset && rows.len() < limit as usize {
            size += row.to_string().len();
            if size < 24000 {
                rows.push(row);
            }
        }
        total += 1;
    };
    for doc in m["docs"].as_array().ok_or("docs")? {
        let path = doc["path"].as_str().ok_or("path")?;
        let title = doc["title"].as_str().ok_or("title")?;
        if !paths.insert(path)
            || !ids.insert(doc["docId"].as_str().ok_or("id")?)
            || path.len() > 4096
            || title.len() > 4096
            || !doc["contentHash"].is_string()
            || !doc["tags"]
                .as_array()
                .is_some_and(|v| v.iter().all(Value::is_string))
            || !doc["sources"]
                .as_array()
                .is_some_and(|v| v.iter().all(Value::is_string))
            || !doc["summary"].is_string()
        {
            return Err("doc".into());
        }
        if *key == "path" && path != input {
            continue;
        }
        let Ok(text) = body(&docs, doc) else {
            skipped += 1;
            continue;
        };
        if *key == "path" || *key == "pattern" {
            let normalized = if *key == "pattern" {
                let Some(all) = index.candidate(&text, index::Flavor::Published, &[&needle]) else {
                    continue;
                };
                Some(all)
            } else {
                None
            };
            let mut normalized_lines = normalized.as_deref().map(|body| body.split('\n'));
            for (i, line) in text.split('\n').enumerate() {
                if let Some(lines) = normalized_lines.as_mut() {
                    if !lines.next().is_some_and(|s| s.contains(&needle)) {
                        continue;
                    }
                }
                let snippet: String = line.chars().take(1000).collect();
                push(
                    json!({"path":path,"line":i+1,"text":snippet,"truncated":snippet.len()<line.len()}),
                );
            }
        } else {
            if *key == "query" {
                let meta = norm(&format!("{path}\n{title}"));
                let missing: Vec<_> = terms
                    .iter()
                    .copied()
                    .filter(|word| !meta.contains(word))
                    .collect();
                if !missing.is_empty()
                    && !index
                        .candidate(&text, index::Flavor::Published, &missing)
                        .is_some_and(|body| missing.iter().all(|word| body.contains(word)))
                {
                    continue;
                }
            }
            push(json!({"path":path,"title":title,"docId":doc["docId"]}));
        }
    }
    if *key == "path" && total == 0 {
        return Ok(failure("kb_integrity_error"));
    }
    let end = offset.saturating_add(rows.len() as u64);
    if end < total && rows.is_empty() {
        return Ok(failure("row_too_large"));
    }
    let page = json!({"releaseId":id,"results":rows,"total":total,"skipped":skipped,"complete":skipped==0,
        "nextOffset":(end<total).then_some(end)});
    Ok(json!({"content":[{"type":"text","text":page.to_string()}],"structuredContent":page}))
}

pub async fn serve(engine: engine::Engine) -> Result<()> {
    tokio::select! {
        result=handle(&engine)=>result,
        _=engine.reap()=>Ok(())
    }
}

async fn handle(engine: &engine::Engine) -> Result<()> {
    let mut state = json!({});
    let mut client = String::new();
    // A separate stdin thread lets a policy revocation exit even when no client is writing.
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut frame = Vec::new();
            if (&mut input)
                .take(65537)
                .read_until(b'\n', &mut frame)
                .is_err()
                || frame.last() != Some(&b'\n')
                || tx.blocking_send(frame).is_err()
            {
                return;
            }
        }
    });
    let mut initialized = false;
    while let Some(frame) = rx.recv().await {
        let msg: Value = serde_json::from_slice(&frame).unwrap_or(Value::Null);
        let id = &msg["id"];
        let method = msg["method"].as_str().unwrap_or("");
        let reply = if msg["jsonrpc"] != "2.0" || method.is_empty() {
            error(&Value::Null, -32600, "invalid request")
        } else if id.is_null() {
            continue;
        } else if method == "initialize" && !initialized {
            if let Some(info) = initialize(&msg["params"], &engine.catalog["instructions"]) {
                client = msg["params"]["clientInfo"]["name"]
                    .as_str()
                    .unwrap()
                    .to_string();
                initialized = true;
                success(id, info)
            } else {
                error(id, -32602, "invalid parameters")
            }
        } else if !initialized {
            error(id, -32002, "initialize required")
        } else {
            match method {
                "ping" => success(id, json!({})),
                "tools/list" => success(id, json!({"tools":engine.catalog["tools"]})),
                "tools/call" => success(id, engine.call(&msg["params"], &mut state, &client).await),
                _ => error(id, -32601, "method not found"),
            }
        };
        writeln!(io::stdout(), "{reply}")?;
    }
    Ok(())
}
