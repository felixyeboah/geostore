/**
 * Reevit webhook verification, implemented against the wire format rather than
 * the SDK.
 *
 * Two reasons not to call `@reevit/node` here. It reaches for `node:crypto` and
 * drags in axios, which is the one genuinely Node-only dependency on the
 * webhook path. And the SDK's own verifier stops at the signature — its
 * docblock tells you to check `signature_timestamp` freshness yourself, which
 * the route never did, leaving an unbounded replay window once the idempotency
 * claim row is pruned.
 *
 * Wire format, matching `signWebhookPayload` in the SDK:
 *   X-Reevit-Signature: sha256=<hex HMAC-SHA256 of the exact raw body>
 *
 * The signature covers the raw bytes, so the body must not be parsed and
 * re-serialised before verifying — key order and whitespace have to match.
 *
 * The signed body is this envelope (Reevit API version 2026-03-05):
 *   {
 *     "event": "payment.updated",          // the event name; there is no `type`
 *     "delivery_id": "…",                  // stable across retries; there is no `id`
 *     "attempt": 1,
 *     "signature_timestamp": "2026-11-30T10:36:57Z",  // RFC 3339, not seconds
 *     "data": { "id": "…", "status": "succeeded", "metadata": { … } }
 *   }
 * A payment's outcome arrives as `payment.updated` with the result in
 * `data.status`. Reevit has no `payment.succeeded` or `payment.failed` event.
 */

const SIGNATURE_PREFIX = "sha256=";
const DEFAULT_TOLERANCE_SECONDS = 300;
const RFC_3339 =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export type ReevitVerificationFailure = "malformed" | "signature" | "stale";

export type ReevitVerificationResult =
	| { ok: true }
	| { ok: false; reason: ReevitVerificationFailure };

const encoder = new TextEncoder();

async function hmacHex(secret: string, body: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		encoder.encode(body),
	);

	return Array.from(new Uint8Array(signature))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * Compares two fixed-length hex strings without an early exit.
 *
 * The length is public (`"sha256="` plus 64 hex characters), so returning early
 * on a length mismatch leaks nothing.
 */
function constantTimeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) {
		return false;
	}

	let difference = 0;
	for (let i = 0; i < a.length; i++) {
		difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}

	return difference === 0;
}

function readTimestampSeconds(rawBody: string): number | null {
	let parsed: unknown;

	try {
		parsed = JSON.parse(rawBody);
	} catch {
		return null;
	}

	if (typeof parsed !== "object" || parsed === null) {
		return null;
	}

	const value = (parsed as { signature_timestamp?: unknown })
		.signature_timestamp;

	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}

	// Reevit sends an RFC 3339 string. Only that exact shape is read as a date:
	// `Date.parse` alone would accept "2026" as a whole year, and `parseInt`
	// would read the year off the front of a real timestamp.
	if (typeof value !== "string" || !RFC_3339.test(value)) {
		return null;
	}

	const milliseconds = Date.parse(value);

	return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
}

/** A delivery reduced to what the webhook route acts on. */
export interface ReevitEvent {
	/** `delivery_id`: the same for every retry of one delivery. */
	id: string;
	/** The outcome in this app's vocabulary; see `normalizeReevitEvent`. */
	type: string;
}

/**
 * What a payment's `data.status` means for the order it pays for.
 *
 * `refunded` is here for a provider that reports the refund as a status change
 * on the payment. Reevit's own refund event is `refund.succeeded`, whose data
 * is the refund (`payment_id`, no order metadata); the route does not act on
 * it yet.
 */
const OUTCOME_BY_STATUS: Record<string, string> = {
	succeeded: "payment.succeeded",
	failed: "payment.failed",
	canceled: "payment.canceled",
	expired: "payment.failed",
	refunded: "payment.refunded",
};

/** Events that are an outcome by name, whatever `data.status` says. */
const OUTCOME_BY_EVENT: Record<string, string> = {
	"payment.canceled": "payment.canceled",
	"payment.expired": "payment.failed",
};

/**
 * Reads a verified Reevit envelope into the id and outcome the route needs.
 *
 * Reevit reports most status changes as `payment.updated`, so the outcome is
 * taken from `data.status`. Cancellation and expiry arrive as their own
 * events, `payment.canceled` and `payment.expired`, and the endpoint has to be
 * subscribed to all three. A status that settles nothing for an order
 * (`pending`, `requires_action`, `partially_refunded`, …) keeps the name
 * `payment.updated`, which the route acknowledges and ignores.
 *
 * Returns null when the body is not an envelope at all.
 */
export function normalizeReevitEvent(body: unknown): ReevitEvent | null {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return null;
	}

	const { delivery_id: id, event, data } = body as Record<string, unknown>;

	if (typeof id !== "string" || !id || typeof event !== "string" || !event) {
		return null;
	}

	const byEvent = OUTCOME_BY_EVENT[event];
	if (byEvent) {
		return { id, type: byEvent };
	}

	if (event === "payment.updated") {
		const status =
			typeof data === "object" && data !== null
				? (data as { status?: unknown }).status
				: undefined;
		const outcome =
			typeof status === "string" ? OUTCOME_BY_STATUS[status] : undefined;

		return { id, type: outcome ?? event };
	}

	return { id, type: event };
}

export async function verifyReevitWebhook(
	rawBody: string,
	signatureHeader: string | null | undefined,
	secret: string | undefined,
	options: { toleranceSeconds?: number; now?: () => number } = {},
): Promise<ReevitVerificationResult> {
	const { toleranceSeconds = DEFAULT_TOLERANCE_SECONDS, now = Date.now } =
		options;

	if (!secret || !signatureHeader?.startsWith(SIGNATURE_PREFIX)) {
		return { ok: false, reason: "malformed" };
	}

	const expected = SIGNATURE_PREFIX + (await hmacHex(secret, rawBody));

	if (!constantTimeEqual(expected, signatureHeader)) {
		return { ok: false, reason: "signature" };
	}

	// Only trustworthy once the signature has passed, since the signature is
	// what makes the timestamp tamper-proof.
	const timestampSeconds = readTimestampSeconds(rawBody);

	if (timestampSeconds === null) {
		// A body Reevit signed always carries the field. Its absence means we
		// cannot bound the replay window, so refuse rather than assume.
		return { ok: false, reason: "malformed" };
	}

	const ageSeconds = Math.abs(now() / 1000 - timestampSeconds);

	if (ageSeconds > toleranceSeconds) {
		return { ok: false, reason: "stale" };
	}

	return { ok: true };
}
