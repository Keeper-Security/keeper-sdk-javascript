module.exports = {
    testEnvironment: 'node',
    testMatch: ['<rootDir>/src/**/*.test.ts'],
    testPathIgnorePatterns: ['/node_modules/', '/dist/'],
    transform: {
        // .js is included so the ESM-only @noble packages used by keeperapi can be transpiled to CommonJS.
        '^.+\\.[tj]s$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.test.json', diagnostics: false }],
    },
    // keeperapi/dist is already CommonJS (and large), so skip it to keep runs fast.
    transformIgnorePatterns: ['node_modules/(?!@noble/)', '/keeperapi/dist/'],
    collectCoverageFrom: ['src/pam/{action,connection,rbi}/**/*.ts', '!**/index.ts', '!**/*.test.ts'],
}
