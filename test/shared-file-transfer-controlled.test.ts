import { describe, expect, it } from 'vitest';
import {
  FILE_TRANSFER_MSG,
  FILE_TRANSFER_PATH_MAX_BYTES,
  encodeFileTransferIdentityInteger,
  fileTransferSourceIdentityEquals,
  validateControlledFileTransferRequest,
  validateControlledFileTransferResponse,
  validateFileDirectoryListRequest,
  validateFilePathHandleRequest,
  validateFileTransferSourceIdentity,
  formatFileTransferContentRange,
  formatFileTransferRangeRequest,
  parseFileTransferContentRange,
  parseFileTransferRangeRequest,
  fileTransferStagedUploadTtlMs,
  fileTransferUploadTimeoutMs,
  FILE_TRANSFER_LIMITS,
} from '../shared/transport/file-transfer.js';

describe('controlled file-transfer trust boundary', () => {
  it('accepts only strict explicit-path requests', () => {
    expect(validateFilePathHandleRequest({
      type: FILE_TRANSFER_MSG.PATH_HANDLE,
      requestId: 'request-1',
      path: '/tmp/report.txt',
    }).ok).toBe(true);
    expect(validateFilePathHandleRequest({
      type: FILE_TRANSFER_MSG.PATH_HANDLE,
      requestId: 'request-1',
      path: '/tmp/report.txt',
      recursive: true,
    })).toEqual({ ok: false, error: 'unknown_field' });
    expect(validateFilePathHandleRequest({
      type: FILE_TRANSFER_MSG.PATH_HANDLE,
      requestId: 'request-1',
      path: 'x'.repeat(FILE_TRANSFER_PATH_MAX_BYTES + 1),
    }).ok).toBe(false);
    expect(validateControlledFileTransferRequest({
      type: 'file.upload',
      uploadId: 'upload-1',
      content: 'secret-base64',
    }).ok).toBe(false);
  });

  it('rejects unknown response fields and oversized or unsafe error values', () => {
    const attachment = {
      id: 'a'.repeat(32),
      source: 'local',
      serverId: '',
      daemonPath: '/tmp/report.txt',
      createdAt: new Date().toISOString(),
      downloadable: true,
    };
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: 'request-1',
      attachment,
    }).ok).toBe(true);
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: 'request-1',
      attachment: { ...attachment, prompt: 'private' },
    }).ok).toBe(false);
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.UPLOAD_DONE,
      uploadId: 'upload-1',
      attachment: { ...attachment, id: `${'b'.repeat(32)}.txt`, source: 'upload' },
    }).ok).toBe(true);
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR,
      downloadId: 'download-1',
      message: '/Users/alice/.ssh/id_rsa',
    }).ok).toBe(false);
  });

  it('strictly validates attachment deletion requests and terminals', () => {
    expect(validateControlledFileTransferRequest({
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'delete-1',
      attachmentId: 'abc123.txt',
    }).ok).toBe(true);
    expect(validateControlledFileTransferRequest({
      type: FILE_TRANSFER_MSG.DELETE,
      requestId: 'delete-1',
      attachmentId: 'abc123.txt',
      daemonPath: '/tmp/other-file',
    })).toEqual({ ok: false, error: 'unknown_field' });
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.DELETE_DONE,
      requestId: 'delete-1',
    }).ok).toBe(true);
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.DELETE_ERROR,
      requestId: 'delete-1',
      error: 'arbitrary_error',
    }).ok).toBe(false);
  });

  it('strictly validates bounded directory-list requests and responses', () => {
    expect(validateFileDirectoryListRequest({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST,
      requestId: 'directory-1',
      path: 'C:\\Users',
    }).ok).toBe(true);
    expect(validateFileDirectoryListRequest({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST,
      requestId: 'directory-1',
      path: 'C:\\Users',
      recursive: true,
    })).toEqual({ ok: false, error: 'unknown_field' });
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
      requestId: 'directory-1',
      path: 'C:\\Users',
      resolvedPath: 'C:\\Users',
      entries: [
        { name: 'Public', path: 'C:\\Users\\Public', isDir: true, hidden: false },
        { name: 'report.txt', path: 'C:\\Users\\report.txt', isDir: false, hidden: false },
      ],
    }).ok).toBe(true);
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
      requestId: 'directory-1',
      path: 'C:\\Users',
      resolvedPath: 'C:\\Users',
      entries: [{ name: 'Public', path: 'C:\\Users\\Public', isDir: true, hidden: false, owner: 'root' }],
    }).ok).toBe(false);
    // File details are a known extension (answers to a listing query), not an unknown field.
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
      requestId: 'directory-1',
      path: 'C:\\Users',
      resolvedPath: 'C:\\Users',
      entries: [{ name: 'report.txt', path: 'C:\\Users\\report.txt', isDir: false, hidden: false, size: 1, mtimeMs: 2 }],
    }).ok).toBe(true);
  });

  it('accepts a bounded selected destination only on the upload-fetch shape', () => {
    const base = {
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      uploadId: 'upload-destination',
      filename: 'abcdef1234567890.txt',
      originalName: 'report.txt',
      size: 5,
      downloadUrl: 'https://example.test/staged',
    } as const;
    expect(validateControlledFileTransferRequest({
      ...base,
      destinationDirectory: 'C:\\Users\\Public',
    }).ok).toBe(true);
    expect(validateControlledFileTransferRequest({
      ...base,
      destinationDirectory: 'x'.repeat(FILE_TRANSFER_PATH_MAX_BYTES + 1),
    }).ok).toBe(false);
  });

  it('carries a bounded resume offset on the download stream and its READY', () => {
    const request = {
      type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM,
      downloadId: 'download-1',
      attachmentId: 'attachment-1',
      uploadUrl: 'https://relay.example/download-staged/download-1?token=t',
    };
    expect(validateControlledFileTransferRequest({ ...request, offset: 1024 }).ok).toBe(true);
    expect(validateControlledFileTransferRequest({ ...request, offset: -1 }).ok).toBe(false);
    expect(validateControlledFileTransferRequest({ ...request, offset: 1.5 }).ok).toBe(false);

    const ready = { type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM_READY, downloadId: 'download-1', size: 2048 };
    expect(validateControlledFileTransferResponse({ ...ready, offset: 1024 }).ok).toBe(true);
    // An offset only means something against a known size, and never past it.
    expect(validateControlledFileTransferResponse({ ...ready, offset: 4096 }).ok).toBe(false);
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM_READY, downloadId: 'download-1', offset: 1,
    }).ok).toBe(false);
  });

  it('round-trips the one Range shape it speaks and ignores the rest', () => {
    expect(parseFileTransferRangeRequest(formatFileTransferRangeRequest(7))).toBe(7);
    for (const other of [undefined, '', 'bytes=0-9', 'bytes=-5', 'bytes=1-,5-', 'items=3-']) {
      expect(parseFileTransferRangeRequest(other)).toBe(0);
    }
    expect(parseFileTransferContentRange(formatFileTransferContentRange(7, 20)))
      .toEqual({ start: 7, end: 19, total: 20 });
    expect(parseFileTransferContentRange('bytes */20')).toBeNull();
    expect(parseFileTransferContentRange('bytes 9-5/20')).toBeNull();
  });

  it('scales near-limit relay budgets without changing ordinary-file defaults', () => {
    expect(fileTransferUploadTimeoutMs(5)).toBe(FILE_TRANSFER_LIMITS.UPLOAD_TIMEOUT_MS);
    expect(fileTransferStagedUploadTtlMs(5)).toBeGreaterThanOrEqual(FILE_TRANSFER_LIMITS.STAGED_UPLOAD_TTL_MS);

    const nearLimit = FILE_TRANSFER_LIMITS.MAX_FILE_SIZE - 1;
    expect(fileTransferUploadTimeoutMs(nearLimit)).toBeGreaterThan(FILE_TRANSFER_LIMITS.UPLOAD_TIMEOUT_MS);
    expect(fileTransferStagedUploadTtlMs(nearLimit)).toBeGreaterThan(FILE_TRANSFER_LIMITS.STAGED_UPLOAD_TTL_MS);
    expect(fileTransferUploadTimeoutMs(nearLimit)).toBeLessThanOrEqual(FILE_TRANSFER_LIMITS.LARGE_UPLOAD_MAX_LIFETIME_MS);
    expect(fileTransferStagedUploadTtlMs(nearLimit)).toBeLessThanOrEqual(FILE_TRANSFER_LIMITS.LARGE_UPLOAD_MAX_LIFETIME_MS);
  });

  it('accepts lossless >53-bit uint64 strings and legacy numeric inodes in sourceIdentity while rejecting malformed values', () => {
    expect(validateFileTransferSourceIdentity({
      size: 1024,
      mtimeMs: 1700000000123,
      device: 0,
      inode: Number.MAX_SAFE_INTEGER,
    })).toEqual({
      size: 1024,
      mtimeMs: 1700000000123,
      device: 0,
      inode: Number.MAX_SAFE_INTEGER,
    });

    // Canonical uint64 decimal strings (Windows NTFS MFT file index > 2^53 - 1)
    for (const inode of ['57420895249428693', '59109745109701691', '18446744073709551615']) {
      expect(validateFileTransferSourceIdentity({
        size: 1024,
        mtimeMs: 1700000000123,
        device: '57420895249428693',
        inode,
      })).toEqual({
        size: 1024,
        mtimeMs: 1700000000123,
        device: '57420895249428693',
        inode,
      });
    }

    // Version skew: older Windows Rust Edge nodes sending >53-bit inode as JSON number
    expect(validateFileTransferSourceIdentity({
      size: 1024,
      mtimeMs: 1700000000123,
      device: 12345,
      inode: 57420895249428693,
    })).toEqual({
      size: 1024,
      mtimeMs: 1700000000123,
      device: 12345,
      inode: 57420895249428693,
    });
    expect(validateFileTransferSourceIdentity({
      size: 1024,
      mtimeMs: 1700000000123,
      device: 1,
      inode: 18_446_744_073_709_551_616,
    })).not.toBeNull();

    // Malformed / overflow / negative / non-integer values must fail closed
    for (const bad of ['01', '-1', '18446744073709551616', '0x10', '123 ', '', NaN, 1.5, Infinity, -5]) {
      expect(validateFileTransferSourceIdentity({
        size: 1024,
        mtimeMs: 1,
        device: 2,
        inode: bad,
      })).toBeNull();
      expect(validateFileTransferSourceIdentity({
        size: 1024,
        mtimeMs: 1,
        device: bad,
        inode: 3,
      })).toBeNull();
    }

    expect(encodeFileTransferIdentityInteger(0n)).toBe(0);
    expect(encodeFileTransferIdentityInteger(BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(encodeFileTransferIdentityInteger(57_420_895_249_428_693n)).toBe('57420895249428693');
    expect(encodeFileTransferIdentityInteger(0xffff_ffff_ffff_ffffn)).toBe('18446744073709551615');
    expect(() => encodeFileTransferIdentityInteger(-1n)).toThrow(RangeError);
    expect(() => encodeFileTransferIdentityInteger(0x1_0000_0000_0000_0000n)).toThrow(RangeError);

    expect(fileTransferSourceIdentityEquals(
      { size: 5, mtimeMs: 1, device: 42, inode: '57420895249428693' },
      { size: 5, mtimeMs: 1, device: '42', inode: '57420895249428693' },
    )).toBe(true);
    expect(fileTransferSourceIdentityEquals(
      { size: 5, mtimeMs: 1, device: 42, inode: '57420895249428693' },
      { size: 5, mtimeMs: 1, device: 42, inode: '57420895249428694' },
    )).toBe(false);

    const attachment = {
      id: 'pth_0123456789abcdef01234567',
      source: 'local',
      serverId: '',
      daemonPath: 'C:\\Users\\k\\report.bin',
      createdAt: new Date().toISOString(),
      downloadable: true,
    };
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: 'request-ntfs-str',
      attachment,
      sourceIdentity: { size: 5, mtimeMs: 1, device: 123, inode: '57420895249428693' },
    }).ok).toBe(true);
    expect(validateControlledFileTransferResponse({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: 'request-ntfs-num',
      attachment,
      sourceIdentity: { size: 5, mtimeMs: 1, device: 123, inode: 57420895249428693 },
    }).ok).toBe(true);
  });
});
