import { describe, expect, it } from 'vitest';
import {
  TCP_TUNNEL_CLIENT_HEADER_BYTES,
  TCP_TUNNEL_CLOSE_ABORT,
  TCP_TUNNEL_CLOSE_DRAINED,
  TCP_TUNNEL_DAEMON_HEADER_BYTES,
  TCP_TUNNEL_DAEMON_MAGIC,
  TCP_TUNNEL_LIMITS,
  TCP_TUNNEL_MAX_PREFERRED_PORTS,
  TCP_TUNNEL_OP,
  TCP_TUNNEL_PRIVILEGED_PORT_OFFSET,
  TCP_TUNNEL_STICKY_MIN_PORT,
  derivePreferredLocalTunnelPorts,
  isStickyTcpTunnelPort,
  isTcpTunnelAbortClose,
  isTcpTunnelDrainedClose,
  isValidTcpTunnelPort,
  packClientTcpTunnelCloseAbortFrame,
  packClientTcpTunnelFrame,
  packDaemonTcpTunnelCloseAbortFrame,
  packDaemonTcpTunnelCloseDrainedFrame,
  packDaemonTcpTunnelFrame,
  packDaemonTcpTunnelOpenFrame,
  parseClientTcpTunnelFrame,
  parseDaemonTcpTunnelFrame,
  parseDaemonTcpTunnelOpenPort,
  parseTcpTunnelPort,
  sanitizePreferredLocalTunnelPorts,
} from '../../shared/local-tcp-tunnel.js';

