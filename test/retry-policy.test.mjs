import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyOpenVikingFailure,
  isRetryableWriteFailure,
  resolveDeadLetterPolicy,
} from "../src/retry-policy.mjs";

test("classifies transient, authentication, terminal, and accepted outcomes", () => {
  assert.deepEqual(classifyOpenVikingFailure({ status: 503 }), {
    category: "retryable",
    status: 503,
    retryable: true,
  });
  assert.equal(classifyOpenVikingFailure({ status: 429 }).retryable, true);
  assert.deepEqual(classifyOpenVikingFailure({ status: 401 }), {
    category: "authentication",
    status: 401,
    retryable: false,
  });
  assert.equal(classifyOpenVikingFailure({ status: 422 }).category, "terminal");
  assert.equal(
    classifyOpenVikingFailure({
      status: 409,
      error: { details: { retryable: true } },
    }).retryable,
    true,
  );
  assert.equal(classifyOpenVikingFailure({ ok: true, status: 200 }).category, "accepted");
  assert.equal(classifyOpenVikingFailure(new Error("connection reset")).retryable, true);
});

test("separates a credential 403 from a content 403", () => {
  // A credential failure names the auth problem.
  assert.deepEqual(
    classifyOpenVikingFailure({ ok: false, status: 403, error: { message: "unauthorized: invalid api key" } }),
    { category: "authentication", status: 403, retryable: false },
  );
  assert.deepEqual(
    classifyOpenVikingFailure({ ok: false, status: 403, error: { code: "FORBIDDEN_SCOPE" } }),
    { category: "authentication", status: 403, retryable: false },
  );
  // A content rejection does not, so the operator is not sent to rotate a key
  // that is fine.
  assert.deepEqual(
    classifyOpenVikingFailure({ ok: false, status: 403, error: { message: "HTTP 403" } }),
    { category: "rejected-content", status: 403, retryable: false },
  );
  assert.deepEqual(
    classifyOpenVikingFailure({ ok: false, status: 403 }),
    { category: "rejected-content", status: 403, retryable: false },
  );
});

test("keeps 401 as authentication regardless of message", () => {
  assert.deepEqual(
    classifyOpenVikingFailure({ ok: false, status: 401, error: { message: "HTTP 401" } }),
    { category: "authentication", status: 401, retryable: false },
  );
});

test("resolves the dead-letter policy with a strict default", () => {
  assert.equal(resolveDeadLetterPolicy(undefined), "hold");
  assert.equal(resolveDeadLetterPolicy(""), "hold");
  assert.equal(resolveDeadLetterPolicy("nonsense"), "hold");
  assert.equal(resolveDeadLetterPolicy("HOLD"), "hold");
  assert.equal(resolveDeadLetterPolicy(" discard "), "discard");
});


// A gateway login page, a captive portal or a WAF interstitial answers 2xx with
// a body the server never wrote. Settling those as terminal dead-letters a
// record and blocks the session behind it, so they are retried instead. Upstream
// draws the same line: only an HTTP refusal (4xx) settles a write.
test("retries a non-4xx write failure instead of dead-lettering it", () => {
  const gateway = { ok: false, status: 200, error: { message: "non-JSON response (text/html)" } };
  assert.deepEqual(classifyOpenVikingFailure(gateway), {
    category: "retryable",
    status: 200,
    retryable: true,
  });
  assert.equal(classifyOpenVikingFailure({ ok: false, status: 302 }).retryable, true);
  assert.equal(isRetryableWriteFailure(gateway), true);
  assert.equal(isRetryableWriteFailure({ ok: false, status: 302 }), true);
});

test("still settles an HTTP refusal", () => {
  // A 4xx is the server (or the edge) refusing this payload; retrying it forever
  // would keep the queue blocked, which is the failure the dead-letter policy
  // exists to bound.
  for (const status of [400, 401, 403, 404, 409, 422]) {
    assert.equal(isRetryableWriteFailure({ ok: false, status }), false, `status ${status}`);
  }
  assert.equal(isRetryableWriteFailure({ ok: true, status: 200 }), false);
  assert.equal(isRetryableWriteFailure(null), false);
});

