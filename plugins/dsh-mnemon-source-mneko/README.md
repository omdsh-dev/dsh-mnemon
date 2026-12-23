# dsh-mnemon-source-mneko

Official management-only Source plugin that adds **Memory System → Mneko** (`记忆系统 → Mneko`) in DeepSeek Harness and coordinates with the companion `dsh-mneko` local bridge.

## Capabilities

- **Desktop bridge (`在 DSH 中使用 Mneko`).** Starting with dsh-mnemon 1.0.2, the Starter enables the Mneko page and the `dsh-mneko` bridge by default only when the DSH host runs on macOS. Both default to off on Windows and Linux. Explicit profile settings take precedence.
- **One-click local runtime onboarding.** When `dsh-mneko` is enabled and no local daemon is running, the page offers one-click startup (`启动本机 Mneko`) when a local binary is present, or one-click verified download and launch (`一键下载并启动本机运行时`) plus a link to standalone desktop releases (`https://github.com/mnemon-dev/mneko-release/releases`).
- **Zero-friction model setup.** When local Mneko needs an LLM key and DeepSeek Harness already has `DEEPSEEK_API_KEY` configured, users can authorize copying that key over loopback in one click.
- **Workspace & device topics.** Browse topics scoped to the active DSH workspace (`Workspace` / `当前工作区`) or across the device (`All` / `全部`), open a View directly in DSH's native Right Sidebar (`dsh-mneko:open`), or append a concise topic reference (`Cite` / `引用`) to the current conversation draft without auto-submitting.
- **Zero View or remote leakage.** This Source contributes no automatic context fragments, routes, action offers, tools, or stored transcripts. Its management endpoint returns only `{ localOnly: true }`; topic titles and runtime actions stay strictly on the loopback `/mneko-rpc` channel.

## Build and verify

From the repository root:

```sh
pnpm build
pnpm --filter dsh-mnemon-source-mneko verify
```
