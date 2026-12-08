// CS 1.6 economy rules: $800 start, $16,000 cap, flat $300 kills, round win
// rewards ($2,500-$3,600), loss streaks ($1,400..$3,400 or $3,000 after 2+
// consecutive wins), bomb plant loss bonus (+$800), hostage rescue bonus
// (+$850/hostage win or loss), and $0 for living Reds on a bomb timeout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/sim/game.js';
import { MAPS } from '../src/maps/index.js';
import { WEAPONS } from '../src/sim/weapons.js';
import {
  START_MONEY, MAX_MONEY, KILL_REWARD, ROUND_WIN_REWARD,
  LOSS_BASE, LOSS_STEP, LOSS_MAX, LOSS_MAX_AFTER_STREAK,
  BOMB_PLANT_REWARD, HOSTAGE_RESCUE_REWARD,
  TICK_DT, ROUND_FREEZE, ROUND_END_TIME,
} from '../src/sim/constants.js';
import { endRound, startRound } from '../src/sim/objective.js';

function run(g, seconds) {
  const n = Math.round(seconds / TICK_DT);
  for (let i = 0; i < n; i++) g.tick(new Map());
}

function bombGame() {
  const g = new Game(MAPS.canal, { seed: 11, mode: 'teams' });
  const r1 = g.addPlayer({ name: 'Red1', team: 'red' });
  const r2 = g.addPlayer({ name: 'Red2', team: 'red', isBot: true });
  const b1 = g.addPlayer({ name: 'Blue1', team: 'blue' });
  const b2 = g.addPlayer({ name: 'Blue2', team: 'blue', isBot: true });
  g.restartMatch();
  run(g, ROUND_FREEZE + 0.05);
  return { g, r1, r2, b1, b2 };
}

function hostageGame() {
  const g = new Game(MAPS.harbor, { seed: 12, mode: 'teams' });
  const r1 = g.addPlayer({ name: 'Red1', team: 'red' });
  const b1 = g.addPlayer({ name: 'Blue1', team: 'blue' });
  const b2 = g.addPlayer({ name: 'Blue2', team: 'blue', isBot: true });
  g.restartMatch();
  run(g, ROUND_FREEZE + 0.05);
  return { g, r1, b1, b2 };
}

function zeroMoney(g) {
  for (const p of g.players) p.money = 0;
}

function nextLiveRound(g) {
  // Keep match alive even when testing > 7 rounds.
  g.rounds.red = 0;
  g.rounds.blue = 0;
  g.match.state = 'live';
  startRound(g);
  g.round.state = 'live';
  for (const p of g.players) p.frozenUntil = 0;
}

test('default starting money is $800 and cap is $16,000', () => {
  assert.equal(START_MONEY, 800);
  assert.equal(MAX_MONEY, 16000);
  const { g, r1, b1 } = bombGame();
  assert.equal(r1.money, 800);
  assert.equal(b1.money, 800);
  r1.money = 15800;
  g.kill(b1, r1, WEAPONS.ak47, false, false);
  assert.equal(r1.money, 16000, 'kill reward capped at $16,000');
  r1.money = 15000;
  endRound(g, 'red', 'eliminated');
  assert.equal(r1.money, 16000, 'round reward capped at $16,000');
});

test('every enemy kill pays flat $300 regardless of weapon (and $0 in Gun Game)', () => {
  assert.equal(KILL_REWARD, 300);
  const { g, r1, b1 } = bombGame();
  r1.money = 0;
  const weapons = [WEAPONS.usp, WEAPONS.mp5, WEAPONS.ak47, WEAPONS.awp, WEAPONS.m3, WEAPONS.knife, WEAPONS.hegrenade];
  for (const w of weapons) {
    b1.alive = true;
    g.kill(b1, r1, w, false, false);
  }
  assert.equal(r1.money, 300 * weapons.length);

  const gg = new Game(MAPS.yard, { seed: 1, mode: 'gungame' });
  const a = gg.addPlayer({ name: 'A' });
  const b = gg.addPlayer({ name: 'B' });
  gg.restartMatch();
  a.money = 0;
  gg.kill(b, a, WEAPONS.usp, false, false);
  assert.equal(a.money, 0);
});

