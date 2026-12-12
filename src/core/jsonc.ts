/** Strip `//` and block comments outside strings, then tolerate trailing commas. */
export function stripJsonComments(input: string): string {
  let output = ""
  let inString = false
  let quote = ""
  let escaping = false
  let lineComment = false
  let blockComment = false

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]!
    const next = input[index + 1]

    if (lineComment) {
      if (character === "\n") {
        lineComment = false
        output += character
      }
      continue
    }
    if (blockComment) {
      if (character === "*" && next === "/") {
        blockComment = false
        index += 1
      }
      continue
    }
    if (inString) {
      output += character
      if (escaping) {
        escaping = false
      } else if (character === "\\") {
        escaping = true
      } else if (character === quote) {
        inString = false
      }
      continue
    }
    if (character === '"' || character === "'") {
      inString = true
      quote = character
      output += character
      continue
    }
    if (character === "/" && next === "/") {
      lineComment = true
      index += 1
      continue
    }
    if (character === "/" && next === "*") {
      blockComment = true
      index += 1
      continue
    }
    output += character
  }
  return output.replace(/,\s*([}\]])/g, "$1")
}

export function parseJsonc<T = unknown>(input: string): T {
  const stripped = stripJsonComments(input)
  return JSON.parse(stripped) as T
}
