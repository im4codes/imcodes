//! Native desktop screen lock and lock-state detection.

/// Lock the local desktop session natively.
pub fn lock_pc() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        macos::lock_screen()
    }

    #[cfg(target_os = "windows")]
    {
        windows::lock_workstation()
    }

    #[cfg(target_os = "linux")]
    {
        let status = std::process::Command::new("loginctl")
            .arg("lock-session")
            .status()
            .map_err(|e| format!("failed to invoke loginctl lock-session: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("loginctl lock-session exited with {status}"))
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Err("screen lock is unsupported on this platform".into())
    }
}

/// Detect whether the local desktop session is currently locked.
pub fn is_pc_locked() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        macos::is_screen_locked()
    }

    #[cfg(target_os = "windows")]
    {
        windows::is_workstation_locked()
    }

    #[cfg(target_os = "linux")]
    {
        let out = std::process::Command::new("loginctl")
            .args(["show-session", "self", "-p", "LockedHint", "--value"])
            .output()
            .map_err(|e| format!("failed to query loginctl LockedHint: {e}"))?;
        if !out.status.success() {
            return Err("loginctl show-session failed".into());
        }
        Ok(String::from_utf8_lossy(&out.stdout)
            .trim()
            .eq_ignore_ascii_case("yes"))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        Ok(false)
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{c_char, c_void};

    type CFTypeRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFBooleanRef = *const c_void;
    type CFIndex = isize;
    type CFStringEncoding = u32;

    const K_CF_STRING_ENCODING_UTF8: CFStringEncoding = 0x0800_0100;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFDictionaryGetValue(dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFBooleanGetValue(boolean: CFBooleanRef) -> u8;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFNumberGetTypeID() -> usize;
        fn CFNumberGetValue(number: *const c_void, the_type: CFIndex, value_ptr: *mut c_void) -> u8;
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const c_char,
            encoding: CFStringEncoding,
        ) -> CFStringRef;
        fn CFRelease(cf: CFTypeRef);
    }

    const K_CF_NUMBER_SINT32_TYPE: CFIndex = 3;

    pub fn lock_screen() -> Result<(), String> {
        let lib_path = c"/System/Library/PrivateFrameworks/login.framework/login";
        let sym_name = c"SACLockScreenImmediate";
        unsafe {
            let handle = libc::dlopen(lib_path.as_ptr(), libc::RTLD_LAZY);
            if handle.is_null() {
                return Err("failed to dlopen login.framework".into());
            }
            let sym = libc::dlsym(handle, sym_name.as_ptr());
            if sym.is_null() {
                libc::dlclose(handle);
                return Err("SACLockScreenImmediate symbol not found".into());
            }
            let func: extern "C" fn() = std::mem::transmute(sym);
            func();
            libc::dlclose(handle);
        }
        Ok(())
    }

    pub fn is_screen_locked() -> Result<bool, String> {
        unsafe {
            let dict = CGSessionCopyCurrentDictionary();
            if dict.is_null() {
                return Ok(false);
            }
            let key = CFStringCreateWithCString(
                std::ptr::null(),
                c"CGSSessionScreenIsLocked".as_ptr(),
                K_CF_STRING_ENCODING_UTF8,
            );
            if key.is_null() {
                CFRelease(dict);
                return Err("failed to allocate CFString key".into());
            }
            let val = CFDictionaryGetValue(dict, key);
            let locked = if val.is_null() {
                false
            } else {
                let tid = CFGetTypeID(val);
                if tid == CFBooleanGetTypeID() {
                    CFBooleanGetValue(val) != 0
                } else if tid == CFNumberGetTypeID() {
                    let mut n: i32 = 0;
                    CFNumberGetValue(
                        val,
                        K_CF_NUMBER_SINT32_TYPE,
                        (&mut n as *mut i32).cast::<c_void>(),
                    ) != 0
                        && n != 0
                } else {
                    false
                }
            };
            CFRelease(key);
            CFRelease(dict);
            Ok(locked)
        }
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use std::ffi::c_void;

    const DESKTOP_SWITCHDESKTOP: u32 = 0x0100;

    #[link(name = "user32")]
    extern "system" {
        fn LockWorkStation() -> i32;
        fn OpenInputDesktop(dw_flags: u32, f_inherit: i32, dw_desired_access: u32) -> *mut c_void;
        fn CloseDesktop(h_desktop: *mut c_void) -> i32;
        fn SwitchDesktop(h_desktop: *mut c_void) -> i32;
    }

    pub fn lock_workstation() -> Result<(), String> {
        let ok = unsafe { LockWorkStation() };
        if ok != 0 {
            Ok(())
        } else {
            Err("LockWorkStation failed".into())
        }
    }

    pub fn is_workstation_locked() -> Result<bool, String> {
        unsafe {
            let h = OpenInputDesktop(0, 0, DESKTOP_SWITCHDESKTOP);
            if h.is_null() {
                return Ok(true);
            }
            let switched = SwitchDesktop(h);
            CloseDesktop(h);
            Ok(switched == 0)
        }
    }
}
