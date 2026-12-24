/**
 * Reads any rigged GLB into one description the motion engine can pose:
 * canonical axes (+Y up, +Z forward, +X the body's left), roles by structure,
 * limb lengths, ground height and a sparse cloud of skin points used to rest
 * the body on the floor. Bone names, axes, units and bind pose do not matter.
 */
import { readGlb, readAccessor } from './glb.mjs';
import { add, sub, scale, dot, cross, len, dist, norm, qmul, qinv, qnorm, qrot, matQ, clamp, QI } from './math.mjs';

const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'];
const ROLE = { pelvis: 'Hips', head: 'Head', neck_01: 'Neck', neck_02: 'Neck1', spine_01: 'Spine', spine_02: 'Spine1', spine_03: 'Spine2' };
for (const [s, side] of [['l', 'Left'], ['r', 'Right']]) {
  Object.assign(ROLE, { [`clavicle_${s}`]: `${side}Shoulder`, [`upperarm_${s}`]: `${side}Arm`, [`lowerarm_${s}`]: `${side}ForeArm`, [`hand_${s}`]: `${side}Hand`,
    [`thigh_${s}`]: `${side}UpLeg`, [`calf_${s}`]: `${side}Leg`, [`foot_${s}`]: `${side}Foot`, [`toe_${s}`]: `${side}ToeBase`, [`ball_${s}`]: `${side}ToeBase` });
  for (const f of FINGERS) for (let i = 1; i <= 3; i++) ROLE[`${f.toLowerCase()}_0${i}_${s}`] = `${side}Hand${f}${i}`;
}
const CREATURE_PLANS = new Set(['quadruped', 'bird', 'multiped', 'serpent', 'fish', 'object']);
const OWN_ROLE = /^(Hips|Head|Spine\d*|Neck\d*|Tail\d+|(Left|Right)(Shoulder|Arm|ForeArm|Hand|UpLeg|Leg|Foot|ToeBase|Leg\d+_\d|Wing\d|Fin\d+_\d|Ear\d|Tentacle\d+_\d|Hand(Thumb|Index|Middle|Ring|Pinky)\d))$/;

function invertAffine(m) {
  const [a, b, c, , d, e, f, , g, h, i, , x, y, z] = m;
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, det = a * A + b * B + c * C;
  if (!(Math.abs(det) > 1e-20)) return null;
  const k = 1 / det;
  const r = [A * k, (c * h - b * i) * k, (b * f - c * e) * k, 0, B * k, (a * i - c * g) * k, (c * d - a * f) * k, 0, C * k, (b * g - a * h) * k, (a * e - b * d) * k, 0];
  return [...r, -(x * r[0] + y * r[4] + z * r[8]), -(x * r[1] + y * r[5] + z * r[9]), -(x * r[2] + y * r[6] + z * r[10]), 1];
}
const rotationOf = m => {
  const x = norm([m[0], m[1], m[2]], [1, 0, 0]), y0 = [m[4], m[5], m[6]], y = norm(sub(y0, scale(x, dot(x, y0))), [0, 1, 0]);
  return matQ([x, y, cross(x, y)]);
};
const angleBetween = (a, b) => 2 * Math.acos(clamp(Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]), 0, 1)) * 180 / Math.PI;

/**
 * @param source  GLB bytes or { json, bin }
 * @param roleOf  bone name → canonical key ('upperarm_l', …), see canonicalBoneRole
 * @param skinData  (mesh, primitive) → { position, joints, weights } | null: decoded
 *   vertex data when the file's own is compressed (Draco)
 */
