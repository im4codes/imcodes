use crate::config::now_epoch_ms;
use crate::enrollment::atomic_write_json;
use crate::port_forward::{PortForwardCandidate, PortForwardRole, PortForwardTransport, FRAME_AUTH_TAG_BYTES};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64URL;
use base64::Engine;
use ed25519_dalek::pkcs8::{DecodePrivateKey, DecodePublicKey, EncodePrivateKey, EncodePublicKey};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

type HmacSha256 = Hmac<Sha256>;

pub const PORT_FORWARD_STRICT_TRUST_ENV: &str = "IMCODES_PORT_FORWARD_STRICT_TRUST";
pub const PORT_FORWARD_IDENTITY_BASENAME: &str = "port-forward-identity.json";
pub const PORT_FORWARD_TRUSTED_PEERS_BASENAME: &str = "port-forward-trusted-peers.json";

/// RFC 8410 ASN.1 SPKI prefix for X25519 (12 bytes: OID 1.3.101.110).
const X25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00,
];

/// RFC 8410 ASN.1 SPKI prefix for Ed25519 (12 bytes: OID 1.3.101.112).
const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

#[derive(Clone)]
pub struct EndpointIdentityKeyPair {
    pub public_key_b64: String,
    pub signing_key: SigningKey,
}

impl std::fmt::Debug for EndpointIdentityKeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EndpointIdentityKeyPair")
            .field("public_key_b64", &self.public_key_b64)
            .finish_non_exhaustive()
    }
}

pub struct EphemeralEcdhKeyPair {
    pub secret: X25519StaticSecret,
    pub public_key_b64: String,
}

#[derive(Debug, Clone)]
pub struct E2eTransportKeys {
    pub confirm_l2t_key: [u8; 32],
    pub confirm_t2l_key: [u8; 32],
    pub listen_to_target_key: [u8; 32],
    pub target_to_listen_key: [u8; 32],
}

#[derive(Debug, Clone)]
pub struct E2eIdentityContext {
    pub tunnel_id: String,
    pub listen_server_id: String,
    pub target_server_id: String,
    pub listen_public_key: String,
    pub target_public_key: String,
    pub listen_identity_public_key: String,
    pub target_identity_public_key: String,
    pub transport_mode: PortForwardTransport,
}

pub struct TranscriptParams<'a> {
    pub tunnel_id: &'a str,
    pub role: PortForwardRole,
    pub self_server_id: &'a str,
    pub peer_server_id: &'a str,
    pub capability: &'a str,
    pub ecdh_public_key: &'a str,
    pub candidates: &'a [PortForwardCandidate],
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdentityDiskFile {
    #[serde(default)]
    algorithm: Option<String>,
    public_key_b64: String,
    private_key_pkcs8_b64: String,
}

pub fn is_port_forward_strict_trust_enabled() -> bool {
    match std::env::var(PORT_FORWARD_STRICT_TRUST_ENV) {
        Ok(val) => {
            let trimmed = val.trim().to_ascii_lowercase();
            trimmed == "1" || trimmed == "true"
        }
        Err(_) => false,
    }
}

pub fn generate_endpoint_identity_keypair() -> EndpointIdentityKeyPair {
    let signing_key = SigningKey::generate(&mut OsRng);
    let spki = signing_key
        .verifying_key()
        .to_public_key_der()
        .expect("ed25519 spki encode");
    EndpointIdentityKeyPair {
        public_key_b64: B64URL.encode(spki.as_bytes()),
        signing_key,
    }
}

#[cfg(test)]
pub fn identity_from_seed(seed: [u8; 32]) -> EndpointIdentityKeyPair {
    let signing_key = SigningKey::from_bytes(&seed);
    let spki = signing_key
        .verifying_key()
        .to_public_key_der()
        .expect("ed25519 spki encode");
    EndpointIdentityKeyPair {
        public_key_b64: B64URL.encode(spki.as_bytes()),
        signing_key,
    }
}

