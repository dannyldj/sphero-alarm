import { describe, it, expect, vi } from 'vitest';
import { WebAudioAlarm } from '../audio';

function createFakeAudioContext(opts: { failDecode?: boolean } = {}) {
  const bufferSources: Array<{
    buffer: unknown;
    loop: boolean;
    started: number;
    stopped: number;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    start: () => void;
    stop: () => void;
  }> = [];

  const gains: Array<{
    gain: {
      value: number;
      cancelScheduledValues: ReturnType<typeof vi.fn>;
      setValueAtTime: ReturnType<typeof vi.fn>;
      linearRampToValueAtTime: ReturnType<typeof vi.fn>;
    };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];

  const oscillators: Array<{
    type: string;
    frequency: { setValueAtTime: ReturnType<typeof vi.fn> };
    started: number;
    stopped: number;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    start: () => void;
    stop: () => void;
  }> = [];

  const fakeBuffer = { duration: 12.5 } as unknown as AudioBuffer;

  const ctx = {
    state: 'suspended' as AudioContextState,
    currentTime: 10,
    destination: {},
    resume: vi.fn(async () => {
      ctx.state = 'running';
    }),
    decodeAudioData: vi.fn(async () => {
      if (opts.failDecode) throw new Error('Invalid audio data');
      return fakeBuffer;
    }),
    createGain: vi.fn(() => {
      const g = {
        gain: {
          value: 1,
          cancelScheduledValues: vi.fn(),
          setValueAtTime: vi.fn((v: number) => {
            g.gain.value = v;
          }),
          linearRampToValueAtTime: vi.fn((v: number) => {
            g.gain.value = v;
          }),
        },
        connect: vi.fn(function (this: unknown) {
          return {};
        }),
        disconnect: vi.fn(),
      };
      gains.push(g);
      return g as unknown as GainNode;
    }),
    createOscillator: vi.fn(() => {
      const o = {
        type: 'sine',
        frequency: { setValueAtTime: vi.fn() },
        started: 0,
        stopped: 0,
        connect: vi.fn(() => ({ connect: vi.fn() })),
        disconnect: vi.fn(),
        start: () => {
          o.started++;
        },
        stop: () => {
          o.stopped++;
        },
      };
      oscillators.push(o);
      return o as unknown as OscillatorNode;
    }),
    createBufferSource: vi.fn(() => {
      const s = {
        buffer: null as unknown,
        loop: false,
        started: 0,
        stopped: 0,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: () => {
          s.started++;
        },
        stop: () => {
          s.stopped++;
        },
      };
      bufferSources.push(s);
      return s as unknown as AudioBufferSourceNode;
    }),
  };

  return {
    ctx: ctx as unknown as AudioContext,
    raw: ctx,
    fakeBuffer,
    bufferSources,
    gains,
    oscillators,
  };
}

function makeFakeFile(name: string): File {
  return {
    name,
    arrayBuffer: async () => new ArrayBuffer(8),
  } as unknown as File;
}

describe('WebAudioAlarm', () => {
  it('decodes file selected before unlock(), loops it, and transitions loud -> quiet without restart', async () => {
    const fake = createFakeAudioContext();
    const alarm = new WebAudioAlarm(() => fake.ctx);

    const res = await alarm.setFile(makeFakeFile('morning.mp3'));
    expect(res.ok).toBe(true);
    expect(alarm.getFileName()).toBe('morning.mp3');
    expect(fake.raw.decodeAudioData).not.toHaveBeenCalled();

    await alarm.unlock();
    expect(alarm.unlocked).toBe(true);
    expect(fake.raw.decodeAudioData).toHaveBeenCalledTimes(1);

    alarm.start('loud');
    expect(alarm.playing).toBe(true);
    expect(fake.bufferSources).toHaveLength(1);
    expect(fake.bufferSources[0].buffer).toBe(fake.fakeBuffer);
    expect(fake.bufferSources[0].loop).toBe(true);
    expect(fake.bufferSources[0].started).toBe(1);
    expect(fake.gains.at(-1)?.gain.setValueAtTime).toHaveBeenCalledWith(0.9, 10);

    // Transition loud -> quiet should adjust gain smoothly without creating/starting a new BufferSource
    alarm.start('quiet');
    expect(fake.bufferSources).toHaveLength(1);
    expect(fake.bufferSources[0].started).toBe(1);
    expect(fake.gains.at(-1)?.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.3, 10.15);

    alarm.stop();
    expect(alarm.playing).toBe(false);
    expect(fake.bufferSources[0].stopped).toBe(1);
    expect(fake.bufferSources[0].disconnect).toHaveBeenCalled();
  });

  it('falls back to built-in beep-beep oscillator when decoding fails or file is cleared', async () => {
    const fake = createFakeAudioContext({ failDecode: true });
    const alarm = new WebAudioAlarm(() => fake.ctx);
    await alarm.unlock();

    const res = await alarm.setFile(makeFakeFile('bad.bin'));
    expect(res.ok).toBe(false);
    expect(alarm.getFileName()).toBeNull();
    expect(alarm.consumeDecodeError()).toContain('Invalid audio data');

    alarm.start('loud');
    expect(alarm.playing).toBe(true);
    // 1 silent unlock blip + 1 alarm oscillator
    expect(fake.oscillators).toHaveLength(2);
    expect(fake.bufferSources).toHaveLength(0);
    alarm.stop();
    expect(alarm.playing).toBe(false);
  });

  it('clearFile restores default beep-beep after a valid file was loaded', async () => {
    const fake = createFakeAudioContext();
    const alarm = new WebAudioAlarm(() => fake.ctx);
    await alarm.unlock();
    const res = await alarm.setFile(makeFakeFile('tone.wav'));
    expect(res.ok).toBe(true);
    alarm.clearFile();
    expect(alarm.getFileName()).toBeNull();

    alarm.start('quiet');
    expect(fake.bufferSources).toHaveLength(0);
    expect(fake.oscillators).toHaveLength(2);
    alarm.stop();
  });
});
