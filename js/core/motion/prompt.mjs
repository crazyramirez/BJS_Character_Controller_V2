/**
 * Plain language → motion request, in English and Spanish, with no server and
 * no model: "camina triste mientras saluda y luego salta dos veces".
 *
 * Every phrase that is understood is consumed; what is left over is reported,
 * so the interface can say exactly what was ignored.
 */
import { VOCABULARY, ROUTINES, actionName } from './vocabulary.mjs';
import { STYLES } from './styles.mjs';

export const plain = text => String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’'`´]/g, '').replace(/[“”"¡!¿?()[\]]/g, ' ').replace(/\s+/g, ' ').trim();

const NUMBERS = { two: 2, twice: 2, dos: 2, three: 3, thrice: 3, tres: 3, four: 4, cuatro: 4, five: 5, cinco: 5, six: 6, seis: 6, seven: 7, siete: 7, eight: 8, ocho: 8, nine: 9, nueve: 9, ten: 10, diez: 10, twelve: 12, doce: 12, twenty: 20, veinte: 20 };
const N = `\\d+(?:[.,]\\d+)?|${Object.keys(NUMBERS).join('|')}`;
const toNumber = s => NUMBERS[s] ?? parseFloat(String(s).replace(',', '.'));
const words = list => list.split(', ').filter(Boolean);

const LEFT = '(?:left|izquierd[oa]s?)', RIGHT = '(?:right|derech[oa]s?)', DET = '(?:the |his |her |its |your |my |their |el |la |los |las |su |sus |tu |tus |mi |mis |un |una |a |one |both |ambos |ambas |los dos |las dos |two |dos )*';
const PARTS = [
  ['arm', 'arms?|brazos?'], ['hand', 'hands?|manos?|fists?|punos?'], ['knee', 'knees?|rodillas?'], ['leg', 'legs?|piernas?|patas?|paws?'], ['foot', 'foot|feet|pies?'], ['head', 'head|cabeza|face|cara|chin|barbilla|mirada|gaze'], ['neck', 'neck|cuello'],
  ['shoulder', 'shoulders?|hombros?'], ['hips', 'hips?|waist|caderas?|cintura'], ['tail', 'tail|cola|rabo'], ['wings', 'wings?|alas?'], ['ears', 'ears?|orejas?'], ['torso', 'torso|body|trunk|back|chest|tronco|cuerpo|espalda|pecho'],
];
const VERBS = [
  ['raise', 'rais(?:e|es|ing)|lift(?:s|ing)?|hold(?:s|ing)? up|put(?:s|ting)? up|levant\\w*|alz\\w*|sub(?:e|ir|iendo)|elev\\w*|da|dame|give(?: me)?'], ['lower', 'lower(?:s|ing)?|drop(?:s|ping)?|put(?:s|ting)? down|baj(?:a|ar|ando|ad[oa])|agach\\w*'],
  ['extend', 'extend(?:s|ing)?|stretch(?:es|ing)?(?: out)?|spread(?:s|ing)?|straighten\\w*|exti[ea]nd\\w*|extend\\w*|estir\\w*'], ['open', 'open(?:s|ing)?|abr(?:e|ir|iendo)|abiert[oa]s?|desplieg\\w*|despleg\\w*'], ['close', 'clos(?:e|es|ing)|clench\\w*|fold(?:s|ing)?|cierr\\w*|cerr\\w*|apriet\\w*|apret\\w*|plieg\\w*|pleg\\w*'],
  ['bend', 'bend(?:s|ing)?|flex(?:es|ing)?|dobl\\w*|flexion\\w*'], ['turn', 'turn(?:s|ing)?|rotat\\w*|twist(?:s|ing)?|gir\\w*|rot(?:a|ar|ando)|vuelv\\w*'], ['tilt', 'tilt\\w*|lean\\w*|inclin\\w*|lade\\w*|recuest\\w*'],
  ['move', 'mov(?:e|es|ing)|shak(?:e|es|ing)|wiggl\\w*|swing\\w*|wav(?:e|es|ing)|muev\\w*|mov(?:er|iendo)|mene\\w*|agit\\w*|sacud\\w*|balance\\w*'],
];
const TARGETS = [
  ['side', `(?:to|towards?|a|hacia) (?:the |el |la |un |los )?(?:side|sides|lado|lados)|sideways|outwards?|de lado|lateral\\w*`], ['left', `(?:to |towards? |a |hacia )?(?:the |la |su )?${LEFT}`], ['right', `(?:to |towards? |a |hacia )?(?:the |la |su )?${RIGHT}`],
  ['up', 'up|upwards?|high|(?:hacia |para )?arriba|al cielo|en alto'], ['down', 'down|downwards?|(?:hacia |para )?abajo|al suelo'], ['front', 'forwards?|in front|to the front|(?:hacia |al |para )?(?:adelante|delante|frente)'], ['back', 'backwards?|back|(?:hacia |para )?(?:atras|detras)'],
];
const any = list => list.map(([, p]) => p).join('|');
const which = (list, text) => (text ? list.find(([, p]) => new RegExp(`^(?:${p})$`).test(text.trim()))?.[0] || null : null);
const DIRECTION = new RegExp(`(?<![a-z0-9])(${any(VERBS)}) (${DET})(?:(${LEFT}|${RIGHT}) )?(${any(PARTS)})(?: (${LEFT}|${RIGHT})(?![a-z]))?(?: (${any(TARGETS)}))?(?![a-z0-9])`, 'g');

