use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::process::Command;

use tempfile::TempDir;

use crate::actions::{
    discard_file, pop_undo, revert_chunk, stage_chunk, stage_file, toggle_review, unstage_chunk,
    unstage_file,
};
use crate::diff_engine::{
    DiffParams, build_text_diff_response, compute_diff, slice_line_segments,
};
use crate::git::{hex_sha256, load_status};
use crate::types::{OmniDiffJson, OmniHunk, OmniRange, OmniSide, TextSegment};

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("git failed to start");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_sample_repo() -> (TempDir, TempDir) {
    let repo = TempDir::new().unwrap();
    let app_home = TempDir::new().unwrap();
    let p = repo.path();
    git(p, &["init"]);
    git(p, &["config", "user.email", "test@example.com"]);
    git(p, &["config", "user.name", "Test User"]);

    let src_dir = p.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let initial = "\
pub fn alpha(x: i32) -> i32 {
    let a = x + 1;
    a
}

pub fn middle() {
    println!(\"keep 1\");
    println!(\"keep 2\");
    println!(\"keep 3\");
    println!(\"keep 4\");
    println!(\"keep 5\");
    println!(\"keep 6\");
    println!(\"keep 7\");
    println!(\"keep 8\");
}

pub fn omega(y: i32) -> i32 {
    let b = y * 2;
    b
}
";
    fs::write(src_dir.join("lib.rs"), initial).unwrap();
    git(p, &["add", "."]);
    git(p, &["commit", "-m", "Initial commit"]);
    (repo, app_home)
}

#[test]
fn multibyte_utf8_and_tab_span_slicing_matches_byte_offsets() {
    // "\tlet s = \"zażółć 🦀\";   "
    // Byte layout:
    // 0: '\t' (1 byte -> expands to 4 spaces)
    // 1..10: `let s = "` (9 bytes)
    // "zażółć 🦀":
    //   z (1), a (1), ż (2), ó (2), ł (2), ć (2), ' ' (1), 🦀 (4) = 15 bytes -> byte 10..25
    // 25..27: `";`
    // 27..30: trailing spaces (must NOT be painted even if span extends to 30!)
    let line = "\tlet s = \"zażółć 🦀\";   ";
    let spans = vec![(10, 30, "u")];
    let (segs, width) = slice_line_segments(line, &spans);

    assert_eq!(
        segs,
        vec![
            TextSegment {
                t: "    let s = \"".to_string(),
                op: None,
            },
            TextSegment {
                t: "zażółć 🦀\";".to_string(),
                op: Some("u".to_string()),
            },
            TextSegment {
                t: "   ".to_string(),
                op: None,
            },
        ]
    );
    assert!(width > 20);
}

#[test]
fn move_cross_linking_breadcrumbs_and_fold_expansion_work() {
    let before = "fn outer() {\n    moved_call();\n    stay_1();\n    stay_2();\n    stay_3();\n    stay_4();\n    stay_5();\n    stay_6();\n    stay_7();\n    stay_8();\n    end_anchor();\n}\n";
    let after = "fn outer() {\n    stay_1();\n    stay_2();\n    stay_3();\n    stay_4();\n    stay_5();\n    stay_6();\n    stay_7();\n    stay_8();\n    moved_call();\n    end_anchor();\n}\n";

    let omni = OmniDiffJson {
        before: OmniSide {
            path: "a.rs".into(),
            language: Some("Rust".into()),
            encoding: None,
            hunks: vec![OmniHunk {
                operation: "move".into(),
                range: OmniRange {
                    start_row: 1,
                    start_column: 4,
                    end_row: 1,
                    end_column: 17,
                },
                move_target: Some(OmniRange {
                    start_row: 9,
                    start_column: 4,
                    end_row: 9,
                    end_column: 17,
                }),
                reference_line: Some(0),
            }],
        },
        after: OmniSide {
            path: "b.rs".into(),
            language: Some("Rust".into()),
            encoding: None,
            hunks: vec![OmniHunk {
                operation: "move".into(),
                range: OmniRange {
                    start_row: 9,
                    start_column: 4,
                    end_row: 9,
                    end_column: 17,
                },
                move_target: Some(OmniRange {
                    start_row: 1,
                    start_column: 4,
                    end_row: 1,
                    end_column: 17,
                }),
                reference_line: Some(0),
            }],
        },
        large_residual: false,
        summary: Some("refactor_moved_only".into()),
        binary: None,
        content: None,
        picture: None,
    };

    let empty_set = HashSet::new();
    let resp = build_text_diff_response(
        "/repo",
        "src/a.rs",
        None,
        "all",
        before,
        after,
        Some(omni.clone()),
        "omnidiff".into(),
        None,
        "sig1".into(),
        false,
        &empty_set,
        2,
        &empty_set,
    );

    assert_eq!(resp.chunks.len(), 2);
    assert_eq!(resp.chunks[0].breadcrumb.as_deref(), Some("fn outer() {"));
    assert_eq!(
        resp.chunks[0]
            .move_info
            .as_ref()
            .and_then(|m| m.target_chunk),
        Some(1)
    );
    assert_eq!(
        resp.chunks[1]
            .move_info
            .as_ref()
            .and_then(|m| m.target_chunk),
        Some(0)
    );

    let elide_row = resp
        .unified_rows
        .iter()
        .find(|r| r.kind == "elide")
        .expect("expected folded unchanged lines");
    let fold_id = elide_row.fold_id.clone().unwrap();

    let mut expanded = HashSet::new();
    expanded.insert(fold_id);
    let resp_expanded = build_text_diff_response(
        "/repo",
        "src/a.rs",
        None,
        "all",
        before,
        after,
        Some(omni),
        "omnidiff".into(),
        None,
        "sig1".into(),
        false,
        &empty_set,
        2,
        &expanded,
    );
    assert!(resp_expanded.unified_rows.iter().all(|r| r.kind != "elide"));
}

#[test]
fn end_to_end_omnidiff_chunk_stage_unstage_revert_undo_and_review() {
    let (repo, app_home) = init_sample_repo();
    let root = repo.path();
    let home = app_home.path();

    // Edit two distant functions in src/lib.rs + add an untracked file
    let updated = "\
pub fn alpha(x: i32) -> i32 {
    let a = x + 100;
    a
}

pub fn middle() {
    println!(\"keep 1\");
    println!(\"keep 2\");
    println!(\"keep 3\");
    println!(\"keep 4\");
    println!(\"keep 5\");
    println!(\"keep 6\");
    println!(\"keep 7\");
    println!(\"keep 8\");
}

pub fn omega(y: i32) -> i32 {
    let b = y * 999;
    b
}
";
    fs::write(root.join("src/lib.rs"), updated).unwrap();
    fs::write(root.join("notes.md"), "# New note\nHello\n").unwrap();

    let st = load_status(root, home, 10).unwrap();
    assert_eq!(st.unstaged.len(), 2);
    assert_eq!(st.staged.len(), 0);
    assert_eq!(st.commits.len(), 1);

    let folds = HashSet::new();
    let diff = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "unstaged",
        path: "src/lib.rs",
        old_path: None,
        commit_hash: None,
        preset: "default",
        context_lines: 2,
        expanded_folds: &folds,
    })
    .unwrap();

    if crate::git::find_omnidiff_bin().is_some() {
        assert_eq!(diff.engine, "omnidiff");
        assert_eq!(diff.language.as_deref(), Some("Rust"));
    }
    assert_eq!(diff.chunks.len(), 2, "expected 2 independent chunks");

    // 1. Stage ONLY chunk 0 (`x + 1` -> `x + 100`)
    let c0 = &diff.chunks[0];
    stage_chunk(
        root,
        "unstaged",
        "src/lib.rs",
        None,
        c0.b_start,
        c0.b_end,
        c0.a_start,
        c0.a_end,
        Some(&c0.signature),
    )
    .unwrap();

    let st_after_stage = load_status(root, home, 5).unwrap();
    assert_eq!(st_after_stage.staged.len(), 1);
    assert_eq!(st_after_stage.staged[0].path, "src/lib.rs");

    // Verify staged diff has ONLY 1 chunk (`x + 100`), and unstaged diff has ONLY 1 chunk (`y * 999`)
    let staged_diff = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "staged",
        path: "src/lib.rs",
        old_path: None,
        commit_hash: None,
        preset: "default",
        context_lines: 2,
        expanded_folds: &folds,
    })
    .unwrap();
    assert_eq!(staged_diff.chunks.len(), 1);

    let unstaged_diff = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "unstaged",
        path: "src/lib.rs",
        old_path: None,
        commit_hash: None,
        preset: "default",
        context_lines: 2,
        expanded_folds: &folds,
    })
    .unwrap();
    assert_eq!(unstaged_diff.chunks.len(), 1);

    // 2. Unstage that staged chunk -> staged becomes empty again!
    let sc0 = &staged_diff.chunks[0];
    unstage_chunk(
        root,
        "staged",
        "src/lib.rs",
        None,
        sc0.b_start,
        sc0.b_end,
        sc0.a_start,
        sc0.a_end,
        Some(&sc0.signature),
    )
    .unwrap();
    let st_after_unstage = load_status(root, home, 5).unwrap();
    assert_eq!(st_after_unstage.staged.len(), 0);

    // 3. Stage untracked file chunk (`notes.md`)
    let untracked_diff = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "unstaged",
        path: "notes.md",
        old_path: None,
        commit_hash: None,
        preset: "default",
        context_lines: 2,
        expanded_folds: &folds,
    })
    .unwrap();
    assert_eq!(untracked_diff.chunks.len(), 1);
    let uc = &untracked_diff.chunks[0];
    stage_chunk(
        root,
        "unstaged",
        "notes.md",
        None,
        uc.b_start,
        uc.b_end,
        uc.a_start,
        uc.a_end,
        Some(&uc.signature),
    )
    .unwrap();
    assert_eq!(load_status(root, home, 5).unwrap().staged.len(), 1);

    // 4. Optimistic concurrency check on `revert_chunk` rejects stale SHA-256
    let fresh_diff = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "src/lib.rs",
        old_path: None,
        commit_hash: None,
        preset: "default",
        context_lines: 2,
        expanded_folds: &folds,
    })
    .unwrap();
    let rc1 = &fresh_diff.chunks[1];
    let err = revert_chunk(
        root,
        home,
        "all",
        "src/lib.rs",
        None,
        rc1.b_start,
        rc1.b_end,
        rc1.a_start,
        rc1.a_end,
        Some("0000deadbeef"),
        Some(&rc1.signature),
    )
    .unwrap_err();
    assert!(err.to_string().contains("modified concurrently"));

    // 5. Revert chunk 1 (`y * 999` -> `y * 2`) with real SHA-256, then Undo it!
    let real_hash = hex_sha256(updated.as_bytes());
    revert_chunk(
        root,
        home,
        "all",
        "src/lib.rs",
        None,
        rc1.b_start,
        rc1.b_end,
        rc1.a_start,
        rc1.a_end,
        Some(&real_hash),
        Some(&rc1.signature),
    )
    .unwrap();
    let on_disk = fs::read_to_string(root.join("src/lib.rs")).unwrap();
    assert!(on_disk.contains("x + 100"));
    assert!(on_disk.contains("y * 2"));

    let undone = pop_undo(root, home).unwrap();
    assert_eq!(undone.path, "src/lib.rs");
    assert_eq!(fs::read_to_string(root.join("src/lib.rs")).unwrap(), updated);

    // 6. Toggle chunk review & file discard + undo
    let toggled = toggle_review(
        root,
        home,
        "src/lib.rs",
        Some(&fresh_diff.chunks[0].signature),
        None,
    )
    .unwrap();
    assert!(toggled);

    discard_file(root, home, "all", "src/lib.rs").unwrap();
    assert!(fs::read_to_string(root.join("src/lib.rs")).unwrap().contains("x + 1;"));
    pop_undo(root, home).unwrap();
    assert_eq!(fs::read_to_string(root.join("src/lib.rs")).unwrap(), updated);
}

#[test]
fn installer_patches_layout_stamps_bin_and_uninstalls_cleanly() {
    let app_home = TempDir::new().unwrap();
    let bin_dir = TempDir::new().unwrap();
    let home = app_home.path();

    fs::create_dir_all(home.join("layouts")).unwrap();
    fs::write(
        home.join("layouts/main.json"),
        r#"{
  "id": "root",
  "type": "row",
  "children": [
    {
      "id": "work-body",
      "type": "row",
      "resizable": false,
      "children": [
        {
          "id": "panel",
          "type": "column",
          "size": { "px": 340 },
          "children": [
            {
              "id": "panel-body",
              "type": "stack",
              "children": [
                { "id": "changes", "type": "block", "content": { "mod": "changes" } }
              ]
            }
          ]
        }
      ]
    }
  ]
}"#,
    )
    .unwrap();

    let repo_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let res = crate::installer::install_with_bin_dir(repo_dir, home, bin_dir.path(), true).unwrap();
    assert_eq!(res["ok"], true);
    assert_eq!(res["key_bound"], true);

    let stamped_js = fs::read_to_string(home.join("mods/omnidiff/main.js")).unwrap();
    assert!(!stamped_js.contains("@HERDR_OMNIDIFF_BIN@"));

    let patched_layout = fs::read_to_string(home.join("layouts/main-omnidiff.json")).unwrap();
    assert!(patched_layout.contains(r#""mod": "omnidiff""#));
    assert!(patched_layout.contains(r#""px": 460"#));

    let keys_raw = fs::read_to_string(home.join("keys.json")).unwrap();
    assert!(keys_raw.contains(r#""cmd-shift-g": "mod.open:omnidiff""#));

    crate::installer::uninstall(home, true).unwrap();
    assert!(!home.join("mods/omnidiff").exists());
    assert!(!home.join("layouts/main-omnidiff.json").exists());
    let keys_after = fs::read_to_string(home.join("keys.json")).unwrap();
    assert!(!keys_after.contains("mod.open:omnidiff"));
}

#[test]
fn scope_all_adjacent_partial_deleted_untracked_and_renamed_staging() {
    let (repo, app_home) = init_sample_repo();
    let root = repo.path();
    let home = app_home.path();
    let folds = HashSet::new();

    // 1. Two hunks separated by ONLY 1 unchanged line in `scope = "all"` (previously failed `--3way` + context=3!)
    let base_swift = "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\n";
    fs::write(root.join("FlowMainView.swift"), base_swift).unwrap();
    git(root, &["add", "FlowMainView.swift"]);
    git(root, &["commit", "-m", "Add FlowMainView.swift"]);

    // Stage an initial v1 edit on line 4, then edit BOTH line 2 and line 4 (to v2) in worktree
    let v1_swift = "line 1\nline 2\nline 3\nline 4 staged v1\nline 5\nline 6\n";
    fs::write(root.join("FlowMainView.swift"), v1_swift).unwrap();
    git(root, &["add", "FlowMainView.swift"]);

    let v2_swift = "line 1\nline 2 edited\nline 3\nline 4 edited v2\nline 5\nline 6\n";
    fs::write(root.join("FlowMainView.swift"), v2_swift).unwrap();

    let d_all = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "FlowMainView.swift",
        old_path: None,
        commit_hash: None,
        preset: "minimal",
        context_lines: 3,
        expanded_folds: &folds,
    })
    .unwrap();
    assert_eq!(d_all.chunks.len(), 2, "expected 2 adjacent chunks 1 line apart");
    assert!(!d_all.chunks[0].staged);
    assert!(!d_all.chunks[1].staged, "v1 != v2 so chunk 1 is not yet fully staged");

    // Stage chunk 0 in `all` scope while chunk 1 already has v1 in index 1 line away!
    let c0 = &d_all.chunks[0];
    stage_chunk(
        root,
        "all",
        "FlowMainView.swift",
        None,
        c0.b_start,
        c0.b_end,
        c0.a_start,
        c0.a_end,
        Some(&c0.signature),
    )
    .unwrap();

    // Re-staging chunk 0 idempotently in `all` scope must succeed (never fail git apply)
    stage_chunk(
        root,
        "all",
        "FlowMainView.swift",
        None,
        c0.b_start,
        c0.b_end,
        c0.a_start,
        c0.a_end,
        Some(&c0.signature),
    )
    .unwrap();

    let d_mid = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "FlowMainView.swift",
        old_path: None,
        commit_hash: None,
        preset: "minimal",
        context_lines: 3,
        expanded_folds: &folds,
    })
    .unwrap();
    assert!(d_mid.chunks[0].staged, "chunk 0 should now be marked staged");
    assert!(!d_mid.chunks[1].staged, "chunk 1 still has v1 in index vs v2 on disk");

    // Stage chunk 1 (upgrading v1 -> v2 in index!)
    let c1 = &d_mid.chunks[1];
    stage_chunk(
        root,
        "all",
        "FlowMainView.swift",
        None,
        c1.b_start,
        c1.b_end,
        c1.a_start,
        c1.a_end,
        Some(&c1.signature),
    )
    .unwrap();

    let d_both = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "FlowMainView.swift",
        old_path: None,
        commit_hash: None,
        preset: "minimal",
        context_lines: 3,
        expanded_folds: &folds,
    })
    .unwrap();
    assert!(d_both.chunks.iter().all(|c| c.staged));
    assert_eq!(load_status(root, home, 5).unwrap().unstaged.len(), 0);

    // Unstage ONLY chunk 0 directly from `all` scope while keeping chunk 1 (`v2`) staged!
    let c0_staged = &d_both.chunks[0];
    unstage_chunk(
        root,
        "all",
        "FlowMainView.swift",
        None,
        c0_staged.b_start,
        c0_staged.b_end,
        c0_staged.a_start,
        c0_staged.a_end,
        Some(&c0_staged.signature),
    )
    .unwrap();

    let d_after_unstage = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "FlowMainView.swift",
        old_path: None,
        commit_hash: None,
        preset: "minimal",
        context_lines: 3,
        expanded_folds: &folds,
    })
    .unwrap();
    assert!(!d_after_unstage.chunks[0].staged);
    assert!(d_after_unstage.chunks[1].staged);

    // 2. Untracked file staged & unstaged in `all` scope returns cleanly to untracked (`staged` empty)
    fs::write(root.join("brand_new.txt"), "hello\nworld\n").unwrap();
    let d_new = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "brand_new.txt",
        old_path: None,
        commit_hash: None,
        preset: "default",
        context_lines: 2,
        expanded_folds: &folds,
    })
    .unwrap();
    let nc = &d_new.chunks[0];
    stage_chunk(
        root,
        "all",
        "brand_new.txt",
        None,
        nc.b_start,
        nc.b_end,
        nc.a_start,
        nc.a_end,
        Some(&nc.signature),
    )
    .unwrap();
    assert!(
        load_status(root, home, 5)
            .unwrap()
            .staged
            .iter()
            .any(|f| f.path == "brand_new.txt")
    );
    unstage_chunk(
        root,
        "all",
        "brand_new.txt",
        None,
        nc.b_start,
        nc.b_end,
        nc.a_start,
        nc.a_end,
        Some(&nc.signature),
    )
    .unwrap();
    let st_untracked_restored = load_status(root, home, 5).unwrap();
    assert!(
        !st_untracked_restored
            .staged
            .iter()
            .any(|f| f.path == "brand_new.txt"),
        "unstaging only hunk of new file must remove it from index"
    );
    assert!(
        st_untracked_restored
            .unstaged
            .iter()
            .any(|f| f.path == "brand_new.txt" && f.untracked)
    );
    fs::remove_file(root.join("brand_new.txt")).unwrap();

    // 3. Deleted file hunk staging removes entry from index (`D`), and unstaging restores `HEAD`
    fs::remove_file(root.join("src/lib.rs")).unwrap();
    let d_del = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "src/lib.rs",
        old_path: None,
        commit_hash: None,
        preset: "default",
        context_lines: 2,
        expanded_folds: &folds,
    })
    .unwrap();
    let dc = &d_del.chunks[0];
    stage_chunk(
        root,
        "all",
        "src/lib.rs",
        None,
        dc.b_start,
        dc.b_end,
        dc.a_start,
        dc.a_end,
        Some(&dc.signature),
    )
    .unwrap();
    let st_del = load_status(root, home, 5).unwrap();
    assert!(
        st_del
            .staged
            .iter()
            .any(|f| f.path == "src/lib.rs" && f.status == "D")
    );
    assert!(
        !st_del.unstaged.iter().any(|f| f.path == "src/lib.rs"),
        "deleted file must not remain unstaged after staging deletion hunk"
    );
    unstage_chunk(
        root,
        "all",
        "src/lib.rs",
        None,
        dc.b_start,
        dc.b_end,
        dc.a_start,
        dc.a_end,
        Some(&dc.signature),
    )
    .unwrap();
    let st_del_unstaged = load_status(root, home, 5).unwrap();
    assert!(!st_del_unstaged.staged.iter().any(|f| f.path == "src/lib.rs"));
    assert!(st_del_unstaged.unstaged.iter().any(|f| f.path == "src/lib.rs"));
    git(root, &["checkout", "HEAD", "--", "src/lib.rs"]);

    // 4. Renamed file (`git mv`) hunk staging in `all` scope + rename unstaging
    git(root, &["checkout", "HEAD", "--", "FlowMainView.swift"]);
    git(root, &["mv", "FlowMainView.swift", "RenamedView.swift"]);
    fs::write(
        root.join("RenamedView.swift"),
        "line 1\nline 2 renamed edit\nline 3\nline 4\nline 5\nline 6\n",
    )
    .unwrap();
    let d_ren = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "RenamedView.swift",
        old_path: Some("FlowMainView.swift"),
        commit_hash: None,
        preset: "minimal",
        context_lines: 2,
        expanded_folds: &folds,
    })
    .unwrap();
    let rc = &d_ren.chunks[0];
    stage_chunk(
        root,
        "all",
        "RenamedView.swift",
        Some("FlowMainView.swift"),
        rc.b_start,
        rc.b_end,
        rc.a_start,
        rc.a_end,
        Some(&rc.signature),
    )
    .unwrap();
    assert!(
        !load_status(root, home, 5)
            .unwrap()
            .unstaged
            .iter()
            .any(|f| f.path == "RenamedView.swift")
    );
    unstage_file(root, "RenamedView.swift", Some("FlowMainView.swift")).unwrap();
    assert_eq!(load_status(root, home, 5).unwrap().staged.len(), 0);
    stage_file(root, "RenamedView.swift", Some("FlowMainView.swift")).unwrap();
    assert!(
        load_status(root, home, 5)
            .unwrap()
            .staged
            .iter()
            .any(|f| f.path == "RenamedView.swift" && f.status == "R")
    );
}

