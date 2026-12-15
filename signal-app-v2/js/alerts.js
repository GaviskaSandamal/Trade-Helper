class AlertManagerV2 {
  constructor() {
    this.soundEnabled = localStorage.getItem("hlv2_sound") !== "false";
    this.ctx = null;
  }

  _getCtx() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) this.ctx = new AudioCtx();
    }
    if (this.ctx && this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  setSoundEnabled(val) {
    this.soundEnabled = Boolean(val);
    localStorage.setItem("hlv2_sound", String(this.soundEnabled));
  }

  playTone(type = "BUY") {
    if (!this.soundEnabled) return;
    const ctx = this._getCtx();
    if (!ctx) return;

    const patterns = {
      BUY: [{ f: 523.25, t: 0, d: 0.12 }, { f: 659.25, t: 0.13, d: 0.12 }, { f: 783.99, t: 0.26, d: 0.26 }],
      SELL: [{ f: 783.99, t: 0, d: 0.12 }, { f: 622.25, t: 0.13, d: 0.12 }, { f: 466.16, t: 0.26, d: 0.26 }],
      TP1: [{ f: 659.25, t: 0, d: 0.12 }, { f: 987.77, t: 0.14, d: 0.22 }],
      SL_ADJ: [{ f: 587.33, t: 0, d: 0.11 }, { f: 880.0, t: 0.13, d: 0.16 }],
      CLOSE: [{ f: 440.0, t: 0, d: 0.16 }, { f: 440.0, t: 0.20, d: 0.16 }],
    };

    const notes = patterns[type] || patterns.BUY;
    const now = ctx.currentTime;
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type === "SELL" ? "triangle" : "sine";
      osc.frequency.setValueAtTime(n.f, now + n.t);
      gain.gain.setValueAtTime(0.001, now + n.t);
      gain.gain.exponentialRampToValueAtTime(0.22, now + n.t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + n.t + n.d);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.t);
      osc.stop(now + n.t + n.d + 0.02);
    }
  }

  async requestPermission() {
    if (!("Notification" in window)) return "unsupported";
    if (Notification.permission === "granted") return "granted";
    return await Notification.requestPermission();
  }

  notify(title, body, type = "BUY") {
    this.playTone(type);
    if ("Notification" in window && Notification.permission === "granted") {
      try {
        new Notification(title, { body, icon: "./icon.svg", badge: "./icon.svg", requireInteraction: type === "BUY" || type === "SELL" });
      } catch (_) {}
    }
  }
}

export const alerts = new AlertManagerV2();
