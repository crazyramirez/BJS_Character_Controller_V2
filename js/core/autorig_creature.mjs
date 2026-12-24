// ── Creature auto-rig: any body plan from the voxel solid ────────────────────
// Humanoids have their own detectors (autorig_api.mjs). Everything else —
// quadrupeds, birds, insects, snakes, fish, props — is resolved here from one
// pose-independent description of the body:
//
//   voxel solid → geodesic waves from the body centre → Reeb graph
//     → limbs (off the mirror plane, paired left/right) and axis ends (on it)
//     → body plan → which end is the head → joints on the limb centrelines.
//
// Pure geometry: no glTF, no I/O. Input coordinates have the mirror plane at a
// constant X (see canonicalizeFacing); output joints share that frame, and
// `forward` says whether the head points to +Z or -Z.

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const lerp3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const medianOf = values => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const CREATURE_PLANS = Object.freeze(['quadruped', 'bird', 'multiped', 'serpent', 'fish', 'object']);

// ── Joint names ──────────────────────────────────────────────────────────────
// The axial core is shared with the humanoid layout, so runtime code that asks
// for Hips, Spine2 or Head works on every body plan. Limbs a person does not
// have use numbered chains: LeftLeg2_1 is the first joint of the second leg
// pair, RightWing3 the third wing joint, Tail5, Neck1…
const CORE = { Hips: null, Spine: 'Hips', Spine1: 'Spine', Spine2: 'Spine1', Neck: 'Spine2', Head: 'Neck' };
const ARM = ['Shoulder', 'Arm', 'ForeArm', 'Hand'];
const LEG = ['UpLeg', 'Leg', 'Foot', 'ToeBase'];
const CHAIN_NAME = /^(Left|Right)(Leg(?:[1-9]|1\d)_|Wing|Fin(?:[1-4])_|Ear|Tentacle(?:[1-8])_)([1-6])$/;
const SPINE_NAME = /^(Tail|Neck|Spine)([1-9]|1[0-9]|2[0-4])$/;
const MAX_CREATURE_JOINTS = 160;

/** True when a joint name can appear in a creature layout. */
export function isCreatureJoint(name) {
  return Object.hasOwn(CORE, name) || /^(Left|Right)(Shoulder|Arm|ForeArm|Hand|UpLeg|Leg|Foot|ToeBase)$/.test(name)
    || CHAIN_NAME.test(name) || SPINE_NAME.test(name);
}

/** Hierarchy for a creature joint set. Chains follow their numbering; limbs
 *  without a fixed anatomical parent hang from the nearest axial joint. */
export function creatureHierarchy(joints) {
  const has = n => Object.hasOwn(joints, n);
  const names = Object.keys(joints);
  if (names.length > MAX_CREATURE_JOINTS) throw new Error(`Too many joints (${names.length}, maximum ${MAX_CREATURE_JOINTS}).`);
  for (const n of Object.keys(CORE)) if (!has(n)) throw new Error(`Missing required joint "${n}".`);
  const hierarchy = {};
  const spine = ['Hips', 'Spine', 'Spine1', 'Spine2'];
  for (let i = 3; has(`Spine${i}`); i++) spine.push(`Spine${i}`);
  spine.forEach((n, i) => { hierarchy[n] = i ? spine[i - 1] : null; });
  const chest = spine[spine.length - 1];
  const neck = ['Neck'];
  for (let i = 1; has(`Neck${i}`); i++) neck.push(`Neck${i}`);
  neck.forEach((n, i) => { hierarchy[n] = i ? neck[i - 1] : chest; });
  hierarchy.Head = neck[neck.length - 1];
  for (let i = 1; has(`Tail${i}`); i++) hierarchy[`Tail${i}`] = i > 1 ? `Tail${i - 1}` : 'Hips';
  const axial = [...spine, ...neck.slice(0, 1)];
  const nearestAxial = p => {
    let best = 'Hips', bd = Infinity;
    for (let i = 0; i < axial.length; i++) {
      // A bone owns the span to the next joint; its start joint is the parent.
      const a = joints[axial[i]], b = joints[axial[i + 1]] || a;
      const d = segmentDistance(p, a, b);
      if (d < bd - 1e-9) { bd = d; best = axial[i]; }
    }
    return best;
  };
  for (const side of ['Left', 'Right']) {
    if (has(`${side}UpLeg`)) LEG.forEach((n, i) => { if (has(side + n)) hierarchy[side + n] = i ? side + LEG[i - 1] : 'Hips'; });
    if (has(`${side}Arm`)) ARM.forEach((n, i) => { if (has(side + n)) hierarchy[side + n] = i && has(side + ARM[i - 1]) ? side + ARM[i - 1] : chest; });
    for (const n of names) {
      const m = CHAIN_NAME.exec(n);
      if (!m || m[1] !== side) continue;
      const k = Number(m[3]);
      if (k > 1) hierarchy[n] = `${side}${m[2]}${k - 1}`;
      else hierarchy[n] = m[2] === 'Ear' ? 'Head' : nearestAxial(joints[n]);
    }
  }
  for (const n of names) {
    if (!Object.hasOwn(hierarchy, n)) throw new Error(`Unknown autorig joint "${n}".`);
    const parent = hierarchy[n];
    if (parent && !has(parent)) throw new Error(`Missing required joint "${parent}".`);
  }
  // Parents before children.
  const order = [], seen = new Set();
  const visit = n => { if (seen.has(n)) return; seen.add(n); if (hierarchy[n]) visit(hierarchy[n]); order.push(n); };
  names.forEach(visit);
  return { hierarchy: Object.fromEntries(order.map(n => [n, hierarchy[n]])), order };
}

export function segmentDistance(p, a, b) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const l2 = abx * abx + aby * aby + abz * abz;
  const t = l2 > 0 ? clamp(((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / l2, 0, 1) : 0;
  return Math.hypot(p[0] - a[0] - abx * t, p[1] - a[1] - aby * t, p[2] - a[2] - abz * t);
}

// ── Solid graph ──────────────────────────────────────────────────────────────
// Compact ids for the solid voxels with a 26-neighbour table. Detached parts
// (separate eyes, claws, segments of a kit-bashed model) are bridged to the
// body through the shortest gap, so one wave reaches all of them.
function solidGraph(vox, maxGap) {
  const { nx, ny, nz } = vox;
  const grid = new Uint8Array(vox.grid.length);
  for (let i = 0; i < grid.length; i++) if (vox.grid[i] === 1) grid[i] = 1;
  const off = [], cost = [];
  for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const k = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
    if (k) { off.push(dx + nx * (dy + ny * dz)); cost.push(k === 1 ? 3 : k === 2 ? 4 : 5); }
  }
  // The voxelizer pads two cells, so neighbour offsets never leave the grid —
  // except for bridges, which stay inside the solid's own box.
  const label = new Int32Array(grid.length);
  const sizes = [0];
  const queue = new Int32Array(grid.length);
  const flood = (seed, id) => {
    let qh = 0, qt = 0, n = 0;
    label[seed] = id; queue[qt++] = seed;
    while (qh < qt) {
      const i = queue[qh++]; n++;
      for (let k = 0; k < 26; k++) { const j = i + off[k]; if (grid[j] && !label[j]) { label[j] = id; queue[qt++] = j; } }
    }
    return n;
  };
  for (let i = 0; i < grid.length; i++) if (grid[i] && !label[i]) sizes.push(flood(i, sizes.length));
  const total = sizes.reduce((s, v) => s + v, 0);
  let bridged = 0, dropped = 0;
  if (sizes.length > 2) {
    // Grow the main part through empty space, cheapest gap first; whatever it
    // touches is bridged and spreads on from its own surface at no cost.
    let main = 1;
    for (let c = 2; c < sizes.length; c++) if (sizes[c] > sizes[main]) main = c;
    const prev = new Int32Array(grid.length).fill(-2);
    const inGrid = i => { const x = i % nx, y = ((i / nx) | 0) % ny, z = (i / (nx * ny)) | 0; return x > 0 && y > 0 && z > 0 && x < nx - 1 && y < ny - 1 && z < nz - 1; };
    const fronts = Array.from({ length: maxGap + 1 }, () => []);
    for (let i = 0; i < grid.length; i++) if (label[i] === main) { prev[i] = -1; fronts[0].push(i); }
    const joined = new Set([main]);
    for (let gap = 0; gap <= maxGap;) {
      const front = fronts[gap];
      if (!front.length) { gap++; continue; }
      fronts[gap] = [];
      let restart = false;
      for (const i of front) for (const o of off) {
        const j = i + o;
        if (prev[j] !== -2 || !inGrid(j)) continue;
        const c = label[j];
        if (c && joined.has(c)) continue;
        prev[j] = i;
        if (c) {
          joined.add(c); bridged++; restart = true;
          for (let k = i; k >= 0 && !grid[k]; k = prev[k]) grid[k] = 1;
          let qh = 0, qt = 0; queue[qt++] = j;
          while (qh < qt) {
            const a = queue[qh++]; fronts[0].push(a);
            for (const o2 of off) { const b = a + o2; if (label[b] === c && prev[b] === -2) { prev[b] = a; queue[qt++] = b; } }
          }
        } else if (gap < maxGap) fronts[gap + 1].push(j);
      }
      if (restart) gap = 0;
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] && label[i] && !joined.has(label[i])) { grid[i] = 0; dropped++; }
  }
  let n = 0;
  const id = new Int32Array(grid.length).fill(-1);
  for (let i = 0; i < grid.length; i++) if (grid[i]) id[i] = n++;
  const cell = new Int32Array(n), ix = new Int16Array(n), iy = new Int16Array(n), iz = new Int16Array(n);
  const nb = new Int32Array(n * 26);
  for (let i = 0, k = 0; i < grid.length; i++) {
    if (!grid[i]) continue;
    cell[k] = i; ix[k] = i % nx; iy[k] = ((i / nx) | 0) % ny; iz[k] = (i / (nx * ny)) | 0;
    for (let o = 0; o < 26; o++) nb[k * 26 + o] = id[i + off[o]] ?? -1;
    k++;
  }
  // Chamfer depth (3-4-5): distance to the surface, in thirds of a cell.
  const depth = new Int32Array(n).fill(1 << 20);
  const boundary = [];
  for (let k = 0; k < n; k++) for (let o = 0; o < 26; o++) if (nb[k * 26 + o] < 0) { depth[k] = 3; boundary.push(k); break; }
  const graph = { n, ix, iy, iz, nb, cost, depth, id, grid, nx, ny, nz, bridged, droppedRatio: total ? dropped / total : 0 };
  wave(graph, boundary, depth, 3);
  return graph;
}

// Bucketed Dijkstra with 3-4-5 chamfer steps; fills `dist`.
function wave(g, seeds, dist = new Int32Array(g.n).fill(1 << 20), start = 0) {
  const { nb } = g, cost = Int32Array.from(g.cost), buckets = [[], [], [], [], [], []];
  for (const s of seeds) { dist[s] = start; buckets[start % 6].push(s); }
  let pending = seeds.length;
  for (let d = start; pending > 0; d++) {
    const b = buckets[d % 6];
    for (let q = 0; q < b.length; q++) {
      const i = b[q];
      if (dist[i] !== d) continue;
      for (let o = 0, e = i * 26; o < 26; o++, e++) {
        const j = nb[e], nd = d + cost[o];
        if (j >= 0 && nd < dist[j]) { dist[j] = nd; buckets[nd % 6].push(j); pending++; }
      }
    }
    pending -= b.length;
    b.length = 0;
  }
  return dist;
}

// ── Reeb graph ───────────────────────────────────────────────────────────────
// Waves from the body centre; every connected piece of a wave band is a node.
// Limbs show up as chains of nodes, their centroids as the limb centreline.
function reebGraph(g, source, world, midIndex, cell) {
  const dist = wave(g, [source]);
  const BAND = 6; // two cells
  const comp = new Int32Array(g.n).fill(-1);
  const nodes = [];
  const stack = [];
  for (let s = 0; s < g.n; s++) {
    if (comp[s] >= 0 || dist[s] >= 1 << 20) continue;
    const band = (dist[s] / BAND) | 0, c = nodes.length;
    const node = { band, count: 0, p: [0, 0, 0], min: [1e9, 1e9, 1e9], max: [-1e9, -1e9, -1e9], depth: 0, d0: 1 << 20, d1: 0, tip: s, mid: 0 };
    comp[s] = c; stack.push(s);
    while (stack.length) {
      const i = stack.pop();
      const xyz = [g.ix[i], g.iy[i], g.iz[i]];
      node.count++;
      for (let k = 0; k < 3; k++) { node.p[k] += xyz[k]; if (xyz[k] < node.min[k]) node.min[k] = xyz[k]; if (xyz[k] > node.max[k]) node.max[k] = xyz[k]; }
      if (Math.abs(xyz[0] - midIndex) <= 1) node.mid++;
      if (g.depth[i] > node.depth) node.depth = g.depth[i];
      if (dist[i] < node.d0) node.d0 = dist[i];
      if (dist[i] > node.d1) { node.d1 = dist[i]; node.tip = i; }
      for (let e = i * 26, o = 0; o < 26; o++, e++) {
        const j = g.nb[e];
        if (j >= 0 && comp[j] < 0 && ((dist[j] / BAND) | 0) === band) { comp[j] = c; stack.push(j); }
      }
    }
    node.p = world(node.p[0] / node.count, node.p[1] / node.count, node.p[2] / node.count);
    node.lo = world(node.min[0] - 0.5, node.min[1] - 0.5, node.min[2] - 0.5);
    node.hi = world(node.max[0] + 0.5, node.max[1] + 0.5, node.max[2] + 0.5);
    node.radius = node.depth / 3 * cell;
    // The node spans the mirror plane when its box does and it has matter there.
    node.onAxis = node.min[0] <= midIndex + 0.75 && node.max[0] >= midIndex - 0.75 && node.mid > 0;
    nodes.push(node);
  }
  const links = nodes.map(() => new Map());
  for (let i = 0; i < g.n; i++) {
    if (comp[i] < 0) continue;
    for (let e = i * 26, o = 0; o < 26; o++, e++) {
      const j = g.nb[e];
      if (j >= 0 && comp[j] >= 0 && nodes[comp[j]].band === nodes[comp[i]].band + 1) links[comp[j]].set(comp[i], (links[comp[j]].get(comp[i]) || 0) + 1);
    }
  }
  nodes.forEach((node, c) => {
    node.id = c; node.children = []; node.parent = -1;
    let best = 0;
    for (const [p, count] of links[c]) if (count > best) { best = count; node.parent = p; }
    node.loops = links[c].size - 1;
  });
  nodes.forEach((node, c) => { if (node.parent >= 0) nodes[node.parent].children.push(c); });
  const byBand = nodes.map((_, c) => c).sort((a, b) => nodes[b].band - nodes[a].band);
  for (const c of byBand) {
    const node = nodes[c];
    node.reach = node.d1; node.leaf = c;
    for (const k of node.children) if (nodes[k].reach > node.reach) { node.reach = nodes[k].reach; node.leaf = nodes[k].leaf; }
  }
  return { nodes, dist, comp, byBand };
}

