import type { Part } from "@yesimbot/contracts/parts";
import { WEB_CHAT, webChatUser, type WebChatClient } from "@yesimbot/contracts/platforms";
import type { ChannelContext, CoreService, ScheduleScope } from "koishi-plugin-yesimbot/kernel";

import type { ChatAttachment } from "../shared/chat.js";

export const webChatContext: ChannelContext = { type: "direct", ...WEB_CHAT };

export const WEB_CHAT_TRANSPORT = Symbol.for("yesimbot.console.web-chat-transport");

/** An attachment as the transport saw it. `src` and `uri` stay on the server: only names and console URLs are shown. */
export interface ProjectedAttachment {
  kind: ChatAttachment["kind"];
  name: string;
  /** The source of an image or file Core read for a send. */
  src?: string;
  /** A chat upload's `workspace:///` reference. */
  uri?: string;
}

export interface ProjectedChat {
  text: string;
  attachments: ProjectedAttachment[];
  choices: string[];
}

/** What the bot just sent to a conversation, as it was recorded. */
export interface SentMessage {
  readonly id: string;
  readonly parts: readonly Part[];
}

/** Where the account holder wrote a web chat message: the app, and the paired computer it runs on. */
export interface WebChatSource {
  readonly client: WebChatClient;
  readonly computer?: Readonly<{ id: string; name: string }>;
}

/** The web chat's account in Core: the only way a console message becomes an inbound message. */
export interface WebChatTransport {
  readonly [WEB_CHAT_TRANSPORT]: true;
  isOnline(): boolean;
  /** One owner message: resolves once Core has admitted and stored it, and rethrows a refusal. */
  receive(
    username: string,
    text: string,
    messageId: string,
    timestamp: number,
    conversation?: string,
    files?: readonly { uri?: string; asset?: string; name: string; kind: string }[],
    authenticated?: () => boolean,
    source?: WebChatSource,
  ): Promise<void>;
  /** The account holder's login behind their latest word, in the conversation or in a group worked from it. */
  authenticate(conversation: string, authenticated: () => boolean): void;
  /** Fresh authentication check shared by instance services and private owner memory. */
  isAuthenticatedContext(context: ChannelContext): boolean;
  /** Bind one operation to the ingress session that authorized it, even if a later login sends another message. */
  captureAuthentication(context: ChannelContext): () => boolean;
  /** A transport from another runtime cannot administer this ConfigStore. */
  belongsToRuntime(core: CoreService): boolean;
}

export function isWebChatTransport(value: unknown): value is WebChatTransport {
  return typeof value === "object" && value !== null && (value as Partial<WebChatTransport>)[WEB_CHAT_TRANSPORT] === true;
}

/** The private chat of one web conversation ("" is the first). */
export function webConversationContext(conversation: string): ScheduleScope {
  const userId = webChatUser(conversation);
  return { type: "direct", platform: WEB_CHAT.platform, selfId: WEB_CHAT.selfId, userId, channelId: userId };
}
