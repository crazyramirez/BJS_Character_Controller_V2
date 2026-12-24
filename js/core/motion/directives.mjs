/**
 * Free-form body directions ("raise your left arm", "gira la cabeza"): turned
 * into poses when no named action covers them. Everything is written for the
 * right side; the engines mirror it for the left.
 *
 * direction: { part, verb, to, both, hold }
 */
import { TAU } from './math.mjs';

const once = (pose, { hold }, part) => (hold ? { dur: 1.1, hold: true, part, keys: [[0, {}], [0.5, pose], [1, pose]] } : { dur: 2, part, keys: [[0, {}], [0.28, pose], [0.66, pose], [1, {}]] });
const swing = (a, b, dur, part) => ({ loop: true, enter: true, dur, part, keys: [[0, a], [0.5, b]] });
const scaled = (pose, k) => Object.fromEntries(Object.entries(pose).map(([n, v]) => [n, Array.isArray(v) ? v.map(x => x * k) : v]));

// Arm: [forward swing, outward, twist, elbow].
const ARM = { up: [168, 10, 0, 6], front: [90, 4, 0, 4], side: [8, 90, 0, 4], back: [-48, 8, 0, 8], down: [4, 5, 0, 6] };
const LEG = { front: [0, 0.3, 0.42, -12, 0], up: [0, 0.46, 0.2, 18, 0], side: [-0.42, 0.2, 0, 0, -10], back: [0, 0.3, -0.42, 48, 0], down: [0, 0, 0, 0, 0] };

export function humanPose(p) {
  const { part, verb, to, both } = p;
  if (part === 'arm' || part === 'hand') {
    const name = both ? 'arms' : 'armR', scope = both ? 'arms' : 'right';
    if (part === 'hand' && (verb === 'close' || verb === 'open')) return once({ [name]: [56, 10, 10, 74], [both ? 'grip' : 'gripR']: verb === 'close' ? 'fist' : 'open' }, p, scope);
    if (verb === 'move') { const at = ARM[to] || ARM.front; return swing({ [name]: at.map((x, k) => x + [18, 0, 0, 14][k]) }, { [name]: at.map((x, k) => x - [18, 0, 0, 0][k]) }, 0.7, scope); }
    if (verb === 'bend') return once({ [name]: [28, 8, 6, 118], [both ? 'grip' : 'gripR']: 'fist' }, p, scope);
    if (verb === 'turn') return { loop: true, enter: true, dur: 1.1, part: scope, sample: u => ({ [name]: [90 + 74 * Math.sin(TAU * u), 48 + 42 * Math.cos(TAU * u), 0, 8] }) };
    return once({ [name]: ARM[to || (verb === 'lower' ? 'down' : verb === 'extend' ? (both ? 'side' : 'front') : 'up')], ...(verb === 'extend' ? { [both ? 'grip' : 'gripR']: 'open' } : {}) }, p, scope);
  }
  if (part === 'leg' || part === 'knee' || part === 'foot') {
    if (both) return once({ hip: [0, -0.3, -0.05], hipR: [16, 0, 0], spine: [14, 0, 0], knees: 12, arms: [48, 10, 0, 20] }, p, 'full'); // both knees bend
    const target = LEG[to || (part === 'knee' || verb === 'bend' ? 'up' : verb === 'lower' ? 'down' : 'front')], balance = { hip: [0.075, -0.02, 0], hipR: [0, 0, 3], footR: target, armL: [10, 26, 0, 14], armR: [10, 30, 0, 14] };
    if (verb === 'move') return swing({ ...balance, footR: LEG.front }, { ...balance, footR: [0, 0.16, -0.24, 30, 0] }, 1, 'full');
    return once(balance, p, 'full');
  }
  if (part === 'head' || part === 'neck') {
    const at = { up: [-34, 0, 0], down: [32, 0, 0], side: [0, -62, 0], front: [0, 0, 0], back: [-34, 0, 0] };
    if (verb === 'move') return swing({ head: [2, 28, 0] }, { head: [2, -28, 0] }, 0.8, 'head');
    if (verb === 'turn' && !to) return { loop: true, dur: 3, part: 'head', sample: u => ({ head: [18 * Math.cos(TAU * u), 26 * Math.sin(TAU * u), 0] }) };
    if (to === 'behind') return once({ head: [4, -68, 0], spine: [0, -34, 0] }, p, 'look');
    if (verb === 'tilt') return once({ head: to === 'front' || to === 'down' ? at.down : to === 'back' || to === 'up' ? at.up : [0, 0, -26] }, p, 'head');
    return once({ head: at[to || (verb === 'lower' ? 'down' : verb === 'raise' ? 'up' : 'side')] }, p, 'head');
  }
  if (part === 'shoulder') return once({ sh: [16, 0], head: [2, 0, 0] }, p, 'arms');
  if (part === 'hips') return swing({ hip: [0.09, -0.03, 0], hipR: [0, 8, 8], spine: [0, -6, -9] }, { hip: [-0.09, -0.03, 0], hipR: [0, -8, -8], spine: [0, 6, 9] }, 1, 'full');
  // Torso and whole body.
  const lean = { front: { hipR: [34, 0, 0], hip: [0, -0.04, -0.12], spine: [32, 0, 0], head: [-10, 0, 0] }, back: { hipR: [-6, 0, 0], hip: [0, -0.03, 0.06], spine: [-24, 0, 0], head: [-6, 0, 0] }, side: { hipR: [0, 0, -5], spine: [0, 0, -30], head: [0, 0, 8] } };
  lean.down = lean.front; lean.up = scaled(lean.back, 0.35);
  if (verb === 'turn') return once({ hipR: [0, -16, 0], spine: [0, -50, 0], head: [0, -14, 0] }, p, 'full');
  if (verb === 'move') return swing({ spine: [2, 20, 6], hipR: [0, 6, 0] }, { spine: [2, -20, -6], hipR: [0, -6, 0] }, 1.1, 'full');
  if (verb === 'lower' && !to) return once({ hip: [0, -0.34, -0.05], hipR: [16, 0, 0], spine: [16, 0, 0], knees: 12 }, p, 'full');
  return once(lean[to || (verb === 'raise' ? 'up' : 'front')], p, 'full');
}

