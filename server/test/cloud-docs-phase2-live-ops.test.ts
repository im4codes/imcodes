import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCloudDocOpsEnvelopeSchema,
} from '../src/services/cloud-doc-ops-schema.js';
import {
  CLOUD_DOC_ERROR_CODES,
  ONLYOFFICE_LIVE_PLUGIN_GUID,
  extractEligiblePhase2SingleCellOp,
  isSafePhase2LiveCellValue,
} from '../../shared/cloud-docs.js';
import {
  buildZipArchive,
  onlyofficeRoutes,
} from '../src/routes/onlyoffice.js';
import {
  readXlsxCellValueFromBytes,
  verifyXlsxCellValueFromBytes,
} from '../src/services/cloud-doc-content.js';
import {
  parseWopiExtendedDataOpId,
  resetCollaboraCalcL2PreflightCacheForTests,
  resolveCollaboraCalcL2Preflight,
} from '../src/services/cloud-doc-live-ops.js';
import type { Env } from '../src/env.js';

function createPluginTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: {} as Env['DB'],
    JWT_SIGNING_KEY: 'test-jwt-signing-key-32-chars-minimum!!',
    SERVER_URL: 'https://app.im.codes',
    ONLYOFFICE_PUBLIC_URL: 'https://oo.im.codes',
    ONLYOFFICE_ENABLED: 'true',
    NODE_ENV: 'production',
    ...overrides,
  } as Env;
}

