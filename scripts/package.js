const fs = require('node:fs/promises');
const path = require('node:path');
const { createVSIX } = require('@vscode/vsce');
const { verify } = require('./verify-package');
const { PROJECT_ROOT, PACKAGE_PATH, CHANNEL } = require('./package-config');

/** Verify a staged pair before replacing a local build. Keep previous bytes for rollback. */
async function buildPackage(destination = PACKAGE_PATH, build = createVSIX, inspect = verify) {
  const directory = path.dirname(destination);
  const filename = path.basename(destination);
  await fs.mkdir(directory, { recursive: true });
  const staging = await fs.mkdtemp(path.join(directory, '.candidate-'));
  const candidate = path.join(staging, filename);

  try {
    await build({
      cwd: PROJECT_ROOT,
      packagePath: candidate,
      preRelease: CHANNEL === 'pre-release',
      allowMissingRepository: true,
      rewriteRelativeLinks: false,
      dependencies: false
    });
    await inspect(candidate, { writeChecksum: true });
    await inspect(candidate);
    await promote(candidate, destination);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function promote(candidate, destination) {
  const directory = path.dirname(destination);
  const name = path.basename(destination);
  const files = await fs.readdir(directory);
  const previous = files.includes(name);

  if (previous !== files.includes(name + '.sha256')) {
    throw new Error('Incomplete previous package pair. Preserve and review it before rebuilding.');
  }

  let backup;
  if (previous) {
    const history = path.join(directory, 'history');
    await fs.mkdir(history, { recursive: true });
    backup = path.join(await fs.mkdtemp(path.join(history, 'previous-')), name);
    await fs.copyFile(destination, backup);
    await fs.copyFile(destination + '.sha256', backup + '.sha256');
  }

  await fs.rename(candidate, destination);
  try {
    await fs.rename(candidate + '.sha256', destination + '.sha256');
  } catch (error) {
    if (backup) {
      await fs.copyFile(backup, destination);
    } else {
      await fs.rm(destination);
    }
    throw error;
  }
}

if (require.main === module) {
  buildPackage().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { buildPackage };
