import type { AccelSample, SpheroRobot } from './types';
import { SpheroClient } from './client';
import * as C from './commands';

// UUIDs. Characteristic UUIDs and the handshake string come from spherov2.py:
//   toy/__init__.py ToyV2: _response_uuid = _send_uuid = '00010002-574f-4f20-5370-6865726f2121'
//   toy/bolt.py BOLT: _handshake = [('00020005-574f-4f20-5370-6865726f2121', b'usetheforce...band')]
//   toy/bolt.py ToyType('Sphero BOLT', 'SB-', ...): advertising name prefix 'SB-'
// spherov2 (bleak) resolves characteristics without naming services. Web Bluetooth needs the parent services,
// taken from Sphero's published BLE layout: API v2 service 00010001-..., anti-DOS service 00020001-...
export const API_SERVICE = '00010001-574f-4f20-5370-6865726f2121';
export const API_CHAR = '00010002-574f-4f20-5370-6865726f2121';
export const ANTIDOS_SERVICE = '00020001-574f-4f20-5370-6865726f2121';
export const ANTIDOS_CHAR = '00020005-574f-4f20-5370-6865726f2121';
export const ANTIDOS_SECRET = 'usetheforce...band';
export const NAME_PREFIX = 'SB-';
export const NAME_PREFIXES = ['SB-', 'BP-'] as const; // SB-: BOLT, BP-: BOLT+

export interface WebBluetoothRobotOptions {
  acceptAllDevices?: boolean;
}

export function isWebBluetoothAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!(navigator as Navigator & { bluetooth?: unknown }).bluetooth;
}

export function createWebBluetoothRobot(opts: WebBluetoothRobotOptions = {}): SpheroRobot {
  return new WebBluetoothRobot(opts);
}

async function runStage<T>(stage: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`${stage}: ${msg}`);
  }
}

class WebBluetoothRobot implements SpheroRobot {
  private device: BluetoothDevice | null = null;
  private apiChar: BluetoothRemoteGATTCharacteristic | null = null;
  private client: SpheroClient | null = null;
  private disconnectCbs = new Set<() => void>();
  private _connected = false;
  private streamCbs = new Set<(s: AccelSample) => void>();
  private streamIntervalMs = 0;
  private unsubStream: (() => void) | null = null;
  private animationPlaying = false;
  private cachedMatrixKey: string | null = null;

  constructor(private opts: WebBluetoothRobotOptions = {}) {}

  get id(): string { return this.device?.id ?? ''; }
  get name(): string { return this.device?.name ?? ''; }
  get connected(): boolean { return this._connected; }

  private onGattDisconnected = () => {
    const was = this._connected;
    this._connected = false;
    this.apiChar?.removeEventListener('characteristicvaluechanged', this.onValue);
    this.apiChar = null;
    this.client?.close(new Error('Robot disconnected'));
    this.client = null;
    this.unsubStream?.();
    this.unsubStream = null;
    this.streamCbs.clear();
    this.streamIntervalMs = 0;
    this.animationPlaying = false;
    this.cachedMatrixKey = null;
    if (was) this.disconnectCbs.forEach((cb) => cb());
  };

