'use strict';

// ═══════════════════════════════════════════════════════════
// GLOBAL STATE & CONSTANTS
// ═══════════════════════════════════════════════════════════
let engine, scene, camera, shadowGenerator;
let activeCharacter = null; // { playerCapsule, animCtrl, charCtrl, rawAnimationGroups, rawMeshes, charRoot }
let testLabObserver = null;
let activeTestScenario = 'studio';

// Animation library: array of string names currently loaded in the scene
let detectedAnimations = [];

// Server-side pipeline state
let characterGlbBuffer = null; // ArrayBuffer of the loaded character GLB
let originalCharacterGlbBuffer = null; // Clean original character GLB
let autoRigSourceGlbBuffer = null; // Pristine skinless source retained across generated-rig reloads
let animationsGlbBuffer = null; // ArrayBuffer of the preloaded animations GLB
let isServerAvailable = false;
let characterFilename = 'character.glb';
let animationsFilename = 'animations.glb';
let animationImportInProgress = false;
// Clips removed from the library. Every later server merge (rig reloads,
// GLB export) excludes them so they cannot reappear from the source library.
const deletedAnimationNames = new Set();
// True when the current clips were retargeted in the browser (offline): the
// character buffer does not contain them, so a GLB export cannot either.
let clientRetargetedAnimations = false;

// Skeleton info
let skeletonInfo = null; // { bones, rootBones, hasSkin, boneCount } from /api/analyze
let boneMapOverrides = {}; // canonical role -> exact character node name
let preserveBoneOverridesOnNextImport = false;

const STANDARD_ANIM_KEYS = [
  { key: 'Idle_Loop', label: 'Idle Loop', defaultKeyword: /^(?!.*crouch).*idle/i },
  { key: 'Walk_Loop', label: 'Walk Loop', defaultKeyword: /^(?!.*crouch)(?!.*formal).*walk/i },
  { key: 'Sprint_Loop', label: 'Sprint / Run Loop', defaultKeyword: /^(?!.*crouch).*(sprint|run)/i },
  { key: 'Crouch_Idle_Loop', label: 'Crouch Idle Loop', defaultKeyword: /crouch.*idle/i },
  { key: 'Crouch_Fwd_Loop', label: 'Crouch Forward Loop', defaultKeyword: /crouch.*(walk|fwd)/i },
  { key: 'Jump_Start', label: 'Jump Takeoff', defaultKeyword: /jump.*(start|takeoff|up)/i },
  { key: 'Jump_Loop', label: 'Jump Mid-Air Loop', defaultKeyword: /jump.*(loop|mid|air)/i },
  { key: 'Jump_Land', label: 'Jump Land', defaultKeyword: /jump.*(land|ground)/i },
  { key: 'Roll', label: 'Dodge Roll', defaultKeyword: /roll/i },
  { key: 'Punch', label: 'Punch', defaultKeyword: /^(?!.*jab)(?!.*cross).*punch/i },
  { key: 'Punch_Jab', label: 'Punch Jab', defaultKeyword: /jab/i },
  { key: 'Punch_Cross', label: 'Punch Cross', defaultKeyword: /cross/i },
  { key: 'Spell_Simple_Enter', label: 'Spell Enter', defaultKeyword: /spell.*enter/i },
  { key: 'Spell_Simple_Shoot', label: 'Spell Shoot / Cast', defaultKeyword: /spell.*(shoot|cast)/i },
  { key: 'Spell_Simple_Exit', label: 'Spell Exit', defaultKeyword: /spell.*exit/i },
  { key: 'Interact', label: 'Interact / Pick up', defaultKeyword: /interact/i },
];

let animMappings = {};

let keyBindings = {
  MOVE_FORWARD: ['KeyW', 'ArrowUp'],
  MOVE_BACKWARD: ['KeyS', 'ArrowDown'],
  MOVE_LEFT: ['KeyA', 'ArrowLeft'],
  MOVE_RIGHT: ['KeyD', 'ArrowRight'],
  SPRINT: ['ShiftLeft', 'ShiftRight'],
  CROUCH: ['ControlLeft', 'ControlRight', 'KeyC'],
  JUMP: ['Space'],
  ROLL: ['KeyR'],
  PUNCH: ['KeyQ'],
  SPELL: ['KeyE'],
  INTERACT: ['KeyF'],
};

let physicsConfig = {
  GRAV: 22,
  JUMP_PWR: 9.5,
  SPD_WALK: 2.5,
  SPD_JOG: 3.0,
  SPD_SPRINT: 5.0,
  SPD_CROUCH: 2.0,
  SPD_CROUCH_RUN: 3.2,
  ACCEL: 14,
  DECEL: 16,
  ROT_SPD: 40,
  AIR_CONTROL: false,
  DYNAMIC_FOV: true,
  DYNAMIC_FOV_MAX: 0.10,
  CAM_TILT: false,
  CAM_TILT_AMOUNT: 0.15,
  CAM_FOLLOW_LOCK: true,
  CAM_FOLLOW_PITCH: 1.047,
  CAM_FOLLOW_DIST: 8.0,
  CAM_LOCK_PITCH: false,
  HEAD_LOOK: true,
  STRIDE_MATCHING: true,
  UPPER_BODY_ACTIONS: false,
  JOYSTICK_LOCK_X: false,
  DOUBLE_JUMP_ENABLED: true,
  SPEED_MULTIPLIER: 1.0,
  PLAY_PARTICLES: true,
};

let customAnimations = [];
let animationEvents = {};

const DEFAULT_KEY_BINDINGS = JSON.parse(JSON.stringify(keyBindings));
const DEFAULT_PHYSICS_CONFIG = JSON.parse(JSON.stringify(physicsConfig));
let savedAnimMappings = null;
let activeControllerPreset = localStorage.getItem('builder_controller_preset') || 'balanced';

const CONTROLLER_PRESETS = [
  {
    id: 'balanced',
    name: 'Balanced Adventure',
    description: 'Readable third-person movement for exploration, combat tests and general demos.',
    tags: ['default', 'third person'],
    config: {
      GRAV: 22, JUMP_PWR: 9.5, SPD_WALK: 2.5, SPD_JOG: 3.0, SPD_SPRINT: 5.0,
      ACCEL: 14, DECEL: 16, ROT_SPD: 40, AIR_CONTROL: false,
      DYNAMIC_FOV: true, DYNAMIC_FOV_MAX: 0.10, CAM_TILT: false, CAM_TILT_AMOUNT: 0.15, CAM_FOLLOW_LOCK: true,
      CAM_FOLLOW_PITCH: 1.047, CAM_FOLLOW_DIST: 8.0, DOUBLE_JUMP_ENABLED: true,
      SPEED_MULTIPLIER: 1.0
    }
  },
  {
    id: 'action',
    name: 'Action Combat',
    description: 'Tighter acceleration, shorter camera distance and heavier landings for responsive fights.',
    tags: ['combat', 'snappy'],
    config: {
      GRAV: 28, JUMP_PWR: 9.0, SPD_WALK: 2.7, SPD_JOG: 3.2, SPD_SPRINT: 5.8,
      ACCEL: 24, DECEL: 26, ROT_SPD: 70, AIR_CONTROL: false,
      DYNAMIC_FOV: true, DYNAMIC_FOV_MAX: 0.08, CAM_TILT: true, CAM_TILT_AMOUNT: 0.20, CAM_FOLLOW_LOCK: true,
      CAM_FOLLOW_PITCH: 0.96, CAM_FOLLOW_DIST: 6.2, DOUBLE_JUMP_ENABLED: false,
      SPEED_MULTIPLIER: 1.0
    }
  },
  {
    id: 'platformer',
    name: 'Arcade Platformer',
    description: 'Higher jump, stronger air steering and brighter motion feedback for traversal-heavy games.',
    tags: ['jump', 'air control'],
    config: {
      GRAV: 24, JUMP_PWR: 13.5, SPD_WALK: 3.0, SPD_JOG: 3.8, SPD_SPRINT: 6.6,
      ACCEL: 20, DECEL: 18, ROT_SPD: 58, AIR_CONTROL: true,
      DYNAMIC_FOV: true, DYNAMIC_FOV_MAX: 0.16, CAM_TILT: true, CAM_TILT_AMOUNT: 0.25, CAM_FOLLOW_LOCK: true,
      CAM_FOLLOW_PITCH: 1.02, CAM_FOLLOW_DIST: 7.0, DOUBLE_JUMP_ENABLED: true,
      SPEED_MULTIPLIER: 1.0
    }
  },
  {
    id: 'cinematic',
    name: 'Cinematic Walkthrough',
    description: 'Slower motion, softer turns and wider camera framing for showcases and inspection.',
    tags: ['showcase', 'smooth'],
    config: {
      GRAV: 20, JUMP_PWR: 7.5, SPD_WALK: 1.6, SPD_JOG: 2.2, SPD_SPRINT: 3.8,
      ACCEL: 8, DECEL: 10, ROT_SPD: 26, AIR_CONTROL: false,
      DYNAMIC_FOV: true, DYNAMIC_FOV_MAX: 0.04, CAM_TILT: true, CAM_TILT_AMOUNT: 0.08, CAM_FOLLOW_LOCK: true,
      CAM_FOLLOW_PITCH: 1.12, CAM_FOLLOW_DIST: 9.5, DOUBLE_JUMP_ENABLED: false,
      SPEED_MULTIPLIER: 1.0
    }
  }
];

let charTransformConfig = {
  SCALE_X: 1.0,
  SCALE_Y: 1.0,
  SCALE_Z: 1.0,
  PIVOT_X: 0.0,
  PIVOT_Y: 0.0,
  PIVOT_Z: 0.0,
  UNIFORM_SCALE: true,
  SCALE_UNIFORM: 1.0,
  ARM_SPREAD_ANGLE: 0.0,
  ARM_SPLAY_ANGLE: 0.0,
  SHOULDER_RAISE_ANGLE: 0.0,
  LEG_SPREAD_ANGLE: 0.0,
  SPINE_STRAIGHTEN_ANGLE: 0.0,
  HIPS_TILT_ANGLE: 0.0,
  HANDS_OPEN_CLOSE: 0.0
};
const DEFAULT_CHAR_TRANSFORM = JSON.parse(JSON.stringify(charTransformConfig));

// ── Bone role classification (posture/spread sliders) ───────────────────────
// Normalized like merge_api's aliasNorm so CC/AccuRig, UE, Unity, Biped and
// Rigify names classify the same as Mixamo ones.
function boneRoleNorm(name) {
  let n = (name || '').toLowerCase();
  if (n.includes(':')) n = n.split(':').pop();
  n = n.replace(/_\d+$/, ''); // BJS numeric suffix (Hips_66) + spine_01 → spine (covered by sets)
  n = n.replace(/^j_?bip_?c_?/, '').replace(/^j_?bip_?([lr])_?/, '$1_');
  n = n.replace(/^(valvebiped\.?bip\d+|cc_base|mixamorig\d*|armature|bip\d+|biped|def|root|gltf_created_\d+)[:_\-. ]+/, '');
  n = n.replace(/^mixamorig\d*/, '');
  n = n.replace(/\.([lr])$/, '$1');
  return n.replace(/[:_\-.\s]/g, '');
}

function resolveAutoRigBone(name, jointSources, nodeByName, nodeByNorm) {
  const sourceName = jointSources?.[name];
  // Creature joints end in a number of their own (LeftLeg1_2). The norm drops
  // one numeric suffix, so it gets a spare one to drop.
  return (sourceName && (nodeByName.get(sourceName) || nodeByNorm.get(boneRoleNorm(sourceName))))
    || nodeByName.get(name) || nodeByNorm.get(boneRoleNorm(`${name}_0`));
}

const BONE_ROLE_SETS = {
  // Clavicle bones get their own role so Shoulder Raise can target them alone;
  // they still receive arm spread/splay (see boneOffsetObserver switch).
  shoulderL: new Set(['leftshoulder', 'leftcollar', 'claviclel', 'lclavicle', 'shoulderl', 'lshoulder', 'collarl']),
  shoulderR: new Set(['rightshoulder', 'rightcollar', 'clavicler', 'rclavicle', 'shoulderr', 'rshoulder', 'collarr']),
  armL: new Set(['leftarm', 'leftupperarm', 'upperarml', 'lupperarm', 'arml', 'larm']),
  armR: new Set(['rightarm', 'rightupperarm', 'upperarmr', 'rupperarm', 'armr', 'rarm']),
  legL: new Set(['leftupleg', 'leftupperleg', 'thighl', 'lthigh', 'upperlegl', 'leftthigh', 'hipl', 'lleg']),
  legR: new Set(['rightupleg', 'rightupperleg', 'thighr', 'rthigh', 'upperlegr', 'rightthigh', 'hipr', 'rleg']),
  spine: new Set(['spine', 'spine1', 'spine2', 'spine3', 'spine01', 'spine02', 'spine03',
    'waist', 'chest', 'upperchest', 'lowerback']),
  hips: new Set(['hips', 'hip', 'pelvis']),
};

function boneRole(name) {
  const n = boneRoleNorm(name);
  if (/(thumb|index|middle|mid|ring|pinky|little)/.test(n)) {
    // Four-node Mixamo chains use *4 as a terminal/end marker, not a phalanx.
    if (/(?:thumb|index|middle|mid|ring|pinky|little)4$/.test(n)) return null;
    // boneRoleNorm removes CC_Base_/Mixamo/etc., leaving CC fingers as
    // lindex1/rindex1 and canonical fingers as lefthandindex1.
    if (n.startsWith('left') || /^l(?:thumb|index|middle|mid|ring|pinky|little)/.test(n) || n.endsWith('l')) return 'fingerL';
    if (n.startsWith('right') || /^r(?:thumb|index|middle|mid|ring|pinky|little)/.test(n) || n.endsWith('r')) return 'fingerR';
  }
  for (const [role, set] of Object.entries(BONE_ROLE_SETS)) {
    if (set.has(n)) return role;
  }
  return null;
}

function fingerCurlFactor(name) {
  const raw = (name || '').toLowerCase().replace(/[:_\-.\s]/g, '');
  const match = raw.match(/(?:thumb|index|middle|ring|pinky|little)0?([123])/);
  if (!match) return 1;
  const isThumb = raw.includes('thumb');
  if (isThumb) {
    // Thumb1 is the metacarpal/opposition base. Closing starts at the actual
    // thumb phalanges (Thumb2/Thumb3), otherwise the whole thumb leaves its socket.
    return { 1: 0, 2: -0.36, 3: -0.32 }[match[1]] ?? 0;
  }
  // Distal correction stays deliberately subtle: enough to release a fist,
  // without making fingertips hyperextend or visibly detach from the arc.
  return { 1: 0.28, 2: 0.48, 3: 0.36 }[match[1]] ?? 0.4;
}

// ═══════════════════════════════════════════════════════════
// PREFERENCES
// ═══════════════════════════════════════════════════════════
function loadPreferences() {
  try {
    const mappings = localStorage.getItem('builder_anim_mappings');
    if (mappings) savedAnimMappings = JSON.parse(mappings);
    const keys = localStorage.getItem('builder_key_bindings');
    if (keys) keyBindings = Object.assign({}, DEFAULT_KEY_BINDINGS, JSON.parse(keys));
    const physics = localStorage.getItem('builder_physics_config');
    if (physics) physicsConfig = Object.assign({}, DEFAULT_PHYSICS_CONFIG, JSON.parse(physics));
    const customs = localStorage.getItem('builder_custom_animations');
    if (customs) customAnimations = JSON.parse(customs);
    const events = localStorage.getItem('builder_animation_events');
    if (events) animationEvents = JSON.parse(events);

    const savedPlayParticles = localStorage.getItem('play-particles');
    if (savedPlayParticles !== null) {
      physicsConfig.PLAY_PARTICLES = savedPlayParticles === 'true';
    }
  } catch (e) { console.error('Failed to load preferences', e); }
}

function savePreferences() {
  try {
    localStorage.setItem('builder_anim_mappings', JSON.stringify({ ...savedAnimMappings, ...animMappings }, (key, value) => (key === 'wanted' ? undefined : value)));
    localStorage.setItem('builder_key_bindings', JSON.stringify(keyBindings));
    localStorage.setItem('builder_physics_config', JSON.stringify(physicsConfig));
    localStorage.setItem('builder_custom_animations', JSON.stringify(customAnimations));
    localStorage.setItem('builder_animation_events', JSON.stringify(animationEvents));
    localStorage.setItem('builder_controller_preset', activeControllerPreset);
  } catch (e) { console.error('Failed to save preferences', e); }
}

// ═══════════════════════════════════════════════════════════
// CHARACTER TRANSFORMS (SCALE & PIVOT)
// ═══════════════════════════════════════════════════════════
function applyLiveTransformations() {
  if (!activeCharacter || !activeCharacter.charTransformWrapper) return;

  const sx = charTransformConfig.SCALE_X;
  const sy = charTransformConfig.SCALE_Y;
  const sz = charTransformConfig.SCALE_Z;

  const px = charTransformConfig.PIVOT_X;
  const py = charTransformConfig.PIVOT_Y;
  const pz = charTransformConfig.PIVOT_Z;

  // Scale the capsule mesh itself; the wrapper (child of the capsule) is counter-scaled
  // so the character's final world scale stays (sx, sy, sz)
  const capsule = activeCharacter.playerCapsule;
  const widthScale = Math.max(sx, sz);
  capsule.scaling.set(widthScale, sy, widthScale);

  activeCharacter.charTransformWrapper.scaling.set(sx / widthScale, 1, sz / widthScale);

  // Visual root offset in capsule-local space (capsule scaling multiplies it back to world units)
  activeCharacter.charTransformWrapper.position.set(-px * sx / widthScale, -py, -pz * sz / widthScale);

  // Collision ellipsoid is in absolute units — not affected by mesh scaling, set explicitly
  if (capsule.ellipsoid) {
    capsule.ellipsoid.set(0.46 * widthScale, 0.96 * sy, 0.46 * widthScale);
  }
  // Keep controller stand/crouch heights in sync so its per-frame ellipsoid lerp targets the scaled size
  const ctrl = activeCharacter.charCtrl;
  if (ctrl) {
    ctrl._standEllipsoidY = 0.96 * sy;
    ctrl._standEllipsoidWidth = 0.46 * widthScale;
    ctrl._crouchEllipsoidY = 0.55 * sy;
    ctrl._capScaleY = sy;
    ctrl._capScaleW = widthScale;
    ctrl._syncDustEmitter?.();

    // Adapt camera settings dynamically to character scale
    if (ctrl._baseCamFollowDist === undefined) {
      ctrl._baseCamFollowDist = ctrl.CAM_FOLLOW_DIST / (ctrl._lastAppliedScaleY || 1.0);
    }
    ctrl.CAM_FOLLOW_DIST = ctrl._baseCamFollowDist * sy;
    if (window.physicsConfig) {
      window.physicsConfig.CAM_FOLLOW_DIST = ctrl.CAM_FOLLOW_DIST;
    }

    if (camera) {
      camera.lowerRadiusLimit = 2 * sy;
      camera.upperRadiusLimit = 20 * sy;
      camera.radius = Math.max(camera.lowerRadiusLimit, Math.min(camera.upperRadiusLimit, ctrl.CAM_FOLLOW_DIST));

      camera.wheelPrecision = 55 / sy;
      camera.pinchPrecision = 55 / sy;
      if (camera.inputs && camera.inputs.attached) {
        const mw = camera.inputs.attached.mousewheel || camera.inputs.attached.mouseWheel;
        if (mw) {
          mw.wheelPrecision = 55 / sy;
          if (mw.wheelPrecisionY !== undefined) mw.wheelPrecisionY = 55 / sy;
          if (mw.wheelPrecisionX !== undefined) mw.wheelPrecisionX = 55 / sy;
          if (mw.wheelPrecisionZ !== undefined) mw.wheelPrecisionZ = 55 / sy;
        }
        const ptrs = camera.inputs.attached.pointers || camera.inputs.attached.pointersInput;
        if (ptrs) {
          ptrs.pinchPrecision = 55 / sy;
        }
      }
      camera.panningSensibility = 1000 / sy;
      camera.angularSensibilityX = (ctrl._originalSensibilityX || 1000) / sy;
      camera.angularSensibilityY = (camera.angularSensibilityY || 1000) / sy;
    }

    // Sync camera distance HUD slider limits and value
    const distSlider = document.getElementById('slider-cam-dist');
    const distVal = document.getElementById('slider-cam-dist-val');
    if (distSlider) {
      distSlider.min = 2 * sy;
      distSlider.max = 15 * sy;
      distSlider.step = 0.1 * sy;
      distSlider.value = ctrl.CAM_FOLLOW_DIST;
    }
    if (distVal) {
      distVal.textContent = ctrl.CAM_FOLLOW_DIST.toFixed(1) + 'm';
    }

    ctrl._lastAppliedScaleY = sy;

    // Update Havok physics shapes dynamically if enabled
    if (ctrl.usePhysics && ctrl.physicsBody) {
      if (ctrl._standShape) ctrl._standShape.dispose();
      if (ctrl._crouchShape) ctrl._crouchShape.dispose();

      const physScaleY = sy;
      const physScaleW = widthScale;

      const standStart = new BABYLON.Vector3(0, -0.55 * physScaleY, 0);
      const standEnd = new BABYLON.Vector3(0, 0.55 * physScaleY, 0);
      ctrl._standShape = new BABYLON.PhysicsShapeCapsule(standStart, standEnd, 0.46 * physScaleW, scene);

      const crouchStart = new BABYLON.Vector3(0, -0.55 * physScaleY, 0);
      const crouchEnd = new BABYLON.Vector3(0, -0.15 * physScaleY, 0);
      ctrl._crouchShape = new BABYLON.PhysicsShapeCapsule(crouchStart, crouchEnd, 0.46 * physScaleW, scene);

      ctrl._standShape.material = { friction: 0, restitution: 0 };
      ctrl._crouchShape.material = { friction: 0, restitution: 0 };

      const isTempStandingAction = ctrl._isInAction() && (ctrl.state === 'SPELL_ENTER' || ctrl.state === 'SPELL_SHOOT' || ctrl.state === 'SPELL_EXIT' || ctrl.state === 'INTERACT');
      const useCrouchHeight = (ctrl.crouching && !isTempStandingAction) || ctrl.state === 'ROLL';
      ctrl.physicsBody.shape = useCrouchHeight ? ctrl._crouchShape : ctrl._standShape;

      ctrl.physicsBody.setMassProperties({
        mass: 1,
        inertia: new BABYLON.Vector3(0, 0, 0)
      });
    }
  }
}

function syncCharTransformToUI() {
  const setSlider = (id, val, suffix = '') => {
    const el = document.getElementById(id);
    const valEl = document.getElementById('val-' + id.substring(7));
    if (el) {
      const min = parseFloat(el.min);
      const max = parseFloat(el.max);
      if (val < min) {
        el.min = id.includes('scale')
          ? Math.max(0.001, Math.floor(val * 1000) / 1000).toString()
          : (Math.floor(val * 2) / 2).toString();
      }
      if (val > max) el.max = (Math.ceil(val * 2) / 2).toString();
      el.value = val;
    }
    if (valEl) {
      valEl.textContent = suffix === '°' ? val.toFixed(1) + suffix : val.toFixed(2) + suffix;
    }
  };

  const uniformToggle = document.getElementById('toggle-uniform-scale');
  if (uniformToggle) uniformToggle.checked = charTransformConfig.UNIFORM_SCALE;

  const groupUniform = document.getElementById('group-scale-uniform');
  const groupXyz = document.getElementById('group-scale-xyz');

  if (charTransformConfig.UNIFORM_SCALE) {
    if (groupUniform) groupUniform.style.display = 'block';
    if (groupXyz) groupXyz.style.display = 'none';
  } else {
    if (groupUniform) groupUniform.style.display = 'none';
    if (groupXyz) groupXyz.style.display = 'block';
  }

  setSlider('slider-scale-uniform', charTransformConfig.SCALE_UNIFORM, 'x');
  setSlider('slider-scale-x', charTransformConfig.SCALE_X, 'x');
  setSlider('slider-scale-y', charTransformConfig.SCALE_Y, 'x');
  setSlider('slider-scale-z', charTransformConfig.SCALE_Z, 'x');
  setSlider('slider-pivot-x', charTransformConfig.PIVOT_X, 'm');
  setSlider('slider-pivot-y', charTransformConfig.PIVOT_Y, 'm');
  setSlider('slider-pivot-z', charTransformConfig.PIVOT_Z, 'm');
  setSlider('slider-arm-spread', charTransformConfig.ARM_SPREAD_ANGLE, '°');
  setSlider('slider-arm-splay', charTransformConfig.ARM_SPLAY_ANGLE, '°');
  setSlider('slider-shoulder-raise', charTransformConfig.SHOULDER_RAISE_ANGLE, '°');
  setSlider('slider-leg-spread', charTransformConfig.LEG_SPREAD_ANGLE, '°');
  setSlider('slider-spine-straighten', charTransformConfig.SPINE_STRAIGHTEN_ANGLE, '°');
  setSlider('slider-hips-tilt', charTransformConfig.HIPS_TILT_ANGLE, '°');
  setSlider('slider-hands-open-close', charTransformConfig.HANDS_OPEN_CLOSE, '°');
}

function resetCharacterTransform() {
  charTransformConfig = JSON.parse(JSON.stringify(DEFAULT_CHAR_TRANSFORM));

  // Reset slider min/max ranges to default
  const sU = document.getElementById('slider-scale-uniform');
  const sX = document.getElementById('slider-scale-x');
  const sY = document.getElementById('slider-scale-y');
  const sZ = document.getElementById('slider-scale-z');
  if (sU) { sU.min = "0.01"; sU.max = "5.0"; }
  if (sX) { sX.min = "0.01"; sX.max = "5.0"; }
  if (sY) { sY.min = "0.01"; sY.max = "5.0"; }
  if (sZ) { sZ.min = "0.01"; sZ.max = "5.0"; }

  const pX = document.getElementById('slider-pivot-x');
  const pY = document.getElementById('slider-pivot-y');
  const pZ = document.getElementById('slider-pivot-z');
  if (pX) { pX.min = "-2.0"; pX.max = "2.0"; }
  if (pY) { pY.min = "-2.0"; pY.max = "2.0"; }
  if (pZ) { pZ.min = "-2.0"; pZ.max = "2.0"; }

  const armS = document.getElementById('slider-arm-spread');
  const armSplay = document.getElementById('slider-arm-splay');
  const shoulderR = document.getElementById('slider-shoulder-raise');
  const legS = document.getElementById('slider-leg-spread');
  const spineS = document.getElementById('slider-spine-straighten');
  const hipsT = document.getElementById('slider-hips-tilt');
  const handsOC = document.getElementById('slider-hands-open-close');
  if (armS) { armS.min = "-10"; armS.max = "10"; }
  if (armSplay) { armSplay.min = "-30"; armSplay.max = "30"; }
  if (shoulderR) { shoulderR.min = "-15"; shoulderR.max = "15"; }
  if (legS) { legS.min = "-10"; legS.max = "10"; }
  if (spineS) { spineS.min = "-30"; spineS.max = "30"; }
  if (hipsT) { hipsT.min = "-30"; hipsT.max = "30"; }
  if (handsOC) { handsOC.min = "-10"; handsOC.max = "45"; }

  syncCharTransformToUI();
  applyLiveTransformations();
  savePreferences();
  updateExportCode();
}

function setupCharTransformControls() {
  const uniformToggle = document.getElementById('toggle-uniform-scale');
  const uniformSlider = document.getElementById('slider-scale-uniform');
  const scaleXSlider = document.getElementById('slider-scale-x');
  const scaleYSlider = document.getElementById('slider-scale-y');
  const scaleZSlider = document.getElementById('slider-scale-z');
  const pivotXSlider = document.getElementById('slider-pivot-x');
  const pivotYSlider = document.getElementById('slider-pivot-y');
  const pivotZSlider = document.getElementById('slider-pivot-z');
  const armSpreadSlider = document.getElementById('slider-arm-spread');
  const armSplaySlider = document.getElementById('slider-arm-splay');
  const shoulderRaiseSlider = document.getElementById('slider-shoulder-raise');
  const legSpreadSlider = document.getElementById('slider-leg-spread');
  const spineStraightenSlider = document.getElementById('slider-spine-straighten');
  const hipsTiltSlider = document.getElementById('slider-hips-tilt');
  const handsOpenCloseSlider = document.getElementById('slider-hands-open-close');
  const resetBtn = document.getElementById('btn-reset-transform');
  const pivotGroundBtn = document.getElementById('btn-pivot-ground');

  const onSliderChange = () => {
    charTransformConfig.UNIFORM_SCALE = uniformToggle ? uniformToggle.checked : true;
    charTransformConfig.SCALE_UNIFORM = uniformSlider ? parseFloat(uniformSlider.value) : 1.0;

    if (charTransformConfig.UNIFORM_SCALE) {
      charTransformConfig.SCALE_X = charTransformConfig.SCALE_UNIFORM;
      charTransformConfig.SCALE_Y = charTransformConfig.SCALE_UNIFORM;
      charTransformConfig.SCALE_Z = charTransformConfig.SCALE_UNIFORM;

      // Sync XYZ sliders internally
      if (scaleXSlider) scaleXSlider.value = charTransformConfig.SCALE_UNIFORM;
      if (scaleYSlider) scaleYSlider.value = charTransformConfig.SCALE_UNIFORM;
      if (scaleZSlider) scaleZSlider.value = charTransformConfig.SCALE_UNIFORM;
    } else {
      charTransformConfig.SCALE_X = scaleXSlider ? parseFloat(scaleXSlider.value) : 1.0;
      charTransformConfig.SCALE_Y = scaleYSlider ? parseFloat(scaleYSlider.value) : 1.0;
      charTransformConfig.SCALE_Z = scaleZSlider ? parseFloat(scaleZSlider.value) : 1.0;
    }

    charTransformConfig.PIVOT_X = pivotXSlider ? parseFloat(pivotXSlider.value) : 0.0;
    charTransformConfig.PIVOT_Y = pivotYSlider ? parseFloat(pivotYSlider.value) : 0.0;
    charTransformConfig.PIVOT_Z = pivotZSlider ? parseFloat(pivotZSlider.value) : 0.0;
    charTransformConfig.ARM_SPREAD_ANGLE = armSpreadSlider ? parseFloat(armSpreadSlider.value) : 0.0;
    charTransformConfig.ARM_SPLAY_ANGLE = armSplaySlider ? parseFloat(armSplaySlider.value) : 0.0;
    charTransformConfig.SHOULDER_RAISE_ANGLE = shoulderRaiseSlider ? parseFloat(shoulderRaiseSlider.value) : 0.0;
    charTransformConfig.LEG_SPREAD_ANGLE = legSpreadSlider ? parseFloat(legSpreadSlider.value) : 0.0;
    charTransformConfig.SPINE_STRAIGHTEN_ANGLE = spineStraightenSlider ? parseFloat(spineStraightenSlider.value) : 0.0;
    charTransformConfig.HIPS_TILT_ANGLE = hipsTiltSlider ? parseFloat(hipsTiltSlider.value) : 0.0;
    charTransformConfig.HANDS_OPEN_CLOSE = handsOpenCloseSlider ? parseFloat(handsOpenCloseSlider.value) : 0.0;

    syncCharTransformToUI();
    applyLiveTransformations();
    savePreferences();
    updateExportCode();
  };

  uniformToggle?.addEventListener('change', onSliderChange);
  uniformSlider?.addEventListener('input', onSliderChange);
  scaleXSlider?.addEventListener('input', onSliderChange);
  scaleYSlider?.addEventListener('input', onSliderChange);
  scaleZSlider?.addEventListener('input', onSliderChange);
  pivotXSlider?.addEventListener('input', onSliderChange);
  pivotYSlider?.addEventListener('input', onSliderChange);
  pivotZSlider?.addEventListener('input', onSliderChange);
  armSpreadSlider?.addEventListener('input', onSliderChange);
  armSplaySlider?.addEventListener('input', onSliderChange);
  shoulderRaiseSlider?.addEventListener('input', onSliderChange);
  legSpreadSlider?.addEventListener('input', onSliderChange);
  spineStraightenSlider?.addEventListener('input', onSliderChange);
  hipsTiltSlider?.addEventListener('input', onSliderChange);
  handsOpenCloseSlider?.addEventListener('input', onSliderChange);

  resetBtn?.addEventListener('click', () => {
    resetCharacterTransform();
  });

  pivotGroundBtn?.addEventListener('click', () => {
    if (!activeCharacter || !activeCharacter.charRoot) {
      showToast('No character loaded!', true);
      return;
    }

    // Prefer toebase bone world Y as ground reference so toes land flat at y=0.
    // Fallback to bounding box minimum (heel) if no toe bones found.
    let groundY = null;
    if (scene.skeletons && scene.skeletons.length) {
      scene.skeletons.forEach(skel => {
        skel.bones.forEach(bone => {
          const name = (bone.name || '').toLowerCase();
          if (!name.includes('toe')) return;
          const node = bone.getTransformNode();
          if (!node) return;
          node.computeWorldMatrix(true);
          const wp = BABYLON.Vector3.TransformCoordinates(BABYLON.Vector3.Zero(), node.getWorldMatrix());
          if (groundY === null || wp.y < groundY) groundY = wp.y;
        });
      });
    }

    if (groundY === null) {
      activeCharacter.rawMeshes.forEach(mesh => {
        if (mesh.name === 'playerCapsuleBuilder') return;
        if (!mesh.getBoundingInfo || !mesh.geometry) return;
        mesh.computeWorldMatrix(true);
        const worldMin = mesh.getBoundingInfo().boundingBox.minimumWorld;
        if (groundY === null || worldMin.y < groundY) groundY = worldMin.y;
      });
    }

    if (groundY === null) {
      showToast('Could not calculate ground level.', true);
      return;
    }

    // Shift wrapper.y up by -groundY to land reference point at y=0
    // wrapper.y = -0.97*(1-sy) - py*sy → changing py by delta shifts wrapper by -delta*sy
    // Need wrapper to increase by -groundY → delta = groundY / sy
    const sy = charTransformConfig.SCALE_Y;
    charTransformConfig.PIVOT_Y = charTransformConfig.PIVOT_Y + groundY / sy;
    charTransformConfig.PIVOT_X = 0;
    charTransformConfig.PIVOT_Z = 0;

    syncCharTransformToUI();
    applyLiveTransformations();
    savePreferences();
    updateExportCode();

    showToast(`Pivot adjusted — feet at ground level.`);
  });
}

function getMergeOptions(extra = {}) {
  return {
    SCALE_X: charTransformConfig.SCALE_X,
    SCALE_Y: charTransformConfig.SCALE_Y,
    SCALE_Z: charTransformConfig.SCALE_Z,
    PIVOT_X: charTransformConfig.PIVOT_X,
    PIVOT_Y: charTransformConfig.PIVOT_Y,
    PIVOT_Z: charTransformConfig.PIVOT_Z,
    ARM_SPREAD_ANGLE: charTransformConfig.ARM_SPREAD_ANGLE,
    ARM_SPLAY_ANGLE: charTransformConfig.ARM_SPLAY_ANGLE,
    SHOULDER_RAISE_ANGLE: charTransformConfig.SHOULDER_RAISE_ANGLE,
    LEG_SPREAD_ANGLE: charTransformConfig.LEG_SPREAD_ANGLE,
    SPINE_STRAIGHTEN_ANGLE: charTransformConfig.SPINE_STRAIGHTEN_ANGLE,
    HIPS_TILT_ANGLE: charTransformConfig.HIPS_TILT_ANGLE,
    HANDS_OPEN_CLOSE: charTransformConfig.HANDS_OPEN_CLOSE,
    ...(Object.keys(boneMapOverrides).length ? { boneMapOverrides: { ...boneMapOverrides } } : {}),
    ...(deletedAnimationNames.size ? { excludeAnimationNames: [...deletedAnimationNames] } : {}),
    removeExistingAnimations: true,
    ...extra
  };
}

// ═══════════════════════════════════════════════════════════
// INITIALIZATION
// ═══════════════════════════════════════════════════════════
window.addEventListener('DOMContentLoaded', async () => {
  loadPreferences();
  setupInterfaceMode();
  setupTabs();
  setupAccessibility();
  setupCollapsibles();

  // Show initial loader status
  showLoading('Initializing Babylon.js scene…');
  setLoaderStep('init', 'active');

  initBabylonScene();
  setLoaderStep('init', 'completed');

  setupSidebarControls();
  syncPhysicsConfigToUI();
  setupCharTransformControls();
  syncCharTransformToUI();
  setupAutoRigControls();
  setupDragAndDrop();

  // Await server ping BEFORE loading default character so isServerAvailable is set
  await pingServer();

  // Patch CharCtrl to support custom triggers and prevent input while typing
  if (typeof CharCtrl !== 'undefined') {
    const originalIsPressed = CharCtrl.prototype._isPressed;
    CharCtrl.prototype._isPressed = function (action) {
      const activeEl = document.activeElement;
      const isTyping = activeEl && (
        activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT' || activeEl.tagName === 'TEXTAREA'
      );
      if (isTyping || activeCatcherAction !== null || autoRigState) return false;
      return originalIsPressed.call(this, action);
    };

    const originalKeyDown = CharCtrl.prototype._keyDown;
    CharCtrl.prototype._keyDown = function (code) {
      const activeEl = document.activeElement;
      const isTyping = activeEl && (
        activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT' || activeEl.tagName === 'TEXTAREA'
      );
      // Rig adjust mode: ignore all controller keys — skeleton must stay in T-pose
      if (isTyping || activeCatcherAction !== null || autoRigState) { this.keys = {}; return; }
      this._previewAnim = null; // Any controller key ends the clip preview
      this._previewLocoSpeed = null;

      originalKeyDown.call(this, code);
    };

    const originalUpdateLocoAnim = CharCtrl.prototype._updateLocoAnim;
    CharCtrl.prototype._updateLocoAnim = function (hasMove, sprint, backward, blend = 0.35) {
      if (hasMove) {
        this._previewAnim = null;
        this._previewLocoSpeed = null;
      }
      // Locomotion preview (test lab Idle/Walk/Sprint): drive the real blend
      // tree with a pinned speed. Playing the loop clips directly while the
      // blend tree also weights them double-drives the skeleton and deforms it.
      if (this._previewLocoSpeed != null) {
        this.anim.play('Locomotion', true, 0.25);
        this.anim.g.get('Locomotion')?.updateSpeed(this._previewLocoSpeed);
        return;
      }
      if (this._previewAnim) {
        this.anim.play(this._previewAnim, true, 0.15);
        return;
      }
      originalUpdateLocoAnim.call(this, hasMove, sprint, backward, blend);
    };

    // A clip is judged from any side: while one is previewed the camera orbits
    // freely, and glides back behind the character when play resumes.
    const originalCameraLock = CharCtrl.prototype._updateCameraLock;
    CharCtrl.prototype._updateCameraLock = function () {
      const cam = this.camera;
      if (cam && (this._previewAnim || this._previewLocoSpeed != null)) {
        this._previewCam = true;
        this._lastCameraAlpha = cam.alpha;
        this._lastCameraBeta = cam.beta;
        return;
      }
      if (!cam || !this._previewCam) { originalCameraLock.call(this); return; }
      scene.stopAnimation(cam);
      const { radius, beta } = cam;
      originalCameraLock.call(this);
      const dr = cam.radius - radius, db = cam.beta - beta;
      if (this._pointerDragging || Math.abs(dr) + Math.abs(db) < 0.02) { this._previewCam = false; return; }
      cam.radius = radius + dr * 0.14;
      cam.beta = beta + db * 0.14;
    };
  }

  loadDefaultCharacter();
});

// ── Tab management ────────────────────────────────────────
function setupTabs() {
  const nav = document.querySelector('.tabs-nav');
  const tabs = [...document.querySelectorAll('.tab-btn')];
  const panels = [...document.querySelectorAll('.tab-panel')];
  nav?.setAttribute('role', 'tablist');
  nav?.setAttribute('aria-label', 'Builder workflow');
  const activate = (tab, focus = false) => {
    tabs.forEach(t => {
      const active = t === tab;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', String(active));
      t.tabIndex = active ? 0 : -1;
    });
    panels.forEach(p => p.classList.remove('active'));
    const target = document.getElementById(`panel-${tab.dataset.tab}`);
    if (target) target.classList.add('active');
    tab.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    if (focus) tab.focus();
  };
  tabs.forEach(tab => {
    const panel = document.getElementById(`panel-${tab.dataset.tab}`);
    tab.setAttribute('role', 'tab');
    tab.id = tab.id || `tab-${tab.dataset.tab}`;
    tab.setAttribute('aria-controls', panel?.id || '');
    tab.setAttribute('aria-selected', String(tab.classList.contains('active')));
    tab.tabIndex = tab.classList.contains('active') ? 0 : -1;
    if (panel) {
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tab.id);
    }
    tab.addEventListener('click', () => activate(tab));
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const current = tabs.indexOf(tab);
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? tabs.length - 1
          : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      activate(tabs[next], true);
    });
  });
}

function setupAccessibility() {
  const humanize = value => String(value || 'control')
    .replace(/^(slider|toggle|input|select|btn)-/, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, letter => letter.toUpperCase());
  const labelControls = root => {
    const controls = root.matches?.('input, select, textarea, button') ? [root] : [...root.querySelectorAll?.('input, select, textarea, button') || []];
    controls.forEach(control => {
      if (control.getAttribute('aria-label') || control.getAttribute('aria-labelledby') || control.closest('label')) return;
      const explicit = control.id && document.querySelector(`label[for="${CSS.escape(control.id)}"]`);
      if (explicit) return;
      const group = control.closest('.control-group, .setting-row, .mapping-row, .slider-row, .field-row, .settings-section');
      const nearby = group?.querySelector('.control-label, .setting-label, .mapping-label, h4, h5, label');
      const label = nearby?.textContent?.trim() || control.title || control.placeholder || humanize(control.id || control.name || control.type);
      control.setAttribute('aria-label', label.slice(0, 160));
    });
    const ranges = root.matches?.('input[type="range"]') ? [root] : [...root.querySelectorAll?.('input[type="range"]') || []];
    ranges.forEach(range => {
      const update = () => range.setAttribute('aria-valuetext', String(range.value));
      if (!range.dataset.a11yBound) {
        range.dataset.a11yBound = 'true';
        range.addEventListener('input', update);
      }
      update();
    });
  };
  labelControls(document.body);
  new MutationObserver(records => records.forEach(record => record.addedNodes.forEach(node => {
    if (node.nodeType === Node.ELEMENT_NODE) labelControls(node);
  }))).observe(document.body, { childList: true, subtree: true });

  const toast = document.getElementById('toast');
  if (toast) { toast.setAttribute('role', 'status'); toast.setAttribute('aria-live', 'polite'); }
  const loading = document.getElementById('loading-status-text');
  if (loading) { loading.setAttribute('role', 'status'); loading.setAttribute('aria-live', 'polite'); }
  const overlay = document.getElementById('loading-overlay');
  if (overlay) overlay.setAttribute('aria-busy', 'false');
  const canvas = document.getElementById('c');
  if (canvas) canvas.setAttribute('aria-label', 'Interactive 3D character preview');
}

// ── Collapsible sections ──────────────────────────────────
function setupCollapsibles() {
  document.querySelectorAll('.collapsible-header').forEach(header => {
    if (header._hasCollapsibleListener) return;
    header._hasCollapsibleListener = true;
    const initialContent = document.getElementById(header.dataset.target);
    header.setAttribute('aria-expanded', String(!initialContent?.classList.contains('collapsed')));
    header.setAttribute('role', 'button');
    header.tabIndex = 0;
    header.addEventListener('click', () => {
      const targetId = header.dataset.target;
      const content = document.getElementById(targetId);
      const chevron = header.querySelector('.chevron');
      if (!content) return;
      const isOpen = content.classList.toggle('collapsed');
      if (chevron) chevron.textContent = isOpen ? '▸' : '▾';
      header.setAttribute('aria-expanded', String(!isOpen));
    });
    header.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); header.click(); }
    });
  });
}

function syncPhysicsConfigToUI() {
  const setSlider = (id, val, suffix = '') => {
    const el = document.getElementById(id);
    const valEl = document.getElementById(id + '-val');
    if (el) el.value = val;
    if (valEl) valEl.textContent = val + suffix;
  };
  const setCheckbox = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.checked = val;
  };

  setSlider('slider-grav', physicsConfig.GRAV);
  setSlider('slider-jump-pwr', physicsConfig.JUMP_PWR);
  setSlider('slider-speed-walk', physicsConfig.SPD_WALK);
  setSlider('slider-speed-sprint', physicsConfig.SPD_SPRINT);
  setSlider('slider-accel', physicsConfig.ACCEL);
  setSlider('slider-decel', physicsConfig.DECEL);
  setSlider('slider-rot', physicsConfig.ROT_SPD);
  setSlider('slider-speed-mult', physicsConfig.SPEED_MULTIPLIER, 'x');
  setSlider('slider-cam-dist', physicsConfig.CAM_FOLLOW_DIST, 'm');
  setSlider('slider-fov-max', physicsConfig.DYNAMIC_FOV_MAX);
  setSlider('slider-cam-tilt', physicsConfig.CAM_TILT_AMOUNT);

  const pitchDeg = Math.round(physicsConfig.CAM_FOLLOW_PITCH * 180 / Math.PI);
  setSlider('slider-cam-pitch', pitchDeg, '°');

  setCheckbox('toggle-cam-follow-lock', physicsConfig.CAM_FOLLOW_LOCK);
  setCheckbox('toggle-cam-lock-pitch', physicsConfig.CAM_LOCK_PITCH);
  setCheckbox('toggle-head-look', physicsConfig.HEAD_LOOK);
  setCheckbox('toggle-stride-matching', physicsConfig.STRIDE_MATCHING !== false);
  setCheckbox('toggle-upper-body-actions', physicsConfig.UPPER_BODY_ACTIONS === true);
  setCheckbox('toggle-joystick-lock-x', physicsConfig.JOYSTICK_LOCK_X);
  setCheckbox('toggle-dynamic-fov', physicsConfig.DYNAMIC_FOV);
  setCheckbox('toggle-cam-tilt', physicsConfig.CAM_TILT);
  setCheckbox('toggle-double-jump', physicsConfig.DOUBLE_JUMP_ENABLED);
  setCheckbox('toggle-air-control', physicsConfig.AIR_CONTROL);
  setCheckbox('toggle-particles', physicsConfig.PLAY_PARTICLES);
}

// ═══════════════════════════════════════════════════════════
// SERVER HEALTH CHECK
// ═══════════════════════════════════════════════════════════
function applyPhysicsConfigToActiveController() {
  if (!activeCharacter?.charCtrl) return;
  Object.keys(physicsConfig).forEach(key => {
    if (key === 'PLAY_PARTICLES') activeCharacter.charCtrl.playParticles(physicsConfig.PLAY_PARTICLES);
    else activeCharacter.charCtrl[key] = physicsConfig[key];
  });
}

function renderControllerPresets() {
  const grid = document.getElementById('controller-presets');
  if (!grid) return;
  grid.innerHTML = CONTROLLER_PRESETS.map(preset => `
    <button class="preset-card ${preset.id === activeControllerPreset ? 'active' : ''}" data-preset="${escapeHtml(preset.id)}">
      <strong>${escapeHtml(preset.name)}</strong>
      <p>${escapeHtml(preset.description)}</p>
      <span class="preset-tags">
        ${preset.tags.map(tag => `<span>${escapeHtml(tag)}</span>`).join('')}
      </span>
    </button>
  `).join('');

  grid.querySelectorAll('.preset-card').forEach(card => {
    card.addEventListener('click', () => applyControllerPreset(card.dataset.preset));
  });
}

function applyControllerPreset(presetId) {
  const preset = CONTROLLER_PRESETS.find(p => p.id === presetId);
  if (!preset) return;
  physicsConfig = { ...physicsConfig, ...preset.config };
  activeControllerPreset = preset.id;
  syncPhysicsConfigToUI();
  applyPhysicsConfigToActiveController();
  renderControllerPresets();
  updateExportCode();
  updateTestLabMetrics();
  showToast(`Applied preset: ${preset.name}`);
}

function activateBuilderTab(tabName) {
  const btn = document.querySelector(`.tab-btn[data-tab="${tabName}"]`);
  if (btn) btn.click();
}

function previewMappedAnimation(key, fallbackState = null) {
  if (!activeCharacter?.charCtrl) {
    showToast('Load a character first.', true);
    return;
  }
  const mapping = animMappings[key];
  const ctrl = activeCharacter.charCtrl;
  if (mapping?.animName && mapping.animName !== 'None') {
    ctrl.state = fallbackState || (window.S ? window.S.IDLE : 'IDLE');
    ctrl._previewLocoSpeed = null;
    // Play the mapped KEY (its own clone with the mapped frame range), not the
    // raw clip — the raw group can be shared with the blend tree loops.
    ctrl._previewAnim = ctrl.anim?.has(key) ? key : mapping.animName;
    showToast(`Preview: ${key}`);
    return;
  }
  if (fallbackState && ctrl._setState) {
    ctrl._previewAnim = null;
    ctrl._previewLocoSpeed = null;
    ctrl._setState(fallbackState);
    showToast(`Preview state: ${fallbackState}`);
  } else {
    showToast(`No mapped animation for ${key}.`, true);
  }
}

function runControllerTestAction(action) {
  if (!activeCharacter?.charCtrl) {
    showToast('Load a character first.', true);
    return;
  }
  const ctrl = activeCharacter.charCtrl;
  const Sx = window.S || {};
  ctrl._previewAnim = null;
  ctrl._previewLocoSpeed = null;

  // Idle/Walk/Sprint drive the real Locomotion blend tree with a pinned speed
  // (exactly what the game does) instead of playing the loop clips directly.
  if (action === 'idle') {
    ctrl.speed = 0;
    ctrl.crouching = false;
    ctrl._previewLocoSpeed = 0;
    ctrl._setState?.(Sx.IDLE || 'IDLE');
    showToast('Preview: Idle (blend tree)');
  } else if (action === 'walk') {
    ctrl.crouching = false;
    ctrl._previewLocoSpeed = ctrl.SPD_WALK || physicsConfig.SPD_WALK;
    ctrl._setState?.(Sx.WALK || 'WALK');
    showToast('Preview: Walk (blend tree)');
  } else if (action === 'sprint') {
    ctrl.crouching = false;
    ctrl._previewLocoSpeed = ctrl.SPD_SPRINT || physicsConfig.SPD_SPRINT;
    ctrl._setState?.(Sx.SPRINT || 'SPRINT');
    showToast('Preview: Sprint (blend tree)');
  } else if (action === 'jump') {
    if (typeof ctrl._jump === 'function') ctrl._jump();
    else previewMappedAnimation('Jump_Start', Sx.JUMP_START || 'JUMP_START');
  } else if (action === 'roll') {
    if (typeof ctrl._roll === 'function') ctrl._roll();
    else previewMappedAnimation('Roll', Sx.ROLL || 'ROLL');
  } else if (action === 'crouch') {
    ctrl.crouching = !ctrl.crouching;
    previewMappedAnimation(ctrl.crouching ? 'Crouch_Idle_Loop' : 'Idle_Loop', ctrl.crouching ? (Sx.CROUCH_IDLE || 'CROUCH_IDLE') : (Sx.IDLE || 'IDLE'));
  }
  updateTestLabMetrics();
}

function applyTestScenario(scenario) {
  activeTestScenario = scenario;
  document.querySelectorAll('.scenario-chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.testScenario === scenario);
  });

  const ctrl = activeCharacter?.charCtrl;
  if (!camera) {
    updateTestLabMetrics();
    return;
  }

  if (scenario === 'studio') {
    if (ctrl) ctrl.CAM_FOLLOW_DIST = physicsConfig.CAM_FOLLOW_DIST;
    camera.radius = 6.5;
    camera.beta = 1.25;
    camera.alpha = -Math.PI / 2;
    runControllerTestAction('idle');
  } else if (scenario === 'motion') {
    if (ctrl) ctrl.CAM_FOLLOW_DIST = 7.5;
    camera.radius = 7.5;
    camera.beta = 1.08;
    runControllerTestAction('sprint');
  } else if (scenario === 'air') {
    if (ctrl) ctrl.CAM_FOLLOW_DIST = 7.0;
    camera.radius = 7.0;
    camera.beta = 1.15;
    runControllerTestAction('jump');
  } else if (scenario === 'close') {
    if (ctrl) ctrl.CAM_FOLLOW_DIST = 3.4;
    camera.radius = 3.4;
    camera.beta = 1.18;
    runControllerTestAction('idle');
  }
  updateTestLabMetrics();
}

function updateTestLabMetrics() {
  const ctrl = activeCharacter?.charCtrl;
  const stateEl = document.getElementById('metric-state');
  const speedEl = document.getElementById('metric-speed');
  const groundedEl = document.getElementById('metric-grounded');
  const presetEl = document.getElementById('metric-preset');
  const animEl = document.getElementById('metric-animation');
  const crouchEl = document.getElementById('metric-crouch');
  const rollEl = document.getElementById('metric-roll');
  const cameraEl = document.getElementById('metric-camera');
  if (stateEl) stateEl.textContent = ctrl?.state || '-';
  if (speedEl) speedEl.textContent = Number(ctrl?.speed || 0).toFixed(2);
  if (groundedEl) groundedEl.textContent = ctrl ? (ctrl.grounded ? 'yes' : 'no') : '-';
  if (presetEl) {
    const preset = CONTROLLER_PRESETS.find(p => p.id === activeControllerPreset);
    presetEl.textContent = preset?.name || activeControllerPreset || '-';
  }
  if (animEl) animEl.textContent = activeCharacter?.animCtrl?.curName || ctrl?._previewAnim || '-';
  if (crouchEl) crouchEl.textContent = ctrl ? (ctrl.crouching ? 'on' : 'off') : '-';
  if (rollEl) rollEl.textContent = ctrl ? (ctrl._rollActive ? 'active' : 'ready') : '-';
  if (cameraEl) cameraEl.textContent = camera ? `${camera.radius.toFixed(1)}m / ${Math.round(camera.beta * 180 / Math.PI)}deg` : '-';
}

function startTestLabMetrics() {
  if (!scene || testLabObserver) return;
  testLabObserver = scene.onBeforeRenderObservable.add(updateTestLabMetrics);
}

function autoFitCharacterScaleFromHealth() {
  const height = Number(skeletonInfo?.health?.metrics?.height);
  if (!Number.isFinite(height) || height <= 0) {
    showToast('No reliable height metric available.', true);
    return;
  }
  const targetHeight = 1.8;
  const scale = Math.max(0.001, Math.min(20, targetHeight / height));
  charTransformConfig.UNIFORM_SCALE = true;
  charTransformConfig.SCALE_UNIFORM = scale;
  charTransformConfig.SCALE_X = scale;
  charTransformConfig.SCALE_Y = scale;
  charTransformConfig.SCALE_Z = scale;
  syncCharTransformToUI();
  applyLiveTransformations();
  updateExportCode();
  showToast(`Visual scale fitted to ${targetHeight.toFixed(1)} units.`);
}

function handleHealthAction(action) {
  if (action === 'autorig') startAutoRigAdjust();
  else if (action === 'animations') activateBuilderTab('animations');
  else if (action === 'physics') activateBuilderTab('physics');
  else if (action === 'scale') {
    activateBuilderTab('model');
    autoFitCharacterScaleFromHealth();
  }
}

async function pingServer() {
  const badge = document.getElementById('server-badge');
  const badgeLabel = document.getElementById('server-badge-label');
  const offlineWarn = document.getElementById('server-offline-warn');

  try {
    const res = await fetch('/api/health', { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      isServerAvailable = true;
      badge.className = 'server-badge online';
      badgeLabel.textContent = 'Server ✓';
      if (offlineWarn) offlineWarn.style.display = 'none';
      const offlineBanner = document.getElementById('server-offline-banner');
      if (offlineBanner) offlineBanner.style.display = 'none';
      syncOfflineUI(true);
      return;
    }
  } catch (_) { }

  isServerAvailable = false;
  badge.className = 'server-badge offline';
  badgeLabel.textContent = 'Offline';
  if (offlineWarn) offlineWarn.style.display = 'inline';
  const offlineBanner = document.getElementById('server-offline-banner');
  if (offlineBanner) offlineBanner.style.display = 'flex';
  syncOfflineUI(false);
}

function syncOfflineUI(online) {
  const ids = ['dropzone-character', 'dropzone-animations'];
  ids.forEach(id => {
    document.getElementById(id)?.classList.remove('dropzone-disabled');
  });

  const btnIds = ['btn-add-single-anim', 'btn-clear-all-anims'];
  btnIds.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('btn-disabled-offline');
    el.removeAttribute('title');
  });

  document.querySelectorAll('.btn-anim-delete').forEach(btn => {
    btn.classList.remove('btn-disabled-offline');
    btn.setAttribute('title', 'Remove this animation');
  });

  const viewportNotice = document.getElementById('viewport-offline-notice');
  if (viewportNotice) viewportNotice.style.display = online ? 'none' : 'flex';

  // Server-only features say so instead of silently doing nothing.
  const autoRigImport = document.getElementById('autorig-on-import');
  if (autoRigImport) {
    autoRigImport.disabled = !online;
    const row = autoRigImport.closest('label');
    row?.classList.toggle('btn-disabled-offline', !online);
    if (row) row.title = online
      ? 'Meshes without a skeleton are stood up facing forward, placed on the ground, rigged and animated automatically. Use Generate Skeleton (Auto-Rig) afterwards to review the joints.'
      : 'Auto-rigging needs the local server (npm start).';
  }
  const glbBtn = document.getElementById('btn-download-glb');
  if (glbBtn) glbBtn.title = online ? '' : 'Offline: exports the model as loaded. Browser-retargeted animations need Runtime Retargeting mode or the server.';
  const bannerLink = document.querySelector('.offline-banner-link');
  if (bannerLink && /^https?:$/.test(location?.protocol || '') && location.port) {
    bannerLink.href = `${location.protocol}//${location.host}/builder.html`;
    bannerLink.textContent = bannerLink.href;
  }
  renderExportChecklist();

  const particlesCb = document.getElementById('toggle-particles');
  if (particlesCb) {
    if (!online) {
      particlesCb.checked = false;
      particlesCb.disabled = true;
      particlesCb.closest('label')?.classList.add('btn-disabled-offline');
      physicsConfig.PLAY_PARTICLES = false;
      activeCharacter?.charCtrl?.playParticles(false);
    } else {
      particlesCb.disabled = false;
      particlesCb.closest('label')?.classList.remove('btn-disabled-offline');
    }
  }
}

// ═══════════════════════════════════════════════════════════
// BABYLON SCENE SETUP
// ═══════════════════════════════════════════════════════════
async function initBabylonScene() {
  const canvas = document.getElementById('c');
  engine = new BABYLON.Engine(canvas, true);
  scene = new BABYLON.Scene(engine);
  scene.clearColor = new BABYLON.Color4(0.04, 0.04, 0.09, 1);
  scene.gravity = new BABYLON.Vector3(0, -9.8, 0);
  scene.collisionsEnabled = true;

  camera = new BABYLON.ArcRotateCamera('cam', -Math.PI / 2, Math.PI / 3.5, 8, new BABYLON.Vector3(0, 1.2, 0), scene);
  camera.checkCollisions = false;
  camera.lowerRadiusLimit = 2;
  camera.upperRadiusLimit = 20;
  camera.lowerBetaLimit = 0.05;
  camera.upperBetaLimit = Math.PI / 2.05;
  camera.wheelPrecision = 55; // Comfortable, precise wheel zoom speed
  camera.pinchPrecision = 55; // Comfortable, precise pinch zoom speed
  camera.attachControl(canvas, true);
  if (camera.inputs && camera.inputs.attached) {
    const mw = camera.inputs.attached.mousewheel || camera.inputs.attached.mouseWheel;
    if (mw) {
      mw.wheelPrecision = 55;
      if (mw.wheelPrecisionY !== undefined) mw.wheelPrecisionY = 55;
    }
    const ptrs = camera.inputs.attached.pointers || camera.inputs.attached.pointersInput;
    if (ptrs) {
      ptrs.pinchPrecision = 55;
    }
  }
  camera.inputs.removeByType('ArcRotateCameraKeyboardMoveInput');

  const envTex = BABYLON.CubeTexture.CreateFromPrefilteredData('assets/environment_2.env', scene);
  scene.environmentTexture = envTex;
  scene.environmentIntensity = 1.0;
  const skybox = scene.createDefaultSkybox(envTex, true, 1000, 0.7);
  if (skybox && skybox.material) skybox.material.fogEnabled = false;

  const hemi = new BABYLON.HemisphericLight('hemi', new BABYLON.Vector3(0, 1, 0), scene);
  hemi.intensity = 0.2;
  hemi.groundColor = new BABYLON.Color3(0.08, 0.08, 0.15);

  const sun = new BABYLON.DirectionalLight('sun', new BABYLON.Vector3(-1, -2, -1).normalize(), scene);
  sun.position = new BABYLON.Vector3(15, 25, 15);
  sun.intensity = 0.8;

  shadowGenerator = new BABYLON.ShadowGenerator(1024, sun);
  shadowGenerator.usePercentageCloserFiltering = true;
  shadowGenerator.filteringQuality = BABYLON.ShadowGenerator.QUALITY_MEDIUM;

  const ground = BABYLON.MeshBuilder.CreateBox('ground', { width: 50, height: 1.0, depth: 50 }, scene);
  ground.position.y = -0.5;
  ground.receiveShadows = true;
  ground.checkCollisions = true;
  const gndMat = new BABYLON.PBRMaterial('gndMat', scene);
  gndMat.albedoColor = new BABYLON.Color3(0.12, 0.12, 0.18);
  gndMat.roughness = 0.9;
  gndMat.metallic = 0.1;
  ground.material = gndMat;

  const propMat = new BABYLON.PBRMaterial('propMat', scene);
  propMat.albedoColor = new BABYLON.Color3(0.25, 0.2, 0.35);
  propMat.roughness = 0.7;

  const platform = BABYLON.MeshBuilder.CreateCylinder('platform', { diameter: 6, height: 0.5 }, scene);
  platform.position.set(7, 0.25, 5);
  platform.checkCollisions = true;
  platform.material = propMat;
  platform.receiveShadows = true;
  shadowGenerator.addShadowCaster(platform);

  const ramp = BABYLON.MeshBuilder.CreateBox('ramp', { width: 6, height: 0.3, depth: 6 }, scene);
  ramp.position.set(-6, 0.5, 4);
  ramp.rotation.x = Math.PI / 10;
  ramp.checkCollisions = true;
  ramp.material = propMat;
  ramp.receiveShadows = true;
  shadowGenerator.addShadowCaster(ramp);

  for (let i = 0; i < 15; i++) {
    const step = BABYLON.MeshBuilder.CreateBox(`step_${i}`, { width: 7, height: 0.2, depth: 0.5 }, scene);
    step.position.set(0, 0.1 + 0.2 * i, 8 + 0.4 * i);
    step.checkCollisions = true;
    step.material = propMat;
    step.receiveShadows = true;
    shadowGenerator.addShadowCaster(step);
  }

  engine.runRenderLoop(() => scene.render());
  window.addEventListener('resize', () => engine.resize());

  // The key help folds away; small windows start with it folded.
  const keyHelp = document.querySelector('.keyboard-controls-tooltip');
  if (keyHelp && globalThis.matchMedia?.('(max-width: 900px), (max-height: 520px)').matches) keyHelp.open = false;
  keyHelp?.querySelector?.('summary')?.addEventListener('click', e => e.currentTarget.blur()); // Space must jump, not fold
}

// ═══════════════════════════════════════════════════════════
// UI UTILITIES
// ═══════════════════════════════════════════════════════════
function showLoading(msg) {
  const el = document.getElementById('loading-overlay');
  const txt = document.getElementById('loading-status-text');
  if (txt) txt.textContent = msg;
  el.setAttribute('aria-busy', 'true');
  el.classList.add('visible');
}
function hideLoading() {
  const overlay = document.getElementById('loading-overlay');
  overlay.classList.remove('visible');
  overlay.setAttribute('aria-busy', 'false');
  setTimeout(resetLoaderSteps, 400);
}
function setLoaderStep(stepId, status) {
  const stepEl = document.getElementById(`step-${stepId}`);
  if (!stepEl) return;

  stepEl.classList.remove('active', 'completed');
  if (status === 'active') {
    stepEl.classList.add('active');
    const iconEl = document.querySelector('.spinner-icon');
    if (iconEl) {
      if (stepId === 'init') iconEl.textContent = '🌐';
      else if (stepId === 'read') iconEl.textContent = '📂';
      else if (stepId === 'import') iconEl.textContent = '📦';
      else if (stepId === 'analyze') iconEl.textContent = '💀';
      else if (stepId === 'merge') iconEl.textContent = '⚡';
    }
  } else if (status === 'completed') {
    stepEl.classList.add('completed');
  }
}
function resetLoaderSteps() {
  ['init', 'read', 'import', 'analyze', 'merge'].forEach(id => {
    const el = document.getElementById(`step-${id}`);
    if (el) el.className = 'loader-step';
  });
  const iconEl = document.querySelector('.spinner-icon');
  if (iconEl) iconEl.textContent = '🎮';
}
// Stacked notifications: back-to-back messages no longer overwrite each other,
// errors stay longer and can be dismissed, and a toast may carry one action
// button (e.g. "Review joints").
const TOAST_LIMIT = 4;
const clearToasts = () => pageElement('toast-stack')?.replaceChildren?.();
function showToast(msg, isError = false, { action = null, sticky = false } = {}) {
  const stack = pageElement('toast-stack');
  if (!stack) return;
  const text = String(msg);
  const last = stack.lastElementChild;
  if (last && last.dataset.text === text && !action) return;
  while (stack.children.length >= TOAST_LIMIT) stack.firstElementChild.remove();

  const toast = document.createElement('div');
  toast.className = isError ? 'toast error' : 'toast';
  toast.dataset.text = text;
  toast.setAttribute('role', isError ? 'alert' : 'status');
  const body = document.createElement('span');
  body.className = 'toast-text';
  body.textContent = text;
  toast.appendChild(body);
  let timer = null;
  const dismiss = () => {
    clearTimeout(timer);
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 350);
  };
  if (action?.label && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => { dismiss(); action.onClick(); });
    toast.appendChild(btn);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Dismiss notification');
  close.textContent = '×';
  close.addEventListener('click', dismiss);
  toast.appendChild(close);
  stack.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  if (!sticky) timer = setTimeout(dismiss, isError || action ? 9000 : 4000);
}

// ═══════════════════════════════════════════════════════════
// SERVER JOBS — progress, cancel, queue retry
// ═══════════════════════════════════════════════════════════
// Every heavy request carries an X-Job-Id. While it runs, the loading overlay
// shows the worker's real stage (polled from /api/progress/:id), the elapsed
// time and a Cancel button that aborts the request (the server then stops the
// worker). A 429 "queue full" answer is retried after its Retry-After delay.
const JOB_STAGE_LABELS = {
  queued: 'Waiting for the server', analyze: 'Analysing the model', merge: 'Retargeting animations',
  convertFBX: 'Converting FBX', guessJoints: 'Analysing body proportions', orient: 'Standing the model up',
  autorig: 'Building the rig', select: 'Selecting body meshes', fingers: 'Detecting fingers',
  bind: 'Building the skeleton', weights: 'Computing skin weights', smooth: 'Smoothing skin weights',
  validate: 'Validating the rig', 'deform-test': 'Testing deformation in stress poses', write: 'Writing the GLB',
};
let activeServerJob = null;

function newJobId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isUserCancel(error) {
  return error?.cancelled === true;
}

// Element lookup that only succeeds in the real page (headless tests stub
// `document` with plain objects).
function pageElement(id) {
  const el = document.getElementById(id);
  return typeof HTMLElement !== 'undefined' && el instanceof HTMLElement ? el : null;
}

function renderServerJob() {
  const panel = pageElement('loading-job');
  if (!panel) return;
  const job = activeServerJob;
  panel.hidden = !job;
  if (!job) return;
  const elapsed = (Date.now() - job.startedAt) / 1000;
  const elapsedEl = document.getElementById('loading-job-elapsed');
  if (elapsedEl) elapsedEl.textContent = elapsed < 60 ? `${elapsed.toFixed(0)}s` : `${Math.floor(elapsed / 60)}m ${Math.round(elapsed % 60)}s`;
  const stageEl = document.getElementById('loading-job-stage');
  if (stageEl) stageEl.textContent = JOB_STAGE_LABELS[job.stage] || job.label || 'Working…';
  const fill = document.getElementById('loading-job-fill');
  if (fill) {
    fill.classList.toggle('indeterminate', !(job.fraction > 0));
    fill.style.width = job.fraction > 0 ? `${Math.round(job.fraction * 100)}%` : '';
  }
  const cancel = document.getElementById('btn-loading-cancel');
  if (cancel) cancel.hidden = !job.cancellable;
}

function beginServerJob(job) {
  activeServerJob = job;
  // The progress UI only exists in the real page; headless tests skip polling.
  if (pageElement('loading-job')) {
    job.ticker = setInterval(renderServerJob, 250);
    job.poller = setInterval(async () => {
      if (job.polling) return;
      job.polling = true;
      try {
        const res = await fetch(`/api/progress/${encodeURIComponent(job.id)}`, { cache: 'no-store' });
        if (res.ok) {
          const progress = await res.json();
          if (progress.stage && progress.stage !== job.type) job.stage = progress.stage;
          if (Number.isFinite(progress.fraction)) job.fraction = progress.fraction;
        }
      } catch (_) { /* progress is advisory */ } finally { job.polling = false; }
    }, 500);
    renderServerJob();
  }
  return job;
}

function endServerJob(job) {
  if (job.ticker) clearInterval(job.ticker);
  if (job.poller) clearInterval(job.poller);
  if (activeServerJob === job) {
    activeServerJob = null;
    renderServerJob();
  }
}

function cancelActiveServerJob() {
  const job = activeServerJob;
  if (!job || !job.cancellable) return;
  job.userCancelled = true;
  try { job.onUserCancel?.(); } catch (_) { /* best effort */ }
  job.controller.abort();
}

// fetch() for heavy endpoints. `signal` (optional) is an outer abort source;
// `onUserCancel` runs when the user presses Cancel (callers abort their own
// request objects there). A user cancel rejects with { cancelled: true }.
async function serverFetch(url, init = {}, { label = '', cancellable = true, onUserCancel = null } = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const outer = init.signal;
  if (outer && controller) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', () => controller.abort(), { once: true });
  }
  const job = beginServerJob({
    id: newJobId(), type: url.replace(/^\/api\//, ''), label, cancellable: cancellable && !!controller, onUserCancel,
    controller, startedAt: Date.now(), stage: 'queued', fraction: 0,
  });
  const signal = controller ? controller.signal : outer;
  try {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, { ...init, headers: { ...(init.headers || {}), 'X-Job-Id': job.id }, ...(signal ? { signal } : {}) });
      } catch (error) {
        if (job.userCancelled) throw Object.assign(new Error('Cancelled.'), { cancelled: true });
        throw error;
      }
      if (res?.status === 429 && attempt < 6 && !signal?.aborted) {
        job.stage = 'queued';
        const wait = Math.min(10, Math.max(1, Number(res.headers?.get?.('Retry-After')) || 2)) * 1000;
        await new Promise(resolve => setTimeout(resolve, wait));
        if (job.userCancelled) throw Object.assign(new Error('Cancelled.'), { cancelled: true });
        continue;
      }
      return res;
    }
  } finally {
    endServerJob(job);
  }
}

function decodeReportHeader(response, header) {
  const raw = response.headers.get(header);
  if (!raw) return null;
  if (response.headers.get(`${header}-Encoding`) === 'base64url') {
    const base64 = raw.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(raw.length / 4) * 4, '=');
    const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  // Backward compatibility with servers from before v2.4.1.
  return JSON.parse(raw);
}

function readAutoRigReport(response) {
  try {
    return decodeReportHeader(response, 'X-Autorig-Report');
  } catch (error) {
    console.warn('[autorig] Ignoring malformed quality report header:', error);
    return null;
  }
}

// Retarget diagnostics from /api/merge (root-motion scale, ground fixes,
// quaternion repairs, dropped duplicate tracks, hierarchy differences).
function readMergeReport(response) {
  try {
    const report = decodeReportHeader(response, 'X-Merge-Report');
    if (report) {
      lastMergeReport = report;
      console.log('[merge] Retarget report:', report);
    }
    return report;
  } catch (error) {
    console.warn('[merge] Ignoring malformed retarget report header:', error);
    return null;
  }
}

function showMergeProgress(show, label = 'Merging on server…') {
  const wrap = document.getElementById('merge-progress-wrap');
  const lbl = document.getElementById('merge-progress-label');
  const fill = document.getElementById('merge-progress-fill');
  if (!wrap) return;
  wrap.style.display = show ? 'block' : 'none';
  if (lbl) lbl.textContent = label;
  if (fill) {
    fill.style.transition = show ? 'width 2s ease' : 'none';
    fill.style.width = show ? '85%' : '0%';
  }
}
function completeMergeProgress() {
  const fill = document.getElementById('merge-progress-fill');
  if (fill) { fill.style.transition = 'width 0.3s ease'; fill.style.width = '100%'; }
  setTimeout(() => showMergeProgress(false), 600);
}

// ═══════════════════════════════════════════════════════════
// DEFAULT CHARACTER LOAD
// ═══════════════════════════════════════════════════════════
async function loadDefaultCharacter() {
  resetLoaderSteps();
  setLoaderStep('init', 'completed');
  setLoaderStep('read', 'active');
  showLoading('Loading default character…');
  try {
    const response = await fetch('assets/character_animated.glb');
    if (!response.ok) throw new Error('Assets character GLB not found.');
    const buf = await response.arrayBuffer();
    setLoaderStep('read', 'completed');
    const file = new File([buf], 'character_animated.glb');
    await loadCharacterMeshFile(file, buf);
    animationsGlbBuffer = buf;
  } catch (e) {
    console.warn('Could not load assets/character_animated.glb, waiting for user import.', e);
    hideLoading();
  }
}

// ═══════════════════════════════════════════════════════════
// FBX → GLB CONVERSION (server-side via fbx2gltf)
// ═══════════════════════════════════════════════════════════
function isFbxFile(file) {
  return /\.fbx$/i.test(file.name);
}

// Converts an FBX File to a GLB File via /api/convert-fbx.
// Returns the original file untouched if it isn't FBX.
async function maybeConvertFbxFile(file) {
  if (!isFbxFile(file)) return file;
  if (!isServerAvailable) {
    throw new Error('FBX import requires the server. Start it first (npm start).');
  }
  showLoading(`Converting ${file.name} to GLB…`);
  const formData = new FormData();
  formData.append('file', file, file.name);
  const res = await serverFetch('/api/convert-fbx', { method: 'POST', body: formData }, { label: 'Converting FBX' });
  if (!res.ok) {
    const errJson = await res.json().catch(() => ({}));
    throw new Error(errJson.error || 'FBX conversion failed on server');
  }
  const glbBuffer = await res.arrayBuffer();
  return new File([glbBuffer], file.name.replace(/\.fbx$/i, '.glb'), { type: 'model/gltf-binary' });
}

// ═══════════════════════════════════════════════════════════
// CHARACTER MESH LOADER (primary import)
// ═══════════════════════════════════════════════════════════
// GLB JSON chunk (read without parsing buffers), or null.
function readGlbJsonChunk(buffer) {
  try {
    const view = new DataView(buffer);
    if (view.getUint32(0, true) !== 0x46546C67 || view.getUint32(16, true) !== 0x4E4F534A) return null;
    return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, view.getUint32(12, true))));
  } catch (_) {
    return null;
  }
}

// True when the GLB's JSON chunk declares skins.
function glbDeclaresSkins(buffer) {
  const json = readGlbJsonChunk(buffer);
  return Array.isArray(json?.skins) && json.skins.length > 0;
}

// Display names of a GLB's clips (same cleaning as the library list).
function glbAnimationNames(buffer) {
  const json = readGlbJsonChunk(buffer);
  return Array.isArray(json?.animations) ? json.animations.map(anim => cleanAnimName(anim?.name || '')) : [];
}

// Skinless meshes generated facing ±X, lying down or off-centre (Tripo, Meshy,
// scans) are stood up facing +Z with their feet on the ground at the origin
// before anything sees them, so the viewport, auto-rig markers, symmetric
// editing, the controller capsule and the export share one frame.
// Fail-open: any error keeps the original buffer.
async function orientImportedMesh(buffer, name) {
  if (!isServerAvailable || glbDeclaresSkins(buffer)) return buffer;
  try {
    const formData = new FormData();
    formData.append('file', new Blob([buffer], { type: 'model/gltf-binary' }), name);
    const { bodyPlan } = autoRigLayoutSelection(), asked = { ...(bodyPlan !== 'auto' ? { bodyPlan } : {}), ...(Number.isFinite(autoRigOnce?.turn) ? { turn: autoRigOnce.turn } : {}) };
    if (Object.keys(asked).length) formData.append('options', JSON.stringify(asked));
    const res = await serverFetch('/api/autorig-orient', { method: 'POST', body: formData }, { label: 'Standing the model up' });
    if (res.status !== 200 && res.status !== 204) return buffer;
    const orientation = JSON.parse(res.headers?.get?.('X-Autorig-Orientation') || '{}');
    // The body it found spares the joint analysis a second pass.
    if (BODY_PLANS[orientation.bodyPlan?.plan]) autoRigDetectedLayout.bodyPlan = orientation.bodyPlan.plan;
    if (res.status === 204) return buffer;
    const oriented = await res.arrayBuffer();
    const steps = [];
    if (orientation.applied) steps.push(`faced ${orientation.facing || 'sideways'} — turned to face forward (+Z)`);
    if (orientation.placement?.applied) steps.push('placed on the ground at the origin');
    if (steps.length) showToast(`Model ${steps.join(', ')}.`);
    return oriented;
  } catch (e) {
    console.warn('Orientation pre-flight failed, keeping the original mesh.', e);
    return buffer;
  }
}

function autoRigOnImportEnabled() {
  return document.getElementById('autorig-on-import')?.checked !== false;
}

// New skeleton = new bind pose: stale posture offsets (arm spread/splay,
// shoulder raise, leg spread, spine, hips tilt) no longer apply. Reset them
// BEFORE reloading so the merge doesn't bake them into the new rig.
function resetPostureForNewRig() {
  charTransformConfig.ARM_SPREAD_ANGLE = 0;
  charTransformConfig.ARM_SPLAY_ANGLE = 0;
  charTransformConfig.SHOULDER_RAISE_ANGLE = 0;
  charTransformConfig.LEG_SPREAD_ANGLE = 0;
  charTransformConfig.SPINE_STRAIGHTEN_ANGLE = 0;
  charTransformConfig.HIPS_TILT_ANGLE = 0;
  charTransformConfig.HANDS_OPEN_CLOSE = 0;
  syncCharTransformToUI();
}

// "Automatic" body plan / finger count resolve to what the analysis detected
// on the current model. Reset on every genuine import.
let autoRigDetectedLayout = { bodyPlan: null, fingerCount: null };
// Asked from the rig card for the current model only: { bodyPlan?, turn? }.
let autoRigOnce = null;

const BODY_PLANS = {
  humanoid: { icon: '🧍', label: 'Person', a: 'a person' }, quadruped: { icon: '🐾', label: 'Four-legged animal', a: 'a four-legged animal' },
  bird: { icon: '🐦', label: 'Bird', a: 'a bird' }, multiped: { icon: '🕷️', label: 'Many-legged creature', a: 'a many-legged creature' },
  serpent: { icon: '🐍', label: 'Snake / worm', a: 'a snake' }, fish: { icon: '🐟', label: 'Fish', a: 'a fish' }, object: { icon: '📦', label: 'Object', a: 'an object' },
};
const bodyPlanLabel = plan => BODY_PLANS[plan]?.label || 'Person';

function autoRigLayoutSelection() {
  return {
    bodyPlan: autoRigOnce?.bodyPlan || document.getElementById('autorig-body-plan')?.value || 'auto',
    fingerCount: document.getElementById('autorig-finger-count')?.value ?? 'auto',
  };
}

// Adopts the detected layout for "Automatic" selections. True when the joint
// guess must be redone because the hierarchy it was made for changed.
function adoptDetectedLayout(guess, used) {
  const selection = autoRigLayoutSelection();
  let changed = false;
  if (selection.bodyPlan === 'auto' && guess?.suggestedBodyPlan && guess.suggestedBodyPlan !== used.bodyPlan) {
    autoRigDetectedLayout.bodyPlan = guess.suggestedBodyPlan;
    changed = true;
  }
  const fingers = guess?.suggestedFingerCount;
  if (selection.fingerCount === 'auto' && Number.isInteger(fingers) && fingers !== used.fingerCount) {
    autoRigDetectedLayout.fingerCount = fingers;
    changed = true;
  }
  return changed;
}

// Rig options shared by on-import, batch and Apply Rig.
function autoRigBuildOptionsFromUI({ reviewedFingers = false } = {}) {
  const fingerMode = document.getElementById('autorig-skin-fingers')?.value || 'auto';
  return {
    skeletonPreset: document.getElementById('autorig-skeleton-preset')?.value || 'mixamo',
    skinFingers: fingerMode === 'off' ? false : fingerMode === 'manual' && reviewedFingers ? true : 'auto',
    twistBones: document.getElementById('autorig-twist-bones')?.checked === true,
    boneOrientation: document.getElementById('autorig-aligned-bones')?.checked === true ? 'aligned' : 'world',
  };
}

function autoRigCancelHandler(request) {
  return () => {
    request.userCancelled = true;
    request.controller.abort();
  };
}

// /api/autorig-joints with automatic layout resolution: when "Automatic" is
// selected and the model turns out to be a quadruped or to have fewer
// fingers, the guess is redone once for the detected layout.
async function requestAutoRigGuess(buffer, name, request, isCurrent = () => isCurrentAutoRigRequest(request)) {
  let layoutOptions = getAutoRigLayoutOptions();
  for (let pass = 0; pass < 2; pass++) {
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: 'model/gltf-binary' }), name);
    form.append('options', JSON.stringify(layoutOptions));
    const res = await serverFetch('/api/autorig-joints', { method: 'POST', body: form, signal: request.controller.signal },
      { label: 'Analysing body proportions', onUserCancel: autoRigCancelHandler(request) });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || 'Joint analysis failed');
    }
    const guess = await res.json();
    if (!isCurrent()) return null;
    if (pass === 0 && adoptDetectedLayout(guess, layoutOptions)) {
      layoutOptions = getAutoRigLayoutOptions();
      continue;
    }
    syncAutoRigLayoutHints();
    return { guess, layoutOptions };
  }
  return null;
}

function autoRigReviewText(source) {
  const reasons = Array.isArray(source?.reviewReasons) ? source.reviewReasons.filter(Boolean) : [];
  const joints = Array.isArray(source?.reviewJoints) ? source.reviewJoints.map(autoRigJointLabel) : [];
  if (reasons.length) return reasons.slice(0, 2).join(' · ');
  if (joints.length) return `Check: ${joints.slice(0, 4).join(', ')}${joints.length > 4 ? '…' : ''}`;
  return 'Some joints need a quick check.';
}

// Analysis from rig-on-import that asked for review; consumed by the editor.
let pendingAutoRigGuess = null;

// One-step undo for the last rig change (on-import rig, Apply Rig, rebuild).
let rigUndoSnapshot = null;

function rememberRigUndo() {
  if (!characterGlbBuffer) return;
  rigUndoSnapshot = {
    buffer: originalCharacterGlbBuffer || characterGlbBuffer,
    autoRigSource: autoRigSourceGlbBuffer,
    lastAppliedRig,
    filename: characterFilename,
    wasStatic: !(scene?.skeletons?.length > 0),
    revision: autoRigModelRevision,
  };
  syncRigUndoButton();
}

function syncRigUndoButton() {
  const btn = document.getElementById('btn-autorig-undo');
  if (btn) btn.hidden = !(rigUndoSnapshot && rigUndoSnapshot.revision === autoRigModelRevision);
}

async function undoLastRig() {
  const snap = rigUndoSnapshot;
  if (!snap || snap.revision !== autoRigModelRevision) return;
  rigUndoSnapshot = null;
  syncRigUndoButton();
  resetPostureForNewRig();
  lastAutoRigReport = null;
  await loadCharacterMeshFile(new File([snap.buffer], snap.filename), snap.buffer, true, { skipAnimationMerge: snap.wasStatic });
  autoRigSourceGlbBuffer = snap.autoRigSource;
  lastAppliedRig = snap.lastAppliedRig;
  showToast(snap.wasStatic ? 'Rig removed — back to the static mesh.' : 'Previous rig restored.');
}

// Rig a freshly imported skinless mesh with the analysed joints, no marker
// review: the same server analysis and rig as Generate Skeleton → Apply.
// Outcome: 'rigged' (rigged character reloaded), 'superseded' (a newer
// import took over), 'review' (the analysis is unsure: open the joint editor),
// 'cancelled' (user pressed Cancel) or 'failed'.
async function autoRigImportedMesh(name) {
  const baseBuffer = autoRigSourceGlbBuffer;
  const request = beginAutoRigRequest('apply');
  showLoading(`Auto-rigging ${name}…`);
  setLoaderStep('analyze', 'active');
  try {
    const analysed = await requestAutoRigGuess(baseBuffer, name, request);
    if (!analysed) return 'superseded';
    const { guess, layoutOptions } = analysed;
    const selection = autoRigLayoutSelection();
    if (selection.bodyPlan !== 'auto' && !autoRigOnce?.bodyPlan && guess.suggestedBodyPlan && guess.suggestedBodyPlan !== layoutOptions.bodyPlan) {
      // An explicit body plan contradicts the analysis: let the user confirm it.
      showToast(`This mesh looks like ${BODY_PLANS[guess.suggestedBodyPlan]?.a || 'something else'} — set Body plan to Automatic, review the joints and apply the rig.`);
      return 'review';
    }
    if (guess.verdict === 'review') {
      // Unsure analysis: never rig blindly. The editor opens on the doubtful joints
      // and reuses this analysis instead of running it again.
      pendingAutoRigGuess = { guess, layoutOptions, buffer: baseBuffer, revision: request.revision };
      showToast(`Auto-rig needs a quick check before applying — ${autoRigReviewText(guess)}`, false, { sticky: true });
      return 'review';
    }

    showMergeProgress(true, 'Auto-rigging on server…');
    const rig = new FormData();
    rig.append('file', new Blob([baseBuffer], { type: 'model/gltf-binary' }), name);
    rig.append('options', JSON.stringify({ joints: guess.joints, ...autoRigBuildOptionsFromUI(), ...layoutOptions }));
    const res = await serverFetch('/api/autorig', { method: 'POST', body: rig, signal: request.controller.signal },
      { label: 'Building the rig', onUserCancel: autoRigCancelHandler(request) });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || 'Auto-rig failed');
    }
    const report = readAutoRigReport(res);
    const riggedBuffer = await res.arrayBuffer();
    if (!isCurrentAutoRigRequest(request)) return 'superseded';
    lastAutoRigReport = report;
    completeMergeProgress();
    resetPostureForNewRig();
    autoRigRequest = null;
    rememberRigUndo();
    await loadCharacterMeshFile(new File([riggedBuffer], name), riggedBuffer, true);
    if (request.revision !== autoRigModelRevision) return 'superseded';
    lastAppliedRig = { joints: JSON.parse(JSON.stringify(guess.joints)), forBuffer: baseBuffer, layoutOptions };
    syncRigUndoButton();
    announceRigResult(name, report, guess);
    return 'rigged';
  } catch (err) {
    if (request.userCancelled || isUserCancel(err)) {
      showMergeProgress(false);
      showToast('Auto-rig cancelled — the model stays a static mesh. Use Generate Skeleton to rig it later.');
      return 'cancelled';
    }
    if (request.controller.signal.aborted || request.revision !== autoRigModelRevision) return 'superseded';
    showMergeProgress(false);
    console.error('[autorig] automatic rig failed:', err);
    showToast(`Automatic rig failed: ${err.message} — use Generate Skeleton (Auto-Rig) to place the joints.`, true);
    return 'failed';
  } finally {
    if (autoRigRequest === request) autoRigRequest = null;
  }
}

// Result toast after a rig: quality summary, plus a "Review joints" action
// when the server's stress-pose check or confidence asks for a look.
function announceRigResult(name, report, guess = null) {
  const quality = Number.isFinite(report?.confidence)
    ? ` (confidence ${Math.round(report.confidence * 100)}%)`
    : Number.isFinite(report?.score) ? ` (skin quality ${report.score}/100)` : '';
  const needsReview = report?.verdict === 'review' || (!report?.verdict && guess?.diagnostics?.status === 'review');
  if (needsReview) {
    showToast(`${name} rigged${quality} — ${autoRigReviewText(report?.verdict ? report : guess)}`, false, {
      sticky: true,
      action: { label: 'Review joints', onClick: () => startAutoRigAdjust() },
    });
  } else {
    showToast(`✓ ${name} rigged${quality}.`, false, rigUndoSnapshot ? { action: { label: 'Undo', onClick: () => undoLastRig() } } : {});
  }
}

async function loadCharacterMeshFile(file, preloadedBuffer = null, internalRigReload = false, { skipAnimationMerge = false, once = null } = {}) {
  const motion = globalThis.BuilderMotion;
  if (!internalRigReload) {
    clearToasts(); // they speak of the previous model or rig
    if (!once) facingSettled = false;
    autoRigOnce = once;
    autoRigModelRevision++;
    cancelAutoRigAdjust();
    autoRigBodyMeshIds = null;
    autoRigDetectedLayout = { bodyPlan: null, fingerCount: null };
    lastAutoRigReport = null;
    lastMergeReport = null;
    rigUndoSnapshot = null;
    pendingAutoRigGuess = null;
    deletedAnimationNames.clear();
    clientRetargetedAnimations = false;
    syncRigUndoButton();
  }
  if (!preloadedBuffer && isFbxFile(file)) {
    try {
      file = await maybeConvertFbxFile(file);
    } catch (err) {
      hideLoading();
      showToast(err.message, true);
      return;
    }
  }
  if (!internalRigReload) {
    resetCharacterTransform();
    if (!once) animationsGlbBuffer = null;
    lastAppliedRig = null; // genuine new import → drop any remembered rig
    autoRigSourceGlbBuffer = null;
    if (preserveBoneOverridesOnNextImport) preserveBoneOverridesOnNextImport = false;
    else boneMapOverrides = {};
  }
  const readStep = document.getElementById('step-read');
  if (readStep && !readStep.classList.contains('completed')) {
    resetLoaderSteps();
    setLoaderStep('init', 'completed');
    setLoaderStep('read', 'active');
  }
  showLoading(`Importing ${file.name}…`);

  let arrayBuffer = preloadedBuffer || await file.arrayBuffer();
  if (!internalRigReload && !once) motion?.adoptRecipes(arrayBuffer);
  if (!internalRigReload) arrayBuffer = await orientImportedMesh(arrayBuffer, file.name);
  characterGlbBuffer = arrayBuffer;
  originalCharacterGlbBuffer = arrayBuffer;
  characterFilename = file.name;
  setLoaderStep('read', 'completed');
  setLoaderStep('import', 'active');

  try {
    await _loadGlbIntoScene(arrayBuffer, file.name);
    let openRigEditor = false;
    const staticImport = !internalRigReload && (!scene.skeletons || scene.skeletons.length === 0);
    if (staticImport) {
      autoRigSourceGlbBuffer = arrayBuffer;
      // No skeleton: rig it right away. The rigged reload runs the analysis
      // and the animation merge, so this static mesh skips them.
      if (isServerAvailable && autoRigOnImportEnabled()) {
        setLoaderStep('import', 'completed');
        const outcome = await autoRigImportedMesh(file.name);
        if (outcome === 'rigged' || outcome === 'superseded') return;
        // 'review' opens the joint editor; 'failed' / 'cancelled' keep the static mesh.
        openRigEditor = outcome === 'review';
        showLoading(`Importing ${file.name}…`);
      }
    }
    setLoaderStep('import', 'completed');
    setLoaderStep('analyze', 'active');

    // Run skeleton/animation analysis via server if available
    if (isServerAvailable) {
      try {
        const formData = new FormData();
        formData.append('file', new Blob([arrayBuffer], { type: 'model/gltf-binary' }), file.name);
        const res = await serverFetch('/api/analyze', { method: 'POST', body: formData }, { label: 'Analysing the model', cancellable: false });
        if (res.ok) {
          skeletonInfo = await res.json();
          renderSkeletonSection(skeletonInfo);
        }
      } catch (e) {
        console.warn('Server analyze failed, using BJS-detected info.', e);
        renderSkeletonSectionFromBJS();
      }
    } else {
      renderSkeletonSectionFromBJS();
    }
    setLoaderStep('analyze', 'completed');

    updateCharStatusBar(file.name);

    // The bundled library is human motion: anything else gets a move set
    // generated for its own body, and the clips made here are made again.
    if (motion && !staticImport && !skipAnimationMerge && await applyCreatureAnimations(motion)) {
      hideLoading();
      if (openRigEditor) await startAutoRigAdjust();
      return;
    }

    // No usable animation set in imported character (none, or a single clip
    // like a mixamo.com export / t-pose) → use default animations.glb
    if (!animationsGlbBuffer && detectedAnimations.length <= 1) {
      try {
        const animRes = await fetch('assets/animations.glb');
        if (animRes.ok) {
          animationsGlbBuffer = await animRes.arrayBuffer();
          showToast(detectedAnimations.length === 0
            ? 'No animations in character — using default animations.glb'
            : 'Only one animation in character — adding default animations.glb');
        } else {
          console.warn('assets/animations.glb not found, skipping default animations.');
        }
      } catch (e) {
        console.warn('Could not fetch default animations.glb:', e);
      }
    }

    // A static mesh has nothing to retarget onto: keep the library for the rig.
    if (animationsGlbBuffer && !staticImport && !skipAnimationMerge) {
      await applyPreloadedAnimations();
      await motion?.regenerate();
    } else {
      hideLoading();
      showToast(`✓ ${file.name} loaded!`);
    }
    motion?.refresh();
    if (openRigEditor) await startAutoRigAdjust();
  } catch (err) {
    console.error(err);
    characterGlbBuffer = null;
    originalCharacterGlbBuffer = null;
    hideLoading();
    showToast('Failed to load character: ' + err.message, true);
    if (internalRigReload) throw err;
  }
}

// Animals, creatures and objects: true when the model is one and is now animated.
async function applyCreatureAnimations(motion) {
  let studio = null;
  try { studio = await motion.getStudio(); } catch (error) { console.info('[motion]', error.message); }
  if (!studio || studio.kind === 'humanoid') return false;
  const imported = animationsGlbBuffer && glbAnimationNames(animationsGlbBuffer).some(name => !motion.has(name));
  if (imported) await applyPreloadedAnimations();
  const own = detectedAnimations.length;
  await motion.regenerate();
  if (own <= 1 && !detectedAnimations.includes('Idle_Loop')) {
    showLoading('Creating its moves…');
    const count = await motion.generateSet({ announce: false });
    showToast(`✓ ${bodyPlanLabel(studio.plan)} ready with ${count} moves of its own — press W to ${{ fish: 'swim', serpent: 'crawl', object: 'move' }[studio.plan] || 'walk'}, Space to jump.`);
  } else showToast(`✓ ${characterFilename} loaded!`);
  motion.refresh();
  return true;
}

// Rig the current model again from its untouched mesh, as another kind of body
// or facing the other way.
let facingSettled = false;
async function rigAgain(once) {
  const source = autoRigSourceGlbBuffer;
  if (!source || autoRigRequest) return;
  // Once the user has said which way it faces, no analysis overrules it.
  facingSettled ||= Number.isFinite(once.turn);
  const layout = { bodyPlan: autoRigDetectedLayout.bodyPlan || skeletonInfo?.health?.bodyPlan || undefined, ...(facingSettled ? { turn: 0 } : {}), ...once };
  await loadCharacterMeshFile(new File([source], characterFilename), source, false, { once: layout });
}

async function updateSkeletonInfoAfterMerge(mergedBuffer) {
  if (!isServerAvailable) return;
  try {
    const formData = new FormData();
    formData.append('file', new Blob([mergedBuffer], { type: 'model/gltf-binary' }), 'merged.glb');
    const res = await serverFetch('/api/analyze', { method: 'POST', body: formData }, { label: 'Analysing the model', cancellable: false });
    if (res.ok) {
      skeletonInfo = await res.json();
      renderSkeletonSection(skeletonInfo);
    }
  } catch (e) {
    console.warn('Post-merge skeleton analysis failed:', e);
  }
}

async function applyPreloadedAnimations() {
  if (!characterGlbBuffer || !animationsGlbBuffer) return;

  setLoaderStep('merge', 'active');
  if (isServerAvailable) {
    showMergeProgress(true, `Merging preloaded animations on server…`);
    try {
      const formData = new FormData();
      formData.append('character', new Blob([characterGlbBuffer], { type: 'model/gltf-binary' }), 'character.glb');
      formData.append('animations', new Blob([animationsGlbBuffer], { type: 'model/gltf-binary' }), 'animations.glb');

      formData.append('options', JSON.stringify(getMergeOptions()));

      const res = await serverFetch('/api/merge', { method: 'POST', body: formData }, { label: 'Retargeting animations' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || 'Server merge failed');
      }

      completeMergeProgress();
      showLoading('Loading merged character…');

      readMergeReport(res);
      const mergedBuffer = await res.arrayBuffer();
      characterGlbBuffer = mergedBuffer;
      clientRetargetedAnimations = false;
      await _loadGlbIntoScene(mergedBuffer, 'merged.glb');
      await updateSkeletonInfoAfterMerge(mergedBuffer);
      setLoaderStep('merge', 'completed');
      hideLoading();
      showToast(`✓ Merged with preloaded animations! ${detectedAnimations.length} animations loaded.`);
    } catch (err) {
      completeMergeProgress();
      if (isUserCancel(err)) {
        setLoaderStep('merge', 'completed');
        hideLoading();
        showToast('Animation merge cancelled — the character is loaded without its animation library.');
        return;
      }
      console.error('Server merge failed for preloaded animations, falling back to client-side load:', err);
      showToast('Server merge failed — falling back to client-side retargeting.', true);
      try {
        await loadAnimationsOffline(animationsGlbBuffer, 'animations.glb');
      } catch (clientErr) {
        console.error('Client-side retargeting fallback failed:', clientErr);
        showToast('Client-side retargeting failed: ' + clientErr.message, true);
      }
      setLoaderStep('merge', 'completed');
      hideLoading();
    }
  } else {
    showLoading(`Retargeting preloaded animations on client…`);
    try {
      await loadAnimationsOffline(animationsGlbBuffer, 'animations.glb');
      showToast(`✓ Client-side retargeted preloaded animations! ${detectedAnimations.length} animations loaded.`);
    } catch (err) {
      console.error(err);
      showToast('Client-side retargeting failed: ' + err.message, true);
    }
    setLoaderStep('merge', 'completed');
    hideLoading();
  }
}

// ═══════════════════════════════════════════════════════════
// ANIMATION BATCH LOADER (merge via server)
// ═══════════════════════════════════════════════════════════
//
async function loadAnimationBatchFile(file) {
  await importAnimationFiles([file]);
}

// Several animation files in one go: Replace/Merge is asked once, later
// files always merge into the library built by the first.
async function importAnimationFiles(files) {
  if (!files.length) return;
  if (!characterGlbBuffer) {
    showToast('Load a character mesh first!', true);
    return;
  }

  if (animationImportInProgress) return;
  animationImportInProgress = true;
  try {
    let mode = detectedAnimations.length
      ? await chooseAnimationImportMode(files.length > 1 ? `${files.length} files (${files.map(f => f.name).join(', ')})` : files[0].name)
      : 'replace';
    if (mode === 'cancel') return;
    for (const file of files) {
      await importAnimationFile(file, mode);
      mode = 'merge';
    }
  } catch (err) {
    hideLoading();
    showToast('Failed to import animations: ' + err.message, true);
  } finally {
    animationImportInProgress = false;
  }
}

function chooseAnimationImportMode(filename) {
  const dialog = document.getElementById('animation-import-dialog');
  document.getElementById('animation-import-message').textContent =
    `Import "${filename}"? Your library currently contains ${detectedAnimations.length} animation(s).`;
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      resolve(['replace', 'merge'].includes(dialog.returnValue) ? dialog.returnValue : 'cancel');
    }, { once: true });
    dialog.showModal();
  });
}

async function importAnimationFile(file, mode) {
  const removeExistingAnimations = mode === 'replace';

  if (isFbxFile(file)) {
    try {
      file = await maybeConvertFbxFile(file);
    } catch (err) {
      hideLoading();
      showToast(err.message, true);
      return;
    }
  }

  resetLoaderSteps();
  setLoaderStep('init', 'completed');
  setLoaderStep('read', 'active');
  showLoading(`Reading ${file.name}…`);

  const animBuffer = await file.arrayBuffer();
  setLoaderStep('read', 'completed');
  setLoaderStep('merge', 'active');
  // Re-importing a clip that was deleted earlier brings it back on purpose.
  glbAnimationNames(animBuffer).forEach(name => deletedAnimationNames.delete(name));

  if (isServerAvailable) {
    showMergeProgress(true, `Merging ${file.name} on server…`);
    try {
      const baseBuffer = removeExistingAnimations
        ? (originalCharacterGlbBuffer || characterGlbBuffer)
        : characterGlbBuffer;
      const formData = new FormData();
      formData.append('character', new Blob([baseBuffer], { type: 'model/gltf-binary' }), 'character.glb');
      formData.append('animations', new Blob([animBuffer], { type: 'model/gltf-binary' }), file.name);

      formData.append('options', JSON.stringify(getMergeOptions({
        removeExistingAnimations,
        existingAnimationNames: detectedAnimations,
        requireAnimations: true,
      })));

      const res = await serverFetch('/api/merge', { method: 'POST', body: formData }, { label: `Retargeting ${file.name}` });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || 'Server merge failed');
      }

      completeMergeProgress();
      showLoading('Loading merged character…');

      readMergeReport(res);
      const mergedBuffer = await res.arrayBuffer();
      console.log(`[batch-import] Merged result: ${(mergedBuffer.byteLength / 1024).toFixed(0)} KB`);
      await _loadGlbIntoScene(mergedBuffer, 'merged.glb');
      characterGlbBuffer = mergedBuffer;
      clientRetargetedAnimations = false;
      // Retain the complete library for later exports and rig reloads, including
      // animations kept by previous imports (not just the last imported file).
      animationsGlbBuffer = mergedBuffer;
      animationsFilename = 'character_animated.glb';
      updateExportCode();
      await updateSkeletonInfoAfterMerge(mergedBuffer);
      console.log(`[batch-import] Detected animations after load: [${detectedAnimations.join(', ')}]`);
      setLoaderStep('merge', 'completed');

      hideLoading();
      showToast(`✓ Animations ${removeExistingAnimations ? 'replaced' : 'merged'}! ${detectedAnimations.length} animations loaded.`);
    } catch (err) {
      completeMergeProgress();
      if (isUserCancel(err)) {
        setLoaderStep('merge', 'completed');
        hideLoading();
        showToast(`Import of ${file.name} cancelled.`);
        return;
      }
      console.error('Server merge failed, falling back to client-side load:', err);
      showToast('Server merge failed — falling back to client-side retargeting.', true);
      try {
        await loadAnimationsOffline(animBuffer, file.name, removeExistingAnimations);
        animationsGlbBuffer = animBuffer;
        animationsFilename = file.name;
      } catch (clientErr) {
        console.error('Client-side retargeting fallback failed:', clientErr);
        showToast('Client-side retargeting failed: ' + clientErr.message, true);
      }
      setLoaderStep('merge', 'completed');
      hideLoading();
    }
  } else {
    // Offline fallback: load animation file directly with client retargeting
    showLoading(`Retargeting ${file.name} on client…`);
    try {
      await loadAnimationsOffline(animBuffer, file.name, removeExistingAnimations);
      animationsGlbBuffer = animBuffer;
      animationsFilename = file.name;
      showToast(`✓ Client-side retargeted animations! ${detectedAnimations.length} animations loaded.`);
    } catch (err) {
      console.error(err);
      showToast('Client-side retargeting failed: ' + err.message, true);
    }
    setLoaderStep('merge', 'completed');
    hideLoading();
  }
}

// ═══════════════════════════════════════════════════════════
// SINGLE ANIMATION MERGE
// ═══════════════════════════════════════════════════════════
async function addSingleAnimationFile(file) {
  await loadAnimationBatchFile(file);
}

// ═══════════════════════════════════════════════════════════
// OFFLINE RUNTIME RETARGETING (Fallback via AnimatorAvatar)
// ═══════════════════════════════════════════════════════════
async function loadAnimationsOffline(arrayBuffer, filename, removeExistingAnimations = false) {
  if (!activeCharacter) {
    throw new Error('Load a character mesh first!');
  }

  // Shared with the standalone controller (character-controller.js): canonical
  // bone roles, the source clip's saved reference pose and a target rest pose
  // aligned to it (T- vs A-pose), BabylonJS 9 AnimatorAvatar retargeting, then
  // rotation + root-translation tracks only and server-equivalent grounding.
  const { container, json } = await loadRetargetSource(scene, arrayBuffer);
  let retargetedGroups;
  try {
    if (!container.animationGroups.some(ag => !/t[\-_]?pose/i.test(ag.name))) {
      throw new Error("No animation groups found in the animation file.");
    }
    const { groups, report } = retargetAnimationGroupsClient(scene, activeCharacter.charRoot, container, { json });
    console.log(`[offline-retarget] ${filename}:`, report);
    if (!groups.length) throw new Error(`No matching animation tracks found in "${filename}".`);
    if (report.skipped?.length) showToast(`Skipped clips without matching bones: ${report.skipped.join(', ')}`, true);
    retargetedGroups = groups;
  } finally {
    container.dispose();
  }

  // Commit only after retargeting succeeds. Rebuild the controller so removed
  // groups and aliases cannot remain active after replacing or overwriting clips.
  activeCharacter.animCtrl.destroy();
  const newAnimNames = new Set(retargetedGroups.map(ag => cleanAnimName(ag.name)));
  activeCharacter.rawAnimationGroups = activeCharacter.rawAnimationGroups.filter(group => {
    if (removeExistingAnimations || newAnimNames.has(cleanAnimName(group.name))) {
      group.stop();
      group.dispose();
      return false;
    }
    return true;
  });
  retargetedGroups.forEach(group => {
    const previous = activeCharacter.rawAnimationGroups.findIndex(ag => cleanAnimName(ag.name) === cleanAnimName(group.name));
    if (previous !== -1) activeCharacter.rawAnimationGroups.splice(previous, 1)[0].dispose();
    activeCharacter.rawAnimationGroups.push(group);
  });
  activeCharacter.animCtrl = new AnimCtrl(activeCharacter.rawAnimationGroups, scene);
  activeCharacter.animCtrl.charCtrl = activeCharacter.charCtrl;
  activeCharacter.charCtrl.anim = activeCharacter.animCtrl;
  clientRetargetedAnimations = true;

  detectedAnimations = [...new Set(activeCharacter.rawAnimationGroups.map(ag => cleanAnimName(ag.name)))];
  autoMapAnimations();
  renderAnimationLibrary();
  renderAnimationsMappingTab();
  renderCustomAnimationsTab();
  renderAnimationEventsTab();
  updateExportCode();
}

// A hen or a dragon is followed from a distance in proportion to its size. The
// distance chosen for people comes back with the next one, unless it was
// changed by hand in between.
function fitCameraDistance(size) {
  const previous = JSON.parse(localStorage.getItem('builder_camera_fit') || 'null');
  localStorage.removeItem('builder_camera_fit');
  if (previous && physicsConfig.CAM_FOLLOW_DIST === previous.set) physicsConfig.CAM_FOLLOW_DIST = previous.before;
  const extent = Math.max(size?.y || 0, 0.7 * (size?.x || 0), 0.7 * (size?.z || 0));
  if (extent > 0 && (extent < 1.2 || extent > 2.6)) {
    const before = physicsConfig.CAM_FOLLOW_DIST;
    const set = Math.round(10 * Math.max(2.4, Math.min(18, before * extent / 1.75))) / 10;
    physicsConfig.CAM_FOLLOW_DIST = set;
    localStorage.setItem('builder_camera_fit', JSON.stringify({ before, set }));
  }
}

// ═══════════════════════════════════════════════════════════
// CORE GLB LOADER → BABYLON SCENE
// ═══════════════════════════════════════════════════════════
async function _loadGlbIntoScene(arrayBuffer, filename = 'model.glb', animOnly = false) {
  // Leave auto-rig adjust mode (restores hidden scene meshes, disposes markers/gizmo)
  // before the character the markers are parented to gets disposed.
  cancelAutoRigAdjust();

  // Dispose existing character
  if (activeCharacter) {
    if (activeCharacter.charCtrl) {
      activeCharacter.charCtrl.destroy();
    }
    if (activeCharacter.boneOffsetObserver) {
      scene.onAfterAnimationsObservable.remove(activeCharacter.boneOffsetObserver);
    }
    if (activeCharacter.cameraFollowObserver) {
      scene.unregisterBeforeRender(activeCharacter.cameraFollowObserver);
    }
    activeCharacter.playerCapsule.dispose();
    activeCharacter.animCtrl.destroy();
    activeCharacter = null;
  }

  // Dispose all existing skeletons in the scene to prevent duplicates and memory leaks
  if (scene && scene.skeletons) {
    [...scene.skeletons].forEach(skel => skel.dispose());
  }

  const blob = new Blob([arrayBuffer]);
  const blobUrl = URL.createObjectURL(blob);

  const charRes = await BABYLON.SceneLoader.ImportMeshAsync('', '', blobUrl, scene, null, '.glb');
  URL.revokeObjectURL(blobUrl);

  const charRoot = charRes.meshes[0];
  charRoot.name = 'Character_Visual_builder';

  charRes.meshes.forEach(m => {
    shadowGenerator.addShadowCaster(m, true);
    m.receiveShadows = true;
    m.isPickable = false;
    m.checkCollisions = false; // Prevent self-collision with the player capsule which causes jitter
  });

  charRes.animationGroups.forEach(ag => ag.stop());

  // Filter T-pose
  charRes.animationGroups
    .filter(ag => /t[\-_]?pose/i.test(ag.name))
    .forEach(ag => ag.dispose());

  const filteredGroups = charRes.animationGroups.filter(ag => !/t[\-_]?pose/i.test(ag.name));

  const newAnimNames = filteredGroups.map(ag => {
    const parts = ag.name.split('|');
    return parts[parts.length - 1].trim();
  });
  // Full character load resets the list; animation-only imports merge additively
  detectedAnimations = animOnly
    ? [...new Set([...detectedAnimations, ...newAnimNames])]
    : newAnimNames;

  // Capsule
  const playerCapsule = BABYLON.MeshBuilder.CreateCapsule('playerCapsuleBuilder', { radius: 0.46, height: 1.8 }, scene);
  playerCapsule.position.set(0, 2, 0);
  playerCapsule.visibility = 0;
  playerCapsule.isPickable = false;
  playerCapsule.checkCollisions = true;
  playerCapsule.ellipsoid = new BABYLON.Vector3(0.46, 0.96, 0.46);

  const charTransformWrapper = new BABYLON.TransformNode('charTransformWrapperBuilder', scene);
  charTransformWrapper.setParent(playerCapsule);
  charTransformWrapper.position.set(0, 0, 0);
  charTransformWrapper.rotation.set(0, 0, 0);

  charRoot.setParent(charTransformWrapper);
  charRoot.position.set(0, -0.97, 0);
  charRoot.rotation.set(0, 0, 0);

  const bodySize = globalThis.BJSCamera?.characterSize(charRoot, charRes.skeletons);
  fitCameraDistance(bodySize);
  const lookOffset = globalThis.BJSCamera?.cameraLookOffset(bodySize.y) ?? 0.4;

  const animCtrl = new AnimCtrl(filteredGroups, scene);
  const charCtrl = new CharCtrl(playerCapsule, charRoot, camera, animCtrl, scene, {
    usePhysics: false,
    keys: keyBindings,
    config: physicsConfig,
  });

  // Force builder's saved physicsConfig settings onto the controller to override any standalone localStorage keys
  Object.keys(physicsConfig).forEach(key => {
    if (key === 'PLAY_PARTICLES') {
      charCtrl.playParticles(physicsConfig.PLAY_PARTICLES);
    } else {
      charCtrl[key] = physicsConfig[key];
    }
  });

  activeCharacter = { playerCapsule, animCtrl, charCtrl, rawAnimationGroups: filteredGroups, rawMeshes: charRes.meshes, charRoot, charTransformWrapper };

  // Cache original bone rotations for manual posture adjustment (arm/leg spread offsets)
  const originalBoneRotations = new Map();
  scene.skeletons.forEach(skel => {
    skel.bones.forEach(bone => {
      const node = bone.getTransformNode();
      if (node) {
        if (!node.rotationQuaternion) {
          node.rotationQuaternion = BABYLON.Quaternion.RotationYawPitchRoll(node.rotation.y, node.rotation.x, node.rotation.z);
        }
        originalBoneRotations.set(node.uniqueId, node.rotationQuaternion.clone());
      }
    });
  });
  activeCharacter.originalBoneRotations = originalBoneRotations;

  // Bind-pose local axes per posture-relevant bone. Offsets must rotate about
  // WORLD axes (X = pitch, Y = splay, Z = spread). Mixamo binds are
  // identity-ish (local ≈ world), but CC/AccuRig/UE/Unity rigs carry joint
  // orients — the world axis has to be converted into each bone's frame.
  const boneOffsetAxes = new Map(); // node.uniqueId → { role, x, y, z }
  scene.skeletons.forEach(skel => {
    skel.bones.forEach(bone => {
      const node = bone.getTransformNode();
      if (!node) return;
      const role = boneRole(bone.name || node.name || '');
      if (!role || boneOffsetAxes.has(node.uniqueId)) return;
      // CC rigs have Hip (root) AND Pelvis (child): tilt only the root,
      // otherwise the offset doubles down the chain.
      if (role === 'hips' && boneRole(node.parent?.name || '') === 'hips') return;
      node.computeWorldMatrix(true);
      const wq = node.absoluteRotationQuaternion?.clone() || BABYLON.Quaternion.Identity();
      const inv = BABYLON.Quaternion.Inverse(wq);
      const toLocal = (axis) => {
        const out = new BABYLON.Vector3();
        axis.rotateByQuaternionToRef(inv, out);
        return out.normalize();
      };
      let curlAxis = BABYLON.Axis.Z.clone();
      if (role === 'fingerL' || role === 'fingerR') {
        // Character Creator hands use a YZ palm plane, but other rigs may not.
        // Derive the hinge from the bind-pose finger direction × palm normal.
        let handNode = node.parent;
        while (handNode) {
          const hn = boneRoleNorm(handNode.name || '');
          if (/^(?:left|right)?hand$/.test(hn) || /^[lr]hand$/.test(hn)) break;
          handNode = handNode.parent;
        }
        const child = node.getChildren?.().find(c => boneRole(c.name || '') === role);
        if (handNode && child) {
          handNode.computeWorldMatrix(true);
          child.computeWorldMatrix(true);
          const roots = handNode.getChildren?.() || [];
          const indexRoot = roots.find(c => /index1$/i.test(boneRoleNorm(c.name || '')));
          const pinkyRoot = roots.find(c => /(?:pinky|little)1$/i.test(boneRoleNorm(c.name || '')));
          if (indexRoot && pinkyRoot) {
            indexRoot.computeWorldMatrix(true);
            pinkyRoot.computeWorldMatrix(true);
            // The anatomical hinge runs across the knuckles. This works for
            // XY-palm Mixamo rigs and YZ-palm Character Creator rigs alike.
            const hingeWorld = pinkyRoot.getAbsolutePosition().subtract(indexRoot.getAbsolutePosition());
            if (hingeWorld.lengthSquared() > 1e-8) curlAxis = toLocal(hingeWorld.normalize());
          }
        }
      }
      // Spine root (first spine bone above the hips) counters the hips tilt
      let ancestorRole = null;
      for (let p = node.parent; p; p = p.parent) {
        ancestorRole = boneRole(p.name || '');
        if (ancestorRole) break;
      }
      boneOffsetAxes.set(node.uniqueId, {
        role,
        curlFactor: role === 'fingerL' || role === 'fingerR' ? fingerCurlFactor(bone.name || node.name || '') : 1,
        curlAxis,
        isSpineRoot: role === 'spine' && ancestorRole === 'hips',
        x: toLocal(BABYLON.Axis.X),
        y: toLocal(BABYLON.Axis.Y),
        z: toLocal(BABYLON.Axis.Z),
      });
    });
  });

  // Set up observable to apply real-time bone rotation offsets (posture sliders)
  // Per-bone smoothing state: when a bone flips between "driven by animation"
  // and "resting at bind+offset" (clip with track ↔ clip without), the pose
  // source changes instantly and the bone snaps. Blend over a short window.
  const boneWasAnimated = new Map();   // uniqueId → bool
  const boneLastFinal = new Map();     // uniqueId → Quaternion (last applied)
  const boneBlend = new Map();         // uniqueId → { from: Quaternion, t: number }
  const BLEND_SECS = 0.18;
  activeCharacter.boneOffsetObserver = scene.onAfterAnimationsObservable.add(() => {
    if (!activeCharacter) return;
    const dt = scene.getEngine().getDeltaTime() / 1000;

    // 1. Gather all unique node IDs that are currently animated by any playing animation group
    const animatedNodes = new Set();
    scene.animationGroups.forEach(ag => {
      if (ag.isPlaying) {
        ag.targetedAnimations.forEach(ta => {
          if (ta.target) {
            animatedNodes.add(ta.target.uniqueId);
          }
        });
      }
    });

    const armAngle = charTransformConfig.ARM_SPREAD_ANGLE || 0;
    const armSplay = charTransformConfig.ARM_SPLAY_ANGLE || 0;
    const shoulderRaise = charTransformConfig.SHOULDER_RAISE_ANGLE || 0;
    const legAngle = charTransformConfig.LEG_SPREAD_ANGLE || 0;
    const spineAngle = charTransformConfig.SPINE_STRAIGHTEN_ANGLE || 0;
    const hipsTilt = charTransformConfig.HIPS_TILT_ANGLE || 0;
    const handsOpenClose = charTransformConfig.HANDS_OPEN_CLOSE || 0;

    // 2. Loop through character bones and apply offsets about bind-world axes
    scene.skeletons.forEach(skel => {
      skel.bones.forEach(bone => {
        const node = bone.getTransformNode();
        if (!node || !node.rotationQuaternion) return;
        const axes = boneOffsetAxes.get(node.uniqueId);
        if (!axes) return;

        const id = node.uniqueId;
        const isAnimated = animatedNodes.has(id);
        if (!isAnimated) {
          // In rig mode the Force-Pose (T/A) rotations become the base the
          // posture sliders layer on top of; otherwise reset to the bind pose.
          const base = autoRigState?.rigPoseBase?.get(id) || originalBoneRotations.get(id);
          if (base) {
            node.rotationQuaternion.copyFrom(base);
          }
        }

        const apply = (axis, deg) => {
          if (deg === 0) return;
          const q = BABYLON.Quaternion.RotationAxis(axis, deg * Math.PI / 180);
          node.rotationQuaternion.multiplyToRef(q, node.rotationQuaternion);
        };

        switch (axes.role) {
          case 'shoulderL':
            apply(axes.z, armAngle + shoulderRaise);
            apply(axes.y, -armSplay);
            break;
          case 'shoulderR':
            apply(axes.z, -(armAngle + shoulderRaise));
            apply(axes.y, armSplay);
            break;
          case 'armL':
            // counter shoulder raise: arm keeps world orientation (pure shrug)
            apply(axes.z, armAngle - shoulderRaise);
            apply(axes.y, -armSplay);
            break;
          case 'armR':
            apply(axes.z, -(armAngle - shoulderRaise));
            apply(axes.y, armSplay);
            break;
          case 'legL':
            apply(axes.z, -legAngle);
            apply(axes.x, -hipsTilt); // counter: feet keep world orientation
            break;
          case 'legR':
            apply(axes.z, legAngle);
            apply(axes.x, -hipsTilt);
            break;
          case 'spine':
            apply(axes.x, spineAngle);
            if (axes.isSpineRoot) apply(axes.x, -hipsTilt); // counter: torso stays
            break;
          case 'hips':
            apply(axes.x, hipsTilt);
            break;
          case 'fingerL':
            apply(axes.curlAxis, -handsOpenClose * axes.curlFactor);
            break;
          case 'fingerR':
            apply(axes.curlAxis, handsOpenClose * axes.curlFactor);
            break;
        }

        // Pose-source switch (animated ↔ rest) → blend instead of snapping
        const wasAnimated = boneWasAnimated.get(id);
        if (wasAnimated !== undefined && wasAnimated !== isAnimated) {
          const last = boneLastFinal.get(id);
          if (last) boneBlend.set(id, { from: last.clone(), t: 0 });
        }
        const blend = boneBlend.get(id);
        if (blend) {
          blend.t += dt;
          const k = blend.t / BLEND_SECS;
          if (k >= 1) {
            boneBlend.delete(id);
          } else {
            BABYLON.Quaternion.SlerpToRef(blend.from, node.rotationQuaternion, k, node.rotationQuaternion);
          }
        }

        boneWasAnimated.set(id, isAnimated);
        let last = boneLastFinal.get(id);
        if (!last) { last = new BABYLON.Quaternion(); boneLastFinal.set(id, last); }
        last.copyFrom(node.rotationQuaternion);
      });
    });
  });

  // Apply live transformations immediately
  applyLiveTransformations();

  // Apply mappings immediately so standard keys (Roll, Jump_Loop, etc.) are in animCtrl.g
  // before the first render frame ticks. autoMapAnimations() later will re-run but this
  // prevents the one-frame window where play('Roll') fires before setAnimation('Roll', ...).
  applyAnimationsToController();

  // Camera follow
  let hasMadeInitialWalk = false;
  const cameraFollowObserver = () => {
    if (!activeCharacter) return;
    if (autoRigState) return; // rig mode: user pans freely (right-drag), don't recenter
    const deflection = activeCharacter.charCtrl.visualLocalY - activeCharacter.charCtrl.targetLocalY;
    const currentScaleY = activeCharacter.playerCapsule.scaling.y;
    const tgt = activeCharacter.playerCapsule.position.add(new BABYLON.Vector3(0, (lookOffset + deflection) * currentScaleY, 0));
    const cameraDt = Math.min(0.05, scene.getEngine().getDeltaTime() / 1000);
    camera.target = BABYLON.Vector3.Lerp(camera.target, tgt, 1 - Math.exp(-8 * cameraDt));

    if (activeCharacter.charCtrl.grounded && !hasMadeInitialWalk) {
      hasMadeInitialWalk = true;
      setTimeout(() => {
        if (activeCharacter && activeCharacter.charCtrl) {
          activeCharacter.charCtrl.keys['KeyW'] = true;
          setTimeout(() => {
            if (activeCharacter && activeCharacter.charCtrl) activeCharacter.charCtrl.keys['KeyW'] = false;
          }, 100);
        }
      }, 150);
    }
  };
  scene.registerBeforeRender(cameraFollowObserver);
  activeCharacter.cameraFollowObserver = cameraFollowObserver;

  charCtrl.callbacks.onStateChange = (state) => {
    const el = document.getElementById('hud-state');
    if (el) el.textContent = state;
  };
  charCtrl.callbacks.onSpeedChange = (spd) => {
    const el = document.getElementById('hud-speed');
    if (el) el.textContent = spd.toFixed(2) + ' m/s';
  };

  // Refresh UI
  autoMapAnimations();
  renderAnimationsMappingTab();
  renderCustomAnimationsTab();
  renderAnimationLibrary();
  updateExportCode();
}

// ═══════════════════════════════════════════════════════════
// ANIMATION DELETE
// ═══════════════════════════════════════════════════════════
function deleteAnimation(animName) {
  globalThis.BuilderMotion?.forget(animName);
  detectedAnimations = detectedAnimations.filter(n => n !== animName);
  deletedAnimationNames.add(animName);

  // Clear any mappings pointing to this animation
  Object.keys(animMappings).forEach(key => {
    if (animMappings[key] && animMappings[key].animName === animName) {
      animMappings[key] = { animName: 'None', from: 0, to: 100, autoMapped: true };
    }
  });
  customAnimations.forEach(cust => {
    if (cust.animName === animName) cust.animName = 'None';
  });

  // Remove from BJS animCtrl if loaded
  if (activeCharacter && activeCharacter.rawAnimationGroups) {
    const group = activeCharacter.rawAnimationGroups.find(g => cleanAnimName(g.name) === animName);
    if (group) {
      group.stop();
      group.dispose();
      activeCharacter.rawAnimationGroups = activeCharacter.rawAnimationGroups.filter(g => cleanAnimName(g.name) !== animName);
    }
  }

  renderAnimationLibrary();
  renderAnimationsMappingTab();
  renderCustomAnimationsTab();
  updateExportCode();
  showToast(`Removed animation: ${animName}`);
}

// ═══════════════════════════════════════════════════════════
// SKELETON UI
// ═══════════════════════════════════════════════════════════
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderSkeletonHealth(health) {
  const el = document.getElementById('skeleton-health');
  if (!el) return;
  if (!health) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }

  const labels = {
    excellent: 'Excellent',
    good: 'Good',
    'needs-review': 'Needs Review',
    blocked: 'Blocked'
  };
  const m = health.metrics || {};
  const height = Number.isFinite(Number(m.height)) ? Number(m.height).toFixed(2) : 'n/a';
  const bounds = Array.isArray(m.boundsSize)
    ? m.boundsSize.map(v => Number(v).toFixed(2)).join(' x ')
    : 'n/a';
  const checks = (health.checks || []).slice(0, 6);
  const issueCount = (health.checks || []).filter(c => c.severity === 'warn' || c.severity === 'error').length;
  const summary = issueCount
    ? `${issueCount} issue${issueCount !== 1 ? 's' : ''} found. Review the notes before exporting or retargeting.`
    : 'Ready for controller mapping, retargeting and export.';
  const actions = [];
  if (!skeletonInfo?.hasSkin || (health.missingBones || []).some(b => b.critical)) {
    actions.push({ action: 'autorig', label: skeletonInfo?.hasSkin ? 'Adjust Rig' : 'Start Auto-Rig' });
  }
  if (Number(m.height) > 5 || (Number(m.height) > 0 && Number(m.height) < 0.5)) {
    actions.push({ action: 'scale', label: 'Auto-Fit Scale' });
  }
  if (!m.animationCount) actions.push({ action: 'animations', label: 'Map Animations' });
  actions.push({ action: 'physics', label: 'Tune Controller' });

  // Server skinning report from the last Apply Rig (X-Autorig-Report header)
  let rigReportHtml = '';
  if (lastAutoRigReport && Number.isFinite(lastAutoRigReport.score)) {
    const r = lastAutoRigReport;
    const sev = r.score < 60 ? 'error' : r.score < 85 || r.diagnostics?.status === 'review' ? 'warn' : 'pass';
    const tags = [
      r.geodesicWeights ? 'geodesic weights' : 'euclidean weights',
      r.twistBones ? 'twist bones' : null,
      r.boneOrientation === 'aligned' ? 'bone-aligned joints' : null,
      r.symmetrized ? 'symmetrized' : null,
      r.propsAttached ? `${r.propsAttached} prop(s) attached` : null,
      r.guessMethod ? `guess: ${r.guessMethod}` : null,
      r.restValidation?.passed ? 'rest shape verified' : null,
      r.fingerSkinning?.activeHands?.length ? `finger skinning: ${r.fingerSkinning.activeHands.join(' / ')}` : 'solid hand weights',
    ].filter(Boolean).join(' · ');
    const notes = (r.notes || []).join(' ');
    rigReportHtml = `
      <div class="health-check ${sev}">
        <span class="health-dot"></span>
        <div>
          <strong>Auto-Rig influence checks: ${Math.round(r.score)}/100${r.diagnostics?.status === 'review' ? ' · Placement needs review' : ''}</strong>
          <p>${escapeHtml(tags)}${notes ? ' — ' + escapeHtml(notes) : ''}</p>
          <p>${escapeHtml(r.scoreScope || 'Check the joint placement and test animation before export.')}</p>
        </div>
      </div>`;
  }

  if (lastAutoRigReport?.mode === 'adjust') {
    const r = lastAutoRigReport;
    rigReportHtml = `<div class="health-check ${r.notes?.length ? 'warn' : 'pass'}">
      <span class="health-dot"></span><div>
        <strong>Rig adjusted: ${Number(r.adjustedJoints) || 0} joint(s) moved</strong>
        <p>${escapeHtml((r.notes || []).join(' ') || 'Original skin weights and rest shape preserved.')}</p>
      </div></div>`;
  }

  // Retarget report from the last animation merge (X-Merge-Report header)
  let mergeReportHtml = '';
  if (lastMergeReport) {
    const r = lastMergeReport;
    const warnings = (r.hierarchyMismatches?.length || 0) + (r.duplicateTracksDropped || 0) + (r.morph?.dropped || 0);
    const clamped = (r.groundTop || []).some(c => c.clamped);
    const tags = [
      Number.isFinite(r.rootMotionScale) ? `root motion ×${Number(r.rootMotionScale).toFixed(3)}` : null,
      r.groundCorrected ? `ground fixed on ${r.groundCorrected} clip(s), max ${(Number(r.groundMaxShift) * 100).toFixed(1)} cm` : 'ground unchanged',
      r.quaternionRepairs ? `${r.quaternionRepairs} rotation glitch(es) repaired` : null,
      r.duplicateTracksDropped ? `${r.duplicateTracksDropped} duplicate track(s) dropped` : null,
      r.morph?.retargeted ? `${r.morph.retargeted} morph track(s)` : null,
      r.morph?.dropped ? `${r.morph.dropped} unmatched morph track(s)` : null,
    ].filter(Boolean).join(' · ');
    const detail = [
      ...(r.hierarchyMismatches || []).map(m => `Hierarchy: ${m}`),
      ...Object.entries(r.groundSkipped || {}).map(([reason, count]) => `Ground skipped (${reason}): ${count}`),
      ...(r.notes || []),
    ].join(' ');
    mergeReportHtml = `
      <div class="health-check ${warnings || clamped ? 'warn' : 'pass'}">
        <span class="health-dot"></span>
        <div>
          <strong>Retarget report</strong>
          <p>${escapeHtml(tags)}</p>
          ${detail ? `<p>${escapeHtml(detail)}</p>` : ''}
        </div>
      </div>`;
  }

  const mapping = skeletonInfo?.mapping;
  let mappingHtml = '';
  if (mapping?.entries?.length) {
    const mappedCount = mapping.entries.filter(entry => entry.node).length;
    const duplicateCount = mapping.duplicates?.length || 0;
    const candidates = Array.isArray(mapping.candidateNodes) ? mapping.candidateNodes : [];
    mappingHtml = `
      <details class="bone-mapping-audit">
        <summary>Canonical bone assignment: ${mappedCount}/${mapping.entries.length}${duplicateCount ? ` · ${duplicateCount} duplicate role(s)` : ''}</summary>
        <p class="bone-mapping-help">Auto-detected assignments are used by default. Select an exact node only to correct an ambiguous or wrong role.</p>
        <div class="bone-mapping-table" role="table" aria-label="Canonical bone assignment confidence">
          ${mapping.entries.map(entry => `
            <div class="bone-mapping-row ${entry.node ? '' : 'unresolved'}" role="row">
              <code role="cell">${escapeHtml(entry.canonical)}</code>
              <select class="bone-mapping-select" data-canonical="${escapeHtml(entry.canonical)}" aria-label="Node assigned to ${escapeHtml(entry.canonical)}">
                <option value="">Auto: ${escapeHtml(entry.node || 'Unresolved')}</option>
                ${candidates.map(name => `<option value="${escapeHtml(name)}" ${boneMapOverrides[entry.canonical] === name ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}
              </select>
              <strong role="cell">${Math.round((entry.confidence || 0) * 100)}%</strong>
              <small role="cell">${escapeHtml(entry.reason || '')}</small>
            </div>`).join('')}
        </div>
      </details>`;
  }

  el.innerHTML = `
    <div class="health-head">
      <div class="health-score ${escapeHtml(health.status)}">${Math.round(health.score || 0)}</div>
      <div>
        <div class="health-title">
          <strong>Rig Health Check</strong>
          <span class="health-status">${escapeHtml(labels[health.status] || health.status || 'Unknown')}</span>
        </div>
        <div class="health-summary">${escapeHtml(summary)} ${bodyPlanLabel(health.bodyPlan)} coverage: ${Math.round(health.coverage || 0)}%.</div>
      </div>
    </div>
    <div class="health-metrics">
      <div class="health-metric"><span>Height</span><strong>${escapeHtml(height)} u</strong></div>
      <div class="health-metric"><span>Bounds</span><strong>${escapeHtml(bounds)}</strong></div>
      <div class="health-metric"><span>Geometry</span><strong>${escapeHtml(m.meshCount || 0)} mesh / ${escapeHtml(m.vertexCount || 0)} verts</strong></div>
      <div class="health-metric"><span>Animations</span><strong>${escapeHtml(m.animationCount || 0)} clips</strong></div>
    </div>
    <div class="health-checks">
      ${checks.map(check => `
        <div class="health-check ${escapeHtml(check.severity)}">
          <span class="health-dot"></span>
          <div>
            <strong>${escapeHtml(check.title)}</strong>
            <p>${escapeHtml(check.detail)}</p>
          </div>
        </div>
      `).join('')}
      ${rigReportHtml}
      ${mergeReportHtml}
    </div>
    ${mappingHtml}
    <div class="health-actions">
      ${actions.map(item => `<button class="health-action" data-health-action="${escapeHtml(item.action)}">${escapeHtml(item.label)}</button>`).join('')}
    </div>
  `;
  el.style.display = 'block';
  el.querySelectorAll('.bone-mapping-select').forEach(select => {
    select.addEventListener('change', () => {
      const canonical = select.dataset.canonical;
      if (select.value) boneMapOverrides[canonical] = select.value;
      else delete boneMapOverrides[canonical];
      updateExportCode();
      showToast(select.value
        ? `Bone override saved: ${canonical} → ${select.value}. Re-merge animations to apply it.`
        : `Bone override cleared: ${canonical}.`);
    });
  });
}

function expandCollapsible(targetId, open = true) {
  const content = document.getElementById(targetId);
  if (!content) return;
  content.classList.toggle('collapsed', !open);
  const header = document.querySelector(`[data-target="${targetId}"]`);
  const chevron = header?.querySelector('.chevron');
  if (chevron) chevron.textContent = open ? '▾' : '▸';
}

function renderSkeletonSection(info) {
  const section = document.getElementById('section-skeleton');
  if (section) section.style.display = 'block';
  // The rig card says it all when the skeleton is fine; open the details when not.
  const poor = !info.hasSkin || !info.boneCount || /needs-review|blocked/.test(info.health?.status || '');
  if (poor) {
    expandCollapsible('skeleton-content');
    if (section) section.dataset.opened = 'auto';
  } else if (section?.dataset?.opened) {
    delete section.dataset.opened;
    expandCollapsible('skeleton-content', false);
  }
  renderExportChecklist();

  const noticEl = document.getElementById('skeleton-notice');
  const treeEl = document.getElementById('skeleton-tree');
  const countBadge = document.getElementById('bone-count-badge');
  const typeBadge = document.getElementById('skeleton-type-badge');
  const poseBadge = document.getElementById('skeleton-pose-badge');
  if (!treeEl) return;

  treeEl.innerHTML = '';
  renderRigCard();
  renderSkeletonHealth(info.health);
  if (countBadge) countBadge.textContent = `${info.boneCount} bone${info.boneCount !== 1 ? 's' : ''}`;

  if (typeBadge) {
    if (info.skeletonType && info.skeletonType.label) {
      typeBadge.textContent = info.skeletonType.label;
      typeBadge.style.display = 'inline-block';
      typeBadge.style.backgroundColor = (info.skeletonType.color || '#6b7280') + '24';
      typeBadge.style.borderColor = info.skeletonType.color || '#6b7280';
      typeBadge.style.color = info.skeletonType.color || '#6b7280';
    } else {
      typeBadge.style.display = 'none';
    }
  }

  if (poseBadge) {
    if (info.poseStyle && info.poseStyle !== 'UNKNOWN' && (info.health?.bodyPlan || 'humanoid') === 'humanoid') {
      poseBadge.textContent = info.poseStyle;
      poseBadge.style.display = 'inline-block';
      if (info.poseStyle === 'T-POSE') {
        poseBadge.style.backgroundColor = 'rgba(16, 185, 129, 0.12)';
        poseBadge.style.borderColor = 'rgba(16, 185, 129, 0.45)';
        poseBadge.style.color = '#34d399';
      } else {
        poseBadge.style.backgroundColor = 'rgba(245, 158, 11, 0.12)';
        poseBadge.style.borderColor = 'rgba(245, 158, 11, 0.45)';
        poseBadge.style.color = '#fbbf24';
      }
    } else {
      poseBadge.style.display = 'none';
    }
  }

  if (!info.hasSkin || info.boneCount === 0) {
    if (noticEl) noticEl.style.display = 'flex';
    showAutoRigControls(true, false);
    return;
  }
  if (noticEl) noticEl.style.display = 'none';
  showAutoRigControls(true, true); // allow re-rigging an existing skeleton

  // Build tree sorted by depth
  const sorted = [...info.bones].sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
  sorted.forEach(bone => {
    const row = document.createElement('div');
    row.className = 'skeleton-bone';
    row.style.paddingLeft = `${12 + bone.depth * 16}px`;

    const isLeaf = bone.children.length === 0;
    row.innerHTML = `
      <span class="bone-icon">${isLeaf ? '◦' : '▸'}</span>
      <span class="bone-name">${bone.name}</span>
      ${bone.children.length > 0 ? `<span class="bone-children-count">${bone.children.length}</span>` : ''}
    `;
    treeEl.appendChild(row);
  });
}

function renderSkeletonSectionFromBJS() {
  if (!activeCharacter) return;
  renderExportChecklist();
  const skeletons = scene.skeletons;
  const section = document.getElementById('section-skeleton');
  if (section) section.style.display = 'block';
  expandCollapsible('skeleton-content');

  const noticEl = document.getElementById('skeleton-notice');
  const treeEl = document.getElementById('skeleton-tree');
  const countBadge = document.getElementById('bone-count-badge');
  const typeBadge = document.getElementById('skeleton-type-badge');
  const poseBadge = document.getElementById('skeleton-pose-badge');
  renderSkeletonHealth(null);
  if (typeBadge) typeBadge.style.display = 'none';
  if (poseBadge) poseBadge.style.display = 'none';
  if (!treeEl) return;

  treeEl.innerHTML = '';

  if (!skeletons || skeletons.length === 0) {
    if (noticEl) noticEl.style.display = 'flex';
    if (countBadge) countBadge.textContent = '0 bones';
    showAutoRigControls(true, false);
    return;
  }

  if (noticEl) noticEl.style.display = 'none';
  showAutoRigControls(true, true); // allow re-rigging an existing skeleton

  let totalBones = 0;
  skeletons.forEach((skel, si) => {
    if (skeletons.length > 1) {
      const hdr = document.createElement('div');
      hdr.className = 'bone-skeleton-label';
      hdr.textContent = skel.name || `Skeleton ${si + 1}`;
      treeEl.appendChild(hdr);
    }

    const bones = skel.bones;
    totalBones += bones.length;
    bones.forEach(bone => {
      const depth = (function getDepth(b) {
        let d = 0; let p = b.getParent();
        while (p) { d++; p = p.getParent(); }
        return d;
      })(bone);

      const isLeaf = bone.children.length === 0;
      const row = document.createElement('div');
      row.className = 'skeleton-bone';
      row.style.paddingLeft = `${12 + depth * 16}px`;
      row.innerHTML = `
        <span class="bone-icon">${isLeaf ? '◦' : '▸'}</span>
        <span class="bone-name">${bone.name}</span>
        ${bone.children.length > 0 ? `<span class="bone-children-count">${bone.children.length}</span>` : ''}
      `;
      treeEl.appendChild(row);
    });
  });

  if (countBadge) countBadge.textContent = `${totalBones} bone${totalBones !== 1 ? 's' : ''}`;
}

// ═══════════════════════════════════════════════════════════
// AUTO-RIG (skeleton generation for skinless meshes)
// ═══════════════════════════════════════════════════════════
let autoRigState = null; // { markers: Map<name, mesh>, gizmoManager, height }
let autoRigBodyMeshIds = null; // null = server heuristic; array = explicit user selection
let autoRigRequest = null;
let autoRigModelRevision = 0;

function beginAutoRigRequest(kind) {
  autoRigRequest?.controller.abort();
  const request = { kind, controller: new AbortController(), revision: autoRigModelRevision };
  autoRigRequest = request;
  return request;
}

function isCurrentAutoRigRequest(request) {
  return autoRigRequest === request && request.revision === autoRigModelRevision && !request.controller.signal.aborted;
}

function sameAutoRigLayout(a, b) {
  return !!a && !!b && a.bodyPlan === b.bodyPlan && a.fingerCount === b.fingerCount &&
    JSON.stringify(a.bodyMeshIds?.slice().sort() ?? null) === JSON.stringify(b.bodyMeshIds?.slice().sort() ?? null);
}

// ── Marker undo/redo (Ctrl+Z / Ctrl+Y while in rig mode) ─────────────────────
// Snapshots hold the FULL marker set (position + rotation), captured right
// before any mutating action: gizmo drag, tap-to-place, snap-to-body, side
// swap or preset load. Restoring also re-derives the rest-space canonicals.
const markerHistory = { undo: [], redo: [] };
let lastAutoRigReport = null; // server skin-quality report from the last Apply Rig
let lastMergeReport = null; // server retarget report from the last animation merge

function snapshotMarkers() {
  const st = autoRigState;
  if (!st) return null;
  const snap = [];
  st.markers.forEach((m, name) => snap.push({
    name,
    pos: m.position.asArray(),
    rot: m.rotationQuaternion ? m.rotationQuaternion.asArray() : null,
  }));
  return snap;
}

function pushMarkerUndo() {
  const snap = snapshotMarkers();
  if (!snap) return;
  markerHistory.undo.push(snap);
  if (markerHistory.undo.length > 60) markerHistory.undo.shift();
  markerHistory.redo.length = 0;
}

function restoreMarkerSnapshot(snap) {
  const st = autoRigState;
  if (!st || !snap) return;
  for (const e of snap) {
    const m = st.markers.get(e.name);
    if (!m) continue;
    m.position.fromArray(e.pos);
    if (e.rot) {
      if (!m.rotationQuaternion) m.rotationQuaternion = BABYLON.Quaternion.Identity();
      BABYLON.Quaternion.FromArrayToRef(e.rot, 0, m.rotationQuaternion);
    }
    st.updateCanonicalFromMarker?.(m);
  }
}

function undoMarkerEdit() {
  if (!autoRigState || !markerHistory.undo.length) return;
  markerHistory.redo.push(snapshotMarkers());
  restoreMarkerSnapshot(markerHistory.undo.pop());
  showToast('↶ Marker undo');
}

function redoMarkerEdit() {
  if (!autoRigState || !markerHistory.redo.length) return;
  markerHistory.undo.push(snapshotMarkers());
  restoreMarkerSnapshot(markerHistory.redo.pop());
  showToast('↷ Marker redo');
}

// ── Marker layout presets (save/load JSON) ───────────────────────────────────
// Positions are stored normalized by character height, so a layout saved on
// one character can seed a similarly-proportioned one at a different scale.
function saveMarkerLayoutPreset() {
  const st = autoRigState;
  if (!st) { showToast('Enter Auto-Rig mode first.', true); return; }
  const data = { version: 1, height: st.height, joints: {} };
  st.markers.forEach((m, name) => {
    const p = st.canonical?.get(name) || m.position;
    data.joints[name] = [p.x, p.y, p.z];
  });
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'marker_layout.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  showToast('Marker layout saved.');
}

async function loadMarkerLayoutPreset(file) {
  const st = autoRigState;
  if (!st || !file) return;
  try {
    const data = JSON.parse(await file.text());
    if (autoRigState !== st) return;
    if (!data || typeof data.joints !== 'object') throw new Error('Not a marker layout file.');
    pushMarkerUndo();
    const scale = (Number(data.height) > 1e-6 && st.height > 1e-6) ? st.height / Number(data.height) : 1;
    let applied = 0;
    for (const [name, p] of Object.entries(data.joints)) {
      const m = st.markers.get(name);
      if (!m || !Array.isArray(p) || p.length !== 3 || p.some(v => !Number.isFinite(v))) continue;
      m.position.set(p[0] * scale, p[1] * scale, p[2] * scale);
      st.updateCanonicalFromMarker?.(m);
      applied++;
    }
    showToast(`Marker layout loaded (${applied} joints${scale !== 1 ? `, ×${scale.toFixed(2)} scaled` : ''}).`);
  } catch (err) {
    console.error('[autorig] layout preset load failed:', err);
    showToast('Invalid marker layout file: ' + err.message, true);
  }
}
// Exact joint world coords the user last applied (server render-world space).
// Re-entering Auto-Rig restores THESE verbatim instead of re-guessing from the
// post-merge bind pose — the default-animation merge after Apply nudges the
// bind (T-pose adjust, arm-droop), which otherwise made carefully-placed
// markers jump on re-entry. Keyed nowhere: it's the whole joint map + a token
// identifying which character buffer it belongs to.
let lastAppliedRig = null; // { joints: {name:[x,y,z]}, forBuffer: ArrayBuffer }

// Marker color groups (Mixamo-style legend: each anatomical group gets a color)
const AUTORIG_JOINT_GROUPS = [
  { id: 'head', label: 'Head / Neck', color: '#22d3ee', joints: ['Head', 'Neck'] },
  { id: 'spine', label: 'Spine', color: '#a78bfa', joints: ['Spine', 'Spine1', 'Spine2'] },
  { id: 'shoulder', label: 'Shoulders', color: '#60a5fa', joints: ['LeftShoulder', 'RightShoulder', 'LeftArm', 'RightArm'] },
  { id: 'elbow', label: 'Elbows', color: '#fde047', joints: ['LeftForeArm', 'RightForeArm'] },
  { id: 'wrist', label: 'Wrists', color: '#4ade80', joints: ['LeftHand', 'RightHand'] },
  {
    id: 'fingers', label: 'Fingers', color: '#2dd4bf', joints: [
      ...['Left', 'Right'].flatMap(side => ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'].flatMap(finger =>
        [1, 2, 3].map(n => `${side}Hand${finger}${n}`)))
    ]
  },
  { id: 'groin', label: 'Hips / Groin', color: '#f472b6', joints: ['Hips', 'LeftUpLeg', 'RightUpLeg'] },
  { id: 'knee', label: 'Knees', color: '#fb923c', joints: ['LeftLeg', 'RightLeg'] },
  { id: 'foot', label: 'Feet / Toes', color: '#f87171', joints: ['LeftFoot', 'RightFoot', 'LeftToeBase', 'RightToeBase'] },
  { id: 'tail', label: 'Tail', color: '#c084fc', joints: ['Tail1', 'Tail2', 'Tail3'], also: /^Tail\d+$/ },
  { id: 'legs', label: 'Legs', color: '#fb923c', joints: [], also: /^(Left|Right)Leg\d+_\d$/ },
  { id: 'wings', label: 'Wings', color: '#60a5fa', joints: [], also: /^(Left|Right)Wing\d$/ },
  { id: 'fins', label: 'Fins', color: '#2dd4bf', joints: [], also: /^(Left|Right)?Fin\d*_?\d?$/ },
  { id: 'ears', label: 'Ears', color: '#4ade80', joints: [], also: /^(Left|Right)Ear\d$/ },
  { id: 'tentacles', label: 'Tentacles', color: '#fde047', joints: [], also: /^(Left|Right)?Tentacle\d+_\d+$/ },
];
AUTORIG_JOINT_GROUPS.find(g => g.id === 'spine').also = /^Spine\d+$/;
AUTORIG_JOINT_GROUPS.find(g => g.id === 'head').also = /^Neck\d+$/;

// Friendly anatomical names shown in the hover tooltip
const AUTORIG_JOINT_LABELS = {
  Hips: 'Hips', Spine: 'Lower Spine', Spine1: 'Mid Spine', Spine2: 'Chest',
  Neck: 'Neck', Head: 'Head',
  LeftShoulder: 'Left Clavicle', LeftArm: 'Left Shoulder', LeftForeArm: 'Left Elbow', LeftHand: 'Left Wrist',
  RightShoulder: 'Right Clavicle', RightArm: 'Right Shoulder', RightForeArm: 'Right Elbow', RightHand: 'Right Wrist',
  LeftUpLeg: 'Left Hip (Groin)', LeftLeg: 'Left Knee', LeftFoot: 'Left Ankle', LeftToeBase: 'Left Toes',
  RightUpLeg: 'Right Hip (Groin)', RightLeg: 'Right Knee', RightFoot: 'Right Ankle', RightToeBase: 'Right Toes',
  Tail1: 'Tail Base', Tail2: 'Tail Middle', Tail3: 'Tail Tip',
};

function autoRigJointLabel(name) {
  if (AUTORIG_JOINT_LABELS[name]) return AUTORIG_JOINT_LABELS[name];
  const finger = /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)([123])$/.exec(name);
  if (finger) {
    const segment = { 1: 'Base knuckle', 2: 'Middle joint', 3: 'Fingertip joint' }[finger[3]];
    return `${finger[1]} ${finger[2]} · ${segment}`;
  }
  // Creature chains: “LeftLeg2_3” → “Left leg 2 · joint 3”.
  const chain = /^(Left|Right)?(Leg|Wing|Fin|Ear|Tentacle|Tail|Neck|Spine)(\d+)(?:_(\d+))?$/.exec(name);
  if (chain) {
    const [, side, part, a, b] = chain, what = `${side ? `${side} ${part.toLowerCase()}` : part}`;
    return b ? `${what} ${a} · joint ${b}` : `${what} · joint ${a}`;
  }
  return name;
}

function autoRigGroupOf(jointName) {
  return AUTORIG_JOINT_GROUPS.find(g => g.joints.includes(jointName)) || AUTORIG_JOINT_GROUPS.find(g => g.also?.test(jointName)) || null;
}

function renderAutoRigLegend(markers, gizmoManager) {
  const el = document.getElementById('autorig-legend');
  if (!el) return;

  const activeMarkers = markers || autoRigState?.markers;
  const activeGizmo = gizmoManager || autoRigState?.gizmoManager;
  if (!activeMarkers) return;

  const attachedJoint = activeGizmo?.attachedMesh?.metadata?.autorigJoint;

  el.innerHTML = `<div class="autorig-legend-title" style="margin-bottom: 8px;">Joint Markers<br>(Ctrl+Click Mesh to Place)</div>` +
    AUTORIG_JOINT_GROUPS.map(g => {
      // Only joints present in the active layout (finger count / body plan)
      const present = [...g.joints.filter(j => activeMarkers.has(j)), ...[...activeMarkers.keys()].filter(j => !g.joints.includes(j) && autoRigGroupOf(j) === g)];
      if (!present.length) return '';
      const jointButtons = present.map(j => {
        const activeClass = (j === attachedJoint) ? 'active' : '';
        const label = autoRigJointLabel(j);
        return `<button class="autorig-joint-btn ${activeClass}" data-joint="${j}" style="border-color:${g.color};">
          ${label}
        </button>`;
      }).join('');

      return `
        <div class="autorig-legend-group">
          <div class="autorig-legend-group-header">
            <span class="autorig-legend-dot" style="background:${g.color};color:${g.color};"></span>
            <span class="autorig-legend-group-label">${g.label}</span>
          </div>
          <div class="autorig-legend-buttons">
            ${jointButtons}
          </div>
        </div>
      `;
    }).join('');

  el.querySelectorAll('.autorig-joint-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const jointName = btn.dataset.joint;
      const m = activeMarkers.get(jointName);
      if (m && activeGizmo) {
        activeGizmo.attachToMesh(m);
        renderAutoRigLegend(activeMarkers, activeGizmo);
      }
    });
  });
}

function showAutoRigControls(show, hasExistingSkin = false) {
  const wrap = document.getElementById('autorig-controls');
  if (!wrap) return;
  wrap.style.display = (show && isServerAvailable && characterGlbBuffer) ? 'block' : 'none';
  const startBtn = document.getElementById('btn-autorig-start');
  if (startBtn) {
    startBtn.textContent = hasExistingSkin
      ? '💀 Adjust Skeleton (keeps artist weights)'
      : '💀 Generate Skeleton (Auto-Rig)';
  }
  if (!show) cancelAutoRigAdjust();
}

// Body plan + finger count selected in the panel (sent to the server for both
// the joint guess and the final rig — they define the generated hierarchy).
// "Automatic" resolves to the layout detected on this model (humanoid with
// five fingers until the analysis says otherwise).
function getAutoRigLayoutOptions() {
  const selection = autoRigLayoutSelection();
  const options = {
    bodyPlan: selection.bodyPlan === 'auto' ? (autoRigDetectedLayout.bodyPlan || 'humanoid') : selection.bodyPlan,
    fingerCount: selection.fingerCount === 'auto'
      ? (Number.isInteger(autoRigDetectedLayout.fingerCount) ? autoRigDetectedLayout.fingerCount : 5)
      : Number(selection.fingerCount),
  };
  if (Array.isArray(autoRigBodyMeshIds)) options.bodyMeshIds = [...autoRigBodyMeshIds];
  return options;
}

// "Automatic (detected: …)" labels on the layout selectors.
function syncAutoRigLayoutHints() {
  const resolved = getAutoRigLayoutOptions();
  const planAuto = document.querySelector?.('#autorig-body-plan option[value="auto"]');
  if (planAuto) planAuto.textContent = `✨ Automatic${autoRigDetectedLayout.bodyPlan ? ` (${bodyPlanLabel(resolved.bodyPlan).toLowerCase()})` : ''}`;
  const fingerAuto = document.querySelector?.('#autorig-finger-count option[value="auto"]');
  if (fingerAuto) fingerAuto.textContent = `✨ Automatic${Number.isInteger(autoRigDetectedLayout.fingerCount) ? ` (${resolved.fingerCount} fingers)` : ''}`;
}

function renderAutoRigMeshSelection(selection) {
  const fieldset = document.getElementById('autorig-mesh-selection');
  const list = document.getElementById('autorig-mesh-list');
  if (!fieldset || !list) return;
  const meshes = Array.isArray(selection?.meshes) ? selection.meshes : [];
  fieldset.style.display = meshes.length > 1 ? '' : 'none';
  list.replaceChildren();
  if (meshes.length <= 1) return;

  // Reconcile a manual selection with the freshly analyzed file. IDs are
  // deterministic per GLB, but never let stale IDs silently select nothing.
  const known = new Set(meshes.map(mesh => mesh.id));
  if (Array.isArray(autoRigBodyMeshIds) && !autoRigBodyMeshIds.some(id => known.has(id))) {
    autoRigBodyMeshIds = null;
  }
  for (const mesh of meshes) {
    const label = document.createElement('label');
    label.className = 'autorig-mesh-option';
    label.title = `${mesh.name} — ${Number(mesh.vertices).toLocaleString()} vertices`;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = Array.isArray(autoRigBodyMeshIds)
      ? autoRigBodyMeshIds.includes(mesh.id)
      : mesh.selected;
    checkbox.dataset.meshId = mesh.id;
    const name = document.createElement('span');
    name.textContent = mesh.name;
    const stats = document.createElement('small');
    stats.textContent = `${Number(mesh.vertices).toLocaleString()} vtx`;
    label.append(checkbox, name, stats);
    list.append(label);
    checkbox.addEventListener('change', () => {
      const selected = [...list.querySelectorAll('input:checked')].map(input => input.dataset.meshId);
      if (!selected.length) {
        checkbox.checked = true;
        showToast('At least one body mesh must remain selected.', true);
        return;
      }
      autoRigBodyMeshIds = selected;
    });
  }
  const autoButton = document.getElementById('btn-autorig-mesh-auto');
  if (autoButton) autoButton.onclick = () => {
    autoRigBodyMeshIds = null;
    startAutoRigAdjust();
  };
  const applyButton = document.getElementById('btn-autorig-mesh-apply');
  if (applyButton) applyButton.onclick = () => startAutoRigAdjust();
}

function syncAutoRigFingerUI() {
  const { fingerCount, bodyPlan } = getAutoRigLayoutOptions();
  const skinFingers = document.getElementById('autorig-skin-fingers');
  if (skinFingers) {
    const noFingers = fingerCount === 0;
    skinFingers.disabled = noFingers;
    skinFingers.closest('label')?.classList.toggle('btn-disabled-offline', noFingers);
  }
  // Symmetric editing defaults stay; posture pose buttons are humanoid-only.
  document.querySelectorAll('.autorig-pose-btn').forEach(b => {
    b.disabled = bodyPlan !== 'humanoid' && (b.dataset.pose === 't' || b.dataset.pose === 'a');
  });
}

function setupAutoRigControls() {
  document.getElementById('btn-autorig-start')?.addEventListener('click', startAutoRigAdjust);
  // Restore last-used layout selections
  const planSel = document.getElementById('autorig-body-plan');
  const fingerSel = document.getElementById('autorig-finger-count');
  // The body belongs to the model, not to the user: it never carries over.
  if (planSel) planSel.value = 'auto';
  if (fingerSel) fingerSel.value = localStorage.getItem('builder_autorig_finger_count') || 'auto';
  syncAutoRigFingerUI();
  const onLayoutChange = () => {
    autoRigOnce = null;
    localStorage.setItem('builder_autorig_finger_count', fingerSel?.value || 'auto');
    syncAutoRigFingerUI();
    syncAutoRigLayoutHints();
    // Live marker session: re-analyze with the new layout so markers match it
    if (autoRigState) startAutoRigAdjust();
  };
  planSel?.addEventListener('change', onLayoutChange);
  fingerSel?.addEventListener('change', onLayoutChange);
  const autoImport = document.getElementById('autorig-on-import');
  if (autoImport) {
    autoImport.checked = localStorage.getItem('builder_autorig_on_import') !== '0';
    autoImport.addEventListener('change', () => localStorage.setItem('builder_autorig_on_import', autoImport.checked ? '1' : '0'));
  }
  document.getElementById('btn-rig-adjust')?.addEventListener('click', () => startAutoRigAdjust());
  document.getElementById('btn-rig-turn')?.addEventListener('click', () => rigAgain({ turn: 180 }));
  document.getElementById('rig-plan')?.addEventListener('change', event => rigAgain({ bodyPlan: event.target.value }));
  document.getElementById('btn-rig-animate')?.addEventListener('click', () => { activateBuilderTab('animations'); document.getElementById('motion-prompt')?.focus(); });
  document.getElementById('btn-autorig-apply')?.addEventListener('click', applyAutoRig);
  document.getElementById('btn-autorig-cancel')?.addEventListener('click', cancelAutoRigAdjust);
  document.getElementById('btn-autorig-undo')?.addEventListener('click', undoLastRig);
  document.getElementById('btn-autorig-snap-body')?.addEventListener('click', snapAllMarkersToBody);
  document.getElementById('btn-autorig-swap-sides')?.addEventListener('click', swapAutoRigSides);
  document.getElementById('btn-autorig-save-layout')?.addEventListener('click', saveMarkerLayoutPreset);
  document.getElementById('btn-autorig-load-layout')?.addEventListener('click', () =>
    document.getElementById('autorig-layout-file')?.click());
  document.getElementById('autorig-layout-file')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) loadMarkerLayoutPreset(file);
    e.target.value = '';
  });
  document.getElementById('btn-autorig-batch')?.addEventListener('click', () =>
    document.getElementById('autorig-batch-files')?.click());
  document.getElementById('autorig-batch-files')?.addEventListener('change', (e) => {
    const files = [...(e.target.files || [])];
    if (files.length) runBatchAutoRig(files);
    e.target.value = '';
  });
  document.getElementById('btn-autorig-apply-vp')?.addEventListener('click', applyAutoRig);
  document.getElementById('btn-autorig-cancel-vp')?.addEventListener('click', cancelAutoRigAdjust);
  document.querySelectorAll('.autorig-view-btn').forEach(btn => {
    btn.addEventListener('click', () => setRigView(btn.dataset.view));
  });
  document.getElementById('btn-autorig-rot-left')?.addEventListener('click', () => rotateRigCharacter(-Math.PI / 4));
  document.getElementById('btn-autorig-rot-right')?.addEventListener('click', () => rotateRigCharacter(Math.PI / 4));
  document.getElementById('btn-autorig-mockup-toggle')?.addEventListener('click', () => {
    const m = document.getElementById('autorig-mockup');
    if (!m) return;
    const collapsed = m.classList.toggle('collapsed');
    localStorage.setItem('builder_autorig_mockup_collapsed', collapsed ? '1' : '0');
    const btn = document.getElementById('btn-autorig-mockup-toggle');
    if (btn) btn.title = collapsed ? 'Show pose reference' : 'Hide pose reference';
  });
  document.querySelectorAll('.autorig-pose-btn').forEach(btn => {
    btn.addEventListener('click', () => forceAutoRigPose(btn.dataset.pose));
  });
  // Keyboard shortcuts: 1/2/3 views, Q/E rotate character, R/T/A poses, F focus toggle, while in rig mode
  window.addEventListener('keydown', (e) => {
    if (!autoRigState) return;
    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) return;
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) redoMarkerEdit(); else undoMarkerEdit();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') { e.preventDefault(); redoMarkerEdit(); return; }
    if (e.code === 'Digit1') setRigView('front');
    else if (e.code === 'Digit2') setRigView('side');
    else if (e.code === 'Digit3') setRigView('top');
    else if (e.code === 'KeyQ') rotateRigCharacter(-Math.PI / 4);
    else if (e.code === 'KeyE') rotateRigCharacter(Math.PI / 4);
    else if (e.code === 'KeyR') forceAutoRigPose('rest');
    else if (e.code === 'KeyT') forceAutoRigPose('t');
    else if (e.code === 'KeyA') forceAutoRigPose('a');
  });
}

// Visual-only character spin while placing rig markers. Rotating charRoot
// carries the markers along (they're parented inside it) but never touches
// the joint coordinates sent to the server — those are local to markerParent —
// and the original orientation is restored on exit, so the facing direction
// the controller relies on is untouched.
function rotateRigCharacter(deltaYaw) {
  const vm = autoRigState?.viewportMode;
  const root = activeCharacter?.charRoot;
  if (!vm || !root) return;
  autoRigState.rigYaw = (autoRigState.rigYaw || 0) + deltaYaw;
  const baseQ = vm.prevCharQuat
    ? vm.prevCharQuat
    : BABYLON.Quaternion.RotationYawPitchRoll(
      vm.prevCharEuler.y, vm.prevCharEuler.x, vm.prevCharEuler.z);
  root.rotationQuaternion = BABYLON.Quaternion
    .RotationYawPitchRoll(autoRigState.rigYaw, 0, 0)
    .multiply(baseQ);
}

// ── Rig viewport mode: isolate the character, studio backdrop, camera presets ─
const RIG_LIST_WIDTH = 286; // joint list and its margins (.autorig-left-col)
const RIG_LIST_MIN_VIEWPORT = 720; // narrower viewports hide the list
function enterRigViewportMode() {
  if (!activeCharacter || !autoRigState) return;

  const charMeshSet = new Set(activeCharacter.rawMeshes);
  const hiddenMeshes = [];
  scene.meshes.forEach(m => {
    if (charMeshSet.has(m)) return;
    if (m === activeCharacter.playerCapsule) return;
    if (m.name.startsWith('autorig_')) return;
    if (m.isEnabled()) {
      hiddenMeshes.push(m);
      m.setEnabled(false);
    }
  });

  const prevClearColor = scene.clearColor.clone();
  scene.clearColor = new BABYLON.Color4(0.025, 0.025, 0.05, 1);

  const hud = document.querySelector('.hud-overlay');
  const prevHudDisplay = hud ? hud.style.display : null;
  if (hud) hud.style.display = 'none';

  // Hide playground controls tooltip — irrelevant while rigging
  const ctrlTip = document.querySelector('.keyboard-controls-tooltip');
  const prevCtrlTipDisplay = ctrlTip ? ctrlTip.style.display : null;
  if (ctrlTip) ctrlTip.style.display = 'none';

  const ui = document.getElementById('autorig-viewport-ui');
  if (ui) {
    ui.style.display = 'flex';
    // The human pose picture and the T / A poses mean nothing to a spider.
    ui.dataset.plan = autoRigState.layoutOptions?.bodyPlan || 'humanoid';
  }
  document.body.classList.add('rig-mode');
  engine.resize(); // narrow windows give the viewport more height while rigging

  // Draw beside the joint list, never behind it.
  const prevViewport = camera.viewport;
  const fitViewport = () => {
    const width = engine.getRenderingCanvas()?.clientWidth || 0;
    const left = width >= RIG_LIST_MIN_VIEWPORT ? RIG_LIST_WIDTH / width : 0;
    camera.viewport = new BABYLON.Viewport(left, 0, 1 - left, 1);
  };
  fitViewport();
  const resizeObserver = engine.onResizeObservable?.add(fitViewport);

  // Hand camera control back to the user the moment they grab the viewport
  const pointerObserver = scene.onPointerObservable.add((pi) => {
    if (pi.type === BABYLON.PointerEventTypes.POINTERDOWN) scene.stopAnimation(camera);
  });

  // Right-drag panning: scale sensibility to character size (higher = slower)
  const prevPanningSensibility = camera.panningSensibility;
  const h = autoRigState.sceneHeight || 1.8;
  camera.panningSensibility = Math.max(150, 1000 * (1.8 / h));
  // Finger placement requires macro-level zoom. ArcRotateCamera's default near
  // plane and the controller's normal minimum radius clip the hand as the
  // camera approaches it, so use character-relative precision in rig mode.
  const prevMinZ = camera.minZ;
  const prevLowerRadiusLimit = camera.lowerRadiusLimit;
  const prevWheelPrecision = camera.wheelPrecision;
  camera.minZ = Math.max(0.0005, h * 0.00025);
  camera.lowerRadiusLimit = Math.max(0.015, h * 0.008);
  camera.wheelPrecision = Math.max(80, 180 / Math.max(h, 0.1));
  const rigWheelInput = camera.inputs?.attached?.mousewheel || camera.inputs?.attached?.mouseWheel;
  const prevInputWheelPrecision = rigWheelInput?.wheelPrecision;
  if (rigWheelInput) rigWheelInput.wheelPrecision = camera.wheelPrecision;

  // Snapshot charRoot orientation so the rig-mode character spin (Q/E) can be
  // undone exactly — controller facing must survive the rig session.
  const charRoot = activeCharacter.charRoot;
  autoRigState.viewportMode = {
    hiddenMeshes, prevClearColor, hud, prevHudDisplay, ctrlTip, prevCtrlTipDisplay, pointerObserver,
    prevViewport, resizeObserver,
    prevPanningSensibility, prevMinZ, prevLowerRadiusLimit, prevWheelPrecision,
    rigWheelInput, prevInputWheelPrecision,
    prevTarget: camera.target.clone(),
    prevCharQuat: charRoot?.rotationQuaternion ? charRoot.rotationQuaternion.clone() : null,
    prevCharEuler: charRoot ? charRoot.rotation.clone() : new BABYLON.Vector3(0, 0, 0),
  };

  // Restore persisted pose-reference mockup visibility
  const mockup = document.getElementById('autorig-mockup');
  if (mockup) {
    const collapsed = localStorage.getItem('builder_autorig_mockup_collapsed') === '1';
    mockup.classList.toggle('collapsed', collapsed);
    const mbtn = document.getElementById('btn-autorig-mockup-toggle');
    if (mbtn) mbtn.title = collapsed ? 'Show pose reference' : 'Hide pose reference';
  }

  // Long bodies are read from the side, spread ones from above, upright ones from the front.
  setRigView({ quadruped: 'side', bird: 'side', fish: 'side', serpent: 'top', multiped: 'top' }[autoRigState.layoutOptions?.bodyPlan] || 'front');
}

function exitRigViewportMode(state) {
  const vm = state?.viewportMode;
  if (!vm) return;
  vm.hiddenMeshes.forEach(m => m.setEnabled(true));
  // Undo any rig-mode character spin: restore the exact pre-rig orientation
  const root = activeCharacter?.charRoot;
  if (root && state.rigYaw) {
    if (vm.prevCharQuat) root.rotationQuaternion = vm.prevCharQuat;
    else {
      root.rotationQuaternion = null;
      root.rotation.copyFrom(vm.prevCharEuler);
    }
  }
  if (vm.pointerObserver) scene.onPointerObservable.remove(vm.pointerObserver);
  if (vm.resizeObserver) engine.onResizeObservable.remove(vm.resizeObserver);
  if (vm.prevViewport) camera.viewport = vm.prevViewport;
  document.body.classList.remove('rig-mode');
  engine.resize();
  scene.stopAnimation(camera);
  if (vm.prevPanningSensibility !== undefined) camera.panningSensibility = vm.prevPanningSensibility;
  if (vm.prevMinZ !== undefined) camera.minZ = vm.prevMinZ;
  if (vm.prevLowerRadiusLimit !== undefined) camera.lowerRadiusLimit = vm.prevLowerRadiusLimit;
  if (vm.prevWheelPrecision !== undefined) camera.wheelPrecision = vm.prevWheelPrecision;
  if (vm.rigWheelInput && vm.prevInputWheelPrecision !== undefined) {
    vm.rigWheelInput.wheelPrecision = vm.prevInputWheelPrecision;
  }
  if (vm.prevTarget) camera.target.copyFrom(vm.prevTarget); // undo any panning offset
  scene.clearColor = vm.prevClearColor;
  if (vm.hud) vm.hud.style.display = vm.prevHudDisplay || '';
  if (vm.ctrlTip) vm.ctrlTip.style.display = vm.prevCtrlTipDisplay || '';
  const ui = document.getElementById('autorig-viewport-ui');
  if (ui) ui.style.display = 'none';
}

function setRigView(view) {
  if (!autoRigState) return;
  const h = autoRigState.sceneHeight || 1.8; // scene units, not GLB units

  // Presets are relative to the character's facing, not world axes — the capsule
  // yaw is arbitrary (the controller rotates it during the load-time walk).
  // Controller convention: camera-behind alpha = -rotY - PI/2, so the camera
  // that FACES the character (front view) sits at -rotY + PI/2.
  let rotY = 0;
  const cap = activeCharacter?.playerCapsule;
  if (cap?.rotationQuaternion) rotY = cap.rotationQuaternion.toEulerAngles().y;
  else if (cap) rotY = cap.rotation.y;
  const frontAlpha = -rotY + Math.PI / 2;

  let alpha, beta;
  if (view === 'side') { alpha = frontAlpha + Math.PI / 2; beta = 1.42; }
  else if (view === 'top') { alpha = frontAlpha; beta = 0.06; }
  else { alpha = frontAlpha; beta = 1.42; } // front

  // Shortest rotation path — avoid full spins
  alpha += Math.round((camera.alpha - alpha) / (2 * Math.PI)) * 2 * Math.PI;

  if (autoRigState) autoRigState.currentRigView = view;
  document.querySelectorAll('.autorig-view-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.view === view));

  // Direct snap — no Animation objects. Animated transitions kept re-looping
  // and fought camera inertia, so the camera never settled.
  scene.stopAnimation(camera);
  camera.inertialAlphaOffset = 0;
  camera.inertialBetaOffset = 0;
  camera.inertialRadiusOffset = 0;
  camera.inertialPanningX = 0;
  camera.inertialPanningY = 0;
  // Recenter on the character (undoes any right-drag panning offset).
  // Use the world bounding center of the visible meshes — the capsule position
  // can be offset from where the frozen bind-pose mesh actually renders.
  let cx = NaN, cy = NaN, cz = NaN, span = 0, tall = h;
  if (activeCharacter?.rawMeshes?.length) {
    const min = new BABYLON.Vector3(Infinity, Infinity, Infinity);
    const max = new BABYLON.Vector3(-Infinity, -Infinity, -Infinity);
    activeCharacter.rawMeshes.forEach(m => {
      if (!m.getBoundingInfo || !m.geometry) return;
      m.computeWorldMatrix(true);
      const bb = m.getBoundingInfo().boundingBox;
      min.minimizeInPlace(bb.minimumWorld);
      max.maximizeInPlace(bb.maximumWorld);
    });
    if (Number.isFinite(max.x - min.x)) {
      cx = (min.x + max.x) / 2; cy = (min.y + max.y) / 2; cz = (min.z + max.z) / 2;
      span = Math.max(max.x - min.x, max.z - min.z);
      tall = view === 'top' ? span : max.y - min.y;
    }
  }
  if (Number.isFinite(cx)) {
    camera.target.set(cx, cy, cz);
  } else if (activeCharacter?.playerCapsule) {
    const p = activeCharacter.playerCapsule.position;
    camera.target.set(p.x, p.y, p.z);
  }
  camera.alpha = alpha;
  camera.beta = beta;
  // Far enough for the height and for the width the viewport leaves free.
  const seen = 2 * Math.tan(camera.fov / 2), reach = seen * Math.min(engine.getAspectRatio(camera), 1);
  const { above, below } = rigBarMargins(), free = Math.max(1 - above - below, 0.3);
  camera.radius = Math.min(Math.max(h * 2.1, 1.15 * span / reach, 1.06 * tall / (seen * free), 0.4), 18);
  // Centre it between the bars, not behind them.
  if (below !== above && camera.getDirection) {
    camera.getViewMatrix(true);
    camera.target.subtractInPlace(camera.getDirection(BABYLON.Vector3.Up()).scale((below - above) / 2 * seen * camera.radius));
  }
}

/** Shares of the viewport's height taken by the rig bars at its top and bottom. */
function rigBarMargins() {
  const area = engine.getRenderingCanvas?.()?.getBoundingClientRect?.();
  if (!area?.height) return { above: 0, below: 0 };
  const boxes = names => names.map(name => document.querySelector(name)?.getBoundingClientRect?.()).filter(box => box?.height);
  const top = boxes(['.autorig-view-bar']).map(box => box.bottom - area.top), bottom = boxes(['.autorig-pose-bar', '.autorig-action-bar']).map(box => area.bottom - box.top);
  return { above: Math.max(0, ...top) / area.height, below: Math.max(0, ...bottom) / area.height };
}

// ── Force pose: Rest / T-Pose / A-Pose ───────────────────────────────────────
// Reposition the joint MARKERS (and their rest-space canonical coords, which is
// what the server actually rigs) into an ideal T- or A-pose layout derived from
// the character's own proportions. When the mesh already has a skeleton, also
// swing the arm bones so the mesh visibly assumes the pose and the markers,
// which follow their bound bone, stay glued to the limbs.
function setActivePoseButton(pose) {
  document.querySelectorAll('.autorig-pose-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.pose === pose));
}

// Fit the affine [3×4] mapping local→server from point pairs via least squares
// (normal equations on the 4×4 Gram matrix). Handles rotation, non-uniform
// scale and mirror — enough to bridge Babylon scene space and the server's
// render-world space on flipped/scaled rigs. Returns { apply(Vector3)->[x,y,z] }
// or null when there aren't enough non-degenerate correspondences.
function fitAffine3D(pairs) {
  if (!pairs || pairs.length < 4) return null;
  // Design rows: [lx, ly, lz, 1]; solve for each server axis independently.
  // Normal matrix A (4×4) = Σ pᵀp ; rhs b_k (4) = Σ p·serverₖ
  const A = new Array(16).fill(0);
  const bx = [0, 0, 0, 0], by = [0, 0, 0, 0], bz = [0, 0, 0, 0];
  for (const { local, server } of pairs) {
    const p = [local.x, local.y, local.z, 1];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) A[r * 4 + c] += p[r] * p[c];
      bx[r] += p[r] * server[0];
      by[r] += p[r] * server[1];
      bz[r] += p[r] * server[2];
    }
  }
  const inv = invert4x4(A);
  if (!inv) return null;
  const solve = (b) => [0, 1, 2, 3].map(r =>
    inv[r * 4 + 0] * b[0] + inv[r * 4 + 1] * b[1] + inv[r * 4 + 2] * b[2] + inv[r * 4 + 3] * b[3]);
  const cx = solve(bx), cy = solve(by), cz = solve(bz); // each: [a,b,c,d] for axis
  return {
    apply: (v) => [
      cx[0] * v.x + cx[1] * v.y + cx[2] * v.z + cx[3],
      cy[0] * v.x + cy[1] * v.y + cy[2] * v.z + cy[3],
      cz[0] * v.x + cz[1] * v.y + cz[2] * v.z + cz[3],
    ],
    // Linear part only (no translation) — maps a markerParent-local DELTA into a
    // server-space delta. Exact for the rotation/scale/mirror between the spaces.
    applyDelta: (d) => [
      cx[0] * d.x + cx[1] * d.y + cx[2] * d.z,
      cy[0] * d.x + cy[1] * d.y + cy[2] * d.z,
      cz[0] * d.x + cz[1] * d.y + cz[2] * d.z,
    ],
  };
}

// General 4×4 inverse (Gauss-Jordan). Returns null if singular.
function invert4x4(m) {
  const a = m.slice(), inv = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let col = 0; col < 4; col++) {
    let piv = col;
    for (let r = col + 1; r < 4; r++) if (Math.abs(a[r * 4 + col]) > Math.abs(a[piv * 4 + col])) piv = r;
    if (Math.abs(a[piv * 4 + col]) < 1e-12) return null;
    if (piv !== col) for (let k = 0; k < 4; k++) {
      [a[col * 4 + k], a[piv * 4 + k]] = [a[piv * 4 + k], a[col * 4 + k]];
      [inv[col * 4 + k], inv[piv * 4 + k]] = [inv[piv * 4 + k], inv[col * 4 + k]];
    }
    const d = a[col * 4 + col];
    for (let k = 0; k < 4; k++) { a[col * 4 + k] /= d; inv[col * 4 + k] /= d; }
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const f = a[r * 4 + col];
      for (let k = 0; k < 4; k++) { a[r * 4 + k] -= f * a[col * 4 + k]; inv[r * 4 + k] -= f * inv[col * 4 + k]; }
    }
  }
  return inv;
}

function forceAutoRigPose(pose) {
  const st = autoRigState;
  if (!st) return;

  // ── Rest: undo Force-Pose bone rotations & restore the analyzed layout ──
  if (pose === 'rest') {
    st.rigPoseBase?.clear();   // posture observer falls back to the bind pose
    if (scene.skeletons?.length) scene.skeletons.forEach(sk => sk.returnToRest());
    st.appliedPose = null;
    st.restLayout.forEach((p, name) => {
      st.canonical.set(name, p.clone());
      const m = st.markers.get(name);
      // Bone-bound markers are re-placed by followObserver from canonical next
      // frame (bones now at rest ⇒ posed == canonical); place the rest directly.
      if (m) m.position.copyFrom(p);
    });
    setActivePoseButton('rest');
    showToast('Reset to rest pose.');
    return;
  }

  const skinned = !!scene.skeletons?.length && st.boneBindings.size > 0;
  if (skinned) poseSkeletonArms(pose);
  else {
    showToast('Pose preview needs a skinned mesh. Apply the rig in the current mesh pose first.');
    return;
  }

  setActivePoseButton(pose);
  showToast(pose === 't' ? 'Forced T-Pose.' : 'Forced A-Pose.');
}

// Character body axes (world space). The mesh renders UPRIGHT and gravity-
// aligned in the scene, so vertical = world +Y — NOT hips→head (the head can
// jut forward, which tilted the whole pose). Lateral comes from the arm span,
// orthogonalized against world up. Returns { up, lateralL } or null.
function bodyAxesFromBones() {
  const st = autoRigState;
  const V = BABYLON.Vector3;
  const armL = st.boneBindings.get('LeftArm');
  const armR = st.boneBindings.get('RightArm');
  if (!armL || !armR) return null;
  [armL, armR].forEach(n => n.computeWorldMatrix(true));
  const up = V.Up(); // true vertical — keeps spine/legs straight, no forward lean
  const lateralL = armL.getAbsolutePosition().subtract(armR.getAbsolutePosition());
  if (lateralL.lengthSquared() < 1e-10) return null;
  up.normalize(); lateralL.normalize();
  // orthogonalize lateral against up
  lateralL.subtractInPlace(up.scale(V.Dot(lateralL, up)));
  if (lateralL.lengthSquared() < 1e-10) return null;
  lateralL.normalize();
  return { up, lateralL };
}

// Skinless mesh: no bones — lay the MARKERS out in an ideal T/A geometry.
// canonical (rest space) is what the server rigs.
function poseMarkerLayout(pose) {
  const st = autoRigState;
  const V = BABYLON.Vector3;
  const aDown = pose === 'a' ? Math.SQRT1_2 : 0;
  const aOut = pose === 'a' ? Math.SQRT1_2 : 1;
  for (const side of ['Left', 'Right']) {
    const sgn = side === 'Left' ? 1 : -1;
    const root = st.restLayout.get(side + 'Arm');
    const hand0 = st.restLayout.get(side + 'Hand');
    const fore0 = st.restLayout.get(side + 'ForeArm');
    if (!root || !hand0) continue;
    const armLen = V.Distance(root, hand0);
    const foreFrac = fore0 ? V.Distance(root, fore0) / Math.max(armLen, 1e-4) : 0.5;
    const dir = new V(sgn * aOut, -aDown, 0).normalize();
    const hand = root.add(dir.scale(armLen));
    const fore = root.add(dir.scale(armLen * foreFrac));
    st.canonical.set(side + 'Hand', hand);
    st.canonical.set(side + 'ForeArm', fore);
    st.markers.get(side + 'Hand')?.position.copyFrom(hand);
    st.markers.get(side + 'ForeArm')?.position.copyFrom(fore);
  }
}

// Skinned (re-rig) mesh: rotate the actual upper-arm bones so each arm points
// along the target direction in WORLD space, derived from the character's own
// body axes:  T → straight out laterally;  A → 45° down-and-out. Markers are
// bone-bound and follow via followObserver. canonical stays in rest space (the
// server rigs the base unposed GLB). The boneOffsetObserver is paused during
// rig mode (see startAutoRigAdjust) so these rotations are not reset each frame.
function poseSkeletonArms(pose) {
  const st = autoRigState;
  const B = (n) => st.boneBindings.get(n);
  // Clean slate so alternating presses don't compound.
  scene.skeletons.forEach(sk => sk.returnToRest());

  // Measure original foot directions at rest (bind pose)
  const footRestDirs = new Map();
  for (const side of ['Left', 'Right']) {
    const foot = B(side + 'Foot');
    const toe = B(side + 'ToeBase');
    if (foot && toe) {
      foot.computeWorldMatrix(true);
      toe.computeWorldMatrix(true);
      const v = toe.getAbsolutePosition().subtract(foot.getAbsolutePosition());
      if (v.lengthSquared() > 1e-8) {
        footRestDirs.set(side, v.normalizeToNew());
      }
    }
  }

  const axes = bodyAxesFromBones();
  if (!axes) { showToast('Could not read arm bones for posing.', true); return; }
  const up = axes.up;
  const down = up.scale(-1);
  let fwd = new BABYLON.Vector3(0, 0, 1);
  let sumFwd = new BABYLON.Vector3();
  let countFwd = 0;
  for (const side of ['Left', 'Right']) {
    const rd = footRestDirs.get(side);
    if (rd) {
      const horiz = new BABYLON.Vector3(rd.x, 0, rd.z);
      if (horiz.lengthSquared() > 1e-6) {
        sumFwd.addInPlace(horiz.normalize());
        countFwd++;
      }
    }
  }
  if (countFwd > 0) {
    fwd = sumFwd.scale(1 / countFwd).normalize();
  } else {
    const cross = BABYLON.Vector3.Cross(up, axes.lateralL).normalize();
    fwd = cross.z >= 0 ? cross : cross.scale(-1);
  }
  const aOut = pose === 'a' ? Math.SQRT1_2 : 1;
  const aDown = pose === 'a' ? Math.SQRT1_2 : 0;

  // ── Spine: straighten the column UPRIGHT (kills the arched-back look) ──────
  // Aim each segment toward its child along +up, parent→child.
  const spineChain = ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head'];
  for (let i = 0; i < spineChain.length - 1; i++) {
    const a = B(spineChain[i]), b = B(spineChain[i + 1]);
    if (a && b) aimBoneAlong(a, b, up);
  }

  // ── Legs: straighten DOWN (kills bent knees / crouch) ─────────────────────
  for (const side of ['Left', 'Right']) {
    const upLeg = B(side + 'UpLeg'), leg = B(side + 'Leg'), foot = B(side + 'Foot'), toe = B(side + 'ToeBase');
    if (upLeg && leg) aimBoneAlong(upLeg, leg, down);
    if (leg && foot) aimBoneAlong(leg, foot, down);

    // Align foot bone to point forward while preserving original rest pitch
    const restDir = footRestDirs.get(side);
    if (foot && toe && restDir) {
      const sin_theta = BABYLON.Vector3.Dot(restDir, up);
      const cos_theta = Math.sqrt(Math.max(0, 1 - sin_theta * sin_theta));
      const targetW = fwd.scale(cos_theta).add(up.scale(sin_theta)).normalize();
      aimBoneAlong(foot, toe, targetW);
    }
  }

  // ── Arms: T → straight out laterally;  A → 45° down-and-out ────────────────
  for (const side of ['Left', 'Right']) {
    const lateral = side === 'Left' ? axes.lateralL : axes.lateralL.scale(-1);
    const upper = B(side + 'Arm'), fore = B(side + 'ForeArm'), hand = B(side + 'Hand');
    if (!upper) continue;
    const targetW = lateral.scale(aOut).add(down.scale(aDown));
    if (targetW.lengthSquared() < 1e-10) continue;
    targetW.normalize();
    // Straight arm: aim EACH segment along targetW, parent → child, recomputing
    // world between them. Upper arm uses shoulder→elbow; forearm uses elbow→hand.
    aimBoneAlong(upper, fore || hand, targetW);
    if (fore && hand) aimBoneAlong(fore, hand, targetW);
  }

  // Capture the posed LOCAL rotation of every bound bone as the Force-Pose base
  // the posture observer resets to each frame (so sliders layer on top of the
  // pose instead of the bind). Non-role bones keep their pose untouched.
  st.rigPoseBase.clear();
  const seen = new Set();
  st.boneBindings.forEach((node) => {
    if (!node || seen.has(node.uniqueId)) return;
    seen.add(node.uniqueId);
    if (!node.rotationQuaternion) {
      node.rotationQuaternion = BABYLON.Quaternion.FromEulerVector(node.rotation);
    }
    st.rigPoseBase.set(node.uniqueId, node.rotationQuaternion.clone());
  });
  st.appliedPose = pose;
}

// Rotate `node` (a bone transform node) so the world segment node→tipNode points
// along world unit vector `targetW`. Composes the swing with the node's CURRENT
// absolute rotation, then converts back to parent-local — unambiguous ordering,
// works for any bind orientation and is exactly mirror-symmetric across sides.
function aimBoneAlong(node, tipNode, targetW) {
  const Q = BABYLON.Quaternion, V = BABYLON.Vector3;
  node.computeWorldMatrix(true);
  tipNode.computeWorldMatrix(true);
  const curW = tipNode.getAbsolutePosition().subtract(node.getAbsolutePosition());
  if (curW.lengthSquared() < 1e-10) return;
  curW.normalize();

  let axis = V.Cross(curW, targetW);
  const dot = Math.max(-1, Math.min(1, V.Dot(curW, targetW)));
  let swing;
  if (axis.lengthSquared() < 1e-12) {
    if (dot > 0) return;                       // already aligned
    axis = Math.abs(curW.x) < 0.9 ? V.Cross(curW, V.Right()) : V.Cross(curW, V.Up());
    swing = Q.RotationAxis(axis.normalize(), Math.PI);
  } else {
    swing = Q.RotationAxis(axis.normalize(), Math.acos(dot));
  }

  // World rotation after the swing: Rworld_new = swing ∘ Rworld_old
  const Rold = node.absoluteRotationQuaternion?.clone() || Q.Identity();
  const Rnew = swing.multiply(Rold);           // (this*q) applies q first, then this
  // Back to parent-local: Rlocal = Rparentⁱ ∘ Rworld_new
  const parent = node.parent;
  let Rlocal = Rnew;
  if (parent) {
    parent.computeWorldMatrix(true);
    const Rp = Q.FromRotationMatrix(parent.getWorldMatrix().getRotationMatrix());
    Rlocal = Rp.invert().multiply(Rnew);
  }
  if (!node.rotationQuaternion) node.rotationQuaternion = Q.Identity();
  node.rotationQuaternion.copyFrom(Rlocal);
  node.computeWorldMatrix(true);
}

// Left/right counterpart name, or null for center bones
function mirrorJointName(name) {
  if (name.startsWith('Left')) return 'Right' + name.slice(4);
  if (name.startsWith('Right')) return 'Left' + name.slice(5);
  return null;
}

// Map a dragged marker position to posture config angles in real-time
function mapMarkerToPosture(name, localPos) {
  const st = autoRigState;
  if (!st || !st.restLayout) return;

  const side = name.startsWith('Left') ? 'Left' : (name.startsWith('Right') ? 'Right' : null);
  const sgn = side === 'Left' ? 1 : -1;

  const axes = bodyAxesFromBones();
  if (!axes) return;
  const up = axes.up;
  const lateralL = axes.lateralL;

  // Compute fwd robustly from rest foot directions
  let fwd = new BABYLON.Vector3(0, 0, 1);
  let sumFwd = new BABYLON.Vector3();
  let countFwd = 0;
  const B = (n) => st.boneBindings.get(n);
  for (const sideName of ['Left', 'Right']) {
    const foot = B(sideName + 'Foot');
    const toe = B(sideName + 'ToeBase');
    if (foot && toe) {
      const vFoot = toe.getAbsolutePosition().subtract(foot.getAbsolutePosition());
      if (vFoot.lengthSquared() > 1e-8) {
        sumFwd.addInPlace(new BABYLON.Vector3(vFoot.x, 0, vFoot.z).normalize());
        countFwd++;
      }
    }
  }
  if (countFwd > 0) {
    fwd = sumFwd.scale(1 / countFwd).normalize();
  } else {
    const cross = BABYLON.Vector3.Cross(up, lateralL).normalize();
    fwd = cross.z >= 0 ? cross : cross.scale(-1);
  }

  const m = st.markers.get(name);
  if (!m) return;

  if (name.endsWith('Hand')) {
    const rootNode = B(side + 'Arm');
    if (rootNode) {
      const worldPos = m.getAbsolutePosition();
      const rootWorldPos = rootNode.getAbsolutePosition();
      const v = worldPos.subtract(rootWorldPos).normalize();

      const lateral = side === 'Left' ? lateralL : lateralL.scale(-1);
      const lat = BABYLON.Vector3.Dot(v, lateral);
      const vert = BABYLON.Vector3.Dot(v, up);
      const fwdComp = BABYLON.Vector3.Dot(v, fwd);

      const spread = Math.atan2(vert, lat) * 180 / Math.PI;
      const splay = Math.atan2(fwdComp, lat) * 180 / Math.PI;

      charTransformConfig.ARM_SPREAD_ANGLE = Math.max(-45, Math.min(45, spread / 2));
      charTransformConfig.ARM_SPLAY_ANGLE = Math.max(-45, Math.min(45, splay / 2));
      syncCharTransformToUI();
      applyLiveTransformations();
    }
  } else if (name.endsWith('Foot')) {
    const rootNode = B(side + 'UpLeg');
    if (rootNode) {
      const worldPos = m.getAbsolutePosition();
      const rootWorldPos = rootNode.getAbsolutePosition();
      const v = worldPos.subtract(rootWorldPos).normalize();

      const lateral = side === 'Left' ? lateralL : lateralL.scale(-1);
      const lat = BABYLON.Vector3.Dot(v, lateral);
      const vert = -BABYLON.Vector3.Dot(v, up); // down is positive

      const spread = Math.atan2(lat, vert) * 180 / Math.PI;
      charTransformConfig.LEG_SPREAD_ANGLE = Math.max(-45, Math.min(45, spread));
      syncCharTransformToUI();
      applyLiveTransformations();
    }
  } else if (name === 'Head' || name === 'Spine' || name === 'Spine1' || name === 'Spine2') {
    const rootNode = B('Hips');
    if (rootNode) {
      const worldPos = m.getAbsolutePosition();
      const rootWorldPos = rootNode.getAbsolutePosition();
      const v = worldPos.subtract(rootWorldPos).normalize();

      const vert = BABYLON.Vector3.Dot(v, up);
      const fwdComp = BABYLON.Vector3.Dot(v, fwd);

      const tilt = Math.atan2(fwdComp, vert) * 180 / Math.PI;
      charTransformConfig.SPINE_STRAIGHTEN_ANGLE = -Math.max(-45, Math.min(45, tilt / 3));
      syncCharTransformToUI();
      applyLiveTransformations();
    }
  } else if (name === 'Hips') {
    const rootNode = B('Hips');
    if (rootNode) {
      const worldPos = m.getAbsolutePosition();
      const originalHipsPos = st.restLayout.get('Hips');
      const originalHipsWorld = BABYLON.Vector3.TransformCoordinates(originalHipsPos, st.markerParent.getWorldMatrix());

      const diff = worldPos.subtract(originalHipsWorld);
      const fwdComp = BABYLON.Vector3.Dot(diff, fwd);
      const vert = Math.max(0.1, BABYLON.Vector3.Dot(worldPos, up));

      const tilt = Math.atan2(fwdComp, vert) * 180 / Math.PI;
      charTransformConfig.HIPS_TILT_ANGLE = -Math.max(-45, Math.min(45, tilt));
      syncCharTransformToUI();
      applyLiveTransformations();
    }
  }
}

// Map a rotated marker to posture config angles in real-time
function mapMarkerRotationToPosture(name, rotationQuaternion) {
  const st = autoRigState;
  if (!st) return;

  const side = name.startsWith('Left') ? 'Left' : (name.startsWith('Right') ? 'Right' : null);
  const sgn = side === 'Left' ? 1 : -1;

  const axes = bodyAxesFromBones();
  if (!axes) return;
  const up = axes.up;
  const lateralL = axes.lateralL;

  // Compute fwd robustly from rest foot directions
  let fwd = new BABYLON.Vector3(0, 0, 1);
  let sumFwd = new BABYLON.Vector3();
  let countFwd = 0;
  const B = (n) => st.boneBindings.get(n);
  for (const sideName of ['Left', 'Right']) {
    const foot = B(sideName + 'Foot');
    const toe = B(sideName + 'ToeBase');
    if (foot && toe) {
      const vFoot = toe.getAbsolutePosition().subtract(foot.getAbsolutePosition());
      if (vFoot.lengthSquared() > 1e-8) {
        sumFwd.addInPlace(new BABYLON.Vector3(vFoot.x, 0, vFoot.z).normalize());
        countFwd++;
      }
    }
  }
  if (countFwd > 0) {
    fwd = sumFwd.scale(1 / countFwd).normalize();
  } else {
    const cross = BABYLON.Vector3.Cross(up, lateralL).normalize();
    fwd = cross.z >= 0 ? cross : cross.scale(-1);
  }

  // Construct character orientation matrix and quaternion
  const mChar = BABYLON.Matrix.Identity();
  mChar.setRowFromFloats(0, lateralL.x, up.x, fwd.x, 0);
  mChar.setRowFromFloats(1, lateralL.y, up.y, fwd.y, 0);
  mChar.setRowFromFloats(2, lateralL.z, up.z, fwd.z, 0);
  const qChar = BABYLON.Quaternion.FromRotationMatrix(mChar);

  // Marker's world rotation
  const m = st.markers.get(name);
  if (!m) return;
  const mWorld = m.getWorldMatrix();
  const mScale = new BABYLON.Vector3();
  const mRot = new BABYLON.Quaternion();
  const mTrans = new BABYLON.Vector3();
  mWorld.decompose(mScale, mRot, mTrans);

  // Rotation relative to character orientation
  const qRel = qChar.clone().invert().multiply(mRot);
  const euler = qRel.toEulerAngles();

  // Compensate for local coordinate system mirroring (reflection)
  const det = st.markerParent.getWorldMatrix().determinant();
  const detSign = det >= 0 ? 1 : -1;
  euler.scaleInPlace(detSign);

  if (name.endsWith('Hand')) {
    const spread = euler.z * 180 / Math.PI * sgn;
    const splay = euler.y * 180 / Math.PI;
    charTransformConfig.ARM_SPREAD_ANGLE = Math.max(-45, Math.min(45, spread / 2));
    charTransformConfig.ARM_SPLAY_ANGLE = Math.max(-45, Math.min(45, splay / 2));
    syncCharTransformToUI();
    applyLiveTransformations();
  } else if (name.endsWith('Foot')) {
    const spread = euler.z * 180 / Math.PI * sgn;
    charTransformConfig.LEG_SPREAD_ANGLE = Math.max(-45, Math.min(45, spread));
    syncCharTransformToUI();
    applyLiveTransformations();
  } else if (name === 'Head' || name === 'Spine' || name === 'Spine1' || name === 'Spine2') {
    const tilt = euler.x * 180 / Math.PI;
    charTransformConfig.SPINE_STRAIGHTEN_ANGLE = -Math.max(-45, Math.min(45, tilt / 3));
    syncCharTransformToUI();
    applyLiveTransformations();
  } else if (name === 'Hips') {
    const tilt = euler.x * 180 / Math.PI;
    charTransformConfig.HIPS_TILT_ANGLE = -Math.max(-45, Math.min(45, tilt));
    syncCharTransformToUI();
    applyLiveTransformations();
  }
}

function renderAutoRigDiagnostics(guess) {
  const panel = document.getElementById('autorig-diagnostics');
  if (!panel) return;
  const diagnostics = guess.diagnostics || { status: 'review', issues: [] };
  const labels = { detected: 'Digits detected', existing: 'Imported joints', review: 'Review needed', disabled: 'No fingers' };
  const reviewJoints = Array.isArray(guess.reviewJoints) ? guess.reviewJoints : [];
  const unsure = guess.verdict === 'review' || reviewJoints.length > 0;
  panel.dataset.status = unsure ? 'review' : diagnostics.status;
  const confidence = Number.isFinite(guess.confidence) ? ` · confidence ${Math.round(guess.confidence * 100)}%` : '';
  const layout = `${bodyPlanLabel(guess.bodyPlan)}${Number.isInteger(guess.fingerCount) ? `, ${guess.fingerCount} fingers` : ''}`;
  panel.innerHTML = `<strong>${!unsure && diagnostics.status === 'ready' ? 'Analysis complete — ready to apply' : 'Check joint placement'}</strong>
    <p class="autorig-diag-meta">Detected: ${escapeHtml(layout)}${confidence}</p>
    ${reviewJoints.length ? `<div class="autorig-review-list"><span>Check the <b>red</b> markers:</span> ${reviewJoints.map(name => `<button type="button" class="autorig-review-chip" data-rig-joint="${escapeHtml(name)}">${escapeHtml(autoRigJointLabel(name))}</button>`).join('')}</div>` : ''}
    ${Array.isArray(guess.reviewReasons) && guess.reviewReasons.length ? `<ul class="autorig-review-reasons">${guess.reviewReasons.slice(0, 4).map(reason => `<li>${escapeHtml(reason)}</li>`).join('')}</ul>` : ''}
    <p>${unsure ? '1. Drag the red markers onto the joints &nbsp; 2. Apply Rig' : '1. Review joints &nbsp; 2. Check hands &nbsp; 3. Apply Rig'}</p>
    ${['Left', 'Right'].map(side => {
    const hand = guess.fingerDetection?.[side];
    if (!hand) return '';
    return `<div class="autorig-hand-result"><span>${side} hand: ${escapeHtml(labels[hand.status] || 'Review needed')}</span>
        <button type="button" class="btn-action btn-secondary" aria-label="Inspect ${side.toLowerCase()} hand" data-rig-hand="${side}">Inspect</button></div>`;
  }).join('')}
    ${diagnostics.issues.length ? `<details open><summary>Placement notes (${diagnostics.issues.length})</summary><ul>${diagnostics.issues.map(issue => `<li>${escapeHtml(issue)}</li>`).join('')}</ul></details>` : ''}
    <p>Automatic finger skinning keeps unresolved hands solid. You can place the markers and choose reviewed finger skinning.</p>`;
  panel.style.display = 'block';
  // Review chips frame the camera on that joint's marker.
  panel.querySelectorAll('[data-rig-joint]').forEach(button => button.addEventListener('click', () => {
    const marker = autoRigState?.markers?.get(button.dataset.rigJoint);
    if (!marker || !camera) return;
    marker.computeWorldMatrix(true);
    camera.target.copyFrom(marker.getAbsolutePosition());
    camera.radius = Math.max(0.05, (autoRigState.sceneHeight || 1.8) * 0.75);
    camera.inertialRadiusOffset = 0;
  }));
  panel.querySelectorAll('[data-rig-hand]').forEach(button => button.addEventListener('click', () => {
    if (!autoRigState || !camera) return;
    const handMarkers = [...autoRigState.markers].filter(([name]) => name.startsWith(`${button.dataset.rigHand}Hand`));
    if (!handMarkers.length) return;
    const min = new BABYLON.Vector3(Infinity, Infinity, Infinity);
    const max = new BABYLON.Vector3(-Infinity, -Infinity, -Infinity);
    for (const [, marker] of handMarkers) {
      marker.computeWorldMatrix(true);
      min.minimizeInPlace(marker.getAbsolutePosition());
      max.maximizeInPlace(marker.getAbsolutePosition());
    }
    camera.target.copyFrom(min.add(max).scale(0.5));
    camera.radius = Math.max(0.02, autoRigState.sceneHeight * 0.24,
      BABYLON.Vector3.Distance(min, max) * 0.85 / Math.tan(camera.fov / 2));
    camera.inertialRadiusOffset = 0;
  }));
}

async function startAutoRigAdjust() {
  if (autoRigRequest?.kind === 'apply') return;
  if (!characterGlbBuffer || !activeCharacter) {
    showToast('Load a character mesh first!', true);
    return;
  }
  if (!isServerAvailable) {
    showToast('Server offline — auto-rig unavailable.', true);
    return;
  }

  const baseBuffer = autoRigSourceGlbBuffer || originalCharacterGlbBuffer || characterGlbBuffer;
  let layoutOptions = getAutoRigLayoutOptions();
  const request = beginAutoRigRequest('analyze');
  showLoading('Analyzing mesh proportions…');
  let guess;
  const pending = pendingAutoRigGuess;
  pendingAutoRigGuess = null;
  try {
    const reuse = pending && pending.buffer === baseBuffer && pending.revision === autoRigModelRevision &&
      sameAutoRigLayout(pending.layoutOptions, layoutOptions);
    const analysed = reuse ? { guess: pending.guess, layoutOptions: pending.layoutOptions }
      : await requestAutoRigGuess(baseBuffer, 'character.glb', request);
    if (!analysed || !isCurrentAutoRigRequest(request)) {
      if (request.userCancelled) { autoRigRequest = null; hideLoading(); }
      return;
    }
    ({ guess, layoutOptions } = analysed);
  } catch (err) {
    if (request.userCancelled || isUserCancel(err)) {
      autoRigRequest = null;
      hideLoading();
      showToast('Joint analysis cancelled.');
      return;
    }
    if (!isCurrentAutoRigRequest(request)) return;
    autoRigRequest = null;
    hideLoading();
    showToast('Auto-rig failed: ' + err.message, true);
    return;
  }
  hideLoading();

  renderAutoRigMeshSelection(guess.meshSelection);
  renderAutoRigDiagnostics(guess);

  if (guess.suggestedBodyPlan && guess.suggestedBodyPlan !== layoutOptions.bodyPlan) {
    showToast(`This mesh looks like ${BODY_PLANS[guess.suggestedBodyPlan]?.a || 'something else'} — set Body plan to Automatic for better markers.`);
  }

  // Existing-rig sessions: the layout selectors (body plan / fingers / bone
  // naming) only apply to a GENERATED skeleton. Adjust mode keeps the imported
  // hierarchy, so they lock — the "Rebuild skeleton" checkbox unlocks them and
  // switches Apply to a destructive strip + regenerate.
  const hasExistingRig = !!guess.reRig && !autoRigSourceGlbBuffer;
  const rebuildRow = document.getElementById('autorig-rebuild-row');
  const rebuildCb = document.getElementById('autorig-rebuild');
  if (rebuildRow) rebuildRow.style.display = hasExistingRig ? '' : 'none';
  if (!hasExistingRig && rebuildCb) rebuildCb.checked = false;
  const syncLayoutLocks = () => {
    const locked = hasExistingRig && !(rebuildCb?.checked);
    for (const id of ['autorig-skeleton-preset', 'autorig-body-plan', 'autorig-finger-count']) {
      const sel = document.getElementById(id);
      if (!sel) continue;
      sel.disabled = locked;
      if (sel._defaultTitle === undefined) sel._defaultTitle = sel.closest('label')?.title || '';
      const label = sel.closest('label');
      if (label) label.title = locked
        ? 'Imported existing rigs preserve their original hierarchy. Enable "Rebuild skeleton" to change the layout.'
        : sel._defaultTitle;
    }
  };
  if (rebuildCb) rebuildCb.onchange = syncLayoutLocks;
  syncLayoutLocks();
  // Pose profiling bends the skin through its bones: a static mesh has none.
  const poseProfiling = document.getElementById('autorig-pose-profiling');
  if (poseProfiling) {
    const skinned = !!scene.skeletons?.length;
    poseProfiling.disabled = !skinned;
    if (!skinned) poseProfiling.checked = false;
    poseProfiling.closest('label')?.classList.toggle('btn-disabled-offline', !skinned);
  }

  // Restore the user's last applied SERVER coordinates verbatim. Display
  // coordinates still come from the corresponding scene bones, since the
  // importer may have aligned the facing or converted the coordinate system.
  // Only when the body plan +
  // finger layout still match — a changed layout needs fresh guessed joints.
  const sameLayout = sameAutoRigLayout(lastAppliedRig?.layoutOptions, layoutOptions);
  if (lastAppliedRig?.joints && lastAppliedRig.forBuffer === baseBuffer && sameLayout) {
    guess.joints = JSON.parse(JSON.stringify(lastAppliedRig.joints));
    guess.restored = true;
    showToast('Restored your last joint positions.');
  }

  cancelAutoRigAdjust({ keepRequest: true });

  // Freeze character in bind pose (T-pose) so markers line up with the mesh:
  // pause the controller update loop, stop animations, return skeleton to rest.
  const ctrlObserver = activeCharacter.charCtrl?._updateObserver;
  if (ctrlObserver) {
    scene.onBeforeRenderObservable.remove(ctrlObserver);
  }
  // Camera follow-lock observer forces pitch/yaw every frame (CAM_FOLLOW_LOCK)
  // and would override the Front/Side/Top presets — pause it too.
  const camLockObserver = activeCharacter.charCtrl?._cameraLockObserver;
  if (camLockObserver) {
    scene.onBeforeCameraRenderObservable.remove(camLockObserver);
  }
  // Posture-offset observer stays ACTIVE during rig mode: the sliders (arm
  // spread/splay, shoulder raise, leg spread, spine straighten, hips tilt) keep
  // working and layer on top of the Force-Pose base (autoRigState.rigPoseBase).
  scene.animationGroups.forEach(ag => ag.stop());
  scene.skeletons.forEach(skel => skel.returnToRest());

  // Marker parent must be the node whose LOCAL space matches the server's joint
  // space. For skinned characters that is the skeleton root's parent (it carries
  // any armature scale, e.g. ×100 cm exports); for static meshes, charRoot.
  let markerParent = activeCharacter.charRoot;
  if (scene.skeletons && scene.skeletons.length > 0) {
    const rootBone = scene.skeletons[0].bones.find(b => !b.getParent());
    const rootNode = rootBone?.getTransformNode();
    if (rootNode?.parent) markerParent = rootNode.parent;
  }

  // Scene-space character height (for camera framing — guess.height is in the
  // GLB's own units and can be ×100 off)
  let sceneMinY = Infinity, sceneMaxY = -Infinity;
  activeCharacter.rawMeshes.forEach(m => {
    if (!m.getBoundingInfo || !m.geometry) return;
    m.computeWorldMatrix(true);
    const bb = m.getBoundingInfo().boundingBox;
    sceneMinY = Math.min(sceneMinY, bb.minimumWorld.y);
    sceneMaxY = Math.max(sceneMaxY, bb.maximumWorld.y);
  });
  const sceneHeight = (Number.isFinite(sceneMaxY - sceneMinY) && sceneMaxY - sceneMinY > 0.01)
    ? sceneMaxY - sceneMinY
    : 1.8;

  const markers = new Map();
  // One emissive material per anatomical group (Mixamo-style color coding)
  const groupMats = new Map();
  const matFor = (jointName) => {
    const group = autoRigGroupOf(jointName);
    const key = group?.id || 'default';
    if (!groupMats.has(key)) {
      const mat = new BABYLON.StandardMaterial(`autorigMarkerMat_${key}`, scene);
      mat.emissiveColor = group
        ? BABYLON.Color3.FromHexString(group.color)
        : new BABYLON.Color3(1, 0.85, 0.1);
      mat.disableLighting = true;
      groupMats.set(key, mat);
    }
    return groupMats.get(key);
  };

  // Server joints are in glTF RENDER-WORLD space. markerParent's world matrix is
  // NOT always identity — Sketchfab/FBX exports carry an ancestor scale (e.g.
  // Sketchfab_model scale 0.3, ‑0.3 Z mirror) above the skeleton root. Setting a
  // world coord straight into m.position (local) would shrink/sink every marker
  // by that scale. Parent the marker, then place it by ABSOLUTE position so the
  // local m.position is derived correctly (world · markerParentⁱ); all the
  // canonical/follow math below uses m.position, so it stays consistent.
  markerParent.computeWorldMatrix(true);
  const mpWorld = markerParent.getWorldMatrix();
  const mpWorldInv = mpWorld.clone().invert();
  // Server joint coordinates are in glTF's character root local space.
  // Transform them to markerParent's local space.
  const toMarkerLocal = activeCharacter.charRoot.getWorldMatrix().multiply(mpWorldInv);
  // Marker size must be constant on-screen; markerParent may scale its children
  // (Sketchfab 0.3), so divide that scale out of the local sphere diameter.
  const mpScaleV = new BABYLON.Vector3();
  mpWorld.decompose(mpScaleV);
  const mpScale = Math.max(Math.abs(mpScaleV.x), 1e-4);
  const diameter = Math.max(0.03 * guess.height, 0.02) / mpScale;
  const symmetric = document.getElementById('autorig-symmetry')?.checked;
  // Never rewrite an artist-authored bind pose merely because symmetric
  // editing is enabled. CC/AccuRig hands contain intentional asymmetry and
  // exact finger spacing; symmetry is only a creation aid for skinless meshes.
  if (symmetric && guess.joints && !guess.reRig && !guess.restored) {
    Object.keys(guess.joints).forEach(name => {
      // Digits are measured on each hand's own surface; mirroring them would
      // pull markers off asymmetric hands (and off automatic finger skinning).
      if (/^LeftHand(Thumb|Index|Middle|Ring|Pinky)/.test(name)) return;
      if (name.startsWith('Left')) {
        const leftPos = guess.joints[name];
        const rightName = 'Right' + name.slice(4);
        const rightPos = guess.joints[rightName];
        if (leftPos && rightPos) {
          const avgY = (leftPos[1] + rightPos[1]) / 2;
          const avgZ = (leftPos[2] + rightPos[2]) / 2;
          const centerX = guess.joints.Hips?.[0] ?? (leftPos[0] + rightPos[0]) / 2;
          const halfSpan = (leftPos[0] - rightPos[0]) / 2;
          leftPos[0] = centerX + halfSpan;
          leftPos[1] = avgY;
          leftPos[2] = avgZ;
          rightPos[0] = centerX - halfSpan;
          rightPos[1] = avgY;
          rightPos[2] = avgZ;
        }
      }
    });
  }

  Object.entries(guess.joints).forEach(([name, pos]) => {
    const markerDiameter = name.includes('HandThumb') || name.includes('HandIndex') ||
      name.includes('HandMiddle') || name.includes('HandRing') || name.includes('HandPinky')
      ? diameter * 0.20 : diameter;
    const m = BABYLON.MeshBuilder.CreateSphere(`autorig_${name}`, { diameter: markerDiameter, segments: 10 }, scene);
    m.material = matFor(name);
    m.isPickable = true;
    m.renderingGroupId = 1; // draw on top of the character mesh
    m.parent = markerParent;
    // glTF charRoot-local coord → markerParent-local
    const local = BABYLON.Vector3.TransformCoordinates(
      new BABYLON.Vector3(pos[0], pos[1], pos[2]), toMarkerLocal);
    m.position.copyFrom(local);
    m.metadata = { autorigJoint: name };
    markers.set(name, m);
  });

  // Joints the analysis is unsure about: red, larger and listed first in the
  // diagnostics panel, so a review means checking these few, not all of them.
  const reviewJoints = new Set(Array.isArray(guess.reviewJoints) ? guess.reviewJoints : []);
  if (reviewJoints.size) {
    const reviewMat = new BABYLON.StandardMaterial('autorigMarkerMat_review', scene);
    reviewMat.emissiveColor = new BABYLON.Color3(1, 0.18, 0.22);
    reviewMat.disableLighting = true;
    markers.forEach((m, name) => {
      if (!reviewJoints.has(name)) return;
      m.material = reviewMat;
      m.scaling.setAll(1.45);
      m.metadata.review = true;
    });
  }

  // ── Marker ↔ bone follow (re-rig with live posture sliders) ───────────────
  // The posture-offset observer keeps deforming the skeleton while rig mode is
  // open, but markers live in the BASE rest space (what the server rigs). Bind
  // each marker to its nearest bone: the marker is displayed posed (follows
  // slider movement) while `canonical` keeps the rest-space coordinate that is
  // actually sent to the server. All matrices are taken relative to
  // markerParent so the rig-mode yaw spin (Q/E) cancels out.
  const boneBindings = new Map();  // joint name → transform node
  const restRel = new Map();       // node → bind matrix relative to markerParent
  const canonical = new Map();     // joint name → Vector3 (markerParent-local, rest space)
  let localToServerAffine = null;  // (Vector3 local) → [x,y,z] server space, or null
  if (scene.skeletons?.length) {
    const mpInv0 = markerParent.getWorldMatrix().clone().invert();
    const nodes = [];
    // canonical-name → bone node, so re-rig binds by NAME (robust to the server's
    // joint space differing from Babylon's scene space on flipped/mirrored rigs)
    const nodeByNorm = new Map();
    const nodeByName = new Map();
    scene.skeletons.forEach(sk => sk.bones.forEach(b => {
      const n = b.getTransformNode();
      if (n && !restRel.has(n)) {
        n.computeWorldMatrix(true);
        restRel.set(n, n.getWorldMatrix().multiply(mpInv0));
        nodes.push(n);
        const norm = boneRoleNorm(b.name || n.name || '');
        if (norm && !nodeByNorm.has(norm)) nodeByNorm.set(norm, n);
        nodeByName.set(b.name, n);
        nodeByName.set(n.name, n);
      }
    }));
    const sourceNodeFor = name => resolveAutoRigBone(name, guess.jointSources, nodeByName, nodeByNorm);
    markers.forEach((m, name) => {
      // 1) exact joint-name match (LeftArm → mixamorig:LeftArm_09)
      let bound = sourceNodeFor(name);
      // 2) fallback to nearest bone for unmatched / nonstandard names
      if (!bound) {
        m.computeWorldMatrix(true);
        const mw = m.getAbsolutePosition();
        let bestD = Infinity;
        nodes.forEach(n => {
          const d = BABYLON.Vector3.DistanceSquared(mw, n.getAbsolutePosition());
          if (d < bestD) { bestD = d; bound = n; }
        });
      }
      if (bound) boneBindings.set(name, bound);
    });

    // Re-rig GROUND TRUTH: the server's joint world coords can land in a
    // different space than Babylon's scene (FBX up-axis fixes, Sketchfab −Z
    // mirror, armature scale) — that's what put the markers upside-down/sunk.
    // For markers matched to a bone BY NAME, snap onto that bone's ACTUAL
    // in-scene position (→ markerParent-local). Nearest-bone fallbacks and
    // unmatched markers keep the server guess.
    const mpInvSnap = markerParent.getWorldMatrix().clone().invert();
    const fitPairs = []; // { local: Vector3 (markerParent-local), server: [x,y,z] }
    markers.forEach((m, name) => {
      const node = sourceNodeFor(name);
      if (!node) return;
      node.computeWorldMatrix(true);
      // Even restored layouts are stored in source coordinates. Match their
      // display to the real bones after axis conversion, retaining the saved
      // server coordinate as the other half of the conversion pair.
      const local = BABYLON.Vector3.TransformCoordinates(node.getAbsolutePosition(), mpInvSnap);
      m.position.copyFrom(local);
      const sv = guess.joints[name];
      // Retargeting can add unweighted compatibility bones absent from the
      // source rig. Their guessed markers are not coordinate calibration data.
      if (sv && (!guess.jointSources || Object.hasOwn(guess.jointSources, name))) {
        fitPairs.push({ local: m.position.clone(), server: sv });
      }
    });
    // Markers are now displayed in Babylon scene space (snapped to bones), but
    // the server rigs in its own RENDER-WORLD space (guessJoints / autorig). On
    // mirrored/flipped/scaled rigs the two differ. Fit the affine that maps
    // markerParent-local → server space from the name-matched pairs so Apply
    // sends correct coordinates regardless of the model's baked transform.
    localToServerAffine = fitAffine3D(fitPairs);
  }
  markers.forEach((m, name) => canonical.set(name, m.position.clone()));

  const curRelOf = (node) => {
    node.computeWorldMatrix(true);
    return node.getWorldMatrix().multiply(markerParent.getWorldMatrix().clone().invert());
  };
  // Marker was moved by the user: re-derive its rest-space coordinate
  const updateCanonicalFromMarker = (m) => {
    const name = m.metadata?.autorigJoint;
    if (!name) return;
    const node = boneBindings.get(name);
    if (!node) { canonical.set(name, m.position.clone()); return; }
    const toRest = curRelOf(node).invert().multiply(restRel.get(node));
    canonical.set(name, BABYLON.Vector3.TransformCoordinates(m.position, toRest));
  };

  // Hover/selection tooltip with the anatomical joint name
  const tipEl = document.getElementById('autorig-joint-tip');
  const showTip = (jointName, x, y) => {
    if (!tipEl) return;
    const group = autoRigGroupOf(jointName);
    tipEl.textContent = autoRigJointLabel(jointName);
    tipEl.style.borderColor = group?.color || 'rgba(255,255,255,0.18)';
    tipEl.style.left = `${x}px`;
    tipEl.style.top = `${y}px`;
    tipEl.style.display = 'block';
  };
  const hideTip = () => { if (tipEl) tipEl.style.display = 'none'; };
  const hoverObserver = scene.onPointerObservable.add((pi) => {
    if (pi.type !== BABYLON.PointerEventTypes.POINTERMOVE) return;
    // While dragging a marker keep its label pinned to the gizmo-attached mesh
    const dragging = gizmoManager.attachedMesh?.metadata?.autorigJoint &&
      pi.event.buttons > 0;
    const mesh = dragging
      ? gizmoManager.attachedMesh
      : scene.pick(scene.pointerX, scene.pointerY, (m) => !!m.metadata?.autorigJoint)?.pickedMesh;
    if (mesh?.metadata?.autorigJoint) {
      showTip(mesh.metadata.autorigJoint, scene.pointerX, scene.pointerY);
    } else {
      hideTip();
    }
  });

  const gizmoManager = new BABYLON.GizmoManager(scene);
  gizmoManager.positionGizmoEnabled = true;
  gizmoManager.rotationGizmoEnabled = true;
  gizmoManager.usePointerToAttachGizmos = true;
  gizmoManager.attachableMeshes = [...markers.values()];

  if (gizmoManager.gizmos.positionGizmo) {
    gizmoManager.gizmos.positionGizmo.updateGizmoRotationToMatchAttachedMesh = true;
  }
  if (gizmoManager.gizmos.rotationGizmo) {
    gizmoManager.gizmos.rotationGizmo.updateGizmoRotationToMatchAttachedMesh = true;
  }

  // Markers are placed with the move gizmo only — translate, no rotate.
  gizmoManager.positionGizmoEnabled = true;
  gizmoManager.rotationGizmoEnabled = false;

  // Re-render legend when selection changes
  gizmoManager.onAttachedToMeshObservable.add(() => {
    renderAutoRigLegend(markers, gizmoManager);
  });

  // Tap-to-place selected marker on the model mesh with Ctrl+Click or Right-Click
  const clickObserver = scene.onPointerObservable.add((pi) => {
    if (pi.type !== BABYLON.PointerEventTypes.POINTERTAP) return;

    const isRightClick = pi.event.button === 2;
    const isCtrlClick = pi.event.ctrlKey || pi.event.metaKey;
    if (!isCtrlClick && !isRightClick) {
      // Deselect when clicking outside the markers
      if (pi.event.button === 0) {
        const pickInfo = pi.pickInfo;
        const isMarker = pickInfo && pickInfo.hit && pickInfo.pickedMesh && pickInfo.pickedMesh.metadata?.autorigJoint;
        const utilityScene = gizmoManager.utilityLayer?.utilityLayerScene;
        const hitGizmo = utilityScene && utilityScene.pick(scene.pointerX, scene.pointerY)?.hit;

        if (!isMarker && !hitGizmo) {
          gizmoManager.attachToMesh(null);
        }
      }
      return;
    }

    const activeMarker = gizmoManager.attachedMesh;
    if (!activeMarker || !activeMarker.metadata?.autorigJoint) return;

    const pickInfo = scene.pick(scene.pointerX, scene.pointerY, (mesh) => {
      return activeCharacter && activeCharacter.rawMeshes && activeCharacter.rawMeshes.includes(mesh);
    });

    if (pickInfo && pickInfo.hit && pickInfo.pickedPoint) {
      if (isRightClick) {
        pi.event.preventDefault();
      }

      pushMarkerUndo();
      const localPos = BABYLON.Vector3.TransformCoordinates(pickInfo.pickedPoint, mpWorldInv);
      activeMarker.position.copyFrom(localPos);

      const snap = document.getElementById('autorig-depth-snap');
      if ((!snap || snap.checked) && !document.getElementById('autorig-pose-profiling')?.checked) {
        snapMarkerToMeshDepth(activeMarker);
      }

      updateCanonicalFromMarker(activeMarker);

      if (document.getElementById('autorig-symmetry')?.checked) {
        const twinName = mirrorJointName(activeMarker.metadata.autorigJoint);
        const twin = twinName ? markers.get(twinName) : null;
        if (twin) {
          twin.position.set(-activeMarker.position.x, activeMarker.position.y, activeMarker.position.z);
          if ((!snap || snap.checked) && !document.getElementById('autorig-pose-profiling')?.checked) {
            snapMarkerToMeshDepth(twin);
          }
          updateCanonicalFromMarker(twin);
        }
      }
    }
  });

  // Call legend render immediately now that gizmoManager is set up
  renderAutoRigLegend(markers, gizmoManager);

  let isDraggingMarker = false;

  // Mirror drag onto the contralateral marker when symmetry is on
  const posGizmo = gizmoManager.gizmos.positionGizmo;
  if (posGizmo) {
    [posGizmo.xGizmo, posGizmo.yGizmo, posGizmo.zGizmo].forEach(g => {
      if (g && g.dragBehavior) {
        g.dragBehavior.onDragStartObservable.add(() => { pushMarkerUndo(); isDraggingMarker = true; });
        g.dragBehavior.onDragEndObservable.add(() => {
          isDraggingMarker = false;
          // Auto-solve depth after a screen-plane drag so the user never has to
          // fight the third axis (toggle: #autorig-depth-snap, default on).
          const snap = document.getElementById('autorig-depth-snap');
          const attached = gizmoManager.attachedMesh;
          if ((!snap || snap.checked) && attached?.metadata?.autorigJoint &&
            !document.getElementById('autorig-pose-profiling')?.checked) {
            snapMarkerToMeshDepth(attached);
            updateCanonicalFromMarker(attached);
            if (document.getElementById('autorig-symmetry')?.checked) {
              const twin = markers.get(mirrorJointName(attached.metadata.autorigJoint) || '');
              if (twin) {
                twin.position.set(-attached.position.x, attached.position.y, attached.position.z);
                updateCanonicalFromMarker(twin);
              }
            }
          }
        });
      }
    });
    const syncMirror = () => {
      const symmetric = document.getElementById('autorig-symmetry')?.checked;
      if (!symmetric) return;
      const attached = gizmoManager.attachedMesh;
      if (!attached?.metadata?.autorigJoint) return;
      const twinName = mirrorJointName(attached.metadata.autorigJoint);
      if (!twinName) return;
      const twin = markers.get(twinName);
      if (twin) {
        twin.position.set(-attached.position.x, attached.position.y, attached.position.z);
        updateCanonicalFromMarker(twin);
      }
    };
    [posGizmo.xGizmo, posGizmo.yGizmo, posGizmo.zGizmo].forEach(g => {
      g?.dragBehavior?.onDragObservable.add(syncMirror);
    });
  }

  const rotGizmo = gizmoManager.gizmos.rotationGizmo;
  if (rotGizmo) {
    [rotGizmo.xGizmo, rotGizmo.yGizmo, rotGizmo.zGizmo].forEach(g => {
      if (g && g.dragBehavior) {
        g.dragBehavior.onDragStartObservable.add(() => { pushMarkerUndo(); isDraggingMarker = true; });
        g.dragBehavior.onDragEndObservable.add(() => { isDraggingMarker = false; });
      }
    });
    const syncMirrorRot = () => {
      const symmetric = document.getElementById('autorig-symmetry')?.checked;
      if (!symmetric) return;
      const attached = gizmoManager.attachedMesh;
      if (!attached?.metadata?.autorigJoint) return;
      const twinName = mirrorJointName(attached.metadata.autorigJoint);
      if (!twinName) return;
      const twin = markers.get(twinName);
      if (twin) {
        if (!attached.rotationQuaternion) {
          attached.rotationQuaternion = BABYLON.Quaternion.RotationYawPitchRoll(attached.rotation.y, attached.rotation.x, attached.rotation.z);
        }
        const q = attached.rotationQuaternion;
        if (!twin.rotationQuaternion) twin.rotationQuaternion = BABYLON.Quaternion.Identity();
        twin.rotationQuaternion.set(q.x, -q.y, -q.z, q.w);
        updateCanonicalFromMarker(twin);
      }
    };
    [rotGizmo.xGizmo, rotGizmo.yGizmo, rotGizmo.zGizmo].forEach(g => {
      g?.dragBehavior?.onDragObservable.add(syncMirrorRot);
    });
  }

  // Re-pose markers every frame from their bound bone (runs after the posture
  // offset observer, which was registered at character load). The attached
  // marker is the one the user may be dragging — treat ITS position as the
  // source of truth instead and back-derive its canonical coordinate.
  const followObserver = scene.onAfterAnimationsObservable.add(() => {
    const profiling = document.getElementById('autorig-pose-profiling')?.checked;

    // Helpers to extract pure rotation from world matrix (ignoring parent scale/mirroring)
    const getPureRelativeRot = (boneNode) => {
      const mpScale = new BABYLON.Vector3();
      const mpRot = new BABYLON.Quaternion();
      const mpTrans = new BABYLON.Vector3();
      markerParent.getWorldMatrix().decompose(mpScale, mpRot, mpTrans);

      const boneScale = new BABYLON.Vector3();
      const boneRot = new BABYLON.Quaternion();
      const boneTrans = new BABYLON.Vector3();
      boneNode.getWorldMatrix().decompose(boneScale, boneRot, boneTrans);

      return mpRot.clone().invert().multiply(boneRot);
    };

    markers.forEach((m, name) => {
      const node = boneBindings.get(name);
      if (!node) return;

      if (m === gizmoManager.attachedMesh) {
        if (isDraggingMarker) {
          if (profiling) {
            if (gizmoManager.positionGizmoEnabled) {
              mapMarkerToPosture(name, m.position);
            } else if (gizmoManager.rotationGizmoEnabled) {
              if (!m.rotationQuaternion) {
                m.rotationQuaternion = BABYLON.Quaternion.RotationYawPitchRoll(m.rotation.y, m.rotation.x, m.rotation.z);
              }
              mapMarkerRotationToPosture(name, m.rotationQuaternion);
            }
            updateCanonicalFromMarker(m);
          } else {
            updateCanonicalFromMarker(m);
          }
          return;
        } else {
          // Attached but not actively dragging
          if (profiling) {
            const toPosed = restRel.get(node).clone().invert().multiply(curRelOf(node));
            const posed = BABYLON.Vector3.TransformCoordinates(canonical.get(name), toPosed);
            m.position.copyFrom(posed);

            const q = getPureRelativeRot(node);
            if (!m.rotationQuaternion) m.rotationQuaternion = BABYLON.Quaternion.Identity();
            m.rotationQuaternion.copyFrom(q);
          } else {
            updateCanonicalFromMarker(m);
            if (m.rotationQuaternion) m.rotationQuaternion.copyFrom(BABYLON.Quaternion.Identity());
          }
          return;
        }
      }

      const toPosed = restRel.get(node).clone().invert().multiply(curRelOf(node));
      const posed = BABYLON.Vector3.TransformCoordinates(canonical.get(name), toPosed);
      m.position.copyFrom(posed);

      if (profiling) {
        const q = getPureRelativeRot(node);
        if (!m.rotationQuaternion) m.rotationQuaternion = BABYLON.Quaternion.Identity();
        m.rotationQuaternion.copyFrom(q);
      } else {
        if (m.rotationQuaternion) m.rotationQuaternion.copyFrom(BABYLON.Quaternion.Identity());
      }
    });

    if (profiling && scene.skeletons) {
      scene.skeletons.forEach(sk => sk.prepare());
    }
  });

  markerHistory.undo.length = 0;
  markerHistory.redo.length = 0;
  autoRigState = {
    sourceBuffer: baseBuffer, layoutOptions,
    markers, gizmoManager, height: guess.height, sceneHeight,
    groupMats, hoverObserver, clickObserver, hideTip, canonical, followObserver,
    boneBindings, restRel, markerParent, localToServerAffine,
    updateCanonicalFromMarker,
    // Server's original joint guess (its own render-world space) per name — the
    // exact ground truth for un-dragged markers on Apply.
    serverGuess: { ...guess.joints },
    fingerDetection: guess.fingerDetection,
    meshSelection: guess.meshSelection,
    // Rest-space snapshot of the initial guess — restored by the "Rest" pose button
    restLayout: new Map([...canonical].map(([n, v]) => [n, v.clone()])),
    pausedCtrlCallback: ctrlObserver?.callback || null,
    pausedCamLockCallback: camLockObserver?.callback || null,
    rigPoseBase: new Map(), // node.uniqueId → posed local quaternion (Force-Pose)
  };
  enterRigViewportMode();
  // First-time skinless guess: auto-solve marker depth against the mesh so the
  // initial layout already sits inside the body (P1). Restored sessions and
  // existing-skin re-rigs already hold exact positions — leave them.
  if (!guess.restored && !scene.skeletons?.length && guess.method === 'bounds') {
    const currentState = autoRigState;
    requestAnimationFrame(() => { if (autoRigState === currentState) snapAllMarkersToBody(); });
  }
  // Default selection reflects the analyzed layout
  setActivePoseButton('rest');
  autoRigRequest = null;

  const startBtn = document.getElementById('btn-autorig-start');
  const adjustPanel = document.getElementById('autorig-adjust');
  const hint = document.getElementById('autorig-adjust-hint');
  if (startBtn) startBtn.style.display = 'none';
  if (adjustPanel) adjustPanel.style.display = 'block';
  if (hint) {
    hint.textContent = guess.reRig
      ? 'Markers placed from the current skeleton bind pose. Drag them to adjust joint placement. Apply preserves the current skeleton and weights; enable Rebuild Skeleton explicitly to replace them.'
      : 'Skeleton and hands analyzed. Review the highlighted diagnostics, adjust any markers that need it, then Apply Rig. The mesh stays in its current rest shape.';
  }

  showToast('Adjust the joint markers, then Apply Rig.');
}

function cancelAutoRigAdjust({ keepRequest = false } = {}) {
  if (!keepRequest && autoRigRequest) {
    autoRigRequest.controller.abort();
    autoRigRequest = null;
    hideLoading();
    showMergeProgress(false);
  }
  if (autoRigState) {
    exitRigViewportMode(autoRigState);
    if (autoRigState.hoverObserver) scene.onPointerObservable.remove(autoRigState.hoverObserver);
    if (autoRigState.clickObserver) scene.onPointerObservable.remove(autoRigState.clickObserver);
    if (autoRigState.followObserver) scene.onAfterAnimationsObservable.remove(autoRigState.followObserver);
    autoRigState.hideTip?.();
    autoRigState.gizmoManager?.dispose();
    autoRigState.markers.forEach(m => m.dispose());
    autoRigState.groupMats?.forEach(mat => mat.dispose());
    // Resume the paused controller update loop (no-op after apply: reload replaces it)
    if (autoRigState.pausedCtrlCallback && activeCharacter?.charCtrl) {
      activeCharacter.charCtrl._updateObserver =
        scene.onBeforeRenderObservable.add(autoRigState.pausedCtrlCallback);
    }
    if (autoRigState.pausedCamLockCallback && activeCharacter?.charCtrl) {
      activeCharacter.charCtrl._cameraLockObserver =
        scene.onBeforeCameraRenderObservable.add(autoRigState.pausedCamLockCallback);
    }
    // Clear the Force-Pose base so the (still-running) posture observer returns
    // to the bind pose, then drop to rest before idle restarts.
    autoRigState.rigPoseBase?.clear();
    if (scene.skeletons?.length) scene.skeletons.forEach(sk => sk.returnToRest());
    // Restart idle: rig mode stopped every animation group and froze the
    // skeleton in rest pose. AnimCtrl.play() short-circuits when the requested
    // group is already `cur` (it only re-weights, never restarts a stopped
    // group), so clear `cur` first to force a real transition/start.
    if (activeCharacter?.charCtrl) {
      const ctrl = activeCharacter.charCtrl;
      const anim = activeCharacter.animCtrl;
      ctrl._previewAnim = null;
      ctrl._previewLocoSpeed = null;
      if (anim) {
        anim.cur = null;
        anim.curName = '';
        anim.activeTransitions = [];
      }
      ctrl._setState?.(window.S ? window.S.IDLE : 'IDLE');
      if (ctrl._returnToLoco) ctrl._returnToLoco(0.2);
      else anim?.play('Idle_Loop', true, 0.2);
    }
    autoRigState = null;
  }
  const startBtn = document.getElementById('btn-autorig-start');
  const adjustPanel = document.getElementById('autorig-adjust');
  if (startBtn) startBtn.style.display = '';
  if (adjustPanel) adjustPanel.style.display = 'none';
}

// ── Depth snap: solve the view-perpendicular axis from the mesh ──────────────
// The single hardest part of 3D marker placement is the depth axis: in a front
// view the user sets X/Y by eye but Z is invisible, so markers float in front
// of or behind the body. This raycasts along the camera's forward direction
// through each marker and re-centers it to the MIDDLE of the mesh it passes
// through — so the user only ever places markers in the 2D screen plane and the
// body depth is solved automatically. Limb markers (hands/feet/toes) are left
// alone: they sit at the mesh tip, not its mid-thickness.
const DEPTH_SNAP_SKIP = new Set(['LeftHand', 'RightHand', 'LeftToeBase', 'RightToeBase']);
function shouldSkipDepthSnap(name) {
  return DEPTH_SNAP_SKIP.has(name) ||
    /^(Left|Right)Hand(Thumb|Index|Middle|Ring|Pinky)[123]$/.test(name || '');
}
// Fixed front↔back (sagittal) world axis of the character, derived from its
// facing yaw — independent of the camera. This is the horizontal direction the
// FRONT view looks along, so snapping depth along it always means the same thing.
function bodyDepthAxis() {
  let rotY = 0;
  const cap = activeCharacter?.playerCapsule;
  if (cap?.rotationQuaternion) rotY = cap.rotationQuaternion.toEulerAngles().y;
  else if (cap) rotY = cap.rotation.y;
  const frontAlpha = -rotY + Math.PI / 2; // matches setRigView('front')
  // Front camera look direction (cam→target), horizontal component only.
  return new BABYLON.Vector3(-Math.cos(frontAlpha), 0, -Math.sin(frontAlpha));
}

function snapMarkerToMeshDepth(marker) {
  if (!activeCharacter?.rawMeshes?.length || !marker) return false;
  const name = marker.metadata?.autorigJoint;
  if (name && shouldSkipDepthSnap(name)) return false;

  marker.computeWorldMatrix(true);
  const origin = marker.getAbsolutePosition();
  // Depth axis = the character's fixed sagittal (front↔back) axis, NOT the live
  // camera direction. Using the camera made the snap depend on the current view,
  // so repeated snaps from different angles dragged markers along ever-changing
  // axes and the layout drifted. A fixed body axis makes the snap idempotent:
  // it always centers depth the same way regardless of where the camera sits.
  const fwd = bodyDepthAxis();
  if (!fwd || fwd.lengthSquared() < 1e-8) return false;
  fwd.normalize();

  // The character meshes are set isPickable=false at load (so the gizmo never
  // grabs them), which makes scene.pick / multiPickWithRay skip them entirely —
  // that is why the snap reported "no mesh hit". Ray.intersectsMesh is a direct
  // geometric test and ignores the isPickable flag, so use it on each mesh.
  // We only require that the mesh has geometry (subMeshes might not be initialized yet).
  const meshes = activeCharacter.rawMeshes.filter(m => m.geometry);
  const reach = (autoRigState?.sceneHeight || 1.8) * 1.2;

  // Cast from well in front (gets the entry surface) and from well behind (gets
  // the exit surface). Per mesh, intersectsMesh returns the nearest hit along
  // the ray; combining both directions brackets the body so mid = its center.
  let near = Infinity, far = -Infinity, hitAny = false;
  for (const dir of [fwd, fwd.scale(-1)]) {
    const start = origin.subtract(dir.scale(reach));
    const ray = new BABYLON.Ray(start, dir, reach * 2);
    for (const m of meshes) {
      m.computeWorldMatrix(true);
      const info = ray.intersectsMesh(m, false);
      if (!info?.hit) continue;
      // Hit point = start + dir·distance; project onto fwd from the origin.
      const hit = start.add(dir.scale(info.distance));
      const along = hit.subtract(origin).dot(fwd);
      if (along < near) near = along;
      if (along > far) far = along;
      hitAny = true;
    }
  }
  if (!hitAny || !Number.isFinite(near) || far < near) {
    if (window.AUTORIG_DEBUG_SNAP) console.log(`[snap] ${name}: NO HIT (meshes=${meshes.length}, fwd=${fwd.x.toFixed(2)},${fwd.y.toFixed(2)},${fwd.z.toFixed(2)}, reach=${reach.toFixed(2)})`);
    return false;
  }
  const mid = (near + far) / 2;
  if (window.AUTORIG_DEBUG_SNAP) console.log(`[snap] ${name}: hit near=${near.toFixed(3)} far=${far.toFixed(3)} mid=${mid.toFixed(3)}`);
  marker.position.addInPlace(
    BABYLON.Vector3.TransformNormal(fwd.scale(mid), markerParentInvRot(marker)));
  return true;
}
// Marker depth is moved in WORLD fwd but stored LOCAL — rotate the world delta
// into the marker's parent space.
function markerParentInvRot(marker) {
  const parent = marker.parent;
  if (!parent) return BABYLON.Matrix.Identity();
  const inv = parent.getWorldMatrix().clone().invert();
  // strip translation: we only rotate a direction
  inv.setRow(3, new BABYLON.Vector4(0, 0, 0, 1));
  return inv;
}

// Snap every (eligible) marker to the body mid-depth in one click.
function snapAllMarkersToBody() {
  if (!autoRigState) return;
  pushMarkerUndo();
  let n = 0;
  autoRigState.markers.forEach((m) => { if (snapMarkerToMeshDepth(m)) n++; });
  autoRigState.markers.forEach((m) => {
    autoRigState.updateCanonicalFromMarker?.(m);
  });
  showToast(n > 0 ? `Snapped ${n} markers to body depth.` : 'No depth snap (no mesh hit).');
}

function swapAutoRigSides() {
  if (!autoRigState) return;
  pushMarkerUndo();
  autoRigState.markers.forEach((left, name) => {
    if (!name.startsWith('Left')) return;
    const twinName = `Right${name.slice(4)}`;
    const right = autoRigState.markers.get(twinName);
    if (!right) return;
    const p = left.position.clone();
    left.position.copyFrom(right.position);
    right.position.copyFrom(p);
    autoRigState.updateCanonicalFromMarker?.(left);
    autoRigState.updateCanonicalFromMarker?.(right);
  });
  showToast('Left and Right joint markers swapped.');
}

// ── Batch auto-rig queue ─────────────────────────────────────────────────────
// Rig several GLB files sequentially with the panel's current layout options
// (no marker adjustment — pure server guess) and download each rigged result.
// Useful for asset pipelines: same settings, N characters, one click.
async function runBatchAutoRig(files) {
  const glbs = files.filter(f => /\.glb$/i.test(f.name));
  const skipped = files.length - glbs.length;
  if (skipped > 0) showToast(`${skipped} non-GLB file(s) skipped (batch mode rigs .glb only).`, true);
  if (!glbs.length) return;

  // Each file gets its own automatic layout and body-mesh selection: the
  // current model's detections and mesh IDs must not leak into the batch.
  const saved = { layout: autoRigDetectedLayout, meshIds: autoRigBodyMeshIds };
  const request = { controller: new AbortController(), userCancelled: false };
  const results = [];
  const zipEntries = [];
  showLoading(`Batch auto-rig: 0/${glbs.length}…`);
  showMergeProgress(true, `Batch auto-rig: 0/${glbs.length}…`);
  try {
    for (let i = 0; i < glbs.length && !request.userCancelled; i++) {
      const file = glbs[i];
      showLoading(`Batch auto-rig ${i + 1}/${glbs.length} — ${file.name}`);
      showMergeProgress(true, `Batch auto-rig: ${i + 1}/${glbs.length} — ${file.name}`);
      autoRigDetectedLayout = { bodyPlan: null, fingerCount: null };
      autoRigBodyMeshIds = null;
      try {
        const placed = await orientImportedMesh(await file.arrayBuffer(), file.name);
        // Same pipeline as rig-on-import: analysis (layout auto-detected) → rig.
        const analysed = await requestAutoRigGuess(placed, file.name, request, () => !request.userCancelled);
        if (!analysed) break;
        const formData = new FormData();
        formData.append('file', new Blob([placed], { type: 'model/gltf-binary' }), file.name);
        formData.append('options', JSON.stringify({ joints: analysed.guess.joints, ...autoRigBuildOptionsFromUI(), ...analysed.layoutOptions }));
        const res = await serverFetch('/api/autorig', { method: 'POST', body: formData, signal: request.controller.signal },
          { label: `Rigging ${file.name}`, onUserCancel: autoRigCancelHandler(request) });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          throw new Error(err.error || 'Auto-rig failed');
        }
        const report = readAutoRigReport(res);
        zipEntries.push({ name: file.name.replace(/\.glb$/i, '') + '_rigged.glb', data: await res.arrayBuffer() });
        results.push({
          name: file.name, ok: true, score: report?.score, confidence: report?.confidence,
          review: report?.verdict === 'review' || analysed.guess.verdict === 'review',
        });
      } catch (err) {
        if (request.userCancelled || isUserCancel(err)) break;
        console.error('[autorig-batch]', file.name, err);
        results.push({ name: file.name, ok: false, error: err.message });
      }
    }
  } finally {
    autoRigDetectedLayout = saved.layout;
    autoRigBodyMeshIds = saved.meshIds;
    completeMergeProgress();
    hideLoading();
  }
  if (zipEntries.length === 1) downloadBlob(new Blob([zipEntries[0].data], { type: 'model/gltf-binary' }), zipEntries[0].name);
  else if (zipEntries.length > 1) {
    zipEntries.push({ name: 'batch-report.json', data: JSON.stringify(results, null, 2) });
    downloadBlob(createZipBlob(zipEntries), 'rigged_characters.zip');
  }
  const ok = results.filter(r => r.ok);
  const failed = results.filter(r => !r.ok);
  const review = ok.filter(r => r.review);
  showToast(
    `Batch ${request.userCancelled ? 'cancelled' : 'done'}: ${ok.length}/${glbs.length} rigged` +
    (review.length ? ` — check: ${review.map(r => r.name).join(', ')}` : '') +
    (failed.length ? ` — failed: ${failed.map(f => `${f.name} (${f.error})`).join(', ')}` : ''),
    failed.length > 0, { sticky: failed.length > 0 || review.length > 0 }
  );
}

async function applyAutoRig() {
  if (!autoRigState || !characterGlbBuffer || autoRigRequest) return;

  // Collect adjusted joint positions (local to charRoot = glTF space).
  // Use the canonical (rest-space) coordinates: displayed markers may be
  // posed by the posture sliders, but the server rigs the BASE unposed GLB.
  // Markers are placed/displayed in Babylon scene space (canonical = markerParent
  // -local), but the server rigs in its own render-world space. On mirrored/
  // flipped/scaled rigs these differ. Strategy that stays EXACT for the common
  // case (markers left where the analysis put them):
  //   • un-dragged marker  → send the server's own original guess verbatim
  //   • dragged marker     → server guess + linear-mapped drag delta
  //   • no server guess    → full affine of the current local position
  // For clean rigs (no skeleton / identity space) this reduces to raw coords.
  const st = autoRigState;
  const toServer = st.localToServerAffine;
  const rest = st.restLayout;
  const guessSrv = st.serverGuess || {};
  // The rig server only repositions joints under the STATIC mesh (it doesn't
  // re-deform the geometry), so baking the Force-Pose / slider posture into the
  // joint positions would shear the skin. Force-Pose & sliders are therefore a
  // VISUAL preview only — Apply always rigs at the mesh's actual rest shape:
  //   • un-dragged marker → server's own ground-truth rest position
  //   • dragged marker    → rest position + the user's drag delta
  // `canonical` is kept in rest space (followObserver never writes it back from
  // the posed bones), so it already holds the rest anatomy + any manual drags.
  const joints = {};
  st.markers.forEach((m, name) => {
    const p = st.canonical?.get(name) || m.position;
    const r = rest?.get(name);
    const g = guessSrv[name];
    const delta = r ? p.subtract(r) : null;
    const moved = delta ? delta.lengthSquared() > 1e-8 : true;
    if (g && !moved) {
      joints[name] = [g[0], g[1], g[2]];                 // exact rest ground truth
    } else if (g && toServer && delta) {
      const d = toServer.applyDelta(delta);
      joints[name] = [g[0] + d[0], g[1] + d[1], g[2] + d[2]];
    } else if (toServer) {
      joints[name] = toServer.apply(p);
    } else {
      joints[name] = [p.x, p.y, p.z];
    }
  });

  const baseBuffer = st.sourceBuffer;
  const layoutOptions = getAutoRigLayoutOptions();
  if (!sameAutoRigLayout(st.layoutOptions, layoutOptions)) {
    showToast('Reanalyse the mesh selection before applying the rig.', true);
    return;
  }
  const request = beginAutoRigRequest('apply');

  showLoading('Generating skeleton & skin weights…');
  showMergeProgress(true, 'Auto-rigging on server…');
  try {
    const formData = new FormData();
    formData.append('file', new Blob([baseBuffer], { type: 'model/gltf-binary' }), 'character.glb');
    const rebuild = document.getElementById('autorig-rebuild')?.checked === true;
    formData.append('options', JSON.stringify({ joints, ...autoRigBuildOptionsFromUI({ reviewedFingers: true }), rebuild, ...layoutOptions }));

    const res = await serverFetch('/api/autorig', { method: 'POST', body: formData, signal: request.controller.signal },
      { label: 'Building the rig', onUserCancel: autoRigCancelHandler(request) });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || 'Auto-rig failed');
    }
    // Server-side skinning quality report (X-Autorig-Report header): shown in
    // the Rig Health panel after the character reloads.
    const report = readAutoRigReport(res);
    const riggedBuffer = await res.arrayBuffer();
    if (!isCurrentAutoRigRequest(request)) return;
    if (report?.mode === 'adjust' && report.adjustedJoints === 0) {
      // The server returned the original rig byte-for-byte. Keep the current
      // scene, animations and posture instead of reloading and retargeting it.
      cancelAutoRigAdjust({ keepRequest: true });
      completeMergeProgress();
      hideLoading();
      showToast('Rig unchanged. Current model and animations preserved.');
      return;
    }
    // Keep the editor intact until the server has returned a valid result.
    cancelAutoRigAdjust({ keepRequest: true });
    lastAutoRigReport = report;
    completeMergeProgress();

    resetPostureForNewRig();

    // Reload through the normal character pipeline: re-analyze, then merge
    // default/preloaded animations against the freshly rigged skeleton.
    const file = new File([riggedBuffer], characterFilename || 'rigged.glb');
    autoRigRequest = null; // scene teardown may now cancel the old editor safely
    rememberRigUndo();
    await loadCharacterMeshFile(file, riggedBuffer, true);
    if (request.revision !== autoRigModelRevision) return;
    // Keyed on the buffer the NEXT editor session analyses (the rigged reload
    // for an existing rig, the pristine source for a generated one).
    lastAppliedRig = {
      joints: JSON.parse(JSON.stringify(joints)),
      forBuffer: autoRigSourceGlbBuffer || originalCharacterGlbBuffer || characterGlbBuffer,
      layoutOptions,
    };
    syncRigUndoButton();
    if (report?.verdict || Number.isFinite(report?.confidence)) announceRigResult('Character', report);
    else showToast('✓ Skeleton generated and assigned!');
  } catch (err) {
    if (request.userCancelled || isUserCancel(err)) {
      showMergeProgress(false);
      hideLoading();
      showToast('Rig cancelled — markers kept, nothing changed.');
      return;
    }
    if (request.controller.signal.aborted || request.revision !== autoRigModelRevision) return;
    showMergeProgress(false);
    hideLoading();
    console.error('[autorig] failed:', err);
    showToast('Auto-rig failed: ' + err.message, true);
  } finally {
    if (autoRigRequest === request) autoRigRequest = null;
  }
}

// ═══════════════════════════════════════════════════════════
// CHARACTER STATUS BAR
// ═══════════════════════════════════════════════════════════
// One look at what the model is, with the three things that fix a wrong guess.
function renderRigCard() {
  const card = pageElement('rig-summary');
  if (!card) return;
  const rigged = !!skeletonInfo?.hasSkin && skeletonInfo.boneCount > 0;
  card.hidden = !rigged;
  if (!rigged) return;
  const plan = skeletonInfo.health?.bodyPlan || 'humanoid', own = !!autoRigSourceGlbBuffer;
  const confidence = own && Number.isFinite(lastAutoRigReport?.confidence) ? ` · confidence ${Math.round(lastAutoRigReport.confidence * 100)}%` : '';
  document.getElementById('rig-summary-icon').textContent = BODY_PLANS[plan]?.icon || '🧍';
  document.getElementById('rig-summary-title').textContent = bodyPlanLabel(plan);
  document.getElementById('rig-summary-detail').textContent = `${skeletonInfo.boneCount} bones · ${own ? 'rigged for you' : 'its own skeleton'}${confidence}`;
  document.getElementById('btn-rig-turn').hidden = !own;
  document.getElementById('rig-plan-row').hidden = !own;
  document.getElementById('btn-rig-adjust').hidden = !isServerAvailable;
  const select = document.getElementById('rig-plan');
  if (select) select.value = BODY_PLANS[plan] ? plan : 'humanoid';
  card.classList.toggle('needs-review', own && lastAutoRigReport?.verdict === 'review');
}

function updateCharStatusBar(filename) {
  const bar = document.getElementById('char-status');
  const text = document.getElementById('char-status-text');
  if (bar) bar.style.display = 'flex';
  if (text) text.textContent = filename;

  const ctrl = document.getElementById('char-transform-controls');
  if (ctrl) ctrl.style.display = 'block';
}

function clearCharacter() {
  autoRigModelRevision++;
  cancelAutoRigAdjust();
  lastAutoRigReport = null;
  lastMergeReport = null;
  autoRigBodyMeshIds = null;
  boneMapOverrides = {};
  preserveBoneOverridesOnNextImport = false;

  const bar = document.getElementById('char-status');
  if (bar) bar.style.display = 'none';

  const ctrl = document.getElementById('char-transform-controls');
  if (ctrl) ctrl.style.display = 'none';

  if (activeCharacter) {
    if (activeCharacter.charCtrl) {
      activeCharacter.charCtrl.destroy();
    }
    if (activeCharacter.boneOffsetObserver) {
      scene.onAfterAnimationsObservable.remove(activeCharacter.boneOffsetObserver);
    }
    if (activeCharacter.cameraFollowObserver) {
      scene.unregisterBeforeRender(activeCharacter.cameraFollowObserver);
    }
    activeCharacter.playerCapsule.dispose();
    activeCharacter.animCtrl.destroy();
    activeCharacter = null;
  }

  characterGlbBuffer = null;
  originalCharacterGlbBuffer = null;
  autoRigSourceGlbBuffer = null;
  animationsGlbBuffer = null;
  detectedAnimations = [];
  skeletonInfo = null;
  renderRigCard();
  globalThis.BuilderMotion?.forgetAll();
  globalThis.BuilderMotion?.discard();
  globalThis.BuilderMotion?.refresh();
  // animationEvents intentionally kept: markers survive character swaps and are
  // re-attached when the same clips get mapped again (see pruneAnimationEvents).
  updateTestLabMetrics();

  const section = document.getElementById('section-skeleton');
  if (section) section.style.display = 'none';
  const libSection = document.getElementById('section-anim-library');
  if (libSection) libSection.style.display = 'none';

  renderAnimationLibrary();
  renderAnimationsMappingTab();
  renderCustomAnimationsTab();
  renderAnimationEventsTab();
  updateExportCode();
}

// ═══════════════════════════════════════════════════════════
// ANIMATION LIBRARY UI
// ═══════════════════════════════════════════════════════════
function renderAnimationLibrary() {
  const libSection = document.getElementById('section-anim-library');
  const container = document.getElementById('anim-library');
  const badge = document.getElementById('anim-count-badge');

  if (!container) return;

  if (detectedAnimations.length === 0) {
    if (libSection) libSection.style.display = 'none';
    return;
  }

  if (libSection) libSection.style.display = 'block';
  if (badge) badge.textContent = `${detectedAnimations.length} animation${detectedAnimations.length !== 1 ? 's' : ''}`;

  const motion = globalThis.BuilderMotion;
  const usedBy = new Map();
  const use = (clip, what) => usedBy.set(clip, [...(usedBy.get(clip) || []), what]);
  STANDARD_ANIM_KEYS.forEach(({ key, label }) => { const m = animMappings[key]; if (m && m.animName !== 'None') use(m.animName, label.replace(/ Loop$/, '')); });
  customAnimations.forEach(c => { if (c.animName !== 'None' && c.keyTrigger?.length) use(c.animName, `key ${c.keyTrigger.map(keyCodeLabel).join(' / ')}`); });
  const filter = document.getElementById('anim-filter');
  if (filter) {
    filter.hidden = detectedAnimations.length < 12;
    filter.oninput = renderAnimationLibrary;
  }
  const wanted = filter && !filter.hidden ? filter.value.trim().toLowerCase() : '';
  const shown = detectedAnimations.filter(name => !wanted || name.toLowerCase().includes(wanted) || (usedBy.get(name) || []).join(' ').toLowerCase().includes(wanted));

  container.innerHTML = shown.length ? '' : '<p class="section-note" style="padding:8px 12px;margin:0;">No clip with that name.</p>';
  shown.forEach(animName => {
    const row = document.createElement('div'), safe = escapeHtml(animName), made = motion?.has(animName);
    row.className = 'anim-entry';
    row.setAttribute('data-anim', animName);
    row.innerHTML = `
      <button type="button" class="anim-play" aria-label="Play ${safe}">▶</button>
      <span class="anim-entry-name">${safe}</span>
      ${usedBy.has(animName) ? `<span class="anim-use">${escapeHtml(usedBy.get(animName).join(', '))}</span>` : ''}
      ${made ? '<button type="button" class="anim-edit" title="Change this animation">✎</button>' : ''}
      <button type="button" class="btn-anim-delete" title="Remove this animation" aria-label="Remove ${safe}" data-anim="${safe}">✕</button>
    `;
    container.appendChild(row);
  });

  container.querySelectorAll('.anim-edit').forEach(btn => btn.addEventListener('click', event => {
    event.stopPropagation();
    motion.edit(btn.closest('.anim-entry').dataset.anim);
  }));
  container.querySelectorAll('.anim-entry').forEach(row => {
    row.addEventListener('click', (e) => {
      // If clicking the delete button, ignore play trigger
      if (e.target.closest('.btn-anim-delete')) return;

      if (autoRigState) {
        showToast('Finish the joint adjustment first — the character is held in its rest pose.', true);
        return;
      }
      const animName = row.dataset.anim;
      if (activeCharacter && activeCharacter.charCtrl) {
        const stop = activeCharacter.charCtrl._previewAnim === animName;
        activeCharacter.charCtrl.state = window.S ? window.S.IDLE : 'IDLE';
        activeCharacter.charCtrl._previewLocoSpeed = null;
        activeCharacter.charCtrl._previewAnim = stop ? null : animName;
        container.querySelectorAll('.anim-entry').forEach(other => {
          const on = !stop && other === row;
          other.classList.toggle('playing', on);
          const icon = other.querySelector('.anim-play');
          if (icon) icon.textContent = on ? '❚❚' : '▶';
        });
        if (!stop) motion?.frameCharacter();
      }
    });
  });

  container.querySelectorAll('.btn-anim-delete').forEach(btn => {
    if (!isServerAvailable) {
      btn.classList.add('btn-disabled-offline');
      btn.setAttribute('title', 'Server offline');
    }
    btn.addEventListener('click', (e) => {
      if (!isServerAvailable) { showToast('Server offline. Start the server first (npm start).', true); return; }
      deleteAnimation(btn.dataset.anim);
    });
  });
}

// ═══════════════════════════════════════════════════════════
// AUTO-MAP & APPLY ANIMATIONS
// ═══════════════════════════════════════════════════════════
function cleanAnimName(name) {
  const parts = name.split('|');
  return parts[parts.length - 1].trim();
}

function autoMapAnimations() {
  const previousMappings = { ...savedAnimMappings, ...animMappings };
  savedAnimMappings = null;
  animMappings = {};
  STANDARD_ANIM_KEYS.forEach(stdKey => {
    let previous = previousMappings[stdKey.key];
    if (previous?.wanted && detectedAnimations.includes(previous.wanted.animName)) previous = previous.wanted;
    // Manual assignments (including None and legacy saved settings) survive
    // temporarily missing clips. Apply Rig loads a bare rig before its clips.
    // Only untouched automatic defaults may be replaced by keyword matching.
    const present = detectedAnimations.includes(previous?.animName);
    // A clip made for one body does not come along to the next one.
    const leftBehind = !!previous?.generated && !present && detectedAnimations.length > 0;
    if (previous && !leftBehind && (previous.autoMapped !== true || present)) {
      animMappings[stdKey.key] = { ...previous };
      if (previous.autoMapped === true) { // same name, but this character's clip has its own length
        const group = activeCharacter?.rawAnimationGroups?.find(g => cleanAnimName(g.name) === previous.animName);
        if (group) Object.assign(animMappings[stdKey.key], { from: Math.round(group.from || 0), to: Math.round(group.to || 100) });
      }
      return;
    }

    let bestMatch = 'None', from = 0, to = 100;
    for (let detName of detectedAnimations) {
      if (stdKey.defaultKeyword.test(detName)) {
        bestMatch = detName;
        const group = activeCharacter && activeCharacter.rawAnimationGroups.find(g => cleanAnimName(g.name) === detName);
        if (group) { from = Math.round(group.from || 0); to = Math.round(group.to || 100); }
        break;
      }
    }
    // Note: if no keyword match is found, bestMatch stays 'None'.
    // The user can manually assign the animation in the Animations tab.
    animMappings[stdKey.key] = { animName: bestMatch, from, to, autoMapped: true, ...(leftBehind ? { wanted: previous } : {}) };
  });

  applyAnimationsToController();
}


function applyAnimationsToController() {
  if (!activeCharacter) return;

  STANDARD_ANIM_KEYS.forEach(stdKey => {
    const mapping = animMappings[stdKey.key];
    const group = mapping && mapping.animName !== 'None'
      ? activeCharacter.rawAnimationGroups.find(g => cleanAnimName(g.name) === mapping.animName)
      : null;
    if (group) {
      activeCharacter.animCtrl.setAnimation(stdKey.key, group);
      activeCharacter.animCtrl.setAnimationRanges(stdKey.key, mapping.from, mapping.to);
    } else {
      const oldAg = activeCharacter.animCtrl.g.get(stdKey.key);
      if (oldAg) {
        oldAg.stop();
        oldAg.setWeightForAllAnimatables(0);
        if (oldAg.__isSharedClone) oldAg.dispose();
      }
      activeCharacter.animCtrl.g.delete(stdKey.key);
    }
  });

  customAnimations.forEach(cust => {
    if (cust.animName !== 'None' && cust.name) {
      const group = activeCharacter.rawAnimationGroups.find(g => cleanAnimName(g.name) === cust.animName);
      if (group) {
        activeCharacter.animCtrl.setAnimation(cust.name, group);
        if (cust.keyTrigger.length > 0) activeCharacter.charCtrl.keyBindings[cust.name] = cust.keyTrigger;
      }
    }
  });
}

// ═══════════════════════════════════════════════════════════
// ANIMATIONS MAPPING TAB
// ═══════════════════════════════════════════════════════════
function renderAnimationsMappingTab() {
  const container = document.getElementById('animations-mapping-list');
  container.innerHTML = '';

  if (detectedAnimations.length === 0 && Object.keys(animMappings).length === 0) {
    container.innerHTML = `<p style="color:var(--text-muted);font-size:0.85rem;text-align:center;padding:20px;">No animations found. Please load a character first.</p>`;
    return;
  }

  STANDARD_ANIM_KEYS.forEach(stdKey => {
    const mapping = animMappings[stdKey.key] || { animName: 'None', from: 0, to: 100 };

    const row = document.createElement('div');
    row.className = 'mapping-row mapping-slot';
    row.classList?.toggle('is-missing', mapping.animName === 'None');

    let optionsHtml = `<option value="None" ${mapping.animName === 'None' ? 'selected' : ''}>None</option>`;
    if (mapping.animName !== 'None' && !detectedAnimations.includes(mapping.animName)) {
      optionsHtml += `<option value="${escapeHtml(mapping.animName)}" selected>${escapeHtml(mapping.animName)} (not loaded)</option>`;
    }
    detectedAnimations.forEach(det => {
      const selected = det === mapping.animName ? 'selected' : '';
      optionsHtml += `<option value="${escapeHtml(det)}" ${selected}>${escapeHtml(det)}</option>`;
    });

    row.innerHTML = `
      <div class="mapping-row-header">
        <span class="mapping-label">${stdKey.label}</span>
        <button class="btn-reset-single" data-anim-key="${stdKey.key}" title="Match it by name again">↺</button>
      </div>
      <div class="mapping-fields">
        <select data-key="${stdKey.key}" class="mapping-select">
          ${optionsHtml}
        </select>
        <button type="button" class="slot-play" data-play-key="${stdKey.key}" aria-label="Preview ${stdKey.label}" ${mapping.animName === 'None' ? 'disabled' : ''}>▶</button>
        <input type="number" class="frame-input frame-from" data-key="${stdKey.key}" placeholder="From" value="${mapping.from}">
        <input type="number" class="frame-input frame-to"   data-key="${stdKey.key}" placeholder="To"   value="${mapping.to}">
      </div>
    `;

    container.appendChild(row);
  });

  const badge = pageElement('slots-badge');
  if (badge) badge.textContent = `${STANDARD_ANIM_KEYS.filter(k => detectedAnimations.includes(animMappings[k.key]?.animName)).length} of ${STANDARD_ANIM_KEYS.length} ready`;
  container.querySelectorAll('.slot-play').forEach(button => button.addEventListener('click', () => {
    previewMappedAnimation(button.dataset.playKey);
    globalThis.BuilderMotion?.frameCharacter();
  }));
  container.querySelectorAll('.mapping-select').forEach(select => {
    select.addEventListener('change', (e) => {
      const key = e.target.dataset.key;
      const animName = e.target.value;
      animMappings[key] = { ...animMappings[key], animName, autoMapped: false, generated: !!globalThis.BuilderMotion?.has(animName), ranged: false };
      delete animMappings[key].wanted;
      if (animName !== 'None') {
        const group = activeCharacter && activeCharacter.rawAnimationGroups.find(g => cleanAnimName(g.name) === animName);
        if (group) {
          animMappings[key].from = Math.round(group.from);
          animMappings[key].to = Math.round(group.to);
          const row = e.target.closest('.mapping-row');
          row.querySelector('.frame-from').value = animMappings[key].from;
          row.querySelector('.frame-to').value = animMappings[key].to;
        }
      }
      applyAnimationsToController();
      updateExportCode();
    });
  });

  container.querySelectorAll('.frame-input').forEach(input => {
    input.addEventListener('change', (e) => {
      const key = e.target.dataset.key;
      const val = parseInt(e.target.value) || 0;
      animMappings[key].autoMapped = false;
      animMappings[key].ranged = true;
      if (e.target.classList.contains('frame-from')) animMappings[key].from = val;
      else animMappings[key].to = val;
      applyAnimationsToController();
      updateExportCode();
    });
  });

  container.querySelectorAll('.btn-reset-single[data-anim-key]').forEach(btn => {
    btn.addEventListener('click', () => resetSingleAnimMapping(btn.dataset.animKey));
  });
  renderAnimationEventsTab();
}

function resetSingleAnimMapping(key) {
  if (!activeCharacter) return;
  const stdKey = STANDARD_ANIM_KEYS.find(s => s.key === key);
  if (!stdKey) return;
  let bestMatch = 'None', from = 0, to = 100;
  for (const detName of detectedAnimations) {
    if (stdKey.defaultKeyword.test(detName)) {
      bestMatch = detName;
      const group = activeCharacter.rawAnimationGroups.find(g => cleanAnimName(g.name) === detName);
      if (group) { from = Math.round(group.from || 0); to = Math.round(group.to || 100); }
      break;
    }
  }
  animMappings[key] = { animName: bestMatch, from, to, autoMapped: true };
  applyAnimationsToController();
  renderAnimationsMappingTab();
  renderAnimationEventsTab();
  updateExportCode();
}

// ═══════════════════════════════════════════════════════════
// CUSTOM ANIMATIONS TAB
// ═══════════════════════════════════════════════════════════
function getAnimationEventTargets() {
  const standardTargets = STANDARD_ANIM_KEYS
    .map(stdKey => {
      const mapping = animMappings[stdKey.key];
      if (!mapping || mapping.animName === 'None') return null;
      return {
        key: stdKey.key,
        label: stdKey.label,
        animName: mapping.animName,
        from: Number(mapping.from || 0),
        to: Number(mapping.to || 100),
      };
    })
    .filter(Boolean);

  const customTargets = customAnimations
    .filter(cust => cust.name && cust.animName && cust.animName !== 'None')
    .map(cust => ({
      key: cust.name,
      label: cust.name,
      animName: cust.animName,
      from: 0,
      to: 100,
    }));

  return [...standardTargets, ...customTargets];
}

// Markers are never dropped just because a key is currently unmapped (e.g.
// while a new character loads) — they stay stored and reappear when the same
// clip is mapped again. A marker is only removed when its key gets mapped to a
// DIFFERENT clip than the one it was authored for (evt.anim).
function pruneAnimationEvents() {
  const mappedAnim = new Map(getAnimationEventTargets().map(t => [t.key, t.animName]));
  Object.keys(animationEvents).forEach(key => {
    const mapped = mappedAnim.get(key);
    const list = (animationEvents[key] || []).filter(evt =>
      evt && Number.isFinite(Number(evt.frame)) &&
      (!evt.anim || !mapped || evt.anim === mapped));
    if (list.length) animationEvents[key] = list;
    else delete animationEvents[key];
  });
}

function addAnimationEvent() {
  const targetEl = document.getElementById('event-target-select');
  const typeEl = document.getElementById('event-type-select');
  const frameEl = document.getElementById('event-frame-input');
  const labelEl = document.getElementById('event-label-input');
  if (!targetEl || !typeEl || !frameEl) return;

  const key = targetEl.value;
  if (!key) {
    showToast('Map an animation before adding events.', true);
    return;
  }
  const target = getAnimationEventTargets().find(t => t.key === key);
  const fallbackFrame = target ? Math.round((target.from + target.to) / 2) : 0;
  const parsedFrame = parseInt(frameEl.value, 10);
  const evt = {
    type: typeEl.value,
    frame: Number.isFinite(parsedFrame) ? parsedFrame : fallbackFrame,
    label: (labelEl?.value || '').trim(),
    anim: target?.animName, // clip this marker was authored for (survives remaps)
  };
  if (!animationEvents[key]) animationEvents[key] = [];
  animationEvents[key].push(evt);
  animationEvents[key].sort((a, b) => a.frame - b.frame);
  if (labelEl) labelEl.value = '';
  renderAnimationEventsTab();
  savePreferences();
  updateExportCode();
  showToast(`Added ${evt.type} marker to ${key}.`);
}

function deleteAnimationEvent(key, index) {
  if (!animationEvents[key]) return;
  animationEvents[key].splice(index, 1);
  if (animationEvents[key].length === 0) delete animationEvents[key];
  renderAnimationEventsTab();
  savePreferences();
  updateExportCode();
}

function clearAllAnimationEvents() {
  const total = Object.values(animationEvents).reduce((n, l) => n + (l?.length || 0), 0);
  if (total === 0) { showToast('No animation events to clear.'); return; }
  showConfirm(
    'Clear Animation Events',
    `Delete all ${total} animation event marker${total !== 1 ? 's' : ''}? This cannot be undone.`,
    () => {
      animationEvents = {};
      renderAnimationEventsTab();
      savePreferences();
      updateExportCode();
      showToast('All animation events cleared.');
    }
  );
}

// Push the editor's markers into the live controller so they fire in the
// viewport while testing (toast + console). Export emits the same object.
function syncAnimationEventsToController() {
  const ctrl = activeCharacter?.charCtrl;
  if (!ctrl) return;
  ctrl.animationEvents = animationEvents;
  ctrl.onAnimationEvent = (evt, animName) => {
    showToast(`🎯 ${evt.type}${evt.label ? ' · ' + evt.label : ''} — ${animName} f${evt.frame}`);
    console.log('[anim-event]', animName, evt);
  };
}

function renderAnimationEventsTab() {
  const container = document.getElementById('animation-events-editor');
  if (!container) return;
  pruneAnimationEvents();
  syncAnimationEventsToController();
  const targets = getAnimationEventTargets();

  if (targets.length === 0) {
    container.innerHTML = `<div class="events-empty">Map at least one animation to add gameplay markers.</div>`;
    return;
  }

  const first = targets[0];
  const currentTarget = targets.find(t => animationEvents[t.key]?.length) || first;
  const defaultFrame = Math.round((currentTarget.from + currentTarget.to) / 2);
  const eventTypes = ['footstep', 'hit', 'cast', 'sound', 'particle', 'camera', 'custom'];

  container.innerHTML = `
    <div class="event-composer">
      <select id="event-target-select">
        ${targets.map(t => `<option value="${escapeHtml(t.key)}">${escapeHtml(t.label)} · ${escapeHtml(t.animName)}</option>`).join('')}
      </select>
      <select id="event-type-select">
        ${eventTypes.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('')}
      </select>
      <input id="event-frame-input" type="number" min="0" step="1" value="${defaultFrame}" aria-label="Event frame">
      <input id="event-label-input" type="text" placeholder="Label / payload">
      <button id="btn-add-animation-event" class="btn-add-event">Add Marker</button>
      <button id="btn-clear-animation-events" class="btn-clear-events" title="Delete all markers">Clear All</button>
    </div>
    <div class="event-targets">
      ${targets.map(target => {
    const events = animationEvents[target.key] || [];
    return `
          <div class="event-target-card">
            <div class="event-target-head">
              <strong>${escapeHtml(target.label)}</strong>
              <span>${escapeHtml(target.from)}-${escapeHtml(target.to)}f</span>
            </div>
            <div class="event-timeline" data-key="${escapeHtml(target.key)}"
              data-from="${escapeHtml(target.from)}" data-to="${escapeHtml(target.to)}"
              title="Click: pick frame · Double-click: add marker here · Drag dots to retime">
              ${events.map((evt, index) => {
      const span = Math.max(1, target.to - target.from);
      const pct = Math.max(0, Math.min(100, ((Number(evt.frame) - target.from) / span) * 100));
      return `<span class="event-timeline-dot" data-key="${escapeHtml(target.key)}" data-index="${index}"
                style="left:${pct}%" title="${escapeHtml(evt.type)} f${escapeHtml(evt.frame)}${evt.label ? ' · ' + escapeHtml(evt.label) : ''}"></span>`;
    }).join('')}
            </div>
            ${events.length ? `
              <div class="event-marker-list">
                ${events.map((evt, index) => `
                  <div class="event-marker">
                    <span class="event-marker-type">${escapeHtml(evt.type)}</span>
                    <span class="event-marker-frame">f${escapeHtml(evt.frame)}</span>
                    <span class="event-marker-label">${escapeHtml(evt.label || target.animName)}</span>
                    <button class="btn-event-delete" data-event-key="${escapeHtml(target.key)}" data-event-index="${index}" title="Remove marker">×</button>
                  </div>
                `).join('')}
              </div>
            ` : `<div class="event-marker-empty">No markers yet</div>`}
          </div>
        `;
  }).join('')}
    </div>
  `;

  const targetSelect = document.getElementById('event-target-select');
  const frameInput = document.getElementById('event-frame-input');
  targetSelect?.addEventListener('change', () => {
    const target = targets.find(t => t.key === targetSelect.value);
    if (target && frameInput) frameInput.value = Math.round((target.from + target.to) / 2);
  });
  document.getElementById('btn-add-animation-event')?.addEventListener('click', addAnimationEvent);
  document.getElementById('btn-clear-animation-events')?.addEventListener('click', clearAllAnimationEvents);
  container.querySelectorAll('.btn-event-delete').forEach(btn => {
    btn.addEventListener('click', () => deleteAnimationEvent(btn.dataset.eventKey, parseInt(btn.dataset.eventIndex, 10)));
  });

  // ── Timeline interactions ──────────────────────────────────────────────────
  // Click on a track picks that frame into the composer; double-click adds a
  // marker of the composer's selected type right there; dragging a dot retimes
  // its event (committed + re-sorted on release).
  const frameAtX = (track, clientX) => {
    const rect = track.getBoundingClientRect();
    const from = Number(track.dataset.from) || 0;
    const to = Number(track.dataset.to) || 100;
    const t = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return Math.round(from + t * (to - from));
  };
  container.querySelectorAll('.event-timeline').forEach(track => {
    track.addEventListener('click', (e) => {
      if (e.target.classList.contains('event-timeline-dot')) return;
      const frame = frameAtX(track, e.clientX);
      if (targetSelect) targetSelect.value = track.dataset.key;
      if (frameInput) frameInput.value = frame;
    });
    track.addEventListener('dblclick', (e) => {
      if (e.target.classList.contains('event-timeline-dot')) return;
      const frame = frameAtX(track, e.clientX);
      if (targetSelect) targetSelect.value = track.dataset.key;
      if (frameInput) frameInput.value = frame;
      addAnimationEvent();
    });
  });
  container.querySelectorAll('.event-timeline-dot').forEach(dot => {
    dot.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const track = dot.closest('.event-timeline');
      if (!track) return;
      const key = dot.dataset.key;
      const index = parseInt(dot.dataset.index, 10);
      const from = Number(track.dataset.from) || 0;
      const to = Number(track.dataset.to) || 100;
      const span = Math.max(1, to - from);
      let frame = animationEvents[key]?.[index]?.frame ?? from;
      dot.classList.add('dragging');
      dot.setPointerCapture(e.pointerId);
      const onMove = (me) => {
        frame = frameAtX(track, me.clientX);
        dot.style.left = `${Math.max(0, Math.min(100, ((frame - from) / span) * 100))}%`;
        dot.title = `f${frame}`;
      };
      const onUp = () => {
        dot.removeEventListener('pointermove', onMove);
        dot.removeEventListener('pointerup', onUp);
        dot.classList.remove('dragging');
        const evt = animationEvents[key]?.[index];
        if (evt && evt.frame !== frame) {
          evt.frame = frame;
          animationEvents[key].sort((a, b) => a.frame - b.frame);
          savePreferences();
          updateExportCode();
        }
        renderAnimationEventsTab();
      };
      dot.addEventListener('pointermove', onMove);
      dot.addEventListener('pointerup', onUp);
    });
  });
}

function formatAnimationEventsForExport(indent = '      ') {
  const mapped = new Set(getAnimationEventTargets().map(t => t.key));
  const activeEvents = Object.fromEntries(
    Object.entries(animationEvents)
      .filter(([key, events]) => mapped.has(key) && Array.isArray(events) && events.length > 0)
      .map(([key, events]) => [key, events.map(({ type, frame, label }) => ({ type, frame, label }))])
  );
  if (Object.keys(activeEvents).length === 0) return '';
  return `${indent}// Gameplay animation markers exported from Builder\n` +
    `${indent}charCtrl.animationEvents = ${JSON.stringify(activeEvents, null, 8).replace(/\n/g, '\n' + indent)};\n\n`;
}

function renderCustomAnimationsTab() {
  renderControlsTooltip(); // it lists the actions this character can play
  const container = document.getElementById('custom-animations-list');
  container.innerHTML = '';

  customAnimations.forEach((cust, index) => {
    const row = document.createElement('div');
    row.className = 'mapping-row custom-anim-row';

    let optionsHtml = `<option value="None">None</option>`;
    if (cust.animName !== 'None' && !detectedAnimations.includes(cust.animName)) {
      optionsHtml += `<option value="${escapeHtml(cust.animName)}" selected>${escapeHtml(cust.animName)} — not in this character</option>`;
    }
    detectedAnimations.forEach(det => {
      const selected = det === cust.animName ? 'selected' : '';
      optionsHtml += `<option value="${escapeHtml(det)}" ${selected}>${escapeHtml(det)}</option>`;
    });

    row.innerHTML = `
      <div class="mapping-row-header">
        <input type="text" class="custom-name-input" data-index="${index}" value="${cust.name}" placeholder="Action Name (e.g. WAVE)">
        <button class="btn-delete" data-index="${index}">Delete</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
        <select class="custom-select-anim" data-index="${index}">
          ${optionsHtml}
        </select>
        <div class="key-catcher" data-action="CUSTOM_${index}">
          <div class="key-tags">
            ${cust.keyTrigger.map(k => `<span class="key-tag">${k}<span class="remove-key" data-key="${k}" data-action="CUSTOM_${index}">×</span></span>`).join('')}
            ${cust.keyTrigger.length === 0 ? `<span class="key-catcher-placeholder">Assign Trigger Key</span>` : ''}
          </div>
          <span class="key-catcher-status">Press any key...</span>
        </div>
      </div>
    `;
    container.appendChild(row);
  });

  container.querySelectorAll('.custom-name-input').forEach(inp => {
    inp.addEventListener('change', (e) => {
      const index = parseInt(e.target.dataset.index);
      customAnimations[index].name = e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '');
      e.target.value = customAnimations[index].name;
      renderAnimationEventsTab(); applyAnimationsToController(); updateExportCode();
    });
  });
  container.querySelectorAll('.custom-select-anim').forEach(sel => {
    sel.addEventListener('change', (e) => {
      const index = parseInt(e.target.dataset.index);
      customAnimations[index].animName = e.target.value;
      renderAnimationEventsTab(); applyAnimationsToController(); updateExportCode();
    });
  });
  container.querySelectorAll('.btn-delete').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const index = parseInt(e.target.dataset.index);
      customAnimations.splice(index, 1);
      renderCustomAnimationsTab(); renderAnimationEventsTab(); applyAnimationsToController(); updateExportCode();
    });
  });

  bindKeyCatcherEvents();
  renderAnimationEventsTab();
}

/**
 * Shows a custom confirm modal with Cinema Dark styling
 * @param {string} title
 * @param {string} message
 * @param {Function} onConfirm
 */
function showConfirm(title, message, onConfirm, okLabel = 'Clear All') {
  const overlay = document.getElementById('custom-confirm-modal');
  if (!overlay) return;

  const titleEl = overlay.querySelector('#custom-confirm-title');
  const messageEl = overlay.querySelector('#custom-confirm-message');
  const btnCancel = overlay.querySelector('#custom-confirm-btn-cancel');
  const btnOk = overlay.querySelector('#custom-confirm-btn-ok');

  if (titleEl) titleEl.textContent = title;
  if (messageEl) messageEl.textContent = message;
  if (btnOk) btnOk.textContent = okLabel;

  // Show the modal
  overlay.classList.add('active');

  // Cleanup to avoid multiple listeners stacking
  const cleanup = () => {
    overlay.classList.remove('active');
    btnCancel.replaceWith(btnCancel.cloneNode(true));
    btnOk.replaceWith(btnOk.cloneNode(true));
  };

  // Bind fresh events
  const newCancel = overlay.querySelector('#custom-confirm-btn-cancel');
  const newOk = overlay.querySelector('#custom-confirm-btn-ok');

  newCancel.addEventListener('click', cleanup);
  newOk.addEventListener('click', () => {
    cleanup();
    if (typeof onConfirm === 'function') {
      onConfirm();
    }
  });
}

function clearAllAnimations() {
  if (detectedAnimations.length === 0) return;

  showConfirm(
    'Clear All Animations',
    'Are you sure you want to clear all animations from the library? This cannot be undone.',
    () => {
      // The character buffer still embeds the merged clips: exclude them from
      // every later merge and from the GLB export.
      detectedAnimations.forEach(name => deletedAnimationNames.add(name));
      detectedAnimations = [];
      globalThis.BuilderMotion?.forgetAll();

      // Clear all mappings
      Object.keys(animMappings).forEach(key => {
        animMappings[key] = { animName: 'None', from: 0, to: 100, autoMapped: true };
      });
      customAnimations = [];
      animationEvents = {};

      // Remove from BJS animCtrl
      if (activeCharacter) {
        if (activeCharacter.rawAnimationGroups) {
          activeCharacter.rawAnimationGroups.forEach(group => {
            group.stop();
            group.dispose();
          });
          activeCharacter.rawAnimationGroups = [];
        }
        activeCharacter.animCtrl.destroy();
        // Recreate a clean animCtrl with no animation groups
        activeCharacter.animCtrl = new AnimCtrl([], scene);
        activeCharacter.animCtrl.charCtrl = activeCharacter.charCtrl;
        activeCharacter.charCtrl.anim = activeCharacter.animCtrl;

        // Reset skeleton to rest pose (same as auto rig / adjust mode)
        if (scene.skeletons) {
          scene.skeletons.forEach(skel => skel.returnToRest());
        }
      }

      // Clear stored animations GLB buffer as well
      animationsGlbBuffer = null;

      renderAnimationLibrary();
      renderAnimationsMappingTab();
      renderCustomAnimationsTab();
      renderAnimationEventsTab();
      applyAnimationsToController();
      updateExportCode();
      showToast('All animations cleared.');
    }
  );
}
// ═══════════════════════════════════════════════════════════
// SIDEBAR CONTROLS SETUP
// ═══════════════════════════════════════════════════════════
function setupSidebarControls() {
  const bindSlider = (id, configKey, isFloat = true, suffix = '') => {
    const slider = document.getElementById(id);
    const valSpan = document.getElementById(`${id}-val`);
    if (!slider) return;
    slider.addEventListener('input', (e) => {
      let val = isFloat ? parseFloat(e.target.value) : parseInt(e.target.value);
      if (isFloat) {
        val = Math.round(val * 100) / 100; // Limit decimal noise
      }
      physicsConfig[configKey] = val;
      if (valSpan) {
        valSpan.textContent = (isFloat ? val.toFixed(configKey === 'CAM_FOLLOW_DIST' || configKey === 'SPEED_MULTIPLIER' ? 1 : 2) : val) + suffix;
      }
      if (activeCharacter && activeCharacter.charCtrl) {
        activeCharacter.charCtrl[configKey] = val;
        if (configKey === 'CAM_FOLLOW_DIST') {
          const sy = charTransformConfig.SCALE_Y || 1.0;
          activeCharacter.charCtrl._baseCamFollowDist = val / sy;
        }
      }
      updateExportCode();
    });
  };

  bindSlider('slider-grav', 'GRAV');
  bindSlider('slider-jump-pwr', 'JUMP_PWR');
  bindSlider('slider-speed-walk', 'SPD_WALK');
  bindSlider('slider-speed-sprint', 'SPD_SPRINT');
  bindSlider('slider-accel', 'ACCEL');
  bindSlider('slider-decel', 'DECEL');
  bindSlider('slider-rot', 'ROT_SPD');
  bindSlider('slider-speed-mult', 'SPEED_MULTIPLIER', true, 'x');
  bindSlider('slider-cam-dist', 'CAM_FOLLOW_DIST', true, 'm');
  bindSlider('slider-fov-max', 'DYNAMIC_FOV_MAX');
  bindSlider('slider-cam-tilt', 'CAM_TILT_AMOUNT');

  const camPitchSlider = document.getElementById('slider-cam-pitch');
  const camPitchVal = document.getElementById('slider-cam-pitch-val');
  if (camPitchSlider) {
    camPitchSlider.addEventListener('input', (e) => {
      const deg = Math.round(parseFloat(e.target.value));
      const rad = deg * Math.PI / 180;
      physicsConfig.CAM_FOLLOW_PITCH = rad;
      if (camPitchVal) camPitchVal.textContent = deg + '°';
      if (activeCharacter && activeCharacter.charCtrl) activeCharacter.charCtrl.CAM_FOLLOW_PITCH = rad;
      updateExportCode();
    });
  }

  const bindCheckbox = (id, configKey) => {
    const cb = document.getElementById(id);
    if (!cb) return;
    cb.addEventListener('change', (e) => {
      physicsConfig[configKey] = e.target.checked;
      if (activeCharacter && activeCharacter.charCtrl) {
        if (configKey === 'PLAY_PARTICLES') {
          activeCharacter.charCtrl.playParticles(e.target.checked);
        } else {
          activeCharacter.charCtrl[configKey] = e.target.checked;
        }
      }
      updateExportCode();
    });
  };

  bindCheckbox('toggle-cam-follow-lock', 'CAM_FOLLOW_LOCK');
  bindCheckbox('toggle-cam-lock-pitch', 'CAM_LOCK_PITCH');
  bindCheckbox('toggle-head-look', 'HEAD_LOOK');
  bindCheckbox('toggle-stride-matching', 'STRIDE_MATCHING');
  bindCheckbox('toggle-upper-body-actions', 'UPPER_BODY_ACTIONS');
  bindCheckbox('toggle-joystick-lock-x', 'JOYSTICK_LOCK_X');
  bindCheckbox('toggle-dynamic-fov', 'DYNAMIC_FOV');
  bindCheckbox('toggle-cam-tilt', 'CAM_TILT');
  bindCheckbox('toggle-double-jump', 'DOUBLE_JUMP_ENABLED');
  bindCheckbox('toggle-air-control', 'AIR_CONTROL');
  const particlesEl = document.getElementById('toggle-particles');
  if (particlesEl) {
    particlesEl.addEventListener('change', (e) => {
      if (!isServerAvailable) { e.target.checked = false; return; }
      physicsConfig.PLAY_PARTICLES = e.target.checked;
      activeCharacter?.charCtrl?.playParticles(e.target.checked);
      updateExportCode();
    });
  }

  // Add custom animation
  document.getElementById('btn-add-custom-anim').addEventListener('click', () => {
    customAnimations.push({ name: 'CUSTOM_ACTION_' + (customAnimations.length + 1), animName: detectedAnimations[0] || 'None', keyTrigger: [] });
    renderCustomAnimationsTab();
    renderAnimationEventsTab();
  });

  // Single animation add button
  const btnAddSingle = document.getElementById('btn-add-single-anim');
  const singleInput = document.getElementById('single-anim-file-input');
  if (btnAddSingle && singleInput) {
    btnAddSingle.addEventListener('click', (e) => {
      e.stopPropagation();
      singleInput.click();
    });
    singleInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) {
        if (!isServerAvailable && !/\.glb$/i.test(file.name)) {
          showToast('Offline mode only supports .glb files. Start the server to convert .fbx.', true);
        } else {
          addSingleAnimationFile(file);
        }
      }
      singleInput.value = '';
    });
  }

  // Clear character button
  const btnClearChar = document.getElementById('btn-clear-character');
  if (btnClearChar) btnClearChar.addEventListener('click', clearCharacter);

  // Clear all animations button
  const btnClearAllAnims = document.getElementById('btn-clear-all-anims');
  if (btnClearAllAnims) btnClearAllAnims.addEventListener('click', () => {
    clearAllAnimations();
  });

  document.querySelectorAll('.test-action[data-test-action]').forEach(btn => {
    btn.addEventListener('click', () => runControllerTestAction(btn.dataset.testAction));
  });
  document.querySelectorAll('.scenario-chip[data-test-scenario]').forEach(btn => {
    btn.addEventListener('click', () => applyTestScenario(btn.dataset.testScenario));
  });
  startTestLabMetrics();

  const healthPanel = document.getElementById('skeleton-health');
  if (healthPanel) {
    healthPanel.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-health-action]');
      if (!btn) return;
      handleHealthAction(btn.dataset.healthAction);
    });
  }

  // Download
  document.getElementById('btn-download').addEventListener('click', downloadControllerFile);
  document.getElementById('btn-download-package')?.addEventListener('click', downloadExportPackage);
  document.getElementById('btn-download-preset')?.addEventListener('click', downloadPresetFile);
  document.getElementById('btn-loading-cancel')?.addEventListener('click', cancelActiveServerJob);
  document.querySelector('.tab-btn[data-tab="export"]')?.addEventListener('click', renderExportChecklist);

  // Download GLB
  const btnDownloadGlb = document.getElementById('btn-download-glb');
  if (btnDownloadGlb) btnDownloadGlb.addEventListener('click', downloadCharacterGlbFile);

  const btnDownloadConfig = document.getElementById('btn-download-config');
  if (btnDownloadConfig) btnDownloadConfig.addEventListener('click', downloadBuilderConfigFile);
  const btnImportConfig = document.getElementById('btn-import-config');
  const configInput = document.getElementById('builder-config-input');
  if (btnImportConfig && configInput) {
    btnImportConfig.addEventListener('click', () => configInput.click());
    configInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (file) await importBuilderConfigFile(file);
      configInput.value = '';
    });
  }

  // Copy Code
  const btnCopy = document.getElementById('btn-copy-code');
  if (btnCopy) {
    btnCopy.addEventListener('click', () => {
      const codeBox = document.getElementById('export-code');
      if (codeBox) {
        navigator.clipboard.writeText(codeBox.value).then(() => {
          showToast('Code configuration copied to clipboard!');
        }).catch(() => showToast('Failed to copy code.', true));
      }
    });
  }

  // Reset All
  const btnReset = document.getElementById('btn-reset-all');
  if (btnReset) {
    btnReset.addEventListener('click', () => showConfirm(
      'Reset All Settings',
      'Restore every key binding, physics value, animation mapping, custom action, event and rig option to its default? The loaded character stays.',
      resetAllBuilderSettings, 'Reset All'));
  }

  function resetAllBuilderSettings() {
    {
      // Every Builder preference, including rig-option and UI keys added later.
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && key.startsWith('builder_')) localStorage.removeItem(key);
      }
      const planSel = document.getElementById('autorig-body-plan');
      const fingerSel = document.getElementById('autorig-finger-count');
      if (planSel) planSel.value = 'auto';
      if (fingerSel) fingerSel.value = 'auto';
      syncAutoRigLayoutHints();

      savedAnimMappings = null;
      animMappings = {};
      activeControllerPreset = 'balanced';
      keyBindings = JSON.parse(JSON.stringify(DEFAULT_KEY_BINDINGS));
      physicsConfig = JSON.parse(JSON.stringify(DEFAULT_PHYSICS_CONFIG));
      customAnimations = [];
      animationEvents = {};

      resetCharacterTransform();

      autoMapAnimations();
      renderAnimationsMappingTab();
      renderCustomAnimationsTab();
      renderAnimationEventsTab();
      renderKeyBindingsUI();
      syncPhysicsConfigToUI();
      renderControllerPresets();

      if (activeCharacter && activeCharacter.charCtrl) {
        activeCharacter.charCtrl.keyBindings = keyBindings;
        Object.keys(physicsConfig).forEach(key => { activeCharacter.charCtrl[key] = physicsConfig[key]; });
      }
      updateExportCode();
      showToast('All configurations reset to defaults!');
    }
  }

  // Export Integration Mode Toggle
  const exportMergedRadio = document.getElementById('export-mode-merged');
  const exportRuntimeRadio = document.getElementById('export-mode-runtime');
  if (exportMergedRadio && exportRuntimeRadio) {
    const inputs = document.querySelectorAll('input[name="export-mode"]');
    inputs.forEach(input => {
      input.addEventListener('change', (e) => {
        exportMergedRadio.classList.toggle('active', e.target.value === 'merged');
        exportRuntimeRadio.classList.toggle('active', e.target.value === 'runtime');
        updateExportCode();
      });
    });
  }

  renderKeyBindingsUI();
  renderControllerPresets();
  injectPhysicsResetButtons();
}

// ═══════════════════════════════════════════════════════════
// PHYSICS RESET BUTTONS
// ═══════════════════════════════════════════════════════════
function injectPhysicsResetButtons() {
  const makeBtn = (onClick) => {
    const btn = document.createElement('button');
    btn.className = 'btn-reset-single';
    btn.title = 'Reset to default';
    btn.textContent = '↺';
    btn.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return btn;
  };
  const wrapWithReset = (valSpan, btn) => {
    const wrap = document.createElement('span');
    wrap.style.cssText = 'display:inline-flex;align-items:center;gap:5px;';
    valSpan.replaceWith(wrap);
    wrap.appendChild(valSpan);
    wrap.appendChild(btn);
  };
  const applySlider = (id, key, suffix = '') => {
    const slider = document.getElementById(id);
    const valSpan = document.getElementById(id + '-val');
    if (!slider || !valSpan) return;
    wrapWithReset(valSpan, makeBtn(() => {
      const def = DEFAULT_PHYSICS_CONFIG[key];
      physicsConfig[key] = def;
      slider.value = def;
      valSpan.textContent = def + suffix;
      if (activeCharacter && activeCharacter.charCtrl) activeCharacter.charCtrl[key] = def;
      updateExportCode();
    }));
  };

  applySlider('slider-grav', 'GRAV');
  applySlider('slider-jump-pwr', 'JUMP_PWR');
  applySlider('slider-speed-walk', 'SPD_WALK');
  applySlider('slider-speed-sprint', 'SPD_SPRINT');
  applySlider('slider-accel', 'ACCEL');
  applySlider('slider-decel', 'DECEL');
  applySlider('slider-rot', 'ROT_SPD');
  applySlider('slider-speed-mult', 'SPEED_MULTIPLIER', 'x');
  applySlider('slider-cam-dist', 'CAM_FOLLOW_DIST', 'm');
  applySlider('slider-fov-max', 'DYNAMIC_FOV_MAX');
  applySlider('slider-cam-tilt', 'CAM_TILT_AMOUNT');

  const camPitchSlider = document.getElementById('slider-cam-pitch');
  const camPitchVal = document.getElementById('slider-cam-pitch-val');
  if (camPitchSlider && camPitchVal) {
    wrapWithReset(camPitchVal, makeBtn(() => {
      const defRad = DEFAULT_PHYSICS_CONFIG.CAM_FOLLOW_PITCH;
      physicsConfig.CAM_FOLLOW_PITCH = defRad;
      const deg = Math.round(defRad * 180 / Math.PI);
      camPitchSlider.value = deg;
      camPitchVal.textContent = deg + '°';
      if (activeCharacter && activeCharacter.charCtrl) activeCharacter.charCtrl.CAM_FOLLOW_PITCH = defRad;
      updateExportCode();
    }));
  }

  const applyCheckbox = (id, key) => {
    const cb = document.getElementById(id);
    if (!cb) return;
    const switchLabel = cb.closest('label');
    if (!switchLabel) return;
    const wrap = document.createElement('span');
    wrap.style.cssText = 'display:inline-flex;align-items:center;gap:5px;';
    switchLabel.replaceWith(wrap);
    wrap.appendChild(switchLabel);
    wrap.appendChild(makeBtn(() => {
      const def = DEFAULT_PHYSICS_CONFIG[key];
      physicsConfig[key] = def;
      cb.checked = def;
      if (activeCharacter && activeCharacter.charCtrl) {
        if (key === 'PLAY_PARTICLES') {
          activeCharacter.charCtrl.playParticles(def);
        } else {
          activeCharacter.charCtrl[key] = def;
        }
      }
      updateExportCode();
    }));
  };

  applyCheckbox('toggle-cam-follow-lock', 'CAM_FOLLOW_LOCK');
  applyCheckbox('toggle-cam-lock-pitch', 'CAM_LOCK_PITCH');
  applyCheckbox('toggle-head-look', 'HEAD_LOOK');
  applyCheckbox('toggle-stride-matching', 'STRIDE_MATCHING');
  applyCheckbox('toggle-upper-body-actions', 'UPPER_BODY_ACTIONS');
  applyCheckbox('toggle-joystick-lock-x', 'JOYSTICK_LOCK_X');
  applyCheckbox('toggle-dynamic-fov', 'DYNAMIC_FOV');
  applyCheckbox('toggle-cam-tilt', 'CAM_TILT');
  applyCheckbox('toggle-double-jump', 'DOUBLE_JUMP_ENABLED');
  applyCheckbox('toggle-air-control', 'AIR_CONTROL');
  applyCheckbox('toggle-particles', 'PLAY_PARTICLES');
}

// ═══════════════════════════════════════════════════════════
// KEY BINDINGS UI
// ═══════════════════════════════════════════════════════════
function renderKeyBindingsUI() {
  const container = document.getElementById('keybindings-list');
  container.innerHTML = '';

  Object.keys(keyBindings).forEach(action => {
    const keys = keyBindings[action];
    const item = document.createElement('div');
    item.className = 'control-group';
    item.innerHTML = `
      <div class="control-label">
        <span>${action.replace(/_/g, ' ')}</span>
        <button class="btn-reset-single" title="Reset to default">↺</button>
      </div>
      <div class="key-catcher" data-action="${action}">
        <div class="key-tags">
          ${keys.map(k => `<span class="key-tag">${k}<span class="remove-key" data-key="${k}" data-action="${action}">×</span></span>`).join('')}
          ${keys.length === 0 ? `<span class="key-catcher-placeholder">Assign keys</span>` : ''}
        </div>
        <span class="key-catcher-status">Press any key...</span>
      </div>
    `;
    container.appendChild(item);

    item.querySelector('.btn-reset-single').addEventListener('click', (e) => {
      e.stopPropagation();
      keyBindings[action] = [...DEFAULT_KEY_BINDINGS[action]];
      if (activeCharacter && activeCharacter.charCtrl) activeCharacter.charCtrl.keyBindings = keyBindings;
      renderKeyBindingsUI();
      updateExportCode();
    });
  });

  bindKeyCatcherEvents();
  renderControlsTooltip();
}

function keyCodeLabel(code) {
  const named = {
    Space: 'Space', ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Ctrl', ControlRight: 'Ctrl',
    AltLeft: 'Alt', AltRight: 'Alt', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Enter: 'Enter', Tab: 'Tab'
  };
  if (named[code]) return named[code];
  return String(code).replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num ');
}

// Custom actions survive a change of character; only those whose clip the
// current one has can be played, listed or exported.
const playableCustomActions = () => customAnimations.filter(c => detectedAnimations.includes(c.animName));

// The viewport cheat-sheet follows the current bindings (it used to stay on
// the defaults after remapping).
function renderControlsTooltip() {
  const grid = pageElement('controls-grid');
  if (!grid) return;
  const labels = (action) => [...new Set((keyBindings[action] || []).map(keyCodeLabel))].join(' / ') || '—';
  const move = ['MOVE_FORWARD', 'MOVE_LEFT', 'MOVE_BACKWARD', 'MOVE_RIGHT'].map(a => keyCodeLabel(keyBindings[a]?.[0] || '')).join(' ');
  const rows = [
    [move, 'Move character'], [labels('SPRINT'), 'Sprint Toggle'], [labels('CROUCH'), 'Crouch Toggle'],
    [labels('JUMP'), 'Jump / Double Jump'], [labels('ROLL'), 'Dodge Roll'], [labels('PUNCH'), 'Attack Punch'],
    [labels('SPELL'), 'Cast Spell'], [labels('INTERACT'), 'Interact'],
    ...playableCustomActions().filter(c => c.keyTrigger?.length).map(c => [c.keyTrigger.map(keyCodeLabel).join(' / '), c.name.replace(/_/g, ' ').toLowerCase()]),
  ];
  grid.innerHTML = rows.map(([keys, text]) => `<span class="key-cap">${escapeHtml(keys)}</span><span>${escapeHtml(text)}</span>`).join('');
}

// Basic mode hides expert controls (posture sliders, pivot axes, bone tree,
// config files). The toggle is remembered per browser.
function setupInterfaceMode() {
  const toggle = document.getElementById('toggle-advanced-mode');
  const apply = (advanced) => {
    document.body.classList.toggle('basic-mode', !advanced);
    if (toggle) toggle.checked = advanced;
  };
  apply(localStorage.getItem('builder_ui_advanced') === '1');
  toggle?.addEventListener('change', () => {
    localStorage.setItem('builder_ui_advanced', toggle.checked ? '1' : '0');
    apply(toggle.checked);
  });
}

// Key catcher
let activeCatcherAction = null;

function bindKeyCatcherEvents() {
  const catchers = document.querySelectorAll('.key-catcher');
  catchers.forEach(catcher => {
    catcher.addEventListener('click', (e) => {
      if (e.target.classList.contains('remove-key')) {
        const action = e.target.dataset.action;
        const key = e.target.dataset.key;
        if (action.startsWith('CUSTOM_')) {
          const index = parseInt(action.split('_')[1]);
          customAnimations[index].keyTrigger = customAnimations[index].keyTrigger.filter(k => k !== key);
          renderCustomAnimationsTab();
        } else {
          keyBindings[action] = keyBindings[action].filter(k => k !== key);
          renderKeyBindingsUI();
        }
        if (activeCharacter && activeCharacter.charCtrl) activeCharacter.charCtrl.keyBindings = keyBindings;
        updateExportCode();
        return;
      }
      if (activeCatcherAction) document.querySelectorAll('.key-catcher').forEach(c => c.classList.remove('capturing'));
      activeCatcherAction = catcher.dataset.action;
      catcher.classList.add('capturing');
    });
  });
}

window.addEventListener('keydown', (e) => {
  if (!activeCatcherAction) return;
  e.preventDefault();
  const key = e.code;

  if (activeCatcherAction.startsWith('CUSTOM_')) {
    const index = parseInt(activeCatcherAction.split('_')[1]);
    if (!customAnimations[index].keyTrigger.includes(key)) customAnimations[index].keyTrigger.push(key);
    renderCustomAnimationsTab();
  } else {
    if (!keyBindings[activeCatcherAction].includes(key)) keyBindings[activeCatcherAction].push(key);
    renderKeyBindingsUI();
  }

  if (activeCharacter && activeCharacter.charCtrl) {
    activeCharacter.charCtrl.keyBindings = keyBindings;
    applyAnimationsToController();
  }

  document.querySelectorAll('.key-catcher').forEach(c => c.classList.remove('capturing'));
  activeCatcherAction = null;
  updateExportCode();
});

// ═══════════════════════════════════════════════════════════
// DRAG AND DROP
// ═══════════════════════════════════════════════════════════
// Offline only GLB can be read (FBX needs the server converter).
function importableModelFiles(files) {
  const models = files.filter(f => /\.(glb|fbx)$/i.test(f.name));
  const usable = isServerAvailable ? models : models.filter(f => /\.glb$/i.test(f.name));
  if (usable.length < models.length) showToast('Offline mode only supports .glb files. Start the server to convert .fbx.', true);
  else if (!models.length && files.length) showToast('Please import a valid .glb or .fbx file', true);
  return usable;
}

// First file = character, the rest = its animations (merged in order).
async function importCharacterWithAnimations(files) {
  const [character, ...animations] = files;
  await loadCharacterMeshFile(character);
  if (animations.length && characterGlbBuffer) await importAnimationFiles(animations);
}

function chooseDropIntent(names) {
  const dialog = document.getElementById('drop-intent-dialog');
  if (!dialog?.showModal) return Promise.resolve('animations');
  const message = document.getElementById('drop-intent-message');
  if (message) message.textContent = names.length > 1 ? `${names.length} files: ${names.join(', ')}` : names[0];
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue || 'cancel'), { once: true });
    dialog.showModal();
  });
}

function setupDragAndDrop() {
  // Character dropzone (several files: first = character, rest = animations)
  setupDropzone('dropzone-character', 'char-file-input', async (files) => {
    const usable = importableModelFiles(files);
    if (usable.length) await importCharacterWithAnimations(usable);
  });

  // Animations dropzone (any number of files)
  setupDropzone('dropzone-animations', 'anim-file-input', async (files) => {
    const usable = importableModelFiles(files);
    if (usable.length) await importAnimationFiles(usable);
  });

  // Drop anywhere on the viewport: a model, animation files or a saved
  // builder-config.json. With a character loaded, ask what the models are.
  const viewport = document.getElementById('viewport-container');
  if (!viewport) return;
  let depth = 0;
  viewport.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    depth++;
    viewport.classList.add('viewport-dragover');
  });
  viewport.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) viewport.classList.remove('viewport-dragover');
  });
  viewport.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
  viewport.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    viewport.classList.remove('viewport-dragover');
    if (autoRigState) { showToast('Finish or cancel the rig editor before importing files.', true); return; }
    const files = [...(e.dataTransfer?.files || [])];
    const config = files.find(f => /\.json$/i.test(f.name));
    if (config) await importBuilderConfigFile(config);
    const usable = importableModelFiles(files.filter(f => !/\.json$/i.test(f.name)));
    if (!usable.length) return;
    if (!characterGlbBuffer) { await importCharacterWithAnimations(usable); return; }
    const intent = await chooseDropIntent(usable.map(f => f.name));
    if (intent === 'character') await importCharacterWithAnimations(usable);
    else if (intent === 'animations') await importAnimationFiles(usable);
  });
}

function setupDropzone(zoneId, inputId, onFiles) {
  const zone = document.getElementById(zoneId);
  const fileInput = document.getElementById(inputId);
  if (!zone || !fileInput) return;

  zone.setAttribute('role', 'button');
  zone.tabIndex = 0;
  zone.setAttribute('aria-label', zone.textContent.trim().replace(/\s+/g, ' ').slice(0, 160));

  zone.addEventListener('click', () => fileInput.click());
  zone.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); fileInput.click(); }
  });
  fileInput.addEventListener('change', (e) => {
    const files = [...(e.target.files || [])];
    if (files.length) onFiles(files);
    fileInput.value = '';
  });
  zone.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); zone.classList.add('dragover'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    zone.classList.remove('dragover');
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) onFiles(files);
  });
}

// ═══════════════════════════════════════════════════════════
// CODE GENERATOR & EXPORTER
// ═══════════════════════════════════════════════════════════
function jsString(value) {
  return JSON.stringify(String(value));
}

function selectedExportMode() {
  const modeEl = document.querySelector?.('input[name="export-mode"]:checked');
  return modeEl ? modeEl.value : 'merged';
}

// Builder defaults cover the tuned subset; the controller's own defaults fill
// the rest so baked exports never drop newer keys (coyote time, mantle, …).
function fullPhysicsConfig() {
  const base = typeof DEFAULT_CHAR_CONFIG !== 'undefined' && DEFAULT_CHAR_CONFIG?.PHYSICS ? DEFAULT_CHAR_CONFIG.PHYSICS : {};
  return { ...base, ...physicsConfig };
}

function exportCharacterFilename(exportMode) {
  if (exportMode !== 'runtime') return 'character_animated.glb';
  return (characterFilename || 'character.glb').replace(/\.fbx$/i, '.glb');
}

// Everything the runtime needs to reproduce this Builder setup, as data
// (schema bjs-character-preset/v1). Consumed by setupCharacter/createCharacter
// via `preset`, and baked into the downloadable controller as BAKED_PRESET.
function buildCharacterPreset(exportMode = selectedExportMode()) {
  const animations = {};
  STANDARD_ANIM_KEYS.forEach(({ key }) => {
    const m = animMappings[key];
    if (!m) return;
    animations[key] = m.animName === 'None' ? null : { clip: m.animName, from: m.from, to: m.to };
  });
  const mapped = new Set(getAnimationEventTargets().map(t => t.key));
  const events = Object.fromEntries(Object.entries(animationEvents)
    .filter(([key, list]) => mapped.has(key) && Array.isArray(list) && list.length)
    .map(([key, list]) => [key, list.map(({ type, frame, label }) => ({ type, frame, label }))]));
  const character = {
    filename: exportCharacterFilename(exportMode),
    assetsPath: 'assets/',
    capsuleScale: { x: charTransformConfig.SCALE_X, y: charTransformConfig.SCALE_Y, z: charTransformConfig.SCALE_Z },
  };
  if (exportMode === 'runtime') character.animationsFilename = animationsFilename || 'animations.glb';
  const preset = {
    schema: 'bjs-character-preset/v1',
    character,
    keys: keyBindings,
    config: fullPhysicsConfig(),
    animations,
    customActions: playableCustomActions()
      .map(c => ({ name: c.name, clip: c.animName, keys: [...(c.keyTrigger || [])] })),
    animationEvents: events,
  };
  if (Object.keys(boneMapOverrides).length) preset.mergeOptions = { boneMapOverrides: { ...boneMapOverrides } };
  return preset;
}

function indentJson(value, pad) {
  return JSON.stringify(value, null, 2).replace(/\n/g, '\n' + pad);
}

function updateExportCode() {
  savePreferences();
  renderExportChecklist();
  const codeBox = document.getElementById('export-code');
  if (!codeBox) return;
  const preset = buildCharacterPreset();
  codeBox.value = `// 🎮 Character preset exported from the Builder (${preset.character.filename})
// Keys, physics, animation mapping, custom actions and events are data:
// edit them here or re-export from the Builder.
const CHARACTER_PRESET = ${indentJson(preset, '')};

// js/examples/app.js — replace its loadCharacter with:
async function loadCharacter(scene, shadow, camera, usePhysics) {
  return setupCharacter(scene, camera, usePhysics, { shadow, preset: CHARACTER_PRESET });
}

// New project? One call creates physics, capsule, camera follow and input:
// const hero = await createCharacter(scene, { camera, preset: CHARACTER_PRESET });
`;
}

function downloadBlob(blob, filename) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL?.(link.href), 15000);
}

// Offline the browser-retargeted clips live only in the scene (there is no
// glTF serializer here), so the GLB cannot contain them: say so instead of
// silently exporting a character without its animations.
function offlineGlbExportBlocked() {
  if (isServerAvailable || !clientRetargetedAnimations) return false;
  showToast('Offline, retargeted animations exist only in this browser tab. Start the server for a merged GLB, or export with Runtime Retargeting (character + animation files).', true, {
    sticky: true,
    action: { label: 'Use Runtime mode', onClick: () => setExportMode('runtime') },
  });
  return true;
}

function setExportMode(mode) {
  const input = document.querySelector?.(`input[name="export-mode"][value="${mode}"]`);
  if (!input) return;
  input.checked = true;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  activateBuilderTab('export');
}

// The merged character GLB (server re-merge from the clean original so the
// current scale, posture, bone overrides and deleted clips all apply).
async function buildCharacterGlbBuffer() {
  if (!isServerAvailable) return characterGlbBuffer || originalCharacterGlbBuffer;
  const hasAnimBuffer = animationsGlbBuffer && animationsGlbBuffer.byteLength > 0;
  // With an animations buffer: re-merge from the clean original (strip + retarget).
  // Without one: export the CURRENT character buffer (already holds merged
  // animations) and keep them — stripping here would produce a GLB with zero animations.
  const baseBuffer = hasAnimBuffer
    ? (originalCharacterGlbBuffer || characterGlbBuffer)
    : (characterGlbBuffer || originalCharacterGlbBuffer);
  const formData = new FormData();
  formData.append('character', new Blob([baseBuffer], { type: 'model/gltf-binary' }), 'character.glb');
  if (hasAnimBuffer) {
    formData.append('animations', new Blob([animationsGlbBuffer], { type: 'model/gltf-binary' }), 'animations.glb');
  }
  formData.append('options', JSON.stringify(getMergeOptions({ removeExistingAnimations: hasAnimBuffer })));
  const res = await serverFetch('/api/merge', { method: 'POST', body: formData }, { label: 'Building character_animated.glb' });
  if (!res.ok) {
    const errJson = await res.json().catch(() => ({}));
    throw new Error(errJson.error || 'Server error during GLB generation');
  }
  return res.arrayBuffer();
}

async function downloadCharacterGlbFile() {
  if (!originalCharacterGlbBuffer && !characterGlbBuffer) {
    showToast('No character loaded to download!', true);
    return;
  }
  if (offlineGlbExportBlocked()) return;

  showLoading('Generating clean character GLB with active animations...');
  try {
    const resultBuffer = await buildCharacterGlbBuffer();
    downloadBlob(new Blob([resultBuffer], { type: 'model/gltf-binary' }), 'character_animated.glb');
    hideLoading();
    showToast('Downloaded character_animated.glb!');
  } catch (err) {
    hideLoading();
    if (isUserCancel(err)) { showToast('Export cancelled.'); return; }
    console.error(err);
    showToast('Failed to download character GLB: ' + err.message, true);
  }
}

function downloadPresetFile() {
  const preset = buildCharacterPreset();
  downloadBlob(new Blob([JSON.stringify(preset, null, 2)], { type: 'application/json' }), 'character.preset.json');
  showToast('Downloaded character.preset.json!');
}

// ── Minimal ZIP writer (stored entries, no compression) ─────────────────────
// GLBs are already binary-packed; storing keeps the writer tiny and exact.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function createZipBlob(entries, date = new Date()) {
  const encoder = new TextEncoder();
  const dosTime = ((date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)) & 0xFFFF;
  const dosDate = (((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xFFFF;
  const parts = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : new Uint8Array(entry.data);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    parts.push(local.buffer, name, data);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint16(12, dosTime, true);
    dir.setUint16(14, dosDate, true);
    dir.setUint32(16, crc, true);
    dir.setUint32(20, data.length, true);
    dir.setUint32(24, data.length, true);
    dir.setUint16(28, name.length, true);
    dir.setUint32(42, offset, true);
    central.push(dir.buffer, name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

// custom-character-controller.js: the runtime with this setup baked in. The
// preset replaces the `const BAKED_PRESET = null;` line (both setupCharacter
// paths apply it); DEFAULT_CHAR_CONFIG also carries keys/physics for code that
// constructs CharCtrl directly.
async function buildBakedControllerSource() {
  const response = await fetch('js/character-controller.js?t=' + Date.now());
  if (!response.ok) throw new Error('Could not load original character-controller.js base.');
  let sourceText = await response.text();
  const preset = buildCharacterPreset();

  const configMatch = sourceText.match(/const DEFAULT_CHAR_CONFIG = \{[\s\S]*?\n\};/);
  if (configMatch) {
    sourceText = sourceText.replace(configMatch[0], () => `const DEFAULT_CHAR_CONFIG = {
  KEYS: ${indentJson(keyBindings, '  ')},
  PHYSICS: ${indentJson(fullPhysicsConfig(), '  ')},
  TOUCH: {
    zoneId: 'joystick-zone', ringId: 'joystick-ring', knobId: 'joystick-knob',
    buttons: { 'btn-sprint': 'ShiftLeft', 'btn-jump': 'Space', 'btn-roll': 'KeyR', 'btn-crouch': 'ControlLeft', 'btn-act': 'KeyF', 'btn-spell': 'KeyE' }
  }
};`);
  }

  if (/^const BAKED_PRESET = null;/m.test(sourceText)) {
    return sourceText.replace(/^const BAKED_PRESET = null;.*$/m,
      () => `const BAKED_PRESET = ${JSON.stringify(preset, null, 2)}; // baked by the Builder`);
  }

  // Older runtimes without presets: inject the mapping code after the hook comment.
  const setupHookMatch = sourceText.match(/\/\/ Allow custom remapping of animations\/controls or extra setup from app/);
  if (setupHookMatch) {
    let mappingInjection = `// Custom Exporter Animations Remappings\n`;
    Object.keys(animMappings).forEach(key => {
      const m = animMappings[key];
      if (m && m.animName !== 'None') {
        mappingInjection += `  const anim_${key} = filteredGroups.find(g => cleanAnimName(g.name) === ${jsString(m.animName)});\n`;
        mappingInjection += `  if (anim_${key}) { animCtrl.setAnimation(${jsString(key)}, anim_${key}); animCtrl.setAnimationRanges(${jsString(key)}, ${m.from}, ${m.to}); }\n`;
      }
    });
    customAnimations.forEach(cust => {
      if (cust.animName !== 'None') {
        mappingInjection += `  const anim_${cust.name} = filteredGroups.find(g => cleanAnimName(g.name) === ${jsString(cust.animName)});\n`;
        mappingInjection += `  if (anim_${cust.name}) { animCtrl.setAnimation(${jsString(cust.name)}, anim_${cust.name}); }\n`;
        if (cust.keyTrigger.length > 0) mappingInjection += `  charCtrl.keyBindings[${jsString(cust.name)}] = ${JSON.stringify(cust.keyTrigger)};\n`;
      }
    });
    mappingInjection += formatAnimationEventsForExport('  ');
    sourceText = sourceText.replace(setupHookMatch[0], () => mappingInjection + `\n  ` + setupHookMatch[0]);
  }
  return sourceText;
}

async function downloadControllerFile() {
  showLoading('Generating custom character-controller.js…');
  try {
    const sourceText = await buildBakedControllerSource();
    downloadBlob(new Blob([sourceText], { type: 'application/javascript' }), 'custom-character-controller.js');
    hideLoading();
    showToast('Downloaded custom-character-controller.js!');
  } catch (err) {
    console.error(err);
    hideLoading();
    showToast('Failed to generate custom controller file: ' + err.message, true);
  }
}

function exportPackageReadme(preset, exportMode) {
  const files = [`assets/${preset.character.filename}`];
  if (exportMode === 'runtime') files.push(`assets/${preset.character.animationsFilename}`);
  files.push('assets/smoke.png                   Dust under the feet');
  return `BJS Character Controller — exported character
=============================================

Contents
  index.html                         Ready-to-run example (open it through any static web server)
  js/custom-character-controller.js  Controller runtime with this setup baked in
  character.preset.json              The same setup as data (keys, physics, animations, events)
${files.map(f => `  ${f}`).join('\n')}

Run the example
  npx serve .   (or any static server), then open the printed URL.

Use it in your own Babylon.js 9 project
  1. Copy assets/ and js/custom-character-controller.js into your project.
  2. Load babylon.js, babylonjs.loaders and (optional) HavokPhysics, then the controller script.
  3. const hero = await createCharacter(scene, { camera });
     The baked preset maps every animation, key and physics value automatically.
     With the stock controller instead:
       createCharacter(scene, { camera, preset: await (await fetch('character.preset.json')).json() })

Mode: ${exportMode === 'runtime'
      ? 'Runtime retargeting — character and animation files stay separate; animations are retargeted when the page loads.'
      : 'Pre-merged GLB — animations are already retargeted into the character file.'}
`;
}

function exportPackageIndexHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Character Controller</title>
  <style>html, body, canvas { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #0b0b12; }</style>
</head>
<body>
  <canvas id="c"></canvas>
  <script src="https://cdn.babylonjs.com/havok/HavokPhysics_umd.js"></script>
  <script src="https://cdn.babylonjs.com/babylon.js"></script>
  <script src="https://cdn.babylonjs.com/loaders/babylonjs.loaders.min.js"></script>
  <script src="js/custom-character-controller.js"></script>
  <script>
    (async () => {
      const canvas = document.getElementById('c');
      const engine = new BABYLON.Engine(canvas, true);
      const scene = new BABYLON.Scene(engine);
      scene.collisionsEnabled = true;
      scene.clearColor = new BABYLON.Color4(0.04, 0.04, 0.08, 1);
      const light = new BABYLON.HemisphericLight('light', new BABYLON.Vector3(0.3, 1, 0.2), scene);
      light.groundColor = new BABYLON.Color3(0.15, 0.15, 0.22);
      const ground = BABYLON.MeshBuilder.CreateGround('ground', { width: 60, height: 60 }, scene);
      const groundMat = new BABYLON.StandardMaterial('groundMat', scene);
      groundMat.diffuseColor = new BABYLON.Color3(0.22, 0.22, 0.3);
      groundMat.specularColor = BABYLON.Color3.Black();
      ground.material = groundMat;
      ground.checkCollisions = true;
      const camera = new BABYLON.ArcRotateCamera('cam', -Math.PI / 2, 1.1, 8, BABYLON.Vector3.Zero(), scene);
      camera.attachControl(canvas, true);
      const physics = await initPhysics(scene);
      if (physics) new BABYLON.PhysicsAggregate(ground, BABYLON.PhysicsShapeType.BOX, { mass: 0 }, scene);
      // The baked preset (keys, physics, animations, events) applies automatically.
      window.hero = await createCharacter(scene, { camera, physics });
      engine.runRenderLoop(() => scene.render());
      window.addEventListener('resize', () => engine.resize());
    })();
  </script>
</body>
</html>
`;
}

// One download with everything a project needs: model(s), baked controller,
// preset JSON, a runnable index.html and a README.
async function downloadExportPackage() {
  if (!characterGlbBuffer && !originalCharacterGlbBuffer) {
    showToast('Load a character first.', true);
    return;
  }
  const exportMode = selectedExportMode();
  if (exportMode === 'merged' && offlineGlbExportBlocked()) return;
  showLoading('Building export package…');
  try {
    const preset = buildCharacterPreset(exportMode);
    const entries = [];
    if (exportMode === 'runtime') {
      entries.push({ name: `assets/${preset.character.filename}`, data: originalCharacterGlbBuffer || characterGlbBuffer });
      if (animationsGlbBuffer) entries.push({ name: `assets/${preset.character.animationsFilename}`, data: animationsGlbBuffer });
    } else {
      entries.push({ name: `assets/${preset.character.filename}`, data: await buildCharacterGlbBuffer() });
    }
    const dust = await fetch('assets/smoke.png').then(r => (r.ok ? r.arrayBuffer() : null)).catch(() => null);
    if (dust) entries.push({ name: 'assets/smoke.png', data: dust });
    entries.push({ name: 'js/custom-character-controller.js', data: await buildBakedControllerSource() });
    entries.push({ name: 'character.preset.json', data: JSON.stringify(preset, null, 2) });
    entries.push({ name: 'index.html', data: exportPackageIndexHtml() });
    entries.push({ name: 'README.txt', data: exportPackageReadme(preset, exportMode) });
    const base = (characterFilename || 'character').replace(/\.(glb|fbx)$/i, '').replace(/[^\w.-]+/g, '_') || 'character';
    downloadBlob(createZipBlob(entries), `${base}_controller.zip`);
    hideLoading();
    showToast('Downloaded the export package — unzip it and open index.html through a web server.');
  } catch (err) {
    hideLoading();
    if (isUserCancel(err)) { showToast('Export cancelled.'); return; }
    console.error(err);
    showToast('Failed to build the export package: ' + err.message, true);
  }
}

// ── Validate & Export readiness checklist ───────────────────────────────────
function exportChecklistItems() {
  const items = [];
  const hasCharacter = !!(characterGlbBuffer || originalCharacterGlbBuffer);
  items.push(hasCharacter
    ? { status: 'ok', text: `Character loaded — ${characterFilename}` }
    : { status: 'error', text: 'No character loaded', action: 'model', actionLabel: 'Import' });
  if (!hasCharacter) return items;

  const rigged = skeletonInfo ? skeletonInfo.hasSkin !== false : !!(scene?.skeletons?.length);
  if (!rigged) {
    items.push({ status: 'error', text: 'The model has no skeleton — animations cannot play', action: 'autorig', actionLabel: 'Auto-rig' });
  } else if (lastAutoRigReport?.verdict === 'review') {
    items.push({ status: 'warn', text: `Rig built — ${autoRigReviewText(lastAutoRigReport)}`, action: 'autorig', actionLabel: 'Review' });
  } else {
    const health = skeletonInfo?.health;
    const confidence = Number.isFinite(lastAutoRigReport?.confidence) ? ` · rig confidence ${Math.round(lastAutoRigReport.confidence * 100)}%` : '';
    // merge_api scoreStatus: excellent ≥ 88, good ≥ 72, needs-review ≥ 50, blocked.
    const healthy = !health?.status || /^(excellent|good)$/i.test(health.status);
    items.push(healthy
      ? { status: 'ok', text: `Skeleton ready${Number.isFinite(health?.score) ? ` (${health.score}/100)` : ''}${confidence}` }
      : { status: health.status === 'blocked' ? 'error' : 'warn', text: `Skeleton health: ${health.status.replace('-', ' ')}${Number.isFinite(health.score) ? ` (${health.score}/100)` : ''}`, action: 'model', actionLabel: 'Details' });
  }

  const loaded = new Set(detectedAnimations);
  const isMapped = key => {
    const m = animMappings[key];
    return !!m && m.animName !== 'None' && loaded.has(m.animName);
  };
  const core = ['Idle_Loop', 'Walk_Loop', 'Sprint_Loop'];
  const missingCore = core.filter(key => !isMapped(key));
  items.push(missingCore.length
    ? { status: 'error', text: `Missing core animations: ${missingCore.map(k => k.replace('_Loop', '')).join(', ')}`, action: 'animations', actionLabel: 'Map' }
    : { status: 'ok', text: 'Idle, walk and sprint mapped' });
  const optional = STANDARD_ANIM_KEYS.map(k => k.key).filter(key => !core.includes(key));
  const optionalMapped = optional.filter(isMapped).length;
  items.push({
    status: optionalMapped === optional.length ? 'ok' : 'info',
    text: `${optionalMapped}/${optional.length} action animations mapped (jump, roll, crouch, punch, spell, interact)`,
    action: optionalMapped === optional.length ? null : 'animations', actionLabel: 'Map',
  });

  if (!isServerAvailable) {
    items.push(clientRetargetedAnimations
      ? { status: 'warn', text: 'Offline: export with Runtime Retargeting to keep these animations (or start the server for a merged GLB)' }
      : { status: 'info', text: 'Offline: the GLB is exported as loaded (start the server to bake scale, posture and retargeting)' });
  }
  return items;
}

function renderExportChecklist() {
  const list = pageElement('export-checklist');
  if (!list) return;
  const icons = { ok: '✓', warn: '!', error: '✕', info: 'i' };
  const items = exportChecklistItems();
  list.innerHTML = items.map(item => `<li class="export-check export-check-${item.status}">
      <span class="export-check-icon" aria-hidden="true">${icons[item.status]}</span>
      <span class="export-check-text">${escapeHtml(item.text)}</span>
      ${item.action ? `<button type="button" class="export-check-action" data-check-action="${item.action}">${escapeHtml(item.actionLabel || 'Fix')}</button>` : ''}
    </li>`).join('');
  list.querySelectorAll('[data-check-action]').forEach(btn => btn.addEventListener('click', () => {
    const action = btn.dataset.checkAction;
    if (action === 'autorig') { activateBuilderTab('model'); startAutoRigAdjust(); }
    else activateBuilderTab(action);
  }));
  const summary = pageElement('export-checklist-summary');
  if (summary) {
    const blocking = items.filter(i => i.status === 'error').length;
    const warnings = items.filter(i => i.status === 'warn').length;
    summary.textContent = blocking ? `${blocking} issue${blocking > 1 ? 's' : ''} to fix before export`
      : warnings ? `Ready — ${warnings} thing${warnings > 1 ? 's' : ''} worth a look` : 'Ready to export';
    summary.dataset.status = blocking ? 'error' : warnings ? 'warn' : 'ok';
  }
}

function downloadBuilderConfigFile() {
  const config = {
    schema: 'bjs-character-controller-builder/v2',
    exportedAt: new Date().toISOString(),
    includesAssets: false,
    controllerPreset: activeControllerPreset,
    character: {
      hasCharacter: !!characterGlbBuffer,
      skeleton: skeletonInfo ? {
        hasSkin: skeletonInfo.hasSkin,
        boneCount: skeletonInfo.boneCount,
        rootBones: skeletonInfo.rootBones,
        skeletonType: skeletonInfo.skeletonType,
        poseStyle: skeletonInfo.poseStyle,
        health: skeletonInfo.health ? {
          score: skeletonInfo.health.score,
          status: skeletonInfo.health.status,
          coverage: skeletonInfo.health.coverage,
          metrics: skeletonInfo.health.metrics,
          missingBones: skeletonInfo.health.missingBones,
        } : null,
      } : null,
    },
    transforms: charTransformConfig,
    rigging: { boneMapOverrides: { ...boneMapOverrides } },
    keys: keyBindings,
    physics: physicsConfig,
    animations: {
      detected: detectedAnimations,
      standardMappings: animMappings,
      customActions: customAnimations,
      events: animationEvents,
      ...(globalThis.BuilderMotion?.recipes().length ? { generated: globalThis.BuilderMotion.recipes() } : {}),
    },
  };

  const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'builder-config.json';
  link.click();
  showToast('Downloaded builder-config.json!');
}

const IMPORT_LIMITS = {
  GRAV: [0, 200], JUMP_PWR: [0, 100], SPD_WALK: [0, 100], SPD_JOG: [0, 100], SPD_SPRINT: [0, 100],
  SPD_CROUCH: [0, 100], SPD_CROUCH_RUN: [0, 100], ACCEL: [0, 500], DECEL: [0, 500], ROT_SPD: [0, 500],
  DYNAMIC_FOV_MAX: [0, 1], CAM_TILT_AMOUNT: [0, 1.5], CAM_FOLLOW_PITCH: [0.05, 3.09], CAM_FOLLOW_DIST: [0.1, 100],
  SPEED_MULTIPLIER: [0.05, 10], COYOTE_TIME: [0, 2], JUMP_BUFFER: [0, 2], JUMP_CUT_MULT: [1, 10],
  SCALE_X: [0.001, 100], SCALE_Y: [0.001, 100], SCALE_Z: [0.001, 100], SCALE_UNIFORM: [0.001, 100],
  PIVOT_X: [-1000, 1000], PIVOT_Y: [-1000, 1000], PIVOT_Z: [-1000, 1000],
  ARM_SPREAD_ANGLE: [-180, 180], ARM_SPLAY_ANGLE: [-180, 180], SHOULDER_RAISE_ANGLE: [-180, 180],
  LEG_SPREAD_ANGLE: [-180, 180], SPINE_STRAIGHTEN_ANGLE: [-180, 180], HIPS_TILT_ANGLE: [-180, 180], HANDS_OPEN_CLOSE: [-180, 180],
};

function normalizeImportedRecord(value, defaults, warnings, label) {
  const result = { ...defaults };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const key of Object.keys(defaults)) {
    if (!(key in value)) continue;
    const expected = typeof defaults[key];
    const incoming = value[key];
    if (expected === 'boolean') {
      if (typeof incoming === 'boolean') result[key] = incoming;
      else warnings.push(`${label}.${key} must be boolean`);
    } else if (expected === 'number') {
      if (typeof incoming !== 'number' || !Number.isFinite(incoming)) {
        warnings.push(`${label}.${key} must be a finite number`);
        continue;
      }
      const [min, max] = IMPORT_LIMITS[key] || [-1e6, 1e6];
      const clamped = Math.max(min, Math.min(max, incoming));
      if (clamped !== incoming) warnings.push(`${label}.${key} was clamped to ${clamped}`);
      result[key] = clamped;
    } else if (typeof incoming === expected) {
      result[key] = incoming;
    }
  }
  return result;
}

function normalizeImportedKeys(value, warnings) {
  const result = { ...DEFAULT_KEY_BINDINGS };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [action, bindings] of Object.entries(value)) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(action)) {
      warnings.push(`Invalid action name: ${action}`);
      continue;
    }
    const list = Array.isArray(bindings) ? bindings : [bindings];
    const valid = list.filter(code => typeof code === 'string' && /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(code)).slice(0, 8);
    if (valid.length) result[action] = valid;
    else warnings.push(`No valid key bindings for ${action}`);
  }
  return result;
}

function normalizeImportedAnimationMappings(value) {
  const result = {};
  if (!value || typeof value !== 'object') return result;
  STANDARD_ANIM_KEYS.forEach(stdKey => {
    const incoming = value[stdKey.key];
    if (!incoming || typeof incoming !== 'object') return;
    const animName = typeof incoming.animName === 'string' && incoming.animName
      ? incoming.animName
      : 'None';
    result[stdKey.key] = {
      animName,
      from: Number.isFinite(Number(incoming?.from)) ? Number(incoming.from) : 0,
      to: Number.isFinite(Number(incoming?.to)) ? Number(incoming.to) : 100,
      autoMapped: incoming.autoMapped === true,
      ...(incoming.generated === true ? { generated: true } : {}),
      ...(incoming.ranged === true ? { ranged: true } : {}),
    };
  });
  return result;
}

function normalizeImportedCustomActions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(item => item && typeof item === 'object')
    .map((item, index) => ({
      name: String(item.name || `CUSTOM_ACTION_${index + 1}`).toUpperCase().replace(/[^A-Z0-9_]/g, ''),
      // A clip this character lacks keeps its name: it plays again with one that has it.
      animName: typeof item.animName === 'string' && item.animName ? item.animName : 'None',
      keyTrigger: Array.isArray(item.keyTrigger) ? item.keyTrigger.map(String) : [],
    }));
}

function normalizeImportedAnimationEvents(value) {
  if (!value || typeof value !== 'object') return {};
  const validKeys = new Set([
    ...STANDARD_ANIM_KEYS.map(k => k.key),
    ...customAnimations.map(c => c.name),
  ]);
  const result = {};
  Object.entries(value).forEach(([key, events]) => {
    if (!validKeys.has(key) || !Array.isArray(events)) return;
    const cleaned = events
      .filter(evt => evt && typeof evt === 'object' && Number.isFinite(Number(evt.frame)))
      .map(evt => ({
        type: String(evt.type || 'custom'),
        frame: Number(evt.frame),
        label: String(evt.label || ''),
      }))
      .sort((a, b) => a.frame - b.frame);
    if (cleaned.length) result[key] = cleaned;
  });
  return result;
}

function refreshBuilderAfterConfigImport() {
  syncCharTransformToUI();
  applyLiveTransformations();
  syncPhysicsConfigToUI();
  applyPhysicsConfigToActiveController();
  renderControllerPresets();
  renderAnimationsMappingTab();
  renderCustomAnimationsTab();
  renderAnimationEventsTab();
  renderKeyBindingsUI();
  applyAnimationsToController();
  if (skeletonInfo?.health) renderSkeletonHealth(skeletonInfo.health);
  updateExportCode();
}

async function importBuilderConfigFile(file) {
  try {
    const parsed = JSON.parse(await file.text());
    if (!parsed || typeof parsed !== 'object') throw new Error('Invalid JSON object.');
    const supportedSchemas = new Set(['bjs-character-controller-builder/v1', 'bjs-character-controller-builder/v2']);
    if (parsed.schema && !supportedSchemas.has(parsed.schema)) {
      throw new Error(`Unsupported config schema: ${parsed.schema}`);
    }
    const warnings = [];

    if (parsed.controllerPreset && CONTROLLER_PRESETS.some(p => p.id === parsed.controllerPreset)) {
      activeControllerPreset = parsed.controllerPreset;
    }
    if (parsed.physics && typeof parsed.physics === 'object') {
      physicsConfig = normalizeImportedRecord(parsed.physics, DEFAULT_PHYSICS_CONFIG, warnings, 'physics');
    }
    if (parsed.keys && typeof parsed.keys === 'object') {
      keyBindings = normalizeImportedKeys(parsed.keys, warnings);
    }
    if (parsed.transforms && typeof parsed.transforms === 'object') {
      charTransformConfig = normalizeImportedRecord(parsed.transforms, DEFAULT_CHAR_TRANSFORM, warnings, 'transforms');
    }
    boneMapOverrides = {};
    if (parsed.rigging?.boneMapOverrides && typeof parsed.rigging.boneMapOverrides === 'object') {
      for (const [canonical, nodeName] of Object.entries(parsed.rigging.boneMapOverrides)) {
        if (typeof canonical === 'string' && typeof nodeName === 'string' && canonical && nodeName) {
          boneMapOverrides[canonical] = nodeName;
        }
      }
    }
    preserveBoneOverridesOnNextImport = !characterGlbBuffer && Object.keys(boneMapOverrides).length > 0;

    const importedAnimations = parsed.animations || {};
    animMappings = normalizeImportedAnimationMappings(importedAnimations.standardMappings);
    savedAnimMappings = null;
    customAnimations = normalizeImportedCustomActions(importedAnimations.customActions);
    animationEvents = normalizeImportedAnimationEvents(importedAnimations.events);

    const generated = Array.isArray(importedAnimations.generated) ? importedAnimations.generated
      .filter(g => g && typeof g.name === 'string' && g.name.length <= 80 && Array.isArray(g.request?.steps) && g.request.steps.length <= 24).slice(0, 200) : [];
    if (generated.length) await globalThis.BuilderMotion?.regenerate(generated);
    autoMapAnimations();
    refreshBuilderAfterConfigImport();
    showToast(warnings.length ? `Imported ${file.name} with ${warnings.length} corrected field(s)` : `Imported ${file.name}`);
    if (warnings.length) console.warn('[builder-config] corrected fields:', warnings);
  } catch (err) {
    console.error('[builder-config] import failed:', err);
    showToast('Config import failed: ' + err.message, true);
  }
}

