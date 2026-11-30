import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { signWebhookPayload } from "@reevit/node";
import { normalizeReevitEvent, verifyReevitWebhook } from "./reevit-webhook.ts";

const SECRET = "whsec_test";
const NOW_MS = 1_700_000_000_000;
const now = () => NOW_MS;

/** A body shaped like a real delivery, signed at `atSeconds`. */
function delivery(
	atSeconds = NOW_MS / 1000,
	extra: Record<string, unknown> = {},
) {
	const body = JSON.stringify({
		id: "evt_1",
		type: "payment.succeeded",
		signature_timestamp: atSeconds,
		...extra,
	});
	return { body, signature: signWebhookPayload(body, SECRET) };
}

describe("verifyReevitWebhook", () => {
	it("accepts a fresh, correctly signed delivery", async () => {
		const { body, signature } = delivery();
		assert.deepEqual(
			await verifyReevitWebhook(body, signature, SECRET, { now }),
			{ ok: true },
		);
	});

	it("interoperates with the SDK's own signing format", async () => {
		// Guards against drift if the SDK ever changes its prefix or encoding.
		const { body, signature } = delivery();
		assert.ok(signature.startsWith("sha256="));
		assert.equal(signature.length, "sha256=".length + 64);
		assert.equal(
			(await verifyReevitWebhook(body, signature, SECRET, { now })).ok,
			true,
		);
	});

	it("rejects a tampered body", async () => {
		const { signature } = delivery();
		const tampered = JSON.stringify({
			id: "evt_1",
			type: "payment.failed",
			signature_timestamp: NOW_MS / 1000,
		});
		assert.deepEqual(
			await verifyReevitWebhook(tampered, signature, SECRET, { now }),
			{ ok: false, reason: "signature" },
		);
	});

	it("rejects the wrong secret", async () => {
		const { body, signature } = delivery();
		assert.deepEqual(
			await verifyReevitWebhook(body, signature, "whsec_other", { now }),
			{ ok: false, reason: "signature" },
		);
	});

	it("rejects a missing sha256 prefix", async () => {
		const { body } = delivery();
		assert.deepEqual(
			await verifyReevitWebhook(body, "deadbeef", SECRET, { now }),
			{ ok: false, reason: "malformed" },
		);
	});

	it("rejects a missing signature header", async () => {
		const { body } = delivery();
		assert.deepEqual(
			await verifyReevitWebhook(body, null, SECRET, { now }),
			{
				ok: false,
				reason: "malformed",
			},
		);
	});

	it("rejects a missing secret", async () => {
		const { body, signature } = delivery();
		assert.deepEqual(
			await verifyReevitWebhook(body, signature, undefined, { now }),
			{ ok: false, reason: "malformed" },
		);
	});

	it("rejects a replay of a valid delivery captured an hour ago", async () => {
		const { body, signature } = delivery(NOW_MS / 1000 - 3600);
		assert.deepEqual(
			await verifyReevitWebhook(body, signature, SECRET, { now }),
			{ ok: false, reason: "stale" },
		);
	});

	it("rejects a timestamp far in the future", async () => {
		const { body, signature } = delivery(NOW_MS / 1000 + 3600);
		assert.deepEqual(
			await verifyReevitWebhook(body, signature, SECRET, { now }),
			{ ok: false, reason: "stale" },
		);
	});

	it("accepts a delivery just inside the tolerance", async () => {
		const { body, signature } = delivery(NOW_MS / 1000 - 299);
		assert.equal(
			(await verifyReevitWebhook(body, signature, SECRET, { now })).ok,
			true,
		);
	});

	it("rejects a delivery just outside the tolerance", async () => {
		const { body, signature } = delivery(NOW_MS / 1000 - 301);
		assert.deepEqual(
			await verifyReevitWebhook(body, signature, SECRET, { now }),
			{ ok: false, reason: "stale" },
		);
	});

	it("refuses a signed body with no timestamp, rather than assuming freshness", async () => {
		const body = JSON.stringify({ id: "evt_1", type: "payment.succeeded" });
		assert.deepEqual(
			await verifyReevitWebhook(
				body,
				signWebhookPayload(body, SECRET),
				SECRET,
				{ now },
			),
			{ ok: false, reason: "malformed" },
		);
	});
});

/**
 * The envelope the Reevit worker really sends, taken from a production
 * delivery: `event` names the event, `delivery_id` identifies the delivery
 * across retries, and `signature_timestamp` is an RFC 3339 string.
 */
function realDelivery(overrides: Record<string, unknown> = {}) {
	return {
		api_version: "2026-03-05",
		attempt: 1,
		delivery_id: "8d1c0b7e-0c61-4b0e-9a55-1f5b3b6f0a11",
		event: "payment.updated",
		mode: "sandbox",
		org_id: "org_123",
		signature_timestamp: new Date(NOW_MS).toISOString(),
		timestamp: new Date(NOW_MS).toISOString(),
		data: {
			id: "ce5923a2-94b2-48f5-b551-6360f99f2166",
			status: "succeeded",
			metadata: { order_id: "order_1" },
		},
		...overrides,
	};
}

