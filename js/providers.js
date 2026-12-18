// Panorama sources.
//
// GoogleProvider - real Google Street View imagery through the official Map Tiles API
//                  (https://developers.google.com/maps/documentation/tile/streetview).
// DemoProvider   - a small procedurally drawn town, used when no API key is available.
//
// Both expose the same interface to the world:
//   init()                        -> Promise
//   findStart(lat, lng)           -> Promise<meta>
//   meta(id)                      -> Promise<meta>
//   loadLow(node, priority)       -> fills node.low = {tex, ready}
//   wantHi(node, heading, prio)   -> (optional) sharpen the part of the panorama being looked at
//   release(node) / releaseHi(node)
//
// meta = { id, lat, lng | x, z, heading, tilt, roll, links:[{id, heading, text}],
//          imgW, imgH, tileW, tileH, street, copyright, report }   (angles in degrees)

import { compile } from './renderer.js';

const API = 'https://tile.googleapis.com/v1';
const SESSION_KEY = 'tm-drive-session-v1';

export class ApiError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------------------
// Small priority queue with bounded concurrency for tile downloads.
class Queue {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.jobs = [];
  }
  add(prio, wanted, run) {
    return new Promise((resolve, reject) => {
      this.jobs.push({ prio, wanted, run, resolve, reject });
      this._pump();
    });
  }
  _pump() {
    while (this.active < this.max && this.jobs.length) {
      let bi = 0;
      for (let i = 1; i < this.jobs.length; i++) if (this.jobs[i].prio() < this.jobs[bi].prio()) bi = i;
      const job = this.jobs.splice(bi, 1)[0];
      if (!job.wanted()) {
        job.reject(new Error('cancelled'));
        continue;
      }
      this.active++;
      job
        .run()
        .then(job.resolve, job.reject)
        .finally(() => {
          this.active--;
          this._pump();
        });
    }
  }
}

function makeTexture(gl, w, h, format) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

// ---------------------------------------------------------------------------------------
export class GoogleProvider {
  constructor(gl, key, opts = {}) {
    this.gl = gl;
    this.key = key.trim();
    this.name = 'google';
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.queue = new Queue(10);
    this.metaCache = new Map();
    this.session = null;
    this.tiles = 0; // tiles downloaded this run (shown in the menu)
    this.language = opts.language || 'he';
    this.region = opts.region || 'IL';
    this.onError = opts.onError || (() => {});
  }

  async init() {
    try {
      const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
      if (saved && saved.tail === this.key.slice(-8) && saved.expiry * 1000 > Date.now() + 3600e3) {
        this.session = saved.session;
        return;
      }
    } catch (e) { /* ignore */ }
    await this._createSession();
  }

