/**
 * server.mjs — BJS Character Controller Builder Dev Server
 * 
 * Express server that:
 *  - Serves static files (builder.html, assets, js, css)
 *  - POST /api/merge   → merges two GLB files using merge_api.mjs
 *  - POST /api/analyze → analyzes a GLB and returns skeleton + animation metadata
 *  - GET  /api/health  → liveness check
 */

import express from 'express';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import path from 'path';

// multer is CommonJS — use createRequire to load it in ESM context
const require = createRequire(import.meta.url);
const multer = require('multer');

import { runProcessingJob } from './js/core/processing_jobs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.BCC_HOST || '127.0.0.1';
const MAX_UPLOAD_MB = Math.max(1, Math.min(256, Number(process.env.BCC_MAX_UPLOAD_MB) || 96));
const MAX_CONCURRENT_JOBS = Math.max(1, Math.min(8, Number(process.env.BCC_MAX_JOBS) || 2));
// Dense AI-generated meshes (1M+ vertices) need more than two minutes for the
// full rig + deformation check, so heavy jobs share one configurable budget.
const JOB_TIMEOUT_MS = Math.max(30, Math.min(1800, Number(process.env.BCC_JOB_TIMEOUT_S) || 300)) * 1000;
const APP_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
let activeJobs = 0;

// ── Job progress: the Builder tags heavy requests with X-Job-Id and polls
// GET /api/progress/:id while the worker reports its stages.
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const jobProgress = new Map();

function trackJob(req, kind) {
  const id = req.get('x-job-id');
  if (!id || !JOB_ID_PATTERN.test(id)) return { onProgress: null, done() {} };
  const startedAt = Date.now();
  const entry = { kind, stage: 'queued', fraction: 0, startedAt, updatedAt: startedAt, done: false };
  jobProgress.set(id, entry);
  // Bounded: a client that never polls cannot grow the map without limit.
  if (jobProgress.size > 64) jobProgress.delete(jobProgress.keys().next().value);
  return {
    onProgress({ stage, fraction }) {
      entry.stage = String(stage || entry.stage).slice(0, 40);
      entry.fraction = Math.max(0, Math.min(1, Number(fraction) || 0));
      entry.updatedAt = Date.now();
    },
    done() {
      entry.done = true;
      entry.fraction = 1;
      entry.updatedAt = Date.now();
      setTimeout(() => { if (jobProgress.get(id) === entry) jobProgress.delete(id); }, 30_000).unref?.();
    },
  };
}

// ── Multer: in-memory storage ────────────────────────────────────────────────
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 2, fields: 8, fieldSize: 1024 * 1024 },
});

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  req.setTimeout(JOB_TIMEOUT_MS + 10_000);
  res.setTimeout(JOB_TIMEOUT_MS + 10_000);
  next();
});

// Reject browser requests originating outside this loopback app. CLI requests
// without Origin remain supported for automation and tests.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET') return next();
  const origin = req.get('origin');
  if (!origin) return next();
  try {
    const url = new URL(origin);
    const requestPort = String(req.socket.localPort || PORT);
    if ((url.hostname === '127.0.0.1' || url.hostname === 'localhost') && url.port === requestPort) return next();
  } catch (_) { /* handled below */ }
  return res.status(403).json({ error: 'Cross-origin API requests are not allowed.' });
});

const heavyJob = (req, res, next) => {
  if (activeJobs >= MAX_CONCURRENT_JOBS) {
    res.setHeader('Retry-After', '2');
    return res.status(429).json({ error: 'The processing queue is full. Please retry shortly.' });
  }
  activeJobs++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeJobs = Math.max(0, activeJobs - 1);
  };
  res.once('finish', release);
  res.once('close', release);
  next();
};

function assertGLB(file, label = 'file') {
  const b = file?.buffer;
  if (!b || b.length < 12 || b.toString('ascii', 0, 4) !== 'glTF' || b.readUInt32LE(4) !== 2) {
    throw Object.assign(new Error(`${label} is not a valid binary glTF 2.0 file.`), { statusCode: 400 });
  }
  const declaredLength = b.readUInt32LE(8);
  if (declaredLength !== b.length) {
    throw Object.assign(new Error(`${label} has an invalid GLB length header.`), { statusCode: 400 });
  }
}

function assertFBX(file) {
  const b = file?.buffer;
  const binary = b?.subarray(0, 23).toString('ascii').startsWith('Kaydara FBX Binary');
  const ascii = b?.subarray(0, 256).toString('utf8').includes('FBXHeaderExtension');
  if (!binary && !ascii) throw Object.assign(new Error('The uploaded file is not a recognizable FBX file.'), { statusCode: 400 });
}

