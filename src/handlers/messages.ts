// ============================================================================
// handlers/messages.ts — POST /v1/messages and /v1/messages/count_tokens
// ============================================================================

import { extractApiKey, isAuthorized } from "../auth";
import type { Config } from "../config";
import { anthropicError, extractErrorMessage, rateLimited, truncate } from "../errors";
import { colors, debug, error, log, redact } from "../log";
import { displayTarget, qualifyModel } from "../providers";
import {
	buildCandidateTargets,
	diagnoseNoCandidates,
	explainAllowlistRejection,
	resolveTarget,
} from "../routing";
import {
	beginRequest,
	getRuntime,
	recordFallback,
	recordModelFailure,
	recordUpstreamError,
	recordUpstreamTimeout,
} from "../runtime";
import { estimateTokens, translateRequest, translateResponse, uid } from "../translate";
import type { AnthropicMessagesRequest, OpenAIChatResponse } from "../types";
import { startWide, type WideHandle } from "../wide";
import {
	BODY_ABORTED,
	BODY_TOO_LARGE,
	isBodyError,
	readBodyLimited,
	readStreamLimited,
} from "./body";
import { handleStream } from "./stream";
import { callUpstream, isAbortError } from "./upstream";

const { cyan, green, bold, dim, yellow } = colors;

const CLIENT_GONE = () => anthropicError(499, "api_error", "Client disconnected.");

