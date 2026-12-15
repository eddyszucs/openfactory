import os from "node:os"

export interface RedactOptions {
  home?: string
  maxOutput?: number
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g,
  /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
  /((?:["']?)(?:api[_-]?key|secret|password|passwd|token|authorization)(?:["']?)\s*[:=]\s*)(["']?)[^\s"',]+/gi,
]

/** Mask credential-shaped strings. Applied before anything is stored or shown. */
export function redactSecrets(value: string): string {
  let output = value
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, (match, prefix: string | undefined, quote?: string) => {
      if (prefix && /[=:]/.test(prefix)) return `${prefix}${quote ?? ""}<redacted>`
      if (/^Bearer$/i.test(prefix ?? "")) return "Bearer <redacted>"
      return "<redacted>"
    })
  }
  return output
}

export function redactHome(value: string, home = os.homedir()): string {
  if (!home) return value
  const normal = home.replaceAll("\\", "/").replace(/\/+$/, "")
  const direct = value.split(home).join("~")
  return normal === "" ? direct : direct.split(normal).join("~")
}

/** Redact and, for shell output, reduce to a bounded digest. */
export function redact(value: string, options: RedactOptions = {}): string {
  const max = options.maxOutput ?? 600
  let output = redactHome(redactSecrets(value), options.home)
  if (output.length > max) {
    const omitted = output.length - max
    output = `${output.slice(0, max)}\n…[${omitted} chars omitted]`
  }
  return output
}

export function digest(value: string): string {
  const clean = value.replace(/\s+/g, " ").trim()
  return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean
}