export function readRig(source, { roleOf = () => null, bodyPlan = null, skinData = null } = {}) {
  const glb = source.json ? source : readGlb(source), { json } = glb;
  const skins = json.skins || [];
  if (!skins.length) throw new Error('This model has no skeleton yet. Rig it first.');
  const nodes = json.nodes || [], parent = new Int32Array(nodes.length).fill(-1);
  nodes.forEach((n, i) => (n.children || []).forEach(c => { parent[c] = i; }));
  const order = [];
  const visit = i => { order.push(i); (nodes[i].children || []).forEach(visit); };
  nodes.forEach((_, i) => { if (parent[i] < 0) visit(i); });

  // Rest transforms: the file's own, with bind-pose rotations where they differ.
  const local = nodes.map(n => {
    if (n.matrix) {
      const m = n.matrix;
      return { t: [m[12], m[13], m[14]], r: rotationOf(m), s: [len([m[0], m[1], m[2]]), len([m[4], m[5], m[6]]), len([m[8], m[9], m[10]])] };
    }
    return { t: n.translation || [0, 0, 0], r: qnorm(n.rotation || QI), s: n.scale || [1, 1, 1] };
  });
  const jointSet = new Set(skins.flatMap(s => s.joints)), ibm = new Map();
  for (const skin of skins) {
    const data = skin.inverseBindMatrices !== undefined ? readAccessor(glb, skin.inverseBindMatrices) : null;
    if (data) skin.joints.forEach((j, k) => { if (!ibm.has(j)) ibm.set(j, Array.from(data.subarray(k * 16, k * 16 + 16))); });
  }
  const bindWorld = new Map();
  for (const [j, m] of ibm) { const w = invertAffine(m); if (w) bindWorld.set(j, w); }
  for (const j of jointSet) {
    const p = parent[j];
    if (!bindWorld.has(j) || !bindWorld.has(p)) continue;
    const bind = qmul(qinv(rotationOf(bindWorld.get(p))), rotationOf(bindWorld.get(j)));
    if (angleBetween(bind, local[j].r) > 2) local[j] = { ...local[j], r: qnorm(bind), changed: true };
  }
  const world = new Array(nodes.length);
  for (const i of order) {
    const l = local[i], p = parent[i] >= 0 ? world[parent[i]] : { p: [0, 0, 0], r: QI, s: 1 };
    world[i] = { p: add(p.p, qrot(p.r, scale(l.t, p.s))), r: qnorm(qmul(p.r, l.r)), s: p.s * Math.cbrt(Math.abs(l.s[0] * l.s[1] * l.s[2]) || 1) };
  }

  // ── Roles ────────────────────────────────────────────────────────────────
  const plan = bodyPlan || skins.map(s => s.extras?.bjsBodyPlan).find(p => typeof p === 'string') || 'humanoid';
  const role = new Map(), joints = order.filter(i => jointSet.has(i));
  const claim = (name, i) => { if (name && !role.has(name)) role.set(name, i); };
  for (const i of joints) {
    const own = nodes[i].extras?.bjsCanonical;
    if (typeof own === 'string' && OWN_ROLE.test(own)) claim(own, i);
  }
  const creature = CREATURE_PLANS.has(plan);
  if (!creature || !role.has('Hips')) for (const i of joints) {
    const key = roleOf(nodes[i].name || '');
    claim(ROLE[key], i);
  }
  const isAncestor = (a, i) => { for (let k = i; k >= 0; k = parent[k]) if (k === a) return true; return false; };
  const common = list => { let a = list[0]; while (a >= 0 && !list.every(i => isAncestor(a, i))) a = parent[a]; return a; };
  const path = (from, to) => { const out = []; for (let k = to; k >= 0 && k !== from; k = parent[k]) out.unshift(k); return out; };

  const rig = { glb, plan, nodes, skinData, parent, order, local, world, joints, role, names: nodes.map(n => n.name || '') };
  if (creature && role.has('Hips')) describeCreature(rig, path);
  else {
    const need = ['Head', 'LeftArm', 'RightArm', 'LeftForeArm', 'RightForeArm', 'LeftHand', 'RightHand', 'LeftUpLeg', 'RightUpLeg', 'LeftLeg', 'RightLeg', 'LeftFoot', 'RightFoot'];
    const missing = need.filter(n => !role.has(n));
    if (missing.length || creature) {
      const inferred = inferStructure(rig, { isAncestor, common, path, plan: creature ? plan : null });
      if (!inferred) throw new Error(`The skeleton could not be understood: no ${missing.slice(0, 3).join(', ')} bone found.`);
    } else describeHuman(rig, { common, path });
  }
  skinCloud(rig, ibm);
  measure(rig);
  return rig;
}

