import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/read-source.js';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_INPUT_BLOCKED,
  REMOTE_DESKTOP_MODE_REASON,
  REMOTE_DESKTOP_ROUTE,
  REMOTE_DESKTOP_STATE,
  REMOTE_DESKTOP_STOP_ORIGIN,
  REMOTE_DESKTOP_TERMINAL_REASON,
} from '../../shared/remote-desktop.js';

function extractQuotedLiterals(block: string): string[] {
  const values: string[] = [];
  for (const match of block.matchAll(/"([^"]+)"/g)) {
    values.push(match[1]!);
  }
  return values;
}

function extractRustSomeLiterals(source: string, anchorPattern: RegExp): string[] {
  const match = anchorPattern.exec(source);
  if (!match || !match[1]) {
    throw new Error(`Could not locate Rust match block for ${anchorPattern}`);
  }
  return extractQuotedLiterals(match[1]);
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

describe('imcodes-edge Rust <-> shared TypeScript & native worker remote_desktop contract parity', () => {
  const modRs = readSource('crates/imcodes-edge/src/remote_desktop/mod.rs');
  const winPeerCc = readSource('native/windows-remote-desktop/peer_session.cc');
  const macWorkerMm = readSource(
    'native/macos-remote-desktop/macos_remote_desktop_worker_main.mm',
  );

  const rustRoutes = extractRustSomeLiterals(
    modRs,
    /if let Some\(route\) = obj\.get\("route"\)\s*\{\s*if !matches!\(route\.as_str\(\),\s*Some\(([\s\S]*?)\)\)\s*\{/,
  );

  it('matches every remote_desktop wire enum set between crates/imcodes-edge and shared/remote-desktop.ts', () => {
    const rustStates = extractRustSomeLiterals(
      modRs,
      /obj\.get\("state"\)\.and_then\(\|v\| v\.as_str\(\)\),\s*Some\(([\s\S]*?)\)\s*\)\s*\{\s*return Err\("status_state"\);/,
    );
    const rustAccessModes = extractRustSomeLiterals(
      modRs,
      /fn is_access_mode\(val: Option<&Value>\) -> bool \{\s*matches!\(val\.and_then\(\|v\| v\.as_str\(\)\),\s*Some\(([\s\S]*?)\)\)\s*\}/,
    );
    const rustModeReasons = extractRustSomeLiterals(
      modRs,
      /obj\.get\("reason"\)\.and_then\(\|v\| v\.as_str\(\)\),\s*Some\(([\s\S]*?)\)\s*\)\s*\{\s*return Err\("mode_state_reason"\);/,
    );
    const rustInputBlocked = extractRustSomeLiterals(
      modRs,
      /if let Some\(blocked\) = obj\.get\("inputBlocked"\)[\s\S]*?matches!\(\s*blocked\.as_str\(\),\s*Some\(([\s\S]*?)\)\s*\)/,
    );
    const rustStopOrigins = extractRustSomeLiterals(
      modRs,
      /fn is_valid_stop_origin\(val: Option<&Value>\) -> bool \{\s*matches!\(\s*val\.and_then\(\|v\| v\.as_str\(\)\),\s*Some\(([\s\S]*?)\)\s*\)/,
    );
    const rustTerminalReasons = extractRustSomeLiterals(
      modRs,
      /fn is_valid_terminal_reason\(val: Option<&Value>\) -> bool \{\s*matches!\(\s*val\.and_then\(\|v\| v\.as_str\(\)\),\s*Some\(([\s\S]*?)\)\s*\)/,
    );

    expect(sortedUnique(rustRoutes)).toEqual(sortedUnique(Object.values(REMOTE_DESKTOP_ROUTE)));
    expect(rustRoutes).not.toContain('direct_p2p');
    expect(sortedUnique(rustStates)).toEqual(sortedUnique(Object.values(REMOTE_DESKTOP_STATE)));
    expect(sortedUnique(rustAccessModes)).toEqual(
      sortedUnique(Object.values(REMOTE_DESKTOP_ACCESS_MODE)),
    );
    expect(sortedUnique(rustModeReasons)).toEqual(
      sortedUnique(Object.values(REMOTE_DESKTOP_MODE_REASON)),
    );
    expect(sortedUnique(rustInputBlocked)).toEqual(
      sortedUnique(Object.values(REMOTE_DESKTOP_INPUT_BLOCKED)),
    );
    expect(sortedUnique(rustStopOrigins)).toEqual(
      sortedUnique(Object.values(REMOTE_DESKTOP_STOP_ORIGIN)),
    );
    expect(sortedUnique(rustTerminalReasons)).toEqual(
      sortedUnique(Object.values(REMOTE_DESKTOP_TERMINAL_REASON)),
    );
  });

  it('accepts every route literal emitted by Windows and macOS native workers', () => {
    const winRouteBlock = /root\["route"\]\s*=([\s\S]*?);/.exec(winPeerCc);
    if (!winRouteBlock?.[1]) {
      throw new Error('Could not locate root["route"] emission in Windows peer_session.cc');
    }
    const winRoutes = extractQuotedLiterals(winRouteBlock[1]);
    expect(winRoutes.length).toBeGreaterThanOrEqual(2);

    const macRouteMatches = [...macWorkerMm.matchAll(/root\["route"\]\s*=\s*"([^"]+)"\s*;/g)].map(
      (m) => m[1]!,
    );
    expect(macRouteMatches.length).toBeGreaterThanOrEqual(2);

    const rustRouteSet = new Set(rustRoutes);
    const tsRouteSet = new Set<string>(Object.values(REMOTE_DESKTOP_ROUTE));
    for (const literal of [...winRoutes, ...macRouteMatches]) {
      expect(tsRouteSet.has(literal)).toBe(true);
      expect(rustRouteSet.has(literal)).toBe(true);
    }
  });
});
