/**
 * Sphero BOLT command definitions. Every did/cid/target/payload layout is taken from spherov2.py (MIT):
 *   commands/api_and_shell.py (did 16), commands/power.py (did 19), commands/drive.py (did 22),
 *   commands/sensor.py (did 24), commands/io.py (did 26), toy/bolt.py (which processor each call uses).
 */
import { Processor, type ProcessorId } from './packet';

export interface CommandSpec {
  did: number;
  cid: number;
  proc?: ProcessorId; // undefined = no target/source ids in header
  data: number[];
}

// Device ids: _did in each commands/*.py class
export const DID = { apiAndShell: 16, power: 19, drive: 22, sensor: 24, io: 26 } as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(v)));
const u8 = (v: number) => clamp(v, 0, 255);
/** helper.to_bytes(i, 2): big-endian */
const u16be = (v: number): number[] => [(v >> 8) & 0xff, v & 0xff];
const u32be = (v: number): number[] => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];

/** ApiAndShell.ping: cid 0, no proc in bolt.py (ToyUtil.ping calls toy.ping(None)); data empty. */
export const ping = (): CommandSpec => ({ did: DID.apiAndShell, cid: 0, data: [] });

/** Power.wake: cid 13; Power.sleep: cid 1; Power.enter_deep_sleep: cid 0, payload [s] (PowerOptions flags, default 0); Power.get_battery_voltage: cid 3 (no proc in bolt.py / commands/power.py). */
export const wake = (): CommandSpec => ({ did: DID.power, cid: 13, data: [] });
export const sleep = (): CommandSpec => ({ did: DID.power, cid: 1, data: [] });
export const enterDeepSleep = (flags = 0): CommandSpec => ({ did: DID.power, cid: 0, data: [flags & 0xff] });
export const getBatteryVoltage = (): CommandSpec => ({ did: DID.power, cid: 3, data: [] });
/** Power.get_battery_voltage: to_int(data) / 100 (big-endian centivolts). */
export function parseBatteryVoltage(data: Uint8Array): number {
  let v = 0;
  for (const b of data) v = v * 256 + b;
  return v / 100;
}

/**
 * Main LED. BOLT.LEDs: FRONT_RED=0,FRONT_GREEN=1,FRONT_BLUE=2,BACK_RED=3,BACK_GREEN=4,BACK_BLUE=5 (toy/bolt.py).
 * controls/v2.py LedControl.set_leds -> toy.set_all_leds_with_8_bit_mask(mask, values), which bolt.py maps to
 * IO.set_all_leds_with_8_bit_mask (cid 28, PRIMARY): data = [mask (1 byte), *values], values ordered by LED index.
 */
export function setMainLed(r: number, g: number, b: number): CommandSpec {
  const mask = 0b111111;
  const [R, G, B] = [u8(r), u8(g), u8(b)];
  return { did: DID.io, cid: 28, proc: Processor.primary, data: [mask, R, G, B, R, G, B] };
}

/** IO.set_compressed_frame_player_one_color: cid 47, SECONDARY in bolt.py, data [r,g,b]. */
export const setMatrixFill = (r: number, g: number, b: number): CommandSpec => ({
  did: DID.io, cid: 47, proc: Processor.secondary, data: [u8(r), u8(g), u8(b)],
});
/** ToyUtil.clear_matrix -> set_led_matrix_one_colour(0,0,0) (utils.py). */
export const clearMatrix = (): CommandSpec => setMatrixFill(0, 0, 0);
/** IO.set_compressed_frame_player_single_character: cid 66, SECONDARY, data [r,g,b,ord(ch)]. */
export function setMatrixChar(ch: string, r: number, g: number, b: number): CommandSpec {
  const code = ch.length ? ch.charCodeAt(0) & 0xff : 0x20;
  return { did: DID.io, cid: 66, proc: Processor.secondary, data: [u8(r), u8(g), u8(b), code] };
}

export type RgbGrid = ReadonlyArray<ReadonlyArray<readonly [number, number, number]>>;

