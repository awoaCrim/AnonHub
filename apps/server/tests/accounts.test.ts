import { expect, it } from "vitest";

import { Accounts } from "../src/accounts.js";

const account = (selfId: string) => ({ platform: "onebot", selfId, sendMessage: async () => [] });

// Production, 2026-12-21: listing an account is not its being able to send; a turn a restart left, taken up as soon as
// the QQ account was listed, ran before NapCat had dialled in and its reply was lost.
it("tells who listens when a listed account comes online, each time it comes back, and not before it is listed", () => {
  const accounts = new Accounts();
  const heard: string[] = [];
  accounts.onOnline((online) => heard.push(online.selfId));
  const qq = account("10001");
  accounts.presence(qq, true);
  const withdraw = accounts.register(qq);
  expect(heard).toEqual([]);
  expect(accounts.online()).toEqual([]);

  accounts.presence(qq, true);
  accounts.presence(qq, true);
  expect(heard).toEqual(["10001"]);
  expect(accounts.online()).toEqual([qq]);

  accounts.presence(qq, false);
  expect(accounts.online()).toEqual([]);
  accounts.presence(qq, true);
  expect(heard).toEqual(["10001", "10001"]);

  withdraw();
  expect(accounts.online()).toEqual([]);
  expect(accounts.list()).toEqual([]);
});
