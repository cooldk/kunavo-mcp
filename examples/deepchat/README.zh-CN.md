# 在 DeepChat 里比较两个型号的价格

[English](README.md)

我是 Kunavo 运营者，使用 Codex 复测了这套配置。这里连接的是独立的[只读价格工具](https://github.com/cooldk/kunavo-prices-mcp/tree/dc1e10307949e276fc8717fd13ab566ed838f4ff)。它不需要 Kunavo 密钥，只读取公开价格。让聊天模型调用工具时，聊天本身可能收费。只想先算费用，可以直接打开[浏览器试算](https://cooldk.github.io/kunavo-examples/first-chat/?app=deepchat&lang=zh)。

## 配置

1. 先检查固定版本源码和 [JSON 配置](prices.json)。本地需要能运行 npx 的 Node.js 22 或 24。首次运行会从 GitHub 下载程序，查询时会访问[公开价格表](https://kunavo.com/pricing.json)。
2. 在 DeepChat 1.2.1 添加 MCP 服务，使用 JSON 配置输入框，单独导入这一项。检查命令和三个参数，密钥留空。保留原有其他服务。
3. 工具列表应只有 `list_prices` 和 `compare_prices`。如果还出现图片或视频生成，请检查是否选到了本仓库的完整服务。完整服务有可收费的能力。

## 对照一次请求

调用 `compare_prices`，参数为 `{"ids":["claude-haiku-4-5","claude-sonnet-4-6"]}`。也可以让支持工具的模型比较这两个 ID，确认调用参数后再批准。

2026 年 12 月 31 日 UTC 测试时，两个型号每百万输入及输出 token 的价格分别为 0.70 / 3.50 美元和 2.10 / 10.50 美元。假设未命中缓存，一次请求输入 1,000、输出 250 token，预计分别为 0.001575 和 0.004725 美元。实际对话还可能包含历史、推理、缓存或额外请求，请以当前查询结果为准。

给 `list_prices` 传 `{"category":"text"}` 时，第一页只显示 8 项，返回的总数是 22。某个 ID 没出现在第一页时，先用精确 ID 比较。公开价格表不能证明账户有调用权限。

如需付费聊天，另行配置 DeepChat 的内置 Kunavo 服务商。先核对[预付计费规则](https://kunavo.com/zh/docs/billing?utm_source=github.com&utm_medium=referral&utm_campaign=dc_price_mcp_1839&utm_content=zh)，只在可信客户端里填写单独的限额密钥。

测试覆盖正式标签的配置表单、实际 stdio 传输和公开价格查询。Electron、桌面工具链选择与界面回调采用模拟环境，未安装应用、读取用户会话或调用聊天模型。
