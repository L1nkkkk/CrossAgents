use super::*;
use anyhow::Result;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const INDEX: &str = include_str!("fixtures/index.json");
const A: &[u8] = include_bytes!("fixtures/codex-a.json");
const B: &[u8] = include_bytes!("fixtures/codex-b.json");
const CLAUDE: &[u8] = include_bytes!("fixtures/claude.json");

fn scope(plugin: &str) -> ModelScope {
    ModelScope {
        plugin: plugin.into(),
        node: Some("node-a".into()),
        driver: format!("{plugin}-native"),
        account: Some("login".into()),
        revision: "generation-42".into(),
    }
}

fn parse(bytes: &[u8]) -> Result<VerifiedData> {
    let mut index: Value = serde_json::from_str(INDEX)?;
    let entry = &mut index["model_overlays_v1"][0];
    entry["files"][0]["sha256"] = json!(format!("{:x}", Sha256::digest(bytes)));
    let entries = parse_model_index(&serde_json::to_vec(&index)?)?;
    parse_model_overlay(&entries[0], bytes)
}

fn a() -> VerifiedData {
    let index = INDEX.replace("2.0.0", "1.0.0").replace(
        "305846651a5a610370c19b78732d7346462096d64a9709496cd0caab57e3ae17",
        "7db7e854aca0b9e90cfa2240d0867de4504525c8729ee21e00b334e1b20fab22",
    );
    let entries = parse_model_index(index.as_bytes()).unwrap();
    parse_model_overlay(&entries[0], A).unwrap()
}

fn ids(catalog: &EffectiveCatalog) -> Vec<&str> {
    catalog.models().map(|m| m.info.id.as_str()).collect()
}

