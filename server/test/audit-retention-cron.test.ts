import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import cron from 'node-cron';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('audit_log retention cron and Docker/Caddy log rotation config', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('schedules 90-day audit_log retention cron and configures Docker/Caddy log rotation & gzip compression', async () => {
    const scheduled: Array<{ expr: string; fn: () => void }> = [];
    const spy = vi.spyOn(cron, 'schedule').mockImplementation(((expr: string, fn: () => void) => {
      scheduled.push({ expr, fn });
      return { stop: vi.fn(), start: vi.fn() } as never;
    }) as never);

    const { scheduleCrons } = await import('../src/index.js');
    const db = {
      execute: vi.fn(async () => ({ rowCount: 0, rows: [] })),
    };
    scheduleCrons({ DB: db } as never);
    spy.mockRestore();

    const auditCron = scheduled.find((entry) => entry.expr === '0 3 * * *');
    expect(auditCron).toBeDefined();
    auditCron!.fn();
    await vi.waitFor(() => {
      expect(db.execute).toHaveBeenCalledWith(
        'DELETE FROM audit_log WHERE created_at < $1',
        [expect.any(Number)],
      );
    });
    const cutoffArg = db.execute.mock.calls.find(([sql]) => String(sql).includes('DELETE FROM audit_log'))?.[1]?.[0] as number;
    const ninetyDaysMs = 90 * 24 * 3600 * 1000;
    expect(Date.now() - cutoffArg).toBeGreaterThanOrEqual(ninetyDaysMs - 5_000);
    expect(Date.now() - cutoffArg).toBeLessThanOrEqual(ninetyDaysMs + 5_000);

    const repoRoot = resolve(import.meta.dirname, '../..');
    const compose = readFileSync(resolve(repoRoot, 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('driver: json-file');
    expect(compose).toContain('max-size:');
    expect(compose).toContain('max-file:');
    expect(compose).toContain('compress: "true"');
    for (const svc of ['postgres:', 'server:', 'onlyoffice:', 'caddy:', 'watchtower:']) {
      expect(compose).toContain(svc);
    }
    expect((compose.match(/logging:\s*\*default-logging/g) ?? []).length).toBeGreaterThanOrEqual(5);

    const collaboraCompose = readFileSync(resolve(repoRoot, 'docker-compose.collabora.yml'), 'utf8');
    expect(collaboraCompose).toContain('driver: json-file');
    expect(collaboraCompose).toContain('compress: "true"');

    const caddyfile = readFileSync(resolve(repoRoot, 'Caddyfile'), 'utf8');
    expect(caddyfile).toContain('output file /data/logs/access.log');
    expect(caddyfile).toContain('roll_size 50MiB');
    expect(caddyfile).toContain('roll_keep 10');
    expect(caddyfile).toContain('roll_keep_for 720h');
    expect(caddyfile).toContain('format filter');
    expect(caddyfile).toContain('wrap json');
    expect(caddyfile).toContain('request>uri regexp "((?:^/i|/doc-shares/(?:external|magic-invite)|/onlyoffice/(?:script|file|callback)|/cloud-docs/download|/team/join)/)[^/?]+|\\?.*$" "${1}"');
    expect(caddyfile).toContain('request>headers delete');
    expect(caddyfile).toContain('resp_headers>Set-Cookie delete');
    expect(caddyfile).toContain('resp_headers>Location delete');
  }, 20_000);
});
