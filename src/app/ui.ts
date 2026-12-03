import {
  createWebBluetoothRobot,
  isWebBluetoothAvailable,
  type SpheroRobot,
} from '../sphero';
import {
  AlarmEngine,
  ROBOT_KEYS,
  realClock,
  type AlarmState,
  type EngineSnapshot,
  type RobotKey,
  type RobotSet,
} from '../alarm/engine';
import { COLOR_PALETTE } from '../alarm/colors';
import { WebAudioAlarm } from './audio';
import { clock12, clock12FromHHMM, dayLabel, elapsed, remaining } from './format';
import { icon, PLAY_GLYPH, STOP_GLYPH, type IconName } from './icons';
import {
  loadSettings,
  nextTimeOccurrence,
  saveSettings,
  thresholdFromBaseline,
  type Settings,
} from './settings';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

type Tone = 'ok' | 'warn' | 'bad';

interface Slot {
  key: RobotKey;
  robot: SpheroRobot;
  connecting: boolean;
  powering: boolean;
  /** shown when not connected: '연결 안 됨' / '연결 끊김' / '연결 실패' */
  offText: string;
  volt: string | null;
  live: string | null;
  unsubDisc: () => void;
  stopMonitor: (() => Promise<void>) | null;
  monitorTimer: ReturnType<typeof setInterval> | null;
  batteryTimer: ReturnType<typeof setInterval> | null;
  monitorGen: number;
}

/** Per-robot mission metadata (labels, icon, tint class). */
const MISSION: Record<RobotKey, { name: string; label: string; chip: string; icon: IconName }> = {
  a: { name: '로봇 A', label: '흔들기', chip: 'A 흔들기', icon: 'shake' },
  b: { name: '로봇 B', label: '빛 비추기', chip: 'B 빛 비추기', icon: 'bulb' },
  c: { name: '로봇 C', label: '색 맞추기', chip: 'C 색 맞추기', icon: 'dots' },
};

