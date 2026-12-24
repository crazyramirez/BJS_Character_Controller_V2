/**
 * Animator-made clips → anatomical pose tracks any body can play.
 *
 *   node scripts/capture-motion.mjs [character.glb] → js/core/motion/captured-data.mjs
 *
 * The source is the bundled Universal Animation Library (Quaternius, CC0) on
 * the sample character. Every frame is read back into the pose vocabulary of
 * human.mjs, planted feet are made to travel at one exact speed, loops are
 * closed, and the result is packed as 16-bit integers.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIO } from '../test/helpers.mjs';
import { canonicalBoneRole } from '../js/core/merge_api.mjs';
import { readRig } from '../js/core/motion/rig.mjs';
import { readAccessor } from '../js/core/motion/glb.mjs';
import { humanSolver, AT, POSE_SIZE, lowest } from '../js/core/motion/human.mjs';
import { add, sub, scale, dot, len, dist, norm, qmul, qinv, qnorm, qrot, rx, ry, rz, euler, between, slerp, frame, clamp, smooth, DEG } from '../js/core/motion/math.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FPS = 30, deg = r => r / DEG;

// clip → how it is stored. `gait`: feet are planted at a constant speed.
export const CLIPS = {
  Idle_Loop: { loop: true }, Idle_Talking_Loop: { loop: true }, Idle_Torch_Loop: { loop: true },
  Walk_Loop: { loop: true, gait: true }, Walk_Formal_Loop: { loop: true, gait: true }, Jog_Fwd_Loop: { loop: true, gait: true }, Sprint_Loop: { loop: true, gait: true },
  Crouch_Idle_Loop: { loop: true }, Crouch_Fwd_Loop: { loop: true, gait: true }, Push_Loop: { loop: true, gait: true },
  Jump_Start: {}, Jump_Loop: { loop: true }, Jump_Land: {}, Roll: { free: 'both' }, Death01: { free: 'start' }, Hit_Chest: {}, Hit_Head: {},
  Punch_Jab: {}, Punch_Cross: {}, Sword_Attack: {}, Sword_Idle: { loop: true }, Interact: {}, PickUp_Table: {}, Fixing_Kneeling: { loop: true, free: 'none' },
  Pistol_Idle_Loop: { loop: true }, Pistol_Reload: {}, Pistol_Shoot: {},
  Sitting_Enter: {}, Sitting_Exit: {}, Sitting_Idle_Loop: { loop: true }, Sitting_Talking_Loop: { loop: true }, Driving_Loop: { loop: true },
  Spell_Simple_Enter: {}, Spell_Simple_Idle_Loop: { loop: true }, Spell_Simple_Shoot: {}, Spell_Simple_Exit: {},
  Dance_Loop: { loop: true }, Swim_Fwd_Loop: { loop: true, free: 'none' }, Swim_Idle_Loop: { loop: true, free: 'none' },
};

async function undraco(file) {
  const io = await createIO(), doc = await io.readBinary(new Uint8Array(fs.readFileSync(file)));
  for (const e of doc.getRoot().listExtensionsUsed()) if (/draco|meshopt|quantiz/i.test(e.extensionName)) e.dispose();
  return Buffer.from(await io.writeBinary(doc));
}

// pitch, yaw, roll of R = ry(yaw)·rx(pitch)·rz(-roll), near the previous frame.
// The left axis tells the heading even when pitch passes through ±90°.
function angles(q, last = [0, 0, 0]) {
  const z = qrot(q, [0, 0, 1]), x = qrot(q, [1, 0, 0]);
  const heading = Math.atan2(-x[2], x[0]);
  let exact = Math.atan2(z[0], z[2]);
  if (Math.cos(exact - heading) < 0) exact += Math.PI;
  const yaw = heading + Math.atan2(Math.sin(exact - heading), Math.cos(exact - heading)) * (1 - smooth((Math.abs(z[1]) - 0.8) / 0.17));
  const f = qrot(ry(-deg(yaw)), z), pitch = Math.atan2(-f[1], f[2]);
  const side = qrot(rx(-deg(pitch)), qrot(ry(-deg(yaw)), x)), roll = Math.atan2(-side[1], side[0]);
  return [pitch, yaw, roll].map((v, i) => deg(v) + 360 * Math.round((last[i] - deg(v)) / 360));
}
// flex, abduct, rotate of rx(-flex)·rz(s·abduct)·ry(s·rotate).
function legAngles(q, s) {
  const d = qrot(q, [0, -1, 0]), abduct = Math.asin(clamp(s * d[0], -1, 1)), flex = Math.atan2(d[2], -d[1]);
  const rest = qmul(qinv(qmul(rx(-deg(flex)), rz(s * deg(abduct)))), q);
  return [deg(flex), deg(abduct), s * deg(2 * Math.atan2(rest[1], rest[3]))];
}

export async function capture(file) {
  const rig = readRig(await undraco(file), { roleOf: canonicalBoneRole }), solver = humanSolver(rig);
  const { human, rest, world, local, order, parent, basis } = rig, back = qinv(basis), L = rig.unit, { armRest, legRest, fingerAxes } = solver.parts;
  const { hips, spine, neck, head, arms, legs } = human, ground = rig.ground, sideOf = i => (i ? -1 : 1);

  function sampler(animation) {
    const tracks = animation.channels.map(c => { const s = animation.samplers[c.sampler]; return { node: c.target.node, path: c.target.path, times: readAccessor(rig.glb, s.input), values: readAccessor(rig.glb, s.output) }; });
    const end = Math.max(...tracks.map(t => t.times.at(-1)));
    return { end, at: t => {
      const now = new Map();
      for (const k of tracks) {
        let i = 0;
        while (i < k.times.length - 1 && k.times[i + 1] <= t) i++;
        const j = Math.min(i + 1, k.times.length - 1), f = j > i ? clamp((t - k.times[i]) / (k.times[j] - k.times[i]), 0, 1) : 0, w = k.path === 'rotation' ? 4 : 3;
        const a = Array.from(k.values.subarray(i * w, i * w + w)), b = Array.from(k.values.subarray(j * w, j * w + w));
        if (!now.has(k.node)) now.set(k.node, {});
        now.get(k.node)[k.path] = w === 4 ? slerp(a, b, f) : a.map((v, n) => v + (b[n] - v) * f);
      }
      const W = [];
      for (const i of order) {
        const l = local[i], m = now.get(i) || {}, p = parent[i] >= 0 ? W[parent[i]] : { p: [0, 0, 0], r: [0, 0, 0, 1], s: 1 };
        W[i] = { p: add(p.p, qrot(p.r, scale(m.translation || l.t, p.s))), r: qnorm(qmul(p.r, m.rotation || l.r)), s: p.s * Math.cbrt(Math.abs(l.s[0] * l.s[1] * l.s[2]) || 1) };
      }
      // World rotation relative to the bind pose, in the canonical frame.
      return { D: W.map((w, i) => qnorm(qmul(qmul(back, qmul(w.r, qinv(world[i].r))), basis))), P: W.map(w => qrot(back, w.p)) };
    } };
  }

  /** Pose of the source character → pose vector. */
  function read({ D, P }, last) {
    const v = new Float64Array(POSE_SIZE), put = (name, values) => values.forEach((x, k) => { v[AT[name][0] + k] = x; }), was = name => (last ? Array.from(last.subarray(AT[name][0], AT[name][0] + AT[name][1])) : undefined);
    put('hip', scale(sub(P[hips], rest[hips]), 1 / L));
    put('hipR', angles(D[hips], was('hipR')));
    // Spine: its lower part bends evenly, the chest takes what is left.
    const n = spine.length, list = spine.filter(j => j !== hips), lower = list.length > 1 ? list.at(-2) : list.at(-1), share = list.length > 1 ? n / (n - 1) : 1;
    const low = angles(qmul(qinv(D[hips]), D[lower])).map(a => a * share);
    put('spine', low);
    let q = D[hips];
    for (let k = 0; k < n; k++) q = qmul(q, euler(low[0] / n, low[1] / n, low[2] / n));
    put('chest', angles(qmul(qinv(q), D[solver.parts.chestJoint])));
    const chest = D[solver.parts.chestJoint], want = qmul(qinv(chest), D[head]);
    let h = angles(want);
    for (let k = 0; k < 6; k++) {
      let r = [0, 0, 0, 1];
      for (const _ of neck) r = qmul(r, euler(0.4 * h[0] / neck.length, 0.4 * h[1] / neck.length, 0.4 * h[2] / neck.length));
      r = qmul(r, euler(0.6 * h[0], 0.6 * h[1], 0.6 * h[2]));
      const e = angles(qmul(qinv(r), want));
      h = h.map((x, i) => x + e[i]);
    }
    put('head', h);
    arms.forEach((a, i) => {
      const s = sideOf(i), X = i ? 'R' : 'L', from = qinv(chest);
      const U = qmul(qmul(from, D[a.upper]), armRest[i].upper), F = qmul(qmul(from, D[a.fore]), armRest[i].fore), H = qmul(qmul(from, D[a.hand]), armRest[i].hand);
      const raise = deg(Math.acos(clamp(-qrot(U, [0, -1, 0])[1], -1, 1)));
      const c = qrot(qmul(from, D[a.shoulder]), [1, 0, 0]); // rz(s·lift)·ry(-s·forward)
      put(`sh${X}`, [s * deg(Math.atan2(c[1], c[0])) - 0.26 * Math.max(0, raise - 55), s * deg(Math.asin(clamp(c[2], -1, 1)))]);
      const near = (q, o) => { const w = last && last.subarray(AT[`arm${X}`][0] + o, AT[`arm${X}`][0] + o + 4); return w && w[0] * q[0] + w[1] * q[1] + w[2] * q[2] + w[3] * q[3] < 0 ? q.map(x => -x) : q; };
      put(`arm${X}`, [...near(U, 0), ...near(F, 4), ...near(H, 8)]);
      put(`grip${X}`, ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'].map((name, f) => {
        let bent = 0, full = 0;
        (a.fingers[name] || []).forEach((j, k) => {
          const base = k ? a.fingers[name][k - 1] : a.hand, r = qmul(qinv(D[base]), D[j]), axis = fingerAxes[i][name][k];
          bent += deg(2 * Math.atan2(dot([r[0], r[1], r[2]], axis), r[3])); full += (f ? [68, 92, 60] : [28, 38, 48])[k];
        });
        return full ? clamp(bent / full, -0.3, 1.2) : 0.3;
      }));
    });
    legs.forEach((l, i) => {
      const s = sideOf(i), X = i ? 'R' : 'L', r = legRest[i], tilt = D[l.foot], [pitch, yaw, roll] = angles(tilt, was(`foot${X}`)?.slice(3));
      const pivot = pitch >= 0 ? r.ball : r.heel;
      const at = sub(sub(add(P[l.foot], qrot(tilt, pivot)), qrot(ry(yaw), pivot)), solver.stance[i]);
      put(`foot${X}`, [...scale(at, 1 / L), pitch, yaw, roll]);
      const S = P[l.upper], d = sub(P[l.foot], S), dir = norm(d), bent = sub(sub(P[l.lower], S), scale(dir, dot(sub(P[l.lower], S), dir)));
      const o = qrot(qinv(ry(yaw)), qrot(qinv(between([0, -1, 0], dir)), norm(bent, [0, 0, 1]))), sure = smooth((len(bent) / L - 0.02) / 0.05);
      const out = clamp(deg(Math.atan2(s * o[0], o[2])), -75, 75), before = was(`knee${X}`)?.[0] ?? 5;
      put(`knee${X}`, [before + (out - before) * (last ? sure : 1)]);
      // The knee is a hinge: the bent shin tells which way the thigh is turned.
      const inHips = q => qrot(qinv(D[hips]), q), t = norm(inHips(sub(P[l.lower], S))), shin = norm(inHips(sub(P[l.foot], P[l.lower])));
      const loose = qmul(qmul(qinv(D[hips]), D[l.upper]), qinv(r.thigh)), side = sub(scale(t, dot(shin, t)), shin), bendAt = deg(Math.acos(clamp(dot(t, shin), -1, 1)));
      const hinge = frame(t, norm(side, qrot(loose, [0, 0, 1]))), [flex, abduct, turn] = legAngles(hinge, s);
      put(`leg${X}`, [flex, abduct, turn, bendAt, 0]);
      (v.knees ||= []).push({ X, s, own: legAngles(loose, s)[2], turn, sure: smooth((bendAt - 6) / 14), foot: qmul(qinv(D[hips]), D[l.foot]) });
    });
    const upright = qrot(D[hips], [0, 1, 0])[1], lying = 1 - smooth((upright - 0.35) / 0.35);
    put('air', [lying]); put('floor', [lying]);
    put('lift', [Math.max(0, (lowest(rig, { D, P }) - ground) / L)]);
    return v;
  }

  // A straight knee does not tell how its thigh is turned: it keeps the turn
  // it had when it was last, or will next be, bent.
  function hinges(frames) {
    const near = x => x - 360 * Math.round(x / 360);
    for (const i of [0, 1]) {
      const knees = frames.map(v => v.knees[i]), off = knees.map(k => near(k.turn - k.own));
      let last = knees[0].own;
      knees.forEach((k, f) => {
        let sum = 0, w = 1e-4;
        for (let d = -12; d <= 12; d++) { const n = knees[f + d]; if (n) { const g = n.sure * Math.exp(-((d / 4) ** 2)); sum += g * near(off[f + d]); w += g; } }
        const { X, s, sure, foot } = k, o = AT[`leg${X}`][0], v = frames[f], own = k.own + sure * off[f] + (1 - sure) * sum / w, turn = last + near(own - last);
        last = turn; v[o + 2] = turn;
        const Sh = qmul(qmul(rx(-v[o]), qmul(rz(s * v[o + 1]), ry(s * turn))), rx(v[o + 3])), flexed = qmul(qinv(Sh), foot);
        v[o + 4] = near(deg(2 * Math.atan2(flexed[0], flexed[3])));
      });
    }
  }

  const clips = {};
  for (const [name, spec] of Object.entries(CLIPS)) {
    const animation = rig.glb.json.animations.find(a => a.name === name);
    if (!animation) { console.warn(`missing ${name}`); continue; }
    const s = sampler(animation), count = Math.max(2, Math.round(s.end * FPS)), frames = [];
    for (let f = 0; f <= count; f++) frames.push(read(s.at(s.end * f / count), frames.at(-1)));
    clips[name] = { dur: s.end, loop: !!spec.loop, frames, speed: 0 };
    hinges(frames);
    if (spec.loop) close(frames);
    // Off its feet: joint angles drive the legs, except where it still stands.
    if (spec.free) frames.forEach((v, f) => {
      const t = s.end * f / count, w = Math.min(spec.free === 'none' ? 1 : smooth(t / 0.15), spec.free === 'both' ? smooth((s.end - t) / 0.15) : 1);
      v[AT.air[0]] = v[AT.floor[0]] = w;
    });
    if (spec.gait && !process.env.RAW) clips[name].speed = plant(clips[name]);
    clips[name].error = check(s, clips[name]);
  }
  return { clips, rig, solver };

  // What the solver makes of the vectors against the source, in leg lengths.
  function check(s, clip) {
    let worst = 0, sum = 0, n = 0;
    clip.frames.forEach((v, f) => {
      const a = s.at(clip.dur * f / (clip.frames.length - 1)), b = solver.solve(v);
      for (const j of [hips, head, ...arms.flatMap(x => [x.upper, x.fore, x.hand]), ...legs.flatMap(x => [x.lower, x.foot])]) { const e = dist(a.P[j], b.P[j]) / L; worst = Math.max(worst, e); sum += e; n++; }
    });
    return [worst, sum / n];
  }
}

