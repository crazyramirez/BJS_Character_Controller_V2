/**
 * How something is done. `posture` adds to every standing pose, `gait` scales
 * strides, `tempo` and `amp` change timing and size. Words are matched by the
 * prompt parser (accents removed, English and Spanish).
 */
export const STYLES = {
  happy: { en: 'Happy', es: 'Alegre', words: ['happy', 'happily', 'joyful', 'cheerful', 'feliz', 'alegre', 'content[oa]', 'alegremente'], tempo: 1.1, amp: 1.12, posture: { chest: [-6, 0, 0], head: [-5, 0, 0], sh: [1, -3] }, gait: { arm: 1.35, bob: 1.8, stride: 1.05, tempo: 1.08, sway: 1.2, elbow: 10 } },
  sad: { en: 'Sad', es: 'Triste', words: ['sad', 'sadly', 'depressed', 'triste', 'tristemente', 'deprimid[oa]', 'melancolic[oa]'], tempo: 0.74, amp: 0.8, posture: { hip: [0, -0.03, 0], spine: [13, 0, 0], chest: [5, 0, 0], head: [20, 0, 0], sh: [-4, 12] }, gait: { arm: 0.4, bob: 0.6, stride: 0.72, tempo: 0.78, sway: 1.1, lift: 0.7 } },
  angry: { en: 'Angry', es: 'Enfadado', words: ['angry', 'angrily', 'furious', 'mad', 'enfadad[oa]', 'enojad[oa]', 'furios[oa]', 'cabread[oa]', 'rabia'], tempo: 1.18, amp: 1.2, posture: { hip: [0, -0.02, 0], spine: [9, 0, 0], head: [5, 0, 0], sh: [7, 5] }, gait: { arm: 1.35, stride: 1.12, tempo: 1.12, bob: 1.3, sway: 0.7, elbow: 26, armAbd: 5 }, grip: 'fist' },
  tired: { en: 'Tired', es: 'Cansado', words: ['tired', 'exhausted', 'weary', 'fatigued', 'cansad[oa]', 'agotad[oa]', 'exhaust[oa]', 'fatigad[oa]'], tempo: 0.68, amp: 0.82, posture: { hip: [0, -0.05, 0], spine: [16, 0, 0], head: [13, 0, 0], sh: [-5, 9] }, gait: { arm: 0.6, stride: 0.7, tempo: 0.74, bob: 1.1, sway: 1.7, lift: 0.5, roll: 1.4 } },
  scared: { en: 'Scared', es: 'Asustado', words: ['scared', 'afraid', 'frightened', 'nervous', 'nervously', 'asustad[oa]', 'con miedo', 'miedos[oa]', 'nervios[oa]', 'temeros[oa]'], tempo: 1.2, amp: 0.85, posture: { hip: [0, -0.09, -0.02], spine: [13, 0, 0], head: [-10, 0, 0], sh: [12, 10] }, gait: { arm: 0.45, stride: 0.6, tempo: 1.25, elbow: 52, sway: 0.7 }, tremor: 0.9 },
  proud: { en: 'Confident', es: 'Orgulloso', words: ['proud', 'proudly', 'confident', 'confidently', 'heroic', 'hero', 'orgullos[oa]', 'segur[oa] de si', 'confiad[oa]', 'heroic[oa]', 'heroe', 'chul[oa]', 'arrogante'], tempo: 0.94, amp: 1.12, posture: { chest: [-11, 0, 0], head: [-4, 0, 0], sh: [2, -7] }, gait: { arm: 1.15, stride: 1.08, sway: 1.3, armAbd: 7, width: 0.02 } },
  drunk: { en: 'Drunk', es: 'Borracho', words: ['drunk', 'drunken', 'dizzy', 'borrach[oa]', 'ebri[oa]', 'maread[oa]'], tempo: 0.8, amp: 1.1, posture: { hip: [0, -0.03, 0], spine: [4, 0, 0], head: [8, 0, 0] }, gait: { arm: 1.2, stride: 0.8, tempo: 0.8, sway: 3.2, roll: 2.4, width: 0.05, armAbd: 14 }, sway: 1 },
  old: { en: 'Old', es: 'Anciano', words: ['old', 'elderly', 'grandpa', 'grandma', 'ancian[oa]', 'viej[oa]', 'abuel[oa]', 'mayor'], tempo: 0.68, amp: 0.7, posture: { hip: [0, -0.1, -0.03], hipR: [6, 0, 0], spine: [24, 0, 0], head: [-14, 0, 0], sh: [2, 12] }, gait: { arm: 0.4, stride: 0.52, tempo: 0.85, lift: 0.6, elbow: 28, sway: 1.4 }, tremor: 0.35 },
  child: { en: 'Childlike', es: 'Infantil', words: ['child', 'childlike', 'kid', 'playful', 'playfully', 'nin[oa]', 'infantil', 'jugueton', 'juguetona'], tempo: 1.22, amp: 1.2, posture: { head: [-4, 0, 0], chest: [-4, 0, 0] }, gait: { arm: 1.6, bob: 2.4, tempo: 1.2, stride: 0.86, lift: 1.5, armAbd: 8 } },
  robot: { en: 'Robot', es: 'Robot', words: ['robot', 'robotic', 'mechanical', 'robotic[oa]', 'mecanic[oa]', 'androide'], tempo: 0.9, amp: 1, posture: { chest: [-3, 0, 0] }, gait: { arm: 1, bob: 0.2, sway: 0.4, roll: 0.1, elbow: 45 }, steps: 7, grip: 'flat', still: true },
  zombie: { en: 'Zombie', es: 'Zombi', words: ['zombie', 'undead', 'zombi', 'muert[oa] viviente'], tempo: 0.6, amp: 0.9, posture: { spine: [12, 0, 7], head: [14, 0, 15], sh: [3, 6] }, gait: { arm: 0.2, stride: 0.6, tempo: 0.68, sway: 2.4, roll: 2, lift: 0.4 }, sway: 0.4 },
  elegant: { en: 'Elegant', es: 'Elegante', words: ['elegant', 'elegantly', 'graceful', 'gracefully', 'feminine', 'delicate', 'elegante', 'elegantemente', 'femenin[oa]', 'delicad[oa]', 'suavemente'], tempo: 0.92, amp: 0.95, posture: { chest: [-7, 0, 0], head: [-3, 0, 3], sh: [-3, -4] }, gait: { arm: 0.85, sway: 1.9, roll: 2, width: -0.07, armAbd: 5 } },
  heavy: { en: 'Heavy', es: 'Pesado', words: ['heavy', 'heavily', 'giant', 'troll', 'ogre', 'brute', 'pesad[oa]', 'gigante', 'ogro', 'brut[oa]', 'monstruo', 'monster'], tempo: 0.7, amp: 1.1, posture: { hip: [0, -0.07, 0], spine: [11, 0, 0], head: [-6, 0, 0], sh: [4, 8] }, gait: { tempo: 0.72, bob: 1.8, sway: 2.4, roll: 1.8, width: 0.08, armAbd: 16, arm: 0.9 } },
  sneaky: { en: 'Sneaky', es: 'Sigiloso', words: ['sneaky', 'stealthy', 'stealthily', 'quietly', 'cautious', 'cautiously', 'sigilos[oa]', 'sigilosamente', 'con cuidado', 'cautelos[oa]', 'en silencio'], tempo: 0.72, amp: 0.85, posture: { hip: [0, -0.16, 0], spine: [17, 0, 0], head: [-15, 0, 0], sh: [5, 6] }, gait: { arm: 0.5, stride: 0.75, tempo: 0.68, lift: 1.7, bob: 0.6, elbow: 46 } },
  cold: { en: 'Cold', es: 'Con frío', words: ['cold', 'freezing', 'shivering', 'con frio', 'helad[oa]', 'congelad[oa]', 'tiritando', 'temblando'], tempo: 1.05, amp: 0.7, posture: { hip: [0, -0.04, 0], spine: [13, 0, 0], head: [9, 0, 0], sh: [12, 14] }, gait: { arm: 0.25, stride: 0.7, tempo: 1.15, elbow: 60 }, tremor: 1.2 },
  injured: { en: 'Injured', es: 'Herido', words: ['injured', 'wounded', 'hurt', 'herid[oa]', 'lesionad[oa]', 'dolorid[oa]', 'con dolor'], tempo: 0.72, amp: 0.8, posture: { hip: [0.01, -0.06, 0], spine: [15, 0, -5], head: [9, 0, 5] }, gait: { arm: 0.4, stride: 0.68, tempo: 0.78, sway: 1.8, roll: 2 }, limp: 0.8 },
};

