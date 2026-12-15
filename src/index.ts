import { createV1Plugin } from "./adapters/opencode-v1.js"
import { createV2Plugin } from "./adapters/opencode-v2.js"

const v2 = createV2Plugin()

/**
 * One package entrypoint, two implementations. V2 reads `id` and `setup`;
 * V1 reads `server()`. Neither translates the other's hooks.
 */
export default {
  ...v2,
  server: createV1Plugin(),
}

export * from "./core/index.js"
export type { CommandResult, FactoryShowInput, FactoryStepInput } from "./core/openfactories.js"
export { Openfactories } from "./core/openfactories.js"
export { createV1Plugin, createV2Plugin }
