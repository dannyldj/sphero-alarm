import { describe, it, expect } from 'vitest';
import { clock12, clock12FromHHMM, dayLabel, elapsed, remaining } from '../format';

describe('format', () => {
  it('clock12 uses 오전/오후 and zero-padded 12-hour time', () => {
    expect(clock12(new Date(2026, 0, 1, 7, 5).getTime())).toEqual({ ampm: '오전', hm: '07:05' });
    expect(clock12(new Date(2026, 0, 1, 0, 0).getTime())).toEqual({ ampm: '오전', hm: '12:00' });
    expect(clock12(new Date(2026, 0, 1, 12, 30).getTime())).toEqual({ ampm: '오후', hm: '12:30' });
    expect(clock12FromHHMM('19:45')).toEqual({ ampm: '오후', hm: '07:45' });
  });

  it('dayLabel compares calendar days', () => {
    const now = new Date(2026, 0, 1, 23, 0).getTime();
    expect(dayLabel(new Date(2026, 0, 1, 23, 30).getTime(), now)).toBe('오늘');
    expect(dayLabel(new Date(2026, 0, 2, 0, 10).getTime(), now)).toBe('내일');
  });

  it('remaining and elapsed', () => {
    expect(remaining((7 * 3600 + 12 * 60) * 1000)).toBe('7시간 12분');
    expect(remaining(3600 * 1000)).toBe('1시간');
    expect(remaining((3 * 60 + 5) * 1000)).toBe('3분 5초');
    expect(remaining(42_400)).toBe('43초');
    expect(elapsed((3 * 60 + 12) * 1000)).toBe('3분 12초');
    expect(elapsed(45_000)).toBe('45초');
  });
});
