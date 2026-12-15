import { parse as parseYaml } from "yaml"
import { contentHash, fullContentHash } from "../hash.js"
import { isMachineAbsolutePath } from "../paths.js"
import { redactSecrets } from "../redact.js"
import { compilePattern, MAX_PATTERN_LENGTH } from "../regex.js"
import { estimateTokens, sanitizeTerminal } from "../text.js"
import type {
  ClosingStep,
  Factory,
  FactoryBudget,
  FactoryLayer,
  FactorySource,
  IntentRule,
  LintFinding,
  Predicate,
  RepoConfig,
  Requirement,
  Stage,
  StepInfo,
} from "../types.js"
import { PREDICATE_KINDS, STAGES } from "../types.js"

export interface ParseContext {
  config?: RepoConfig
  knownSkillIDs?: readonly string[]
  /** Harness name used in lint text. Default `"opencode"`. */
  harnessName?: string
}

export interface ParsedFile {
  frontmatter: Record<string, unknown>
  body: string
  hasFrontmatter: boolean
}

export function splitFrontmatter(fileText: string): ParsedFile {
  const normalized = fileText.replace(/^\uFEFF/, "")
  const lines = normalized.split(/\r?\n/)
  if (lines[0]?.trim() !== "---") {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false }
  }
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---")
  if (close === -1) {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false }
  }
  const source = lines.slice(1, close).join("\n")
  const body = lines.slice(close + 1).join("\n")
  try {
    const parsed = parseYaml(source)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { frontmatter: parsed as Record<string, unknown>, body, hasFrontmatter: true }
    }
    return { frontmatter: {}, body, hasFrontmatter: true }
  } catch {
    return { frontmatter: {}, body, hasFrontmatter: true }
  }
}

export function parseBodySections(body: string): {
  steps: StepInfo[]
  closingSteps: StepInfo[]
  hasSteps: boolean
  hasClosing: boolean
} {
  const lines = body.split(/\r?\n/)
  const steps: StepInfo[] = []
  const closingSteps: StepInfo[] = []
  let section: "none" | "steps" | "closing" = "none"
  let hasSteps = false
  let hasClosing = false
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      const title = (heading[1] ?? "").toLowerCase()
      if (title === "steps") {
        section = "steps"
        hasSteps = true
        continue
      }
      if (title === "closing steps") {
        section = "closing"
        hasClosing = true
        continue
      }
      section = "none"
      continue
    }
    if (section === "none") continue
    const item = /^\s*(\d+)[.)]\s+(.+?)\s*$/.exec(line)
    if (!item) continue
    const number = Number(item[1])
    const text = (item[2] ?? "").trim()
    if (!Number.isSafeInteger(number) || number < 1) continue
    if (section === "steps") steps.push({ number, text, section: "steps" })
    else closingSteps.push({ number, text, section: "closing" })
  }
  return { steps, closingSteps, hasSteps, hasClosing }
}

const STAGE_SET = new Set<string>(STAGES)
const PREDICATE_KIND_SET = new Set<string>(PREDICATE_KINDS)
const ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const values = value.filter((entry): entry is string => typeof entry === "string")
  return values.length === value.length ? values : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function metadataOf(frontmatter: Record<string, unknown>): Record<string, unknown> {
  return isRecord(frontmatter.metadata) ? frontmatter.metadata : {}
}

function meta(frontmatter: Record<string, unknown>, key: string): unknown {
  return metadataOf(frontmatter)[`openfactories/${key}`]
}

function parsePathSpec(value: unknown): Predicate["path"] | undefined {
  if (!isRecord(value)) return undefined
  const include = asStringArray(value.include)
  const exclude = asStringArray(value.exclude)
  if (!include && !exclude) return undefined
  return { include, exclude }
}

