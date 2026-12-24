// Synthetic creatures with known anatomy: round-cone limbs blended into one
// closed surface (naive surface nets), exported as skinless GLBs. Every model
// faces +Z with its left side on +X; `joints` holds the ground truth.
import { Document, NodeIO } from '@gltf-transform/core';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function coneDistance(p, [a, b, ra, rb]) {
  const ab = sub(b, a), ap = sub(p, a);
  const l2 = dot(ab, ab);
  const t = l2 > 0 ? Math.max(0, Math.min(1, dot(ap, ab) / l2)) : 0;
  return Math.hypot(ap[0] - ab[0] * t, ap[1] - ab[1] * t, ap[2] - ab[2] * t) - (ra + (rb - ra) * t);
}

/** Mirror `[a, b, ra, rb]` parts across X = 0. */
export const mirrored = parts => parts.flatMap(([a, b, ra, rb]) => [[a, b, ra, rb], [[-a[0], a[1], a[2]], [-b[0], b[1], b[2]], ra, rb]]);
/** Chain of round cones through points with per-point radii. */
export const chain = (points, radii) => points.slice(1).map((p, i) => [points[i], p, radii[i], radii[i + 1]]);

export function surfaceNets(parts, resolution = 72, blend = 0.012) {
  const min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9];
  for (const [a, b, ra, rb] of parts) for (const [p, r] of [[a, ra], [b, rb]]) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k], p[k] - r); max[k] = Math.max(max[k], p[k] + r);
  }
  const cell = Math.max(...sub(max, min)) / resolution;
  const n = [0, 1, 2].map(k => Math.ceil((max[k] - min[k]) / cell) + 5);
  const o = min.map(v => v - 2 * cell);
  const field = new Float32Array(n[0] * n[1] * n[2]).fill(1e3);
  const id = (x, y, z) => x + n[0] * (y + n[1] * z);
  const k = blend * Math.max(...sub(max, min));
  for (const part of parts) {
    const [a, b, ra, rb] = part, pad = Math.max(ra, rb) + 3 * k + 2 * cell;
    const lo = [0, 1, 2].map(i => Math.max(0, Math.floor((Math.min(a[i], b[i]) - pad - o[i]) / cell)));
    const hi = [0, 1, 2].map(i => Math.min(n[i] - 1, Math.ceil((Math.max(a[i], b[i]) + pad - o[i]) / cell)));
    for (let z = lo[2]; z <= hi[2]; z++) for (let y = lo[1]; y <= hi[1]; y++) for (let x = lo[0]; x <= hi[0]; x++) {
      const d = coneDistance([o[0] + x * cell, o[1] + y * cell, o[2] + z * cell], part), i = id(x, y, z);
      const h = Math.max(k - Math.abs(field[i] - d), 0) / k; // smooth union
      field[i] = Math.min(field[i], d) - h * h * k / 4;
    }
  }
  const vertexOf = new Map(), positions = [], indices = [];
  for (let z = 0; z < n[2] - 1; z++) for (let y = 0; y < n[1] - 1; y++) for (let x = 0; x < n[0] - 1; x++) {
    let mask = 0, count = 0; const p = [0, 0, 0];
    for (let c = 0; c < 8; c++) if (field[id(x + (c & 1), y + ((c >> 1) & 1), z + (c >> 2))] < 0) mask |= 1 << c;
    if (mask === 0 || mask === 255) continue;
    for (let c = 0; c < 8; c++) for (let axis = 0; axis < 3; axis++) {
      const e = c | (1 << axis);
      if (e === c || ((mask >> c) & 1) === ((mask >> e) & 1)) continue;
      const q = [c & 1, (c >> 1) & 1, c >> 2];
      const f0 = field[id(x + q[0], y + q[1], z + q[2])], f1 = field[id(x + (e & 1), y + ((e >> 1) & 1), z + (e >> 2))];
      q[axis] += f0 / (f0 - f1);
      for (let i = 0; i < 3; i++) p[i] += q[i];
      count++;
    }
    vertexOf.set(id(x, y, z), positions.length / 3);
    positions.push(o[0] + (x + p[0] / count) * cell, o[1] + (y + p[1] / count) * cell, o[2] + (z + p[2] / count) * cell);
  }
  const step = [1, n[0], n[0] * n[1]];
  for (let z = 1; z < n[2] - 1; z++) for (let y = 1; y < n[1] - 1; y++) for (let x = 1; x < n[0] - 1; x++) {
    const i = id(x, y, z), inside = field[i] < 0;
    for (let axis = 0; axis < 3; axis++) {
      if (inside === field[i + step[axis]] < 0) continue;
      const u = step[(axis + 1) % 3], v = step[(axis + 2) % 3];
      const quad = [i - u - v, i - v, i, i - u].map(q => vertexOf.get(q));
      if (quad.some(q => q === undefined)) continue;
      if (!inside) quad.reverse();
      indices.push(quad[0], quad[1], quad[2], quad[0], quad[2], quad[3]);
    }
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

export async function toGlb({ positions, indices }, { yaw = 0, scale = 1, offset = [0, 0, 0] } = {}) {
  const doc = new Document(), buffer = doc.createBuffer();
  const prim = doc.createPrimitive()
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(positions).setBuffer(buffer))
    .setIndices(doc.createAccessor().setType('SCALAR').setArray(indices).setBuffer(buffer));
  const node = doc.createNode('Creature').setMesh(doc.createMesh('Creature').addPrimitive(prim))
    .setRotation([0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)]).setScale([scale, scale, scale]).setTranslation(offset);
  doc.createScene().addChild(node);
  return new NodeIO().writeBinary(doc);
}

