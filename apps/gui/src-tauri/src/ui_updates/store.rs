use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use super::package::{Channel, Files, INDEX_LIMIT, Manifest, PACK_LIMIT};

/// Revision zero always means the embedded build. Only the pointer file changes on activation.
#[derive(Default, Clone, Serialize, Deserialize)]
struct Pointer {
    active: u32,
    previous: u32,
    highest: u32,
    digest: String,
    booting: bool,
}

pub(super) struct Offer {
    pub meta: Manifest,
    pub index: Vec<u8>,
}

pub(super) struct Store {
    dir: PathBuf,
    pub channel: Channel,
    pointer: Pointer,
    pub files: Option<Files>,
    pub offer: Option<Offer>,
    pub staged: Option<u32>,
    pub note: Option<String>,
    generation: u64,
}

fn read(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(limit as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    if bytes.len() > limit {
        return Err("本地资源超过大小上限".into());
    }
    Ok(bytes)
}

fn atomic(path: &Path, parts: &[&[u8]]) -> std::io::Result<()> {
    let mut tmp = NamedTempFile::new_in(path.parent().unwrap())?;
    for part in parts {
        tmp.write_all(part)?;
    }
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

impl Store {
    pub fn open(dir: PathBuf, channel: Channel) -> Result<Self, String> {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join("state.json");
        let pointer: Pointer = if path.try_exists().map_err(|e| e.to_string())? {
            serde_json::from_slice(&read(&path, 4096)?)
                .map_err(|_| "更新记录损坏，已使用内置界面")?
        } else {
            Pointer::default()
        };
        let mut store = Self {
            dir,
            channel,
            pointer,
            files: None,
            offer: None,
            staged: None,
            note: None,
            generation: 0,
        };
        if store.active() != 0 {
            if store.pointer.booting {
                store.recover("上次界面启动未完成")?;
            } else if let Err(e) = store.switch(store.active(), store.previous()) {
                store.recover(&format!("本地界面校验失败（{e}）"))?;
            }
        }
        Ok(store)
    }

    pub fn active(&self) -> u32 {
        self.pointer.active
    }
    pub fn previous(&self) -> u32 {
        self.pointer.previous
    }
    pub fn pending(&self) -> Option<u64> {
        self.pointer.booting.then_some(self.generation)
    }

    fn save(&mut self, pointer: Pointer) -> Result<(), String> {
        let data = serde_json::to_vec(&pointer).map_err(|e| e.to_string())?;
        atomic(&self.dir.join("state.json"), &[&data]).map_err(|e| e.to_string())?;
        self.pointer = pointer;
        Ok(())
    }

    pub fn check(&mut self, index: Vec<u8>) -> Result<(), String> {
        let meta = self.channel.verify(&index)?;
        if meta.revision < self.pointer.highest
            || (meta.revision == self.pointer.highest && meta.sha256 != self.pointer.digest)
        {
            return Err("拒绝旧版清单或被替换的同版本资源".into());
        }
        self.offer = (meta.revision > self.active()).then_some(Offer { meta, index });
        Ok(())
    }

    fn path(&self, revision: u32) -> PathBuf {
        self.dir.join(format!("ui-{revision}.caui"))
    }

    pub fn stage(&mut self, revision: u32, archive: &[u8]) -> Result<(), String> {
        let offer = self
            .offer
            .as_ref()
            .filter(|o| o.meta.revision == revision)
            .ok_or("请重新检查界面更新")?;
        offer.meta.unpack(archive)?;
        let length = (offer.index.len() as u32).to_le_bytes();
        atomic(&self.path(revision), &[&length, &offer.index, archive])
            .map_err(|e| e.to_string())?;
        let mut next = self.pointer.clone();
        next.highest = revision;
        next.digest = offer.meta.sha256.clone();
        self.save(next)?;
        self.staged = Some(revision);
        Ok(())
    }

    fn load(&self, revision: u32) -> Result<Files, String> {
        let bytes = read(&self.path(revision), 4 + INDEX_LIMIT + PACK_LIMIT)?;
        let (len, bytes) = bytes.split_first_chunk::<4>().ok_or("本地界面包不完整")?;
        let (index, archive) = bytes
            .split_at_checked(u32::from_le_bytes(*len) as usize)
            .ok_or("缺少签名清单")?;
        let meta = self.channel.verify(index)?;
        if meta.revision != revision
            || revision > self.pointer.highest
            || (revision == self.pointer.highest && meta.sha256 != self.pointer.digest)
        {
            return Err("本地界面版本不匹配".into());
        }
        meta.unpack(archive)
    }

    fn switch(&mut self, revision: u32, previous: u32) -> Result<(), String> {
        let files = (revision != 0).then(|| self.load(revision)).transpose()?;
        let next = Pointer {
            active: revision,
            previous,
            booting: revision != 0,
            ..self.pointer.clone()
        };
        self.save(next)?;
        self.files = files;
        self.offer = None;
        self.staged = None;
        self.generation += 1;
        Ok(())
    }

    pub fn apply(&mut self, revision: u32) -> Result<(), String> {
        if self.pointer.booting || self.staged != Some(revision) || revision <= self.active() {
            return Err("没有匹配的待应用资源".into());
        }
        if let Err(error) = self.switch(revision, self.active()) {
            self.staged = None;
            return Err(error);
        }
        self.note = None;
        Ok(())
    }

    pub fn recover(&mut self, reason: &str) -> Result<(), String> {
        let previous = self.previous();
        if previous != 0 && previous < self.active() && self.switch(previous, 0).is_ok() {
            self.note = Some(format!("{reason}，已回退至界面 {previous}"));
        } else {
            self.switch(0, 0)?;
            self.note = Some(format!("{reason}，已使用内置界面"));
        }
        Ok(())
    }

    pub fn ready(&mut self, revision: u32) -> Result<(), String> {
        if revision == self.active() && self.pointer.booting {
            self.save(Pointer {
                booting: false,
                ..self.pointer.clone()
            })?;
            // Keep only the last known-good revision and its fallback.
            for entry in fs::read_dir(&self.dir).into_iter().flatten().flatten() {
                let name = entry.file_name();
                if let Some(id) = name
                    .to_str()
                    .and_then(|s| s.strip_prefix("ui-"))
                    .and_then(|s| s.strip_suffix(".caui"))
                    .and_then(|s| s.parse::<u32>().ok())
                    && id != self.active()
                    && id != self.previous()
                    && Some(id) != self.staged
                {
                    let _ = fs::remove_file(self.path(id));
                }
            }
        }
        Ok(())
    }
}