pub fn load_or_create_port_forward_identity(path: &Path) -> EndpointIdentityKeyPair {
    if let Ok(raw) = fs::read_to_string(path) {
        if let Ok(parsed) = serde_json::from_str::<IdentityDiskFile>(&raw) {
            if let Ok(pkcs8_bytes) = B64URL.decode(parsed.private_key_pkcs8_b64.trim()) {
                if let Ok(signing_key) = SigningKey::from_pkcs8_der(&pkcs8_bytes) {
                    if let Ok(spki) = signing_key.verifying_key().to_public_key_der() {
                        let derived_pub = B64URL.encode(spki.as_bytes());
                        if derived_pub == parsed.public_key_b64.trim() {
                            return EndpointIdentityKeyPair {
                                public_key_b64: derived_pub,
                                signing_key,
                            };
                        }
                    }
                }
            }
        }
    }

    let kp = generate_endpoint_identity_keypair();
    if let Ok(pkcs8) = kp.signing_key.to_pkcs8_der() {
        let doc = IdentityDiskFile {
            algorithm: Some("Ed25519".to_string()),
            public_key_b64: kp.public_key_b64.clone(),
            private_key_pkcs8_b64: B64URL.encode(pkcs8.as_bytes()),
        };
        let _ = atomic_write_json(path, &doc);
    }
    kp
}

pub fn validate_ed25519_spki_public_key(public_key_b64: &str) -> bool {
    let trimmed = public_key_b64.trim();
    if !(32..=128).contains(&trimmed.len())
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return false;
    }
    let Ok(der) = B64URL.decode(trimmed) else {
        return false;
    };
    if der.len() == 44 && der[..12] == ED25519_SPKI_PREFIX {
        let key_bytes: [u8; 32] = match der[12..44].try_into() {
            Ok(b) => b,
            Err(_) => return false,
        };
        return VerifyingKey::from_bytes(&key_bytes).is_ok();
    }
    VerifyingKey::from_public_key_der(&der).is_ok()
}

pub fn compute_port_forward_identity_fingerprint(public_key_b64: &str) -> Result<String, &'static str> {
    let der = B64URL
        .decode(public_key_b64.trim())
        .map_err(|_| "invalid_ed25519_public_key")?;
    let mut hasher = Sha256::new();
    hasher.update(&der);
    Ok(format!("sha256:{}", hex::encode(hasher.finalize())))
}

pub fn is_valid_peer_server_id(peer_server_id: &str) -> Option<String> {
    let trimmed = peer_server_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.bytes().any(|b| b.is_ascii_whitespace() || b == 0)
    {
        return None;
    }
    Some(trimmed.to_string())
}

#[derive(Debug, Clone)]
pub enum TrustedPeerLookup {
    Pinned(String),
    Absent,
    Missing(Map<String, Value>),
    Error(String),
}

fn extract_trusted_peer_entry_key(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => {
            let trimmed = s.trim();
            validate_ed25519_spki_public_key(trimmed).then(|| trimmed.to_string())
        }
        Value::Object(obj) => {
            let candidate = obj.get("publicKeyB64")?.as_str()?.trim();
            validate_ed25519_spki_public_key(candidate).then(|| candidate.to_string())
        }
        _ => None,
    }
}

pub fn read_trusted_peer_lookup_strict(path: &Path, peer_server_id: &str) -> TrustedPeerLookup {
    let Some(normalized_id) = is_valid_peer_server_id(peer_server_id) else {
        return TrustedPeerLookup::Error("invalid_peer_server_id".to_string());
    };
    let raw_text = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return TrustedPeerLookup::Absent,
        Err(err) => {
            return TrustedPeerLookup::Error(format!("trust_store_unreadable:{}", err.kind()));
        }
    };
    let parsed: Value = match serde_json::from_str(&raw_text) {
        Ok(v) => v,
        Err(_) => return TrustedPeerLookup::Error("trust_store_corrupt_json".to_string()),
    };
    let Some(store) = parsed.as_object() else {
        return TrustedPeerLookup::Error("trust_store_invalid_shape".to_string());
    };
    let matching: Vec<(&String, &Value)> = store
        .iter()
        .filter(|(k, _)| k.trim() == normalized_id)
        .collect();
    if matching.is_empty() {
        return TrustedPeerLookup::Missing(store.clone());
    }
    let mut keys = HashSet::new();
    for (_, entry) in matching {
        let Some(pub_key) = extract_trusted_peer_entry_key(entry) else {
            return TrustedPeerLookup::Error(format!(
                "trust_store_corrupt_entry:{normalized_id}"
            ));
        };
        keys.insert(pub_key);
    }
    if keys.len() > 1 {
        return TrustedPeerLookup::Error(format!(
            "trust_store_conflicting_entries:{normalized_id}"
        ));
    }
    TrustedPeerLookup::Pinned(keys.into_iter().next().unwrap())
}

