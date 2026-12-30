const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const yauzl = require('yauzl');
const manifest = require('../package.json');
const { PROJECT_ROOT, PACKAGE_PATH, CHANNEL } = require('./package-config');

const RUNTIME_FILES = [
  'dist/adapters/files.js',
  'dist/adapters/git/changes.js',
  'dist/adapters/git/index.js',
  'dist/adapters/git/maintenance.js',
  'dist/adapters/git/recovery.js',
  'dist/adapters/git/restore.js',
  'dist/adapters/git/transferResults.js',
  'dist/adapters/git/worktree.js',
  'dist/adapters/scheduler.js',
  'dist/adapters/storage/metadata.js',
  'dist/adapters/storage/metadataWatcher.js',
  'dist/adapters/storage/ownedLock.js',
  'dist/adapters/vscode/dirtyFiles.js',
  'dist/adapters/vscode/mergeEditor.js',
  'dist/adapters/vscode/repositories.js',
  'dist/adapters/vscode/workspaceState.js',
  'dist/container.js',
  'dist/core/domain/models.js',
  'dist/core/domain/tags.js',
  'dist/core/ports/index.js',
  'dist/core/stashStore.js',
  'dist/core/usecases/stashes.js',
  'dist/core/usecases/tags.js',
  'dist/extension.js',
  'dist/presentation/commands/assignments.js',
  'dist/presentation/commands/changes.js',
  'dist/presentation/commands/files.js',
  'dist/presentation/commands/recovery.js',
  'dist/presentation/commands/repositories.js',
  'dist/presentation/commands/shared.js',
  'dist/presentation/commands/stashes.js',
  'dist/presentation/commands/tags.js',
  'dist/presentation/constants.js',
  'dist/presentation/providers/documents.js',
  'dist/presentation/providers/stashTree.js',
  'dist/presentation/providers/tagsDragAndDrop.js',
  'dist/presentation/views.js'
];

const REQUIRED_FILES = [
  'package.json',
  ...RUNTIME_FILES,
  'LICENSE',
  'README.md',
  'CHANGELOG.md',
  '.github/project-icon.png',
  'media/stashtag.svg',
  'media/stashtag.png',
  'media/apply-file-confirmation.png'
];
const PACKAGED_FILENAMES = {
  LICENSE: 'LICENSE.txt',
  'README.md': 'readme.md',
  'CHANGELOG.md': 'changelog.md'
};
const ARCHIVE_METADATA = ['[Content_Types].xml', 'extension.vsixmanifest'];

/** Verify the exact archive bytes and optionally record their checksum after a build. */
async function verify(packagePath = PACKAGE_PATH, { writeChecksum = false } = {}) {
  let bytes;
  try {
    bytes = await fs.readFile(packagePath);
  } catch (error) {
    throw new Error(`Cannot read package ${packagePath}. Run npm run package first.`, {
      cause: error
    });
  }

  const entries = await readPackageEntries(bytes);
  await verifyEntries(entries);

  const checksum = crypto.createHash('sha256').update(bytes).digest('hex');
  const checksumLine = `${checksum}  ${path.basename(packagePath)}\n`;
  if (writeChecksum) {
    await fs.writeFile(`${packagePath}.sha256`, checksumLine);
  } else {
    await verifyChecksum(packagePath, checksumLine);
  }

  console.log(
    `Verified ${path.basename(packagePath)} (${entries.size} entries). SHA-256: ${checksum}`
  );

  return { checksum, manifest: JSON.parse(entries.get('extension/package.json').toString()) };
}

/** Reject unexpected contents and require byte equality with the clean local build. */
async function verifyEntries(
  entries,
  readLocal = (file) => fs.readFile(path.join(PROJECT_ROOT, file))
) {
  const allowed = new Set([...ARCHIVE_METADATA, ...REQUIRED_FILES.map(packagedPath)]);
  for (const name of entries.keys()) {
    assert.ok(allowed.has(name), `Unexpected packaged file: ${name}`);
  }
  for (const name of allowed) {
    assert.ok(entries.has(name), `Missing packaged file: ${name}`);
  }

  const manifestText = entries.get('extension/package.json').toString();
  assert.doesNotMatch(manifestText, /%[\w.-]+%/, 'Unresolved manifest localization placeholder');
  const packaged = JSON.parse(manifestText);
  assert.equal(packaged.l10n, undefined, 'Expected an English-only manifest');
  assert.equal(packaged.version, manifest.version, 'Package version mismatch');
  assert.equal(packaged.publisher, manifest.publisher, 'Package publisher mismatch');
  assert.equal(packaged.name, manifest.name, 'Package name mismatch');
  assert.equal(packaged.main, './dist/extension.js', 'Package entry point mismatch');
  assert.ok(
    !packaged.dependencies || Object.keys(packaged.dependencies).length === 0,
    'Runtime dependencies are not allowed'
  );

  const xml = entries.get('extension.vsixmanifest').toString();
  const identity = xml.match(/<Identity\b[^>]*>/)?.[0] || '';
  for (const [name, value] of Object.entries({
    Id: manifest.name,
    Version: manifest.version,
    Publisher: manifest.publisher
  })) {
    assert.equal(
      identity.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1],
      value,
      `VSIX ${name} mismatch`
    );
  }
  verifyChannel(xml, CHANNEL);

  for (const file of REQUIRED_FILES) {
    assert.ok(
      entries.get(packagedPath(file)).equals(await readLocal(file)),
      `Packaged file differs: ${file}`
    );
  }
}

/** Read an in-memory archive snapshot, rejecting duplicates and closing the archive on errors. */
async function readPackageEntries(bytes) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, archive) => {
      if (error) {
        return reject(error);
      }

      const entries = new Map();
      const fail = (error) => {
        archive.close();
        reject(error);
      };

      archive.on('error', fail);
      archive.on('end', () => resolve(entries));
      archive.on('entry', (entry) => {
        if (entries.has(entry.fileName)) {
          return fail(new Error(`Duplicate packaged file: ${entry.fileName}`));
        }

        archive.openReadStream(entry, (error, stream) => {
          if (error) {
            return fail(error);
          }

          const chunks = [];
          stream.on('error', fail);
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('end', () => {
            entries.set(entry.fileName, Buffer.concat(chunks));
            archive.readEntry();
          });
        });
      });
      archive.readEntry();
    });
  });
}

/** Map a project file to its VSCE archive path. */
function packagedPath(file) {
  return `extension/${PACKAGED_FILENAMES[file] || file}`;
}

async function verifyChecksum(packagePath, expected) {
  const recorded = await fs.readFile(packagePath + '.sha256', 'utf8');
  assert.equal(recorded, expected, 'Checksum mismatch');
}

function verifyChannel(xml, channel) {
  const flags = xml.match(/<Property\b[^>]*\bId="Microsoft\.VisualStudio\.Code\.PreRelease"[^>]*>/g) || [];
  if (channel === 'stable') {
    assert.equal(flags.length, 0, 'Expected stable VSIX');
  } else {
    assert.equal(flags.length, 1, 'Expected pre-release VSIX');
    assert.match(flags[0], /\bValue="true"/, 'Expected pre-release VSIX');
  }
}

if (require.main === module) {
  verify(process.env.STASHTAG_VSIX ? path.resolve(process.env.STASHTAG_VSIX) : PACKAGE_PATH).catch(
    (error) => {
      console.error(error);
      process.exitCode = 1;
    }
  );
}

module.exports = {
  verify,
  verifyEntries,
  verifyChannel,
  verifyChecksum,
  readPackageEntries,
  RUNTIME_FILES,
  REQUIRED_FILES,
  packagedPath
};
