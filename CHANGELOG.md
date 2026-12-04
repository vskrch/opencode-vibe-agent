# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Native user questions (`PVLPM/opencode-vibe-agent#10`): when the plugin can reach its own hosting OpenCode form
  service, it advertises ACP `elicitation.form`, enabling Vibe's `ask_user_question` on OpenCode's form dock
  (`session.form.create`) in both active and warmed spare children, while leaving `question` unbridged when that
  surface exists.
- Native session branching (`PVLPM/opencode-vibe-agent#7`): OpenCode forks and reverts at Vibe prompt edges now use
  `session/fork` or `rewind/to`, preserving `foreign` history across forks and pruning `entry.foreign` past revert
  boundaries (`applyRevert` + `foreignBeforeBoundary`).
- Upstream ACP protocol hooks & token telemetry (`anomalyco/opencode#67166`, `mistralai/mistral-vibe#1703`,
  `mistralai/mistral-vibe#1704`): parses and uses `systemPrompt` capability (avoiding redundant inline system prompt
  re-injection where supported) and `sessionOnlyConfig` capability, and emits `providerMetadata[PROVIDER_ID].contextTokens`
  on finish.

### Changed

- Prompt & image hashing optimizations: added a bounded 128-entry LRU `imageHashCache` for base64 SHA-256 digests and
  consolidated transcript formatting to a single pass (`src/model/prompt.ts`).
- Removed duplicate `context` session hook registration in `src/plugin.ts`.

### Fixed

- Non-blocking transient lock retries (`opencode-vibe-agent#1`): `rmWithRetryAsync()` replaces synchronous spin waits
  and retries only transient filesystem lock codes (`EBUSY`, `EPERM`, `ENOTEMPTY`, `EACCES`) during discovery cleanup.
- Multi-provider session history (`PVLPM/opencode-vibe-agent#5`): detects non-`vibe-agent` assistant messages in visible
  history, persists seeded foreign IDs, and reseeds full visible transcripts across provider switches.
- Process containment & Node strip-safe TS (`PVLPM/opencode-vibe-agent#8`, `#12`): preserves fail-closed `ContainmentError`
  when `seam.contain` refuses while keeping `windowsUncontained` fallback for non-Bun Node/Electron hosts, and extracts
  `waitExit()` to satisfy `jscpd`.

## [0.3.1] — 2026-12-04

### Changed

- Every Vibe session's first prompt now says where the model runs. The seed's `<opencode-system>` block opens with a
  short note naming Mistral Vibe inside OpenCode: the user reads the replies and answers the approval asks there,
  titles, compaction and slash commands are OpenCode's, and Vibe's commands reach it only as the user's `/vibe-*`
  commands. The note used to arrive only with the host-tool bridge, so a session with `hostTools: []` was told nothing
  at all, and a live one answered "/usage isn't a command this session supports". It stays a paragraph of the plugin's
  own inside that block, never a user block, so the lineage keys are unchanged and an empty system message still seeds
  it. With the bridge on it keeps the tool and skill guidance, which now points at the advertised tool descriptions and
  names the bundled skill only when this activation registered it. Cost: under a hundred words once per Vibe session,
  against the system prompt the seed already carries.

### Fixed

- A steer whose message you cancel no longer cancels the turn it was recorded for. The plugin listened to
  `session.inbox.enqueued` and `session.inbox.delivery.changed` only, so a steer recorded before Vibe had started the
  turn still fired its `session/cancel` after the message was withdrawn, and the turn ended with nothing to replace it.
  `session.inbox.cancelled` is now listened to as well: the id leaves the recorded steer, and a turn with none left
  fires nothing and runs to its own end (the withdrawal is noted as `turn.steer_withdrawn` under `VIBE_AGENT_DEBUG`).
  A cancelled background notification also leaves the pending wake set, so the `context` hook never publishes an id whose
  result you withdrew; the ids a request already delivered stay committed in the session row. Cancelling a message after
  it reached Vibe is still not a way back: that turn is already cancelled, and `delivery: "queue"` is the choice for a
  message you may withdraw.

## [0.3.0] — 2026-12-04

### Added

