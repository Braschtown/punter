// One-off form backfill for settled thoroughbred races that have no locked pre-jump record in forward/DATE.json
// (collection of form started on 11 Nov 2026, and a few races were missed after that).
// Writes backfill/form-DATE.json. Ladbrokes still serves the pre-race form block after the race, and a spot check
// on 14 Nov matched the locked records runner for runner, but this form was fetched after the race: the
// report marks these races so they can be excluded.
//
// Usage: node scripts/backfill-form.mjs 2026-11-08 2026-11-28

import { fetchPrices } from './adapters/ladbrokes.mjs';
import { readJson, writeJson } from './lib/store.mjs';
import { addDays, stamp } from './lib/time.mjs';

const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error('Usage: node scripts/backfill-form.mjs FROM TO (Brisbane dates)');

for (let d = from; d <= to; d = addDays(`${d}T00:00:00Z`, 1).toISOString().slice(0, 10)) {
  const races = (await readJson(`races/${d}.json`, { races: {} })).races;
  const results = (await readJson(`results/${d}.json`, { races: {} })).races;
  const fwd = (await readJson(`forward/${d}.json`, { races: {} })).races;
  const prev = await readJson(`backfill/form-${d}.json`, null);
  const out = prev || { date: d, note: 'Form fetched from Ladbrokes after the race. See scripts/backfill-form.mjs.', races: {} };
  const todo = Object.keys(results).filter((id) => races[id]?.code === 'thoroughbred' && results[id].final && !results[id].abandoned && !fwd[id] && !out.races[id]);
  for (const id of todo) {
    try {
      const p = await fetchPrices(id);
      out.races[id] = {
        fetched: stamp(),
        race: p.race || null,
        runners: p.runners.map((r) => ({ runnerId: r.runnerId, name: r.name, number: r.number, barrier: r.barrier, form: r.form || null })),
      };
    } catch (e) {
      console.error(`${d} ${id}: ${e.message}`);
    }
  }
  if (todo.length) await writeJson(`backfill/form-${d}.json`, out);
  console.log(d, `fetched ${todo.length}`);
}
