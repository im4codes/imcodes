use super::driver::{KvmDriver, KvmHidCommand, KvmInputAction};
use super::{
    KvmError, KVM_ERROR_INVALID_REQUEST, KVM_HID_EVENT_KEY, KVM_HID_EVENT_KEY_COMBO,
    KVM_HID_EVENT_MOUSE_BUTTON, KVM_HID_EVENT_MOUSE_MOVE, KVM_HID_EVENT_MOUSE_MOVE_ABS,
    KVM_HID_EVENT_MOUSE_WHEEL, KVM_HID_EVENT_RELEASE_ALL, KVM_HID_EVENT_TYPE_TEXT,
    KVM_INPUT_STATE_CLICK, KVM_INPUT_STATE_PRESSED, KVM_INPUT_STATE_RELEASED,
    KVM_LIMIT_HID_ABS_MAX, KVM_LIMIT_HID_ABS_MIN, KVM_LIMIT_HID_MAX_COMBO_KEYS,
    KVM_LIMIT_HID_MAX_KEY_NAME_CHARS, KVM_LIMIT_HID_MAX_TYPE_TEXT_BYTES, KVM_LIMIT_HID_REL_MAX,
    KVM_LIMIT_HID_REL_MIN, KVM_LIMIT_HID_WHEEL_MAX, KVM_LIMIT_HID_WHEEL_MIN,
    KVM_MOUSE_BUTTON_BACK, KVM_MOUSE_BUTTON_EXTRA, KVM_MOUSE_BUTTON_FORWARD,
    KVM_MOUSE_BUTTON_LEFT, KVM_MOUSE_BUTTON_MIDDLE, KVM_MOUSE_BUTTON_RIGHT,
};
use futures_util::Future;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

pub struct KvmHidController {
    driver: Arc<dyn KvmDriver>,
    pressed_keys: Arc<Mutex<HashSet<String>>>,
    pressed_buttons: Arc<Mutex<HashSet<String>>>,
}