export function mountApp(root: HTMLElement): void {
  const settings: Settings = loadSettings();
  settings.minutes = Math.min(180, Math.max(1, Math.round(settings.minutes || 1)));
  const audio = new WebAudioAlarm();
  const robots = {} as RobotSet;
  const slots = {} as Record<RobotKey, Slot>;
  let snap: EngineSnapshot | null = null;
  let settingsOpen = false;
  let armedAt: number | null = null;
  let dismissedAt: number | null = null;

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
  const acceptAllEl = $<HTMLInputElement>('accept-all');

  function setError(key: RobotKey, msg: string) {
    const el = $(`err-${key}`);
    el.textContent = msg;
    el.hidden = !msg;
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
      offText: '연결 안 됨',
      volt: null,
      live: null,
      unsubDisc: () => {},
      stopMonitor: null,
      monitorTimer: null,
      batteryTimer: null,
      monitorGen: 0,
    };
    slot.unsubDisc = robot.onDisconnect(() => {
      stopMonitor(slot);
      slot.offText = '연결 끊김';
      slot.live = null;
      setError(key, '');
      refreshControls();
    });
    slots[key] = slot;
    setError(key, '');
    refreshControls();
  }

  function connect(key: RobotKey) {
    const slot = slots[key];
    if (slot.connecting) return;
    const otherSlots = ROBOT_KEYS.filter((k) => k !== key).map((k) => slots[k]);
    // Pause the other slots' idle BLE stream/polling to prevent Windows BLE contention.
    otherSlots.forEach(stopMonitor);
    setError(key, '');
    slot.connecting = true;
    refreshControls();
    // NOTE: robot.connect() is invoked synchronously inside the click handler (user gesture).
    const p = slot.robot.connect();
    (async () => {
      try {
        await p;
        const dup = otherSlots.some((o) => o.robot.connected && slot.robot.id && o.robot.id === slot.robot.id);
        if (dup) {
          // Do NOT call disconnect() on the shared BluetoothDevice; just reset this slot's wrapper.
          const dupLabel = slot.robot.name || slot.robot.id;
          installRobot(key);
          const dupMsg = '이미 다른 슬롯에 연결된 로봇입니다. 다른 BOLT를 선택하세요.';
          setError(key, dupMsg);
          addLog(`${MISSION[key].name}: ${dupMsg} (${dupLabel})`);
          return;
        }
        await slot.robot.wake();
        addLog(`${MISSION[key].name} 연결됨 (${slot.robot.name || '이름 없음'})`);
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
        slot.offText = '연결 실패';
        setError(key, `연결 실패: ${msg}`);
        addLog(`${MISSION[key].name} 연결 실패: ${msg}`);
      } finally {
        slot.connecting = false;
        if (engine.getState() === 'IDLE') {
          for (const o of otherSlots) if (o.robot.connected) startMonitor(o);
        }
        refreshControls();
      }
    })();
  }

  async function readBattery(slot: Slot) {
    try {
      const v = await slot.robot.getBatteryVoltage();
      slot.volt = `${v.toFixed(2)} V`;
      renderRobots();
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
          setLive('a', `${Math.hypot(s.x, s.y, s.z).toFixed(2)} g`);
        })
        .then((stop) => {
          if (gen !== slot.monitorGen) void stop().catch(() => {});
          else slot.stopMonitor = stop;
        })
        .catch(() => {});
    } else if (slot.key === 'b') {
      let busy = false;
      slot.monitorTimer = setInterval(() => {
        if (busy || gen !== slot.monitorGen) return;
        busy = true;
        slot.robot
          .readAmbientLight()
          .then((v) => {
            if (gen === slot.monitorGen) setLive('b', `조도 ${Math.round(v)}`);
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

  function setLive(key: RobotKey, text: string) {
    if (slots[key].live === text) return;
    slots[key].live = text;
    renderRobot(key);
  }

  // ---------- robot status rendering ----------
  function robotTone(slot: Slot): Tone {
    if (slot.connecting || slot.powering) return 'warn';
    return slot.robot.connected ? 'ok' : 'bad';
  }

  function renderRobot(k: RobotKey) {
    const slot = slots[k];
    if (!slot) return;
    const r = slot.robot;
    const tone = robotTone(slot);
    let text: string;
    if (slot.connecting) text = '연결 중…';
    else if (slot.powering) text = '전원 끄는 중…';
    else if (r.connected) text = [slot.volt, slot.live].filter(Boolean).join(' · ') || '연결됨';
    else text = slot.offText;
    $(`name-${k}`).textContent = r.connected && r.name ? `· ${r.name}` : '';
    setStatus(`status-${k}`, tone, text);
    setStatus(`mbatt-${k}`, tone, r.connected ? (slot.volt ?? '연결됨') : slot.offText);
    $(`chip-${k}`).dataset.tone = tone;
  }

  function setStatus(id: string, tone: Tone, text: string) {
    const el = $(id);
    el.dataset.tone = tone;
    el.lastElementChild!.textContent = text;
  }

  function renderRobots() {
    for (const k of ROBOT_KEYS) renderRobot(k);
    const n = ROBOT_KEYS.filter((k) => slots[k]?.robot.connected).length;
    const pill = $('robot-pill');
    pill.dataset.tone = n > 0 ? 'ok' : 'warn';
    pill.lastElementChild!.textContent = n === 0 ? '로봇 연결 필요' : `로봇 ${n}대 연결됨`;
  }

  // ---------- engine → UI ----------
  engine.onChange((s) => {
    const prev = snap?.state;
    snap = s;
    if (prev !== s.state) onStateChange(s.state, prev);
    render(s);
  });

  function onStateChange(state: AlarmState, prev: AlarmState | undefined) {
    if (state === 'ARMED') {
      armedAt = Date.now();
      for (const k of ROBOT_KEYS) stopMonitor(slots[k]);
    }
    if (state === 'RINGING' || state === 'DISMISSED') {
      settingsOpen = false; // missions need the main screen
      closeSound();
    }
    if (state === 'DISMISSED') dismissedAt = Date.now();
    if (state === 'IDLE' && prev !== undefined) {
      armedAt = dismissedAt = null;
      for (const k of ROBOT_KEYS) if (slots[k].robot.connected) startMonitor(slots[k]);
    }
    showView();
    refreshControls();
  }

  function showView() {
    const st = engine.getState();
    const views: Record<string, boolean> = {
      'view-settings': settingsOpen,
      'view-home': !settingsOpen && st === 'IDLE',
      'view-armed': !settingsOpen && st === 'ARMED',
      'view-ringing': !settingsOpen && st === 'RINGING',
      'view-done': !settingsOpen && st === 'DISMISSED',
    };
    for (const [id, on] of Object.entries(views)) $(id).hidden = !on;
    $('back').hidden = !settingsOpen;
    $('title').textContent = settingsOpen ? '설정' : '알람';
    $('robot-pill').hidden = settingsOpen || st !== 'IDLE';
    $('armed-pill').hidden = settingsOpen || st !== 'ARMED';
    $('stop').hidden = settingsOpen || st !== 'RINGING';
    $('open-settings').hidden = settingsOpen || st === 'RINGING' || st === 'DISMISSED';
  }

  function openSettings(open: boolean) {
    settingsOpen = open;
    showView();
    window.scrollTo(0, 0);
  }

  function render(s: EngineSnapshot) {
    const cfg = settings.config;
    const act = ROBOT_KEYS.filter((k) => s.active[k]);
    const nActive = act.length;
    const nDone = act.filter((k) => s.done[k]).length;
    $('ring-need').textContent =
      nActive === 1 ? '미션을 끝내야 꺼져요' : `${nActive === 2 ? '두' : '세'} 미션을 모두 끝내야 꺼져요`;
    $('ring-count').textContent = `${nDone} / ${nActive}`;
    if (s.triggerAt) {
      const c = clock12(s.triggerAt);
      $('ring-time').textContent = c.hm;
      $('done-rang').textContent = `${c.ampm} ${c.hm}`;
    }
    if (s.triggerAt && dismissedAt) $('done-took').textContent = elapsed(dismissedAt - s.triggerAt);

    // mission cards & armed chips
    for (const k of ROBOT_KEYS) {
      const card = $(`mcard-${k}`);
      const active = s.active[k];
      card.hidden = !active;
      $(`chip-${k}`).hidden = !active;
      const done = s.done[k];
      card.classList.toggle('done', done);
      $(`mtile-${k}`).innerHTML = icon(done ? 'check' : MISSION[k].icon, 24, done ? 2.2 : 1.8);
    }
    $('color-panel').hidden = !s.active.c;
    const stat = (k: RobotKey, text: string) => {
      const el = $(`mstat-${k}`);
      const lost = s.disconnected[k] && !s.done[k];
      el.textContent = s.done[k] ? '완료' : lost ? '연결 끊김' : text;
      el.dataset.tone = s.done[k] ? 'ok' : lost ? 'bad' : '';
    };
    stat('a', `${(s.shakeMs / 1000).toFixed(1)} / ${(cfg.shakeTimeMs / 1000).toFixed(1)}초`);
    $('mbar-a').style.width = `${(s.shakeProgress * 100).toFixed(1)}%`;
    const lux = s.lightValue === null ? '' : `조도 ${Math.round(s.lightValue)} · `;
    stat('b', `${lux}${(s.lightHeldMs / 1000).toFixed(1)} / ${(cfg.lightHoldMs / 1000).toFixed(1)}초`);
    $('mbar-b').style.width = `${(s.lightProgress * 100).toFixed(1)}%`;
    const c = s.color;
    stat(
      'c',
      c.phase === 'showing'
        ? c.step < 0 ? '곧 시작' : `보는 중 ${c.step + 1} / ${c.length}`
        : c.phase === 'failed' ? '틀림' : `${c.input.length} / ${c.length}`,
    );
    $('mcard-c').classList.toggle('active', !s.done.c && c.phase !== 'idle');
    renderColor(s);

    // reconnect banner (with direct reconnect buttons: a click is the required user gesture)
    const dc = ROBOT_KEYS.filter((k) => s.disconnected[k]);
    $('reconnect').hidden = dc.length === 0;
    $('reconnect-text').textContent = dc.length
      ? `${dc.map((k) => MISSION[k].name).join(', ')} 연결이 끊겼습니다. 알람은 계속 울려요.`
      : '';
    for (const k of ROBOT_KEYS) $(`reconnect-${k}`).hidden = !s.disconnected[k];

    refreshCountdown();
    refreshControls();
  }

  // ---------- color mission panel ----------
  const pads = $('color-pads');
  COLOR_PALETTE.forEach((col, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pad';
    btn.style.background = col.css;
    btn.style.color = col.fg;
    btn.innerHTML = `<span>${col.label}</span><span class="pad-key">${i + 1}</span>`;
    btn.setAttribute('aria-label', `${col.label} (${i + 1})`);
    btn.addEventListener('click', () => engine.colorInput(i));
    pads.append(btn);
  });
  $('color-retry').addEventListener('click', () => engine.colorRetry());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSound();
    if (engine.getState() !== 'RINGING' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if ((e.target as HTMLElement)?.closest?.('input, textarea, select')) return;
    const n = Number(e.key);
    if (n >= 1 && n <= COLOR_PALETTE.length) engine.colorInput(n - 1);
  });

  function renderColor(s: EngineSnapshot) {
    const c = s.color;
    let text = '로봇 C가 보여준 순서대로 누르세요';
    let tone = '';
    if (c.phase === 'showing') {
      text = c.step < 0 ? '곧 시작해요 — 로봇 C를 보세요' : `로봇 C를 보세요 · ${c.step + 1} / ${c.length}`;
      if (s.disconnected.c) {
        text = '로봇 C 연결이 끊겼어요. 다시 연결하면 처음부터 보여줘요.';
        tone = 'bad';
      }
    } else if (c.phase === 'failed') {
      text = "틀렸어요. '순서 다시 보기'를 누르면 새 순서를 보여줘요.";
      tone = 'bad';
    } else if (c.phase === 'done') {
      text = '색 맞추기 완료!';
      tone = 'ok';
    }
    const status = $('color-status');
    status.textContent = text;
    status.dataset.tone = tone;

    $('color-slots').replaceChildren(
      ...Array.from({ length: c.length }, (_, i) => {
        const d = document.createElement('span');
        d.className = 'slot';
        const v = c.input[i];
        if (v !== undefined) d.style.background = COLOR_PALETTE[v].css;
        if (c.phase === 'failed' && i === c.input.length - 1) d.classList.add('wrong');
        return d;
      }),
    );
    const canInput = s.state === 'RINGING' && c.phase === 'input';
    pads.querySelectorAll('button').forEach((b) => (b.disabled = !canInput));
    $<HTMLButtonElement>('color-retry').disabled = !(c.phase === 'input' || c.phase === 'failed');
  }

  // ---------- countdowns ----------
  function refreshCountdown() {
    const now = Date.now();
    // home: preview of when the alarm would ring
    if (settings.mode === 'time' && timeIn.value) {
      const at = nextTimeOccurrence(timeIn.value, now);
      $('time-sub').textContent = `${dayLabel(at, now)} · ${remaining(at - now)} 후`;
    }
    const s = snap;
    if (s?.state === 'ARMED' && s.triggerAt) {
      const c = clock12(s.triggerAt);
      $('armed-day').textContent = `${dayLabel(s.triggerAt, now)} ${c.ampm}`;
      $('armed-time').textContent = c.hm;
      $('armed-left').textContent = `${remaining(s.triggerAt - now)} 후에 울려요`;
      const start = armedAt ?? now;
      const frac = Math.min(1, Math.max(0, (now - start) / Math.max(1, s.triggerAt - start)));
      $('armed-bar').style.width = `${(frac * 100).toFixed(1)}%`;
    }
  }
  setInterval(refreshCountdown, 1000);

  function refreshControls() {
    const st = engine.getState();
    const locked = st !== 'IDLE';
    let anyBusy = false;
    let anyConnected = false;
    for (const k of ROBOT_KEYS) {
      const slot = slots[k];
      if (!slot) continue;
      if (slot.connecting || slot.powering) anyBusy = true;
      const r = slot.robot;
      if (r.connected) anyConnected = true;
      const btn = $<HTMLButtonElement>(`connect-${k}`);
      btn.textContent = r.connected ? '해제' : (snap?.disconnected[k] ? '다시 연결' : '연결');
      btn.classList.toggle('accent', !r.connected);
      btn.disabled = slot.connecting || slot.powering || (locked && r.connected);
      const rc = $<HTMLButtonElement>(`reconnect-${k}`);
      rc.disabled = slot.connecting;
    }
    $<HTMLButtonElement>('power-all').disabled = locked || anyBusy || !anyConnected;
    acceptAllEl.disabled = locked || anyBusy;
    $<HTMLButtonElement>('arm').disabled = locked;
    $<HTMLButtonElement>('capture').disabled = !robots.b?.connected;
    renderRobots();
  }

  // ---------- header / navigation ----------
  $('open-settings').addEventListener('click', () => openSettings(true));
  $('open-settings-2').addEventListener('click', () => openSettings(true));
  $('back').addEventListener('click', () => openSettings(false));
  $('stop').addEventListener('click', () => engine.emergencyStop());
  $('cancel').addEventListener('click', () => engine.emergencyStop());
  $('reset').addEventListener('click', () => engine.reset());
  $('log-toggle').addEventListener('click', () => {
    const open = logEl.hidden;
    logEl.hidden = !open;
    $('log-toggle').setAttribute('aria-expanded', String(open));
  });

  // ---------- robot list (settings) ----------
  function disconnectRobot(k: RobotKey) {
    const r = slots[k].robot;
    stopMonitor(slots[k]);
    setError(k, '');
    void r.disconnect().then(() => {
      slots[k].offText = '연결 안 됨';
      slots[k].live = null;
      refreshControls();
    });
  }

  async function powerOff(k: RobotKey) {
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
      slot.offText = '연결 안 됨';
      slot.volt = slot.live = null;
      addLog(`${MISSION[k].name} 전원 끄기(Deep Sleep)`);
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      setError(k, `전원 끄기 실패: ${msg}`);
      addLog(`${MISSION[k].name} 전원 끄기 실패: ${msg}`);
    } finally {
      slot.powering = false;
      refreshControls();
    }
  }

  for (const k of ROBOT_KEYS) {
    $(`connect-${k}`).addEventListener('click', () => {
      if (slots[k].robot.connected) disconnectRobot(k);
      else connect(k);
    });
    $(`reconnect-${k}`).addEventListener('click', () => {
      if (!slots[k].robot.connected) connect(k);
    });
  }
  $('power-all').addEventListener('click', async () => {
    for (const k of ROBOT_KEYS) await powerOff(k);
  });
  acceptAllEl.addEventListener('change', () => {
    for (const k of ROBOT_KEYS) {
      if (!slots[k].robot.connected && !slots[k].connecting && !slots[k].powering) installRobot(k);
    }
  });
  if (!isWebBluetoothAvailable()) $('nobt').hidden = false;

  // ---------- mission difficulty ----------
  type CfgKey = keyof Settings['config'];
  function bindSlider(id: string, key: CfgKey, scale: number, fmt: (v: number) => string) {
    const r = $<HTMLInputElement>(id);
    const out = $(`${id}-v`);
    const show = (v: number) => (out.textContent = fmt(v));
    r.value = String(settings.config[key] / scale);
    show(Number(r.value));
    r.addEventListener('input', () => {
      const v = Number(r.value);
      settings.config[key] = v * scale;
      show(v);
      saveSettings(settings);
      renderMissionSubs();
      if (snap) render(snap);
    });
  }
  bindSlider('shake-th', 'shakeThresholdG', 1, (v) => `${v.toFixed(1)} g`);
  bindSlider('shake-ms', 'shakeTimeMs', 1000, (v) => `${v}초`);
  bindSlider('light-hold', 'lightHoldMs', 1000, (v) => `${v}초`);
  bindSlider('color-count', 'colorCount', 1, (v) => `${v}개`);
  bindSlider('color-int', 'colorIntervalMs', 1000, (v) => `${v}초`);

  const lightThIn = $<HTMLInputElement>('light-th');
  function setLightTh(v: number) {
    settings.config.lightThreshold = v;
    lightThIn.value = String(v);
    saveSettings(settings);
    showBaseline();
    renderMissionSubs();
  }
  lightThIn.value = String(settings.config.lightThreshold);
  lightThIn.addEventListener('change', () => {
    const v = Number(lightThIn.value);
    if (Number.isFinite(v) && v >= 0) setLightTh(Math.round(v));
    else lightThIn.value = String(settings.config.lightThreshold);
  });

  function showBaseline(msg?: string) {
    $('baseline').textContent = msg
      ?? (settings.baseline === null
        ? `아직 측정 안 됨 · 기준 ${settings.config.lightThreshold}`
        : `어두운 값 ${settings.baseline} → 기준 ${settings.config.lightThreshold}`);
  }
  showBaseline();
  $('capture').addEventListener('click', async () => {
    const r = robots.b;
    if (!r.connected) {
      showBaseline('로봇 B를 먼저 연결하세요.');
      return;
    }
    const btn = $<HTMLButtonElement>('capture');
    btn.disabled = true;
    showBaseline('측정 중…');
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
      addLog(`어두운 기준값 ${base} → 조도 임계값 ${th}`);
    } catch (e) {
      showBaseline(`측정 실패: ${(e as Error).message ?? e}`);
    } finally {
      btn.disabled = !robots.b.connected;
    }
  });

  function renderMissionSubs() {
    const c = settings.config;
    $('msub-a').textContent = `${c.shakeThresholdG.toFixed(1)} g 이상으로 ${c.shakeTimeMs / 1000}초`;
    $('msub-b').textContent = `조도 ${c.lightThreshold} 이상 ${c.lightHoldMs / 1000}초 유지`;
    $('msub-c').textContent = `색 ${c.colorCount}개 순서 맞추기`;
  }
  renderMissionSubs();

  // ---------- alarm time ----------
  const timeIn = $<HTMLInputElement>('time');
  timeIn.value = settings.time;
  function syncTime() {
    const c = clock12FromHHMM(timeIn.value || '07:00');
    $('ampm').textContent = c.ampm;
    $('time-btn').textContent = c.hm;
  }
  syncTime();
  $('time-btn').addEventListener('click', () => {
    try {
      timeIn.showPicker();
    } catch {
      timeIn.focus();
    }
  });
  timeIn.addEventListener('change', () => {
    if (!timeIn.value) return;
    settings.time = timeIn.value;
    saveSettings(settings);
    syncTime();
    refreshCountdown();
  });

  function syncMode() {
    const isTime = settings.mode === 'time';
    $('mode-time').setAttribute('aria-pressed', String(isTime));
    $('mode-countdown').setAttribute('aria-pressed', String(!isTime));
    $('time-pane').hidden = !isTime;
    $('delay-pane').hidden = isTime;
    $('minutes-val').textContent = String(settings.minutes);
    refreshCountdown();
  }
  function setMode(m: Settings['mode']) {
    settings.mode = m;
    saveSettings(settings);
    syncMode();
  }
  $('mode-time').addEventListener('click', () => setMode('time'));
  $('mode-countdown').addEventListener('click', () => setMode('countdown'));
  const stepMinutes = (d: number) => {
    settings.minutes = Math.min(180, Math.max(1, settings.minutes + d));
    saveSettings(settings);
    syncMode();
  };
  $('min-dec').addEventListener('click', () => stepMinutes(-1));
  $('min-inc').addEventListener('click', () => stepMinutes(1));
  syncMode();

  // ---------- sound dialog ----------
  const dialog = $('sound-dialog');
  const fileIn = $<HTMLInputElement>('alarm-file');
  const previewBtn = $<HTMLButtonElement>('alarm-preview');
  function syncAudioUi() {
    const name = audio.getFileName();
    $('sound-name').textContent = name ?? '기본 비프음';
    $('sound-current').textContent = name ?? '기본 비프음';
    $('sound-kind').textContent = name ? '내 파일' : '기본';
    $('alarm-clear').hidden = !name;
    previewBtn.innerHTML = audio.playing ? STOP_GLYPH : PLAY_GLYPH;
    previewBtn.setAttribute('aria-label', audio.playing ? '정지' : '미리 듣기');
  }
  syncAudioUi();

  function openSound() {
    $('sound-msg').textContent = '';
    dialog.hidden = false;
    $('sound-close').focus();
  }
  function closeSound() {
    if (dialog.hidden) return;
    if (audio.playing && engine.getState() !== 'RINGING') audio.stop();
    dialog.hidden = true;
    syncAudioUi();
  }
  $('open-sound').addEventListener('click', openSound);
  $('sound-close').addEventListener('click', closeSound);
  $('sound-done').addEventListener('click', closeSound);
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) closeSound();
  });

  async function loadFile(f: File | null) {
    const msg = $('sound-msg');
    msg.textContent = '';
    if (audio.playing) audio.stop();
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
  }
  fileIn.addEventListener('change', () => void loadFile(fileIn.files?.[0] ?? null));
  const drop = $('alarm-drop');
  drop.addEventListener('click', () => fileIn.click());
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    const f = e.dataTransfer?.files?.[0];
    if (f) void loadFile(f);
  });

  previewBtn.addEventListener('click', async () => {
    const msg = $('sound-msg');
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

  $('alarm-clear').addEventListener('click', () => {
    if (audio.playing) audio.stop();
    audio.clearFile();
    fileIn.value = '';
    $('sound-msg').textContent = '';
    syncAudioUi();
    addLog('알람음: 기본 비프음으로 복원');
  });

  // ---------- arm ----------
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
    if (!ROBOT_KEYS.some((k) => robots[k].connected)) {
      msg.textContent = '로봇을 한 대 이상 연결하세요. (설정 › 로봇)';
      return;
    }
    const now = Date.now();
    let at: number;
    if (settings.mode === 'time') {
      if (!timeIn.value) {
        msg.textContent = '시간을 입력하세요.';
        return;
      }
      at = nextTimeOccurrence(timeIn.value, now);
    } else {
      at = now + settings.minutes * 60_000;
    }
    engine.arm(at);
  });

  // ---------- init ----------
  for (const k of ROBOT_KEYS) installRobot(k);
  snap = engine.snapshot();
  showView();
  render(snap);
}

