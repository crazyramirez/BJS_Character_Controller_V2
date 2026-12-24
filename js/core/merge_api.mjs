/**
 * merge_api.mjs
 * 
 * Canonical GLB analysis and retargeting implementation, shared by the worker,
 * development server, desktop app tests and merge_animations.mjs CLI.
 */

import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { mergeDocuments, prune, unpartition, draco as dracoCompress, resample } from '@gltf-transform/functions';
import draco3d from 'draco3dgltf';
import { inferNumberedHumanoid } from './rig_topology.mjs';

// ============================================================================
// CONFIGURATION DEFAULTS (can be overridden per-call via options)
// ============================================================================
const DEFAULTS = {
  SKELETON_SOURCE: 'character',
  IGNORE_SCALE: true,
  IGNORE_NON_ROOT_TRANSLATION: true,
  // Manual per-bone rotation offsets (degrees). Override for fine-tuning.
  // ARM_SPREAD_ANGLE / LEG_SPREAD_ANGLE are now only used as manual overrides.
  // Set ARM_SPREAD_ANGLE to a non-zero value to manually override auto A-pose correction.
  ARM_SPREAD_ANGLE: 0,
  ARM_SPLAY_ANGLE: 0,
  // Clavicle-only up/down rotation (shoulder shrug). Positive raises shoulders.
  SHOULDER_RAISE_ANGLE: 0,
  LEG_SPREAD_ANGLE: 0,
  SPINE_STRAIGHTEN_ANGLE: 0,
  HIPS_TILT_ANGLE: 0,
  POSE_OFFSETS: {},
  COMPRESS_OUTPUT: true,
  // A-pose correction is disabled: the world-space change-of-basis C = inv(Wchar)·Wanim
  // already handles A-pose (and any other baked coordinate frame) correctly on its own.
  // Enabling this can corrupt the C matrix for characters re-exported from BabylonJS.
  AUTO_APOSE_CORRECTION: false,
  APOSE_THRESHOLD_DEG: 15,
  // BabylonJS 9 AnimatorAvatar parity (see doc.babylonjs.com animationRetargeting):
  // FIX_ROOT_POSITION  — scale root translation by the leg-length ratio of the rigs.
  // FIX_GROUND_REFERENCE — hips height correction from the feet: true/'clip'
  //   grounds clips that touch the floor (constant offset per clip); 'frame'
  //   matches the source clearance every frame (BJS behaviour); false = off.
  // GROUND_CONTACT_TOLERANCE — source lowest-joint height (in leg lengths)
  //   below which a clip counts as touching the ground.
  // FIX_ANIMATIONS — hemisphere-continuous quaternions + orthogonal-key repair.
  FIX_ROOT_POSITION: true,
  FIX_GROUND_REFERENCE: true,
  GROUND_CONTACT_TOLERANCE: 0.12,
  FIX_ANIMATIONS: true,
};

/// ── Bone name mapping ──────────────────────────────────────────────────────
//
// Each key is a canonical Mixamo-normalized bone name.
// Each value is a list of aliases from other skeleton conventions.
// Conventions covered:
//   UE5 (Mannequin/MetaHuman): upperarm_l, lowerarm_l, thigh_l, calf_l ...
//   Unity Humanoid:            leftupperarm, leftlowerarm, leftshoulder ...
//   VRM/VRoid (normalized):    leftupperarm, leftupperleg ... (after j_bip strip)
//   Rigify (Blender):          upperarm.l, forearm.l (dots become blanks after normalize)
//   RPM / Generic Mixamo:      leftarm, leftforearm, hips ...
//   3ds Max Biped:             bip001 l upperarm (prefix stripped by normalizeName)
//
const BONE_MAP = {
  // ── Root / Spine ────────────────────────────────────────
  'pelvis': ['hips', 'mixamorig:hips', 'hip', 'root', 'hips_joint', 'pelvis_joint'],
  'spine_01': ['spine', 'mixamorig:spine', 'spine_a', 'spinea', 'lower_back', 'lowerback', 'waist'],
  'spine_02': ['spine1', 'mixamorig:spine1', 'spine_b', 'spineb', 'midspine', 'chest'],
  'spine_03': ['spine2', 'mixamorig:spine2', 'upperchest', 'upper_chest', 'upperspine', 'upperbody'],
  'neck_01': ['neck', 'mixamorig:neck', 'necktwist01', 'necktwist'],
  'neck_02': ['neck1', 'mixamorig:neck1', 'necktwist02'],
  'head': ['head', 'mixamorig:head'],

  // ── Left arm ──────────────────────────────────────────
  //   UE5: clavicle_l    Unity: leftshoulder    Rigify: shoulderl    Biped: lclavicle
  'clavicle_l': ['leftshoulder', 'mixamorig:leftshoulder', 'leftcollar', 'leftclavicle',
    'collar_l', 'l_shoulder', 'shoulder_l', 'shoulderl', 'lclavicle'],
  //   UE5: upperarm_l    Unity: leftupperarm    Rigify: upperarml    Biped: lupperarm
  'upperarm_l': ['leftarm', 'mixamorig:leftarm', 'leftupperarm', 'l_upperarm', 'upperarm_l',
    'upperarml', 'arm_l', 'arml', 'left_arm', 'l_arm', 'lupperarm'],
  //   UE5: lowerarm_l    Unity: leftlowerarm    Rigify: forearml    Biped: lforearm
  'lowerarm_l': ['leftforearm', 'mixamorig:leftforearm', 'leftlowerarm', 'l_lowerarm',
    'lowerarm_l', 'lowerarml', 'forearm_l', 'forearml', 'left_forearm', 'lforearm'],
  'hand_l': ['lefthand', 'mixamorig:lefthand', 'l_hand', 'handl', 'hand_l', 'lhand'],

  // ── Right arm ─────────────────────────────────────────
  //   Biped: rclavicle, rupperarm, rforearm, rhand
  'clavicle_r': ['rightshoulder', 'mixamorig:rightshoulder', 'rightcollar', 'rightclavicle',
    'collar_r', 'r_shoulder', 'shoulder_r', 'shoulderr', 'rclavicle'],
  'upperarm_r': ['rightarm', 'mixamorig:rightarm', 'rightupperarm', 'r_upperarm', 'upperarm_r',
    'upperarmr', 'arm_r', 'armr', 'right_arm', 'r_arm', 'rupperarm'],
  'lowerarm_r': ['rightforearm', 'mixamorig:rightforearm', 'rightlowerarm', 'r_lowerarm',
    'lowerarm_r', 'lowerarmr', 'forearm_r', 'forearmr', 'right_forearm', 'rforearm'],
  'hand_r': ['righthand', 'mixamorig:righthand', 'r_hand', 'handr', 'hand_r', 'rhand'],

  // ── Left leg ──────────────────────────────────────────
  //   UE5: thigh_l       Unity: leftupperleg    Rigify: thighl    Biped: lthigh
  'thigh_l': ['leftupleg', 'mixamorig:leftupleg', 'leftupperleg', 'l_thigh', 'thigh_l',
    'thighl', 'l_upleg', 'leftthigh', 'left_upleg', 'hip_l', 'hipl', 'lthigh', 'l_upperleg', 'upperleg_l', 'l_leg'],
  //   UE5: calf_l        Unity: leftlowerleg    Rigify: shinl    Biped: lcalf
  'calf_l': ['leftleg', 'mixamorig:leftleg', 'leftlowerleg', 'l_calf', 'calf_l',
    'calfl', 'shinl', 'shin_l', 'leftcalf', 'left_leg', 'l_knee', 'lcalf', 'l_lowerleg', 'lowerleg_l'],
  'foot_l': ['leftfoot', 'mixamorig:leftfoot', 'l_foot', 'footl', 'leftankle', 'ankle_l', 'lfoot'],
  'toe_l': ['lefttoebase', 'mixamorig:lefttoebase', 'l_toe', 'toel', 'lefttoe', 'lefttoes', 'ltoe0', 'ltoe', 'l_toebase', 'toebase_l', 'l_toes'],
  'ball_l': ['lefttoebase', 'mixamorig:lefttoebase', 'l_ball', 'balll'],

  // ── Right leg ────────────────────────────────────────
  //   Biped: rthigh, rcalf, rfoot
  'thigh_r': ['rightupleg', 'mixamorig:rightupleg', 'rightupperleg', 'r_thigh', 'thigh_r',
    'thighr', 'r_upleg', 'rightthigh', 'right_upleg', 'hip_r', 'hipr', 'rthigh', 'r_upperleg', 'upperleg_r', 'r_leg'],
  'calf_r': ['rightleg', 'mixamorig:rightleg', 'rightlowerleg', 'r_calf', 'calf_r',
    'calfr', 'shinr', 'shin_r', 'rightcalf', 'right_leg', 'r_knee', 'rcalf', 'r_lowerleg', 'lowerleg_r'],
  'foot_r': ['rightfoot', 'mixamorig:rightfoot', 'r_foot', 'footr', 'rightankle', 'ankle_r', 'rfoot'],
  'toe_r': ['righttoebase', 'mixamorig:righttoebase', 'r_toe', 'toer', 'righttoe', 'righttoes', 'rtoe0', 'rtoe', 'r_toebase', 'toebase_r', 'r_toes'],
  'ball_r': ['righttoebase', 'mixamorig:righttoebase', 'r_ball', 'ballr'],

  // ── Fingers ────────────────────────────────────────────
  'thumb_01_l': ['lefthandthumb1', 'mixamorig:lefthandthumb1', 'thumb1l', 'l_thumb1', 'thumbproximall'],
  'thumb_02_l': ['lefthandthumb2', 'mixamorig:lefthandthumb2', 'thumb2l', 'l_thumb2', 'thumbintermediatel'],
  'thumb_03_l': ['lefthandthumb3', 'mixamorig:lefthandthumb3', 'thumb3l', 'l_thumb3', 'thumbdistall'],
  'index_01_l': ['lefthandindex1', 'mixamorig:lefthandindex1', 'index1l', 'l_index1', 'indexproximall'],
  'index_02_l': ['lefthandindex2', 'mixamorig:lefthandindex2', 'index2l', 'l_index2', 'indexintermediatel'],
  'index_03_l': ['lefthandindex3', 'mixamorig:lefthandindex3', 'index3l', 'l_index3', 'indexdistall'],
  'middle_01_l': ['lefthandmiddle1', 'mixamorig:lefthandmiddle1', 'middle1l', 'l_middle1', 'l_mid1', 'mid1l'],
  'middle_02_l': ['lefthandmiddle2', 'mixamorig:lefthandmiddle2', 'middle2l', 'l_middle2', 'l_mid2', 'mid2l'],
  'middle_03_l': ['lefthandmiddle3', 'mixamorig:lefthandmiddle3', 'middle3l', 'l_middle3', 'l_mid3', 'mid3l'],
  'ring_01_l': ['lefthandring1', 'mixamorig:lefthandring1', 'ring1l', 'l_ring1'],
  'ring_02_l': ['lefthandring2', 'mixamorig:lefthandring2', 'ring2l', 'l_ring2'],
  'ring_03_l': ['lefthandring3', 'mixamorig:lefthandring3', 'ring3l', 'l_ring3'],
  'pinky_01_l': ['lefthandpinky1', 'mixamorig:lefthandpinky1', 'pinky1l', 'l_pinky1', 'littleproximal'],
  'pinky_02_l': ['lefthandpinky2', 'mixamorig:lefthandpinky2', 'pinky2l', 'l_pinky2'],
  'pinky_03_l': ['lefthandpinky3', 'mixamorig:lefthandpinky3', 'pinky3l', 'l_pinky3'],
  'thumb_01_r': ['righthandthumb1', 'mixamorig:righthandthumb1', 'thumb1r', 'r_thumb1'],
  'thumb_02_r': ['righthandthumb2', 'mixamorig:righthandthumb2', 'thumb2r', 'r_thumb2'],
  'thumb_03_r': ['righthandthumb3', 'mixamorig:righthandthumb3', 'thumb3r', 'r_thumb3'],
  'index_01_r': ['righthandindex1', 'mixamorig:righthandindex1', 'index1r', 'r_index1'],
  'index_02_r': ['righthandindex2', 'mixamorig:righthandindex2', 'index2r', 'r_index2'],
  'index_03_r': ['righthandindex3', 'mixamorig:righthandindex3', 'index3r', 'r_index3'],
  'middle_01_r': ['righthandmiddle1', 'mixamorig:righthandmiddle1', 'middle1r', 'r_middle1', 'r_mid1', 'mid1r'],
  'middle_02_r': ['righthandmiddle2', 'mixamorig:righthandmiddle2', 'middle2r', 'r_middle2', 'r_mid2', 'mid2r'],
  'middle_03_r': ['righthandmiddle3', 'mixamorig:righthandmiddle3', 'middle3r', 'r_middle3', 'r_mid3', 'mid3r'],
  'ring_01_r': ['righthandring1', 'mixamorig:righthandring1', 'ring1r', 'r_ring1'],
  'ring_02_r': ['righthandring2', 'mixamorig:righthandring2', 'ring2r', 'r_ring2'],
  'ring_03_r': ['righthandring3', 'mixamorig:righthandring3', 'ring3r', 'r_ring3'],
  'pinky_01_r': ['righthandpinky1', 'mixamorig:righthandpinky1', 'pinky1r', 'r_pinky1'],
  'pinky_02_r': ['righthandpinky2', 'mixamorig:righthandpinky2', 'pinky2r', 'r_pinky2'],
  'pinky_03_r': ['righthandpinky3', 'mixamorig:righthandpinky3', 'pinky3r', 'r_pinky3'],
};

// ── Pure helpers ─────────────────────────────────────────────────────────────

/**
 * Strip trailing numeric suffix added by BJS GLTF importer (e.g. Hips_66 → Hips)
 * Also strips dot-suffixes used in Blender (thigh.L → thighL handled downstream)
 */
function stripBJSSuffix(name) {
  if (!name) return name;
  return name.replace(/_\d+$/, '');
}

// Max angle between a finger bone's own change-of-basis and its hand's before
// the finger is treated as a different convention (per-bone C instead of hand C).
const FINGER_FRAME_DIVERGE_DEG = 12;

/**
 * Canonical bone id: lowercase, remove common rig prefixes and separators.
 * Handles:
 *   - Mixamo:  mixamorig:LeftArm       → leftarm
 *   - UE5:     upperarm_l              → upperarml
 *   - Unity:   LeftUpperArm            → leftupperarm
 *   - VRM:     J_Bip_L_UpperArm        → leftupperarm  (l/r mapped to left/right)
 *   - Rigify:  DEF-upper_arm.L         → upperarml (dots+dashes stripped)
 *   - Biped:   Bip001 L UpperArm       → lupperarm (prefix stripped)
 *   - BJS:     LeftArm_27              → leftarm (numeric suffix stripped first)
 */
/**
 * Like normalizeName but WITHOUT stripping the BJS numeric suffix.
 * Use for BONE_MAP keys/aliases — literals like 'spine_02' or 'neck_01' must
 * NOT have their numeric part removed (stripBJSSuffix would turn 'spine_02' → 'spine').
 */
function aliasNorm(name) {
  if (!name) return '';
  let n = name.toLowerCase();

  // Maya/FBX namespace: 'char01:Hips' → 'hips' (also covers 'mixamorig:Hips')
  if (n.includes(':')) n = n.split(':').pop();

  // VRM center bones: J_Bip_C_Hips → hips
  n = n.replace(/^j_?bip_?c_?/i, '');
  // VRM: J_Bip_L_UpperArm → l_upperarm, J_Bip_R_UpperArm → r_upperarm
  n = n.replace(/^j_?bip_?([lr])_?/i, '$1_');

  // Common rig prefixes to strip  (mixamorig, bip001, def-, valvebiped, cc_base, etc.)
  // NOTE: \b does not work before '_' (underscore is a word char), so prefixes
  // like 'cc_base_l_upperarm' must be matched with an explicit separator class.
  n = n.replace(/^(valvebiped\.?bip\d+|cc_base|mixamorig\d*|armature|char|bip\d+|biped|def|root|gltf_created_\d+)[:_\-. ]+/i, '');

  // Rigify/Blender: .L / .R side suffix → l / r (keep for later)
  n = n.replace(/\.([lr])$/i, '$1');

  // UE5 / generic: side suffix _l / _r at END of token → keep as-is, remove separators next
  // Strip remaining separators so 'upper_arm_l' → 'upperarml'
  n = n.replace(/[:_\-\.\s]/g, '');

  return n;
}

function normalizeName(name) {
  if (!name) return '';
  return aliasNorm(stripBJSSuffix(name));
}

// ── Skeleton type fingerprinting ─────────────────────────────────────────────

/**
 * Known skeleton conventions.
 * Each entry: { id, label, color, signatures }
 * signatures: array of bone-name patterns (lowercased, stripped) that must ALL be present.
 */
const SKELETON_TYPES = [
  {
    id: 'mixamo',
    label: 'Mixamo',
    color: '#f97316',
    // Mixamo uses 'mixamorig:' prefix or clean Mixamo names
    test: (names) =>
      names.some(n => n.includes('mixamorig')) ||
      (names.some(n => n === 'hips' || n === 'hips') &&
        names.some(n => n === 'leftupleg' || n === 'leftarm')),
  },
  {
    id: 'unreal',
    label: 'Unreal Engine',
    color: '#0ea5e9',
    test: (names) =>
      names.some(n => n === 'pelvis') &&
      (names.some(n => n === 'spine01' || n === 'spine_01') ||
        names.some(n => n === 'thighl' || n === 'thigh_l')),
  },
  {
    id: 'unity',
    label: 'Unity Humanoid',
    color: '#6366f1',
    test: (names) =>
      names.some(n => n === 'hips') &&
      (names.some(n => n === 'leftupperleg' || n === 'rightupperleg') ||
        (names.some(n => n === 'leftshoulder') && names.some(n => n === 'spine'))),
  },
  {
    id: 'vrm',
    label: 'VRM / VRoid',
    color: '#a855f7',
    // Test raw names — normalizeName strips the J_Bip prefix that identifies VRM
    testRaw: (names) =>
      names.some(n => n.startsWith('j_bip') || n.startsWith('jbip')) ||
      names.some(n => n.includes('_bip_') || n.includes('vrm')),
  },
  {
    id: 'rpm',
    label: 'Ready Player Me',
    color: '#ec4899',
    test: (names) =>
      names.some(n => n === 'armature' || n === 'avatarroot' || n === 'avatarhead') ||
      (names.some(n => n === 'hips') && names.some(n => n === 'leftshoulder') &&
        names.some(n => n.includes('lefthand') || n === 'lefthandindex1')),
  },
  {
    id: 'rigify',
    label: 'Rigify (Blender)',
    color: '#f59e0b',
    testRaw: (names) => {
      const deformBones = names.filter(n => /(^|[:|])def[-_. ]/i.test(n));
      const hasRigifyLimb = deformBones.some(n => /thigh|upper[_-]?arm/i.test(n));
      const hasRigifyCore = deformBones.some(n => /spine|torso|pelvis/i.test(n));
      return deformBones.length >= 3 && hasRigifyLimb && hasRigifyCore;
    },
  },
  {
    id: 'biped',
    label: 'Biped / 3ds Max',
    color: '#14b8a6',
    // Test raw names (before normalization strips the Bip001 prefix)
    testRaw: (names) =>
      names.some(n => /^bip\d+\s+(pelvis|spine)/i.test(n)),
  },
];

/**
 * Detect skeleton convention from a list of raw bone names.
 * Returns { id, label, color } or a generic unknown entry.
 */
function detectSkeletonType(rawNames) {
  // Normalize for matching (strip BJS suffix + lowercase + remove separators)
  const normed = rawNames.map(n => normalizeName(n));
  const rawLower = rawNames.map(n => (n || '').toLowerCase());

  for (const type of SKELETON_TYPES) {
    const testFn = type.testRaw ? () => type.testRaw(rawLower) : () => type.test(normed);
    if (testFn()) return { id: type.id, label: type.label, color: type.color };
  }

  // Fallback heuristics
  if (normed.some(n => n === 'hips' || n === 'pelvis')) {
    return { id: 'humanoid', label: 'Generic Humanoid', color: '#6ee7b7' };
  }
  if (normed.some(n => n === 'root' || n === 'armature')) {
    return { id: 'custom', label: 'Custom Rig', color: '#9ca3af' };
  }
  return { id: 'unknown', label: 'Unknown Rig', color: '#6b7280' };
}

