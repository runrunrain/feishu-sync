//! Same presence challenge and transient timeout allowance as local-mcp-policy.ts.
use super::*;
use axum::http::Request;
use http_body_util::Empty;
use hyper_util::rt::TokioIo;
use std::{fs, io::ErrorKind};
use tokio::net::TcpStream;

pub struct Policy {
    pub home: PathBuf,
    pub root: PathBuf,
    pub http: bool,
}
const INSTANCE: &str = "x-feishu-sync-mcp-instance";

// Managed HTTP only. Keep portable CLI exit semantics unchanged.
#[derive(PartialEq)]
pub enum Decision {
    Allow,
    RootChanged,
    DesktopUnavailable,
    Timeout,
}

impl Policy {
    async fn challenge(&self) -> Result<bool> {
        let file = self.home.join("run/kb-mcp-desktop.json");
        let data: Value = serde_json::from_slice(&fs::read(file)?)?;
        let port = data["port"]
            .as_u64()
            .filter(|v| (1..=65535).contains(v))
            .ok_or("port")?;
        let id = data["instanceId"]
            .as_str()
            .filter(|s| s.len() == 36 && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
            .ok_or("instance")?;
        let addr = format!("127.0.0.1:{port}");
        let tcp = TcpStream::connect(&addr).await?;
        let (mut sender, connection) =
            hyper::client::conn::http1::handshake(TokioIo::new(tcp)).await?;
        let req = Request::head("/api/health")
            .header("host", addr)
            .header(INSTANCE, id)
            .body(Empty::<axum::body::Bytes>::new())?;
        // With Connection: close, the driver can deliver the HEAD response
        // and finish in the same poll. Always consume that response before
        // deciding the desktop went away. The outer timeout covers both.
        let response = sender.send_request(req);
        tokio::pin!(response);
        let res = tokio::select! {
            res = &mut response => res?,
            _ = connection => response.await?,
        };
        Ok(res.status().is_success() && res.headers().get(INSTANCE).is_some_and(|v| v == id))
    }

    pub async fn allowed(&self) -> Decision {
        let config: Value = match fs::read(self.home.join("config.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            Err(e) if e.kind() == ErrorKind::NotFound => json!({}),
            Err(_) => Value::Null,
        };
        if self.http
            && config["standardKb"]["outputRoot"]
                .as_str()
                .is_some_and(|v| !v.is_empty() && self.root != std::path::Path::new(v))
        {
            return Decision::RootChanged;
        }
        if config.is_object() && config.get("allowStandaloneKbMcp").is_none_or(|v| v == true) {
            return Decision::Allow;
        }
        match timeout(Duration::from_millis(2500), self.challenge()).await {
            Ok(Ok(true)) => Decision::Allow,
            Ok(_) => Decision::DesktopUnavailable,
            Err(_) => Decision::Timeout,
        }
    }

    pub async fn monitor(&self) -> i32 {
        let mut misses = 0;
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            match self.allowed().await {
                Decision::Allow => misses = 0,
                Decision::Timeout if misses < 2 => misses += 1,
                Decision::RootChanged => return 40,
                Decision::DesktopUnavailable => return 41,
                Decision::Timeout => return 42,
            }
        }
    }
}