test('round win payouts match mode and win reason ($2,500 to $3,600)', () => {
  // Bomb Defusal
  const bombCases = [
    ['red', 'bomb', 3500],
    ['red', 'eliminated', 3250],
    ['blue', 'defused', 3600],
    ['blue', 'eliminated', 3250],
    ['blue', 'time', 3250],
  ];
  for (const [winner, reason, expected] of bombCases) {
    const { g, r1, b1 } = bombGame();
    zeroMoney(g);
    if (reason === 'bomb' || reason === 'defused') g.round.planted = true;
    endRound(g, winner, reason);
    const p = winner === 'red' ? r1 : b1;
    assert.equal(p.money, expected, `bomb ${winner} ${reason} = $${expected}`);
    assert.equal(ROUND_WIN_REWARD.bomb[reason], expected);
  }

  // Hostage Rescue (with 0 hostages rescued for elimination/time, 1 rescued for rescued)
  const hostageCases = [
    ['blue', 'eliminated', 3000],
    ['red', 'eliminated', 3000],
    ['red', 'time', 3250],
  ];
  for (const [winner, reason, expected] of hostageCases) {
    const { g, r1, b1 } = hostageGame();
    zeroMoney(g);
    endRound(g, winner, reason);
    const p = winner === 'red' ? r1 : b1;
    assert.equal(p.money, expected, `hostage ${winner} ${reason} = $${expected}`);
    assert.equal(ROUND_WIN_REWARD.hostage[reason], expected);
  }
  // Hostage rescue win: $2,500 base + $850 per rescued hostage.
  {
    const { g, b1, b2 } = hostageGame();
    zeroMoney(g);
    g.hostages[0].state = 'rescued';
    g.hostages[0].alive = false;
    endRound(g, 'blue', 'rescued');
    assert.equal(ROUND_WIN_REWARD.hostage.rescued, 2500);
    assert.equal(b1.money, 2500 + 850);
    assert.equal(b2.money, 2500 + 850);
  }
});

test('loss streak pays $1,400 + $500 per consecutive loss up to $3,400, and 1 win resets it', () => {
  assert.equal(LOSS_BASE, 1400);
  assert.equal(LOSS_STEP, 500);
  assert.equal(LOSS_MAX, 3400);
  const { g, r1 } = bombGame();
  const got = [];
  for (let i = 0; i < 6; i++) {
    if (i > 0) nextLiveRound(g);
    zeroMoney(g);
    endRound(g, 'blue', 'eliminated');
    got.push(r1.money);
  }
  assert.deepEqual(got, [1400, 1900, 2400, 2900, 3400, 3400]);

  // Winning a single round immediately resets the loss counter back to $1,400.
  nextLiveRound(g);
  endRound(g, 'red', 'eliminated');
  nextLiveRound(g);
  zeroMoney(g);
  endRound(g, 'blue', 'eliminated');
  assert.equal(r1.money, 1400, 'single win resets next loss to $1,400');

  // After only 1 win, loss cap remains $3,400.
  const afterOneWin = [r1.money];
  for (let i = 0; i < 4; i++) {
    nextLiveRound(g);
    zeroMoney(g);
    endRound(g, 'blue', 'eliminated');
    afterOneWin.push(r1.money);
  }
  assert.deepEqual(afterOneWin, [1400, 1900, 2400, 2900, 3400]);
});