describe('Phase 2 Cloud Docs L2 safe gate, XLSX cell reader, plugin security & ExtendedData', () => {
  it('enforces symmetric non-formula single-cell L2 value gate across numbers, text, formulas, coercible strings & multi-ops', () => {
    // Safe finite numbers & plain non-coercible single-line strings
    expect(isSafePhase2LiveCellValue(0)).toBe(true);
    expect(isSafePhase2LiveCellValue(-0)).toBe(true);
    expect(isSafePhase2LiveCellValue(42.75)).toBe(true);
    expect(isSafePhase2LiveCellValue('Updated Header')).toBe(true);
    expect(isSafePhase2LiveCellValue('Q4-Rev-A')).toBe(true);
    expect(isSafePhase2LiveCellValue('a'.repeat(1000))).toBe(true);

    // Unsafe / rejected -> Phase 1 OfficeCLI fallback
    expect(isSafePhase2LiveCellValue('=SUM(A1:A2)')).toBe(false);
    expect(isSafePhase2LiveCellValue('+12')).toBe(false);
    expect(isSafePhase2LiveCellValue('-5')).toBe(false);
    expect(isSafePhase2LiveCellValue('@SUM(A1)')).toBe(false);
    expect(isSafePhase2LiveCellValue("'escaped")).toBe(false);
    expect(isSafePhase2LiveCellValue('\tleadingTab')).toBe(false);
    expect(isSafePhase2LiveCellValue('line1\nline2')).toBe(false);
    expect(isSafePhase2LiveCellValue('line1\rline2')).toBe(false);
    expect(isSafePhase2LiveCellValue('00123')).toBe(false);
    expect(isSafePhase2LiveCellValue('123')).toBe(false);
    expect(isSafePhase2LiveCellValue('3.14')).toBe(false);
    expect(isSafePhase2LiveCellValue('true')).toBe(false);
    expect(isSafePhase2LiveCellValue('FALSE')).toBe(false);
    expect(isSafePhase2LiveCellValue('')).toBe(false);
    expect(isSafePhase2LiveCellValue('a'.repeat(1001))).toBe(false);
    expect(isSafePhase2LiveCellValue(Number.NaN)).toBe(false);
    expect(isSafePhase2LiveCellValue(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isSafePhase2LiveCellValue(true)).toBe(false);

    // Envelope extraction symmetry
    expect(
      extractEligiblePhase2SingleCellOp('xlsx', {
        mediation: 'live_or_save',
        ops: [{ command: 'set', path: '/Budget Q4/c12', props: { value: -0 } }],
      }),
    ).toEqual({
      sheetName: 'Budget Q4',
      cellRef: 'C12',
      value: 0,
    });

    // Safe mediation (default) -> null (Phase 1)
    expect(
      extractEligiblePhase2SingleCellOp('xlsx', {
        mediation: 'safe',
        ops: [{ command: 'set', path: '/Sheet1/B2', props: { value: 99 } }],
      }),
    ).toBeNull();

    // Multi-op, styling prop, non-xlsx, range, or non-set command -> null
    expect(
      extractEligiblePhase2SingleCellOp('xlsx', {
        mediation: 'live_or_save',
        ops: [
          { command: 'set', path: '/Sheet1/A1', props: { value: 1 } },
          { command: 'set', path: '/Sheet1/A2', props: { value: 2 } },
        ],
      }),
    ).toBeNull();
    expect(
      extractEligiblePhase2SingleCellOp('xlsx', {
        mediation: 'live_or_save',
        ops: [{ command: 'set', path: '/Sheet1/A1', props: { value: 1, bold: true } }],
      }),
    ).toBeNull();
    expect(
      extractEligiblePhase2SingleCellOp('xlsx', {
        mediation: 'live_or_save',
        ops: [{ command: 'set', path: '/Sheet1/A1:B2', props: { value: 'hello' } }],
      }),
    ).toBeNull();
    expect(
      extractEligiblePhase2SingleCellOp('docx', {
        mediation: 'live_or_save',
        ops: [{ command: 'set', path: '/body/p[1]', props: { value: 'hello' } }],
      }),
    ).toBeNull();
  });

  it('validates mediation & idempotencyKey fields in shared ops schema', () => {
    const schema = buildCloudDocOpsEnvelopeSchema('xlsx');
    expect(
      schema.safeParse({
        mediation: 'live_or_save',
        idempotencyKey: 'op_key_12345678',
        ops: [{ command: 'set', path: '/Sheet1/B2', props: { value: 'Updated' } }],
      }).success,
    ).toBe(true);
    expect(
      schema.safeParse({
        mediation: 'invalid_mode',
        ops: [{ command: 'set', path: '/Sheet1/B2', props: { value: 'Updated' } }],
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        idempotencyKey: 'short',
        ops: [{ command: 'set', path: '/Sheet1/B2', props: { value: 'Updated' } }],
      }).success,
    ).toBe(false);
  });

  it('reads & verifies XLSX sharedStrings, inlineStr, numeric, quoted sheet names, and rejects formula cells', async () => {
    const xlsxBytes = await buildZipArchive([
      {
        name: 'xl/workbook.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Q4 Data" sheetId="2" r:id="rId2"/></sheets>' +
          '</workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/custom2.xml"/>' +
          '</Relationships>',
      },
      {
        name: 'xl/sharedStrings.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1">' +
          '<si><t>Approved &amp; Final</t></si>' +
          '</sst>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>123.5</v></c></row>' +
          '</sheetData></worksheet>',
      },
      {
        name: 'xl/worksheets/custom2.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
          '<row r="2"><c r="C2" t="inlineStr"><is><t>Inline Title</t></is></c><c r="D2"><f>SUM(A1:A5)</f><v>10</v></c></row>' +
          '</sheetData></worksheet>',
      },
    ]);

    expect((await readXlsxCellValueFromBytes(xlsxBytes, 'Summary', 'A1')).value).toBe('Approved & Final');
    expect((await readXlsxCellValueFromBytes(xlsxBytes, 'Summary', 'b1')).value).toBe('123.5');
    expect((await readXlsxCellValueFromBytes(xlsxBytes, 'Q4 Data', 'C2')).value).toBe('Inline Title');
    // Formula cell must set hasFormula=true and be rejected by verifyXlsxCellValueFromBytes
    const formulaCell = await readXlsxCellValueFromBytes(xlsxBytes, 'Q4 Data', 'D2');
    expect(formulaCell.hasFormula).toBe(true);
    expect(formulaCell.value).toBe('10');
    expect(await verifyXlsxCellValueFromBytes(xlsxBytes, 'Q4 Data', 'D2', 10)).toBe(false);

    expect(await verifyXlsxCellValueFromBytes(xlsxBytes, 'Summary', 'A1', 'Approved & Final')).toBe(true);
    expect(await verifyXlsxCellValueFromBytes(xlsxBytes, 'Summary', 'B1', 123.5)).toBe(true);
    expect(await verifyXlsxCellValueFromBytes(xlsxBytes, 'Q4 Data', 'C2', 'Inline Title')).toBe(true);
    expect(await verifyXlsxCellValueFromBytes(xlsxBytes, 'Q4 Data', 'C2', 'Other')).toBe(false);
    expect(await verifyXlsxCellValueFromBytes(xlsxBytes, 'MissingSheet', 'A1', 'x')).toBe(false);
  });

  it('serves built-in ONLYOFFICE CE live plugin assets with verified CORS, strict CSP, and pre-mutation GetSheet guard', async () => {
    const env = createPluginTestEnv();

    // Untrusted Origin -> 403 forbidden_origin on CORS routes
    const untrustedOpt = await onlyofficeRoutes.request(
      'http://app.im.codes/onlyoffice/live-plugin/config.json?docKey=abc123',
      { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } },
      env,
    );
    expect(untrustedOpt.status).toBe(403);
    expect(untrustedOpt.headers.get('access-control-allow-origin')).toBeNull();

    const untrustedCfg = await onlyofficeRoutes.request(
      'http://app.im.codes/onlyoffice/live-plugin/config.json?docKey=abc123',
      { headers: { Origin: 'https://evil.example' } },
      env,
    );
    expect(untrustedCfg.status).toBe(403);

    // Trusted ONLYOFFICE public origin -> exact reflected origin (never '*') + GUID & variation
    const trustedCfg = await onlyofficeRoutes.request(
      'http://app.im.codes/onlyoffice/live-plugin/config.json?docKey=key_xyz',
      { headers: { Origin: 'https://oo.im.codes' } },
      env,
    );
    expect(trustedCfg.status).toBe(200);
    expect(trustedCfg.headers.get('access-control-allow-origin')).toBe('https://oo.im.codes');
    const cfgJson = await trustedCfg.json() as { guid: string; variations: Array<{ url: string; isSystem: boolean; EditorsSupport: string[] }> };
    expect(cfgJson.guid).toBe(ONLYOFFICE_LIVE_PLUGIN_GUID);
    expect(cfgJson.variations[0]?.isSystem).toBe(true);
    expect(cfgJson.variations[0]?.EditorsSupport).toEqual(['cell']);
    expect(cfgJson.variations[0]?.url).toContain('docKey=key_xyz');

    // index.html CSP + meta parent origin
    const htmlRes = await onlyofficeRoutes.request(
      'http://app.im.codes/onlyoffice/live-plugin/index.html?docKey=key_xyz',
      { headers: { Origin: 'https://oo.im.codes' } },
      env,
    );
    expect(htmlRes.status).toBe(200);
    const csp = htmlRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-ancestors 'self' https://oo.im.codes");
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain('<meta name="imcodes-parent-origin" content="https://app.im.codes">');
    expect(htmlBody).toContain('sdkjs-plugins/v1/plugins.js');

    // plugin.js handshake + GetSheet pre-mutation guard + no eval/Function
    const jsRes = await onlyofficeRoutes.request(
      'http://app.im.codes/onlyoffice/live-plugin/plugin.js',
      { headers: { Origin: 'https://oo.im.codes' } },
      env,
    );
    expect(jsRes.status).toBe(200);
    const jsBody = await jsRes.text();
    expect(jsBody).toContain('oo_live_hello');
    expect(jsBody).toContain('oo_live_bind');
    expect(jsBody).toContain('oo_live_ready');
    expect(jsBody).toContain('Api.GetSheet');
    expect(jsBody).toContain('missing_sheet');
    expect(jsBody).not.toMatch(/\beval\s*\(/);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetCollaboraCalcL2PreflightCacheForTests();
  });

  it('parses X-COOL-WOPI-ExtendedData imcodesOpId across formats', () => {
    expect(parseWopiExtendedDataOpId('imcodesOpId=op_1234abcd')).toBe('op_1234abcd');
    expect(parseWopiExtendedDataOpId('{"imcodesOpId":"op_json_5678"}')).toBe('op_json_5678');
    expect(parseWopiExtendedDataOpId('foo=bar; imcodesOpId=op_kv_9999; baz=1')).toBe('op_kv_9999');
    expect(parseWopiExtendedDataOpId('foo=bar')).toBeNull();
    expect(parseWopiExtendedDataOpId(undefined)).toBeNull();
    expect(CLOUD_DOC_ERROR_CODES.OUTCOME_UNKNOWN).toBe('outcome_unknown');
  });

  it('enforces exact normalized finite numeric equality without 1e-12 fuzzy epsilon', async () => {
    const tinyBytes = await buildZipArchive([
      {
        name: '[Content_Types].xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '</Types>',
      },
      {
        name: '_rels/.rels',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>',
      },
      {
        name: 'xl/workbook.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>' +
          '</workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '</Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
          '<row r="1"><c r="A1"><v>5e-13</v></c><c r="B1"><v>-0</v></c><c r="C1" t="inlineStr"><is><t>0</t></is></c></row>' +
          '</sheetData></worksheet>',
      },
    ]);

    expect(await verifyXlsxCellValueFromBytes(tinyBytes, 'Sheet1', 'A1', 0)).toBe(false);
    expect(await verifyXlsxCellValueFromBytes(tinyBytes, 'Sheet1', 'A1', 5e-13)).toBe(true);
    expect(await verifyXlsxCellValueFromBytes(tinyBytes, 'Sheet1', 'B1', 0)).toBe(true);
    expect(await verifyXlsxCellValueFromBytes(tinyBytes, 'Sheet1', 'C1', '0')).toBe(true);
  });

  it('rejects general ALLOWED_ORIGINS on plugin routes and executes plugin.js strictly once per init with non-empty docKey', async () => {
    const env = createPluginTestEnv({
      ALLOWED_ORIGINS: 'https://thirdparty.allowed.example,https://oo.im.codes',
    });

    const thirdPartyOriginRes = await onlyofficeRoutes.request(
      'http://app.im.codes/onlyoffice/live-plugin/config.json?docKey=doc1',
      { headers: { Origin: 'https://thirdparty.allowed.example' } },
      env,
    );
    expect(thirdPartyOriginRes.status).toBe(403);
    expect(thirdPartyOriginRes.headers.get('access-control-allow-origin')).toBeNull();

    const jsRes = await onlyofficeRoutes.request(
      'http://app.im.codes/onlyoffice/live-plugin/plugin.js',
      { headers: { Origin: 'https://oo.im.codes' } },
      env,
    );
    const scriptText = await jsRes.text();

    const runPluginScript = (search: string, forceUndefinedCb?: boolean) => {
      const parentMessages: unknown[] = [];
      const hostWin = {
        postMessage: (payload: unknown) => {
          parentMessages.push(payload);
        },
      };
      const listeners: Array<(ev: { origin: string; source: unknown; data: unknown }) => void> = [];
      const setCellCalls: Array<{ sheet: string; cell: string; value: unknown }> = [];
      const viewportOps: string[] = [];
      const fakeAsc = {
        scope: {} as Record<string, unknown>,
        plugin: {
          init: null as null | (() => void),
          button: null as null | (() => void),
          callCommand: (fn: () => unknown, _recalc: boolean, _isNoCalc: boolean, cb: (res: unknown) => void) => {
            if (forceUndefinedCb) {
              cb(undefined);
              return;
            }
            const origApi = (globalThis as Record<string, unknown>).Api;
            (globalThis as Record<string, unknown>).Api = {
              GetZoom: () => 135,
              SetZoom: (z: number) => {
                viewportOps.push(`SetZoom:${z}`);
              },
              GetActiveSheet: () => ({
                GetName: () => 'Q2',
                GetActiveCell: () => ({ GetAddress: () => 'D18' }),
              }),
              GetSheet: (name: string) =>
                name === 'Sheet1' || name === 'Q2'
                  ? {
                      SetActive: () => {
                        viewportOps.push(`SetActive:${name}`);
                      },
                      GetRange: (cell: string) => ({
                        SetValue: (value: unknown) => {
                          setCellCalls.push({ sheet: name, cell, value });
                        },
                        Select: () => {
                          viewportOps.push(`Select:${name}:${cell}`);
                        },
                      }),
                    }
                  : null,
            };
            const sandbox = { Asc: fakeAsc, Api: (globalThis as Record<string, unknown>).Api };
            try {
              const res = vm.runInNewContext(`(${fn.toString()})()`, sandbox);
              cb(res);
            } finally {
              if (origApi === undefined) delete (globalThis as Record<string, unknown>).Api;
              else (globalThis as Record<string, unknown>).Api = origApi;
            }
          },
        },
      };
      const fakeWindow: Record<string, unknown> = {
        top: hostWin,
        parent: hostWin,
        location: { search },
        addEventListener: (_type: string, fn: (ev: { origin: string; source: unknown; data: unknown }) => void) => {
          listeners.push(fn);
        },
        Asc: fakeAsc,
      };
      const fakeDocument = {
        querySelector: () => ({ getAttribute: () => 'https://app.im.codes' }),
      };
      vm.runInNewContext(scriptText, {
        window: fakeWindow,
        document: fakeDocument,
        URLSearchParams,
      });
      return {
        parentMessages,
        hostWin,
        listeners,
        setCellCalls,
        viewportOps,
        triggerInit: () => fakeAsc.plugin.init?.(),
      };
    };

    // Empty docKey must NEVER emit oo_live_hello or bind
    const emptyCtx = runPluginScript('');
    expect(emptyCtx.parentMessages).toHaveLength(0);
    emptyCtx.triggerInit();
    expect(emptyCtx.parentMessages).toHaveLength(0);

    // Valid docKey emits strictly ONE oo_live_hello inside Asc.plugin.init (zero duplicate before init!)
    const validCtx = runPluginScript('?docKey=k_live_1');
    expect(validCtx.parentMessages).toHaveLength(0);
    validCtx.triggerInit();
    validCtx.triggerInit();
    expect(validCtx.parentMessages).toEqual([{ type: 'oo_live_hello', documentKey: 'k_live_1' }]);

    // Wrong documentKey in oo_live_bind is ignored; idempotent bind re-emits ready; apply executes on valid sheet and rejects missing sheet
    for (const l of validCtx.listeners) {
      l({
        origin: 'https://app.im.codes',
        source: validCtx.hostWin,
        data: { type: 'oo_live_bind', channelToken: 'tok1', editorGeneration: 1, documentKey: 'other_key' },
      });
    }
    expect(validCtx.parentMessages).toHaveLength(1);

    for (const l of validCtx.listeners) {
      l({
        origin: 'https://app.im.codes',
        source: validCtx.hostWin,
        data: { type: 'oo_live_bind', channelToken: 'tok1', editorGeneration: 1, documentKey: 'k_live_1' },
      });
      l({
        origin: 'https://app.im.codes',
        source: validCtx.hostWin,
        data: { type: 'oo_live_bind', channelToken: 'tok1', editorGeneration: 1, documentKey: 'k_live_1' },
      });
    }
    expect(validCtx.parentMessages.slice(1)).toEqual([
      { type: 'oo_live_ready', channelToken: 'tok1', editorGeneration: 1, documentKey: 'k_live_1' },
      { type: 'oo_live_ready', channelToken: 'tok1', editorGeneration: 1, documentKey: 'k_live_1' },
    ]);

    for (const l of validCtx.listeners) {
      l({
        origin: 'https://app.im.codes',
        source: validCtx.hostWin,
        data: {
          type: 'oo_live_apply',
          channelToken: 'tok1',
          editorGeneration: 1,
          opId: 'op_missing',
          sheetName: 'NoSuchSheet',
          cellRef: 'A1',
          value: 42,
        },
      });
      l({
        origin: 'https://app.im.codes',
        source: validCtx.hostWin,
        data: {
          type: 'oo_live_apply',
          channelToken: 'tok1',
          editorGeneration: 1,
          opId: 'op_ok',
          sheetName: 'Sheet1',
          cellRef: 'B2',
          value: 99,
        },
      });
    }
    expect(validCtx.setCellCalls).toEqual([{ sheet: 'Sheet1', cell: 'B2', value: 99 }]);
    expect(validCtx.parentMessages.slice(3)).toEqual([
      {
        type: 'oo_live_ack',
        channelToken: 'tok1',
        editorGeneration: 1,
        opId: 'op_missing',
        applied: false,
        reason: 'missing_sheet',
      },
      {
        type: 'oo_live_ack',
        channelToken: 'tok1',
        editorGeneration: 1,
        opId: 'op_ok',
        applied: true,
        reason: undefined,
      },
    ]);

    // Viewport capture & restore (zoom + sheet + cell) enforce channelToken/origin binding and ignore invalid zoom
    for (const l of validCtx.listeners) {
      l({
        origin: 'https://app.im.codes',
        source: validCtx.hostWin,
        data: {
          type: 'oo_live_capture_viewport',
          channelToken: 'tok1',
          editorGeneration: 1,
          requestId: 'vp_cap_1',
        },
      });
      l({
        origin: 'https://app.im.codes',
        source: validCtx.hostWin,
        data: {
          type: 'oo_live_restore_viewport',
          channelToken: 'tok1',
          editorGeneration: 1,
          requestId: 'vp_res_1',
          snapshot: { sheetName: 'Q2', cellRef: 'D18', zoomPercent: 135 },
        },
      });
      l({
        origin: 'https://app.im.codes',
        source: validCtx.hostWin,
        data: {
          type: 'oo_live_restore_viewport',
          channelToken: 'tok1',
          editorGeneration: 1,
          requestId: 'vp_res_bad_zoom',
          snapshot: { sheetName: 'Q2', cellRef: 'D18', zoomPercent: 99999 },
        },
      });
    }
    expect(validCtx.parentMessages.slice(5)).toEqual([
      {
        type: 'oo_live_viewport_snapshot',
        channelToken: 'tok1',
        editorGeneration: 1,
        requestId: 'vp_cap_1',
        snapshot: { kind: 'onlyoffice', sheetName: 'Q2', cellRef: 'D18', zoomPercent: 135 },
      },
      {
        type: 'oo_live_viewport_restored',
        channelToken: 'tok1',
        editorGeneration: 1,
        requestId: 'vp_res_1',
        restored: true,
      },
      {
        type: 'oo_live_viewport_restored',
        channelToken: 'tok1',
        editorGeneration: 1,
        requestId: 'vp_res_bad_zoom',
        restored: true,
      },
    ]);
    expect(validCtx.viewportOps).toEqual([
      'SetZoom:135',
      'SetActive:Q2',
      'Select:Q2:D18',
      'SetActive:Q2',
      'Select:Q2:D18',
    ]);

    // Missing callCommand callback result MUST NOT emit rejected_before_apply (must keep outcome_unknown via plugin_callback_missing_result)
    const undefinedCbCtx = runPluginScript('?docKey=k_live_undef', true);
    undefinedCbCtx.triggerInit();
    for (const l of undefinedCbCtx.listeners) {
      l({
        origin: 'https://app.im.codes',
        source: undefinedCbCtx.hostWin,
        data: { type: 'oo_live_bind', channelToken: 'tok_u', editorGeneration: 1, documentKey: 'k_live_undef' },
      });
      l({
        origin: 'https://app.im.codes',
        source: undefinedCbCtx.hostWin,
        data: {
          type: 'oo_live_apply',
          channelToken: 'tok_u',
          editorGeneration: 1,
          opId: 'op_undef_cb',
          sheetName: 'Sheet1',
          cellRef: 'A1',
          value: 7,
        },
      });
    }
    expect(undefinedCbCtx.parentMessages.at(-1)).toEqual({
      type: 'oo_live_ack',
      channelToken: 'tok_u',
      editorGeneration: 1,
      opId: 'op_undef_cb',
      applied: false,
      reason: 'plugin_callback_missing_result',
    });
  });

  it('binds Collabora L2 preflight to live /hosting/capabilities and fails closed on upstream Collabora without imcodesCalcL2', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Missing COLLABORA_CALC_L2_VERIFIED_VERSION fails closed without trusting env boolean alone
    const noVersionRes = await resolveCollaboraCalcL2Preflight(createPluginTestEnv({
      OFFICE_ENGINE: 'collabora',
      ONLYOFFICE_ENABLED: 'false',
      COLLABORA_ENABLED: 'true',
      COLLABORA_INTERNAL_URL: 'http://collabora-test:9980',
      COLLABORA_CALC_L2_VERIFIED: 'true',
    }));
    expect(noVersionRes.supported).toBe(false);
    expect(noVersionRes.reason).toBe('missing_attested_version');

    resetCollaboraCalcL2PreflightCacheForTests();
    // Real Collabora CODE 26.04.6.2 shape: lacks imcodesCalcL2
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({
        productName: 'Collabora Online Development Edition (unconfigured)',
        productVersion: '26.04.6.2',
        hasWopiAccessCheck: true,
      }), { status: 200 }),
    );
    const unattested = await resolveCollaboraCalcL2Preflight(createPluginTestEnv({
      OFFICE_ENGINE: 'collabora',
      ONLYOFFICE_ENABLED: 'false',
      COLLABORA_ENABLED: 'true',
      COLLABORA_INTERNAL_URL: 'http://collabora-test:9980',
      COLLABORA_CALC_L2_VERIFIED: 'true',
      COLLABORA_CALC_L2_VERIFIED_VERSION: '26.04.6.2',
    }));
    expect(unattested.supported).toBe(false);
    expect(unattested.reason).toBe('missing_calc_l2_capabilities');

    resetCollaboraCalcL2PreflightCacheForTests();
    // Partial imcodesCalcL2 (missing atomicCellWrite / saveRespCorrelation) must ALSO fail closed!
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({
        productName: 'Collabora Online',
        productVersion: '26.04.6.2',
        imcodesCalcL2: { targetConfirm: true, extendedData: true },
      }), { status: 200 }),
    );
    const partialCaps = await resolveCollaboraCalcL2Preflight(createPluginTestEnv({
      OFFICE_ENGINE: 'collabora',
      ONLYOFFICE_ENABLED: 'false',
      COLLABORA_ENABLED: 'true',
      COLLABORA_INTERNAL_URL: 'http://collabora-test:9980',
      COLLABORA_CALC_L2_VERIFIED: 'true',
      COLLABORA_CALC_L2_VERIFIED_VERSION: '26.04.6.2',
    }));
    expect(partialCaps.supported).toBe(false);
    expect(partialCaps.reason).toBe('missing_calc_l2_capabilities');

    resetCollaboraCalcL2PreflightCacheForTests();
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({
        productName: 'Collabora Online',
        productVersion: '26.04.99',
        imcodesCalcL2: { targetConfirm: true, extendedData: true, atomicCellWrite: true, saveRespCorrelation: true },
      }), { status: 200 }),
    );
    const versionMismatch = await resolveCollaboraCalcL2Preflight(createPluginTestEnv({
      OFFICE_ENGINE: 'collabora',
      ONLYOFFICE_ENABLED: 'false',
      COLLABORA_ENABLED: 'true',
      COLLABORA_INTERNAL_URL: 'http://collabora-test:9980',
      COLLABORA_CALC_L2_VERIFIED: 'true',
      COLLABORA_CALC_L2_VERIFIED_VERSION: '26.04.6.2',
    }));
    expect(versionMismatch.supported).toBe(false);
    expect(versionMismatch.reason).toBe('capabilities_version_mismatch');

    resetCollaboraCalcL2PreflightCacheForTests();
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({
        productName: 'Collabora Online',
        productVersion: '26.04.6.2',
        imcodesCalcL2: { targetConfirm: true, extendedData: true, atomicCellWrite: true, saveRespCorrelation: true },
      }), { status: 200 }),
    );
    const verified = await resolveCollaboraCalcL2Preflight(createPluginTestEnv({
      OFFICE_ENGINE: 'collabora',
      ONLYOFFICE_ENABLED: 'false',
      COLLABORA_ENABLED: 'true',
      COLLABORA_INTERNAL_URL: 'http://collabora-test:9980',
      COLLABORA_CALC_L2_VERIFIED: 'true',
      COLLABORA_CALC_L2_VERIFIED_VERSION: '26.04.6.2',
    }));
    expect(verified).toEqual({
      supported: true,
      productVersion: '26.04.6.2',
    });
  });
});
