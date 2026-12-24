/** Small vector / quaternion toolkit. Vectors are [x,y,z], quaternions [x,y,z,w]. */
export const DEG = Math.PI / 180;
export const TAU = Math.PI * 2;
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smooth = t => { const x = clamp(t, 0, 1); return x * x * (3 - 2 * x); };
export const fract = x => x - Math.floor(x);
/** 0 → 1 → 0 bump centred on `c` with half width `w`, periodic in [0,1). */
export const pulse = (p, c, w) => { let d = Math.abs(fract(p - c + 0.5) - 0.5) / w; return d >= 1 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * d); };

export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = a => Math.hypot(a[0], a[1], a[2]);
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const norm = (a, fallback = [0, 1, 0]) => { const l = len(a); return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : fallback.slice(); };
export const mix = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

export const QI = Object.freeze([0, 0, 0, 1]);
export const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
export const qinv = q => [-q[0], -q[1], -q[2], q[3]];
export const qnorm = q => { const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1; return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]; };
export function qrot(q, v) {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx];
}
export const axisQ = (axis, degrees) => { const a = norm(axis), h = degrees * DEG / 2, s = Math.sin(h); return [a[0] * s, a[1] * s, a[2] * s, Math.cos(h)]; };
export const rx = d => { const h = d * DEG / 2; return [Math.sin(h), 0, 0, Math.cos(h)]; };
export const ry = d => { const h = d * DEG / 2; return [0, Math.sin(h), 0, Math.cos(h)]; };
export const rz = d => { const h = d * DEG / 2; return [0, 0, Math.sin(h), Math.cos(h)]; };
/** Yaw (turn left +), then pitch (lean forward +), then roll (tilt to the left +) in the body frame. */
export const euler = (pitch = 0, yaw = 0, roll = 0) => qmul(ry(yaw), qmul(rx(pitch), rz(-roll)));
export function slerp(a, b, t) {
  let c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const s = c < 0 ? -1 : 1; c *= s;
  if (c > 0.9995) return qnorm(a.map((v, i) => v + (s * b[i] - v) * t));
  const o = Math.acos(clamp(c, -1, 1)), k = Math.sin(o), p = Math.sin((1 - t) * o) / k, q = s * Math.sin(t * o) / k;
  return a.map((v, i) => p * v + q * b[i]);
}
/** Shortest rotation taking unit vector a onto unit vector b. */
export function between(a, b) {
  const c = dot(a, b);
  if (c < -0.99999) return axisQ(Math.abs(a[0]) < 0.8 ? cross(a, [1, 0, 0]) : cross(a, [0, 0, 1]), 180);
  const v = cross(a, b);
  return qnorm([v[0], v[1], v[2], 1 + c]);
}
export function matQ(m) { // rotation matrix columns x,y,z → quaternion
  const [a, b, c] = m, t = a[0] + b[1] + c[2];
  let q;
  if (t > 0) { const s = Math.sqrt(t + 1) * 2; q = [(b[2] - c[1]) / s, (c[0] - a[2]) / s, (a[1] - b[0]) / s, s / 4]; }
  else if (a[0] > b[1] && a[0] > c[2]) { const s = Math.sqrt(1 + a[0] - b[1] - c[2]) * 2; q = [s / 4, (b[0] + a[1]) / s, (c[0] + a[2]) / s, (b[2] - c[1]) / s]; }
  else if (b[1] > c[2]) { const s = Math.sqrt(1 + b[1] - a[0] - c[2]) * 2; q = [(b[0] + a[1]) / s, s / 4, (c[1] + b[2]) / s, (c[0] - a[2]) / s]; }
  else { const s = Math.sqrt(1 + c[2] - a[0] - b[1]) * 2; q = [(c[0] + a[2]) / s, (c[1] + b[2]) / s, s / 4, (a[1] - b[0]) / s]; }
  return qnorm(q);
}
/** Orientation whose -Y runs along `dir` and whose +Z leans towards `front`. */
export function frame(dir, front) {
  const y = scale(norm(dir), -1);
  let x = cross(y, front);
  if (len(x) < 1e-5) x = cross(y, Math.abs(y[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0]);
  x = norm(x);
  return matQ([x, y, cross(x, y)]);
}
/** Deterministic random numbers in [0,1). */
export function random(seed) {
  let s = (Math.imul(seed | 0, 2654435761) ^ 0x9e3779b9) >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** Seamless noise over [0,1): a few whole-number harmonics with random phases. */
export function loopNoise(rand, cycles = [1, 2, 3, 5]) {
  const terms = cycles.map((c, i) => [c, rand(), (0.6 + 0.8 * rand()) / (i + 1.4)]);
  return p => terms.reduce((s, [c, o, a]) => s + a * Math.sin(TAU * (c * p + o)), 0) * 0.6;
}
