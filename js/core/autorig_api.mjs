/**
 * autorig_api.mjs
 *
 * Auto-rigging for skinless GLB meshes.
 *  - guessJoints(buffer, { bodyPlan, fingerCount }): analyze the mesh and propose
 *    Mixamo-style joint positions for the requested rig layout.
 *  - autoRigGLB(buffer, { joints, bodyPlan, fingerCount, skeletonPreset, skinFingers }):
 *    build the skeleton at the given joint positions, compute proximity-based
 *    skin weights, and return a rigged GLB.
 *
 * Rig layouts: bodyPlan 'humanoid' (default, fingerCount 0|2|3|4|5 finger chains
 * per hand) or a creature plan — quadruped, bird, multiped, serpent, fish,
 * object — whose joints come from the mesh itself (autorig_creature.mjs).
 * 'auto' classifies the body first.
 *
 * The generated bones use plain Mixamo names (Hips, Spine, LeftArm, ...) so the
 * existing merge_api.mjs BONE_MAP retargeting works on the result unchanged.
 */

import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { prune, dequantize, convertPrimitiveToTriangles } from '@gltf-transform/functions';
import draco3d from 'draco3dgltf';
import { detectHandFingers } from './autorig_hands.mjs';
import { inferNumberedHumanoid } from './rig_topology.mjs';
import { analyzeStructure, classifyBody, creatureHierarchy, guessCreatureOn, isCreatureJoint } from './autorig_creature.mjs';
import { createHash } from 'node:crypto';

let _io = null;
async function getIO() {
  if (_io) return _io;
  const dracoLib = draco3d.createDecoderModule ? draco3d : (draco3d.default || draco3d);
  _io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      'draco3d.decoder': await dracoLib.createDecoderModule(),
      'draco3d.encoder': await dracoLib.createEncoderModule(),
    });
  return _io;
}

// ── Progress ─────────────────────────────────────────────────────────────────
// options.onProgress(stage, fraction 0..1 of the whole call). Stages: select,
// orient, analyze, fingers, bind, weights, smooth, validate, deform-test,
// write. A throwing callback never breaks the job.
function progressReporter(options) {
  const fn = typeof options?.onProgress === 'function' ? options.onProgress : null;
  return (stage, fraction) => {
    if (!fn) return;
    try { fn(stage, Math.max(0, Math.min(1, fraction))); } catch (_) { /* ignore */ }
  };
}

// ── Analysis cache ───────────────────────────────────────────────────────────
// guessJoints → autoRigGLB (tests, batch rigs, re-applies) on the same skinless
// buffer in one process repeat the same body selection, orientation, voxel
// solid and joint analysis. Results are kept in the canonical frame, keyed by
// a hash of the buffer and the options that shape the analysis. The server
// runs each job in a fresh worker, so there it is simply a miss.
const ANALYSIS_CACHE = new Map();
const ANALYSIS_CACHE_SIZE = 4;
function analysisKey(bytes, options, layout) {
  const digest = createHash('sha1').update(bytes).digest('hex');
  return `${digest}|${JSON.stringify([layout.bodyPlan, layout.fingers, options.symmetrize === true,
    Array.isArray(options.bodyMeshIds) ? options.bodyMeshIds : null, options.autoOrient !== false])}`;
}
function analysisCacheGet(key) {
  const entry = key ? ANALYSIS_CACHE.get(key) : null;
  if (entry) { ANALYSIS_CACHE.delete(key); ANALYSIS_CACHE.set(key, entry); }
  return entry || null;
}
function analysisCachePut(key, entry) {
  if (!key) return;
  ANALYSIS_CACHE.delete(key);
  ANALYSIS_CACHE.set(key, entry);
  while (ANALYSIS_CACHE.size > ANALYSIS_CACHE_SIZE) ANALYSIS_CACHE.delete(ANALYSIS_CACHE.keys().next().value);
}
/** Drop cached analyses (tests, memory pressure). */
export function clearAutoRigCache() { ANALYSIS_CACHE.clear(); }

// ── mat4 helpers (column-major) ──────────────────────────────────────────────
function mat4Mul(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = s;
    }
  }
  return out;
}
const MAT4_IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function transformPoint(m, [x, y, z]) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}
function transformVector(m, [x, y, z]) {
  return [
    m[0] * x + m[4] * y + m[8] * z,
    m[1] * x + m[5] * y + m[9] * z,
    m[2] * x + m[6] * y + m[10] * z,
  ];
}
function transformNormal(m, [x, y, z], normalize = true) {
  const inv = invertRigidMat4(m);
  // transpose(inverse(linear(m))) * normal
  const v = [
    inv[0] * x + inv[1] * y + inv[2] * z,
    inv[4] * x + inv[5] * y + inv[6] * z,
    inv[8] * x + inv[9] * y + inv[10] * z,
  ];
  if (!normalize) return v;
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : v;
}

// Invert affine column-major mat4 (same approach as merge_api: handles scaled IBMs)
function invertRigidMat4(m) {
  const a00 = m[0], a10 = m[1], a20 = m[2];
  const a01 = m[4], a11 = m[5], a21 = m[6];
  const a02 = m[8], a12 = m[9], a22 = m[10];
  const tx = m[12], ty = m[13], tz = m[14];
  const det = a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
  if (!det || !Number.isFinite(det)) return new Float32Array(MAT4_IDENTITY);
  const id = 1 / det;
  const i00 = (a11 * a22 - a12 * a21) * id, i01 = (a02 * a21 - a01 * a22) * id, i02 = (a01 * a12 - a02 * a11) * id;
  const i10 = (a12 * a20 - a10 * a22) * id, i11 = (a00 * a22 - a02 * a20) * id, i12 = (a02 * a10 - a00 * a12) * id;
  const i20 = (a10 * a21 - a11 * a20) * id, i21 = (a01 * a20 - a00 * a21) * id, i22 = (a00 * a11 - a01 * a10) * id;
  return new Float32Array([
    i00, i10, i20, 0,
    i01, i11, i21, 0,
    i02, i12, i22, 0,
    -(i00 * tx + i01 * ty + i02 * tz),
    -(i10 * tx + i11 * ty + i12 * tz),
    -(i20 * tx + i21 * ty + i22 * tz),
    1,
  ]);
}

function buildParentMap(doc) {
  const map = new Map();
  for (const node of doc.getRoot().listNodes()) {
    for (const child of node.listChildren()) map.set(child, node);
  }
  return map;
}

function worldMatrixOf(node, parentMap, cache) {
  if (cache.has(node)) return cache.get(node);
  const local = node.getMatrix();
  const parent = parentMap.get(node);
  const world = parent ? mat4Mul(worldMatrixOf(parent, parentMap, cache), local) : local;
  cache.set(node, world);
  return world;
}

function cloneAccessorForBake(doc, accessor) {
  if (!accessor) return null;
  const clone = doc.createAccessor(accessor.getName()).copy(accessor);
  const array = accessor.getArray();
  if (array) clone.setArray(array.slice());
  return clone;
}

// A mesh may be instanced by nodes with different transforms. Baking the first
// transform into shared accessors corrupts every other instance, so create a
// geometry-deep copy before baking. Materials and index buffers remain shared.
function cloneMeshForBake(doc, mesh, suffix) {
  const clone = doc.createMesh(`${mesh.getName() || 'Mesh'}_${suffix}`).copy(mesh);
  for (const primitive of [...clone.listPrimitives()]) clone.removePrimitive(primitive);
  for (const sourcePrimitive of mesh.listPrimitives()) {
    const primitive = doc.createPrimitive().copy(sourcePrimitive);
    for (const semantic of sourcePrimitive.listSemantics()) {
      primitive.setAttribute(semantic, cloneAccessorForBake(doc, sourcePrimitive.getAttribute(semantic)));
    }
    for (const target of [...primitive.listTargets()]) primitive.removeTarget(target);
    for (const sourceTarget of sourcePrimitive.listTargets()) {
      const target = doc.createPrimitiveTarget(sourceTarget.getName()).copy(sourceTarget);
      for (const semantic of sourceTarget.listSemantics()) {
        target.setAttribute(semantic, cloneAccessorForBake(doc, sourceTarget.getAttribute(semantic)));
      }
      primitive.addTarget(target);
    }
    clone.addPrimitive(primitive);
  }
  return clone;
}

function linearDeterminant(m) {
  return m[0] * (m[5] * m[10] - m[9] * m[6])
    - m[4] * (m[1] * m[10] - m[9] * m[2])
    + m[8] * (m[1] * m[6] - m[5] * m[2]);
}

function hasSingularTransform(matrix) {
  const determinant = linearDeterminant(matrix);
  return !Number.isFinite(determinant) || determinant === 0;
}

async function prepareRigGeometry(doc) {
  // Quantized/normalized integer positions must be decoded before measuring
  // or baking; writing transforms into integer arrays truncates the result.
  await doc.transform(dequantize({ pattern: /^(POSITION|NORMAL|TANGENT)$/ }));
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      if (primitive.getMode() === 5 || primitive.getMode() === 6) convertPrimitiveToTriangles(primitive);
    }
  }
}

// ── Skin space → render world ────────────────────────────────────────────────
// Skinned vertices are authored in skin space and rendered as jointWorld·IBM·v.
// At bind pose jointWorld·IBM is the same matrix S for every joint, but S is
// NOT always identity: FBX-sourced exports (UE, Blender, 3ds Max, AccuRig)
// keep vertices Z-up and put the up-axis fix on an armature ancestor, so
// S is that rotation. Key by node: shared geometry can have different skins.
function skinWorldXforms(doc) {
  const parentMap = buildParentMap(doc);
  const cache = new Map();
  const byNode = new Map();
  for (const node of doc.getRoot().listNodes()) {
    const skin = node.getSkin();
    const mesh = node.getMesh();
    if (!skin || !mesh) continue;
    const joints = skin.listJoints();
    const ibm = skin.getInverseBindMatrices()?.getArray();
    if (!joints.length) throw new Error('Skin has no joints.');
    if (ibm && ibm.length < joints.length * 16) throw new Error('Skin has invalid inverse bind matrices.');
    const W = worldMatrixOf(joints[0], parentMap, cache);
    byNode.set(node, mat4Mul(W, ibm ? ibm.slice(0, 16) : MAT4_IDENTITY));
  }
  return byNode;
}

// A skin may be saved away from its bind pose. In that case jointWorld * IBM
// differs per joint and using only joint zero distorts the mesh on rebuild.
// Materialize its visible shape relative to joint zero before analysis/stripping.
// This only touches the in-memory analysis/rebuild document, never adjust mode.
function materializePosedSkins(doc) {
  for (const node of doc.getRoot().listNodes()) {
    const skin = node.getSkin(), mesh = node.getMesh();
    if (!skin || !mesh) continue;
    const palette = skin.listJoints().map((joint, i) => mat4Mul(joint.getWorldMatrix(),
      skin.getInverseBindMatrices()?.getElement(i, []) || MAT4_IDENTITY));
    if (!palette.length || palette.some(m => Array.from(m).some(v => !Number.isFinite(v)))) {
      throw new Error('Invalid skin bind matrices.');
    }
    if (palette.every(m => Array.from(m).every((v, i) => Math.abs(v - palette[0][i]) < 1e-6))) continue;
    if (hasSingularTransform(palette[0])) throw new Error('Cannot rebuild a skin with a singular bind transform.');
    const referenceInverse = invertRigidMat4(palette[0]);
    const relative = palette.map(m => mat4Mul(referenceInverse, m));
    const clone = cloneMeshForBake(doc, mesh, 'posed');
    clone.setName(mesh.getName());
    node.setMesh(clone);
    for (const prim of clone.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const sets = prim.listSemantics().filter(s => /^JOINTS_\d+$/.test(s)).map(s => {
        const j = prim.getAttribute(s), w = prim.getAttribute(s.replace('JOINTS_', 'WEIGHTS_'));
        if (!w || j.getType() !== 'VEC4' || w.getType() !== 'VEC4' || j.getCount() !== pos.getCount() || w.getCount() !== pos.getCount()) {
          throw new Error('Cannot rebuild: incomplete skin influences.');
        }
        return { j, w };
      });
      if (!sets.length) throw new Error('Cannot rebuild: skin has no vertex influences.');
      const attributes = [];
      for (const semantic of ['POSITION', 'NORMAL', 'TANGENT']) {
        const accessor = prim.getAttribute(semantic);
        if (accessor) attributes.push({ accessor, semantic, delta: false, values: new Float32Array(accessor.getArray().length) });
        for (const target of prim.listTargets()) {
          const accessor = target.getAttribute(semantic);
          if (accessor) attributes.push({ accessor, semantic, delta: true, values: new Float32Array(accessor.getArray().length) });
        }
      }
      for (let v = 0; v < pos.getCount(); v++) {
        const matrix = new Float64Array(16);
        let total = 0;
        for (const { j, w } of sets) {
          const indices = j.getElement(v, []), weights = w.getElement(v, []);
          for (let k = 0; k < 4; k++) {
            if (!Number.isFinite(weights[k]) || weights[k] < 0 || !Number.isInteger(indices[k]) || !relative[indices[k]]) {
              throw new Error(`Cannot rebuild: invalid skin influence at vertex ${v}.`);
            }
            total += weights[k];
            for (let i = 0; i < 16; i++) matrix[i] += weights[k] * relative[indices[k]][i];
          }
        }
        if (!(total > 0)) throw new Error(`Cannot rebuild: zero skin weights at vertex ${v}.`);
        // Integer/Draco weights often sum to 254/255 or 256/255. Match the
        // normalized blend used by renderers without treating quantization as a pose.
        for (let i = 0; i < 16; i++) matrix[i] /= total;
        for (const { accessor, semantic, delta, values } of attributes) {
          const input = accessor.getElement(v, []);
          let output;
          if (semantic === 'POSITION') output = delta ? transformVector(matrix, input) : transformPoint(matrix, input);
          else if (semantic === 'NORMAL') output = transformNormal(matrix, input, !delta);
          else {
            output = transformVector(matrix, input);
            if (!delta) output = [...vec3Normalize(output), input[3] * (linearDeterminant(matrix) < 0 ? -1 : 1)];
          }
          values.set(output, v * accessor.getElementSize());
        }
      }
      for (const { accessor, values } of attributes) accessor.setArray(values).setNormalized(false);
    }
  }
}

// ── Mesh bounds (world space) ────────────────────────────────────────────────
function computeWorldBounds(doc, skinXforms = new Map(), bodyMeshes = null) {
  const parentMap = buildParentMap(doc);
  const cache = new Map();
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];

  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    if (bodyMeshes && !bodyMeshes.has(mesh)) continue;
    // Skinned vertices: skin space → world via jointWorld·IBM, not the node chain
    const world = skinXforms.get(node) || worldMatrixOf(node, parentMap, cache);
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const arr = pos.getArray();
      if (prim.getMode() !== 4) throw new Error(`Mesh "${mesh.getName()}" must contain triangles for auto-rigging.`);
      if (pos.getType() !== 'VEC3') throw new Error('Mesh POSITION must contain 3D vertices.');
      const indices = prim.getIndices()?.getArray();
      if (indices && indices.some(index => !Number.isInteger(index) || index < 0 || index >= pos.getCount())) {
        throw new Error(`Mesh "${mesh.getName()}" contains invalid triangle indices.`);
      }
      if (prim.getMode() === 4 && (indices?.length ?? pos.getCount()) % 3 !== 0) {
        throw new Error(`Mesh "${mesh.getName()}" has incomplete triangles.`);
      }
      for (let i = 0; i < arr.length; i += 3) {
        const p = transformPoint(world, [arr[i], arr[i + 1], arr[i + 2]]);
        if (!p.every(Number.isFinite)) throw new Error(`Mesh "${mesh.getName()}" contains non-finite vertex positions.`);
        for (let k = 0; k < 3; k++) {
          if (p[k] < min[k]) min[k] = p[k];
          if (p[k] > max[k]) max[k] = p[k];
        }
      }
    }
    if (hasSingularTransform(world)) throw new Error(`Mesh "${mesh.getName()}" has a zero-scale transform.`);
  }
  if (!Number.isFinite(min[0])) throw new Error('No mesh geometry found in GLB.');
  return { min, max };
}

// ── Body mesh selection ──────────────────────────────────────────────────────
// Scene files (Sketchfab & co.) often bundle the character with a ground
// plane, props and light gizmos. Rigging/measuring against ALL meshes ruins
// the joint guess and skins the floor to the skeleton. Pick the "body": the
// densest tall mesh plus everything contained in (or near) its bounding box.
function selectBodyMeshes(doc, skinXforms = new Map(), options = {}, reportSink = null) {
  const parentMap = buildParentMap(doc);
  const cache = new Map();
  const entries = [];
  const seen = new Set();
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh || seen.has(mesh)) continue;
    seen.add(mesh);
    const world = skinXforms.get(node) || worldMatrixOf(node, parentMap, cache);
    const min = [1 / 0, 1 / 0, 1 / 0], max = [-1 / 0, -1 / 0, -1 / 0];
    let count = 0;
    for (const prim of mesh.listPrimitives()) {
      const arr = prim.getAttribute('POSITION')?.getArray();
      if (!arr) continue;
      count += arr.length / 3;
      for (let i = 0; i < arr.length; i += 3) {
        const p = transformPoint(world, [arr[i], arr[i + 1], arr[i + 2]]);
        for (let k = 0; k < 3; k++) {
          if (p[k] < min[k]) min[k] = p[k];
          if (p[k] > max[k]) max[k] = p[k];
        }
      }
    }
    if (count === 0 || !Number.isFinite(min[0])) continue;
    entries.push({
      id: `mesh-${entries.length + 1}`,
      name: mesh.getName() || node.getName() || `Mesh ${entries.length + 1}`,
      mesh, min, max, count,
      height: max[1] - min[1],
      footprint: Math.max(1e-6, (max[0] - min[0]) * (max[2] - min[2])),
    });
  }
  const keep = new Set();
  const requestedIds = Array.isArray(options.bodyMeshIds)
    ? new Set(options.bodyMeshIds.filter(id => typeof id === 'string'))
    : null;

  if (requestedIds) {
    const knownIds = new Set(entries.map(e => e.id));
    const unknown = [...requestedIds].filter(id => !knownIds.has(id));
    if (unknown.length) throw new Error(`Unknown body mesh selection: ${unknown.join(', ')}.`);
    if (!requestedIds.size) throw new Error('Select at least one body mesh for auto-rigging.');
    for (const e of entries) if (requestedIds.has(e.id)) keep.add(e.mesh);
  } else if (entries.length <= 1) {
    for (const e of entries) keep.add(e.mesh);
  } else {
    // Main body = densest tall mesh. Animals are often kit-bashed from many
    // meshes where a detailed head outweighs a plain torso: size counts first.
    const creature = options.bodyPlan !== undefined && options.bodyPlan !== 'humanoid';
    const mass = e => (creature ? Math.min(e.count, 400) * e.height * Math.sqrt(e.footprint) : e.count * e.height);
    let main = entries[0];
    for (const e of entries) if (mass(e) > mass(main)) main = e;
    // Fraction of [a,b] overlapping [c,d].
    const overlap1D = (a, b, c, d) => Math.max(0, Math.min(b, d) - Math.max(a, c));
    // Characters split into Body/Tops/Bottoms/Shoes (Fuse, Sketchfab, CC):
    // the densest mesh may be only the exposed skin or the upper body, so the
    // body is GROWN from it — every mesh touching the body assembled so far
    // joins it (pants touch the torso, shoes touch the pants), except floors
    // and scenery far larger than the body.
    const body = { min: main.min.slice(), max: main.max.slice() };
    keep.add(main.mesh);
    for (let grew = true; grew;) {
      grew = false;
      const bodyHeight = Math.max(body.max[1] - body.min[1], 0.01);
      const bodyFootprint = Math.max(1e-6, (body.max[0] - body.min[0]) * (body.max[2] - body.min[2]));
      const m = 0.25 * bodyHeight; // margin around the body box
      for (const e of entries) {
        if (keep.has(e.mesh)) continue;
        const cx = (e.min[0] + e.max[0]) / 2, cy = (e.min[1] + e.max[1]) / 2, cz = (e.min[2] + e.max[2]) / 2;
        const inside =
          cx > body.min[0] - m && cx < body.max[0] + m &&
          cy > body.min[1] - m && cy < body.max[1] + m &&
          cz > body.min[2] - m && cz < body.max[2] + m;
        const touch = 0.04 * bodyHeight;
        const touching = [0, 1, 2].every(k => e.min[k] <= body.max[k] + touch && e.max[k] >= body.min[k] - touch);
        if (!inside && !touching) continue; // far prop / light gizmo

        // A ground plane / pedestal is a FLAT SLAB: tiny vertical extent but a large
        // footprint. Clothing (capes, coats, robes, armor) is tall and overlaps the
        // body's vertical span heavily, so it must be kept even with a big footprint.
        const flat = e.height < 0.12 * bodyHeight;
        const wide = e.footprint > 1.5 * bodyFootprint;
        const vOverlap = overlap1D(e.min[1], e.max[1], body.min[1], body.max[1]) / Math.max(e.height, 1e-6);
        const isGround = flat && wide;                       // floor / base disc
        const tooDetached = vOverlap < 0.25 && e.footprint > bodyFootprint; // big & barely shares the body's height
        // Garments extend the body; scenery dwarfs it.
        const scenery = touching && !inside && (e.height > 2 * bodyHeight || e.footprint > 4 * bodyFootprint);
        if (isGround || tooDetached || scenery) continue;
        keep.add(e.mesh);
        for (let k = 0; k < 3; k++) { body.min[k] = Math.min(body.min[k], e.min[k]); body.max[k] = Math.max(body.max[k], e.max[k]); }
        grew = true;
      }
    }
  }

  const selection = {
    mode: requestedIds ? 'manual' : 'automatic',
    meshes: entries.map(e => ({
      id: e.id,
      name: e.name,
      vertices: e.count,
      height: +e.height.toFixed(5),
      selected: keep.has(e.mesh),
    })),
  };
  if (reportSink && typeof reportSink === 'object') reportSink.meshSelection = selection;
  if (keep.size === entries.length) return null;
  const dropped = entries.filter(e => !keep.has(e.mesh)).length;
  console.log(`[autorig] Ignoring ${dropped} non-body mesh(es) (${selection.mode} selection).`);
  return keep;
}

// ── Default joint guess from bounds (T/A-pose humanoid heuristics) ───────────
/**
 * Returns Mixamo-named joint world positions guessed from the mesh bounding box.
 * All positions are in glTF world space of the input file.
 */
/**
 * Detect which way the character faces along Z by looking at the feet: toes
 * stick out forward, so the lowest vertices are biased toward the facing side.
 * Returns +1 (faces +Z, Mixamo convention) or -1 (faces -Z).
 */
function detectForwardZ(doc, { min, max }, skinXforms = new Map(), bodyMeshes = null) {
  if (global.MOCK_FORWARD_Z !== undefined) return global.MOCK_FORWARD_Z;
  const H = max[1] - min[1];
  const footY = min[1] + 0.12 * H;
  const faceY = min[1] + 0.85 * H;   // head region: nose/chin protrude forward
  const parentMap = buildParentMap(doc);
  const cache = new Map();
  // Collect the foot and face vertex Z values so each cue can be measured by
  // its ASYMMETRIC OVERHANG (how far the silhouette pokes past its own centre),
  // not the mean. A foot has a short heel and a long toe: the mean is dominated
  // by the dense heel/ankle mass and can point the wrong way, but the toe is the
  // farther-protruding tip — that is the real forward direction.
  const footZ = [], faceZ = [], torsoZ = [];
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    if (bodyMeshes && !bodyMeshes.has(mesh)) continue;
    const world = skinXforms.get(node) || worldMatrixOf(node, parentMap, cache);
    for (const prim of mesh.listPrimitives()) {
      const arr = prim.getAttribute('POSITION')?.getArray();
      if (!arr) continue;
      for (let i = 0; i < arr.length; i += 3) {
        const p = transformPoint(world, [arr[i], arr[i + 1], arr[i + 2]]);
        if (p[1] <= footY) footZ.push(p[2]);
        else if (p[1] >= faceY) faceZ.push(p[2]);
        else if (p[1] >= min[1] + 0.35 * H && p[1] <= min[1] + 0.75 * H) torsoZ.push(p[2]);
      }
    }
  }
  // Body centre and depth from the torso, not the bounding box: a held prop
  // (crowbar, sword, staff) or a cape stretches the box and would outvote the
  // feet.
  const torsoOk = torsoZ.length >= 16;
  const depth = (torsoOk
    ? Math.max(percentileOf(torsoZ, 0.98) - percentileOf(torsoZ, 0.02), 0.05 * H)
    : max[2] - min[2]) || 1;
  const bodyCz = torsoOk ? median(torsoZ) : (min[2] + max[2]) / 2;
  // Two ways to read a foot's facing, combined:
  //  • offset:  how far the whole foot sits in front of the body centre — strong
  //    when the foot is displaced forward (sitting/running poses).
  //  • overhang: how far the toe TIP protrudes past the foot's own median — the
  //    reliable cue for an upright foot planted under the body (heel↔toe).
  // Summing both means a forward-displaced foot AND a toe overhang each vote,
  // and neither alone has to be decisive.
  const footVote = (zs) => {
    if (zs.length < 4) return 0;
    const med = median(zs);
    let zmax = -Infinity, zmin = Infinity, sum = 0;
    for (const z of zs) { if (z > zmax) zmax = z; if (z < zmin) zmin = z; sum += z; }
    const overhang = ((zmax - med) - (med - zmin)) / depth;
    const offset = ((sum / zs.length) - bodyCz) / depth;
    // Standing feet sit within body-shape noise of the torso (belly, jacket,
    // backpack); only a clearly displaced foot (sitting, running) should
    // outvote the toe overhang.
    return overhang + 0.35 * offset;
  };
  const fVote = footVote(footZ);
  const faceVote = footVote(faceZ);
  // Feet dominate; the face only breaks ties when the foot signal is weak
  // (barefoot, perfectly symmetric, flat-foot meshes).
  const footStrong = Math.abs(fVote) > 0.04;
  const combined = footStrong ? fVote : (2.0 * fVote + 1.0 * faceVote);
  if (combined === 0) return 1;
  return combined >= 0 ? 1 : -1;
}

// ── Facing canonicalization (yaw) ────────────────────────────────────────────
// Every heuristic in this file assumes a Y-up body whose arms span X and which
// faces ±Z. Generated meshes (Tripo, Meshy, scans) often face ±X or an
// arbitrary yaw, which lays the arm chain across the chest. The bounding box
// cannot tell (an A-pose is as deep as it is wide); bilateral symmetry can: a
// body mirrors left↔right but never front↔back (face, toes, chest vs back).
// Sweep the mirror-plane normal around Y and keep the best-matching one.
const YAW_MIN_CORRECTION = 4 * Math.PI / 180; // smaller turns are pose asymmetry
const YAW_MIN_GAIN = 0.08;                    // symmetry gain over the current X axis

// k-th smallest value (reorders the list).
function selectNth(list, k) {
  let lo = 0, hi = list.length - 1;
  while (hi > lo) {
    const pivot = list[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (list[i] < pivot) i++;
      while (list[j] > pivot) j--;
      if (i <= j) { const t = list[i]; list[i++] = list[j]; list[j--] = t; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else break;
  }
  return list[k];
}

// → score(angle): fraction of occupied surface cells whose mirror (across the
// plane with horizontal normal at `angle` from +X toward +Z) is also occupied.
function mirrorScorer(pts, minY, cell) {
  const n = pts.length, m = n >> 1;
  const X = new Float64Array(n), Z = new Float64Array(n), IY = new Int32Array(n);
  let y1 = 0;
  for (let i = 0; i < n; i++) {
    X[i] = pts[i][0]; Z[i] = pts[i][2];
    const iy = IY[i] = Math.max(0, Math.min(2047, Math.round((pts[i][1] - minY) / cell)));
    if (iy > y1) y1 = iy;
  }
  const us = new Float64Array(n), ws = new Float64Array(n), order = new Float64Array(n), IU = new Int32Array(n), IW = new Int32Array(n), K = new Int32Array(n);
  const clamp = v => (v > 1023 ? 1023 : v < -1023 ? -1023 : v);
  return angle => {
    const nx = Math.cos(angle), nz = Math.sin(angle);
    let wSum = 0;
    for (let i = 0; i < n; i++) {
      us[i] = X[i] * nx + Z[i] * nz;
      ws[i] = Z[i] * nx - X[i] * nz;
      wSum += ws[i];
    }
    order.set(us);
    const upper = selectNth(order, m);
    let uCenter = upper;
    if (n % 2 === 0) { let lower = -Infinity; for (let i = 0; i < m; i++) if (order[i] > lower) lower = order[i]; uCenter = (lower + upper) / 2; }
    const wCenter = wSum / n;
    let w0 = Infinity, w1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const iw = IW[i] = clamp(Math.round((ws[i] - wCenter) / cell));
      if (iw < w0) w0 = iw; if (iw > w1) w1 = iw;
    }
    let best = 0;
    // Plane on a cell border (cell k mirrors to −1−k) or through a cell centre
    // (k mirrors to −k): the true plane rarely falls on just one of them.
    for (let centred = 0; centred < 2; centred++) {
      let u0 = Infinity, u1 = -Infinity;
      for (let i = 0; i < n; i++) {
        const iu = IU[i] = clamp(Math.floor((us[i] - uCenter) / cell + 0.5 * centred));
        if (iu < u0) u0 = iu; if (iu > u1) u1 = iu;
      }
      // Occupied cells on a dense grid (a Set of keys for far-flung outliers).
      const du = u1 - u0 + 1, dw = w1 - w0 + 1, size = du * dw * (y1 + 1);
      let occupied = 0, mirrored = 0;
      if (size <= 32_000_000) {
        if (mirrorGrid.length < size) mirrorGrid = new Uint8Array(size); else mirrorGrid.fill(0, 0, size);
        const g = mirrorGrid;
        for (let i = 0; i < n; i++) { const k = ((IY[i] * dw) + (IW[i] - w0)) * du + (IU[i] - u0); if (!g[k]) { g[k] = 1; K[occupied++] = i; } }
        const flip = centred ? 0 : -1;
        for (let c = 0; c < occupied; c++) {
          const i = K[c], mu = flip - IU[i];
          if (mu >= u0 && mu <= u1 && g[((IY[i] * dw) + (IW[i] - w0)) * du + (mu - u0)]) mirrored++;
        }
      } else {
        const key = (iu, iw, iy) => ((iu + 1024) * 2048 + (iw + 1024)) * 2048 + iy;
        const cells = new Set();
        for (let i = 0; i < n; i++) cells.add(key(IU[i], IW[i], IY[i]));
        for (const k of cells) {
          const iy = k % 2048, rest = (k - iy) / 2048;
          const iw = rest % 2048 - 1024, iu = (rest - rest % 2048) / 2048 - 1024;
          if (cells.has(key((centred ? 0 : -1) - iu, iw, iy))) mirrored++;
        }
        occupied = cells.size;
      }
      best = Math.max(best, mirrored / occupied);
    }
    return best;
  };
}
let mirrorGrid = new Uint8Array(0);

// Yaw that maps the body's lateral (mirror-normal) axis onto X, or 0 when the
// mesh is already lateral along X or carries no clear symmetry.
function detectMirrorYaw(pts, minY, height, { least = YAW_MIN_CORRECTION, snap = 2 * Math.PI / 180 } = {}) {
  const deg = Math.PI / 180;
  const cell = height / 56;
  const score = mirrorScorer(pts, minY, cell);
  let best = 0, bestScore = -1;
  for (let d = 0; d < 180; d += 4) {
    const s = score(d * deg);
    if (s > bestScore) { best = d * deg; bestScore = s; }
  }
  // Thin legs match only within a degree or so and can fall between two of
  // those steps. A blurred copy has wide peaks: its best ones are tried too.
  let wide = [];
  if (bestScore < 0.8) {
    const blurred = mirrorScorer(pts.length > 16000 ? pts.filter((_, i) => i % 3 === 0) : pts, minY, 2.6 * cell);
    wide = Array.from({ length: 45 }, (_, i) => blurred(4 * i * deg));
  }
  const starts = wide.map((v, i) => [v, 4 * i * deg]).filter(([v], i) => v >= wide[(i + 44) % 45] && v >= wide[(i + 1) % 45])
    .sort((a, b) => b[0] - a[0]).slice(0, 2).map(([, at]) => at).filter(at => Math.abs(at - best) > 0.5 * deg);
  for (const start of [best, ...starts]) {
    let own = start, ownScore = start === best ? bestScore : score(start);
    for (const step of [1, 0.25]) {
      const center = own;
      for (let k = -3; k <= 3; k++) {
        if (!k) continue;
        const s = score(center + k * step * deg);
        if (s > ownScore) { own = center + k * step * deg; ownScore = s; }
      }
    }
    if (ownScore > bestScore) { best = own; bestScore = ownScore; }
  }
  // The normal is an axis: fold into (−90°, 90°] and snap near-cardinal turns.
  let yaw = Math.atan2(Math.sin(2 * best), Math.cos(2 * best)) / 2;
  if (yaw <= -Math.PI / 2 + 1e-9) yaw += Math.PI;
  for (const cardinal of [-90, 0, 90]) if (Math.abs(yaw - cardinal * deg) < snap) yaw = cardinal * deg;
  if (yaw === -Math.PI / 2) yaw = Math.PI / 2;
  const baseline = score(0);
  // Flat geometry (cards, planar test meshes) mirrors trivially across its own
  // plane; a body is always thick along its lateral axis.
  const spread = pts.map(p => p[0] * Math.cos(yaw) + p[2] * Math.sin(yaw)).sort((a, b) => a - b);
  const thick = spread[Math.floor(0.98 * (spread.length - 1))] - spread[Math.floor(0.02 * (spread.length - 1))] >= 0.05 * height;
  const correct = thick && Math.abs(yaw) >= least && bestScore - baseline >= YAW_MIN_GAIN;
  return { yaw: correct ? yaw : 0, correct, score: bestScore, baseline };
}

const quatMul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const quatConjugate = q => [-q[0], -q[1], -q[2], q[3]];
const yawQuat = yaw => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
function quatMatrix([x, y, z, w]) {
  return Float64Array.from([
    1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0,
    2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0,
    2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0,
    0, 0, 0, 1,
  ]);
}

// Rotate the whole document about the world origin through its root nodes
// (exact for any root TRS: R·T·Q·S = T(R·t)·(R·Q)·S). Skin-space transforms
// derived from the old joint worlds are updated in place to stay consistent.
function rotateScene(doc, q, skinXforms = new Map()) {
  const parents = buildParentMap(doc);
  const m = quatMatrix(q);
  for (const node of doc.getRoot().listNodes()) {
    if (parents.has(node)) continue;
    node.setTranslation(transformPoint(m, node.getTranslation()));
    node.setRotation(quatMul(q, node.getRotation()));
  }
  for (const [node, xf] of skinXforms) skinXforms.set(node, mat4Mul(m, xf));
}

function rotateJoints(joints, q) {
  if (!joints || !q || Math.abs(q[3]) >= 1 - 1e-12) return joints;
  const m = quatMatrix(q);
  return Object.fromEntries(Object.entries(joints).map(([name, p]) => [name, transformPoint(m, p)]));
}

// Mirror match across the plane normal to world axis `axis` (through the
// median): fraction of occupied cells whose mirror is also occupied.
function axisMirrorScore(pts, axis, cell) {
  const [a, b] = [0, 1, 2].filter(k => k !== axis);
  const center = median(pts.map(p => p[axis]));
  let ca = 0, cb = 0;
  for (const p of pts) { ca += p[a]; cb += p[b]; }
  ca /= pts.length; cb /= pts.length;
  const clamp = v => Math.max(-1023, Math.min(1023, v));
  const key = (iu, ia, ib) => ((iu + 1024) * 2048 + (ia + 1024)) * 2048 + (ib + 1024);
  let best = 0;
  for (const centred of [0, 1]) {
    const cells = new Set();
    for (const p of pts) {
      cells.add(key(clamp(Math.floor((p[axis] - center) / cell + 0.5 * centred)),
        clamp(Math.round((p[a] - ca) / cell)), clamp(Math.round((p[b] - cb) / cell))));
    }
    let mirrored = 0;
    for (const k of cells) {
      const ib = k % 2048, rest = (k - ib) / 2048, ia = rest % 2048, iu = (rest - ia) / 2048 - 1024;
      if (cells.has(key((centred ? 0 : -1) - iu, ia - 1024, ib - 1024))) mirrored++;
    }
    best = Math.max(best, mirrored / cells.size);
  }
  return best;
}

// Which way is up? Bodies are thinnest front-to-back; of the two remaining
// axes the lateral one is mirror-symmetric (left↔right) and the height one
// is not (head↔feet). Feet sit at the end with a gap between the legs, else
// the end without the arm span. Exports lying on their back, front or side,
// or upside down, get the quarter/half turn that stands them on +Y. Null
// when the mesh already stands up or the reading is not clearly humanoid.
function detectUpAxis(pts) {
  const extent = [0, 1, 2].map(k => {
    const v = pts.map(p => p[k]);
    return percentileOf(v, 0.98) - percentileOf(v, 0.02);
  });
  const order = [0, 1, 2].sort((i, j) => extent[i] - extent[j]);
  const depth = order[0];
  if (!(extent[depth] < 0.75 * extent[order[1]])) return null;
  const [a, b] = [0, 1, 2].filter(k => k !== depth);
  const cell = Math.max(extent[a], extent[b]) / 56;
  const sa = axisMirrorScore(pts, a, cell), sb = axisMirrorScore(pts, b, cell);
  const lateral = sa >= sb ? a : b, height = lateral === a ? b : a;
  if (Math.max(sa, sb) < 0.6 || Math.abs(sa - sb) < 0.08 || extent[height] < 0.8 * Math.max(...extent)) return null;
  const along = pts.map(p => p[height]);
  const lo = percentileOf(along, 0.01), hi = percentileOf(along, 0.99), length = hi - lo;
  const center = median(pts.map(p => p[lateral]));
  const endStats = fromHigh => {
    const reach = p => fromHigh ? hi - p[height] : p[height] - lo;
    let rows = 0, gaps = 0;
    for (let f = 0.08; f < 0.35; f += 0.03) {
      const band = pts.filter(p => reach(p) >= f * length && reach(p) < (f + 0.03) * length);
      if (band.length < 8) continue;
      rows++;
      const middle = band.some(p => Math.abs(p[lateral] - center) < 0.02 * length);
      const left = band.some(p => p[lateral] - center > 0.03 * length);
      const right = band.some(p => center - p[lateral] > 0.03 * length);
      if (!middle && left && right) gaps++;
    }
    const near = pts.filter(p => reach(p) >= 0.12 * length && reach(p) < 0.28 * length).map(p => p[lateral]);
    return { gap: rows ? gaps / rows : 0, spread: near.length >= 8 ? percentileOf(near, 0.95) - percentileOf(near, 0.05) : 0 };
  };
  const high = endStats(true), low = endStats(false);
  let headAtHigh;
  if (Math.abs(high.gap - low.gap) >= 0.3) headAtHigh = low.gap > high.gap;
  else if (Math.max(high.spread, low.spread) > 1.25 * Math.min(high.spread, low.spread)) headAtHigh = high.spread > low.spread;
  else return null;
  const label = `${headAtHigh ? '+' : '-'}${'XYZ'[height]}`;
  if (height === 1) {
    if (headAtHigh) return null; // standing
    // Upside down: half turn about the depth axis.
    const axis = [0, 0, 0];
    axis[depth] = 1;
    return { q: [axis[0], axis[1], axis[2], 0], label };
  }
  const up = [0, 0, 0];
  up[height] = headAtHigh ? 1 : -1;
  // Quarter turn about up × Y takes the body's up onto +Y.
  const axis = vec3Normalize([-up[2], 0, up[0]]);
  const half = Math.sin(Math.PI / 4);
  return { q: [axis[0] * half, axis[1] * half, axis[2] * half, Math.cos(Math.PI / 4)], label };
}

/**
 * Turn the document so the body stands along +Y with its lateral axis on X,
 * facing +Z. A standing mesh already lateral along X is left untouched (its ±Z
 * facing keeps the existing handling). Returns the applied rotation; joints
 * map back with rotateJoints(joints, quatConjugate(rotation)).
 */
function canonicalizeFacing(doc, skinXforms, bodyMeshes, options = {}) {
  const none = { applied: false, rotation: [0, 0, 0, 1], yawDegrees: 0, upAxis: '+Y' };
  if (options.autoOrient === false) return { ...none, reason: 'disabled' };
  // A prop has no front: it stays the way it was made.
  if (options.bodyPlan === 'object') return { ...none, reason: 'object' };
  let pts = collectWorldVertices(doc, skinXforms, bodyMeshes, 40000);
  if (pts.length < 64) return none;
  let rotation = [0, 0, 0, 1], upAxis = '+Y';
  const steps = []; // applied scene rotations, in order (cache replay)
  const creature = isCreaturePlan(options.bodyPlan);
  let reader = null;
  const walks = q => {
    reader ??= planReader(doc, skinXforms, { ...options, autoOrient: false });
    return !!reader('humanoid', q, true)?.walks;
  };
  {
    let lying = options.tip || (!creature ? detectUpAxis(pts) : options.tip === null ? null : creatureTip(doc, skinXforms, options));
    // Nobody who already stands on two legs is turned upside down.
    if (lying && !options.tip && !creature && lying.label === '-Y') {
      const stands = turn => [0, Math.PI / 2].some(yaw => walks(quatMul(yawQuat(yaw), turn)));
      if (stands([0, 0, 0, 1]) && !stands(lying.q)) lying = null;
    }
    if (lying) {
      rotateScene(doc, lying.q, skinXforms);
      reader = null;
      steps.push(lying.q);
      rotation = lying.q;
      upAxis = lying.label;
      const m = quatMatrix(lying.q);
      pts = pts.map(p => transformPoint(m, p));
    }
  }
  let minY = Infinity, maxY = -Infinity;
  for (const p of pts) { if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1]; }
  if (!(maxY - minY > 0)) return none;
  const mirror = creature ? creatureYaw(pts, minY, maxY - minY) : detectMirrorYaw(pts, minY, maxY - minY);
  const symmetry = +mirror.score.toFixed(3), baseline = +mirror.baseline.toFixed(3);
  if (!creature && (mirror.correct || baseline < 0.55)) {
    // Two legs side by side under two arms settle it when the gear a person
    // carries spoils the symmetry.
    const yaw = mirror.correct ? mirror.yaw : 0;
    if (!walks(yawQuat(yaw))) {
      if (yaw && walks(yawQuat(0))) mirror.correct = false;
      else if (walks(yawQuat(yaw + Math.PI / 2))) Object.assign(mirror, { correct: true, yaw: yaw + Math.PI / 2 });
    }
  }
  if (!mirror.correct && upAxis === '+Y') return { ...none, symmetry: baseline };
  let yaw = mirror.correct ? mirror.yaw : 0;
  if (yaw) {
    rotateScene(doc, yawQuat(yaw), skinXforms);
    steps.push(yawQuat(yaw));
    rotation = quatMul(yawQuat(yaw), rotation);
  }
  let bounds;
  try {
    bounds = computeWorldBounds(doc, skinXforms, bodyMeshes);
  } catch (_) {
    // Strips/points (orientGLB skips geometry preparation): sampled bounds.
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const p of collectWorldVertices(doc, skinXforms, bodyMeshes, 40000)) {
      for (let k = 0; k < 3; k++) { if (p[k] < min[k]) min[k] = p[k]; if (p[k] > max[k]) max[k] = p[k]; }
    }
    bounds = { min, max };
  }
  // Lateral is X now; a mesh that is being turned anyway finishes the turn to
  // the +Z facing the controller and animation libraries expect.
  // Creatures find their head end from the whole body (guessCreature).
  if (!creature && detectForwardZ(doc, bounds, skinXforms, bodyMeshes) < 0) {
    rotateScene(doc, yawQuat(Math.PI), skinXforms);
    steps.push(yawQuat(Math.PI));
    rotation = quatMul(yawQuat(Math.PI), rotation);
    yaw += Math.PI;
  }
  return describeOrientation({ rotation, yaw, upAxis, symmetry, baseline, steps });
}