impl KvmHidController {
    pub fn new(driver: Arc<dyn KvmDriver>) -> Self {
        Self {
            driver,
            pressed_keys: Arc::new(Mutex::new(HashSet::new())),
            pressed_buttons: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    pub async fn pressed_state(&self) -> (Vec<String>, Vec<String>) {
        let keys = self.pressed_keys.lock().await.iter().cloned().collect();
        let btns = self.pressed_buttons.lock().await.iter().cloned().collect();
        (keys, btns)
    }

    pub async fn handle_message(&self, payload: &Value) -> Result<(), KvmError> {
        let event = payload
            .get("event")
            .and_then(|v| v.as_str())
            .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Missing HID event"))?;

        match event {
            KVM_HID_EVENT_MOUSE_MOVE_ABS => {
                let x = payload
                    .get("x")
                    .and_then(|v| v.as_f64())
                    .filter(|n| n.is_finite() && (0.0..=1.0).contains(n))
                    .ok_or_else(|| {
                        KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid normalized x coordinate")
                    })?;
                let y = payload
                    .get("y")
                    .and_then(|v| v.as_f64())
                    .filter(|n| n.is_finite() && (0.0..=1.0).contains(n))
                    .ok_or_else(|| {
                        KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid normalized y coordinate")
                    })?;
                self.driver
                    .send_hid(KvmHidCommand::MouseMoveAbs {
                        x: normalize_hid_coord(x),
                        y: normalize_hid_coord(y),
                    })
                    .await
            }
            KVM_HID_EVENT_MOUSE_MOVE => {
                let dx = payload
                    .get("dx")
                    .and_then(|v| v.as_i64())
                    .filter(|n| (KVM_LIMIT_HID_REL_MIN as i64..=KVM_LIMIT_HID_REL_MAX as i64).contains(n))
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid mouse dx"))?;
                let dy = payload
                    .get("dy")
                    .and_then(|v| v.as_i64())
                    .filter(|n| (KVM_LIMIT_HID_REL_MIN as i64..=KVM_LIMIT_HID_REL_MAX as i64).contains(n))
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid mouse dy"))?;
                self.driver
                    .send_hid(KvmHidCommand::MouseMoveRel {
                        dx: dx as i32,
                        dy: dy as i32,
                    })
                    .await
            }
            KVM_HID_EVENT_MOUSE_BUTTON => {
                let button = payload
                    .get("button")
                    .and_then(|v| v.as_str())
                    .and_then(normalize_mouse_button)
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid mouse button"))?;
                let action = payload
                    .get("state")
                    .and_then(|v| v.as_str())
                    .and_then(parse_input_action)
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid button state"))?;
                self.send_mouse_button(button, action).await
            }
            KVM_HID_EVENT_MOUSE_WHEEL => {
                let delta_x = payload
                    .get("deltaX")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
                    .clamp(KVM_LIMIT_HID_WHEEL_MIN as i64, KVM_LIMIT_HID_WHEEL_MAX as i64)
                    as i32;
                let delta_y = payload
                    .get("deltaY")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
                    .clamp(KVM_LIMIT_HID_WHEEL_MIN as i64, KVM_LIMIT_HID_WHEEL_MAX as i64)
                    as i32;
                self.driver
                    .send_hid(KvmHidCommand::MouseWheel { delta_x, delta_y })
                    .await
            }
            KVM_HID_EVENT_KEY => {
                let raw_key = payload
                    .get("key")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= KVM_LIMIT_HID_MAX_KEY_NAME_CHARS)
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid key"))?;
                let action = payload
                    .get("state")
                    .and_then(|v| v.as_str())
                    .and_then(parse_input_action)
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid key state"))?;
                self.send_key(&normalize_key_name(raw_key), action).await
            }
            KVM_HID_EVENT_KEY_COMBO => {
                let keys_arr = payload
                    .get("keys")
                    .and_then(|v| v.as_array())
                    .filter(|a| !a.is_empty() && a.len() <= KVM_LIMIT_HID_MAX_COMBO_KEYS)
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid key combo"))?;
                let mut normalized = Vec::with_capacity(keys_arr.len());
                for item in keys_arr {
                    let Some(s) = item
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && s.len() <= KVM_LIMIT_HID_MAX_KEY_NAME_CHARS)
                    else {
                        return Err(KvmError::new(
                            KVM_ERROR_INVALID_REQUEST,
                            "Invalid key in combo",
                        ));
                    };
                    normalized.push(normalize_key_name(s));
                }
                self.send_key_combo(&normalized).await
            }
            KVM_HID_EVENT_TYPE_TEXT => {
                let text = payload
                    .get("text")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty() && s.len() <= KVM_LIMIT_HID_MAX_TYPE_TEXT_BYTES)
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid text"))?;
                self.driver
                    .send_hid(KvmHidCommand::TypeText {
                        text: text.to_string(),
                    })
                    .await
            }
            KVM_HID_EVENT_RELEASE_ALL => self.release_all().await,
            _ => Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                "Unsupported HID event",
            )),
        }
    }

    pub async fn send_mouse_button(
        &self,
        button: &str,
        action: KvmInputAction,
    ) -> Result<(), KvmError> {
        let btn = button.to_string();
        match action {
            KvmInputAction::Pressed => {
                self.pressed_buttons.lock().await.insert(btn.clone());
                self.driver
                    .send_hid(KvmHidCommand::MouseButton {
                        button: btn,
                        action: KvmInputAction::Pressed,
                    })
                    .await
            }
            KvmInputAction::Released => {
                self.pressed_buttons.lock().await.remove(&btn);
                self.driver
                    .send_hid(KvmHidCommand::MouseButton {
                        button: btn,
                        action: KvmInputAction::Released,
                    })
                    .await
            }
            KvmInputAction::Click => {
                self.driver
                    .send_hid(KvmHidCommand::MouseButton {
                        button: btn,
                        action: KvmInputAction::Click,
                    })
                    .await
            }
        }
    }

    pub async fn send_key(&self, key: &str, action: KvmInputAction) -> Result<(), KvmError> {
        let key_str = key.to_string();
        match action {
            KvmInputAction::Pressed => {
                self.pressed_keys.lock().await.insert(key_str.clone());
                self.driver
                    .send_hid(KvmHidCommand::Key {
                        key: key_str,
                        action: KvmInputAction::Pressed,
                    })
                    .await
            }
            KvmInputAction::Released => {
                self.pressed_keys.lock().await.remove(&key_str);
                self.driver
                    .send_hid(KvmHidCommand::Key {
                        key: key_str,
                        action: KvmInputAction::Released,
                    })
                    .await
            }
            KvmInputAction::Click => {
                self.driver
                    .send_hid(KvmHidCommand::Key {
                        key: key_str,
                        action: KvmInputAction::Click,
                    })
                    .await
            }
        }
    }

    pub async fn send_key_combo(&self, keys: &[String]) -> Result<(), KvmError> {
        let mut held = Vec::with_capacity(keys.len());
        let mut first_err: Option<KvmError> = None;
        for k in keys {
            match self.send_key(k, KvmInputAction::Pressed).await {
                Ok(()) => held.push(k.clone()),
                Err(e) => {
                    first_err = Some(e);
                    break;
                }
            }
        }
        for k in held.iter().rev() {
            let _ = self.send_key(k, KvmInputAction::Released).await;
        }
        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    pub async fn release_all(&self) -> Result<(), KvmError> {
        let keys: Vec<String> = self.pressed_keys.lock().await.drain().collect();
        let buttons: Vec<String> = self.pressed_buttons.lock().await.drain().collect();
        let mut last_err: Option<KvmError> = None;
        for k in keys {
            if let Err(e) = self
                .driver
                .send_hid(KvmHidCommand::Key {
                    key: k,
                    action: KvmInputAction::Released,
                })
                .await
            {
                last_err = Some(e);
            }
        }
        for b in buttons {
            if let Err(e) = self
                .driver
                .send_hid(KvmHidCommand::MouseButton {
                    button: b,
                    action: KvmInputAction::Released,
                })
                .await
            {
                last_err = Some(e);
            }
        }
        match last_err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    pub async fn execute_ocu_action<F, Fut>(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        frame_dims: Option<(u32, u32)>,
        fetch_dims: F,
    ) -> Result<(), KvmError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Option<(u32, u32)>>,
    {
        match tool {
            "move" => {
                let (x, y) = resolve_ocu_abs_coords(args, frame_dims, fetch_dims).await?;
                self.driver
                    .send_hid(KvmHidCommand::MouseMoveAbs { x, y })
                    .await
            }
            "click" => {
                if has_ocu_coords(args) {
                    let (x, y) = resolve_ocu_abs_coords(args, frame_dims, fetch_dims).await?;
                    self.driver
                        .send_hid(KvmHidCommand::MouseMoveAbs { x, y })
                        .await?;
                }
                let btn = args
                    .get("button")
                    .or_else(|| args.get("mouse_button"))
                    .and_then(|v| v.as_str())
                    .and_then(normalize_mouse_button)
                    .unwrap_or(KVM_MOUSE_BUTTON_LEFT);
                let clicks = args
                    .get("clicks")
                    .or_else(|| args.get("click_count"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1)
                    .clamp(1, 3);
                for _ in 0..clicks {
                    self.send_mouse_button(btn, KvmInputAction::Click).await?;
                }
                Ok(())
            }
            "perform_secondary_action" | "right_click" => {
                if has_ocu_coords(args) {
                    let (x, y) = resolve_ocu_abs_coords(args, frame_dims, fetch_dims).await?;
                    self.driver
                        .send_hid(KvmHidCommand::MouseMoveAbs { x, y })
                        .await?;
                }
                self.send_mouse_button(KVM_MOUSE_BUTTON_RIGHT, KvmInputAction::Click)
                    .await
            }
            "double_click" => {
                if has_ocu_coords(args) {
                    let (x, y) = resolve_ocu_abs_coords(args, frame_dims, fetch_dims).await?;
                    self.driver
                        .send_hid(KvmHidCommand::MouseMoveAbs { x, y })
                        .await?;
                }
                self.send_mouse_button(KVM_MOUSE_BUTTON_LEFT, KvmInputAction::Click)
                    .await?;
                self.send_mouse_button(KVM_MOUSE_BUTTON_LEFT, KvmInputAction::Click)
                    .await
            }
            "triple_click" => {
                if has_ocu_coords(args) {
                    let (x, y) = resolve_ocu_abs_coords(args, frame_dims, fetch_dims).await?;
                    self.driver
                        .send_hid(KvmHidCommand::MouseMoveAbs { x, y })
                        .await?;
                }
                for _ in 0..3 {
                    self.send_mouse_button(KVM_MOUSE_BUTTON_LEFT, KvmInputAction::Click)
                        .await?;
                }
                Ok(())
            }
            "middle_click" => {
                if has_ocu_coords(args) {
                    let (x, y) = resolve_ocu_abs_coords(args, frame_dims, fetch_dims).await?;
                    self.driver
                        .send_hid(KvmHidCommand::MouseMoveAbs { x, y })
                        .await?;
                }
                self.send_mouse_button(KVM_MOUSE_BUTTON_MIDDLE, KvmInputAction::Click)
                    .await
            }
            "mouse_down" => {
                if has_ocu_coords(args) {
                    let (x, y) = resolve_ocu_abs_coords(args, frame_dims, fetch_dims).await?;
                    self.driver
                        .send_hid(KvmHidCommand::MouseMoveAbs { x, y })
                        .await?;
                }
                let btn = args
                    .get("button")
                    .or_else(|| args.get("mouse_button"))
                    .and_then(|v| v.as_str())
                    .and_then(normalize_mouse_button)
                    .unwrap_or(KVM_MOUSE_BUTTON_LEFT);
                self.send_mouse_button(btn, KvmInputAction::Pressed).await
            }
            "mouse_up" => {
                if has_ocu_coords(args) {
                    let (x, y) = resolve_ocu_abs_coords(args, frame_dims, fetch_dims).await?;
                    self.driver
                        .send_hid(KvmHidCommand::MouseMoveAbs { x, y })
                        .await?;
                }
                let btn = args
                    .get("button")
                    .or_else(|| args.get("mouse_button"))
                    .and_then(|v| v.as_str())
                    .and_then(normalize_mouse_button)
                    .unwrap_or(KVM_MOUSE_BUTTON_LEFT);
                self.send_mouse_button(btn, KvmInputAction::Released).await
            }
            "drag" => {
                let (sx, sy, ex, ey) = resolve_ocu_drag_coords(args, frame_dims, fetch_dims).await?;
                let btn = args
                    .get("button")
                    .or_else(|| args.get("mouse_button"))
                    .and_then(|v| v.as_str())
                    .and_then(normalize_mouse_button)
                    .unwrap_or(KVM_MOUSE_BUTTON_LEFT);
                self.driver
                    .send_hid(KvmHidCommand::MouseMoveAbs { x: sx, y: sy })
                    .await?;
                self.send_mouse_button(btn, KvmInputAction::Pressed).await?;
                let move_res = self
                    .driver
                    .send_hid(KvmHidCommand::MouseMoveAbs { x: ex, y: ey })
                    .await;
                let rel_res = self.send_mouse_button(btn, KvmInputAction::Released).await;
                move_res?;
                rel_res
            }
            "scroll" => {
                if has_ocu_coords(args) {
                    let (x, y) = resolve_ocu_abs_coords(args, frame_dims, fetch_dims).await?;
                    self.driver
                        .send_hid(KvmHidCommand::MouseMoveAbs { x, y })
                        .await?;
                }
                let (delta_x, delta_y) = resolve_ocu_scroll_deltas(args);
                self.driver
                    .send_hid(KvmHidCommand::MouseWheel { delta_x, delta_y })
                    .await
            }
            "type" | "type_text" | "set_value" => {
                let text = args
                    .get("text")
                    .or_else(|| args.get("value"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty() && s.len() <= KVM_LIMIT_HID_MAX_TYPE_TEXT_BYTES)
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid text"))?;
                self.driver
                    .send_hid(KvmHidCommand::TypeText {
                        text: text.to_string(),
                    })
                    .await
            }
            "key" | "press_key" => {
                if let Some(arr) = args.get("keys").and_then(|v| v.as_array()) {
                    let keys: Vec<String> = arr
                        .iter()
                        .filter_map(|v| v.as_str().map(str::trim))
                        .filter(|s| !s.is_empty())
                        .map(normalize_key_name)
                        .collect();
                    if keys.is_empty() || keys.len() > KVM_LIMIT_HID_MAX_COMBO_KEYS {
                        return Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid keys array"));
                    }
                    return self.send_key_combo(&keys).await;
                }
                let raw_key = args
                    .get("key")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Missing key"))?;
                if raw_key.contains('+') && raw_key.len() > 1 {
                    let parts: Vec<String> = raw_key
                        .split('+')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(normalize_key_name)
                        .collect();
                    if parts.is_empty() || parts.len() > KVM_LIMIT_HID_MAX_COMBO_KEYS {
                        return Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid key combo"));
                    }
                    return self.send_key_combo(&parts).await;
                }
                self.send_key(&normalize_key_name(raw_key), KvmInputAction::Click)
                    .await
            }
            "hold_key" => {
                let raw_key = args
                    .get("key")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= KVM_LIMIT_HID_MAX_KEY_NAME_CHARS)
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Missing key"))?;
                let key = normalize_key_name(raw_key);
                if let Some(dur_ms) = args.get("duration_ms").or_else(|| args.get("durationMs")).and_then(|v| v.as_u64()) {
                    let bounded = dur_ms.clamp(10, 10_000);
                    self.send_key(&key, KvmInputAction::Pressed).await?;
                    tokio::time::sleep(Duration::from_millis(bounded)).await;
                    return self.send_key(&key, KvmInputAction::Released).await;
                }
                let state = args
                    .get("state")
                    .and_then(|v| v.as_str())
                    .unwrap_or(KVM_INPUT_STATE_PRESSED);
                let action = parse_input_action(state).unwrap_or(KvmInputAction::Pressed);
                self.send_key(&key, action).await
            }
            _ => Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                format!("Unsupported KVM OCU action: {tool}"),
            )),
        }
    }
}