#[test]
fn combined_raw_numstat_parser_and_ast_cache() {
    let raw = [
        b":100644 100644 4cb29ea f384549 R073".as_slice(),
        b"a.txt",
        b"a_ren.txt",
        b":000000 100644 0000000 0000000 U",
        b"conflict.rs",
        b":100644 100644 ba2906d 0000000 M",
        b"conflict.rs",
        b":100644 100644 8352675 0000000 M",
        b":weird.bin",
        b"1\t0\t",
        b"a.txt",
        b"a_ren.txt",
        b"0\t0\tconflict.rs",
        b"4\t2\tconflict.rs",
        b"-\t-\t:weird.bin",
        b"",
    ]
    .join(&0u8);
    let (items, stats) = crate::git::parse_raw_and_numstat_z(&raw);
    assert_eq!(items.len(), 3);
    assert_eq!(items[0].status, "R");
    assert_eq!(items[0].path, "a_ren.txt");
    assert_eq!(items[0].old_path.as_deref(), Some("a.txt"));
    assert_eq!(items[1].status, "U", "conflict entry should preserve U status");
    assert_eq!(items[1].path, "conflict.rs");
    assert_eq!(items[2].status, "M");
    assert_eq!(items[2].path, ":weird.bin");
    assert_eq!(stats["a_ren.txt"].add, 1);
    assert_eq!(stats["conflict.rs"].add, 4);
    assert_eq!(stats["conflict.rs"].del, 2);
    assert!(stats[":weird.bin"].binary);

    let (repo, app_home) = init_sample_repo();
    let root = repo.path();
    let home = app_home.path();
    fs::write(
        root.join("src/lib.rs"),
        "pub fn alpha(x: i32) -> i32 {\n    x + 42\n}\n",
    )
    .unwrap();

    // Commit limit = 0 skips `git log` while keeping status lists populated
    let st_zero = load_status(root, home, 0).unwrap();
    assert!(st_zero.commits.is_empty());
    assert_eq!(st_zero.all.len(), 1);
    assert_eq!(st_zero.all[0].add, 1);
    assert!(st_zero.all[0].del >= 1);

    let folds = HashSet::new();
    let d1 = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "src/lib.rs",
        old_path: None,
        commit_hash: None,
        preset: "default",
        context_lines: 3,
        expanded_folds: &folds,
    })
    .unwrap();

    if d1.engine == "omnidiff" {
        let cache_file = crate::diff_engine::ast_cache_path(home, &d1.file_sig, "default");
        assert!(cache_file.is_file(), "AST diff cache should be written on disk");
    }

    let d2 = compute_diff(&DiffParams {
        cwd: root,
        app_home: home,
        scope: "all",
        path: "src/lib.rs",
        old_path: None,
        commit_hash: None,
        preset: "default",
        context_lines: 3,
        expanded_folds: &folds,
    })
    .unwrap();
    assert_eq!(d1.file_sig, d2.file_sig);
    assert_eq!(d1.chunks.len(), d2.chunks.len());

    crate::actions::cleanup_scratch(home).unwrap();
    assert!(!home.join("data/omnidiff/scratch").exists());
}