pub fn pin_trusted_peer_if_missing(
    path: &Path,
    peer_server_id: &str,
    public_key_b64: &str,
) -> Result<(bool, String), (String, bool)> {
    let normalized_id = is_valid_peer_server_id(peer_server_id)
        .ok_or_else(|| ("invalid_peer_server_id".to_string(), false))?;
    let normalized_key = public_key_b64.trim().to_string();
    if !validate_ed25519_spki_public_key(&normalized_key) {
        return Err(("invalid_ed25519_public_key".to_string(), false));
    }

    let mut store = match read_trusted_peer_lookup_strict(path, &normalized_id) {
        TrustedPeerLookup::Error(reason) => return Err((reason, false)),
        TrustedPeerLookup::Pinned(existing) => {
            if existing == normalized_key {
                return Ok((false, existing));
            }
            return Err(("peer_already_pinned_mismatch".to_string(), false));
        }
        TrustedPeerLookup::Missing(s) => s,
        TrustedPeerLookup::Absent => Map::new(),
    };

    let fingerprint = compute_port_forward_identity_fingerprint(&normalized_key)
        .map_err(|e| (e.to_string(), false))?;
    store.insert(
        normalized_id,
        json!({
            "algorithm": "Ed25519",
            "publicKeyB64": normalized_key,
            "fingerprint": fingerprint,
            "updatedAt": now_epoch_ms(),
        }),
    );
    atomic_write_json(path, &Value::Object(store))
        .map_err(|e| (format!("trust_store_write_failed:{e}"), true))?;
    Ok((true, normalized_key))
}

fn load_raw_trusted_peers_object(path: &Path) -> Map<String, Value> {
    if let Ok(raw) = fs::read_to_string(path) {
        if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw) {
            return obj;
        }
    }
    Map::new()
}

pub fn upsert_trusted_peer_public_key(
    path: &Path,
    peer_server_id: &str,
    public_key_b64: &str,
) -> Result<(String, String, String, bool), String> {
    let normalized_id = is_valid_peer_server_id(peer_server_id).ok_or("invalid_peer_server_id")?;
    let normalized_key = public_key_b64.trim().to_string();
    if !validate_ed25519_spki_public_key(&normalized_key) {
        return Err("invalid_ed25519_public_key".to_string());
    }
    let mut store = load_raw_trusted_peers_object(path);
    let created = !store.contains_key(&normalized_id);
    let fingerprint =
        compute_port_forward_identity_fingerprint(&normalized_key).map_err(|s| s.to_string())?;
    store.insert(
        normalized_id.clone(),
        json!({
            "algorithm": "Ed25519",
            "publicKeyB64": normalized_key,
            "fingerprint": fingerprint,
            "updatedAt": now_epoch_ms(),
        }),
    );
    atomic_write_json(path, &Value::Object(store))?;
    Ok((normalized_id, normalized_key, fingerprint, created))
}

pub fn remove_trusted_peer_public_key(path: &Path, peer_server_id: &str) -> Result<bool, String> {
    let trimmed = peer_server_id.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    let mut store = load_raw_trusted_peers_object(path);
    if store.remove(trimmed).is_none() {
        return Ok(false);
    }
    atomic_write_json(path, &Value::Object(store))?;
    Ok(true)
}

pub fn list_trusted_peer_public_keys(path: &Path) -> Vec<(String, String, String)> {
    let store = load_raw_trusted_peers_object(path);
    let mut sorted: BTreeMap<String, String> = BTreeMap::new();
    for (k, v) in store {
        let id = k.trim().to_string();
        if id.is_empty() {
            continue;
        }
        if let Some(pub_k) = extract_trusted_peer_entry_key(&v) {
            sorted.insert(id, pub_k);
        }
    }
    sorted
        .into_iter()
        .filter_map(|(id, pub_k)| {
            let fp = compute_port_forward_identity_fingerprint(&pub_k).ok()?;
            Some((id, pub_k, fp))
        })
        .collect()
}

pub fn canonical_port_forward_transcript(params: &TranscriptParams<'_>) -> String {
    let candidates_canonical: Vec<String> = params
        .candidates
        .iter()
        .map(|c| format!("{}:{}:{}:{}", c.transport, c.kind, c.host, c.port))
        .collect();
    [
        "imcodes-pf-transcript-v1",
        params.tunnel_id,
        params.role.as_str(),
        params.self_server_id,
        params.peer_server_id,
        params.capability,
        params.ecdh_public_key,
        &candidates_canonical.join(","),
    ]
    .join("\0")
}

