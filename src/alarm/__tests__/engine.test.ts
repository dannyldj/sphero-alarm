import { describe, it, expect, vi } from 'vitest';
import { AlarmEngine, DEFAULT_CONFIG, type Clock, type AlarmConfig } from '../engine';
import { LIGHT_ICON, SHAKE_ICON } from '../icons';
import type { AccelSample, SpheroRobot } from '../../sphero';

class FakeClock implements Clock {
  t = 1_000_000;
  private timers: { id: number; fn: () => void; ms: number; next: number }[] = [];
  private seq = 0;
  now() { return this.t; }
  setInterval(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.push({ id, fn, ms, next: this.t + ms });
    return id;
  }
  clearInterval(h: unknown) { this.timers = this.timers.filter((x) => x.id !== h); }
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.next <= end).sort((a, b) => a.next - b.next)[0];
      if (!due) break;
      this.t = due.next;
      due.next += due.ms;
      due.fn();
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }
    this.t = end;
  }
}

function fakeRobot(name: string) {
  let streamCb: ((s: AccelSample) => void) | null = null;
  const calls: string[] = [];
  const dcs: Array<() => void> = [];
  const r = {
    id: name, name, connected: true, light: 10,
    calls,
    async connect() {}, async disconnect() {},
    onDisconnect(cb: () => void) { dcs.push(cb); return () => {}; },
    async wake() { calls.push('wake'); }, async sleep() {}, async deepSleep() {},
    async ping() { calls.push('ping'); },
    async getBatteryVoltage() { return 4; },
    async setMainLed(rr: number, g: number, b: number) { calls.push(`led:${rr},${g},${b}`); },
    async setMatrixFill(rr: number, g: number, b: number) { calls.push(`fill:${rr},${g},${b}`); },
    async setMatrixImage(pixels: ReadonlyArray<ReadonlyArray<readonly [number, number, number]>>) {
      const tag = pixels === SHAKE_ICON ? 'shake' : pixels === LIGHT_ICON ? 'light' : 'other';
      calls.push(`img:${tag}`);
    },
    async setMatrixChar(c: string) { calls.push(`char:${c}`); },
    async clearMatrix() { calls.push('clear'); },
    async roll(s: number, h: number) { calls.push(`roll:${s},${h}`); },
    async stop() { calls.push('stop'); },
    async resetYaw() { calls.push('resetYaw'); },
    async startAccelStream(_i: number, cb: (s: AccelSample) => void) {
      streamCb = cb;
      return async () => { if (streamCb === cb) streamCb = null; };
    },
    async readAmbientLight() { return r.light; },
    emit(mag: number) { streamCb?.({ x: mag, y: 0, z: 0, t: 0 }); },
    streaming: () => streamCb !== null,
    drop() { r.connected = false; dcs.forEach((c) => c()); },
  };
  return r;
}

// rng() = 0.5 → every color is palette index 2 (blue).
const ANSWER = 2;
const BLUE_FILL = 'fill:0,0,255';
// 1.5s lead-in + 4 colors × 2.5s
const SHOW_MS = 1500 + 4 * 2500 + 300;

function setup(cfg: Partial<AlarmConfig> = {}) {
  const clock = new FakeClock();
  const a = fakeRobot('A');
  const b = fakeRobot('B');
  const c = fakeRobot('C');
  const audio = { start: vi.fn(), stop: vi.fn() };
  const config = { ...DEFAULT_CONFIG, lightThreshold: 100, ...cfg };
  const engine = new AlarmEngine({
    clock,
    robots: { a: a as unknown as SpheroRobot, b: b as unknown as SpheroRobot, c: c as unknown as SpheroRobot },
    audio, config: () => config, rng: () => 0.5,
  });
  return { clock, a, b, c, audio, engine, config };
}
type H = ReturnType<typeof setup>;

/** Feed accel samples every 50ms for ms duration. */
async function shake(h: H, mag: number, ms: number) {
  for (let i = 0; i < ms / 50; i++) {
    await h.clock.advance(50);
    h.a.emit(mag);
  }
}

async function ring(h: H) {
  h.engine.arm(h.clock.t + 5000);
  await h.clock.advance(5100);
  await h.clock.advance(10);
}

async function lightUp(h: H) {
  h.b.light = 500;
  await h.clock.advance(6000);
}

async function solveColors(h: H) {
  if (h.engine.snapshot().color.phase === 'showing') await h.clock.advance(SHOW_MS);
  expect(h.engine.snapshot().color.phase).toBe('input');
  for (let i = 0; i < h.engine.snapshot().color.length; i++) h.engine.colorInput(ANSWER);
  await h.clock.advance(10);
}

