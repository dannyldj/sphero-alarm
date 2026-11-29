import type { AlarmAudio } from '../alarm/engine';

export interface FileLoadResult {
  ok: boolean;
  error?: string;
}

/** Web Audio alarm supporting both built-in beep-beep and custom local audio files. */
export class WebAudioAlarm implements AlarmAudio {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private osc: OscillatorNode | null = null;
  private bufSource: AudioBufferSourceNode | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private vol = 0.9;

  private pendingFile: File | null = null;
  private customBuffer: AudioBuffer | null = null;
  private fileName: string | null = null;
  private fileGen = 0;
  private lastDecodeError: string | null = null;

  constructor(private createCtx?: () => AudioContext) {}

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      if (this.createCtx) {
        this.ctx = this.createCtx();
      } else {
        const g = globalThis as unknown as {
          AudioContext?: typeof AudioContext;
          webkitAudioContext?: typeof AudioContext;
        };
        const AC = g.AudioContext ?? g.webkitAudioContext;
        if (!AC) throw new Error('Web Audio API is not supported');
        this.ctx = new AC();
      }
    }
    return this.ctx;
  }

  async unlock(): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state !== 'running') await ctx.resume();
    // silent blip to fully unlock
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    g.gain.value = 0;
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.05);

    if (this.pendingFile && !this.customBuffer) {
      await this.decodePending(this.fileGen);
    }
  }

  get unlocked(): boolean {
    return this.ctx?.state === 'running';
  }

  get playing(): boolean {
    return this.osc !== null || this.bufSource !== null;
  }

  getFileName(): string | null {
    return this.fileName;
  }

  consumeDecodeError(): string | null {
    const e = this.lastDecodeError;
    this.lastDecodeError = null;
    return e;
  }

  async setFile(file: File | null): Promise<FileLoadResult> {
    const gen = ++this.fileGen;
    this.lastDecodeError = null;
    if (!file) {
      this.pendingFile = null;
      this.customBuffer = null;
      this.fileName = null;
      return { ok: true };
    }
    this.pendingFile = file;
    this.customBuffer = null;
    this.fileName = file.name;
    if (this.ctx) {
      return this.decodePending(gen);
    }
    return { ok: true };
  }

  clearFile(): void {
    void this.setFile(null);
  }

  private async decodePending(gen: number): Promise<FileLoadResult> {
    const file = this.pendingFile;
    const ctx = this.ctx;
    if (!file || !ctx) return { ok: false, error: '오디오 컨텍스트가 없습니다.' };
    try {
      const ab = await file.arrayBuffer();
      const decoded = await ctx.decodeAudioData(ab);
      if (gen !== this.fileGen) return { ok: true };
      this.customBuffer = decoded;
      this.pendingFile = null;
      return { ok: true };
    } catch (e) {
      if (gen !== this.fileGen) return { ok: true };
      this.pendingFile = null;
      this.customBuffer = null;
      this.fileName = null;
      const msg = (e as Error)?.message || '오디오 파일을 디코딩할 수 없습니다.';
      this.lastDecodeError = msg;
      return { ok: false, error: msg };
    }
  }

  start(level: 'loud' | 'quiet'): void {
    const ctx = this.ctx;
    if (!ctx) return;
    void ctx.resume();
    const vol = level === 'loud' ? 0.9 : 0.3;
    this.vol = vol;

    if (this.customBuffer) {
      if (this.osc) this.stopOsc();
      if (this.bufSource && this.gain) {
        const t = ctx.currentTime;
        const param = this.gain.gain;
        if (typeof param.cancelScheduledValues === 'function') param.cancelScheduledValues(t);
        if (typeof param.setValueAtTime === 'function') param.setValueAtTime(param.value, t);
        if (typeof param.linearRampToValueAtTime === 'function') {
          param.linearRampToValueAtTime(vol, t + 0.15);
        } else {
          param.value = vol;
        }
        return;
      }
      const gain = ctx.createGain();
      const t = ctx.currentTime;
      if (typeof gain.gain.setValueAtTime === 'function') gain.gain.setValueAtTime(vol, t);
      else gain.gain.value = vol;
      gain.connect(ctx.destination);

      const src = ctx.createBufferSource();
      src.buffer = this.customBuffer;
      src.loop = true;
      src.connect(gain);
      src.start();
      this.gain = gain;
      this.bufSource = src;
      return;
    }

    if (this.bufSource) this.stopBuf();
    if (!this.osc) {
      this.gain = ctx.createGain();
      this.gain.connect(ctx.destination);
      this.osc = ctx.createOscillator();
      this.osc.type = 'square';
      this.osc.connect(this.gain);
      this.osc.start();
      let hi = false;
      const beep = () => {
        if (!this.osc || !this.gain) return;
        hi = !hi;
        const t = ctx.currentTime;
        this.osc.frequency.setValueAtTime(hi ? 1100 : 760, t);
        // beep-beep pattern: on for 160ms, off for 100ms
        this.gain.gain.setValueAtTime(this.vol, t);
        this.gain.gain.setValueAtTime(0, t + 0.16);
      };
      this.timer = setInterval(beep, 300);
      beep();
    }
  }

  private stopOsc(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try {
      this.osc?.stop();
    } catch {
      /* already stopped */
    }
    this.osc?.disconnect();
    this.osc = null;
  }

  private stopBuf(): void {
    try {
      this.bufSource?.stop();
    } catch {
      /* already stopped */
    }
    this.bufSource?.disconnect();
    this.bufSource = null;
  }

  stop(): void {
    this.stopOsc();
    this.stopBuf();
    this.gain?.disconnect();
    this.gain = null;
  }
}
