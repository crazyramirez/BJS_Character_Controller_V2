/**
 * What key poses leave out and the eye misses: limbs that drag and settle, a
 * body that keeps its weight over its feet, and changes of action that keep
 * their momentum. Works on sampled pose vectors.
 */
import { AT, POSE_SIZE } from './human.mjs';
import { qmul, qinv, qnorm, euler, clamp, lerp, smooth, fract } from './math.mjs';
import { jointed, placed } from './timeline.mjs';
import { captured } from './captured.mjs';
import { meanOf } from './takes.mjs';

const slot = name => Array.from({ length: AT[name][1] }, (_, k) => AT[name][0] + k);
const get4 = (v, o) => [v[o], v[o + 1], v[o + 2], v[o + 3]];

// ── Momentum between actions ───────────────────────────────────────────────
/** Offset x0 moving at v0 dies out over T seconds with no jump in speed (quintic). */
export function decay(x0, v0, T) {
  if (Math.abs(x0) < 1e-9 && Math.abs(v0) < 1e-7) return () => 0;
  const s = x0 < 0 ? -1 : 1, x = s * x0; let v = Math.min(s * v0, 0);
  if (v < 0) T = Math.min(T, -5 * x / v);
  if (T < 1e-3) return () => 0;
  const a = Math.max(0, (-8 * v * T - 20 * x) / (T * T));
  const A = -(a * T * T + 6 * v * T + 12 * x) / (2 * T ** 5), B = (3 * a * T * T + 16 * v * T + 30 * x) / (2 * T ** 4), C = -(3 * a * T * T + 12 * v * T + 20 * x) / (2 * T ** 3);
  return t => (t >= T ? 0 : s * (((((A * t + B) * t + C) * t + a / 2) * t + v) * t + x));
}

/** Whole turns in an angle; half a turn (into a handstand) goes and comes back the same way. */
export const wholeTurns = x => 360 * Math.sign(x) * Math.floor((Math.abs(x) + 150) / 360);

/**
 * from/to: (seconds) → vector around the cut at 0. Returns a filter for the
 * incoming motion: the old pose fades out while its speed is kept, and feet
 * that have to move are lifted and set down one after the other.
 */
