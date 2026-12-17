// Loaded before the catalog: RPCLink binds fetch at construction time.
let response: unknown;
export function setRpcFixture(value: unknown) {
  response = value;
}
globalThis.fetch = async () => {
  if (response === undefined)
    throw new Error("Unexpected network request in WebMCP unit test");
  return Response.json({ json: response });
};