// ── Models ───────────────────────────────────────────────────────────────────
const sided = (joints) => {
  const out = {};
  for (const [name, p] of Object.entries(joints)) {
    if (name.startsWith('L:')) { out[`Left${name.slice(2)}`] = p; out[`Right${name.slice(2)}`] = [-p[0], p[1], p[2]]; } else out[name] = p;
  }
  return out;
};

/** Parametric four-legged animal. */
export function quadruped({ leg = 0.55, body = 0.75, girth = 0.15, neck = 0.3, neckPitch = 0.9, head = 0.2, tail = 0.4, tailPitch = -0.9,
  stance = 0.09, legRadius = 0.035, ears = 0.07, wings = 0, tailRadius = 0.03 } = {}) {
  const spineY = leg + girth * 0.55, hz = -body / 2, fz = body / 2;
  const hip = [stance, leg, hz + 0.02], knee = [stance, leg * 0.63, hz + 0.08], hock = [stance, leg * 0.34, hz - 0.08], paw = [stance, 0.03, hz - 0.03];
  const shoulder = [stance, leg * 0.92, fz], elbow = [stance, leg * 0.62, fz - 0.06], wrist = [stance, leg * 0.25, fz - 0.02], fpaw = [stance, 0.03, fz];
  const nb = [0, spineY + girth * 0.2, fz + girth * 0.5];
  const skull = [0, nb[1] + Math.sin(neckPitch) * neck, nb[2] + Math.cos(neckPitch) * neck];
  const nose = [0, skull[1] - head * 0.25, skull[2] + head];
  const tb = [0, spineY + girth * 0.2, hz - girth * 0.7];
  const te = [0, tb[1] + Math.sin(tailPitch) * tail, tb[2] - Math.cos(tailPitch) * tail];
  const parts = [
    ...chain([[0, spineY, hz], [0, spineY - 0.01, 0], [0, spineY, fz]], [girth * 0.95, girth * 0.92, girth * 1.05]),
    ...chain([[0, spineY, fz], nb, skull], [girth, girth * 0.7, girth * 0.42]),
    ...chain([skull, nose], [girth * 0.5, girth * 0.25]),
    ...mirrored([...chain([hip, knee, hock, paw, [stance, 0.025, hz + 0.05]], [legRadius * 2.1, legRadius * 1.5, legRadius, legRadius * 0.85, legRadius * 0.7]),
      ...chain([shoulder, elbow, wrist, fpaw, [stance, 0.025, fz + 0.08]], [legRadius * 1.9, legRadius * 1.3, legRadius * 0.9, legRadius * 0.85, legRadius * 0.7])]),
  ];
  if (tail) parts.push(...chain([tb, te], [tailRadius * 1.2, tailRadius * 0.7]));
  if (ears) parts.push(...mirrored([[[girth * 0.28, skull[1] + girth * 0.3, skull[2] - 0.01], [girth * 0.45, skull[1] + girth * 0.3 + ears, skull[2] - 0.02], 0.02, 0.01]]));
  const joints = sided({ Hips: [0, spineY + girth * 0.35, hz + 0.1], Neck: nb, Head: skull,
    'L:UpLeg': hip, 'L:Leg': knee, 'L:Foot': hock, 'L:ToeBase': paw, 'L:Arm': shoulder, 'L:ForeArm': elbow, 'L:Hand': wrist });
  if (tail) joints.Tail1 = tb;
  if (wings) {
    const w = [[0.1, spineY + girth * 0.7, fz - 0.12], [0.1 + wings * 0.45, spineY + 0.3, fz - 0.16], [0.1 + wings, spineY + 0.25, fz - 0.3]];
    parts.push(...mirrored([...chain(w, [0.035, 0.03, 0.015]), ...chain([w[1], [w[1][0], w[1][1] - 0.05, w[1][2] - 0.2]], [0.02, 0.015])]));
    Object.assign(joints, sided({ 'L:Wing1': w[0], 'L:Wing2': w[1] }));
  }
  return { plan: 'quadruped', parts, joints };
}

