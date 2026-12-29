/**
 * Canonical MSVC 2015–2022 CRT redistributable DLL names and isolated runtime
 * subdirectory name shared by Windows `daemon-runtime`, PC App packaging, and
 * daemon child-process PATH fallback.
 *
 * Pure erasable TypeScript so Node 24+ `.mjs` build scripts and TypeScript/Vitest
 * suites share one source of truth with zero duplicated string constants.
 */

export const WINDOWS_CRT_DLL_FILENAMES = [
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'msvcp140.dll',
  'msvcp140_1.dll',
] as const;

export type WindowsCrtDllFilename = (typeof WINDOWS_CRT_DLL_FILENAMES)[number];

/**
 * Isolated directory name holding ONLY Microsoft-signed CRT DLLs so they can
 * be appended to the END of `PATH` without ever exposing PC App `resources/`.
 */
export const WINDOWS_CRT_SUBDIR = 'vc-crt' as const;
