import { describe, it, expect, vi } from 'vitest';
import {
  checksum, encodePacket, decodePacket, unescape, PacketBuilder, PacketCollector, ResponseMatcher, Processor,
  Flags, CommandError,
} from '../packet';
import * as C from '../commands';
import { SpheroClient } from '../client';
import { createWebBluetoothRobot, API_SERVICE, API_CHAR, ANTIDOS_SERVICE, ANTIDOS_CHAR } from '../webBluetoothRobot';

/*
 * Hand derivations, following spherov2.py controls/v2.py Packet.build and helper.packet_chk:
 *   chk = 0xFF - (sum(bytes between SOP and CHK) & 0xFF); then escape 0xAB->AB 23, 0x8D->AB 05, 0xD8->AB 50.
 *   Request flags = requests_response(0x02) | is_activity(0x08) = 0x0A; with target also |0x10|0x20 = 0x3A.
 *
 * V1 wake (Power did 0x13, cid 0x0D, no target, seq 0):
 *   0A 13 0D 00 -> sum 10+19+13+0 = 42 = 0x2A, chk = 0xFF-0x2A = 0xD5
 *   => 8D 0A 13 0D 00 D5 D8
 *
 * V2 roll speed 100 heading 270 flags 0 (Drive did 0x16, cid 7, SECONDARY: tid 0x12, sid 0x01, seq 5, data 64 01 0E 00):
 *   3A 12 01 16 07 05 64 01 0E 00 -> 58+18+1+22+7+5+100+1+14+0 = 226 = 0xE2, chk = 0x1D
 *   => 8D 3A 12 01 16 07 05 64 01 0E 00 1D D8
 *
 * V3 escape 0xAB in data: speed 171 (0xAB) heading 0, seq 0:
 *   3A 12 01 16 07 00 AB 00 00 00 -> 58+18+1+22+7+0+171 = 277 -> &0xFF = 0x15, chk = 0xEA
 *   => 8D 3A 12 01 16 07 00 AB 23 00 00 00 EA D8
 *
 * V4 escape 0x8D in data: speed 0, heading 141 (0x008D), seq 0:
 *   3A 12 01 16 07 00 00 00 8D 00 -> 106+141 = 247 = 0xF7, chk = 0x08
 *   => 8D 3A 12 01 16 07 00 00 00 AB 05 00 08 D8
 *
 * V5 escape 0xD8 in checksum: wake with seq 0xFD: sum = 0x2A+0xFD = 0x127 -> 0x27, chk = 0xFF-0x27 = 0xD8 -> escaped
 *   => 8D 0A 13 0D FD AB 50 D8
 *
 * V6 response (ping did 0x10 cid 0 seq 3, flags is_response=1, err 0): sum 1+16+0+3+0 = 20 = 0x14, chk 0xEB
 *   => 8D 01 10 00 03 00 EB D8
 *
 * V7 battery response (did 0x13 cid 3 seq 7 err 0 data 01 AE = 430 -> 4.30 V):
 *   sum 1+19+3+7+0+1+174 = 205 = 0xCD, chk 0x32 => 8D 01 13 03 07 00 01 AE 32 D8
 *
 * V8 streaming notification: flags 0x20 (has_source_id), sid 0x02, did 0x18, cid 0x02, seq 0xFF,
 *   data = float32 BE of x=1.0 (3F 80 00 00), y=-1.0 (BF 80 00 00), z=0.5 (3F 00 00 00):
 *   header 32+2+24+2+255 = 315; data 63+128+191+128+63 = 573; total 888 = 0x378 -> 0x78; chk = 0x87
 *   => 8D 20 02 18 02 FF 3F 80 00 00 BF 80 00 00 3F 00 00 00 87 D8
 */
const hex = (s: string) => Uint8Array.from(s.trim().split(/\s+/).map((h) => parseInt(h, 16)));
const toHex = (b: Uint8Array) => Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(' ').toUpperCase();