function parseRequirement(
  value: unknown,
  where: string,
  findings: LintFinding[],
): Requirement | undefined {
  if (!isRecord(value) || !isRecord(value.vcs)) return undefined
  const vcs = value.vcs
  const requirement: Requirement = { vcs: {} }
  if (typeof vcs.dirty === "boolean") requirement.vcs!.dirty = vcs.dirty
  if (typeof vcs.branch === "string") {
    requirement.vcs!.branch = vcs.branch
    if (vcs.branch.length > MAX_PATTERN_LENGTH) {
      findings.push({
        level: "warning",
        rule: "pattern-length",
        message: `${where}.vcs.branch is longer than ${MAX_PATTERN_LENGTH} characters and will not be compiled`,
      })
    }
  }
  return requirement
}

export function parsePredicate(
  value: unknown,
  where: string,
  findings: LintFinding[],
): Predicate | undefined {
  if (!isRecord(value)) {
    findings.push({ level: "error", rule: "trigger-shape", message: `${where} must be an object` })
    return undefined
  }
  const on = asString(value.on)
  if (!on || !PREDICATE_KIND_SET.has(on)) {
    findings.push({
      level: "error",
      rule: "trigger-on",
      message: `${where}.on must be one of ${PREDICATE_KINDS.join(", ")}`,
    })
    return undefined
  }
  const predicate: Predicate = { on: on as Predicate["on"] }

  if (value.id !== undefined) {
    const id = asString(value.id)
    if (!id)
      findings.push({ level: "error", rule: "trigger-id", message: `${where}.id must be a string` })
    else predicate.id = id
  }

  if (value.tools !== undefined) {
    const tools = asStringArray(value.tools)
    if (!tools || tools.length === 0) {
      findings.push({
        level: "error",
        rule: "trigger-tools",
        message: `${where}.tools must be a string array`,
      })
    } else predicate.tools = tools
  }

  if (value.path !== undefined) {
    const spec = parsePathSpec(value.path)
    if (!spec) {
      findings.push({
        level: "error",
        rule: "trigger-path",
        message: `${where}.path must contain include or exclude globs`,
      })
    } else predicate.path = spec
  }

  for (const key of ["command", "output", "branch"] as const) {
    if (value[key] === undefined) continue
    const pattern = asString(value[key])
    if (!pattern) {
      findings.push({
        level: "error",
        rule: "trigger-pattern",
        message: `${where}.${key} must be a string`,
      })
      continue
    }
    if (pattern.length > MAX_PATTERN_LENGTH) {
      findings.push({
        level: "warning",
        rule: "pattern-length",
        message: `${where}.${key} is longer than ${MAX_PATTERN_LENGTH} characters and will not be compiled`,
      })
    } else {
      const compiled = compilePattern(pattern)
      if ("error" in compiled) {
        findings.push({
          level: "error",
          rule: "trigger-pattern",
          message: `${where}.${key} is not a valid regular expression: ${compiled.error}`,
        })
      }
    }
    predicate[key] = pattern
  }

  if (value.cwd !== undefined) {
    const cwd = asString(value.cwd)
    if (!cwd) {
      findings.push({
        level: "error",
        rule: "trigger-pattern",
        message: `${where}.cwd must be a glob string`,
      })
    } else predicate.cwd = cwd
  }

  if (value.exit !== undefined) {
    if (typeof value.exit !== "number" || !Number.isInteger(value.exit)) {
      findings.push({
        level: "error",
        rule: "trigger-exit",
        message: `${where}.exit must be an integer`,
      })
    } else predicate.exit = value.exit
  }

  for (const key of ["negate"] as const) {
    if (value[key] === undefined) continue
    if (typeof value[key] !== "boolean") {
      findings.push({
        level: "error",
        rule: "trigger-boolean",
        message: `${where}.${key} must be a boolean`,
      })
    } else predicate[key] = value[key] as boolean
  }

  if (value.dirty !== undefined) {
    if (typeof value.dirty !== "boolean") {
      findings.push({
        level: "error",
        rule: "trigger-vcs",
        message: `${where}.dirty must be a boolean`,
      })
    } else predicate.dirty = value.dirty
  }

  if (value.require !== undefined) {
    if (!Array.isArray(value.require)) {
      findings.push({
        level: "error",
        rule: "trigger-require",
        message: `${where}.require must be an array`,
      })
    } else {
      const requirements: Requirement[] = []
      for (const [index, entry] of value.require.entries()) {
        const requirement = parseRequirement(entry, `${where}.require[${index}]`, findings)
        if (!requirement) {
          findings.push({
            level: "error",
            rule: "trigger-require",
            message: `${where}.require[${index}] must be { vcs: { dirty?, branch? } }`,
          })
        } else requirements.push(requirement)
      }
      if (requirements.length > 0) predicate.require = requirements
    }
  }

  if (value.once !== undefined) {
    const once = asString(value.once)
    if (!once || !["session", "turn", "always"].includes(once)) {
      findings.push({
        level: "error",
        rule: "trigger-once",
        message: `${where}.once must be session, turn or always`,
      })
    } else predicate.once = once as Predicate["once"]
  }

  return predicate
}

