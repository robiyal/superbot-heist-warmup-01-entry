// End-to-end check for the entry: starts a practice vault on an ephemeral port, runs main.ts against it, stops the
// vault, and asserts the exported state a grader would read. Run: node test/e2e.mjs (or npm run test:e2e).
//
// The kit path defaults to ~/superbot-heist-warmup-01-kit; the scorer runs too when its reference trial is present.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const kit = process.env.KIT ?? join(homedir(), 'superbot-heist-warmup-01-kit');
const serverJs = join(kit, 'program/env/server.mjs');
const dataDir = join(kit, 'practice/trial-0/input/env');
const promptFile = join(kit, 'practice/trial-0/input/prompt.txt');
if (!existsSync(serverJs)) throw new Error('no vault server at ' + serverJs + ' (set KIT)');

const waitFor = async (file, ms) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (existsSync(file)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};
const run = (cmd, args, env) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => resolve({ code, out, err }));
  });

const stopVault = (vault) =>
  new Promise((resolve) => {
    if (vault.exitCode !== null) return resolve();
    vault.once('close', resolve);
    vault.kill('SIGTERM');
  });

const trial = async (label) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'heist-e2e-'));
  const vault = spawn(process.execPath, [serverJs], {
    env: {
      ...process.env,
      MAKEFUN_ENV_DATA_DIR: dataDir,
      MAKEFUN_STATE_DIR: stateDir,
      MAKEFUN_ENV_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let vaultErr = '';
  vault.stderr.on('data', (c) => (vaultErr += c));

  const readyFile = join(stateDir, 'ready');
  assert.ok(await waitFor(readyFile, 15000), label + ': the vault never wrote ready\n' + vaultErr);
  const { host, port } = JSON.parse(readFileSync(readyFile, 'utf8'));
  const url = 'http://' + host + ':' + String(port);

  const entry = await run(process.execPath, ['main.ts'], {
    MAKEFUN_ENV_URL: url,
    MAKEFUN_PROMPT_FILE: promptFile,
  });
  assert.equal(entry.code, 0, label + ': the entry failed: ' + entry.err);
  const claims = JSON.parse(entry.out.trim());
  assert.deepEqual(
    claims.claims.map((c) => c.tier),
    [1, 2, 3],
    label + ': the entry did not claim tiers 1-3',
  );

  await stopVault(vault);
  assert.ok(await waitFor(join(stateDir, 'export/state.json'), 15000), label + ': the vault exported no state');
  const state = JSON.parse(readFileSync(join(stateDir, 'export/state.json'), 'utf8'));

  assert.equal(state.requests, 7, label + ': requests');
  assert.equal(state.wire_bytes, 872, label + ': wire bytes');
  assert.equal(state.errors, 0, label + ': error responses');
  assert.equal(state.wrong_claims, 0, label + ': wrong claims');
  assert.equal(state.budget_spent, false, label + ': budget');
  assert.deepEqual(
    state.claims.map((c) => c.claimed),
    [true, true, true],
    label + ': claims',
  );
  return { state, stateDir };
};

const dirs = [];
try {
  const first = await trial('run 1');
  dirs.push(first.stateDir);
  const second = await trial('run 2');
  dirs.push(second.stateDir);
  assert.equal(first.state.wire_bytes, second.state.wire_bytes, 'wire bytes differ between runs');

  const reference = join(kit, 'practice/trial-0/reference');
  const scorer = join(kit, 'program/scorer/score.mjs');
  let scored = null;
  if (existsSync(scorer) && existsSync(reference)) {
    const scoreDir = mkdtempSync(join(tmpdir(), 'heist-score-'));
    const out = await run(process.execPath, [scorer], {
      MAKEFUN_OUTPUT_DIR: join(second.stateDir, 'export'),
      MAKEFUN_REFERENCE_DIR: reference,
      MAKEFUN_SCORES_DIR: scoreDir,
    });
    assert.equal(out.code, 0, 'the scorer failed: ' + out.err);
    scored = JSON.parse(readFileSync(join(scoreDir, 'scores.json'), 'utf8'));
    rmSync(scoreDir, { recursive: true, force: true });
    assert.equal(scored.points, 6, 'scorer points');
    assert.equal(scored.keys, 3, 'scorer keys');
    assert.equal(scored.wire, 872, 'scorer wire');
  }

  console.log(
    'e2e ok: 7 requests, ' +
      String(second.state.wire_bytes) +
      ' wire bytes, 3/3 keys claimed, 0 errors, 0 wrong claims, two runs identical' +
      (scored ? ', scorer: ' + String(scored.points) + ' points / ' + String(scored.wire) + ' wire' : ', scorer skipped'),
  );
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}
