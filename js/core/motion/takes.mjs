/**
 * Actions played from animator-made clips instead of key poses. The clip gives
 * the timing and the weight; moods, speed and energy reshape it afterwards.
 *
 *   clip   one name, or a list played one after another ([name, from, to])
 *   pace   share of the recorded ground speed
 *   grip   hands of its own (the recordings walk with closed fists)
 */
import { captured } from './captured.mjs';
import { AT, POSE_SIZE } from './human.mjs';
import { qmul, qinv, qnorm, rx, rz, slerp, clamp, fract, smooth, lerp } from './math.mjs';

export const TAKES = {
  idle: { clip: 'Idle_Loop' }, walk: { clip: 'Walk_Loop', grip: 'relax', cadence: 0.5 }, stroll: { clip: 'Walk_Formal_Loop', grip: 'relax', cadence: 0.5 },
  jog: { clip: 'Jog_Fwd_Loop', pace: 0.55, cadence: 0.25 }, run: { clip: 'Jog_Fwd_Loop', pace: 0.88, cadence: 0.25 }, sprint: { clip: 'Sprint_Loop', cadence: 0.25 },
  // Other ways of walking are the recorded walk, reshaped: its timing stays.
  sneak: { clip: 'Walk_Loop', cadence: 0.5, pace: 0.6, grip: 'claw', posture: { hip: [0, -0.19, -0.01], hipR: [8, 0, 0], spine: [17, 0, 0], head: [-20, 0, 0], shL: [4, 6], shR: [4, 6] }, gait: { elbow: 56, armAbd: 9, arm: 0.7, sway: 1.4 }, knee: 0.09 },
  march: { clip: 'Walk_Formal_Loop', cadence: 0.5, pace: 0.95, grip: 'fist', posture: { spine: [-3, 0, 0], chest: [-6, 0, 0], head: [3, 0, 0] }, gait: { arm: 1.9, sway: 0.6, bob: 1.2 }, knee: 0.3 },
  strut: { clip: 'Walk_Formal_Loop', cadence: 0.5, pace: 1.02, grip: 'relax', posture: { chest: [-7, 0, 0], shL: [-2, -5], shR: [-2, -5] }, gait: { width: -0.075, roll: 2.6, sway: 1.5, arm: 1.05, armAbd: 6 } },
  tiptoe: { clip: 'Walk_Loop', cadence: 0.4, pace: 0.5, grip: 'open', posture: { hip: [0, 0.05, 0], spine: [6, 0, 0], head: [-6, 0, 0], shL: [6, 0], shR: [6, 0] }, gait: { elbow: 62, armAbd: 15, arm: 0.45, bob: 1.3 }, toes: 34, knee: 0.07 },
  limp: { clip: 'Walk_Loop', cadence: 0.4, pace: 0.72, grip: 'relax', posture: { hip: [0, -0.02, 0], spine: [6, 0, 0] }, gait: { arm: 0.8, sway: 1.5 } },
  stairs: { clip: 'Walk_Loop', cadence: 0.4, pace: 0.62, grip: 'relax', posture: { hip: [0, -0.02, 0.04], hipR: [7, 0, 0], spine: [8, 0, 0], head: [-6, 0, 0] }, gait: { arm: 0.9, elbow: 14 }, knee: 0.17, rise: 0.21 },
  zombie: { clip: 'Walk_Loop', cadence: 0.6, pace: 0.42, grip: 'claw', posture: { hip: [0, -0.03, 0], spine: [12, 0, 8], head: [8, 0, 17], shL: [4, 6] }, gait: { sway: 2.2, roll: 2.4, bob: 1.3 }, limp: 0.75, arms: { armL: [80, 6, 0, 14], armR: [70, 10, 10, 26], wrist: [-42, 0, 0] } },
  drunk: { clip: 'Walk_Loop', cadence: 0.6, pace: 0.62, grip: 'relax', posture: { hip: [0, -0.03, 0], spine: [5, 0, 0], head: [7, 0, 0] }, gait: { sway: 2.8, roll: 2.4, width: 0.05, armAbd: 17, arm: 1.3 }, reel: 1 },
  carry_walk: { clip: 'Walk_Loop', cadence: 0.5, pace: 0.8, grip: 'hold', posture: { hip: [0, -0.02, 0.01], hipR: [-4, 0, 0], spine: [-6, 0, 0], head: [6, 0, 0] }, gait: { sway: 1.3 }, arms: { hands: { at: [0.16, -0.42, 0.55], pole: [0.9, -0.8, -0.3], palm: [-0.4, 1, 0], point: [-0.3, 0, 1] } } },
  crouch_idle: { clip: 'Crouch_Idle_Loop' }, crouch_walk: { clip: 'Crouch_Fwd_Loop', cadence: 0.5 }, push: { clip: 'Push_Loop', cadence: 0.5 },
  talk: { clip: 'Idle_Talking_Loop' }, torch: { mirror: true, clip: 'Idle_Torch_Loop' }, sit: { clip: 'Sitting_Idle_Loop' }, sit_talk: { clip: 'Sitting_Talking_Loop' }, sit_down: { clip: 'Sitting_Enter' }, stand_up: { clip: 'Sitting_Exit' }, drive: { clip: 'Driving_Loop' },
  jump: { clip: 'Jump' }, jump_start: { clip: 'Jump_Start' }, jump_loop: { clip: 'Jump_Loop' }, jump_land: { clip: 'Jump_Land' }, roll: { clip: 'Roll' }, death: { clip: 'Death01' },
  jab: { clip: 'Punch_Jab' }, cross: { clip: 'Punch_Cross' }, sword: { clip: 'Sword_Attack' }, sword_idle: { clip: 'Sword_Idle' }, interact: { clip: 'Interact' }, repair: { clip: 'Fixing_Kneeling' }, take: { clip: 'PickUp_Table' },
  aim: { clip: 'Pistol_Idle_Loop' }, shoot: { clip: 'Pistol_Shoot' }, reload: { clip: 'Pistol_Reload' }, hit: { clip: 'Hit_Chest' }, hit_head: { clip: 'Hit_Head' },
  spell: { clip: 'Spell_Simple_Enter+Spell_Simple_Shoot+Spell_Simple_Exit' }, spell_enter: { clip: 'Spell_Simple_Enter' }, spell_idle: { clip: 'Spell_Simple_Idle_Loop' }, spell_shoot: { clip: 'Spell_Simple_Shoot' }, spell_exit: { clip: 'Spell_Simple_Exit' },
  dance: { clip: 'Dance_Loop' }, swim: { clip: 'Swim_Fwd_Loop' }, swim_idle: { clip: 'Swim_Idle_Loop' },
};
const LINEAR = ['hip', 'hipR', 'spine', 'chest', 'head', 'shL', 'shR'];

