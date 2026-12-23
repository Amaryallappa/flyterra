import js from '@eslint/js'
import globals from 'globals'
import tsParser from '@typescript-eslint/parser'
import tsPlugin from '@typescript-eslint/eslint-plugin'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'

/**
 * `npm run lint` had never once run: the script calls ESLint 9, which needs a
 * flat config, and the repo had no config file of either format. That is why
 * unused imports, duplicate React keys and dead code accumulated unnoticed.
 *
 * Built on the @typescript-eslint packages already in devDependencies, so this
 * adds no new toolchain beyond the two React plugins.
 */
export default [
  {
    ignores: [
      'dist/**', 'dist-*/**', 'node_modules/**',
      'src/pages_mockup/**', 'scratch/**', 'public/**',
      '**/*.html', 'netlify/functions/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser, ...globals.es2021 },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],

      // TypeScript handles these; the base rules produce false positives on TS.
      'no-undef': 'off',
      'no-unused-vars': 'off',

      // Unused imports are exactly the class of bug that put socket.io-client in
      // the bundle for nothing. Underscore-prefixed names stay allowed.
      '@typescript-eslint/no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],

      // The codebase leans on `any` heavily today. Warn rather than error so the
      // script is usable now; tighten once the count comes down.
      '@typescript-eslint/no-explicit-any': 'warn',

      'no-console': ['warn', { allow: ['warn', 'error'] }],
      eqeqeq: ['warn', 'smart'],
      'no-debugger': 'error',
    },
  },
  {
    files: ['*.config.js', 'vite.config.ts', 'tailwind.config.js', 'postcss.config.js'],
    languageOptions: { globals: { ...globals.node } },
  },
]
