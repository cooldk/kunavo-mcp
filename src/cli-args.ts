/** The command line of kunavo-mcp. Separate from index.ts so it can be tested without starting a server. */

import { DEFAULT_BASE_URL } from "./client.js";
import { KunavoInputError } from "./errors.js";
import { VERSION } from "./version.js";

export const HELP = `kunavo-mcp ${VERSION} — MCP server for Kunavo (https://kunavo.com)

Usage:
  kunavo-mcp                       Serve over stdio (what an MCP client runs)
  kunavo-mcp --http [options]      Serve over Streamable HTTP at /mcp

Options for --http:
  --port <n>     Port to listen on (default 3920, or $PORT)
  --host <addr>  Address to bind (default 127.0.0.1)

Other:
  --version      Print the version
  --help         Print this help

Environment:
  KUNAVO_API_KEY   Your API key (sk-kn-…), from https://kunavo.com/app/keys.
                   Used on stdio. Over HTTP each request sends its own key
                   as "Authorization: Bearer sk-kn-…".
  KUNAVO_BASE_URL  API base URL (default ${DEFAULT_BASE_URL})

Tools: list_models, chat, generate_image, edit_image, generate_video,
generate_music, get_task, get_usage.
`;

export type Args = { mode: "stdio" | "http" | "help" | "version"; port: number; host: string };

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv): Args {
  const args: Args = {
    mode: "stdio",
    port: Number(env.PORT) > 0 ? Number(env.PORT) : 3920,
    host: "127.0.0.1",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = (name: string): string => {
      const eq = arg.indexOf("=");
      const v = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "") throw new KunavoInputError(`${name} needs a value`);
      return v;
    };
    const flag = arg.split("=")[0];
    switch (flag) {
      case "--help":
      case "-h":
        args.mode = "help";
        break;
      case "--version":
      case "-v":
        args.mode = "version";
        break;
      case "--http":
        if (args.mode === "stdio") args.mode = "http";
        break;
      case "--stdio":
        break;
      case "--port": {
        const port = Number(value("--port"));
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          throw new KunavoInputError("--port must be a whole number from 0 to 65535");
        }
        args.port = port;
        break;
      }
      case "--host":
        args.host = value("--host");
        break;
      default:
        throw new KunavoInputError(`Unknown argument: ${arg}\n\n${HELP}`);
    }
  }
  return args;
}
