import type { BotColor, BotShape } from "@yesimbot/contracts/bot-looks";

/** A circle as part of a path, drawn the same way round as the bodies, so parts that overlap join. */
const circle = (x: number, y: number, r: number) => `M${x - r} ${y}a${r} ${r} 0 1 1 ${2 * r} 0a${r} ${r} 0 1 1 ${-2 * r} 0Z`;
/** The petals of the cloud: five around the middle. */
const petals = Array.from({ length: 5 }, (_, index) => {
  const angle = ((-90 + 72 * index) * Math.PI) / 180;
  return circle(Number((24 + 11 * Math.cos(angle)).toFixed(2)), Number((24.5 + 11 * Math.sin(angle)).toFixed(2)), 9.6);
});

/** Each body on a 48 × 48 ground, and how low its eyes sit. All have the same eyes, so they read as one family. */
export const BODIES: Record<BotShape, { name: string; path: string; eyes: number }> = {
  ghost: {
    name: "幽灵",
    path: "M24 4C13.8 4 6 11.9 6 22v18.2c0 2.9 3.3 4.5 5.6 2.7l2.3-1.8a3.6 3.6 0 0 1 4.5 0l3.3 2.6a3.7 3.7 0 0 0 4.6 0l3.3-2.6a3.6 3.6 0 0 1 4.5 0l2.3 1.8c2.3 1.8 5.6.2 5.6-2.7V22C42 11.9 34.2 4 24 4Z",
    eyes: 22,
  },
  cat: {
    name: "猫",
    path: "M9.2 5.3C7.4 4 5 5.3 5 7.5V26c0 10.5 8.5 18 19 18s19-7.5 19-18V7.5c0-2.2-2.4-3.5-4.2-2.2l-7.3 5.2a25 25 0 0 0-15 0Z",
    eyes: 26,
  },
  bunny: {
    name: "兔子",
    path: "M15.5 2C11.9 2 10 5.3 10 9.5c0 3 .7 5.6 1.7 7.8C8.1 20.2 6 24.3 6 29c0 9.4 8 15.5 18 15.5S42 38.4 42 29c0-4.7-2.1-8.8-5.7-11.7 1-2.2 1.7-4.8 1.7-7.8C38 5.3 36.1 2 32.5 2c-3.8 0-5.9 4.2-6.2 10.7a24 24 0 0 0-4.6 0C21.4 6.2 19.3 2 15.5 2Z",
    eyes: 29,
  },
  bear: { name: "熊", path: `M24 6C35 6 43 14.5 43 25.5S35 44 24 44 5 36.5 5 25.5 13 6 24 6Z${circle(11, 11.5, 7.5)}${circle(37, 11.5, 7.5)}`, eyes: 26 },
  robot: {
    name: "机器人",
    path: "M24 1.5a4 4 0 0 0-2 7.46V11H15C9.5 11 5 15.5 5 21v13c0 5.5 4.5 10 10 10h18c5.5 0 10-4.5 10-10V21c0-5.5-4.5-10-10-10h-7V8.96A4 4 0 0 0 24 1.5Z",
    eyes: 27,
  },
  sprout: {
    name: "豆芽",
    path: "M25.8 13.2C26 7 30 2.6 37.5 2.5c1 0 1.7.8 1.6 1.8-.5 5.7-4 9.2-9.4 9.7C37.5 16 43 21.8 43 29.5 43 38 34.5 45 24 45S5 38 5 29.5C5 21.8 10.6 15.9 18.5 14 13.2 13.3 9.8 10.3 9 5.3c-.2-1 .6-1.9 1.6-1.9 6 .1 10.2 3.6 11.6 9.8Z",
    eyes: 29,
  },
  cloud: { name: "云朵", path: `${circle(24, 24.5, 12)}${petals.join("")}`, eyes: 24 },
  drop: {
    name: "水滴",
    path: "M21.3 3.2C15.5 10.2 6 18.7 6 28.5 6 38 14 45 24 45s18-7 18-16.5c0-9.8-9.5-18.3-15.3-25.3a3.5 3.5 0 0 0-5.4 0Z",
    eyes: 29,
  },
};

/** Muted enough for a black-and-white page, and far enough from the red kept for errors. The same in both themes. */
export const COLORS: Record<BotColor, { name: string; value: string }> = {
  blue: { name: "蓝", value: "#3d7fdb" },
  orange: { name: "橙", value: "#e2793a" },
  green: { name: "绿", value: "#3f9b69" },
  pink: { name: "粉", value: "#dc6a94" },
  purple: { name: "紫", value: "#8567cc" },
  teal: { name: "青", value: "#2b98a6" },
  yellow: { name: "黄", value: "#cf9a1f" },
  brown: { name: "棕", value: "#977253" },
};
