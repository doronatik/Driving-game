// A simple synthesised engine note that follows the rev counter.

export class EngineSound {
  constructor() {
    this.ctx = null;
    this.enabled = true;
  }

  // Must be called from a user gesture.
  start() {
    if (this.ctx) {
      this.ctx.resume();
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = (this.ctx = new AC());
    this.o1 = ctx.createOscillator();
    this.o1.type = 'sawtooth';
    this.o2 = ctx.createOscillator();
    this.o2.type = 'square';
    this.filter = ctx.createBiquadFilter();
    this.filter.type = 'lowpass';
    this.filter.Q.value = 1.2;
    this.gain = ctx.createGain();
    this.gain.gain.value = 0;
    const g2 = ctx.createGain();
    g2.gain.value = 0.45;
    this.o1.connect(this.filter);
    this.o2.connect(g2).connect(this.filter);
    this.filter.connect(this.gain).connect(ctx.destination);
    this.o1.start();
    this.o2.start();
  }

  update(rpm, gas, running) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const f = rpm / 60; // crank revolutions per second
    this.o1.frequency.setTargetAtTime(f * 2, t, 0.05);
    this.o2.frequency.setTargetAtTime(f, t, 0.05);
    this.filter.frequency.setTargetAtTime(260 + rpm * 0.16 + gas * 350, t, 0.08);
    const vol = running && this.enabled ? 0.028 + gas * 0.03 + Math.min(0.02, rpm / 150000) : 0;
    this.gain.gain.setTargetAtTime(vol, t, 0.1);
  }

  suspend() {
    if (this.ctx) this.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
  }
}
