import { describe, expect, it } from 'vitest';
import {
  TCP_TUNNEL_CLIENT_HEADER_BYTES,
  TCP_TUNNEL_DAEMON_HEADER_BYTES,
  TCP_TUNNEL_DAEMON_MAGIC,
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_OP,
  isValidTcpTunnelPort,
  packClientTcpTunnelFrame,
  packDaemonTcpTunnelFrame,
  packDaemonTcpTunnelOpenFrame,
  parseClientTcpTunnelFrame,
  parseDaemonTcpTunnelFrame,
  parseDaemonTcpTunnelOpenPort,
  parseTcpTunnelPort,
} from '../../shared/local-tcp-tunnel.js';

describe('local-tcp-tunnel protocol', () => {
  it('validates port boundaries 1..65535', () => {
    expect(isValidTcpTunnelPort(1)).toBe(true);
    expect(isValidTcpTunnelPort(3000)).toBe(true);
    expect(isValidTcpTunnelPort(65535)).toBe(true);
    expect(isValidTcpTunnelPort(0)).toBe(false);
    expect(isValidTcpTunnelPort(-1)).toBe(false);
    expect(isValidTcpTunnelPort(65536)).toBe(false);
    expect(isValidTcpTunnelPort(3.14)).toBe(false);
    expect(isValidTcpTunnelPort(NaN)).toBe(false);

    expect(parseTcpTunnelPort(' 8080 ')).toBe(8080);
    expect(parseTcpTunnelPort('0')).toBeNull();
    expect(parseTcpTunnelPort('65536')).toBeNull();
    expect(parseTcpTunnelPort('3000abc')).toBeNull();
    expect(parseTcpTunnelPort('')).toBeNull();
    expect(parseTcpTunnelPort(null)).toBeNull();
  });

  it('round-trips client OPEN, DATA, and CLOSE frames', () => {
    const openFrame = packClientTcpTunnelFrame(42, TCP_TUNNEL_OP.OPEN);
    expect(openFrame.byteLength).toBe(TCP_TUNNEL_CLIENT_HEADER_BYTES);
    expect(parseClientTcpTunnelFrame(openFrame)).toEqual({
      connId: 42,
      op: TCP_TUNNEL_OP.OPEN,
      payload: new Uint8Array(0),
    });

    const dataPayload = new TextEncoder().encode('GET / HTTP/1.1\r\n\r\n');
    const dataFrame = packClientTcpTunnelFrame(0xffff_fffe, TCP_TUNNEL_OP.DATA, dataPayload);
    const parsedData = parseClientTcpTunnelFrame(dataFrame);
    expect(parsedData).not.toBeNull();
    expect(parsedData!.connId).toBe(0xffff_fffe);
    expect(parsedData!.op).toBe(TCP_TUNNEL_OP.DATA);
    expect(new TextDecoder().decode(parsedData!.payload)).toBe('GET / HTTP/1.1\r\n\r\n');

    const closeFrame = packClientTcpTunnelFrame(7, TCP_TUNNEL_OP.CLOSE);
    expect(parseClientTcpTunnelFrame(closeFrame)).toEqual({
      connId: 7,
      op: TCP_TUNNEL_OP.CLOSE,
      payload: new Uint8Array(0),
    });
  });

  it('rejects malformed client frames and invalid connId/payloads', () => {
    expect(parseClientTcpTunnelFrame(new Uint8Array(4))).toBeNull();

    // connId = 0 rejected
    const zeroConn = new Uint8Array([0, 0, 0, 0, TCP_TUNNEL_OP.OPEN]);
    expect(parseClientTcpTunnelFrame(zeroConn)).toBeNull();

    // invalid op rejected
    const badOp = new Uint8Array([0, 0, 0, 1, 0x99]);
    expect(parseClientTcpTunnelFrame(badOp)).toBeNull();

    // OPEN with non-empty payload rejected (client cannot spoof targetPort)
    const openWithPayload = new Uint8Array([0, 0, 0, 1, TCP_TUNNEL_OP.OPEN, 0x0b, 0xb8]);
    expect(parseClientTcpTunnelFrame(openWithPayload)).toBeNull();

    // DATA with empty payload rejected
    const emptyData = new Uint8Array([0, 0, 0, 1, TCP_TUNNEL_OP.DATA]);
    expect(parseClientTcpTunnelFrame(emptyData)).toBeNull();

    // Oversize chunk rejected
    const oversize = new Uint8Array(TCP_TUNNEL_CLIENT_HEADER_BYTES + TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES + 1);
    oversize[3] = 1;
    oversize[4] = TCP_TUNNEL_OP.DATA;
    expect(parseClientTcpTunnelFrame(oversize)).toBeNull();

    expect(() => packClientTcpTunnelFrame(0, TCP_TUNNEL_OP.OPEN)).toThrow();
    expect(() => packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN, new Uint8Array([1]))).toThrow();
  });

  it('round-trips daemon OPEN, DATA, and CLOSE frames with magic 0x05', () => {
    const openFrame = packDaemonTcpTunnelOpenFrame(123456, 5173);
    expect(openFrame[0]).toBe(TCP_TUNNEL_DAEMON_MAGIC);
    expect(openFrame.byteLength).toBe(TCP_TUNNEL_DAEMON_HEADER_BYTES + 2);
    const parsedOpen = parseDaemonTcpTunnelFrame(openFrame);
    expect(parsedOpen).not.toBeNull();
    expect(parsedOpen!.streamId).toBe(123456);
    expect(parsedOpen!.op).toBe(TCP_TUNNEL_OP.OPEN);
    expect(parseDaemonTcpTunnelOpenPort(parsedOpen!.payload)).toBe(5173);

    const bytes = new Uint8Array([1, 2, 3, 255, 0, 128]);
    const dataFrame = packDaemonTcpTunnelFrame(123456, TCP_TUNNEL_OP.DATA, bytes);
    const parsedData = parseDaemonTcpTunnelFrame(dataFrame);
    expect(parsedData).not.toBeNull();
    expect(parsedData!.streamId).toBe(123456);
    expect(parsedData!.op).toBe(TCP_TUNNEL_OP.DATA);
    expect(Array.from(parsedData!.payload)).toEqual([1, 2, 3, 255, 0, 128]);

    const closeFrame = packDaemonTcpTunnelFrame(123456, TCP_TUNNEL_OP.CLOSE);
    expect(parseDaemonTcpTunnelFrame(closeFrame)).toEqual({
      streamId: 123456,
      op: TCP_TUNNEL_OP.CLOSE,
      payload: new Uint8Array(0),
    });
  });

  it('rejects malformed daemon frames including wrong magic byte and invalid open port', () => {
    // Wrong magic byte (e.g. 0x01 terminal frame)
    const terminalFrame = packDaemonTcpTunnelOpenFrame(1, 3000);
    terminalFrame[0] = 0x01;
    expect(parseDaemonTcpTunnelFrame(terminalFrame)).toBeNull();

    // Port 0 inside OPEN frame
    const zeroPort = packDaemonTcpTunnelOpenFrame(1, 3000);
    zeroPort[6] = 0;
    zeroPort[7] = 0;
    expect(parseDaemonTcpTunnelFrame(zeroPort)).toBeNull();

    // Stream ID 0
    const zeroStream = new Uint8Array([TCP_TUNNEL_DAEMON_MAGIC, 0, 0, 0, 0, TCP_TUNNEL_OP.CLOSE]);
    expect(parseDaemonTcpTunnelFrame(zeroStream)).toBeNull();

    // Invalid OPEN payload length
    const badOpenLen = new Uint8Array([TCP_TUNNEL_DAEMON_MAGIC, 0, 0, 0, 1, TCP_TUNNEL_OP.OPEN, 0x01]);
    expect(parseDaemonTcpTunnelFrame(badOpenLen)).toBeNull();

    expect(() => packDaemonTcpTunnelOpenFrame(1, 0)).toThrow();
    expect(() => packDaemonTcpTunnelOpenFrame(1, 65536)).toThrow();
    expect(() => packDaemonTcpTunnelFrame(1, TCP_TUNNEL_OP.DATA, new Uint8Array(0))).toThrow();
  });
});
