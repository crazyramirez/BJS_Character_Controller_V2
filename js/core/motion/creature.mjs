/**
 * Creature engine: one pose vocabulary for four legs, two, eight, none, fins,
 * wings and plain objects. Everything is relative to the animal's own bind
 * pose and proportions, so the same action fits a mouse and a horse.
 *
 *   hip, hipR, spine, neck, head   offsets in leg lengths / degrees
 *   tail [up, side, curl]  tailWave, bodyWave, bodyRise: travelling waves
 *   leg(leg, i) or feet/front/hind/frontL…: { at, pitch, yaw, free, w, tuck }
 *     free [swing forward, spread, fold 0…1] replaces the planted foot by w;
 *     tuck 0…1 folds the leg along the ground beside a lying body, 2 with
 *     the knee up, as in sitting
 *   wings { open, fold, beat, up, sweep, twist }   limbs { up, fwd, curl, wave }
 *   air, floor, lift, size [x,y,z]
 */
import { DEG, TAU, add, axisQ, between, clamp, cross, dist, dot, euler, fract, len, lerp, loopNoise, norm, qinv, qmul, qnorm, qrot, rx, ry, rz, scale, smooth, sub, QI } from './math.mjs';
import { follow, hull, lowest } from './human.mjs';
import { creaturePose } from './directives.mjs';
import { curve, leap } from './timeline.mjs';
import { softContact } from './physics.mjs';
import { creaturePhysics } from './creature-physics.mjs';
import { CREATURE_ACTIONS, ALIASES } from './creature-actions.mjs';

const BODY = { hip: 3, hipR: 3, spine: 3, neck: 3, head: 3, tail: 3, tailWave: 4, bodyWave: 2, bodyRise: 2, coil: 1, air: 1, floor: 1, lift: 1, size: 3, level: 1, snout: 1, borne: 1 };
const LEG = 11, WING = 7, LIMB = 5, UP = [0, 1, 0];

