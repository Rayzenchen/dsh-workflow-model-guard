/**
 * Host half of `@local/dsh-workflow-model-guard`.
 *
 * Purpose: extend the "subagent model selection" allow-list — the Settings
 * list that governs which LLM routes a parent Agent may hand to a child — to
 * the SECOND delegation path a parent has: the `workflow` tool's `agent()`
 * hook.
 *
 * ## The hole this closes (reproduced, not inferred)
 *
 * DSH has two layer-0 "parent delegates to child" paths, and only one of them
 * is policed:
 *
 *   - path A, the `subagent` tool. `@deepseek-ai/dsh-tool-subagent` reads the
 *     live Host setting `ctx.get('subagentModelSelection')?.allowedRoutes()`,
 *     hands the same list to `list_subagent_models`, and calls
 *     `assertAllowedModelSelection` before the child is created. An off-list route dies with
 *     `child LLM route "P/M" is not allowed for this Session`.
 *   - path B, the `workflow` tool. `@deepseek-ai/dsh-workflow-ptc` runs the
 *     script in a confined Node process; its `agent(prompt, {provider, model})`
 *     hook forwards `provider`/`model` through `startChild()` →
 *     `ctx.subagents.start(provider, { agentOptions })` with **no policy check
 *     anywhere in between**. Grepping `allowedModels` / `modelSelectionPolicy`
 *     / `not allowed for this Session` across `dsh-workflow-ptc` and
 *     `dsh-tool-workflow` returns nothing.
 *
 * Path B is also the path that *fails quietly*: a child that cannot start or
 * cannot answer resolves `agent()` to `null`, and `parallel()`/`pipeline()`
 * turn that `null` into a per-item `null`. A run that names an unavailable
 * route therefore reports `completed` with N null results — the failure mode
 * that let one bad route silently kill a hundred children.
 *
 * Verified in this workspace before the plugin existed:
 *
 *   subagent(provider: 'deepseek-official', model: 'deepseek-flash')
 *     → Error: child LLM route "deepseek-official/deepseek-flash" is not allowed for this Session
 *   workflow: agent('…', { provider: 'deepseek-official', model: 'deepseek-flash' })
 *     → workflow "route-probe-gap" completed (1 agent). { "got": "null — child failed WITHOUT a policy error" }
 *
 * ## The two layers
 *
 * Soft — a system-prompt section. `systemPrompt.section({ text })` accepts a
 * *function* of the assembly context (`{ agent, scope, signal }`), and
 * `renderPrompt` drops every section that renders to `''`. That makes the
 * "only when the workflow tool is actually mounted" requirement free: the
 * section returns text only when `ctx.tools.get('workflow', agent)` resolves
 * for the agent being assembled, so a composition without the workflow tool
 * pays nothing — not one character, not one lookup after the first.
 *
 * Hard — `tools/pre-execute`. A waterfall listener on the tool-call gate; it
 * inspects `exec.name === 'workflow'`, statically reads the routes the script
 * asks for, and returns `{ kind: 'deny', reason }` when one of them is not in
 * the current policy. The reason names the offending route, lists the
 * allowed routes (or the parent route when selection is disabled), and gives the two ways out, because a denial the model
 * cannot act on is just a stall.
 *
 * ## What the hard layer honestly is, and is not
 *
 * It is a *heuristic*. The script is JavaScript; routes may be computed at
 * runtime, and no static reader can be complete. This plugin does not pretend
 * to evaluate the script: it tokenizes it (strings, template literals,
 * comments and regex literals are recognised so their contents are never
 * mistaken for code) and reads `provider` / `model` properties of object
 * literals. That catches the shape that caused the incident — a literal route
 * written into the script — and it is sound in the direction that matters:
 * a denial is only issued when a literal is *provably* outside the allow-list,
 * or when the deployment explicitly opted into strictness for unresolved
 * routes (`unresolvedRoute: 'deny' | 'ask'`). A route assembled at runtime
 * from variables is invisible to it, and the README says so.
 *
 * ## Where the allowed list comes from
 *
 * The authority is the same one path A uses: the live Host setting service
 * `ctx.get('subagentModelSelection')?.allowedRoutes()`. It returns the
 * authorized `{ provider, model }` routes, or `undefined` when subagent model
 * selection is disabled or its service is absent. Path A treats `undefined` as
 * "only the parent Agent's current route may be chosen explicitly"; this plugin
 * mirrors that: when the list is absent, an explicit route must equal the
 * parent route read through `agent.model.current()` (with `agent.options` as a
 * defensive fallback), the same shape `parentAgentOptionsForDelegation()` uses.
 *
 * If `allowedRoutes()` throws — for example an enabled list that is empty or
 * malformed — the policy is "unreadable". By default the guard steps aside
 * and logs the reason; `denyWhenPolicyUnreadable: true` makes it deny. The same
 * applies when selection is disabled and the parent route cannot be read.
 *
 * ## Why this file imports nothing
 *
 * A profile bundle is symlinked into the profile from this workspace, so Node
 * resolves the plugin's own bare imports from the workspace upward — where no
 * `@deepseek-ai/*` package exists (the profile's `node_modules` holds only the
 * `@local/*` links). A bare import of a shipped package would therefore fail
 * to load at runtime. Nothing here needs one: the only shape this plugin
 * *produces* is the `tools/pre-execute` decision object, and the only ones it
 * *consumes* are plain data (`exec.name`, `exec.arguments`, `exec.agent`,
 * `ctx.tools.get`, `agent.model.current()`, `agent.options`,
 * `ctx.get('subagentModelSelection').allowedRoutes()`, `ctx.systemPrompt.section`),
 * all reached through the live context.
 *
 * `Config` is a Standard Schema object — the interface cordis's `resolveConfig`
 * actually calls (`Config['~standard'].validate(value)`, synchronous,
 * `{ value }` or `{ issues }`). It is deliberately NOT a Schemastery graph, so
 * DSH's config-schema projector reports this row's schema as `unsupported`; the
 * only effect is that the Settings UI renders no generated form for these
 * knobs. They are still read from `cordis.patch.yml` and validated fail-loud
 * below.
 *
 * ## Failure discipline
 *
 * Nothing in this plugin may take the profile down or wedge a Session. Every
 * read that can throw (a missing service, a throwing `allowedRoutes()`, a
 * parent route that cannot be read, a hostile `exec.arguments`) is caught; an
 * unreadable policy degrades to "not governed" (silent apart from a warning) by
 * default. A setting that is merely disabled is not unreadable: it allows an
 * explicit route only when it equals the parent Agent route. The
 * `denyWhenPolicyUnreadable` option flips the unreadable default to a denial.
 */

