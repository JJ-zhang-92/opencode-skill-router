import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';
import { loadIndex, loadConfig, setScanDirs } from './build_index.mjs';
import { runWaterfall } from './search.mjs';
import fs from 'fs';
import path from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const ci = args.indexOf('--config');
const configPath = ci !== -1 ? args[ci + 1] : undefined;
loadConfig(configPath);

const useApi = args.includes('--api');
const wantJson = args.includes('--json');

const evalArgIdx = args.findIndex((a, i) => !a.startsWith('--') && (ci === -1 || i !== ci + 1));
const evalFile = evalArgIdx !== -1
  ? resolve(args[evalArgIdx])
  : resolve('eval.jsonl');

if (!fs.existsSync(evalFile)) {
  console.error(`eval file not found: ${evalFile}`);
  process.exit(1);
}

const index = loadIndex();
if (!index) { console.error('No index found – build one first via node build_index.mjs'); process.exit(1); }

const validNames = new Set(index.skills.map(s => s.name));
const lines = readFileSync(evalFile, 'utf8').trim().split('\n');
const cases = lines.map(l => JSON.parse(l));

const out = [];
const s = { total: 0, skip: 0, pass1: 0, pass5: 0, miss: 0 };
const ldist = {};
const confusion = {};
const warn = [];

for (const c of cases) {
  const ok = new Set([c.expected, ...c.also_ok]);
  const missing = [...ok].filter(n => n && !validNames.has(n));
  if (missing.length > 0) {
    warn.push(c.query.slice(0, 40) + ': ' + c.expected + ' missing names: ' + missing.join(','));
    out.push({ query: c.query, expected: c.expected, also_ok: c.also_ok, verdict: 'SKIP', level: null, top1: null, top5: [], missing });
    s.skip++;
    continue;
  }
  s.total++;
  const r = await runWaterfall(c.query, index, { noApi: !useApi });
  const top1 = r.results[0]?.name || null;
  const top5 = r.results.slice(0, 5).map(x => x.name);
  const top1Score = r.results[0]?.score;
  const pass1 = top1 && ok.has(top1);
  const pass5 = !pass1 && top5.some(n => ok.has(n));
  const verdict = pass1 ? 'PASS' : pass5 ? 'PASS' : 'MISS';
  if (verdict === 'PASS') { if (pass1) s.pass1++; else s.pass5++; } else s.miss++;
  ldist[r.level] = (ldist[r.level] || 0) + 1;
  if (verdict === 'MISS') { const k = c.expected + '→' + top1; confusion[k] = (confusion[k] || 0) + 1; }
  const scFmt = top1 && (r.level === 'L1' || r.level === 'L3') ? '-' : String(top1Score ?? '');
  out.push({ query: c.query, expected: c.expected, also_ok: c.also_ok, verdict, level: r.level, top1, top1Score: scFmt, top5 });
}

for (const w of warn) console.error('warning: ' + w);

if (wantJson) {
  const totals = { total: s.total, pass1: s.pass1, pass5: s.pass5, miss: s.miss, skip: s.skip, level_dist: ldist };
  const confusionPairs = Object.entries(confusion).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ pair: k, count: v }));
  const entries = out.map(o => ({
    query: o.query.slice(0, 60), expected: o.expected, also_ok: o.also_ok,
    verdict: o.verdict, level: o.level, top1: o.top1, top1_score: o.top1Score, top5: o.top5
  }));
  console.log(JSON.stringify({ totals, confusion_pairs: confusionPairs, entries }, null, 2));
  process.exit(0);
}

for (const o of out) {
  const q20 = o.query.slice(0, 20).padEnd(20);
  if (o.verdict === 'SKIP') { console.log('[SKIP] - ' + q20 + ' → ' + o.expected + ' | missing: ' + o.missing.join(',')); continue; }
  console.log('[' + o.verdict + '] [' + o.level + '] ' + q20 + ' → ' + o.expected + ' | got: ' + o.top1 + '(' + o.top1Score + ')');
}

const anyMiss = out.filter(o => o.verdict === 'MISS');
if (anyMiss.length > 0) {
  console.log('\n=== MISS DETAILS ===');
  for (const o of anyMiss) {
    const t5 = o.top5.length > 0 ? o.top5.map((n, i) => (i + 1) + '.' + n).join(' ') : '(empty)';
    console.log('  expected: ' + o.expected + ' | top5: ' + t5);
  }
}

console.log('\n=== SUMMARY ===');
const pct1 = s.total > 0 ? (s.pass1 / s.total * 100).toFixed(1) : '0.0';
const pct5 = s.total > 0 ? ((s.pass1 + s.pass5) / s.total * 100).toFixed(1) : '0.0';
console.log('top1: ' + s.pass1 + '/' + s.total + ' (' + pct1 + '%)  top5 cumulative: ' + (s.pass1 + s.pass5) + '/' + s.total + ' (' + pct5 + '%)');
console.log('level dist: ' + Object.entries(ldist).sort().map(([k, v]) => k + '=' + v).join(' '));
const sc = Object.entries(confusion).sort((a, b) => b[1] - a[1]);
if (sc.length > 0) {
  console.log('confusion pairs (expected→got):');
  for (const [k, v] of sc) console.log('  ' + k + ' x' + v);
}
console.log('SKIP: ' + s.skip + ', MISS: ' + s.miss + ', PASS: ' + (s.pass1 + s.pass5));
