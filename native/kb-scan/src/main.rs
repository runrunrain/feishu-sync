//! A single in-memory snapshot. Only the parent resolves files and normalizes text.
//! EOF drops all data. Invalid frames end this process so the parent can retry in TS.
use memchr::{memchr_iter, memmem::Finder};
use serde::Deserialize;
use std::io::{self, BufRead, Write};

#[derive(Deserialize)]
struct Document {
    body: String,
    meta: [String; 4],
    #[serde(skip)]
    newlines: Vec<usize>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Request {
    Load { docs: Vec<Document> },
    Terms { terms: Vec<String> },
    Grep { literal: String },
}

const MAX_HITS: usize = 100_000;

fn scan(docs: &[Document], request: Request) -> Option<Vec<Vec<usize>>> {
    let mut hits = 0;
    let mut result = Vec::new();
    match request {
        Request::Terms { terms } => {
            for term in terms {
                let finder = Finder::new(&term);
                let mut row = vec![];
                for (i, doc) in docs.iter().enumerate() {
                    if finder.find(doc.body.as_bytes()).is_some()
                        || doc.meta.iter().any(|s| finder.find(s.as_bytes()).is_some())
                    {
                        hits += 1;
                        if hits > MAX_HITS {
                            return None;
                        }
                        row.push(i);
                    }
                }
                result.push(row);
            }
        }
        Request::Grep { literal } if !literal.is_empty() && !literal.contains('\n') => {
            let finder = Finder::new(&literal);
            for (i, doc) in docs.iter().enumerate() {
                let mut start = 0;
                let mut row = vec![i];
                let bytes = doc.body.as_bytes();
                while let Some(offset) = finder.find(&bytes[start..]) {
                    hits += 1;
                    if hits > MAX_HITS {
                        return None;
                    }
                    let line = doc.newlines.partition_point(|&n| n < start + offset);
                    row.push(line);
                    let Some(end) = doc.newlines.get(line) else {
                        break;
                    };
                    start = end + 1;
                }
                if row.len() > 1 {
                    result.push(row);
                }
            }
        }
        _ => return None,
    }
    Some(result)
}

fn main() -> io::Result<()> {
    let mut snapshot = Vec::new();
    let mut out = io::stdout().lock();
    for frame in io::stdin().lock().lines() {
        match serde_json::from_str(&frame?)? {
            Request::Load { mut docs } => {
                for doc in &mut docs {
                    doc.newlines = memchr_iter(b'\n', doc.body.as_bytes()).collect();
                }
                snapshot = docs;
                writeln!(out, "\"kb-scan-v1\"")?;
            }
            query => {
                serde_json::to_writer(&mut out, &scan(&snapshot, query))?;
                writeln!(out)?;
            }
        }
        out.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(text: &str) -> Document {
        Document {
            body: text.into(),
            newlines: memchr_iter(b'\n', text.as_bytes()).collect(),
            meta: ["标题".into(), "标签".into(), "路径".into(), "摘要".into()],
        }
    }

    #[test]
    fn counts_physical_lines_once_and_matches_metadata() {
        let docs = [doc("中文中文\n\n🍎中文\n"), doc("别的")];
        let hits = scan(
            &docs,
            Request::Grep {
                literal: "中文".into(),
            },
        )
        .unwrap();
        assert_eq!(hits, vec![vec![0, 0, 2]]);
        let terms = scan(
            &docs,
            Request::Terms {
                terms: vec![
                    "🍎".into(),
                    "标题".into(),
                    "标签".into(),
                    "摘要".into(),
                    "空".into(),
                ],
            },
        )
        .unwrap();
        assert_eq!(
            terms,
            vec![vec![0], vec![0, 1], vec![0, 1], vec![0, 1], vec![]]
        );
    }

    #[test]
    fn declines_unrepresentable_or_oversized_output() {
        let docs = [doc(&"x\n".repeat(MAX_HITS + 1))];
        for literal in ["", "x\n", "x"] {
            assert!(scan(
                &docs,
                Request::Grep {
                    literal: literal.into()
                }
            )
            .is_none())
        }
    }
}