// "look left", "mira hacia arriba"; "arms up", "con la cabeza baja".
const LOOK = new RegExp(`(?<![a-z0-9])(?:look(?:s|ed|ing)?|star(?:e|es|ing)|glanc\\w*|mir\\w*)(?: back)?(?: (${any(TARGETS)}|behind))(?![a-z0-9])`, 'g');
const STATES = [['raise', 'up|high|raised|in the air|arriba|en alto|levantad[oa]s?|alzad[oa]s?|subid[oa]s?|al cielo'], ['lower', 'down|lowered|abajo|bajad[oa]s?|baj[oa]s?|agachad[oa]s?|gacha'], ['extend', 'out|spread|extended|wide|extendid[oa]s?|estirad[oa]s?|en cruz'], ['open', 'open|abiert[oa]s?|desplegad[oa]s?'], ['close', 'closed|clenched|cerrad[oa]s?|plegad[oa]s?'], ['bend', 'bent|doblad[oa]s?|flexionad[oa]s?']];
const HELD = new RegExp(`(?<![a-z0-9])(${DET})(?:(${LEFT}|${RIGHT}) )?(${any(PARTS)})(?: (${LEFT}|${RIGHT}))? (?:held |stretched |hacia )?(${any(STATES)})(?![a-z0-9])`, 'g');