pub fn normalize_hid_coord(coord: f64) -> i32 {
    if !coord.is_finite() {
        return 0;
    }
    let clamped = coord.clamp(0.0, 1.0);
    let scaled = ((clamped - 0.5) * 65_536.0).round() as i32;
    scaled.clamp(KVM_LIMIT_HID_ABS_MIN, KVM_LIMIT_HID_ABS_MAX)
}

fn parse_input_action(raw: &str) -> Option<KvmInputAction> {
    match raw.trim().to_ascii_lowercase().as_str() {
        KVM_INPUT_STATE_PRESSED | "down" | "press" => Some(KvmInputAction::Pressed),
        KVM_INPUT_STATE_RELEASED | "up" | "release" => Some(KvmInputAction::Released),
        KVM_INPUT_STATE_CLICK => Some(KvmInputAction::Click),
        _ => None,
    }
}

pub fn normalize_mouse_button(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        KVM_MOUSE_BUTTON_LEFT | "primary" => Some(KVM_MOUSE_BUTTON_LEFT),
        KVM_MOUSE_BUTTON_RIGHT | "secondary" => Some(KVM_MOUSE_BUTTON_RIGHT),
        KVM_MOUSE_BUTTON_MIDDLE => Some(KVM_MOUSE_BUTTON_MIDDLE),
        KVM_MOUSE_BUTTON_BACK | "up" => Some(KVM_MOUSE_BUTTON_BACK),
        KVM_MOUSE_BUTTON_FORWARD | "down" => Some(KVM_MOUSE_BUTTON_FORWARD),
        KVM_MOUSE_BUTTON_EXTRA => Some(KVM_MOUSE_BUTTON_EXTRA),
        _ => None,
    }
}

