# dsh-workflow-model-guard

[![test](https://github.com/Rayzenchen/dsh-workflow-model-guard/actions/workflows/test.yml/badge.svg)](https://github.com/Rayzenchen/dsh-workflow-model-guard/actions/workflows/test.yml)

> **Workflow subagent model guard** · [中文](README.md)

Makes the subagent model-selection allow-list govern the `workflow` tool too.

A DeepSeek Harness (`dsh`) plugin. Host-only bundle: no client code, no UI. Compatible DSH version: **`0.3.0-rc.2`** (`engines.dsh: ^0.3.0-rc.2`).

> 0.3.0-rc.2 adaptation: the allow-list comes from the live Host setting `subagentModelSelection.allowedRoutes()`. When subagent model selection is disabled (or the service is absent), an explicit route is allowed only when it equals the parent Agent's current route (`agent.model.current()`), never as an unrestricted allow.

---

## The hole

DSH has two "parent delegates to a child" paths, and only one of them is policed:

| | Path A: the `subagent` tool | Path B: the `workflow` tool's `agent()` |
|---|---|---|
| Who implements it | `@deepseek-ai/dsh-tool-subagent` | `@deepseek-ai/dsh-workflow-ptc` |
| Allow-list | **yes** — `child LLM route "P/M" is not allowed by the current subagent model selection setting` | **no** policy check anywhere in between |
| Failure shape | throws, the model sees it | `agent()` resolves to `null`, `parallel()`/`pipeline()` turn that into a `null` item, and the run still reports `completed` |

One bad route therefore used to be able to kill a hundred children silently, while the allow-list that
would have caught it never saw the call.

## Two layers

| Layer | Extension point | What it does |
|---|---|---|
| Soft | `ctx.systemPrompt.section({ text })` | While the `workflow` tool *and* `list_subagent_models` are actually visible to the agent being assembled, adds a short instruction: check the live route list first, choose only from it, and omit `provider`/`model` when unsure. Includes the live allowed routes (or the parent Agent's current route when selection is disabled). The section's text is a function, so a composition without the workflow tool pays nothing. |
| Hard | `tools/pre-execute` (waterfall) | On `exec.name === 'workflow'`, tokenizes the script (strings, template literals, comments and regex literals are recognised, so prose mentioning `provider: 'x'` is never read as code) and reads the `provider`/`model` object properties. An off-list literal route (or, when selection is disabled, a route other than the parent route) is denied with a reason that names it, lists the allowed routes or parent route, and gives the two ways to fix the script. |

The allow-list authority is the same one path A reads on every call: the live Host setting
`ctx.get('subagentModelSelection')?.allowedRoutes()`. `undefined` means selection is disabled or the
setting service is absent — not an unrestricted allow: path A then accepts an explicit route only
when it equals the parent Agent's current provider/model. This plugin reads that route through
`agent.model.current()` (with a defensive `agent.options` fallback), the same shape path A's
`parentAgentOptionsForDelegation()` uses. A throwing `allowedRoutes()` (e.g. an enabled but invalid
list) is "unreadable": fail-open by default, deny with `denyWhenPolicyUnreadable: true`. The same
applies when selection is disabled and the parent route cannot be read.

## What the hard layer honestly is

**A heuristic, not a guarantee.** The script is JavaScript; routes can be computed at runtime, and no
static reader can be complete. It never evaluates the script. A denial is issued only when a literal is
*provably* outside the allow-list (or when a deployment opts into strictness for unresolved routes):

| Case | Behaviour |
|---|---|
| `agent(p, { provider: 'a', model: 'b' })`, both literals | exact verdict |
| only one half, matching no allowed route | provable violation → deny |
| only one half that matches some route | unknown (the other half is inherited) |
| value is a variable, `${}` template, or conditional | unknown |
| route passed in from outside the script (`args`) | invisible |

Unknown cases follow `unresolvedRoute` (`allow` by default — catch only what can be proven).

When selection is disabled or the service is absent, the hard layer switches to path A's
"parent route only" rule: both literal halves must equal `agent.model.current()`; a single half equal
to the parent's half is allowed because the other half is inherited. If the parent route cannot be
read, the policy is unreadable and `denyWhenPolicyUnreadable` applies.

## Install

From GitHub, in **Settings → Plugins** use the install spec:

```
github:Rayzenchen/dsh-workflow-model-guard
```

If the plugin is already installed from this checkout with a `link:` dependency, do **not** install the
GitHub copy as well. For local development, add it to a profile's `dsh.profile.bundles` and
`dependencies` as `link:/absolute/path/to/dsh-workflow-model-guard-plugin`, then run `pnpm install` in
the profile, and restart DSH (Host-side code is loaded at boot).

Note that the allow-list itself lives in the official subagent plugin: **Settings → Subagents → allowed
models**. This plugin only extends where that list is enforced.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch for both layers. |
| `toolName` | `workflow` | The tool to police. |
| `discoveryToolName` | `list_subagent_models` | The discovery tool path A registers. |
| `injectGuidance` | `true` | Soft layer. |
| `enforceRoutes` | `true` | Hard layer. |
| `unresolvedRoute` | `allow` | What to do when a route cannot be read statically: `allow` / `deny` / `ask`. |
| `denyWhenPolicyUnreadable` | `false` | Deny when the route policy cannot be read (a throwing `allowedRoutes()`, or a disabled setting whose parent route cannot be read). Default: step aside. |

Configuration fails loudly: unknown keys, wrong types and out-of-range enum values are reported at load
time rather than silently ignored.

## Known limits

- It only sees routes the model *wrote into the script*. An inherited route (no `provider`/`model`) always
  passes — it never went through a policy in the first place.
- The complete fix belongs in the workflow engine (`ctx.workflowEngine.startChild`), where the *evaluated*
  final route is available. This plugin deliberately does not take over the engine's run lifecycle.
- Depends on internal shapes (`tools/pre-execute` decisions, `ctx.tools.get(name, agent)`,
  `subagentModelSelection.allowedRoutes()`, `agent.model.current()` / `agent.options`). Re-run the
  self-test and check those with Inspect after every DSH upgrade.
- `reasoning_effort` is not covered: the workflow engine currently rejects that option outright.

## Compatibility

Targets **DSH `0.3.0-rc.2`** (`engines.dsh: ^0.3.0-rc.2`; macOS desktop profile). The API contract was
checked against the installed 0.3.0-rc.2 source/types; the offline self-tests do not replace a
live-session verification after installation.

## Tests

```bash
node --check index.js
node tools/self-test.mjs        # 85 checks: scanner, verdicts, live route policy, both layers
node tools/deny-equivalence.mjs # renders the denial reason
```

[VERIFICATION.md](VERIFICATION.md) records the live checks and their raw output.

## License

MIT © 2026 Rayzenchen — see [LICENSE](LICENSE).