// Progress of each foot through its swing, 0 while it is planted.
function swingOf(clip) {
  return clip.swings ||= ['footL', 'footR'].map(name => {
    const z = clip.frames.slice(0, -1).map(v => v[AT[name][0] + 2]), n = z.length, back = z.indexOf(Math.min(...z)), front = z.indexOf(Math.max(...z)), long = (front - back + n) % n;
    return u => { const x = fract(u) * n, t = (x - back + n) % n; return t < long ? t / long : 0; };
  });
}

const means = new Map();
/** Average pose of a clip: what its movement is measured from. */
export function meanOf(name) {
  if (!means.has(name)) {
    const { frames } = captured(name), n = frames.length - 1, out = new Float64Array(POSE_SIZE);
    for (let f = 0; f < n; f++) for (let k = 0; k < POSE_SIZE; k++) out[k] += frames[f][k] / n;
    for (const slot of ['armL', 'armR']) for (const o of [0, 4, 8]) { const i = AT[slot][0] + o, l = Math.hypot(out[i], out[i + 1], out[i + 2], out[i + 3]) || 1; for (let k = 0; k < 4; k++) out[i + k] /= l; }
    means.set(name, out);
  }
  return means.get(name);
}

const ADDED = ['elbow', 'armAbd', 'width'];
const combine = (a = {}, b = {}) => { const out = { ...a }; for (const [k, v] of Object.entries(b)) out[k] = ADDED.includes(k) ? (out[k] || 0) + v : (out[k] ?? 1) * v; return out; };

