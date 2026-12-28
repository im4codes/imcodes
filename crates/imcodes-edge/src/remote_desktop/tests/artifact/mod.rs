#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct MockMacosVerifier {
    allow: bool,
}

impl MacosCodeSignVerifier for MockMacosVerifier {
    fn verify_component(
        &self,
        _path: &Path,
        _team: &str,
        _req: &str,
    ) -> Result<(), String> {
        if self.allow {
            Ok(())
        } else {
            Err("mock_codesign_rejected".to_string())
        }
    }
}

struct MockWinVerifier {
    allow: bool,
}

impl WindowsAuthenticodeVerifier for MockWinVerifier {
    fn verify(&self, _path: &Path, _expected_signer_sha256: &str) -> Result<(), String> {
        if self.allow {
            Ok(())
        } else {
            Err("mock_win_signer_rejected".to_string())
        }
    }
}

struct MockLinuxSharedLibVerifier {
    allow: bool,
}

impl LinuxSharedLibVerifier for MockLinuxSharedLibVerifier {
    fn verify(&self, _bin_path: &Path) -> Result<(), String> {
        if self.allow {
            Ok(())
        } else {
            Err("linux_worker_missing_shared_libs".to_string())
        }
    }
}

fn build_macos_component_set(team_id: &str) -> Vec<u8> {
    let w = b"worker-bin-bytes".to_vec();
    let la = b"agent-bin-bytes".to_vec();
    let d = b"disclosure-bin-bytes".to_vec();
    let vd = b"vdisplay-helper-bytes".to_vec();
    let notarize = serde_json::json!({
        "status": "accepted",
        "submissionId": "11111111-1111-4111-8111-111111111111",
        "ticketSha256": sha256_hex(b"ticket"),
        "stapled": false,
        "stapleValidated": false,
        "unstapledReason": "artifact_format_cannot_carry_a_ticket"
    });
    let b_w = "cc.imcodes.node.remote-desktop-worker";
    let b_la = "cc.imcodes.node.remote-desktop-agent";
    let b_d = "cc.imcodes.node.remote-desktop-disclosure";
    let b_vd = "cc.imcodes.node.virtual-display-helper";
    let manifest = serde_json::json!({
        "manifestVersion": 4,
        "artifactKind": "macos-component-set",
        "workerVersion": "0.1.200",
        "protocolVersion": 2,
        "ipcVersion": 1,
        "os": "darwin",
        "arch": "arm64",
        "components": {
            "worker": { "fileName": REMOTE_DESKTOP_MACOS_WORKER_FILENAME, "size": w.len(), "sha256": sha256_hex(&w), "notarization": notarize },
            "launchAgent": { "fileName": REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME, "size": la.len(), "sha256": sha256_hex(&la), "notarization": notarize },
            "disclosure": { "fileName": REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME, "size": d.len(), "sha256": sha256_hex(&d), "notarization": notarize },
            "virtualDisplayHelper": { "fileName": REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME, "size": vd.len(), "sha256": sha256_hex(&vd), "notarization": notarize }
        },
        "libwebrtcRevision": LIBWEBRTC_REVISION,
        "minimumOsVersion": "14.0",
        "codeSignature": {
            "teamId": team_id,
            "bundles": {
                "worker": { "bundleIdentifier": b_w, "designatedRequirement": apple_designated_requirement(b_w, team_id), "hardenedRuntime": true },
                "launchAgent": { "bundleIdentifier": b_la, "designatedRequirement": apple_designated_requirement(b_la, team_id), "hardenedRuntime": true },
                "disclosure": { "bundleIdentifier": b_d, "designatedRequirement": apple_designated_requirement(b_d, team_id), "hardenedRuntime": true },
                "virtualDisplayHelper": { "bundleIdentifier": b_vd, "designatedRequirement": apple_designated_requirement(b_vd, team_id), "hardenedRuntime": true }
            }
        },
        "toolchain": { "xcode": "16.0", "macosSdk": "15.0", "clang": "16.0.0" }
    });
    let m_bytes = serde_json::to_vec(&manifest).unwrap();
    let mut out = Vec::new();
    out.extend_from_slice(REMOTE_DESKTOP_MACOS_COMPONENT_SET_ARCHIVE_MAGIC);
    out.extend_from_slice(&(m_bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(&m_bytes);
    out.extend_from_slice(&w);
    out.extend_from_slice(&la);
    out.extend_from_slice(&d);
    out.extend_from_slice(&vd);
    out
}

#[cfg(unix)]
fn wait_for_pid_file(pid_file: &Path, timeout: Duration) -> i32 {
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        if let Ok(raw) = fs::read_to_string(pid_file) {
            if let Ok(pid) = raw.trim().parse::<i32>() {
                return pid;
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    panic!("timed out waiting for pid_file at {}", pid_file.display());
}

#[cfg(unix)]
fn assert_pid_file_not_alive_if_present(pid_file: &Path) {
    if let Ok(raw) = fs::read_to_string(pid_file) {
        if let Ok(pid) = raw.trim().parse::<i32>() {
            assert_ne!(unsafe { libc::kill(pid, 0) }, 0);
        }
    }
}

fn write_test_pe_with_pkcs_stub(path: &Path) {
    let mut pe = vec![0u8; 512];
    pe[0..2].copy_from_slice(b"MZ");
    pe[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
    pe[0x80..0x84].copy_from_slice(b"PE\0\0");
    pe[0x80 + 20..0x80 + 22].copy_from_slice(&240u16.to_le_bytes());
    pe[0x80 + 24..0x80 + 26].copy_from_slice(&0x020bu16.to_le_bytes());
    let cert_dd = 0x80 + 24 + 112 + 32;
    pe[cert_dd..cert_dd + 4].copy_from_slice(&0x180u32.to_le_bytes());
    pe[cert_dd + 4..cert_dd + 8].copy_from_slice(&16u32.to_le_bytes());
    pe[0x180 + 6..0x180 + 8].copy_from_slice(&0x0002u16.to_le_bytes());
    fs::write(path, &pe).unwrap();
}

mod part1;
mod part2;
mod part3;
