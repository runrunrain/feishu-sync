//! Match parseSearchQuery, rawFallbackTerms and scoreRawText. Offsets and
//! response budgets use UTF-16 units so a page can resume in either runtime.
use super::*;
use regex::Regex;
use std::sync::LazyLock;

fn tokenize(input: &str, normalized: bool) -> (Vec<String>, bool) {
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#""([^"]*)"|“([^”]*)”|「([^」]*)」|([^\s,，。；;、:：!！?？()（）\[\]【】{}<>《》'"“”‘’「」|\\/]+)"#).unwrap()
    });
    let mut values = vec![];
    let mut quoted = false;
    for caps in TOKEN.captures_iter(input) {
        let part = caps
            .iter()
            .skip(1)
            .flatten()
            .next()
            .unwrap()
            .as_str()
            .trim();
        if part.is_empty() || (normalized && part.len() == 1) {
            continue;
        }
        if caps.get(4).is_none() {
            quoted = true
        }
        if !values.iter().any(|v| v == part) {
            values.push(part.to_owned())
        }
    }
    (values, quoted)
}
pub fn parse(input: &str) -> Vec<String> {
    tokenize(&input.to_lowercase(), false).0
}

fn fallback(input: &str) -> ToolResult<Vec<String>> {
    static VALID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{Han}a-z0-9]+$").unwrap());
    static RUN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Han}]+|[a-z0-9]+").unwrap());
    let normalized = reader::norm(input);
    let normalized = normalized.trim();
    if !(1..=200).contains(&units(normalized)) {
        let mut err = invalid("query 长度必须在 1..200");
        err.detail["field"] = json!("query");
        return Err(err);
    }
    let (words, quoted) = tokenize(normalized, true);
    let mut fragments = vec![];
    if quoted || words.len() != 1 {
        return Ok(fragments);
    }
    let word = &words[0];
    if units(word) < 3 || word.is_ascii() || !VALID.is_match(word) {
        return Ok(fragments);
    }
    let mut add = |term: String| {
        if fragments.len() < 12 && !fragments.contains(&term) {
            fragments.push(term)
        }
    };
    for m in RUN.find_iter(word) {
        let s = m.as_str();
        if s.is_ascii() {
            if s.len() >= 2 || s.as_bytes()[0].is_ascii_digit() {
                add(s.into())
            }
        } else {
            for pair in s.chars().collect::<Vec<_>>().windows(2) {
                add(pair.iter().collect());
            }
        }
    }
    Ok(fragments)
}

fn score(title: &str, path: &str, body: &str, lower: &str, terms: &[&str]) -> (f64, String) {
    let mut value = 0;
    let mut matched = 0;
    let mut first = usize::MAX;
    let mut length = 0;
    for term in terms {
        let mut points = 10 * i32::from(title.contains(term)) + 5 * i32::from(path.contains(term));
        if let Some(at) = lower.find(term) {
            points += 20;
            if at < first {
                first = at;
                length = units(term)
            }
        }
        value += points;
        if points > 0 {
            matched += 1
        }
    }
    let score = value as f64 * (0.5 + matched as f64 / (terms.len().max(1) as f64));
    let mut snippet = String::new();
    if first != usize::MAX {
        let position = units(&lower[..first]);
        let start = position.saturating_sub(60);
        if start > 0 {
            snippet.push('…')
        }
        let segment = body
            .encode_utf16()
            .skip(start)
            .take(position + length + 100 - start)
            .collect::<Vec<_>>();
        let mut newline = false;
        for ch in String::from_utf16_lossy(&segment).chars() {
            if ch == '\n' {
                if !newline {
                    snippet.push(' ')
                }
                newline = true
            } else {
                newline = false;
                snippet.push(ch)
            }
        }
        snippet.push('…')
    }
    (score, snippet)
}

fn score_json(n: f64) -> Value {
    // JS JSON.stringify emits integral scores without a decimal suffix.
    if n.fract() == 0.0 {
        json!(n as u64)
    } else {
        json!(n)
    }
}