/** Merge several styles (moods stack) with an overall energy 0…2. */
export function resolveStyle(names = [], energy = 1) {
  const out = { tempo: 1, amp: 1, posture: {}, gait: {}, tremor: 0, sway: 0, limp: 0, steps: 0, grip: null, still: false, names };
  for (const name of names) {
    const s = STYLES[name];
    if (!s) continue;
    out.tempo *= s.tempo; out.amp *= s.amp;
    for (const [k, v] of Object.entries(s.posture)) out.posture[k] = v.map((x, i) => x + (out.posture[k]?.[i] || 0));
    for (const [k, v] of Object.entries(s.gait)) out.gait[k] = ['elbow', 'armAbd', 'width'].includes(k) ? (out.gait[k] || 0) + v : (out.gait[k] ?? 1) * v;
    out.tremor = Math.max(out.tremor, s.tremor || 0); out.sway = Math.max(out.sway, s.sway || 0); out.limp = Math.max(out.limp, s.limp || 0); out.steps = Math.max(out.steps, s.steps || 0);
    out.grip = s.grip || out.grip; out.still = out.still || !!s.still;
  }
  // Energy: calm and small … big and springy.
  const e = energy - 1;
  out.amp *= 1 + 0.35 * e;
  out.tempo *= 1 + 0.14 * e;
  for (const k of ['arm', 'bob', 'lift']) out.gait[k] = (out.gait[k] ?? 1) * (1 + 0.45 * e);
  out.gait.stride = (out.gait.stride ?? 1) * (1 + 0.16 * e);
  return out;
}