// Canonical basis: yaw-only turn that puts the body's front on +Z.
function setBasis(rig, forward) {
  const f = norm([forward[0], 0, forward[2]], [0, 0, 1]);
  rig.basis = matQ([cross([0, 1, 0], f), [0, 1, 0], f]);
  const back = qinv(rig.basis);
  rig.rest = rig.world.map(w => qrot(back, w.p)); // canonical rest positions
}

function describeHuman(rig, { common, path }) {
  const { role, world, parent } = rig, at = n => world[role.get(n)].p;
  const legs = ['Left', 'Right'].map(s => ({ upper: role.get(`${s}UpLeg`), lower: role.get(`${s}Leg`), foot: role.get(`${s}Foot`), toe: role.get(`${s}ToeBase`) ?? -1 }));
  const side = sub(add(at('LeftUpLeg'), at('LeftArm')), add(at('RightUpLeg'), at('RightArm')));
  let forward = cross(norm([side[0], 0, side[2]], [1, 0, 0]), [0, 1, 0]);
  // Toes point forwards whatever the bones are called.
  const toes = legs.filter(l => l.toe >= 0).reduce((s, l) => { const d = sub(world[l.toe].p, world[l.foot].p); return add(s, [d[0], 0, d[2]]); }, [0, 0, 0]);
  if (len(toes) > 0.05 * dist(at('LeftUpLeg'), at('LeftFoot')) && dot(toes, forward) < 0) forward = scale(forward, -1);
  setBasis(rig, forward);
  const head = role.get('Head'), arms = ['Left', 'Right'].map(s => {
    const upper = role.get(`${s}Arm`), shoulder = role.get(`${s}Shoulder`);
    const fingers = Object.fromEntries(FINGERS.map(f => [f, [1, 2, 3].map(i => role.get(`${s}Hand${f}${i}`)).filter(i => i !== undefined)]).filter(([, c]) => c.length));
    return { shoulder: shoulder !== undefined && parent[upper] === shoulder ? shoulder : -1, upper, fore: role.get(`${s}ForeArm`), hand: role.get(`${s}Hand`), fingers };
  });
  const hips = common([legs[0].upper, legs[1].upper, head]);
  const trunk = path(hips, head).slice(0, -1);
  const chestAt = Math.max(0, trunk.indexOf(common([arms[0].upper, arms[1].upper])));
  // A pelvis that hangs beside the spine (Character Creator) follows the hips.
  const sideOf = i => Math.sign(rig.rest[i][0] - rig.rest[hips][0]) || 1;
  const bySide = (list, key) => (sideOf(list[0][key]) >= sideOf(list[1][key]) && rig.rest[list[0][key]][0] >= rig.rest[list[1][key]][0] ? list : [list[1], list[0]]);
  rig.plan = 'humanoid';
  rig.human = { hips, spine: trunk.slice(0, chestAt + 1), neck: trunk.slice(chestAt + 1), head, arms: bySide(arms, 'upper'), legs: bySide(legs, 'upper') };
}

