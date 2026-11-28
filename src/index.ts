#!/usr/bin/env node
/**
 * kunavo-mcp: the Kunavo MCP server.
 *
 *   kunavo-mcp                    stdio, for an MCP client that starts it
 *   kunavo-mcp --http [--port N]  Streamable HTTP on /mcp, as a service
 *
 * On stdio the protocol owns stdout, so everything a person should read goes
 * to stderr.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HELP, parseArgs } from "./cli-args.js";
import { KunavoClient, normalizeBaseUrl } from "./client.js";
import { listen } from "./http.js";
import { createKunavoServer } from "./server.js";
import { VERSION } from "./version.js";

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2), process.env);

  if (args.mode === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (args.mode === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  // Refuse a base URL that is not a URL now, not on the first tool call.
  const baseUrl = normalizeBaseUrl(process.env.KUNAVO_BASE_URL);

  if (args.mode === "http") {
    const server = await listen({
      port: args.port,
      host: args.host,
      baseUrl,
      log: (line) => process.stderr.write(`[kunavo-mcp] ${line}\n`),
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : args.port;
    process.stderr.write(
      `[kunavo-mcp] ${VERSION} listening on http://${args.host}:${port}/mcp (API: ${baseUrl})\n`
    );
    const stop = () => {
      server.close(() => process.exit(0));
      // Open keep-alive sockets would hold the process; give them a moment.
      setTimeout(() => process.exit(0), 2_000).unref();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }

  // stdio. Without a key the server still starts, so the client can list its
  // tools; each call then says what is missing instead of the server having
  // died where nobody reads its stderr.
  //
  // A client that could not fill in a variable hands over its placeholder
  // ("${KUNAVO_API_KEY}") as the value. That is no key either.
  const given = process.env.KUNAVO_API_KEY?.trim() ?? "";
  const apiKey = /^\$\{.*\}$/.test(given) ? "" : given;
  let client: KunavoClient | null = null;
  const getClient = (): KunavoClient => {
    client ??= new KunavoClient({ apiKey, baseUrl });
    return client;
  };
  if (!apiKey) {
    process.stderr.write(
      "[kunavo-mcp] KUNAVO_API_KEY is not set: tools will answer with an error until it is. Keys: https://kunavo.com/app/keys\n"
    );
  }

  const server = createKunavoServer({ client: getClient, allowLocalFiles: true });
  await server.connect(new StdioServerTransport());
  process.stderr.write(`[kunavo-mcp] ${VERSION} ready on stdio (API: ${baseUrl})\n`);
}

main().catch((err) => {
  process.stderr.write(`[kunavo-mcp] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
