import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { MODELS } from './creature-models.mjs';
import { testBodies } from './motion-bodies.mjs';

testBodies(['spider', 'ant', 'crab', 'crate', 'table', 'sword'], { moods: { ant: ['idle', 'walk', 'run', 'eat', 'drink'], crate: ['idle', 'jump'] } });

test('no body is left without its motion check', () => {
  const text = fs.readdirSync(new URL('.', import.meta.url)).filter(f => /^motion-.*\.test\.mjs$/.test(f)).map(f => fs.readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
  for (const name of Object.keys(MODELS)) assert.ok(new RegExp(`testBodies\\([^)]*'${name}'`).test(text), name);
});