describe('AlarmEngine', () => {
  it('all three missions start together when the alarm rings', async () => {
    const h = setup();
    h.engine.arm(h.clock.t + 5000);
    expect(h.engine.getState()).toBe('ARMED');
    await h.clock.advance(3000);
    expect(h.engine.getState()).toBe('ARMED');
    await h.clock.advance(2100);
    expect(h.engine.getState()).toBe('RINGING');
    expect(h.audio.start).toHaveBeenCalledWith('loud');
    await h.clock.advance(2000);

    // A: shake icon, rolling, red blink, accel streaming
    expect(h.a.streaming()).toBe(true);
    expect(h.a.calls).toContain('img:shake');
    expect(h.a.calls.some((c) => c.startsWith('roll:'))).toBe(true);
    expect(h.a.calls).toContain('led:255,0,0');
    // B: light icon, rolling, yellow blink, light polling already active
    expect(h.b.calls).toContain('img:light');
    expect(h.b.calls.some((c) => c.startsWith('roll:'))).toBe(true);
    expect(h.b.calls).toContain('led:255,200,0');
    const firstClear = h.b.calls.indexOf('clear');
    expect(firstClear).toBeGreaterThanOrEqual(0);
    expect(h.b.calls.slice(firstClear + 1)).toContain('img:light');
    // C: stays in place and shows the color sequence
    expect(h.c.calls.some((c) => c.startsWith('roll:'))).toBe(false);
    expect(h.c.calls).toContain(BLUE_FILL);
    expect(h.c.calls).toContain('led:0,0,255');
    const snap = h.engine.snapshot();
    expect(snap.color.phase).toBe('showing');
    expect(snap.color.length).toBe(4);
    expect(snap.color.step).toBe(0);
  });

  it('moves robots A and B forward for about three seconds before random rolling', async () => {
    const h = setup();
    await ring(h);

    expect(h.a.calls).toContain('roll:60,0');
    expect(h.b.calls).toContain('roll:60,0');
    await h.clock.advance(2500);
    expect(h.a.calls.filter((c) => c.startsWith('roll:'))).toEqual(['roll:60,0']);
    expect(h.b.calls.filter((c) => c.startsWith('roll:'))).toEqual(['roll:60,0']);

    await h.clock.advance(2000);
    expect(h.a.calls.filter((c) => c.startsWith('roll:')).length).toBeGreaterThan(1);
    expect(h.b.calls.filter((c) => c.startsWith('roll:')).length).toBeGreaterThan(1);
  });

  it('dismisses only after shake, light and color missions are all done', async () => {
    const h = setup();
    await ring(h);

    await shake(h, 2.5, 3100); // deviation 1.5g > 1.2
    let s = h.engine.snapshot();
    expect(s.done).toEqual({ a: true, b: false, c: false });
    expect(h.engine.getState()).toBe('RINGING');
    expect(h.audio.start).toHaveBeenLastCalledWith('quiet');
    expect(h.a.streaming()).toBe(false);
    expect(h.a.calls).toContain('fill:0,255,0');
    const aAfter = h.a.calls.length;

    await lightUp(h);
    s = h.engine.snapshot();
    expect(s.done).toEqual({ a: true, b: true, c: false });
    expect(h.engine.getState()).toBe('RINGING');
    expect(h.b.calls).toContain('fill:0,255,0');
    expect(h.a.calls.slice(aAfter).some((c) => c.startsWith('roll:'))).toBe(false);
    const bAfter = h.b.calls.length;
    await h.clock.advance(3000);
    // B no longer rolls or polls light once done
    expect(h.b.calls.slice(bAfter).some((c) => c.startsWith('roll:') || c === 'clear')).toBe(false);

    await solveColors(h);
    expect(h.engine.getState()).toBe('DISMISSED');
    expect(h.audio.stop).toHaveBeenCalled();
    await h.clock.advance(10);
    for (const r of [h.a, h.b, h.c]) {
      expect(r.calls).toContain('stop');
      expect(r.calls).toContain('char:O');
    }
  });

  it('missions can be completed in any order', async () => {
    const h = setup();
    await ring(h);
    await solveColors(h);
    expect(h.engine.snapshot().done.c).toBe(true);
    expect(h.c.calls).toContain('fill:0,255,0');
    await lightUp(h);
    expect(h.engine.snapshot().done.b).toBe(true);
    expect(h.engine.getState()).toBe('RINGING');
    await shake(h, 2.5, 3100);
    expect(h.engine.getState()).toBe('DISMISSED');
  });

  it('color input is locked while robot C is still showing the sequence', async () => {
    const h = setup();
    await ring(h);
    await h.clock.advance(3000);
    expect(h.engine.snapshot().color.phase).toBe('showing');
    h.engine.colorInput(ANSWER);
    expect(h.engine.snapshot().color.input).toEqual([]);
    h.engine.colorRetry(); // also ignored while showing
    expect(h.engine.snapshot().color.attempt).toBe(1);
  });

  it('shows colors with a blank between them so repeats are distinguishable', async () => {
    const h = setup();
    await ring(h);
    await h.clock.advance(SHOW_MS);
    const seen = h.c.calls.filter((c) => c === BLUE_FILL || c === 'clear');
    // initial clear, then (fill, clear) × 4
    expect(seen.filter((c) => c === BLUE_FILL).length).toBe(4);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).not.toBe(seen[i - 1]);
    expect(h.c.calls).toContain('char:?');
  });

  it('wrong color fails the attempt, and retry shows a new sequence', async () => {
    const h = setup();
    await ring(h);
    await h.clock.advance(SHOW_MS);
    h.engine.colorInput(ANSWER);
    h.engine.colorInput(0); // wrong
    let s = h.engine.snapshot();
    expect(s.color.phase).toBe('failed');
    expect(s.color.input).toEqual([ANSWER, 0]);
    await h.clock.advance(10);
    expect(h.c.calls).toContain('char:X');
    h.engine.colorInput(ANSWER); // ignored after failure
    expect(h.engine.snapshot().color.input).toEqual([ANSWER, 0]);

    h.engine.colorRetry();
    s = h.engine.snapshot();
    expect(s.color.phase).toBe('showing');
    expect(s.color.attempt).toBe(2);
    expect(s.color.input).toEqual([]);
    await solveColors(h);
    expect(h.engine.snapshot().done.c).toBe(true);
  });

  it('uses the configured color count', async () => {
    const h = setup({ colorCount: 3, colorIntervalMs: 2000 });
    await ring(h);
    expect(h.engine.snapshot().color.length).toBe(3);
    await h.clock.advance(1500 + 3 * 2000 + 300);
    expect(h.engine.snapshot().color.phase).toBe('input');
  });

  it('shake below threshold does not advance', async () => {
    const h = setup();
    await ring(h);
    await shake(h, 1.5, 6000); // deviation 0.5 < 1.2
    expect(h.engine.snapshot().done.a).toBe(false);
    expect(h.engine.snapshot().shakeMs).toBe(0);
    await shake(h, 2.5, 1000);
    expect(h.engine.snapshot().shakeMs).toBeGreaterThan(800);
    expect(h.engine.snapshot().done.a).toBe(false);
  });

  it('light dip resets the hold timer', async () => {
    const h = setup();
    await ring(h);
    h.b.light = 500;
    await h.clock.advance(3000);
    h.b.light = 5;
    await h.clock.advance(700);
    expect(h.engine.snapshot().lightHeldMs).toBe(0);
    h.b.light = 500;
    await h.clock.advance(4000);
    expect(h.engine.snapshot().done.b).toBe(false);
    await h.clock.advance(2000);
    expect(h.engine.snapshot().done.b).toBe(true);
  });

  it('emergency stop returns to IDLE with audio off and robots stopped', async () => {
    const h = setup();
    await ring(h);
    h.engine.emergencyStop();
    expect(h.engine.getState()).toBe('IDLE');
    expect(h.audio.stop).toHaveBeenCalled();
    await h.clock.advance(10);
    for (const r of [h.a, h.b, h.c]) expect(r.calls).toContain('stop');
    expect(h.a.streaming()).toBe(false);
    const s = h.engine.snapshot();
    expect(s.color.phase).toBe('idle');
    expect(s.done).toEqual({ a: false, b: false, c: false });
    await shake(h, 2.5, 4000);
    expect(h.engine.getState()).toBe('IDLE');
  });

  it('sends keepalive pings to all robots every 30s while armed', async () => {
    const h = setup();
    h.engine.arm(h.clock.t + 3_600_000);
    await h.clock.advance(65_000);
    for (const r of [h.a, h.b, h.c]) expect(r.calls.filter((c) => c === 'ping').length).toBe(2);
  });

  it('robot disconnect keeps audio and other missions, and resume restores', async () => {
    const h = setup();
    await ring(h);
    await shake(h, 2.5, 500);
    const beforeShake = h.engine.snapshot().shakeMs;
    const bRollsBeforeA = h.b.calls.filter((c) => c.startsWith('roll:')).length;
    h.a.drop();
    expect(h.engine.getState()).toBe('RINGING');
    expect(h.engine.snapshot().disconnected.a).toBe(true);
    expect(h.audio.stop).not.toHaveBeenCalled();
    await h.clock.advance(5000);
    expect(h.b.calls.filter((c) => c.startsWith('roll:')).length).toBeGreaterThan(bRollsBeforeA);

    h.a.connected = true;
    await h.engine.resume('a');
    expect(h.engine.snapshot().disconnected.a).toBe(false);
    expect(h.a.streaming()).toBe(true);
    h.a.emit(2.5);
    expect(h.engine.snapshot().shakeMs).toBe(beforeShake);

    h.b.light = 500;
    await h.clock.advance(2000);
    expect(h.engine.snapshot().lightHeldMs).toBeGreaterThan(0);
    h.b.drop();
    expect(h.engine.snapshot().lightHeldMs).toBe(0);
    await h.clock.advance(4000);
    expect(h.engine.snapshot().done.b).toBe(false);
    h.b.connected = true;
    const bIdx = h.b.calls.length;
    await h.engine.resume('b');
    expect(h.b.calls.slice(bIdx)).toEqual(expect.arrayContaining(['wake', 'resetYaw', 'img:light']));
    await h.clock.advance(1000);
    expect(h.b.calls.slice(bIdx)).toContain('clear');
    expect(h.b.calls.slice(bIdx).some((c) => c.startsWith('roll:'))).toBe(true);
  });

  it('robot C disconnect mid-sequence pauses, and resume replays the same sequence', async () => {
    const h = setup();
    await ring(h);
    await h.clock.advance(4000);
    h.c.drop();
    await h.clock.advance(SHOW_MS);
    let s = h.engine.snapshot();
    expect(s.disconnected.c).toBe(true);
    expect(s.color.phase).toBe('showing'); // never advanced to input while C was away

    h.c.connected = true;
    await h.engine.resume('c');
    s = h.engine.snapshot();
    expect(s.disconnected.c).toBe(false);
    expect(s.color.attempt).toBe(1);
    expect(s.color.step).toBe(-1);
    await solveColors(h);
    expect(h.engine.snapshot().done.c).toBe(true);
  });

  it('works with only robot A connected', async () => {
    const h = setup();
    h.b.connected = false;
    h.c.connected = false;
    await ring(h);
    const s = h.engine.snapshot();
    expect(s.active).toEqual({ a: true, b: false, c: false });
    expect(s.color.phase).toBe('idle');
    expect(h.a.streaming()).toBe(true);

    await shake(h, 2.5, 3100);
    expect(h.engine.getState()).toBe('DISMISSED');
    expect(h.audio.stop).toHaveBeenCalled();
    expect(h.b.calls).toHaveLength(0);
    expect(h.c.calls).toHaveLength(0);
  });

  it('works with only robot C connected', async () => {
    const h = setup();
    h.a.connected = false;
    h.b.connected = false;
    await ring(h);
    expect(h.engine.snapshot().active).toEqual({ a: false, b: false, c: true });
    await solveColors(h);
    expect(h.engine.getState()).toBe('DISMISSED');
    expect(h.a.calls).toHaveLength(0);
    expect(h.b.calls).toHaveLength(0);
  });

  it('works with A and B connected (C missing)', async () => {
    const h = setup();
    h.c.connected = false;
    await ring(h);
    expect(h.engine.snapshot().active).toEqual({ a: true, b: true, c: false });
    await shake(h, 2.5, 3100);
    expect(h.engine.getState()).toBe('RINGING');
    await lightUp(h);
    expect(h.engine.getState()).toBe('DISMISSED');
    expect(h.c.calls).toHaveLength(0);
  });

  it('refuses to arm when no robots are connected', () => {
    const h = setup();
    h.a.connected = false;
    h.b.connected = false;
    h.c.connected = false;
    expect(h.engine.arm(h.clock.t + 5000)).toBe(false);
    expect(h.engine.getState()).toBe('IDLE');
  });

  it('ignores disconnects and resume calls for inactive robots', async () => {
    const h = setup();
    h.b.connected = false;
    await ring(h);
    h.b.drop();
    expect(h.engine.snapshot().disconnected.b).toBe(false);
    h.b.connected = true;
    await h.engine.resume('b');
    expect(h.b.calls).toHaveLength(0);
  });
});