export async function handleMessages(req: Request, config: Config): Promise<Response> {
	const startTime = performance.now();
	const requestId = resolveRequestId(req);
	// Taken here, not at completion: evlog times an event from logger creation.
	const wide = startWide({ requestId, method: "POST", path: "/v1/messages" });
	let releaseSlot: (() => void) | undefined;
	let finishRequest: (() => void) | undefined;
	/** True once the stream pump owns the turn (and its wide-event emission). */
	let handedOff = false;
	const markWide = (status: number, outcome: string) => {
		wide?.set({
			status,
			outcome,
			latencyMs: Math.round(performance.now() - startTime),
		});
	};

	try {
		if (!isAuthorized(req, config.proxyApiKey)) {
			markWide(401, "error");
			return anthropicError(401, "authentication_error", "Invalid proxy API key.");
		}

		const body = await parseMessagesBody(req, config);
		if (body instanceof Response) {
			markWide(body.status, body.status === 499 ? "canceled" : "error");
			return body;
		}

		const originalModel = body.model || config.defaultModel;
		const isStream = body.stream === true;
		wide?.set({ requestModel: originalModel, stream: isStream });
		finishRequest = beginRequest(isStream);
		log(
			`${cyan("→")} ${isStream ? "stream" : "  sync"} ${bold(originalModel)} ${dim(requestId)}`,
		);
		debug("Anthropic request body", body);

		const requestedTarget = resolveTarget(originalModel, body, config);
		const allowlistReason = explainAllowlistRejection(requestedTarget, config);
		if (allowlistReason) {
			markWide(400, "error");
			return anthropicError(
				400,
				"invalid_request_error",
				`Model is not permitted: ${displayTarget(requestedTarget)} (${allowlistReason}).`,
			);
		}

		// When proxy authentication is configured, the client token is the proxy
		// secret and must never be forwarded as an upstream provider key.
		const requestApiKey = config.proxyApiKey ? "" : extractApiKey(req);
		const targets = buildCandidateTargets(requestedTarget, body, config, requestApiKey);
		if (!targets.length) {
			markWide(400, "error");
			return anthropicError(
				400,
				"invalid_request_error",
				diagnoseNoCandidates(requestedTarget, body, config, requestApiKey),
			);
		}
		debug(`Upstream candidates: ${targets.map(displayTarget).join(", ")}`);

		// Cache breakpoints are forwarded only when every candidate understands
		// the field: a marker reaching a gateway that rejects unknown keys would
		// 400 a turn that otherwise works.
		const promptCaching = targets.every((candidate) => candidate.provider === "kilo");
		const translated = translateRequest(
			body,
			config.defaultModel,
			config.reasoningEffort,
			{ promptCaching },
		);
		// MODEL_PREFIX is applied in callUpstream, at the single point where the
		// upstream model name is finalized, so translateRequest stays prefix-free.
		translated.model = qualifyModel(requestedTarget, config);
		debug("Translated OpenAI body", translated);

		if (req.signal.aborted) {
			markWide(499, "canceled");
			return CLIENT_GONE();
		}
		const runtime = getRuntime(config);
		releaseSlot = await runtime.limiter.acquire(req.signal);
		if (!releaseSlot) {
			if (req.signal.aborted) {
				markWide(499, "canceled");
				return CLIENT_GONE();
			}
			markWide(429, "error");
			return rateLimited("Proxy is busy; try again shortly.");
		}
		if (req.signal.aborted) {
			markWide(499, "canceled");
			releaseSlot();
			releaseSlot = undefined;
			return CLIENT_GONE();
		}

		const outcome = await callUpstream({
			config,
			signal: req.signal,
			targets,
			body: translated,
			requestApiKey,
			requestedProvider: requestedTarget.provider,
			requestId,
		});

		if (!outcome.ok) {
			markWide(outcome.response.status, "error");
			wide?.set({ routedModel: displayTarget(requestedTarget) });
			return outcome.response;
		}

		// `detach` removes the client-abort listener that callUpstream registered.
		// It must run on every exit path, or the listener outlives the request.
		const { response: upstream, controller, target, detach } = outcome;

		if (isStream) {
			const streamRelease = releaseSlot;
			const streamFinish = finishRequest;
			releaseSlot = undefined;
			finishRequest = undefined;

			// `callUpstream` already fell back across candidates until headers
			// arrived. A failure *after* that point used to be terminal for the
			// turn; the pump can now hand it to the next candidate as long as no
			// byte has reached the client yet.
			const tried = new Set<string>([displayTarget(target)]);
			let activeTarget = target;

			handedOff = true;
			return handleStream(upstream, {
				model: originalModel,
				requestId,
				wide,
				// Read at completion, so a turn served by a fallback is recorded
				// against the candidate that actually answered.
				routedModel: () => displayTarget(activeTarget),
				startTime,
				upstreamController: controller,
				// The slot and the request metric are owned by the pump; the abort
				// listener moves with each attempt, so detaching is per-attempt.
				cleanup: () => {
					streamRelease?.();
					streamFinish?.();
				},
				detach,
				inputTokens: estimateTokens(translated),
				clientSignal: req.signal,
				onUpstreamFailure: () => {
					// A body that stalls or errors is as unhealthy as a bad status.
					// Without this the model was never cooled and every turn paid for
					// it first.
					runtime.cooldowns.fail(displayTarget(activeTarget));
					recordUpstreamError();
				},
				onSuccess: () => {
					// Full body consumed: reset the consecutive-failure count
					// (headers-ok in callUpstream only lifted the cooldown).
					runtime.cooldowns.succeed(displayTarget(activeTarget));
				},
				retry: async () => {
					const remaining = targets.filter(
						(candidate) => !tried.has(displayTarget(candidate)),
					);
					if (!remaining.length) return undefined;
					for (const candidate of remaining) tried.add(displayTarget(candidate));
					log(
						`${yellow("↳")} stream failed before first byte; trying next candidate ${dim(requestId)}`,
					);
					const next = await callUpstream({
						config,
						signal: req.signal,
						targets: remaining,
						body: translated,
						requestApiKey,
						requestedProvider: requestedTarget.provider,
						requestId,
					});
					if (!next.ok) return undefined;
					activeTarget = next.target;
					return next;
				},
				maxBufferBytes: config.maxBodyBytes,
				idleTimeoutMs: config.upstreamTimeoutMs,
			});
		}

		// Sync attempts loop over the remaining candidates on a body-level
		// failure (error body, stalled/oversized/malformed body): headers-ok
		// is not success, and nothing has reached the client yet, so the next
		// candidate can still serve this turn — mirroring the stream retry.
		const triedSync = new Set<string>([displayTarget(target)]);
		let currentUpstream = upstream;
		let currentTarget = target;
		let currentDetach = detach;
		for (;;) {
			let syncOutcome: SyncOutcome;
			try {
				syncOutcome = await handleSync({
					upstream: currentUpstream,
					model: originalModel,
					startTime,
					requestId,
					target: displayTarget(currentTarget),
					timeoutMs: config.upstreamTimeoutMs,
					maxBodyBytes: config.maxBodyBytes,
					runtime,
					wide,
				});
			} finally {
				currentDetach();
			}
			if (!syncOutcome.retryable) return syncOutcome.response;
			const remaining = targets.filter(
				(candidate) => !triedSync.has(displayTarget(candidate)),
			);
			if (!remaining.length) {
				// Final attempt: attach its failure detail to the wide event
				// (intermediate attempts deliberately left it unset).
				if (syncOutcome.error) wide?.set({ error: syncOutcome.error });
				return syncOutcome.response;
			}
			recordFallback();
			log(
				`${yellow("↳")} sync body failed for ${dim(displayTarget(currentTarget))}; trying next candidate ${dim(requestId)}`,
			);
			const next = await callUpstream({
				config,
				signal: req.signal,
				targets: remaining,
				body: translated,
				requestApiKey,
				requestedProvider: requestedTarget.provider,
				requestId,
			});
			if (!next.ok) {
				markWide(next.response.status, "error");
				return next.response;
			}
			triedSync.add(displayTarget(next.target));
			currentUpstream = next.response;
			currentTarget = next.target;
			currentDetach = next.detach;
		}
	} catch (err) {
		// Client disconnect mid-body: not a server error, and not the model's
		// failure either (no cooldown was applied on this path).
		if (req.signal.aborted && isAbortError(err)) {
			markWide(499, "canceled");
			return CLIENT_GONE();
		}
		const status = isBodyError(err, BODY_TOO_LARGE)
			? 413
			: isBodyError(err, BODY_ABORTED)
				? 499
				: 500;
		markWide(status, status === 499 ? "canceled" : "error");
		return proxyFailure(err, config);
	} finally {
		releaseSlot?.();
		finishRequest?.();
		// Streamed turns are emitted by the pump at completion; every other
		// exit (early rejection, sync final, throw) emits here. Idempotent,
		// so sync paths that already emitted are unaffected.
		if (!handedOff) wide?.emit();
	}
}