function vec3Subtract([x1, y1, z1], [x2, y2, z2]) {
  return [x1 - x2, y1 - y2, z1 - z2];
}

function vec3Normalize([x, y, z]) {
  const len = Math.sqrt(x * x + y * y + z * z);
  return len > 0 ? [x / len, y / len, z / len] : [0, 0, 0];
}

function vec3Add([x1, y1, z1], [x2, y2, z2]) {
  return [x1 + x2, y1 + y2, z1 + z2];
}

function detectPoseStyle(doc, charByName, charByNorm) {
  const parentMap = buildParentMap(doc);
  const rotations = new Map();
  const positions = new Map();

  function getTransforms(node) {
    if (rotations.has(node)) return { rot: rotations.get(node), pos: positions.get(node) };

    const localRot = node.getRotation() || [0, 0, 0, 1];
    const localPos = node.getTranslation() || [0, 0, 0];

    const parent = parentMap.get(node);
    if (parent) {
      const parentTransforms = getTransforms(parent);
      const worldRot = qMul(parentTransforms.rot, localRot);
      const worldPos = vec3Add(parentTransforms.pos, rotateVec3(localPos, parentTransforms.rot));
      rotations.set(node, worldRot);
      positions.set(node, worldPos);
      return { rot: worldRot, pos: worldPos };
    } else {
      rotations.set(node, localRot);
      positions.set(node, localPos);
      return { rot: localRot, pos: localPos };
    }
  }

  for (const node of doc.getRoot().listNodes()) {
    getTransforms(node);
  }

  const leftArm = findMatchingBone({ getName: () => 'leftarm' }, charByName, charByNorm);
  const leftForearm = findMatchingBone({ getName: () => 'leftforearm' }, charByName, charByNorm);

  if (!leftArm || !leftForearm) return 'UNKNOWN';

  const posArm = positions.get(leftArm);
  const posForearm = positions.get(leftForearm);

  if (!posArm || !posForearm) return 'UNKNOWN';

  const dir = vec3Normalize(vec3Subtract(posForearm, posArm));
  const yVal = dir[1]; // y component

  if (yVal > -0.22 && yVal < 0.22) {
    return 'T-POSE';
  } else if (yVal <= -0.22 && yVal >= -0.75) {
    return 'A-POSE';
  }
  return 'CUSTOM';
}

function qInvert([x, y, z, w]) { return [-x, -y, -z, w]; }
function qMul([x1, y1, z1, w1], [x2, y2, z2, w2]) {
  return [
    x1 * w2 + w1 * x2 + y1 * z2 - z1 * y2,
    y1 * w2 + w1 * y2 + z1 * x2 - x1 * z2,
    z1 * w2 + w1 * z2 + x1 * y2 - y1 * x2,
    w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
  ];
}
function eulerToQuat(pitch, yaw, roll) {
  const p = (pitch * Math.PI / 180) / 2;
  const y = (yaw * Math.PI / 180) / 2;
  const r = (roll * Math.PI / 180) / 2;
  const sp = Math.sin(p), cp = Math.cos(p);
  const sy = Math.sin(y), cy = Math.cos(y);
  const sr = Math.sin(r), cr = Math.cos(r);
  return [
    sp * cy * cr + cp * sy * sr,
    cp * sy * cr - sp * cy * sr,
    cp * cy * sr + sp * sy * cr,
    cp * cy * cr - sp * sy * sr,
  ];
}
function buildParentMap(doc) {
  const map = new Map();
  for (const node of doc.getRoot().listNodes()) {
    for (const child of node.listChildren()) map.set(child, node);
  }
  return map;
}
function rotateVec3([x, y, z], [qx, qy, qz, qw]) {
  const ix = qw * x + qy * z - qz * y;
  const iy = qw * y + qz * x - qx * z;
  const iz = qw * z + qx * y - qy * x;
  const iw = -qx * x - qy * y - qz * z;
  return [
    ix * qw + iw * -qx + iy * -qz - iz * -qy,
    iy * qw + iw * -qy + iz * -qx - ix * -qz,
    iz * qw + iw * -qz + ix * -qy - iy * -qx,
  ];
}
function transformPoint(m, [x, y, z]) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}
const MAT4_IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function vec3Cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}
function vec3Dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function vec3Length(v) {
  return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
}
function quatNormalize(q) {
  const len = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  return len > 0 ? [q[0] / len, q[1] / len, q[2] / len, q[3] / len] : [0, 0, 0, 1];
}
function quatFromTwoVectors(a, b) {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  if (dot < -0.99999) {
    let axis = vec3Cross(a, [1, 0, 0]);
    if (vec3Length(axis) < 0.0001) {
      axis = vec3Cross(a, [0, 1, 0]);
    }
    axis = vec3Normalize(axis);
    return [axis[0], axis[1], axis[2], 0];
  }
  if (dot > 0.99999) {
    return [0, 0, 0, 1];
  }
  const cross = vec3Cross(a, b);
  const q = [cross[0], cross[1], cross[2], 1 + dot];
  return quatNormalize(q);
}

function adjustToVirtualTPose(doc, charByName, charByNorm, charWorldRots) {
  const parentMap = buildParentMap(doc);
  const rotations = new Map();

  function getTransforms(node) {
    if (rotations.has(node)) return { rot: rotations.get(node) };

    const localRot = node.getRotation() || [0, 0, 0, 1];

    const parent = parentMap.get(node);
    if (parent) {
      const parentTransforms = getTransforms(parent);
      const worldRot = qMul(parentTransforms.rot, localRot);
      rotations.set(node, worldRot);
      return { rot: worldRot };
    } else {
      rotations.set(node, localRot);
      return { rot: localRot };
    }
  }

  // Compute initial world rotations
  for (const node of doc.getRoot().listNodes()) {
    getTransforms(node);
  }

  // Copy initial world rotations
  const worldRotT = new Map();
  for (const node of doc.getRoot().listNodes()) {
    worldRotT.set(node, rotations.get(node) || [0, 0, 0, 1]);
  }

  // Dynamic helper to compute updated world position of any bone
  function getUpdatedWorldPos(node) {
    const parent = parentMap.get(node);
    const localPos = node.getTranslation() || [0, 0, 0];
    if (parent) {
      const parentPos = getUpdatedWorldPos(parent);
      const parentRot = worldRotT.get(parent) || [0, 0, 0, 1];
      return vec3Add(parentPos, rotateVec3(localPos, parentRot));
    } else {
      return localPos;
    }
  }

  // Dynamic helper to compute original world position of any bone (before corrections)
  function getOriginalWorldPos(node) {
    const parent = parentMap.get(node);
    const localPos = node.getTranslation() || [0, 0, 0];
    if (parent) {
      const parentPos = getOriginalWorldPos(parent);
      const parentRot = rotations.get(parent) || [0, 0, 0, 1];
      return vec3Add(parentPos, rotateVec3(localPos, parentRot));
    } else {
      return localPos;
    }
  }

  // Find bones
  const hips = findMatchingBone({ getName: () => 'pelvis' }, charByName, charByNorm);

  const leftArm = findMatchingBone({ getName: () => 'leftarm' }, charByName, charByNorm);
  const leftForearm = findMatchingBone({ getName: () => 'leftforearm' }, charByName, charByNorm);
  let leftHand = findMatchingBone({ getName: () => 'lefthand' }, charByName, charByNorm);
  if (!leftHand && leftForearm) {
    const children = leftForearm.listChildren();
    if (children.length > 0) leftHand = children[0];
  }

  const rightArm = findMatchingBone({ getName: () => 'rightarm' }, charByName, charByNorm);
  const rightForearm = findMatchingBone({ getName: () => 'rightforearm' }, charByName, charByNorm);
  let rightHand = findMatchingBone({ getName: () => 'righthand' }, charByName, charByNorm);
  if (!rightHand && rightForearm) {
    const children = rightForearm.listChildren();
    if (children.length > 0) rightHand = children[0];
  }

  const leftThigh = findMatchingBone({ getName: () => 'thigh_l' }, charByName, charByNorm);
  const leftCalf = findMatchingBone({ getName: () => 'calf_l' }, charByName, charByNorm);
  const leftFoot = findMatchingBone({ getName: () => 'foot_l' }, charByName, charByNorm);
  const leftToe = findMatchingBone({ getName: () => 'toe_l' }, charByName, charByNorm);

  const rightThigh = findMatchingBone({ getName: () => 'thigh_r' }, charByName, charByNorm);
  const rightCalf = findMatchingBone({ getName: () => 'calf_r' }, charByName, charByNorm);
  const rightFoot = findMatchingBone({ getName: () => 'foot_r' }, charByName, charByNorm);
  const rightToe = findMatchingBone({ getName: () => 'toe_r' }, charByName, charByNorm);

  // Helper for recursive descendants list
  function getDescendants(node, list = []) {
    list.push(node);
    for (const child of node.listChildren()) {
      getDescendants(child, list);
    }
    return list;
  }

  // Helper to apply world rotation correction to a node and its descendants
  function applyCorrection(rootNode, qCorr) {
    const descendants = getDescendants(rootNode);
    for (const desc of descendants) {
      const wrot = worldRotT.get(desc) || [0, 0, 0, 1];
      worldRotT.set(desc, qMul(qCorr, wrot));
    }
  }

  // 1. Hips/spine are left at their BIND orientation on purpose. Forcing them
  // to identity broke CC/UE rigs (non-identity joint orients folded the torso)
  // and aligning each segment to vertical re-posed the pelvis (tucked butt,
  // hunched back) on rigs whose hip→waist segment isn't vertical by anatomy.
  // For Mixamo-convention rigs both variants were no-ops anyway — the virtual
  // T-pose only needs to fix the LIMBS (A-pose arms/legs), handled below.

  // 2. Left Arm
  if (leftArm && leftForearm) {
    const pArm = getUpdatedWorldPos(leftArm);
    const pFore = getUpdatedWorldPos(leftForearm);
    const vArm = vec3Normalize(vec3Subtract(pFore, pArm));
    const qAlignArm = quatFromTwoVectors(vArm, [1, 0, 0]);
    applyCorrection(leftArm, qAlignArm);

    // Left Forearm
    const pForeUpdated = getUpdatedWorldPos(leftForearm);
    let pHand = leftHand ? getUpdatedWorldPos(leftHand) : null;
    if (!pHand) {
      const children = leftForearm.listChildren();
      if (children.length > 0) pHand = getUpdatedWorldPos(children[0]);
    }
    if (pHand) {
      const vFore = vec3Normalize(vec3Subtract(pHand, pForeUpdated));
      const qAlignFore = quatFromTwoVectors(vFore, [1, 0, 0]);
      applyCorrection(leftForearm, qAlignFore);
    }
  }

  // 3. Right Arm
  if (rightArm && rightForearm) {
    const pArm = getUpdatedWorldPos(rightArm);
    const pFore = getUpdatedWorldPos(rightForearm);
    const vArm = vec3Normalize(vec3Subtract(pFore, pArm));
    const qAlignArm = quatFromTwoVectors(vArm, [-1, 0, 0]);
    applyCorrection(rightArm, qAlignArm);

    // Right Forearm
    const pForeUpdated = getUpdatedWorldPos(rightForearm);
    let pHand = rightHand ? getUpdatedWorldPos(rightHand) : null;
    if (!pHand) {
      const children = rightForearm.listChildren();
      if (children.length > 0) pHand = getUpdatedWorldPos(children[0]);
    }
    if (pHand) {
      const vFore = vec3Normalize(vec3Subtract(pHand, pForeUpdated));
      const qAlignFore = quatFromTwoVectors(vFore, [-1, 0, 0]);
      applyCorrection(rightForearm, qAlignFore);
    }
  }

  // 4. Left Leg (Thigh -> Calf -> Foot)
  if (leftThigh && leftCalf) {
    const pThigh = getUpdatedWorldPos(leftThigh);
    const pCalf = getUpdatedWorldPos(leftCalf);
    const vThigh = vec3Normalize(vec3Subtract(pCalf, pThigh));
    const qAlignThigh = quatFromTwoVectors(vThigh, [0, -1, 0]);
    applyCorrection(leftThigh, qAlignThigh);

    const pCalfUpdated = getUpdatedWorldPos(leftCalf);
    let pFoot = leftFoot ? getUpdatedWorldPos(leftFoot) : null;
    if (!pFoot) {
      const children = leftCalf.listChildren();
      if (children.length > 0) pFoot = getUpdatedWorldPos(children[0]);
    }
    if (pFoot) {
      const vCalf = vec3Normalize(vec3Subtract(pFoot, pCalfUpdated));
      const qAlignCalf = quatFromTwoVectors(vCalf, [0, -1, 0]);
      applyCorrection(leftCalf, qAlignCalf);
    }
  }

  // 5. Right Leg (Thigh -> Calf -> Foot)
  if (rightThigh && rightCalf) {
    const pThigh = getUpdatedWorldPos(rightThigh);
    const pCalf = getUpdatedWorldPos(rightCalf);
    const vThigh = vec3Normalize(vec3Subtract(pCalf, pThigh));
    const qAlignThigh = quatFromTwoVectors(vThigh, [0, -1, 0]);
    applyCorrection(rightThigh, qAlignThigh);

    const pCalfUpdated = getUpdatedWorldPos(rightCalf);
    let pFoot = rightFoot ? getUpdatedWorldPos(rightFoot) : null;
    if (!pFoot) {
      const children = rightCalf.listChildren();
      if (children.length > 0) pFoot = getUpdatedWorldPos(children[0]);
    }
    if (pFoot) {
      const vCalf = vec3Normalize(vec3Subtract(pFoot, pCalfUpdated));
      const qAlignCalf = quatFromTwoVectors(vCalf, [0, -1, 0]);
      applyCorrection(rightCalf, qAlignCalf);
    }
  }

  // 6. Left & Right Foot (Foot -> Toe) - Symmetric Pitch Averaging
  let leftFootVecNorm = null;
  let rightFootVecNorm = null;

  if (leftFoot) {
    let pToeOrig = leftToe ? getOriginalWorldPos(leftToe) : null;
    if (!pToeOrig) {
      const ch = leftFoot.listChildren();
      if (ch.length > 0) pToeOrig = getOriginalWorldPos(ch[0]);
    }
    if (pToeOrig) {
      const pFootOrig = getOriginalWorldPos(leftFoot);
      const vFootOrig = vec3Subtract(pToeOrig, pFootOrig);
      if (vec3Length(vFootOrig) > 0.001) {
        leftFootVecNorm = vec3Normalize(vFootOrig);
      }
    }
  }

  if (rightFoot) {
    let pToeOrig = rightToe ? getOriginalWorldPos(rightToe) : null;
    if (!pToeOrig) {
      const ch = rightFoot.listChildren();
      if (ch.length > 0) pToeOrig = getOriginalWorldPos(ch[0]);
    }
    if (pToeOrig) {
      const pFootOrig = getOriginalWorldPos(rightFoot);
      const vFootOrig = vec3Subtract(pToeOrig, pFootOrig);
      if (vec3Length(vFootOrig) > 0.001) {
        rightFootVecNorm = vec3Normalize(vFootOrig);
      }
    }
  }

  // Calculate average pitch (Y component) for perfect symmetry
  let avgFootY = 0;
  let countFeet = 0;

  if (leftFootVecNorm) {
    avgFootY += leftFootVecNorm[1];
    countFeet++;
  }
  if (rightFootVecNorm) {
    avgFootY += rightFootVecNorm[1];
    countFeet++;
  }
  if (countFeet > 0) {
    avgFootY /= countFeet;
  }

  if (leftFoot && leftFootVecNorm) {
    const leftZSign = leftFootVecNorm[2] >= 0 ? 1 : -1;
    const vTargetLeft = [
      0,
      avgFootY,
      leftZSign * Math.sqrt(Math.max(0, 1 - avgFootY * avgFootY))
    ];
    const pFoot = getUpdatedWorldPos(leftFoot);
    let pToePos = leftToe ? getUpdatedWorldPos(leftToe) : null;
    if (!pToePos) {
      const ch = leftFoot.listChildren();
      if (ch.length > 0) pToePos = getUpdatedWorldPos(ch[0]);
    }
    if (pToePos) {
      const vFoot = vec3Subtract(pToePos, pFoot);
      const vFootNorm = vec3Normalize(vFoot);
      const qAlignFoot = quatFromTwoVectors(vFootNorm, vTargetLeft);
      applyCorrection(leftFoot, qAlignFoot);
    }
  }

  if (rightFoot && rightFootVecNorm) {
    const rightZSign = rightFootVecNorm[2] >= 0 ? 1 : -1;
    const vTargetRight = [
      0,
      avgFootY,
      rightZSign * Math.sqrt(Math.max(0, 1 - avgFootY * avgFootY))
    ];
    const pFoot = getUpdatedWorldPos(rightFoot);
    let pToePos = rightToe ? getUpdatedWorldPos(rightToe) : null;
    if (!pToePos) {
      const ch = rightFoot.listChildren();
      if (ch.length > 0) pToePos = getUpdatedWorldPos(ch[0]);
    }
    if (pToePos) {
      const vFoot = vec3Subtract(pToePos, pFoot);
      const vFootNorm = vec3Normalize(vFoot);
      const qAlignFoot = quatFromTwoVectors(vFootNorm, vTargetRight);
      applyCorrection(rightFoot, qAlignFoot);
    }
  }

  // Compute local rotations in virtual T-pose
  const localRotT = new Map();
  for (const node of doc.getRoot().listNodes()) {
    const parent = parentMap.get(node);
    const wrot = worldRotT.get(node) || [0, 0, 0, 1];
    if (parent) {
      const pwrot = worldRotT.get(parent) || [0, 0, 0, 1];
      localRotT.set(node, qMul(qInvert(pwrot), wrot));
    } else {
      localRotT.set(node, wrot);
    }
  }

  return { worldRotT, localRotT };
}

function computeWorldRotations(doc) {
  const parentMap = buildParentMap(doc);
  const cache = new Map();
  function get(node) {
    if (cache.has(node)) return cache.get(node);
    const local = node.getRotation() || [0, 0, 0, 1];
    const parent = parentMap.get(node);
    const world = parent ? qMul(get(parent), local) : local;
    cache.set(node, world);
    return world;
  }
  for (const node of doc.getRoot().listNodes()) get(node);
  return cache;
}

function mat4Mul(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = s;
    }
  }
  return out;
}

function worldMatrixOf(node, parentMap, cache) {
  if (cache.has(node)) return cache.get(node);
  const local = node.getMatrix();
  const parent = parentMap.get(node);
  const world = parent ? mat4Mul(worldMatrixOf(parent, parentMap, cache), local) : local;
  cache.set(node, world);
  return world;
}

