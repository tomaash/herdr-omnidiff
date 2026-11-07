use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use anyhow::{Context, Result};
use similar::{Algorithm, DiffOp, TextDiff};

use crate::actions::{load_reviewed_map, make_chunk_review_key, make_file_review_key};
use crate::git::{find_omnidiff_bin, materialize_pair, repo_root, short_sha256};
use crate::types::{
    ChangeCounts, ChunkInfo, DiffResponse, MoveInfo, OmniDiffJson, OmniHunk, SplitCell, SplitRow,
    TextSegment, UnifiedRow,
};

const TAB_WIDTH: usize = 4;
const MAX_LINE_CHARS: usize = 2000;
const MAX_RENDER_ROWS: usize = 12_000;
const MAX_OMNIDIFF_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Default)]
struct RowAnnotations {
    has_insert: bool,
    has_delete: bool,
    has_update: bool,
    has_move: bool,
    spans: Vec<(usize, usize, &'static str)>,
    ref_line: Option<usize>,
    move_dest_min: Option<usize>,
    move_dest_max: Option<usize>,
}

impl RowAnnotations {
    fn any_change(&self) -> bool {
        self.has_insert || self.has_delete || self.has_update || self.has_move
    }

    fn is_pure_move(&self) -> bool {
        self.has_move && !self.has_delete && !self.has_insert && !self.has_update
    }

    fn marker(&self, is_before: bool) -> String {
        if self.is_pure_move() {
            "⇄".to_string()
        } else if is_before {
            "-".to_string()
        } else {
            "+".to_string()
        }
    }

    fn row_bg(&self, is_before: bool) -> Option<String> {
        if self.is_pure_move() {
            Some("m".to_string())
        } else if is_before {
            Some("d".to_string())
        } else {
            Some("i".to_string())
        }
    }
}

pub fn split_lines_preserve(text: &str) -> (Vec<&str>, bool) {
    if text.is_empty() {
        return (Vec::new(), true);
    }
    let trailing_nl = text.ends_with('\n');
    let mut lines: Vec<&str> = text.split('\n').collect();
    if trailing_nl {
        lines.pop();
    }
    for line in &mut lines {
        if let Some(stripped) = line.strip_suffix('\r') {
            *line = stripped;
        }
    }
    (lines, trailing_nl)
}

/// Maps a base (`HEAD`) line range `b_start..b_end` onto the corresponding line range
/// `i_start..i_end` in the Git index using Patience `DiffOp`s between `base` and `index`.
/// Returns `None` only when a single non-equal index edit straddles `b_start` or `b_end`.
pub fn map_hunk_to_index(ops: &[DiffOp], b_start: usize, b_end: usize) -> Option<(usize, usize)> {
    if b_start == b_end {
        let p = b_start;
        if ops.is_empty() {
            return if p == 0 { Some((0, 0)) } else { None };
        }
        for op in ops {
            match *op {
                DiffOp::Delete {
                    old_index, old_len, ..
                }
                | DiffOp::Replace {
                    old_index, old_len, ..
                } => {
                    if old_index <= p && p <= old_index + old_len {
                        return None;
                    }
                }
                _ => {}
            }
        }
        for op in ops {
            if let DiffOp::Insert {
                old_index,
                new_index,
                new_len,
            } = *op
                && old_index == p
            {
                return Some((new_index, new_index + new_len));
            }
        }
        for op in ops {
            if let DiffOp::Equal {
                old_index,
                new_index,
                len,
            } = *op
                && old_index <= p
                && p <= old_index + len
            {
                let pos = new_index + (p - old_index);
                return Some((pos, pos));
            }
        }
        return None;
    }

    let mut range: Option<(usize, usize)> = None;
    let mut extend = |s: usize, e: usize| {
        range = Some(match range {
            None => (s, e),
            Some((lo, hi)) => (lo.min(s), hi.max(e)),
        });
    };

    for op in ops {
        match *op {
            DiffOp::Equal {
                old_index,
                new_index,
                len,
            } => {
                let (oh0, oh1) = (old_index, old_index + len);
                if oh1 > b_start && oh0 < b_end {
                    let cs = b_start.max(oh0);
                    let ce = b_end.min(oh1);
                    extend(new_index + (cs - oh0), new_index + (ce - oh0));
                }
            }
            DiffOp::Delete {
                old_index,
                old_len,
                new_index,
            } => {
                let (oh0, oh1) = (old_index, old_index + old_len);
                if (oh0 < b_start && b_start < oh1) || (oh0 < b_end && b_end < oh1) {
                    return None;
                }
                if oh1 > b_start && oh0 < b_end {
                    extend(new_index, new_index);
                }
            }
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                let (oh0, oh1) = (old_index, old_index + old_len);
                if (oh0 < b_start && b_start < oh1) || (oh0 < b_end && b_end < oh1) {
                    return None;
                }
                if oh1 > b_start && oh0 < b_end {
                    extend(new_index, new_index + new_len);
                }
            }
            DiffOp::Insert {
                old_index,
                new_index,
                new_len,
            } => {
                if b_start < old_index && old_index < b_end {
                    extend(new_index, new_index + new_len);
                }
            }
        }
    }

    range
}

