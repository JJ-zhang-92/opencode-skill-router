import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import child_process from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const searchPath = pathToFileURL(path.join(__dirname, '..', 'search.mjs')).href;
const buildPath = pathToFileURL(path.join(__dirname, '..', 'build_index.mjs')).href;
const { tokenize, scoreSkill, runWaterfall } = await import(searchPath);
const buildMod = await import(buildPath);

function makeIndex(skills, clusters) {
  return {
    version: 1, built_at: new Date().toISOString(), fingerprint: 't', scan_dirs: [],
    skills, clusters: clusters || {}
  };
}

function createFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-router-test-'));
  const skillsDir = path.join(tmp, 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.mkdirSync(path.join(skillsDir, 'demo')); fs.writeFileSync(path.join(skillsDir, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Test\n---\n');
  return { tmp, skillsDir };
}
function cleanup(t) { try { fs.rmSync(t, { recursive: true, force: true }); } catch {} }

test('tokenize CJK bigram latin stop', () => {
  assert.deepStrictEqual(tokenize('测试'), ['测试']);
  assert.deepStrictEqual(tokenize('测试触发'), ['测试', '试触', '触发']);
  assert.deepStrictEqual(tokenize('hello'), ['hello']);
  assert.deepStrictEqual(tokenize('a'), []);
  assert.deepStrictEqual(tokenize('这个'), []);
  assert.deepStrictEqual(tokenize('一个'), []);
  assert.deepStrictEqual(tokenize('测试pdf'), ['测试', 'pdf']);
  assert.deepStrictEqual(tokenize('and hello or world'), ['hello', 'world']);
  assert.deepStrictEqual(tokenize('的'), []);
});

test('L1 explicit trigger substring match', async () => {
  const idx = makeIndex([
    { name: 'trigger-test', description: 'Test skill', path: '/a', triggers: ['测试触发', '批量'], cluster: null, archived: false },
    { name: 'other', description: 'Other skill', path: '/b', triggers: ['other'], cluster: null, archived: false },
  ]);
  const r = await runWaterfall('测试触发一下', idx, { noApi: true });
  assert.strictEqual(r.level, 'L1');
  assert.strictEqual(r.results.length, 1);
  assert.strictEqual(r.results[0].name, 'trigger-test');
});

test('L1 archived with marker', async () => {
  const idx = makeIndex([
    { name: 'old-test', description: 'Archived', path: '/a', triggers: ['老旧'], cluster: null, archived: true },
    { name: 'new-test', description: 'New', path: '/b', triggers: ['老旧'], cluster: null, archived: false },
  ]);
  const r = await runWaterfall('老旧设备', idx, { noApi: true });
  assert.strictEqual(r.level, 'L1');
  const old = r.results.find(x => x.name === 'old-test');
  assert.ok(old);
  assert.strictEqual(old.archived, true);
});

test('L1 bare-name not triggered by substring', async () => {
  const idx = makeIndex([
    { name: 'pdf', description: 'PDF reader', path: '/a', triggers: ['pdf'], cluster: null, archived: false },
  ]);
  const r = await runWaterfall('pdf文件工具', idx, { noApi: true });
  assert.notStrictEqual(r.level, 'L1');
  assert.strictEqual(r.level, 'L2');
  assert.ok(r.results.some(x => x.name === 'pdf'));
});

test('"/pdf" triggers bare-name L1 via slash prefix', async () => {
  const idx = makeIndex([
    { name: 'pdf', description: 'PDF reader', path: '/a', triggers: ['pdf'], cluster: null, archived: false },
    { name: 'markitdown', description: 'Document converter', path: '/b', triggers: ['markitdown'], cluster: null, archived: false },
  ]);
  const r = await runWaterfall('/pdf', idx, { noApi: true });
  assert.strictEqual(r.level, 'L1');
  assert.strictEqual(r.results[0].name, 'pdf');
});

test('"/docker-status" does not hit bare-name doc', async () => {
  const idx = makeIndex([
    { name: 'doc', description: 'Docker doc helper', path: '/a', triggers: ['doc'], cluster: null, archived: false },
  ]);
  const r = await runWaterfall('/docker-status', idx, { noApi: true });
  assert.notStrictEqual(r.level, 'L1');
  assert.strictEqual(r.level, 'DEGRADED');
});

test('L2 name scoring > description', async () => {
  const idx = makeIndex([
    { name: 'alpha', description: 'Some description', path: '/a', triggers: ['alpha-trig'], cluster: null, archived: false },
    { name: 'beta', description: 'The word alpha appears in description', path: '/b', triggers: ['beta-trig'], cluster: null, archived: false },
  ]);
  const r = await runWaterfall('alpha alpha', idx, { noApi: true });
  assert.strictEqual(r.level, 'L2');
  assert.strictEqual(r.results[0].name, 'alpha');
  assert.ok(r.results[0].score > (r.results[1]?.score || 0));
});

test('EXT_BOOST word boundary pdf', async () => {
  const idx = makeIndex([
    { name: 'pdf', description: 'PDF skill', path: '/a', triggers: ['read-pdf-doc'], cluster: null, archived: false },
    { name: 'docx', description: 'Word skill', path: '/b', triggers: ['docx'], cluster: null, archived: false },
  ]);
  const r = await runWaterfall('open .pdf file', idx, { noApi: true });
  assert.strictEqual(r.level, 'L2');
  const pdfR = r.results.find(x => x.name === 'pdf');
  assert.ok(pdfR);
  assert.ok(pdfR.score >= 12, `pdf score ${pdfR.score} < 12`);
});

test('low score + noApi = DEGRADED', async () => {
  const idx = makeIndex([
    { name: 'xyzabc', description: 'Nothing relevant', path: '/a', triggers: ['xyzabc'], cluster: null, archived: false },
  ]);
  const r = await runWaterfall('asdfqwerzxcv', idx, { noApi: true });
  assert.strictEqual(r.level, 'DEGRADED');
  assert.strictEqual(r.results.length, Math.min(10, idx.skills.length));
});

test('corrupt index auto-rebuild via CLI', async () => {
  const { tmp, skillsDir } = createFixture();
  try {
    const configPath = path.join(tmp, 'router.config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      scan_dirs: [skillsDir],
      data_dir: tmp,
      index_file: 'index.json'
    }));
    const searchMjs = path.join(__dirname, '..', 'search.mjs');
    const indexJson = path.join(tmp, 'index.json');

    child_process.spawnSync(process.execPath, [searchMjs, 'dummy', '--no-api', '--config', configPath], { cwd: tmp, encoding: 'utf8', timeout: 15000 });
    assert.ok(fs.existsSync(indexJson), 'index.json should be created');

    fs.writeFileSync(indexJson, '{corrupt', 'utf8');
    const r = child_process.spawnSync(process.execPath, [searchMjs, 'asdf', '--no-api', '--config', configPath], { cwd: tmp, encoding: 'utf8', timeout: 15000 });
    assert.strictEqual(r.status, 0, `stderr: ${r.stderr.slice(0, 200)}`);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(indexJson, 'utf8')));
  } finally { cleanup(tmp); }
});

