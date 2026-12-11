// Jest-only stand-in for the `uuid` package. The security override in package.json pins uuid ^13, which is ESM-only, and Jest's
// CommonJS runtime cannot parse it (any spec that imports a TypeORM entity failed to load). TypeORM and the application only use
// `v4`, which is exactly crypto.randomUUID(). Mapped in package.json (jest.moduleNameMapper); the application itself still uses the real package.
const { randomUUID } = require('crypto');
module.exports = { v4: () => randomUUID() };