  async _createSession() {
    const r = await fetch(`${API}/createSession?key=${encodeURIComponent(this.key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mapType: 'streetview', language: this.language, region: this.region }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.session) throw toApiError(r.status, j);
    this.session = j.session;
    try {
      localStorage.setItem(
        SESSION_KEY,
        JSON.stringify({ session: j.session, expiry: Number(j.expiry) || 0, tail: this.key.slice(-8) })
      );
    } catch (e) { /* ignore */ }
  }

  _url(path, params = {}) {
    const q = new URLSearchParams({ session: this.session, key: this.key, ...params });
    return `${API}${path}?${q}`;
  }

  async _json(path, params, retry = true) {
    const r = await fetch(this._url(path, params));
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      // an expired / foreign session token: make a new one and try once more
      if (retry && (r.status === 400 || r.status === 401 || r.status === 403) && /session/i.test(JSON.stringify(j))) {
        localStorage.removeItem(SESSION_KEY);
        await this._createSession();
        return this._json(path, params, false);
      }
      throw toApiError(r.status, j);
    }
    return j;
  }

  _norm(j) {
    let street = '';
    const comps = j.addressComponents || j.addressComponent || [];
    for (const c of comps) if ((c.types || []).includes('route')) street = c.longName || c.shortName || '';
    return {
      id: j.panoId,
      lat: j.lat,
      lng: j.lng,
      heading: j.heading || 0,
      tilt: j.tilt == null ? 90 : j.tilt,
      roll: j.roll || 0,
      links: (j.links || []).map((l) => ({ id: l.panoId, heading: l.heading, text: l.text || '' })),
      imgW: j.imageWidth || 13312,
      imgH: j.imageHeight || 6656,
      tileW: j.tileWidth || 512,
      tileH: j.tileHeight || 512,
      street,
      copyright: j.copyright || '© Google',
      report: j.reportProblemLink || '',
    };
  }

  async findStart(lat, lng) {
    const j = await this._json('/streetview/metadata', { lat, lng, radius: 60 });
    const m = this._norm(j);
    this.metaCache.set(m.id, Promise.resolve(m));
    return m;
  }

  meta(id) {
    let p = this.metaCache.get(id);
    if (!p) {
      p = this._json('/streetview/metadata', { panoId: id }).then((j) => this._norm(j));
      this.metaCache.set(id, p);
      p.catch(() => this.metaCache.delete(id));
    }
    return p;
  }

  // Finds panoramas ahead/behind when a panorama comes without navigation links.
  async probe(points) {
    const r = await fetch(this._url('/streetview/panoIds'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ locations: points, radius: 7 }),
    });
    const j = await r.json().catch(() => ({}));
    return j.panoIds || [];
  }

  _dims(node, z) {
    const s = Math.pow(2, 5 - z);
    return [Math.ceil(node.imgW / s), Math.ceil(node.imgH / s)];
  }

  _zLow(node) {
    return Math.max(0, Math.min(5, Math.ceil(5 - Math.log2(node.imgW / 1600))));
  }

  async _fetchTile(node, z, x, y) {
    const url = this._url(`/streetview/tiles/${z}/${x}/${y}`, { panoId: node.id });
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch(url);
        if (!r.ok) throw new ApiError(r.status, 'tile ' + r.status);
        const bmp = await createImageBitmap(await r.blob());
        this.tiles++;
        return bmp;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  }

  // Uploads a tile, cropping it if it sticks out past the panorama edge.
  async _upload(tex, bmp, px, py, texW, texH) {
    const gl = this.gl;
    let src = bmp;
    const cw = Math.min(bmp.width, texW - px), ch = Math.min(bmp.height, texH - py);
    if (cw <= 0 || ch <= 0) return;
    if (cw < bmp.width || ch < bmp.height) src = await createImageBitmap(bmp, 0, 0, cw, ch);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, px, py, gl.RGBA, gl.UNSIGNED_BYTE, src);
    if (src !== bmp && src.close) src.close();
    if (bmp.close) bmp.close();
  }

  loadLow(node, prio = () => 0) {
    if (node.low) {
      node.low.prio = prio;
      return node.low.promise;
    }
    const gl = this.gl;
    const z = this._zLow(node);
    const [w, h] = this._dims(node, z);
    const low = { tex: makeTexture(gl, w, h, gl.RGBA8), ready: false, failed: false, prio };
    node.low = low;
    const nx = Math.ceil(w / node.tileW), ny = Math.ceil(h / node.tileH);
    const jobs = [];
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        jobs.push(
          this.queue
            .add(() => low.prio(), () => node.low === low, () => this._fetchTile(node, z, x, y))
            .then((bmp) => {
              if (node.low !== low) return;
              return this._upload(low.tex, bmp, x * node.tileW, y * node.tileH, w, h);
            })
        );
      }
    }
    low.promise = Promise.all(jobs).then(
      () => {
        if (node.low === low) low.ready = true;
      },
      (e) => {
        if (node.low === low) {
          low.failed = true;
          if (e && e.message !== 'cancelled') this.onError(e);
        }
      }
    );
    return low.promise;
  }

  // Loads sharper tiles for the middle band of the panorama (road, houses, horizon)
  // in the direction the driver is looking.
  wantHi(node, heading, prio = () => 10) {
    if (!node.low || !node.low.ready) return;
    const gl = this.gl;
    const z = this._zLow(node) + 1;
    if (z > 5) return;
    const [w, h] = this._dims(node, z);
    if (w > this.maxTex) return;
    if (!node.hi) {
      const rows = h / node.tileH;
      const r0 = Math.max(0, Math.floor(0.27 * rows));
      const r1 = Math.min(Math.ceil(rows) - 1, Math.floor(0.72 * rows));
      const y0 = r0 * node.tileH, y1 = Math.min(h, (r1 + 1) * node.tileH);
      node.hi = {
        tex: makeTexture(gl, w, y1 - y0, gl.RGBA8),
        v0: y0 / h, v1: y1 / h, r0, r1, y0, w, th: y1 - y0,
        done: new Set(), count: 0,
      };
    }
    const hi = node.hi;
    hi.prio = prio;
    const nx = Math.ceil(w / node.tileW);
    for (let x = 0; x < nx; x++) {
      const u = Math.min(1, ((x + 0.5) * node.tileW) / w);
      const az = node.heading + (u - 0.5) * 2 * Math.PI;
      let d = az - heading;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      if (Math.abs(d) > 1.15) continue; // only what is roughly in front of the driver
      for (let y = hi.r0; y <= hi.r1; y++) {
        const k = x + ',' + y;
        if (hi.done.has(k)) continue;
        hi.done.add(k);
        this.queue
          .add(() => hi.prio() + Math.abs(d), () => node.hi === hi, () => this._fetchTile(node, z, x, y))
          .then((bmp) => {
            if (node.hi !== hi) return;
            return this._upload(hi.tex, bmp, x * node.tileW, y * node.tileH - hi.y0, hi.w, hi.th).then(() => {
              hi.count++;
            });
          })
          .catch(() => {});
      }
    }
  }

  releaseHi(node) {
    if (node.hi) {
      this.gl.deleteTexture(node.hi.tex);
      node.hi = null;
    }
  }

  release(node) {
    this.releaseHi(node);
    if (node.low) {
      this.gl.deleteTexture(node.low.tex);
      node.low = null;
    }
  }
}

function toApiError(status, j) {
  const e = (j && j.error) || {};
  let reason = '';
  for (const d of e.details || []) if (d.reason) reason = d.reason;
  return new ApiError(status, e.message || 'HTTP ' + status, reason || e.status || '');
}

// ---------------------------------------------------------------------------------------
// Demo town: straight streets on a 90 m grid, drawn by a fragment shader straight into an
// equirectangular texture - so it goes through exactly the same projection as real imagery.

const DEMO_VS = `#version 300 es
void main(){
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const DEMO_FS = `#version 300 es
precision highp float;
uniform vec2 uPos;     // panorama position (x east, z south)
uniform float uHead;   // compass heading of the image centre
uniform vec2 uSize;
out vec4 o;
const float PI = 3.14159265359;
const float B = 90.0;   // block size
const float C = 45.0;   // house lot size
const float CAMH = 2.5;
const vec3 SUN = vec3(0.4472, 0.5466, -0.7087);

float hash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++) { s += a * vnoise(p); p *= 2.03; a *= 0.5; } return s; }

vec3 skyCol(vec3 d){
  float h = clamp(d.y, 0.0, 1.0);
  vec3 c = mix(vec3(0.80, 0.87, 0.95), vec3(0.24, 0.48, 0.85), pow(h, 0.55));
  float s = max(dot(d, SUN), 0.0);
  c += vec3(1.0, 0.9, 0.7) * (pow(s, 350.0) * 2.0 + pow(s, 12.0) * 0.18);
  if (d.y > 0.02) {
    vec2 q = d.xz / (d.y + 0.12) * 1.4;
    float cl = smoothstep(0.50, 0.78, fbm(q + vec2(3.1, 1.7)));
    c = mix(c, vec3(1.0), cl * 0.85 * smoothstep(0.02, 0.2, d.y));
  }
  return c;
}

vec3 groundCol(vec2 p){
  vec2 q = abs(mod(p + B * 0.5, B) - B * 0.5); // q.x: distance to nearest N-S street axis, q.y: to nearest E-W one
  float dr = min(q.x, q.y);
  float n = fbm(p * 1.7);
  if (dr < 3.6) {
    vec3 col = vec3(0.235, 0.235, 0.25) * (0.80 + 0.40 * n);
    col *= 0.94 + 0.06 * vnoise(p * 9.0);
    float along = (q.x < q.y) ? q.y : q.x;   // distance from the junction centre along the street
    float across = dr;
    float w = 0.0;
    if (along > 10.0) {
      float pos = (q.x < q.y) ? p.y : p.x;
      if (across < 0.08 && mod(pos, 9.0) < 3.5) w = 1.0;       // centre dashes
    } else if (along > 5.2 && along < 8.2) {
      if (fract(across / 1.0 + 0.25) < 0.5 && across < 3.3) w = 1.0;  // zebra crossing
    }
    return mix(col, vec3(0.86, 0.86, 0.84) * (0.85 + 0.2 * n), w);
  }
  if (dr < 3.9) {
    return vec3(0.80, 0.80, 0.80) * (0.9 + 0.15 * n);
  }
  if (dr < 6.2) {
    vec2 g = abs(fract(p / 0.6) - 0.5);
    float grout = smoothstep(0.46, 0.5, max(g.x, g.y));
    return mix(vec3(0.66, 0.61, 0.56), vec3(0.45, 0.42, 0.40), grout) * (0.85 + 0.3 * n);
  }
  vec3 grass = mix(vec3(0.20, 0.36, 0.12), vec3(0.36, 0.48, 0.18), fbm(p * 0.35));
  return grass * (0.8 + 0.4 * vnoise(p * 6.0));
}

void main(){
  vec2 uv = gl_FragCoord.xy / uSize;
  float th = uHead + (uv.x - 0.5) * 2.0 * PI;
  float el = (0.5 - uv.y) * PI;
  vec3 rd = vec3(sin(th) * cos(el), sin(el), -cos(th) * cos(el)) + 1e-5;
  vec3 ro = vec3(uPos.x, CAMH, uPos.y);

  float tBest = 1e9;
  vec3 col = skyCol(normalize(rd));
  if (rd.y < 0.0) { tBest = ro.y / -rd.y; vec3 h = ro + rd * tBest; col = groundCol(h.xz); }

  // walk the house lots the ray passes over
  vec2 cell = floor(ro.xz / C);
  vec2 stp = sign(rd.xz);
  vec2 tDelta = abs(C / rd.xz);
  vec2 tMax = ((cell + max(stp, 0.0)) * C - ro.xz) / rd.xz;
  vec3 inv = 1.0 / rd;
  for (int i = 0; i < 18; i++) {
    float h1 = hash(cell), h2 = hash(cell + 7.7), h3 = hash(cell + 19.3);
    vec2 hs = vec2(9.0 + 6.0 * h1, 9.0 + 6.0 * h2);
    float ht = 5.5 + 6.5 * h3;
    vec2 cc = (cell + 0.5) * C;
    vec3 t0 = (vec3(cc.x - hs.x, 0.0, cc.y - hs.y) - ro) * inv;
    vec3 t1 = (vec3(cc.x + hs.x, ht, cc.y + hs.y) - ro) * inv;
    vec3 tn = min(t0, t1), tf = max(t0, t1);
    float tN = max(max(tn.x, tn.y), tn.z), tF = min(min(tf.x, tf.y), tf.z);
    if (tN < tF && tN > 0.0 && tN < tBest) {
      tBest = tN;
      vec3 hp = ro + rd * tN;
      vec3 nrm; float a;
      if (tn.x > tn.y && tn.x > tn.z) { nrm = vec3(-stp.x, 0.0, 0.0); a = hp.z - cc.y; }
      else if (tn.z > tn.y) { nrm = vec3(0.0, 0.0, -stp.y); a = hp.x - cc.x; }
      else { nrm = vec3(0.0, 1.0, 0.0); a = 0.0; }
      vec3 wall = mix(vec3(0.93, 0.90, 0.83), vec3(0.84, 0.70, 0.55), h1);
      wall = mix(wall, vec3(0.78, 0.80, 0.82), step(0.7, h2));
      wall *= 0.92 + 0.12 * vnoise(vec2(a, hp.y) * 1.5);
      float lit = 0.50 + 0.55 * max(dot(nrm, SUN), 0.0);
      vec3 c = wall * lit;
      if (nrm.y < 0.5) {
        float fx = abs(fract(a / 3.4) - 0.5), fy = fract(hp.y / 3.0);
        if (fx < 0.24 && fy > 0.32 && fy < 0.74 && hp.y < ht - 0.9) {
          vec3 refl = skyCol(normalize(reflect(rd, nrm) * vec3(1.0, -1.0, 1.0)));
          c = mix(vec3(0.10, 0.14, 0.20), refl, 0.35);
          if (fx > 0.215 || fy < 0.345 || fy > 0.715) c = vec3(0.92) * lit;
        }
        if (hp.y > ht - 0.75) c = vec3(0.62, 0.25, 0.17) * lit * (0.85 + 0.3 * step(0.5, fract(a / 0.45)));
        if (hp.y < 0.35) c *= 0.7;
      } else c = vec3(0.62, 0.25, 0.17);
      col = c;
      break;
    }
    if (tMax.x < tMax.y) { cell.x += stp.x; tMax.x += tDelta.x; } else { cell.y += stp.y; tMax.y += tDelta.y; }
  }
  float fog = 1.0 - exp(-min(tBest, 3000.0) / 520.0);
  col = mix(col, vec3(0.80, 0.87, 0.95), fog * step(tBest, 1e8));
  o = vec4(pow(col, vec3(0.95)), 1.0);
}`;

const DEMO_STEP = 10; // metres between demo panoramas
const DEMO_BLOCK = 9; // steps per block

const DEMO_STREETS_NS = ['הלשם', 'הדקל', 'האלון', 'הרימון', 'התמר', 'הזית', 'הגפן'];
const DEMO_STREETS_EW = ['השקד', 'הברוש', 'הנרקיס', 'הכלנית', 'החצב', 'הארז', 'התאנה'];

export class DemoProvider {
  constructor(gl) {
    this.gl = gl;
    this.name = 'demo';
    this.tiles = 0;
    this.prog = compile(gl, DEMO_VS, DEMO_FS);
    this.uPos = gl.getUniformLocation(this.prog, 'uPos');
    this.uHead = gl.getUniformLocation(this.prog, 'uHead');
    this.uSize = gl.getUniformLocation(this.prog, 'uSize');
    this.fbo = gl.createFramebuffer();
    this.vao = gl.createVertexArray();
    this.W = 2048;
    this.H = 1024;
  }

  async init() {}

  _exists(i, j) {
    const m = (a) => ((a % DEMO_BLOCK) + DEMO_BLOCK) % DEMO_BLOCK;
    return m(i) === 0 || m(j) === 0;
  }

  _meta(i, j) {
    const m = (a) => ((a % DEMO_BLOCK) + DEMO_BLOCK) % DEMO_BLOCK;
    const name = (arr, k) => arr[(((k % arr.length) + arr.length) % arr.length)];
    const ns = m(i) === 0, ew = m(j) === 0;
    const nsName = name(DEMO_STREETS_NS, Math.round(i / DEMO_BLOCK));
    const ewName = name(DEMO_STREETS_EW, Math.round(j / DEMO_BLOCK));
    const links = [];
    // j grows to the north
    if (this._exists(i, j + 1) && ns) links.push({ id: `d_${i}_${j + 1}`, heading: 0, text: nsName });
    if (this._exists(i, j - 1) && ns) links.push({ id: `d_${i}_${j - 1}`, heading: 180, text: nsName });
    if (this._exists(i + 1, j) && ew) links.push({ id: `d_${i + 1}_${j}`, heading: 90, text: ewName });
    if (this._exists(i - 1, j) && ew) links.push({ id: `d_${i - 1}_${j}`, heading: 270, text: ewName });
    // like the real thing, each panorama has its own arbitrary image heading
    const r = Math.abs(Math.sin(i * 12.9898 + j * 78.233) * 43758.5453) % 1;
    return {
      id: `d_${i}_${j}`,
      x: i * DEMO_STEP,
      z: -j * DEMO_STEP,
      heading: (ns ? 0 : 90) + (r < 0.5 ? 0 : 180) + (r - 0.5) * 8,
      tilt: 90,
      roll: 0,
      links,
      imgW: this.W, imgH: this.H, tileW: 512, tileH: 512,
      street: ns ? nsName : ewName,
      copyright: 'מצב הדגמה – נוף מצויר',
      report: '',
    };
  }

  async findStart() {
    return this._meta(0, 2);
  }

  async meta(id) {
    const [, i, j] = id.split('_');
    return this._meta(Number(i), Number(j));
  }

  loadLow(node) {
    if (node.low) return node.low.promise;
    const gl = this.gl;
    const tex = makeTexture(gl, this.W, this.H, gl.RGBA8);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, this.W, this.H);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(this.prog);
    gl.uniform2f(this.uPos, node.x, node.z);
    gl.uniform1f(this.uHead, node.heading);
    gl.uniform2f(this.uSize, this.W, this.H);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    node.low = { tex, ready: true, failed: false, promise: Promise.resolve() };
    return node.low.promise;
  }

  wantHi() {}
  releaseHi() {}

  release(node) {
    if (node.low) {
      this.gl.deleteTexture(node.low.tex);
      node.low = null;
    }
  }
}
