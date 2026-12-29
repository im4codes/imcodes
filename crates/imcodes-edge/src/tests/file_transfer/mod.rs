#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::config::default_credential_path;
#[allow(unused_imports)]
use uuid::Uuid;

#[cfg(unix)]
#[tokio::test]
async fn isolated_child_home_env_entry() {
    let Some(mode) = std::env::var_os("IMCODES_EDGE_TEST_CHILD") else {
        return;
    };
    let dir = PathBuf::from(
        std::env::var_os("IMCODES_EDGE_TEST_DIR").expect("child test dir env"),
    );
    let state = FileTransferState::new(
        "srv-1".into(),
        "https://im.example.com".into(),
        EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    let uid = unsafe { libc::geteuid() };
    let pw_home = passwd_home_dir_for_uid(uid).expect("effective uid has passwd entry");
    let mode_str = mode.to_string_lossy();
    match mode_str.as_ref() {
        "unset" => assert!(std::env::var_os("HOME").is_none()),
        "empty" => assert_eq!(std::env::var_os("HOME"), Some(std::ffi::OsString::from(""))),
        other => panic!("unexpected child test mode: {other}"),
    }

    assert_eq!(resolve_sentinel_path("/tmp"), Ok(None));
    assert_eq!(home_dir().as_ref(), Some(&pw_home));
    assert!(!is_canonical_path_allowed(&pw_home.join(".ssh").join("id_ed25519")));
    assert!(!is_canonical_path_allowed(&pw_home.join(".gnupg")));
    assert!(!is_canonical_path_allowed(&pw_home.join(".pki").join("nssdb")));

    handle_directory_list(
        &state,
        &json!({
            "type": "file.directory_list",
            "requestId": "req-child-explicit",
            "path": dir.to_string_lossy(),
        }),
        &tx,
        &auth_rx,
    )
    .await;
    let explicit_reply = rx.recv().await.unwrap();
    assert_eq!(explicit_reply["type"], "file.directory_list_done");

    handle_directory_list(
        &state,
        &json!({
            "type": "file.directory_list",
            "requestId": "req-child-home",
            "path": ":home:",
        }),
        &tx,
        &auth_rx,
    )
    .await;
    let home_reply = rx.recv().await.unwrap();
    if open_authorized_directory(&pw_home, None).is_ok() {
        assert_eq!(
            home_reply["type"], "file.directory_list_done",
            "expected successful :home: listing in mode={mode_str}: {home_reply:?}"
        );
    } else {
        assert_ne!(
            home_reply.get("error").and_then(|v| v.as_str()),
            Some("not_found"),
            "unset/empty HOME must never fail :home: with not_found: {home_reply:?}"
        );
    }
}

mod part1;
mod part2;
mod part3;
