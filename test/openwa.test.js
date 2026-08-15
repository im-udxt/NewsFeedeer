import test from 'node:test';
import assert from 'node:assert/strict';
import { isConnectedStatus } from '../dist/deliver/openwa.js';

test('recognises the gateway ready state', () => {
  assert.equal(isConnectedStatus('ready'), true);
});

test('is case insensitive', () => {
  assert.equal(isConnectedStatus('READY'), true);
  assert.equal(isConnectedStatus('Ready'), true);
  assert.equal(isConnectedStatus('  ready  '), true);
});

test('rejects pre-connection states', () => {
  for (const state of ['created', 'initializing', 'qr_ready', 'authenticating', 'disconnected', 'action_required', 'failed']) {
    assert.equal(isConnectedStatus(state), false, `${state} must not count as connected`);
  }
});

test('rejects empty and missing values', () => {
  assert.equal(isConnectedStatus(''), false);
  assert.equal(isConnectedStatus(null), false);
  assert.equal(isConnectedStatus(undefined), false);
});
