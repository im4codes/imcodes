import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  CONTROLLED_NODE_ABI_EDGE,
  CONTROLLED_NODE_ABI_GLIBC217, CONTROLLED_NODE_ABI_MODERN, CONTROLLED_NODE_ABI_PROFILE_FIELD,
} from '../../shared/controlled-node-abi.js';
import { CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, type ControlledNodeInstallPayloadResponse } from '../../shared/controlled-node-install.js';
import { encodeEnrollmentTrailer } from '../../shared/remote-exec.js';
import { buildControlledNodeBootstrapPage } from '../src/routes/controlled-node-bootstrap-page.js';
import { runBootstrapPage } from './helpers/controlled-node-bootstrap.js';

const ticket = 'ticket_secret_123456';
const r2 = 'https://dl.im.codes/master/imcodes-node-linux';
const github = 'https://github.com/im4codes/imcodes/releases/download/test/imcodes-node-linux';
const originPath = '/api/enroll/v2/install-executable?token=artifact-token';
const bytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46]);
const payload: ControlledNodeInstallPayloadResponse = {
  abiProfile: CONTROLLED_NODE_ABI_MODERN,
  filename: '../imcodes-node-linux',
  artifactUrl: r2,
  fallbackArtifactUrls: [github, 'https://canonical.example' + originPath],
  sha256: createHash('sha256').update(bytes).digest('hex'),
  sizeBytes: bytes.length,
  enrollment: { serverUrl: 'https://canonical.example', enrollToken: 'test-enrollment', ownerName: '安装' },
};

function runPage(options?: Parameters<typeof runBootstrapPage>[1]) {
  return runBootstrapPage(buildControlledNodeBootstrapPage('test-nonce'), options);
}

async function getRequest(page: ReturnType<typeof runPage>, index: number) {
  return vi.waitFor(() => {
    const request = page.requests[index];
    expect(request).toBeDefined();
    return request!;
  });
}

async function readDownload(page: ReturnType<typeof runPage>) {
  const blob = await vi.waitFor(() => {
    expect(page.createdBlobs).toHaveLength(1);
    return page.createdBlobs[0]!;
  });
  return Buffer.from(await blob.arrayBuffer());
}