function describeOrientation({ rotation, yaw, upAxis, symmetry, baseline, steps }) {
  yaw = Math.atan2(Math.sin(yaw), Math.cos(yaw));
  const yawDegrees = +(yaw * 180 / Math.PI).toFixed(2);
  // Original facing = R⁻¹·(+Z). ASCII labels: sent as an HTTP header.
  const f = transformPoint(quatMatrix(quatConjugate(rotation)), [0, 0, 1]);
  const dominant = f.findIndex(v => Math.abs(v) > 0.9995);
  const facing = dominant >= 0 ? `${f[dominant] > 0 ? '+' : '-'}${'XYZ'[dominant]}`
    : `${(Math.atan2(f[0], f[2]) * 180 / Math.PI).toFixed(1)} deg from +Z`;
  console.log(`[autorig] Mesh faced ${facing}${upAxis !== '+Y' ? ` lying with up ${upAxis}` : ''} (mirror symmetry ${baseline} → ${symmetry}) — rotated upright facing +Z.`);
  return { applied: true, rotation, yawDegrees, facing, upAxis, symmetry, baseline, steps };
}

// Lateral axis of an animal. Low, long bodies need a grid that follows their
// length, and a body posed off its mirror plane (a coiled snake, a turned
// fish) is laid out along its longest horizontal axis instead.
function creatureYaw(pts, minY, height) {
  let x0 = 0, z0 = 0;
  for (const p of pts) { x0 += p[0] / pts.length; z0 += p[2] / pts.length; }
  let xx = 0, zz = 0, xz = 0, reach = 0;
  for (const p of pts) {
    const x = p[0] - x0, z = p[2] - z0;
    xx += x * x; zz += z * z; xz += x * z; reach = Math.max(reach, Math.hypot(x, z));
  }
  // Slim legs side by side need the plane to within a degree.
  const mirror = detectMirrorYaw(pts, minY, Math.max(height, reach), { least: Math.PI / 180, snap: 0.8 * Math.PI / 180 });
  const middle = (xx + zz) / 2, spread = Math.hypot((xx - zz) / 2, xz);
  const clear = mirror.correct && mirror.score > 0.4; // a body in curves has no mirror plane, only chance matches
  if (clear || mirror.baseline > 0.62 || middle - spread <= 0 || (middle + spread) / (middle - spread) < 5) return mirror;
  // Principal direction (x, z) = (sin a, cos a) turned onto Z.
  const a = Math.atan2(2 * xz, zz - xx) / 2;
  if (Math.abs(a) < YAW_MIN_CORRECTION) return { yaw: 0, correct: false, score: mirror.score, baseline: mirror.baseline };
  return { yaw: -a, correct: true, score: mirror.score, baseline: mirror.baseline };
}

// Half turn of a voxel solid about the vertical axis through the origin.
function turnVoxels(vox) {
  const { nx, ny, nz, cell, origin } = vox, grid = new Uint8Array(vox.grid.length);
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    grid[nx - 1 - x + nx * (y + ny * (nz - 1 - z))] = vox.grid[x + nx * (y + ny * z)];
  }
  return { ...vox, grid, origin: [-(origin[0] + nx * cell), origin[1], -(origin[2] + nz * cell)] };
}

// Legs that brush each other or the belly look different on every voxel grid,
// so two grids must agree on the plan; when they do not, more grids vote.
function agreedPlan(classifyOn) {
  const seen = [96, 72].map(classifyOn).filter(Boolean);
  if (seen.length < 2 || (seen[0].plan === seen[1].plan && Math.max(seen[0].certainty, seen[1].certainty) > 0.6)) return seen.sort((a, b) => b.certainty - a.certainty)[0] || null;
  for (const cells of [120, 84]) { const more = classifyOn(cells); if (more) seen.push(more); }
  // Seeing limbs says more than not seeing them.
  const votes = {}, weight = c => c.certainty * (c.plan === 'serpent' || c.plan === 'fish' || c.plan === 'object' ? 0.6 : 1);
  for (const c of seen) votes[c.plan] = (votes[c.plan] || 0) + weight(c);
  const plan = Object.keys(votes).reduce((a, c) => (votes[c] > votes[a] ? c : a));
  const best = seen.filter(c => c.plan === plan).sort((a, b) => b.certainty - a.certainty)[0];
  return { ...best, certainty: Math.min(best.certainty, 0.4 + 0.5 * votes[plan] / seen.reduce((a, c) => a + weight(c), 0)) };
}

// Frames a body may have been saved in, by the axis its back points along.
// Z up is what most 3D programs use, and what an export without conversion keeps.
const QUARTER = Math.SQRT1_2;
const TIPS = [
  { q: [-QUARTER, 0, 0, QUARTER], label: '+Z' }, { q: [QUARTER, 0, 0, QUARTER], label: '-Z' },
  { q: [0, 0, QUARTER, QUARTER], label: '+X' }, { q: [0, 0, -QUARTER, QUARTER], label: '-X' },
  { q: [0, 0, 1, 0], label: '-Y' },
];
const onItsLegs = seen => !!seen?.legs?.length && ['quadruped', 'bird', 'multiped'].includes(seen.plan) && seen.certainty >= 0.75;

// Reads the body plan of a transformed copy: classify(selection, turn, quick).
function planReader(doc, skinXforms, options) {
  const parents = buildParentMap(doc), cache = new Map();
  return (selection, up = null, quick = false) => {
    const bodyMeshes = selectBodyMeshes(doc, skinXforms, { ...options, bodyPlan: selection });
    let pts = collectWorldVertices(doc, skinXforms, bodyMeshes, 40000);
    if (pts.length < 64) return null;
    let rotation = [0, 0, 0, 1];
    if (up) { rotation = up; const m = quatMatrix(up); pts = pts.map(p => transformPoint(m, p)); }
    if (options.autoOrient !== false) {
      let minY = Infinity, maxY = -Infinity;
      for (const p of pts) { if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1]; }
      if (!(maxY - minY > 0)) return null;
      const { yaw } = creatureYaw(pts, minY, maxY - minY);
      if (yaw) rotation = quatMul(yawQuat(yaw), rotation);
    }
    const read = q => {
      const m = quatMatrix(q), transforms = new Map();
      for (const node of doc.getRoot().listNodes()) {
        if (node.getMesh()) transforms.set(node, mat4Mul(m, skinXforms.get(node) || worldMatrixOf(node, parents, cache)));
      }
      const bounds = computeWorldBounds(doc, transforms, bodyMeshes);
      const size = [0, 1, 2].map(k => bounds.max[k] - bounds.min[k]);
      const classifyOn = cells => {
        const vox = voxelizeSolid(doc, transforms, bounds, cells, bodyMeshes), structure = vox && analyzeStructure(vox, bounds);
        return structure && classifyBody(structure);
      };
      const seen = quick ? classifyOn(72) : agreedPlan(classifyOn);
      return { size, seen: seen && { ...seen, flat: size[1] < 0.5 * Math.max(size[0], size[2]) } };
    };
    const { size, seen } = read(rotation);
    // Things carried on one side spoil the mirror plane of a person, and the
    // span of the arms gets taken for the length of the body.
    if (options.autoOrient !== false && size[1] > 0.6 * size[2] && seen && !seen.walks && !seen.made && !onItsLegs(seen)) {
      const across = read(quatMul(yawQuat(Math.PI / 2), rotation)).seen;
      if (across?.walks) return across;
    }
    return seen;
  };
}

/**
 * The turn that puts an animal back on its feet, or null when it already
 * looks like what it is said to be. A limbless body only tells lying from
 * standing on end.
 */
function creatureTip(doc, skinXforms, options) {
  const plan = options.bodyPlan;
  if (plan === 'object' || options.autoOrient === false) return null;
  const classify = planReader(doc, skinXforms, options);
  const limbless = plan === 'fish' || plan === 'serpent', fits = seen => seen?.plan === plan && (limbless || onItsLegs(seen));
  const quick = classify(plan, null, true);
  if (!quick || fits(quick)) return null;
  const asIs = classify(plan);
  if (fits(asIs)) return null;
  if (limbless) {
    const { min, max } = computeWorldBounds(doc, skinXforms, selectBodyMeshes(doc, skinXforms, options));
    if (max[1] - min[1] < 1.5 * Math.max(max[0] - min[0], max[2] - min[2])) return null;
    return classify(plan, TIPS[0].q)?.plan === plan ? TIPS[0] : null;
  }
  let best = null;
  for (const tip of TIPS) {
    const seen = classify(plan, tip.q);
    if (!fits(seen) || (asIs?.plan === plan && seen.certainty < asIs.certainty + 0.15)) continue;
    if (tip === TIPS[0]) return tip;
    if (!best || seen.certainty > best.certainty) best = { tip, certainty: seen.certainty };
  }
  return best?.tip || null;
}

/**
 * Which body plan does the mesh have? Works on transformed copies, so the
 * document keeps its frame. A lying person or animal is stood up before
 * deciding; an animal's `tip` says how.
 */
function detectPlan(doc, skinXforms, options = {}) {
  const classify = planReader(doc, skinXforms, options);
  const seen = classify('auto');
  if (!seen) return { plan: 'humanoid', certainty: 0, reason: 'too little geometry to tell' };
  if (seen.plan !== 'humanoid' && seen.certainty < 0.9 && options.autoOrient !== false) {
    const people = selectBodyMeshes(doc, skinXforms, { ...options, bodyPlan: 'humanoid' });
    const lying = detectUpAxis(collectWorldVertices(doc, skinXforms, people, 40000));
    const standing = lying && classify('humanoid', lying.q);
    if (standing?.plan === 'humanoid' && standing.certainty >= 0.9) return standing;
  }
  // Lying face down, a person rests on hands and toes like on four legs.
  const prone = seen.flat && (seen.plan === 'quadruped' || seen.plan === 'bird');
  if ((prone || !onItsLegs(seen)) && !seen.made && options.autoOrient !== false) {
    // Seen from above, a spider spreads its legs like a person.
    const person = seen.plan === 'humanoid' && seen.certainty >= 0.9;
    const tipped = person && classify('auto', TIPS[0].q, true)?.plan !== 'multiped' ? null : classify('auto', TIPS[0].q);
    const sure = onItsLegs(tipped) && (tipped.certainty >= 0.85 || seen.certainty <= 0.5);
    if (!onItsLegs(seen) && sure && (!person || tipped.plan === 'multiped')) return { ...tipped, tip: TIPS[0] };
    if (tipped?.walks && seen.plan !== 'humanoid') return { ...tipped, tip: TIPS[0] };
    if (tipped?.swims && !person && !onItsLegs(seen) && !seen.swims) return { ...tipped, tip: TIPS[0] };
  }
  return { ...seen, tip: null };
}

export function guessJointsFromBounds({ min, max }, forwardZ = 1) {
  const H = max[1] - min[1];
  const groundY = min[1];
  const cx = (min[0] + max[0]) / 2;
  const cz = (min[2] + max[2]) / 2;
  const halfW = Math.max((max[0] - min[0]) / 2, 0.3 * H);

  const y = f => groundY + f * H;
  const J = (x, yy, z) => [cx + x, yy, cz + z];

  const shoulderY = y(0.80);
  const joints = {
    Hips: J(0, y(0.53), 0),
    Spine: J(0, y(0.58), 0),
    Spine1: J(0, y(0.66), 0),
    Spine2: J(0, y(0.74), 0),
    Neck: J(0, y(0.85), 0),
    Head: J(0, y(0.89), 0),

    LeftShoulder: J(0.10 * halfW * forwardZ, shoulderY, 0),
    LeftArm: J(0.24 * halfW * forwardZ, shoulderY, 0),
    LeftForeArm: J(0.58 * halfW * forwardZ, shoulderY, 0),
    LeftHand: J(0.88 * halfW * forwardZ, shoulderY, 0),

    RightShoulder: J(-0.10 * halfW * forwardZ, shoulderY, 0),
    RightArm: J(-0.24 * halfW * forwardZ, shoulderY, 0),
    RightForeArm: J(-0.58 * halfW * forwardZ, shoulderY, 0),
    RightHand: J(-0.88 * halfW * forwardZ, shoulderY, 0),

    LeftUpLeg: J(0.06 * H * forwardZ, y(0.50), 0),
    LeftLeg: J(0.06 * H * forwardZ, y(0.27), 0),
    LeftFoot: J(0.06 * H * forwardZ, y(0.06), 0),
    LeftToeBase: J(0.06 * H * forwardZ, y(0.02), 0.10 * H * forwardZ),

    RightUpLeg: J(-0.06 * H * forwardZ, y(0.50), 0),
    RightLeg: J(-0.06 * H * forwardZ, y(0.27), 0),
    RightFoot: J(-0.06 * H * forwardZ, y(0.06), 0),
    RightToeBase: J(-0.06 * H * forwardZ, y(0.02), 0.10 * H * forwardZ),
  };
  return { joints, height: H, bounds: { min, max } };
}

// ── Vertex-based joint refinement ────────────────────────────────────────────
// The bounds guess assumes ideal T-pose proportions. Real meshes vary: A-poses,
// wide stances, hunched spines, big heads. Analyze the actual vertex cloud and
// override the bounds guess where the measurement is reliable.
function collectWorldVertices(doc, skinXforms = new Map(), bodyMeshes = null, maxVerts = 200000) {
  const parentMap = buildParentMap(doc);
  const cache = new Map();
  const pts = [];
  let total = 0;
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    if (bodyMeshes && !bodyMeshes.has(mesh)) continue;
    for (const prim of mesh.listPrimitives()) {
      total += (prim.getAttribute('POSITION')?.getCount()) || 0;
    }
  }
  const stride = Math.max(1, Math.ceil(total / maxVerts));
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    if (bodyMeshes && !bodyMeshes.has(mesh)) continue;
    const world = skinXforms.get(node) || worldMatrixOf(node, parentMap, cache);
    for (const prim of mesh.listPrimitives()) {
      const arr = prim.getAttribute('POSITION')?.getArray();
      if (!arr) continue;
      for (let i = 0; i < arr.length; i += 3 * stride) {
        pts.push(transformPoint(world, [arr[i], arr[i + 1], arr[i + 2]]));
      }
    }
  }
  return pts;
}

function percentileOf(values, q) {
  const s = Float64Array.from(values).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))];
}

function median(values) {
  if (!values.length) return NaN;
  const s = Float64Array.from(values).sort(); // numeric typed sort: same order, no comparator
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function centroidOf(pts) {
  if (!pts.length) return null;
  const c = [0, 0, 0];
  for (const p of pts) { c[0] += p[0]; c[1] += p[1]; c[2] += p[2]; }
  return [c[0] / pts.length, c[1] / pts.length, c[2] / pts.length];
}

/**
 * Refine the bounds-based guess using the vertex cloud.
 * Detects: body centerline, crotch height (leg/torso split), per-leg X offset,
 * shoulder height, hand positions (works for T- and A-poses), head centroid.
 * Falls back to the bounds guess for anything that can't be measured reliably.
 */
// ── Front silhouette profile ─────────────────────────────────────────────────
// Triangles rasterized onto the X-Y plane (rows of H/240). For every row, the
// half-width of the solid run through the body centreline: the torso below
// the armpits, the arm span where the arms attach, the neck above the
// shoulders. Rasterizing triangles (not vertices) keeps sparse low-poly and
// dense scanned meshes equivalent.
function frontSilhouetteProfile(doc, skinXforms, bodyMeshes, { min, max }, cx, rows = 240) {
  const H = max[1] - min[1];
  if (!(H > 0) || !Number.isFinite(cx)) return null;
  const cell = H / rows, cols = 2 * rows + 1, center = rows;
  const grid = new Uint8Array(cols * (rows + 1));
  const parentMap = buildParentMap(doc);
  const cache = new Map();
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh || (bodyMeshes && !bodyMeshes.has(mesh))) continue;
    const world = skinXforms.get(node) || worldMatrixOf(node, parentMap, cache);
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION')?.getArray();
      if (!pos || prim.getMode() !== 4) continue;
      const count = pos.length / 3;
      const px = new Float32Array(count), py = new Float32Array(count);
      for (let v = 0; v < count; v++) {
        const p = transformPoint(world, [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]]);
        px[v] = (p[0] - cx) / cell + center;
        py[v] = (p[1] - min[1]) / cell;
      }
      const indices = prim.getIndices()?.getArray();
      const triCount = Math.floor((indices ? indices.length : count) / 3);
      for (let t = 0; t < triCount; t++) {
        const a = indices ? indices[t * 3] : t * 3, b = indices ? indices[t * 3 + 1] : t * 3 + 1, c = indices ? indices[t * 3 + 2] : t * 3 + 2;
        const x0 = Math.max(0, Math.floor(Math.min(px[a], px[b], px[c]))), x1 = Math.min(cols - 1, Math.floor(Math.max(px[a], px[b], px[c])));
        const y0 = Math.max(0, Math.floor(Math.min(py[a], py[b], py[c]))), y1 = Math.min(rows, Math.floor(Math.max(py[a], py[b], py[c])));
        const area = (px[b] - px[a]) * (py[c] - py[a]) - (px[c] - px[a]) * (py[b] - py[a]);
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          if (x0 === x1 || y0 === y1 || Math.abs(area) < 1e-9) { grid[y * cols + x] = 1; continue; }
          const sx = x + 0.5, sy = y + 0.5;
          const w0 = ((px[b] - sx) * (py[c] - sy) - (px[c] - sx) * (py[b] - sy)) / area;
          const w1 = ((px[c] - sx) * (py[a] - sy) - (px[a] - sx) * (py[c] - sy)) / area;
          if (w0 >= -0.05 && w1 >= -0.05 && 1 - w0 - w1 >= -0.05) grid[y * cols + x] = 1;
        }
      }
    }
  }
  // Half-width of the centreline run per row (H units); 0 = empty centre.
  const halfRun = new Float32Array(rows + 1);
  for (let y = 0; y <= rows; y++) {
    if (!grid[y * cols + center]) continue;
    let l = center, r = center;
    while (l > 0 && grid[y * cols + l - 1]) l--;
    while (r < cols - 1 && grid[y * cols + r + 1]) r++;
    halfRun[y] = (r - l + 1) / 2 / rows;
  }
  return { rows, halfRun };
}

// Landmarks read off the profile (heights as fractions of H): torso width,
// armpit (where the arms join the run), shoulder top (where the run narrows
// to the neck), neck pinch (narrowest row just above), crotch (highest row
// with an empty centre below the pelvis).
function profileLandmarks(profile) {
  if (!profile) return null;
  const { rows, halfRun } = profile;
  const rowOf = f => Math.max(0, Math.min(rows, Math.floor(f * rows)));
  const span = (a, b) => { const out = []; for (let r = rowOf(a); r <= rowOf(b); r++) if (halfRun[r] > 0) out.push(halfRun[r]); return out; };
  const torso = span(0.5, 0.7);
  if (torso.length < 6) return null;
  const torsoW = percentileOf(torso, 0.25);
  let armpit = null;
  for (let r = rowOf(0.55); r <= rowOf(0.9); r++) if (halfRun[r] > 1.6 * torsoW) { armpit = r / rows; break; }
  if (armpit === null) return null;
  const below = span(armpit - 0.06, armpit - 0.01);
  const chestW = below.length ? median(below) : torsoW;
  let shoulderTop = null;
  for (let r = rowOf(armpit); r <= rows; r++) if (halfRun[r] < 0.6 * chestW) { shoulderTop = r / rows; break; }
  if (shoulderTop === null || shoulderTop > 0.97) return null;
  let pinch = shoulderTop, pinchW = Infinity;
  for (let r = rowOf(shoulderTop); r <= rowOf(Math.min(0.99, shoulderTop + 0.07)); r++) {
    // Highest row of the narrowest plateau (the neck runs up to the skull).
    if (halfRun[r] > 0 && halfRun[r] <= pinchW + 0.5 / rows) { if (halfRun[r] < pinchW) pinchW = halfRun[r]; pinch = (r + 0.5) / rows; }
  }
  let crotch = null;
  for (let r = rowOf(Math.min(0.62, armpit - 0.1)); r >= rowOf(0.15); r--) if (halfRun[r] === 0) { crotch = (r + 1) / rows; break; }
  const pelvis = crotch !== null ? span(crotch, crotch + 0.12) : [];
  return { torsoW, chestW, armpit, shoulderTop, pinch, crotch, hipW: pelvis.length ? Math.max(...pelvis) : null };
}