test('L3 mock valid candidates order preserved', async () => {
  const origKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'mock';
  try {
    const idx = makeIndex([
      { name: 'docx', description: 'Word', path: '/a', triggers: ['docx'], cluster: null, archived: false },
      { name: 'pdf', description: 'PDF', path: '/b', triggers: ['pdf'], cluster: null, archived: false },
    ]);
    let callCount = 0;
    const mockFetch = async (url, opts) => {
      callCount++;
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ candidates: ['docx', 'pdf', 'ghost-skill'] }) } }] }) };
    };
    const r = await runWaterfall('asdf', idx, { fetchImpl: mockFetch });
    assert.strictEqual(r.level, 'L3');
    assert.strictEqual(r.results.length, 2);
    assert.strictEqual(r.results[0].name, 'docx');
    assert.strictEqual(r.results[1].name, 'pdf');
    assert.strictEqual(callCount, 1);
  } finally {
    if (origKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = origKey;
  }
});

test('L3 fetch throws -> DEGRADED', async () => {
  const origKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'mock';
  try {
    const idx = makeIndex([
      { name: 'docx', description: 'Word', path: '/a', triggers: ['docx'], cluster: null, archived: false },
    ]);
    const badFetch = async () => { throw new Error('network fail'); };
    const r = await runWaterfall('asdf', idx, { fetchImpl: badFetch });
    assert.strictEqual(r.level, 'DEGRADED');
    assert.ok(r.results.length > 0);
  } finally {
    if (origKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = origKey;
  }
});
