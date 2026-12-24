/**
 * What animals (and things) do. `make(R)` receives the body: plan, legs, unit
 * (leg length, metres), tail, wings, heaviness. Tempo follows pendulum
 * physics: a mouse steps faster than a horse without being told.
 */
import { TAU, clamp, fract, lerp, smooth, pulse } from './math.mjs';
import { leap } from './timeline.mjs';

const sin = (u, k = 1, o = 0) => Math.sin(TAU * (k * u - o)), cos = (u, k = 1, o = 0) => Math.cos(TAU * (k * u - o));
const wag = (u, k, amp) => [amp * sin(u, k), amp * cos(u, k)]; // a wave that travels outwards
const time = (unit, froude) => Math.sqrt(clamp(unit, 0.06, 5) / (9.81 * froude));
const slow = R => lerp(0.8, 1.25, R.heavy); // big bodies take longer
const ALL = null, LEGGED = ['quadruped', 'bird', 'multiped'], LAND = [...LEGGED, 'serpent'], LIVING = [...LAND, 'fish'];

// ── Gaits ────────────────────────────────────────────────────────────────
const phases = {
  walk: l => (l.hind ? (l.side < 0 ? 0 : 0.5) : l.side < 0 ? 0.25 : 0.75),
  trot: l => ((l.hind ? 1 : -1) * l.side > 0 ? 0 : 0.5),
  gallop: l => (l.hind ? (l.side < 0 ? 0 : 0.11) : l.side < 0 ? 0.42 : 0.55),
  two: l => (l.side < 0 ? 0 : 0.5),
  many: l => fract((l.row % 2 ? 0.5 : 0) + (l.side < 0 ? 0 : 0.5) + 0.05 * l.row),
};

/** Foot path over a cycle: planted feet move exactly with the ground. */
function step(q, { duty, stride, lift, droop, reach = 1 }) {
  const half = stride * duty / 2;
  if (q < duty) { const s = q / duty; return { z: half * (1 - 2 * s) * reach, y: 0, pitch: droop * 0.5 * smooth((s - 0.72) / 0.28) }; }
  const w = (q - duty) / (1 - duty), w2 = w * w, w3 = w2 * w, m = -Math.min(stride * (1 - duty), 1.1), m1 = -Math.min(stride * (1 - duty), 2.2); // the paw trails a little, never out of reach, and lands at the speed of the ground
  const z = (2 * w3 - 3 * w2 + 1) * -half + (w3 - 2 * w2 + w) * m + (-2 * w3 + 3 * w2) * half + (w3 - w2) * m1;
  return { z: z * reach, y: lift * Math.sin(Math.PI * w ** 0.8), pitch: droop * (0.5 + 0.8 * Math.sin(Math.PI * Math.min(w * 1.25, 1))) * (1 - smooth((w - 0.7) / 0.3)) };
}

function gait(R, g) {
  const k = { stride: 1, bob: 1, lift: 1, sway: 1, arm: 1, ...R.gait };
  let stride = g.stride * k.stride * R.jitter(0.06), dur = stride * k.stride ** -0.5 * time(R.unit, g.froude); // small steps are quicker, not frantic
  if (R.speed > 0) { const r = clamp(R.speed * dur / (stride * R.unit), 0.25, 4); stride *= Math.sqrt(r); dur /= Math.sqrt(r); }
  const reach = 2 * 0.8 * R.give / g.duty;
  if (stride > reach) { dur *= (reach / stride) ** 0.6; stride = reach; } // legs already spread wide take short, quick steps
  const turn = (R.dir ?? 0) * Math.PI / 180, fz = Math.cos(turn), fx = Math.sin(turn), phase = phases[g.phase], crouch = g.crouch || 0;
  return { loop: true, cycles: g.cycles || 2, dur, speed: stride * R.unit / dur, base: g.base,
    sample: (u, whole) => {
      const pose = g.body(u, whole, k), bend = pose.hip || [0, 0, 0];
      return { ...pose, hip: [bend[0], bend[1] - crouch, bend[2]],
        leg: l => {
          const weak = R.limp && l.side > 0 && (l.front || l.rows === 1) ? R.limp : 0;
          const f = step(fract(u + phase(l)), { duty: g.duty, stride, lift: (l.hind ? 0.8 : 1) * g.lift * k.lift * (1 - 0.6 * weak), droop: g.droop ?? 40, reach: 1 - 0.4 * weak });
          return { at: [fx * f.z + l.side * (g.width || 0), f.y, fz * f.z], pitch: f.pitch };
        } };
    } };
}

const tailRest = R => (R.tail ? { tail: [6, 0, 0] } : {});
const swingTail = (R, u, k, amp) => (R.tail ? { tailWave: wag(u, k, amp) } : {});

// Lizards and crocodiles do not gallop: diagonal pairs and a body that snakes.
const snake = R => clamp(1.7 * R.give, 0.35, 1) / R.lever;
const bowed = (R, angle) => Math.min(angle * (0.45 + 0.55 * R.room), R.bowMost ?? 90); // chest down, as far as belly and elbows let it
const sprawled = R => gait(R, { phase: 'trot', stride: 2.7, froude: 1.5, duty: 0.42, lift: 0.3, droop: 30, body: (u, w, k) => ({ hip: [0, 0.03 + 0.02 * k.bob * cos(u, 2, 0.2), 0], hipR: [0, 13 * snake(R) * sin(u, 1, 0.1), 2 * sin(u)],
  spine: [0, -24 * snake(R) * sin(u, 1, 0.12), 0], neck: [-6, 8 * sin(u, 1, 0.15), 0], head: [2, 6 * sin(u, 1, 0.2), 0], level: 0.5, ...swingTail(R, u, 1, 26) }) });

const GAITS = {
  walk: {
    quadruped: R => gait(R, { phase: 'walk', stride: 1.5, froude: 0.24, duty: 0.65, lift: 0.13, body: (u, w, k) => ({
      hip: [0.018 * k.sway * sin(u, 1, 0.08), -0.012 + 0.012 * k.bob * cos(u, 2, 0.08), 0], hipR: [0.8 * cos(u, 2, 0.2), 3.5 * sin(u, 1, 0.2), 3 * k.sway * sin(u, 1, 0.1)],
      spine: [-0.8 * cos(u, 2, 0.2), -6 * sin(u, 1, 0.2), -4 * k.sway * sin(u, 1, 0.12)], neck: [-2 + 3.5 * k.bob * cos(u, 2, 0.3), 2.5 * sin(u, 1, 0.25), 0], head: [2 - 3 * k.bob * cos(u, 2, 0.34), 0, 0], level: 0.35, ...swingTail(R, u, 1, 13) }) }),
    bird: R => gait(R, { phase: 'two', stride: 1.35, froude: 0.2 - 0.05 * R.heavy, duty: 0.6, lift: 0.22, droop: 55, body: (u, w, k) => {
      const nod = R.neckLength > 0.25 && R.heavy < 0.45 ? smooth(0.5 + 0.7 * sin(u, 2)) : 0.5; // small birds hold the head still, then thrust it
      return { hip: [0.035 * k.sway * -sin(u, 1, 0.05), -0.02 + 0.016 * k.bob * cos(u, 2, 0.12), 0], hipR: [1.5 * cos(u, 2, 0.2), 5 * sin(u, 1, 0.15), -4 * k.sway * sin(u, 1, 0.05)],
        spine: [0, -5 * sin(u, 1, 0.15), 4 * k.sway * sin(u, 1, 0.05)], neck: [-9 + 18 * nod, 0, 0], head: [9 - 18 * nod, 0, 0], level: 0.6, ...swingTail(R, u, 1, 12) }; } }),
    multiped: R => gait(R, { phase: 'many', stride: 0.95, froude: 0.18, duty: 0.6, lift: 0.2, droop: 0, body: (u, w, k) => ({ hip: [0.012 * sin(u), 0.012 * k.bob * cos(u, 2), 0], hipR: [0.8 * cos(u, 2), 2 * sin(u), 1.2 * sin(u, 1, 0.1)], neck: [1.5 * sin(u, 2), 0, 0], limbs: { wave: wag(u, 1, 9) }, ...swingTail(R, u, 1, 5) }) }),
  },
  trot: {
    quadruped: R => gait(R, { phase: 'trot', stride: 2.3, froude: 0.85, duty: 0.42, lift: 0.2, droop: 50, body: (u, w, k) => ({ hip: [0, -0.02 - 0.034 * k.bob * cos(u, 2, 0.215), 0], hipR: [1.2 * cos(u, 2, 0.1), 2 * sin(u, 1, 0.1), 0], spine: [-1.2 * cos(u, 2, 0.1), -4 * sin(u, 1, 0.1), 0], neck: [-5, 0, 0], head: [5 + 1.6 * cos(u, 2, 0.3), 0, 0], level: 0.5, tail: [14, 0, 0], ears: 0, ...swingTail(R, u, 1, 9) }) }),
  },
  run: {
    quadruped: R => { const flex = lerp(1.25, 0.55, R.heavy); if (R.sprawl) return sprawled(R); return gait(R, { phase: 'gallop', stride: 3.9, froude: lerp(3.1, 2.6, R.heavy), duty: 0.26, lift: 0.26, droop: 62, body: (u, w, k) => {
      const gather = cos(u, 1, 0.86), rock = cos(u, 1, 0.56);
      return { hip: [0, -0.05 + 0.05 * k.bob * cos(u, 1, 0.84) + 0.018 * cos(u, 2, 0.3), 0], hipR: [4.5 * rock - 9 * flex * gather, 0, 1.5 * sin(u)], spine: [17 * flex * gather, 0, 0], neck: [10 - 4 * rock - 7 * flex * gather, 0, 0], head: [-6, 0, 0], level: 0.55, tail: [20 + 12 * cos(u, 1, 0.95), 0, 0], ...swingTail(R, u, 1, 6), ear: { fwd: -34, wave: wag(u, 1, 6) }, wings: null }; } }); },
    bird: R => gait(R, { phase: 'two', stride: lerp(2.9, 2.6, R.heavy), froude: lerp(1.6, 1.0, R.heavy), duty: 0.38, lift: 0.36, droop: 70, crouch: 0.05, body: (u, w, k) => ({ hip: [0, 0.03 * k.bob * cos(u, 2, 0.45), 0], hipR: [7 + 2 * cos(u, 2, 0.2), 6 * sin(u, 1, 0.1), 0], spine: [0, -7 * sin(u, 1, 0.1), 0], neck: [4, 0, 0], head: [-6, 0, 0], level: 0.75, tail: [10 + 4 * cos(u, 2), 0, 0], ...swingTail(R, u, 1, 9) }) }),
    multiped: R => gait(R, { phase: 'many', stride: 1.35, froude: 0.55, duty: 0.5, lift: 0.2, droop: 0, body: (u, w, k) => ({ hip: [0.01 * sin(u), 0.02 * k.bob * cos(u, 2), 0], hipR: [2 + 1.5 * cos(u, 2), 3 * sin(u), 2 * sin(u, 1, 0.1)], limbs: { fwd: -18, wave: wag(u, 1, 12) } }) }),
  },
  sneak: {
    quadruped: R => gait(R, { phase: 'walk', stride: 1.15, froude: 0.07, duty: 0.72, lift: 0.17, crouch: 0.27, body: (u, w, k) => ({ hip: [0.012 * sin(u, 1, 0.08), 0.008 * cos(u, 2), 0], hipR: [0, 4 * sin(u, 1, 0.2), 4 * sin(u, 1, 0.1)], spine: [2, -7 * sin(u, 1, 0.2), -5 * sin(u, 1, 0.12)], neck: [20, 3 * sin(u, 1, 0.3), 0], head: [-18, 0, 0], level: 0.7, tail: [-14, 0, 0], ...swingTail(R, u, 1, 11), ear: { fwd: -20 } }) }),
    bird: R => gait(R, { phase: 'two', stride: 1.1, froude: 0.07, duty: 0.7, lift: 0.3, crouch: 0.2, body: u => ({ hip: [0.02 * -sin(u), 0.01 * cos(u, 2), 0], hipR: [10, 5 * sin(u, 1, 0.1), 0], spine: [2, -5 * sin(u, 1, 0.1), 0], neck: [8, 0, 0], head: [-18, 0, 0], level: 0.8, ...swingTail(R, u, 1, 8) }) }),
    multiped: R => gait(R, { phase: 'many', stride: 0.7, froude: 0.05, duty: 0.7, lift: 0.26, droop: 0, crouch: 0.16, body: u => ({ hip: [0, 0.008 * cos(u, 2), 0], hipR: [4, 1.5 * sin(u), 0], limbs: { wave: wag(u, 1, 14) } }) }),
  },
};
const planned = table => R => (table[R.plan] || table.quadruped || Object.values(table)[0])(R);

