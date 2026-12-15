/**
 * Type-only declarations for the self-contained Claude Code hooks module.
 *
 * These declarations are erased by the TypeScript compiler, so importing them
 * from `register.ts` adds no runtime dependency to the built hooks module.
 */

export type ModApi = any
export type ModEvent = any
export type ModNext = any

export type Transport = (path: string, body: Record<string, unknown>) => Promise<any>

export interface ClaudeModOptions {
  debug?: boolean
  maxBlockTokens?: number
  maxReminders?: number
  maxTraceEvents?: number
  samplePrompts?: string[]
  generateSkills?: boolean
  promptContextFallback?: boolean
  perRequestInjection?: boolean
  immediateCommands?: boolean
  idleMinutes?: number
  transport?: Transport
  now?: () => number
  randomID?: () => string
  [key: string]: unknown
}

export interface Registration {
  catch(handler: ($: ModApi, event: ModEvent, next: ModNext) => any): Registration
}

export interface On {
  (event: string, hook: ($: ModApi, event: ModEvent, next: ModNext) => any): Registration
  (
    event: string,
    matcher: Record<string, unknown>,
    hook: ($: ModApi, event: ModEvent, next: ModNext) => any,
  ): Registration
}

export type Hook = ($: ModApi, event: ModEvent, next: ModNext) => any

export interface Connection {
  port: number
  token: string
  baseURL: string
  projectRoot: string
}

export interface InjectionState {
  text: string
  active: string[]
  dirty: boolean
  breakCache: boolean
  known: boolean
}

export interface DiscoveryFile {
  port?: unknown
  token?: unknown
  project?: unknown
}

export interface AdapterState {
  options: ClaudeModOptions
  connections: Map<string, Promise<Connection>>
  failedUntil: Map<string, number>
  injections: Map<string, InjectionState>
  roots: Map<string, string>
  directories: Map<string, string>
  childTurns: Map<string, number>
  offers: Map<string, boolean>
  pendingReminders: Map<string, string>
  toolsRegistered: Set<string>
  commandsRegistered: Set<string>
}

export interface FormField {
  key: string
  title?: string
  description?: string
  type?: string
  required?: boolean
  options?: { label: string; value: string }[]
  default?: string | string[] | boolean | number
}