const radialLegs = (count, { bodyY, bodyR, reach, knee, z0, spread, radius }) => Array.from({ length: count }, (_, i) => {
  const a = count === 1 ? 0 : (i / (count - 1) - 0.5) * spread; // front (+) to back
  const dir = [Math.cos(a), 0, -Math.sin(a)];
  const at = (r, y) => [dir[0] * r, y, z0 + dir[2] * r];
  return { joints: [at(bodyR, bodyY), at(bodyR + reach * 0.42, knee), at(bodyR + reach * 0.85, bodyY * 0.45), at(bodyR + reach, 0.01)], radius };
});

const multiped = (count, options, extra) => {
  const legs = radialLegs(count, options);
  const parts = [...extra, ...mirrored(legs.flatMap(l => chain(l.joints, [l.radius, l.radius * 0.9, l.radius * 0.7, l.radius * 0.5])))];
  const joints = {};
  legs.forEach((l, i) => l.joints.slice(0, 3).forEach((p, k) => { joints[`L:Leg${i + 1}_${k + 1}`] = p; }));
  return { plan: 'multiped', parts, joints: sided(joints) };
};

const wave = (n, f) => Array.from({ length: n }, (_, i) => f(i / (n - 1)));

export const MODELS = {
  dog: () => quadruped(),
  horse: () => quadruped({ leg: 0.95, body: 0.95, girth: 0.2, neck: 0.55, neckPitch: 0.95, head: 0.36, tail: 0.6, tailPitch: -1.2, stance: 0.12, legRadius: 0.042, ears: 0.06 }),
  giraffe: () => quadruped({ leg: 1.3, body: 0.85, girth: 0.22, neck: 1.35, neckPitch: 1.15, head: 0.3, tail: 0.5, tailPitch: -1.4, stance: 0.13, legRadius: 0.045, ears: 0.08 }),
  pig: () => quadruped({ leg: 0.28, body: 0.6, girth: 0.2, neck: 0.1, neckPitch: 0.2, head: 0.16, tail: 0.12, tailPitch: 0.6, stance: 0.12, legRadius: 0.04, ears: 0.05 }),
  cat: () => quadruped({ leg: 0.3, body: 0.5, girth: 0.085, neck: 0.12, neckPitch: 0.8, head: 0.1, tail: 0.5, tailPitch: 0.7, stance: 0.055, legRadius: 0.02, ears: 0.05, tailRadius: 0.018 }),
  fox: () => quadruped({ leg: 0.36, body: 0.52, girth: 0.09, neck: 0.16, neckPitch: 0.7, head: 0.14, tail: 0.44, tailPitch: -0.45, stance: 0.06, legRadius: 0.02, ears: 0.07, tailRadius: 0.075 }),
  bear: () => quadruped({ leg: 0.45, body: 0.8, girth: 0.28, neck: 0.25, neckPitch: 0.15, head: 0.25, tail: 0, stance: 0.17, legRadius: 0.065, ears: 0.05 }),
  dragon: () => quadruped({ leg: 0.45, body: 0.8, girth: 0.15, neck: 0.5, neckPitch: 0.9, head: 0.24, tail: 0.9, tailPitch: -0.2, wings: 0.9, ears: 0.09 }),
  lizard: () => {
    const legAt = z => [[0.05, 0.1, z], [0.2, 0.13, z - 0.02], [0.25, 0.015, z + 0.02], [0.28, 0.012, z + 0.09]];
    return { plan: 'quadruped', parts: [...chain([[0, 0.1, -0.3], [0, 0.11, 0], [0, 0.11, 0.3], [0, 0.12, 0.42], [0, 0.11, 0.62]], [0.06, 0.08, 0.065, 0.05, 0.03]),
      ...chain([[0, 0.1, -0.3], [0, 0.06, -0.7], [0, 0.03, -1.1]], [0.055, 0.03, 0.012]), ...mirrored([...chain(legAt(0.22), [0.026, 0.022, 0.018, 0.014]), ...chain(legAt(-0.24), [0.026, 0.022, 0.018, 0.014])])],
      joints: { Head: [0, 0.12, 0.42], Tail1: [0, 0.1, -0.3] } };
  },
  bird: () => {
    const parts = [...chain([[0, 0.42, -0.2], [0, 0.48, 0], [0, 0.55, 0.16]], [0.07, 0.13, 0.09]), ...chain([[0, 0.55, 0.16], [0, 0.72, 0.24]], [0.07, 0.05]),
      ...chain([[0, 0.74, 0.25], [0, 0.72, 0.4]], [0.06, 0.012]), ...chain([[0, 0.42, -0.2], [0, 0.4, -0.48]], [0.05, 0.03]),
      ...mirrored([...chain([[0.06, 0.38, 0.0], [0.07, 0.25, 0.05], [0.07, 0.12, -0.03], [0.07, 0.02, 0.0], [0.07, 0.012, 0.12]], [0.05, 0.025, 0.014, 0.012, 0.01]),
        ...chain([[0.1, 0.55, 0.08], [0.4, 0.62, 0.1], [0.85, 0.6, -0.05]], [0.04, 0.03, 0.012]), ...chain([[0.3, 0.6, 0.05], [0.35, 0.58, -0.15]], [0.02, 0.012])])];
    return { plan: 'bird', parts, joints: sided({ Head: [0, 0.73, 0.24], 'L:UpLeg': [0.06, 0.38, 0], 'L:Leg': [0.07, 0.25, 0.05], 'L:Foot': [0.07, 0.12, -0.03], 'L:ToeBase': [0.07, 0.02, 0], 'L:Arm': [0.1, 0.55, 0.08], 'L:ForeArm': [0.4, 0.62, 0.1] }) };
  },
  trex: () => ({ plan: 'bird', parts: [...chain([[0, 0.85, -0.25], [0, 0.9, 0.05], [0, 1.05, 0.35]], [0.17, 0.2, 0.15]), ...chain([[0, 1.05, 0.35], [0, 1.3, 0.5]], [0.13, 0.12]), ...chain([[0, 1.32, 0.52], [0, 1.27, 0.9]], [0.14, 0.09]),
    ...chain([[0, 0.85, -0.25], [0, 0.8, -0.8], [0, 0.75, -1.4]], [0.15, 0.08, 0.02]),
    ...mirrored([...chain([[0.14, 0.75, -0.12], [0.16, 0.5, 0.08], [0.16, 0.22, -0.14], [0.16, 0.04, -0.05], [0.16, 0.03, 0.14]], [0.11, 0.075, 0.045, 0.04, 0.03]), ...chain([[0.12, 0.92, 0.38], [0.15, 0.8, 0.42], [0.15, 0.76, 0.54]], [0.035, 0.025, 0.018])])],
    joints: sided({ Head: [0, 1.31, 0.5], Tail1: [0, 0.85, -0.3], 'L:UpLeg': [0.14, 0.75, -0.12], 'L:Leg': [0.16, 0.5, 0.08], 'L:Foot': [0.16, 0.22, -0.14] }) }),
  spider: () => multiped(4, { bodyY: 0.22, bodyR: 0.09, reach: 0.55, knee: 0.42, z0: 0.05, spread: 2.3, radius: 0.018 },
    [...chain([[0, 0.22, 0.12], [0, 0.22, 0]], [0.07, 0.09]), ...chain([[0, 0.22, -0.08], [0, 0.26, -0.3]], [0.03, 0.16]), ...mirrored([[[0.03, 0.2, 0.17], [0.035, 0.12, 0.22], 0.015, 0.008]])]),
  ant: () => multiped(3, { bodyY: 0.2, bodyR: 0.05, reach: 0.38, knee: 0.3, z0: 0, spread: 1.7, radius: 0.014 },
    [...chain([[0, 0.2, 0.1], [0, 0.2, -0.1]], [0.05, 0.05]), ...chain([[0, 0.2, 0.1], [0, 0.22, 0.24]], [0.02, 0.085]), ...chain([[0, 0.2, -0.12], [0, 0.23, -0.34]], [0.015, 0.12]),
      ...mirrored(chain([[0.04, 0.27, 0.3], [0.1, 0.36, 0.38], [0.13, 0.33, 0.5]], [0.01, 0.009, 0.007]))]),
  crab: () => multiped(4, { bodyY: 0.2, bodyR: 0.2, reach: 0.4, knee: 0.34, z0: -0.05, spread: 1.9, radius: 0.022 },
    [...chain([[-0.13, 0.2, 0], [0.13, 0.2, 0]], [0.13, 0.13]), ...mirrored(chain([[0.18, 0.2, 0.1], [0.34, 0.24, 0.25], [0.2, 0.22, 0.42]], [0.03, 0.04, 0.05]))]),
  snake: () => ({ plan: 'serpent', parts: chain(wave(24, t => [0, 0.05, 0.9 - 1.8 * t]), wave(24, t => (t < 0.08 ? 0.045 : 0.05 * (1 - t) + 0.006))), joints: {} }),
  snakeCurved: () => ({ plan: 'serpent', parts: chain(wave(40, t => [0.16 * Math.sin(t * 9), 0.045, 0.8 - 1.6 * t]), wave(40, t => (t < 0.06 ? 0.05 : 0.045 * (1 - t) + 0.008))), joints: {} }),
  fish: () => {
    const parts = [];
    for (let i = 0; i <= 14; i++) { const t = i / 14, z = 0.5 - t * 0.85, h = 0.16 * Math.sin(Math.PI * Math.min(1, t * 0.92 + 0.08)) ** 0.7; for (const s of [-1, 1]) parts.push([[0, 0.5, z], [0, 0.5 + s * h * 0.55, z], 0.055 * (1 - t * 0.6), 0.04 * (1 - t * 0.7)]); }
    parts.push(...chain([[0, 0.5, -0.35], [0, 0.68, -0.55]], [0.03, 0.012]), ...chain([[0, 0.5, -0.35], [0, 0.32, -0.55]], [0.03, 0.012]), ...chain([[0, 0.5, -0.33], [0, 0.5, -0.45]], [0.03, 0.012]),
      ...mirrored(chain([[0.05, 0.46, 0.18], [0.2, 0.38, 0.08]], [0.018, 0.012])));
    return { plan: 'fish', parts, joints: {} };
  },
  crate: () => ({ plan: 'object', parts: [-0.2, 0, 0.2].flatMap(x => [0.2, 0.4, 0.6].map(y => [[x, y, -0.2], [x, y, 0.2], 0.17, 0.17])), joints: {} }),
  sword: () => ({ plan: 'object', parts: [...chain([[0, 0.05, 0], [0, 0.25, 0]], [0.03, 0.025]), ...chain([[-0.14, 0.27, 0], [0.14, 0.27, 0]], [0.025, 0.025]), ...chain([[0, 0.27, 0], [0, 1.2, 0]], [0.035, 0.012])], joints: {} }),
  table: () => ({ plan: 'object', parts: [...[-0.3, -0.15, 0, 0.15, 0.3].map(z => [[-0.45, 0.6, z], [0.45, 0.6, z], 0.05, 0.05]), ...mirrored([[[0.4, 0.02, 0.28], [0.4, 0.6, 0.28], 0.03, 0.035], [[0.4, 0.02, -0.28], [0.4, 0.6, -0.28], 0.03, 0.035]])], joints: {} }),
};

