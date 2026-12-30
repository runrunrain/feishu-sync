//! Loopback Streamable HTTP for the application and portable stdio.
//! Neither transport accepts filesystem roots or executable names from MCP requests.
mod engine;
mod files;
mod http;
mod index;
mod policy;
mod raw;
mod reader;
mod workbook;
mod worker;

use serde_json::{json, Value};
use std::{env, path::PathBuf, time::Duration};
use tokio::time::timeout;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

const HELP: &str = "feishu-kb-mcp — 本机只读 MCP 服务

用法  feishu-kb-mcp --data-root <数据根> --kb-root <标准库根> [选项]

所有路径均为绝对路径。默认通过 stdio 提供 4 个已发布标准库工具。
  --raw-catalog <文件>  额外提供原始库清单允许的 10 个工具
  --index               在数据根缓存可重建的检索索引
  --http --port <端口>  监听 127.0.0.1 的 /mcp，须设置 KB_LAN_TOKEN_SHA256
  --help                显示帮助
  --version             显示程序版本";

fn arg(key: &str) -> Result<PathBuf> {
    let path = PathBuf::from(
        env::args_os()
            .skip_while(|x| x != key)
            .nth(1)
            .ok_or("missing argument")?,
    );
    if !path.is_absolute() {
        return Err("absolute path required".into());
    }
    Ok(path)
}

fn initialize(params: &Value, instructions: &Value) -> Option<Value> {
    let version = params["protocolVersion"].as_str()?;
    params["clientInfo"]["name"].as_str()?;
    params["clientInfo"]["version"].as_str()?;
    params["capabilities"].as_object()?;
    let negotiated = match version {
        "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25" => version,
        _ => "2025-11-25",
    };
    Some(
        json!({"protocolVersion":negotiated, "capabilities":{"tools":{}},
        "serverInfo":{"name":"feishu-sync-kb","version":"2.0.0"},"instructions":instructions}),
    )
}

fn success(id: &Value, result: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":result})
}
fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
fn failure(code: &str) -> Value {
    let text = json!({"error":{"code":code}}).to_string();
    json!({"isError":true,"content":[{"type":"text","text":text}]})
}

async fn run() -> Result<()> {
    let home = arg("--data-root")?;
    let root = arg("--kb-root")?;
    let http = env::args_os().any(|v| v == "--http");
    let check = policy::Policy { home, root, http };
    if check.allowed().await != policy::Decision::Allow {
        return Err("desktop policy denied".into());
    }
    let engine = engine::Engine::new(&check)?;
    let reason = tokio::select! {
        result = async { if http {http::serve(engine).await} else {reader::serve(engine).await} } => return result,
        code = check.monitor() => code,
        _ = tokio::signal::ctrl_c() => 43,
    };
    if http && env::var("KB_MCP_REPORT_EXIT").as_deref() == Ok("1") {
        std::process::exit(reason);
    }
    Ok(())
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    match env::args_os().nth(1).as_deref().and_then(|s| s.to_str()) {
        Some("--help" | "-h") => return println!("{HELP}"),
        Some("--version" | "-V") => return println!("feishu-kb-mcp {}", env!("CARGO_PKG_VERSION")),
        None => {
            eprintln!("{HELP}");
            std::process::exit(2);
        }
        _ => {}
    }
    if run().await.is_err() {
        eprintln!("feishu-kb-mcp: startup or transport failed. Check --help and desktop policy.");
        std::process::exit(1);
    }
}
