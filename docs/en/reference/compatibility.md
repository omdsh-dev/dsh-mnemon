# Compatibility and upgrades

[简体中文](../../zh-CN/reference/compatibility.md) | **English** | [Documentation](../README.md)

The Starter pins a tested combination of official plugins. The table records verification scope, not a promise that every upstream release or account configuration works.

| Component | Baseline | What is verified |
|---|---|---|
| DSH 0.4.x preview CI hosts | `0.4.0-alpha.1`, `0.4.0-rc.1`, `0.4.0-rc.2`, `0.4.1-alpha.1`, `0.4.1-alpha.2` | Installed-host tests, packed installation, Headless and Web sessions (standard and PTC) on Node 24. |
| DSH 0.3.0 RC5 | `0.3.0-rc.5` | Installed-host tests on Node 24. |
| DSH 0.3.0 preview CI hosts | `0.3.0-alpha.1`, `0.3.0-rc.4` | Installed-Host suite, packed Starter activation, Headless, Web (standard and PTC), and live WebUI verified on Node 24. DSH 0.3.0 requires Node `^24.22.3 \|\| >=26.13.1`. |
| DSH 0.2.2 CI hosts | `0.2.2-rc.1`, `0.2.2-rc.2`, `0.2.2-rc.5` | Installed-Host suites run on Node 24.22.2. DSH 0.2.2 requires Node >=24.9.0. |
| DSH 0.2.2 release checks | `0.2.2-rc.3`, `0.2.2-rc.4` | v0.5.48 verified Web installation, upgrade and data retention on both versions and ran the installed-Host suite on rc.4. |
| Inspected DSH source snapshot | `fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159` | Separate Node 24 verification against the unmodified source build, including live-model WebUI tasks. This identifies one master commit, not every source build or alpha. |
| DSH development baseline | `0.2.1-rc.5` | Pinned development dependencies and an installed-Host CI target on Node 22.19. |
| DSH earlier supported hosts | `0.2.0-rc.2`, `0.2.1-rc.3` | CI runs every root test against these installed packages. See [DSH 0.2.0 and 0.2.1](#dsh-020-and-021) for version differences; the supported range still admits 0.2.1-rc.1 and rc.2. |
| Node.js | `22.19` and `24` | Source CI and packed-artifact CI respectively; development requires `^22.19.0 \|\| >=24.11.0` |
| Node.js 20 | Public package imports only | Does not establish that the DSH Host runs on Node 20 |
| Mnemon Native CLI | `0.2.9` (`0.2.15+` recommended on Windows; embedding model checks require `0.2.13+`) | Opt-in tests against a real CLI and disposable data; install the CLI separately. Older versions retain their other commands, but Test status asks for an upgrade because their availability fields only establish provider reachability; older Windows `0.2.9` native binaries can crash on startup with `0xC0000005` (`3221225477`), so upgrade with `npm install -g @mnemon-dev/mnemon@latest` or `pnpm add -g @mnemon-dev/mnemon@latest` |
| Third-party Providers | Adapter contracts and fixtures | Does not establish live cloud-account conformance or upstream availability |

For the 0.2.2 line, use an officially published release candidate listed above. Older 0.2.x alpha builds remain unsupported. Check the table for the scope of testing before installing a preview build.

DSH 0.2.1-rc.3 and later targets fetch the official API-key model directory over the network. The task Agent model selector allows that Provider up to six seconds, covering DSH's default five-second request budget; other Providers retain their three-second bound. This changes directory loading only, not model selection, inference timeouts or saved configuration.

The manifest admits `>=0.2.0-rc.2 <0.2.1-0 || >=0.2.1-rc.1 <0.3.0-0 || >=0.3.0-alpha.1 <0.4.0-0 || 0.4.0-alpha.1 || 0.4.0-rc.1 || 0.4.0-rc.2 || 0.4.1-alpha.1 || 0.4.1-alpha.2`. DSH 0.2.1 and later read that range from the Starter's `engines.dsh` alone; DSH 0.2.0 reads the `0.2.x` range (`>=0.2.0-rc.2 <0.2.1-0 || >=0.2.1-rc.1 <0.3.0-0`) from the Starter's optional DSH peers (`dsh-app-boot` and `dsh-typert-protocol`), keeping standalone `0.2.x` plugin builds free of `0.3.0` Cordis 4.2 peers under npm 10. Before DSH installs a plugin, and each time a profile starts, it checks the range against its own version, prereleases included, and refuses a release that excludes it or turns it off. `tests/dsh-host-compatibility.spec.ts` runs DSH's own check over all 19 package manifests, for the supported releases and for those no longer supported, and verifies React 18/19 peer ranges on every client plugin package. The five Strategy packages require `dsh-mnemon ^0.5.17`, whose extension SDK they use; the Documents Source requires `^0.5.40` for execution-local creation tracking, Memory Spaces and Runtime require `^0.5.19`, and Skills requires `^0.5.37`. The Providers depend on the Memory Spaces Source instead. From dsh-mnemon 1.0.0 every one of these ranges also admits `^1.0.0`, as does the Mneko Source (`^0.5.70 || ^1.0.0`).

Published DSH 0.2.2-rc.1 places tool execution into separate native/PTC executor plugins and changes `tools.execute()` to a batch API. Mnemon detects the published `setExecutor()` capability, submits one correlated call, and accepts only its matching final outcome. The Host still owns guards, pre/post policy and PTC dispatch. Automatic admission also needs the in-turn audit fix from [#541](https://github.com/omdsh-dev/dsh-mnemon/issues/541); the missing-View case in [#542](https://github.com/omdsh-dev/dsh-mnemon/issues/542) is a separate fix. This compatibility change uses published npm packages and isolated synthetic profiles; it does not change DSH source, storage formats, or the supported version range.

Source tool activation uses the published DSH `tools.register()` disposer and scoped `tools.get()` contracts on supported 0.2.0/0.2.1 Hosts. Child allowlists omit unregistered optional tools before DSH applies `restrict()`. Initial Loader-managed startup publishes named families in historical registry order after `Loader.await()`; later reactivation appends them without restarting surviving tools. DSH independently sorts wire schemas by default. Source configuration transactions retain the prior inventory until their final committed state. Storage formats, Provider contracts and existing View authority checks are unchanged.

<a id="host-behavior-on-a-first-install"></a>

Git sync keeps its existing settings and payload formats. The saved default author pair now follows the mirror's Git identity before using the placeholder; other custom pairs retain precedence. Retrying an author-rejected sync rebuilds only the unpublished mirror commit from current memory and preserves published history. On rollback to 0.5.38 or earlier, select **This computer's Git** (blank author fields) or **Custom** to retain the real identity; those releases interpret the default pair literally. See [Git repository sync](../guides/operations.md#git-repository-sync).

Installing for the first time? How DSH chooses the registry, and why its result card shows the package's English description, is in [Install and start](../guides/installation.md#3-install-and-enable-dsh-mnemon); why a release younger than 24 hours can install an earlier one is under [Common problems](../guides/installation.md#common-problems).

<a id="older-dsh-releases"></a>

**Older DSH releases.** Keep the dsh-mnemon release that supports your DSH until you upgrade the host:

| DSH | dsh-mnemon |
|---|---|
| `0.1.7-rc.2`, `0.2.0-rc.1`, `0.2.1-alpha.2` | `0.5.30` |
| `0.2.1-alpha.3` and later alphas | None works in full: memory subagents and **Check versions → Update** fail in 0.5.30. Upgrade DSH to `0.2.1-rc.2` or later |
| `0.1.5-rc.1` to `0.1.7-alpha.1` | `0.5.16` |

What those hosts needed is kept under [Older DSH hosts](#older-dsh-hosts). How each release was verified, and the earlier Headless and WebUI records that remain historical evidence, are under [Verification and evidence](#verification-and-evidence).

### DSH 0.4.1-alpha.1 and 0.4.1-alpha.2

Update Mnemon to a Starter that lists the exact DSH preview in `engines.dsh` before updating DSH. If DSH has already disabled the Starter, update and re-enable it on the Plugins page, then restart DSH. Keep your existing data and settings.

Headless defaults to PTC on both previews. Mnemon follows the active tool mode and permissions. When a session ends during idle review, Mnemon treats Cordis fiber disposal as cancellation and retains receipts for completed writes.

When Auto reviews the session transcript, Mnemon replaces retired snapshots with a short marker that contains no memory data and stays hidden in Chat. The next turn after upgrading replaces old empty markers still in the active context and preserves the original log. If a previously compacted record still triggers `MISSING_TRANSCRIPT_EVENT`, start a new conversation with Auto enabled and retry the action.

### DSH 0.4.0 release candidates and 0.4.0-alpha.1

Update Mnemon before switching DSH to RC1 or RC2. For RC2, install a Starter whose `engines.dsh` includes `0.4.0-rc.2`. If you already upgraded DSH and it disabled Mnemon, update the Starter on the Plugins page, enable it and restart DSH. Runtime Memory, Documents and Memory Spaces use the same data directories. No migration is needed.

PTC memory access, delegation and automatic reviews follow the current session’s tool permissions. Mnemon validates results submitted through `mnemon_subagent_result`. The new host reports request failures through `agent/request-finish` and earlier hosts use `agent/request-error`. Completed and cancelled requests do not trigger retries.

### DSH 0.3.0-rc.4

If the Memory page stays at “Mnemon is not ready” after a Host upgrade while the Agent can still use memory tools, update the Starter and restart the Host. An existing profile may still load an older Typert protocol package. Mnemon supplies both Cordis root access conventions when registering its remote service, keeping the page endpoints, remote reads and existing write permissions intact. You can keep your installed dependencies and memory store.

### Published DSH 0.3.0-alpha.1

DSH `0.3.0-alpha.1` upgrades the Web and Desktop client shells to React 19, replaces `SubagentProvider.prepareContinuable()` with `readonly continuable = true`, reports malformed tool call JSON under `INVALID_TOOL_ARGUMENTS` alongside a generic subagent failure wrapper, delivers initial subagent prompts as `agent-message` relays, moves tool execution onto `setRoot()` tool registries with `ToolCallParent` objects, and switches `Tooltip` hover triggers to pointer events.

Mnemon adapts to every one of these changes while preserving full backward compatibility with DSH `0.2.2-rc.5` and earlier supported `0.2.x` hosts:

- **Installation gate and React 18/19 client plugins.** `engines.dsh` admits `>=0.3.0-alpha.1 <0.4.0-0` alongside the `0.2.x` range while the legacy DSH 0.2.0 optional peers retain the `0.2.x` range for npm 10 standalone plugin resolution, and every client plugin package declares `react` (and `react-dom` where applicable) peer compatibility for `^18.2.0 || ^19.0.0`. `MnemonTooltip` reads React 19 `props.ref` without triggering the deprecated `element.ref` getter, forwards React 18 refs, and gates clipping checks on both pointer and mouse enter events.
- **Memory subagents and failure diagnostics.** Local continuable subagent composition accepts both `provider.continuable === true` (0.3.0) and `prepareContinuable` (0.2.x). Malformed `mnemon_subagent_result` JSON retry and skill-draft diagnostics recognize both `INVALID_TOOL_ARGUMENTS` and `MALFORMED_RESPONSE`, extracting the sanitized `turn/end` error detail over DSH 0.3.0's generic `Subagent failure (code: ...)` wrapper while preserving HTTP status codes when no message is recorded.
- **Orphaned run cleanup and legacy task recognition.** Startup archival and legacy task continuation recognize both DSH 0.3.0's `agent-message` relay prompt shape and DSH 0.2.x's `user` prompt shape, while continuing to protect any run or task with human follow-ups.
- **Tool registries and PTC guards.** Guard probing in `AutomaticReviewAdmission` constructs `ToolCallParent` (`{ token }`) under root tool registries and preserves the legacy symbol token on older hosts.

Existing memory storage, settings, and provider formats do not change, and no capabilities are degraded on either `0.2.2-rc.5` or `0.3.0-alpha.1`.

### Published DSH 0.2.2 RC5

Automatic `spawn` idle review uses a DSH-managed child under a blank task owner titled `Mnemon · Idle review` when the Host manages subagent ownership. The reviewer stays out of the main sidebar and the reviewed conversation's Subagent list while it runs. The task owner makes no model requests. After completion, DSH's archive retains the task history. On startup, Mnemon also archives leftover ungrouped silent review records (including managed children and blank pre-catalog stubs) as well as interrupted or parentless `mnemon-run-v1-*` workers and their incomplete `mnemon-task-v1-*` shells after verifying their logs. Completed user-restored tasks and pinned, grouped, active, renamed, or user-continued sessions are preserved. [Issue #687](https://github.com/omdsh-dev/dsh-mnemon/issues/687), [Issue #763](https://github.com/omdsh-dev/dsh-mnemon/issues/763)

### Published DSH 0.2.2 RC2

RC2 uses the activation-owned Agent contracts previously handled for the inspected master snapshot: Subagent `rootOf()` and flat activation requests replace registry ownership methods. The existing Mnemon adapter preserves standalone tasks, guarded spawn/fork and user-directed continuation. Independent task sessions may be discoverable through ACP or the Host UI; this is the previously documented task-visibility trade-off, not a disabled memory capability. The RC2 suite exercises these paths against the actual published Host.

RC2 displays developer context injections in Chat. Mnemon claims only its own empty `memory-snapshot-retired` developer messages through the public conversation registry, so these internal retirement markers do not become empty context cards. Ordinary memory snapshots, recall, instructions, nonempty messages and other producers remain visible under the Host's presentation rules. Audit events and model projection are unchanged, including the append-first snapshot policy for KV-cache reuse. Historical sessions use the same display filter without rewriting stored events. The contribution is optional on older Hosts and is disposed with the client plugin.

### Published DSH 0.2.2 RC1 and issue #554

The published `@deepseek-ai/dsh@0.2.2-rc.1` package still provides `agents.roots()` and `agents.isOwnedBy()`, provider enumeration, nested activation requests and hidden standalone task Agents. Those paths remain in use on the official RC. A source build can report the same version while exposing different contracts; #554 originally reported commit `8bd073392eef6f54e921a093b95076248eb08cbb`.

Master commit `fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159` instead owns child ancestry in Subagent, exposes `rootOf()` and flat activation requests, and removes the public hidden detached-root path. Mnemon detects these capabilities, reserves and verifies each child before its first model step, and uses ordinary roots for independent tasks. **On that Host, completed internal task roots are discoverable through ACP**, titled `Mnemon · …`. Its standard WebUI hides non-current roots whose list metadata says no conversation turn has started; the live sidebar in this verification still showed only the user conversations. Other clients, explicitly opened roots, or missing list metadata may expose these records, so this is not a guarantee of silence. Tasks do not take over the foreground conversation. Finished records remain identifiable after restart. Opening history or receiving an automatic Agent message does not restore memory authority. A new message sent directly by the user starts a separate memory turn in that same history, with current workspace, Source, Memory Space and write-policy settings; the original task result remains finished. Its completion notice cannot wake the old parent to act on the earlier request. Browsing stored memory, direct search and other reads that do not start an Agent do not create a task session.

Standard providers configured with `providerName` are discovered through public resolved plugin configuration, including providers loaded before Mnemon and after a reload. If a third-party subagent provider hides its registration name in code, list it in the Mnemon plugin's optional `subagentProviderNames: [my-local-provider]`. Names are candidates only: the provider must still be live, isolated and compatible; `spawn` preference and explicit `fork` review semantics are preserved. This is a subagent execution setting, separate from Memory Space provider selection.

The fixed master snapshot does not change the official RC support boundary or reinstate alpha support. The upstream request for an explicit background-task API is [dsh-external/issues#681](https://github.com/dsh-external/issues/issues/681).

All existing task paths stay available: standalone Skills work, evidence answers and Save to memory, Runtime maintenance, Document creation/archive, Provider placement and Memory Space metadata maintenance. Real-Host regression tests cover successful standalone operations, retained Document content and archive indexes, Host-specific ACP task visibility, guarded spawn/fork, cancellation and rejection before the first model request when composition fails. Existing stored data and saved configuration remain compatible, and the supported version range is unchanged; no feature is disabled for RC compatibility.

The installed RC and packed Starter use the Host's own dependencies. Tests resolve Loader from that same installation and observe its actual persistence method. Historical Session checks preserve valid legacy descriptors while respecting the Host's published validator.

## Upgrade the default installation

1. Export a Mnemon Pack and protect any required Provider connection backup as described in [Operations](../guides/operations.md#backup-and-recovery).
2. Upgrade `dsh-mnemon` in each DSH profile that uses it, with **Check versions → Update** or the [commands in Install and start](../guides/installation.md#update-and-uninstall). The Starter installs its exact plugin versions; do not update its child packages independently and assume the resulting mixture is tested. Moving to another DSH release as well? Follow the [upgrade order](#upgrade-order).
3. Restart DSH after installing new package code. Check **Memory System → Status**, then read an existing Runtime entry, Document and active Memory Space.
4. Verify the selected storage scope before writing. Changing the scope selects a different authority; it does not migrate data.

### Upgrade order

Update dsh-mnemon on your current DSH first, then upgrade DSH. On DSH 0.1.7-rc.2 that means dsh-mnemon 0.5.30 first (`dsh plugin --profile web add dsh-mnemon@0.5.30`); then install DSH 0.2.0-rc.2 or 0.2.1-rc.2 and update dsh-mnemon again. If DSH was upgraded first, DSH 0.2 turns a release before 0.5.19 off, with memory data untouched, and updating the plugin brings it back; on DSH 0.2.1, releases up to 0.5.30 keep running, but their memory subagents and **Check versions → Update** fail until you update. Do not use `allow-version` to let an unsupported release through.

On DSH 0.2.1, **Check versions → Update** in dsh-mnemon 0.5.30 and earlier stops with `already-installed`. Quit DSH, run `dsh plugin --profile web add dsh-mnemon@<version>`, then start DSH again. The command line does not manage the desktop app's `desktop` profile: there, uninstall dsh-mnemon on the Plugins page and add it again with **Add plugin** as `dsh-mnemon@<version>`, then quit the app completely and open it again. Your memory data and settings stay. Later updates go through **Check versions** as usual.

### Upgrading from v0.4

v0.5 preserves the default v0.4 storage, configuration and sidebar workflow. The optional conversation-tab placement (`builtin`) uses the same Source pages, and the retained `buildin` spelling is normalized. The General strategy and the three memory enhancements ship disabled. Memory composition on the Plugins page lists, switches and configures the installed components; there is no separate View tab.

### Independent plugins

Independent plugin authors use declared peer ranges and public exports. Old private controller imports are not a supported upgrade surface. Custom compositions must be verified separately from the Starter. See [Extensions](../development/extensions.md) and the [v0.5.0 release](https://github.com/omdsh-dev/dsh-mnemon/releases/tag/v0.5.0).

<a id="dsh-02"></a>

On Hosts with named-child support (including DSH 0.2.2-rc.2), memory workers have catalog names such as `mnemon-write-<suffix>` and `mnemon-answer-<suffix>`. The suffix distinguishes repeated and concurrent runs without including memory contents. Existing labels, task isolation and completion behavior stay unchanged; older Hosts retain their own naming. This improves identification, not the number or cost of model calls.


## DSH 0.2.0 and 0.2.1

dsh-mnemon runs the same on both releases, with the same memory data.

Turn memory registers with a stable ID in DSH's `conversation.chat.turnTail` list slot and checks that the turn is complete before reading or showing activity. The sidebar placement and the DSH Mnemon page under Plugins follow DSH's public default/main session binding; the conversation-tab placement and Better Sidebar keep their explicit owning session. DSH keeps live settings in profile Config and edits a plugin's configuration on its page under Plugins; Mnemon's configuration page writes through it. Memory data and Provider formats do not change.

Where the two differ, dsh-mnemon takes the path each one offers:

- **Memory subagents.** DSH 0.2.0 starts a child with the one-shot `subagents.start`, and its spawn and fork providers take the child's instructions and tool filter in the start request. DSH 0.2.1 starts every child as a managed activation (`startActivation`, [#356](https://github.com/omdsh-dev/dsh-mnemon/issues/356)) and takes neither: a child runs with its parent's tools and instructions, or with an Agent Preset named for it. On DSH 0.2.1 dsh-mnemon starts each memory subagent with caller delivery, so the result returns to Mnemon and the conversation gets no completion notice, and it registers the child's instructions and tool list in the child's own scope while DSH publishes it, before its first step and before other plugins see it. Either way the child sees only its memory tools and its result tool. This covers Save to memory, Memory Space writes such as `mnemon_remember`, USER.md compaction, working-memory archiving, idle review, Document archive and Git sync's reconciliation review. On DSH 0.2.1 only a provider whose children DSH creates in this process, such as its spawn and fork, is used this way; any other is refused before it starts, so a memory task never runs with the conversation's tools.
- **Continuable memory tasks on DSH 0.2.1.** Every local child is continuable there:
  - a child started under the conversation, such as a delegated write or an idle review, is listed among its subagents as continuable. A later message from the model, or one you send it from that list, resumes it outside Mnemon's delegation, with the conversation's own tools and instructions. Once its task has finished, automatic continuations cannot use memory tools ([#387](https://github.com/omdsh-dev/dsh-mnemon/issues/387)); a new message directly from you can read and write under current configuration without reopening the old result callback. After a restart, if the Host says the parent is offline or delivery is temporarily unavailable, open the parent conversation before entering its child;
  - while it runs, it takes one of the conversation's subagent slots (`maxActiveSubagents`, 8 by default). With all of them taken, a memory task fails with `subagent limit reached`.

  On DSH 0.2.0 a memory task cannot be resumed.
- **Working directory.** Before each step DSH 0.2.1 returns an Agent to its session's original directory when the current one is gone, and stops it when that is gone too. A background memory task for a workspace whose folder was deleted or moved therefore keeps that workspace, whose memory it works on, and runs from the first existing workspace or where DSH started. DSH 0.2.0 keeps no working directory per session.
- **Check versions → Update.** DSH 0.2.0 installs the new version through its own installer. With hot reload, DSH 0.2.1 no longer installs over a plugin the profile has: another version replaces it only after it is removed, which would stop dsh-mnemon halfway through its own update, and a failed install would leave the profile without it. There dsh-mnemon runs DSH's own `dsh plugin add` for the new version ([how updates work](../guides/operations.md#version-checks-and-updates)). It holds the profile's lock, uses the package manager DSH was started with, and refuses a release incompatible with the running DSH before it installs anything. Where DSH offers no such command, the error names the `dsh plugin` command to run with DSH stopped. On both releases a restart applies the update. dsh-mnemon 0.5.30 and earlier stop on DSH 0.2.1 with `DSH could not install dsh-mnemon@<version>: already-installed`; update those once as [Upgrade order](#upgrade-order) describes.
- **Incompatible releases.** When DSH refuses an update as incompatible, the error names what the release needs: `requires DSH ^0.3.0` where DSH 0.2.1 reports the release's requirements, `requires @deepseek-ai/dsh ^0.3.0` where DSH 0.2.0 reports its peers.
- **Plugins page.** DSH 0.2.0 lists the Starter's grouping row as an off component; see [the bundle component list on DSH 0.2.0](#the-bundle-component-list-on-dsh-020). DSH 0.2.1 lists only the components.

Where each of these paths lives in the code, and what retires the DSH 0.2.0 half, is in the [compatibility register](../development/compatibility-register.md) with the rest of the compatibility code.

## Desktop windows

DSH desktop windows load from the app's own `dsh-app://app/` address instead of a loopback URL. A page the application serves itself (an address other than `http:` or `https:`) uses Mnemon's local channels; it counts as remote only when DSH declares a transport for it that does not own the Host. The DSH desktop app declares `ownsHost: true`. Pages opened from another device keep the API Gateway and its read-only default, and the Memory System and the plugin settings say that `remoteAccess: trusted-host` and a DSH restart are needed. The local channels and `/api` share DSH's Host/Origin checks and browser-session authentication. [Desktop windows on DSH 0.1.7](#desktop-windows-on-dsh-017) describes the read-only state 0.5.18 and earlier showed there.

## Installing and enabling the Starter without a restart

Desktop generation directories and pnpm installs can expose only the `dsh-mnemon` root in the profile, as first seen on DSH `0.1.7-rc.2`. The component packages exist in its dependency tree, but a host started without the bundle selected may still use its startup package-resolution table. First activation then reports `ERR_MODULE_NOT_FOUND` for Runtime, Documents, Memory Spaces and the default Strategy.

The Starter's component group `mnemon-bundle` (the module `dsh-mnemon/bundle`) prepares dependency resolution and then mounts its children with DSH's own `cordis:group`. It uses the host's public package-resolution service, preserves startup routes for other bundles, and lets the host reject incompatible module rebinding. It does not flatten packages, rewrite profile links or patch DSH. Existing Entry IDs, the core disable gate, independent component choices and memory data stay intact. In 0.5.18 and 0.5.19 a separate readiness entry, `dsh-mnemon/starter` (`mnemon-starter`), did this, and the group waited for its `mnemonStarterReady`. From 0.5.20 they are one entry: the Plugins page no longer shows a separate readiness row, and the group cannot be left waiting because that row was turned off.

Mnemon also registers Web RPC routes in its own injected transport scope, so an already-running official Connection does not need to restart. Use the bundle or core switch to control the composition. In 0.5.18 and 0.5.19, turning `dsh-mnemon/starter` off leaves `mnemon-bundle` waiting for `mnemonStarterReady`: `dsh web` starts without the Memory System, and the desktop app treats it as a failed start; see [Install and start](../guides/installation.md#dsh-says-waiting-for-service-mnemonstarterready). After an update to 0.5.20 or later, a leftover `- id: mnemon-starter` row in a profile patch matches no entry and the host ignores it (the desktop app logs `patch: entry "mnemon-starter" not found`); you can delete those two lines.

The cost is in DSH's config schema export: `dsh web --dump-config-schema` walks only native `cordis:group` and `cordis:include` carriers, so it reports `mnemon-bundle` as an unrecognized tree carrier and leaves out its components' schemas, as it does for DSH's own agent presets. Runtime configuration, the Plugins page and profile patches are unaffected.

A fresh installation through the official WebUI can use **Enable now** in the same host process. A previously installed, disabled bundle can also start directly. Updating or removing packages that Node has already loaded remains subject to DSH's normal restart requirements; this does not replace loaded modules. For example, enabling components after an in-place update without a restart reports that an entry point the new version added is not exported (`ERR_PACKAGE_PATH_NOT_EXPORTED`): `./starter` after an update from 0.5.17 or earlier, `./bundle` after an update from 0.5.18 or 0.5.19. The Loader does not swap the module of a running entry, so an update from 0.5.18 or 0.5.19 can instead leave the old group waiting for the removed `mnemonStarterReady` (`mnemon-bundle (dsh-mnemon/bundle): pending …`). Both clear on restart.

<a id="dsh-017-bundle-component-list"></a>

## The bundle component list on DSH 0.2.0

On DSH 0.2.0, as on 0.1.7, the **Plugins → DSH Mnemon** detail page lists the internal `mnemon-bundle` container as an off component (shown as `dsh-mnemon/bundle` from 0.5.20, `cordis:group` before). With all nine real components running the list reads “10 total · 9 running · 1 off”. Clicking the container switch returns `unknown-plugin`; the Chinese UI reports “组件启用失败：找不到该插件” ([upstream issue #649](https://github.com/dsh-external/issues/issues/649)). DSH 0.2.1 no longer lists the container.

The host's display and management inventories disagree: its bundle declaration list includes native groups, but its manageable plugin inventory deliberately excludes them. This container's off state does not mean the Mnemon core or its children are disabled, and does not establish whether memory reads and writes work.

When this happens:

1. Inspect **Memory System → Status** and the actual Source and Strategy components. If only the container is incorrectly shown as off, while the required components and reads/writes work, you can continue using Mnemon. Actual component errors or failed operations still need separate investigation.
2. Use the top-level `dsh-mnemon` bundle switch or the core component with entry ID `mnemon` to stop and restore the composition. Do not use the `mnemon-bundle` container row's switch. Where DSH lists that row, the `dsh-mnemon` configuration page says this right above the component list.
3. Keep existing configuration and memory. This display issue requires neither a data reset nor configuration or memory migration.

The Starter retains the stable group ID and the existing `mnemon` configuration target. Disabling the core stops its Sources, Strategies and private Provider children; re-enabling it restores their independent choices. Removing the group leaves enabled dependents waiting for the missing core, while making the group anonymous can leave old instances alive after a profile reload. Do not remove the container, its stable ID or alter the group declaration to hide the row. The [published lifecycle regression](../development/README.md#test-ownership-and-coverage) checks manager persistence, restarts and literal or expression-based legacy disable flags without changing the installed host.

<a id="dsh-017-settings-recovery"></a>

## Settings from older hosts

DSH 0.1.7 replaced `settings.register()` and `settings-file` with Config-backed forms, which later releases keep. Mnemon exposes live Config fields and persists its existing UI operations through the host's revision-checked profile writer. Changes to transport authority still require a normal plugin reload.

Mnemon messages use the producer-owned `dsh-mnemon` source kind accepted by both Session V3 and V4. Historical wrappers and DSH's migrated `plugin:dsh-mnemon` messages remain recognizable for filtering and deduplication; no existing Session files are rewritten by this change. The task a delegated child receives is a user message instead, marked by its first line; see [Delegated child sessions](./workflows.md#delegated-child-sessions).

DSH imports a `settings.yaml` left by an older host into the profile once and keeps it as `<profile home>/settings.yaml.imported`. On startup, Mnemon can recover that backup into the editable root `mnemon` entry. It restores the canonical root settings, `mnemon-ui` conversation toggles, and only the current profile's exact `mnemon-view-*` / `mnemon-plugins-*` namespaces. Explicit current profile values win, including an explicitly empty plugin selection; existing Source and Strategy rows are preserved. A Strategy row using a dynamic expression keeps that expression and skips its legacy overlay rather than freezing the current value. Recovery records `legacySettingsImported: true` in the root Config and leaves the backup unchanged.

If the original `settings.yaml` still exists when Mnemon starts, DSH owns that import. Restart the profile once more after it finishes to recover Mnemon-specific preferences. DSH exposes no completion signal for its importer, so Mnemon deliberately waits for a new host process instead of racing it. A read-only or ambiguous root cannot be edited; malformed relevant sections are not partially imported or marked complete. Retain the backup and review the startup diagnostic before repairing it. Custom root IDs and another profile's hashed namespaces are not guessed.

When rolling back to such an older host, keep a copy of the profile patch and retained settings backup, and reinstall the dsh-mnemon release that supports it (see [Older DSH releases](#older-dsh-releases)). Settings edited since are not automatically exported back to the older settings file; restore the matching backup or reapply those preferences in the older host. Runtime, Documents, Memory Spaces, and Provider data are unaffected.

<a id="ptc-idle-review-history-recovery"></a>

## PTC idle review history recovery

In v0.5.38, automatic review could execute its PTC availability probe after `turn/end`. DSH's v4 reader then rejects the whole session with `tool/ptc-dispatch-start is outside an open turn`. In v0.5.39–v0.5.43, moving the probe to `agent/turn-stopping` kept it inside the turn but outside a step. Its orphan PTC records could then make the Auto reviewer reject every later tool call (#602). Admission now executes once per turn and policy during the awaited `agent/request` hook, after `step/start`, and drains before the step closes. The stopping hook only consumes that result. Ordinary native/PTC automatic review retains its guards, quotas and cancellation. When a session uses the native `auto` permission preset on a host with batch tool execution and `tools.checkGuards`, admission verifies scoped visibility and guards and runs the availability challenge as a standalone host call without attaching the session, avoiding orphan `tool/ptc-dispatch-start` records and `AUTO_REVIEW_FAILED` missing-root-call rejections (#704); the background review Agent's own model-authored tool calls continue to run under Auto review and active guards. Older hosts retain the agent-scoped probe. Upgrading prevents new out-of-step records but does not rewrite existing history.

For an affected **unseeded root v4 session**, the bundled recovery CLI can produce a separate copy. Stop DSH, back up the entire session directory, and use a new output path in an existing backup directory:

```bash
dsh-mnemon-repair-session --input /backup/session.v4.jsonl.zstd
dsh-mnemon-repair-session --input /backup/session.v4.jsonl.zstd --output /recovered/session.v4.jsonl.zstd
```

The first command only previews. The copy step recognizes paired out-of-step `mnemon_subagent_result` probes after a completed step or turn with the original UUID correlation and empty result payload; it retains their complete audit data as ignorable Mnemon recovery records. It preserves every event offset, timestamp, conversation message and unrelated row. It neither truncates history nor changes memory storage. Plain JSONL and checksummed Zstandard are supported; existing input/output files are never overwritten. Seeded/child sessions, orphan probes, write-tool calls, nonempty results, ambiguous fields and referenced probe records are refused.

`migrationValidated: false` means the CLI does not certify the rest of the session. Load the recovered copy through the same DSH version in an isolated session store before replacing that one generation file with DSH stopped; retain the original offline. If DSH still refuses it or the CLI reports an unsupported shape, keep the original and request diagnosis rather than deleting records.

## Older DSH hosts

These notes describe hosts that only the older dsh-mnemon releases in the [table above](#older-dsh-releases) support.

### Desktop windows on DSH 0.1.7

The DSH 0.1.7 desktop app declares no transport for its `dsh-app://app/` page. dsh-mnemon 0.5.18 and earlier therefore treated desktop windows as remote pages: every call went through the API Gateway, and the default `remoteAccess: read-only` made runtime memory, Memory Spaces and the plugin settings read only in the interface while agent tools could still write ([#310](https://github.com/omdsh-dev/dsh-mnemon/issues/310)). From 0.5.19 such a page uses the local channels, as [Desktop windows](#desktop-windows) describes.

How it was verified: an Electron window standing in for the desktop shell registers the same standard, secure `dsh-app` scheme as the official app and proxies to a Host that listens only on 127.0.0.1. The published 0.5.18 reproduced the read-only state on DSH 0.1.7-rc.2 (all 13 Mnemon calls through the API Gateway); with the fix, both DSH 0.1.7-rc.2 and 0.2.0-rc.1 (`ownsHost: true`) add runtime memory through the local `/dsh-mnemon-write` channel, and Memory Spaces and the plugin settings are editable, while a remote page opened through a trusted authority stays read only and says why.

### Desktop profile generations

Desktop may remove private `@deepseek-ai/*` packages from a plugin generation and use its own framework versions. Mnemon builds its live settings schema from the host's public Volatile APIs, which DSH `0.1.7-rc.2` provides through Cosmokit `1.8.5`. A generation whose host carries an older Cosmokit without them, such as `1.8.3`, is an unsupported host; keep dsh-mnemon `v0.5.16` there.

In the affected `0.5.13` install, Desktop's fallback hides a missing `createVolatile` export behind `Cannot find package 'dsh-mnemon'`. Flattening `mnemon-bundle` does not fix that import failure. The Starter retains its group, root disable gate, independent Source/Strategy choices, private Provider children and existing settings namespaces. Update Mnemon in the owning profile and restart; no memory or configuration migration is required for this fix.

## Verification and evidence

### The supported hosts

The root tests run on the pinned 0.2.1-rc.5 baseline and, in CI, against published DSH releases installed from npm (`pnpm run test:installed-dsh`; see [Development](../development/README.md#environment-and-commands)); the real-host specs compose whichever DSH they run on. On supported releases, Headless passes with and without the optional Strategies, as do the Starter's activation contracts and Git sync's checks; only `--check-declared-rows` fails on 0.2.0-rc.2, on its grouping-row listing.

See [Development and verification](../development/README.md) for current verification commands. A passing mechanism test is not an LLM quality benchmark. OS-specific and real-CLI checks may be skipped unless their environment is explicitly available.

### Product media

The [WebUI media gallery](../../assets/webui/README.md) covers bilingual desktop pages, DSH's Plugins page, DSH Mnemon's page, and narrow 390 × 844 layouts (where long names truncate and, in English, the active Memory System tab can sit off-screen). It does not retest every Host settings surface, DSH 0.2.0, or physical phones, so phone support is not declared complete.

<a id="other-records"></a>

### Older hosts

See the [installation gallery](../../assets/install/README.md) and [CHANGELOG.md](../../../CHANGELOG.md) for historical release records on earlier DSH hosts.
