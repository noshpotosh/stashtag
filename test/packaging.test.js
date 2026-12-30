const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const manifest = require('../package.json');
const {
  verify,
  verifyEntries,
  verifyChannel,
  verifyChecksum,
  REQUIRED_FILES,
  packagedPath,
  RUNTIME_FILES
} = require('../scripts/verify-package');
const { CHANNEL, PROJECT_ROOT, PACKAGE_FILENAME, PACKAGE_PATH } = require('../scripts/package-config');

test('package paths derive exclusively from the current manifest', () => {
  assert.equal(PACKAGE_FILENAME, `${manifest.name}-${manifest.version}.vsix`);
  assert.equal(PACKAGE_PATH, path.join(PROJECT_ROOT, 'artifacts', PACKAGE_FILENAME));
});

test('package verification accepts required files with exact local bytes', async () => {
  await verifyEntries(await validEntries());
});

test('package verification rejects missing, unexpected, and modified runtime files', async () => {
  const file = packagedPath(RUNTIME_FILES[0]);
  const missing = await validEntries();
  missing.delete(file);

  await assert.rejects(verifyEntries(missing), /Missing packaged file/);

  for (const unexpected of [
    'extension/src/extension.ts',
    'extension/dist/extension.js.map',
    'extension/node_modules/x.js',
    'extension/test/test.js',
    'extension/old.vsix'
  ]) {
    const entries = await validEntries();
    entries.set(unexpected, Buffer.from('unexpected'));

    await assert.rejects(verifyEntries(entries), /Unexpected packaged file/);
  }
  const modified = await validEntries();
  modified.set(file, Buffer.from('modified'));

  await assert.rejects(verifyEntries(modified), /Packaged file differs/);
});

test('package verification rejects incorrect manifest identity and entry point', async () => {
  for (const [key, value] of Object.entries({
    version: '0.0.0',
    publisher: 'other',
    name: 'other',
    main: './src/extension.js'
  })) {
    const entries = await validEntries();
    entries.set(
      'extension/package.json',
      Buffer.from(JSON.stringify({ ...manifest, [key]: value }))
    );

    await assert.rejects(verifyEntries(entries), /Package .* mismatch/);
  }
});

const preReleaseFlag = '<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true"/>';

test('package verification requires the requested channel and consistent identity', async () => {
  verifyChannel('', 'stable');
  verifyChannel(preReleaseFlag, 'pre-release');
  assert.throws(() => verifyChannel(preReleaseFlag, 'stable'), /Expected stable/);
  assert.throws(() => verifyChannel('', 'pre-release'), /Expected pre-release/);
  assert.throws(() => verifyChannel(preReleaseFlag.repeat(2), 'pre-release'), /Expected pre-release/);

  const mismatch = await validEntries();
  mismatch.set(
    'extension.vsixmanifest',
    Buffer.from(
      mismatch
        .get('extension.vsixmanifest')
        .toString()
        .replace(`Version="${manifest.version}"`, 'Version="0.0.0"')
    )
  );

  await assert.rejects(verifyEntries(mismatch), /VSIX Version mismatch/);
});

test('missing package overrides fail with an actionable error', async () => {
  await assert.rejects(
    verify(path.join(PROJECT_ROOT, 'artifacts', 'missing.vsix')),
    /Run npm run package first/
  );
});

/** Read the required local files into an in-memory candidate archive. */
async function validEntries() {
  const entries = new Map(
    await Promise.all(
      REQUIRED_FILES.map(async (file) => [
        packagedPath(file),
        await fs.readFile(path.join(PROJECT_ROOT, file))
      ])
    )
  );
  entries.set('[Content_Types].xml', Buffer.from('<Types/>'));
  entries.set(
    'extension.vsixmanifest',
    Buffer.from(
      `<PackageManifest><Identity Id="${manifest.name}" Version="${manifest.version}" Publisher="${manifest.publisher}"/>${CHANNEL === 'pre-release' ? preReleaseFlag : ''}</PackageManifest>`
    )
  );

  return entries;
}

test('a failed candidate leaves the previous package and checksum intact', async (t) => {
  const { buildPackage } = require('../scripts/package');
  const folder = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'stashtag-build-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, PACKAGE_FILENAME);
  await fs.writeFile(file, 'original');
  await assert.rejects(verifyChecksum(file, 'expected'), { code: 'ENOENT' });
  await fs.writeFile(file + '.sha256', 'old digest');
  await assert.rejects(verifyChecksum(file, 'expected'), /Checksum mismatch/);
  const build = async ({ packagePath }) => fs.writeFile(packagePath, 'new');
  await assert.rejects(buildPackage(file, build, async () => {
    throw new Error('invalid candidate');
  }), /invalid candidate/);
  assert.equal(await fs.readFile(file, 'utf8'), 'original');
  await verifyChecksum(file, 'old digest');
  await buildPackage(file, build, async (candidate) => fs.writeFile(candidate + '.sha256', 'new digest'));
  const [previous] = await fs.readdir(path.join(folder, 'history'));
  const archived = path.join(folder, 'history', previous, PACKAGE_FILENAME);
  assert.equal(await fs.readFile(archived, 'utf8'), 'original');
  await verifyChecksum(archived, 'old digest');
  await verifyChecksum(file, 'new digest');
});
