use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::process::Command;

use tempfile::TempDir;

use crate::actions::{
    discard_file, pop_undo, revert_chunk, stage_chunk, toggle_review, unstage_chunk,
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