export function guessJointsFromMesh(verts, bounds, forwardZ = 1, profile = null) {
  const base = guessJointsFromBounds(bounds, forwardZ);
  if (!verts || verts.length < 300) return base;
  const { min, max } = bounds;
  const H = max[1] - min[1];
  const groundY = min[1];
  const joints = base.joints;
  const fingerTips = {};

  // Body centerline from medians — robust against asymmetric props/capes
  const cx = median(verts.map(p => p[0]));
  const cz = median(verts.map(p => p[2]));
  const yf = p => (p[1] - groundY) / H; // normalized height of a vertex

  // ── Crotch: highest band where the body splits into two legs ──────────────
  // A bin is "split" when both sides are occupied but the centerline is empty.
  const BINS = 80;
  const binOf = p => Math.min(BINS - 1, Math.max(0, Math.floor(yf(p) * BINS)));
  const bins = Array.from({ length: BINS }, () => ({ n: 0, center: 0, left: [], right: [], sumZ: 0 }));
  for (const p of verts) {
    const b = bins[binOf(p)];
    b.n++; b.sumZ += p[2];
    const dx = p[0] - cx;
    if (Math.abs(dx) < 0.025 * H) b.center++;
    else if (dx > 0) b.left.push(dx);
    else b.right.push(-dx);
  }
  let crotchY = null;
  const lo = Math.floor(0.15 * BINS), hi = Math.floor(0.62 * BINS);
  for (let b = lo; b <= hi; b++) {
    const bin = bins[b];
    if (bin.n < 8) continue;
    const split = bin.center === 0 && bin.left.length >= 3 && bin.right.length >= 3;
    if (split) crotchY = groundY + ((b + 1) / BINS) * H; // top of the split band
  }
  // Armour panels, long coats and disconnected accessories can create a false
  // center gap around the knees. A humanoid crotch below 36% of total height is
  // not a useful anatomical measurement; retain the proportion-based fallback.
  if (crotchY !== null && crotchY < groundY + 0.36 * H) crotchY = null;

  // ── Skirt / robe / dress / coat fallback ──────────────────────────────────
  // A garment fills the centerline so the split test never fires and the legs
  // would default to the bounds guess (often wrong). Detect the garment by its
  // silhouette: a robe FLARES — lower bins are markedly wider than the waist.
  // When two feet still poke out below the hem they give a real leg X offset;
  // otherwise fall back to anatomical defaults. Crotch is placed at the waist
  // (where the width starts flaring) so UpLeg roots sit inside the garment.
  let skirtMode = false, skirtLegDX = null;
  if (crotchY === null) {
    const widthAt = b => {
      const bin = bins[b];
      if (!bin || bin.n < 8) return null;
      const all = bin.left.concat(bin.right);
      return all.length ? median(all) : null;
    };
    // Hem = widest lower-body bin; waist = narrowest bin above the hem.
    let hemB = -1, hemW = -1;
    for (let b = lo; b <= Math.floor(0.45 * BINS); b++) {
      const w = widthAt(b);
      if (w !== null && w > hemW) { hemW = w; hemB = b; }
    }
    let waistB = -1, waistW = Infinity;
    for (let b = (hemB >= 0 ? hemB : lo); b <= hi; b++) {
      const w = widthAt(b);
      if (w !== null && w < waistW) { waistW = w; waistB = b; }
    }
    // Flare ratio: a real skirt is clearly wider at the hem than the waist.
    if (hemB >= 0 && waistB > hemB && hemW > 1.35 * waistW && hemW > 0.10 * H) {
      skirtMode = true;
      crotchY = groundY + ((waistB) / BINS) * H - 0.02 * H;
      // Try to read leg X from feet sticking out below the hem (lowest bins).
      for (let b = 0; b < lo; b++) {
        const bin = bins[b];
        if (bin && bin.center === 0 && bin.left.length >= 3 && bin.right.length >= 3) {
          const l = median(bin.left), r = median(bin.right);
          const m = (l + r) / 2;
          if (Number.isFinite(m)) { skirtLegDX = Math.min(Math.max(m, 0.03 * H), 0.12 * H); break; }
        }
      }
      console.log('[autorig] Skirt/robe silhouette detected — estimating legs from waist + hem.');
    }
  }

  if (crotchY !== null) {
    const hipsY = Math.min(crotchY + 0.05 * H, groundY + 0.62 * H);
    const upLegY = Math.min(crotchY + 0.015 * H, hipsY - 0.02 * H);
    const ankleY = joints.LeftFoot[1];
    const kneeY = (upLegY + ankleY) / 2;

    // Per-leg X offset measured halfway down the legs
    const midLegBin = bins[Math.max(0, Math.floor(((crotchY - groundY) / H) * BINS * 0.5))];
    let legDX = 0.06 * H;
    if (skirtMode && skirtLegDX !== null) {
      legDX = skirtLegDX; // measured from feet below the hem
    } else if (!skirtMode && midLegBin && midLegBin.left.length >= 3 && midLegBin.right.length >= 3) {
      const l = median(midLegBin.left), r = median(midLegBin.right);
      const m = (l + r) / 2;
      if (Number.isFinite(m)) legDX = Math.min(Math.max(m, 0.03 * H), 0.15 * H);
    }

    for (const [side, sgn] of [['Left', 1], ['Right', -1]]) {
      const sgnAdjusted = sgn * forwardZ;
      joints[side + 'UpLeg'] = [cx + sgnAdjusted * legDX, upLegY, cz];
      joints[side + 'Leg'] = [cx + sgnAdjusted * legDX, kneeY, cz];
      joints[side + 'Foot'] = [cx + sgnAdjusted * legDX, ankleY, cz];
      joints[side + 'ToeBase'] = [cx + sgnAdjusted * legDX, joints[side + 'ToeBase'][1], cz + 0.10 * H * forwardZ];
    }
    joints.Hips = [cx, hipsY, cz];
  }

  // ── Arms: lateral extremes above the waist (T-pose and A-pose) ────────────
  const upperVerts = verts.filter(p => yf(p) > 0.45);
  let spanL = 0, spanR = 0;
  for (const p of upperVerts) {
    const dx = p[0] - cx;
    if (dx > spanL) spanL = dx;
    else if (-dx > spanR) spanR = -dx;
  }
  // Torso half width: capped fraction of arm span so armpit estimates stay sane
  const tw = Math.min(0.16 * H, 0.45 * Math.min(spanL, spanR));
  const armsDetected = spanL > 0.20 * H && spanR > 0.20 * H && tw > 0.05 * H;

  let shoulderY = joints.LeftArm[1];
  if (armsDetected) {
    // Shoulder height: vertices just outside the torso = upper-arm root
    const rootYs = upperVerts
      .filter(p => { const a = Math.abs(p[0] - cx); return a > 1.05 * tw && a < 1.6 * tw && yf(p) > 0.55; })
      .map(p => p[1]);
    if (rootYs.length >= 10) {
      shoulderY = Math.min(Math.max(median(rootYs), groundY + 0.70 * H), groundY + 0.88 * H);
    }

    // Hands: centroid of the outermost 8% of each arm span (any arm angle)
    const handL = centroidOf(upperVerts.filter(p => (p[0] - cx) > 0.92 * spanL));
    const handR = centroidOf(upperVerts.filter(p => (cx - p[0]) > 0.92 * spanR));
    if (handL && handR) {
      for (const [side, sgn] of [['Left', 1], ['Right', -1]]) {
        const sgnAdjusted = sgn * forwardZ;
        const shoulder = [cx + sgnAdjusted * 0.4 * tw, shoulderY, cz];
        const arm = [cx + sgnAdjusted * tw, shoulderY, cz];
        // The outer silhouette is the fingertip, not the wrist. Place Hand at
        // the anatomical wrist (~78% shoulder-to-tip), leaving real space for
        // palm and finger chains instead of extending them outside the mesh.
        const tip = (sgnAdjusted > 0 ? handL : handR).slice();
        const hand = [
          arm[0] + (tip[0] - arm[0]) * 0.78,
          arm[1] + (tip[1] - arm[1]) * 0.78,
          arm[2] + (tip[2] - arm[2]) * 0.78,
        ];
        const fore = [(arm[0] + hand[0]) / 2, (arm[1] + hand[1]) / 2, (arm[2] + hand[2]) / 2];
        joints[side + 'Shoulder'] = shoulder;
        joints[side + 'Arm'] = arm;
        joints[side + 'ForeArm'] = fore;
        joints[side + 'Hand'] = hand;
        fingerTips[side] = tip;
      }
    }
  }

  // ── Neck = narrowest band between the shoulders and the top ───────────────
  // Anatomy, not a fixed fraction: the body has a clear width minimum at the
  // neck (torso/shoulders widen below it, the skull widens above it). This is
  // what makes big-headed/cartoon and stylised meshes work — the head can be
  // 25% of the body and the neck is still found at the true pinch, instead of
  // shoulderY + a constant offset that buries the head and neck.
  const widthBins = Array.from({ length: BINS }, () => ({ minX: Infinity, maxX: -Infinity, n: 0 }));
  for (const p of verts) {
    const b = widthBins[binOf(p)];
    if (p[0] < b.minX) b.minX = p[0];
    if (p[0] > b.maxX) b.maxX = p[0];
    b.n++;
  }
  const widthAtBin = b => (widthBins[b]?.n >= 4 ? widthBins[b].maxX - widthBins[b].minX : NaN);
  // Search band: from just above the shoulders up to near the top.
  const shoulderFrac = (shoulderY - groundY) / H;
  const neckLo = Math.min(BINS - 2, Math.max(1, Math.floor((shoulderFrac + 0.02) * BINS)));
  const neckHi = Math.min(BINS - 1, Math.floor(0.95 * BINS));
  let neckBin = -1, neckW = Infinity;
  for (let b = neckLo; b <= neckHi; b++) {
    const w = widthAtBin(b);
    if (Number.isFinite(w) && w < neckW) { neckW = w; neckBin = b; }
  }
  let neckY;
  if (neckBin >= 0) {
    neckY = groundY + ((neckBin + 0.5) / BINS) * H;
  } else {
    neckY = Math.min(shoulderY + 0.05 * H, groundY + 0.90 * H); // fallback
  }
  // Clamp so the neck can't collapse onto the shoulders or shoot past the top.
  neckY = Math.min(Math.max(neckY, shoulderY + 0.02 * H), groundY + 0.93 * H);

  const hipsY2 = joints.Hips[1];
  const spineZ = f => {
    const b = bins[Math.min(BINS - 1, Math.max(0, Math.floor(((f - groundY) / H) * BINS)))];
    return b && b.n >= 8 ? b.sumZ / b.n : cz; // follow hunched spines
  };
  const lerpY = t => hipsY2 + (neckY - hipsY2) * t;
  joints.Spine = [cx, lerpY(0.28), spineZ(lerpY(0.28))];
  joints.Spine1 = [cx, lerpY(0.55), spineZ(lerpY(0.55))];
  joints.Spine2 = [cx, lerpY(0.82), spineZ(lerpY(0.82))];
  joints.Neck = [cx, neckY, spineZ(neckY)];

  // ── Head = centroid of the skull blob ABOVE the neck ──────────────────────
  // Everything above the neck pinch is the head; its centroid is the head joint
  // regardless of skull size. This lifts the head marker to the real head
  // centre on cartoon proportions instead of pinning it just above the neck.
  const headPts = verts.filter(p => p[1] > neckY + 0.01 * H);
  const headC = centroidOf(headPts);
  const headY = headC
    ? Math.min(Math.max(headC[1], neckY + 0.03 * H), groundY + 0.98 * H)
    : Math.min(neckY + 0.05 * H, groundY + 0.97 * H);
  joints.Head = [cx, headY, headC ? (headC[2] + cz) / 2 : cz];

  // Shoulders sit just below the neck. If the width-based shoulder estimate
  // landed well under the neck (common on big-headed meshes where the torso
  // width search is polluted by the wide skull), lift the arm/shoulder chain to
  // a sane clavicle height so arms don't droop down the ribcage.
  const minShoulderY = neckY - 0.10 * H;
  if (armsDetected && shoulderY < minShoulderY) {
    const lift = minShoulderY - shoulderY;
    for (const side of ['Left', 'Right']) {
      for (const part of ['Shoulder', 'Arm']) {
        if (joints[side + part]) joints[side + part][1] += lift;
      }
      // Raise the forearm/elbow by half the lift so the arm line stays straight.
      if (joints[side + 'ForeArm']) joints[side + 'ForeArm'][1] += lift * 0.5;
    }
    shoulderY = minShoulderY;
  }

  // Re-anchor shoulders to Spine2 height sanity (clavicles sit below the neck)
  for (const side of ['Left', 'Right']) {
    joints[side + 'Shoulder'][1] = Math.min(joints[side + 'Shoulder'][1], neckY - 0.01 * H);
  }

  // Quality flags: when these fail the mesh is likely NOT in an upright
  // T/A-pose and the caller should try the pose-independent topology pass.
  // ── Silhouette-landmark placement ─────────────────────────────────────────
  // Offsets calibrated on nine Mixamo-rigged characters (T/A-pose, arms down,
  // armour, robes): heights hang off the shoulder top (where the profile
  // narrows to the neck), which predicts the pelvis better than the crotch or
  // any fixed fraction of the height; Mixamo places Head at the skull base and
  // Neck at the neck base, with the spine joints at 0.20/0.433/0.70 between.
  const landmarks = profileLandmarks(profile);
  if (landmarks) {
    const lm = landmarks;
    const yAt = f => groundY + f * H;
    const back = -forwardZ; // joints sit behind the surface centre
    const medianZ = (filter, fallback) => {
      const zs = verts.filter(filter).map(p => p[2]);
      return zs.length >= 4 ? median(zs) : fallback;
    };
    const neckY = yAt(lm.shoulderTop - 0.020);
    const hipsY = yAt(lm.shoulderTop - 0.284);
    if (hipsY > groundY + 0.25 * H && neckY - hipsY > 0.12 * H) {
      // Feet first: heel→toe extent per side gives the ankle, and a standing
      // pelvis sits 2.5% of the height in front of the ankles (props and
      // bellies skew any vertex median).
      const feet = {};
      for (const [side, sgn] of [['Left', 1], ['Right', -1]]) {
        const s = sgn * forwardZ;
        const footPts = verts.filter(p => s * (p[0] - cx) > 0.005 * H && p[1] < groundY + 0.06 * H);
        if (footPts.length < 4) continue;
        const zs = footPts.map(p => p[2] * forwardZ);
        const heel = Math.min(...zs) * forwardZ, toe = Math.max(...zs) * forwardZ;
        feet[side] = { x: median(footPts.map(p => p[0])), heel, toe, ankleZ: heel + 0.24 * (toe - heel) };
      }
      const hipsZ = feet.Left && feet.Right
        ? (feet.Left.ankleZ + feet.Right.ankleZ) / 2 + forwardZ * 0.025 * H
        : joints.Hips[2];
      joints.Hips = [cx, hipsY, hipsZ];
      const neckZ = medianZ(p => Math.abs(p[0] - cx) < 0.05 * H && Math.abs(p[1] - neckY) < 0.02 * H, joints.Neck[2]) + back * 0.031 * H;
      const spineAt = t => [cx, hipsY + (neckY - hipsY) * t, hipsZ + (neckZ - hipsZ) * t];
      joints.Spine = spineAt(0.20);
      joints.Spine1 = spineAt(0.433);
      joints.Spine2 = spineAt(0.70);
      joints.Neck = [cx, neckY, neckZ];
      const topY = groundY + H;
      const headY = Math.min(Math.max((yAt(lm.pinch + 0.003) + neckY + 0.27 * (topY - neckY)) / 2, neckY + 0.02 * H), topY - 0.04 * H);
      joints.Head = [cx, headY, medianZ(p => Math.abs(p[0] - cx) < 0.06 * H && p[1] > headY, joints.Head[2]) + back * 0.042 * H];

      // Legs: hip sockets just below Hips, ankle and ball of the foot from the
      // heel→toe extent of each foot.
      const upLegY = hipsY - 0.029 * H;
      const upLegLat = (lm.hipW ? (0.467 * lm.hipW + 0.053) / 2 : 0.053) * H;
      for (const [side, sgn] of [['Left', 1], ['Right', -1]]) {
        const s = sgn * forwardZ;
        const onSide = p => s * (p[0] - cx) > 0.005 * H;
        const foot = feet[side] || { x: joints[side + 'Foot'][0], heel: hipsZ - forwardZ * 0.05 * H, toe: hipsZ + forwardZ * 0.12 * H };
        const footX = foot.x, heel = foot.heel, toe = foot.toe;
        const footY = groundY + 0.058 * H;
        joints[side + 'UpLeg'] = [cx + s * upLegLat, upLegY, hipsZ];
        const kneeY = (upLegY + footY) / 2;
        const kneeX = joints[side + 'Leg'][0];
        joints[side + 'Leg'] = [kneeX, kneeY, medianZ(p => onSide(p) && Math.abs(p[0] - kneeX) < 0.06 * H && Math.abs(p[1] - kneeY) < 0.03 * H, joints[side + 'Leg'][2])];
        joints[side + 'Foot'] = [footX, footY, heel + 0.24 * (toe - heel)];
        joints[side + 'ToeBase'] = [footX, groundY + 0.009 * H, heel + 0.69 * (toe - heel)];
      }

      // Arms: socket under the shoulder top at the chest width, clavicle a
      // third of the way in, elbow just short of halfway to the wrist.
      if (armsDetected) {
        const armY = yAt(lm.shoulderTop - 0.052);
        const armLat = ((lm.chestW + 0.007 + 0.106) / 2) * H;
        const armZ = hipsZ + back * 0.024 * H;
        for (const [side, sgn] of [['Left', 1], ['Right', -1]]) {
          const s = sgn * forwardZ;
          const arm = [cx + s * armLat, armY, armZ];
          const tip = fingerTips[side];
          const hand = tip ? arm.map((v, k) => v + (tip[k] - v) * 0.78) : joints[side + 'Hand'];
          joints[side + 'Shoulder'] = [cx + s * 0.325 * armLat, armY + 0.018 * H, armZ];
          joints[side + 'Arm'] = arm;
          joints[side + 'ForeArm'] = arm.map((v, k) => v + (hand[k] - v) * 0.484);
          joints[side + 'Hand'] = hand;
        }
      }
    }
  }
  return { joints, height: H, bounds, fingerTips, landmarks, flags: { crotch: crotchY !== null, arms: armsDetected, skirt: skirtMode } };
}

// ── Pose-independent topology pass (voxel curve-skeleton) ───────────────────
// For meshes NOT in an upright T/A-pose the height-slicing heuristics above
// fail. Body topology, however, is pose-invariant: five extremities (head,
// hands, feet) joined to a torso. This pass voxelizes the mesh, builds a
// geodesic graph over the solid voxels, finds the extremities by farthest-
// point sampling, classifies limbs by centerline thickness, and places the
// Mixamo joints along the limb centerlines.

function voxelizeSolid(doc, skinXforms, bounds, N = 64, bodyMeshes = null) {
  const { min, max } = bounds;
  const extent = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const cell = Math.max(...extent) / N;
  if (!(cell > 0)) return null;
  const nx = Math.ceil(extent[0] / cell) + 4;
  const ny = Math.ceil(extent[1] / cell) + 4;
  const nz = Math.ceil(extent[2] / cell) + 4;
  const origin = [min[0] - 2 * cell, min[1] - 2 * cell, min[2] - 2 * cell];
  const grid = new Uint8Array(nx * ny * nz); // 0 empty, 1 solid, 2 outside
  const idxOf = (x, y, z) => x + nx * (y + ny * z);
  const [ox, oy, oz] = origin;
  const mark = (px, py, pz) => {
    const x = Math.floor((px - ox) / cell), y = Math.floor((py - oy) / cell), z = Math.floor((pz - oz) / cell);
    if (x >= 0 && y >= 0 && z >= 0 && x < nx && y < ny && z < nz) grid[x + nx * (y + ny * z)] = 1;
  };

  // Rasterize triangle surfaces (subdivide until edges fit inside a voxel)
  const parentMap = buildParentMap(doc);
  const matCache = new Map();
  const limit2 = (cell * 0.85) ** 2;
  let S = new Float64Array(9 * 64); // corners still to rasterize
  let budget = 4_000_000;
  let trianglesTotal = 0, trianglesDone = 0;
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    if (bodyMeshes && !bodyMeshes.has(mesh)) continue;
    const world = skinXforms.get(node) || worldMatrixOf(node, parentMap, matCache);
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION')?.getArray();
      if (!pos) continue;
      const ind = prim.getIndices()?.getArray();
      const triCount = ind ? ind.length / 3 : pos.length / 9;
      trianglesTotal += triCount;
      // Float32 like the baked vertex data: the topology solid and the geodesic
      // solid (after the bake) are then the same grid and can be shared.
      const count = pos.length / 3, P = new Float32Array(pos.length);
      for (let v = 0; v < count; v++) {
        const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
        for (let k = 0; k < 3; k++) P[v * 3 + k] = world[k] * x + world[4 + k] * y + world[8 + k] * z + world[12 + k];
      }
      for (let t = 0; t < triCount && budget > 0; t++) {
        let top = 0;
        for (let c = 0; c < 3; c++) { const v = 3 * (ind ? ind[t * 3 + c] : t * 3 + c); for (let k = 0; k < 3; k++) S[top++] = P[v + k]; }
        while (top && budget-- > 0) {
          const r2 = S[--top], r1 = S[--top], r0 = S[--top], q2 = S[--top], q1 = S[--top], q0 = S[--top], p2 = S[--top], p1 = S[--top], p0 = S[--top];
          mark(p0, p1, p2); mark(q0, q1, q2); mark(r0, r1, r2);
          const e0 = (q0 - p0) * (q0 - p0) + (q1 - p1) * (q1 - p1) + (q2 - p2) * (q2 - p2);
          const e1 = (r0 - q0) * (r0 - q0) + (r1 - q1) * (r1 - q1) + (r2 - q2) * (r2 - q2);
          const e2 = (p0 - r0) * (p0 - r0) + (p1 - r1) * (p1 - r1) + (p2 - r2) * (p2 - r2);
          if (e0 > limit2 || e1 > limit2 || e2 > limit2) {
            const a0 = (p0 + q0) / 2, a1 = (p1 + q1) / 2, a2 = (p2 + q2) / 2;
            const b0 = (q0 + r0) / 2, b1 = (q1 + r1) / 2, b2 = (q2 + r2) / 2;
            const c0 = (r0 + p0) / 2, c1 = (r1 + p1) / 2, c2 = (r2 + p2) / 2;
            if (top + 36 > S.length) { const wider = new Float64Array(S.length * 2); wider.set(S); S = wider; }
            S[top++] = p0; S[top++] = p1; S[top++] = p2; S[top++] = a0; S[top++] = a1; S[top++] = a2; S[top++] = c0; S[top++] = c1; S[top++] = c2;
            S[top++] = a0; S[top++] = a1; S[top++] = a2; S[top++] = q0; S[top++] = q1; S[top++] = q2; S[top++] = b0; S[top++] = b1; S[top++] = b2;
            S[top++] = c0; S[top++] = c1; S[top++] = c2; S[top++] = b0; S[top++] = b1; S[top++] = b2; S[top++] = r0; S[top++] = r1; S[top++] = r2;
            S[top++] = a0; S[top++] = a1; S[top++] = a2; S[top++] = b0; S[top++] = b1; S[top++] = b2; S[top++] = c0; S[top++] = c1; S[top++] = c2;
          }
        }
        if (!top) trianglesDone++;
      }
    }
  }

  // Interior fill with morphological closing: real-world meshes are rarely
  // watertight (open necks, eye sockets), so a naive outside flood leaks in
  // and the body stays hollow — killing the depth field and inflating all
  // geodesics onto the surface. Dilate the shell 2 voxels, flood the outside
  // over the dilated grid, then take interior = unreached ∧ not part of the
  // dilated ring (so the silhouette is not fattened).
  // Conservative dilation: only fill cells with ≥2 solid 6-neighbours. The
  // rim of a hole (neck, eye socket) is curved and qualifies; the flat 1–2
  // cell gap between two parallel surfaces (feet, legs, arm/torso) has only
  // one solid neighbour per cell and is preserved.
  const dil = grid.slice(), nxy = nx * ny;
  for (let pass = 0; pass < 2; pass++) {
    const src = dil.slice();
    for (let z = 1; z < nz - 1; z++) for (let y = 1; y < ny - 1; y++) {
      const row = nx * (y + ny * z);
      for (let i = row + 1, end = row + nx - 1; i < end; i++) {
        if (!src[i] && src[i - 1] + src[i + 1] + src[i - nx] + src[i + nx] + src[i - nxy] + src[i + nxy] >= 2) dil[i] = 1;
      }
    }
  }
  const outside = new Uint8Array(grid.length);
  const queue = new Int32Array(nx * ny * nz);
  let qh = 0, qt = 0;
  const pushOut = (i) => { if (!dil[i] && !outside[i]) { outside[i] = 1; queue[qt++] = i; } };
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) { pushOut(idxOf(0, y, z)); pushOut(idxOf(nx - 1, y, z)); }
  for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) { pushOut(idxOf(x, 0, z)); pushOut(idxOf(x, ny - 1, z)); }
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) { pushOut(idxOf(x, y, 0)); pushOut(idxOf(x, y, nz - 1)); }
  while (qh < qt) {
    const i = queue[qh++];
    const x = i % nx, y = ((i / nx) | 0) % ny, z = (i / (nx * ny)) | 0;
    if (x > 0) pushOut(i - 1);
    if (x < nx - 1) pushOut(i + 1);
    if (y > 0) pushOut(i - nx);
    if (y < ny - 1) pushOut(i + nx);
    if (z > 0) pushOut(i - nx * ny);
    if (z < nz - 1) pushOut(i + nx * ny);
  }
  let solid = 0;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === 1) { solid++; continue; } // original shell
    if (outside[i]) { grid[i] = 0; continue; }
    // Unreached cell: true interior — but drop the OUTER dilated ring (cells
    // touching the outside) so the silhouette is not fattened by the closing.
    if (dil[i]) {
      const x = i % nx, y = ((i / nx) | 0) % ny, z = (i / (nx * ny)) | 0;
      const touchesOut =
        (x > 0 && outside[i - 1]) || (x < nx - 1 && outside[i + 1]) ||
        (y > 0 && outside[i - nx]) || (y < ny - 1 && outside[i + nx]) ||
        (z > 0 && outside[i - nx * ny]) || (z < nz - 1 && outside[i + nx * ny]);
      if (touchesOut) { grid[i] = 0; continue; }
    }
    grid[i] = 1; solid++;
  }
  // The subdivision budget bounds the time on huge or very coarse meshes; when
  // it runs out the remaining triangles are missing from the solid (reported).
  const rasterized = trianglesTotal ? trianglesDone / trianglesTotal : 1;
  if (rasterized < 1) console.warn(`[autorig] Voxel budget reached: ${(100 * rasterized).toFixed(1)}% of triangles rasterized.`);
  return { grid, nx, ny, nz, origin, cell, solid, idxOf, truncated: rasterized < 1, rasterized };
}

function neighbours26({ nx, ny }) {
  const list = new Int32Array(26);
  let n = 0;
  for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy || dz) list[n++] = dx + nx * (dy + ny * dz);
  return list;
}

// Multi-source BFS over solid voxels (26-conn); returns Int32 distances (-1
// unreachable) and parent pointers for path reconstruction.
function voxelBFS(vox, sources) {
  const { grid } = vox, around = neighbours26(vox);
  const dist = new Int32Array(grid.length).fill(-1);
  const parent = new Int32Array(grid.length).fill(-1);
  const queue = new Int32Array(vox.solid + 1);
  let qh = 0, qt = 0;
  for (const s of sources) if (grid[s] === 1 && dist[s] < 0) { dist[s] = 0; queue[qt++] = s; }
  while (qh < qt) {
    const i = queue[qh++], next = dist[i] + 1;
    for (let k = 0; k < 26; k++) { // the solid never touches the border of its grid
      const j = i + around[k];
      if (grid[j] === 1 && dist[j] < 0) { dist[j] = next; parent[j] = i; queue[qt++] = j; }
    }
  }
  return { dist, parent };
}

/**
 * Pose-independent joint guess. Returns { joints, height, bounds, confidence,
 * method:'topology' } or null when the topology cannot be resolved.
 */
export function guessJointsFromTopology(doc, skinXforms, bounds, forwardZ = 1, bodyMeshes = null, ctx = null) {
  // 96³: fine enough that touching thighs/arms don't fuse prematurely. The
  // solid is kept on ctx for the geodesic weights and the marker checks.
  const vox = ctx?.vox || voxelizeSolid(doc, skinXforms, bounds, 96, bodyMeshes);
  if (ctx) ctx.vox = vox;
  if (!vox || vox.solid < 500) return null;
  const { grid, nx, ny, origin, cell } = vox;
  const worldOf = (i) => {
    const x = i % nx, y = ((i / nx) | 0) % ny, z = (i / (nx * ny)) | 0;
    return [origin[0] + (x + 0.5) * cell, origin[1] + (y + 0.5) * cell, origin[2] + (z + 0.5) * cell];
  };

  // Depth field: geodesic distance to the surface — thickness of the body
  const shell = [];
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] !== 1) continue;
    const x = i % nx, y = ((i / nx) | 0) % ny, z = (i / (nx * ny)) | 0;
    const nbr = [i - 1, i + 1, i - nx, i + nx, i - nx * ny, i + nx * ny];
    const edge = x === 0 || y === 0 || z === 0 || x === nx - 1 || y === ny - 1 || z === (grid.length / (nx * ny)) - 1 ||
      nbr.some(j => grid[j] !== 1);
    if (edge) shell.push(i);
  }
  const depth = voxelBFS(vox, shell).dist;

  // Tree root must sit in the torso. The deepest voxel is NOT safe (a big
  // skull can out-thicken the belly). Instead: take the graph diameter
  // (always extremity↔extremity, e.g. hand↔hand or foot↔head) — its geodesic
  // midpoint always lies in the torso.
  let seed = -1, bestD = -1;
  for (let i = 0; i < grid.length; i++) if (grid[i] === 1 && depth[i] > bestD) { bestD = depth[i]; seed = i; }
  if (seed < 0) return null;
  const argmaxDist = (d) => { let e = -1, b = -1; for (let i = 0; i < d.length; i++) if (d[i] > b) { b = d[i]; e = i; } return e; };
  const a = argmaxDist(voxelBFS(vox, [seed]).dist);
  const fromA = voxelBFS(vox, [a]);
  const bEnd = argmaxDist(fromA.dist);
  const diamPath = [];
  for (let i = bEnd; i >= 0; i = fromA.parent[i]) diamPath.push(i);
  const root = diamPath[Math.floor(diamPath.length / 2)];
  const fromRoot = voxelBFS(vox, [root]);

  // Extremities: farthest-point sampling on geodesic distance
  const picks = [];
  let minDist = Int32Array.from(fromRoot.dist);
  for (let k = 0; k < 6; k++) {
    let e = -1, dBest = -1;
    for (let i = 0; i < grid.length; i++) if (grid[i] === 1 && minDist[i] > dBest) { dBest = minDist[i]; e = i; }
    // Real extremities sit at least a limb's length apart geodesically;
    // closer peaks are spurs on the same blob (ears, hair, fingers).
    if (e < 0 || dBest < Math.max(8, diamPath.length * 0.18)) break;
    picks.push(e);
    const de = voxelBFS(vox, [e]).dist;
    for (let i = 0; i < grid.length; i++) if (de[i] >= 0 && de[i] < minDist[i]) minDist[i] = de[i];
  }
  if (process.env.AUTORIG_DEBUG) console.log('picks:', picks.map(p => worldOf(p).map(v => v.toFixed(2)).join(',')).join(' | '));
  if (process.env.AUTORIG_PROBE) {
    for (const probe of process.env.AUTORIG_PROBE.split(';')) {
      const [px, py, pz] = probe.split(',').map(Number);
      const x = Math.round((px - origin[0]) / cell - 0.5), y = Math.round((py - origin[1]) / cell - 0.5), z = Math.round((pz - origin[2]) / cell - 0.5);
      // nearest solid within radius 3
      let bi = -1, bd = Infinity;
      for (let dz = -3; dz <= 3; dz++) for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const i = (x + dx) + nx * ((y + dy) + ny * (z + dz));
        if (grid[i] === 1 && dx * dx + dy * dy + dz * dz < bd) { bd = dx * dx + dy * dy + dz * dz; bi = i; }
      }
      console.log(`probe ${probe}: solidNear=${bi >= 0} fromRoot=${bi >= 0 ? fromRoot.dist[bi] : '-'} minDistFinal=${bi >= 0 ? minDist[bi] : '-'}`);
    }
  }
  if (picks.length < 5) return null;

  // Path tip→root per extremity + mean centerline thickness
  const paths = picks.map(e => {
    const path = [];
    for (let i = e; i >= 0; i = fromRoot.parent[i]) path.push(i);
    const span = Math.max(1, Math.floor(path.length * 0.7));
    let th = 0;
    for (let i = 0; i < span; i++) th += depth[path[i]];
    return { tip: e, path, len: path.length, thickness: th / span };
  }).filter(p => p.len >= 6);
  if (paths.length < 5) return null;

  // Merge points: first voxel a path shares with its sibling
  const mergeOf = (pa, pb) => {
    const set = new Set(pa.path);
    for (let i = 0; i < pb.path.length; i++) if (set.has(pb.path[i])) return pb.path[i];
    return root;
  };

  // ── Classification by pair matching ────────────────────────────────────────
  // True pairs stay together far from the torso core: feet merge at the
  // crotch, hands at the chest, while the head pairs with nothing deeply.
  // Choose 5 leaves + the matching (2 pairs + 1 head) maximizing the summed
  // merge depth. Tip thickness is NOT used (boots/gloves break it).
  let cands = paths.slice(0, 6).sort((a, b) => b.len - a.len);

  // Deduplicate blob spurs first: two leaves on the SAME body part (top of
  // head vs hair tail, fingers of one hand) are geodesically close
  // tip-to-tip; real extremities sit at least two limb lengths apart.
  // Keep the longest leaf per cluster.
  const minSep = diamPath.length * 0.25;
  const used = new Array(cands.length).fill(false);
  const dedup = [];
  for (let i = 0; i < cands.length; i++) {
    if (used[i]) continue;
    const dTip = voxelBFS(vox, [cands[i].tip]).dist;
    for (let j = i + 1; j < cands.length; j++) {
      const d = dTip[cands[j].tip];
      if (process.env.AUTORIG_DEBUG) console.log(`dedup ${i}-${j}: tipDist=${d} minSep=${minSep.toFixed(0)}`);
      if (d >= 0 && d < minSep) used[j] = true; // sorted by len → keep i
    }
    dedup.push(cands[i]);
  }
  if (process.env.AUTORIG_DEBUG) {
    let maxDepth = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === 1 && depth[i] > maxDepth) maxDepth = depth[i];
    console.log(`solid=${vox.solid} maxDepth=${maxDepth} diam=${diamPath.length} rootW=${worldOf(root).map(v => v.toFixed(2))}`);
  }
  cands = dedup;
  if (cands.length < 5) return null;

  // Pair score: deep merge (limbs stay together away from the core) MINUS a
  // strong symmetry penalty — real pairs (two feet, two hands) have
  // near-equal limb segments, while head+hand pairings are very asymmetric.
  const minLimbLen = Math.max(6, diamPath.length * 0.12);
  const pairScore = (pa, pb) => {
    const m = mergeOf(pa, pb);
    const la = Math.max(1, pa.path.indexOf(m));
    const lb = Math.max(1, pb.path.indexOf(m));
    if (Math.min(la, lb) < minLimbLen) return -1000;
    return fromRoot.dist[m] - 2 * Math.abs(la - lb);
  };
  if (process.env.AUTORIG_DEBUG) {
    for (let i = 0; i < cands.length; i++) for (let j = i + 1; j < cands.length; j++) {
      const m = mergeOf(cands[i], cands[j]);
      console.log(`pair ${i}-${j}: tipI=${worldOf(cands[i].tip).map(v => v.toFixed(2))} tipJ=${worldOf(cands[j].tip).map(v => v.toFixed(2))} mergeDist=${fromRoot.dist[m]} la=${cands[i].path.indexOf(m)} lb=${cands[j].path.indexOf(m)} minLimbLen=${minLimbLen.toFixed(0)} score=${pairScore(cands[i], cands[j]).toFixed(1)}`);
    }
  }
  const MATCHINGS = [[[0, 1], [2, 3]], [[0, 2], [1, 3]], [[0, 3], [1, 2]]];
  let bestSel = null, bestScore = -Infinity;
  const subsets = cands.length <= 5 ? [cands] : cands.map((_, drop) => cands.filter((_, i) => i !== drop));
  for (const sub of subsets) {
    if (sub.length < 5) continue;
    for (let h = 0; h < 5; h++) {
      const rest = sub.filter((_, i) => i !== h);
      for (const m of MATCHINGS) {
        const score = pairScore(rest[m[0][0]], rest[m[0][1]]) + pairScore(rest[m[1][0]], rest[m[1][1]])
          + 0.05 * sub[h].len; // tie-break: prefer the longer leaf as head
        if (score > bestScore) {
          bestScore = score;
          bestSel = { head: sub[h], pairA: [rest[m[0][0]], rest[m[0][1]]], pairB: [rest[m[1][0]], rest[m[1][1]]] };
        }
      }
    }
  }
  if (!bestSel) return null;
  const head = bestSel.head;

  // Legs vs arms: pose-invariant anatomy — the arm pair merges NEAR the head
  // (chest/shoulders), the leg pair merges FAR from it (crotch). Thickness is
  // unreliable (touching calves merge early into a thin bridge).
  const mA = mergeOf(bestSel.pairA[0], bestSel.pairA[1]);
  const mB = mergeOf(bestSel.pairB[0], bestSel.pairB[1]);
  const fromHead = voxelBFS(vox, [head.tip]).dist;
  const dA = fromHead[mA] >= 0 ? fromHead[mA] : Infinity;
  const dB = fromHead[mB] >= 0 ? fromHead[mB] : Infinity;
  const [legs, arms, crotchVox, chestVox] = dA >= dB
    ? [bestSel.pairA, bestSel.pairB, mA, mB]
    : [bestSel.pairB, bestSel.pairA, mB, mA];
  const legArmSeparation = Number.isFinite(dA) && Number.isFinite(dB)
    ? Math.abs(dA - dB) / Math.max(1, diamPath.length) : 0;
  // ── Thickness-refined limb ends ─────────────────────────────────────────
  // The raw merge voxel can sit too early (touching calves/arms fuse the
  // paths below the real joint). Walk past the merge toward the root until
  // the centerline thickness reaches torso scale — that is the true limb end
  // (crotch for legs, shoulder/chest for arms).
  const limbEndIdx = (limb, mergeVox, thrDepth) => {
    let i = limb.path.indexOf(mergeVox);
    if (i < 1) i = Math.max(1, Math.floor(limb.path.length * 0.6));
    while (i < limb.path.length - 1 && depth[limb.path[i]] < thrDepth) i++;
    return i;
  };
  // Per-limb thickness over the segment up to the merge (for end thresholds)
  const segThickness = (p, mVox) => {
    let end = p.path.indexOf(mVox);
    if (end < 2) end = Math.max(2, Math.floor(p.path.length * 0.5));
    const span = Math.max(2, Math.floor(end * 0.6));
    let s = 0;
    for (let i = 0; i < span; i++) s += depth[p.path[i]];
    return s / span;
  };
  // Threshold anchored to BOTH limb thickness and torso-core depth: knees and
  // calf-contact bridges stay below it, pelvis/chest reach it.
  const coreDepth = depth[root];
  const legEnd = new Map(legs.map(l => [l, limbEndIdx(l, crotchVox, Math.max(1.7 * segThickness(l, crotchVox), 0.7 * coreDepth))]));
  const armEnd = new Map(arms.map(a => [a, limbEndIdx(a, chestVox, Math.max(1.5 * segThickness(a, chestVox), 0.55 * coreDepth))]));
  const midOf = (pa, ea, pb, eb) => {
    const A = worldOf(pa.path[ea]), B = worldOf(pb.path[eb]);
    return [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, (A[2] + B[2]) / 2];
  };
  const crotch = midOf(legs[0], legEnd.get(legs[0]), legs[1], legEnd.get(legs[1]));
  const chest = midOf(arms[0], armEnd.get(arms[0]), arms[1], armEnd.get(arms[1]));
  const headTip = worldOf(head.tip);

  // Body frame: up = crotch→head, left = up × forward
  const H = Math.max(...[0, 1, 2].map(k => bounds.max[k] - bounds.min[k]));
  const norm = (v) => { const l = Math.hypot(...v) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
  const up = norm([headTip[0] - crotch[0], headTip[1] - crotch[1], headTip[2] - crotch[2]]);
  // Forward: start from the detected facing, but if it is (near-)parallel to up
  // — e.g. a character lying on its back, up≈±Z — pick the world axis LEAST
  // aligned with up so the cross product never degenerates. Then orthogonalize.
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let fwd = [0, 0, forwardZ];
  if (Math.abs(dot(up, fwd)) > 0.9) {
    const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    fwd = axes.reduce((best, ax) => Math.abs(dot(up, ax)) < Math.abs(dot(up, best)) ? ax : best, axes[0]);
  }
  // Gram-Schmidt: remove the up component so fwd ⟂ up, then renormalize.
  const fdotu = dot(fwd, up);
  fwd = norm([fwd[0] - fdotu * up[0], fwd[1] - fdotu * up[1], fwd[2] - fdotu * up[2]]);
  const left = norm([up[1] * fwd[2] - up[2] * fwd[1], up[2] * fwd[0] - up[0] * fwd[2], up[0] * fwd[1] - up[1] * fwd[0]]);
  const sideOf = (p, ref) => (p[0] - ref[0]) * left[0] + (p[1] - ref[1]) * left[1] + (p[2] - ref[2]) * left[2];

  // Point at fraction t (0 = tip) along a limb centerline up to end index
  const limbPoint = (limb, end, t) =>
    worldOf(limb.path[Math.max(0, Math.min(end, Math.round(t * end)))]);

  const [legL, legR] = sideOf(worldOf(legs[0].tip), crotch) >= sideOf(worldOf(legs[1].tip), crotch)
    ? [legs[0], legs[1]] : [legs[1], legs[0]];
  const [armL, armR] = sideOf(worldOf(arms[0].tip), chest) >= sideOf(worldOf(arms[1].tip), chest)
    ? [arms[0], arms[1]] : [arms[1], arms[0]];

  const joints = {};
  const lerp3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  for (const [side, leg, arm] of [['Left', legL, armL], ['Right', legR, armR]]) {
    const le = legEnd.get(leg), ae = armEnd.get(arm);
    joints[side + 'ToeBase'] = limbPoint(leg, le, 0);
    joints[side + 'Foot'] = limbPoint(leg, le, 0.12);
    joints[side + 'Leg'] = limbPoint(leg, le, 0.52);   // knee
    joints[side + 'UpLeg'] = limbPoint(leg, le, 0.94);
    joints[side + 'Hand'] = limbPoint(arm, ae, 0.04);
    joints[side + 'ForeArm'] = limbPoint(arm, ae, 0.45); // elbow
    joints[side + 'Arm'] = limbPoint(arm, ae, 0.85);     // shoulder head
    joints[side + 'Shoulder'] = limbPoint(arm, ae, 0.96);
  }
  joints.Hips = lerp3(crotch, chest, 0.12);
  joints.Spine = lerp3(crotch, chest, 0.35);
  joints.Spine1 = lerp3(crotch, chest, 0.6);
  joints.Spine2 = lerp3(crotch, chest, 0.85);

  // Head chain: the neck is the thickness local minimum of the head path
  // (skull blob → thin neck → thick chest), searched over the first 70%.
  const headSearch = Math.max(3, Math.floor(head.path.length * 0.7));
  let neckIdx = Math.floor(head.path.length * 0.4);
  let neckDepth = Infinity;
  for (let i = Math.floor(head.path.length * 0.1); i < headSearch; i++) {
    if (depth[head.path[i]] < neckDepth) { neckDepth = depth[head.path[i]]; neckIdx = i; }
  }
  joints.Neck = worldOf(head.path[neckIdx]);
  joints.Head = limbPoint(head, neckIdx, 0.5); // mid-skull, above the neck

  // Confidence: a clean pair matching (no same-blob pairs forced), clear
  // geodesic separation of the REFINED crotch/chest from the head, and the
  // leg merge sitting below the arm merge along the body axis.
  let confidence = 0.5;
  if (bestScore > -100) confidence += 0.2; // both pairs were real limb pairs
  const crotchGeo = fromHead[legs[0].path[legEnd.get(legs[0])]];
  const chestGeo = fromHead[arms[0].path[armEnd.get(arms[0])]];
  const refinedSep = (crotchGeo >= 0 && chestGeo >= 0)
    ? Math.abs(crotchGeo - chestGeo) / Math.max(1, diamPath.length)
    : legArmSeparation;
  if (refinedSep > 0.08) confidence += 0.2;
  const crotchBelowChest = (crotch[0] - chest[0]) * up[0] + (crotch[1] - chest[1]) * up[1] + (crotch[2] - chest[2]) * up[2] < 0;
  if (crotchBelowChest) confidence += 0.1;
  else confidence -= 0.3;

  // Left/Right sanity: the assigned left & right feet (and hands) must sit on
  // OPPOSITE sides of the body's left axis by a clear margin. If they don't,
  // the side labeling is unreliable (degenerate left axis / wrong forward) and
  // the resulting rig would retarget mirrored — drop confidence so the slicing
  // skeleton or a manual marker pass takes over.
  const sideMarginH = 0.04 * H;
  const lrSane = (l, r, ref) => {
    const sl = sideOf(worldOf(l.tip), ref), sr = sideOf(worldOf(r.tip), ref);
    return sl - sr > sideMarginH; // L clearly on +left, R on −left
  };
  const legsLR = lrSane(legL, legR, crotch);
  const armsLR = lrSane(armL, armR, chest);
  if (!legsLR || !armsLR) confidence -= 0.25;

  return {
    joints, height: H, bounds, confidence, method: 'topology',
    debug: { extremities: picks.map(worldOf), headTip: worldOf(head.tip) },
  };
}

