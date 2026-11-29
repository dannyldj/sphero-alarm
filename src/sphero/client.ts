import {
  PacketBuilder, PacketCollector, ResponseMatcher, encodePacket, NOTIFY_SEQ, Flags,
  type Packet,
} from './packet';
import type { CommandSpec } from './commands';

/**
 * Transport-independent protocol client: builds packets, writes them (serialized, chunked),
 * reassembles incoming BLE chunks and matches responses by (did,cid,seq).
 */
export class SpheroClient {
  private builder = new PacketBuilder();
  private matcher = new ResponseMatcher();
  private collector: PacketCollector;
  private queue: Promise<void> = Promise.resolve();
  private listeners = new Map<string, Set<(p: Packet) => void>>();

  /**
   * @param writeChunk one GATT write (writeValueWithResponse) of <= chunkSize bytes
   * @param chunkSize spherov2/toy/__init__.py __process_packet writes payload[:20] slices
   * @param gapMs spherov2 sleeps toy_type.cmd_safe_interval after each packet (BOLT: 0.075 s, toy/bolt.py ToyType)
   */
  constructor(
    private writeChunk: (bytes: Uint8Array) => Promise<void>,
    private opts: { chunkSize?: number; gapMs?: number; timeoutMs?: number } = {},
  ) {
    this.collector = new PacketCollector((p) => this.dispatch(p), (e) => console.warn('[sphero] bad frame', e.message));
  }

  /** Feed raw characteristic-value bytes from a notification. */
  handleData(chunk: ArrayLike<number>): void {
    this.collector.add(chunk);
  }

  private dispatch(p: Packet): void {
    // Responses carry is_response; async notifications use seq 0xff (spherov2 listener keys).
    if ((p.flags & Flags.isResponse) && this.matcher.handle(p)) return;
    if (p.seq === NOTIFY_SEQ || !(p.flags & Flags.isResponse)) {
      const set = this.listeners.get(`${p.did}:${p.cid}`);
      set?.forEach((f) => f(p));
    }
  }

  onNotify(did: number, cid: number, cb: (p: Packet) => void): () => void {
    const key = `${did}:${cid}`;
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(cb);
    return () => set!.delete(cb);
  }

  /** Send a command and await its response (rejects on timeout / error byte). */
  send(spec: CommandSpec): Promise<Packet> {
    const pkt = this.builder.next(spec.did, spec.cid, spec.proc, spec.data);
    const response = this.matcher.expect(pkt.did, pkt.cid, pkt.seq, this.opts.timeoutMs ?? 5000);
    response.catch(() => {}); // avoid unhandled rejection if the write fails first
    const bytes = encodePacket(pkt);
    const chunkSize = this.opts.chunkSize ?? 20;
    const gap = this.opts.gapMs ?? 75;
    // One GATT write at a time, across all commands.
    const written = this.queue.then(async () => {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        await this.writeChunk(bytes.slice(i, i + chunkSize));
      }
      if (gap > 0) await new Promise((r) => setTimeout(r, gap));
    });
    this.queue = written.catch(() => {});
    return written.then(() => response);
  }

  close(reason = new Error('Sphero link closed')): void {
    this.matcher.rejectAll(reason);
    this.collector.reset();
  }
}
