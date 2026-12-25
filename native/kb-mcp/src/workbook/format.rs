//! A conservative subset of Excel's display formats. Unrecognized formats
//! are retried by the desktop compatibility reader, never silently discarded.
use super::*;
use time::{Date, Duration, Month};
use xml::{attr, require, Node, Package};

#[derive(Default)]
pub struct Styles {
    formats: HashMap<usize, String>,
    cells: Vec<usize>,
    pub date1904: bool,
}

impl Styles {
    pub fn read(pkg: &mut Package<'_>, date1904: bool) -> Result<Self> {
        let mut result = Self {
            date1904,
            ..Self::default()
        };
        if !pkg.has("xl/styles.xml") {
            return Ok(result);
        }
        let mut inside = false;
        pkg.visit("xl/styles.xml", |tag, node| {
            match (tag, node) {
                (b"numFmt", Node::Open(e)) => {
                    if result.formats.len() > 65536 {
                        return Err("styles".into());
                    }
                    result.formats.insert(
                        require(e, b"numFmtId")?.parse()?,
                        require(e, b"formatCode")?,
                    );
                }
                (b"cellXfs", Node::Open(_)) => inside = true,
                (b"cellXfs", Node::Close) => inside = false,
                (b"xf", Node::Open(e)) if inside => {
                    if result.cells.len() > 65536 {
                        return Err("cell styles".into());
                    }
                    result
                        .cells
                        .push(attr(e, b"numFmtId")?.as_deref().unwrap_or("0").parse()?);
                }
                _ => {}
            }
            Ok(())
        })?;
        Ok(result)
    }
    fn format(&self, style: usize) -> Result<&str> {
        let id = self
            .cells
            .get(style)
            .copied()
            .or((style == 0).then_some(0))
            .ok_or("invalid style")?;
        if let Some(format) = self.formats.get(&id) {
            return Ok(format);
        }
        Ok(match id {
            0 => "General",
            1 => "0",
            2 => "0.00",
            3 => "#,##0",
            4 => "#,##0.00",
            9 => "0%",
            10 => "0.00%",
            14 => "mm-dd-yy",
            20 => "h:mm",
            21 => "h:mm:ss",
            49 => "@",
            _ => return Err("unsupported builtin".into()),
        })
    }

    pub fn render(&self, value: f64, style: usize) -> Result<String> {
        if !value.is_finite() {
            return Err("invalid number".into());
        }
        let fmt = self.format(style)?;
        if fmt.eq_ignore_ascii_case("general") || fmt == "@" {
            let s = ryu_js::Buffer::new().format_finite(value).to_owned();
            // SSF switches to significant-digit/scientific formatting for long values.
            if s.len() > 11 || s.contains('e') {
                return Err("precision".into());
            }
            return Ok(s);
        }
        if fmt.len() > 128 {
            return Err("format length".into());
        }
        if fmt.contains(['y', 'Y', 'h', 'H', 'd', 'D']) {
            return self.date(value, fmt);
        }
        let pct = fmt.ends_with('%');
        let fmt = fmt.strip_suffix('%').unwrap_or(fmt);
        let (left, right) = fmt.split_once('.').unwrap_or((fmt, ""));
        let grouped = left == "#,##0";
        if (!grouped && (left.is_empty() || !left.bytes().all(|b| b == b'0')))
            || right.len() > 8
            || !right.bytes().all(|b| b == b'0')
        {
            return Err("custom number format".into());
        }
        let factor = 10u64.pow(right.len() as u32);
        let n = value.abs() * if pct { 100.0 } else { 1.0 };
        let n = (n * factor as f64).round();
        if n > 9_007_199_254_740_991.0 {
            return Err("number range".into());
        }
        let n = n as u64;
        let mut text = if value < 0.0 {
            "-".to_string()
        } else {
            String::new()
        };
        let digits = n / factor;
        if grouped {
            let s = digits.to_string();
            for (i, ch) in s.chars().enumerate() {
                if i > 0 && (s.len() - i).is_multiple_of(3) {
                    text.push(',')
                }
                text.push(ch)
            }
        } else {
            text.push_str(&format!("{digits:0width$}", width = left.len()))
        }
        if !right.is_empty() {
            text.push_str(&format!(".{:0width$}", n % factor, width = right.len()))
        }
        if pct {
            text.push('%')
        }
        Ok(text)
    }

    fn date(&self, value: f64, fmt: &str) -> Result<String> {
        let serial = value + if self.date1904 { 1462.0 } else { 0.0 };
        if !(0.0..=2_958_465.999_99).contains(&serial) {
            return Err("date".into());
        }
        let seconds = (serial.fract() * 86400.0).round() as i64;
        let (hour, min, sec) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
        let fmt = fmt.to_ascii_lowercase();
        match fmt.as_str() {
            "h:mm" => return Ok(format!("{hour}:{min:02}")),
            "hh:mm" => return Ok(format!("{hour:02}:{min:02}")),
            "h:mm:ss" => return Ok(format!("{hour}:{min:02}:{sec:02}")),
            "hh:mm:ss" => return Ok(format!("{hour:02}:{min:02}:{sec:02}")),
            _ => {}
        }
        if serial < 61.0 || seconds == 86400 {
            return Err("calendar edge case".into());
        }
        let day = Date::from_calendar_date(1899, Month::December, 30)?
            .checked_add(Duration::days(serial as i64))
            .ok_or("date")?;
        let (year, month, day) = (day.year(), day.month() as u8, day.day());
        Ok(match fmt.as_str() {
            "mm-dd-yy" => format!("{month:02}-{day:02}-{:02}", year % 100),
            "yyyy-mm-dd" => format!("{year:04}-{month:02}-{day:02}"),
            "yyyy/mm/dd" => format!("{year:04}/{month:02}/{day:02}"),
            "yyyy/m/d" => format!("{year:04}/{month}/{day}"),
            "m/d/yy" => format!("{month}/{day}/{:02}", year % 100),
            "yyyy-mm-dd hh:mm:ss" => {
                format!("{year:04}-{month:02}-{day:02} {hour:02}:{min:02}:{sec:02}")
            }
            _ => return Err("custom date format".into()),
        })
    }
}