const V1 = '8D 0A 13 0D 00 D5 D8';
const V2 = '8D 3A 12 01 16 07 05 64 01 0E 00 1D D8';
const V3 = '8D 3A 12 01 16 07 00 AB 23 00 00 00 EA D8';
const V4 = '8D 3A 12 01 16 07 00 00 00 AB 05 00 08 D8';
const V5 = '8D 0A 13 0D FD AB 50 D8';
const V6 = '8D 01 10 00 03 00 EB D8';
const V7 = '8D 01 13 03 07 00 01 AE 32 D8';
const V8 = '8D 20 02 18 02 FF 3F 80 00 00 BF 80 00 00 3F 00 00 00 87 D8';

const req = (flags: number, did: number, cid: number, seq: number, data: number[] = [], tid?: number, sid?: number) =>
  ({ flags, did, cid, seq, tid, sid, data: Uint8Array.from(data) });

describe('checksum', () => {
  it('is 0xFF - (sum & 0xFF)', () => {
    expect(checksum([0x0a, 0x13, 0x0d, 0x00])).toBe(0xd5);
    expect(checksum([])).toBe(0xff);
    expect(checksum([0xff, 0x01])).toBe(0xff);
  });
});

describe('encode', () => {
  it('V1 wake without target', () => {
    expect(toHex(encodePacket(req(0x0a, 0x13, 0x0d, 0)))).toBe(V1);
  });
  it('V2 roll with target/source', () => {
    expect(toHex(encodePacket(req(0x3a, 0x16, 7, 5, [100, 1, 0x0e, 0], 0x12, 1)))).toBe(V2);
  });
  it('V3/V4/V5 escaping of AB, 8D, D8', () => {
    expect(toHex(encodePacket(req(0x3a, 0x16, 7, 0, [0xab, 0, 0, 0], 0x12, 1)))).toBe(V3);
    expect(toHex(encodePacket(req(0x3a, 0x16, 7, 0, [0, 0, 0x8d, 0], 0x12, 1)))).toBe(V4);
    expect(toHex(encodePacket(req(0x0a, 0x13, 0x0d, 0xfd)))).toBe(V5);
  });
});

describe('decode', () => {
  it('unescape', () => {
    expect(unescape([0xab, 0x23, 0xab, 0x05, 0xab, 0x50, 1])).toEqual([0xab, 0x8d, 0xd8, 1]);
    expect(() => unescape([0xab, 0x99])).toThrow();
  });
  it('V6 ping response', () => {
    const p = decodePacket(hex(V6));
    expect(p).toMatchObject({ did: 0x10, cid: 0, seq: 3, err: 0, flags: Flags.isResponse });
    expect(p.data.length).toBe(0);
  });
  it('V7 battery response', () => {
    const p = decodePacket(hex(V7));
    expect(C.parseBatteryVoltage(p.data)).toBeCloseTo(4.3, 5);
  });
  it('roundtrips escaped requests (incl. target/source)', () => {
    for (const v of [V2, V3, V4, V5]) {
      const p = decodePacket(hex(v));
      expect(toHex(encodePacket(p))).toBe(v);
    }
    expect(decodePacket(hex(V3)).data).toEqual(Uint8Array.from([0xab, 0, 0, 0]));
    const p2 = decodePacket(hex(V2));
    expect([p2.tid, p2.sid]).toEqual([0x12, 1]);
  });
  it('rejects bad checksum / framing', () => {
    expect(() => decodePacket(hex('8D 01 10 00 03 00 EC D8'))).toThrow(/checksum/);
    expect(() => decodePacket(hex('8C 01 10 00 03 00 EB D8'))).toThrow(/start/);
    expect(() => decodePacket(hex('8D 01 10 00 03 00 EB D7'))).toThrow(/end/);
  });
  it('V8 streaming notification parses to accel floats', () => {
    const p = decodePacket(hex(V8));
    expect(p).toMatchObject({ did: 24, cid: 2, seq: 0xff, sid: 2 });
    expect(C.parseAccelNotification(p.data)).toEqual({ x: 1, y: -1, z: 0.5 });
  });
});

