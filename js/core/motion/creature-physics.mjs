/**
 * The laws every animal obeys, on sampled creature poses: momentum between
 * actions, a body height its legs can carry, tails and necks that lag behind,
 * paws that are lifted instead of dragged. Small bodies answer faster.
 */
import { clamp, lerp, smooth } from './math.mjs';
import { decay, spring, stepOver, wholeTurns } from './physics.mjs';

/** `body`: slots of the pose vector and what sits where (see creature.mjs). */
export function creaturePhysics({ AT, size, legs, limbs, legAt, limbAt, unit, trueLegs, needs, room, trunk, tailClear, lifts }) {
  const slot = name => Array.from({ length: AT[name][1] }, (_, k) => AT[name][0] + k), hipR = slot('hipR'), hip = slot('hip');
  const pace = clamp(Math.sqrt(unit / 0.55), 0.35, 1.7), own = clamp(2.5 * unit ** -0.35, 1.5, 6.5); // steps and swings of a body this long
  const air = v => v[AT.air[0]], floor = v => v[AT.floor[0]];
  const paws = legs.map((l, i) => ({ o: legAt(i), team: (l.rows === 2 ? (l.hind ? 1 : -1) * l.side > 0 : (l.row % 2 === 0) === l.side > 0) ? 0 : 1, up: v => Math.max(air(v), floor(v), v[legAt(i) + 5]) }));

  /** The next action starts at once; the old pose fades and keeps its speed. */
  function carry(from, to) {
    const h = 1 / 60, seen = [from(0), from(-h), to(0), to(h)].map(v => Float64Array.from(v));
    const mixed = legs.some((_, i) => { const o = legAt(i) + 5, w = v => Math.max(air(v), v[o]); return Math.abs(w(seen[0]) - w(seen[2])) > 0.01 || Math.abs(seen[0][o + 5] - seen[2][o + 5]) > 0.01; });
    const [a, a1, b, b1] = mixed ? seen.map(trueLegs) : seen, target = mixed ? t => trueLegs(Float64Array.from(to(t))) : to;
    for (const i of hipR) { const turns = wholeTurns(a[i] - b[i]); a[i] -= turns; a1[i] -= turns; }
    const far = Math.max(...hipR.map(i => Math.abs(a[i] - b[i]) / 80), Math.hypot(...hip.map(i => a[i] - b[i])) / 0.5, Math.abs(air(a) - air(b)), Math.abs(floor(a) - floor(b)));
    const T = pace * lerp(0.36, 0.95, clamp(far, 0, 1)) * (1 + 0.6 * clamp(far - 1, 0, 1.2)), fades = Array.from({ length: size }, (_, i) => decay(a[i] - b[i], (a[i] - a1[i]) / h - (b1[i] - b[i]) / h, T));
    const still = (p, x, y) => p.up(x) < 0.05 && x[p.o + 1] < 0.03 && Math.abs(y[p.o + 2] - x[p.o + 2]) / h < 0.4;
    const steps = paws.map(p => ({ ...p, gap: Math.hypot(a[p.o] - b[p.o], a[p.o + 2] - b[p.o + 2]) })).filter(p => p.gap > 0.012 && still(p, a, a1) && still(p, b, b1));
    const both = steps.some(p => p.team) && steps.some(p => !p.team), long = 0.62 * pace;
    return (_, t) => {
      const v = target(t);
      if (t >= Math.max(T, long)) return v;
      const out = Float64Array.from(v);
      for (let i = 0; i < size; i++) out[i] += fades[i](t);
      for (const p of steps) {
        const x = clamp((t / long - (both && p.team ? 0.4 : 0)) / (both ? 0.6 : 0.85), 0, 1), left = 1 - smooth(x);
        for (let k = 0; k < 5; k++) out[p.o + k] = v[p.o + k] + (a[p.o + k] - b[p.o + k]) * left;
        out[p.o + 1] += Math.sin(Math.PI * x) * clamp(0.32 * p.gap, 0.015, 0.1);
      }
      for (const { o } of paws) if (out[o + 5] < 0.5) out[o + 1] = Math.max(out[o + 1], Math.min(v[o + 1], a[o + 1], 0)); // the ground stops a paw
      return out;
    };
  }

  const gauss = (list, reach, loop, pick = Math.max) => {
    const m = list.length - 1, at = i => list[loop ? ((i % m) + m) % m : clamp(i, 0, m)], wide = list.map((_, f) => { let x = at(f); for (let k = -reach; k <= reach; k++) x = pick(x, at(f + k)); return x; });
    return list.map((_, f) => { let s = 0, w = 0; for (let k = -reach; k <= reach; k++) { const i = loop ? (((f + k) % m) + m) % m : clamp(f + k, 0, m), g = Math.exp(-3.5 * (k / (reach + 1)) ** 2); s += g * wide[i]; w += g; } return s / w; });
  };

  /**
   * Straight legs set how high a trunk can be carried. Walking animals hold
   * one height that every step can reach; others sink into it and out again.
   */
  function bear(V, { dt, loop, steady }) {
    const front = V.map(() => 0), hind = V.map(() => 0);
    let worst = 0;
    V.forEach((v, f) => { const [a, b] = needs(v); front[f] = a; hind[f] = b; worst = Math.max(worst, a, b); });
    if (worst < 2e-3) return false;
    const reach = Math.max(1, Math.round(0.09 * pace / dt)), hold = list => (steady && loop ? list.map(() => Math.max(...list)) : gauss(list, reach, loop));
    const F = hold(front), H = hold(hind);
    V.forEach((v, f) => {
      const tilt = trunk > 0.3 ? clamp((F[f] - H[f]) / trunk, -0.07, 0.07) : 0, sink = Math.max(H[f], F[f] - tilt * trunk);
      v[hip[1]] -= sink; v[hipR[0]] += tilt * 57.3; v[AT.neck[0]] -= tilt * 57.3;
    });
    return true;
  }

  /** Necks arrive late, tails later still and in the room, not on the rump. */
  function drag(V, { dt, loop, drive }) {
    if (V.length < 4) return;
    const soften = (index, hertz, zeta, world = null) => {
      const hard = V.map((v, f) => index.map((i, k) => v[i] + (world ? world(f, k) : 0))), turns = loop && hipR.some(i => { const a = V.map(v => v[i]); return Math.max(...a) - Math.min(...a) > 200; });
      if (turns) return; // whole turns do not close
      const soft = spring(hard, dt, loop, hertz, zeta);
      V.forEach((v, f) => index.forEach((i, k) => { v[i] = lerp(v[i], soft[f][k] - (world ? world(f, k) : 0), world ? 1 : drive[f]); }));
    };
    // The next action counts its turns from zero again; the tail did not turn back.
    const through = i => { let last = null; return V.map(v => { const x = v[i]; last = last === null ? x : x + 360 * Math.round((last - x) / 360); return last; }); }, pitch = through(hipR[0]), yaw = through(hipR[1]);
    if (AT.tail) soften(slot('tail').slice(0, 2), own * 0.95, 0.5, (f, k) => (k ? -0.7 * yaw[f] : 0.7 * pitch[f]));
    if (!drive.some(w => w > 0.01)) return;
    soften(slot('spine'), own * 2.4, 0.75); soften(slot('neck'), own * 1.7, 0.68); soften(slot('head'), own * 2, 0.62);
    limbs.forEach((l, i) => soften([0, 1, 2].map(k => limbAt(i) + k), own * (l.kind === 'ear' ? 1.9 : 1.2), 0.42));
  }

  function settle(V, { dt, loop, drive, style, steady = false, glide = false }) {
    if (!glide && legs.length) stepOver(V, { dt, loop, feet: paws, width: 5, pace });
    if (!style.steps) drag(V, { dt, loop, drive });
    if (tailClear && legs.length) V.forEach(tailClear);
    if (!legs.length) {
      if (!lifts) return;
      // A body that slides on its skin rides over its own bends, it does not rattle on them.
      const hard = V.map(lifts), soft = gauss(hard, Math.max(1, Math.round(0.07 * pace / dt)), loop);
      V.forEach((v, f) => { v[AT.lift[0]] += soft[f] - hard[f]; });
      return;
    }
    for (let k = 0; k < 4 && bear(V, { dt, loop, steady }); k++);
    for (const v of V) v[AT.borne[0]] = 1;
    // Where a leg has no room below, it starts folding before and unfolds after.
    const laid = V.map(room), reach = Math.max(1, Math.round(0.11 * pace / dt));
    legs.forEach((_, i) => { if (laid.some((w, f) => w[i] > V[f][legAt(i) + 10] + 1e-3)) gauss(laid.map(w => w[i]), reach, loop).forEach((w, f) => { const o = legAt(i) + 10; if (V[f][o] < 1) V[f][o] = Math.min(1, Math.max(V[f][o], w)); }); });
  }
  return { carry, settle, pace };
}
