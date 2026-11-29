import type { AccelSample, SpheroRobot } from '../sphero';
import { LIGHT_ICON, SHAKE_ICON } from './icons';

export type AlarmState = 'IDLE' | 'ARMED' | 'RINGING_SHAKE' | 'RINGING_LIGHT' | 'DISMISSED';

export interface Clock {
  now(): number; // epoch ms
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(h: unknown): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

export interface AlarmAudio {
  start(level: 'loud' | 'quiet'): void;
  stop(): void;
}

export interface RobotPair {
  a: SpheroRobot;
  b: SpheroRobot;
}

export interface AlarmConfig {
  shakeThresholdG: number; // deviation of |a| from 1g
  shakeTimeMs: number; // cumulative ms above threshold
  lightThreshold: number;
  lightHoldMs: number;
}

export const DEFAULT_CONFIG: AlarmConfig = {
  shakeThresholdG: 1.2,
  shakeTimeMs: 3000,
  lightThreshold: 150,
  lightHoldMs: 5000,
};

export type RobotKey = 'a' | 'b';

export interface EngineSnapshot {
  state: AlarmState;
  triggerAt: number | null;
  shakeMs: number;
  shakeProgress: number; // 0..1
  lightHeldMs: number;
  lightProgress: number; // 0..1
  accelMag: number;
  lightValue: number | null;
  disconnected: Record<RobotKey, boolean>;
}

export interface EngineDeps {
  clock: Clock;
  robots: RobotPair;
  audio: AlarmAudio;
  config: () => AlarmConfig;
  rng?: () => number;
}

/** Matrix character shown on dismissal (matrix font is ASCII). */
export const DONE_CHAR = 'O';
const TICK_MS = 1000;
const KEEPALIVE_MS = 30_000;
const ACCEL_INTERVAL_MS = 50;
// clearMatrix + readAmbientLight + setMatrixImage = ~350ms BLE queue time; >=600ms avoids backlog
const LIGHT_POLL_MS = 600;
const FLASH_MS = 500;
const MAX_SAMPLE_DT = 250;

export class AlarmEngine {
  private d: EngineDeps;
  private rng: () => number;
  private state: AlarmState = 'IDLE';
  private triggerAt: number | null = null;
  private shakeMs = 0;
  private lastSampleAt: number | null = null;
  private accelMag = 1;
  private lightValue: number | null = null;
  private lightHoldStart: number | null = null;
  private lightHeldMs = 0;
  private disc: Record<RobotKey, boolean> = { a: false, b: false };

  private timers: unknown[] = [];
  private unsubs: Array<() => void> = [];
  private stopStream: (() => Promise<void>) | null = null;
  private epoch = 0; // bumps on every state change; invalidates async work
  private lightBusy = false;
  private flashOn = false;
  private rollState: Record<RobotKey, { moving: boolean; phaseEnd: number }> = {
    a: { moving: false, phaseEnd: 0 },
    b: { moving: false, phaseEnd: 0 },
  };
  private lastKeepalive = 0;

  private listeners = new Set<(s: EngineSnapshot) => void>();
  private logListeners = new Set<(msg: string, t: number) => void>();

  constructor(deps: EngineDeps) {
    this.d = deps;
    this.rng = deps.rng ?? Math.random;
  }

