use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=manifests/imcodes-aikvm-bridge-uiaccess.manifest");
    println!("cargo:rerun-if-changed=manifests/imcodes-aikvm-bridge-portable.manifest");
    println!("cargo:rerun-if-env-changed=IMCODES_AIKVM_BRIDGE_UIACCESS");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "windows" {
        return;
    }

    let use_uiaccess = env::var("CARGO_FEATURE_UIACCESS").is_ok()
        || env::var("IMCODES_AIKVM_BRIDGE_UIACCESS")
            .ok()
            .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let manifest_name = if use_uiaccess {
        "imcodes-aikvm-bridge-uiaccess.manifest"
    } else {
        "imcodes-aikvm-bridge-portable.manifest"
    };
    let manifest_path = manifest_dir.join("manifests").join(manifest_name);
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    let version = env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.2".to_string());
    let parts: Vec<u16> = version
        .split('.')
        .filter_map(|p| p.parse::<u16>().ok())
        .chain(std::iter::repeat(0))
        .take(4)
        .collect();
    let file_ver = format!("{},{},{},{}", parts[0], parts[1], parts[2], parts[3]);
    let file_ver_str = format!("{}.{}.{}.{}", parts[0], parts[1], parts[2], parts[3]);

    if target_env == "msvc" {
        println!(
            "cargo:rustc-link-arg-bin=imcodes-aikvm-bridge=/MANIFEST:EMBED"
        );
        println!(
            "cargo:rustc-link-arg-bin=imcodes-aikvm-bridge=/MANIFESTINPUT:{}",
            manifest_path.display()
        );
        return;
    }

    // MinGW GNU cross-compile path: compile an RT_MANIFEST + VERSIONINFO resource object via windres.
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let rc_path = out_dir.join("imcodes-aikvm-bridge.rc");
    let obj_path = out_dir.join("imcodes-aikvm-bridge-res.o");
    let escaped_manifest = manifest_path.display().to_string().replace('\\', "\\\\");
    let rc_contents = format!(
        "1 24 \"{escaped_manifest}\"\n\
1 VERSIONINFO\n\
FILEVERSION {file_ver}\n\
PRODUCTVERSION {file_ver}\n\
FILEOS 0x00040004\n\
FILETYPE 0x00000001\n\
BEGIN\n\
  BLOCK \"StringFileInfo\"\n\
  BEGIN\n\
    BLOCK \"040904B0\"\n\
    BEGIN\n\
      VALUE \"CompanyName\", \"IM.codes\\0\"\n\
      VALUE \"FileDescription\", \"IM.codes AIKVM Bridge (UI Automation Helper)\\0\"\n\
      VALUE \"FileVersion\", \"{file_ver_str}\\0\"\n\
      VALUE \"InternalName\", \"imcodes-aikvm-bridge\\0\"\n\
      VALUE \"OriginalFilename\", \"imcodes-aikvm-bridge.exe\\0\"\n\
      VALUE \"ProductName\", \"IM.codes AIKVM Bridge\\0\"\n\
      VALUE \"ProductVersion\", \"{file_ver_str}\\0\"\n\
    END\n\
  END\n\
  BLOCK \"VarFileInfo\"\n\
  BEGIN\n\
    VALUE \"Translation\", 0x0409, 1200\n\
  END\n\
END\n"
    );
    fs::write(&rc_path, rc_contents).expect("write rc file");

    let windres = env::var("WINDRES").unwrap_or_else(|_| "x86_64-w64-mingw32-windres".to_string());
    let status = Command::new(&windres)
        .args([
            rc_path.to_str().unwrap(),
            "-O",
            "coff",
            "-o",
            obj_path.to_str().unwrap(),
        ])
        .status();
    if let Ok(s) = status {
        if s.success() {
            println!(
                "cargo:rustc-link-arg-bin=imcodes-aikvm-bridge={}",
                obj_path.display()
            );
        } else {
            panic!("windres failed with status {s}");
        }
    } else {
        panic!("windres executable `{windres}` not found for Windows GNU manifest embedding");
    }
}
