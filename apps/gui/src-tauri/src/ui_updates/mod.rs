//! Signed, same-origin resources for the main desktop UI. No package paths, keys,
//! navigation targets or download URLs are accepted from JavaScript.
mod package;
mod store;

use serde_json::{Value, json};
use std::{
    borrow::Cow,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tauri::{
    AppHandle, Assets, Manager, Wry,
    utils::assets::{AssetKey, AssetsIter, CspHash},
};

use package::{Channel, INDEX_LIMIT};
use store::Store;

#[derive(Clone, Default)]
pub struct UiUpdates {
    inner: Arc<Mutex<Option<Store>>>,
    operation: Arc<tokio::sync::Mutex<()>>,
    disabled: Arc<Mutex<Option<String>>>,
}

struct Resources {
    embedded: Box<dyn Assets<Wry>>,
    ui: UiUpdates,
}

impl Assets<Wry> for Resources {
    fn setup(&self, app: &tauri::App) {
        self.embedded.setup(app);
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        {
            let guard = self.ui.lock();
            if let Some(files) = guard.as_ref().and_then(|s| s.files.as_ref()) {
                // Missing files must never fall through to a different release.
                return files
                    .get(key.as_ref().trim_start_matches('/'))
                    .cloned()
                    .map(Cow::Owned);
            }
        }
        self.embedded.get(key)
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        if let Some(files) = self.ui.lock().as_ref().and_then(|s| s.files.as_ref()) {
            return Box::new(
                files
                    .clone()
                    .into_iter()
                    .map(|(p, b)| (Cow::Owned(format!("/{p}")), Cow::Owned(b))),
            );
        }
        self.embedded.iter()
    }

    fn csp_hashes(&self, key: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.embedded.csp_hashes(key)
    }
}

impl UiUpdates {
    pub fn attach(mut context: tauri::Context<Wry>) -> (Self, tauri::Context<Wry>) {
        let ui = Self::default();
        context.assets = Box::new(Resources {
            embedded: context.assets,
            ui: ui.clone(),
        });
        (ui, context)
    }

    fn lock(&self) -> MutexGuard<'_, Option<Store>> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn initialize(&self, app: &AppHandle) {
        let open = || -> Result<Store, String> {
            if cfg!(debug_assertions) || std::env::args_os().any(|a| a == "--safe-mode") {
                return Err("开发模式或安全模式使用内置界面".into());
            }
            let key = app
                .config()
                .plugins
                .0
                .get("updater")
                .and_then(|v| v["pubkey"].as_str())
                .filter(|k| !k.is_empty())
                .ok_or("当前桌面版未配置签名更新")?;
            let shell = app.package_info().version.to_string();
            let dir = app
                .path()
                .app_local_data_dir()
                .map_err(|e| e.to_string())?
                .join("ui")
                .join(&shell);
            Store::open(dir, Channel::new(shell, key)?)
        };
        match open() {
            Ok(store) => *self.lock() = Some(store),
            Err(e) => *self.disabled.lock().unwrap() = Some(e),
        }
    }

    fn status(&self) -> Value {
        match &*self.lock() {
            Some(s) => json!({
                "enabled": true, "active": s.active(), "previous": s.previous(),
                "available": s.offer.as_ref().map(|o| o.meta.revision),
                "size": s.offer.as_ref().map(|o| o.meta.size),
                "staged": s.staged, "note": s.note, "pending": s.pending().is_some(),
            }),
            None => {
                json!({"enabled": false, "active": 0, "previous": 0, "note": *self.disabled.lock().unwrap()})
            }
        }
    }
}

// A timer belongs to just one activation. An old page cannot acknowledge a newer revision.
pub fn watch(app: &AppHandle) {
    let ui = app.state::<UiUpdates>().inner().clone();
    let Some(generation) = ui.lock().as_ref().and_then(Store::pending) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(if cfg!(test) { 8 } else { 30 })).await;
        {
            let mut guard = ui.lock();
            let Some(store) = guard.as_mut() else { return };
            if store.pending() != Some(generation) {
                return;
            }
            if let Err(e) = store.recover("界面启动超时") {
                *guard = None;
                *ui.disabled.lock().unwrap() =
                    Some(format!("恢复更新记录失败，已使用内置界面（{e}）"));
            }
        }
        watch(&app);
        if let Some(view) = app.get_webview("main") {
            let _ = view.reload();
        }
    });
}

async fn fetch(shell: &str, name: &str, limit: usize) -> Result<Option<Vec<u8>>, String> {
    let url = format!(
        "https://github.com/L1nkkkk/CrossAgents-releases/releases/download/ui-v{shell}/{name}"
    );
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(90))
        .connect_timeout(Duration::from_secs(10));
    if let Some(proxy) = crate::updates::system_proxy_url() {
        builder = builder.proxy(reqwest::Proxy::all(proxy).map_err(|_| "系统代理地址无效")?);
    }
    let mut res = builder
        .build()
        .map_err(|_| "无法初始化更新连接")?
        .get(url)
        .send()
        .await
        .map_err(|_| "无法连接界面更新源")?;
    if res.status() == reqwest::StatusCode::NOT_FOUND && name == "ui.json" {
        return Ok(None);
    }
    if !res.status().is_success() {
        return Err(format!("界面下载失败（HTTP {}）", res.status().as_u16()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| "下载中断，请重试")? {
        if bytes.len() + chunk.len() > limit {
            return Err("下载内容超过大小上限".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Some(bytes))
}

#[tauri::command]
pub fn ui_ready(app: AppHandle, revision: u32) -> Result<(), String> {
    if let Some(store) = app.state::<UiUpdates>().lock().as_mut() {
        store.ready(revision)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn ui_update(app: AppHandle, action: String, revision: u32) -> Result<Value, String> {
    let ui = app.state::<UiUpdates>();
    if action == "status" {
        return Ok(ui.status());
    }
    let _operation = ui.operation.try_lock().map_err(|_| "正在处理界面更新")?;
    let shell = {
        let guard = ui.lock();
        let store = guard.as_ref().ok_or("当前桌面版未启用界面更新")?;
        if store.pending().is_some() {
            return Err("请等待界面加载完成".into());
        }
        store.channel.shell.clone()
    };
    match action.as_str() {
        "check" => {
            ui.lock().as_mut().unwrap().offer = None;
            if let Some(index) = fetch(&shell, "ui.json", INDEX_LIMIT).await? {
                ui.lock().as_mut().unwrap().check(index)?;
            }
        }
        "download" => {
            let limit = ui
                .lock()
                .as_ref()
                .and_then(|s| s.offer.as_ref())
                .filter(|o| o.meta.revision == revision)
                .ok_or("请重新检查界面更新")?
                .meta
                .size;
            let bytes = fetch(&shell, &format!("ui-{revision}.caui"), limit)
                .await?
                .ok_or("界面包不存在")?;
            ui.lock().as_mut().unwrap().stage(revision, &bytes)?;
        }
        "apply" | "rollback" => {
            let view = app.get_webview("main").ok_or("主界面不可用")?;
            {
                let mut guard = ui.lock();
                let store = guard.as_mut().ok_or("界面更新不可用")?;
                if action == "apply" {
                    store.apply(revision)?;
                } else if revision != 0 && store.active() == revision {
                    store.recover("手动回退")?;
                } else {
                    return Err("界面版本已变化，请重试".into());
                }
            }
            watch(&app);
            view.reload().map_err(|e| e.to_string())?;
        }
        _ => return Err("未知的界面更新操作".into()),
    }
    Ok(ui.status())
}

#[cfg(test)]
mod tests;
