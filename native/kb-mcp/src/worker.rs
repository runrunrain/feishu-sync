//! The child has no socket, bearer digest or desktop credentials. Serialize the
//! private pipe and drop the child on cancellation to prevent response mixups.
use super::*;
use std::process::Stdio;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    sync::Mutex,
    time::Instant,
};

struct Pipe {
    child: Child,
    output: BufReader<ChildStdout>,
    used: Instant,
}

impl Pipe {
    async fn read(&mut self) -> Result<Value> {
        let mut line = Vec::new();
        (&mut self.output)
            .take(64 * 1024 * 1024)
            .read_until(b'\n', &mut line)
            .await?;
        if line.last() != Some(&b'\n') {
            return Err("invalid worker frame".into());
        }
        Ok(tokio::task::spawn_blocking(move || serde_json::from_slice(&line)).await??)
    }
    async fn start() -> Result<(Self, Value)> {
        let mut command = Command::new(arg("--runtime")?);
        command
            .arg(arg("--worker")?)
            .arg(arg("--kb-root")?)
            .arg(arg("--raw-catalog")?)
            .env_clear()
            .env("FEISHU_SYNC_HOME", arg("--data-root")?)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for key in [
            "SystemRoot",
            "ELECTRON_RUN_AS_NODE",
            "KB_MCP_MAX_CHARS",
            "FEISHU_KB_RANKER",
            "FEISHU_KB_SCAN_BIN",
        ] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command.spawn()?;
        let output = BufReader::new(child.stdout.take().ok_or("worker stdout")?);
        let mut pipe = Self {
            child,
            output,
            used: Instant::now(),
        };
        let catalog = pipe.read().await?;
        if catalog["tools"].as_array().map(Vec::len) != Some(20)
            || !catalog["instructions"].is_string()
        {
            return Err("invalid tool catalog".into());
        }
        Ok((pipe, catalog))
    }
}

pub struct Worker {
    pipe: Mutex<Option<Pipe>>,
    catalog: &'static Value,
}
impl Worker {
    pub fn new(catalog: &'static Value) -> Result<Self> {
        if !arg("--worker")?.is_file() || !arg("--runtime")?.is_file() {
            return Err("missing runtime".into());
        }
        Ok(Self {
            pipe: Mutex::new(None),
            catalog,
        })
    }
    pub async fn reap(&self) {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let mut guard = self.pipe.lock().await;
            if guard
                .as_ref()
                .is_some_and(|p| p.used.elapsed() >= Duration::from_secs(30))
            {
                guard.take();
            }
        }
    }
    pub async fn call(&self, request: Value) -> Result<Value> {
        let mut guard = timeout(Duration::from_secs(10), self.pipe.lock()).await?;
        let mut existing = guard.take();
        if let Some(pipe) = existing.as_mut() {
            if pipe.child.try_wait()?.is_some() {
                existing = None;
            }
        }
        let mut pipe = match existing {
            Some(p) => p,
            _ => {
                let (p, catalog) = Pipe::start().await?;
                if &catalog != self.catalog {
                    return Err("tool catalog changed".into());
                }
                p
            }
        };
        let input = pipe.child.stdin.as_mut().ok_or("stdin")?;
        input.write_all(format!("{request}\n").as_bytes()).await?;
        let response = pipe.read().await?;
        if !response["state"].is_object() || !response["result"]["content"].is_array() {
            return Err("invalid result".into());
        }
        pipe.used = Instant::now();
        *guard = Some(pipe);
        Ok(response)
    }
}