#[test]
fn one_pipeline_for_both_vendors_and_each_revision() {
    let entries = parse_model_index(INDEX.as_bytes()).unwrap();
    let a = a();
    let b = parse_model_overlay(&entries[0], B).unwrap();
    let claude = parse_model_overlay(&entries[1], CLAUDE).unwrap();
    assert_eq!(entries[0].name(), "codex");
    assert_eq!(entries[0].version(), &stable_version("2.0.0").unwrap());
    assert!(entries[0].check_hub_version("0.4.9-rc.1").is_err());
    entries[0].check_hub_version("0.4.10").unwrap();
    for (snapshot, expected, alias, id, efforts, window, image) in [
        (
            &a,
            vec!["demo-a", "demo-old"],
            "demo-fast",
            "demo-a",
            vec!["low", "high"],
            Some(64000),
            true,
        ),
        (
            &b,
            vec!["demo-b"],
            "demo-fast",
            "demo-b",
            vec!["medium"],
            Some(128000),
            false,
        ),
        (
            &claude,
            vec!["opus", "sonnet", "demo-c"],
            "demo-review",
            "demo-c",
            vec![],
            None,
            false,
        ),
    ] {
        let scope = scope(snapshot.entry().name());
        let catalog = merge_models(
            Some(snapshot),
            scope.clone(),
            &MergeInputs {
                transport_image: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(ids(&catalog), expected);
        let choice = resolve_model(&catalog, alias, None).unwrap();
        assert_eq!(choice.scope, scope);
        assert_eq!(choice.model.info.id, id);
        assert_eq!(choice.model.info.efforts.unwrap(), efforts);
        assert_eq!(choice.model.info.context_window, window);
        assert_eq!(choice.model.image, Some(image));
        assert!(resolve_saved_model(&catalog, alias, None).is_err());
        assert!(resolve_model(&catalog, alias, Some("invalid")).is_err());
        assert_eq!(
            resolve_model(&catalog, id, Some(""))
                .unwrap()
                .effort
                .as_deref(),
            Some("")
        );
    }
    assert!(merge_models(Some(&a), scope("claude"), &MergeInputs::default()).is_err());
}

#[test]
fn index_is_separate_stable_and_bound_to_one_file() {
    assert!(
        parse_model_index(br#"{"schema":1,"vendors":[],"future":{"new":1}}"#)
            .unwrap()
            .is_empty()
    );
    for bad in [
        r#"{"schema":1,"model_overlays_v1":null}"#,
        r#"{"schema":1,"model_overlays_v1":[],"model_overlays_v1":[]}"#,
        r#"{"schema":1,"model_overlays_v1":[[]]}"#,
        r#"{"schema":1,"schema":1}"#,
        r#"{"schema":2}"#,
        r#"[1,[]]"#,
    ] {
        assert!(parse_model_index(bad.as_bytes()).is_err(), "{bad}");
    }
    for (old, new) in [
        (r#""name": "codex""#, r#""name":"codex","name":"codex""#),
        (
            r#""path": "models.json""#,
            r#""path":"models.json","path":"models.json""#,
        ),
        ("codex", "unknown"),
        ("claude", "codex"),
        ("overlay\"", "plugin\""),
        ("2.0.0", "0.0.0"),
        ("0.4.9", "v0.4.9"),
        ("0.4.9", "0.4.9-beta"),
        ("overlays/models/", "https://bad/"),
        ("overlays/models/", "../"),
        ("overlays/models/", "overlays/%6dodels/"),
        ("2.0.0/models.json", "1.0.0/models.json"),
        ("models.json\"", "models.json?x\""),
        ("305846", "ABCDEF"),
        ("305846", "0"),
        ("305846", "gggggg"),
    ] {
        let bad = INDEX.replace(old, new);
        assert_ne!(bad, INDEX);
        assert!(parse_model_index(bad.as_bytes()).is_err(), "{old} -> {new}");
    }
    let index: Value = serde_json::from_str(INDEX).unwrap();
    let file = &index["model_overlays_v1"][0]["files"][0];
    for (key, value) in [
        ("version", json!(null)),
        ("min_hub_version", json!(4)),
        ("script", json!("x")),
        ("files", json!([])),
        ("files", json!([file, file])),
        ("files", json!([null])),
        (
            "files",
            json!([[file["path"], file["url"], file["sha256"]]]),
        ),
    ] {
        let mut bad = index.clone();
        bad["model_overlays_v1"][0][key] = value;
        assert!(parse_model_index(&serde_json::to_vec(&bad).unwrap()).is_err());
    }
    for key in ["url", "path", "sha256", "command"] {
        let mut bad = index.clone();
        bad["model_overlays_v1"][0]["files"][0][key] = Value::Null;
        assert!(parse_model_index(&serde_json::to_vec(&bad).unwrap()).is_err());
    }
    for bad in [
        "v1.0.0",
        "01.0.0",
        "1.0.01",
        "1.0",
        " 1.0.0",
        "1.0.0+local",
        "1.0.0-rc1",
        "1000000000.0.0",
    ] {
        assert!(stable_version(bad).is_err(), "{bad}");
    }
    assert!(stable_version("1.10.0").unwrap() > stable_version("1.9.999999999").unwrap());
    let entries = parse_model_index(INDEX.as_bytes()).unwrap();
    assert!(parse_model_overlay(&entries[0], A).is_err());
    assert!(parse_model_overlay(&entries[1], B).is_err());
    assert!(parse_model_overlay(&entries[0], B.trim_ascii_end()).is_err());
}

#[test]
fn rejects_non_data_even_with_matching_digest() {
    for line in include_str!("fixtures/invalid.jsonl").lines() {
        assert!(parse(line.as_bytes()).is_err(), "{line}");
    }
    for raw in [
        r#"{"schema":1,"name":"claude","models":[]}"#,
        r#"{"schema":1,"name":"codex"}"#,
        r#"{"schema":1.0,"name":"codex","models":[]}"#,
        r#"{"schema":1,"name":"codex","models":[],"remove":null}"#,
        r#"{"schema":1,"name":"codex","models":[],"remove":["x","x"]}"#,
        r#"{"schema":1,"name":"codex","models":[{"id":"x"}],"remove":["x"]}"#,
        r#"{"schema":1,"name":"codex","models":[{"id":"x"},{"id":"x"}]}"#,
        r#"{"schema":1,"name":"codex","models":[{"id":"x","aliases":["x"]}]}"#,
        r#"{"schema":1,"name":"codex","models":[{"id":"x","aliases":["y"]},{"id":"y"}]}"#,
        r#"{"schema":1,"name":"codex","models":[{"id":"x","aliases":["z"]},{"id":"y","aliases":["z"]}]}"#,
        r#"{"schema":1,"name":"codex","models":[{"id":"x","aliases":["y","y"]}]}"#,
        r#"{"schema":1,"name":"codex","efforts":[],"models":[]}"#,
    ] {
        assert!(parse(raw.as_bytes()).is_err(), "{raw}");
    }
    let base = json!({"schema":1,"name":"codex","models":[{"id":"x"}]});
    for field in [
        "command",
        "script",
        "url",
        "env",
        "api_key",
        "account",
        "login",
        "proxy",
        "approval",
        "permissions",
        "driver",
        "protocol",
        "price",
        "install",
        "native_command",
        "region",
        "network",
        "credentials",
        "version",
        "probe",
    ] {
        let mut root = base.clone();
        root[field] = json!("extra");
        let mut nested = base.clone();
        nested["models"][0][field] = json!("extra");
        for bad in [root, nested] {
            assert!(parse(bad.to_string().as_bytes()).is_err(), "{bad}");
        }
    }
    for (field, values) in [
        (
            "id",
            json!([
                "",
                "-a",
                "a:b",
                "a b",
                "a/b",
                "a\n",
                "x".repeat(129),
                "🐈",
                null
            ]),
        ),
        (
            "name",
            json!([
                "",
                " a",
                "a ",
                "a\tb",
                "a\u{202e}b",
                "a\u{0345}b",
                "<script>",
                "{{KEY}}",
                "a".repeat(129),
                null
            ]),
        ),
        (
            "aliases",
            json!([
                null,
                ["default"],
                ["a/b"],
                ["a", "b", "c", "d", "e", "f", "g", "h", "i"]
            ]),
        ),
        (
            "efforts",
            json!([
                null,
                "low",
                [""],
                ["HIGH"],
                ["x!"],
                (0..17).map(|i| format!("e{i}")).collect::<Vec<_>>()
            ]),
        ),
        ("image", json!([null, 1, "false"])),
        ("context_window", json!([null, -1, 0, 1.1, "200"])),
    ] {
        for value in values.as_array().unwrap() {
            let mut bad = base.clone();
            bad["models"][0][field] = value.clone();
            assert!(parse(bad.to_string().as_bytes()).is_err(), "{bad}");
        }
    }
}

#[test]
fn bounds_apply_to_bytes_counts_strings_and_exact_integers() {
    for field in ["models", "remove"] {
        let mut data = json!({"schema":1,"name":"codex","models":[]});
        data[field] = Value::Array(
            (0..513)
                .map(|i| {
                    if field == "models" {
                        json!({"id":i.to_string()})
                    } else {
                        json!(i.to_string())
                    }
                })
                .collect(),
        );
        assert!(parse(data.to_string().as_bytes()).is_err());
        data[field].as_array_mut().unwrap().pop();
        parse(data.to_string().as_bytes()).unwrap();
    }
    let mut padded = A.to_vec();
    padded.resize(MAX_MODEL_BYTES, b' ');
    parse(&padded).unwrap();
    padded.push(b' ');
    assert!(parse(&padded).is_err());
    assert!(parse(&[b"\xef\xbb\xbf".as_slice(), A].concat()).is_err());
    parse(json!({"schema":1,"name":"codex","models":[{"id":"X".repeat(128),"name":"测".repeat(128),"context_window":9007199254740991u64}]}).to_string().as_bytes()).unwrap();
}

fn catalog(snapshot: &VerifiedData, inputs: &MergeInputs<'_>) -> EffectiveCatalog {
    merge_models(Some(snapshot), scope(snapshot.entry().name()), inputs).unwrap()
}

#[test]
fn login_evidence_is_scoped_and_an_empty_list_never_falls_back() {
    let a = a();
    let b = parse(B).unwrap();
    let mut first = ModelFacts::id("demo-a");
    first.info.name = "Login A".into();
    first.info.efforts = Some(vec![]);
    first.info.context_window = Some(32000);
    first.info.description = Some("real model".into());
    first.image = Some(false);
    let login = [first];
    let mut inputs = MergeInputs {
        account: Discovery::Known(&login),
        transport_image: Some(true),
        ..Default::default()
    };
    let one = catalog(&a, &inputs);
    assert_eq!(ids(&one), ["demo-a"]);
    let choice = resolve_model(&one, "demo-fast", None).unwrap();
    assert_eq!(choice.model.info, login[0].info);
    assert_eq!(choice.model.image, Some(false));
    assert_eq!(choice.model.effort_sources, [Source::Account]);
    assert!(resolve_model(&one, "demo-fast", Some("low")).is_err());
    let after = catalog(&b, &inputs);
    assert!(ids(&after).is_empty());
    assert!(after.blocked.contains_key("demo-a"));
    assert!(resolve_model(&after, "demo-fast", None).is_err());
    assert_eq!(resolve_model(&one, "demo-fast", None).unwrap(), choice);

    let second = [ModelFacts::id("other/special"), ModelFacts::id("demo-a")];
    inputs.account = Discovery::Known(&second);
    let two = catalog(&a, &inputs);
    assert_eq!(ids(&two), ["other/special", "demo-a"]);
    let model = resolve_model(&two, "demo-fast", Some("high"))
        .unwrap()
        .model;
    assert_eq!(model.info.context_window, Some(64000));
    assert_eq!(model.name_source, Some(Source::Overlay));
    assert_eq!(model.image, Some(true));

    let third = [ModelFacts::id("demo-old")];
    inputs.account = Discovery::Known(&third);
    assert!(resolve_model(&catalog(&a, &inputs), "demo-fast", None).is_err());
    inputs.account = Discovery::Known(&[]);
    inputs.cli = Discovery::Known(&second);
    assert!(ids(&catalog(&a, &inputs)).is_empty());
    inputs.account = Discovery::Fallback(&third);
    assert_eq!(ids(&catalog(&a, &inputs)), ["other/special", "demo-a"]);
    inputs.account = Discovery::Known(&third);
    assert!(ids(&catalog(&a, &inputs)).is_empty());
    inputs.account = Discovery::Unknown;
    inputs.cli = Discovery::Known(&[]);
    assert!(ids(&catalog(&a, &inputs)).is_empty());
    inputs.cli = Discovery::Unknown;
    inputs.transport_image = None;
    let fallback = catalog(&a, &inputs);
    assert_eq!(fallback.source, Source::Builtin);
    assert_eq!(fallback.all_models[0].id_source, Source::Overlay);
    assert_eq!(fallback.all_models[0].image, None);
}

#[test]
fn local_pins_survive_removal_but_cannot_escape_explicit_restrictions() {
    let a = a();
    let b = parse(B).unwrap();
    let mut fixed = ModelFacts::id("demo-a");
    fixed.info.name = "local name".into();
    let config = [ModelFacts::id("custom/path"), fixed];
    let directory = [ModelFacts::id("other")];
    let mut inputs = MergeInputs {
        config: &config,
        directory: &directory,
        account: Discovery::Known(&directory),
        directory_efforts: &["low".into()],
        config_efforts: &["custom".into()],
        ..Default::default()
    };
    let local = catalog(&a, &inputs);
    assert!(local.pinned());
    assert_eq!(ids(&local), ["custom/path", "demo-a"]);
    let choice = resolve_model(&local, "demo-a", Some("custom")).unwrap();
    assert_eq!(choice.model.info.name, "local name");
    assert!(resolve_model(&local, "demo-a", Some("low")).is_err());
    assert_eq!(ids(&catalog(&b, &inputs)), ["custom/path", "demo-a"]);
    inputs.account = Discovery::Known(&[]);
    let empty = catalog(&a, &inputs);
    assert_eq!(empty.all_models.len(), 2);
    assert!(ids(&empty).is_empty());
    inputs.account = Discovery::Unknown;
    let allowed = ["demo-a".into()];
    let lists: &[&[String]] = &[&allowed];
    inputs.allowlists = lists;
    assert_eq!(ids(&catalog(&b, &inputs)), ["demo-a"]);
    let denied = [("demo-a".into(), "account rejected".into())];
    inputs.denied = &denied;
    let blocked = catalog(&b, &inputs);
    assert_eq!(blocked.all_models.len(), 2);
    assert!(ids(&blocked).is_empty());
    assert!(resolve_model(&blocked, "demo-a", None).is_err());
    inputs.config = &[];
    inputs.allowlists = &[];
    assert_eq!(ids(&catalog(&a, &inputs)), ["other"]);
    inputs.blocked = Some("CLI too old");
    assert!(resolve_model(&catalog(&a, &inputs), "other", None).is_err());
}

#[test]
fn intersect_efforts_in_login_order_and_enforce_driver_caps() {
    let a = a();
    let mut login = ModelFacts::id("demo-a");
    login.info.efforts = Some(vec!["max".into(), "high".into(), "low".into()]);
    login.info.context_window = Some(128000);
    login.image = Some(true);
    let mut cli = ModelFacts::id("demo-a");
    cli.info.efforts = Some(vec!["low".into(), "high".into(), "xhigh".into()]);
    let mut driver = ModelFacts::id("demo-a");
    driver.info.context_window = Some(16000);
    driver.image = Some(false);
    let mut inputs = MergeInputs {
        account: Discovery::Known(&[login]),
        cli: Discovery::Known(&[cli]),
        driver: &[driver],
        transport_image: Some(true),
        ..Default::default()
    };
    let choice = resolve_model(&catalog(&a, &inputs), "demo-fast", Some("low")).unwrap();
    assert_eq!(choice.model.info.efforts.unwrap(), ["high", "low"]);
    assert_eq!(choice.model.info.context_window, Some(16000));
    assert_eq!(choice.model.context_source, Some(Source::Driver));
    assert_eq!(choice.model.image, Some(false));
    let local_efforts = ["xhigh".into()];
    inputs.config_efforts = &local_efforts;
    let local = catalog(&a, &inputs);
    assert_eq!(local.all_models[0].info.efforts, Some(vec![]));
    assert!(resolve_model(&local, "demo-fast", Some("xhigh")).is_err());
    inputs.config_efforts = &[];
    inputs.account = Discovery::Unknown;
    inputs.driver = &[];
    inputs.transport_image = Some(false);
    let discovered = catalog(&a, &inputs);
    assert_eq!(discovered.all_models[0].effort_sources, [Source::Cli]);
    assert_eq!(discovered.all_models[0].image, Some(false));
}

#[test]
fn aliases_are_exact_local_to_plugin_and_never_shadow_a_real_id() {
    let a = a();
    let fallback = catalog(&a, &MergeInputs::default());
    for request in [
        "",
        "auto",
        "demo",
        "Demo A",
        "DEMO-FAST",
        "demo-fast ",
        "demo-fast:high",
    ] {
        assert!(
            resolve_model(&fallback, request, None).is_err(),
            "{request}"
        );
    }
    let collision = [ModelFacts::id("demo-fast")];
    let mut inputs = MergeInputs {
        config: &collision,
        ..Default::default()
    };
    assert!(merge_models(Some(&a), scope("codex"), &inputs).is_err());
    inputs.config = &[];
    let rows = [ModelFacts::id("demo-fast"), ModelFacts::id("demo-a")];
    inputs.account = Discovery::Known(&rows);
    let live = catalog(&a, &inputs);
    assert_eq!(live.disabled_aliases, ["demo-fast"]);
    assert_eq!(
        resolve_model(&live, "demo-fast", None)
            .unwrap()
            .model
            .info
            .id,
        "demo-fast"
    );
    inputs.account = Discovery::Unknown;
    let visible = ["demo-old".into()];
    inputs.visible = Some(&visible);
    let hidden = catalog(&a, &inputs);
    assert_eq!(hidden.all_models.len(), 2);
    assert_eq!(ids(&hidden), ["demo-old"]);
    assert!(resolve_model(&hidden, "demo-fast", None).is_err());
    assert!(resolve_model(&hidden, "demo-a", None).is_err());
    let mut index: Value = serde_json::from_str(INDEX).unwrap();
    let bad = br#"{"schema":1,"name":"claude","models":[{"id":"x","aliases":["opus"]}]}"#;
    index["model_overlays_v1"][1]["files"][0]["sha256"] =
        json!(format!("{:x}", Sha256::digest(bad)));
    let entries = parse_model_index(&serde_json::to_vec(&index).unwrap()).unwrap();
    assert!(parse_model_overlay(&entries[1], bad).is_err());
}

#[test]
fn omissions_restore_defaults_without_replaying_an_older_patch() {
    let plain = parse(br#"{"schema":1,"name":"codex","models":[]}"#).unwrap();
    let remove = parse(br#"{"schema":1,"name":"codex","models":[],"remove":["demo-a"]}"#).unwrap();
    let mut base = ModelFacts::id("demo-a");
    base.info.name = "original".into();
    base.info.context_window = Some(4096);
    let mut inputs = MergeInputs {
        fallback: &[base],
        vendor_efforts: Some(&["custom".into()]),
        ..Default::default()
    };
    let updated = catalog(&a(), &inputs);
    assert_eq!(ids(&updated), ["demo-a", "demo-old"]);
    assert_eq!(updated.all_models[0].info.name, "Demo A");
    assert_eq!(updated.all_models[0].id_source, Source::Builtin);
    assert!(ids(&catalog(&remove, &inputs)).is_empty());
    let restored = catalog(&plain, &inputs);
    assert_eq!(ids(&restored), ["demo-a"]);
    let original = &restored.all_models[0];
    assert_eq!(original.info.name, "original");
    assert_eq!(original.info.context_window, Some(4096));
    assert_eq!(original.info.efforts.as_ref().unwrap(), &["custom"]);
    assert!(original.aliases.is_empty());
    inputs.vendor_efforts = Some(&[]);
    let unknown = catalog(&plain, &inputs);
    assert_eq!(unknown.all_models[0].info.efforts, None);
    assert_eq!(unknown.all_models[0].image, None);
}

#[test]
fn transport_and_an_upper_bound_do_not_advertise_model_capability() {
    let b = parse(B).unwrap();
    let mut driver = ModelFacts::id("demo-b");
    driver.info.context_window = Some(200000);
    driver.image = Some(true);
    let inputs = MergeInputs {
        driver: &[driver],
        transport_image: Some(true),
        ..Default::default()
    };
    let selection = resolve_model(&catalog(&b, &inputs), "demo-fast", None).unwrap();
    assert_eq!(selection.model.info.context_window, Some(128000));
    assert_eq!(selection.model.context_source, Some(Source::Overlay));
    assert_eq!(selection.model.image, Some(false));
    let unknown = parse(br#"{"schema":1,"name":"codex","models":[{"id":"demo-b"}]}"#).unwrap();
    let unknown_catalog = catalog(&unknown, &inputs);
    let model = &unknown_catalog.all_models[0];
    assert_eq!(model.image, None);
    assert_eq!(model.info.context_window, None);
    assert_eq!(model.context_source, None);

    let mut smaller = ModelFacts::id("demo-b");
    smaller.info.context_window = Some(32000);
    let limits = MergeInputs {
        driver: &[smaller],
        ..Default::default()
    };
    let limited = resolve_model(&catalog(&b, &limits), "demo-fast", None).unwrap();
    assert_eq!(limited.model.info.context_window, Some(32000));
    assert_eq!(limited.model.context_source, Some(Source::Driver));
}

#[test]
fn actual_driver_windows_fill_gaps_but_do_not_override_account_or_bypass_limits() {
    let b = parse(B).unwrap();
    let mut limit = ModelFacts::id("demo-b");
    limit.info.context_window = Some(200000);
    let mut inputs = MergeInputs {
        driver_windows: &[("other".into(), 4000), ("demo-b".into(), 96000)],
        driver: &[limit],
        ..Default::default()
    };
    let reported = catalog(&b, &inputs);
    assert_eq!(ids(&reported), ["demo-b"]);
    assert_eq!(reported.all_models[0].info.context_window, Some(96000));
    assert_eq!(
        reported.all_models[0].context_source,
        Some(Source::DriverWindow)
    );

    let mut login = ModelFacts::id("demo-b");
    login.info.context_window = Some(64000);
    let rows = [login];
    inputs.account = Discovery::Known(&rows);
    let known = catalog(&b, &inputs);
    assert_eq!(known.all_models[0].info.context_window, Some(64000));
    assert_eq!(known.all_models[0].context_source, Some(Source::Account));

    inputs.account = Discovery::Unknown;
    let larger = [("demo-b".into(), 256000)];
    inputs.driver_windows = &larger;
    let capped = catalog(&b, &inputs);
    assert_eq!(capped.all_models[0].info.context_window, Some(200000));
    assert_eq!(capped.all_models[0].context_source, Some(Source::Driver));
}

#[test]
fn explicit_effort_is_preserved_only_when_not_ruled_out() {
    let data =
        parse(br#"{"schema":1,"name":"codex","models":[{"id":"x","aliases":["fast"]}]}"#).unwrap();
    let mut inputs = MergeInputs {
        vendor_efforts: Some(&[]),
        ..Default::default()
    };
    let unknown = catalog(&data, &inputs);
    let choice = resolve_model(&unknown, "fast", Some("high")).unwrap();
    assert_eq!(choice.effort.as_deref(), Some("high"));
    assert_eq!(choice.model.info.efforts, None);
    assert!(choice.model.effort_sources.is_empty());
    assert_eq!(
        choice,
        resolve_saved_model(&unknown, "x", Some("high")).unwrap()
    );

    let mut login = ModelFacts::id("x");
    login.info.efforts = Some(vec![]);
    let rows = [login];
    inputs.account = Discovery::Known(&rows);
    let none = catalog(&data, &inputs);
    assert!(resolve_model(&none, "fast", Some("high")).is_err());
    assert!(resolve_saved_model(&none, "x", Some("high")).is_err());
    let clear = resolve_model(&none, "fast", Some("")).unwrap();
    assert_eq!(clear.effort.as_deref(), Some(""));
    assert_eq!(clear.model.info.efforts, Some(vec![]));
}

#[test]
fn static_detail_preserves_builtin_order_and_qoder_regions_are_independent() {
    let entries = parse_model_index(INDEX.as_bytes()).unwrap();
    let claude = parse_model_overlay(&entries[1], CLAUDE).unwrap();
    let mut sonnet = ModelFacts::id("sonnet");
    sonnet.info.name = "Sonnet".into();
    let inputs = MergeInputs {
        cli: Discovery::Fallback(&[sonnet]),
        ..Default::default()
    };
    let result = catalog(&claude, &inputs);
    assert_eq!(ids(&result), ["opus", "sonnet", "demo-c"]);
    assert_eq!(result.all_models[1].info.name, "Sonnet");
    assert_eq!(result.all_models[1].name_source, Some(Source::Builtin));

    let cn =
        br#"{"schema":1,"name":"qoder-cn","models":[{"id":"demo-cn","aliases":["demo-fast"]}]}"#;
    let mut index: Value = serde_json::from_str(&INDEX.replace("codex", "qoder-cn")).unwrap();
    index["model_overlays_v1"][0]["files"][0]["sha256"] =
        json!(format!("{:x}", Sha256::digest(cn)));
    let entries = parse_model_index(&serde_json::to_vec(&index).unwrap()).unwrap();
    let data = parse_model_overlay(&entries[0], cn).unwrap();
    assert!(merge_models(Some(&data), scope("qoder"), &MergeInputs::default()).is_err());
    let local = catalog(&data, &MergeInputs::default());
    assert_eq!(ids(&local), ["auto", "demo-cn"]);
    assert_eq!(
        resolve_model(&local, "demo-fast", None)
            .unwrap()
            .model
            .info
            .id,
        "demo-cn"
    );
}