#[derive(Debug, Clone, Copy)]
pub struct IndexSnapshot<'a> {
    pub text: Option<&'a str>,
    pub wt_exists: bool,
}

fn decode_text(bytes: &[u8]) -> Option<String> {
    if bytes.starts_with(&[0xFF, 0xFE]) && bytes.len().is_multiple_of(2) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16(&units).ok();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) && bytes.len().is_multiple_of(2) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16(&units).ok();
    }
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return None;
    }
    Some(String::from_utf8_lossy(bytes).into_owned())
}

fn op_priority(op: &str) -> u8 {
    match op {
        "u" => 4,
        "d" => 3,
        "i" => 3,
        "m" => 1,
        _ => 0,
    }
}

/// Slices a single UTF-8 line using Tree-sitter byte offsets, expands tabs to spaces,
/// and coalesces runs with identical operation tags.
pub fn slice_line_segments(
    line: &str,
    spans: &[(usize, usize, &'static str)],
) -> (Vec<TextSegment>, usize) {
    if line.is_empty() {
        return (
            vec![TextSegment {
                t: " ".to_string(),
                op: None,
            }],
            1,
        );
    }

    let trimmed_byte_len = line.trim_end().len();
    let mut edges = vec![0usize, line.len()];
    for &(s, e, _) in spans {
        let cs = line.floor_char_boundary(s.min(trimmed_byte_len));
        let ce = line.floor_char_boundary(e.min(trimmed_byte_len));
        if cs < ce {
            edges.push(cs);
            edges.push(ce);
        }
    }
    edges.sort_unstable();
    edges.dedup();

    let mut out: Vec<TextSegment> = Vec::new();
    let mut display_col = 0usize;
    let mut truncated = false;

    for win in edges.windows(2) {
        let (start, end) = (win[0], win[1]);
        if start >= end {
            continue;
        }
        let mut chosen: Option<&'static str> = None;
        for &(s, e, op) in spans {
            let cs = line.floor_char_boundary(s.min(trimmed_byte_len));
            let ce = line.floor_char_boundary(e.min(trimmed_byte_len));
            if cs <= start
                && end <= ce
                && cs < ce
                && chosen.is_none_or(|prev| op_priority(op) >= op_priority(prev))
            {
                chosen = Some(op);
            }
        }

        let slice = &line[start..end];
        let mut expanded = String::with_capacity(slice.len());
        for ch in slice.chars() {
            if display_col >= MAX_LINE_CHARS {
                expanded.push('…');
                display_col += 1;
                truncated = true;
                break;
            }
            if ch == '\t' {
                let spaces = TAB_WIDTH - (display_col % TAB_WIDTH);
                for _ in 0..spaces {
                    expanded.push(' ');
                }
                display_col += spaces;
            } else {
                expanded.push(ch);
                display_col += 1;
            }
        }

        if !expanded.is_empty() {
            let op_str = chosen.map(str::to_string);
            if let Some(last) = out.last_mut()
                && last.op == op_str
            {
                last.t.push_str(&expanded);
            } else {
                out.push(TextSegment {
                    t: expanded,
                    op: op_str,
                });
            }
        }
        if truncated {
            break;
        }
    }

    (out, display_col.max(1))
}

fn build_row_annotations(
    lines: &[&str],
    hunks: &[OmniHunk],
    counts: &mut ChangeCounts,
    count_moves: bool,
) -> Vec<RowAnnotations> {
    let mut rows = vec![RowAnnotations::default(); lines.len()];
    for h in hunks {
        if h.range.is_empty() {
            continue;
        }
        let tag: &'static str = match h.operation.as_str() {
            "insert" => {
                counts.insertions += 1;
                "i"
            }
            "delete" => {
                counts.deletions += 1;
                "d"
            }
            "update" => {
                counts.updates += 1;
                "u"
            }
            "move" => {
                if count_moves {
                    counts.moves += 1;
                }
                "m"
            }
            _ => continue,
        };
        if lines.is_empty() || h.range.start_row >= lines.len() {
            continue;
        }
        let last_row = h.range.last_touched_row().min(lines.len() - 1);
        for r in h.range.start_row..=last_row {
            let row_len = lines[r].trim_end().len();
            let col_span = h.range.columns_on_row(r, row_len);
            let ann = &mut rows[r];
            if ann.ref_line.is_none() {
                ann.ref_line = h.reference_line;
            }
            match tag {
                "i" => ann.has_insert = true,
                "d" => ann.has_delete = true,
                "u" => ann.has_update = true,
                "m" => {
                    ann.has_move = true;
                    if let Some(dest) = &h.move_target {
                        let d_start = dest.start_row;
                        let d_end = dest.last_touched_row();
                        ann.move_dest_min =
                            Some(ann.move_dest_min.map_or(d_start, |v| v.min(d_start)));
                        ann.move_dest_max =
                            Some(ann.move_dest_max.map_or(d_end, |v| v.max(d_end)));
                    }
                }
                _ => {}
            }
            if let Some((sc, ec)) = col_span {
                ann.spans.push((sc, ec, tag));
            }
        }
    }
    rows
}

const MAX_AST_CACHE_FILES: usize = 48;
const TRIM_AST_CACHE_TO: usize = 32;
static AST_CACHE_SEQ: AtomicU64 = AtomicU64::new(0);

fn preset_cache_slug(preset: &str) -> &'static str {
    match preset {
        "minimal" => "minimal",
        "full" => "full",
        _ => "default",
    }
}

