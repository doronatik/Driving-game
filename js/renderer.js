// WebGL2 renderer.
//
// Every panorama is projected onto simple stand-in geometry anchored at the spot it was
// photographed from: a flat road surface, upright "street walls" a few metres to each side
// of the directions the road continues in, and a far-away sky. Because the road and the
// house fronts sit on real 3D surfaces, the camera can glide away from the panorama centre
// and things slide past the windows with believable parallax. Two neighbouring panoramas
// are cross-faded while driving from one to the next, which gives continuous motion instead
// of the usual street-view "jumps".

import { VIEW } from './config.js';

const VS = `#version 300 es
precision highp float;
layout(location=0) in vec2 aUV;
uniform mat3 uView;    // world -> camera
uniform vec3 uProj;    // sx, sy, vertical lens shift
uniform vec3 uCenter;  // panorama centre relative to the camera
uniform float uH;      // camera height above the road
uniform vec4 uGeo;     // side-wall distance, far distance, wall height, sky distance
uniform vec2 uDirs[6]; // directions in which the road continues (unit vectors, x/z)
uniform int uN;
out vec3 vP;
const float PI = 3.14159265359;
void main(){
  float th = (aUV.x - 0.5) * 2.0 * PI;
  float el = (0.5 - aUV.y) * PI;
  vec2 hd = vec2(sin(th), -cos(th));
  // horizontal distance to the street "wall" in this direction: close at the sides,
  // far away along every road leaving this panorama
  float rho = uN > 0 ? uGeo.x : 30.0;
  for (int i = 0; i < 6; i++) {
    if (i >= uN) break;
    float c = dot(hd, uDirs[i]);
    if (c > 0.0) rho = max(rho, min(uGeo.x / sqrt(max(1.0 - c * c, 1e-5)), uGeo.y));
  }
  float ce = cos(el), se = sin(el);
  vec3 p;
  float g = (se < 0.0) ? uH * ce / -se : 1e9;  // where this ray meets the road
  if (g < rho) {
    p = vec3(hd.x * g, -uH, hd.y * g);
  } else {
    float y = rho * se / max(ce, 1e-4);
    if (y <= uGeo.z) {
      p = vec3(hd.x * rho, y, hd.y * rho);
    } else {
      // above the roofline the surface leans away towards a distant sky
      float elw = atan(uGeo.z, rho);
      float k = smoothstep(elw, elw + 0.55, el);
      float tw = min(rho / max(ce, 1e-3), uGeo.w);
      p = vec3(hd.x * ce, se, hd.y * ce) * mix(tw, uGeo.w, k);
    }
  }
  vP = p;
  vec3 c = uView * (p + uCenter);
  float w = -c.z;
  const float n = 0.05, f = 4000.0;
  gl_Position = vec4(c.x * uProj.x, c.y * uProj.y + uProj.z * w,
                     (f + n) / (f - n) * w - 2.0 * f * n / (f - n), w);
}`;

const FS = `#version 300 es
precision highp float;
in vec3 vP;
uniform sampler2D uLow;
uniform sampler2D uHi;
uniform mat3 uInv;     // world -> panorama image frame
uniform vec3 uHiBand;  // v0, 1/(v1-v0), enabled
uniform float uAlpha;
uniform float uCut;    // 1 = hide the patch right under the street-view car
out vec4 o;
const float PI = 3.14159265359;
void main(){
  vec3 dw = normalize(vP);
  vec3 d = uInv * dw;
  float u = atan(d.x, -d.z) * (0.5 / PI) + 0.5;
  float v = 0.5 - asin(clamp(d.y, -1.0, 1.0)) / PI;
  vec3 c = textureLod(uLow, vec2(u, v), 0.0).rgb;
  if (uHiBand.z > 0.5) {
    float vb = (v - uHiBand.x) * uHiBand.y;
    if (vb > 0.0 && vb < 1.0) {
      vec4 h = textureLod(uHi, vec2(u, vb), 0.0);
      c = c * (1.0 - h.a) + h.rgb * h.a;
    }
  }
  float a = uAlpha * mix(1.0, smoothstep(-0.82, -0.66, dw.y), uCut);
  o = vec4(c, a);
}`;

export function compile(gl, vsSrc, fsSrc) {
  const mk = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error('Shader: ' + gl.getShaderInfoLog(s));
    }
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error('Program: ' + gl.getProgramInfoLog(p));
  }
  return p;
}

