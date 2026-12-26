// The two Node entries against a fake OpenCode CLI. No model and no network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cindy', 'opencode-harness', 'node');
const { findOpenCode } = createRequire(import.meta.url)(path.join(root, 'find-opencode.cjs'));
const windows = process.platform === 'win32';

const FAKE = `
const args = process.argv.slice(2).join(' ');
if (args === '--version') console.log('opencode v9.9.9');
else if (args === 'api GET /api/model') console.log(JSON.stringify({ data: [
  { providerID: 'opencode', id: 'mini-free', name: 'Míni', variants: [{ id: 'high' }, { id: 'none' }] },
  { providerID: 'opencode', id: 'old', status: 'deprecated' },
  { providerID: 'openrouter', id: 'x' }] }));
else if (args === 'models') console.log('opencode/mini-free\\nopenrouter/x');
else if (args === 'acp') {
  process.stdin.once('data', (line) => { process.stdout.write(line, () => process.exit(3)); });
} else process.exit(64);
`;

function sandbox(t, name = 'open code') {
  const dir = mkdtempSync(path.join(tmpdir(), 'harness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, name);
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'fake.cjs'), FAKE);
  const file = path.join(bin, windows ? 'opencode.cmd' : 'opencode');
  writeFileSync(file, windows
    ? `@"${process.execPath}" "%~dp0fake.cjs" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake.cjs" "$@"\n`);
  chmodSync(file, 0o755);
  const system = windows ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin';
  return { dir, bin, file, env: { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATH: `${bin}${path.delimiter}${system}` } };
}

function run(entry, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, entry)], { env });
    const timer = setTimeout(() => { child.kill(); reject(new Error('the entry did not end')); }, 20000);
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (text) => { out += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { err += text; });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    child.stdin.write(input);
    if (entry === 'worker.cjs') child.stdin.end();
  });
}

test('the CLI is found by absolute path only, never in the current folder', (t) => {
  const { bin, file } = sandbox(t);
  assert.equal(findOpenCode({ PATH: bin }), file);
  assert.equal(findOpenCode({ PATH: `.${path.delimiter}${path.delimiter}bin` }), null);
});

test('npm\'s folder is searched when PATH misses it', { skip: !windows }, (t) => {
  const { dir, file } = sandbox(t, 'npm');
  assert.equal(findOpenCode({ PATH: '', APPDATA: dir }), file);
});

test('the worker reports version and models, also from a folder with a space', async (t) => {
  const { env } = sandbox(t);
  const { out } = await run('worker.cjs', env, 'null\n{"id":1,"method":"opencode/harness-status"}\n');
  const [bad, answer] = out.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(bad.error.code, -32600);
  assert.equal(answer.result.version, 'v9.9.9');
  assert.deepEqual(answer.result.modelDetails, [
    { id: 'opencode/mini-free', name: 'Míni', provider: 'opencode', efforts: ['high'] },
  ]);
});

test('a missing CLI is reported in English', async (t) => {
  const { env } = sandbox(t);
  const { out } = await run('worker.cjs', { ...env, PATH: '' }, '{"id":1,"method":"opencode/check"}\n');
  const { result } = JSON.parse(out);
  assert.equal(result.reason, 'not-installed');
  assert.match(result.message, /npm install -g @opencode\/cli/);
});

test('the task engine forwards the last answer, maps plan ids and ends with OpenCode', async (t) => {
  const { env } = sandbox(t);
  const message = { id: 1, value: 'opencode-go-plus/kimi', prompt: [{ type: 'text', text: 'opencode-go-plus/žltý' }] };
  const { code, out } = await run('opencode-acp.js', env, `${JSON.stringify(message)}\n`);
  assert.equal(code, 3);
  assert.deepEqual(JSON.parse(out), { ...message, value: 'opencode-go/kimi' });
});

test('the task engine ends when the CLI is missing', async (t) => {
  const { env } = sandbox(t);
  const { code, err } = await run('opencode-acp.js', { ...env, PATH: '' }, '');
  assert.equal(code, 1);
  assert.match(err, /not installed/);
});
