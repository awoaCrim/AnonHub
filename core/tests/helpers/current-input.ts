/**
 * The bodies of the messages a request names as current (`[CURRENT_MESSAGE id=…]` at its end), in the order it names
 * them: each is the rest of the text part that opens with that message's header.
 */
export function currentBodies(texts: readonly string[]): string[] {
  const ids = texts.flatMap((text) => [...text.matchAll(/\[CURRENT_MESSAGE id=("(?:[^"\\]|\\.)*")/g)].map((match) => match[1]!));
  return ids.flatMap((id) => {
    const header = ` id=${id}]\n`;
    const text = texts.findLast((candidate) => candidate.startsWith("[time=") && candidate.includes(header));
    if (!text) return [];
    // Gemini joins adjacent user messages, the note at the end included, into one text.
    const rest = text.slice(text.indexOf(header) + header.length);
    const note = rest.search(/\n\[CURRENT_(MESSAGE|EVENT) /);
    return [note < 0 ? rest : rest.slice(0, note)];
  });
}

/** The text parts of a model prompt, each on its own, for `currentBodies`. */
export function promptTexts(prompt: readonly { readonly content: string | readonly { readonly type: string; readonly text?: string }[] }[]): string[] {
  return prompt.flatMap((message) =>
    typeof message.content === "string"
      ? [message.content]
      : message.content.flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])),
  );
}
