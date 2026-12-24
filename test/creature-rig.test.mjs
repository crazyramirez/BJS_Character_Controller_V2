// Creature Auto-Rig: every body plan is recognised from any heading, at any
// size and with any proportions, and its joints land where the anatomy has them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { autoRigGLB, guessJoints, orientGLB } from '../js/core/autorig_api.mjs';
import { creatureHierarchy } from '../js/core/autorig_creature.mjs';
import { creatureGlb, MODELS, randomBody, SWIMMERS, swimmerGlb } from './creature-models.mjs';
import { createIO } from './helpers.mjs';

const quiet = async work => { const { log, warn } = console; console.log = console.warn = () => {}; try { return await work(); } finally { Object.assign(console, { log, warn }); } };
const point = q => [q.x ?? q[0], q.y ?? q[1], q.z ?? q[2]];
const guess = (glb, options = {}) => quiet(() => guessJoints(glb, { bodyPlan: 'auto', ...options }));
const NAMES = Object.keys(MODELS);

test('every creature is recognised from the front, the side, behind and askew', async () => {
  const wrong = [];
  for (const name of NAMES) {
    for (const degrees of [0, 90, 180, 217]) {
      const { glb, plan } = await creatureGlb(name, { yaw: degrees * Math.PI / 180 }), found = await guess(glb);
      if (found.bodyPlan !== plan) wrong.push(`${name} at ${degrees}: ${found.bodyPlan}`);
      if (!(found.confidence > 0.6)) wrong.push(`${name} at ${degrees}: confidence ${found.confidence}`);
    }
  }
  assert.deepEqual(wrong, []);
});

// Belly fins look like legs: the tail fin, upright or flat, has the last word.
test('fish, sharks, dolphins and whales swim, head first', async () => {
  const wrong = [];
  for (const name of Object.keys(SWIMMERS)) for (const degrees of [0, 90, 180, 217]) {
    const yaw = degrees * Math.PI / 180, found = await guess(await swimmerGlb(name, { yaw })), head = point(found.joints.Head), tail = point(found.joints.Hips);
    const forward = ((head[0] - tail[0]) * Math.sin(yaw) + (head[2] - tail[2]) * Math.cos(yaw)) / Math.hypot(head[0] - tail[0], head[2] - tail[2]);
    if (found.bodyPlan !== 'fish' || forward < 0.95) wrong.push(`${name} at ${degrees}: ${found.bodyPlan}, head ${forward.toFixed(2)}`);
  }
  assert.deepEqual(wrong, []);
});

// Random bodies: a leg or a head more than this share of the body away from its
// place would bend the mesh in the wrong spot.
const TOLERANCE = 0.13;
for (const [half, names] of [NAMES.filter((_, i) => i % 2), NAMES.filter((_, i) => !(i % 2))].entries()) {
  test(`random proportions, sizes and headings do not confuse it (${half + 1}/2)`, async () => {
    const wrong = [];
    for (let seed = 1; seed <= 6; seed++) {
      for (const name of names) {
        const body = await randomBody(name, seed), found = await guess(body.glb);
        if (found.bodyPlan !== body.plan) { wrong.push(`${body.about}: ${found.bodyPlan}`); continue; }
        for (const [joint, truth] of Object.entries(body.joints)) {
          if (!found.joints[joint]) { wrong.push(`${body.about}: no ${joint}`); continue; }
          const at = body.back(point(found.joints[joint])), off = Math.hypot(...at.map((v, i) => v - truth[i])) / body.extent;
          if (off > TOLERANCE) wrong.push(`${body.about}: ${joint} off by ${off.toFixed(2)}`);
        }
      }
    }
    assert.deepEqual(wrong, []);
  });
}

