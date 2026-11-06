use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use sha2::{Digest, Sha256};

use crate::actions::{load_reviewed_map, load_undo_summary, make_file_review_key};
use crate::types::{
    CommitEntry, CommitFilesResponse, FileEntry, PictureMedia, StatusResponse,
};

pub const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const READ_FLAGS: &[&str] = &[
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "diff.autoRefreshIndex=false",
];

pub fn hex_sha256(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

pub fn short_sha256(bytes: &[u8]) -> String {
    let full = hex_sha256(bytes);
    full[..16].to_string()
}

pub fn resolve_app_home(explicit: Option<&str>) -> PathBuf {
    if let Some(p) = explicit.filter(|s| !s.is_empty()) {
        return PathBuf::from(p);
    }
    if let Ok(p) = env::var("HERDR_APP_HOME")
        && !p.is_empty()
    {
        return PathBuf::from(p);
    }
    let home = env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".config").join("herdr-app")
}

pub fn find_omnidiff_bin() -> Option<String> {
    if let Ok(bin) = env::var("OMNIDIFF_BIN")
        && !bin.is_empty()
        && Path::new(&bin).is_file()
    {
        return Some(bin);
    }
    let home = env::var("HOME").unwrap_or_default();
    let mut candidates = vec![
        PathBuf::from("/opt/homebrew/bin/omnidiff"),
        PathBuf::from("/usr/local/bin/omnidiff"),
    ];
    if !home.is_empty() {
        candidates.push(PathBuf::from(&home).join(".cargo/bin/omnidiff"));
        candidates.push(PathBuf::from(&home).join(".local/bin/omnidiff"));
        candidates.push(PathBuf::from(&home).join(".nix-profile/bin/omnidiff"));
    }
    candidates.push(PathBuf::from("/run/current-system/sw/bin/omnidiff"));
    candidates.push(PathBuf::from("/usr/bin/omnidiff"));

    for c in candidates {
        if c.is_file() {
            return Some(c.to_string_lossy().into_owned());
        }
    }
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            let p = dir.join("omnidiff");
            if p.is_file() {
                return Some(p.to_string_lossy().into_owned());
            }
        }
    }
    None
}

pub fn git_read(cwd: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(READ_FLAGS)
        .args(args)
        .output()
        .with_context(|| format!("failed to spawn git {}", args.join(" ")))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!(
            "git {} failed: {}",
            args.join(" "),
            stderr.trim().lines().next().unwrap_or("unknown error")
        );
    }
    Ok(out.stdout)
}

pub fn git_write(cwd: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .output()
        .with_context(|| format!("failed to spawn git {}", args.join(" ")))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let msg = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        bail!("git {} failed: {}", args.join(" "), msg);
    }
    Ok(out.stdout)
}

pub fn repo_root(cwd: &Path) -> Result<PathBuf> {
    let out = git_read(cwd, &["rev-parse", "--show-toplevel"])
        .with_context(|| format!("{} is not a git repository", cwd.display()))?;
    Ok(PathBuf::from(String::from_utf8_lossy(&out).trim()))
}

pub fn has_head(root: &Path) -> bool {
    git_read(root, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_ok()
}

#[derive(Debug, Clone)]
struct RawStatusItem {
    status: String,
    path: String,
    old_path: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
struct NumStat {
    add: usize,
    del: usize,
    binary: bool,
}

fn parse_name_status_z(bytes: &[u8]) -> Vec<RawStatusItem> {
    let mut fields = bytes
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).into_owned());
    let mut items = Vec::new();
    while let Some(tok) = fields.next() {
        let code = tok.chars().next().unwrap_or('M');
        let status = code.to_string();
        let Some(first) = fields.next() else { break };
        if matches!(code, 'R' | 'C') {
            let Some(second) = fields.next() else { break };
            items.push(RawStatusItem {
                status,
                path: second,
                old_path: Some(first),
            });
        } else {
            items.push(RawStatusItem {
                status,
                path: first,
                old_path: None,
            });
        }
    }
    items
}

