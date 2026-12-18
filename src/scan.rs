//! Folder mode: find every changed repository and worktree at or below a folder.
//!
//! `herdr-omnidiff api scan --cwd <dir> [--depth N] [--all]` looks at
//!   * the repository that contains `<dir>`, if any,
//!   * every repository below `<dir>` (up to `depth` levels; hidden folders, symlinks
//!     and dependency/build folders are skipped),
//!   * every worktree of each of them (`git worktree list`), wherever it lives,
//!
//! and reports changes, optionally including clean checkouts and their HEAD. Indexes are never refreshed.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;

use serde::Serialize;

use crate::git::{git_read, repo_root};

pub const DEFAULT_DEPTH: usize = 3;
const MAX_FILES: usize = 50;
const WORKERS: usize = 6;
const SKIP_DIRS: &[&str] = &["node_modules", "target", "dist", "build", "vendor", "Pods"];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ScanEntry {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest: Option<crate::types::CommitEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub error: bool,
}

pub fn scan_folder(root: &Path, depth: usize, include_clean: bool) -> Vec<ScanEntry> {
    let root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());

    let mut found = Vec::new();
    repos_below(&root, 0, depth, &mut found);
    if let Ok(top) = repo_root(&root) {
        found.push(top);
    }

    let mut seen = HashSet::new();
    let mut repos = Vec::new();
    for repo in found {
        for path in std::iter::once(repo.clone()).chain(worktrees(&repo)) {
            let Ok(key) = fs::canonicalize(&path) else { continue };
            if seen.insert(key.clone()) {
                repos.push(key);
            }
        }
    }
    repos.sort();

    let queue = Mutex::new(repos.into_iter().enumerate().collect::<Vec<_>>());
    let results = Mutex::new(Vec::new());
    thread::scope(|s| {
        for _ in 0..WORKERS {
            s.spawn(|| loop {
                let Some((i, repo)) = queue.lock().unwrap().pop() else { break };
                if let Some(entry) = status_entry(&root, &repo, include_clean) {
                    results.lock().unwrap().push((i, entry));
                }
            });
        }
    });
    let mut rows = results.into_inner().unwrap();
    rows.sort_by_key(|(i, _)| *i);
    rows.into_iter().map(|(_, e)| e).collect()
}

fn repos_below(dir: &Path, level: usize, depth: usize, out: &mut Vec<PathBuf>) {
    if dir.join(".git").exists() {
        out.push(dir.to_path_buf());
    }
    if level >= depth {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if !ft.is_dir() {
            continue; // symlinks report as symlinks here, so they are not followed
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') || SKIP_DIRS.contains(&name.as_ref()) {
            continue;
        }
        repos_below(&entry.path(), level + 1, depth, out);
    }
}

fn worktrees(repo: &Path) -> Vec<PathBuf> {
    let Ok(out) = git_read(repo, &["worktree", "list", "--porcelain"]) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out)
        .lines()
        .filter_map(|l| l.strip_prefix("worktree "))
        .map(PathBuf::from)
        .collect()
}

fn label(root: &Path, path: &Path) -> String {
    match path.strip_prefix(root) {
        Ok(rel) if rel.as_os_str().is_empty() => path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.display().to_string()),
        Ok(rel) => rel.display().to_string(),
        Err(_) => path.display().to_string(),
    }
}

fn status_entry(root: &Path, repo: &Path, include_clean: bool) -> Option<ScanEntry> {
    let name = label(root, repo);
    let failed = || ScanEntry {
        name: name.clone(),
        kind: None,
        primary: None,
        cwd: None,
        branch: None,
        count: None,
        latest: None,
        files: None,
        error: true,
    };

    let Ok(out) = git_read(
        repo,
        &[
            "status",
            "--porcelain=v1",
            "--branch",
            "-z",
            "--no-renames",
            "-unormal",
            "--ignore-submodules=dirty",
        ],
    ) else {
        return Some(failed());
    };
    let mut branch = None;
    let mut files: Vec<String> = Vec::new();
    for row in out.split(|b| *b == 0) {
        if let Some(head) = row.strip_prefix(b"## ") {
            branch = Some(branch_name(&String::from_utf8_lossy(head)));
        } else if row.len() > 3 {
            files.push(String::from_utf8_lossy(&row[3..]).into_owned());
        }
    }
    if files.is_empty() && !include_clean {
        return None;
    }

    let Ok(dirs) = git_read(
        repo,
        &["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
    ) else {
        return Some(failed());
    };
    let dirs = String::from_utf8_lossy(&dirs);
    let mut lines = dirs.lines();
    let (git_dir, common) = (lines.next().unwrap_or(""), lines.next().unwrap_or(""));
    let kind = if git_dir == common { "Repo" } else { "Worktree" };
    let primary = Path::new(common)
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();

    Some(ScanEntry {
        name,
        kind: Some(kind),
        primary: Some(primary),
        cwd: Some(repo.display().to_string()),
        branch,
        count: Some(files.len()),
        latest: if files.is_empty() {
            crate::git::commit_log(repo, 1).ok().and_then(|mut log| log.pop())
        } else {
            None
        },
        files: Some(files.into_iter().take(MAX_FILES).collect()),
        error: false,
    })
}

/// The branch from `git status --branch`'s header: `main...origin/main [ahead 1]`,
/// `No commits yet on main`, or `HEAD (no branch)` when detached.
pub(crate) fn branch_name(head: &str) -> String {
    let head = head.strip_prefix("No commits yet on ").unwrap_or(head);
    if head.starts_with("HEAD (no branch)") {
        return "detached HEAD".to_string();
    }
    let head = head.split(" [").next().unwrap_or(head);
    head.split("...").next().unwrap_or(head).trim().to_string()
}