  onChange(cb: (s: EngineSnapshot) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  onLog(cb: (msg: string, t: number) => void): () => void {
    this.logListeners.add(cb);
    return () => this.logListeners.delete(cb);
  }

  snapshot(): EngineSnapshot {
    const cfg = this.d.config();
    return {
      state: this.state,
      triggerAt: this.triggerAt,
      shakeMs: this.shakeMs,
      shakeProgress: Math.min(1, this.shakeMs / cfg.shakeTimeMs),
      lightHeldMs: this.lightHeldMs,
      lightProgress: Math.min(1, this.lightHeldMs / cfg.lightHoldMs),
      accelMag: this.accelMag,
      lightValue: this.lightValue,
      disconnected: { ...this.disc },
    };
  }

  getState(): AlarmState {
    return this.state;
  }

  // ---- public commands ----

  /** Arm for an absolute epoch-ms trigger time. */
  arm(triggerAt: number): void {
    if (this.state !== 'IDLE') return;
    this.cleanup();
    this.triggerAt = triggerAt;
    this.resetProgress();
    this.setState('ARMED');
    this.log(`알람 설정: ${new Date(triggerAt).toLocaleTimeString('ko-KR')}`);
    this.watchDisconnects();
    this.lastKeepalive = this.d.clock.now();
    for (const k of ['a', 'b'] as RobotKey[]) void this.safe(k, () => this.robot(k).wake());
    this.timers.push(this.d.clock.setInterval(() => this.armedTick(), TICK_MS));
  }

  /** Emergency stop: everything off, back to IDLE. */
  emergencyStop(): void {
    this.log('비상 정지');
    this.cleanup();
    this.d.audio.stop();
    this.triggerAt = null;
    this.resetProgress();
    this.disc = { a: false, b: false };
    this.setState('IDLE');
    for (const k of ['a', 'b'] as RobotKey[]) {
      void this.safe(k, async () => {
        await this.robot(k).stop();
        await this.robot(k).setMainLed(0, 0, 0);
        await this.robot(k).clearMatrix();
      });
    }
  }

  /** After DISMISSED, return to IDLE. */
  reset(): void {
    if (this.state === 'DISMISSED') this.emergencyStop();
  }

  /** Call after the user reconnected a robot (from a user gesture). Resumes current state. */
  async resume(key: RobotKey): Promise<void> {
    if (!this.robot(key).connected) return;
    this.disc[key] = false;
    this.log(`로봇 ${key.toUpperCase()} 재연결, 상태 복구`);
    if (this.state === 'RINGING_SHAKE') await this.setupShakeRobot(key);
    else if (this.state === 'RINGING_LIGHT') {
      if (key === 'b') await this.setupLightRobot();
      else await this.showShakeDoneOnA();
    } else if (this.state === 'DISMISSED') await this.showDone();
    this.emit();
  }

  // ---- internals ----

  private robot(k: RobotKey): SpheroRobot {
    return this.d.robots[k];
  }

  private log(msg: string): void {
    const t = this.d.clock.now();
    for (const l of this.logListeners) l(msg, t);
  }

  private emit(): void {
    const s = this.snapshot();
    for (const l of this.listeners) l(s);
  }

  private setState(s: AlarmState): void {
    this.state = s;
    this.epoch++;
    this.log(`상태 → ${s}`);
    this.emit();
  }

  private resetProgress(): void {
    this.shakeMs = 0;
    this.lastSampleAt = null;
    this.accelMag = 1;
    this.lightValue = null;
    this.lightHoldStart = null;
    this.lightHeldMs = 0;
  }

  private async safe(k: RobotKey, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (!this.robot(k).connected) this.markDisconnected(k);
      else this.log(`로봇 ${k.toUpperCase()} 오류: ${(e as Error).message ?? e}`);
    }
  }

  private markDisconnected(k: RobotKey): void {
    if (this.disc[k] || this.state === 'IDLE') return;
    this.disc[k] = true;
    if (k === 'a') this.lastSampleAt = null;
    if (k === 'b') {
      this.lightHoldStart = null;
      this.lightHeldMs = 0;
    }
    this.log(`로봇 ${k.toUpperCase()} 연결 끊김 — 다시 연결해 주세요`);
    this.emit();
  }

  private watchDisconnects(): void {
    for (const k of ['a', 'b'] as RobotKey[]) {
      this.unsubs.push(this.robot(k).onDisconnect(() => this.markDisconnected(k)));
    }
  }

  /** Stop timers/streams/subscriptions (not audio). */
  private cleanup(): void {
    for (const t of this.timers) this.d.clock.clearInterval(t);
    this.timers = [];
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.epoch++;
    this.lightBusy = false;
    this.stopAccelStream();
  }

  private stopAccelStream(): void {
    const s = this.stopStream;
    this.stopStream = null;
    if (s) s().catch(() => {});
  }