// Bodies without legs travel on a wave.
const slither = (R, { amp, waves, froude, up = 0 }) => { const unit = Math.max(R.length, 0.05), T = Math.sqrt(unit / 9.81 / froude) * R.jitter(0.08); return { loop: true, cycles: 2, dur: T, speed: unit * 0.6 / T, base: { floor: 1 }, sample: u => ({ bodyWave: [amp * sin(u), amp * cos(u)], neck: [-up, 0, 0], head: [up * 0.8, -amp * 0.55 * sin(u, 1, 0.02), 0], level: 0.6 }) }; };
const swim = (R, { amp, beat, pitch = 0, bob = 0.02 }) => { const T = clamp(beat * Math.sqrt(Math.max(R.length, 0.05)), 0.3, 2.6) * R.jitter(0.08); return { loop: true, cycles: 2, dur: T, speed: R.length * 0.75 / T, sample: u => ({ hip: [0, bob * sin(u, 1, 0.2), 0], hipR: [pitch, 0, 1.5 * sin(u)], bodyWave: [amp * sin(u), amp * cos(u)], fin: { up: -6, fwd: -10, wave: wag(u, 1, 16) } }) }; };
const flap = (R, { dur, power, up = 6, pitch = 0, bob = 0.12, speed = 0, height = 0.6 }) => ({ loop: true, cycles: 2, dur, speed, base: { air: 1 }, sample: u => { const a = power * sin(u), b = power * cos(u); return { hip: [0, height - bob * sin(u, 1, 0.02), 0], hipR: [pitch + 2 * cos(u), 0, 0], neck: [-pitch * 0.5 - 2 * cos(u), 0, 0], head: [-pitch * 0.4, 0, 0], level: 0.6, wings: { open: 1, beat: [a, b], up, sweep: 8 * cos(u), twist: -12 * cos(u) }, tail: [-4 + 5 * cos(u), 0, 0], feet: { free: [-34, 4, 0.75] } }; } });
const wingTime = R => clamp(0.95 * Math.sqrt(Math.max(...R.flying.map(w => w.length), 0.02)), 0.14, 1.5);

const loop = (dur, keys, more) => R => ({ loop: true, dur: dur * slow(R), keys, ...more });
const once = (dur, keys, more) => R => ({ dur: dur * slow(R), keys, ...more });
const swell = (dur, sample, more) => R => ({ loop: true, dur: dur * slow(R), sample: (u, w) => sample(u, R, w), ...more });

// Postures come from the body: the rump sits on the ground, chest on straight
// forelegs; lying, trunk and legs rest along the floor.
const SIT = R => {
  const drop = -(R.hipHeight - 0.8 * R.rump), rise = R.sitRise ?? Math.asin(clamp((0.96 * R.foreFull - (R.hipHeight + drop) - (R.foreY - R.hipHeight)) / Math.max(R.foreZ, 0.2), 0, 0.74)) * 57.3;
  return { hip: [0, drop / R.room, 0.02], hipR: [-rise / R.lever, 0, 0], spine: [6, 0, 0], neck: [0.3 * rise, 0, 0], head: [6, 0, 0], level: 0.8, hind: { at: [0, 0, 0.4], tuck: 2 }, front: { at: [0, 0, clamp(R.foreZ * (Math.cos(rise / 57.3) - 1) + 0.1, -0.25, 0.05)] }, tail: [24, 0, 0] };
};
const LIE = R => (R.sprawl || R.plan === 'multiped' ? { hip: [0, -0.5, 0], floor: 1, level: 0.5, tail: [-4, 14, 0] } : { hip: [0, -(R.hipHeight - R.rump), 0], floor: 1, hipR: [R.lieTilt, 0, 0], neck: [-4 - R.lieTilt, 0, 0], level: 0.6, feet: { tuck: 1 }, tail: [-6, 24, 0] });
const stoop = (R, keys) => keys.map(([t, k]) => [t, typeof k !== 'number' ? k : R.plan === 'quadruped' ? part(SIT(R), k) : part(PERCH, k)]);
const part = (pose, k) => Object.fromEntries(Object.entries(pose).map(([name, v]) => [name, Array.isArray(v) ? v.map(x => x * k) : typeof v === 'number' ? v * k : v?.at ? { ...v, at: v.at.map(x => x * k), tuck: (v.tuck || 0) * k * k } : v]));
const LOW = R => ({ hip: [0, -(R.hipHeight - R.rump) * 0.8 / R.room, 0], neck: [6, 0, 0], head: [-4, 0, 0], level: 0.6, tail: [-4, 8, 0] }); // folded, about to touch down
// From lying to standing: chest first, then the haunches.
const RISE = R => (R.plan !== 'quadruped' || R.sprawl ? [[0, LIE(R)], [0.3, LOW(R)], [1, {}]]
  : [[0, LIE(R)], [0.14, { ...LIE(R), neck: [-18, 0, 0], front: { tuck: 0.5, at: [0, 0, 0.36] } }], [0.4, { ...SIT(R), hipR: [SIT(R).hipR[0] * 0.75, 0, 0], neck: [18, 0, 0], front: { at: [0, 0, 0.2] } }], [0.66, { hip: [0, SIT(R).hip[1] * 0.42, 0.1], hipR: [2, 0, 0], neck: [12, 0, 0], head: [-6, 0, 0], front: { at: [0, 0, 0.14] }, hind: { at: [0, 0, 0.22] } }], [0.86, { hip: [0, -0.03, 0.02], hipR: [1, 0, 0], front: { at: [0, 0, 0.05] }, hind: { at: [0, 0, 0.08] } }], [1, {}]]);
const PERCH = { hip: [0, -0.5, 0], hipR: [-4, 0, 0], level: 0.6, tail: [4, 0, 0] };
const SIDE = { air: 1, floor: 1, hipR: [0, 0, 86], spine: [6, 0, 0], neck: [6, 0, 0], head: [6, 0, 0], tail: [-10, 0, 0], feet: { free: [6, 0, 0.22] } };
const FLIP = { air: 1, floor: 1, feet: { free: [-14, 0, 0.6] }, tail: [0, 10, 0] };
const BACK = { air: 1, floor: 1, hipR: [0, 0, 176], feet: { free: [18, 26, 0.9] }, limbs: { curl: 20 } };
const COIL = { hip: [0, -0.24, -0.1], hipR: [2, 0, 0], neck: [6, 0, 0], head: [-6, 0, 0], level: 0.7 };
const REAR = { hip: [0, -0.14, -0.12], hipR: [-50, 0, 0], spine: [-4, 0, 0], neck: [22, 0, 0], head: [16, 0, 0], level: 0.5, front: { free: [26, 4, 0.85] }, tail: [26, 0, 0] };
const mouth = R => (R.plan === 'bird' ? 70 : 0);
const isBird = R => R.plan === 'bird', many = R => R.plan === 'multiped', legless = R => !R.legs.length;

