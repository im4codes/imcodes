fn main() {
    println!("cargo:rerun-if-env-changed=IMCODES_BUILD_VERSION");
    let pkg_ver = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.2".to_string());
    let resolved = match std::env::var("IMCODES_BUILD_VERSION") {
        Ok(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                pkg_ver
            } else {
                // Enforce semver-like controlled-node build version format
                let ok = trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
                    && trimmed.contains('.');
                if !ok {
                    panic!("Invalid IMCODES_BUILD_VERSION: {trimmed}");
                }
                trimmed
            }
        }
        Err(_) => pkg_ver,
    };
    println!("cargo:rustc-env=IMCODES_EDGE_VERSION={resolved}");
}