/**
 * POST /v1/messages/count_tokens — Claude Code calls this for context
 * accounting. OpenAI-compatible upstreams have no equivalent endpoint, so we
 * return a local heuristic estimate. The body is translated to the same
 * upstream shape used for real requests and measured with `estimateTokens`,
 * which applies an attachment budget to images/documents (avoiding raw base64
 * inflation) — keeping this consistent with the prompt size reported on
 * streaming message_start. Still an estimate, not a billing figure.
 *
 * Deliberately does NOT take a slot from the upstream RequestLimiter: it
 * performs no upstream work and Claude Code calls it constantly, so sharing
 * the limiter meant a busy proxy answered its own context accounting with 429.
 */
export async function handleCountTokens(req: Request, config: Config): Promise<Response> {
	if (!isAuthorized(req, config.proxyApiKey)) {
		return anthropicError(401, "authentication_error", "Invalid proxy API key.");
	}
	if (req.signal.aborted) return CLIENT_GONE();

	let bodyText: string;
	try {
		bodyText = await readBodyLimited(req, config.maxBodyBytes);
	} catch (err) {
		if (isBodyError(err, BODY_TOO_LARGE)) {
			return tooLarge(config);
		}
		if (isBodyError(err, BODY_ABORTED)) return CLIENT_GONE();
		throw err;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		return anthropicError(
			400,
			"invalid_request_error",
			"Request body must be valid JSON.",
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return anthropicError(
			400,
			"invalid_request_error",
			"Request body must be a JSON object.",
		);
	}
	const body = parsed as AnthropicMessagesRequest;
	if (body.messages !== undefined && !Array.isArray(body.messages)) {
		return anthropicError(400, "invalid_request_error", "`messages` must be an array.");
	}

	const translated = translateRequest(body, config.defaultModel, config.reasoningEffort);
	const inputTokens = estimateTokens(translated);
	return Response.json(
		{ input_tokens: inputTokens },
		{ headers: { "Cache-Control": "no-store", "x-request-id": resolveRequestId(req) } },
	);
}

// ── Request parsing ─────────────────────────────────────────────────────────

function tooLarge(config: Config): Response {
	return anthropicError(
		413,
		"invalid_request_error",
		`Request body exceeds MAX_BODY_BYTES (${config.maxBodyBytes}).`,
	);
}

/** Parse and shape-check the request body, or return the error response. */
async function parseMessagesBody(
	req: Request,
	config: Config,
): Promise<AnthropicMessagesRequest | Response> {
	let bodyText: string;
	try {
		bodyText = await readBodyLimited(req, config.maxBodyBytes);
	} catch (err) {
		if (isBodyError(err, BODY_TOO_LARGE)) return tooLarge(config);
		if (isBodyError(err, BODY_ABORTED)) return CLIENT_GONE();
		throw err;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		return anthropicError(
			400,
			"invalid_request_error",
			"Request body must be valid JSON.",
		);
	}
	// Validate the handful of fields the translator actually dereferences, so a
	// malformed body fails here with a 400 instead of throwing deeper in.
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return anthropicError(
			400,
			"invalid_request_error",
			"Request body must be a JSON object.",
		);
	}
	const body = parsed as AnthropicMessagesRequest;
	if (body.messages !== undefined && !Array.isArray(body.messages)) {
		return anthropicError(400, "invalid_request_error", "`messages` must be an array.");
	}
	if (body.model !== undefined && typeof body.model !== "string") {
		return anthropicError(400, "invalid_request_error", "`model` must be a string.");
	}
	return body;
}