export function creatureEngine(rig) {
  const { rest, body, ground, cloud, plan, parent } = rig;
  const { hips, spine, neck, head, tail } = body, U = unitOf(rig);
  const AT = {}; let size = 0;
  for (const [name, n] of Object.entries(BODY)) { AT[name] = [size, n]; size += n; }
  const legs = body.legs.map(l => legModel(rig, l)), wings = body.wings.map(w => wingModel(rig, w, U)), limbs = body.limbs;
  const at = (kind, i) => ({ leg: size, wing: size + legs.length * LEG, limb: size + legs.length * LEG + wings.length * WING }[kind] + i * { leg: LEG, wing: WING, limb: LIMB }[kind]);
  const total = at('limb', limbs.length);

  // Which legs are the front ones, the hind ones, and their order nose → tail.
  const order = [...new Set(legs.map(l => l.pair))].sort((a, b) => a - b);
  legs.forEach(l => { l.row = order.indexOf(l.pair); l.rows = order.length; l.front = order.length > 1 && l.row === 0; l.hind = l.row === order.length - 1; });
  const flying = wings.filter(w => w.big);
  const swimmer = plan === 'fish' || plan === 'serpent';
  // Head → tail order with arc length, for bodies that move in waves.
  const line = [...tail.slice().reverse(), hips, ...spine, ...neck, head].filter((j, i, all) => all.indexOf(j) === i).reverse();
  const arc = new Map(); let run = 0;
  line.forEach((j, i) => { if (i) run += dist(rest[j], rest[line[i - 1]]); arc.set(j, run); });
  const waves = plan === 'fish' ? 0.85 : 1.6;
  const coils = plan === 'serpent' ? spiral() : null;
  /** Heading of every joint when the body lies in a flat spiral, head in the middle and looking ahead. */
  function spiral() {
    const wide = line.map(j => { const y = cloud.filter(c => c.j === j).map(c => c.p[1]); return y.length ? Math.max(...y) - Math.min(...y) : 0; }).sort((a, b) => a - b)[line.length >> 1];
    const step = run / Math.max(line.length - 1, 1), inner = Math.max(1.05 * wide, step / 0.78), pitch = Math.max(1.3 * wide, 1e-6) / TAU;
    const turn = d => (Math.sqrt(inner * inner + 2 * pitch * d) - inner) / pitch / DEG;
    const own = line.map((j, i) => { // each joint leads the piece of body beyond it, seen from the hips
      const k = line.indexOf(hips), next = i <= k ? line[i - 1] : line[i + 1], a = next === undefined ? null : i < k ? sub(rest[next], rest[j]) : i === k ? sub(rest[next], rest[line[i + 1] ?? j]) : sub(rest[j], rest[next]);
      return { at: next === undefined || i === k ? arc.get(j) : (arc.get(j) + arc.get(next)) / 2, bent: a ? Math.atan2(a[0], a[2]) / DEG : 0 };
    });
    const middle = turn(own[line.indexOf(hips)].at), front = wrap(turn(own[0].at) - middle);
    return new Map(line.map((j, i) => [j, turn(own[i].at) - middle - front - own[i].bent]));
  }
  // Sideways means across the tail, whether it sticks out or hangs down.
  const tailEnd = tail.length ? tailTip(rig) : null, tailNext = k => (k + 1 < tail.length ? rest[tail[k + 1]] : tailEnd);
  const tailSide = tail.map((j, k) => norm(cross(norm(sub(tailNext(k), rest[j]), [0, 0, -1]), [1, 0, 0]), [0, -1, 0]));
  const thick = tail.map((j, k) => { const a = rest[j], d = norm(sub(tailNext(k), a)), r = cloud.filter(c => c.j === j).map(c => { const e = sub(c.p, a); return len(sub(e, scale(d, dot(e, d)))); }).sort((x, y) => x - y); return clamp(r[Math.floor(r.length * 0.9)] || 0, 0.015 * U, 0.34 * U); });
  const fur = tail.map(j => hull(cloud).filter(c => c.j === j).map(c => sub(c.p, rest[j])));
  const tailSet = new Set(tail), grounded = new Set(cloud.map(c => c.j).filter(j => !tailSet.has(j)));
  const limbSet = new Set(legs.flatMap(l => [...l.joints, l.toe])), torso = new Set([...grounded].filter(j => !limbSet.has(j) && !wings.some(w => w.joints.includes(j)))), belly = legs.length ? hull(cloud).filter(c => torso.has(c.j)) : [];
  // Shoulders, haunches and the root of the tail rest on the ground too.
  if (belly.length) for (const l of legs) { const j = l.up >= 0 ? l.up : hips; belly.push({ j, p: rest[l.root], r: l.haunch }); if (l.sideways) belly.push(...hull(cloud).filter(c => c.j === l.root && dist(c.p, rest[l.root]) < 0.8 * l.full).map(c => ({ j, p: c.p }))); }
  if (belly.length && tail.length) belly.push({ j: hips, p: rest[tail[0]], r: thick[0] });
  // An abdomen behind the legs is trunk, not a tail that gives way.
  if (belly.length && plan === 'multiped') tail.forEach((j, k) => { if (thick[k] > 0.24 * U) belly.push(...hull(cloud).filter(c => c.j === j)); });
  const bellyRest = Math.min(...belly.map(c => c.p[1] - (c.r || 0)), Infinity) - ground;
  const context = { plan, sprawl: plan === 'quadruped' && legs.some(l => l.sideways), legs, wings, flying, limbs, unit: U, hipsAt: rest[hips], tail: tail.length, length: run, neckLength: neck.length ? dist(rest[neck[0]], rest[head]) / U : 0, trunk: Math.abs(rest[neck[0] ?? head][2] - rest[hips][2]) / U, snout: (rest[head][1] - ground) / U, heavy: clamp((U - 0.25) / 1.2, 0, 1), ...build0(), hipHeight: (rest[hips][1] - ground) / U, wingOpen: wings.some(w => w.big && w.spread > 0.55) };

  const muzzle = cloud.filter(c => c.j === head).map(c => sub(c.p, rest[head])).sort((a, b) => a[1] - b[1]).filter((_, i, all) => i < 24 || i % Math.ceil(all.length / 24) === 0);

  /** Measures the postures are built from, in leg lengths. */
  function build0() {
    const z0 = rest[hips][2], z1 = rest[neck[0] ?? head][2], mid = (z0 + z1) / 2, low = test => belly.filter(c => test(c.p[2])).reduce((m, c) => (c.p[1] - (c.r || 0) < m[1] ? [0, c.p[1] - (c.r || 0), c.p[2]] : m), [0, Infinity, 0]);
    const back = low(z => z < mid), fore = low(z => z >= mid && z < z1 + 0.2 * U), both = back[1] < Infinity && fore[1] < Infinity && fore[2] - back[2] > 0.15 * U;
    const span = Math.max(z1 - z0, 0.1 * U), rump = belly.filter(c => c.p[2] < z0 + 0.25 * span).reduce((m, c) => Math.min(m, c.p[1] - (c.r || 0)), rest[hips][1]);
    const reach = cloud.filter(c => c.j === head).reduce((m, c) => Math.max(m, dist(c.p, rest[head])), 0), lead = legs.find(l => l.row === 0) || legs[0];
    return {
      lever: clamp(1.12 / Math.max((z1 - z0) / U, 0.1), 0.25, 1), // a long trunk tips less for the same reach
      give: Math.min(...legs.map(l => l.give), 9), // how far planted feet let the trunk travel
      room: legs.length ? clamp((bellyRest / U) / 0.42, 0.12, 1) : 1, // how far the belly is from the ground
      lieTilt: both ? clamp(Math.atan2(fore[1] - back[1], fore[2] - back[2]) / DEG, -14, 14) : 0, // chest and rump both touch
      neckRise: neck.length ? clamp(Math.atan2(rest[head][1] - rest[neck[0]][1], Math.abs(rest[head][2] - rest[neck[0]][2]) + 1e-6) / DEG, -30, 90) * 2 * neck.length / (neck.length + 1) : 0, // the bend that lays the neck in line with the trunk
      rump: (rest[hips][1] - rump) / U, neckY: (rest[neck[0] ?? head][1] - ground) / U, jaw: reach / U, foreY: lead ? (rest[lead.root][1] - ground) / U : 0, foreZ: lead ? (rest[lead.root][2] - z0) / U : 0, foreFull: lead ? (lead.full + lead.home[1] - ground) / U : 0,
    };
  }

  function vector(pose = {}) {
    const v = new Float64Array(total), put = (o, values, n) => { for (let k = 0; k < n; k++) v[o + k] = values?.[k] ?? 0; };
    for (const [name, [o, n]] of Object.entries(AT)) {
      const value = pose[name];
      if (name === 'size') put(o, value || [1, 1, 1], 3); else put(o, typeof value === 'number' ? [value] : value, n);
    }
    // Bodies carried close to the ground have less room to bob and crouch in.
    if (legs.length && !(pose.floor > 0)) {
      const turn = (o, f) => { const whole = 360 * Math.round(v[o] / 360); v[o] = whole + (v[o] - whole) * f; }, side = Math.sqrt(context.room), o = AT.hip[0];
      turn(AT.hipR[0], context.lever); v[AT.spine[0]] *= context.lever; v[AT.spine[0] + 1] *= context.lever; v[AT.spine[0] + 2] *= side; turn(AT.hipR[0] + 2, side);
      if (v[o + 1] < 0) v[o + 1] *= context.room;
      if (context.sprawl) { // a long body close to the ground can hardly tip its nose down
        const p = v[AT.hipR[0]] + v[AT.spine[0]], most = Math.asin(clamp(bellyRest / U / Math.max(context.trunk, 0.2), 0.01, 0.9)) / DEG;
        if (p > 0) { const f = most * Math.tanh(p / most) / p; v[AT.hipR[0]] *= f; v[AT.spine[0]] *= f; }
      }
      if (!pose.turning) { turn(AT.hipR[0] + 1, context.lever); v[o + 2] = clamp(v[o + 2] * side, -0.6 * context.give, 0.6 * context.give); }
    }
    legs.forEach((l, i) => {
      const s = l.side > 0 ? 'L' : 'R', group = l.front ? 'front' : l.hind ? 'hind' : 'mid';
      const spec = { ...pose.feet, ...pose[group], ...pose[group + s], ...pose.leg?.(l, i) };
      const free = spec.w ?? (spec.free ? 1 : pose.air ?? 0), f = spec.free || [0, 6, 0.25];
      put(at('leg', i), [...(spec.at || [0, 0, 0]), spec.pitch || 0, spec.yaw || 0, free, ...f, spec.lead || 0, spec.tuck || 0], LEG);
    });
    wings.forEach((w, i) => {
      const s = { ...pose.wings, ...pose[w.side > 0 ? 'wingL' : 'wingR'] }, set = pose.wings || pose[w.side > 0 ? 'wingL' : 'wingR'];
      put(at('wing', i), [s.open ?? 0, s.fold ?? (w.big && !set?.open && !s.open ? w.spread * 0.8 : 0), ...(s.beat || [0, 0]), s.up || 0, s.sweep || 0, s.twist || 0], WING);
    });
    limbs.forEach((l, i) => { const s = { ...pose.limbs, ...pose[l.kind] }; put(at('limb', i), [s.up || 0, s.fwd || 0, s.curl || 0, ...(s.wave || [0, 0])], LIMB); });
    return v;
  }

  /** Trunk, tail and where every foot wants to be: all but the legs. */
  function stand(v) {
    const D = new Array(rest.length).fill(null), get = name => { const [o, n] = AT[name]; return v.subarray(o, o + n); };
    const air = clamp(v[AT.air[0]], 0, 1), floor = clamp(v[AT.floor[0]], 0, 1), hip = get('hip'), h = get('hipR'), sp = get('spine'), nk = get('neck'), hd = get('head'), tl = get('tail');
    D[hips] = euler(h[0], h[1], h[2]);
    const chain = (list, start, a) => { let q = start; const n = list.length; list.forEach(j => { q = qmul(q, euler(a[0] / n, a[1] / n, a[2] / n)); D[j] = q; }); return q; };
    const chest = chain(spine.filter(j => j !== hips), D[hips], sp);
    const throat = chain(neck, chest, nk);
    // `level` keeps the gaze steady however the body tilts.
    const level = v[AT.level[0]], gaze = qmul(throat, euler(hd[0], hd[1], hd[2]));
    D[head] = level > 0 ? lookLevel(gaze, level) : gaze;
    const tw = get('tailWave'), n = tail.length;
    let q = D[hips];
    tail.forEach((j, k) => {
      const w = (k + 1) / n, base = k === 0 ? 0.45 : 0.55 / Math.max(n - 1, 1), p = 1.9 * k / Math.max(n - 1, 1), c = Math.cos(p), s = Math.sin(p), grow = (0.6 + 0.8 * w) / n;
      q = qmul(q, qmul(rx(tl[0] * base + tl[2] * 2 * w / (n + 1) + (tw[2] * c - tw[3] * s) * grow), axisQ(tailSide[k], tl[1] * base + (tw[0] * c - tw[1] * s) * grow)));
      D[j] = q;
    });
    const bw = get('bodyWave'), br = get('bodyRise');
    if (swimmer || Math.abs(bw[0]) + Math.abs(bw[1]) + Math.abs(br[0]) + Math.abs(br[1]) > 1e-6) for (const j of line) {
      const s = arc.get(j) / (run || 1), p = TAU * waves * s, c = Math.cos(p), k = Math.sin(p), grow = plan === 'fish' ? 0.12 + 1.1 * s * s : 0.7 + 0.3 * smooth(s * 5);
      D[j] = qmul(qmul(ry((bw[0] * c - bw[1] * k) * grow), rx((br[0] * c - br[1] * k) * grow)), D[j] || QI);
    }
    const coil = coils ? v[AT.coil[0]] : 0;
    if (coil) for (const j of line) D[j] = qmul(ry(coil * coils.get(j)), D[j] || QI);

    let P = add(rest[hips], scale(hip, U));
    const place = j => { // position of a trunk joint for the current rotations
      const path = [];
      for (let i = j; i !== hips && i >= 0; i = parent[i]) path.push(i);
      let p = P, up = hips;
      while (path.length) { const i = path.pop(); p = add(p, qrot(D[up] || QI, sub(rest[i], rest[up]))); D[i] ||= D[up]; up = i; }
      return p;
    };
    const feet = legs.map((l, i) => {
      const o = at('leg', i), yaw = v[o + 4];
      const tilt = l.tilt(v[o + 3], yaw, v[o + 1]); // heels lift around the toes
      return { target: add(add(l.home, tilt), scale([v[o], v[o + 1], v[o + 2]], U)), y: v[o + 1], pitch: v[o + 3], yaw, free: Math.max(air, clamp(v[o + 5], 0, 1)), swing: v[o + 6], spread: v[o + 7], fold: v[o + 8], tuck: l.lay ? clamp(v[o + 10], 0, 1) : 0, knee: clamp(v[o + 10] - 1, 0, 1) };
    });
    // How far too high the root of a planted leg is for its foot to reach.
    const short = (l, i) => {
      const f = feet[i], S = place(l.root), flat = Math.hypot(f.target[0] - S[0], f.target[2] - S[2]);
      const top = f.target[1] + Math.sqrt(Math.max((l.full * l.straight) ** 2 - flat * flat, (0.3 * l.full) ** 2));
      return Math.max(0, S[1] - top) * (1 - f.free) * (1 - smooth(f.y / 0.012)) * (1 - floor);
    };
    return { D, P, air, floor, hip, chest, feet, place, short, move: y => { P = [P[0], P[1] + y, P[2]]; return P; } };
  }

  /** Missing leg length at the front and at the back, in leg lengths. */
  function needs(v) {
    const s = stand(v); let front = 0, hind = 0;
    legs.forEach((l, i) => { const x = s.short(l, i) / U; if (l.rows > 1 && l.row < l.rows / 2) front = Math.max(front, x); else hind = Math.max(hind, x); });
    return legs.some(l => l.rows > 1) ? [front, hind] : [0, hind];
  }

  // A neck that can lift itself off the ground does not push the trunk up.
  const nape = new Set(legs.length && neck.length && neckLift() ? [...neck, head] : []);
  function neckLift() { return rest[neck[0]] && dist(rest[neck[0]], rest[head]) / U > 0.12; }
  function trunkLow(D, place, alone) {
    let low = Infinity; const at = new Map();
    for (const c of belly) { if (alone && nape.has(c.j)) continue; if (!at.has(c.j)) at.set(c.j, place(c.j)); low = Math.min(low, at.get(c.j)[1] + qrot(D[c.j] || QI, sub(c.p, rest[c.j]))[1] - (c.r || 0)); }
    return low - ground;
  }

  // Squash and stretch follow the axes of the body, wherever it leans.
  function lowestSquashed({ P, D, root, size }) {
    const H = D[hips], back = qinv(H); let low = Infinity;
    for (const c of hull(cloud)) if (P[c.j]) low = Math.min(low, root[1] + qrot(H, qrot(back, sub(add(P[c.j], qrot(D[c.j], sub(c.p, rest[c.j]))), root)).map((x, k) => x * size[k]))[1]);
    return low;
  }

  function solve(v, room = null) {
    const { D, air, floor, hip, chest, feet, place, short, move } = stand(v), get = name => { const [o, n] = AT[name]; return v.subarray(o, o + n); };
    let P = move(0);
    const upright = smooth((qrot(D[hips], UP)[1] - 0.32) / 0.34); // on its side or back everything goes where it falls
    const trunk = () => { const whole = upright < 1 || !nape.size ? trunkLow(D, place) : 0; return upright > 0 && nape.size ? lerp(whole, trunkLow(D, place, true), upright) : whole; };
    if (legs.length) {
      if (!v[AT.borne[0]]) P = move(-Math.max(...legs.map(short)));
      if (belly.length && floor < 1) { // the belly is as solid as the feet
        const miss = Math.min(bellyRest, 0.01 * U) - trunk();
        if (miss > 0) P = move(miss * (1 - floor));
      }
      if (floor > 0 && belly.length) P = move((v[AT.lift[0]] * U - trunk()) * smooth(floor / 0.4)); // lie down first, fold the legs after
    }
    const nod = D[head]; // feelers stay up while the head goes down
    if (legs.length && neck.length && muzzle.length && context.neckLength > 0.12) reachDown(v[AT.snout[0]], place, D, chest, upright);
    legs.forEach((l, i) => {
      const f = feet[i], up = l.up >= 0 ? (D[l.up] || QI) : D[hips];
      let base = up, S;
      if (l.shoulder >= 0) { // the shoulder blade swings with the leg
        const S0 = place(l.root), d = qrot([-up[0], -up[1], -up[2], up[3]], sub(f.target, S0)), a = wrap((Math.atan2(d[2], -d[1]) - Math.atan2(l.e0[2], -l.e0[1])) / DEG);
        const turn = (Math.abs(a) > 60 ? Math.sign(a) * (180 - Math.abs(a)) / 2 : a) * smooth((len(d) / l.full - 0.2) / 0.4); // neither a leg that comes full circle nor a paw under the chest flips it
        D[l.shoulder] = qmul(up, rx(-0.28 * clamp(lerp(turn, f.swing, f.free), -60, 60)));
      }
      S = place(l.root);
      let Q = null, t = 0;
      // A leg hangs free sooner when its paw is right under its shoulder or its body on its side: no direction leads to the ground.
      const lost = Math.max(1 - smooth((dist(f.target, S) / l.full - 0.2) / 0.3), 1 - upright), loose = f.free + (1 - f.free) * lost * smooth(f.free / 0.3);
      if (f.free < 1) {
        const d = sub(f.target, S), lifted = smooth(f.y / 0.1);
        if (lifted > 0) { // a paw swings through below its shoulder, never up against it
          const room = Math.min(0.27 * l.full, 0.45 * (S[1] - ground)), y = Math.sqrt(Math.max(0, room * room - d[0] * d[0] - d[2] * d[2])), over = d[1] + y;
          d[1] -= lifted * upright * (over + Math.hypot(over, 0.05 * l.full)) / 2;
        }
        const far = len(d) / l.full;
        // A leg in the air nears full stretch softly: knees never snap straight.
        const from = lerp(l.straight - 0.012, 0.88, lifted), give = lerp(0.036, 0.1, lifted), want = clamp(far < from ? far : from + give * (1 - Math.exp((from - far) / give)), 0.12, 0.997) * l.full;
        t = l.fit(want, lifted);
        const e = qrot(base, l.end(t, lifted));
        Q = l.angles(t, lifted).map(a => qmul(qmul(between(norm(e), norm(d)), base), axisQ(l.hinge, a)));
      }
      if (f.free > 0) {
        let turn = qmul(base, l.sideways ? qmul(axisQ(l.normal, f.swing), ry(l.side * f.spread)) : qmul(rx(-f.swing), rz(l.side * f.spread)));
        let fold = f.fold;
        const near = upright * (1 - air) * (l.sideways ? 1 : 1 - floor);
        if (near > 0) { // a paw in the air bends, or swings up, rather than cut through the ground
          const floorY = ground + 0.02 * U + (l.sole ? -l.sole[1] : 0) * 0.6, dive = -qrot(turn, l.end(fold, 1))[1] / l.full, bends = near * smooth((dive - 0.4) / 0.3), clear = k => S[1] + qrot(turn, l.end(k, 1))[1] - floorY;
          if (bends > 0 && clear(fold) < 0) { let lo = fold, hi = Math.max(fold, 1.35); for (let k = 0; k < 10; k++) { const m = (lo + hi) / 2; if (clear(m) < 0) lo = m; else hi = m; } fold = lerp(fold, hi, bends); }
          if (l.sideways) { // legs that stick out swing up from the ground
            const points = l.reach(fold, 1).map(p => qrot(turn, p)), e = points.at(-1), axis = cross(norm([e[0], 0, e[2]], [l.side, 0, 0]), UP);
            const under = a => { const q = axisQ(axis, a); return Math.min(...points.map(p => qrot(q, p)[1])) + S[1] - floorY < 0; };
            if (under(0)) { let lo = 0, hi = clamp(90 - Math.atan2(e[1], Math.hypot(e[0], e[2])) / DEG, 0, 90); for (let k = 0; k < 9; k++) { const m = (lo + hi) / 2; if (under(m)) lo = m; else hi = m; } turn = qmul(axisQ(axis, hi * near), turn); }
          }
        }
        const F = l.angles(fold, 1).map(a => qmul(turn, axisQ(l.hinge, a)));
        Q = Q ? bendTo(Q, F, loose, base) : F;
      }
      const T = (room || f.tuck > 0) && l.lay ? l.lay(S, base, D[hips], ground, f.knee) : null;
      const toeTurn = (Q, tuck) => {
        const last = Q[Q.length - 1], flat = qmul(ry(f.yaw), rx(f.pitch * (1 - tuck))), q = slerpQ(flat, qmul(last, rx(l.sole && !l.hind ? 34 * clamp(f.fold, 0, 1) : 12)), loose * (1 - tuck));
        return T && T.length > Q.length ? slerpQ(q, T[Q.length], tuck) : q;
      };
      if (room) { room[i] = T ? upright * Math.max(1 - air, floor) * l.cramped(S, w => { const B = bendTo(Q, T, w, base); return [B, l.toe >= 0 ? toeTurn(B, w) : null]; }, ground, f.tuck, 1 - smooth(Math.max(f.tuck, floor, f.free) / 0.2)) : 0; return; }
      if (T) Q = bendTo(Q, T, f.tuck, base);
      if (l.lay && upright > 0 && f.tuck < 1 && (f.tuck > 0 || floor > 0 || f.free > 0)) { // what is still a little low bends out of the way
        const crook = x => (x ? Q.map((q, k) => qmul(q, axisQ(l.hinge, x * l.bias[k]))) : Q), under = x => { const B = crook(x); return ground - l.low(S, B, l.toe >= 0 ? toeTurn(B, f.tuck) : null); }, dips = x => under(x) > 0.003 * U, deep = under(0);
        if (deep > 0.003 * U) { let lo = 0, hi = 0.7; for (let k = 0; k < 8; k++) { const m = (lo + hi) / 2; if (dips(m)) lo = m; else hi = m; } Q = crook(Math.min(hi, 0.7 * (deep / U - 0.003) / 0.08) * upright * smooth(Math.max(f.tuck, floor, f.free) / 0.3)); }
      }
      l.joints.forEach((j, k) => { D[j] = Q[Math.min(k, Q.length - 1)]; });
      if (l.toe >= 0) D[l.toe] = toeTurn(Q, f.tuck);
    });
    if (room) return room;
    wings.forEach((w, i) => {
      const o = at('wing', i), [open, fold, bs, bc, up, sweep, twist] = v.subarray(o, o + WING), base = D[parent[w.joints[0]]] || chest;
      const n1 = w.joints.length, keep = Math.max(0, 1 - open - fold);
      if (w.shoulder >= 0) D[w.shoulder] = qmul(D[parent[w.shoulder]] || chest, w.big ? rz(w.side * 0.25 * (up + bs)) : QI);
      let hold = QI;
      w.joints.forEach((j, k) => {
        const p = 1.1 * k / Math.max(n1 - 1, 1), beat = bs * Math.cos(p) - bc * Math.sin(p);
        if (w.big) {
          const dir = norm(add(scale(w.dirs[k], keep), add(scale(w.open[k], open), scale(w.folded[k], fold))));
          hold = between(w.dirs[k], dir);
          D[j] = qmul(base, qmul(qmul(rz(w.side * (up + beat)), ry(-w.side * sweep)), qmul(axisQ(dir, w.side * twist), hold)));
        } else { // small arms: reach forward and curl
          D[j] = qmul(base, qmul(rx(-(up + beat) * (k ? 1 + 0.5 * k : 1)), ry(-w.side * sweep)));
        }
      });
    });
    limbs.forEach((l, i) => {
      const o = at('limb', i), [up, fwd, curl, ws, wc] = v.subarray(o, o + LIMB), count = l.joints.length;
      let b = l.kind === 'ear' && plan === 'multiped' ? slerpQ(D[head], nod, 0.85) : D[parent[l.joints[0]]] || (l.kind === 'ear' ? D[head] : chest);
      const out = l.side;
      l.joints.forEach((j, k) => {
        const p = 1.4 * k / Math.max(count - 1, 1) + (l.index || 0) * 0.9, a = (ws * Math.cos(p) - wc * Math.sin(p)) / (k ? 1.6 : 1), share = k === 0 ? 1 : 0.25;
        b = qmul(b, l.kind === 'ear' ? qmul(rx(-(fwd * share + curl / count + a)), rz(-out * up * share)) : qmul(rz(out * (up * share + curl / count + a)), ry(-out * fwd * share)));
        D[j] = b;
      });
    });
    if (swimmer) { // the body swings around its own centre, the hips do not lead
      const pose = follow(rig, D, hips, P), rolled = smooth(Math.abs(v[AT.coil[0]]) * 2); let x = 0, z = 0;
      line.forEach(j => { x += pose.P[j][0] - rest[j][0]; z += pose.P[j][2] - rest[j][2]; });
      P = [P[0] - x / line.length + hip[0] * U, P[1], P[2] - rolled * (z / line.length - hip[2] * U)];
    }
    const pose = follow(rig, D, hips, P);
    const size = get('size'), scaled = Math.abs(size[1] - 1) + Math.abs(size[0] - 1) + Math.abs(size[2] - 1) > 1e-4;
    if (scaled) pose.size = Array.from(size);
    const rests = smooth(floor / 0.4), freeLegs = feet.reduce((m, f) => Math.max(m, f.free), legs.length ? 0 : 1);
    if (rests > 0 || freeLegs > 0 || upright < 1) {
      const low = (scaled ? lowestSquashed(pose) : lowest(rig, pose, legs.length ? grounded : null)) - ground;
      const shift = Math.max((v[AT.lift[0]] * U - low) * rests * (belly.length ? 1 - upright : 1), 0.006 * U * Math.log1p(Math.exp(Math.min(-low / U - 0.012, 3) / 0.006)));
      if (rests > 0 || shift > 1e-5 * U) { pose.P.forEach(p => { if (p) p[1] += shift; }); pose.root = [pose.root[0], pose.root[1] + shift, pose.root[2]]; pose.shift = shift; }
    }
    if (tail.length && legs.length && layTail(pose)) return { ...follow(rig, pose.D, hips, pose.root), shift: pose.shift, laid: true };
    return pose;
  }

  /**
   * Every leg said twice: where its foot is and how it is folded. A planted
   * leg can then let go, and a free one touch down, without a jump.
   */
  function trueLegs(v) {
    const pose = solve(v), air = clamp(v[AT.air[0]], 0, 1);
    legs.forEach((l, i) => {
      const o = at('leg', i), w = Math.max(air, clamp(v[o + 5], 0, 1)), last = l.joints.at(-1), foot = l.toe >= 0 ? pose.P[l.toe] : add(pose.P[last], qrot(pose.D[last], sub(l.home, rest[last])));
      const t = l.tilt(v[o + 3], v[o + 4], w < 0.5 ? 0 : 1);
      if (w >= 0.5 || v[o + 10] > 0.5) for (let k = 0; k < 3; k++) v[o + k] = (foot[k] - l.home[k] - t[k]) / U;
      if (w < 0.5) {
        const base = l.up >= 0 ? pose.D[l.up] : pose.D[hips], d = qrot([-base[0], -base[1], -base[2], base[3]], sub(foot, pose.P[l.root])), fold = l.fit(clamp(len(d), 0.12 * l.full, 0.995 * l.full), 1), e = l.end(fold, 1);
        const swing = l.sideways ? (Math.atan2(d[1], Math.hypot(d[0], d[2])) - Math.atan2(e[1], Math.hypot(e[0], e[2]))) / DEG * (l.lifts) : wrap((Math.atan2(d[2], -d[1]) - Math.atan2(e[2], -e[1])) / DEG);
        const spread = l.side * (l.sideways ? wrap((Math.atan2(d[0], d[2]) - Math.atan2(e[0], e[2])) / DEG) : wrap((Math.atan2(d[0], -d[1]) - Math.atan2(e[0], -e[1])) / DEG));
        v[o + 6] = swing; v[o + 7] = spread; v[o + 8] = fold;
      }
    });
    return v;
  }

  /**
   * The mouth meets the ground when it should and never goes through it: the
   * neck swings down from its root as one piece and the head opens towards
   * the grass instead of curling under the chest.
   */
  function reachDown(want, place, D, chest, upright) {
    const list = [...neck, head], start = list.map(j => D[j]), axis = norm(qrot(chest, [1, 0, 0])), floorY = ground + 0.012 * U;
    const down = q => Math.asin(clamp(-q[1], -1, 1)) / DEG, nod = down(qrot(start.at(-1), [0, 0, 1]));
    const line = norm(sub(place(head), place(neck[0]))), hang = Math.atan2(-line[1], Math.max(dot(line, cross(axis, UP)), -0.2)) / DEG;
    const pose = a => { list.forEach((j, i) => { D[j] = qmul(axisQ(axis, i < neck.length ? a * lerp(0.94, 1.04, i / Math.max(neck.length - 1, 1)) : a > 0 ? Math.max(Math.min(0.62 * a, 64 - nod), 0) : a), start[i]); }); };
    const height = a => { pose(a); const p = place(head); let y = Infinity; for (const q of muzzle) y = Math.min(y, p[1] + qrot(D[head], q)[1]); return y - floorY; };
    const now = height(0);
    if ((want <= 0 && now >= 0) || upright <= 0) { pose(0); return; }
    let lo = now > 0 ? 0 : -75, hi = now > 0 ? clamp(86 - hang, 0, 130) : 0; // height falls as the angle grows
    for (let k = 0; k < 13; k++) { const m = (lo + hi) / 2; if (height(m) > 0) lo = m; else hi = m; }
    pose((now > 0 ? want : 1) * upright * (lo + hi) / 2);
  }

  // How much a tail has to lift so that no part of it points forward under the
  // body: a droopy mood on a sitting animal. Smooth, as a function of the pose.
  const slope = tail.map((j, k) => { const d = sub(tailNext(k), rest[j]); return Math.atan2(-d[1], -d[2]) / DEG; });
  function tailClear(v) {
    const [o] = AT.tail, n = tail.length, w = (1 - clamp(v[AT.air[0]], 0, 1)) * smooth((Math.cos(v[AT.hipR[0] + 2] * DEG) - 0.5) / 0.3), soft = 12;
    if (w <= 0) return;
    let sum = 0, turn = 0, share = 0;
    tail.forEach((j, k) => {
      const base = k === 0 ? 0.45 : 0.55 / Math.max(n - 1, 1); share += base; turn += v[o] * base + v[o + 2] * 2 * (k + 1) / n / (n + 1);
      const below = slope[k] - v[AT.hipR[0]] - turn, most = Math.max(96, slope[k] + 10);
      if (slope[k] > -90) sum += Math.exp(Math.min((below - most) / share / soft, 30));
    });
    v[o] += w * soft * Math.log1p(sum);
  }

  // A tail that would sink into the ground lies on it instead.
  function layTail(pose, near = 0.05 * U) {
    const back = qrot(pose.D[hips], [0, 0, -1]), rear = norm([back[0], 0, back[2]], [0, 0, -1]), across = [rear[2], 0, -rear[0]];
    const start = tail.map(j => pose.D[j]), more = tail.map(() => 0); let changed = false;
    for (let pass = 0; pass < 6; pass++) {
    let p = pose.P[tail[0]], worst = 0;
    tail.forEach((j, k) => {
      const floorY = ground + Math.min(thick[k], thick[Math.min(k + 1, tail.length - 1)]) + Math.max(more[k], more[k + 1] || 0);
      const D = start[k], d = qrot(D, sub(tailNext(k), rest[j])), l = len(d), end = p[1] + d[1];
      let fix = QI;
      const over = (end - floorY) / near;
      if (over < 5 && l > 1e-6) { // it settles onto the ground rather than hitting it
        const goal = floorY - 0.015 * U + near * Math.log1p(Math.exp(Math.max(over, -30))), y = clamp(goal - p[1], -0.98 * l, 0.4 * l), side = dot(d, across), flat = norm(add(scale(rear, Math.max(dot(d, rear), 0.4 * l)), scale(across, side))), h = Math.sqrt(l * l - y * y);
        fix = slerpQ(QI, between(scale(d, 1 / l), norm([flat[0] * h, y, flat[2] * h])), smooth((5 - over) / 2.5)); changed = true;
      }
      pose.D[j] = qmul(fix, D);
      let low = Infinity; for (const c of fur[k]) low = Math.min(low, p[1] + qrot(pose.D[j], c)[1]);
      const miss = Math.max(0, ground - low); more[k] += miss; worst = Math.max(worst, miss);
      p = add(p, qrot(pose.D[j], sub(tailNext(k), rest[j])));
    });
    if (!changed || worst < 0.0005 * U) break;
    }
    return changed;
  }

  /** → { dur, loop, sample, speed?, cycles?, hold?, part } */
  function build(id, { side = 'right', style, seed = 0, rand = null, speed = null, dir = null, tempo = 1, pose = null } = {}) {
    const name = pose ? id : resolve(id), def = pose ? creaturePose(pose) : name && CREATURE_ACTIONS[name];
    if (!def) throw new Error(`This body cannot do that: ${id}`);
    const jitter = amount => (seed ? 1 + amount * (2 * rand() - 1) : 1);
    const spec = def.make({ ...context, jitter, dir, gait: style.gait, limp: style.limp, speed: speed || 0 }), rate = tempo * (spec.cycles ? (name === 'run' ? Math.min(style.gait.tempo ?? 1, 0.78 + 0.22 * (style.gait.tempo ?? 1)) : style.gait.tempo ?? 1) : /* legs at a gallop have little left to give */ style.tempo);
    const n = spec.cycles || 1, arc = spec.leap && leap({ gravity: 9.81 / clamp(U, 0.05, 6), ...spec.leap }), dur = (arc ? (spec.cut ? arc.at(spec.cut[1]) - arc.at(spec.cut[0]) : arc.dur) : spec.dur) * n / rate * jitter(0.06);
    let sample;
    if (spec.keys) {
      const keys = spec.keys.map(([t], i, all) => (seed && !arc && i && i < all.length - 1 ? clamp(t * jitter(0.05), all[i - 1][0] + 0.02, all[i + 1][0] - 0.02) : t));
      const poses = spec.keys.map(([, pose]) => vector({ ...spec.base, ...pose }));
      // Gravity decides how high the middle of the trunk is; the keys only its shape.
      const height = (v, t) => (spec.cut ? arc.pelvis(t) - arc.flight(t) : arc.pelvis(t)) + Math.sin(v[AT.hipR[0]] * DEG) * 0.5 * context.trunk, rise = legs.length ? AT.hip[0] + 1 : AT.lift[0];
      if (arc) keys.forEach((p, i) => { const t = arc.at(p); keys[i] = t / arc.dur; poses[i][rise] += legs.length ? height(poses[i], t) : arc.flight(t); });
      if (legs.length && poses.some(v => legs.some((_, i) => v[at('leg', i) + 5] > 0 || v[at('leg', i) + 10] > 0))) poses.forEach(trueLegs);
      sample = curve(poses.map((v, i) => [keys[i], v]), { loop: spec.loop });
      if (arc) {
        const shape = sample, law = legs.length ? height : (v, t) => arc.flight(t), extra = curve(poses.map((v, i) => [keys[i], [v[rise] - law(v, keys[i] * arc.dur)]]), {});
        sample = u => { const v = shape(u); v[rise] = extra(u)[0] + law(v, clamp(u, 0, 1) * arc.dur); return v; };
        if (spec.cut) { const whole = sample, [a, b] = spec.cut.map(p => arc.at(p) / arc.dur); sample = u => whole(lerp(a, b, clamp(u, 0, 1))); }
      }
    } else sample = u => vector({ ...spec.base, ...spec.sample(fract(u * n), u) });
    if (side === 'left') { const right = sample; sample = u => mirror(right(u)); }
    return { id: name, def: { ...spec, part: spec.part, stance: def.stance, from: def.from, to: def.to }, dur, loop: !!spec.loop, hold: !!spec.hold, real: !!spec.cycles, sample, speed: spec.speed ? spec.speed * rate : 0, cycles: spec.cycles, part: spec.part || 'full' };
  }

  function resolve(id) {
    const fits = n => CREATURE_ACTIONS[n] && (!CREATURE_ACTIONS[n].plans || CREATURE_ACTIONS[n].plans.includes(plan)) && (!CREATURE_ACTIONS[n].wings || flying.length);
    if (fits(id)) return id;
    return (ALIASES[id] || []).find(fits) || null;
  }

  const probe = { ...context, jitter: () => 1, dir: null, gait: {}, limp: 0, speed: 0 }, traits = new Map();
  const trait = (id, pose) => {
    const key = pose ? JSON.stringify(pose) : id;
    if (!traits.has(key)) { const spec = (pose ? creaturePose(pose) : CREATURE_ACTIONS[id])?.make(probe); traits.set(key, { part: spec?.part || 'full', loop: !!spec?.loop, travels: spec?.speed > 0, dur: spec?.dur || 1 }); }
    return traits.get(key);
  };
  const slotsOf = part => ({ head: ['neck', 'head'], tail: ['tail', 'tailWave'] })[part];
  function layer(under, over, part, weight = 1) {
    const out = Float64Array.from(under), index = [];
    for (const name of slotsOf(part) || []) for (let k = 0; k < AT[name][1]; k++) index.push(AT[name][0] + k);
    if (part === 'wings') wings.forEach((_, i) => { for (let k = 0; k < WING; k++) index.push(at('wing', i) + k); });
    if (part === 'limbs') limbs.forEach((_, i) => { for (let k = 0; k < LIMB; k++) index.push(at('limb', i) + k); });
    if (!index.length || part === 'full') { // whole-body gesture over a gait: add what differs from rest
      const zero = base(); for (const name of ['hipR', 'spine', 'neck', 'head', 'tail', 'tailWave']) for (let k = 0; k < AT[name][1]; k++) { const i = AT[name][0] + k; out[i] += weight * (over[i] - zero[i]); }
      return out;
    }
    for (const i of index) out[i] = lerp(under[i], over[i], weight);
    return out;
  }
  const mix = (a, b, t) => a.map((x, i) => lerp(x, b[i], t));

  function mirror(v) {
    const out = Float64Array.from(v), flip = (name, ks) => ks.forEach(k => { out[AT[name][0] + k] *= -1; });
    flip('hip', [0]); for (const n of ['hipR', 'spine', 'neck', 'head']) flip(n, [1, 2]);
    flip('tail', [1]); flip('tailWave', [0, 1]); flip('bodyWave', [0, 1]); flip('coil', [0]);
    const swap = (kind, list, same, width, fix = x => x) => list.forEach((a, i) => { const j = list.findIndex((b, k) => k !== i && b.side === -a.side && same(a, b)); if (j >= 0) for (let k = 0; k < width; k++) out[at(kind, i) + k] = fix(v[at(kind, j) + k], k); });
    swap('leg', legs, (a, b) => a.pair === b.pair, LEG, (x, k) => (k === 0 || k === 4 ? -x : x));
    swap('wing', wings, () => true, WING);
    swap('limb', limbs, (a, b) => a.kind === b.kind && a.index === b.index, LIMB);
    return out;
  }

  let zero = null;
  const base = () => zero || (zero = vector(CREATURE_ACTIONS.idle.rest?.(context) || {}));

  function finish(sample, { style, dur, loop, rand, seed }) {
    const noise = Array.from({ length: 5 }, () => loopNoise(rand, loop ? [1, 2, 3] : [1, 2, 3, 4])), breaths = Math.max(1, Math.round(dur / lerp(1.6, 3.8, context.heavy))), shake = Math.max(2, Math.round(dur * 10));
    const life = plan === 'object' || style.still ? 0 : 1, wander = seed ? 1.3 : 0.7, posture = style.posture;
    return u => {
      let t = u;
      if (style.steps) { const beats = Math.max(4, Math.round(dur * style.steps)), k = Math.floor(u * beats); t = (k + smooth((u * beats - k) / 0.55)) / beats; }
      const v = Float64Array.from(sample(t)), stand = 1 - Math.max(v[AT.air[0]], v[AT.floor[0]] * (legs.length ? 1 : 0));
      const plus = (name, a, w = 1) => { for (let k = 0; k < AT[name][1]; k++) v[AT[name][0] + k] += (a[k] || 0) * w; };
      const amp = lerp(1, style.amp, Math.max(stand, 0));
      for (const n of ['spine', 'neck', 'head', 'tail', 'tailWave']) for (let k = 0; k < AT[n][1]; k++) v[AT[n][0] + k] *= amp;
      // Moods: the same posture words, spoken with neck, ears and tail.
      if (life) {
        const down = (posture.spine?.[0] || 0) + (posture.head?.[0] || 0) * 0.6 + (posture.chest?.[0] || 0) * 1.4, low = posture.hip?.[1] || 0;
        const slump = (plan === 'multiped' ? 0.4 : 1) * (1 - smooth((v[AT.hipR[0]] + 0.5 * v[AT.neck[0]] - 12) / 16)); // a head already at the ground does not hang lower
        plus('neck', [clamp(down, -28, 40), 0, 0], stand * 0.8 * slump); plus('hip', [0, low * 1.1, 0], stand * slump); plus('tail', [clamp(-down * 1.6, -50, 45), 0, 0], stand * (tail.length ? 1 : 0));
        limbs.forEach((l, i) => { if (l.kind === 'ear') v[at('limb', i)] -= clamp(down, -10, 30) * (plan === 'multiped' ? 0.15 : 0.8); });
      }
      const p = loop ? u : u * 0.999, b = Math.sin(TAU * breaths * p);
      if (life && plan !== 'fish') { plus('hip', [0, 0.006 * b, 0], stand); plus('spine', [-0.7 * b, 0, 0]); plus('neck', [0.8 * b + 0.8 * noise[0](p), 1.4 * noise[1](p) * wander, 0]); }
      if (life) { plus('head', [1.2 * noise[2](p), 1.8 * noise[3](p), 1.0 * noise[4](p)], wander); if (tail.length) plus('tail', [1.5 * noise[0](p), 3 * noise[2](p), 0], wander); }
      if (style.sway && life) { const s = Math.sin(TAU * breaths * p), c = Math.cos(TAU * breaths * p); plus('hip', [0.06 * s, 0, 0], style.sway); plus('hipR', [0, 0, 5 * s], style.sway); plus('neck', [4 * c, 7 * s, 0], style.sway); }
      if (style.tremor) { const s = Math.sin(TAU * shake * p), c = Math.sin(TAU * (shake + 1) * p + 1); plus('spine', [0.6 * s, 0.4 * c, 0.6 * c], style.tremor); plus('head', [0.8 * c, 0.8 * s, 0], style.tremor); }
      return v;
    };
  }

  function scaleTracks(sample, frames, loop) {
    const [o] = AT.size, list = Array.from({ length: frames + 1 }, (_, f) => Array.from(sample(loop && f === frames ? 0 : f / frames).subarray(o, o + 3)));
    if (list.every(s => s.every(x => Math.abs(x - 1) < 1e-3))) return null;
    // `size` is given along body axes; hand it to the bone's nearest own axes.
    const w = rig.world[hips].r, inv = v => qrot([-w[0], -w[1], -w[2], w[3]], qrot(rig.basis, v));
    const axis = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map(a => { const d = inv(a).map(Math.abs); return d.indexOf(Math.max(...d)); });
    return { [hips]: list.map(s => { const out = [1, 1, 1]; axis.forEach((a, k) => { out[a] = s[k]; }); return out; }) };
  }

  const laws = creaturePhysics({ lifts: plan === 'serpent' ? v => (solve(v).shift || 0) / U : null, tailClear: tail.length ? tailClear : null, AT, size: total, legs, limbs, legAt: i => at('leg', i), limbAt: i => at('limb', i), unit: U, trueLegs, needs, room: v => solve(v, legs.map(() => 0)), trunk: context.trunk });
  const fps = steps => (U < 0.3 || steps.some(s => s.speed && s.dur / (s.cycles || 1) < 0.75) ? 60 : 30);
  /** For checking: when a foot is down and where its sole is. */
  const paws = legs.map((l, i) => { const o = at('leg', i), last = l.joints.at(-1); return { o, y: l.home[1], up: v => Math.max(v[AT.air[0]], v[AT.floor[0]], v[o + 5], v[o + 10]), at: p => (l.toe >= 0 ? p.P[l.toe] : add(p.P[last], qrot(p.D[last], sub(l.home, rest[last])))) }; });
  const soften = legs.length ? (poses, o) => { softContact(poses, { ...o, unit: U }); if (tail.length) calmTail(poses, o); } : null;
  /**
   * A tail that meets the ground gives way before it, not in one frame:
   * smoothed over time and laid down again until both hold.
   */
  function calmTail(poses, { dt, loop }) {
    const n = poses.length - (loop ? 1 : 0), reach = Math.max(1, Math.round(0.14 * clamp(Math.sqrt(U / 0.55), 0.5, 1.6) / dt));
    if (n < 3 || !poses.some(p => p.laid)) return;
    const at = i => (loop ? ((i % n) + n) % n : clamp(i, 0, n - 1)), bell = Array.from({ length: 2 * reach + 1 }, (_, i) => Math.exp(-2.5 * ((i - reach) / (reach + 0.5)) ** 2)), total = bell.reduce((a, b) => a + b);
    const close = poses.map((_, f) => smooth(2 * bell.reduce((a, b, i) => a + (poses[at(f + 2 * (i - reach))].laid ? b : 0), 0) / total)), over = k => (k ? tail[k - 1] : hips);
    for (let round = 0; round < 8; round++) {
      const local = tail.map((j, k) => poses.map(p => qmul(qinv(p.D[over(k)]), p.D[j])));
      for (let f = 0; f < n; f++) {
        if (close[f] <= 0) continue;
        const pose = poses[f];
        tail.forEach((j, k) => {
          const own = local[k][f], sum = [0, 0, 0, 0];
          bell.forEach((b, i) => { const q = local[k][at(f + i - reach)], s = q[0] * own[0] + q[1] * own[1] + q[2] * own[2] + q[3] * own[3] < 0 ? -b : b; for (let c = 0; c < 4; c++) sum[c] += s * q[c]; });
          pose.D[j] = qmul(pose.D[over(k)], slerpQ(own, qnorm(sum), close[f]));
        });
        pose.P = follow(rig, pose.D, hips, pose.root).P;
        if (layTail(pose, 0.03 * U)) pose.P = follow(rig, pose.D, hips, pose.root).P;
      }
      if (loop) Object.assign(poses[n], { D: poses[0].D, P: poses[0].P });
    }
  }
  /** Sitting and lying are entered and left the way the animal does it. */
  const LEAVE = { sit: 'sit_up', lie: 'get_up' }, ENTER = { sit: 'sit_down', lie: 'lie_down' }, ACROSS = { sit: 'prop_up', lie: 'settle_down' }, ends = def => def?.to || def?.stance || 'stand';
  // A head at the ground comes up, and bent legs straighten, before anything quick.
  const LOW_HEAD = new Set(['eat', 'drink', 'sniff', 'dig', 'peck', 'play', 'hop']), QUICK = new Set(['run', 'trot', 'jump', 'jump_start', 'hop', 'pounce', 'fly', 'glide', 'roll', 'spin', 'rear', 'kick']);
  const VOICE = new Set(['bark', 'call', 'roar']);
  function join(steps, { back = false } = {}) {
    if (plan === 'serpent') return joinCoiled(steps, back);
    if (!legs.length) return steps;
    const out = []; let now = 'stand', bowed = false;
    const go = to => {
      if (now === to) return;
      if (now === 'dead') { out.push({ action: 'roll_over' }); now = 'lie'; if (to === now) return; }
      if (now !== 'stand' && ACROSS[to]) out.push({ action: ACROSS[to] });
      else { if (now !== 'stand') out.push({ action: LEAVE[now] }); if (to !== 'stand') out.push({ action: ENTER[to] }); }
      now = to;
    };
    steps.forEach(step => {
      const id = step.pose ? null : resolve(step.action), def = step.pose ? null : CREATURE_ACTIONS[id], from = def?.from || def?.stance || 'stand', held = trait(id, step.pose);
      const voice = VOICE.has(id);
      if (from === 'stand' && (now === 'sit' || now === 'lie') && (held.part === 'head' || held.part === 'tail' || voice)) { // a head turns, and a dog barks, without getting up
        const count = voice || step.count > 1 ? step.count || (held.loop ? 2 : 1) : null, seconds = step.seconds || Math.max(1.8, held.loop ? 2.4 : 2, (count || 0) * held.dur + 0.5);
        out.push({ ...step, action: now, pose: null, count: null, seconds, layers: [{ action: step.action, side: step.side, pose: step.pose, ...(count ? { count } : {}), ...(voice && now === 'lie' ? { part: 'head' } : {}) }, ...(step.layers || [])] });
        return;
      }
      if (def?.from && now !== 'stand' && now !== from && ends(def) === 'stand') { out.push({ ...step, action: LEAVE[now] }); now = 'stand'; return; }
      if (bowed && now === 'stand' && QUICK.has(id)) out.push({ action: 'look_up' });
      bowed = LOW_HEAD.has(id);
      go(from); out.push(step); now = ends(def);
    });
    if (back) go('stand');
    return out;
  }
  /** A snake curls up before it rests, turns its head without unrolling, and strikes from the coil. */
  function joinCoiled(steps, back) {
    const out = []; let now = false;
    steps.forEach(step => {
      const id = step.pose ? null : resolve(step.action), rests = id === 'sleep' || id === 'lie', part = trait(id, step.pose).part;
      if (now && (part === 'head' || part === 'tail')) { out.push({ ...step, action: 'lie', pose: null, count: null, seconds: step.seconds || 2.4, layers: [{ action: step.action, side: step.side, pose: step.pose }, ...(step.layers || [])] }); return; }
      if (rests && !now) out.push({ action: 'coil' });
      else if (now && !rests && id !== 'coil' && id !== 'bite') out.push({ action: 'uncoil' });
      out.push(step); now = rests || id === 'coil';
    });
    if (back && now) out.push({ action: 'uncoil' });
    return out;
  }
  // How steeply this body sits: rump on the ground and both forefeet too.
  if (plan === 'quadruped' && legs.some(l => l.front)) {
    const reaches = rise => { context.sitRise = rise; const v = vector(CREATURE_ACTIONS.sit.make({ ...context, jitter: () => 1 }).sample(0)), p = solve(v); return legs.every((l, i) => !l.front || paws[i].at(p)[1] < l.home[1] + 0.006 * U); };
    let lo = 0, hi = 44; if (!reaches(hi)) { for (let k = 0; k < 7; k++) { const m = (lo + hi) / 2; if (reaches(m)) lo = m; else hi = m; } context.sitRise = lo; }
  }
  // How low its chest goes in a play bow before the elbows meet the ground.
  if (plan === 'quadruped' && legs.some(l => l.front)) {
    const arms = new Set(legs.flatMap(l => (l.front ? l.joints : []))), skin = cloud.filter(c => arms.has(c.j)), limit = ground - 0.025 * U;
    const clears = tilt => { context.bowMost = tilt; const { P, D } = solve(vector(CREATURE_ACTIONS.play.make({ ...context, jitter: () => 1 }).sample(0.25))); return skin.every(c => P[c.j][1] + qrot(D[c.j], sub(c.p, rest[c.j]))[1] > limit); };
    let lo = 4, hi = 27; if (!clears(hi)) { for (let k = 0; k < 6; k++) { const m = (lo + hi) / 2; if (clears(m)) lo = m; else hi = m; } context.bowMost = lo; } else context.bowMost = 90;
  }
  // How far it has to bow for its mouth to touch the ground, the neck doing all it can.
  if (legs.length && neck.length && muzzle.length && context.neckLength > 0.12 && plan !== 'multiped' && CREATURE_ACTIONS.eat.plans.includes(plan)) {
    const touches = tilt => {
      context.graze = tilt; const { P, D } = solve(vector(CREATURE_ACTIONS.eat.make({ ...context, jitter: () => 1 }).sample(0))), d = sub(P[head], P[neck[0]]);
      let y = Infinity; for (const q of muzzle) y = Math.min(y, P[head][1] + qrot(D[head], q)[1]);
      return y < ground + 0.035 * U && -d[1] < 0.96 * len(d);
    };
    let lo = plan === 'bird' ? 8 : 1, hi = plan === 'bird' ? 47 : lerp(9, 17, context.room); if (touches(lo)) hi = lo; else if (touches(hi)) for (let k = 0; k < 6; k++) { const m = (lo + hi) / 2; if (touches(m)) hi = m; else lo = m; } context.graze = hi;
    if (!touches(hi)) { let a = 0, b = 0.12 * context.room; for (let k = 0; k < 5; k++) { context.stoop = (a + b) / 2; if (touches(hi)) b = context.stoop; else a = context.stoop; } context.stoop = b; }
  }
  const available = () => Object.keys(CREATURE_ACTIONS).filter(id => !CREATURE_ACTIONS[id].bridge && resolve(id) === id);
  return { kind: plan, AT, partOfId: (id, pose) => trait(id, pose).part, loops: id => trait(id).loop, travels: id => trait(id).travels, rig, get base() { return base(); }, carry: laws.carry, settle: laws.settle, join, stays: def => ends(def) !== 'stand', soften, fps, paws, build, finish, layer, mix, solve, mirror, vector, resolve, available, scaleTracks, actions: CREATURE_ACTIONS, partOf: def => def.part || 'full', context };
}