describe('controlled-node bootstrap download page', () => {
  it('scrubs the fragment before POSTing and never writes the ticket into the page or query', () => {
    const page = runPage();
    const [exchange] = page.requests;
    expect(page.replaced).toEqual(['/api/enroll/v2/bootstrap']);
    expect(exchange?.method).toBe('POST');
    expect(exchange?.url).toBe(CONTROLLED_NODE_INSTALL_PAYLOAD_PATH);
    expect(exchange?.body).toBe('ticket=' + ticket);
    expect(exchange?.withCredentials).toBe(false);
    expect(exchange?.requestHeaders.get('content-type')).toBe('application/x-www-form-urlencoded;charset=UTF-8');
    expect(exchange?.requestHeaders.get('cache-control')).toBe('no-store');
    const html = buildControlledNodeBootstrapPage('fixed-nonce');
    expect(html.match(/nonce="fixed-nonce"/g)).toHaveLength(2);
    for (const forbidden of ['console.', '?ticket=', ticket, '/api/enroll/v2/download']) {
      expect(html).not.toContain(forbidden);
    }
  });

  it('verifies R2 bytes, saves the personalized ELF without server binary traffic, and revokes its URL', async () => {
    const page = runPage();
    page.requests[0]!.finish(200, payload);
    const request = await getRequest(page, 1);
    expect(request).toMatchObject({
      method: 'GET', url: r2, responseType: 'arraybuffer', withCredentials: false, body: null,
    });
    expect(request.requestHeaders.size).toBe(0);
    request.finish(200, bytes.buffer);
    expect(await readDownload(page)).toEqual(Buffer.concat([bytes, encodeEnrollmentTrailer(payload.enrollment)]));
    expect(page.requests).toHaveLength(2);
    expect(page.anchors[0]).toMatchObject({ download: '.._imcodes-node-linux', clicked: true });
    expect(page.revoked).toEqual(['blob:download-1']);
    expect(page.elements.get('download-status')?.textContent).toBe('Download complete.');
  });

  it('uses verified size for progress when the server omits Content-Length', async () => {
    const page = runPage();
    page.requests[0]!.finish(200, { ...payload, sizeBytes: 39_200_000 });
    const request = await getRequest(page, 1);
    page.setNow(8_762);
    request.progress(18_400_000);
    expect(page.elements.get('download-detail')?.textContent).toBe('47% · 18.4 MB / 39.2 MB · 2.1 MB/s');
    expect(page.elements.get('download-progress')?.attributes.get('aria-valuenow')).toBe('47');
  });

  it('skips corrupt R2 bytes and uses GitHub without requesting a server binary', async () => {
    const page = runPage();
    page.requests[0]!.finish(200, payload);
    (await getRequest(page, 1)).finish(200, new Uint8Array(bytes.length).buffer);
    const request = await getRequest(page, 2);
    expect(request.url).toBe(github);
    expect(request.requestHeaders.size).toBe(0);
    request.finish(200, bytes.buffer);
    await readDownload(page);
    expect(page.requests).toHaveLength(3);
  });

  it.each(['network', 'timeout', 'oversized', 'empty', 'wrong-size'])('reaches the same-origin fallback after %s and an HTTP failure', async (failure) => {
    const page = runPage();
    page.requests[0]!.finish(200, payload);
    const primary = await getRequest(page, 1);
    if (failure === 'network') primary.onerror?.();
    else if (failure === 'timeout') primary.ontimeout?.();
    else if (failure === 'oversized') primary.progress(2_147_483_649);
    else primary.finish(200, new ArrayBuffer(failure === 'empty' ? 0 : 1));
    (await getRequest(page, 2)).finish(503, null);
    const fallback = await getRequest(page, 3);
    expect(page.requests.map(({ url }) => url)).toEqual([CONTROLLED_NODE_INSTALL_PAYLOAD_PATH, r2, github, originPath]);
    fallback.finish(200, bytes.buffer);
    await readDownload(page);
  });

  it('rejects an unverified origin fallback', async () => {
    const page = runPage();
    page.requests[0]!.finish(200, { ...payload, artifactUrl: originPath, fallbackArtifactUrls: undefined });
    (await getRequest(page, 1)).finish(200, new ArrayBuffer(bytes.length));
    await vi.waitFor(() => expect(page.elements.get('download-status')?.textContent).toMatch(/^Download failed/));
    expect(page.createdBlobs).toHaveLength(0);
  });

  it('aborts the active candidate without starting a fallback', async () => {
    const page = runPage();
    page.requests[0]!.finish(200, payload);
    const request = await getRequest(page, 1);
    page.elements.get('download-cancel')?.click();
    expect(request.aborted).toBe(true);
    expect(page.elements.get('download-status')?.textContent).toBe('Download cancelled.');
    await new Promise(setImmediate);
    expect(page.requests).toHaveLength(2);
    expect(page.createdBlobs).toHaveLength(0);
  });

  it('honors cancellation while the browser is verifying a downloaded candidate', async () => {
    const subtle = globalThis.crypto.subtle;
    let finishDigest!: (result: ArrayBuffer) => void;
    const digest = vi.spyOn(subtle, 'digest').mockImplementationOnce(() => new Promise((resolve) => { finishDigest = resolve; }));
    try {
      const page = runPage();
      page.requests[0]!.finish(200, payload);
      (await getRequest(page, 1)).finish(200, bytes.buffer);
      await vi.waitFor(() => expect(digest).toHaveBeenCalledOnce());
      page.elements.get('download-cancel')?.click();
      finishDigest(await subtle.digest('SHA-256', bytes));
      await new Promise(setImmediate);
      expect(page.requests).toHaveLength(2);
      expect(page.createdBlobs).toHaveLength(0);
    } finally {
      digest.mockRestore();
    }
  });

  it.each([
    { sha256: 'malformed' },
    { sizeBytes: 0 },
    { sizeBytes: 2_147_483_648 },
    { sizeBytes: 2_147_483_649 },
    { enrollment: null },
    { enrollment: { ...payload.enrollment, serverUrl: 'invalid' } },
    { enrollment: { ...payload.enrollment, abiProfile: CONTROLLED_NODE_ABI_GLIBC217 } },
    { enrollment: { ...payload.enrollment, withRemoteDesktop: 'yes' } },
  ])('rejects invalid metadata %j', async (override) => {
    const page = runPage();
    page.requests[0]!.finish(200, { ...payload, ...override });
    await new Promise(setImmediate);
    expect(page.requests).toHaveLength(1);
    expect(page.createdBlobs).toHaveLength(0);
  });

  it('preserves Linux Remote Desktop Edition filename and trailer flag in bootstrap download', async () => {
    const page = runPage();
    const rdEnrollment = { ...payload.enrollment, withRemoteDesktop: true };
    page.requests[0]!.finish(200, {
      ...payload,
      filename: 'imcodes-node-linux-desktop',
      enrollment: rdEnrollment,
    });
    (await getRequest(page, 1)).finish(200, bytes.buffer);
    expect(await readDownload(page)).toEqual(Buffer.concat([bytes, encodeEnrollmentTrailer(rdEnrollment)]));
    expect(page.anchors[0]).toMatchObject({ download: 'imcodes-node-linux-desktop', clicked: true });
  });

  it.each([
    { fragment: '' },
    { fragment: '#ticket=bad' },
    { fragment: '#ticket=ticket_secret_123456&ticket=another_ticket' },
    { historyThrows: true },
    { crypto: null },
  ])('does not exchange a ticket when link security checks fail for %j', (options) => {
    const page = runPage(options);
    expect(page.requests).toHaveLength(0);
    expect(page.createdBlobs).toHaveLength(0);
  });
});

