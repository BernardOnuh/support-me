/** @type {import('jest').Config} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>/src"],
  testMatch: ["**/__tests__/**/*.test.ts"],
  clearMocks: true,
  // Coverage (#487). `npm test` measures src/ and fails when a metric falls below
  // the thresholds, which is what CI runs. Only the mocked unit suites feed this
  // number; the Postgres suites (npm run test:integration) have their own config.
  collectCoverage: true,
  coverageProvider: "v8",
  collectCoverageFrom: [
    "src/**/*.ts",
    "!src/**/__tests__/**",
    "!src/integration/**",
    "!src/**/*.d.ts",
  ],
  coverageReporters: ["text-summary", "json-summary", "lcov"],
  coverageDirectory: "coverage",
  // Measured at 92.78% statements/lines, 85.82% branches, 91.95% functions
  // when introduced; set a few points below so only a real regression fails.
  coverageThreshold: {
    global: { statements: 88, lines: 88, functions: 87, branches: 80 },
  },
};