function tailTip(rig) {
  const { rest, cloud, body: { tail, hips } } = rig, last = tail.at(-1), from = rest[last], before = tail.length > 1 ? rest[tail.at(-2)] : rest[hips];
  const far = cloud.filter(c => c.j === last).map(c => c.p).sort((a, b) => dist(b, before) - dist(a, before))[0];
  return far && dist(far, before) > dist(from, before) ? far : add(from, sub(from, before));
}

const slerpQ = (a, b, t) => { if (t <= 0) return a; if (t >= 1) return b; const s = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -1 : 1; return qnorm(a.map((x, i) => x + (s * b[i] - x) * t)); };

/** From one fold of a leg to another by its joints, so no knee passes the wrong way round. */
function bendTo(A, B, t, base) {
  if (t <= 0) return A; if (t >= 1) return B.slice(0, A.length);
  let a = base, b = base, q = base;
  return A.map((x, k) => { const u = qmul(qinv(a), x), w = qmul(qinv(b), B[k]); a = x; b = B[k]; return (q = qmul(q, slerpQ(u, w, t))); });
}

function lookLevel(q, w) { // remove pitch and roll, keep where it faces
  const f = qrot(q, [0, 0, 1]), flat = ry(Math.atan2(f[0], f[2]) / DEG);
  return slerpQ(q, flat, clamp(w, 0, 1));
}