describe('PacketBuilder / commands', () => {
  it('increments seq modulo 0xFF (never 0xFF)', () => {
    const b = new PacketBuilder(0xfd);
    expect([b.next(1, 1).seq, b.next(1, 1).seq, b.next(1, 1).seq, b.next(1, 1).seq]).toEqual([0xfd, 0xfe, 0, 1]);
  });
  it('builds wake exactly like V1 and roll like V2', () => {
    const b = new PacketBuilder(0);
    const w = C.wake();
    expect(toHex(encodePacket(b.next(w.did, w.cid, w.proc, w.data)))).toBe(V1);
    const b2 = new PacketBuilder(5);
    const r = C.driveWithHeading(100, 270);
    expect(r.proc).toBe(Processor.secondary);
    expect(toHex(encodePacket(b2.next(r.did, r.cid, r.proc, r.data)))).toBe(V2);
  });
  it('command payloads', () => {
    expect(C.driveWithHeading(-100, 0).data).toEqual([100, 0x00, 180, 1]);
    expect(C.setMatrixFill(1, 2, 3)).toMatchObject({ did: 26, cid: 47, proc: 2, data: [1, 2, 3] });
    expect(C.setMatrixChar('A', 9, 8, 7)).toMatchObject({ cid: 66, data: [9, 8, 7, 65] });
    expect(C.setSensorStreamingMask(50, 0, C.ACCEL_MASK).data).toEqual([0, 50, 0, 0x00, 0x00, 0xe0, 0x00]);
    expect(C.setExtendedSensorStreamingMask(0).data).toEqual([0, 0, 0, 0]);
    expect(C.setMainLed(1, 2, 3)).toMatchObject({ cid: 28, proc: 1, data: [0x3f, 1, 2, 3, 1, 2, 3] });
    expect(C.getAmbientLight()).toMatchObject({ did: 24, cid: 48, proc: 2 });
    // Power.enter_deep_sleep (did 19 = 0x13, cid 0, no proc, payload [0])
    // sum: 0x0A + 0x13 + 0 + 0 + 0 = 0x1D -> chk = 0xFF - 0x1D = 0xE2 => 8D 0A 13 00 00 00 E2 D8
    const ds = C.enterDeepSleep();
    expect(ds).toEqual({ did: 19, cid: 0, data: [0] });
    expect(toHex(encodePacket(new PacketBuilder(0).next(ds.did, ds.cid, ds.proc, ds.data)))).toBe('8D 0A 13 00 00 00 E2 D8');

    // Compressed matrix animation commands (commands/io.py, toy/bolt.py, sphero_edu.py)
    // saveCompressedAnimation(0, 1, false, [0,0,0, 255,0,0], [0]) at seq 0:
    //   3A 12 01 1A 31 00 00 01 00 02 00 00 00 FF 00 00 00 01 00 00 -> sum=411=0x19B -> &FF=0x9B -> chk=0x64
    const anim = C.saveCompressedAnimation(0, 1, false, [0, 0, 0, 255, 0, 0], [0]);
    expect(toHex(encodePacket(new PacketBuilder(0).next(anim.did, anim.cid, anim.proc, anim.data)))).toBe(
      '8D 3A 12 01 1A 31 00 00 01 00 02 00 00 00 FF 00 00 00 01 00 00 64 D8',
    );
    // playCompressedAnimation(0, true) at seq 1:
    //   3A 12 01 1A 43 01 00 01 -> sum=172=0xAC -> chk=0x53
    const play = C.playCompressedAnimation(0, true);
    expect(toHex(encodePacket(new PacketBuilder(1).next(play.did, play.cid, play.proc, play.data)))).toBe(
      '8D 3A 12 01 1A 43 01 00 01 53 D8',
    );
    // resetMatrixAnimation() at seq 2:
    //   3A 12 01 1A 38 02 -> sum=161=0xA1 -> chk=0x5E
    const rst = C.resetMatrixAnimation();
    expect(toHex(encodePacket(new PacketBuilder(2).next(rst.did, rst.cid, rst.proc, rst.data)))).toBe(
      '8D 3A 12 01 1A 38 02 5E D8',
    );
  });
  it('encodeCompressedMatrixFrame packs 4 bit-planes bottom-to-top, clamps RGB, and caps palette at 16', () => {
    const grid: [number, number, number][][] = Array.from({ length: 8 }, () =>
      Array.from({ length: 8 }, () => [0, 0, 0] as [number, number, number]),
    );
    grid[0][0] = [300, -5, 0]; // top-left -> palette index 0 = [255,0,0]
    grid[7][7] = [0, 255, 0]; // bottom-right -> palette index 2 = [0,255,0] (index 1 = [0,0,0])
    const { palette, frame } = C.encodeCompressedMatrixFrame(grid);
    expect(palette).toEqual([255, 0, 0, 0, 0, 0, 0, 255, 0]);
    expect(frame.length).toBe(32);
    // plane 0: row7=0xFE, rows 6..1=0xFF, row0=0x7F
    expect(frame.slice(0, 8)).toEqual([0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]);
    // plane 1: row7=0x01, others 0
    expect(frame.slice(8, 16)).toEqual([0x01, 0, 0, 0, 0, 0, 0, 0]);
    expect(frame.slice(16, 32)).toEqual(new Array(16).fill(0));

    const saveSpec = C.saveCompressedFrame64Bit(0, frame);
    expect(saveSpec).toMatchObject({ did: 26, cid: 48, proc: 2 });
    expect(saveSpec.data.length).toBe(34);
    expect(saveSpec.data.slice(0, 2)).toEqual([0, 0]);

    // >16 unique colors quantize down to <=16 palette entries (48 bytes)
    const manyColors = Array.from({ length: 8 }, (_, r) =>
      Array.from({ length: 8 }, (__, c) => [r * 32, c * 32, (r + c) * 16] as [number, number, number]),
    );
    const q = C.encodeCompressedMatrixFrame(manyColors);
    expect(q.palette.length).toBeLessThanOrEqual(16 * 3);
    expect(q.frame.length).toBe(32);
  });
});