export const CREATURE_ACTIONS = {
  // ── Moving ──────────────────────────────────────────────────────────────
  walk: { plans: LAND.concat('fish', 'object'), make: R => (R.plan === 'serpent' ? slither(R, { amp: 34, waves: 1, froude: 0.05 }) : R.plan === 'fish' ? swim(R, { amp: 15, beat: 1.35 }) : R.plan === 'object' ? hop(R, 0.62, 0.7) : planned(GAITS.walk)(R)) },
  trot: { plans: ['quadruped'], make: planned(GAITS.trot) },
  run: { plans: LAND.concat('fish', 'object'), make: R => (R.plan === 'serpent' ? slither(R, { amp: 42, waves: 1, froude: 0.24 }) : R.plan === 'fish' ? swim(R, { amp: 23, beat: 0.62, bob: 0.01 }) : R.plan === 'object' ? hop(R, 0.42, 1.1) : planned(GAITS.run)(R)) },
  sneak: { plans: LAND, make: R => (R.plan === 'serpent' ? slither(R, { amp: 22, waves: 1, froude: 0.014 }) : planned(GAITS.sneak)(R)) },
  fly: { wings: true, make: R => flap(R, { dur: wingTime(R), power: 38, pitch: isBird(R) ? 4 : 2, speed: 9 * R.unit ** 0.5, height: 0.7 }) },
  hover: { wings: true, make: R => flap(R, { dur: wingTime(R) * 0.7, power: 44, pitch: -34, bob: 0.07, height: 0.8 }) },
  glide: { wings: true, make: R => ({ loop: true, dur: 3.2, speed: 9 * R.unit ** 0.5, base: { air: 1 }, sample: u => ({ hip: [0, 0.7 + 0.05 * sin(u), 0], hipR: [3, 3 * sin(u), 7 * sin(u, 1, 0.1)], level: 0.7, wings: { open: 1, up: 9 + 1.5 * sin(u, 3), twist: 3 * sin(u, 2) }, feet: { free: [-36, 3, 0.75] }, tail: [0, 6 * sin(u), 0] }) }) },
  flap: { wings: true, make: R => ({ loop: true, dur: wingTime(R) * 0.8, cycles: 3, sample: u => ({ hip: [0, 0.03 * cos(u), 0], hipR: [isBird(R) ? -20 : -6, 0, 0], neck: [8, 0, 0], wings: { open: 1, beat: [40 * sin(u), 40 * cos(u)], up: 16 } }), part: 'wings' }) },

  // ── Being there ─────────────────────────────────────────────────────────
  idle: { rest: R => ({ ...tailRest(R), ...(R.plan === 'serpent' ? { floor: 1 } : {}) }), make: R => (R.plan === 'fish' ? { ...swim(R, { amp: 5.5, beat: 2.6, bob: 0.04 }), speed: 0, cycles: 2 }
    : R.plan === 'serpent' ? { loop: true, dur: 4.5, base: { floor: 1 }, sample: u => ({ bodyWave: [7 * sin(u), 7 * cos(u)], neck: [-9 - 3 * sin(u), 5 * sin(u, 1, 0.2), 0], head: [8, 8 * sin(u, 1, 0.3), 0], tailWave: wag(u, 3, 5) }) }
      : R.plan === 'object' ? { loop: true, dur: 2.6, base: { floor: 1 }, sample: u => ({ size: [1 - 0.016 * sin(u), 1 + 0.03 * sin(u), 1 - 0.016 * sin(u)], spine: [1.2 * sin(u, 1, 0.15), 0, 1.6 * sin(u, 1, 0.1)] }) }
        : { loop: true, dur: 4.2 * slow(R), sample: u => ({ hip: [0.014 * sin(u), 0.004 * sin(u, 2), 0], hipR: [0, 1.4 * sin(u, 1, 0.1), 1.3 * sin(u)], spine: [0, -1.4 * sin(u, 1, 0.1), -1.3 * sin(u)], neck: [-2 + 3 * sin(u, 1, 0.15), 6 * sin(u, 1, 0.3), 0], head: [2, 7 * pulse(u, 0.7, 0.18) - 5 * pulse(u, 0.25, 0.15), 0], tail: [6, 0, 0], ...swingTail(R, u, 2, 9), ear: { fwd: 16 * pulse(u, 0.62, 0.05) - 10 * pulse(u, 0.3, 0.04) }, limbs: { wave: wag(u, 2, 7) } }) }) },
  crouch: { plans: LAND, make: R => (legless(R) ? CREATURE_ACTIONS.idle.make(R) : { loop: true, dur: 2.6 * slow(R), sample: u => ({ hip: [0, -0.3 + 0.006 * sin(u, 2), 0], hipR: [0, 2 * sin(u), 0], spine: [2, -2 * sin(u), 0], neck: [18, 4 * sin(u, 1, 0.2), 0], head: [-16, 0, 0], level: 0.7, tail: [-10, 0, 0], ...swingTail(R, u, 2, 14), ear: { fwd: -16 } }) }) },
  sit: { plans: ['quadruped', 'bird', 'multiped'], make: R => (R.plan === 'quadruped' ? { loop: true, dur: 4 * slow(R), glide: true, sample: u => { const S = SIT(R); return ({ ...S, neck: [S.neck[0] + 2 * sin(u), 5 * sin(u, 1, 0.2), 0], ...swingTail(R, u, 3, 12), ear: { fwd: 14 * pulse(u, 0.4, 0.05) } }); } } : { loop: true, dur: 4 * slow(R), sample: u => ({ ...PERCH, hip: [0, -0.52 + 0.006 * sin(u, 2), 0], head: [0, 14 * sin(u, 1, 0.2), 0] }) }), stance: 'sit' },
  lie: { plans: LAND, make: R => ({ loop: true, dur: 4.6 * slow(R), base: legless(R) ? { floor: 1 } : LIE(R), sample: u => (legless(R) ? { coil: 1 - 0.008 * (1 + sin(u)), neck: [-9 + 2 * sin(u), 7 * sin(u, 1, 0.2), 0], head: [6, 6 * sin(u, 1, 0.3), 0] } : { neck: [-6 - R.lieTilt + 2 * sin(u), 8 * sin(u, 1, 0.2), 0], head: [2, 6 * sin(u, 1, 0.3), 0], ear: { fwd: 14 * pulse(u, 0.4, 0.05) } }) }), stance: 'lie' },
  sleep: { plans: LIVING, make: R => ({ loop: true, dur: 5.2 * slow(R), base: R.plan === 'fish' ? {} : legless(R) ? { floor: 1 } : { ...LIE(R), level: 0 }, sample: u => ({ snout: legless(R) || isBird(R) ? 0 : 1, lift: legless(R) ? 0 : 0.008 + 0.008 * sin(u), neck: isBird(R) ? [-20, 60, 0] : [0, 20, 0], head: isBird(R) ? [30, 46, 0] : [0, 14, 5], spine: [1.4 * sin(u), 5, 0], tail: [-8, 46, 0], ear: { fwd: -14 }, ...(legless(R) ? { neck: [0, 0, 0], head: [0, 0, 0], ...(R.plan === 'fish' ? { bodyWave: [3 * sin(u), 3 * cos(u)] } : { coil: 1 - 0.012 * (1 + sin(u)), spine: [0, 0, 0], tail: [0, 0, 0] }) } : {}) }) }), stance: 'lie' },
  coil: { plans: ['serpent'], stance: 'lie', make: R => ({ ...once(2.3, [[0, { floor: 1 }], [0.5, { floor: 1, coil: 0.5, neck: [-6, 0, 0], head: [4, 0, 0] }], [1, { floor: 1, coil: 0.99, neck: [-9, 0, 0], head: [6, 0, 0] }]])(R), hold: true }) },
  uncoil: { plans: ['serpent'], bridge: true, make: once(1.5, [[0, { floor: 1, coil: 0.99, neck: [-9, 0, 0], head: [6, 0, 0] }], [0.55, { floor: 1, coil: 0.42, neck: [-5, 0, 0], head: [4, 0, 0] }], [1, { floor: 1 }]]) },
  sit_down: { plans: LEGGED, to: 'sit', make: R => ({ ...once(0.95, stoop(R, [[0, {}], [0.42, 0.45], [1, 1]]))(R), hold: true }) },
  lie_down: { plans: LEGGED, to: 'lie', make: R => ({ ...once(lerp(1.5, 2.6, R.heavy), R.plan !== 'quadruped' || R.sprawl ? [[0, {}], [0.7, LOW(R)], [1, LIE(R)]]
    : R.heavy > 0.45 ? [[0, {}], [0.2, { hip: [0, -0.05, -0.05], hipR: [9, 0, 0], neck: [16, 0, 0], front: { at: [0, 0, -0.08] } }], [0.42, { hip: [0, -0.1, 0.02], hipR: [24, 0, 0], neck: [-14, 0, 0], frontL: { tuck: 1 }, frontR: { tuck: 0.9 } }], [0.7, { ...LOW(R), hipR: [9, 0, 0], neck: [-8, 0, 0], front: { tuck: 1 }, hind: { at: [0, 0, 0.26] } }], [0.88, LIE(R)], [1, LIE(R)]]
      : [[0, {}], [0.34, SIT(R)], [0.5, { ...SIT(R), hipR: [SIT(R).hipR[0] * 0.72, 0, 0], front: { at: [0, 0, 0.16] } }], [0.78, { ...LOW(R), hipR: [-4, 0, 0], front: { at: [0, 0, 0.42] }, hind: { at: [0, 0, 0.34] } }], [0.92, LIE(R)], [1, LIE(R)]])(R), hold: true }) },
  get_up: { plans: LEGGED, from: 'lie', make: R => once(lerp(1.3, 2.2, R.heavy), RISE(R))(R) },
  roll_over: { plans: LEGGED, from: 'dead', to: 'lie', bridge: true, make: R => ({ ...once(lerp(1.5, 2.3, R.heavy), R.sprawl ? [[0, { ...FLIP, hipR: [0, 0, 179], feet: { free: [-26, 0, 0.85] } }], [0.3, { ...FLIP, hipR: [0, 0, 172] }], [0.52, { ...FLIP, hipR: [0, 0, 112] }], [0.72, { ...FLIP, hipR: [0, 0, 28] }], [1, LIE(R)]]
    : many(R) ? [[0, { ...BACK, hipR: [0, 0, 180], feet: { free: [40, 0, 1.25] } }], [0.3, { ...BACK, hipR: [0, 0, 174], feet: { free: [34, 0, 0.6] } }], [0.52, { ...BACK, hipR: [0, 0, 110], feet: { free: [20, 0, 0.3] } }], [0.72, { ...BACK, hipR: [0, 0, 26], feet: { free: [18, 0, 0.3] } }], [1, LIE(R)]]
      : [[0, SIDE], [0.25, { ...SIDE, neck: [-12, 0, 8], feet: { free: [14, 4, 0.4] } }], [1, LIE(R)]])(R), hold: true }) },
  look_up: { plans: LEGGED, bridge: true, make: R => once(0.62, [[0, {}], [0.5, { neck: [-6, 0, 0] }], [1, {}]])(R) },
  sit_up: { plans: LEGGED, from: 'sit', bridge: true, make: R => once(0.8, R.plan === 'quadruped' ? [[0, SIT(R)], [0.4, { hip: [0, SIT(R).hip[1] * 0.5, 0.1], hipR: [SIT(R).hipR[0] * 0.3, 0, 0], neck: [12, 0, 0], hind: { at: [0, 0, 0.3] }, front: { at: [0, 0, 0.04] } }], [1, {}]] : [[0, PERCH], [1, {}]])(R) },
  settle_down: { plans: LEGGED, from: 'sit', to: 'lie', bridge: true, make: R => ({ ...once(0.95, R.plan === 'quadruped' ? [[0, SIT(R)], [0.6, { ...LOW(R), hipR: [-4, 0, 0], front: { at: [0, 0, 0.42] }, hind: { at: [0, 0, 0.34] } }], [1, LIE(R)]] : [[0, PERCH], [1, LIE(R)]])(R), hold: true }) },
  prop_up: { plans: LEGGED, from: 'lie', to: 'sit', bridge: true, make: R => ({ ...once(0.9, R.plan === 'quadruped' ? [[0, LIE(R)], [0.3, { ...LIE(R), neck: [-16, 0, 0], front: { tuck: 0.4, at: [0, 0, 0.36] } }], [1, SIT(R)]] : [[0, LIE(R)], [1, PERCH]])(R), hold: true }) },
  look_around: { plans: LIVING, make: once(4, [[0, {}], [0.15, { neck: [-8, 26, 0], head: [2, 30, 4], spine: [0, 6, 0] }], [0.36, { neck: [-12, 30, 0], head: [-2, 34, 0], spine: [0, 7, 0], ear: { fwd: 14 } }], [0.55, { neck: [-6, -26, 0], head: [2, -30, -4], spine: [0, -6, 0] }], [0.78, { neck: [-10, -30, 0], head: [-3, -34, 0], spine: [0, -7, 0], ear: { fwd: 14 } }], [1, {}]], { part: 'head' }) },
  nod: { make: once(1.2, [[0, {}], [0.25, { neck: [12, 0, 0], head: [16, 0, 0], spine: [2, 0, 0] }], [0.45, { neck: [-6, 0, 0], head: [-6, 0, 0] }], [0.65, { neck: [10, 0, 0], head: [14, 0, 0], spine: [2, 0, 0] }], [1, {}]], { part: 'head' }) },
  shake_head: { make: once(1.2, [[0, {}], [0.2, { neck: [0, 14, 0], head: [2, 24, 0], spine: [0, 3, 0] }], [0.42, { neck: [0, -14, 0], head: [2, -24, 0], spine: [0, -3, 0] }], [0.64, { neck: [0, 12, 0], head: [2, 20, 0], spine: [0, 3, 0] }], [0.84, { neck: [0, -6, 0], head: [0, -10, 0] }], [1, {}]], { part: 'head' }) },

  // ── Everyday life ───────────────────────────────────────────────────────
  eat: { plans: LIVING, make: R => (legless(R) ? { loop: true, dur: 1.4, base: R.plan === 'fish' ? {} : { floor: 1 }, sample: u => ({ hipR: [R.plan === 'fish' ? 26 : 0, 0, 0], head: [8 * sin(u, 2), 4 * sin(u), 0], ...(R.plan === 'fish' ? { bodyWave: [5 * sin(u), 5 * cos(u)] } : {}) }) }
    : { loop: true, glide: true, dur: 2.8 * slow(R), sample: u => { const low = grazing(R), tug = pulse(u, 0.32, 0.1) + 0.7 * pulse(u, 0.78, 0.09); return { ...low, snout: 0.985 - 0.1 * tug, neck: [low.neck[0], 5 * sin(u), 0], head: [2.5 * sin(u, 5) * (1 - tug) - 5 * tug, 7 * tug * sin(u, 1, 0.2), 5 * tug], ...swingTail(R, u, 2, 12), ear: { fwd: 10 * pulse(u, 0.5, 0.06) } }; } }) },
  drink: { plans: LEGGED, make: R => ({ loop: true, glide: true, dur: 2.2 * slow(R), sample: u => { const low = grazing(R); return isBird(R) && R.heavy < 0.4 ? (t => ({ ...low, snout: 1 - t, neck: [low.neck[0] * (1 - t) - 20 * t, 0, 0], head: [-34 * t, 0, 0], hipR: [low.hipR[0] * (1 - t), 0, 0], level: 0 }))(smooth((u - 0.4) / 0.25) * smooth((1 - u) / 0.2)) : { ...low, snout: 0.97 + 0.02 * sin(u, 6), head: [2.4 * sin(u, 6), 0, 0], neck: [low.neck[0], 2 * sin(u), 0], ...swingTail(R, u, 1, 9), ear: { fwd: 12 * pulse(u, 0.6, 0.05) } }; } }) },
  sniff: { plans: LAND, make: R => ({ loop: true, dur: 2.2 * slow(R), base: legless(R) ? { floor: 1 } : {}, sample: u => { const low = legless(R) ? { neck: [0, 0, 0] } : { ...grazing(R, 0.7), snout: 0.84 + 0.03 * sin(u, 2) }; return { ...low, neck: [low.neck[0], 13 * sin(u), 0], head: [1.8 * sin(u, 7), 6 * sin(u, 1, 0.1), 0], ...swingTail(R, u, 3, 12), ear: { fwd: 12 } }; } }) },
  call: { plans: LAND, make: R => once(isBird(R) ? 1.3 : 2.4, isBird(R) ? [[0, {}], [0.2, { neck: [14, 0, 0], head: [6, 0, 0], hip: [0, -0.06, 0] }], [0.42, { neck: [-26, 0, 0], head: [-22, 0, 0], hipR: [-10, 0, 0], wings: R.flying.length ? { open: 0.35, fold: 0.5, up: 8 } : { up: 14 }, tail: [16, 0, 0] }], [0.74, { neck: [-24, 0, 0], head: [-24, 0, 0], hipR: [-10, 0, 0], wings: R.flying.length ? { open: 0.35, fold: 0.5, up: 12 } : { up: 14 }, tail: [16, 0, 0] }], [1, {}]]
    : legless(R) ? [[0, { floor: 1 }], [0.3, { floor: 1, neck: [-24, 0, 0], spine: [-34, 0, 0], head: [30, 0, 0] }], [0.75, { floor: 1, neck: [-24, 0, 0], spine: [-36, 0, 0], head: [28, 0, 0] }], [1, { floor: 1 }]]
      : [[0, {}], [0.16, { neck: [12, 0, 0], head: [4, 0, 0] }], [0.4, { neck: [-34, 0, 0], head: [-30, 0, 0], spine: [-4, 0, 0], ear: { fwd: -30 }, tail: [-8, 0, 0] }], [0.78, { neck: [-36, 0, 0], head: [-33, 0, 0], spine: [-4, 0, 0], ear: { fwd: -30 }, tail: [-8, 0, 0] }], [1, {}]])(R) },
  roar: { plans: LEGGED, make: once(2.1, [[0, {}], [0.22, { hip: [0, -0.1, -0.08], neck: [-12, 0, 0], head: [-10, 0, 0], spine: [-4, 0, 0] }], [0.4, { hip: [0, -0.08, 0.1], hipR: [5, 0, 0], neck: [10, 0, 0], head: [-14, 0, 0], ear: { fwd: -40 }, tail: [24, 0, 0], wings: { open: 0.5, up: 10 }, limbs: { up: 20 } }], [0.55, { hip: [0, -0.08, 0.1], hipR: [5, 0, 0], neck: [9, 9, 0], head: [-15, 7, 6], ear: { fwd: -40 }, tail: [24, 0, 0], wings: { open: 0.5, up: 14 }, limbs: { up: 26 } }], [0.7, { hip: [0, -0.08, 0.1], hipR: [5, 0, 0], neck: [9, -9, 0], head: [-15, -7, -6], ear: { fwd: -40 }, tail: [24, 0, 0], wings: { open: 0.5, up: 10 }, limbs: { up: 20 } }], [1, {}]]) },
  bark: { plans: ['quadruped', 'bird'], make: R => ({ loop: true, dur: 0.55 * slow(R), sample: u => { const b = pulse(u, 0.3, 0.2); return { hip: [0, -0.05 + 0.05 * b, 0.02 * b], hipR: [-3 * b, 0, 0], neck: [-8 - 8 * b, 0, 0], head: [2 - 12 * b, 0, 0], tail: [26, 0, 0], ear: { fwd: 10 - 14 * b } }; } }) },
  shake: { plans: LIVING.concat('object'), make: R => ({ dur: 1.5 * slow(R), base: legless(R) && R.plan !== 'fish' ? { floor: 1 } : {}, sample: u => { const a = smooth(u / 0.15) * smooth((1 - u) / 0.25), k = 8; return { hip: [0, -0.05 * a, 0], hipR: [0, 0, 13 * a * sin(u, k, 0.35)], spine: [0, 0, 16 * a * sin(u, k, 0.1)], neck: [8 * a, 0, 14 * a * sin(u, k, 0.15)], head: [0, 5 * a * sin(u, k), 20 * a * sin(u, k)], tailWave: [40 * a * sin(u, k), 40 * a * cos(u, k)], ear: { up: 30 * a * sin(u, k, 0.2) }, wings: R.flying.length ? { open: 0.25 * a, fold: R.wingOpen ? 0.75 : 0.2 * a, up: 14 * a * sin(u, k) } : null, limbs: { up: 14 * a * sin(u, k) } }; } }) },
  wag: { plans: LIVING, make: R => ({ loop: true, dur: 0.5 * slow(R), sample: u => ({ hipR: [0, 5 * sin(u), 3 * sin(u)], spine: [0, -5 * sin(u), -3 * sin(u)], tail: [30, 0, 0], tailWave: wag(u, 1, 62), neck: [-6, 0, 0], ear: { fwd: -8 } }), part: 'tail' }) },
  scratch: { plans: ['quadruped'], make: R => ({ dur: 2.9 * slow(R), sample: u => { const a = smooth(u / 0.26) * smooth((1 - u) / 0.26), k = 11, S = part(SIT({ ...R, sitRise: Math.max(0, (R.sitRise ?? 40) - 7) }), a), on = smooth((u - 0.16) / 0.16) * smooth((0.84 - u) / 0.16); return { ...S, hip: [0.06 * a, S.hip[1], S.hip[2]], hipR: [S.hipR[0], 0, 9 * a], spine: [10 * a, -20 * a, 12 * a], neck: [S.neck[0] + 6 * a, -28 * a, -16 * a], head: [10 * a, -10 * a, -14 * a], hindR: { free: [(R.sprawl ? 34 : 78) + 9 * sin(u, k), 16, 0.8 + 0.12 * sin(u, k, 0.2)], w: on, tuck: S.hind.tuck * (1 - on) }, tail: [24 * a, 10 * a, 0] }; } }) },
  groom: { plans: ['quadruped', 'bird', 'multiped'], make: R => (isBird(R) ? { dur: 2.8, loop: false, sample: u => { const a = smooth(u / 0.2) * smooth((1 - u) / 0.2); return { hipR: [0, 0, 0], neck: [18 * a, -72 * a, 0], head: [28 * a + 7 * a * sin(u, 7), -44 * a, 0], wingR: R.flying.length ? { open: 0.3 * a, fold: 0.7, up: 12 * a } : null }; } } : { dur: 2.8 * slow(R), sample: u => { const a = smooth(u / 0.2) * smooth((1 - u) / 0.2), lick = sin(u, 6), S = many(R) ? { hip: [0, 0.02 * a, 0] } : part(SIT({ ...R, sitRise: Math.max(0, (R.sitRise ?? 40) - 6) }), a), on = smooth((a - 0.5) / 0.5); return { ...S, neck: [(S.neck?.[0] || 0) + 26 * a + 5 * a * lick, 10 * a, 0], head: [26 * a - 8 * a * lick, 8 * a, 0], frontR: many(R) ? { free: [26 + 6 * lick, 24, 0.75 + 0.1 * lick], w: on } : { free: [44, -6, 1.02 + 0.05 * lick], w: on }, tail: [24 * a, 26 * a, 0] }; } }) },
  stretch: { plans: ['quadruped', 'bird'], make: R => once(3, isBird(R) ? [[0, {}], [0.4, { hip: [0, 0.03, 0], neck: [-14, 0, 0], wings: R.flying.length ? { open: 1, up: 30 } : { up: 20 }, tail: [16, 0, 0] }], [0.7, { hip: [0, 0.03, 0], neck: [-16, 0, 0], wings: R.flying.length ? { open: 1, up: 34 } : { up: 22 }, tail: [18, 0, 0] }], [1, {}]] : [[0, {}], [0.3, { hip: [0, -0.02, -0.12], hipR: [bowed(R, 27), 0, 0], spine: [-6, 0, 0], neck: [-34, 0, 0], head: [-12, 0, 0], front: { at: [0, 0, 0.34] }, tail: [40, 0, 0] }], [0.52, { hip: [0, -0.02, -0.14], hipR: [bowed(R, 29), 0, 0], spine: [-8, 0, 0], neck: [-38, 0, 0], head: [-14, 0, 0], front: { at: [0, 0, 0.36] }, tail: [44, 0, 0] }], [0.76, { hip: [0, -0.04, 0.18], hipR: [-7, 0, 0], neck: [-10, 0, 0], hind: { at: [0, 0, -0.16] }, tail: [-10, 0, 0] }], [1, {}]])(R) },
  play: { plans: ['quadruped'], make: R => ({ loop: true, dur: 1.1 * slow(R), sample: u => ({ hip: [0.03 * sin(u), 0.02 * Math.abs(sin(u)), -0.1], hipR: [bowed(R, 27), 0, 3 * sin(u)], spine: [-6, 5 * sin(u), 0], neck: [-36, 8 * sin(u, 1, 0.1), 0], head: [-10, 6 * sin(u), 8 * sin(u)], front: { at: [0, 0, 0.32] }, tail: [40, 0, 0], tailWave: wag(u, 2, 56) }) }) },
  dig: { plans: ['quadruped', 'bird'], make: R => (isBird(R) ? { loop: true, dur: 0.9, sample: u => ({ ...grazing(R, 0.5), leg: l => (l.side > 0 ? { at: [0, 0.14 * pulse(u, 0.15, 0.14), 0.22 - 0.5 * smooth(u / 0.45) + 0.5 * smooth((u - 0.6) / 0.4)] } : {}) }) } : { loop: true, dur: 0.62 * slow(R), sample: u => { const low = grazing(R, 0.7); return { ...low, hip: [0, -0.02, -0.06], hipR: [14, 0, 0], leg: l => (l.front ? (q => ({ at: [l.side * 0.02, 0.24 * pulse(q, 0.72, 0.28), 0.3 - 0.62 * smooth(q / 0.5) + 0.62 * smooth((q - 0.5) / 0.5)], pitch: 30 }))(fract(u + (l.side > 0 ? 0 : 0.5))) : {}), tail: [36, 0, 0] }; } }) },
  beg: { plans: ['quadruped'], make: R => ({ loop: true, dur: 1.6 * slow(R), glide: true, sample: u => ({ hip: [0, SIT(R).hip[1], -0.05], hipR: [-62 / R.lever * Math.min(1, R.lever * 1.6), 0, 2 * sin(u)], spine: [-4, 0, 0], neck: [32, 0, 0], head: [24, 8 * sin(u), 0], level: 0.7, hind: SIT(R).hind, front: { free: [22 + 7 * sin(u, 2), 2, 0.95] }, tail: [40, 0, 0], ...swingTail(R, u, 3, 22) }) }) },
  peck: { plans: ['bird'], make: R => ({ loop: true, glide: true, dur: 1.6 * slow(R), sample: u => { const low = grazing(R), p = Math.max(pulse(u, 0.22, 0.12), pulse(u, 0.46, 0.12), 0.94 * pulse(u, 0.7, 0.12)), b = 0.6 + 0.4 * p; return { ...low, snout: 0.45 * smooth(u / 0.1) * smooth((0.96 - u) / 0.12) * (1 - p) + p, hipR: [low.hipR[0] * b, 0, 0], neck: [low.neck[0], 5 * sin(u), 0], head: [0, 6 * sin(u), 0] }; } }) },
  roll: { plans: LAND.concat('object'), make: R => (R.plan === 'object' ? tumble(R) : legless(R) ? { dur: 1.2, base: { floor: 1 }, sample: u => ({ hipR: [0, 0, 360 * smooth(u)] }) } : once(3 * slow(R), (roll => [[0, {}], [0.14, { ...LOW(R), hipR: [0, 0, 4] }], [0.23, { ...LIE(R), hipR: [R.lieTilt, 0, 12], feet: { ...BACK.feet, tuck: 1 } }], [0.345, roll(96)], [0.435, roll(180)], [0.525, roll(264)], [0.63, { ...LIE(R), hipR: [R.lieTilt, 0, 350], feet: { ...BACK.feet, tuck: 1 } }], ...RISE(R).slice(1).map(([t, k]) => [0.65 + 0.35 * t, { ...k, hipR: [k.hipR?.[0] || 0, k.hipR?.[1] || 0, 360] }])])(a => ({ ...BACK, hip: [0, -(R.hipHeight - R.rump), 0], hipR: [0, 0, a], ...(R.flying.length ? { wings: { fold: 1 } } : {}), neck: [R.neckRise * lerp(0.6, 1, (1 - cos(a / 360)) / 2) + 4, 0, 0] })))(R)) },
  spin: { make: R => (R.plan === 'object' || legless(R) ? { loop: true, dur: 1.6 * agile(R), base: R.plan === 'fish' ? {} : { floor: 1 }, sample: u => ({ hipR: R.plan === 'fish' ? [0, 0, 360 * u] : [0, 360 * u, 0] }) } : { loop: true, cycles: 1, dur: 2.4 * agile(R) * (rounds(R) / 8) ** 0.7, glide: true, sample: u => ({ turning: true, hip: around(R, R.hipsAt, u, -0.05 + 0.012 * cos(u, 12)), hipR: [0, 360 * u, 4], spine: [0, 14, 0], neck: [2, 18, 0], head: [2, 14, 0], tail: [6, -24, 0], leg: l => { const n = rounds(R), lag = R.legs.length > 4 ? (l.row % 2 === 0 === l.side > 0 ? 0 : 0.5) : phases.walk(l), x = u * n - lag, k = Math.floor(x), q = x - k, g = clamp((q - 0.6) / 0.4, 0, 1), turn = (k + smooth(g) + lag + 0.3) / n; /* each foot stands where its half of the step is due */ return { at: around(R, l.home, turn, 0.13 * Math.sin(Math.PI * g) ** 2), yaw: 360 * turn }; } }) }) },
  dance: { make: R => ({ loop: true, dur: 1.6 * slow(R), base: legless(R) && R.plan !== 'fish' ? { floor: 1 } : {}, sample: u => (R.plan === 'serpent' ? { spine: [-42, 0, 0], neck: [-10, 0, 0], head: [44, 22 * sin(u), 0], hipR: [0, 0, 0], bodyWave: [16 * sin(u), 16 * cos(u)] } : R.plan === 'object' ? { lift: 0.18 * Math.abs(sin(u)), size: [1 + 0.1 * cos(u, 2), 1 - 0.14 * cos(u, 2), 1 + 0.1 * cos(u, 2)], hipR: [0, 14 * sin(u), 9 * sin(u)], spine: [0, 0, 18 * sin(u, 1, 0.1)] }
    : { hip: [0.07 * sin(u), -0.09 + 0.05 * cos(u, 2), 0], hipR: [0, 8 * sin(u, 1, 0.1), 7 * sin(u)], spine: [0, -12 * sin(u, 1, 0.1), -9 * sin(u)], neck: [9 * cos(u, 2), 12 * sin(u, 1, 0.1), 0], head: [6 * cos(u, 2, 0.1), 0, 10 * sin(u)], tail: [26, 0, 0], tailWave: wag(u, 2, 40), wings: R.flying.length ? { open: 0.45, fold: 0.4, up: 14 + 14 * cos(u, 2) } : { up: 20 * cos(u, 2) }, limbs: { up: 16 * cos(u, 2) }, leg: l => ({ at: [0, 0.14 * Math.max(0, sin(u, 1, l.side > 0 === !!l.front ? 0 : 0.5)), 0] }) }) }) },

  // ── Fighting ────────────────────────────────────────────────────────────
  bite: { plans: LIVING, make: R => (R.plan === 'fish' ? once(0.8, [[0, {}], [0.3, { hip: [0, 0, -0.14], bodyWave: [8, 6] }], [0.5, { hip: [0, 0.02, 0.5], hipR: [-6, 0, 0], bodyWave: [-10, -4] }], [1, {}]])(R)
    : R.plan === 'serpent' ? once(1, [[0, { floor: 1 }], [0.34, { floor: 1, spine: [-56, 0, 0], neck: [-10, 0, 0], head: [54, 0, 0], bodyWave: [26, 22] }], [0.46, { floor: 1, spine: [-54, 0, 0], neck: [-16, 0, 0], head: [50, 0, 0], bodyWave: [28, 24] }], [0.58, { floor: 1, hip: [0, 0, 0.7], spine: [-10, 0, 0], neck: [6, 0, 0], head: [-6, 0, 0], bodyWave: [4, 3] }], [0.7, { floor: 1, hip: [0, 0, 0.6], spine: [-14, 0, 0], head: [0, 0, 0], bodyWave: [6, 4] }], [1, { floor: 1 }]])(R)
      : many(R) ? once(0.8, [[0, {}], [0.34, { hip: [0, 0.02, -0.14], hipR: [-10, 0, 0], neck: [-8, 0, 0], ear: { up: 20, fwd: -10 }, limbs: { up: 22 } }], [0.52, { hip: [0, -0.02, 0.2], hipR: [3, 0, 0], neck: [6, 0, 0], ear: { up: 26, fwd: -20 }, limbs: { fwd: 26 } }], [0.62, { hip: [0, -0.02, 0.18], hipR: [3, 0, 0], neck: [6, 0, 0], ear: { up: 26, fwd: -20 }, limbs: { fwd: 32, curl: 10 } }], [1, {}]])(R)
      : once(0.95, [[0, {}], [0.3, { ...COIL, neck: [-16, 0, 0], head: [6, 0, 0], ear: { fwd: -36 }, tail: [16, 0, 0], limbs: { up: 14 } }], [0.47, { hip: [0, -0.1, 0.26], hipR: [6, 0, 0], spine: [4, 0, 0], neck: [16, 0, 0], head: [-20, 0, 0], ear: { fwd: -40 }, tail: [24, 0, 0], limbs: { fwd: 26 } }], [0.55, { hip: [0, -0.12, 0.25], hipR: [8, 0, 0], spine: [4, 0, 0], neck: [22, 6, 0], head: [6, 6, 10], ear: { fwd: -40 }, tail: [20, 0, 0], limbs: { fwd: 30 } }], [1, {}]])(R)) },
  claw: { plans: LEGGED, make: R => (isBird(R) ? once(0.95, [[0, {}], [0.3, { hip: [0, -0.06, -0.08], hipR: [-14, 0, 0], hindR: { free: [44, 4, 1] }, wings: R.flying.length ? { open: 0.9, up: 34 } : { up: 26 } }], [0.48, { hip: [0, 0.02, 0.14], hipR: [-24, 0, 0], neck: [14, 0, 0], hindR: { free: [92, 2, 0.05] }, wings: R.flying.length ? { open: 1, up: -12 } : { up: 50 } }], [0.6, { hip: [0, 0.0, 0.12], hipR: [-20, 0, 0], neck: [14, 0, 0], hindR: { free: [78, 2, 0.15] }, wings: R.flying.length ? { open: 1, up: -18 } : { up: 40 } }], [1, {}]])(R)
    : many(R) ? once(0.85, [[0, {}], [0.32, { hip: [0, 0.06, -0.12], hipR: [-20, 0, 0], front: { free: [34, 0, 0.3] }, limbs: { up: 26 } }], [0.5, { hip: [0, -0.04, 0.22], hipR: [9, 0, 0], front: { at: [0, 0.02, 0.5] }, limbs: { fwd: 30 } }], [1, {}]])(R)
      : R.sprawl ? once(0.9, [[0, {}], [0.3, { hip: [-0.02, -0.03, -0.1], hipR: [-7, -8, 3], neck: [-4, -8, 0], frontR: { at: [0, 0.4, 0.08] }, tail: [0, -20, 0] }], [0.44, { hip: [0.03, -0.02, 0.1], hipR: [-3, 8, -2], spine: [0, 14, 0], neck: [0, 6, 0], frontR: { at: [0.1, 0.14, 0.34] }, tail: [0, 22, 0] }], [0.54, { hip: [0.03, -0.04, 0.1], hipR: [0, 10, -2], spine: [0, 18, 0], neck: [0, 8, 0], frontR: { at: [0.18, 0.01, 0.24] }, tail: [0, 26, 0] }], [1, {}]])(R)
      : once(1, [[0, {}], [0.3, { hip: [-0.02, -0.12, -0.1], hipR: [-14, -8, 5], spine: [-4, -10, 4], neck: [10, 8, 0], frontR: { free: [58, 26, 0.75] }, ear: { fwd: -36 }, tail: [10, -16, 0] }], [0.46, { hip: [0.03, -0.1, 0.12], hipR: [-6, 8, -4], spine: [4, 14, -6], neck: [12, 4, 0], head: [-6, 0, 0], frontR: { free: [74, -16, 0.08] }, ear: { fwd: -40 }, tail: [18, 20, 0] }], [0.58, { hip: [0.03, -0.14, 0.12], hipR: [4, 12, -4], spine: [6, 18, -6], neck: [10, 0, 0], head: [-8, 0, 0], frontR: { free: [28, -26, 0.12] }, tail: [18, 24, 0] }], [1, {}]])(R)) },
  pounce: { plans: ['quadruped', 'bird', 'multiped'], make: R => ({ leap: bound(R, { height: 0.72 * bound(R).height, dip: 0.36 * R.room, ready: 0.5 * agile(R) }), keys: jumping(R, { far: 0.34, reach: 46, fight: true }) }) },
  kick: { plans: ['quadruped', 'bird'], make: R => (isBird(R) || R.sprawl ? CREATURE_ACTIONS.claw.make(R) : once(1, [[0, {}], [0.26, { hip: [0, -0.06, -0.06], hipR: [-5, 0, 0], neck: [-4, 0, 0] }], [0.46, { hip: [0, 0.16, 0.08], hipR: [30, 0, 0], spine: [-8, 0, 0], neck: [4, 0, 0], head: [-8, 0, 0], hind: { free: [16, 4, 0.8] }, tail: [30, 0, 0] }], [0.58, { hip: [0, 0.2, 0.06], hipR: [34, 0, 0], spine: [-12, 0, 0], neck: [8, 0, 0], head: [-10, 0, 0], hind: { free: [-92, 6, -0.6] }, tail: [40, 0, 0] }], [0.66, { hip: [0, 0.18, 0.06], hipR: [32, 0, 0], spine: [-10, 0, 0], hind: { free: [-84, 6, -0.4] }, tail: [40, 0, 0] }], [0.84, { hip: [0, -0.08, 0], hipR: [4, 0, 0] }], [1, {}]])(R)) },
  rear: { plans: ['quadruped', 'serpent', 'multiped', 'bird'], make: R => (R.plan === 'serpent' ? { loop: true, dur: 2.6, base: { floor: 1 }, sample: u => ({ spine: [-58, 3 * sin(u), 0], neck: [-8, 6 * sin(u, 1, 0.1), 0], head: [58, 8 * sin(u, 1, 0.2), 0], bodyWave: [18, 16 + 4 * sin(u)], tailWave: wag(u, 6, 14) }) } : isBird(R) ? CREATURE_ACTIONS.flap.make(R).loop ? { ...CREATURE_ACTIONS.flap.make({ ...R, flying: R.flying.length ? R.flying : [{ length: 0.4 }] }), part: 'full' } : null
    : many(R) ? { loop: true, dur: 1.5, sample: u => ({ hip: [0, 0.05, -0.12], hipR: [-24 + 2 * sin(u), 0, 0], front: { free: [44 + 9 * sin(u, 2), 8, -0.1] }, limbs: { up: 30 + 8 * sin(u, 2) }, tail: [30, 0, 0] }) }
      : { dur: 2.6 * slow(R), glide: true, keys: [[0, {}], [0.17, { hip: [0, -0.15, -0.1], hipR: [6, 0, 0], neck: [10, 0, 0], head: [-6, 0, 0] }], [0.27, { hip: [0, -0.12, -0.12], hipR: [-16, 0, 0], neck: [12, 0, 0], front: { free: [14, 3, 0.45] }, tail: [12, 0, 0] }], [0.42, REAR], [0.54, { ...REAR, hipR: [-53, 0, 0], frontL: { free: [44, 4, 0.55] }, frontR: { free: [20, 4, 0.98] } }], [0.66, { ...REAR, hipR: [-51, 0, 0], frontL: { free: [20, 4, 0.98] }, frontR: { free: [44, 4, 0.55] } }], [0.8, { hip: [0, -0.08, -0.06], hipR: [-20, 0, 0], neck: [8, 0, 0], front: { free: [20, 3, 0.25] }, tail: [26, 0, 0] }], [0.87, { hip: [0, -0.1, 0.02], hipR: [5, 0, 0], neck: [6, 0, 0], tail: [20, 0, 0] }], [0.92, { hip: [0, -0.16, 0.02], hipR: [6, 0, 0], neck: [12, 0, 0], head: [-8, 0, 0], tail: [4, 0, 0] }], [1, {}]] }) },
  slam: { plans: ['object', 'multiped'], make: R => (many(R) ? once(1.05, [[0, {}], [0.34, { hip: [0, 0.08, -0.1], hipR: [-20, 0, 0], neck: [-6, 0, 0], front: { free: [40, 6, 0.2] }, limbs: { up: 24 } }], [0.44, { hip: [0, 0.09, -0.08], hipR: [-22, 0, 0], neck: [-6, 0, 0], front: { free: [46, 6, 0.15] }, limbs: { up: 28 } }], [0.56, { hip: [0, -0.2, 0.04], hipR: [7, 0, 0], neck: [8, 0, 0], limbs: { up: -8 } }], [0.72, { hip: [0, -0.1, 0.01], hipR: [1, 0, 0] }], [1, {}]]) : once(1, [[0, { floor: 1 }], [0.3, { floor: 1, lift: 0.7, hipR: [-22, 0, 0], size: [0.92, 1.16, 0.92] }], [0.46, { floor: 1, lift: 0.75, hipR: [-24, 0, 0], size: [0.94, 1.12, 0.94] }], [0.56, { floor: 1, hipR: [14, 0, 0], size: [1.2, 0.72, 1.2] }], [0.72, { floor: 1, hipR: [2, 0, 0], size: [0.96, 1.08, 0.96] }], [1, { floor: 1 }]]))(R) },
  spit: { plans: LIVING, make: once(1.1, [[0, {}], [0.36, { hip: [0, -0.06, -0.12], hipR: [-6, 0, 0], neck: [-24, 0, 0], head: [-14, 0, 0], spine: [-4, 0, 0], ear: { fwd: -20 } }], [0.54, { hip: [0, -0.06, 0.12], hipR: [4, 0, 0], neck: [12, 0, 0], head: [6, 0, 0], ear: { fwd: -40 }, wings: { open: 0.4, up: 8 }, tail: [16, 0, 0] }], [0.76, { hip: [0, -0.06, 0.1], hipR: [4, 0, 0], neck: [11, 0, 0], head: [5, 0, 0], ear: { fwd: -40 }, wings: { open: 0.4, up: 8 }, tail: [16, 0, 0] }], [1, {}]]) },
  hit: { make: R => once(0.65, [[0, base(R)], [0.2, { ...base(R), hip: many(R) ? [0.03, -0.03, -0.09] : [0.05, -0.1, -0.14], hipR: many(R) ? [-4, -4, 4] : [-6, -6, 7], spine: [-6, -12, 8], neck: [-14, -20, 0], head: [-10, -16, 12], ear: { fwd: -40 }, tail: [-10, 20, 0], limbs: { up: -14 } }], [0.5, { ...base(R), hip: [0.02, many(R) ? -0.04 : -0.1, -0.05], hipR: [3, 0, 0], neck: [10, -6, 0], head: [6, 0, 0] }], [1, base(R)]])(R) },
  death: { to: 'dead', make: R => ({ ...once(2, R.plan === 'fish' ? [[0, {}], [0.4, { hipR: [0, 0, 80], bodyWave: [12, 4] }], [0.75, { hip: [0, 0.12, 0], hipR: [0, 0, 172], bodyWave: [4, 2] }], [1, { hip: [0, 0.14, 0], hipR: [0, 0, 178] }]]
    : R.sprawl ? [[0, {}], [0.18, { hip: [0, 0.03, 0], hipR: [-6, 0, 6], neck: [-6, 0, 0] }], [0.32, { ...FLIP, hipR: [0, 0, 28] }], [0.46, { ...FLIP, hipR: [0, 0, 112] }], [0.62, { ...FLIP, hipR: [0, 0, 183] }], [1, { ...FLIP, hipR: [0, 0, 179], feet: { free: [-26, 0, 0.85] } }]]
    : many(R) ? [[0, {}], [0.18, { hip: [0, 0.05, 0], hipR: [-8, 0, 8] }], [0.31, { ...BACK, hipR: [0, 0, 26], feet: { free: [18, 0, 0.3] } }], [0.46, { ...BACK, hipR: [0, 0, 110], feet: { free: [20, 0, 0.3] } }], [0.62, { ...BACK, hipR: [0, 0, 184], feet: { free: [34, 0, 0.6] } }], [1, { ...BACK, hipR: [0, 0, 180], feet: { free: [40, 0, 1.25] } }]]
      : R.plan === 'object' ? [[0, { floor: 1 }], [0.24, { floor: 1, hipR: [0, 0, -7] }], [0.62, { floor: 1, hipR: [0, 0, 90] }], [0.74, { floor: 1, hipR: [0, 0, 82] }], [0.86, { floor: 1, hipR: [0, 0, 90] }], [1, { floor: 1, hipR: [0, 0, 90] }]]
        : legless(R) ? [[0, { floor: 1 }], [0.25, { floor: 1, spine: [-30, 0, 0], neck: [-10, 0, 0], head: [10, 0, 0], bodyWave: [20, 10] }], [0.6, { floor: 1, hipR: [0, 0, 120], bodyWave: [16, 12] }], [1, { floor: 1, hipR: [0, 0, 172], bodyWave: [14, 14] }]]
          : [[0, {}], [0.18, { hip: [0, -0.08, -0.06], hipR: [-4, 0, 5], neck: [-12, 8, 0], head: [-8, 0, 8] }], [0.42, { hip: [0.06, -Math.min(0.46, 0.75 * (R.hipHeight - R.rump) / R.room), 0], hipR: [4, 0, 24], neck: [16, 0, 0], head: [10, 0, 8], front: { at: [0, 0, 0.12] }, tail: [-6, 0, 0] }], [0.64, { ...SIDE, neck: [10, 0, 6], feet: { free: [20, 6, 0.4] } }], [0.76, { ...SIDE, neck: [-4, 0, 0], feet: { free: [10, 4, 0.24] } }], [1, SIDE]])(R), hold: true }) },

  // ── Jumps ───────────────────────────────────────────────────────────────
  jump: { make: R => (R.plan === 'object' ? springy(R, [[0, {}], [1, { size: [1.16, 0.74, 1.16] }], [2, { size: [0.9, 1.2, 0.9] }], [2.5, { size: [1, 1, 1] }], [3, { size: [0.95, 1.1, 0.95] }], [4, { size: [1.18, 0.74, 1.18] }], [4.5, { size: [0.96, 1.06, 0.96] }], [5, {}]])
    : R.plan === 'fish' ? once(1.2, [[0, {}], [0.2, { hip: [0, -0.3, 0], hipR: [-24, 0, 0], bodyWave: [16, 8] }], [0.5, { hip: [0, 1.6, 0], hipR: [-6, 0, 0], bodyWave: [-14, 6] }], [0.8, { hip: [0, 0.1, 0], hipR: [42, 0, 0], bodyWave: [10, -8] }], [1, {}]])(R)
      : legless(R) ? springy(R, [[0, {}], [1, { spine: [-20, 0, 0], head: [20, 0, 0], bodyWave: [36, 28] }], [2, { spine: [-10, 0, 0], head: [6, 0, 0], bodyWave: [6, 6] }], [2.6, { bodyWave: [2, 10] }], [3, { bodyWave: [8, 12] }], [4, { bodyWave: [22, 16] }], [5, {}]])
        : { leap: bound(R), keys: jumping(R) }) },
  jump_start: { make: R => ({ ...(R.plan === 'object' ? once(0.42, [[0, { floor: 1 }], [0.5, { floor: 1, size: [1.16, 0.74, 1.16] }], [1, { floor: 1, size: [0.9, 1.2, 0.9] }]])(R) : legless(R) ? once(0.42, [[0, base(R)], [1, { ...base(R), spine: [-14, 0, 0], bodyWave: [24, 18] }]])(R) : { leap: bound(R, { ready: 0.16 * agile(R) }), cut: [0, 2.25], keys: jumping(R) }), hold: true }) },
  jump_loop: { make: R => ({ loop: true, dur: 0.9 * slow(R), base: legless(R) ? base(R) : {}, sample: u => (R.plan === 'object' ? { floor: 1, lift: 0.2, size: [0.96 + 0.02 * sin(u), 1.07 - 0.03 * sin(u), 0.96 + 0.02 * sin(u)] } : legless(R) ? { bodyWave: [10 * sin(u), 10 * cos(u)] } : { hip: [0, 0.12, 0], hipR: [-2 + 1.5 * sin(u), 0, 0], front: { free: [24 + 4 * sin(u), 3, 0.6] }, hind: { free: [-2 - 4 * sin(u), 3, 0.6] }, mid: { free: [0, 0, 0.35] }, tail: [20 + 5 * sin(u, 1, 0.2), 0, 0], ear: { fwd: -14 }, wings: R.flying.length ? { open: 0.9, up: 14 * sin(u) } : { up: 20 } }) }) },
  jump_land: { make: R => (R.legs.length ? { leap: bound(R, { recover: 0.34 * agile(R) }), cut: [2.9, 5], keys: jumping(R) } : once(0.6, [[0, base(R)], [0.28, { ...base(R), ...(R.plan === 'object' ? { size: [1.16, 0.76, 1.16] } : { spine: [6, 0, 0], neck: [-8, 0, 0] }) }], [0.6, { ...base(R), ...(R.plan === 'object' ? { size: [0.97, 1.04, 0.97] } : {}) }], [1, base(R)]])(R)) },
  hop: { plans: ['bird', 'quadruped', 'multiped'], make: R => {
    const dip = 0.2 * R.room, arc = leap({ gravity: 9.81 / clamp(R.unit, 0.05, 6), height: clamp(0.3 * R.unit ** -0.2, 0.2, 0.5), dip, sink: dip, reach: 0.02, ready: 0, recover: 0 }), [, , off, on, end] = arc.marks, pace = Math.min(0.34 * R.room / off, 3.2 / Math.sqrt(R.unit));
    return { loop: true, cycles: 1, glide: true, dur: end, speed: pace * R.unit, sample: u => {
      const t = u * end, up = arc.flight(t), fly = clamp((t - off) / (on - off), 0, 1), z = t < off ? -pace * t : t > on ? pace * (end - t) : lerp(-pace * off, pace * (end - on), fly) + 0.12 * Math.sin(TAU * fly) * -pace * off, air = Math.sin(Math.PI * fly) ** 2;
      return { hip: [0, arc.pelvis(t) / (arc.pelvis(t) < 0 ? R.room : 1), 0], hipR: [-5 * sin(u, 1, 0.12), 0, 0], neck: [4 * sin(u, 1, 0.2) + 3, 0, 0], head: [-3 * sin(u, 1, 0.26), 0, 0], level: 0.4, feet: { at: [0, up + 0.1 * air, z], pitch: 26 * Math.sin(Math.PI * Math.min(fly * 1.3, 1)) ** 2 }, tail: [6 - 14 * sin(u, 1, 0.3), 0, 0], ear: { fwd: -12 * sin(u, 1, 0.3) }, ...(R.flying.length ? { wings: { open: 0.35 * air, fold: 1 - 0.35 * air, up: 20 * air } } : {}) }; } }; } },

  // ── Things ──────────────────────────────────────────────────────────────
  float: { plans: ['object', 'fish'], make: R => ({ loop: true, dur: 3, base: R.plan === 'object' ? { floor: 1 } : {}, sample: u => ({ lift: 0.55 + 0.14 * sin(u), hip: [0, R.plan === 'fish' ? 0.12 * sin(u) : 0, 0], hipR: [3 * sin(u, 1, 0.2), 9 * sin(u), 4 * sin(u, 1, 0.1)] }) }) },
  bounce: { plans: ['object'], make: R => ({ ...hop(R, 0.8, 1), speed: 0 }) },
  wobble: { plans: ['object'], make: R => ({ loop: true, dur: 0.8, base: { floor: 1 }, sample: u => ({ hipR: [4 * cos(u), 0, 7 * sin(u)], spine: [8 * cos(u, 1, 0.12), 0, 14 * sin(u, 1, 0.12)], size: [1 + 0.05 * sin(u, 2), 1 - 0.06 * sin(u, 2), 1 + 0.05 * sin(u, 2)] }) }) },
  squash: { plans: ['object'], make: once(0.9, [[0, { floor: 1 }], [0.2, { floor: 1, size: [1.35, 0.5, 1.35] }], [0.42, { floor: 1, size: [0.82, 1.34, 0.82] }], [0.62, { floor: 1, size: [1.1, 0.88, 1.1] }], [0.8, { floor: 1, size: [0.97, 1.04, 0.97] }], [1, { floor: 1 }]]) },
  pop: { plans: ['object'], make: once(0.7, [[0, { floor: 1, size: [0.02, 0.02, 0.02] }], [0.45, { floor: 1, size: [1.2, 1.24, 1.2], hipR: [0, 120, 0] }], [0.7, { floor: 1, size: [0.93, 0.92, 0.93], hipR: [0, 180, 0] }], [1, { floor: 1, hipR: [0, 180, 0] }]]) },
  flop: { plans: ['fish'], make: R => ({ loop: true, dur: 0.7, base: { floor: 1 }, sample: u => ({ hipR: [0, 0, 86], lift: 0.35 * Math.abs(sin(u)), bodyRise: [0, 0], bodyWave: [34 * sin(u), 34 * cos(u)] }) }) },
  turn: { plans: ['fish', 'serpent'], make: R => ({ loop: true, dur: 3, base: R.plan === 'fish' ? {} : { floor: 1 }, sample: u => ({ hipR: [0, 360 * u, R.plan === 'fish' ? -14 : 0], bodyWave: [14 * sin(u, 3) + 12, 14 * cos(u, 3) + 8] }) }) },
};

