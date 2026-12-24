// The quality gate of the motion engine: plays a clip exactly as it is
// exported and measures what makes an animation look broken. Lengths are in
// leg lengths, accelerations in g, so a mouse and a giraffe share the limits.
import { compileMotion } from '../js/core/motion/compile.mjs';
import { hull } from '../js/core/motion/human.mjs';
import { add, dot, norm, qinv, qmul, qrot, sub } from '../js/core/motion/math.mjs';

export function measure(rig, engine, steps, options = {}) {
  const poses = [], spy = { ...engine, solve: (v, room) => { const p = engine.solve(v, room); poses.push({ p, v }); return p; } };
  const clip = compileMotion(spy, { steps, seed: 0, ...options });
  const P = poses.slice(-clip.frames), n = P.length, dt = clip.duration / (n - 1), L = rig.unit, name = j => rig.glb.json.nodes[j].name;
  const g = (rig.human ? 0.9 : L) / 9.81, out = { clip, sink: 0, slide: 0, float: 0, pop: 0, whirl: 0, wring: 0, jolt: 0, finite: true, where: {} };
  const worst = (key, value, note) => { if (value > out[key]) { out[key] = value; out.where[key] = note; } };

  for (const t of clip.tracks) if (![...t.values, ...t.times].every(Number.isFinite)) out.finite = false;
  // Skin below the floor.
  P.forEach(({ p }, f) => {
    let low = Infinity, by = -1;
    for (const c of hull(rig.cloud)) { if (!p.P[c.j]) continue; let q = add(p.P[c.j], qrot(p.D[c.j], sub(c.p, rig.rest[c.j]))); if (p.size) { const H = p.D[rig.body.hips]; q = add(p.root, qrot(H, qrot(qinv(H), sub(q, p.root)).map((x, k) => x * p.size[k]))); } const y = q[1]; if (y < low) { low = y; by = c.j; } }
    if (by >= 0) worst('sink', (rig.ground - low) / L, `${name(by)} @${(f / n).toFixed(2)}`);
  });
  // Planted paws stay where they are, on the ground.
  if (engine.paws && steps.length === 1) for (const paw of engine.paws) {
    let start = null;
    P.forEach(({ p, v }, f) => {
      const on = paw.up(v) < 0.01 && v[paw.o + 1] < 0.004 && Math.abs(v[paw.o + 3]) < 1, c = paw.at(p), z = c[2] + clip.speed * f * dt;
      if (!on) { start = null; return; }
      worst('float', Math.abs(c[1] - paw.y) / L, `paw ${paw.o} @${(f / n).toFixed(2)}`);
      if (start) worst('slide', Math.hypot(c[0] - start[0], z - start[1]) / L, `paw ${paw.o} @${(f / n).toFixed(2)}`); else start = [c[0], z];
    });
  }
  // Joints that snap (`pop`) or flip over within a frame (`whirl`), bodies that jolt.
  for (const j of rig.joints) {
    if (!P[0].p.P[j]) continue;
    const parent = rig.parent[j], q = P.map(({ p }) => (parent >= 0 && p.D[parent] ? qmul(qinv(p.D[parent]), p.D[j]) : p.D[j])), spin = [];
    for (let f = 0; f < n - 1; f++) {
      let d = qmul(qinv(q[f]), q[f + 1]); if (d[3] < 0) d = d.map(x => -x);
      const s = Math.hypot(d[0], d[1], d[2]), a = 2 * Math.atan2(s, d[3]) / dt;
      worst('whirl', a * Math.sqrt((rig.human ? 0.9 : L) / 9.81), `${name(j)} @${(f / n).toFixed(2)}`);
      spin.push(s > 1e-9 ? [d[0] / s * a, d[1] / s * a, d[2] / s * a] : [0, 0, 0]);
    }
    for (let f = clip.loop ? 0 : 1; f < spin.length; f++) worst('pop', Math.hypot(...sub(spin[f], spin.at(f - 1))) / dt * g, `${name(j)} @${(f / n).toFixed(2)}`);
  }
  // Wrists wrung further than a forearm turns.
  for (const { fore, hand } of rig.human?.arms || []) {
    const axis = norm(sub(rig.rest[hand], rig.rest[fore])); let last = null;
    P.forEach(({ p }, f) => {
      const q = qmul(qinv(p.D[fore]), p.D[hand]), raw = 2 * Math.atan2(dot([q[0], q[1], q[2]], axis), q[3]) * 180 / Math.PI;
      last = raw - 360 * Math.round((raw - (last ?? 0)) / 360);
      worst('wring', Math.abs(last), `${name(hand)} @${(f / n).toFixed(2)}`);
    });
  }
  for (let f = 1; f < n - 1; f++) {
    const [a, b, c] = [P[f - 1], P[f], P[f + 1]].map(x => x.p.root);
    worst('jolt', Math.hypot(...a.map((_, k) => a[k] - 2 * b[k] + c[k])) / dt / dt * g / L, `@${(f / n).toFixed(2)}`);
  }
  return out;
}

/** → text of every limit a clip breaks, [] when it is clean. */
export function faults(result, limits) {
  const list = result.finite ? [] : ['not finite'];
  for (const [key, limit] of Object.entries(limits)) if (result[key] > limit) list.push(`${key} ${result[key].toFixed(3)} > ${limit} (${result.where[key]})`);
  return list;
}

/** → what is broken in a list of clips ('walk' or 'walk,sit'), each also played in every mood. */
export function gate(rig, engine, clips, limits, moods = []) {
  const broken = [];
  for (const steps of clips.filter(c => c.split(',').every(id => engine.resolve(id)))) for (const mood of [null, ...moods]) {
    const list = faults(measure(rig, engine, steps.split(',').map(action => ({ action })), { moods: mood ? [mood] : [] }), limits);
    if (list.length) broken.push(`${steps}${mood ? ` (${mood})` : ''}: ${list.join(', ')}`);
  }
  return broken;
}
