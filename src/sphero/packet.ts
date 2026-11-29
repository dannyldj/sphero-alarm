/**
 * Sphero V2 packet codec. Ported from spherov2.py (MIT):
 *   spherov2/controls/v2.py  (class Packet: Flags, Encoding, Error, build, parse_response, Manager, Collector)
 *   spherov2/helper.py       (packet_chk, nibble_to_byte, to_bytes big-endian)
 *
 * Wire format (controls/v2.py Packet docstring):
 *   [SOP, FLAGS, TID?, SID?, DID, CID, SEQ, ERR? (responses only), DATA..., CHK, EOP]
 */

// controls/v2.py Packet.Flags
export const Flags = {
  isResponse: 0b1,
  requestsResponse: 0b10,
  requestsOnlyErrorResponse: 0b100,
  isActivity: 0b1000,
  hasTargetId: 0b10000,
  hasSourceId: 0b100000,
  unused: 0b1000000,
  extendedFlags: 0b10000000,
} as const;

// controls/v2.py Packet.Encoding
export const Enc = {
  escape: 0xab,
  start: 0x8d,
  end: 0xd8,
  escapedEscape: 0x23,
  escapedStart: 0x05,
  escapedEnd: 0x50,
} as const;

// controls/v2.py Packet.Error
export const ERROR_NAMES: Record<number, string> = {
  0x00: 'success',
  0x01: 'bad_device_id',
  0x02: 'bad_command_id',
  0x03: 'not_yet_implemented',
  0x04: 'command_is_restricted',
  0x05: 'bad_data_length',
  0x06: 'command_failed',
  0x07: 'bad_parameter_value',
  0x08: 'busy',
  0x09: 'bad_target_id',
  0x0a: 'target_unavailable',
};

// controls/v2.py Processors (PRIMARY = 1, SECONDARY = 2). Target byte = (1 << 4) | proc
// (commands/__init__.py _encode -> helper.nibble_to_byte(1, proc)); source id is always 0x1 (Manager.new_packet).
export const Processor = { primary: 1, secondary: 2 } as const;
export type ProcessorId = (typeof Processor)[keyof typeof Processor];
export const SOURCE_ID = 0x01;

/** Sequence number of unsolicited notifications: spherov2 listeners are keyed (did, cid, 0xff) (commands/*.py). */
export const NOTIFY_SEQ = 0xff;

export interface Packet {
  flags: number;
  did: number;
  cid: number;
  seq: number;
  tid?: number;
  sid?: number;
  err: number; // 0 for non-response packets
  data: Uint8Array;
}

export class PacketDecodingError extends Error {}
export class CommandError extends Error {
  constructor(public code: number, public did: number, public cid: number) {
    super(`Sphero command did=${did} cid=${cid} failed: ${ERROR_NAMES[code] ?? '0x' + code.toString(16)}`);
  }
}

/** helper.packet_chk: 0xff - (sum(payload) & 0xff) */
export function checksum(bytes: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < bytes.length; i++) s += bytes[i];
  return 0xff - (s & 0xff);
}

/** Packet.build: serialize + checksum + escape. Checksum is over the unescaped bytes between SOP and CHK. */
export function encodePacket(p: Omit<Packet, 'err'> & { err?: number }): Uint8Array {
  const body: number[] = [p.flags];
  if (p.flags & Flags.hasTargetId) body.push(p.tid ?? 0);
  if (p.flags & Flags.hasSourceId) body.push(p.sid ?? 0);
  body.push(p.did, p.cid, p.seq);
  if (p.flags & Flags.isResponse) body.push(p.err ?? 0);
  for (const b of p.data) body.push(b);
  body.push(checksum(body));

  const out: number[] = [Enc.start];
  for (const c of body) {
    if (c === Enc.escape) out.push(Enc.escape, Enc.escapedEscape);
    else if (c === Enc.start) out.push(Enc.escape, Enc.escapedStart);
    else if (c === Enc.end) out.push(Enc.escape, Enc.escapedEnd);
    else out.push(c);
  }
  out.push(Enc.end);
  return Uint8Array.from(out);
}

/** Packet.__unescape_data */
export function unescape(bytes: ArrayLike<number>): number[] {
  const raw: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    let b = bytes[i];
    if (b === Enc.escape) {
      const n = bytes[++i];
      if (n === Enc.escapedEscape) b = Enc.escape;
      else if (n === Enc.escapedStart) b = Enc.start;
      else if (n === Enc.escapedEnd) b = Enc.end;
      else throw new PacketDecodingError('Unexpected escaping byte');
    }
    raw.push(b);
  }
  return raw;
}