/** Protrusions longer than they are thick, each as root→tip node chain. */
function protrusions(reeb, cell, minLength) {
  const { nodes, byBand } = reeb;
  const out = [];
  for (const node of nodes) {
    const parent = nodes[node.parent];
    if (parent && nodes[parent.leaf] === nodes[node.leaf] && parent.reach === node.reach) continue; // same chain continues
    const chain = [node.id];
    for (let c = node; c.leaf !== c.id;) { c = nodes[c.children.find(k => nodes[k].leaf === c.leaf)]; chain.push(c.id); }
    const length = (node.reach - node.d0) / 3 * cell;
    const thick = Math.min(node.radius, nodes[chain[Math.min(2, chain.length - 1)]].radius);
    if (parent && (length < minLength || length < 1.25 * thick)) continue;
    out.push({ chain, length, root: node.id, tip: node.leaf });
  }
  const significant = new Set(out.map(b => b.tip));
  for (const node of nodes) node.tips = significant.has(node.id) ? 1 : 0;
  for (const c of byBand) if (nodes[c].parent >= 0) nodes[nodes[c].parent].tips += nodes[c].tips;
  return out;
}

/**
 * Body structure of a solid: paired side limbs, axis ends, extents.
 * `vox` comes from voxelizeSolid; `bounds` from the same geometry.
 */
export function analyzeStructure(vox, bounds) {
  while (vox.solid > 170000) vox = halveSolid(vox); // bulky bodies need no fine grid
  const { origin, cell } = vox;
  const { min, max } = bounds;
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const scale = Math.max(size[1], 0.65 * Math.max(...size));
  const world = (x, y, z) => [origin[0] + (x + 0.5) * cell, origin[1] + (y + 0.5) * cell, origin[2] + (z + 0.5) * cell];
  const g = solidGraph(vox, Math.max(3, Math.round(0.12 * scale / cell)));
  if (g.n < 60) return null;
  // Mirror plane: the X that best maps the solid onto itself.
  const midIndex = mirrorPlane(g, (min[0] + max[0]) / 2, origin[0], cell);
  const cx = origin[0] + (midIndex + 0.5) * cell;

  // Geodesic centre: closest to all extremities, deep inside, on the plane.
  let seed = 0, deepest = 0;
  for (let i = 0; i < g.n; i++) if (g.depth[i] > deepest) { deepest = g.depth[i]; seed = i; }
  const argmax = d => { let b = 0; for (let i = 0; i < g.n; i++) if (d[i] < 1 << 20 && d[i] > d[b]) b = i; return b; };
  let tip = argmax(wave(g, [seed]));
  const near = new Int32Array(g.n).fill(1 << 20), sum = new Float64Array(g.n);
  for (let k = 0; k < 8; k++) {
    const d = wave(g, [tip]);
    for (let i = 0; i < g.n; i++) { sum[i] += d[i]; if (d[i] < near[i]) near[i] = d[i]; }
    tip = argmax(near);
  }
  let source = seed, best = Infinity;
  for (let i = 0; i < g.n; i++) {
    if (g.depth[i] < 0.45 * deepest) continue;
    const offPlane = Math.max(0, Math.abs(g.ix[i] - midIndex) - 1);
    const score = sum[i] / 8 * (1.12 - 0.12 * g.depth[i] / deepest) + 3 * offPlane;
    if (score < best) { best = score; source = i; }
  }
  const reeb = reebGraph(g, source, world, midIndex, cell);
  const minLength = Math.max(0.045 * scale, 2.5 * cell);
  const branches = protrusions(reeb, cell, minLength);
  const { nodes } = reeb;

  const groundTol = Math.max(2.5 * cell, 0.05 * size[1]);
  const limbs = new Map(); // root node → limb
  const ends = [];
  const pathTo = (tipNode, stop) => {
    const path = [tipNode.id];
    for (let c = tipNode; c.parent >= 0 && stop(nodes[c.parent], c); c = nodes[c.parent]) path.unshift(c.parent);
    return path;
  };
  for (const b of branches) {
    const tipNode = nodes[b.tip];
    if (tipNode.onAxis) { ends.push(b); continue; }
    let path = pathTo(tipNode, parent => !parent.onAxis);
    const top = nodes[path[0]];
    const length = (tipNode.d1 - top.d0) / 3 * cell;
    // The last cells of a centred end drift off the plane: still an axis end.
    if (length < minLength || length < 1.25 * Math.min(tipNode.radius, top.radius)) { ends.push(b); continue; }
    // Several long branches on one side of a wide body (a crab's legs) are
    // limbs of their own; short ones (fingers, toes, tines) belong to a limb.
    let root = top.id, own = length;
    if (top.tips > 1) {
      const siblings = branches.filter(o => o !== b && o.length > 0.45 * length && path.includes(nodes[o.root].parent) && !nodes[o.root].onAxis);
      const split = Math.max(-1, ...siblings.map(o => path.indexOf(nodes[o.root].parent)));
      if (b.length > 0.45 * length && nodes[b.root].parent >= 0 && path.includes(b.root)) root = b.root;
      else if (split >= 0 && split < path.length - 2) root = path[split + 1];
      path = path.slice(path.indexOf(root));
      own = (tipNode.d1 - nodes[root].d0) / 3 * cell;
    }
    const entry = limbs.get(root);
    if (entry && entry.length >= own) { entry.subTips.push(b.tip); continue; }
    limbs.set(root, { root, attach: nodes[root].parent, path, length: own, tip: b.tip, subTips: entry ? [...entry.subTips, entry.tip] : [] });
  }
  for (const l of [...limbs.values()]) { // short branches go to the limb they grow from
    if (l.length > 0.45 * Math.max(...[...limbs.values()].filter(o => o !== l && o.path.includes(l.attach)).map(o => o.length), 0)) continue;
    limbs.delete(l.root);
    [...limbs.values()].find(o => o.path.includes(l.attach))?.subTips.push(l.tip);
  }
  const sides = [...limbs.values()].map(l => {
    const pts = l.path.map(i => nodes[i].p);
    const tipPos = world(g.ix[nodes[l.tip].tip], g.iy[nodes[l.tip].tip], g.iz[nodes[l.tip].tip]);
    const radii = l.path.map(i => nodes[i].radius).sort((a, b) => a - b);
    const lowest = Math.min(...l.path.map(i => nodes[i].lo[1]), ...l.subTips.map(i => nodes[i].lo[1]));
    return { ...l, points: pts, rootPos: pts[0], tipPos, side: Math.sign(tipPos[0] - cx) || 1,
      radius: radii[radii.length >> 1], ground: lowest - min[1] < groundTol, lowest };
  });
  const pairs = [], used = new Set();
  const candidates = [];
  sides.forEach((a, i) => sides.forEach((b, j) => {
    if (a.side <= 0 || b.side >= 0) return;
    const mirror = p => [2 * cx - p[0], p[1], p[2]];
    const cost = (dist3(mirror(a.tipPos), b.tipPos) + 0.6 * dist3(mirror(a.rootPos), b.rootPos) + 0.5 * Math.abs(a.length - b.length)) / scale;
    if (cost < 0.65) candidates.push([cost, i, j]);
  }));
  candidates.sort((a, b) => a[0] - b[0]);
  for (const [cost, i, j] of candidates) {
    if (used.has(i) || used.has(j)) continue;
    used.add(i); used.add(j);
    const a = sides[i], b = sides[j];
    pairs.push({ plus: a, minus: b, cost, length: (a.length + b.length) / 2, ground: a.ground && b.ground,
      anyGround: a.ground || b.ground, z: (a.rootPos[2] + b.rootPos[2]) / 2, y: (a.rootPos[1] + b.rootPos[1]) / 2,
      tipY: (a.tipPos[1] + b.tipPos[1]) / 2, tipZ: (a.tipPos[2] + b.tipPos[2]) / 2 });
  }
  // One foot in the air, or lost to a thin toe: it still is a leg like its neighbours.
  const standing = pairs.filter(p => p.ground);
  if (standing.length > 1) for (const p of pairs) {
    const down = [p.plus, p.minus].every(l => l.lowest - min[1] < 0.16 * size[1] && l.rootPos[1] - l.tipPos[1] > 0.3 * l.length);
    if (down && p.length > 0.6 * standing[0].length && p.length < 1.6 * standing[0].length) p.ground = p.anyGround = true;
  }
  const singles = sides.filter((_, i) => !used.has(i));
  const axisEnds = ends.map(b => ({ ...b, points: b.chain.map(i => nodes[i].p),
    tipPos: world(g.ix[nodes[b.tip].tip], g.iy[nodes[b.tip].tip], g.iz[nodes[b.tip].tip]), rootPos: nodes[b.root].p }));
  return { g, reeb, cell, origin, world, min, max, size, scale, cx, midIndex, source, sourcePos: world(g.ix[source], g.iy[source], g.iz[source]),
    pairs, singles, ends: axisEnds, groundTol, deepest: deepest / 3 * cell };
}

function halveSolid({ grid, nx, ny, nz, origin, cell }) {
  const mx = (nx + 1 >> 1) + 2, my = (ny + 1 >> 1) + 2, mz = (nz + 1 >> 1) + 2;
  const out = new Uint8Array(mx * my * mz);
  let solid = 0;
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    if (grid[x + nx * (y + ny * z)] !== 1) continue;
    const j = (x >> 1) + 1 + mx * ((y >> 1) + 1 + my * ((z >> 1) + 1));
    if (!out[j]) { out[j] = 1; solid++; }
  }
  return { grid: out, nx: mx, ny: my, nz: mz, origin: origin.map(o => o - 2 * cell), cell: 2 * cell, solid };
}

function mirrorPlane(g, guess, originX, cell) {
  const { ix, iy, iz, id, nx, ny } = g;
  const start = (guess - originX) / cell - 0.5;
  const step = Math.max(1, (g.n / 6000) | 0);
  let best = start, bestHits = -1;
  for (let h = -8; h <= 8; h++) {
    const m2 = Math.round(2 * start) + h; // plane in half cells
    let hits = 0;
    for (let i = 0; i < g.n; i += step) {
      const x = m2 - ix[i];
      if (x >= 0 && x < nx && id[x + nx * (iy[i] + ny * iz[i])] >= 0) hits++;
    }
    hits -= Math.abs(h) * 0.0005 * g.n / step;
    if (hits > bestHits) { bestHits = hits; best = m2 / 2; }
  }
  return best;
}

// ── Local frame ──────────────────────────────────────────────────────────────
// Placement works in a head-forward frame: +Z towards the head, +X to the
// animal's left, Y from the ground. `flip` mirrors the turn of a body whose
// head points to -Z (a half turn, so left stays left).
export function localBody(s, flip) {
  const { g, cell, origin, cx, min } = s, f = flip ? -1 : 1;
  const x = new Float32Array(g.n), y = new Float32Array(g.n), z = new Float32Array(g.n);
  for (let i = 0; i < g.n; i++) {
    x[i] = f * (origin[0] + (g.ix[i] + 0.5) * cell - cx);
    y[i] = origin[1] + (g.iy[i] + 0.5) * cell - min[1];
    z[i] = f * (origin[2] + (g.iz[i] + 0.5) * cell);
  }
  const to = p => [f * (p[0] - cx), p[1] - min[1], f * p[2]];
  const from = p => [f * p[0] + cx, p[1] + min[1], f * p[2]];
  let zMin = Infinity, zMax = -Infinity;
  for (let i = 0; i < g.n; i++) { if (z[i] < zMin) zMin = z[i]; if (z[i] > zMax) zMax = z[i]; }
  return { x, y, z, to, from, f, zMin, zMax };
}