// Swimmers with thin fins, two pairs of which point down like little legs.
const fan = (from, tips, r0 = 0.02, r1 = 0.008) => tips.flatMap(tip => chain([from, tip], [r0, r1]));
const hull = (length, height, width) => wave(17, t => {
  const z = length * (0.5 - t * 16 / 17), girth = Math.sin(Math.PI * (0.06 + 0.86 * t) ** 0.8) ** 0.8, r = Math.max(0.018, width * girth);
  return [-0.8, 0, 0.8].map(q => q * (height - width) * girth).map(y => [[0, y, z], [0, y, z - length / 16], r, r]);
}).flat();
const upright = (z0, y0, z1, ys, r = 0.008) => ys.flatMap(y => chain([[0, y0, z0], [0, y0 + y, z1]], [r * 1.5, r]));
const level = (z0, z1, xs, r = 0.01) => mirrored(xs.flatMap(x => chain([[0, 0, z0], [x, 0, z1]], [r * 1.5, r])));
export const SWIMMERS = {
  carp: () => [...hull(1, 0.15, 0.08), ...upright(-0.48, 0, -0.7, [-0.18, -0.12, -0.06, 0, 0.06, 0.12, 0.18]), ...upright(0.1, 0.1, -0.05, [0.1, 0.06]),
    ...mirrored([...fan([0.05, -0.1, 0.12], [[0.1, -0.2, 0.02], [0.09, -0.19, -0.02]]), ...fan([0.06, -0.05, 0.28], [[0.13, -0.1, 0.18]])])],
  shark: () => [...hull(1.4, 0.13, 0.1), ...upright(-0.68, 0, -0.95, [0.34, 0.26, 0.18, 0.08, 0, -0.08, -0.15]), ...upright(0.1, 0.1, -0.05, [0.2, 0.14, 0.08]),
    ...mirrored(fan([0.08, -0.05, 0.3], [[0.4, -0.16, 0.08], [0.33, -0.13, 0.12], [0.26, -0.1, 0.1]]))],
  dolphin: () => [...hull(1.4, 0.14, 0.11), ...chain([[0, 0, 0.68], [0, -0.02, 0.85]], [0.05, 0.03]), ...level(-0.68, -0.86, [0.05, 0.12, 0.2, 0.28]), ...upright(0.05, 0.1, -0.1, [0.16, 0.1]),
    ...mirrored(fan([0.09, -0.06, 0.3], [[0.27, -0.18, 0.1], [0.22, -0.15, 0.14]]))],
  whale: () => [...hull(1.8, 0.24, 0.22), ...level(-0.88, -1.1, [0.08, 0.18, 0.28, 0.38], 0.014), ...mirrored(fan([0.18, -0.12, 0.4], [[0.5, -0.22, 0.2], [0.42, -0.2, 0.25]], 0.03, 0.014))],
};
export const swimmerGlb = (name, options = {}) => toGlb(surfaceNets(SWIMMERS[name](), 96), options);