const MODIFIERS = [
  ['then', `(?:and |y )?(?:then|after ?(?:that|wards?)|next|followed by|luego|despues|entonces|a continuacion|seguido de|mas tarde)|(?:and |y )?(?:finally|lastly|al final|finalmente|por ultimo|to finish|para (?:terminar|acabar))`],
  ['while', '(?:and )?(?:at the same time|simultaneously)|while|whilst|as (?:he|she|it|they)|(?:y )?(?:a la vez|al mismo tiempo)(?: que)?|mientras(?: que)?|with|con'],
  ['and', 'and|y|e|&'], ['comma', '\\bcomma\\b'],
  ['repeat', `(?:x ?)?(${N}) ?(?:times?|veces|repetitions?|reps?|repeticiones|x)|(?:x ?)(${N})|(?:(?:a )?couple of(?: times)?|un par de(?: veces)?)|(?:several|many|a few|varias|muchas|unas cuantas)(?: times| veces)|twice|thrice`],
  ['count', `(${N})`],
  ['seconds', `(?:for |during |durante |de )?(${N}|half a|medio|un|one|a) ?(?:s|secs?|seconds?|segs?|segundos?)`],
  ['speed', `(?:at |a )?(${N}) ?(?:m/s|km/h|kmh|kph|mph)`],
  ['slowmo', 'slow ?-?mo(?:tion)?|camara lenta'],
  ['fast', '(very |really |super |muy |extra )?(?:fast(?:er)?|quick(?:ly)?|quicker|rapid(?:ly)?|hurry\\w*|rapid(?:o|a|amente|isimo)|deprisa|veloz\\w*|con prisa|aprisa|a prisa)'],
  ['slow', '(very |really |super |muy |extra )?(?:slow(?:er|ly)?|lent(?:o|a|amente)|despacio|despacito|pausad\\w*)'],
  ['strong', '(very |really |super |muy |extra )?(?:strong(?:ly)?|hard|power(?:ful|fully)?|intense(?:ly)?|energetic(?:ally)?|big|huge|exaggerated|wild(?:ly)?|crazy|fuert(?:e|emente)|con (?:fuerza|energia|ganas)|energic(?:o|a|amente)|intens(?:o|a|amente)|exagerad[oa]|enorme|salvaje\\w*|a lo loco|loc[oa])'],
  ['soft', '(very |really |super |muy |extra )?(?:soft(?:ly)?|gentl[ey]|calm(?:ly)?|relaxed|relax|subtl[ey]|slight(?:ly)?|small|light(?:ly)?|tranquil(?:o|a|amente)|relajad\\w*|calmad\\w*|sutil\\w*|suave\\w*|liger\\w*|leve\\w*|un poco|poquito)'],
  ['back', 'backwards?|in reverse|(?:hacia|para) atras|marcha atras|de espaldas|retroced\\w*'],
  ['turnLeft', `(?:to|towards?|a|hacia|por) (?:the |la |su )?${LEFT}(?: side)?|strafe\\w* ${LEFT}|sideways ${LEFT}`], ['turnRight', `(?:to|towards?|a|hacia|por) (?:the |la |su )?${RIGHT}(?: side)?|strafe\\w* ${RIGHT}|sideways ${RIGHT}`],
  ['strafe', 'strafe\\w*|sideways|de lado|lateralmente|hacia un lado'],
  ['left', `(?:with |con |using |de )?${DET}(?:${LEFT}(?: (?:arm|hand|leg|foot|fist|side))?|(?:mano|brazo|pierna|pie|puno|pata|lado) ${LEFT})`], ['right', `(?:with |con |using |de )?${DET}(?:${RIGHT}(?: (?:arm|hand|leg|foot|fist|side))?|(?:mano|brazo|pierna|pie|puno|pata|lado) ${RIGHT})`],
  ['loop', 'loop(?:s|ed|ing)?|in a loop|forever|non ?stop|endless(?:ly)?|continuous(?:ly)?|repeatedly|(?:en )?bucle|sin parar|continu(?:o|a|amente)|para siempre|todo el rato|repetidamente'],
  ['hold', 'hold(?:s|ing)?(?: (?:it|the pose|still))?|stay(?:s|ing)?(?: (?:there|like that))?|keep(?:s|ing)?(?: it)?|mant(?:en|iene|ener|eniendo)\\w*(?: la (?:pose|postura))?|aguant\\w*|se queda(?: asi)?|quedate(?: asi)?'],
];
const SYMBOLS = { then: '->|→|>|;|\\.(?= |$)', while: '\\+', comma: ',' };
const FILLER = new Set(('a an the of to in on at is are be being his her its your my their him it he she they them this that and or for from into like as by out off some very really so just please make do does doing did performs perform animation anim animated character person man woman guy girl boy human creature animal '
  + 'gesture motion movement move moves action pose create generate give show want i you me now can could would should will first start starts begin begins end ends stop getting get gets go goes going way style mode version bit little then while with one once again also still there here '
  + 'el la los las un una unos unas de del al en es se su sus tu mi me te le lo que como por para con sin y e o u a ante muy mas menos asi eso esto esta este ese esa haz haga hace hacer haciendo hacia da dar dando pon poner quiero quiere necesito crea crear genera generar dame animacion animado personaje persona hombre mujer chico chica humano '
  + 'animal criatura movimiento gesto accion pose estilo modo tipo forma manera poco vez ahora primero empieza empezar empezando termina terminar va van ir yendo mientras luego tambien si no estar esta estan siendo ser algo alguien otro otra mismo misma nada todo toda dog perro cat gato horse caballo wolf lobo bird pajaro dragon spider arana snake '
  + 'serpiente fish pez lion leon bear oso dinosaur dinosaurio hen gallina chicken pollo cow vaca pig cerdo fox zorro deer ciervo rabbit conejo monkey mono soldier soldado warrior player jugador hero object objeto box caja estoy estas warrior guerrero guerrera princess princesa prince principe king rey queen reina ninja pirate pirata knight caballero gorilla gorila elephant elefante giraffe jirafa tiger tigre crocodile cocodrilo lizard lagarto guarda baby bebe alone solo sola put puts forward forwards ahead straight adelante delante recto frente grass food water coffee beer apple floor ground air wall door chair table hierba comida agua cafe te cerveza manzana suelo aire pared puerta silla mesa estilo naturally natural normal normally realistic realista perfect perfecta perfecto').split(' '));

