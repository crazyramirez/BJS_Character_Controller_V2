/** Human engine: turns an action request into a sampled pose track. */
import { humanSolver, AT, MASK, GRIPS, blendVectors, mirrorVector } from './human.mjs';
import { TAKES, buildTake } from './takes.mjs';
import { HUMAN_ALIASES } from './vocabulary.mjs';
import { HUMAN_ACTIONS, BASE, gaitSample } from './human-actions.mjs';
import { humanPose } from './directives.mjs';
import { curve, leap } from './timeline.mjs';
import { captured } from './captured.mjs';
import { standingLife, carryOver, drag, balance, stepOver, softContact } from './physics.mjs';
import { TAU, clamp, euler, fract, lerp, qinv, qmul, smooth, loopNoise } from './math.mjs';

const PARTS = {
  arms: [...MASK.arms, 'head'], right: [...MASK.right, 'head'], left: [...MASK.left, 'head'], head: ['head'], look: ['head', 'spine'],
};

export function humanEngine(rig) {
  const solver = humanSolver(rig), { vector, solve, lieDown, trueLegs, quats } = solver, idle = captured('Idle_Loop');
  // Whatever an action leaves unsaid is done as the animated idle does it.
  const LOOSE = { hip: ['hip'], hipR: ['hipR'], spine: ['spine'], chest: ['chest'], head: ['head'], shL: ['shL', 'sh'], shR: ['shR', 'sh'], footL: ['footL', 'feet'], footR: ['footR', 'feet'], kneeL: ['kneeL', 'knees'], kneeR: ['kneeR', 'knees'], gripL: ['gripL', 'grip'], gripR: ['gripR', 'grip'], armL: ['armL', 'handL', 'arms', 'hands'], armR: ['armR', 'handR', 'arms', 'hands'] };
  const still = buildTake(TAKES.idle, { style: { amp: 0, tempo: 1 }, tempo: 1, unit: solver.unit, armClear: solver.armClear, grips: g => GRIPS[g] }).sample(0);
  const GRIP_REST = GRIPS.relax;
  const base = Float64Array.from(still);
  for (const g of ['gripL', 'gripR']) GRIP_REST.forEach((x, k) => { base[AT[g][0] + k] = x; });
  /** Named pose over the idle stance. */
  function posed(pose) {
    const v = vector(pose), lying = pose.floor > 0;
    for (const [name, keys] of Object.entries(LOOSE)) {
      if (keys.some(k => pose[k] !== undefined && pose[k] !== null) || (lying && /^(foot|knee|hip$)/.test(name))) continue;
      // Feet belong together: one that is placed leaves the other where it was drawn.
      if (/^(foot|knee)/.test(name) && ['footL', 'footR', 'feet'].some(k => pose[k])) { if (/^foot/.test(name)) BASE[name].forEach((x, k) => { v[AT[name][0] + k] = x; }); continue; }
      const [o, n] = AT[name]; for (let k = 0; k < n; k++) v[o + k] = base[o + k];
    }
    return pose.floor >= 1 && pose.air >= 1 ? lieDown(v) : v;
  }

  /** → { dur, loop, sample(u) → vector, speed?, hold? } */
  function build(id, { side = 'right', style, seed = 0, rand = null, speed = null, dir = null, tempo = 1, pose = null } = {}) {
    const def = pose ? humanPose(pose) : HUMAN_ACTIONS[id];
    if (!def) throw new Error(`Unknown action: ${id}`);
    const jitter = (amount, k = 1) => (seed ? 1 + amount * (2 * rand() - 1) * k : 1);
    let dur, sample, out = {};
    const gait = def.gait || def.gaitOver, take = !pose && !dir && TAKES[id];
    if (take) {
      const t = buildTake(take, { style, speed, tempo, unit: solver.unit, armClear: solver.armClear, grips: g => GRIPS[g] || GRIPS.relax, seed, rand, limp: Math.max(gait?.limp || 0, style.limp), gait: !!gait, vector });
      ({ dur, sample } = t);
      out = { real: true, ...(gait ? { speed: t.speed, cycles: t.cycles } : {}) };
    } else if (gait) {
      const g = { ...gait };
      if (dir !== null) g.dir = dir;
      if (style.limp) g.limp = Math.max(g.limp || 0, style.limp);
      if (seed) { g.arm = (g.arm || 0) * jitter(0.25); g.stride *= jitter(0.08); g.T *= jitter(0.06); g.sway = (g.sway || 0) * jitter(0.35); g.elbow = (g.elbow || 0) * jitter(0.2); g.lean = (g.lean || 0) + 5 * (jitter(1) - 1); g.bob = (g.bob || 0) * jitter(0.3); }
      const cycle = gaitSample(g, { style, speed, unit: solver.unit, noise: rand && loopNoise(rand, [1, 2]) });
      // Two strides per clip so small irregularities do not repeat every step.
      const n = 2;
      dur = cycle.dur * n / tempo;
      sample = u => vector({ grip: style.grip || undefined, ...cycle.sample(u * n), ...(style.grip && !gait.grip ? { grip: style.grip } : {}) });
      out = { speed: cycle.speed * tempo, cycles: n };
    } else {
      const arc = def.leap && leap(def.leap);
      dur = (arc ? arc.dur : def.dur) * jitter(0.08) / (tempo * style.tempo);
      if (def.keys) {
        const warp = seed ? def.keys.map(([t], i, all) => (i === 0 || i === all.length - 1 || arc ? t : clamp(t * jitter(0.05), all[i - 1][0] + 0.02, all[i + 1][0] - 0.02))) : def.keys.map(([t]) => t);
        if (arc) warp.forEach((p, i) => { warp[i] = arc.at(p) / arc.dur; });
        const poses = def.keys.map(([, pose]) => posed(pose));
        if (poses.some(v => v[AT.air[0]] > 0)) poses.forEach(trueLegs);
        sample = curve(poses.map((v, i) => [warp[i], v]), { loop: def.loop, quats });
        if (arc) { // gravity decides the height, the keys only the shape
          const shape = sample, feet = [AT.footL[0], AT.footR[0]];
          sample = u => {
            const v = shape(u), t = clamp(u, 0, 1) * arc.dur, up = arc.flight(t), p = arc.phase(t);
            v[AT.hip[0] + 1] = arc.pelvis(t);
            const toes = p < 2 ? smooth((p - 1.55) / 0.45) : p < 3 ? 1 : 1 - smooth((p - 3) / 0.35);
            for (const o of feet) { v[o + 1] = up; v[o + 3] = lerp(v[o + 3], p < 2.5 ? 36 : 22, clamp(toes, 0, 1)); }
            return v;
          };
        }
      } else sample = u => posed(def.sample(def.pingpong ? 1 - Math.abs(2 * fract(u) - 1) : fract(u)));
    }
    if ((side === 'left') !== !!(take && take.mirror)) { const right = sample; sample = u => mirrorVector(right(u)); }
    return { ...out, id, def, dur, loop: !!(def.loop || def.gait), hold: !!def.hold, sample, part: def.part || 'full' };
  }

  // Posture, breathing and life on top of whatever the body is doing.
  // `real(u)` is the share that already comes from a recorded clip.
  function finish(sample, { style, dur, loop, rand, seed, real = () => 0 }) {
    const breathe = standingLife(dur, loop);
    const noise = Array.from({ length: 6 }, () => loopNoise(rand, loop ? [1, 2, 3] : [1, 2, 3, 4])), breaths = Math.max(1, Math.round(dur / 3.4)), shake = Math.max(2, Math.round(dur * 9)), sways = Math.max(1, Math.round(dur / 2.6));
    const life = style.still ? 0 : 1, wander = seed ? 1.4 : 0.8;
    return u => {
      let t = u;
      if (style.steps) { // robots move in clean, separate beats
        const beats = Math.max(4, Math.round(dur * style.steps)), k = Math.floor(u * beats), f = u * beats - k;
        t = (k + smooth(f / 0.55)) / beats;
      }
      const v = Float64Array.from(sample(t)), free = Math.max(v[AT.air[0]], v[AT.floor[0]]), stand = 1 - clamp(free, 0, 1), alive = real(t), drawn = 1 - alive;
      const plus = (name, add, w = 1) => { const [o, n] = AT[name]; for (let k = 0; k < n; k++) v[o + k] += (add[k] || 0) * w; };
      const bent = 1 - smooth((v[AT.hipR[0]] + v[AT.spine[0]] - 34) / 20); // somebody bent double does not slump as well
      const amp = lerp(1, style.amp, stand * drawn * bent);
      for (const name of ['spine', 'chest', 'head']) { const [o, n] = AT[name]; for (let k = 0; k < n; k++) v[o + k] *= amp; }
      for (const [name, value] of Object.entries(style.posture)) for (const slot of name === 'sh' ? ['shL', 'shR'] : [name]) plus(slot, value, stand * bent);
      const p = loop ? u : u * 0.999, b = Math.sin(TAU * breaths * p);
      breathe(v, p, life * stand * drawn);
      const lying = life * drawn * (1 - stand);
      plus('chest', [-1.1 * b, 0, 0], lying); plus('shL', [0.9 * b, 0], lying); plus('shR', [0.9 * b, 0], lying);
      plus('head', [noise[0](p), 1.4 * noise[1](p), 0.7 * noise[2](p)], life * wander * (0.4 + 0.6 * stand) * (0.35 + 0.65 * drawn));
      plus('spine', [0.5 * noise[3](p), 0.7 * noise[4](p), 0.5 * noise[5](p)], life * wander * stand * (0.2 + 0.8 * drawn));
      if (style.sway) { const s = Math.sin(TAU * sways * p), c = Math.cos(TAU * sways * p + noise[1](p)); plus('hip', [0.05 * s, 0, 0.03 * c], style.sway * stand); plus('spine', [5 * c, 3 * s, -8 * s], style.sway * stand); plus('head', [6 * s, 5 * c, 9 * s], style.sway * stand); }
      if (style.tremor) { const s = Math.sin(TAU * shake * p), c = Math.sin(TAU * (shake + 1) * p + 1); plus('spine', [0.7 * s, 0.4 * c, 0], style.tremor); plus('head', [0.6 * c, 0.8 * s, 0], style.tremor); plus('shL', [0.9 * s, 0], style.tremor); plus('shR', [0.9 * c, 0], style.tremor); }
      return v;
    };
  }

  /** Weight, drag and settling over the finished frames. */
  function settle(V, { dt, loop, drive, style, steady = false, glide = false }) {
    if (!glide) stepOver(V, { dt, loop });
    if (!steady) balance(V, { rig, solve, dt, loop, drive, unit: solver.unit });
    if (!style.steps) drag(V, { dt, loop, drive });
  }
  const carry = (from, to) => {
    const lifted = [from(0), to(0)].map(v => v[AT.air[0]]);
    return Math.abs(lifted[0] - lifted[1]) < 0.01 ? carryOver(from, to, quats) : carryOver(t => trueLegs(Float64Array.from(from(t))), t => trueLegs(Float64Array.from(to(t))), quats);
  };
  /** Actions a person needs in between: nobody lies down from standing at once. */
  const LEAVE = { back: 'get_up', ground: 'rise', seat: 'stand_up', prone: 'push_off', hands: 'step_down' }, ENTER = { back: 'lie_down', ground: 'sit_ground', seat: 'sit_down', prone: 'drop_down', hands: 'kick_up' };
  const HOLDING = { seat: 'sit', ground: 'sit_floor', back: 'lie' }, floor = s => s === 'back' || s === 'ground';
  const ends = def => def?.to || def?.stance || 'stand';
  /** Steps with the changes of posture a body needs between them. */
  function join(steps, { back = false } = {}) {
    const out = []; let now = 'stand';
    const go = to => { if (now === to || (floor(now) && floor(to))) return; if (now !== 'stand') out.push({ action: LEAVE[now] }); if (to !== 'stand') out.push({ action: ENTER[to] }); now = to; };
    steps.forEach((step, i) => {
      const def = step.pose ? humanPose(step.pose) : HUMAN_ACTIONS[step.action], from = def?.from || def?.stance || 'stand';
      if (def?.from && now !== 'stand' && ends(def) === 'stand') { out.push({ ...step, action: LEAVE[now] }); now = 'stand'; return; } // getting up, from wherever it is
      if (now !== 'stand' && from === 'stand' && def?.part && def.part !== 'full' && HOLDING[now]) { // hands are free while seated
        const seated = step.action === 'talk' && now === 'seat';
        out.push(seated ? { ...step, action: 'sit_talk' } : { ...step, action: HOLDING[now], pose: null, count: null, seconds: step.seconds || Math.max(1.6, def.loop ? 2.4 : (def.dur || 1.5) * (step.count || 1)), layers: [{ action: step.action, side: step.side, pose: step.pose }, ...(step.layers || [])] });
        return;
      }
      if (i || from !== ends(def) || steps.length > 1) go(from);
      out.push(step); now = ends(def);
    });
    if (back) go('stand');
    return out;
  }
  // Resting between actions is the recorded idle, breathing on.
  const rest = { dur: 0, real: true, sample: () => base };

  const resolve = id => (HUMAN_ACTIONS[id] ? id : HUMAN_ACTIONS[HUMAN_ALIASES[id]] ? HUMAN_ALIASES[id] : null);
  const partOfId = (id, pose) => (pose ? humanPose(pose) : HUMAN_ACTIONS[id])?.part || 'full';
  const loops = id => { const d = HUMAN_ACTIONS[id]; return !!(d?.loop || d?.gait || d?.gaitOver); };
  const torso = v => { const e = name => euler(v[AT[name][0]], v[AT[name][0] + 1], v[AT[name][0] + 2]); return qmul(e('hipR'), qmul(e('spine'), e('chest'))); };
  function layer(under, over, part, weight = 1, def = null) {
    if (def?.aim) { // a gun keeps its line however the body leans or turns
      const turn = qmul(qinv(torso(under)), torso(over)); over = Float64Array.from(over);
      for (const o of quats) qmul(turn, [over[o], over[o + 1], over[o + 2], over[o + 3]]).forEach((x, k) => { over[o + k] = x; });
      const h = AT.head[0]; over[h] = clamp(over[h] - under[AT.spine[0]] - under[AT.hipR[0]] + over[AT.spine[0]] + over[AT.hipR[0]], -50, 40);
    }
    return blendVectors(under, over, weight, quats, PARTS[part] || PARTS.arms);
  }
  const mix = (a, b, t) => blendVectors(a, b, t, quats);
  return { kind: 'humanoid', mirror: mirrorVector, resolve, partOfId, loops, travels: id => !!HUMAN_ACTIONS[id]?.gait, join, stays: def => ends(def) !== 'stand', available: () => Object.keys(HUMAN_ACTIONS).filter(id => !HUMAN_ACTIONS[id].bridge), rig, base, rest, build, finish, settle, soften: softContact, carry, layer, mix, solve, actions: HUMAN_ACTIONS, partOf: (def, side) => (side === 'left' && def.part === 'right' ? 'left' : side === 'left' && def.part === 'left' ? 'right' : def.part || 'arms') };
}