- Steering. A message OpenCode delivers while a Vibe turn runs — `delivery: "steer"`, which is what it gives a message
  typed mid-turn — cancels that turn with `session/cancel` and is sent as the next prompt to the same `vibe-acp` child
  and the same Vibe session, so neither the process nor the conversation is lost. A steer that arrives before Vibe has
  taken the turn is recorded and cancels on the turn's first update: the installed runtime ignores a cancel that
  reaches it while no turn is active, and the turn closed anyway, leaving it running something this side had stopped
  listening to. An approval ask still open when the turn is steered is answered `cancelled`, which withdraws the
  question from OpenCode's UI. A steer promoted from `queue` to `steer` cancels as well, whatever the item is, because
  `session.inbox.delivery.changed` carries no item type. The turn ends as a normal stop and keeps what it streamed; a
  tool call it was running is settled as an error and its side effects stay. A steer that arrives while a bridged
  host-tool call is parked does not cancel the turn: that call's continuation delivers the message, as in 0.2.0.
- Vibe's plan in OpenCode's todo panel. Vibe sends its todo list as a `plan` update, which this adapter dropped, and the
  panel reads a provider-executed `todowrite` and nothing else. Each plan now arrives as that call, settled as it is
  published so the panel moves during the turn, carrying `content` and `status` only and ids that stay unique within
  one plugin instance. A closing turn publishes no plan, and an empty plan clears the panel.
- Vibe's retry notices. `_session/retrying` arrives as a text part in the turn it belongs to, so a model call Vibe is
  retrying shows the reason where the wait is spent. The notice changes nothing else: the turn, its usage and its
  lineage are untouched. One that names another session, or arrives with no turn live, prints nothing.
- Vibe's commands as `/vibe-usage`, `/vibe-mcp`, `/vibe-reload` and `/vibe-log`, because OpenCode's own commands take
  the plain names. Each submits `/<name>` and the arguments typed after it into the current Vibe session, on the
  message's own delivery setting, so a command queues or steers like any other message. The text goes out unwrapped
  when it is the whole prompt, which is the shape Vibe reads a command out of, and the four names are the only ones
  given that shape. `/compact`, `/help` and `/retry` are left out: `/compact` already compacts a session here, `/help`
  mostly lists Vibe's terminal shortcuts, and `/retry` would make OpenCode record a second answer.
- A pre-started `vibe-acp`. The `prestart` option, on by default, starts one spare child for the directory this
  OpenCode instance opened and completes its handshake at activation, so the first session in that directory adopts it
  instead of paying for a Python boot, and the next spare starts behind the adoption. Everything about a spare is soft
  except containment: one warmed for another directory is never adopted, one that exits is dropped, one still
  initializing is awaited rather than duplicated, one whose handshake fails is retired, and one that cannot be
  contained is killed at spawn. The cost is one idle `vibe-acp` per OpenCode location for as long as the plugin runs,
  even when no message uses Vibe.

### Changed

- A model's reasoning levels are read from Vibe's own catalogue — `_meta.thinking_levels` on the `model` option's
  values — instead of switching the runtime to each model and reading its `thinking` selector back, which took 2–4 s
  per model on a first start. The switch survives as the fallback for a runtime that names no level for a model, an
  empty list answers without a switch, and a malformed level costs its own model's levels rather than the whole
  catalogue.
- Finish reasons are mapped in one place: `end_turn`, `cancelled`, `refusal` and `max_turn_requests` are `stop`,
  `max_tokens` is `length`, and any other `stopReason` is `other`. 0.2.0 mapped `end_turn` and `max_tokens` only, so a
  cancelled turn, a refusal and a turn cut off at its request cap reached OpenCode as a provider failure.

### Fixed

- Context occupancy and token usage reach OpenCode on every turn, including the first turn after `session/load` and
  the continuation of a parked host-tool call. `PromptResponse.usage` is that prompt's delta, because Vibe subtracts
  the turn's `at_start` before answering, while the `usage_update` counters are cumulative for the session; 0.2.0 read
  the delta as a snapshot, so every turn after a session's first reported unknown input and OpenCode's context meter
  showed 0. A turn now takes its numbers from the snapshots it saw: the final call's prompt from the two snapshots
  that bracket it, and only when Vibe's own `used` confirms the bracket is one call. A turn that reported no snapshot
  falls back to the reply's own output, and nothing else is guessed. A snapshot Vibe sends after its reply moves the
  next turn's baseline, and a turn that parks a bridged call reports what it has used and advances the baseline there,
  so the continuation reports the remainder instead of the whole turn.
