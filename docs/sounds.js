// Move sounds, made on the fly with the Web Audio API (no sound files needed).
// Types: 'move', 'capture', 'check' (a firmer move knock), 'end'.

let ctx = null;
let enabled = true;
try { enabled = localStorage.getItem('sounds') !== 'off'; } catch {}

export const soundsOn = () => enabled;

export function setSoundsOn(on) {
  enabled = on;
  try { localStorage.setItem('sounds', on ? 'on' : 'off'); } catch {}
}

function audio() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

// A short burst of filtered noise: sounds like a piece being put down on wood
function knock(ac, t, { freq = 1800, q = 1.2, length = 0.05, gain = 0.6 } = {}) {
  const frames = Math.ceil(ac.sampleRate * length);
  const buffer = ac.createBuffer(1, frames, ac.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < frames; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / frames, 3);
  const src = ac.createBufferSource();
  src.buffer = buffer;
  const filter = ac.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = freq;
  filter.Q.value = q;
  const g = ac.createGain();
  g.gain.value = gain;
  src.connect(filter).connect(g).connect(ac.destination);
  src.start(t);
}

function tone(ac, t, freq, length, gain = 0.15, type = 'sine') {
  const osc = ac.createOscillator();
  osc.type = type;
  osc.frequency.value = freq;
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(g).connect(ac.destination);
  osc.start(t);
  osc.stop(t + length + 0.02);
}

export function playSound(type) {
  if (!enabled) return;
  const ac = audio();
  if (!ac) return;
  const t = ac.currentTime + 0.005;
  if (type === 'capture') {
    knock(ac, t, { freq: 900, q: 0.9, length: 0.09, gain: 0.9 });
    tone(ac, t, 140, 0.08, 0.12, 'triangle');
  } else if (type === 'check') {
    // just a slightly firmer wooden knock, no beeps
    knock(ac, t, { freq: 1500, length: 0.06, gain: 0.75 });
  } else if (type === 'end') {
    knock(ac, t, { freq: 1200, length: 0.06, gain: 0.5 });
    [523, 659, 784].forEach((f, i) => tone(ac, t + 0.08 + i * 0.09, f, 0.35, 0.07));
  } else {
    knock(ac, t, { freq: 1800, length: 0.05, gain: 0.6 });
  }
}

// Which sound fits a move written in SAN ("Nxe5+", "O-O", "Qh4#")
export function soundForSan(san) {
  if (!san) return 'move';
  if (san.includes('#')) return 'end';
  if (san.includes('x')) return 'capture';   // a capture with check sounds like a capture
  if (san.includes('+')) return 'check';
  return 'move';
}
