import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PROXIMITY_CHALLENGE_LEN,
  PROXIMITY_PROOF_LEN,
  PROXIMITY_PROOF_MAX_SKEW_MS,
  PROXIMITY_PROOF_TEST_VECTOR,
  base64UrlEncode,
  buildProximityChallengeBytes,
  buildProximityPairUri,
  buildProximityProofBytes,
  buildProximityProofSignedPayload,
  bytesToHex,
  hexToBytes,
  parseProximityChallengeBytes,
  parseProximityPairUri,
  parseProximityProofBytes,
  verifyProximityProofBytes,
} from '@shared/proximity-unlock-proof.js';
import { validateQrAuthScan } from '../src/util/qr-scan.js';
import { parseProximityPairScan } from '../src/util/proximity-pair-qr.js';
import {
  getProximityPresenceStatus,
  isProximityPresenceAvailable,
  saveProximityPairing,
} from '../src/plugins/proximity-presence.js';

const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;

describe('proximity unlock proof contract', () => {
  it('matches cross-language test vector byte-for-byte', async () => {
    const secret = hexToBytes(PROXIMITY_PROOF_TEST_VECTOR.secretHex)!;
    const nonce = hexToBytes(PROXIMITY_PROOF_TEST_VECTOR.nonceHex)!;
    const ts = PROXIMITY_PROOF_TEST_VECTOR.timestampMs;

    const challenge = buildProximityChallengeBytes(nonce, ts);
    expect(challenge.length).toBe(PROXIMITY_CHALLENGE_LEN);
    expect(bytesToHex(challenge)).toBe(PROXIMITY_PROOF_TEST_VECTOR.challengeHex);
    expect(parseProximityChallengeBytes(challenge)?.timestampMs).toBe(ts);

    const unlockedPayload = buildProximityProofSignedPayload(true, nonce, ts);
    expect(bytesToHex(unlockedPayload)).toBe(PROXIMITY_PROOF_TEST_VECTOR.unlockedPayloadHex);
    const lockedPayload = buildProximityProofSignedPayload(false, nonce, ts);
    expect(bytesToHex(lockedPayload)).toBe(PROXIMITY_PROOF_TEST_VECTOR.lockedPayloadHex);

    const unlockedProof = await buildProximityProofBytes(secret, true, nonce, ts);
    expect(unlockedProof.length).toBe(PROXIMITY_PROOF_LEN);
    expect(parseProximityProofBytes(unlockedProof)?.unlocked).toBe(true);
    const okRes = await verifyProximityProofBytes(secret, unlockedProof, nonce, ts + 1000, PROXIMITY_PROOF_MAX_SKEW_MS);
    expect(okRes).toEqual({ ok: true, unlocked: true, timestampMs: ts });

    // Locked phone with valid HMAC and close RSSI must still be rejected.
    const lockedProof = await buildProximityProofBytes(secret, false, nonce, ts);
    const lockedRes = await verifyProximityProofBytes(secret, lockedProof, nonce, ts + 500, PROXIMITY_PROOF_MAX_SKEW_MS);
    expect(lockedRes).toEqual({ ok: false, reason: 'phone_locked' });
  });

  it('rejects tampered HMAC, nonce mismatch, and clock skew > 30s', async () => {
    const secret = hexToBytes(PROXIMITY_PROOF_TEST_VECTOR.secretHex)!;
    const nonce = hexToBytes(PROXIMITY_PROOF_TEST_VECTOR.nonceHex)!;
    const ts = PROXIMITY_PROOF_TEST_VECTOR.timestampMs;
    const proof = await buildProximityProofBytes(secret, true, nonce, ts);

    const flipped = new Uint8Array(proof);
    flipped[1] = 0x00;
    expect(await verifyProximityProofBytes(secret, flipped, nonce, ts)).toEqual({
      ok: false,
      reason: 'invalid_hmac',
    });

    const otherNonce = new Uint8Array(nonce);
    otherNonce[15] ^= 0x01;
    expect(await verifyProximityProofBytes(secret, proof, otherNonce, ts)).toEqual({
      ok: false,
      reason: 'nonce_mismatch',
    });

    expect(await verifyProximityProofBytes(secret, proof, nonce, ts + 30_001)).toEqual({
      ok: false,
      reason: 'timestamp_skew',
    });
    expect(await verifyProximityProofBytes(secret, proof, nonce, ts - 30_001)).toEqual({
      ok: false,
      reason: 'timestamp_skew',
    });
  });

  it('strictly validates offline pairing QR URIs and isolates them from qr-auth', () => {
    const secret = hexToBytes(PROXIMITY_PROOF_TEST_VECTOR.secretHex)!;
    const uri = buildProximityPairUri({ pcId: 'pc_test_01', secret, pcName: 'Office Mac' });
    const parsed = parseProximityPairUri(uri);
    expect(parsed).not.toBeNull();
    expect(parsed?.pcId).toBe('pc_test_01');
    expect(parsed?.pcName).toBe('Office Mac');
    expect(parsed?.secretBase64Url).toBe(base64UrlEncode(secret));
    expect(parseProximityPairScan(uri)?.pcId).toBe('pc_test_01');

    // Never accepted by qr-auth validator.
    expect(validateQrAuthScan(uri, 'https://app.im.codes')).toEqual({ ok: false, reason: 'invalid_qr' });

    // qr-auth QR is never accepted by proximity-pair parser.
    expect(parseProximityPairUri('imcodes://qr-auth?s=abc123&t=secret')).toBeNull();

    // Malformed / wrong version / short secret / duplicate params / unknown params rejected.
    expect(parseProximityPairUri('imcodes://proximity-pair?v=2&pc=pc1&k=' + base64UrlEncode(secret))).toBeNull();
    expect(parseProximityPairUri('imcodes://proximity-pair?v=1&pc=pc1&k=' + base64UrlEncode(new Uint8Array(16)))).toBeNull();
    expect(parseProximityPairUri('imcodes://proximity-pair?v=1&pc=pc1&pc=pc2&k=' + base64UrlEncode(secret))).toBeNull();
    expect(parseProximityPairUri('imcodes://proximity-pair?v=1&pc=pc1&k=' + base64UrlEncode(secret) + '&x=1')).toBeNull();
    expect(parseProximityPairUri('https://evil.example/proximity-pair?v=1&pc=pc1&k=' + base64UrlEncode(secret))).toBeNull();
  });

  it('gracefully no-ops ProximityPresence on non-mobile web browsers', async () => {
    expect(isProximityPresenceAvailable()).toBe(false);
    const status = await getProximityPresenceStatus();
    expect(status.supported).toBe(false);
    expect(status.platform).toBe('web');
    const secret = hexToBytes(PROXIMITY_PROOF_TEST_VECTOR.secretHex)!;
    const payload = parseProximityPairUri(buildProximityPairUri({ pcId: 'pc_web', secret }))!;
    expect(await saveProximityPairing(payload)).toEqual({ ok: false, error: 'unsupported_platform' });
  });

  it('keeps all 7 locale files in parity with neutral terminology', () => {
    const enJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../src/i18n/locales/en.json'), 'utf8'),
    );
    const requiredLaKeys = [
      'phone_proof_paired',
      'phone_proof_unpaired',
      'require_device_unlocked_label',
      'require_device_unlocked_desc',
      'unlock_blocked_phone_locked',
      'unlock_blocked_proof_failed',
      'generate_pair_qr',
      'hide_pair_qr',
      'clear_pair_secret',
      'pair_secret_cleared',
      'pair_qr_aria',
      'pair_qr_hint',
    ];
    const requiredPpKeys = Object.keys(enJson.proximity_presence);

    for (const locale of LOCALES) {
      const file = path.resolve(__dirname, `../src/i18n/locales/${locale}.json`);
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const k of requiredLaKeys) {
        expect(typeof json.local_automation?.[k], `${locale}.local_automation.${k}`).toBe('string');
      }
      for (const k of requiredPpKeys) {
        expect(json.proximity_presence?.[k], `${locale}.proximity_presence.${k}`).toBeDefined();
      }
      for (const btKey of Object.keys(enJson.proximity_presence.bt_state)) {
        expect(typeof json.proximity_presence?.bt_state?.[btKey], `${locale}.proximity_presence.bt_state.${btKey}`).toBe('string');
      }
      const rawSlice = JSON.stringify({
        la: Object.fromEntries(requiredLaKeys.map((k) => [k, json.local_automation[k]])),
        pp: json.proximity_presence,
      });
      const forbidden = new RegExp(['\\u8df3\\u5e7f\\u544a', '\\u5e7f\\u544a', 'ad[- ]?sk' + 'ip'].join('|'), 'i');
      expect(rawSlice).not.toMatch(forbidden);
    }
  });
});
