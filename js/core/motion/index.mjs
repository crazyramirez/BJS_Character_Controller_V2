/**
 * Motion Studio: animations written from words for whatever is in the GLB.
 *
 *   const studio = createMotionStudio(glbBytes, { roleOf });
 *   const { request, clip } = studio.create('camina triste y saluda');
 *   const glb = studio.bake([clip]);
 *
 * No dependencies, no network. Works in the browser and in Node.
 */
import { addAnimations, readGlb, removeAnimations } from './glb.mjs';
import { readRig } from './rig.mjs';
import { humanEngine } from './humanoid.mjs';
import { creatureEngine } from './creature.mjs';
import { compileMotion } from './compile.mjs';
import { describe, parsePrompt } from './prompt.mjs';
import { STYLES } from './styles.mjs';
import { VOCABULARY, actionName } from './vocabulary.mjs';

export { addAnimations, removeAnimations, readGlb, STYLES };

/** Clip names the character controller plays, and the action behind each. */
export const STANDARD_SET = {
  Idle_Loop: 'idle', Walk_Loop: 'walk', Jog_Fwd_Loop: 'jog', Sprint_Loop: 'sprint', Crouch_Idle_Loop: 'crouch_idle', Crouch_Fwd_Loop: 'crouch_walk',
  Jump_Start: 'jump_start', Jump_Loop: 'jump_loop', Jump_Land: 'jump_land', Roll: 'roll', Punch: 'punch', Punch_Jab: 'jab', Punch_Cross: 'cross',
  Spell_Simple_Enter: 'spell_enter', Spell_Simple_Shoot: 'spell_shoot', Spell_Simple_Exit: 'spell_exit', Interact: 'interact',
};

// What else is worth having for each kind of body.
const EXTRAS = {
  quadruped: ['trot', 'sit', 'lie', 'sleep', 'eat', 'sniff', 'look_around', 'bark', 'roar', 'bite', 'shake', 'hit', 'death'],
  bird: ['peck', 'eat', 'look_around', 'call', 'fly', 'glide', 'flap', 'sleep', 'roar', 'bite', 'hit', 'death'],
  multiped: ['look_around', 'bite', 'rear', 'eat', 'hit', 'death'], serpent: ['look_around', 'rear', 'bite', 'coil', 'sleep', 'hit', 'death'], fish: ['bite', 'turn', 'eat', 'flop', 'hit', 'death'],
  object: ['spin', 'float', 'bounce', 'squash', 'pop', 'dance', 'shake', 'hit'], humanoid: ['wave', 'sit', 'dance', 'death'],
};

/** One-tap ideas shown before anything is typed. */
const IDEAS = {
  humanoid: { en: ['Walk sadly while waving', 'Run, jump and roll', 'Dance like a robot', 'Sit and type for 5 seconds', 'Fight combo', 'Limp, fall to the knees and die', 'Raise your left arm'], es: ['Camina triste mientras saluda', 'Corre, salta y rueda', 'Baila como un robot', 'Siéntate y teclea 5 segundos', 'Combo de pelea', 'Cojea, cae de rodillas y muere', 'Levanta el brazo izquierdo'] },
  quadruped: { en: ['Run, stop and bark twice', 'Walk wagging the tail', 'Sneak and pounce', 'Sit, then lie down and sleep', 'Eat calmly', 'Attack furiously'], es: ['Corre, para y ladra dos veces', 'Camina moviendo la cola', 'Acecha y se abalanza', 'Siéntate, túmbate y duerme', 'Come tranquilo', 'Ataca furioso'] },
  bird: { en: ['Walk and peck', 'Fly fast', 'Open the wings and call', 'Look around nervously', 'Attack furiously'], es: ['Camina y picotea', 'Vuela rápido', 'Abre las alas y canta', 'Mira alrededor nervioso', 'Ataca furioso'] },
  multiped: { en: ['Walk fast', 'Rear up and attack', 'Jump and bite', 'Die'], es: ['Camina rápido', 'Se alza y ataca', 'Salta y muerde', 'Muere'] },
  serpent: { en: ['Slither fast', 'Coil up and strike', 'Rear up and bite', 'Sleep', 'Dance'], es: ['Repta rápido', 'Se enrosca y ataca', 'Se alza y muerde', 'Duerme', 'Baila'] },
  fish: { en: ['Swim calmly', 'Swim fast and jump', 'Turn', 'Flop out of water'], es: ['Nada tranquilo', 'Nada rápido y salta', 'Da la vuelta', 'Coletea fuera del agua'] },
  object: { en: ['Bounce 3 times', 'Spin and jump', 'Float gently', 'Squash and stretch', 'Pop in, then dance'], es: ['Rebota 3 veces', 'Gira y salta', 'Flota suavemente', 'Aplasta y estira', 'Aparece y baila'] },
};

