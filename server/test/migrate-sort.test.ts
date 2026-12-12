/**
 * Tests for migration file sorting — ensures numeric prefix ordering works
 * regardless of zero-padding width (3-digit, 4-digit, mixed).
 */

import { describe, it, expect } from 'vitest';
import { readdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAcceptedEquivalentChecksum, isMigrationFile, sortMigrations } from '../src/db/migrate.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '../src/db/migrations');

describe('migration sort', () => {
  it('ignores archive metadata and non-canonical names', () => {
    expect(isMigrationFile('001_init.sql')).toBe(true);
    expect(isMigrationFile('099_feature-name.sql')).toBe(true);
    expect(isMigrationFile('._001_init.sql')).toBe(false);
    expect(isMigrationFile('001_init.SQL')).toBe(false);
    expect(isMigrationFile('migration.sql')).toBe(false);
  });
  it('sorts 3-digit prefixed files in numeric order', () => {
    const files = ['010_foo.sql', '002_bar.sql', '001_init.sql', '035_baz.sql'];
    expect(sortMigrations(files)).toEqual([
      '001_init.sql', '002_bar.sql', '010_foo.sql', '035_baz.sql',
    ]);
  });

  it('handles transition from 3-digit to 4-digit prefixes', () => {
    const files = ['1000_future.sql', '099_last3.sql', '100_first3digit.sql'];
    expect(sortMigrations(files)).toEqual([
      '099_last3.sql', '100_first3digit.sql', '1000_future.sql',
    ]);
  });

  it('handles mixed-width prefixes that break naive string sort', () => {
    // String sort: "99" > "100" — our numeric sort fixes this
    const files = ['100_a.sql', '99_b.sql', '1000_c.sql', '9_d.sql'];
    expect(sortMigrations(files)).toEqual([
      '9_d.sql', '99_b.sql', '100_a.sql', '1000_c.sql',
    ]);
  });

  it('retains different full filenames sharing a numeric prefix', () => {
    const files = ['101_next.sql', '100_machine_execute.sql', '099_previous.sql', '100_user_sessions.sql'];
    expect(sortMigrations(files)).toEqual([
      '099_previous.sql', '100_machine_execute.sql', '100_user_sessions.sql', '101_next.sql',
    ]);
  });

  it('actual migration files are in numeric order', async () => {
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql'));
    const sorted = sortMigrations([...files]);

    // Verify sorted order matches numeric prefix sequence
    expect(sorted).toEqual(files.sort((a, b) => parseInt(a, 10) - parseInt(b, 10)));

    // The registry identifies migrations by FULL filename, not prefix.
    // Independent migrations may share a prefix and must both remain present.
    expect(new Set(sorted).size).toBe(sorted.length);
    const numbers = sorted.map((f) => parseInt(f, 10));
    for (let i = 1; i < numbers.length; i++) {
      expect(numbers[i]).toBeGreaterThanOrEqual(numbers[i - 1]);
    }

    // Verify first migration is 001
    expect(numbers[0]).toBe(1);
  });

  it('every migration file has a numeric prefix', async () => {
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql'));
    for (const file of files) {
      const num = parseInt(file, 10);
      expect(num, `${file} should start with a number`).not.toBeNaN();
      expect(num, `${file} should have a positive prefix`).toBeGreaterThan(0);
    }
  });

  it('allows only the exact verified DDL-equivalent reverted checksum pair for 141_live_activity_tokens.sql', () => {
    const db050761f6d = '5e6a27e4010d5e38d67a41d62815ad8f18de7d8d9a28ad9e037322f50fc63a53';
    const disk27af50f27 = '009ab1fdb28089ccbde55b522b6ffe570c1c982d736d6b047945aea401087e6d';

    expect(isAcceptedEquivalentChecksum('141_live_activity_tokens.sql', db050761f6d, disk27af50f27)).toBe(true);
    expect(isAcceptedEquivalentChecksum('141_live_activity_tokens.sql', 'deadbeef'.repeat(8), disk27af50f27)).toBe(false);
    expect(isAcceptedEquivalentChecksum('141_live_activity_tokens.sql', db050761f6d, 'cafebabe'.repeat(8))).toBe(false);
    expect(isAcceptedEquivalentChecksum('140_other.sql', db050761f6d, disk27af50f27)).toBe(false);
    expect(isAcceptedEquivalentChecksum('141_live_activity_tokens.sql', null, disk27af50f27)).toBe(false);
  });
});
