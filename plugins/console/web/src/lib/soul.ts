import { ROLE_SETTINGS, type RoleCardText } from "@yesimbot/contracts/role-cards";

/** The card's text boxes as SOUL.md shows them, in order; the names and pictures are no text and sit in 配置. */
const SECTIONS = [...ROLE_SETTINGS, { key: "examples", label: "示例对话" }, { key: "reminder", label: "回复前提醒" }] as const;

type SoulText = Pick<RoleCardText, (typeof SECTIONS)[number]["key"]>;

/** A role card as one Markdown file: every box under its heading, the empty ones too, so they can be filled in. */
export function soulOf(card: RoleCardText): string {
  return SECTIONS.map(({ key, label }) => `# ${label}\n${card[key].trim()}`.trim()).join("\n\n") + "\n";
}

/**
 * The boxes of an edited SOUL.md. Only a line that is exactly one of the headings starts a box; other headings belong
 * to the text around them, and text before the first heading belongs to the first box. A removed heading empties its box.
 */
export function parseSoul(text: string): SoulText {
  const boxes = Object.fromEntries(SECTIONS.map(({ key }) => [key, [] as string[]])) as Record<keyof SoulText, string[]>;
  let key: keyof SoulText = SECTIONS[0].key;
  for (const line of text.split(/\r?\n/)) {
    const section = SECTIONS.find(({ label }) => line.trim() === `# ${label}`);
    if (section) key = section.key;
    else boxes[key].push(line);
  }
  return Object.fromEntries(SECTIONS.map((section) => [section.key, boxes[section.key].join("\n").trim()])) as unknown as SoulText;
}