function parseIntent(
  value: unknown,
  where: string,
  findings: LintFinding[],
): IntentRule | undefined {
  if (!isRecord(value)) {
    findings.push({ level: "error", rule: "intent-shape", message: `${where} must be an object` })
    return undefined
  }
  const rule: IntentRule = {}
  if (value.phrases !== undefined) {
    const phrases = asStringArray(value.phrases)
    if (!phrases || phrases.length === 0) {
      findings.push({
        level: "error",
        rule: "intent-phrases",
        message: `${where}.phrases must be a string array`,
      })
    } else rule.phrases = phrases.map((phrase) => phrase.toLowerCase())
  }
  if (value.regex !== undefined) {
    const regex = asString(value.regex)
    if (!regex) {
      findings.push({
        level: "error",
        rule: "intent-regex",
        message: `${where}.regex must be a string`,
      })
    } else if (regex.length > MAX_PATTERN_LENGTH) {
      findings.push({
        level: "warning",
        rule: "pattern-length",
        message: `${where}.regex is longer than ${MAX_PATTERN_LENGTH} characters and will not be compiled`,
      })
      rule.regex = regex
    } else {
      const compiled = compilePattern(regex)
      if ("error" in compiled) {
        findings.push({
          level: "error",
          rule: "intent-regex",
          message: `${where}.regex is not a valid regular expression: ${compiled.error}`,
        })
      } else rule.regex = regex
    }
  }
  if (value.exclude !== undefined) {
    const exclude = asStringArray(value.exclude)
    if (!exclude) {
      findings.push({
        level: "error",
        rule: "intent-exclude",
        message: `${where}.exclude must be a string array`,
      })
    } else {
      for (const pattern of exclude) {
        if (pattern.length > MAX_PATTERN_LENGTH) {
          findings.push({
            level: "warning",
            rule: "pattern-length",
            message: `${where}.exclude contains a pattern longer than ${MAX_PATTERN_LENGTH} characters that will not be compiled`,
          })
          continue
        }
        const compiled = compilePattern(pattern)
        if ("error" in compiled) {
          findings.push({
            level: "error",
            rule: "intent-exclude",
            message: `${where}.exclude contains an invalid regular expression: ${compiled.error}`,
          })
        }
      }
      rule.exclude = exclude
    }
  }
  if (value.suppress !== undefined) {
    const suppress = asStringArray(value.suppress)
    if (!suppress || suppress.length === 0) {
      findings.push({
        level: "error",
        rule: "intent-suppress",
        message: `${where}.suppress must be a string array`,
      })
    } else rule.suppress = suppress.map((phrase) => phrase.toLowerCase())
  }
  if (value.negationWindow !== undefined) {
    if (typeof value.negationWindow !== "boolean") {
      findings.push({
        level: "error",
        rule: "intent-negation",
        message: `${where}.negationWindow must be a boolean`,
      })
    } else rule.negationWindow = value.negationWindow
  }
  if (value.match !== undefined) {
    const match = asString(value.match)
    if (match !== "any" && match !== "all") {
      findings.push({
        level: "error",
        rule: "intent-match",
        message: `${where}.match must be any or all`,
      })
    } else rule.match = match
  }
  if (!rule.phrases && !rule.regex) {
    findings.push({
      level: "error",
      rule: "intent-empty",
      message: `${where} must define phrases or regex (exclude only suppresses)`,
    })
  }
  return rule
}