// Run BOTH detectors and cross-validate. The slicing pass is more precise but
// only valid for upright T/A-poses; the topology pass is pose-independent.
// They agree on standard poses — strong disagreement on hands/feet means the
// pose is non-standard and topology wins.
// topology 'auto' skips the topology pass where its result could not change
// the outcome (upright standard pose or skirt: the slicing skeleton always
// wins); 'always' runs it for the cross-check recorded on ctx.
function guessJointsAuto(doc, skinXforms, bounds, forwardZ, bodyMeshes = null, bodyPlan = 'humanoid', { topology = 'always', ctx = {} } = {}) {
  // Quadrupeds: the upright-slicing heuristics are humanoid-only. The
  // pose-independent topology pass classifies four limbs + head naturally
  // (front limbs merge near the head = arm chain, hind limbs at the pelvis =
  // leg chain); fall back to a standing-animal bounds layout.
  if (bodyPlan === 'quadruped') {
    let topo = null;
    try {
      topo = guessJointsFromTopology(doc, skinXforms, bounds, forwardZ, bodyMeshes, ctx);
    } catch (e) {
      console.warn('[autorig] Topology pass failed:', e.message);
    }
    ctx.topologyRan = true;
    ctx.topoConfidence = topo?.confidence ?? null;
    if (topo && topo.confidence >= 0.4) {
      console.log(`[autorig] Quadruped topology skeleton (confidence ${topo.confidence.toFixed(2)}).`);
      return topo;
    }
    console.log('[autorig] Quadruped topology unresolved — using bounds layout.');
    return guessQuadrupedFromBounds(bounds, forwardZ);
  }

  const verts = collectWorldVertices(doc, skinXforms, bodyMeshes);
  const profile = frontSilhouetteProfile(doc, skinXforms, bodyMeshes, bounds, median(verts.map(p => p[0])));
  const sliced = guessJointsFromMesh(verts, bounds, forwardZ, profile);
  sliced.method = sliced.flags ? 'slicing' : 'bounds';
  if (topology === 'auto' && ((sliced.flags?.crotch && sliced.flags?.arms) || sliced.flags?.skirt)) return sliced;

  let topo = null;
  try {
    topo = guessJointsFromTopology(doc, skinXforms, bounds, forwardZ, bodyMeshes, ctx);
  } catch (e) {
    console.warn('[autorig] Topology pass failed, using slicing guess:', e.message);
  }
  ctx.topologyRan = true;
  ctx.topoConfidence = topo?.confidence ?? null;
  if (!topo) return sliced;

  // Graph confidence measures path separation, not whether extremities were
  // assigned the correct anatomical roles. Reject impossible role layouts.
  const topologyPlausible = (() => {
    const j = topo.joints, H = topo.height;
    const separation = (a, b) => vec3Length(vec3Subtract(j[a], j[b]));
    return j.Head[1] >= bounds.min[1] + 0.72 * H &&
      j.Head[1] > j.Neck[1] && j.Neck[1] > j.Spine2[1] &&
      separation('LeftArm', 'RightArm') > 0.12 * H &&
      separation('LeftShoulder', 'RightShoulder') > 0.04 * H &&
      separation('LeftUpLeg', 'RightUpLeg') > 0.025 * H;
  })();
  ctx.topoPlausible = topologyPlausible;
  // Per-joint agreement of the two detectors (fraction of the height).
  if (topologyPlausible) {
    ctx.agreement = {};
    for (const name of Object.keys(BODY_HIERARCHY)) {
      if (sliced.joints[name] && topo.joints[name]) ctx.agreement[name] = vec3Length(vec3Subtract(sliced.joints[name], topo.joints[name])) / sliced.height;
    }
  }
  if (!topologyPlausible) {
    console.log('[autorig] Rejected implausible topology roles — using silhouette skeleton.');
    return sliced;
  }

  // Skirt/robe: the garment cone fuses both legs into one voxel blob, so the
  // topology pass mislabels feet/legs. The slicing silhouette analysis is
  // purpose-built for this case — trust it, never let topology override.
  if (sliced.flags?.skirt) {
    console.log('[autorig] Skirt/robe — using upright slicing skeleton (topology unreliable on garments).');
    return sliced;
  }

  const standardPose = sliced.flags?.crotch && sliced.flags?.arms;
  if (process.env.AUTORIG_DEBUG) console.log(`[autorig] standardPose=${standardPose} (crotch=${sliced.flags?.crotch} arms=${sliced.flags?.arms}) topoConf=${topo.confidence.toFixed(2)}`);
  if (!standardPose && topo.confidence >= 0.6) {
    console.log(`[autorig] Non-standard pose detected — using topology skeleton (confidence ${topo.confidence.toFixed(2)}).`);
    return topo;
  }
  if (standardPose && topo.confidence >= 0.7) {
    // Cross-check: average hand/foot disagreement between the two detectors
    const H = sliced.height;
    let disagree = 0;
    for (const n of ['LeftHand', 'RightHand', 'LeftFoot', 'RightFoot']) {
      const a = sliced.joints[n], b = topo.joints[n];
      disagree += Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    }
    disagree /= 4 * H;
    // standardPose means slicing found a clear crotch and arm span, so the mesh
    // IS upright (+Y up). Topology may only overrule it if its own skeleton is
    // upright too — when the graph root lands on the crotch (foot-head diameter
    // midpoint), the leg pair merges at depth 0 and topology misclassifies a
    // foot as the head, producing an inverted skeleton with high self-reported
    // confidence. Disagreement then means topology broke, not the pose.
    const topoUpright = topo.joints.Head[1] > topo.joints.Hips[1];
    if (process.env.AUTORIG_DEBUG) console.log(`[autorig] cross-check: topoConf=${topo.confidence.toFixed(2)} disagree=${(disagree * 100).toFixed(0)}% topoUpright=${topoUpright}`);
    if (disagree > 0.22 && topoUpright) {
      console.log(`[autorig] Detectors disagree (${(disagree * 100).toFixed(0)}% of height) — upright silhouette is reliable, using slicing skeleton.`);
      return sliced;
    }
  }
  return sliced;
}

// ── Seed markers from an existing skeleton ───────────────────────────────────
// Aliases per canonical Mixamo joint, in normalized form (lowercase, no prefix,
// no separators, no trailing _N). Covers Mixamo/Unity/UE5/generic conventions.
const SEED_ALIASES = {
  Hips: ['hips', 'pelvis', 'hip', 'root'],
  Spine: ['spine', 'spine01', 'lowerback', 'waist'],
  Spine1: ['spine1', 'spine02', 'chest'],
  Spine2: ['spine2', 'spine03', 'upperchest'],
  Neck: ['neck', 'neck01', 'necktwist01', 'necktwist'],
  Head: ['head'],
  LeftShoulder: ['leftshoulder', 'claviclel', 'shoulderl', 'lclavicle', 'leftcollar', 'lshoulder', 'collarl', 'scapulal'],
  LeftArm: ['leftarm', 'leftupperarm', 'upperarml', 'larm', 'lupperarm', 'arml'],
  LeftForeArm: ['leftforearm', 'leftlowerarm', 'lowerarml', 'forearml', 'lforearm', 'elbowl'],
  LeftHand: ['lefthand', 'handl', 'lhand', 'wristl'],
  LeftUpLeg: ['leftupleg', 'leftupperleg', 'thighl', 'lthigh', 'upperlegl', 'hipl', 'lleg'],
  LeftLeg: ['leftleg', 'leftlowerleg', 'calfl', 'shinl', 'lcalf', 'lowerlegl', 'kneel', 'lknee'],
  LeftFoot: ['leftfoot', 'footl', 'lfoot', 'anklel'],
  LeftToeBase: ['lefttoebase', 'toel', 'toebasel', 'lefttoe', 'ltoebase', 'balll', 'lball', 'ltoe0', 'ltoe', 'toes1l', 'toesl', 'ltoes'],
  RightShoulder: ['rightshoulder', 'clavicler', 'shoulderr', 'rclavicle', 'rightcollar', 'rshoulder', 'collarr', 'scapular'],
  RightArm: ['rightarm', 'rightupperarm', 'upperarmr', 'rarm', 'rupperarm', 'armr'],
  RightForeArm: ['rightforearm', 'rightlowerarm', 'lowerarmr', 'forearmr', 'rforearm', 'elbowr'],
  RightHand: ['righthand', 'handr', 'rhand', 'wristr'],
  RightUpLeg: ['rightupleg', 'rightupperleg', 'thighr', 'rthigh', 'upperlegr', 'hipr', 'rleg'],
  RightLeg: ['rightleg', 'rightlowerleg', 'calfr', 'shinr', 'rcalf', 'lowerlegr', 'kneer', 'rknee'],
  RightFoot: ['rightfoot', 'footr', 'rfoot', 'ankler'],
  RightToeBase: ['righttoebase', 'toer', 'toebaser', 'righttoe', 'rtoebase', 'ballr', 'rball', 'rtoe0', 'rtoe', 'toes1r', 'toesr', 'rtoes'],
  Tail1: ['tail1', 'tail01', 'tail', 'taila'],
  Tail2: ['tail2', 'tail02', 'tailb'],
  Tail3: ['tail3', 'tail03', 'tailc'],
};

// Finger aliases are generated to cover Mixamo/Unity canonical names,
// Character Creator/AccuRig (CC_Base_L_Index1, L_Mid1), Unreal
// (index_01_l) and Blender/Rigify suffixes. Existing artist rigs must seed
// finger markers from their bind matrices, never from geometry heuristics.
for (const side of ['Left', 'Right']) {
  const short = side === 'Left' ? 'l' : 'r';
  for (const finger of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) {
    const lower = finger.toLowerCase();
    const cc = finger === 'Middle' ? 'mid' : lower;
    for (let segment = 1; segment <= 3; segment++) {
      SEED_ALIASES[`${side}Hand${finger}${segment}`] = [
        `${side.toLowerCase()}hand${lower}${segment}`,
        `${side.toLowerCase()}${lower}${segment}`,
        `${short}${lower}${segment}`,
        `${short}${cc}${segment}`,
        `${lower}0${segment}${short}`,
        `f${lower}0${segment}${short}`,
      ];
    }
  }
}

function seedNorm(name) {
  if (!name) return '';
  let n = name.toLowerCase();
  if (n.includes(':')) n = n.split(':').pop();
  // AdvancedSkeleton / Maya center-bone suffix: Root_M, Neck_M, Tail1_M → root…
  // Stripped BEFORE the prefix pass so root_m → root (not "m" via root_ prefix).
  n = n.replace(/[_.]m$/, '');
  // VRM: J_Bip_C_Hips → hips, J_Bip_L_UpperArm → l_upperarm
  n = n.replace(/^j_?bip_?c_?/, '');
  n = n.replace(/^j_?bip_?([lr])_?/, '$1_');
  // Rig prefixes followed by an explicit separator (AccuRig cc_base_, Biped
  // bip001, Rigify def-, Source valvebiped...). \b fails before '_'.
  n = n.replace(/^(valvebiped\.?bip\d+|cc_base|mixamorig\d*|armature|bip\d+|biped|def|root|gltf_created_\d+)[:_\-. ]+/, '');
  n = n.replace(/^mixamorig\d*/, '');
  // Blender side suffix: thigh.L → thighl
  n = n.replace(/\.([lr])$/, '$1');
  n = n.replace(/_\d+$/, '');
  return n.replace(/[:_\-\.\s]/g, '');
}

// Both normalized variants of a bone name: with the trailing _N stripped (BJS
// suffix: Hips_66 → hips) and kept (meaningful index: spine_02 → spine02).
function seedNormVariants(name) {
  if (!name) return [];
  const stripped = seedNorm(name);
  const numericSuffix = String(name).match(/_(\d+)$/);
  const kept = numericSuffix
    ? seedNorm(String(name).slice(0, -numericSuffix[0].length)) + numericSuffix[1]
    : stripped;
  // spine_02 and finger_01 are authored indices, unlike Babylon's Hips_66.
  if (kept !== stripped && Object.values(SEED_ALIASES).some(aliases => aliases.includes(kept))) return [kept];
  return stripped === kept ? [stripped] : [stripped, kept];
}

function canonicalSkinJoints(doc) {
  const inferred = inferNumberedHumanoid([...new Set(doc.getRoot().listSkins().flatMap(s => s.listJoints()))]);
  if (inferred.size) return inferred;
  const worldByNorm = new Map();
  for (const skin of doc.getRoot().listSkins()) {
    for (const joint of skin.listJoints()) {
      for (const name of seedNormVariants(joint.getName())) {
        if (name && !worldByNorm.has(name)) worldByNorm.set(name, joint);
      }
    }
  }
  const seeded = {};
  for (const [canon, aliases] of Object.entries(SEED_ALIASES)) {
    for (const alias of aliases) {
      if (worldByNorm.has(alias)) { seeded[canon] = worldByNorm.get(alias); break; }
    }
  }
  applySeedChainAliases(worldByNorm, seeded);
  return new Map(Object.entries(seeded));
}

/**
 * Current default-pose world positions, using exactly the same canonical
 * mapping as adjustment so opening and applying markers is an identity operation.
 */
function seedJointsFromSkins(doc) {
  return Object.fromEntries([...canonicalSkinJoints(doc)].map(([name, node]) => [name, node.getWorldTranslation()]));
}

function applySeedChainAliases(worldByNorm, seeded) {
  // CC/AccuRig 3-bone spine (Waist→Spine01→Spine02, no spine03): align seeds
  // with the merge-time chain shift (Spine→Waist, Spine1→Spine01, Spine2→Spine02)
  // so Spine2 gets a real seed instead of a mesh guess overlapping Spine1.
  if (worldByNorm.has('waist') && worldByNorm.has('spine01') &&
      worldByNorm.has('spine02') && !worldByNorm.has('spine03')) {
    seeded.Spine = worldByNorm.get('waist');
    seeded.Spine1 = worldByNorm.get('spine01');
    seeded.Spine2 = worldByNorm.get('spine02');
  }
  // AdvancedSkeleton (Maya): Scapula = clavicle, Shoulder = upper arm. When
  // both exist the generic pass mapped Shoulder→clavicle — shift the chain.
  for (const s of ['l', 'r']) {
    if (worldByNorm.has(`scapula${s}`) && worldByNorm.has(`shoulder${s}`)) {
      const side = s === 'l' ? 'Left' : 'Right';
      seeded[`${side}Shoulder`] = worldByNorm.get(`scapula${s}`);
      seeded[`${side}Arm`] = worldByNorm.get(`shoulder${s}`);
    }
  }
  // 1-indexed spine chain with no plain "spine" (AdvancedSkeleton Spine1..3):
  // shift down one so Spine gets a real seed instead of a mesh guess.
  if (!worldByNorm.has('spine') && worldByNorm.has('spine1') &&
      worldByNorm.has('spine2') && worldByNorm.has('spine3')) {
    seeded.Spine = worldByNorm.get('spine1');
    seeded.Spine1 = worldByNorm.get('spine2');
    seeded.Spine2 = worldByNorm.get('spine3');
  }
}

// Feet on y = 0 and the pelvis over the origin (like Mixamo exports: a
// standing pelvis sits 2.5% of the height in front of the ankles), so the
// controller's root sits under the character. Translates the scene roots.
function groundAndCenter(doc, bodyMeshes, center = null) {
  const parents = buildParentMap(doc), cache = new Map();
  let minY = Infinity, maxY = -Infinity;
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh || (bodyMeshes && !bodyMeshes.has(mesh))) continue;
    const world = worldMatrixOf(node, parents, cache);
    for (const prim of mesh.listPrimitives()) {
      const arr = prim.getAttribute('POSITION')?.getArray();
      if (!arr) continue;
      for (let i = 0; i < arr.length; i += 3) {
        const y = world[1] * arr[i] + world[5] * arr[i + 1] + world[9] * arr[i + 2] + world[13];
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const H = maxY - minY;
  if (!(H > 0)) return { applied: false };
  const place = (cx, cz, size) => {
    if (Math.max(Math.abs(cx), Math.abs(minY), Math.abs(cz)) < 0.005 * size) return { applied: false };
    const offset = [-cx, -minY, -cz];
    for (const node of doc.getRoot().listNodes()) {
      if (parents.has(node)) continue;
      const t = node.getTranslation();
      node.setTranslation([t[0] + offset[0], t[1] + offset[1], t[2] + offset[2]]);
    }
    return { applied: true, offset: offset.map(v => +v.toFixed(5)), height: +H.toFixed(5) };
  };
  if (center) return place(center[0], center[2], H);
  const pts = collectWorldVertices(doc, new Map(), bodyMeshes, 60000);
  const cx = median(pts.map(p => p[0]));
  const min = [Infinity, minY, Infinity], max = [-Infinity, maxY, -Infinity];
  for (const p of pts) for (const k of [0, 2]) { if (p[k] < min[k]) min[k] = p[k]; if (p[k] > max[k]) max[k] = p[k]; }
  const forward = detectForwardZ(doc, { min, max }, new Map(), bodyMeshes);
  // Ankle of each foot from its heel→toe extent (see guessJointsFromMesh).
  const ankles = [1, -1].map(side => {
    const zs = pts.filter(p => p[1] < minY + 0.06 * H && side * (p[0] - cx) > 0.005 * H).map(p => p[2] * forward);
    if (zs.length < 8) return null;
    const heel = Math.min(...zs), toe = Math.max(...zs);
    return (heel + 0.24 * (toe - heel)) * forward;
  });
  const feet = pts.filter(p => p[1] < minY + 0.08 * H);
  const cz = ankles.every(z => z !== null)
    ? (ankles[0] + ankles[1]) / 2 + forward * 0.025 * H
    : median((feet.length >= 16 ? feet : pts).map(p => p[2]));
  return place(cx, cz, H);
}

// ── Shared analysis front half ───────────────────────────────────────────────
// Body selection, canonical facing, bounds and facing sign — replayed from the
// cache on this document (same rotations, in order) or computed.
function analysisFront(doc, skinXforms, options, selectionReport, cached, progress, needInputBounds = true) {
  const meshes = doc.getRoot().listMeshes();
  progress('select', 0.03);
  if (cached) {
    const bodyMeshes = cached.meshIds ? new Set(cached.meshIds.map(i => meshes[i])) : null;
    if (cached.meshSelection) selectionReport.meshSelection = structuredClone(cached.meshSelection);
    const inputBounds = cached.inputBounds || (needInputBounds ? computeWorldBounds(doc, skinXforms, bodyMeshes) : null);
    progress('orient', 0.06);
    for (const q of cached.orientation.steps || []) rotateScene(doc, q, skinXforms);
    return { bodyMeshes, orientation: structuredClone(cached.orientation), bounds: structuredClone(cached.bounds),
      inputBounds: inputBounds && structuredClone(inputBounds), forwardZ: cached.forwardZ };
  }
  const bodyMeshes = selectBodyMeshes(doc, skinXforms, options, selectionReport);
  const inputBounds = needInputBounds ? computeWorldBounds(doc, skinXforms, bodyMeshes) : null;
  // Analyze in the canonical frame (lateral X, facing ±Z).
  progress('orient', 0.06);
  const orientation = canonicalizeFacing(doc, skinXforms, bodyMeshes, options);
  const bounds = orientation.applied || !inputBounds ? computeWorldBounds(doc, skinXforms, bodyMeshes) : inputBounds;
  const forwardZ = detectForwardZ(doc, bounds, skinXforms, bodyMeshes);
  return { bodyMeshes, orientation, bounds, inputBounds, forwardZ };
}

// Joint analysis in the canonical frame: detectors, symmetry, fingers, tail.
// fingerSides(guess) picks the hands to analyze (default both).
function analyzeJoints(doc, skinXforms, front, layout, options, { topology = 'always', ctx = {}, fingerSides = null, progress } = {}) {
  progress?.('analyze', 0.12);
  if (isCreaturePlan(layout.bodyPlan)) return analyzeCreatureJoints(doc, skinXforms, front, layout, options, ctx);
  const guess = guessJointsAuto(doc, skinXforms, front.bounds, front.forwardZ, front.bodyMeshes, layout.bodyPlan, { topology, ctx });
  if (guess.method === 'slicing' && options.symmetrize === true) symmetrizeGuess(guess.joints);
  progress?.('fingers', 0.2);
  fitFingerJoints(doc, skinXforms, front.bodyMeshes, guess, front.forwardZ, layout, fingerSides ? fingerSides(guess) : undefined);
  return guess;
}

const NO_FINGERS = { status: 'disabled', detectedCount: 0, method: 'none', reason: 'This body plan has no hands.' };

// Creature joints from the voxel solid. A body whose head points to -Z is
// turned here, so every creature rig comes out facing +Z.
const HEAD_NAMES = /(^|[^a-z])(head|face|beak|snout|muzzle|nose|jaw|mouth|teeth|tongue|eyes?|cabeza|cara|pico|hocico|nariz|boca|ojos?)([^a-z]|$)/i;
const TAIL_NAMES = /(^|[^a-z])(tail|rump|cola|rabo)([^a-z]|$)/i;

// Parts called “head”, “beak”, “tail”… settle which end is the front: −1…1.
function namedFront(doc, skinXforms, bounds) {
  const middle = (bounds.min[2] + bounds.max[2]) / 2, half = Math.max((bounds.max[2] - bounds.min[2]) / 2, 1e-6);
  let sum = 0, count = 0;
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh || node.getSkin()) continue;
    const label = `${node.getName()} ${mesh.getName()}`.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' '), side = HEAD_NAMES.test(label) ? 1 : TAIL_NAMES.test(label) ? -1 : 0;
    if (!side) continue;
    const points = collectWorldVertices(doc, skinXforms, new Set([mesh]), 400);
    if (!points.length) continue;
    const z = points.reduce((a, p) => a + p[2], 0) / points.length;
    sum += side * Math.sign(z - middle) * Math.min(1, Math.abs(z - middle) / (0.25 * half)); count++;
  }
  return count ? sum / count : 0;
}

function analyzeCreatureJoints(doc, skinXforms, front, layout, options, ctx) {
  const vox = ctx.vox || voxelizeSolid(doc, skinXforms, front.bounds, 96, front.bodyMeshes);
  const solid = cells => (cells === 96 ? vox : voxelizeSolid(doc, skinXforms, front.bounds, cells, front.bodyMeshes));
  const found = guessCreatureOn(solid, front.bounds, layout.bodyPlan, { named: namedFront(doc, skinXforms, front.bounds) });
  ctx.vox = vox;
  const common = { fingerDetection: { Left: { ...NO_FINGERS }, Right: { ...NO_FINGERS } }, fingerTips: null };
  if (!found || found.unresolved) {
    if (layout.bodyPlan !== 'quadruped') {
      throw new Error(`Could not find a ${BODY_PLANS[layout.bodyPlan].label.toLowerCase()} in this mesh${found?.reason ? `: ${found.reason}` : ''}. Try Body plan “Automatic”.`);
    }
    // Four legs were asked for but not found: estimated proportions.
    const guess = guessQuadrupedFromBounds(front.bounds, front.forwardZ);
    addTailJoints(guess.joints, guess.height);
    return { ...guess, ...common };
  }
  let { joints } = found;
  if (found.forward < 0 && options.autoOrient !== false) {
    const half = yawQuat(Math.PI), previous = front.orientation;
    rotateScene(doc, half, skinXforms);
    front.orientation = describeOrientation({ rotation: quatMul(half, previous.rotation), upAxis: previous.upAxis || '+Y',
      yaw: (previous.yawDegrees || 0) * Math.PI / 180 + Math.PI, symmetry: previous.symmetry, baseline: previous.baseline, steps: [...(previous.steps || []), half] });
    const { min, max } = front.bounds;
    front.bounds = { min: [-max[0], min[1], -max[2]], max: [-min[0], max[1], -min[2]] };
    joints = Object.fromEntries(Object.entries(joints).map(([n, p]) => [n, [-p[0], p[1], -p[2]]]));
    ctx.vox = turnVoxels(vox);
  }
  front.forwardZ = found.forward < 0 && options.autoOrient === false ? -1 : 1;
  const { plan, detectedPlan, confidence, certainty, reason, notes, weak, scale, facing } = found;
  return { joints, height: front.bounds.max[1] - front.bounds.min[1], scale, bounds: front.bounds, method: 'creature', ...common,
    creature: { plan, detectedPlan, confidence, certainty, reason, notes, weak, facingCertainty: +facing.certainty.toFixed(2) } };
}

function cacheEntry(doc, front, selectionReport, guess, ctx) {
  const meshes = doc.getRoot().listMeshes();
  return {
    meshIds: front.bodyMeshes ? [...front.bodyMeshes].map(m => meshes.indexOf(m)) : null,
    meshSelection: selectionReport.meshSelection ? structuredClone(selectionReport.meshSelection) : null,
    orientation: structuredClone(front.orientation), bounds: structuredClone(front.bounds),
    inputBounds: front.inputBounds && structuredClone(front.inputBounds), forwardZ: front.forwardZ,
    guess: structuredClone(guess),
    ctx: { vox: ctx.vox || null, agreement: ctx.agreement || null, topoConfidence: ctx.topoConfidence ?? null,
      topologyRan: !!ctx.topologyRan, topoPlausible: ctx.topoPlausible ?? null },
  };
}

// Rotate the whole scene about the vertical axis (root transforms only).
function turnScene(doc, degrees) {
  const half = degrees * Math.PI / 360, q = [0, Math.sin(half), 0, Math.cos(half)];
  for (const scene of doc.getRoot().listScenes()) {
    for (const node of scene.listChildren()) {
      const [x, y, z] = node.getTranslation(), cos = Math.cos(half * 2), sin = Math.sin(half * 2);
      node.setTranslation([x * cos + z * sin, y, z * cos - x * sin]);
      const [bx, by, bz, bw] = node.getRotation(), [, ay, , aw] = q;
      node.setRotation([aw * bx + ay * bz, aw * by + ay * bw, aw * bz - ay * bx, aw * bw - ay * by]);
    }
  }
  return { applied: true, yawDegrees: degrees, facing: 'as asked', upAxis: 'Y', symmetry: null, baseline: null };
}

/**
 * Import-time placement for skinless meshes: stands the body up facing +Z
 * (see canonicalizeFacing), puts the feet on y = 0 and centres it over the
 * origin. Only scene-root transforms change (geometry untouched), so the
 * viewport, markers, symmetry, the controller capsule and the exported file
 * all share one frame. Rigged files are left alone — their skeleton defines
 * the frame. Returns { buffer: null } when nothing changes.
 */
export async function orientGLB(buffer, options = {}) {
  const progress = progressReporter(options);
  const io = await getIO();
  const doc = await io.readBinary(new Uint8Array(buffer));
  const root = doc.getRoot();
  if (root.listSkins().length) { progress('write', 1); return { buffer: null, orientation: { applied: false, reason: 'rigged' } }; }
  progress('select', 0.05);
  // What kind of body is it? The plan decides how "front" is found, and the
  // caller gets it to pick the rig layout without another analysis.
  const requested = options.bodyPlan && options.bodyPlan !== 'auto' ? { plan: resolveBodyPlan(options.bodyPlan), certainty: 1, reason: 'requested' } : null;
  let body = requested;
  if (!body) {
    try { body = detectPlan(doc, new Map(), options); }
    catch (_) { body = { plan: 'humanoid', certainty: 0, reason: 'the geometry could not be analyzed' }; } // strips, points…
  }
  options = { ...options, bodyPlan: body.plan, tip: body.tip };
  const bodyPlan = { plan: body.plan, certainty: +body.certainty.toFixed(2), reason: body.reason };
  progress('orient', 0.35);
  const bodyMeshes = selectBodyMeshes(doc, new Map(), options);
  // `turn` (degrees about the vertical) replaces the automatic facing: the
  // person looking at the model knows better where its front is.
  const front = { bodyMeshes, forwardZ: 1 };
  if (Number.isFinite(options.turn)) {
    const tip = isCreaturePlan(body.plan) ? (options.tip !== undefined ? options.tip : creatureTip(doc, new Map(), options)) : null;
    if (tip) rotateScene(doc, tip.q);
    front.orientation = turnScene(doc, options.turn);
  } else {
    front.orientation = canonicalizeFacing(doc, new Map(), bodyMeshes, options);
    // People already standing across X keep their ±Z facing there; here they
    // turn to face the way they will walk.
    if (body.plan === 'humanoid' && options.autoOrient !== false) {
      let bounds = null;
      try { bounds = computeWorldBounds(doc, new Map(), bodyMeshes); } catch (_) { /* strips, points */ }
      if (bounds && detectForwardZ(doc, bounds, new Map(), bodyMeshes) < 0) {
        const { rotation = [0, 0, 0, 1], yawDegrees = 0, upAxis, symmetry = 0, baseline = symmetry, steps = [] } = front.orientation, half = yawQuat(Math.PI);
        rotateScene(doc, half);
        front.orientation = describeOrientation({ rotation: quatMul(half, rotation), yaw: yawDegrees * Math.PI / 180 + Math.PI, upAxis, symmetry, baseline, steps: [...steps, half] });
      }
    }
  }
  progress('analyze', 0.6);
  let center = null;
  if (isCreaturePlan(body.plan)) {
    front.bounds = computeWorldBounds(doc, new Map(), bodyMeshes);
    try {
      const { joints } = analyzeCreatureJoints(doc, new Map(), front, { bodyPlan: body.plan }, options, {});
      // Stand over the origin with the middle of the trunk.
      if (body.plan === 'quadruped' || body.plan === 'multiped') center = joints.Hips.map((v, k) => (v + joints.Spine2[k]) / 2);
      else if (body.plan === 'bird') center = joints.Hips;
    } catch (_) { /* placed by its bounds */ }
    center ||= front.bounds.min.map((v, k) => (v + front.bounds.max[k]) / 2);
  }
  const { applied, yawDegrees, facing, upAxis, symmetry, baseline } = front.orientation;
  progress('analyze', 0.7);
  const placement = options.ground === false ? { applied: false } : groundAndCenter(doc, bodyMeshes, center);
  const orientation = applied ? { applied, yawDegrees, facing, upAxis, symmetry, baseline } : { applied, yawDegrees, symmetry };
  if (!applied && !placement.applied) { progress('write', 1); return { buffer: null, orientation, placement, bodyPlan }; }
  progress('write', 0.85);
  root.listExtensionsUsed().find(ext => ext.extensionName === 'KHR_draco_mesh_compression')?.dispose();
  const out = await io.writeBinary(doc);
  progress('write', 1);
  return { buffer: out, orientation, placement, bodyPlan };
}