  private clearTimers(): void {
    for (const t of this.timers) this.d.clock.clearInterval(t);
    this.timers = [];
  }

  private keepalive(): void {
    const now = this.d.clock.now();
    if (now - this.lastKeepalive >= KEEPALIVE_MS) {
      this.lastKeepalive = now;
      for (const k of ['a', 'b'] as RobotKey[]) {
        if (this.robot(k).connected) void this.safe(k, () => this.robot(k).ping());
      }
    }
  }

  private armedTick(): void {
    if (this.state !== 'ARMED') return;
    this.keepalive();
    if (this.d.clock.now() >= (this.triggerAt ?? Infinity)) this.startShake();
  }

  private stepRandomRoll(k: RobotKey, now: number): void {
    const st = this.rollState[k];
    if (now < st.phaseEnd) return;
    const r = this.robot(k);
    if (st.moving) {
      st.moving = false;
      st.phaseEnd = now + 500 + this.rng() * 500; // brief pause
      void this.safe(k, () => r.stop());
    } else {
      st.moving = true;
      st.phaseEnd = now + 2000 + this.rng() * 2000;
      const speed = Math.round(50 + this.rng() * 20);
      const heading = Math.floor(this.rng() * 360);
      void this.safe(k, () => r.roll(speed, heading));
    }
  }

  // ---- RINGING_SHAKE ----

  private startShake(): void {
    this.clearTimers();
    this.setState('RINGING_SHAKE');
    this.d.audio.start('loud');
    const now = this.d.clock.now();
    this.rollState = {
      a: { moving: false, phaseEnd: now },
      b: { moving: false, phaseEnd: now },
    };
    this.flashOn = false;
    this.timers.push(this.d.clock.setInterval(() => this.shakeTick(), FLASH_MS));
    void this.setupShakeRobot('a');
    void this.setupShakeRobot('b');
  }

  private async setupShakeRobot(k: RobotKey): Promise<void> {
    const ep = this.epoch;
    const r = this.robot(k);
    this.rollState[k] = { moving: false, phaseEnd: this.d.clock.now() };
    await this.safe(k, async () => {
      await r.wake();
      await r.resetYaw();
      await r.setMatrixImage(k === 'a' ? SHAKE_ICON : LIGHT_ICON);
      if (k === 'a') {
        const stop = await r.startAccelStream(ACCEL_INTERVAL_MS, (s) => this.onAccel(s, ep));
        if (ep !== this.epoch) {
          stop().catch(() => {});
        } else {
          this.stopAccelStream();
          this.stopStream = stop;
        }
      }
    });
  }

  private shakeTick(): void {
    if (this.state !== 'RINGING_SHAKE') return;
    this.keepalive();
    this.flashOn = !this.flashOn;
    const v = this.flashOn ? 255 : 0;
    const now = this.d.clock.now();
    for (const k of ['a', 'b'] as RobotKey[]) {
      const r = this.robot(k);
      if (!r.connected) {
        this.markDisconnected(k);
        continue;
      }
      // Blink main LED only so the 8x8 matrix keeps showing SHAKE_ICON / LIGHT_ICON.
      void this.safe(k, () => r.setMainLed(v, 0, 0));
      this.stepRandomRoll(k, now);
    }
  }

  private onAccel(s: AccelSample, ep: number): void {
    if (ep !== this.epoch || this.state !== 'RINGING_SHAKE') return;
    const cfg = this.d.config();
    const now = this.d.clock.now();
    const mag = Math.sqrt(s.x * s.x + s.y * s.y + s.z * s.z);
    this.accelMag = mag;
    const dt = this.lastSampleAt === null ? 0 : Math.min(MAX_SAMPLE_DT, now - this.lastSampleAt);
    this.lastSampleAt = now;
    if (Math.abs(mag - 1) >= cfg.shakeThresholdG) this.shakeMs += dt;
    if (this.shakeMs >= cfg.shakeTimeMs) {
      this.shakeMs = cfg.shakeTimeMs;
      void this.startLight();
    } else {
      this.emit();
    }
  }

