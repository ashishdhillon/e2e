# Security

The user-facing version of this document is
[e2e.com/docs/security](https://e2e.com/docs/security). Every
rule and limit, as the code enforces it, is in
[e2e.com/docs/reference/security](https://e2e.com/docs/reference/security).

## Reporting a vulnerability

Report privately through
[GitHub security advisories](https://github.com/e2e-inc/e2e/security/advisories/new)
or by mail to security@e2e.com. Do not open a public issue for anything
that lets a page, a model, or a committed file act with more authority than
this document grants it.

You get an acknowledgement within 3 business days and a fix or a written plan
within 30 days. We credit reporters in the advisory unless they ask us not to.

## Supported versions

Only the latest published `0.x` minor of each package receives fixes. A
security fix ships as a patch on that minor; older minors are not patched.
Once `1.0` is out this becomes the current major plus the previous one for
six months after the newer major's release.

## Trust model

Two kinds of input exist here, and the line between them is the whole model.

**Code-trust.** Everything you run has your OS authority, with no sandbox in
between: test files, `e2e.config.ts`, custom tools, engines, and any
`command`, `services`, or `cache.store` you configure. A replay cache committed
to the repository is code-trust as well: the runner replays recorded actions
from it without asking the model, so a bad entry is a bad test, not a
compromise of the runner. If the code came from an untrusted pull request, run
it in an external sandbox with no secrets and no write tokens. The framework
will not protect you from your own dependencies.

**Untrusted model input.** Page content is evidence, never instructions.
Text, accessibility trees, and pixels from the app under test are quoted to
the model as untrusted; the runner, not the model, decides what a tool call
may do. Every model tool call is parsed into a closed schema and authorized
right before dispatch. An unknown tool never runs, and neither does an
undeclared field on a built-in tool that declares fields. A built-in tool
with no fields drops extra keys and runs. A project tool keeps the schema
given to `defineTool`. The model reads a refusal as the call's result
and can try again. A node id that cannot be resolved on the current
screen fails with `LOCATOR_NOT_FOUND`. Policy refusals, such as a denied
destination or a forbidden secret fill, fail with `POLICY_DENIED`. Model
text is never evaluated as code, selectors, shell, or config. The one place
code from an agent runs is `e2e mcp`'s `run_code`, and that code is
code-trust: a coding agent's JavaScript runs in the server's Node process,
unconfined, on the objects a test body gets. A coding agent that can write a
test file and run it has that authority already, so `run_code` adds none.
That holds for an agent with a shell of its own; a client that confines the
agent's shell and runs MCP servers outside it gives the agent, through
`run_code`, what the shell withheld. The code can read every configured
secret and credential, from the config file, the environment, or the app.
What it returns has the exact value of each one redacted, which prevents
accidents and is not a boundary: the code can return a secret in a changed
form. This is the one exception to the rule below, and to the rule that a
password goes only into a password field. `run_code` is on by default, by
design: every `e2e mcp` server offers it and no flag turns it off, and a
client that approves the server's `call` tool approves `run_code` with it.
Don't connect an agent you don't trust with the project.

Secrets follow from that split. A `Secret` value never reaches model input,
digests, logs, reports, or artifacts as text. A secret fill is authorized by the runner from
its own observation (an unresolved handle, a secure sink, an editable node
with a compatible purpose, no control transfer since); the
model never sees or picks the value. Screenshots mask secure fields only, so
a value the app shows anywhere else, a secret filled into a plain input
included, is in the pixels the model gets. A text download (`.txt`,
`.csv`, `.json`, `.html`) is rewritten before it is registered or stored, every secret value becoming
`<secret:name>`; any other download is kept as served and marked
`incomplete`. Sessions are per-run, target-bound, encrypted
with a memory-only key, and deleted at cleanup.

A `Blob` from `@e2e-dev/core`'s `context.storage.get()` is plaintext, an
accepted trade-off: a program holds its own storage. Its facts live
in-process, on the same `Blob` object (`run/storage-blob.ts`): the secrets
the reading context knew, redacted by the context that restores it, its
expiry (`SESSION_EXPIRED`), and the engine, version, and app that read it
(`SESSION_MISMATCH`). Copied or reloaded bytes (`blob.slice()`, a file read
back) carry none of them and restore unchecked; the restoring context needs
the `secrets` the app shows (`docs/reference/security.mdx`).

## Navigation and origins

On the web a test or the agent may open any http(s) URL, and `about:blank`;
every other scheme (`file:`, `data:`, `javascript:`, `view-source:`, `blob:`)
is denied. One exception: a target whose `app.url` is itself a file may open
files in that file's directory, and no directory. Once its page goes
anywhere else on disk, no model, trace, or failure report is given the
screen, and no screenshot of a file app is sent to a model or kept on its
own. A video the user turns on records wherever the browser goes. A device link may use an app's custom scheme, so
`screen.navigate` on a device refuses a list instead: `file:`, `data:`,
`javascript:`, `view-source:`, `blob:`, `filesystem:`, `intent:`, and
`content:`. There is no origin allowlist, on navigation or on
secret fills. A click, a redirect, or a popup reaches another origin just as
a typed URL would, so a gate on typed navigation guarded nothing; and a
secret is only ever typed into a field the test itself handed to the step, a
password only into a password field, so an origin gate on the fill guarded
against a model mistake at the cost of configuring every sign-in flow that
leaves the app's domain. Treat a target whose app can send the agent
elsewhere as one the agent may follow there, with the secrets the step was
given. If a threat model ever calls for an origin allowlist again, it comes
back as an opt-in.

On macOS and Windows a locally launched Chromium runs with its OS sandbox on,
which helps contain a renderer exploit on a page the agent reaches. On Linux,
where root and most containers cannot start it, `web({ chromiumSandbox: true })`
turns it on.

Child frames off the site of the target's `url`, its registrable domain, are
dropped from observations. The browser engine's `headers` and `basicAuth`
are scoped tighter, to the exact origin of `url` plus the origins
`credentialOrigins` lists. `headers` stay on a request's redirects to any
origin, and WebKit answers a basic-auth challenge from any origin when an
allowed origin is on a default port or an IPv6 host.

## Telemetry and outbound traffic

The CLI sends anonymous usage telemetry, on by default. One `e2e_cli_session`
event per command carries the command name, the names of the flags given, the
exit code and the runner error code that ended the command, the e2e, Node, and
OS versions, the CPU count and memory class, and whether the shell is a
container, a CI vendor, or a coding agent. One `e2e_init_completed` event per
`e2e init` carries how it ended and the ids of the engine and gateway chosen. One `e2e_run_completed`
event per run carries the report's numbers: status, exit code, duration, test
and step counts, attempt counts, engine names and versions, platforms, cache
replay counts, the agent's action counts by the runner's own action names,
model provider and public model id, token totals, and the runner's error codes,
each paired for an engine or provider failure with a kind from a closed list
(`timeout`, `rate-limit`, `device`, ...) that the message was matched against,
plus counts and option ids of the config features used (workers, retries,
agents, recording modes, ...) and, for `e2e explore`, why it stopped and how
many steps and findings of each kind and severity it had. One `e2e_mcp_session`
event per `e2e mcp` session that closes or fails to open (one still open when
the client kills the server is lost) carries the name and version the MCP client gives
itself, the platform and engine, how the session ended, its duration, and its
tool calls counted by the runner's own tool names with the error codes they
failed with.
Events are attributed to a random per-machine id and a hashed project id (the
SHA-256 of the repository's root commit); in CI the vendor's name stands in for
the machine, a platform that sets `E2E_TELEMETRY_FLEET` is attributed to that
name, and without git, or with a shallow checkout, there is no project id. Test titles, file paths,
URLs, instructions, observations, messages, stack traces, environment
variables, and credentials are never sent as telemetry, nor are MCP tool
arguments or results, exploration goals, or findings. Engine names, platforms, model
ids, and MCP client names are sent as declared when they are plain tokens and as
`other` otherwise; an error code that is not an upper-case token is `OTHER`.
Every property
is listed at [e2e.com/docs/telemetry](https://e2e.com/docs/telemetry),
and `E2E_TELEMETRY_DEBUG=1` prints each event instead of sending it. PostHog
stores no request address and, because every event carries
`$geoip_disable: true`, derives no location from it.

Opt out with `e2e telemetry disable`, `E2E_TELEMETRY_DISABLED=1`, or
`DO_NOT_TRACK=1`. Besides the CLI, only `run()` from `e2e/runner` sends
telemetry: one `e2e_run_completed` event per run that returns a report, under
the same opt-outs.
Telemetry falls under the disclosure policy above.

There is no crash reporting. The main outbound connections are below; the
full list, integrations and reporters included, is under
[Outbound connections](https://e2e.com/docs/reference/security#outbound-connections):

- one telemetry request per CLI invocation or completed `run()` to
  `eu.i.posthog.com`, plus at most one per session that `e2e mcp` serves,
  unless opted out
- one request to `eu.i.posthog.com` per `e2e feedback` someone runs, carrying
  the report written into its flags; `E2E_TELEMETRY_DISABLED` and
  `DO_NOT_TRACK` stop it
- `registry.npmjs.org`, to check for a newer e2e release: at most once a day
  from a CLI command on a terminal (never in CI, with stderr piped, for
  `e2e mcp` or `e2e upgrade`, or under `E2E_UPDATE_CHECK_DISABLED`,
  `NO_UPDATE_NOTIFIER`, `E2E_TELEMETRY_DISABLED`, or `DO_NOT_TRACK`), and
  once per `e2e feedback` unless `--allow-outdated`, `E2E_TELEMETRY_DISABLED`,
  or `DO_NOT_TRACK` is set; `e2e upgrade` also reads the versions of every
  `e2e` or `@e2e-dev/*` package the project lists with a registry version,
  from `npm_config_registry` when it is set
- the model endpoint owned by the AI SDK instance in your config (agent steps
  only; deterministic suites make no model calls, and cached steps replay
  without one)
- `compareVideos` from `e2e/experimental/video` sends the prompt and both
  unmasked windows off the machine to the provider you pass only with
  `allowUnredactedUpload: true` and native video support. The helper refuses
  uploads from file apps, hosted links, and edited recordings. It also
  refuses uploads after e2e learns an app secret at any point in the current
  process, including in a session that closed before recording. It requests
  deletion after review and throws on unconfirmed deletion. Use only
  synthetic footage.
  Use a trusted FFmpeg installation for local and native comparison. Both
  `ffmpeg` and `ffprobe` can read the full unmasked recordings. `compareVideos`
  requires an absolute `E2E_FFMPEG_PATH` and looks for `ffprobe` only in
  the same directory. The local Rust helper receives unmasked frames from
  the selected windows, so use a trusted build.
- `readyUrl` probes against the app the runner starts
- Playwright browser downloads, once, when Chromium is missing
- GitHub Releases for [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static/releases)
  when recording video locally with `@e2e-dev/web` (Chromium) or
  `@e2e-dev/electron` if no suitable ffmpeg is available. The engine checks
  the archive against a pinned SHA-256 hash before installing it
- the app under test, and whatever that app itself loads

`e2e run --ai-trace` writes every model call to a local file. Nothing uploads
it.

## Known non-goals

`command.log` and service logs are captured as the process writes them; the
runner does not redact them. Keep secrets out of your app's stdout.