function describeCreature(rig, path) {
  const { role, world } = rig, has = n => role.has(n), id = n => role.get(n);
  const chain = (prefix, from = 1, limit = 40) => { const out = []; for (let i = from; i < limit && has(prefix + i); i++) out.push(id(prefix + i)); return out; };
  const list = names => names.filter(has).map(id);
  const spine = [...list(['Spine']), ...chain('Spine')], neck = [...list(['Neck']), ...chain('Neck')];
  const head = id('Head'), hips = id('Hips'), top = spine.at(-1) ?? hips;
  const flat = v => [v[0], 0, v[2]];
  // Generated rigs face +Z; a foreign one is read from its own trunk.
  let forward = sub(world[head].p, world[hips].p);
  if (rig.plan === 'object' || len(flat(forward)) < 0.05 * Math.max(len(forward), 1e-6)) forward = [0, 0, 1];
  setBasis(rig, rig.plan === 'object' ? [0, 0, 1] : rig.nodes[hips].extras?.bjsCanonical ? [0, 0, 1] : forward);
  const legs = [], wings = [], limbs = [];
  for (const [side, s] of [['Left', 1], ['Right', -1]]) {
    const hind = list(['UpLeg', 'Leg', 'Foot'].map(n => side + n));
    if (hind.length === 3) legs.push({ side: s, pair: 9, joints: hind, toe: has(`${side}ToeBase`) ? id(`${side}ToeBase`) : -1, hind: true });
    const fore = list(['Arm', 'ForeArm', 'Hand'].map(n => side + n)), shoulder = has(`${side}Shoulder`) ? id(`${side}Shoulder`) : -1;
    if (fore.length === 3) (rig.plan === 'quadruped' ? legs : wings).push({ side: s, pair: 0, joints: fore, toe: -1, shoulder, hind: false });
    for (let p = 1; p < 12 && has(`${side}Leg${p}_1`); p++) legs.push({ side: s, pair: p, joints: chain(`${side}Leg${p}_`), toe: -1, hind: false });
    const wing = chain(`${side}Wing`);
    if (wing.length) wings.push({ side: s, joints: wing, shoulder: -1 });
    for (let k = 1; k < 9 && has(`${side}Fin${k}_1`); k++) limbs.push({ kind: 'fin', side: s, index: k, joints: chain(`${side}Fin${k}_`) });
    const ears = chain(`${side}Ear`);
    if (ears.length) limbs.push({ kind: 'ear', side: s, joints: ears });
    for (let k = 1; k < 9 && has(`${side}Tentacle${k}_1`); k++) limbs.push({ kind: 'tentacle', side: s, index: k, joints: chain(`${side}Tentacle${k}_`) });
  }
  rig.body = { hips, spine, neck, head, top, tail: chain('Tail'), legs, wings, limbs };
}

/**
 * A skeleton with names nobody recognises (imported animals, custom rigs):
 * limbs are the branches that reach the ground, the head is the high end of
 * the trunk and the tail the other one.
 */
