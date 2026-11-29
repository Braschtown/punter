// Winner analysis: every settled Australian thoroughbred race in a date range, from Ladbrokes results.
//
// For every runner it records the race, the closing price, the market's view (rank, move since first seen) and
// the Ladbrokes form block, and whether it won. Then, for each trait (barrier, up, speed map, jockey and so on):
// - how often runners with that trait won, against how often the closing prices said they should (A/E), and
// - the flat $1 return at the closing price, with a 95% interval resampled by race.
// A trait only matters for betting if the market misprices it, so A/E and ROI matter more than the raw strike rate.
//
// Every group is also split into a discovery period and a check period (the last third of the dates). A group
// only counts as "holds up" if it is positive in both. With this many groups, some will look good by chance.
//
// Writes winners/report-FROM_TO.json, winners/winners-FROM_TO.csv (one row per winner) and
// winners/runners-FROM_TO.csv (one row per runner, for your own analysis).
// Usage: node scripts/winners.mjs 2026-11-08 2026-11-28

import { raceClass, isMetro, upNumber } from './lib/forward.mjs';
import { roiWithCI, wilson } from './lib/maths.mjs';
import { readJson, writeJson, DATA_DIR } from './lib/store.mjs';
import { addDays, stamp } from './lib/time.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';

const MIN_GROUP = 30; // runners; smaller groups are listed but never counted
const MIN_HOLDS = 100; // runners before a group can be flagged as holding up in both periods
const MIN_PEOPLE = 20; // rides or starters before a jockey or trainer gets their own group
const r4 = (x) => (x === null || x === undefined || Number.isNaN(x) ? null : Math.round(x * 10000) / 10000);
const nextDay = (d) => addDays(`${d}T00:00:00Z`, 1).toISOString().slice(0, 10);

// ---------- Trait definitions. Each returns [sortKey, label] or null. ----------

const band = (x, edges, labels) => {
  if (x === null || x === undefined) return null;
  const i = edges.findIndex((e) => x < e);
  return [i === -1 ? edges.length : i, labels[i === -1 ? edges.length : i]];
};

function condition(tc) {
  const s = String(tc || '').toLowerCase();
  if (!s) return null;
  for (const [i, k] of ['firm', 'good', 'soft', 'heavy', 'synthetic'].entries()) if (s.includes(k)) return [i, k[0].toUpperCase() + k.slice(1)];
  return [9, 'Other'];
}

function upLabel(ls) {
  const n = upNumber(ls);
  if (n === null) return null;
  if (n === 0) return [0, 'Debut'];
  const spelled = String(ls).toLowerCase().includes('x');
  if (!spelled) return [5, 'No spell in recent form'];
  return n <= 3 ? [n, ['', 'First up', 'Second up', 'Third up'][n]] : [4, 'Fourth up or later'];
}

function lastLabel(ls) {
  const s = String(ls ?? '').trim().toLowerCase();
  if (ls === null || ls === undefined) return null;
  if (!s) return [0, 'Debut'];
  const c = s.slice(-1);
  if (c === 'x') return [5, 'Spell (first up)'];
  if (c === '1') return [1, 'Won'];
  if (c === '2' || c === '3') return [2, '2nd or 3rd'];
  if (c === '0') return [4, '10th or worse'];
  if (/[4-9]/.test(c)) return [3, '4th to 9th'];
  return [6, 'Other (fell, failed to finish)'];
}

/** Traits shared by every runner in a race. Their A/E is 1 by construction, so only ROI (the margin) means anything. */
export const RACE_LEVEL = new Set(['field', 'class', 'distance', 'going', 'metro', 'state', 'track', 'weekday']);

