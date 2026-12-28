module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  plugins: ['@typescript-eslint'],
  env: {
    node: true,
    es6: true,
  },

  parserOptions: {
    ecmaVersion: 2020,
    sourceType: 'module',
    project: ['./tsconfig.json',],
    tsconfigRootDir: __dirname,
    extraFileExtensions: ['.vue'],
  },
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
  ],
  rules: {

    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/no-misused-promises': 'error',
    '@typescript-eslint/await-thenable': 'error',

    'no-unused-vars': 'off',
    '@typescript-eslint/no-unused-vars': ['warn', {
      'argsIgnorePattern': '^_',
      'varsIgnorePattern': '^_',
      'ignoreRestSiblings': true
    }],

    '@typescript-eslint/no-explicit-any': 'warn',
    '@typescript-eslint/no-non-null-assertion': 'warn',

    '@typescript-eslint/no-var-requires': 'warn',
    '@typescript-eslint/no-require-imports': 'warn',

    '@typescript-eslint/no-inferrable-types': 'off',

    'no-var': 'warn',
    'no-console': 'off', // 允许 console 语句
    'no-debugger': 'warn',
    'no-unreachable': 'warn',
    'no-undef': 'off', // TypeScript 会处理这个
  },
  overrides: [
    {

      files: ['*.vue'],
      extends: ['plugin:vue/vue3-essential'],
      parser: 'vue-eslint-parser',
      parserOptions: {
        parser: '@typescript-eslint/parser',
        ecmaVersion: 2020,
        sourceType: 'module',

        project: ['./tsconfig.json',],
        tsconfigRootDir: __dirname,
        extraFileExtensions: ['.vue'],
      },
      rules: {

        'vue/multi-word-component-names': 'off',

        'vue/no-mutating-props': 'warn',
      },
    },
    {

      files: ['**/*.d.ts'],
      rules: {
        '@typescript-eslint/no-empty-object-type': 'off',
      },
    },
  ],
  ignorePatterns: [
    'dist/',
    'node_modules/',
    '*.js',
    'webpack.config.js',
    'out/',
  ],
};
