import WebSocket from "ws";

/** How long one request to a browser may take. */
const REQUEST_MS = 5_000;

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
  readonly group?: string;
}

/** Requests sent over one browser connection and not answered yet, by ID. */
export class BrowserRequests {
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();

  /** `group`: what the request belongs to (a tab, a session), to fail together with it. */
  send(socket: WebSocket | undefined, message: Record<string, unknown>, signal?: AbortSignal, group?: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted || socket?.readyState !== WebSocket.OPEN) return reject(new Error("browser_interrupted"));
      const id = ++this.sequence;
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("browser_request_timeout"));
      }, REQUEST_MS);
      this.pending.set(id, { resolve, reject, timeout, ...(group ? { group } : {}) });
      socket.send(JSON.stringify({ id, ...message }));
    });
  }

  settle(answer: { id?: number | undefined; error?: unknown; result?: unknown }) {
    const request = this.pending.get(answer.id ?? -1);
    if (!request) return;
    this.pending.delete(answer.id!);
    clearTimeout(request.timeout);
    if (answer.error) request.reject(new Error("browser_action_failed"));
    else request.resolve(answer.result);
  }

  /** The connection, or with `group` only that part of it, is gone. */
  interrupt(group?: string) {
    for (const [id, request] of this.pending) {
      if (group !== undefined && request.group !== group) continue;
      clearTimeout(request.timeout);
      this.pending.delete(id);
      request.reject(new Error("browser_interrupted"));
    }
  }
}
