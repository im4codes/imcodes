/**
 * Authenticode-preserving personalization for Windows PE downloads.
 *
 * The PE security-directory entry and the certificate table it identifies are
 * excluded from the Authenticode image hash. A bounded, private WIN_CERTIFICATE
 * entry can therefore carry the one-time enrollment trailer without turning a
 * signed installer into "NotSigned". The installed service copy removes that
 * entry and restores the original directory size byte-for-byte.
 */

export const IMCODES_ENROLLMENT_CERTIFICATE_TYPE = 0x0ef1;
export const WINDOWS_AUTHENTICODE_ENROLLMENT_OVERHEAD_MAX = 15;
export const WINDOWS_PE_ENROLLMENT_HEADER_BYTES = 4096;

export interface WindowsPeSecurityDirectory {
  sizeFieldOffset: number;
  certificateTableOffset: number;
  certificateTableSize: number;
}

export interface WindowsAuthenticodeEnrollmentPlan {
  sizeFieldOffset: number;
  patchedCertificateTableSize: Buffer;
  certificateEntry: Buffer;
  trailerStart: number;
  personalizedSize: number;
}

export interface WindowsAuthenticodeEnrollmentRestore {
  signedArtifactSize: number;
  sizeFieldOffset: number;
  originalCertificateTableSize: number;
  certificateEntryLength: number;
}

// Shared by streaming downloads and the bootstrap page, which embeds this
// factory as inline JS. Keep it independent of Node globals and imports.
export function createWindowsAuthenticodeEnrollmentCodec(certificateType: number) {
  const revision = 0x0200;
  return {
    revision,

    parse(header: Uint8Array, fileSize: number): WindowsPeSecurityDirectory | null {
      const PE_SIGNATURE = 0x00004550;
      const PE32_MAGIC = 0x10b;
      const PE32_PLUS_MAGIC = 0x20b;
      const SECURITY_DIRECTORY_INDEX = 4;
      if (!Number.isSafeInteger(fileSize) || fileSize <= 0 || header.length < 64) return null;
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
      const peOffset = view.getUint32(0x3c, true);
      if (peOffset > 1024 * 1024 || peOffset + 26 > header.length) return null;
      if (view.getUint32(peOffset, true) !== PE_SIGNATURE) return null;
      const optionalHeaderOffset = peOffset + 24;
      const magic = view.getUint16(optionalHeaderOffset, true);
      const directoryOffset = magic === PE32_PLUS_MAGIC
        ? optionalHeaderOffset + 112
        : magic === PE32_MAGIC
          ? optionalHeaderOffset + 96
          : -1;
      const numberOfDirectoriesOffset = magic === PE32_PLUS_MAGIC
        ? optionalHeaderOffset + 108
        : optionalHeaderOffset + 92;
      if (directoryOffset < 0 || numberOfDirectoriesOffset + 4 > header.length
        || view.getUint32(numberOfDirectoriesOffset, true) <= SECURITY_DIRECTORY_INDEX) return null;
      const securityEntryOffset = directoryOffset + SECURITY_DIRECTORY_INDEX * 8;
      if (securityEntryOffset + 8 > header.length) return null;
      const certificateTableOffset = view.getUint32(securityEntryOffset, true);
      const certificateTableSize = view.getUint32(securityEntryOffset + 4, true);
      if (certificateTableOffset <= 0 || certificateTableSize < 8
        || certificateTableOffset % 8 !== 0 || certificateTableSize % 8 !== 0
        || certificateTableOffset + certificateTableSize !== fileSize) return null;
      return {
        sizeFieldOffset: securityEntryOffset + 4,
        certificateTableOffset,
        certificateTableSize,
      };
    },

    entryLength(trailerLength: number): { length: number; prefixPadding: number } | null {
      if (!Number.isSafeInteger(trailerLength) || trailerLength <= 0) return null;
      const prefixPadding = (8 - ((8 + trailerLength) % 8)) % 8;
      const length = 8 + prefixPadding + trailerLength;
      return length <= 0xffffffff ? { length, prefixPadding } : null;
    },

    build(header: Uint8Array, artifactSize: number, trailer: Uint8Array) {
      const security = this.parse(header, artifactSize);
      const shape = this.entryLength(trailer.length);
      if (!security || !shape || security.certificateTableSize + shape.length > 0xffffffff) return null;
      const certificateEntry = new Uint8Array(shape.length);
      const entry = new DataView(certificateEntry.buffer);
      entry.setUint32(0, shape.length, true);
      entry.setUint16(4, revision, true);
      entry.setUint16(6, certificateType, true);
      certificateEntry.set(trailer, 8 + shape.prefixPadding);
      const patchedCertificateTableSize = new Uint8Array(4);
      new DataView(patchedCertificateTableSize.buffer).setUint32(0, security.certificateTableSize + shape.length, true);
      return {
        sizeFieldOffset: security.sizeFieldOffset,
        patchedCertificateTableSize,
        certificateEntry,
        trailerStart: artifactSize + 8 + shape.prefixPadding,
        personalizedSize: artifactSize + shape.length,
      };
    },
  };
}

const codec = createWindowsAuthenticodeEnrollmentCodec(IMCODES_ENROLLMENT_CERTIFICATE_TYPE);
export const parseWindowsPeSecurityDirectory = codec.parse;

export function buildWindowsAuthenticodeEnrollmentPlan(
  header: Buffer,
  artifactSize: number,
  trailer: Buffer,
): WindowsAuthenticodeEnrollmentPlan | null {
  const plan = codec.build(header, artifactSize, trailer);
  return plan ? {
    ...plan,
    patchedCertificateTableSize: Buffer.from(plan.patchedCertificateTableSize.buffer),
    certificateEntry: Buffer.from(plan.certificateEntry.buffer),
  } : null;
}

export function inspectWindowsAuthenticodeEnrollmentContainer(
  header: Buffer,
  sourceSize: number,
  tail: Buffer,
  tailFileOffset: number,
  trailerStart: number,
  trailerLength: number,
): WindowsAuthenticodeEnrollmentRestore | null {
  const security = parseWindowsPeSecurityDirectory(header, sourceSize);
  const shape = codec.entryLength(trailerLength);
  if (!security || !shape || security.certificateTableSize <= shape.length) return null;
  const entryStart = sourceSize - shape.length;
  const originalCertificateTableSize = security.certificateTableSize - shape.length;
  if (security.certificateTableOffset + originalCertificateTableSize !== entryStart
    || trailerStart !== entryStart + 8 + shape.prefixPadding
    || trailerStart + trailerLength !== sourceSize) return null;
  const tailEntryOffset = entryStart - tailFileOffset;
  if (tailEntryOffset < 0 || tailEntryOffset + shape.length > tail.length) return null;
  if (tail.readUInt32LE(tailEntryOffset) !== shape.length
    || tail.readUInt16LE(tailEntryOffset + 4) !== codec.revision
    || tail.readUInt16LE(tailEntryOffset + 6) !== IMCODES_ENROLLMENT_CERTIFICATE_TYPE) return null;
  for (let i = 0; i < shape.prefixPadding; i += 1) {
    if (tail[tailEntryOffset + 8 + i] !== 0) return null;
  }
  return {
    signedArtifactSize: entryStart,
    sizeFieldOffset: security.sizeFieldOffset,
    originalCertificateTableSize,
    certificateEntryLength: shape.length,
  };
}
