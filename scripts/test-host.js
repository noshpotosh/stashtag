const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const {
  runTests,
  downloadAndUnzipVSCode,
  resolveCliArgsFromVSCodeExecutablePath
} = require('@vscode/test-electron');
const { PACKAGE_PATH, EXTENSION_ID } = require('./package-config');
const { verify } = require('./verify-package');
const manifest = require('../package.json');
const { createGitAdapter } = require('../dist/adapters/git');

const execFileAsync = promisify(execFile);
const { runGit } = createGitAdapter();

/** Run source or packaged host tests and remove the temporary workspace and profile on exit. */
async function testHost() {
  const packagePath = process.env.STASHTAG_VSIX
    ? path.resolve(process.env.STASHTAG_VSIX)
    : process.argv.includes('--package')
      ? PACKAGE_PATH
      : undefined;
  if (packagePath) {
    await verify(packagePath);
  }

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'stashtag-host-'));

  try {
    const workspace = path.join(temp, 'workspace');
    await fs.mkdir(workspace);
    await runGit(workspace, ['init']);
    await runGit(workspace, ['config', 'core.autocrlf', 'false']);
    await runGit(workspace, ['config', 'user.name', 'Extension Test']);
    await runGit(workspace, ['config', 'user.email', 'test@example.invalid']);
    await fs.writeFile(path.join(workspace, 'example.txt'), 'original\n');
    await runGit(workspace, ['add', '.']);
    await runGit(workspace, ['commit', '-m', 'initial']);
    await fs.writeFile(path.join(workspace, 'example.txt'), 'stashed\n');
    await runGit(workspace, ['stash', 'push', '-m', 'release test']);

    const version = process.env.VSCODE_VERSION || 'stable';
    const executable = process.env.VSCODE_EXECUTABLE || await downloadExecutable(version);
    let extensionPath = path.resolve(__dirname, '..');

    if (packagePath) {
      const [cli, ...args] = resolveCliArgsFromVSCodeExecutablePath(executable);
      await execFileAsync(
        cli,
        [
          ...args,
          '--user-data-dir',
          path.join(temp, 'profile'),
          '--extensions-dir',
          path.join(temp, 'extensions'),
          '--install-extension',
          packagePath,
          '--force'
        ],
        { shell: process.platform === 'win32' }
      );

      const installed = (await fs.readdir(path.join(temp, 'extensions'))).find((name) =>
        name.toLowerCase().startsWith(`${EXTENSION_ID.toLowerCase()}-${manifest.version}`)
      );
      if (!installed) {
        throw new Error('Packaged extension installation failed');
      }

      extensionPath = path.join(temp, 'extensions', installed);
      const installedManifest = JSON.parse(
        await fs.readFile(path.join(extensionPath, 'package.json'), 'utf8')
      );
      if (
        `${installedManifest.publisher}.${installedManifest.name}` !== EXTENSION_ID ||
        installedManifest.version !== manifest.version
      ) {
        throw new Error('Installed package identity/version mismatch');
      }
    }

    await runTests({
      vscodeExecutablePath: executable,
      extensionDevelopmentPath: extensionPath,
      extensionTestsEnv: {
        // Electron can strip empty GIT_CONFIG_VALUE_n variables, leaving invalid pairs.
        // The disposable local repository needs no caller-supplied command configuration.
        GIT_CONFIG_COUNT: '0',
        STASHTAG_EXPECTED_PATH: extensionPath,
        STASHTAG_EXPECTED_ID: EXTENSION_ID,
        STASHTAG_EXPECTED_VERSION: manifest.version
      },
      extensionTestsPath: path.resolve(__dirname, '../test/host/index.js'),
      launchArgs: [
        workspace,
        '--user-data-dir',
        path.join(temp, 'profile'),
        '--extensions-dir',
        path.join(temp, 'extensions'),
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-updates'
      ]
    });
  } finally {
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 6 });
  }
}

/** Resolve the launcher inside the downloaded bundle when its macOS name has changed. */
async function downloadExecutable(version) {
  const executable = await downloadAndUnzipVSCode(version);
  if (process.platform !== 'darwin' || path.basename(executable) !== 'Electron') {
    return executable;
  }

  // test-electron 2.5.2 returns the legacy launcher name on macOS.
  const directory = path.dirname(executable);
  const files = await fs.readdir(directory);
  const launcher = ['Electron', 'Code - Insiders', 'Code'].find((name) => files.includes(name));

  return launcher ? path.join(directory, launcher) : executable;
}

testHost().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
