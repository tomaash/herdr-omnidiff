mod actions;
mod diff_engine;
mod git;
mod installer;
mod scan;
#[cfg(test)]
mod tests;
mod types;

use std::collections::{HashMap, HashSet};
use std::env;
use std::path::PathBuf;
use std::process;

use anyhow::{Context, Result, bail};
use serde_json::json;

use crate::diff_engine::{DiffParams, compute_diff};
use crate::git::{git_write, load_commit_files, load_status, repo_root, resolve_app_home};

struct Args {
    positional: Vec<String>,
    flags: HashMap<String, String>,
    switches: HashSet<String>,
}

const SWITCH_FLAGS: &[&str] = &["skip-herdr-cli", "stage-all", "all"];

impl Args {
    fn parse(raw: Vec<String>) -> Self {
        let mut positional = Vec::new();
        let mut flags = HashMap::new();
        let mut switches = HashSet::new();
        let mut i = 0;
        while i < raw.len() {
            let arg = &raw[i];
            if let Some(name) = arg.strip_prefix("--") {
                if let Some((k, v)) = name.split_once('=') {
                    flags.insert(k.to_string(), v.to_string());
                } else if SWITCH_FLAGS.contains(&name) {
                    if i + 1 < raw.len()
                        && matches!(raw[i + 1].as_str(), "true" | "false" | "1" | "0")
                    {
                        flags.insert(name.to_string(), raw[i + 1].clone());
                        i += 1;
                    } else {
                        switches.insert(name.to_string());
                    }
                } else if i + 1 < raw.len() {
                    flags.insert(name.to_string(), raw[i + 1].clone());
                    i += 1;
                } else {
                    switches.insert(name.to_string());
                }
            } else {
                positional.push(arg.clone());
            }
            i += 1;
        }
        Self {
            positional,
            flags,
            switches,
        }
    }

    fn str_opt(&self, key: &str) -> Option<&str> {
        self.flags.get(key).map(String::as_str)
    }

    fn str_req(&self, key: &str) -> Result<&str> {
        self.str_opt(key)
            .with_context(|| format!("missing required --{key}"))
    }

    fn usize_req(&self, key: &str) -> Result<usize> {
        self.str_req(key)?
            .parse::<usize>()
            .with_context(|| format!("invalid integer for --{key}"))
    }

    fn usize_or(&self, key: &str, default: usize) -> usize {
        self.str_opt(key)
            .and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(default)
    }

    fn has(&self, key: &str) -> bool {
        self.switches.contains(key) || self.flags.get(key).is_some_and(|v| v == "true" || v == "1")
    }
}

