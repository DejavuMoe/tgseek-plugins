/**
 * A fake `ChannelInstanceContext` for driver tests: scripted platform HTTP,
 * in-memory storage and vault, captured inbound events and status reports.
 */
import { expect, vi } from "bun:test";
import type { ChannelAdapter, ChannelInstanceContext } from "@tgseek/sdk";

// Capture the real scheduler before tests install fake timers.
const immediate = setImmediate;
export const tick = () => new Promise<void>((resolve) => immediate(resolve));

// Frames as completed by the host before they reach a Markdown adapter.
export const previewCases = [
  ["closed span", "Hello **wor**", "Hello **world**"],
  ["mid-link", "Hello docs", "Hello [docs](https://example.com/a) and [spec](https://example.com/b)."],
  ["CJK link", "请看文档", "请看[文档](https://example.com/doc)里的说明。"],
  ["partial table", "| Col A | Col B |\n| --- | --", "```\nCol A | Col B\n------+------\nval1  | val2\n```"],
  ["1700-character cap", "word ".repeat(340) + "…", "word ".repeat(360) + "done"],
] as const;

export async function checkPreviewExpiry(adapter: ChannelAdapter, chatId: string, deletions: () => RecordedCall[]) {
  vi.useFakeTimers({ now: 0 });
  try {
    const draft = (text: string) => adapter.streamPort!.sendDraft(chatId, 1, { text, format: "markdown" });
    await draft("A");
    vi.advanceTimersByTime(90_000);
    await draft("AB");
    vi.advanceTimersByTime(60_000); // Past the first frame's two-minute deadline.
    await tick();
    expect(deletions()).toHaveLength(0);
    await draft("ABC");
    vi.advanceTimersByTime(119_999);
    await tick();
    expect(deletions()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    await tick();
    expect(deletions()).toHaveLength(1);
    return deletions()[0]!;
  } finally {
    vi.useRealTimers();
  }
}

export async function checkDraftPreviews(adapter: ChannelAdapter, chatId: string, interval: number, edits: () => string[]) {
  vi.useFakeTimers({ now: 0 });
  try {
    const draft = (text: string, signal?: AbortSignal) =>
      adapter.streamPort!.sendDraft(chatId, 1, { text, format: "markdown" }, { signal });
    await draft("A");
    vi.advanceTimersByTime(400);
    await draft("AB");
    vi.advanceTimersByTime(interval - 401);
    expect(edits()).toEqual([]);
    vi.advanceTimersByTime(1);
    await tick();
    expect(edits()).toEqual(["AB ▌"]);
    await draft("ABC");
    await draft("ABCD");
    vi.advanceTimersByTime(interval);
    await tick();
    expect(edits()).toEqual(["AB ▌", "ABCD ▌"]);
    const controller = new AbortController();
    await draft("aborted", controller.signal);
    controller.abort();
    vi.advanceTimersByTime(interval);
    await tick();
    expect(edits()).toEqual(["AB ▌", "ABCD ▌"]);
    await draft("The answer is");
    await draft("The answer is 4");
    await adapter.port.send(chatId, { text: "The answer is 42.", format: "markdown" });
    vi.advanceTimersByTime(interval);
    await tick();
    expect(edits()).toEqual(["AB ▌", "ABCD ▌", "The answer is ▌", "The answer is 42."]);
    await draft("another");
    await draft("stopped");
    await adapter.stop();
    vi.advanceTimersByTime(interval);
    await tick();
    expect(edits()).toEqual(["AB ▌", "ABCD ▌", "The answer is ▌", "The answer is 42."]);
  } finally {
    vi.useRealTimers();
  }
}

export interface RecordedCall {
  url: URL;
  method: string;
  headers: Headers;
  /** Parsed JSON body, URL-encoded form fields, or FormData fields as strings. */
  body: any;
  raw: string | FormData | null;
}

export type Route = (call: RecordedCall) => Response | unknown | Promise<Response | unknown>;

export interface Harness<C> {
  ctx: ChannelInstanceContext<C>;
  calls: RecordedCall[];
  events: any[];
  statuses: Record<string, unknown>[];
  storage: Map<string, unknown>;
  logs: Array<{ level: string; msg: string; fields?: unknown }>;
  /** Calls whose path ends with `suffix`. */
  callsTo(suffix: string): RecordedCall[];
  abort(): void;
}

export interface HarnessOptions {
  instanceId?: string;
  platform?: string;
  secrets?: Record<string, string>;
  /** Answers platform calls; return a Response, or any JSON value (sent with status 200). Unmatched calls fail with 404. */
  route?: Route;
  actions?: Record<string, { kind: string; scopeKey: string; expiresAt: number }>;
  pending?: Array<[scopeKey: string, userId: string]>;
  proxyMode?: "inherit" | "direct" | "proxy";
}

async function bodyOf(init: RequestInit | undefined, headers: Headers): Promise<{ body: any; raw: string | FormData | null }> {
  const raw = init?.body;
  if (raw === undefined || raw === null) return { body: undefined, raw: null };
  if (raw instanceof FormData) {
    const fields: Record<string, string> = {};
    for (const [k, v] of raw.entries()) fields[k] = typeof v === "string" ? v : `<file ${(v as File).name}>`;
    return { body: fields, raw };
  }
  if (raw instanceof URLSearchParams) return { body: Object.fromEntries(raw), raw: raw.toString() };
  const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw as Uint8Array);
  const type = headers.get("content-type") ?? "";
  if (type.includes("application/x-www-form-urlencoded")) return { body: Object.fromEntries(new URLSearchParams(text)), raw: text };
  try {
    return { body: JSON.parse(text), raw: text };
  } catch {
    return { body: text, raw: text };
  }
}

