/** Request → animation clip: layers, sequences, entries and exits, key reduction. */
import { qmul, qinv, qrot, sub, scale, smooth, clamp, lerp, fract, random } from './math.mjs';
import { reduceTrack } from './timeline.mjs';
import { resolveStyle } from './styles.mjs';

const BLEND = 0.28; // seconds between actions
const SETTLE = 0.6; // seconds back to standing

/**
 * request: { steps: [{ action, side, count, seconds, dir, layers: [{ action, side }] }],
 *   moods, energy, tempo, speed, seed, loop, mirror, fps, name }
 */
export function compileMotion(engine, request) {
  const { moods = [], energy = 1, tempo = 1, speed = null, seed = 0 } = request;
  const style = resolveStyle(moods, energy), rand = random(seed + 1);
  const asked = request.steps, steps = (engine.join && asked.length > 1 ? engine.join(asked, { back: request.loop === true }) : asked).map(build);
  const fps = request.fps || engine.fps?.(steps) || 30; // quick little legs need more frames

  function build(step) {
    const options = { side: step.side || 'right', style, seed, rand, speed, dir: step.dir ?? null, tempo: tempo * (step.tempo || 1), pose: step.pose || null };
    const main = engine.build(step.action, options);
    const layers = (step.layers || []).map(l => ({ ...engine.build(l.action, { ...options, pose: l.pose || null, side: l.side || 'right' }), side: l.side || 'right', part: l.part, count: l.count }));
    let { dur } = main, sample = main.sample, repeats = 1;
    if (main.loop) {
      repeats = step.count ? Math.max(1, Math.round(step.count / (main.cycles || 1))) : step.seconds ? Math.max(1, Math.round(step.seconds / dur)) : main.def.enter ? Math.max(1, Math.round(1.7 / dur)) : 1;
    } else if (step.count > 1) repeats = step.count;
    // A layered gesture sets a minimum length for the loop under it.
    if (layers.length && main.loop && !step.count && !step.seconds) repeats = Math.max(1, Math.min(4, Math.ceil(Math.max(...layers.map(l => (l.loop || l.hold ? 1.6 : l.dur))) / dur)));
    const single = main.sample;
    if (repeats > 1) { sample = u => single(u >= 1 ? 1 : fract(u * repeats)); dur *= repeats; }
    if (!main.loop && step.seconds && main.hold) dur = Math.max(dur, step.seconds);
    for (const l of layers) {
      const under = sample, part = l.part || engine.partOf(l.def, l.side);
      if (l.count) { // so many times and no more, soon after the posture is taken
        const span = Math.min(1, l.count * l.dur / dur), start = Math.min(0.35 / dur, (1 - span) / 2), edge = 0.22 / dur;
        sample = u => {
          const w = smooth((u - start + edge) / edge) * smooth((start + span + edge - u) / edge);
          if (!w) return under(u);
          const x = clamp((u - start) / span, 0, 1) * l.count;
          return engine.layer(under(u), l.sample(x >= l.count ? 1 : fract(x)), part, w, l.def);
        };
        continue;
      }
      const cycles = l.loop ? Math.max(1, Math.round(dur / l.dur)) : 1, whole = l.hold || (l.loop && (main.loop || dur > 1.2));
      const stretch = l.loop ? 1 : Math.min(1, l.dur / dur);
      sample = u => {
        const x = l.loop ? fract(u * cycles) : l.hold ? 1 : clamp((u - 0.5 * (1 - stretch)) / stretch, 0, 1);
        return engine.layer(under(u), l.sample(x), part, whole ? 1 : smooth(u / 0.18) * smooth((1 - u) / 0.18), l.def);
      };
    }
    return { ...main, dur, sample, single, layers };
  }

  let clip;
  const only = steps.length === 1 ? steps[0] : null, wantLoop = request.loop;
  if (only && (only.loop && !(only.def.enter && wantLoop !== true))) clip = { dur: only.dur, loop: true, sample: only.sample };
  else if (only && !only.loop) clip = { dur: only.dur, loop: false, sample: only.sample };
  else {
    // Start and finish in the base pose unless the last action holds its end.
    const parts = [], base = () => engine.base;
    const rest = { dur: 0.0, sample: base };
    let at = 0;
    const looped = wantLoop === true, last = steps.at(-1), stays = last.hold || engine.stays?.(last.def);
    const list = [rest, ...steps, ...(stays && !looped ? [] : [rest])];
    if (engine.carry) { // the next action starts at once and inherits the momentum
      const line = list.map((s, i) => { const part = { start: at, s, dur: s.dur || (i ? SETTLE : 0) }; at += part.dur; return part; });
      line.forEach((p, i) => {
        p.at = t => p.s.sample(p.s.dur ? clamp(t / p.s.dur, p.s.loop ? -1 : 0, 1) : 0);
        const before = line[i - 1];
        p.play = p.at;
        if (before) { const fade = engine.carry(t => before.play(before.dur + t), p.at); p.play = t => fade(p.at(t), t); }
      });
      const total = at, find = u => { const t = u * total; let i = line.length - 1; while (i > 0 && t < line[i].start) i--; return [line[i], t - line[i].start, i]; };
      clip = { dur: total, loop: looped, sample: u => { const [p, t] = find(u); return p.play(t); },
        real: u => { const [p, t, i] = find(u), was = line[i - 1], now = p.s.real ? 1 : 0; return was ? lerp(was.s.real ? 1 : 0, now, smooth(t / 0.3)) : line[1].s.real ? 1 : 0; } };
      return finishClip();
    }
    list.forEach((s, i) => { const lead = i ? BLEND : 0; parts.push({ start: at, s, lead }); at += s.dur + (i < list.length - 1 ? BLEND : 0); });
    const total = at;
    clip = { dur: total, loop: looped, sample: u => {
      const t = u * total;
      let i = parts.length - 1;
      while (i > 0 && t < parts[i].start) i--;
      const p = parts[i], inside = (t - p.start) / Math.max(p.s.dur, 1e-6), now = p.s.sample(clamp(inside, 0, 1)), next = parts[i + 1];
      const end = p.start + p.s.dur;
      return next && t > end ? engine.mix(p.s.sample(1), next.s.sample(0), smooth((t - end) / BLEND)) : now;
    } };
  }
  return finishClip();

  function finishClip() {
  const real = clip.real || (() => (only?.real ? 1 : 0));
  const sample = engine.finish(request.mirror ? u => engine.mirror(clip.sample(u)) : clip.sample, { style, dur: clip.dur, loop: clip.loop, rand, seed, real });

  const frames = Math.max(2, Math.round(clip.dur * fps)), rig = engine.rig, poses = [];
  const V = Array.from({ length: frames + 1 }, (_, f) => sample(clip.loop && f === frames ? 0 : f / frames));
  engine.settle?.(V, { dt: clip.dur / frames, loop: clip.loop, drive: V.map((_, f) => 1 - real(f / frames)), style, steady: steps.some(s => s.speed || s.def.lean), glide: steps.some(s => s.speed || s.def.glide) });
  for (const v of V) poses.push(engine.solve(v));
  engine.soften?.(poses, { dt: clip.dur / frames, loop: clip.loop, unit: rig.unit });
  const tracks = toTracks(rig, poses, clip.dur, engine.scaleTracks?.(sample, frames, clip.loop));
  const ground = steps.map(s => s.speed).find(v => v > 0) || 0;
  return { name: request.name || 'Motion', duration: clip.dur, loop: clip.loop, fps, tracks, speed: ground, frames: frames + 1,
    keys: tracks.reduce((n, t) => n + t.times.length, 0), layers: steps.flatMap(s => s.layers.map(l => l.id)) };
  }
}

