/**
 * Discord Gateway v10 client (JSON encoding, one shard): HELLO → IDENTIFY or
 * RESUME, heartbeats with zombie detection, RECONNECT / INVALID_SESSION
 * handling and resume across reconnects.
 */
import { backoffMs, errorMessage, openSocket, sleep, socketClosed, socketOpened, socketText, type SocketOptions } from "../../../lib/common.ts";

export interface GatewayPayload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

export const OP = { DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, RESUME: 6, RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, HEARTBEAT_ACK: 11 } as const;

/** Close codes after which reconnecting cannot help. */
export const FATAL_CLOSE = new Map<number, string>([
  [4004, "authentication failed: check the bot token"],
  [4010, "invalid shard"],
  [4011, "sharding required: the bot is in too many guilds for one shard"],
  [4012, "invalid gateway API version"],
  [4013, "invalid intents"],
  [4014, "disallowed intents: enable the Server Members and Message Content intents in the Developer Portal, or turn them off in the instance settings"],
]);
/** Close codes after which the session cannot be resumed. */
const NO_RESUME = new Set([4007, 4009]);

export interface GatewayOptions {
  token: string;
  intents: number;
  /** `GET /gateway/bot` → `url`. */
  resolveUrl(): Promise<string>;
  socket: Omit<SocketOptions, "headers">;
  onDispatch(type: string, data: unknown): void | Promise<void>;
  onStatus(status: Record<string, unknown>): void;
  log: { warn(message: string, fields?: Record<string, unknown>): void; debug(message: string, fields?: Record<string, unknown>): void };
  /** Test hook: replaces `openSocket`. */
  connect?(url: string): WebSocket;
}

export class DiscordGateway {
  private sessionId: string | undefined;
  private resumeUrl: string | undefined;
  private seq: number | null = null;
  private socket: WebSocket | undefined;
  private fatal: string | undefined;
  /** Whether the current connection reached READY or RESUMED. */
  private established = false;
  readyResolvers: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(private readonly options: GatewayOptions) {}

  /** Runs until `signal` aborts or a fatal close code arrives. */
  async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted && !this.fatal) {
      try {
        const base = this.sessionId && this.resumeUrl ? this.resumeUrl : await this.options.resolveUrl();
        // Stopped while the address was looked up: no connection is opened that nobody would close.
        if (signal.aborted) return;
        const url = `${base.replace(/\/+$/, "")}/?v=10&encoding=json`;
        this.established = false;
        const code = await this.session(url, signal);
        if (signal.aborted) return;
        const fatal = FATAL_CLOSE.get(code);
        if (fatal) {
          this.fatal = fatal;
          this.options.onStatus({ state: "error", error: fatal, problems: [{ code: "gateway_fatal", message: fatal }], closeCode: code });
          for (const r of this.readyResolvers.splice(0)) r.reject(new Error(fatal));
          return;
        }
        if (NO_RESUME.has(code)) this.resetSession();
        // A connection that worked starts the count over: one drop after days of service is a first failure.
        if (this.established) failures = 0;
        failures = code === 1000 || code === 4000 ? 0 : failures + 1;
      } catch (err) {
        if (signal.aborted) return;
        failures++;
        this.options.log.warn("discord gateway connection failed", { err: errorMessage(err), failures });
        if (failures === 1) for (const r of this.readyResolvers.splice(0)) r.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.options.onStatus({ state: "reconnecting", attempt: failures });
      await sleep(backoffMs(failures, 60_000), signal).catch(() => undefined);
    }
  }

  /** Resolves on the first READY (or RESUMED); rejects on a fatal close or a failed first connection. */
  ready(): Promise<void> {
    return new Promise((resolve, reject) => this.readyResolvers.push({ resolve, reject }));
  }

  private resetSession(): void {
    this.sessionId = undefined;
    this.resumeUrl = undefined;
    this.seq = null;
  }

  private send(payload: GatewayPayload): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(payload));
  }

  /** One connection; resolves with its close code. */
  private async session(url: string, outer: AbortSignal): Promise<number> {
    const socket = this.options.connect ? this.options.connect(url) : openSocket(url, this.options.socket);
    this.socket = socket;
    const local = new AbortController();
    const signal = AbortSignal.any([outer, local.signal]);
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    let handshake = setTimeout(() => socket.close(4000, "HELLO timeout"), 20_000);
    let hello = false;
    let acked = true;
    const beat = () => this.send({ op: OP.HEARTBEAT, d: this.seq });
    const stopBeat = () => { clearTimeout(heartbeat); clearInterval(heartbeat); };

    const onMessage = async (ev: MessageEvent) => {
      if (signal.aborted) return;
      let payload: GatewayPayload;
      try {
        payload = JSON.parse(socketText(ev.data)) as GatewayPayload;
      } catch {
        return;
      }
      if (typeof payload.s === "number") this.seq = payload.s;
      switch (payload.op) {
        case OP.HELLO: {
          if (hello) return;
          hello = true;
          clearTimeout(handshake);
          handshake = setTimeout(() => socket.close(4000, "READY or RESUMED timeout"), 30_000);
          const interval = Number((payload.d as { heartbeat_interval?: number })?.heartbeat_interval ?? 41_250);
          heartbeat = setTimeout(() => {
            beat();
            heartbeat = setInterval(() => {
              if (!acked) {
                // Zombied connection: close with a non-1000 code so the session can resume.
                this.options.log.warn("discord heartbeat not acknowledged; reconnecting");
                socket.close(4000, "heartbeat timeout");
                return;
              }
              acked = false;
              beat();
            }, interval);
          }, Math.floor(interval * Math.random()));
          if (this.sessionId) {
            this.send({ op: OP.RESUME, d: { token: this.options.token, session_id: this.sessionId, seq: this.seq } });
          } else {
            this.send({
              op: OP.IDENTIFY,
              d: {
                token: this.options.token,
                intents: this.options.intents,
                properties: { os: "linux", browser: "tgseek", device: "tgseek" },
                shard: [0, 1],
              },
            });
          }
          break;
        }
        case OP.HEARTBEAT_ACK:
          acked = true;
          break;
        case OP.HEARTBEAT:
          beat();
          break;
        case OP.RECONNECT:
          socket.close(4000, "reconnect requested");
          break;
        case OP.INVALID_SESSION:
          if (!payload.d) this.resetSession();
          await sleep(1000 + Math.random() * 4000, signal).catch(() => undefined);
          socket.close(4000, "invalid session");
          break;
        case OP.DISPATCH: {
          const type = payload.t ?? "";
          if (type === "READY") {
            const d = payload.d as { session_id: string; resume_gateway_url?: string };
            this.sessionId = d.session_id;
            this.resumeUrl = d.resume_gateway_url;
          }
          try {
            await this.options.onDispatch(type, payload.d);
          } catch (err) {
            this.options.log.warn("discord dispatch failed", { type, err: errorMessage(err) });
          }
          if (type === "READY" || type === "RESUMED") {
            if (signal.aborted) return;
            clearTimeout(handshake);
            this.established = true;
            this.options.onStatus({ state: "connected", transport: "gateway" });
            for (const r of this.readyResolvers.splice(0)) r.resolve();
          }
          break;
        }
        default:
          break;
      }
    };

    socket.addEventListener("message", (ev) => void onMessage(ev as MessageEvent));
    try {
      await socketOpened(socket, signal);
      return await socketClosed(socket, signal);
    } finally {
      clearTimeout(handshake);
      stopBeat();
      local.abort();
      this.socket = undefined;
    }
  }

  close(): void {
    try { this.socket?.close(1000, "instance stopped"); } catch { /* ignore */ }
  }
}