let LEXICON = null;
function lexicon() {
  if (LEXICON) return LEXICON;
  const list = [], add = (type, value, pattern, rank) => list.push({ type, value, rank, re: new RegExp(`(?<![a-z0-9])(?:${pattern})(?![a-z0-9])`, 'g') });
  for (const [id, entry] of Object.entries(VOCABULARY)) for (const w of words(entry[3])) add('action', id, w, 3);
  ROUTINES.forEach((r, i) => add('routine', i, r.words, 2.5));
  for (const [id, s] of Object.entries(STYLES)) for (const w of s.words) add('mood', id, w, 2);
  for (const [type, pattern] of MODIFIERS) list.push({ type, value: type, rank: type === 'count' ? 0 : 1, re: new RegExp(`(?<![a-z0-9])(?:${pattern})(?![a-z0-9])${SYMBOLS[type] ? `|${SYMBOLS[type]}` : ''}`, 'g') });
  return (LEXICON = list);
}

function scan(text) {
  const found = [];
  for (const entry of lexicon()) {
    entry.re.lastIndex = 0;
    for (let m; (m = entry.re.exec(text));) { if (!m[0]) { entry.re.lastIndex++; continue; } found.push({ type: entry.type, value: entry.value, rank: entry.rank, at: m.index, end: m.index + m[0].length, text: m[0], groups: m.slice(1) }); }
  }
  const sideOf = list => list.map(s => (!s ? null : new RegExp(`^${LEFT}$`).test(s) ? 'left' : 'right')).find(Boolean) || null;
  const plural = part => (/s$/.test(part) && part !== 'pies') || part === 'feet' || part === 'pies';
  DIRECTION.lastIndex = 0;
  for (let m; (m = DIRECTION.exec(text));) {
    const [all, verb, det, before, part, after, target] = m;
    let to = which(TARGETS, target), side = sideOf([before, after]);
    if (to === 'left' || to === 'right') { side = to; to = 'side'; }
    const limb = which(PARTS, part), both = /both|ambos|ambas|dos/.test(det) || (plural(part) && !side);
    found.push({ type: 'action', value: 'pose', rank: 2.9, at: m.index, end: m.index + all.length, text: all, side, pose: { part: limb, verb: which(VERBS, verb), to, both } });
  }
  for (const m of text.matchAll(LOOK)) {
    const at = which(TARGETS, m[1]), behind = !at || at === 'back';
    found.push({ type: 'action', value: 'pose', rank: 2.9, at: m.index, end: m.index + m[0].length, text: m[0], side: at === 'left' || at === 'right' ? at : null, pose: { part: 'head', verb: 'turn', to: behind ? 'behind' : at === 'left' || at === 'right' ? 'side' : at, both: false } });
  }
  for (const m of text.matchAll(HELD)) {
    const [all, det, before, part, after, state] = m, side = sideOf([before, after]);
    found.push({ type: 'action', value: 'pose', rank: 2.8, at: m.index, end: m.index + all.length, text: all, side, pose: { part: which(PARTS, part), verb: which(STATES, state), to: null, both: /both|ambos|ambas|dos/.test(det) || (plural(part) && !side), hold: true } });
  }
  found.sort((a, b) => (b.end - b.at) - (a.end - a.at) || b.rank - a.rank || a.at - b.at);
  const taken = [], out = [];
  for (const f of found) {
    if (taken.some(([s, e]) => f.at < e && f.end > s)) continue;
    taken.push([f.at, f.end]); out.push(f);
  }
  return out.sort((a, b) => a.at - b.at);
}

