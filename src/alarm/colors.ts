export interface MissionColor {
  id: 'red' | 'green' | 'blue' | 'yellow';
  label: string;
  /** RGB sent to the robot's matrix / main LED. */
  rgb: readonly [number, number, number];
  /** CSS color for the panel button. */
  css: string;
}

/** The 4 colors robot C can show; the panel shows one button per entry (index = answer). */
export const COLOR_PALETTE: readonly MissionColor[] = [
  { id: 'red', label: '빨강', rgb: [255, 0, 0], css: '#ef4444' },
  { id: 'green', label: '초록', rgb: [0, 255, 0], css: '#22c55e' },
  { id: 'blue', label: '파랑', rgb: [0, 0, 255], css: '#3b82f6' },
  { id: 'yellow', label: '노랑', rgb: [255, 200, 0], css: '#facc15' },
];
