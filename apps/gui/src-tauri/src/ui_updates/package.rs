use std::{collections::BTreeMap, io::Read};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use flate2::read::GzDecoder;
use minisign_verify::{PublicKey, Signature};
use ring::digest;
use serde::Deserialize;

pub(super) const INDEX_LIMIT: usize = 8192;
pub(super) const PACK_LIMIT: usize = 24 * 1024 * 1024;
const RAW_LIMIT: usize = 64 * 1024 * 1024;
pub(super) type Files = BTreeMap<String, Vec<u8>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub(super) struct Manifest {
    application: String,
    schema: u32,
    bridge: u32,
    shell: String,
    pub revision: u32,
    pub size: usize,
    pub sha256: String,
}

pub(super) struct Channel {
    pub shell: String,
    pub public_key: PublicKey,
}

impl Channel {
    pub fn new(shell: String, key: &str) -> Result<Self, String> {
        let bytes = STANDARD.decode(key.trim()).map_err(|_| "公钥格式错误")?;
        let public_key =
            PublicKey::decode(std::str::from_utf8(&bytes).map_err(|_| "公钥编码错误")?)
                .map_err(|_| "界面更新公钥无效")?;
        Ok(Self { shell, public_key })
    }

    pub fn verify(&self, index: &[u8]) -> Result<Manifest, String> {
        if index.len() > INDEX_LIMIT {
            return Err("清单过大".into());
        }
        let envelope: Envelope = serde_json::from_slice(index).map_err(|_| "清单格式错误")?;
        let payload = STANDARD
            .decode(envelope.payload)
            .map_err(|_| "清单编码错误")?;
        let signature = Signature::decode(&envelope.signature).map_err(|_| "签名无效")?;
        self.public_key
            .verify(&payload, &signature, false)
            .map_err(|_| "界面更新签名校验失败")?;
        let m: Manifest = serde_json::from_slice(&payload).map_err(|_| "清单内容无效")?;
        if m.application != "dev.crossagents.tauri-prototype"
            || m.schema != 1
            || m.bridge != 1
            || m.shell != self.shell
        {
            return Err("界面包与当前桌面版本或接口不兼容，请检查桌面更新".into());
        }
        if m.revision == 0
            || !(1..=PACK_LIMIT).contains(&m.size)
            || m.sha256.len() != 64
            || !m.sha256.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err("界面包版本、大小或摘要无效".into());
        }
        Ok(m)
    }
}

pub(super) fn valid_path(path: &str) -> bool {
    path.len() <= 240
        && (path == "index.html" || path.starts_with("assets/"))
        && path.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
        })
}

impl Manifest {
    pub fn unpack(&self, archive: &[u8]) -> Result<Files, String> {
        if archive.len() != self.size {
            return Err("界面包大小不符".into());
        }
        let hash = digest::digest(&digest::SHA256, archive);
        let hex: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
        if hex != self.sha256 {
            return Err("界面包摘要不符".into());
        }
        let mut data = Vec::new();
        GzDecoder::new(archive)
            .take((RAW_LIMIT + 1) as u64)
            .read_to_end(&mut data)
            .map_err(|_| "资源解压失败")?;
        if data.len() > RAW_LIMIT {
            return Err("展开的资源过大".into());
        }
        let entries: Vec<(&str, &str)> =
            serde_json::from_slice(&data).map_err(|_| "资源列表格式错误")?;
        if entries.len() > 4096 {
            return Err("资源数量过多".into());
        }
        let mut files = Files::new();
        for (path, encoded) in entries {
            if !valid_path(path) || files.contains_key(path) {
                return Err("存在不允许的资源路径或同名资源".into());
            }
            files.insert(
                path.to_owned(),
                STANDARD.decode(encoded).map_err(|_| "资源编码错误")?,
            );
        }
        let html = files
            .get("index.html")
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .ok_or("缺少界面入口")?;
        if !html.contains("Content-Security-Policy")
            || !html.contains("ipc: http://ipc.localhost")
            || !html.contains(&format!(
                r#"<meta name="crossagents-ui" content="{}">"#,
                self.revision
            ))
            || !files
                .keys()
                .any(|path| path.ends_with(".js") && html.contains(path))
        {
            return Err("界面入口与资源不匹配".into());
        }
        Ok(files)
    }
}
