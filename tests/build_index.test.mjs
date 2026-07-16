import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mod = await import(pathToFileURL(path.join(__dirname, '..', 'build_index.mjs')).href);

function createFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-router-test-'));
  mod.setConfig({ data_dir: tmp });
  const skillsDir = path.join(tmp, 'skills');
  fs.mkdirSync(path.join(skillsDir, '_archived'), { recursive: true });
  fs.mkdirSync(path.join(skillsDir, 'docx')); fs.writeFileSync(path.join(skillsDir, 'docx', 'SKILL.md'), '---\nname: docx\ndescription: Word skill\n---\n');
  fs.mkdirSync(path.join(skillsDir, '_archived', 'old-story')); fs.writeFileSync(path.join(skillsDir, '_archived', 'old-story', 'SKILL.md'), '---\nname: old-story\ndescription: Archived\n---\n');
  fs.mkdirSync(path.join(skillsDir, 'story-cover')); fs.writeFileSync(path.join(skillsDir, 'story-cover', 'SKILL.md'), '---\nname: story-cover\ndescription: Cover generator\n---\n');
  const td = path.join(skillsDir, 'trigger-test');
  fs.mkdirSync(td); fs.writeFileSync(path.join(td, 'SKILL.md'), '---\nname: trigger-test\ndescription: Use /story-cover supports 「批量生成」\nmetadata:\n  triggers: "生成,制作"\n---\n');
  fs.mkdirSync(path.join(skillsDir, 'bad-skill')); fs.writeFileSync(path.join(skillsDir, 'bad-skill', 'SKILL.md'), '---\ndescription: No name\n---\n');
  fs.mkdirSync(path.join(skillsDir, 'good-skill')); fs.writeFileSync(path.join(skillsDir, 'good-skill', 'SKILL.md'), '---\nname: good-skill\ndescription: Works\nmetadata:\n  triggers: "批量"\n---\n');
  return { tmp, skillsDir };
}
function cleanup(t) { try { fs.rmSync(t, { recursive: true, force: true }); } catch {} }

test('fingerprint stability', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    mod.setScanDirs([skillsDir]);
    const fp1 = mod.computeFingerprint(), fp2 = mod.computeFingerprint();
    assert.strictEqual(fp1, fp2);
    const sp = path.join(skillsDir, 'docx', 'SKILL.md');
    fs.utimesSync(sp, new Date(Date.now()), new Date(Date.now() + 1000));
    assert.notStrictEqual(fp2, mod.computeFingerprint());
  } finally { cleanup(tmp); }
});

test('archived recognition', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    mod.setScanDirs([skillsDir]);
    const idx = mod.buildIndex();
    const s = idx.skills.find(x => x.name === 'old-story');
    assert.ok(s); assert.strictEqual(s.archived, true);
  } finally { cleanup(tmp); }
});

test('triggers extraction', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    mod.setScanDirs([skillsDir]);
    const idx = mod.buildIndex();
    const t = idx.skills.find(x => x.name === 'trigger-test');
    assert.ok(t); assert.ok(t.triggers.includes('/story-cover'));
    assert.ok(t.triggers.includes('批量生成')); assert.ok(t.triggers.includes('生成'));
    assert.ok(t.triggers.includes('制作')); assert.ok(t.triggers.includes('trigger-test'));
  } finally { cleanup(tmp); }
});

test('bad frontmatter skipped + warning', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    const stderr = []; const orig = console.error; console.error = (...a) => stderr.push(a.join(' '));
    mod.setScanDirs([skillsDir]); const idx = mod.buildIndex(); console.error = orig;
    assert.ok(!idx.skills.find(x => x.name === 'bad-skill'));
    assert.ok(idx.skills.find(x => x.name === 'good-skill'));
    assert.ok(stderr.some(s => s.includes('Missing name')));
  } finally { cleanup(tmp); }
});

test('cluster merging with temp clusters', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    const cp = path.join(tmp, 'c.json');
    fs.writeFileSync(cp, JSON.stringify({ office: { members: ['docx'], rule: "t" } }));
    mod.setScanDirs([skillsDir]); const idx = mod.buildIndex(cp);
    assert.strictEqual(idx.skills.find(x => x.name === 'docx').cluster, 'office');
    assert.strictEqual(idx.skills.find(x => x.name === 'good-skill').cluster, null);
  } finally { cleanup(tmp); }
});

test('block scalar + metadata triggers', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    const d = path.join(skillsDir, 'bs');
    fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: bs-skill\ndescription: |\n  Line one\n  Line two\nmetadata:\n  triggers: "alpha,beta"\n---\n');
    mod.setScanDirs([skillsDir]); const idx = mod.buildIndex();
    const s = idx.skills.find(x => x.name === 'bs-skill');
    assert.ok(s); assert.ok(s.triggers.includes('alpha')); assert.ok(s.triggers.includes('beta'));
    assert.ok(s.description.length > 0);
  } finally { cleanup(tmp); }
});

test('CRLF line endings', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    const d = path.join(skillsDir, 'crlf');
    fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'SKILL.md'), '---\r\nname: crlf-skill\r\ndescription: Handles CRLF\r\n---\r\n');
    mod.setScanDirs([skillsDir]); const idx = mod.buildIndex();
    assert.ok(idx.skills.find(x => x.name === 'crlf-skill'));
  } finally { cleanup(tmp); }
});

test('duplicate names warning', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    fs.mkdirSync(path.join(skillsDir, 'd1')); fs.writeFileSync(path.join(skillsDir, 'd1', 'SKILL.md'), '---\nname: dup\ndescription: first\n---\n');
    fs.mkdirSync(path.join(skillsDir, 'd2')); fs.writeFileSync(path.join(skillsDir, 'd2', 'SKILL.md'), '---\nname: dup\ndescription: second\n---\n');
    const stderr = []; const orig = console.error; console.error = (...a) => stderr.push(a.join(' '));
    mod.setScanDirs([skillsDir]); mod.buildIndex(); console.error = orig;
    assert.ok(stderr.some(s => s.includes('Duplicate')));
  } finally { cleanup(tmp); }
});

test('cluster missing member with temp clusters', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    const cp = path.join(tmp, 'c.json');
    fs.writeFileSync(cp, JSON.stringify({ office: { members: ['docx', 'ghost'], rule: "t" } }));
    const stderr = []; const orig = console.error; console.error = (...a) => stderr.push(a.join(' '));
    mod.setScanDirs([skillsDir]); mod.buildIndex(cp); console.error = orig;
    assert.ok(stderr.some(s => s.includes('Cluster member') && s.includes('not found')));
  } finally { cleanup(tmp); }
});

test('garbage triggers filtered', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    fs.mkdirSync(path.join(skillsDir, 'real-skill')); fs.writeFileSync(path.join(skillsDir, 'real-skill', 'SKILL.md'), '---\nname: real-skill\ndescription: Real deal\n---\n');
    const d = path.join(skillsDir, 'has-garbage');
    fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: has-garbage\ndescription: Use /full or /lean mode, call /real-skill\nmetadata:\n  triggers: "alpha,beta"\n---\n');
    mod.setScanDirs([skillsDir]); const idx = mod.buildIndex();
    const s = idx.skills.find(x => x.name === 'has-garbage');
    assert.ok(s.triggers.includes('/real-skill')); assert.ok(!s.triggers.includes('/full')); assert.ok(!s.triggers.includes('/lean'));
    assert.ok(s.triggers.includes('alpha')); assert.ok(s.triggers.includes('beta'));
  } finally { cleanup(tmp); }
});