describe('local-tcp-tunnel protocol', () => {
  it('fixes opcode values OPEN=1, OPENED=2, DATA=3, CLOSE=4, PING=5, PONG=6, PAUSE=7, RESUME=8', () => {
    expect(TCP_TUNNEL_OP).toEqual({
      OPEN: 1,
      OPENED: 2,
      DATA: 3,
      CLOSE: 4,
      PING: 5,
      PONG: 6,
      PAUSE: 7,
      RESUME: 8,
    });
  });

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

  it('matches exact literal byte vectors in both directions without depending on packers', () => {
    // Client <-> Server: [u8 op][u32be connId][payload]
    const rawClientOpen = new Uint8Array([0x01, 0x00, 0x00, 0x00, 0x2a]);
    expect(parseClientTcpTunnelFrame(rawClientOpen)).toEqual({
      op: 1,
      connId: 42,
      payload: new Uint8Array(0),
    });
    expect(Array.from(packClientTcpTunnelFrame(42, TCP_TUNNEL_OP.OPEN))).toEqual([0x01, 0x00, 0x00, 0x00, 0x2a]);

    const rawClientOpened = new Uint8Array([0x02, 0x00, 0x00, 0x00, 0x2a]);
    expect(parseClientTcpTunnelFrame(rawClientOpened)).toEqual({
      op: 2,
      connId: 42,
      payload: new Uint8Array(0),
    });
    expect(Array.from(packClientTcpTunnelFrame(42, TCP_TUNNEL_OP.OPENED))).toEqual([0x02, 0x00, 0x00, 0x00, 0x2a]);

    const rawClientData = new Uint8Array([0x03, 0x01, 0x02, 0x03, 0x04, 0x41, 0x42]);
    const parsedClientData = parseClientTcpTunnelFrame(rawClientData);
    expect(parsedClientData).not.toBeNull();
    expect(parsedClientData!.op).toBe(3);
    expect(parsedClientData!.connId).toBe(0x01020304);
    expect(Array.from(parsedClientData!.payload)).toEqual([0x41, 0x42]);
    expect(Array.from(packClientTcpTunnelFrame(0x01020304, TCP_TUNNEL_OP.DATA, new Uint8Array([0x41, 0x42])))).toEqual(
      Array.from(rawClientData),
    );

    const rawClientCloseFin = new Uint8Array([0x04, 0x00, 0x00, 0x00, 0x07]);
    const parsedClientCloseFin = parseClientTcpTunnelFrame(rawClientCloseFin);
    expect(parsedClientCloseFin).not.toBeNull();
    expect(parsedClientCloseFin!.op).toBe(4);
    expect(parsedClientCloseFin!.connId).toBe(7);
    expect(isTcpTunnelAbortClose(parsedClientCloseFin!.payload)).toBe(false);

    const rawClientCloseAbort = new Uint8Array([0x04, 0x00, 0x00, 0x00, 0x07, 0x01]);
    const parsedClientCloseAbort = parseClientTcpTunnelFrame(rawClientCloseAbort);
    expect(parsedClientCloseAbort).not.toBeNull();
    expect(isTcpTunnelAbortClose(parsedClientCloseAbort!.payload)).toBe(true);
    expect(Array.from(packClientTcpTunnelCloseAbortFrame(7))).toEqual(Array.from(rawClientCloseAbort));

    const rawClientPing = new Uint8Array([0x05, 0x00, 0x00, 0x00, 0x00]);
    expect(parseClientTcpTunnelFrame(rawClientPing)).toEqual({
      op: 5,
      connId: 0,
      payload: new Uint8Array(0),
    });
    expect(Array.from(packClientTcpTunnelFrame(0, TCP_TUNNEL_OP.PING))).toEqual(Array.from(rawClientPing));

    const rawClientPong = new Uint8Array([0x06, 0x00, 0x00, 0x00, 0x00]);
    expect(parseClientTcpTunnelFrame(rawClientPong)).toEqual({
      op: 6,
      connId: 0,
      payload: new Uint8Array(0),
    });
    expect(Array.from(packClientTcpTunnelFrame(0, TCP_TUNNEL_OP.PONG))).toEqual(Array.from(rawClientPong));

    // Server <-> Daemon: [0x05][u8 op][u32be streamId][payload]
    // Port 5173 = 0x1435
    const rawDaemonOpen = new Uint8Array([0x05, 0x01, 0x00, 0x01, 0xe2, 0x40, 0x14, 0x35]);
    const parsedDaemonOpen = parseDaemonTcpTunnelFrame(rawDaemonOpen);
    expect(parsedDaemonOpen).not.toBeNull();
    expect(parsedDaemonOpen!.op).toBe(1);
    expect(parsedDaemonOpen!.streamId).toBe(123456);
    expect(parseDaemonTcpTunnelOpenPort(parsedDaemonOpen!.payload)).toBe(5173);
    expect(Array.from(packDaemonTcpTunnelOpenFrame(123456, 5173))).toEqual(Array.from(rawDaemonOpen));

    const rawDaemonOpened = new Uint8Array([0x05, 0x02, 0x00, 0x01, 0xe2, 0x40]);
    expect(parseDaemonTcpTunnelFrame(rawDaemonOpened)).toEqual({
      op: 2,
      streamId: 123456,
      payload: new Uint8Array(0),
    });
    expect(Array.from(packDaemonTcpTunnelFrame(123456, TCP_TUNNEL_OP.OPENED))).toEqual(Array.from(rawDaemonOpened));

    const rawDaemonData = new Uint8Array([0x05, 0x03, 0x00, 0x01, 0xe2, 0x40, 0xde, 0xad]);
    expect(Array.from(packDaemonTcpTunnelFrame(123456, TCP_TUNNEL_OP.DATA, new Uint8Array([0xde, 0xad])))).toEqual(
      Array.from(rawDaemonData),
    );
    const parsedDaemonData = parseDaemonTcpTunnelFrame(rawDaemonData);
    expect(parsedDaemonData!.op).toBe(3);
    expect(parsedDaemonData!.streamId).toBe(123456);
    expect(Array.from(parsedDaemonData!.payload)).toEqual([0xde, 0xad]);

    const rawDaemonCloseAbort = new Uint8Array([0x05, 0x04, 0x00, 0x01, 0xe2, 0x40, TCP_TUNNEL_CLOSE_ABORT]);
    expect(Array.from(packDaemonTcpTunnelCloseAbortFrame(123456))).toEqual(Array.from(rawDaemonCloseAbort));
    expect(isTcpTunnelAbortClose(parseDaemonTcpTunnelFrame(rawDaemonCloseAbort)!.payload)).toBe(true);

    const rawDaemonCloseDrained = new Uint8Array([0x05, 0x04, 0x00, 0x01, 0xe2, 0x40, TCP_TUNNEL_CLOSE_DRAINED]);
    expect(Array.from(packDaemonTcpTunnelCloseDrainedFrame(123456))).toEqual(Array.from(rawDaemonCloseDrained));
    expect(isTcpTunnelDrainedClose(parseDaemonTcpTunnelFrame(rawDaemonCloseDrained)!.payload)).toBe(true);

    const rawDaemonPing = new Uint8Array([0x05, 0x05, 0x00, 0x00, 0x00, 0x00]);
    expect(parseDaemonTcpTunnelFrame(rawDaemonPing)).toEqual({ op: 5, streamId: 0, payload: new Uint8Array(0) });
    expect(Array.from(packDaemonTcpTunnelFrame(0, TCP_TUNNEL_OP.PING))).toEqual(Array.from(rawDaemonPing));

    const rawDaemonPong = new Uint8Array([0x05, 0x06, 0x00, 0x00, 0x00, 0x00]);
    expect(parseDaemonTcpTunnelFrame(rawDaemonPong)).toEqual({ op: 6, streamId: 0, payload: new Uint8Array(0) });
    expect(Array.from(packDaemonTcpTunnelFrame(0, TCP_TUNNEL_OP.PONG))).toEqual(Array.from(rawDaemonPong));

    // Server -> Daemon flow control frames: PAUSE(0x07) & RESUME(0x08), streamId > 0, empty payload
    const rawDaemonPause = new Uint8Array([0x05, 0x07, 0x00, 0x01, 0xe2, 0x40]);
    expect(parseDaemonTcpTunnelFrame(rawDaemonPause)).toEqual({
      op: 7,
      streamId: 123456,
      payload: new Uint8Array(0),
    });
    expect(Array.from(packDaemonTcpTunnelFrame(123456, TCP_TUNNEL_OP.PAUSE))).toEqual(Array.from(rawDaemonPause));

    const rawDaemonResume = new Uint8Array([0x05, 0x08, 0x00, 0x01, 0xe2, 0x40]);
    expect(parseDaemonTcpTunnelFrame(rawDaemonResume)).toEqual({
      op: 8,
      streamId: 123456,
      payload: new Uint8Array(0),
    });
    expect(Array.from(packDaemonTcpTunnelFrame(123456, TCP_TUNNEL_OP.RESUME))).toEqual(Array.from(rawDaemonResume));
  });

  it('keeps PAUSE/RESUME strictly daemon-only and validates streamId > 0 and empty payload', () => {
    // Client <-> Server MUST reject PAUSE/RESUME
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.PAUSE, 0, 0, 0, 1]))).toBeNull();
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.RESUME, 0, 0, 0, 1]))).toBeNull();
    expect(() => packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.PAUSE)).toThrow();
    expect(() => packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.RESUME)).toThrow();

    // Daemon PAUSE/RESUME require streamId > 0 and empty payload
    expect(parseDaemonTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_DAEMON_MAGIC, TCP_TUNNEL_OP.PAUSE, 0, 0, 0, 0]))).toBeNull();
    expect(parseDaemonTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_DAEMON_MAGIC, TCP_TUNNEL_OP.RESUME, 0, 0, 0, 0]))).toBeNull();
    expect(parseDaemonTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_DAEMON_MAGIC, TCP_TUNNEL_OP.PAUSE, 0, 0, 0, 1, 0x00]))).toBeNull();
    expect(parseDaemonTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_DAEMON_MAGIC, TCP_TUNNEL_OP.RESUME, 0, 0, 0, 1, 0x00]))).toBeNull();
    expect(() => packDaemonTcpTunnelFrame(0, TCP_TUNNEL_OP.PAUSE)).toThrow();
    expect(() => packDaemonTcpTunnelFrame(0, TCP_TUNNEL_OP.RESUME)).toThrow();
    expect(() => packDaemonTcpTunnelFrame(1, TCP_TUNNEL_OP.PAUSE, new Uint8Array([1]))).toThrow();
    expect(() => packDaemonTcpTunnelFrame(1, TCP_TUNNEL_OP.RESUME, new Uint8Array([1]))).toThrow();
  });

  it('rejects malformed client frames and invalid connId/op/payloads', () => {
    expect(parseClientTcpTunnelFrame(new Uint8Array(TCP_TUNNEL_CLIENT_HEADER_BYTES - 1))).toBeNull();

    // connId = 0 rejected for stream ops, non-zero connId rejected for PING/PONG
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.OPEN, 0, 0, 0, 0]))).toBeNull();
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.OPENED, 0, 0, 0, 0]))).toBeNull();
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.PING, 0, 0, 0, 1]))).toBeNull();
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.PONG, 0, 0, 0, 1]))).toBeNull();

    // invalid op rejected
    expect(parseClientTcpTunnelFrame(new Uint8Array([0x99, 0, 0, 0, 1]))).toBeNull();

    // OPEN / OPENED / PING / PONG with non-empty payload rejected
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.OPEN, 0, 0, 0, 1, 0x0b, 0xb8]))).toBeNull();
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.OPENED, 0, 0, 0, 1, 0x00]))).toBeNull();
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.PING, 0, 0, 0, 0, 0x00]))).toBeNull();
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.PONG, 0, 0, 0, 0, 0x00]))).toBeNull();

    // CLOSE with unsupported payload rejected
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.CLOSE, 0, 0, 0, 1, 0x03]))).toBeNull();
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.CLOSE, 0, 0, 0, 1, 0x01, 0x01]))).toBeNull();

    // DATA with empty payload or oversize rejected
    expect(parseClientTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_OP.DATA, 0, 0, 0, 1]))).toBeNull();
    const oversize = new Uint8Array(TCP_TUNNEL_CLIENT_HEADER_BYTES + TCP_TUNNEL_LIMITS.MAX_CHUNK_BYTES + 1);
    oversize[0] = TCP_TUNNEL_OP.DATA;
    oversize[4] = 1;
    expect(parseClientTcpTunnelFrame(oversize)).toBeNull();

    expect(() => packClientTcpTunnelFrame(0, TCP_TUNNEL_OP.OPEN)).toThrow();
    expect(() => packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.PING)).toThrow();
    expect(() => packClientTcpTunnelFrame(1, TCP_TUNNEL_OP.OPEN, new Uint8Array([1]))).toThrow();
  });

  it('rejects malformed daemon frames including wrong magic byte and invalid open port', () => {
    const validOpen = packDaemonTcpTunnelOpenFrame(1, 3000);
    expect(validOpen.byteLength).toBe(TCP_TUNNEL_DAEMON_HEADER_BYTES + 2);

    // Wrong magic byte (e.g. 0x01 terminal frame)
    const terminalFrame = new Uint8Array(validOpen);
    terminalFrame[0] = 0x01;
    expect(parseDaemonTcpTunnelFrame(terminalFrame)).toBeNull();

    // Port 0 inside OPEN frame
    const zeroPort = new Uint8Array(validOpen);
    zeroPort[6] = 0;
    zeroPort[7] = 0;
    expect(parseDaemonTcpTunnelFrame(zeroPort)).toBeNull();

    // Stream ID 0 on stream ops; non-zero on PING
    expect(parseDaemonTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_DAEMON_MAGIC, TCP_TUNNEL_OP.CLOSE, 0, 0, 0, 0]))).toBeNull();
    expect(parseDaemonTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_DAEMON_MAGIC, TCP_TUNNEL_OP.PING, 0, 0, 0, 1]))).toBeNull();

    // Invalid OPEN payload length
    expect(
      parseDaemonTcpTunnelFrame(new Uint8Array([TCP_TUNNEL_DAEMON_MAGIC, TCP_TUNNEL_OP.OPEN, 0, 0, 0, 1, 0x01])),
    ).toBeNull();

    expect(() => packDaemonTcpTunnelOpenFrame(1, 0)).toThrow();
    expect(() => packDaemonTcpTunnelOpenFrame(1, 65536)).toThrow();
    expect(() => packDaemonTcpTunnelFrame(1, TCP_TUNNEL_OP.DATA, new Uint8Array(0))).toThrow();
    expect(() => packDaemonTcpTunnelFrame(1, TCP_TUNNEL_OP.OPENED, new Uint8Array([1]))).toThrow();
  });

  it('sanitizes and derives sequential non-privileged sticky preferredPorts (basePort + 0..15)', () => {
    expect(TCP_TUNNEL_STICKY_MIN_PORT).toBe(1024);
    expect(TCP_TUNNEL_PRIVILEGED_PORT_OFFSET).toBe(10000);
    expect(TCP_TUNNEL_MAX_PREFERRED_PORTS).toBe(16);

    expect(isStickyTcpTunnelPort(1023)).toBe(false);
    expect(isStickyTcpTunnelPort(1024)).toBe(true);
    expect(isStickyTcpTunnelPort(65535)).toBe(true);
    expect(isStickyTcpTunnelPort(65536)).toBe(false);
    expect(isStickyTcpTunnelPort(3000.5)).toBe(false);

    expect(sanitizePreferredLocalTunnelPorts(null)).toEqual([]);
    expect(sanitizePreferredLocalTunnelPorts('3000')).toEqual([]);
    expect(
      sanitizePreferredLocalTunnelPorts([
        0, -1, 80, 1023, 65536, 3000.5, Number.NaN, '18101', true,
        18101, 18102, 18101,
        ...Array.from({ length: 20 }, (_, i) => 20000 + i),
      ]),
    ).toEqual([
      18101, 18102,
      ...Array.from({ length: 14 }, (_, i) => 20000 + i),
    ]);

    expect(derivePreferredLocalTunnelPorts(18101)).toEqual(
      Array.from({ length: 16 }, (_, i) => 18101 + i),
    );
    expect(derivePreferredLocalTunnelPorts(80)).toEqual(
      Array.from({ length: 16 }, (_, i) => 10080 + i),
    );
    expect(derivePreferredLocalTunnelPorts(1023)).toEqual(
      Array.from({ length: 16 }, (_, i) => 11023 + i),
    );
    expect(derivePreferredLocalTunnelPorts(1024)).toEqual(
      Array.from({ length: 16 }, (_, i) => 1024 + i),
    );
    expect(derivePreferredLocalTunnelPorts(65530)).toEqual([
      65530, 65531, 65532, 65533, 65534, 65535,
    ]);
    expect(derivePreferredLocalTunnelPorts(0)).toEqual([]);
    expect(derivePreferredLocalTunnelPorts(65536)).toEqual([]);
    expect(derivePreferredLocalTunnelPorts(Number.NaN)).toEqual([]);
  });
});