/** Cordis plugin name; also the Loader row id in `cordis.patch.yml`. */
export const name = 'dsh-workflow-model-guard'

/**
 * The two services this plugin registers against. Without a tool registry
 * there is nothing to gate, and without the prompt registry there is nothing
 * to advise, so the plugin stays inactive rather than half-alive. Everything
 * else (`subagentModelSelection`, the caller Agent) is read optionally.
 */
export const inject = ['tools', 'systemPrompt']

/** Producer label used in log lines. */
const LOG = name

/** Host service that owns the live subagent model-selection setting. */
const MODEL_SELECTION_SERVICE = 'subagentModelSelection'

/** Marker: the setting is disabled or absent, so only the parent route is allowed. */
const PARENT_ONLY = 'parent-only'

/** Marker: a route authority exists but could not be read. */
const UNREADABLE = 'unreadable'

/** Standard Schema interface key, read by cordis `resolveConfig`. */
const STANDARD_SCHEMA = '~standard'

/** The object properties the static scanner treats as a requested route. */
const ROUTE_KEYS = ['provider', 'model']

/** How many characters of the offending source to quote back in a denial. */
const SNIPPET_MAX_CHARS = 60

/** Placement of the guidance section: immediately after the workflow tool's own section. */
const WORKFLOW_SECTION_FALLBACK_ORDER = 2601

/**
 * The tunable surface, with the default each field falls back to when the
 * row's `config` omits it. `kind` selects the check; `min` is the inclusive
 * lower bound for the numeric kinds; `values` is the closed set for `enum`.
 */
const FIELDS = {
  /** Master switch: `false` removes both layers without unloading the row. */
  enabled: { kind: 'boolean', fallback: true },
  /** The workflow tool's registered name (its own config calls it `toolName`). */
  toolName: { kind: 'string', fallback: 'workflow' },
  /** The discovery tool path A registers; the guidance only claims it exists when it is visible. */
  discoveryToolName: { kind: 'string', fallback: 'list_subagent_models' },
  /** Soft layer: advise the model before it writes a script. */
  injectGuidance: { kind: 'boolean', fallback: true },
  /** Hard layer: deny a workflow call whose script asks for an off-list route. */
  enforceRoutes: { kind: 'boolean', fallback: true },
  /**
   * What to do when a route cannot be read statically: a non-literal value, a
   * template with substitutions, or only one half of the pair. `allow` keeps
   * the plugin to provable violations; `deny`/`ask` make it strict at the cost
   * of flagging scripts whose routes are legitimately computed.
   */
  unresolvedRoute: { kind: 'enum', fallback: 'allow', values: ['allow', 'deny', 'ask'] },
  /**
   * Whether an unreadable policy (a throwing `allowedRoutes()`, or a disabled
   * setting whose parent route cannot be read) is treated as a denial. Off by
   * default: an unreadable policy means the plugin cannot know, and guessing
   * "deny" would break sessions the plugin cannot see into.
   */
  denyWhenPolicyUnreadable: { kind: 'boolean', fallback: false },
}

/** Field names, for the unknown-key check. */
const FIELD_NAMES = new Set(Object.keys(FIELDS))

/**
 * Validate one row's `config` against {@link FIELDS}, applying every default.
 *
 * Fail-loud, per the Harness convention: an unknown key or a wrongly typed
 * value is reported as an issue rather than silently ignored, because a typo in
 * `cordis.patch.yml` that quietly does nothing is the expensive failure.
 * @param input - the row's raw `config` value, possibly `undefined`.
 * @returns `{ value }` with every field defaulted, or `{ issues }`.
 */
