import type { AccelSample, SpheroRobot } from '../sphero';
import { COLOR_PALETTE } from './colors';
import { LIGHT_ICON, SHAKE_ICON } from './icons';

export type AlarmState = 'IDLE' | 'ARMED' | 'RINGING' | 'DISMISSED';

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

/** a: shake mission, b: light mission, c: color-sequence mission (stays in place). */
export type RobotKey = 'a' | 'b' | 'c';
export const ROBOT_KEYS: readonly RobotKey[] = ['a', 'b', 'c'];
export type RobotSet = Record<RobotKey, SpheroRobot>;

export interface AlarmConfig {
  shakeThresholdG: number; // deviation of |a| from 1g
  shakeTimeMs: number; // cumulative ms above threshold
  lightThreshold: number;
  lightHoldMs: number;
  colorCount: number; // how many colors robot C shows
  colorIntervalMs: number; // time per color (shown, then a short blank)
}

export const DEFAULT_CONFIG: AlarmConfig = {
  shakeThresholdG: 1.2,
  shakeTimeMs: 3000,
  lightThreshold: 150,
  lightHoldMs: 5000,
  colorCount: 4,
  colorIntervalMs: 2500,
};

/**
 * showing: robot C is playing the sequence (panel input locked)
 * input:   user enters the order on the panel
 * failed:  wrong color entered; waits for "다시 하기"
 */
export type ColorPhase = 'idle' | 'showing' | 'input' | 'failed' | 'done';

export interface ColorSnapshot {
  phase: ColorPhase;
  length: number;
  /** index of the color being shown (showing phase), -1 otherwise */
  step: number;
  /** palette indices entered so far in this attempt */
  input: number[];
  attempt: number;
}

export interface EngineSnapshot {
  state: AlarmState;
  triggerAt: number | null;
  shakeMs: number;
  shakeProgress: number; // 0..1
  lightHeldMs: number;
  lightProgress: number; // 0..1
  accelMag: number;
  lightValue: number | null;
  color: ColorSnapshot;
  active: Record<RobotKey, boolean>;
  done: Record<RobotKey, boolean>;
  disconnected: Record<RobotKey, boolean>;
}

export interface EngineDeps {
  clock: Clock;
  robots: RobotSet;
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
const INITIAL_FORWARD_MS = 3000;
const INITIAL_FORWARD_SPEED = 60;
const MAX_SAMPLE_DT = 250;
const COLOR_TICK_MS = 250;
/** blank before the first color so the user can look at robot C */
const COLOR_LEAD_MS = 1500;
/** blank between colors so repeated colors are distinguishable */
const COLOR_GAP_MS = 500;

const flags = (v: boolean): Record<RobotKey, boolean> => ({ a: v, b: v, c: v });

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
  private active = flags(false);
  private done = flags(false);
  private disc = flags(false);

  // color mission
  private colorSeq: number[] = [];
  private colorInputs: number[] = [];
  private colorPhase: ColorPhase = 'idle';
  private colorStep = -1;
  private colorShowStart = 0;
  private colorShown: string | null = null;
  private colorAttempt = 0;