pub(crate) fn ast_cache_path(app_home: &Path, file_sig: &str, preset: &str) -> std::path::PathBuf {
    app_home
        .join("data")
        .join("omnidiff")
        .join("scratch")
        .join("ast-cache")
        .join(format!("{file_sig}-{}.json", preset_cache_slug(preset)))
}

fn prune_ast_cache(cache_dir: &Path) {
    let Ok(rd) = fs::read_dir(cache_dir) else {
        return;
    };
    let mut entries: Vec<(SystemTime, std::path::PathBuf)> = rd
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let p = e.path();
            let name = e.file_name();
            let s = name.to_string_lossy();
            if !s.ends_with(".json") || s.starts_with('.') {
                return None;
            }
            let mtime = e
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            Some((mtime, p))
        })
        .collect();
    if entries.len() <= MAX_AST_CACHE_FILES {
        return;
    }
    entries.sort_unstable_by_key(|(mtime, _)| *mtime);
    let excess = entries.len() - TRIM_AST_CACHE_TO;
    for (_, p) in entries.into_iter().take(excess) {
        let _ = fs::remove_file(p);
    }
}

fn run_omnidiff_cli(
    bin: &str,
    before_path: &Path,
    after_path: &Path,
    preset: &str,
) -> Option<(OmniDiffJson, Vec<u8>)> {
    let mut cmd = Command::new(bin);
    cmd.arg("--mode").arg("json");
    match preset {
        "minimal" => {
            cmd.arg("--minimal");
        }
        "full" => {
            cmd.arg("--full");
        }
        _ => {}
    }
    cmd.arg(before_path).arg(after_path);
    let out = cmd.output().ok()?;
    if !out.status.success() && out.status.code() != Some(1) {
        return None;
    }
    let parsed = serde_json::from_slice::<OmniDiffJson>(&out.stdout).ok()?;
    Some((parsed, out.stdout))
}

fn load_or_run_omnidiff(
    app_home: &Path,
    bin: &str,
    before_path: &Path,
    after_path: &Path,
    preset: &str,
    file_sig: &str,
) -> Option<OmniDiffJson> {
    let cache_file = ast_cache_path(app_home, file_sig, preset);
    if let Ok(bytes) = fs::read(&cache_file)
        && let Ok(cached) = serde_json::from_slice::<OmniDiffJson>(&bytes)
    {
        return Some(cached);
    }

    let (parsed, raw_stdout) = run_omnidiff_cli(bin, before_path, after_path, preset)?;
    if let Some(cache_dir) = cache_file.parent()
        && fs::create_dir_all(cache_dir).is_ok()
    {
        let seq = AST_CACHE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = cache_dir.join(format!(".tmp-{}-{seq}.json", std::process::id()));
        if fs::write(&tmp, &raw_stdout).is_ok() {
            let _ = fs::rename(&tmp, &cache_file);
            prune_ast_cache(cache_dir);
        }
    }
    Some(parsed)
}

pub struct DiffParams<'a> {
    pub cwd: &'a Path,
    pub app_home: &'a Path,
    pub scope: &'a str,
    pub path: &'a str,
    pub old_path: Option<&'a str>,
    pub commit_hash: Option<&'a str>,
    pub preset: &'a str,
    pub context_lines: usize,
    pub expanded_folds: &'a HashSet<String>,
}

