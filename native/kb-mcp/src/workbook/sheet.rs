//! Store sparse rows in document order. Empty merged followers are represented
//! by their range and only expanded inside the requested rectangle.
use super::format::Styles;
use super::*;
use std::sync::Arc;
use xml::{attr, require, Node, Package};

pub type Position = (usize, usize);
pub struct Sheet {
    pub name: String,
    pub state: String,
    pub rows: usize,
    pub columns: usize,
    pub images: Vec<(usize, String)>,
    pub cells: Vec<Cell>,
    pub merges: Vec<(Position, Position)>,
}
pub struct Cell {
    pub pos: Position,
    pub text: Option<Arc<str>>,
    pub formula: Option<Box<str>>,
    pub link: Option<Arc<str>>,
}
impl Cell {
    pub fn display(&self) -> ToolResult<&str> {
        self.text.as_deref().ok_or_else(unsupported)
    }
    pub fn fields(&self) -> ToolResult<Value> {
        let mut value = json!({"address":address(self.pos),"row":self.pos.0,"column":self.pos.1,"text":self.display()?});
        if let Some(f) = &self.formula {
            value["formula"] = json!(f)
        }
        Ok(value)
    }
}

pub fn address((row, mut col): Position) -> String {
    let mut letters = vec![];
    while col > 0 {
        col -= 1;
        letters.push((b'A' + (col % 26) as u8) as char);
        col /= 26;
    }
    format!("{}{row}", letters.into_iter().rev().collect::<String>())
}
fn position(s: &str) -> Result<Position> {
    let raw = s.replace('$', "");
    let n = raw.bytes().take_while(|c| c.is_ascii_uppercase()).count();
    if !(1..=3).contains(&n) {
        return Err("cell address".into());
    }
    let col = raw[..n]
        .bytes()
        .fold(0usize, |v, c| v * 26 + (c - b'A' + 1) as usize);
    let row = raw[n..].parse::<usize>()?;
    if col > 16_384 || !(1..=1_048_576).contains(&row) {
        return Err("cell outside worksheet".into());
    }
    Ok((row, col))
}

#[derive(Default)]
pub struct Strings {
    values: Vec<Arc<str>>,
    pub mixed: bool,
}
impl Strings {
    pub fn read(pkg: &mut Package<'_>) -> Result<Self> {
        let mut strings = Self::default();
        if !pkg.has("xl/sharedStrings.xml") {
            return Ok(strings);
        }
        let (mut in_text, mut phonetic, mut rich, mut prefix) = (false, false, false, false);
        let mut value = String::new();
        pkg.visit("xl/sharedStrings.xml", |tag, node| {
            match (tag, node) {
                (b"si", Node::Open(_)) => {
                    value.clear();
                    rich = false;
                    prefix = false
                }
                (b"si", Node::Close) => {
                    if strings.values.len() >= 1_000_000 {
                        return Err("shared strings limit".into());
                    }
                    strings.values.push(Arc::from(value.as_str()));
                }
                (b"rPh", Node::Open(_)) => phonetic = true,
                (b"rPh", Node::Close) => phonetic = false,
                (b"r", Node::Open(_)) => {
                    rich = true;
                    strings.mixed |= prefix
                }
                (b"t", Node::Open(_)) if !phonetic => {
                    in_text = true;
                    prefix |= !rich
                }
                (b"t", Node::Close) => in_text = false,
                (_, Node::Text(s)) if in_text => {
                    if value.len() + s.len() > 256 << 10 {
                        return Err("string length".into());
                    }
                    value.push_str(s)
                }
                _ => {}
            }
            Ok(())
        })?;
        Ok(strings)
    }
}

#[derive(Default)]
struct Pending {
    pos: Position,
    kind: String,
    style: usize,
    formula: String,
    value: String,
    in_value: bool,
    in_formula: bool,
    has_value: bool,
}
impl Pending {
    fn finish(self, strings: &Strings, styles: &Styles) -> Result<Option<Cell>> {
        if !self.has_value && self.formula.is_empty() {
            return Ok(None);
        }
        let formula = (!self.formula.is_empty()).then(|| self.formula.into_boxed_str());
        let value = self.value.as_str();
        let text: Option<Arc<str>> = match self.kind.as_str() {
            "s" => Some(
                strings
                    .values
                    .get(value.parse::<usize>()?)
                    .ok_or("shared string")?
                    .clone(),
            ),
            "str" | "inlineStr" => Some(Arc::from(value)),
            "b" => Some(Arc::from(if value == "1" || value == "true" {
                "true"
            } else if formula.is_some() {
                ""
            } else {
                "false"
            })),
            "e" => Some(Arc::from(if formula.is_some() {
                "[object Object]"
            } else {
                value
            })),
            "" | "n" if value.is_empty() => Some(Arc::from("")),
            "" | "n" => {
                let n = value.parse::<f64>()?;
                if formula.is_some() && n == 0.0 {
                    Some(Arc::from(""))
                } else {
                    styles.render(n, self.style).ok().map(Arc::from)
                }
            }
            _ => None,
        };
        Ok(Some(Cell {
            pos: self.pos,
            text,
            formula,
            link: None,
        }))
    }
}

