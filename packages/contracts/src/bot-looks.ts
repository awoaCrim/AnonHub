/** The characters a 子 bot is drawn as: one body in one color (user, 2026-12-29). The console draws them. */
export const BOT_SHAPES = ["ghost", "cat", "bunny", "bear", "robot", "sprout", "cloud", "drop"] as const;
export const BOT_COLORS = ["blue", "orange", "green", "pink", "purple", "teal", "yellow", "brown"] as const;
export type BotShape = (typeof BOT_SHAPES)[number];
export type BotColor = (typeof BOT_COLORS)[number];
export type BotLook = `${BotShape}-${BotColor}`;

const LOOKS = BOT_COLORS.flatMap((color) => BOT_SHAPES.map((shape): BotLook => `${shape}-${color}`));

export function isBotLook(value: unknown): value is BotLook {
  return LOOKS.includes(value as BotLook);
}

export function splitBotLook(look: BotLook): { shape: BotShape; color: BotColor } {
  const [shape, color] = look.split("-") as [BotShape, BotColor];
  return { shape, color };
}

/** A look for a new bot, told apart from the others at a glance: the look, then the color, then the shape least worn so far. */
export function nextBotLook(worn: readonly BotLook[]): BotLook {
  const count = (part: string) => worn.filter((look) => look.split("-").includes(part)).length;
  const rank = (look: BotLook) => {
    const { shape, color } = splitBotLook(look);
    return [worn.filter((other) => other === look).length, count(color), count(shape)] as const;
  };
  return LOOKS.map((look) => ({ look, rank: rank(look) })).sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2])[0]!.look;
}