  private timers: unknown[] = [];
  private unsubs: Array<() => void> = [];
  private stopStream: (() => Promise<void>) | null = null;
  private epoch = 0; // bumps on every state change; invalidates async work
  private lightBusy = false;
  private flashOn = false;
  private rollState: Record<'a' | 'b', { ready: boolean; moving: boolean; phaseEnd: number }> = {
    a: { ready: false, moving: false, phaseEnd: 0 },
    b: { ready: false, moving: false, phaseEnd: 0 },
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
      color: {
        phase: this.colorPhase,
        length: this.colorSeq.length,
        step: this.colorStep,
        input: [...this.colorInputs],
        attempt: this.colorAttempt,
      },
      active: { ...this.active },
      done: { ...this.done },
      disconnected: { ...this.disc },
    };
  }

  getState(): AlarmState {
    return this.state;
  }

  // ---- public commands ----

  /** Arm for an absolute epoch-ms trigger time. Returns false if not idle or no robot is connected. */
  arm(triggerAt: number): boolean {
    if (this.state !== 'IDLE') return false;
    const active: Record<RobotKey, boolean> = {
      a: this.robot('a').connected,
      b: this.robot('b').connected,
      c: this.robot('c').connected,
    };
    if (!ROBOT_KEYS.some((k) => active[k])) {
      this.log('연결된 로봇이 없어 알람을 설정할 수 없습니다');
      return false;
    }
    this.cleanup();
    this.triggerAt = triggerAt;
    this.active = active;
    this.resetProgress();
    this.setState('ARMED');
    this.log(`알람 설정: ${new Date(triggerAt).toLocaleTimeString('ko-KR')}`);
    this.log(`진행할 미션: ${this.activeKeys().map((k) => k.toUpperCase()).join(', ')}`);
    this.watchDisconnects();
    this.lastKeepalive = this.d.clock.now();
    for (const k of this.activeKeys()) void this.safe(k, () => this.robot(k).wake());
    this.timers.push(this.d.clock.setInterval(() => this.armedTick(), TICK_MS));
    return true;
  }

  /** Emergency stop: everything off, back to IDLE. */
  emergencyStop(): void {
    this.log('비상 정지');
    this.cleanup();
    this.d.audio.stop();
    this.triggerAt = null;
    this.resetProgress();
    this.active = flags(false);
    this.disc = flags(false);
    this.setState('IDLE');
    for (const k of ROBOT_KEYS) {
      if (!this.robot(k).connected) continue;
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

  /** Panel color button pressed (palette index). */
  colorInput(index: number): void {
    if (this.state !== 'RINGING' || !this.active.c || this.done.c || this.colorPhase !== 'input') return;
    const pos = this.colorInputs.length;
    this.colorInputs.push(index);
    if (this.colorSeq[pos] !== index) {
      this.colorPhase = 'failed';
      this.log(`색 순서 틀림 (${pos + 1}번째) — '다시 하기'를 눌러 주세요`);
      void this.safe('c', () => this.robot('c').setMatrixChar('X', 255, 0, 0));
      this.emit();
      return;
    }
    if (this.colorInputs.length >= this.colorSeq.length) this.completeMission('c');
    else this.emit();
  }

  /** Panel "다시 하기": show a new color sequence on robot C. */
  colorRetry(): void {
    if (this.state !== 'RINGING' || !this.active.c || this.done.c) return;
    if (this.colorPhase !== 'input' && this.colorPhase !== 'failed') return;
    this.log('색 맞추기 다시 하기');
    this.startColorShow(true);
  }

  /** Call after the user reconnected a robot (from a user gesture). Resumes current state. */
  async resume(key: RobotKey): Promise<void> {
    if (!this.active[key] || !this.robot(key).connected) return;
    this.disc[key] = false;
    this.log(`로봇 ${key.toUpperCase()} 재연결, 상태 복구`);
    if (this.state === 'RINGING') {
      if (this.done[key]) await this.showMissionDone(key);
      else if (key === 'c') this.resumeColor();
      else await this.setupRingRobot(key);
    } else if (this.state === 'DISMISSED') await this.showDone();
    this.emit();
  }

  // ---- internals ----

  private robot(k: RobotKey): SpheroRobot {
    return this.d.robots[k];
  }

  private activeKeys(): RobotKey[] {
    return ROBOT_KEYS.filter((k) => this.active[k]);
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
    this.done = flags(false);
    this.colorSeq = [];
    this.colorInputs = [];
    this.colorPhase = 'idle';
    this.colorStep = -1;
    this.colorShown = null;
    this.colorAttempt = 0;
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
    if (!this.active[k] || this.disc[k] || this.state === 'IDLE') return;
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
    for (const k of this.activeKeys()) {
      this.unsubs.push(this.robot(k).onDisconnect(() => this.markDisconnected(k)));
    }
  }

  /** Stop timers/streams/subscriptions (not audio). */
  private cleanup(): void {
    this.clearTimers();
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
      for (const k of this.activeKeys()) {
        if (this.robot(k).connected) void this.safe(k, () => this.robot(k).ping());
      }
    }
  }

  private armedTick(): void {
    if (this.state !== 'ARMED') return;
    this.keepalive();
    if (this.d.clock.now() >= (this.triggerAt ?? Infinity)) this.startRinging();
  }

  private stepRandomRoll(k: 'a' | 'b', now: number): void {
    const st = this.rollState[k];
    if (!st.ready) return;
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

  // ---- RINGING: active missions run in parallel ----

  private startRinging(): void {
    this.clearTimers();
    this.setState('RINGING');
    this.d.audio.start('loud');
    const now = this.d.clock.now();
    this.rollState = {
      a: { ready: false, moving: false, phaseEnd: now },
      b: { ready: false, moving: false, phaseEnd: now },
    };
    this.flashOn = false;
    this.timers.push(this.d.clock.setInterval(() => this.ringTick(), FLASH_MS));
    this.timers.push(this.d.clock.setInterval(() => this.lightPoll(), LIGHT_POLL_MS));
    this.timers.push(this.d.clock.setInterval(() => this.colorTick(), COLOR_TICK_MS));
    if (this.active.a) void this.setupRingRobot('a');
    if (this.active.b) void this.setupRingRobot('b');
    if (this.active.c) this.startColorShow(true);
  }

  private async setupRingRobot(k: 'a' | 'b'): Promise<void> {
    const ep = this.epoch;
    const r = this.robot(k);
    this.rollState[k] = { ready: false, moving: false, phaseEnd: this.d.clock.now() };
    await this.safe(k, async () => {
      await r.wake();
      await r.resetYaw();
      await r.setMatrixImage(k === 'a' ? SHAKE_ICON : LIGHT_ICON);
      if (k === 'a') {
        const stop = await r.startAccelStream(ACCEL_INTERVAL_MS, (s) => this.onAccel(s, ep));
        if (ep !== this.epoch || this.done.a) {
          stop().catch(() => {});
        } else {
          this.stopAccelStream();
          this.stopStream = stop;
        }
      }
      if (ep !== this.epoch || this.state !== 'RINGING' || this.done[k] || !r.connected) return;
      await r.roll(INITIAL_FORWARD_SPEED, 0);
      if (ep !== this.epoch || this.state !== 'RINGING' || this.done[k] || !r.connected) return;
      this.rollState[k] = {
        ready: true,
        moving: true,
        phaseEnd: this.d.clock.now() + INITIAL_FORWARD_MS,
      };
    });
  }

  /** Blink + random roll for robots A and B while their mission is open. */
  private ringTick(): void {
    if (this.state !== 'RINGING') return;
    this.keepalive();
    this.flashOn = !this.flashOn;
    const on = this.flashOn;
    const now = this.d.clock.now();
    for (const k of ['a', 'b'] as const) {
      if (!this.active[k] || this.done[k]) continue;
      const r = this.robot(k);
      if (!r.connected) {
        this.markDisconnected(k);
        continue;
      }
      // Blink main LED only so the 8x8 matrix keeps showing its mission icon.
      const [cr, cg] = k === 'a' ? [255, 0] : [255, 200];
      void this.safe(k, () => r.setMainLed(on ? cr : 0, on ? cg : 0, 0));
      this.stepRandomRoll(k, now);
    }
  }

  private completeMission(k: RobotKey): void {
    if (this.done[k] || this.state !== 'RINGING') return;
    this.done[k] = true;
    const cfg = this.d.config();
    if (k === 'a') {
      this.shakeMs = cfg.shakeTimeMs;
      this.stopAccelStream();
      this.log('흔들기 미션 완료!');
    } else if (k === 'b') {
      this.lightHeldMs = cfg.lightHoldMs;
      this.log('조도 미션 완료!');
    } else {
      this.colorPhase = 'done';
      this.colorStep = -1;
      this.log('색 맞추기 미션 완료!');
    }
    if (this.activeKeys().every((key) => this.done[key])) {
      this.dismiss();
      return;
    }
    if (k === 'a') this.d.audio.start('quiet');
    void this.showMissionDone(k);
    this.emit();
  }

  private async showMissionDone(k: RobotKey): Promise<void> {
    const r = this.robot(k);
    await this.safe(k, async () => {
      await r.stop();
      await r.setMainLed(0, 255, 0);
      await r.setMatrixFill(0, 255, 0);
    });
  }

  // ---- shake (A) ----

  private onAccel(s: AccelSample, ep: number): void {
    if (ep !== this.epoch || this.state !== 'RINGING' || this.done.a) return;
    const cfg = this.d.config();
    const now = this.d.clock.now();
    const mag = Math.sqrt(s.x * s.x + s.y * s.y + s.z * s.z);
    this.accelMag = mag;
    const dt = this.lastSampleAt === null ? 0 : Math.min(MAX_SAMPLE_DT, now - this.lastSampleAt);
    this.lastSampleAt = now;
    if (Math.abs(mag - 1) >= cfg.shakeThresholdG) this.shakeMs += dt;
    if (this.shakeMs >= cfg.shakeTimeMs) this.completeMission('a');
    else this.emit();
  }

  // ---- light (B) ----

  private lightPoll(): void {
    if (this.state !== 'RINGING' || !this.active.b || this.done.b || this.lightBusy) return;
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
    const stale = () => ep !== this.epoch || this.state !== 'RINGING' || this.done.b;
    try {
      // Clear matrix briefly so LED glow does not skew the sensor underneath it.
      await b.clearMatrix();
      if (stale()) return;
      const v = await b.readAmbientLight();
      if (stale()) return;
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
        this.completeMission('b');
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

  // ---- color sequence (C) ----

  private newColorSequence(): number[] {
    const n = Math.max(1, Math.min(8, Math.round(this.d.config().colorCount)));
    return Array.from({ length: n }, () =>
      Math.min(COLOR_PALETTE.length - 1, Math.floor(this.rng() * COLOR_PALETTE.length)),
    );
  }

  private startColorShow(newSequence: boolean): void {
    if (newSequence || this.colorSeq.length === 0) this.colorSeq = this.newColorSequence();
    this.colorInputs = [];
    this.colorPhase = 'showing';
    this.colorStep = -1;
    this.colorShown = null;
    this.colorAttempt++;
    this.colorShowStart = this.d.clock.now() + COLOR_LEAD_MS;
    const c = this.robot('c');
    if (c.connected) {
      void this.safe('c', async () => {
        await c.stop();
        await c.setMainLed(0, 0, 0);
        await c.clearMatrix();
      });
    }
    this.emit();
  }

  private resumeColor(): void {
    if (this.colorPhase === 'showing') {
      // replay the same sequence from the start
      this.colorAttempt--;
      this.startColorShow(false);
    } else if (this.colorPhase === 'input') void this.showColorPrompt();
    else if (this.colorPhase === 'failed') void this.safe('c', () => this.robot('c').setMatrixChar('X', 255, 0, 0));
  }

  private async showColorPrompt(): Promise<void> {
    const c = this.robot('c');
    await this.safe('c', async () => {
      await c.setMainLed(0, 0, 0);
      await c.setMatrixChar('?', 255, 255, 255);
    });
  }

  private colorTick(): void {
    if (this.state !== 'RINGING' || !this.active.c || this.done.c || this.colorPhase !== 'showing') return;
    const c = this.robot('c');
    if (!c.connected) {
      // paused until resume('c') replays the sequence
      this.markDisconnected('c');
      return;
    }
    const elapsed = this.d.clock.now() - this.colorShowStart;
    if (elapsed < 0) return;
    const interval = Math.max(500, this.d.config().colorIntervalMs);
    const slot = Math.floor(elapsed / interval);
    if (slot >= this.colorSeq.length) {
      this.colorPhase = 'input';
      this.colorStep = -1;
      this.log('색 표시 완료 — 패널에서 본 순서대로 누르세요');
      void this.showColorPrompt();
      this.emit();
      return;
    }
    const gap = Math.min(COLOR_GAP_MS, interval / 3);
    const on = elapsed - slot * interval < interval - gap;
    const key = `${slot}:${on}`;
    if (key === this.colorShown) return;
    this.colorShown = key;
    this.colorStep = slot;
    if (on) {
      const [r, g, b] = COLOR_PALETTE[this.colorSeq[slot]].rgb;
      void this.safe('c', async () => {
        await c.setMatrixFill(r, g, b);
        await c.setMainLed(r, g, b);
      });
    } else {
      void this.safe('c', async () => {
        await c.clearMatrix();
        await c.setMainLed(0, 0, 0);
      });
    }
    this.emit();
  }

  // ---- DISMISSED ----

  private dismiss(): void {
    this.cleanup();
    this.d.audio.stop();
    this.setState('DISMISSED');
    this.log('알람 해제! 모든 미션 완료');
    this.watchDisconnects();
    void this.showDone();
  }

  private async showDone(): Promise<void> {
    for (const k of this.activeKeys()) {
      const r = this.robot(k);
      void this.safe(k, async () => {
        await r.stop();
        await r.setMainLed(0, 255, 0);
        await r.setMatrixChar(DONE_CHAR, 0, 255, 0);
      });
    }
  }
}
