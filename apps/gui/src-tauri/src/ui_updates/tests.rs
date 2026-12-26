use super::{
    Store,
    package::{Channel, valid_path},
};
use std::{fs, process::Command};
use tempfile::{TempDir, tempdir};

struct Fixtures(TempDir);

impl Fixtures {
    fn new(builds: &[String]) -> Self {
        let dir = tempdir().unwrap();
        let status = Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/src/ui_updates/fixtures.mjs"
            ))
            .arg(dir.path())
            .args(builds)
            .status()
            .unwrap();
        assert!(status.success());
        Self(dir)
    }
    fn bytes(&self, file: &str) -> Vec<u8> {
        fs::read(self.0.path().join(file)).unwrap()
    }
    fn channel(&self, version: &str) -> Channel {
        Channel::new(
            version.to_string(),
            &String::from_utf8(self.bytes("test.pub")).unwrap(),
        )
        .unwrap()
    }
    fn open(&self) -> Store {
        Store::open(self.0.path().join("ui"), self.channel("1.2.3")).unwrap()
    }
    fn stage(&self, store: &mut Store, revision: u32) {
        store
            .check(self.bytes(&format!("{revision}.json")))
            .unwrap();
        store
            .stage(revision, &self.bytes(&format!("{revision}.caui")))
            .unwrap();
    }
    fn activate(&self, store: &mut Store, revision: u32) {
        self.stage(store, revision);
        store.apply(revision).unwrap();
        store.ready(revision).unwrap();
    }
}

#[test]
fn invalid_key_is_rejected() {
    assert!(Channel::new("0.3.38".into(), "broken").is_err());
    for path in [
        "../index.html",
        "/index.html",
        "assets/../x.js",
        "assets//a",
        "assets/a%2fb",
        "assets/a:b",
        "assets/x\\y",
    ] {
        assert!(!valid_path(path));
    }
}

#[test]
fn publisher_and_desktop_agree_and_reject_mismatches() {
    let f = Fixtures::new(&[]);
    let index = f.bytes("1.json");
    assert!(f.channel("1.2.4").verify(&index).is_err());
    let mut s = f.open();
    let mut forged: serde_json::Value = serde_json::from_slice(&index).unwrap();
    forged["payload"] =
        serde_json::from_slice::<serde_json::Value>(&f.bytes("2.json")).unwrap()["payload"].clone();
    assert!(s.check(serde_json::to_vec(&forged).unwrap()).is_err());
    s.check(index).unwrap();
    let mut corrupt = f.bytes("1.caui");
    corrupt[2] ^= 1;
    assert!(s.stage(1, &corrupt).is_err());
    assert!(s.apply(1).is_err());
    assert_eq!(s.active(), 0);
    f.activate(&mut s, 1);
    assert!(s.files.as_ref().unwrap().contains_key("assets/app.js"));
    f.stage(&mut s, 2);
    fs::write(
        f.0.path().join("ui/ui-2.caui"),
        b"changed before activation",
    )
    .unwrap();
    assert!(s.apply(2).is_err());
    assert_eq!(s.staged, None);
    assert_eq!(s.active(), 1);
    f.activate(&mut s, 2);
}

#[test]
fn offline_rollback_survives_restart_and_rejects_stale_manifests() {
    let f = Fixtures::new(&[]);
    let mut s = f.open();
    f.activate(&mut s, 1);
    f.activate(&mut s, 2);
    let mut s = f.open();
    assert_eq!(s.active(), 2);
    s.ready(2).unwrap();
    s.recover("test").unwrap();
    assert_eq!(s.active(), 1);
    s.ready(1).unwrap();
    let mut s = f.open();
    assert_eq!(s.active(), 1);
    s.ready(1).unwrap();
    assert!(s.check(f.bytes("1.json")).is_err());
    s.recover("test").unwrap();
    assert!(s.files.is_none());
    assert_eq!(f.open().active(), 0);
}

#[test]
fn crash_or_corruption_falls_back_without_looping() {
    let f = Fixtures::new(&[]);
    let mut s = f.open();
    f.activate(&mut s, 1);
    f.stage(&mut s, 2);
    s.apply(2).unwrap();
    s.ready(1).unwrap();
    assert!(s.pending().is_some());
    let mut s = f.open();
    assert_eq!(s.active(), 1);
    s.ready(1).unwrap();
    f.activate(&mut s, 2);
    fs::write(f.0.path().join("ui/ui-2.caui"), b"broken").unwrap();
    let s = f.open();
    assert_eq!(s.active(), 1);
    assert_eq!(f.open().active(), 0);
}

/// Isolated WebView2 integration test. No Hub, production key, real browser profile or
/// normal desktop commands are exposed. The real Vite bundles must acknowledge via IPC.
#[cfg(windows)]
#[test]
#[ignore = "requires WebView2 and two --ui-only rehearsal builds"]
fn real_webview_switch_and_recover() {
    use super::{UiUpdates, ui_update, watch};
    use std::time::Duration;
    use tauri::{WebviewUrl, webview::WebviewBuilder, window::WindowBuilder};
    let f = Fixtures::new(&[
        std::env::var("CROSSAGENTS_TEST_UI_A").unwrap(),
        std::env::var("CROSSAGENTS_TEST_UI_B").unwrap(),
    ]);
    let mut s = f.open();
    f.stage(&mut s, 1);
    s.apply(1).unwrap();
    let (ui, mut ctx) = UiUpdates::attach(tauri::generate_context!());
    ctx.config_mut().build.dev_url = None;
    *ui.lock() = Some(s);
    let profile = f.0.path().join("webview");
    let app = tauri::Builder::default()
        .any_thread()
        .manage(ui.clone())
        .invoke_handler(tauri::generate_handler![super::ui_ready, super::ui_update])
        .setup(move |app| {
            let window = WindowBuilder::new(app, "main").visible(false).build()?;
            let builder = WebviewBuilder::new("main", WebviewUrl::App("index.html".into()))
                .data_directory(profile)
                .incognito(true);
            window.add_child(
                builder,
                tauri::LogicalPosition::new(0., 0.),
                tauri::LogicalSize::new(1024., 768.),
            )?;
            watch(app.handle());
            Ok(())
        })
        .build(ctx)
        .unwrap();
    let handle = app.handle().clone();
    let monitor = std::thread::spawn(move || {
        let run = || -> Result<(), String> {
            for (expected, action, revision) in [
                (1, "apply", 2),
                (2, "rollback", 2),
                (1, "apply", 3),
                (1, "finish", 0),
            ] {
                let mut loaded = false;
                for _ in 0..200 {
                    std::thread::sleep(Duration::from_millis(100));
                    if ui
                        .lock()
                        .as_ref()
                        .is_some_and(|s| s.active() == expected && s.pending().is_none())
                    {
                        loaded = true;
                        break;
                    }
                }
                eprintln!("expected {expected}: {}", ui.status());
                if !loaded {
                    return Err("WebView did not acknowledge the expected UI".into());
                }
                if action == "finish" {
                    break;
                }
                if action == "apply" {
                    f.stage(ui.lock().as_mut().unwrap(), revision);
                }
                tauri::async_runtime::block_on(ui_update(handle.clone(), action.into(), revision))?;
            }
            assert_eq!(f.open().active(), 1);
            Ok(())
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(run));
        handle.exit(0);
        result.unwrap()
    });
    app.run_return(|_, _| {});
    monitor.join().unwrap().unwrap();
}