function computeMeshStats(doc) {
  const parentMap = buildParentMap(doc);
  const cache = new Map();
  // Skinned vertices are authored in skin space; render world = jointWorld·IBM.
  // FBX-sourced exports (UE/Blender/AccuRig) keep skin space Z-up with the
  // up-axis fix on an armature ancestor — identity would measure them lying down.
  const skinPalettes = new Map();
  for (const node of doc.getRoot().listNodes()) {
    const skin = node.getSkin();
    const mesh = node.getMesh();
    if (!skin || !mesh || skinPalettes.has(skin)) continue;
    const joints = skin.listJoints();
    const ibm = skin.getInverseBindMatrices()?.getArray();
    skinPalettes.set(skin, joints.map((joint, i) => mat4Mul(
      worldMatrixOf(joint, parentMap, cache), ibm?.slice(i * 16, i * 16 + 16) || MAT4_IDENTITY)));
  }

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const meshSet = new Set();
  let primitiveCount = 0;
  let vertexCount = 0;

  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    meshSet.add(mesh);
    const palette = skinPalettes.get(node.getSkin());
    const world = worldMatrixOf(node, parentMap, cache);
    for (const prim of mesh.listPrimitives()) {
      primitiveCount++;
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const arr = pos.getArray();
      const influences = [0, 1].map(i => [prim.getAttribute(`JOINTS_${i}`), prim.getAttribute(`WEIGHTS_${i}`)])
        .filter(([j, w]) => j && w);
      vertexCount += arr.length / 3;
      for (let i = 0; i < arr.length; i += 3) {
        const local = [arr[i], arr[i + 1], arr[i + 2]];
        let p = [0, 0, 0], total = 0;
        if (palette) for (const [indices, weights] of influences) {
          const js = indices.getElement(i / 3, []), ws = weights.getElement(i / 3, []);
          for (let j = 0; j < js.length; j++) {
            if (!(ws[j] > 0) || !palette[js[j]]) continue;
            const v = transformPoint(palette[js[j]], local);
            for (let k = 0; k < 3; k++) p[k] += ws[j] * v[k];
            total += ws[j];
          }
        }
        // An unused synthetic root can have a different bind matrix from the
        // deforming joints. Measure the actual weighted palette, not joint 0.
        p = total > 0 ? p.map(v => v / total) : transformPoint(world, local);
        for (let k = 0; k < 3; k++) {
          if (p[k] < min[k]) min[k] = p[k];
          if (p[k] > max[k]) max[k] = p[k];
        }
      }
    }
  }

  const hasBounds = Number.isFinite(min[0]);
  const size = hasBounds ? [max[0] - min[0], max[1] - min[1], max[2] - min[2]] : [0, 0, 0];
  return {
    meshCount: meshSet.size,
    primitiveCount,
    vertexCount,
    bounds: hasBounds ? { min, max, size } : null,
    height: size[1] || 0,
  };
}

// Invert an affine (rotation + translation + scale) column-major 4x4 matrix.
// Handles scaled IBMs (e.g. ×100 from Sketchfab/Blender armature scale) where a
// rigid transpose-based inverse would corrupt both rotation and translation.
function invertRigidMat4(m) {
  const a00 = m[0], a10 = m[1], a20 = m[2];
  const a01 = m[4], a11 = m[5], a21 = m[6];
  const a02 = m[8], a12 = m[9], a22 = m[10];
  const tx = m[12], ty = m[13], tz = m[14];
  const det = a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
  if (!det || !Number.isFinite(det)) {
    // Degenerate matrix — fall back to identity to avoid NaN propagation
    return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  }
  const id = 1 / det;
  const i00 = (a11 * a22 - a12 * a21) * id, i01 = (a02 * a21 - a01 * a22) * id, i02 = (a01 * a12 - a02 * a11) * id;
  const i10 = (a12 * a20 - a10 * a22) * id, i11 = (a00 * a22 - a02 * a20) * id, i12 = (a02 * a10 - a00 * a12) * id;
  const i20 = (a10 * a21 - a11 * a20) * id, i21 = (a01 * a20 - a00 * a21) * id, i22 = (a00 * a11 - a01 * a10) * id;
  return new Float32Array([
    i00, i10, i20, 0,
    i01, i11, i21, 0,
    i02, i12, i22, 0,
    -(i00 * tx + i01 * ty + i02 * tz),
    -(i10 * tx + i11 * ty + i12 * tz),
    -(i20 * tx + i21 * ty + i22 * tz),
    1,
  ]);
}

// Extract rotation quaternion from a column-major 4x4 matrix (Shepperd method).
// Basis columns are normalized first so scaled matrices yield correct rotations.
function mat4RotToQuat(m) {
  const s0 = Math.hypot(m[0], m[1], m[2]) || 1;
  const s1 = Math.hypot(m[4], m[5], m[6]) || 1;
  const s2 = Math.hypot(m[8], m[9], m[10]) || 1;
  const m00 = m[0] / s0, m10 = m[1] / s0, m20 = m[2] / s0;
  const m01 = m[4] / s1, m11 = m[5] / s1, m21 = m[6] / s1;
  const m02 = m[8] / s2, m12 = m[9] / s2, m22 = m[10] / s2;
  const trace = m00 + m11 + m22;
  let x, y, z, w;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s; x = (m21 - m12) * s; y = (m02 - m20) * s; z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s;
  }
  const len = Math.sqrt(x * x + y * y + z * z + w * w);
  return len > 0 ? [x / len, y / len, z / len, w / len] : [0, 0, 0, 1];
}

/**
 * Extract bind pose rotations from skin Inverse Bind Matrices.
 * Returns per-bone local and world bind quaternions derived from IBMs, not node rotations.
 * This correctly handles BJS re-exports where non-T-pose is baked into node rotations.
 *
 * Math: IBM_j = inv(W_j_bind), so W_j_bind = inv(IBM_j).
 * Local bind: L_j = inv(W_parent_bind) * W_j_bind = IBM_parent * inv(IBM_j)
 */
function extractBindPoseFromIBMs(doc) {
  const bindRotByName = new Map();
  const bindWorldByName = new Map();
  const parentMap = buildParentMap(doc);

  for (const skin of doc.getRoot().listSkins()) {
    const joints = skin.listJoints();
    const ibmAcc = skin.getInverseBindMatrices();
    if (!ibmAcc || joints.length === 0) continue;

    const ibmArray = ibmAcc.getArray();
    if (!ibmArray) continue;

    const jointIndex = new Map();
    joints.forEach((j, i) => jointIndex.set(j, i));
    const jointSet = new Set(joints);

    for (let i = 0; i < joints.length; i++) {
      if (i * 16 + 16 > ibmArray.length) break;
      const joint = joints[i];
      const name = joint.getName();
      if (!name) continue;

      const ibm_i = ibmArray.slice(i * 16, i * 16 + 16);
      const W_bind = invertRigidMat4(ibm_i);
      const worldRot = mat4RotToQuat(W_bind);

      const key = name.toLowerCase();
      bindWorldByName.set(key, worldRot);
      const stripped = stripBJSSuffix(name);
      if (stripped !== name) bindWorldByName.set(stripped.toLowerCase(), worldRot);

      // Find nearest ancestor that is also a skin joint
      let parent = parentMap.get(joint);
      while (parent && !jointSet.has(parent)) parent = parentMap.get(parent);

      let localRot;
      if (parent && jointIndex.has(parent)) {
        const pi = jointIndex.get(parent);
        const ibm_p = ibmArray.slice(pi * 16, pi * 16 + 16);
        localRot = mat4RotToQuat(mat4Mul(ibm_p, W_bind));
      } else {
        localRot = worldRot;
      }

      bindRotByName.set(key, localRot);
      if (stripped !== name) bindRotByName.set(stripped.toLowerCase(), localRot);
    }
  }

  return { bindRotByName, bindWorldByName };
}
// Normalized-alias → canonical-key lookup table (built once).
// Maps every BONE_MAP key and alias, in normalized form, to its canonical key.
const NORM_TO_CANON = (() => {
  const map = new Map();
  for (const [key, alts] of Object.entries(BONE_MAP)) {
    const kn = aliasNorm(key);
    if (kn && !map.has(kn)) map.set(kn, key);
    for (const alt of alts) {
      const an = aliasNorm(alt);
      if (an && !map.has(an)) map.set(an, key);
    }
  }
  return map;
})();

/**
 * Canonical role (BONE_MAP key) of a bone name, as used by findMatchingBone.
 * character-controller.js mirrors this for offline retargeting; the test
 * suite keeps both tables identical.
 */
export function canonicalBoneRole(name) {
  if (!name) return null;
  const lo = String(name).toLowerCase();
  if (Object.hasOwn(BONE_MAP, lo)) return lo;
  return NORM_TO_CANON.get(aliasNorm(name)) || NORM_TO_CANON.get(aliasNorm(stripBJSSuffix(name))) || null;
}

export { BONE_MAP };

/** Side tag of a normalized bone name: 'l', 'r' or '' (center/unknown). */
function sideOf(n) {
  if (n.includes('left')) return 'l';
  if (n.includes('right')) return 'r';
  if (/(^|[0-9_])l($|[0-9_])|l$/.test(n)) return 'l';
  if (/(^|[0-9_])r($|[0-9_])|r$/.test(n)) return 'r';
  return '';
}

function findMatchingBone(animNode, charByName, charByNorm) {
  const src = animNode.getName();
  if (!src) return null;
  const lo = src.toLowerCase();
  // Lowercase aliases are also where explicit user overrides are installed;
  // check them first so an exact-case auto match cannot bypass a correction.
  let hit = charByName.explicitOverrides?.get(lo);
  if (hit) return hit;
  if (charByName.inferredCanonical) {
    const canonical = Object.hasOwn(BONE_MAP, lo) ? lo : NORM_TO_CANON.get(aliasNorm(src));
    if (canonical) return charByName.inferredCanonical.get(canonical) || null;
  }

  // A spine1 → spine2 → spine3 chain has no plain Spine. Resolve its
  // anatomical slots before exact-name lookup, which would shift the chest
  // animation down a bone. Require the actual hierarchy, not just names.
  const spine1 = charByNorm.get('spine1'), spine2 = charByNorm.get('spine2');
  const spine3 = charByNorm.get('spine3');
  if (!charByNorm.has('spine') && spine1?.listChildren().includes(spine2) &&
      spine2?.listChildren().includes(spine3)) {
    const slot = { spine: spine1, spine01: spine1, spine1: spine2,
      spine02: spine2, spine2: spine3, spine03: spine3 }[aliasNorm(src)];
    if (slot) return slot;
  }
  hit = charByName.get(lo) || charByName.get(src);
  if (hit) return hit;

  // CC/AccuRig 3-bone spine (Waist→Spine01→Spine02, no spine03): generic
  // matching maps Spine→Spine01, Spine1→Spine02 and DROPS Spine2 — the Mixamo
  // chest bone that carries the clavicles, so crouch/roll lose the chest bend.
  // Shift the chain down one so all three animation spines drive a bone.
  const norm = normalizeName(src);

  // CC/AccuRig pelvis split: Hip (root) → Pelvis (legs) + Waist (spine). Root
  // motion must drive Hip — matching Pelvis would leave the whole torso static.
  if (norm === 'hips' || norm === 'hip' || norm === 'pelvis') {
    const ccHip = charByNorm.get('hip');
    const ccPelvis = charByNorm.get('pelvis');
    if (ccHip && ccPelvis && ccHip.listChildren().includes(ccPelvis)) return ccHip;
  }

  if ((norm === 'spine' || norm === 'spine1' || norm === 'spine2') &&
      charByNorm.has('waist') && charByNorm.has('spine01') &&
      charByNorm.has('spine02') && !charByNorm.has('spine03')) {
    return charByNorm.get({ spine: 'waist', spine1: 'spine01', spine2: 'spine02' }[norm]);
  }

  // Try one candidate name against raw names AND normalized names.
  // aliasNorm (no BJS-suffix strip): candidates are BONE_MAP literals like 'spine_02'
  // whose numeric part is meaningful, not a BJS-appended suffix.
  const tryName = (cand) => {
    let h = charByName.get(cand) || charByName.get(cand.toLowerCase());
    if (h) return h;
    const cn = aliasNorm(cand);
    return cn ? charByNorm.get(cn) || null : null;
  };

  // Resolve ALL candidate canonical keys for this anim bone (direct key, alias
  // membership, normalized alias). Several keys can share an alias (toe_l/ball_l
  // both list 'lefttoebase') — try each until one resolves on the character.
  const canonKeys = [];
  if (BONE_MAP[lo]) canonKeys.push(lo);
  for (const [key, alts] of Object.entries(BONE_MAP)) {
    if (canonKeys.includes(key)) continue;
    if (alts.includes(lo) || (norm && alts.some(a => aliasNorm(a) === norm))) canonKeys.push(key);
  }
  if (norm && NORM_TO_CANON.has(norm) && !canonKeys.includes(NORM_TO_CANON.get(norm))) {
    canonKeys.push(NORM_TO_CANON.get(norm));
  }

  for (const canonKey of canonKeys) {
    hit = tryName(canonKey);
    if (hit) return hit;
    for (const alt of BONE_MAP[canonKey]) {
      hit = tryName(alt);
      if (hit) return hit;
    }
  }

  hit = charByNorm.get(norm);
  if (hit) return hit;

  // Fuzzy suffix fallback — guarded: side must agree, overlap ≥ 4 chars, longest match wins.
  const srcSide = sideOf(norm);
  let best = null, bestLen = 0;
  for (const [n, node] of charByNorm) {
    if (!(norm.endsWith(n) || n.endsWith(norm))) continue;
    const overlap = Math.min(n.length, norm.length);
    if (overlap < 4) continue;
    if (sideOf(n) !== srcSide) continue;
    if (overlap > bestLen) { best = node; bestLen = overlap; }
  }
  if (best) return best;
  // console.log(`[findMatchingBone] Failed to find match for anim bone: "${src}" (normalized: "${norm}")`);
  return null;
}

function applyBoneMapOverrides(doc, overrides, charByName, charByNorm) {
  if (overrides === undefined || overrides === null) return;
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error('boneMapOverrides must be an object keyed by canonical bone role.');
  }
  const nodesByName = new Map();
  for (const node of doc.getRoot().listNodes()) {
    const name = node.getName();
    if (!name) continue;
    if (!nodesByName.has(name)) nodesByName.set(name, []);
    nodesByName.get(name).push(node);
    const sourceName = node.getExtras().bjsSourceName;
    if (sourceName && sourceName !== name) {
      if (!nodesByName.has(sourceName)) nodesByName.set(sourceName, []);
      nodesByName.get(sourceName).push(node);
    }
  }
  for (const [canonical, nodeName] of Object.entries(overrides)) {
    if (!Object.hasOwn(BONE_MAP, canonical)) throw new Error(`Unknown canonical bone override "${canonical}".`);
    if (typeof nodeName !== 'string' || !nodeName) throw new Error(`Bone override "${canonical}" requires a node name.`);
    const candidates = nodesByName.get(nodeName) || nodesByName.get(stripBJSSuffix(nodeName)) || [];
    if (candidates.length !== 1) {
      throw new Error(candidates.length
        ? `Bone override target "${nodeName}" is ambiguous (${candidates.length} nodes share the name).`
        : `Bone override target "${nodeName}" does not exist.`);
    }
    const target = candidates[0];
    charByName.explicitOverrides ||= new Map();
    for (const alias of [canonical, ...BONE_MAP[canonical]]) {
      charByName.explicitOverrides.set(alias.toLowerCase(), target);
      charByName.set(alias, target);
      charByName.set(alias.toLowerCase(), target);
      const norm = aliasNorm(alias);
      if (norm) charByNorm.set(norm, target);
    }
  }
}

/**
 * Extract rest pose from the T-pose animation track (first keyframe per bone).
 * Mixamo GLBs store node.getRotation() as identity — actual T-pose lives in the
 * "T_Pose"/"TPose" animation. Using this gives correct Wanim for C = inv(Wchar)·Wanim.
 * Returns { localByName, worldByName } (keyed by bone name lowercase), or null if no track found.
 */
function extractTPoseRestPose(doc) {
  const tposeAnim = doc.getRoot().listAnimations()
    .find(a => /t[_\-]?pose/i.test(a.getName() || ''));
  if (!tposeAnim) return null;

  const localByName = new Map();
  for (const channel of tposeAnim.listChannels()) {
    if (channel.getTargetPath() !== 'rotation') continue;
    const node = channel.getTargetNode();
    if (!node?.getName()) continue;
    const arr = channel.getSampler()?.getOutput()?.getArray();
    if (!arr || arr.length < 4) continue;
    localByName.set(node.getName().toLowerCase(), [arr[0], arr[1], arr[2], arr[3]]);
  }
  if (localByName.size === 0) return null;

  // Compute world rotations via parent hierarchy.
  // Bones without a T-pose channel fall back to node.getRotation().
  const parentMap = buildParentMap(doc);
  const worldByName = new Map();
  function getWorld(node) {
    const name = node.getName()?.toLowerCase();
    if (name && worldByName.has(name)) return worldByName.get(name);
    const local = (name && localByName.get(name)) || node.getRotation() || [0, 0, 0, 1];
    const parent = parentMap.get(node);
    const world = parent ? qMul(getWorld(parent), local) : local;
    if (name) worldByName.set(name, world);
    return world;
  }
  for (const node of doc.getRoot().listNodes()) getWorld(node);

  return { localByName, worldByName };
}

// Retargeted clips are expressed in a reference pose that may differ from the
// mesh's bind pose (virtual T-pose, IBM orientation, posture offsets). Keep that
// reference with the GLB so a later import, export or Apply Rig does not treat
// the already-corrected keys as unprocessed animation and correct them again.
function animationRetargetPose(doc, animation) {
  const id = animation.getExtras().bjsRetargetPose;
  if (id === undefined) return null;
  const pose = doc.getRoot().getExtras().bjsRetargetPoses?.[id];
  if (!pose || pose.version !== 1 || !pose.nodes || typeof pose.nodes !== 'object') {
    throw new Error(`Animation "${animation.getName()}" is missing its retarget reference pose.`);
  }
  for (const reference of Object.values(pose.nodes)) {
    for (const [key, length] of [['rotation', 4], ['worldRotation', 4], ['translation', 3],
      ['postRotation', 4], ['translationScale', 3]]) {
      const values = reference?.[key];
      if (values === undefined && (key === 'postRotation' || key === 'translationScale')) continue;
      if (!Array.isArray(values) || values.length !== length || !values.every(Number.isFinite)) {
        throw new Error(`Animation "${animation.getName()}" has an invalid retarget reference pose.`);
      }
    }
  }
  return pose;
}

/**
 * Rebind to the character the clips that were generated for its skeleton
 * (extras.bjsMotion): every animated node has a namesake with the same parent
 * and the same rest transform. Returns the set of adopted animations.
 */
function adoptNativeClips(doc, animations, characterNodes) {
  const candidates = animations.filter(a => a.getExtras().bjsMotion && !a.getExtras().bjsRetargetPose);
  const adopted = new Set();
  if (!candidates.length) return adopted;
  const byName = new Map(), repeated = new Set();
  for (const node of characterNodes) {
    if (byName.has(node.getName())) repeated.add(node.getName());
    byName.set(node.getName(), node);
  }
  const parents = buildParentMap(doc);
  const near = (a, b, tolerance) => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
  const sameTurn = (a, b) => Math.abs(a.reduce((s, v, i) => s + v * b[i], 0)) > 0.999999;
  // A file merged before has its posture offsets in the rest pose too.
  const posture = Object.assign({}, ...candidates.map(a => a.getExtras().bjsMotion.posture));
  const twinOf = new Map();
  const twin = node => {
    if (twinOf.has(node)) return twinOf.get(node);
    const name = node.getName(), other = name && !repeated.has(name) ? byName.get(name) : null;
    const size = Math.hypot(...node.getTranslation()) || 1, a = node.getRotation();
    // The hips may hang from a different root; everything below must match.
    const joint = other && /^(hips|pelvis)$/i.test(name) ? true : other && (parents.get(node)?.getName() || '') === (parents.get(other)?.getName() || '');
    const same = joint && near(node.getTranslation(), other.getTranslation(), 1e-3 * size) && near(node.getScale(), other.getScale(), 1e-3)
      && (sameTurn(a, other.getRotation()) || (posture[name] && sameTurn(a, qMul(other.getRotation(), posture[name]))));
    twinOf.set(node, same ? other : null);
    return twinOf.get(node);
  };
  for (const animation of candidates) {
    const channels = animation.listChannels();
    if (!channels.length || !channels.every(ch => ch.getTargetNode() && twin(ch.getTargetNode()))) continue;
    for (const channel of channels) channel.setTargetNode(twin(channel.getTargetNode()));
    adopted.add(animation);
  }
  return adopted;
}