export async function guessJoints(buffer, options = {}) {
  const progress = progressReporter(options);
  if (options.bodyPlan !== 'auto') resolveBodyPlan(options.bodyPlan);
  const io = await getIO();
  const bytes = new Uint8Array(buffer);
  const doc = await io.readBinary(bytes);
  await prepareRigGeometry(doc);
  materializePosedSkins(doc);
  const skinXf = skinWorldXforms(doc);
  let detected = null;
  if (options.bodyPlan === 'auto') {
    detected = existingCreaturePlan(doc) || detectPlan(doc, skinXf, options);
    options = { ...options, bodyPlan: detected.plan, tip: detected.tip };
  }
  let layout = buildRigLayout(options);
  // Skinless inputs share the cached canonical analysis with autoRigGLB.
  const cacheKey = doc.getRoot().listSkins().length ? null : analysisKey(bytes, options, layout);
  const cached = analysisCacheGet(cacheKey);
  const selectionReport = {};
  // Analyzed in the canonical frame (lateral X, facing ±Z); results are mapped
  // back so markers land on the mesh exactly as the caller displays it.
  const front = analysisFront(doc, skinXf, options, selectionReport, cached, progress);
  const { inputBounds } = front;
  const ctx = cached ? { ...cached.ctx } : {};
  const creature = isCreaturePlan(layout.bodyPlan);
  const guess = cached ? structuredClone(cached.guess) : analyzeJoints(doc, skinXf, front, layout, options, { ctx, progress });
  if (!cached && cacheKey) analysisCachePut(cacheKey, cacheEntry(doc, front, selectionReport, guess, ctx));
  const { orientation, bounds } = front; // a creature may have been turned
  progress('validate', 0.85);
  // Existing skeleton (re-rig): seed markers from current bind pose where names match
  if (creature && doc.getRoot().listSkins().length > 0) {
    // One of our creature rigs: its joints are the markers, one to one.
    const existing = creatureSkinJoints(doc);
    if (Object.hasOwn(existing, 'Hips') && Object.hasOwn(existing, 'Head')) {
      guess.jointSources = Object.fromEntries(Object.keys(existing).map(name => [name, existing[name].getName()]));
      guess.joints = Object.fromEntries(Object.entries(existing).map(([name, node]) => [name, node.getWorldTranslation()]));
      guess.reRig = true;
    }
  } else if (doc.getRoot().listSkins().length > 0) {
    const seeded = seedJointsFromSkins(doc);
    guess.jointSources = Object.fromEntries([...canonicalSkinJoints(doc)]
      .filter(([name]) => layout.order.includes(name)).map(([name, node]) => [name, node.getName()]));
    // The rig's own L/R naming is ground truth. If the guessed Left/Right
    // labels sit on the opposite side of the seeded ones, mirror-swap the
    // guessed labels BEFORE merging — otherwise seeded joints and guessed
    // fill-ins land on opposite sides and the marker set comes out crossed.
    let sideDot = 0;
    for (const [L, R] of [['LeftShoulder', 'RightShoulder'], ['LeftArm', 'RightArm'],
      ['LeftUpLeg', 'RightUpLeg'], ['LeftFoot', 'RightFoot'], ['LeftHand', 'RightHand']]) {
      if (seeded[L] && seeded[R] && guess.joints[L] && guess.joints[R]) {
        const sv = vec3Subtract(seeded[L], seeded[R]);
        const gv = vec3Subtract(guess.joints[L], guess.joints[R]);
        sideDot += sv[0] * gv[0] + sv[1] * gv[1] + sv[2] * gv[2];
      }
    }
    if (sideDot < 0) {
      for (const name of Object.keys(guess.joints)) {
        if (!name.startsWith('Left')) continue;
        const twin = 'Right' + name.slice(4);
        if (guess.joints[twin]) {
          const t = guess.joints[name];
          guess.joints[name] = guess.joints[twin];
          guess.joints[twin] = t;
        }
      }
      console.log('[autorig] Guessed Left/Right opposed the existing rig’s naming — swapped to match.');
      [guess.fingerDetection.Left, guess.fingerDetection.Right] = [guess.fingerDetection.Right, guess.fingerDetection.Left];
    }
    guess.joints = { ...guess.joints, ...seeded };
    // A two-segment imported spine has no middle marker to seed. Keep the
    // optional marker between its real neighbours instead of a silhouette guess.
    if (seeded.Spine && seeded.Spine2 && !seeded.Spine1) {
      guess.joints.Spine1 = seeded.Spine.map((v, i) => (v + seeded.Spine2[i]) / 2);
    }
    for (const side of ['Left', 'Right']) {
      if (layout.fingers.length && layout.fingers.every(f => [1, 2, 3].every(n => seeded[`${side}Hand${f}${n}`]))) {
        guess.fingerDetection[side] = { status: 'existing', detectedCount: layout.fingers.length,
          method: 'existing-rig', reason: 'Finger joints preserved from the imported skeleton.' };
      }
    }
    guess.reRig = true;
  }
  // A body clearly longer than it is tall is hardly a person: classify it, so
  // the UI can nudge the user to the right body plan.
  if (layout.bodyPlan === 'humanoid' && !detected) {
    const spanY = bounds.max[1] - bounds.min[1];
    const spanH = Math.max(bounds.max[0] - bounds.min[0], bounds.max[2] - bounds.min[2]);
    if (spanH > 1.25 * spanY) {
      const other = detectPlan(doc, skinXf, options).plan;
      guess.suggestedBodyPlan = other === 'humanoid' ? 'quadruped' : other;
    }
  }
  if (creature) layout = buildRigLayout({ ...options, joints: guess.joints });
  // Drop joints the requested layout doesn't include (e.g. fingers beyond the
  // selected count seeded from an existing rig).
  for (const name of Object.keys(guess.joints)) {
    if (!layout.order.includes(name)) delete guess.joints[name];
  }
  validateJointLayout(guess.joints, guess.height, { layout, allowCollapsed: !!guess.reRig });
  guess.bodyPlan = layout.bodyPlan;
  guess.fingerCount = creature ? 0 : resolveFingerCount(options.fingerCount);
  if (detected) guess.detectedBodyPlan = { plan: detected.plan, certainty: +detected.certainty.toFixed(2), reason: detected.reason };
  guess.hierarchy = layout.hierarchy;
  guess.supportedSkeletonPresets = Object.entries(SKELETON_PRESETS).map(([id, preset]) => ({
    id,
    label: preset.label,
    compatibility: preset.compatibility,
  }));
  guess.supportedBodyPlans = Object.entries(BODY_PLANS).map(([id, plan]) => ({ id, label: plan.label }));
  guess.supportedFingerCounts = Object.keys(FINGER_SETS).map(Number);
  guess.meshSelection = selectionReport.meshSelection;
  guess.diagnostics = jointDiagnostics(guess, layout);
  // Confidence in the canonical frame (the voxel solid lives there).
  const hands = guess.fingerDetection || {};
  guess.suggestedFingerCount = hands.Left?.status === 'detected' && hands.Right?.status === 'detected' &&
    hands.Left.detectedCount === hands.Right.detectedCount ? hands.Left.detectedCount : null;
  const globalReasons = [];
  let vox = ctx.vox || null;
  if (vox?.truncated) {
    globalReasons.push(`Voxel budget reached: only ${(100 * vox.rasterized).toFixed(0)}% of the triangles entered the body volume; volume checks were skipped.`);
    vox = null;
  }
  const truncated = !!ctx.vox?.truncated;
  if (guess.suggestedBodyPlan) globalReasons.push(`The body is longer than it is tall: consider the ${guess.suggestedBodyPlan} body plan.`);
  const assessment = assessJoints({ joints: guess.joints, order: layout.order, guess, ctx, vox,
    outsideBounds: guess.diagnostics.outsideBounds, globalReasons, globalFactor: truncated ? 0.92 : 1,
    deformingFingers: layout.fingers.length ? ['Left', 'Right'].filter(side => ['detected', 'existing'].includes(hands[side]?.status)) : [] });
  guess.jointConfidence = assessment.jointConfidence;
  guess.confidence = assessment.confidence;
  guess.reviewJoints = assessment.reviewJoints;
  guess.reviewReasons = assessment.reviewReasons;
  guess.verdict = guess.suggestedBodyPlan ? 'review' : assessment.verdict;
  if (orientation.applied) {
    const back = quatConjugate(orientation.rotation);
    guess.joints = rotateJoints(guess.joints, back);
    if (guess.fingerTips) guess.fingerTips = rotateJoints(guess.fingerTips, back);
    guess.bounds = inputBounds;
  }
  const { applied, yawDegrees, facing, upAxis, symmetry, baseline } = orientation;
  guess.orientation = { applied, yawDegrees, facing, upAxis, symmetry, baseline };
  progress('validate', 1);
  return guess;
}

// Joints of a skin this module generated for a creature (canonical extras).
function creatureSkinJoints(doc) {
  const out = {};
  for (const joint of doc.getRoot().listSkins().flatMap(s => s.listJoints())) {
    const name = joint.getExtras()?.bjsCanonical;
    if (typeof name === 'string' && isCreatureJoint(name)) out[name] ??= joint;
  }
  return out;
}
function existingCreaturePlan(doc) {
  for (const skin of doc.getRoot().listSkins()) {
    const plan = skin.getExtras()?.bjsBodyPlan;
    if (typeof plan === 'string' && Object.hasOwn(BODY_PLANS, plan)) return { plan, certainty: 1, reason: 'the existing rig' };
  }
  return null;
}

// Keep authored joint axes and local scales when adjusting positions. Decomposing
// world matrices into positive scales and quaternions loses mirrored transforms
// and shear under non-uniform parents. Work through the actual hierarchy instead.
function vec3Subtract(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function vec3Length(v) { return Math.hypot(...v); }
function vec3Normalize(v) {
  const length = vec3Length(v);
  return length > 1e-12 ? v.map(value => value / length) : [0, 0, 0];
}

function adjustExistingRig(doc, targetJoints = {}) {
  const root = doc.getRoot();
  const parentMap = buildParentMap(doc);
  const before = new Map();
  for (const node of root.listNodes()) worldMatrixOf(node, parentMap, before);
  const skinData = root.listSkins().map(skin => {
    const joints = skin.listJoints();
    if (!joints.length) throw new Error('Cannot adjust a skin with no joints.');
    const accessor = skin.getInverseBindMatrices();
    if (accessor && (accessor.getType() !== 'MAT4' || accessor.getCount() < joints.length)) {
      throw new Error('Skin has invalid inverse bind matrices.');
    }
    // glTF defines missing IBMs as identity; each skin owns its own palette.
    const palettes = joints.map((joint, i) => mat4Mul(before.get(joint),
      accessor ? accessor.getElement(i, []) : MAT4_IDENTITY));
    return { skin, joints, palettes };
  });
  const canonToNode = existingCreaturePlan(doc) ? new Map(Object.entries(creatureSkinJoints(doc))) : canonicalSkinJoints(doc);
  const targets = new Map();
  const ignoredJoints = [];
  for (const [name, position] of Object.entries(targetJoints)) {
    const node = canonToNode.get(name);
    if (node) targets.set(node, position);
    else ignoredJoints.push(name);
  }
  if (Object.keys(targetJoints).length && !targets.size) {
    throw new Error('No matching joints in the existing skeleton. Rebuild the skeleton to use this layout.');
  }
  const changed = new Set();
  for (const [node, position] of targets) {
    const old = before.get(node).slice(12, 15);
    const tolerance = Math.max(1, ...old.map(Math.abs)) * 1e-6;
    if (vec3Length(vec3Subtract(position, old)) > tolerance) changed.add(node);
  }
  if (!changed.size) return { adjustedJoints: 0, ignoredJoints };

  const after = new Map();
  const affected = new Set();
  function update(node) {
    if (after.has(node)) return after.get(node);
    const parent = parentMap.get(node);
    const parentWorld = parent ? update(parent) : MAT4_IDENTITY;
    if (changed.has(node)) {
      if (hasSingularTransform(parentWorld)) {
        throw new Error('Cannot adjust a joint under a zero-scale transform.');
      }
      node.setTranslation(transformPoint(invertRigidMat4(parentWorld), targets.get(node)));
    } else if (targets.has(node) && parent && affected.has(parent)) {
      // Explicit unchanged markers pin their joints while a parent is moved.
      node.setTranslation(transformPoint(invertRigidMat4(parentWorld), targets.get(node)));
    }
    if (changed.has(node) || (parent && affected.has(parent))) affected.add(node);
    const world = mat4Mul(parentWorld, node.getMatrix());
    after.set(node, world);
    return world;
  }
  for (const node of root.listNodes()) update(node);
  const jointSet = new Set(skinData.flatMap(data => data.joints));
  for (const joint of jointSet) {
    if (!affected.has(joint)) continue;
    let parent = parentMap.get(joint);
    while (parent && !jointSet.has(parent)) parent = parentMap.get(parent);
    if (!parent) continue;
    const oldLength = vec3Length(vec3Subtract(before.get(joint).slice(12, 15), before.get(parent).slice(12, 15)));
    const newLength = vec3Length(vec3Subtract(after.get(joint).slice(12, 15), after.get(parent).slice(12, 15)));
    if (oldLength > 1e-6 && newLength < Math.max(1e-8, oldLength * 1e-4)) {
      throw new Error(`Joint "${joint.getName()}" overlaps its parent "${parent.getName()}".`);
    }
  }
  for (const { skin, joints, palettes } of skinData) {
    if (!joints.some(joint => affected.has(joint))) continue;
    const out = new Float32Array(joints.length * 16);
    joints.forEach((joint, i) => {
      const world = after.get(joint);
      if (hasSingularTransform(world)) {
        throw new Error('Cannot adjust a skeleton with a zero-scale joint.');
      }
      // W_new * IBM_new = W_old * IBM_old: every vertex keeps its exact
      // rendered rest shape, including separate skins and implicit IBMs.
      out.set(mat4Mul(invertRigidMat4(world), palettes[i]), i * 16);
    });
    skin.setInverseBindMatrices(doc.createAccessor('adjusted_ibm').setType('MAT4')
      .setArray(out).setBuffer(root.listBuffers()[0] || doc.createBuffer()));
  }
  // Preserve morph clips and unrelated scene animation. Only tracks driving
  // the changed hierarchy have an obsolete rest pose and need re-merging.
  for (const animation of root.listAnimations()) {
    for (const channel of animation.listChannels()) {
      if (channel.getTargetPath() !== 'weights' && affected.has(channel.getTargetNode())) channel.dispose();
    }
    if (!animation.listChannels().length) animation.dispose();
  }
  return { adjustedJoints: changed.size, ignoredJoints };
}

// ── Strip an existing rig (skin, weights, bones, animations) ─────────────────
function stripExistingRig(doc, skinTransforms) {
  const root = doc.getRoot();
  const parents = buildParentMap(doc);
  const originalWorld = new Map();
  for (const node of root.listNodes()) worldMatrixOf(node, parents, originalWorld);

  // Old animations target old bones — remove (caller re-merges afterwards)
  for (const anim of root.listAnimations()) anim.dispose();

  const jointSet = new Set();
  for (const skin of root.listSkins()) {
    for (const j of skin.listJoints()) jointSet.add(j);
  }

  const skinnedMeshes = new Set();
  for (const node of root.listNodes()) {
    if (node.getSkin()) {
      if (node.getMesh()) skinnedMeshes.add(node.getMesh());
      node.setSkin(null);
    }
  }
  // Former skins become static in their render space. This also preserves
  // excluded clothing/props, which will not receive the replacement skin.
  // Non-skinned children keep their old world transform when a parent changes.
  for (const node of root.listNodes()) {
    const parent = parents.get(node);
    if (!skinTransforms.has(node) && !skinTransforms.has(parent)) continue;
    const world = skinTransforms.get(node) || originalWorld.get(node);
    const parentWorld = parent ? (skinTransforms.get(parent) || originalWorld.get(parent)) : MAT4_IDENTITY;
    node.setMatrix(Array.from(mat4Mul(invertRigidMat4(parentWorld), world)));
  }
  for (const mesh of skinnedMeshes) {
    for (const prim of mesh.listPrimitives()) {
      for (const sem of ['JOINTS_0', 'WEIGHTS_0', 'JOINTS_1', 'WEIGHTS_1']) {
        const attr = prim.getAttribute(sem);
        if (attr) prim.setAttribute(sem, null);
      }
    }
  }
  for (const skin of root.listSkins()) skin.dispose();

  // Dispose joint nodes that carry no mesh anywhere in their subtree
  const hasMeshInSubtree = (node) =>
    !!node.getMesh() || node.listChildren().some(hasMeshInSubtree);
  for (const joint of jointSet) {
    if (joint.isDisposed?.() === true) continue;
    if (!hasMeshInSubtree(joint)) joint.dispose();
  }

  return skinnedMeshes;
}

// ── Skeleton hierarchy definition ────────────────────────────────────────────
// The 22-joint body core is shared by every body plan; tails and finger chains
// are layered on per rig layout (body plan + finger count selectors).
const BODY_HIERARCHY = {
  Hips: null,
  Spine: 'Hips', Spine1: 'Spine', Spine2: 'Spine1', Neck: 'Spine2', Head: 'Neck',
  LeftShoulder: 'Spine2', LeftArm: 'LeftShoulder', LeftForeArm: 'LeftArm', LeftHand: 'LeftForeArm',
  RightShoulder: 'Spine2', RightArm: 'RightShoulder', RightForeArm: 'RightArm', RightHand: 'RightForeArm',
  LeftUpLeg: 'Hips', LeftLeg: 'LeftUpLeg', LeftFoot: 'LeftLeg', LeftToeBase: 'LeftFoot',
  RightUpLeg: 'Hips', RightLeg: 'RightUpLeg', RightFoot: 'RightLeg', RightToeBase: 'RightFoot',
};
const TAIL_HIERARCHY = { Tail1: 'Hips', Tail2: 'Tail1', Tail3: 'Tail2' };

const ALL_FINGER_NAMES = ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'];
// Finger-count selector: which anatomical fingers each hand gets.
const FINGER_SETS = Object.freeze({
  0: [],
  2: ['Thumb', 'Index'],                       // mitten / claw
  3: ['Thumb', 'Index', 'Middle'],             // cartoon hand
  4: ['Thumb', 'Index', 'Middle', 'Ring'],
  5: ALL_FINGER_NAMES,
});
function resolveFingerCount(v) {
  if (v === undefined || v === null || v === '') return 5;
  const n = Number(v);
  if (!Object.hasOwn(FINGER_SETS, n)) {
    throw new Error(`Unsupported finger count "${String(v)}". Supported: ${Object.keys(FINGER_SETS).join(', ')}.`);
  }
  return n;
}

export const BODY_PLANS = Object.freeze({
  humanoid: Object.freeze({ label: 'Humanoid (biped)' }),
  quadruped: Object.freeze({ label: 'Four-legged animal' }),
  bird: Object.freeze({ label: 'Bird / two-legged creature' }),
  multiped: Object.freeze({ label: 'Insect, spider, crab' }),
  serpent: Object.freeze({ label: 'Snake, worm' }),
  fish: Object.freeze({ label: 'Fish, swimmer' }),
  object: Object.freeze({ label: 'Object, prop' }),
});
const isCreaturePlan = plan => plan !== undefined && plan !== 'humanoid' && plan !== 'auto';
function resolveBodyPlan(id = 'humanoid') {
  if (typeof id !== 'string' || !Object.hasOwn(BODY_PLANS, id)) {
    throw new Error(`Unknown body plan "${String(id)}". Supported: ${Object.keys(BODY_PLANS).join(', ')}.`);
  }
  return id;
}

function fingerHierarchy(fingers) {
  const h = {};
  for (const side of ['Left', 'Right']) {
    for (const finger of fingers) {
      h[`${side}Hand${finger}1`] = `${side}Hand`;
      h[`${side}Hand${finger}2`] = `${side}Hand${finger}1`;
      h[`${side}Hand${finger}3`] = `${side}Hand${finger}2`;
    }
  }
  return h;
}

/** Rig layout for a body plan + finger count: hierarchy, joint order, and which
 *  joints are body (always skin-weighted) vs fingers (opt-in weighting). */
export function buildRigLayout({ bodyPlan = 'humanoid', fingerCount = 5, joints = null } = {}) {
  const plan = resolveBodyPlan(bodyPlan);
  // Creatures: the joints found on the mesh (or the edited markers) are the
  // layout. Without them only the default four-legged set can be described.
  if (isCreaturePlan(plan)) {
    const names = joints && Object.hasOwn(joints, 'Hips') ? creatureHierarchy(joints)
      : (h => ({ hierarchy: h, order: Object.keys(h) }))({ ...BODY_HIERARCHY, ...TAIL_HIERARCHY });
    return { bodyPlan: plan, fingers: [], ...names, bodyOrder: names.order.slice() };
  }
  const fingers = FINGER_SETS[resolveFingerCount(fingerCount)];
  const hierarchy = {
    ...BODY_HIERARCHY,
    ...fingerHierarchy(fingers),
  };
  const order = Object.keys(hierarchy);
  const isFinger = (n) => /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)[123]$/.test(n);
  return {
    bodyPlan: plan,
    fingers,
    hierarchy,
    order,
    bodyOrder: order.filter(n => !isFinger(n)),
  };
}

// Optional roll-distribution bones between elbow and wrist. Never guessed or
// marker-driven: positions derive from the final ForeArm/Hand placement, and a
// runtime driver (character controller) rotates them from the hand's twist.
const TWIST_HIERARCHY = { LeftForeArmTwist: 'LeftForeArm', RightForeArmTwist: 'RightForeArm' };
const TWIST_FRACTION = 0.55; // fraction along ForeArm→Hand where the twist joint sits

// Every joint name any layout can produce (for unknown-name validation).
const FULL_HIERARCHY = {
  ...BODY_HIERARCHY,
  ...TAIL_HIERARCHY,
  ...TWIST_HIERARCHY,
  ...fingerHierarchy(ALL_FINGER_NAMES),
};
const DEFAULT_LAYOUT = buildRigLayout();

// Canonical anatomy is deliberately independent from exported bone names. This
// keeps detection and weighting stable while allowing the generated rig to plug
// directly into the naming conventions used by common engines/DCC pipelines.
export const SKELETON_PRESETS = Object.freeze({
  mixamo: Object.freeze({ label: 'Mixamo / Babylon.js', compatibility: 'runtime-ready', names: Object.freeze({}) }),
  unity: Object.freeze({ label: 'Unity Humanoid naming', compatibility: 'naming-convention', names: Object.freeze({
    Hips: 'Hips', Spine: 'Spine', Spine1: 'Chest', Spine2: 'UpperChest',
    LeftArm: 'LeftUpperArm', LeftForeArm: 'LeftLowerArm', LeftUpLeg: 'LeftUpperLeg', LeftLeg: 'LeftLowerLeg',
    RightArm: 'RightUpperArm', RightForeArm: 'RightLowerArm', RightUpLeg: 'RightUpperLeg', RightLeg: 'RightLowerLeg',
    LeftToeBase: 'LeftToes', RightToeBase: 'RightToes',
  }) }),
  unreal: Object.freeze({ label: 'Unreal Engine naming', compatibility: 'naming-convention', names: Object.freeze({
    Hips: 'pelvis', Spine: 'spine_01', Spine1: 'spine_02', Spine2: 'spine_03', Neck: 'neck_01', Head: 'head',
    LeftShoulder: 'clavicle_l', LeftArm: 'upperarm_l', LeftForeArm: 'lowerarm_l', LeftHand: 'hand_l',
    RightShoulder: 'clavicle_r', RightArm: 'upperarm_r', RightForeArm: 'lowerarm_r', RightHand: 'hand_r',
    LeftUpLeg: 'thigh_l', LeftLeg: 'calf_l', LeftFoot: 'foot_l', LeftToeBase: 'ball_l',
    RightUpLeg: 'thigh_r', RightLeg: 'calf_r', RightFoot: 'foot_r', RightToeBase: 'ball_r',
  }) }),
  blender: Object.freeze({ label: 'Blender deform-bone naming', compatibility: 'naming-convention', names: Object.freeze({
    Hips: 'hips', Spine: 'spine', Spine1: 'spine.001', Spine2: 'spine.002', Neck: 'neck', Head: 'head',
    LeftShoulder: 'shoulder.L', LeftArm: 'upper_arm.L', LeftForeArm: 'forearm.L', LeftHand: 'hand.L',
    RightShoulder: 'shoulder.R', RightArm: 'upper_arm.R', RightForeArm: 'forearm.R', RightHand: 'hand.R',
    LeftUpLeg: 'thigh.L', LeftLeg: 'shin.L', LeftFoot: 'foot.L', LeftToeBase: 'toe.L',
    RightUpLeg: 'thigh.R', RightLeg: 'shin.R', RightFoot: 'foot.R', RightToeBase: 'toe.R',
  }) }),
});

function resolveSkeletonPreset(id = 'mixamo') {
  if (typeof id !== 'string' || !Object.hasOwn(SKELETON_PRESETS, id)) {
    throw new Error(`Unknown skeleton preset "${String(id)}". Supported: ${Object.keys(SKELETON_PRESETS).join(', ')}.`);
  }
  return SKELETON_PRESETS[id];
}

const FINGER_NAMES = ALL_FINGER_NAMES;

// sides: hands to analyze; the others keep the proportional estimate and a
// 'skipped' status (a caller marker already moved that wrist).
function fitFingerJoints(doc, skinXforms, bodyMeshes, guess, forwardZ, layout, sides = ['Left', 'Right']) {
  addFingerJoints(guess.joints, guess.height, forwardZ, guess.fingerTips, layout.fingers);
  const primitives = [];
  const parents = buildParentMap(doc), cache = new Map();
  if (layout.fingers.length && sides.length) for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh || (bodyMeshes && !bodyMeshes.has(mesh))) continue;
    const world = skinXforms.get(node) || worldMatrixOf(node, parents, cache);
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos || prim.getMode() !== 4) continue;
      const input = pos.getArray(), positions = new Float64Array(input.length);
      for (let i = 0; i < input.length; i += 3) positions.set(transformPoint(world, input.subarray(i, i + 3)), i);
      primitives.push({ positions, indices: prim.getIndices()?.getArray() });
    }
  }
  guess.fingerDetection = {};
  for (const side of ['Left', 'Right']) {
    if (layout.fingers.length && !sides.includes(side)) {
      guess.fingerDetection[side] = { status: 'skipped', detectedCount: 0, reason: 'The wrist marker was moved; finger analysis skipped.' };
      continue;
    }
    const result = detectHandFingers(primitives, guess.joints[`${side}Hand`], guess.joints[`${side}ForeArm`], {
      height: guess.height, fingers: layout.fingers, tip: guess.fingerTips?.[side], forward: [0, 0, forwardZ],
    });
    // Unresolved hands still get markers that follow the measured hand shape
    // (estimate); only detected digits are skinned automatically.
    const { joints: detectedJoints, estimate, tips, ...report } = result;
    guess.fingerDetection[side] = report;
    const fingerJoints = detectedJoints || estimate;
    if (fingerJoints) for (const [name, chain] of Object.entries(fingerJoints)) {
      chain.forEach((point, i) => { guess.joints[`${side}Hand${name}${i + 1}`] = point; });
    }
  }
}

function jointDiagnostics(guess, layout) {
  const issues = [];
  if (!guess.reRig && (guess.method === 'bounds' || guess.method === 'quadruped-bounds')) {
    issues.push('Body landmarks could not be resolved: the layout uses estimated proportions. Review all joints.');
  }
  const importedLegs = ['LeftUpLeg', 'LeftLeg', 'LeftFoot', 'RightUpLeg', 'RightLeg', 'RightFoot']
    .every(name => guess.jointSources?.[name]);
  if (guess.flags?.skirt && !importedLegs) issues.push('Clothing hides the legs. Check hip, knee and ankle positions.');
  for (const side of ['Left', 'Right']) {
    const hand = guess.fingerDetection?.[side];
    if (hand?.status === 'review') issues.push(`${side} hand: ${hand.reason}`);
  }
  const margin = guess.height * 0.03;
  const outside = layout.order.filter(name => guess.joints[name]?.some((v, axis) =>
    v < guess.bounds.min[axis] - margin || v > guess.bounds.max[axis] + margin));
  if (outside.length) issues.push(`Markers outside the body bounds: ${outside.join(', ')}.`);
  return { status: issues.length ? 'review' : 'ready', issues, outsideBounds: outside,
    method: guess.reRig ? 'existing-rig' : guess.method,
    scope: 'Automatic placement is an estimate; inspect the rest pose and test animation.' };
}

// ── Joint confidence and verdict ─────────────────────────────────────────────
// Per joint 0..1 from the signals the analysis already has: how the body was
// resolved (method, landmarks, crotch/arm/skirt flags, agreement between the
// slicing and topology detectors), markers outside the body bounds or volume,
// L/R limb-length symmetry, finger detection and — once rigged — the stress
// pose score, geodesic coverage and weighting checks of the joint's region.
// verdict 'review' when a joint that deforms drops below REVIEW_CONFIDENCE or
// the whole rig below REVIEW_OVERALL. Finger chains of unresolved hands are
// listed in reviewJoints but never force a review: they are not skinned
// automatically, so the hand stays solid.
const REVIEW_CONFIDENCE = 0.5, REVIEW_OVERALL = 0.6;
const FINGER_JOINT = /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)[123]$/;
const LEG_JOINT = /^(Left|Right)(UpLeg|Leg|Foot|ToeBase)$/;
const ARM_JOINT = /^(Left|Right)(Shoulder|Arm|ForeArm|Hand)$/;
const LIMB_PAIRS = [['UpLeg', 'Leg', 'thigh'], ['Leg', 'Foot', 'shin'], ['Arm', 'ForeArm', 'upper arm'], ['ForeArm', 'Hand', 'forearm']];

// Distance from p to the nearest solid voxel, in cells (0 inside), capped.
function voxelDistance(vox, p, maxR = 4) {
  const { grid, nx, ny, nz, origin, cell, idxOf } = vox;
  const cx = Math.floor((p[0] - origin[0]) / cell), cy = Math.floor((p[1] - origin[1]) / cell), cz = Math.floor((p[2] - origin[2]) / cell);
  let best = Infinity;
  for (let r = 0; r <= maxR; r++) {
    for (let dz = -r; dz <= r; dz++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) !== r) continue;
      const x = cx + dx, y = cy + dy, z = cz + dz;
      if (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz || grid[idxOf(x, y, z)] !== 1) continue;
      best = Math.min(best, Math.hypot(dx, dy, dz));
    }
    if (best <= r) break;
  }
  return Number.isFinite(best) ? best : maxR + 1;
}

function assessJoints({ joints, order, guess = null, fingerDetection = guess?.fingerDetection, ctx = {}, vox = null, outsideBounds = [], deformingFingers = [],
  deformation = null, geodesic = null, boneStats = null, globalReasons = [], globalFactor = 1 }) {
  const conf = {}, why = {};
  const lower = (name, value, reason) => {
    if (!(name in conf)) return;
    if (value < conf[name]) conf[name] = value;
    if (reason) (why[name] ??= []).includes(reason) || why[name].push(reason);
  };
  const scale = (name, factor, reason) => lower(name, conf[name] * factor, reason);
  const reasons = [...globalReasons];
  // Base: how the joint was placed.
  const method = guess?.method || 'markers';
  for (const name of order) {
    let base = 0.9;
    if (guess?.jointSources?.[name]) base = 0.95;
    else if (method === 'slicing') base = guess.landmarks ? 0.9 : 0.75;
    else if (method === 'topology') base = 0.55 + 0.35 * Math.max(0, Math.min(1, ((ctx.topoConfidence ?? 0.6) - 0.6) / 0.4));
    else if (method === 'creature') base = guess.creature.weak?.includes(name) ? 0.6 : 0.6 + 0.35 * guess.creature.confidence;
    else if (method === 'bounds' || method === 'quadruped-bounds') base = 0.3;
    conf[name] = base * globalFactor;
  }
  const imported = name => !!guess?.jointSources?.[name];
  if (guess && !guess.reRig) {
    if (method === 'bounds' || method === 'quadruped-bounds') reasons.push('Body landmarks were not found: joints use estimated proportions.');
    const flags = guess.flags || {};
    for (const name of order) {
      if (imported(name)) continue;
      if (method === 'slicing' && LEG_JOINT.test(name) && flags.skirt) scale(name, 0.7, 'Clothing hides the legs; hips, knees and ankles are estimated.');
      // Without a crotch the silhouette landmarks still place the legs (Hips
      // from the shoulder line, ankles from the feet); without both, proportions.
      else if (method === 'slicing' && (LEG_JOINT.test(name) || name === 'Hips') && !flags.crotch) {
        scale(name, guess.landmarks ? 0.92 : 0.75, guess.landmarks ? null : 'No gap between the legs was found; the legs are placed from proportions.');
      }
      if (method === 'slicing' && ARM_JOINT.test(name) && !flags.arms) lower(name, 0.4, 'The arm span was not found; arm joints are estimated.');
      // Slicing and topology passes agree on upright bodies; a large
      // disagreement on a joint means one of them misread that region.
      const d = ctx.agreement?.[name];
      if (method === 'slicing' && d !== undefined && d > 0.1) {
        scale(name, 1 - 0.3 * Math.min(1, (d - 0.1) / 0.15), d > 0.18 ? `Detectors disagree on ${name} by ${(d * 100).toFixed(0)}% of the height.` : null);
      }
    }
  }
  for (const name of outsideBounds) lower(name, 0.2, `${name} is outside the body bounds.`);
  // Markers must sit inside the body volume (fingers: their own checks).
  if (vox && guess?.creature?.plan !== 'object') {
    for (const name of order) {
      if (FINGER_JOINT.test(name) || !joints[name] || imported(name)) continue;
      const d = voxelDistance(vox, joints[name]);
      if (d > 2.5) scale(name, 0.55, `${name} lies outside the mesh.`);
      else if (d > 1.5) scale(name, 0.85);
    }
  }
  // Bind skeletons are symmetric: very different left/right bone lengths
  // usually mean a misplaced marker.
  for (const [from, to, label] of LIMB_PAIRS) {
    const len = side => joints[`${side}${from}`] && joints[`${side}${to}`] ? vec3Length(vec3Subtract(joints[`${side}${to}`], joints[`${side}${from}`])) : 0;
    const l = len('Left'), r = len('Right');
    if (!(l > 0 && r > 0)) continue;
    const diff = Math.abs(l - r) / Math.max(l, r);
    if (diff > 0.2) for (const side of ['Left', 'Right']) {
      scale(`${side}${to}`, Math.max(0.5, 1 - 2 * (diff - 0.2)), `Left and right ${label} lengths differ by ${(diff * 100).toFixed(0)}%.`);
    }
  }
  // Fingers: detection status per hand.
  for (const side of ['Left', 'Right']) {
    const hand = fingerDetection?.[side];
    for (const name of order) {
      if (!FINGER_JOINT.test(name) || !name.startsWith(side) || imported(name)) continue;
      if (!hand || hand.status === 'disabled') continue;
      if (hand.status === 'detected') lower(name, 0.85);
      else if (hand.status === 'existing') lower(name, 0.95);
      else if (!deformingFingers.includes(side)) lower(name, 0.35, `${side} hand: ${hand.reason || 'fingers were not resolved.'}`);
    }
  }
  // Rig signals: stress poses, geodesic coverage, weighting checks.
  if (deformation?.regions) for (const [region, r] of Object.entries(deformation.regions)) {
    const members = /HandFingers$/.test(region) ? order.filter(n => FINGER_JOINT.test(n) && n.startsWith(region.slice(0, -11))) : [region];
    for (const name of members) scale(name, 0.6 + 0.4 * r.score, r.score < REVIEW_CONFIDENCE ? r.issues[0] : null);
  }
  if (geodesic?.disabled) for (const name of order) scale(name, 0.9);
  if (boneStats) for (const [name, s] of Object.entries(boneStats)) {
    if (s.vertices < 50) continue;
    if (geodesic && !geodesic.disabled && s.noGeodesic / s.vertices > 0.3) {
      scale(name, 0.75, `${name}: ${(100 * s.noGeodesic / s.vertices).toFixed(0)}% of its skin has no geodesic data (euclidean weights).`);
    }
    if (s.flagged / s.vertices > 0.05) scale(name, 0.7, `${name}: ${(100 * s.flagged / s.vertices).toFixed(0)}% of its vertices carry cross-side or distant weights.`);
  }
  const deforming = order.filter(n => !FINGER_JOINT.test(n) || deformingFingers.some(side => n.startsWith(side)));
  const values = deforming.map(n => conf[n]);
  const overall = values.length ? 0.6 * values.reduce((a, b) => a + b, 0) / values.length + 0.4 * Math.min(...values) : 0;
  const reviewJoints = order.filter(n => conf[n] < REVIEW_CONFIDENCE);
  const verdict = deforming.some(n => conf[n] < REVIEW_CONFIDENCE) || overall < REVIEW_OVERALL ? 'review' : 'ok';
  for (const name of reviewJoints) for (const reason of why[name] || []) if (!reasons.includes(reason)) reasons.push(reason);
  if (overall < REVIEW_OVERALL && !reviewJoints.length) reasons.push(`Overall confidence ${(overall * 100).toFixed(0)}%.`);
  return {
    verdict, confidence: +overall.toFixed(3), reviewJoints, reviewReasons: reasons.slice(0, 12),
    jointConfidence: Object.fromEntries(order.map(n => [n, +conf[n].toFixed(3)])),
  };
}

function addFingerJoints(joints, H, forwardZ = 1, fingerTips = null, fingers = FINGER_NAMES) {
  if (!fingers.length) return;
  // Non-thumb knuckles spread evenly across the palm regardless of how many
  // fingers the hand has (2-finger claws get one wide digit, 5 the full fan).
  const nonThumb = fingers.filter(f => f !== 'Thumb');
  const lateral = {};
  nonThumb.forEach((f, i) => {
    lateral[f] = nonThumb.length === 1 ? 0 : -0.36 + (0.72 * i) / (nonThumb.length - 1);
  });
  for (const side of ['Left', 'Right']) {
    const hand = joints[`${side}Hand`], fore = joints[`${side}ForeArm`];
    if (!hand || !fore) continue;
    const guide = fingerTips?.[side];
    const silhouetteTip = Array.isArray(guide) ? guide : null;
    const representativeTip = silhouetteTip || guide?.Middle || guide?.Index;
    const outward = vec3Normalize(vec3Subtract(representativeTip || hand, representativeTip ? hand : fore));
    const handReach = representativeTip ? vec3Length(vec3Subtract(representativeTip, hand)) : 0.11 * H;
    const sideSign = side === 'Left' ? 1 : -1;
    const forward = [0, 0, forwardZ];
    let across = vec3Normalize([
      forward[1] * outward[2] - forward[2] * outward[1],
      forward[2] * outward[0] - forward[0] * outward[2],
      forward[0] * outward[1] - forward[1] * outward[0],
    ]);
    if (vec3Length(across) < 1e-4) across = [0, sideSign, 0];
    for (const finger of fingers) {
      const detectedTip = !Array.isArray(guide) ? guide?.[finger] : null;
      if (detectedTip) {
        // Hand is the wrist. Finger joints begin at the knuckle, not midway
        // across the palm, so reserve the first ~58% for the metacarpal/palm.
        const fractions = finger === 'Thumb' ? [0.52, 0.74, 0.96] : [0.60, 0.79, 0.97];
        for (let segment = 1; segment <= 3; segment++) {
          const t = fractions[segment - 1];
          joints[`${side}Hand${finger}${segment}`] = [
            hand[0] + (detectedTip[0] - hand[0]) * t,
            hand[1] + (detectedTip[1] - hand[1]) * t,
            hand[2] + (detectedTip[2] - hand[2]) * t,
          ];
        }
        continue;
      }
      const thumb = finger === 'Thumb';
      const rootAcross = (thumb ? -0.55 : lateral[finger]) * handReach * sideSign;
      const palmAdvance = (thumb ? 0.15 : 0.28) * handReach;
      let prev = [
        hand[0] + outward[0] * palmAdvance + across[0] * rootAcross,
        hand[1] + outward[1] * palmAdvance + across[1] * rootAcross,
        hand[2] + outward[2] * palmAdvance + across[2] * rootAcross,
      ];
      for (let segment = 1; segment <= 3; segment++) {
        const length = (thumb ? 0.18 : 0.24) * handReach;
        const direction = thumb
          ? vec3Normalize([
            outward[0] * 0.65 + across[0] * -0.55 * sideSign,
            outward[1] * 0.65 + across[1] * -0.55 * sideSign,
            outward[2] * 0.65 + across[2] * -0.55 * sideSign + forwardZ * 0.18,
          ])
          : outward;
        const p = [prev[0] + direction[0] * length, prev[1] + direction[1] * length, prev[2] + direction[2] * length];
        joints[`${side}Hand${finger}${segment}`] = p;
        prev = p;
      }
    }
  }
}

