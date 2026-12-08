import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/sim/game.js';
import { MAPS } from '../src/maps/index.js';
import {
  TICK_RATE, TICK_DT, FFA_KILL_LIMIT, TEAM_KILL_LIMIT, ROUND_WIN_LIMIT,
  winRuleKind, defaultWinLimit, cleanWinLimit,
} from '../src/sim/constants.js';
import { SNAP_EVERY, SEND_EVERY } from '../src/net/protocol.js';
import { endRound } from '../src/sim/objective.js';

test('all simulation and networking constants run at 120 ticks per second', () => {
  assert.equal(TICK_RATE, 120);
  assert.equal(TICK_DT, 1 / 120);
  assert.equal(TICK_RATE / SNAP_EVERY, 30);
  assert.equal(TICK_RATE / SEND_EVERY, 60);
});

test('winRuleKind, defaultWinLimit, and cleanWinLimit handle each mode and map', () => {
  assert.equal(winRuleKind('ffa', MAPS.yard), 'ffa');
  assert.equal(winRuleKind('teams', MAPS.yard), 'dm');
  assert.equal(winRuleKind('teams', MAPS.dunes), 'rounds');
  assert.equal(winRuleKind('teams', MAPS.warehouse), 'rounds');
  assert.equal(winRuleKind('gungame', MAPS.yard), 'gungame');
  assert.equal(winRuleKind('gungame', MAPS.dunes), 'gungame');

  assert.equal(defaultWinLimit('ffa', MAPS.yard), FFA_KILL_LIMIT);
  assert.equal(defaultWinLimit('teams', MAPS.yard), TEAM_KILL_LIMIT);
  assert.equal(defaultWinLimit('teams', MAPS.dunes), ROUND_WIN_LIMIT);
  assert.equal(defaultWinLimit('gungame', MAPS.yard), null);

  assert.equal(cleanWinLimit(1, 'ffa', MAPS.yard), 5);
  assert.equal(cleanWinLimit(300, 'ffa', MAPS.yard), 200);
  assert.equal(cleanWinLimit(15, 'ffa', MAPS.yard), 15);
  assert.equal(cleanWinLimit(0, 'teams', MAPS.dunes), ROUND_WIN_LIMIT);
  assert.equal(cleanWinLimit(1, 'teams', MAPS.dunes), 1);
  assert.equal(cleanWinLimit(50, 'teams', MAPS.dunes), 30);
  assert.equal(cleanWinLimit(13, 'teams', MAPS.dunes), 13);
  assert.equal(cleanWinLimit(10, 'gungame', MAPS.yard), null);
});

test('FFA match ends at custom winLimit instead of default 25 kills', () => {
  const g = new Game(MAPS.yard, { mode: 'ffa', winLimit: 6 });
  assert.equal(g.killLimit(), 6);
  const a = g.addPlayer({ name: 'A' });
  const b = g.addPlayer({ name: 'B' });
  for (let i = 0; i < 5; i++) {
    b.alive = true;
    b.health = 100;
    g.kill(b, a, 'ak47', false);
    assert.equal(g.match.state, 'live');
  }
  b.alive = true;
  b.health = 100;
  g.kill(b, a, 'ak47', false);
  assert.equal(g.match.state, 'over');
  assert.equal(g.match.winner, a.id);
});

test('Teams DM match ends at custom winLimit instead of default 50 team kills', () => {
  const g = new Game(MAPS.yard, { mode: 'teams', winLimit: 8 });
  assert.equal(g.killLimit(), 8);
  const r = g.addPlayer({ name: 'Red1', team: 'red' });
  const b = g.addPlayer({ name: 'Blue1', team: 'blue' });
  for (let i = 0; i < 7; i++) {
    b.alive = true;
    b.health = 100;
    g.kill(b, r, 'm4a1', false);
    assert.equal(g.match.state, 'live');
  }
  b.alive = true;
  b.health = 100;
  g.kill(b, r, 'm4a1', false);
  assert.equal(g.match.state, 'over');
  assert.equal(g.match.winnerTeam, 'red');
});

test('Objective round match ends at custom winLimit instead of default 7 rounds', () => {
  const g = new Game(MAPS.dunes, { mode: 'teams', winLimit: 3 });
  assert.equal(g.roundLimit(), 3);
  g.addPlayer({ name: 'Red1', team: 'red' });
  g.addPlayer({ name: 'Blue1', team: 'blue' });

  endRound(g, 'red', 'eliminated');
  assert.equal(g.rounds.red, 1);
  assert.equal(g.match.state, 'live');

  g.round.state = 'live';
  endRound(g, 'red', 'eliminated');
  assert.equal(g.rounds.red, 2);
  assert.equal(g.match.state, 'live');

  g.round.state = 'live';
  endRound(g, 'red', 'eliminated');
  assert.equal(g.rounds.red, 3);
  assert.equal(g.match.state, 'over');
  assert.equal(g.match.winnerTeam, 'red');
});

test('Gun Game stays on its weapon ladder and ignores custom winLimit', () => {
  const g = new Game(MAPS.yard, { mode: 'gungame', winLimit: 5 });
  assert.equal(g.winLimit, null);
  g.setWinLimit(10);
  assert.equal(g.winLimit, null);
});
