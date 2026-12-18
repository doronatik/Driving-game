// The driving world: a graph of panoramas (nodes) joined by links, and a car that drives
// freely inside a corridor around those links.

import { CAR, ROAD, VIEW } from './config.js';

const DEG = Math.PI / 180;
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export class World {
  constructor(provider, opts = {}) {
    this.provider = provider;
    this.nodes = new Map(); // id -> node
    this.pending = new Map(); // id -> Promise
    this.failed = new Set();
    this.origin = null;
    this.A = null; // segment start (behind the direction of travel)
    this.B = null; // segment end (ahead)
    this.car = { x: 0, z: 0, yaw: 0, v: 0, gear: 1, steer: 0, accel: 0, yawRate: 0 };
    this.hd = opts.hd !== false;
    this.tiltK = opts.tiltK == null ? 1 : opts.tiltK;
    this.rollK = opts.rollK == null ? 0 : opts.rollK;
    this.status = { blocked: false, waiting: false, wall: false };
    this.odometer = 0;
    this.street = '';
    this._layers = [];
    this._slots = [0, 1].map(() => ({ node: null, alpha: 1, cut: false, n: 0, far: 0, dirs: new Float32Array(12) }));
  }

  // ---- graph -------------------------------------------------------------------------
  _add(m) {
    let n = this.nodes.get(m.id);
    if (n) return n;
    if (!this.origin) this.origin = m.lat != null ? { lat: m.lat, lng: m.lng } : { lat: 0, lng: 0 };
    let x = m.x, z = m.z;
    if (x == null) {
      x = (m.lng - this.origin.lng) * Math.cos(this.origin.lat * DEG) * 111320;
      z = -(m.lat - this.origin.lat) * 110574;
    }
    n = {
      id: m.id, x, z,
      heading: m.heading * DEG,
      // Google: "tilt" is the angle from the panorama's south pole to the horizon, 90 = level
      pitch: (90 - m.tilt) * DEG * this.tiltK,
      roll: m.roll * DEG * this.rollK,
      links: m.links.map((l) => ({ id: l.id, heading: l.heading * DEG, text: l.text })),
      imgW: m.imgW, imgH: m.imgH, tileW: m.tileW, tileH: m.tileH,
      street: m.street, copyright: m.copyright, report: m.report,
      low: null, hi: null, probed: false,
    };
    this.nodes.set(n.id, n);
    return n;
  }

  // Returns the node if its metadata is known; otherwise starts fetching it.
  req(id) {
    const n = this.nodes.get(id);
    if (n) return n;
    if (!this.pending.has(id) && !this.failed.has(id)) {
      const p = this.provider
        .meta(id)
        .then((m) => this._add(m))
        .catch(() => {
          this.failed.add(id);
          return null;
        })
        .finally(() => this.pending.delete(id));
      this.pending.set(id, p);
    }
    return null;
  }

  async reqAsync(id) {
    return this.req(id) || (await this.pending.get(id)) || null;
  }

  bearing(a, b, fallback) {
    const dx = b.x - a.x, dz = b.z - a.z;
    if (dx * dx + dz * dz < 4) return fallback;
    return Math.atan2(dx, -dz);
  }

  // Best link out of `node` for someone travelling in compass direction `dir`.
  pick(node, dir, maxDiff = ROAD.maxTurn) {
    let best = null, bd = 1e9;
    for (const l of node.links) {
      if (this.failed.has(l.id)) continue;
      const n = this.nodes.get(l.id);
      const brg = n ? this.bearing(node, n, l.heading) : l.heading;
      const d = Math.abs(wrap(brg - dir));
      if (d < bd) {
        bd = d;
        best = l;
      }
    }
    if (!best || bd > maxDiff) return null;
    return best;
  }

  // Some panoramas come without links; look for neighbours just ahead and behind instead.
  async _probe(node) {
    if (node.probed || !this.provider.probe || !this.origin) return;
    node.probed = true;
    const pts = [], hs = [];
    for (let k = 0; k < 4; k++) {
      const h = node.heading + (k * Math.PI) / 2;
      const x = node.x + Math.sin(h) * 11, z = node.z - Math.cos(h) * 11;
      pts.push({
        lat: this.origin.lat - z / 110574,
        lng: this.origin.lng + x / (111320 * Math.cos(this.origin.lat * DEG)),
      });
      hs.push(h);
    }
    try {
      const ids = await this.provider.probe(pts);
      ids.forEach((id, k) => {
        if (id && id !== node.id && !node.links.some((l) => l.id === id)) {
          node.links.push({ id, heading: hs[k], text: node.street });
        }
      });
    } catch (e) { /* ignore */ }
  }

  // ---- start -------------------------------------------------------------------------
  async start(lat, lng, headingDeg) {
    const m = await this.provider.findStart(lat, lng);
    const A = this._add(m);
    if (!A.links.length) await this._probe(A);
    const yaw = headingDeg * DEG;
    await this.provider.loadLow(A, () => 0);
    if (!A.low || !A.low.ready) throw new Error('panorama failed to load');
    this.A = A;
    this.B = null;
    const l = this.pick(A, yaw, Math.PI);
    if (l) {
      const B = await this.reqAsync(l.id);
      if (B) {
        await this.provider.loadLow(B, () => 1);
        if (B.low && B.low.ready) this.B = B;
      }
    }
    Object.assign(this.car, { x: A.x, z: A.z, yaw, v: 0, gear: 1, steer: 0, accel: 0, yawRate: 0 });
    this.street = (l && l.text) || A.street || '';
    this.stream();
  }

  // ---- simulation --------------------------------------------------------------------
  // inp = { steer:-1..1, gas:0..1, brake:0..1 }
  step(dt, inp) {
    const c = this.car;
    const st = this.status;
    st.blocked = st.waiting = st.wall = false;

    // longitudinal
    const v0 = c.v;
    const g = c.gear;
    const vmax = g > 0 ? CAR.maxSpeed : CAR.maxReverse;
    let a = 0;
    if (inp.gas > 0) a += g * inp.gas * CAR.accel * Math.max(0, 1 - Math.abs(c.v) / vmax);
    const dec = inp.brake * CAR.brake + CAR.drag + 0.012 * c.v * c.v;
    c.v += a * dt;
    if (c.v > 0) c.v = Math.max(0, c.v - dec * dt);
    else if (c.v < 0) c.v = Math.min(0, c.v + dec * dt);

    // steering (bicycle model, yaw rate capped by tyre grip)
    c.steer = inp.steer;
    // like a real car, the same wheel movement turns the car less the faster it goes
    const lock = CAR.maxSteer / (1 + (c.v * c.v) / 50);
    let yr = (c.v / CAR.wheelbase) * Math.tan(inp.steer * lock);
    const cap = CAR.maxLatAccel / Math.max(Math.abs(c.v), 1.5);
    yr = clamp(yr, -cap, cap);
    c.yaw = wrap(c.yaw + yr * dt);
    c.yawRate = yr;

    // move
    const fx = Math.sin(c.yaw), fz = -Math.cos(c.yaw);
    let nx = c.x + fx * c.v * dt, nz = c.z + fz * c.v * dt;

    // keep the car on the panorama track
    const dir = c.v < -0.01 || (Math.abs(c.v) <= 0.01 && g < 0) ? c.yaw + Math.PI : c.yaw;
    const tx = Math.sin(dir), tz = -Math.cos(dir);
    let A = this.A, B = this.B;
    if (!B) {
      // isolated panorama: nowhere to go
      nx = A.x; nz = A.z;
      c.v *= Math.exp(-6 * dt);
      st.blocked = true;
      this._tryLeave(dir + inp.steer * 0.5);
    } else {
      let ex = B.x - A.x, ez = B.z - A.z;
      let d = Math.hypot(ex, ez) || 1e-3;
      ex /= d; ez /= d;
      if (tx * ex + tz * ez < -0.2) {
        // travelling against the segment: flip it so B is always "ahead"
        this.A = B; this.B = A; A = this.A; B = this.B;
        ex = -ex; ez = -ez;
      }
      const rx = nx - A.x, rz = nz - A.z;
      let s = rx * ex + rz * ez;
      let l = -rx * ez + rz * ex;
      const junction =
        (A.links.length > 2 && s < ROAD.junctionRadius) || (B.links.length > 2 && d - s < ROAD.junctionRadius);
      const W = junction ? ROAD.junctionHalfWidth : ROAD.halfWidth;
      if (Math.abs(l) > W) {
        // brushing the kerb: slide along it and get nudged back towards the road direction
        l = clamp(l, -W, W);
        st.wall = true;
        c.v *= Math.exp(-0.8 * dt);
        const err = wrap(Math.atan2(ex, -ez) - dir);
        // (only for glancing contact - when the car points across the road the driver is turning)
        if (Math.abs(err) < 1.0) c.yaw = wrap(c.yaw + err * Math.min(1, Math.abs(c.v) / 3) * 0.9 * dt);
      }
      if (s < -ROAD.junctionHalfWidth) s = -ROAD.junctionHalfWidth;
      if (s >= d) {
        const link = this.pick(B, dir + inp.steer * 0.55);
        const next = link ? this.req(link.id) : null;
        if (link && next && next !== A && next.low && next.low.ready) {
          this.A = B;
          this.B = next;
          if (link.text) this.street = link.text;
        } else if (link && next === A) {
          // U-turn exactly at the node - handled by the flip above on the next frame
          s = d;
        } else {
          s = Math.min(s, d);
          if (link) {
            st.waiting = true;
            if (next) this.provider.loadLow(next, () => 0);
            c.v *= Math.exp(-5 * dt);
          } else {
            st.blocked = true;
            if (Math.abs(c.v) > 2) c.v *= Math.exp(-4 * dt);
            if (!B.links.length || B.links.length === 1) this._probe(B);
          }
        }
      }
      nx = A.x + ex * s - ez * l;
      nz = A.z + ez * s + ex * l;
    }
    this.odometer += Math.hypot(nx - c.x, nz - c.z);
    c.x = nx; c.z = nz;
    c.accel = dt > 0 ? (c.v - v0) / dt : 0;
  }

  _tryLeave(dir) {
    const A = this.A;
    const l = this.pick(A, dir, Math.PI);
    if (!l) { this._probe(A); return; }
    const n = this.req(l.id);
    if (!n) return;
    this.provider.loadLow(n, () => 0);
    if (n.low && n.low.ready) this.B = n;
  }

  toggleGear() {
    if (Math.abs(this.car.v) > 0.6) return false;
    this.car.gear = -this.car.gear;
    this.car.v = 0;
    return true;
  }

  // ---- streaming: decide which panoramas should be in memory ---------------------------
  stream() {
    const A = this.A, B = this.B, c = this.car, p = this.provider;
    if (!A) return;
    const dir = c.v < -0.01 || (Math.abs(c.v) <= 0.01 && c.gear < 0) ? c.yaw + Math.PI : c.yaw;
    const want = new Map();
    const add = (n, pr) => { if (n && !want.has(n) && !this.failed.has(n.id)) want.set(n, pr); };
    add(A, 0);
    add(B, 0);
    let first = null;
    if (B) {
      for (const l of B.links) this.req(l.id);
      // the road ahead, as far as the speed requires
      let cur = B, d = this.bearing(A, B, dir);
      const hops = 2 + Math.floor(Math.abs(c.v) / 5);
      for (let h = 0; h < hops; h++) {
        // at the next node the driver's actual heading matters; further on, follow the road
        const l = this.pick(cur, h === 0 ? wrap(dir + c.steer * 0.55) : d, 1.2) || (h === 0 ? this.pick(cur, d, 1.2) : null);
        if (!l) break;
        const n = this.req(l.id);
        if (!n) break;
        add(n, 1 + h);
        if (h === 0) first = n;
        for (const l2 of n.links) this.req(l2.id);
        d = this.bearing(cur, n, l.heading);
        cur = n;
      }
      // every exit of an upcoming junction, so turning never has to wait
      if (B.links.length > 2) for (const l of B.links) add(this.nodes.get(l.id), 3);
    }
    for (const l of A.links) this.req(l.id);

    for (const [n, pr] of want) {
      const dist = () => pr + Math.hypot(n.x - this.car.x, n.z - this.car.z) * 0.01;
      p.loadLow(n, dist);
    }
    if (this.hd) {
      p.wantHi(A, c.yaw, () => 20);
      if (B) p.wantHi(B, c.yaw, () => 21);
      if (first && Math.abs(c.v) < 9) p.wantHi(first, c.yaw, () => 22);
    }
    // free what is no longer needed
    for (const n of this.nodes.values()) {
      if (n.hi && n !== A && n !== B && n !== first) p.releaseHi(n);
      if (!this.hd && n.hi) p.releaseHi(n);
      if (n.low && !want.has(n)) {
        const far = Math.hypot(n.x - c.x, n.z - c.z) > 40;
        if (far) p.release(n);
      }
      if (n.low && n.low.failed) {
        // retry a couple of times, then treat the panorama as unreachable
        n.fails = (n.fails || 0) + 1;
        p.release(n);
        if (n.fails >= 3 && n !== A && n !== B) this.failed.add(n.id);
      }
    }
  }

  // ---- what to draw --------------------------------------------------------------------
  layers() {
    const out = this._layers;
    out.length = 0;
    const A = this.A, B = this.B, c = this.car;
    if (!A) return out;
    let far = VIEW.farDist;
    let w = 0;
    if (B) {
      const ex = B.x - A.x, ez = B.z - A.z;
      const d = Math.hypot(ex, ez) || 1e-3;
      const s = ((c.x - A.x) * ex + (c.z - A.z) * ez) / d;
      w = smooth(0.3, 0.7, s / d);
      far = Math.max(far, d * 1.5 + 10);
    }
    out.push(this._layer(0, A, B, 1, false, far));
    if (B && w > 0) out.push(this._layer(1, B, A, w, true, far));
    return out;
  }

  // The road directions that shape a panorama's stand-in geometry: its own links, plus the
  // direction of the segment being driven (so the camera is always inside the "corridor").
  _layer(slot, node, other, alpha, cut, far) {
    const L = this._slots[slot];
    const dirs = L.dirs;
    let n = 0;
    const push = (h) => {
      if (n >= 6) return;
      const sx = Math.sin(h), sz = -Math.cos(h);
      for (let i = 0; i < n; i++) if (dirs[2 * i] * sx + dirs[2 * i + 1] * sz > 0.94) return;
      dirs[2 * n] = sx; dirs[2 * n + 1] = sz;
      n++;
    };
    for (const l of node.links) push(l.heading);
    if (other) push(Math.atan2(other.x - node.x, -(other.z - node.z)));
    L.node = node; L.alpha = alpha; L.cut = cut; L.n = n; L.far = far;
    return L;
  }

  // Nearby known road graph, for the navigation screen.
  nearby(radius, cb) {
    const c = this.car;
    for (const n of this.nodes.values()) {
      if (Math.abs(n.x - c.x) > radius || Math.abs(n.z - c.z) > radius) continue;
      for (const l of n.links) {
        const m = this.nodes.get(l.id);
        if (m) cb(n, m);
        else cb(n, null, l.heading);
      }
    }
  }
}