describe('PacketCollector', () => {
  it('reassembles frames split across BLE chunks and merged frames', () => {
    const got: number[] = [];
    const c = new PacketCollector((p) => got.push(p.seq));
    const all = Uint8Array.from([...hex(V6), ...hex(V7), ...hex(V8)]);
    for (let i = 0; i < all.length; i += 7) c.add(all.slice(i, i + 7));
    expect(got).toEqual([3, 7, 0xff]);
  });
  it('reports a corrupt frame and keeps going', () => {
    const got: number[] = [];
    const errs: Error[] = [];
    const c = new PacketCollector((p) => got.push(p.seq), (e) => errs.push(e));
    c.add(hex('8D 01 10 00 03 00 00 D8'));
    c.add(hex(V6));
    expect(errs.length).toBe(1);
    expect(got).toEqual([3]);
  });
});

describe('ResponseMatcher', () => {
  it('resolves by seq, rejects on error byte and on timeout', async () => {
    vi.useFakeTimers();
    const m = new ResponseMatcher();
    const ok = m.expect(0x10, 0, 3, 1000);
    m.handle(decodePacket(hex(V6)));
    await expect(ok).resolves.toMatchObject({ seq: 3 });

    const bad = m.expect(1, 2, 3, 1000);
    const badAssert = expect(bad).rejects.toBeInstanceOf(CommandError);
    m.handle({ flags: 1, did: 1, cid: 2, seq: 3, err: 8, data: new Uint8Array() });
    await badAssert;

    const t = m.expect(9, 9, 9, 1000);
    const tAssert = expect(t).rejects.toThrow(/timeout/);
    vi.advanceTimersByTime(1001);
    await tAssert;
    vi.useRealTimers();
  });
});