- A message typed while a turn runs no longer waits for that turn to end before Vibe sees it. It sat in OpenCode's
  inbox and was promoted at the next step boundary, which with this provider is a whole Vibe turn — in the recorded
  case three messages reached Vibe only after a 26-minute turn. It is now a steer (above): 0.2.0's inbox subscription
  existed only for the bridge, so a session running with `hostTools: []` waited for its turn too.
- A session reopened on a turn a crash left running recovers. The plugin cancelled the abandoned turn and resent the
  prompt once, but `session/cancel` is a notification: Vibe finished tearing the turn down a moment later, so the
  immediate resend was refused with the same "A turn is already running" and the user's message was lost. The resend
  now waits that teardown out — 250 ms, 500 ms, 1 s, 2 s and 4 s before the five attempts it gets — and ends as soon
  as the turn is fenced. Nothing is duplicated: every one of those refusals is raised before Vibe starts a turn. While
  the resends wait, the abandoned turn's own updates arrive as this session's and are ignored: they are not shown,
  not counted, and not taken as the prompt being taken. A recovery that runs out of attempts reports the refusal
  unchanged, and its request is taken back with everything that teardown made it appear to deliver — the delivered
  counts and the notification ids it carried — instead of being left as an in-flight marker that the next message
  would then be refused against, or as a message recorded as sent that never was.

### Known limitations

- A `vibe-*` command is executed only as a follow-up message that is nothing but the command. Vibe runs a command when
  the prompt opens with it, so a command sent as a session's first message — whose prompt carries the plugin's system
  seed — or delivered together with another message keeps the wrapper and is answered as chat, and so does a command
  with further lines of text below it. A command's prompt carries no attachment either: `[attachment: …]` is not an
  argument, and a file or an image sent with one is not passed on.
- Steering cancels the turn it interrupts. A native Vibe tool running at that moment is interrupted and its side
  effects stay, the answer being written is not continued, and the message starts a new turn in the same session.
  OpenCode's default delivery for a message typed mid-turn is `steer`; `queue` waits for the turn to end.
- A refusal and a `max_turn_requests` stop end as a normal stop, with the text Vibe had streamed and no statement of
  why the turn ended.
- Context occupancy stays unknown for a turn Vibe sends no `usage_update.used` for: the final call's prompt cannot
  then be told apart from the session's cumulative counters, and the turn reports no prompt rather than an invented
  one.
- The spare costs one idle `vibe-acp` per OpenCode location for as long as the plugin runs, and a session in another
  directory — a worktree session usually is — gets no head start.
- `/compact`, `/help` and `/retry` are not registered as `vibe-*` commands, so they are not reachable as Vibe's own:
  `/compact` runs OpenCode's compaction and needs a non-Vibe `agents.compaction.model`.

### Deferred

- True in-turn injection: a steer cancels the turn it interrupts because ACP v1 has no method for adding a message to
  a running Vibe turn. It needs an upstream `vibe-acp` method.
- `subagent_wait`: waiting on a child inside one tool call, bounded by the tool's own semantics rather than a plugin
  deadline.
- Per-session tool toggles: Vibe has no ACP switch for a tool and does not handle
  `notifications/tools/list_changed`, so the advertised tool list is fixed per Vibe session.
- An "OpenCode-native mode" that turns Vibe's own built-in tools off, so only the host's tools are reachable.
- Generic tool calls that legitimately run longer than Vibe's fixed 60 s MCP cap.
- The startup toast, in the TUI and the GUI.

## [0.2.0] — 2026-12-02

### Added

