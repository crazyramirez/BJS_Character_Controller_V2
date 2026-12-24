/**
 * Human pose solver. A pose is a handful of anatomical numbers (degrees and
 * leg-length units), never bone rotations, so the same motion fits a giant, a
 * child, a chibi or a robot: legs reach the floor by inverse kinematics, arms
 * clear wide bodies and lying bodies rest on their own skin.
 *
 *   hip   [x, y, z]            pelvis offset (leg lengths; +x left, +z forward)
 *   hipR / spine / chest / head [pitch, yaw, roll]   forward, left, left
 *   arm   [flex, abduct, rotate, elbow]     0,0,0,0 = hanging, palms to thighs
 *   wrist [flex, deviate, pronate]
 *   hand  { at: [x, y, z], from, pole, palm } reach a point (arm lengths)
 *   grip  preset name or curl 0…1
 *   foot  [x, y, z, pitch, yaw, roll]  from the neutral stance; +pitch = heel up
 *   knee  degrees the knee points outwards
 *   leg   [flex, abduct, rotate, knee, ankle]  free legs, blended in by `air`
 *   floor 0…1  rest the lowest skin point on the ground, `lift` above it
 */
import { add, sub, scale, dot, cross, len, dist, norm, mix, qmul, qinv, qnorm, qrot, rx, ry, rz, euler, slerp, between, frame, matQ, axisQ, clamp, lerp, smooth, QI } from './math.mjs';
import { jointed, placed } from './timeline.mjs';

export const GRIPS = {
  relax: [0.18, 0.22, 0.28, 0.33, 0.38], open: [0, 0, 0, 0, 0], flat: [0.12, 0, 0, 0, 0], fist: [0.75, 1, 1, 1, 1], point: [0.7, 0, 1, 1, 1],
  thumb: [-0.15, 1, 1, 1, 1], peace: [0.9, 0, 0, 1, 1], hold: [0.55, 0.62, 0.68, 0.72, 0.76], pinch: [0.45, 0.5, 0.2, 0.15, 0.1], claw: [0.3, 0.5, 0.5, 0.5, 0.5], horns: [0.8, 0, 1, 1, 0], trigger: [0.55, 0.42, 0.8, 0.85, 0.9],
};
const grip = g => (Array.isArray(g) ? g : typeof g === 'number' ? GRIPS.fist.map(v => v * g) : GRIPS[g] || GRIPS.relax);
const DOWN = [0, -1, 0], FRONT = [0, 0, 1];
// Pose vector layout (interpolated as plain numbers; quaternions renormalised).
const LAYOUT = [['hip', 3], ['hipR', 3], ['spine', 3], ['chest', 3], ['head', 3], ['shL', 2], ['shR', 2],
  ['armL', 12], ['armR', 12], ['gripL', 5], ['gripR', 5], ['footL', 6], ['footR', 6], ['kneeL', 1], ['kneeR', 1], ['legL', 5], ['legR', 5], ['air', 1], ['floor', 1], ['lift', 1]];
export const AT = {};
let size = 0;
for (const [name, n] of LAYOUT) { AT[name] = [size, n]; size += n; }
export const POSE_SIZE = size;
const QUATS = Object.assign([0, 4, 8].flatMap(o => [AT.armL[0] + o, AT.armR[0] + o]), { arms: [AT.armL[0], AT.armR[0]] });
export const MASK = { // vector slots an overlay may take
  arms: ['shL', 'shR', 'armL', 'armR', 'gripL', 'gripR'], left: ['shL', 'armL', 'gripL'], right: ['shR', 'armR', 'gripR'],
  head: ['head'], trunk: ['spine', 'chest'], legs: ['hip', 'hipR', 'footL', 'footR', 'kneeL', 'kneeR', 'legL', 'legR', 'air', 'floor', 'lift'],
};

