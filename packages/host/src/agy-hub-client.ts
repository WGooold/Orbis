import { TextDecoder, TextEncoder } from "node:util";

export const AGY_LANGUAGE_SERVER_SERVICE = "exa.language_server_pb.LanguageServerService" as const;

const MAX_UNARY_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_CONNECT_FRAME_BYTES = 32 * 1024 * 1024;
const DEFAULT_UNARY_TIMEOUT_MS = 30_000;
const HTTP_SCHEME = "http:";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export type AgyHubFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function buildLoopbackOrigin(host: string, port: number, scheme = HTTP_SCHEME): string {
  const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${scheme}//${bracketed}:${port}`;
}

export class AgyHubRpcError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 500) {
    super(message || code || "Antigravity Hub RPC error");
    this.name = "AgyHubRpcError";
    this.code = code || "unknown";
    this.httpStatus = httpStatus;
  }
}

export function encodeConnectJsonEnvelope(payload: unknown): Uint8Array {
  const body = utf8Encoder.encode(JSON.stringify(payload ?? {}));
  const frame = new Uint8Array(5 + body.byteLength);
  frame[0] = 0x00;
  new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(1, body.byteLength, false);
  frame.set(body, 5);
  return frame;
}

export interface DecodedConnectFrame {
  readonly endStream: boolean;
  readonly payload: Record<string, unknown>;
}

/** Incremental parser for `application/connect+json` 5-byte length-prefixed envelopes. */
export class ConnectJsonFrameDecoder {
  #chunks: Uint8Array[] = [];
  #bufferedBytes = 0;

  get pendingBytes(): number {
    return this.#bufferedBytes;
  }

  push(chunk: Uint8Array): DecodedConnectFrame[] {
    if (chunk.byteLength === 0) return [];
    this.#chunks.push(chunk);
    this.#bufferedBytes += chunk.byteLength;

    const frames: DecodedConnectFrame[] = [];
    while (this.#bufferedBytes >= 5) {
      const header = this.#peekBytes(5);
      const flags = header[0]!;
      if ((flags & 0x01) !== 0) {
        this.reset();
        throw new AgyHubRpcError("internal", "Unsupported compressed Connect-RPC envelope", 200);
      }
      const length = new DataView(header.buffer, header.byteOffset, 5).getUint32(1, false);
      if (length > MAX_CONNECT_FRAME_BYTES) {
        this.reset();
        throw new AgyHubRpcError("resource_exhausted", "Antigravity Hub frame payload too large", 200);
      }
      if (this.#bufferedBytes < 5 + length) break;

      this.#consumeBytes(5);
      const payloadBytes = this.#consumeBytes(length);
      const text = length === 0 ? "{}" : utf8Decoder.decode(payloadBytes);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new AgyHubRpcError("internal", "Malformed JSON in Antigravity Hub stream frame", 200);
      }
      if (!isRecord(parsed)) {
        throw new AgyHubRpcError("internal", "Non-object JSON in Antigravity Hub stream frame", 200);
      }
      frames.push({
        endStream: (flags & 0x02) !== 0,
        payload: parsed,
      });
    }
    if (this.#bufferedBytes > MAX_CONNECT_FRAME_BYTES + 5) {
      this.reset();
      throw new AgyHubRpcError("resource_exhausted", "Antigravity Hub stream frame exceeded maximum size", 200);
    }
    return frames;
  }

  reset(): void {
    this.#chunks = [];
    this.#bufferedBytes = 0;
  }

  #peekBytes(count: number): Uint8Array {
    const first = this.#chunks[0];
    if (first && first.byteLength >= count) {
      return first.subarray(0, count);
    }
    const out = new Uint8Array(count);
    let copied = 0;
    for (const part of this.#chunks) {
      const take = Math.min(part.byteLength, count - copied);
      out.set(part.subarray(0, take), copied);
      copied += take;
      if (copied === count) break;
    }
    return out;
  }

  #consumeBytes(count: number): Uint8Array {
    if (count === 0) return new Uint8Array(0);
    const first = this.#chunks[0];
    if (first && first.byteLength === count) {
      this.#chunks.shift();
      this.#bufferedBytes -= count;
      return first;
    }
    if (first && first.byteLength > count) {
      const slice = first.subarray(0, count);
      this.#chunks[0] = first.subarray(count);
      this.#bufferedBytes -= count;
      return slice;
    }
    const out = new Uint8Array(count);
    let copied = 0;
    while (copied < count && this.#chunks.length > 0) {
      const head = this.#chunks[0]!;
      const need = count - copied;
      if (head.byteLength <= need) {
        out.set(head, copied);
        copied += head.byteLength;
        this.#chunks.shift();
      } else {
        out.set(head.subarray(0, need), copied);
        this.#chunks[0] = head.subarray(need);
        copied += need;
      }
    }
    this.#bufferedBytes -= copied;
    return out;
  }
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new AgyHubRpcError("resource_exhausted", "Antigravity Hub response exceeded byte limit", response.status);
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const bytes = await readBoundedBytes(response, maxBytes);
  return bytes.byteLength === 0 ? "" : utf8Decoder.decode(bytes);
}