function validateConfig(input) {
  const raw = input === undefined || input === null ? {} : input
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { issues: [{ message: 'config must be a mapping', path: [] }] }
  }
  const issues = []
  for (const key of Object.keys(raw)) {
    if (!FIELD_NAMES.has(key)) issues.push({ message: `unknown config key "${key}"`, path: [key] })
  }
  const value = {}
  for (const [key, spec] of Object.entries(FIELDS)) {
    const given = Object.hasOwn(raw, key) ? raw[key] : spec.fallback
    if (spec.kind === 'boolean') {
      if (typeof given !== 'boolean') issues.push({ message: `\`${key}\` must be a boolean`, path: [key] })
      else value[key] = given
      continue
    }
    if (spec.kind === 'string') {
      if (typeof given !== 'string' || given.length === 0) issues.push({ message: `\`${key}\` must be a non-empty string`, path: [key] })
      else value[key] = given
      continue
    }
    if (spec.kind === 'enum') {
      if (!spec.values.includes(given)) issues.push({ message: `\`${key}\` must be one of ${spec.values.join(' | ')}`, path: [key] })
      else value[key] = given
      continue
    }
    issues.push({ message: `\`${key}\` has an unsupported kind`, path: [key] })
  }
  return issues.length > 0 ? { issues } : { value }
}

/** The row's Config, in the Standard Schema shape cordis reads. */
export const Config = {
  [STANDARD_SCHEMA]: {
    version: 1,
    vendor: 'dsh-workflow-model-guard',
    validate: validateConfig,
  },
}

// #region reading the subagent route policy

/** Normalize one route list to detached `{provider, model}` pairs. */
function normalizeRoutes(routes) {
  const out = []
  for (const route of routes) {
    if (route === null || typeof route !== 'object') continue
    const { provider, model } = route
    if (typeof provider !== 'string' || provider.length === 0) continue
    if (typeof model !== 'string' || model.length === 0) continue
    out.push({ provider, model })
  }
  return out
}

/** Whether a value is a usable provider/model pair. */
function asRoute(value) {
  if (value === null || typeof value !== 'object') return undefined
  const provider = value.provider
  const model = value.model
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model }
}

/** Warn once per owner (an Agent or the plugin context). */
function warnOnce(seen, owner, ctx, message) {
  const key = owner !== null && (typeof owner === 'object' || typeof owner === 'function') ? owner : ctx
  if (key !== null && (typeof key === 'object' || typeof key === 'function')) {
    if (seen.has(key)) return
    seen.add(key)
  }
  ctx.logger?.warn?.(`${LOG}: ${message}`)
}

/** Contexts already warned about a missing subagentModelSelection service. */
const warnedMissingAuthority = new WeakSet()

/**
 * Agents already warned that agent.model.current() had to be replaced by the
 * defensive agent.options fallback.
 */
const warnedParentRouteFallback = new WeakSet()

/** Agents already warned that no parent Agent route could be read. */
const warnedParentRouteUnavailable = new WeakSet()

/** Contexts already warned that the service's allowedRoutes method is unusable. */
const warnedServiceShape = new WeakSet()

/**
 * Read the live subagent route policy exactly the way path A reads it.
 *
 * `ctx.get('subagentModelSelection')?.allowedRoutes()` returns the authorized
 * routes, or `undefined` when the setting is disabled or its service is absent.
 * Path A treats that `undefined` as "only the parent Agent's current route may
 * be chosen explicitly" — so this function reports `PARENT_ONLY`, never a
 * blanket allow. A throwing `allowedRoutes()` (for example
 * INVALID_MODEL_SELECTION_SETTINGS for an enabled but empty/invalid list) is
 * reported as `UNREADABLE` for `denyWhenPolicyUnreadable` to decide.
 *
 * @param ctx - plugin context.
 * @returns the allowed routes, `PARENT_ONLY`, or `UNREADABLE`.
 */
function readAllowedRoutes(ctx) {
  let service
  try {
    service = ctx.get(MODEL_SELECTION_SERVICE)
  } catch (error) {
    ctx.logger?.warn?.(`${LOG}: reading the ${MODEL_SELECTION_SERVICE} service failed: ${String(error)}`)
    return UNREADABLE
  }

  if (service === undefined) {
    warnOnce(warnedMissingAuthority, ctx, ctx,
      `${MODEL_SELECTION_SERVICE} is absent; subagent model selection is disabled, so explicit workflow routes are limited to the parent Agent route`)
    return PARENT_ONLY
  }
  if (typeof service.allowedRoutes !== 'function') {
    warnOnce(warnedServiceShape, ctx, ctx,
      `${MODEL_SELECTION_SERVICE}.allowedRoutes() is unavailable; the subagent route policy is unreadable`)
    return UNREADABLE
  }
  try {
    const routes = service.allowedRoutes()
    if (routes === undefined) return PARENT_ONLY
    if (!Array.isArray(routes)) {
      warnOnce(warnedServiceShape, ctx, ctx,
        `${MODEL_SELECTION_SERVICE}.allowedRoutes() returned a non-array value; the subagent route policy is unreadable`)
      return UNREADABLE
    }
    return normalizeRoutes(routes)
  } catch (error) {
    ctx.logger?.warn?.(`${LOG}: reading ${MODEL_SELECTION_SERVICE}.allowedRoutes() failed: ${String(error)}`)
    return UNREADABLE
  }
}

