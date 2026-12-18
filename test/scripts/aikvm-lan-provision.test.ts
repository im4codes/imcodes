import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildAikvmConfig,
  buildEnrollmentPayload,
  buildSshArgs,
  classifyHtmlFingerprint,
  classifyKvmApiInfoPayload,
  classifyNanoKvmPayload,
  defaultHttpGet,
  deriveAutoLanCidrs,
  ENROLLMENT_BLOB_MAGIC,
  ENROLLMENT_BLOB_VERSION,
  expandTargets,
  hasEmbeddedEnrollmentTrailer,
  inspectEmbeddedEnrollmentTrailer,
  main,
  mapRemoteArchToTarget,
  normalizeServerOrigin,
  parseCidr,
  parseCliArgs,
  probeSingleHost,
  provisionHost,
  redactSecrets,
  redactValue,
  renderLinuxSystemdUnit,
  scanHosts,
  shellQuote,
  validateKvmEndpointUrl,
  validatePorts,
  validateRemotePath,
  validateSshUser,
  validateStrictHostKeyChecking,
  validateUnitName,
} from '../../scripts/aikvm-lan-provision.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSyntheticEnrolledBinary(
  baseBytes: Buffer,
  payload: Record<string, unknown> | Buffer,
  { version = ENROLLMENT_BLOB_VERSION, bodyLenOverride }: { version?: number; bodyLenOverride?: number } = {},
): Buffer {
  const jsonBytes = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(bodyLenOverride ?? jsonBytes.length, 0);
  return Buffer.concat([baseBytes, jsonBytes, lenBuf, ENROLLMENT_BLOB_MAGIC, Buffer.from([version])]);
}

function startMockHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolveServer, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolveServer({
        server,
        port: addr.port,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('aikvm-lan-provision network boundaries and contract parity', () => {
  it('derives --auto-lan private IPv4 subnets capped at /24 and skips internal/public interfaces', () => {
    const cidrs = deriveAutoLanCidrs({
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }],
      eth0: [{ address: '10.20.30.40', family: 'IPv4', internal: false, cidr: '10.20.30.40/8' }],
      wlan0: [{ address: '192.168.50.12', family: 'IPv4', internal: false, cidr: '192.168.50.12/24' }],
      v6: [{ address: 'fe80::1', family: 'IPv6', internal: false, cidr: 'fe80::1/64' }],
      wan: [{ address: '203.0.113.5', family: 'IPv4', internal: false, cidr: '203.0.113.5/24' }],
      small: [{ address: '172.16.1.5', family: 'IPv4', internal: false, cidr: '172.16.1.5/28' }],
    });
    expect(cidrs).toEqual(['10.20.30.0/24', '192.168.50.0/24', '172.16.1.0/28']);
  });

  it('allows RFC1918/link-local/loopback CIDRs up to /22 and explicit single IPs, rejects public/oversized/invalid', () => {
    const c24 = parseCidr('192.168.10.5/24');
    expect(c24.network).toBe('192.168.10.0');
    expect(c24.ips.length).toBe(254);
    expect(parseCidr('10.0.0.0/22').totalAddresses).toBe(1024);
    expect(parseCidr('127.0.0.1/32').ips).toEqual(['127.0.0.1']);
    expect(parseCidr('169.254.1.0/30').ips).toEqual(['169.254.1.1', '169.254.1.2']);

    expect(() => parseCidr('8.8.8.0/24')).toThrow(/public_cidr_forbidden/);
    expect(() => parseCidr('172.15.255.0/24')).toThrow(/public_cidr_forbidden/);
    expect(() => parseCidr('172.32.0.0/24')).toThrow(/public_cidr_forbidden/);
    expect(() => parseCidr('192.169.0.0/24')).toThrow(/public_cidr_forbidden/);
    expect(() => parseCidr('10.0.0.0/7', { minPrefix: 0 })).toThrow(/public_cidr_forbidden/);
    expect(() => parseCidr('10.0.0.0/7')).toThrow(/cidr_too_large/);
    expect(() => parseCidr('10.0.0.0/21')).toThrow(/cidr_too_large/);
    expect(() => parseCidr('999.1.1.0/24')).toThrow(/invalid_cidr/);
    expect(() => parseCidr('192.168.1.0')).toThrow(/invalid_cidr/);

    expect(() =>
      expandTargets({
        cidrs: ['192.168.0.0/22', '192.168.4.0/24'],
      }),
    ).toThrow(/too_many_targets/);

    expect(expandTargets({ ips: ['192.0.2.10', '192.0.2.10'] })).toMatchObject({
      ips: ['192.0.2.10'],
      explicitIps: ['192.0.2.10'],
    });
    expect(() => expandTargets({ ips: ['0.0.0.0'] })).toThrow(/forbidden_ip/);
    expect(() => expandTargets({ ips: ['255.255.255.255'] })).toThrow(/forbidden_ip/);
    expect(() => expandTargets({ ips: ['not-an-ip'] })).toThrow(/invalid_ip/);
  });

  it('rejects unsafe paths (including shared system dirs), unit names, ssh users, ports, host-key modes, concurrency, and raw secret flags', () => {
    expect(validateRemotePath('/usr/local/bin/imcodes-edge', 'bin_dest')).toBe('/usr/local/bin/imcodes-edge');
    expect(() => validateRemotePath('/usr/local/bin/edge;rm -rf /', 'bin_dest')).toThrow(/invalid_bin_dest/);
    expect(() => validateRemotePath('/var/lib/../etc/passwd', 'state_dir')).toThrow(/invalid_state_dir/);
    expect(() => validateRemotePath('/var/lib', 'state_dir')).toThrow(/invalid_state_dir/);
    expect(() => validateRemotePath('/tmp', 'state_dir')).toThrow(/invalid_state_dir/);
    expect(() => validateRemotePath('/etc', 'state_dir')).toThrow(/invalid_state_dir/);
    expect(() => validateRemotePath('relative/path', 'state_dir')).toThrow(/invalid_state_dir/);

    expect(validateUnitName('edge-ctl.service')).toBe('edge-ctl.service');
    expect(() => validateUnitName('../evil.service')).toThrow(/invalid_unit_name/);
    expect(() => validateUnitName('edge-ctl')).toThrow(/invalid_unit_name/);

    expect(validateSshUser('root')).toBe('root');
    expect(() => validateSshUser('root;id')).toThrow(/invalid_ssh_user/);

    expect(validatePorts(['22', '80', '443', '8080'])).toEqual([22, 80, 443, 8080]);
    expect(() => validatePorts(['0'])).toThrow(/invalid_port/);
    expect(() => validatePorts(['70000'])).toThrow(/invalid_port/);

    expect(validateStrictHostKeyChecking('yes')).toBe('yes');
    expect(() => validateStrictHostKeyChecking('maybe')).toThrow(/invalid_strict_host_key_checking/);

    expect(normalizeServerOrigin('https://app.im.codes/')).toBe('https://app.im.codes');
    expect(normalizeServerOrigin('http://127.0.0.1:8080/api')).toBe('http://127.0.0.1:8080');
    expect(() => normalizeServerOrigin('http://example.com')).toThrow(/disallowed_server_scheme/);
    expect(() => normalizeServerOrigin('https://user:pass@app.im.codes')).toThrow(/credentials_in_url_forbidden/);

    expect(() => parseCliArgs(['--concurrency', '129'])).toThrow(/invalid_concurrency/);
    expect(() => parseCliArgs(['--timeout-ms', '50'])).toThrow(/invalid_timeout_ms/);
    expect(() => parseCliArgs(['--ssh-password', 'plaintext'])).toThrow(/unknown_option/);
    expect(() => parseCliArgs(['--enroll-token', 'plaintext'])).toThrow(/unknown_option/);
    expect(parseCliArgs(['--ip', '127.0.0.1']).apply).toBe(false);
    expect(parseCliArgs(['--ip', '127.0.0.1', '--confirm']).apply).toBe(true);
    expect(parseCliArgs(['--ip', '127.0.0.1', '--apply']).apply).toBe(true);
  });

  it('produces aikvm.json accepted by crates/imcodes-edge validate_kvm_endpoint_url policy', () => {
    // Discovered LAN box on standard port 443 omits LAN URL and relies on loopback autoDiscover.
    const lanStandardCfg = buildAikvmConfig({ detectedBackend: 'onekvm', httpUrl: 'https://192.168.1.50:443' });
    expect(lanStandardCfg).toEqual({
      driver: 'onekvm',
      autoDiscover: true,
      allowInsecureTls: false,
      allowNonLoopback: false,
      allowedHosts: [],
    });

    // Discovered LAN box on custom port 9090 maps local URL to loopback and passes SSRF check.
    const lanCustomCfg = buildAikvmConfig({ detectedBackend: 'onekvm', httpUrl: 'http://192.168.1.50:9090' });
    expect(lanCustomCfg.url).toBe('http://127.0.0.1:9090');
    expect(lanCustomCfg.autoDiscover).toBe(false);
    expect(validateKvmEndpointUrl(lanCustomCfg.url, lanCustomCfg)).toBe('http://127.0.0.1:9090');

    // Explicit non-loopback --kvm-url is rejected unless allowNonLoopback or allowedHosts permits it.
    expect(() =>
      buildAikvmConfig({ detectedBackend: 'onekvm' }, { kvmUrl: 'https://192.168.1.99:443' }),
    ).toThrow(/kvm_url_ssrf_blocked/);
    const explicitAllowed = buildAikvmConfig(
      { detectedBackend: 'onekvm' },
      { kvmUrl: 'https://192.168.1.99:443', allowedHosts: ['192.168.1.99'] },
    );
    expect(explicitAllowed.url).toBe('https://192.168.1.99');
    expect(validateKvmEndpointUrl(explicitAllowed.url, explicitAllowed)).toBe('https://192.168.1.99');

    const unit = renderLinuxSystemdUnit(
      '/usr/local/bin/imcodes-edge',
      '/var/lib/imcodes-node/credential.json',
      '/var/lib/imcodes-node',
    );
    const serviceRs = readFileSync(join(REPO_ROOT, 'crates/imcodes-edge/src/service.rs'), 'utf8');
    expect(serviceRs).toContain('ExecStart={bin} --headless --credential {cred} --state-dir {state}');
    expect(unit).toContain('[Unit]\nDescription=IM.codes Agent\nAfter=network-online.target\nWants=network-online.target');
    expect(unit).toContain('ExecStart=/usr/local/bin/imcodes-edge --headless --credential /var/lib/imcodes-node/credential.json --state-dir /var/lib/imcodes-node');
    expect(unit).toContain('WatchdogSec=180\nNotifyAccess=all\nKillMode=process\nMemoryAccounting=yes\nMemoryMax=2G\nTasksMax=2048\nOOMPolicy=continue');
    expect(unit).toContain('[Install]\nWantedBy=multi-user.target\n');

    expect(mapRemoteArchToTarget('armv7l')?.rustTriples[0]).toBe('armv7-unknown-linux-musleabihf');
    expect(mapRemoteArchToTarget('aarch64')?.rustTriples[0]).toBe('aarch64-unknown-linux-musl');
    expect(mapRemoteArchToTarget('x86_64')?.rustTriples[0]).toBe('x86_64-unknown-linux-musl');
    expect(mapRemoteArchToTarget('mips64')).toBeNull();
  });

  it('redacts structured JSON cleanly without breaking parsing and returns fixed error codes on malformed enroll files', () => {
    const dir = makeTempDir('aikvm-redact-');
    const numericPw = '123456';
    const quotedSecret = 'pw"with\\quote\nline';
    const structured = redactValue(
      {
        status: 'failed',
        httpStatus: 500,
        error: `bad auth ${numericPw} and ${quotedSecret} token=tok_abc_999`,
      },
      [numericPw, quotedSecret],
    );
    const jsonText = JSON.stringify(structured);
    const reparsed = JSON.parse(jsonText);
    expect(reparsed.httpStatus).toBe(500);
    expect(reparsed.error).not.toContain(numericPw);
    expect(reparsed.error).not.toContain(quotedSecret);
    expect(reparsed.error).not.toContain('tok_abc_999');

    const badEnrollPath = join(dir, 'bad-enroll.json');
    writeFileSync(badEnrollPath, '{"serverUrl":"https://app.im.codes","enrollToken":"SECRET_NEVER_ECHO');
    try {
      buildEnrollmentPayload({ enrollFile: badEnrollPath });
      expect.unreachable('expected enroll_file_invalid_json');
    } catch (err) {
      expect((err as Error).message).toBe('enroll_file_invalid_json');
      expect((err as Error).message).not.toContain('SECRET_NEVER_ECHO');
    }

    const src = readFileSync(join(REPO_ROOT, 'scripts/aikvm-lan-provision.mjs'), 'utf8');
    expect(src).not.toContain('execSync');
    expect(src).not.toContain('spawnSync');
    expect(src).not.toContain('NODE_TLS_REJECT_UNAUTHORIZED');
    expect(src).not.toMatch(/defaultPasswords|weakPasswords|['"](?:admin|root)['"][ \t]*[:=][ \t]*['"](?:admin|root|123456|password|pikvm)['"]/i);
    expect(redactSecrets('enrollToken=tok_super_secret password="pw123" custom=my-secret', ['my-secret'])).toBe(
      'enrollToken=[REDACTED] password="[REDACTED]" custom=[REDACTED]',
    );
    expect(shellQuote("/tmp/a'b")).toBe("'/tmp/a'\\''b'");
  });
});

describe('aikvm-lan-provision HTTP fingerprinting and bounded settlement', () => {
  it('distinguishes One-KVM, PiKVM, NanoKVM, JetKVM, and non-KVM responses', async () => {
    expect(
      classifyKvmApiInfoPayload({ ok: true, result: { meta: { server: { host: 'pikvm-lab' } }, system: { kvmd: { version: '4.0' } } } }),
    ).toMatchObject({ detectedBackend: 'pikvm', confidence: 'high' });
    expect(
      classifyKvmApiInfoPayload({ version: '2.0.1', capabilities: { hid: true } }),
    ).toMatchObject({ detectedBackend: 'onekvm', confidence: 'high' });
    expect(
      classifyNanoKvmPayload({ code: 0, data: { mdns: 'nanokvm', ip: '192.168.1.9' } }),
    ).toMatchObject({ detectedBackend: 'nanokvm', confidence: 'high' });
    expect(classifyHtmlFingerprint('<title>JetKVM Console</title>').match).toMatchObject({
      detectedBackend: 'jetkvm',
      confidence: 'medium',
    });

    const oneKvmSrv = await startMockHttpServer((req, res) => {
      if (req.url === '/api/info') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { kvmd: { version: '1.0' }, meta: { server: { host: 'one-kvm-box' } } } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const nanoSrv = await startMockHttpServer((req, res) => {
      if (req.url === '/api/vm/info') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { mdns: 'nano', ip: '127.0.0.1' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const jetSrv = await startMockHttpServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><head><title>JetKVM</title></head><body>ok</body></html>');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const nginxSrv = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>Welcome to nginx</title></head></html>');
    });

    try {
      expect(await probeSingleHost('127.0.0.1', { ports: [oneKvmSrv.port], sshPort: 22, timeoutMs: 500 })).toMatchObject({
        detectedBackend: 'onekvm',
        confidence: 'high',
        fingerprint: 'kvmd_api_info:onekvm',
      });
      expect(await probeSingleHost('127.0.0.1', { ports: [nanoSrv.port], sshPort: 22, timeoutMs: 500 })).toMatchObject({
        detectedBackend: 'nanokvm',
        confidence: 'high',
        fingerprint: 'nanokvm_api_vm_info',
      });
      expect(await probeSingleHost('127.0.0.1', { ports: [jetSrv.port], sshPort: 22, timeoutMs: 500 })).toMatchObject({
        detectedBackend: 'jetkvm',
        confidence: 'medium',
        httpTitle: 'JetKVM',
      });
      expect(await probeSingleHost('127.0.0.1', { ports: [nginxSrv.port], sshPort: 22, timeoutMs: 500 })).toMatchObject({
        detectedBackend: 'unknown',
        confidence: 'none',
        httpTitle: 'Welcome to nginx',
      });
    } finally {
      await Promise.all([oneKvmSrv.close(), nanoSrv.close(), jetSrv.close(), nginxSrv.close()]);
    }
  });

  it('settles promptly on aborted mid-response, slow-drip endless stream, and oversized streaming body', async () => {
    const abortSrv = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"partial":');
      setTimeout(() => res.socket?.destroy(), 15);
    });
    const dripTimers: NodeJS.Timeout[] = [];
    const dripSrv = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const timer = setInterval(() => {
        if (!res.destroyed) res.write('x');
      }, 15);
      dripTimers.push(timer);
      res.on('close', () => clearInterval(timer));
    });
    const floodSrv = await startMockHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<html><title>One-KVM</title>');
      res.write('A'.repeat(128 * 1024));
      // Intentionally do not call res.end().
    });

    try {
      const t0 = Date.now();
      const abortRes = await defaultHttpGet(`http://127.0.0.1:${abortSrv.port}/api/info`, 250);
      expect(abortRes.ok).toBe(false);
      expect(Date.now() - t0).toBeLessThan(200);

      const t1 = Date.now();
      const dripRes = await defaultHttpGet(`http://127.0.0.1:${dripSrv.port}/api/info`, 120);
      expect(dripRes.ok).toBe(false);
      expect(dripRes.error).toBe('timeout');
      expect(Date.now() - t1).toBeLessThan(400);

      const t2 = Date.now();
      const floodRes = await defaultHttpGet(`http://127.0.0.1:${floodSrv.port}/`, 500);
      expect(floodRes.ok).toBe(true);
      expect(floodRes.truncated).toBe(true);
      expect(floodRes.body.length).toBeLessThanOrEqual(64 * 1024);
      expect(Date.now() - t2).toBeLessThan(250);
    } finally {
      for (const timer of dripTimers) clearInterval(timer);
      await Promise.all([abortSrv.close(), dripSrv.close(), floodSrv.close()]);
    }
  });

  it('bounds concurrency and isolates per-host probe and provision exceptions', async () => {
    let active = 0;
    let peak = 0;
    const results = await scanHosts(['127.0.0.1', '127.0.0.2', '127.0.0.3', '127.0.0.4', '127.0.0.5'], {
      concurrency: 2,
      ports: [80],
      sshPort: 22,
      timeoutMs: 200,
      httpGet: async (url: string) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        if (url.includes('127.0.0.3')) throw new Error('simulated_failure');
        return { ok: false, status: null, contentType: '', body: '', error: 'timeout', truncated: false };
      },
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toHaveLength(5);
    expect(results[2].error).toBe('simulated_failure');
    expect(results[0].error).toBe('unreachable');

    // main() continues across hosts even when host 1 throws during provisioning.
    const seen: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    let captured = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      await main(['--ip', '192.168.1.10,192.168.1.11', '--apply', '--ssh-user', 'root', '--ssh-key', '/tmp/k', '--json'], {
        scanHosts: async () => [
          { ip: '192.168.1.10', detectedBackend: 'onekvm', confidence: 'high', sshOpen: true, httpUrl: null, httpStatus: null, httpTitle: null, fingerprint: null, sshBanner: null, error: null },
          { ip: '192.168.1.11', detectedBackend: 'onekvm', confidence: 'high', sshOpen: true, httpUrl: null, httpStatus: null, httpTitle: null, fingerprint: null, sshBanner: null, error: null },
        ],
        provisionHost: async (h: { ip: string }) => {
          seen.push(h.ip);
          if (h.ip === '192.168.1.10') throw new Error('boom');
          return { ip: h.ip, status: 'ok', action: 'provisioned' };
        },
      });
    } finally {
      process.stdout.write = origWrite;
    }
    expect(seen).toEqual(['192.168.1.10', '192.168.1.11']);
    const parsed = JSON.parse(captured);
    expect(parsed.actions[0]).toMatchObject({ ip: '192.168.1.10', status: 'failed', reason: 'provision_exception' });
    expect(parsed.actions[1]).toMatchObject({ ip: '192.168.1.11', status: 'ok' });
  });
});

