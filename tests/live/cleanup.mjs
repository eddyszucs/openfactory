import { api } from "./harness.mjs"

const ids = process.argv.slice(2)
for (const sessionID of ids) {
  for (const [method, route, body] of [
    ["post", `/api/session/${sessionID}/interrupt`, {}],
    ["delete", `/api/session/${sessionID}`, undefined],
  ]) {
    try {
      const result = api(method, route, body)
      console.log(method, route, result === undefined ? "ok" : JSON.stringify(result))
    } catch (error) {
      console.log(method, route, "ERR", String(error.stdout || error.message))
    }
  }
}
