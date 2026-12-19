import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const PLUGIN_URL = new URL('../index.js', import.meta.url).href

function runHarness(script, envOverrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-dsh-test-'))
  const logFile = join(dir, 'calls.jsonl')
  const fakeHerdr = join(dir, 'fake-herdr')
  writeFileSync(fakeHerdr, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`, { mode: 0o755 })
  chmodSync(fakeHerdr, 0o755)

  try {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        HERDR_ENV: '1',
        HERDR_PANE_ID: 'w1:p9',
        HERDR_BIN_PATH: fakeHerdr,
        ANTIGRAVITY_SOURCE_METADATA: '',
        DSH_HERDR_DISABLE: '',
        DSH_HERDR_RESUME_BIN: '',
        DSH_HERDR_PERMISSION_MODE: '',
        DSH_HERDR_APPROVAL_POLICY: '',
        ...envOverrides,
      },
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, `harness failed: ${res.stderr}`)
    const raw = (() => { try { return readFileSync(logFile, 'utf8') } catch { return '' } })()
    const calls = raw.trim()
      ? raw.trim().split('\n').map(l => JSON.parse(l)).sort((a, b) => Number(a[a.indexOf('--seq') + 1]) - Number(b[b.indexOf('--seq') + 1]))
      : []
    return { calls, stdout: res.stdout, stderr: res.stderr }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('tui profile reports root session, resume argv, blocked --message (prepended), and release', () => {
  const { calls } = runHarness(`
    import { apply } from ${JSON.stringify(PLUGIN_URL)};
    const handlers = new Map();
    const ctx = {
      get(key) {
        if (key === 'profileContext') return { name: 'tui' };
        return undefined;
      },
      on(event, fn, opts) {
        const list = handlers.get(event) ?? [];
        if (opts === true || opts?.prepend) list.unshift(fn);
        else list.push(fn);
        handlers.set(event, list);
      },
    };
    // Simulate @tomowang/dsh-tui claiming approval/request BEFORE herdr-dsh registers.
    ctx.on('approval/request', async () => 'allow');
    ctx.on('user-questions/request', async () => ({ answers: [] }));

    apply(ctx);

    // Root session created
    for (const fn of handlers.get('session/created')) fn({ id: 'session-root-1' });
    // Subagent session ignored
    for (const fn of handlers.get('session/created')) fn({ id: 'session-sub-2', origin: 'subagent', parentSession: 'session-root-1' });
    // Running -> approval blocked -> settled -> idle
    for (const fn of handlers.get('agent/status')) fn({ agent: { id: 'a1' }, status: 'running' });

    const runWaterfall = async (event, req) => {
      const list = handlers.get(event);
      let idx = 0;
      const next = () => list[idx++](req, next);
      return next();
    };
    await runWaterfall('approval/request', { toolName: 'bash', reason: 'run ls' });
    await runWaterfall('user-questions/request', { questions: [{ header: 'Choice', question: 'Pick one' }] });
    for (const fn of handlers.get('agent/status')) fn({ agent: { id: 'a1' }, status: 'idle' });
    await new Promise(r => setTimeout(r, 150));
  `)

  const states = calls.map(c => c[1] === 'release-agent' ? 'release' : c[c.indexOf('--state') + 1])
  assert.deepEqual(states, ['idle', 'working', 'blocked', 'working', 'blocked', 'working', 'idle', 'release'])

  // Resume argv uses dsh --profile tui --resume <id>
  const first = calls[0]
  const sep = first.indexOf('--')
  assert.deepEqual(first.slice(sep + 1), ['dsh', '--profile', 'tui', '--resume', 'session-root-1'])
  assert.equal(first[first.indexOf('--agent-session-id') + 1], 'session-root-1')

  // Approval & question messages recorded
  assert.equal(calls[2][calls[2].indexOf('--message') + 1], 'Approval: bash — run ls')
  assert.equal(calls[4][calls[4].indexOf('--message') + 1], 'Question: Choice')
})

test('headless profile omits resume argv and applies startup permission/approval overrides', () => {
  const { calls, stdout } = runHarness(`
    import { apply } from ${JSON.stringify(PLUGIN_URL)};
    const handlers = new Map();
    const applied = [];
    const ctx = {
      get(key) {
        if (key === 'profileContext') return { name: 'headless' };
        if (key === 'permissionPresets') return { names: ['read-only', 'danger-full-access'], set(s, p) { applied.push(['preset', s.id, p]); } };
        if (key === 'approval') return { setPolicy(a, p) { applied.push(['policy', a.id, p]); } };
        return undefined;
      },
      on(event, fn) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    };
    apply(ctx);
    const session = { id: 'session-h1' };
    for (const fn of handlers.get('session/created')) fn(session);
    for (const fn of handlers.get('agent/created')) fn({ agent: { id: 'a1', session } });
    console.log(JSON.stringify(applied));
    await new Promise(r => setTimeout(r, 150));
  `, { DSH_HERDR_PERMISSION_MODE: 'danger-full-access', DSH_HERDR_APPROVAL_POLICY: 'never' })

  assert.equal(calls[0].includes('--'), false, 'headless must omit resume argv')
  assert.equal(calls[0][calls[0].indexOf('--agent-session-id') + 1], 'session-h1')
  assert.deepEqual(JSON.parse(stdout.trim()), [
    ['preset', 'session-h1', 'danger-full-access'],
    ['policy', 'a1', 'never'],
  ])
})

test('inert when HERDR_ENV != 1 or ANTIGRAVITY_SOURCE_METADATA is set', () => {
  const a = runHarness(`
    import { apply } from ${JSON.stringify(PLUGIN_URL)};
    let registered = 0;
    apply({ on() { registered += 1 } });
    console.log(registered);
  `, { HERDR_ENV: '0' })
  assert.equal(a.stdout.trim(), '0')
  assert.equal(a.calls.length, 0)

  const b = runHarness(`
    import { apply } from ${JSON.stringify(PLUGIN_URL)};
    let registered = 0;
    apply({ on() { registered += 1 } });
    console.log(registered);
  `, { ANTIGRAVITY_SOURCE_METADATA: '{"tool":{}}' })
  assert.equal(b.stdout.trim(), '0')
  assert.equal(b.calls.length, 0)
})
