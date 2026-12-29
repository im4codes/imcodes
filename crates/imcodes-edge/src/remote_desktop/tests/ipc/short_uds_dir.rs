use super::super::MACOS_UNIX_SOCKET_PATH_MAX_BYTES;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const SHORT_UDS_BASE36: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";

static NEXT_SHORT_UDS_TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

fn encode_base36_fixed(mut value: u64, width: usize, out: &mut String) {
    let mut buf = [b'0'; 16];
    let width = width.min(buf.len());
    for i in (0..width).rev() {
        buf[i] = SHORT_UDS_BASE36[(value % 36) as usize];
        value /= 36;
    }
    for &b in &buf[..width] {
        out.push(b as char);
    }
}

pub(crate) fn short_uds_leaf_budget(root: &Path, max_tail_bytes: usize) -> usize {
    let root_str = root.to_string_lossy();
    let sep = usize::from(!root_str.ends_with('/'));
    MACOS_UNIX_SOCKET_PATH_MAX_BYTES
        .saturating_sub(max_tail_bytes)
        .saturating_sub(root_str.len().saturating_add(sep))
}

pub(crate) fn format_short_uds_leaf(
    pid: u32,
    seq: u64,
    attempt: u64,
    max_leaf_bytes: usize,
) -> Option<String> {
    if max_leaf_bytes < 2 {
        return None;
    }
    let use_prefix = max_leaf_bytes >= 3;
    let body_len = max_leaf_bytes - usize::from(use_prefix);
    let pid_width = (body_len / 2).clamp(1, 3);
    let seq_width = body_len.saturating_sub(pid_width);
    let pid_mixed = (pid as u64)
        .wrapping_mul(0x9e37_79b9)
        .wrapping_add(attempt.wrapping_mul(0x517c_c1b7))
        ^ ((pid as u64) >> 16);

    let mut leaf = String::with_capacity(max_leaf_bytes);
    if use_prefix {
        leaf.push('u');
    }
    encode_base36_fixed(pid_mixed, pid_width, &mut leaf);
    encode_base36_fixed(seq, seq_width, &mut leaf);
    Some(leaf)
}

pub(crate) struct ShortUdsTestDir {
    path: PathBuf,
}

impl ShortUdsTestDir {
    /// Creates a uniquely named directory whose path stays short enough that
    /// appending `max_tail_bytes` fits within `MACOS_UNIX_SOCKET_PATH_MAX_BYTES`
    /// even when `TMPDIR` is a long macOS `/var/folders/.../T/` path, while
    /// avoiding symlink parent directories (e.g. macOS `/tmp` -> `/private/tmp`).
    pub(crate) fn new(max_tail_bytes: usize) -> Self {
        Self::new_with_roots(max_tail_bytes, true)
    }

    pub(crate) fn new_in_short_tmp(max_tail_bytes: usize) -> Self {
        Self::new_with_roots(max_tail_bytes, false)
    }

    fn new_with_roots(max_tail_bytes: usize, prefer_sys_tmp: bool) -> Self {
        use std::os::unix::fs::DirBuilderExt;

        let pid = std::process::id();
        let sys_tmp = std::env::temp_dir();

        let is_usable_non_symlink_dir = |p: &Path| -> bool {
            std::fs::symlink_metadata(p)
                .map(|m| !m.file_type().is_symlink() && m.is_dir())
                .unwrap_or(false)
        };

        let mut roots: Vec<PathBuf> = Vec::with_capacity(3);
        // Prefer `sys_tmp` only when it leaves room for a compact base36 leaf (`>= 2` bytes).
        if prefer_sys_tmp
            && short_uds_leaf_budget(&sys_tmp, max_tail_bytes) >= 2
            && is_usable_non_symlink_dir(&sys_tmp)
        {
            roots.push(sys_tmp.clone());
        }
        for candidate in [Path::new("/private/tmp"), Path::new("/tmp")] {
            if short_uds_leaf_budget(candidate, max_tail_bytes) >= 2
                && is_usable_non_symlink_dir(candidate)
                && !roots.iter().any(|existing| existing == candidate)
            {
                roots.push(candidate.to_path_buf());
            }
        }
        if roots.is_empty() {
            roots.push(sys_tmp);
        }

        let mut last_err = None;
        for root in &roots {
            let max_leaf_bytes = short_uds_leaf_budget(root, max_tail_bytes);
            if max_leaf_bytes < 2 {
                continue;
            }
            for attempt in 0..128u64 {
                let seq = NEXT_SHORT_UDS_TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
                let Some(leaf) = format_short_uds_leaf(pid, seq, attempt, max_leaf_bytes) else {
                    break;
                };
                let cand = root.join(leaf);
                match std::fs::DirBuilder::new().mode(0o700).create(&cand) {
                    Ok(()) => {
                        let total = cand.to_string_lossy().len() + max_tail_bytes;
                        assert!(
                            total <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES,
                            "ShortUdsTestDir path too long ({total} > {MACOS_UNIX_SOCKET_PATH_MAX_BYTES}): {}",
                            cand.display()
                        );
                        return Self { path: cand };
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => {
                        last_err = Some(e);
                        break;
                    }
                }
            }
        }
        panic!(
            "failed to allocate ShortUdsTestDir (max_tail_bytes={max_tail_bytes}): {last_err:?}"
        );
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ShortUdsTestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}
