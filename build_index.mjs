import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export let SCAN_DIRS = [];
let currentConfig = null;

export function setConfig(cfg) {
  currentConfig = cfg;
  if (cfg && cfg.scan_dirs) {
    SCAN_DIRS = cfg.scan_dirs;
  }
}

export function getConfig() { return currentConfig; }

export function loadConfig(configPath) {
  const paths = configPath
    ? [path.resolve(configPath)]
    : [path.resolve('router.config.json')];
  for (const p of paths) {
    if (fs.existsSync(p)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (cfg.scan_dirs) {
          cfg.scan_dirs = cfg.scan_dirs.map(d => path.resolve(d.replace(/^~/, os.homedir())));
        }
        if (cfg.api?.key_file) {
          cfg.api.key_file = cfg.api.key_file.replace(/^~/, os.homedir());
        }
        if (cfg.data_dir) {
          cfg.data_dir = path.resolve(cfg.data_dir.replace(/^~/, os.homedir()));
        }
        setConfig(cfg);
        return cfg;
      } catch (e) {
        console.error(`Warning: failed to parse config ${p}: ${e.message}`);
      }
    }
  }
  if (!currentConfig) setConfig({});
  return null;
}

export function setScanDirs(dirs) { SCAN_DIRS = dirs; }

function getDataDir() {
  if (currentConfig?.data_dir) return currentConfig.data_dir;
  return process.cwd();
}

function getIndexPath() {
  const dir = getDataDir();
  const file = currentConfig?.index_file || 'index.json';
  return path.join(dir, file);
}

function getClustersPath() {
  if (currentConfig?.clusters_file) {
    return path.resolve(currentConfig.clusters_file.replace(/^~/, os.homedir()));
  }
  return null;
}

function getUsageLogPath() {
  const dir = getDataDir();
  const file = currentConfig?.usage_log || 'usage.log';
  return path.join(dir, file);
}

export { getIndexPath, getUsageLogPath };

const SELF_DIR = path.resolve(__dirname);

function listSkillFiles() {
  const files = [];
  for (const baseDir of SCAN_DIRS) {
    if (!fs.existsSync(baseDir)) continue;
    const items = fs.readdirSync(baseDir, { withFileTypes: true });
    for (const item of items) {
      if (!item.isDirectory()) continue;
      const skillDir = path.join(baseDir, item.name);
      if (item.name === '_archived') {
        const subs = fs.readdirSync(skillDir, { withFileTypes: true });
        for (const sub of subs) {
          if (!sub.isDirectory()) continue;
          const sf = path.join(skillDir, sub.name, 'SKILL.md');
          if (fs.existsSync(sf)) files.push({ path: sf, archived: true });
        }
        continue;
      }
      if (path.resolve(skillDir) === SELF_DIR) continue;
      const sf = path.join(skillDir, 'SKILL.md');
      if (fs.existsSync(sf)) files.push({ path: sf, archived: false });
    }
  }
  return files;
}

function parseFrontmatter(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  if (!/^---\s*[\r\n]/.test(content)) return null;
  const endIdx = content.indexOf('---', 3);
  if (endIdx === -1) return null;
  const block = content.slice(3, endIdx);
  let name = null, description = null, metadataTriggers = [];
  const lines = block.split(/\r?\n/);
  let i = 0, descLines = null, inMeta = false;
  while (i < lines.length) {
    const trimmed = lines[i].trimEnd();
    if (trimmed === 'metadata:') { inMeta = true; descLines = null; i++; continue; }
    if (inMeta) {
      const c = trimmed.trimStart();
      if (c.includes(':')) {
        if (c.startsWith('triggers:')) {
          const val = c.replace(/^triggers:\s*"?([^"]*?)"?\s*$/, '$1');
          metadataTriggers = val.split(/[,，]/).map(s => s.trim()).filter(Boolean);
        }
        if (trimmed === c && !c.startsWith('triggers:') && !c.startsWith('name:') && !c.startsWith('description:')) inMeta = false;
      }
      i++; continue;
    }
    if (trimmed.startsWith('name:')) {
      name = trimmed.replace(/^name:\s*/, '').trim();
    } else if (trimmed.startsWith('description:') || descLines !== null) {
      if (descLines === null) {
        const val = trimmed.replace(/^description:\s*/, '');
        if (val === '' || /^[|>]/.test(val)) { descLines = []; }
        else if (val) { description = val.trim(); }
      } else {
        if (/^\S/.test(trimmed) && /:/.test(trimmed)) {
          if (trimmed === 'metadata:') inMeta = true;
          descLines = null; i++; continue;
        }
        if (/^\s+/.test(trimmed) || trimmed === '') { descLines.push(trimmed.trimEnd()); }
        else { descLines = null; }
      }
      if (descLines && !descLines[descLines.length - 1]?.match(/^\s*$/)) {
        const joined = descLines.filter(l => l.trim().length > 0).join(' ').replace(/\s+/g, ' ').trim();
        if (joined) description = joined;
      }
    }
    i++;
  }
  return { name, description, metadataTriggers };
}