// Bodies that were once taken for something else, or whose legs were misplaced.
test('hard bodies stay solved', async () => {
  const wrong = [];
  for (const [name, seed] of [['dragon', 447], ['dragon', 577], ['dragon', 148], ['giraffe', 577], ['giraffe', 646], ['giraffe', 757], ['fish', 125], ['fish', 239], ['pig', 303], ['bear', 348], ['bear', 321], ['table', 304], ['table', 310], ['crab', 224], ['spider', 360], ['dragon', 8042], ['bird', 5010], ['trex', 2035], ['trex', 6231]]) {
    const body = await randomBody(name, seed), found = await guess(body.glb);
    const off = Object.entries(body.joints).map(([joint, truth]) => (found.joints[joint] ? Math.hypot(...body.back(point(found.joints[joint])).map((v, i) => v - truth[i])) / body.extent : 9));
    if (found.bodyPlan !== body.plan || Math.max(0, ...off) > TOLERANCE) wrong.push(`${body.about}: ${found.bodyPlan}, off by ${Math.max(0, ...off).toFixed(2)}`);
  }
  assert.deepEqual(wrong, []);
});

test('rigged creatures are complete, symmetric and fully weighted', async () => {
  const io = await createIO();
  for (const name of NAMES) {
    const { glb } = await creatureGlb(name), found = await guess(glb);
    const rigged = await quiet(() => autoRigGLB(glb, { bodyPlan: found.bodyPlan, joints: found.joints, fingerCount: found.fingerCount }));
    const doc = await io.readBinary(new Uint8Array(rigged)), [skin] = doc.getRoot().listSkins();
    const joints = skin.listJoints(), names = joints.map(j => j.getName()), hierarchy = creatureHierarchy(Object.fromEntries(names.map(n => [n, [0, 0, 0]])));
    assert.equal(new Set(names).size, names.length, `${name}: unique names`);
    for (const joint of joints) {
      const parent = joint.getParentNode()?.getName(), wanted = hierarchy[joint.getName()];
      if (wanted) assert.equal(parent, wanted, `${name}: parent of ${joint.getName()}`);
      const twin = joint.getName().replace(/^Left/, 'Right');
      assert.ok(names.includes(twin), `${name}: ${joint.getName()} has a twin`);
      assert.ok([...joint.getWorldMatrix()].every(Number.isFinite), `${name}: ${joint.getName()} is finite`);
    }
    const used = new Set();
    for (const mesh of doc.getRoot().listMeshes()) for (const primitive of mesh.listPrimitives()) {
      const weights = primitive.getAttribute('WEIGHTS_0'), indices = primitive.getAttribute('JOINTS_0'), w = [], j = [];
      assert.ok(weights, `${name}: every primitive is skinned`);
      for (let i = 0; i < weights.getCount(); i++) {
        weights.getElement(i, w); indices.getElement(i, j);
        const sum = w.reduce((a, v) => a + v, 0);
        assert.ok(Math.abs(sum - 1) < 0.02, `${name}: weights of vertex ${i} add up to ${sum}`);
        w.forEach((v, k) => { if (v > 0.25) used.add(names[j[k]]); });
      }
    }
    for (const part of ({ quadruped: ['LeftArm', 'RightForeArm', 'LeftUpLeg', 'RightLeg', 'Head'], bird: ['LeftUpLeg', 'RightLeg', 'Head'], multiped: ['LeftLeg1_2', 'RightLeg2_2', 'Head'], serpent: ['Head', 'Tail3'], fish: ['Head', 'Tail1'] })[found.bodyPlan] || []) assert.ok(used.has(part), `${name}: ${part} moves the mesh`);
  }
});

test('a heading or a plan chosen by the user is respected', async () => {
  const { glb } = await creatureGlb('dog');
  const placed = options => quiet(() => orientGLB(glb, { bodyPlan: 'auto', ...options }));
  assert.equal((await placed({})).orientation.applied, false, 'already faces the camera');
  const { orientation, buffer } = await placed({ turn: 90 });
  assert.equal(orientation.yawDegrees, 90);
  const [node] = (await (await createIO()).readBinary(new Uint8Array(buffer))).getRoot().listNodes(), q = node.getRotation();
  assert.ok(Math.abs(Math.abs(q[1]) - Math.SQRT1_2) < 1e-6 && Math.abs(q[0]) + Math.abs(q[2]) < 1e-6, `turned about the vertical: ${q}`);
  assert.equal((await guess(glb, { bodyPlan: 'object' })).bodyPlan, 'object');
});