// Tail chain for quadrupeds: extends from the hips away from the chest, with a
// gentle droop. Pure seed — the user refines the markers.
function addTailJoints(joints, H) {
  const away = vec3Normalize(vec3Subtract(joints.Hips, joints.Spine2));
  if (vec3Length(away) < 1e-4) return;
  for (let i = 1; i <= 3; i++) {
    const t = 0.16 * i * H;
    joints[`Tail${i}`] = [
      joints.Hips[0] + away[0] * t,
      joints.Hips[1] + away[1] * t - 0.03 * i * H,
      joints.Hips[2] + away[2] * t,
    ];
  }
}

// Quadruped fallback when the topology pass can't resolve the mesh: a standing
// animal seen from the bounds. Spine runs horizontally along the facing axis;
// front limbs use the arm chain, hind limbs the leg chain.
function guessQuadrupedFromBounds({ min, max }, forwardZ = 1) {
  const H = max[1] - min[1];
  const cx = (min[0] + max[0]) / 2;
  const halfW = Math.max((max[0] - min[0]) / 2, 0.05 * H);
  const zAt = f => forwardZ > 0 ? min[2] + f * (max[2] - min[2]) : max[2] - f * (max[2] - min[2]);
  const y = f => min[1] + f * H;
  const legX = 0.55 * halfW;
  const frontZ = zAt(0.74), hindZ = zAt(0.24);
  const spineY = y(0.68);

  const joints = {
    Hips: [cx, spineY, hindZ],
    Spine: [cx, spineY + 0.01 * H, zAt(0.38)],
    Spine1: [cx, spineY + 0.02 * H, zAt(0.52)],
    Spine2: [cx, spineY + 0.02 * H, zAt(0.66)],
    Neck: [cx, y(0.78), zAt(0.84)],
    Head: [cx, y(0.88), zAt(0.95)],
  };
  for (const [side, sgn] of [['Left', 1], ['Right', -1]]) {
    const x = cx + sgn * forwardZ * legX;
    joints[side + 'Shoulder'] = [cx + sgn * forwardZ * 0.3 * legX, spineY, frontZ];
    joints[side + 'Arm'] = [x, y(0.55), frontZ];
    joints[side + 'ForeArm'] = [x, y(0.30), frontZ];
    joints[side + 'Hand'] = [x, y(0.06), frontZ];
    joints[side + 'UpLeg'] = [x, y(0.55), hindZ];
    joints[side + 'Leg'] = [x, y(0.30), hindZ];
    joints[side + 'Foot'] = [x, y(0.06), hindZ];
    joints[side + 'ToeBase'] = [x, y(0.02), hindZ + forwardZ * 0.05 * H];
  }
  return { joints, height: H, bounds: { min, max }, method: 'quadruped-bounds' };
}

function exportedJointName(presetId, preset, canonical) {
  if (preset.names[canonical]) return preset.names[canonical];
  const twist = /^(Left|Right)ForeArmTwist$/.exec(canonical);
  if (twist) {
    if (presetId === 'unreal') return `lowerarm_twist_01_${twist[1] === 'Left' ? 'l' : 'r'}`;
    if (presetId === 'blender') return `forearm_twist.${twist[1] === 'Left' ? 'L' : 'R'}`;
    if (presetId === 'unity') return `${twist[1]}LowerArmTwist`;
    return canonical;
  }
  const tail = /^Tail(\d+)$/.exec(canonical);
  if (tail) {
    if (presetId === 'unreal') return `tail_${tail[1].padStart(2, '0')}`;
    if (presetId === 'blender') return `tail.${tail[1].padStart(3, '0')}`;
    return canonical;
  }
  const m = /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)([123])$/.exec(canonical);
  if (!m) return canonical;
  const [, side, finger, segment] = m;
  if (presetId === 'unreal') return `${finger.toLowerCase()}_0${segment}_${side === 'Left' ? 'l' : 'r'}`;
  if (presetId === 'blender') return `f_${finger.toLowerCase()}.${String(segment).padStart(2, '0')}.${side === 'Left' ? 'L' : 'R'}`;
  return canonical;
}

export function validateJointLayout(joints, height, {
  partial = false, layout = DEFAULT_LAYOUT, allowCollapsed = false, referenceJoints = {},
} = {}) {
  if (!joints || typeof joints !== 'object' || Array.isArray(joints)) throw new Error('joints must be an object.');
  if (!Number.isFinite(height) || height <= 1e-6) throw new Error('Character bounds have zero or invalid height.');
  for (const [name, value] of Object.entries(joints)) {
    if (!Object.hasOwn(FULL_HIERARCHY, name) && !isCreatureJoint(name)) throw new Error(`Unknown autorig joint "${name}".`);
    if (!Array.isArray(value) || value.length !== 3 || value.some(v => !Number.isFinite(v))) {
      throw new Error(`Joint "${name}" must be an array of 3 finite numbers.`);
    }
  }
  if (partial) return true;
  for (const name of layout.order) if (!joints[name]) throw new Error(`Missing required joint "${name}".`);
  if (allowCollapsed) return true; // imported helper/deform joints may share an origin
  const minLength = height * 1e-4;
  for (const [name, parent] of Object.entries(layout.hierarchy)) {
    if (!parent) continue;
    if (vec3Length(vec3Subtract(joints[name], joints[parent])) < minLength) {
      // Preserve an authored coincident origin (e.g. Hips → Spine1 in FBX
      // rigs) during rebuilding, but still reject newly collapsed markers.
      if (referenceJoints[name] && referenceJoints[parent] &&
          vec3Length(vec3Subtract(referenceJoints[name], referenceJoints[parent])) < minLength &&
          vec3Length(vec3Subtract(joints[name], referenceJoints[name])) < minLength &&
          vec3Length(vec3Subtract(joints[parent], referenceJoints[parent])) < minLength) continue;
      throw new Error(`Joint "${name}" overlaps its parent "${parent}".`);
    }
  }
  return true;
}

// Weighting segment per bone: [start joint, end joint or offset fn]
function boneSegments(joints, H) {
  const seg = (a, b) => [joints[a], joints[b]];
  const ext = (a, off) => [joints[a], [joints[a][0] + off[0], joints[a][1] + off[1], joints[a][2] + off[2]]];
  const handDir = (arm, fore) => {
    const d = [joints[fore][0] - joints[arm][0], joints[fore][1] - joints[arm][1], joints[fore][2] - joints[arm][2]];
    const l = Math.hypot(...d) || 1;
    return [d[0] / l * 0.10 * H, d[1] / l * 0.10 * H, d[2] / l * 0.10 * H];
  };
  // Head continues along the neck→head axis (up for bipeds, forward for
  // quadrupeds and hunched characters) instead of a hardcoded vertical.
  const headDir = (() => {
    const d = vec3Subtract(joints.Head, joints.Neck);
    const l = vec3Length(d) || 1;
    return [d[0] / l * 0.11 * H, d[1] / l * 0.11 * H, d[2] / l * 0.11 * H];
  })();
  const segments = {
    Hips: seg('Hips', 'Spine'),
    Spine: seg('Spine', 'Spine1'),
    Spine1: seg('Spine1', 'Spine2'),
    Spine2: seg('Spine2', 'Neck'),
    Neck: seg('Neck', 'Head'),
    Head: ext('Head', headDir),
    LeftShoulder: seg('LeftShoulder', 'LeftArm'),
    LeftArm: seg('LeftArm', 'LeftForeArm'),
    LeftForeArm: seg('LeftForeArm', 'LeftHand'),
    LeftHand: ext('LeftHand', handDir('LeftForeArm', 'LeftHand')),
    RightShoulder: seg('RightShoulder', 'RightArm'),
    RightArm: seg('RightArm', 'RightForeArm'),
    RightForeArm: seg('RightForeArm', 'RightHand'),
    RightHand: ext('RightHand', handDir('RightForeArm', 'RightHand')),
    LeftUpLeg: seg('LeftUpLeg', 'LeftLeg'),
    LeftLeg: seg('LeftLeg', 'LeftFoot'),
    LeftFoot: seg('LeftFoot', 'LeftToeBase'),
    LeftToeBase: ext('LeftToeBase', [0, 0, 0.05 * H * Math.sign(joints.LeftToeBase[2] - joints.LeftFoot[2] || 1)]),
    RightUpLeg: seg('RightUpLeg', 'RightLeg'),
    RightLeg: seg('RightLeg', 'RightFoot'),
    RightFoot: seg('RightFoot', 'RightToeBase'),
    RightToeBase: ext('RightToeBase', [0, 0, 0.05 * H * Math.sign(joints.RightToeBase[2] - joints.RightFoot[2] || 1)]),
  };
  // Twist bones: split the forearm span so weights fade elbow→twist→wrist and
  // the runtime roll driver produces a smooth candy-wrapper-free wrist.
  for (const side of ['Left', 'Right']) {
    const twist = `${side}ForeArmTwist`;
    if (!joints[twist]) continue;
    segments[`${side}ForeArm`] = seg(`${side}ForeArm`, twist);
    segments[twist] = seg(twist, `${side}Hand`);
  }
  // Tail chain (quadrupeds): only when the layout includes it.
  if (joints.Tail1) {
    segments.Tail1 = seg('Tail1', 'Tail2');
    segments.Tail2 = seg('Tail2', 'Tail3');
    segments.Tail3 = ext('Tail3', vec3Subtract(joints.Tail3, joints.Tail2));
  }
  for (const side of ['Left', 'Right']) {
    for (const finger of FINGER_NAMES) {
      if (!joints[`${side}Hand${finger}1`]) continue; // finger not in this layout
      for (let n = 1; n <= 3; n++) {
        const name = `${side}Hand${finger}${n}`;
        const next = n < 3 ? `${side}Hand${finger}${n + 1}` : null;
        const previous = `${side}Hand${finger}${n - 1}`;
        segments[name] = next ? seg(name, next) : ext(name, vec3Subtract(joints[name], joints[previous]));
      }
    }
  }
  return segments;
}

// How far from its leg bones the skin of a leg can be: from the thickness just
// above the paw, and never less than a fair share of the bone's own length.
function legFlesh(parts, joints, order, segments) {
  const reach = new Float64Array(order.length).fill(Infinity);
  for (const side of ['Left', 'Right']) for (const chain of [['UpLeg', 'Leg', 'Foot', 'ToeBase'], ['Arm', 'ForeArm', 'Hand']]) {
    const bones = chain.map(n => order.indexOf(side + n)).filter(b => b >= 0);
    if (bones.length < 3) continue;
    const [a, e] = segments[bones[2]], thickness = [], others = segments.map((q, b) => [q, b]).filter(([, b]) => /(Foot|Hand|ToeBase)$/.test(order[b]) && !bones.includes(b));
    for (const { positions, count } of parts) for (let v = 0, step = Math.max(1, Math.floor(count / 20000)); v < count; v += step) {
      const p = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
      if (p[1] > 0.8 * a[1]) continue;
      const d = distPointSegment(p, a, e);
      if (others.every(([q]) => distPointSegment(p, q[0], q[1]) > d)) thickness.push(d);
    }
    if (thickness.length < 6) continue;
    const r = median(thickness), length = b => vec3Length(vec3Subtract(segments[b][1], segments[b][0]));
    reach[bones[0]] = Math.max(3 * r, 0.9 * length(bones[0]));
    reach[bones[1]] = Math.max(2.2 * r, 0.5 * length(bones[1]));
    for (const b of bones.slice(2)) reach[b] = Math.max(2.4 * r, 0.8 * length(b));
  }
  return reach;
}

// Creature bones: each joint owns the span to the next joint of its chain, and
// chain ends reach to the tip of the skin they carry (muzzle, paw, wing tip),
// measured on the vertices closest to them.
const CHAIN_NEXT = { Hips: ['Spine'], Shoulder: ['Arm'], Arm: ['ForeArm'], ForeArm: ['Hand'], UpLeg: ['Leg'], Leg: ['Foot'], Foot: ['ToeBase'] };
function creatureSegments(rigLayout, joints, H, vertices) {
  const { hierarchy, order } = rigLayout, children = new Map(order.map(n => [n, []]));
  for (const n of order) if (hierarchy[n]) children.get(hierarchy[n]).push(n);
  const segments = {}, ends = [];
  for (const name of order) {
    const kids = children.get(name), side = /^(Left|Right)/.exec(name)?.[0] || '';
    const numbered = /^(.*?)(\d+)$/.exec(name);
    const wanted = [...(CHAIN_NEXT[name.slice(side.length)] || []).map(n => side + n), numbered && `${numbered[1]}${Number(numbered[2]) + 1}`,
      name === 'Spine' || name === 'Neck' ? `${name}1` : null];
    // Core chain: the last spine joint carries the neck, the last neck joint the head.
    const next = wanted.find(n => kids.includes(n)) || kids.find(n => n === 'Neck' || n === 'Head');
    if (next) { segments[name] = [joints[name], joints[next]]; continue; }
    const parent = hierarchy[name];
    const d = parent ? vec3Normalize(vec3Subtract(joints[name], joints[parent])) : [0, 1, 0];
    segments[name] = [joints[name], joints[name].map((v, k) => v + d[k] * 0.05 * H)];
    ends.push({ name, reach: [], direction: d });
  }
  const list = order.map(n => segments[n]), endOf = new Map(ends.map(e => [order.indexOf(e.name), e]));
  for (const p of vertices) {
    let best = -1, distance = Infinity;
    for (let b = 0; b < list.length; b++) {
      const d = distPointSegment(p, list[b][0], list[b][1]);
      if (d < distance) { distance = d; best = b; }
    }
    endOf.get(best)?.reach.push(p);
  }
  for (const e of ends) {
    if (e.reach.length < 4) continue;
    const from = joints[e.name];
    const far = e.reach.map(p => [vec3Length(vec3Subtract(p, from)), p]).filter(([, p]) => {
      const d = vec3Subtract(p, from); // tips lie ahead, not back over the parent bone
      return d[0] * e.direction[0] + d[1] * e.direction[1] + d[2] * e.direction[2] > -0.25 * vec3Length(d);
    }).sort((a, b) => b[0] - a[0]);
    if (!far.length) continue;
    const tip = centroidOf(far.slice(0, Math.max(1, Math.ceil(far.length * 0.12))).map(([, p]) => p));
    if (vec3Length(vec3Subtract(tip, from)) > 0.02 * H) segments[e.name] = [from, tip];
  }
  return segments;
}

function distPointSegment(p, a, b) {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
  const abLen2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
  let t = abLen2 > 0 ? (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / abLen2 : 0;
  t = Math.max(0, Math.min(1, t));
  const dx = p[0] - (a[0] + ab[0] * t);
  const dy = p[1] - (a[1] + ab[1] * t);
  const dz = p[2] - (a[2] + ab[2] * t);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

// The same for a list of segments: → (index, x, y, z) => distance.
function segmentDistances(list) {
  const S = Float64Array.from(list.flatMap(([a, b]) => {
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    return [...a, ...ab, ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2]];
  }));
  return (i, x, y, z) => {
    const o = i * 7, a0 = S[o], a1 = S[o + 1], a2 = S[o + 2], b0 = S[o + 3], b1 = S[o + 4], b2 = S[o + 5], length2 = S[o + 6];
    let t = length2 > 0 ? ((x - a0) * b0 + (y - a1) * b1 + (z - a2) * b2) / length2 : 0;
    t = t > 0 ? (t < 1 ? t : 1) : 0;
    const dx = x - (a0 + b0 * t), dy = y - (a1 + b1 * t), dz = z - (a2 + b2 * t);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  };
}

// Verify the actual exported palette and every vertex, not just ideal marker
// matrices. Failure aborts generation before the editor replaces its source.
export function validateRestSkin(doc, height) {
  let vertices = 0, maxError = 0, maxWeightError = 0;
  for (const node of doc.getRoot().listNodes()) {
    const skin = node.getSkin(), mesh = node.getMesh();
    if (!skin || !mesh) continue;
    const palette = skin.listJoints().map((joint, i) => mat4Mul(joint.getWorldMatrix(),
      skin.getInverseBindMatrices()?.getElement(i, []) || MAT4_IDENTITY));
    if (palette.some(m => Array.from(m).some(v => !Number.isFinite(v)))) throw new Error('Rig validation failed: non-finite bind matrix.');
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const weights = prim.getAttribute('WEIGHTS_0'), indices = prim.getAttribute('JOINTS_0');
      if (!weights || !indices || weights.getCount() !== pos.getCount() || indices.getCount() !== pos.getCount()) {
        throw new Error('Rig validation failed: missing or incomplete vertex weights.');
      }
      const p = [0, 0, 0], w = [0, 0, 0, 0], j = [0, 0, 0, 0], count = pos.getCount();
      for (let v = 0; v < count; v++) {
        pos.getElement(v, p); weights.getElement(v, w); indices.getElement(v, j);
        let total = 0, x = 0, y = 0, z = 0;
        for (let k = 0; k < 4; k++) {
          const m = palette[j[k]];
          if (!Number.isFinite(w[k]) || w[k] < 0 || !Number.isInteger(j[k]) || !m) {
            throw new Error(`Rig validation failed: invalid influence at vertex ${v}.`);
          }
          total += w[k];
          x += w[k] * (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]);
          y += w[k] * (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]);
          z += w[k] * (m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]);
        }
        const error = Math.hypot(x - p[0], y - p[1], z - p[2]);
        if (!Number.isFinite(error)) throw new Error(`Rig validation failed: invalid rest position at vertex ${v}.`);
        maxError = Math.max(maxError, error);
        maxWeightError = Math.max(maxWeightError, Math.abs(total - 1));
        vertices++;
      }
    }
  }
  if (!vertices || maxWeightError > 1e-5 || maxError > height * 2e-5) {
    throw new Error('Rig validation failed: the generated skin changes the rest shape. Check model scale and joint positions.');
  }
  return { passed: true, vertices, maxPositionError: maxError, maxWeightError, tolerance: height * 2e-5 };
}

// ── Deformation stress test ──────────────────────────────────────────────────
// Poses the bind skeleton in a few extreme poses and skins sampled triangles
// with plain linear blend skinning (what every runtime does), then measures
// per joint region: edge distortion (stretch/compression ratios), triangles
// that collapse or fold over against the rotation they should follow, and the
// forearm volume lost under a 90° wrist twist (candy wrapper). Rotations are
// applied in the bind (world) frame about each joint, so the result does not
// depend on bone orientations. parts: [{ positions, indices, joints, weights }]
// with world positions and 4 skin influences per vertex indexing `order`.
const rotationMatrix = (axis, angle) => {
  const [x, y, z] = vec3Normalize(axis), c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c];
};
const vec3Cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const vec3Dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
// Rotation taking unit d0 onto unit d1.
function rotationBetween(d0, d1) {
  const axis = vec3Cross(d0, d1), c = Math.max(-1, Math.min(1, vec3Dot(d0, d1)));
  if (vec3Length(axis) < 1e-6) {
    if (c > 0) return null;
    const ref = Math.abs(d0[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    return rotationMatrix(vec3Cross(d0, ref), Math.PI);
  }
  return rotationMatrix(axis, Math.acos(c));
}

const DEG = Math.PI / 180;
const FINGER_CURL = [60, 75, 55];

function stressPoses(joints, order, { forward, left, fingerSides = [], twist = false }) {
  const up = vec3Normalize(vec3Cross(forward, left));
  const knee = vec3Cross(up, forward); // shin swings back, thigh forward about −knee
  const has = name => order.includes(name) && joints[name];
  const dir = (a, b) => vec3Normalize(vec3Subtract(joints[b], joints[a]));
  const poses = [];
  const sides = ['Left', 'Right'].filter(s => has(`${s}UpLeg`) && has(`${s}Leg`) && has(`${s}Arm`));
  poses.push({ name: 'squat', label: 'squat (hips 90°, knees 100°)', allow: [2.0, 8], rotations: Object.fromEntries(sides.flatMap(s => [
    [`${s}UpLeg`, rotationMatrix(knee, -90 * DEG)], [`${s}Leg`, rotationMatrix(knee, 100 * DEG)]])) });
  const armTo = target => Object.fromEntries(sides.map(s => {
    const out = s === 'Left' ? left : left.map(v => -v);
    const goal = vec3Normalize(target(out));
    return [`${s}Arm`, rotationBetween(dir(`${s}Arm`, `${s}ForeArm`), goal)];
  }).filter(([, r]) => r));
  poses.push({ name: 'armsUp', label: 'arms raised 120°', allow: [1.8, 4], rotations: armTo(out => up.map((v, i) => v * Math.cos(30 * DEG) + out[i] * Math.sin(30 * DEG))) });
  poses.push({ name: 'armsDown', label: 'arms down', allow: [1.8, 4], rotations: armTo(out => up.map((v, i) => -v * Math.cos(10 * DEG) + out[i] * Math.sin(10 * DEG))) });
  poses.push({ name: 'elbows', label: 'elbows bent 130°', allow: [2.2, 8], rotations: Object.fromEntries(sides.map(s => {
    const d = dir(`${s}ForeArm`, `${s}Hand`);
    let axis = vec3Cross(d, forward);
    if (vec3Length(axis) < 0.3) axis = vec3Cross(d, up);
    return [`${s}ForeArm`, rotationMatrix(axis, 130 * DEG)];
  })) });
  poses.push({ name: 'torsoTwist', label: 'torso twist 45°', allow: [1.6, 2], rotations: Object.fromEntries(['Spine', 'Spine1', 'Spine2']
    .filter(has).map((name, _, all) => [name, rotationMatrix(up, 45 * DEG / all.length)])) });
  poses.push({ name: 'headTurn', label: 'head turn 60°', allow: [1.6, 2], rotations: Object.fromEntries([['Neck', 25], ['Head', 35]]
    .filter(([n]) => has(n)).map(([n, a]) => [n, rotationMatrix(up, a * DEG)])) });
  poses.push({ name: 'wristTwist', label: 'wrist twist 90°', allow: [1.7, 2], candy: true, rotations: Object.fromEntries(sides.flatMap(s => {
    const axis = dir(`${s}ForeArm`, `${s}Hand`), tw = `${s}ForeArmTwist`;
    return twist && has(tw) ? [[tw, rotationMatrix(axis, 45 * DEG)], [`${s}Hand`, rotationMatrix(axis, 45 * DEG)]]
      : [[`${s}Hand`, rotationMatrix(axis, 90 * DEG)]];
  })) });
  const curl = {};
  for (const s of fingerSides) {
    const knuckles = ['Index', 'Pinky', 'Ring', 'Middle'].map(f => `${s}Hand${f}1`).filter(has);
    for (const f of ALL_FINGER_NAMES) {
      if (f === 'Thumb' || !has(`${s}Hand${f}1`) || !has(`${s}Hand${f}2`)) continue;
      const d = dir(`${s}Hand${f}1`, `${s}Hand${f}2`);
      let palm = knuckles.length >= 2 ? vec3Normalize(vec3Cross(d, vec3Subtract(joints[knuckles[0]], joints[knuckles[1]]))) : up.map(v => -v);
      if (s === 'Right' && knuckles.length >= 2) palm = palm.map(v => -v);
      const axis = vec3Cross(d, palm);
      if (vec3Length(axis) < 1e-3) continue;
      [1, 2, 3].forEach(n => { if (has(`${s}Hand${f}${n}`)) curl[`${s}Hand${f}${n}`] = rotationMatrix(axis, FINGER_CURL[n - 1] * DEG); });
    }
  }
  if (Object.keys(curl).length) poses.push({ name: 'fingerCurl', label: 'fingers curled', allow: [2.0, 5], rotations: curl });
  return poses.filter(p => Object.keys(p.rotations).length);
}

// The same idea for animals: a long stride, a crouch, the neck to the ground,
// a turning spine, a swinging tail and beating wings.
function creatureStressPoses(joints, order, { forward, left }) {
  const up = vec3Normalize(vec3Cross(forward, left)), pitch = left; // +pitch: forward → down
  const has = name => order.includes(name) && joints[name];
  const chain = pattern => order.filter(n => pattern.test(n));
  const share = (names, axis, total) => Object.fromEntries(names.map(n => [n, rotationMatrix(axis, total * DEG / names.length)]));
  const poses = [];
  const stride = {}, crouch = {};
  for (const side of ['Left', 'Right']) {
    const s = side === 'Left' ? 1 : -1;
    // Hind and front limbs that stand under the body swing about the lateral axis.
    for (const [a, b, c, phase] of [['UpLeg', 'Leg', 'Foot', 1], ['Arm', 'ForeArm', 'Hand', -1]]) {
      const [A, B, C] = [a, b, c].map(n => side + n);
      if (!has(A) || !has(B) || !has(C)) continue;
      const d = vec3Normalize(vec3Subtract(joints[C], joints[A]));
      if (vec3Dot(d, up) > -0.6) continue; // a wing or an arm, not a leg
      const bend = vec3Dot(vec3Subtract(joints[B], joints[A]), forward) - vec3Dot(d, forward) * vec3Dot(vec3Subtract(joints[B], joints[A]), d) >= 0 ? 1 : -1;
      stride[A] = rotationMatrix(pitch, 35 * s * phase * DEG);
      crouch[A] = rotationMatrix(pitch, -40 * bend * DEG);
      crouch[B] = rotationMatrix(pitch, 75 * bend * DEG);
      crouch[C] = rotationMatrix(pitch, -35 * bend * DEG);
    }
  }
  for (const n of chain(/Leg\d+_1$/)) {
    const s = n.startsWith('Left') ? 1 : -1;
    stride[n] = rotationMatrix(up, 25 * s * DEG);
    crouch[n] = rotationMatrix(forward, 20 * s * DEG);
    const knee = n.replace(/1$/, '2');
    if (has(knee)) crouch[knee] = rotationMatrix(forward, -40 * s * DEG);
  }
  poses.push({ name: 'stride', label: 'long stride', allow: [1.8, 5], rotations: stride });
  poses.push({ name: 'crouch', label: 'crouch', allow: [2.0, 8], rotations: crouch });
  poses.push({ name: 'neckDown', label: 'head lowered 50°', allow: [1.7, 4], rotations: share(chain(/^(Neck\d*|Head)$/), pitch, 50) });
  poses.push({ name: 'bodyTurn', label: 'body turned 40°', allow: [1.6, 3], rotations: share(chain(/^Spine\d*$/), up, 40) });
  poses.push({ name: 'tailSwing', label: 'tail swung 60°', allow: [1.7, 4], rotations: share(chain(/^Tail\d+$/), up, 60) });
  const beat = {};
  for (const side of ['Left', 'Right']) {
    const s = side === 'Left' ? 1 : -1;
    const root = has(`${side}Wing1`) ? `${side}Wing1` : has(`${side}Arm`) && !stride[`${side}Arm`] ? `${side}Arm` : null;
    if (root) beat[root] = rotationMatrix(forward, 45 * s * DEG);
    for (const fin of chain(new RegExp(`^${side}Fin\\d+_1$`))) beat[fin] = rotationMatrix(forward, 30 * s * DEG);
  }
  poses.push({ name: 'wingBeat', label: 'wings or fins beating', allow: [1.8, 5], rotations: beat });
  return poses.filter(p => Object.keys(p.rotations).length);
}

const regionOf = name => /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)\d$/.test(name)
  ? `${name.startsWith('Left') ? 'Left' : 'Right'}HandFingers` : name;

export function deformationStressTest({ parts, order, hierarchy, joints, height: H, forward = [0, 0, 1], left = [1, 0, 0],
  fingerSides = [], twist = false, creature = false, maxTriangles = 60000 }) {
  const t0 = Date.now();
  const poses = (creature ? creatureStressPoses : stressPoses)(joints, order, { forward: vec3Normalize(forward), left: vec3Normalize(left), fingerSides, twist });
  const stressJoints = [...new Set(poses.flatMap(p => Object.keys(p.rotations)))];
  const stressPos = stressJoints.map(n => joints[n]);
  const capOf = stressJoints.map(n => /Hand(Thumb|Index|Middle|Ring|Pinky)/.test(n) ? 0.03 * H : 0.15 * H);
  // Stride-sampled triangles, each assigned to its nearest stressed joint.
  let totalTris = 0;
  for (const p of parts) totalTris += Math.floor((p.indices ? p.indices.length : p.positions.length / 3) / 3);
  const stride = Math.max(1, Math.ceil(totalTris / maxTriangles));
  const tris = []; // [partIndex, a, b, c, region]
  let seen = 0;
  parts.forEach((p, pi) => {
    const n = Math.floor((p.indices ? p.indices.length : p.positions.length / 3) / 3);
    for (let t = 0; t < n; t++, seen++) {
      if (seen % stride) continue;
      const a = p.indices ? p.indices[t * 3] : t * 3, b = p.indices ? p.indices[t * 3 + 1] : t * 3 + 1, c = p.indices ? p.indices[t * 3 + 2] : t * 3 + 2;
      const P = p.positions;
      const cx = (P[a * 3] + P[b * 3] + P[c * 3]) / 3, cy = (P[a * 3 + 1] + P[b * 3 + 1] + P[c * 3 + 1]) / 3, cz = (P[a * 3 + 2] + P[b * 3 + 2] + P[c * 3 + 2]) / 3;
      let best = -1, bd = Infinity;
      for (let j = 0; j < stressPos.length; j++) {
        const q = stressPos[j], d = Math.hypot(cx - q[0], cy - q[1], cz - q[2]);
        if (d < bd && d < capOf[j]) { bd = d; best = j; }
      }
      if (best >= 0) tris.push([pi, a, b, c, best]);
    }
  });
  const index = new Map(order.map((n, i) => [n, i]));
  const vertexOf = (p, v) => [p.positions[v * 3], p.positions[v * 3 + 1], p.positions[v * 3 + 2]];
  const lbs = (G, p, v) => {
    const out = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let k = 0; k < 4; k++) {
      const w = p.weights[v * 4 + k];
      if (!(w > 0)) continue;
      const g = G[p.joints[v * 4 + k]];
      for (let i = 0; i < 12; i++) out[i] += w * g[i];
    }
    return out;
  };
  const apply = (m, x) => [m[0] * x[0] + m[1] * x[1] + m[2] * x[2] + m[3], m[4] * x[0] + m[5] * x[1] + m[6] * x[2] + m[7], m[8] * x[0] + m[9] * x[1] + m[10] * x[2] + m[11]];
  const regionNames = stressJoints.map(regionOf), corner = [0, 0, 0];
  const rest = new Float64Array(9), posed = new Float64Array(9), n0 = new Float64Array(3), n1 = new Float64Array(3), mats = [0, 1, 2].map(() => new Float64Array(12));
  const normalOf = (t, out) => {
    const ax = t[3] - t[0], ay = t[4] - t[1], az = t[5] - t[2], bx = t[6] - t[0], by = t[7] - t[1], bz = t[8] - t[2];
    out[0] = ay * bz - az * by; out[1] = az * bx - ax * bz; out[2] = ax * by - ay * bx;
  };
  const regions = {};
  const report = [];
  for (const pose of poses) {
    // Bind-relative joint transforms G_j = G_parent · T(p)·R·T(−p).
    const G = new Array(order.length);
    order.forEach((name, i) => {
      const parent = hierarchy[name] ? G[index.get(hierarchy[name])] : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
      const R = pose.rotations[name];
      if (!R) { G[i] = parent; return; }
      const p = joints[name];
      const t = [p[0] - (R[0] * p[0] + R[1] * p[1] + R[2] * p[2]), p[1] - (R[3] * p[0] + R[4] * p[1] + R[5] * p[2]), p[2] - (R[6] * p[0] + R[7] * p[1] + R[8] * p[2])];
      const local = [R[0], R[1], R[2], t[0], R[3], R[4], R[5], t[1], R[6], R[7], R[8], t[2]];
      const out = new Array(12);
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) out[r * 4 + c] = parent[r * 4] * local[c] + parent[r * 4 + 1] * local[4 + c] + parent[r * 4 + 2] * local[8 + c];
        out[r * 4 + 3] = parent[r * 4] * local[3] + parent[r * 4 + 1] * local[7] + parent[r * 4 + 2] * local[11] + parent[r * 4 + 3];
      }
      G[i] = out;
    });
    const active = new Set(Object.keys(pose.rotations).map(n => stressJoints.indexOf(n)));
    const stats = new Map(); // region → { ratios[], tris, inverted, collapsed }
    for (const [pi, a, b, c, j] of tris) {
      if (!active.has(j)) continue;
      const p = parts[pi];
      const key = regionNames[j];
      let s = stats.get(key);
      if (!s) stats.set(key, s = { ratios: [], tris: 0, inverted: 0, collapsed: 0 });
      s.tris++;
      corner[0] = a; corner[1] = b; corner[2] = c;
      for (let k = 0; k < 3; k++) {
        const v = corner[k], x = p.positions[v * 3], y = p.positions[v * 3 + 1], z = p.positions[v * 3 + 2], m = mats[k];
        m.fill(0);
        for (let i = 0; i < 4; i++) {
          const w = p.weights[v * 4 + i];
          if (!(w > 0)) continue;
          const g = G[p.joints[v * 4 + i]];
          for (let e = 0; e < 12; e++) m[e] += w * g[e];
        }
        rest[k * 3] = x; rest[k * 3 + 1] = y; rest[k * 3 + 2] = z;
        for (let r = 0; r < 3; r++) posed[k * 3 + r] = m[r * 4] * x + m[r * 4 + 1] * y + m[r * 4 + 2] * z + m[r * 4 + 3];
      }
      for (let e = 0; e < 9; e += 3) {
        const n = (e + 3) % 9;
        const l0 = Math.hypot(rest[n] - rest[e], rest[n + 1] - rest[e + 1], rest[n + 2] - rest[e + 2]);
        if (l0 > 1e-9 * H) s.ratios.push(Math.hypot(posed[n] - posed[e], posed[n + 1] - posed[e + 1], posed[n + 2] - posed[e + 2]) / l0);
      }
      normalOf(rest, n0); normalOf(posed, n1);
      const a0 = Math.hypot(n0[0], n0[1], n0[2]);
      if (!(a0 > 1e-12 * H * H)) continue;
      if (Math.hypot(n1[0], n1[1], n1[2]) < 0.1 * a0) { s.collapsed++; continue; }
      let facing = 0;
      for (let r = 0; r < 3; r++) {
        let turned = 0;
        for (let k = 0; k < 3; k++) { const e = r * 4 + k, m = (mats[0][e] + mats[1][e] + mats[2][e]) / 3; turned += m * n0[k]; }
        facing += n1[r] * turned;
      }
      if (facing < 0) s.inverted++;
    }
    // Candy wrapper: worst forearm cross-section radius kept under the twist.
    let candy = null;
    if (pose.candy) {
      candy = {};
      for (const side of ['Left', 'Right']) {
        const fa = joints[`${side}ForeArm`], hand = joints[`${side}Hand`];
        if (!fa || !hand || !pose.rotations[`${side}Hand`]) continue;
        const axis = vec3Subtract(hand, fa), len = vec3Length(axis), u = axis.map(v => v / (len || 1));
        const bins = Array.from({ length: 6 }, () => [0, 0]);
        const used = new Set();
        const arm = new Set([`${side}ForeArm`, `${side}ForeArmTwist`, `${side}Hand`].map(n => index.get(n)).filter(i => i !== undefined));
        for (const [pi, a, b, c] of tris) for (const v of [a, b, c]) {
          const p = parts[pi], key = pi * 1e9 + v;
          if (used.has(key) || !arm.has(p.joints[v * 4])) continue; // forearm skin only
          const x = vertexOf(p, v), rel = vec3Subtract(x, fa), t = vec3Dot(rel, u) / len;
          if (t < 0.4 || t > 1) continue;
          const perp = rel.map((r, i) => r - u[i] * t * len), r0 = vec3Length(perp);
          if (r0 > 0.08 * H || r0 < 1e-6 * H) continue;
          used.add(key);
          const y = vec3Subtract(apply(lbs(G, p, v), x), fa), along = vec3Dot(y, u);
          const r1 = vec3Length(y.map((r, i) => r - u[i] * along));
          const bin = bins[Math.min(5, Math.floor((t - 0.4) / 0.1))];
          bin[0] += r0; bin[1] += r1;
        }
        const kept = bins.filter(([r0]) => r0 > 0).map(([r0, r1]) => r1 / r0);
        if (kept.length) candy[side] = +(1 - Math.min(...kept)).toFixed(3);
      }
    }
    const poseRow = { name: pose.name, label: pose.label, joints: Object.keys(pose.rotations), regions: {} };
    for (const [key, s] of stats) {
      const ratios = Float64Array.from(s.ratios).sort();
      const distortion = Float64Array.from(s.ratios, r => (r > 1 ? r : 1 / Math.max(r, 1e-6))).sort();
      const q = (arr, f) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(f * (arr.length - 1)))] : 1;
      const row = {
        triangles: s.tris,
        distortionP95: +q(distortion, 0.95).toFixed(3), distortionMax: +q(distortion, 1).toFixed(3),
        stretchMax: +q(ratios, 1).toFixed(3), compressMin: +q(ratios, 0).toFixed(3),
        invertedPct: +(100 * s.inverted / Math.max(1, s.tris)).toFixed(2), collapsedPct: +(100 * s.collapsed / Math.max(1, s.tris)).toFixed(2),
      };
      const side = key.startsWith('Left') ? 'Left' : key.startsWith('Right') ? 'Right' : null;
      const loss = candy && side && /Hand$/.test(key) ? candy[side] : undefined;
      if (loss !== undefined) row.candyWrapperLoss = loss;
      // 0..1 against what linear blend skinning of artist rigs reaches in the
      // same pose (pose.allow = [p95 distortion, % folded]): a 130° elbow or a
      // deep squat always folds a little at the crease.
      const [okP95, okFold] = pose.allow;
      const fold = row.invertedPct + 0.5 * row.collapsedPct;
      const parts3 = [Math.max(0, row.distortionP95 - okP95) / DEFORM_P95_SPAN, Math.max(0, fold - okFold) / DEFORM_FOLD_SPAN,
        loss !== undefined ? Math.max(0, loss - DEFORM_CANDY_OK) * 2 : 0];
      // Too few sampled triangles to judge: report, never penalize.
      row.score = s.tris < 8 ? 1 : +Math.max(0, Math.min(1, 1 - parts3[0] - parts3[1] - parts3[2])).toFixed(3);
      const issues = [];
      if (row.score < DEFORM_ISSUE_SCORE) {
        if (parts3[1] >= 0.15) issues.push(`${key}: ${(row.invertedPct + row.collapsedPct).toFixed(1)}% of triangles fold or collapse (${pose.label}).`);
        if (parts3[0] >= 0.15) issues.push(`${key}: edges distort ${row.distortionP95.toFixed(1)}× (p95, ${pose.label}).`);
        if (parts3[2] >= 0.15) issues.push(`${key}: forearm loses ${(loss * 100).toFixed(0)}% of its radius (${pose.label}); consider twist bones.`);
      }
      row.issues = issues;
      poseRow.regions[key] = row;
      const region = regions[key];
      if (!region || row.score < region.score) regions[key] = { score: row.score, pose: pose.name, issues, ...row };
      else region.issues = [...new Set([...region.issues, ...issues])];
    }
    if (candy) poseRow.candyWrapper = candy;
    report.push(poseRow);
  }
  let worst = null;
  for (const [key, r] of Object.entries(regions)) if (!worst || r.score < worst.score) worst = { region: key, ...r };
  const scores = Object.values(regions).map(r => r.score);
  return {
    score: scores.length ? +(scores.reduce((x, y) => x + y, 0) / scores.length).toFixed(3) : 1, // mean region score
    poses: report,
    worst: worst ? { region: worst.region, pose: worst.pose, score: worst.score, distortionP95: worst.distortionP95,
      invertedPct: worst.invertedPct, collapsedPct: worst.collapsedPct, issues: worst.issues } : null,
    regions: Object.fromEntries(Object.entries(regions).map(([k, r]) => [k, { score: r.score, pose: r.pose, issues: r.issues,
      distortionP95: r.distortionP95, invertedPct: r.invertedPct, collapsedPct: r.collapsedPct,
      ...(r.candyWrapperLoss !== undefined ? { candyWrapperLoss: r.candyWrapperLoss } : {}) }])),
    sampledTriangles: tris.length, stride, ms: Date.now() - t0,
  };
}
const DEFORM_P95_SPAN = 1.2, DEFORM_FOLD_SPAN = 15, DEFORM_CANDY_OK = 0.35, DEFORM_ISSUE_SCORE = 0.6;