- Host-tool bridge: the `hostTools` plugin option (on by default in 0.2.0; `[]` or `null` turns off only the bridge —
  no bridge process, no MCP server, no host-tool hooks — while the rest of 0.2.0 still applies)
  exposes OpenCode native tools — whatever the host passes, minus the ones Vibe already has — inside Vibe-hosted
  sessions through a private per-session MCP server. Parked calls are executed by the native tool inside the running
  turn, denials and refusals return as `isError` tool results, a policy ask for a bridged tool is rejected as
  published with a diagnostic naming the OpenCode permission rule to allow, and the child's later result is
  delivered as a wake (one prompt per drained batch, committed notification ids persisted and never replayed). The
  `bridgeBinary` option selects the JavaScript runtime for the bridge (default: `node` on `PATH`); an explicit value
  must be an absolute path to an existing file and anything else fails activation.
- A TUI entrypoint (`exports["./tui"]`, `src/tui.ts`) meant to show a missing or too-old runtime as a toast at
  startup. In OpenCode 2.4.3 the toast does not appear; see Known limitations.
- A bundled skill, `vibe-agent-host-tools`, registered on OpenCode's skill registry when the plugin activates rather
  than written into a skill folder: the bridged `skill` tool serves it beside the user's own skills, OpenCode lists it
  in its skill guidance, and it goes away with the plugin. It maps the bridged host tools — which tool to reach for,
  how to delegate with `subagent` on a named model, and how to look a model id up through `execute` after a refusal.
- A session's first prompt opens its `<opencode-system>` block with one sentence: the tools and skills OpenCode names
  there load through `mcp_opencode_host`, and the bundled skill is named once it registered. Without it, a model reads
  a skill id in that block, finds it in no tool of its own, and concludes the skill does not exist.

### Changed

- `hostTools` is **on by default**. Absent means automatic: each session advertises whatever tools OpenCode passes the
  provider, minus the ones Vibe already has natively (`bash`, `shell`, `read`, `write`, `edit`, `patch`, `multiedit`,
  `apply_patch`, `grep`, `glob`, `list`, `webfetch`, `websearch`, `task`). `[]` or `null` is the off switch: no bridge
  process, no MCP server declared in a session, no host-tool hooks, nothing exposed. The AGENTS.md de-duplication, the
  3.2.0 runtime floor and the `thought_level` lookup apply regardless, so the switch turns off the bridge, not the rest
  of 0.2.0. A host with no JavaScript runtime for the bridge is a logged disable (`hostTools.disabled`), not a failed
  activation.
- The Vibe runtime is discovered independently of T3 Code: `binary`, `VIBE_ACP_PATH`, `PATH`, then the `uv` tool
  directory. `~/.t3/tools/mistral-vibe/<version>/<platform>` is no longer searched, and the README now recommends a
  separate, user-owned install (`uv tool install mistral-vibe`).
- The minimum runtime is **3.2.0**, and a missing or older runtime no longer takes activation down. The resolved path
  and version are logged once per activation; a runtime below the floor or none at all registers one placeholder model
  (`vibe-agent/vibe-not-installed` / `vibe-agent/vibe-outdated`) whose reply carries `uv tool install mistral-vibe`,
  `uv tool upgrade mistral-vibe`, and the `binary` / `VIBE_ACP_PATH` escape hatch. An unparsed `--version` is logged and accepted.
- The reasoning-level selector is resolved by its ACP `thought_level` category instead of the literal `thinking` id,
  which Vibe 3.2.0 moved to that category while keeping the id (`vibe/acp/utils.py:212-224`).
- `subagent`'s advertised description now carries what a first call needs. `model` is `provider/model` or
  `provider/model#variant`, written exactly as the user gave it and called at once, or left out so the child runs on the
  agent's own model; `agent` takes a subagent, because a primary agent fails. Only the refusal
  `Model "<provider>/<id>" is not available.` earns a lookup, which runs `tools.opencode.models` inside `execute` —
  the only reachable form of OpenCode's `models` tool, which is published as CodeMode and never travels as a tool of
  its own. The `skill` steer says the skills OpenCode lists load through the bridged tool.

### Fixed