/**
 * Read the parent Agent's current route the way path A's
 * `parentAgentOptionsForDelegation()` does: `agent.model.current()` is the
 * authority, with `agent.options` as a defensive fallback when that handle is
 * unavailable. No DSH package is imported: every field is read optionally and
 * behind try/catch, and both degradation paths leave one warning per Agent.
 *
 * @param ctx - plugin context (for logging).
 * @param agent - the calling Agent, when there is one.
 * @returns `{ provider, model }`, or undefined when the parent route is unknown.
 */
function readParentRoute(ctx, agent) {
  if (agent === null || agent === undefined) {
    warnOnce(warnedParentRouteUnavailable, ctx, ctx,
      'no calling Agent is available; cannot read the parent Agent route, so explicit workflow routes cannot be verified')
    return undefined
  }
  let modelError
  try {
    if (typeof agent.model?.current === 'function') {
      const current = asRoute(agent.model.current())
      if (current !== undefined) return current
    }
  } catch (error) {
    modelError = error
  }
  let optionRoute
  let optionError
  try {
    optionRoute = asRoute(agent.options)
  } catch (error) {
    optionError = error
  }
  if (optionRoute !== undefined) {
    const why = modelError !== undefined
      ? `agent.model.current() failed (${String(modelError)})`
      : 'agent.model.current() returned no complete route'
    warnOnce(warnedParentRouteFallback, agent, ctx, `${why}; using agent.options for the parent Agent route`)
    return optionRoute
  }
  const details = [modelError, optionError]
    .filter((error) => error !== undefined)
    .map((error) => String(error))
  warnOnce(warnedParentRouteUnavailable, agent, ctx,
    `could not read the parent Agent route from agent.model.current() or agent.options${details.length > 0 ? ` (${details.join('; ')})` : ''}; explicit workflow routes cannot be verified`)
  return undefined
}

/**
 * Resolve the complete policy for the gate and the guidance section.
 *
 * @returns `{ kind: 'list', routes }`, `{ kind: PARENT_ONLY, route }`, or
 *   `{ kind: UNREADABLE }`. A disabled setting whose parent route cannot be
 *   read is unreadable too, so `denyWhenPolicyUnreadable` governs it uniformly.
 */
function readRoutePolicy(ctx, agent) {
  const allowed = readAllowedRoutes(ctx)
  if (allowed === UNREADABLE) return { kind: UNREADABLE }
  if (allowed === PARENT_ONLY) {
    const route = readParentRoute(ctx, agent)
    if (route === undefined) return { kind: UNREADABLE }
    return { kind: PARENT_ONLY, route }
  }
  return { kind: 'list', routes: allowed }
}

/** Render a route list for a model-facing message. */
function renderRoutes(routes) {
  return routes.map((route) => `- ${route.provider}/${route.model}`).join('\n')
}

/** Whether one provider/model pair is exactly an allowed route. */
function isAllowedPair(routes, provider, model) {
  return routes.some((route) => route.provider === provider && route.model === model)
}

// #endregion

// #region static route extraction

/** Whether a character can start a JavaScript identifier. */
function isIdentStart(char) {
  return char !== undefined && /[A-Za-z_$]/.test(char)
}

/** Whether a character can continue a JavaScript identifier. */
function isIdentPart(char) {
  return char !== undefined && /[A-Za-z0-9_$]/.test(char)
}

/** 1-based line number of one source offset. */
function lineOf(source, index) {
  let line = 1
  for (let i = 0; i < index && i < source.length; i++) if (source[i] === '\n') line += 1
  return line
}

/** Collapse one source slice to a single-line, length-bounded snippet. */
function snippetOf(source, start, end) {
  const text = source.slice(start, Math.min(end, start + SNIPPET_MAX_CHARS * 2)).replace(/\s+/g, ' ').trim()
  return text.length <= SNIPPET_MAX_CHARS ? text : `${text.slice(0, SNIPPET_MAX_CHARS - 1)}…`
}

/**
 * Read a quoted string literal starting at its opening quote.
 * @returns `{ end, value, literal }`; `literal` is false when the literal is
 *   unterminated or contains an escape, because decoding escapes is not worth
 *   the risk of mis-reading a route id.
 */
function readQuoted(source, start, quote) {
  let i = start + 1
  let escaped = false
  while (i < source.length) {
    const char = source[i]
    if (char === '\\') {
      escaped = true
      i += 2
      continue
    }
    if (char === quote) {
      return { end: i + 1, value: escaped ? '' : source.slice(start + 1, i), literal: !escaped }
    }
    if (char === '\n') return { end: i, value: '', literal: false }
    i += 1
  }
  return { end: i, value: '', literal: false }
}

/**
 * Read a template literal starting at its opening backtick, stepping over any
 * `${…}` substitution (including nested strings and templates) so the closing
 * backtick is found correctly. A template with substitutions is not a literal.
 */
