import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCloudDocsCli } from '../../src/cli/cloud-docs.js';
import { getCloudDocsGuideText } from '../../src/cli/cloud-docs-guide.js';
import { handleWebCommand } from '../../src/daemon/command-handler.js';

describe('Cloud Docs inspect & ops CLI + daemon statOnly includeSha256', () => {
  let server: http.Server;
  let baseUrl: string;
  let workDir: string;
  let lastReq: { method: string; url: string; body: string } | null = null;
  let nextStatus = 200;
  let nextResponse: unknown = {};

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'cdoc-cli-ops-'));
    lastReq = null;
    nextStatus = 200;
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        lastReq = {
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          body: Buffer.concat(chunks).toString('utf8'),
        };
        res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(nextResponse));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(workDir, { recursive: true, force: true });
  });

  const authFlags = () => ['--server-url', baseUrl, '--server-id', 'srv-1', '--token', 'tok-1'];

  it('dispatches inspect and ops commands with canonical [CloudDoc: ...] citation and updates guide docs', async () => {
    nextResponse = {
      ok: true,
      doc: {
        id: 'cdoc_1234',
        userId: 'u1',
        folderId: null,
        name: 'Q4 Report.docx',
        ext: '.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: 1234,
        docVersion: 3,
        aiIndexMode: 'auto',
        aiSummary: '',
        aiSummarySource: 'auto',
        createdAt: 1,
        updatedAt: 2,
        lastOpenedAt: null,
      },
      role: 'editor',
      engine: 'officecli',
      mode: 'query',
      data: '/body/p[1] "Revenue"',
      truncated: false,
    };

    const inspectRes = await runCloudDocsCli([
      'inspect',
      'cdoc_1234',
      '--mode',
      'query',
      '--selector',
      'p',
      '--compact',
      '--find',
      'Revenue',
      '--fields',
      'font,size',
      ...authFlags(),
    ], { loadSharedMachineAuthority: async () => null });
    expect(inspectRes.stderr).toBe('');
    expect(inspectRes.exitCode).toBe(0);
    expect(lastReq?.method).toBe('POST');
    expect(lastReq?.url).toBe('/api/cloud-docs/cdoc_1234/inspect');
    expect(JSON.parse(lastReq!.body)).toEqual({
      mode: 'query',
      selector: 'p',
      find: 'Revenue',
      compact: true,
      fields: ['font', 'size'],
    });
    expect(inspectRes.stdout).toContain('[CloudDoc: Q4 Report.docx | id=cdoc_1234]');

    const opsFile = join(workDir, 'ops.json');
    await writeFile(opsFile, JSON.stringify([{ command: 'set', path: '/body/p[1]', props: { text: 'Updated' } }]), 'utf8');
    nextResponse = {
      ok: true,
      doc: { ...(nextResponse as { doc: Record<string, unknown> }).doc, docVersion: 4 },
      role: 'editor',
      engine: 'officecli',
      syncMode: 'phase1_batch',
      opsApplied: 1,
      bytesWritten: 1280,
      validation: { ok: true, warnings: [] },
    };

    const opsRes = await runCloudDocsCli([
      'ops',
      'cdoc_1234',
      '--ops-file',
      opsFile,
      '--version',
      '3',
      '--mediation',
      'live_or_save',
      '--idempotency-key',
      'idem_12345678',
      '--summary',
      'update header',
      ...authFlags(),
    ], { loadSharedMachineAuthority: async () => null });
    expect(opsRes.exitCode).toBe(0);
    expect(lastReq?.method).toBe('POST');
    expect(lastReq?.url).toBe('/api/cloud-docs/cdoc_1234/ops');
    expect(JSON.parse(lastReq!.body)).toEqual({
      ops: [{ command: 'set', path: '/body/p[1]', props: { text: 'Updated' } }],
      expectedVersion: 3,
      mediation: 'live_or_save',
      idempotencyKey: 'idem_12345678',
      summary: 'update header',
    });
    expect(opsRes.stdout).toContain('[CloudDoc: Q4 Report.docx | id=cdoc_1234]');

    // Unified --ops-json option + envelope mediation/idempotencyKey preservation
    const inlineOpsRes = await runCloudDocsCli([
      'ops',
      'cdoc_1234',
      '--ops-json',
      JSON.stringify({
        expectedVersion: 4,
        mediation: 'safe',
        idempotencyKey: 'env_key_abcdef',
        summary: 'from envelope',
        ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'Next' } }],
      }),
      ...authFlags(),
    ], { loadSharedMachineAuthority: async () => null });
    expect(inlineOpsRes.exitCode).toBe(0);
    expect(JSON.parse(lastReq!.body)).toEqual({
      ops: [{ command: 'add', parent: '/body', type: 'paragraph', props: { text: 'Next' } }],
      expectedVersion: 4,
      mediation: 'safe',
      idempotencyKey: 'env_key_abcdef',
      summary: 'from envelope',
    });

    // Legacy --no-validate skip option must be rejected
    const noValidateRes = await runCloudDocsCli([
      'ops',
      'cdoc_1234',
      '--ops-json',
      '[{"command":"set","path":"/body/p[1]","props":{"text":"No"}}]',
      '--no-validate',
      ...authFlags(),
    ], { loadSharedMachineAuthority: async () => null });
    expect(noValidateRes.exitCode).not.toBe(0);

    const indexGuide = getCloudDocsGuideText('index');
    expect(indexGuide.ok).toBe(true);
    if (indexGuide.ok) {
      expect(indexGuide.text).toContain('inspect');
      expect(indexGuide.text).toContain('ops');
    }
    const editGuide = getCloudDocsGuideText('edit');
    expect(editGuide.ok).toBe(true);
    if (editGuide.ok) {
      expect(editGuide.text).toContain('OfficeCLI');
      expect(editGuide.text).toContain('409 editor_session_active');
    }
  });

  it('daemon fs.read { statOnly: true, includeSha256: true } computes exact streaming SHA-256 hash', async () => {
    const filePath = join(workDir, 'hash-target.docx');
    const content = Buffer.from('PK\x03\x04streaming-hash-check-payload');
    await writeFile(filePath, content);
    const expectedHash = createHash('sha256').update(content).digest('hex');

    const sent: Array<Record<string, unknown>> = [];
    const fakeServerLink = {
      send: (msg: Record<string, unknown>) => sent.push(msg),
    };

    handleWebCommand(
      {
        type: 'fs.read',
        requestId: 'req-hash-1',
        path: filePath,
        statOnly: true,
        includeSha256: true,
      },
      fakeServerLink as unknown as Parameters<typeof handleWebCommand>[1],
    );

    const deadline = Date.now() + 3_000;
    while (sent.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(sent.length).toBe(1);
    expect(sent[0]).toMatchObject({
      type: 'fs.read_response',
      requestId: 'req-hash-1',
      status: 'ok',
      size: content.length,
      sha256: expectedHash,
    });
  });

  it('handles 202 outcome_unknown on ops --mediation live_or_save and checks op-status subcommand', async () => {
    nextStatus = 202;
    nextResponse = {
      ok: false,
      status: 'outcome_unknown',
      opId: 'op_p2_unknown_1',
      reconcilable: true,
      currentVersion: 4,
    };

    const opsRes = await runCloudDocsCli([
      'ops',
      'cdoc_1234',
      '--ops-json',
      JSON.stringify([{ command: 'set', path: '/Sheet1/B2', props: { value: 'LiveCell' } }]),
      '--mediation',
      'live_or_save',
      '--idempotency-key',
      'req_p2_live_01',
      '--json',
      ...authFlags(),
    ], { loadSharedMachineAuthority: async () => null });
    expect(opsRes.exitCode).toBe(0);
    const opsParsed = JSON.parse(opsRes.stdout) as { ok: boolean; status: string; opId: string; reconcilable: boolean };
    expect(opsParsed.ok).toBe(false);
    expect(opsParsed.status).toBe('outcome_unknown');
    expect(opsParsed.opId).toBe('op_p2_unknown_1');
    expect(opsParsed.reconcilable).toBe(true);
    expect(lastReq?.method).toBe('POST');

    nextStatus = 200;
    nextResponse = {
      ok: true,
      opId: 'op_p2_unknown_1',
      docId: 'cdoc_1234',
      status: 'reconciled_applied',
      expectedVersion: 4,
      createdAt: 100,
      updatedAt: 200,
    };
    const statusRes = await runCloudDocsCli(
      ['op-status', 'cdoc_1234', 'op_p2_unknown_1', '--json', ...authFlags()],
      { loadSharedMachineAuthority: async () => null },
    );
    expect(statusRes.exitCode).toBe(0);
    const statusParsed = JSON.parse(statusRes.stdout) as { ok: boolean; status: string; opId: string };
    expect(statusParsed.ok).toBe(true);
    expect(statusParsed.status).toBe('reconciled_applied');
    expect(statusParsed.opId).toBe('op_p2_unknown_1');
    expect(lastReq?.method).toBe('GET');
    expect(lastReq?.url).toContain('/api/cloud-docs/cdoc_1234/ops/op_p2_unknown_1');
  });
});