#[test]
fn theme_inheritance_and_tui_custom_palette_work() {
    let (repo, app) = init_sample_repo();
    let root = repo.path();
    let home = app.path();

    let state_dir = home.join("layouts").join(".state");
    fs::create_dir_all(&state_dir).unwrap();
    fs::write(
        home.join("settings.json"),
        r#"{ "appearance": "dark" }"#,
    )
    .unwrap();
    fs::write(
        state_dir.join("main-todos.json"),
        r#"{ "theme": { "light": "paper", "dark": "tokyo-night-storm" } }"#,
    )
    .unwrap();
    fs::write(state_dir.join("main-omnidiff.json"), r#"{ "nodes": {} }"#).unwrap();

    assert_eq!(
        crate::installer::detect_theme_to_sync(home, None, "main-todos").as_deref(),
        Some("tokyo-night-storm")
    );

    // Once main-omnidiff has its own explicit theme pick, keep it when not switching from another layout
    fs::write(
        state_dir.join("main-omnidiff.json"),
        r#"{ "theme": { "light": "paper", "dark": "catppuccin-mocha" } }"#,
    )
    .unwrap();
    assert_eq!(
        crate::installer::detect_theme_to_sync(home, None, "main-todos"),
        None
    );
    // Switching fresh from another active layout adopts that layout's theme
    assert_eq!(
        crate::installer::detect_theme_to_sync(home, Some("main-todos"), "main-todos").as_deref(),
        Some("tokyo-night-storm")
    );

    let palette_json = r##"{"insert_bg":"#2c3944","delete_bg":"#362d41","move_bg":"#30314b","update_bg":"#2c334e","overlay_fg":"#c0caf5","cross_highlight_bg":"#3d59a1","search_bg":"#3d59a1","before_title_fg":"#f7768e","after_title_fg":"#93ce9d"}"##;
    let spec = crate::actions::prepare_tui_launch(
        root,
        home,
        "all",
        None,
        None,
        None,
        "minimal",
        Some(palette_json),
    )
    .unwrap();
    let cfg_path = home.join("data").join("omnidiff").join("tui-config.toml");
    assert!(cfg_path.is_file());
    let cfg_text = fs::read_to_string(&cfg_path).unwrap();
    assert!(cfg_text.contains("theme = \"Custom\""));
    assert!(cfg_text.contains("insert_bg = \"#2c3944\""));
    #[cfg(unix)]
    assert!(spec.argv.iter().any(|a| a.starts_with("OMNIDIFF_CONFIG=")));
}

fn init_plain_repo(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-q"]);
    git(dir, &["config", "user.email", "test@example.com"]);
    git(dir, &["config", "user.name", "Test User"]);
    fs::write(dir.join("README.md"), "hello\n").unwrap();
    git(dir, &["add", "."]);
    git(dir, &["commit", "-q", "-m", "Initial commit"]);
}

fn scan_names(root: &Path, depth: usize) -> Vec<(String, String, usize)> {
    crate::scan::scan_folder(root, depth, false)
        .into_iter()
        .map(|e| {
            assert!(!e.error, "unexpected scan error for {}", e.name);
            (e.name, e.kind.unwrap().to_string(), e.count.unwrap())
        })
        .collect()
}

#[test]
fn folder_scan_finds_changed_repos_worktrees_and_skips_clean_ones() {
    let ws = TempDir::new().unwrap();
    let root = fs::canonicalize(ws.path()).unwrap();

    // Two sibling repos, one nested one level deeper, one clean.
    init_plain_repo(&root.join("app"));
    init_plain_repo(&root.join("libs/core"));
    init_plain_repo(&root.join("clean"));
    fs::write(root.join("app/new.txt"), "x\n").unwrap();
    fs::write(root.join("libs/core/README.md"), "changed\n").unwrap();

    // A worktree under a hidden folder of the repo (as `claude --worktree` makes them).
    fs::write(root.join("app/.git/info/exclude"), ".claude/worktrees/\n").unwrap();
    let wt = root.join("app/.claude/worktrees/x");
    git(&root.join("app"), &["worktree", "add", "-q", "-b", "x", wt.to_str().unwrap()]);
    fs::write(wt.join("wt.txt"), "y\n").unwrap();

    // Dependency folders are never searched.
    init_plain_repo(&root.join("node_modules/dep"));
    fs::write(root.join("node_modules/dep/README.md"), "dirty\n").unwrap();

    let rows = scan_names(&root, 3);
    assert_eq!(
        rows,
        vec![
            ("app".to_string(), "Repo".to_string(), 1),
            ("app/.claude/worktrees/x".to_string(), "Worktree".to_string(), 1),
            ("libs/core".to_string(), "Repo".to_string(), 1),
        ]
    );

    let entries = crate::scan::scan_folder(&root, 3, false);
    assert_eq!(entries[1].primary.as_deref(), Some("app"));
    assert!(entries[0].branch.is_some(), "main checkout reports its branch");
    assert_eq!(entries[1].branch.as_deref(), Some("x"), "worktree reports its branch");
    assert_eq!(entries[0].files.as_ref().unwrap(), &vec!["new.txt".to_string()]);
}

#[test]
fn folder_scan_respects_depth_and_includes_the_enclosing_repo() {
    let ws = TempDir::new().unwrap();
    let root = fs::canonicalize(ws.path()).unwrap();
    init_plain_repo(&root.join("a/b/c/deep"));
    fs::write(root.join("a/b/c/deep/README.md"), "changed\n").unwrap();

    assert!(scan_names(&root, 3).is_empty(), "deep repo is past depth 3");
    assert_eq!(scan_names(&root, 4).len(), 1);

    // From a folder inside a repo, the repo itself is reported (named by its path).
    let inside = root.join("a/b/c/deep");
    fs::create_dir_all(inside.join("src")).unwrap();
    let rows = crate::scan::scan_folder(&inside.join("src"), 3, false);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].cwd.as_deref(), Some(inside.to_str().unwrap()));
    assert_eq!(rows[0].name, inside.display().to_string());
}