function leftovers(text, found) {
  let rest = '', at = 0;
  for (const f of found) { rest += `${text.slice(at, f.at)} `; at = f.end; }
  rest += text.slice(at);
  return rest.split(/[^a-z0-9]+/).filter(w => w.length > 1 && !FILLER.has(w) && !/^\d+$/.test(w));
}

/** Damerau–Levenshtein distance, capped. */
function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}

let WORDS = null;
function dictionary() {
  if (WORDS) return WORDS;
  WORDS = [];
  for (const [id, [, en, es, list]] of Object.entries(VOCABULARY)) {
    for (const w of [en, es].flatMap(l => plain(l).split(' '))) if (w.length > 3 && !FILLER.has(w)) WORDS.push({ id, word: w });
    for (const w of words(list)) if (/^[a-z]{4,}(\\w\*)?$/.test(w)) WORDS.push({ id, word: w.replace('\\w*', ''), stem: w.endsWith('*') });
  }
  for (const [id, s] of Object.entries(STYLES)) for (const w of s.words) if (/^[a-z]{4,}(\[oa\])?$/.test(w)) WORDS.push({ id, mood: true, word: w.replace('[oa]', 'o') });
  return WORDS;
}

/** Closest known words to a misspelt one. */
function closest(token, limit = 1) {
  const scored = [];
  for (const entry of dictionary()) {
    const head = entry.stem ? token.slice(0, entry.word.length) : token, d = Math.min(distance(head, entry.word), entry.stem ? distance(token, entry.word) : 9);
    const allowed = entry.word.length >= 7 && token.length >= 7 ? 2 : entry.word.length >= 5 && token.length >= 5 ? 1 : 0;
    const swapped = d === 1 && token.length === entry.word.length && [...token].sort().join('') === [...entry.word].sort().join('');
    if (d && (swapped || (d <= allowed && token[0] === entry.word[0]))) scored.push({ ...entry, d: d + Math.abs(token.length - entry.word.length) * 0.05 });
  }
  return scored.sort((a, b) => a.d - b.d).slice(0, limit);
}

const SPANISH = /\b(el|la|los|las|un|una|y|con|mientras|luego|despues|que|de|en|hacia|muy|veces|segundos|durante|al|se|su)\b|(ar|er|ir|ando|iendo|ado|ido)\b/g;
const ENGLISH = /\b(the|and|then|with|while|his|her|very|times|seconds|for|to|an|of|on)\b|(ing|ly)\b/g;

/**
 * @param {string} text what the person typed
 * @param engine motion engine of the current character
 * @returns {{ ok, request, lang, summary, title, notes, ignored, corrected, suggestions }}
 */