/**
 * Encodes an 8x8 RGB grid (row 0 = top, col 0 = left) into a <=16-color palette and a 32-byte
 * 4-bit-plane frame, matching spherov2.py sphero_edu.py `register_matrix_animation`:
 *   for idx in range(4):
 *     for row_idx in range(7, -1, -1):
 *       for col_idx in range(8): bit -> (7 - col_idx)
 */
export function encodeCompressedMatrixFrame(pixels: RgbGrid): { palette: number[]; frame: number[] } {
  const grid: [number, number, number][][] = [];
  const counts = new Map<string, { rgb: [number, number, number]; count: number }>();

  for (let r = 0; r < 8; r++) {
    const row: [number, number, number][] = [];
    const srcRow = pixels[r];
    for (let c = 0; c < 8; c++) {
      const px = srcRow?.[c];
      const rgb: [number, number, number] = px ? [u8(px[0]), u8(px[1]), u8(px[2])] : [0, 0, 0];
      row.push(rgb);
      const key = `${rgb[0]},${rgb[1]},${rgb[2]}`;
      const entry = counts.get(key);
      if (entry) entry.count++;
      else counts.set(key, { rgb, count: 1 });
    }
    grid.push(row);
  }

  // Max 16 palette entries (4-bit indices 0..15). Preserve all colors when <= 16; otherwise keep most frequent 16.
  const entries = [...counts.values()];
  if (entries.length > 16) {
    entries.sort((a, b) => b.count - a.count);
    entries.length = 16;
  }
  const paletteRgb = entries.map((e) => e.rgb);
  const indexOf = new Map<string, number>();
  paletteRgb.forEach((rgb, idx) => indexOf.set(`${rgb[0]},${rgb[1]},${rgb[2]}`, idx));

  const indices: number[][] = grid.map((row) =>
    row.map((rgb) => {
      const exact = indexOf.get(`${rgb[0]},${rgb[1]},${rgb[2]}`);
      if (exact !== undefined) return exact;
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < paletteRgb.length; i++) {
        const p = paletteRgb[i];
        const d = (rgb[0] - p[0]) ** 2 + (rgb[1] - p[1]) ** 2 + (rgb[2] - p[2]) ** 2;
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      return bestIdx;
    }),
  );

  const frame: number[] = [];
  for (let bitPlane = 0; bitPlane < 4; bitPlane++) {
    for (let rowIdx = 7; rowIdx >= 0; rowIdx--) {
      let byte = 0;
      for (let colIdx = 0; colIdx < 8; colIdx++) {
        const bit = (indices[rowIdx][colIdx] >> bitPlane) & 1;
        byte |= bit << (7 - colIdx);
      }
      frame.push(byte);
    }
  }

  const palette: number[] = [];
  for (const [r, g, b] of paletteRgb) palette.push(r, g, b);
  return { palette, frame };
}

/**
 * IO.save_compressed_frame_player64_bit_frame: cid 48, SECONDARY (commands/io.py, toy/bolt.py).
 * Payload: [*to_bytes(frame_index, 2), *compressed_frame (32 bytes)].
 */
export const saveCompressedFrame64Bit = (frameIndex: number, compressedFrame: number[]): CommandSpec => ({
  did: DID.io, cid: 48, proc: Processor.secondary, data: [...u16be(frameIndex), ...compressedFrame],
});

/**
 * IO.save_compressed_frame_player_animation: cid 49, SECONDARY (commands/io.py, toy/bolt.py).
 * Payload: [animation_id, fps % 31, int(fade), len(palette_colors)//3, *palette_colors,
 *           *u16be(len(frame_indexes)), *frame_indexes_u16be].
 */
export const saveCompressedAnimation = (
  animationId: number,
  fps: number,
  fade: boolean,
  paletteColors: number[],
  frameIndexes: number[],
): CommandSpec => ({
  did: DID.io,
  cid: 49,
  proc: Processor.secondary,
  data: [
    animationId & 0xff,
    fps % 31,
    fade ? 1 : 0,
    Math.floor(paletteColors.length / 3) & 0xff,
    ...paletteColors,
    ...u16be(frameIndexes.length),
    ...frameIndexes.flatMap(u16be),
  ],
});

