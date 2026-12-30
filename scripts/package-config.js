const path = require('node:path');
const manifest = require('../package.json');

const CHANNEL = process.env.STASHTAG_CHANNEL ?? 'stable';
if (!['stable', 'pre-release'].includes(CHANNEL)) {
  throw new Error('STASHTAG_CHANNEL must be stable or pre-release.');
}

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PACKAGE_FILENAME = `${manifest.name}-${manifest.version}.vsix`;
const PACKAGE_DIRECTORY = path.join(PROJECT_ROOT, 'artifacts');
const PACKAGE_PATH = path.join(PACKAGE_DIRECTORY, PACKAGE_FILENAME);
const EXTENSION_ID = `${manifest.publisher}.${manifest.name}`;

module.exports = { CHANNEL, PROJECT_ROOT, PACKAGE_FILENAME, PACKAGE_DIRECTORY, PACKAGE_PATH, EXTENSION_ID };