export function harness<C>(config: C, options: HarnessOptions = {}): Harness<C> {
  const instanceId = options.instanceId ?? "inst1";
  const calls: RecordedCall[] = [];
  const events: any[] = [];
  const statuses: Record<string, unknown>[] = [];
  const storage = new Map<string, unknown>();
  const logs: Harness<C>["logs"] = [];
  const controller = new AbortController();
  const secrets = options.secrets ?? {};
  const pending = new Set((options.pending ?? []).map(([s, u]) => `${s}|${u}`));
  const log = (level: string) => (msg: string, fields?: unknown) => void logs.push({ level, msg, fields });

  const ctx = {
    instanceId,
    platform: options.platform ?? "test",
    name: "Test Bot",
    config,
    proxyMode: options.proxyMode ?? "direct",
    log: { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") },
    storage: {
      get: (key: string) => (storage.has(key) ? structuredClone(storage.get(key)) : undefined),
      set: (key: string, value: unknown) => void storage.set(key, structuredClone(value)),
      delete: (key: string) => storage.delete(key),
      keys: (prefix = "") => [...storage.keys()].filter((k) => k.startsWith(prefix)).sort(),
    },
    secrets: {
      resolve(name: string) {
        if (!(name in secrets)) throw new Error(`secret ${name} is not released to channel:${instanceId}`);
        return secrets[name]!;
      },
      has: (name: string) => name in secrets,
    },
    http: {
      async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        const { body, raw } = await bodyOf(init, headers);
        const call: RecordedCall = { url, method: (init?.method ?? "GET").toUpperCase(), headers, body, raw };
        calls.push(call);
        const answer = options.route ? await options.route(call) : undefined;
        if (answer instanceof Response) return answer;
        if (answer === undefined) return new Response(JSON.stringify({ error: "no route" }), { status: 404 });
        return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
    signal: controller.signal,
    webhookPath: `/webhooks/channel/${instanceId}`,
    wsPath: `/ws/channel/${instanceId}`,
    inbound: {
      async dispatch(event: unknown) {
        events.push(event);
        return true;
      },
    },
    actions: { lookup: (token: string) => options.actions?.[token] ?? null },
    verification: { isPending: (scopeKey: string, userId: string) => pending.has(`${scopeKey}|${userId}`) },
    reportStatus: (status: Record<string, unknown>) => void statuses.push(status),
  } as unknown as ChannelInstanceContext<C>;

  return {
    ctx,
    calls,
    events,
    statuses,
    storage,
    logs,
    callsTo: (suffix) => calls.filter((c) => c.url.pathname.endsWith(suffix)),
    abort: () => controller.abort(new Error("test finished")),
  };
}

/** Waits until `check` returns a truthy value (background webhook processing, socket frames). */
export async function until<T>(check: () => T, timeoutMs = 2000): Promise<NonNullable<T>> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value as NonNullable<T>;
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await Bun.sleep(5);
  }
}

type Listener = (ev: any) => void;

/** A scripted WebSocket client: the test plays the server side. */
export class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  binaryType = "blob";
  readonly sent: Array<string | Uint8Array> = [];
  private readonly listeners = new Map<string, Set<Listener>>();
  onSend?: (data: string | Uint8Array) => void;

  constructor(readonly url: string) {}

  addEventListener(type: string, fn: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  private emit(type: string, ev: unknown): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }

  send(data: string | Uint8Array): void {
    if (this.readyState !== 1) throw new Error("socket not open");
    this.sent.push(data);
    this.onSend?.(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.emit("close", { code, reason }));
  }

  // ---- server side
  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  receive(data: string | ArrayBuffer | Uint8Array): void {
    this.emit("message", { data: data instanceof Uint8Array ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data });
  }

  sentJson(): any[] {
    return this.sent.filter((d): d is string => typeof d === "string").map((d) => JSON.parse(d));
  }
}