/**
 * IO.play_compressed_frame_player_animation_with_loop_option: cid 67, SECONDARY (commands/io.py, toy/bolt.py).
 * Payload: [animation_id, int(loop)].
 */
export const playCompressedAnimation = (animationId: number, loop: boolean): CommandSpec => ({
  did: DID.io, cid: 67, proc: Processor.secondary, data: [animationId & 0xff, loop ? 1 : 0],
});

/** IO.reset_compressed_frame_player_animation: cid 56, SECONDARY (commands/io.py, toy/bolt.py, sphero_edu.py clear_matrix). */
export const resetMatrixAnimation = (): CommandSpec => ({
  did: DID.io, cid: 56, proc: Processor.secondary, data: [],
});

/** Drive flags (commands/drive.py DriveFlags). */
export const DriveFlags = { forward: 0x0, backward: 0x1, turbo: 0x2 } as const;
/**
 * Drive.drive_with_heading: cid 7, SECONDARY (bolt.py), data [speed, heading_hi, heading_lo, flags].
 * DriveControl.roll_start: speed<0 -> BACKWARD and heading+180; speed capped at 255.
 */
export function driveWithHeading(speed: number, heading: number): CommandSpec {
  let h = ((Math.round(heading) % 360) + 360) % 360;
  let flag: number = DriveFlags.forward;
  let s = Math.round(speed);
  if (s < 0) {
    flag = DriveFlags.backward;
    h = (h + 180) % 360;
  }
  s = Math.min(255, Math.abs(s));
  return { did: DID.drive, cid: 7, proc: Processor.secondary, data: [s, ...u16be(h), flag] };
}
/** Drive.reset_yaw: cid 6, SECONDARY. */
export const resetYaw = (): CommandSpec => ({ did: DID.drive, cid: 6, proc: Processor.secondary, data: [] });

/** Sensor.get_ambient_light_sensor_value: cid 48, SECONDARY (bolt.py); response data = big-endian float32. */
export const getAmbientLight = (): CommandSpec => ({ did: DID.sensor, cid: 48, proc: Processor.secondary, data: [] });
export function parseFloat32(data: Uint8Array, offset = 0): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getFloat32(offset, false);
}

// --- Sensor streaming (controls/v2.py SensorControl.__update; toy/bolt.py sensors table) ---
/** BOLT accelerometer mask bits x=0x8000, y=0x4000, z=0x2000 (toy/bolt.py `sensors['accelerometer']`). */
export const ACCEL_MASK = 0x8000 | 0x4000 | 0x2000;
/** Sensor.set_sensor_streaming_mask: cid 0, SECONDARY, data [interval u16, count u8, mask u32]. */
export const setSensorStreamingMask = (intervalMs: number, count: number, mask: number): CommandSpec => ({
  did: DID.sensor, cid: 0, proc: Processor.secondary,
  data: [...u16be(clamp(intervalMs, 0, 0xffff)), count & 0xff, ...u32be(mask)],
});
/** Sensor.set_extended_sensor_streaming_mask: cid 12, SECONDARY, data [mask u32]. */
export const setExtendedSensorStreamingMask = (mask: number): CommandSpec => ({
  did: DID.sensor, cid: 12, proc: Processor.secondary, data: u32be(mask),
});
/** Sensor.sensor_streaming_data_notify key = (did 24, cid 2, seq 0xff). */
export const STREAM_NOTIFY = { did: DID.sensor, cid: 2 } as const;

/**
 * Notification payload = big-endian float32 values, in the bolt.py `sensors` order for the enabled bits
 * (SensorControl.__process_sensor_stream_data; Sensor.sensor_streaming_data_notify uses struct '>Nf').
 * With only the accelerometer enabled this is [x, y, z] in g (±8.19 range per ToySensor).
 */
export function parseAccelNotification(data: Uint8Array): { x: number; y: number; z: number } | null {
  if (data.length < 12) return null;
  return { x: parseFloat32(data, 0), y: parseFloat32(data, 4), z: parseFloat32(data, 8) };
}