function saveAnimationRetargetPose(doc, animations, nodes) {
  const root = doc.getRoot(), extras = root.getExtras();
  const poses = { ...extras.bjsRetargetPoses };
  let index = 1;
  while (Object.hasOwn(poses, `pose-${index}`)) index++;
  const id = `pose-${index}`;
  if (animations.length) poses[id] = { version: 1, nodes };
  for (const animation of animations) {
    animation.setExtras({ ...animation.getExtras(), bjsRetargetPose: id });
  }
  const used = new Set(root.listAnimations().map(animation => animation.getExtras().bjsRetargetPose));
  root.setExtras({ ...extras, bjsRetargetPoses: Object.fromEntries(
    Object.entries(poses).filter(([key]) => used.has(key))) });
}

// ── Pose sampling / forward kinematics ───────────────────────────────────────
// Used by the post-retarget passes that mirror BabylonJS 9 AnimatorAvatar
// (fixRootPosition, fixGroundReference, fixAnimations): they need joint world
// positions of both rigs at arbitrary clip times, with double precision so
// repeated merges stay bit-for-bit stable.

function composeTRS(t, r, s) {
  const [x, y, z, w] = quatNormalize(r || [0, 0, 0, 1]);
  const [sx, sy, sz] = s || [1, 1, 1];
  const [tx, ty, tz] = t || [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

function mat4MulD(a, b) {
  const out = new Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = s;
    }
  }
  return out;
}

/** Solve M3·x = v for the upper 3×3 of a column-major mat4 (world→local vector). */
function solveMat3(m, v) {
  const a = m[0], b = m[4], c = m[8], d = m[1], e = m[5], f = m[9], g = m[2], h = m[6], i = m[10];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-12) return v.slice();
  const inv = [
    (e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det,
    (f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det,
    (d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det,
  ];
  return [
    inv[0] * v[0] + inv[1] * v[1] + inv[2] * v[2],
    inv[3] * v[0] + inv[4] * v[1] + inv[5] * v[2],
    inv[6] * v[0] + inv[7] * v[1] + inv[8] * v[2],
  ];
}

function quatSlerp(a, b, t) {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const sign = dot < 0 ? -1 : 1;
  dot *= sign;
  if (dot > 0.9995) {
    return quatNormalize(a.map((value, i) => value + (sign * b[i] - value) * t));
  }
  const theta = Math.acos(Math.min(1, dot)), sin = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sin, wb = sign * Math.sin(t * theta) / sin;
  return a.map((value, i) => value * wa + b[i] * wb);
}

/** Evaluate a glTF animation sampler at `time` (LINEAR/STEP/CUBICSPLINE). */
function sampleAnimationSampler(sampler, time, isRotation) {
  const input = sampler?.getInput()?.getArray();
  const output = sampler?.getOutput()?.getArray();
  if (!input?.length || !output?.length) return null;
  const n = input.length;
  const interpolation = sampler.getInterpolation();
  const cubic = interpolation === 'CUBICSPLINE';
  const stride = output.length / n / (cubic ? 3 : 1);
  const at = (k, part = 1) => {
    const offset = (cubic ? k * 3 + part : k) * stride;
    return Array.from(output.subarray(offset, offset + stride));
  };
  if (time <= input[0]) return at(0);
  if (time >= input[n - 1]) return at(n - 1);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (input[mid] <= time) lo = mid; else hi = mid;
  }
  if (interpolation === 'STEP') return at(lo);
  const td = input[hi] - input[lo];
  const s = td > 0 ? (time - input[lo]) / td : 0;
  if (cubic) {
    const v0 = at(lo), v1 = at(hi), b0 = at(lo, 2), a1 = at(hi, 0);
    const s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    const value = v0.map((v, i) => h00 * v + h10 * td * b0[i] + h01 * v1[i] + h11 * td * a1[i]);
    return isRotation ? quatNormalize(value) : value;
  }
  const a = at(lo), b = at(hi);
  return isRotation ? quatSlerp(a, b, s) : a.map((v, i) => v + (b[i] - v) * s);
}

/**
 * World matrix of `node` under a pose. `localOf(node)` returns the rest
 * {t, r, s}; `overrides` (node → {t?, r?, s?}) replaces animated components.
 */
function poseWorldMatrix(node, parentMap, localOf, overrides, cache) {
  if (cache.has(node)) return cache.get(node);
  const rest = localOf(node);
  const o = overrides?.get(node);
  const local = composeTRS(o?.t || rest.t, o?.r || rest.r, o?.s || rest.s);
  const parent = parentMap.get(node);
  const world = parent ? mat4MulD(poseWorldMatrix(parent, parentMap, localOf, overrides, cache), local) : local;
  cache.set(node, world);
  return world;
}

function sortedUniqueTimes(arrays) {
  const all = [];
  for (const array of arrays) for (const t of array) all.push(t);
  all.sort((a, b) => a - b);
  const out = [];
  for (const t of all) if (!out.length || t - out[out.length - 1] > 1e-6) out.push(t);
  return out;
}

/**
 * Canonical quaternion track: first key in the rest hemisphere, later keys
 * continuous with their predecessor (safe for weighted-sum blending between
 * clips), plus BabylonJS `fixAnimations`: a key orthogonal to its neighbour
 * (a 180° flip within one short frame step) is a data error and is replaced
 * by the previous key. Returns the number of orthogonal keys repaired.
 */
function canonicalizeRotationTrack(times, values, restRotation) {
  const n = times.length;
  if (!n || values.length !== n * 4) return 0;
  let repaired = 0;
  const rest = restRotation || [0, 0, 0, 1];
  const dotAt = (i, q) => values[i * 4] * q[0] + values[i * 4 + 1] * q[1] + values[i * 4 + 2] * q[2] + values[i * 4 + 3] * q[3];
  if (dotAt(0, rest) < 0) for (let k = 0; k < 4; k++) values[k] = -values[k];
  for (let i = 1; i < n; i++) {
    const prev = [values[i * 4 - 4], values[i * 4 - 3], values[i * 4 - 2], values[i * 4 - 1]];
    const dot = dotAt(i, prev);
    if (n >= 4 && Math.abs(dot) < 1e-3 && times[i] - times[i - 1] <= 0.1) {
      for (let k = 0; k < 4; k++) values[i * 4 + k] = prev[k];
      repaired++;
    } else if (dot < 0) {
      for (let k = 0; k < 4; k++) values[i * 4 + k] = -values[i * 4 + k];
    }
  }
  return repaired;
}

function morphTargetNames(mesh) {
  // glTF-Transform reads mesh.extras.targetNames into PrimitiveTarget names.
  const targets = mesh?.listPrimitives()[0]?.listTargets() || [];
  let names = targets.map(target => target.getName() || '');
  if (!names.some(Boolean)) names = mesh?.getExtras()?.targetNames || [];
  names = Array.isArray(names) ? names.map(name => String(name).toLowerCase()) : [];
  return names.some(Boolean) ? names : [];
}

function morphTargetCount(mesh) {
  return Math.max(0, ...(mesh?.listPrimitives() || []).map(primitive => primitive.listTargets().length));
}

/**
 * Pick the character mesh node a morph-weights channel should drive
 * (AnimatorAvatar matches by mesh + morph target name). Returns
 * { node, map } where map[j] = source weight index for target j (-1 = keep
 * the target's default weight), or null when nothing corresponds.
 */
function matchMorphTarget(srcNode, charMeshNodes) {
  const srcMesh = srcNode.getMesh();
  const srcCount = morphTargetCount(srcMesh);
  if (!srcMesh || !srcCount) return null;
  const srcNames = morphTargetNames(srcMesh);
  const srcKey = stripBJSSuffix(srcNode.getName() || '').toLowerCase();
  let best = null;
  for (const node of charMeshNodes) {
    const mesh = node.getMesh();
    const count = morphTargetCount(mesh);
    if (!count) continue;
    const names = morphTargetNames(mesh);
    const sameNode = stripBJSSuffix(node.getName() || '').toLowerCase() === srcKey
      || (mesh.getName() || '').toLowerCase() === (srcMesh.getName() || '').toLowerCase();
    let map;
    if (names.length === count && srcNames.length === srcCount) {
      map = names.map(name => srcNames.indexOf(name));
    } else if (sameNode && count === srcCount) {
      map = Array.from({ length: count }, (_, j) => j);
    } else continue;
    const hits = map.filter(i => i >= 0).length;
    if (!hits) continue;
    const score = hits + (sameNode ? 1000 : 0);
    if (!best || score > best.score) best = { node, map, score };
  }
  return best && { node: best.node, map: best.map };
}

// ── Create shared IO instance ────────────────────────────────────────────────
let _io = null;
async function getIO() {
  if (_io) return _io;
  const dracoLib = draco3d.createDecoderModule ? draco3d : (draco3d.default || draco3d);
  _io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      'draco3d.decoder': await dracoLib.createDecoderModule(),
      'draco3d.encoder': await dracoLib.createEncoderModule(),
    });
  return _io;
}

// ============================================================================
// PUBLIC API
// ============================================================================

// Synthetic root joints injected by GLTF exporters/BJS — skip from display
const SYNTHETIC_ROOTS = /^(gltf_created_\d+_rootjoint|armature|root|rig|deformationrig|_rootjoint)$/i;

const HEALTH_REQUIRED_BONES = [
  { key: 'pelvis', label: 'Hips / Pelvis', critical: true },
  { key: 'spine_01', label: 'Lower Spine', critical: true },
  { key: 'spine_02', label: 'Chest', critical: false },
  { key: 'head', label: 'Head', critical: true },
  { key: 'upperarm_l', label: 'Left Upper Arm', critical: true },
  { key: 'lowerarm_l', label: 'Left Forearm', critical: true },
  { key: 'hand_l', label: 'Left Hand', critical: true },
  { key: 'upperarm_r', label: 'Right Upper Arm', critical: true },
  { key: 'lowerarm_r', label: 'Right Forearm', critical: true },
  { key: 'hand_r', label: 'Right Hand', critical: true },
  { key: 'thigh_l', label: 'Left Thigh', critical: true },
  { key: 'calf_l', label: 'Left Shin', critical: true },
  { key: 'foot_l', label: 'Left Foot', critical: true },
  { key: 'thigh_r', label: 'Right Thigh', critical: true },
  { key: 'calf_r', label: 'Right Shin', critical: true },
  { key: 'foot_r', label: 'Right Foot', critical: true },
];

function hasCanonicalBone(canonKey, charByName, charByNorm) {
  const candidates = [canonKey, ...(BONE_MAP[canonKey] || [])];
  for (const cand of candidates) {
    if (charByName.has(cand) || charByName.has(cand.toLowerCase())) return true;
    const n = aliasNorm(cand);
    if (n && charByNorm.has(n)) return true;
  }
  return !!findMatchingBone({ getName: () => canonKey }, charByName, charByNorm);
}

// Retargeting and the controller use +X for anatomical left and +Z forward.
// Some FBX/Sketchfab characters carry a 180° (or 90°) scene-axis conversion.
// Correct that as ONE rigid rotation before constructing the virtual T-pose;
// otherwise aligning the arms to ±X bends them across the back. Snap only to
// exporter quarter-turns so an asymmetric shoulder pose is not straightened.
function alignRetargetFacing(doc, charByName, charByNorm) {
  const get = name => findMatchingBone({ getName: () => name }, charByName, charByNorm);
  const hips = get('pelvis'), head = get('head');
  const left = get('upperarm_l'), right = get('upperarm_r');
  if (!hips || !head || !left || !right) return;
  const up = vec3Subtract(head.getWorldTranslation(), hips.getWorldTranslation());
  if (up[1] < 0.7 * vec3Length(up)) return;
  const lateral = vec3Subtract(left.getWorldTranslation(), right.getWorldTranslation());
  if (Math.hypot(lateral[0], lateral[2]) < 1e-6) return;
  const yaw = Math.round(Math.atan2(lateral[2], lateral[0]) / (Math.PI / 2)) * Math.PI / 2;
  if (!yaw) return;
  const rotation = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
  const parent = buildParentMap(doc).get(hips);
  if (!parent || parent.getName() !== 'RootNode') return;
  // A quarter-turn below unequal X/Z scales is not a rigid world rotation.
  // Keep that authored transform rather than stretching the character.
  const scale = parent.getScale();
  if (Math.abs(Math.sin(yaw)) > 0.5 &&
      Math.abs(scale[0] - scale[2]) > 1e-6 * Math.max(Math.abs(scale[0]), Math.abs(scale[2]))) return;
  const children = new Set(parent.listChildren());
  for (const node of children) {
    node.setTranslation(rotateVec3(node.getTranslation(), rotation));
    node.setRotation(qMul(rotation, node.getRotation()));
  }
  // Keep original clips coherent too when the caller chooses to retain them.
  for (const clip of doc.getRoot().listAnimations()) {
    for (const channel of clip.listChannels()) {
      if (!children.has(channel.getTargetNode())) continue;
      const path = channel.getTargetPath();
      if (path !== 'rotation' && path !== 'translation') continue;
      const sampler = channel.getSampler(), accessor = sampler?.getOutput();
      const values = accessor?.getArray();
      if (!values) continue;
      const count = path === 'rotation' ? 4 : 3;
      const transformed = values.slice();
      for (let i = 0; i < values.length; i += count) {
        const value = Array.from(values.slice(i, i + count));
        transformed.set(path === 'rotation' ? qMul(rotation, value) : rotateVec3(value, rotation), i);
      }
      const output = accessor.clone().setArray(transformed);
      const copy = sampler.clone().setOutput(output);
      clip.addSampler(copy);
      channel.setSampler(copy);
    }
  }
  console.log(`[merge] Aligned character facing by ${Math.round(yaw * 180 / Math.PI)}° without changing skin weights.`);
}

function detectBodyPlan(rawNames, hasSkin, doc = null) {
  if (!hasSkin) return 'none';
  // Rigs made by the Auto-Rig say what they are.
  const own = doc?.getRoot().listSkins().map(skin => skin.getExtras()?.bjsBodyPlan).find(plan => typeof plan === 'string');
  if (own) return own;
  const names = rawNames.map(name => (name || '').toLowerCase());
  const tailCount = names.filter(name => /(^|[:_.-])tail\d*/.test(name)).length;
  const hasFrontLeg = names.some(name => /scapula|shoulder_[lr]|front.*(leg|paw)/.test(name));
  const hasRearLeg = names.some(name => /hip_[lr]|hind.*(leg|paw)/.test(name));
  return tailCount >= 2 && hasFrontLeg && hasRearLeg ? 'quadruped' : 'humanoid';
}

// Joints each Auto-Rig creature layout must carry (canonical names).
const LIMB_LABELS = { UpLeg: 'Hip', Leg: 'Knee', Foot: 'Ankle', Arm: 'Shoulder', ForeArm: 'Elbow', Hand: 'Wrist', Leg1_1: 'Leg root', Leg2_1: 'Second leg root', Leg3_1: 'Third leg root' };
function creatureRequiredBones(bodyPlan) {
  const both = names => names.flatMap(n => ['Left', 'Right'].map(side => ({ key: side + n, label: `${side} ${LIMB_LABELS[n]}`, critical: true })));
  const core = [['Hips', 'Root / Pelvis'], ['Spine', 'Spine'], ['Head', 'Head']].map(([key, label]) => ({ key, label, critical: true }));
  if (bodyPlan === 'quadruped') return [...core, ...both(['UpLeg', 'Leg', 'Foot', 'Arm', 'ForeArm', 'Hand'])];
  if (bodyPlan === 'bird') return [...core, ...both(['UpLeg', 'Leg', 'Foot'])];
  if (bodyPlan === 'multiped') return [...core, ...both(['Leg1_1', 'Leg2_1', 'Leg3_1'])];
  if (bodyPlan === 'serpent' || bodyPlan === 'fish') return [...core, { key: 'Tail1', label: 'Tail', critical: true }];
  return core;
}
const PLAN_LABELS = { humanoid: 'Humanoid', quadruped: 'Quadruped', bird: 'Bird', multiped: 'Multi-legged', serpent: 'Serpent', fish: 'Fish', object: 'Prop' };

const QUADRUPED_REQUIRED_BONES = [
  { key: 'root', label: 'Root / Pelvis', pattern: /(^|[:_.-])(root|pelvis|hips?)([_\-.]|$)/, critical: true },
  { key: 'spine', label: 'Spine', pattern: /spine/, critical: true },
  { key: 'head', label: 'Head', pattern: /head/, critical: true },
  { key: 'front_shoulder_l', label: 'Left Front Shoulder', pattern: /(scapula|shoulder).*[_\-.]l$|^l[_\-.].*(scapula|shoulder)/, critical: true },
  { key: 'front_elbow_l', label: 'Left Front Elbow', pattern: /elbow.*[_\-.]l$|^l[_\-.].*elbow/, critical: true },
  { key: 'front_wrist_l', label: 'Left Front Wrist', pattern: /(wrist|front.*paw).*[_\-.]l$|^l[_\-.].*(wrist|front.*paw)/, critical: true },
  { key: 'front_shoulder_r', label: 'Right Front Shoulder', pattern: /(scapula|shoulder).*[_\-.]r$|^r[_\-.].*(scapula|shoulder)/, critical: true },
  { key: 'front_elbow_r', label: 'Right Front Elbow', pattern: /elbow.*[_\-.]r$|^r[_\-.].*elbow/, critical: true },
  { key: 'front_wrist_r', label: 'Right Front Wrist', pattern: /(wrist|front.*paw).*[_\-.]r$|^r[_\-.].*(wrist|front.*paw)/, critical: true },
  { key: 'rear_hip_l', label: 'Left Rear Hip', pattern: /hip.*[_\-.]l$|^l[_\-.].*hip/, critical: true },
  { key: 'rear_knee_l', label: 'Left Rear Knee', pattern: /knee.*[_\-.]l$|^l[_\-.].*knee/, critical: true },
  { key: 'rear_ankle_l', label: 'Left Rear Ankle', pattern: /(ankle|hind.*paw).*[_\-.]l$|^l[_\-.].*(ankle|hind.*paw)/, critical: true },
  { key: 'rear_hip_r', label: 'Right Rear Hip', pattern: /hip.*[_\-.]r$|^r[_\-.].*hip/, critical: true },
  { key: 'rear_knee_r', label: 'Right Rear Knee', pattern: /knee.*[_\-.]r$|^r[_\-.].*knee/, critical: true },
  { key: 'rear_ankle_r', label: 'Right Rear Ankle', pattern: /(ankle|hind.*paw).*[_\-.]r$|^r[_\-.].*(ankle|hind.*paw)/, critical: true },
  { key: 'tail', label: 'Tail', pattern: /(^|[:_.-])tail/, critical: false },
];

function installInferredAliases(inferred, byName, byNorm) {
  if (!inferred.size) return;
  byName.inferredCanonical = new Map();
  for (const [role, node] of inferred) {
    byName.set(role, node);
    byName.set(role.toLowerCase(), node);
    byNorm.set(aliasNorm(role), node);
    for (const [canonical, aliases] of Object.entries(BONE_MAP)) {
      if ([canonical, ...aliases].some(a => aliasNorm(a) === aliasNorm(role))) {
        byName.inferredCanonical.set(canonical, node);
      }
    }
  }
}