- The project's `AGENTS.md` reached Vibe twice: OpenCode renders instruction files into the system prompt as
  `Instructions from: <path>` blocks, and Vibe loads the same files itself. Only the blocks Vibe loads are dropped
  now — `AGENTS.md` in `VIBE_HOME`, and `AGENTS.md` at the session directory — and the directory's own only when that
  session's `session/new` or `session/load` answer reported the directory `trusted` in `_meta.workspace_trust`, because
  an untrusted directory means Vibe read no project file at all and stripping the block would delete the project's
  instructions rather than de-duplicate them. Any other status, a missing `_meta` and a session with no answer yet keep
  the block. An `AGENTS.md` in a parent or subdirectory, `CLAUDE.md`, OpenCode's own `~/.config/opencode/AGENTS.md` and
  anything outside the tree still travel, and a layout this build does not recognise is forwarded unchanged. A block
  is removed only where the text is the header followed by exactly what that file holds now, so the date, the
  environment and the selected agent's instructions OpenCode appends after the last file block all reach Vibe; a render
  whose content does not match is forwarded untouched.
- A background notification enqueued between two requests no longer disappears on a reload: the pending notification
  id set is persisted in the session row by every writer, and an id leaves it only where an accepted prompt commits it.
  A restored id is published from the second request after the reload, because the row is read while the first one is
  being built.
- A completed bridged round no longer swallows later messages. The host replays the injected host call and its native
  result in every later request, and continuation matching scanned the whole prompt, so after one completed round the
  next user message matched the retired park and was answered `abandoned` without ever reaching Vibe, forever.
  Continuation matching now reads only the request's last `role: "tool"` message, wherever it sits — a steer promoted into
  the running turn is recorded as a user message after the just-written tool result, so the result need not be the
  request's last message — and takes the native result from that same message; a park still leaves the registry when its
  continuation resolves it or when it is abandoned, so a replayed historical result never matches a live park. A
  steer-carrying continuation resolves the park and sends the steer to Vibe within the same request instead of queueing
  behind the blocked turn, where the parked call's own 60 s MCP cap would abandon it after the tool had run. A second
  bridged call while one is still outstanding in the same turn is refused with an `isError` result instead of being
  injected after the first finish, a stream shape the host is not promised to consume; once the first park resolves, a
  later call in the same turn is parked and served normally.

- Discovery scratch directories no longer pile up in the OS temp directory. They live under `opencode-vibe-agent/`,
  and each activation sweeps entries older than 30 minutes. A parent that is a link or belongs to another user is
  neither entered nor swept. The test suite runs inside one temp root that removes itself, including after a killed
  run.
- The `vibe-acp --version` probe runs as an asynchronous child instead of a synchronous one, so activation and TUI
  startup no longer freeze the host's event loop for up to its 15 s bound. The outcomes are unchanged: below 3.2.0 is
  outdated, nothing found is missing, and an unparsed or absent banner is accepted without a version.

### Known limitations

- A POSIX host that crashes while its bridge is listening leaves the socket file behind, under the temp directory or
  the `/tmp` fallback. It is litter, not a conflict: the next activation binds a different random endpoint, and the
  leftover is inert once its process is gone.
- The startup toast for a missing or outdated runtime does not appear in OpenCode 2.4.3, in the TUI or the GUI. The
  placeholder model's reply is the notice.

### Deferred to 0.3.0

- The steer change: a message typed while a bridged call runs is delivered, but not folded into the running turn.
- `subagent_wait`: waiting on a child inside one tool call, bounded by the tool's own semantics rather than a plugin
  deadline.
- Per-session tool toggles: Vibe has no ACP switch for a tool and does not handle `notifications/tools/list_changed`, so
  the advertised tool list is fixed per Vibe session.
- An "OpenCode-native mode" that turns Vibe's own built-in tools off, so only the host's tools are reachable.
- Generic tool calls that legitimately run longer than Vibe's fixed 60 s MCP cap.
- The startup toast, in the TUI and the GUI. A GUI entrypoint is a separate prebuilt `gui-experimental` CommonJS
  bundle, and the TUI entrypoint that ships in 0.2.0 does not show its toast in OpenCode 2.4.3.

## [0.1.1] — 2026-11-30

### Fixed

- A session whose turn a crash cut no longer stays wedged. Vibe reopens the session with the crashed turn still
  reported as running, and refused every later prompt with "A turn is already running"; the plugin now cancels that
  abandoned turn and sends the identical prompt once more, so the session continues where it was. Nothing of the
  refused prompt had been admitted, so no user message is duplicated. A turn the user fenced is never resent, and a
  second refusal is reported unchanged.