export function carryOver(from, to, quats, { step = true } = {}) {
  const h = 1 / 60, [a, a1, b, b1] = [from(0), from(-h), to(0), to(h)].map(v => jointed(Float64Array.from(v), quats)), q = new Set(quats.flatMap(o => [o, o + 1, o + 2, o + 3]));
  const same = (v, w, o) => { if (v[o] * w[o] + v[o + 1] * w[o + 1] + v[o + 2] * w[o + 2] + v[o + 3] * w[o + 3] < 0) for (let k = 0; k < 4; k++) v[o + k] *= -1; }, // same hemisphere
    hung = new Set(quats.arms.flatMap(o => [o + 4, o + 8]));
  for (const o of quats) { if (!hung.has(o)) same(a, b, o); same(a1, a, o); same(b1, b, o); }
  for (const i of [...slot('hipR'), ...['footL', 'footR'].flatMap(name => slot(name).slice(3))]) { const turns = wholeTurns(a[i] - b[i]); a[i] -= turns; a1[i] -= turns; } // a somersault ends upright, feet included
  const far = Math.max(...slot('hipR').map(i => Math.abs(a[i] - b[i]) / 90), Math.hypot(...slot('hip').map(i => a[i] - b[i])) / 0.5, Math.abs(a[AT.air[0]] - b[AT.air[0]]));
  const tips = Math.max(Math.abs(a[AT.hipR[0]]), Math.abs(b[AT.hipR[0]])) > 100; // on its head: nobody stands on their feet there
  const T = lerp(0.34, 0.75, clamp(far, 0, 1)), fades = new Array(POSE_SIZE);
  for (let i = 0; i < POSE_SIZE; i++) fades[i] = decay(a[i] - b[i], (a[i] - a1[i]) / h - (b1[i] - b[i]) / h, q.has(i) ? T * 0.9 : T);
  const grounded = v => 1 - Math.max(v[AT.air[0]], v[AT.floor[0]]);
  const feet = step && grounded(a) > 0.9 && grounded(b) > 0.9 ? ['footL', 'footR'].map(name => {
    const o = AT[name][0], gap = Math.hypot(a[o] - b[o], a[o + 2] - b[o + 2]) + Math.abs(a[o + 4] - b[o + 4]) / 220;
    return { o, gap, low: Math.max(a[o + 1], b[o + 1]) < 0.03 && Math.abs((a[o + 2] - a1[o + 2]) / h) < 0.4 && Math.abs((b1[o + 2] - b[o + 2]) / h) < 0.4 };
  }) : [];
  const steps = feet.length && feet.every(f => f.low) ? feet : [], both = steps.length && steps.every(f => f.gap > 0.03), first = both && steps[1].gap > steps[0].gap ? 1 : 0;
  const fade = (v, t) => {
    if (t >= Math.max(T, 0.5)) return v;
    v = jointed(Float64Array.from(v), quats);
    for (const o of quats) same(v, b, o);
    const out = Float64Array.from(v);
    for (let i = 0; i < POSE_SIZE; i++) out[i] += fades[i](t);
    steps.forEach((f, i) => {
      if (f.gap < 0.012) return;
      const wait = both && i !== first ? 0.4 : 0, x = clamp((t / 0.5 - wait) / (both ? 0.6 : 0.8), 0, 1), left = 1 - smooth(x);
      for (let k = 0; k < 6; k++) out[f.o + k] = v[f.o + k] + (a[f.o + k] - b[f.o + k]) * left;
      out[f.o + 1] += Math.sin(Math.PI * x) * clamp(0.3 * f.gap, 0.012, 0.07); out[f.o + 3] += Math.sin(Math.PI * Math.min(1, 1.6 * x)) * clamp(60 * f.gap, 3, 16);
    });
    // A foot keeps its speed into the next action, but the ground stops it.
    if (grounded(a) > 0.9 && grounded(b) > 0.9) for (const name of ['footL', 'footR']) { const y = AT[name][0] + 1; out[y] = Math.max(out[y], Math.min(v[y], a[y], 0)); }
    if (tips) { const down = smooth((Math.abs(out[AT.hipR[0]]) - 40) / 35); for (const name of ['air', 'floor']) { const o = AT[name][0]; out[o] = Math.max(out[o], down * Math.max(a[o], b[o])); } }
    for (const o of quats) { const l = Math.hypot(out[o], out[o + 1], out[o + 2], out[o + 3]) || 1; for (let k = 0; k < 4; k++) out[o + k] /= l; }
    return placed(out, quats);
  };
  return fade;
}

// ── Life ───────────────────────────────────────────────────────────────────
const LIFE = ['hip', 'hipR', 'spine', 'chest', 'head', 'shL', 'shR'].flatMap(slot);
/** Breathing and small shifts of weight of a person standing, as offsets. */
export function standingLife(dur, loop) {
  const clip = captured('Idle_Loop'), mean = meanOf('Idle_Loop'), cycles = loop ? Math.max(1, Math.round(dur / clip.dur)) : dur / clip.dur, calm = loop ? clamp(dur / cycles / clip.dur, 0.25, 1) : 1;
  return (v, u, w) => { if (w <= 0) return; const now = clip.sample(fract(u * cycles)); for (const i of LIFE) v[i] += (now[i] - mean[i]) * w * calm; };
}

// ── Drag and settle ────────────────────────────────────────────────────────
// Second-order response: a joint answers late, runs slightly over and settles.
export function spring(list, dt, loop, hertz, zeta, sub = 6) {
  const n = list.length - (loop ? 1 : 0), w = 2 * Math.PI * hertz, h = dt / sub, size = list[0].length;
  const y = list[0].slice(), v = new Array(size).fill(0), out = list.map(x => x.slice());
  for (let turn = loop ? 0 : 1; turn < 2; turn++) for (let f = 0; f < n; f++) {
    if (turn) out[f] = y.slice();
    const a = list[f], b = list[loop ? (f + 1) % n : Math.min(f + 1, n - 1)];
    for (let k = 0; k < sub; k++) {
      const t = (k + 1) / sub;
      for (let i = 0; i < size; i++) { v[i] += h * (w * w * (a[i] + (b[i] - a[i]) * t - y[i]) - 2 * zeta * w * v[i]); y[i] += h * v[i]; }
    }
  }
  if (loop) out[n] = out[0].slice();
  return out;
}