describe('SpheroClient', () => {
  it('writes 20-byte chunks one at a time and resolves from the response', async () => {
    const writes: Uint8Array[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const client = new SpheroClient(async (b) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      writes.push(b);
      inFlight--;
    }, { gapMs: 0, timeoutMs: 500 });
    const a = client.send(C.ping()); // seq 0
    const b = client.send(C.getBatteryVoltage()); // seq 1
    await new Promise((r) => setTimeout(r, 20));
    expect(writes.length).toBe(2);
    expect(maxInFlight).toBe(1);
    // responses split across two notifications
    const ping = encodePacket({ flags: 1, did: 16, cid: 0, seq: 0, err: 0, data: new Uint8Array() });
    client.handleData(ping.slice(0, 3));
    client.handleData(ping.slice(3));
    await expect(a).resolves.toMatchObject({ seq: 0 });
    client.handleData(encodePacket({ flags: 1, did: 19, cid: 3, seq: 1, err: 0, data: Uint8Array.from([1, 0xae]) }));
    expect(C.parseBatteryVoltage((await b).data)).toBeCloseTo(4.3);
  });
  it('splits long packets and delivers notifications', async () => {
    const sizes: number[] = [];
    const client = new SpheroClient(async (b) => { sizes.push(b.length); }, { gapMs: 0, timeoutMs: 50 });
    const got: number[] = [];
    client.onNotify(24, 2, (p) => got.push(p.data.length));
    const p = client.send(C.setSensorStreamingMask(50, 0, C.ACCEL_MASK));
    p.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(sizes.every((n) => n <= 20)).toBe(true);
    client.handleData(hex(V8));
    expect(got).toEqual([12]);
    await expect(p).rejects.toThrow(/timeout/);
  });
});

function makeMockBle(opts: {
  connectImpl?: () => Promise<unknown>;
  antiWriteImpl?: () => Promise<void>;
  apiStartNotifyImpl?: () => Promise<void>;
  gattConnected?: boolean;
} = {}) {
  const devListeners = new Map<string, Set<() => void>>();
  const charListeners = new Map<string, Set<(ev: Event) => void>>();
  let apiWrites = 0;

  const emitChar = (bytes: Uint8Array) => {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ev = { target: { value: dv } } as unknown as Event;
    charListeners.get('characteristicvaluechanged')?.forEach((fn) => fn(ev));
  };

  const antiChar = { writeValueWithResponse: vi.fn(opts.antiWriteImpl ?? (async () => {})) };
  const apiChar = {
    addEventListener: (type: string, fn: (ev: Event) => void) => {
      if (!charListeners.has(type)) charListeners.set(type, new Set());
      charListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: Event) => void) => {
      charListeners.get(type)?.delete(fn);
    },
    startNotifications: vi.fn(opts.apiStartNotifyImpl ?? (async () => {})),
    writeValueWithResponse: vi.fn(async (buf: Uint8Array) => {
      apiWrites++;
      const pkt = decodePacket(buf);
      const ack = encodePacket({ flags: Flags.isResponse, did: pkt.did, cid: pkt.cid, seq: pkt.seq, err: 0, data: new Uint8Array() });
      queueMicrotask(() => emitChar(ack));
    }),
  };

  const server = {
    getPrimaryService: vi.fn(async (uuid: string) => ({
      getCharacteristic: vi.fn(async (cuuid: string) => {
        if (uuid === ANTIDOS_SERVICE && cuuid === ANTIDOS_CHAR) return antiChar;
        if (uuid === API_SERVICE && cuuid === API_CHAR) return apiChar;
        throw new Error(`Unexpected ${uuid}/${cuuid}`);
      }),
    })),
  };

  const gatt = {
    connected: opts.gattConnected ?? true,
    connect: vi.fn(opts.connectImpl ?? (async () => server)),
    disconnect: vi.fn(),
  };

  const device = {
    id: 'dev-1',
    name: 'SB-1234',
    gatt,
    addEventListener: (type: string, fn: () => void) => {
      if (!devListeners.has(type)) devListeners.set(type, new Set());
      devListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      devListeners.get(type)?.delete(fn);
    },
  };

  const requestDevice = vi.fn(async () => device);
  return {
    device,
    gatt,
    server,
    requestDevice,
    emitChar,
    emitDisconnect: () => devListeners.get('gattserverdisconnected')?.forEach((fn) => fn()),
    getApiWrites: () => apiWrites,
  };
}

