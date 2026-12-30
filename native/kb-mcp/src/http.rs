//! Only the local address. LAN access remains under the existing CIDR gateway.
use super::*;
use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
    Router,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Instant,
};
use subtle::ConstantTimeEq;
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

const SESSION: &str = "mcp-session-id";
struct Session {
    client: String,
    state: AsyncMutex<Value>,
    touched: Instant,
}
struct Registry {
    sessions: HashMap<String, Arc<Session>>,
    since: Instant,
    failures: u8,
}
struct Gateway {
    digest: String,
    registry: Mutex<Registry>,
    engine: engine::Engine,
    slots: Semaphore,
    encoders: Arc<Semaphore>,
}

fn reply(code: u16, value: Value) -> Response {
    let mut res = (
        StatusCode::from_u16(code).unwrap(),
        if value.is_null() {
            Body::empty()
        } else {
            Body::from(value.to_string())
        },
    )
        .into_response();
    let headers = res.headers_mut();
    headers.insert("cache-control", "no-store".parse().unwrap());
    headers.insert("content-type", "application/json".parse().unwrap());
    if code == 401 {
        headers.insert(
            "www-authenticate",
            "Bearer realm=\"feishu-sync-kb\"".parse().unwrap(),
        );
    }
    if code == 405 {
        headers.insert("allow", "POST, DELETE".parse().unwrap());
    }
    res
}
fn reject(status: u16, code: &str) -> Response {
    reply(status, json!({"error":{"code":code,"message":code}}))
}
impl Gateway {
    fn auth(&self, h: &HeaderMap) -> bool {
        let token = h
            .get("authorization")
            .and_then(|s| s.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .unwrap_or("");
        let actual = hex::encode(Sha256::digest(token.as_bytes()));
        let valid = bool::from(actual.as_bytes().ct_eq(self.digest.as_bytes()));
        valid
            && token.len() == 48
            && token.starts_with("fskb_")
            && token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            && h.get_all("authorization").iter().count() == 1
            && !h.contains_key("x-desktop-token")
            && !h.contains_key("x-cli-token")
    }
    fn check(&self, headers: &HeaderMap) -> Option<Response> {
        let mut reg = self.registry.lock().unwrap();
        if reg.failures >= 10 && reg.since.elapsed().as_secs() < 300 {
            return Some(reject(429, "kb_lan_rate_limited"));
        }
        if reg.since.elapsed().as_secs() >= 60 {
            reg.since = Instant::now();
            reg.failures = 0;
        }
        if !self.auth(headers) {
            reg.failures += 1;
            if reg.failures == 10 {
                reg.since = Instant::now();
            }
            return Some(reject(401, "kb_lan_unauthorized"));
        }
        reg.sessions
            .retain(|_, s| Arc::strong_count(s) > 1 || s.touched.elapsed().as_secs() < 1800);
        None
    }
    fn open(&self, id: &Value, params: &Value) -> Response {
        let Some(info) = initialize(params, &self.engine.catalog["instructions"]) else {
            return reply(400, error(id, -32602, "invalid initialization"));
        };
        let mut reg = self.registry.lock().unwrap();
        if reg.sessions.len() >= 16 {
            let oldest = reg
                .sessions
                .iter()
                .filter(|(_, s)| Arc::strong_count(s) == 1 && s.touched.elapsed().as_secs() > 300)
                .min_by_key(|(_, s)| s.touched)
                .map(|(id, _)| id.clone());
            if let Some(key) = oldest {
                reg.sessions.remove(&key);
            } else {
                return reply(503, error(id, -32000, "kb_sessions_full"));
            }
        }
        let key = uuid::Uuid::new_v4().to_string();
        reg.sessions.insert(
            key.clone(),
            Arc::new(Session {
                client: params["clientInfo"]["name"].as_str().unwrap().into(),
                state: AsyncMutex::new(json!({})),
                touched: Instant::now(),
            }),
        );
        let mut response = reply(200, success(id, info));
        response.headers_mut().insert(SESSION, key.parse().unwrap());
        response
    }
}

async fn handler(State(g): State<Arc<Gateway>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let h = parts.headers;
    if parts.uri.query().is_some() {
        return reject(404, "not_found");
    }
    if h.contains_key("origin") {
        return reject(403, "kb_lan_browser_forbidden");
    }
    if parts.method == Method::HEAD {
        let mut res = reply(204, Value::Null);
        res.headers_mut()
            .insert("x-feishu-kb-local", g.digest.parse().unwrap());
        res.headers_mut()
            .insert("x-feishu-kb-engine", "rust".parse().unwrap());
        return res;
    }
    if let Some(response) = g.check(&h) {
        return response;
    }
    if !matches!(parts.method, Method::POST | Method::DELETE) {
        return reject(405, "method_not_allowed");
    }
    let session = if let Some(value) = h.get(SESSION) {
        let key = value.to_str().unwrap_or("");
        let mut reg = g.registry.lock().unwrap();
        if h.get_all(SESSION).iter().count() != 1 || !reg.sessions.contains_key(key) {
            return reject(404, "session_not_found");
        }
        if parts.method == Method::DELETE {
            reg.sessions.remove(key);
            return reply(200, Value::Null);
        }
        let entry = reg.sessions.get_mut(key).unwrap();
        if let Some(s) = Arc::get_mut(entry) {
            s.touched = Instant::now();
        }
        Some(entry.clone())
    } else {
        None
    };
    if parts.method == Method::DELETE {
        return reject(400, "initialize_required");
    }
    if !h
        .get("content-type")
        .and_then(|s| s.to_str().ok())
        .is_some_and(|s| s.split(';').next() == Some("application/json"))
    {
        return reject(415, "invalid_content_type");
    }
    let bytes = match timeout(Duration::from_secs(10), to_bytes(body, 65536)).await {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => return reject(413, "body_too_large"),
        Err(_) => return reject(408, "timeout"),
    };
    let Ok(msg) = serde_json::from_slice::<Value>(&bytes) else {
        return reply(400, error(&Value::Null, -32700, "invalid JSON"));
    };
    let id = &msg["id"];
    let params = &msg["params"];
    let method = msg["method"].as_str().unwrap_or("");
    if msg["jsonrpc"] != "2.0"
        || method.is_empty()
        || !(id.is_null() || id.is_number() || id.is_string())
    {
        return reply(400, error(&Value::Null, -32600, "invalid request"));
    }
    let Some(session) = session else {
        if method == "initialize" && !id.is_null() {
            return g.open(id, params);
        }
        return reject(400, "initialize_required");
    };
    if id.is_null() && method.starts_with("notifications/") {
        return reply(202, Value::Null);
    }
    if id.is_null() {
        return reject(400, "invalid_request");
    }
    let result = match method {
        "ping" => json!({}),
        "tools/list" => json!({"tools":g.engine.catalog["tools"]}),
        "tools/call" => {
            if !params["name"].is_string()
                || params.get("arguments").is_some_and(|a| !a.is_object())
            {
                return reply(200, error(id, -32602, "invalid arguments"));
            }
            let Ok(_slot) = g.slots.try_acquire() else {
                return reply(200, success(id, failure("kb_busy")));
            };
            let Ok(mut state) = timeout(Duration::from_secs(10), session.state.lock()).await else {
                return reply(200, success(id, failure("kb_busy")));
            };
            if !g
                .registry
                .lock()
                .unwrap()
                .sessions
                .contains_key(h[SESSION].to_str().unwrap_or(""))
            {
                return reject(404, "session_not_found");
            }
            let result = g.engine.call(params, &mut state, &session.client).await;
            drop(state);
            let id = id.clone();
            // Keep large image payloads off the HTTP runtime. A disconnected
            // client's encoder still holds its permit until it actually exits.
            let Ok(permit) = g.encoders.clone().acquire_owned().await else {
                return reject(503, "kb_busy");
            };
            return tokio::task::spawn_blocking(move || {
                let _permit = permit;
                reply(200, success(&id, result))
            })
            .await
            .unwrap_or_else(|_| reject(500, "kb_encoding_failed"));
        }
        _ => return reply(200, error(id, -32601, "method not found")),
    };
    reply(200, success(id, result))
}

pub async fn serve(engine: engine::Engine) -> Result<()> {
    let digest = env::var("KB_LAN_TOKEN_SHA256")?;
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("digest".into());
    }
    let port: u16 = env::args()
        .skip_while(|x| x != "--port")
        .nth(1)
        .ok_or("port")?
        .parse()?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let probe = port == 0 && env::var("KB_MCP_PROBE").as_deref() == Ok("1");
    let address = listener.local_addr()?;
    let gateway = Arc::new(Gateway {
        digest,
        registry: Mutex::new(Registry {
            sessions: HashMap::new(),
            since: Instant::now(),
            failures: 0,
        }),
        engine,
        slots: Semaphore::new(33),
        encoders: Arc::new(Semaphore::new(2)),
    });
    let app = Router::new()
        .route("/mcp", any(handler))
        .with_state(gateway.clone());
    tokio::select! {
        result=axum::serve(listener,app)=>Ok(result?),
        _=gateway.engine.reap()=>Ok(()),
        result = timeout(Duration::from_secs(3), check_listener(address, &gateway.digest)), if probe => {
            result??;
            // Reserved for successful self-probes. A normal early exit is not proof of health.
            std::process::exit(44);
        },
    }
}

// Verify HTTP on an OS-assigned loopback port before withdrawing the fallback.
async fn check_listener(address: std::net::SocketAddr, digest: &str) -> Result<()> {
    let stream = tokio::net::TcpStream::connect(address).await?;
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream)).await?;
    tokio::spawn(conn);
    let request = axum::http::Request::head("/mcp")
        .header("host", address.to_string())
        .body(http_body_util::Empty::<axum::body::Bytes>::new())?;
    let response = sender.send_request(request).await?;
    if response.status() != StatusCode::NO_CONTENT
        || !response
            .headers()
            .get("x-feishu-kb-local")
            .is_some_and(|v| v == digest)
    {
        return Err("listener probe failed".into());
    }
    Ok(())
}