// Trunk seen from the side: for every Z, the column of matter on the mirror
// plane (legs are off the plane, so this is the body itself, neck and tail).
function sideProfile(s, b) {
  const { g, cell } = s;
  const nz = Math.ceil((b.zMax - b.zMin) / cell) + 1, ny = Math.ceil(s.size[1] / cell) + 2;
  const core = Math.max(1.6 * cell, 0.03 * s.scale);
  const hit = new Uint16Array(nz * ny), width = new Float32Array(nz * ny);
  for (let i = 0; i < g.n; i++) {
    const k = clamp(Math.round((b.z[i] - b.zMin) / cell), 0, nz - 1) * ny + clamp(Math.floor(b.y[i] / cell), 0, ny - 1);
    if (Math.abs(b.x[i]) <= core) hit[k]++;
    if (Math.abs(b.x[i]) > width[k]) width[k] = Math.abs(b.x[i]);
  }
  const columns = [];
  for (let c = 0; c < nz; c++) {
    // Longest filled run (gaps up to two cells are cracks, not air).
    let best = null, run = null;
    for (let r = 0; r <= ny; r++) {
      const full = r < ny && hit[c * ny + r] > 0;
      if (full) { if (!run) run = [r, r]; else run[1] = r; }
      if ((!full && run && r - run[1] > 2) || r === ny) { if (run && (!best || run[1] - run[0] > best[1] - best[0])) best = run; if (!full) run = null; }
    }
    columns.push(best ? { bottom: best[0] * cell, top: (best[1] + 1) * cell } : null);
  }
  const zAt = c => b.zMin + c * cell, at = z => clamp(Math.round((z - b.zMin) / cell), 0, nz - 1);
  const pick = (z, key) => {
    const c = at(z), values = [];
    for (let k = -2; k <= 2; k++) if (columns[c + k]) values.push(columns[c + k][key]);
    if (values.length) return medianOf(values);
    for (let k = 3; k < nz; k++) for (const q of [c - k, c + k]) if (columns[q]) return columns[q][key];
    return 0;
  };
  const halfWidth = (z, y0, y1) => {
    const c = at(z); let w = 0;
    for (let r = Math.max(0, Math.floor(y0 / cell)); r <= Math.min(ny - 1, Math.floor(y1 / cell)); r++) w = Math.max(w, width[c * ny + r]);
    return w;
  };
  return { columns, zAt, at, top: z => pick(z, 'top'), bottom: z => pick(z, 'bottom'), height: z => pick(z, 'top') - pick(z, 'bottom'), halfWidth };
}

/**
 * Which end carries a tail fin, −1 or 1, or 0 for none: past the narrowest
 * place of the tail the body spreads again into a thin blade, upright on a fish
 * and flat on a dolphin. The belly hangs low; an animal on legs has no such fin.
 */
export function tailFin(s, b) {
  const { cell } = s, [sx, sy] = s.size, long = b.zMax - b.zMin, count = Math.ceil(long / cell) + 1;
  if (!(long > 0.6 * sy) || sx > 0.62 * long) return 0;
  const low = new Float32Array(count).fill(Infinity), high = new Float32Array(count).fill(-Infinity), half = new Float32Array(count), left = new Float32Array(count), right = new Float32Array(count);
  for (let i = 0; i < s.g.n; i++) {
    const c = clamp(Math.round((b.z[i] - b.zMin) / cell), 0, count - 1), x = b.x[i];
    low[c] = Math.min(low[c], b.y[i]); high[c] = Math.max(high[c], b.y[i]); half[c] = Math.max(half[c], Math.abs(x));
    left[c] = Math.max(left[c], x); right[c] = Math.max(right[c], -x);
  }
  const slices = (from, to) => { const out = []; for (let c = Math.ceil(from * (count - 1)); c <= to * (count - 1); c++) if (high[c] >= low[c]) out.push({ tall: high[c] - low[c] + cell, wide: 2 * half[c] + cell, low: low[c], left: left[c], right: right[c] }); return out; };
  const middle = slices(0.3, 0.7);
  if (middle.length < 4 || medianOf(middle.map(q => q.low)) > 0.3 * sy) return 0;
  const girth = Math.max(...middle.map(q => q.tall)), broad = medianOf(middle.map(q => q.wide));
  if (girth < 0.12 * long) return 0; // a snake
  let best = 0, strength = 0;
  for (const end of [-1, 1]) {
    const part = (from, to) => (end < 0 ? slices(from, to) : slices(1 - to, 1 - from));
    const blade = part(0, 0.13), stalk = part(0.08, 0.36);
    if (blade.length < 2 || !stalk.length) continue;
    const tall = Math.max(...blade.map(q => q.tall)), wide = Math.max(...blade.map(q => q.wide));
    const thinTall = Math.min(...stalk.map(q => q.tall)), thinWide = Math.min(...stalk.map(q => q.wide));
    const upright = tall > 1.6 * thinTall && tall > 0.3 * sy && wide < Math.max(0.3 * tall, 3.1 * cell) && thinTall < 0.6 * girth ? tall / thinTall : 0;
    // Flukes reach out alike to both sides of a slender body; the wing of a
    // dragon seen lengthwise is as flat, and does neither.
    const [l, r] = ['left', 'right'].map(side => Math.max(...blade.map(q => q[side])));
    const flukes = girth < 0.38 * long && tall > 0.2 * sy && Math.min(l, r) > 0.6 * Math.max(l, r);
    const flat = flukes && wide > 1.8 * thinWide && wide > 0.6 * broad && tall < 0.4 * wide && thinWide < 0.6 * broad && thinTall < 0.6 * girth ? wide / thinWide : 0;
    if (Math.max(upright, flat) > strength) { strength = Math.max(upright, flat); best = end; }
  }
  return best;
}

// ── Standing legs from horizontal slices ─────────────────────────────────────
// Ground contacts on each side of the mirror plane, tracked upwards slice by
// slice until they join the trunk. Legs that touch each other across the plane
// or are only short stubs still separate cleanly.
export function standingLegs(s, b, { lift = 0 } = {}) {
  const { g, cell, scale } = s;
  const nx = Math.ceil(Math.max(s.max[0] - s.cx, s.cx - s.min[0]) / cell) + 3, nz = Math.ceil((b.zMax - b.zMin) / cell) + 3;
  const layers = Math.ceil(0.72 * s.size[1] / cell);
  const legs = [];
  for (const side of [1, -1]) {
    const grid = Array.from({ length: layers }, () => new Uint8Array(nx * nz));
    for (let i = 0; i < g.n; i++) {
      const x = side * b.x[i], r = Math.floor(b.y[i] / cell);
      if (x < 0.3 * cell || r >= layers || r < 0) continue;
      grid[r][Math.min(nx - 1, Math.floor(x / cell)) + nx * (1 + Math.round((b.z[i] - b.zMin) / cell))] = 1;
    }
    const fill = (layer, seeds) => {
      const out = [], seen = new Uint8Array(nx * nz);
      for (const q of seeds) if (layer[q] && !seen[q]) { seen[q] = 1; out.push(q); }
      for (let h = 0; h < out.length; h++) {
        const x = out[h] % nx, z = (out[h] / nx) | 0;
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          const X = x + dx, Z = z + dz, q = X + nx * Z;
          if (X >= 0 && Z >= 0 && X < nx && Z < nz && layer[q] && !seen[q]) { seen[q] = 1; out.push(q); }
        }
      }
      return out;
    };
    const measure = (cells, r) => {
      let sx = 0, sz = 0, x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
      for (const q of cells) { const x = q % nx, z = (q / nx) | 0; sx += x; sz += z; if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z; }
      const Z = v => b.zMin + (v - 1) * cell;
      return { y: (r + 0.5) * cell, x: (sx / cells.length + 0.5) * cell, z: Z(sz / cells.length), area: cells.length,
        inner: x0, outer: (x1 + 1) * cell, z0: Z(z0), z1: Z(z1), cells };
    };
    const base = Math.max(2, Math.round((0.02 * s.size[1] + lift) / cell));
    const contact = new Uint8Array(nx * nz);
    for (let r = 0; r <= base && r < layers; r++) for (let q = 0; q < contact.length; q++) contact[q] |= grid[r][q];
    const claimed = new Uint8Array(nx * nz);
    let clusters = [];
    for (let q = 0; q < contact.length; q++) {
      if (!contact[q] || claimed[q]) continue;
      const cells = fill(contact, [q]);
      cells.forEach(c => { claimed[c] = 1; });
      clusters.push(measure(cells, 0));
    }
    // Toes and hooves of one foot.
    for (let merged = true; merged;) {
      merged = false;
      for (let i = 0; i < clusters.length && !merged; i++) for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i], c = clusters[j];
        const gap = Math.max(0, Math.max(a.z0, c.z0) - Math.min(a.z1, c.z1));
        if (gap > 0.05 * scale || Math.abs(a.x - c.x) > 0.12 * scale) continue;
        clusters[i] = measure([...a.cells, ...c.cells], 0); clusters.splice(j, 1); merged = true; break;
      }
    }
    for (const foot of clusters) {
      const slices = [];
      let previous = foot.cells, narrow = Infinity, recent = [];
      for (let r = 0; r < layers; r++) {
        const seeds = [];
        for (const q of previous) for (const o of [0, 1, -1, nx, -nx]) if (q + o >= 0 && q + o < grid[r].length) seeds.push(q + o);
        const cells = fill(grid[r], seeds);
        if (!cells.length) { if (slices.length > 1 || r > base + 2) break; continue; }
        const m = measure(cells, r);
        if (slices.length > 2) narrow = Math.min(narrow, m.area);
        // A thigh widens gradually; the belly arrives all at once.
        const usual = medianOf(recent);
        const bulk = m.area > 1.7 * usual + Math.max(8, (0.07 * scale / cell) ** 2) || (m.inner === 0 && m.area > 1.25 * usual + 4 && m.area > 1.9 * narrow) || m.z1 - m.z0 > 0.3 * (b.zMax - b.zMin);
        if (slices.length > 3 && bulk) break;
        recent = [...recent.slice(-3), m.area];
        slices.push(m);
        previous = cells;
      }
      // A thigh on the outside of the trunk rounds off at its top: the hip is
      // inside that curve, not above it.
      const upper = Math.max(...slices.filter(q => q.y > 0.45 * slices[slices.length - 1].y).map(q => q.area));
      while (slices.length > 6 && slices[slices.length - 1].area < 0.8 * upper) slices.pop();
      if (slices.length < 3 || (foot.area < 2 && slices[slices.length - 1].y < 0.12 * s.size[1])) continue;
      legs.push({ side, foot, slices, top: slices[slices.length - 1].y, z: foot.z, centred: foot.x < 0.05 * scale && (foot.inner === 0 || (foot.inner === 1 && foot.z1 - foot.z0 > 0.15 * scale)) });
    }
  }
  return legs;
}

const sliceAt = (leg, y) => {
  const { slices } = leg;
  if (y <= slices[0].y) return slices[0];
  for (let i = 1; i < slices.length; i++) if (y <= slices[i].y) {
    const a = slices[i - 1], c = slices[i], t = (y - a.y) / (c.y - a.y || 1);
    return { y, x: lerp(a.x, c.x, t), z: lerp(a.z, c.z, t), z0: lerp(a.z0, c.z0, t), z1: lerp(a.z1, c.z1, t) };
  }
  return slices[slices.length - 1];
};

// Just below the junction: the last slices already contain some belly.
const legRoot = leg => leg.slices[Math.max(0, leg.slices.length - 3)];

function pairLegs(legs) {
  const left = legs.filter(l => l.side > 0).sort((a, b) => b.z - a.z), right = legs.filter(l => l.side < 0).sort((a, b) => b.z - a.z);
  if (left.length === right.length) return left.map((l, i) => [l, right[i]]);
  const out = [], used = new Set();
  const [few, many] = left.length < right.length ? [left, right] : [right, left];
  for (const a of few) {
    const m = many.filter(c => !used.has(c)).sort((p, q) => Math.abs(p.z - a.z) - Math.abs(q.z - a.z))[0];
    if (m) { used.add(m); out.push(a.side > 0 ? [a, m] : [m, a]); }
  }
  return out;
}

