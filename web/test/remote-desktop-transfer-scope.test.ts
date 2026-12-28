/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
  DIRECT_FILE_TRANSFER_PREVIEW_DOWNLOAD_CAPABILITY,
} from '@shared/direct-file-transfer.js';

const spies = vi.hoisted(() => ({
  uploadFile: vi.fn(async () => ({ ok: true, attachment: { id: 'att-http' } })),
  downloadAttachment: vi.fn(async () => undefined),
  streamAttachmentDownloadToWritable: vi.fn(async () => undefined),
  tryUploadR2File: vi.fn(async () => ({ ok: true, attachment: { id: 'att-r2' } })),
  prepareR2AttachmentDownload: vi.fn(async () => 'https://r2.example.com/file'),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    uploadFile: spies.uploadFile,
    downloadAttachment: spies.downloadAttachment,
    streamAttachmentDownloadToWritable: spies.streamAttachmentDownloadToWritable,
  };
});

vi.mock('../src/r2-relay-preference.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/r2-relay-preference.js')>();
  return {
    ...actual,
    isServerR2RelayEnabled: () => true,
    isServerHttpFileRelayEnabled: () => true,
    isFileRelaySelected: () => false,
  };
});

vi.mock('../src/r2-resumable-upload.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/r2-resumable-upload.js')>();
  return {
    ...actual,
    tryUploadR2File: spies.tryUploadR2File,
    prepareR2AttachmentDownload: spies.prepareR2AttachmentDownload,
    hasSavedR2MultipartUpload: () => false,
  };
});

import {
  downloadPreviewWithDirectFallback,
  uploadFileWithDirectFallback,
} from '../src/direct-file-transfer.js';

function makeCompanionWs(opts: {
  serverId: string;
  accountUserId: string | null;
  relayOrigin?: string | null;
  directFails?: boolean;
}) {
  return {
    targetsServer: (id: string) => id === opts.serverId,
    getExternalRelayOrigin: () => opts.relayOrigin ?? null,
    getAccountUserId: () => opts.accountUserId,
    getExplicitAccountUserId: () => opts.accountUserId,
    connected: true,
    getServerCapabilities: () => [
      DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
      DIRECT_FILE_TRANSFER_PREVIEW_DOWNLOAD_CAPABILITY,
    ],
    sendDirectFileTransfer: () => !opts.directFails,
    send: () => !opts.directFails,
  } as never;
}

describe('direct-file-transfer companion account isolation (RD-P1-6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses HTTP/R2 fallback for companion upload when ws is missing or wrong account', async () => {
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });

    // Missing ws
    await expect(uploadFileWithDirectFallback({
      ws: null,
      serverId: 'srv-1',
      accountUserId: 'usr-b',
      destinationDirectory: '/tmp',
      file,
    })).rejects.toThrow();

    // Primary ws targeting same serverId
    await expect(uploadFileWithDirectFallback({
      ws: makeCompanionWs({ serverId: 'srv-1', accountUserId: null }),
      serverId: 'srv-1',
      accountUserId: 'usr-b',
      destinationDirectory: '/tmp',
      file,
    })).rejects.toThrow();

    expect(spies.uploadFile).not.toHaveBeenCalled();
    expect(spies.tryUploadR2File).not.toHaveBeenCalled();
  });

  it('refuses HTTP/R2 fallback when matching companion ws cannot complete direct upload', async () => {
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    await expect(uploadFileWithDirectFallback({
      ws: makeCompanionWs({ serverId: 'srv-1', accountUserId: 'usr-b', directFails: true }),
      serverId: 'srv-1',
      accountUserId: 'usr-b',
      destinationDirectory: '/tmp',
      file,
    })).rejects.toThrow();

    expect(spies.uploadFile).not.toHaveBeenCalled();
    expect(spies.tryUploadR2File).not.toHaveBeenCalled();
  });

  it('preserves HTTP fallback for primary host upload when ws is null', async () => {
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    const res = await uploadFileWithDirectFallback({
      ws: null,
      serverId: 'srv-1',
      accountUserId: null,
      destinationDirectory: '/tmp',
      file,
    });
    expect(res).toEqual({ ok: true, attachment: { id: 'att-http' } });
    expect(spies.uploadFile).toHaveBeenCalledTimes(1);
  });

  it('refuses HTTP/R2/httpFallback for companion download when ws is missing or mismatched', async () => {
    const httpFallback = vi.fn(async () => undefined);
    await expect(downloadPreviewWithDirectFallback({
      ws: makeCompanionWs({ serverId: 'srv-1', accountUserId: null }),
      serverId: 'srv-1',
      accountUserId: 'usr-b',
      previewHandle: 'att-b',
      destination: null,
      httpFallback,
    })).rejects.toThrow();

    expect(httpFallback).not.toHaveBeenCalled();
    expect(spies.downloadAttachment).not.toHaveBeenCalled();
    expect(spies.prepareR2AttachmentDownload).not.toHaveBeenCalled();
    expect(spies.streamAttachmentDownloadToWritable).not.toHaveBeenCalled();
  });
});
