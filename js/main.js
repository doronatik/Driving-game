import { START, SETTINGS_KEY } from './config.js';
import { Renderer } from './renderer.js';
import { GoogleProvider, DemoProvider, ApiError } from './providers.js';
import { World } from './world.js';
import { Controls } from './controls.js';
import { Cockpit } from './cockpit.js';
import { EngineSound } from './audio.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);

// ---- settings (kept on this device only) ------------------------------------------------
const settings = Object.assign(
  { key: '', sensitivity: 1, tilt: true, invert: false, hd: true, sound: true },
  (() => {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'); } catch (e) { return {}; }
  })()
);
const save = () => {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) { /* ignore */ }
};

// ---- layout unit ------------------------------------------------------------------------
const game = $('game');
function layout() {
  document.documentElement.style.setProperty('--u', window.innerHeight / 100 + 'px');
  if (renderer) renderer.resize();
  mirrorRect = null;
}
let renderer = null;
let mirrorRect = null;
window.addEventListener('resize', layout);
window.addEventListener('orientationchange', () => setTimeout(layout, 250));

// ---- engine -----------------------------------------------------------------------------
let world = null;
let provider = null;
let state = 'start'; // start | loading | drive | menu
const cockpit = new Cockpit();
const sound = new EngineSound();
const controls = new Controls({ gas: $('gas'), brake: $('brake'), wheel: $('wheel-wrap') }, settings);

try {
  renderer = new Renderer($('view'));
} catch (e) {
  showError('הדפדפן הזה לא תומך ב‑WebGL2, ולכן אי אפשר להציג את הנסיעה. נסו דפדפן עדכני (Chrome או Safari).');
  $('start-btn').disabled = $('demo-btn').disabled = true;
}
layout();

controls.onGear = () => {
  if (state !== 'drive' || !world) return;
  if (!world.toggleGear()) toast('מחליפים הילוך רק בעמידה', 1600);
};
$('gear-btn').addEventListener('pointerdown', (e) => { e.preventDefault(); controls.onGear(); });

// ---- messages ---------------------------------------------------------------------------
let toastTimer = 0;
function toast(text, ms = 2200) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

function showError(text) {
  const e = $('start-error');
  e.textContent = text;
  e.hidden = false;
}

function explain(err) {
  if (err instanceof ApiError) {
    const r = err.reason || '';
    if (r === 'API_KEY_INVALID') return 'מפתח ה‑API אינו תקין. בדקו שהעתקתם אותו במלואו.';
    if (err.status === 403) {
      return 'Google דחתה את המפתח: ודאו שה‑Map Tiles API מופעל בפרויקט, שיש חשבון חיוב פעיל, ושהגבלות המפתח מתירות את האתר הזה. (' + err.message + ')';
    }
    if (err.status === 404) return 'לא נמצאה תמונת Street View ליד נקודת ההתחלה ברחוב הלשם.';
    if (err.status === 429) return 'חרגתם ממכסת הבקשות של Google. נסו שוב מאוחר יותר.';
    return 'שגיאה מ‑Google (' + err.status + '): ' + err.message;
  }
  if (err instanceof TypeError) return 'אין חיבור לשרתי Google. בדקו את החיבור לאינטרנט ונסו שוב.';
  return 'משהו השתבש: ' + (err && err.message ? err.message : err);
}

