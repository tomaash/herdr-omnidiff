use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use serde_json::{ Value, json };

fn detect_active_layout(skip_herdr_cli: bool) -> Option<String> {
    if skip_herdr_cli {
        return None;
    }
    let out = Command::new("herdr-app").arg("status").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let val: Value = serde_json::from_slice(&out.stdout).ok()?;
    let layout = val.get("layout")?.as_str()?.trim();
    if layout.is_empty() || layout == "main-omnidiff" {
        None
    } else {
        Some(layout.to_string())
    }
}

fn extract_theme_name(val: &Value, appearance: &str) -> Option<String> {
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(obj) = val.as_object() {
        let primary = if appearance == "light" { "light" } else { "dark" };
        let fallback = if primary == "light" { "dark" } else { "light" };
        for key in [primary, fallback] {
            if let Some(s) = obj.get(key).and_then(Value::as_str) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

/// Determines whether `main-omnidiff` needs a theme synced from the user's previous/base layout.
/// Returns `Some(theme_name)` when `main-omnidiff` has no theme set yet (or when switching fresh
/// from another live layout that has an explicit theme pick).
pub(crate) fn detect_theme_to_sync(
    app_home: &Path,
    live_other_layout: Option<&str>,
    base_layout_name: &str,
) -> Option<String> {
    let settings_val: Value = fs::read_to_string(app_home.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    let appearance = settings_val
        .get("appearance")
        .and_then(Value::as_str)
        .unwrap_or("dark");

    let state_dir = app_home.join("layouts").join(".state");
    let read_state_theme = |layout_name: &str| -> Option<String> {
        let raw = fs::read_to_string(state_dir.join(format!("{layout_name}.json"))).ok()?;
        let v: Value = serde_json::from_str(&raw).ok()?;
        v.get("theme")
            .and_then(|th| extract_theme_name(th, appearance))
            .or_else(|| {
                v.get("file")
                    .and_then(|f| f.get("theme"))
                    .and_then(|th| extract_theme_name(th, appearance))
            })
    };

    if let Some(live) = live_other_layout
        && let Some(t) = read_state_theme(live)
    {
        return Some(t);
    }

    // If `main-omnidiff` already has its own theme pick in `.state/main-omnidiff.json`, keep it.
    if read_state_theme("main-omnidiff").is_some() {
        return None;
    }

    for candidate in [base_layout_name, "main"] {
        if let Some(t) = read_state_theme(candidate) {
            return Some(t);
        }
    }

    settings_val
        .get("theme")
        .and_then(|th| extract_theme_name(th, appearance))
}

fn has_changes_node(node: &Value) -> bool {
    let Some(obj) = node.as_object() else {
        return false;
    };
    if obj.get("id").and_then(Value::as_str) == Some("changes") {
        return true;
    }
    obj.get("children")
        .and_then(Value::as_array)
        .is_some_and(|ch| ch.iter().any(has_changes_node))
}

fn patch_layout_node(node: &mut Value) {
    let Some(obj) = node.as_object_mut() else {
        return;
    };
    if obj.get("id").and_then(Value::as_str) == Some("work-body") {
        obj.insert("resizable".to_string(), Value::Bool(true));
    }
    if obj.get("id").and_then(Value::as_str) == Some("panel") {
        obj.insert("size".to_string(), json!({ "px": 460 }));
        obj.insert("min".to_string(), json!(300));
        obj.insert("max".to_string(), json!(1600));
        obj.insert("resizable".to_string(), Value::Bool(true));
    }
    if obj.get("id").and_then(Value::as_str) == Some("changes") {
        obj.insert("content".to_string(), json!({ "mod": "omnidiff" }));
    }
    if let Some(children) = obj.get_mut("children").and_then(Value::as_array_mut) {
        for child in children {
            patch_layout_node(child);
        }
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path, skip_main_js: bool) -> Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.')
            || name_str == "gpui-kit.d.ts"
            || name_str == "jsconfig.json"
            || (skip_main_js && name_str == "main.js")
        {
            continue;
        }
        let s_path = entry.path();
        let d_path = dst.join(&name);
        if ty.is_dir() {
            copy_dir_recursive(&s_path, &d_path, false)?;
        } else if ty.is_file() {
            let tmp_path = dst.join(format!(".{name_str}.omnidiff-tmp"));
            fs::copy(&s_path, &tmp_path)?;
            fs::rename(&tmp_path, &d_path)?;
        }
    }
    Ok(())
}

pub fn install(repo_dir: &Path, app_home: &Path, skip_herdr_cli: bool) -> Result<Value> {
    let home = env::var("HOME").unwrap_or_else(|_| ".".to_string());
    let bin_dir = PathBuf::from(&home).join(".local").join("bin");
    install_with_bin_dir(repo_dir, app_home, &bin_dir, skip_herdr_cli)
}

pub fn install_with_bin_dir(
    repo_dir: &Path,
    app_home: &Path,
    bin_dir: &Path,
    skip_herdr_cli: bool,
) -> Result<Value> {
    let mod_src = repo_dir.join("mods").join("omnidiff");
    if !mod_src.join("main.js").is_file() {
        bail!("Cannot find mods/omnidiff/main.js in {}", repo_dir.display());
    }

    // 1. Install binary into <bin_dir>/herdr-omnidiff
    fs::create_dir_all(bin_dir)?;
    let current_exe = env::current_exe().context("cannot determine current executable")?;
    let installed_bin = bin_dir.join("herdr-omnidiff");
    if current_exe != installed_bin {
        let tmp_bin = bin_dir.join("herdr-omnidiff.tmp");
        fs::copy(&current_exe, &tmp_bin)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_bin, fs::Permissions::from_mode(0o755))?;
        }
        fs::rename(&tmp_bin, &installed_bin)?;
    }

    // 2. Copy mods/omnidiff to <app_home>/mods/omnidiff and atomically stamp BIN path
    let mod_dst = app_home.join("mods").join("omnidiff");
    copy_dir_recursive(&mod_src, &mod_dst, true)?;
    let main_js = fs::read_to_string(mod_src.join("main.js"))?;
    let bin_escaped = installed_bin.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
    let stamped = main_js.replace(
        "const BIN = \"@HERDR_OMNIDIFF_BIN@\";",
        &format!("const BIN = \"{bin_escaped}\";"),
    );
    let tmp_main_js = mod_dst.join(".main.js.omnidiff-tmp");
    fs::write(&tmp_main_js, stamped)?;
    fs::rename(&tmp_main_js, mod_dst.join("main.js"))?;

    // 3. Create or update layouts/main-omnidiff.json (preserving active custom layout if it has `changes`)
    let layouts_dir = app_home.join("layouts");
    fs::create_dir_all(&layouts_dir)?;
    let data_dir = app_home.join("data").join("omnidiff");
    fs::create_dir_all(&data_dir)?;
    let install_meta_path = data_dir.join("install.json");

    let saved_prev_layout = fs::read_to_string(&install_meta_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("previous_layout")?.as_str().map(String::from));

    let live_other_layout = detect_active_layout(skip_herdr_cli);
    let active_layout = live_other_layout.clone().or(saved_prev_layout);
    let base_layout_name = active_layout
        .as_deref()
        .filter(|name| {
            let p = layouts_dir.join(format!("{name}.json"));
            p.is_file()
                && fs::read_to_string(&p)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .is_some_and(|v| has_changes_node(&v))
        })
        .unwrap_or("main")
        .to_string();

    let theme_to_sync = detect_theme_to_sync(
        app_home,
        live_other_layout.as_deref(),
        &base_layout_name,
    );

    if let Some(prev) = &active_layout {
        let _ = fs::write(
            &install_meta_path,
            serde_json::to_string_pretty(&json!({ "previous_layout": prev }))? + "\n",
        );
    }

    let cloned_layout_path = layouts_dir.join("main-omnidiff.json");
    let mut freshly_cloned = false;
    if !cloned_layout_path.is_file() && !skip_herdr_cli {
        let clone_arg = json!({
            "name": base_layout_name,
            "as": "main-omnidiff",
        })
        .to_string();
        if Command::new("herdr-app")
            .args(["do", "layout.clone", &clone_arg])
            .output()
            .is_ok_and(|o| o.status.success())
            && cloned_layout_path.is_file()
        {
            freshly_cloned = true;
        }
    }

    let source_layout_path = {
        if freshly_cloned || (cloned_layout_path.is_file() && base_layout_name == "main") {
            cloned_layout_path.clone()
        } else {
            let candidate = layouts_dir.join(format!("{base_layout_name}.json"));
            if candidate.is_file() {
                candidate
            } else if cloned_layout_path.is_file() {
                cloned_layout_path.clone()
            } else {
                layouts_dir.join("main.json")
            }
        }
    };
    let mut layout_patched = false;
    if source_layout_path.is_file() {
        let raw = fs::read_to_string(&source_layout_path)?;
        let mut val: Value = serde_json::from_str(&raw)?;
        if val.get("cloned_from").is_none()
            && let Some(obj) = val.as_object_mut()
        {
            obj.insert(
                "cloned_from".to_string(),
                json!({ "name": "main", "version": "1" }),
            );
        }
        patch_layout_node(&mut val);
        let tmp = layouts_dir.join(".main-omnidiff.json.tmp");
        fs::write(&tmp, serde_json::to_string_pretty(&val)? + "\n")?;
        fs::rename(&tmp, &cloned_layout_path)?;
        layout_patched = true;

        if !skip_herdr_cli {
            let switch_arg = json!({ "name": "main-omnidiff" }).to_string();
            let _ = Command::new("herdr-app")
                .args(["do", "layout.switch", &switch_arg])
                .output();
            if let Some(ref theme_name) = theme_to_sync {
                let theme_arg = json!({ "name": theme_name }).to_string();
                let _ = Command::new("herdr-app")
                    .args(["do", "app.theme", &theme_arg])
                    .output();
            }
        }
    }

    // 4. Add cmd-shift-g -> mod.open:omnidiff to keys.json if unbound
    let keys_path = app_home.join("keys.json");
    let mut key_bound = false;
    let mut root_keys: Value = if keys_path.is_file() {
        serde_json::from_str(&fs::read_to_string(&keys_path)?).unwrap_or_else(|_| json!({}))
    } else {
        json!({})
    };
    if let Some(obj) = root_keys.as_object_mut() {
        let global = obj
            .entry("global".to_string())
            .or_insert_with(|| json!({}));
        if let Some(g_obj) = global.as_object_mut()
            && !g_obj.contains_key("cmd-shift-g")
        {
            g_obj.insert(
                "cmd-shift-g".to_string(),
                Value::String("mod.open:omnidiff".to_string()),
            );
            let tmp = app_home.join(".keys.json.tmp");
            fs::write(&tmp, serde_json::to_string_pretty(&root_keys)? + "\n")?;
            fs::rename(&tmp, &keys_path)?;
            key_bound = true;
        }
    }

    Ok(json!({
        "ok": true,
        "binary": installed_bin,
        "mod_dir": mod_dst,
        "layout": if layout_patched { Some(cloned_layout_path) } else { None },
        "key_bound": key_bound,
    }))
}

pub fn uninstall(app_home: &Path, skip_herdr_cli: bool) -> Result<Value> {
    let prev_layout = fs::read_to_string(app_home.join("data/omnidiff/install.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("previous_layout")?.as_str().map(String::from))
        .filter(|name| app_home.join("layouts").join(format!("{name}.json")).is_file())
        .unwrap_or_else(|| "main".to_string());

    if !skip_herdr_cli {
        let switch_arg = json!({ "name": prev_layout }).to_string();
        let _ = Command::new("herdr-app")
            .args(["do", "layout.switch", &switch_arg])
            .output();
    }

    let mod_dst = app_home.join("mods").join("omnidiff");
    if mod_dst.exists() {
        fs::remove_dir_all(&mod_dst)?;
    }
    let cloned_layout = app_home.join("layouts").join("main-omnidiff.json");
    if cloned_layout.is_file() {
        fs::remove_file(&cloned_layout)?;
    }
    let data_dir = app_home.join("data").join("omnidiff");
    if data_dir.exists() {
        let _ = fs::remove_dir_all(&data_dir);
    }

    let keys_path = app_home.join("keys.json");
    if keys_path.is_file()
        && let Ok(raw) = fs::read_to_string(&keys_path)
        && let Ok(mut root_keys) = serde_json::from_str::<Value>(&raw)
        && let Some(g_obj) = root_keys.get_mut("global").and_then(Value::as_object_mut)
        && g_obj.get("cmd-shift-g").and_then(Value::as_str) == Some("mod.open:omnidiff")
    {
        g_obj.remove("cmd-shift-g");
        let tmp = app_home.join(".keys.json.tmp");
        fs::write(&tmp, serde_json::to_string_pretty(&root_keys)? + "\n")?;
        fs::rename(&tmp, &keys_path)?;
    }

    Ok(json!({ "ok": true }))
}
