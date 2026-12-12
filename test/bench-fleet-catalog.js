// After building, run node test/bench-fleet-catalog.js. No network or devices.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { listFleetTools } from '../dist/remote-device/fleet/plugin-server.js';
import { listPublicFleetTools } from '../dist/remote-device/fleet/plugin-server-modern.js';

// Original public tools/list preparation, retained only for comparison.
const rebuild = async () => ({ tools: listFleetTools().tools.map(({ icons, ...tool }) => tool) });
const cached = async () => listPublicFleetTools();
const original = await rebuild();
const first = await cached();
assert.deepEqual(first, original);
assert.equal(JSON.stringify(first), JSON.stringify(original));

let checksum = 0;
async function measure(read, serialize, count) {
  const start = performance.now();
  for (let n = 0; n < count; n++) {
    const listing = await read();
    // Consume variable entries even in the preparation-only microbenchmark.
    checksum += serialize ? JSON.stringify(listing).length : listing.tools[n % listing.tools.length].name.length;
  }
  return (performance.now() - start) * 1000 / count;
}

for (const serialize of [false, true]) {
  const sample = [[], []];
  const methods = [rebuild, cached];
  for (let round = 0; round < 13; round++) {
    for (const i of round % 2 ? [1, 0] : [0, 1]) {
      const us = await measure(methods[i], serialize, 600);
      if (round >= 2) sample[i].push(us);
    }
  }
  const [before, after] = sample.map(values => values.sort((a, b) => a - b)[5]);
  console.log(JSON.stringify({
    phase: serialize ? 'prepare_and_stringify' : 'prepare_only',
    rounds: 11, perRound: 600, tools: first.tools.length,
    medianUsBefore: before, medianUsAfter: after, speedup: before / after,
  }));
}
assert.ok(checksum > 0);