// World pose → node-local tracks of every joint the engine knows about.
function toTracks(rig, poses, duration, scales = null) {
  const { basis, world, parent, local } = rig, back = qinv(basis), n = poses.length, tracks = [];
  const times = Float32Array.from({ length: n }, (_, i) => i * duration / (n - 1));
  const turned = (q, i) => qmul(qmul(qmul(basis, q), back), world[i].r);
  const driven = rig.joints.filter(j => poses.some(p => p.P[j]));
  for (const j of driven) {
    const values = new Float64Array(n * 4), p = parent[j];
    let last = null;
    poses.forEach((pose, f) => {
      const w = turned(pose.D[j], j), q = p >= 0 ? qmul(qinv(turned(pose.D[p], p)), w) : w;
      const s = last && last[0] * q[0] + last[1] * q[1] + last[2] * q[2] + last[3] * q[3] < 0 ? -1 : 1;
      last = q.map(x => x * s);
      values.set(last, f * 4);
    });
    tracks.push({ node: j, path: 'rotation', ...reduceTrack(times, values, 4, 4e-4) });
  }
  const { hips } = poses[0], p = parent[hips], move = new Float64Array(n * 3), wp = p >= 0 ? world[p] : { p: [0, 0, 0], r: [0, 0, 0, 1], s: 1 };
  poses.forEach((pose, f) => { move.set(scale(qrot(qinv(wp.r), sub(qrot(basis, pose.root), wp.p)), 1 / wp.s), f * 3); });
  tracks.push({ node: hips, path: 'translation', ...reduceTrack(times, move, 3, 4e-4 * rig.unit / wp.s) });
  for (const [j, list] of Object.entries(scales || {})) {
    const values = new Float64Array(n * 3);
    list.forEach((s, f) => values.set(s.map((x, k) => x * local[j].s[k]), f * 3));
    tracks.push({ node: Number(j), path: 'scale', ...reduceTrack(times, values, 3, 1e-3) });
  }
  return tracks;
}
