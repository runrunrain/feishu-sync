//! Native counterparts of the catalog-backed, read-only tools. Pagination keys
//! hash the complete ordered result set, not just the returned page.
pub mod catalog;
mod images;
pub mod query;
use super::*;
use catalog::{Catalog, Entry};
use engine::{invalid, number, units, ToolError, ToolResult};
use sha2::{Digest, Sha256};
use std::path::Path;

fn hash_list(items: &[Value]) -> String {
    let mut h = Sha256::new();
    h.update(b"[");
    for (i, value) in items.iter().enumerate() {
        if i > 0 {
            h.update(b",")
        }
        h.update(value.to_string());
    }
    h.update(b"]");
    hex::encode(h.finalize())
}
pub fn check_hash(args: &Value, key: &str, hash: String, message: &str) -> ToolResult<String> {
    if args.get(key).is_some_and(|v| v != &hash) {
        return Err(ToolError::new("raw_changed", message));
    }
    Ok(hash)
}
pub fn extend(target: &mut Value, fields: Value) {
    if let Value::Object(map) = fields {
        target.as_object_mut().unwrap().extend(map)
    }
}
pub fn page(
    items: Vec<Value>,
    base: Value,
    key: &str,
    args: &Value,
    default: usize,
    budget: usize,
) -> ToolResult<Value> {
    let mut window = Window::new(args, default);
    window.total = items.len();
    window.items = items
        .into_iter()
        .skip(window.offset)
        .take(window.limit)
        .collect();
    window.page(base, key, budget)
}

// A large worksheet only materializes JSON for the requested slice.
pub struct Window {
    pub total: usize,
    offset: usize,
    limit: usize,
    items: Vec<Value>,
}
impl Window {
    pub fn new(args: &Value, default: usize) -> Self {
        Self {
            total: 0,
            offset: number(args, "offset", 0),
            limit: number(args, "limit", default),
            items: vec![],
        }
    }
    pub fn push(&mut self, make: impl FnOnce() -> ToolResult<Value>) -> ToolResult<()> {
        if self.total >= self.offset && self.items.len() < self.limit {
            self.items.push(make()?)
        }
        self.total += 1;
        Ok(())
    }
    pub fn page(self, mut base: Value, key: &str, budget: usize) -> ToolResult<Value> {
        let Self {
            total,
            offset,
            items,
            ..
        } = self;
        if offset > total && key != "results" {
            return Err(invalid("offset 超出结果范围"));
        }
        base["total"] = json!(total);
        base[key] = json!([]);
        base["nextOffset"] = Value::Null;
        let mut used = units(&base.to_string()) - 4;
        let mut selected = vec![];
        for (at, item) in items.into_iter().enumerate() {
            let i = offset + at;
            let next = json!((i + 1 < total).then_some(i + 1));
            used += units(&item.to_string()) + usize::from(!selected.is_empty());
            if used + next.to_string().len() > budget {
                base["nextOffset"] = json!(i);
                break;
            }
            selected.push(item);
            base["nextOffset"] = next;
        }
        if selected.is_empty() && offset < total {
            return Err(invalid(if key == "results" {
                "单项超过响应预算"
            } else {
                "单项内容超过响应预算"
            }));
        }
        base[key] = Value::Array(selected);
        Ok(base)
    }
}

fn links(c: &Catalog, entry: &Entry, args: &Value, budget: usize) -> ToolResult<Value> {
    let refs = &entry.references;
    let (Some(out), Some(incoming)) = (refs["out"].as_array(), refs["in"].as_array()) else {
        return Err(ToolError::new(
            "raw_references_unavailable",
            "引用索引尚未生成；请启动更新后的应用刷新原始库清单",
        ));
    };
    let direction = args["direction"].as_str().unwrap_or("both");
    let mut links = vec![];
    if direction != "in" {
        links.extend_from_slice(out)
    }
    if direction != "out" {
        links.extend_from_slice(incoming)
    }
    let digest = check_hash(
        args,
        "catalogHash",
        hash_list(&links),
        "引用关系已变化，请从第一页重新查询",
    )?;
    let mut base = c.base();
    extend(
        &mut base,
        json!({"objToken":entry.token,"title":entry.title,"direction":direction,"catalogHash":digest,"outCount":out.len(),"inCount":incoming.len()}),
    );
    page(links, base, "links", args, 50, budget)
}

fn read(c: &Catalog, entry: &Entry, args: &Value, budget: usize) -> ToolResult<Value> {
    let content = entry.content(&c.root, true).map_err(|_| {
        ToolError::new("raw_unreadable", "源文档或附件当前不可读，请重新同步后重试")
    })?;
    let body = &content.body;
    let digest = check_hash(
        args,
        "contentHash",
        hex::encode(Sha256::digest(body.as_bytes())),
        "源文档已变化，请从第一页重新读取",
    )?;
    let offset = number(args, "offset", 0);
    let limit = number(args, "limit", 100);
    let total = content.segments.last().unwrap().end;
    if offset >= total {
        return Err(invalid("offset 超出源文档范围"));
    }
    let mut base = c.base();
    extend(&mut base, entry.fields());
    base["contentHash"] = json!(digest);
    base["totalLines"] = json!(total);
    catalog::mark(&mut base, Some(body));
    base["coordinateNote"]=json!("lines.line 为拼接后的虚拟行号；sourceSegments 给出原文件路径及对应的物理行号，CSV 物理行不一定等于记录号。");
    base["lines"] = json!([]);
    for (i, line) in body.split('\n').enumerate().skip(offset).take(limit) {
        let text = if i + 1 < total {
            line.strip_suffix('\r').unwrap_or(line)
        } else {
            line
        };
        if text.len() <= budget.saturating_mul(3) {
            base["lines"]
                .as_array_mut()
                .unwrap()
                .push(json!({"line":i+1,"text":text}));
            base["nextOffset"] = json!((i + 1 < total).then_some(i + 1));
            base["sourceSegments"] = json!(content.page_segments(offset, i + 1));
            if units(&base.to_string()) <= budget {
                continue;
            }
            base["lines"].as_array_mut().unwrap().pop();
        }
        base["nextOffset"] = json!(i);
        base["sourceSegments"] = json!(content.page_segments(offset, i));
        break;
    }
    if base["lines"].as_array().unwrap().is_empty() {
        return Err(ToolError::new(
            "raw_line_too_large",
            "单行超过响应预算，无法完整返回",
        ));
    }
    Ok(base)
}

pub fn call(
    file: &Path,
    name: &str,
    args: &Value,
    budget: usize,
    index: &mut index::Index,
    books: &mut workbook::Cache,
) -> ToolResult<Value> {
    let catalog = Catalog::load(file)?;
    match name {
        "raw_list" | "raw_search" => {
            query::search(&catalog, args, name == "raw_list", budget, index)
        }
        "raw_read" => read(&catalog, catalog.find(args)?, args, budget),
        "raw_links" => links(&catalog, catalog.find(args)?, args, budget),
        "raw_list_images" | "raw_search_images" | "raw_read_image" => {
            images::call(file, &catalog, books, name, args, budget)
        }
        _ => books.call(&catalog, catalog.find(args)?, name, args, budget),
    }
}