// ── Head end ─────────────────────────────────────────────────────────────────
// Each cue votes with a sign (+ = the head points to +Z) and a weight.
export function headVotes(s, plan, legs, ends, named = 0) {
  const { cell, scale } = s, votes = {};
  const b = ends.body, n = s.g.n;
  const vote = (name, value, weight) => { if (Number.isFinite(value)) votes[name] = clamp(value, -1, 1) * weight; };
  if (legs.length) {
    // Toes stick out in front of the shank.
    const toes = legs.map(l => {
      const height = l.slices.length > 6 ? l.top : 0;
      const shank = sliceAt(l, 0.32 * height), base = l.slices.slice(0, Math.max(2, Math.round(0.03 * s.size[1] / cell)));
      const z0 = Math.min(...base.map(q => q.z0)), z1 = Math.max(...base.map(q => q.z1));
      return height ? ((z1 - shank.z) - (shank.z - z0)) / (0.06 * scale) : NaN;
    }).filter(Number.isFinite);
    if (toes.length) vote('toes', medianOf(toes), plan === 'bird' ? 1.2 : 1.6);
    else {
      // Sprawled legs: the foot turns forwards from the ankle.
      const feet = s.pairs.filter(p => p.ground).flatMap(p => [p.plus, p.minus]).map(l => {
        const mid = l.points.slice(Math.floor(l.points.length * 0.35), Math.max(1, Math.ceil(l.points.length * 0.7)));
        return (l.tipPos[2] - mid.reduce((a, q) => a + q[2], 0) / (mid.length || 1)) / (0.06 * scale);
      });
      if (feet.length) vote('toes', medianOf(feet), plan === 'multiped' ? 0.3 : 1.2);
    }
    // Hocks and elbows: the shaft bows backwards at a third of its height.
    if (plan === 'quadruped' || plan === 'bird') {
      const bow = legs.filter(l => l.slices.length > 8).map(l => {
        const lo = sliceAt(l, 0.1 * l.top), hi = sliceAt(l, 0.95 * l.top), mid = sliceAt(l, 0.55 * l.top);
        return -(mid.z - (lo.z + hi.z) / 2) / (0.04 * scale);
      });
      if (bow.length) vote('hocks', bow.reduce((a, v) => a + v, 0) / bow.length, 0.6);
    }
  }
  const [zl, zh] = legs.length ? [Math.min(...legs.map(l => l.z)), Math.max(...legs.map(l => l.z))] : [lerp(b.zMin, b.zMax, 0.4), lerp(b.zMin, b.zMax, 0.6)];
  let front = 0, back = 0, frontTop = 0, backTop = 0;
  const margin = 0.03 * scale;
  for (let i = 0; i < n; i++) {
    if (plan === 'multiped' && Math.abs(b.x[i]) > 0.08 * scale) continue; // body only, not claws
    if (b.z[i] > zh + margin) { front++; if (b.y[i] > frontTop) frontTop = b.y[i]; }
    if (b.z[i] < zl - margin) { back++; if (b.y[i] > backTop) backTop = b.y[i]; }
  }
  const tipDepth = side => { let d = 0, z = side > 0 ? b.zMax : b.zMin, reach = 0.1 * (b.zMax - b.zMin); for (let i = 0; i < n; i++) if (Math.abs(b.z[i] - z) < reach && s.g.depth[i] > d) d = s.g.depth[i]; return d / 3 * cell; };
  if (plan === 'quadruped' || plan === 'bird') {
    vote('height', (frontTop - backTop) / (0.25 * scale), plan === 'bird' ? 1.6 : 1);
    vote('volume', Math.log((front + 20) / (back + 20)), 0.5);
    vote('blunt', (tipDepth(1) - tipDepth(-1)) / (0.25 * s.deepest), 0.4);
  } else if (plan === 'multiped') {
    // What is thicker than a leg: the trunk, and the claws of a crab. Legs grow
    // from the front half of a long body, its heavy abdomen trails behind them;
    // thick masses off to the sides are pincers and reach out in front.
    const walking = multipedLegs(s, b), centre = walking.reduce((a, l) => a + l.z / walking.length, 0), thick = 1.25 * medianOf(walking.map(l => l.radius)) / cell * 3;
    let x1 = 0, z0 = 1e9, z1 = -1e9;
    const trunk = { n: 0, z: 0 }, sides = { n: 0, z: 0 };
    // Pincers stand apart from the trunk; a fat abdomen does not.
    const bins = new Map(), slot = i => Math.round(b.z[i] / cell), rank = i => Math.floor(Math.abs(b.x[i]) / cell);
    for (let i = 0; i < n; i++) if (s.g.depth[i] >= thick) { if (!bins.has(slot(i))) bins.set(slot(i), new Set()); bins.get(slot(i)).add(rank(i)); }
    const edge = new Map([...bins].map(([z, ranks]) => { let x = 0; while (ranks.has(x) || ranks.has(x + 1)) x++; return [z, x]; }));
    for (let i = 0; i < n; i++) {
      if (s.g.depth[i] < thick) continue;
      const x = Math.abs(b.x[i]), z = b.z[i];
      if (Math.abs(z - centre) < 0.06 * scale) x1 = Math.max(x1, x);
      if (x < 0.08 * scale) { trunk.n++; trunk.z += z; z0 = Math.min(z0, z); z1 = Math.max(z1, z); } else if (x > 0.2 * scale && rank(i) > edge.get(slot(i))) { sides.n++; sides.z += z; }
    }
    if (trunk.n) vote('trailing', (centre - trunk.z / trunk.n) / (0.06 * scale), 1.4 * clamp((z1 - z0) / Math.max(2 * x1, cell) - 0.9, 0, 1));
    if (sides.n > 0.04 * trunk.n) vote('pincers', (sides.z / sides.n - centre) / (0.1 * scale), 1.4);
    // Raised limbs, antennae and claws, reach out in front too.
    const raised = s.pairs.filter(p => !p.ground && p.length > 0.15 * scale && p.tipY - s.min[1] > 0.25 * s.size[1]).map(p => p.tipZ - centre);
    if (raised.length) vote('raised', medianOf(raised) / (0.15 * scale), 0.9);
  } else {
    // Limbless bodies taper towards the tail.
    let mean = 0; for (let i = 0; i < n; i++) mean += b.z[i];
    vote('taper', (mean / n - (b.zMin + b.zMax) / 2) / (0.06 * (b.zMax - b.zMin)), 1);
    vote('blunt', (tipDepth(1) - tipDepth(-1)) / (0.25 * s.deepest), 1);
    if (plan === 'fish') vote('fin', -tailFin(s, b), 3);
  }
  // Ears, horns, antennae: small raised pairs at one end. A fan of tail
  // feathers looks like many of them, so they count once.
  let ears = 0;
  for (const p of s.pairs) {
    if (p.ground || p.length > 0.35 * scale) continue;
    const z = p.z, middle = (zl + zh) / 2, span = Math.max(zh - zl, 0.2 * scale) / 2;
    const high = (p.y - s.min[1]) > 0.45 * s.size[1];
    if (Math.abs(z - middle) > 0.75 * span && (high || plan === 'multiped')) ears += Math.sign(z - middle);
  }
  if (ears) vote('ears', Math.sign(ears), Math.abs(ears) > 1 ? 0.7 : 1.1);
  if (named) vote('names', named, 4); // the artist said so
  const score = Object.values(votes).reduce((a, v) => a + v, 0);
  const total = Object.values(votes).reduce((a, v) => a + Math.abs(v), 0);
  return { forward: score < -0.2 ? -1 : 1, score, certainty: total > 0 ? Math.abs(score) / Math.max(total, 1) : 0, votes };
}

// Legs seen by the limb graph, in the form standingLegs() gives them: for feet
// that touch each other across the plane, or legs too thin for the slices.
function graphLegs(s, b, pairs) {
  return pairs.map(p => [p.plus, p.minus].map(limb => {
    const slices = [], side = limb.side || (limb === p.plus ? 1 : -1);
    for (const i of [...limb.path].reverse()) {
      const n = s.reeb.nodes[i], q = b.to(n.p), lo = b.to(n.lo), hi = b.to(n.hi);
      if (slices.length && q[1] < slices.at(-1).y + 0.5 * s.cell) continue;
      slices.push({ y: q[1], x: Math.abs(q[0]), z: q[2], z0: Math.min(lo[2], hi[2]), z1: Math.max(lo[2], hi[2]), area: 4, inner: 2, outer: Math.abs(q[0]) + n.radius });
    }
    while (slices.length < 3) slices.push({ ...slices.at(-1), y: slices.at(-1).y + s.cell });
    const tip = b.to(limb.tipPos), foot = { ...slices[0], y: tip[1], x: Math.abs(tip[0]), z: tip[2] };
    return { side, foot, slices, top: slices.at(-1).y, z: foot.z, centred: false };
  }));
}

// One column that stands for a left and a right leg grown together.
function sharedLeg(s, b, limb) {
  const path = (limb.path || limb.chain).map(i => s.reeb.nodes[i]).reverse(), slices = [];
  for (const n of path) {
    const q = b.to(n.p);
    if (slices.length && q[1] < slices.at(-1).y + 0.5 * s.cell) continue;
    const x = Math.max((n.hi[0] - n.lo[0]) / 4, s.cell);
    slices.push({ y: q[1], x, z: q[2], z0: n.lo[2], z1: n.hi[2], area: 4, inner: 2, outer: 2 * x });
  }
  while (slices.length < 3) slices.push({ ...slices.at(-1), y: slices.at(-1).y + s.cell });
  const foot = { ...slices[0], y: limb.tipPos[1] - s.min[1], z: limb.tipPos[2] };
  return [1, -1].map(side => ({ side, foot, slices, top: slices.at(-1).y, z: foot.z, centred: false }));
}

// ── Body plan ────────────────────────────────────────────────────────────────
export function classifyBody(s) {
  const [sx, sy, sz] = s.size, scale = s.scale;
  const body = localBody(s, false);
  const all = standingLegs(s, body);
  const legs = all.filter(l => !l.centred);
  let standing = pairLegs(legs).filter(([a, c]) => Math.abs(a.z - c.z) < 0.3 * Math.max(sz, 0.3 * scale) && Math.min(a.top, c.top) > 0.055 * sy);
  const ground = s.pairs.filter(p => p.ground && p.length > 0.1 * scale);
  // A belly or a tail on the ground is no leg: the limbs say where the feet are.
  if (ground.length > 1 && standing.length > ground.length) {
    const real = standing.filter(([a, c]) => ground.some(p => Math.abs(p.tipZ - (a.z + c.z) / 2) < 0.09 * scale));
    if (real.length > 1) standing = real;
  }
  const raised = s.pairs.filter(p => !p.anyGround);
  const reach = Math.max(sx, sz);
  const upright = sz < 0.62 * sy;
  // Ground contacts spread along the body, not two feet side by side.
  const zs = [...standing.map(([a, c]) => (a.z + c.z) / 2)];
  const spread = zs.length > 1 ? Math.max(...zs) - Math.min(...zs) : 0;
  // Fins and the like touch the ground sideways; legs come down on it.
  const steepPair = p => Math.abs(p.y - p.tipY) > 0.6 * p.length;
  const sideways = l => Math.abs(l.tipPos[0] - l.rootPos[0]) > Math.max(1.2 * Math.abs(l.tipPos[1] - l.rootPos[1]), 0.4 * l.length);
  const flat = z => s.pairs.some(p => Math.abs(p.tipZ - z) < 0.1 * reach && p.length > 0.08 * scale && sideways(p.plus) && sideways(p.minus));
  if (ground.length < 2) standing = standing.filter(([a, c]) => !flat((a.z + c.z) / 2));
  const small = s.pairs.filter(p => p.ground && p.length > 0.05 * scale && p.cost < 0.12);
  const result = (plan, certainty, reason) => {
    const need = plan === 'quadruped' ? 2 : plan === 'bird' ? 1 : 0, graph = ground.length >= need ? ground : small;
    return { plan, certainty, reason, legs: standing.length < need && graph.length === need ? graphLegs(s, body, graph) : standing, body,
      made: reason === 'four supports and no head' || reason === 'a compact block' }; // furniture and boxes stand as they were made
  };
  const axisBeyond = beyondLegs(s, body, standing);
  // Belly fins point down like little legs; the tail fin says what they are.
  if (tailFin(s, body)) return { ...result('fish', 0.9, 'a body with a tail fin'), swims: true };
  if (upright) {
    // A tall neck on four long legs: people have arms, and one pair of feet.
    const tall = lengths => Math.min(...lengths) > 0.1 * sy && Math.max(...lengths) > 0.2 * sy;
    const four = standing.length === 2 && spread > 0.16 * sy && tall(standing.map(([a, c]) => Math.min(a.top, c.top)));
    const steep = ground.length === 2 && Math.abs(ground[0].tipZ - ground[1].tipZ) > 0.16 * sy && ground.every(steepPair) && tall(ground.map(p => p.length));
    const chair = beyondLegs(s, body, four ? standing : graphLegs(s, body, ground)).both < 0.05;
    if ((four || steep) && !chair && ((four && steep) || !raised.some(p => p.length > 0.2 * sy))) return result('quadruped', four && steep ? 0.85 : 0.7, 'four legs');
    const slab = sz < 0.09 * sy || (sx < 0.16 * sy && !raised.length);
    const rod = Math.max(sx, sz) < 0.4 * sy && s.g.n * s.cell ** 3 < 0.16 * sx * sy * sz && !raised.some(p => p.length > 0.2 * sy);
    if ((slab || rod) && !ground.length) return result('object', 0.7, 'a flat or rod-like shape');
    if (standing.length >= 2 && spread > 0.45 * sz && spread > 0.22 * sy && ground.length >= 2 && axisBeyond.both < 0.02) return result('object', 0.6, 'four supports and no head');
    const person = result('humanoid', ground.length === 1 && raised.length ? 0.95 : 0.6, 'an upright body');
    // Arms and two long legs under them, not the wings and tail of a plane.
    // Legs are alike too; a wing and a tail that happen to point down are not.
    person.walks = person.certainty > 0.9 && steepPair(ground[0]) && ground[0].length > 0.22 * sy && ground[0].cost < 0.2;
    return person;
  }
  // Crates, barrels, vehicles: a body fills its box only when it is a plain tube.
  const extents = s.size.slice().sort((p, q) => p - q);
  if (s.g.n * s.cell ** 3 > 0.6 * sx * sy * sz && extents[2] < 3.5 * extents[1]) return result('object', 0.8, 'a compact block');
  // One long tube with an end on each side of the plane: a snake in curves, not two legs.
  const tips = [...s.ends, ...s.singles, ...s.pairs.flatMap(p => [p.plus, p.minus])];
  if (tips.length <= 2 && sy < 0.4 * reach && tips.reduce((sum, l) => sum + s.reeb.nodes[l.tip].d1, 0) / 3 * s.cell > 13 * s.deepest) return result('serpent', 0.85, 'a long limbless body');
  // Furniture: the same from both ends, or nothing but its top above the legs.
  const supports = () => { const same = frontBackSymmetry(s); return same > 0.93 || (same > 0.77 && Math.max(axisBeyond.front, axisBeyond.back) < 0.08 * scale); };
  if (ground.length >= 3) return result('multiped', 0.9, `${2 * ground.length} legs`);
  if ((standing.length === 2 && spread > 0.2 * reach) || (ground.length === 2 && Math.abs(ground[0].z - ground[1].z) > 0.15 * reach)) {
    if (supports()) return result('object', 0.7, 'four supports and no head');
    return result('quadruped', standing.length === 2 && ground.length === 2 ? 0.95 : 0.75, 'four legs');
  }
  const wings = raised.filter(p => p.length > 0.42 * scale);
  // A sitting or lying animal: two paws plus the rump on the ground.
  const seat = all.filter(l => l.centred || l.foot.inner === 0).filter(l => l.foot.z1 - l.foot.z0 > 0.12 * reach || l.foot.outer > 0.1 * scale);
  if (standing.length === 1 && seat.length && Math.abs(seat[0].z - standing[0][0].z) > 0.12 * reach) return result('quadruped', 0.55, 'two paws and a seated rump');
  // Low and sprawling on four little feet: a lizard, not a snake.
  // Stubby legs under a stout body count too.
  const apart = small.length === 2 ? Math.abs(small[0].tipZ - small[1].tipZ) : 0;
  if ((apart > 0.12 * reach && sy < 0.4 * reach) || (apart > 0.25 * reach && !small.some(p => sideways(p.plus) || sideways(p.minus)))) return result('quadruped', 0.65, 'four short legs');
  // Pieces far apart from each other are no living body.
  if (s.g.droppedRatio > 0.12) return result('object', 0.6, 'separate parts');
  // Feet that touch across the plane are seen as one: two such supports far
  // from each other are still a front and a hind pair.
  const lone = [...s.singles, ...s.ends].filter(l => l.tipPos[1] - s.min[1] < s.groundTol && l.rootPos[1] - l.tipPos[1] > 0.6 * l.length && l.length > 0.05 * scale);
  const planted = ground.length ? ground : small;
  const feet = [...planted.filter(steepPair).map(p => p.tipZ), ...(planted.length ? [] : standing.map(([a, c]) => (a.z + c.z) / 2)), ...lone.map(l => l.tipPos[2])];
  const carried = (shared, certainty, reason) => {
    const found = result('quadruped', certainty, reason);
    if (found.legs.length >= 2) return found;
    found.legs = [...(standing.length ? standing : graphLegs(s, body, planted))];
    for (const l of shared) if (!found.legs.some(([a, c]) => Math.abs((a.z + c.z) / 2 - l.tipPos[2]) < 0.15 * reach)) found.legs.push(sharedLeg(s, body, l));
    return found;
  };
  const stubs = lone.every(l => l.length < 0.1 * scale) && planted.every(p => p.length < 0.1 * scale);
  if (lone.length && Math.max(...feet) - Math.min(...feet) > 0.22 * reach && (!stubs || lone.length + planted.length === 2) && !supports()) {
    return carried(lone, 0.7, 'four legs');
  }
  // Stumps with daylight between them, however short.
  const stumps = [...planted.map(p => p.tipZ), ...[...s.singles, ...s.ends].filter(l => l.tipPos[1] - s.min[1] < 0.14 * sy).map(l => l.tipPos[2])].sort((p, q) => p - q);
  if (ground.length < 2 && stumps.length > 1 && stumps.length < 5 && stumps.at(-1) - stumps[0] > 0.22 * reach && !flat(stumps[0]) && !flat(stumps.at(-1))) {
    const low = z => { let y = Infinity; for (let i = 0; i < s.g.n; i++) if (Math.abs(body.z[i] - z) < 1.5 * s.cell) y = Math.min(y, body.y[i]); return y; };
    const a = stumps[0], c = stumps.at(-1);
    const between = Math.min(...[0.35, 0.5, 0.65].map(t => low(lerp(a, c, t))));
    if (between > 0.07 * sy && between > Math.max(low(a), low(c)) + 2 * s.cell && !supports()) return carried([...s.singles, ...s.ends].filter(l => l.tipPos[1] - s.min[1] < 0.14 * sy), 0.65, 'four short legs');
  }
  // Two legs carry the body: steep, and under its centre of mass. Fins and the
  // halves of a tail are neither.
  let mass = 0;
  for (let i = 0; i < s.g.n; i++) mass += body.z[i] / s.g.n;
  const under = z => Math.abs(z - mass) < 0.27 * sz;
  const steep = ground.some(p => under(p.z) && steepPair(p));
  const at = standing.length === 1 ? (standing[0][0].z + standing[0][1].z) / 2 : NaN;
  const pair = under(at) && standing[0].some(l => l.foot.inner > 1);
  if ((steep || pair) && ground.length < 2) return supports() ? result('object', 0.6, 'supports and no head') : result('bird', 0.85, 'two legs under a horizontal body');
  // Legs far from the middle of a body with a big breast or tail still stand.
  if (wings.length && sx > 0.8 * sz && ground.length === 1 && !sideways(ground[0].plus) && !sideways(ground[0].minus) && ground[0].length > 0.15 * scale) return result('bird', 0.8, 'two legs and spread wings');
  if (wings.length && sx > 0.8 * sz) return result('bird', 0.7, 'spread wings and no standing legs');
  if (standing.length > 2) return result('multiped', 0.55, `${2 * standing.length} ground contacts`);
  // Limbless: measure the trunk.
  const profile = sideProfile(s, body);
  const heights = [], widths = [];
  for (let t = 0.2; t <= 0.8; t += 0.05) {
    const z = lerp(body.zMin, body.zMax, t), top = profile.top(z), bottom = profile.bottom(z);
    heights.push(top - bottom); widths.push(2 * profile.halfWidth(z, bottom, top));
  }
  const h = medianOf(heights), w = medianOf(widths), slender = sz / Math.max(h, 2 * s.deepest, 1e-6);
  const longest = axisLength(s) / Math.max(2 * s.deepest, 1e-6);
  if (sz > 1.4 * sx && slender > 1.8 && slender < 9 && (raised.length ? h > 0.7 * w : h > 1.25 * w)) return result('fish', 0.75, 'a tapered body with fins');
  if (longest > 6.5 && (sz > 1.5 * sy || sx > 1.5 * sy)) return result('serpent', 0.85, 'a long limbless body');
  return result('object', 0.5, 'no limbs');
}

