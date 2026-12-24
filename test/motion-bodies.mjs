// Every action of the catalogue on every kind of body, rigged by Auto-Rig and
// played as exported. One test file per family, so that they run side by side.
import assert from 'node:assert/strict';
import test from 'node:test';
import { autoRigGLB, guessJoints } from '../js/core/autorig_api.mjs';
import { canonicalBoneRole } from '../js/core/merge_api.mjs';
import { creatureEngine } from '../js/core/motion/creature.mjs';
import { readRig } from '../js/core/motion/rig.mjs';
import { creatureGlb, MODELS } from './creature-models.mjs';
import { gate } from './motion-quality.mjs';

// Real mocap of a sprinting human reaches 78-120 g on `pop` and 13 on `whirl`;
// paws that leave the ground in a jump rise a little within the frame.
const LIMITS = { sink: 0.065, slide: 0.065, float: 0.1, pop: 135, whirl: 12.5, jolt: 21 };
const LOOSER = { pig: { sink: 0.1 } }; // belly skin that belongs to a leg hidden inside the barrel
// Two actions in a row, across every way of changing posture. Feet do step there.
const IN_A_ROW = ['sit_down,bark', 'lie_down,call,run', 'coil,bite', 'coil,look_around,run', 'idle,walk,idle', 'walk,run,jump', 'idle,eat,run', 'walk,sit,run', 'run,lie_down,sleep', 'sleep,walk', 'run,death,lie', 'lie,death,jump', 'idle,spin,run', 'walk,roll,run', 'sit,roar,eat', 'rear,run', 'run,turn,idle'];
const quiet = async work => { const { log, warn } = console; console.log = console.warn = () => {}; try { return await work(); } finally { Object.assign(console, { log, warn }); } };

export async function rigged(name) {
  return quiet(async () => {
    const { glb } = await creatureGlb(name), guess = await guessJoints(glb, { bodyPlan: 'auto' });
    assert.equal(guess.bodyPlan, MODELS[name]().plan, `${name} is recognised`);
    return readRig(await autoRigGLB(glb, { bodyPlan: guess.bodyPlan, joints: guess.joints, fingerCount: guess.fingerCount }), { roleOf: canonicalBoneRole });
  });
}

export const covered = new Set();
export function testBodies(names, { moods = {} } = {}) {
  for (const name of names) {
    covered.add(name);
    test(`every animation of a ${name} is clean`, async () => {
      const rig = await rigged(name), engine = creatureEngine(rig), ids = engine.available(), limits = { ...LIMITS, ...LOOSER[name] };
      assert.ok(ids.length > 15, `${ids.length} actions`);
      assert.deepEqual(gate(rig, engine, ids, limits), []);
      assert.deepEqual(gate(rig, engine, IN_A_ROW, { ...limits, slide: Infinity, jolt: 24, pop: 145 }), []);
      if (moods[name]) assert.deepEqual(gate(rig, engine, moods[name], { ...limits, pop: 145 }, ['sad', 'happy', 'angry', 'tired', 'scared']), []);
    });
  }
}
