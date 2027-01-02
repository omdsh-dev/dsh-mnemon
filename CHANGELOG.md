# Changelog

[简体中文](./CHANGELOG.zh-CN.md) | **English** | [Project home](./README.md)

This file summarizes each release. Full release notes and published artifacts are available on [GitHub Releases](https://github.com/omdsh-dev/dsh-mnemon/releases).

## v1.0

- [v1.0.14 · An optional star map and smoother editing](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.14) · The 3D Memory Spaces graph adds an optional star map. Mnemon keeps keyboard focus in the active dialog, avoids accidental form actions while composing text and ignores stale responses when you switch workspaces or sync connections.
- [v1.0.13 · DSH 0.4.1-alpha.2 and Auto tool review](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.13) · Mnemon now supports DSH 0.4.1-alpha.2. Delegated memory tasks and idle review find providers on both Cordis registries. Auto can review tool calls after memory corrections and deletions.
- [v1.0.12 · Cordis 4.0.0-rc.17 compatibility](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.12) · Mnemon now handles the new Cordis service registration and cleanup rules. Memory Spaces waits for all providers to start and cleans up partial registrations after a failure so you can retry. Supported DSH versions and defaults are unchanged.
- [v1.0.11 · DSH 0.4.1-alpha.1 and runtime memory recovery](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.11) · Mnemon now loads on DSH 0.4.1-alpha.1. After an interrupted write, Mnemon can recover a zero-filled or truncated memory file when it can verify the data. The damaged file is kept.
- [v1.0.10 · DSH 0.4.0-rc.2, delegated writes and shorter memory instructions](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.10) · Install Mnemon on DSH 0.4.0-rc.2. Delegated memory writes can find authorized tools across OPS steps. Runtime memory settings now offer shorter instructions while keeping all tools available.
- [v1.0.9 · Idle review sessions and Memory Spaces](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.9) · Silent idle reviews archive temporary sessions after a thread digest arrives. Windows embedding checks show the original timeout. If you activate your first Memory Space mid-turn, you can retry the search on the next turn in the same conversation.
- [v1.0.8 · DSH 0.4.0-rc.1 and optional review cleanup](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.8) · Adds DSH 0.4.0-rc.1 support, puts pinned runtime memories first and reduces duplicate ByteRover checks on Windows. Compatible hosts can remove new temporary sessions after successful automatic reviews. Cleanup is off by default.
- [v1.0.7 · Memory Space deletions in Git sync](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.7) · After each machine syncs once on this version, deleting a native Memory Space from the Memory page also removes unchanged copies on the next sync. Copies with edits or local backups are kept.
- [v1.0.6 · Delegated memory writes and ByteRover status](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.6) · In OPS PTC sessions, delegated writers can find the tools they need to save a memory to a specific Memory Space. ByteRover now reports connection failures even when its CLI exits successfully.
- [v1.0.5 · Skill reviews and PTC skill tracking](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.5) · Skill reviews recognize valid results in a read-only subagent’s final reply. Reviews also see skills loaded through `tools.skill` in PTC mode and can use their `SKILL.md` files.
- [v1.0.4 · Workspace paths and safer memory sync](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.4) · The Memory page works again on DSH 0.4.0-alpha.1 when the workspace path comes from its default environment. Git sync propagates forgotten memories without blocking new ones. Pack merges preserve confirmed CLI writes, even during rollback.
- [v1.0.3 · DSH 0.4.0-alpha.1 support](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.3) · Mnemon installs and loads on DSH 0.4.0-alpha.1. PTC memory tools, delegated writes and automatic reviews respect session permissions. Subagents can retry malformed results. Earlier supported hosts still work without data migration.
- [v1.0.2 · Mneko is now opt-in](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.2) · The experimental Mneko page and local bridge default to off on all platforms. Enable Mneko in settings to use authorized sessions from 80+ agents as memory across connected windows. Existing explicit choices are preserved.
- [v1.0.1 · Memory page recovery after a DSH upgrade](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.1) · The Memory page loads again on DSH 0.3.0-rc.4 with an older protocol package. Automatic Memory Space content search is available in Runtime Memory settings and defaults to off. Choosing a single eligible provider no longer opens a blank task session.
- [v1.0.0 · Mneko in the Memory System](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v1.0.0) · Mneko joins the Memory System as a built-in Source. The desktop bridge starts by default, falls back to off if it cannot start, and installs or updates the Mneko desktop app on macOS, Windows and Linux. Official Sources and Strategies accept dsh-mnemon 1.x.

## v0.5

- [v0.5.73 · Faster recall across memory spaces](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.73) · Mnemon Native now searches different memory spaces in parallel. Generated skill drafts handle punctuation in YAML metadata, and delegated tasks can return valid JSON objects encoded as strings.
- [v0.5.72 · Windows CLI discovery with NVM](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.72) · On Windows, Mnemon Native and ByteRover now prefer installed CLI launchers over NVM v2 proxies. Discovery also supports pnpm global directories and Yarn Classic wrappers.
- [v0.5.71 · Stable memory snapshots when switching reasoning effort](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.71) · Changing reasoning effort on the same model now keeps an unchanged Runtime Memory snapshot in place, preserving the memory portion of the prompt prefix.
- [v0.5.70 · Idle review limits, settings and backup discovery](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.70) · Idle reviews now stop after repeated tool rejections and have configurable step and time limits. The settings page makes fewer requests. Backup tools can discover four global Mnemon directories.
- [v0.5.69 · Capture rules, PTC activity and skill previews](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.69) · Runtime memory now starts in Concise mode unless you have saved a capture rule. Turn memory includes calls made through PTC. Skills Market previews show file totals and warn when a skill exceeds installation limits.
- [v0.5.68 · Skill backups, read-only Sources and document search](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.68) · Large skill bundles can now back up just the files a draft changes. Layered memory can query additional read-only Sources when enabled. Document searches preserve the prompt prefix when only access times change.
- [v0.5.67 · Session recovery and document search](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.67) · Conversations in excluded workspaces can resume while sources load. Adding searchable documents can preserve the prompt prefix. Windows CLI discovery now checks custom pnpm and npm directories.
- [v0.5.66 · DSH 0.3 preview, skill management and review limits](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.66) · DSH 0.3.0-alpha.1 joins the supported 0.2.x hosts. You can rename and merge local skills, choose a custom skill directory, and limit idle reviews across sessions.
- [v0.5.65 · Turn continuity and PTC idle reviews](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.65) · A turn can continue without memory if its memory host shuts down. PTC idle reviews can recover from a direct tool call and record their result after the enclosing `run_code` call succeeds.
- [v0.5.64 · Settings tabs, document actions and startup cleanup](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.64) · The DSH Mnemon settings page groups options under Composition, Storage and General. Unapplied edits survive tab switches. Long document titles leave Edit and Delete together, and startup cleanup reads less session data.
- [v0.5.63 · Save progress and Git backups after restart](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.63) · Auto saves show elapsed time and keep the result when you close and reopen the dialog. Overdue Git backups resume after DSH starts, including for local repositories that use no credentials.
- [v0.5.62 · Command and skill language, Native CLI diagnostics](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.62) · `/mnemon` follows the profile language, and new skill suggestions use the selected language. When the Mnemon Native CLI crashes, Memory Spaces reports which executable ran and shows the exit reason.
- [v0.5.61 · PTC memory tools, write confirmation and unavailable workspaces](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.61) · DSH 0.2.3-alpha.3 PTC sessions use the memory tools their session allows. Read-only sessions skip write reviews. Mnemon explains when DSH forbids a required confirmation, and other memory Sources keep working when a Documents workspace disappears.
- [v0.5.60 · Skill drafts with attachments](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.60) · When a model adds an extra closing brace after an attachment list, the subagent gets one targeted retry. Draft errors show the parsing failure and omit the raw tool arguments.
- [v0.5.59 · Workspace paths, background sessions and skill suggestions](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.59) · Workspaces with trailing spaces keep their own documents and skills. DSH archives abandoned Mnemon tasks after a restart. You can delete processed skill suggestions and keep the adopted skill and its history.
- [v0.5.58 · Automatic backups after a restart and settings recovery](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.58)
- [v0.5.57 · Smaller Starter browser bundle](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.57)
- [v0.5.56 · Consistent Web UI tooltips and clearer Runtime errors](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.56)
- [v0.5.55 · Smaller UI bundles and configurable idle reviews](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.55)
- [v0.5.54 · Optional memory snapshot freezing and reliable idle reviews](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.54)
- [v0.5.53 · Multi-language UI and safer upgrades](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.53)
- [v0.5.52 · Maintenance and stable README links](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.52)
- [v0.5.51 · Shared storage and optional index recall](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.51)
- [v0.5.50 · Clearer Settings and Memory Workbench](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.50)
- [v0.5.49 · On-demand Memory and Reliable Idle Review](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.49)
- [v0.5.48: Reliable Activation and Quieter Memory Tasks](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.48)
- [v0.5.47: Clearer Settings and Optional Memory Controls](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.47)
- [v0.5.46: Reliable Memory Tasks and Workspace Controls](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.46)
- [v0.5.45: Reliable Idle Review and Clearer Skill Management](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.45)
- [v0.5.44: Safer Skill Automation and Clearer Memory Controls](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.44)
- [v0.5.43: Reliable Skill Automation and Pinned Runtime Memories](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.43)
- [v0.5.42: Bounded Runtime Snapshots and Reliable Memory Management](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.42)
- [v0.5.41: DSH Task Compatibility and Reliable Skill Drafts](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.41)
- [v0.5.40: Same-turn Document Editing and Published RC1 Support](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.40)
- [v0.5.39: Reliable Memory Turns and Current DSH Support](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.39)
- [v0.5.38: Quieter Conversation Switching and Reliable Idle Review](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.38)
- [v0.5.37: Skill Models, Runtime Limits and Reliable Status](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.37)
- [v0.5.36: Skill Review Fixes and Settings Controls](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.36)
- [v0.5.35: Safer Memory Updates and Skill Evals](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.35)
- [v0.5.34: Skills That Improve With Use](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.34)
- [v0.5.33: Git Sync Finds Its Token, and Memory Tasks Leave No Empty Conversations](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.33)
- [v0.5.32: A Clearer Save Receipt and Memory Spaces' Own Settings](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.32)
- [v0.5.31: DSH 0.2.1-rc.1 Support and Task Agent Model Choice](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.31)
- [v0.5.30: Write Targets, Vector Coverage and Sync Fixes](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.30)
- [v0.5.29: Git Sync, Provider and Pack Fixes](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.29)
- [v0.5.28: Git Sync Usability and Reliability](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.28)
- [v0.5.27: DSH 0.2.1-alpha.2 Support and Memory Sources Beside dshmarket](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.27)
- [v0.5.26: Git Sync Across Machines and Memory Subagents on DSH 0.2.1](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.26)
- [v0.5.25: Memory Without a Memory Space and a Choice of Where to Save](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.25)
- [v0.5.24: Complete Entity Counts and Related Memories on Demand](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.24)
- [v0.5.23: Faster Memory Compaction, Queries and Multi-Space Recall](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.23)
- [v0.5.22: In-App Updates, Conversation Tabs and Ollama Subagents](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.22)
- [v0.5.21: Large Native Spaces and Leaner Hot Memory](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.21)
- [v0.5.20: No Separate Starter Switch](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.20)
- [v0.5.19: DSH 0.2, Desktop Memory and a Guided First Install](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.19)
- [v0.5.18: Immediate Activation and Quiet Desktop CLI](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.18)
- [v0.5.17: Composable Strategies and Component Settings](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.17)
- [v0.5.16: Chinese Metadata, Native Sidebar and Source Scrolling](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.16)
- [v0.5.15: USER Tool Writes, Runtime Metadata and Skin Hooks](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.15)
- [v0.5.14: Desktop Loading, OpenViking User Keys and Agent Teams Review](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.14)
- [v0.5.13: Workspace, Builtin and DSH 0.1.7 Compatibility](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.13)
- [v0.5.12: DSH RC and Alpha Compatibility](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.12)
- [v0.5.11: Quiet Windows Git Branch Detection](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.11)
- [v0.5.10: Exact Memory Writes and Bounded Automatic Review](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.10)
- [v0.5.9: Runtime Archive Destinations and Legacy Session Recovery](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.9)
- [v0.5.8: Runtime Archive Safety and Review Reliability](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.8)
- [v0.5.7: DSH 0.1.5 Compatibility and Document Archival](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.7)
- [v0.5.6: Built-in Workspace Storage and Memory Reliability](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.6)
- [v0.5.5: Remote RPC Routing and Light Media](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.5)
- [v0.5.4: Memory Space Terminology](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.4)
- [v0.5.3: Actionable Version Maintenance](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.3)
- [v0.5.2: Atomic Starter Disable and Independent Releases](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.2)
- [v0.5.1: Desktop and Turn Reliability](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.1)
- [v0.5.0: Composable Memory Plugins](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.0)
- [v0.5.0-rc.1: Composable Memory Plugins](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.0-rc.1)
## v0.4

- [v0.4.7: DSH 0.1.2-rc.1 compatibility](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.7)
- [v0.4.6: DSH Session event API compatibility](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.6)
- [v0.4.5: Better Sidebar compatibility](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.5)
- [v0.4.4: DSH session projection compatibility](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.4)
- [v0.4.3: Aligned collapsed sidebar icon](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.3)
- [v0.4.2: Shared Builtin placement and canonical settings](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.2)
- [v0.4.1: Reliable settings subscriptions and timezone-safe Packs](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.1)
- [v0.4.0: Sidebar-only Memory System](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.4.0)
## v0.3

- [v0.3.6: Reliable Async Recall and Web Workflows](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.6)
- [v0.3.5: Dual DSH Host Compatibility](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.5)
- [v0.3.4: Scoped Runtime Memory and Capacity Controls](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.4)
- [v0.3.3: Correct Checkpoint Subagent Usage](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.3)
- [v0.3.2: Deterministic Runtime and Managed Embeddings](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.2)
- [v0.3.1: Entity Explorer and Sidebar Polish](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.1)
- [v0.3.0: Composable Memory Kernel](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.3.0)
## v0.2

- [v0.2.16: Atomic Runtime Memory Capacity Maintenance](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.16)
- [v0.2.15: DSH rc.2 Compatibility and Resilient Task Agents](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.15)
- [v0.2.14: Readable Sidebar Surfaces](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.14)
- [v0.2.13: DSH rc.8 Compatibility](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.13)
- [v0.2.12: Top-Layer Mobile Sheets](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.12)
- [v0.2.11: Responsive and Reliable Dialogs](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.11)
- [v0.2.10: Reliable Updates and Subagent Handoffs](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.10)
- [v0.2.9: Literal Runtime Memory](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.9)
- [v0.2.8: Bounded Recall Quality](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.8)
- [v0.2.7: Isolated Subagent Results](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.7)
- [v0.2.6: Remote-Safe UI Reliability](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.6)
- [v0.2.5: Cache-Stable Runtime Memory](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.5)
- [v0.2.4: Trusted Remote Settings](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.4)
- [v0.2.2: Remote Memory Space Activation](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.2)
- [v0.2.1: Literal Braces in Runtime Memory](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.1)
- [v0.2.0: A Pluggable Three-tier Memory System](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.2.0)