// Furniture looks the same from both ends; animals never do.
// Within a cell: a table may stand a degree or two askew on the grid.
export function frontBackSymmetry({ g }) {
  let lo = 1e9, hi = -1e9, best = 0;
  for (let i = 0; i < g.n; i++) { if (g.iz[i] < lo) lo = g.iz[i]; if (g.iz[i] > hi) hi = g.iz[i]; }
  const row = g.nx, slice = g.nx * g.ny, near = [0, 1, -1, row, -row, slice, -slice];
  for (let shift = -1; shift <= 1; shift++) {
    let hits = 0, n = 0;
    for (let i = 0; i < g.n; i += 3, n++) {
      const at = g.ix[i] + row * g.iy[i] + slice * (lo + hi + shift - g.iz[i]);
      if (near.some(o => g.id[at + o] >= 0)) hits++;
    }
    best = Math.max(best, hits / n);
  }
  return best;
}

function beyondLegs(s, b, pairs) {
  if (!pairs.length) return { front: 0, back: 0, both: 0 };
  const zs = pairs.flat().map(l => l.z), lo = Math.min(...zs), hi = Math.max(...zs);
  const pad = 0.06 * s.scale;
  const front = Math.max(0, b.zMax - hi - pad), back = Math.max(0, lo - pad - b.zMin);
  return { front, back, both: (front + back) / s.scale };
}

// Longest chain through the centre of the body.
function axisLength(s) {
  const tops = s.reeb.nodes[0] ? s.ends.map(e => s.reeb.nodes[e.tip].d1).concat(s.singles.map(l => s.reeb.nodes[l.tip].d1)).sort((a, b) => b - a) : [];
  return ((tops[0] || 0) + (tops[1] || 0)) / 3 * s.cell;
}

// ── Polylines ────────────────────────────────────────────────────────────────
function arcLengths(points) {
  const out = [0];
  for (let i = 1; i < points.length; i++) out.push(out[i - 1] + dist3(points[i - 1], points[i]));
  return out;
}
function pointAt(points, arc, s) {
  if (s <= 0) return points[0].slice();
  for (let i = 1; i < points.length; i++) if (s <= arc[i]) return lerp3(points[i - 1], points[i], (s - arc[i - 1]) / (arc[i] - arc[i - 1] || 1));
  return points[points.length - 1].slice();
}
function smoothPath(points, passes = 2) {
  let out = points.map(p => p.slice());
  for (let k = 0; k < passes; k++) out = out.map((p, i) => (i === 0 || i === out.length - 1 ? p
    : p.map((v, a) => 0.25 * out[i - 1][a] + 0.5 * v + 0.25 * out[i + 1][a])));
  return out;
}
/** Index of the point farthest from the chord between two path ends. */
function bendIndex(points, from, to) {
  let best = -1, bd = 0;
  for (let i = from + 1; i < to; i++) {
    const d = segmentDistance(points[i], points[from], points[to]);
    if (d > bd) { bd = d; best = i; }
  }
  return { index: best, distance: bd };
}
const evenly = (points, count, { from = 0, to = 1 } = {}) => {
  const arc = arcLengths(points), total = arc[arc.length - 1];
  return Array.from({ length: count }, (_, i) => pointAt(points, arc, total * lerp(from, to, count === 1 ? 0 : i / (count - 1))));
};

// ── Shared parts ─────────────────────────────────────────────────────────────
// Wave-front node chain from `node` back to the body centre, as local points.
function chainBack(s, b, node) {
  const out = [];
  for (let c = s.reeb.nodes[node]; c; c = s.reeb.nodes[c.parent]) out.push({ p: b.to(c.p), node: c });
  return out;
}

/** Head, neck and ears from the chest forwards. */
function placeHead(s, b, profile, joints, { chest, limit, minNeck = 1 }) {
  const { nodes } = s.reeb, scale = s.scale;
  // The foremost node on the mirror plane carries the nose.
  let nose = null;
  for (const c of nodes) {
    if (!c.onAxis) continue;
    const front = b.f > 0 ? c.hi[2] : -c.lo[2];
    if (front < limit) continue;
    if (!nose || front > nose.front + 1e-9 || (front > nose.front - 1e-9 && c.reach > nose.c.reach)) nose = { c, front };
  }
  const base = [0, lerp(profile.bottom(limit), profile.top(limit), 0.68), limit];
  let path = [base], noseTip = null;
  if (nose) {
    noseTip = [0, b.to(nose.c.p)[1], nose.front];
    const back = chainBack(s, b, nose.c.id).filter(({ p, node }) => p[2] > limit + 0.01 * scale && node.onAxis).map(({ p }) => [0, p[1], p[2]]);
    path = [base, ...back.reverse(), noseTip];
  } else path.push([0, profile.top(b.zMax - s.cell * 2) * 0.5 + profile.bottom(b.zMax - s.cell * 2) * 0.5, b.zMax]);
  path = smoothPath(path, 2);
  const arc = arcLengths(path), total = arc[arc.length - 1];
  const thickness = profile.height(chest[2]);
  // The skull starts where the neck bends into the muzzle; ears sit on it.
  // Only a crest counts (neck up, then muzzle forward), not a sagging throat.
  const last = path[path.length - 1];
  let crest = 0, ridge = 0;
  path.forEach((q, i) => {
    const t = clamp((q[2] - base[2]) / Math.max(last[2] - base[2], 1e-6), 0, 1);
    const above = (q[1] - lerp(base[1], last[1], t)) * (last[2] - base[2]) / Math.max(dist3(base, last), 1e-6);
    if (above > ridge) { ridge = above; crest = i; }
  });
  const prior = total - Math.min(0.53 * total, 1.6 * thickness);
  let at = lerp(prior, clamp(arc[crest], 0.25 * total, 0.86 * total), clamp(ridge / (0.12 * total), 0, 1));
  const earPairs = s.pairs.filter(p => !p.ground && p.length < 0.3 * scale).map(p => ({ p, l: b.f > 0 ? p.plus : p.minus, r: b.f > 0 ? p.minus : p.plus, root: b.to(p.plus.rootPos) }))
    .filter(e => e.root[2] > limit + 0.1 * (b.zMax - limit) && e.root[1] > profile.bottom(e.root[2]) + 0.4 * profile.height(e.root[2]))
    .sort((a, c) => c.p.length - a.p.length);
  if (earPairs.length) {
    let near = 0, d = Infinity;
    path.forEach((q, i) => { const e = Math.hypot(q[1] - earPairs[0].root[1], q[2] - earPairs[0].root[2]); if (e < d) { d = e; near = i; } });
    at = clamp(0.5 * at + 0.5 * (arc[near] - 0.04 * total), 0.25 * total, 0.86 * total);
  }
  at = clamp(at, Math.min(0.3 * total, 0.05 * scale), total - 0.03 * scale);
  joints.Neck = path[0];
  joints.Head = pointAt(path, arc, at);
  const extra = clamp(Math.round(at / (0.17 * scale)) - 1, minNeck - 1, 4);
  for (let i = 1; i <= extra; i++) joints[`Neck${i}`] = pointAt(path, arc, at * i / (extra + 1));
  for (const e of earPairs.slice(0, 1)) {
    // Branching or very long pairs are antlers and horns: rigid, no joints.
    const slim = medianOf([e.l, e.r].flatMap(l => l.path.map(i => nodes[i].count))) / 2 * s.cell ** 2 < 0.02 * e.p.length ** 2;
    if (e.p.plus.subTips.length || e.p.minus.subTips.length || e.p.length > 0.24 * scale || (slim && e.p.length > 0.1 * scale)) continue;
    for (const [side, limb] of [['Left', e.l], ['Right', e.r]]) {
      const pts = [...limb.points.map(b.to), b.to(limb.tipPos)];
      const ear = evenly(pts, 3);
      if (dist3(ear[0], ear[2]) < 0.03 * scale) continue;
      joints[`${side}Ear1`] = ear[0]; joints[`${side}Ear2`] = ear[1];
    }
  }
  return { path, noseTip, total };
}

