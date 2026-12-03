export interface MissionColor {
  id: 'red' | 'green' | 'blue' | 'yellow';
  label: string;
  /** RGB sent to the robot's matrix / main LED. */
  rgb: readonly [number, number, number];
  /** Panel pad background. */
  css: string;
  /** Panel pad text color (contrast with `css`). */
  fg: string;
}

/** The 4 colors robot C can show; the panel shows one pad per entry (index = answer, key = index+1). */
export const COLOR_PALETTE: readonly MissionColor[] = [
  { id: 'red', label: '빨강', rgb: [255, 0, 0], css: '#E5484D', fg: '#FFFFFF' },
  { id: 'green', label: '초록', rgb: [0, 255, 0], css: '#30A46C', fg: '#FFFFFF' },
  { id: 'blue', label: '파랑', rgb: [0, 0, 255], css: '#3E63DD', fg: '#FFFFFF' },
  { id: 'yellow', label: '노랑', rgb: [255, 200, 0], css: '#FFC53D', fg: '#1A1300' },
];