fn parse_numstat_z(bytes: &[u8]) -> HashMap<String, NumStat> {
    let mut map = HashMap::new();
    let mut parts_iter = bytes.split(|&b| b == 0).filter(|s| !s.is_empty());
    while let Some(entry) = parts_iter.next() {
        let text = String::from_utf8_lossy(entry);
        let mut cols = text.splitn(3, '\t');
        let (Some(a_str), Some(d_str), Some(rest)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        let binary = a_str == "-" || d_str == "-";
        let add = a_str.parse::<usize>().unwrap_or(0);
        let del = d_str.parse::<usize>().unwrap_or(0);
        let path = if rest.is_empty() {
            // Rename/copy format in `-z`: `add\tdel\t\0old_path\0new_path\0`
            let _old = parts_iter.next();
            match parts_iter.next() {
                Some(new_p) => String::from_utf8_lossy(new_p).into_owned(),
                None => continue,
            }
        } else {
            rest.to_string()
        };
        let prev = map.entry(path).or_insert_with(NumStat::default);
        prev.add += add;
        prev.del += del;
        prev.binary |= binary;
    }
    map
}

fn parse_untracked_z(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect()
}

const LOG_FORMAT: &str = "--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s";

fn parse_commits_z(bytes: &[u8]) -> Vec<CommitEntry> {
    bytes
        .split(|&b| b == 0)
        .filter(|r| !r.is_empty())
        .filter_map(|rec| {
            let text = String::from_utf8_lossy(rec);
            let mut f = text.trim_end_matches('\n').split('\x1f');
            Some(CommitEntry {
                hash: f.next()?.to_string(),
                short: f.next()?.to_string(),
                author: f.next()?.to_string(),
                date: f.next()?.to_string(),
                subject: f.next().unwrap_or("").to_string(),
            })
        })
        .collect()
}

fn untracked_stat(root: &Path, rel_path: &str) -> NumStat {
    let full = root.join(rel_path);
    let Ok(meta) = fs::metadata(&full) else {
        return NumStat::default();
    };
    if !meta.is_file() || meta.len() > 512 * 1024 {
        return NumStat::default();
    }
    let Ok(bytes) = fs::read(&full) else {
        return NumStat::default();
    };
    if bytes.iter().take(8000).any(|&b| b == 0) {
        return NumStat {
            add: 0,
            del: 0,
            binary: true,
        };
    }
    let mut lines = bytes.iter().filter(|&&b| b == b'\n').count();
    if !bytes.is_empty() && !bytes.ends_with(b"\n") {
        lines += 1;
    }
    NumStat {
        add: lines,
        del: 0,
        binary: false,
    }
}

pub fn load_status(cwd: &Path, app_home: &Path, commit_limit: usize) -> Result<StatusResponse> {
    let root = repo_root(cwd)?;
    let head_exists = has_head(&root);

    let (
        branch_res,
        unstaged_ns,
        unstaged_num,
        untracked_res,
        staged_ns,
        staged_num,
        all_ns,
        all_num,
        commits_res,
    ) = std::thread::scope(|s| {
        let root_ref = &root;
        let t_branch = s.spawn(move || {
            git_read(root_ref, &["branch", "--show-current"])
                .ok()
                .map(|b| String::from_utf8_lossy(&b).trim().to_string())
                .filter(|s| !s.is_empty())
        });
        let t_unstaged_ns =
            s.spawn(move || git_read(root_ref, &["diff", "--name-status", "-M", "-z"]));
        let t_unstaged_num =
            s.spawn(move || git_read(root_ref, &["diff", "--numstat", "-M", "-z"]));
        let t_untracked = s.spawn(move || {
            git_read(
                root_ref,
                &["ls-files", "--others", "--exclude-standard", "-z"],
            )
        });
        let t_staged_ns =
            s.spawn(move || git_read(root_ref, &["diff", "--cached", "--name-status", "-M", "-z"]));
        let t_staged_num =
            s.spawn(move || git_read(root_ref, &["diff", "--cached", "--numstat", "-M", "-z"]));
        let t_all_ns = s.spawn(move || {
            if head_exists {
                git_read(root_ref, &["diff", "HEAD", "--name-status", "-M", "-z"])
            } else {
                Ok(Vec::new())
            }
        });
        let t_all_num = s.spawn(move || {
            if head_exists {
                git_read(root_ref, &["diff", "HEAD", "--numstat", "-M", "-z"])
            } else {
                Ok(Vec::new())
            }
        });
        let t_commits = s.spawn(move || {
            if head_exists && commit_limit > 0 {
                let lim = commit_limit.to_string();
                git_read(
                    root_ref,
                    &["log", "-z", "-n", &lim, "--date=short", LOG_FORMAT],
                )
                .ok()
            } else {
                None
            }
        });

        (
            t_branch.join().unwrap(),
            t_unstaged_ns.join().unwrap(),
            t_unstaged_num.join().unwrap(),
            t_untracked.join().unwrap(),
            t_staged_ns.join().unwrap(),
            t_staged_num.join().unwrap(),
            t_all_ns.join().unwrap(),
            t_all_num.join().unwrap(),
            t_commits.join().unwrap(),
        )
    });

    let unstaged_raw = parse_name_status_z(&unstaged_ns?);
    let unstaged_stats = parse_numstat_z(&unstaged_num?);
    let untracked_paths = parse_untracked_z(&untracked_res?);
    let staged_raw = parse_name_status_z(&staged_ns?);
    let staged_stats = parse_numstat_z(&staged_num?);

    let staged_set: HashSet<String> = staged_raw.iter().map(|i| i.path.clone()).collect();
    let mut unstaged_set: HashSet<String> = unstaged_raw.iter().map(|i| i.path.clone()).collect();
    for p in &untracked_paths {
        unstaged_set.insert(p.clone());
    }

    let reviewed_map = load_reviewed_map(app_home);
    let root_str = root.to_string_lossy().into_owned();
    let is_path_reviewed = |path: &str| -> bool {
        let key = make_file_review_key(&root_str, path);
        let Some(saved_hash) = reviewed_map.files.get(&key) else {
            return false;
        };
        let full = root.join(path);
        match fs::read(&full) {
            Ok(bytes) => &short_sha256(&bytes) == saved_hash,
            Err(_) => saved_hash == "DELETED",
        }
    };

    // Unstaged list: modified/deleted in working tree + untracked
    let mut unstaged = Vec::new();
    for item in unstaged_raw.into_iter().take(1000) {
        let st = unstaged_stats.get(&item.path).copied().unwrap_or_default();
        let reviewed = is_path_reviewed(&item.path);
        let sp = staged_set.contains(&item.path);
        unstaged.push(FileEntry {
            path: item.path,
            old_path: item.old_path,
            status: item.status,
            untracked: false,
            add: st.add,
            del: st.del,
            binary: st.binary,
            staged_part: sp,
            unstaged_part: true,
            reviewed,
        });
    }
    for (idx, path) in untracked_paths.iter().take(1000).enumerate() {
        let st = if idx < 150 {
            untracked_stat(&root, path)
        } else {
            NumStat::default()
        };
        unstaged.push(FileEntry {
            path: path.clone(),
            old_path: None,
            status: "?".to_string(),
            untracked: true,
            add: st.add,
            del: st.del,
            binary: st.binary,
            staged_part: false,
            unstaged_part: true,
            reviewed: is_path_reviewed(path),
        });
    }

    // Staged list
    let mut staged = Vec::new();
    for item in staged_raw.into_iter().take(1000) {
        let st = staged_stats.get(&item.path).copied().unwrap_or_default();
        let reviewed = is_path_reviewed(&item.path);
        let up = unstaged_set.contains(&item.path);
        staged.push(FileEntry {
            path: item.path,
            old_path: item.old_path,
            status: item.status,
            untracked: false,
            add: st.add,
            del: st.del,
            binary: st.binary,
            staged_part: true,
            unstaged_part: up,
            reviewed,
        });
    }

    // All uncommitted (Working Tree vs HEAD)
    let mut all = Vec::new();
    if head_exists {
        let all_raw = parse_name_status_z(&all_ns?);
        let all_stats = parse_numstat_z(&all_num?);
        for item in all_raw.into_iter().take(1000) {
            let st = all_stats.get(&item.path).copied().unwrap_or_default();
            let sp = staged_set.contains(&item.path);
            let up = unstaged_set.contains(&item.path);
            let reviewed = is_path_reviewed(&item.path);
            all.push(FileEntry {
                path: item.path,
                old_path: item.old_path,
                status: item.status,
                untracked: false,
                add: st.add,
                del: st.del,
                binary: st.binary,
                staged_part: sp,
                unstaged_part: up,
                reviewed,
            });
        }
        for (idx, path) in untracked_paths.iter().take(1000).enumerate() {
            let st = if idx < 150 {
                untracked_stat(&root, path)
            } else {
                NumStat::default()
            };
            all.push(FileEntry {
                path: path.clone(),
                old_path: None,
                status: "?".to_string(),
                untracked: true,
                add: st.add,
                del: st.del,
                binary: st.binary,
                staged_part: false,
                unstaged_part: true,
                reviewed: is_path_reviewed(path),
            });
        }
    } else {
        // Unborn HEAD: merge staged and unstaged
        let mut seen = HashSet::new();
        for f in &staged {
            seen.insert(f.path.clone());
            all.push(f.clone());
        }
        for f in &unstaged {
            if !seen.contains(&f.path) {
                all.push(f.clone());
            }
        }
    }

    let commits = commits_res
        .as_deref()
        .map(parse_commits_z)
        .unwrap_or_default();
    let (undo_top, undo_count) = load_undo_summary(app_home, &root_str);

    Ok(StatusResponse {
        root: root_str,
        branch: branch_res,
        has_head: head_exists,
        omnidiff_bin: find_omnidiff_bin(),
        all,
        unstaged,
        staged,
        commits,
        undo_top,
        undo_count,
    })
}

pub fn commit_base(root: &Path, hash: &str) -> Result<String> {
    let out = git_read(root, &["rev-list", "--parents", "-n", "1", hash])?;
    let text = String::from_utf8_lossy(&out);
    Ok(text
        .split_whitespace()
        .nth(1)
        .unwrap_or(EMPTY_TREE)
        .to_string())
}

pub fn load_commit_files(cwd: &Path, hash: &str) -> Result<CommitFilesResponse> {
    let root = repo_root(cwd)?;
    let base = commit_base(&root, hash)?;
    let ns = git_read(root.as_path(), &["diff", "--name-status", "-M", "-z", &base, hash])?;
    let num = git_read(root.as_path(), &["diff", "--numstat", "-M", "-z", &base, hash])?;
    let raw = parse_name_status_z(&ns);
    let stats = parse_numstat_z(&num);
    let files = raw
        .into_iter()
        .map(|item| {
            let st = stats.get(&item.path).copied().unwrap_or_default();
            FileEntry {
                path: item.path,
                old_path: item.old_path,
                status: item.status,
                untracked: false,
                add: st.add,
                del: st.del,
                binary: st.binary,
                staged_part: false,
                unstaged_part: false,
                reviewed: false,
            }
        })
        .collect();
    Ok(CommitFilesResponse {
        hash: hash.to_string(),
        base,
        files,
    })
}

/// Reads a git blob (`rev == ""` means index `:<path>`, otherwise `<rev>:<path>`).
/// Returns `None` when that path does not exist in that revision/index.
pub fn git_blob(root: &Path, rev: &str, path: &str) -> Option<Vec<u8>> {
    let spec = if rev.is_empty() {
        format!(":{path}")
    } else {
        format!("{rev}:{path}")
    };
    git_read(root, &["show", &spec]).ok()
}

pub struct MaterializedPair {
    pub before_path: PathBuf,
    pub after_path: PathBuf,
    pub before_bytes: Vec<u8>,
    pub after_bytes: Vec<u8>,
    pub worktree_sha256: Option<String>,
    pub picture_media: Option<PictureMedia>,
}

fn safe_rel_path(rel: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in Path::new(rel).components() {
        if let std::path::Component::Normal(os) = comp {
            out.push(os);
        }
    }
    if out.as_os_str().is_empty() {
        out.push("file");
    }
    out
}

fn write_scratch_file(base_dir: &Path, slot: &str, rel_path: &str, bytes: &[u8]) -> Result<PathBuf> {
    let dest = base_dir.join(slot).join(safe_rel_path(rel_path));
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&dest, bytes)?;
    Ok(dest)
}