/** Tail along its own centreline; nothing when the animal has none. */
function placeTail(s, b, profile, joints, { rump, hips, hipZ = rump, max = 8, legNodes, spacing = 0.12 }) {
  const { nodes } = s.reeb, scale = s.scale;
  const inLeg = c => legNodes.has(c.id);
  const trunk = profile.height(hips[2]) / 2;
  const ends = new Set(s.ends.map(e => e.tip));
  let tip = null;
  for (const c of nodes) {
    if (inLeg(c)) continue;
    const p = b.to(c.p);
    // Behind the rump, or hanging straight down close to it.
    const hanging = (c.onAxis || ends.has(c.id)) && p[2] < hipZ - 0.02 * scale && ((p[1] < profile.bottom(hipZ) + 0.2 * trunk && c.radius < 0.45 * trunk) || (ends.has(c.id) && p[1] < hips[1] && c.radius < 0.3 * trunk));
    if ((p[2] > rump - 0.01 * scale && !hanging) || (!c.onAxis && Math.abs(p[0]) > 0.3 * scale)) continue;
    if (!tip || c.d1 > tip.d1) tip = c;
  }
  if (!tip) return 0;
  let chain = chainBack(s, b, tip.id);
  // The tail starts where the body becomes thin.
  const slim = 1.4 * medianOf(chain.slice(0, Math.max(3, Math.ceil(chain.findIndex(({ p }) => p[2] > hipZ) * 0.6))).map(({ node }) => node.radius));
  const cut = chain.findIndex(({ p, node }) => p[2] > hipZ || node.radius > Math.min(0.72 * trunk, slim));
  if (cut >= 0) chain = chain.slice(0, cut);
  const f = b.f;
  const end = b.to(s.world(s.g.ix[tip.tip], s.g.iy[tip.tip], s.g.iz[tip.tip]));
  const pts = [...chain.map(({ p }) => p).reverse(), end];
  if (!chain.length) return 0;
  const startZ = Math.max(rump, hipZ - 0.07 * scale), gap = startZ - pts[0][2];
  const start = [0, clamp(profile.top(startZ) - 0.35 * trunk, hips[1] - 0.6 * trunk, hips[1]), startZ];
  // A tail that leaves the body far behind the hips runs through it first.
  if (gap > 0.1 * scale) pts.unshift([0, lerp(start[1], pts[0][1], 0.5), startZ - 0.5 * gap]);
  const path = smoothPath([start, ...pts], 1), length = arcLengths(path).at(-1);
  if (length < 0.07 * scale) return 0;
  const count = clamp(Math.round(length / (spacing * scale)) + 1, 2, max);
  evenly(path, count, { to: 1 - 0.8 / count }).forEach((p, i) => { joints[`Tail${i + 1}`] = p; });
  return count;
}

const setSides = (joints, name, l, r) => { joints[`Left${name}`] = l; joints[`Right${name}`] = r; };

/** Hip, knee, hock, paw (or shoulder, elbow, wrist) of one standing leg. */
function legJoints(leg, top, fractions, { bow, forward }) {
  const [topY, topZ] = [top[1], top[2]];
  const sx = leg.side;
  const visible = leg.slices.filter(q => q.y > 0.02 * topY);
  // Ground end, then two bends searched around their anatomical height.
  const line = y => {
    const q = sliceAt(leg, Math.min(y, leg.top));
    if (y <= leg.top) return [sx * q.x, y, q.z];
    // Above the belly line the leg runs inside the body: blend to the socket.
    const t = clamp((y - leg.top) / Math.max(topY - leg.top, 1e-6), 0, 1);
    return [lerp(sx * q.x, top[0], t), y, lerp(q.z, topZ, t)];
  };
  const [fa, fb] = fractions;
  let best = null;
  const window = 0.09;
  for (let da = -window; da <= window + 1e-6; da += 0.03) for (let db = -window * 0.7; db <= window * 0.7 + 1e-6; db += 0.03) {
    const a = line((fa + da) * topY), c = line((fb + db) * topY), end = line(0.06 * topY);
    let err = 0;
    for (const q of visible) {
      if (q.y > 0.95 * leg.top) continue;
      const p = [sx * q.x, q.y, q.z];
      err += Math.min(segmentDistance(p, top, a), segmentDistance(p, a, c), segmentDistance(p, c, end)) ** 2;
    }
    const cost = err / Math.max(visible.length, 1) / (0.012 * topY) ** 2 + (da / 0.06) ** 2 + (db / 0.05) ** 2;
    if (!best || cost < best.cost) best = { cost, a, c };
  }
  const upper = best.a, lower = best.c;
  // Never let a joint land on the straight line between its neighbours the
  // wrong way: knees bend forwards, elbows backwards.
  if (bow) {
    const t = (upper[1] - lower[1]) / Math.max(topY - lower[1], 1e-6), straight = lerp(lower[2], topZ, t);
    const want = straight + bow * 0.05 * topY;
    if ((upper[2] - want) * bow < 0) upper[2] = lerp(upper[2], want, 0.75);
  }
  const foot = leg.slices.slice(0, Math.max(2, Math.ceil(leg.slices.length * 0.08)));
  const z0 = Math.min(...foot.map(q => q.z0)), z1 = Math.max(...foot.map(q => q.z1)), x = medianOf(foot.map(q => q.x)) * sx;
  const pawZ = lerp(z0, z1, 0.42), paw = [x, clamp(0.09 * topY, 0.4 * (foot[0].y || 0), 0.5 * lower[1]), pawZ];
  return { upper, lower, paw, toe: [x, 0, z1] };
}

const mirrorPoint = p => [-p[0], p[1], p[2]];
// A symmetric body gets a symmetric skeleton: noise averages out. A posed one
// keeps each side where it is.
function evenOut(joints, tolerance) {
  for (const name of Object.keys(joints)) {
    if (!name.startsWith('Left')) continue;
    const twin = `Right${name.slice(4)}`;
    if (!joints[twin] || dist3(mirrorPoint(joints[name]), joints[twin]) > tolerance) continue;
    const m = lerp3(joints[name], mirrorPoint(joints[twin]), 0.5);
    joints[name] = m; joints[twin] = mirrorPoint(m);
  }
}

function legNodeSet(s) {
  const set = new Set();
  for (const p of s.pairs) if (p.anyGround) for (const l of [p.plus, p.minus]) { l.path.forEach(i => set.add(i)); l.subTips.forEach(i => set.add(i)); }
  return set;
}

const localLegs = (legs, b) => legs.map(l => {
  if (b.f > 0) return l;
  // Turned body: left and right trade places, Z changes sign.
  const turn = q => ({ ...q, z: -q.z, z0: -q.z1, z1: -q.z0 });
  return { ...l, side: -l.side, z: -l.z, foot: turn(l.foot), slices: l.slices.map(turn) };
});

// Walk backwards from the hind legs until the body ends, narrows to the root of
// a tail (width measured under the back line, clear of the hocks), or a thick
// tail starts to swell again.
function findRump(s, b, profile, from, waist) {
  const girth = z => { const top = profile.top(z); return Math.min(profile.height(z), 2 * profile.halfWidth(z, top - 0.35 * waist, top)); };
  const reference = Math.max(girth(from), girth(from + 0.1 * s.scale));
  let z = from, narrowest = reference, at = from;
  for (; z > b.zMin + s.cell && profile.columns[profile.at(z)]; z -= s.cell) {
    const g = girth(z);
    if (g < 0.5 * reference) break;
    if (g < narrowest) { narrowest = g; at = z; }
    if (narrowest < 0.85 * reference && g > 1.12 * narrowest) return at;
  }
  return z;
}

function placeWings(s, b, joints, { back, front, arms = false }) {
  const wing = s.pairs.filter(p => !p.ground && p.length > (arms ? 0.06 : 0.25) * s.scale).map(p => ({ p, z: b.f * p.z }))
    .filter(w => w.z > back - 0.1 * s.scale && w.z < front + (arms ? 0.12 : 0.25) * s.scale).sort((a, c) => c.p.length - a.p.length)[0];
  if (!wing) return null;
  for (const [side, limb] of [['Left', b.f > 0 ? wing.p.plus : wing.p.minus], ['Right', b.f > 0 ? wing.p.minus : wing.p.plus]]) {
    const visible = [...limb.points.map(b.to), b.to(limb.tipPos)];
    const pts = smoothPath([[visible[0][0] * 0.55, visible[0][1], visible[0][2]], ...visible], 1), arc = arcLengths(pts), total = arc.at(-1);
    const bend = bendIndex(pts, 0, pts.length - 1);
    const elbow = bend.distance > 0.05 * total ? clamp(arc[bend.index] / total, 0.3, 0.6) : 0.42;
    const chainOf = [0, elbow, elbow + (1 - elbow) * 0.52].map(t => pointAt(pts, arc, t * total));
    const root = chainOf[0];
    if (arms) {
      const chest = joints.Spine2;
      joints[`${side}Shoulder`] = [root[0] * 0.5, lerp(root[1], chest[1], 0.5), lerp(root[2], chest[2], 0.5)];
      ['Arm', 'ForeArm', 'Hand'].forEach((n, i) => { joints[side + n] = chainOf[i]; });
    } else chainOf.forEach((q, i) => { joints[`${side}Wing${i + 1}`] = q; });
  }
  return wing;
}

// ── Body plans ───────────────────────────────────────────────────────────────
function placeQuadruped(s, b, legs, notes) {
  const profile = sideProfile(s, b), joints = {}, weak = new Set();
  const pairs = pairLegs(localLegs(legs.flat(), b)).sort((p, q) => q[0].z + q[1].z - p[0].z - p[1].z);
  if (pairs.length < 2) return null;
  const front = pairs[0], hind = pairs[pairs.length - 1];
  const meanZ = pair => (pair[0].z + pair[1].z) / 2;
  const rootZ = pair => (legRoot(pair[0]).z + legRoot(pair[1]).z) / 2;
  const frontZ = lerp(meanZ(front), rootZ(front), 0.75), hindFoot = meanZ(hind);
  // Rump: where the trunk column thins out behind the hind legs.
  const span = Math.max(frontZ - hindFoot, 0.12 * s.scale);
  const waist = medianOf(Array.from({ length: 9 }, (_, i) => profile.height(lerp(hindFoot + 0.15 * span, frontZ - 0.15 * span, i / 8))));
  let rump = findRump(s, b, profile, hindFoot + 0.15 * span, waist);
  // A tail as thick as the body does not carry the haunches away from the
  // legs, unless the animal sits on them.
  const legsAt = Math.min(hindFoot, rootZ(hind)), behind = legsAt - 0.34 * span;
  if (rump < behind && (profile.bottom(behind) > 0.12 * s.size[1] || s.size[1] < 0.4 * s.size[2])) rump = behind;
  rump = Math.min(rump, Math.max(legsAt - 0.12 * span, b.zMin));
  const len = frontZ - rump;
  const hipZ = clamp(lerp(rump + 0.17 * len, rootZ(hind), 0.45), rump + 0.06 * len, frontZ - 0.45 * len);
  const spineY = z => profile.top(z) - 0.27 * Math.min(profile.height(z), 1.35 * waist);
  const cap = z => Math.min(profile.top(z), spineLine(z));
  // Withers and rump columns include the neck and tail; keep the back level.
  const backAt = t => medianOf([-0.06, 0, 0.06].map(d => spineY(lerp(hipZ, frontZ, clamp(t + d, 0, 1)))));
  const midBack = medianOf([0.25, 0.4, 0.55, 0.7].map(backAt));
  function spineLine(z) { return clamp(spineY(z), midBack - 0.25 * waist, midBack + 0.35 * waist); }
  const trunkLen = frontZ - hipZ;
  joints.Hips = [0, spineLine(hipZ + 0.13 * trunkLen), hipZ + 0.13 * trunkLen];
  const chestZ = frontZ - 0.08 * trunkLen;
  const at = t => { const z = lerp(joints.Hips[2], chestZ, t); return [0, spineLine(z), z]; };
  joints.Spine = at(0.27); joints.Spine1 = at(0.6); joints.Spine2 = at(1);
  const limit = Math.min(frontZ + 0.12 * trunkLen, b.zMax - 0.08 * s.scale);
  const head = placeHead(s, b, profile, joints, { chest: joints.Spine2, limit });
  if (dist3(joints.Neck, joints.Spine2) < 0.02 * s.scale) joints.Neck[2] = joints.Spine2[2] + 0.02 * s.scale;
  const flank = medianOf(Array.from({ length: 9 }, (_, i) => { const z = lerp(hindFoot + 0.2 * span, frontZ - 0.2 * span, i / 8), y = profile.bottom(z); return profile.halfWidth(z, y, y + 0.6 * profile.height(z)); }).filter(w => w > 0));
  const belly = medianOf(Array.from({ length: 9 }, (_, i) => profile.bottom(lerp(hindFoot + 0.25 * span, frontZ - 0.25 * span, i / 8))));
  const socket = (pair, z, height) => pair.map(l => {
    // Slim legs that touch each other are no part of the belly above them.
    const under = profile.bottom(z), stands = under > 0.15 * s.size[1] || Math.min(...pair.map(l => l.top)) > 0.12 * s.size[1];
    const low = stands && under < belly - 0.2 * waist ? belly - 0.1 * waist : under;
    const y = low + height * Math.min(profile.top(z) - low, 1.35 * waist);
    let x = Math.min(legRoot(l).x, 0.8 * profile.halfWidth(z, 0.5 * y, y + 0.1 * waist) || Infinity);
    if (x > 1.2 * flank && l.slices[0].x > 1.5 * flank) x = 0.85 * flank; // sprawling legs: the socket is at the body, not at the elbow
    return [l.side * x, Math.max(y, l.top + 0.02 * s.scale), z];
  });
  const hips = socket(hind, hipZ, 0.42), shoulders = socket(front, frontZ + 0.03 * trunkLen, 0.36);
  hind.forEach((l, i) => {
    const side = l.side > 0 ? 'Left' : 'Right', q = legJoints(l, hips[i], [0.64, 0.33], { bow: 1 });
    joints[`${side}UpLeg`] = hips[i]; joints[`${side}Leg`] = q.upper; joints[`${side}Foot`] = q.lower; joints[`${side}ToeBase`] = q.paw;
  });
  front.forEach((l, i) => {
    const side = l.side > 0 ? 'Left' : 'Right', q = legJoints(l, shoulders[i], [0.66, 0.25], { bow: -1 });
    joints[`${side}Shoulder`] = [shoulders[i][0] * 0.75, Math.max(lerp(shoulders[i][1], cap(frontZ), 0.75), shoulders[i][1] + 0.03 * s.scale), shoulders[i][2] - 0.02 * trunkLen];
    joints[`${side}Arm`] = shoulders[i]; joints[`${side}ForeArm`] = q.upper; joints[`${side}Hand`] = q.lower;
  });
  const tail = placeTail(s, b, profile, joints, { rump, hips: joints.Hips, hipZ, legNodes: legNodeSet(s) });
  if (!tail) notes.push('No tail found.');
  const wing = placeWings(s, b, joints, { back: hipZ, front: frontZ });
  if (wing) notes.push('Wings found: rigged as LeftWing/RightWing chains.');
  if (pairs.length > 2) notes.push(`${2 * pairs.length} ground contacts; the outermost two pairs were used as legs.`);
  // How evenly the four legs were found: a leg fused with its neighbour ends early.
  const tops = [...hind, ...front].map(l => l.top);
  return { joints, weak, head, legs: Math.min(...tops) / Math.max(...tops) };
}

