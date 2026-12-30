const { test } = require('node:test');
const assert = require('node:assert/strict');
const { publish } = require('../scripts/publish');
const { CHANNEL, PACKAGE_PATH } = require('../scripts/package-config');

const env = {
  GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  EXPECTED_SHA256: 'a'.repeat(64)
};

test('publishing requires manual dispatch on main, OIDC and a reviewed digest', async () => {
  for (const [args, overrides] of [
    [[], {}],
    [['--oidc', '--pat'], {}],
    [['--oidc'], { VSCE_PAT: 'unexpected' }],
    [['--oidc'], { GITHUB_REF: 'refs/heads/develop' }],
    [['--oidc'], { GITHUB_EVENT_NAME: 'push' }],
    [['--oidc'], { EXPECTED_SHA256: 'invalid' }]
  ]) {
    await assert.rejects(publish(args, { ...env, ...overrides }, assert.fail, assert.fail),
      /requires --oidc|Dispatch Publish|Supply the reviewed/);
  }
});

test('a changed archive cannot publish even if its sidecar matches', async () => {
  const inspect = async () => ({ checksum: 'b'.repeat(64) });
  await assert.rejects(publish(['--oidc'], env, inspect, assert.fail), /differs/);
});

test('VSCE receives the exact verified archive and selected channel', async () => {
  const calls = [];
  const inspect = async (file) => {
    calls.push(file);
    return { checksum: env.EXPECTED_SHA256 };
  };

  await publish(['--oidc'], env, inspect, (bin, args) => calls.push([bin, ...args]));
  const flags = CHANNEL === 'pre-release' ? ['--pre-release'] : [];
  assert.deepEqual(calls, [PACKAGE_PATH, ['vsce', 'publish', '--packagePath', PACKAGE_PATH, '--oidc', ...flags]]);
});