function unitOf(rig) {
  const { body, rest, plan } = rig;
  if (body.legs.length) return Math.max(rig.unit, 1e-4);
  if (plan === 'object') return Math.max(rig.height * 0.5, 1e-4);
  return Math.max((rig.length || dist(rest[body.head], rest[body.tail.at(-1) ?? body.hips])) * 0.3, 1e-4);
}

/**
 * A leg of any number of bones: folding scales the angles the animal already
 * has, plus the way knees, hocks and elbows of that leg are built to bend.
 */
function legModel(rig, l) {
  const { rest, ground, cloud, parent } = rig, joints = l.joints.slice(), last = joints.at(-1);
  let toe = l.toe, sole = null;
  let points = [...joints, ...(l.toe >= 0 ? [l.toe] : [])].map(j => rest[j]);
  const tall = Math.max(rest[joints[0]][1] - ground, 1e-6);
  if (l.toe < 0 || rest[l.toe][1] - ground > 0.3 * tall) { // no paw joint: the tip of the skin is the foot
    const own = cloud.filter(c => c.j === last || c.j === l.toe).map(c => c.p), low = own.length ? Math.min(...own.map(p => p[1])) : Infinity;
    const near = own.filter(p => p[1] < low + 0.06 * tall);
    const from = points.at(-1), out = norm([from[0] - points[0][0], 0, from[2] - points[0][2]], [0, 0, 0]);
    const drop = Math.max(from[1] - ground, 0.05 * tall), reach = Math.abs(from[0] - points[0][0]) > 0.35 * tall ? 0.35 * drop : 0;
    points.push(near.length && low < from[1] - 0.02 * tall ? scale(near.reduce((s, p) => add(s, p), [0, 0, 0]), 1 / near.length) : [from[0] + out[0] * reach, ground, from[2] + out[2] * reach]);
    // A short last bone is a paw: it stands flat while the leg moves over it.
    const tip = points.at(-1), all = points.slice(1).reduce((n, p, k) => n + dist(p, points[k]), 0);
    if (joints.length >= 3 && dist(tip, from) < 0.36 * all) { toe = joints.pop(); points.pop(); sole = sub(tip, from); }
  } else {
    const ankle = points.at(-2), toes = points.at(-1), flat = sub(toes, ankle);
    // A foot that lies on the ground from heel to toe is one paw, not a shin.
    if (joints.length >= 3 && ankle[1] - ground < 0.3 * tall && Math.abs(flat[1]) < 0.6 * len(flat)) { toe = joints.pop(); points.pop(); }
    sole = [0, ground - points.at(-1)[1], 0];
  }
  const e0 = sub(points.at(-1), points[0]), segments = points.slice(1).map((p, k) => sub(p, points[k])), full = segments.reduce((s, x) => s + len(x), 0);
  // Legs that stick out sideways (spiders, crabs, lizards) bend in their own plane.
  const flat = Math.hypot(e0[0], e0[2]), sideways = Math.abs(e0[0]) > 0.45 * Math.abs(e0[1]) && flat > 0.4 * Math.abs(e0[1]);
  const out = norm([e0[0], 0, e0[2]], [l.side, 0, 0]), normal = sideways ? cross(out, UP) : [1, 0, 0];
  // Knees hinge in the plane the leg is already bent in, wherever that lies.
  const bend = segments.slice(1).reduce((s, x, k) => add(s, cross(norm(segments[k]), norm(x))), [0, 0, 0]), hinge = sideways && len(bend) > 0.25 ? scale(norm(bend), dot(bend, normal) < 0 ? -1 : 1) : normal;
  const chord = norm(e0), n = segments.length;
  const theta = segments.map(s => { const a = sub(s, scale(hinge, dot(s, hinge))), b = sub(chord, scale(hinge, dot(chord, hinge))); return Math.atan2(dot(cross(b, a), hinge), dot(a, b)) / DEG; });
  const pattern = sideways ? [46, -34, -40, -20] : l.hind || (l.pair !== 0 && !l.hind && !sideways) ? [-52, 66, -46, 20] : [44, -62, 34, -10];
  const alike = theta.reduce((s, a, k) => s + a * pattern[Math.min(k, pattern.length - 1)], 0), fit0 = sideways && len(e0) < 0.95 * full && alike < 0 ? -1 : 1;
  const bias = theta.map((_, k) => fit0 * pattern[Math.min(k, pattern.length - 1)] * (n === 1 ? 0 : 1));
  // A planted paw stays flat-ish; only a lifted one flops back.
  const angles = (t, lifted) => theta.map((a, k) => (t < 0 ? a * t : 0.35 * a * t + bias[k] * t * (!sideways && !l.hind && toe < 0 && k === n - 1 ? lerp(-0.25, 1.4, lifted) : 1)));
  const end = (t, lifted) => { const a = angles(t, lifted); return segments.reduce((s, x, k) => add(s, qrot(axisQ(hinge, a[k]), x)), [0, 0, 0]); };
  const reach = (t, lifted) => { const a = angles(t, lifted); let p = [0, 0, 0]; return segments.map((x, k) => (p = add(p, qrot(axisQ(hinge, a[k]), x)))); };
  const table = [0, 1].map(lifted => Array.from({ length: 57 }, (_, i) => { const t = -1 + i / 20; return [t, len(end(t, lifted))]; }));
  const fit = (want, lifted) => { // distance → fold, along the monotone branch
    const search = list => { let i = 1; while (i < list.length - 1 && list[i][1] > want && list[i][1] <= list[i - 1][1] + 1e-9) i++; const [t0, d0] = list[i - 1], [t1, d1] = list[i]; return Math.abs(d1 - d0) < 1e-9 ? t1 : lerp(t0, t1, clamp((want - d0) / (d1 - d0), 0, 1)); };
    let t = lerp(search(table[0]), search(table[1]), lifted);
    for (let k = 0; k < 4; k++) { const e = len(end(t, lifted)) - want, g = (len(end(t + 0.01, lifted)) - len(end(t - 0.01, lifted))) / 0.02; if (Math.abs(e) < 1e-5 * full || g > -1e-4 * full) break; t = clamp(t - clamp(e / g, -0.2, 0.2), -1, 1.8); }
    return t;
  };
  // Lying: each bone runs along the ground, forwards and backwards in turn.
  const hoofed = !l.hind && n >= 3 && len(segments[2]) > 0.2 * full, course = l.hind ? [1, -1, 1, 1] : hoofed ? [-1, 1, -1, -1] : [-1, 1, 1, 1];
  const pawed = toe >= 0 && sole && -sole[1] > 0.12 * tall, bones = pawed ? [...segments, sole] : segments; // hands and hocks fold down as one more bone
  // How thick each bone is on the side it will lie on.
  const radius = bones.map((x, k) => {
    const own = k < segments.length ? [joints[Math.min(k, joints.length - 1)]] : [toe, l.toe], a = points[k], q = between(norm(x), [0, 0, course[Math.min(k, 3)]]);
    const r = cloud.filter(c => own.includes(c.j)).map(c => -qrot(q, sub(c.p, a))[1]).sort((p, q) => p - q);
    return clamp(r[Math.floor(r.length * (k < segments.length ? 0.97 : 1)) - (k < segments.length ? 0 : 1)] || 0, 0.015 * tall, 0.26 * tall);
  });
  const thigh = cloud.filter(c => c.j === joints[0]).map(c => { const e = sub(c.p, points[0]), d = norm(segments[0]); return len(sub(e, scale(d, dot(e, d)))); }).sort((p, q) => p - q), haunch = clamp(thigh[Math.floor(thigh.length * 0.6)] || 0, 0.03 * tall, 0.22 * tall);
  const lay = (S, base, trunk, floorY, knee = 0) => {
    const f = qrot(trunk, [0, 0, 1]), ahead = norm([f[0], 0, f[2]], [0, 0, 1]), out = [ahead[2] * l.side, 0, -ahead[0] * l.side];
    let p = S;
    return bones.map((x, k) => {
      const long = len(x), end = floorY + (k === bones.length - 1 && !pawed && toe >= 0 && sole ? Math.max(radius[k], -sole[1]) : Math.max(radius[k], radius[k + 1] || 0)), y = clamp((k ? end : lerp(end, Math.max(end, p[1] + 0.35 * long), knee)) - p[1], -0.96 * long, 0.96 * long), flat = Math.sqrt(long * long - y * y), wide = k === 0 ? (l.hind ? 0.34 : 0.16) : k === 1 ? -0.12 : 0;
      const d = add(scale(norm(add(scale(ahead, course[Math.min(k, 3)]), scale(out, wide))), flat), [0, y, 0]);
      p = add(p, d);
      return qmul(between(norm(qrot(base, x)), norm(d)), base);
    });
  };
  const pads = segments.map((_, k) => (k === n - 1 && !pawed && toe >= 0 && sole ? Math.min(radius[k], -sole[1]) : Math.max(radius[k], k < n - 1 ? 0.9 * radius[k + 1] : 0)) * 0.95);
  /** How far a leg must fold down along the ground (0…1) for none of it to be below. */
  const low = (S, B, q) => { // the lowest point of a leg bent like this
    let p = S, y = Infinity;
    B.forEach((b, k) => { p = add(p, qrot(b, segments[k])); y = Math.min(y, p[1] - (q && k === n - 1 ? 0 : pads[k])); });
    if (q) for (const c of rim) y = Math.min(y, p[1] + qrot(q, c)[1]);
    return y;
  };
  const cramped = (S, bent, ground, least, stands = 0) => { // an elbow that brushes the ground does not make a standing animal lie on it
    const spare = lerp(0.006, 0.035, stands) * tall, dips = w => { const [B, q] = bent(w); return low(S, B, q) < ground - spare; };
    if (!dips(least)) return least;
    let hi = least; while (hi < 1 && dips(hi)) hi = Math.min(1, hi + 0.125);
    let lo = Math.max(least, hi - 0.125); for (let k = 0; k < 5; k++) { const m = (lo + hi) / 2; if (dips(m)) lo = m; else hi = m; }
    return hi;
  };
  const root = joints[0], shoulder = l.shoulder >= 0 ? l.shoulder : -1, home = points.at(-1);
  // The sole: what of the paw rests on the ground, from heel to toe tips.
  const paw = toe >= 0 ? cloud.filter(c => c.j === toe || c.j === l.toe).map(c => sub(c.p, home)) : [], under = Math.min(...paw.map(p => p[1]), Infinity), touch = paw.filter(p => p[1] < under + 0.05 * tall);
  const rim = touch.length ? [...touch.slice().sort((a, b) => a[2] - b[2]).filter((_, i, all) => i < 3 || i > all.length - 4), ...paw.filter((_, i) => i % Math.ceil(paw.length / 24) === 0)] : sole ? [sole] : [];
  const tip = touch.length ? touch.reduce((a, b) => (b[2] > a[2] ? b : a)) : sole, heel = touch.length ? touch.reduce((a, b) => (b[2] < a[2] ? b : a)) : sole, least = rim.length ? Math.min(...rim.map(p => p[1])) : 0;
  const tilt = (pitch, yaw, y) => {
    if (!rim.length || !pitch) return [0, 0, 0];
    const q = qmul(ry(yaw), rx(pitch)), pivot = pitch > 0 ? tip : heel, on = 1 - smooth(y / 0.12), d = scale(sub(qrot(ry(yaw), pivot), qrot(q, pivot)), on);
    let low = Infinity; for (const p of rim) low = Math.min(low, qrot(q, p)[1]);
    return [d[0], Math.max(d[1], least - low - Math.max(y, 0) * tall), d[2]];
  };
  const lifts = sideways && dot(cross(normal, e0), UP) < 0 ? -1 : 1; // which way `swing` raises the foot
  return { ...l, straight: clamp(len(e0) / full, 0.95, 0.972), cramped, low, bias, tilt, lifts, haunch, give: sideways ? Math.max(0.05, Math.sqrt(Math.max((0.96 * full) ** 2 - e0[0] ** 2 - e0[1] ** 2, 0)) - Math.abs(e0[2])) / Math.max(rig.unit, 1e-4) : 9, lay: sideways ? null : lay, joints, root, shoulder, up: shoulder >= 0 ? parent[shoulder] : parent[root], home: points.at(-1), sole, e0, full, normal, hinge, sideways, angles, end, reach, fit, toe };
}