function readTemplate(source, start) {
  let i = start + 1
  let substituted = false
  while (i < source.length) {
    const char = source[i]
    if (char === '\\') {
      i += 2
      continue
    }
    if (char === '`') {
      return substituted
        ? { end: i + 1, value: '', literal: false }
        : { end: i + 1, value: source.slice(start + 1, i), literal: true }
    }
    if (char === '$' && source[i + 1] === '{') {
      substituted = true
      i += 2
      let depth = 1
      while (i < source.length && depth > 0) {
        const inner = source[i]
        if (inner === '\\') {
          i += 2
          continue
        }
        if (inner === '"' || inner === "'") {
          i = readQuoted(source, i, inner).end
          continue
        }
        if (inner === '`') {
          i = readTemplate(source, i).end
          continue
        }
        if (inner === '{') depth += 1
        else if (inner === '}') depth -= 1
        i += 1
      }
      continue
    }
    i += 1
  }
  return { end: i, value: '', literal: false }
}

/** Read a regular-expression literal starting at its opening slash. */
function readRegex(source, start) {
  let i = start + 1
  let inClass = false
  while (i < source.length) {
    const char = source[i]
    if (char === '\\') {
      i += 2
      continue
    }
    if (char === '\n') return i
    if (char === '[') inClass = true
    else if (char === ']') inClass = false
    else if (char === '/' && !inClass) return i + 1
    i += 1
  }
  return i
}

/** Whether a `/` at this position starts a regex literal rather than a division. */
function regexAllowed(lastToken) {
  if (lastToken === '') return true
  if (lastToken === ')' || lastToken === ']' || lastToken === '}') return false
  if (lastToken === 'string' || lastToken === 'regex') return false
  if (/^[A-Za-z0-9_$]+$/.test(lastToken)) return false
  return true
}

/**
 * Statically collect every `provider` / `model` object property in a script.
 *
 * The script is never evaluated. Strings, template literals, comments and
 * regex literals are skipped as such, so prose that merely *mentions*
 * `provider: 'x'` is not read as a route. Every object literal is a candidate
 * — a route table the script builds before calling `agent()` is a requested
 * route too.
 *
 * @param source - the workflow script body.
 * @returns `{ props, start }` per object literal that named a route property,
 *   where each property is `{ key, value, line, snippet }` and `value` is
 *   `undefined` when the value is not a plain string literal.
 */
function scanRouteProperties(source) {
  const candidates = []
  const stack = []
  let i = 0
  let lastToken = ''

  const push = (prop) => {
    const top = stack[stack.length - 1]
    if (top !== undefined) top.props.push(prop)
  }

  while (i < source.length) {
    const char = source[i]

    if (char === '/' && source[i + 1] === '/') {
      const newline = source.indexOf('\n', i)
      i = newline === -1 ? source.length : newline + 1
      continue
    }
    if (char === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      i = close === -1 ? source.length : close + 2
      continue
    }
    if (char === '"' || char === "'") {
      i = readQuoted(source, i, char).end
      lastToken = 'string'
      continue
    }
    if (char === '`') {
      i = readTemplate(source, i).end
      lastToken = 'string'
      continue
    }
    if (char === '/' && regexAllowed(lastToken)) {
      i = readRegex(source, i)
      lastToken = 'regex'
      continue
    }
    if (char === '{') {
      stack.push({ props: [], start: i })
      lastToken = '{'
      i += 1
      continue
    }
    if (char === '}') {
      const object = stack.pop()
      if (object !== undefined && object.props.length > 0) candidates.push(object)
      lastToken = '}'
      i += 1
      continue
    }
    if (isIdentStart(char)) {
      const start = i
      while (i < source.length && isIdentPart(source[i])) i += 1
      const word = source.slice(start, i)
      if (stack.length > 0 && ROUTE_KEYS.includes(word)) {
        const afterWord = i
        while (i < source.length && /\s/.test(source[i])) i += 1
        if (source[i] === ':' && source[i + 1] !== ':') {
          i += 1
          while (i < source.length && /\s/.test(source[i])) i += 1
          const valueChar = source[i]
          if (valueChar === '"' || valueChar === "'" || valueChar === '`') {
            const read = valueChar === '`' ? readTemplate(source, i) : readQuoted(source, i, valueChar)
            let after = read.end
            while (after < source.length && /\s/.test(source[after])) after += 1
            // Only object-property syntax counts: `provider: 'x'` followed by `,` or `}`.
            if (source[after] === ',' || source[after] === '}') {
              push({
                key: word,
                value: read.literal ? read.value : undefined,
                line: lineOf(source, start),
                snippet: snippetOf(source, start, read.end),
              })
            }
            i = read.end
            lastToken = 'string'
            continue
          }
          // A non-literal value: recorded as unresolved, never guessed — except
          // when the value cannot be a route at all (`{…}`/`[…]`), which is how
          // a structured-output schema's own `provider` property reads.
          if (source[i] !== '{' && source[i] !== '[') {
            push({
              key: word,
              value: undefined,
              line: lineOf(source, start),
              snippet: snippetOf(source, start, Math.min(source.length, i + 40)),
            })
          }
          lastToken = word
          continue
        }
        i = afterWord
      }
      lastToken = word
      continue
    }
    if (!/\s/.test(char)) lastToken = char
    i += 1
  }

  return candidates
}