  private onValue = (ev: Event) => {
    const v = (ev.target as BluetoothRemoteGATTCharacteristic).value;
    if (v) this.client?.handleData(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  };

  async connect(): Promise<void> {
    if (!isWebBluetoothAvailable()) throw new Error('Web Bluetooth is not available (use Chrome/Edge over https or localhost)');
    const optionalServices = [API_SERVICE, ANTIDOS_SERVICE];
    // Must be invoked from a user gesture.
    const device = await navigator.bluetooth.requestDevice(
      this.opts.acceptAllDevices
        ? { acceptAllDevices: true, optionalServices }
        : { filters: NAME_PREFIXES.map((namePrefix) => ({ namePrefix })), optionalServices },
    );
    this.device?.removeEventListener('gattserverdisconnected', this.onGattDisconnected);
    this.device = device;
    device.addEventListener('gattserverdisconnected', this.onGattDisconnected);
    try {
      const server = await runStage('GATT 연결', async () => {
        if (!device.gatt) throw new Error('GATT server unavailable');
        try {
          return await device.gatt.connect();
        } catch (firstErr) {
          if (device.gatt.connected) throw firstErr;
          await new Promise((r) => setTimeout(r, 300));
          return await device.gatt.connect();
        }
      });

      // Anti-DOS handshake must precede API use (toy/bolt.py _handshake; written with response, as bleak write_gatt_char(..., True)).
      await runStage('Anti-DOS', async () => {
        const antiSvc = await server.getPrimaryService(ANTIDOS_SERVICE);
        const antiChar = await antiSvc.getCharacteristic(ANTIDOS_CHAR);
        await antiChar.writeValueWithResponse(new Uint8Array(new TextEncoder().encode(ANTIDOS_SECRET)));
      });

      await runStage('API 서비스/알림', async () => {
        const apiSvc = await server.getPrimaryService(API_SERVICE);
        const apiChar = await apiSvc.getCharacteristic(API_CHAR);
        this.apiChar = apiChar;
        this.client = new SpheroClient(async (bytes) => {
          await apiChar.writeValueWithResponse(new Uint8Array(bytes));
        });
        apiChar.addEventListener('characteristicvaluechanged', this.onValue);
        await apiChar.startNotifications();
      });

      this._connected = true;
    } catch (e) {
      this.onGattDisconnected();
      try { device.gatt?.disconnect(); } catch { /* ignore */ }
      throw e;
    }
  }

  async disconnect(): Promise<void> {
    this.apiChar?.removeEventListener('characteristicvaluechanged', this.onValue);
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    // gattserverdisconnected normally fires; make sure state is consistent either way.
    if (this._connected) this.onGattDisconnected();
  }

  onDisconnect(cb: () => void): () => void {
    this.disconnectCbs.add(cb);
    return () => this.disconnectCbs.delete(cb);
  }

  private async run(spec: C.CommandSpec) {
    if (!this.client || !this._connected) throw new Error('Robot not connected');
    return this.client.send(spec);
  }

  async wake() { await this.run(C.wake()); }
  async sleep() { await this.run(C.sleep()); }
  async deepSleep() {
    try {
      await this.run(C.enterDeepSleep(0));
    } catch (e) {
      // If the robot powers off immediately and drops BLE before returning an ACK,
      // treat the disconnect-caused rejection as clean shutdown.
      if (this._connected && this.device?.gatt?.connected) throw e;
    }
    await this.disconnect();
  }
  async ping() { await this.run(C.ping()); }
  async getBatteryVoltage() { return C.parseBatteryVoltage((await this.run(C.getBatteryVoltage())).data); }
  async setMainLed(r: number, g: number, b: number) { await this.run(C.setMainLed(r, g, b)); }
  private async stopAnimationIfPlaying() {
    if (!this.animationPlaying) return;
    this.animationPlaying = false;
    await this.run(C.resetMatrixAnimation());
  }
  async setMatrixFill(r: number, g: number, b: number) {
    await this.stopAnimationIfPlaying();
    await this.run(C.setMatrixFill(r, g, b));
  }
  async setMatrixChar(ch: string, r: number, g: number, b: number) {
    await this.stopAnimationIfPlaying();
    await this.run(C.setMatrixChar(ch, r, g, b));
  }
  async setMatrixImage(pixels: ReadonlyArray<ReadonlyArray<readonly [number, number, number]>>) {
    const { palette, frame } = C.encodeCompressedMatrixFrame(pixels);
    const key = `${palette.join(',')}|${frame.join(',')}`;
    if (this.cachedMatrixKey !== key) {
      this.cachedMatrixKey = null;
      await this.run(C.saveCompressedFrame64Bit(0, frame));
      await this.run(C.saveCompressedAnimation(0, 1, false, palette, [0]));
    }
    try {
      await this.run(C.playCompressedAnimation(0, true));
      this.cachedMatrixKey = key;
      this.animationPlaying = true;
    } catch (e) {
      this.cachedMatrixKey = null;
      throw e;
    }
  }
  async clearMatrix() {
    await this.stopAnimationIfPlaying();
    await this.run(C.clearMatrix());
  }
  async roll(speed: number, heading: number) { await this.run(C.driveWithHeading(speed, heading)); }
  async stop() { await this.run(C.driveWithHeading(0, 0)); }
  async resetYaw() { await this.run(C.resetYaw()); }
  async readAmbientLight() { return C.parseFloat32((await this.run(C.getAmbientLight())).data); }

  /** Mirrors SensorControl.__update: mask(0) -> extended mask -> mask(interval). */
  private async configureStream(intervalMs: number, mask: number) {
    await this.run(C.setSensorStreamingMask(0, 0, mask));
    await this.run(C.setExtendedSensorStreamingMask(0));
    await this.run(C.setSensorStreamingMask(intervalMs, 0, mask));
  }

  async startAccelStream(intervalMs: number, cb: (s: AccelSample) => void): Promise<() => Promise<void>> {
    if (!this.client || !this._connected) throw new Error('Robot not connected');
    this.streamCbs.add(cb);
    if (!this.unsubStream) {
      this.unsubStream = this.client.onNotify(C.STREAM_NOTIFY.did, C.STREAM_NOTIFY.cid, (p) => {
        const a = C.parseAccelNotification(p.data);
        if (!a) return;
        const s: AccelSample = { ...a, t: performance.now() };
        this.streamCbs.forEach((f) => f(s));
      });
    }
    if (this.streamIntervalMs !== intervalMs) {
      this.streamIntervalMs = intervalMs;
      await this.configureStream(intervalMs, C.ACCEL_MASK);
    }
    return async () => {
      this.streamCbs.delete(cb);
      if (this.streamCbs.size === 0) {
        this.unsubStream?.();
        this.unsubStream = null;
        this.streamIntervalMs = 0;
        if (this._connected) await this.configureStream(0, 0);
      }
    };
  }
}