const wrap = a => a - 360 * Math.round(a / 360);

function wingModel(rig, w, U) {
  const { rest, cloud } = rig, points = w.joints.map(j => rest[j]), last = w.joints.at(-1);
  const own = cloud.filter(c => c.j === last).map(c => c.p), from = points.at(-1);
  const tip = own.sort((a, b) => dist(b, from) - dist(a, from))[0] || add(from, points.length > 1 ? sub(from, points.at(-2)) : [w.side * 0.2 * U, 0, 0]);
  points.push(tip);
  const dirs = points.slice(1).map((p, k) => norm(sub(p, points[k]), [w.side, 0, 0])), length = points.slice(1).reduce((s, p, k) => s + dist(p, points[k]), 0);
  const s = w.side, pick = (list, k) => norm(list[Math.min(k, list.length - 1)]), spread = clamp(Math.abs(points.at(-1)[0] - points[0][0]) / (length || 1), 0, 1);
  return { ...w, dirs, length, spread, big: length > 0.75 * U || rig.plan !== 'bird' || spread > 0.6 || !cloud.length,
    open: dirs.map((_, k) => pick([[s, 0.12, -0.05], [s, 0.05, 0.02], [s, -0.02, -0.22]], k)),
    folded: dirs.map((_, k) => pick(dirs.length > 2 ? [[s * 0.42, -0.25, -0.8], [s * 0.1, 0.05, -1], [-s * 0.16, -0.12, -1]] : [[s * 0.35, 0, -1], [-s * 0.1, -0.1, -1]], k)) };
}
