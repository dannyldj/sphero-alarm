export type MatrixRgb = readonly [number, number, number];
export type MatrixIcon = ReadonlyArray<ReadonlyArray<MatrixRgb>>;

const _: MatrixRgb = [0, 0, 0];
const R: MatrixRgb = [255, 40, 0];
const O: MatrixRgb = [255, 160, 0];
const W: MatrixRgb = [255, 255, 255];
const Y: MatrixRgb = [255, 200, 0];
const B: MatrixRgb = [255, 255, 220];
const G: MatrixRgb = [140, 150, 170];

/** 8x8 vibration/shake icon: central sphere with left/right shockwaves (( ● )). */
export const SHAKE_ICON: MatrixIcon = [
  [_, _, _, _, _, _, _, _],
  [_, R, _, _, _, _, R, _],
  [R, _, _, O, O, _, _, R],
  [R, _, O, W, W, O, _, R],
  [R, _, O, W, W, O, _, R],
  [R, _, _, O, O, _, _, R],
  [_, R, _, _, _, _, R, _],
  [_, _, _, _, _, _, _, _],
];

/** 8x8 light/bulb icon: glowing yellow bulb with white center and gray screw base. */
export const LIGHT_ICON: MatrixIcon = [
  [_, _, Y, Y, Y, Y, _, _],
  [_, Y, Y, B, B, Y, Y, _],
  [_, Y, B, B, B, B, Y, _],
  [_, Y, Y, B, B, Y, Y, _],
  [_, _, Y, Y, Y, Y, _, _],
  [_, _, G, G, G, G, _, _],
  [_, _, G, G, G, G, _, _],
  [_, _, _, G, G, _, _, _],
];