pub fn compute_diff(params: &DiffParams<'_>) -> Result<DiffResponse> {
    let root = repo_root(params.cwd)?;
    let root_str = root.to_string_lossy().into_owned();
    let mat = materialize_pair(
        &root,
        params.app_home,
        "scratch",
        params.scope,
        params.path,
        params.old_path,
        params.commit_hash,
    )?;

    let mut sig_buf = Vec::with_capacity(64 + params.path.len());
    sig_buf.extend_from_slice(params.path.as_bytes());
    sig_buf.push(0);
    sig_buf.extend_from_slice(short_sha256(&mat.before_bytes).as_bytes());
    sig_buf.push(b':');
    sig_buf.extend_from_slice(short_sha256(&mat.after_bytes).as_bytes());
    let file_sig = short_sha256(&sig_buf);

    let reviewed_map = load_reviewed_map(params.app_home);
    let file_review_key = make_file_review_key(&root_str, params.path);
    let current_wt_short = mat
        .worktree_sha256
        .as_deref()
        .map(|h| h[..16].to_string())
        .unwrap_or_else(|| "DELETED".to_string());
    let file_reviewed = reviewed_map
        .files
        .get(&file_review_key)
        .is_some_and(|saved| saved == &current_wt_short || saved == &file_sig);

    let within_cap =
        mat.before_bytes.len() <= MAX_OMNIDIFF_BYTES && mat.after_bytes.len() <= MAX_OMNIDIFF_BYTES;
    let omni_opt = if within_cap {
        find_omnidiff_bin().and_then(|bin| {
            load_or_run_omnidiff(
                params.app_home,
                &bin,
                &mat.before_path,
                &mat.after_path,
                params.preset,
                &file_sig,
            )
        })
    } else {
        None
    };

    let engine = if omni_opt.is_some() {
        "omnidiff".to_string()
    } else {
        "fallback".to_string()
    };

    let before_text_opt = decode_text(&mat.before_bytes);
    let after_text_opt = decode_text(&mat.after_bytes);
    let is_binary = omni_opt
        .as_ref()
        .and_then(|o| o.binary)
        .unwrap_or(false)
        || before_text_opt.is_none()
        || after_text_opt.is_none();

    if is_binary {
        let language = omni_opt
            .as_ref()
            .and_then(|o| o.after.language.clone().or_else(|| o.before.language.clone()));
        let content = omni_opt
            .and_then(|o| o.content.or(o.picture));
        return Ok(DiffResponse {
            path: params.path.to_string(),
            old_path: params.old_path.map(str::to_string),
            scope: params.scope.to_string(),
            language,
            encoding: None,
            summary: None,
            large_residual: false,
            engine,
            binary: true,
            content,
            picture_media: mat.picture_media,
            file_sha256: mat.worktree_sha256,
            file_sig,
            file_reviewed,
            counts: ChangeCounts::default(),
            chunks: Vec::new(),
            unified_rows: Vec::new(),
            split_rows: Vec::new(),
            max_unified_chars: 60,
            max_split_chars: 40,
            truncated: false,
        });
    }

    let before_text = before_text_opt.context("missing before text")?;
    let after_text = after_text_opt.context("missing after text")?;
    let index_text_decoded = mat.index_bytes.as_deref().and_then(decode_text);
    let index_snap = IndexSnapshot {
        text: index_text_decoded.as_deref(),
        wt_exists: mat.wt_exists,
    };

    Ok(build_text_diff_response_with_index(
        &root_str,
        params.path,
        params.old_path,
        params.scope,
        &before_text,
        &after_text,
        Some(index_snap),
        omni_opt,
        engine,
        mat.worktree_sha256,
        file_sig,
        file_reviewed,
        &reviewed_map.chunks,
        params.context_lines,
        params.expanded_folds,
    ))
}