function parseOptions(raw) {
  if (!raw) return {};
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Options must be a JSON object.');
  const visit = (item, depth = 0) => {
    if (depth > 5) throw new Error('Options are nested too deeply.');
    if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('Options contain a non-finite number.');
    if (typeof item === 'string' && item.length > 512) throw new Error('Options contain an oversized string.');
    if (Array.isArray(item)) {
      if (item.length > 256) throw new Error('Options contain an oversized array.');
      item.forEach(child => visit(child, depth + 1));
    } else if (item && typeof item === 'object') {
      const keys = Object.keys(item);
      if (keys.length > 256 || keys.some(key => ['__proto__', 'prototype', 'constructor'].includes(key))) {
        throw new Error('Options contain unsupported keys.');
      }
      keys.forEach(key => visit(item[key], depth + 1));
    }
  };
  visit(value);
  return value;
}

// HTTP response headers are byte-oriented and reject arbitrary Unicode. Keep
// the auto-rig report compact, explicitly whitelist its public fields, and
// encode the UTF-8 JSON as base64url before exposing it to the Builder.
export function encodeAutoRigReport(report) {
  if (!report || (!Number.isFinite(report.score) && report.mode !== 'adjust')) return null;
  const meshes = Array.isArray(report.meshSelection?.meshes) ? report.meshSelection.meshes : [];
  const compact = {
    mode: report.mode,
    adjustedJoints: report.adjustedJoints,
    score: report.score,
    scoreScope: typeof report.scoreScope === 'string' ? report.scoreScope.slice(0, 180) : undefined,
    restValidation: report.restValidation ? {
      passed: report.restValidation.passed === true,
      vertices: report.restValidation.vertices,
      maxPositionError: report.restValidation.maxPositionError,
      maxWeightError: report.restValidation.maxWeightError,
      tolerance: report.restValidation.tolerance,
    } : undefined,
    diagnostics: report.diagnostics ? {
      status: report.diagnostics.status,
      issues: (report.diagnostics.issues || []).slice(0, 6).map(issue => String(issue).slice(0, 280)),
    } : undefined,
    fingerSkinning: report.fingerSkinning ? {
      mode: report.fingerSkinning.mode,
      activeHands: ['Left', 'Right'].filter(side => report.fingerSkinning.activeHands?.includes(side)),
    } : undefined,
    vertices: report.vertices,
    crossSidePct: report.crossSidePct,
    distantInfluencePct: report.distantInfluencePct,
    geodesicWeights: report.geodesicWeights === true,
    symmetrized: report.symmetrized === true,
    twistBones: report.twistBones === true,
    boneOrientation: report.boneOrientation === 'aligned' ? 'aligned' : undefined,
    propsAttached: report.propsAttached,
    guessMethod: report.guessMethod,
    bodyPlan: typeof report.bodyPlan === 'string' ? report.bodyPlan : undefined,
    skeletonPreset: report.skeletonPreset,
    presetCompatibility: report.presetCompatibility,
    meshSelection: report.meshSelection ? {
      mode: report.meshSelection.mode,
      total: meshes.length,
      selected: meshes.filter(mesh => mesh.selected).length,
    } : undefined,
    notes: Array.isArray(report.notes)
      ? report.notes.slice(0, 8).map(note => String(note).slice(0, 512))
      : [],
    verdict: report.verdict === 'ok' || report.verdict === 'review' ? report.verdict : undefined,
    confidence: Number.isFinite(report.confidence) ? report.confidence : undefined,
    reviewJoints: Array.isArray(report.reviewJoints)
      ? report.reviewJoints.slice(0, 24).map(name => String(name).slice(0, 48))
      : undefined,
    reviewReasons: Array.isArray(report.reviewReasons)
      ? report.reviewReasons.slice(0, 6).map(reason => String(reason).slice(0, 240))
      : undefined,
    deformation: compactDeformation(report.deformation),
  };
  return Buffer.from(JSON.stringify(compact), 'utf8').toString('base64url');
}