function signed(payload: unknown) {
	const body = JSON.stringify(payload);
	return { body, signature: signWebhookPayload(body, SECRET) };
}

describe("verifyReevitWebhook with the RFC 3339 timestamp Reevit sends", () => {
	it("accepts a fresh delivery", async () => {
		const { body, signature } = signed(realDelivery());
		assert.deepEqual(
			await verifyReevitWebhook(body, signature, SECRET, { now }),
			{ ok: true },
		);
	});

	it("rejects a replay captured an hour ago", async () => {
		const { body, signature } = signed(
			realDelivery({
				signature_timestamp: new Date(NOW_MS - 3_600_000).toISOString(),
			}),
		);
		assert.deepEqual(
			await verifyReevitWebhook(body, signature, SECRET, { now }),
			{ ok: false, reason: "stale" },
		);
	});

	it("accepts a delivery just inside the tolerance", async () => {
		const { body, signature } = signed(
			realDelivery({
				signature_timestamp: new Date(NOW_MS - 299_000).toISOString(),
			}),
		);
		assert.equal(
			(await verifyReevitWebhook(body, signature, SECRET, { now })).ok,
			true,
		);
	});

	it("refuses a timestamp that is not a date, rather than reading its leading digits", async () => {
		for (const value of ["2026", "not-a-date", "", null, true, {}]) {
			const { body, signature } = signed(
				realDelivery({ signature_timestamp: value }),
			);
			assert.deepEqual(
				await verifyReevitWebhook(body, signature, SECRET, { now }),
				{ ok: false, reason: "malformed" },
				`signature_timestamp=${JSON.stringify(value)}`,
			);
		}
	});
});

describe("normalizeReevitEvent", () => {
	it("uses delivery_id as the id, so retries of one delivery deduplicate", () => {
		const first = normalizeReevitEvent(realDelivery({ attempt: 1 }));
		const retry = normalizeReevitEvent(realDelivery({ attempt: 2 }));
		assert.equal(first?.id, "8d1c0b7e-0c61-4b0e-9a55-1f5b3b6f0a11");
		assert.equal(retry?.id, first?.id);
	});

	it("reads the outcome of payment.updated from data.status", () => {
		const cases: Array<[string, string]> = [
			["succeeded", "payment.succeeded"],
			["failed", "payment.failed"],
			["canceled", "payment.canceled"],
			["expired", "payment.failed"],
			["refunded", "payment.refunded"],
		];
		for (const [status, type] of cases) {
			const event = normalizeReevitEvent(
				realDelivery({ data: { id: "pay_1", status } }),
			);
			assert.equal(event?.type, type, `status=${status}`);
		}
	});

	it("leaves a payment.updated that settles nothing as it is", () => {
		for (const status of [
			"pending",
			"requires_action",
			"authorized",
			"partially_refunded",
			"disputed",
			undefined,
		]) {
			const event = normalizeReevitEvent(
				realDelivery({ data: { id: "pay_1", status } }),
			);
			assert.equal(event?.type, "payment.updated", `status=${status}`);
		}
	});

	it("maps the terminal events Reevit names directly", () => {
		assert.equal(
			normalizeReevitEvent(realDelivery({ event: "payment.canceled" }))
				?.type,
			"payment.canceled",
		);
		assert.equal(
			normalizeReevitEvent(realDelivery({ event: "payment.expired" }))
				?.type,
			"payment.failed",
		);
	});

	it("does not treat payment.created as an outcome, whatever its status", () => {
		const event = normalizeReevitEvent(
			realDelivery({
				event: "payment.created",
				data: { id: "pay_1", status: "succeeded" },
			}),
		);
		assert.equal(event?.type, "payment.created");
	});

	it("passes other events through under their own name", () => {
		assert.equal(
			normalizeReevitEvent(realDelivery({ event: "refund.succeeded" }))
				?.type,
			"refund.succeeded",
		);
	});

	it("refuses an envelope with no delivery id or no event name", () => {
		assert.equal(
			normalizeReevitEvent(realDelivery({ delivery_id: undefined })),
			null,
		);
		assert.equal(
			normalizeReevitEvent(realDelivery({ delivery_id: "" })),
			null,
		);
		assert.equal(
			normalizeReevitEvent(realDelivery({ event: undefined })),
			null,
		);
		assert.equal(normalizeReevitEvent(realDelivery({ event: 7 })), null);
	});

	it("refuses anything that is not a JSON object", () => {
		for (const value of [null, "payment.updated", 3, [], undefined]) {
			assert.equal(normalizeReevitEvent(value), null);
		}
	});
});
