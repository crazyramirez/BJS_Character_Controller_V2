// Bodies saved lying down (Z up, as most 3D programs work) and people whose
// gear spoils their symmetry are stood up and turned to the front on import.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { Document } from '@gltf-transform/core';
import { orientGLB } from '../js/core/autorig_api.mjs';
import { creatureGlb, MODELS, swimmerGlb } from './creature-models.mjs';
import { createIO } from './helpers.mjs';

const io = await createIO(), Q = Math.SQRT1_2;
const quiet = async work => { const { log, warn } = console; console.log = console.warn = () => {}; try { return await work(); } finally { Object.assign(console, { log, warn }); } };
const mul = (a, b) => Array.from({ length: 16 }, (_, i) => [0, 1, 2, 3].reduce((sum, k) => sum + a[k * 4 + i % 4] * b[(i >> 2) * 4 + k], 0));
const about = ([x, y, z], degrees) => { const h = degrees * Math.PI / 360; return [x * Math.sin(h), y * Math.sin(h), z * Math.sin(h), Math.cos(h)]; };

/** The body under a node that says how it was turned: its up and its front. */
async function turned(glb, ...rotations) {
  const doc = await io.readBinary(new Uint8Array(glb)), scene = doc.getRoot().listScenes()[0];
  let inner = null;
  for (const rotation of rotations) {
    const node = doc.createNode(inner ? 'outer' : 'body').setRotation(rotation);
    for (const child of scene.listChildren()) node.addChild(child);
    scene.addChild(node);
    inner ||= node;
  }
  return Buffer.from(await io.writeBinary(doc));
}
async function stoodUp(glb, bodyPlan = 'auto') {
  const result = await quiet(() => orientGLB(glb, { bodyPlan }));
  const body = (await io.readBinary(new Uint8Array(result.buffer || glb))).getRoot().listNodes().find(node => node.getName() === 'body').getWorldMatrix();
  return { plan: result.bodyPlan.plan, up: body[5], front: body[10] };
}

const LEGGED = Object.keys(MODELS).filter(name => !['snake', 'snakeCurved', 'fish', 'crate', 'sword', 'table'].includes(name));
const Z_UP = [Q, 0, 0, Q];

test('animals saved with Z up are recognised and put on their feet', async () => {
  const wrong = [];
  for (const name of LEGGED) for (const heading of [0, 180]) {
    const { glb, plan } = await creatureGlb(name), found = await stoodUp(await turned(glb, about([0, 1, 0], heading), Z_UP));
    if (found.plan !== plan || found.up < 0.99 || found.front < 0.95) wrong.push(`${name} at ${heading}: ${JSON.stringify(found)}`);
  }
  assert.deepEqual(wrong, []);
});

test('a fish hung by its tail or its nose is recognised by its tail fin', async () => {
  const wrong = [];
  for (const name of ['carp', 'shark']) for (const heading of [0, 180]) {
    const found = await stoodUp(await turned(await swimmerGlb(name), about([0, 1, 0], heading), Z_UP));
    if (found.plan !== 'fish' || found.up < 0.99 || found.front < 0.95) wrong.push(`${name} at ${heading}: ${JSON.stringify(found)}`);
  }
  assert.deepEqual(wrong, []);
});

