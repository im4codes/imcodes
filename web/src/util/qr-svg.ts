import { encode } from 'uqr';

export interface QrMatrixSvgData {
  size: number;
  path: string;
}

/**
 * Generate a local SVG path representing a QR code with zero external requests.
 * Dark modules are combined into a single SVG path for sharp rendering at any zoom.
 */
export function buildQrMatrixPath(data: string, border = 3): QrMatrixSvgData {
  const qr = encode(data, { ecc: 'M', border });
  const commands: string[] = [];
  for (let y = 0; y < qr.size; y++) {
    const row = qr.data[y];
    if (!row) continue;
    let x = 0;
    while (x < qr.size) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      let span = 1;
      while (x + span < qr.size && row[x + span]) {
        span += 1;
      }
      commands.push(`M${x},${y}h${span}v1h-${span}z`);
      x += span;
    }
  }
  return { size: qr.size, path: commands.join('') };
}