  // ---- RINGING_LIGHT ----

  private async startLight(): Promise<void> {
    this.clearTimers();
    this.stopAccelStream();
    this.setState('RINGING_LIGHT');
    this.log('흔들기 완료! 로봇 B 조도 단계');
    this.d.audio.start('quiet');
    this.lightHoldStart = null;
    this.lightHeldMs = 0;
    this.flashOn = false;
    void this.showShakeDoneOnA();
    this.timers.push(this.d.clock.setInterval(() => this.lightPoll(), LIGHT_POLL_MS));
    this.timers.push(this.d.clock.setInterval(() => this.lightBlink(), FLASH_MS));
    await this.setupLightRobot();
  }

  private async showShakeDoneOnA(): Promise<void> {
    const a = this.robot('a');
    await this.safe('a', async () => {
      await a.stop();
      await a.setMainLed(0, 255, 0);
      await a.setMatrixFill(0, 255, 0);
    });
  }

  private async setupLightRobot(): Promise<void> {
    const b = this.robot('b');
    this.rollState.b = { moving: false, phaseEnd: this.d.clock.now() };
    await this.safe('b', async () => {
      await b.wake();
      await b.resetYaw();
      await b.setMatrixImage(LIGHT_ICON);
    });
  }

  private lightBlink(): void {
    if (this.state !== 'RINGING_LIGHT') return;
    this.keepalive();
    const b = this.robot('b');
    if (!b.connected) return this.markDisconnected('b');
    this.flashOn = !this.flashOn;
    const on = this.flashOn;
    void this.safe('b', () => b.setMainLed(on ? 255 : 0, on ? 200 : 0, 0));
    this.stepRandomRoll('b', this.d.clock.now());
  }

  private lightPoll(): void {
    if (this.state !== 'RINGING_LIGHT' || this.lightBusy) return;
    const b = this.robot('b');
    if (!b.connected) {
      this.markDisconnected('b');
      this.lightHoldStart = null;
      return;
    }
    const ep = this.epoch;
    this.lightBusy = true;
    void this.pollLightOnce(ep);
  }

  private async pollLightOnce(ep: number): Promise<void> {
    const b = this.robot('b');
    try {
      // Clear matrix briefly so LED glow does not skew the sensor underneath it.
      await b.clearMatrix();
      if (ep !== this.epoch || this.state !== 'RINGING_LIGHT') return;
      const v = await b.readAmbientLight();
      if (ep !== this.epoch || this.state !== 'RINGING_LIGHT') return;
      const cfg = this.d.config();
      const now = this.d.clock.now();
      this.lightValue = v;
      if (v >= cfg.lightThreshold) {
        if (this.lightHoldStart === null) this.lightHoldStart = now;
        this.lightHeldMs = now - this.lightHoldStart;
      } else {
        if (this.lightHoldStart !== null) this.log('조도 하락 — 유지 시간 초기화');
        this.lightHoldStart = null;
        this.lightHeldMs = 0;
      }
      if (this.lightHeldMs >= cfg.lightHoldMs) {
        this.dismiss();
        return;
      }
      this.emit();
      await b.setMatrixImage(LIGHT_ICON);
    } catch {
      if (!b.connected) this.markDisconnected('b');
    } finally {
      if (ep === this.epoch) this.lightBusy = false;
    }
  }

  // ---- DISMISSED ----

  private dismiss(): void {
    this.cleanup();
    this.d.audio.stop();
    this.lightHeldMs = this.d.config().lightHoldMs;
    this.setState('DISMISSED');
    this.log('알람 해제!');
    this.watchDisconnects();
    void this.showDone();
  }

  private async showDone(): Promise<void> {
    for (const k of ['a', 'b'] as RobotKey[]) {
      const r = this.robot(k);
      void this.safe(k, async () => {
        await r.stop();
        await r.setMainLed(0, 255, 0);
        await r.setMatrixChar(DONE_CHAR, 0, 255, 0);
      });
    }
  }
}
