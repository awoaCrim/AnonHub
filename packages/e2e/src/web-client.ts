import { randomUUID } from "node:crypto";

export interface WebChatMessage {
  readonly id: string;
  readonly role: "user" | "bot";
  readonly text: string;
  readonly status?: string;
  readonly choices?: readonly string[];
}

/** The owner in a browser: logs in to the console and uses its web chat over HTTP, same-origin like the page. */
export class WebChatClient {
  private constructor(
    private readonly url: string,
    private readonly cookie: string,
  ) {}

  static async login(url: string, username: string, password: string): Promise<WebChatClient> {
    const response = await fetch(`${url}/yesimbot/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: url },
      body: JSON.stringify({ username, password }),
    });
    if (!response.ok) throw new Error(`login failed: ${response.status} ${await response.text()}`);
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    return new WebChatClient(url, cookie);
  }

  /** Sends a message as the page does; returns the client ID it was sent under. */
  async send(text: string): Promise<string> {
    const clientId = randomUUID();
    const response = await fetch(`${this.url}/yesimbot/api/v1/chat/send`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: this.url, cookie: this.cookie },
      body: JSON.stringify({ text, clientId }),
    });
    if (response.status !== 202) throw new Error(`send failed: ${response.status} ${await response.text()}`);
    return clientId;
  }

  async messages(): Promise<WebChatMessage[]> {
    return (await this.snapshot()).messages;
  }

  /** Why the bot's last turn ended without replying, as the page shows it under the conversation. */
  async failure(): Promise<string | undefined> {
    return (await this.snapshot()).failure?.text;
  }

  /** The bot is not working on the conversation, as the page shows it (no typing indicator). */
  async idle(): Promise<boolean> {
    return !(await this.snapshot()).typing;
  }

  /** The HTTP status the web chat answers this session with. */
  async status(): Promise<number> {
    return (await fetch(`${this.url}/yesimbot/api/v1/chat`, { headers: { cookie: this.cookie } })).status;
  }

  private async snapshot(): Promise<{ messages: WebChatMessage[]; typing?: boolean; failure?: { text: string } }> {
    const response = await fetch(`${this.url}/yesimbot/api/v1/chat`, { headers: { cookie: this.cookie } });
    if (!response.ok) throw new Error(`snapshot failed: ${response.status} ${await response.text()}`);
    return (await response.json()) as { messages: WebChatMessage[]; typing?: boolean; failure?: { text: string } };
  }

  async botMessages(): Promise<WebChatMessage[]> {
    return (await this.messages()).filter((message) => message.role === "bot");
  }

  /** A console API call as the page makes it: with a body it is a POST. */
  async call<T>(path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.url}/yesimbot/api/v1/${path}`, {
      headers: { cookie: this.cookie, origin: this.url, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${path} failed: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  }

  /** Follows live topics as the page does; `received` grows with the stream. */
  async follow(topics: string): Promise<{ received(): string; close(): void }> {
    const stop = new AbortController();
    const response = await fetch(`${this.url}/yesimbot/api/v1/events?topics=${topics}`, { headers: { cookie: this.cookie }, signal: stop.signal });
    let text = "";
    const read = async () => {
      const decoder = new TextDecoder();
      for await (const chunk of response.body!) text += decoder.decode(chunk as Uint8Array, { stream: true });
    };
    read().catch(() => {});
    return { received: () => text, close: () => stop.abort() };
  }

  /** A request without the session cookie, as a stranger's browser would send it. */
  static async anonymousSend(url: string, text: string): Promise<number> {
    const response = await fetch(`${url}/yesimbot/api/v1/chat/send`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: url },
      body: JSON.stringify({ text, clientId: randomUUID() }),
    });
    return response.status;
  }
}