function extractTriggers(description, name) {
  const t = new Set();
  if (name) t.add(name);
  if (description) {
    (description.match(/\/([a-z0-9-]+)/g) || []).forEach(x => t.add(x));
    (description.match(/[「『][^」』]{1,12}[」』]/g) || []).forEach(x => {
      const c = x.replace(/[「『」』]/g, '').trim();
      if (c.length <= 12) t.add(c);
    });
  }
  return Array.from(t);
}

export function computeFingerprint() {
  const lines = listSkillFiles().map(f => `${f.path}|${fs.statSync(f.path).mtimeMs}`).sort();
  return crypto.createHash('sha1').update(lines.join('\n'), 'utf8').digest('hex');
}

export function buildIndex(clustersPath, precomputedFingerprint) {
  let clusters = {};
  const cp = clustersPath || getClustersPath() || path.join(__dirname, 'clusters.json');
  if (fs.existsSync(cp)) {
    try { clusters = JSON.parse(fs.readFileSync(cp, 'utf8')); }
    catch (e) { console.error(`Warning: failed to parse clusters: ${e.message}`); }
  }
  const warnings = [];
  const seenNames = new Map();
  const skills = [];
  for (const file of listSkillFiles()) {
    if (!fs.existsSync(file.path)) continue;
    const fm = parseFrontmatter(file.path);
    if (!fm || !fm.name) {
      warnings.push(`Missing name or frontmatter in ${file.path}`);
      continue;
    }
    if (seenNames.has(fm.name)) {
      warnings.push(`Duplicate skill name "${fm.name}" at ${file.path} (first: ${seenNames.get(fm.name)})`);
      continue;
    }
    seenNames.set(fm.name, file.path);
    const _rT = extractTriggers(fm.description, fm.name), _mT = fm.metadataTriggers;
    skills.push({ name: fm.name, description: (fm.description || '').slice(0, 200), path: file.path, triggers: [...new Set([..._rT, ..._mT])], _rT, _mT, cluster: null, archived: file.archived });
  }
  for (const [cn, cd] of Object.entries(clusters)) {
    for (const m of cd.members) {
      const found = skills.find(s => s.name === m);
      if (found) { found.cluster = cn; }
      else { warnings.push(`Cluster member "${m}" (${cn}) not found in scan results`); }
    }
  }
  const allNames = new Set(skills.map(s => s.name));
  for (const s of skills) { s.triggers = [...new Set([...s._rT.filter(t => !t.startsWith('/') || allNames.has(t.slice(1))), ...s._mT])]; delete s._rT; delete s._mT; }
  const ac = skills.filter(s => s.archived).length;
  const index = { version: 1, built_at: new Date().toISOString(), fingerprint: precomputedFingerprint || computeFingerprint(), scan_dirs: SCAN_DIRS, skills, clusters };
  const indexPath = getIndexPath();
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), 'utf8');
  console.log(`index written: ${skills.length} skills, ${ac} archived, ${warnings.length} warnings`);
  for (const w of warnings) console.error(`  warning: ${w}`);
  return index;
}

export function loadIndex() {
  const p = getIndexPath();
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}

const thisFile = path.join(__dirname, 'build_index.mjs');
if (path.resolve(process.argv[1] || '') === thisFile) {
  const ci = process.argv.indexOf('--config');
  const configPath = ci !== -1 ? process.argv[ci + 1] : undefined;
  loadConfig(configPath);
  if (SCAN_DIRS.length === 0) {
    const skillsDir = path.resolve('skills');
    if (fs.existsSync(skillsDir)) SCAN_DIRS = [skillsDir];
  }
  const force = process.argv.includes('--force');
  const existing = loadIndex();
  if (!force && existing && computeFingerprint() === existing.fingerprint) { console.log('index up-to-date'); process.exit(0); }
  try { buildIndex(); } catch (e) { console.error('Build failed:', e.message); process.exit(2); }
}
