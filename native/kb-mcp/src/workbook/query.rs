use super::*;
use sheet::{address, Position};
use std::collections::{BTreeMap, HashSet};

impl Book {
    pub(super) fn query(
        &self,
        name: &str,
        args: &Value,
        base: Value,
        budget: usize,
    ) -> ToolResult<Value> {
        if name == "raw_list_sheets" {
            let items = self
                .sheets
                .iter()
                .enumerate()
                .map(|(i, s)| {
                    json!({"index":i,"name":s.name,"state":s.state,
                "rowCount":s.rows,"columnCount":s.columns,"imageCount":s.images.len()})
                })
                .collect();
            return raw::page(items, base, "sheets", args, 50, budget);
        }
        let sheets = match args["sheet"].as_str() {
            Some(name) => {
                std::slice::from_ref(self.sheets.iter().find(|s| s.name == name).ok_or_else(
                    || ToolError::new("raw_not_found", "工作表不存在，请先调用 raw_list_sheets"),
                )?)
            }
            None => &self.sheets[..],
        };
        if name == "raw_search_sheet" {
            search(sheets, args, base, budget)
        } else {
            read(&sheets[0], args, base, budget)
        }
    }
}
fn search(sheets: &[Sheet], args: &Value, mut base: Value, budget: usize) -> ToolResult<Value> {
    let query = raw::query::parse(args["query"].as_str().unwrap_or(""));
    if query.is_empty() {
        return Err(invalid("搜索内容为空"));
    }
    let start = number(args, "startRow", 1);
    let end = number(args, "endRow", 50_000);
    if start > end {
        return Err(invalid("工作表搜索行范围无效"));
    }
    let mut page = raw::Window::new(args, 50);
    let mut searched = 0;
    let mut complete = true;
    'sheets: for sheet in sheets {
        let from = sheet.cells.partition_point(|c| c.pos.0 < start);
        for cell in &sheet.cells[from..] {
            if cell.pos.0 > end {
                break;
            }
            if cell.pos.1 > 1024 {
                continue;
            }
            searched += 1;
            if searched > 250_000 || page.total >= 5000 {
                complete = false;
                break 'sheets;
            }
            let haystack = format!(
                "{} {}",
                cell.display()?,
                cell.formula.as_deref().unwrap_or("")
            )
            .to_lowercase();
            let matches: Vec<_> = query
                .iter()
                .filter(|q| haystack.contains(q.as_str()))
                .collect();
            if matches.is_empty() {
                continue;
            }
            page.push(|| {
                let mut fields = cell.fields()?;
                fields["sheet"] = json!(sheet.name);
                fields["matchedTerms"] = json!(matches);
                Ok(fields)
            })?;
        }
    }
    let outside = sheets
        .iter()
        .any(|s| s.columns > 1024 || (args.get("endRow").is_none() && s.rows > 50_000));
    raw::extend(
        &mut base,
        json!({"startRow":start,"endRow":end,"searchedCells":searched.min(250_000),"complete":complete&&!outside}),
    );
    if !complete {
        base["partialReason"] = json!("workbook_search_limit");
        base["hint"] = json!("搜索达到上限；请按工作表和行范围分段查询。");
    } else if outside {
        base["partialReason"] = json!("workbook_dimension_limit");
        base["hint"] = json!("搜索范围限于前 50000 行和 1024 列，其余内容请在 Excel 中查看。");
    }
    page.page(base, "cells", budget)
}

fn read(sheet: &Sheet, args: &Value, mut base: Value, budget: usize) -> ToolResult<Value> {
    let top = number(args, "startRow", 1);
    let bottom = number(args, "endRow", (top + 199).min(50_000));
    let left = number(args, "startColumn", 1);
    let right = number(args, "endColumn", (left + 127).min(1024));
    if bottom < top || right < left || (bottom - top + 1) * (right - left + 1) > 50_000 {
        return Err(invalid(
            "工作表查询范围无效或超过 50000 个单元格，请缩小范围",
        ));
    }
    let inside =
        |(row, col): Position| (top..=bottom).contains(&row) && (left..=right).contains(&col);
    let followers = args["includeMergedFollowers"] == true;
    let mut requested = BTreeMap::new();
    let first = sheet.cells.partition_point(|c| c.pos.0 < top);
    for cell in &sheet.cells[first..] {
        if cell.pos.0 > bottom {
            break;
        }
        if inside(cell.pos) {
            requested.insert(cell.pos, None);
        }
    }
    for &(start, end) in &sheet.merges {
        for row in top.max(start.0)..=bottom.min(end.0) {
            for col in left.max(start.1)..=right.min(end.1) {
                if requested
                    .insert((row, col), Some((start, end)))
                    .flatten()
                    .is_some()
                {
                    return Err(unsupported());
                }
            }
        }
    }
    let mut page = raw::Window::new(args, 100);
    let mut seen = HashSet::new();
    for (pos, merge) in requested {
        let master = merge.map_or(pos, |pair| pair.0);
        let range = || merge.map(|(a, b)| format!("{}:{}", address(a), address(b)));
        if seen.insert(master) {
            if let Some(c) = sheet.cell(master) {
                if !c.display()?.trim().is_empty() || c.formula.is_some() || c.link.is_some() {
                    page.push(|| {
                        let mut v = c.fields()?;
                        if let Some(link) = &c.link {
                            v["hyperlink"] = json!(&**link)
                        }
                        if let Some(s) = range() {
                            v["mergeRange"] = json!(s)
                        }
                        if !inside(master) {
                            v["outsideRequestedRange"] = json!(true)
                        }
                        Ok(v)
                    })?;
                }
            }
        }
        if followers && pos != master {
            page.push(||Ok(json!({"address":address(pos),"row":pos.0,"column":pos.1,"text":"","mergedInto":address(master),"mergeRange":range()})))?;
        }
    }
    raw::extend(
        &mut base,
        json!({"sheet":sheet.name,"startRow":top,"endRow":bottom,"startColumn":left,"endColumn":right,"includeMergedFollowers":followers}),
    );
    page.page(base, "cells", budget)
}
