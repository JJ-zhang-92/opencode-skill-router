import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { computeFingerprint, buildIndex, loadIndex, setScanDirs, loadConfig, getConfig, getUsageLogPath, getIndexPath, SCAN_DIRS } from './build_index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CONFIDENT_THRESHOLD = 5;
const STOP_WORDS = new Set(["的","了","一下","这个","那个","帮我","一个","and","or","the","for","with"]);
const DEFAULT_MODELS = ["deepseek-chat", "deepseek-v4-flash"];
const DEFAULT_API_URL = "https://api.deepseek.com/chat/completions";

function getModels() {
  const cfg = getConfig();
  return cfg?.api?.models || DEFAULT_MODELS;
}

function getApiUrl() {
  const cfg = getConfig();
  return cfg?.api?.base_url || DEFAULT_API_URL;
}

function isCJK(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF) || (c >= 0xF900 && c <= 0xFAFF);
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveAPIKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  const cfg = getConfig();
  if (cfg?.api?.key_file) {
    try {
      const kp = path.resolve(cfg.api.key_file.replace(/^~/, os.homedir()));
      if (fs.existsSync(kp)) {
        const a = JSON.parse(fs.readFileSync(kp, 'utf8'));
        const key = a?.deepseek?.key || a?.key || a?.api_key;
        if (key) return key;
      }
    } catch (e) { console.error('Warning: failed to read key_file: ' + (e.code || e.message.split('\n')[0])); }
  }
  try {
    const p = path.join(os.homedir(), '.local', 'share', 'opencode', 'auth.json');
    if (fs.existsSync(p)) {
      const a = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (a.deepseek && typeof a.deepseek.key === 'string' && a.deepseek.type === 'api') return a.deepseek.key;
    }
  } catch (e) { console.error('Warning: failed to read auth.json: ' + (e.code || e.message.split('\n')[0])); }
  return null;
}

function loadOrBuildIndex() {
  let index;
  try { index = loadIndex(); } catch {}
  if (index) {
    const fp = computeFingerprint();
    if (fp === index.fingerprint) return index;
    try { index = buildIndex(undefined, fp); return index; }
    catch (e) { console.error('Index build failed:', e.message); process.exit(2); }
  }
  try { index = buildIndex(); return index; }
  catch (e) { console.error('Index build failed:', e.message); process.exit(2); }
}

function fmtDesc(d) { return (d || '').slice(0, 80).replace(/\s+/g, ' ').trim(); }

function mkResult(skill, score) {
  return { name: skill.name, score, desc: fmtDesc(skill.description), path: skill.path, cluster: skill.cluster, archived: skill.archived };
}

export function tokenize(query) {
  const tokens = [];
  let i = 0;
  while (i < query.length) {
    if (isCJK(query[i])) {
      const s = i;
      while (i < query.length && isCJK(query[i])) i++;
      const seg = query.slice(s, i);
      if (seg.length === 1) { if (!STOP_WORDS.has(seg)) tokens.push(seg); }
      else { for (let k = 0; k < seg.length - 1; k++) { const bg = seg.slice(k, k + 2); if (!STOP_WORDS.has(bg)) tokens.push(bg); } }
    } else {
      const s = i;
      while (i < query.length && !isCJK(query[i])) i++;
      const words = query.slice(s, i).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 2 && !STOP_WORDS.has(w));
      tokens.push(...words);
    }
  }
  return tokens;
}

export function scoreSkill(skill, tokens) {
  const nl = skill.name.toLowerCase();
  const dl = skill.description.toLowerCase();
  const tl = skill.triggers.map(t => t.toLowerCase()).join(' ');
  let s = 0;
  for (const t of tokens) {
    if (!t) continue;
    if (tl.includes(t)) s += 4;
    else if (nl.includes(t)) s += 3;
    else if (dl.includes(t)) s += 1;
  }
  return s;
}

function applyExtBoost(query, results) {
  const q = query.toLowerCase();
  const b = {};
  const allWords = ['docx','doc','pdf','xlsx','xls','csv','pptx','ppt'];
  for (const w of allWords) {
    if (new RegExp('\\b' + w + '\\b', 'i').test(q)) {
      if (w === 'docx' || w === 'doc') b.docx = 8;
      if (w === 'pdf') b.pdf = 8;
      if (w === 'xlsx' || w === 'xls') b.xlsx = 8;
      if (w === 'csv') { b.xlsx = 8; b['csv-data-summarizer'] = 8; }
      if (w === 'pptx' || w === 'ppt') b.pptx = 8;
    }
  }
  const rw = q.includes('读') || q.includes('提取') || q.includes('抽取');
  const he = /\b(docx?|pdf|xlsx?|csv|pptx?)\b/i.test(q);
  if (rw && he) b.markitdown = 6;
  for (const r of results) { if (b[r.name]) r.score += b[r.name]; }
}

function computeClusterNotes(results, clusters) {
  const active = results.filter(r => r.score === null || r.score > 0);
  const g = {};
  for (const r of active) { if (r.cluster) { if (!g[r.cluster]) g[r.cluster] = []; g[r.cluster].push(r.name); } }
  const notes = [];
  for (const [cn, members] of Object.entries(g)) {
    if (members.length < 2) continue;
    if (clusters && clusters[cn]) notes.push(`[cluster:${cn}] ${clusters[cn].rule}`);
    else notes.push(`[cluster:${cn}]`);
  }
  return notes;
}