/**
 * Judge one object literal's route properties against the allowed list.
 *
 * Soundness rule: a denial needs proof. A literal half that matches no allowed
 * route proves the effective route cannot be allowed, whatever the other half
 * turns out to be. Anything else — a missing half, a computed value, a
 * template with substitutions — is `unknown` and is left to
 * `unresolvedRoute`.
 *
 * @param candidate - one scanned object literal.
 * @param allowed - the current allowed routes.
 * @returns `{ verdict: 'ok' | 'violation' | 'unknown', route?, why?, line?, snippet? }`.
 */
function candidateLabel(provider, model) {
  return provider !== undefined && model !== undefined
    ? `${provider}/${model}`
    : provider !== undefined
      ? `${provider}/<inherited model>`
      : model !== undefined
        ? `<inherited provider>/${model}`
        : '(route not readable statically)'
}

function judgeCandidate(candidate, allowed) {
  const providerProp = candidate.props.find((prop) => prop.key === 'provider')
  const modelProp = candidate.props.find((prop) => prop.key === 'model')
  const provider = providerProp?.value
  const model = modelProp?.value
  const label = candidateLabel(provider, model)

  if (provider !== undefined && !allowed.some((route) => route.provider === provider)) {
    return { verdict: 'violation', route: label, why: `provider "${provider}" is not in the allowed list`, line: providerProp.line, snippet: providerProp.snippet }
  }
  if (model !== undefined && !allowed.some((route) => route.model === model)) {
    return { verdict: 'violation', route: label, why: `model "${model}" is not in the allowed list`, line: modelProp.line, snippet: modelProp.snippet }
  }
  if (provider !== undefined && model !== undefined) {
    if (isAllowedPair(allowed, provider, model)) return { verdict: 'ok' }
    // Both halves may each appear somewhere in a multi-provider / multi-model
    // list without forming an allowed pair. Path A requires the exact pair.
    return { verdict: 'violation', route: label, why: 'the provider/model pair is not in the allowed list', line: providerProp.line, snippet: providerProp.snippet }
  }
  const half = providerProp ?? modelProp
  return {
    verdict: 'unknown',
    route: label,
    why: half === undefined
      ? 'the route could not be read statically'
      : `only \`${half.key}\` was given (${half.snippet}); the effective route also depends on the parent Agent`,
    line: half?.line,
    snippet: half?.snippet,
  }
}

/**
 * Judge one object literal against the parent-only policy used when subagent
 * model selection is disabled or its service is absent. Path A accepts an
 * explicit route only when it exactly equals the parent Agent's current
 * provider/model. A single literal half equal to the parent's half is enough
 * for `ok` because the other half is inherited; a non-literal value stays
 * `unknown` for `unresolvedRoute`.
 *
 * @param candidate - one scanned object literal.
 * @param parent - the parent Agent's current `{ provider, model }`.
 */
function judgeParentOnlyCandidate(candidate, parent) {
  const providerProp = candidate.props.find((prop) => prop.key === 'provider')
  const modelProp = candidate.props.find((prop) => prop.key === 'model')
  const provider = providerProp?.value
  const model = modelProp?.value
  const label = candidateLabel(provider, model)

  if (provider !== undefined && provider !== parent.provider) {
    return {
      verdict: 'violation',
      route: label,
      why: `provider "${provider}" is not the parent Agent's current provider "${parent.provider}" (subagent model selection is disabled)`,
      line: providerProp.line,
      snippet: providerProp.snippet,
    }
  }
  if (model !== undefined && model !== parent.model) {
    return {
      verdict: 'violation',
      route: label,
      why: `model "${model}" is not the parent Agent's current model "${parent.model}" (subagent model selection is disabled)`,
      line: modelProp.line,
      snippet: modelProp.snippet,
    }
  }
  const unresolved = [providerProp, modelProp].filter((prop) => prop !== undefined && prop.value === undefined)
  if (unresolved.length > 0) {
    const first = unresolved[0]
    return {
      verdict: 'unknown',
      route: label,
      why: `\`${first.key}\` is not a plain string literal, so the route cannot be verified against the parent Agent's current route`,
      line: first.line,
      snippet: first.snippet,
    }
  }
  return { verdict: 'ok' }
}

// #endregion

// #region model-facing text

/**
 * The soft layer's text. Rendered per request, and only for an Agent that can
 * actually see both tools, so an Agent without the workflow tool pays nothing.
 */
function guidanceText(config, routes) {
  return [
    `Workflow subagent model selection: this Session restricts which LLM routes a child agent may be given (the same list the \`${config.discoveryToolName}\` tool reports).`,
    `Before you pass \`provider\` or \`model\` to a workflow \`agent()\` call, call \`${config.discoveryToolName}\` and choose only from the routes it returns — a route outside this list is rejected before the run starts, and a route that is merely unavailable fails silently as \`null\` instead of raising.`,
    `If you are unsure, omit both \`provider\` and \`model\`: the child then inherits the parent Agent route, which is always allowed.`,
    `Allowed routes for this Session:`,
    renderRoutes(routes),
  ].join('\n')
}

