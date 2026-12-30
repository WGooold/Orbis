const MAX_NESTING_DEPTH = 512;
const MAX_KEY_BYTES = 128;
const MAX_STRING_VALUE_BYTES = 512;
const MAX_SCALAR_TOKEN_BYTES = 64;

const CONTAINER_OBJECT = 1;
const CONTAINER_ARRAY = 2;

const VALID_JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const NON_NEGATIVE_NUMBER_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function isJsonWhitespace(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a;
}

function isScalarStartByte(b: number): boolean {
  return b === 0x74 || b === 0x66 || b === 0x6e || b === 0x2d || (b >= 0x30 && b <= 0x39);
}

function isScalarContinuationByte(b: number): boolean {
  return (
    (b >= 0x30 && b <= 0x39) ||
    (b >= 0x61 && b <= 0x7a) ||
    (b >= 0x41 && b <= 0x5a) ||
    b === 0x2e ||
    b === 0x2b ||
    b === 0x2d
  );
}

function detachShortString(value: string): string {
  return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}

function decodeCapturedJsonString(bytes: readonly number[]): string | undefined {
  try {
    const parsed: unknown = JSON.parse(`"${Buffer.from(bytes).toString("utf8")}"`);
    return typeof parsed === "string" ? detachShortString(parsed) : undefined;
  } catch {
    return undefined;
  }
}

export interface OversizedJsonScanResult {
  readonly validObject: boolean;
  readonly strings: ReadonlyMap<string, string>;
  readonly numbers: ReadonlyMap<string, number>;
}

/**
 * Shared $O(N)$ streaming top-level scalar extractor for oversized JSONL rows
 * (`ClaudeTranscriptReader` > 128 MiB, `AgyDesktopTranscriptReader` > 64 MiB).
 *
 * Tracks string/escape framing, `{}` / `[]` bracket balance, and depth-1 object
 * members incrementally across 256 KiB chunks so oversized lines never allocate
 * full V8 strings, never trigger quadratic rescans, and reject truncated rows.
 */
export class OversizedJsonObjectScanner {
  readonly #wantedStrings: ReadonlySet<string>;
  readonly #wantedNumbers: ReadonlySet<string>;
  #bomStage: 0 | 1 | 2 | 3;
  #rootState: "beforeRoot" | "inRoot" | "afterRoot" = "beforeRoot";
  #invalid = false;
  readonly #stack: number[] = [];
  #rootSlot: "keyOrEmptyEnd" | "keyOnly" | "colon" | "value" | "commaOrEnd" = "keyOrEmptyEnd";
  #inString = false;
  #escaped = false;
  #capturingString: "none" | "key" | "value" = "none";
  #inRootScalar = false;
  #capturingNumber = false;
  readonly #captureBuf: number[] = [];
  #captureOverflow = false;
  #currentKey = "";
  readonly #strings = new Map<string, string>();
  readonly #numbers = new Map<string, number>();

  constructor(options: {
    stringKeys: readonly string[];
    numberKeys?: readonly string[] | undefined;
    allowLeadingBom?: boolean | undefined;
  }) {
    this.#wantedStrings = new Set(options.stringKeys);
    this.#wantedNumbers = new Set(options.numberKeys ?? []);
    this.#bomStage = options.allowLeadingBom ? 0 : 3;
  }

  #finishRootScalar(): boolean {
    if (this.#captureOverflow || this.#captureBuf.length === 0) return false;
    const raw = Buffer.from(this.#captureBuf).toString("utf8");
    const valid = raw === "true" || raw === "false" || raw === "null" || VALID_JSON_NUMBER_RE.test(raw);
    if (!valid) return false;
    if (this.#capturingNumber && this.#currentKey && NON_NEGATIVE_NUMBER_RE.test(raw)) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0) {
        this.#numbers.set(this.#currentKey, Math.floor(n));
      }
    }
    this.#inRootScalar = false;
    this.#capturingNumber = false;
    this.#captureBuf.length = 0;
    this.#captureOverflow = false;
    this.#rootSlot = "commaOrEnd";
    return true;
  }

