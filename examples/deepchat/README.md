# Compare two model prices before connecting DeepChat

[简体中文](README.zh-CN.md)

I operate Kunavo and used Codex to check this example. It uses a separate [price-only server](https://github.com/cooldk/kunavo-prices-mcp/tree/dc1e10307949e276fc8717fd13ab566ed838f4ff) that reads public rates. It has no account access or generation tools. Your DeepChat conversation model may still charge for a prompt. If you just want to estimate costs, [use this browser example](https://cooldk.github.io/kunavo-examples/first-chat/?app=deepchat) without starting a chat.

## One entry, no API key

1. Review the pinned source and [the JSON](prices.json) before running local software. Use a current Node.js 22 or 24 installation with npx. The first run downloads the package from GitHub. It needs network access to fetch [public rates](https://kunavo.com/pricing.json).
2. In DeepChat 1.2.1, open the MCP server form. Paste the file into the JSON configuration input **as a separate entry**. Review the command and three arguments. Leave credentials empty. No Kunavo key is needed. Do not replace your existing servers.
3. Check the tool list. It should contain only `list_prices` and `compare_prices`. If image or video generation appears, check the server name before proceeding. The full `kunavo-mcp` package in this repository serves a different purpose.

## What to compare

Call `compare_prices` with the following arguments, or ask a model that supports tools to compare these two exact IDs. If you use chat, review the proposed tool call before approving it.

```json
{"ids":["claude-haiku-4-5","claude-sonnet-4-6"]}
```

In the 31 December 2026 UTC check, the two input/output rates in USD per million tokens were $0.70/$3.50 and $2.10/$10.50. With 1,000 uncached input tokens and 250 output tokens, that is $0.001575 and $0.004725 for one request. Actual costs can include history, reasoning, caching and other requests. Check the returned rates and any missing IDs before budgeting.

`list_prices` with `{"category":"text"}` returned eight results on the first page out of 22 text models. A short first page does not mean that other IDs have been removed. The public list does not establish access for your account.

For a paid chat connection, use the built-in **Kunavo** provider separately from MCP. Review [prepaid billing](https://kunavo.com/docs/billing?utm_source=github.com&utm_medium=referral&utm_campaign=dc_price_mcp_1839&utm_content=en) before entering a dedicated, limited key in the client.

## Scope

The [tagged DeepChat client](https://github.com/ThinkInAIXYZ/deepchat/blob/v1.2.1/src/main/mcp/mcpClient.ts) ran its real stdio transport with a controlled Node 24 environment and mocked Electron, desktop toolchain selection and UI callbacks. The renderer test confirmed the JSON form preserved the name, command, type and all arguments on submit. No desktop install, user session, API key or model completion was involved. A managed desktop may resolve npx differently. If it cannot start, check the runtime path and network policy before changing the JSON.