function parseConnectErrorBody(rawText: string, status: number): AgyHubRpcError {
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) {
        const errNode = isRecord(parsed.error) ? parsed.error : parsed;
        const code = typeof errNode.code === "string" && errNode.code.trim()
          ? errNode.code.trim()
          : status === 401
            ? "unauthenticated"
            : status === 403
              ? "permission_denied"
              : "unknown";
        const message = typeof errNode.message === "string" && errNode.message.trim()
          ? errNode.message.trim()
          : trimmed.slice(0, 512);
        return new AgyHubRpcError(code, message, status);
      }
    } catch {
      // Fall back to plain status text below.
    }
  }
  const fallbackCode = status === 401 ? "unauthenticated" : status === 403 ? "permission_denied" : `http_${status}`;
  return new AgyHubRpcError(fallbackCode, trimmed.slice(0, 512) || `HTTP ${status}`, status);
}

export interface AgyHubStreamSubscription {
  close(): void;
  readonly done: Promise<void>;
}

export interface AgyHubStreamCallbacks<T = Record<string, unknown>> {
  readonly onMessage: (message: T) => void;
  readonly onError?: ((error: Error) => void) | undefined;
  readonly onEnd?: (() => void) | undefined;
}

export interface AgyHubRpcConnection {
  readonly origin: string;
  call<T = Record<string, unknown>>(
    method: string,
    body?: Record<string, unknown>,
    options?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined },
  ): Promise<T>;
  stream<T = Record<string, unknown>>(
    method: string,
    body: Record<string, unknown>,
    callbacks: AgyHubStreamCallbacks<T>,
    options?: { signal?: AbortSignal | undefined },
  ): AgyHubStreamSubscription;
  mintBootstrapUrl(options?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined }): Promise<string>;
  close(): void;
}

export async function exchangeAgyHubBootstrapToken(options: {
  origin: string;
  bootstrapToken: string;
  fetcher?: AgyHubFetch | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}): Promise<string> {
  const fetcher = options.fetcher ?? fetch;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 8_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const endpointUrl = new URL("/auth", options.origin);
  const response = await fetcher(endpointUrl.href, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: endpointUrl.origin,
    },
    body: JSON.stringify({ bootstrapToken: options.bootstrapToken }),
    redirect: "error",
    signal,
  });
  const text = await readBoundedText(response, 64 * 1024);
  if (!response.ok) {
    throw parseConnectErrorBody(text, response.status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AgyHubRpcError("internal", "Antigravity Hub /auth 返回了无效 JSON", response.status);
  }
  const token = isRecord(parsed) && typeof parsed.sessionToken === "string" ? parsed.sessionToken.trim() : "";
  if (!token) {
    throw new AgyHubRpcError("unauthenticated", "Antigravity Hub 未返回有效的 sessionToken", response.status);
  }
  return token;
}

export class AgyHubClient implements AgyHubRpcConnection {
  readonly origin: string;
  readonly #token: string;
  readonly #fetcher: AgyHubFetch;
  readonly #abort = new AbortController();
  #closed = false;

  constructor(options: { origin: string; token: string; fetcher?: AgyHubFetch | undefined }) {
    const parsed = new URL(options.origin);
    this.origin = parsed.origin;
    this.#token = options.token;
    this.#fetcher = options.fetcher ?? fetch;
  }