export function humanSolver(rig) {
  const { human, rest, parent, order, basis, world, local, joints } = rig, back = qinv(basis), L = rig.unit;
  const { hips, spine, neck, head, arms, legs } = human;
  const jointIndex = new Map(joints.map((j, i) => [j, i]));
  const chestJoint = spine.at(-1) ?? hips, ground = rig.ground;
  const shoulders = mix(rest[arms[0].upper], rest[arms[1].upper], 0.5);
  const side = i => (i === 0 ? 1 : -1);
  const headTop = Math.max(rig.ground + rig.height - rest[head][1], 0.5 * dist(rest[head], shoulders));

  // Reference orientation of every limb bone: which way its -Y points at rest.
  const armRest = arms.map((a, i) => {
    const s = side(i), u = norm(sub(rest[a.fore], rest[a.upper])), f = norm(sub(rest[a.hand], rest[a.fore]));
    // Untwisted: raised sideways, then swung forwards (T and A poses alike).
    const abduct = Math.asin(clamp(s * u[0], -1, 1)) * 180 / Math.PI, flex = Math.atan2(u[2], -u[1]) * 180 / Math.PI;
    const qu = qmul(rx(Math.abs(u[0]) > 0.985 ? 0 : -flex), rz(s * abduct));
    const upper = qmul(between(qrot(qu, DOWN), u), qu), fore = qmul(between(u, f), upper);
    const digits = ['Middle', 'Index', 'Ring'].map(n => a.fingers[n]?.[0]).filter(j => j !== undefined);
    let hand = fore;
    if (digits.length) {
      const d = norm(sub(rest[digits[0]], rest[a.hand]));
      hand = qmul(between(f, d), fore);
      const index = a.fingers.Index?.[0], pinky = a.fingers.Pinky?.[0] ?? a.fingers.Ring?.[0];
      if (index !== undefined && pinky !== undefined) { // the knuckles tell how the palm is turned
        const across = sub(rest[index], rest[pinky]), flat = sub(across, scale(d, dot(across, d)));
        if (len(flat) > 1e-5) hand = frame(d, flat);
      }
    }
    return { upper, fore, hand };
  });
  const inverse = armRest.map(a => ({ upper: qinv(a.upper), fore: qinv(a.fore), hand: qinv(a.hand) }));
  const fingerAxes = arms.map((a, i) => {
    const palm = qrot(armRest[i].hand, [-side(i), 0, 0]);
    return Object.fromEntries(Object.entries(a.fingers).map(([name, chain]) => [name, chain.map((j, k) => {
      const next = chain[k + 1], d = next !== undefined ? sub(rest[next], rest[j]) : k ? sub(rest[j], rest[chain[k - 1]]) : sub(rest[j], rest[a.hand]);
      return norm(cross(norm(d), palm), qrot(armRest[i].hand, FRONT));
    })]));
  });
  const legRest = legs.map(l => {
    const t = norm(sub(rest[l.lower], rest[l.upper])), s = norm(sub(rest[l.foot], rest[l.lower]));
    const ankle = rest[l.foot][1] - ground;
    const toe = l.toe >= 0 ? sub(rest[l.toe], rest[l.foot]) : [0, -0.6 * ankle, 0.28 * L];
    return { thigh: qinv(frame(t, FRONT)), shin: qinv(frame(s, FRONT)), a: dist(rest[l.upper], rest[l.lower]), b: dist(rest[l.lower], rest[l.foot]), ankle,
      ball: [0, -ankle, Math.max(Math.hypot(toe[0], toe[2]), 0.12 * L)], heel: [0, -ankle, -0.4 * Math.max(ankle, 0.08 * L)] };
  });
  // Neutral stance: ankles under the hip sockets, whatever the bind pose does.
  const stance = legs.map((l, i) => {
    const socket = rest[l.upper], reach = legRest[i].a + legRest[i].b;
    return [socket[0] + clamp(rest[l.foot][0] - socket[0], -0.12 * L, 0.12 * L), ground + legRest[i].ankle, clamp(rest[l.foot][2], socket[2] - 0.12 * reach, socket[2] + 0.12 * reach)];
  });
  const armClear = rig.armClear || 5;

  /** How far a hand is rolled about the bone it hangs from, in degrees. */
  const rollOf = (F, H) => { const q = qmul(qinv(F), H), t = 2 * Math.atan2(q[1], q[3]) * 180 / Math.PI; return t > 180 ? t - 360 : t < -180 ? t + 360 : t; };
  /** Arm spec → 3 quaternions relative to the chest. */
  function solveArm(i, { arm, hand, wrist = [0, 0, 0] }) {
    const s = side(i), a = arms[i];
    let U, F;
    if (hand) {
      const origin = rest[a.upper], n1 = dist(rest[a.upper], rest[a.fore]), n2 = dist(rest[a.fore], rest[a.hand]), l = n1 + n2;
      const [x, y, z] = hand.at;
      const from = hand.from || 'chest';
      const anchor = from === 'head' ? [rest[head][0], rest[head][1] + 0.4 * headTop, rest[head][2]] : from === 'hips' ? rest[hips] : from === 'shoulder' ? origin : shoulders;
      const unit = from === 'head' ? headTop : l;
      const target = add(anchor, [s * x * unit, y * unit, z * unit]);
      let d = sub(target, origin), r = len(d);
      const dir = norm(d, DOWN), reach = clamp(r, Math.abs(n1 - n2) + 0.05 * l, 0.995 * l);
      const p = hand.pole || [0.45, -1, -0.35], pole = norm([s * p[0], p[1], p[2]]);
      const cosA = clamp((n1 * n1 + reach * reach - n2 * n2) / (2 * n1 * reach), -1, 1);
      const out = norm(sub(pole, scale(dir, dot(pole, dir))), [0, 0, -1]);
      const elbow = add(origin, add(scale(dir, n1 * cosA), scale(out, n1 * Math.sqrt(1 - cosA * cosA))));
      const wristAt = add(origin, scale(dir, reach)), u = norm(sub(elbow, origin)), f = norm(sub(wristAt, elbow));
      const bend = norm(sub(f, scale(u, dot(u, f))), FRONT);
      U = frame(u, bend);
      F = qmul(between(u, f), U); // the elbow is a hinge: the forearm never spins on itself
    } else {
      const [flex = 0, abduct = 0, rotate = 0, elbow = 0] = arm || [];
      U = qmul(rx(-flex), qmul(rz(s * abduct), ry(-s * rotate)));
      F = qmul(U, rx(-elbow));
    }
    let H;
    if (hand?.palm) {
      const f = hand.point ? norm([s * hand.point[0], hand.point[1], hand.point[2]]) : qrot(F, DOWN);
      const y = scale(f, -1), want = [s * hand.palm[0], hand.palm[1], hand.palm[2]];
      const n = norm(sub(want, scale(f, dot(want, f))), qrot(F, [-s, 0, 0])), x = scale(n, -s);
      H = matQ([x, y, cross(x, y)]);
    } else H = F;
    const [bend, deviate, pronate] = wrist;
    H = qmul(H, qmul(ry(-s * pronate), qmul(rz(-s * bend), rx(-deviate))));
    // A forearm rolls a quarter turn either way, not more.
    const roll = rollOf(F, H), most = 98;
    if (Math.abs(roll) > most) H = qmul(H, ry(Math.sign(roll) * most - roll));
    return [...U, ...F, ...H];
  }

  const NEUTRAL = { arm: [2, 6, 12, 14] };
  /** Named pose → numeric vector. Arms given as `arms` apply to both sides. */
  function vector(pose = {}) {
    const v = new Float64Array(POSE_SIZE);
    const put = (name, values) => { const [o, n] = AT[name]; for (let k = 0; k < n; k++) v[o + k] = values?.[k] ?? 0; };
    put('hip', pose.hip); put('hipR', pose.hipR); put('spine', pose.spine); put('chest', pose.chest); put('head', pose.head);
    ['L', 'R'].forEach((x, i) => {
      put(`sh${x}`, pose[`sh${x}`] || pose.sh);
      let spec = { arm: pose[`arm${x}`] || (pose[`hand${x}`] || pose.hands ? null : pose.arms) || NEUTRAL.arm, hand: pose[`arm${x}`] ? null : pose[`hand${x}`] || (pose.arms ? null : pose.hands), wrist: pose[`wrist${x}`] || pose.wrist };
      if (!spec.hand) { // hanging arms stay outside the body
        const [f, a, r, e] = spec.arm, hanging = clamp(1 - Math.hypot(f, 0) / 60, 0, 1) * clamp(1 - a / 60, 0, 1);
        spec = { ...spec, arm: [f, Math.max(a, lerp(a, Math.max(a, armClear), hanging)), r, e] };
      }
      put(`arm${x}`, solveArm(i, spec));
      put(`grip${x}`, grip(pose[`grip${x}`] ?? pose.grip));
      put(`foot${x}`, pose[`foot${x}`] || pose.feet); put(`knee${x}`, [pose[`knee${x}`] ?? pose.knees ?? 4]);
      put(`leg${x}`, pose[`leg${x}`] || pose.legs);
    });
    put('air', [pose.air ?? 0]); put('floor', [pose.floor ?? 0]); put('lift', [pose.lift ?? 0]);
    return v;
  }

  /** Numeric vector → world rotations and pelvis position. */
  const under = (j, top) => { while (j >= 0 && j !== top) j = rig.parent[j]; return j === top; };
  const soles = legs.map(l => ({ foot: hull(rig.cloud.filter(c => c.j === l.foot)).map(c => sub(c.p, rest[l.foot])), toe: l.toe >= 0 ? hull(rig.cloud.filter(c => under(c.j, l.toe))).map(c => sub(c.p, rest[l.toe])) : [], at: l.toe >= 0 ? sub(rest[l.toe], rest[l.foot]) : null }));
  /** The lowest point of a shoe turned like this, from its ankle. */
  function soleLow(i, foot, toe) {
    const { foot: heel, toe: tip, at } = soles[i]; let low = Infinity;
    for (const p of heel) low = Math.min(low, qrot(foot, p)[1]);
    if (at) { const y = qrot(foot, at)[1]; for (const p of tip) low = Math.min(low, y + qrot(toe, p)[1]); }
    return low;
  }
  // Long arms bend rather than reach through the floor.
  const hands = arms.map(a => { const set = new Set([a.hand, ...Object.values(a.fingers).flat()]); return { set, skin: hull(rig.cloud.filter(c => set.has(c.j))) }; });
  function handsUp(D, P, share) {
    const pose = follow(rig, D, hips, P);
    arms.forEach((a, i) => {
      const { set, skin } = hands[i], elbow = pose.P[a.fore];
      if (!skin.length || elbow[1] - ground > 1.3 * hands[i].reach) return;
      const tips = skin.map(c => sub(add(pose.P[c.j], qrot(D[c.j], sub(c.p, rest[c.j]))), elbow)); let turn = null;
      for (let k = 0; k < 4; k++) {
        let e = null; for (const t of tips) { const x = turn ? qrot(turn, t) : t; if (!e || x[1] < e[1]) e = x; }
        const deep = ground - 0.008 * L - elbow[1] - e[1], long = len(e);
        if (deep < 1e-4 * L) break;
        const y = Math.min(e[1] + deep, 0.9 * long), bias = 0.3 * long * smooth(deep / (0.12 * L)), ahead = norm([e[0], 0, e[2] + bias], FRONT), flat = Math.sqrt(long * long - y * y);
        const more = between(norm(e), norm([ahead[0] * flat, y, ahead[2] * flat]));
        turn = turn ? qmul(more, turn) : more;
      }
      if (!turn) return;
      if (share < 1) turn = slerp([0, 0, 0, 1], turn, share);
      for (const j of [a.fore, ...set]) if (D[j]) D[j] = qmul(turn, D[j]);
    });
  }
  hands.forEach((h, i) => { h.reach = Math.max(0, ...h.skin.map(c => dist(c.p, rest[arms[i].fore]))); });

  function solve(v, { ik = true } = {}) {
    const D = new Array(rest.length).fill(null), get = name => { const [o, n] = AT[name]; return v.subarray(o, o + n); };
    const air = clamp(v[AT.air[0]], 0, 1), floor = clamp(v[AT.floor[0]], 0, 1);
    D[hips] = euler(...get('hipR'));
    const chain = (list, start, angles) => { let q = start; const n = list.length; for (const j of list) { q = qmul(q, euler(angles[0] / n, angles[1] / n, angles[2] / n)); D[j] = q; } return q; };
    let q = chain(spine, D[hips], get('spine'));
    const c = get('chest');
    if (spine.length) { q = qmul(q, euler(c[0], c[1], c[2])); D[chestJoint] = q; }
    const chest = q, h = get('head');
    if (neck.length) { q = chain(neck, chest, [0.4 * h[0], 0.4 * h[1], 0.4 * h[2]]); D[head] = qmul(q, euler(0.6 * h[0], 0.6 * h[1], 0.6 * h[2])); } else D[head] = qmul(chest, euler(h[0], h[1], h[2]));
    arms.forEach((a, i) => {
      const s = side(i), X = i ? 'R' : 'L', q12 = get(`arm${X}`), sh = get(`sh${X}`);
      const rel = o => qnorm([q12[o], q12[o + 1], q12[o + 2], q12[o + 3]]);
      const U = rel(0), dir = qrot(U, DOWN), raise = Math.acos(clamp(-dir[1], -1, 1)) * 180 / Math.PI;
      // Shoulder blade follows a raised arm, so the armpit does not collapse.
      if (a.shoulder >= 0) D[a.shoulder] = qmul(chest, qmul(rz(s * (sh[0] + 0.26 * Math.max(0, raise - 55))), ry(-s * sh[1])));
      D[a.upper] = qmul(qmul(chest, U), inverse[i].upper);
      // The two bones of a forearm share the roll of the hand, so the wrist is not wrung.
      const F = rel(4), H = rel(8), roll = rollOf(F, H);
      D[a.fore] = qmul(qmul(chest, qmul(F, ry(0.55 * roll * smooth((Math.abs(roll) - 15) / 50) * (1 - smooth((Math.abs(roll) - 130) / 45))))), inverse[i].fore);
      D[a.hand] = qmul(qmul(chest, H), inverse[i].hand);
      const curl = get(`grip${X}`);
      ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'].forEach((name, f) => {
        let base = D[a.hand];
        (a.fingers[name] || []).forEach((j, k) => { base = qmul(base, axisQ(fingerAxes[i][name][k], curl[f] * (f ? [68, 92, 60] : [28, 38, 48])[k])); D[j] = base; });
      });
    });
    // Free legs (jumps, kicks, lying): plain joint angles.
    const free = legs.map((l, i) => {
      const s = side(i), [flex, abduct, rotate, knee, ankle] = get(`leg${i ? 'R' : 'L'}`);
      const T = qmul(D[hips], qmul(rx(-flex), qmul(rz(s * abduct), ry(s * rotate)))), S = qmul(T, rx(knee));
      return [qmul(T, legRest[i].thigh), qmul(S, legRest[i].shin), qmul(S, rx(ankle))];
    });
    const hip = get('hip');
    let P = add(rest[hips], scale(hip, L));
    const socketOf = i => add(P, qrot(D[hips], sub(rest[legs[i].upper], rest[hips])));
    const feet = ['L', 'R'].map((X, i) => {
      const [x, y, z, pitch, yaw, roll] = get(`foot${X}`), turn = ry(yaw), r = legRest[i];
      // Heel up pivots on the ball, toes up on the heel: contacts never slide.
      const pivot = pitch >= 0 ? r.ball : r.heel, tilt = qmul(turn, qmul(rx(pitch), rz(-roll)));
      const ankle = add(add(add(stance[i], [x * L, y * L, z * L]), qrot(turn, pivot)), qrot(tilt, scale(pivot, -1)));
      ankle[1] += Math.max(0, ground - 0.012 * L - ankle[1] - soleLow(i, tilt, qmul(turn, rx(pitch > 0 ? pitch * smooth(y / 0.12) : pitch)))); // long shoes clear the floor
      return { ankle, tilt, turn, pitch, y, knee: get(`knee${X}`)[0] };
    });
    if (ik && air < 1) {
      // Lower the pelvis until both planted feet can reach the ground.
      let drop = 0;
      feet.forEach((f, i) => {
        const S = socketOf(i), reach = 0.992 * (legRest[i].a + legRest[i].b), flat = Math.hypot(f.ankle[0] - S[0], f.ankle[2] - S[2]);
        const top = f.ankle[1] + Math.sqrt(Math.max(reach * reach - flat * flat, (0.3 * reach) ** 2));
        drop = Math.max(drop, (S[1] - top) * (1 - smooth(f.y / 0.25)));
      });
      P = [P[0], P[1] - drop * (1 - air) * (1 - floor), P[2]];
    }
    legs.forEach((l, i) => {
      const r = legRest[i], f = feet[i];
      let planted = free[i], toe = null;
      if (air < 1) {
        const S = socketOf(i), full = r.a + r.b;
        let d = sub(f.ankle, S);
        const reach = clamp(len(d), 0.16 * full, 0.9995 * full), dir = norm(d, DOWN);
        const swing = between(DOWN, dir), pole = qrot(swing, qrot(f.turn, [side(i) * Math.sin(f.knee * Math.PI / 180), 0, Math.cos(f.knee * Math.PI / 180)]));
        const out = norm(sub(pole, scale(dir, dot(pole, dir))), FRONT), cosA = clamp((r.a * r.a + reach * reach - r.b * r.b) / (2 * r.a * reach), -1, 1);
        const t = add(scale(dir, cosA), scale(out, Math.sqrt(1 - cosA * cosA))), knee = scale(t, r.a), s = norm(sub(scale(dir, reach), knee));
        planted = [qmul(frame(t, out), r.thigh), qmul(frame(s, out), r.shin), f.tilt];
        toe = qmul(f.turn, rx(f.pitch > 0 ? f.pitch * smooth(f.y / 0.12) : f.pitch)); // toes stay on the floor while the heel rises
      }
      const blend = air <= 0 ? planted : air >= 1 ? free[i] : planted.map((p, k) => slerp(p, free[i][k], air));
      D[l.upper] = blend[0]; D[l.lower] = blend[1]; D[l.foot] = blend[2];
      if (l.toe >= 0) D[l.toe] = toe ? slerp(toe, blend[2], air) : blend[2];
    });
    if (ik && floor < 1) handsUp(D, P, 1 - floor);
    const pose = follow(rig, D, hips, P);
    // A dive flies where its pelvis goes; only near the ground the skin decides.
    const rests = smooth(floor / 0.4) * (1 - smooth((v[AT.lift[0]] - 0.03) / 0.3)), low = air > 0 || rests > 0 ? lowest(rig, pose) - ground : 0;
    // Bodies on the floor touch it; airborne ones never sink through it.
    const shift = Math.max((v[AT.lift[0]] * L - low) * rests, -low - 0.006 * L);
    if ((air > 0 || rests > 0) && (rests > 0 || shift > 0)) {
      pose.shift = shift;
      pose.P.forEach(p => { if (p) p[1] += shift; });
      pose.root = [pose.root[0], pose.root[1] + shift, pose.root[2]];
    }
    return pose;
  }
  /** Writes where a body on the floor really is into its pelvis and feet, so
   *  that getting up or lying down starts from there and not from standing. */
  function lieDown(v) {
    const { D, P } = solve(v);
    for (let k = 0; k < 3; k++) v[AT.hip[0] + k] = (P[hips][k] - rest[hips][k]) / L;
    legs.forEach((l, i) => {
      const o = AT[i ? 'footR' : 'footL'][0], ahead = qrot(D[l.foot], FRONT), flat = Math.hypot(ahead[0], ahead[2]);
      const pitch = clamp(Math.atan2(-ahead[1], ahead[2] < 0 && flat > 0.5 ? flat : Math.abs(flat)) * 180 / Math.PI, -80, 80);
      const pivot = pitch >= 0 ? legRest[i].ball : legRest[i].heel, off = sub(qrot(rx(pitch), pivot), pivot), at = sub(P[l.foot], stance[i]);
      for (let k = 0; k < 3; k++) v[o + k] = (at[k] + off[k]) / L;
      v[o + 3] = pitch; v[o + 4] = 0; v[o + 5] = 0;
    });
    return v;
  }
  /** Writes the joint angles of planted legs into the free-leg slots, so that
   *  taking off or sitting down bends the legs from where they really are. */
  function trueLegs(v) {
    if (v[AT.air[0]] >= 1) return v;
    const { D } = solve(v), deg = x => x * 180 / Math.PI;
    legs.forEach((l, i) => {
      const s = side(i), o = AT[i ? 'legR' : 'legL'][0], T = qmul(D[l.upper], qinv(legRest[i].thigh)), S = qmul(D[l.lower], qinv(legRest[i].shin)), q = qmul(qinv(D[hips]), T);
      const d = qrot(q, DOWN), abduct = Math.asin(clamp(s * d[0], -1, 1)) * 180 / Math.PI, flex = deg(Math.atan2(d[2], -d[1])), twist = qmul(qinv(qmul(rx(-flex), rz(s * abduct))), q);
      const bend = qmul(qinv(T), S), ankle = qmul(qinv(S), D[l.foot]), half = q4 => { const a = deg(2 * Math.atan2(q4[0], q4[3])); return a > 180 ? a - 360 : a < -180 ? a + 360 : a; };
      let turn = s * deg(2 * Math.atan2(twist[1], twist[3])); if (turn > 180) turn -= 360; else if (turn < -180) turn += 360;
      [flex, abduct, turn, half(bend), half(ankle)].forEach((x, k) => { v[o + k] = x; });
    });
    return v;
  }
  return { rig, vector, solve, lieDown, trueLegs, size: POSE_SIZE, quats: QUATS, stance, unit: L, mirror: mirrorVector, armClear, parts: { armRest, legRest, fingerAxes, chestJoint } };
}

