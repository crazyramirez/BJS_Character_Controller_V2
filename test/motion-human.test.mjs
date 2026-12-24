import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalBoneRole } from '../js/core/merge_api.mjs';
import { humanEngine } from '../js/core/motion/humanoid.mjs';
import { readRig } from '../js/core/motion/rig.mjs';
import { createIO } from './helpers.mjs';
import { gate } from './motion-quality.mjs';

const LIMITS = { sink: 0.035, pop: 135, whirl: 14.5, wring: 100, jolt: 21 };
const body = (async () => {
  const io = await createIO(), document = await io.read('assets/character_animated.glb');
  document.getRoot().listExtensionsUsed().filter(e => e.extensionName === 'KHR_draco_mesh_compression').forEach(e => e.dispose());
  const rig = readRig(await io.writeBinary(document), { roleOf: canonicalBoneRole });
  return { rig, engine: humanEngine(rig) };
})();

test('every human animation is clean', async () => {
  const { rig, engine } = await body;
  assert.ok(engine.available().length > 150);
  assert.deepEqual(gate(rig, engine, engine.available(), LIMITS), []);
});

test('human actions in a row are clean', async () => {
  const { rig, engine } = await body;
  assert.deepEqual(gate(rig, engine, ['walk,sit', 'run,jump', 'walk,wave,walk', 'idle,roll', 'roll,walk', 'run,roll,run', 'walk,kick,run', 'wave,handstand,run', 'idle,frontflip,idle', 'run,death,idle', 'sit,lie,walk', 'jab,cross,uppercut', 'idle,crawl,idle', 'sit_ground,idle', 'climb,idle,dance'], LIMITS), []);
});

test('human moods are clean', async () => {
  const { rig, engine } = await body;
  assert.deepEqual(gate(rig, engine, ['idle', 'walk', 'run', 'sit', 'jump', 'get_up', 'wave', 'jab'], { ...LIMITS, sink: 0.05, whirl: 15 }, ['happy', 'sad', 'angry', 'tired', 'scared', 'drunk']), []);
});
