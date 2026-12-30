/**
 * The bodies of the messages a request names as current (`[CURRENT_MESSAGE id=…]` at its end), in the order it names
 * them: each is the rest of the text part that opens with that message's header.
 */
export function currentBodies(texts: readonly string[]): string[] {
  const ids = texts.flatMap((text) => [...text.matchAll(/\[CURRENT_MESSAGE id=("(?:[^"\\]|\\.)*")/g)].map((match) => match[1]!));
  return ids.flatMap((id) => {
    // The message's own header, not the note naming it.
    const rest = texts
      .flatMap((text) => {
        const header = text.split("\n").find((line) => line.startsWith("[time=") && line.endsWith(` id=${id}]`));
        return header === undefined ? [] : [text.slice(text.indexOf(header) + header.length + 1)];
      })
      .at(-1);
    if (rest === undefined) return [];
    // Gemini joins adjacent user messages, the note at the end included, into one text.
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
