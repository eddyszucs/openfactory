import { createV2Plugin } from "./adapters/opencode-v2.js"
import { createV1Plugin } from "./adapters/opencode-v1.js"

const v2 = createV2Plugin()

/**
 * One package entrypoint, two implementations. V2 reads `id` and `setup`;
 * V1 reads `server()`. Neither translates the other's hooks.
 */
export default {
  ...v2,
  server: createV1Plugin(),
}

export { createV2Plugin, createV1Plugin }
export { Openfactories } from "./core/openfactories.js"
export type { CommandResult, FactoryStepInput, FactoryShowInput } from "./core/openfactories.js"
export * from "./core/index.js"
