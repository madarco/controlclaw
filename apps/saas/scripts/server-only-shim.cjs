// Lets the hand-rolled DB-backed tests (`npx tsx -r ./scripts/server-only-shim.cjs <test>`) import
// modules that declare `import "server-only"`. Next.js enforces that marker at build time; under
// plain Node it throws on import, which is meaningless for a script that IS the server.
const Module = require("node:module");
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "server-only") return {};
  return load.call(this, request, ...rest);
};