test('winning 2+ rounds in a row caps the next loss streak at $3,000', () => {
  assert.equal(LOSS_MAX_AFTER_STREAK, 3000);
  const { g, r1 } = bombGame();
  // Red wins 2 rounds in a row.
  endRound(g, 'red', 'eliminated');
  nextLiveRound(g);
  endRound(g, 'red', 'eliminated');

  // Now Red loses 6 rounds in a row: capped at $3,000 instead of $3,400.
  const got = [];
  for (let i = 0; i < 6; i++) {
    nextLiveRound(g);
    zeroMoney(g);
    endRound(g, 'blue', 'eliminated');
    got.push(r1.money);
  }
  assert.deepEqual(got, [1400, 1900, 2400, 2900, 3000, 3000]);

  // Winning 1 round resets the cap back to $3,400 on the subsequent loss streak.
  nextLiveRound(g);
  endRound(g, 'red', 'eliminated');
  const recovered = [];
  for (let i = 0; i < 5; i++) {
    nextLiveRound(g);
    zeroMoney(g);
    endRound(g, 'blue', 'eliminated');
    recovered.push(r1.money);
  }
  assert.deepEqual(recovered, [1400, 1900, 2400, 2900, 3400]);
});

test('Red bomb plant bonus gives every Red player +$800 on top of loss bonus (e.g. $2,200 on pistol round)', () => {
  assert.equal(BOMB_PLANT_REWARD, 800);
  const { g, r1, r2, b1 } = bombGame();
  zeroMoney(g);
  // Plant bomb on pistol round, then Blue defuses.
  g.round.planted = true;
  g.bomb.state = 'defused';
  endRound(g, 'blue', 'defused');
  assert.equal(r1.money, 2200, 'planter gets $1,400 + $800 = $2,200');
  assert.equal(r2.money, 2200, 'every Red teammate gets $2,200');
  assert.equal(b1.money, 3600, 'Blue gets $3,600 for defuse win');

  // Winning after planting does NOT add the loss plant bonus on top of the $3,500 win.
  nextLiveRound(g);
  zeroMoney(g);
  g.round.planted = true;
  g.bomb.state = 'exploded';
  endRound(g, 'red', 'bomb');
  assert.equal(r1.money, 3500);
  assert.equal(r2.money, 3500);
});

test('Blue hostage rescue bonus gives every Blue player +$850 per rescued hostage even on a loss', () => {
  assert.equal(HOSTAGE_RESCUE_REWARD, 850);
  const { g, r1, b1, b2 } = hostageGame();
  zeroMoney(g);
  // Blue rescues 2 hostages, then loses the round by elimination.
  g.hostages[0].state = 'rescued'; g.hostages[0].alive = false;
  g.hostages[1].state = 'rescued'; g.hostages[1].alive = false;
  endRound(g, 'red', 'eliminated');
  assert.equal(b1.money, 1400 + 2 * 850, 'Blue1 gets $1,400 loss + $1,700 rescue bonus = $3,100');
  assert.equal(b2.money, 1400 + 2 * 850, 'Blue2 gets $1,400 loss + $1,700 rescue bonus = $3,100');
  assert.equal(r1.money, 3000, 'Red gets $3,000 elimination win');
});

test('surviving a Bomb Defusal time-out without planting pays $0 to living Reds only', () => {
  const { g, r1, r2, b1 } = bombGame();
  zeroMoney(g);
  // r1 stays alive, r2 is dead when timer expires without a plant.
  r1.alive = true;
  r2.alive = false;
  endRound(g, 'blue', 'time');
  assert.equal(r1.money, 0, 'living Red gets $0 on bomb timeout');
  assert.equal(r2.money, 1400, 'dead Red teammate still gets the loss bonus');
  assert.equal(b1.money, 3250, 'Blue gets $3,250 timeout win');

  // If a dead Red human takes over a Red bot and the bot survives timeout:
  // the bot gets $0, while the dead human's own balance gets the loss bonus.
  nextLiveRound(g);
  r1.money = 100;
  r2.money = 200;
  g.kill(r1, b1, null, false, false);
  assert.ok(g.takeOver(r1, r2));
  assert.equal(r1.alive, true);
  endRound(g, 'blue', 'time');
  run(g, ROUND_END_TIME + 0.1);
  assert.equal(r1.controlling, null);
  assert.equal(r2.money, 200, 'surviving bot body gets $0 on bomb timeout');
  assert.equal(r1.money, 100 + 1900, 'dead human gets 2nd consecutive loss bonus ($1,900)');
});