- README: the `turn.orphaned` diagnostic event, and what the recovery does and does not carry.

## [0.1.0] — 2026-11-29

First public release.

### Added

- The `vibe-agent` OpenCode V2 provider, serving Mistral Vibe through the official `vibe-acp` runtime over the Agent
  Client Protocol on stdio. Vibe keeps its own agent loop, tools, skills, MCP servers, sessions, compaction and caching;
  the plugin supplies the process lifecycle, the persistent ACP session and the protocol translation.
- Attached images: an image in the composer is forwarded to Vibe as an ACP image block. Image input is advertised per
  model, and only when the installed runtime takes image blocks *and* Vibe's catalogue does not report the model as
  text-only — the runtime answers once for every model it serves, so its answer alone is not enough. A runtime without
  the capability, or a model the catalogue calls text-only, is advertised as text and OpenCode substitutes its own
  "does not support image input" notice. A model the catalogue does not describe follows the runtime's answer, and that
  limitation is documented rather than guessed around. Attachments are forwarded only within what Vibe accepts — png,
  jpeg, gif, webp, 10 MiB decoded, eight per prompt — because its refusal for anything else uses the same code as an
  in-turn failure, which would leave the session uncertain over a prompt that never ran. Anything outside those bounds
  stays its `[attachment: <media type>]` label.
- Model and reasoning-effort discovery from the installed runtime, published as OpenCode models and variants. Nothing is
  hardcoded; context windows are read from Vibe's own model catalogue.
- Approval relay: every `session/request_permission` is correlated with its tool call and asserted against OpenCode's
  own permission policy, mapped to OpenCode's native actions (`edit`, `shell`, `read`, `grep`, `webfetch`, `websearch`,
  `external_directory`), with four per-model modes (`ask`, `accept-edits`, `smart-approve`, `auto-approve`).
- Credential gate: Vibe's `identity/read` and `account/read` extensions are checked before the first prompt and after any
  effective model change — local non-managed deployment, `ready` status, `chat` plan, Vibe's own credential, and
  pay-as-you-go literally disabled. Anything missing or malformed fails closed.
- Persistent sessions with `session/load` across host reloads, cancellations and child crashes, and one isolated
  `vibe-acp` child per OpenCode session so parallel agents run concurrently.
- Lineage keys over image payloads: a user message's lineage key includes a fingerprint per attached image, so the same
  text carrying a different image is recognised as a different message rather than mistaken for one already delivered.
  A message without images keys to its own rendered text, so existing session records keep matching.
- Delivery accounting: a request is recorded before the prompt leaves and replaced by Vibe's own delivered counts on its
  first notification. Only acceptance is recorded, and an ambiguous recovery is refused rather than replayed.
- Generation routing: a language model cached by the host across a plugin reload resolves the live runtime through a
  per-request header instead of failing with "the plugin is shutting down".
- Usage accounting for OpenCode's context meter and automatic compaction, with the final call's prompt derived from
  Vibe's own `usage_update.used` measurement.
- Windows process containment through a Job Object with kill-on-close; on POSIX the process group is the owner. There is
  no second containment path: a child that cannot be contained is never started.
- `VIBE_AGENT_DEBUG=1` lifecycle logging to stderr.

### Known limitations

- Interrupted turns are not resumed automatically; a later message continues the same Vibe session when delivery can be
  established, and nothing is replayed when it cannot.
- Title, compaction and generate requests are refused; `agents.title.model` and `agents.compaction.model` must name a
  non-Vibe model.
- The organisation-managed Team plan is refused, and so is an account with pay-as-you-go enabled.
- Operations Vibe performs without asking never reach OpenCode's permission rules, including shell commands on Vibe's
  own allowlist and reads inside the working directory. There are no enforced read-only Vibe roles.
- A cancelled turn finishes as `error` rather than as an interrupted turn.
- The provider serves primary requests only, and OpenCode's provider interface carries one `tokens` object, so
  accumulated input cannot be reported beside context occupancy.

[0.3.1]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.3.1
[0.3.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.3.0
[0.2.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.2.0
[0.1.1]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.1.1
[0.1.0]: https://github.com/PVLPM/opencode-vibe-agent/releases/tag/v0.1.0