function appendLog(entry) {
  const logFile = getUsageLogPath();
  try { fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8'); } catch {}
}

async function callL3API(query, index, fetchImpl) {
  const apiKey = resolveAPIKey();
  if (!apiKey) return null;
  const sl = index.skills.filter(s => !s.archived).map(s => `${s.name}: ${fmtDesc(s.description)}`).join('\n');
  const models = getModels();
  const apiUrl = getApiUrl();
  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const body = {
        model, temperature: 0, response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'You are a skill router. From the skill list, select at most 5 skills most relevant to the user request, ordered by relevance. Output JSON only: {"candidates":["name1",...]}' },
          { role: 'user', content: sl + '\n\nUser request: ' + query }
        ]
      };
      const res = await fetchImpl(apiUrl, {
        method: 'POST', headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: controller.signal
      });
      if (!res.ok) continue;
      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (!content) continue;
      const parsed = JSON.parse(content);
      if (!Array.isArray(parsed.candidates)) continue;
      const validNames = new Set(index.skills.map(s => s.name));
      const filtered = parsed.candidates.filter(n => validNames.has(n) && !index.skills.find(s => s.name === n)?.archived);
      if (filtered.length === 0) continue;
      return filtered;
    } catch { continue; }
    finally { clearTimeout(timer); }
  }
  return null;
}

export async function runWaterfall(query, index, opts = {}) {
  const topN = opts.top || 5;
  const tokens = tokenize(query);
  const ql = query.toLowerCase();

  const l1Match = [];
  for (const skill of index.skills) {
    let maxLen = 0;
    for (const t of skill.triggers) {
      if (t.length < 2) continue;
      const tl = t.toLowerCase();
      const isBare = tl === skill.name.toLowerCase();
      let hit = false;
      if (isBare) {
        hit = new RegExp('(^|/)' + escapeRegex(tl) + '(?=$|\\s)').test(ql);
      } else {
        hit = ql.includes(tl);
      }
      if (hit && t.length > maxLen) maxLen = t.length;
    }
    if (maxLen > 0) l1Match.push({ skill, maxLen });
  }
  if (l1Match.length > 0) {
    l1Match.sort((a, b) => b.maxLen - a.maxLen || a.skill.name.localeCompare(b.skill.name));
    const results = l1Match.slice(0, topN).map(r => mkResult(r.skill, null));
    return { level: 'L1', results, clusterNotes: computeClusterNotes(results, index.clusters) };
  }

  const scored = [];
  for (const skill of index.skills) {
    if (skill.archived) continue;
    scored.push({ name: skill.name, score: scoreSkill(skill, tokens), skill });
  }
  applyExtBoost(query, scored);
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  const topResults = scored.slice(0, topN);
  const topTen = scored.slice(0, 10);

  if (topResults.length === 0 || topResults[0].score < CONFIDENT_THRESHOLD) {
    if (!opts.noApi) {
      const l3Names = await callL3API(query, index, opts.fetchImpl || globalThis.fetch);
      if (l3Names && l3Names.length > 0) {
        const results = l3Names.map(name => {
          const s = index.skills.find(x => x.name === name);
          return s && !s.archived ? mkResult(s, null) : null;
        }).filter(Boolean);
        if (results.length > 0) return { level: 'L3', results, clusterNotes: computeClusterNotes(results, index.clusters) };
      }
    }
    const results = topTen.map(r => mkResult(r.skill, r.score));
    return { level: 'DEGRADED', results, clusterNotes: computeClusterNotes(results, index.clusters) };
  }

  const results = topResults.map(r => mkResult(r.skill, r.score));
  return { level: 'L2', results, clusterNotes: computeClusterNotes(results, index.clusters) };
}

function main() {
  const args = process.argv.slice(2);
  const ci = args.indexOf('--config');
  const configPath = ci !== -1 ? args[ci + 1] : undefined;
  loadConfig(configPath);
  if (SCAN_DIRS.length === 0) {
    const skillsDir = path.resolve('skills');
    if (fs.existsSync(skillsDir)) setScanDirs([skillsDir]);
  }

  const lpi = args.indexOf('--log-pick');
  if (lpi !== -1) {
    const name = args[lpi + 1];
    const qi = args.indexOf('--query');
    const q = qi !== -1 && args[qi + 1] !== undefined ? args[qi + 1] : '';
    const index = loadOrBuildIndex();
    if (!index.skills.some(s => s.name === name)) { console.error(`warn: skill "${name}" not in index, skipping log`); process.exit(1); }
    appendLog({ ts: new Date().toISOString(), query: q, level: 'pick', top: [], picked: name });
    process.exit(0);
  }

  const qi = args.findIndex(a => !a.startsWith('--'));
  if (qi === -1) { console.error('no match'); process.exit(1); }
  const query = args[qi];
  const top = parseInt(args[args.indexOf('--top') + 1] || '5', 10) || 5;
  const noApi = args.includes('--no-api');
  const json = args.includes('--json');

  const index = loadOrBuildIndex();

  runWaterfall(query, index, { top, noApi }).then(result => {
    const { level, results, clusterNotes } = result;
    appendLog({ ts: new Date().toISOString(), query, level, top: results.map(r => r.name), picked: null });
    if (results.length === 0) { console.error('no match'); process.exit(1); }
    if (json) {
      console.log(JSON.stringify({ level, results, cluster_notes: clusterNotes }));
    } else {
      for (const r of results) {
        const sc = (level === 'L1' || level === 'L3') ? '-' : String(r.score);
        const arch = r.archived ? ' [archived]' : '';
        console.log(`[${level}] ${sc} ${r.name}${arch}  ${r.desc}  ${r.path}`);
      }
      for (const n of clusterNotes) console.log(n);
    }
  }).catch(e => { console.error('Search error:', e.message); process.exit(1); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.join(__dirname, 'search.mjs')) main();