const agile = R => clamp(Math.sqrt(R.unit / 0.55), 0.45, 1.6); // seconds stretch with size, as pendulums do
const bound = (R, more = {}) => ({ height: clamp(0.6 * R.unit ** -0.2, 0.42, 1.05), dip: 0.3 * R.room, sink: 0.27 * R.room, reach: R.sprawl ? 0 : 0.03, ready: 0.3 * agile(R), recover: 0.46 * agile(R), ...more });
/** One jump, told in phases: 1 coiled, 2 take-off, 3 touchdown, 4 deepest, 5 standing. */
function jumping(R, { far = 0, reach = 26, pitch = 1, fight = false } = {}) {
  const wing = (open, up) => (R.flying.length ? { wings: { open, up } } : R.wings.length ? { wings: { up: up * 0.6 } } : {}), ears = fight ? -36 : -14;
  const coil = { hip: [0, 0, -0.06 * (1 + far)], hipR: [3, 0, 0], spine: [2, 0, 0], neck: [12, 0, 0], head: [-12, 0, 0], tail: [-6, 0, 0], ear: { fwd: ears }, ...wing(0.55, 34) };
  if (R.plan !== 'quadruped') { // everything pushes at once
    const all = (swing, fold) => ({ feet: { free: [swing, 3, fold] } });
    return [[0, {}], [1, coil], [1.65, { hipR: [-6 * pitch, 0, 0], hip: [0, 0, 0.3 * far], neck: [4, 0, 0], ...wing(0.8, 20) }], [2, { hip: [0, 0, 0.45 * far], hipR: [-8 * pitch, 0, 0], neck: [4, 0, 0], tail: [8, 0, 0], ...wing(0.95, -16) }],
      [2.3, { hip: [0, 0, 0.7 * far], hipR: [-5 * pitch, 0, 0], ...all(-10, 0.25), tail: [14, 0, 0], ...wing(0.95, -26) }], [2.55, { hip: [0, 0, 0.85 * far], ...all(8, 0.65), tail: [16, 0, 0], ...wing(0.95, 26) }], [2.8, { hip: [0, 0, far], hipR: [4 * pitch, 0, 0], ...all(16, 0.2), tail: [22, 0, 0], ...wing(0.95, 6) }],
      [3, { hip: [0, 0, far], hipR: [5 * pitch, 0, 0], feet: { at: [0, 0, far] }, tail: [20, 0, 0], ...wing(0.9, -10) }], [4, { hip: [0, 0, far], hipR: [4, 0, 0], feet: { at: [0, 0, far] }, neck: [12, 0, 0], head: [-12, 0, 0], tail: [-4, 0, 0], ear: { fwd: ears }, ...wing(0.4, 10) }], [4.35, { hip: [0, 0, far], feet: { at: [0, 0, far] }, neck: [5, 0, 0] }], [5, {}]];
  }
  // How far ahead of the hips the paws come down: legs with little play stay under them.
  const ahead = clamp(R.give / 6, 0.02, 0.1);
  const at = z => ({ at: [0, 0, z] });
  return [[0, {}], [1, coil], [1.5, { hip: [0, 0, 0.12 * far], hipR: [-13 * pitch, 0, 0], neck: [10, 0, 0], front: { free: [16, 2, 0.35] }, tail: [2, 0, 0], ear: { fwd: ears } }],
    [2, { hip: [0, 0, 0.35 * far + 0.8 * ahead], hipR: [-20 * pitch, 0, 0], neck: [12, 0, 0], head: [-4, 0, 0], front: { free: [reach + 6, 3, 0.8] }, hind: { at: [0, 0, 0], pitch: 24 }, tail: [8, 0, 0], ear: { fwd: ears }, ...wing(0.8, -14) }],
    [2.25, { hip: [0, 0, 0.6 * far + 0.04], hipR: [-13 * pitch, 0, 0], neck: [8, 0, 0], front: { free: [reach + 4, 3, 0.85] }, hind: { free: [-30, 3, 0.02] }, tail: [12, 0, 0], ear: { fwd: ears }, ...wing(0.9, 4) }],
    [2.55, { hip: [0, 0, 0.85 * far], hipR: [0, 0, 0], neck: [2, 0, 0], front: { free: [reach, 3, 0.5] }, hind: { free: [-2, 3, 0.62] }, tail: [18, 0, 0], ear: { fwd: ears }, ...wing(0.9, 24) }],
    [2.82, { hip: [0, 0, far], hipR: [9 * pitch, 0, 0], neck: [-6, 0, 0], front: { free: [reach - 6, 2, 0.08] }, hind: { free: [8, 3, 0.7] }, tail: [26, 0, 0], ...wing(0.8, 10) }],
    [3, { hip: [0, 0, far], hipR: [11 * pitch, 0, 0], neck: [-6, 0, 0], front: at(far + ahead), hind: { free: [12, 3, 0.62] }, tail: [28, 0, 0], ...wing(0.6, 6) }],
    [3.45, { hip: [0, 0, far + 0.04], hipR: [7 * pitch, 0, 0], neck: [4, 0, 0], front: at(far + ahead), hind: at(far + 1.2 * ahead), tail: [22, 0, 0] }],
    [4, { hip: [0, 0, far + 0.02], hipR: [2, 0, 0], neck: [13, 0, 0], head: [-13, 0, 0], front: at(far + ahead), hind: at(far + 1.2 * ahead), tail: [-2, 0, 0], ear: { fwd: ears } }],
    [4.4, { hip: [0, 0, far], neck: [6, 0, 0], head: [-6, 0, 0], front: at(far + ahead), hind: at(far + 1.2 * ahead) }], [5, {}]];
}
const springy = (R, keys, more) => ({ leap: { height: clamp(0.5 * R.unit ** -0.25, 0.4, 1.3), dip: 0, sink: 0, reach: 0, ready: 0.26 * agile(R), recover: 0.4 * agile(R), push: 0.12 * agile(R), ...more }, base: { floor: 1 }, keys });
const COIL_JUMP = { hip: [0, -0.34, -0.08], hipR: [2, 0, 0], spine: [2, 0, 0], neck: [10, 0, 0], head: [-10, 0, 0], tail: [-4, 0, 0], ear: { fwd: -14 }, wings: { open: 0.6, up: 34 } };
const base = R => (R.legs.length || R.plan === 'fish' ? {} : { floor: 1 });