export function parsePrompt(text, engine) {
  let source = plain(text);
  let found = scan(source), ignored = leftovers(source, found);
  const lang = /[ñáéíóú¿¡]/i.test(text) || leansSpanish(source, found) ? 'es' : 'en';
  const corrected = [];
  for (const token of [...ignored]) { // typos
    const hit = token.length >= 4 && closest(token)[0];
    if (!hit) continue;
    const to = hit.mood ? hit.word : plain(VOCABULARY[hit.id][lang === 'es' ? 2 : 1]);
    source = source.replace(new RegExp(`\\b${token}\\b`), hit.word.length > 4 && !hit.stem ? hit.word : to);
    corrected.push({ from: token, to });
  }
  if (corrected.length) { found = scan(source); ignored = leftovers(source, found); }

  // Phrases between connectors, each with its own modifiers.
  const clauses = [{ link: 'then', items: [] }];
  for (const f of found) {
    if (['then', 'while', 'and', 'comma'].includes(f.type)) {
      const last = clauses.at(-1);
      if (last.items.length) clauses.push({ link: f.type, items: [] });
      else if (clauses.length > 1 && !(last.link === 'while' && f.type === 'and')) last.link = f.type === 'and' ? last.link : f.type;
    } else clauses.at(-1).items.push(f);
  }

  const notes = [], moods = [], steps = [], request = { steps, moods, energy: 1, tempo: 1, speed: null, loop: null };
  const creature = engine.kind !== 'humanoid';
  const label = id => (id === 'pose' ? '' : actionName(id, lang === 'es' ? 1 : 0, engine.kind));
  const known = a => { // what this body does when asked for that
    if (a.pose) {
      const has = !creature ? !['tail', 'wings', 'ears'].includes(a.pose.part) : a.pose.part === 'wings' ? engine.context?.flying?.length : a.pose.part === 'tail' ? engine.context?.tail : a.pose.part === 'ears' ? engine.context?.limbs?.length : ['leg', 'foot', 'knee', 'hand', 'arm'].includes(a.pose.part) ? engine.context?.legs?.length : true;
      if (has) return { action: 'pose', pose: a.pose };
      notes.push({ kind: 'unsupported', asked: a.text });
      return null;
    }
    // "Run, stop and wave": whoever is on the move comes to a halt; standing, it is the sign of the hand.
    if (a.value === 'stop' && a.text === 'stop' && (creature || (previous && engine.travels(previous.action)))) return { action: engine.resolve('idle') };
    const id = engine.resolve(a.value);
    if (!id) { notes.push({ kind: 'unsupported', asked: label(a.value) }); return null; }
    if (id !== a.value && label(id) !== label(a.value)) notes.push({ kind: 'instead', asked: label(a.value), did: label(id) });
    return { action: id };
  };
  let pending = [], previous = null;

  for (const clause of clauses) {
    const actions = [];
    for (const f of clause.items) {
      if (f.type === 'action') { const a = known(f); if (a) actions.push({ ...a, side: f.side || null, at: f.at, text: f.text }); }
      else if (f.type === 'routine') { const r = ROUTINES[f.value]; (creature ? r.creature : r.humanoid).forEach(id => { const real = engine.resolve(id); if (real) actions.push({ action: real, at: f.at, chain: true }); }); }
      else if (f.type === 'mood') { if (!moods.includes(f.value)) moods.push(f.value); }
    }
    const mods = clause.items.filter(f => !['action', 'routine', 'mood'].includes(f.type));
    if (!actions.length) { if (previous) apply(previous, mods); else pending.push(...mods); continue; }
    let first = true;
    for (const a of actions) {
      const link = first ? clause.link : a.chain ? 'then' : 'near', step = steps.at(-1);
      const item = { action: a.action, ...(a.pose ? { pose: a.pose } : {}), side: a.side || null, text: a.text };
      const part = engine.partOfId(item.action, item.pose), under = step && engine.partOfId(step.action, step.pose);
      const together = step && link !== 'then' && link !== 'comma';
      if (together && link !== 'and' && [step, ...(step.layers || [])].some(s => s.action === item.action && !item.pose)) { previous = step; first = false; continue; } // "shoot with the pistol"
      if (link === 'near' && step?.action === 'walk' && !step.layers && engine.travels(item.action)) { Object.assign(step, item); previous = step; first = false; continue; } // "walks limping"
      if (together && part !== 'full' && (link === 'while' || (engine.loops(step.action) && under === 'full'))) { (step.layers ||= []).push(item); previous = item; } else if (together && (link === 'while' || (link === 'near' && engine.loops(item.action))) && under !== 'full' && part === 'full') {
        // "wave while walking": the walk carries, the wave goes on top.
        const { layers = [], ...top } = step;
        steps[steps.length - 1] = { ...item, layers: [top, ...layers] }; previous = steps.at(-1);
      } else {
        if (together && link === 'while') notes.push({ kind: 'sequence', asked: `${label(step.action)} + ${label(item.action)}` });
        steps.push(item); previous = item;
      }
      first = false;
    }
    apply(previous, [...pending, ...mods], actions.length > 1 ? steps.at(-1) : null);
    pending = [];
  }

  function apply(item, mods, base = null) {
    const host = steps.find(s => s === item || s.layers?.includes(item)) || item, body = base || host;
    for (const m of mods) {
      const strong = m.groups?.[0] ? 1.5 : 1;
      if (m.type === 'repeat') item.count = Math.min(20, m.groups.find(Boolean) ? toNumber(m.groups.find(Boolean)) : /several|many|few|varias|muchas|cuantas/.test(m.text) ? 4 : /thrice/.test(m.text) ? 3 : 2);
      else if (m.type === 'count') item.count = Math.min(20, Math.max(1, Math.round(toNumber(m.groups[0]))));
      else if (m.type === 'seconds') body.seconds = Math.min(30, /half|medio/.test(m.groups[0]) ? 0.5 : /^(un|one|a)$/.test(m.groups[0]) ? 1 : toNumber(m.groups[0]));
      else if (m.type === 'speed') request.speed = toNumber(m.groups[0]) * (/km|kph/.test(m.text) ? 1 / 3.6 : /mph/.test(m.text) ? 0.447 : 1);
      else if (m.type === 'slowmo') request.tempo *= 0.45;
      else if (m.type === 'fast') { if (item.action === 'run' && engine.resolve('sprint') === 'sprint') item.action = 'sprint'; else item.tempo = 1 + 0.28 * strong; } else if (m.type === 'slow') item.tempo = 1 / (1 + 0.36 * strong);
      else if (m.type === 'strong') request.energy = Math.min(2, 1 + 0.5 * strong);
      else if (m.type === 'soft') request.energy = Math.max(0, 1 - 0.5 * strong);
      else if (m.type === 'back') body.dir = 180;
      else if (m.type === 'turnLeft' || m.type === 'turnRight') { const left = m.type === 'turnLeft'; if (engine.travels(body.action)) body.dir = left ? 90 : -90; else item.side = left ? 'left' : 'right'; } else if (m.type === 'strafe') body.dir ??= 90;
      else if (m.type === 'left' || m.type === 'right') { if (engine.travels(item.action) && !item.layers) body.dir = m.type === 'left' ? 90 : -90; else item.side = m.type; } else if (m.type === 'loop') request.loop = true;
      else if (m.type === 'hold' && item.pose) item.pose = { ...item.pose, hold: true };
    }
  }

  // Moods that have their own way of moving.
  const own = { zombie: 'zombie', drunk: 'drunk', tired: 'tired', cold: 'shiver', injured: 'limp', sneaky: 'sneak', scared: 'shiver' };
  if (!steps.length && moods.length) {
    const id = !creature && own[moods[0]] ? own[moods[0]] : engine.resolve('idle');
    steps.push({ action: id });
    if (id !== 'idle') moods.shift();
  } else if (!creature) {
    for (const s of steps) if (s.action === 'walk') for (const m of ['zombie', 'drunk', 'sneaky', 'injured']) if (moods.includes(m)) { s.action = own[m]; moods.splice(moods.indexOf(m), 1); break; }
    // Desk work happens on a chair.
    steps.forEach((s, i) => { if (['type', 'write', 'drums'].includes(s.action)) { const { layers = [], ...top } = s; steps[i] = { action: 'sit', layers: [top, ...layers], ...(top.seconds ? { seconds: top.seconds } : {}) }; } });
  }
  steps.forEach(s => { delete s.text; s.layers?.forEach(l => delete l.text); for (const x of [s, ...(s.layers || [])]) if (!x.side) delete x.side; });
  // A single number belongs to things that can be counted.
  const ok = steps.length > 0;
  const suggestions = ok ? [] : suggest(ignored, engine, lang);
  if (ok) Object.assign(request, describe(request, lang, engine.kind));
  return { ok, request: ok ? request : null, lang, title: request.title, summary: request.summary, notes, ignored: [...new Set(ignored)], corrected, suggestions };
}