pub fn sign_port_forward_transcript(signing_key: &SigningKey, params: &TranscriptParams<'_>) -> String {
    let payload = canonical_port_forward_transcript(params);
    let sig: Signature = signing_key.sign(payload.as_bytes());
    B64URL.encode(sig.to_bytes())
}

pub fn verify_port_forward_transcript(
    trusted_public_key_b64: &str,
    params: &TranscriptParams<'_>,
    signature_b64: &str,
) -> bool {
    let Ok(der) = B64URL.decode(trusted_public_key_b64.trim()) else {
        return false;
    };
    let verifying_key = if der.len() == 44 && der[..12] == ED25519_SPKI_PREFIX {
        let Ok(raw) = <[u8; 32]>::try_from(&der[12..44]) else {
            return false;
        };
        match VerifyingKey::from_bytes(&raw) {
            Ok(k) => k,
            Err(_) => return false,
        }
    } else {
        match VerifyingKey::from_public_key_der(&der) {
            Ok(k) => k,
            Err(_) => return false,
        }
    };
    let Ok(sig_bytes) = B64URL.decode(signature_b64.trim()) else {
        return false;
    };
    let Ok(sig_arr) = <[u8; 64]>::try_from(sig_bytes.as_slice()) else {
        return false;
    };
    let sig = Signature::from_bytes(&sig_arr);
    let payload = canonical_port_forward_transcript(params);
    verifying_key.verify(payload.as_bytes(), &sig).is_ok()
}

pub fn derive_admission_mac_key(capability: &str, tunnel_id: &str) -> Result<[u8; 32], &'static str> {
    let secret = B64URL.decode(capability).map_err(|_| "invalid_capability")?;
    if secret.len() != 32 {
        return Err("invalid_capability");
    }
    let hk = Hkdf::<Sha256>::new(Some(tunnel_id.as_bytes()), &secret);
    let mut okm = [0u8; 32];
    hk.expand(b"imcodes-pf-v2:admission", &mut okm)
        .map_err(|_| "hkdf_expand_failed")?;
    Ok(okm)
}

pub fn encode_x25519_spki(pub_key: &X25519PublicKey) -> String {
    let mut der = Vec::with_capacity(44);
    der.extend_from_slice(&X25519_SPKI_PREFIX);
    der.extend_from_slice(pub_key.as_bytes());
    B64URL.encode(&der)
}

pub fn decode_x25519_spki(public_key_b64: &str) -> Result<X25519PublicKey, &'static str> {
    let der = B64URL
        .decode(public_key_b64.trim())
        .map_err(|_| "invalid_peer_public_key")?;
    if der.len() != 44 || der[..12] != X25519_SPKI_PREFIX {
        return Err("invalid_peer_key_type");
    }
    let raw: [u8; 32] = der[12..44]
        .try_into()
        .map_err(|_| "invalid_peer_key_type")?;
    Ok(X25519PublicKey::from(raw))
}

pub fn generate_ephemeral_ecdh_keypair() -> EphemeralEcdhKeyPair {
    let secret = X25519StaticSecret::random_from_rng(OsRng);
    let pub_key = X25519PublicKey::from(&secret);
    EphemeralEcdhKeyPair {
        public_key_b64: encode_x25519_spki(&pub_key),
        secret,
    }
}

pub fn compute_ecdh_shared_secret(
    secret: &X25519StaticSecret,
    peer_public_key_b64: &str,
) -> Result<[u8; 32], &'static str> {
    let peer_pub = decode_x25519_spki(peer_public_key_b64)?;
    let shared = secret.diffie_hellman(&peer_pub);
    let bytes = *shared.as_bytes();
    if bytes.iter().all(|&b| b == 0) {
        return Err("invalid_ecdh_shared_secret");
    }
    Ok(bytes)
}

pub fn hmac_sha256_b64url(key: &[u8], text: &str) -> String {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("hmac accepts any key len");
    mac.update(text.as_bytes());
    B64URL.encode(mac.finalize().into_bytes())
}