  push(chunk: Buffer): void {
    const len = chunk.length;
    let i = 0;
    while (i < len) {
      if (this.#invalid) return;

      if (this.#bomStage < 3) {
        const lead = chunk[i]!;
        if (this.#bomStage === 0) {
          if (lead === 0xef) { this.#bomStage = 1; i++; continue; }
          this.#bomStage = 3;
        } else if (this.#bomStage === 1) {
          if (lead !== 0xbb) { this.#invalid = true; return; }
          this.#bomStage = 2; i++; continue;
        } else {
          if (lead !== 0xbf) { this.#invalid = true; return; }
          this.#bomStage = 3; i++; continue;
        }
      }

      if (this.#inString) {
        if (this.#capturingString === "none" && !this.#escaped) {
          while (i < len) {
            const c = chunk[i]!;
            if (c === 0x22 || c === 0x5c || c < 0x20) break;
            i++;
          }
          if (i >= len) return;
        }
        const b = chunk[i]!;
        if (b < 0x20) { this.#invalid = true; return; }
        if (this.#escaped) {
          this.#escaped = false;
          if (this.#capturingString !== "none") {
            const cap = this.#capturingString === "key" ? MAX_KEY_BYTES : MAX_STRING_VALUE_BYTES;
            if (this.#captureBuf.length < cap) this.#captureBuf.push(b);
            else this.#captureOverflow = true;
          }
          i++;
          continue;
        }
        if (b === 0x5c) {
          this.#escaped = true;
          if (this.#capturingString !== "none") {
            const cap = this.#capturingString === "key" ? MAX_KEY_BYTES : MAX_STRING_VALUE_BYTES;
            if (this.#captureBuf.length < cap) this.#captureBuf.push(b);
            else this.#captureOverflow = true;
          }
          i++;
          continue;
        }
        if (b === 0x22) {
          this.#inString = false;
          if (this.#capturingString === "key") {
            if (!this.#captureOverflow) {
              const decoded = decodeCapturedJsonString(this.#captureBuf);
              if (decoded === undefined) { this.#invalid = true; return; }
              this.#currentKey = decoded;
            } else {
              this.#currentKey = "";
            }
            this.#rootSlot = "colon";
          } else if (this.#capturingString === "value") {
            if (!this.#captureOverflow && this.#currentKey) {
              const decoded = decodeCapturedJsonString(this.#captureBuf);
              if (decoded === undefined) { this.#invalid = true; return; }
              this.#strings.set(this.#currentKey, decoded);
            }
            this.#rootSlot = "commaOrEnd";
          } else if (this.#stack.length === 1) {
            this.#rootSlot = "commaOrEnd";
          }
          this.#capturingString = "none";
          this.#captureBuf.length = 0;
          this.#captureOverflow = false;
          i++;
          continue;
        }
        if (this.#capturingString !== "none") {
          const cap = this.#capturingString === "key" ? MAX_KEY_BYTES : MAX_STRING_VALUE_BYTES;
          if (this.#captureBuf.length < cap) this.#captureBuf.push(b);
          else this.#captureOverflow = true;
        }
        i++;
        continue;
      }

      const b = chunk[i]!;
      if (this.#inRootScalar) {
        if (isScalarContinuationByte(b)) {
          if (this.#captureBuf.length < MAX_SCALAR_TOKEN_BYTES) this.#captureBuf.push(b);
          else this.#captureOverflow = true;
          i++;
          continue;
        }
        if (!this.#finishRootScalar()) { this.#invalid = true; return; }
        continue;
      }

      if (isJsonWhitespace(b)) { i++; continue; }
      if (b < 0x20) { this.#invalid = true; return; }

      if (this.#rootState === "beforeRoot") {
        if (b !== 0x7b) { this.#invalid = true; return; }
        this.#rootState = "inRoot";
        this.#stack.push(CONTAINER_OBJECT);
        this.#rootSlot = "keyOrEmptyEnd";
        i++;
        continue;
      }

      if (this.#rootState === "afterRoot") {
        this.#invalid = true;
        return;
      }

      if (this.#stack.length === 1) {
        if (this.#rootSlot === "keyOrEmptyEnd" || this.#rootSlot === "keyOnly") {
          if (b === 0x7d && this.#rootSlot === "keyOrEmptyEnd") {
            this.#stack.pop();
            this.#rootState = "afterRoot";
            i++;
            continue;
          }
          if (b !== 0x22) { this.#invalid = true; return; }
          this.#inString = true;
          this.#escaped = false;
          this.#capturingString = "key";
          this.#captureBuf.length = 0;
          this.#captureOverflow = false;
          i++;
          continue;
        }
        if (this.#rootSlot === "colon") {
          if (b !== 0x3a) { this.#invalid = true; return; }
          this.#rootSlot = "value";
          i++;
          continue;
        }
        if (this.#rootSlot === "value") {
          if (b === 0x22) {
            this.#inString = true;
            this.#escaped = false;
            this.#capturingString = this.#wantedStrings.has(this.#currentKey) ? "value" : "none";
            this.#captureBuf.length = 0;
            this.#captureOverflow = false;
            i++;
            continue;
          }
          if (b === 0x7b || b === 0x5b) {
            this.#stack.push(b === 0x7b ? CONTAINER_OBJECT : CONTAINER_ARRAY);
            this.#rootSlot = "commaOrEnd";
            i++;
            continue;
          }
          if (isScalarStartByte(b)) {
            this.#inRootScalar = true;
            this.#capturingNumber = this.#wantedNumbers.has(this.#currentKey);
            this.#captureBuf.length = 0;
            this.#captureBuf.push(b);
            this.#captureOverflow = false;
            i++;
            continue;
          }
          this.#invalid = true;
          return;
        }
        if (b === 0x2c) {
          this.#rootSlot = "keyOnly";
          i++;
          continue;
        }
        if (b === 0x7d) {
          this.#stack.pop();
          this.#rootState = "afterRoot";
          i++;
          continue;
        }
        this.#invalid = true;
        return;
      }

      // Depth >= 2: track string boundaries and `{}` / `[]` balance only.
      if (b === 0x22) {
        this.#inString = true;
        this.#escaped = false;
        this.#capturingString = "none";
      } else if (b === 0x7b) {
        if (this.#stack.length >= MAX_NESTING_DEPTH) { this.#invalid = true; return; }
        this.#stack.push(CONTAINER_OBJECT);
      } else if (b === 0x5b) {
        if (this.#stack.length >= MAX_NESTING_DEPTH) { this.#invalid = true; return; }
        this.#stack.push(CONTAINER_ARRAY);
      } else if (b === 0x7d) {
        if (this.#stack[this.#stack.length - 1] !== CONTAINER_OBJECT) { this.#invalid = true; return; }
        this.#stack.pop();
      } else if (b === 0x5d) {
        if (this.#stack[this.#stack.length - 1] !== CONTAINER_ARRAY) { this.#invalid = true; return; }
        this.#stack.pop();
      }
      i++;
    }
  }

  finish(): OversizedJsonScanResult {
    const validObject =
      !this.#invalid &&
      this.#rootState === "afterRoot" &&
      !this.#inString &&
      !this.#inRootScalar &&
      this.#stack.length === 0;
    return {
      validObject,
      strings: validObject ? this.#strings : new Map(),
      numbers: validObject ? this.#numbers : new Map(),
    };
  }
}