function buildCanonicalMappingReport(nodes, inferred = new Map()) {
  const byCanonical = new Map();
  const unresolved = [];
  const charByName = new Map();
  const charByNorm = new Map();
  for (const node of nodes) {
    const raw = node.getName() || '(unnamed)';
    if (raw !== '(unnamed)') {
      charByName.set(raw, node);
      charByName.set(raw.toLowerCase(), node);
      const stripped = stripBJSSuffix(raw);
      charByName.set(stripped, node);
      charByName.set(stripped.toLowerCase(), node);
      for (const norm of [normalizeName(raw), aliasNorm(raw), aliasNorm(stripped)]) {
        if (norm && !charByNorm.has(norm)) charByNorm.set(norm, node);
      }
    }
    const norm = normalizeName(raw) || aliasNorm(stripBJSSuffix(raw));
    const canonical = NORM_TO_CANON.get(norm) || NORM_TO_CANON.get(aliasNorm(stripBJSSuffix(raw)));
    if (!canonical) {
      unresolved.push(raw);
      continue;
    }
    const exact = norm === aliasNorm(canonical);
    const match = {
      canonical,
      node: raw,
      confidence: exact ? 1 : 0.95,
      reason: exact ? 'canonical-name' : 'known-alias',
    };
    if (!byCanonical.has(canonical)) byCanonical.set(canonical, []);
    byCanonical.get(canonical).push(match);
  }
  installInferredAliases(inferred, charByName, charByNorm);
  const inferredNodes = new Set(inferred.values());
  const entries = [];
  const duplicates = [];
  for (const canonical of Object.keys(BONE_MAP)) {
    const matches = byCanonical.get(canonical) || [];
    if (matches.length > 1) duplicates.push({ canonical, nodes: matches.map(match => match.node) });
    const resolved = findMatchingBone({ getName: () => canonical }, charByName, charByNorm);
    if (!resolved) {
      entries.push({ canonical, node: null, confidence: 0, reason: 'unresolved' });
      continue;
    }
    const direct = matches.find(match => match.node === resolved.getName());
    entries.push(direct || {
      canonical,
      node: resolved.getName(),
      confidence: inferredNodes.has(resolved) ? 0.9 : 0.8,
      reason: inferredNodes.has(resolved) ? 'humanoid-topology' : 'heuristic-match',
    });
  }
  return {
    entries,
    candidateNodes: [...new Set(nodes.map(node => node.getName()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b)),
    unresolvedNodes: unresolved.filter(name => ![...inferredNodes].some(n => n.getName() === name)),
    duplicates,
    warnings: duplicates.map(item => `Multiple nodes map to ${item.canonical}: ${item.nodes.join(', ')}`),
  };
}

function scoreStatus(score) {
  if (score >= 88) return 'excellent';
  if (score >= 72) return 'good';
  if (score >= 50) return 'needs-review';
  return 'blocked';
}

function buildHealthReport({ doc, hasSkin, boneCount, rootBones, animations, skeletonType, poseStyle, charByName, charByNorm, rawNames, bodyPlan }) {
  const mesh = computeMeshStats(doc);
  const skinCount = doc.getRoot().listSkins().length;
  // Generated creature rigs are checked by role, foreign quadrupeds by name.
  const roles = new Set(doc.getRoot().listSkins().flatMap(skin => skin.listJoints()).map(joint => joint.getExtras()?.bjsCanonical).filter(Boolean));
  const generated = bodyPlan !== 'humanoid' && bodyPlan !== 'none' && roles.has('Hips');
  const requiredBones = generated ? creatureRequiredBones(bodyPlan)
    : bodyPlan === 'quadruped' ? QUADRUPED_REQUIRED_BONES : HEALTH_REQUIRED_BONES;
  const rawLower = rawNames.map(name => (name || '').toLowerCase());
  const missingBones = hasSkin
    ? requiredBones.filter(b => generated ? !roles.has(b.key) : bodyPlan === 'quadruped'
      ? !rawLower.some(name => b.pattern.test(name))
      : !hasCanonicalBone(b.key, charByName, charByNorm))
    : requiredBones;
  const criticalMissing = missingBones.filter(b => b.critical);
  const coverageTotal = requiredBones.length;
  const coverageFound = coverageTotal - missingBones.length;
  const coverage = coverageTotal ? Math.round((coverageFound / coverageTotal) * 100) : 0;

  const checks = [];
  let score = 100;
  const addCheck = (severity, title, detail, impact = 0) => {
    checks.push({ severity, title, detail });
    score -= impact;
  };

  if (!mesh.meshCount || !mesh.vertexCount) {
    addCheck('error', 'No renderable geometry found', 'The GLB does not expose POSITION vertices for the Builder to inspect.', 45);
  } else {
    checks.push({
      severity: 'pass',
      title: 'Geometry detected',
      detail: `${mesh.meshCount} mesh${mesh.meshCount !== 1 ? 'es' : ''}, ${mesh.primitiveCount} primitive${mesh.primitiveCount !== 1 ? 's' : ''}, ${Math.round(mesh.vertexCount).toLocaleString('en-US')} vertices.`,
    });
  }

  if (!hasSkin) {
    addCheck('warn', 'No skin/skeleton assigned', 'This character can be previewed as a mesh, but controller animations need Auto-Rig or a skinned rig.', 32);
  } else if (!generated && boneCount < 15) {
    addCheck('warn', 'Very small skeleton', `${boneCount} bones detected. Humanoid retargeting usually needs at least hips, spine, head, arms and legs.`, 16);
  } else {
    checks.push({ severity: 'pass', title: 'Skeleton detected', detail: `${boneCount} display bones across ${skinCount} skin${skinCount !== 1 ? 's' : ''}.` });
  }

  if (hasSkin) {
    if (criticalMissing.length) {
      addCheck('error', 'Missing controller-critical bones', `${criticalMissing.map(b => b.label).slice(0, 6).join(', ')}${criticalMissing.length > 6 ? '...' : ''}.`, Math.min(34, 7 * criticalMissing.length));
    } else if (missingBones.length) {
      addCheck('warn', `Optional ${bodyPlan} bones missing`, `${missingBones.map(b => b.label).join(', ')}. Retargeting can still work, but feature coverage is reduced.`, Math.min(12, 3 * missingBones.length));
    } else {
      checks.push({ severity: 'pass', title: `${PLAN_LABELS[bodyPlan] || 'Humanoid'} bone coverage complete`, detail: 'All controller-critical limbs, spine and head targets were matched.' });
    }
  }

  if (hasSkin && rootBones.length > 1) {
    addCheck('warn', 'Multiple root bones', `${rootBones.length} skeleton roots detected. This can be valid, but it often means exporter helper nodes leaked into the rig.`, 8);
  }

  if (mesh.height > 0) {
    if (mesh.height < 0.5) {
      addCheck('warn', 'Character appears very small', `Measured height is ${mesh.height.toFixed(2)} units. Check scale before tuning capsule and physics.`, 8);
    } else if (mesh.height > 5) {
      addCheck('warn', 'Character appears very large', `Measured height is ${mesh.height.toFixed(2)} units. This often means the file was exported in centimeters.`, 8);
    } else {
      checks.push({ severity: 'pass', title: 'Scale looks controller-friendly', detail: `Measured height is ${mesh.height.toFixed(2)} units.` });
    }
  }

  if (hasSkin && bodyPlan === 'humanoid') {
    if (poseStyle === 'UNKNOWN') addCheck('warn', 'Bind pose could not be classified', 'The Builder could not confidently detect T-pose or A-pose from arm bones.', 6);
    else if (poseStyle === 'CUSTOM') addCheck('warn', 'Custom bind pose', 'Retargeting may need manual pose offsets if arms, feet or torso twist after merge.', 8);
    else checks.push({ severity: 'pass', title: `${poseStyle} detected`, detail: 'Pose detection can guide retargeting and autorig adjustments.' });
  }

  if (!animations.length) {
    addCheck('info', 'No animations in current GLB', 'Load an animation batch or merge a separate animation GLB when you are ready to map controller states.', 4);
  } else {
    checks.push({ severity: 'pass', title: 'Animations available', detail: `${animations.length} animation${animations.length !== 1 ? 's' : ''} detected after filtering utility T-pose clips.` });
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  return {
    score,
    status: scoreStatus(score),
    bodyPlan,
    coverage,
    missingBones: missingBones.map(b => ({ key: b.key, label: b.label, critical: b.critical })),
    metrics: {
      meshCount: mesh.meshCount,
      primitiveCount: mesh.primitiveCount,
      vertexCount: Math.round(mesh.vertexCount),
      skinCount,
      rootBoneCount: rootBones.length,
      animationCount: animations.length,
      height: Number(mesh.height.toFixed(3)),
      boundsSize: mesh.bounds ? mesh.bounds.size.map(v => Number(v.toFixed(3))) : null,
      skeletonType: skeletonType?.label || 'Unknown',
      poseStyle: poseStyle || 'UNKNOWN',
    },
    checks,
  };
}

/**
 * Analyze a GLB binary and return its skeleton bones, skeleton type, and animation names.
 * Handles all major skeleton conventions: Mixamo, Unreal, Unity, VRM, RPM, Rigify, Biped.
 * Strips BJS-appended numeric suffixes (_N) for clean display names.
 *
 * @param {Buffer|Uint8Array} buffer
 * @returns {{
 *   bones: Array<{name:string, cleanName:string, depth:number, children:string[], isRoot:boolean}>,
 *   rootBones: string[],
 *   animations: string[],
 *   hasSkin: boolean,
 *   boneCount: number,
 *   skeletonType: {id:string, label:string, color:string}
 * }}
 */
export async function analyzeGLB(buffer) {
  const io = await getIO();
  const doc = await io.readBinary(new Uint8Array(buffer));

  const parentMap = buildParentMap(doc);

  // ── 1. Collect bone nodes from all skins ──────────────────────────────────
  const boneNodes = new Set();
  for (const skin of doc.getRoot().listSkins()) {
    for (const joint of skin.listJoints()) boneNodes.add(joint);
  }

  const hasSkin = boneNodes.size > 0;

  // If no skin, fall back: every node that has a parent or children (i.e., part of a hierarchy)
  let relevantNodes;
  if (hasSkin) {
    relevantNodes = [...boneNodes];
  } else {
    // No skin — look for hierarchy nodes, exclude leaf meshes
    const allNodes = doc.getRoot().listNodes();
    relevantNodes = allNodes.filter(n => {
      const hasChildren = n.listChildren().length > 0;
      const hasParent = parentMap.has(n);
      return hasChildren || hasParent;
    });
  }

  // ── 2. Build depth map ────────────────────────────────────────────────────
  const depthMap = new Map();
  function getDepth(node) {
    if (depthMap.has(node)) return depthMap.get(node);
    const parent = parentMap.get(node);
    // Don't count synthetic root joints toward depth
    const parentIsSynthetic = parent && SYNTHETIC_ROOTS.test(parent.getName() || '');
    const d = (!parent || parentIsSynthetic) ? 0 : getDepth(parent) + 1;
    depthMap.set(node, d);
    return d;
  }

  // ── 3. Build bone list ────────────────────────────────────────────────────
  const nodeSet = new Set(relevantNodes);

  const bones = relevantNodes.map(node => {
    const rawName = node.getName() || '(unnamed)';
    const cleanName = stripBJSSuffix(rawName); // remove BJS _N suffix for display
    const depth = getDepth(node);
    const parent = parentMap.get(node);
    const isRoot = !parent || !nodeSet.has(parent) || SYNTHETIC_ROOTS.test(parent.getName() || '');

    const children = node.listChildren()
      .filter(c => !hasSkin || boneNodes.has(c))
      .map(c => stripBJSSuffix(c.getName() || '(unnamed)'));

    return { name: rawName, cleanName, depth, children, isRoot };
  });

  // Sort by depth so tree renders top-down
  bones.sort((a, b) => a.depth - b.depth || a.cleanName.localeCompare(b.cleanName));

  const rootBones = bones.filter(b => b.isRoot && !SYNTHETIC_ROOTS.test(b.cleanName));

  // ── 4. Skeleton type detection ────────────────────────────────────────────
  const rawNames = bones.map(b => b.name);
  // A transform hierarchy is not a skeleton until a skin references it. This
  // prevents ordinary node/material names such as "defaultMaterial" from being
  // fingerprinted as a Rigify DEF rig.
  const bodyPlan = detectBodyPlan(rawNames, hasSkin, doc);
  let skeletonType = hasSkin
    ? detectSkeletonType(rawNames)
    : { id: 'none', label: 'No Skeleton', color: '#6b7280' };
  if (bodyPlan === 'quadruped' && skeletonType.id === 'unknown') {
    skeletonType = { id: 'quadruped', label: 'Generic Quadruped', color: '#22c55e' };
  } else if (!['humanoid', 'none', 'quadruped'].includes(bodyPlan) || (bodyPlan === 'quadruped' && doc.getRoot().listSkins().some(skin => skin.getExtras()?.bjsBodyPlan))) {
    skeletonType = { id: bodyPlan, label: `Auto-Rig ${PLAN_LABELS[bodyPlan] || bodyPlan}`, color: '#22c55e' };
  }
  const inferred = bodyPlan === 'humanoid' ? inferNumberedHumanoid(relevantNodes) : new Map();
  if (inferred.size && skeletonType.id === 'unknown') {
    skeletonType = { id: 'numbered-humanoid', label: 'Numbered Humanoid', color: '#22c55e' };
  }
  const mapping = bodyPlan === 'humanoid' ? buildCanonicalMappingReport(relevantNodes, inferred) : null;

  const charByName = new Map();
  const charByNorm = new Map();
  relevantNodes.forEach(node => {
    const name = node.getName();
    if (name) {
      charByName.set(name, node);
      charByName.set(name.toLowerCase(), node);
      const stripped = stripBJSSuffix(name);
      if (stripped !== name) {
        charByName.set(stripped, node);
        charByName.set(stripped.toLowerCase(), node);
      }
      // First-wins: UE5 'spine_01/02/03' all collapse to 'spine' after suffix
      // strip — keep the first (hierarchically lowest) and index the exact
      // digit-preserving form too.
      const n = normalizeName(name);
      if (n && !charByNorm.has(n)) charByNorm.set(n, node);
      const na = aliasNorm(name.toLowerCase());
      if (na && !charByNorm.has(na)) charByNorm.set(na, node);
    }
  });
  installInferredAliases(inferred, charByName, charByNorm);
  const poseStyle = detectPoseStyle(doc, charByName, charByNorm);

  // ── 5. Animations ─────────────────────────────────────────────────────────
  const animations = doc.getRoot().listAnimations()
    .map(a => a.getName() || 'Unnamed')
    .filter(n => !/t[_-]?pose/i.test(n) && n !== 'mixamo.com');

  // Filter out synthetic root joint bones from display list
  const displayBones = bones.filter(b => !SYNTHETIC_ROOTS.test(b.cleanName));
  const displayRootBones = rootBones.map(b => b.cleanName);
  const health = buildHealthReport({
    doc,
    hasSkin,
    boneCount: displayBones.length,
    rootBones: displayRootBones,
    animations,
    skeletonType,
    poseStyle,
    charByName,
    charByNorm,
    rawNames,
    bodyPlan,
  });

  return {
    bones: displayBones,
    rootBones: displayRootBones,
    animations,
    hasSkin,
    boneCount: displayBones.length,
    skeletonType,
    bodyPlan,
    mapping,
    poseStyle,
    health,
  };
}

// Clips the user deleted in the Builder (display names, `Armature|` prefix
// stripped). T-pose clips stay: they are the retarget reference.
function dropExcludedAnimations(doc, names) {
  if (!Array.isArray(names) || !names.length) return 0;
  const excluded = new Set(names.map(name => String(name).trim()));
  let dropped = 0;
  for (const anim of [...doc.getRoot().listAnimations()]) {
    const name = anim.getName().split('|').pop().trim();
    if (excluded.has(name) && !/t[_-]?pose/i.test(name)) { anim.dispose(); dropped++; }
  }
  return dropped;
}

/**
 * Merge animations from animBuffer into charBuffer and return the merged GLB as a Buffer.
 * @param {Buffer|Uint8Array} charBuffer   — base character GLB
 * @param {Buffer|Uint8Array} animBuffer   — animations GLB
 * @param {object} [options]               — overrides for merge config
 * @returns {Buffer}
 */
export async function mergeGLBs(charBuffer, animBuffer, options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const io = await getIO();
  // Retarget diagnostics (server → X-Merge-Report header → builder).
  const mergeReport = cfg.reportSink && typeof cfg.reportSink === 'object' ? cfg.reportSink : {};
  Object.assign(mergeReport, {
    rootMotionScale: 1, groundCorrections: [], groundSkipped: {}, quaternionRepairs: 0,
    duplicateTracksDropped: 0, hierarchyMismatches: [], morph: { retargeted: 0, dropped: 0 }, notes: [],
  });

  const charDoc = await io.readBinary(new Uint8Array(charBuffer));

  // Adopt canonical names only on this output document. Keep the source name
  // for manual overrides and leave the imported file/skin weights untouched.
  const inferred = inferNumberedHumanoid([...new Set(charDoc.getRoot().listSkins().flatMap(s => s.listJoints()))]);
  for (const [role, node] of inferred) {
    node.setExtras({ ...node.getExtras(), bjsSourceName: node.getName() });
    node.setName(role);
  }
  if (animBuffer && inferred.size && !inferred.has('Spine1')) {
    // Carry the middle-spine animation through an unweighted helper. Inserting
    // an identity transform preserves every original joint world matrix and
    // avoids assigning two animation channels to the same chest bone.
    const lower = inferred.get('Spine'), chest = inferred.get('Spine2');
    const helper = charDoc.createNode('Spine1');
    lower.addChild(helper);
    helper.addChild(chest);
    for (const skin of charDoc.getRoot().listSkins()) {
      const joints = skin.listJoints(), index = joints.indexOf(lower);
      if (index < 0 || !joints.includes(chest)) continue;
      const accessor = skin.getInverseBindMatrices();
      const values = accessor?.getArray();
      const matrices = new Float32Array((joints.length + 1) * 16);
      for (let i = 0; i <= joints.length; i++) matrices.set(
        values ? values.slice((i === joints.length ? index : i) * 16, (i === joints.length ? index : i) * 16 + 16)
          : MAT4_IDENTITY, i * 16);
      skin.addJoint(helper);
      skin.setInverseBindMatrices(charDoc.createAccessor().setType('MAT4').setArray(matrices)
        .setBuffer(accessor?.getBuffer() || charDoc.getRoot().listBuffers()[0]));
    }
  }

  if (cfg.removeExistingAnimations) {
    charDoc.getRoot().listAnimations().forEach(anim => anim.dispose());
  } else if (Array.isArray(cfg.existingAnimationNames)) {
    const keepNames = new Set(cfg.existingAnimationNames);
    charDoc.getRoot().listAnimations().forEach(anim => {
      if (!keepNames.has(anim.getName().split('|').pop().trim())) anim.dispose();
    });
  }

  // ── Unify skeleton structure and apply scale/pivot shift to match character_animated.glb ────────────────
  const sx = cfg.SCALE_X !== undefined ? cfg.SCALE_X : 1.0;
  const sy = cfg.SCALE_Y !== undefined ? cfg.SCALE_Y : 1.0;
  const sz = cfg.SCALE_Z !== undefined ? cfg.SCALE_Z : 1.0;
  const px = cfg.PIVOT_X !== undefined ? cfg.PIVOT_X : 0.0;
  const py = cfg.PIVOT_Y !== undefined ? cfg.PIVOT_Y : 0.0;
  const pz = cfg.PIVOT_Z !== undefined ? cfg.PIVOT_Z : 0.0;

  // Strip BJS-appended numeric suffixes (Hips_66 → Hips) — but ONLY when the
  // pattern is pervasive (BJS suffixes every node on re-export). Rigs like UE5
  // legitimately use _N in bone names (spine_01, neck_01); renaming those would
  // collapse spine_01/02/03 into three nodes all named 'spine'.
  {
    const named = charDoc.getRoot().listNodes().filter(n => n.getName());
    const suffixed = named.filter(n => /_\d+$/.test(n.getName()));
    if (named.length > 0 && suffixed.length / named.length >= 0.8) {
      for (const node of named) {
        const clean = stripBJSSuffix(node.getName());
        if (clean !== node.getName()) node.setName(clean);
      }
    }
  }


  // Find the hips/pelvis bone across all conventions:
  // exact (Hips/pelvis), namespaced (char01:Hips), Biped (Bip001 Pelvis),
  // VRM (J_Bip_C_Hips), CC (CC_Base_Hip) — via normalizeName.
  // Prefer actual skin joints over loose hierarchy nodes.
  const HIPS_NORMS = new Set(['hips', 'pelvis', 'hip']);
  const isHipsName = (rawName) => {
    const raw = (rawName || '').toLowerCase();
    const base = raw.includes(':') ? raw.split(':').pop() : raw;
    if (HIPS_NORMS.has(base)) return true;
    return HIPS_NORMS.has(normalizeName(base));
  };
  const skinJoints = new Set();
  for (const skin of charDoc.getRoot().listSkins()) {
    for (const joint of skin.listJoints()) skinJoints.add(joint);
  }
  let hipsNode = null;
  for (const node of charDoc.getRoot().listNodes()) {
    if (skinJoints.has(node) && isHipsName(node.getName())) { hipsNode = node; break; }
  }
  if (!hipsNode) {
    for (const node of charDoc.getRoot().listNodes()) {
      if (isHipsName(node.getName())) { hipsNode = node; break; }
    }
  }

  if (hipsNode) {
    const parentMap = buildParentMap(charDoc);
    let originalRootScale = [1, 1, 1];
    let originalRootRot = [0, 0, 0, 1];
    let previousPivotOffset = [0, 0, 0];
    let previousPivotRotation = [0, 0, 0, 1];
    const _qMulLocal = ([x1, y1, z1, w1], [x2, y2, z2, w2]) => [
      x1 * w2 + w1 * x2 + y1 * z2 - z1 * y2, y1 * w2 + w1 * y2 + z1 * x2 - x1 * z2,
      z1 * w2 + w1 * z2 + x1 * y2 - y1 * x2, w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
    ];
    let curr = parentMap.get(hipsNode);
    while (curr) {
      // Generated roots retain the authored unit scale separately from the
      // builder's scale/pivot. Reuse the authored scale on subsequent merges:
      // skipping this root used to turn centimeter rigs into meter rigs.
      const currName = (curr.getName() || '').toLowerCase();
      const previousMerge = currName === 'rootnode' ? curr.getExtras().bjsMergeTransform : null;
      const s = previousMerge?.sourceScale || curr.getScale() || [1, 1, 1];
      if (previousMerge) {
        previousPivotOffset = previousMerge.pivotOffset || [0, 0, 0];
        previousPivotRotation = previousMerge.pivotRotation || [0, 0, 0, 1];
      }
      // Use absolute scale — negative components are coordinate-system reflections
      // already baked into vertex data by tools like BJS Sandbox; don't flip skeleton.
      originalRootScale = [
        originalRootScale[0] * Math.abs(s[0]),
        originalRootScale[1] * Math.abs(s[1]),
        originalRootScale[2] * Math.abs(s[2]),
      ];
      const r = curr.getRotation();
      if (r) originalRootRot = _qMulLocal(r, originalRootRot);
      curr = parentMap.get(curr);
    }

    // Always create a fresh root node at scene level.
    // Never reuse an existing 'RootNode' buried inside the hierarchy — it would
    // compound scales with its ancestors (e.g. Sketchfab_model × RootNode).
    const rootNode = charDoc.createNode('RootNode');

    const finalScale = [
      originalRootScale[0] * sx,
      originalRootScale[1] * sy,
      originalRootScale[2] * sz
    ];
    rootNode.setScale(finalScale);
    rootNode.setTranslation([0, 0, 0]);
    rootNode.setRotation([0, 0, 0, 1]);
    // Normalise accumulated ancestor rotation — will be baked into skeleton root below.
    const rotLen = Math.hypot(...originalRootRot);
    const normRot = rotLen > 0 ? originalRootRot.map(v => v / rotLen) : [0, 0, 0, 1];
    const pivotRotation = qMul(normRot, previousPivotRotation);
    const pivotOffset = rotateVec3([px / finalScale[0], py / finalScale[1], pz / finalScale[2]], pivotRotation);
    rootNode.setExtras({ bjsMergeTransform: {
      sourceScale: originalRootScale,
      pivotOffset,
      pivotRotation,
    } });

    for (const scene of charDoc.getRoot().listScenes()) {
      scene.addChild(rootNode);
    }

    let syntheticRootNode = null;

    // Strip synthetic root joints from all skins
    const SYNTHETIC_ROOTS = /^(gltf_created_\d+_rootjoint|armature|root|rig|deformationrig|_rootjoint)$/i;
    for (const skin of charDoc.getRoot().listSkins()) {
      const joints = skin.listJoints();
      if (joints.length > 0 && SYNTHETIC_ROOTS.test(joints[0].getName())) {
        const rootJointNode = joints[0];
        console.log(`[merge] Stripping synthetic root joint: "${rootJointNode.getName()}" from skin: "${skin.getName()}"`);

        skin.removeJoint(rootJointNode);
        if (hipsNode) {
          skin.setSkeleton(hipsNode);
        }

        rootJointNode.dispose();

        for (const node of charDoc.getRoot().listNodes()) {
          if (node.getSkin() === skin) {
            const mesh = node.getMesh();
            if (mesh) {
              for (const primitive of mesh.listPrimitives()) {
                const joints0 = primitive.getAttribute('JOINTS_0');
                if (joints0) {
                  const arr = joints0.getArray();
                  if (arr) {
                    const newArr = new Uint16Array(arr.length);
                    for (let i = 0; i < arr.length; i++) {
                      newArr[i] = Math.max(0, Math.round(arr[i]) - 1);
                    }
                    joints0.setArray(newArr);
                  }
                }
                const joints1 = primitive.getAttribute('JOINTS_1');
                if (joints1) {
                  const arr = joints1.getArray();
                  if (arr) {
                    const newArr = new Uint16Array(arr.length);
                    for (let i = 0; i < arr.length; i++) {
                      newArr[i] = Math.max(0, Math.round(arr[i]) - 1);
                    }
                    joints1.setArray(newArr);
                  }
                }
              }
            }
          }
        }

        const ibmAcc = skin.getInverseBindMatrices();
        if (ibmAcc) {
          const arr = ibmAcc.getArray();
          if (arr && arr.length >= 16) {
            ibmAcc.setArray(arr.slice(16));
          }
        }
      }
    }

    if (syntheticRootNode) {
      syntheticRootNode.setTranslation([
        -px / finalScale[0],
        -py / finalScale[1],
        -pz / finalScale[2]
      ]);
      rootNode.addChild(syntheticRootNode);
      syntheticRootNode.addChild(hipsNode);
    } else {
      const hipsTrans = hipsNode.getTranslation() || [0, 0, 0];
      // Apply pivot offset then bake ancestor coordinate rotation into Hips local transform.
      // This keeps RootNode rotation-free so the BabylonJS scene root reset (charRoot.rotation=0)
      // does not discard the coordinate-system conversion (e.g. +90°X for Z-up Sketchfab exports).
      // World bind transform of every joint is unchanged, so IBMs remain valid.
      const hipsTransAdjusted = rotateVec3(hipsTrans.map((value, i) => value + previousPivotOffset[i]), normRot);
      hipsNode.setTranslation(hipsTransAdjusted.map((value, i) => value - pivotOffset[i]));
      hipsNode.setRotation(qMul(normRot, hipsNode.getRotation() || [0, 0, 0, 1]));
      rootNode.addChild(hipsNode);
    }

    const meshNodes = [];
    for (const node of charDoc.getRoot().listNodes()) {
      if (node.getMesh() && node !== rootNode) {
        meshNodes.push(node);
      }
    }

    // Meshes parented to a joint are rigid attachments (weapons, armour, hair,
    // sockets...). Their local transform is meaningful and must remain under
    // that joint. Only scene-level/body mesh containers need to move beneath
    // the generated RootNode.
    const isInsideSkeletonHierarchy = (node) => {
      let current = node;
      while (current) {
        if (current === hipsNode) return true;
        current = parentMap.get(current);
      }
      return false;
    };

    // The ancestor rotation is already carried by Hips, and source IBMs are
    // preserved below. Rotating geometry as well would apply the axis fix twice
    // (Z-up FBX characters end up lying on their backs). Keep vertex and morph
    // data in their authored skin space.

    for (const meshNode of meshNodes) {
      if (isInsideSkeletonHierarchy(meshNode)) continue;
      const mTrans = meshNode.getTranslation() || [0, 0, 0];
      // Mesh vertices are already in the correct coordinate space (pre-transformed by the
      // original exporter). Only apply the pivot offset — no coordinate rotation needed.
      const meshTransAdjusted = rotateVec3(mTrans.map((value, i) => value + previousPivotOffset[i]), normRot);
      meshNode.setTranslation(meshTransAdjusted.map((value, i) => value - pivotOffset[i]));
      rootNode.addChild(meshNode);
    }

    const skeletonNodes = new Set();
    const collectDesc = (n) => {
      skeletonNodes.add(n);
      for (const c of n.listChildren()) {
        collectDesc(c);
      }
    };
    collectDesc(hipsNode);
    if (syntheticRootNode) {
      skeletonNodes.add(syntheticRootNode);
    }

    const keepNodes = new Set([rootNode, ...skeletonNodes, ...meshNodes]);
    for (const node of [...charDoc.getRoot().listNodes()]) {
      if (!keepNodes.has(node)) {
        node.dispose();
      }
    }

    // Preserve the source inverse bind matrices. The new RootNode reproduces
    // the removed ancestor transform, so recomputing IBM as inverse(W_new)
    // would erase the original skin-space scale (jointWorld * IBM = identity)
    // and inflate centimetre/millimetre-authored meshes by ×100/×1000.
  }

  // If no animation buffer is provided, serialize and return the cleaned character directly
  if (!animBuffer || animBuffer.byteLength === 0) {
    const dropped = dropExcludedAnimations(charDoc, cfg.excludeAnimationNames);
    if (cfg.COMPRESS_OUTPUT) {
      await charDoc.transform(unpartition(), prune());
    } else if (dropped) {
      await charDoc.transform(prune());
    }
    return io.writeBinary(charDoc);
  }

  const animDoc = await io.readBinary(new Uint8Array(animBuffer));
  if (cfg.requireAnimations && !animDoc.getRoot().listAnimations().some(anim =>
    !/t[_-]?pose/i.test(anim.getName()) && !anim.getName().includes('mixamo.com') && anim.listChannels().length)) {
    throw new Error('No usable animations found in the animation file.');
  }

  const charByName = new Map();
  const charByNorm = new Map();
  for (const node of charDoc.getRoot().listNodes()) {
    const name = node.getName();
    if (name) {
      charByName.set(name, node);
      charByName.set(name.toLowerCase(), node);
      const stripped = stripBJSSuffix(name);
      if (stripped !== name) {
        charByName.set(stripped, node);
        charByName.set(stripped.toLowerCase(), node);
      }
      // First-wins + digit-preserving index (see analyzeGLB note)
      const n = normalizeName(name);
      if (n && !charByNorm.has(n)) charByNorm.set(n, node);
      const na = aliasNorm(name.toLowerCase());
      if (na && !charByNorm.has(na)) charByNorm.set(na, node);
    }
  }
  // Auto-rigged joints record their anatomical role (Mixamo-style canonical
  // name) in extras. It is authoritative: exported names such as Blender's
  // `spine.001` or `f_index.01.L` have no alias in BONE_MAP.
  for (const node of charDoc.getRoot().listNodes()) {
    const canonical = node.getExtras()?.bjsCanonical;
    if (typeof canonical !== 'string' || !canonical) continue;
    charByName.set(canonical, node);
    charByName.set(canonical.toLowerCase(), node);
    const norm = aliasNorm(canonical.toLowerCase());
    if (norm) charByNorm.set(norm, node);
  }
  applyBoneMapOverrides(charDoc, cfg.boneMapOverrides, charByName, charByNorm);
  alignRetargetFacing(charDoc, charByName, charByNorm);

  // Print bone names for debugging matching
  // console.log('--- DEBUG BON
  // E NAMES ---');
  const charJointNames = [];
  for (const skin of charDoc.getRoot().listSkins()) {
    for (const joint of skin.listJoints()) charJointNames.push(joint.getName());
  }
  // console.log(`[debug] Character bone names (first 20): ${JSON.stringify(charJointNames.slice(0, 20))}`);
  // console.log(`[debug] Total character bones: ${charJointNames.length}`);

  const animJointNames = [];
  for (const skin of animDoc.getRoot().listSkins()) {
    for (const joint of skin.listJoints()) animJointNames.push(joint.getName());
  }
  // console.log(`[debug] Animation bone names (first 20): ${JSON.stringify(animJointNames.slice(0, 20))}`);
  // console.log(`[debug] Total animation bones: ${animJointNames.length}`);
  // console.log('------------------------');

  // Pre-merge analysis
  const charWorldRots = computeWorldRotations(charDoc);
  const animWorldRots = computeWorldRotations(animDoc);

  const poseStyle = detectPoseStyle(charDoc, charByName, charByNorm);
  console.log(`[merge] Detected character pose style: ${poseStyle}`);

  let virtualPose = null;
  if (poseStyle !== 'T-POSE') {
    console.log(`[merge] Generating virtual T-pose alignment...`);
    virtualPose = adjustToVirtualTPose(charDoc, charByName, charByNorm, charWorldRots);
  } else {
    console.log(`[merge] Character already in T-pose — skipping virtual T-pose adjustment.`);
  }
  // Extract T-pose BEFORE building char bind pose maps — it determines which strategy to use.
  // Mixamo GLBs store node.getRotation() as identity; real T-pose orientation lives in "T_Pose" track.
  const tposeRestPose = extractTPoseRestPose(animDoc);
  if (tposeRestPose) {
    // console.log(`[merge] T-pose rest pose extracted (${tposeRestPose.localByName.size} bones) — using visual bind pose for character`);
  } else {
    // console.log(`[merge] No T-pose animation found in anim GLB — falling back to IBM / node default rotations`);
  }

  const charRestByName = new Map();
  const charWorldByName = new Map();
  // Also index by node reference for quick parent→world lookup
  const charWorldByNode = new Map();

  // IBM-derived bind pose — handles BJS re-exports with non-T-pose baked into node rotations
  const { bindRotByName, bindWorldByName } = extractBindPoseFromIBMs(charDoc);

  for (const node of charDoc.getRoot().listNodes()) {
    const name = node.getName();
    const wrot = charWorldRots.get(node) || [0, 0, 0, 1];

    let restRot, worldRot;
    if (virtualPose) {
      restRot = virtualPose.localRotT.get(node) || [0, 0, 0, 1];
      worldRot = virtualPose.worldRotT.get(node) || [0, 0, 0, 1];
    } else {
      if (tposeRestPose) {
        restRot = node.getRotation() || [0, 0, 0, 1];
        worldRot = wrot;
      } else {
        restRot = bindRotByName.get(name?.toLowerCase()) || node.getRotation() || [0, 0, 0, 1];
        worldRot = bindWorldByName.get(name?.toLowerCase()) || wrot;
      }
    }

    if (name) {
      const key = name.toLowerCase();
      charRestByName.set(key, restRot);
      charWorldByName.set(key, worldRot);
    }
    charWorldByNode.set(node, virtualPose ? (virtualPose.worldRotT.get(node) || wrot) : wrot);
  }

  const animRestByName = new Map();
  const animWorldByName = new Map();
  const animParentNameMap = new Map();
  for (const node of animDoc.getRoot().listNodes()) {
    const name = node.getName();
    if (name) {
      const key = name.toLowerCase();
      animRestByName.set(key, tposeRestPose?.localByName.get(key) || node.getRotation() || [0, 0, 0, 1]);
      animWorldByName.set(key, tposeRestPose?.worldByName.get(key) || animWorldRots.get(node) || [0, 0, 0, 1]);
    }
    for (const child of node.listChildren()) {
      const cn = child.getName()?.toLowerCase();
      const pn = node.getName()?.toLowerCase();
      if (cn && pn) animParentNameMap.set(cn, pn);
    }
  }

  const origNodes = new Set(charDoc.getRoot().listNodes());
  const origScenes = new Set(charDoc.getRoot().listScenes());
  const origMeshes = new Set(charDoc.getRoot().listMeshes());
  const origSkins = new Set(charDoc.getRoot().listSkins());
  const origAnims = new Set(charDoc.getRoot().listAnimations());


  // ── A-pose detection ──────────────────────────────────────────────────────
  // Measure how far the character's arms droop from horizontal.
  // Used to decide whether to apply A-pose correction during retargeting.
  let _armDroopDeg = 0;
  try {
    const preParentMap = buildParentMap(charDoc);
    const prePositions = new Map();
    const preRotations = new Map();
    function _getPreTransforms(node) {
      if (preRotations.has(node)) return;
      const lr = node.getRotation() || [0, 0, 0, 1];
      const lp = node.getTranslation() || [0, 0, 0];
      const parent = preParentMap.get(node);
      if (parent) {
        _getPreTransforms(parent);
        preRotations.set(node, qMul(preRotations.get(parent), lr));
        prePositions.set(node, vec3Add(prePositions.get(parent), rotateVec3(lp, preRotations.get(parent))));
      } else {
        preRotations.set(node, lr);
        prePositions.set(node, lp);
      }
    }
    for (const node of charDoc.getRoot().listNodes()) _getPreTransforms(node);

    const leftArm = findMatchingBone({ getName: () => 'leftarm' }, charByName, charByNorm);
    const leftFore = findMatchingBone({ getName: () => 'leftforearm' }, charByName, charByNorm);
    if (leftArm && leftFore) {
      const pA = prePositions.get(leftArm);
      const pF = prePositions.get(leftFore);
      if (pA && pF) {
        const dir = vec3Normalize(vec3Subtract(pF, pA));
        _armDroopDeg = Math.asin(-Math.min(1, Math.max(-1, dir[1]))) * (180 / Math.PI);
        console.log(`[merge] Detected arm droop: ${_armDroopDeg.toFixed(1)}° ${_armDroopDeg > cfg.APOSE_THRESHOLD_DEG ? '→ A-pose correction enabled' : '→ near T-pose, no correction needed'}`);
      }
    }
  } catch (err) {
    console.warn('[merge] Failed to detect arm pose:', err);
  }

  const _applyAposeCorrectionGlobal = cfg.AUTO_APOSE_CORRECTION && _armDroopDeg > cfg.APOSE_THRESHOLD_DEG;

  // Merge
  // console.log(`[merge] charDoc anims BEFORE merge: ${charDoc.getRoot().listAnimations().map(a => a.getName()).join(', ')}`);
  // console.log(`[merge] animDoc anims: ${animDoc.getRoot().listAnimations().map(a => a.getName()).join(', ')}`);
  mergeDocuments(charDoc, animDoc);
  // console.log(`[merge] charDoc anims AFTER merge: ${charDoc.getRoot().listAnimations().map(a => a.getName()).join(', ')}`);

  // Remove junk animations — including original skeleton animations that are no longer valid
  // after coordinate-baking (e.g. "Armature|mixamo.com|Layer0" from Sketchfab exports).
  for (const anim of [...charDoc.getRoot().listAnimations()]) {
    if (anim.getName().includes('mixamo.com')) { anim.dispose(); continue; }
    if (anim.getName() === 'A_TPose') anim.setName('TPose');
  }

  // Match the builder's display names. Incoming clips replace name collisions,
  // while unrelated existing clips retain their animation tracks.
  const animationsByName = new Map();
  for (const anim of charDoc.getRoot().listAnimations()) {
    const name = anim.getName().split('|').pop().trim();
    const previous = animationsByName.get(name);
    if (previous) previous.dispose();
    animationsByName.set(name, anim);
  }
  // Clips the Motion Studio wrote for this very skeleton play exactly as they
  // were made: rebound by name, never retargeted (posture offsets still apply).
  const nativeAnims = adoptNativeClips(charDoc, charDoc.getRoot().listAnimations().filter(a => !origAnims.has(a)), origNodes);
  const importedAnims = charDoc.getRoot().listAnimations().filter(a => !origAnims.has(a) && !nativeAnims.has(a));
  // console.log(`[merge] importedAnims (${importedAnims.length}): ${importedAnims.map(a => a.getName()).join(', ')}`);

  // ── De-share sampler outputs before retargeting ───────────────────────────
  // Exporters dedupe identical keyframe accessors ACROSS channels and clips
  // (e.g. Punch_Cross and Punch_Jab sharing one RightShoulder track). Retarget
  // mutates output arrays in place, so a shared accessor would be transformed
  // once per referencing channel. With C ≈ identity (same-convention rigs) the
  // double-application is nearly harmless and goes unnoticed, but with a large
  // C (e.g. auto-rigged identity-bind skeletons) it corrupts the track. Give
  // every rotation/translation channel a private sampler + output accessor.
  {
    const seenOutputs = new Set();
    const buf = charDoc.getRoot().listBuffers()[0];
    for (const anim of [...importedAnims, ...nativeAnims]) {
      for (const ch of anim.listChannels()) {
        const path = ch.getTargetPath();
        if (path !== 'rotation' && path !== 'translation') continue;
        const sampler = ch.getSampler();
        const output = sampler?.getOutput();
        if (!output) continue;
        if (seenOutputs.has(output)) {
          const arr = output.getArray();
          if (!arr) continue;
          const clone = charDoc.createAccessor(output.getName() || '')
            .setType(output.getType())
            .setArray(arr.slice())
            .setBuffer(output.getBuffer() || buf);
          const newSampler = charDoc.createAnimationSampler()
            .setInput(sampler.getInput())
            .setOutput(clone)
            .setInterpolation(sampler.getInterpolation());
          ch.setSampler(newSampler);
          anim.addSampler(newSampler);
          seenOutputs.add(clone);
        } else {
          seenOutputs.add(output);
        }
      }
    }
  }

  // Retarget
  if (cfg.SKELETON_SOURCE === 'character') {
    const charParentMap = buildParentMap(charDoc);

    // ── Posture/spread slider offsets (precomputed per bone) ─────────────────
    // Matched on NORMALIZED names so CC/UE/Unity rigs work too, and applied
    // about WORLD axes converted into the bone's bind frame — raw local-axis
    // offsets only behaved correctly on Mixamo binds (identity-ish orients).
    // Precomputed for the whole skeleton so the same offset can be baked into
    // animation tracks, the rest pose AND injected static tracks consistently.
    const postureOffsets = new Map(); // node → quat (local, right-multiplied)
    {
      const anyPosture = cfg.ARM_SPREAD_ANGLE || cfg.ARM_SPLAY_ANGLE || cfg.SHOULDER_RAISE_ANGLE
        || cfg.LEG_SPREAD_ANGLE || cfg.SPINE_STRAIGHTEN_ANGLE || cfg.HIPS_TILT_ANGLE
        || Object.keys(cfg.POSE_OFFSETS || {}).length;
      if (anyPosture) {
        for (const node of charDoc.getRoot().listNodes()) {
          if (!origNodes.has(node)) continue;
          const nName = (node.getName() || '').toLowerCase();
          const canon = NORM_TO_CANON.get(normalizeName(nName)) || '';
          const WcharBind = charWorldByNode.get(node) || [0, 0, 0, 1];
          let offsetQ = null;
          const axisLocalQ = (axis, deg) => {
            const a = rotateVec3(axis, qInvert(WcharBind));
            const r = (deg * Math.PI) / 180, s = Math.sin(r / 2);
            return [a[0] * s, a[1] * s, a[2] * s, Math.cos(r / 2)];
          };
          const addOff = (axis, deg) => { offsetQ = qMul(offsetQ || [0, 0, 0, 1], axisLocalQ(axis, deg)); };
          if (canon === 'clavicle_l' || canon === 'upperarm_l') {
            if (cfg.ARM_SPREAD_ANGLE) addOff([0, 0, 1], cfg.ARM_SPREAD_ANGLE);
            if (cfg.ARM_SPLAY_ANGLE) addOff([0, 1, 0], -cfg.ARM_SPLAY_ANGLE);
            // Counter on the upperarm so the arm keeps its world orientation (pure shrug)
            if (cfg.SHOULDER_RAISE_ANGLE) addOff([0, 0, 1], canon === 'clavicle_l' ? cfg.SHOULDER_RAISE_ANGLE : -cfg.SHOULDER_RAISE_ANGLE);
          } else if (canon === 'clavicle_r' || canon === 'upperarm_r') {
            if (cfg.ARM_SPREAD_ANGLE) addOff([0, 0, 1], -cfg.ARM_SPREAD_ANGLE);
            if (cfg.ARM_SPLAY_ANGLE) addOff([0, 1, 0], cfg.ARM_SPLAY_ANGLE);
            if (cfg.SHOULDER_RAISE_ANGLE) addOff([0, 0, 1], canon === 'clavicle_r' ? -cfg.SHOULDER_RAISE_ANGLE : cfg.SHOULDER_RAISE_ANGLE);
          } else if (canon === 'thigh_l') {
            if (cfg.LEG_SPREAD_ANGLE) addOff([0, 0, 1], -cfg.LEG_SPREAD_ANGLE);
            // Counter the hips tilt so legs/feet keep their world orientation
            if (cfg.HIPS_TILT_ANGLE) addOff([1, 0, 0], -cfg.HIPS_TILT_ANGLE);
          } else if (canon === 'thigh_r') {
            if (cfg.LEG_SPREAD_ANGLE) addOff([0, 0, 1], cfg.LEG_SPREAD_ANGLE);
            if (cfg.HIPS_TILT_ANGLE) addOff([1, 0, 0], -cfg.HIPS_TILT_ANGLE);
          } else if (/^spine_0[123]$/.test(canon)) {
            if (cfg.SPINE_STRAIGHTEN_ANGLE) addOff([1, 0, 0], cfg.SPINE_STRAIGHTEN_ANGLE);
            // Counter the hips tilt on the FIRST spine bone so only the
            // pelvis reorients — torso keeps its world orientation.
            if (cfg.HIPS_TILT_ANGLE && canon === 'spine_01') addOff([1, 0, 0], -cfg.HIPS_TILT_ANGLE);
          } else if (canon === 'pelvis') {
            // CC rigs: Hip (root) AND Pelvis (child) both map to 'pelvis' —
            // tilt only the root so the offset doesn't double down the chain.
            const sp = charParentMap.get(node);
            const parentIsPelvis = sp && NORM_TO_CANON.get(normalizeName((sp.getName() || '').toLowerCase())) === 'pelvis';
            if (cfg.HIPS_TILT_ANGLE && !parentIsPelvis) addOff([1, 0, 0], cfg.HIPS_TILT_ANGLE);
          }
          if (offsetQ) postureOffsets.set(node, offsetQ);
        }
      }
    }

    for (const anim of nativeAnims) {
      // The offsets already in a clip are remembered, so merging twice adds nothing.
      const { posture: before = {}, ...motion } = anim.getExtras().bjsMotion, posture = {};
      for (const ch of anim.listChannels()) {
        if (ch.getTargetPath() !== 'rotation') continue;
        const node = ch.getTargetNode(), offset = postureOffsets.get(node), previous = before[node.getName()];
        if (offset) posture[node.getName()] = offset;
        if (!offset && !previous) continue;
        const change = qMul(previous ? qInvert(previous) : [0, 0, 0, 1], offset || [0, 0, 0, 1]);
        const output = ch.getSampler().getOutput(), values = Float32Array.from(output.getArray());
        for (let i = 0; i < values.length; i += 4) values.set(qMul(Array.from(values.subarray(i, i + 4)), change), i);
        output.setArray(values);
      }
      anim.setExtras({ ...anim.getExtras(), bjsMotion: { ...motion, ...(Object.keys(posture).length ? { posture } : {}) } });
    }

    const referenceNodes = Object.fromEntries([...origNodes].filter(node => node.getName()).map(node => {
      const name = node.getName().toLowerCase();
      return [name, {
        rotation: charRestByName.get(name) || node.getRotation(),
        worldRotation: charWorldByName.get(name) || charWorldByNode.get(node) || [0, 0, 0, 1],
        translation: node.getTranslation(),
        ...(postureOffsets.has(node) ? { postRotation: postureOffsets.get(node) } : {}),
      }];
    }));

    // ── Source → character correspondence ─────────────────────────────────
    const targetCache = new Map();
    const targetOf = (node) => {
      if (!targetCache.has(node)) targetCache.set(node, findMatchingBone(node, charByName, charByNorm));
      return targetCache.get(node);
    };
    const depthOf = (node) => {
      let depth = 0;
      for (let c = charParentMap.get(node); c; c = charParentMap.get(c)) depth++;
      return depth;
    };
    const ancestorsOf = (node) => {
      const out = [];
      for (let c = node; c; c = charParentMap.get(c)) out.push(c);
      return out;
    };

    // Two source joints driving one character joint make an invalid glTF
    // (one channel per node+path) and fight at runtime — e.g. UE5 `root` and
    // `pelvis` both alias Hips, CC `Hip` and `Pelvis` likewise. Keep the joint
    // that carries root translation, then the deepest (the real hips of UE5).
    for (const anim of importedAnims) {
      const channels = anim.listChannels();
      const translated = new Set(channels.filter(ch => ch.getTargetPath() === 'translation').map(ch => ch.getTargetNode()));
      const rank = node => (translated.has(node) ? 1e6 : 0) + depthOf(node);
      const owner = new Map();
      for (const ch of channels) {
        const src = ch.getTargetNode(), path = ch.getTargetPath();
        if (!src || path === 'weights') continue;
        const target = targetOf(src);
        if (!target) continue;
        const perTarget = owner.get(target) || new Map();
        owner.set(target, perTarget);
        const current = perTarget.get(path);
        if (!current || (current !== src && rank(src) > rank(current))) perTarget.set(path, src);
      }
      for (const ch of channels) {
        const src = ch.getTargetNode(), path = ch.getTargetPath();
        if (!src || path === 'weights') continue;
        const target = targetOf(src);
        if (target && owner.get(target)?.get(path) !== src) {
          ch.dispose();
          mergeReport.duplicateTracksDropped++;
        }
      }
    }

    // ── Skeleton hierarchy check (AnimatorAvatar `checkHierarchy`, as a report) ──
    // Compare nearest *mapped* ancestors on both rigs so extra helper/twist
    // joints are tolerated; only genuine structural differences are listed.
    {
      const mappedTargets = new Set();
      const importedJoints = charDoc.getRoot().listNodes().filter(node => !origNodes.has(node) && !node.getMesh());
      for (const node of importedJoints) { const t = targetOf(node); if (t) mappedTargets.add(t); }
      const seen = new Set();
      for (const src of importedJoints) {
        const target = targetOf(src);
        if (!target || seen.has(target)) continue;
        seen.add(target);
        let expected = null;
        for (let a = charParentMap.get(src); a && !expected; a = charParentMap.get(a)) expected = targetOf(a);
        let actual = null;
        for (let a = charParentMap.get(target); a && !actual; a = charParentMap.get(a)) if (mappedTargets.has(a)) actual = a;
        if (expected && actual && expected !== actual && expected !== target) {
          mergeReport.hierarchyMismatches.push(`${target.getName()}: animation parent ${expected.getName()}, character parent ${actual.getName()}`);
        }
      }
    }

    // ── Rig proportions (FIX_ROOT_POSITION / FIX_GROUND_REFERENCE) ─────────
    const syntheticTarget = (name) => findMatchingBone({ getName: () => name }, charByName, charByNorm);
    const tgtHips = syntheticTarget('hips');
    const tgtFeet = [...new Set(['leftfoot', 'rightfoot'].map(syntheticTarget).filter(Boolean))];
    const tgtToes = [...new Set(['lefttoebase', 'righttoebase'].map(syntheticTarget).filter(n => n && !tgtFeet.includes(n)))];
    const charLocalOf = (node) => ({
      t: node.getTranslation(),
      r: (node.getName() && charRestByName.get(node.getName().toLowerCase())) || node.getRotation(),
      s: node.getScale(),
    });
    const sourceLocalOf = (sourcePose) => (node) => {
      const name = (node.getName() || '').toLowerCase();
      const ref = sourcePose?.nodes[name];
      return {
        t: ref?.translation || node.getTranslation(),
        r: ref?.rotation || tposeRestPose?.localByName.get(name) || node.getRotation(),
        s: node.getScale(),
      };
    };
    const worldPosition = (node, localOf, overrides, cache) =>
      poseWorldMatrix(node, charParentMap, localOf, overrides, cache).slice(12, 15);
    const legMetrics = (hips, feet, localOf) => {
      if (!hips || !feet.length) return null;
      const cache = new Map();
      const hp = worldPosition(hips, localOf, null, cache);
      let euclid = 0, vertical = 0;
      for (const foot of feet) {
        const fp = worldPosition(foot, localOf, null, cache);
        euclid += vec3Length(vec3Subtract(hp, fp)) / feet.length;
        vertical += (hp[1] - fp[1]) / feet.length;
      }
      return euclid > 1e-6 ? { euclid, vertical } : null;
    };
    const tgtLeg = legMetrics(tgtHips, tgtFeet, charLocalOf);

    // Per-clip source context, computed BEFORE the clip's keys are rewritten.
    const groundContexts = new Map();
    const buildSourceContext = (anim, sourcePose) => {
      const channels = anim.listChannels();
      const srcFor = (target) => {
        const animated = channels.find(ch => ch.getTargetNode() && targetOf(ch.getTargetNode()) === target);
        if (animated) return animated.getTargetNode();
        return charDoc.getRoot().listNodes().find(node => !origNodes.has(node) && !node.getMesh() && targetOf(node) === target) || null;
      };
      const srcHipsChannel = channels.find(ch => ch.getTargetPath() === 'translation' && ch.getTargetNode()
        && targetOf(ch.getTargetNode()) === tgtHips);
      const srcHips = srcHipsChannel?.getTargetNode() || (tgtHips && srcFor(tgtHips));
      const localOf = sourceLocalOf(sourcePose);
      const feetPairs = tgtFeet.map(t => [srcFor(t), t]).filter(([s]) => s);
      const toePairs = tgtToes.map(t => [srcFor(t), t]).filter(([s]) => s);
      const srcLeg = legMetrics(srcHips, feetPairs.map(([s]) => s), localOf);
      let ratio = 1;
      if (cfg.FIX_ROOT_POSITION && srcLeg && tgtLeg && feetPairs.length === tgtFeet.length) {
        ratio = tgtLeg.euclid / srcLeg.euclid;
        const clamped = Math.max(0.2, Math.min(5, ratio));
        if (clamped !== ratio) mergeReport.notes.push(`${anim.getName()}: root scale ${ratio.toFixed(3)} clamped to ${clamped}`);
        ratio = clamped;
      }
      const ctx = { ratio, srcLeg };

      // Ground reference: the lowest foot/toe joint's height above its rest
      // height, normalised by leg length, must match between the two rigs.
      if (!cfg.FIX_GROUND_REFERENCE || !srcHipsChannel || !srcLeg || !tgtLeg || feetPairs.length !== tgtFeet.length) {
        if (cfg.FIX_GROUND_REFERENCE) ctx.groundSkip = !srcHipsChannel ? 'no root track' : 'feet not mapped';
        return ctx;
      }
      if (srcLeg.vertical < 0.5 * srcLeg.euclid || tgtLeg.vertical < 0.5 * tgtLeg.euclid) {
        ctx.groundSkip = 'rig not upright';
        return ctx;
      }
      const pairs = [...feetPairs, ...(toePairs.length === tgtToes.length ? toePairs : [])];
      const chain = new Set(pairs.flatMap(([s]) => ancestorsOf(s)));
      const srcChannels = channels.filter(ch => chain.has(ch.getTargetNode())
        && ['rotation', 'translation', 'scale'].includes(ch.getTargetPath()));
      const hipsSampler = srcHipsChannel.getSampler();
      const times = hipsSampler.getInterpolation() === 'LINEAR'
        ? sortedUniqueTimes(srcChannels.map(ch => ch.getSampler().getInput().getArray()))
        : Array.from(hipsSampler.getInput().getArray());
      const minJointY = (overrides) => {
        const cache = new Map();
        return Math.min(...pairs.map(([s]) => worldPosition(s, localOf, overrides, cache)[1]));
      };
      const restY = minJointY(null);
      const clearance = times.map(time => {
        const overrides = new Map();
        for (const ch of srcChannels) {
          const node = ch.getTargetNode(), path = ch.getTargetPath();
          let value = sampleAnimationSampler(ch.getSampler(), time, path === 'rotation');
          if (!value) continue;
          const post = sourcePose?.nodes[(node.getName() || '').toLowerCase()]?.postRotation;
          if (path === 'rotation' && post) value = qMul(value, qInvert(post));
          const o = overrides.get(node) || {};
          o[path === 'rotation' ? 'r' : path === 'translation' ? 't' : 's'] = value;
          overrides.set(node, o);
        }
        return (minJointY(overrides) - restY) / srcLeg.vertical;
      });
      ctx.ground = { times, clearance, targets: pairs.map(([, t]) => t) };
      return ctx;
    };

    for (const anim of importedAnims) {
      const sourcePose = animationRetargetPose(animDoc, anim);
      const animCtx = buildSourceContext(anim, sourcePose);
      groundContexts.set(anim, animCtx);
      if (animCtx.ratio !== 1) mergeReport.rootMotionScale = Number(animCtx.ratio.toFixed(4));
      for (const ch of anim.listChannels()) {
        const path = ch.getTargetPath();
        const src = ch.getTargetNode();
        if (!src || !src.getName()) { ch.dispose(); continue; }
        if (path === 'scale' && cfg.IGNORE_SCALE) { ch.dispose(); continue; }

        // Morph target weights follow the mesh + morph-target NAME (never a
        // bone): a mesh called "EyeLeft" must not land on the LeftEye joint.
        if (path === 'weights') {
          const match = matchMorphTarget(src, [...origNodes].filter(node => node.getMesh()));
          const sampler = ch.getSampler();
          const input = sampler?.getInput()?.getArray();
          const arr = sampler?.getOutput()?.getArray();
          if (!match || !input?.length || !arr) { ch.dispose(); mergeReport.morph.dropped++; continue; }
          const srcCount = morphTargetCount(src.getMesh());
          const tgtCount = match.map.length;
          const parts = sampler.getInterpolation() === 'CUBICSPLINE' ? 3 : 1;
          const defaults = match.node.getMesh().getWeights() || [];
          const out = new Float32Array(input.length * parts * tgtCount);
          for (let k = 0; k < input.length * parts; k++) {
            const isValue = parts === 1 || k % 3 === 1;
            for (let j = 0; j < tgtCount; j++) {
              const i = match.map[j];
              out[k * tgtCount + j] = i >= 0 ? arr[k * srcCount + i] : (isValue ? defaults[j] || 0 : 0);
            }
          }
          const output = charDoc.createAccessor().setType('SCALAR').setArray(out)
            .setBuffer(sampler.getOutput().getBuffer() || charDoc.getRoot().listBuffers()[0]);
          const remapped = charDoc.createAnimationSampler().setInput(sampler.getInput())
            .setOutput(output).setInterpolation(sampler.getInterpolation());
          anim.addSampler(remapped);
          ch.setSampler(remapped).setTargetNode(match.node);
          if (!sampler.listParents().some(p => p.propertyType === 'AnimationChannel')) sampler.dispose();
          mergeReport.morph.retargeted++;
          continue;
        }

        const target = targetOf(src);
        if (process.env.DEBUG_MATCH) console.log(`[match] ${src.getName()} → ${target ? target.getName() : 'NULL'}`);
        if (!target) { ch.dispose(); continue; }

        const tgtName = target.getName().toLowerCase();
        const srcName = src.getName().toLowerCase();
        const sourceReference = sourcePose?.nodes[srcName];
        // Root detection by normalized name too: CC/AccuRig root is 'CC_Base_Hip'
        // ('hip', no s) — substring checks alone would drop its translation track.
        const isRoot = tgtName.includes('hips') || tgtName.includes('pelvis') || tgtName === '__root__'
          || aliasNorm(tgtName) === 'hip';

        if (path === 'translation' && !isRoot && cfg.IGNORE_NON_ROOT_TRANSLATION) { ch.dispose(); continue; }

        if (path === 'rotation') {
          const rAnim = sourceReference?.rotation || animRestByName.get(srcName) || [0, 0, 0, 1];
          const rChar = charRestByName.get(tgtName) || [0, 0, 0, 1];
          const Wanim = sourceReference?.worldRotation || animWorldByName.get(srcName) || [0, 0, 0, 1];
          let Wchar = charWorldByName.get(tgtName) || [0, 0, 0, 1];

          // ── A-pose correction ────────────────────────────────────────────
          // When the character is in A-pose, its world rotation for arm bones
          // encodes the droop angle into C, which distorts the retargeted motion.
          // Fix: for upper arm and forearm bones, walk up to the nearest
          // shoulder/clavicle ancestor and use THAT world rotation as Wchar.
          // This makes C ≈ identity for same-convention (Mixamo→Mixamo) pairs,
          // so the animation's relative motion transfers correctly.
          // Shoulder/clavicle bones are NOT corrected (they're the reference).
          //
          // Arm-bone patterns covered (after normalizeName / lowercase raw):
          //   Mixamo/RPM:  leftarm, leftforearm
          //   UE5:         upperarm_l, lowerarm_l
          //   Unity:       leftupperarm, leftlowerarm
          //   Rigify:      upperarml, forearml
          const _isForearm = /leftforearm|rightforearm|lowerarm[_]?[lr]|forearm[_]?[lr]|forearml|forearmr|lowerarml|lowerarmr/.test(tgtName);
          const _isUpperArm = !_isForearm && /leftarm|rightarm|upperarm[_]?[lr]|upperarml|upperarmr|arm[_]?[lr]|arml$|armr$/.test(tgtName);

          if (_applyAposeCorrectionGlobal && (_isUpperArm || _isForearm)) {
            // Walk up parent chain to nearest shoulder/clavicle/collar bone
            // Shoulder ancestor patterns:
            //   Mixamo/RPM: leftshoulder, rightshoulder
            //   UE5:        clavicle_l, clavicle_r
            //   Unity:      leftcollar, rightcollar
            //   Generic:    collar, clavicle, shoulderblade
            let ancestor = charParentMap.get(target);
            while (ancestor) {
              const aName = (ancestor.getName() || '').toLowerCase();
              const isShoulderLike = aName.includes('shoulder') || aName.includes('clavicle')
                || aName.includes('collar') || aName.includes('clavicle_l')
                || aName.includes('clavicle_r');
              if (isShoulderLike) {
                const shoulderWorld = charWorldByNode.get(ancestor);
                if (shoulderWorld) Wchar = shoulderWorld;
                break;
              }
              // Safety: stop at spine/chest level to avoid going too far up
              const isSpineLike = aName.includes('spine') || aName.includes('chest')
                || aName.includes('pelvis') || aName.includes('hips');
              if (isSpineLike) break;
              ancestor = charParentMap.get(ancestor);
            }
          }
          // ────────────────────────────────────────────────────────────────

          const C = qMul(qInvert(Wchar), Wanim);
          const Cinv = qInvert(C);
          const rAnimInv = qInvert(rAnim);

          // ── Finger bones: exact hand-space retarget ───────────────────────
          // Using different C matrices for parent/child finger bones causes twisting
          // when finger spreads differ between the character and animation.
          // We use the hand's change-of-basis (C) matrix for all bones in the finger
          // chain to ensure they curl and orient naturally relative to the hand.
          const isFinger = /(thumb|index|middle|ring|pinky|mid\d)/.test(tgtName)
            || /(thumb|index|middle|ring|pinky)/.test(srcName);
          
          let C_to_use = C;
          let Cinv_to_use = Cinv;
          
          if (isFinger) {
            const isLeft = tgtName.includes('left') || tgtName.includes('_l') || tgtName.endsWith('l') ||
                           srcName.includes('left') || srcName.includes('_l') || srcName.endsWith('l');
            let handCharName = '';
            for (const name of charWorldByName.keys()) {
              const norm = normalizeName(name);
              if (isLeft && (norm === 'handl' || norm === 'lefthand')) { handCharName = name; break; }
              if (!isLeft && (norm === 'handr' || norm === 'righthand')) { handCharName = name; break; }
            }
            let handAnimName = '';
            for (const name of animWorldByName.keys()) {
              const norm = normalizeName(name);
              if (isLeft && (norm === 'handl' || norm === 'lefthand')) { handAnimName = name; break; }
              if (!isLeft && (norm === 'handr' || norm === 'righthand')) { handAnimName = name; break; }
            }
            
            if (handCharName && handAnimName) {
              const Wchar_hand = charWorldByName.get(handCharName) || [0, 0, 0, 1];
              const Wanim_hand = sourcePose?.nodes[handAnimName]?.worldRotation || animWorldByName.get(handAnimName) || [0, 0, 0, 1];
              const C_hand = qMul(qInvert(Wchar_hand), Wanim_hand);
              // Hand-space C is exact only when both rigs orient their finger
              // frames alike relative to the hand (Mixamo↔Mixamo: 0–7.5°).
              // Cross-convention rigs (UE fingers vs Mixamo: 90–176°, or
              // bone-aligned auto-rigs) need the bone's own C, or the curl
              // axis is wrong and the fingers twist.
              const dotC = Math.abs(C[0] * C_hand[0] + C[1] * C_hand[1] + C[2] * C_hand[2] + C[3] * C_hand[3]);
              const divergeDeg = 2 * Math.acos(Math.min(1, dotC)) * 180 / Math.PI;
              if (divergeDeg <= FINGER_FRAME_DIVERGE_DEG) {
                C_to_use = C_hand;
                Cinv_to_use = qInvert(C_hand);
              }
            }
          }

          // Posture/spread slider offset for this bone (precomputed above)
          const offsetQ = postureOffsets.get(target) || null;

          const sampler = ch.getSampler();
          if (sampler) {
            const output = sampler.getOutput();
            if (output) {
              const arr = output.getArray();
              if (arr) {
                const out = new Float32Array(arr.length);
                for (let j = 0; j < arr.length; j += 4) {
                  let qKey = [arr[j], arr[j + 1], arr[j + 2], arr[j + 3]];
                  if (sourceReference?.postRotation) qKey = qMul(qKey, qInvert(sourceReference.postRotation));
                  const delta = qMul(rAnimInv, qKey);
                  const rotated = qMul(qMul(C_to_use, delta), Cinv_to_use);
                  let final = qMul(rChar, rotated);

                  // Manual per-bone overrides (raw-name keyed, local euler — legacy)
                  if (cfg.POSE_OFFSETS[tgtName]) {
                    const pOffset = cfg.POSE_OFFSETS[tgtName];
                    final = qMul(final, eulerToQuat(pOffset[0], pOffset[1], pOffset[2]));
                  }
                  // Posture/spread sliders (normalized-name matched, world-axis based)
                  if (offsetQ) final = qMul(final, offsetQ);
                  out[j] = final[0]; out[j + 1] = final[1]; out[j + 2] = final[2]; out[j + 3] = final[3];
                }
                output.setArray(out);
              }
            }
          }
        }

        if (path === 'translation' && isRoot) {
          const srcParentName = animParentNameMap.get(srcName);
          const WanimP = srcParentName ? (sourcePose?.nodes[srcParentName]?.worldRotation || animWorldByName.get(srcParentName) || [0, 0, 0, 1]) : [0, 0, 0, 1];
          const charParent = charParentMap.get(target);
          const WcharP = charParent ? (charWorldByName.get(charParent.getName()?.toLowerCase()) || [0, 0, 0, 1]) : [0, 0, 0, 1];
          const Cp = qMul(qInvert(WcharP), WanimP);
          const animRestLocal = sourceReference?.translation || src.getTranslation() || [0, 0, 0];
          const charRest = target.getTranslation() || [0, 0, 0];
          // Source keys live in the source hips' parent space: include that
          // parent's scale (UE/Unity exports carry ×0.01/×100 armatures) so the
          // delta is in world units before the rig-proportion ratio applies.
          let sourceScale = sourceReference?.translationScale;
          if (!sourceScale) {
            sourceScale = [1, 1, 1];
            for (let c = charParentMap.get(src); c; c = charParentMap.get(c)) {
              const s = c.getScale() || [1, 1, 1];
              sourceScale = sourceScale.map((value, i) => value * s[i]);
            }
          }
          const rootScale = animCtx.ratio;
          const output = ch.getSampler()?.getOutput();
          const arr = output?.getArray();
          if (arr) {
            let scaleP = [1, 1, 1];
            let curr = charParent;
            while (curr) {
              const s = curr.getScale() || [1, 1, 1];
              scaleP = [scaleP[0] * s[0], scaleP[1] * s[1], scaleP[2] * s[2]];
              curr = charParentMap.get(curr);
            }
            const spX = Math.abs(scaleP[0]) > 1e-7 ? scaleP[0] : 1.0;
            const spY = Math.abs(scaleP[1]) > 1e-7 ? scaleP[1] : 1.0;
            const spZ = Math.abs(scaleP[2]) > 1e-7 ? scaleP[2] : 1.0;
            referenceNodes[tgtName].translationScale = [spX, spY, spZ];

            const out = new Float32Array(arr.length);
            for (let j = 0; j < arr.length; j += 3) {
              const delta = rotateVec3([
                (arr[j] - animRestLocal[0]) * sourceScale[0],
                (arr[j + 1] - animRestLocal[1]) * sourceScale[1],
                (arr[j + 2] - animRestLocal[2]) * sourceScale[2],
              ], Cp);
              out[j] = charRest[0] + delta[0] * rootScale / spX;
              out[j + 1] = charRest[1] + delta[1] * rootScale / spY;
              out[j + 2] = charRest[2] + delta[2] * rootScale / spZ;
            }
            output.setArray(out);
          }
        }

        ch.setTargetNode(target);
      }
    }

    // ── Bake posture offsets into rest pose + inject missing static tracks ───
    // Rotation keys above already carry the offset, but a clip with NO track
    // for a posture bone leaves it at the un-offset rest pose — the character
    // visibly snaps when blending between a clip that animates the bone and
    // one that doesn't. Fix both sides of that discontinuity:
    //   1. rest pose := rest × offset (bone holds the posture when idle)
    //   2. every imported clip gets a 1-key static rotation track pinning the
    //      bone to that same posture rest when it has no track of its own.
    if (postureOffsets.size) {
      const postureRest = new Map();
      for (const [node, q] of postureOffsets) {
        const rest = node.getRotation() || [0, 0, 0, 1];
        const r = qMul(rest, q);
        postureRest.set(node, r);
        node.setRotation([r[0], r[1], r[2], r[3]]);
      }

      const trackBuf = charDoc.getRoot().listBuffers()[0];
      for (const anim of importedAnims) {
        const covered = new Set();
        for (const ch of anim.listChannels()) {
          if (ch.getTargetPath() === 'rotation' && ch.getTargetNode()) covered.add(ch.getTargetNode());
        }
        for (const [node, r] of postureRest) {
          if (covered.has(node)) continue;
          const input = charDoc.createAccessor()
            .setType('SCALAR').setArray(new Float32Array([0])).setBuffer(trackBuf);
          const output = charDoc.createAccessor()
            .setType('VEC4').setArray(new Float32Array(r)).setBuffer(trackBuf);
          const samp = charDoc.createAnimationSampler()
            .setInput(input).setOutput(output).setInterpolation('LINEAR');
          const chan = charDoc.createAnimationChannel()
            .setTargetNode(node).setTargetPath('rotation').setSampler(samp);
          anim.addSampler(samp);
          anim.addChannel(chan);
        }
      }
    }

    // ── Ground reference (AnimatorAvatar fixGroundReference) ─────────────────
    // Evaluate the retargeted clip on the character and move the hips so the
    // lowest foot/toe joint sits where it should relative to the rest ground.
    //   'clip' (default / true): one constant offset per clip. Clips whose
    //     source touches the ground (lowest joint within GROUND_CONTACT_TOLERANCE
    //     leg lengths of rest) are grounded exactly; airborne clips (swim, fall)
    //     keep their clearance scaled by leg length. Motion shape is untouched,
    //     and a source clip that itself floats or sinks (common in libraries
    //     retargeted from other rigs) lands on the floor.
    //   'frame': BabylonJS-style per-frame match of the source's clearance
    //     (proportional), resampling the hips track onto the leg key times.
    // Posture offsets are excluded on both sides so a re-export measures the
    // same pose and changes nothing.
    const groundMode = cfg.FIX_GROUND_REFERENCE === 'frame' ? 'frame' : cfg.FIX_GROUND_REFERENCE ? 'clip' : null;
    const contactTolerance = Number.isFinite(cfg.GROUND_CONTACT_TOLERANCE) ? cfg.GROUND_CONTACT_TOLERANCE : 0.12;
    for (const anim of importedAnims) {
      const ctx = groundContexts.get(anim);
      if (ctx?.groundSkip) mergeReport.groundSkipped[ctx.groundSkip] = (mergeReport.groundSkipped[ctx.groundSkip] || 0) + 1;
      if (!groundMode || !ctx?.ground || !tgtLeg) continue;
      const channels = anim.listChannels();
      const hipsChannel = channels.find(ch => ch.getTargetNode() === tgtHips && ch.getTargetPath() === 'translation');
      if (!hipsChannel) continue;
      const chain = new Set(ctx.ground.targets.flatMap(ancestorsOf));
      const tgtChannels = channels.filter(ch => chain.has(ch.getTargetNode())
        && ['rotation', 'translation', 'scale'].includes(ch.getTargetPath()));
      const minJointY = (overrides) => {
        const cache = new Map();
        return Math.min(...ctx.ground.targets.map(t => worldPosition(t, charLocalOf, overrides, cache)[1]));
      };
      const restY = minJointY(null);
      const heights = ctx.ground.times.map(time => {
        const overrides = new Map();
        for (const ch of tgtChannels) {
          const node = ch.getTargetNode(), path = ch.getTargetPath();
          let value = sampleAnimationSampler(ch.getSampler(), time, path === 'rotation');
          if (!value) continue;
          if (path === 'rotation' && postureOffsets.has(node)) value = qMul(value, qInvert(postureOffsets.get(node)));
          const o = overrides.get(node) || {};
          o[path === 'rotation' ? 'r' : path === 'translation' ? 't' : 's'] = value;
          overrides.set(node, o);
        }
        return minJointY(overrides) - restY;
      });
      const limit = 0.3 * tgtLeg.vertical;
      let clamped = false;
      const clampShift = (shift) => {
        if (Math.abs(shift) <= limit) return shift;
        clamped = true;
        return Math.sign(shift) * limit;
      };
      let shifts;
      if (groundMode === 'clip') {
        // A source that hovers slightly (0 < min ≤ tolerance) is a library
        // defect → ground it. Below rest (in-place jump/swim poses hang the
        // feet under the capsule on purpose) or clearly airborne → keep the
        // source clearance, proportional to leg length.
        const srcMin = Math.min(...ctx.ground.clearance);
        const desired = srcMin > 0 && srcMin <= contactTolerance ? 0 : srcMin * tgtLeg.vertical;
        const shift = clampShift(desired - Math.min(...heights));
        shifts = heights.map(() => shift);
      } else {
        shifts = heights.map((height, i) => clampShift(ctx.ground.clearance[i] * tgtLeg.vertical - height));
      }
      const maxShift = Math.max(...shifts.map(Math.abs));
      if (maxShift < 1e-4 * tgtLeg.vertical) continue;

      const parent = charParentMap.get(tgtHips);
      const parentWorld = parent ? poseWorldMatrix(parent, charParentMap, charLocalOf, null, new Map()) : MAT4_IDENTITY;
      const up = solveMat3(parentWorld, [0, 1, 0]);
      const sampler = hipsChannel.getSampler();
      const oldOutput = sampler.getOutput();
      const buffer = oldOutput.getBuffer() || charDoc.getRoot().listBuffers()[0];
      if (groundMode === 'clip') {
        const values = oldOutput.getArray().slice();
        const parts = sampler.getInterpolation() === 'CUBICSPLINE' ? 3 : 1;
        for (let key = 0; key < values.length / 3; key++) {
          if (parts === 3 && key % 3 !== 1) continue; // tangents are unaffected by a constant offset
          for (let k = 0; k < 3; k++) values[key * 3 + k] += up[k] * shifts[0];
        }
        oldOutput.setArray(values);
      } else if (sampler.getInterpolation() === 'LINEAR') {
        const values = new Float32Array(ctx.ground.times.length * 3);
        ctx.ground.times.forEach((time, i) => {
          const v = sampleAnimationSampler(sampler, time, false);
          for (let k = 0; k < 3; k++) values[i * 3 + k] = v[k] + up[k] * shifts[i];
        });
        const resampled = charDoc.createAnimationSampler().setInterpolation('LINEAR')
          .setInput(charDoc.createAccessor().setType('SCALAR').setBuffer(buffer)
            .setArray(new Float32Array(ctx.ground.times)))
          .setOutput(charDoc.createAccessor().setType('VEC3').setBuffer(buffer).setArray(values));
        anim.addSampler(resampled);
        hipsChannel.setSampler(resampled);
        if (!sampler.listParents().some(p => p.propertyType === 'AnimationChannel')) sampler.dispose();
      } else {
        const values = oldOutput.getArray().slice();
        const parts = sampler.getInterpolation() === 'CUBICSPLINE' ? 3 : 1;
        shifts.forEach((shift, i) => {
          const offset = (i * parts + (parts === 3 ? 1 : 0)) * 3;
          for (let k = 0; k < 3; k++) values[offset + k] += up[k] * shift;
        });
        oldOutput.setArray(values);
      }
      mergeReport.groundCorrections.push({ clip: anim.getName(), maxShift: Number(maxShift.toFixed(4)), ...(clamped ? { clamped } : {}) });
    }

    // ── Quaternion hygiene (AnimatorAvatar fixAnimations + hemisphere) ─────
    if (cfg.FIX_ANIMATIONS) {
      for (const anim of importedAnims) {
        for (const ch of anim.listChannels()) {
          const node = ch.getTargetNode();
          const sampler = ch.getSampler();
          if (ch.getTargetPath() !== 'rotation' || !origNodes.has(node) || sampler?.getInterpolation() === 'CUBICSPLINE') continue;
          const values = sampler.getOutput()?.getArray();
          const times = sampler.getInput()?.getArray();
          if (!values || !times) continue;
          const copy = values.slice();
          mergeReport.quaternionRepairs += canonicalizeRotationTrack(times, copy, node.getRotation());
          sampler.getOutput().setArray(copy);
        }
      }
    }

    saveAnimationRetargetPose(charDoc, importedAnims, referenceNodes);

    // Dispose imported nodes/meshes/skins
    for (const node of charDoc.getRoot().listNodes()) { if (!origNodes.has(node)) node.dispose(); }
    for (const mesh of charDoc.getRoot().listMeshes()) { if (!origMeshes.has(mesh)) mesh.dispose(); }
    for (const skin of charDoc.getRoot().listSkins()) { if (!origSkins.has(skin)) skin.dispose(); }
    // console.log(`[merge] Anims after retarget+dispose: ${charDoc.getRoot().listAnimations().map(a => `${a.getName()}(${a.listChannels().length}ch)`).join(', ')}`);
  }

  for (const scene of charDoc.getRoot().listScenes()) { if (!origScenes.has(scene)) scene.dispose(); }

  dropExcludedAnimations(charDoc, cfg.excludeAnimationNames);
  await charDoc.transform(prune());
  if (cfg.requireAnimations && !charDoc.getRoot().listAnimations().some(anim =>
    (importedAnims.includes(anim) || nativeAnims.has(anim)) && !/t[_-]?pose/i.test(anim.getName()) && anim.listChannels().length)) {
    throw new Error('No matching animation tracks found for this character.');
  }
  // console.log(`[merge] Anims after prune: ${charDoc.getRoot().listAnimations().map(a => a.getName()).join(', ')}`);
  await charDoc.transform(unpartition());

  // Dispose Draco extension to force recreation of Draco buffers on write/re-compress
  const dracoExt = charDoc.getRoot().listExtensionsUsed().find(ext => ext.extensionName === 'KHR_draco_mesh_compression');
  if (dracoExt) {
    console.log('[merge] Disposing KHR_draco_mesh_compression extension to clear cached Draco buffers.');
    dracoExt.dispose();
  }

  if (cfg.COMPRESS_OUTPUT) {
    await charDoc.transform(resample(), dracoCompress());
  }

  const buf = await io.writeBinary(charDoc);
  return Buffer.from(buf);
}
