export const STAGED_BLOB_MATERIALIZER = Symbol('imcodes.stagedBlobMaterializer');
export const STAGED_BLOB_IDENTITY = Symbol('imcodes.stagedBlobIdentity');

export type MaterializableBlob = Blob & {
  [STAGED_BLOB_MATERIALIZER]?: () => Promise<Blob>;
  [STAGED_BLOB_IDENTITY]?: string;
};

/**
 * Synchronously returns native `Blob` instances unchanged (preserving tick-0
 * XHR / AbortSignal setup) and asynchronously materializes staged native chunks
 * only when a staged share slice is uploaded.
 */
export function materializeBlob(blob: Blob): Blob | Promise<Blob> {
  const materializer = (blob as MaterializableBlob | null | undefined)?.[STAGED_BLOB_MATERIALIZER];
  return typeof materializer === 'function' ? materializer() : blob;
}

export function getStagedFileIdentity(file: unknown): string | undefined {
  if (!file || typeof file !== 'object') return undefined;
  const id = (file as MaterializableBlob)[STAGED_BLOB_IDENTITY];
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

export function attachStagedFileIdentity<T extends Blob>(file: T, stagedId: string | undefined): T {
  if (!stagedId) return file;
  Object.defineProperty(file, STAGED_BLOB_IDENTITY, {
    value: stagedId,
    enumerable: false,
    configurable: true,
  });
  return file;
}
