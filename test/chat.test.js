import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHAT_MAX_LEN, cleanChat, cleanName, GAME_VERSION, PROTOCOL_VERSION } from '../src/net/protocol.js';

test('cleanChat trims, collapses whitespace/control chars, and enforces CHAT_MAX_LEN', () => {
  assert.equal(cleanChat(''), '');
  assert.equal(cleanChat('   \n\t  '), '');
  assert.equal(cleanChat(null), '');
  assert.equal(cleanChat(undefined), '');
  assert.equal(cleanChat('  hello   world \x00\x1f!  '), 'hello world !');
  const long = 'a'.repeat(CHAT_MAX_LEN + 50);
  assert.equal(cleanChat(long).length, CHAT_MAX_LEN);
});

test('cleanName preserves normal names and falls back to Player when blank', () => {
  assert.equal(cleanName('Kenny'), 'Kenny');
  assert.equal(cleanName('  Kenny  '), 'Kenny');
  assert.equal(cleanName('   '), 'Player');
});

test('protocol version and game version bumped for live name sync release', () => {
  assert.equal(GAME_VERSION, '2.8');
  assert.equal(PROTOCOL_VERSION, 28);
  assert.equal(CHAT_MAX_LEN, 120);
});