/** Joints without an explicit rotation follow their parent. */
export function follow(rig, D, hips, P) {
  const { order, parent, rest } = rig, pos = new Array(rest.length);
  for (const i of order) {
    const p = parent[i];
    if (i === hips) { D[i] ||= QI; pos[i] = P.slice(); continue; }
    if (p >= 0 && pos[p]) { D[i] ||= D[p]; pos[i] = add(pos[p], qrot(D[p], sub(rest[i], rest[p]))); }
    else { D[i] ||= QI; pos[i] = null; }
  }
  return { D, P: pos, root: P.slice(), hips };
}

/** The skin that can ever touch a floor: outermost points of every bone. */
const HULLS = new WeakMap(), AROUND = Array.from({ length: 90 }, (_, i) => { const y = 1 - 2 * (i + 0.5) / 90, r = Math.sqrt(1 - y * y), a = 2.399963 * i; return [r * Math.cos(a), y, r * Math.sin(a)]; });
export function hull(cloud) {
  if (HULLS.has(cloud)) return HULLS.get(cloud);
  const by = new Map(), keep = new Set();
  for (const c of cloud) { if (!by.has(c.j)) by.set(c.j, []); by.get(c.j).push(c); }
  for (const list of by.values()) {
    if (list.length < 12) { list.forEach(c => keep.add(c)); continue; }
    for (const d of AROUND) { let best = null, top = -Infinity; for (const c of list) { const x = c.p[0] * d[0] + c.p[1] * d[1] + c.p[2] * d[2]; if (x > top) { top = x; best = c; } } keep.add(best); }
  }
  const out = cloud.filter(c => keep.has(c)); HULLS.set(cloud, out);
  return out;
}