function parseClosing(value: unknown, findings: LintFinding[]): ClosingStep[] {
  if (!Array.isArray(value) || value.length === 0) {
    findings.push({
      level: "error",
      rule: "closing-required",
      message: "metadata.openfactories/closing must be a non-empty array",
    })
    return []
  }
  const closing: ClosingStep[] = []
  const seen = new Set<number>()
  const ids = new Set<string>()
  for (const [index, entry] of value.entries()) {
    const where = `closing[${index}]`
    if (!isRecord(entry)) {
      findings.push({
        level: "error",
        rule: "closing-shape",
        message: `${where} must be an object`,
      })
      continue
    }
    const step = entry.step
    if (typeof step !== "number" || !Number.isInteger(step) || step < 1) {
      findings.push({
        level: "error",
        rule: "closing-step",
        message: `${where}.step must be a positive integer`,
      })
      continue
    }
    if (seen.has(step)) {
      findings.push({
        level: "error",
        rule: "closing-step",
        message: `${where}.step ${step} is duplicated`,
      })
      continue
    }
    seen.add(step)
    const id = asString(entry.id)
    if (!id) {
      findings.push({ level: "error", rule: "closing-id", message: `${where}.id is required` })
    } else if (ids.has(id)) {
      findings.push({
        level: "error",
        rule: "closing-id",
        message: `${where}.id "${id}" is duplicated`,
      })
    } else ids.add(id)

    const hasVerify = entry.verify !== undefined
    const hasAttest = entry.attest !== undefined
    if (!hasVerify && !hasAttest) {
      findings.push({
        level: "error",
        rule: "closing-evidence",
        message: `${where} needs verify or attest`,
      })
    }
    if (hasAttest && entry.attest !== true) {
      findings.push({
        level: "error",
        rule: "closing-attest",
        message: `${where}.attest must be true`,
      })
    }
    if (hasVerify && hasAttest) {
      findings.push({
        level: "warning",
        rule: "closing-both",
        message: `${where} sets both verify and attest; verify wins`,
      })
    }
    const verify = hasVerify ? parsePredicate(entry.verify, `${where}.verify`, findings) : undefined
    if (!verify && !hasAttest) continue
    closing.push({
      step,
      id: id ?? `step-${step}`,
      ...(verify ? { verify } : {}),
      ...(entry.attest === true ? { attest: true } : {}),
    })
  }
  return closing.sort((left, right) => left.step - right.step)
}

function lintDuplicates(findings: LintFinding[], steps: StepInfo[], where: string): void {
  const seen = new Set<number>()
  for (const step of steps) {
    if (seen.has(step.number)) {
      findings.push({
        level: "error",
        rule: "step-duplicate",
        message: `${where} repeats step ${step.number}`,
      })
    }
    seen.add(step.number)
  }
}

export interface ParseFactoryInput {
  id: string
  layer: FactoryLayer
  source: FactorySource
  fileText: string
  context?: ParseContext
}

