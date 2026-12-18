// Everything the driver sees inside the car: steering wheel, gauges, navigation screen.

import { CAR } from './config.js';

const SVG = 'http://www.w3.org/2000/svg';
const $ = (id) => document.getElementById(id);
const COMPASS = ['צפון', 'צפון‑מזרח', 'מזרח', 'דרום‑מזרח', 'דרום', 'דרום‑מערב', 'מערב', 'צפון‑מערב'];

// Needle sweep: -120deg (min) .. +120deg (max), 0 = straight up.
const sweep = (f) => -120 + 240 * Math.max(0, Math.min(1, f));

function buildDial(g, max, major, minorPer, label) {
  const n = max / major;
  for (let i = 0; i <= n * minorPer; i++) {
    const isMajor = i % minorPer === 0;
    const a = (sweep(i / (n * minorPer)) * Math.PI) / 180;
    const s = Math.sin(a), c = -Math.cos(a);
    const r0 = isMajor ? 80 : 86, r1 = 94;
    const ln = document.createElementNS(SVG, 'line');
    ln.setAttribute('x1', s * r0); ln.setAttribute('y1', c * r0);
    ln.setAttribute('x2', s * r1); ln.setAttribute('y2', c * r1);
    ln.setAttribute('stroke', isMajor ? '#e9ecf1' : '#6b727c');
    ln.setAttribute('stroke-width', isMajor ? 2.6 : 1.3);
    g.appendChild(ln);
    if (isMajor) {
      const t = document.createElementNS(SVG, 'text');
      t.setAttribute('x', s * 64); t.setAttribute('y', c * 64 + 6);
      t.setAttribute('class', 'g-num');
      t.textContent = label(i / minorPer);
      g.appendChild(t);
    }
  }
}

export class Cockpit {
  constructor() {
    this.wheel = $('wheel-rot');
    this.speedNeedle = $('speed-needle');
    this.tachNeedle = $('tach-needle');
    this.digi = $('digi-speed');
    this.gearEls = { r: $('gear-r'), d: $('gear-d') };
    this.gearBtn = $('gear-btn');
    this.gearLetter = $('gear-letter');
    this.street = $('nav-street');
    this.compass = $('nav-compass');
    this.odo = $('nav-odo');
    this.map = $('nav-map');
    this.ctx = this.map.getContext('2d');
    buildDial($('speed-ticks'), 120, 20, 4, (i) => String(i * 20));
    buildDial($('tach-ticks'), 7, 1, 4, (i) => String(i));
    this.rpm = 800;
    this._navT = 0;
    this._last = {};
  }

  // Simulated automatic gearbox, only to make the rev counter and the engine note plausible.
  _rpm(v, gas, dt) {
    const kmh = Math.abs(v) * 3.6;
    const span = 22;
    const gear = Math.min(4, Math.floor(kmh / span));
    const target = kmh < 1 ? 800 + gas * 900 : 1100 + ((kmh - gear * span) / span) * 1700 + gas * 500 + gear * 60;
    this.rpm += (target - this.rpm) * (1 - Math.exp(-dt / 0.18));
    return this.rpm;
  }

  update(dt, world, controls) {
    const c = world.car;
    const L = this._last;
    // steering wheel
    const ang = (c.steer * CAR.wheelTurn * 180) / Math.PI;
    if (Math.abs(ang - (L.ang ?? 999)) > 0.05) {
      this.wheel.setAttribute('transform', `rotate(${ang.toFixed(2)})`);
      L.ang = ang;
    }
    // gauges
    const kmh = Math.abs(c.v) * 3.6;
    const rpm = this._rpm(c.v, controls.gas, dt);
    const sa = sweep(kmh / 120), ta = sweep(rpm / 7000);
    if (Math.abs(sa - (L.sa ?? 999)) > 0.1) { this.speedNeedle.setAttribute('transform', `rotate(${sa.toFixed(1)})`); L.sa = sa; }
    if (Math.abs(ta - (L.ta ?? 999)) > 0.1) { this.tachNeedle.setAttribute('transform', `rotate(${ta.toFixed(1)})`); L.ta = ta; }
    const k = Math.round(kmh);
    if (k !== L.k) { this.digi.textContent = k; L.k = k; }
    if (c.gear !== L.gear) {
      L.gear = c.gear;
      this.gearEls.d.classList.toggle('on', c.gear > 0);
      this.gearEls.r.classList.toggle('on', c.gear < 0);
      this.gearLetter.textContent = c.gear > 0 ? 'D' : 'R';
      this.gearBtn.classList.toggle('rev', c.gear < 0);
    }
    // navigation screen (a few times a second is plenty)
    this._navT -= dt;
    if (this._navT <= 0) {
      this._navT = 0.12;
      this._drawNav(world);
      if (world.street !== L.street) { this.street.textContent = world.street || ''; L.street = world.street; }
      const deg = ((c.yaw * 180) / Math.PI + 360) % 360;
      const comp = COMPASS[Math.round(deg / 45) % 8];
      if (comp !== L.comp) { this.compass.textContent = comp; L.comp = comp; }
      const odo = (world.odometer / 1000).toFixed(1);
      if (odo !== L.odo) { this.odo.textContent = odo + ' ק"מ'; L.odo = odo; }
    }
    return rpm;
  }

  _drawNav(world) {
    const cv = this.map, ctx = this.ctx;
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(cv.clientWidth * pr), h = Math.round(cv.clientHeight * pr);
    if (!w || !h) return;
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    const c = world.car;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#101820';
    ctx.fillRect(0, 0, w, h);
    const k = h / 150; // pixels per metre
    const cx = w / 2, cy = h * 0.66;
    ctx.translate(cx, cy);
    ctx.rotate(-c.yaw);
    ctx.scale(k, k);
    ctx.translate(-c.x, -c.z);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const draw = (width, color) => {
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.beginPath();
      world.nearby(190, (a, b, hd) => {
        ctx.moveTo(a.x, a.z);
        if (b) ctx.lineTo(b.x, b.z);
        else ctx.lineTo(a.x + Math.sin(hd) * 9, a.z - Math.cos(hd) * 9);
      });
      ctx.stroke();
    };
    draw(11, '#2b3644');
    draw(7.5, '#59687a');
    // the segment being driven
    if (world.A && world.B) {
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = '#3fb4ff';
      ctx.beginPath();
      ctx.moveTo(world.A.x, world.A.z);
      ctx.lineTo(world.B.x, world.B.z);
      ctx.stroke();
    }
    // car marker (always pointing up)
    ctx.setTransform(1, 0, 0, 1, cx, cy);
    const s = h * 0.055;
    ctx.beginPath();
    ctx.moveTo(0, -s * 1.5);
    ctx.lineTo(s, s);
    ctx.lineTo(0, s * 0.45);
    ctx.lineTo(-s, s);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#0a84d6';
    ctx.lineWidth = s * 0.28;
    ctx.fill();
    ctx.stroke();
    // north pointer
    ctx.setTransform(1, 0, 0, 1, w - h * 0.13, h * 0.36);
    ctx.rotate(-c.yaw);
    const r = h * 0.07;
    ctx.beginPath(); ctx.moveTo(0, -r); ctx.lineTo(r * 0.5, 0); ctx.lineTo(-r * 0.5, 0); ctx.closePath();
    ctx.fillStyle = '#ff5a4a'; ctx.fill();
    ctx.beginPath(); ctx.moveTo(0, r); ctx.lineTo(r * 0.5, 0); ctx.lineTo(-r * 0.5, 0); ctx.closePath();
    ctx.fillStyle = '#c9d2dc'; ctx.fill();
  }
}