/** V: pose vectors at `fps`; drive[f] 0…1: how much of the frame is key poses. */
export function drag(V, { dt, loop, drive }) {
  if (V.length < 4 || !drive.some(w => w > 0.01)) return;
  const angles = (name, hertz, zeta) => {
    const s = slot(name), soft = spring(V.map(v => s.map(i => v[i])), dt, loop, hertz, zeta);
    V.forEach((v, f) => s.forEach((i, k) => { v[i] = lerp(v[i], soft[f][k], drive[f]); }));
  };
  const torso = V.map(v => { const e = name => slot(name).map(i => v[i]); return qmul(euler(...e('hipR')), qmul(euler(...e('spine')), euler(...e('chest')))); });
  angles('head', 3.4, 0.62); angles('chest', 5, 0.7); angles('shL', 5, 0.7); angles('shR', 5, 0.7);
  for (const name of ['armL', 'armR']) {
    // In the room, not on the body: turning the trunk leaves the arms behind.
    const base = AT[name][0], world = [0, 4, 8].map(o => { let last = null; return V.map((v, f) => { let q = qmul(torso[f], get4(v, base + o)); if (last && q[0] * last[0] + q[1] * last[1] + q[2] * last[2] + q[3] * last[3] < 0) q = q.map(x => -x); last = q; return q; }); });
    if (loop && world.some(list => { const a = list[0], b = list.at(-1); return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0; })) continue; // whole turns do not close
    const soft = [spring(world[0], dt, loop, 6.2, 0.66), spring(world[1], dt, loop, 5, 0.6), spring(world[2], dt, loop, 4.1, 0.55)];
    V.forEach((v, f) => soft.forEach((list, k) => {
      const hard = get4(v, base + 4 * k), q = qnorm(qmul(qinv(torso[f]), list[f])), s = q[0] * hard[0] + q[1] * hard[1] + q[2] * hard[2] + q[3] * hard[3] < 0 ? -1 : 1;
      const mixed = qnorm(hard.map((x, i) => lerp(x, s * q[i], drive[f])));
      mixed.forEach((x, i) => { v[base + 4 * k + i] = x; });
    }));
  }
  angles('gripL', 5.5, 0.7); angles('gripR', 5.5, 0.7);
}

// ── Balance ────────────────────────────────────────────────────────────────
/** Centre of mass of a solved human pose, on the ground plane. */
export function massCentre(human, P) {
  const { hips, spine, head, arms, legs } = human, chest = spine.at(-1) ?? hips;
  let m = 0, x = 0, z = 0;
  const put = (a, b, t, w) => { m += w; x += w * lerp(P[a][0], P[b][0], t); z += w * lerp(P[a][2], P[b][2], t); };
  put(head, head, 0, 8); put(hips, chest, 0.55, 46); put(hips, hips, 0, 4);
  for (const a of arms) { put(a.upper, a.fore, 0.45, 2.7); put(a.fore, a.hand, 0.43, 1.6); put(a.hand, a.hand, 0, 0.7); }
  for (const l of legs) { put(l.upper, l.lower, 0.42, 10); put(l.lower, l.foot, 0.43, 4.6); put(l.foot, l.toe >= 0 ? l.toe : l.foot, 0.5, 1.4); }
  return [x / m, z / m];
}

