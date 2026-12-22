// Jest for the integration tests, as Medusa's "Testing Tools" chapter sets it
// up. Runs serially (`--runInBand`, in package.json).

process.env.NODE_ENV = 'test'
// The runner reads the database settings when a test file is imported, and
// creates its own databases there. The defaults match CONTRIBUTING.md.
// `localhost`, not 127.0.0.1: Medusa asks any other host for TLS.
process.env.DB_HOST ??= 'localhost'
process.env.DB_PORT ??= '5432'
process.env.DB_USERNAME ??= 'postgres'
process.env.DB_PASSWORD ??= 'postgres'

module.exports = {
  transform: {
    '^.+\\.[jt]s$': [
      '@swc/jest',
      {
        jsc: {
          parser: { syntax: 'typescript', decorators: true },
          target: 'es2021',
        },
      },
    ],
  },
  testEnvironment: 'node',
  verbose: true,
  moduleFileExtensions: ['js', 'ts', 'json'],
  modulePathIgnorePatterns: ['dist/', '<rootDir>/.medusa/'],
  setupFiles: ['./setup.js'],
  testMatch: ['**/http/*.spec.[jt]s'],
}
