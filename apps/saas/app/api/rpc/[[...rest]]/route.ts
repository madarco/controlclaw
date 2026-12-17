import { RPCHandler } from "@orpc/server/fetch";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { onError } from "@orpc/server";
import { OpenAPIReferencePlugin } from "@orpc/openapi/plugins";
import { ZodToJsonSchemaConverter } from "@orpc/zod";
import { router } from "@/lib/orpc.router";

/**
 * Most calls answer in well under a second. A few wait on an agent: switching a skill (up to 120 s)
 * and growing an agent's storage (up to 160 s, when the box's own lock is held by its once-a-minute
 * beat; `growVmStorage`). A function cut before such a call returns loses what the handler does
 * afterwards, which for a grow is the Activity line saying who did it. 300 s is the same limit the
 * requests stream has.
 */
export const maxDuration = 300;

const isDev = process.env.NODE_ENV !== "production";

const plugins = isDev
  ? [
      new OpenAPIReferencePlugin({
        docsProvider: "scalar",
        docsPath: "/docs",
        specPath: "/spec.json",
        schemaConverters: [new ZodToJsonSchemaConverter()],
        specGenerateOptions: {
          info: {
            title: "ControlClaw API",
            version: "1.0.0",
          },
          servers: [
            { url: `${process.env.PORTLESS_URL || process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"}/api/rpc` },
          ],
          security: [{ cookieAuth: [] }],
          components: {
            securitySchemes: {
              cookieAuth: {
                type: "apiKey",
                in: "cookie",
                // The console's session cookie (lib/auth.cookies.ts): `__Host-` so no other host
                // on controlclaw.com can write one. Dev-only docs UI, so the plain-http name is
                // the one worth showing here.
                name: "cc.session_token",
              },
            },
          },
        },
      }),
    ]
  : [];

// RPC handler for client calls (RPCLink uses RPC encoding)
const rpcHandler = new RPCHandler(router, {
  interceptors: [
    onError((error) => {
      console.error("[oRPC]", error);
    }),
  ],
});

// OpenAPI handler for docs UI and REST-style test requests (dev only)
const openApiHandler = isDev
  ? new OpenAPIHandler(router, {
      plugins,
      interceptors: [
        onError((error) => {
          console.error("[oRPC]", error);
        }),
      ],
    })
  : null;

async function handleRequest(request: Request) {
  const context = { headers: request.headers };

  // Try RPC handler first (for client RPCLink calls)
  const { response: rpcResponse } = await rpcHandler.handle(request, {
    prefix: "/api/rpc",
    context,
  });
  if (rpcResponse) return rpcResponse;

  // In dev, try OpenAPI handler (for docs UI, spec, and REST-style test requests)
  if (openApiHandler) {
    const { response: openApiResponse } = await openApiHandler.handle(request, {
      prefix: "/api/rpc",
      context,
    });
    if (openApiResponse) return openApiResponse;
  }

  return new Response("Not found", { status: 404 });
}

export const GET = handleRequest;
export const POST = handleRequest;
export const PUT = handleRequest;
export const PATCH = handleRequest;
export const DELETE = handleRequest;
