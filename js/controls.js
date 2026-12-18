// Player input: phone tilt (the phone is the steering wheel), on-screen pedals,
// dragging the wheel with a finger, and keyboard for desktop testing.

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export class Controls {
  constructor(els, settings) {
    this.settings = settings;
    this.steer = 0;
    this.gas = 0;
    this.brake = 0;
    this.tiltActive = false; // true once real sensor data has arrived
    this.tiltDeg = 0;
    this._tiltTarget = 0;
    this._keys = new Set();
    this._keySteer = 0;
    this._gasHeld = false;
    this._brakeHeld = false;
    this._drag = null;
    this._dragSteer = 0;
    this.onGear = () => {};
    this._onOrient = this._onOrient.bind(this);

    this._bindPedal(els.gas, (v) => (this._gasHeld = v));
    this._bindPedal(els.brake, (v) => (this._brakeHeld = v));
    this._bindWheel(els.wheel);
    window.addEventListener('keydown', (e) => {
      if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
      if (e.code === 'KeyR' && !e.repeat) this.onGear();
      this._keys.add(e.code);
      if (/^Arrow|Space/.test(e.code)) e.preventDefault();
    });
    window.addEventListener('keyup', (e) => this._keys.delete(e.code));
    window.addEventListener('blur', () => this._keys.clear());
  }

  // Must be called from a tap: iOS only grants motion-sensor access on a user gesture.
  async enableTilt() {
    const DOE = window.DeviceOrientationEvent;
    if (!DOE) return 'unsupported';
    let res = 'ok';
    if (typeof DOE.requestPermission === 'function') {
      try {
        if ((await DOE.requestPermission()) !== 'granted') res = 'denied';
      } catch (e) {
        res = 'denied';
      }
    }
    // listen in any case: if the sensor is really blocked no events arrive and nothing happens
    window.removeEventListener('deviceorientation', this._onOrient);
    window.addEventListener('deviceorientation', this._onOrient);
    return res;
  }

  _onOrient(e) {
    if (e.beta == null || e.gamma == null) return;
    const b = (e.beta * Math.PI) / 180, g = (e.gamma * Math.PI) / 180;
    // "up" (opposite of gravity) expressed in the phone's own axes
    const ux = -Math.cos(b) * Math.sin(g), uy = Math.sin(b);
    // rotate into the axes of the screen as it is currently displayed
    let ang = 0;
    if (screen.orientation && typeof screen.orientation.angle === 'number') ang = screen.orientation.angle;
    else if (typeof window.orientation === 'number') ang = window.orientation;
    const a = (ang * Math.PI) / 180;
    const sx = ux * Math.cos(a) - uy * Math.sin(a); // along screen-right
    const sy = ux * Math.sin(a) + uy * Math.cos(a); // along screen-up
    if (Math.hypot(sx, sy) < 0.3) return; // phone lying flat: direction is meaningless
    // turning the phone clockwise (like a wheel) makes "up" lean to the screen's left
    this.tiltDeg = (Math.atan2(-sx, sy) * 180) / Math.PI;
    this.tiltActive = true;
  }

  _bindPedal(el, set) {
    if (!el) return;
    const down = (e) => {
      e.preventDefault();
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      el.classList.add('pressed');
      set(true);
    };
    const up = () => {
      el.classList.remove('pressed');
      set(false);
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  _bindWheel(el) {
    if (!el) return;
    const angleOf = (e) => {
      const r = el.getBoundingClientRect();
      return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
    };
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      this._drag = { id: e.pointerId, last: angleOf(e), acc: this._dragSteer * 1.9 };
    });
    el.addEventListener('pointermove', (e) => {
      const d = this._drag;
      if (!d || d.id !== e.pointerId) return;
      const a = angleOf(e);
      let da = a - d.last;
      da = Math.atan2(Math.sin(da), Math.cos(da));
      d.last = a;
      d.acc = clamp(d.acc + da, -1.9, 1.9);
      this._dragSteer = d.acc / 1.9;
    });
    const end = (e) => {
      if (this._drag && this._drag.id === e.pointerId) this._drag = null;
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  update(dt) {
    const k = this._keys;
    // keyboard
    const kl = k.has('ArrowLeft') || k.has('KeyA'), kr = k.has('ArrowRight') || k.has('KeyD');
    const kt = (kr ? 1 : 0) - (kl ? 1 : 0);
    const rate = kt === 0 ? 3.2 : 1.7;
    this._keySteer += clamp(kt - this._keySteer, -rate * dt, rate * dt);
    const kgas = k.has('ArrowUp') || k.has('KeyW');
    const kbrake = k.has('ArrowDown') || k.has('KeyS') || k.has('Space');

    // steering source: finger on the wheel > phone tilt > keyboard
    let target;
    if (this._drag) {
      target = this._dragSteer;
    } else {
      // the wheel springs back to centre when released
      this._dragSteer += clamp(-this._dragSteer, -3 * dt, 3 * dt);
      if (Math.abs(this._dragSteer) > 0.01) target = this._dragSteer;
      else if (this.tiltActive && this.settings.tilt !== false) {
        const full = 42 / (this.settings.sensitivity || 1); // phone rotation for full lock, degrees
        let x = this.tiltDeg;
        const dead = 1.2;
        x = Math.abs(x) < dead ? 0 : (x - Math.sign(x) * dead) / (full - dead);
        x = clamp(x, -1, 1);
        if (this.settings.invert) x = -x;
        target = Math.sign(x) * Math.pow(Math.abs(x), 1.2);
        if (Math.abs(this._keySteer) > 0.02) target = this._keySteer;
      } else target = this._keySteer;
    }
    this.steer += (target - this.steer) * (1 - Math.exp(-dt / 0.07));

    const gT = this._gasHeld || kgas ? 1 : 0;
    const bT = this._brakeHeld || kbrake ? 1 : 0;
    this.gas += clamp(gT - this.gas, -6 * dt, 3.5 * dt);
    this.brake += clamp(bT - this.brake, -8 * dt, 5 * dt);
  }
}