/** Moves the pelvis so that slow, standing key poses do not float off balance. */
export function balance(V, { rig, solve, dt, loop, drive, unit }) {
  const n = V.length, shift = Array.from({ length: n }, () => [0, 0]), { legs } = rig.human;
  let any = false;
  V.forEach((v, f) => {
    const w = drive[f] * (1 - clamp(Math.max(v[AT.air[0]], v[AT.floor[0]]), 0, 1));
    if (w < 0.05) return;
    const { P, D } = solve(v), [cx, cz] = massCentre(rig.human, P), planted = ['footL', 'footR'].map(k => 1 - smooth((v[AT[k][0] + 1] - 0.015) / 0.06));
    const middle = legs.map(l => (l.toe >= 0 ? [lerp(P[l.foot][0], P[l.toe][0], 0.55), lerp(P[l.foot][2], P[l.toe][2], 0.55)] : [P[l.foot][0], P[l.foot][2] + 0.08 * unit]));
    if (Math.max(...planted) < 0.3) return;
    // Nearest point of the line between the feet that carry weight.
    const [a, b] = middle, d = [b[0] - a[0], b[1] - a[1]], l2 = d[0] ** 2 + d[1] ** 2 || 1e-9;
    const lo = planted[0] >= planted[1] ? 0 : 1 - planted[0], hi = planted[1] >= planted[0] ? 1 : planted[1];
    const t = clamp(((cx - a[0]) * d[0] + (cz - a[1]) * d[1]) / l2, Math.min(lo, hi), Math.max(lo, hi)), e = [cx - a[0] - d[0] * t, cz - a[1] - d[1] * t], r = Math.hypot(...e), free = 0.045 * unit;
    if (r <= free) return;
    const k = -w * 1.15 * Math.min(r - free, 0.3 * unit) / r / unit;
    shift[f] = [e[0] * k, e[1] * k]; any = true;
  });
  if (!any) return;
  const reach = Math.max(1, Math.round(0.22 / dt)), m = n - 1;
  V.forEach((v, f) => {
    let sx = 0, sz = 0, s = 0;
    for (let k = -reach; k <= reach; k++) { const i = loop ? (((f + k) % m) + m) % m : clamp(f + k, 0, m), g = Math.exp(-4.5 * (k / reach) ** 2); sx += g * shift[i][0]; sz += g * shift[i][1]; s += g; }
    v[AT.hip[0]] += sx / s; v[AT.hip[0] + 2] += sz / s;
  });
}

// ── Feet ───────────────────────────────────────────────────────────────────
/**
 * Nobody drags a loaded shoe: a planted foot that changes place becomes a
 * step. It leaves the floor, travels in a human time and lands, and when both
 * feet move they take turns. `feet`: where each foot sits in the vector and
 * the team it steps with; `pace` slows big animals down.
 */
