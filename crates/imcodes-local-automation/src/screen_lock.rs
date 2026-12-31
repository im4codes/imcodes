//! Native desktop screen lock, lock-state/idle detection, and display keep-awake guard.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// Duration to suppress keep-awake after a helper-initiated `LockPc` request
/// succeeds asynchronously before an OS lock state change is observed.
pub const LOCK_REQUEST_KEEP_AWAKE_SUPPRESS_MS: u64 = 10_000;

/// Thread-safe keep-awake suppression latch decoupled from observed OS `pc_locked`.
///
/// Updated synchronously by `ActionHost::on_pc_locked` and the stdin reader task
/// so slow follow-up actions or `ble_monitor.stop().await` never keep display
/// awake asserted, while leaving observed `pc_locked` transitions and configured
/// `pc_lock_actions` / `pc_unlock_actions` to the main event loop.
pub struct KeepAwakeLockSuppressor {
    lock_requested_at_ms: AtomicU64,
    external_locked: AtomicBool,
    external_seq: AtomicU64,
}

impl KeepAwakeLockSuppressor {
    pub fn new(initial_locked: bool) -> Self {
        Self {
            lock_requested_at_ms: AtomicU64::new(0),
            external_locked: AtomicBool::new(initial_locked),
            external_seq: AtomicU64::new(0),
        }
    }

    /// Suppress keep-awake temporarily after a helper-initiated `LockPc` request
    /// returns `Ok`, without fabricating an observed OS lock transition.
    pub fn record_lock_request(&self, now_ms: u64) {
        self.lock_requested_at_ms.store(now_ms.max(1), Ordering::Release);
    }

    /// Apply an external `NotifyPcLockState` signal immediately on receipt and
    /// return its monotonic sequence number for FIFO reconciliation.
    pub fn note_external_lock_signal(&self, locked: bool) -> u64 {
        let seq = self.external_seq.fetch_add(1, Ordering::AcqRel) + 1;
        self.external_locked.store(locked, Ordering::Release);
        self.lock_requested_at_ms.store(0, Ordering::Release);
        seq
    }

    /// Reconcile the suppressor after the main loop observes a real OS lock
    /// state change or processes a queued `NotifyPcLockState` command.
    pub fn reconcile_observed_lock(&self, locked: bool, signal_seq: Option<u64>) {
        self.lock_requested_at_ms.store(0, Ordering::Release);
        match signal_seq {
            None => self.external_locked.store(locked, Ordering::Release),
            Some(seq) if seq == self.external_seq.load(Ordering::Acquire) => {
                self.external_locked.store(locked, Ordering::Release);
            }
            Some(_) => {}
        }
    }

    /// Return `true` iff keep-awake must remain suppressed due to an external
    /// lock signal or a recent helper-initiated `LockPc` request.
    pub fn is_suppressed(&self, now_ms: u64) -> bool {
        if self.external_locked.load(Ordering::Acquire) {
            return true;
        }
        let req_at = self.lock_requested_at_ms.load(Ordering::Acquire);
        if req_at == 0 {
            return false;
        }
        now_ms.saturating_sub(req_at) < LOCK_REQUEST_KEEP_AWAKE_SUPPRESS_MS
    }
}

