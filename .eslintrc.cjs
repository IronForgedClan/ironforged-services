/** @type {import('eslint').Linter.Config} */
module.exports = {
  root: true,
  env: {
    es2022: true,
    node: true,
  },
  globals: {
    // Workers runtime globals the Node env does not declare. `caches` is the
    // edge cache the icon proxy and the seasonal visibility gate use.
    caches: 'readonly',
    ExecutionContext: 'readonly',
    WebSocketPair: 'readonly',
    WebSocketRequestResponsePair: 'readonly',
  },
  parserOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
  },
  extends: ['eslint:recommended', 'prettier'],
  ignorePatterns: ['node_modules/', 'coverage/', 'tmp/', 'dist/', '.wrangler/', 'archive/'],
  rules: {
    'no-unused-vars': [
      'error',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
      },
    ],
    'no-empty': ['error', { allowEmptyCatch: true }],
    eqeqeq: ['error', 'always', { null: 'ignore' }],
    'prefer-const': 'error',
    'no-console': 'off',
  },
  overrides: [
    {
      files: ['**/*.test.js', '**/*.spec.js', 'test/**/*.js'],
      env: {
        node: true,
      },
      rules: {
        'no-unused-vars': 'off',
      },
    },
  ],
};