export const TRAITS = {
  price: { label: 'Closing price', get: (r) => band(r.close, [2, 3, 5, 8, 13, 21], ['Under $2', '$2 to $2.99', '$3 to $4.99', '$5 to $7.99', '$8 to $12.99', '$13 to $20.99', '$21 or more']) },
  rank: { label: 'Market rank at the close', get: (r) => band(r.rank, [2, 3, 4, 7], ['Favourite', 'Second favourite', 'Third favourite', '4th to 6th in the market', '7th or longer']) },
  move: {
    label: 'Price move since first seen',
    get: (r) => (r.move === null ? [9, 'No early price'] : r.move >= 0.25 ? [0, 'Firmed 25% or more'] : r.move >= 0.1 ? [1, 'Firmed 10 to 25%'] : r.move > -0.1 ? [2, 'Steady (within 10%)'] : r.move > -0.25 ? [3, 'Drifted 10 to 25%'] : [4, 'Drifted 25% or more']),
  },
  field: { label: 'Field size', get: (r) => band(r.field, [8, 11, 14], ['7 or fewer', '8 to 10', '11 to 13', '14 or more']) },
  barrier: { label: 'Barrier', get: (r) => band(r.barrier, [3, 5, 7, 10], ['1 or 2', '3 or 4', '5 or 6', '7 to 9', '10 or wider']) },
  barrierRel: { label: 'Barrier, relative to the field', get: (r) => (r.barrier && r.field ? band(r.barrier / r.field, [0.34, 0.67], ['Inside third', 'Middle third', 'Outside third']) : null) },
  up: { label: 'Runs since a spell', get: (r) => upLabel(r.lastStarts) },
  last: { label: 'Last start', get: (r) => lastLabel(r.lastStarts) },
  speedmap: {
    label: 'Speed map position',
    get: (r) => (r.speedmap ? [['Leader', 'Pace', 'Off Pace', 'Midfield', 'Off Midfield', 'Backmarker'].indexOf(r.speedmap) + 1 || 9, r.speedmap] : [10, 'No speed map']),
  },
  weightRank: { label: 'Weight in the field', get: (r) => (r.weight === null || r.weightMax === r.weightMin ? null : r.weight === r.weightMax ? [0, 'Top weight'] : r.weight === r.weightMin ? [2, 'Bottom weight'] : [1, 'In between']) },
  weight: { label: 'Weight carried', get: (r) => band(r.weight, [55, 57, 59, 61], ['Under 55kg', '55 to 56.5kg', '57 to 58.5kg', '59 to 60.5kg', '61kg or more']) },
  claim: { label: 'Apprentice claim', get: (r) => (r.weight === null ? null : r.claim > 0 ? [1, 'Claiming'] : [0, 'No claim']) },
  age: { label: 'Age', get: (r) => (r.age ? band(r.age, [3, 4, 5, 6], ['2', '3', '4', '5', '6 or older']) : null) },
  sex: { label: 'Sex', get: (r) => ({ F: [0, 'Filly'], M: [1, 'Mare'], C: [2, 'Colt'], G: [3, 'Gelding'], H: [4, 'Horse'], R: [5, 'Rig'] }[r.sex] || (r.sex ? [9, r.sex] : null)) },
  class: { label: 'Class', get: (r) => [['Group 1', 'Group 2', 'Group 3', 'Listed', 'Restricted', 'Handicap', 'Maiden', 'Other'].indexOf(r.class) + 100 || 50, r.class] },
  distance: { label: 'Distance', get: (r) => band(r.distance, [1101, 1400, 1800, 2200], ['Up to 1100m', '1101 to 1399m', '1400 to 1799m', '1800 to 2199m', '2200m or more']) },
  going: { label: 'Track condition', get: (r) => condition(r.trackCondition) },
  metro: { label: 'Metro or country', get: (r) => (r.metro ? [0, 'Metro'] : [1, 'Country and provincial']) },
  state: { label: 'State', get: (r) => (r.state ? [0, r.state] : null) },
  track: { label: 'Track', get: (r) => [0, r.track] },
  weekday: { label: 'Day of the week', get: (r) => { const d = new Date(`${r.date}T00:00:00Z`).getUTCDay(); return [(d + 6) % 7, ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d]]; } },
  jockey: { label: 'Jockey', people: true, get: (r) => (r.jockey ? [0, r.jockey] : null) },
  trainer: { label: 'Trainer', people: true, get: (r) => (r.trainer ? [0, r.trainer] : null) },
  // Two layers that punters commonly combine.
  favGoing: { label: 'Favourite, by track condition', get: (r) => (r.rank === 1 ? condition(r.trackCondition) : null) },
  leaderDist: { label: 'Speed map leader, by distance', get: (r) => (r.speedmap === 'Leader' ? TRAITS.distance.get(r) : null) },
};

