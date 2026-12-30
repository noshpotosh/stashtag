const { execFileSync } = require('node:child_process');
const { verify } = require('./verify-package');
const { CHANNEL, PACKAGE_PATH } = require('./package-config');

/** Verify the reviewed archive again immediately before handing it to VSCE. */
async function publish(args, env, inspect = verify, run = execFileSync) {
  if (args.length !== 1 || args[0] !== '--oidc' || env.VSCE_PAT) {
    throw new Error('Marketplace publishing requires --oidc without VSCE_PAT.');
  }
  if (env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw new Error('Dispatch Publish Marketplace from main.');
  }
  if (!/^[a-f0-9]{64}$/.test(env.EXPECTED_SHA256 ?? '')) {
    throw new Error('Supply the reviewed VSIX SHA-256 digest.');
  }

  const { checksum } = await inspect(PACKAGE_PATH);
  if (checksum !== env.EXPECTED_SHA256) {
    throw new Error('The VSIX differs from the reviewed release.');
  }

  const command = ['publish', '--packagePath', PACKAGE_PATH, '--oidc'];
  if (CHANNEL === 'pre-release') {
    command.push('--pre-release');
  }
  run('vsce', command, { stdio: 'inherit' });
}

if (require.main === module) {
  publish(process.argv.slice(2), process.env).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { publish };
