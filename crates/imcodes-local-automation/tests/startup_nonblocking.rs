use imcodes_local_automation::startup_probe::{
    should_apply_startup_probe_result, should_spawn_startup_bt_probe,
};

#[test]
fn startup_probe_bt_spawn_policy() {
    assert!(should_spawn_startup_bt_probe(false));
    assert!(!should_spawn_startup_bt_probe(true));
}

#[test]
fn startup_probe_generation_guard() {
    assert!(should_apply_startup_probe_result(0));
    assert!(!should_apply_startup_probe_result(1));
    assert!(!should_apply_startup_probe_result(42));
    assert!(!should_apply_startup_probe_result(u64::MAX));
}

#[cfg(unix)]
mod unix_serve_tests {
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::process::Command;

    fn write_executable(path: &Path, content: &str) {
        std::fs::write(path, content).expect("write stub script");
        let mut perms = std::fs::metadata(path).expect("metadata").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms).expect("chmod +x");
    }

    fn process_is_alive(pid: i32) -> bool {
        let out = std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        matches!(out, Ok(s) if s.success())
    }

    #[tokio::test]
    async fn serve_emits_snapshot_and_shuts_down_promptly_with_slow_adb() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir bin");
        let pid_file = tmp.path().join("adb.pid");
        let stub_adb = bin_dir.join("adb");
        write_executable(
            &stub_adb,
            &format!(
                "#!/bin/sh\necho $$ > \"{}\"\nexec sleep 15\n",
                pid_file.display()
            ),
        );

        let cfg_path = tmp.path().join("local-automation.json");
        std::fs::write(&cfg_path, r#"{"version":1,"bluetooth":{"enabled":false}}"#)
            .expect("write cfg");
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).expect("mkdir data");
        let path_env = format!("{}:/usr/bin:/bin", bin_dir.display());

        let t0 = Instant::now();
        let mut child = Command::new(env!("CARGO_BIN_EXE_imcodes-local-automation"))
            .args([
                "serve",
                "--config",
                cfg_path.to_str().unwrap(),
                "--data-dir",
                data_dir.to_str().unwrap(),
            ])
            .env("PATH", path_env)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn helper");

        let mut stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let mut lines = BufReader::new(stdout).lines();

        let snapshot = tokio::time::timeout(Duration::from_secs(2), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot") {
                        return Some(v);
                    }
                }
            }
            None
        })
        .await
        .expect("initial state_snapshot timed out under slow stub adb")
        .expect("expected state_snapshot event");
        assert!(
            t0.elapsed() < Duration::from_secs(2),
            "initial snapshot blocked for {:?}",
            t0.elapsed()
        );
        assert_eq!(
            snapshot
                .get("phoneDevices")
                .and_then(|x| x.as_array())
                .map(|a| a.len()),
            Some(0)
        );

        // Wait until the background startup phone probe actually spawned stub adb.
        let pid_deadline = Instant::now() + Duration::from_secs(2);
        let adb_pid: i32 = loop {
            if let Ok(raw) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = raw.trim().parse::<i32>() {
                    break pid;
                }
            }
            assert!(
                Instant::now() < pid_deadline,
                "expected background startup probe to spawn stub adb"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        };

        let shutdown_start = Instant::now();
        stdin
            .write_all(b"{\"cmd\":\"shutdown\",\"id\":\"sh-slow-adb\"}\n")
            .await
            .expect("write shutdown");
        stdin.flush().await.expect("flush shutdown");

        let ack_ok = tokio::time::timeout(Duration::from_secs(2), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    if v.get("event").and_then(|x| x.as_str()) == Some("ack")
                        && v.get("id").and_then(|x| x.as_str()) == Some("sh-slow-adb")
                        && v.get("ok").and_then(|x| x.as_bool()) == Some(true)
                    {
                        return true;
                    }
                }
            }
            false
        })
        .await
        .expect("shutdown ack timed out");
        assert!(ack_ok, "expected shutdown ack ok=true");

        let status = tokio::time::timeout(Duration::from_secs(2), child.wait())
            .await
            .expect("helper hung exiting while stdin stayed open")
            .expect("wait child");
        drop(stdin);
        assert!(status.success(), "expected exit 0, got {status}");
        assert!(
            shutdown_start.elapsed() < Duration::from_secs(2),
            "shutdown took {:?}",
            shutdown_start.elapsed()
        );

        // Verify the in-flight stub adb subprocess was terminated via abort + kill_on_drop(true).
        let kill_deadline = Instant::now() + Duration::from_millis(1000);
        while process_is_alive(adb_pid) {
            if Instant::now() >= kill_deadline {
                let _ = std::process::Command::new("kill")
                    .args(["-9", &adb_pid.to_string()])
                    .status();
                panic!("stub adb subprocess pid {adb_pid} leaked after shutdown");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn serve_emits_background_phone_devices_after_immediate_snapshot() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir bin");
        let stub_adb = bin_dir.join("adb");
        write_executable(
            &stub_adb,
            "#!/bin/sh\nif [ \"$1\" = \"devices\" ]; then\n  sleep 0.45\n  printf 'List of devices attached\\nemulator-5554\\tdevice model:Pixel_Test\\n'\n  exit 0\nfi\nexit 1\n",
        );

        let cfg_path = tmp.path().join("local-automation.json");
        std::fs::write(&cfg_path, r#"{"version":1,"bluetooth":{"enabled":false}}"#)
            .expect("write cfg");
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).expect("mkdir data");
        let path_env = format!("{}:/usr/bin:/bin", bin_dir.display());

        let t0 = Instant::now();
        let mut child = Command::new(env!("CARGO_BIN_EXE_imcodes-local-automation"))
            .args([
                "serve",
                "--config",
                cfg_path.to_str().unwrap(),
                "--data-dir",
                data_dir.to_str().unwrap(),
            ])
            .env("PATH", path_env)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn helper");

        let mut stdin = child.stdin.take().expect("stdin");
        let stdout = child.stdout.take().expect("stdout");
        let mut lines = BufReader::new(stdout).lines();

        let mut saw_snapshot = false;
        let mut snapshot_elapsed = Duration::ZERO;
        let found_phone = tokio::time::timeout(Duration::from_secs(5), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    match v.get("event").and_then(|x| x.as_str()) {
                        Some("state_snapshot") if !saw_snapshot => {
                            saw_snapshot = true;
                            snapshot_elapsed = t0.elapsed();
                        }
                        Some("phone_devices") => {
                            if let Some(arr) = v.get("devices").and_then(|x| x.as_array()) {
                                if arr
                                    .iter()
                                    .any(|d| d.get("id").and_then(|x| x.as_str()) == Some("emulator-5554"))
                                {
                                    return true;
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            false
        })
        .await
        .expect("timed out waiting for async phone_devices event");
        assert!(saw_snapshot, "expected initial state_snapshot");
        assert!(
            snapshot_elapsed < Duration::from_millis(350),
            "expected snapshot before 450ms stub adb finished, got {:?}",
            snapshot_elapsed
        );
        assert!(found_phone, "expected background phone_devices with emulator-5554");

        stdin
            .write_all(b"{\"cmd\":\"shutdown\",\"id\":\"sh-bg-phone\"}\n")
            .await
            .expect("write shutdown");
        stdin.flush().await.expect("flush shutdown");
        let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .expect("wait shutdown")
            .expect("child status");
        drop(stdin);
        assert!(status.success(), "expected exit 0, got {status}");
    }
}
