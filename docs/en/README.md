# Documentation

[简体中文](../zh-CN/README.md) | **English** | [Project home](../../README.md)

dsh-mnemon gives DeepSeek Harness three kinds of memory: **runtime memory** in every turn, **Project Documents** searched when a question needs them, and **Memory Spaces** for durable evidence on the Provider you choose. A main strategy decides how they take part in each turn; you pick it, and any enhancements, on the Plugins page. Start with the default Layered strategy; you never need to manage plugins to use it.

[![The Memory composition board on the dsh-mnemon plugin page](../assets/webui/en/plugin-composition.jpg)](./guides/ui-guide.md#on-the-plugins-page)

## Use the system

| Task | Guide |
|---|---|
| Install from scratch on the web, the desktop app or the command line, through to the first memory | [Install and start](./guides/installation.md) |
| Store and use the first memories | [Getting started](./guides/getting-started.md) |
| Find your way around the conversation, the Memory System and the Plugins page | [UI guide](./guides/ui-guide.md) |
| Understand what each component and strategy does | [Capability map](./guides/capabilities.md) |
| Choose and connect a long-term backend | [Providers](./guides/memory-providers.md) |
| Manage skills, let them improve from conversations, test them and install more | [Skills](./guides/skills.md) |
| Back up, move storage or troubleshoot | [Operations](./guides/operations.md) |
| Upgrade an existing installation | [Compatibility and upgrades](./reference/compatibility.md) |

## Look up a contract

| Question | Reference |
|---|---|
| Which settings exist, where are they edited and saved? | [Configuration](./reference/configuration.md) |
| What is stored where, shared or archived? | [Storage model](./reference/storage-model.md) |
| When do reads, writes and maintenance run? | [Workflows](./reference/workflows.md) |
| Which tools, commands, RPC channels and UI regions are exposed? | [Interfaces](./reference/interfaces.md) |

## Build an extension

| Task | Developer guide |
|---|---|
| Understand Source, Strategy, View, ownership and the UI regions | [Architecture](./development/architecture.md) |
| Create a Source, Strategy, enhancement or Provider | [Plugin development](./development/extensions.md) |
| Adapt a skin to Mnemon backgrounds and transparency | [Skin development](./development/skin-integration.md) |
| Build, test and capture a real WebUI | [Development and verification](./development/README.md) |
| Version and release independent packages | [Release process](./development/releasing.md) |
| Contribute: the rules and verification scripts | [CONTRIBUTING](../../CONTRIBUTING.md) · [Scripts](../../scripts/README.md) |

## What is new

- The 3D Memory Spaces graph adds an optional star map. Mnemon keeps keyboard focus in the active dialog, avoids accidental form actions while composing text and ignores stale responses when you switch workspaces or sync connections. [v1.0.14](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.14)
- Mnemon now supports DSH 0.4.1-alpha.2. Delegated memory tasks and idle review find providers on both Cordis registries. Auto can review tool calls after memory corrections and deletions. [v1.0.13](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.13)
- Mnemon now handles the new Cordis service registration and cleanup rules. Memory Spaces waits for all providers to start and cleans up partial registrations after a failure so you can retry. Supported DSH versions and defaults are unchanged. [v1.0.12](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.12)
- Mnemon now loads on DSH 0.4.1-alpha.1. After an interrupted write, Mnemon can recover a zero-filled or truncated memory file when it can verify the data. The damaged file is kept. [v1.0.11](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.11)
- Install Mnemon on DSH 0.4.0-rc.2. Delegated memory writes can find authorized tools across OPS steps. Runtime memory settings now offer shorter instructions while keeping all tools available. [v1.0.10](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.10)
- Silent idle reviews archive temporary sessions after a thread digest arrives. Windows embedding checks show the original timeout. If you activate your first Memory Space mid-turn, you can retry the search on the next turn in the same conversation. [v1.0.9](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.9)
- Adds DSH 0.4.0-rc.1 support, puts pinned runtime memories first and reduces duplicate ByteRover checks on Windows. Compatible hosts can remove new temporary sessions after successful automatic reviews. Cleanup is off by default. [v1.0.8](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.8)
- After each machine syncs once on this version, deleting a native Memory Space from the Memory page also removes unchanged copies on the next sync. Copies with edits or local backups are kept. [v1.0.7](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.7)
- In OPS PTC sessions, delegated writers can find the tools they need to save a memory to a specific Memory Space. ByteRover now reports connection failures even when its CLI exits successfully. [v1.0.6](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.6)
- Skill reviews recognize valid results in a read-only subagent’s final reply. Reviews also see skills loaded through `tools.skill` in PTC mode and can use their `SKILL.md` files. [v1.0.5](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.5)
- The Memory page works again on DSH 0.4.0-alpha.1 when the workspace path comes from its default environment. Git sync propagates forgotten memories without blocking new ones. Pack merges preserve confirmed CLI writes, even during rollback. [v1.0.4](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.4)
- Mnemon installs and loads on DSH 0.4.0-alpha.1. PTC memory tools, delegated writes and automatic reviews respect session permissions. Subagents can retry malformed results. Earlier supported hosts still work without data migration. [v1.0.3](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.3)
- The experimental Mneko page and local bridge default to off on all platforms. Enable Mneko in settings to use authorized sessions from 80+ agents as memory across connected windows. Existing explicit choices are preserved. [v1.0.2](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.2)
- The Memory page loads again on DSH 0.3.0-rc.4 with an older protocol package. Automatic Memory Space content search is available in Runtime Memory settings and defaults to off. Choosing a single eligible provider no longer opens a blank task session. [v1.0.1](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.1)
- Mneko joins the Memory System as a built-in Source. The desktop bridge starts by default, falls back to off if it cannot start, and installs or updates the Mneko desktop app on macOS, Windows and Linux. Official Sources and Strategies accept dsh-mnemon 1.x. [v1.0.0](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.0)
- Mnemon Native now searches different memory spaces in parallel. Generated skill drafts handle punctuation in YAML metadata, and delegated tasks can return valid JSON objects encoded as strings. [v0.5.73](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.73)
- On Windows, Mnemon Native and ByteRover now prefer installed CLI launchers over NVM v2 proxies. Discovery also supports pnpm global directories and Yarn Classic wrappers. [v0.5.72](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.72)
- Changing reasoning effort on the same model now keeps an unchanged Runtime Memory snapshot in place, preserving the memory portion of the prompt prefix. [v0.5.71](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.71)
- Idle reviews now stop after repeated tool rejections and have configurable step and time limits. The settings page makes fewer requests. Backup tools can discover four global Mnemon directories. [v0.5.70](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.70)
- Runtime memory now starts in Concise mode unless you have saved a capture rule. Turn memory includes calls made through PTC. Skills Market previews show file totals and warn when a skill exceeds installation limits. [v0.5.69](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.69)
- Large skill bundles can now back up just the files a draft changes. Layered memory can query additional read-only Sources when enabled. Document searches preserve the prompt prefix when only access times change. [v0.5.68](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.68)
- Conversations in excluded workspaces can resume while sources load. Adding searchable documents can preserve the prompt prefix. Windows CLI discovery now checks custom pnpm and npm directories. [v0.5.67](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.67)
- DSH 0.3.0-alpha.1 joins the supported 0.2.x hosts. You can rename and merge local skills, choose a custom skill directory, and limit idle reviews across sessions. [v0.5.66](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.66)
- A turn can continue without memory if its memory host shuts down. PTC idle reviews can recover from a direct tool call and record their result after the enclosing `run_code` call succeeds. [v0.5.65](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.65)
- The DSH Mnemon settings page groups options under Composition, Storage and General. Unapplied edits survive tab switches. Long document titles leave Edit and Delete together, and startup cleanup reads less session data. [v0.5.64](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.64)
- Auto saves show elapsed time and keep the result when you close and reopen the dialog. Overdue Git backups resume after DSH starts, including for local repositories that use no credentials. [v0.5.63](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.63)
- `/mnemon` follows the profile language, and new skill suggestions use the selected language. When the Mnemon Native CLI crashes, Memory Spaces reports which executable ran and shows the exit reason. [v0.5.62](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.62)
- DSH 0.2.3-alpha.3 PTC sessions use the memory tools their session allows. Read-only sessions skip write reviews. Mnemon explains when DSH forbids a required confirmation, and other memory Sources keep working when a Documents workspace disappears. [v0.5.61](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.61)
- Skill drafts with attachments get clearer recovery instructions when the model submits malformed JSON. The same subagent can resubmit its result once. [v0.5.60](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.60)
- Workspaces with trailing spaces retain their paths, interrupted background sessions are archived after a restart, and processed skill suggestions can be deleted from the Evolution tab. [v0.5.59](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.59)
- [v0.5.58](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.58) · Automatic Git backups use the last sync time after a restart. The settings page retries transient read failures and shows the reason if it still cannot load.
- [v0.5.57](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.57) · Reduces the Starter browser bundle while keeping all eight settings languages and the standalone Memory Spaces workbench translations.
- [v0.5.56](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.56) · Uses DSH tooltips across the Mnemon Web UI and gives Runtime memory calls actionable missing-field errors.
- [v0.5.55](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.55) · Shrinks browser bundles, lets idle review wait up to 24 hours, and keeps frozen session snapshots stable across routine changes to Project Documents and Memory Spaces.
- [v0.5.51](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.51): independent global sharing for Project Documents and Memory Spaces, optional BM25 index recall, and idle-review stability fixes.
- [v0.5.50](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.50): reorganized settings hierarchy, improved narrow-window layouts and Memory Spaces graph rendering, and fewer repeated reads in Skills.
- [v0.5.49](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.49): on-demand memory recall, silent managed idle reviews on DSH 0.2.2-rc.5, and watermark retry recovery.
- [v0.5.48](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.48): optional strategy activation and Cordis root compatibility fixes, quieter background tasks, and optional 3D memory overview.

[Changelog](../../CHANGELOG.md) · [Release history](./releases/README.md) · [Roadmap](./roadmap.md)

Guides describe the current release. Product media lives under [docs/assets](../assets/README.md) ([WebUI](../assets/webui/README.md), [Skills](../assets/skills/README.md), [Installation](../assets/install/README.md)). Internal Host RPCs are not an external plugin SDK.