export function creaturePose(p) {
  const { part, verb, to, both } = p, make = (pose, scope = 'full') => ({ make: () => ({ ...once(pose, p, scope) }) });
  if (part === 'tail') {
    if (verb === 'move') return { make: () => ({ loop: true, dur: 0.6, part: 'tail', sample: u => ({ tail: [16, 0, 0], tailWave: [52 * Math.sin(TAU * u), 52 * Math.cos(TAU * u)] }) }) };
    return make({ tail: [verb === 'lower' || to === 'down' ? -36 : to === 'side' ? 0 : 58, to === 'side' || verb === 'turn' ? -60 : 0, verb === 'bend' ? 40 : 0] }, 'tail');
  }
  if (part === 'wings') {
    if (verb === 'move') return { make: () => ({ loop: true, dur: 0.6, cycles: 2, part: 'wings', sample: u => ({ wings: { open: 1, beat: [36 * Math.sin(TAU * u), 36 * Math.cos(TAU * u)], up: 12 } }) }) };
    return make({ wings: verb === 'close' || verb === 'lower' ? { open: 0, fold: 1 } : { open: 1, up: to === 'up' || verb === 'raise' ? 42 : 12 } }, 'wings');
  }
  if (part === 'ears') return verb === 'move' ? { make: () => ({ loop: true, dur: 0.5, part: 'limbs', sample: u => ({ ear: { fwd: 16 * Math.sin(TAU * u) } }) }) } : make({ ear: { fwd: verb === 'lower' || to === 'down' || to === 'back' ? -40 : 18 } }, 'limbs');
  if (part === 'head' || part === 'neck') {
    if (verb === 'move') return { make: () => ({ loop: true, dur: 0.9, part: 'head', sample: u => ({ neck: [0, 16 * Math.sin(TAU * u), 0], head: [0, 20 * Math.sin(TAU * u - 0.5), 0] }) }) };
    if (to === 'behind') return make({ spine: [0, -14, 0], neck: [0, -58, 0], head: [0, -56, 0] }, 'head');
    const at = { up: { neck: [-34, 0, 0], head: [-20, 0, 0] }, down: { neck: [44, 0, 0], head: [18, 0, 0] }, side: { neck: [0, -34, 0], head: [0, -34, 0] }, front: { neck: [14, 0, 0] }, back: { neck: [-34, 0, 0] } };
    if (verb === 'tilt') return make({ neck: [0, 0, -8], head: [0, 0, -26] }, 'head');
    return make(at[to || (verb === 'lower' ? 'down' : verb === 'raise' ? 'up' : 'side')], 'head');
  }
  if (['leg', 'foot', 'hand', 'arm', 'knee'].includes(part)) {
    const hind = part === 'leg' && to === 'back', free = { free: [verb === 'extend' ? 78 : 46, 3, verb === 'extend' ? 0.05 : 0.75] };
    return { make: R => once({ hip: [0, -0.02, 0], [R.legs.some(l => l.front) && !hind ? (both ? 'front' : 'frontR') : both ? 'hind' : 'hindR']: free, ...(both && !hind ? { hipR: [-38, 0, 0], neck: [20, 0, 0] } : {}) }, p, 'full') };
  }
  if (verb === 'turn') return make({ hipR: [0, -14, 0], spine: [0, -26, 0], neck: [0, -20, 0], head: [0, -10, 0] });
  if (verb === 'lower' || to === 'down') return make({ hip: [0, -0.34, 0], neck: [10, 0, 0] });
  if (verb === 'raise') return make({ hip: [0, 0.03, 0], hipR: [-16, 0, 0], neck: [8, 0, 0] });
  if (verb === 'tilt' && (to === 'side' || !to)) return make({ hipR: [0, 0, -14] });
  if (verb === 'move') return { make: () => ({ loop: true, dur: 0.8, sample: u => ({ hipR: [0, 6 * Math.sin(TAU * u), 7 * Math.sin(TAU * u)], spine: [0, -9 * Math.sin(TAU * u), 0] }) }) };
  return make({ hipR: [to === 'back' ? -14 : 14, 0, 0], neck: [to === 'back' ? 10 : -10, 0, 0] });
}