export function createMotionStudio(source, { roleOf, bodyPlan, skinData } = {}) {
  const glb = source.json ? source : readGlb(source), rig = readRig(glb, { roleOf, bodyPlan, skinData });
  const engine = rig.plan === 'humanoid' ? humanEngine(rig) : creatureEngine(rig);
  const { kind } = engine;

  /** Everything this body can do: [{ id, en, es, group, loop, part }]. */
  function catalog() {
    const ids = engine.available();
    return Object.entries(VOCABULARY).filter(([id]) => ids.includes(id)).map(([id, [group]]) => ({ id, en: actionName(id, 0, kind), es: actionName(id, 1, kind), group, loop: engine.loops(id), part: engine.partOfId(id) }));
  }

  const interpret = text => parsePrompt(text, engine);

  /** Text or request → clip. `options` override what the text said (energy, tempo, moods, seed, mirror, loop, name). */
  function create(input, options = {}) {
    const parsed = typeof input === 'string' ? interpret(input) : { ok: true, request: input, notes: [], ignored: [], corrected: [], suggestions: [] };
    if (!parsed.ok) return { ...parsed, clip: null };
    const base = parsed.request, request = { ...base, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined && v !== null)) };
    if (options.energy !== undefined && options.energy !== null) request.energy = Math.max(0, Math.min(2, (base.energy ?? 1) + options.energy - 1));
    if (options.tempo) request.tempo = (base.tempo || 1) * options.tempo;
    if (options.moods) request.moods = [...new Set([...(base.moods || []), ...options.moods])];
    const about = describe(request, parsed.lang, kind), compiled = compileMotion(engine, request);
    const name = request.name || clipName(about.title, compiled.loop);
    return { ...parsed, request, summary: about.summary, title: about.title, clip: { ...compiled, name, extras: extrasOf(compiled, request) } };
  }

  // Kept with the clip: the recipe can be reopened and changed later.
  const extrasOf = (clip, request) => ({ bjsMotion: { v: 1, loop: clip.loop, speed: +clip.speed.toFixed(3), request: { ...request, name: undefined } } });

  function named(name, action, options) {
    const id = engine.resolve(action);
    return id ? create({ steps: [{ action: id }], moods: [] }, { ...options, name }).clip : null;
  }

  /** Complete controller-ready library. `extras` adds the actions typical of the body. */
  function library({ extras = true, ...options } = {}) {
    const clips = Object.entries(STANDARD_SET).map(([name, action]) => named(name, action, options)).filter(Boolean);
    if (extras) for (const id of EXTRAS[kind] || []) if (engine.resolve(id) === id) clips.push(named(clipName(actionName(id, 0, kind), engine.loops(id)), id, options));
    return clips;
  }

  return { kind, plan: rig.plan, rig, engine, catalog, interpret, create, library, ideas: (lang = 'en') => (IDEAS[kind] || IDEAS.object)[lang], bake: (clips, into = glb) => addAnimations(into, clips) };
}

const clipName = (title, loop) => `${title.normalize('NFD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Motion'}${loop ? '_Loop' : ''}`;
