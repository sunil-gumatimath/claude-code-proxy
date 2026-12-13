// ============================================================================
// tests/body.test.ts — bounded stream/body reading (handlers/body.ts)
// ============================================================================

import { describe, expect, test } from "bun:test";
import { BODY_ABORTED, BODY_TOO_LARGE, readStreamLimited } from "../src/handlers/body";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
	const enc = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
			controller.close();
		},
	});
}

describe("readStreamLimited", () => {
	test("returns the decoded body under the cap", async () => {
		await expect(readStreamLimited(streamOf(["hello ", "world"]), 100)).resolves.toBe(
			"hello world",
		);
	});

	test("a null body reads as empty", async () => {
		await expect(readStreamLimited(null, 100)).resolves.toBe("");
	});

	test("exceeding maxBytes rejects with BODY_TOO_LARGE", async () => {
		await expect(readStreamLimited(streamOf(["123456", "78901"]), 10)).rejects.toThrow(
			BODY_TOO_LARGE,
		);
	});

	test("a stalled stream rejects with BODY_ABORTED after the per-read deadline", async () => {
		const enc = new TextEncoder();
		const stalled = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(enc.encode("partial"));
				// Never enqueues again and never closes.
			},
		});
		await expect(readStreamLimited(stalled, 100, 30)).rejects.toThrow(BODY_ABORTED);
	});
});
