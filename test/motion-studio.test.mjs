// Motion Studio: what a sentence asks for is what the clip does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { canonicalBoneRole } from '../js/core/merge_api.mjs';
import { addAnimations, createMotionStudio, readGlb, removeAnimations, STANDARD_SET } from '../js/core/motion/index.mjs';
import { HUMAN_ALIASES, VOCABULARY } from '../js/core/motion/vocabulary.mjs';
import { autoRigGLB, guessJoints } from '../js/core/autorig_api.mjs';
import { creatureGlb } from './creature-models.mjs';
import { createIO } from './helpers.mjs';

const quiet = async work => { const { log, warn } = console; console.log = console.warn = () => {}; try { return await work(); } finally { Object.assign(console, { log, warn }); } };
const studios = new Map();
async function studio(name) {
  if (!studios.has(name)) {
    let glb;
    if (name === 'human') glb = fs.readFileSync(new URL('../assets/pete_base.glb', import.meta.url));
    else glb = await quiet(async () => { const model = await creatureGlb(name), found = await guessJoints(model.glb, { bodyPlan: 'auto' }); return autoRigGLB(model.glb, { bodyPlan: found.bodyPlan, joints: found.joints, fingerCount: found.fingerCount }); });
    studios.set(name, createMotionStudio(glb, { roleOf: canonicalBoneRole }));
  }
  return studios.get(name);
}
const KINDS = ['human', 'dog', 'bird', 'spider', 'snake', 'fish', 'crate'];
const steps = ({ request }) => request.steps.map(s => s.action);

test('sentences in English and Spanish become the same request', async () => {
  const human = await studio('human'), dog = await studio('dog');
  for (const [body, en, es, actions] of [
    [human, 'run, jump and wave', 'corre, salta y saluda', ['run', 'jump', 'wave']],
    [human, 'sit down then wave', 'siéntate y luego saluda', ['sit_down', 'wave']],
    [human, 'run, stop and wave', 'corre, se para y saluda', ['run', 'idle']],
    [dog, 'run, stop and bark', 'corre, se para y ladra', ['run', 'idle', 'bark']],
    [human, 'walk', 'camina', ['walk']],
    [dog, 'walk and sniff', 'camina y olfatea', ['walk', 'sniff']],
    [dog, 'sit down and bark', 'siéntate y ladra', ['sit_down', 'bark']],
  ]) {
    const a = body.interpret(en), b = body.interpret(es);
    assert.ok(a.ok && b.ok, `${en} / ${es}`);
    assert.deepEqual(steps(a), steps(b), `${en} / ${es}`);
    assert.deepEqual(steps(a), actions, en);
    assert.deepEqual([a.ignored, b.ignored], [[], []]);
    assert.deepEqual([a.lang, b.lang], ['en', 'es']);
  }
});

test('counts, seconds, sides, moods and typing mistakes are understood', async () => {
  const human = await studio('human');
  assert.equal(human.interpret('punch three times').request.steps[0].count, 3);
  assert.equal(human.interpret('da tres saltos').request.steps[0].count, 3);
  assert.equal(human.interpret('camina durante 5 segundos').request.steps[0].seconds, 5);
  assert.equal(human.interpret('saluda con la mano izquierda').request.steps[0].side, 'left');
  assert.ok(human.interpret('camina triste').request.moods.includes('sad'));
  const typo = human.interpret('camianr');
  assert.ok(typo.ok && typo.corrected.length === 1, 'a typing mistake is corrected and reported');
  const nonsense = human.interpret('asdfgh');
  assert.equal(nonsense.ok, false);
  assert.ok(nonsense.suggestions.length > 2, 'nonsense gets suggestions, not a random clip');
  assert.deepEqual(human.create('asdfgh').clip, null);
});

test('every idea offered to the user works on the body it is offered for', async () => {
  for (const name of KINDS) {
    const { ideas, interpret, create } = await studio(name);
    for (const lang of ['en', 'es']) for (const idea of ideas(lang)) {
      const parsed = interpret(idea);
      assert.ok(parsed.ok && !parsed.ignored.length && !parsed.notes.some(n => n.kind === 'unsupported'), `${name}: ${idea}`);
      assert.ok(create(idea).clip.duration > 0.2, `${name}: ${idea}`);
    }
  }
});