function leansSpanish(source, found) {
  const shared = (a, b) => { let n = 0; while (n < a.length && a[n] === b[n]) n++; return n; };
  let score = ((source.match(SPANISH) || []).length - (source.match(ENGLISH) || []).length) * 3;
  for (const f of found) {
    const entry = f.type === 'action' && !f.pose ? VOCABULARY[f.value].slice(1, 3) : f.type === 'mood' ? [STYLES[f.value].en, STYLES[f.value].es] : null;
    if (entry) score += shared(f.text, plain(entry[1])) - shared(f.text, plain(entry[0]));
  }
  return score > 0;
}

const PART_LABEL = { arm: ['arm', 'brazo'], hand: ['hand', 'mano'], leg: ['leg', 'pierna'], knee: ['knee', 'rodilla'], foot: ['foot', 'pie'], head: ['head', 'cabeza'], neck: ['neck', 'cuello'], shoulder: ['shoulders', 'hombros'], hips: ['hips', 'cadera'], tail: ['tail', 'cola'], wings: ['wings', 'alas'], ears: ['ears', 'orejas'], torso: ['body', 'cuerpo'] };
const VERB_LABEL = { raise: ['Raise', 'Levantar'], lower: ['Lower', 'Bajar'], extend: ['Extend', 'Extender'], open: ['Open', 'Abrir'], close: ['Close', 'Cerrar'], bend: ['Bend', 'Doblar'], turn: ['Turn', 'Girar'], tilt: ['Tilt', 'Inclinar'], move: ['Move', 'Mover'] };