function inferStructure(rig, { isAncestor, common, path, plan }) {
  const { joints, world, parent } = rig, set = new Set(joints), kids = new Map(joints.map(i => [i, []]));
  joints.forEach(i => { if (set.has(parent[i])) kids.get(parent[i]).push(i); });
  const leaves = joints.filter(i => !kids.get(i).length);
  const ys = joints.map(i => world[i].p[1]), low = Math.min(...ys), high = Math.max(...ys);
  const xs = joints.map(i => world[i].p[0]), zs = joints.map(i => world[i].p[2]);
  const spanX = Math.max(...xs) - Math.min(...xs), spanZ = Math.max(...zs) - Math.min(...zs), size = Math.max(high - low, spanX, spanZ);
  if (!(size > 0) || joints.length < 3) return false;
  // Feet: leaves near the ground with a mirrored partner on the other side.
  const flat = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
  const ground = leaves.filter(i => world[i].p[1] < low + 0.14 * (high - low || size));
  const pairs = [];
  const mirrored = (a, b) => { // same height, same distance to a common ancestor
    const c = common([a, b]);
    if (c < 0 || c === a || c === b || !set.has(c)) return null;
    const A = path(c, a), B = path(c, b);
    if (A.length !== B.length || A.length < 2) return null;
    let error = 0;
    A.forEach((k, n) => { error = Math.max(error, Math.abs(dist(world[k].p, world[c].p) - dist(world[B[n]].p, world[c].p))); });
    return error < 0.06 * size && flat(world[a].p, world[b].p) > 0.02 * size ? { a: A, b: B, from: c, error } : null;
  };
  const used = new Set();
  for (const a of ground) for (const b of ground) {
    if (a >= b) continue;
    const m = mirrored(a, b);
    if (m && !used.has(m.a[0]) && !used.has(m.b[0])) { pairs.push(m); used.add(m.a[0]); used.add(m.b[0]); }
  }
  const limbRoots = new Set(pairs.flatMap(p => [p.a[0], p.b[0]]));
  const free = leaves.filter(i => ![...limbRoots].some(r => isAncestor(r, i)));
  const root = joints.find(i => !set.has(parent[i]));
  const central = i => { const c = joints.reduce((s, k) => s + world[k].p[0], 0) / joints.length; return Math.abs(world[i].p[0] - c); };
  const longest = list => list.slice().sort((p, q) => dist(world[q].p, world[root].p) - central(q) - dist(world[p].p, world[root].p) + central(p))[0];
  let hips = root, chest = root, legs = pairs;
  if (pairs.length >= 2) {
    // The pair closer to the root is the hind one in practically every rig.
    legs = pairs.slice().sort((p, q) => path(-1, p.from).length - path(-1, q.from).length);
    hips = legs[0].from; chest = legs.at(-1).from;
  } else if (pairs.length) hips = chest = pairs[0].from;
  const headTip = longest(free.filter(i => pairs.length < 2 || chest === hips || isAncestor(chest, i))) ?? longest(free);
  if (headTip === undefined) return false;
  const trunk = path(hips, headTip).filter(i => set.has(i));
  if (trunk.length < 2) return false;
  const tailTip = longest(free.filter(i => !isAncestor(trunk[0], i) && isAncestor(hips, i)));
  let head = trunk.at(-1);
  const named = trunk.find(i => /head/i.test(rig.names[i]) && !/end|top/i.test(rig.names[i]));
  if (named !== undefined) head = named;
  else if (trunk.length > 3 && dist(world[head].p, world[trunk.at(-2)].p) < 0.12 * size) head = trunk.at(-2); // end bone
  const inner = trunk.slice(0, trunk.indexOf(head)), top = inner.indexOf(chest);
  const spine = inner.slice(0, top >= 0 ? top + 1 : Math.max(1, Math.ceil(inner.length * 0.6))), neck = inner.slice(spine.length);
  const toFront = sub(world[head].p, world[hips].p);
  const front = pairs.length ? toFront : sub(world[head].p, world[tailTip ?? hips].p);
  setBasis(rig, Math.hypot(front[0], front[2]) > 0.05 * size ? front : [0, 0, 1]);
  const sideOf = i => (rig.rest[i][0] >= rig.rest[hips][0] ? 1 : -1);
  const chainOf = limb => { // root … ankle, plus the last ground joint as toe
    const keep = limb.filter(i => set.has(i));
    return keep.length > 3 ? { joints: keep.slice(0, -1).slice(0, 4), toe: keep.at(-1) } : { joints: keep, toe: -1 };
  };
  const list = legs.flatMap((p, k) => [p.a, p.b].map(limb => ({ side: sideOf(limb.at(-1)), pair: legs.length === 2 ? (k === 0 ? 9 : 0) : k + 1, hind: k === 0 && legs.length <= 2, shoulder: -1, ...chainOf(limb) })));
  rig.plan = plan || (legs.length >= 3 ? 'multiped' : legs.length === 2 ? 'quadruped' : legs.length === 1 ? 'bird' : spanX + spanZ > 2.5 * (high - low) ? 'serpent' : 'object');
  rig.inferred = true;
  rig.body = { hips, spine: spine.length ? spine : [trunk[0]], neck, head, top: spine.at(-1) ?? hips,
    tail: tailTip !== undefined ? path(hips, tailTip).filter(i => set.has(i)) : [], legs: list, wings: [], limbs: [] };
  return true;
}