// ---------- markup ----------

function statusLine(id: string, text: string): string {
  return `<span id="${id}" class="status" data-tone="bad"><span class="dot"></span><span>${text}</span></span>`;
}

function missionRow(k: RobotKey): string {
  const m = MISSION[k];
  return `
  <div class="row-item">
    <div class="tile tile-${k}">${icon(m.icon)}</div>
    <div class="grow col"><span class="strong">${m.chip}</span><span class="muted sm" id="msub-${k}"></span></div>
    ${statusLine(`mbatt-${k}`, '연결 안 됨')}
  </div>`;
}

function missionCard(k: RobotKey, withBar: boolean): string {
  const m = MISSION[k];
  return `
  <div id="mcard-${k}" class="mcard">
    <div class="tile tile-lg tile-${k}" id="mtile-${k}">${icon(m.icon, 24)}</div>
    <div class="grow col gap-10">
      <div class="mcard-head"><span class="strong">${m.chip}</span><span id="mstat-${k}" class="mstat num"></span></div>
      ${withBar ? `<div class="track"><div id="mbar-${k}" class="fill fill-${k}"></div></div>` : ''}
    </div>
  </div>`;
}

function robotRow(k: RobotKey): string {
  return `
  <div class="row-item">
    <div class="tile tile-${k} letter">${k.toUpperCase()}</div>
    <div class="grow col gap-3">
      <span class="strong">${MISSION[k].label} <span class="muted normal" id="name-${k}"></span></span>
      ${statusLine(`status-${k}`, '연결 안 됨')}
      <span id="err-${k}" class="err-text" hidden></span>
    </div>
    <button type="button" id="connect-${k}" class="btn-sm accent">연결</button>
  </div>`;
}