pub fn normalize_key_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() == 1 {
        let ch = trimmed.chars().next().unwrap();
        if ch.is_ascii_lowercase() {
            return format!("Key{}", ch.to_ascii_uppercase());
        }
        if ch.is_ascii_uppercase() {
            return format!("Key{ch}");
        }
        if ch.is_ascii_digit() {
            return format!("Digit{ch}");
        }
        if ch == ' ' {
            return "Space".to_string();
        }
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "return" | "enter" => "Enter".to_string(),
        "esc" | "escape" => "Escape".to_string(),
        "tab" => "Tab".to_string(),
        "backspace" => "Backspace".to_string(),
        "del" | "delete" => "Delete".to_string(),
        "ins" | "insert" => "Insert".to_string(),
        "home" => "Home".to_string(),
        "end" => "End".to_string(),
        "pageup" | "page_up" | "pgup" => "PageUp".to_string(),
        "pagedown" | "page_down" | "pgdn" => "PageDown".to_string(),
        "up" | "arrowup" => "ArrowUp".to_string(),
        "down" | "arrowdown" => "ArrowDown".to_string(),
        "left" | "arrowleft" => "ArrowLeft".to_string(),
        "right" | "arrowright" => "ArrowRight".to_string(),
        "space" | "spacebar" => "Space".to_string(),
        "ctrl" | "control" | "controlleft" | "lctrl" | "control_l" => "ControlLeft".to_string(),
        "controlright" | "rctrl" | "control_r" => "ControlRight".to_string(),
        "shift" | "shiftleft" | "lshift" | "shift_l" => "ShiftLeft".to_string(),
        "shiftright" | "rshift" | "shift_r" => "ShiftRight".to_string(),
        "alt" | "altleft" | "lalt" | "alt_l" => "AltLeft".to_string(),
        "altright" | "ralt" | "alt_r" => "AltRight".to_string(),
        "meta" | "metaleft" | "super" | "super_l" | "win" | "cmd" | "command" => {
            "MetaLeft".to_string()
        }
        "metaright" | "super_r" => "MetaRight".to_string(),
        "capslock" | "caps_lock" => "CapsLock".to_string(),
        "numlock" | "num_lock" => "NumLock".to_string(),
        "scrolllock" | "scroll_lock" => "ScrollLock".to_string(),
        "printscreen" | "print" | "sysrq" => "PrintScreen".to_string(),
        "pause" => "Pause".to_string(),
        "f1" => "F1".to_string(),
        "f2" => "F2".to_string(),
        "f3" => "F3".to_string(),
        "f4" => "F4".to_string(),
        "f5" => "F5".to_string(),
        "f6" => "F6".to_string(),
        "f7" => "F7".to_string(),
        "f8" => "F8".to_string(),
        "f9" => "F9".to_string(),
        "f10" => "F10".to_string(),
        "f11" => "F11".to_string(),
        "f12" => "F12".to_string(),
        _ => trimmed.to_string(),
    }
}