// Rows of the world->local rotation for a frame that looks along compass heading `yaw`,
// pitched up by `pitch` and rolled clockwise by `roll`. Returned column-major for GL.
export function basis(yaw, pitch = 0, roll = 0, out = new Float32Array(9)) {
  const sy = Math.sin(yaw), cy = Math.cos(yaw);
  const sp = Math.sin(pitch), cp = Math.cos(pitch);
  const sr = Math.sin(roll), cr = Math.cos(roll);
  // un-rolled frame
  const rx = cy, ry = 0, rz = sy; // right
  const fx = sy * cp, fy = sp, fz = -cy * cp; // forward
  const ux = -sy * sp, uy = cp, uz = cy * sp; // up
  // roll about the forward axis
  const Rx = cr * rx + sr * ux, Ry = cr * ry + sr * uy, Rz = cr * rz + sr * uz;
  const Ux = -sr * rx + cr * ux, Uy = -sr * ry + cr * uy, Uz = -sr * rz + cr * uz;
  // rows: right, up, back
  out[0] = Rx; out[3] = Ry; out[6] = Rz;
  out[1] = Ux; out[4] = Uy; out[7] = Uz;
  out[2] = -fx; out[5] = -fy; out[8] = -fz;
  return out;
}

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 unavailable');
    this.gl = gl;
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.prog = compile(gl, VS, FS);
    this.u = {};
    for (const n of ['uView', 'uProj', 'uCenter', 'uH', 'uGeo', 'uDirs', 'uN', 'uLow', 'uHi', 'uInv', 'uHiBand', 'uAlpha', 'uCut']) {
      this.u[n] = gl.getUniformLocation(this.prog, n);
    }
    this._buildMesh(192, 96);
    this.view = new Float32Array(9);
    this.inv = new Float32Array(9);
    // 1x1 placeholder so the "hi" sampler always has something bound
    this.blank = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.blank);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    this.pixelRatio = 1;
    this.resize();
  }

  _buildMesh(nu, nv) {
    const gl = this.gl;
    const verts = new Float32Array((nu + 1) * (nv + 1) * 2);
    let k = 0;
    for (let j = 0; j <= nv; j++) {
      // denser rows around the horizon, where the surface bends from road to walls to sky
      const t = j / nv;
      const v = 0.5 + 0.5 * Math.sign(t - 0.5) * Math.pow(Math.abs(2 * t - 1), 1.6);
      for (let i = 0; i <= nu; i++) {
        verts[k++] = i / nu;
        verts[k++] = v;
      }
    }
    const idx = new Uint16Array(nu * nv * 6);
    k = 0;
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const a = j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1;
        idx[k++] = a; idx[k++] = c; idx[k++] = b;
        idx[k++] = b; idx[k++] = c; idx[k++] = d;
      }
    }
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.count = idx.length;
  }

  resize() {
    const c = this.canvas;
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(c.clientWidth * pr));
    const h = Math.max(2, Math.round(c.clientHeight * pr));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    this.pixelRatio = pr;
  }

  // scene = { cam:{x,z,yaw,pitch,roll}, layers:[{node,alpha,cut,dirs,n,far}], mirror:{x,y,w,h}|null }
  // Mirror rectangle is given in CSS pixels relative to the canvas.
  draw(scene) {
    const gl = this.gl;
    const W = this.canvas.width, H = this.canvas.height;
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0.55, 0.68, 0.82, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!scene || !scene.layers.length) return;

    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1i(this.u.uLow, 0);
    gl.uniform1i(this.u.uHi, 1);
    gl.uniform1f(this.u.uH, VIEW.camHeight);

    const cam = scene.cam;
    // main view
    const sx = 1 / Math.tan(VIEW.hfov / 2);
    const sy = (sx * W) / H;
    this._pass(scene.layers, cam, cam.yaw, cam.pitch, cam.roll, sx, sy, 1 - 2 * VIEW.horizon);

    // rear-view mirror: same scene looking backwards, flipped left-right
    const m = scene.mirror;
    if (m && m.w > 4 && m.h > 4) {
      const pr = this.pixelRatio;
      const mx = Math.round(m.x * pr), mw = Math.round(m.w * pr), mh = Math.round(m.h * pr);
      const my = H - Math.round((m.y + m.h) * pr);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(mx, my, mw, mh);
      gl.viewport(mx, my, mw, mh);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const msx = 1 / Math.tan((52 * Math.PI) / 360);
      this._pass(scene.layers, cam, cam.yaw + Math.PI, 0, 0, -msx, (msx * mw) / mh, 0.25);
      gl.disable(gl.SCISSOR_TEST);
    }
    gl.bindVertexArray(null);
  }

  _pass(layers, cam, yaw, pitch, roll, sx, sy, shift) {
    const gl = this.gl;
    gl.uniformMatrix3fv(this.u.uView, false, basis(yaw, pitch, roll, this.view));
    gl.uniform3f(this.u.uProj, sx, sy, shift);
    for (const L of layers) {
      const n = L.node;
      if (!n || !n.low || !n.low.ready || L.alpha <= 0.003) continue;
      gl.uniform3f(this.u.uCenter, n.x - cam.x, 0, n.z - cam.z);
      gl.uniform4f(this.u.uGeo, VIEW.sideDist, L.far || VIEW.farDist, VIEW.wallHeight, VIEW.skyDist);
      gl.uniform1i(this.u.uN, L.n);
      if (L.n > 0) gl.uniform2fv(this.u.uDirs, L.dirs);
      gl.uniformMatrix3fv(this.u.uInv, false, basis(n.heading, n.pitch, n.roll, this.inv));
      gl.uniform1f(this.u.uAlpha, L.alpha);
      gl.uniform1f(this.u.uCut, L.cut ? 1 : 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, n.low.tex);
      gl.activeTexture(gl.TEXTURE1);
      if (n.hi && n.hi.count > 0) {
        gl.bindTexture(gl.TEXTURE_2D, n.hi.tex);
        gl.uniform3f(this.u.uHiBand, n.hi.v0, 1 / (n.hi.v1 - n.hi.v0), 1);
      } else {
        gl.bindTexture(gl.TEXTURE_2D, this.blank);
        gl.uniform3f(this.u.uHiBand, 0, 1, 0);
      }
      gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0);
    }
  }
}
