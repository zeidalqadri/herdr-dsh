# herdr-dsh

Herdr integration bundle for **DeepSeek Harness (DSH)** (`0.2.x` / `0.3.x` profiles including `@tomowang/dsh-tui` and `headless`, plus `0.1.x`).

Herdr normally shows a DSH pane as `unknown` without a built-in DSH manifest.
This Cordis bundle makes DSH report itself through Herdr's
[agent API](https://herdr.dev/docs/add-herdr-support/), giving you:

- `dsh` in `herdr agent list` and the sidebar;
- `idle` / `working` / `done` from real harness events;
- `blocked` + reason (`--message`) while an approval or `ask_user_question` prompt waits for you;
- conversation restore after a Herdr server restart (`dsh --profile <name> --resume <id>` on `0.2.x+`, `deepseek --resume=<id>` on `0.1.x`);
- optional startup permission/approval overrides via environment variables;
- automatic release when the process exits.

## Requirements

- **Herdr 0.9.2+** for resume support (state reporting works on 0.9.x).
- **DSH `0.2.x` / `0.3.x`** (`@deepseek-ai/dsh`, with an interactive TUI bundle such as `@tomowang/dsh-tui` and/or `headless`), or the `0.1.x` TUI.
- **Node.js 22+**.

## Install

### DSH 0.2.x+ (recommended — native DSH bundle)

`herdr-dsh` declares `dsh.bundle.patch` in `package.json`, so `dsh plugin` wires it automatically with no manual `cordis.patch.yml` editing:

```sh
# Install into your TUI profile (and/or headless):
dsh plugin --profile tui add git+https://github.com/zeidalqadri/herdr-dsh.git
dsh plugin --profile headless add git+https://github.com/zeidalqadri/herdr-dsh.git
```

Or from a local clone:

```sh
git clone https://github.com/zeidalqadri/herdr-dsh.git "$HOME/.dsh/herdr-dsh"
"$HOME/.dsh/herdr-dsh/install.sh"          # installs into tui and headless if present
"$HOME/.dsh/herdr-dsh/install.sh" tui      # or specific profile(s)
```

Restart DSH in its Herdr pane once so the profile loads the bundle.

### DSH 0.1.x (manual patch)

```sh
mkdir -p "$HOME/.dsh/profiles/tui/node_modules"
ln -sfn "$HOME/.dsh/herdr-dsh" "$HOME/.dsh/profiles/tui/node_modules/herdr-dsh"
```

Add to `~/.dsh/profiles/tui/cordis.patch.yml`:

```yaml
- insert:
    - id: herdr-dsh
      name: 'herdr-dsh'
```

## Verify

Inside the pane running `dsh`:

```sh
herdr pane get "$HERDR_PANE_ID"
herdr agent list
```

Expected: `agent: dsh` and `agent_status: idle`. Sending a prompt transitions through `working` to `done`; an approval or question prompt shows `blocked`.

Check the persisted resume command in `~/.config/herdr/session.json`:

```sh
jq '.. | objects | select(.agent_resume?.source == "dsh") | .agent_resume' \
  "$HOME/.config/herdr/session.json"
```

## Configuration

Defaults are inferred automatically from `ctx.profileContext.name`:
- interactive profiles (e.g. `tui`) report `dsh --profile <name> --resume <id>`;
- `headless` omits the resume command (while still reporting `--agent-session-id`);
- `0.1.x` (no `profileContext`) falls back to `deepseek --resume=<id>`.

| Option / Env | Default | Meaning |
| --- | --- | --- |
| `resume` | `true` (`false` on `headless`) | Set `false` to disable resume argv while keeping state and session ID reporting. |
| `resumePrefix` | `['dsh', '--profile', name, '--resume']` | Explicit command prefix array before `<sessionId>`. |
| `resumeBin` / `DSH_HERDR_RESUME_BIN` | `deepseek` (0.1.x fallback) | Single-binary override emitting `<bin> --resume=<id>`. |
| `permissionMode` / `DSH_HERDR_PERMISSION_MODE` | unset | Apply a startup permission preset (`read-only`, `workspace-write`, `danger-full-access`) on root agent creation. |
| `approvalPolicy` / `DSH_HERDR_APPROVAL_POLICY` | unset | Apply a startup approval policy (`ask`, `never`) on root agent creation. |
| `DSH_HERDR_DISABLE=1` | off | Disable reporting for a specific process. |
| `DSH_HERDR_DEBUG=1` | off | Append report argv JSON lines to `$TMPDIR/dsh-herdr-report.log`. |

Example override in a profile's `cordis.patch.yml`:

```yaml
- id: herdr-dsh
  config:
    resumePrefix: [dsh, --profile, tui, --resume]
```

## How it works

| DSH signal | Herdr report |
| --- | --- |
| `agent/status` `running` | `working` |
| `agent/status` `idle` | `idle` |
| `approval/request` or `user-questions/request` (prepended) | `blocked` + `--message` |
| root `session/created` / `agent/created` | `--agent-session-id` + resume argv |
| `agent/disposed` | removes that agent from the running set |
| process `exit` | `pane release-agent` |

Approval and question listeners register with `{ prepend: true }` so they observe `blocked` state even before terminal answerers (such as `@tomowang/dsh-tui`) that claim the waterfall without calling `next()`.

A running counter keeps the pane `working` while subagents are active. Every call is a short-lived detached `herdr` invocation with errors ignored, so a slow or missing Herdr never fails an agent turn. Outside Herdr (`HERDR_ENV != 1`) or inside nested tool subprocesses (`ANTIGRAVITY_SOURCE_METADATA` set), the plugin is inert.

## Uninstall

```sh
dsh plugin --profile tui remove herdr-dsh
dsh plugin --profile headless remove herdr-dsh
```

## License

MIT