describe('bootstrap ABI compatibility fence', () => {
  const compatFragment = '#ticket=' + ticket + '&' + CONTROLLED_NODE_ABI_PROFILE_FIELD + '=' + CONTROLLED_NODE_ABI_GLIBC217;

  it('sends compat in the body only and accepts explicit response acknowledgement', async () => {
    const page = runPage({ fragment: compatFragment });
    expect(page.requests[0]?.body).toBe('ticket=' + ticket + '&' + CONTROLLED_NODE_ABI_PROFILE_FIELD + '=' + CONTROLLED_NODE_ABI_GLIBC217);
    const enrollment = { ...payload.enrollment, abiProfile: CONTROLLED_NODE_ABI_GLIBC217 };
    page.requests[0]!.finish(200, { ...payload, abiProfile: CONTROLLED_NODE_ABI_GLIBC217, enrollment });
    (await getRequest(page, 1)).finish(200, bytes.buffer);
    expect(await readDownload(page)).toEqual(Buffer.concat([bytes, encodeEnrollmentTrailer(enrollment)]));
  });

  it.each([undefined, 'unknown', CONTROLLED_NODE_ABI_MODERN])('rejects a mismatched ABI acknowledgement %j', async (abiProfile) => {
    const page = runPage({ fragment: compatFragment });
    page.requests[0]!.finish(200, { ...payload, abiProfile });
    await vi.waitFor(() => expect(page.elements.get('download-status')?.textContent).toContain('incompatible'));
    expect(page.requests).toHaveLength(1);
  });

  it.each([
    '',
    'unknown',
    CONTROLLED_NODE_ABI_GLIBC217 + '&' + CONTROLLED_NODE_ABI_PROFILE_FIELD + '=' + CONTROLLED_NODE_ABI_GLIBC217,
  ])('rejects a malformed or duplicate fragment ABI %j', (profile) => {
    const page = runPage({ fragment: '#ticket=' + ticket + '&' + CONTROLLED_NODE_ABI_PROFILE_FIELD + '=' + profile });
    expect(page.requests).toHaveLength(0);
    expect(page.replaced).toHaveLength(1);
  });

  it('supports edge fragment ABI acknowledgement end-to-end', async () => {
    const edgeFragment = '#ticket=' + ticket + '&' + CONTROLLED_NODE_ABI_PROFILE_FIELD + '=' + CONTROLLED_NODE_ABI_EDGE;
    const page = runPage({ fragment: edgeFragment });
    expect(page.requests[0]?.body).toBe('ticket=' + ticket + '&' + CONTROLLED_NODE_ABI_PROFILE_FIELD + '=' + CONTROLLED_NODE_ABI_EDGE);
    const enrollment = { ...payload.enrollment, abiProfile: CONTROLLED_NODE_ABI_EDGE };
    page.requests[0]!.finish(200, { ...payload, abiProfile: CONTROLLED_NODE_ABI_EDGE, enrollment });
    (await getRequest(page, 1)).finish(200, bytes.buffer);
    expect(await readDownload(page)).toEqual(Buffer.concat([bytes, encodeEnrollmentTrailer(enrollment)]));
  });
});
