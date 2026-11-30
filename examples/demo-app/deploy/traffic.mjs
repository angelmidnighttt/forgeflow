// Steady traffic to the demo app, so its error rate and latency have something to measure.
//   TARGETS              comma-separated URLs
//   REQUESTS_PER_SECOND  per target, default 4
const targets = (process.env.TARGETS ?? '')
  .split(',')
  .map((t) => t.trim())
  .filter(Boolean);
const rate = Math.max(0.1, Number(process.env.REQUESTS_PER_SECOND ?? 4) || 4);
if (targets.length === 0) {
  console.error('Set TARGETS');
  process.exit(1);
}

const counts = new Map(targets.map((t) => [t, { ok: 0, failed: 0 }]));

async function hit(target) {
  const count = counts.get(target);
  try {
    const res = await fetch(target, { signal: AbortSignal.timeout(10_000) });
    await res.arrayBuffer();
    if (res.ok) count.ok += 1;
    else count.failed += 1;
  } catch {
    count.failed += 1;
  }
}

for (const target of targets) setInterval(() => void hit(target), 1000 / rate);

setInterval(() => {
  for (const [target, count] of counts) {
    console.log(JSON.stringify({ msg: 'traffic', target, ...count }));
    count.ok = 0;
    count.failed = 0;
  }
}, 60_000);

const stop = () => process.exit(0);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
console.log(JSON.stringify({ msg: 'sending traffic', targets, perSecond: rate }));
