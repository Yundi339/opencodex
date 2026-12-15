/**
 * Retry a capacity decline that arrives INSIDE an already-200 SSE body.
 *
 * The WebSocket lane holds its prelude, so a decline that arrives after `response.created` is still
 * a pre-commit event and the attempt can be re-dialled. The SSE lane had no such hold: the backend
 * answered 200, emitted the prelude, then sent "Our servers are currently overloaded" as a stream
 * event, and that event went straight into the client (measured 2026-09-24 14:15-15:49: four such
 * turns, `transportPhase: terminal_sse`, `sendCount: 1`, nothing retryable left).
 *
 * This wrapper sits between the upstream body and the delivery layer, so it can do what the
 * delivery layer cannot: see the decline before the client does, throw that attempt away, and splice
 * the NEXT attempt's frames into the same body. The client never sees the declined attempt at all --
 * not its prelude, not the error -- and the response head it already received stays valid.
 *
 * Safety: only frames that carry no content are ever held, and a decline is only retried while
 * nothing has been forwarded. Once any content frame is out, a resend would generate a second answer
 * for the same turn, so the decline is passed through and the client's own retry owns the outcome.
 */

/**
 * Measured sheds arrive 8 to 57 seconds after the prelude. Waiting that long costs the client only
 * the early `response.created`: a comment still goes out for every upstream read.
 */
const DEFAULT_HOLD_MS = 60_000;

export interface SsePreludeDeclineRetryOptions {
  /** Waits before each resend, indexed by rung; its length is the resend budget. */
  delaysMs: readonly number[];
  /** Perform one more physical send. Null when the caller has no rung left to spend. */
  resend: (rung: number) => Promise<Response | null>;
  /** How long prelude frames may be held before they are released unconditionally. */
  holdMs?: number;
  /** Host label for logs. */
  label?: string;
  /** Abort while waiting between resends. */
  signal?: AbortSignal;
  /**
   * Restate the in-memory identity markers on the rebuilt Response (`carryResponseMarkers`).
   * Injected by the dispatch owner: this module sits under the retry helper, and importing the
   * server-side markers from here would close an import cycle.
   */
  carryMarkers?: (source: Response, rewrapped: Response) => Response;
  /**
   * Wrap a body whose content-type is not `text/event-stream`.
   *
   * The caller opts in when it knows this endpoint speaks the Responses event protocol, because a
   * decline that arrives with a wrong or missing content-type is the one shape this wrapper used to
   * pass straight through: measured 2026-09-26 09:28/09:38, two native gpt-6-sol turns were shed
   * with "Our servers are currently overloaded", recorded `terminal_sse` + `sendCount: 1`, and
   * this wrapper never logged a line -- it had returned the response unchanged on the content-type
   * check. Only content-free frames are ever held, so widening the check cannot hide an answer.
   */
  acceptAnyContentType?: boolean;
  /**
   * How long a stream may produce nothing content-bearing before this attempt is re-dialled ONCE.
   *
   * The SSE lane had no such bound: measured 2026-09-27, a turn sat on upstream keepalives for eight
   * minutes and then took the decline, and the client waited all of it. Zero disables the bound.
   */
  stallMs?: number;
}

/** The stall bound, overridable with OCX_SSE_STALL_MS (0 .. 10min, zero = off). */
function stallMsFromEnv(): number {
  const parsed = Number(process.env.OCX_SSE_STALL_MS);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 600_000) return DEFAULT_STALL_MS;
  return Math.floor(parsed);
}

const PRELUDE_TYPES: ReadonlySet<string> = new Set(["response.created", "response.in_progress"]);
/**
 * Payload-free control frames the backend may interleave.
 *
 * Measured 2026-09-27: a long turn sent \`{"type":"keepalive"}\` while it produced nothing, that frame
 * counted as delivered content (it is outside the \`response.*\`/\`codex.*\` namespaces this module knew),
 * and the shed that followed eight minutes later was therefore not retryable. A keepalive is proof of
 * life, not of output.
 */
const CONTROL_TYPES: ReadonlySet<string> = new Set(["keepalive", "heartbeat", "ping", "pong", "noop"]);
/**
 * How long a stream may produce no content-bearing frame before the attempt is re-dialled once.
 *
 * Four minutes, not two: legitimate first content on this lane has been measured at 141s, so a
 * tighter bound would throw away work that was about to arrive. The pathology it exists for was
 * eight minutes of keepalives followed by a decline (2026-09-27). One re-dial, never a loop.
 */
const DEFAULT_STALL_MS = 240_000;