#[test]
fn folder_scan_branch_header_is_parsed() {
    use crate::scan::branch_name;
    assert_eq!(branch_name("main...origin/main [ahead 1, behind 2]"), "main");
    assert_eq!(branch_name("feat/x"), "feat/x");
    assert_eq!(branch_name("No commits yet on main"), "main");
    assert_eq!(branch_name("HEAD (no branch)"), "detached HEAD");
}

#[test]
fn folder_scan_all_tracks_clean_unborn_and_committed_worktrees() {
    let ws = TempDir::new().unwrap();
    let root = fs::canonicalize(ws.path()).unwrap();
    let app = root.join("app");
    let wt = root.join("agent");
    init_plain_repo(&app);
    git(&root, &["init", "-q", "unborn"]);
    git(&app, &["worktree", "add", "-q", "-b", "agent", wt.to_str().unwrap()]);
    fs::write(wt.join("README.md"), "agent edit\n").unwrap();
    let scan = || crate::scan::scan_folder(&root, 3, true);
    let rows = scan();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].count, Some(1));
    assert!(rows[0].latest.is_none());
    assert_eq!(rows[1].latest.as_ref().unwrap().subject, "Initial commit");
    assert_eq!(rows[2].count, Some(0));
    assert!(rows[2].latest.is_none());

    git(&wt, &["commit", "-qam", "Agent finished"]);
    let rows = scan();
    assert_eq!(rows[0].kind, Some("Worktree"));
    assert_eq!(rows[0].count, Some(0));
    let latest = rows[0].latest.as_ref().unwrap();
    assert_eq!(latest.subject, "Agent finished");
    assert!(latest.timestamp > 0);
    assert_eq!(crate::git::load_commit_files(&wt, &latest.hash).unwrap().files[0].path, "README.md");
    assert!(scan_names(&root, 3).is_empty());
}