pub fn search(
    catalog: &Catalog,
    args: &Value,
    list: bool,
    budget: usize,
    index: &mut index::Index,
) -> ToolResult<Value> {
    let prefix = args["pathPrefix"]
        .as_str()
        .unwrap_or("")
        .trim_end_matches('/');
    let q = args["query"].as_str().unwrap_or("");
    let terms = parse(q);
    let fragments = if list { vec![] } else { fallback(q)? };
    let words: Vec<_> = terms.iter().map(String::as_str).collect();
    let needles: Vec<_> = terms
        .iter()
        .chain(fragments.iter())
        .map(String::as_str)
        .collect();
    let mut hits = vec![];
    let mut partial = vec![];
    let mut unreadable = 0;
    for entry in &catalog.entries {
        if !prefix.is_empty()
            && entry.path != prefix
            && !entry
                .path
                .strip_prefix(prefix)
                .is_some_and(|v| v.starts_with('/'))
        {
            continue;
        }
        let mut item = entry.fields();
        if list {
            catalog::mark(
                &mut item,
                entry.header(&catalog.root, u64::MAX).ok().as_deref(),
            );
            item["score"] = json!(0);
            hits.push(item);
            continue;
        }
        let content = entry.content(&catalog.root, false).ok();
        if content.is_none() {
            unreadable += 1
        }
        let body = content.as_ref().map(|c| c.body.as_str());
        let title = entry.title.to_lowercase();
        let path = entry.path.to_lowercase();
        let lower = body
            .and_then(|b| index.candidate(b, index::Flavor::Raw, &needles))
            .unwrap_or_default();
        let (points, snippet) = score(&title, &path, body.unwrap_or(""), &lower, &words);
        if points > 0.0 {
            catalog::mark(&mut item, body);
            item["score"] = score_json(points);
            if !snippet.is_empty() {
                item["snippet"] = json!(snippet)
            }
            hits.push(item);
            partial.clear();
        } else if hits.is_empty() && !fragments.is_empty() {
            let matched: Vec<_> = fragments
                .iter()
                .map(String::as_str)
                .filter(|s| title.contains(s) || path.contains(s) || lower.contains(s))
                .collect();
            if matched.len() < 2 {
                continue;
            }
            catalog::mark(&mut item, body);
            let (points, snippet) = score(&title, &path, body.unwrap_or(""), &lower, &matched);
            item["score"] = score_json(points * 0.1);
            item["snippet"] = json!(snippet);
            item["matchedFragments"] = json!(matched);
            item["matchType"] = json!("fallback");
            partial.push(item)
        }
    }
    let mut base = catalog.base();
    if hits.is_empty() && !partial.is_empty() {
        hits = partial;
        base["warning"] =
            json!("未找到完整关键词；以下为片段回退候选，不能视为完整命中，请继续核对原文。");
        base["fallbackFragments"] = json!(fragments);
    }
    hits.sort_by(|a, b| {
        b["score"]
            .as_f64()
            .unwrap()
            .total_cmp(&a["score"].as_f64().unwrap())
            .then_with(|| {
                a["relPath"]
                    .as_str()
                    .unwrap()
                    .encode_utf16()
                    .cmp(b["relPath"].as_str().unwrap().encode_utf16())
            })
    });
    base["catalogHash"] = json!(check_hash(
        args,
        "catalogHash",
        hash_list(&hits),
        "源文档列表或检索结果已变化，请从第一页重新查询"
    )?);
    base["unreadableCount"] = json!(unreadable);
    page(hits, base, "results", args, 20, budget)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn query_modes() {
        assert_eq!(
            parse("ABC,。「多 词」X.Y -1.0% ABC"),
            vec!["abc", "多 词", "x.y", "-1.0%"]
        );
        assert_eq!(
            fallback("中文ABC3测试").unwrap(),
            vec!["中文", "abc3", "测试"]
        );
        assert!(fallback("“中文测试”").unwrap().is_empty());
    }
}