/**
 * Whether a frame carries something the user can see, which is what makes a resend impossible.
 *
 * The first version counted every non-prelude frame, so a shed that arrived after
 * `response.output_item.added` was refused with "content already delivered" even though the client
 * had no text at all: measured 2026-09-26 10:01:04, a 24.5s turn ended 503 with no first output and
 * the wrapper logged exactly that. Structural frames are now HELD like the prelude, so a decline
 * that follows them is still pre-delivery and the attempt can be re-dialled; the held frames are
 * flushed in order the moment real content arrives, so a healthy turn is unchanged apart from a few
 * milliseconds of ordering.
 *
 * Anything unrecognised counts as content: a frame this module cannot classify must never be
 * thrown away on a guess.
 */
function isContentFrame(frameText: string, type: string | undefined): boolean {
  // A frame with no data line at all is an SSE comment: a keepalive by definition.
  if (type === undefined) return frameText.split("\n").some(line => line.startsWith("data:"));
  if (CONTROL_TYPES.has(type)) return false;
  if (type.endsWith(".delta")) return true;
  // A .done frame is only content when it actually carries payload. An item that produced no
  // deltas closes with an empty .done, and counting that as delivered content is what refused the
  // retry on two turns whose client had received nothing at all: measured 2026-09-26 20:15:28 and
  // 20:33:54, both 503 with firstOutputMs null, while the only .delta types that set that field
  // (output_text, reasoning_summary_text, reasoning_text) had never arrived.
  if (type.endsWith(".done")) return doneFrameCarriesPayload(frameText);
  if (type === "response.completed" || type === "response.failed" || type === "response.incomplete") return true;
  if (type === "error") return true;
  // Structural frames (output_item.added, content_part.added, reasoning part markers, ...) are
  // holdable; everything else in the response.* namespace is treated as payload-bearing.
  return !(type.startsWith("response.") || type.startsWith("codex."));
}

function decodeFrame(frame: Uint8Array): string {
  return new TextDecoder().decode(frame);
}

/** The `type` of an SSE frame, or undefined when it is not a JSON event we recognise. */
function frameType(text: string): string | undefined {
  const dataLine = text.split("\n").filter(line => line.startsWith("data:")).pop();
  if (!dataLine) return undefined;
  try {
    const parsed = JSON.parse(dataLine.slice(5).trim()) as { type?: unknown };
    return typeof parsed?.type === "string" ? parsed.type : undefined;
  } catch {
    return undefined;
  }
}

function isCapacityDecline(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("overloaded") || lower.includes("capacity") || lower.includes("server_is_overloaded");
}

/**
 * Whether a `*.done` frame carries any payload worth keeping.
 *
 * Read conservatively: an unparsable frame, or one this function does not understand, counts as
 * payload-bearing, so the only frames it clears are the ones that provably describe nothing --
 * an output item closed without text, arguments or a refusal.
 */
