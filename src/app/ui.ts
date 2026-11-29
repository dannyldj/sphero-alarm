import {
  createWebBluetoothRobot,
  isWebBluetoothAvailable,
  type SpheroRobot,
} from '../sphero';
import { AlarmEngine, realClock, type EngineSnapshot, type RobotKey, type RobotPair } from '../alarm/engine';
import { WebAudioAlarm } from './audio';
import {
  loadSettings,
  nextTimeOccurrence,
  saveSettings,
  thresholdFromBaseline,
  type Settings,
} from './settings';

const STATE_LABEL: Record<string, string> = {
  IDLE: '대기 중',
  ARMED: '알람 대기(설정됨)',
  RINGING_SHAKE: '알람 울림 — 로봇 A를 잡아서 흔드세요!',
  RINGING_LIGHT: '로봇 B에 밝은 빛을 비추세요!',
  DISMISSED: '알람 해제 완료 🎉',
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

interface Slot {
  key: RobotKey;
  robot: SpheroRobot;
  connecting: boolean;
  powering: boolean;
  unsubDisc: () => void;
  stopMonitor: (() => Promise<void>) | null;
  monitorTimer: ReturnType<typeof setInterval> | null;
  batteryTimer: ReturnType<typeof setInterval> | null;
  monitorGen: number;
}

export function mountApp(root: HTMLElement): void {
  const settings: Settings = loadSettings();
  const audio = new WebAudioAlarm();
  const robots = {} as RobotPair;
  const slots = {} as Record<RobotKey, Slot>;
  const accelHistory: number[] = [];
  let snap: EngineSnapshot | null = null;

  root.innerHTML = template();

  const engine = new AlarmEngine({
    clock: realClock,
    robots,
    audio,
    config: () => settings.config,
  });

  // ---------- log ----------
  const logEl = $('log');
  engine.onLog((msg, t) => addLog(msg, t));
  function addLog(msg: string, t = Date.now()) {
    const li = document.createElement('li');
    li.textContent = `[${new Date(t).toLocaleTimeString('ko-KR')}] ${msg}`;
    logEl.prepend(li);
    while (logEl.children.length > 200) logEl.lastElementChild?.remove();
  }

  // ---------- robots ----------
  const NAMES: Record<RobotKey, string> = { a: '로봇 A', b: '로봇 B' };
  const acceptAllEl = $<HTMLInputElement>('accept-all');

  function setError(key: RobotKey, msg: string) {
    $(`err-${key}`).textContent = msg;
  }

  function installRobot(key: RobotKey) {
    const old = slots[key];
    if (old) {
      stopMonitor(old);
      old.unsubDisc();
      if (old.batteryTimer) clearInterval(old.batteryTimer);
    }
    const robot = createWebBluetoothRobot({ acceptAllDevices: acceptAllEl.checked });
    robots[key] = robot;
    const slot: Slot = {
      key,
      robot,
      connecting: false,
      powering: false,
      unsubDisc: () => {},
      stopMonitor: null,
      monitorTimer: null,
      batteryTimer: null,
      monitorGen: 0,
    };
    slot.unsubDisc = robot.onDisconnect(() => {
      stopMonitor(slot);
      setStatus(key, '연결 끊김', 'bad');
      $(`name-${key}`).textContent = '–';
      setError(key, '');
      refreshControls();
    });
    slots[key] = slot;
    setStatus(key, '연결 안 됨', '');
    $(`name-${key}`).textContent = '–';
    $(`volt-${key}`).textContent = '–';
    setError(key, '');
    refreshControls();
  }

  function setStatus(key: RobotKey, text: string, cls: string) {
    const el = $(`status-${key}`);
    el.textContent = text;
    el.className = `status ${cls}`;
  }

  function connect(key: RobotKey) {
    const slot = slots[key];
    if (slot.connecting) return;
    const otherKey: RobotKey = key === 'a' ? 'b' : 'a';
    const otherSlot = slots[otherKey];
    // Pause the other slot's idle BLE stream/polling to prevent Windows BLE contention.
    stopMonitor(otherSlot);
    setError(key, '');
    slot.connecting = true;
    setStatus(key, '연결 중…', 'warn');
    refreshControls();
    // NOTE: robot.connect() is invoked synchronously inside the click handler (user gesture).
    const p = slot.robot.connect();
    (async () => {
      try {
        await p;
        const other = otherSlot.robot;
        if (other.connected && slot.robot.id && other.id === slot.robot.id) {
          // Do NOT call disconnect() on the shared BluetoothDevice; just reset this slot's wrapper.
          const dupLabel = slot.robot.name || slot.robot.id;
          installRobot(key);
          const dupMsg = '이미 다른 슬롯에 연결된 로봇입니다. 다른 BOLT를 선택하세요.';
          setError(key, dupMsg);
          addLog(`${NAMES[key]}: ${dupMsg} (${dupLabel})`);
          return;
        }
        await slot.robot.wake();
        setStatus(key, '연결됨', 'ok');
        $(`name-${key}`).textContent = slot.robot.name || '–';
        addLog(`${NAMES[key]} 연결됨 (${slot.robot.name || '이름 없음'})`);
        await readBattery(slot);
        if (slot.batteryTimer) clearInterval(slot.batteryTimer);
        slot.batteryTimer = setInterval(() => {
          const s = engine.getState();
          if (slot.robot.connected && (s === 'IDLE' || s === 'ARMED')) void readBattery(slot);
        }, 60_000);
        if (engine.getState() === 'IDLE') startMonitor(slot);
        else await engine.resume(key);
      } catch (e) {
        if (slot.robot.connected) await slot.robot.disconnect().catch(() => {});
        const msg = (e as Error).message ?? String(e);
        setStatus(key, '연결 실패', 'bad');
        $(`name-${key}`).textContent = '–';
        setError(key, `연결 실패: ${msg}`);
        addLog(`${NAMES[key]} 연결 실패: ${msg}`);
      } finally {
        slot.connecting = false;
        if (engine.getState() === 'IDLE' && otherSlot.robot.connected) startMonitor(otherSlot);
        refreshControls();
      }
    })();
  }

  async function readBattery(slot: Slot) {
    try {
      const v = await slot.robot.getBatteryVoltage();
      $(`volt-${slot.key}`).textContent = `${v.toFixed(2)} V`;
    } catch {
      /* ignore */
    }
  }

  // ---------- idle monitors (live readouts before the alarm rings) ----------
  function startMonitor(slot: Slot) {
    stopMonitor(slot);
    if (!slot.robot.connected) return;
    const gen = ++slot.monitorGen;
    if (slot.key === 'a') {
      slot.robot
        .startAccelStream(100, (s) => {
          if (gen !== slot.monitorGen) return;
          pushAccel(Math.hypot(s.x, s.y, s.z));
        })
        .then((stop) => {
          if (gen !== slot.monitorGen) void stop().catch(() => {});
          else slot.stopMonitor = stop;
        })
        .catch(() => {});
    } else {
      let busy = false;
      slot.monitorTimer = setInterval(() => {
        if (busy || gen !== slot.monitorGen) return;
        busy = true;
        slot.robot
          .readAmbientLight()
          .then((v) => {
            if (gen === slot.monitorGen) setLight(v);
          })
          .catch(() => {})
          .finally(() => (busy = false));
      }, 500);
    }
  }

  function stopMonitor(slot: Slot) {
    slot.monitorGen++;
    if (slot.monitorTimer) clearInterval(slot.monitorTimer);
    slot.monitorTimer = null;
    const s = slot.stopMonitor;
    slot.stopMonitor = null;
    if (s) void s().catch(() => {});
  }

  function pushAccel(mag: number) {
    $('accel-num').textContent = `${mag.toFixed(2)} g (편차 ${Math.abs(mag - 1).toFixed(2)})`;
    accelHistory.push(mag);
    if (accelHistory.length > 120) accelHistory.shift();
    drawGraph();
  }
  function setLight(v: number) {
    $('light-num').textContent = String(Math.round(v));
  }

  function drawGraph() {
    const c = $<HTMLCanvasElement>('accel-graph');
    const g = c.getContext('2d');
    if (!g) return;
    const w = c.width, h = c.height;
    g.clearRect(0, 0, w, h);
    const max = 4;
    const y = (v: number) => h - (Math.min(v, max) / max) * h;
    g.strokeStyle = '#f59e0b';
    g.setLineDash([4, 4]);
    for (const lv of [1 + settings.config.shakeThresholdG]) {
      g.beginPath();
      g.moveTo(0, y(lv));
      g.lineTo(w, y(lv));
      g.stroke();
    }
    g.setLineDash([]);
    g.strokeStyle = '#38bdf8';
    g.beginPath();
    accelHistory.forEach((v, i) => {
      const x = (i / 119) * w;
      if (i === 0) g.moveTo(x, y(v));
      else g.lineTo(x, y(v));
    });
    g.stroke();
  }

  // ---------- engine → UI ----------
  engine.onChange((s) => {
    const prev = snap?.state;
    snap = s;
    render(s);
    if (prev !== s.state) onStateChange(s.state, prev);
    if (s.state === 'RINGING_SHAKE') pushAccel(s.accelMag);
    if (s.state === 'RINGING_LIGHT' && s.lightValue !== null) setLight(s.lightValue);
  });

  function onStateChange(state: string, prev: string | undefined) {
    if (state === 'ARMED') {
      stopMonitor(slots.a);
      stopMonitor(slots.b);
    }
    if (state === 'IDLE' && prev !== undefined) {
      for (const k of ['a', 'b'] as RobotKey[]) if (slots[k].robot.connected) startMonitor(slots[k]);
    }
    refreshControls();
  }

  function render(s: EngineSnapshot) {
    $('state').textContent = STATE_LABEL[s.state] ?? s.state;
    $('state').dataset.state = s.state;
    $('shake-bar').style.width = `${(s.shakeProgress * 100).toFixed(1)}%`;
    $('shake-text').textContent = `${(s.shakeMs / 1000).toFixed(1)} / ${(settings.config.shakeTimeMs / 1000).toFixed(1)} 초`;
    $('light-bar').style.width = `${(s.lightProgress * 100).toFixed(1)}%`;
    $('light-text').textContent = `${(s.lightHeldMs / 1000).toFixed(1)} / ${(settings.config.lightHoldMs / 1000).toFixed(1)} 초`;
    const dc = (['a', 'b'] as RobotKey[]).filter((k) => s.disconnected[k]);
    const banner = $('reconnect');
    banner.hidden = dc.length === 0;
    banner.textContent = dc.length
      ? `⚠ ${dc.map((k) => NAMES[k]).join(', ')} 연결이 끊겼습니다. 알람은 계속 울립니다. 해당 로봇의 '다시 연결' 버튼을 눌러 다시 연결하세요.`
      : '';
    refreshCountdown();
    refreshControls();
  }

  function refreshCountdown() {
    const s = snap;
    const el = $('countdown');
    if (s?.state === 'ARMED' && s.triggerAt) {
      const left = Math.max(0, Math.round((s.triggerAt - Date.now()) / 1000));
      const hh = Math.floor(left / 3600), mm = Math.floor((left % 3600) / 60), ss = left % 60;
      el.textContent = `울리기까지 ${hh}시간 ${mm}분 ${ss}초 (${new Date(s.triggerAt).toLocaleString('ko-KR')})`;
    } else el.textContent = '';
  }
  setInterval(refreshCountdown, 1000);

  function refreshControls() {
    const st = engine.getState();
    const locked = st !== 'IDLE';
    let anyConnecting = false;
    for (const k of ['a', 'b'] as RobotKey[]) {
      const slot = slots[k];
      if (!slot) continue;
      if (slot.connecting || slot.powering) anyConnecting = true;
      const r = slot.robot;
      const btn = $<HTMLButtonElement>(`connect-${k}`);
      btn.textContent = r.connected ? '연결 해제' : (snap?.disconnected[k] ? '다시 연결' : '연결');
      btn.disabled = slot.connecting || slot.powering || (locked && r.connected);
      const pwr = $<HTMLButtonElement>(`power-${k}`);
      pwr.disabled = !r.connected || locked || slot.connecting || slot.powering;
    }
    acceptAllEl.disabled = locked || anyConnecting;
    $<HTMLButtonElement>('arm').disabled = locked;
    $<HTMLButtonElement>('reset').hidden = st !== 'DISMISSED';
    for (const id of ['shake-th', 'shake-th-n', 'shake-ms', 'shake-ms-n', 'light-th', 'light-hold', 'light-hold-n']) {
      void id; // calibration stays editable while ringing as a safety valve
    }
  }

  // ---------- connection panel ----------
  for (const k of ['a', 'b'] as RobotKey[]) {
    $(`connect-${k}`).addEventListener('click', () => {
      const r = slots[k].robot;
      if (r.connected) {
        stopMonitor(slots[k]);
        setError(k, '');
        void r.disconnect().then(() => {
          setStatus(k, '연결 안 됨', '');
          $(`name-${k}`).textContent = '–';
          refreshControls();
        });
      } else connect(k);
    });
    $(`power-${k}`).addEventListener('click', async () => {
      const slot = slots[k];
      const r = slot.robot;
      if (!r.connected || slot.powering || slot.connecting || engine.getState() !== 'IDLE') return;
      slot.powering = true;
      setError(k, '');
      stopMonitor(slot);
      refreshControls();
      try {
        await r.stop().catch(() => {});
        try {
          await r.deepSleep();
        } catch (err) {
          if (r.connected) await r.sleep();
          else throw err;
        }
        if (r.connected) await r.disconnect().catch(() => {});
        setStatus(k, '연결 안 됨', '');
        $(`name-${k}`).textContent = '–';
        $(`volt-${k}`).textContent = '–';
        addLog(`${NAMES[k]} 전원 끄기(Deep Sleep)`);
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        setError(k, `전원 끄기 실패: ${msg}`);
        addLog(`${NAMES[k]} 전원 끄기 실패: ${msg}`);
      } finally {
        slot.powering = false;
        refreshControls();
      }
    });
  }
  acceptAllEl.addEventListener('change', () => {
    for (const k of ['a', 'b'] as RobotKey[]) {
      if (!slots[k].robot.connected && !slots[k].connecting && !slots[k].powering) installRobot(k);
    }
  });
  if (!isWebBluetoothAvailable()) {
    $('nobt').hidden = false;
  }

  // ---------- calibration ----------
  type CfgKey = keyof Settings['config'];
  function bind(rangeId: string, numId: string, key: CfgKey, scale = 1) {
    const r = $<HTMLInputElement>(rangeId);
    const n = $<HTMLInputElement>(numId);
    const set = (v: number) => {
      settings.config[key] = v * scale;
      r.value = String(v);
      n.value = String(v);
      saveSettings(settings);
      drawGraph();
      if (snap) render(snap);
    };
    r.value = n.value = String(settings.config[key] / scale);
    r.addEventListener('input', () => set(Number(r.value)));
    n.addEventListener('change', () => {
      const v = Number(n.value);
      if (Number.isFinite(v)) set(v);
    });
    return set;
  }
  bind('shake-th', 'shake-th-n', 'shakeThresholdG');
  bind('shake-ms', 'shake-ms-n', 'shakeTimeMs', 1000); // seconds in UI
  const setLightTh = bind('light-th', 'light-th-n', 'lightThreshold');
  bind('light-hold', 'light-hold-n', 'lightHoldMs', 1000);

  function showBaseline() {
    $('baseline').textContent = settings.baseline === null ? '아직 측정 안 됨' : `어두운 기준값: ${settings.baseline}`;
  }
  showBaseline();
  $('capture').addEventListener('click', async () => {
    const r = robots.b;
    if (!r.connected) {
      $('baseline').textContent = '로봇 B를 먼저 연결하세요.';
      return;
    }
    const btn = $<HTMLButtonElement>('capture');
    btn.disabled = true;
    try {
      const vals: number[] = [];
      await r.clearMatrix().catch(() => {});
      for (let i = 0; i < 5; i++) {
        vals.push(await r.readAmbientLight());
        await new Promise((res) => setTimeout(res, 200));
      }
      const base = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
      settings.baseline = base;
      const th = thresholdFromBaseline(base);
      setLightTh(th);
      showBaseline();
      addLog(`어두운 기준값 ${base} → 조도 임계값 ${th}`);
    } catch (e) {
      $('baseline').textContent = `측정 실패: ${(e as Error).message ?? e}`;
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- alarm setting ----------
  const modeRadios = document.querySelectorAll<HTMLInputElement>('input[name=mode]');
  modeRadios.forEach((m) => {
    m.checked = m.value === settings.mode;
    m.addEventListener('change', () => {
      settings.mode = m.value as Settings['mode'];
      saveSettings(settings);
      syncMode();
    });
  });
  const timeIn = $<HTMLInputElement>('time');
  const minIn = $<HTMLInputElement>('minutes');
  timeIn.value = settings.time;
  minIn.value = String(settings.minutes);
  timeIn.addEventListener('change', () => { settings.time = timeIn.value; saveSettings(settings); });
  minIn.addEventListener('change', () => { settings.minutes = Number(minIn.value); saveSettings(settings); });
  function syncMode() {
    timeIn.disabled = settings.mode !== 'time';
    minIn.disabled = settings.mode !== 'countdown';
  }
  syncMode();

  const fileIn = $<HTMLInputElement>('alarm-file');
  const fileNameEl = $('alarm-file-name');
  const previewBtn = $<HTMLButtonElement>('alarm-preview');
  const clearFileBtn = $<HTMLButtonElement>('alarm-clear');
  function syncAudioUi() {
    fileNameEl.textContent = audio.getFileName() ?? '기본 비프음';
    previewBtn.textContent = audio.playing ? '정지' : '미리 듣기';
  }
  syncAudioUi();

  fileIn.addEventListener('change', async () => {
    const msg = $('arm-msg');
    msg.textContent = '';
    if (audio.playing) audio.stop();
    const f = fileIn.files?.[0] ?? null;
    const res = await audio.setFile(f);
    if (!res.ok) {
      fileIn.value = '';
      const errMsg = res.error ?? '오디오 파일을 디코딩할 수 없습니다.';
      msg.textContent = `알람음 로드 실패(기본 비프음 사용): ${errMsg}`;
      addLog(`알람음 로드 실패: ${errMsg}`);
    } else if (f) {
      addLog(`알람음 선택: ${f.name}`);
    }
    syncAudioUi();
  });

  previewBtn.addEventListener('click', async () => {
    const msg = $('arm-msg');
    msg.textContent = '';
    if (audio.playing) {
      audio.stop();
      syncAudioUi();
      return;
    }
    try {
      await audio.unlock();
      const decErr = audio.consumeDecodeError();
      if (decErr) {
        fileIn.value = '';
        msg.textContent = `알람음 로드 실패(기본 비프음 사용): ${decErr}`;
        addLog(`알람음 로드 실패: ${decErr}`);
      }
      audio.start('loud');
    } catch {
      msg.textContent = '오디오를 활성화하지 못했습니다.';
    }
    syncAudioUi();
  });

  clearFileBtn.addEventListener('click', () => {
    if (audio.playing) audio.stop();
    audio.clearFile();
    fileIn.value = '';
    $('arm-msg').textContent = '';
    syncAudioUi();
    addLog('알람음: 기본 비프음으로 복원');
  });

  $('arm').addEventListener('click', async () => {
    const msg = $('arm-msg');
    msg.textContent = '';
    if (audio.playing) audio.stop();
    try {
      await audio.unlock(); // user gesture: unlock AudioContext
      const decErr = audio.consumeDecodeError();
      if (decErr) {
        fileIn.value = '';
        msg.textContent = `알람음 로드 실패(기본 비프음 사용): ${decErr}`;
        addLog(`알람음 로드 실패: ${decErr}`);
      }
    } catch {
      msg.textContent = '오디오를 활성화하지 못했습니다.';
    }
    syncAudioUi();
    const missing = (['a', 'b'] as RobotKey[]).filter((k) => !robots[k].connected);
    if (missing.length) {
      msg.textContent = `${missing.map((k) => NAMES[k]).join(', ')}를 먼저 연결하세요.`;
      return;
    }
    const now = Date.now();
    let at: number;
    if (settings.mode === 'time') {
      if (!timeIn.value) { msg.textContent = '시간을 입력하세요.'; return; }
      at = nextTimeOccurrence(timeIn.value, now);
    } else {
      const m = Number(minIn.value);
      if (!(m > 0)) { msg.textContent = '분을 올바르게 입력하세요.'; return; }
      at = now + m * 60_000;
    }
    engine.arm(at);
  });
  $('stop').addEventListener('click', () => {
    engine.emergencyStop();
    syncAudioUi();
  });
  $('reset').addEventListener('click', () => {
    engine.reset();
    syncAudioUi();
  });

  // ---------- init ----------
  installRobot('a');
  installRobot('b');
  drawGraph();
  snap = engine.snapshot();
  render(snap);
  refreshControls();
}

function slotHtml(key: 'a' | 'b', title: string, readout: string): string {
  return `
  <section class="card slot">
    <h3>${title}</h3>
    <div class="row">
      <button id="connect-${key}" class="primary">연결</button>
      <button id="power-${key}" type="button" disabled>전원 끄기</button>
    </div>
    <small>전원 끄기(Deep Sleep) 시 충전기에 올리거나 깨울 때까지 꺼집니다.</small>
    <div class="kv"><span>상태</span><b id="status-${key}" class="status">연결 안 됨</b></div>
    <div class="kv"><span>장치 이름</span><b id="name-${key}">–</b></div>
    <div class="kv"><span>배터리 전압</span><b id="volt-${key}">–</b></div>
    ${readout}
    <div id="err-${key}" class="warn-text"></div>
  </section>`;
}

function template(): string {
  return `
<header>
  <h1>행동 유도형 스마트 알람</h1>
  <button id="stop" class="stop">🛑 비상 정지</button>
</header>
<div id="nobt" class="warn" hidden>이 브라우저는 Web Bluetooth를 지원하지 않습니다. Chrome 또는 Edge에서 열어 주세요.</div>
<div id="reconnect" class="warn" hidden></div>
<div class="statebox"><div id="state" data-state="IDLE"></div><div id="countdown"></div>
  <button id="reset" hidden>확인(대기 상태로)</button></div>

<div class="row">
  <label class="inline"><input type="checkbox" id="accept-all" /> 장치 이름 필터 해제 (전체 BLE 검색)</label>
</div>
<div class="grid">
${slotHtml('a', '로봇 A (흔들기)', `
    <div class="kv"><span>가속도 크기</span><b id="accel-num">–</b></div>
    <canvas id="accel-graph" width="300" height="80"></canvas>`)}
${slotHtml('b', '로봇 B (조도)', `
    <div class="kv"><span>조도 값</span><b id="light-num">–</b></div>`)}
</div>

<section class="card">
  <h2>진행 상황</h2>
  <div class="kv"><span>흔들기</span><span id="shake-text"></span></div>
  <div class="bar"><div id="shake-bar"></div></div>
  <div class="kv"><span>밝기 유지</span><span id="light-text"></span></div>
  <div class="bar"><div id="light-bar" class="light"></div></div>
</section>

<div class="grid">
<section class="card">
  <h2>보정 (Calibration)</h2>
  <label class="field">흔들기 임계값 (1g에서의 편차, g)
    <span><input type="range" id="shake-th" min="0.2" max="4" step="0.1" /><input type="number" id="shake-th-n" min="0.2" max="4" step="0.1" /></span></label>
  <label class="field">흔들기 필요 시간 (초, 누적)
    <span><input type="range" id="shake-ms" min="1" max="15" step="0.5" /><input type="number" id="shake-ms-n" min="1" max="60" step="0.5" /></span></label>
  <label class="field">조도 임계값
    <span><input type="range" id="light-th" min="0" max="5000" step="5" /><input type="number" id="light-th-n" min="0" step="5" /></span></label>
  <div class="row"><button id="capture">현재 어두운 값 측정</button><span id="baseline"></span></div>
  <small>임계값 = max(기준값×3, 기준값+50). 값은 직접 수정할 수 있습니다.</small>
  <label class="field">밝기 유지 시간 (초)
    <span><input type="range" id="light-hold" min="1" max="30" step="0.5" /><input type="number" id="light-hold-n" min="1" max="120" step="0.5" /></span></label>
</section>

<section class="card">
  <h2>알람 설정</h2>
  <label class="inline"><input type="radio" name="mode" value="time" /> 시각 지정</label>
  <input type="time" id="time" />
  <br />
  <label class="inline"><input type="radio" name="mode" value="countdown" /> 지연 기능 (분 후)</label>
  <input type="number" id="minutes" min="0.1" step="0.5" /> 분
  <div class="audio-box">
    <div class="kv"><span>알람음</span><b id="alarm-file-name">기본 비프음</b></div>
    <div class="row">
      <input type="file" id="alarm-file" accept="audio/*" />
    </div>
    <div class="row">
      <button id="alarm-preview" type="button">미리 듣기</button>
      <button id="alarm-clear" type="button">기본 비프음으로 복원</button>
    </div>
  </div>
  <div class="row"><button id="arm" class="primary big">알람 설정</button></div>
  <div id="arm-msg" class="warn-text"></div>
</section>
</div>

<section class="card">
  <h2>이벤트 로그</h2>
  <ul id="log"></ul>
</section>`;
}
