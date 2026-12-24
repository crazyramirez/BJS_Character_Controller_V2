// ═══════════════════════════════════════════════════════════
// MOTION PANEL — "Create an animation" in the Animate tab
// ═══════════════════════════════════════════════════════════
// Words → clip → live preview → library. The engine (js/core/motion/) has no
// dependencies and runs here in the page: nothing is uploaded, it also works
// with the server stopped. Shares the Builder's globals (classic script loaded
// after builder.js); builder.js reaches it through window.BuilderMotion.
(function () {
  'use strict';

  const PREVIEW = '__motion_preview';
  const FPS = 60;
  const HOLD_SECONDS = 0.6; // pause between repeats of a clip that is not a loop
  const LANG = /^es\b/i.test(navigator.language || '') ? 'es' : 'en';
  const PLAN_LABEL = { humanoid: '🧍 Person', quadruped: '🐾 Four-legged', bird: '🐦 Bird', multiped: '🕷️ Many legs', serpent: '🐍 Snake', fish: '🐟 Fish', object: '📦 Object' };
  // Which controller slot plays each action.
  const SLOT_OF = {
    idle: 'Idle_Loop', walk: 'Walk_Loop', run: 'Sprint_Loop', sprint: 'Sprint_Loop', crouch_idle: 'Crouch_Idle_Loop', crouch_walk: 'Crouch_Fwd_Loop',
    jump_start: 'Jump_Start', jump_loop: 'Jump_Loop', jump_land: 'Jump_Land', roll: 'Roll', punch: 'Punch', jab: 'Punch_Jab', cross: 'Punch_Cross',
    spell_enter: 'Spell_Simple_Enter', spell_shoot: 'Spell_Simple_Shoot', spell_exit: 'Spell_Simple_Exit', interact: 'Interact',
  };

  const $ = id => document.getElementById(id);
  let modulePromise = null;
  let studio = null, studioBuffer = null, studioCharacter = null;
  let draft = null;          // { text, request, lang, tweaks, result }
  let previewGroup = null, liveTimer = 0;
  const recipes = new Map(); // clip name → { text, request, loop } of the clips made here
  let madeFor = null;        // body plan those clips were made for

  const loadModule = () => (modulePromise ||= import(new URL('js/core/motion/index.mjs', document.baseURI).href));
  const plain = bytes => (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer);

  // ── Studio of the current character ──────────────────────
  // Decoded vertices from the viewport: exported characters are Draco-packed.
  function decodedSkin(mesh, primitive) {
    const pointer = `/meshes/${mesh}/primitives/${primitive}`;
    const found = activeCharacter?.rawMeshes?.find(m => !m.isDisposed() && m._internalMetadata?.gltf?.pointers?.includes(pointer));
    const position = found?.getVerticesData(BABYLON.VertexBuffer.PositionKind), joints = found?.getVerticesData(BABYLON.VertexBuffer.MatricesIndicesKind);
    const weights = found?.getVerticesData(BABYLON.VertexBuffer.MatricesWeightsKind);
    return position && joints && weights ? { position, joints, weights } : null;
  }

  async function getStudio() {
    if (!characterGlbBuffer || !activeCharacter) return null;
    if (studio && studioBuffer === characterGlbBuffer && studioCharacter === activeCharacter) return studio;
    const { createMotionStudio } = await loadModule();
    const buffer = characterGlbBuffer, character = activeCharacter;
    if (!buffer || !character) return null;
    studio = createMotionStudio(buffer, { roleOf: window.BJSRetarget?.canonicalBoneRole, skinData: decodedSkin });
    studioBuffer = buffer;
    studioCharacter = character;
    return studio;
  }

  // ── Clip → Babylon animation group ───────────────────────
  function nodesByIndex() {
    const map = new Map();
    for (const node of activeCharacter.charRoot.getDescendants(false)) {
      for (const pointer of node._internalMetadata?.gltf?.pointers || []) {
        const match = /^\/nodes\/(\d+)$/.exec(pointer);
        if (match && !map.has(Number(match[1]))) map.set(Number(match[1]), node);
      }
    }
    return map;
  }

  const TARGETS = {
    rotation: ['rotationQuaternion', 4, () => BABYLON.Animation.ANIMATIONTYPE_QUATERNION, v => new BABYLON.Quaternion(v[0], v[1], v[2], v[3])],
    translation: ['position', 3, () => BABYLON.Animation.ANIMATIONTYPE_VECTOR3, v => new BABYLON.Vector3(v[0], v[1], v[2])],
    scale: ['scaling', 3, () => BABYLON.Animation.ANIMATIONTYPE_VECTOR3, v => new BABYLON.Vector3(v[0], v[1], v[2])],
  };

  function toGroup(clip, name, hold = 0) {
    const nodes = nodesByIndex(), group = new BABYLON.AnimationGroup(name, scene);
    for (const track of clip.tracks) {
      const node = nodes.get(track.node);
      if (!node) continue;
      const [property, width, type, make] = TARGETS[track.path];
      const animation = new BABYLON.Animation(`${name}_${node.name}_${property}`, property, FPS, type(), BABYLON.Animation.ANIMATIONLOOPMODE_CYCLE);
      const keys = Array.from(track.times, (t, i) => ({ frame: t * FPS, value: make(track.values.subarray(i * width, i * width + width)) }));
      if (hold) keys.push({ frame: (clip.duration + hold) * FPS, value: keys[keys.length - 1].value.clone() });
      animation.setKeys(keys);
      group.addTargetedAnimation(animation, node);
    }
    group.normalize(0, (clip.duration + hold) * FPS);
    return group;
  }

  // ── Preview ──────────────────────────────────────────────
  function isPreviewing() {
    return !!previewGroup && activeCharacter?.charCtrl?._previewAnim === PREVIEW;
  }

  function play(clip) {
    if (!activeCharacter?.charCtrl) return;
    const { animCtrl, charCtrl } = activeCharacter, previous = previewGroup;
    previewGroup = toGroup(clip, PREVIEW, clip.loop ? 0 : HOLD_SECONDS);
    animCtrl.setAnimation(PREVIEW, previewGroup);
    previous?.dispose();
    resumePreview();
    frameCharacter();
  }

  function resumePreview() {
    const ctrl = activeCharacter?.charCtrl;
    if (!ctrl || !previewGroup) return;
    ctrl.state = window.S ? window.S.IDLE : 'IDLE';
    ctrl._previewLocoSpeed = null;
    ctrl._previewAnim = PREVIEW;
    syncPlayButton();
  }

  function stopPreview() {
    if (activeCharacter?.charCtrl?._previewAnim === PREVIEW) activeCharacter.charCtrl._previewAnim = null;
    syncPlayButton();
  }

  function dropPreview() {
    stopPreview();
    if (!previewGroup) return;
    const controller = activeCharacter?.animCtrl, group = previewGroup;
    previewGroup = null;
    // Let the controller blend back to idle before the clip goes away.
    setTimeout(() => {
      if (controller?.g?.get(PREVIEW) === group) controller.g.delete(PREVIEW);
      group.dispose();
    }, 400);
  }

  // A move is judged up close and from the front, not from the play camera.
  function frameCharacter(force = false) {
    // Already looking at a clip: keep the angle the user chose.
    if (!activeCharacter || !camera || (activeCharacter.charCtrl?._previewCam && !force)) return;
    const { charRoot, playerCapsule } = activeCharacter;
    charRoot.computeWorldMatrix(true);
    const bounds = charRoot.getHierarchyBoundingVectors(true), size = bounds.max.subtract(bounds.min);
    const facing = BABYLON.Vector3.TransformNormal(BABYLON.Vector3.Forward(), playerCapsule.getWorldMatrix());
    // The whole body fits the view, however narrow the view is.
    const angle = 0.6, along = Math.abs(facing.x) > Math.abs(facing.z) ? [size.x, size.z] : [size.z, size.x];
    const width = along[0] * Math.sin(angle) + along[1] * Math.cos(angle), depth = along[0] * Math.cos(angle) + along[1] * Math.sin(angle);
    const half = Math.tan(camera.fov / 2), aspect = camera.getEngine().getAspectRatio(camera);
    const radius = Math.max(2.2, Math.min(16, 0.35 * depth + 0.72 * Math.max(size.y / half, width / (half * aspect))));
    const alpha = Math.atan2(facing.z, facing.x) - angle;
    const help = document.querySelector('.keyboard-controls-tooltip');
    if (help) help.open = false; // it covers the legs
    const nearest = camera.alpha + Math.atan2(Math.sin(alpha - camera.alpha), Math.cos(alpha - camera.alpha));
    const ease = new BABYLON.CubicEase();
    ease.setEasingMode(BABYLON.EasingFunction.EASINGMODE_EASEINOUT);
    for (const [property, to] of [['alpha', nearest], ['beta', 1.28], ['radius', radius]]) {
      BABYLON.Animation.CreateAndStartAnimation(`motion_frame_${property}`, camera, property, 60, 36, camera[property], to, BABYLON.Animation.ANIMATIONLOOPMODE_CONSTANT, ease);
    }
  }

  // ── Draft: what is being written ─────────────────────────
  const neutral = () => ({ energy: 1, tempo: 1, mood: '', seed: 0, mirror: false, loop: null });

  async function update({ text = $('motion-prompt').value.trim(), request = null, keepTweaks = false } = {}) {
    if (autoRigState) { showToast('Finish the joint adjustment first.', true); return; }
    const tweaks = keepTweaks && draft ? draft.tweaks : neutral();
    if (!text && !request) { discard(); return; }
    let current;
    try { current = await getStudio(); } catch (error) { showProblem(error.message); return; }
    if (!current) { showProblem('Load a character first.'); return; }
    const options = { energy: tweaks.energy === 1 ? null : tweaks.energy, tempo: tweaks.tempo === 1 ? null : tweaks.tempo, moods: tweaks.mood ? [tweaks.mood] : null, seed: tweaks.seed || null, mirror: tweaks.mirror || null, loop: tweaks.loop };
    const result = current.create(request || text, options);
    draft = { text, request, tweaks, result };
    if (result.clip) play(result.clip); else stopPreview();
    renderResult();
  }

  function discard() {
    draft = null;
    dropPreview();
    renderResult();
  }

  // ── Save ─────────────────────────────────────────────────
  function uniqueName(name) {
    if (!detectedAnimations.includes(name) || recipes.has(name)) return name;
    const [, stem, loop] = /^(.*?)(_Loop)?$/i.exec(name);
    for (let n = 2; ; n++) if (!detectedAnimations.includes(`${stem}_${n}${loop || ''}`)) return `${stem}_${n}${loop || ''}`;
  }

  /** Add clips to the character file, the viewport and the library. */
  async function addClips(clips) {
    const current = await getStudio();
    if (!current || !clips.length) return;
    const baked = plain(current.bake(clips, new Uint8Array(characterGlbBuffer)));
    // Browser-retargeted libraries are not in the character file: they stay the
    // runtime animation source and the new clips travel inside the character.
    if (clientRetargetedAnimations && originalCharacterGlbBuffer) originalCharacterGlbBuffer = plain(current.bake(clips, new Uint8Array(originalCharacterGlbBuffer)));
    else { animationsGlbBuffer = baked; animationsFilename = 'character_animated.glb'; }
    characterGlbBuffer = studioBuffer = baked;
    for (const clip of clips) {
      const at = activeCharacter.rawAnimationGroups.findIndex(g => cleanAnimName(g.name) === clip.name);
      const group = toGroup(clip, clip.name);
      if (at >= 0) {
        const [old] = activeCharacter.rawAnimationGroups.splice(at, 1, group);
        activeCharacter.animCtrl.setAnimation(clip.name, group);
        rebindSlots(old, group);
        old.dispose();
      } else {
        activeCharacter.rawAnimationGroups.push(group);
        activeCharacter.animCtrl.setAnimation(clip.name, group);
      }
      deletedAnimationNames.delete(clip.name);
      if (!detectedAnimations.includes(clip.name)) detectedAnimations.push(clip.name);
      Object.values(animMappings).forEach(m => { if (m.animName === clip.name) { m.from = 0; m.to = Math.round(clip.duration * FPS); } });
    }
  }

  // Slots playing the clip that is being replaced take the new one.
  function rebindSlots(old, group) {
    for (const [name, playing] of [...activeCharacter.animCtrl.g]) if (playing === old) activeCharacter.animCtrl.setAnimation(name, group);
  }

  function refreshLibrary() {
    applyAnimationsToController();
    renderAnimationLibrary();
    renderAnimationsMappingTab();
    renderCustomAnimationsTab();
    updateExportCode();
    savePreferences?.();
  }

  function freeKey() {
    const used = new Set([...Object.values(keyBindings).flat(), ...customAnimations.flatMap(c => c.keyTrigger || [])]);
    return ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'KeyZ', 'KeyX', 'KeyV', 'KeyB', 'KeyG', 'KeyT'].find(k => !used.has(k)) || null;
  }

  async function save() {
    const current = studio;
    if (!draft?.result?.clip || !current) return;
    const button = $('motion-save');
    button.disabled = true;
    try {
      const typed = $('motion-name').value.trim().replace(/[^\w -]+/g, '').replace(/\s+/g, '_') || draft.result.clip.name;
      const slot = $('motion-slot').value, name = uniqueName(typed), clip = { ...draft.result.clip, name };
      clip.extras = { bjsMotion: { ...clip.extras.bjsMotion, text: draft.text } };
      await addClips([clip]);
      recipes.set(name, { text: draft.text, request: draft.result.request, loop: clip.loop });
      madeFor = current.plan;
      let how = 'Find it in the library below.';
      if (slot.startsWith('slot:')) {
        const key = slot.slice(5);
        animMappings[key] = { animName: name, from: 0, to: Math.round(clip.duration * FPS), autoMapped: false, generated: true };
        how = `Your character now uses it for “${STANDARD_ANIM_KEYS.find(k => k.key === key)?.label || key}”.`;
      } else if (slot.startsWith('key:')) {
        const code = slot.slice(4), action = name.replace(/_Loop$/i, '').toUpperCase().replace(/[^A-Z0-9_]/g, '');
        const existing = customAnimations.find(c => c.name === action);
        if (existing) { existing.animName = name; existing.keyTrigger = [code]; }
        else customAnimations.push({ name: action, animName: name, keyTrigger: [code] });
        how = `Press ${keyCodeLabel(code)} in the viewport to play it.`;
      }
      refreshLibrary();
      showToast(`✓ ${name} saved. ${how}`);
      $('motion-prompt').value = '';
      discard();
    } catch (error) {
      console.error('[motion] save failed:', error);
      showToast(`The animation could not be saved: ${error.message}`, true);
    } finally { button.disabled = false; }
  }

  // Controller slots take the clip that carries their name. With `free`, only
  // slots that were never assigned by hand and have nothing to play.
  function fillSlots(clips, { free = false } = {}) {
    STANDARD_ANIM_KEYS.forEach(({ key }) => {
      const clip = clips.find(c => c.name === key);
      if (animMappings[key]?.wanted && detectedAnimations.includes(animMappings[key].wanted.animName)) animMappings[key] = animMappings[key].wanted;
      const now = animMappings[key];
      if (free && now && (now.autoMapped !== true || detectedAnimations.includes(now.animName))) {
        const own = clips.find(c => c.name === now.animName); // made again for the new skeleton: its length may differ
        if (own && !now.ranged && (now.autoMapped === true || now.generated)) Object.assign(now, { from: 0, to: Math.round(own.duration * FPS) });
        return;
      }
      if (clip) animMappings[key] = { animName: key, from: 0, to: Math.round(clip.duration * FPS), autoMapped: true };
      else if (!now) animMappings[key] = { animName: 'None', from: 0, to: 100, autoMapped: true };
    });
  }

  // ── Full move set ────────────────────────────────────────
  async function generateSet({ mood = '', announce = true } = {}) {
    const current = await getStudio();
    if (!current) return 0;
    const clips = current.library({ moods: mood ? [mood] : null });
    madeFor = current.plan;
    await addClips(clips);
    for (const clip of clips) recipes.set(clip.name, { text: '', request: clip.extras.bjsMotion.request, loop: clip.loop });
    const made = new Set(clips.map(c => c.name));
    fillSlots(clips);
    refreshLibrary();
    if (announce) showToast(`✓ ${made.size} moves made for this body — press W to move, Space to jump.`);
    return made.size;
  }

  function askForSet() {
    const mood = $('motion-set-mood').value, run = () => generateSet({ mood }).catch(error => showToast(`The move set could not be made: ${error.message}`, true));
    const replaced = STANDARD_ANIM_KEYS.filter(k => detectedAnimations.includes(k.key) && !recipes.has(k.key)).length;
    if (!replaced) { run(); return; }
    showConfirm('Generate a full move set', `${replaced} imported clips with the standard names (Idle, Walk, Jump…) will be replaced by generated ones. Your other clips stay.`, run, 'Generate');
  }

  // ── Rendering ────────────────────────────────────────────
  function showProblem(message) {
    $('motion-result').hidden = false;
    $('motion-result').classList.add('is-problem');
    $('motion-summary').textContent = message;
    $('motion-notes').replaceChildren();
  }

  function chip(label, onClick, className = 'motion-chip') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
  }

  function useText(text) {
    $('motion-prompt').value = text;
    update({ text });
  }

  const NOTE = {
    es: { instead: n => `«${n.asked}» no va con este cuerpo: he puesto «${n.did}».`, unsupported: n => `«${n.asked}» no se puede hacer con este cuerpo.`, sequence: n => `${n.asked}: usan las mismas partes del cuerpo, van una detrás de otra.`, ignored: w => `No he entendido: ${w}.`, corrected: c => `He leído «${c.to}» donde pone «${c.from}».`, none: 'No he reconocido ningún movimiento. ¿Querías decir…?' },
    en: { instead: n => `“${n.asked}” does not suit this body: made “${n.did}” instead.`, unsupported: n => `“${n.asked}” is not possible with this body.`, sequence: n => `${n.asked} use the same body parts, so one follows the other.`, ignored: w => `Not understood: ${w}.`, corrected: c => `Read “${c.to}” for “${c.from}”.`, none: 'No move recognised. Did you mean…?' },
  };

  function renderResult() {
    const box = $('motion-result'), result = draft?.result;
    box.hidden = !result;
    if (!result) return;
    const { clip } = result, words = NOTE[result.lang] || NOTE.en, notes = $('motion-notes');
    box.classList.toggle('is-problem', !clip);
    notes.replaceChildren();
    const note = text => { const li = document.createElement('li'); li.textContent = text; notes.append(li); };
    result.corrected.forEach(c => note(words.corrected(c)));
    result.notes.forEach(n => words[n.kind] && note(words[n.kind](n)));
    if (result.ignored.length && clip) note(words.ignored(result.ignored.join(', ')));
    if (!clip) {
      $('motion-summary').textContent = words.none;
      const row = document.createElement('li');
      row.className = 'chip-row';
      result.suggestions.forEach(s => row.append(chip(s.label, () => useText(s.label))));
      notes.append(row);
      return;
    }
    $('motion-title').textContent = result.title;
    $('motion-meta').textContent = [`${clip.duration.toFixed(1)} s`, clip.loop ? 'loop' : 'plays once', clip.speed > 0.05 ? `${clip.speed.toFixed(1)} m/s` : ''].filter(Boolean).join(' · ');
    $('motion-summary').textContent = result.summary;
    const { tweaks } = draft;
    $('motion-energy').value = tweaks.energy;
    $('motion-tempo').value = tweaks.tempo;
    $('motion-mood').value = tweaks.mood;
    $('motion-mirror').setAttribute('aria-pressed', String(tweaks.mirror));
    $('motion-loop').checked = clip.loop;
    if (document.activeElement !== $('motion-name')) $('motion-name').value = clip.name;
    renderSlots(result);
    syncPlayButton();
  }

  function renderSlots({ request, clip }) {
    const select = $('motion-slot'), previous = select.dataset.touched ? select.value : null, key = freeKey();
    const only = request.steps.length === 1 && !request.steps[0].pose ? SLOT_OF[request.steps[0].action] : null;
    const option = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; return o; };
    const slots = document.createElement('optgroup');
    slots.label = 'Replace a built-in move';
    STANDARD_ANIM_KEYS.forEach(k => slots.append(option(`slot:${k.key}`, k.label)));
    select.replaceChildren(option('library', 'Just keep it in the library'), ...(key ? [option(`key:${key}`, `A new action — key ${keyCodeLabel(key)}`)] : []), slots);
    const known = only && STANDARD_ANIM_KEYS.some(k => k.key === only);
    select.value = previous && [...select.options].some(o => o.value === previous) ? previous : known ? `slot:${only}` : key && !(clip.loop && clip.speed > 0.05) ? `key:${key}` : 'library';
  }

  function syncPlayButton() {
    const button = $('motion-play');
    if (!button) return;
    const on = isPreviewing();
    button.textContent = on ? '❚❚' : '▶';
    button.setAttribute('aria-label', on ? 'Stop the preview' : 'Play the preview');
  }

  let shownFor = null;
  async function refresh() {
    const panel = $('motion-studio');
    if (!panel) return;
    let current = null;
    try { current = await getStudio(); } catch (error) { console.info('[motion]', error.message); }
    const ready = !!current;
    panel.classList.toggle('is-empty', !ready);
    $('motion-empty').hidden = ready;
    $('motion-ready').hidden = !ready;
    $('motion-body').textContent = ready ? PLAN_LABEL[current.plan] || current.plan : '';
    $('motion-body').hidden = !ready;
    if (!ready || shownFor === current.kind) return;
    shownFor = current.kind;
    const ideas = current.ideas(LANG);
    $('motion-ideas').replaceChildren(...ideas.map(text => chip(text, () => useText(text))));
    $('motion-prompt').placeholder = `Say what it does… ${(ideas[1] || ideas[0]).toLowerCase()}`;
    renderCatalog(current.catalog());
  }

  const GROUPS = ['Move', 'Pose', 'Gesture', 'Action', 'Combat', 'Acrobatics', 'Dance', 'Sport', 'Animal', 'Object'];
  function renderCatalog(entries) {
    $('motion-catalog-count').textContent = entries.length;
    const groups = [...new Set([...GROUPS, ...entries.map(e => e.group)])];
    $('motion-catalog-list').replaceChildren(...groups.map(group => {
      const list = entries.filter(e => e.group === group);
      if (!list.length) return null;
      const box = document.createElement('div'), title = document.createElement('h4'), row = document.createElement('div');
      box.className = 'motion-group';
      title.textContent = group;
      row.className = 'chip-row';
      list.forEach(e => row.append(chip(e[LANG], () => useText(e[LANG]))));
      box.append(title, row);
      return box;
    }).filter(Boolean));
  }

  function fillMoods(styles) {
    for (const [id, none] of [['motion-mood', 'As written'], ['motion-set-mood', 'Natural']]) {
      const first = document.createElement('option');
      first.value = ''; first.textContent = none;
      $(id).replaceChildren(first, ...Object.entries(styles).map(([key, s]) => { const o = document.createElement('option'); o.value = key; o.textContent = s.en; return o; }));
    }
  }

  // Reopen a saved clip with the words and settings it was made with.
  async function edit(name) {
    const recipe = recipes.get(name);
    if (!recipe) return;
    activateBuilderTab('animations');
    $('motion-prompt').value = recipe.text || '';
    await update({ text: recipe.text || '', request: recipe.request });
    if (!draft) return;
    draft.request = recipe.request;
    $('motion-name').value = name;
    $('motion-studio').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ── Bridge used by builder.js ────────────────────────────
  // Recipes stored inside a GLB made here earlier come back with it.
  function adoptRecipes(buffer) {
    recipes.clear();
    try {
      for (const a of readGlbJsonChunk(buffer)?.animations || []) {
        const motion = a.extras?.bjsMotion;
        if (motion?.request) recipes.set(cleanAnimName(a.name), { text: motion.text || '', request: motion.request, loop: motion.loop });
      }
    } catch (_) { /* no recipes */ }
  }

  /** Rebuild the clips made here for the skeleton that is loaded now. */
  async function regenerate(list = [...recipes].map(([name, r]) => ({ name, ...r }))) {
    const current = await getStudio();
    if (!current || !list.length) return 0;
    // Another kind of body: only what was asked for in words carries over.
    if (madeFor && madeFor !== current.plan) {
      list.filter(r => !r.text).forEach(r => recipes.delete(r.name));
      list = list.filter(r => r.text);
    }
    const clips = [];
    for (const { name, request, text } of list) {
      try {
        const { clip } = current.create(request, { name });
        if (!clip) continue;
        clip.extras.bjsMotion.text = text || '';
        clips.push(clip);
        recipes.set(name, { text: text || '', request, loop: clip.loop });
      } catch (error) { console.warn(`[motion] ${name} does not fit this body:`, error.message); }
    }
    madeFor = current.plan;
    await addClips(clips);
    fillSlots(clips, { free: true });
    refreshLibrary();
    return clips.length;
  }

  function setup() {
    if (!$('motion-studio')) return;
    const prompt = $('motion-prompt');
    prompt.addEventListener('input', () => {
      clearTimeout(liveTimer);
      delete $('motion-slot').dataset.touched;
      liveTimer = setTimeout(() => update(), 350);
    });
    $('motion-form').addEventListener('submit', event => { event.preventDefault(); clearTimeout(liveTimer); update(); });
    prompt.addEventListener('keydown', event => { if (event.key === 'Escape') { prompt.value = ''; discard(); } });
    const tweak = change => { if (!draft?.result?.clip) return; Object.assign(draft.tweaks, change); update({ text: draft.text, request: draft.request, keepTweaks: true }); };
    $('motion-energy').addEventListener('input', e => tweak({ energy: Number(e.target.value) }));
    $('motion-tempo').addEventListener('input', e => tweak({ tempo: Number(e.target.value) }));
    $('motion-mood').addEventListener('change', e => tweak({ mood: e.target.value }));
    $('motion-dice').addEventListener('click', () => tweak({ seed: (draft?.tweaks.seed || 0) + 1 }));
    $('motion-mirror').addEventListener('click', () => tweak({ mirror: !draft?.tweaks.mirror }));
    $('motion-loop').addEventListener('change', e => tweak({ loop: e.target.checked }));
    $('motion-play').addEventListener('click', () => (isPreviewing() ? stopPreview() : resumePreview()));
    $('motion-slot').addEventListener('change', e => { e.target.dataset.touched = '1'; });
    $('motion-save').addEventListener('click', save);
    $('motion-discard').addEventListener('click', () => { prompt.value = ''; discard(); });
    $('motion-set').addEventListener('click', askForSet);
    $('motion-empty-go').addEventListener('click', () => activateBuilderTab('model'));
    document.querySelector('.tab-btn[data-tab="animations"]')?.addEventListener('click', () => refresh());
    loadModule().then(({ STYLES }) => fillMoods(STYLES)).catch(error => console.warn('[motion] engine unavailable:', error));
    setInterval(() => { if (!$('motion-result').hidden) syncPlayButton(); }, 500);
    refresh();
  }

  window.BuilderMotion = {
    setup, refresh, edit, generateSet, regenerate, adoptRecipes, discard, frameCharacter, getStudio, addClips, refreshLibrary, stopPreview,
    has: name => recipes.has(name),
    forget: name => recipes.delete(name),
    forgetAll: () => recipes.clear(),
    recipes: () => [...recipes].map(([name, r]) => ({ name, ...r })),
    get draft() { return draft; },
    planLabel: plan => PLAN_LABEL[plan] || plan,
  };

  document.addEventListener('DOMContentLoaded', setup);
})();