/** Packet.parse_response (works for responses and notifications). */
export function decodePacket(frame: ArrayLike<number>): Packet {
  if (frame.length < 6) throw new PacketDecodingError('Very small packet');
  if (frame[0] !== Enc.start) throw new PacketDecodingError('Unexpected start of packet');
  if (frame[frame.length - 1] !== Enc.end) throw new PacketDecodingError('Unexpected end of packet');
  const inner = unescape(Array.prototype.slice.call(frame, 1, frame.length - 1));
  const chk = inner.pop();
  if (chk === undefined || checksum(inner) !== chk) throw new PacketDecodingError('Bad response checksum');

  let i = 0;
  const flags = inner[i++];
  let tid: number | undefined;
  let sid: number | undefined;
  if (flags & Flags.hasTargetId) tid = inner[i++];
  if (flags & Flags.hasSourceId) sid = inner[i++];
  if (inner.length < i + 3) throw new PacketDecodingError('Truncated header');
  const did = inner[i++];
  const cid = inner[i++];
  const seq = inner[i++];
  let err = 0;
  if (flags & Flags.isResponse) {
    if (i >= inner.length) throw new PacketDecodingError('Missing error byte');
    err = inner[i++];
  }
  return { flags, did, cid, seq, tid, sid, err, data: Uint8Array.from(inner.slice(i)) };
}

/**
 * Packet.Collector: reassembles frames from arbitrary BLE notification chunks.
 * Frames end at EOP 0xD8 (a raw 0xD8 never appears inside a frame because it is escaped).
 * Unlike the Python version, a malformed frame is reported via onError instead of killing the stream.
 */
export class PacketCollector {
  private buf: number[] = [];
  constructor(private onPacket: (p: Packet) => void, private onError: (e: Error) => void = () => {}) {}
  add(chunk: ArrayLike<number>): void {
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i];
      // resync: a raw SOP can only start a frame; drop garbage before it.
      if (this.buf.length === 0 && b !== Enc.start) continue;
      this.buf.push(b);
      if (b === Enc.end) {
        const frame = this.buf;
        this.buf = [];
        try {
          this.onPacket(decodePacket(frame));
        } catch (e) {
          this.onError(e as Error);
        }
      }
    }
  }
  reset(): void {
    this.buf = [];
  }
}

/** Packet.Manager: builds request packets with a sequence counter (seq = (seq + 1) % 0xff, never 0xff). */
export class PacketBuilder {
  private seq = 0;
  constructor(startSeq = 0) {
    this.seq = startSeq;
  }
  /** flags = requests_response | is_activity; with target: + has_source_id | has_target_id (Manager.new_packet). */
  next(did: number, cid: number, proc?: ProcessorId, data: ArrayLike<number> = []): Packet {
    let flags = Flags.requestsResponse | Flags.isActivity;
    let tid: number | undefined;
    let sid: number | undefined;
    if (proc !== undefined) {
      flags |= Flags.hasSourceId | Flags.hasTargetId;
      tid = (1 << 4) | proc;
      sid = SOURCE_ID;
    }
    const p: Packet = { flags, did, cid, seq: this.seq, tid, sid, err: 0, data: Uint8Array.from(data as ArrayLike<number>) };
    this.seq = (this.seq + 1) % 0xff;
    return p;
  }
}

export function seqKey(did: number, cid: number, seq: number): string {
  return `${did}:${cid}:${seq}`;
}

interface Pending {
  resolve: (p: Packet) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Response matcher: resolves the promise registered for (did, cid, seq) when the response arrives
 * (spherov2 Toy._wait_packet / __new_packet keyed by packet.id). Rejects on timeout or non-zero error byte.
 */
export class ResponseMatcher {
  private pending = new Map<string, Pending>();

  expect(did: number, cid: number, seq: number, timeoutMs = 5000): Promise<Packet> {
    const key = seqKey(did, cid, seq);
    return new Promise<Packet>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`Sphero response timeout did=${did} cid=${cid} seq=${seq}`));
      }, timeoutMs);
      this.pending.set(key, { resolve, reject, timer });
    });
  }

  /** @returns true if the packet answered a pending request. */
  handle(p: Packet): boolean {
    const key = seqKey(p.did, p.cid, p.seq);
    const w = this.pending.get(key);
    if (!w) return false;
    this.pending.delete(key);
    clearTimeout(w.timer);
    if (p.err !== 0) w.reject(new CommandError(p.err, p.did, p.cid));
    else w.resolve(p);
    return true;
  }

  rejectAll(reason: Error): void {
    for (const w of this.pending.values()) {
      clearTimeout(w.timer);
      w.reject(reason);
    }
    this.pending.clear();
  }
}