/**
 * The soft layer's text when subagent model selection is disabled (or its
 * service is absent): path A then allows an explicit route only when it equals
 * the parent Agent's current route.
 */
function parentOnlyGuidanceText(config, parent) {
  return [
    `Workflow subagent model selection: subagent model selection is disabled (no allowed list is configured), so the only explicit child route allowed is this parent Agent's current route (the same route the \`${config.discoveryToolName}\` tool reports).`,
    `Before you pass \`provider\` or \`model\` to a workflow \`agent()\` call, call \`${config.discoveryToolName}\` and use only that route — a different explicit route is rejected before the run starts.`,
    `If you are unsure, omit both \`provider\` and \`model\`: the child then inherits the parent Agent route, which is always allowed.`,
    `Parent Agent's current route (the only allowed explicit route):`,
    renderRoutes([parent]),
  ].join('\n')
}

/** The discovery-tool clause, omitted when that tool is not mounted for this Agent. */
function discoveryClause(config, suffix) {
  const toolName = config.discoveryToolName
  return typeof toolName === 'string' && toolName.length > 0 ? ` (call \`${toolName}\`${suffix})` : ''
}

/** The hard layer's reason: name the route, list the alternatives, give the two ways out. */
function denyReason(config, violations, allowed) {
  const lines = [
    'Blocked by the Session route policy: a workflow script may only hand a child agent a route from this Session\'s allowed list.',
    '',
    'Not allowed:',
  ]
  for (const violation of violations) {
    lines.push(`- ${violation.route} — ${violation.why}${violation.line === undefined ? '' : ` (line ${violation.line}: ${violation.snippet})`}`)
  }
  lines.push('', 'Allowed routes for this Session:', renderRoutes(allowed), '')
  lines.push('Two ways to fix this, then call the workflow tool again:')
  lines.push(`1. Use only a route from the list above${discoveryClause(config, " to see the live list and each model's reasoning efforts")}.`)
  lines.push('2. Omit `provider` and `model` from that `agent()` call — the child then inherits the parent Agent route, which is always allowed.')
  return lines.join('\n')
}

/** The hard layer's reason when selection is disabled and only the parent route is allowed. */
function parentOnlyDenyReason(config, violations, parent) {
  const lines = [
    'Blocked by the Session route policy: subagent model selection is disabled, so a workflow script may explicitly select only this parent Agent\'s current route.',
    '',
    'Not allowed:',
  ]
  for (const violation of violations) {
    lines.push(`- ${violation.route} — ${violation.why}${violation.line === undefined ? '' : ` (line ${violation.line}: ${violation.snippet})`}`)
  }
  lines.push('', 'Parent Agent\'s current route (the only allowed explicit route):', renderRoutes([parent]), '')
  lines.push('Two ways to fix this, then call the workflow tool again:')
  lines.push(`1. Use only that route${discoveryClause(config, ' to see the live parent Agent route')}.`)
  lines.push('2. Omit `provider` and `model` from that `agent()` call — the child then inherits the parent Agent route, which is always allowed.')
  return lines.join('\n')
}

/** The hard layer's reason for a route that could not be read statically. */
function unresolvedReason(config, unknown, allowed) {
  const lines = [
    'Blocked by the Session route policy: this workflow script names a child route that cannot be verified before the run starts, and this deployment asks for unresolved routes to be rejected (`unresolvedRoute`).',
    '',
    'Could not verify:',
  ]
  for (const item of unknown) {
    lines.push(`- ${item.route} — ${item.why}${item.line === undefined ? '' : ` (line ${item.line}: ${item.snippet})`}`)
  }
  lines.push('', 'Allowed routes for this Session:', renderRoutes(allowed), '')
  lines.push('Two ways to fix this, then call the workflow tool again:')
  lines.push(`1. Write the route as two plain string literals from the list above, so it is checkable${discoveryClause(config, ' for the live list')}.`)
  lines.push('2. Omit `provider` and `model` from that `agent()` call — the child then inherits the parent Agent route, which is always allowed.')
  return lines.join('\n')
}

/** The unresolved-route reason when selection is disabled and only the parent route is allowed. */
function parentOnlyUnresolvedReason(config, unknown, parent) {
  const lines = [
    'Blocked by the Session route policy: this workflow script names a child route that cannot be verified before the run starts, and this deployment asks for unresolved routes to be rejected (`unresolvedRoute`). Subagent model selection is disabled, so only this parent Agent\'s current route may be selected explicitly.',
    '',
    'Could not verify:',
  ]
  for (const item of unknown) {
    lines.push(`- ${item.route} — ${item.why}${item.line === undefined ? '' : ` (line ${item.line}: ${item.snippet})`}`)
  }
  lines.push('', 'Parent Agent\'s current route (the only allowed explicit route):', renderRoutes([parent]), '')
  lines.push('Two ways to fix this, then call the workflow tool again:')
  lines.push(`1. Write the parent route as two plain string literals, so it is checkable${discoveryClause(config, ' for the live parent Agent route')}.`)
  lines.push('2. Omit `provider` and `model` from that `agent()` call — the child then inherits the parent Agent route, which is always allowed.')
  return lines.join('\n')
}