function placeBird(s, b, legs, notes) {
  const profile = sideProfile(s, b), joints = {}, weak = new Set();
  const pair = pairLegs(localLegs(legs.flat(), b)).sort((p, q) => Math.min(q[0].top, q[1].top) - Math.min(p[0].top, p[1].top))[0];
  const { scale } = s;
  const wings = s.pairs.filter(p => !p.ground && p.length > 0.25 * scale).sort((a, c) => c.length - a.length)[0];
  // Trunk: thick columns on the mirror plane.
  let peak = 0;
  for (let z = b.zMin; z <= b.zMax; z += s.cell) peak = Math.max(peak, Math.min(profile.height(z), 1e9));
  let thick = [];
  for (let z = b.zMin; z <= b.zMax; z += s.cell) if (profile.height(z) > 0.45 * peak) thick.push(z);
  const legZ = pair ? (legRoot(pair[0]).z + legRoot(pair[1]).z) / 2 : medianOf(thick);
  // A big head carried in front of the breast is as thick, but higher up.
  const flank = lerp(profile.bottom(legZ), profile.top(legZ), 0.8), trunk = thick.filter(z => z <= legZ || profile.bottom(z) < flank);
  if (trunk.length > 2) thick = trunk;
  const rump = Math.min(thick[0], legZ - 0.04 * scale), breast = Math.max(thick.at(-1), legZ + 0.05 * scale);
  // Follow the trunk centreline (it rises towards the neck).
  const centre = z => lerp(profile.bottom(z), profile.top(z), 0.55);
  const hipZ = clamp(legZ - 0.02 * scale, rump, breast);
  joints.Hips = [0, centre(hipZ), hipZ];
  const wingZ = wings ? b.f * wings.z : lerp(hipZ, breast, 0.55);
  const shoulderZ = clamp(wingZ, hipZ + 0.08 * scale, Math.max(breast, hipZ + 0.1 * scale));
  const at = t => { const z = lerp(hipZ, shoulderZ, t); return [0, centre(z), z]; };
  joints.Spine = at(0.33); joints.Spine1 = at(0.66); joints.Spine2 = at(1);
  const limit = Math.min(Math.max(shoulderZ + 0.05 * scale, lerp(shoulderZ, breast, 0.5)), b.zMax - 0.1 * scale);
  const head = placeHead(s, b, profile, joints, { chest: joints.Spine2, limit });
  if (dist3(joints.Neck, joints.Spine2) < 0.02 * scale) joints.Neck[2] = joints.Spine2[2] + 0.02 * scale;
  if (pair) {
    pair.forEach(l => {
      const side = l.side > 0 ? 'Left' : 'Right', inside = t => lerp(profile.bottom(hipZ), profile.top(hipZ), t), y = clamp(l.top + 0.03 * scale, inside(0.35), inside(0.5)); // a thigh along the flank looks like more leg
      const hip = [l.side * Math.min(legRoot(l).x, 0.75 * (profile.halfWidth(hipZ, y - 0.05 * scale, y) || 1)), y, hipZ + 0.01 * scale];
      const q = legJoints(l, hip, [0.66, 0.31], { bow: 1 });
      joints[`${side}UpLeg`] = hip; joints[`${side}Leg`] = q.upper; joints[`${side}Foot`] = q.lower; joints[`${side}ToeBase`] = q.paw;
    });
  } else notes.push('No standing legs found: rigged as a flying body.');
  if (!placeWings(s, b, joints, { back: rump, front: breast, arms: true })) {
    // Folded wings lie on the flanks.
    for (const side of [1, -1]) {
      const n = side > 0 ? 'Left' : 'Right', w = z => 0.86 * profile.halfWidth(z, profile.bottom(z), profile.top(z));
      const at3 = (t, h) => { const z = lerp(shoulderZ, rump, t); return [side * w(z), lerp(profile.bottom(z), profile.top(z), h), z]; };
      const root = at3(0.05, 0.68);
      joints[`${n}Arm`] = root; joints[`${n}ForeArm`] = at3(0.45, 0.62); joints[`${n}Hand`] = at3(0.75, 0.6);
      joints[`${n}Shoulder`] = [root[0] * 0.5, root[1], root[2]];
      for (const k of ARM) weak.add(n + k);
    }
    notes.push('Wings are folded: their joints lie on the flanks.');
  }
  placeTail(s, b, profile, joints, { rump, hips: joints.Hips, hipZ, max: 7, legNodes: legNodeSet(s) });
  return { joints, weak, head, legs: pair ? 1 : 0.5 };
}

// Traced legs, front to back: [{ sides: { Left: points, Right: points }, z }].
// Where a leg touches the abdomen or a claw its trace takes the shortcut
// through it. Legs of one animal are alike, so such a leg takes the shape of
// its neighbours between its own foot and the common centre the legs fan out
// from, as long as the solid really has a leg there.
function multipedLegs(s, b) {
  const { scale, cell, g } = s, flat = (p, q) => Math.hypot(q[0] - p[0], q[2] - p[2]);
  const found = s.pairs.filter(p => p.ground && p.length > 0.1 * scale), typical = medianOf(found.map(p => p.length));
  // A leg whose twin is broken off or hidden still has one.
  const twin = l => ({ ...l, points: l.points.map(q => [2 * s.cx - q[0], q[1], q[2]]), tipPos: [2 * s.cx - l.tipPos[0], l.tipPos[1], l.tipPos[2]], side: -l.side });
  for (const l of s.singles) {
    if (!l.ground || l.length < 0.5 * typical || l.length > 1.5 * typical || found.some(p => Math.abs(p.tipZ - l.tipPos[2]) < 0.06 * scale)) continue;
    found.push({ plus: l.side > 0 ? l : twin(l), minus: l.side > 0 ? twin(l) : l, length: l.length, z: l.rootPos[2], tipZ: l.tipPos[2] });
  }
  const traced = found.sort((p, q) => b.f * (q.z + q.tipZ - p.z - p.tipZ)).slice(0, 12).map((p, index) => {
    const sides = {};
    for (const [side, limb] of [['Left', b.f > 0 ? p.plus : p.minus], ['Right', b.f > 0 ? p.minus : p.plus]]) {
      // Skip the part of the path still inside the body.
      const thin = limb.path.findIndex(n => s.reeb.nodes[n].radius < 2.1 * limb.radius);
      let pts = smoothPath([...limb.points.slice(Math.max(0, Math.min(thin, limb.points.length - 3))).map(b.to), b.to(limb.tipPos)], 1);
      // …and a start that runs along the flank instead of out to the foot.
      const arc = arcLengths(pts), total = arc.at(-1), half = pts[pts.findIndex((_, i) => arc[i] >= 0.45 * total)], foot = pts.at(-1), run = flat(half, foot);
      let start = 0;
      for (let i = 1; i < pts.length - 3 && arc[i] < 0.35 * total; i++) {
        const step = flat(pts[i - 1], pts[i]);
        if (step > 0.4 * cell && ((pts[i][0] - pts[i - 1][0]) * (foot[0] - half[0]) + (pts[i][2] - pts[i - 1][2]) * (foot[2] - half[2])) < 0.55 * step * run) start = i;
      }
      sides[side] = start ? pts.slice(start) : pts;
    }
    return { p, index, sides };
  });
  // Both sides of a pair start at the same place: the trace that is as bent as
  // the others shows where.
  const turn = q => [-q[0], q[1], q[2]], bent = q => arcLengths(q).at(-1) / Math.max(dist3(q[0], q.at(-1)), cell);
  const bend = medianOf(traced.flatMap(({ sides }) => [bent(sides.Left), bent(sides.Right)]));
  const legs = traced.map(({ p, index, sides }) => {
    if (dist3(turn(sides.Left[0]), sides.Right[0]) > 0.06 * scale && dist3(turn(sides.Left.at(-1)), sides.Right.at(-1)) < 0.1 * scale) {
      const [good, other] = Math.abs(bent(sides.Left) - bend) < Math.abs(bent(sides.Right) - bend) ? ['Left', 'Right'] : ['Right', 'Left'], arc = arcLengths(sides[good]), foot = sides[other].at(-1), mine = turn(sides[good].at(-1));
      sides[other] = sides[good].map((q, i) => { const t = arc[i] / arc.at(-1), m = turn(q); return m.map((v, k) => v + t * (foot[k] - mine[k])); });
    }
    const all = Object.values(sides), mean = f => (f(all[0]) + f(all[1])) / 2;
    return { p, index, sides, length: Math.min(p.plus.length, p.minus.length), radius: Math.max(p.plus.radius, p.minus.radius), high: mean(q => Math.max(...q.map(v => v[1]))), start: mean(q => q[0][1]),
      detour: mean(q => arcLengths(q).at(-1) / Math.max(dist3(q[0], q.at(-1)), cell)) };
  });
  const usual = Object.fromEntries(['length', 'radius', 'high', 'start', 'detour'].map(k => [k, medianOf(legs.map(l => l[k]))]));
  const odd = l => l.length < 0.76 * usual.length || l.start - usual.start > 0.18 * usual.high || l.radius > 1.45 * usual.radius || Math.abs(l.high - usual.high) > 0.22 * usual.high || l.detour > 1.3 * usual.detour;
  const good = legs.filter(l => !odd(l));
  if (good.length && good.length < legs.length) {
    // Where each good leg's line meets the middle of the body, and how far out it starts.
    const lines = good.map(l => {
      const [root, tip] = [0, 1].map(k => { const [L, R] = [l.sides.Left, l.sides.Right].map(q => (k ? q.at(-1) : q[0])); return [(L[0] - R[0]) / 2, 0, (L[2] + R[2]) / 2]; });
      const dx = tip[0] - root[0], z = Math.abs(dx) > 0.15 * flat(root, tip) ? root[2] - root[0] * (tip[2] - root[2]) / dx : root[2];
      return { i: l.index, z, out: Math.hypot(root[0], root[2] - z) };
    });
    const mi = lines.reduce((a, l) => a + l.i, 0) / lines.length, mz = lines.reduce((a, l) => a + l.z, 0) / lines.length;
    const spread = lines.reduce((a, l) => a + (l.i - mi) ** 2, 0), slope = spread ? lines.reduce((a, l) => a + (l.i - mi) * (l.z - mz), 0) / spread : 0;
    const out = medianOf(lines.map(l => l.out));
    const solidNear = q => {
      const w = b.from(q), c = [0, 1, 2].map(k => Math.round((w[k] - s.origin[k]) / cell - 0.5)), r = 2;
      for (let z = -r; z <= r; z++) for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) {
        const i = c[0] + x, j = c[1] + y, k = c[2] + z;
        if (i >= 0 && j >= 0 && k >= 0 && i < g.nx && j < g.ny && k < g.nz && g.id[i + g.nx * (j + g.ny * k)] >= 0) return true;
      }
      return false;
    };
    for (const l of legs) {
      if (!odd(l)) continue;
      const donor = good.reduce((a, c) => (Math.abs(c.index - l.index) < Math.abs(a.index - l.index) ? c : a));
      let best = 0;
      for (const middle of [mz + slope * (l.index - mi), medianOf(lines.map(v => v.z)), lines.find(v => v.i === donor.index).z]) {
        const like = {};
        let hits = 0, samples = 0;
        for (const side of ['Left', 'Right']) {
          const model = donor.sides[side], root = model[0], tip = model.at(-1), run = Math.max(flat(root, tip), cell), ux = (tip[0] - root[0]) / run, uz = (tip[2] - root[2]) / run;
          const foot = l.sides[side].at(-1), centre = [0, 0, middle], reach = Math.max(flat(centre, foot), cell);
          const t = Math.min(out / reach, 0.6), from = [centre[0] + t * (foot[0] - centre[0]), 0, centre[2] + t * (foot[2] - centre[2])];
          like[side] = model.map(q => {
            const u = ((q[0] - root[0]) * ux + (q[2] - root[2]) * uz) / run;
            return [from[0] + u * (foot[0] - from[0]), q[1] + u * (foot[1] - tip[1]), from[2] + u * (foot[2] - from[2])];
          });
          const arc = arcLengths(like[side]);
          for (let k = 1; k <= 12; k++) { samples++; if (solidNear(pointAt(like[side], arc, k / 13 * arc.at(-1)))) hits++; }
        }
        if (hits >= 0.85 * samples && hits > best) { best = hits; l.sides = like; l.alike = true; }
      }
      l.hidden = !best && l.length < 0.7 * usual.length;
    }
  }
  // The hip sits just under the skin of the trunk, not where the leg comes out of it.
  const depthAt = q => {
    const w = b.from(q), [i, j, k] = [0, 1, 2].map(a => Math.round((w[a] - s.origin[a]) / cell - 0.5));
    const id = i >= 0 && j >= 0 && k >= 0 && i < g.nx && j < g.ny && k < g.nz ? g.id[i + g.nx * (j + g.ny * k)] : -1;
    return id < 0 ? 0 : g.depth[id] / 3 * cell;
  };
  for (const l of legs) {
    for (const side of ['Left', 'Right']) {
      const deep = Math.max(1.7 * usual.radius, 2 * cell);
      let pts = l.sides[side];
      const arc = arcLengths(pts);
      let inside = 0;
      const near = i => i < pts.length - 3 && arc[i] < 0.4 * arc.at(-1);
      let i = 0;
      while (near(i) && i < 4 && depthAt(pts[i]) <= deep) i++;
      while (!l.alike && near(i) && depthAt(pts[i]) > deep) inside = i++;
      if (inside) pts = l.sides[side] = pts.slice(inside);
      const root = pts[0], foot = pts.at(-1), run = Math.max(flat(root, foot), cell), dir = [(root[0] - foot[0]) / run, (root[2] - foot[2]) / run];
      let at = 0;
      for (let d = 0.5 * cell; d < 0.14 * scale && (root[0] + d * dir[0]) * root[0] > 0; d += 0.5 * cell) {
        const p = [root[0] + d * dir[0], root[1], root[2] + d * dir[1]], here = depthAt(p);
        if (here) at = d; else break;
        if (here > deep) break;
      }
      if (at) pts.unshift([root[0] + at * dir[0], root[1], root[2] + at * dir[1]]);
    }
    l.z = (l.sides.Left[0][2] + l.sides.Right[0][2]) / 2;
  }
  return legs;
}