fn has_ocu_coords(args: &Map<String, Value>) -> bool {
    (args.contains_key("x") && args.contains_key("y")) || args.contains_key("coordinate")
}

fn extract_xy_pair(args: &Map<String, Value>, x_key: &str, y_key: &str) -> Option<(f64, f64)> {
    if let (Some(x), Some(y)) = (
        args.get(x_key).and_then(|v| v.as_f64()),
        args.get(y_key).and_then(|v| v.as_f64()),
    ) {
        if x.is_finite() && y.is_finite() {
            return Some((x, y));
        }
    }
    None
}

async fn resolve_ocu_pair_to_abs<F, Fut>(
    raw_x: f64,
    raw_y: f64,
    explicit_normalized: Option<bool>,
    frame_dims: Option<(u32, u32)>,
    fetch_dims: F,
) -> Result<(i32, i32), KvmError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Option<(u32, u32)>>,
{
    let is_normalized = match explicit_normalized {
        Some(b) => b,
        None => (0.0..=1.0).contains(&raw_x) && (0.0..=1.0).contains(&raw_y),
    };
    if is_normalized {
        if !(0.0..=1.0).contains(&raw_x) || !(0.0..=1.0).contains(&raw_y) {
            return Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                "Normalized coordinates must be within 0..1",
            ));
        }
        return Ok((normalize_hid_coord(raw_x), normalize_hid_coord(raw_y)));
    }
    if raw_x < 0.0 || raw_y < 0.0 {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_REQUEST,
            "Pixel coordinates must be non-negative",
        ));
    }
    let dims = match frame_dims {
        Some(d) => Some(d),
        None => fetch_dims().await,
    };
    let (w, h) = dims.unwrap_or((1920, 1080));
    let nx = (raw_x / (w.max(1) as f64)).clamp(0.0, 1.0);
    let ny = (raw_y / (h.max(1) as f64)).clamp(0.0, 1.0);
    Ok((normalize_hid_coord(nx), normalize_hid_coord(ny)))
}

