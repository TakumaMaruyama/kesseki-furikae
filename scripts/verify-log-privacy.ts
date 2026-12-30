import assert from "node:assert/strict";
import { once } from "node:events";
import { mock } from "node:test";
import express from "express";
import { Resend } from "resend";
import { createJsonErrorHandler } from "../server/errorHandler";
import { logApiRequests } from "../server/requestLog";

const code = "ABC123";
const token = "private-token";
const email = "private@example.invalid";
const name = "合成氏名";
const privateText = [code, token, email, name, "private-provider-id", "private-subject", "private-body"];
const logs: unknown[][] = [];
const capture = (...args: unknown[]) => logs.push(args);

async function checkRequests(mode: string) {
  const app = express();
  app.set("env", mode);
  app.use(logApiRequests);
  app.use(express.json());
  app.get("/api/lookup/:confirmCode", (req, res) => res.json({ code: req.params.confirmCode, email }));
  app.post("/api/cancel/:token", (_req, _res, next) => next(new Error(privateText.join(" "))));
  app.use(createJsonErrorHandler());
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api`;
    const start = logs.length;
    const response = await fetch(`${base}/lookup/${code}?token=${token}`, {
      headers: { "x-request-id": token },
    });
    assert.deepEqual(await response.json(), { code, email });
    const failed = await fetch(`${base}/cancel/${token}`, { method: "POST" });
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), { message: privateText.join(" ") });
    const invalid = await fetch(`${base}/cancel/${token}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: `{"${token}":`,
    });
    assert.equal(invalid.status, 400);
    await invalid.text();
    const missing = await fetch(`${base}/unknown/${token}`);
    assert.equal(missing.status, 404);
    await missing.text();
    const entries = logs.slice(start).map(([label, data]) => [label, JSON.parse(String(data))] as const);
    const requests = entries.filter(([label]) => label === "[api]").map(([, data]) => data);
    assert.deepEqual(requests.map(entry => entry.route), [
      "/api/lookup/:confirmCode", "/api/cancel/:token", "unmatched", "unmatched",
    ]);
    assert.deepEqual(requests.map(entry => entry.status), [200, 500, 400, 404]);
    assert.equal(new Set(requests.map(entry => entry.requestId)).size, requests.length);
    for (const entry of requests) {
      assert.match(entry.requestId, /^[a-f0-9-]{36}$/);
      assert.ok(entry.durationMs >= 0);
    }
    const errors = entries.filter(([label]) => label === "[app:error]").map(([, data]) => data);
    assert.deepEqual(errors.map(entry => entry.requestId), [requests[1].requestId, requests[2].requestId]);
  } finally {
    server.close();
  }
}

async function checkEmail() {
  // Replace the provider boundary before invoking any delivery code.
  process.env.RESEND_API_KEY = "synthetic-only";
  process.env.RESEND_FROM_EMAIL = "sender@example.invalid";
  process.env.REPLIT_DEPLOYMENT = "0";
  process.env.REPLIT_DEV_DOMAIN = "private.example.invalid";
  const deliveries: any[] = [];
  const post = mock.method(Resend.prototype, "post", async (_path: string, data: unknown) => {
    deliveries.push(data);
    return { data: { id: "private-provider-id" }, error: null };
  });
  const { sendAbsenceConfirmationEmail, sendPasswordResetEmail } = await import("../server/email-service");
  const send = () => sendAbsenceConfirmationEmail(email, name, "初級", "2026年1月1日", "2026年2月1日",
    "ABSENCE", token, "private-absence", "初級", "10:00", code);
  await send();
  assert.equal(deliveries[0].from, process.env.RESEND_FROM_EMAIL);
  assert.equal(deliveries[0].to, email);
  assert.equal(deliveries[0].subject, "[欠席連絡受付] 2026年1月1日 - 初級");
  assert.ok(deliveries[0].html.includes(code));
  assert.ok(deliveries[0].html.includes(`/cancel-absence/${token}`));
  post.mock.mockImplementation(async () => ({ data: null, error: { message: privateText.join(" ") } }));
  await send();
  assert.equal(post.mock.callCount(), 2);
  // Password reset retries returned errors. Skip the waits without changing retry counts.
  mock.method(globalThis, "setTimeout", (callback: () => void) => queueMicrotask(callback));
  await assert.rejects(sendPasswordResetEmail(email, token), /Resend API エラー/);
  assert.equal(post.mock.callCount(), 5);
  const entries = logs.filter(([label]) => label === "[email]").map(([, data]) => data as Record<string, unknown>);
  assert.deepEqual(entries.map(entry => entry.outcome), ["success", "provider_error", "retry", "retry", "failed"]);
  assert.deepEqual(entries.map(entry => entry.attempt), [1, 1, 1, 2, 3]);
  assert.equal(new Set(entries.slice(2).map(entry => entry.deliveryId)).size, 1);
  assert.notEqual(entries[0].deliveryId, entries[1].deliveryId);
}

async function main() {
  for (const method of ["log", "warn", "error"] as const) mock.method(console, method, capture);
  try {
    await checkRequests("development");
    await checkRequests("production");
    await checkEmail();
    const output = JSON.stringify(logs);
    for (const value of [...privateText, "sender@example.invalid", "private.example.invalid", "2026年1月1日"]) {
      assert.ok(!output.includes(value), "Sensitive value found in log");
    }
  } finally {
    mock.restoreAll();
  }
  console.log("verify-log-privacy: ok");
}

main().catch(error => {
  console.error("verify-log-privacy: failed", error);
  process.exitCode = 1;
});