// The last frame of a loop is its first one.
function close(frames) {
  const n = frames.length - 1, gap = frames[n].map((x, i) => frames[0][i] - x), spread = Math.min(6, Math.floor(n / 3));
  for (let k = 0; k < spread; k++) { const w = 1 - smooth(k / spread); for (let i = 0; i < gap.length; i++) if (Math.abs(gap[i]) < 40) frames[n - k][i] += gap[i] * w; }
  frames[n].set(frames[0]);
}

/** Planted feet move backwards at one speed; what is left is blended away. */
function plant(clip) {
  const n = clip.frames.length - 1, dt = clip.dur / n, feet = ['footL', 'footR'].map(name => ({ z: AT[name][0] + 2, y: AT[name][0] + 1 }));
  const at = (f, i) => clip.frames[((f % n) + n) % n][i];
  const stance = feet.map(({ z, y }) => {
    const low = Math.min(...clip.frames.map(v => v[y]));
    return Array.from({ length: n }, (_, f) => at(f, y) - low < 0.035 && at(f + 1, z) < at(f - 1, z));
  });
  // The ground speed is that of the lowest third of the contact.
  const all = feet.flatMap(({ z, y }, k) => stance[k].flatMap((on, f) => (on && (stance[k][(f + 1) % n] && stance[k][(f - 1 + n) % n]) ? [[at(f, y), (at(f - 1, z) - at(f + 1, z)) / (2 * dt)]] : [])).sort((a, b) => a[0] - b[0]).slice(0, Math.max(3, Math.round(0.33 * n * clip.dur / 1.2)))).map(p => p[1]).sort((a, b) => a - b);
  const speed = all[Math.floor(all.length / 2)];
  // Touching down and pushing off are not contact at full speed yet.
  feet.forEach(({ z }, k) => { stance[k] = stance[k].map((on, f) => on && Math.abs((at(f - 1, z) - at(f + 1, z)) / (2 * dt) - speed) < 0.4 * speed); });
  clip.contact = stance.map(s => s.filter(Boolean).length / n);
  feet.forEach(({ z, y }, k) => {
    const fix = new Float64Array(n), low = Math.min(...clip.frames.map(v => v[y]));
    for (let f = 0; f < n; f++) {
      if (!stance[k][f] || stance[k][(f - 1 + n) % n]) continue;
      const run = []; for (let j = f; stance[k][j % n] && run.length < n; j++) run.push(j);
      const mean = run.reduce((s, j) => s + at(j, z) + speed * dt * (j - f), 0) / run.length; // z of the first frame
      for (const j of run) fix[j % n] = mean - speed * dt * (j - f) - at(j, z);
    }
    // Bridge the swing between two corrected stances.
    for (let f = 0; f < n; f++) {
      if (stance[k][f]) continue;
      let a = 1, b = 1; while (!stance[k][(f - a + n * 4) % n] && a < n) a++; while (!stance[k][(f + b) % n] && b < n) b++;
      const w = smooth(a / (a + b)); fix[f] = fix[(f - a + n * 4) % n] * (1 - w) + fix[(f + b) % n] * w;
    }
    for (let f = 0; f <= n; f++) { clip.frames[f][z] += fix[f % n]; clip.frames[f][y] -= low; }
  });
  return speed;
}

