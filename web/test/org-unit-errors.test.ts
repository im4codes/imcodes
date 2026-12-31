/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { ORG_UNIT_ERRORS } from '@shared/org-units.js';
import { ApiError } from '../src/api.js';
import {
  ORG_UNIT_SPAWN_ERROR_CODES,
  OrgUnitSpawnError,
  extractOrgUnitErrorCode,
} from '../src/components/org-unit-errors.js';

describe('extractOrgUnitErrorCode', () => {
  it('handles OrgUnitSpawnError instances', () => {
    expect(extractOrgUnitErrorCode(new OrgUnitSpawnError(ORG_UNIT_SPAWN_ERROR_CODES.SERVER_OFFLINE))).toBe(
      ORG_UNIT_SPAWN_ERROR_CODES.SERVER_OFFLINE,
    );
  });

  it('preserves full ApiError semantics without runtime ApiError import', () => {
    expect(extractOrgUnitErrorCode(new ApiError(400, JSON.stringify({ error: ORG_UNIT_ERRORS.MAX_DEPTH })))).toBe(
      ORG_UNIT_ERRORS.MAX_DEPTH,
    );
    expect(extractOrgUnitErrorCode(new ApiError(400, JSON.stringify({ errorCode: ORG_UNIT_ERRORS.NAME_TOO_LONG })))).toBe(
      ORG_UNIT_ERRORS.NAME_TOO_LONG,
    );
    expect(extractOrgUnitErrorCode(new ApiError(401, JSON.stringify({ error: 'unauthorized' })))).toBe(
      ORG_UNIT_ERRORS.FORBIDDEN,
    );
    expect(extractOrgUnitErrorCode(new ApiError(403, JSON.stringify({ error: 'denied' })))).toBe(
      ORG_UNIT_ERRORS.FORBIDDEN,
    );
    expect(extractOrgUnitErrorCode(new ApiError(404, JSON.stringify({ error: 'missing' })))).toBe(
      ORG_UNIT_ERRORS.NOT_FOUND,
    );
    expect(extractOrgUnitErrorCode(new ApiError(500, JSON.stringify({ error: 'unknown_err' })))).toBe('generic');
  });

  it('handles plain Error, strings, and nullish values', () => {
    const errWithCode = Object.assign(new Error('boom'), { code: ORG_UNIT_ERRORS.FORBIDDEN });
    expect(extractOrgUnitErrorCode(errWithCode)).toBe(ORG_UNIT_ERRORS.FORBIDDEN);
    expect(extractOrgUnitErrorCode(new Error(ORG_UNIT_ERRORS.NOT_FOUND))).toBe(ORG_UNIT_ERRORS.NOT_FOUND);
    expect(extractOrgUnitErrorCode(new Error('something else'))).toBe('generic');
    expect(extractOrgUnitErrorCode(`  ${ORG_UNIT_ERRORS.NAME_TOO_LONG}  `)).toBe(ORG_UNIT_ERRORS.NAME_TOO_LONG);
    expect(extractOrgUnitErrorCode('unknown')).toBe('generic');
    expect(extractOrgUnitErrorCode(null)).toBe('generic');
    expect(extractOrgUnitErrorCode(undefined)).toBe('generic');
  });
});