describe('aikvm-lan-provision safe SSH provisioning, overwrite guards, enrollment, and rollback', () => {
  it('enforces explicit credentials, skips unrecognized batch hosts, and guards all written paths without --force', async () => {
    let sshCalls = 0;
    const kvmHost = { ip: '192.168.1.50', detectedBackend: 'onekvm', sshOpen: true, httpUrl: 'https://192.168.1.50:443' };
    const unknownHost = { ip: '192.168.1.51', detectedBackend: 'unknown', sshOpen: true, httpUrl: null };

    // dry-run -> zero SSH calls
    expect(await provisionHost(kvmHost, {
      apply: false,
      sshExec: async () => { sshCalls += 1; return { code: 0, stdout: '', stderr: '' }; },
    })).toMatchObject({ status: 'planned', action: 'dry_run' });
    expect(sshCalls).toBe(0);

    // --ssh-user alone (no --ssh-key or --ssh-password) -> zero SSH calls
    const noCred = await provisionHost(kvmHost, {
      apply: true,
      sshUser: 'root',
      sshExec: async () => { sshCalls += 1; return { code: 0, stdout: '', stderr: '' }; },
    });
    expect(noCred).toMatchObject({ status: 'skipped', reason: 'missing_ssh_credentials' });
    expect(noCred.nextStep).toContain('--ssh-key');
    expect(sshCalls).toBe(0);

    // Batch-discovered unknown SSH host -> zero SSH calls
    expect(await provisionHost(unknownHost, {
      apply: true,
      explicitTarget: false,
      sshUser: 'root',
      sshKey: '/tmp/key',
      sshExec: async () => { sshCalls += 1; return { code: 0, stdout: '', stderr: '' }; },
    })).toMatchObject({ status: 'skipped', reason: 'unrecognized_host' });
    expect(sshCalls).toBe(0);

    // Pre-existing aikvm.json only OR active service only OR legacy enroll.json only -> skipped without --force
    for (const extra of ['AIKVM=1', 'ACTIVE=active', 'LEGACY_ENROLL=1', 'IDENTITY=1', 'CRED=1', 'UNIT=1', 'BIN=1']) {
      let calls = 0;
      const base = ['ARCH=armv7l', 'BIN=0', 'UNIT=0', 'DEFAULT_UNIT=0', 'CRED=0', 'IDENTITY=0', 'AIKVM=0', 'LEGACY_ENROLL=0', 'STATE_EXISTS=1', 'ACTIVE=inactive'];
      const line = base.map((l) => (l.startsWith(`${extra.split('=')[0]}=`) ? extra : l)).join('\n');
      const res = await provisionHost(kvmHost, {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/key',
        sshExec: async () => {
          calls += 1;
          return { code: 0, stdout: `${line}\n`, stderr: '' };
        },
      });
      expect(res, extra).toMatchObject({ status: 'skipped', reason: 'already_provisioned' });
      expect(calls).toBe(1);
    }

    // Explicit --ip unknown Linux host IS eligible to probe
    const explicitUnknown = await provisionHost(unknownHost, {
      apply: true,
      explicitTarget: true,
      sshUser: 'root',
      sshKey: '/tmp/key',
      sshExec: async () => {
        sshCalls += 1;
        return { code: 0, stdout: 'ARCH=mips64\nBIN=0\nUNIT=0\nCRED=0\nACTIVE=inactive\n', stderr: '' };
      },
    });
    expect(explicitUnknown).toMatchObject({ status: 'skipped', reason: 'unsupported_arch:mips64' });
    expect(sshCalls).toBe(1);
  });

  it('handles clean binary unbound status, synthetic embedded-trailer binary stripping, same-FS staging, and isolated --service-dir', async () => {
    const binDir = makeTempDir('aikvm-edge-bins-');
    const cleanBin = Buffer.from('#!/bin/sh\necho clean-imcodes-edge\n');
    const cleanSha = createHash('sha256').update(cleanBin).digest('hex');
    writeFileSync(join(binDir, 'imcodes-edge-linux-armv7'), cleanBin);

    // 1. Clean binary without enrollment -> status pending_binding, bindingStatus unbound, staged in /usr/local/bin (NOT /tmp).
    const unboundCmds: string[] = [];
    const unboundRes = await provisionHost(
      { ip: '192.168.1.60', detectedBackend: 'onekvm', sshOpen: true, httpUrl: 'https://192.168.1.60:443' },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/id_ed25519',
        edgeBinDir: binDir,
        unitName: 'custom-kvm.service',
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          unboundCmds.push(remoteCommand);
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=1\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=1\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${cleanSha}\n`, stderr: '' };
          if (remoteCommand.includes('systemctl show')) {
            return { code: 0, stdout: 'ActiveState=active\nMainPID=4242\nExecMainStartTimestampMonotonic=999\nCRED_STATE=missing\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(unboundRes).toMatchObject({
      status: 'pending_binding',
      bindingStatus: 'unbound',
      serviceActive: true,
      serviceInstanceVerified: true,
      reason: 'not_bound',
    });
    expect(unboundCmds.some((c) => c.includes('/usr/local/bin/.imcodes-edge-stage-'))).toBe(true);
    expect(unboundCmds.some((c) => c.includes('/tmp/.imcodes-edge-'))).toBe(false);
    // Pre-existing stateDir must NOT be chmod 0700'd.
    expect(unboundCmds.some((c) => c.includes("chmod 0700 '/var/lib/imcodes-node'"))).toBe(false);

    // 2. Synthetic binary with valid embedded IMCODESENROLLv1 trailer MUST run install with isolated --service-dir and verify trailer stripped.
    const bundledBinDir = makeTempDir('aikvm-bundled-');
    const embeddedSecret = 'tok_embedded_secret_value';
    const bundledBin = makeSyntheticEnrolledBinary(cleanBin, {
      serverUrl: 'https://app.im.codes',
      enrollToken: embeddedSecret,
      abiProfile: 'edge',
    });
    expect(hasEmbeddedEnrollmentTrailer(bundledBin)).toBe(true);
    expect(inspectEmbeddedEnrollmentTrailer(bundledBin).state).toBe('valid');
    const bundledSha = createHash('sha256').update(bundledBin).digest('hex');
    writeFileSync(join(bundledBinDir, 'imcodes-edge-linux-armv7'), bundledBin);

    const bundledCmds: string[] = [];
    const bundledRes = await provisionHost(
      { ip: '192.168.1.61', detectedBackend: 'onekvm', sshOpen: true, httpUrl: 'https://192.168.1.61:443' },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/id_ed25519',
        edgeBinDir: bundledBinDir,
        unitName: 'custom-kvm.service',
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          bundledCmds.push(remoteCommand);
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=1\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${bundledSha}\n`, stderr: '' };
          if (remoteCommand.includes(' install ')) {
            return { code: 0, stdout: JSON.stringify({ ok: true, binaryPath: '/usr/local/bin/imcodes-edge', servicePath: '/tmp/svc/edge-ctl.service', remoteDesktopInstalled: false }), stderr: '' };
          }
          if (remoteCommand.includes('TRAILER=')) return { code: 0, stdout: 'TRAILER=0\n', stderr: '' };
          if (remoteCommand.includes('systemctl show')) {
            return { code: 0, stdout: 'ActiveState=active\nMainPID=5151\nExecMainStartTimestampMonotonic=1234\nCRED_STATE=claimed\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(bundledRes).toMatchObject({
      status: 'ok',
      bindingStatus: 'bound',
      embeddedEnrollment: true,
      serviceInstanceVerified: true,
      enrollmentState: 'redeemed',
      enrollmentCommitted: true,
    });
    expect(bundledCmds.some((c) => c.includes(' install ') && c.includes('--service-dir '))).toBe(true);
    expect(bundledCmds.some((c) => c.includes('TRAILER='))).toBe(true);
    for (const c of bundledCmds) expect(c).not.toContain(embeddedSecret);

    // 3. Invalid embedded trailer (bad version, bad length, broken JSON) MUST fail closed before locking/uploading.
    const badTrailerDir = makeTempDir('aikvm-bad-trailer-');
    for (const [label, bin, expectedReason] of [
      ['version', makeSyntheticEnrolledBinary(cleanBin, { serverUrl: 'https://app.im.codes', enrollToken: 'tok1' }, { version: 2 }), 'unsupported_trailer_version'],
      ['len-zero', makeSyntheticEnrolledBinary(cleanBin, { serverUrl: 'https://app.im.codes', enrollToken: 'tok1' }, { bodyLenOverride: 0 }), 'invalid_trailer_body_length'],
      ['len-overflow', makeSyntheticEnrolledBinary(cleanBin, { serverUrl: 'https://app.im.codes', enrollToken: 'tok1' }, { bodyLenOverride: 999999 }), 'invalid_trailer_body_length'],
      ['bad-json', makeSyntheticEnrolledBinary(cleanBin, Buffer.from('{"enrollToken":"BAD_TRAILER_SECRET')), 'invalid_trailer_json'],
    ] as const) {
      writeFileSync(join(badTrailerDir, 'imcodes-edge-linux-armv7'), bin);
      let writes = 0;
      const badRes = await provisionHost(
        { ip: '192.168.1.63', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
        {
          apply: true,
          sshUser: 'root',
          sshKey: '/tmp/id_ed25519',
          edgeBinDir: badTrailerDir,
          sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
            if (remoteCommand.includes('ARCH=')) {
              return {
                code: 0,
                stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
                stderr: '',
              };
            }
            writes += 1;
            return { code: 0, stdout: '', stderr: '' };
          },
        },
      );
      expect(badRes, label).toMatchObject({ status: 'failed', action: 'validate_binary', reason: expectedReason });
      expect(JSON.stringify(badRes)).not.toContain('BAD_TRAILER_SECRET');
      expect(writes).toBe(0);
    }

    // 4. Unclaimed credential is NOT reported as bound/ok; existing cred + embedded trailer reports reused_existing (enrollmentCommitted=false).
    const unclaimedRes = await provisionHost(
      { ip: '192.168.1.64', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        force: true,
        sshUser: 'root',
        sshKey: '/tmp/id_ed25519',
        edgeBinDir: bundledBinDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=1\nUNIT=1\nDEFAULT_UNIT=1\nCRED=1\nIDENTITY=1\nAIKVM=1\nLEGACY_ENROLL=0\nSTATE_EXISTS=1\nENABLED=enabled\nACTIVE=active\nMainPID=700\nExecMainStartTimestampMonotonic=100\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${bundledSha}\n`, stderr: '' };
          if (remoteCommand.includes(' install ')) return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
          if (remoteCommand.includes('TRAILER=')) return { code: 0, stdout: 'TRAILER=0\n', stderr: '' };
          if (remoteCommand.includes('systemctl show')) {
            return { code: 0, stdout: 'ActiveState=active\nMainPID=800\nExecMainStartTimestampMonotonic=200\nCRED_STATE=unclaimed\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(unclaimedRes).toMatchObject({
      status: 'pending_binding',
      bindingStatus: 'unclaimed',
      reason: 'credential_unclaimed',
      enrollmentState: 'reused_existing',
      enrollmentCommitted: false,
    });

    // 5. Exit-0 restart where service stayed ActiveState=failed or unchanged old PID triggers rollback (NOT pending_verification with deleted backup).
    const failedStartCmds: string[] = [];
    const failedStart = await provisionHost(
      { ip: '192.168.1.62', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        force: true,
        sshUser: 'root',
        sshKey: '/tmp/id_ed25519',
        edgeBinDir: bundledBinDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          failedStartCmds.push(remoteCommand);
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=1\nUNIT=1\nDEFAULT_UNIT=1\nCRED=1\nIDENTITY=1\nAIKVM=1\nLEGACY_ENROLL=0\nSTATE_EXISTS=1\nENABLED=enabled\nACTIVE=active\nMainPID=777\nExecMainStartTimestampMonotonic=555\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${bundledSha}\n`, stderr: '' };
          if (remoteCommand.includes(' install ')) return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
          if (remoteCommand.includes('TRAILER=')) return { code: 0, stdout: 'TRAILER=0\n', stderr: '' };
          if (remoteCommand.includes('systemctl show')) {
            return { code: 0, stdout: 'ActiveState=failed\nMainPID=0\nExecMainStartTimestampMonotonic=555\nCRED_STATE=claimed\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(failedStart).toMatchObject({
      status: 'failed',
      action: 'start_service',
      reason: 'service_activate_failed',
      rollbackStatus: 'ok',
    });
    expect(failedStartCmds.some((c) => c.startsWith('systemctl enable '))).toBe(true);
    expect(failedStartCmds.some((c) => c.startsWith('systemctl restart '))).toBe(true);
  });

  it('re-probes inside multi-resource locks so a racing install cannot be overwritten without --force', async () => {
    const binDir = makeTempDir('aikvm-race-');
    const cleanBin = Buffer.from('#!/bin/sh\necho race\n');
    const sha256 = createHash('sha256').update(cleanBin).digest('hex');
    writeFileSync(join(binDir, 'imcodes-edge-linux-armv7'), cleanBin);

    let probes = 0;
    let uploads = 0;
    const locks = new Set<string>();
    const res = await provisionHost(
      { ip: '192.168.1.80', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            probes += 1;
            if (probes === 1) {
              return {
                code: 0,
                stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
                stderr: '',
              };
            }
            // Another installer finished between pre-probe and lock acquisition!
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=1\nUNIT=1\nDEFAULT_UNIT=1\nCRED=1\nIDENTITY=1\nAIKVM=1\nLEGACY_ENROLL=0\nSTATE_EXISTS=1\nENABLED=enabled\nACTIVE=active\nMainPID=900\n',
              stderr: '',
            };
          }
          const lnMatch = remoteCommand.match(/ln -T '[^']+' '([^']+)'/);
          if (lnMatch) {
            if (locks.has(lnMatch[1])) return { code: 1, stdout: '', stderr: 'exists' };
            locks.add(lnMatch[1]);
            return { code: 0, stdout: '', stderr: '' };
          }
          const rmOwnerMatch = remoteCommand.match(/then rm -f '([^']+)'; else echo LOCK_NOT_OWNED/);
          if (rmOwnerMatch) {
            locks.delete(rmOwnerMatch[1]);
            return { code: 0, stdout: '', stderr: '' };
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${sha256}\n`, stderr: '' };
          uploads += 1;
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(res).toMatchObject({ status: 'skipped', reason: 'already_provisioned' });
    expect(probes).toBe(2);
    expect(uploads).toBe(0);
    expect(locks.size).toBe(0);

    // Incomplete locked probe fails closed without mutating.
    const incomplete = await provisionHost(
      { ip: '192.168.1.81', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            probes += 1;
            if (probes === 3) {
              return {
                code: 0,
                stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\n',
                stderr: '',
              };
            }
            return { code: 0, stdout: 'ARCH=armv7l\nBIN=0\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(incomplete).toMatchObject({ status: 'failed', reason: 'incomplete_probe_state' });
  });

  it('releases already-held locks on partial-lock exception without deleting foreign locks, and rolls back lost-receipt unit writes', async () => {
    const binDir = makeTempDir('aikvm-r3-');
    const cleanBin = Buffer.from('#!/bin/sh\necho r3\n');
    const sha256 = createHash('sha256').update(cleanBin).digest('hex');
    writeFileSync(join(binDir, 'imcodes-edge-linux-armv7'), cleanBin);

    // 1. Lock #1 succeeds, lock #2 throws AFTER creating nothing -> lock #1 released, retry succeeds.
    const lockOwners = new Map<string, string>();
    let lockAttempts = 0;
    const partialThrow = await provisionHost(
      { ip: '192.168.1.90', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          const mkMatch = remoteCommand.match(/printf '%s\\n' '([^']+)' > '[^']+' && .*ln -T '[^']+' '([^']+)'/);
          if (mkMatch) {
            lockAttempts += 1;
            const [, owner, lockPath] = mkMatch;
            if (lockAttempts === 2) {
              throw new Error('lock_ssh_drop');
            }
            lockOwners.set(lockPath, owner);
            return { code: 0, stdout: '', stderr: '' };
          }
          const relMatch = remoteCommand.match(/if test ! -e '([^']+)' && test ! -L '[^']+'; then exit 0; elif test -f '[^']+' && test ! -L '[^']+' && test "\$\(cat '[^']+' 2>\/dev\/null\)" = '([^']+)'/);
          if (relMatch) {
            const [, lockPath, owner] = relMatch;
            if (!lockOwners.has(lockPath)) return { code: 0, stdout: '', stderr: '' };
            if (lockOwners.get(lockPath) !== owner) return { code: 2, stdout: 'LOCK_NOT_OWNED\n', stderr: '' };
            lockOwners.delete(lockPath);
            return { code: 0, stdout: '', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(partialThrow).toMatchObject({ status: 'failed', action: 'lock', reason: 'device_locked' });
    expect(lockOwners.size).toBe(0);

    // 2. Foreign lock is NOT deleted when lock #2 fails with non-zero; warning reported cleanly.
    const foreignLockOwners = new Map<string, string>();
    let foreignAttempts = 0;
    let foreignPath = '';
    const foreignRes = await provisionHost(
      { ip: '192.168.1.91', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          const mkMatch = remoteCommand.match(/printf '%s\\n' '([^']+)' > '[^']+' && .*ln -T '[^']+' '([^']+)'/);
          if (mkMatch) {
            foreignAttempts += 1;
            const [, owner, lockPath] = mkMatch;
            if (foreignAttempts === 2) {
              foreignPath = lockPath;
              foreignLockOwners.set(lockPath, 'other-process-nonce');
              return { code: 1, stdout: '', stderr: 'ln: failed to create hard link: File exists' };
            }
            foreignLockOwners.set(lockPath, owner);
            return { code: 0, stdout: '', stderr: '' };
          }
          const relMatch = remoteCommand.match(/if test ! -e '([^']+)' && test ! -L '[^']+'; then exit 0; elif test -f '[^']+' && test ! -L '[^']+' && test "\$\(cat '[^']+' 2>\/dev\/null\)" = '([^']+)'/);
          if (relMatch) {
            const [, lockPath, owner] = relMatch;
            if (!foreignLockOwners.has(lockPath)) return { code: 0, stdout: '', stderr: '' };
            if (foreignLockOwners.get(lockPath) !== owner) return { code: 2, stdout: 'LOCK_NOT_OWNED\n', stderr: '' };
            foreignLockOwners.delete(lockPath);
            return { code: 0, stdout: '', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(foreignRes).toMatchObject({ status: 'failed', reason: 'device_locked', cleanupStatus: 'warning' });
    expect(foreignLockOwners.get(foreignPath)).toBe('other-process-nonce');
    expect(foreignLockOwners.size).toBe(1);

    // 3. Fresh install where write_unit commits remotely then drops receipt (exit 255):
    //    rollback removes unit, runs daemon-reload, verifies unit absent, and subsequent non-force retry succeeds cleanly.
    const fsState = { bin: false, aikvm: false, cred: false, identity: false, unit: false };
    let unitWriteCount = 0;
    const statefulExec = async ({ remoteCommand }: { remoteCommand: string }) => {
      if (remoteCommand.includes('ARCH=')) {
        return {
          code: 0,
          stdout: [
            'ARCH=armv7l',
            `BIN=${fsState.bin ? 1 : 0}`,
            `UNIT=${fsState.unit ? 1 : 0}`,
            'DEFAULT_UNIT=0',
            `CRED=${fsState.cred ? 1 : 0}`,
            `IDENTITY=${fsState.identity ? 1 : 0}`,
            `AIKVM=${fsState.aikvm ? 1 : 0}`,
            'LEGACY_ENROLL=0',
            'STATE_EXISTS=0',
            'ENABLED=disabled',
            'ACTIVE=inactive',
            'MainPID=0',
          ].join('\n') + '\n',
          stderr: '',
        };
      }
      if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${sha256}\n`, stderr: '' };
      if (remoteCommand.includes('mv -f') && remoteCommand.includes('/.aikvm-')) {
        fsState.aikvm = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (remoteCommand.includes('chmod 0755') && remoteCommand.includes("'/usr/local/bin/imcodes-edge'")) {
        fsState.bin = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (remoteCommand.includes('/etc/systemd/system/.edge-ctl.service-') && remoteCommand.includes('chmod 0644')) {
        unitWriteCount += 1;
        fsState.unit = true;
        if (unitWriteCount === 1) {
          // Simulate remote commit succeeded, then SSH connection dropped with exit 255.
          return { code: 255, stdout: '', stderr: 'connection reset' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
      if (remoteCommand === "rm -f '/usr/local/bin/imcodes-edge'") { fsState.bin = false; return { code: 0, stdout: '', stderr: '' }; }
      if (remoteCommand === "rm -f '/var/lib/imcodes-node/aikvm.json'") { fsState.aikvm = false; return { code: 0, stdout: '', stderr: '' }; }
      if (remoteCommand === "rm -f '/var/lib/imcodes-node/credential.json'") { fsState.cred = false; return { code: 0, stdout: '', stderr: '' }; }
      if (remoteCommand === "rm -f '/var/lib/imcodes-node/public-identity.json'") { fsState.identity = false; return { code: 0, stdout: '', stderr: '' }; }
      if (remoteCommand === "rm -f '/etc/systemd/system/edge-ctl.service'") { fsState.unit = false; return { code: 0, stdout: '', stderr: '' }; }
      if (remoteCommand.includes('test ! -e')) {
        const ok = !fsState.bin && !fsState.aikvm && !fsState.cred && !fsState.identity && !fsState.unit;
        return { code: ok ? 0 : 1, stdout: '', stderr: ok ? '' : 'leftover_file' };
      }
      if (remoteCommand.includes('systemctl show')) {
        return { code: 0, stdout: 'ActiveState=active\nMainPID=3333\nExecMainStartTimestampMonotonic=4444\nCRED_STATE=missing\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const lostReceipt = await provisionHost(
      { ip: '192.168.1.92', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      { apply: true, sshUser: 'root', sshKey: '/tmp/k', edgeBinDir: binDir, sshExec: statefulExec },
    );
    expect(lostReceipt).toMatchObject({ status: 'failed', reason: 'write_unit_failed', rollbackStatus: 'ok' });
    expect(fsState).toEqual({ bin: false, aikvm: false, cred: false, identity: false, unit: false });

    const retry = await provisionHost(
      { ip: '192.168.1.92', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      { apply: true, sshUser: 'root', sshKey: '/tmp/k', edgeBinDir: binDir, sshExec: statefulExec },
    );
    expect(retry).toMatchObject({ status: 'pending_binding', bindingStatus: 'unbound', serviceInstanceVerified: true });
    expect(fsState.unit).toBe(true);
    expect(fsState.bin).toBe(true);
  });

  it('publishes locks atomically via /bin/sh hard link so ulimit -f 0 leaves no permanent lock and foreign locks stay intact', async () => {
    const binDir = makeTempDir('aikvm-sh-lock-');
    const lockRoot = makeTempDir('aikvm-sh-lockroot-');
    const cleanBin = Buffer.from('#!/bin/sh\necho atomic\n');
    const sha256 = createHash('sha256').update(cleanBin).digest('hex');
    writeFileSync(join(binDir, 'imcodes-edge-linux-armv7'), cleanBin);

    const runSh = (cmd: string) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolveSh) => {
        execFile('/bin/sh', ['-c', cmd], { encoding: 'utf8' }, (err, stdout, stderr) => {
          resolveSh({
            code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
          });
        });
      });

    const remapToTmp = (cmd: string) =>
      cmd
        .replaceAll('/usr/local/bin', join(lockRoot, 'bin'))
        .replaceAll('/var/lib', join(lockRoot, 'varlib'))
        .replaceAll('/etc/systemd/system', join(lockRoot, 'systemd'));

    // 1. Inject `ulimit -f 0` on first lock publish: printf fails, NO fixed lock file created, tmpOwner cleaned.
    let injectedFail = false;
    const failedRun = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '") && !injectedFail) {
            injectedFail = true;
            return runSh(`ulimit -f 0; ${remapToTmp(remoteCommand)}`);
          }
          if (remoteCommand.includes("ln -T '") || remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(failedRun).toMatchObject({ status: 'failed', action: 'lock', reason: 'device_locked' });
    expect((failedRun as { cleanupWarnings?: string[] }).cleanupWarnings).toBeUndefined();
    expect(existsSync(join(lockRoot, 'systemd'))).toBe(true);
    expect(readdirSync(join(lockRoot, 'systemd'))).toEqual([]);
    expect(existsSync(join(lockRoot, 'bin'))).toBe(false);
    expect(existsSync(join(lockRoot, 'varlib'))).toBe(false);

    // 2. Retry immediately after fault clears -> acquires atomically, completes cleanly, and leaves zero locks/tmps.
    const retryRun = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '") || remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${sha256}\n`, stderr: '' };
          if (remoteCommand.includes('systemctl show')) {
            return { code: 0, stdout: 'ActiveState=active\nMainPID=1234\nExecMainStartTimestampMonotonic=5678\nCRED_STATE=missing\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(retryRun).toMatchObject({ status: 'pending_binding', bindingStatus: 'unbound', serviceInstanceVerified: true });
    expect(readdirSync(join(lockRoot, 'bin'))).toEqual([]);
    expect(readdirSync(join(lockRoot, 'varlib'))).toEqual([]);
    expect(readdirSync(join(lockRoot, 'systemd'))).toEqual([]);

    // 3. Pre-existing foreign lock file is preserved untouched on real /bin/sh collision.
    const foreignLockPath = join(lockRoot, 'systemd', '.edge-ctl.service.provision.lock');
    writeFileSync(foreignLockPath, 'foreign-owner\n');
    const collided = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '") || remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(collided).toMatchObject({ status: 'failed', action: 'lock', reason: 'device_locked', cleanupStatus: 'warning' });
    expect(readFileSync(foreignLockPath, 'utf8')).toBe('foreign-owner\n');
    expect(readdirSync(join(lockRoot, 'bin'))).toEqual([]);
    expect(readdirSync(join(lockRoot, 'varlib'))).toEqual([]);

    // 4. Pre-existing directory lock (legacy layout) is rejected without descending into it or entering locked re-probe.
    rmSync(foreignLockPath);
    mkdirSync(foreignLockPath);
    const foreignDirOwner = join(foreignLockPath, 'owner');
    writeFileSync(foreignDirOwner, 'legacy-dir-owner\n');
    let dirProbes = 0;
    const dirCollided = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            dirProbes += 1;
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '") || remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(dirCollided).toMatchObject({ status: 'failed', action: 'lock', reason: 'device_locked', cleanupStatus: 'warning' });
    expect(dirProbes).toBe(1);
    expect(readdirSync(foreignLockPath)).toEqual(['owner']);
    expect(readFileSync(foreignDirOwner, 'utf8')).toBe('legacy-dir-owner\n');
    expect(readdirSync(join(lockRoot, 'bin'))).toEqual([]);
    expect(readdirSync(join(lockRoot, 'varlib'))).toEqual([]);

    // 5. Pre-existing symlink to a directory lock is rejected without following it or entering locked re-probe.
    rmSync(foreignLockPath, { recursive: true });
    const symlinkTargetDir = makeTempDir('aikvm-sym-target-');
    const symlinkTargetOwner = join(symlinkTargetDir, 'owner');
    writeFileSync(symlinkTargetOwner, 'sym-dir-owner\n');
    symlinkSync(symlinkTargetDir, foreignLockPath);
    let symDirProbes = 0;
    const symDirCollided = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            symDirProbes += 1;
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '") || remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(symDirCollided).toMatchObject({ status: 'failed', action: 'lock', reason: 'device_locked', cleanupStatus: 'warning' });
    expect(symDirProbes).toBe(1);
    expect(lstatSync(foreignLockPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(foreignLockPath)).toBe(symlinkTargetDir);
    expect(readdirSync(symlinkTargetDir)).toEqual(['owner']);
    expect(readFileSync(symlinkTargetOwner, 'utf8')).toBe('sym-dir-owner\n');
    expect(readdirSync(join(lockRoot, 'bin'))).toEqual([]);
    expect(readdirSync(join(lockRoot, 'varlib'))).toEqual([]);

    // 6. Pre-existing dangling symlink is rejected and left untouched.
    rmSync(foreignLockPath);
    const danglingTarget = join(symlinkTargetDir, 'missing-target');
    symlinkSync(danglingTarget, foreignLockPath);
    let danglingProbes = 0;
    const danglingCollided = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            danglingProbes += 1;
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '") || remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(danglingCollided).toMatchObject({ status: 'failed', action: 'lock', reason: 'device_locked', cleanupStatus: 'warning' });
    expect(danglingProbes).toBe(1);
    expect(lstatSync(foreignLockPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(foreignLockPath)).toBe(danglingTarget);
    rmSync(foreignLockPath);

    // 7a. Unsupported `ln -T` with no POSIX `link` utility fails closed with explicit error and zero leftover tmp files.
    const fakeBinDir = makeTempDir('aikvm-no-ln-t-');
    const fakeLn = join(fakeBinDir, 'ln');
    writeFileSync(fakeLn, "#!/bin/sh\necho \"ln: invalid option -- 'T'\" >&2\nexit 2\n");
    chmodSync(fakeLn, 0o755);
    for (const tool of ['mkdir', 'cat', 'rm']) {
      const resolvedTool = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
      symlinkSync(resolvedTool, join(fakeBinDir, tool));
    }
    let noLnTProbes = 0;
    const noLnTRes = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            noLnTProbes += 1;
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '")) {
            return runSh(`PATH='${fakeBinDir}'; export PATH; ${remapToTmp(remoteCommand)}`);
          }
          if (remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(noLnTRes).toMatchObject({ status: 'failed', action: 'lock', reason: 'device_locked' });
    expect((noLnTRes as { error?: string }).error).toContain('ln_no_target_directory_unsupported');
    expect((noLnTRes as { cleanupWarnings?: string[] }).cleanupWarnings).toBeUndefined();
    expect(noLnTProbes).toBe(1);
    expect(readdirSync(join(lockRoot, 'systemd'))).toEqual([]);
    expect(readdirSync(join(lockRoot, 'bin'))).toEqual([]);
    expect(readdirSync(join(lockRoot, 'varlib'))).toEqual([]);

    // 7b. Unsupported `ln -T` with an unsupported/applet-missing `link` stub also fails closed preserving ln error.
    const fakeLinkStub = join(fakeBinDir, 'link');
    writeFileSync(fakeLinkStub, "#!/bin/sh\necho \"link: applet not found\" >&2\nexit 127\n");
    chmodSync(fakeLinkStub, 0o755);
    const appletMissingRes = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '")) {
            return runSh(`PATH='${fakeBinDir}'; export PATH; ${remapToTmp(remoteCommand)}`);
          }
          if (remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(appletMissingRes).toMatchObject({ status: 'failed', action: 'lock', reason: 'device_locked' });
    expect((appletMissingRes as { error?: string }).error).toContain('ln_no_target_directory_unsupported');
    expect((appletMissingRes as { cleanupWarnings?: string[] }).cleanupWarnings).toBeUndefined();
    expect(readdirSync(join(lockRoot, 'systemd'))).toEqual([]);

    // 7c. macOS BSD `ln` (no `-T`) falls back cleanly to POSIX `link` while preserving all collision & ulimit invariants.
    const bsdLnDir = makeTempDir('aikvm-bsd-ln-');
    const bsdLn = join(bsdLnDir, 'ln');
    writeFileSync(
      bsdLn,
      '#!/bin/sh\necho "ln: illegal option -- T" >&2\necho "usage: ln [-s [-F] | -L | -P] [-f | -i] [-hnv] source_file [target_file]" >&2\nexit 1\n',
    );
    chmodSync(bsdLn, 0o755);
    const bsdRun = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '")) {
            return runSh(`PATH='${bsdLnDir}':"$PATH"; ${remapToTmp(remoteCommand)}`);
          }
          if (remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${sha256}\n`, stderr: '' };
          if (remoteCommand.includes('systemctl show')) {
            return { code: 0, stdout: 'ActiveState=active\nMainPID=1234\nExecMainStartTimestampMonotonic=5678\nCRED_STATE=missing\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(bsdRun).toMatchObject({ status: 'pending_binding', bindingStatus: 'unbound', serviceInstanceVerified: true });
    expect(readdirSync(join(lockRoot, 'systemd'))).toEqual([]);
    expect(readdirSync(join(lockRoot, 'bin'))).toEqual([]);
    expect(readdirSync(join(lockRoot, 'varlib'))).toEqual([]);

    // BSD `ln` + `link` still rejects dangling symlink without following it.
    symlinkSync(danglingTarget, foreignLockPath);
    const bsdDangling = await provisionHost(
      { ip: '192.168.1.95', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes("ln -T '")) {
            return runSh(`PATH='${bsdLnDir}':"$PATH"; ${remapToTmp(remoteCommand)}`);
          }
          if (remoteCommand.includes('LOCK_NOT_OWNED')) {
            return runSh(remapToTmp(remoteCommand));
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(bsdDangling).toMatchObject({ status: 'failed', action: 'lock', reason: 'device_locked', cleanupStatus: 'warning' });
    expect(lstatSync(foreignLockPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(foreignLockPath)).toBe(danglingTarget);
    rmSync(foreignLockPath);
  });

  it('rolls back bin/config/cred/identity/unit/service across enroll, write_unit, start_service, and reports rollback failure & enrollmentCommitted', async () => {
    const binDir = makeTempDir('aikvm-rb-');
    const fakeBin = Buffer.from('#!/bin/sh\necho rb\n');
    const sha256 = createHash('sha256').update(fakeBin).digest('hex');
    writeFileSync(join(binDir, 'imcodes-edge-linux-armv7'), fakeBin);
    const secretToken = 'tok_rb_secret_987';
    const sshPassword = 'pw_rb_secret_654';

    // Failure after enrollment succeeded (write_unit fails) -> full rollback + enrollmentCommitted: true
    const cmds: string[] = [];
    const unitFail = await provisionHost(
      { ip: '192.168.1.70', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        force: true,
        sshUser: 'root',
        sshPassword,
        edgeBinDir: binDir,
        enrollmentPayload: { serverUrl: 'https://app.im.codes', enrollToken: secretToken, abiProfile: 'edge' },
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          cmds.push(remoteCommand);
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=1\nUNIT=1\nDEFAULT_UNIT=1\nCRED=1\nIDENTITY=1\nAIKVM=1\nLEGACY_ENROLL=0\nSTATE_EXISTS=1\nENABLED=enabled\nACTIVE=active\nMainPID=100\nExecMainStartTimestampMonotonic=200\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${sha256}\n`, stderr: '' };
          if (remoteCommand.includes(' install ')) {
            return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
          }
          if (remoteCommand.includes('edge-ctl.service-') && remoteCommand.includes('chmod 0644')) {
            return { code: 1, stdout: '', stderr: `unit write failed ${secretToken} ${sshPassword}` };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(unitFail).toMatchObject({
      status: 'failed',
      reason: 'write_unit_failed',
      enrollmentCommitted: true,
      manualActionRequired: 'enrollment_may_have_been_redeemed_remotely',
      rollbackStatus: 'ok',
    });
    expect(unitFail.error).not.toContain(secretToken);
    expect(unitFail.error).not.toContain(sshPassword);
    expect(cmds.some((c) => c.includes('/.backup-') && c.includes('/bin'))).toBe(true);
    expect(cmds.some((c) => c.includes('/.backup-') && c.includes('/aikvm.json'))).toBe(true);
    expect(cmds.some((c) => c.includes('/.backup-') && c.includes('/credential.json'))).toBe(true);
    expect(cmds.some((c) => c.includes('/.backup-') && c.includes('/public-identity.json'))).toBe(true);
    expect(cmds.some((c) => c.includes('/.backup-') && c.includes('/unit'))).toBe(true);
    expect(cmds.some((c) => c.startsWith('systemctl enable '))).toBe(true);
    expect(cmds.some((c) => c.startsWith('systemctl restart '))).toBe(true);

    // Independent enabled=true/active=false preserved on rollback; thrown sshExec after mutation still rolls back; cleanup warning reported.
    const rbStateCmds: string[] = [];
    const thrownRes = await provisionHost(
      { ip: '192.168.1.73', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        force: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        enrollmentPayload: { serverUrl: 'https://app.im.codes', enrollToken: secretToken, abiProfile: 'edge' },
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          rbStateCmds.push(remoteCommand);
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=1\nUNIT=1\nDEFAULT_UNIT=1\nCRED=1\nIDENTITY=1\nAIKVM=1\nLEGACY_ENROLL=0\nSTATE_EXISTS=1\nENABLED=enabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${sha256}\n`, stderr: '' };
          if (remoteCommand.includes(' install ')) throw new Error(`ssh_drop_${secretToken}`);
          if (remoteCommand.includes('LOCK_NOT_OWNED')) return { code: 1, stdout: '', stderr: 'rmdir busy' };
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(thrownRes).toMatchObject({
      status: 'failed',
      reason: 'provision_exception',
      enrollmentState: 'may_have_been_redeemed',
      manualActionRequired: 'enrollment_may_have_been_redeemed_remotely',
      rollbackStatus: 'ok',
      cleanupStatus: 'warning',
    });
    expect(thrownRes.error).not.toContain(secretToken);
    expect(rbStateCmds.some((c) => c.startsWith('systemctl enable '))).toBe(true);
    expect(rbStateCmds.some((c) => c.startsWith('systemctl disable '))).toBe(false);
    expect(rbStateCmds.some((c) => c.startsWith('systemctl restart '))).toBe(false);

    // Rollback failure itself is reported explicitly and retains backupDir.
    const rbFail = await provisionHost(
      { ip: '192.168.1.71', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${sha256}\n`, stderr: '' };
          if (remoteCommand.includes('systemctl daemon-reload') && remoteCommand.includes('systemctl restart')) {
            return { code: 1, stdout: '', stderr: 'start boom' };
          }
          if (remoteCommand.startsWith('rm -f ') && remoteCommand.includes("'/etc/systemd/system/edge-ctl.service'")) return { code: 0, stdout: '', stderr: '' };
          if (remoteCommand.startsWith('systemctl stop ')) {
            return { code: 1, stdout: '', stderr: 'rollback boom' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(rbFail).toMatchObject({
      status: 'failed',
      reason: 'service_activate_failed',
      rollbackStatus: 'failed',
    });
    expect(rbFail.rollbackError).toContain('stop:rollback boom');
    expect(rbFail.backupRetainedAt).toContain('/.backup-');

    // SHA-256 mismatch aborts before mutating anything and cleans staged upload.
    const mismatchCmds: string[] = [];
    const mismatch = await provisionHost(
      { ip: '192.168.1.72', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshKey: '/tmp/k',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          mismatchCmds.push(remoteCommand);
          if (remoteCommand.includes('ARCH=')) {
            return {
              code: 0,
              stdout: 'ARCH=armv7l\nBIN=0\nUNIT=0\nDEFAULT_UNIT=0\nCRED=0\nIDENTITY=0\nAIKVM=0\nLEGACY_ENROLL=0\nSTATE_EXISTS=0\nENABLED=disabled\nACTIVE=inactive\nMainPID=0\n',
              stderr: '',
            };
          }
          if (remoteCommand.includes('sha256sum')) return { code: 0, stdout: `${'0'.repeat(64)}\n`, stderr: '' };
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(mismatch).toMatchObject({ status: 'failed', reason: 'sha256_mismatch' });
    expect(mismatchCmds.some((c) => c.startsWith('rm -f ') && c.includes('.imcodes-edge-stage-'))).toBe(true);
    expect(mismatchCmds.some((c) => c.includes('mv -f ') && c.includes('/usr/local/bin/imcodes-edge'))).toBe(false);

    // SSH argv uses array args cleanly without raw password flags.
    const sshArgs = buildSshArgs('192.168.1.60', {
      sshPort: 2222,
      sshUser: 'root',
      sshPassword,
      strictHostKeyChecking: 'yes',
      knownHosts: '/tmp/known_hosts',
      sshKey: '/tmp/id_ed25519',
    }, 'uname -m');
    expect(sshArgs.join(' ')).not.toContain(sshPassword);
    expect(sshArgs).toContain('StrictHostKeyChecking=yes');
    expect(sshArgs).toContain('2222');
  });
});
