#!/usr/bin/env node

/**
 * Latency benchmark comparing Local Next.js backend vs Vercel deployment
 * on an unauthenticated endpoint (default: /api/tournaments?limit=10&filter=all).
 *
 * Usage:
 *   node scripts/benchmark_latency.mjs
 *   node scripts/benchmark_latency.mjs --runs=6 --path=/api/tournaments?limit=10
 *   node scripts/benchmark_latency.mjs --local=http://localhost:3000 --vercel=https://glenn-backend-v2.vercel.app
 */

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const clean = arg.replace(/^--/, '');
    const idx = clean.indexOf('=');
    return idx === -1 ? [clean, 'true'] : [clean.slice(0, idx), clean.slice(idx + 1)];
  })
);

const LOCAL_BASE = (args.local || 'http://localhost:3000').replace(/\/$/, '');
const VERCEL_BASE = (args.vercel || 'https://glenn-backend-v2.vercel.app').replace(/\/$/, '');
const ENDPOINT_PATH = (args.path || '/api/tournaments?limit=10&filter=all').startsWith('/')
  ? args.path || '/api/tournaments?limit=10&filter=all'
  : `/${args.path}`;
const RUNS = Math.max(1, parseInt(args.runs || '5', 10) || 5);
const NO_CACHE = args.nocache === 'true';

async function measureOnce(url) {
  const start = performance.now();
  try {
    const headers = { Accept: 'application/json' };
    if (NO_CACHE) headers['Cache-Control'] = 'no-cache';
    const res = await fetch(url, {
      method: 'GET',
      headers,
    });
    const ttfb = performance.now() - start;
    const bodyText = await res.text();
    const total = performance.now() - start;

    return {
      ok: res.ok,
      status: res.status,
      ttfbMs: ttfb,
      totalMs: total,
      bytes: Buffer.byteLength(bodyText, 'utf8'),
      vercelId: res.headers.get('x-vercel-id') || null,
      vercelCache: res.headers.get('x-vercel-cache') || null,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      ttfbMs: performance.now() - start,
      totalMs: performance.now() - start,
      bytes: 0,
      vercelId: null,
      vercelCache: null,
      error: err?.cause?.code || err?.message || String(err),
    };
  }
}

function summarize(results) {
  const okRuns = results.filter((r) => r.error === null);
  if (okRuns.length === 0) return null;

  const totals = okRuns.map((r) => r.totalMs);
  const warm = totals.slice(1);
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;

  return {
    firstMs: totals[0],
    warmAvgMs: warm.length > 0 ? avg(warm) : totals[0],
    overallAvgMs: avg(totals),
    minMs: Math.min(...totals),
    maxMs: Math.max(...totals),
    bytes: okRuns[0].bytes,
    vercelId: okRuns[0].vercelId,
  };
}

async function benchmarkTarget(label, baseUrl) {
  const url = `${baseUrl}${ENDPOINT_PATH}`;
  console.log(`\n=== ${label} ===`);
  console.log(`URL: ${url}`);

  const results = [];
  for (let i = 1; i <= RUNS; i++) {
    const r = await measureOnce(url);
    results.push(r);
    if (r.error) {
      console.log(`  Run #${i}: ERROR (${r.error}) [${r.totalMs.toFixed(1)} ms]`);
      if (i === 1 && (r.error === 'ECONNREFUSED' || r.error === 'ENOTFOUND')) {
        console.log(`  -> Stopping ${label} early (server unreachable).`);
        break;
      }
    } else {
      const meta = [
        `status=${r.status}`,
        `ttfb=${r.ttfbMs.toFixed(1)}ms`,
        `total=${r.totalMs.toFixed(1)}ms`,
        `size=${(r.bytes / 1024).toFixed(1)}KB`,
      ];
      if (r.vercelId) meta.push(`x-vercel-id=${r.vercelId}`);
      if (r.vercelCache) meta.push(`cache=${r.vercelCache}`);
      console.log(`  Run #${i} (${i === 1 ? 'cold' : 'warm'}): ${meta.join(' | ')}`);
    }
  }

  return summarize(results);
}

async function main() {
  console.log(`Backend Latency Benchmark (${RUNS} runs per target)`);
  console.log(`Endpoint: ${ENDPOINT_PATH}`);

  const localSummary = await benchmarkTarget('1. LOCAL', LOCAL_BASE);
  const vercelSummary = await benchmarkTarget('2. VERCEL', VERCEL_BASE);

  console.log('\n=== SUMMARY ===');
  if (localSummary) {
    console.log(
      `LOCAL  -> 1st: ${localSummary.firstMs.toFixed(1)}ms | Warm Avg: ${localSummary.warmAvgMs.toFixed(1)}ms | Min: ${localSummary.minMs.toFixed(1)}ms | Max: ${localSummary.maxMs.toFixed(1)}ms`
    );
  } else {
    console.log('LOCAL  -> unreachable (start local backend with `npm run dev` in backend/)');
  }

  if (vercelSummary) {
    console.log(
      `VERCEL -> 1st: ${vercelSummary.firstMs.toFixed(1)}ms | Warm Avg: ${vercelSummary.warmAvgMs.toFixed(1)}ms | Min: ${vercelSummary.minMs.toFixed(1)}ms | Max: ${vercelSummary.maxMs.toFixed(1)}ms`
    );
  } else {
    console.log('VERCEL -> unreachable');
  }

  if (localSummary && vercelSummary) {
    const warmDiff = vercelSummary.warmAvgMs - localSummary.warmAvgMs;
    console.log(
      `\nDelta (Vercel warm - Local warm): ${warmDiff >= 0 ? '+' : ''}${warmDiff.toFixed(1)} ms`
    );
    console.log('\nDiagnosis:');
    if (localSummary.warmAvgMs > 500) {
      console.log(
        '- Local warm calls are already >500ms -> DB queries / Supabase round-trips / route logic are slow.'
      );
    } else if (vercelSummary.firstMs > 1200 && vercelSummary.warmAvgMs < 500) {
      console.log(
        '- Local is fast and Vercel warm is fast, but 1st call is slow -> Vercel cold start.'
      );
    } else if (warmDiff > 300) {
      console.log(
        '- Local is fast but Vercel warm is significantly slower -> likely Vercel function region vs Supabase DB region mismatch (check x-vercel-id region).'
      );
    } else {
      console.log('- Local and Vercel warm latencies are comparable.');
    }
  }
}

main();
