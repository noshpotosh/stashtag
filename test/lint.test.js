const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { ESLint } = require('eslint');

const root = path.resolve(__dirname, '..');
const eslint = new ESLint({ cwd: root });
const commandPath = 'src/presentation/commands/files.ts';
const corePath = 'src/core/usecases/tags.ts';
const adapterPath = 'src/adapters/vscode/mergeEditor.ts';

test('lint requires JSDoc on exported functions and leaves private functions alone', async () => {
  assert.deepEqual(await jsdocErrors(`
    export function named(value: number) { return value; }
    export const wrapped = ((value: number) => value) as (value: number) => number;
    function aliased(value: number) { return value; }
    export { aliased as publicName };
    export default function () { return 1; }
  `), Array(4).fill('jsdoc/require-jsdoc'));
});

test('lint flags missing tags and descriptions on exported function signatures', async () => {
  assert.deepEqual(await jsdocErrors(`
    /** Increment a value. */
    export function increment(value: number) { return value + 1; }

    /**
     * Get a label.
     * @param label
     * @returns
     */
    const getLabel = ((label: string) => label) satisfies (label: string) => string;
    export { getLabel as default };

    /** Use a configured limit. */
    export const readLimit = ({ limit }: { limit: number }) => limit;

    /** Wait for startup. */
    export async function start(): Promise<void> {}
  `), [
    'jsdoc/require-param',
    'jsdoc/require-param',
    'jsdoc/require-param',
    'jsdoc/require-param-description',
    'jsdoc/require-returns',
    'jsdoc/require-returns',
    'jsdoc/require-returns',
    'jsdoc/require-returns-description'
  ]);
});

test('lint rejects a block without a summary or a tag for the actual parameter', async () => {
  assert.deepEqual(await jsdocErrors(`
    /**
     * @param wrongName A parameter that does not exist.
     * @returns The supplied value.
     */
    export function echo(value: number) { return value; }
  `), ['jsdoc/require-description', 'jsdoc/require-param']);
});

test('lint accepts described parameters and returns and permits synchronous void functions', async () => {
  assert.deepEqual(await jsdocErrors(`
    /**
     * Read the configured limit.
     * @param options Configuration for the limit.
     * @param options.limit Maximum count.
     * @returns The configured maximum count.
     */
    export const readLimit = (({ limit }: { limit: number }) => limit) as
      (options: { limit: number }) => number;

    function privateHelper() {}
    const privateFunction = () => privateHelper();

    /** Release cached state. */
    export function reset(): void { privateFunction(); }
  `), []);
});

test('lint rejects a floating VS Code Thenable', async () => {
  assert.deepEqual(await lintMessages(`
    import { window } from 'vscode';
    window.showInformationMessage('File applied');
  `, commandPath), [
    { ruleId: '@typescript-eslint/no-floating-promises', severity: 2 }
  ]);
});

test('lint accepts awaited and explicitly discarded VS Code Thenables', async () => {
  assert.deepEqual(await lintMessages(`
    import { window } from 'vscode';
    async function notify() {
      await window.showInformationMessage('Choose an action', 'Continue');
      void window.showInformationMessage('File applied');
    }
    void notify();
  `, commandPath), []);
});

test('lint rejects an async callback passed to forEach', async () => {
  assert.deepEqual(await lintMessages(`
    [1, 2].forEach(async (value) => {
      await Promise.resolve(value);
    });
  `, commandPath), [
    { ruleId: '@typescript-eslint/no-misused-promises', severity: 2 }
  ]);
});

test('lint permits core to import relative core contracts', async () => {
  assert.deepEqual(await lintMessages(`
    import type { TagPersistence } from '../ports';
    export type Storage = TagPersistence;
  `, corePath), []);
});

test('lint rejects VS Code imports in core', async () => {
  assert.deepEqual(await lintMessages("import 'vscode';", corePath), [
    { ruleId: 'no-restricted-imports', severity: 2 }
  ]);
});

test('lint rejects presentation imports in adapters', async () => {
  assert.deepEqual(await lintMessages("import '../../presentation/constants';", adapterPath), [
    { ruleId: 'no-restricted-imports', severity: 2 }
  ]);
});

async function jsdocErrors(code) {
  const messages = (await lintMessages(code, commandPath))
    .filter(({ ruleId }) => ruleId?.startsWith('jsdoc/'));
  assert.ok(messages.every(({ severity }) => severity === 2));
  return messages.map(({ ruleId }) => ruleId).sort();
}

async function lintMessages(code, sourcePath) {
  const filePath = path.join(root, sourcePath);
  const [result] = await eslint.lintText(code, { filePath });
  assert.equal(result.fatalErrorCount, 0, JSON.stringify(result.messages));
  return result.messages.map(({ ruleId, severity }) => ({ ruleId, severity }));
}
