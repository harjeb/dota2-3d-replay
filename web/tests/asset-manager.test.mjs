// Run from web/: node --experimental-strip-types --test tests/asset-manager.test.mjs
// Uses Node.js 22.6+ and the existing Three.js dependency; no browser or assets needed.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import * as THREE from 'three';
import { AssetManager } from '../src/engine/AssetManager.ts';

function instance(states = ['idle', 'move', 'attack', 'cast', 'death']) {
  const root = new THREE.Group();
  const mixer = new THREE.AnimationMixer(root);
  const clips = {};
  for (const state of states) {
    const action = mixer.clipAction(new THREE.AnimationClip(state, 1, []));
    for (const method of ['reset', 'fadeIn', 'play', 'fadeOut']) {
      mock.method(action, method);
    }
    clips[state] = action;
  }
  return { root, mixer, clips, currentAction: null, spec: { model: 'test.glb' }, isCustom: true };
}

function calls(action, method) {
  return action[method].mock.callCount();
}

for (const [code, state] of [[0, 'idle'], [1, 'move'], [2, 'attack'], [3, 'cast'], [4, 'death'], [99, 'idle']]) {
  test(`activity ${code} selects ${state} and does not restart it`, () => {
    const inst = instance();
    const action = inst.clips[state];
    AssetManager.setActivity(inst, code);
    inst.mixer.update(0.25);
    AssetManager.setActivity(inst, code);
    assert.equal(inst.currentAction, state);
    assert.equal(action.time, 0.25);
    assert.equal(calls(action, 'reset'), 1);
    assert.equal(calls(action, 'play'), 1);
    const expectedFade = state === 'attack' || state === 'cast' ? 0.07 : 0.15;
    assert.deepEqual(action.fadeIn.mock.calls[0].arguments, [expectedFade]);
    assert.equal(calls(action, 'fadeOut'), 0);
  });
}

for (const code of [1, 2, 3, 4]) {
  test(`missing activity ${code} records idle as the active action`, () => {
    const inst = instance(['idle']);
    AssetManager.setActivity(inst, code);
    assert.equal(inst.currentAction, 'idle');
    assert.equal(inst.clips.idle.isRunning(), true);
  });
}

test('alternating missing activities and idle does not reset the fallback', () => {
  const inst = instance(['idle']);
  AssetManager.setActivity(inst, 2);
  inst.mixer.update(0.25);
  for (const code of [2, 3, 1, 4, 0, 3, 0]) {
    AssetManager.setActivity(inst, code);
  }
  assert.equal(inst.clips.idle.time, 0.25);
  assert.equal(calls(inst.clips.idle, 'reset'), 1);
  assert.equal(calls(inst.clips.idle, 'fadeIn'), 1);
  assert.equal(calls(inst.clips.idle, 'play'), 1);
  assert.equal(calls(inst.clips.idle, 'fadeOut'), 0);
});

test('leaving a fallback fades idle out and the available action in', () => {
  const inst = instance(['idle', 'move']);
  AssetManager.setActivity(inst, 2);
  inst.mixer.update(0.2);
  AssetManager.setActivity(inst, 1);
  assert.equal(inst.currentAction, 'move');
  assert.equal(calls(inst.clips.idle, 'reset'), 1);
  assert.equal(calls(inst.clips.idle, 'fadeOut'), 1);
  assert.deepEqual(inst.clips.idle.fadeOut.mock.calls[0].arguments, [0.15]);
  assert.equal(calls(inst.clips.move, 'reset'), 1);
  assert.deepEqual(inst.clips.move.fadeIn.mock.calls[0].arguments, [0.15]);
  inst.mixer.update(0.2);
  assert.equal(inst.clips.idle.getEffectiveWeight(), 0);
  assert.equal(inst.clips.move.getEffectiveWeight(), 1);
});

test('entering a fallback fades the previous available action out only once', () => {
  const inst = instance(['idle', 'move']);
  AssetManager.setActivity(inst, 1);
  AssetManager.setActivity(inst, 3);
  AssetManager.setActivity(inst, 4);
  assert.equal(inst.currentAction, 'idle');
  assert.equal(calls(inst.clips.move, 'fadeOut'), 1);
  assert.equal(calls(inst.clips.idle, 'reset'), 1);
  assert.equal(calls(inst.clips.idle, 'play'), 1);
});

test('different state keys sharing one AnimationAction do not restart it', () => {
  const inst = instance(['idle']);
  inst.clips.move = inst.clips.idle;
  AssetManager.setActivity(inst, 0);
  inst.mixer.update(0.25);
  AssetManager.setActivity(inst, 1);
  assert.equal(inst.currentAction, 'move');
  AssetManager.setActivity(inst, 2);
  assert.equal(inst.currentAction, 'idle');
  assert.equal(inst.clips.idle.time, 0.25);
  assert.equal(calls(inst.clips.idle, 'reset'), 1);
  assert.equal(calls(inst.clips.idle, 'fadeOut'), 0);
});

test('missing mixer is a no-op', () => {
  const inst = instance(['idle']);
  inst.mixer = null;
  AssetManager.setActivity(inst, 2);
  assert.equal(inst.currentAction, null);
  assert.equal(calls(inst.clips.idle, 'reset'), 0);
});

test('missing desired and idle clips leaves the current action untouched', () => {
  const inst = instance(['move']);
  AssetManager.setActivity(inst, 2);
  assert.equal(inst.currentAction, null);
  AssetManager.setActivity(inst, 1);
  AssetManager.setActivity(inst, 2);
  assert.equal(inst.currentAction, 'move');
  assert.equal(calls(inst.clips.move, 'reset'), 1);
  assert.equal(calls(inst.clips.move, 'fadeOut'), 0);
});

test('empty clip map is a no-op', () => {
  const inst = instance([]);
  AssetManager.setActivity(inst, 0);
  assert.equal(inst.currentAction, null);
});
