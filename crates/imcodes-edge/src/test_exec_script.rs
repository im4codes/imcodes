use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

/// Writes an executable test script inside a short-lived `/bin/sh` child process
/// so the multi-threaded `cargo test` runner never holds a writable file descriptor
/// across sibling threads' `fork()`, preventing Linux `ETXTBSY` (`os error 26`).
pub(crate) fn write_executable_test_script(path: &Path, body: &str) {
    let mut child = Command::new("/bin/sh")
        .arg("-c")
        .arg("cat > \"$1\" && chmod 755 \"$1\"")
        .arg("write_test_script")
        .arg(path)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap_or_else(|e| panic!("spawn write_test_script helper for {}: {e}", path.display()));
    {
        let mut stdin = child.stdin.take().expect("write_test_script stdin");
        stdin
            .write_all(body.as_bytes())
            .unwrap_or_else(|e| panic!("write script body for {}: {e}", path.display()));
    }
    let status = child
        .wait()
        .unwrap_or_else(|e| panic!("wait write_test_script helper for {}: {e}", path.display()));
    assert!(
        status.success(),
        "write_test_script helper failed for {}: {status}",
        path.display()
    );
}

#[cfg(test)]
mod tests {
    use super::write_executable_test_script;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;
    use std::sync::{Arc, Barrier};
    use std::thread;
    use uuid::Uuid;

    #[test]
    fn preserves_special_paths_and_byte_exact_script_bodies() {
        let base = std::env::temp_dir().join(format!(
            "imcodes_exec_script_dir {} 'q' $v",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&base).unwrap();

        let special_path = base.join("run 'mock' $1 & test.sh");
        let body = "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$1\" \"$*\" 'literal $HOME \"q\" \\n'\n";
        write_executable_test_script(&special_path, body);

        assert_eq!(fs::read_to_string(&special_path).unwrap(), body);
        let mode = fs::metadata(&special_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o755);

        let out = Command::new(&special_path)
            .args(["alpha", "beta gamma"])
            .output()
            .expect("execute special-path script");
        assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(
            String::from_utf8_lossy(&out.stdout),
            "alpha|alpha beta gamma|literal $HOME \"q\" \\n\n"
        );

        let empty_path = base.join("empty.sh");
        write_executable_test_script(&empty_path, "");
        assert_eq!(fs::read(&empty_path).unwrap(), b"");
        let empty_mode = fs::metadata(&empty_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(empty_mode, 0o755);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn concurrent_write_and_immediate_exec_avoids_etxtbsy() {
        let base = std::env::temp_dir().join(format!("imcodes_exec_script_race_{}", Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();

        let thread_count = 16;
        let iterations = 25;
        let barrier = Arc::new(Barrier::new(thread_count));
        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let dir = base.clone();
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    barrier.wait();
                    for iter in 0..iterations {
                        let script = dir.join(format!("worker_{tid}_{iter}.sh"));
                        let body = format!("#!/bin/sh\necho ok:{tid}:{iter}\n");
                        write_executable_test_script(&script, &body);
                        let out = Command::new(&script).output().unwrap_or_else(|e| {
                            panic!(
                                "exec failed for {} (raw_os_error={:?}): {e}",
                                script.display(),
                                e.raw_os_error()
                            )
                        });
                        assert!(
                            out.status.success(),
                            "script failed for {}: {}",
                            script.display(),
                            String::from_utf8_lossy(&out.stderr)
                        );
                        assert_eq!(
                            String::from_utf8_lossy(&out.stdout).trim(),
                            format!("ok:{tid}:{iter}")
                        );
                    }
                })
            })
            .collect();

        for handle in handles {
            handle.join().expect("worker thread panicked");
        }

        let _ = fs::remove_dir_all(&base);
    }
}