// ---------- Load ----------

export async function loadRunners(from, to) {
  const rows = [];
  const skipped = { notFinal: 0, abandoned: 0, noClose: 0 };
  for (let d = from; d <= to; d = nextDay(d)) {
    const races = (await readJson(`races/${d}.json`, { races: {} })).races;
    const results = (await readJson(`results/${d}.json`, { races: {} })).races;
    const fwd = (await readJson(`forward/${d}.json`, { races: {} })).races;
    const back = (await readJson(`backfill/form-${d}.json`, { races: {} })).races;
    const snaps = (await readJson(`snapshots/${d}.json`, { races: {} })).races;
    for (const [id, meta] of Object.entries(races)) {
      if (meta.code !== 'thoroughbred') continue;
      const res = results[id];
      if (!res?.final) { skipped.notFinal++; continue; }
      if (res.abandoned) { skipped.abandoned++; continue; }
      const scratched = new Set((res.runners || []).filter((x) => x.scratched).map((x) => x.runnerId));
      const close = res.closePrices || {};
      const locked = fwd[id];
      const formSrc = locked ? 'locked before the jump' : back[id] ? 'fetched after the race' : 'none';
      const formRunners = locked?.runners || back[id]?.runners || [];
      const formBy = Object.fromEntries(formRunners.map((x) => [x.runnerId, x]));
      const raceInfo = locked?.race || back[id]?.race || {};
      const name = raceInfo.description || raceInfo.name || meta.name;
      const live = Object.keys(close).filter((rid) => !scratched.has(rid) && close[rid] > 1);
      if (live.length < 2) { skipped.noClose++; continue; }
      const winners = (res.placings || []).filter((p) => p.position === 1).map((p) => p.runnerId);
      const second = (res.placings || []).find((p) => p.position === 2);
      const book = live.reduce((s, rid) => s + 1 / close[rid], 0);
      const prices = live.map((rid) => close[rid]).sort((a, b) => a - b);
      const weights = live.map((rid) => formBy[rid]?.form?.weight).filter((w) => typeof w === 'number');
      const snap = snaps[id]?.runners || {};
      for (const rid of live) {
        const f = formBy[rid]?.form || {};
        const s = snap[rid] || {};
        const early = s.early && s.early.minsToJump >= 30 ? s.early.price : null;
        const placing = (res.placings || []).find((p) => p.runnerId === rid);
        rows.push({
          date: d, raceId: id, track: meta.track, state: meta.state, raceNumber: meta.raceNumber, raceName: name,
          class: raceClass(name, raceInfo.group), distance: raceInfo.distance ?? meta.distance ?? null,
          trackCondition: raceInfo.trackCondition || meta.trackCondition || null, metro: isMetro(meta.track),
          field: live.length, formSource: formSrc,
          runnerId: rid, name: formBy[rid]?.name || s.name || null, number: formBy[rid]?.number ?? s.number ?? null,
          barrier: formBy[rid]?.barrier ?? s.barrier ?? null,
          close: close[rid], early, move: early ? (1 / close[rid]) / (1 / early) - 1 : null,
          rank: prices.indexOf(close[rid]) + 1, chance: 1 / close[rid] / book, book,
          won: winners.includes(rid) ? 1 / winners.length : 0, deadHeat: winners.length > 1 && winners.includes(rid),
          position: placing?.position ?? null, marginToSecond: winners.includes(rid) && second ? second.margin ?? null : null,
          lastStarts: f.lastStarts ?? null, weight: typeof f.weight === 'number' ? f.weight : null, claim: f.claim ?? 0,
          weightMax: weights.length ? Math.max(...weights) : null, weightMin: weights.length ? Math.min(...weights) : null,
          jockey: f.jockey ?? null, trainer: f.trainer ?? null, age: f.age ?? null, sex: f.sex ?? null,
          speedmap: f.speedmap ?? null, gear: f.gear ?? null,
        });
      }
    }
  }
  return { rows, skipped };
}

