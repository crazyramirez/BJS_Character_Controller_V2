/** Key poses → smooth curves. Vectors are plain numbers plus marked quaternions. */
import { clamp, fract, lerp, qinv, qmul, smooth } from './math.mjs';

/**
 * Poses say how an upper arm, a forearm and a hand are turned in the chest.
 * On the way from one pose to another each has to turn on the bone it hangs
 * from, or a wrist spins round once instead of rolling over a little.
 * `quats.arms`: where each arm starts in the vector.
 */
export function jointed(v, quats) {
  for (const o of quats.arms || []) {
    const get = k => [v[o + k], v[o + k + 1], v[o + k + 2], v[o + k + 3]], U = get(0), F = get(4), H = get(8);
    [qmul(qinv(U), F), qmul(qinv(F), H)].forEach((q, i) => { const s = q[3] < 0 ? -1 : 1; for (let k = 0; k < 4; k++) v[o + 4 + 4 * i + k] = s * q[k]; });
  }
  return v;
}
/** The way back. */
export function placed(v, quats) {
  for (const o of quats.arms || []) {
    const get = k => [v[o + k], v[o + k + 1], v[o + k + 2], v[o + k + 3]], F = qmul(get(0), get(4)), H = qmul(F, get(8));
    for (let k = 0; k < 4; k++) { v[o + 4 + k] = F[k]; v[o + 8 + k] = H[k]; }
  }
  return v;
}
const hangs = (o, quats) => (quats.arms || []).some(a => o === a + 4 || o === a + 8);

/**
 * keys: [[time 0…1, vector], …] sorted by time. Monotone cubic interpolation:
 * holds stay still, extremes do not overshoot. Loops join with equal slopes.
 */
export function curve(keys, { loop = false, quats = [] } = {}) {
  const list = keys.map(([t, v]) => [t, jointed(Float64Array.from(v), quats)]);
  if (loop && list[list.length - 1][0] < 1) list.push([1, Float64Array.from(list[0][1])]);
  const n = list.length, size = list[0][1].length;
  for (let i = 1; i < n; i++) for (const o of quats) if (!hangs(o, quats)) { // shortest way round
    const a = list[i - 1][1], b = list[i][1];
    if (a[o] * b[o] + a[o + 1] * b[o + 1] + a[o + 2] * b[o + 2] + a[o + 3] * b[o + 3] < 0) for (let k = 0; k < 4; k++) b[o + k] *= -1;
  }
  if (n === 1) return () => placed(Float64Array.from(list[0][1]), quats);
  const slope = Array.from({ length: n - 1 }, (_, i) => { const h = Math.max(list[i + 1][0] - list[i][0], 1e-6); return Float64Array.from(list[i][1], (x, k) => (list[i + 1][1][k] - x) / h); });
  const tangent = list.map((_, i) => new Float64Array(size));
  for (let k = 0; k < size; k++) for (let i = 0; i < n; i++) {
    const a = i > 0 ? slope[i - 1][k] : loop ? slope[n - 2][k] : 0, b = i < n - 1 ? slope[i][k] : loop ? slope[0][k] : 0;
    tangent[i][k] = a * b <= 0 ? 0 : 2 * a * b / (a + b); // harmonic mean: no overshoot
  }
  return u => {
    const x = loop ? fract(u) : clamp(u, 0, 1);
    let i = 0;
    while (i < n - 2 && x > list[i + 1][0]) i++;
    const h = Math.max(list[i + 1][0] - list[i][0], 1e-6), t = clamp((x - list[i][0]) / h, 0, 1), t2 = t * t, t3 = t2 * t;
    const a = list[i][1], b = list[i + 1][1], ma = tangent[i], mb = tangent[i + 1], out = new Float64Array(size);
    for (let k = 0; k < size; k++) out[k] = (2 * t3 - 3 * t2 + 1) * a[k] + (t3 - 2 * t2 + t) * h * ma[k] + (-2 * t3 + 3 * t2) * b[k] + (t3 - t2) * h * mb[k];
    return placed(renormalize(out, quats), quats);
  };
}

export function renormalize(v, quats) {
  for (const o of quats) { const l = Math.hypot(v[o], v[o + 1], v[o + 2], v[o + 3]) || 1; for (let k = 0; k < 4; k++) v[o + k] /= l; }
  return v;
}

/** Drop keys a straight line already explains (rotations: chord error). */
export function reduceTrack(times, values, width, tolerance) {
  const n = times.length, keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = 0, at = -1;
    for (let i = a + 1; i < b; i++) {
      const t = (times[i] - times[a]) / (times[b] - times[a]);
      let e = 0;
      for (let k = 0; k < width; k++) e = Math.max(e, Math.abs(lerp(values[a * width + k], values[b * width + k], t) - values[i * width + k]));
      if (e > worst) { worst = e; at = i; }
    }
    if (worst > tolerance) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  const index = [];
  for (let i = 0; i < n; i++) if (keep[i]) index.push(i);
  if (index.length === 2 && Array.from({ length: width }, (_, k) => Math.abs(values[k] - values[(n - 1) * width + k])).every(e => e <= tolerance * 0.1)) index.pop();
  return { times: Float32Array.from(index, i => times[i]), values: Float32Array.from(index.flatMap(i => Array.from(values.subarray(i * width, i * width + width)))) };
}

export const GRAVITY = 10.9; // leg lengths / s²: a leg of 0.9 m

/**
 * The height of the pelvis through a jump, as physics has it: a crouch, a push
 * that ends at take-off speed, free fall, and legs that soak the landing up.
 * Phases: 0 standing, 1 lowest, 2 take-off, 3 contact, 4 lowest, 5 standing.
 */
export function leap({ height = 0.44, dip = 0.42, sink = 0.42, reach = 0.05, ready = 0.4, recover = 0.6, gravity = GRAVITY, push = null } = {}) {
  const v = Math.sqrt(2 * gravity * height), shove = push ?? 2 * (dip + reach) / v, fly = 2 * v / gravity, soak = push ?? 2 * (sink + reach) / v;
  const marks = [0, ready, ready + shove, ready + shove + fly, ready + shove + fly + soak, ready + shove + fly + soak + recover], dur = marks[5];
  const at = phase => { const i = Math.min(4, Math.floor(phase)); return lerp(marks[i], marks[i + 1], phase - i); };
  const phase = t => { let i = 4; while (i && t < marks[i]) i--; return i + clamp((t - marks[i]) / Math.max(marks[i + 1] - marks[i], 1e-9), 0, 1); };
  const flight = t => (t <= marks[2] || t >= marks[3] ? 0 : v * (t - marks[2]) - gravity * (t - marks[2]) ** 2 / 2);
  const pelvis = t => {
    const p = phase(t), i = Math.min(4, Math.floor(p)), s = p - i;
    return i === 0 ? -dip * smooth(s) : i === 1 ? -dip + (dip + reach) * s * s : i === 2 ? reach + flight(t) : i === 3 ? -sink + (sink + reach) * (1 - s) ** 2 : -sink * (1 - smooth(s));
  };
  return { dur, at, phase, flight, pelvis, marks };
}
