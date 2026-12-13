// ============================================================================
// handlers/ready.ts — readiness probe: key present, upstream reachable
// ============================================================================

import { createHash } from "node:crypto";
import type { Config } from "../config";
import { getProvider, parseTarget } from "../providers";

type UpstreamCheck = "ok" | "unauthorized" | "unreachable" | "skipped";

interface ReadyBody {
	status: "ready" | "degraded";
	checks: {
		kilo_key: boolean;
		qwen_key: boolean;
		upstream: UpstreamCheck;
	};
	/** Model a request that omits `model` would land on. */
	model: string;
	checked_at: string;
}

const CACHE_MS = 30_000;
let cache: { key: string; at: number; body: ReadyBody; code: number } | undefined;

/** Drop the memoized probe (tests, and any future reconfiguration path). */
export function resetReadyCacheForTests(): void {
	cache = undefined;
}

/**
 * GET /ready — distinguishes "the process is up" from "it can serve a turn".
 *
 * `/health` is liveness only: it keeps answering `ok` with a revoked key or an
 * unreachable gateway, which is exactly when Claude Code fails while the proxy
 * looks healthy. This probes the configured upstream once per CACHE_MS and
 * answers 503 when a turn cannot succeed, so a dead credential is one curl away
 * instead of a debugging session.
 *
 * The probe hits `/models` rather than sending a completion: it costs no tokens,
 * and a 401/403 still proves the gateway itself is reachable.
 */
export async function handleReady(
	config: Config,
	now = Date.now(),
	requestApiKey = "",
): Promise<Response> {
	const kilo = getProvider(config, "kilo");
	const qwen = getProvider(config, "qwen");
	const defaultProvider = parseTarget(config.defaultModel).provider;
	// In client-key mode (no configured keys) the caller-supplied key is the
	// credential a real turn would use — but only for the default provider,
	// and never when it is actually the proxy secret.
	const usableRequestKey = !config.proxyApiKey ? requestApiKey : "";
	const requestKeyTag = usableRequestKey
		? createHash("sha256").update(usableRequestKey, "utf8").digest("hex").slice(0, 8)
		: "";
	const key = `${kilo.baseUrl}:${Boolean(kilo.apiKey)}:${qwen.baseUrl}:${Boolean(qwen.apiKey)}:${config.defaultModel}:${requestKeyTag}`;
	if (cache && cache.key === key && now - cache.at < CACHE_MS) {
		return json(cache.body, cache.code);
	}

	const body: ReadyBody = {
		status: "degraded",
		checks: {
			kilo_key: Boolean(kilo.apiKey),
			qwen_key: Boolean(qwen.apiKey),
			upstream: "skipped",
		},
		model: config.defaultModel,
		checked_at: new Date(now).toISOString(),
	};

	// With no credential anywhere the proxy cannot forward anything, and there
	// is nothing to probe.
	if (!body.checks.kilo_key && !body.checks.qwen_key && !usableRequestKey) {
		return json(body, 503);
	}

	const providers = defaultProvider === "qwen" ? [qwen, kilo] : [kilo, qwen];
	const configured = providers.flatMap((provider) => {
		const apiKey =
			provider.apiKey || (provider.name === defaultProvider ? usableRequestKey : "");
		return apiKey ? [{ baseUrl: provider.baseUrl, apiKey }] : [];
	});
	if (configured.length) {
		const checks = await Promise.all(
			configured.map((provider) => probe(provider.baseUrl, provider.apiKey)),
		);
		body.checks.upstream = checks.includes("ok")
			? "ok"
			: checks.includes("unauthorized")
				? "unauthorized"
				: "unreachable";
		if (body.checks.upstream === "ok") body.status = "ready";
	}

	const code = body.status === "ready" ? 200 : 503;
	cache = { key, at: now, body, code };
	return json(body, code);
}

async function probe(baseUrl: string, apiKey: string): Promise<UpstreamCheck> {
	try {
		const res = await fetch(`${baseUrl}/models`, {
			headers: { Authorization: `Bearer ${apiKey}` },
			// A readiness probe must not hang the caller: 3s is enough for a
			// gateway to answer headers.
			signal: AbortSignal.timeout(3000),
		});
		const kind = res.ok
			? "ok"
			: // The gateway answered and rejected the credential.
				res.status === 401 || res.status === 403
				? "unauthorized"
				: "unreachable";
		// Release the connection for reuse instead of leaving the body unread.
		void res.body?.cancel().catch(() => {});
		return kind;
	} catch {
		return "unreachable";
	}
}

function json(body: ReadyBody, status: number): Response {
	return Response.json(body, {
		status,
		headers: { "Cache-Control": "no-store" },
	});
}
