import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildAikvmConfig,
  buildSshArgs,
  classifyHtmlFingerprint,
  classifyKvmApiInfoPayload,
  classifyNanoKvmPayload,
  deriveAutoLanCidrs,
  expandTargets,
  mapRemoteArchToTarget,
  normalizeServerOrigin,
  parseCidr,
  parseCliArgs,
  probeSingleHost,
  provisionHost,
  redactSecrets,
  renderLinuxSystemdUnit,
  scanHosts,
  shellQuote,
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

    expect(expandTargets({ ips: ['192.0.2.10', '192.0.2.10'] }).ips).toEqual(['192.0.2.10']);
    expect(() => expandTargets({ ips: ['0.0.0.0'] })).toThrow(/forbidden_ip/);
    expect(() => expandTargets({ ips: ['255.255.255.255'] })).toThrow(/forbidden_ip/);
    expect(() => expandTargets({ ips: ['not-an-ip'] })).toThrow(/invalid_ip/);
  });

  it('rejects unsafe paths, unit names, ssh users, ports, host-key modes, concurrency, and raw secrets flags', () => {
    expect(validateRemotePath('/usr/local/bin/imcodes-edge', 'bin_dest')).toBe('/usr/local/bin/imcodes-edge');
    expect(() => validateRemotePath('/usr/local/bin/edge;rm -rf /', 'bin_dest')).toThrow(/invalid_bin_dest/);
    expect(() => validateRemotePath('/var/lib/../etc/passwd', 'state_dir')).toThrow(/invalid_state_dir/);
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

  it('matches crates/imcodes-edge systemd unit, aikvm.json, and architecture triple contracts', () => {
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

    const cfg = buildAikvmConfig({ detectedBackend: 'onekvm', httpUrl: 'https://192.168.1.50:443' });
    expect(cfg).toEqual({
      driver: 'onekvm',
      autoDiscover: false,
      allowInsecureTls: false,
      allowNonLoopback: false,
      allowedHosts: [],
      url: 'https://192.168.1.50:443',
    });

    const autoCfg = buildAikvmConfig({ detectedBackend: 'unknown', httpUrl: null });
    expect(autoCfg).toEqual({
      driver: 'auto',
      autoDiscover: true,
      allowInsecureTls: false,
      allowNonLoopback: false,
      allowedHosts: [],
    });
  });

  it('keeps script source free of hardcoded credentials, default password lists, and shell execution', () => {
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

describe('aikvm-lan-provision HTTP fingerprinting against loopback mock servers', () => {
  it('distinguishes One-KVM, PiKVM, NanoKVM, JetKVM, and non-KVM responses with bounded concurrency', async () => {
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
      const r1 = await probeSingleHost('127.0.0.1', {
        ports: [oneKvmSrv.port],
        sshPort: 22,
        timeoutMs: 500,
      });
      expect(r1).toMatchObject({ detectedBackend: 'onekvm', confidence: 'high', fingerprint: 'kvmd_api_info:onekvm' });

      const r2 = await probeSingleHost('127.0.0.1', {
        ports: [nanoSrv.port],
        sshPort: 22,
        timeoutMs: 500,
      });
      expect(r2).toMatchObject({ detectedBackend: 'nanokvm', confidence: 'high', fingerprint: 'nanokvm_api_vm_info' });

      const r3 = await probeSingleHost('127.0.0.1', {
        ports: [jetSrv.port],
        sshPort: 22,
        timeoutMs: 500,
      });
      expect(r3).toMatchObject({ detectedBackend: 'jetkvm', confidence: 'medium', httpTitle: 'JetKVM' });

      const r4 = await probeSingleHost('127.0.0.1', {
        ports: [nginxSrv.port],
        sshPort: 22,
        timeoutMs: 500,
      });
      expect(r4).toMatchObject({ detectedBackend: 'unknown', confidence: 'none', httpTitle: 'Welcome to nginx' });
    } finally {
      await Promise.all([oneKvmSrv.close(), nanoSrv.close(), jetSrv.close(), nginxSrv.close()]);
    }
  });

  it('bounds concurrency and isolates per-host probe errors', async () => {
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
        if (url.includes('127.0.0.3')) {
          throw new Error('simulated_failure');
        }
        return { ok: false, status: null, contentType: '', body: '', error: 'timeout' };
      },
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toHaveLength(5);
    expect(results[2].error).toBe('simulated_failure');
    expect(results[0].error).toBe('unreachable');
  });
});

describe('aikvm-lan-provision safe SSH provisioning flow', () => {
  it('defaults to --dry-run with zero SSH calls and skips already-provisioned hosts without --force', async () => {
    let sshCalls = 0;
    const host = { ip: '192.168.1.50', detectedBackend: 'onekvm', sshOpen: true, httpUrl: 'https://192.168.1.50:443' };

    const dry = await provisionHost(host, {
      apply: false,
      sshExec: async () => {
        sshCalls += 1;
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    expect(dry.status).toBe('planned');
    expect(dry.action).toBe('dry_run');
    expect(sshCalls).toBe(0);

    const skipped = await provisionHost(host, {
      apply: true,
      sshUser: 'root',
      sshExec: async () => {
        sshCalls += 1;
        return { code: 0, stdout: 'armv7l\nBIN=1\nUNIT=1\nCRED=1\nACTIVE=active\n', stderr: '' };
      },
    });
    expect(skipped).toMatchObject({ status: 'skipped', reason: 'already_provisioned', arch: 'armv7l' });
    expect(sshCalls).toBe(1);

    const badArch = await provisionHost(host, {
      apply: true,
      sshUser: 'root',
      sshExec: async () => ({ code: 0, stdout: 'mips64\nBIN=0\nUNIT=0\nCRED=0\nACTIVE=inactive\n', stderr: '' }),
    });
    expect(badArch).toMatchObject({ status: 'skipped', reason: 'unsupported_arch:mips64' });
  });

  it('uploads matching arch binary with SHA-256 verification, writes aikvm.json/enroll/unit, cleans temp token, and redacts errors', async () => {
    const binDir = makeTempDir('aikvm-edge-bins-');
    const fakeBin = Buffer.from('#!/bin/sh\necho imcodes-edge\n');
    const sha256 = createHash('sha256').update(fakeBin).digest('hex');
    writeFileSync(join(binDir, 'imcodes-edge-linux-armv7'), fakeBin);

    const commands: Array<{ cmd: string; stdin?: string | Buffer }> = [];
    const secretToken = 'tok_super_secret_enroll_value';
    const sshPassword = 'pw_super_secret_value';

    const ok = await provisionHost(
      { ip: '192.168.1.60', detectedBackend: 'onekvm', sshOpen: true, httpUrl: 'https://192.168.1.60:443' },
      {
        apply: true,
        force: true,
        sshUser: 'root',
        sshPassword,
        edgeBinDir: binDir,
        enrollmentPayload: { serverUrl: 'https://app.im.codes', enrollToken: secretToken, abiProfile: 'edge' },
        sshExec: async ({ remoteCommand, stdin }: { remoteCommand: string; stdin?: string | Buffer }) => {
          commands.push({ cmd: remoteCommand, stdin });
          if (remoteCommand.startsWith('uname -m')) {
            return { code: 0, stdout: 'armv7l\nBIN=1\nUNIT=0\nCRED=0\nACTIVE=inactive\n', stderr: '' };
          }
          if (remoteCommand.includes('sha256sum')) {
            return { code: 0, stdout: `${sha256}\n`, stderr: '' };
          }
          if (remoteCommand.includes('systemctl is-active')) {
            return { code: 0, stdout: 'active\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );

    expect(ok).toMatchObject({
      status: 'ok',
      action: 'provisioned',
      arch: 'armv7l',
      rustTriple: 'armv7-unknown-linux-musleabihf',
      sha256,
      serviceActive: true,
    });
    // Token never appears in any remote command line
    for (const c of commands) {
      expect(c.cmd).not.toContain(secretToken);
      expect(c.cmd).not.toContain(sshPassword);
    }
    // Config, enroll temp cleanup, and canonical unit were written
    expect(commands.some((c) => c.cmd.includes('aikvm.json') && typeof c.stdin === 'string' && c.stdin.includes('"driver": "onekvm"'))).toBe(true);
    expect(commands.some((c) => c.cmd.includes('enroll.json') && c.cmd.startsWith('rm -f '))).toBe(true);
    expect(commands.some((c) => c.cmd.includes('edge-ctl.service') && typeof c.stdin === 'string' && c.stdin.includes('ExecStart=/usr/local/bin/imcodes-edge --headless'))).toBe(true);

    // SHA-256 mismatch aborts before touching destination binary and removes tmp upload
    const mismatchCmds: string[] = [];
    const mismatch = await provisionHost(
      { ip: '192.168.1.61', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        edgeBinDir: binDir,
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          mismatchCmds.push(remoteCommand);
          if (remoteCommand.startsWith('uname -m')) {
            return { code: 0, stdout: 'armv7l\nBIN=0\nUNIT=0\nCRED=0\nACTIVE=inactive\n', stderr: '' };
          }
          if (remoteCommand.includes('sha256sum')) {
            return { code: 0, stdout: `${'0'.repeat(64)}\n`, stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(mismatch).toMatchObject({ status: 'failed', reason: 'sha256_mismatch' });
    expect(mismatchCmds.some((c) => c.startsWith('rm -f '))).toBe(true);
    expect(mismatchCmds.some((c) => c.includes('mv -f ') && c.includes('/usr/local/bin/imcodes-edge'))).toBe(false);

    // Secret redaction on enroll failure + rollback on fresh install
    const failCmds: string[] = [];
    const enrollFail = await provisionHost(
      { ip: '192.168.1.62', detectedBackend: 'onekvm', sshOpen: true, httpUrl: null },
      {
        apply: true,
        sshUser: 'root',
        sshPassword,
        edgeBinDir: binDir,
        enrollmentPayload: { serverUrl: 'https://app.im.codes', enrollToken: secretToken, abiProfile: 'edge' },
        sshExec: async ({ remoteCommand }: { remoteCommand: string }) => {
          failCmds.push(remoteCommand);
          if (remoteCommand.startsWith('uname -m')) {
            return { code: 0, stdout: 'armv7l\nBIN=0\nUNIT=0\nCRED=0\nACTIVE=inactive\n', stderr: '' };
          }
          if (remoteCommand.includes('sha256sum')) {
            return { code: 0, stdout: `${sha256}\n`, stderr: '' };
          }
          if (remoteCommand.includes(' install ')) {
            return { code: 1, stdout: '', stderr: `failed with ${secretToken} and ${sshPassword}` };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(enrollFail).toMatchObject({ status: 'failed', reason: 'enroll_failed' });
    expect(enrollFail.error).not.toContain(secretToken);
    expect(enrollFail.error).not.toContain(sshPassword);
    expect(failCmds.some((c) => c === "rm -f '/usr/local/bin/imcodes-edge'")).toBe(true);

    // SSH argv uses array args cleanly without raw password flags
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
