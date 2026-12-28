#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use crate::config::default_credential_path;
#[allow(unused_imports)]
use uuid::Uuid;

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn posix_name_sort_and_filter_quota_respect_stat_adapter_bounds() {
    let root = PathBuf::from("/tmp/imcodes_posix_stat_adapter");

    // 1. 5,060 non-UTF8 regular files (DT_REG, 0xff byte) under sort.key = "name":
    //    must stat ONLY the 512 surviving entries after truncation (never 5,060 upfront), partial == false.
    let total_non_utf8 = DIRECTORY_QUERY_MAX_STAT_ENTRIES + 60;
    let non_utf8_dirents: Vec<PosixRawDirent> = (0..total_non_utf8)
        .map(|i| {
            let mut raw = format!("file_{i:04}_").into_bytes();
            raw.push(0xff);
            raw.extend_from_slice(b".bin");
            let name = String::from_utf8_lossy(&raw).to_string();
            let raw_c_name = std::ffi::CString::new(raw).unwrap();
            PosixRawDirent {
                raw_c_name,
                name,
                d_type: libc::DT_REG,
            }
        })
        .collect();
    let q_name = json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } });
    let mut stat_calls_non_utf8 = 0usize;
    let (non_utf8_entries, non_utf8_total, non_utf8_partial) =
        resolve_and_collect_posix_directory_entries_with(
            non_utf8_dirents,
            &root,
            q_name.as_object(),
            DirectoryMetadataMode::PostTruncateOrAll,
            |c_name| {
                stat_calls_non_utf8 += 1;
                assert!(
                    c_name.to_bytes().contains(&0xff),
                    "expected original raw 0xff bytes preserved for stat"
                );
                Some((
                    false,
                    PosixStatMeta {
                        size: Some(42),
                        mtime_ms: Some(1_700_000_000_000),
                        birthtime_ms: None,
                    },
                ))
            },
        );
    assert_eq!(stat_calls_non_utf8, DIRECTORY_MAX_ENTRIES);
    assert_eq!(non_utf8_total, total_non_utf8);
    assert!(!non_utf8_partial);
    assert_eq!(non_utf8_entries.len(), DIRECTORY_MAX_ENTRIES);
    assert!(non_utf8_entries
        .iter()
        .all(|e| e.size == Some(42) && e.mtime_ms == Some(1_700_000_000_000)));

    // 2. Simulated DT_UNKNOWN exceeding DIRECTORY_QUERY_MAX_STAT_ENTRIES (5,060 entries, including 100 symlinks):
    //    all probes count toward the 5,000 budget, symlinks are excluded, unverified entries > 5,000 are dropped
    //    (never assumed regular files), partial == true, and surviving entries reuse cached stat (0 extra calls).
    let unknown_over: Vec<PosixRawDirent> = (0..total_non_utf8)
        .map(|i| PosixRawDirent {
            raw_c_name: std::ffi::CString::new(format!("unk_{i:04}.dat")).unwrap(),
            name: format!("unk_{i:04}.dat"),
            d_type: libc::DT_UNKNOWN,
        })
        .collect();
    let mut stat_calls_unknown_over = 0usize;
    let (unk_over_entries, _unk_over_total, unk_over_partial) =
        resolve_and_collect_posix_directory_entries_with(
            unknown_over,
            &root,
            q_name.as_object(),
            DirectoryMetadataMode::PostTruncateOrAll,
            |c_name| {
                stat_calls_unknown_over += 1;
                let s = c_name.to_str().unwrap();
                if s.starts_with("unk_00") {
                    return None; // simulate DT_LNK symlink excluded while probe counts toward budget
                }
                Some((
                    false,
                    PosixStatMeta {
                        size: Some(77),
                        mtime_ms: Some(1_700_000_000_100),
                        birthtime_ms: None,
                    },
                ))
            },
        );
    assert_eq!(stat_calls_unknown_over, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
    assert!(unk_over_partial);
    assert_eq!(unk_over_entries.len(), DIRECTORY_MAX_ENTRIES);
    assert!(unk_over_entries.iter().all(|e| !e.name.starts_with("unk_00")));
    assert!(unk_over_entries
        .iter()
        .all(|e| e.size == Some(77) && e.mtime_ms == Some(1_700_000_000_100)));

    // 3. Simulated 520 DT_UNKNOWN entries (> 512, <= 5,000) under sort.key = "name":
    //    probed once (520 calls), cached stats reused without double-statting, truncated == true, partial == false.
    let unknown_520: Vec<PosixRawDirent> = (0..520)
        .map(|i| PosixRawDirent {
            raw_c_name: std::ffi::CString::new(format!("u520_{i:03}.txt")).unwrap(),
            name: format!("u520_{i:03}.txt"),
            d_type: libc::DT_UNKNOWN,
        })
        .collect();
    let mut stat_calls_unknown_520 = 0usize;
    let (unk_520_entries, unk_520_total, unk_520_partial) =
        resolve_and_collect_posix_directory_entries_with(
            unknown_520,
            &root,
            q_name.as_object(),
            DirectoryMetadataMode::PostTruncateOrAll,
            |_c_name| {
                stat_calls_unknown_520 += 1;
                Some((
                    false,
                    PosixStatMeta {
                        size: Some(9),
                        mtime_ms: Some(1_700_000_000_200),
                        birthtime_ms: None,
                    },
                ))
            },
        );
    assert_eq!(stat_calls_unknown_520, 520);
    assert_eq!(unk_520_total, 520);
    assert!(!unk_520_partial);
    assert_eq!(unk_520_entries.len(), DIRECTORY_MAX_ENTRIES);

    // 4. Filter-before-quota PreSortCapped via countable adapter:
    //    5,000 other_ + 513 keep_ -> exactly 513 stats, partial == false, all returned have metadata;
    //    5,000 other_ + 1 keep_ -> exactly 1 stat, partial == false;
    //    5,000 other_ + 5,060 keep_ -> capped at 5,000 stats, partial == true.
    let make_other_and_keep = |keep_n: usize| -> Vec<PosixRawDirent> {
        let mut out: Vec<PosixRawDirent> = (0..DIRECTORY_QUERY_MAX_STAT_ENTRIES)
            .map(|i| PosixRawDirent {
                raw_c_name: std::ffi::CString::new(format!("other_{i:04}.txt")).unwrap(),
                name: format!("other_{i:04}.txt"),
                d_type: libc::DT_REG,
            })
            .collect();
        for i in 0..keep_n {
            out.push(PosixRawDirent {
                raw_c_name: std::ffi::CString::new(format!("keep_{i:04}.txt")).unwrap(),
                name: format!("keep_{i:04}.txt"),
                d_type: libc::DT_REG,
            });
        }
        out
    };

    let q_keep_size = json!({
        "nameFilter": "keep_",
        "sort": { "key": "size", "direction": "desc", "dirsFirst": true }
    });
    let mut calls_513 = 0usize;
    let (k513_entries, k513_total, k513_partial) =
        resolve_and_collect_posix_directory_entries_with(
            make_other_and_keep(513),
            &root,
            q_keep_size.as_object(),
            DirectoryMetadataMode::PreSortCapped,
            |c_name| {
                calls_513 += 1;
                assert!(c_name.to_str().unwrap().starts_with("keep_"));
                Some((
                    false,
                    PosixStatMeta {
                        size: Some(calls_513 as u64),
                        mtime_ms: Some(1_700_000_000_300),
                        birthtime_ms: None,
                    },
                ))
            },
        );
    assert_eq!(calls_513, 513);
    assert_eq!(k513_total, 513);
    assert!(!k513_partial);
    assert_eq!(k513_entries.len(), DIRECTORY_MAX_ENTRIES);
    assert!(k513_entries
        .iter()
        .all(|e| e.size.is_some() && e.mtime_ms == Some(1_700_000_000_300)));

    let mut calls_1 = 0usize;
    let q_keep_mod = json!({
        "nameFilter": "keep_",
        "sort": { "key": "modified", "direction": "desc", "dirsFirst": true }
    });
    let (k1_entries, k1_total, k1_partial) = resolve_and_collect_posix_directory_entries_with(
        make_other_and_keep(1),
        &root,
        q_keep_mod.as_object(),
        DirectoryMetadataMode::PreSortCapped,
        |_c_name| {
            calls_1 += 1;
            Some((
                false,
                PosixStatMeta {
                    size: Some(88),
                    mtime_ms: Some(1_700_000_000_400),
                    birthtime_ms: None,
                },
            ))
        },
    );
    assert_eq!(calls_1, 1);
    assert_eq!(k1_total, 1);
    assert!(!k1_partial);
    assert_eq!(k1_entries.len(), 1);
    assert_eq!(k1_entries[0].size, Some(88));

    let mut calls_5060 = 0usize;
    let (k5060_entries, k5060_total, k5060_partial) =
        resolve_and_collect_posix_directory_entries_with(
            make_other_and_keep(total_non_utf8),
            &root,
            q_keep_size.as_object(),
            DirectoryMetadataMode::PreSortCapped,
            |_c_name| {
                calls_5060 += 1;
                Some((
                    false,
                    PosixStatMeta {
                        size: Some(calls_5060 as u64),
                        mtime_ms: Some(1_700_000_000_500),
                        birthtime_ms: None,
                    },
                ))
            },
        );
    assert_eq!(calls_5060, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
    assert_eq!(k5060_total, total_non_utf8);
    assert!(k5060_partial);
    assert_eq!(k5060_entries.len(), DIRECTORY_MAX_ENTRIES);

    // 5. Round 2 P0 #1 counterexamples: mixed known (DT_REG) + DT_UNKNOWN under name sort.
    //    Whether known entries come first OR last, reserved slots guarantee all 512 returned
    //    entries receive metadata without exceeding DIRECTORY_QUERY_MAX_STAT_ENTRIES.
    for known_first in [true, false] {
        let mut mixed_dirents = Vec::with_capacity(DIRECTORY_MAX_ENTRIES + DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        let push_known = |buf: &mut Vec<PosixRawDirent>| {
            for i in 0..DIRECTORY_MAX_ENTRIES {
                let name = format!("a_{i:03}.txt");
                buf.push(PosixRawDirent {
                    raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
                    name,
                    d_type: libc::DT_REG,
                });
            }
        };
        let push_unknown = |buf: &mut Vec<PosixRawDirent>, count: usize| {
            for i in 0..count {
                let name = format!("z_{i:04}.txt");
                buf.push(PosixRawDirent {
                    raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
                    name,
                    d_type: libc::DT_UNKNOWN,
                });
            }
        };
        if known_first {
            push_known(&mut mixed_dirents);
            push_unknown(&mut mixed_dirents, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
        } else {
            push_unknown(&mut mixed_dirents, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
            push_known(&mut mixed_dirents);
        }

        let mut mixed_calls = 0usize;
        let (mixed_entries, _mixed_total, mixed_partial) =
            resolve_and_collect_posix_directory_entries_with(
                mixed_dirents,
                &root,
                q_name.as_object(),
                DirectoryMetadataMode::PostTruncateOrAll,
                |_c_name| {
                    mixed_calls += 1;
                    Some((
                        false,
                        PosixStatMeta {
                            size: Some(123),
                            mtime_ms: Some(1_700_000_000_600),
                            birthtime_ms: None,
                        },
                    ))
                },
            );
        assert!(
            mixed_calls <= DIRECTORY_QUERY_MAX_STAT_ENTRIES,
            "stat calls {mixed_calls} exceeded budget (known_first={known_first})"
        );
        assert!(mixed_partial, "unverified z_ entries past reserved budget must set partial");
        assert_eq!(mixed_entries.len(), DIRECTORY_MAX_ENTRIES);
        assert!(mixed_entries
            .iter()
            .all(|e| e.name.starts_with("a_") && e.size == Some(123) && e.mtime_ms == Some(1_700_000_000_600)));
    }

    // Exact-fit mixed case: 300 a_ DT_REG + 4,700 z_ DT_UNKNOWN (= 5,000 total) -> all probed &
    // returned page fully populated with partial == false and total calls == 5,000.
    let mut exact_fit = Vec::with_capacity(DIRECTORY_QUERY_MAX_STAT_ENTRIES);
    for i in 0..300 {
        let name = format!("a_{i:03}.txt");
        exact_fit.push(PosixRawDirent {
            raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
            name,
            d_type: libc::DT_REG,
        });
    }
    for i in 0..(DIRECTORY_QUERY_MAX_STAT_ENTRIES - 300) {
        let name = format!("z_{i:04}.txt");
        exact_fit.push(PosixRawDirent {
            raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
            name,
            d_type: libc::DT_UNKNOWN,
        });
    }
    let mut fit_calls = 0usize;
    let (fit_entries, fit_total, fit_partial) = resolve_and_collect_posix_directory_entries_with(
        exact_fit,
        &root,
        q_name.as_object(),
        DirectoryMetadataMode::PostTruncateOrAll,
        |_c_name| {
            fit_calls += 1;
            Some((
                false,
                PosixStatMeta {
                    size: Some(55),
                    mtime_ms: Some(1_700_000_000_700),
                    birthtime_ms: None,
                },
            ))
        },
    );
    assert_eq!(fit_calls, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
    assert_eq!(fit_total, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
    assert!(!fit_partial);
    assert_eq!(fit_entries.len(), DIRECTORY_MAX_ENTRIES);
    assert!(fit_entries
        .iter()
        .all(|e| e.size == Some(55) && e.mtime_ms == Some(1_700_000_000_700)));

    // 6. Round 2 P0 #2 counterexample on POSIX: 5,000 matching files followed by 512 matching dirs
    //    under modified sort (dirsFirst=true). Only the 5,000 statted files may compete for page 1;
    //    excess directories contribute to total=5512 & partial=true without displacing statted files.
    let mut files_then_dirs = Vec::with_capacity(DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
    for i in 0..DIRECTORY_QUERY_MAX_STAT_ENTRIES {
        let name = format!("f_{i:04}.txt");
        files_then_dirs.push(PosixRawDirent {
            raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
            name,
            d_type: libc::DT_REG,
        });
    }
    for i in 0..DIRECTORY_MAX_ENTRIES {
        let name = format!("d_{i:03}");
        files_then_dirs.push(PosixRawDirent {
            raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
            name,
            d_type: libc::DT_DIR,
        });
    }
    let q_mod_dirs_first =
        json!({ "sort": { "key": "modified", "direction": "desc", "dirsFirst": true } });
    let mut ftd_calls = 0usize;
    let (ftd_entries, ftd_total, ftd_partial) = resolve_and_collect_posix_directory_entries_with(
        files_then_dirs,
        &root,
        q_mod_dirs_first.as_object(),
        DirectoryMetadataMode::PreSortCapped,
        |_c_name| {
            ftd_calls += 1;
            Some((
                false,
                PosixStatMeta {
                    size: Some(ftd_calls as u64),
                    mtime_ms: Some(1_700_000_000_000 + ftd_calls as u64),
                    birthtime_ms: None,
                },
            ))
        },
    );
    assert_eq!(ftd_calls, DIRECTORY_QUERY_MAX_STAT_ENTRIES);
    assert_eq!(ftd_total, DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
    assert!(ftd_partial);
    assert_eq!(ftd_entries.len(), DIRECTORY_MAX_ENTRIES);
    assert!(
        ftd_entries
            .iter()
            .all(|e| !e.is_dir && e.mtime_ms.is_some() && e.size.is_some()),
        "un-statted trailing dirs must never displace statted files on page 1"
    );

    // 7. Round 2 P0 #3 counterexample: legacy query=None must NOT truncate/partial DT_UNKNOWN
    //    directories at 5,000; 5,000 z_* + 1 trailing a_first.txt must keep a_first.txt at index 0,
    //    report total=5001, truncated=true, partial=false, and omit all size/mtime/birthtime fields.
    let legacy_total = DIRECTORY_QUERY_MAX_STAT_ENTRIES + 1;
    let mut legacy_unknown = Vec::with_capacity(legacy_total);
    for i in 0..DIRECTORY_QUERY_MAX_STAT_ENTRIES {
        let name = format!("z_{i:04}.txt");
        legacy_unknown.push(PosixRawDirent {
            raw_c_name: std::ffi::CString::new(name.as_str()).unwrap(),
            name,
            d_type: libc::DT_UNKNOWN,
        });
    }
    legacy_unknown.push(PosixRawDirent {
        raw_c_name: std::ffi::CString::new("a_first.txt").unwrap(),
        name: "a_first.txt".to_string(),
        d_type: libc::DT_UNKNOWN,
    });
    let (leg_entries, leg_total, leg_partial) = resolve_and_collect_posix_directory_entries_with(
        legacy_unknown,
        &root,
        None,
        DirectoryMetadataMode::None,
        |_c_name| {
            Some((
                false,
                PosixStatMeta {
                    size: Some(99),
                    mtime_ms: Some(1_700_000_000_999),
                    birthtime_ms: Some(1_700_000_000_888),
                },
            ))
        },
    );
    assert_eq!(leg_total, legacy_total);
    assert!(!leg_partial);
    assert_eq!(leg_entries.len(), DIRECTORY_MAX_ENTRIES);
    assert_eq!(leg_entries[0].name, "a_first.txt");
    assert!(leg_entries
        .iter()
        .all(|e| e.size.is_none() && e.mtime_ms.is_none() && e.birthtime_ms.is_none()));
}

#[tokio::test]
async fn windows_presort_capped_files_before_dirs_keeps_total_and_drops_unstatted_dirs_from_page_one() {
    use crate::windows_file_transfer::{build_win_dir_entries_from_find_data, WinFindEntryInput, WINDOWS_FILE_ATTRIBUTE_DIRECTORY};
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let ticks: u64 = 116_444_736_000_000_000 + 1_704_067_200_000 * 10_000;
    let hi = (ticks >> 32) as u32;
    let lo = (ticks & 0xFFFF_FFFF) as u32;

    let mut recs = Vec::with_capacity(DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
    for i in 0..DIRECTORY_QUERY_MAX_STAT_ENTRIES {
        recs.push(WinFindEntryInput {
            name: format!("f_{i:04}.txt"),
            dw_file_attributes: 0,
            file_size_high: 0,
            file_size_low: (i + 1) as u32,
            write_time_high: hi,
            write_time_low: (ticks.wrapping_add(i as u64 * 10_000) & 0xFFFF_FFFF) as u32,
            creation_time_high: hi,
            creation_time_low: lo,
        });
    }
    for i in 0..DIRECTORY_MAX_ENTRIES {
        recs.push(WinFindEntryInput {
            name: format!("d_{i:03}"),
            dw_file_attributes: WINDOWS_FILE_ATTRIBUTE_DIRECTORY,
            file_size_high: 0,
            file_size_low: 0,
            write_time_high: hi,
            write_time_low: lo,
            creation_time_high: hi,
            creation_time_low: lo,
        });
    }

    let (entries, total_matched, partial) =
        build_win_dir_entries_from_find_data(recs, &[], DirectoryMetadataMode::PreSortCapped);
    assert_eq!(entries.len(), DIRECTORY_QUERY_MAX_STAT_ENTRIES);
    assert_eq!(total_matched, DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
    assert!(partial);

    let q = json!({ "sort": { "key": "modified", "direction": "desc", "dirsFirst": true } });
    build_and_send_directory_list_done_with_total(
        "req-win-ftd",
        r"C:\tmp\win_ftd",
        Path::new(r"C:\tmp\win_ftd"),
        entries,
        Some(total_matched),
        partial,
        q.as_object(),
        &tx,
        &auth_rx,
    );
    let reply = rx.recv().await.unwrap();
    assert_eq!(reply["truncated"], true);
    assert_eq!(reply["total"], DIRECTORY_QUERY_MAX_STAT_ENTRIES + DIRECTORY_MAX_ENTRIES);
    assert_eq!(reply["partial"], true);
    let list = reply["entries"].as_array().unwrap();
    assert_eq!(list.len(), DIRECTORY_MAX_ENTRIES);
    assert!(list.iter().all(|e| {
        e["isDir"] == false
            && e["size"].as_u64().is_some()
            && e["mtimeMs"].as_u64().is_some()
            && e["birthtimeMs"].as_u64().is_some()
    }));
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn effective_upload_root_resolves_bound_user_home_when_root_and_preserves_fallbacks() {
    let base = std::env::temp_dir().join(format!("imcodes_upl_root_res_{}", uuid::Uuid::new_v4()));
    let state_dir = base.join("etc_imcodes_node");
    let user_home = base.join("home_k");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&user_home).unwrap();

    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&state_dir),
        state_dir: state_dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };

    let lookup = |name: &str| -> Result<crate::user_context::UnixTargetUser, (&'static str, String)> {
        match name {
            "k" => Ok(crate::user_context::UnixTargetUser {
                username: "k".into(),
                uid: 1000,
                gid: 1000,
                supplementary_gids: vec![1000],
                home_dir: user_home.to_string_lossy().into_owned(),
                login_shell: "/bin/bash".into(),
            }),
            "missing_home" => Ok(crate::user_context::UnixTargetUser {
                username: "missing_home".into(),
                uid: 1001,
                gid: 1001,
                supplementary_gids: vec![1001],
                home_dir: base.join("does_not_exist").to_string_lossy().into_owned(),
                login_shell: "/bin/bash".into(),
            }),
            "root_slash_home" => Ok(crate::user_context::UnixTargetUser {
                username: "root_slash_home".into(),
                uid: 1002,
                gid: 1002,
                supplementary_gids: vec![1002],
                home_dir: "/".into(),
                login_shell: "/bin/bash".into(),
            }),
            _ => Err(("spawn_failed", "not found".into())),
        }
    };

    // 1. Root service + non-root bound_user -> <home>/.imcodes/node/uploads (owned)
    let resolved = resolve_effective_upload_root_unix_with(true, &cfg, Some("k"), lookup);
    assert_eq!(resolved.root_dir, user_home.join(".imcodes").join("node").join("uploads"));
    assert_eq!(resolved.home_dir.as_deref(), Some(user_home.as_path()));
    assert_eq!(
        resolved.owner,
        Some(UploadOwner {
            uid: 1000,
            gid: 1000,
            supplementary_gids: vec![1000],
        })
    );

    // Missing home keeps owned home_dir so staging fails closed instead of writing root-only state_dir.
    let missing = resolve_effective_upload_root_unix_with(true, &cfg, Some("missing_home"), lookup);
    assert_eq!(missing.owner.as_ref().map(|o| o.uid), Some(1001));
    assert!(missing.home_dir.is_some());

    // 2. Non-root service stays in cfg.upload_root_dir()
    let non_root = resolve_effective_upload_root_unix_with(false, &cfg, Some("k"), |_| {
        Ok(crate::user_context::UnixTargetUser {
            username: "k".into(),
            uid: unsafe { libc::geteuid() },
            gid: unsafe { libc::getegid() },
            supplementary_gids: vec![unsafe { libc::getegid() }],
            home_dir: user_home.to_string_lossy().into_owned(),
            login_shell: "/bin/bash".into(),
        })
    });
    assert_eq!(non_root.root_dir, cfg.upload_root_dir());
    assert_eq!(non_root.owner, None);

    // 3. Root with None / "root" / "/" home / unknown user falls back cleanly to cfg.upload_root_dir()
    for user in [None, Some("root"), Some("root_slash_home"), Some("unknown")] {
        let fb = resolve_effective_upload_root_unix_with(true, &cfg, user, lookup);
        assert_eq!(fb.root_dir, cfg.upload_root_dir(), "fallback failed for {user:?}");
        assert_eq!(fb.owner, None);
    }

    let _ = fs::remove_dir_all(&base);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn owned_upload_staging_creates_0700_0600_hierarchy_refuses_symlinks_and_deletes_safely() {
    use std::os::unix::fs::PermissionsExt;

    let base = std::env::temp_dir().join(format!("imcodes_upl_owned_{}", uuid::Uuid::new_v4()));
    let user_home = base.join("home_user");
    let victim_dir = base.join("victim");
    fs::create_dir_all(&user_home).unwrap();
    fs::create_dir_all(&victim_dir).unwrap();
    fs::set_permissions(&victim_dir, fs::Permissions::from_mode(0o755)).unwrap();

    let cur_uid = unsafe { libc::geteuid() };
    let cur_gid = unsafe { libc::getegid() };
    let owner = UploadOwner {
        uid: cur_uid,
        gid: cur_gid,
        supplementary_gids: vec![cur_gid],
    };
    let other_uid = if cur_uid == 1000 { 1001 } else { 1000 };
    let other_gid = if cur_gid == 1000 { 1001 } else { 1000 };
    let other_owner = UploadOwner {
        uid: other_uid,
        gid: other_gid,
        supplementary_gids: vec![other_gid],
    };

    // 1. Pre-existing symlink at .imcodes MUST fail closed with zero fchown/fchmod calls.
    let sym_imcodes = user_home.join(".imcodes");
    std::os::unix::fs::symlink(&victim_dir, &sym_imcodes).unwrap();
    let mut chown_calls: Vec<(libc::uid_t, libc::gid_t)> = Vec::new();
    let mut chmod_calls: Vec<libc::mode_t> = Vec::new();
    let err = stage_owned_upload_file_with(
        &user_home,
        &owner,
        "upl_sym1",
        "hook.wav",
        &mut |_, u, g| {
            chown_calls.push((u, g));
            Ok(())
        },
        &mut |_, m| {
            chmod_calls.push(m);
            Ok(())
        },
    )
    .err()
    .expect("symlinked .imcodes must fail");
    assert_eq!(err, "forbidden_path");
    assert!(chown_calls.is_empty(), "fchown must never run when .imcodes is a symlink");
    assert!(chmod_calls.is_empty(), "fchmod must never run when .imcodes is a symlink");
    assert_eq!(fs::metadata(&victim_dir).unwrap().permissions().mode() & 0o777, 0o755);
    fs::remove_file(&sym_imcodes).unwrap();

    // 2. Untraversable / private parent dir (0o700 owned by cur_uid) MUST fail closed for non-matching target user
    //    and NEVER take over pre-existing root/foreign-owned directories.
    let private_parent = base.join("private_parent");
    let nested_home = private_parent.join("sub_home");
    fs::create_dir_all(&nested_home).unwrap();
    fs::set_permissions(&private_parent, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&nested_home, fs::Permissions::from_mode(0o755)).unwrap();
    let mut takeover_chowns = 0usize;
    let mut takeover_chmods = 0usize;
    let err_priv_parent = stage_owned_upload_file_with(
        &nested_home,
        &other_owner,
        "upl_priv_parent",
        "hook.wav",
        &mut |_, _, _| {
            takeover_chowns += 1;
            Ok(())
        },
        &mut |_, _| {
            takeover_chmods += 1;
            Ok(())
        },
    )
    .err()
    .expect("untraversable private parent dir must fail");
    assert_eq!(err_priv_parent, "forbidden_path");
    assert_eq!(takeover_chowns, 0);
    assert_eq!(takeover_chmods, 0);

    // Existing private .imcodes/node owned by cur_uid (mode 0o700) must NOT be taken over for other_owner.
    let traversable_home = base.join("traversable_home");
    let existing_imcodes = traversable_home.join(".imcodes");
    fs::create_dir_all(&existing_imcodes).unwrap();
    fs::set_permissions(&traversable_home, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&existing_imcodes, fs::Permissions::from_mode(0o700)).unwrap();
    let err_existing = stage_owned_upload_file_with(
        &traversable_home,
        &other_owner,
        "upl_takeover",
        "hook.wav",
        &mut |_, _, _| {
            takeover_chowns += 1;
            Ok(())
        },
        &mut |_, _| {
            takeover_chmods += 1;
            Ok(())
        },
    )
    .err()
    .expect("pre-existing .imcodes owned by another uid must not be taken over");
    assert_eq!(err_existing, "forbidden_path");
    assert_eq!(takeover_chowns, 0);
    assert_eq!(takeover_chmods, 0);
    assert_eq!(fs::metadata(&existing_imcodes).unwrap().permissions().mode() & 0o777, 0o700);

    // 2b. Failed directory initialization fails closed before parent verification/staging,
    //     and retrying once unblocked succeeds cleanly.
    let retry_home = base.join("retry_home");
    fs::create_dir_all(&retry_home).unwrap();
    let err_init_ensure = stage_owned_upload_file_with_ensure(
        &retry_home,
        &owner,
        "upl_retry1",
        "retry.wav",
        &mut |_, _, _| Err("chmod_failed"),
        &mut libc_fchown,
        &mut libc_fchmod,
    )
    .err()
    .expect("initial directory initialization failure must fail closed");
    assert_eq!(err_init_ensure, "chmod_failed");
    assert_eq!(fs::read_dir(&retry_home).unwrap().count(), 0);
    let (ctx_retry, part_retry, root_retry) = stage_owned_upload_file_with(
        &retry_home,
        &owner,
        "upl_retry_ok",
        "retry.wav",
        &mut libc_fchown,
        &mut libc_fchmod,
    )
    .unwrap();
    drop(part_retry);
    let (_, retry_id) =
        commit_staged_file_in_authorized_dir(&ctx_retry, "retry.wav", Some(&root_retry))
            .unwrap();
    assert_eq!(retry_id.size, 0);

    // 2c. Counterexample: directory swapped AFTER dropped-privilege creation and BEFORE parent verification
    //     must be rejected with zero fchown/fchmod calls, leaving swapped dir's owner, mode, and files intact;
    //     symlink swaps must also be rejected with zero mutations.
    let swap_race_home = base.join("swap_race_home");
    fs::create_dir_all(&swap_race_home).unwrap();
    let victim_swap_dir = base.join("victim_swap_dir");
    fs::create_dir_all(&victim_swap_dir).unwrap();
    fs::set_permissions(&victim_swap_dir, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(victim_swap_dir.join("keep.txt"), b"keep").unwrap();
    let mut post_ensure_chowns = 0usize;
    let mut post_ensure_chmods = 0usize;
    let err_swapped_dir = stage_owned_upload_file_with_ensure(
        &swap_race_home,
        &owner,
        "upl_swapped",
        "swap.wav",
        &mut |home, target_owner, att_id| {
            ensure_owned_upload_chain_as_owner(home, target_owner, att_id)?;
            let uploads_dir = home.join(".imcodes").join("node").join("uploads");
            let backup_dir = home.join(".imcodes").join("node").join("uploads.orig");
            fs::rename(&uploads_dir, &backup_dir).unwrap();
            fs::rename(&victim_swap_dir, &uploads_dir).unwrap();
            Ok(())
        },
        &mut |_, _, _| {
            post_ensure_chowns += 1;
            Ok(())
        },
        &mut |_, _| {
            post_ensure_chmods += 1;
            Ok(())
        },
    )
    .err()
    .expect("swapped directory with non-0700 mode or foreign owner must be rejected");
    assert_eq!(err_swapped_dir, "forbidden_path");
    assert_eq!(post_ensure_chowns, 0);
    assert_eq!(post_ensure_chmods, 0);
    let swapped_uploads = swap_race_home.join(".imcodes").join("node").join("uploads");
    assert_eq!(
        fs::metadata(&swapped_uploads).unwrap().permissions().mode() & 0o777,
        0o755,
        "parent verification must never chmod a swapped directory"
    );
    assert_eq!(
        std::os::unix::fs::MetadataExt::uid(&fs::metadata(&swapped_uploads).unwrap()),
        cur_uid
    );
    assert_eq!(fs::read(swapped_uploads.join("keep.txt")).unwrap(), b"keep");

    // Also test symlink swapped in between dropped-privilege init and parent verification.
    let sym_race_home = base.join("sym_race_home");
    fs::create_dir_all(&sym_race_home).unwrap();
    let sym_race_target = base.join("sym_race_target");
    fs::create_dir_all(&sym_race_target).unwrap();
    let err_swapped_sym = stage_owned_upload_file_with_ensure(
        &sym_race_home,
        &owner,
        "upl_swapped_sym",
        "sym.wav",
        &mut |home, target_owner, att_id| {
            ensure_owned_upload_chain_as_owner(home, target_owner, att_id)?;
            let uploads_dir = home.join(".imcodes").join("node").join("uploads");
            fs::remove_dir_all(&uploads_dir).unwrap();
            std::os::unix::fs::symlink(&sym_race_target, &uploads_dir).unwrap();
            Ok(())
        },
        &mut |_, _, _| {
            post_ensure_chowns += 1;
            Ok(())
        },
        &mut |_, _| {
            post_ensure_chmods += 1;
            Ok(())
        },
    )
    .err()
    .expect("symlink swapped after ensure must be refused");
    assert_eq!(err_swapped_sym, "forbidden_path");
    assert_eq!(post_ensure_chowns, 0);
    assert_eq!(post_ensure_chmods, 0);
    assert!(fs::symlink_metadata(sym_race_home.join(".imcodes").join("node").join("uploads"))
        .unwrap()
        .file_type()
        .is_symlink());

    // 2d. Concurrent first-time upload initialization across parallel tasks on a fresh home succeeds cleanly.
    let concurrent_home = base.join("concurrent_home");
    fs::create_dir_all(&concurrent_home).unwrap();
    let h1 = concurrent_home.clone();
    let o1 = owner.clone();
    let h2 = concurrent_home.clone();
    let o2 = owner.clone();
    let (res1, res2) = tokio::join!(
        tokio::task::spawn_blocking(move || {
            stage_owned_upload_file_with(
                &h1,
                &o1,
                "upl_conc_1",
                "a.wav",
                &mut libc_fchown,
                &mut libc_fchmod,
            )
        }),
        tokio::task::spawn_blocking(move || {
            stage_owned_upload_file_with(
                &h2,
                &o2,
                "upl_conc_2",
                "b.wav",
                &mut libc_fchown,
                &mut libc_fchmod,
            )
        })
    );
    let (c_ctx1, c_part1, c_root1) = res1.unwrap().unwrap();
    let (c_ctx2, c_part2, c_root2) = res2.unwrap().unwrap();
    drop(c_part1);
    drop(c_part2);
    let (c_final1, _) =
        commit_staged_file_in_authorized_dir(&c_ctx1, "a.wav", Some(&c_root1)).unwrap();
    let (c_final2, _) =
        commit_staged_file_in_authorized_dir(&c_ctx2, "b.wav", Some(&c_root2)).unwrap();
    assert_eq!(fs::metadata(&c_final1).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(fs::metadata(&c_final2).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(fs::metadata(&c_root1).unwrap().permissions().mode() & 0o777, 0o700);

    // 3. Existing target-owned .imcodes (0o755) preserves permissions while uploads/upl_* get 0o700 and file gets 0o600,
    //    and parent never calls fchown/fchmod on directories (only 1 call each on the staged .part file).
    let fresh_home = base.join("fresh_home");
    fs::create_dir_all(&fresh_home).unwrap();
    let mut recorded_chowns = 0usize;
    let mut recorded_chmods = 0usize;
    let (ctx_fresh, part_fresh, root_fresh) = stage_owned_upload_file_with(
        &fresh_home,
        &owner,
        "upl_fresh",
        "fresh.wav",
        &mut |fd, u, g| {
            assert_eq!((u, g), (owner.uid, owner.gid));
            recorded_chowns += 1;
            libc_fchown(fd, u, g)
        },
        &mut |fd, m| {
            recorded_chmods += 1;
            libc_fchmod(fd, m)
        },
    )
    .unwrap();
    assert_eq!(recorded_chowns, 1); // ONLY the .part file (dirs are created under dropped privs)
    assert_eq!(recorded_chmods, 1);
    assert_eq!(fs::metadata(&root_fresh).unwrap().permissions().mode() & 0o777, 0o700);
    drop(part_fresh);
    ctx_fresh.cleanup_part();
    assert!(root_fresh.is_dir());
    assert!(!root_fresh.join("upl_fresh").exists());

    // Pre-existing target-owned .imcodes (0o755) + node (0o750) keep their modes while loose uploads (0o755) tightens to 0o700.
    let pre_imcodes = user_home.join(".imcodes");
    let pre_node = pre_imcodes.join("node");
    let pre_uploads = pre_node.join("uploads");
    fs::create_dir_all(&pre_uploads).unwrap();
    fs::set_permissions(&pre_imcodes, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&pre_node, fs::Permissions::from_mode(0o750)).unwrap();
    fs::set_permissions(&pre_uploads, fs::Permissions::from_mode(0o755)).unwrap();

    // Staged file fchown failure immediately unlinks .part AND cleans up newly created upl_* via dirfd.
    let fchown_err = stage_owned_upload_file_with(
        &user_home,
        &owner,
        "upl_fail_file_chown",
        "fail_chown.wav",
        &mut |_, u, g| {
            assert_eq!((u, g), (owner.uid, owner.gid));
            Err(std::io::Error::from_raw_os_error(libc::EPERM))
        },
        &mut libc_fchmod,
    )
    .err()
    .expect("fchown error on staged file must fail closed");
    assert_eq!(fchown_err, "chown_failed");
    assert!(!pre_uploads.join("upl_fail_file_chown").exists());

    // Successful upload commit verifies traversability & readability for owner, tightens uploads -> 0o700, preserves .imcodes/.node modes.
    let (staging_ctx, mut part_file, uploads_root) = stage_owned_upload_file_with(
        &user_home,
        &owner,
        "upl_real1",
        "c01_hook.wav",
        &mut libc_fchown,
        &mut libc_fchmod,
    )
    .unwrap();
    assert_eq!(fs::metadata(&pre_imcodes).unwrap().permissions().mode() & 0o777, 0o755);
    assert_eq!(fs::metadata(&pre_node).unwrap().permissions().mode() & 0o777, 0o750);
    assert_eq!(fs::metadata(&uploads_root).unwrap().permissions().mode() & 0o777, 0o700);
    part_file.write_all(b"RIFFtest").await.unwrap();
    part_file.flush().await.unwrap();
    drop(part_file);
    let (final_path, identity) =
        commit_staged_file_in_authorized_dir(&staging_ctx, "c01_hook.wav", Some(&uploads_root))
            .unwrap();
    assert_eq!(fs::metadata(&final_path).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(crate::user_context::unix_path_allows_enter(
        final_path.parent().unwrap(),
        owner.uid,
        owner.gid,
        &owner.supplementary_gids
    ));
    assert_eq!(fs::read(&final_path).unwrap(), b"RIFFtest");

    let upload_ctx = EffectiveUploadRoot {
        root_dir: uploads_root.clone(),
        home_dir: Some(user_home.clone()),
        owner: Some(owner.clone()),
    };

    // 4. Post-prepare symlink replacement counterexample:
    //    (a) Stage upl_swap_commit, then rename uploads -> uploads.moved and symlink uploads -> uploads.moved.
    //        commit must reject with forbidden_path, cleanup_part must NOT remove moved dir.
    let (swap_commit_ctx, mut swap_part, swap_root) = stage_owned_upload_file_with(
        &user_home,
        &owner,
        "upl_swap_commit",
        "swap.wav",
        &mut libc_fchown,
        &mut libc_fchmod,
    )
    .unwrap();
    swap_part.write_all(b"swap-data").await.unwrap();
    swap_part.flush().await.unwrap();
    drop(swap_part);

    let moved_uploads = pre_node.join("uploads.moved");
    fs::rename(&swap_root, &moved_uploads).unwrap();
    std::os::unix::fs::symlink(&moved_uploads, &swap_root).unwrap();

    assert_eq!(
        commit_staged_file_in_authorized_dir(&swap_commit_ctx, "swap.wav", Some(&swap_root))
            .unwrap_err(),
        "forbidden_path"
    );
    swap_commit_ctx.cleanup_part();
    assert!(moved_uploads.join("upl_swap_commit").is_dir());

    //    (b) Delete across symlinked uploads root must refuse and preserve both file & dir!
    let swapped_entry = AttachmentEntry {
        id: "upl_real1".into(),
        source: "upload".into(),
        server_id: "srv".into(),
        daemon_path: final_path.clone(),
        original_name: "c01_hook.wav".into(),
        mime: "audio/wav".into(),
        size: identity.size,
        created_at: format_iso8601_utc(1_000),
        expires_at: None,
        expires_at_ms: None,
        identity: Some(identity.clone()),
    };
    assert_eq!(
        delete_authorized_file_for_root(&swapped_entry, &upload_ctx).unwrap_err(),
        "forbidden"
    );
    let moved_final = moved_uploads.join("upl_real1").join("c01_hook.wav");
    assert!(moved_final.is_file(), "original file must remain preserved when uploads root is symlinked");
    assert!(moved_uploads.join("upl_real1").is_dir());

    //    (c) cleanup_empty_staged_dir must also refuse symlinked upload_root!
    cleanup_empty_staged_dir(&moved_uploads.join("upl_swap_commit"), &swap_root);
    assert!(moved_uploads.join("upl_swap_commit").is_dir());

    // Restore real uploads directory and verify real deletion succeeds cleanly.
    fs::remove_file(&swap_root).unwrap();
    fs::rename(&moved_uploads, &swap_root).unwrap();
    fs::remove_dir(&swap_root.join("upl_swap_commit")).unwrap();
    delete_authorized_file_for_root(&swapped_entry, &upload_ctx).unwrap();
    assert!(!final_path.exists());
    assert!(!uploads_root.join("upl_real1").exists());
    assert!(uploads_root.is_dir(), "uploads root must stay intact after deletion");

    // 5. Symlinked user_home itself is rejected before touching anything inside.
    let sym_home = base.join("sym_home");
    std::os::unix::fs::symlink(&user_home, &sym_home).unwrap();
    let err_home = stage_owned_upload_file_with(
        &sym_home,
        &owner,
        "upl_sym_home",
        "hook.wav",
        &mut libc_fchown,
        &mut libc_fchmod,
    )
    .err()
    .expect("symlinked home_dir must fail");
    assert_eq!(err_home, "forbidden_path");

    // 6. Custom explicit destinationDirectory remains intact even when bound_user is set.
    let custom_dest = base.join("custom_dest");
    fs::create_dir_all(&custom_dest).unwrap();
    let state_dir = base.join("state_dir");
    fs::create_dir_all(&state_dir).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv_task = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 1024];
            let _ = tokio::io::AsyncReadExt::read(&mut sock, &mut buf).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nping")
                .await;
        }
    });
    let base_url = format!("http://127.0.0.1:{port}");
    let custom_state = FileTransferState::new(
        "srv-custom-dest".into(),
        base_url.clone(),
        EdgeConfig {
            credential_path: crate::config::default_credential_path(&state_dir),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    )
    .with_bound_user(crate::user_context::current_unix_user_info().username.into());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, mut auth_rx) = watch::channel(true);
    handle_upload_fetch(
        &custom_state,
        &json!({
            "type": "file.upload_fetch",
            "uploadId": "upl-custom-dest",
            "downloadUrl": format!("{base_url}/relay/ping"),
            "originalName": "ping.txt",
            "size": 4,
            "destinationDirectory": custom_dest.to_string_lossy(),
        }),
        &tx,
        &mut auth_rx,
    )
    .await;
    let mut done_msg = None;
    while let Some(msg) = rx.recv().await {
        if msg["type"] == "file.upload_done" {
            done_msg = Some(msg);
            break;
        }
        assert_eq!(msg["type"], "file.upload_progress");
    }
    assert!(done_msg.is_some(), "expected file.upload_done");
    assert!(custom_dest.join("ping.txt").is_file());
    assert_eq!(fs::read(custom_dest.join("ping.txt")).unwrap(), b"ping");
    assert!(!custom_state.cfg.upload_root_dir().exists());
    srv_task.abort();

    let _ = fs::remove_dir_all(&base);
}

#[cfg(windows)]
#[tokio::test]
async fn windows_file_transfer_enforces_reparse_sensitive_and_roundtrip_contracts() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn recv_bounded(
        rx: &mut mpsc::UnboundedReceiver<Value>,
        label: &str,
    ) -> Value {
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {label}"))
            .unwrap_or_else(|| panic!("channel closed waiting for {label}"))
    }

    let base = std::env::temp_dir().join(format!("imcodes_win_ft_{}", Uuid::new_v4()));
    let state_dir = base.join("state");
    let work_dir = base.join("work");
    let zh_dir = work_dir.join("中文目录");
    let target_dir = base.join("junction_target");
    let nested_target = target_dir.join("nested");
    let junction_dir = work_dir.join("junction_link");
    let fake_home = base.join("fake_home");
    let fake_ssh_dir = fake_home.join(".ssh");
    let custom_dest = base.join("custom_dest");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&zh_dir).unwrap();
    fs::create_dir_all(&nested_target).unwrap();
    fs::create_dir_all(&fake_ssh_dir).unwrap();
    fs::create_dir_all(&custom_dest).unwrap();

    let sample_file = zh_dir.join("hello.txt");
    let secret_file = nested_target.join("secret.txt");
    let ssh_key = fake_ssh_dir.join("id_ed25519");
    fs::write(&sample_file, b"hello-windows-edge").unwrap();
    fs::write(&secret_file, b"junction-secret").unwrap();
    fs::write(&ssh_key, b"fake-key").unwrap();

    // 1. Regular file & Chinese dir open strip \\?\ cleanly without UTF-8 panic, yield real NTFS device/inode.
    let (_f, real_file, file_id) =
        open_authorized_regular_file(&sample_file, None, Some(&work_dir)).unwrap();
    assert!(!real_file.to_string_lossy().starts_with(r"\\?\"));
    assert!(real_file.to_string_lossy().contains("中文目录"));
    assert_ne!(file_id.device, 0);
    assert_ne!(file_id.inode, 0);

    // 2. External Win32 extended/device prefixes must be rejected fail-closed.
    let ext_sample = PathBuf::from(format!(r"\\?\{}", sample_file.display()));
    assert_eq!(
        open_authorized_regular_file(&ext_sample, None, None).err(),
        Some("forbidden_path")
    );
    assert_eq!(
        open_authorized_directory(&ext_sample, None).err(),
        Some("forbidden_path")
    );
    assert_eq!(
        open_authorized_regular_file(Path::new(r"\\.\PhysicalDrive0"), None, None).err(),
        Some("forbidden_path")
    );

    // 3. Leaf & intermediate directory junctions must fail closed.
    let junction_cmd = format!(
        "mklink /J \"{}\" \"{}\"",
        junction_dir.display(),
        target_dir.display()
    );
    if let Ok(st) = std::process::Command::new("cmd")
        .args(["/C", &junction_cmd])
        .status()
    {
        if st.success() {
            assert_eq!(
                open_authorized_directory(&junction_dir, None).err(),
                Some("forbidden_path")
            );
            assert_eq!(
                open_authorized_directory(&junction_dir.join("nested"), None).err(),
                Some("forbidden_path")
            );
            assert_eq!(
                open_authorized_regular_file(&junction_dir.join("nested").join("secret.txt"), None, None).err(),
                Some("forbidden_path")
            );
        }
    }

    // 4. Isolated fake_home ~/.ssh rejection without touching real user home.
    let fake_home_fn = || Some(fake_home.clone());
    assert_eq!(
        open_authorized_directory_with_home(&fake_ssh_dir, None, &fake_home_fn).err(),
        Some("forbidden_path")
    );
    assert_eq!(
        open_authorized_regular_file_with_policy(
            Path::new("~/.ssh/id_ed25519"),
            None,
            None,
            &fake_home_fn,
            None,
        )
        .err(),
        Some("forbidden_path")
    );

    // 5. Explicit destination directory staging pins handle & authorized_real_dir:
    //    renaming dest dir is either blocked by non-delete handle share lock or rejected at commit.
    let (mut staged_ctx, staged_file) =
        create_staged_file_in_authorized_dir(&custom_dest, "pinned.txt", None).unwrap();
    drop(staged_file);
    let moved_dest = base.join("custom_dest_moved");
    if fs::rename(&custom_dest, &moved_dest).is_ok() {
        // If OS allowed rename (unexpected), commit MUST still fail closed on path mismatch!
        assert_eq!(
            commit_staged_file_in_authorized_dir(&staged_ctx, "pinned.txt", None).err(),
            Some("forbidden_path")
        );
        let _ = fs::rename(&moved_dest, &custom_dest);
    } else {
        // Confirm mismatch guard catches altered authorized_real_dir directly as well.
        staged_ctx.authorized_real_dir = moved_dest;
        assert_eq!(
            commit_staged_file_in_authorized_dir(&staged_ctx, "pinned.txt", None).err(),
            Some("forbidden_path")
        );
    }
    staged_ctx.cleanup_part();

    // 6. Existing untrusted/non-protected directory MUST NOT be taken over by ensure_secured_directory_win.
    let untrusted_dir = base.join("preplanted_untrusted");
    fs::create_dir_all(&untrusted_dir).unwrap();
    assert_eq!(
        crate::windows_file_transfer::win32::ensure_secured_directory_win(
            &untrusted_dir,
            &crate::windows_file_transfer::build_windows_partition_root_sddl(),
            None,
        )
        .err(),
        Some("forbidden")
    );

    // 7. Local upload -> download -> :drives: -> delete roundtrip with bounded timeouts & error check.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let body = b"win-upload-body";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(body).await;
            });
        }
    });
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let ft_state = FileTransferState::new(
        "srv_win".into(),
        base_url.clone(),
        EdgeConfig {
            credential_path: state_dir.join("cred.json"),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, mut auth_rx) = watch::channel(true);
    handle_upload_fetch(
        &ft_state,
        &json!({
            "type": "file.upload_fetch",
            "uploadId": "win-up-1",
            "downloadUrl": format!("{base_url}/blob"),
            "originalName": "win.txt",
            "size": 15,
        }),
        &tx,
        &mut auth_rx,
    )
    .await;
    let att_id = loop {
        let msg = recv_bounded(&mut rx, "upload_done").await;
        match msg["type"].as_str() {
            Some("file.upload_done") => {
                break msg["attachment"]["id"].as_str().unwrap().to_string();
            }
            Some("file.upload_progress") => continue,
            Some("file.upload_error") => panic!("unexpected upload_error: {msg}"),
            other => panic!("unexpected upload message {other:?}: {msg}"),
        }
    };

    handle_download_inline(
        &ft_state,
        &json!({ "type": "file.download", "downloadId": "win-dl-1", "attachmentId": att_id }),
        &tx,
        &auth_rx,
    )
    .await;
    let dl_done = recv_bounded(&mut rx, "download_done").await;
    assert_eq!(dl_done["type"], "file.download_done");
    assert_eq!(B64.decode(dl_done["content"].as_str().unwrap()).unwrap(), b"win-upload-body");

    handle_directory_list(
        &ft_state,
        &json!({ "type": "file.directory_list", "requestId": "win-drives", "path": ":drives:" }),
        &tx,
        &auth_rx,
    )
    .await;
    let drives_done = recv_bounded(&mut rx, "drives_done").await;
    assert_eq!(drives_done["type"], "file.directory_list_done");
    assert_eq!(drives_done["resolvedPath"], "__imcodes_windows_drives__");

    handle_delete_attachment(
        &ft_state,
        &json!({ "type": "file.delete_attachment", "requestId": "win-del-1", "attachmentId": att_id }),
        &tx,
        &auth_rx,
    )
    .await;
    let del_done = recv_bounded(&mut rx, "delete_done").await;
    assert_eq!(del_done["type"], "file.delete_attachment_done");

    srv_task.abort();
    let _ = fs::remove_dir_all(&base);
}