/**
 * Reuse the client's request id when it is safe to echo, so proxy logs line up
 * with the client's own trace; otherwise mint one. Sanitising to a strict
 * character set also makes header injection impossible.
 */
function resolveRequestId(req: Request): string {
	const inbound = req.headers.get("x-request-id")?.trim();
	if (inbound && /^[A-Za-z0-9._-]{1,128}$/.test(inbound)) return inbound;
	return `req_${uid()}`;
}

// ── Non-streaming response ──────────────────────────────────────────────────

interface SyncArgs {
	upstream: Response;
	model: string;
	startTime: number;
	requestId: string;
	target: string;
	timeoutMs: number;
	maxBodyBytes: number;
	/** Shared limiter + cooldown table, so a stalled body can cool the model. */
	runtime: ReturnType<typeof getRuntime>;
	/** Wide event for this turn, emitted once on whichever path finishes it. */
	wide?: WideHandle;
}

interface SyncOutcome {
	response: Response;
	/** Body-level upstream failure: the caller may try the next candidate. */
	retryable: boolean;
	/**
	 * Failure detail for the wide event, attached by the caller only when
	 * this attempt turns out to be final — a later fallback success must not
	 * inherit a stale error from an intermediate attempt.
	 */
	error?: string;
}

async function handleSync(args: SyncArgs): Promise<SyncOutcome> {
	const {
		upstream,
		model,
		startTime,
		requestId,
		target,
		timeoutMs,
		maxBodyBytes,
		runtime,
		wide,
	} = args;

	// `fetch` resolved on headers, so nothing bounds the body yet. Without a
	// bounded read a non-streaming upstream that stalls mid-body pins its
	// concurrency slot forever — the streaming path has its own idle timer,
	// but this one did not, and four stalled syncs wedge the whole proxy.
	// Body-level failures are retryable: nothing reached the client yet and
	// untried candidates remain. Other throws (client abort) propagate.
	let bodyText: string;
	try {
		bodyText = await readStreamLimited(upstream.body, maxBodyBytes, timeoutMs);
	} catch (err) {
		if (isBodyError(err, BODY_TOO_LARGE)) {
			runtime.cooldowns.fail(target);
			recordModelFailure(target);
			recordUpstreamError();
			wide?.set({
				routedModel: target,
				status: 502,
				outcome: "upstream_error",
				latencyMs: Math.round(performance.now() - startTime),
			});
			return {
				retryable: true,
				error: `Upstream response body exceeded ${maxBodyBytes} bytes`,
				response: anthropicError(
					502,
					"api_error",
					`Upstream response body exceeded MAX_BODY_BYTES (${maxBodyBytes}).`,
					{ "x-request-id": requestId },
				),
			};
		}
		if (isBodyError(err, BODY_ABORTED)) {
			// The model stalled mid-body: cool it so the next request prefers a
			// candidate that is actually answering.
			runtime.cooldowns.fail(target);
			recordModelFailure(target);
			recordUpstreamTimeout();
			wide?.set({
				routedModel: target,
				status: 504,
				outcome: "timeout",
				latencyMs: Math.round(performance.now() - startTime),
			});
			return {
				retryable: true,
				response: anthropicError(
					504,
					"api_error",
					`Upstream timed out after ${timeoutMs}ms while reading the response body.`,
				),
			};
		}
		throw err;
	}

	let parsed: OpenAIChatResponse & { error?: { message?: unknown } };
	try {
		parsed = JSON.parse(bodyText);
		// Valid JSON, wrong shape (`null`, `[]`, scalars): not a chat
		// completion, and dereferencing it would throw or fabricate an empty one.
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new SyntaxError("upstream body is not a JSON object");
		}
	} catch {
		runtime.cooldowns.fail(target);
		recordModelFailure(target);
		recordUpstreamError();
		wide?.set({
			routedModel: target,
			status: 502,
			outcome: "upstream_error",
			latencyMs: Math.round(performance.now() - startTime),
		});
		return {
			retryable: true,
			error: "Upstream returned malformed JSON",
			response: anthropicError(502, "api_error", "Upstream returned malformed JSON.", {
				"x-request-id": requestId,
			}),
		};
	}
	debug("OpenAI response", parsed);

	// Some gateways answer HTTP 200 with an error object in the body. Without
	// this check the proxy would forward a fabricated empty completion.
	if (parsed.error) {
		const msg = extractErrorMessage(parsed.error, "Upstream returned an error");
		// Counted so a gateway that fails this way shows up in
		// kilo_proxy_upstream_errors_total rather than looking like success.
		// Cooled + failure-recorded: header success already cleared its
		// cooldown in callUpstream, and this body just proved it unhealthy.
		recordUpstreamError(200);
		runtime.cooldowns.fail(target);
		recordModelFailure(target);
		error(`Upstream error: ${redact(msg).slice(0, 200)}`);
		wide?.set({
			routedModel: target,
			status: 502,
			outcome: "upstream_error",
			latencyMs: Math.round(performance.now() - startTime),
		});
		return {
			retryable: true,
			error: msg,
			response: anthropicError(
				502,
				"api_error",
				`Upstream error: ${truncate(redact(msg), 2000)}`,
				{
					"x-request-id": requestId,
				},
			),
		};
	}

	const result = translateResponse(parsed, model);
	// Body fully consumed and parsed: this turn genuinely succeeded.
	runtime.cooldowns.succeed(target);
	const elapsed = (performance.now() - startTime).toFixed(0);
	log(
		`${green("←")}   sync ${dim(model)} stop=${result.stop_reason} ` +
			`in=${result.usage.input_tokens} out=${result.usage.output_tokens} ` +
			`${dim(`${elapsed}ms`)} ${dim(requestId)}`,
	);
	wide?.set({
		routedModel: target,
		status: 200,
		outcome: "complete",
		stopReason: result.stop_reason,
		inputTokens: result.usage.input_tokens,
		outputTokens: result.usage.output_tokens,
		latencyMs: Number(elapsed),
	});
	wide?.emit();
	return {
		retryable: false,
		response: Response.json(result, {
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "no-store",
				"x-request-id": requestId,
			},
		}),
	};
}

// ── Failure mapping ─────────────────────────────────────────────────────────

/**
 * Map an unexpected throw onto an Anthropic error. The message is redacted
 * before it leaves the process, so an internal path or an echoed credential
 * cannot reach the client through the 500 body.
 */
function proxyFailure(err: unknown, config: Config): Response {
	if (isBodyError(err, BODY_TOO_LARGE)) return tooLarge(config);
	if (isBodyError(err, BODY_ABORTED)) return CLIENT_GONE();
	const msg = err instanceof Error ? err.message : String(err);
	error(`Proxy error: ${msg}`);
	return anthropicError(500, "api_error", redact(msg) || "Internal server error.");
}