/** Head down to the ground: necks that are too short get help from the legs. */
function grazing(R, amount = 1) {
  const gap = R.neckY - 0.96 * R.neckLength - 0.86 * R.jaw, bow = isBird(R), far = clamp(gap / Math.max(R.trunk, 0.2), 0, 0.6);
  if (bow) return { hipR: [(R.graze ?? clamp(16 + 70 * far, 16, 40)) * amount, 0, 0], hip: [0, (-0.05 - (R.stoop || 0)) * amount, 0], neck: [6 * amount, 0, 0], tail: [10, 0, 0] };
  const tilt = R.graze ?? clamp(3 + Math.asin(far * 0.85) * 57.3, 3, 17), wide = smooth((tilt - 3) / 14) * amount * R.room;
  return { hipR: [tilt * amount, 0, 0], hip: [0, (-0.02 - (R.stoop || 0)) * amount, -0.05 * wide], spine: [2 * amount, 0, 0], neck: [4 * amount, 0, 0], leg: l => (l.front && !R.sprawl && !many(R) ? { at: [l.side * 0.12 * wide, 0, l.side > 0 ? 0.04 + 0.44 * wide : -0.3 * wide] } : {}) };
}

// Turning on the spot, about the middle of the body: as many steps as the legs can reach.
const rounds = R => clamp(Math.ceil(2.2 * Math.max(...R.legs.map(l => Math.hypot(l.home[0], l.home[2]))) / R.unit / Math.min(0.5 * R.give, 0.24)), 8, 40);
function around(R, [x, , z], u, y) {
  const c = Math.cos(TAU * u), s = Math.sin(TAU * u);
  return [(x * c + z * s - x) / R.unit, y, (-x * s + z * c - z) / R.unit];
}