fn is_previewable_image(path: &str) -> Option<&'static str> {
    let lower = path.to_ascii_lowercase();
    for ext in ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"] {
        if lower.ends_with(&format!(".{ext}")) {
            return Some(ext);
        }
    }
    None
}

fn stage_picture_media(
    app_home: &Path,
    path: &str,
    before_bytes: &[u8],
    after_bytes: &[u8],
) -> Option<PictureMedia> {
    let ext = is_previewable_image(path)?;
    let media_dir = app_home.join("data").join("omnidiff").join("media");
    let _ = fs::create_dir_all(&media_dir);

    let write_one = |bytes: &[u8]| -> Option<String> {
        if bytes.is_empty() {
            return None;
        }
        let name = format!("{}.{ext}", short_sha256(bytes));
        let full = media_dir.join(&name);
        if !full.exists() {
            fs::write(&full, bytes).ok()?;
        }
        Some(format!("data/omnidiff/media/{name}"))
    };

    let before_rel = write_one(before_bytes);
    let after_rel = write_one(after_bytes);
    if before_rel.is_none() && after_rel.is_none() {
        None
    } else {
        Some(PictureMedia {
            before_rel,
            after_rel,
        })
    }
}

pub fn materialize_pair(
    root: &Path,
    app_home: &Path,
    scratch_ns: &str,
    scope: &str,
    path: &str,
    old_path: Option<&str>,
    commit_hash: Option<&str>,
) -> Result<MaterializedPair> {
    let scratch_dir = app_home.join("data").join("omnidiff").join(scratch_ns);
    let prev_path = old_path.unwrap_or(path);
    let wt_full = root.join(path);
    let wt_bytes = if wt_full.is_file() {
        Some(fs::read(&wt_full)?)
    } else {
        None
    };
    let worktree_sha256 = wt_bytes.as_deref().map(hex_sha256);

    let (before_bytes, after_bytes, use_live_after) = match scope {
        "unstaged" => {
            let b = git_blob(root, "", prev_path).unwrap_or_default();
            let a = wt_bytes.clone().unwrap_or_default();
            (b, a, wt_bytes.is_some())
        }
        "staged" => {
            let b = if has_head(root) {
                git_blob(root, "HEAD", prev_path).unwrap_or_default()
            } else {
                Vec::new()
            };
            let a = git_blob(root, "", path).unwrap_or_default();
            (b, a, false)
        }
        "commit" => {
            let hash = commit_hash.context("commit scope requires --commit <sha>")?;
            let base = commit_base(root, hash)?;
            let b = if base == EMPTY_TREE {
                Vec::new()
            } else {
                git_blob(root, &base, prev_path).unwrap_or_default()
            };
            let a = git_blob(root, hash, path).unwrap_or_default();
            (b, a, false)
        }
        _ => {
            // "all": Working Tree vs HEAD
            let b = if has_head(root) {
                git_blob(root, "HEAD", prev_path).unwrap_or_default()
            } else {
                Vec::new()
            };
            let a = wt_bytes.clone().unwrap_or_default();
            (b, a, wt_bytes.is_some())
        }
    };

    let before_path = write_scratch_file(&scratch_dir, "before", prev_path, &before_bytes)?;
    let after_path = if use_live_after {
        wt_full
    } else {
        write_scratch_file(&scratch_dir, "after", path, &after_bytes)?
    };

    let picture_media = stage_picture_media(app_home, path, &before_bytes, &after_bytes);

    Ok(MaterializedPair {
        before_path,
        after_path,
        before_bytes,
        after_bytes,
        worktree_sha256,
        picture_media,
    })
}
