const js = require('@eslint/js');
const jsdoc = require('eslint-plugin-jsdoc');
const sonarjs = require('eslint-plugin-sonarjs');
const globals = require('globals');
const ts = require('typescript-eslint');

const productionTypeScript = ['src/**/*.ts'];
const exportDeclaration = ':matches(ExportNamedDeclaration, ExportDefaultDeclaration)';
const functionContext = ':matches(ArrowFunctionExpression, FunctionDeclaration, FunctionExpression)';
const jsdocRules = {
  'require-jsdoc': { require: { FunctionDeclaration: false }, enableFixer: false },
  'require-description': { exemptedBy: [] },
  'require-param': { exemptedBy: [], enableFixer: false },
  'require-param-description': {},
  'require-returns': { exemptedBy: [], forceReturnsWithAsync: true },
  'require-returns-description': {}
};
const functionWrappers = new Set([
  'TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSNonNullExpression'
]);

const booleanOperator = String.raw`/^(?:&&|\|\|)$/`;
const booleanExpression = `LogicalExpression[operator=${booleanOperator}]`;
const booleanChild = (path) => `[${path}.operator=${booleanOperator}]`;
// Four operands form either a three-node chain or a root with two logical children.
const fourOperandShapes = [
  ['left', 'right'],
  ['left', 'left.left'],
  ['left', 'left.right'],
  ['right', 'right.left'],
  ['right', 'right.right']
].map((paths) => paths.map(booleanChild).join(''));
const longCondition = `${booleanExpression}:not(${booleanExpression} > LogicalExpression):matches(${fourOperandShapes.join(', ')})`;

const nonExecutableDeclaration = 'FunctionDeclaration, [declare=true], TSInterfaceDeclaration, TSTypeAliasDeclaration, TSDeclareFunction';
const nonExecutableStatement = [
  'ImportDeclaration, EmptyStatement, ExpressionStatement[directive]',
  nonExecutableDeclaration,
  'ExportAllDeclaration, ExportNamedDeclaration:not([declaration])',
  `${exportDeclaration}:has(> :matches(${nonExecutableDeclaration}))`
].join(', ');

const readabilitySyntax = [
  {
    selector: longCondition,
    message: 'Name a meaningful subcondition to make this condition easier to read.'
  },
  {
    selector: `Program > :not(${nonExecutableStatement}) ~ ImportDeclaration`,
    message: 'Put static imports before executable module code.'
  }
];

// These two names belong to persisted workspace state.
const inlineId = String.raw`/^gitStashes\.(?!(?:tags|repository)$)[\w.-]+$/`;

module.exports = ts.config(
  { ignores: ['node_modules/**', '.vscode-test/**', 'dist/**'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: globals.node },
    rules: {
      'no-unused-vars': ['error', { caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }]
    }
  },
  ...ts.configs.recommended.map((config) => ({ ...config, files: productionTypeScript })),
  {
    files: productionTypeScript,
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: __dirname }
    },
    plugins: {
      jsdoc: {
        ...jsdoc,
        rules: {
          ...jsdoc.rules,
          ...Object.fromEntries(Object.keys(jsdocRules).map((name) =>
            [name, forExportedFunctions(jsdoc.rules[name])]
          ))
        }
      },
      sonarjs,
      stashes: { rules: { 'function-order': functionOrderRule() } }
    },
    settings: {
      jsdoc: { ignoreReplacesDocs: false, overrideReplacesDocs: false, implementsReplacesDocs: false }
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { caughtErrors: 'none' }],
      '@typescript-eslint/no-floating-promises': ['error', { checkThenables: true }],
      '@typescript-eslint/no-misused-promises': 'error',
      'sonarjs/cognitive-complexity': ['warn', 15],
      'max-depth': ['warn', 3],
      ...Object.fromEntries(Object.entries(jsdocRules).map(([name, options]) =>
        [`jsdoc/${name}`, ['error', { ...options, contexts: [functionContext] }]]
      )),
      'no-nested-ternary': 'warn',
      'sonarjs/no-duplicate-string': ['warn', { threshold: 3 }],
      'no-restricted-syntax': ['warn', ...readabilitySyntax],
      'stashes/function-order': 'warn',
      '@typescript-eslint/naming-convention': ['warn', {
        selector: 'variable',
        format: null,
        custom: { regex: '^abs$', match: false }
      }],
      'max-statements-per-line': ['warn', { max: 1 }]
    }
  },
  {
    files: productionTypeScript,
    ignores: ['src/presentation/constants.ts'],
    rules: {
      'no-restricted-syntax': ['warn', ...readabilitySyntax, {
        selector: `:matches(Literal[value=${inlineId}], TemplateLiteral[expressions.length=0][quasis.0.value.cooked=${inlineId}])`,
        message: 'Use the identifier from presentation/constants.ts.'
      }]
    }
  },
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: '^(?!\\.{1,2}/)', message: 'Core imports only relative core modules.' },
            {
              group: ['**/adapters/**', '**/presentation/**', '**/container', '**/extension'],
              message: 'Core depends only on core contracts and plain data.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['src/adapters/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/presentation/**', '**/container', '**/extension'],
              message: 'Adapters must not depend on presentation or composition.'
            }
          ]
        }
      ]
    }
  }
);

// Run the JSDoc rules on the function node itself so they can inspect its signature and body.
function forExportedFunctions(rule) {
  return {
    ...rule,
    create(context) {
      const names = localExportNames(context.sourceCode.ast);
      const listeners = rule.create(context);
      return {
        ...listeners,
        [functionContext](node) {
          if (isExportedFunction(node, names)) {
            listeners[functionContext](node);
          }
        }
      };
    }
  };
}

function isExportedFunction(node, names) {
  let value = node;
  while (functionWrappers.has(value.parent.type)) {
    value = value.parent;
  }

  const binding = value.parent;
  const isInitializer = binding.type === 'VariableDeclarator' && binding.init === value;
  const declaration = isInitializer ? binding.parent : value;
  const name = isInitializer ? binding.id.name : node.id?.name;
  const { parent } = declaration;

  if (parent.type === 'Program') {
    return names.has(name);
  }

  return parent.type === 'ExportNamedDeclaration' || parent.type === 'ExportDefaultDeclaration';
}

function functionOrderRule() {
  return {
    create(context) {
      let seenPrivateFunction = false;
      const names = localExportNames(context.sourceCode.ast);
      return {
        [`:matches(Program, ${exportDeclaration}) > FunctionDeclaration`](node) {
          if (!isExported(node, node.id?.name, names)) {
            seenPrivateFunction = true;
          } else if (seenPrivateFunction) {
            context.report({
              node,
              message: 'Put exported function declarations before private top-level function declarations.'
            });
          }
        }
      };
    }
  };
}

function isExported(declaration, name, names) {
  return declaration.parent.type === 'ExportNamedDeclaration' ||
    declaration.parent.type === 'ExportDefaultDeclaration' || names.has(name);
}

function localExportNames(program) {
  const names = new Set();
  for (const statement of program.body) {
    if (statement.type === 'ExportNamedDeclaration' && !statement.source && statement.exportKind !== 'type') {
      for (const specifier of statement.specifiers) {
        if (specifier.exportKind !== 'type') {
          names.add(specifier.local.name);
        }
      }
    } else if (statement.type === 'ExportDefaultDeclaration' && statement.declaration.type === 'Identifier') {
      names.add(statement.declaration.name);
    }
  }
  return names;
}
