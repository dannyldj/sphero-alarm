import type { AlarmConfig } from '../alarm/engine';
import { DEFAULT_CONFIG } from '../alarm/engine';

export interface Settings {
  config: AlarmConfig;
  baseline: number | null;
  mode: 'time' | 'countdown';
  time: string; // HH:MM
  minutes: number;
}

const KEY = 'sphero-alarm-settings-v1';

export const DEFAULT_SETTINGS: Settings = {
  config: { ...DEFAULT_CONFIG },
  baseline: null,
  mode: 'countdown',
  time: '07:00',
  minutes: 1,
};

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return structuredClone(DEFAULT_SETTINGS);
    const p = JSON.parse(raw) as Partial<Settings>;
    return {
      ...structuredClone(DEFAULT_SETTINGS),
      ...p,
      config: { ...DEFAULT_CONFIG, ...(p.config ?? {}) },
    };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

/** threshold = max(baseline*3, baseline+50) */
export function thresholdFromBaseline(baseline: number): number {
  return Math.round(Math.max(baseline * 3, baseline + 50));
}

/** Next occurrence of HH:MM after `now` (epoch ms). */
export function nextTimeOccurrence(hhmm: string, now: number): number {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(now);
  d.setHours(h || 0, m || 0, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}