// ---- start / stop -----------------------------------------------------------------------
async function begin(mode) {
  if (!renderer || state === 'loading') return;
  $('start-error').hidden = true;
  const key = $('api-key').value.trim();
  if (mode === 'google' && !key) {
    showError('כדי לנסוע ב‑Street View צריך להדביק מפתח Google Maps API. אפשר גם לנסות קודם את נסיעת ההדגמה.');
    return;
  }
  state = 'loading';

  // These need the tap that brought us here, so they come before any network wait.
  sound.enabled = settings.sound;
  if (settings.sound) sound.start();
  enterFullscreen();
  const tiltRes = await controls.enableTilt();

  $('start').hidden = true;
  $('loading').hidden = false;
  $('loading-text').textContent = mode === 'google' ? 'טוענים את רחוב הלשם…' : 'בונים את עיירת ההדגמה…';

  try {
    const gl = renderer.gl;
    disposeWorld();
    provider = mode === 'google'
      ? new GoogleProvider(gl, key, { onError: (e) => { if (e instanceof ApiError && e.status === 429) toast('חריגה ממכסת Google'); } })
      : new DemoProvider(gl);
    await provider.init();
    const w = new World(provider, {
      hd: settings.hd,
      tiltK: params.has('tiltk') ? Number(params.get('tiltk')) : 1,
      rollK: params.has('rollk') ? Number(params.get('rollk')) : 0,
    });
    await w.start(START.lat, START.lng, START.heading);
    world = w;
    if (mode === 'google') { settings.key = key; save(); }
  } catch (err) {
    console.error(err);
    state = 'start';
    $('loading').hidden = true;
    $('start').hidden = false;
    showError(explain(err));
    return;
  }

  $('loading').hidden = true;
  game.classList.remove('hidden-ui');
  $('nav-mode').textContent = provider.name === 'google' ? 'Street View' : 'הדגמה';
  layout();
  state = 'drive';
  last = 0;
  keepAwake();
  if (tiltRes === 'ok') toast('סובבו את הטלפון כמו הגה · גז מימין, בלם משמאל', 4200);
  else toast('אין גישה לחיישני התנועה – גררו את ההגה באצבע או השתמשו במקשי החיצים', 4200);
}

function disposeWorld() {
  if (world && provider) for (const n of world.nodes.values()) provider.release(n);
  world = null;
}

function exitToStart() {
  state = 'start';
  disposeWorld();
  sound.suspend();
  game.classList.add('hidden-ui');
  $('menu').hidden = true;
  $('start').hidden = false;
}

async function restart() {
  if (!world) return;
  $('menu').hidden = true;
  $('loading').hidden = false;
  $('loading-text').textContent = 'חוזרים לרחוב הלשם…';
  state = 'loading';
  try {
    const w = new World(provider, { hd: settings.hd, tiltK: world.tiltK, rollK: world.rollK });
    await w.start(START.lat, START.lng, START.heading);
    const old = world;
    world = w;
    for (const n of old.nodes.values()) provider.release(n);
  } catch (e) {
    toast(explain(e), 4000);
  }
  $('loading').hidden = true;
  state = 'drive';
  last = 0;
}

function enterFullscreen() {
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (!req || !matchMedia('(pointer: coarse)').matches) return;
  try {
    const p = req.call(el, { navigationUI: 'hide' });
    const lock = () => {
      if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});
    };
    if (p && p.then) p.then(lock).catch(() => {});
    else lock();
  } catch (e) { /* not supported (e.g. iPhone Safari) - the page still works */ }
}

let wakeLock = null;
async function keepAwake() {
  try {
    if (navigator.wakeLock && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    }
  } catch (e) { /* ignore */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state === 'drive') keepAwake();
  if (document.visibilityState !== 'visible') sound.suspend();
  last = 0;
});

// ---- UI wiring --------------------------------------------------------------------------
$('api-key').value = settings.key || '';
$('start-btn').addEventListener('click', () => begin('google'));
$('demo-btn').addEventListener('click', () => begin('demo'));
$('key-help-btn').addEventListener('click', (e) => {
  e.preventDefault();
  $('key-help').hidden = !$('key-help').hidden;
});

