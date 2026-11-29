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
    async setMatrixFill() { calls.push('fill'); },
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

function setup(cfg: Partial<AlarmConfig> = {}) {
  const clock = new FakeClock();
  const a = fakeRobot('A');
  const b = fakeRobot('B');
  const audio = { start: vi.fn(), stop: vi.fn() };
  const config = { ...DEFAULT_CONFIG, lightThreshold: 100, ...cfg };
  const engine = new AlarmEngine({
    clock, robots: { a: a as unknown as SpheroRobot, b: b as unknown as SpheroRobot },
    audio, config: () => config, rng: () => 0.5,
  });
  return { clock, a, b, audio, engine };
}

/** Feed accel samples every 50ms for ms duration. */
async function shake(h: ReturnType<typeof setup>, mag: number, ms: number) {
  for (let i = 0; i < ms / 50; i++) {
    await h.clock.advance(50);
    h.a.emit(mag);
  }
}

async function ring(h: ReturnType<typeof setup>) {
  h.engine.arm(h.clock.t + 5000);
  await h.clock.advance(5100);
  await h.clock.advance(10);
}

describe('AlarmEngine', () => {
  it('happy path: ARMED ??RINGING_SHAKE ??RINGING_LIGHT ??DISMISSED', async () => {
    const h = setup();
    h.engine.arm(h.clock.t + 5000);
    expect(h.engine.getState()).toBe('ARMED');
    await h.clock.advance(3000);
    expect(h.engine.getState()).toBe('ARMED');
    await h.clock.advance(2100);
    expect(h.engine.getState()).toBe('RINGING_SHAKE');
    expect(h.audio.start).toHaveBeenCalledWith('loud');
    await h.clock.advance(500);
    expect(h.a.streaming()).toBe(true);
    expect(h.a.calls.some((c) => c.startsWith('roll:'))).toBe(true);
    expect(h.b.calls.some((c) => c.startsWith('roll:'))).toBe(true);
    expect(h.a.calls).toContain('led:255,0,0');
    expect(h.b.calls).toContain('led:255,0,0');
    expect(h.a.calls).toContain('img:shake');
    expect(h.b.calls).toContain('img:light');
    expect(h.a.calls).not.toContain('fill');
    expect(h.b.calls).not.toContain('fill');

    const aCallsBeforeLight = h.a.calls.length;
    const bRollsBeforeLight = h.b.calls.filter((c) => c.startsWith('roll:')).length;
    await shake(h, 2.5, 3100); // deviation 1.5g > 1.2
    expect(h.engine.getState()).toBe('RINGING_LIGHT');
    expect(h.a.calls.slice(aCallsBeforeLight)).toContain('stop');
    expect(h.a.calls.slice(aCallsBeforeLight)).toContain('led:0,255,0');
    const bLightStartIdx = h.b.calls.length;

    h.b.light = 500;
    await h.clock.advance(4000);
    expect(h.engine.getState()).toBe('RINGING_LIGHT');
    expect(h.a.calls.slice(aCallsBeforeLight).some((c) => c.startsWith('roll:'))).toBe(false);
    expect(h.b.calls.filter((c) => c.startsWith('roll:')).length).toBeGreaterThan(bRollsBeforeLight);
    expect(h.b.calls).toContain('led:255,200,0');
    // During RINGING_LIGHT polling, B clears matrix before readAmbientLight and restores LIGHT_ICON after
    const bLightCalls = h.b.calls.slice(bLightStartIdx);
    const firstClear = bLightCalls.indexOf('clear');
    expect(firstClear).toBeGreaterThanOrEqual(0);
    expect(bLightCalls.slice(firstClear + 1)).toContain('img:light');
    await h.clock.advance(2000);
    expect(h.engine.getState()).toBe('DISMISSED');
    expect(h.audio.stop).toHaveBeenCalled();
    await h.clock.advance(10);
    expect(h.b.calls).toContain('stop');
    expect(h.b.calls).toContain('char:O');
    expect(h.a.calls).toContain('char:O');
  });

  it('shake below threshold does not advance', async () => {
    const h = setup();
    await ring(h);
    await shake(h, 1.5, 6000); // deviation 0.5 < 1.2
    expect(h.engine.getState()).toBe('RINGING_SHAKE');
    expect(h.engine.snapshot().shakeMs).toBe(0);
    await shake(h, 2.5, 1000);
    expect(h.engine.snapshot().shakeMs).toBeGreaterThan(800);
    expect(h.engine.getState()).toBe('RINGING_SHAKE');
  });

  it('light dip resets the hold timer', async () => {
    const h = setup();
    await ring(h);
    await shake(h, 2.5, 3100);
    expect(h.engine.getState()).toBe('RINGING_LIGHT');
    h.b.light = 500;
    await h.clock.advance(3000);
    h.b.light = 5;
    await h.clock.advance(700);
    expect(h.engine.snapshot().lightHeldMs).toBe(0);
    h.b.light = 500;
    await h.clock.advance(4000);
    expect(h.engine.getState()).toBe('RINGING_LIGHT');
    await h.clock.advance(2000);
    expect(h.engine.getState()).toBe('DISMISSED');
  });

  it('emergency stop returns to IDLE with audio off and robots stopped', async () => {
    const h = setup();
    await ring(h);
    h.engine.emergencyStop();
    expect(h.engine.getState()).toBe('IDLE');
    expect(h.audio.stop).toHaveBeenCalled();
    await h.clock.advance(10);
    expect(h.a.calls).toContain('stop');
    expect(h.b.calls).toContain('stop');
    expect(h.a.streaming()).toBe(false);
    await shake(h, 2.5, 4000);
    expect(h.engine.getState()).toBe('IDLE');
  });

  it('sends keepalive pings every 30s while armed', async () => {
    const h = setup();
    h.engine.arm(h.clock.t + 3_600_000);
    await h.clock.advance(65_000);
    expect(h.a.calls.filter((c) => c === 'ping').length).toBe(2);
    expect(h.b.calls.filter((c) => c === 'ping').length).toBe(2);
  });

  it('robot disconnect keeps audio, other robot rolling, and resume restores', async () => {
    const h = setup();
    await ring(h);
    await shake(h, 2.5, 500);
    const beforeShake = h.engine.snapshot().shakeMs;
    const bRollsBeforeA = h.b.calls.filter((c) => c.startsWith('roll:')).length;
    h.a.drop();
    expect(h.engine.getState()).toBe('RINGING_SHAKE');
    expect(h.engine.snapshot().disconnected.a).toBe(true);
    expect(h.audio.stop).not.toHaveBeenCalled();
    await h.clock.advance(5000);
    expect(h.b.calls.filter((c) => c.startsWith('roll:')).length).toBeGreaterThan(bRollsBeforeA);

    h.b.drop();
    expect(h.engine.snapshot().disconnected.b).toBe(true);
    h.b.connected = true;
    const bIdxShake = h.b.calls.length;
    await h.engine.resume('b');
    expect(h.b.calls.slice(bIdxShake)).toContain('wake');
    expect(h.b.calls.slice(bIdxShake)).toContain('resetYaw');
    expect(h.b.calls.slice(bIdxShake)).toContain('img:light');

    h.a.connected = true;
    await h.engine.resume('a');
    expect(h.engine.snapshot().disconnected.a).toBe(false);
    expect(h.a.streaming()).toBe(true);
    h.a.emit(2.5);
    expect(h.engine.snapshot().shakeMs).toBe(beforeShake);

    await shake(h, 2.5, 3100);
    expect(h.engine.getState()).toBe('RINGING_LIGHT');
    h.b.light = 500;
    await h.clock.advance(2000);
    expect(h.engine.snapshot().lightHeldMs).toBeGreaterThan(0);
    h.b.drop();
    expect(h.engine.snapshot().lightHeldMs).toBe(0);
    await h.clock.advance(4000);
    expect(h.engine.getState()).toBe('RINGING_LIGHT');
    h.b.connected = true;
    const bIdxLight = h.b.calls.length;
    await h.engine.resume('b');
    expect(h.b.calls.slice(bIdxLight)).toContain('wake');
    expect(h.b.calls.slice(bIdxLight)).toContain('resetYaw');
    expect(h.b.calls.slice(bIdxLight)).toContain('img:light');
    await h.clock.advance(1000);
    expect(h.engine.getState()).toBe('RINGING_LIGHT');
    expect(h.b.calls.slice(bIdxLight)).toContain('clear');
    expect(h.b.calls.slice(bIdxLight).some((c) => c.startsWith('roll:'))).toBe(true);
  });
});
