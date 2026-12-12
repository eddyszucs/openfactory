/** Small argument tokenizer: whitespace separated, single and double quotes kept. */
export function tokenize(input: string): string[] {
  const tokens: string[] = []
  let current = ""
  let quote: '"' | "'" | undefined
  let escaping = false
  for (const character of input) {
    if (escaping) {
      current += character
      escaping = false
      continue
    }
    if (character === "\\" && quote) {
      escaping = true
      continue
    }
    if (quote) {
      if (character === quote) quote = undefined
      else current += character
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (/\s/.test(character)) {
      if (current !== "") {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += character
  }
  if (current !== "") tokens.push(current)
  return tokens
}