function openMenu() {
  if (state !== 'drive') return;
  state = 'menu';
  $('set-sens').value = settings.sensitivity;
  $('set-tilt').checked = settings.tilt !== false;
  $('set-invert').checked = !!settings.invert;
  $('set-hd').checked = !!settings.hd;
  $('set-sound').checked = !!settings.sound;
  $('menu-stat').textContent = provider.name === 'google'
    ? `אריחי תמונה שהורדו בנסיעה הזו: ${provider.tiles.toLocaleString('he')} · מרחק: ${(world.odometer / 1000).toFixed(2)} ק"מ`
    : `מצב הדגמה · מרחק: ${(world.odometer / 1000).toFixed(2)} ק"מ`;
  $('menu').hidden = false;
  sound.suspend();
}
function closeMenu() {
  settings.sensitivity = Number($('set-sens').value) || 1;
  settings.tilt = $('set-tilt').checked;
  settings.invert = $('set-invert').checked;
  settings.hd = $('set-hd').checked;
  settings.sound = $('set-sound').checked;
  save();
  sound.enabled = settings.sound;
  if (settings.sound) sound.start();
  if (world) world.hd = settings.hd;
  $('menu').hidden = true;
  state = 'drive';
  last = 0;
}
$('menu-btn').addEventListener('click', openMenu);
$('resume-btn').addEventListener('click', closeMenu);
$('restart-btn').addEventListener('click', () => { closeMenu(); restart(); });
$('exit-btn').addEventListener('click', () => { closeMenu(); exitToStart(); });
window.addEventListener('keydown', (e) => {
  if (e.code === 'Escape') state === 'menu' ? closeMenu() : openMenu();
});

// Stop the browser from scrolling / zooming the page while driving.
document.addEventListener('touchmove', (e) => { if (state === 'drive') e.preventDefault(); }, { passive: false });
document.addEventListener('gesturestart', (e) => e.preventDefault());

// ---- main loop --------------------------------------------------------------------------
let last = 0;
let streamT = 0;
let camPitch = 0, camRoll = 0;
let shownNode = null;
let statusT = 0;
let wasWall = false;
const cam = { x: 0, z: 0, yaw: 0, pitch: 0, roll: 0 };
const scene = { cam, layers: [], mirror: null };

function frame(t) {
  requestAnimationFrame(frame);
  if (!renderer) return;
  const dt = last ? Math.min(0.05, (t - last) / 1000) : 0.016;
  last = t;
  if (!world) {
    renderer.draw(null);
    return;
  }
  if (state === 'drive') {
    controls.update(dt);
    world.step(dt, controls);
    streamT -= dt;
    if (streamT <= 0) {
      streamT = 0.15;
      world.stream();
    }
  }
  const c = world.car;

  // body movement: nose dips under braking, the car leans in corners, the road buzzes a little
  const k = 1 - Math.exp(-dt / 0.14);
  camPitch += (Math.max(-9, Math.min(4, c.accel)) * 0.0038 - camPitch) * k;
  camRoll += (c.v * c.yawRate * 0.0055 - camRoll) * k;
  const buzz = Math.min(1, Math.abs(c.v) / 12) * 0.0009;
  cam.x = c.x; cam.z = c.z; cam.yaw = c.yaw;
  cam.pitch = camPitch + Math.sin(t * 0.021) * buzz + Math.sin(t * 0.0057) * buzz;
  cam.roll = camRoll;

  if (!mirrorRect) {
    const r = $('mirror-glass').getBoundingClientRect();
    mirrorRect = { x: r.left, y: r.top, w: r.width, h: r.height };
  }
  scene.layers = world.layers();
  scene.mirror = mirrorRect;
  renderer.draw(scene);

  const rpm = cockpit.update(dt, world, controls);
  sound.update(rpm, controls.gas, state === 'drive');

  // attribution for the panorama on screen
  if (world.A !== shownNode) {
    shownNode = world.A;
    $('copyright').textContent = shownNode.copyright || '';
    const a = $('report');
    if (shownNode.report) { a.href = shownNode.report; a.textContent = 'דיווח על בעיה'; a.hidden = false; }
    else a.hidden = true;
  }

  // road status
  const s = world.status;
  if (s.wall && !wasWall && Math.abs(c.v) > 2 && navigator.vibrate) navigator.vibrate(18);
  wasWall = s.wall;
  $('spinner').classList.toggle('show', s.waiting && state === 'drive');
  if (s.blocked && state === 'drive' && Math.abs(c.v) > 0.3) {
    statusT -= dt;
    if (statusT <= 0) {
      toast('אין המשך לכיוון הזה – סובבו את ההגה לכיוון הכביש', 1800);
      statusT = 2.5;
    }
  } else statusT = Math.max(0, statusT - dt);
}
requestAnimationFrame(frame);

// Debug / testing hooks.
window.__game = { get world() { return world; }, controls, get state() { return state; }, begin };
if (params.has('demo')) begin('demo');