impl Sheet {
    pub fn cell(&self, pos: Position) -> Option<&Cell> {
        self.cells
            .binary_search_by_key(&pos, |c| c.pos)
            .ok()
            .map(|i| &self.cells[i])
    }

    pub fn parse(
        pkg: &mut Package<'_>,
        part: &str,
        name: String,
        state: String,
        strings: &Strings,
        styles: &Styles,
        remaining: &mut usize,
    ) -> Result<Self> {
        let mut sheet = Self {
            name,
            state,
            rows: 0,
            columns: 0,
            images: vec![],
            cells: vec![],
            merges: vec![],
        };
        let mut pending = None;
        let mut drawing = None;
        let relations = pkg.relationships(part)?;
        let mut links = HashMap::new();
        let mut in_data = false;
        let mut seen_data = false;
        pkg.visit(part, |tag, node| {
            match (tag, node) {
                (b"sheetData", Node::Open(_)) => {
                    in_data = true;
                    seen_data = true
                }
                (b"sheetData", Node::Close) => in_data = false,
                (b"row", Node::Open(e)) if in_data => {
                    let row = require(e, b"r")?.parse::<usize>()?;
                    if !(1..=1_048_576).contains(&row) {
                        return Err("row".into());
                    }
                    sheet.rows = sheet.rows.max(row);
                }
                (b"c", Node::Open(e)) if in_data => {
                    let pos = position(&require(e, b"r")?)?;
                    sheet.rows = sheet.rows.max(pos.0);
                    sheet.columns = sheet.columns.max(pos.1);
                    pending = Some(Pending {
                        pos,
                        kind: attr(e, b"t")?.unwrap_or_default(),
                        style: attr(e, b"s")?.as_deref().unwrap_or("0").parse()?,
                        ..Pending::default()
                    });
                }
                (b"c", Node::Close) if in_data => {
                    if let Some(cell) = pending.take().ok_or("cell")?.finish(strings, styles)? {
                        *remaining = remaining.checked_sub(1).ok_or("cell count")?;
                        if sheet.cells.last().is_some_and(|c| c.pos >= cell.pos) {
                            return Err("unsorted cells".into());
                        }
                        sheet.cells.push(cell);
                    }
                }
                (b"mergeCell", Node::Open(e)) => {
                    let range = require(e, b"ref")?;
                    let (a, b) = range.split_once(':').ok_or("merge")?;
                    let (start, end) = (position(a)?, position(b)?);
                    if start.0 > end.0 || start.1 > end.1 || sheet.merges.len() >= 100_000 {
                        return Err("merge range".into());
                    }
                    sheet.rows = sheet.rows.max(end.0);
                    sheet.columns = sheet.columns.max(end.1);
                    sheet.merges.push((start, end));
                }
                (b"hyperlink", Node::Open(e)) => {
                    let pos = position(&require(e, b"ref")?)?;
                    let target = relations.get(&require(e, b"r:id")?).ok_or("link")?.link()?;
                    if target.len() > 8192 || links.len() >= 100_000 {
                        return Err("link length".into());
                    }
                    links.insert(pos, Arc::from(target));
                }
                (b"drawing", Node::Open(e)) => {
                    let rel = relations.get(&require(e, b"r:id")?).ok_or("drawing")?;
                    drawing = Some(rel.internal(part, "/drawing")?)
                }
                (_, node) if pending.is_some() => {
                    let c = pending.as_mut().unwrap();
                    match (tag, node) {
                        (b"f", Node::Open(e)) => {
                            if attr(e, b"t")?.is_some_and(|v| v == "shared") {
                                return Err("shared formula".into());
                            }
                            c.in_formula = true
                        }
                        (b"f", Node::Close) => c.in_formula = false,
                        (b"v" | b"t", Node::Open(_)) => {
                            c.in_value = true;
                            c.has_value = true
                        }
                        (b"v" | b"t", Node::Close) => c.in_value = false,
                        (_, Node::Text(text)) => {
                            if c.value.len() + c.formula.len() + text.len() > 256 << 10 {
                                return Err("cell length".into());
                            }
                            if c.in_formula {
                                c.formula.push_str(text)
                            }
                            if c.in_value {
                                c.value.push_str(text)
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
            Ok(())
        })?;
        if !seen_data {
            return Err("not a worksheet".into());
        }
        for (pos, url) in links {
            let i = sheet
                .cells
                .binary_search_by_key(&pos, |c| c.pos)
                .map_err(|_| "link without cell")?;
            sheet.cells[i].link = Some(url);
        }
        if let Some(part) = drawing {
            let rels = pkg.relationships(&part)?;
            let mut names = vec![];
            let mut picture = false;
            pkg.visit(&part, |tag, node| {
                match (tag, node) {
                    (b"pic", Node::Open(_)) => picture = true,
                    (b"pic", Node::Close) => picture = false,
                    (b"blip", Node::Open(e)) if picture => {
                        if names.len() >= 10_000 {
                            return Err("picture count".into());
                        }
                        let link = rels.get(&require(e, b"r:embed")?).ok_or("picture")?;
                        names.push(link.internal(&part, "/image")?);
                    }
                    _ => {}
                }
                Ok(())
            })?;
            for name in names {
                let id = pkg.media.get(&name).ok_or("media id")?;
                sheet.images.push((*id, name))
            }
        }
        Ok(sheet)
    }
}