function placeMultiped(s, b, notes) {
  const profile = sideProfile(s, b), joints = {}, weak = new Set(), { scale } = s;
  const legs = multipedLegs(s, b), roots = legs.map(l => l.z), back = Math.min(...roots), front = Math.max(...roots);
  const mid = z => [0, lerp(profile.bottom(z), profile.top(z), 0.5), z];
  // Centre of the leg roots carries the body; abdomen behind, head in front.
  const centre = lerp(back, front, 0.35), chest = Math.max(front, centre + 0.05 * scale);
  joints.Hips = mid(centre);
  const chestZ = Math.min(chest, b.zMax - 0.09 * scale);
  joints.Spine = mid(lerp(centre, chestZ, 0.34)); joints.Spine1 = mid(lerp(centre, chestZ, 0.67)); joints.Spine2 = mid(chestZ);
  let noseZ = chestZ + 0.08 * scale, rear = back;
  for (const c of s.reeb.nodes) if (c.onAxis) { noseZ = Math.max(noseZ, b.f > 0 ? c.hi[2] : -c.lo[2]); rear = Math.min(rear, b.f > 0 ? c.lo[2] : -c.hi[2]); }
  joints.Neck = mid(lerp(chestZ, noseZ, 0.22)); joints.Head = mid(lerp(chestZ, noseZ, 0.45));
  const tailLength = back - rear;
  if (tailLength > 0.09 * scale) {
    const count = clamp(Math.round(tailLength / (0.2 * scale)) + 1, 2, 7);
    for (let i = 0; i < count; i++) joints[`Tail${i + 1}`] = mid(lerp(Math.min(back, centre - 0.02 * scale), rear, (i + 0.1) / count));
  }
  legs.forEach(({ sides, hidden }, i) => {
    for (const side of ['Left', 'Right']) {
      // A leg fused with the abdomen gets its hidden part back.
      const pts = hidden ? [lerp3(joints.Hips, sides[side][0], 0.3), ...sides[side]] : sides[side];
      const arc = arcLengths(pts), total = arc.at(-1);
      // Knee: the strongest bend. Ankle: the next one, or halfway down.
      const knee = bendIndex(pts, 0, pts.length - 1);
      const k = knee.distance > 0.05 * total ? clamp(arc[knee.index] / total, 0.2, 0.65) : 0.4;
      const from = pts.findIndex((_, q) => arc[q] >= k * total), second = from >= 0 ? bendIndex(pts, from, pts.length - 1) : { distance: 0 };
      const a = second.distance > 0.03 * total ? clamp(arc[second.index] / total, k + 0.15, 0.85) : k + (1 - k) * 0.52;
      [0, k, a].forEach((t, j) => { joints[`${side}Leg${i + 1}_${j + 1}`] = pointAt(pts, arc, t * total); });
    }
  });
  // Raised pairs at the front: thick ones are claws, thin ones antennae.
  const raised = s.pairs.filter(p => !p.ground && p.length > 0.12 * scale && b.f * p.z > centre).sort((a, c) => c.length - a.length);
  const legRadius = medianOf(legs.map(l => l.p.plus.radius));
  for (const p of raised.slice(0, 2)) {
    const claws = p.plus.radius > 1.4 * legRadius;
    if (claws ? joints.LeftArm : joints.LeftEar1) continue;
    for (const [side, limb] of [['Left', b.f > 0 ? p.plus : p.minus], ['Right', b.f > 0 ? p.minus : p.plus]]) {
      const pts = evenly([...limb.points.map(b.to), b.to(limb.tipPos)], claws ? 5 : 4);
      if (claws) { joints[`${side}Shoulder`] = [pts[0][0] * 0.6, pts[0][1], pts[0][2] - 0.02 * scale]; joints[`${side}Arm`] = pts[0]; joints[`${side}ForeArm`] = pts[2]; joints[`${side}Hand`] = pts[3]; } else for (let k = 0; k < 3; k++) joints[`${side}Ear${k + 1}`] = pts[k];
    }
  }
  notes.push(`${legs.length} leg pairs rigged.`);
  return { joints, weak };
}

/** Snakes, worms and fish: one chain through the whole body. */
function placeSpineBody(s, b, plan, notes) {
  const { nodes } = s.reeb, joints = {}, weak = new Set(), { scale } = s;
  const score = (c, sign) => c.d1 + 0.0001 * sign * b.to(c.p)[2];
  // Head side and tail side of the body centre, each to its farthest node.
  const source = b.to(s.sourcePos);
  const finNodes = new Set(s.pairs.flatMap(p => [p.plus, p.minus]).flatMap(l => l.path));
  const tipOf = sign => {
    let best = null;
    for (const c of nodes) {
      if (finNodes.has(c.id) || (b.to(c.p)[2] - source[2]) * sign <= 0) continue;
      if (plan === 'fish' && !c.onAxis) continue;
      if (!best || score(c, sign) > score(best, sign)) best = c;
    }
    return best;
  };
  const headTip = tipOf(1), tailTip = tipOf(-1);
  if (!headTip || !tailTip) return null;
  const endOf = c => b.to(s.world(s.g.ix[c.tip], s.g.iy[c.tip], s.g.iz[c.tip]));
  let path = [endOf(tailTip), ...chainBack(s, b, tailTip.id).map(q => q.p), ...chainBack(s, b, headTip.id).map(q => q.p).reverse().slice(1), endOf(headTip)];
  if (plan === 'fish') {
    // A fish is straight: follow the mid height of its flank, from the notch of
    // the tail fin (nothing solid between its lobes) to the snout.
    const middle = z => {
      let sum = 0, n = 0;
      for (let k = 0; k < s.g.n; k++) if (Math.abs(b.z[k] - z) < 1.5 * s.cell && Math.abs(b.x[k]) < 0.06 * scale) { sum += b.y[k]; n++; }
      return n ? sum / n : s.size[1] / 2;
    };
    const solid = z => {
      const y = middle(z);
      for (let k = 0; k < s.g.n; k++) if (Math.abs(b.z[k] - z) < s.cell && Math.abs(b.x[k]) < 1.6 * s.cell && Math.abs(b.y[k] - y) < 1.6 * s.cell) return true;
      return false;
    };
    let notch = b.zMin;
    while (notch < b.zMin + 0.25 * s.size[2] && !solid(notch)) notch += s.cell;
    path = Array.from({ length: 24 }, (_, i) => { const z = lerp(notch, b.zMax, i / 23); return [0, middle(z), z]; });
  }
  path = smoothPath(path, 4);
  const arc = arcLengths(path), total = arc.at(-1), at = t => pointAt(path, arc, clamp(t, 0, 1) * total);
  const segments = plan === 'fish' ? 9 : clamp(Math.round(total / (2.6 * s.deepest)), 12, 22);
  // Root near the middle; tail chain backwards, spine forwards.
  const root = plan === 'fish' ? 0.52 : 0.45;
  const tails = Math.max(3, Math.round(segments * root)), ahead = Math.max(5, segments - tails);
  joints.Hips = at(root);
  // A snake bends at its middle like anywhere else, so its tail starts right at
  // the root; a fish keeps its trunk in one piece there.
  const tailAt = plan === 'fish' ? i => i / (tails + 0.7) : i => (i - 0.96) / (tails - 0.3);
  for (let i = 1; i <= tails; i++) joints[`Tail${i}`] = at(root * (1 - tailAt(i)));
  const forward = i => at(root + (1 - root) * i / (ahead + 0.7));
  const names = ['Spine', 'Spine1', 'Spine2'];
  for (let i = 3; names.length < ahead - 2; i++) names.push(`Spine${i}`);
  names.push('Neck', 'Head');
  names.forEach((n, i) => { joints[n] = forward(i + 1); });
  const fins = s.pairs.filter(p => p.length > 0.08 * scale).sort((a, c) => b.f * (c.z - a.z)).slice(0, 3);
  fins.forEach((p, i) => {
    for (const [side, limb] of [['Left', b.f > 0 ? p.plus : p.minus], ['Right', b.f > 0 ? p.minus : p.plus]]) {
      const pts = evenly([...limb.points.map(b.to), b.to(limb.tipPos)], 3);
      joints[`${side}Fin${i + 1}_1`] = pts[0]; joints[`${side}Fin${i + 1}_2`] = pts[1];
    }
  });
  if (fins.length) notes.push(`${fins.length} fin pair(s) rigged.`);
  return { joints, weak };
}

/** Props: an upright chain through the middle, for squash, bend and wobble. */
function placeObject(s) {
  const h = s.size[1], joints = {};
  const z = (s.min[2] + s.max[2]) / 2;
  ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head'].forEach((n, i) => { joints[n] = [0, h * (0.02 + 0.165 * i), z]; });
  return { joints, weak: new Set() };
}

/**
 * Joints for a non-humanoid body. `requested` forces a plan; 'auto' decides.
 * Returns null when the solid is unusable, `{ plan: 'humanoid' }` when the
 * body is a person, otherwise { plan, forward, joints, hierarchy, order,
 * confidence, facing, notes, weak }.
 */
export function guessCreature(vox, bounds, requested = 'auto', { named = 0, forward = 0 } = {}) {
  const s = analyzeStructure(vox, bounds);
  if (!s) return null;
  const detected = classifyBody(s);
  const plan = requested === 'auto' ? detected.plan : requested;
  if (plan === 'humanoid') return { plan, certainty: detected.certainty, reason: detected.reason };
  const facing = plan === 'object' ? { forward: 1, certainty: 1, votes: {} } : headVotes(s, plan, detected.legs.flat(), { body: detected.body }, named);
  if (forward) facing.forward = forward;
  const flip = facing.forward < 0;
  const b = flip ? localBody(s, true) : detected.body;
  const notes = [];
  const placed = plan === 'quadruped' ? placeQuadruped(s, b, detected.legs, notes)
    : plan === 'bird' ? placeBird(s, b, detected.legs, notes)
      : plan === 'multiped' ? (s.pairs.some(p => p.ground) ? placeMultiped(s, b, notes) : null)
        : plan === 'object' ? placeObject(s)
          : placeSpineBody(s, b, plan, notes);
  if (!placed) return { plan, unresolved: true, forward: facing.forward, facing, certainty: 0, reason: `the mesh does not look like a ${plan}` };
  evenOut(placed.joints, (plan === 'multiped' ? 0.2 : 0.07) * s.scale);
  separate(placed.joints, 0.012 * s.scale);
  const joints = {};
  for (const [name, p] of Object.entries(placed.joints)) joints[name] = plan === 'object' ? [p[0] + s.cx, p[1] + s.min[1], p[2]] : b.from(p);
  const { hierarchy, order } = creatureHierarchy(joints);
  const agree = requested === 'auto' || requested === detected.plan;
  // Whatever it is, it can be rigged as a prop.
  const confidence = clamp((agree ? detected.certainty : plan === 'object' ? 0.7 : 0.45) * (0.75 + 0.25 * facing.certainty), 0, 1);
  return { plan, vox, legs: placed.legs ?? 1, detectedPlan: detected.plan, certainty: detected.certainty, reason: detected.reason, forward: facing.forward, facing, joints,
    hierarchy, order, confidence, notes, weak: [...placed.weak], scale: s.scale, cx: s.cx };
}

/**
 * The joints from the grid that shows the body best. `solid(cells)` voxelizes
 * the mesh; the first grid is enough unless it hides a leg or the head end.
 */
export function guessCreatureOn(solid, bounds, requested, options = {}) {
  const seen = [];
  const quality = f => (f.unresolved ? -2 : 0) + (f.detectedPlan === requested ? 1 : 0) + (f.certainty || 0) + 0.8 * (f.legs ?? 1);
  for (const cells of [96, 120, 84, 72]) {
    const vox = solid(cells), found = vox && guessCreature(vox, bounds, requested, options);
    if (!found) continue;
    seen.push(found);
    const clean = !found.unresolved && found.detectedPlan === requested && found.legs > 0.55 && found.facing.certainty > 0.3;
    if (clean && seen.length === 1) return found;
    if (requested === 'object' || requested === 'humanoid') break;
  }
  if (!seen.length) return null;
  let best = seen.reduce((a, c) => (quality(c) > quality(a) ? c : a));
  if (best.unresolved || !best.facing?.votes || seen.length < 2) return best;
  // Every grid votes for the head end.
  const score = seen.reduce((a, f) => a + (f.facing?.score || 0), 0) / seen.length, forward = score < -0.1 ? -1 : 1;
  if (forward !== best.forward) best = guessCreature(best.vox, bounds, requested, { ...options, forward });
  return best;
}

// Consecutive joints may not coincide.
function separate(joints, minimum) {
  const { hierarchy, order } = creatureHierarchy(joints);
  for (const name of order) {
    const parent = hierarchy[name];
    if (!parent) continue;
    const a = joints[parent], p = joints[name], d = dist3(a, p);
    if (d >= minimum) continue;
    const grand = hierarchy[parent] ? joints[hierarchy[parent]] : null;
    let dir = d > 1e-6 ? p.map((v, k) => (v - a[k]) / d) : grand ? a.map((v, k) => v - grand[k]) : [0, 0, 1];
    const l = Math.hypot(...dir) || 1;
    dir = dir.map(v => v / l);
    joints[name] = a.map((v, k) => v + dir[k] * minimum);
  }
}