async fn resolve_ocu_abs_coords<F, Fut>(
    args: &Map<String, Value>,
    frame_dims: Option<(u32, u32)>,
    fetch_dims: F,
) -> Result<(i32, i32), KvmError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Option<(u32, u32)>>,
{
    let explicit_norm = args.get("normalized").and_then(|v| v.as_bool());
    let pair = extract_xy_pair(args, "x", "y").or_else(|| {
        let arr = args.get("coordinate")?.as_array()?;
        if arr.len() != 2 {
            return None;
        }
        let x = arr[0].as_f64()?;
        let y = arr[1].as_f64()?;
        (x.is_finite() && y.is_finite()).then_some((x, y))
    });
    let Some((raw_x, raw_y)) = pair else {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_REQUEST,
            "Missing x/y coordinates",
        ));
    };
    resolve_ocu_pair_to_abs(raw_x, raw_y, explicit_norm, frame_dims, fetch_dims).await
}

async fn resolve_ocu_drag_coords<F, Fut>(
    args: &Map<String, Value>,
    frame_dims: Option<(u32, u32)>,
    fetch_dims: F,
) -> Result<(i32, i32, i32, i32), KvmError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Option<(u32, u32)>>,
{
    let explicit_norm = args.get("normalized").and_then(|v| v.as_bool());
    let start = extract_xy_pair(args, "from_x", "from_y")
        .or_else(|| extract_xy_pair(args, "startX", "startY"))
        .or_else(|| extract_xy_pair(args, "x", "y"))
        .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Missing drag start coordinates"))?;
    let end = extract_xy_pair(args, "to_x", "to_y")
        .or_else(|| extract_xy_pair(args, "endX", "endY"))
        .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Missing drag end coordinates"))?;

    let dims = if explicit_norm == Some(false)
        || start.0 > 1.0
        || start.1 > 1.0
        || end.0 > 1.0
        || end.1 > 1.0
    {
        match frame_dims {
            Some(d) => Some(d),
            None => fetch_dims().await,
        }
    } else {
        frame_dims
    };
    let (sx, sy) = resolve_ocu_pair_to_abs(start.0, start.1, explicit_norm, dims, || async { dims }).await?;
    let (ex, ey) = resolve_ocu_pair_to_abs(end.0, end.1, explicit_norm, dims, || async { dims }).await?;
    Ok((sx, sy, ex, ey))
}

fn resolve_ocu_scroll_deltas(args: &Map<String, Value>) -> (i32, i32) {
    let mut dx = args
        .get("delta_x")
        .or_else(|| args.get("deltaX"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let mut dy = args
        .get("delta_y")
        .or_else(|| args.get("deltaY"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    if dx == 0 && dy == 0 {
        let amt = args
            .get("amount")
            .and_then(|v| v.as_i64())
            .unwrap_or(3)
            .clamp(1, 30);
        match args
            .get("direction")
            .and_then(|v| v.as_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("up") => dy = amt,
            Some("down") => dy = -amt,
            Some("left") => dx = -amt,
            Some("right") => dx = amt,
            _ => dy = -amt,
        }
    }
    (
        dx.clamp(KVM_LIMIT_HID_WHEEL_MIN as i64, KVM_LIMIT_HID_WHEEL_MAX as i64) as i32,
        dy.clamp(KVM_LIMIT_HID_WHEEL_MIN as i64, KVM_LIMIT_HID_WHEEL_MAX as i64) as i32,
    )
}