#[allow(clippy::too_many_arguments, dead_code)]
pub fn build_text_diff_response(
    root_str: &str,
    path: &str,
    old_path: Option<&str>,
    scope: &str,
    before_text: &str,
    after_text: &str,
    omni_opt: Option<OmniDiffJson>,
    engine: String,
    file_sha256: Option<String>,
    file_sig: String,
    file_reviewed: bool,
    reviewed_chunks: &HashSet<String>,
    context_lines: usize,
    expanded_folds: &HashSet<String>,
) -> DiffResponse {
    build_text_diff_response_with_index(
        root_str,
        path,
        old_path,
        scope,
        before_text,
        after_text,
        None,
        omni_opt,
        engine,
        file_sha256,
        file_sig,
        file_reviewed,
        reviewed_chunks,
        context_lines,
        expanded_folds,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_text_diff_response_with_index(
    root_str: &str,
    path: &str,
    old_path: Option<&str>,
    scope: &str,
    before_text: &str,
    after_text: &str,
    index_snap: Option<IndexSnapshot<'_>>,
    omni_opt: Option<OmniDiffJson>,
    engine: String,
    file_sha256: Option<String>,
    file_sig: String,
    file_reviewed: bool,
    reviewed_chunks: &HashSet<String>,
    context_lines: usize,
    expanded_folds: &HashSet<String>,
) -> DiffResponse {
    let (before_lines, _) = split_lines_preserve(before_text);
    let (after_lines, _) = split_lines_preserve(after_text);

    enum AllStageState<'b> {
        AllStaged,
        AllUnstaged,
        Partial {
            idx_lines: Vec<&'b str>,
            ops: Vec<DiffOp>,
        },
    }
    let all_stage_state = if scope == "all" {
        match index_snap {
            None => AllStageState::AllUnstaged,
            Some(snap) if !snap.wt_exists => {
                if snap.text.is_none() {
                    AllStageState::AllStaged
                } else {
                    AllStageState::AllUnstaged
                }
            }
            Some(IndexSnapshot { text: None, .. }) => AllStageState::AllUnstaged,
            Some(IndexSnapshot {
                text: Some(idx_text),
                ..
            }) => {
                if idx_text == after_text {
                    AllStageState::AllStaged
                } else if idx_text == before_text {
                    AllStageState::AllUnstaged
                } else {
                    let (idx_lines, _) = split_lines_preserve(idx_text);
                    let hi = TextDiff::configure()
                        .algorithm(Algorithm::Patience)
                        .diff_slices(&before_lines, &idx_lines);
                    AllStageState::Partial {
                        ops: hi.ops().to_vec(),
                        idx_lines,
                    }
                }
            }
        }
    } else {
        AllStageState::AllUnstaged
    };

    let mut counts = ChangeCounts::default();
    let (language, encoding, summary, large_residual, mut b_ann, mut a_ann) =
        if let Some(omni) = omni_opt {
            let lang = omni
                .after
                .language
                .clone()
                .or_else(|| omni.before.language.clone());
            let enc = omni
                .after
                .encoding
                .clone()
                .or_else(|| omni.before.encoding.clone());
            let b = build_row_annotations(&before_lines, &omni.before.hunks, &mut counts, true);
            let a = build_row_annotations(&after_lines, &omni.after.hunks, &mut counts, false);
            (
                lang,
                enc,
                omni.summary,
                omni.large_residual,
                b,
                a,
            )
        } else {
            (
                None,
                None,
                None,
                false,
                vec![RowAnnotations::default(); before_lines.len()],
                vec![RowAnnotations::default(); after_lines.len()],
            )
        };

    let text_diff = TextDiff::configure()
        .algorithm(Algorithm::Patience)
        .diff_slices(&before_lines, &after_lines);
    let ops = text_diff.ops();

    let fallback_mode = engine == "fallback";
    if fallback_mode {
        for op in ops {
            match *op {
                DiffOp::Delete {
                    old_index,
                    old_len,
                    ..
                } => {
                    counts.deletions += old_len;
                    for r in old_index..(old_index + old_len) {
                        b_ann[r].has_delete = true;
                        b_ann[r].spans.push((0, before_lines[r].trim_end().len(), "d"));
                    }
                }
                DiffOp::Insert {
                    new_index,
                    new_len,
                    ..
                } => {
                    counts.insertions += new_len;
                    for r in new_index..(new_index + new_len) {
                        a_ann[r].has_insert = true;
                        a_ann[r].spans.push((0, after_lines[r].trim_end().len(), "i"));
                    }
                }
                DiffOp::Replace {
                    old_index,
                    old_len,
                    new_index,
                    new_len,
                } => {
                    counts.updates += old_len.max(new_len);
                    for r in old_index..(old_index + old_len) {
                        b_ann[r].has_delete = true;
                        b_ann[r].spans.push((0, before_lines[r].trim_end().len(), "d"));
                    }
                    for r in new_index..(new_index + new_len) {
                        a_ann[r].has_insert = true;
                        a_ann[r].spans.push((0, after_lines[r].trim_end().len(), "i"));
                    }
                }
                DiffOp::Equal { .. } => {}
            }
        }
    }

    // Build chunks from non-Equal DiffOps (plus any Equal rows OmniDiff explicitly marked).
    #[derive(Debug, Clone)]
    struct Block {
        equal: bool,
        b_start: usize,
        b_end: usize,
        a_start: usize,
        a_end: usize,
    }

    let mut blocks: Vec<Block> = Vec::new();
    for op in ops {
        match *op {
            DiffOp::Equal {
                old_index,
                new_index,
                len,
            } => {
                // Split Equal runs if OmniDiff marked any interior row (e.g., whitespace/move nuances).
                let mut i = 0;
                while i < len {
                    let marked = b_ann[old_index + i].any_change()
                        || a_ann[new_index + i].any_change();
                    let start = i;
                    i += 1;
                    while i < len
                        && (b_ann[old_index + i].any_change()
                            || a_ann[new_index + i].any_change())
                            == marked
                    {
                        i += 1;
                    }
                    blocks.push(Block {
                        equal: !marked,
                        b_start: old_index + start,
                        b_end: old_index + i,
                        a_start: new_index + start,
                        a_end: new_index + i,
                    });
                }
            }
            DiffOp::Delete {
                old_index,
                old_len,
                new_index,
            } => blocks.push(Block {
                equal: false,
                b_start: old_index,
                b_end: old_index + old_len,
                a_start: new_index,
                a_end: new_index,
            }),
            DiffOp::Insert {
                old_index,
                new_index,
                new_len,
            } => blocks.push(Block {
                equal: false,
                b_start: old_index,
                b_end: old_index,
                a_start: new_index,
                a_end: new_index + new_len,
            }),
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => blocks.push(Block {
                equal: false,
                b_start: old_index,
                b_end: old_index + old_len,
                a_start: new_index,
                a_end: new_index + new_len,
            }),
        }
    }

    // Coalesce adjacent non-equal blocks
    let mut merged: Vec<Block> = Vec::with_capacity(blocks.len());
    for blk in blocks {
        if let Some(last) = merged.last_mut()
            && last.equal == blk.equal
        {
            last.b_end = blk.b_end;
            last.a_end = blk.a_end;
            continue;
        }
        merged.push(blk);
    }

    // Pre-assign chunk indices to non-equal blocks so we can cross-link moves
    let mut chunks: Vec<ChunkInfo> = Vec::new();
    let mut block_chunk_idx: Vec<Option<usize>> = vec![None; merged.len()];
    for (bi, blk) in merged.iter().enumerate() {
        if blk.equal {
            continue;
        }
        let idx = chunks.len();
        block_chunk_idx[bi] = Some(idx);

        let mut add = 0usize;
        let mut del = 0usize;
        let mut upd = 0usize;
        let mut mov = 0usize;
        let mut ref_text: Option<String> = None;
        let mut move_to: Option<(usize, usize)> = None;
        let mut move_from: Option<(usize, usize)> = None;

        for ann in &b_ann[blk.b_start..blk.b_end] {
            if ann.has_delete {
                del += 1;
            }
            if ann.has_update {
                upd += 1;
            }
            if ann.has_move {
                mov += 1;
            }
            if ref_text.is_none()
                && let Some(rl) = ann.ref_line
                && rl < before_lines.len()
                && rl < blk.b_start
            {
                ref_text = Some(before_lines[rl].trim().to_string());
            }
            if let (Some(lo), Some(hi)) = (ann.move_dest_min, ann.move_dest_max) {
                move_to = Some(match move_to {
                    None => (lo, hi),
                    Some((mlo, mhi)) => (mlo.min(lo), mhi.max(hi)),
                });
            }
        }
        for ann in &a_ann[blk.a_start..blk.a_end] {
            if ann.has_insert {
                add += 1;
            }
            if ann.has_update && blk.b_start == blk.b_end {
                upd += 1;
            }
            if ann.has_move {
                mov += 1;
            }
            if let Some(rl) = ann.ref_line
                && rl < after_lines.len()
                && rl < blk.a_start
            {
                ref_text = Some(after_lines[rl].trim().to_string());
            }
            if let (Some(lo), Some(hi)) = (ann.move_dest_min, ann.move_dest_max) {
                move_from = Some(match move_from {
                    None => (lo, hi),
                    Some((mlo, mhi)) => (mlo.min(lo), mhi.max(hi)),
                });
            }
        }

        let move_info = if let Some((lo, hi)) = move_to {
            Some(MoveInfo {
                direction: "to".to_string(),
                start_line: lo + 1,
                end_line: hi + 1,
                target_chunk: None,
            })
        } else {
            move_from.map(|(lo, hi)| MoveInfo {
                direction: "from".to_string(),
                start_line: lo + 1,
                end_line: hi + 1,
                target_chunk: None,
            })
        };

        let mut sig_input = format!("{path}:{}:{}\n", blk.b_end - blk.b_start, blk.a_end - blk.a_start);
        for l in &before_lines[blk.b_start..blk.b_end] {
            sig_input.push('-');
            sig_input.push_str(l);
            sig_input.push('\n');
        }
        for l in &after_lines[blk.a_start..blk.a_end] {
            sig_input.push('+');
            sig_input.push_str(l);
            sig_input.push('\n');
        }
        let signature = short_sha256(sig_input.as_bytes());
        let review_key = make_chunk_review_key(root_str, path, &signature);
        let reviewed = file_reviewed || reviewed_chunks.contains(&review_key);
        let patchable = before_lines[blk.b_start..blk.b_end] != after_lines[blk.a_start..blk.a_end];
        let staged = if scope == "staged" {
            true
        } else if scope == "all" && patchable {
            match &all_stage_state {
                AllStageState::AllStaged => true,
                AllStageState::AllUnstaged => false,
                AllStageState::Partial { idx_lines, ops } => {
                    map_hunk_to_index(ops, blk.b_start, blk.b_end).is_some_and(|(is, ie)| {
                        idx_lines[is..ie] == after_lines[blk.a_start..blk.a_end]
                    })
                }
            }
        } else {
            false
        };

        chunks.push(ChunkInfo {
            index: idx,
            b_start: blk.b_start,
            b_end: blk.b_end,
            a_start: blk.a_start,
            a_end: blk.a_end,
            patchable,
            staged,
            breadcrumb: ref_text.map(|s| {
                if s.chars().count() > 72 {
                    format!("{}…", s.chars().take(72).collect::<String>())
                } else {
                    s
                }
            }),
            move_info,
            signature,
            reviewed,
            add,
            del,
            upd,
            mov,
            unified_row: 0,
            split_row: 0,
        });
    }

    // Cross-link `move_info.target_chunk`
    let chunk_bounds: Vec<(usize, usize, usize, usize)> = chunks
        .iter()
        .map(|c| (c.b_start, c.b_end, c.a_start, c.a_end))
        .collect();
    for c in &mut chunks {
        let Some(mi) = &mut c.move_info else { continue };
        let target_row0 = mi.start_line.saturating_sub(1);
        mi.target_chunk = if mi.direction == "to" {
            chunk_bounds
                .iter()
                .position(|&(_, _, a0, a1)| target_row0 >= a0 && target_row0 < a1.max(a0 + 1))
        } else {
            chunk_bounds
                .iter()
                .position(|&(b0, b1, _, _)| target_row0 >= b0 && target_row0 < b1.max(b0 + 1))
        };
    }

    // Build Unified & Split virtual rows
    let mut unified_rows: Vec<UnifiedRow> = Vec::new();
    let mut split_rows: Vec<SplitRow> = Vec::new();
    let mut max_unified_chars = 48usize;
    let mut max_split_chars = 36usize;
    let mut truncated = false;
    let num_blocks = merged.len();

    for (bi, blk) in merged.iter().enumerate() {
        if unified_rows.len() >= MAX_RENDER_ROWS || split_rows.len() >= MAX_RENDER_ROWS {
            truncated = true;
            break;
        }
        if blk.equal {
            let len = blk.b_end - blk.b_start;
            if len == 0 {
                continue;
            }
            let has_prev_change = bi > 0;
            let has_next_change = bi + 1 < num_blocks;
            if !has_prev_change && !has_next_change {
                // Identical files: show nothing or elide whole file unless expanded
                let fold_id = format!("f:{}:{}", blk.b_start, blk.a_start);
                if !expanded_folds.contains(&fold_id) {
                    let msg = format!("… {len} unchanged line{} …", if len == 1 { "" } else { "s" });
                    unified_rows.push(UnifiedRow {
                        key: format!("elide:{fold_id}"),
                        kind: "elide".to_string(),
                        chunk_idx: None,
                        fold_id: Some(fold_id.clone()),
                        count: Some(len),
                        text: Some(msg.clone()),
                        breadcrumb: None,
                        move_hint: None,
                        target_chunk: None,
                        staged: None,
                        reviewed: None,
                        old_no: None,
                        new_no: None,
                        marker: None,
                        row_bg: None,
                        segs: Vec::new(),
                    });
                    split_rows.push(SplitRow {
                        key: format!("elide:{fold_id}"),
                        kind: "elide".to_string(),
                        chunk_idx: None,
                        fold_id: Some(fold_id),
                        count: Some(len),
                        text: Some(msg),
                        breadcrumb: None,
                        move_hint: None,
                        target_chunk: None,
                        staged: None,
                        reviewed: None,
                        left: None,
                        right: None,
                    });
                    continue;
                }
            }

            let lead = if has_prev_change { context_lines } else { 0 };
            let trail = if has_next_change { context_lines } else { 0 };
            let fold_id = format!("f:{}:{}", blk.b_start + lead.min(len), blk.a_start + lead.min(len));
            let should_fold = len > lead + trail + 1 && !expanded_folds.contains(&fold_id);

            let push_ctx = |offset: usize,
                            u_rows: &mut Vec<UnifiedRow>,
                            s_rows: &mut Vec<SplitRow>,
                            max_u: &mut usize,
                            max_s: &mut usize| {
                let br = blk.b_start + offset;
                let ar = blk.a_start + offset;
                let (segs, dlen) = slice_line_segments(after_lines[ar], &[]);
                *max_u = (*max_u).max(dlen);
                *max_s = (*max_s).max(dlen);
                u_rows.push(UnifiedRow {
                    key: format!("ctx:{br}:{ar}"),
                    kind: "line".to_string(),
                    chunk_idx: None,
                    fold_id: None,
                    count: None,
                    text: None,
                    breadcrumb: None,
                    move_hint: None,
                    target_chunk: None,
                    staged: None,
                    reviewed: None,
                    old_no: Some(br + 1),
                    new_no: Some(ar + 1),
                    marker: Some(" ".to_string()),
                    row_bg: None,
                    segs: segs.clone(),
                });
                s_rows.push(SplitRow {
                    key: format!("ctx:{br}:{ar}"),
                    kind: "pair".to_string(),
                    chunk_idx: None,
                    fold_id: None,
                    count: None,
                    text: None,
                    breadcrumb: None,
                    move_hint: None,
                    target_chunk: None,
                    staged: None,
                    reviewed: None,
                    left: Some(SplitCell {
                        line_no: br + 1,
                        marker: " ".to_string(),
                        row_bg: None,
                        segs: segs.clone(),
                    }),
                    right: Some(SplitCell {
                        line_no: ar + 1,
                        marker: " ".to_string(),
                        row_bg: None,
                        segs,
                    }),
                });
            };

            if should_fold {
                for off in 0..lead {
                    push_ctx(off, &mut unified_rows, &mut split_rows, &mut max_unified_chars, &mut max_split_chars);
                }
                let hidden = len - lead - trail;
                let msg = format!(
                    "… {hidden} unchanged line{} (click to expand) …",
                    if hidden == 1 { "" } else { "s" }
                );
                unified_rows.push(UnifiedRow {
                    key: format!("elide:{fold_id}"),
                    kind: "elide".to_string(),
                    chunk_idx: None,
                    fold_id: Some(fold_id.clone()),
                    count: Some(hidden),
                    text: Some(msg.clone()),
                    breadcrumb: None,
                    move_hint: None,
                    target_chunk: None,
                    staged: None,
                    reviewed: None,
                    old_no: None,
                    new_no: None,
                    marker: None,
                    row_bg: None,
                    segs: Vec::new(),
                });
                split_rows.push(SplitRow {
                    key: format!("elide:{fold_id}"),
                    kind: "elide".to_string(),
                    chunk_idx: None,
                    fold_id: Some(fold_id),
                    count: Some(hidden),
                    text: Some(msg),
                    breadcrumb: None,
                    move_hint: None,
                    target_chunk: None,
                    staged: None,
                    reviewed: None,
                    left: None,
                    right: None,
                });
                for off in (len - trail)..len {
                    push_ctx(off, &mut unified_rows, &mut split_rows, &mut max_unified_chars, &mut max_split_chars);
                }
            } else {
                for off in 0..len {
                    push_ctx(off, &mut unified_rows, &mut split_rows, &mut max_unified_chars, &mut max_split_chars);
                }
            }
            continue;
        }

        // Changed chunk block
        let ci = block_chunk_idx[bi].unwrap();
        let u_idx = unified_rows.len();
        let s_idx = split_rows.len();
        chunks[ci].unified_row = u_idx;
        chunks[ci].split_row = s_idx;

        let c_ref = &chunks[ci];
        let header_label = format!(
            "Hunk {}/{} · @@ -{},{} +{},{} @@",
            ci + 1,
            chunks.len(),
            blk.b_start + 1,
            blk.b_end - blk.b_start,
            blk.a_start + 1,
            blk.a_end - blk.a_start
        );
        let move_hint = c_ref.move_info.as_ref().map(|m| {
            if m.start_line == m.end_line {
                format!("⇄ Moved {} line {}", m.direction, m.start_line)
            } else {
                format!(
                    "⇄ Moved {} lines {}–{}",
                    m.direction, m.start_line, m.end_line
                )
            }
        });
        let target_chunk = c_ref.move_info.as_ref().and_then(|m| m.target_chunk);

        unified_rows.push(UnifiedRow {
            key: format!("chunk:{ci}"),
            kind: "chunk".to_string(),
            chunk_idx: Some(ci),
            fold_id: None,
            count: None,
            text: Some(header_label.clone()),
            breadcrumb: c_ref.breadcrumb.clone(),
            move_hint: move_hint.clone(),
            target_chunk,
            staged: Some(c_ref.staged),
            reviewed: Some(c_ref.reviewed),
            old_no: None,
            new_no: None,
            marker: None,
            row_bg: None,
            segs: Vec::new(),
        });
        split_rows.push(SplitRow {
            key: format!("chunk:{ci}"),
            kind: "chunk".to_string(),
            chunk_idx: Some(ci),
            fold_id: None,
            count: None,
            text: Some(header_label),
            breadcrumb: c_ref.breadcrumb.clone(),
            move_hint,
            target_chunk,
            staged: Some(c_ref.staged),
            reviewed: Some(c_ref.reviewed),
            left: None,
            right: None,
        });

        let mut left_cells: Vec<SplitCell> = Vec::with_capacity(blk.b_end - blk.b_start);
        let mut right_cells: Vec<SplitCell> = Vec::with_capacity(blk.a_end - blk.a_start);

        for br in blk.b_start..blk.b_end {
            let ann = &b_ann[br];
            let side_spans: Vec<(usize, usize, &'static str)> = ann
                .spans
                .iter()
                .map(|&(s, e, op)| (s, e, if op == "u" { "d" } else { op }))
                .collect();
            let (segs, dlen) = slice_line_segments(before_lines[br], &side_spans);
            max_unified_chars = max_unified_chars.max(dlen);
            max_split_chars = max_split_chars.max(dlen);
            let marker = ann.marker(true);
            let row_bg = ann.row_bg(true);
            unified_rows.push(UnifiedRow {
                key: format!("u:{ci}:b:{br}"),
                kind: "line".to_string(),
                chunk_idx: Some(ci),
                fold_id: None,
                count: None,
                text: None,
                breadcrumb: None,
                move_hint: None,
                target_chunk: None,
                staged: None,
                reviewed: None,
                old_no: Some(br + 1),
                new_no: None,
                marker: Some(marker.clone()),
                row_bg: row_bg.clone(),
                segs: segs.clone(),
            });
            left_cells.push(SplitCell {
                line_no: br + 1,
                marker,
                row_bg,
                segs,
            });
        }

        for ar in blk.a_start..blk.a_end {
            let ann = &a_ann[ar];
            let side_spans: Vec<(usize, usize, &'static str)> = ann
                .spans
                .iter()
                .map(|&(s, e, op)| (s, e, if op == "u" { "i" } else { op }))
                .collect();
            let (segs, dlen) = slice_line_segments(after_lines[ar], &side_spans);
            max_unified_chars = max_unified_chars.max(dlen);
            max_split_chars = max_split_chars.max(dlen);
            let marker = ann.marker(false);
            let row_bg = ann.row_bg(false);
            unified_rows.push(UnifiedRow {
                key: format!("u:{ci}:a:{ar}"),
                kind: "line".to_string(),
                chunk_idx: Some(ci),
                fold_id: None,
                count: None,
                text: None,
                breadcrumb: None,
                move_hint: None,
                target_chunk: None,
                staged: None,
                reviewed: None,
                old_no: None,
                new_no: Some(ar + 1),
                marker: Some(marker.clone()),
                row_bg: row_bg.clone(),
                segs: segs.clone(),
            });
            right_cells.push(SplitCell {
                line_no: ar + 1,
                marker,
                row_bg,
                segs,
            });
        }

        let pair_len = left_cells.len().max(right_cells.len());
        let mut l_iter = left_cells.into_iter();
        let mut r_iter = right_cells.into_iter();
        for pi in 0..pair_len {
            split_rows.push(SplitRow {
                key: format!("s:{ci}:{pi}"),
                kind: "pair".to_string(),
                chunk_idx: Some(ci),
                fold_id: None,
                count: None,
                text: None,
                breadcrumb: None,
                move_hint: None,
                target_chunk: None,
                staged: None,
                reviewed: None,
                left: l_iter.next(),
                right: r_iter.next(),
            });
        }
    }

    DiffResponse {
        path: path.to_string(),
        old_path: old_path.map(str::to_string),
        scope: scope.to_string(),
        language,
        encoding,
        summary,
        large_residual,
        engine,
        binary: false,
        content: None,
        picture_media: None,
        file_sha256,
        file_sig,
        file_reviewed,
        counts,
        chunks,
        unified_rows,
        split_rows,
        max_unified_chars,
        max_split_chars,
        truncated,
    }
}
