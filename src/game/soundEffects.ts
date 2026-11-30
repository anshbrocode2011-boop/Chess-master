/**
 * Synthesized Web Audio API sound effects for ChessMaster:
 * - Soft wooden click on normal piece move
 * - Deeper weighted thud on piece capture
 * - Warm resonant bell chime when a game ends
 *
 * Uses pure Web Audio synthesis (zero audio file downloads, zero latency,
 * compatible with Chrome 66+ / Safari / Android WebView).
 */

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as Window & { webkitAudioContext?: AudioContextCtor };
  return window.AudioContext || w.webkitAudioContext || null;
}

class SoundEngine {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private enabled = true;

  setEnabled(on: boolean): void {
    this.enabled = on;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Call from a user gesture (pointerdown / keydown) so mobile browsers
   * unlock AudioContext before AI/online/timeout sounds play.
   */
  unlock(): void {
    const ctx = this.ensureContext();
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      this.ctx = new Ctor();
      return this.ctx;
    } catch {
      return null;
    }
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer | null {
    if (this.noiseBuffer && this.noiseBuffer.sampleRate === ctx.sampleRate) {
      return this.noiseBuffer;
    }
    try {
      const length = Math.floor(ctx.sampleRate * 0.12);
      const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.noiseBuffer = buffer;
      return buffer;
    } catch {
      return null;
    }
  }

  private withReadyContext(fn: (ctx: AudioContext, now: number) => void): void {
    if (!this.enabled) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const run = () => {
      try {
        fn(ctx, ctx.currentTime);
      } catch {
        // Ignore audio scheduling errors on restricted devices
      }
    };

    if (ctx.state === 'suspended') {
      ctx
        .resume()
        .then(run)
        .catch(() => {});
    } else {
      run();
    }
  }

  /**
   * Soft wooden click for regular piece moves.
   */
  playMoveClick(): void {
    this.withReadyContext((ctx, now) => {
      // Short filtered wood-tap transient
      const noiseBuf = this.getNoiseBuffer(ctx);
      if (noiseBuf) {
        const noise = ctx.createBufferSource();
        noise.buffer = noiseBuf;

        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(1750, now);
        filter.Q.setValueAtTime(1.5, now);

        const nGain = ctx.createGain();
        nGain.gain.setValueAtTime(0.001, now);
        nGain.gain.linearRampToValueAtTime(0.16, now + 0.003);
        nGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.032);

        noise.connect(filter);
        filter.connect(nGain);
        nGain.connect(ctx.destination);

        noise.start(now);
        noise.stop(now + 0.04);
      }

      // Soft warm wood body resonance
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(340, now);
      osc.frequency.exponentialRampToValueAtTime(145, now + 0.032);

      const oGain = ctx.createGain();
      oGain.gain.setValueAtTime(0.001, now);
      oGain.gain.linearRampToValueAtTime(0.14, now + 0.003);
      oGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.038);

      osc.connect(oGain);
      oGain.connect(ctx.destination);

      osc.start(now);
      osc.stop(now + 0.045);
    });
  }

  /**
   * Deeper, weightier thud for captures.
   */
  playCaptureThud(): void {
    this.withReadyContext((ctx, now) => {
      // Heavy low-end wooden thump
      const sub = ctx.createOscillator();
      sub.type = 'sine';
      sub.frequency.setValueAtTime(165, now);
      sub.frequency.exponentialRampToValueAtTime(48, now + 0.095);

      const subGain = ctx.createGain();
      subGain.gain.setValueAtTime(0.001, now);
      subGain.gain.linearRampToValueAtTime(0.36, now + 0.005);
      subGain.gain.exponentialRampToValueAtTime(0.001, now + 0.115);

      sub.connect(subGain);
      subGain.connect(ctx.destination);
      sub.start(now);
      sub.stop(now + 0.125);

      // Muted board impact noise burst
      const noiseBuf = this.getNoiseBuffer(ctx);
      if (noiseBuf) {
        const noise = ctx.createBufferSource();
        noise.buffer = noiseBuf;

        const lowpass = ctx.createBiquadFilter();
        lowpass.type = 'lowpass';
        lowpass.frequency.setValueAtTime(720, now);
        lowpass.Q.setValueAtTime(0.9, now);

        const nGain = ctx.createGain();
        nGain.gain.setValueAtTime(0.001, now);
        nGain.gain.linearRampToValueAtTime(0.28, now + 0.004);
        nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.065);

        noise.connect(lowpass);
        lowpass.connect(nGain);
        nGain.connect(ctx.destination);
        noise.start(now);
        noise.stop(now + 0.075);
      }

      // Subtle piece-knock overtone
      const knock = ctx.createOscillator();
      knock.type = 'triangle';
      knock.frequency.setValueAtTime(260, now + 0.012);
      knock.frequency.exponentialRampToValueAtTime(95, now + 0.065);

      const kGain = ctx.createGain();
      kGain.gain.setValueAtTime(0.0001, now);
      kGain.gain.setValueAtTime(0.001, now + 0.012);
      kGain.gain.linearRampToValueAtTime(0.15, now + 0.016);
      kGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.072);

      knock.connect(kGain);
      kGain.connect(ctx.destination);
      knock.start(now + 0.012);
      knock.stop(now + 0.08);
    });
  }

  /**
   * Clear, warm resonant bell chime when a game ends.
   */
  playGameEndBell(delaySec = 0): void {
    this.withReadyContext((ctx, baseNow) => {
      const start = baseNow + Math.max(0, delaySec);

      // Harmonic + subtle bell inharmonic partials (E5 fundamental)
      const partials: { freq: number; gain: number; decay: number }[] = [
        { freq: 659.25, gain: 0.22, decay: 1.25 },  // E5 fundamental
        { freq: 1318.5, gain: 0.11, decay: 0.85 },  // E6 octave shimmer
        { freq: 1819.5, gain: 0.055, decay: 0.42 }, // ~2.76x bell partial
        { freq: 987.77, gain: 0.08, decay: 0.95 },  // B5 warm fifth
      ];

      for (const p of partials) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(p.freq, start);

        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, start);
        g.gain.linearRampToValueAtTime(p.gain, start + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0006, start + p.decay);

        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + p.decay + 0.05);
      }
    });
  }
}

export const soundFX = new SoundEngine();