pub fn constant_time_str_eq(expected: &str, actual: &str) -> bool {
    let a = expected.as_bytes();
    let b = actual.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn constant_time_bytes_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn compute_ephemeral_key_proof(
    admission_mac_key: &[u8; 32],
    tunnel_id: &str,
    role: PortForwardRole,
    self_server_id: &str,
    peer_server_id: &str,
    public_key: &str,
) -> String {
    let msg = format!(
        "pf-e2e-pub:{tunnel_id}:{}:{self_server_id}:{peer_server_id}:{public_key}",
        role.as_str()
    );
    hmac_sha256_b64url(admission_mac_key, &msg)
}

pub fn verify_ephemeral_key_proof(
    admission_mac_key: &[u8; 32],
    tunnel_id: &str,
    role: PortForwardRole,
    self_server_id: &str,
    peer_server_id: &str,
    public_key: &str,
    actual_proof: &str,
) -> bool {
    let expected = compute_ephemeral_key_proof(
        admission_mac_key,
        tunnel_id,
        role,
        self_server_id,
        peer_server_id,
        public_key,
    );
    constant_time_str_eq(&expected, actual_proof)
}

pub fn derive_e2e_transport_keys(
    ecdh_secret: &[u8; 32],
    capability: &str,
    ctx: &E2eIdentityContext,
    session_salt: &str,
) -> Result<E2eTransportKeys, &'static str> {
    let cap_bytes = B64URL.decode(capability).map_err(|_| "invalid_capability")?;
    if cap_bytes.len() != 32 {
        return Err("invalid_capability");
    }
    let transcript = [
        ctx.tunnel_id.as_str(),
        ctx.listen_server_id.as_str(),
        ctx.target_server_id.as_str(),
        ctx.listen_identity_public_key.as_str(),
        ctx.target_identity_public_key.as_str(),
        ctx.listen_public_key.as_str(),
        ctx.target_public_key.as_str(),
        session_salt,
    ]
    .join("\0");

    let mut salt_hasher = Sha256::new();
    salt_hasher.update(&cap_bytes);
    salt_hasher.update(transcript.as_bytes());
    let salt = salt_hasher.finalize();

    let base_info = format!(
        "imcodes-pf-e2e-v2:{}:{}:{}:{}",
        ctx.transport_mode.as_str(),
        ctx.tunnel_id,
        ctx.listen_server_id,
        ctx.target_server_id
    );
    let hk = Hkdf::<Sha256>::new(Some(&salt), ecdh_secret);
    let mut confirm_l2t_key = [0u8; 32];
    let mut confirm_t2l_key = [0u8; 32];
    let mut listen_to_target_key = [0u8; 32];
    let mut target_to_listen_key = [0u8; 32];
    hk.expand(format!("{base_info}:confirm-l2t").as_bytes(), &mut confirm_l2t_key)
        .map_err(|_| "hkdf_failed")?;
    hk.expand(format!("{base_info}:confirm-t2l").as_bytes(), &mut confirm_t2l_key)
        .map_err(|_| "hkdf_failed")?;
    hk.expand(format!("{base_info}:data-l2t").as_bytes(), &mut listen_to_target_key)
        .map_err(|_| "hkdf_failed")?;
    hk.expand(format!("{base_info}:data-t2l").as_bytes(), &mut target_to_listen_key)
        .map_err(|_| "hkdf_failed")?;

    Ok(E2eTransportKeys {
        confirm_l2t_key,
        confirm_t2l_key,
        listen_to_target_key,
        target_to_listen_key,
    })
}

pub fn mix_tcp_socket_key(
    key: &[u8; 32],
    session_salt: &str,
    dir: &str,
) -> Result<[u8; 32], &'static str> {
    let hk = Hkdf::<Sha256>::new(Some(session_salt.as_bytes()), key);
    let mut out = [0u8; 32];
    hk.expand(format!("imcodes-pf-tcp-sock-v2:{dir}").as_bytes(), &mut out)
        .map_err(|_| "hkdf_failed")?;
    Ok(out)
}

pub fn compute_key_confirmation_mac(
    confirm_key: &[u8; 32],
    ctx: &E2eIdentityContext,
    direction: &str, // "l2t" | "t2l"
) -> [u8; 32] {
    let msg = format!(
        "pf-kc-v2:{direction}:{}:{}:{}:{}:{}:{}:{}:{}",
        ctx.transport_mode.as_str(),
        ctx.tunnel_id,
        ctx.listen_server_id,
        ctx.target_server_id,
        ctx.listen_identity_public_key,
        ctx.target_identity_public_key,
        ctx.listen_public_key,
        ctx.target_public_key
    );
    let mut mac = <HmacSha256 as Mac>::new_from_slice(confirm_key).expect("hmac key");
    mac.update(msg.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&mac.finalize().into_bytes());
    out
}