  #methodUrl(method: string): string {
    return new URL(`/${AGY_LANGUAGE_SERVER_SERVICE}/${encodeURIComponent(method)}`, this.origin).href;
  }

  async call<T = Record<string, unknown>>(
    method: string,
    body: Record<string, unknown> = {},
    options?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined },
  ): Promise<T> {
    if (this.#closed) {
      throw new AgyHubRpcError("canceled", "Antigravity Hub client is closed", 0);
    }
    const signals: AbortSignal[] = [this.#abort.signal];
    if (options?.signal) signals.push(options.signal);
    const timeoutMs = options?.timeoutMs ?? DEFAULT_UNARY_TIMEOUT_MS;
    if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
    const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);

    const response = await this.#fetcher(this.#methodUrl(method), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        "x-codeium-csrf-token": this.#token,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });

    const rawText = await readBoundedText(response, MAX_UNARY_RESPONSE_BYTES);
    if (!response.ok) {
      throw parseConnectErrorBody(rawText, response.status);
    }
    if (!rawText.trim()) return {} as T;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new AgyHubRpcError("internal", `Invalid JSON response from ${method}`, response.status);
    }
    if (!isRecord(parsed)) {
      throw new AgyHubRpcError("internal", `Non-object JSON response from ${method}`, response.status);
    }
    return parsed as T;
  }

  stream<T = Record<string, unknown>>(
    method: string,
    body: Record<string, unknown>,
    callbacks: AgyHubStreamCallbacks<T>,
    options?: { signal?: AbortSignal | undefined },
  ): AgyHubStreamSubscription {
    const streamAbort = new AbortController();
    let closedByCaller = false;

    const close = () => {
      if (closedByCaller) return;
      closedByCaller = true;
      streamAbort.abort();
    };

    const signals: AbortSignal[] = [this.#abort.signal, streamAbort.signal];
    if (options?.signal) signals.push(options.signal);
    const combinedSignal = AbortSignal.any(signals);

    const done = (async () => {
      if (this.#closed || combinedSignal.aborted) return;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const envelope = encodeConnectJsonEnvelope(body);
        const response = await this.#fetcher(this.#methodUrl(method), {
          method: "POST",
          headers: {
            "content-type": "application/connect+json",
            "connect-protocol-version": "1",
            "x-codeium-csrf-token": this.#token,
          },
          body: new Uint8Array(envelope),
          redirect: "error",
          signal: combinedSignal,
        });

        if (!response.ok) {
          const rawBytes = await readBoundedBytes(response, 256 * 1024);
          if (response.headers.get("content-type")?.includes("application/connect+json") && rawBytes.byteLength >= 5) {
            let decodedFrames: DecodedConnectFrame[] = [];
            try {
              decodedFrames = new ConnectJsonFrameDecoder().push(rawBytes);
            } catch {
              decodedFrames = [];
            }
            const end = decodedFrames.find(f => f.endStream && isRecord(f.payload.error));
            if (end && isRecord(end.payload.error)) {
              const errObj = end.payload.error;
              throw new AgyHubRpcError(
                typeof errObj.code === "string" ? errObj.code : "unknown",
                typeof errObj.message === "string" ? errObj.message : `HTTP ${response.status}`,
                response.status,
              );
            }
          }
          const text = rawBytes.byteLength === 0 ? "" : utf8Decoder.decode(rawBytes);
          throw parseConnectErrorBody(text, response.status);
        }

        if (!response.body) {
          if (!closedByCaller && !this.#closed && !options?.signal?.aborted) {
            callbacks.onEnd?.();
          }
          return;
        }

        reader = response.body.getReader();
        const decoder = new ConnectJsonFrameDecoder();
        let sawEndStream = false;

        while (true) {
          const { done: eof, value } = await reader.read();
          if (eof) break;
          if (!value || value.byteLength === 0) continue;
          const frames = decoder.push(value);
          for (const frame of frames) {
            if (closedByCaller || this.#closed || options?.signal?.aborted) return;
            if (frame.endStream) {
              sawEndStream = true;
              if (isRecord(frame.payload.error)) {
                const errObj = frame.payload.error;
                const code = typeof errObj.code === "string" ? errObj.code : "unknown";
                const msg = typeof errObj.message === "string" ? errObj.message : "Connect stream error";
                throw new AgyHubRpcError(code, msg, response.status);
              }
              callbacks.onEnd?.();
              return;
            }
            callbacks.onMessage(frame.payload as T);
          }
        }

        if (closedByCaller || this.#closed || options?.signal?.aborted) return;
        if (decoder.pendingBytes > 0) {
          throw new AgyHubRpcError("unavailable", "Antigravity Hub stream ended mid-frame", 200);
        }
        if (!sawEndStream) {
          callbacks.onEnd?.();
        }
      } catch (error) {
        if (closedByCaller || this.#closed || options?.signal?.aborted) return;
        const normalized = error instanceof Error ? error : new Error(String(error));
        callbacks.onError?.(normalized);
      } finally {
        if (reader) {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
    })();

    return { close, done };
  }

  async mintBootstrapUrl(options?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined }): Promise<string> {
    if (this.#closed) {
      throw new AgyHubRpcError("canceled", "Antigravity Hub client is closed", 0);
    }
    const signals: AbortSignal[] = [this.#abort.signal, AbortSignal.timeout(options?.timeoutMs ?? 8_000)];
    if (options?.signal) signals.push(options.signal);
    const response = await this.#fetcher(new URL("/auth/mint", this.origin).href, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-codeium-csrf-token": this.#token,
      },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.any(signals),
    });
    const text = await readBoundedText(response, 64 * 1024);
    if (!response.ok) {
      throw parseConnectErrorBody(text, response.status);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AgyHubRpcError("internal", "Antigravity Hub /auth/mint 返回了无效 JSON", response.status);
    }
    const bootstrapToken = isRecord(parsed) && typeof parsed.bootstrapToken === "string"
      ? parsed.bootstrapToken.trim()
      : "";
    if (!bootstrapToken) {
      throw new AgyHubRpcError("internal", "Antigravity Hub 未返回有效的 bootstrapToken", response.status);
    }
    const parsedOrigin = new URL(this.origin);
    const port = parsedOrigin.port
      ? Number(parsedOrigin.port)
      : (parsedOrigin.protocol === "https:" ? 443 : 80);
    const browserHost = parsedOrigin.hostname === "127.0.0.1" ? "localhost" : parsedOrigin.hostname;
    return `${buildLoopbackOrigin(browserHost, port, parsedOrigin.protocol)}/#t=${encodeURIComponent(bootstrapToken)}`;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort();
  }
}
