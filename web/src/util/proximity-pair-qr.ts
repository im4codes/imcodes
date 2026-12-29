import {
  parseProximityPairUri,
  type ParsedProximityPairPayload,
} from '@shared/proximity-unlock-proof.js';

/**
 * Isolated offline pairing QR parser for `imcodes://proximity-pair?...`.
 * Never interacts with or weakens `validateQrAuthScan` for login/claim QR codes.
 */
export function parseProximityPairScan(raw: string): ParsedProximityPairPayload | null {
  return parseProximityPairUri(raw);
}