pub fn verify_key_confirmation_mac(
    confirm_key: &[u8; 32],
    ctx: &E2eIdentityContext,
    direction: &str,
    actual_tag: &[u8],
) -> bool {
    let expected = compute_key_confirmation_mac(confirm_key, ctx, direction);
    constant_time_bytes_eq(&expected, actual_tag)
}

pub fn make_directional_iv(dir_tag: u32, counter: u64) -> [u8; 12] {
    let mut iv = [0u8; 12];
    iv[0..4].copy_from_slice(&dir_tag.to_be_bytes());
    iv[4..12].copy_from_slice(&counter.to_be_bytes());
    iv
}

pub fn encrypt_aes_gcm(
    key: &[u8; 32],
    dir_tag: u32,
    counter: u64,
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, &'static str> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "invalid_aes_key")?;
    let iv = make_directional_iv(dir_tag, counter);
    cipher
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| "aes_gcm_encrypt_failed")
}

pub fn decrypt_aes_gcm(
    key: &[u8; 32],
    dir_tag: u32,
    counter: u64,
    aad: &[u8],
    encrypted: &[u8],
) -> Option<Vec<u8>> {
    if encrypted.len() < FRAME_AUTH_TAG_BYTES {
        return None;
    }
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let iv = make_directional_iv(dir_tag, counter);
    cipher
        .decrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: encrypted,
                aad,
            },
        )
        .ok()
}

/// 64-packet sliding replay window matching `CounterReplayWindow` in TS.
#[derive(Debug, Default)]
pub struct CounterReplayWindow {
    max_counter: u64,
    bitmap: u64,
}

impl CounterReplayWindow {
    pub fn accept(&self, counter: u64) -> bool {
        if counter == 0 {
            return false;
        }
        if counter > self.max_counter {
            return true;
        }
        let diff = self.max_counter - counter;
        if diff >= 64 {
            return false;
        }
        (self.bitmap & (1u64 << diff)) == 0
    }

