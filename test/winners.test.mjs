import assert from 'node:assert/strict';
import test from 'node:test';
import { analyseWinners, TRAITS } from '../scripts/winners.mjs';

const runner = (raceId, close, won, extra = {}) => ({
  date: '2026-11-10', raceId, track: 'Scone', state: 'NSW', distance: 1200, trackCondition: 'Good 4', field: 2,
  close, chance: 0, won, rank: 0, move: null, barrier: 1, lastStarts: '1x', weight: 58, weightMax: 58, weightMin: 56, ...extra,
});

function race(id, prices, winner, extra = {}) {
  const book = prices.reduce((s, p) => s + 1 / p, 0);
  const sorted = [...prices].sort((a, b) => a - b);
  return prices.map((p, i) => runner(id, p, i === winner ? 1 : 0, { chance: 1 / p / book, rank: sorted.indexOf(p) + 1, ...extra }));
}

test('A/E compares wins with the closing market, ROI is flat $1 at the close', () => {
  // Two races, $2 and $3 each. Normalised chances 0.6 and 0.4. Favourite wins both.
  const rows = [...race('a', [2, 3], 0), ...race('b', [2, 3], 0)];
  const out = analyseWinners(rows, { checkFrom: '2026-11-20' });
  const rank = out.traits.find((t) => t.id === 'rank');
  const fav = rank.groups.find((g) => g.label === 'Favourite');
  assert.equal(fav.wins, 2);
  assert.equal(fav.ae, Math.round((2 / 1.2) * 10000) / 10000);
  assert.equal(fav.roi, 1); // $2 back on each $1
  assert.equal(out.overall.ae, 1); // across a whole race, A/E is always 1
});

test('race-level traits report no A/E, because it is 1 by construction', () => {
  const rows = [...race('a', [2, 3], 1)];
  const going = analyseWinners(rows, { checkFrom: '2026-11-20' }).traits.find((t) => t.id === 'going');
  assert.equal(going.raceLevel, true);
  assert.equal(going.groups[0].ae, null);
});

test('trait labels read the form string', () => {
  assert.equal(TRAITS.up.get({ lastStarts: '12x' })[1], 'First up');
  assert.equal(TRAITS.up.get({ lastStarts: '' })[1], 'Debut');
  assert.equal(TRAITS.last.get({ lastStarts: '3x0' })[1], '10th or worse');
  assert.equal(TRAITS.weightRank.get({ weight: 60, weightMax: 60, weightMin: 54 })[1], 'Top weight');
});