function hop(R, dur, push, spin = 0) {
  const T = dur * clamp(Math.sqrt(R.unit * 2), 0.5, 1.6) * R.jitter(0.06), height = 9.81 / R.unit * (0.68 * T) ** 2 / 8;
  return { loop: true, cycles: 2, dur: T, speed: R.unit * 1.6 * push / T, base: { floor: 1 }, sample: u => { const t = clamp((u - 0.16) / 0.68, 0, 1), y = 4 * t * (1 - t), s = 0.24 * pulse(u, 0, 0.2) - 0.12 * (pulse(u, 0.24, 0.12) + pulse(u, 0.76, 0.12)); return { lift: height * y, size: [1 + s * 0.6, 1 - s, 1 + s * 0.6], hipR: [7 * Math.cos(Math.PI * t) * -Math.sign(y), spin * u, 0] }; } };
}
function tumble(R) { return { loop: true, cycles: 1, dur: 1.4 * clamp(Math.sqrt(R.unit * 2), 0.5, 1.6), speed: R.unit * 3, base: { floor: 1 }, sample: u => ({ hipR: [360 * u, 0, 0] }) }; }

/** Human words for animal bodies: first entry this body can do. */
export const ALIASES = {
  stroll: ['walk'], jog: ['trot', 'run'], sprint: ['run'], gallop: ['run'], crouch_walk: ['sneak', 'walk'], tiptoe: ['sneak'], march: ['walk'], strut: ['walk'], limp: ['walk'], stairs: ['walk'], zombie: ['walk'], drunk: ['walk'],
  swim: ['walk'], swim_idle: ['idle'], crawl: ['sneak', 'walk'], idle: ['idle'], crouch_idle: ['crouch', 'idle'], combat_idle: ['crouch', 'idle'], stand_up: ['get_up', 'idle'], get_up: ['idle'], lie_down: ['lie'], sit_down: ['sit', 'lie'],  sit_floor: ['sit', 'lie'], kneel: ['sit', 'crouch'], meditate: ['sit'],
  wave: ['beg', 'wag', 'flap', 'nod'], bow: ['play', 'nod'], cheer: ['hop', 'jump'], victory: ['rear', 'roar', 'jump'], laugh: ['wag', 'shake'], cry: ['call'], talk: ['bark', 'call'], hug: ['rear'],
  punch: ['claw', 'bite', 'slam'], jab: ['bite', 'slam'], cross: ['claw', 'bite', 'slam'], hook: ['claw', 'bite', 'slam'], uppercut: ['rear', 'claw'], attack: ['bite', 'claw', 'slam'], sword: ['claw', 'bite', 'slam'], stab: ['bite', 'slam'], headbutt: ['bite'],
  kick: ['claw', 'slam'], spell: ['spit', 'pop', 'squash'], spell_enter: ['roar', 'pop', 'squash'], spell_shoot: ['spit', 'slam'], spell_exit: ['shake_head', 'idle'], shoot: ['spit'], interact: ['sniff', 'nod', 'eat', 'squash'], pick_up: ['sniff', 'eat'],
  dodge: ['hop', 'hit'], block: ['crouch', 'hit'], knockdown: ['death'], frontflip: ['jump'], backflip: ['jump'], shiver: ['shake'], howl: ['call', 'roar'], hiss: ['rear', 'call'], threaten: ['rear', 'roar'], fly: ['hop', 'jump', 'float'], hover: ['fly', 'jump_loop', 'float'], flap: ['shake'], glide: ['jump_loop', 'float'],
  coil: ['lie', 'crouch', 'squash'], bark: ['call'], roar: ['call', 'rear', 'wobble'], groom: ['shake'], peck: ['eat'], float: ['jump_loop'], bounce: ['hop'], wobble: ['shake'], wag: ['shake'], scratch: ['shake'], play: ['hop'], sleep: ['idle'], lie: ['idle'], sit: ['lie', 'idle'], crouch: ['idle'], trot: ['run'], sneak: ['walk'], look_around: ['shake_head'], rear: ['jump'], hop: ['jump'], squash: ['nod'], pounce: ['jump'], bite: ['slam'], claw: ['bite', 'slam'], roll: ['spin'], stretch: ['nod'], sniff: ['nod'], call: ['nod'], slam: ['bite'], tumble: ['roll'], turn: ['spin'], eat: ['nod'],
};