// #endregion

/**
 * Install the two layers.
 * @param ctx - plugin context; listeners and sections are scoped to it and disposed with it.
 * @param config - the row's config, already validated and defaulted by {@link Config}.
 */
export function apply(ctx, config) {
  if (!config.enabled) return

  /** Resolve the placement of the guidance section, tolerating an older prompt registry. */
  function guidanceOrder() {
    try {
      const order = ctx.systemPrompt.getSectionOrder?.('TOOL_WORKFLOW')
      if (Number.isFinite(order)) return order + 1
    } catch (error) {
      ctx.logger?.warn?.(`${LOG}: resolving the TOOL_WORKFLOW section order failed: ${String(error)}`)
    }
    return WORKFLOW_SECTION_FALLBACK_ORDER
  }

  /** Whether one tool is callable by the given scope, per the registry's own view. */
  function toolVisible(toolName, agent) {
    try {
      return ctx.tools.get(toolName, agent) !== undefined
    } catch (error) {
      ctx.logger?.warn?.(`${LOG}: reading the tool registry for "${toolName}" failed: ${String(error)}`)
      return false
    }
  }

  if (config.injectGuidance) {
    // A function `text` is evaluated per assembly (every model request) and an
    // empty render is dropped, so the section costs nothing when the workflow
    // tool — or the discovery tool that gives the advice its meaning — is not
    // mounted for this Agent.
    ctx.systemPrompt.section({
      name: `tool:${config.toolName}:model-policy`,
      order: guidanceOrder(),
      text: (context) => {
        const agent = context?.agent ?? context?.scope
        if (!toolVisible(config.toolName, agent)) return ''
        if (!toolVisible(config.discoveryToolName, agent)) return ''
        const policy = readRoutePolicy(ctx, agent)
        if (policy.kind === 'list') return guidanceText(config, policy.routes)
        if (policy.kind === PARENT_ONLY) return parentOnlyGuidanceText(config, policy.route)
        return ''
      },
    })
  }

  if (config.enforceRoutes) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        if (exec?.name !== config.toolName) return await next()
        const script = exec.arguments?.script
        if (typeof script !== 'string' || script.length === 0) return await next()

        const agent = exec.agent
        const policy = readRoutePolicy(ctx, agent)
        if (policy.kind === UNREADABLE) {
          if (!config.denyWhenPolicyUnreadable) return await next()
          return {
            kind: 'deny',
            reason: [
              'Blocked by the Session route policy: the subagent model-selection route policy could not be read, and this deployment denies workflow delegation when the policy is unreadable (`denyWhenPolicyUnreadable`).',
              '',
              'This check denies the call before inspecting individual routes, so omitting `provider` and `model` does not bypass it. Fix the subagent model-selection setting (or make the parent Agent route readable), then call the workflow tool again.',
            ].join('\n'),
          }
        }

        const candidates = scanRouteProperties(script)
        const judged = policy.kind === 'list'
          ? candidates.map((candidate) => judgeCandidate(candidate, policy.routes))
          : candidates.map((candidate) => judgeParentOnlyCandidate(candidate, policy.route))
        const violations = judged.filter((item) => item.verdict === 'violation')
        const reasonConfig = toolVisible(config.discoveryToolName, agent) ? config : { ...config, discoveryToolName: undefined }
        if (violations.length > 0) {
          const reason = policy.kind === 'list'
            ? denyReason(reasonConfig, violations, policy.routes)
            : parentOnlyDenyReason(reasonConfig, violations, policy.route)
          return { kind: 'deny', reason }
        }

        const unknown = judged.filter((item) => item.verdict === 'unknown')
        if (unknown.length > 0 && config.unresolvedRoute !== 'allow') {
          const reason = policy.kind === 'list'
            ? unresolvedReason(reasonConfig, unknown, policy.routes)
            : parentOnlyUnresolvedReason(reasonConfig, unknown, policy.route)
          return config.unresolvedRoute === 'ask' ? { kind: 'ask', reason } : { kind: 'deny', reason }
        }
        return await next()
      } catch (error) {
        // Never wedge a Session on this plugin's own bug: report and step aside.
        ctx.logger?.warn?.(`${LOG}: workflow route check failed, allowing the call: ${String(error)}`)
        return await next()
      }
    })
  }
}

/**
 * Test surface for `tools/self-test.mjs`. Not part of the plugin contract — the
 * Loader reads only `name`, `inject`, `Config` and `apply` — but the static
 * scanner and the policy reader are the parts worth exercising without a live
 * Harness, so they are reachable from a plain `node tools/self-test.mjs`.
 */
export const __test = {
  validateConfig,
  normalizeRoutes,
  PARENT_ONLY,
  UNREADABLE,
  readAllowedRoutes,
  readParentRoute,
  readRoutePolicy,
  scanRouteProperties,
  judgeCandidate,
  judgeParentOnlyCandidate,
  guidanceText,
  parentOnlyGuidanceText,
  denyReason,
  parentOnlyDenyReason,
  unresolvedReason,
  parentOnlyUnresolvedReason,
}
