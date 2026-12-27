import antfu from '@antfu/eslint-config'

export default antfu(
  {
    stylistic: true,
    ignores: ['**/.medusa/**', '**/node_modules/**', '**/*.md'],
  },
  {
    rules: {
      'antfu/if-newline': 'off',
      'curly': 'off',
      'antfu/curly': 'off',
      // Line breaks and arrow functions are left to the author.
      'antfu/reasonable-newline': 'off',
      'antfu/consistent-chaining': 'off',
      'antfu/top-level-function': 'off',
      // Functions are hoisted: a file reads from its purpose down to its helpers.
      'ts/no-use-before-define': ['error', { functions: false, classes: false, variables: false }],
      'antfu/no-top-level-await': 'off',
      // pnpm-workspace.yaml holds only the settings this repository decided on.
      'pnpm/yaml-enforce-settings': 'off',
    },
  },
  {
    files: ['**/*.ts'],
    rules: {
      // Each would change what the code does, not how it reads: the class of an
      // error, or a call that the compiled target (ES2021) does not have.
      'unicorn/prefer-type-error': 'off',
      'e18e/prefer-object-has-own': 'off',
      'e18e/prefer-timer-args': 'off',
      // The options are a type, not an interface: Medusa takes a plugin's options
      // as a `Record<string, unknown>`, which an interface is not assignable to.
      'ts/consistent-type-definitions': 'off',
      // A zod schema and its type share a name.
      'ts/no-redeclare': 'off',
      // Test titles start with names such as Medusa and Boxtal.
      'test/prefer-lowercase-title': 'off',
    },
  },
  {
    files: ['**/*.{js,ts,mjs}'],
    rules: {
      'node/prefer-global/process': 'off',
      'node/prefer-global/buffer': 'off',
      'no-console': 'off',
    },
  },
  // Medusa wants a workflow's constructor to be a plain function.
  {
    files: ['src/workflows/label-workflows.ts'],
    rules: {
      'prefer-arrow-callback': 'off',
    },
  },
  // The unit tests run on Node's own test runner, with no framework to install.
  {
    files: ['test/**/*.mjs'],
    rules: {
      'test/no-import-node-test': 'off',
    },
  },
)
