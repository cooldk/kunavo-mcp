/** Kept equal to package.json's "version" by test/package.test.ts. */
export const VERSION = "0.1.0";

export const SERVER_NAME = "kunavo";

/** Sent on every request to the gateway, so its logs can tell this client apart. */
export const USER_AGENT = `kunavo-mcp/${VERSION}`;