/** → { dur, loop, speed, cycles, sample(u) } in the units of this body. */
export function buildTake(take, { style, speed, tempo, unit, armClear, grips, seed, rand, limp = 0, gait, vector }) {
  const clip = captured(take.clip), mean = meanOf(take.clip), k = { stride: 1, tempo: 1, arm: 1, bob: 1, sway: 1, lift: 1, roll: 1, elbow: 0, width: 0, armAbd: 0, ...(gait ? combine(take.gait, style.gait) : {}) };
  limp = Math.max(limp, take.limp || 0);
  const held = take.arms ? vector(take.arms) : null, swings = gait ? swingOf(clip) : null;
  const vary = amount => (seed ? 1 + amount * (2 * rand() - 1) : 1);
  let { dur } = clip, stride = 1, cycles = 1;
  if (gait) {
    let ratio = speed > 0 ? clamp(speed / (clip.speed * unit), 0.12, 3) : take.pace || 1;
    // Moods are about how it moves, so a fixed ground speed keeps their cadence.
    const wanted = k.stride * vary(0.07), quick = k.tempo * vary(0.05);
    if (speed > 0) ratio /= wanted * quick;
    stride = wanted * ratio ** (1 - take.cadence); dur /= quick * ratio ** take.cadence;
    cycles = 2;
  } else dur /= style.tempo ** lerp(0.4, 1, smooth((dur - 0.8) / 1.2)) * vary(0.06); // a punch is as quick as an arm can be
  dur = dur * cycles / tempo;
  // Slow strides are lower and calmer than the recorded ones, quick ones bigger.
  const effort = gait ? clamp(stride ** 0.6, 0.45, 1.25) : 1;
  const arm = (gait ? k.arm * effort : style.amp) * vary(0.2), body = gait ? 1 : style.amp;
  const wide = Math.max(0, armClear - 5), grip = take.grip ? grips(take.grip) : null, over = style.grip ? grips(style.grip) : null;
  const phase = seed ? 0.02 * (2 * rand() - 1) : 0;
  const sample = u => {
    const v = clip.sample(clip.loop ? u * cycles : u), was = Float64Array.from(v), at = name => AT[name][0];
    for (const name of LINEAR) { const [o, n] = AT[name]; for (let i = o; i < o + n; i++) v[i] = mean[i] + (v[i] - mean[i]) * body; }
    if (gait) {
      const h = at('hip'), r = at('hipR');
      v[h] = mean[h] + (was[h] - mean[h]) * k.sway; v[h + 1] = mean[h + 1] * lerp(1, effort, 0.5) + (was[h + 1] - mean[h + 1]) * k.bob * effort;
      v[r + 1] = mean[r + 1] + (was[r + 1] - mean[r + 1]) * effort; v[r + 2] = mean[r + 2] + (was[r + 2] - mean[r + 2]) * k.roll;
      const s = at('spine'); v[s + 1] = mean[s + 1] + (was[s + 1] - mean[s + 1]) * effort; v[s + 2] = mean[s + 2] + (was[s + 2] - mean[s + 2]) * k.roll;
      for (const [name, side] of [['footL', 1], ['footR', -1]]) {
        const o = at(name), weak = name === 'footR' ? limp : 0, reach = stride * (1 - 0.35 * weak), swing = smooth(was[o + 1] / 0.1);
        v[o + 2] = was[o + 2] * reach; v[o] += side * k.width;
        v[o + 1] = was[o + 1] * lerp(1, k.lift * (1 - 0.6 * weak), swing) * lerp(1, effort, swing);
        v[o + 3] = was[o + 3] * lerp(1, effort, 0.8);
      }
      ['footL', 'footR'].forEach((name, i) => {
        const o = at(name), w = swings[i](u * cycles), up = 0.5 - 0.5 * Math.cos(2 * Math.PI * w ** 0.8), planted = 1 - smooth(w / 0.12) * smooth((1 - w) / 0.12);
        if (take.knee) { v[o + 1] += take.knee * up * k.lift; v[o + 3] *= 1 - 0.5 * up; }
        if (take.rise) { const s = w > 0 ? smooth(w * 1.25) : clamp(0.5 + was[o + 2] / clip.speed / clip.dur / 1.1, 0, 1); v[o + 1] += take.rise * s; if (v[o + 3] < 0) v[o + 3] *= 0.2; }
        if (take.toes) v[o + 3] = lerp(Math.max(v[o + 3], 0) * 0.35 + take.toes, v[o + 3] * 0.6 + take.toes * 0.7, 1 - planted);
      });
      if (take.reel) { const a = Math.sin(2 * Math.PI * u), b = Math.cos(2 * Math.PI * u + 0.6), c = Math.sin(4 * Math.PI * u + 1); v[h] += 0.05 * a; v[h + 2] += 0.03 * b; v[s] += 5 * b; v[s + 2] -= 8 * a + 3 * c; v[at('head')] += 5 * c; v[at('head') + 2] += 9 * a; v[at('head') + 1] += 7 * b; }
      if (limp) { const o = at('footR'), load = 1 - smooth(was[o + 1] / 0.05), front = smooth(0.5 - was[o + 2]); v[h + 1] -= 0.05 * limp * load * front; v[h] += 0.03 * limp * load; v[r + 2] += 4 * limp * load; }
    }
    for (const [name, add] of Object.entries(take.posture || {})) add.forEach((x, i) => { v[at(name) + i] += x; });
    for (const [name, side] of [['armL', 1], ['armR', -1]]) {
      const o = at(name), get = (from, i) => [from[o + i], from[o + i + 1], from[o + i + 2], from[o + i + 3]], mU = get(mean, 0), mF = get(mean, 4), mH = get(mean, 8);
      const rel = (m, q) => slerp([0, 0, 0, 1], qmul(qinv(m), q), arm);
      let U = qmul(mU, rel(mU, get(was, 0)));
      const lower = qmul(qinv(mU), mF), palm = qmul(qinv(mF), mH);
      const bend = qmul(qinv(lower), qmul(qinv(get(was, 0)), get(was, 4))), hand = qmul(qinv(palm), qmul(qinv(get(was, 4)), get(was, 8)));
      const down = 1 - 2 * (U[0] * U[0] + U[2] * U[2]), hanging = smooth((down - 0.35) / 0.4); // cosine of the arm against the body
      const out = (wide + k.armAbd) * hanging;
      if (out) U = qmul(rz(side * out), U);
      let F = qmul(qmul(U, lower), slerp([0, 0, 0, 1], bend, arm));
      if (held) { // carried in place, still shaken by the steps
        const o2 = o; for (const j of [0, 4, 8]) { const q = [held[o2 + j], held[o2 + j + 1], held[o2 + j + 2], held[o2 + j + 3]], m = [mU, mF, mH][j / 4], w = get(was, j); qnorm(qmul(q, slerp([0, 0, 0, 1], qmul(qinv(m), w), 0.12))).forEach((x, i) => { v[o2 + j + i] = x; }); }
        continue;
      }
      if (k.elbow) F = qmul(F, rx(-k.elbow * hanging));
      const H = qmul(qmul(F, palm), slerp([0, 0, 0, 1], hand, Math.min(arm, 1.3)));
      [...qnorm(U), ...qnorm(F), ...qnorm(H)].forEach((x, i) => { v[o + i] = x; });
    }
    // The recorded actor was a little taller or shorter: shoes meet this floor.
    if (v[at('air')] < 0.5) for (const name of ['footL', 'footR']) { const y = at(name) + 1; v[y] = v[y] <= 0 ? 0 : gait ? v[y] : v[y] * smooth((v[y] - 0.03) / 0.07); }
    for (const name of ['gripL', 'gripR']) if (over || grip) (over || grip).forEach((x, i) => { v[at(name) + i] = x + (over ? 0 : 0.12 * (was[at(name) + i] - mean[at(name) + i])); });
    return v;
  };
  return { dur, sample: phase && clip.loop ? u => sample(u + phase) : sample, cycles: gait ? cycles : undefined, speed: gait ? clip.speed * unit * stride * cycles / dur * clip.dur : undefined, clip };
}