test('naming the kind of body stands it up when it cannot be told', async () => {
  const wrong = [];
  for (const name of ['snake', 'snakeCurved', 'fish', 'dog', 'cat', 'bird']) {
    const { glb, plan } = await creatureGlb(name);
    for (const [side, rotation] of [['on end', Z_UP], ...(LEGGED.includes(name) ? [['on its side', [0, 0, Q, Q]], ['upside down', [0, 0, 1, 0]]] : [])]) {
      const found = await stoodUp(await turned(glb, rotation), plan);
      if (found.up < 0.99 || found.front < 0.95) wrong.push(`${name} ${side}: ${JSON.stringify(found)}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('things that stand as they were made are not turned over', async () => {
  for (const name of ['crate', 'table', 'sword']) {
    const { glb } = await creatureGlb(name), found = await stoodUp(await turned(glb, [0, 0, 0, 1]));
    assert.deepEqual([found.plan, found.up, found.front], ['object', 1, 1], name);
  }
});

// Six plain tubes and a pouch: vertices only at the ends of the limbs, so the
// legs cannot be told from the head by where the vertices are.
test('a standing stick figure is not turned upside down', async () => {
  const doc = new Document(), buffer = doc.createBuffer(), scene = doc.createScene();
  const add = (positions, indices) => scene.addChild(doc.createNode('part').setMesh(doc.createMesh('part').addPrimitive(doc.createPrimitive()
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(new Float32Array(positions)).setBuffer(buffer))
    .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint16Array(indices)).setBuffer(buffer)))));
  const tube = (from, to, r, across) => {
    const positions = [], indices = [], n = 16;
    for (const end of [from, to]) for (let i = 0; i < n; i++) { const c = r * Math.cos(2 * Math.PI * i / n), s = r * Math.sin(2 * Math.PI * i / n); positions.push(...(across ? [end[0], end[1] + c, end[2] + s] : [end[0] + c, end[1], end[2] + s])); }
    positions.push(...from, ...to);
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; indices.push(i, j, n + i, j, n + j, n + i, 2 * n, j, i, 2 * n + 1, n + i, n + j); }
    add(positions, indices);
  };
  tube([0, 0.7, 0], [0, 1.4, 0], 0.18); tube([0, 1.4, 0], [0, 1.66, 0], 0.12);
  for (const side of [-1, 1]) { tube([side * 0.1, 0, 0], [side * 0.1, 0.7, 0], 0.06); tube([side * 0.17, 1.2, 0], [side * 0.63, 1.2, 0], 0.05, true); }
  add([0.16, 0.8, -0.06, 0.26, 0.8, -0.06, 0.16, 1, -0.06, 0.26, 1, -0.06, 0.16, 0.8, 0.06, 0.26, 0.8, 0.06, 0.16, 1, 0.06, 0.26, 1, 0.06],
    [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5]);
  const glb = Buffer.from(await io.writeBinary(doc)), found = await stoodUp(await turned(glb, [0, 0, 0, 1]));
  assert.deepEqual([found.plan, found.up], ['humanoid', 1]);
});

// A person without the skeleton, wearing boxes: [centre, size] in body heights.
async function person(file, gear) {
  const doc = await io.readBinary(await fs.readFile(new URL(`../assets/${file}`, import.meta.url))), root = doc.getRoot(), scene = root.getDefaultScene() || root.listScenes()[0];
  for (const node of root.listNodes()) {
    const skin = node.getSkin();
    if (!skin || !node.getMesh()) continue;
    const bind = mul(skin.listJoints()[0].getWorldMatrix(), skin.getInverseBindMatrices().getElement(0, []));
    node.setSkin(null).setMatrix(bind);
    node.getParentNode()?.removeChild(node);
    scene.addChild(node);
    for (const primitive of node.getMesh().listPrimitives()) for (const name of primitive.listSemantics()) if (/^(JOINTS|WEIGHTS)_/.test(name)) primitive.setAttribute(name, null);
  }
  for (const item of [...root.listSkins(), ...root.listAnimations()]) item.dispose();
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], v = [];
  for (const node of root.listNodes()) for (const primitive of node.getMesh()?.listPrimitives() || []) {
    const positions = primitive.getAttribute('POSITION'), m = node.getWorldMatrix();
    for (let i = 0; i < positions.getCount(); i++) {
      positions.getElement(i, v);
      for (let k = 0; k < 3; k++) { const at = m[k] * v[0] + m[4 + k] * v[1] + m[8 + k] * v[2] + m[12 + k]; min[k] = Math.min(min[k], at); max[k] = Math.max(max[k], at); }
    }
  }
  const height = max[1] - min[1], origin = [(min[0] + max[0]) / 2, min[1], (min[2] + max[2]) / 2], buffer = root.listBuffers()[0];
  for (const [centre, size] of gear) {
    const corners = Array.from({ length: 8 }, (_, c) => [0, 1, 2].map(k => origin[k] + height * (centre[k] + ((c >> k & 1) - 0.5) * size[k]))).flat();
    const primitive = doc.createPrimitive().setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(new Float32Array(corners)).setBuffer(buffer))
      .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint16Array([0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5])).setBuffer(buffer));
    scene.addChild(doc.createNode('gear').setMesh(doc.createMesh('gear').addPrimitive(primitive)));
  }
  return io.writeBinary(doc);
}

test('people with uneven gear stay people, standing or lying, from any heading', async () => {
  const pack = [[0.02, 0.68, -0.13], [0.17, 0.24, 0.13]], bag = [[0.14, 0.48, 0], [0.12, 0.2, 0.12]], strap = [[-0.12, 0.82, -0.05], [0.12, 0.1, 0.1]], pouch = [[0.04, 0.66, 0.11], [0.1, 0.12, 0.07]];
  const wrong = [];
  for (const [file, gear] of [['female_character_simple.glb', [bag, strap]], ['low_poly.glb', [strap, pack, pouch]], ['characters_test/talking_male.glb', [pack, pack, pouch]], ['characters_test/prisioner_hostage.glb', [bag, pouch]], ['characters_test/pepe.glb', [bag, pack]]]) {
    const glb = await person(file, gear);
    for (const heading of [0, 145, 180, 270]) for (const lying of [false, true]) {
      const found = await stoodUp(await turned(glb, about([0, 1, 0], heading), lying ? Z_UP : [0, 0, 0, 1]));
      if (found.plan !== 'humanoid' || found.up < 0.99 || found.front < 0.95) wrong.push(`${file} at ${heading}${lying ? ' lying' : ''}: ${JSON.stringify(found)}`);
    }
  }
  assert.deepEqual(wrong, []);
});