export function lowest(rig, { D, P }, filter = null) {
  let low = Infinity;
  for (const c of hull(rig.cloud)) {
    if (!P[c.j] || (filter && !filter.has(c.j))) continue;
    const y = P[c.j][1] + qrot(D[c.j], sub(c.p, rig.rest[c.j]))[1];
    if (y < low) low = y;
  }
  if (low === Infinity) for (const j of rig.joints) if (P[j]) low = Math.min(low, P[j][1] - 0.05 * rig.unit);
  return low;
}

/** Left ↔ right. */
export function mirrorVector(v) {
  const out = Float64Array.from(v), swap = (a, b, fix) => { const [o, n] = AT[a], [p] = AT[b]; for (let k = 0; k < n; k++) { out[o + k] = fix(v[p + k], k); out[p + k] = fix(v[o + k], k); } };
  const flip = (name, keys) => keys.forEach(k => { out[AT[name][0] + k] *= -1; });
  flip('hip', [0]); for (const n of ['hipR', 'spine', 'chest', 'head']) flip(n, [1, 2]);
  const same = x => x;
  swap('shL', 'shR', same); swap('gripL', 'gripR', same); swap('kneeL', 'kneeR', same); swap('legL', 'legR', same);
  swap('armL', 'armR', (x, k) => (k % 4 === 1 || k % 4 === 2 ? -x : x)); // mirrored across x = 0
  swap('footL', 'footR', (x, k) => (k === 0 || k === 4 || k === 5 ? -x : x));
  return out;
}

export function blendVectors(a, b, t, quats, slots = null) {
  a = jointed(Float64Array.from(a), quats); b = jointed(Float64Array.from(b), quats);
  const out = Float64Array.from(a), use = slots ? slots.flatMap(n => Array.from({ length: AT[n][1] }, (_, k) => AT[n][0] + k)) : null;
  const q = new Set(quats.flatMap(o => [o, o + 1, o + 2, o + 3]));
  const each = use || Array.from(a.keys());
  for (const i of each) if (!q.has(i)) out[i] = lerp(a[i], b[i], t);
  for (const o of quats) if (!use || use.includes(o)) slerp([a[o], a[o + 1], a[o + 2], a[o + 3]], [b[o], b[o + 1], b[o + 2], b[o + 3]], t).forEach((x, k) => { out[o + k] = x; });
  return placed(out, quats);
}