/** Vectors → { dur, loop, speed, n, slots, scale } + one Int16 stream. */
function pack(clips) {
  const words = [], index = {};
  for (const [name, c] of Object.entries(clips)) {
    const n = c.frames.length, slots = [], fixed = [];
    for (let i = 0; i < POSE_SIZE; i++) {
      const list = c.frames.map(v => v[i]), min = Math.min(...list), max = Math.max(...list), quat = false;
      const small = i < AT.hip[0] + 3 || (i >= AT.armL[0] && i < AT.gripR[0] + 5) || Object.entries(AT).some(([k, [o, m]]) => /^foot/.test(k) && i >= o && i < o + 3) || i >= AT.air[0] ? 0.0015 : 0.15;
      if (max - min < small && !quat) fixed.push([i, +((min + max) / 2).toFixed(4)]);
      else { const step = (max - min) / 65000; slots.push([i, +min.toFixed(5), +step.toPrecision(7)]); let last = 0; for (const x of list) { const w = Math.round((x - min) / step) - 32500; words.push(w - last); last = w; } }
    }
    index[name] = { dur: +c.dur.toFixed(4), loop: c.loop, speed: +c.speed.toFixed(4), n, slots, fixed };
  }
  // Second-order smooth data: differences fit one or two bytes.
  const bytes = [];
  for (const w of words) { const z = ((w << 1) ^ (w >> 31)) >>> 0; let x = z; while (x > 127) { bytes.push((x & 127) | 128); x >>>= 7; } bytes.push(x); }
  return { index, data: Buffer.from(bytes) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { clips } = await capture(process.argv[2] || path.join(root, 'assets/character_animated.glb'));
  for (const [name, c] of Object.entries(clips)) console.log(name.padEnd(24), `${c.dur.toFixed(2)}s speed ${c.speed.toFixed(2)} worst ${c.error[0].toFixed(3)} mean ${c.error[1].toFixed(4)}`, c.contact ? `contact ${c.contact.map(x => x.toFixed(2))}` : '');
  const { index, data } = pack(clips);
  const out = path.join(root, 'js/core/motion/captured-data.mjs');
  fs.writeFileSync(out, `// Generated by scripts/capture-motion.mjs — do not edit.\n// Motion: Universal Animation Library by Quaternius (CC0).\nexport const INDEX = ${JSON.stringify(index)};\nexport const DATA = '${data.toString('base64')}';\n`);
  console.log('bytes', data.length, 'file', fs.statSync(out).size);
}
