import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function hasDockerComposePlugin(env: NodeJS.ProcessEnv = process.env): boolean {
  return spawnSync('docker', ['compose', 'version'], {
    encoding: 'utf8',
    timeout: 60_000,
    env,
  }).status === 0;
}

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
        collabora: { image: string; environment: Record<string, string>; volumes: string[] };
      };
    };

    expect(collaboraCompose.services.collabora.image).toBe('collabora/code:latest');
    expect(collaboraCompose.services.collabora.environment.extra_params).toContain('--o:net.service_root=/collabora');
    expect(collaboraCompose.services.collabora.environment.extra_params).toContain('--o:ssl.termination=true');
    expect(collaboraCompose.services.collabora.environment.extra_params).toContain('--o:welcome.enable=false');
    expect(collaboraCompose.services.collabora.environment.extra_params).not.toContain('home_mode.enable');
    expect(collaboraCompose.services.collabora.volumes).toContain(
      './deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro',
    );
    expect(collaboraCompose.services.collabora.volumes).toContain(
      './deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro',
    );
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
    expect(caddy).toContain('@collabora_cool_html');
    expect(caddy).toContain('@collabora_branding_pre');
    expect(caddy).toContain('@collabora_branding');
    expect(caddy).toContain('>Cache-Control "no-cache, must-revalidate"');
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
    expect(envExample).not.toContain('COLLABORA_HIDE_BRANDING');

    const brandingCss = readFileSync(join(repoRoot, 'deploy/collabora/branding-custom.css'), 'utf8');
    expect(brandingCss).toContain('Mozilla Public');
    expect(brandingCss).toContain('License, v. 2.0');
    expect(brandingCss).toContain('MPL-2.0');
    expect(brandingCss).toContain('#toolbar-logo');
    expect(brandingCss).toContain('#product-logo');
    expect(brandingCss).toContain('#integrator-logo');
    expect(brandingCss).not.toContain('.document-logo');
    expect(brandingCss).not.toContain('#document-header > a');
    expect(brandingCss).not.toContain('.iframe-welcome');
    expect(brandingCss).not.toContain('#iframe-welcome');

    const brandingJs = readFileSync(join(repoRoot, 'deploy/collabora/branding-custom.js'), 'utf8');
    expect(brandingJs).toContain('Mozilla Public');
    expect(brandingJs).toContain('License, v. 2.0');
    expect(brandingJs).toContain('MPL-2.0');
    expect(brandingJs).toContain('window.autoShowWelcome = false');
    expect(brandingJs).toContain('window.enableWelcomeMessage = false');

    // Browser context: stock vs custom branding welcome suppression
    const htmlSnippet = `<!DOCTYPE html><html><head></head><body>
      <input type="hidden" id="initial-variables" data-auto-show-welcome="true" data-enable-welcome-message="true" />
      <div id="document-header"><a class="document-logo" role="img"></a></div>
      <script>
        var init = document.getElementById('initial-variables');
        window.autoShowWelcome = init.dataset.autoShowWelcome === 'true';
        window.enableWelcomeMessage = init.dataset.enableWelcomeMessage === 'true';
      </script>
    </body></html>`;

    // Stock behavior: autoShowWelcome remains true
    const stockDom = new JSDOM(htmlSnippet, { runScripts: 'dangerously' });
    expect(stockDom.window.autoShowWelcome).toBe(true);
    expect(stockDom.window.enableWelcomeMessage).toBe(true);

    // Custom behavior: branding-custom.js overrides runtime window flags and updates initial-variables dataset
    const customDom = new JSDOM(htmlSnippet + `<script>${brandingJs}</script>`, { runScripts: 'dangerously' });
    expect(customDom.window.autoShowWelcome).toBe(false);
    expect(customDom.window.enableWelcomeMessage).toBe(false);
    const updatedInit = customDom.window.document.getElementById('initial-variables');
    expect(updatedInit?.dataset.autoShowWelcome).toBe('false');
    expect(updatedInit?.dataset.enableWelcomeMessage).toBe('false');
    expect(customDom.window.document.querySelector('.document-logo')).not.toBeNull();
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
if [ "$1" = "compose" ] && [[ "$*" == *" config"* ]]; then
  for arg in "$@"; do
    if [[ "$arg" == *".candidate."* ]] && [ -f "$arg" ]; then
      cand_mode="$(stat -c '%a' "$arg" 2>/dev/null || stat -f '%Lp' "$arg" 2>/dev/null || true)"
      echo "CANDIDATE_MODE=$cand_mode" >> "${dockerLog}"
    fi
  done
  if [[ "$*" == *"FAIL_CONFIG"* ]] || grep -q 'INVALID_YAML_TRIGGER' "$@" 2>/dev/null; then
    echo "yaml: syntax error" >&2
    exit 1
  fi
  echo "services:"
  echo "  collabora:"
  echo "    image: collabora/code:latest"
  echo "    environment:"
  echo "      extra_params: --o:welcome.enable=false"
  echo "    volumes:"
  echo "      - source: ./deploy/collabora/branding-custom.css"
  echo "        target: /usr/share/coolwsd/browser/dist/branding.css"
  echo "      - source: ./deploy/collabora/branding-custom.js"
  echo "        target: /usr/share/coolwsd/browser/dist/branding.js"
  if [ "\${FAKE_LARGE_COMPOSE_CONFIG:-0}" = "1" ]; then
    # Emit >128KB trailing compose config so any early-close grep -q under pipefail reliably hits SIGPIPE
    printf '  extra_pad:\n'
    awk 'BEGIN { for (i = 0; i < 1800; i++) printf "    KEY_%d: val_%d_%064d\\n", i, i, 0 }'
  fi
  exit 0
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

      // 6e. Large compose config output (>128KB after Collabora mounts) must not fail with SIGPIPE under set -euo pipefail
      writeFileSync(composePath, 'services:\n  server:\n    image: imcodes/server:latest\n  onlyoffice:\n    image: onlyoffice/documentserver:latest\n  caddy:\n    image: caddy:2-alpine\n');
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\n',
      );
      const resLargeConfig = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_LARGE_COMPOSE_CONFIG: '1' },
      });
      expect(resLargeConfig.status, resLargeConfig.stderr).toBe(0);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('setup-office.sh --engine=collabora installs branding assets and idempotently upgrades older overlays while preserving customizations', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'imcodes-setup-collab-'));
    const bin = join(tmpRoot, 'bin');
    const project = join(tmpRoot, 'project');
    mkdirSync(bin, { recursive: true });
    mkdirSync(project, { recursive: true });

    try {
      const dockerLog = join(tmpRoot, 'docker.log');
      const fakeDocker = join(bin, 'docker');
      writeFileSync(
        fakeDocker,
        `#!/usr/bin/env bash
LOG="${dockerLog}"
if [ "$1" = "compose" ] && [[ "$*" == *"ps -aq "* ]]; then
  exit 0
fi
if [ "$1" = "compose" ] && [[ "$*" == *" config"* ]]; then
  for arg in "$@"; do
    if [[ "$arg" == *".candidate."* ]] && [ -f "$arg" ]; then
      cand_mode="$(stat -c '%a' "$arg" 2>/dev/null || stat -f '%Lp' "$arg" 2>/dev/null || true)"
      echo "CANDIDATE_MODE=$cand_mode" >> "$LOG"
    fi
  done
  for arg in "$@"; do
    if [ -f "$arg" ] && grep -q 'INVALID_YAML_TRIGGER' "$arg" 2>/dev/null; then
      echo "yaml: syntax error" >&2
      exit 1
    fi
  done
  REAL_DOCKER="$(which -a docker 2>/dev/null | grep -Fv -- "$0" | head -n 1 || true)"
  if [ -n "$REAL_DOCKER" ] && [ -x "$REAL_DOCKER" ] && "$REAL_DOCKER" compose version >/dev/null 2>&1; then
    "$REAL_DOCKER" "$@"
    exit $?
  fi
  node -e '
    const fs = require("fs");
    const yaml = require("yaml");
    const args = process.argv.slice(1);
    let merged = { services: {} };
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-f" && args[i + 1]) {
        const doc = yaml.parse(fs.readFileSync(args[i + 1], "utf8"));
        if (doc && doc.services) Object.assign(merged.services, doc.services);
      }
    }
    console.log(yaml.stringify(merged));
  ' "$@"
  exit $?
fi
exit 0
`,
      );
      chmodSync(fakeDocker, 0o755);

      const scriptPath = join(repoRoot, 'scripts/setup-office.sh');
      const envPath = join(project, '.env');
      const composePath = join(project, 'docker-compose.yml');
      const caddyPath = join(project, 'Caddyfile');
      const collabComposePath = join(project, 'docker-compose.collabora.yml');
      const brandingCssPath = join(project, 'deploy/collabora/branding-custom.css');
      const brandingJsPath = join(project, 'deploy/collabora/branding-custom.js');
      const brandingPreJsPath = join(project, 'deploy/collabora/branding-pre.js');

      // 1. Fresh install in project directory
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\n',
      );
      writeFileSync(
        composePath,
        'services:\n  server:\n    image: imcodes/server:latest\n  onlyoffice:\n    image: onlyoffice/documentserver:latest\n  caddy:\n    image: caddy:2-alpine\n',
      );
      writeFileSync(caddyPath, 'office.example.com {\n\treverse_proxy server:19138\n}\n');

      const resFresh = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resFresh.status, resFresh.stderr).toBe(0);
      expect(existsSync(brandingCssPath)).toBe(true);
      expect(existsSync(brandingJsPath)).toBe(true);
      expect(existsSync(brandingPreJsPath)).toBe(true);
      const freshCaddy = readFileSync(caddyPath, 'utf8');
      expect(freshCaddy).toContain('@collabora_cool_html');
      expect(freshCaddy).toContain('@collabora_branding_pre');
      expect(freshCaddy).toContain('@collabora_branding');
      expect(freshCaddy).toContain('>Cache-Control "no-cache, must-revalidate"');

      // 1b. Legacy Caddyfile with basic handle /collabora/* block is upgraded in-place & idempotently
      const legacyCaddy = `office.example.com {
\thandle /collabora/* {
\t\treverse_proxy collabora:9980 {
\t\t\theader_up X-Forwarded-Proto {scheme}
\t\t\theader_up X-Forwarded-Host {host}
\t\t}
\t}
\treverse_proxy server:19138
}
`;
      writeFileSync(caddyPath, legacyCaddy);
      const legacyCaddyInode = statSync(caddyPath).ino;
      const resUpgradeCaddy = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resUpgradeCaddy.status, resUpgradeCaddy.stderr).toBe(0);
      expect(statSync(caddyPath).ino).toBe(legacyCaddyInode);
      const upgradedCaddy = readFileSync(caddyPath, 'utf8');
      expect(upgradedCaddy).toContain('@collabora_cool_html');
      expect(upgradedCaddy).toContain('@collabora_branding_pre');
      expect(upgradedCaddy).toContain('@collabora_branding');
      expect(upgradedCaddy).toContain('reverse_proxy server:19138');
      expect(upgradedCaddy).toContain('reverse_proxy collabora:9980');
      const resUpgradeCaddyRerun = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resUpgradeCaddyRerun.status, resUpgradeCaddyRerun.stderr).toBe(0);
      expect(readFileSync(caddyPath, 'utf8')).toBe(upgradedCaddy);

      // 1c. Legacy stock /collabora/* block inside a site with custom fallback & response headers preserves those customizations
      const customSiteWithStockHandle = `office.example.com {
\theader {
\t\tStrict-Transport-Security "max-age=31536000;"
\t}
\thandle /collabora/* {
\t\treverse_proxy collabora:9980 {
\t\t\theader_up X-Forwarded-Proto {scheme}
\t\t\theader_up X-Forwarded-Host {host}
\t\t}
\t}
\treverse_proxy custom-server:19199
}
`;
      writeFileSync(caddyPath, customSiteWithStockHandle);
      const resCustomFallback = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resCustomFallback.status, resCustomFallback.stderr).toBe(0);
      const migratedCustomFallback = readFileSync(caddyPath, 'utf8');
      expect(migratedCustomFallback).toContain('Strict-Transport-Security "max-age=31536000;"');
      expect(migratedCustomFallback).toContain('reverse_proxy custom-server:19199');
      expect(migratedCustomFallback).toContain('@collabora_cool_html');

      // 1d. Custom /collabora/* handler (custom upstream / TLS / extra header) is preserved verbatim with migration guidance
      const customHandlerCaddy = `office.example.com {
\thandle /collabora/* {
\t\theader X-Custom-Collabora "1"
\t\treverse_proxy https://custom-collabora.internal:9980 {
\t\t\theader_up X-Forwarded-Proto {scheme}
\t\t\ttransport http {
\t\t\t\ttls_insecure_skip_verify
\t\t\t}
\t\t}
\t}
\treverse_proxy server:19138
}
`;
      writeFileSync(caddyPath, customHandlerCaddy);
      const customHandlerInode = statSync(caddyPath).ino;
      const resPreserveCustom = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resPreserveCustom.status, resPreserveCustom.stderr).toBe(0);
      expect(statSync(caddyPath).ino).toBe(customHandlerInode);
      expect(readFileSync(caddyPath, 'utf8')).toBe(customHandlerCaddy);
      expect(resPreserveCustom.stderr).toContain('preserved custom /collabora/* handler');

      // 1e. Multi-site Caddyfile: already-migrated site is untouched while unmigrated legacy stock site is upgraded independently
      const multiSiteCaddy = `migrated.example.com {
${upgradedCaddy.split('\n').slice(1, -2).join('\n')}
}
legacy.example.com {
\thandle /collabora/* {
\t\treverse_proxy collabora:9980
\t}
\treverse_proxy server:19138
}
`;
      writeFileSync(caddyPath, multiSiteCaddy);
      const resMultiSite = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resMultiSite.status, resMultiSite.stderr).toBe(0);
      const multiSiteAfter = readFileSync(caddyPath, 'utf8');
      expect(multiSiteAfter.match(/^\s*@collabora_cool_html\s*\{/gm)?.length).toBe(2);
      const resMultiSiteRerun = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resMultiSiteRerun.status, resMultiSiteRerun.stderr).toBe(0);
      expect(readFileSync(caddyPath, 'utf8')).toBe(multiSiteAfter);

      // 1f. Comment braces (`# }`) and quoted braces inside custom /collabora/* handler do NOT corrupt brace depth;
      // custom block stays byte-identical while a sibling stock site in the same Caddyfile still upgrades cleanly.
      const commentAndQuotedBraceCaddy = `custom.example.com {
\thandle /collabora/* {
\t\treverse_proxy collabora:9980
\t\t# }
\t\theader X-Brace "foo } bar"
\t\theader X-Local setting
\t}
\treverse_proxy server:19138
}
stock.example.com {
\thandle /collabora/* {
\t\treverse_proxy collabora:9980 {
\t\t\theader_up X-Forwarded-Proto {scheme}
\t\t\theader_up X-Forwarded-Host {host}
\t\t}
\t}
\treverse_proxy server:19138
}
`;
      writeFileSync(caddyPath, commentAndQuotedBraceCaddy);
      const commentBraceInode = statSync(caddyPath).ino;
      const resCommentBrace = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resCommentBrace.status, resCommentBrace.stderr).toBe(0);
      expect(statSync(caddyPath).ino).toBe(commentBraceInode);
      expect(resCommentBrace.stderr).toContain('preserved custom /collabora/* handler');
      const commentBraceAfter = readFileSync(caddyPath, 'utf8');
      expect(commentBraceAfter).toContain('# }');
      expect(commentBraceAfter).toContain('header X-Brace "foo } bar"');
      expect(commentBraceAfter).toContain('header X-Local setting');
      expect(commentBraceAfter.match(/^\s*@collabora_cool_html\s*\{/gm)?.length).toBe(1);
      expect(commentBraceAfter.slice(0, commentBraceAfter.indexOf('stock.example.com'))).toBe(
        commentAndQuotedBraceCaddy.slice(0, commentAndQuotedBraceCaddy.indexOf('stock.example.com')),
      );

      // Standalone custom handler with `# }` only is preserved completely byte-for-byte
      const standaloneCustomWithCommentBrace = `custom-only.example.com {
\thandle /collabora/* {
\t\treverse_proxy collabora:9980
\t\t# }
\t\theader X-Local setting
\t}
\treverse_proxy server:19138
}
`;
      writeFileSync(caddyPath, standaloneCustomWithCommentBrace);
      const resStandaloneCommentBrace = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resStandaloneCommentBrace.status, resStandaloneCommentBrace.stderr).toBe(0);
      expect(readFileSync(caddyPath, 'utf8')).toBe(standaloneCustomWithCommentBrace);
      expect(resStandaloneCommentBrace.stderr).toContain('preserved custom /collabora/* handler');

      // 1g. Strict BSD-awk guard: reject any `awk -v var=...` containing literal newlines across BOTH
      // initial Caddyfile injection and legacy Caddyfile upgrade paths (reproduces macOS BSD awk failure).
      const realAwkRes = spawnSync('which', ['awk'], { encoding: 'utf8' });
      const realAwk = realAwkRes.stdout.trim() || '/usr/bin/awk';
      const bsdAwk = join(bin, 'awk');
      writeFileSync(
        bsdAwk,
        `#!/usr/bin/env bash
set -euo pipefail
check_val() {
  local v="$1"
  if [[ "$v" == *$'\\n'* ]]; then
    echo "awk: newline in string $v at source line 1" >&2
    exit 2
  fi
}
args=("$@")
i=0
while [ "$i" -lt "\${#args[@]}" ]; do
  a="\${args[$i]}"
  if [ "$a" = "-v" ] && [ $((i + 1)) -lt "\${#args[@]}" ]; then
    check_val "\${args[$((i + 1))]}"
    i=$((i + 2))
    continue
  elif [[ "$a" == -v* ]] && [ "\${#a}" -gt 2 ]; then
    check_val "\${a#-v}"
  fi
  i=$((i + 1))
done
exec "${realAwk}" "$@"
`,
      );
      chmodSync(bsdAwk, 0o755);

      // 1g-i: Initial Caddyfile injection under strict BSD awk
      writeFileSync(caddyPath, 'bsd.example.com {\n\treverse_proxy server:19138\n}\n');
      const bsdInjectInode = statSync(caddyPath).ino;
      const resBsdInject = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resBsdInject.status, resBsdInject.stderr).toBe(0);
      expect(statSync(caddyPath).ino).toBe(bsdInjectInode);
      const bsdInjectAfter = readFileSync(caddyPath, 'utf8');
      expect(bsdInjectAfter).toContain('@collabora_cool_html');
      expect(bsdInjectAfter).toContain('reverse_proxy server:19138');
      expect(bsdInjectAfter).toContain('reverse_proxy collabora:9980');

      // 1g-ii: Legacy Caddyfile upgrade under strict BSD awk (with backslash comment + tabs)
      const bsdLegacyCaddy = `bsd.example.com {
\t# keep backslash \\t literal comment
\thandle /collabora/* {
\t\treverse_proxy collabora:9980 {
\t\t\theader_up X-Forwarded-Proto {scheme}
\t\t\theader_up X-Forwarded-Host {host}
\t\t}
\t}
\treverse_proxy server:19138
}
`;
      writeFileSync(caddyPath, bsdLegacyCaddy);
      const bsdUpgradeInode = statSync(caddyPath).ino;
      const resBsdUpgrade = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resBsdUpgrade.status, resBsdUpgrade.stderr).toBe(0);
      expect(statSync(caddyPath).ino).toBe(bsdUpgradeInode);
      const bsdUpgradeAfter = readFileSync(caddyPath, 'utf8');
      expect(bsdUpgradeAfter).toContain('# keep backslash \\t literal comment');
      expect(bsdUpgradeAfter).toContain('@collabora_cool_html');
      expect(bsdUpgradeAfter).toContain('>Cache-Control "no-cache, must-revalidate"');

      // 1h. Literal backslash in TMPDIR (no awk -v path unescaping) & fail-closed block read guard
      const backslashTmpDir = join(tmpRoot, 'tmp\\tbackslash');
      mkdirSync(backslashTmpDir, { recursive: true });

      // 1h-i: Initial injection with literal \t in TMPDIR under strict BSD awk
      writeFileSync(caddyPath, 'backslash.example.com {\n\treverse_proxy server:19138\n}\n');
      chmodSync(caddyPath, 0o640);
      const bsInjectInode = statSync(caddyPath).ino;
      const resBsInject = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: backslashTmpDir },
      });
      expect(resBsInject.status, resBsInject.stderr).toBe(0);
      expect(statSync(caddyPath).ino).toBe(bsInjectInode);
      expect(statSync(caddyPath).mode & 0o777).toBe(0o640);
      const bsInjectAfter = readFileSync(caddyPath, 'utf8');
      expect(bsInjectAfter).toContain('@collabora_cool_html');
      expect(bsInjectAfter).toContain('reverse_proxy collabora:9980');
      expect(bsInjectAfter).toContain('reverse_proxy server:19138');

      // 1h-ii: Legacy upgrade with literal \t in TMPDIR under strict BSD awk
      writeFileSync(caddyPath, bsdLegacyCaddy);
      chmodSync(caddyPath, 0o640);
      const bsUpgradeInode = statSync(caddyPath).ino;
      const resBsUpgrade = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: backslashTmpDir },
      });
      expect(resBsUpgrade.status, resBsUpgrade.stderr).toBe(0);
      expect(statSync(caddyPath).ino).toBe(bsUpgradeInode);
      expect(statSync(caddyPath).mode & 0o777).toBe(0o640);
      const bsUpgradeAfter = readFileSync(caddyPath, 'utf8');
      expect(bsUpgradeAfter).toContain('# keep backslash \\t literal comment');
      expect(bsUpgradeAfter).toContain('@collabora_cool_html');
      expect(bsUpgradeAfter).toContain('>Cache-Control "no-cache, must-revalidate"');
      expect(bsUpgradeAfter).toContain('reverse_proxy collabora:9980');

      // 1h-iii: Fail-closed guard when COLLAB_BLOCK_FILE is unreadable or empty (never overwrite Caddyfile)
      const emptyBlockFile = join(tmpRoot, 'empty-block.caddy');
      writeFileSync(emptyBlockFile, '');
      writeFileSync(
        bsdAwk,
        `#!/usr/bin/env bash
set -euo pipefail
if [ -n "\${COLLAB_BLOCK_FILE:-}" ]; then
  export COLLAB_BLOCK_FILE="\${TEST_OVERRIDE_BLOCK_FILE:-/nonexistent/missing-block-file}"
fi
exec "${realAwk}" "$@"
`,
      );
      chmodSync(bsdAwk, 0o755);

      const injectBeforeFail = 'failclosed.example.com {\n\treverse_proxy server:19138\n}\n';
      for (const overridePath of [join(tmpRoot, 'nonexistent-block-file'), emptyBlockFile]) {
        writeFileSync(caddyPath, injectBeforeFail);
        const failInjectRes = spawnSync(scriptPath, ['--engine=collabora', project], {
          encoding: 'utf8',
          timeout: 10000,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            TEST_OVERRIDE_BLOCK_FILE: overridePath,
          },
        });
        expect(failInjectRes.status).not.toBe(0);
        expect(readFileSync(caddyPath, 'utf8')).toBe(injectBeforeFail);

        writeFileSync(caddyPath, bsdLegacyCaddy);
        const failUpgradeRes = spawnSync(scriptPath, ['--engine=collabora', project], {
          encoding: 'utf8',
          timeout: 10000,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            TEST_OVERRIDE_BLOCK_FILE: overridePath,
          },
        });
        expect(failUpgradeRes.status).not.toBe(0);
        expect(readFileSync(caddyPath, 'utf8')).toBe(bsdLegacyCaddy);
      }

      chmodSync(caddyPath, 0o644);
      rmSync(bsdAwk, { force: true });

      const parsedFresh = parse(readFileSync(collabComposePath, 'utf8')) as {
        services: {
          collabora: { environment: Record<string, string>; volumes: string[] };
        };
      };
      expect(parsedFresh.services.collabora.environment.extra_params).toContain('--o:welcome.enable=false');
      expect(parsedFresh.services.collabora.volumes).toContain(
        './deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro',
      );
      expect(parsedFresh.services.collabora.volumes).toContain(
        './deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro',
      );

      // 2. Legacy overlay upgrade with previous round variables & /tmp fallback target:
      // Project has older docker-compose.collabora.yml with COLLABORA_BRANDING_TARGET and COLLABORA_EXTRA_PARAMS
      const legacyOverlay = `services:
  server:
    environment:
      OFFICE_ENGINE: "collabora"
      ONLYOFFICE_ENABLED: "false"
      COLLABORA_ENABLED: "true"
      COLLABORA_PUBLIC_URL: "\${COLLABORA_PUBLIC_URL:-https://\${DOMAIN}/collabora}"
  collabora:
    image: collabora/code:latest
    restart: unless-stopped
    cap_add:
      - MKNOD
    environment:
      aliasgroup1: "https://\${DOMAIN}:443,http://server:\${COLLABORA_WOPI_INTERNAL_PORT:-19139}"
      server_name: "\${DOMAIN}"
      DONT_GEN_SSL_CERT: "true"
      extra_params: "--o:ssl.enable=false --o:ssl.termination=true --o:net.service_root=/collabora\${COLLABORA_EXTRA_PARAMS:-}"
    volumes:
      - ./deploy/collabora/branding-custom.css:\${COLLABORA_BRANDING_TARGET:-/tmp/collabora-branding.css}:ro
`;
      writeFileSync(collabComposePath, legacyOverlay);
      writeFileSync(
        envPath,
        'DOMAIN=office.example.com\nPOSTGRES_PASSWORD=pg\nJWT_SIGNING_KEY=jwt\nCOLLABORA_HIDE_BRANDING=true\nCOLLABORA_EXTRA_PARAMS=" --o:welcome.enable=false"\nCOLLABORA_BRANDING_TARGET=/tmp/foo\n',
      );

      const resUpgrade = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resUpgrade.status, resUpgrade.stderr).toBe(0);

      const parsedUpgraded = parse(readFileSync(collabComposePath, 'utf8')) as typeof parsedFresh;
      expect(parsedUpgraded.services.collabora.environment.extra_params).toContain('--o:welcome.enable=false');
      expect(parsedUpgraded.services.collabora.environment.extra_params).not.toContain('COLLABORA_EXTRA_PARAMS');
      expect(parsedUpgraded.services.collabora.volumes).toContain(
        './deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro',
      );
      expect(parsedUpgraded.services.collabora.volumes).toContain(
        './deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro',
      );
      expect(parsedUpgraded.services.collabora.volumes.some((v) => v.includes('/tmp'))).toBe(false);

      const envUpgraded = readFileSync(envPath, 'utf8');
      expect(envUpgraded).not.toContain('COLLABORA_HIDE_BRANDING=');
      expect(envUpgraded).not.toContain('COLLABORA_EXTRA_PARAMS=');
      expect(envUpgraded).not.toContain('COLLABORA_BRANDING_TARGET=');

      // 3. Single-quoted extra_params, comments, and user customization preservation:
      // Overlay uses single quotes, has misleading comments, custom fonts volume, and custom server env
      const customOverlay = `# Misleading comments that should not fool parser:
# extra_params: "--o:welcome.enable=false"
# volumes:
#   - ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro
services:
  server:
    environment:
      OFFICE_ENGINE: "collabora"
      USER_CUSTOM_FLAG: "active"
  collabora:
    image: collabora/code:latest
    volumes:
      - /custom/fonts:/usr/share/fonts:ro
    environment:
      server_name: "\${DOMAIN}"
      extra_params: '--o:ssl.enable=false --o:ssl.termination=true --o:net.service_root=/collabora --o:custom.tune=42'
`;
      writeFileSync(collabComposePath, customOverlay);
      const resCustom = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resCustom.status, resCustom.stderr).toBe(0);

      const parsedCustom = parse(readFileSync(collabComposePath, 'utf8')) as {
        services: {
          server: { environment: Record<string, string> };
          collabora: { environment: Record<string, string>; volumes: string[] };
        };
      };
      expect(parsedCustom.services.server.environment.USER_CUSTOM_FLAG).toBe('active');
      expect(parsedCustom.services.collabora.environment.extra_params).toContain('--o:custom.tune=42');
      expect(parsedCustom.services.collabora.environment.extra_params).toContain('--o:welcome.enable=false');
      expect(parsedCustom.services.collabora.volumes).toContain('/custom/fonts:/usr/share/fonts:ro');
      expect(parsedCustom.services.collabora.volumes).toContain(
        './deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro',
      );
      expect(parsedCustom.services.collabora.volumes).toContain(
        './deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro',
      );

      // 4. Idempotency on re-run:
      const beforeRerun = readFileSync(collabComposePath, 'utf8');
      const resRerun = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resRerun.status, resRerun.stderr).toBe(0);
      expect(readFileSync(collabComposePath, 'utf8')).toBe(beforeRerun);

      // 5. Folded scalar (>-) extra_params with inner quotes and tags, preserving 0600 file mode:
      const foldedOverlay = `services:
  server:
    environment:
      OFFICE_ENGINE: "collabora"
  collabora:
    image: collabora/code:latest
    environment:
      server_name: "\${DOMAIN}"
      extra_params: >-
        --o:ssl.enable=false
        --o:logging.file[@enable]="true"
        --o:server_name=example.test #tag
    volumes:
      - ./deploy/collabora/branding-custom.css:/tmp/legacy-branding.css:ro
`;
      writeFileSync(collabComposePath, foldedOverlay);
      chmodSync(collabComposePath, 0o600);

      const resFolded = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resFolded.status, resFolded.stderr).toBe(0);

      // Verify file mode 0600 is strictly preserved
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);

      const parsedFolded = parse(readFileSync(collabComposePath, 'utf8')) as {
        services: {
          collabora: { environment: Record<string, string>; volumes: string[] };
        };
      };
      expect(parsedFolded.services.collabora.environment.extra_params).toContain('--o:welcome.enable=false');
      expect(parsedFolded.services.collabora.environment.extra_params).toContain('--o:ssl.enable=false');
      expect(parsedFolded.services.collabora.environment.extra_params).toContain('--o:logging.file[@enable]="true"');
      expect(parsedFolded.services.collabora.environment.extra_params).toContain('--o:server_name=example.test #tag');
      expect(parsedFolded.services.collabora.volumes).toContain(
        './deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro',
      );
      expect(parsedFolded.services.collabora.volumes).toContain(
        './deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro',
      );

      // Verify re-running is idempotent and preserves 0600 mode
      const foldedContentBefore = readFileSync(collabComposePath, 'utf8');
      const resFoldedRerun = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resFoldedRerun.status, resFoldedRerun.stderr).toBe(0);
      expect(readFileSync(collabComposePath, 'utf8')).toBe(foldedContentBefore);
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);

      // 6. Single-quoted and double-quoted extra_params containing #tag with 0600 permission preservation:
      writeFileSync(dockerLog, '');
      const dqTagOverlay = `services:
  server:
    environment:
      OFFICE_ENGINE: "collabora"
  collabora:
    image: collabora/code:latest
    environment:
      extra_params: "--o:ssl.enable=false --o:server_name=example.test #tag" # external comment
    volumes:
      - ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro
      - ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro
`;
      writeFileSync(collabComposePath, dqTagOverlay);
      chmodSync(collabComposePath, 0o600);

      const resDq = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resDq.status, resDq.stderr).toBe(0);
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);
      expect(readFileSync(dockerLog, 'utf8')).toContain('CANDIDATE_MODE=600');

      const parsedDq = parse(readFileSync(collabComposePath, 'utf8')) as typeof parsedFolded;
      expect(parsedDq.services.collabora.environment.extra_params).toContain('--o:server_name=example.test #tag');
      expect(parsedDq.services.collabora.environment.extra_params).toContain('--o:welcome.enable=false');

      // Single-quoted #tag with 0600 mode
      writeFileSync(dockerLog, '');
      const sqTagOverlay = `services:
  server:
    environment:
      OFFICE_ENGINE: "collabora"
  collabora:
    image: collabora/code:latest
    environment:
      extra_params: '--o:ssl.enable=false --o:server_name=example.test #tag' # external comment
    volumes:
      - ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro
      - ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro
`;
      writeFileSync(collabComposePath, sqTagOverlay);
      chmodSync(collabComposePath, 0o600);

      const resSq = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resSq.status, resSq.stderr).toBe(0);
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);
      expect(readFileSync(dockerLog, 'utf8')).toContain('CANDIDATE_MODE=600');

      const parsedSq = parse(readFileSync(collabComposePath, 'utf8')) as typeof parsedFolded;
      expect(parsedSq.services.collabora.environment.extra_params).toContain('--o:server_name=example.test #tag');
      expect(parsedSq.services.collabora.environment.extra_params).toContain('--o:welcome.enable=false');

      // 7. Unquoted extra_params containing internal quotes with 0600 permission preservation:
      writeFileSync(dockerLog, '');
      const unquotedInnerQuotesOverlay = `services:
  server:
    environment:
      OFFICE_ENGINE: "collabora"
  collabora:
    image: collabora/code:latest
    environment:
      extra_params: --o:ssl.enable=false --o:logging.file[@enable]="true"
    volumes:
      - ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro
      - ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro
`;
      writeFileSync(collabComposePath, unquotedInnerQuotesOverlay);
      chmodSync(collabComposePath, 0o600);

      const resUnquoted = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resUnquoted.status, resUnquoted.stderr).toBe(0);
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);
      expect(readFileSync(dockerLog, 'utf8')).toContain('CANDIDATE_MODE=600');

      const unquotedMigratedContent = readFileSync(collabComposePath, 'utf8');
      expect(unquotedMigratedContent).toContain('extra_params: --o:ssl.enable=false --o:logging.file[@enable]="true" --o:welcome.enable=false');

      // Verify real Compose rendering when the Docker Compose plugin is available
      const canUseRealDockerCompose = hasDockerComposePlugin();
      if (canUseRealDockerCompose) {
        const resRender = spawnSync(
          'docker',
          ['compose', '-f', composePath, '-f', collabComposePath, 'config'],
          { encoding: 'utf8' },
        );
        expect(resRender.status, resRender.stderr).toBe(0);
        const parsedRender = parse(resRender.stdout) as typeof parsedFolded;
        expect(parsedRender.services.collabora.environment.extra_params).toBe(
          '--o:ssl.enable=false --o:logging.file[@enable]="true" --o:welcome.enable=false',
        );
      } else {
        const parsedLocal = parse(unquotedMigratedContent) as typeof parsedFolded;
        expect(parsedLocal.services.collabora.environment.extra_params).toBe(
          '--o:ssl.enable=false --o:logging.file[@enable]="true" --o:welcome.enable=false',
        );
      }

      // Re-running is idempotent and preserves 0600 mode
      const resUnquotedRerun = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resUnquotedRerun.status, resUnquotedRerun.stderr).toBe(0);
      expect(readFileSync(collabComposePath, 'utf8')).toBe(unquotedMigratedContent);
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);

      // 8. Quoted extra_params with trailing comment containing welcome param text:
      writeFileSync(dockerLog, '');
      const commentWithWelcomeOverlay = `services:
  server:
    environment:
      OFFICE_ENGINE: "collabora"
  collabora:
    image: collabora/code:latest
    environment:
      extra_params: "--o:ssl.enable=false" # can add --o:welcome.enable=false
    volumes:
      - ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro
      - ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro
`;
      writeFileSync(collabComposePath, commentWithWelcomeOverlay);
      chmodSync(collabComposePath, 0o600);

      const resComment = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resComment.status, resComment.stderr).toBe(0);
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);
      expect(readFileSync(dockerLog, 'utf8')).toContain('CANDIDATE_MODE=600');

      const commentMigratedContent = readFileSync(collabComposePath, 'utf8');
      expect(commentMigratedContent).toContain('extra_params: "--o:ssl.enable=false --o:welcome.enable=false" # can add --o:welcome.enable=false');

      // Verify real Compose rendering when the Docker Compose plugin is available
      if (canUseRealDockerCompose) {
        const resRender2 = spawnSync(
          'docker',
          ['compose', '-f', composePath, '-f', collabComposePath, 'config'],
          { encoding: 'utf8' },
        );
        expect(resRender2.status, resRender2.stderr).toBe(0);
        const parsedRender2 = parse(resRender2.stdout) as typeof parsedFolded;
        expect(parsedRender2.services.collabora.environment.extra_params).toBe(
          '--o:ssl.enable=false --o:welcome.enable=false',
        );
      } else {
        const parsedLocal2 = parse(commentMigratedContent) as typeof parsedFolded;
        expect(parsedLocal2.services.collabora.environment.extra_params).toBe(
          '--o:ssl.enable=false --o:welcome.enable=false',
        );
      }

      // Re-running is idempotent and preserves 0600 mode
      const resCommentRerun = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resCommentRerun.status, resCommentRerun.stderr).toBe(0);
      expect(readFileSync(collabComposePath, 'utf8')).toBe(commentMigratedContent);
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);

      // 9. Empty extra_params with trailing comment:
      writeFileSync(dockerLog, '');
      const emptyValCommentOverlay = `services:
  server:
    environment:
      OFFICE_ENGINE: "collabora"
  collabora:
    image: collabora/code:latest
    environment:
      extra_params: # additional coolwsd arguments
    volumes:
      - ./deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro
      - ./deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro
`;
      writeFileSync(collabComposePath, emptyValCommentOverlay);
      chmodSync(collabComposePath, 0o600);

      const resEmptyVal = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resEmptyVal.status, resEmptyVal.stderr).toBe(0);
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);
      expect(readFileSync(dockerLog, 'utf8')).toContain('CANDIDATE_MODE=600');

      const emptyValMigratedContent = readFileSync(collabComposePath, 'utf8');
      expect(emptyValMigratedContent).toContain('extra_params: --o:welcome.enable=false # additional coolwsd arguments');

      // Verify real Compose rendering: rendered value must be exactly '--o:welcome.enable=false'
      if (canUseRealDockerCompose) {
        const resRender3 = spawnSync(
          'docker',
          ['compose', '-f', composePath, '-f', collabComposePath, 'config'],
          { encoding: 'utf8' },
        );
        expect(resRender3.status, resRender3.stderr).toBe(0);
        const parsedRender3 = parse(resRender3.stdout) as typeof parsedFolded;
        expect(parsedRender3.services.collabora.environment.extra_params).toBe(
          '--o:welcome.enable=false',
        );
      } else {
        const parsedLocal3 = parse(emptyValMigratedContent) as typeof parsedFolded;
        expect(parsedLocal3.services.collabora.environment.extra_params).toBe(
          '--o:welcome.enable=false',
        );
      }

      // Re-running is idempotent and preserves 0600 mode
      const resEmptyValRerun = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resEmptyValRerun.status, resEmptyValRerun.stderr).toBe(0);
      expect(readFileSync(collabComposePath, 'utf8')).toBe(emptyValMigratedContent);
      expect(statSync(collabComposePath).mode & 0o777).toBe(0o600);

      // 10. Candidate validation failure preserves original compose file:
      const invalidOverlay = `services:
  server:
    environment:
      OFFICE_ENGINE: "collabora"
  collabora:
    image: collabora/code:latest
    environment:
      extra_params: "--o:ssl.enable=false"
      INVALID_YAML_TRIGGER: true
`;
      writeFileSync(collabComposePath, invalidOverlay);
      const resInvalid = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(resInvalid.status).not.toBe(0);
      expect(resInvalid.stderr).toContain('yaml: syntax error');
      expect(readFileSync(collabComposePath, 'utf8')).toBe(invalidOverlay);

      // Simulate a host docker binary whose compose plugin is unavailable (e.g. headless runner without ~/.docker/cli-plugins)
      const noComposeBin = join(tmpRoot, 'no-compose-bin');
      mkdirSync(noComposeBin, { recursive: true });
      const stubDocker = join(noComposeBin, 'docker');
      writeFileSync(
        stubDocker,
        `#!/usr/bin/env bash
if [ "$1" = "info" ]; then
  exit 0
fi
if [ "$1" = "compose" ]; then
  echo "docker: unknown command: docker compose" >&2
  exit 1
fi
exit 0
`,
      );
      chmodSync(stubDocker, 0o755);
      expect(hasDockerComposePlugin({ ...process.env, PATH: `${noComposeBin}:${process.env.PATH}` })).toBe(false);
      writeFileSync(collabComposePath, readFileSync(join(repoRoot, 'docker-compose.collabora.yml'), 'utf8'));
      const resNoComposePlugin = spawnSync(scriptPath, ['--engine=collabora', project], {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PATH: `${bin}:${noComposeBin}:${process.env.PATH}` },
      });
      expect(resNoComposePlugin.status, resNoComposePlugin.stderr).toBe(0);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('validates docker compose config schema with real compose files', () => {
    if (hasDockerComposePlugin()) {
      const res = spawnSync(
        'docker',
        ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.collabora.yml', 'config'],
        {
          cwd: repoRoot,
          encoding: 'utf8',
          env: { ...process.env, DOMAIN: 'test.example.com', POSTGRES_PASSWORD: 'pw', JWT_SIGNING_KEY: 'jwt' },
        },
      );
      expect(res.status, res.stderr).toBe(0);
      const parsed = parse(res.stdout) as {
        services: {
          server: { environment: Record<string, string> };
          collabora: {
            environment: Record<string, string>;
            volumes: Array<{ source: string; target: string; read_only: boolean }>;
          };
        };
      };
      expect(parsed.services.collabora.environment.extra_params).toContain('--o:welcome.enable=false');
      expect(parsed.services.collabora.environment.extra_params).not.toContain('home_mode.enable');
      const brandingCssMount = parsed.services.collabora.volumes.find(
        (v) => v.target === '/usr/share/coolwsd/browser/dist/branding.css',
      );
      expect(brandingCssMount).toBeDefined();
      expect(brandingCssMount?.read_only).toBe(true);

      const brandingJsMount = parsed.services.collabora.volumes.find(
        (v) => v.target === '/usr/share/coolwsd/browser/dist/branding.js',
      );
      expect(brandingJsMount).toBeDefined();
      expect(brandingJsMount?.read_only).toBe(true);
      return;
    }

    // Without the Docker Compose plugin, verify equivalent source-file structure and mounts.
    const baseCompose = parse(readFileSync(join(repoRoot, 'docker-compose.yml'), 'utf8')) as {
      services: { server: { environment: Record<string, string> } };
    };
    const collaboraCompose = parse(readFileSync(join(repoRoot, 'docker-compose.collabora.yml'), 'utf8')) as {
      services: {
        server: { environment: Record<string, string> };
        collabora: {
          environment: Record<string, string>;
          volumes: string[];
        };
      };
    };
    expect(baseCompose.services.server).toBeDefined();
    expect(collaboraCompose.services.server.environment.OFFICE_ENGINE).toBe('collabora');
    expect(collaboraCompose.services.collabora.environment.extra_params).toContain('--o:welcome.enable=false');
    expect(collaboraCompose.services.collabora.environment.extra_params).not.toContain('home_mode.enable');
    expect(collaboraCompose.services.collabora.volumes).toContain(
      './deploy/collabora/branding-custom.css:/usr/share/coolwsd/browser/dist/branding.css:ro',
    );
    expect(collaboraCompose.services.collabora.volumes).toContain(
      './deploy/collabora/branding-custom.js:/usr/share/coolwsd/browser/dist/branding.js:ro',
    );
  });
});