const TWO_FEET = ['footL', 'footR'].map((name, team) => ({ o: AT[name][0], team, up: v => v[AT.air[0]] }));
export function stepOver(V, { dt, loop, feet: list = TWO_FEET, width = 6, pace = 1 }) {
  const n = V.length, m = n - 1, turn = 1 / 220;
  if (n < 6 || V.every(v => list.every(l => l.up(v) > 0.5))) return;
  const feet = list.map(({ o, team, up }) => {
    const gap = (a, b) => Math.hypot(V[a][o] - V[b][o], V[a][o + 2] - V[b][o + 2]) + Math.abs(V[a][o + 4] - V[b][o + 4]) * turn;
    const down = V.map(v => up(v) < 0.05 && v[o + 1] < 0.02), runs = [];
    for (let f = 0; f < m; f++) {
      if (!(down[f] && down[f + 1] && gap(f, f + 1) > 0.05 * dt)) continue;
      let e = f + 1; while (e < m && down[e + 1] && gap(e, e + 1) > 0.05 * dt) e++;
      // There and back again are two steps: part them where the foot slows down.
      const quick = k => gap(k, k + 1), top = Math.max(...Array.from({ length: e - f }, (_, k) => quick(f + k)));
      let from = f;
      for (let k = f + 2; k < e - 2; k++) if (quick(k) < 0.3 * top && quick(k) <= quick(k - 1) && quick(k) <= quick(k + 1) && gap(from, k) > 0.05 && gap(k, e) > 0.05) { runs.push({ a: from, b: k, way: gap(from, k) }); from = k; }
      runs.push({ a: from, b: e, way: gap(from, e) }); f = e;
    }
    return { o, team, gap, down, runs };
  });
  const plans = [];
  feet.forEach(foot => foot.runs.forEach(run => {
    const { a, b, way } = run;
    if (way < 0.02) return;
    let path = 0, centre = 0;
    for (let f = a; f < b; f++) { const d = foot.gap(f, f + 1); path += d; centre += d * (f + 0.5); }
    // The end of a lift, not a step: the shoe only has to clear the floor.
    const open = (a > 0 && !foot.down[a - 1]) || (b < m && !foot.down[b + 1]);
    run.open = open;
    plans.push({ foot, side: foot.team, a, b, way, straight: !open && way > 0.75 * path, open, centre: centre / path });
  }));
  for (const p of plans) {
    const { foot: { o }, a, b, way } = p, from = V[a].slice(o, o + width), to = V[b].slice(o, o + width);
    if (!p.straight) {
      const lifted = b < m && !p.foot.down[b + 1], base = lifted ? from : to;
      for (let f = a; f <= b; f++) { const v = V[f], d = Math.hypot(v[o] - base[0], v[o + 2] - base[2]) + Math.abs(v[o + 4] - base[4]) * turn; v[o + 1] = Math.max(v[o + 1], Math.min(0.05, 0.45 * d) * (p.open ? 1 : Math.sin(Math.PI * (f - a) / (b - a)))); }
      continue;
    }
    const other = plans.find(q => q !== p && q.side !== p.side && q.straight && Math.min(q.b, b) - Math.max(q.a, a) > 0.3 * Math.min(q.b - q.a, b - a));
    const time = pace * clamp(0.3 + 0.55 * way, 0.3, 0.7) / dt, room = b - a, first = other && (feet.length > 2 ? p.side < other.side : p.way > other.way || (p.way === other.way && p.side === 0));
    const D = Math.min(time, room * (other ? 0.62 : 1)), c = clamp(other ? p.centre + (first ? -0.55 : 0.55) * D : p.centre, a + D / 2, b - D / 2);
    const high = clamp(0.24 * way, 0.012, 0.085), peel = clamp(45 * way, 3, 20);
    for (let f = a; f <= b; f++) {
      const t = clamp((f - c) / D + 0.5, 0, 1), s = t * t * t * (t * (6 * t - 15) + 10), v = V[f];
      for (let k = 0; k < width; k++) v[o + k] = lerp(from[k], to[k], s);
      v[o + 1] += high * Math.sin(Math.PI * t) ** 2; v[o + 3] += peel * Math.sin(Math.PI * Math.min(1, t * 1.7)) ** 2 - 0.35 * peel * Math.sin(Math.PI * clamp((t - 0.55) / 0.45, 0, 1)) ** 2;
    }
  }
}

/** Bodies rolling over the floor touch it with one point after another; flesh
 *  rounds those corners off, so the pelvis does too. */
export function softContact(poses, { dt, loop, unit }) {
  const n = poses.length, m = n - 1, shift = poses.map(p => p.shift || 0);
  if (!shift.some(Boolean)) return;
  const reach = Math.max(1, Math.round(0.11 / dt));
  poses.forEach((p, f) => {
    let sum = 0, w = 0;
    for (let k = -reach; k <= reach; k++) { const i = loop ? (((f + k) % m) + m) % m : clamp(f + k, 0, m), g = Math.exp(-3 * (k / reach) ** 2); sum += g * (poses[i].root[1] - poses[f].root[1]); w += g; }
    // Only where the floor carries the body, and never deep into it.
    if (!p.shift) return;
    p.soft = clamp(sum / w, -0.012 * unit, 0.1 * unit);
  });
  for (const p of poses) if (p.soft) { p.P.forEach(q => { if (q) q[1] += p.soft; }); p.root = [p.root[0], p.root[1] + p.soft, p.root[2]]; }
}