// ---------- Group stats ----------

function stats(rows, checkFrom) {
  const byRace = new Map();
  let wins = 0;
  let expected = 0;
  for (const r of rows) {
    wins += r.won;
    expected += r.chance;
    const x = byRace.get(r.raceId) || { date: r.date, staked: 0, returned: 0 };
    x.staked += 1;
    x.returned += r.won * r.close;
    byRace.set(r.raceId, x);
  }
  const races = [...byRace.values()];
  const all = roiWithCI(races);
  const part = (pred) => {
    const rs = rows.filter(pred);
    const st = rs.length;
    const ret = rs.reduce((s, r) => s + r.won * r.close, 0);
    const w = rs.reduce((s, r) => s + r.won, 0);
    const e = rs.reduce((s, r) => s + r.chance, 0);
    return { runners: st, wins: r4(w), ae: e ? r4(w / e) : null, roi: st ? r4((ret - st) / st) : null };
  };
  const disc = part((r) => r.date < checkFrom);
  const chk = part((r) => r.date >= checkFrom);
  const ci = wilson(Math.round(wins), rows.length);
  return {
    runners: rows.length, races: races.length, wins: r4(wins), strike: r4(wins / rows.length), strikeCi: ci ? ci.map(r4) : null,
    expected: r4(expected), ae: expected ? r4(wins / expected) : null,
    roi: r4(all.roi), roiCi: all.ci && all.ci.every(Number.isFinite) ? all.ci.map(r4) : null,
    shareOfWinners: null, shareOfRunners: null,
    discovery: disc, check: chk,
    holdsUp: rows.length >= MIN_HOLDS && disc.runners >= 50 && chk.runners >= 25 && disc.ae > 1 && chk.ae > 1 && disc.roi > 0 && chk.roi > 0,
  };
}

export function analyseWinners(rows, { checkFrom }) {
  const totalWins = rows.reduce((s, r) => s + r.won, 0);
  const overall = stats(rows, checkFrom);
  const traits = [];
  let groupsTested = 0;
  for (const [id, t] of Object.entries(TRAITS)) {
    const groups = new Map();
    for (const r of rows) {
      const g = t.get(r);
      if (!g) continue;
      const k = `${g[0]}|${g[1]}`;
      (groups.get(k) || groups.set(k, { key: g[0], label: g[1], rows: [] }).get(k)).rows.push(r);
    }
    let list = [...groups.values()];
    if (t.people) list = list.filter((g) => g.rows.length >= MIN_PEOPLE);
    const covered = list.reduce((s, g) => s + g.rows.length, 0);
    const out = list.map((g) => {
      const s = stats(g.rows, checkFrom);
      s.shareOfWinners = r4(s.wins / totalWins);
      s.shareOfRunners = r4(g.rows.length / rows.length);
      if (g.rows.length >= MIN_GROUP) groupsTested++;
      if (RACE_LEVEL.has(id)) { s.ae = null; s.discovery.ae = null; s.check.ae = null; s.holdsUp = false; }
      return { label: g.label, key: g.key, ...s };
    });
    out.sort((a, b) => (t.people ? b.runners - a.runners : (a.key < b.key ? -1 : a.key > b.key ? 1 : a.label.localeCompare(b.label))));
    out.forEach((g) => delete g.key);
    traits.push({ id, label: t.label, raceLevel: RACE_LEVEL.has(id), coveredRunners: covered, groups: out });
  }
  return { overall, traits, groupsTested };
}