    pub fn mark_seen(&mut self, counter: u64) {
        if counter > self.max_counter {
            let shift = counter - self.max_counter;
            self.bitmap = if shift >= 64 {
                1u64
            } else {
                (self.bitmap << shift) | 1u64
            };
            self.max_counter = counter;
            return;
        }
        let diff = self.max_counter - counter;
        if diff < 64 {
            self.bitmap |= 1u64 << diff;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_nodejs_known_answer_crypto_vectors() {
        let seed: [u8; 32] = hex::decode(
            "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let kp = identity_from_seed(seed);
        assert_eq!(
            kp.public_key_b64,
            "MCowBQYDK2VwAyEAebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ"
        );
        assert!(validate_ed25519_spki_public_key(&kp.public_key_b64));
        assert_eq!(
            compute_port_forward_identity_fingerprint(&kp.public_key_b64).unwrap(),
            "sha256:646d6be49d9f0048f94f67749eca35156eed4f7a7be18e4fc4a94bfd44e300b0"
        );

        let cap = "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo";
        let tunnel_id = "tun_0123456789abcdef";
        let adm = derive_admission_mac_key(cap, tunnel_id).unwrap();
        assert_eq!(
            hex::encode(adm),
            "ea949a260ec5d1d9a40fe9c942170875bfdcf5abab827d58f2e343424c5c395d"
        );

        let cands = vec![
            PortForwardCandidate {
                host: "127.0.0.1".into(),
                port: 4000,
                transport: "tcp".into(),
                kind: "host".into(),
            },
            PortForwardCandidate {
                host: "1.2.3.4".into(),
                port: 5000,
                transport: "udp".into(),
                kind: "srflx".into(),
            },
        ];
        let params = TranscriptParams {
            tunnel_id,
            role: PortForwardRole::Listen,
            self_server_id: "srv_a",
            peer_server_id: "srv_b",
            capability: cap,
            ecdh_public_key: "ecdhPubA",
            candidates: &cands,
        };
        let sig = sign_port_forward_transcript(&kp.signing_key, &params);
        assert_eq!(
            sig,
            "WLiN7d8IlvEZe80OnPdTczsnOw1FWcpbM0xLHet4NqPqm8kJVW2YQfHycdFLq2PDo2BFsc12iF5p_M0ztIUpAQ"
        );
        assert!(verify_port_forward_transcript(&kp.public_key_b64, &params, &sig));
        assert!(!verify_port_forward_transcript(
            &kp.public_key_b64,
            &TranscriptParams {
                ecdh_public_key: "tampered",
                ..params
            },
            &sig
        ));

        let proof = compute_ephemeral_key_proof(
            &adm,
            tunnel_id,
            PortForwardRole::Listen,
            "srv_a",
            "srv_b",
            "ecdhPubA",
        );
        assert_eq!(proof, "b0Jlv2edrHCMfP8pxCbFlVzHDFyPWh_Wfdz4HjJuHEY");
        assert!(verify_ephemeral_key_proof(
            &adm,
            tunnel_id,
            PortForwardRole::Listen,
            "srv_a",
            "srv_b",
            "ecdhPubA",
            &proof
        ));

        let x_seed_a: [u8; 32] = hex::decode(
            "101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let x_seed_b: [u8; 32] = hex::decode(
            "303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f",
        )
        .unwrap()
        .try_into()
        .unwrap();
        let sec_a = X25519StaticSecret::from(x_seed_a);
        let sec_b = X25519StaticSecret::from(x_seed_b);
        let x_pub_a = encode_x25519_spki(&X25519PublicKey::from(&sec_a));
        let x_pub_b = encode_x25519_spki(&X25519PublicKey::from(&sec_b));
        assert_eq!(x_pub_a, "MCowBQYDK2VuAyEA2J47rXlDfb7Z-ENBgwT0YP8Fx_6B_kqVd6gEy5Nn_2Y");
        assert_eq!(x_pub_b, "MCowBQYDK2VuAyEANOQtSvXvlKB6OoQgG4idTNGnQ8snsRtqEEOKj-uOWEc");

        let shared = compute_ecdh_shared_secret(&sec_a, &x_pub_b).unwrap();
        assert_eq!(
            hex::encode(shared),
            "6e3c33b4c96fcb38dfa7862eae5bb902fe66cc2a41ca553280ded9dc363c852f"
        );

        let ctx = E2eIdentityContext {
            tunnel_id: tunnel_id.to_string(),
            listen_server_id: "srv_a".to_string(),
            target_server_id: "srv_b".to_string(),
            listen_public_key: x_pub_a.clone(),
            target_public_key: x_pub_b.clone(),
            listen_identity_public_key: kp.public_key_b64.clone(),
            target_identity_public_key: "idPubB".to_string(),
            transport_mode: PortForwardTransport::Relay,
        };
        let keys = derive_e2e_transport_keys(&shared, cap, &ctx, "").unwrap();
        assert_eq!(
            hex::encode(keys.listen_to_target_key),
            "492d8c062a6ba59662aba1dc0164e120f9ddb7518e4fef4749483b49e0b233fb"
        );
        let kc_mac = compute_key_confirmation_mac(&keys.confirm_l2t_key, &ctx, "l2t");
        assert_eq!(
            hex::encode(kc_mac),
            "076eac7e762900c81d2cefc62816c9a8cf119289f2a8b766c400cec0d7bbb701"
        );
        assert!(verify_key_confirmation_mac(&keys.confirm_l2t_key, &ctx, "l2t", &kc_mac));
    }

    #[test]
    fn replay_window_and_low_order_ecdh_rejection() {
        let mut win = CounterReplayWindow::default();
        assert!(!win.accept(0));
        assert!(win.accept(1));
        win.mark_seen(1);
        assert!(!win.accept(1));
        assert!(win.accept(70));
        win.mark_seen(70);
        assert!(!win.accept(5)); // outside 64 window
        assert!(win.accept(69));
        win.mark_seen(69);
        assert!(!win.accept(69));

        let sec = X25519StaticSecret::from([0x11u8; 32]);
        let all_zero_pub = {
            let mut der = Vec::from(X25519_SPKI_PREFIX);
            der.extend_from_slice(&[0u8; 32]);
            B64URL.encode(der)
        };
        assert_eq!(
            compute_ecdh_shared_secret(&sec, &all_zero_pub),
            Err("invalid_ecdh_shared_secret")
        );
    }
}