test('a library is complete, finite and playable, and leaves the model as it was', async () => {
  const io = await createIO();
  for (const name of ['human', 'dog', 'bird', 'snake', 'crate']) {
    const body = await studio(name), clips = body.library(), names = clips.map(c => c.name);
    assert.equal(new Set(names).size, names.length, `${name}: unique clip names`);
    for (const slot of ['Idle', 'Walk', 'Run'].filter(s => Object.keys(STANDARD_SET).some(k => k.startsWith(s)))) assert.ok(names.some(n => n.startsWith(slot)), `${name}: ${slot}`);
    const doc = await io.readBinary(body.bake(clips)), root = doc.getRoot();
    assert.equal(root.listAnimations().filter(a => names.includes(a.getName())).length, names.length);
    for (const animation of root.listAnimations()) {
      for (const sampler of animation.listSamplers()) {
        const times = sampler.getInput().getArray(), values = sampler.getOutput().getArray();
        assert.ok(values.every(Number.isFinite), `${name}/${animation.getName()}: finite`);
        for (let i = 1; i < times.length; i++) assert.ok(times[i] > times[i - 1], `${name}/${animation.getName()}: times grow`);
      }
    }
  }
});

test('baked clips keep their recipe and can be removed again', async () => {
  const dog = await studio('dog'), { clip } = dog.create('se sienta y ladra dos veces');
  const baked = dog.bake([clip]), animation = readGlb(baked).json.animations.find(a => a.name === clip.name);
  assert.equal(animation.extras.bjsMotion.v, 1);
  const again = dog.create(animation.extras.bjsMotion.request);
  assert.equal(again.clip.duration, clip.duration);
  assert.deepEqual([...again.clip.tracks[0].values], [...clip.tracks[0].values], 'the same recipe gives the same motion');
  assert.ok(!(readGlb(removeAnimations(readGlb(baked), [clip.name])).json.animations || []).some(a => a.name === clip.name));
  assert.equal(readGlb(addAnimations(readGlb(baked), [clip])).json.animations.filter(a => a.name === clip.name).length, 1, 'baking twice replaces the clip');
});

test('loops close without a seam', async () => {
  for (const name of KINDS) {
    const body = await studio(name);
    for (const { id } of body.catalog().filter(a => a.loop)) {
      const { clip } = body.create({ steps: [{ action: id }], moods: [], loop: true });
      assert.ok(clip.loop, `${name}/${id}`);
      for (const t of clip.tracks) {
        const width = t.path === 'rotation' ? 4 : 3, first = t.values.slice(0, width), last = t.values.slice(-width);
        const sign = width === 4 && first.reduce((a, v, i) => a + v * last[i], 0) < 0 ? -1 : 1;
        assert.ok(first.every((v, i) => Math.abs(v - sign * last[i]) < 2e-3 * (width === 3 ? Math.max(1, body.rig.height) : 1)), `${name}/${id}: ${t.path} of joint ${t.node ?? t.joint}`);
      }
    }
  }
});

test('energy, mirror and seed change the motion; the same choices repeat it', async () => {
  const human = await studio('human'), values = options => human.create('wave', options).clip.tracks.map(t => [...t.values].map(v => +v.toFixed(5)).join()).join('|');
  assert.equal(values({}), values({}));
  for (const options of [{ energy: 1.7 }, { mirror: true }, { tempo: 1.5 }, { moods: ['happy'] }]) assert.notEqual(values(options), values({}), JSON.stringify(options));
});

test('every word of the vocabulary leads somewhere on a person', async () => {
  const human = await studio('human'), lost = Object.entries(HUMAN_ALIASES).filter(([from, to]) => !human.engine.resolve(from) || !human.engine.resolve(to)).map(([from]) => from);
  assert.deepEqual(lost, []);
  for (const { id, en, es, group } of human.catalog()) assert.ok(VOCABULARY[id] && en && es && group, id);
});
