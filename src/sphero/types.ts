export interface AccelSample { x: number; y: number; z: number; t: number } // g units, t = performance.now()
export interface SpheroRobot {
  readonly id: string; readonly name: string; readonly connected: boolean;
  connect(): Promise<void>;            // real BLE: must be called from a user gesture
  disconnect(): Promise<void>;
  onDisconnect(cb: () => void): () => void;
  wake(): Promise<void>; sleep(): Promise<void>; deepSleep(): Promise<void>; ping(): Promise<void>;
  getBatteryVoltage(): Promise<number>;
  setMainLed(r: number, g: number, b: number): Promise<void>;
  setMatrixFill(r: number, g: number, b: number): Promise<void>;
  setMatrixChar(ch: string, r: number, g: number, b: number): Promise<void>;
  setMatrixImage(pixels: ReadonlyArray<ReadonlyArray<readonly [number, number, number]>>): Promise<void>;
  clearMatrix(): Promise<void>;
  roll(speed: number, heading: number): Promise<void>; // speed 0-255, heading 0-359
  stop(): Promise<void>;
  resetYaw(): Promise<void>;
  startAccelStream(intervalMs: number, cb: (s: AccelSample) => void): Promise<() => Promise<void>>;
  readAmbientLight(): Promise<number>; // raw lux-like value
}
export type RobotFactory = () => SpheroRobot;