export function parseFactory(input: ParseFactoryInput): Factory {
  const findings: LintFinding[] = []
  const { frontmatter, body, hasFrontmatter } = splitFrontmatter(input.fileText)
  if (!hasFrontmatter) {
    findings.push({
      level: "error",
      rule: "frontmatter",
      message: "SKILL.md must start with YAML frontmatter",
    })
  }
  if (!ID_PATTERN.test(input.id) || input.id.length > 64) {
    findings.push({
      level: "error",
      rule: "id",
      message: `factory id "${input.id}" must be lowercase kebab-case, 1-64 characters`,
    })
  }

  const name = asString(frontmatter.name) ?? input.id
  const description = asString(frontmatter.description) ?? ""
  if (!asString(frontmatter.name)) {
    findings.push({ level: "error", rule: "name", message: "name is required" })
  }
  if (!asString(frontmatter.description)) {
    findings.push({ level: "error", rule: "description", message: "description is required" })
  }
  if (description.length > 300) {
    findings.push({
      level: "warning",
      rule: "description-length",
      message: "description is longer than 300 characters",
    })
  }
  if (description.includes("\n")) {
    findings.push({
      level: "warning",
      rule: "description-line",
      message: "description should be one line",
    })
  }

  const metadata = metadataOf(frontmatter)
  const knownMetadataKeys = new Set([
    "scope",
    "stage",
    "triggers",
    "engage",
    "requires",
    "closing",
    "budget",
  ])
  for (const key of Object.keys(metadata)) {
    // `opencode/autoinvoke` is the documented legacy alias for current metadata.
    if (key === "opencode/autoinvoke") continue
    if (key.startsWith("openfactories/")) {
      if (knownMetadataKeys.has(key.slice("openfactories/".length))) continue
    }
    findings.push({
      level: "warning",
      rule: "metadata-unknown",
      message: `unknown metadata key "${key}" is ignored`,
    })
  }

  // `opencode/autoinvoke` is the documented legacy alias for current metadata.
  const autoinvokeRaw = metadata["opencode/autoinvoke"]
  let autoinvoke = false
  if (autoinvokeRaw !== undefined && autoinvokeRaw !== null) {
    if (typeof autoinvokeRaw === "boolean") autoinvoke = autoinvokeRaw
    else if (autoinvokeRaw === "true" || autoinvokeRaw === "false")
      autoinvoke = autoinvokeRaw === "true"
    else {
      findings.push({
        level: "warning",
        rule: "autoinvoke",
        message: "metadata.opencode/autoinvoke should be a boolean",
      })
    }
  }
  if (
    frontmatter["disable-model-invocation"] === true &&
    (autoinvokeRaw === undefined || autoinvokeRaw === null)
  ) {
    autoinvoke = false
  }

  const scope = asString(meta(frontmatter, "scope")) ?? ""
  if (!scope) {
    findings.push({
      level: "error",
      rule: "scope",
      message: "metadata.openfactories/scope is required",
    })
  } else if (!ID_PATTERN.test(scope)) {
    findings.push({
      level: "error",
      rule: "scope",
      message: "metadata.openfactories/scope must be lowercase kebab-case",
    })
  }

  const stageRaw = asString(meta(frontmatter, "stage")) ?? "work"
  let stage: Stage = "work"
  if (!STAGE_SET.has(stageRaw)) {
    findings.push({
      level: "error",
      rule: "stage",
      message: `metadata.openfactories/stage must be one of ${STAGES.join(", ")}`,
    })
  } else stage = stageRaw as Stage

  const triggers = meta(frontmatter, "triggers")
  let intent: IntentRule[] = []
  let state: Predicate[] = []
  if (triggers !== undefined && triggers !== null && !isRecord(triggers)) {
    findings.push({
      level: "error",
      rule: "triggers-shape",
      message: "metadata.openfactories/triggers must be an object",
    })
  } else if (isRecord(triggers)) {
    if (triggers.intent !== undefined) {
      if (!Array.isArray(triggers.intent)) {
        findings.push({
          level: "error",
          rule: "intent-shape",
          message: "triggers.intent must be an array",
        })
      } else {
        intent = triggers.intent
          .map((entry, index) => parseIntent(entry, `triggers.intent[${index}]`, findings))
          .filter((entry): entry is IntentRule => Boolean(entry))
      }
    }
    if (triggers.state !== undefined) {
      if (!Array.isArray(triggers.state)) {
        findings.push({
          level: "error",
          rule: "state-shape",
          message: "triggers.state must be an array",
        })
      } else {
        state = triggers.state
          .map((entry, index) => parsePredicate(entry, `triggers.state[${index}]`, findings))
          .filter((entry): entry is Predicate => Boolean(entry))
      }
    }
  }

  const engageRaw = meta(frontmatter, "engage")
  let engage: Predicate[] = []
  if (engageRaw === undefined || engageRaw === null) {
    if (state[0]) engage = [state[0]]
  } else if (!Array.isArray(engageRaw)) {
    findings.push({
      level: "error",
      rule: "engage-shape",
      message: "metadata.openfactories/engage must be an array",
    })
  } else {
    engage = engageRaw
      .map((entry, index) => parsePredicate(entry, `engage[${index}]`, findings))
      .filter((entry): entry is Predicate => Boolean(entry))
  }

  const requiresRaw = meta(frontmatter, "requires")
  let requires: string[] = []
  if (requiresRaw !== undefined && requiresRaw !== null) {
    const values = asStringArray(requiresRaw)
    if (!values) {
      findings.push({
        level: "error",
        rule: "requires",
        message: "metadata.openfactories/requires must be a string array",
      })
    } else requires = values
  }
  if (requires.length > 0 && input.layer === "repo") {
    findings.push({
      level: "error",
      rule: "requires-repo",
      message: "requires is only valid on global and builtin factories",
    })
  }

  const closing = parseClosing(meta(frontmatter, "closing"), findings)

  if (
    intent.length === 0 &&
    state.length > 0 &&
    state.every((predicate) => predicate.on === "shell.result")
  ) {
    const looksCI = state.some(
      (predicate) =>
        predicate.command &&
        /(^|[^a-z])(ci|gh\s+(run|pr)|pipeline)([^a-z]|$)/i.test(predicate.command),
    )
    const configuredCI = input.context?.config?.commands?.ci
    if (looksCI && !configuredCI) {
      const harnessName = input.context?.harnessName ?? "opencode"
      findings.push({
        level: "warning",
        rule: "ci-trigger",
        message: `this factory is CI-shaped but the repo config has no commands.ci pattern; ${harnessName} has no CI event, so only a matching shell result or an explicit load can fire it`,
      })
    }
  }

  const budgetRaw = meta(frontmatter, "budget")
  const budget: FactoryBudget = {}
  if (budgetRaw !== undefined && budgetRaw !== null) {
    if (!isRecord(budgetRaw)) {
      findings.push({
        level: "error",
        rule: "budget",
        message: "metadata.openfactories/budget must be an object",
      })
    } else if (budgetRaw.maxTokens !== undefined) {
      if (
        typeof budgetRaw.maxTokens !== "number" ||
        !Number.isFinite(budgetRaw.maxTokens) ||
        budgetRaw.maxTokens <= 0
      ) {
        findings.push({
          level: "error",
          rule: "budget",
          message: "budget.maxTokens must be a positive number",
        })
      } else budget.maxTokens = budgetRaw.maxTokens
    }
  }

  const { steps, closingSteps, hasSteps, hasClosing } = parseBodySections(body)
  if (!hasSteps)
    findings.push({
      level: "error",
      rule: "body-steps",
      message: "body needs a '## Steps' section",
    })
  if (!hasClosing) {
    findings.push({
      level: "error",
      rule: "body-closing",
      message: "body needs a '## Closing steps' section",
    })
  }
  if (steps.length === 0) {
    findings.push({
      level: "error",
      rule: "body-steps",
      message: "'## Steps' must contain numbered steps",
    })
  }
  lintDuplicates(findings, steps, "'## Steps'")
  lintDuplicates(findings, closingSteps, "'## Closing steps'")

  const lastStep = steps.at(-1)?.number ?? 0
  const closingNumbers = new Set(closingSteps.map((step) => step.number))
  for (const entry of closing) {
    if (!closingNumbers.has(entry.step)) {
      findings.push({
        level: "error",
        rule: "closing-coverage",
        message: `closing step ${entry.step} (${entry.id}) has no line under '## Closing steps'`,
      })
    }
    if (entry.step <= lastStep) {
      findings.push({
        level: "error",
        rule: "closing-numbering",
        message: `closing step ${entry.step} must continue the numbering after step ${lastStep}`,
      })
    }
  }
  for (const line of closingSteps) {
    if (!closing.some((entry) => entry.step === line.number)) {
      findings.push({
        level: "error",
        rule: "closing-coverage",
        message: `closing step line ${line.number} has no metadata.openfactories/closing entry`,
      })
    }
  }

  const withText = closing.map((entry) => ({
    ...entry,
    text: entry.text ?? closingSteps.find((line) => line.number === entry.step)?.text,
  }))

  const bodyText = body.trim()
  if (bodyText.length === 0) {
    findings.push({ level: "error", rule: "body", message: "body is empty" })
  }
  const bodyTokens = estimateTokens(bodyText)
  const budgetLimit = budget.maxTokens ?? 1500
  if (bodyTokens > budgetLimit) {
    findings.push({
      level: "warning",
      rule: "body-budget",
      message: `body is about ${bodyTokens} tokens; the budget is ${budgetLimit}`,
    })
  }

  if (isMachineAbsolutePath(description)) {
    findings.push({
      level: "error",
      rule: "machine-path",
      message: "description contains a machine-specific absolute path",
    })
  }
  for (const line of input.fileText.split(/\r?\n/)) {
    const pathLike =
      /(?:^|\s)([A-Za-z]:\\[^\s`"'()]+|\\\\)|(?:^|\s)(\/(?:home|Users|opt|usr|var|tmp|etc)\/[^\s`"'()]+)/.exec(
        line,
      )
    if (pathLike) {
      findings.push({
        level: "error",
        rule: "machine-path",
        message: `body contains a machine-specific absolute path: ${pathLike[1] ?? pathLike[2]}`,
      })
      break
    }
  }
  const secretMatch =
    /((?:["']?)(?:api[_-]?key|secret|password|passwd|token)(?:["']?)\s*[:=]\s*)\S{8,}/i.exec(
      input.fileText,
    )
  if (secretMatch) {
    findings.push({
      level: "error",
      rule: "secret",
      message: "file contains a string that looks like a secret assignment",
    })
  }
  if (input.context?.knownSkillIDs?.includes(input.id)) {
    findings.push({
      level: "warning",
      rule: "skill-collision",
      message: `id "${input.id}" is already a registered skill; the factory will not replace it`,
    })
  }

  const valid = !findings.some((finding) => finding.level === "error")
  const lint = findings.map((finding) => ({
    ...finding,
    message: sanitizeTerminal(finding.message),
  }))

  return {
    id: input.id,
    layer: input.layer,
    source: input.source,
    name,
    description,
    body: bodyText,
    fileText: input.fileText,
    hash: contentHash(input.fileText),
    fullHash: fullContentHash(input.fileText),
    autoinvoke,
    scope,
    stage,
    intent,
    state,
    engage,
    closing: withText,
    requires,
    budget,
    steps,
    lint,
    valid,
    trusted: input.layer !== "repo",
    usable: valid && input.layer !== "repo",
  }
}

/** Lint a factory file without relying on registry state. */
export function lintFactoryFile(
  id: string,
  layer: FactoryLayer,
  source: FactorySource,
  fileText: string,
  context?: ParseContext,
): Factory {
  return parseFactory({ id, layer, source, fileText, context })
}

export { redactSecrets as redactFactorySecret }