// ---------- Output ----------

const csvCell = (v) => (v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const toCsv = (rows, cols) => [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(typeof r[c] === 'number' ? r4(r[c]) : r[c])).join(','))].join('\n') + '\n';

const RUNNER_COLS = ['date', 'track', 'state', 'raceNumber', 'raceName', 'class', 'distance', 'trackCondition', 'metro', 'field', 'number', 'name', 'barrier',
  'close', 'early', 'move', 'rank', 'chance', 'won', 'position', 'lastStarts', 'weight', 'claim', 'jockey', 'trainer', 'age', 'sex', 'speedmap', 'formSource'];
const WINNER_COLS = [...RUNNER_COLS.filter((c) => c !== 'won' && c !== 'position'), 'deadHeat', 'marginToSecond', 'up', 'lastStart'];

async function main() {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) throw new Error('Usage: node scripts/winners.mjs FROM TO (Brisbane dates)');
  const { rows, skipped } = await loadRunners(from, to);
  const dates = [...new Set(rows.map((r) => r.date))].sort();
  const checkFrom = dates[Math.floor(dates.length * (2 / 3))];
  const report = analyseWinners(rows, { checkFrom });
  const winners = rows.filter((r) => r.won > 0).map((r) => ({ ...r, up: upLabel(r.lastStarts)?.[1] ?? null, lastStart: lastLabel(r.lastStarts)?.[1] ?? null }));
  const races = new Set(rows.map((r) => r.raceId)).size;
  const sorted = (xs) => [...xs].sort((a, b) => a - b);
  const q = (xs, p) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];
  const wp = sorted(winners.map((r) => r.close));
  const share = (pred) => r4(winners.filter(pred).length / winners.length);
  const bookByRace = [...new Map(rows.map((r) => [r.raceId, r.book])).values()];
  const profile = {
    medianPrice: q(wp, 0.5), quartiles: [q(wp, 0.25), q(wp, 0.75)],
    favourite: share((r) => r.rank === 1), topThreeInMarket: share((r) => r.rank <= 3), outsideTopSix: share((r) => r.rank > 6),
    under5: share((r) => r.close < 5), over20: share((r) => r.close > 20),
    firmed10: share((r) => r.move !== null && r.move >= 0.1), drifted10: share((r) => r.move !== null && r.move <= -0.1),
    medianMargin: q(sorted(winners.filter((r) => r.marginToSecond !== null).map((r) => r.marginToSecond)), 0.5),
    meanBook: r4(bookByRace.reduce((a, b) => a + b, 0) / bookByRace.length),
  };
  const out = {
    generated: stamp(), from, to, source: 'Ladbrokes results and final fixed win prices',
    races, runners: rows.length, winners: winners.length, skipped,
    formSource: Object.fromEntries(['locked before the jump', 'fetched after the race', 'none'].map((k) => [k, new Set(rows.filter((r) => r.formSource === k).map((r) => r.raceId)).size])),
    earlyPriceRunners: rows.filter((r) => r.early).length,
    split: { discovery: [dates[0], dates[dates.indexOf(checkFrom) - 1]], check: [checkFrom, dates.at(-1)] },
    minGroup: MIN_GROUP, minHolds: MIN_HOLDS, winnerProfile: profile,
    ...report,
  };
  const base = `winners/${from}_${to}`;
  await writeJson(`${base}-report.json`, out);
  await fs.writeFile(path.join(DATA_DIR, `${base}-winners.csv`), toCsv(winners, WINNER_COLS));
  await fs.writeFile(path.join(DATA_DIR, `${base}-runners.csv`), toCsv(rows, RUNNER_COLS));
  console.log(`${races} races, ${rows.length} runners, ${winners.length} winners. Skipped ${JSON.stringify(skipped)}. Form: ${JSON.stringify(out.formSource)}. Groups tested: ${report.groupsTested}`);
}

if (process.argv[1]?.endsWith('winners.mjs')) await main();
