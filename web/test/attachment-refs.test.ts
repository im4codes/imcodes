import { describe, expect, it } from 'vitest';
import { isOpaqueAttachmentId } from '@shared/transport/file-transfer.js';
import { attachmentDownloadId, isAttachmentId } from '../src/attachment-refs.js';

describe('attachment-refs', () => {
  it('accepts legacy TS hex IDs and Rust edge pth_/upl_/dir_ prefixed handles', () => {
    const validIds = [
      '0123456789abcdef0123456789abcdef',
      '0123456789abcdef0123456789abcdef.png',
      'pth_0123456789abcdef01234567',
      'upl_89abcdef0123456789abcdef',
      'dir_fedcba9876543210fedcba98',
      'pth_0123456789abcdef01234567.txt',
      '  upl_0123456789abcdef01234567  ',
    ];
    for (const id of validIds) {
      expect(isAttachmentId(id), id).toBe(true);
      expect(isOpaqueAttachmentId(id.trim()), id).toBe(true);
    }
  });

  it('rejects traversal, unknown prefixes, missing hex digits, spaces, and arbitrary filenames', () => {
    const invalidIds = [
      '',
      '   ',
      '../secret',
      'pth_0123/file',
      'pth_0123\\file',
      'foo_abc123',
      'pth_',
      'upl_',
      'dir_',
      'PTH_0123456789abcdef01234567',
      'report.pdf',
      'abc 123',
      'bad!id',
      undefined,
      null,
    ];
    for (const id of invalidIds) {
      expect(isAttachmentId(id), String(id)).toBe(false);
    }
    expect(isOpaqueAttachmentId('  upl_0123456789abcdef01234567  ')).toBe(false);
  });

  it('resolves pth_/upl_/dir_ handles directly and recovers prefixed parent directories from daemonPath', () => {
    expect(attachmentDownloadId('pth_0123456789abcdef01234567', '/Users/dev/project/report.pdf'))
      .toBe('pth_0123456789abcdef01234567');
    expect(attachmentDownloadId('upl_89abcdef0123456789abcdef', '/var/lib/imcodes/uploads/upl_89abcdef0123456789abcdef/photo.png'))
      .toBe('upl_89abcdef0123456789abcdef');
    expect(attachmentDownloadId('dir_fedcba9876543210fedcba98', 'C:\\Users\\dev\\uploads\\dir_fedcba9876543210fedcba98\\archive.zip'))
      .toBe('dir_fedcba9876543210fedcba98');

    // Legacy events storing daemonPath or filename as id recover valid parent handle from POSIX or Windows paths
    expect(attachmentDownloadId('/tmp/.imcodes/uploads/upl_0123456789abcdef01234567/photo.png', '/tmp/.imcodes/uploads/upl_0123456789abcdef01234567/photo.png'))
      .toBe('upl_0123456789abcdef01234567');
    expect(attachmentDownloadId('archive.zip', 'C:\\imcodes\\uploads\\dir_0123456789abcdef01234567\\archive.zip'))
      .toBe('dir_0123456789abcdef01234567');

    // Rejects arbitrary host paths, filenames, unknown prefixes, and missing-hex prefixes when no opaque parent exists
    expect(attachmentDownloadId('/etc/passwd', '/etc/passwd')).toBeNull();
    expect(attachmentDownloadId('foo_abc123', '/tmp/foo_abc123/report.pdf')).toBeNull();
    expect(attachmentDownloadId('pth_', '/tmp/pth_/report.pdf')).toBeNull();
    expect(attachmentDownloadId('report.pdf', '/home/dev/project/report.pdf')).toBeNull();
  });
});
