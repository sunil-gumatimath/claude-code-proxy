// ============================================================================
// handlers/body.ts — bounded request-body reading
// ============================================================================

/** Thrown when a body exceeds MAX_BODY_BYTES. Callers map this to HTTP 413. */
export const BODY_TOO_LARGE = "BODY_TOO_LARGE";

/** Thrown when the client stops sending mid-body. Callers map this to 499. */
export const BODY_ABORTED = "BODY_ABORTED";

export function isBodyError(err: unknown, code: string): boolean {
	return err instanceof Error && err.message === code;
}

/**
 * Read a request body as text, bounded by `maxBytes`.
 *
 * Three independent limits apply, because any one of them alone is insufficient:
 *  - `content-length` is rejected up front when it already exceeds the cap;
 *  - chunks are counted as they arrive, so a missing or lying header cannot
 *    stream an unbounded body past the limit;
 *  - each individual read is raced against `readTimeoutMs`, so a client that
 *    opens a body and then stalls cannot hold the connection open indefinitely
 *    while staying under the byte cap.
 *
 * The per-read race is what actually unblocks a stalled upload: cancelling the
 * stream is not reliable while a `read()` is pending, so the timeout rejects
 * and the `finally` cancels afterwards.
 */
/**
 * Per-chunk deadline for reading a client's request body.
 *
 * Deliberately independent of UPSTREAM_TIMEOUT_MS: that one bounds the
 * upstream, while this bounds work arriving from the local client. They shared
 * an implicit 120 s, which meant raising UPSTREAM_TIMEOUT_MS for a slow model
 * silently did *not* extend how long a slow upload could take.
 */
export const DEFAULT_BODY_READ_TIMEOUT_MS = 120_000;

export async function readBodyLimited(
	req: Request,
	maxBytes: number,
	readTimeoutMs = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<string> {
	const declared = req.headers.get("content-length");
	if (declared && Number(declared) > maxBytes) {
		throw new Error(BODY_TOO_LARGE);
	}
	return readStreamLimited(req.body, maxBytes, readTimeoutMs);
}

/**
 * Read a byte stream as text with the same byte cap and per-read deadline as
 * `readBodyLimited`, for bodies that do not arrive as a client `Request`
 * (upstream error bodies, non-streaming upstream responses). Throws
 * `BODY_TOO_LARGE` / `BODY_ABORTED`; a reader rejection passes through as-is.
 */
export async function readStreamLimited(
	body: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	readTimeoutMs = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<string> {
	const reader = body?.getReader();
	if (!reader) return "";

	const chunks: Uint8Array[] = [];
	let total = 0;
	const decoder = new TextDecoder();
	let timer: ReturnType<typeof setTimeout> | undefined;

	const cancelQuietly = () => {
		void reader.cancel().catch(() => {});
	};

	try {
		for (;;) {
			// A fresh deadline per read: a slow-but-steady upload is legitimate,
			// a stalled one is not.
			const read = reader.read();
			const deadline = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(BODY_ABORTED)), readTimeoutMs);
			});
			const { done, value } = await Promise.race([read, deadline]);
			clearTimeout(timer);
			timer = undefined;
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) throw new Error(BODY_TOO_LARGE);
			chunks.push(value);
		}
	} catch (err) {
		cancelQuietly();
		throw err;
	} finally {
		if (timer) clearTimeout(timer);
	}

	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return decoder.decode(merged);
}
