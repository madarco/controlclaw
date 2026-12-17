import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadWebMcpBridge } from "../runtime";

// Exercise the installed package's transport, rather than a copy of its message filter.
const require = createRequire(import.meta.url);
const transportUrl = pathToFileURL(resolve(dirname(require.resolve("@mcp-b/global")), "../../transports/dist/index.js")).href;

test("bridge configuration precedes import and rejects embedded-parent messages", async () => {
  const { TabServerTransport } = await import(transportUrl);
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const parent = {};
  const page = Object.assign(new EventTarget(), {
    parent,
    location: { origin: "https://console.example.com" },
    postMessage() {},
    __webModelContextOptions: { transport: { iframeServer: { allowedOrigins: ["*"] } } },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: page });
  let transport: InstanceType<typeof TabServerTransport> | undefined;
  try {
    await loadWebMcpBridge(async () => {
      const options = page.__webModelContextOptions as unknown as NonNullable<Window["__webModelContextOptions"]>;
      assert.equal(options.transport?.iframeServer, false);
      assert.deepEqual(options.transport?.tabServer, { allowedOrigins: [page.location.origin] });
      transport = new TabServerTransport(options.transport?.tabServer);
      await transport!.start();
    });
    let received = 0;
    transport!.onmessage = () => { received++; };
    const send = (source: unknown, origin: string) => page.dispatchEvent(Object.assign(new Event("message"), {
      source, origin,
      data: { channel: "mcp-default", type: "mcp", direction: "client-to-server", payload: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
    }));
    send(parent, "https://attacker.example");
    send(parent, page.location.origin);
    send(page, "https://attacker.example");
    assert.equal(received, 0);
    send(page, page.location.origin);
    assert.equal(received, 1);
  } finally {
    await transport?.close();
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("native availability is captured before the bridge and survives a second load", async () => {
  const { hasNativeWebMcp } = await import("../runtime");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const page = { modelContext: new EventTarget() };
  Object.defineProperty(globalThis, "document", { configurable: true, value: page });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://console.example.com" } } });
  try {
    await loadWebMcpBridge(async () => { page.modelContext = Object.assign(new EventTarget(), { listTools() {} }); });
    assert.equal(hasNativeWebMcp(), true);
    await loadWebMcpBridge(async () => {});
    assert.equal(hasNativeWebMcp(), true);
  } finally {
    for (const [name, descriptor] of [["document", originalDocument], ["window", originalWindow]] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