// Stress-pose deformation summary: per-region scores and the worst pose only
// (the full per-pose arrays would overflow an HTTP header).
function compactDeformation(deformation) {
  if (!deformation || typeof deformation !== 'object') return undefined;
  const scalar = value => (Number.isFinite(value) ? value
    : typeof value === 'string' ? value.slice(0, 80)
      : typeof value === 'boolean' ? value : undefined);
  const flat = object => (object && typeof object === 'object'
    ? Object.fromEntries(Object.entries(object).slice(0, 12).map(([key, value]) => [key.slice(0, 40), scalar(value)])
      .filter(([, value]) => value !== undefined))
    : undefined);
  const regions = deformation.regions && typeof deformation.regions === 'object'
    ? Object.fromEntries(Object.entries(deformation.regions).slice(0, 40).map(([name, region]) => [name.slice(0, 48), {
      score: Number.isFinite(region?.score0to1) ? region.score0to1 : Number.isFinite(region?.score) ? region.score : undefined,
      issues: Array.isArray(region?.issues) ? region.issues.slice(0, 3).map(issue => String(issue).slice(0, 120)) : undefined,
    }]))
    : undefined;
  return { score: scalar(deformation.score), worst: flat(deformation.worst), regions };
}

// Retarget diagnostics from mergeGLBs (root scale, ground fixes, quaternion
// repairs, dropped duplicate tracks, hierarchy differences, morph channels).
export function encodeMergeReport(report) {
  if (!report || typeof report !== 'object') return null;
  const finite = value => (Number.isFinite(value) ? value : undefined);
  const text = (value, max = 200) => String(value).slice(0, max);
  const corrections = Array.isArray(report.groundCorrections) ? report.groundCorrections : [];
  const compact = {
    rootMotionScale: finite(report.rootMotionScale),
    groundCorrected: corrections.length,
    groundMaxShift: corrections.length ? Math.max(...corrections.map(c => finite(c.maxShift) || 0)) : 0,
    groundTop: [...corrections].sort((a, b) => (b.maxShift || 0) - (a.maxShift || 0)).slice(0, 5)
      .map(c => ({ clip: text(c.clip, 80), maxShift: finite(c.maxShift), clamped: c.clamped === true || undefined })),
    groundSkipped: Object.fromEntries(Object.entries(report.groundSkipped || {}).slice(0, 6)
      .map(([reason, count]) => [text(reason, 40), finite(count)])),
    quaternionRepairs: finite(report.quaternionRepairs),
    duplicateTracksDropped: finite(report.duplicateTracksDropped),
    hierarchyMismatches: (Array.isArray(report.hierarchyMismatches) ? report.hierarchyMismatches : [])
      .slice(0, 8).map(item => text(item)),
    morph: report.morph ? { retargeted: finite(report.morph.retargeted), dropped: finite(report.morph.dropped) } : undefined,
    notes: (Array.isArray(report.notes) ? report.notes : []).slice(0, 6).map(note => text(note, 300)),
  };
  return Buffer.from(JSON.stringify(compact), 'utf8').toString('base64url');
}

function processingSignal(req) {
  const controller = new AbortController();
  req.once('aborted', () => controller.abort());
  // Newer Node versions close the response without emitting 'aborted' when the
  // client cancels (Builder Cancel button) — stop the worker in that case too.
  req.res?.once?.('close', () => { if (!req.res.writableFinished) controller.abort(); });
  return controller.signal;
}

async function runTrackedJob(req, type, payload) {
  const tracker = trackJob(req, type);
  try {
    return await runProcessingJob(type, payload, {
      signal: processingSignal(req), timeoutMs: JOB_TIMEOUT_MS, onProgress: tracker.onProgress,
    });
  } finally {
    tracker.done();
  }
}

// ── Static files: explicit public allowlist ──────────────────────────────────
for (const folder of ['css', 'js', 'assets', 'vendor']) {
  app.use(`/${folder}`, express.static(path.join(__dirname, folder), { dotfiles: 'deny', index: false }));
}
app.get(['/', '/builder', '/builder.html'], (_req, res) => res.sendFile(path.join(__dirname, 'builder.html')));
app.get('/index.html', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ── Health check ─────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, version: APP_VERSION, progress: true, ts: Date.now() });
});

// ── Job progress (polled by the Builder while a tagged heavy job runs) ──────
app.get('/api/progress/:id', (req, res) => {
  const entry = JOB_ID_PATTERN.test(req.params.id) ? jobProgress.get(req.params.id) : null;
  if (!entry) return res.status(404).json({ error: 'Unknown job.' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    kind: entry.kind, stage: entry.stage, fraction: entry.fraction, done: entry.done,
    elapsedMs: (entry.done ? entry.updatedAt : Date.now()) - entry.startedAt,
  });
});

