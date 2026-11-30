import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('Dual Office Engine (ONLYOFFICE + Collabora) deployment config', () => {
  it('defines Collabora service overlay, exposes OFFICE_ENGINE in base compose, leaves selector unset in .env.example, and preserves Caddy routes', () => {
    const baseCompose = parse(readFileSync(join(repoRoot, 'docker-compose.yml'), 'utf8')) as {
      services: {
        server: { environment: Record<string, string> };
      };
    };
    expect(baseCompose.services.server.environment.OFFICE_ENGINE).toBe('${OFFICE_ENGINE:-}');
    expect(baseCompose.services.server.environment.COLLABORA_ENABLED).toBe('${COLLABORA_ENABLED:-false}');
    expect(baseCompose.services.server.environment.COLLABORA_WOPI_SECRET).toBe('${COLLABORA_WOPI_SECRET:-}');

    const collaboraCompose = parse(readFileSync(join(repoRoot, 'docker-compose.collabora.yml'), 'utf8')) as {
      services: {
        server: { environment: Record<string, string> };
        onlyoffice: { profiles: string[] };
        collabora: { image: string; environment: Record<string, string> };
      };
    };

    expect(collaboraCompose.services.collabora.image).toBe('collabora/code:latest');
    expect(collaboraCompose.services.collabora.environment.extra_params).toContain('--o:net.service_root=/collabora');
    expect(collaboraCompose.services.collabora.environment.extra_params).toContain('--o:ssl.termination=true');
    expect(collaboraCompose.services.onlyoffice.profiles).toContain('onlyoffice-disabled');
    expect(collaboraCompose.services.server.environment.OFFICE_ENGINE).toBe('collabora');
    expect(collaboraCompose.services.server.environment.COLLABORA_WOPI_HOST_URL).toBe('${COLLABORA_WOPI_HOST_URL:-http://server:${COLLABORA_WOPI_INTERNAL_PORT:-19139}}');
    expect(collaboraCompose.services.server.environment.COLLABORA_WOPI_INTERNAL_PORT).toBe('${COLLABORA_WOPI_INTERNAL_PORT:-19139}');
    expect(collaboraCompose.services.collabora.environment.aliasgroup1).toBe('https://${DOMAIN}:443,http://server:${COLLABORA_WOPI_INTERNAL_PORT:-19139}');
    expect(collaboraCompose.services.server.environment.COLLABORA_WOPI_SECRET).toBe('${COLLABORA_WOPI_SECRET:-}');
    expect(baseCompose.services.server.environment.COLLABORA_WOPI_INTERNAL_HOST).toBe('${COLLABORA_WOPI_INTERNAL_HOST:-0.0.0.0}');
    expect(baseCompose.services.server.environment.COLLABORA_WOPI_INTERNAL_PORT).toBe('${COLLABORA_WOPI_INTERNAL_PORT:-19139}');

    // Single-source port interpolation across custom and default COLLABORA_WOPI_INTERNAL_PORT
    const customEnv = { DOMAIN: 'docs.example.com', COLLABORA_WOPI_INTERNAL_PORT: '19250', COLLABORA_WOPI_HOST_URL: '' };
    const expandVars = (raw: string, envMap: Record<string, string>) => {
      const expandOnce = (s: string) => s.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_m, k, def) => {
        const val = envMap[k];
        return val && val.length > 0 ? val : (def ?? '');
      });
      return expandOnce(expandOnce(raw));
    };
    expect(expandVars(collaboraCompose.services.server.environment.COLLABORA_WOPI_HOST_URL, customEnv)).toBe('http://server:19250');
    expect(expandVars(collaboraCompose.services.collabora.environment.aliasgroup1, customEnv)).toBe('https://docs.example.com:443,http://server:19250');

    const caddy = readFileSync(join(repoRoot, 'Caddyfile'), 'utf8');
    expect(caddy).toContain('handle_path /onlyoffice/*');
    expect(caddy).toContain('handle /collabora/*');
    expect(caddy).toContain('reverse_proxy collabora:9980');

    const envExample = readFileSync(join(repoRoot, 'server/.env.example'), 'utf8');
    // OFFICE_ENGINE in .env.example must be blank so copying it does not override legacy ONLYOFFICE_ENABLED=true
    expect(envExample).toMatch(/^OFFICE_ENGINE=\s*$/m);
    expect(envExample).toContain('COLLABORA_ENABLED=true');
    expect(envExample).toContain('COLLABORA_ENABLED=false');
    expect(envExample).toContain('COLLABORA_WOPI_SECRET=');
    expect(envExample).toContain('COLLABORA_PUBLIC_URL=');
    expect(envExample).toContain('COLLABORA_INTERNAL_URL=');
    expect(envExample).toContain('COLLABORA_WOPI_HOST_URL=');
    expect(envExample).toContain('COLLABORA_WOPI_INTERNAL_PORT=19139');
  });

  it('setup-office.sh handles bidirectional switching, idempotent absence, hard failure when running old container stop fails, and ignores caller shell env', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'imcodes-setup-office-'));
    const bin = join(tmpRoot, 'bin');
    const project = join(tmpRoot, 'project');
    mkdirSync(bin, { recursive: true });
    mkdirSync(project, { recursive: true });
    const dockerLog = join(tmpRoot, 'docker.log');

    try {
      const fakeDocker = join(bin, 'docker');
      writeFileSync(
        fakeDocker,
        `#!/usr/bin/env bash
echo "OFFICE_ENGINE=\${OFFICE_ENGINE:-unset} :: $*" >> "${dockerLog}"
if [ "$1" = "compose" ] && [[ "$*" == *"ps -aq server"* ]]; then
  exit 0
fi
if [ "$1" = "compose" ] && [[ "$*" == *"ps -aq "* ]]; then
  svc="\${@: -1}"
  if [[ ",\${FAKE_ABSENT_SERVICES:-}," == *",$svc,"* ]]; then
    exit 0
  fi
  echo "cid-$svc"
  exit 0
fi
if [ "$1" = "compose" ] && [[ "$*" == *" stop "* ]]; then
  svc="\${@: -1}"
  if [[ ",\${FAKE_FAIL_STOP_SERVICES:-}," == *",$svc,"* ]]; then
    echo "Error response from daemon: cannot stop $svc" >&2
    exit 1
  fi
fi
exit 0
`,
      );
      chmodSync(fakeDocker, 0o755);

      const envPath = join(project, '.env');
      const composePath = join(project, 'docker-compose.yml');
      const caddyPath = join(project, 'Caddyfile');
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\nONLYOFFICE_ENABLED=true\n',
      );
      writeFileSync(
        composePath,
        'services:\n  server:\n    image: imcodes/server:latest\n  onlyoffice:\n    image: onlyoffice/documentserver:latest\n  caddy:\n    image: caddy:2-alpine\n',
      );
      writeFileSync(caddyPath, 'office.example.com {\n\treverse_proxy server:19138\n}\n');

      const envInoBefore = statSync(envPath).ino;
      const caddyInoBefore = statSync(caddyPath).ino;

      const scriptPath = join(repoRoot, 'scripts/setup-office.sh');

      // 1. Existing ONLYOFFICE -> switch to Collabora (with conflicting OFFICE_ENGINE=onlyoffice in caller shell)
      const resCollab = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OFFICE_ENGINE: 'onlyoffice' },
      });
      expect(resCollab.status, resCollab.stderr).toBe(0);
      expect(statSync(envPath).ino).toBe(envInoBefore);
      expect(statSync(caddyPath).ino).toBe(caddyInoBefore);

      const envAfterCollab = readFileSync(envPath, 'utf8');
      expect(envAfterCollab).toContain('OFFICE_ENGINE=collabora');
      expect(envAfterCollab).toContain('COLLABORA_ENABLED=true');
      expect(envAfterCollab).toContain('ONLYOFFICE_ENABLED=false');
      expect(readFileSync(caddyPath, 'utf8')).toContain('handle /collabora/*');
      expect(readFileSync(join(project, 'docker-compose.collabora.yml'), 'utf8')).toContain('collabora/code:latest');

      const log1 = readFileSync(dockerLog, 'utf8');
      expect(log1).toContain('OFFICE_ENGINE=collabora :: compose');
      expect(log1).toContain('stop onlyoffice');
      expect(log1).toContain('rm -f onlyoffice');
      expect(log1).toContain('up -d collabora server caddy');
      expect(log1).not.toContain('rm -f -v');
      expect(log1).not.toContain('down -v');

      // 2. Switch Collabora -> ONLYOFFICE (with conflicting OFFICE_ENGINE=collabora in caller shell)
      writeFileSync(dockerLog, '');
      const resOo = spawnSync(scriptPath, ['--engine=onlyoffice', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OFFICE_ENGINE: 'collabora' },
      });
      expect(resOo.status, resOo.stderr).toBe(0);
      const envAfterOo = readFileSync(envPath, 'utf8');
      expect(envAfterOo).toContain('OFFICE_ENGINE=onlyoffice');
      expect(envAfterOo).toContain('COLLABORA_ENABLED=false');
      expect(envAfterOo).toContain('ONLYOFFICE_ENABLED=true');

      const log2 = readFileSync(dockerLog, 'utf8');
      expect(log2).toContain('stop collabora');
      expect(log2).toContain('rm -f collabora');
      expect(log2).toContain('up -d onlyoffice server caddy');
      expect(log2).not.toContain('down -v');

      // 3. Switch -> none: stops and removes BOTH onlyoffice and collabora without removing volumes
      writeFileSync(dockerLog, '');
      const resNone = spawnSync(scriptPath, ['--engine=none', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OFFICE_ENGINE: 'collabora' },
      });
      expect(resNone.status, resNone.stderr).toBe(0);
      const envAfterNone = readFileSync(envPath, 'utf8');
      expect(envAfterNone).toContain('OFFICE_ENGINE=none');
      expect(envAfterNone).toContain('COLLABORA_ENABLED=false');
      expect(envAfterNone).toContain('ONLYOFFICE_ENABLED=false');

      const log3 = readFileSync(dockerLog, 'utf8');
      expect(log3).toContain('stop onlyoffice');
      expect(log3).toContain('rm -f onlyoffice');
      expect(log3).toContain('stop collabora');
      expect(log3).toContain('rm -f collabora');
      expect(log3).toContain('up -d server caddy');
      expect(log3).not.toContain('down -v');

      // 4. Absent deactivated container succeeds idempotently without invoking stop/rm
      writeFileSync(dockerLog, '');
      const resAbsent = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_ABSENT_SERVICES: 'onlyoffice' },
      });
      expect(resAbsent.status, resAbsent.stderr).toBe(0);
      const logAbsent = readFileSync(dockerLog, 'utf8');
      expect(logAbsent).not.toContain('stop onlyoffice');
      expect(logAbsent).toContain('up -d collabora server caddy');

      // 5. Failing to stop a running old container aborts engine switch loudly without starting new engine
      writeFileSync(dockerLog, '');
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\nOFFICE_ENGINE=onlyoffice\nONLYOFFICE_ENABLED=true\nCOLLABORA_ENABLED=false\n',
      );
      const resStopFail = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_FAIL_STOP_SERVICES: 'onlyoffice' },
      });
      expect(resStopFail.status).not.toBe(0);
      expect(resStopFail.stderr).toContain('failed to stop deactivated service');
      const logFail = readFileSync(dockerLog, 'utf8');
      expect(logFail).toContain('stop onlyoffice');
      expect(logFail).not.toContain('up -d collabora');
      expect(readFileSync(envPath, 'utf8')).toContain('OFFICE_ENGINE=onlyoffice');

      // 6. Never persists derivable default URLs; migrates previously auto-generated http://server:19139 on port change + rerun so all 3 compose places match
      const parseEnvFile = (raw: string): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eq = trimmed.indexOf('=');
          if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
        }
        return out;
      };
      const renderComposeWithEnv = (envFileRaw: string) => {
        const envMap = parseEnvFile(envFileRaw);
        const expand = (raw: string) => {
          let prev = '';
          let cur = raw;
          while (cur !== prev) {
            prev = cur;
            cur = cur
              .replace(/\$\{([A-Z0-9_]+)\}/g, (_m, k) => envMap[k] ?? '')
              .replace(/\$\{([A-Z0-9_]+):-([^{}]*)\}/g, (_m, k, def) => {
                const val = envMap[k];
                return val !== undefined && val.length > 0 ? val : def;
              });
          }
          return cur;
        };
        const collabDoc = parse(readFileSync(join(project, 'docker-compose.collabora.yml'), 'utf8')) as {
          services: {
            server: { environment: Record<string, string> };
            collabora: { environment: Record<string, string> };
          };
        };
        return {
          wopiInternalPort: expand(collabDoc.services.server.environment.COLLABORA_WOPI_INTERNAL_PORT),
          wopiHostUrl: expand(collabDoc.services.server.environment.COLLABORA_WOPI_HOST_URL),
          aliasgroup1: expand(collabDoc.services.collabora.environment.aliasgroup1),
          collaboraPublicUrl: expand(collabDoc.services.server.environment.COLLABORA_PUBLIC_URL),
        };
      };

      // 6a. Default install does not persist derivable defaults in .env
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\n',
      );
      const resDefault = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resDefault.status, resDefault.stderr).toBe(0);
      const envDefault = readFileSync(envPath, 'utf8');
      expect(envDefault).not.toContain('COLLABORA_WOPI_HOST_URL=');
      expect(envDefault).not.toContain('COLLABORA_PUBLIC_URL=');
      expect(renderComposeWithEnv(envDefault)).toEqual({
        wopiInternalPort: '19139',
        wopiHostUrl: 'http://server:19139',
        aliasgroup1: 'https://office.example.com:443,http://server:19139',
        collaboraPublicUrl: 'https://office.example.com/collabora',
      });

      // 6b. Migration: even if a prior install wrote COLLABORA_WOPI_HOST_URL=http://server:19139 into .env,
      // changing only COLLABORA_WOPI_INTERNAL_PORT=19250 and rerunning clears the stale default URL so all 3 rendered places use 19250.
      writeFileSync(
        envPath,
        `${envDefault.trimEnd()}\nCOLLABORA_WOPI_HOST_URL=http://server:19139\nCOLLABORA_WOPI_INTERNAL_PORT=19250\n`,
      );
      const resMigrated = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resMigrated.status, resMigrated.stderr).toBe(0);
      const envMigrated = readFileSync(envPath, 'utf8');
      expect(envMigrated).toContain('COLLABORA_WOPI_INTERNAL_PORT=19250');
      expect(envMigrated).not.toContain('COLLABORA_WOPI_HOST_URL=');
      expect(renderComposeWithEnv(envMigrated)).toEqual({
        wopiInternalPort: '19250',
        wopiHostUrl: 'http://server:19250',
        aliasgroup1: 'https://office.example.com:443,http://server:19250',
        collaboraPublicUrl: 'https://office.example.com/collabora',
      });

      // 6b-2. Migration from non-default custom port install (old install at 19250 persisted http://server:19250,
      // user updates ONLY COLLABORA_WOPI_INTERNAL_PORT=19260 and reruns -> all 3 rendered places move to 19260).
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\nOFFICE_ENGINE=collabora\nCOLLABORA_ENABLED=true\nONLYOFFICE_ENABLED=false\nCOLLABORA_WOPI_HOST_URL=http://server:19250\nCOLLABORA_WOPI_INTERNAL_PORT=19260\n',
      );
      const resCustomMigrated = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resCustomMigrated.status, resCustomMigrated.stderr).toBe(0);
      const envCustomMigrated = readFileSync(envPath, 'utf8');
      expect(envCustomMigrated).toContain('COLLABORA_WOPI_INTERNAL_PORT=19260');
      expect(envCustomMigrated).not.toContain('COLLABORA_WOPI_HOST_URL=');
      expect(renderComposeWithEnv(envCustomMigrated)).toEqual({
        wopiInternalPort: '19260',
        wopiHostUrl: 'http://server:19260',
        aliasgroup1: 'https://office.example.com:443,http://server:19260',
        collaboraPublicUrl: 'https://office.example.com/collabora',
      });

      // 6b-3. Explicit same-service override opt-in (COLLABORA_WOPI_HOST_URL_EXPLICIT=true) is respected cleanly
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\nCOLLABORA_WOPI_INTERNAL_PORT=19260\nCOLLABORA_WOPI_HOST_URL=http://server:19999\nCOLLABORA_WOPI_HOST_URL_EXPLICIT=true\n',
      );
      const resExplicitSameHost = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resExplicitSameHost.status, resExplicitSameHost.stderr).toBe(0);
      expect(readFileSync(envPath, 'utf8')).toContain('COLLABORA_WOPI_HOST_URL=http://server:19999');

      // 6c. Truly customized upstream URLs are preserved verbatim across port change + rerun
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\nCOLLABORA_WOPI_INTERNAL_PORT=19250\nCOLLABORA_WOPI_HOST_URL=https://custom-wopi.internal:9443\nCOLLABORA_PUBLIC_URL=https://custom-office.example.com/collabora\n',
      );
      const resCustomUpstream = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resCustomUpstream.status, resCustomUpstream.stderr).toBe(0);
      const envCustomUpstream = readFileSync(envPath, 'utf8');
      expect(envCustomUpstream).toContain('COLLABORA_WOPI_HOST_URL=https://custom-wopi.internal:9443');
      expect(envCustomUpstream).toContain('COLLABORA_PUBLIC_URL=https://custom-office.example.com/collabora');
      expect(renderComposeWithEnv(envCustomUpstream)).toEqual({
        wopiInternalPort: '19250',
        wopiHostUrl: 'https://custom-wopi.internal:9443',
        aliasgroup1: 'https://office.example.com:443,http://server:19250',
        collaboraPublicUrl: 'https://custom-office.example.com/collabora',
      });

      // 6d. Checks Compose's actual public PORT (real docker-compose.yml sets PORT: "19138", overriding misleading PORT=19200 in .env)
      writeFileSync(composePath, readFileSync(join(repoRoot, 'docker-compose.yml'), 'utf8'));
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPORT=19200\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\nCOLLABORA_WOPI_INTERNAL_PORT=19138\n',
      );
      const resConflictPort = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resConflictPort.status).not.toBe(0);
      expect(resConflictPort.stderr).toContain('conflicts with public PORT (19138)');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