function sliderRow(id: string, label: string, min: number, max: number, step: number): string {
  return `
  <div class="slider-row">
    <div class="slider-head"><label for="${id}">${label}</label><span id="${id}-v" class="val num"></span></div>
    <input id="${id}" type="range" min="${min}" max="${max}" step="${step}" />
  </div>`;
}

function template(): string {
  const divider = '<div class="divider"></div>';
  return `
<div class="page">
<header class="topbar">
  <button type="button" id="back" class="icon-btn ghost" aria-label="뒤로" hidden>${icon('chevronLeft', 22, 2)}</button>
  <h1 id="title" class="grow">알람</h1>
  <span id="robot-pill" class="pill status" data-tone="warn"><span class="dot"></span><span></span></span>
  <span id="armed-pill" class="pill pill-armed" hidden>${icon('bell', 16, 2)}알람 켜짐</span>
  <button type="button" id="stop" class="btn-danger" hidden>${icon('stop', 16, 2.2)}비상 정지</button>
  <button type="button" id="open-settings" class="icon-btn" aria-label="설정">${icon('gear')}</button>
</header>

<div id="nobt" class="banner" hidden>${icon('alert', 20)}<span>이 브라우저는 Web Bluetooth를 지원하지 않아요. Chrome 또는 Edge에서 열어 주세요.</span></div>
<div id="reconnect" class="banner" hidden>${icon('alert', 20)}<span id="reconnect-text" class="grow"></span>
  ${(['a', 'b', 'c'] as RobotKey[]).map((k) => `<button type="button" id="reconnect-${k}" class="btn-sm accent" hidden>${MISSION[k].name} 다시 연결</button>`).join('')}
</div>

<main id="view-home" class="view home-grid">
  <section class="hero" aria-label="알람 시각">
    <div class="seg" role="group" aria-label="알람 방식">
      <button type="button" id="mode-time" class="seg-btn">시각 지정</button>
      <button type="button" id="mode-countdown" class="seg-btn">N분 후</button>
    </div>
    <div id="time-pane" class="time-pane">
      <div class="time-row">
        <span id="ampm" class="ampm">오전</span>
        <button type="button" id="time-btn" class="big-time num" aria-label="알람 시각 변경">07:00</button>
      </div>
      <label class="vh" for="time">알람 시각</label>
      <input type="time" id="time" class="vh" />
      <p id="time-sub" class="sub"></p>
    </div>
    <div id="delay-pane" class="time-pane" hidden>
      <div class="stepper">
        <button type="button" id="min-dec" class="step-btn" aria-label="1분 줄이기">−</button>
        <span id="minutes-val" class="big-time num minutes">15</span>
        <button type="button" id="min-inc" class="step-btn" aria-label="1분 늘리기">+</button>
      </div>
      <p class="sub">분 후에 울려요</p>
    </div>
    <button type="button" id="arm" class="btn-accent btn-xl">${icon('bell', 22, 2)}알람 켜기</button>
    <p id="arm-msg" class="warn-text" role="status"></p>
  </section>

  <aside class="side">
    <div class="group">
      <h2 class="group-title">연결된 로봇의 미션을 모두 완료하면 꺼져요</h2>
      <div class="list">${missionRow('a')}${divider}${missionRow('b')}${divider}${missionRow('c')}</div>
    </div>
    <div class="list">
      <button type="button" id="open-sound" class="list-link">
        <span class="muted-icon">${icon('music', 20)}</span><span class="grow">알람음</span>
        <span id="sound-name" class="muted sm"></span><span class="faint">${icon('chevronRight', 18, 2)}</span>
      </button>
      ${divider}
      <button type="button" id="open-settings-2" class="list-link">
        <span class="muted-icon">${icon('sliders', 20)}</span><span class="grow">로봇 연결 · 미션 난이도</span>
        <span class="faint">${icon('chevronRight', 18, 2)}</span>
      </button>
    </div>
  </aside>
</main>

<main id="view-armed" class="view armed" hidden>
  <div class="armed-center">
    <div class="armed-clock">
      <span id="armed-day" class="sub-lg"></span>
      <span id="armed-time" class="huge num">07:00</span>
      <span id="armed-left" class="sub-lg light"></span>
    </div>
    <div class="track track-wide"><div id="armed-bar" class="fill fill-accent"></div></div>
    <div class="chips">
      ${(['a', 'b', 'c'] as RobotKey[]).map((k) => `<span id="chip-${k}" class="chip status" data-tone="ok"><span class="dot"></span>${MISSION[k].chip}</span>`).join('')}
    </div>
    <button type="button" id="cancel" class="btn-secondary btn-lg">알람 취소</button>
  </div>
  <p class="footnote">${icon('info', 18)}이 탭을 닫거나 음소거하지 마세요. 로봇은 충전 크래들에서 내려 두세요.</p>
</main>

<main id="view-ringing" class="view ring-grid" hidden>
  <section class="ring-left" aria-label="미션 진행">
    <div class="ring-head">
      <span id="ring-time" class="ring-time num">07:00</span>
      <p class="sub-lg light"><span id="ring-need">세 미션을 모두 끝내야 꺼져요</span> · <b id="ring-count">0 / 3</b></p>
    </div>
    <div class="mcards">${missionCard('a', true)}${missionCard('b', true)}${missionCard('c', false)}</div>
  </section>
  <section id="color-panel" class="color-panel" aria-labelledby="color-title">
    <div class="col gap-12">
      <h2 id="color-title" class="panel-title">색 맞추기</h2>
      <p id="color-status" class="panel-sub" role="status"></p>
      <div id="color-slots" class="slots" aria-label="입력한 색"></div>
    </div>
    <div id="color-pads" class="pads"></div>
    <button type="button" id="color-retry" class="btn-ghost">${icon('retry', 16, 2)}순서 다시 보기</button>
  </section>
</main>

<main id="view-done" class="view done" hidden>
  <div class="done-center">
    <div class="done-badge">${icon('check', 60, 2.4)}</div>
    <div class="col center gap-8"><h2 class="done-title">알람 해제</h2><p class="sub">좋은 아침이에요</p></div>
    <div class="stats">
      <div class="stat"><span class="muted sm">울린 시각</span><b id="done-rang" class="num"></b></div>
      <div class="stat"><span class="muted sm">끄기까지</span><b id="done-took" class="num"></b></div>
    </div>
    <button type="button" id="reset" class="btn-accent btn-xl">확인</button>
    <p class="muted sm center">로봇을 크래들에 올리거나 설정에서 전원을 끄세요</p>
  </div>
</main>

<main id="view-settings" class="view settings" hidden>
  <section class="group">
    <h2 class="group-title">로봇</h2>
    <div class="list">${robotRow('a')}${divider}${robotRow('b')}${divider}${robotRow('c')}</div>
    <button type="button" id="power-all" class="btn-ghost start">${icon('power', 18)}모든 로봇 전원 끄기</button>
    <p class="muted sm pad-x">BOLT를 흔들어 깨운 뒤 연결을 누르고, 목록에서 SB-로 시작하는 로봇을 고르세요. 로봇 C는 침대에서 잘 보이는 곳에 고정해 두세요.</p>
  </section>

  <section class="group">
    <h2 class="group-title">미션 난이도</h2>
    <div class="list">
      ${sliderRow('shake-th', '흔들기 세기', 0.2, 4, 0.1)}${divider}
      ${sliderRow('shake-ms', '흔들기 시간 (누적)', 1, 15, 0.5)}${divider}
      ${sliderRow('light-hold', '밝기 유지 시간', 1, 30, 0.5)}${divider}
      ${sliderRow('color-count', '색 개수', 3, 4, 1)}${divider}
      ${sliderRow('color-int', '색 표시 간격', 2, 3, 0.5)}${divider}
      <div class="row-item">
        <div class="grow col gap-3"><span>밝기 기준</span><span id="baseline" class="muted sm"></span></div>
        <button type="button" id="capture" class="btn-sm">지금 어둡게 측정</button>
      </div>
      ${divider}
      <div class="row-item">
        <label for="light-th" class="grow">조도 임계값 직접 입력</label>
        <input type="number" id="light-th" class="num-input" min="0" step="5" />
      </div>
    </div>
  </section>

  <section class="group">
    <h2 class="group-title">고급</h2>
    <div class="list">
      <label class="row-item tall"><span class="grow">이름 필터 없이 전체 BLE 검색</span><input type="checkbox" id="accept-all" class="check" /></label>
      ${divider}
      <button type="button" id="log-toggle" class="list-link" aria-expanded="false" aria-controls="log">
        <span class="grow">이벤트 로그</span><span class="faint chev">${icon('chevronRight', 18, 2)}</span>
      </button>
      <ul id="log" class="log" hidden></ul>
    </div>
  </section>
</main>
</div>

<div id="sound-dialog" class="overlay" hidden>
  <section class="dialog" role="dialog" aria-modal="true" aria-labelledby="sound-title">
    <div class="dialog-head">
      <h2 id="sound-title" class="panel-title">알람음</h2>
      <button type="button" id="sound-close" class="icon-btn" aria-label="닫기">${icon('close', 18, 2)}</button>
    </div>
    <div class="now-playing">
      <div class="tile tile-lg tile-sound">${icon('music')}</div>
      <div class="grow col gap-3 min0"><span id="sound-current" class="strong ellipsis"></span><span id="sound-kind" class="muted sm"></span></div>
      <button type="button" id="alarm-preview" class="play-btn" aria-label="미리 듣기"></button>
    </div>
    <button type="button" id="alarm-drop" class="dropzone">
      ${icon('upload', 24)}
      <span><b>내 파일 선택</b> 또는 여기로 끌어다 놓기</span>
      <span class="muted sm">mp3, wav 등 · 재생할 수 없으면 기본 비프음으로 울려요</span>
    </button>
    <input type="file" id="alarm-file" accept="audio/*" class="vh" tabindex="-1" aria-hidden="true" />
    <p id="sound-msg" class="warn-text" role="status"></p>
    <div class="dialog-foot">
      <button type="button" id="alarm-clear" class="btn-link" hidden>기본 비프음으로 되돌리기</button>
      <span class="grow"></span>
      <button type="button" id="sound-done" class="btn-accent">완료</button>
    </div>
  </section>
</div>`;
}
