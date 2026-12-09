import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHAT_MAX_LEN, cleanChat, GAME_VERSION, PROTOCOL_VERSION } from '../src/net/protocol.js';

test('cleanChat trims, collapses whitespace/control chars, and enforces CHAT_MAX_LEN', () => {
  assert.equal(cleanChat(''), '');
  assert.equal(cleanChat('   \n\t  '), '');
  assert.equal(cleanChat(null), '');
  assert.equal(cleanChat(undefined), '');
  assert.equal(cleanChat('  hello   world \x00\x1f!  '), 'hello world !');
  const long = 'a'.repeat(CHAT_MAX_LEN + 50);
  assert.equal(cleanChat(long).length, CHAT_MAX_LEN);
});

test('protocol version and game version bumped for chat release', () => {
  assert.equal(GAME_VERSION, '2.7');
  assert.equal(PROTOCOL_VERSION, 27);
  assert.equal(CHAT_MAX_LEN, 120);
});