// ── Mesh vertex adjacency (for weight smoothing) ─────────────────────────────
// Welds vertices by position (split UV/normal seams share one logical vertex so
// smoothing crosses the seam) and returns, per logical vertex, the set of
// logical neighbours from the triangle edges. Smoothing weights across this
// graph removes the hard creases pure proximity weighting leaves at elbows,
// knees, armpits and the crotch.
// All weighted primitives share one index space (part.offset): coincident
// vertices weld ACROSS primitives too, so split bodies (Body/Tops/Shoes),
// material splits and UV seams duplicated between primitives smooth as one
// surface and their seam vertices end up with identical weights.
function buildJointAdjacency(parts, count, weldEps) {
  // Weld: quantize positions to a grid, map duplicate coords to one repId
  // (open-addressing hash on the quantized coords; exact compare on hit).
  const inv = 1 / Math.max(weldEps, 1e-8);
  const repOf = new Int32Array(count);
  const qx = new Float64Array(count), qy = new Float64Array(count), qz = new Float64Array(count);
  let size = 1;
  while (size < count * 2) size <<= 1;
  const table = new Int32Array(size).fill(-1), mask = size - 1;
  for (const { positions, offset } of parts) {
    const n = positions.length / 3;
    for (let i = 0; i < n; i++) {
      const v = offset + i;
      const kx = Math.round(positions[i * 3] * inv), ky = Math.round(positions[i * 3 + 1] * inv), kz = Math.round(positions[i * 3 + 2] * inv);
      qx[v] = kx; qy[v] = ky; qz[v] = kz;
      let h = (Math.imul(kx | 0, 73856093) ^ Math.imul(ky | 0, 19349663) ^ Math.imul(kz | 0, 83492791)) & mask;
      let rep = -1;
      for (;;) {
        const r = table[h];
        if (r < 0) { table[h] = v; break; }
        if (qx[r] === kx && qy[r] === ky && qz[r] === kz) { rep = r; break; }
        h = (h + 1) & mask;
      }
      repOf[v] = rep < 0 ? v : rep;
    }
  }
  // Compressed adjacency over representatives (typed arrays: million-vertex
  // meshes would otherwise need a Set per vertex).
  const degree = new Int32Array(count);
  const eachEdge = visit => {
    for (const { positions, indices, offset } of parts) {
      const triCount = Math.floor((indices ? indices.length : positions.length / 3) / 3);
      for (let t = 0; t < triCount; t++) {
        const a = repOf[offset + (indices ? indices[t * 3] : t * 3)];
        const b = repOf[offset + (indices ? indices[t * 3 + 1] : t * 3 + 1)];
        const c = repOf[offset + (indices ? indices[t * 3 + 2] : t * 3 + 2)];
        if (a !== b) visit(a, b);
        if (b !== c) visit(b, c);
        if (c !== a) visit(c, a);
      }
    }
  };
  eachEdge((a, b) => { degree[a]++; degree[b]++; });
  const offsets = new Int32Array(count + 1);
  for (let v = 0; v < count; v++) offsets[v + 1] = offsets[v] + degree[v];
  const neighbors = new Int32Array(offsets[count]);
  const cursor = offsets.slice(0, count);
  eachEdge((a, b) => { neighbors[cursor[a]++] = b; neighbors[cursor[b]++] = a; });
  // Deduplicate each row in place (rows only shrink, writes trail reads).
  const start = new Int32Array(count + 1);
  let w = 0;
  for (let v = 0; v < count; v++) {
    start[v] = w;
    const row = neighbors.subarray(offsets[v], offsets[v + 1]).sort();
    let last = -1;
    for (const n of row) if (n !== last) { neighbors[w++] = n; last = n; }
  }
  start[count] = w;
  return { repOf, start, neighbors, count };
}

// Sparse per-vertex weights: the strongest `slots` bones per vertex. Dense
// count × bones fields do not fit million-vertex meshes with finger chains.
function createSparseWeights(count, slots, nBones) {
  return {
    slots, nBones,
    cols: nBones <= 256 ? new Uint8Array(count * slots) : new Uint16Array(count * slots),
    vals: new Float32Array(count * slots),
    acc: new Float64Array(nBones),
    touched: new Uint16Array(nBones),
    touchedCount: 0,
  };
}
function sparseAdd(field, b, w) {
  if (!(w > 0)) return;
  if (field.acc[b] === 0) field.touched[field.touchedCount++] = b;
  field.acc[b] += w;
}
function sparseAddRow(field, cols, vals, v, scale) {
  const base = v * field.slots;
  for (let k = 0; k < field.slots; k++) sparseAdd(field, cols[base + k], vals[base + k] * scale);
}
// Write the accumulated bones (strongest first) into row v and reset.
function sparseFlush(field, cols, vals, v) {
  const { slots, acc, touched } = field;
  const n = field.touchedCount;
  const order = Array.from(touched.subarray(0, n)).sort((a, b) => acc[b] - acc[a] || a - b);
  const base = v * slots;
  for (let k = 0; k < slots; k++) {
    const b = order[k];
    cols[base + k] = b === undefined ? 0 : b;
    vals[base + k] = b === undefined ? 0 : acc[b];
  }
  for (let i = 0; i < n; i++) acc[touched[i]] = 0;
  field.touchedCount = 0;
}

// Laplacian-smooth the sparse weights over the welded vertex graph. Uniform
// weights, `iters` Jacobi passes, `lambda` blend. Operates on representatives;
// duplicates copy their rep afterwards so seams stay watertight.
function smoothSparseWeights(field, adjacency, iters, lambda) {
  const { repOf, start, neighbors, count } = adjacency;
  const { cols, vals, slots } = field;
  // Collapse duplicates onto their representative (average of the group).
  const groupSize = new Int32Array(count);
  for (let v = 0; v < count; v++) groupSize[repOf[v]]++;
  const firstDup = new Int32Array(count + 1);
  for (let v = 0; v < count; v++) firstDup[v + 1] = firstDup[v] + (groupSize[v] > 1 ? groupSize[v] - 1 : 0);
  const dups = new Int32Array(firstDup[count]);
  const fill = firstDup.slice(0, count);
  for (let v = 0; v < count; v++) if (repOf[v] !== v) dups[fill[repOf[v]]++] = v;
  for (let r = 0; r < count; r++) {
    if (groupSize[r] <= 1 || repOf[r] !== r) continue;
    const scale = 1 / groupSize[r];
    sparseAddRow(field, cols, vals, r, scale);
    for (let i = firstDup[r]; i < firstDup[r + 1]; i++) sparseAddRow(field, cols, vals, dups[i], scale);
    sparseFlush(field, cols, vals, r);
  }
  const tmpCols = cols.slice(), tmpVals = vals.slice();
  for (let it = 0; it < iters; it++) {
    for (let r = 0; r < count; r++) {
      const n = start[r + 1] - start[r];
      if (n === 0) continue;
      sparseAddRow(field, cols, vals, r, 1 - lambda);
      for (let i = start[r]; i < start[r + 1]; i++) sparseAddRow(field, cols, vals, neighbors[i], lambda / n);
      sparseFlush(field, tmpCols, tmpVals, r);
    }
    for (let r = 0; r < count; r++) {
      if (start[r + 1] === start[r]) continue;
      cols.set(tmpCols.subarray(r * slots, (r + 1) * slots), r * slots);
      vals.set(tmpVals.subarray(r * slots, (r + 1) * slots), r * slots);
    }
  }
  // Broadcast representative rows back to their duplicates (watertight seams).
  for (let v = 0; v < count; v++) {
    const r = repOf[v];
    if (r === v) continue;
    cols.copyWithin(v * slots, r * slots, (r + 1) * slots);
    vals.copyWithin(v * slots, r * slots, (r + 1) * slots);
  }
}

// A limb modelled as its own piece (a wing, a leg, a tail pushed into the
// body) moves on its own: pieces that only brush against it let go of it.
// `limbOf` gives each column its limb, `anchor` the column that takes over.
function releasePieces(field, adjacency, limbOf, anchor, twin) {
  const { repOf, start, neighbors, count } = adjacency, { cols, vals, slots } = field, limbs = anchor.length;
  const root = new Int32Array(count).map((_, v) => v);
  const find = v => { while (root[v] !== v) { root[v] = root[root[v]]; v = root[v]; } return v; };
  for (let v = 0; v < count; v++) {
    if (repOf[v] !== v) { root[find(v)] = find(repOf[v]); continue; }
    for (let i = start[v]; i < start[v + 1]; i++) { const a = find(v), b = find(neighbors[i]); if (a !== b) root[a] = b; }
  }
  const pieceOf = new Int32Array(count), ids = new Map();
  for (let v = 0; v < count; v++) { const k = find(v); if (!ids.has(k)) ids.set(k, ids.size); pieceOf[v] = ids.get(k); }
  if (ids.size < 2) return 0;
  const share = new Float64Array(ids.size * limbs), size = new Float64Array(ids.size);
  for (let v = 0; v < count; v++) {
    size[pieceOf[v]]++;
    for (let k = v * slots; k < (v + 1) * slots; k++) if (vals[k] > 0 && limbOf[cols[k]] >= 0) share[pieceOf[v] * limbs + limbOf[cols[k]]] += vals[k];
  }
  const own = new Float64Array(limbs), all = new Float64Array(limbs);
  for (let i = 0; i < ids.size; i++) for (let l = 0; l < limbs; l++) { const w = share[i * limbs + l]; all[l] += w; if (w > 0.6 * size[i]) own[l] += w; }
  // A piece shared by both sides (a belly plate) belongs to the body.
  const brushes = (piece, l) => { const w = share[piece * limbs + l]; return w < 0.25 * size[piece] || (twin[l] >= 0 && w < 0.6 * size[piece] && share[piece * limbs + twin[l]] > 0.3 * w); };
  let released = 0;
  for (let v = 0; v < count; v++) {
    const piece = pieceOf[v];
    let changed = false;
    for (let k = v * slots; k < (v + 1) * slots; k++) {
      let b = cols[k]; const w = vals[k], l = w > 0 ? limbOf[b] : -1;
      if (l >= 0 && own[l] > 0.6 * all[l] && brushes(piece, l)) { b = anchor[l]; changed = true; }
      if (w > 0) sparseAdd(field, b, w);
    }
    if (changed) { released++; sparseFlush(field, cols, vals, v); }
    else { for (let i = 0; i < field.touchedCount; i++) field.acc[field.touched[i]] = 0; field.touchedCount = 0; }
  }
  return released;
}

// ── Main: rig a skinless GLB ─────────────────────────────────────────────────
/**
 * @param {Buffer|Uint8Array} buffer skinless GLB
 * @param {{ joints?: Record<string, [number,number,number]> }} options
 *        joints: world-space override for any of the Mixamo joint names.
 * @returns {Promise<Uint8Array>} rigged GLB
 */
// ── L/R symmetrization of upright guesses ────────────────────────────────────
// Slicing guesses inherit mesh asymmetries (hair, cloth, a held prop) that
// leave one shoulder lower or one leg wider than the other. Bind skeletons are
// symmetric, so mirror-average every Left/Right pair across the body midline.
// Only valid for upright slicing guesses: topology guesses follow genuinely
// asymmetric poses (crouch, run) where averaging would be wrong, and
// user-provided marker positions are never touched.
function symmetrizeGuess(joints) {
  const pairs = [];
  for (const name of Object.keys(joints)) {
    if (!name.startsWith('Left')) continue;
    const twin = 'Right' + name.slice(4);
    if (joints[twin]) pairs.push([name, twin]);
  }
  if (!pairs.length) return;
  let mid = 0;
  for (const [l, r] of pairs) mid += (joints[l][0] + joints[r][0]) / 2;
  mid /= pairs.length;
  for (const [l, r] of pairs) {
    const L = joints[l], R = joints[r];
    const span = (L[0] - R[0]) / 2; // signed: preserves which label sits on which side
    const y = (L[1] + R[1]) / 2, z = (L[2] + R[2]) / 2;
    L[0] = mid + span; R[0] = mid - span;
    L[1] = y; R[1] = y;
    L[2] = z; R[2] = z;
  }
}

// ── Optional forearm twist bones ─────────────────────────────────────────────
// Returns a layout copy with Left/RightForeArmTwist appended (parents are the
// forearms, so parent-before-child ordering holds) and writes their positions
// into `joints` at TWIST_FRACTION along the final ForeArm→Hand span.
function addTwistBones(layout, joints) {
  const hierarchy = { ...layout.hierarchy, ...TWIST_HIERARCHY };
  for (const side of ['Left', 'Right']) {
    const a = joints[`${side}ForeArm`], b = joints[`${side}Hand`];
    joints[`${side}ForeArmTwist`] = [
      a[0] + (b[0] - a[0]) * TWIST_FRACTION,
      a[1] + (b[1] - a[1]) * TWIST_FRACTION,
      a[2] + (b[2] - a[2]) * TWIST_FRACTION,
    ];
  }
  const order = Object.keys(hierarchy);
  const isFinger = (n) => /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)[123]$/.test(n);
  return { ...layout, hierarchy, order, bodyOrder: order.filter(n => !isFinger(n)) };
}

// ── Joint bind orientations ──────────────────────────────────────────────────
// 'world' (default): every joint binds with the world axes (R180y for -Z
// characters) — retargeting is exact either way because it works from world
// bind rotations. 'aligned': DCC/engine-style frames with local +Y along the
// bone towards its main child and +Z towards the character's front (feet and
// toes use world up as the secondary axis). Bone-aligned frames make local
// roll/twist about Y meaningful for IK, twist drivers and external tools.
// Frames are 3×3 column-major rotation matrices [x | y | z].
const PRIMARY_CHILD = {
  Hips: 'Spine', Spine2: 'Neck', LeftForeArm: 'LeftHand', RightForeArm: 'RightHand',
  LeftHand: 'LeftHandMiddle1', RightHand: 'RightHandMiddle1',
};

function frameQuat(m) {
  const [m00, m10, m20, m01, m11, m21, m02, m12, m22] = m;
  const trace = m00 + m11 + m22;
  let q;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    q = [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s];
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
  }
  const len = Math.hypot(...q) || 1;
  return q.map(v => v / len);
}

/** Rᵀ·v for a 3×3 column-major rotation. */
function frameInvApply(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

/** Aᵀ·B (parent-relative rotation) for 3×3 column-major rotations. */
function frameRelative(a, b) {
  const out = new Array(9);
  for (let col = 0; col < 3; col++) {
    const column = frameInvApply(a, [b[col * 3], b[col * 3 + 1], b[col * 3 + 2]]);
    out[col * 3] = column[0]; out[col * 3 + 1] = column[1]; out[col * 3 + 2] = column[2];
  }
  return out;
}

export function jointBindFrames(rigLayout, joints, fwdSign = 1, mode = 'world') {
  const flip = fwdSign === -1;
  const base = flip ? [-1, 0, 0, 0, 1, 0, 0, 0, -1] : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const frames = new Map();
  if (mode !== 'aligned') {
    for (const name of rigLayout.order) frames.set(name, base);
    return frames;
  }
  const children = new Map();
  for (const name of rigLayout.order) {
    const parent = rigLayout.hierarchy[name];
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(name);
  }
  const fwd = [0, 0, flip ? -1 : 1];
  const up = [0, 1, 0];
  for (const name of rigLayout.order) {
    const kids = (children.get(name) || []).filter(kid => !/Twist$/.test(kid));
    const child = kids.includes(PRIMARY_CHILD[name]) ? PRIMARY_CHILD[name] : kids[0];
    const parent = rigLayout.hierarchy[name];
    const inherited = parent ? frames.get(parent) : base;
    const d = child && joints[child] ? vec3Subtract(joints[child], joints[name]) : null;
    if (!d || vec3Length(d) < 1e-6) { frames.set(name, inherited); continue; }
    const y = vec3Normalize(d);
    let ref = /(Foot|ToeBase)$/.test(name) ? up : fwd;
    if (Math.abs(ref[0] * y[0] + ref[1] * y[1] + ref[2] * y[2]) > 0.95) ref = ref === up ? fwd : up;
    const along = ref[0] * y[0] + ref[1] * y[1] + ref[2] * y[2];
    const z = vec3Normalize([ref[0] - y[0] * along, ref[1] - y[1] * along, ref[2] - y[2] * along]);
    const x = [y[1] * z[2] - y[2] * z[1], y[2] * z[0] - y[0] * z[2], y[0] * z[1] - y[1] * z[0]];
    frames.set(name, [...x, ...y, ...z]);
  }
  return frames;
}

// ── Geodesic bone distances (voxel BFS) ──────────────────────────────────────
// Euclidean point→segment distance leaks across gaps the surface never
// bridges: closed thighs pull each other, a relaxed hand pulls the hip, a
// cross-body arm pulls the chest. Distance measured THROUGH the solid body
// (BFS from each bone's voxels over the voxelized interior) cannot take those
// shortcuts. Weighting uses max(euclidean, geodesic): near the bone both
// agree; across an air gap the geodesic explodes and the influence dies.
// Returns Map(prim → Float32Array(count·nB)) with 0 = "no data, use euclidean"
// (vertex outside the voxel shell or in a disconnected component).
// Distances live on the solid voxels (one Uint16 per voxel and bone), and each
// vertex only stores its voxel: memory scales with the grid, not with mesh
// density, so million-vertex scans and AI meshes keep geodesic weighting.
const GEO_UNREACHED = 0xffff;
// boneSegs[b]: the bone's weighting segments (seeds). status (filled):
// { vox, rasterized, truncated, coverage, disabled }. A voxel solid of the same
// body and bounds (the topology pass) can be reused as prebuilt.
function buildGeodesicDistances(doc, bounds, bodyMeshes, bakedMeshes, boneSegs, status = {}, prebuilt = null) {
  let vox = prebuilt;
  if (!vox) try {
    // Geometry is baked to world. Ignore the entire mesh ancestry, including
    // armature transforms retained for unskinned children/accessories.
    const bakedTransforms = new Map(doc.getRoot().listNodes()
      .filter(node => bakedMeshes.has(node.getMesh())).map(node => [node, MAT4_IDENTITY]));
    vox = voxelizeSolid(doc, bakedTransforms, bounds, 96, bodyMeshes);
  } catch (e) {
    console.warn('[autorig] Voxelization for geodesic weights failed:', e.message);
  }
  if (!vox) { status.disabled = 'voxelization'; return null; }
  status.vox = vox;
  status.rasterized = vox.rasterized ?? 1;
  status.truncated = !!vox.truncated;
  const { grid, nx, ny, nz, origin, cell, idxOf } = vox;

  const nearestSolid = (p, maxR) => {
    const cx = Math.floor((p[0] - origin[0]) / cell);
    const cy = Math.floor((p[1] - origin[1]) / cell);
    const cz = Math.floor((p[2] - origin[2]) / cell);
    for (let r = 0; r <= maxR; r++) {
      let best = -1, bestD = Infinity;
      for (let dz = -r; dz <= r; dz++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) !== r) continue; // shell only
        const x = cx + dx, y = cy + dy, z = cz + dz;
        if (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz) continue;
        const i = idxOf(x, y, z);
        if (grid[i] !== 1) continue;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bestD) { bestD = d; best = i; }
      }
      if (best >= 0) return best;
    }
    return -1;
  };

  // Compact ids for solid voxels.
  const compact = new Int32Array(grid.length).fill(-1);
  let solidCount = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === 1) compact[i] = solidCount++;
  const nB = boneSegs.length;
  if (solidCount * nB > 64_000_000) {
    console.warn('[autorig] Geodesic weights disabled: voxel field exceeds the memory budget.');
    status.disabled = 'memory';
    return null;
  }

  // Per-vertex voxel snap (surface verts sit on the shell; r≤2 covers the rest)
  const voxelOf = new Map();
  let mapped = 0, totalVerts = 0;
  for (const mesh of bakedMeshes) {
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const arr = pos.getArray();
      const count = arr.length / 3;
      const vidx = new Int32Array(count).fill(-1);
      for (let v = 0; v < count; v++) {
        const i = nearestSolid([arr[v * 3], arr[v * 3 + 1], arr[v * 3 + 2]], 2);
        if (i >= 0) { vidx[v] = compact[i]; mapped++; }
      }
      totalVerts += count;
      voxelOf.set(prim, vidx);
    }
  }
  status.coverage = totalVerts ? mapped / totalVerts : 0;
  if (totalVerts === 0 || mapped / totalVerts < 0.5) {
    console.warn('[autorig] Geodesic weights disabled: voxel coverage too low.');
    status.disabled = 'coverage';
    return null;
  }

  const segmentSeeds = ([a, b]) => {
    const seeds = new Set();
    const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const steps = Math.max(1, Math.ceil(len / (cell * 0.5)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const i = nearestSolid([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t], 3);
      if (i >= 0) seeds.add(i);
    }
    return [...seeds];
  };

  // One neighbour table serves the wave of every bone.
  const around = neighbours26(vox), near = new Int32Array(solidCount * 27);
  for (let i = 0, c = 0; i < grid.length; i++) {
    if (grid[i] !== 1) continue;
    let e = c++ * 27;
    for (let k = 0; k < 26; k++) { const n = compact[i + around[k]]; if (n >= 0) near[e++] = n; }
    near[e] = -1; // end of the list
  }
  const fields = new Uint16Array(solidCount * nB).fill(GEO_UNREACHED), dist = new Uint16Array(solidCount), queue = new Int32Array(solidCount);
  for (let b = 0; b < nB; b++) {
    const seeds = new Set(boneSegs[b].flatMap(segmentSeeds));
    if (!seeds.size) continue;
    dist.fill(GEO_UNREACHED);
    let head = 0, tail = 0;
    for (const s of seeds) { dist[compact[s]] = 0; queue[tail++] = compact[s]; }
    while (head < tail) {
      const c = queue[head++], next = Math.min(dist[c] + 1, GEO_UNREACHED - 1);
      for (let e = c * 27, n = near[e]; n >= 0; n = near[++e]) if (dist[n] === GEO_UNREACHED) { dist[n] = next; queue[tail++] = n; }
    }
    for (let c = 0, o = b; c < solidCount; c++, o += nB) fields[o] = dist[c];
  }
  console.log(`[autorig] Geodesic weight fields ready (${(100 * mapped / totalVerts).toFixed(0)}% voxel coverage).`);
  // Geodesic distance from vertex v of `prim` to bone b, or 0 (no data).
  return {
    voxelOf,
    distance(vidx, v, b) {
      const c = vidx[v];
      if (c < 0) return 0;
      const steps = fields[c * nB + b];
      return steps === GEO_UNREACHED ? 0 : steps * cell;
    },
  };
}

// ── Rigid props (glasses, weapons, hats, backpacks) ──────────────────────────
// Non-body meshes are excluded from skinning, which used to leave them frozen
// in world space while the body animates away. Small props close to a bone are
// re-parented under that joint node (world transform preserved via
// local' = inv(jointBindWorld)·world), so they follow the skeleton rigidly.
// Large or distant meshes (ground, backdrop, light gizmos) stay untouched.
function attachRigidProps(doc, bodyMeshes, jointNodes, segNames, segList, joints, H, frames) {
  if (!bodyMeshes) return 0; // single-mesh character: nothing was excluded
  const parentMap = buildParentMap(doc);
  const cache = new Map();
  const jointNodeSet = new Set(jointNodes.values());
  const hasBodyDescendant = (n) => n.listChildren().some(c =>
    (c.getMesh() && bodyMeshes.has(c.getMesh())) || hasBodyDescendant(c));
  let attached = 0;
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh || bodyMeshes.has(mesh) || jointNodeSet.has(node)) continue;
    if (hasBodyDescendant(node)) continue; // don't drag body geometry along
    const world = worldMatrixOf(node, parentMap, cache);
    const min = [1 / 0, 1 / 0, 1 / 0], max = [-1 / 0, -1 / 0, -1 / 0];
    for (const prim of mesh.listPrimitives()) {
      const arr = prim.getAttribute('POSITION')?.getArray();
      if (!arr) continue;
      for (let i = 0; i < arr.length; i += 3) {
        const p = transformPoint(world, [arr[i], arr[i + 1], arr[i + 2]]);
        for (let k = 0; k < 3; k++) {
          if (p[k] < min[k]) min[k] = p[k];
          if (p[k] > max[k]) max[k] = p[k];
        }
      }
    }
    if (!Number.isFinite(min[0])) continue;
    const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    if (diag > 0.6 * H) continue; // too big to be a wearable prop
    const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    let bestName = null, bestD = Infinity;
    for (let b = 0; b < segList.length; b++) {
      const d = distPointSegment(center, segList[b][0], segList[b][1]);
      if (d < bestD) { bestD = d; bestName = segNames[b]; }
    }
    if (!bestName || bestD > 0.35 * H) continue; // detached scenery
    const jointNode = jointNodes.get(bestName);
    if (!jointNode) continue;
    const [px, py, pz] = joints[bestName];
    const r = frames.get(bestName);
    const bind = [r[0], r[1], r[2], 0, r[3], r[4], r[5], 0, r[6], r[7], r[8], 0, px, py, pz, 1];
    jointNode.addChild(node);
    node.setMatrix(Array.from(mat4Mul(invertRigidMat4(bind), world)));
    attached++;
    console.log(`[autorig] Rigid prop "${mesh.getName() || node.getName() || 'mesh'}" attached to ${bestName} (d=${(bestD / H).toFixed(2)}·H).`);
  }
  return attached;
}

