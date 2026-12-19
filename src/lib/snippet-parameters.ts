// The final lookahead detects malformed defaults such as {{arg=${HOME}}}
// instead of accidentally dispatching them as a non-parameterized command.
const parameter = /\{\{([\p{L}_][\p{L}\p{M}\p{N}_-]*)(?:(?:=([^{}]*))?\}\}(?!\})|(?==))/gu;
const plainArgument = /^[\p{L}\p{M}\p{N}._/@:,+=-]+$/u;

// Only accept plain argument text, paths and URL punctuation. In particular,
// reject line breaks, terminal controls, quotes, escapes and shell expansions.
export function validSnippetValue(value: string): boolean {
  if (!value.trim() || !/^[\p{L}\p{M}\p{N} ._/@:,+=?#&%~[\]-]+$/u.test(value)) return false;
  if (/\p{Default_Ignorable_Code_Point}/u.test(value) || /%(?![\da-f]{2})/i.test(value)) return false;
  return !value.includes('&') || /^[^&?\s]+\?[^&\s]+(?:&[^&\s]+)+$/u.test(value);
}

/** Parse once so a replacement can never introduce additional placeholders. */
export function parseSnippetTemplate(command: string) {
  const defaults = new Map<string, string>();
  const parts: (string | { name: string; quoted: boolean; placeholder: string })[] = [];
  const hasGoBlock = /\{\{-?\s*(?:range|if|with|define|block)\s/u.test(command);
  let offset = 0;
  let quote = '';
  let comment = false;
  let invalid = false;
  const nesting: { close: string; quote: string }[] = [];
  for (const match of command.matchAll(parameter)) {
    const [placeholder, name, fallback] = match;
    const start = match.index;
    if (command[start - 1] === '$' || command[start - 1] === '{') continue;
    let slashes = 0;
    while (command[start - slashes - 1] === '\\') slashes++;
    const escaped = slashes % 2 === 1;
    if (!placeholder.endsWith('}}')) {
      if (!escaped) invalid = true;
      continue;
    }
    if (hasGoBlock && /^(?:else|end|break|continue)$/.test(name) && !escaped && fallback === undefined) continue;
    const literal = command.slice(offset, escaped ? start - 1 : start);
    parts.push(literal);
    // Quotes in comments do not extend to the next line. Command substitutions
    // have their own shell quoting even inside a double-quoted argument.
    for (let i = 0; i < literal.length; i++) {
      const char = literal[i];
      if (comment) {
        if (char === '\n') comment = false;
      } else if (char === '\\' && quote !== "'") i++;
      else if (char === quote) quote = '';
      else if (quote === "'") continue;
      else if (!quote && char === '#' && (offset + i === 0 || /[\s;|&()]/.test(command[offset + i - 1]))) comment = true;
      else if (!quote && char === nesting[nesting.length - 1]?.close) quote = nesting.pop()!.quote;
      else if (char === '`' || (char === '$' && literal[i + 1] === '(')) {
        nesting.push({ close: char === '$' ? ')' : char, quote });
        if (char === '$') i++;
        quote = '';
      } else if (!quote && char === '(' && nesting.length) nesting.push({ close: ')', quote });
      else if (!quote && (char === '"' || char === "'")) quote = char;
    }
    if (escaped) {
      parts.push(placeholder);
    } else {
      // The first non-empty default applies to every occurrence of this name.
      if (!defaults.get(name)) defaults.set(name, fallback ?? '');
      parts.push({ name, quoted: !!quote, placeholder });
    }
    offset = start + placeholder.length;
  }
  parts.push(command.slice(offset));
  return {
    defaults,
    // Literal terminal controls can make the paste differ from its preview.
    // Keep ordinary scripts (including tab-indented here-docs) untouched.
    // Invalid field defaults can be corrected in the prompt.
    invalid: invalid || defaults.size > 0 && parts.some(part => typeof part === 'string' &&
      /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(part.replace(/\r?\n/g, ''))),
    render(values: ReadonlyMap<string, string>) {
      return parts.map(part => {
        if (typeof part === 'string') return part;
        const value = values.get(part.name);
        if (!value || !validSnippetValue(value)) return part.placeholder;
        return part.quoted || plainArgument.test(value) ? value : '"' + value + '"';
      }).join('');
    },
  };
}

export type SnippetTemplate = ReturnType<typeof parseSnippetTemplate>;