/// Return seconds since the last local user input event (keyboard/mouse),
/// or `None` when the platform does not expose idle-time telemetry.
pub fn user_idle_seconds() -> Option<f64> {
    #[cfg(target_os = "macos")]
    {
        macos::user_idle_seconds()
    }

    #[cfg(target_os = "windows")]
    {
        windows::user_idle_seconds()
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

/// RAII guard holding a native OS display-awake assertion while a monitored
/// phone is nearby and the PC is unlocked. Releases unconditionally on
/// deactivation and `Drop` without spawning child processes.
pub struct DesktopKeepAwakeGuard {
    #[cfg(target_os = "macos")]
    inner: macos::KeepAwakeAssertion,
    #[cfg(target_os = "windows")]
    inner: windows::KeepAwakeThread,
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    active: bool,
}

impl Default for DesktopKeepAwakeGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl DesktopKeepAwakeGuard {
    pub fn new() -> Self {
        Self {
            #[cfg(target_os = "macos")]
            inner: macos::KeepAwakeAssertion::new(),
            #[cfg(target_os = "windows")]
            inner: windows::KeepAwakeThread::new(),
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            active: false,
        }
    }

    /// Engage or release the native display-awake assertion idempotently.
    pub fn set_active(&mut self, active: bool) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            self.inner.set_active(active)
        }

        #[cfg(target_os = "windows")]
        {
            self.inner.set_active(active)
        }

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            self.active = active;
            Ok(())
        }
    }

    pub fn is_active(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.inner.is_active()
        }

        #[cfg(target_os = "windows")]
        {
            self.inner.is_active()
        }

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            self.active
        }
    }
}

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
    const K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE: i32 = 0;
    const K_CG_ANY_INPUT_EVENT_TYPE: u32 = u32::MAX;
    type IOPMAssertionID = u32;
    type IOPMAssertionLevel = u32;
    type IOReturn = i32;
    const K_IOPM_ASSERTION_LEVEL_ON: IOPMAssertionLevel = 255;
    const K_IO_RETURN_SUCCESS: IOReturn = 0;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
        fn CGEventSourceSecondsSinceLastEventType(source_state_id: i32, event_type: u32) -> f64;
    }

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithName(
            assertion_type: CFStringRef,
            assertion_level: IOPMAssertionLevel,
            assertion_name: CFStringRef,
            assertion_id: *mut IOPMAssertionID,
        ) -> IOReturn;
        fn IOPMAssertionRelease(assertion_id: IOPMAssertionID) -> IOReturn;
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

    pub fn user_idle_seconds() -> Option<f64> {
        let secs = unsafe {
            CGEventSourceSecondsSinceLastEventType(
                K_CG_EVENT_SOURCE_STATE_COMBINED_SESSION_STATE,
                K_CG_ANY_INPUT_EVENT_TYPE,
            )
        };
        if secs.is_finite() && secs >= 0.0 {
            Some(secs)
        } else {
            None
        }
    }

    pub struct KeepAwakeAssertion {
        id: Option<IOPMAssertionID>,
    }

    impl KeepAwakeAssertion {
        pub fn new() -> Self {
            Self { id: None }
        }

        pub fn is_active(&self) -> bool {
            self.id.is_some()
        }

        pub fn set_active(&mut self, active: bool) -> Result<(), String> {
            if active {
                if self.id.is_some() {
                    return Ok(());
                }
                unsafe {
                    let assertion_type = CFStringCreateWithCString(
                        std::ptr::null(),
                        c"PreventUserIdleDisplaySleep".as_ptr(),
                        K_CF_STRING_ENCODING_UTF8,
                    );
                    if assertion_type.is_null() {
                        return Err("failed to allocate IOPM assertion type CFString".into());
                    }
                    let assertion_name = CFStringCreateWithCString(
                        std::ptr::null(),
                        c"IM.codes phone nearby keep-awake".as_ptr(),
                        K_CF_STRING_ENCODING_UTF8,
                    );
                    if assertion_name.is_null() {
                        CFRelease(assertion_type);
                        return Err("failed to allocate IOPM assertion name CFString".into());
                    }
                    let mut id: IOPMAssertionID = 0;
                    let ret = IOPMAssertionCreateWithName(
                        assertion_type,
                        K_IOPM_ASSERTION_LEVEL_ON,
                        assertion_name,
                        &mut id,
                    );
                    CFRelease(assertion_name);
                    CFRelease(assertion_type);
                    if ret != K_IO_RETURN_SUCCESS {
                        return Err(format!("IOPMAssertionCreateWithName failed: {ret}"));
                    }
                    self.id = Some(id);
                }
                Ok(())
            } else if let Some(id) = self.id.take() {
                let ret = unsafe { IOPMAssertionRelease(id) };
                if ret != K_IO_RETURN_SUCCESS {
                    return Err(format!("IOPMAssertionRelease failed: {ret}"));
                }
                Ok(())
            } else {
                Ok(())
            }
        }
    }

    impl Drop for KeepAwakeAssertion {
        fn drop(&mut self) {
            if let Some(id) = self.id.take() {
                let _ = unsafe { IOPMAssertionRelease(id) };
            }
        }
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use std::ffi::c_void;
    use std::sync::mpsc;
    use std::thread::JoinHandle;

    const DESKTOP_SWITCHDESKTOP: u32 = 0x0100;
    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
    const ES_DISPLAY_REQUIRED: u32 = 0x0000_0002;
    const ES_KEEP_AWAKE: u32 = ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED;

    #[repr(C)]
    struct LASTINPUTINFO {
        cb_size: u32,
        dw_time: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn LockWorkStation() -> i32;
        fn OpenInputDesktop(dw_flags: u32, f_inherit: i32, dw_desired_access: u32) -> *mut c_void;
        fn CloseDesktop(h_desktop: *mut c_void) -> i32;
        fn SwitchDesktop(h_desktop: *mut c_void) -> i32;
        fn GetLastInputInfo(plii: *mut LASTINPUTINFO) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
        fn SetThreadExecutionState(es_flags: u32) -> u32;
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

    pub fn user_idle_seconds() -> Option<f64> {
        let mut lii = LASTINPUTINFO {
            cb_size: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dw_time: 0,
        };
        let ok = unsafe { GetLastInputInfo(&mut lii) };
        if ok == 0 {
            return None;
        }
        let elapsed_ms = unsafe { GetTickCount() }.wrapping_sub(lii.dw_time);
        Some(f64::from(elapsed_ms) / 1000.0)
    }

    /// Owns a dedicated OS thread because `SetThreadExecutionState` is strictly
    /// per-thread: asserting and clearing always happen on this same thread.
    pub struct KeepAwakeThread {
        stop_tx: Option<mpsc::Sender<()>>,
        join: Option<JoinHandle<Result<(), String>>>,
    }

    impl KeepAwakeThread {
        pub fn new() -> Self {
            Self {
                stop_tx: None,
                join: None,
            }
        }

        pub fn is_active(&self) -> bool {
            self.join.is_some()
        }

        pub fn set_active(&mut self, active: bool) -> Result<(), String> {
            if active {
                if self.join.is_some() {
                    return Ok(());
                }
                let (stop_tx, stop_rx) = mpsc::channel::<()>();
                let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);
                let handle = std::thread::Builder::new()
                    .name("imcodes-keep-awake".into())
                    .spawn(move || {
                        let prev = unsafe { SetThreadExecutionState(ES_KEEP_AWAKE) };
                        if prev == 0 {
                            let err = "SetThreadExecutionState enable failed".to_string();
                            let _ = ready_tx.send(Err(err.clone()));
                            return Err(err);
                        }
                        let _ = ready_tx.send(Ok(()));
                        let _ = stop_rx.recv();
                        let clear_prev = unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
                        if clear_prev == 0 {
                            Err("SetThreadExecutionState clear failed".into())
                        } else {
                            Ok(())
                        }
                    })
                    .map_err(|e| format!("failed to spawn keep-awake thread: {e}"))?;
                match ready_rx.recv() {
                    Ok(Ok(())) => {
                        self.stop_tx = Some(stop_tx);
                        self.join = Some(handle);
                        Ok(())
                    }
                    Ok(Err(err)) => {
                        drop(stop_tx);
                        let _ = handle.join();
                        Err(err)
                    }
                    Err(_) => {
                        drop(stop_tx);
                        let _ = handle.join();
                        Err("keep-awake thread exited before acknowledging start".into())
                    }
                }
            } else {
                self.release()
            }
        }

        fn release(&mut self) -> Result<(), String> {
            drop(self.stop_tx.take());
            if let Some(handle) = self.join.take() {
                return match handle.join() {
                    Ok(res) => res,
                    Err(_) => Err("keep-awake thread panicked".into()),
                };
            }
            Ok(())
        }
    }

    impl Drop for KeepAwakeThread {
        fn drop(&mut self) {
            let _ = self.release();
        }
    }
}