export async function autoRigGLB(buffer, options = {}) {
  const progress = progressReporter(options);
  const io = await getIO();
  const bytes = new Uint8Array(buffer);
  const doc = await io.readBinary(bytes);
  const root = doc.getRoot();
  const arrivedSkinned = root.listSkins().length > 0;
  const presetId = options.skeletonPreset || 'mixamo';
  const preset = resolveSkeletonPreset(presetId);
  if (options.bodyPlan === 'auto') {
    const xf = skinWorldXforms(doc);
    const found = existingCreaturePlan(doc) || detectPlan(doc, xf, options);
    options = { ...options, bodyPlan: found.plan, tip: found.tip };
  }
  let layout = buildRigLayout(options);
  const creature = isCreaturePlan(layout.bodyPlan);

  // Already rigged → ADJUST the existing skeleton instead of rebuilding it.
  // Keeps hierarchy, bind orientations, extra bones (fingers/twist) and the
  // original artist skin weights; only joint positions move to the markers.
  // With options.rebuild the old rig is stripped (destructive) and a brand-new
  // skeleton with the requested layout is generated instead.
  let previouslySkinned = new Map(); // node → skin-space→world xform (rebuilt rigs)
  let sourceJoints = {};
  if (root.listSkins().length > 0) {
    if (options.rebuild === true) {
      if (layout.bodyPlan === 'humanoid') sourceJoints = seedJointsFromSkins(doc);
      await prepareRigGeometry(doc);
      materializePosedSkins(doc);
      previouslySkinned = skinWorldXforms(doc);
      stripExistingRig(doc, previouslySkinned);
      console.log('[autorig] Existing rig stripped — rebuilding skeleton with the requested layout.');
    } else {
      validateJointLayout(options.joints || {}, 1, { partial: true });
      progress('bind', 0.1);
      const adjustment = adjustExistingRig(doc, options.joints || {});
      if (options.reportSink && typeof options.reportSink === 'object') {
        Object.assign(options.reportSink, { mode: 'adjust', ...adjustment,
          notes: adjustment.ignoredJoints.length
            ? [`Unmapped markers: ${adjustment.ignoredJoints.join(', ')}.`] : [] });
      }
      if (!adjustment.adjustedJoints) { progress('write', 1); return new Uint8Array(buffer); }
      progress('write', 0.8);
      await doc.transform(prune({ keepLeaves: true }));
      root.listExtensionsUsed().find(ext => ext.extensionName === 'KHR_draco_mesh_compression')?.dispose();
      const out = await io.writeBinary(doc);
      progress('write', 1);
      return out;
    }
  }

  validateJointLayout(options.joints || {}, 1, { partial: true }); // fail before the analysis
  await prepareRigGeometry(doc);
  const selectionReport = {};
  // Same canonical frame as guessJoints (deterministic on the same input, and
  // shared through the analysis cache), so its markers map in with the same
  // yaw. The generated rig faces +Z.
  const cacheKey = arrivedSkinned ? null : analysisKey(bytes, options, layout);
  const cached = analysisCacheGet(cacheKey);
  const front = analysisFront(doc, previouslySkinned, options, selectionReport, cached, progress, false);
  const { bodyMeshes } = front;
  let markerJoints = options.joints ? rotateJoints(options.joints, front.orientation.rotation) : null;
  sourceJoints = rotateJoints(sourceJoints, front.orientation.rotation);
  // A complete marker set leaves the detectors only two jobs: the topology
  // pass where it can change the method and scale (non-standard poses), and
  // the finger analysis of hands still on the analyzed wrist (automatic
  // finger skinning). Everything else they would propose is overridden.
  const markersComplete = !!markerJoints && layout.order.every(name => markerJoints[name]);
  const ctx = cached ? { ...cached.ctx } : {};
  let guess;
  if (cached) guess = structuredClone(cached.guess);
  else {
    // Symmetry is an explicit option: an asymmetric pose must not be straightened
    // underneath unchanged geometry. Analysis and generation use the same layout.
    guess = analyzeJoints(doc, previouslySkinned, front, layout, options, {
      ctx, progress, topology: markersComplete ? 'auto' : 'always',
      fingerSides: markersComplete ? g => (options.skinFingers === 'auto' ? ['Left', 'Right'].filter(side =>
        vec3Length(vec3Subtract(markerJoints[`${side}Hand`], g.joints[`${side}Hand`])) < g.height * 0.01) : []) : null,
    });
    if (!markersComplete) analysisCachePut(cacheKey, cacheEntry(doc, front, selectionReport, guess, ctx));
  }
  const { orientation, bounds, forwardZ } = front;
  if (creature && options.joints) markerJoints = rotateJoints(options.joints, orientation.rotation);
  validateJointLayout(markerJoints || {}, guess.height, { partial: true });
  // Creature markers are the whole layout: a chain removed in the editor stays removed.
  const joints = creature && markerJoints?.Hips && markerJoints.Head ? { ...markerJoints }
    : { ...guess.joints, ...sourceJoints, ...(markerJoints || {}) };
  if (creature) layout = buildRigLayout({ ...options, joints });
  for (const name of Object.keys(joints)) {
    if (!layout.order.includes(name)) delete joints[name];
  }
  // Weighting distances follow the body size, not the height of a low creature.
  const H = creature ? guess.scale || guess.height : guess.height;
  // Optional forearm twist bones (humanoid only): positions derive from the
  // FINAL forearm/hand placement (markers included), never from raw guesses.
  const rigLayout = (options.twistBones === true && layout.bodyPlan === 'humanoid')
    ? addTwistBones(layout, joints)
    : layout;
  validateJointLayout(joints, H, { layout: rigLayout, referenceJoints: sourceJoints });

  // ── Left/Right label correction ────────────────────────────────────────────
  // Anatomical left = up × forward. Facing +Z → left at +X; facing -Z → left at
  // -X. If the "Left*" joints sit on the wrong side for the detected facing,
  // animations retarget mirrored and the arms cross — swap the labels (positions
  // stay, names trade places). Forward comes from the toe markers (user-placed),
  // falling back to the mesh heuristic.
  const toeFwd = creature ? forwardZ : ((joints.LeftToeBase[2] - joints.LeftFoot[2]) +
    (joints.RightToeBase[2] - joints.RightFoot[2])) / 2;
  const fwdSign = toeFwd !== 0 ? Math.sign(toeFwd) : forwardZ;
  const leftSide = creature ? fwdSign : Math.sign(joints.LeftArm[0] - joints.RightArm[0]) || 1;
  // Topology guesses assign Left/Right from the detected body frame — the
  // toe-direction heuristic is meaningless in arbitrary poses, skip the swap.
  // Quadruped bounds layouts already place Left/Right from forwardZ.
  if (!creature && !options.joints && !Object.keys(sourceJoints).length && guess.method !== 'topology' && leftSide !== fwdSign) {
    for (const name of Object.keys(joints)) {
      if (!name.startsWith('Left')) continue;
      const twin = 'Right' + name.slice(4);
      if (joints[twin]) {
        const tmp = joints[name];
        joints[name] = joints[twin];
        joints[twin] = tmp;
      }
    }
    console.log('[autorig] Character faces -Z relative to marker layout — swapped Left/Right joint labels.');
    [guess.fingerDetection.Left, guess.fingerDetection.Right] = [guess.fingerDetection.Right, guess.fingerDetection.Left];
  }

  // ── 1. Bake node world transforms into vertex data ────────────────────────
  progress('bind', 0.28);
  // Skinned vertices live in skin space (the mesh node transform is ignored per
  // glTF spec), so positions must be expressed in the same world space as the
  // joints before weights are assigned.
  const parentMap = buildParentMap(doc);
  const matCache = new Map();
  const instancesByMesh = new Map();
  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh || (bodyMeshes && !bodyMeshes.has(mesh))) continue;
    if (!instancesByMesh.has(mesh)) instancesByMesh.set(mesh, []);
    instancesByMesh.get(mesh).push(node);
  }
  for (const [mesh, instances] of instancesByMesh) {
    // Even distinct meshes/primitives can share accessors. Isolate every owner
    // before any bake so body transforms cannot mutate clothing or scenery.
    for (let i = 0; i < instances.length; i++) {
      const clone = cloneMeshForBake(doc, mesh, `instance_${i + 1}`);
      if (i === 0) clone.setName(mesh.getName());
      instances[i].setMesh(clone);
      if (bodyMeshes) bodyMeshes.add(clone);
      // Skin transforms are keyed by node, so distinct instances keep their own bind space.
    }
  }
  const bakedMeshes = new Set();
  const meshNodes = [];
  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    // Non-body meshes (ground, props, lights) stay static: no bake, no skin
    if (bodyMeshes && !bodyMeshes.has(mesh)) continue;
    meshNodes.push(node);
    if (bakedMeshes.has(mesh)) continue;
    bakedMeshes.add(mesh);
    // Previously-skinned meshes (rebuild) live in skin space: bake S (skin →
    // render world). Identity for glTF-native rigs, a real rotation/scale for
    // FBX-sourced exports that keep vertices Z-up under an armature fix.
    const world = previouslySkinned.get(node) || worldMatrixOf(node, parentMap, matCache);
    for (const prim of mesh.listPrimitives()) {
      if (linearDeterminant(world) < 0 && prim.getMode() === 4) {
        const indices = prim.getIndices();
        const count = prim.getAttribute('POSITION')?.getCount() || 0;
        const reversed = indices ? indices.getArray().slice() : Uint32Array.from({ length: count }, (_, i) => i);
        for (let i = 0; i < reversed.length; i += 3) [reversed[i + 1], reversed[i + 2]] = [reversed[i + 2], reversed[i + 1]];
        prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(reversed)
          .setBuffer(root.listBuffers()[0] || doc.createBuffer()));
      }
      const pos = prim.getAttribute('POSITION');
      if (pos) {
        const arr = pos.getArray().slice();
        for (let i = 0; i < arr.length; i += 3) {
          const p = transformPoint(world, [arr[i], arr[i + 1], arr[i + 2]]);
          arr[i] = p[0]; arr[i + 1] = p[1]; arr[i + 2] = p[2];
        }
        pos.setArray(arr);
      }
      const nrm = prim.getAttribute('NORMAL');
      if (nrm) {
        const arr = nrm.getArray().slice();
        for (let i = 0; i < arr.length; i += 3) {
          const d = transformNormal(world, [arr[i], arr[i + 1], arr[i + 2]]);
          arr[i] = d[0]; arr[i + 1] = d[1]; arr[i + 2] = d[2];
        }
        nrm.setArray(arr);
      }
      const tangent = prim.getAttribute('TANGENT');
      if (tangent) {
        const arr = tangent.getArray().slice();
        const handedness = linearDeterminant(world) < 0 ? -1 : 1;
        for (let i = 0; i < arr.length; i += 4) {
          const d = transformVector(world, [arr[i], arr[i + 1], arr[i + 2]]);
          const len = Math.hypot(...d) || 1;
          arr[i] = d[0] / len; arr[i + 1] = d[1] / len; arr[i + 2] = d[2] / len;
          arr[i + 3] *= handedness;
        }
        tangent.setArray(arr);
      }
      for (const target of prim.listTargets()) {
        const targetPosition = target.getAttribute('POSITION');
        if (targetPosition) {
          const arr = targetPosition.getArray().slice();
          for (let i = 0; i < arr.length; i += 3) {
            const d = transformVector(world, [arr[i], arr[i + 1], arr[i + 2]]);
            arr[i] = d[0]; arr[i + 1] = d[1]; arr[i + 2] = d[2];
          }
          targetPosition.setArray(arr);
        }
        const targetNormal = target.getAttribute('NORMAL');
        if (targetNormal) {
          const arr = targetNormal.getArray().slice();
          for (let i = 0; i < arr.length; i += 3) {
            const d = transformNormal(world, [arr[i], arr[i + 1], arr[i + 2]], false);
            arr[i] = d[0]; arr[i + 1] = d[1]; arr[i + 2] = d[2];
          }
          targetNormal.setArray(arr);
        }
        const targetTangent = target.getAttribute('TANGENT');
        if (targetTangent) {
          const arr = targetTangent.getArray().slice();
          for (let i = 0; i < arr.length; i += 3) {
            const d = transformVector(world, [arr[i], arr[i + 1], arr[i + 2]]);
            arr[i] = d[0]; arr[i + 1] = d[1]; arr[i + 2] = d[2];
          }
          targetTangent.setArray(arr);
        }
      }
    }
  }
  // Skinning ignores mesh-node transforms. Keep them for static descendants,
  // which must not jump when their parent's geometry is baked.

  // ── 2. Build joint node hierarchy ──────────────────────────────────────────
  // Bind orientation must encode the character's facing: retargeting computes
  // C = inv(Wchar_bind)·Wanim_bind, and animation rigs (Mixamo) face +Z. If the
  // mesh faces -Z and we bind with identity rotations, every animation lands
  // 180° off the body (crossed arms, twisted limbs). So for -Z characters the
  // whole skeleton binds with a 180° Y rotation (on the root; children inherit).
  // options.boneOrientation === 'aligned' binds DCC-style bone frames instead
  // (see jointBindFrames); retargeting stays exact for both.
  const boneOrientation = options.boneOrientation === 'aligned' ? 'aligned' : 'world';
  const frames = jointBindFrames(rigLayout, joints, fwdSign, boneOrientation);
  const glbBuffer = root.listBuffers()[0] || doc.createBuffer();
  const jointNodes = new Map();
  for (const name of rigLayout.order) {
    const parentName = rigLayout.hierarchy[name];
    const world = joints[name];
    const frame = frames.get(name);
    let localT, localR;
    if (parentName) {
      // local = R_parentᵀ · (Δworld, R_world)
      const parentFrame = frames.get(parentName);
      localT = frameInvApply(parentFrame, vec3Subtract(world, joints[parentName]));
      localR = frameQuat(frameRelative(parentFrame, frame));
    } else {
      localT = world.slice();
      localR = frameQuat(frame);
    }
    const node = doc.createNode(exportedJointName(presetId, preset, name)).setTranslation(localT)
      .setExtras({ bjsCanonical: name });
    if (Math.abs(localR[3]) < 1 - 1e-9) node.setRotation(localR);
    jointNodes.set(name, node);
    if (parentName) jointNodes.get(parentName).addChild(node);
  }
  const scene = root.getDefaultScene() || root.listScenes()[0];
  scene.addChild(jointNodes.get('Hips'));

  // ── 3. Inverse bind matrices ───────────────────────────────────────────────
  // W_bind = T(p)·R. IBM = inv(W_bind) = [Rᵀ | -Rᵀ·p].
  const ibmData = new Float32Array(rigLayout.order.length * 16);
  rigLayout.order.forEach((name, i) => {
    const r = frames.get(name);
    const t = frameInvApply(r, joints[name]);
    ibmData.set([
      r[0], r[3], r[6], 0,
      r[1], r[4], r[7], 0,
      r[2], r[5], r[8], 0,
      -t[0], -t[1], -t[2], 1,
    ], i * 16);
  });
  const ibmAcc = doc.createAccessor('autorig_ibm')
    .setType('MAT4')
    .setArray(ibmData)
    .setBuffer(glbBuffer);

  const skin = doc.createSkin(`AutoRigSkin_${options.skeletonPreset || 'mixamo'}`).setInverseBindMatrices(ibmAcc);
  rigLayout.order.forEach(name => skin.addJoint(jointNodes.get(name)));
  skin.setSkeleton(jointNodes.get('Hips'));
  skin.setExtras({ bjsBodyPlan: layout.bodyPlan });

  // ── 4. Proximity skin weights ──────────────────────────────────────────────
  // Distance to bone segment, d^-6 falloff, top-4, with two hardening rules:
  //  a) relative cutoff: drop bones farther than 2.2× the nearest bone — a 4th
  //     influence at 2× distance still gets ~6% weight, which visibly drags
  //     vertices in extreme poses (punch cross, sitting, roll).
  //  b) side gate: Left*/Right* limb bones cannot influence vertices clearly on
  //     the opposite side of the body midline (inner thighs / cross-body bleed),
  //     with a small blend zone around the centerline.
  const segments = creature ? creatureSegments(rigLayout, joints, H, collectWorldVertices(doc, new Map(meshNodes.map(node => [node, MAT4_IDENTITY])), bodyMeshes, 24000))
    : boneSegments(joints, H);
  // Automatic weighting only includes hands resolved from actual branches and
  // still near their analyzed positions (a symmetrized wrist or a nudge keeps
  // them; a hand re-placed by hand does not). Manual placement can opt in.
  const activeFingerSides = ['Left', 'Right'].filter(side => options.skinFingers === true ||
    (options.skinFingers === 'auto' && guess.fingerDetection[side]?.status === 'detected' &&
      (!options.joints || [`${side}Hand`, ...layout.fingers.flatMap(f => [1, 2, 3].map(n => `${side}Hand${f}${n}`))]
        .every(name => vec3Length(vec3Subtract(joints[name], guess.joints[name])) < H * 0.01))));
  const weightedJointOrder = rigLayout.order.filter(name => rigLayout.bodyOrder.includes(name) ||
    activeFingerSides.some(side => name.startsWith(`${side}Hand`)));
  // The palm ends at the knuckles. A hand segment extending to the fingertips
  // competes with the phalanges and makes every finger behave like a mitten.
  for (const side of activeFingerSides) {
    const knuckles = layout.fingers.map(f => joints[`${side}Hand${f}1`]);
    if (knuckles.length) segments[`${side}Hand`] = [joints[`${side}Hand`], centroidOf(knuckles)];
  }
  // Deform columns are not skin indices (e.g. unweighted fingers precede twists).
  const skinIndexOfColumn = weightedJointOrder.map(name => rigLayout.order.indexOf(name));
  const segList = weightedJointOrder.map(name => {
    if (!segments[name]) throw new Error(`Missing weight segment for joint "${name}".`);
    return segments[name];
  });
  const boneSide = weightedJointOrder.map(name =>
    name.startsWith('Left') ? 1 : name.startsWith('Right') ? -1 : 0);
  const fingerFamily = weightedJointOrder.map(name => name.match(/^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)/)?.[0] || null);
  const fingerColumns = fingerFamily.map((family, b) => family ? b : -1).filter(b => b >= 0);
  // Exact pre-reject: farther from a wrist than its fingers reach plus the
  // 1.8% H domain margin means no finger segment can be within the margin.
  const fingerReach = ['Left', 'Right'].map(side => {
    const wrist = joints[`${side}Hand`];
    let reach = -Infinity;
    fingerColumns.forEach(b => { if (fingerFamily[b].startsWith(side)) for (const q of segList[b]) reach = Math.max(reach, vec3Length(vec3Subtract(q, wrist))); });
    return { wrist, limit: reach + H * 0.018 };
  }).filter(r => Number.isFinite(r.limit));
  const fingerDomain = p => {
    if (fingerReach.every(({ wrist, limit }) => Math.hypot(p[0] - wrist[0], p[1] - wrist[1], p[2] - wrist[2]) > limit * (1 + 1e-9))) return null;
    let nearest = -1, distance = Infinity;
    for (const b of fingerColumns) {
      const d = distPointSegment(p, ...segList[b]);
      if (d < distance) { nearest = b; distance = d; }
    }
    if (nearest < 0) return null;
    const family = fingerFamily[nearest], side = family.startsWith('Left') ? 'Left' : 'Right';
    const knuckle = joints[`${family}1`], wrist = joints[`${side}Hand`];
    const beyond = vec3Subtract(p, knuckle), direction = vec3Subtract(knuckle, wrist);
    if (beyond.reduce((sum, v, i) => sum + v * direction[i], 0) <= 0) return null;
    if (distance > H * 0.018 || distance > distPointSegment(p, ...segments[`${side}Hand`])) return null;
    return { family, hand: `${side}Hand` };
  };

  // Anatomical "left" axis (positive side of the body). Upright +Z facing →
  // left = +X; the Arm markers give it directly and survive any baked mirror.
  const leftAxisRaw = creature ? [fwdSign, 0, 0] : [
    joints.LeftArm[0] - joints.RightArm[0],
    joints.LeftArm[1] - joints.RightArm[1],
    joints.LeftArm[2] - joints.RightArm[2],
  ];
  const leftAxis = vec3Normalize(leftAxisRaw);
  const leftAxisValid = vec3Length(leftAxisRaw) > 1e-4;

  // Per-height body centerline: the central skeleton chain sampled by Y, so the
  // side gate follows a leaning/seated torso instead of a fixed vertical plane
  // at Hips[0]. Y-sorted; feet seed the low end so legs gate correctly.
  const spineSamples = creature ? [[0, joints.Hips]] : [
    [joints.LeftFoot[1], [(joints.LeftFoot[0] + joints.RightFoot[0]) / 2, joints.LeftFoot[1], (joints.LeftFoot[2] + joints.RightFoot[2]) / 2]],
    [joints.Hips[1], joints.Hips],
    [joints.Spine[1], joints.Spine],
    [joints.Spine1[1], joints.Spine1],
    [joints.Spine2[1], joints.Spine2],
    [joints.Neck[1], joints.Neck],
    [joints.Head[1], joints.Head],
  ].sort((a, b) => a[0] - b[0]);
  const centerAtY = (y) => {
    if (y <= spineSamples[0][0]) return spineSamples[0][1];
    const last = spineSamples[spineSamples.length - 1];
    if (y >= last[0]) return last[1];
    for (let i = 1; i < spineSamples.length; i++) {
      if (y <= spineSamples[i][0]) {
        const [y0, c0] = spineSamples[i - 1], [y1, c1] = spineSamples[i];
        const t = (y - y0) / Math.max(y1 - y0, 1e-6);
        return [c0[0] + (c1[0] - c0[0]) * t, y, c0[2] + (c1[2] - c0[2]) * t];
      }
    }
    return last[1];
  };

  const sideMargin = 0.02 * H;       // soft blend half-width around the midline
  // A crossed arm or leg is allowed on the opposite side of the torso. Gate
  // only bones whose complete segment lies on its anatomical side.
  const gatedBoneSide = boneSide.map((side, b) => side && segList[b].every(p => {
    const ctr = centerAtY(p[1]);
    return side * vec3Subtract(p, ctr).reduce((s, v, i) => s + v * leftAxis[i], 0) > sideMargin;
  }) ? side : 0);
  const eps = 0.01 ** 2;
  const CUTOFF = 2.2;
  const nB = segList.length;
  // Artist (Mixamo) conventions, fit with the weight-error metric on nine
  // artist rigs (test/autorig-weights.test.mjs): a rigid skull (Neck stops at
  // the Head joint), joint-centred blends (every bone fades 4% H past its child
  // joint, limb bones 4% H before their own), a pelvis that spans the hip
  // sockets and an upper chest that spans the clavicles (so thighs and
  // shoulders do not take the pelvis and chest), lighter clavicles, a stronger
  // pelvis. Each step lowered the mean error without deforming worse in the
  // stress poses.
  const strength = weightedJointOrder.map(name => (/Shoulder$/.test(name) ? 0.6 : name === 'Hips' ? 1.3 : 1));
  const endBand = weightedJointOrder.map(name => (rigLayout.hierarchy.Head === name ? (creature ? 0.02 : 0) : 0.04));
  const startBand = weightedJointOrder.map(name => (/(Arm|Leg|Hand|Foot)$/.test(name) || /(Leg\d+_|Wing|Fin\d_)[2-6]$/.test(name) ? 0.04 : undefined));
  const boneSegs = segList.map(s => [s]);
  const extraSegment = (bone, a, b) => {
    const i = weightedJointOrder.indexOf(bone);
    if (i >= 0 && joints[a] && joints[b]) boneSegs[i].push([joints[a], joints[b]]);
  };
  extraSegment('Hips', 'LeftUpLeg', 'RightUpLeg');
  extraSegment(rigLayout.hierarchy.LeftShoulder || 'Spine2', 'LeftShoulder', 'RightShoulder');
  if (creature) extraSegment('Hips', 'Hips', 'Tail1');
  const axisOf = segList.map(([a, e]) => vec3Normalize(vec3Subtract(e, a)));
  const smooth01 = x => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

  // Geodesic distance fields: kill influences that would have to jump through
  // air (closed thighs, hand-near-hip, cross-body arms). 0 entries fall back
  // to plain euclidean distance.
  progress('weights', 0.34);
  const geoStatus = {};
  const lattice = layout.bodyPlan === 'object';
  const geodesic = options.geodesicWeights !== false && !lattice
    ? buildGeodesicDistances(doc, bounds, bodyMeshes, bakedMeshes, boneSegs, geoStatus, ctx.vox)
    : null;
  // Strongest bones kept per vertex through smoothing (top-4 are exported).
  const WEIGHT_SLOTS = 10;

  // Quality report accumulators (see reportSink below)
  let qaVerts = 0, qaCross = 0, qaDistant = 0;

  // Every weighted primitive shares one vertex index space (offset per part),
  // so smoothing diffuses across mesh/primitive boundaries.
  const parts = [];
  let totalVerts = 0;
  for (const mesh of bakedMeshes) {
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const arr = pos.getArray();
      const count = arr.length / 3;
      parts.push({ mesh, prim, positions: arr, indices: prim.getIndices()?.getArray() || null, offset: totalVerts, count });
      totalVerts += count;
    }
  }
  if (totalVerts > 8_000_000) {
    throw new Error(`Auto-Rig memory budget exceeded for ${totalVerts.toLocaleString('en-US')} vertices. Split or decimate the mesh.`);
  }
  // Sparse per-vertex weight field (strongest WEIGHT_SLOTS bones), built from
  // proximity with a SOFT side gate, then Laplacian-smoothed across the joint
  // mesh graph, then reduced to the glTF 4-influence limit.
  const field = createSparseWeights(totalVerts, WEIGHT_SLOTS, nB);
  const dists = new Float32Array(nB);
  const weights = new Float64Array(nB);
  const segmentStart = [0];
  for (const list of boneSegs) segmentStart.push(segmentStart.at(-1) + list.length);
  const distances = segmentDistances(boneSegs.flat());
  const flesh = layout.bodyPlan === 'quadruped' ? legFlesh(parts, joints, weightedJointOrder, segList) : null;

  for (const { prim, positions: arr, offset, count } of parts) {
    {
      const voxelIndex = geodesic ? geodesic.voxelOf.get(prim) : null;

      for (let v = 0; v < count; v++) {
        if (((offset + v) & 0xffff) === 0) progress('weights', 0.36 + 0.32 * (offset + v) / totalVerts);
        const p = [arr[v * 3], arr[v * 3 + 1], arr[v * 3 + 2]];
        // A prop bends and squashes as a block: every point at one height
        // moves with the same bones.
        if (lattice) { p[0] = joints.Hips[0]; p[2] = joints.Hips[2]; }
        const ctr = centerAtY(p[1]);
        // Signed distance from the midline along the anatomical left axis.
        const sd = leftAxisValid
          ? (p[0] - ctr[0]) * leftAxis[0] + (p[1] - ctr[1]) * leftAxis[1] + (p[2] - ctr[2]) * leftAxis[2]
          : p[0] - ctr[0];

        let dMin = Infinity;
        for (let b = 0; b < nB; b++) {
          let d = Infinity;
          for (let s = segmentStart[b]; s < segmentStart[b + 1]; s++) d = Math.min(d, distances(s, p[0], p[1], p[2]));
          // max(euclid, geodesic): near the bone the two agree; across an air
          // gap the geodesic explodes and the influence dies. 26-conn BFS
          // underestimates true length, so it can only ever REMOVE bad
          // influences, never starve a legitimate nearby bone.
          if (voxelIndex) {
            const g = geodesic.distance(voxelIndex, v, b);
            if (g > d) d = g;
          }
          // The belly of a short-legged animal is nearer to its knees than to
          // its spine, yet no leg is that thick.
          if (flesh && d > flesh[b]) d += 5 * (d - flesh[b]);
          dists[b] = d;
          if (d < dMin) dMin = d;
        }
        const dMax = dMin * CUTOFF;

        let total = 0;
        for (let b = 0; b < nB; b++) {
          weights[b] = 0;
          const d = dists[b];
          if (d > dMax) continue;
          const relativeDistance = d / H;
          let w = strength[b] / ((relativeDistance * relativeDistance + eps) ** 3);
          {
            // Past the child joint (along the bone) the bone fades out over
            // endBand·H, so blends centre on the joint instead of spreading.
            const e = segList[b][1], u = axisOf[b];
            const ex = ((p[0] - e[0]) * u[0] + (p[1] - e[1]) * u[1] + (p[2] - e[2]) * u[2]) / H;
            if (ex > 0) w *= endBand[b] > 0 ? smooth01(1 - ex / endBand[b]) : 0;
          }
          if (startBand[b] !== undefined) {
            const a = segList[b][0], u = axisOf[b];
            const ex = -((p[0] - a[0]) * u[0] + (p[1] - a[1]) * u[1] + (p[2] - a[2]) * u[2]) / H;
            if (ex > 0) w *= startBand[b] > 0 ? smooth01(1 - ex / startBand[b]) : 0;
          }
          // Soft side gate: a Left bone fades out as the vertex crosses to the
          // right of the midline (and vice-versa) over a 2·sideMargin band, so
          // inner thighs / cross-body bleed vanish without a hard cut that the
          // smoothing pass would otherwise have to fight.
          const side = gatedBoneSide[b];
          if (side !== 0) {
            const signed = side * sd; // >0 = correct side
            const g = (signed + sideMargin) / (2 * sideMargin);
            const gate = g <= 0 ? 0 : g >= 1 ? 1 : g * g * (3 - 2 * g); // smoothstep
            w *= gate;
          }
          weights[b] = w;
          total += w;
        }
        // Fallback: no bone survived the gate (vertex far off to one side) →
        // assign full weight to the unconditionally nearest bone, gate ignored.
        if (total <= 0) {
          let nb = 0, nd = Infinity;
          for (let b = 0; b < nB; b++) if (dists[b] < nd) { nd = dists[b]; nb = b; }
          sparseAdd(field, nb, 1);
        } else {
          // Diffuse probabilities, not inverse-distance magnitudes. Without
          // this, a vertex close to a bone can overwhelm an entire joint ring.
          for (let b = 0; b < nB; b++) sparseAdd(field, b, weights[b] / total);
        }
        sparseFlush(field, field.cols, field.vals, offset + v);
      }
    }
  }

  // ── Laplacian weight smoothing (crease-free joints) ────────────────────────
  // One graph over all weighted primitives: coincident vertices weld across
  // primitive and mesh boundaries and leave with identical weights.
  progress('smooth', 0.7);
  const weldEps = 1e-4 * H;
  const adjacency = buildJointAdjacency(parts, totalVerts, weldEps);
  smoothSparseWeights(field, adjacency, 2, 0.6);
  if (creature && !lattice) {
    const limbs = [], anchor = [], central = /^(Hips|Spine\d*|Neck\d*|Head)$/, seen = new Map();
    const limbOf = weightedJointOrder.map(name => {
      if (central.test(name)) return -1;
      let top = name;
      while (rigLayout.hierarchy[top] && !central.test(rigLayout.hierarchy[top])) top = rigLayout.hierarchy[top];
      if (!seen.has(top)) { seen.set(top, limbs.length); limbs.push(top); anchor.push(Math.max(0, weightedJointOrder.indexOf(rigLayout.hierarchy[top] || 'Hips'))); }
      return seen.get(top);
    });
    const mirrored = n => n.replace(/^Left|^Right/, side => (side === 'Left' ? 'Right' : 'Left'));
    if (limbs.length) releasePieces(field, adjacency, limbOf, anchor, limbs.map(n => (mirrored(n) === n ? -1 : limbs.indexOf(mirrored(n)))));
  }

  // Per dominant bone: skinned vertices, vertices without geodesic data and
  // vertices failing the cross-side / distant checks (joint confidence).
  const boneStats = weightedJointOrder.map(() => ({ vertices: 0, noGeodesic: 0, flagged: 0 }));
  for (const [partIndex, { prim, positions: arr, offset, count }] of parts.entries()) {
    {
      const voxelIndex = geodesic ? geodesic.voxelOf.get(prim) : null;
      // ── Reduce to top-4 influences + normalize ─────────────────────────────
      const jointsOut = new Uint8Array(count * 4);
      const weightsOut = new Float32Array(count * 4);
      for (let v = 0; v < count; v++) {
        const base = (offset + v) * WEIGHT_SLOTS;
        const point = [arr[v * 3], arr[v * 3 + 1], arr[v * 3 + 2]];
        const domain = fingerDomain(point);
        const best = [[-1, 0], [-1, 0], [-1, 0], [-1, 0]];
        for (let k = 0; k < WEIGHT_SLOTS; k++) {
          const b = field.cols[base + k], w = field.vals[base + k];
          if (w <= 0) continue;
          // Smoothing must not reconnect separated fingers through the palm.
          if (domain && fingerFamily[b] !== domain.family && weightedJointOrder[b] !== domain.hand) continue;
          for (let k = 0; k < 4; k++) {
            if (w > best[k][1]) { best.splice(k, 0, [b, w]); best.pop(); break; }
          }
        }
        let total = 0;
        for (const [bi, w] of best) if (bi >= 0) total += w;
        if (total <= 0 && domain) {
          // A coarse geodesic grid may have missed the digit entirely. Keep
          // its fallback local instead of assigning the fingertip to Hips.
          let nearest = -1, distance = Infinity;
          for (const b of fingerColumns) if (fingerFamily[b] === domain.family) {
            const d = distPointSegment(point, ...segList[b]);
            if (d < distance) { nearest = b; distance = d; }
          }
          if (nearest >= 0) { best[0] = [nearest, 1]; total = 1; }
        }
        for (let k = 0; k < 4; k++) {
          const [b, w] = best[k];
          jointsOut[v * 4 + k] = b >= 0 ? skinIndexOfColumn[b] : 0;
          weightsOut[v * 4 + k] = total > 0 && b >= 0 ? w / total : (k === 0 ? 1 : 0);
        }

        // ── Quality metrics on the FINAL influences ──────────────────────────
        // cross-side: meaningful weight from an opposite-side limb bone while
        // the vertex is clearly off the midline (smoothing can reintroduce it).
        // distant: meaningful weight from a bone far away in euclidean terms —
        // the classic "hip vertex follows the hand" defect.
        qaVerts++;
        const p = [arr[v * 3], arr[v * 3 + 1], arr[v * 3 + 2]];
        const ctr = centerAtY(p[1]);
        const sd = leftAxisValid
          ? (p[0] - ctr[0]) * leftAxis[0] + (p[1] - ctr[1]) * leftAxis[1] + (p[2] - ctr[2]) * leftAxis[2]
          : p[0] - ctr[0];
        // On a barrel-shaped animal even the right bone is far from the skin.
        let far = 0.35 * H;
        if (creature) for (let b = 0, near = Infinity; b < nB; b++) {
          const d = distPointSegment(p, segList[b][0], segList[b][1]);
          near = Math.min(near, flesh && d > flesh[b] ? d + 5 * (d - flesh[b]) : d);
          if (b === nB - 1) far = lattice ? Infinity : Math.max(far, 1.6 * near);
        }
        let wrongSide = 0, distant = false;
        for (let k = 0; k < 4; k++) {
          const b = best[k][0], w = weightsOut[v * 4 + k];
          if (w <= 0.05) continue;
          if (Math.abs(sd) > 0.06 * H && gatedBoneSide[b] !== 0 && gatedBoneSide[b] * sd < 0) wrongSide += w;
          if (w > 0.15 && distPointSegment(p, segList[b][0], segList[b][1]) > far) distant = true;
        }
        if (wrongSide > 0.10) qaCross++;
        if (distant) qaDistant++;
        const stat = boneStats[best[0][0] >= 0 ? best[0][0] : 0];
        stat.vertices++;
        if (voxelIndex && voxelIndex[v] < 0) stat.noGeodesic++;
        if (wrongSide > 0.10 || distant) stat.flagged++;
      }

      prim.setAttribute('JOINTS_0', doc.createAccessor()
        .setType('VEC4').setArray(jointsOut).setBuffer(glbBuffer));
      prim.setAttribute('WEIGHTS_0', doc.createAccessor()
        .setType('VEC4').setArray(weightsOut).setBuffer(glbBuffer));
      parts[partIndex].joints = jointsOut;
      parts[partIndex].weights = weightsOut;
    }
  }

  for (const node of meshNodes) node.setSkin(skin);
  progress('validate', 0.8);
  const restValidation = validateRestSkin(doc, H);
  progress('deform-test', 0.86);

  // Stress poses on the final influences.
  const deformation = layout.bodyPlan !== 'object' && options.deformationTest !== false
    ? deformationStressTest({ parts, order: rigLayout.order, hierarchy: rigLayout.hierarchy, joints, height: H,
      forward: [0, 0, fwdSign], left: leftAxisValid ? leftAxis : [fwdSign, 0, 0],
      fingerSides: layout.fingers.length ? activeFingerSides : [], twist: rigLayout !== layout, creature })
    : null;

  // Re-parent small nearby props (glasses, weapons, hats) under their nearest
  // joint so they follow the animation instead of freezing in world space.
  const propsAttached = options.attachProps !== false
    ? attachRigidProps(doc, bodyMeshes, jointNodes, weightedJointOrder, segList, joints, H, frames)
    : 0;

  // ── Skinning quality report ────────────────────────────────────────────────
  // Heuristic score from the final influences; surfaced by the server as the
  // X-Autorig-Report header and rendered in the builder's skeleton health panel.
  {
    const crossPct = qaVerts ? qaCross / qaVerts : 0;
    const distantPct = qaVerts ? qaDistant / qaVerts : 0;
    const score = Math.max(0, Math.round(100 * (1 - Math.min(1, 3 * crossPct + 4 * distantPct))));
    const notes = [];
    const diagnostics = jointDiagnostics({ ...guess, joints }, layout);
    notes.push(...diagnostics.issues);
    if (crossPct > 0.01) notes.push(`${(crossPct * 100).toFixed(1)}% of vertices carry cross-side limb weight.`);
    if (distantPct > 0.01) notes.push(`${(distantPct * 100).toFixed(1)}% of vertices are influenced by a distant bone.`);
    // Geodesic weighting state (never silent): budget truncation, low voxel
    // coverage, memory or voxelization failure all fall back to euclidean.
    const geoReasons = [];
    if (options.geodesicWeights !== false && !lattice) {
      if (geoStatus.truncated) geoReasons.push(`Voxel budget reached: only ${(100 * geoStatus.rasterized).toFixed(0)}% of the triangles entered the body volume; geodesic weights are approximate where it is missing.`);
      if (geoStatus.disabled === 'coverage') geoReasons.push(`Geodesic weighting disabled: only ${(100 * geoStatus.coverage).toFixed(0)}% of the vertices lie in the voxel shell (needs 50%); euclidean fallback used.`);
      else if (geoStatus.disabled === 'memory') geoReasons.push('Geodesic weighting disabled: the voxel field exceeds the memory budget; euclidean fallback used.');
      else if (!geodesic) geoReasons.push('Geodesic weighting unavailable (voxelization failed); euclidean fallback used.');
    }
    notes.push(...geoReasons, ...(guess.creature?.notes || []));
    if (propsAttached > 0) notes.push(`${propsAttached} prop mesh(es) rigidly attached to the skeleton.`);
    if (orientation.applied) notes.push(`Mesh faced ${orientation.facing}${orientation.upAxis !== '+Y' ? ` (up ${orientation.upAxis})` : ''} — rigged output rotated upright facing +Z.`);
    if (preset.compatibility === 'naming-convention') {
      notes.push(`${preset.label} changes deform-bone names only; engine avatar/control-rig validation is still required.`);
    }
    // Confidence and verdict on the joints that deform. Caller markers are
    // judged on their own (volume, symmetry, rig signals); guessed joints
    // also by how they were found.
    const reliableVox = geoStatus.vox && !geoStatus.truncated && !(geoStatus.coverage < 0.5) ? geoStatus.vox
      : !geoStatus.vox && ctx.vox && !ctx.vox.truncated ? ctx.vox : null;
    const assessment = assessJoints({
      joints, order: weightedJointOrder, ctx, vox: lattice ? null : reliableVox,
      guess: markersComplete ? null : { ...guess, jointSources: Object.fromEntries(Object.keys(sourceJoints).map(n => [n, n])) },
      fingerDetection: guess.fingerDetection, outsideBounds: diagnostics.outsideBounds,
      deformingFingers: layout.fingers.length ? activeFingerSides : [], deformation,
      geodesic: options.geodesicWeights !== false && !lattice ? { disabled: !geodesic } : null,
      boneStats: Object.fromEntries(weightedJointOrder.map((name, b) => [name, boneStats[b]])),
      globalReasons: geoReasons.filter(() => !geodesic || geoStatus.truncated),
      globalFactor: geoStatus.truncated ? 0.95 : 1,
    });
    const report = {
      verdict: assessment.verdict,
      confidence: assessment.confidence,
      reviewJoints: assessment.reviewJoints,
      reviewReasons: assessment.reviewReasons,
      jointConfidence: assessment.jointConfidence,
      score,
      scoreScope: 'Heuristic influence checks, not a measure of anatomical accuracy.',
      restValidation,
      diagnostics,
      fingerDetection: guess.fingerDetection,
      fingerSkinning: { mode: options.skinFingers === true ? 'manual' : options.skinFingers === 'auto' ? 'auto' : 'off',
        activeHands: activeFingerSides.filter(() => layout.fingers.length > 0) },
      vertices: qaVerts,
      crossSidePct: +(crossPct * 100).toFixed(2),
      distantInfluencePct: +(distantPct * 100).toFixed(2),
      geodesicWeights: !!geodesic,
      symmetrized: guess.method === 'slicing' && options.symmetrize === true,
      twistBones: rigLayout !== layout,
      boneOrientation,
      propsAttached,
      guessMethod: guess.method,
      bodyPlan: layout.bodyPlan,
      creature: guess.creature || null,
      orientation: { applied: orientation.applied, yawDegrees: orientation.yawDegrees, facing: orientation.facing, upAxis: orientation.upAxis },
      skeletonPreset: presetId,
      presetCompatibility: preset.compatibility,
      meshSelection: selectionReport.meshSelection,
      deformation,
      notes,
    };
    console.log(`[autorig] Skin quality score: ${score}/100, verdict ${assessment.verdict} (${(100 * assessment.confidence).toFixed(0)}%)` + (notes.length ? ` — ${notes.join(' ')}` : ''));
    if (options.reportSink && typeof options.reportSink === 'object') Object.assign(options.reportSink, report);
  }

  progress('write', 0.9);
  await doc.transform(prune({ keepLeaves: true }));
  // Draco-compressed sources (rebuild path): re-encoding on write quantizes the
  // fresh JOINTS/WEIGHTS accessors and drifts the weight normalization. Drop
  // the extension — output is written uncompressed, exactly like merge_api.
  const dracoExt = root.listExtensionsUsed().find(ext => ext.extensionName === 'KHR_draco_mesh_compression');
  if (dracoExt) {
    console.log('[autorig] Disposing KHR_draco_mesh_compression extension (uncompressed output).');
    dracoExt.dispose();
  }
  const output = await io.writeBinary(doc);
  progress('write', 1);
  return output;
}