fn run() -> Result<()> {
    let raw: Vec<String> = env::args().skip(1).collect();
    if raw.is_empty() || raw[0] == "-h" || raw[0] == "--help" || raw[0] == "help" {
        println!(
            "herdr-omnidiff — OmniDiff backend & installer for Herdr\n\n\
             Usage:\n  \
               herdr-omnidiff install [--repo <dir>] [--app-home <dir>]\n  \
               herdr-omnidiff uninstall [--app-home <dir>]\n  \
               herdr-omnidiff api <command> [--cwd <dir>] [--app-home <dir>] [options...]\n  \
               herdr-omnidiff api scan --cwd <dir> [--depth N] [--all]   (include clean checkouts with --all)"
        );
        return Ok(());
    }

    let args = Args::parse(raw);
    let top = args.positional.first().map(String::as_str).unwrap_or("");
    let app_home = resolve_app_home(args.str_opt("app-home"));

    match top {
        "install" => {
            let repo_dir = args
                .str_opt("repo")
                .map(PathBuf::from)
                .unwrap_or(env::current_dir()?);
            let res = installer::install(&repo_dir, &app_home, args.has("skip-herdr-cli"))?;
            println!("{}", serde_json::to_string_pretty(&res)?);
            return Ok(());
        }
        "uninstall" => {
            let res = installer::uninstall(&app_home, args.has("skip-herdr-cli"))?;
            println!("{}", serde_json::to_string_pretty(&res)?);
            return Ok(());
        }
        "api" => {}
        other => bail!("unknown command '{other}'"),
    }

    let sub = args
        .positional
        .get(1)
        .map(String::as_str)
        .context("missing api subcommand")?;
    let cwd = args
        .str_opt("cwd")
        .map(PathBuf::from)
        .unwrap_or(env::current_dir()?);

    match sub {
        "status" => {
            let commits = args.usize_or("commits", 25);
            let resp = load_status(&cwd, &app_home, commits)?;
            println!("{}", serde_json::to_string(&resp)?);
        }
        "scan" => {
            let depth = args.usize_or("depth", scan::DEFAULT_DEPTH);
            let rows = scan::scan_folder(&cwd, depth, args.has("all"));
            println!("{}", serde_json::to_string(&rows)?);
        }
        "commit-files" => {
            let hash = args.str_req("hash")?;
            let resp = load_commit_files(&cwd, hash)?;
            println!("{}", serde_json::to_string(&resp)?);
        }
        "diff" => {
            let scope = args.str_opt("scope").unwrap_or("all");
            let path = args.str_req("path")?;
            let old_path = args.str_opt("old-path");
            let commit_hash = args.str_opt("commit");
            let preset = args.str_opt("preset").unwrap_or("minimal");
            let context_lines = args.usize_or("context", 3);
            let expanded_folds: HashSet<String> = args
                .str_opt("expand")
                .map(|s| {
                    s.split(',')
                        .filter(|p| !p.is_empty())
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();

            let resp = compute_diff(&DiffParams {
                cwd: &cwd,
                app_home: &app_home,
                scope,
                path,
                old_path,
                commit_hash,
                preset,
                context_lines,
                expanded_folds: &expanded_folds,
            })?;
            println!("{}", serde_json::to_string(&resp)?);
        }
        "stage-file" => {
            let path = args.str_req("path")?;
            let old_path = args.str_opt("old-path");
            actions::stage_file(&cwd, path, old_path)?;
            println!("{}", json!({ "ok": true }));
        }
        "stage-all" => {
            let root = repo_root(&cwd)?;
            git_write(&root, &["add", "-A"])?;
            println!("{}", json!({ "ok": true }));
        }
        "unstage-file" => {
            let path = args.str_req("path")?;
            let old_path = args.str_opt("old-path");
            actions::unstage_file(&cwd, path, old_path)?;
            println!("{}", json!({ "ok": true }));
        }
        "unstage-all" => {
            let root = repo_root(&cwd)?;
            if git::has_head(&root) {
                git_write(&root, &["reset", "HEAD"])?;
            } else {
                git_write(&root, &["rm", "-r", "--cached", "-f", "."])?;
            }
            println!("{}", json!({ "ok": true }));
        }
        "discard-file" => {
            let scope = args.str_opt("scope").unwrap_or("all");
            let path = args.str_req("path")?;
            actions::discard_file(&cwd, &app_home, scope, path)?;
            println!("{}", json!({ "ok": true }));
        }
        "stage-chunk" => {
            let scope = args.str_opt("scope").unwrap_or("unstaged");
            let path = args.str_req("path")?;
            let old_path = args.str_opt("old-path");
            let b_start = args.usize_req("b-start")?;
            let b_end = args.usize_req("b-end")?;
            let a_start = args.usize_req("a-start")?;
            let a_end = args.usize_req("a-end")?;
            let sig = args.str_opt("sig");
            actions::stage_chunk(&cwd, scope, path, old_path, b_start, b_end, a_start, a_end, sig)?;
            println!("{}", json!({ "ok": true }));
        }
        "unstage-chunk" => {
            let scope = args.str_opt("scope").unwrap_or("staged");
            let path = args.str_req("path")?;
            let old_path = args.str_opt("old-path");
            let b_start = args.usize_req("b-start")?;
            let b_end = args.usize_req("b-end")?;
            let a_start = args.usize_req("a-start")?;
            let a_end = args.usize_req("a-end")?;
            let sig = args.str_opt("sig");
            actions::unstage_chunk(&cwd, scope, path, old_path, b_start, b_end, a_start, a_end, sig)?;
            println!("{}", json!({ "ok": true }));
        }
        "revert-chunk" => {
            let scope = args.str_opt("scope").unwrap_or("all");
            let path = args.str_req("path")?;
            let old_path = args.str_opt("old-path");
            let b_start = args.usize_req("b-start")?;
            let b_end = args.usize_req("b-end")?;
            let a_start = args.usize_req("a-start")?;
            let a_end = args.usize_req("a-end")?;
            let expected_hash = args.str_opt("expected-hash");
            let sig = args.str_opt("sig");
            actions::revert_chunk(
                &cwd,
                &app_home,
                scope,
                path,
                old_path,
                b_start,
                b_end,
                a_start,
                a_end,
                expected_hash,
                sig,
            )?;
            println!("{}", json!({ "ok": true }));
        }
        "review-toggle" => {
            let path = args.str_req("path")?;
            let chunk_sig = args.str_opt("chunk-sig");
            let file_sig = args.str_opt("file-sig");
            let reviewed = actions::toggle_review(&cwd, &app_home, path, chunk_sig, file_sig)?;
            println!("{}", json!({ "ok": true, "reviewed": reviewed }));
        }
        "undo" => {
            let restored = actions::pop_undo(&cwd, &app_home)?;
            println!("{}", serde_json::to_string(&json!({ "ok": true, "restored": restored }))?);
        }
        "commit" => {
            let message = args.str_req("message")?;
            let stage_all = args.has("stage-all");
            actions::commit_changes(&cwd, message, stage_all)?;
            println!("{}", json!({ "ok": true }));
        }
        "prepare-tui" => {
            let scope = args.str_opt("scope").unwrap_or("all");
            let path = args.str_opt("path");
            let old_path = args.str_opt("old-path");
            let commit_hash = args.str_opt("commit");
            let preset = args.str_opt("preset").unwrap_or("minimal");
            let palette = args.str_opt("palette");
            let spec = actions::prepare_tui_launch(
                &cwd,
                &app_home,
                scope,
                path,
                old_path,
                commit_hash,
                preset,
                palette,
            )?;
            println!("{}", serde_json::to_string(&spec)?);
        }
        "cleanup" => {
            actions::cleanup_scratch(&app_home)?;
            println!("{}", json!({ "ok": true }));
        }
        other => bail!("unknown api subcommand '{other}'"),
    }

    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!(
            "{}",
            json!({
                "error": format!("{err:#}")
            })
        );
        process::exit(1);
    }
}