const WHERE = { up: ['up', 'arriba'], down: ['down', 'abajo'], front: ['forward', 'adelante'], back: ['back', 'atrás'], behind: ['behind', 'hacia atrás'], side: ['to the side', 'a un lado'] };
const partName = ({ part, both }, k) => { const n = PART_LABEL[part][k]; return !both || n.endsWith('s') ? n : n === 'foot' ? 'feet' : `${n}s`; };

/** Human-readable summary and clip name for a request. */
export function describe(request, lang = 'en', plan = 'humanoid') {
  const say = (step, k) => {
    const name = step.pose ? `${VERB_LABEL[step.pose.verb][k]} ${partName(step.pose, k)}` : actionName(step.action, k, plan);
    const extra = [];
    const towards = step.pose?.to && !(step.pose.to === 'side' && step.side) ? WHERE[step.pose.to]?.[k] : null;
    if (towards) extra.push(towards);
    if (step.side === 'left') extra.push(k ? 'izquierda' : 'left');
    if (step.dir === 180) extra.push(k ? 'hacia atrás' : 'backwards'); else if (step.dir === 90) extra.push(k ? 'hacia la izquierda' : 'to the left'); else if (step.dir === -90) extra.push(k ? 'hacia la derecha' : 'to the right');
    if (step.count > 1) extra.push(`×${step.count}`);
    if (step.seconds) extra.push(`${step.seconds} s`);
    if (step.tempo > 1) extra.push(k ? 'rápido' : 'fast'); else if (step.tempo < 1) extra.push(k ? 'lento' : 'slow');
    return name + (extra.length ? ` (${extra.join(', ')})` : '') + (step.layers || []).map(l => ` + ${say(l, k)}`).join('');
  };
  const mood = k => (request.moods || []).map(m => STYLES[m]?.[k ? 'es' : 'en']).filter(Boolean);
  const text = k => request.steps.map(s => say(s, k)).join(' → ') + (mood(k).length ? ` · ${mood(k).join(', ')}` : '');
  const title = [...request.steps.flatMap(s => [s, ...(s.layers || [])]).map(s => (s.pose ? `${VERB_LABEL[s.pose.verb][0]} ${partName(s.pose, 0)}` : actionName(s.action, 0, plan))), ...mood(0)].slice(0, 5).join(' ');
  return { summary: text(lang === 'es' ? 1 : 0), title };
}

function suggest(tokens, engine, lang) {
  const ids = tokens.filter(t => t.length > 2).flatMap(t => {
    const near = closest(t, 3).filter(x => !x.mood).map(x => x.id);
    const partial = dictionary().filter(x => !x.mood && (x.word.startsWith(t.slice(0, 4)) || (t.length > 4 && x.word.includes(t.slice(0, 5))))).map(x => x.id);
    return [...near, ...partial];
  });
  const favourites = engine.kind === 'humanoid' ? ['walk', 'wave', 'dance', 'jump', 'sit'] : ['walk', 'run', 'idle', 'eat', 'roar', 'jump', 'dance'];
  return [...new Set([...ids, ...favourites])].filter(id => engine.resolve(id) === id).slice(0, 5).map(id => ({ id, label: actionName(id, lang === 'es' ? 1 : 0, engine.kind) }));
}
