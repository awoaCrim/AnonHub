import { readFileSync } from "node:fs";

import { isObject } from "./config/secrets.js";
import definition from "./shared/context-policy.json" with { type: "json" };

export const CONTEXT_POLICY_FILE = process.env.YESIMBOT_CONTEXT_POLICY_FILE || "/run/yesimbot/policy/context.json";

export type Tree = Record<string, unknown>;

/** Only the keys listed in `shared/context-policy.json` enter the shared policy. */
export function contextPolicy(session: unknown): { version: 1; session: Tree } {
  const project = (shape: Tree, value: Tree): Tree =>
    Object.fromEntries(
      Object.entries(shape).flatMap(([key, rule]): [string, unknown][] => {
        if (!Array.isArray(rule)) return [[key, project(rule as Tree, isObject(value[key]) ? value[key] : {})]];
        const item = value[key] ?? rule[1];
        if (item === null) return [];
        if (typeof item !== "number" || !Number.isFinite(item) || item < rule[2] || (rule[0] === "integer" && !Number.isSafeInteger(item)))
          throw new Error("invalid_context_policy");
        return [[key, item]];
      }),
    );
  const result = project(definition, isObject(session) ? session : {});
  return { version: 1, session: result };
}

export function readContextPolicy(file = CONTEXT_POLICY_FILE): Tree {
  const text = readFileSync(file, "utf8");
  if (text.length > 8192) throw new Error("invalid_context_policy");
  const parsed = JSON.parse(text);
  if (!isObject(parsed) || Object.keys(parsed).length !== 2 || parsed.version !== 1 || !conforms(definition, parsed.session))
    throw new Error("invalid_context_policy");
  return contextPolicy(parsed.session).session;
}

/**
 * Only known keys, each a valid value, the way the account manager checks them. A section absent from the policy is an
 * empty one, and a whole section the definition no longer has is left out: neither adding nor removing a section
 * invalidates a policy written by the other side's version. Unknown keys inside a known section are refused.
 */
function conforms(shape: Tree, value: unknown, top = true): boolean {
  if (!isObject(value) || Object.keys(value).some((key) => !Object.hasOwn(shape, key) && !(top && isObject(value[key])))) return false;
  return Object.entries(shape).every(([key, rule]) => {
    if (!Array.isArray(rule)) return conforms(rule as Tree, value[key] ?? {}, false);
    const item = value[key];
    if (item === undefined) return rule[1] === null;
    return typeof item === "number" && Number.isFinite(item) && item >= rule[2] && (rule[0] !== "integer" || Number.isSafeInteger(item));
  });
}
