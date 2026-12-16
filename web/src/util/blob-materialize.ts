export const STAGED_BLOB_MATERIALIZER = Symbol('imcodes.stagedBlobMaterializer');

export type MaterializableBlob = Blob & {
  [STAGED_BLOB_MATERIALIZER]?: () => Promise<Blob>;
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