// ── Analyze a single GLB ─────────────────────────────────────────────────────
// POST /api/analyze
// Body: multipart with field "file" (single GLB)
// Response: JSON { bones, rootBones, animations, hasSkin, boneCount }
app.post('/api/analyze', heavyJob, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded (field: file)' });
    assertGLB(req.file);
    console.log(`[analyze] ${req.file.originalname} (${(req.file.size / 1024).toFixed(0)} KB)`);
    const result = await runTrackedJob(req, 'analyze', { file: req.file.buffer });
    res.json(result.data);
  } catch (err) {
    console.error('[analyze] Error:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ── Merge character + animations GLBs ────────────────────────────────────────
// POST /api/merge
// Body: multipart with fields "character" and "animations"
// Optional JSON body param "options" (stringify) for merge overrides
// Response: binary .glb
app.post('/api/merge', heavyJob, upload.fields([
  { name: 'character', maxCount: 1 },
  { name: 'animations', maxCount: 1 },
]), async (req, res) => {
  try {
    const charFile = req.files?.character?.[0];
    const animFile = req.files?.animations?.[0];

    if (!charFile) return res.status(400).json({ error: 'Missing "character" file field' });
    assertGLB(charFile, 'character');
    if (animFile) assertGLB(animFile, 'animations');

    const animBuffer = animFile ? animFile.buffer : null;

    let options = {};
    if (req.body?.options) {
      try { options = parseOptions(req.body.options); }
      catch (_) { return res.status(400).json({ error: 'Invalid JSON in options.' }); }
    }

    console.log(`[merge] char=${charFile.originalname} (${(charFile.size / 1024 / 1024).toFixed(2)} MB)`);
    if (animFile) {
      console.log(`[merge] anim=${animFile.originalname} (${(animFile.size / 1024 / 1024).toFixed(2)} MB)`);
    } else {
      console.log(`[merge] anim=none (clean animations mode)`);
    }

    const job = await runTrackedJob(req, 'merge', {
      character: charFile.buffer,
      animations: animBuffer,
      options,
    });
    const merged = Buffer.from(job.data);

    const mergeReport = animFile ? encodeMergeReport(job.report) : null;
    if (mergeReport) {
      res.setHeader('X-Merge-Report', mergeReport);
      res.setHeader('X-Merge-Report-Encoding', 'base64url');
    }
    res.setHeader('Content-Type', 'model/gltf-binary');
    res.setHeader('Content-Disposition', 'attachment; filename="merged.glb"');
    res.setHeader('Content-Length', merged.length);
    res.end(merged);

    console.log(`[merge] Done. Output: ${(merged.length / 1024 / 1024).toFixed(2)} MB`);
  } catch (err) {
    console.error('[merge] Error:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ── Convert FBX → GLB ────────────────────────────────────────────────────────
// POST /api/convert-fbx
// Body: multipart with field "file" (single FBX)
// Response: binary .glb (materials fixed + RootNode transform flattened)
app.post('/api/convert-fbx', heavyJob, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded (field: file)' });
    assertFBX(req.file);
    console.log(`[convert-fbx] ${req.file.originalname} (${(req.file.size / 1024 / 1024).toFixed(2)} MB)`);

    const job = await runTrackedJob(req, 'convertFBX', {
      file: req.file.buffer,
      name: req.file.originalname,
      options: { repairMaterials: false },
    });
    const glb = Buffer.from(job.data);

    res.setHeader('Content-Type', 'model/gltf-binary');
    res.setHeader('Content-Disposition', 'attachment; filename="converted.glb"');
    res.setHeader('Content-Length', glb.length);
    res.end(glb);
    console.log(`[convert-fbx] Done. Output: ${(glb.length / 1024 / 1024).toFixed(2)} MB`);
  } catch (err) {
    console.error('[convert-fbx] Error:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ── Auto-rig: propose default joint positions ───────────────────────────────
// POST /api/autorig-joints
// Body: multipart with field "file" (skinless GLB)
// Optional "options" (JSON string): { bodyPlan: 'auto'|'humanoid'|'quadruped'|'bird'|'multiped'|'serpent'|'fish'|'object', fingerCount: 0|2|3|4|5 }
// Response: JSON { joints: {Hips:[x,y,z], ...}, height, bounds, bodyPlan, fingerCount }
app.post('/api/autorig-joints', heavyJob, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded (field: file)' });
    assertGLB(req.file);
    let options = {};
    if (req.body?.options) {
      try { options = parseOptions(req.body.options); }
      catch (_) { return res.status(400).json({ error: 'Invalid JSON in options.' }); }
    }
    console.log(`[autorig-joints] ${req.file.originalname} (${(req.file.size / 1024).toFixed(0)} KB) plan=${options.bodyPlan || 'humanoid'} fingers=${options.fingerCount ?? 5}`);
    const result = await runTrackedJob(req, 'guessJoints', { file: req.file.buffer, options });
    res.json(result.data);
  } catch (err) {
    console.error('[autorig-joints] Error:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ── Auto-rig: import-time placement ─────────────────────────────────────────
// POST /api/autorig-orient
// Body: multipart with field "file" (GLB). Skinless meshes come back standing
// up, facing +Z, feet on y = 0 and centred over the origin (200, binary GLB);
// meshes already placed that way, or rigged, answer 204. Both carry the JSON
// X-Autorig-Orientation header ({ ...orientation, placement, bodyPlan }).
// Optional "options": { bodyPlan, turn } — turn (degrees) replaces the
// automatic facing.
app.post('/api/autorig-orient', heavyJob, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded (field: file)' });
    assertGLB(req.file);
    let options = {};
    if (req.body?.options) {
      try { options = parseOptions(req.body.options); }
      catch (_) { return res.status(400).json({ error: 'Invalid JSON in options.' }); }
    }
    const job = await runTrackedJob(req, 'orient', { file: req.file.buffer, options });
    const info = job.kind === 'binary' ? job : job.data || {};
    const orientation = { ...(info.orientation || { applied: false }), placement: info.placement || { applied: false }, bodyPlan: info.bodyPlan };
    res.setHeader('X-Autorig-Orientation', JSON.stringify(orientation));
    if (job.kind !== 'binary') return res.status(204).end();
    const oriented = Buffer.from(job.data);
    console.log(`[autorig-orient] ${req.file.originalname}: ${orientation.applied ? `faced ${orientation.facing}, stood up facing +Z` : 'facing kept'}` +
      `${orientation.placement.applied ? `; moved by [${orientation.placement.offset.join(', ')}] onto the ground` : ''}.`);
    res.setHeader('Content-Type', 'model/gltf-binary');
    res.setHeader('Content-Length', oriented.length);
    res.end(oriented);
  } catch (err) {
    console.error('[autorig-orient] Error:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ── Auto-rig: generate skeleton + skin weights ───────────────────────────────
// POST /api/autorig
// Body: multipart with field "file" (skinless GLB)
// Optional "options" (JSON string): { joints: {Hips:[x,y,z], ...} } world-space overrides
// Response: binary rigged .glb
app.post('/api/autorig', heavyJob, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded (field: file)' });
    assertGLB(req.file);

    let options = {};
    if (req.body?.options) {
      try { options = parseOptions(req.body.options); }
      catch (_) { return res.status(400).json({ error: 'Invalid JSON in options.' }); }
    }

    console.log(`[autorig] ${req.file.originalname} (${(req.file.size / 1024).toFixed(0)} KB), custom joints: ${options.joints ? Object.keys(options.joints).length : 0}`);
    const job = await runTrackedJob(req, 'autorig', { file: req.file.buffer, options });
    const rigged = Buffer.from(job.data);
    const reportSink = job.report || {};

    const reportHeader = encodeAutoRigReport(reportSink);
    if (reportHeader) {
      res.setHeader('X-Autorig-Report', reportHeader);
      res.setHeader('X-Autorig-Report-Encoding', 'base64url');
    }
    res.setHeader('Content-Type', 'model/gltf-binary');
    res.setHeader('Content-Disposition', 'attachment; filename="rigged.glb"');
    res.setHeader('Content-Length', rigged.length);
    res.end(rigged);
    console.log(`[autorig] Done. Output: ${(rigged.length / 1024).toFixed(0)} KB`);
  } catch (err) {
    console.error('[autorig] Error:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.use((err, _req, res, _next) => {
  const status = err.statusCode || (err.code?.startsWith('LIMIT_') ? 413 : 500);
  if (status >= 500) console.error('[server] Unhandled error:', err);
  if (!res.headersSent) res.status(status).json({ error: err.message || 'Request failed.' });
});

export function startServer({ port = PORT, host = HOST } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, (error) => {
      // Express 5 forwards listen errors to the callback. Do not inspect
      // server.address() when binding failed (it is null in that state).
      if (error) return reject(error);
      const address = server.address();
      if (!address) return reject(new Error(`Server failed to bind to ${host}:${port}.`));
      const actualPort = typeof address === 'object' ? address.port : port;
      console.log('\n  BJS Character Controller Builder');
      console.log(`  → http://${host}:${actualPort}/builder.html\n`);
      resolve(server);
    });
    server.once('error', reject);
  });
}

export { app };

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    await startServer();
  } catch (error) {
    console.error(`[server] Could not start on ${HOST}:${PORT}: ${error?.message || error}`);
    process.exitCode = 1;
  }
}