export async function creatureGlb(name, options = {}) {
  const model = MODELS[name]();
  const mesh = surfaceNets(model.parts, options.resolution || 72);
  return { ...model, mesh, glb: await toGlb(mesh, options) };
}

const generator = seed => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * One of the MODELS with random proportions, girth, mesh density, size, place
 * and heading. `back(joint)` brings a rigged joint into the frame of `joints`;
 * `extent` is the largest dimension there. The same seed gives the same body.
 */
export async function randomBody(name, seed) {
  const next = generator(seed * 7919 + name.length * 31 + name.charCodeAt(0)), between = (a, b) => a + (b - a) * next();
  const model = MODELS[name](), stretch = [between(0.8, 1.25), between(0.8, 1.25), between(0.8, 1.25)], girth = between(0.85, 1.25);
  const size = 10 ** between(-1, 1.5), yaw = (next() < 0.4 ? 90 * Math.floor(4 * next()) : between(0, 360)) * Math.PI / 180;
  const resolution = Math.round(between(72, 110)), offset = next() < 0.5 ? [0, 0, 0] : [0, 0, 0].map(() => between(-3, 3) * size);
  const shape = p => p.map((v, i) => v * stretch[i]);
  const mesh = surfaceNets(model.parts.map(([a, b, ra, rb]) => [shape(a), shape(b), ra * girth, rb * girth]), resolution);
  const span = axis => { let lo = Infinity, hi = -Infinity; for (let i = axis; i < mesh.positions.length; i += 3) { lo = Math.min(lo, mesh.positions[i]); hi = Math.max(hi, mesh.positions[i]); } return hi - lo; };
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return {
    plan: model.plan, extent: Math.max(span(0), span(1), span(2)),
    joints: Object.fromEntries(Object.entries(model.joints).map(([joint, p]) => [joint, shape(p)])),
    glb: await toGlb({ ...mesh, positions: mesh.positions.map(v => v * size) }, { yaw, offset }),
    back: q => { const [x, y, z] = q.map((v, i) => (v - offset[i]) / size); return [x * c - z * s, y, x * s + z * c]; },
    about: `${name} #${seed}: stretch ${stretch.map(v => v.toFixed(2))}, girth ${girth.toFixed(2)}, size ${size.toFixed(2)}, yaw ${(yaw * 180 / Math.PI).toFixed(0)}`,
  };
}