function doneFrameCarriesPayload(frameText: string): boolean {
  const dataLine = frameText.split("\n").filter(line => line.startsWith("data:")).pop();
  if (!dataLine) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLine.slice(5).trim());
  } catch {
    return true;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
  const event = parsed as Record<string, unknown>;
  for (const key of ["text", "arguments", "delta", "output_text", "refusal"]) {
    const value = event[key];
    if (typeof value === "string" && value.length > 0) return true;
  }
  const item = event.item;
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    if (typeof record.arguments === "string" && record.arguments.length > 0) return true;
    if (typeof record.text === "string" && record.text.length > 0) return true;
    const content = record.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object" || Array.isArray(part)) continue;
        const partRecord = part as Record<string, unknown>;
        for (const key of ["text", "arguments", "refusal"]) {
          const value = partRecord[key];
          if (typeof value === "string" && value.length > 0) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Whether one frame is a capacity decline about THIS turn rather than an answer that quotes it.
 *
 * The difference matters: a successful completion carries the assistant's own text, and this very
 * investigation's answers contain the word "overloaded". So a completed frame only counts when the
 * response it reports actually FAILED; error-shaped frames and unparsable frames count on the
 * capacity text alone, which is the shape the backend uses when it declines a turn.
 */
function isDeclineFrame(frameText: string, type: string | undefined): boolean {
  if (!isCapacityDecline(frameText)) return false;
  // A body with no event framing can be a whole JSON answer rather than a stream, and an answer is
  // allowed to contain these words (this investigation's own replies do). Without a frame type the
  // verdict must therefore be explicit, not merely mentioned.
  if (type === undefined) {
    return /"server_is_overloaded"|"type"\s*:\s*"error"|"status"\s*:\s*"failed"|"code"\s*:\s*"(?:server_is_overloaded|capacity)"/.test(frameText);
  }
  if (type === "error" || type === "response.failed") return true;
  if (type !== "response.completed") return false;
  const dataLine = frameText.split("\n").filter(line => line.startsWith("data:")).pop();
  if (!dataLine) return false;
  try {
    const parsed = JSON.parse(dataLine.slice(5).trim()) as { response?: { status?: unknown } };
    return parsed?.response?.status === "failed";
  } catch {
    return false;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason ?? new Error("aborted")); };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Bytes this wrapper may keep back before it stops inspecting and relays the stream as it is. */
const MAX_HELD_BYTES = 1024 * 1024;

/** Sent in place of frames that are being held, so every layer downstream sees the upstream read. */
const ACTIVITY_COMMENT = new TextEncoder().encode(": upstream activity\n\n");

/** A frame marked `replayUnsafe` may already have had side effects: it ends the hold like content. */
function isReplayUnsafeFrame(frameText: string): boolean {
  return frameText.includes("\"replayUnsafe\"") && !/"replayUnsafe"\s*:\s*false/.test(frameText);
}

/** Partial output can ride on a lifecycle or failure frame instead of its own event. */
function carriesOutput(frameText: string): boolean {
  if (!frameText.includes("\"output\"")) return false;
  const dataLine = frameText.split("\n").filter(line => line.startsWith("data:")).pop();
  try {
    const event = JSON.parse(dataLine?.slice(5).trim() ?? "") as { output?: unknown; response?: { output?: unknown } | null };
    return [event.output, event.response?.output].some(output => output != null && (!Array.isArray(output) || output.length > 0));
  } catch {
    return true;
  }
}

const forbidsResend = (frameText: string): boolean => isReplayUnsafeFrame(frameText) || carriesOutput(frameText);

/** Split off the complete frames; both LF and CRLF blank lines end one. */
function splitFrames(bytes: Uint8Array): { frames: Uint8Array[]; rest: Uint8Array<ArrayBuffer> } {
  const frames: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i + 1 < bytes.byteLength; i++) {
    if (bytes[i] !== 10) continue;
    const end = bytes[i + 1] === 10 ? i + 2 : bytes[i + 1] === 13 && bytes[i + 2] === 10 ? i + 3 : 0;
    if (end === 0) continue;
    frames.push(bytes.slice(start, end));
    start = end;
    i = end - 1;
  }
  return { frames, rest: new Uint8Array(bytes.subarray(start)) };
}

/**
 * Pull-driven on purpose. The layers below measure silence, choose a reset replacement and bound
 * memory on the bytes they read from here, so this wrapper reads only when asked, announces a held
 * frame with a comment, and delivers what it holds before it reports an error.
 */
export function withSsePreludeDeclineRetry(
  response: Response,
  options: SsePreludeDeclineRetryOptions,
): Response {
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.body) return response;
  if (!contentType.includes("text/event-stream") && options.acceptAnyContentType !== true) return response;
  const holdMs = options.holdMs ?? DEFAULT_HOLD_MS;
  const stallMs = options.stallMs ?? stallMsFromEnv();
  let reader = response.body.getReader();
  let reading: ReturnType<typeof reader.read> | undefined;
  let buffer = new Uint8Array(0);
  let held: Uint8Array[] = [];
  let heldBytes = 0;
  let out: Uint8Array[] = [];
  /** Nothing is inspected or retried any more: the rest of the body is relayed unchanged. */
  let released = false;
  let rung = 0;
  let stallBounces = 0;
  let attemptStartedAt = 0;
  let holdStartedAt: number | undefined;
  let ended: { error?: unknown } | undefined;
  let cancelled = false;

  const label = options.label ? " (" + options.label + ")" : "";
  const release = (...more: Uint8Array[]): void => {
    released = true;
    out.push(...held, ...more);
    if (buffer.byteLength > 0) out.push(buffer);
    held = [];
    heldBytes = 0;
    buffer = new Uint8Array(0);
  };
  /** Swap in the next physical attempt. False when there is none, and this body must be delivered. */
  const splice = async (): Promise<boolean> => {
    try {
      const next = await options.resend(rung);
      const nextType = next?.headers.get("content-type") ?? "";
      // Only another STREAM may be spliced in: a non-ok answer (a refusal, a budget error) has no
      // frames to give the client, and its JSON body would land inside an event stream.
      if (!next?.body || !next.ok
        || (!nextType.includes("text/event-stream") && options.acceptAnyContentType !== true)) {
        void next?.body?.cancel().catch(() => undefined);
        throw new Error("no further stream attempt available");
      }
      void reader.cancel().catch(() => undefined);
      reader = next.body.getReader();
      if (cancelled) void reader.cancel().catch(() => undefined);
      reading = undefined;
      buffer = new Uint8Array(0);
      held = [];
      heldBytes = 0;
      attemptStartedAt = Date.now();
      holdStartedAt = undefined;
      return true;
    } catch (error) {
      console.warn("[upstream-retry] sse prelude decline could not be retried: " + (error instanceof Error ? error.name : typeof error));
      return false;
    }
  };
  /** Throw this attempt away and splice the next one in, or say that the decline must be delivered. */
  const retryDecline = async (): Promise<boolean> => {
    if (rung >= options.delaysMs.length) return false;
    const waitMs = options.delaysMs[rung]!;
    rung += 1;
    console.warn("[upstream-retry] sse prelude declined before any content" + label
      + " - resending in " + waitMs + "ms (" + rung + "/" + options.delaysMs.length + ")");
    try {
      await sleep(waitMs, options.signal);
    } catch {
      return false;
    }
    return await splice();
  };
  /** Judge frames in order. True once the rest has been dealt with: replaced, or released as it is. */
  const judge = async (frames: Uint8Array[]): Promise<boolean> => {
    for (const [index, frame] of frames.entries()) {
      const text = decodeFrame(frame);
      const type = frameType(text);
      if (isDeclineFrame(text, type) && !forbidsResend(text)) {
        if (!(await retryDecline())) release(...frames.slice(index));
        return true;
      }
      const comment = type === undefined && text.startsWith(":");
      if (comment) { out.push(frame); continue; }
      const prelude = type !== undefined && (PRELUDE_TYPES.has(type) || type.startsWith("codex.") || !isContentFrame(text, type));
      if (forbidsResend(text) || !prelude) {
        release(...frames.slice(index));
        return true;
      }
      held.push(frame);
      heldBytes += frame.byteLength;
      holdStartedAt ??= Date.now();
    }
    return false;
  };
  /** Wait for upstream bytes, but no longer than the hold or stall bound that applies now. */
  const readOrTimeout = async () => {
    reading ??= reader.read();
    if (released) return await reading;
    const now = Date.now();
    const bounds = [
      ...(holdStartedAt === undefined ? [] : [holdStartedAt + holdMs - now]),
      ...(stallMs > 0 && stallBounces < 1 ? [attemptStartedAt + stallMs - now] : []),
    ];
    if (bounds.length === 0) return await reading;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">(resolve => {
      timer = setTimeout(() => resolve("expired"), Math.max(0, Math.min(...bounds)));
    });
    try { return await Promise.race([reading, expired]); } finally { clearTimeout(timer); }
  };
  const step = async (): Promise<void> => {
    const result = await readOrTimeout();
    if (result === "expired") {
      if (stallMs > 0 && stallBounces < 1 && Date.now() - attemptStartedAt >= stallMs) {
        stallBounces += 1;
        console.warn("[upstream-retry] sse stream produced no content for "
          + (stallMs < 1000 ? stallMs + "ms" : Math.round(stallMs / 1000) + "s") + " - re-dialling once" + label);
        if (await splice()) return;
      }
      release();
      return;
    }
    reading = undefined;
    if (result.done) {
      if (!released && buffer.byteLength > 0) {
        const tail = buffer;
        buffer = new Uint8Array(0);
        if (await judge([tail]) && !released) return;
      }
      if (!released) release();
      ended = {};
      return;
    }
    if (released) { out.push(result.value); return; }
    const joined = new Uint8Array(buffer.byteLength + result.value.byteLength);
    joined.set(buffer);
    joined.set(result.value, buffer.byteLength);
    const split = splitFrames(joined);
    buffer = split.rest;
    if (await judge(split.frames)) return;
    if (heldBytes + buffer.byteLength > MAX_HELD_BYTES) release();
    else if (out.length === 0 && held.length > 0) out.push(ACTIVITY_COMMENT);
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (attemptStartedAt === 0) attemptStartedAt = Date.now();
      while (!cancelled) {
        if (out.length > 0) {
          for (const frame of out.splice(0)) controller.enqueue(frame);
          return;
        }
        if (ended) {
          if ("error" in ended) controller.error(ended.error);
          else controller.close();
          return;
        }
        try {
          await step();
        } catch (error) {
          reading = undefined;
          if (!released) release();
          ended = { error };
        }
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  // The spliced body is still the same response: restate the identity markers the layers above
  // key on (a rebuilt Response carries none of them, and this wrapper sees every canonical
  // WebSocket stream as well as every HTTP one).
  const spliced = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  });
  return options.carryMarkers?.(response, spliced) ?? spliced;
}