describe('WebBluetoothRobot reconnect', () => {
  it('reconfigures accel stream after disconnect and reconnect on the same instance', async () => {
    const ble = makeMockBle();
    vi.stubGlobal('navigator', { bluetooth: { requestDevice: ble.requestDevice } });
    try {
      const robot = createWebBluetoothRobot();
      await robot.connect();
      const samples: number[] = [];
      await robot.startAccelStream(50, (s) => samples.push(s.x));
      expect(ble.getApiWrites()).toBe(3);

      ble.emitDisconnect();
      expect(robot.connected).toBe(false);

      await robot.connect();
      await robot.startAccelStream(50, (s) => samples.push(s.x));
      expect(ble.getApiWrites()).toBe(6);

      ble.emitChar(hex(V8));
      expect(samples).toEqual([1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses SB- and BP- filters by default and supports acceptAllDevices', async () => {
    const ble = makeMockBle();
    vi.stubGlobal('navigator', { bluetooth: { requestDevice: ble.requestDevice } });
    try {
      await createWebBluetoothRobot().connect();
      expect(ble.requestDevice).toHaveBeenNthCalledWith(1, {
        filters: [{ namePrefix: 'SB-' }, { namePrefix: 'BP-' }],
        optionalServices: [API_SERVICE, ANTIDOS_SERVICE],
      });

      await createWebBluetoothRobot({ acceptAllDevices: true }).connect();
      expect(ble.requestDevice).toHaveBeenNthCalledWith(2, {
        acceptAllDevices: true,
        optionalServices: [API_SERVICE, ANTIDOS_SERVICE],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retries gatt.connect() once after 300ms when disconnected and prefixes stage errors', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const ble = makeMockBle({
      gattConnected: false,
      connectImpl: async () => {
        attempts++;
        if (attempts === 1) throw new Error('transient link error');
        ble.gatt.connected = true;
        return ble.server;
      },
    });
    vi.stubGlobal('navigator', { bluetooth: { requestDevice: ble.requestDevice } });
    try {
      const robot = createWebBluetoothRobot();
      const p = robot.connect();
      await vi.advanceTimersByTimeAsync(300);
      await p;
      expect(ble.gatt.connect).toHaveBeenCalledTimes(2);
      expect(robot.connected).toBe(true);

      const failGatt = makeMockBle({
        gattConnected: false,
        connectImpl: async () => { throw new Error('link down'); },
      });
      vi.stubGlobal('navigator', { bluetooth: { requestDevice: failGatt.requestDevice } });
      const gattErr = expect(createWebBluetoothRobot().connect()).rejects.toThrow('GATT 연결: link down');
      await vi.advanceTimersByTimeAsync(300);
      await gattErr;
      expect(failGatt.gatt.connect).toHaveBeenCalledTimes(2);

      const failAntiDos = makeMockBle({
        antiWriteImpl: async () => { throw new Error('write rejected'); },
      });
      vi.stubGlobal('navigator', { bluetooth: { requestDevice: failAntiDos.requestDevice } });
      await expect(createWebBluetoothRobot().connect()).rejects.toThrow('Anti-DOS: write rejected');

      const failApi = makeMockBle({
        apiStartNotifyImpl: async () => { throw new Error('notify denied'); },
      });
      vi.stubGlobal('navigator', { bluetooth: { requestDevice: failApi.requestDevice } });
      await expect(createWebBluetoothRobot().connect()).rejects.toThrow('API 서비스/알림: notify denied');
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('deepSleep swallows immediate BLE disconnect before ACK and propagates errors if still connected', async () => {
    // 1. Robot drops BLE immediately before replying
    const bleDrop = makeMockBle();
    const apiCharDrop = (await (await bleDrop.server.getPrimaryService(API_SERVICE)).getCharacteristic(API_CHAR)) as unknown as {
      writeValueWithResponse: ReturnType<typeof vi.fn>;
    };
    apiCharDrop.writeValueWithResponse.mockImplementationOnce(async () => {
      bleDrop.gatt.connected = false;
      queueMicrotask(() => bleDrop.emitDisconnect());
    });
    vi.stubGlobal('navigator', { bluetooth: { requestDevice: bleDrop.requestDevice } });
    try {
      const robot = createWebBluetoothRobot();
      await robot.connect();
      await expect(robot.deepSleep()).resolves.toBeUndefined();
      expect(robot.connected).toBe(false);

      // 2. Robot stays connected and returns CommandError (e.g. bad_command_id) -> rethrows
      const bleErr = makeMockBle();
      const apiCharErr = (await (await bleErr.server.getPrimaryService(API_SERVICE)).getCharacteristic(API_CHAR)) as unknown as {
        writeValueWithResponse: ReturnType<typeof vi.fn>;
      };
      apiCharErr.writeValueWithResponse.mockImplementationOnce(async (buf: Uint8Array) => {
        const pkt = decodePacket(buf);
        const nack = encodePacket({ flags: Flags.isResponse, did: pkt.did, cid: pkt.cid, seq: pkt.seq, err: 2, data: new Uint8Array() });
        queueMicrotask(() => bleErr.emitChar(nack));
      });
      vi.stubGlobal('navigator', { bluetooth: { requestDevice: bleErr.requestDevice } });
      const robot2 = createWebBluetoothRobot();
      await robot2.connect();
      await expect(robot2.deepSleep()).rejects.toBeInstanceOf(CommandError);
      expect(robot2.connected).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('setMatrixImage sends compressed animation packets, caches repeat uploads, and resets on clearMatrix/setMatrixChar', async () => {
    const devListeners = new Map<string, Set<() => void>>();
    const charListeners = new Map<string, Set<(ev: Event) => void>>();
    const sentCids: number[] = [];

    const emitChar = (bytes: Uint8Array) => {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const ev = { target: { value: dv } } as unknown as Event;
      charListeners.get('characteristicvaluechanged')?.forEach((fn) => fn(ev));
    };

    const collector = new PacketCollector((pkt) => {
      sentCids.push(pkt.cid);
      const ack = encodePacket({ flags: Flags.isResponse, did: pkt.did, cid: pkt.cid, seq: pkt.seq, err: 0, data: new Uint8Array() });
      queueMicrotask(() => emitChar(ack));
    });

    const antiChar = { writeValueWithResponse: vi.fn(async () => {}) };
    const apiChar = {
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        if (!charListeners.has(type)) charListeners.set(type, new Set());
        charListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        charListeners.get(type)?.delete(fn);
      },
      startNotifications: vi.fn(async () => {}),
      writeValueWithResponse: vi.fn(async (buf: Uint8Array) => {
        collector.add(buf);
      }),
    };
    const server = {
      getPrimaryService: vi.fn(async (uuid: string) => ({
        getCharacteristic: vi.fn(async (cuuid: string) => (uuid === ANTIDOS_SERVICE && cuuid === ANTIDOS_CHAR ? antiChar : apiChar)),
      })),
    };
    const device = {
      id: 'dev-m',
      name: 'SB-MAT',
      gatt: { connected: true, connect: vi.fn(async () => server), disconnect: vi.fn() },
      addEventListener: (t: string, f: () => void) => {
        if (!devListeners.has(t)) devListeners.set(t, new Set());
        devListeners.get(t)!.add(f);
      },
      removeEventListener: (t: string, f: () => void) => devListeners.get(t)?.delete(f),
    };

    vi.stubGlobal('navigator', { bluetooth: { requestDevice: vi.fn(async () => device) } });
    try {
      const robot = createWebBluetoothRobot();
      await robot.connect();
      const icon: [number, number, number][][] = Array.from({ length: 8 }, (_, r) =>
        Array.from({ length: 8 }, (__, c) => (r === c ? [255, 200, 0] : [0, 0, 0])),
      );

      await robot.setMatrixImage(icon);
      expect(sentCids).toEqual([48, 49, 67]);

      sentCids.length = 0;
      await robot.clearMatrix();
      expect(sentCids).toEqual([56, 47]);

      // Same icon reuses cached frame/animation on robot (single play command)
      sentCids.length = 0;
      await robot.setMatrixImage(icon);
      expect(sentCids).toEqual([67]);

      sentCids.length = 0;
      await robot.setMatrixChar('O', 0, 255, 0);
      expect(sentCids).toEqual([56, 66]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