// Up to ~2500 skin points with their dominant joint, in canonical rest space.
function skinCloud(rig, ibm) {
  const { glb, world } = rig, { json } = glb, back = qinv(rig.basis), cloud = [];
  const skinned = json.nodes.filter(n => n.mesh !== undefined && n.skin !== undefined);
  let total = 0;
  for (const n of skinned) for (const p of json.meshes[n.mesh].primitives) total += json.accessors[p.attributes.POSITION]?.count || 0;
  const stride = Math.max(1, Math.floor(total / 2500));
  for (const n of skinned) for (const [at, p] of json.meshes[n.mesh].primitives.entries()) {
    if (p.attributes.JOINTS_0 === undefined) continue;
    const packed = !!p.extensions?.KHR_draco_mesh_compression, given = packed ? rig.skinData?.(n.mesh, at) : null;
    if (packed && !given) continue;
    const pos = given?.position || readAccessor(glb, p.attributes.POSITION), jo = given?.joints || readAccessor(glb, p.attributes.JOINTS_0), we = given?.weights || readAccessor(glb, p.attributes.WEIGHTS_0);
    if (!pos || !jo || !we) continue;
    const list = json.skins[n.skin].joints;
    for (let v = 0; v < pos.length / 3; v += stride) {
      let best = 0;
      for (let k = 1; k < 4; k++) if (we[v * 4 + k] > we[v * 4 + best]) best = k;
      const j = list[jo[v * 4 + best]], m = ibm.get(j), w = world[j];
      if (!m || !w) continue;
      const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
      const q = [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
      cloud.push({ j, p: qrot(back, add(w.p, qrot(w.r, scale(q, w.s)))) });
    }
  }
  rig.cloud = cloud;
}

function measure(rig) {
  const { rest, cloud } = rig;
  const jointY = rig.joints.map(i => rest[i][1]);
  const low = Math.min(...jointY), high = Math.max(...jointY);
  const ys = cloud.map(c => c.p[1]).sort((a, b) => a - b);
  // A stray vertex must not lift the whole body.
  rig.ground = ys.length > 200 ? ys[Math.floor(0.002 * ys.length)] : low - 0.03 * (high - low);
  rig.height = (ys.length > 200 ? ys[ys.length - 1] : high + 0.08 * (high - low)) - rig.ground;
  if (rig.human) {
    const { legs, arms, hips } = rig.human;
    rig.unit = legs.reduce((s, l) => s + dist(rest[l.upper], rest[l.lower]) + dist(rest[l.lower], rest[l.foot]), 0) / 2;
    for (const a of arms) a.length = dist(rest[a.upper], rest[a.fore]) + dist(rest[a.fore], rest[a.hand]);
    // How far the arms must open to clear a wide body.
    const shoulderY = rest[arms[0].upper][1], shoulderX = Math.abs(rest[arms[0].upper][0] - rest[hips][0]), reach = arms[0].length;
    const limb = new Set(arms.flatMap(a => (a.shoulder >= 0 ? [a.shoulder, a.upper] : [a.upper])));
    for (const i of rig.order) if (limb.has(rig.parent[i])) limb.add(i); // twist bones, fingers
    const wide = cloud.filter(c => !limb.has(c.j) && c.p[1] < shoulderY - 0.45 * reach && c.p[1] > shoulderY - 1.15 * reach).map(c => Math.abs(c.p[0] - rest[hips][0])).sort((a, b) => a - b);
    const half = wide.length > 20 ? wide[Math.floor(0.97 * wide.length)] : shoulderX;
    rig.armClear = clamp(Math.atan2(half + 0.07 * reach - shoulderX, 0.9 * reach) * 180 / Math.PI, 5, 50);
  } else {
    const { hips, legs, head, tail } = rig.body;
    const ends = [rest[head], rest[tail.at(-1) ?? hips]];
    rig.unit = legs.length ? legs.reduce((s, l) => s + Math.max(rest[l.joints[0]][1] - rig.ground, dist(rest[l.joints[0]], rest[l.joints.at(-1)])), 0) / legs.length
      : Math.max(dist(ends[0], ends[1]) * 0.35, 0.3 * rig.height);
    rig.length = Math.max(dist(ends[0], ends[1]), rig.height);
  }
  rig.unit = rig.unit > 0 ? rig.unit : 1;
}
