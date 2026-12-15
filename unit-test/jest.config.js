const path = require('path')

// Tests import the SDK straight from KeeperSdk/src, so keeperapi must resolve to the
// same copy the SDK uses (KeeperSdk/node_modules). Run `npm install` in KeeperSdk first.
const repoRoot = path.resolve(__dirname, '..')
const keeperApi = path.join(repoRoot, 'KeeperSdk/node_modules/@keeper-security/keeperapi')

module.exports = {
    // rootDir is the repo root so coverage can be collected from KeeperSdk/src; `roots` limits what is scanned.
    rootDir: repoRoot,
    roots: ['<rootDir>/unit-test', '<rootDir>/KeeperSdk/src/pam'],
    testEnvironment: 'node',
    testMatch: ['<rootDir>/unit-test/**/*.test.ts'],
    testPathIgnorePatterns: ['/node_modules/'],
    transform: {
        // .js is included so the ESM-only @noble packages used by keeperapi can be transpiled to CommonJS.
        '^.+\\.[tj]s$': [
            require.resolve('ts-jest'),
            { tsconfig: '<rootDir>/unit-test/tsconfig.json', diagnostics: false },
        ],
    },
    // keeperapi/dist is already CommonJS (and large), so skip it to keep runs fast.
    transformIgnorePatterns: ['node_modules/(?!@noble/)', '/keeperapi/dist/'],
    moduleNameMapper: {
        '^@keeper-security/keeperapi$': keeperApi,
    },
    collectCoverageFrom: ['<rootDir>/KeeperSdk/src/pam/{action,connection,rbi}/**/*.ts', '!**/index.ts'],
    coverageDirectory: '<rootDir>/unit-test/coverage',
}
