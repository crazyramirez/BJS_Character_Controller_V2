/** Animator-made clips as pose vectors (see scripts/capture-motion.mjs). */
import { INDEX, DATA } from './captured-data.mjs';
import { POSE_SIZE, AT } from './human.mjs';
import { fract, clamp, smooth, lerp } from './math.mjs';
import { leap } from './timeline.mjs';

let clips = null;

function unpack() {
  const text = atob(DATA), bytes = Uint8Array.from(text, c => c.charCodeAt(0));
  let at = 0;
  const next = () => { let x = 0, k = 0, b; do { b = bytes[at++]; x |= (b & 127) << k; k += 7; } while (b > 127); return (x >>> 1) ^ -(x & 1); };
  clips = {};
  for (const [name, { dur, loop, speed, n, slots, fixed }] of Object.entries(INDEX)) {
    const frames = Array.from({ length: n }, () => new Float64Array(POSE_SIZE));
    for (const [i, v] of fixed) for (const f of frames) f[i] = v;
    for (const [i, min, step] of slots) { let w = 0; for (const f of frames) { w += next(); f[i] = min + (w + 32500) * step; } }
    clips[name] = { dur, loop, speed, frames };
  }
}

/** → { dur, loop, speed (leg lengths / s), frames, sample(u) → vector } */
export function captured(name) {
  if (!clips) unpack();
  if (!clips[name]) {
    if (name === 'Jump') clips.Jump = wholeJump();
    else if (name.includes('+')) { // one after another
      const parts = name.split('+').map(captured);
      clips[name] = { dur: parts.reduce((s, c) => s + c.dur, 0), loop: false, speed: 0, frames: parts.flatMap((c, i) => c.frames.slice(i ? 1 : 0).map(f => Float64Array.from(f))) };
    }
  }
  const clip = clips[name];
  if (clip && !clip.sample) {
    const n = clip.frames.length - 1, { frames, loop } = clip;
    const frame = i => frames[loop ? ((i % n) + n) % n : clamp(i, 0, n)];
    clip.sample = u => { // Catmull-Rom between the 30 Hz frames
      const x = (loop ? fract(u) : clamp(u, 0, 1)) * n, i = Math.min(Math.floor(x), n - (loop ? 0 : 1)), t = x - i;
      const a = frame(i - 1), b = frame(i), c = frame(i + 1), d = frame(i + 2), out = new Float64Array(POSE_SIZE);
      for (let k = 0; k < POSE_SIZE; k++) out[k] = Math.abs(c[k] - b[k]) > 90 ? (t < 0.5 ? b[k] : c[k]) : b[k] + 0.5 * t * (c[k] - a[k] + t * (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k] + t * (3 * (b[k] - c[k]) + d[k] - a[k])));
      return out;
    };
  }
  return clip;
}

// The library keeps take-off and landing apart and in place, for the game to
// carry the body. A jump of its own needs the crouch and the flight as well.
function wholeJump(fps = 30) {
  const idle = captured('Idle_Loop').sample(0), start = captured('Jump_Start'), land = captured('Jump_Land'), arc = leap(), out = [];
  const crouch = start.sample(0), n = Math.round(arc.dur * fps), hip = AT.hip[0] + 1, feet = [AT.footL[0], AT.footR[0]];
  const low = land.frames.reduce((best, f, i) => (f[hip] < land.frames[best][hip] ? i : best), 0) / (land.frames.length - 1);
  const blend = (a, b, t) => { const v = a.map((x, i) => lerp(x, b[i], t)); for (const arm of ['armL', 'armR']) for (const o of [0, 4, 8]) { const i = AT[arm][0] + o, l = Math.hypot(v[i], v[i + 1], v[i + 2], v[i + 3]) || 1; for (let k = 0; k < 4; k++) v[i + k] /= l; } return v; };
  for (let f = 0; f <= n; f++) {
    const t = arc.dur * f / n, p = arc.phase(t), i = Math.min(4, Math.floor(p)), s = p - i;
    const v = i === 0 ? blend(idle, crouch, smooth(s)) : i === 1 ? start.sample(0.085 * s) : i === 2 ? blend(start.sample(0.085 + 0.62 * s), land.sample(0), smooth((s - 0.6) / 0.4)) : i === 3 ? land.sample(low * s) : blend(land.sample(low + (1 - low) * s), idle, smooth((s - 0.7) / 0.3));
    v[hip] = arc.pelvis(t);
    for (const o of feet) { // tucked up in flight, flat before and after
      const tuck = i === 2 ? Math.sin(Math.PI * s) ** 0.8 : 0, toes = i === 1 ? 34 * smooth((s - 0.55) / 0.45) : i === 2 ? lerp(34, 22, s) : i === 3 ? 22 * (1 - smooth(s / 0.35)) : 0;
      v[o + 1] = arc.flight(t) + Math.max(0, v[o + 1]) * tuck; v[o + 3] = lerp(toes, v[o + 3], tuck);
    }
    out.push(v);
  }
  return { dur: arc.dur, loop: false, speed: 0, frames: out };
}
