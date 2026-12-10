/**
 * Read a top-level string field from a JSON object that may still be arriving (a tool's input as it
 * streams). Returns what has arrived of the string so far, or undefined if the field hasn't started.
 * Never throws; an escape that has only partly arrived is left out until the rest comes.
 */
export function partialString(json: string, field: string): string | undefined {
  return partialField(json, field)?.value;
}

/** Like partialString, and says whether the string has fully arrived. */
export function partialField(json: string, field: string): { value: string; done: boolean } | undefined {
  let i = 0;
  const n = json.length;
  const ws = () => {
    while (i < n && /\s/.test(json[i])) i++;
  };
  /** Reads a string starting at the opening quote. `done` is false if it was cut off. */
  const str = (): { value: string; done: boolean } => {
    i++; // opening quote
    let out = '';
    while (i < n) {
      const c = json[i];
      if (c === '"') {
        i++;
        return { value: out, done: true };
      }
      if (c !== '\\') {
        out += c;
        i++;
        continue;
      }
      const e = json[i + 1];
      if (e === undefined) return { value: out, done: false };
      if (e === 'u') {
        const hex = json.slice(i + 2, i + 6);
        if (hex.length < 4) return { value: out, done: false };
        out += String.fromCharCode(parseInt(hex, 16) || 0);
        i += 6;
        continue;
      }
      out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[e] ?? e;
      i += 2;
    }
    return { value: out, done: false };
  };
  /** Skips any value (string, number, literal, nested object or array). False if cut off. */
  const skip = (): boolean => {
    ws();
    if (json[i] === '"') return str().done;
    if (json[i] === '{' || json[i] === '[') {
      let depth = 0;
      while (i < n) {
        const c = json[i];
        if (c === '"') {
          if (!str().done) return false;
          continue;
        }
        if (c === '{' || c === '[') depth++;
        if (c === '}' || c === ']') depth--;
        i++;
        if (depth === 0) return true;
      }
      return false;
    }
    while (i < n && !/[,}\s]/.test(json[i])) i++;
    return i < n;
  };

  ws();
  if (json[i] !== '{') return undefined;
  i++;
  for (;;) {
    ws();
    if (json[i] !== '"') return undefined;
    const key = str();
    if (!key.done) return undefined;
    ws();
    if (json[i] !== ':') return undefined;
    i++;
    ws();
    if (i >= n) return undefined;
    if (key.value === field) return json[i] === '"' ? str() : undefined;
    if (!skip()) return undefined;
    ws();
    if (json[i] !== ',') return undefined;
    i++;
  }
}
