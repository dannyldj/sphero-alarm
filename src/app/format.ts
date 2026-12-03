const pad2 = (n: number) => String(n).padStart(2, '0');

/** 12-hour clock as shown in the UI: { ampm: '오전', hm: '07:00' }. */
export function clock12(ms: number): { ampm: '오전' | '오후'; hm: string } {
  const d = new Date(ms);
  const h = d.getHours();
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return { ampm: h < 12 ? '오전' : '오후', hm: `${pad2(h12)}:${pad2(d.getMinutes())}` };
}

/** Same as clock12 for an "HH:MM" string (24h input value). */
export function clock12FromHHMM(hhmm: string): { ampm: '오전' | '오후'; hm: string } {
  const [h, m] = hhmm.split(':').map(Number);
  return clock12(new Date(2000, 0, 1, h || 0, m || 0).getTime());
}

/** '오늘' / '내일' / 'N일 후' for the calendar day of `target` relative to `now`. */
export function dayLabel(target: number, now: number): string {
  const a = new Date(now);
  a.setHours(0, 0, 0, 0);
  const b = new Date(target);
  b.setHours(0, 0, 0, 0);
  const diff = Math.round((b.getTime() - a.getTime()) / 86_400_000);
  if (diff <= 0) return '오늘';
  return diff === 1 ? '내일' : `${diff}일 후`;
}

/** Time left until an alarm: '7시간 12분', '3분 5초', '42초'. */
export function remaining(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
  if (m > 0) return m < 10 && sec > 0 ? `${m}분 ${sec}초` : `${m}분`;
  return `${sec}초`;
}

/** Elapsed time: '3분 12초', '45초'. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}분 ${s % 60}초` : `${s}초`;
}
