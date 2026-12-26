import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { addJstDays, formatJstDate, getJstDayOfWeek, parseJstDate, parseJstDateTime } from "../../shared/jst";
import { isOperatingDay } from "../../shared/operatingDays";
import { buildCanonicalSlotId, type ClassBand } from "../../shared/slotId";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { createSchoolFixture, CHILD_A, CHILD_B, PASSWORD, type SchoolFixture } from "./fixture";

let school: SchoolFixture;
before(async () => { school = await createSchoolFixture(); }, { timeout: 60_000 });
beforeEach(async () => { await school.reset(); });
after(async () => { await school?.dispose(); });

async function slot(id: string) {
  return (await school.pool.query("SELECT capacity_current, capacity_makeup_used FROM class_slots WHERE id=$1", [id])).rows[0];
}
async function absenceState(id: string) {
  return (await school.pool.query("SELECT makeup_status FROM absences WHERE id=$1", [id])).rows[0].makeup_status;
}
async function requestFor(id: string) {
  return (await school.pool.query("SELECT * FROM requests WHERE absence_id=$1 AND status='確定'", [id])).rows[0];
}

async function seedTwoBookings(withEmail = false) {
  await school.pool.query("UPDATE class_slots SET capacity_limit=4 WHERE id=$1", [school.ids.available]);
  const a = await school.absence(CHILD_A, withEmail ? { contactEmail: "synthetic@example.invalid" } : {});
  const b = await school.absence(CHILD_B);
  for (const [absence, name] of [[a, CHILD_A], [b, CHILD_B]]) {
    assert.equal((await school.api("/api/book", school.booking(absence.absenceId, name))).status, 200);
  }
  return { a, b, requestA: await requestFor(a.absenceId), requestB: await requestFor(b.absenceId) };
}

async function assertOccupiedSeats(id: string, expected: number) {
  const confirmed = await school.pool.query("SELECT count(*) FROM requests WHERE to_slot_id=$1 AND status='確定'", [id]);
  assert.equal(Number(confirmed.rows[0].count), expected);
  assert.equal((await slot(id)).capacity_makeup_used, expected,
    "The occupancy counter must match the confirmed reservations that remain");
}

async function runBlockedActions(
  lockSql: string, parameters: string[], actions: Array<() => ReturnType<SchoolFixture["api"]>>,
  expectedStatuses = actions.map(() => 200),
) {
  const blocker = await school.pool.connect();
  const pending: Array<ReturnType<SchoolFixture["api"]>> = [];
  let blocked = 0;
  try {
    await blocker.query("BEGIN");
    await blocker.query(lockSql, parameters);
    // Start in the requested order and observe each real lock wait before the next call.
    for (const action of actions) {
      pending.push(action());
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        blocked = Number((await school.pool.query("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid)) > 0")).rows[0].count);
        if (blocked >= pending.length) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (blocked < pending.length) break;
    }
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  const results = await Promise.all(pending);
  assert.equal(pending.length, actions.length, "Every operation must enter the intended overlap");
  assert.ok(blocked >= actions.length, "Real PostgreSQL lock waits are required to prove the overlap");
  assert.deepEqual(results.map((r) => r.status).sort(), expectedStatuses.slice().sort(), JSON.stringify(results));
  return results;
}

test("absence → confirmation lookup → booking → booking cancellation → absence cancellation", async () => {
  const absence = await school.absence(CHILD_A, { contactEmail: "synthetic@example.invalid", reason: "合成テスト理由" });
  assert.equal((await slot(school.ids.original)).capacity_current, 4);
  const lookup = await school.api(`/api/lookup/${absence.confirmCode}`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.body.absences[0].id, absence.absenceId);
  for (const privateKey of ["resumeToken", "contactEmail", "reason"]) assert.ok(!(privateKey in lookup.body.absences[0]));
  const capability = await school.api("/api/booking-token", { confirmCode: absence.confirmCode, absenceId: absence.absenceId });
  assert.equal(capability.body.resumeToken, absence.resumeToken);
  const booking = await school.api("/api/book", school.booking(absence.absenceId));
  assert.equal(booking.status, 200, JSON.stringify(booking.body));
  assert.equal(await absenceState(absence.absenceId), "MAKEUP_CONFIRMED");
  assert.equal((await slot(school.ids.available)).capacity_makeup_used, 1);
  const request = await requestFor(absence.absenceId);
  assert.equal(request.child_name, CHILD_A);
  assert.equal((await school.api("/api/cancel-request", { requestId: request.id, cancelToken: "wrong-synthetic-token" })).status, 403);
  assert.equal((await slot(school.ids.available)).capacity_makeup_used, 1);
  for (const alreadyCancelled of [false, true]) {
    const result = await school.api("/api/cancel-request", { requestId: request.id, cancelToken: request.cancel_token });
    assert.equal(result.status, 200);
    assert.equal(result.body.alreadyCancelled, alreadyCancelled);
  }
  assert.equal((await slot(school.ids.available)).capacity_makeup_used, 0);
  assert.equal(await absenceState(absence.absenceId), "PENDING");
  for (const alreadyCancelled of [false, true]) {
    const result = await school.api("/api/cancel-absence", { resumeToken: absence.resumeToken });
    assert.equal(result.status, 200);
    assert.equal(result.body.alreadyCancelled, alreadyCancelled);
  }
  assert.equal((await slot(school.ids.original)).capacity_current, 5);
  assert.equal(await absenceState(absence.absenceId), "CANCELLED");
  assert.deepEqual((await school.deliveries()).map((item) => item.kind), ["absence", "makeup", "booking-cancel", "absence-cancel"]);
});

test("siblings have separate confirmation codes, names, grades and cancellation state", async () => {
  const result = await school.api("/api/absences/batch", { reportType: "ABSENCE", items: [
    school.input(CHILD_A), school.input(CHILD_B, { classBand: "中級", originalSlotId: school.ids.sibling }),
  ] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const [a, b] = result.body.items;
  assert.notEqual(a.confirmCode, b.confirmCode);
  assert.notEqual(a.resumeToken, b.resumeToken);
  for (const [item, name, band] of [[a, CHILD_A, "初級"], [b, CHILD_B, "中級"]]) {
    const details = await school.api(`/api/absences/${item.resumeToken}`);
    assert.equal(details.body.childName, name);
    assert.equal(details.body.declaredClassBand, band);
  }
  assert.equal((await school.api("/api/booking-token", { confirmCode: a.confirmCode, absenceId: b.absenceId })).status, 403);
  await school.api("/api/cancel-absence", { resumeToken: a.resumeToken });
  assert.equal(await absenceState(a.absenceId), "CANCELLED");
  assert.equal(await absenceState(b.absenceId), "PENDING");
  assert.equal((await slot(school.ids.original)).capacity_current, 5);
  assert.equal((await slot(school.ids.sibling)).capacity_current, 4);
});

test("invalid second sibling rolls back the entire batch without sending email", async () => {
  const result = await school.api("/api/absences/batch", {
    reportType: "ABSENCE", contactEmail: "synthetic@example.invalid", items: [school.input(), school.input(CHILD_B, { originalSlotId: school.ids.sibling })],
  });
  assert.equal(result.status, 400);
  assert.equal(result.body.rowIndex, 1);
  assert.equal(Number((await school.pool.query("SELECT count(*) FROM absences")).rows[0].count), 0);
  assert.equal((await slot(school.ids.original)).capacity_current, 5);
  assert.equal((await slot(school.ids.sibling)).capacity_current, 5);
  assert.deepEqual(await school.deliveries(), []);
});

test("duplicate absence with whitespace variation never reveals another household's confirmation code", async () => {
  const a = await school.absence();
  const again = await school.api("/api/absences", school.input("ごうせいてすと　あおい"));
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "DUPLICATE_ABSENCE");
  assert.equal(again.body.confirmCode, undefined);
  assert.ok(!JSON.stringify(again.body).includes(a.resumeToken));
  assert.ok(!JSON.stringify(again.body).includes(a.confirmCode));
  assert.equal((await slot(school.ids.original)).capacity_current, 4);
});

test("duplicate batch registration never returns another household's lookup capability", async () => {
  const a = await school.absence(CHILD_A, { contactEmail: "synthetic-private@example.invalid", reason: "合成の非公開理由" });
  const result = await school.api("/api/absences/batch", { reportType: "ABSENCE", items: [school.input()] });
  assert.equal(result.status, 409);
  for (const value of [a.confirmCode, a.resumeToken, "synthetic-private@example.invalid", "合成の非公開理由"]) {
    assert.ok(!JSON.stringify(result.body).includes(value), "Public duplicate errors must not expose private credentials or details");
  }
  assert.equal((await slot(school.ids.original)).capacity_current, 4);
});

test("booking requires the matching household token even when the absence ID and child details are known", async () => {
  const a = await school.absence();
  const b = await school.absence(CHILD_B);
  for (const resumeToken of [undefined, "wrong-synthetic-token", b.resumeToken]) {
    const result = await school.api("/api/book", school.booking(a.absenceId, CHILD_A, school.ids.available, { resumeToken }));
    assert.equal(result.status, 403, JSON.stringify(result.body));
    assert.equal(await absenceState(a.absenceId), "PENDING");
    assert.equal((await slot(school.ids.available)).capacity_makeup_used, 0);
  }
  assert.equal((await school.api("/api/book", school.booking(a.absenceId))).status, 200);
});

for (const secondName of [CHILD_A, "ごうせいてすと　あおい"]) test(`concurrent bookings for two absences of one child create only one seat (${secondName})`, async () => {
  const a = await school.absence();
  const b = await school.absence(secondName, { absentDateISO: school.dates.makeup, originalSlotId: school.ids.available });
  await runBlockedActions("SELECT id FROM class_slots WHERE id=$1 FOR UPDATE", [school.ids.later], [
    () => school.api("/api/book", school.booking(a.absenceId, CHILD_A, school.ids.later)),
    () => school.api("/api/book", school.booking(b.absenceId, secondName, school.ids.later, { absentDateISO: school.dates.makeup })),
  ], [200, 400]);
  await assertOccupiedSeats(school.ids.later, 1);
  assert.deepEqual([await absenceState(a.absenceId), await absenceState(b.absenceId)].sort(), ["MAKEUP_CONFIRMED", "PENDING"]);
});

test("late notification does not free a seat and cannot be used for makeup", async () => {
  const a = await school.absence(CHILD_A, { reportType: "LATE" });
  assert.equal((await slot(school.ids.original)).capacity_current, 5);
  const result = await school.api("/api/book", school.booking(a.absenceId));
  assert.equal(result.status, 400);
  assert.match(result.body.message, /遅刻/);
  assert.equal((await slot(school.ids.available)).capacity_makeup_used, 0);
});

test("slot search excludes wrong grade, closed and past lessons and counts trial participants", async () => {
  await school.pool.query("INSERT INTO trial_participants(participant_name,grade,swim_level,slot_id) VALUES ('合成体験者','合成学年','合成泳力',$1)", [school.ids.available]);
  const result = await school.api("/api/search-slots", school.input());
  assert.equal(result.status, 200);
  const byId = new Map(result.body.map((row: any) => [row.slotId, row]));
  for (const id of [school.ids.closed, school.ids.past, school.ids.sibling]) assert.ok(!byId.has(id));
  const available = byId.get(school.ids.available) as any;
  assert.equal(available.statusCode, "×");
  assert.equal(available.remainingSlots, 0);
  assert.equal(available.trialParticipantCount, 1);
  const a = await school.absence();
  assert.equal((await school.api("/api/book", school.booking(a.absenceId))).status, 400);
  assert.equal(await absenceState(a.absenceId), "PENDING");
});

for (const [scenario, message, transform] of [
  ["full", /満席/, (s: SchoolFixture) => ({ toSlotId: s.ids.full })],
  ["closed", /休講/, (s: SchoolFixture) => ({ toSlotId: s.ids.closed })],
  ["past", /開始時刻/, (s: SchoolFixture) => ({ toSlotId: s.ids.past })],
  ["wrong grade", /クラス帯/, () => ({ classBand: "中級" })],
  ["wrong child", /一致しません/, () => ({ childName: CHILD_B })],
  ["missing absence", /欠席情報が必要/, () => ({ absenceId: undefined })],
] as const) {
  test(`booking rejects ${scenario} and preserves pending absence/capacity`, async () => {
    const a = await school.absence();
    const result = await school.api("/api/book", school.booking(a.absenceId, CHILD_A, school.ids.available, transform(school)));
    assert.equal(result.status, 400);
    assert.match(result.body.message, message);
    assert.equal(await absenceState(a.absenceId), "PENDING");
    assert.equal((await slot(school.ids.available)).capacity_makeup_used, 0);
    assert.equal(Number((await school.pool.query("SELECT count(*) FROM requests")).rows[0].count), 0);
  });
}

test("expired and cancelled absences cannot book", async () => {
  const a = await school.absence();
  await school.pool.query("UPDATE absences SET makeup_deadline = now() - interval '2 days' WHERE id=$1", [a.absenceId]);
  const expired = await school.api("/api/book", school.booking(a.absenceId));
  assert.equal(expired.status, 400);
  assert.match(expired.body.message, /期限/);
  await school.api("/api/cancel-absence", { resumeToken: a.resumeToken });
  const cancelled = await school.api("/api/book", school.booking(a.absenceId));
  assert.equal(cancelled.status, 400);
  assert.match(cancelled.body.message, /キャンセル済み/);
  assert.equal((await slot(school.ids.available)).capacity_makeup_used, 0);
});

test("two simultaneous bookings for one absence create exactly one reservation", async () => {
  const a = await school.absence();
  const results = await Promise.all([school.ids.available, school.ids.later].map((id) => school.api("/api/book", school.booking(a.absenceId, CHILD_A, id))));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  assert.equal(Number((await school.pool.query("SELECT count(*) FROM requests WHERE status='確定'")).rows[0].count), 1);
  assert.equal((await slot(school.ids.available)).capacity_makeup_used + (await slot(school.ids.later)).capacity_makeup_used, 1);
});

test("two children contesting the last seat preserve capacity and roll back the loser", async () => {
  const a = await school.absence();
  const b = await school.absence(CHILD_B);
  const results = await Promise.all([[a, CHILD_A], [b, CHILD_B]].map(([absence, name]) => school.api("/api/book", school.booking(absence.absenceId, name))));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  assert.equal((await slot(school.ids.available)).capacity_makeup_used, 1);
  assert.deepEqual([await absenceState(a.absenceId), await absenceState(b.absenceId)].sort(), ["MAKEUP_CONFIRMED", "PENDING"]);
});

test("expired staff session rejects writes, and fresh login restores access", async () => {
  assert.equal((await school.api("/api/admin/courses")).status, 401);
  const login = await school.api("/api/admin/login", { loginId: "admin", password: PASSWORD });
  assert.equal(login.status, 200);
  assert.ok(login.cookie);
  assert.equal((await school.api("/api/admin/courses", undefined, login.cookie)).status, 200);
  await school.expireSessions();
  const check = await school.api("/api/staff/check", undefined, login.cookie);
  assert.equal(check.body.authenticated, false);
  const rejected = await school.api("/api/admin/courses", { name: "失効後合成", dayOfWeek: "月", startTime: "10:00" }, login.cookie);
  assert.equal(rejected.status, 401);
  assert.equal(Number((await school.pool.query("SELECT count(*) FROM courses")).rows[0].count), 0);
  const fresh = await school.api("/api/admin/login", { loginId: "admin", password: PASSWORD });
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.cookie, login.cookie);
  assert.equal((await school.api("/api/admin/courses", undefined, fresh.cookie)).status, 200);
});

test("coach session cannot use administrator writes", async () => {
  const login = await school.api("/api/admin/login", { loginId: "synthetic-coach", password: PASSWORD });
  assert.equal(login.status, 200);
  assert.equal((await school.api("/api/staff/check", undefined, login.cookie)).body.role, "coach");
  assert.equal((await school.api("/api/admin/book-without-absence", school.booking(""), login.cookie)).status, 401);
  assert.equal((await school.api(`/api/coach/daily-status?date=${school.dates.original}`, undefined, login.cookie)).status, 200);
});

test("simultaneous cancellation of the same booking must retain another child's occupied seat", async () => {
  const { a, b, requestA } = await seedTwoBookings(true);
  const payload = { requestId: requestA.id, cancelToken: requestA.cancel_token };
  const cancel = () => school.api("/api/cancel-request", payload);
  const results = await runBlockedActions("SELECT id FROM requests WHERE id=$1 FOR UPDATE", [requestA.id], [cancel, cancel]);
  assert.equal((await requestFor(b.absenceId)).child_name, CHILD_B);
  await assertOccupiedSeats(school.ids.available, 1);
  assert.deepEqual(results.map((r) => r.body.alreadyCancelled).sort(), [false, true]);
  assert.equal(await absenceState(a.absenceId), "PENDING");
  const retry = await cancel();
  assert.equal(retry.status, 200);
  assert.equal(retry.body.alreadyCancelled, true);
  await assertOccupiedSeats(school.ids.available, 1);
  assert.equal((await school.deliveries()).filter((entry) => entry.kind === "booking-cancel").length, 1);
});

for (const first of ["booking", "absence"] as const) {
  test(`cancellation overlaps booking and absence cancellation (${first} first) without a deadlock or double decrement`, async () => {
    const { a, b, requestA } = await seedTwoBookings();
    const cancelBooking = () => school.api("/api/cancel-request", { requestId: requestA.id, cancelToken: requestA.cancel_token });
    const cancelAbsence = () => school.api("/api/cancel-absence", { resumeToken: a.resumeToken });
    const actions = first === "booking" ? [cancelBooking, cancelAbsence] : [cancelAbsence, cancelBooking];
    await runBlockedActions("SELECT id FROM requests WHERE id=$1 FOR UPDATE", [requestA.id], actions);
    await assertOccupiedSeats(school.ids.available, 1);
    assert.equal((await requestFor(b.absenceId)).child_name, CHILD_B);
    assert.equal(await absenceState(a.absenceId), "CANCELLED");
    assert.equal(await absenceState(b.absenceId), "MAKEUP_CONFIRMED");
    assert.equal((await slot(school.ids.original)).capacity_current, 4);
    const retries = await Promise.all([cancelBooking(), cancelAbsence()]);
    assert.deepEqual(retries.map((r) => r.body.alreadyCancelled), [true, true]);
    await assertOccupiedSeats(school.ids.available, 1);
    assert.equal((await slot(school.ids.original)).capacity_current, 4);
  });
}

test("cancellation of two different bookings in parallel preserves a third child's seat", async () => {
  const { a, b, requestA, requestB } = await seedTwoBookings();
  await school.pool.query("UPDATE class_slots SET capacity_limit=5 WHERE id=$1", [school.ids.available]);
  const childC = "ごうせいてすと そら";
  const c = await school.absence(childC);
  assert.equal((await school.api("/api/book", school.booking(c.absenceId, childC))).status, 200);
  await runBlockedActions("SELECT id FROM class_slots WHERE id=$1 FOR UPDATE", [school.ids.available],
    [requestA, requestB].map((request) => () => school.api("/api/cancel-request", { requestId: request.id, cancelToken: request.cancel_token })));
  await assertOccupiedSeats(school.ids.available, 1);
  assert.equal((await requestFor(c.absenceId)).child_name, childC);
  assert.equal(await absenceState(a.absenceId), "PENDING");
  assert.equal(await absenceState(b.absenceId), "PENDING");
});

test("cancellation of an admin booking without an absence is safe across two entry points", async () => {
  await school.pool.query("UPDATE class_slots SET capacity_limit=4 WHERE id=$1", [school.ids.available]);
  const login = await school.api("/api/admin/login", { loginId: "admin", password: PASSWORD });
  assert.equal(login.status, 200);
  const booked = await school.api("/api/admin/book-without-absence", { ...school.input(), toSlotId: school.ids.available }, login.cookie);
  assert.equal(booked.status, 200, JSON.stringify(booked.body));
  const b = await school.absence(CHILD_B);
  assert.equal((await school.api("/api/book", school.booking(b.absenceId, CHILD_B))).status, 200);
  const request = (await school.pool.query("SELECT * FROM requests WHERE child_name=$1", [CHILD_A])).rows[0];
  assert.equal(request.absence_id, null);
  const results = await runBlockedActions("SELECT id FROM requests WHERE id=$1 FOR UPDATE", [request.id], [
    () => school.api("/api/cancel-request", { requestId: request.id, cancelToken: request.cancel_token }),
    () => school.api(`/api/cancel/${request.cancel_token}`, {}),
  ]);
  assert.deepEqual(results.map((r) => r.body.alreadyCancelled).sort(), [false, true]);
  await assertOccupiedSeats(school.ids.available, 1);
  assert.equal((await requestFor(b.absenceId)).child_name, CHILD_B);
});

test("cancellation retry after rebooking leaves the replacement and another child's reservation intact", async () => {
  const { a, b, requestA } = await seedTwoBookings();
  assert.equal((await school.api("/api/cancel-request", { requestId: requestA.id, cancelToken: requestA.cancel_token })).status, 200);
  assert.equal((await school.api("/api/book", school.booking(a.absenceId, CHILD_A, school.ids.later))).status, 200);
  const retries = await Promise.all([
    school.api(`/api/cancel/${requestA.cancel_token}`, {}),
    school.api(`/api/cancel-request/${requestA.id}`, { confirmCode: a.confirmCode }),
  ]);
  assert.deepEqual(retries.map((r) => r.status), [200, 200]);
  assert.deepEqual(retries.map((r) => r.body.alreadyCancelled), [true, true]);
  assert.equal(await absenceState(a.absenceId), "MAKEUP_CONFIRMED");
  assert.equal((await requestFor(a.absenceId)).to_slot_id, school.ids.later);
  assert.equal((await requestFor(b.absenceId)).child_name, CHILD_B);
  await assertOccupiedSeats(school.ids.available, 1);
  await assertOccupiedSeats(school.ids.later, 1);
});

test("cancellation of the same absence concurrently restores the original seat only once", async () => {
  const { a, b } = await seedTwoBookings();
  const cancel = () => school.api("/api/cancel-absence", { resumeToken: a.resumeToken });
  const results = await runBlockedActions("SELECT id FROM absences WHERE id=$1 FOR UPDATE", [a.absenceId], [cancel, cancel]);
  assert.deepEqual(results.map((r) => r.body.alreadyCancelled).sort(), [false, true]);
  assert.equal(await absenceState(a.absenceId), "CANCELLED");
  assert.equal((await slot(school.ids.original)).capacity_current, 4);
  assert.equal((await requestFor(b.absenceId)).child_name, CHILD_B);
  await assertOccupiedSeats(school.ids.available, 1);
});

async function family(size: number, prefix = "ごうせいじどう", email = false) {
  const items = [];
  for (let i = 0; i < size; i++) {
    const childName = prefix + "あいうえおか"[i];
    const contactEmail = email ? `child-${i}@example.invalid` : undefined;
    const receipt = await school.absence(childName, { contactEmail });
    items.push({ absenceId: receipt.absenceId, resumeToken: receipt.resumeToken, toSlotId: school.ids.later });
  }
  return { attemptId: randomUUID(), items };
}

test("batch requires 2–5 distinct receipts and rejects forged fields before exposing availability", async () => {
  const batch = await family(6);
  const [a, b] = batch.items;
  for (const items of [[a], batch.items, [a, a], [a, { ...b, contactEmail: "forged@example.invalid" }]]) {
    assert.equal((await school.api("/api/book-batch", { ...batch, items })).status, 400);
  }
  for (const path of ["/api/book-batch", "/api/book-batch/result"]) {
    const invalid = await school.api(path, { ...batch, items: [a, { ...b, resumeToken: a.resumeToken, toSlotId: school.ids.full }] });
    assert.equal(invalid.status, 403);
    assert.ok(!JSON.stringify(invalid.body).includes(b.absenceId));
  }
  await assertOccupiedSeats(school.ids.later, 0);
});

for (const size of [2, 3, 4, 5]) test(`batch confirms ${size} distinct children with no prior hold`, async () => {
  const batch = await family(size);
  const checked = await school.api("/api/book-batch/result", batch);
  assert.equal(checked.body.status, "unknown");
  await assertOccupiedSeats(school.ids.later, 0);
  const result = await school.api("/api/book-batch", batch);
  assert.equal(result.status, 200);
  assert.equal(result.body.bookings.length, size);
  await assertOccupiedSeats(school.ids.later, size);
});

test("legacy and current slot IDs share capacity, including trial participants", async () => {
  const batch = await family(5);
  await school.pool.query("INSERT INTO slot_id_aliases(legacy_slot_id,canonical_slot_id,source) VALUES ('old-id',$1,'test')", [school.ids.later]);
  batch.items[0].toSlotId = "old-id";
  await school.pool.query("UPDATE class_slots SET capacity_limit=9 WHERE id=$1", [school.ids.later]);
  const shortage = await school.api("/api/book-batch", batch);
  assert.equal(shortage.body.code, "BOOK_SLOT_FULL");
  await assertOccupiedSeats(school.ids.later, 0);
  await school.pool.query("UPDATE class_slots SET capacity_limit=10 WHERE id=$1", [school.ids.later]);
  await school.pool.query("INSERT INTO trial_participants(participant_name,grade,swim_level,slot_id) VALUES ('合成体験者','合成学年','合成泳力',$1)", [school.ids.later]);
  assert.equal((await school.api("/api/book-batch", batch)).body.code, "BOOK_SLOT_FULL");
  await assertOccupiedSeats(school.ids.later, 0);
  await school.pool.query("DELETE FROM trial_participants");
  assert.equal((await school.api("/api/book-batch", batch)).status, 200);
  await assertOccupiedSeats(school.ids.later, 5);
});

test("mixed classes at the same time and different absence dates use each child's own window", async () => {
  const batch = await family(3);
  const second = await school.absence("ごうせいちゅうきゅう", { classBand: "中級", originalSlotId: school.ids.sibling });
  const intermediate = "synthetic-intermediate";
  await school.pool.query(`INSERT INTO class_slots (id,date,start_time,course_label,class_band,capacity_limit,capacity_current,lesson_start_date_time)
    SELECT $1,date,start_time,course_label,'中級',2,0,lesson_start_date_time FROM class_slots WHERE id=$2`, [intermediate, school.ids.later]);
  await school.pool.query(`INSERT INTO class_slots (id,date,start_time,course_label,class_band,capacity_limit,capacity_current,lesson_start_date_time)
    SELECT 'synthetic-original',date,start_time,course_label,'中級',2,1,lesson_start_date_time FROM class_slots WHERE id=$1`, [school.ids.available]);
  const third = await school.absence("ごうせいべつび", { classBand: "中級", absentDateISO: school.dates.makeup, originalSlotId: "synthetic-original" });
  for (const receipt of [second, third]) {
    batch.items.push({ absenceId: receipt.absenceId, resumeToken: receipt.resumeToken, toSlotId: intermediate });
  }
  await school.pool.query("UPDATE global_settings SET makeup_window_days=1 WHERE id=1");
  assert.equal((await school.api("/api/book-batch", batch)).body.code, "BOOK_SLOT_OUTSIDE_RANGE");
  await assertOccupiedSeats(intermediate, 0);
  await school.pool.query("UPDATE global_settings SET makeup_window_days=2 WHERE id=1");
  assert.equal((await school.api("/api/book-batch", batch)).status, 200);
  await assertOccupiedSeats(intermediate, 2);
  await assertOccupiedSeats(school.ids.later, 3);
});

test("a failure during the fifth insert rolls back all writes and sends no notifications", async () => {
  const batch = await family(5, "ごうせいじどう", true);
  await school.pool.query("ALTER TABLE requests ADD CONSTRAINT synthetic_failure CHECK (child_name <> 'ごうせいじどうお')");
  try {
    assert.equal((await school.api("/api/book-batch", batch)).status, 500);
    for (const child of batch.items) assert.equal(await absenceState(child.absenceId), "PENDING");
    await assertOccupiedSeats(school.ids.later, 0);
    assert.equal((await school.deliveries()).filter(item => item.kind === "makeup").length, 0);
  } finally {
    await school.pool.query("ALTER TABLE requests DROP CONSTRAINT synthetic_failure");
  }
});

test("a double submit and result recovery send only individual confirmation emails, then allow one cancellation", async () => {
  const batch = await family(5, "ごうせいじどう", true);
  const results = await Promise.all([0, 1].map(() => school.api("/api/book-batch", batch)));
  assert.deepEqual(results.map(result => result.status), [200, 200]);
  assert.deepEqual(results[0].body, results[1].body);
  assert.deepEqual((await school.api("/api/book-batch/result", batch)).body, results[0].body);
  assert.equal((await school.api("/api/book-batch/result", { ...batch, attemptId: randomUUID() })).body.status, "unknown");
  const deliveries = (await school.deliveries()).filter(item => item.kind === "makeup");
  assert.equal(deliveries.length, 5);
  for (const [i, delivery] of deliveries.entries()) {
    assert.deepEqual(delivery.args.slice(0, 2), [`child-${i}@example.invalid`, `ごうせいじどう${"あいうえおか"[i]}`]);
  }
  const booked = await requestFor(batch.items[0].absenceId);
  assert.equal((await school.api(`/api/cancel-request/${booked.id}`, { confirmCode: booked.confirm_code })).status, 200);
  for (const path of ["/api/book-batch", "/api/book-batch/result"]) {
    assert.equal((await school.api(path, batch)).body.code, "BOOK_REPLAY_CHANGED");
  }
  await assertOccupiedSeats(school.ids.later, 4);
  assert.equal(await absenceState(batch.items[0].absenceId), "PENDING");
});

test("reversed slot order for two families and a single booking competing for the last seat", async () => {
  const a = await family(2, "ごうせいこう");
  const b = await family(2, "ごうせいおつ");
  a.items[1].toSlotId = school.ids.available;
  b.items[0].toSlotId = school.ids.available;
  await runBlockedActions("SELECT id FROM class_slots WHERE id IN ($1,$2) FOR UPDATE", [school.ids.later, school.ids.available], [
    () => school.api("/api/book-batch", a), () => school.api("/api/book-batch", b),
  ], [200, 400]);
  await assertOccupiedSeats(school.ids.later, 1);
  await assertOccupiedSeats(school.ids.available, 1);
  const single = await school.absence("ごうせいたんどく");
  const c = await family(2, "ごうせいへい");
  await school.pool.query("UPDATE class_slots SET capacity_limit=8 WHERE id=$1", [school.ids.later]);
  await runBlockedActions("SELECT id FROM class_slots WHERE id=$1 FOR UPDATE", [school.ids.later], [
    () => school.api("/api/book", school.booking(single.absenceId, "ごうせいたんどく", school.ids.later)),
    () => school.api("/api/book-batch", c),
  ], [200, 400]);
  await assertOccupiedSeats(school.ids.later, 2);
});

test("a changed absence, closure or started lesson prevents the entire batch", async () => {
  const batch = await family(2);
  batch.items[1].toSlotId = school.ids.closed;
  assert.equal((await school.api("/api/book-batch", batch)).body.code, "BOOK_SLOT_CLOSED");
  batch.items[1].toSlotId = school.ids.past;
  assert.equal((await school.api("/api/book-batch", batch)).body.code, "BOOK_SLOT_STARTED");
  batch.items[1].toSlotId = school.ids.later;
  await school.api("/api/cancel-absence", { resumeToken: batch.items[1].resumeToken });
  assert.equal((await school.api("/api/book-batch", batch)).body.code, "BOOK_ABSENCE_CANCELLED");
  assert.equal(await absenceState(batch.items[0].absenceId), "PENDING");
  await assertOccupiedSeats(school.ids.later, 0);
});

test("adding a receipt returns only the authorized child; invalid and ineligible codes remain private and rate-limited", async () => {
  const child = await school.absence(CHILD_A, { contactEmail: "private@example.invalid", reason: "合成理由" });
  const late = await school.absence(CHILD_B, { reportType: "LATE" });
  const add = (confirmCode: string) => school.api("/api/book-batch/add", { confirmCode });
  const result = await add(child.confirmCode);
  assert.equal(result.body.resumeToken, child.resumeToken);
  assert.ok(!JSON.stringify(result.body).includes("private@example.invalid"));
  assert.ok(!JSON.stringify(result.body).includes("合成理由"));
  assert.equal((await add(late.confirmCode)).body.code, "BOOK_LATE_NOT_BOOKABLE");
  await school.pool.query("UPDATE absences SET makeup_deadline=now()-interval '2 days' WHERE id=$1", [child.absenceId]);
  assert.equal((await add(child.confirmCode)).body.code, "BOOK_ABSENCE_DEADLINE");
  assert.equal((await add("000000")).status, 400);
  for (let i = 0; i < 10; i++) {
    if ((await add("000000")).status === 429) return;
  }
  assert.fail("Expected the shared code exchange rate limit");
});

test("notification failure leaves all bookings confirmed and does not interfere with later deliveries or recovery", async () => {
  const batch = await family(3, "ごうせいじどう", true);
  await school.pool.query("UPDATE absences SET contact_email='fail-makeup@example.invalid' WHERE id=$1", [batch.items[1].absenceId]);
  const result = await school.api("/api/book-batch", batch);
  assert.equal(result.status, 200);
  assert.deepEqual((await school.api("/api/book-batch", batch)).body, result.body);
  assert.deepEqual((await school.deliveries()).filter(item => item.kind === "makeup").map(item => item.args[0]),
    ["child-0@example.invalid", "fail-makeup@example.invalid", "child-2@example.invalid"]);
  await assertOccupiedSeats(school.ids.later, 3);
});

test("trial registration and a capacity reduction committed while waiting for the slot are counted", async () => {
  const batch = await family(5);
  const admin = await school.api("/api/admin/login", { loginId: "admin", password: PASSWORD });
  await runBlockedActions("SELECT id FROM class_slots WHERE id=$1 FOR UPDATE", [school.ids.later], [
    () => school.api("/api/admin/trial-participants", {
      participantName: "合成体験者", grade: "合成学年", swimLevel: "合成泳力", slotId: school.ids.later,
    }, admin.cookie),
    () => school.api("/api/book-batch", batch),
  ], [200, 400]);
  await assertOccupiedSeats(school.ids.later, 0);
  await school.pool.query("DELETE FROM trial_participants");
  await runBlockedActions("SELECT id FROM class_slots WHERE id=$1 FOR UPDATE", [school.ids.later], [
    async () => {
      const response = await fetch(school.baseURL + "/api/admin/update-slot", {
        method: "PUT", headers: { "Content-Type": "application/json", Cookie: admin.cookie! },
        body: JSON.stringify({ id: school.ids.later, capacityLimit: 9 }), signal: AbortSignal.timeout(10_000),
      });
      return { status: response.status, body: await response.json(), cookie: undefined };
    },
    () => school.api("/api/book-batch", batch),
  ], [200, 400]);
  await assertOccupiedSeats(school.ids.later, 0);
});

test("individual cancellations overlapping a family booking return each occupied seat exactly once", async () => {
  const old = await family(2, "ごうせいこう");
  old.items[0].toSlotId = school.ids.available;
  assert.equal((await school.api("/api/book-batch", old)).status, 200);
  const next = await family(2, "ごうせいおつ");
  next.items[0].toSlotId = school.ids.available;
  await runBlockedActions("SELECT id FROM class_slots WHERE id IN ($1,$2) FOR UPDATE", [school.ids.available, school.ids.later], [
    () => school.api("/api/cancel-absence", { resumeToken: old.items[0].resumeToken }),
    () => school.api("/api/book-batch", next),
  ]);
  await assertOccupiedSeats(school.ids.available, 1);
  await assertOccupiedSeats(school.ids.later, 2);
  assert.equal(await absenceState(old.items[0].absenceId), "CANCELLED");
});

test("a one-person booking with a second absence for the same child excludes the family from the same time", async () => {
  const batch = await family(2);
  const single = await school.absence("ごうせいじどう　あ", { absentDateISO: school.dates.makeup, originalSlotId: school.ids.available });
  await runBlockedActions("SELECT id FROM class_slots WHERE id=$1 FOR UPDATE", [school.ids.later], [
    () => school.api("/api/book", school.booking(single.absenceId, "ごうせいじどう　あ", school.ids.later, { absentDateISO: school.dates.makeup })),
    () => school.api("/api/book-batch", batch),
  ], [200, 400]);
  await assertOccupiedSeats(school.ids.later, 1);
  assert.equal(await absenceState(batch.items[1].absenceId), "PENDING");
});

const weeklyUrl = "/api/admin/weekly-courses";
async function weeklyAdmin() {
  const admin = await school.api("/api/admin/login", { loginId: "admin", password: PASSWORD });
  assert.equal(admin.status, 200);
  const put = async (path: string, data: unknown) => {
    const response = await fetch(school.baseURL + path, {
      method: "PUT", headers: { "Content-Type": "application/json", Cookie: admin.cookie! },
      body: JSON.stringify(data), signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, body: await response.json() };
  };
  const post = (path: string, data: unknown) => school.api(path, data, admin.cookie);
  const get = (path: string) => school.api(path, undefined, admin.cookie);
  return { put, post, get };
}

function courseInput(date = school.dates.makeup, courseLabel = "合成定期", startTime = "16:00") {
  return { date, startTime, courseLabel, autoExtend: true, classBands: ["初級"],
    classBandCapacities: { 初級: { capacityLimit: 12, capacityCurrent: 8 } } };
}

async function insertLegacy(day: string, label: string, time: string, limit = 12, current = 8, closed = false, band: ClassBand = "初級") {
  const id = buildCanonicalSlotId(day, time, band);
  await school.pool.query(`INSERT INTO class_slots(id,date,start_time,course_label,class_band,capacity_limit,capacity_current,
    lesson_start_date_time,is_closed,capacity_makeup_used,waitlist_count) VALUES ($1,$2,$3,$4,$9,$5,$6,$7,$8,2,1)`,
    [id, parseJstDate(day).toISOString(), time, label, limit, current, parseJstDateTime(day, time).toISOString(), closed, band]);
  return id;
}

function shift(day: string, days: number) {
  return formatJstDate(addJstDays(parseJstDate(day), days));
}

test("JST calendar has 24 open days every month, including leap years and the January Thursday exception", () => {
  for (const year of [2028, 2030, 2032]) {
    for (let month = 1; month <= 12; month++) {
      const dates = Array.from({ length: new Date(Date.UTC(year, month, 0)).getUTCDate() }, (_, i) =>
        new Date(Date.UTC(year, month - 1, i + 1)).toISOString().slice(0, 10));
      assert.equal(dates.filter(isOperatingDay).length, 24);
    }
  }
  for (const day of ["2028-02-29", "2030-01-01", "2030-01-03", "2030-01-31", "2030-12-29", "2030-12-31"]) {
    assert.equal(isOperatingDay(day), false);
  }
  for (const day of ["2030-01-04", "2030-01-29", "2030-01-30"]) assert.equal(isOperatingDay(day), true);
});

test("weekly DDL, rollback and CLI preview are safe before activation, and refuse destructive rollback after it", async () => {
  const migration = await readFile(new URL("../../db/local-migrations/20261226_weekly_courses.sql", import.meta.url), "utf8");
  const rollback = await readFile(new URL("../../db/local-migrations/20261226_weekly_courses.rollback.sql", import.meta.url), "utf8");
  const before = await slot(school.ids.original);
  await school.pool.query(rollback);
  assert.equal((await school.migrate("--preview")).ready, false);
  await school.pool.query(migration);
  await school.pool.query(migration);
  assert.deepEqual(await slot(school.ids.original), before);
  assert.equal((await school.migrate("--apply")).applied, true);
  assert.equal((await school.migrate("--apply")).migrated, 0);
  const connection = await school.pool.connect();
  try {
    await assert.rejects(connection.query(rollback), /already in use/);
    await connection.query("ROLLBACK");
  } finally { connection.release(); }
  assert.deepEqual(await slot(school.ids.original), before);
});

test("migration previews the last remaining lesson, preserves gaps and ignores ad hoc and stopped lessons", async () => {
  const day = school.dates.original;
  const weekday = "日月火水木金土"[getJstDayOfWeek(parseJstDate(day))];
  await school.pool.query("INSERT INTO courses(name,day_of_week,start_time,is_active) VALUES ('通常',$1,'16:00:00',true),('停止',$1,'17:00',false)", [weekday]);
  const history = Array.from({ length: 12 }, (_, i) => shift(day, -(i + 6) * 7)).filter(isOperatingDay);
  for (const date of history.slice(0, 4)) {
    await insertLegacy(date, "通常", "16:00:00");
    await insertLegacy(date, "停止", "17:00");
  }
  await insertLegacy(day, "通常", "16:00", 20, 2);
  await insertLegacy(day, "停止", "17:00");
  await insertLegacy(day, "臨時", "18:00");
  await insertLegacy(shift(day, 7), "臨時", "18:00");
  await school.pool.query("UPDATE class_slots SET created_at=created_at-interval '3 hours' WHERE course_label='臨時' AND date < $1", [parseJstDate(shift(day, 7)).toISOString()]);
  const admin = await weeklyAdmin();
  for (const path of [weeklyUrl, weeklyUrl + "/preview"]) assert.equal((await school.api(path)).status, 401);
  assert.equal((await school.api(weeklyUrl + "/migrate", { apply: true })).status, 401);
  const preview = (await admin.get(weeklyUrl + "/preview")).body;
  assert.equal(preview.migrated, 1);
  assert.equal(preview.groups.find((group: any) => group.courseLabel === "通常").capacityCurrent, 8);
  assert.equal((await school.pool.query("SELECT count(*) FROM weekly_courses")).rows[0].count, "0");
  const results = await Promise.all([0, 1].map(() => admin.post(weeklyUrl + "/migrate", { apply: true })));
  assert.deepEqual(results.map(r => r.body.migrated).sort(), [0, 1]);
  const rows = (await school.pool.query("SELECT * FROM class_slots WHERE course_label='通常' ORDER BY date")).rows;
  assert.equal(rows.filter(row => row.id.slice(0, 10) < day).length, 4);
  const added = rows.filter(row => row.id.slice(0, 10) > day);
  assert.ok(added.length > 40);
  assert.ok(added.every(row => row.capacity_limit === 12 && row.capacity_current === 8
    && row.capacity_makeup_used === 0 && row.waitlist_count === 0 && isOperatingDay(row.id.slice(0, 10))));
  assert.equal((await admin.get(weeklyUrl)).body.schedules.length, 1);
  assert.equal((await admin.get(weeklyUrl + "/preview")).body.migrated, 0);
});

test("unresolved migration is visible and reruns only after corrections, leaving explicit finite registrations alone", async () => {
  const admin = await weeklyAdmin();
  const day = school.dates.original;
  const second = [7, 14, 21].map(offset => shift(day, offset)).find(isOperatingDay)!;
  await insertLegacy(day, "要確認", "15:00", 10, 5);
  const secondId = await insertLegacy(second, "要確認", "15:00", 11, 6);
  await admin.post("/api/admin/create-slot", { ...courseInput(day, "期間限定", "19:00"), autoExtend: false, isRecurring: true, recurringWeeks: 5 });
  const result = await admin.post(weeklyUrl + "/migrate", { apply: true });
  assert.equal(result.body.unresolved, 1);
  assert.equal((await admin.get(weeklyUrl)).body.unresolved, 2);
  await admin.put("/api/admin/update-slot", { id: secondId, capacityLimit: 10, capacityCurrent: 5 });
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.migrated, 1);
  assert.deepEqual((await admin.get(weeklyUrl)).body.schedules.map((course: any) => course.courseLabel), ["要確認"]);
});

test("weekly continuation preserves individual edits, follows new defaults, catches up once and never resurrects a deletion", async () => {
  const admin = await weeklyAdmin();
  const input = courseInput();
  const created = await admin.post("/api/admin/create-slot", input);
  assert.equal(created.status, 200);
  const [first, second] = created.body.slots;
  const schedule = (await admin.get(weeklyUrl)).body.schedules[0];
  assert.equal((await admin.put("/api/admin/update-slot", { id: first.id, capacityLimit: 15 })).status, 200);
  assert.equal((await admin.put("/api/admin/update-slot", { id: second.id, capacityLimit: 14, capacityCurrent: 7, applyToFuture: true })).status, 200);
  assert.equal((await school.pool.query("SELECT capacity_limit FROM class_slots WHERE id=$1", [first.id])).rows[0].capacity_limit, 15);
  const last = created.body.slots.at(-1);
  await admin.post("/api/admin/delete-slot", { id: last.id });
  await school.setClock(parseJstDate(shift(input.date, 35)).toISOString());
  await Promise.all([admin.get("/api/admin/slots"), admin.get("/api/admin/slots")]);
  const fresh = (await school.pool.query("SELECT * FROM class_slots WHERE weekly_course_id=$1 AND date > $2", [schedule.id, parseJstDate(schedule.throughDate)])).rows;
  assert.ok(fresh.length >= 4);
  assert.ok(fresh.every(row => row.capacity_limit === 14 && row.capacity_current === 7));
  assert.equal((await school.pool.query("SELECT count(*) FROM class_slots WHERE id=$1", [last.id])).rows[0].count, "0");
  assert.equal((await admin.post("/api/admin/delete-slot", { id: fresh[0].id, applyToFuture: true })).body.stopped, true);
  const before = (await admin.get(weeklyUrl)).body.schedules[0];
  await school.setClock(parseJstDate(shift(input.date, 90)).toISOString());
  assert.equal((await admin.get(weeklyUrl)).body.schedules[0].throughDate, before.throughDate);
});

test("same course identity keeps ownership through creation, manual overrides, renaming and ending", async () => {
  const admin = await weeklyAdmin();
  const input = courseInput();
  const one = await admin.post("/api/admin/create-slot", { ...input, autoExtend: false });
  const otherDay = [7, 14, 21].map(offset => shift(input.date, offset)).find(isOperatingDay)!;
  const separate = await admin.post("/api/admin/create-slot", { ...input, date: otherDay, courseLabel: "別枠", autoExtend: false });
  const created = await admin.post("/api/admin/create-slot", input);
  assert.equal(created.status, 200);
  const id = created.body.slots[0].weeklyCourseId;
  const owner = async (slotId: string) => (await school.pool.query("SELECT weekly_course_id FROM class_slots WHERE id=$1", [slotId])).rows[0].weekly_course_id;
  assert.equal(await owner(one.body.slots[0].id), id);
  assert.equal(await owner(separate.body.slots[0].id), null);
  await admin.put("/api/admin/update-slot", { id: separate.body.slots[0].id, courseLabel: input.courseLabel });
  assert.equal(await owner(separate.body.slots[0].id), id);
  const last = created.body.slots.at(-1);
  await admin.post("/api/admin/delete-slot", { id: last.id });
  const manual = await admin.post("/api/admin/create-slot", { ...input, date: formatJstDate(last.date), autoExtend: false });
  assert.equal(await owner(manual.body.slots[0].id), id);
  assert.equal((await admin.put(weeklyUrl + "/" + id + "/end", { endDate: input.date })).status, 200);
  const after = [7, 14, 21].map(offset => shift(formatJstDate(last.date), offset)).find(isOperatingDay)!;
  assert.equal((await admin.post("/api/admin/create-slot", { ...input, date: after, autoExtend: false })).status, 400);
});

test("invalid day deletion cannot normalize to an existing slot", async () => {
  const admin = await weeklyAdmin();
  const id = await insertLegacy("2027-03-01", "合成", "18:00");
  for (const date of ["2027-02-29", "2027-02-30", "2027-03-01T00:00:00Z", null]) {
    assert.equal((await admin.post("/api/admin/delete-slots-by-date", { date })).status, 400);
    assert.ok(await slot(id));
  }
});

test("end date is inclusive, existing bookings remain visible and a late sibling fails atomically", async () => {
  const admin = await weeklyAdmin();
  const input = courseInput();
  const created = await admin.post("/api/admin/create-slot", input);
  const [first, next] = created.body.slots;
  const id = first.weeklyCourseId;
  const existing = await family(2);
  for (const item of existing.items) item.toSlotId = next.id;
  const original = await school.api("/api/book-batch", existing);
  assert.equal(original.status, 200);
  const pending = await family(5, "ごうせいきょうだい");
  for (const item of pending.items.slice(0, 4)) item.toSlotId = first.id;
  pending.items[4].toSlotId = next.id;
  const event = await admin.post("/api/admin/closure-events", {
    name: "臨時休講", sharedCode: "SYNTHETIC1", usageLimit: 2, expiresAtISO: shift(input.date, 30), slotIds: [next.id],
  });
  assert.equal(event.status, 200);
  assert.equal((await admin.put(weeklyUrl + "/" + id + "/end", { endDate: input.date })).status, 200);
  assert.equal((await admin.post("/api/admin/closure-events/" + event.body.event.id + "/archive", {})).status, 200);
  assert.deepEqual((await school.api("/api/book-batch", existing)).body, original.body);
  assert.equal((await admin.get(weeklyUrl)).body.affected.length, 2);
  assert.equal((await school.api("/api/book-batch", pending)).body.code, "BOOK_SLOT_CLOSED");
  for (const item of pending.items) assert.equal(await absenceState(item.absenceId), "PENDING");
  await assertOccupiedSeats(first.id, 0);
  await assertOccupiedSeats(next.id, 2);
  const search = (await school.api("/api/search-slots", school.input())).body;
  assert.ok(search.some((row: any) => row.slotId === first.id));
  assert.ok(!search.some((row: any) => row.slotId === next.id));
  assert.equal((await school.api("/api/book", school.booking(pending.items[0].absenceId, "ごうせいきょうだいあ", next.id))).status, 400);
  assert.equal((await admin.post("/api/admin/trial-participants", {
    participantName: "合成体験", grade: "学年", swimLevel: "水準", slotId: next.id,
  })).status, 400);
  const daily = await admin.get("/api/admin/daily-lessons?date=" + formatJstDate(next.date));
  assert.equal(daily.body.find((row: any) => row.id === next.id).acceptsParticipants, false);
  assert.equal(daily.body.find((row: any) => row.id === next.id).makeupCount, 2);
  const booked = await requestFor(existing.items[0].absenceId);
  assert.equal((await school.api("/api/cancel-request/" + booked.id, { confirmCode: booked.confirm_code })).status, 200);
  await assertOccupiedSeats(next.id, 1);
  assert.equal((await admin.get(weeklyUrl)).body.affected.length, 1);
});

test("a closed legacy lesson never accepts new normal, transport or makeup submissions", async () => {
  const admin = await weeklyAdmin();
  const day = shift(school.dates.original, (4 - getJstDayOfWeek(parseJstDate(school.dates.original)) + 7) % 7);
  const id = await insertLegacy(day, "休館日の既存枠", "18:00");
  const absence = await school.absence();
  const choices = await school.api("/api/class-slots?date=" + day + "&classBand=初級");
  assert.deepEqual(choices.body.slots, []);
  assert.deepEqual((await school.api("/api/transport/lessons?date=" + day)).body.slots, []);
  assert.equal((await school.api("/api/absences", school.input(CHILD_B, { absentDateISO: day, originalSlotId: id }))).status, 400);
  assert.equal((await school.api("/api/book", school.booking(absence.absenceId, CHILD_A, id))).status, 400);
  assert.equal((await admin.post("/api/admin/create-slot", { ...courseInput(day), autoExtend: false })).status, 400);
  assert.equal((await admin.post("/api/admin/create-slot", courseInput(day))).status, 400);
  assert.equal(await absenceState(absence.absenceId), "PENDING");
});

test("normal roster updates account for old absence aliases and explicit values equal to the day's attendance", async () => {
  const admin = await weeklyAdmin();
  const input = courseInput();
  const created = await admin.post("/api/admin/create-slot", input);
  const [first, next] = created.body.slots;
  const receipt = await school.absence(CHILD_A, { absentDateISO: input.date, originalSlotId: first.id });
  await school.pool.query("INSERT INTO slot_id_aliases(legacy_slot_id,canonical_slot_id,source) VALUES ('old-attendance',$1,'test')", [first.id]);
  await school.pool.query("UPDATE absences SET original_slot_id='old-attendance' WHERE id=$1", [receipt.absenceId]);
  assert.equal((await admin.put("/api/admin/update-slot", {
    id: first.id, applyToFuture: true, capacityLimit: 14, capacityCurrent: 7,
  })).status, 200);
  assert.equal((await slot(next.id)).capacity_current, 8);
  assert.equal((await admin.put("/api/admin/update-slot", {
    id: first.id, applyToFuture: true, capacityCurrent: 7, capacityCurrentIsRoster: true,
  })).status, 200);
  assert.equal((await slot(first.id)).capacity_current, 6);
  assert.equal((await slot(next.id)).capacity_current, 7);
  assert.equal((await school.api("/api/cancel-absence", { resumeToken: receipt.resumeToken })).status, 200);
  assert.equal((await slot(first.id)).capacity_current, 7);
});

test("concurrent registration preserves legacy slot identities and moved-away aliases", async () => {
  const admin = await weeklyAdmin();
  const input = courseInput();
  const other = [7, 14, 21].map(offset => shift(input.date, offset)).find(isOperatingDay)!;
  const away = [28, 35, 42].map(offset => shift(input.date, offset)).find(isOperatingDay)!;
  const original = await insertLegacy(other, "異なるコース", "16:00:00");
  await school.pool.query("UPDATE class_slots SET id='legacy-time' WHERE id=$1", [original]);
  const alias = buildCanonicalSlotId(away, input.startTime, "初級");
  await school.pool.query("INSERT INTO slot_id_aliases(legacy_slot_id,canonical_slot_id,source) VALUES ($1,$2,'test')", [alias, school.ids.original]);
  const results = await Promise.all([0, 1].map(() => admin.post("/api/admin/create-slot", input)));
  assert.deepEqual(results.map(row => row.status).sort(), [200, 400]);
  const slots = await school.pool.query("SELECT id,weekly_course_id FROM class_slots WHERE id IN ($1,$2,'legacy-time')", [original, alias]);
  assert.deepEqual(slots.rows, [{ id: "legacy-time", weekly_course_id: null }]);
  assert.equal((await admin.get(weeklyUrl)).body.schedules.length, 1);
});

test("expired weekly courses: all-past legacy data is recoverable before DDL and after one bulk apply", async () => {
  const migration = await readFile(new URL("../../db/local-migrations/20261226_weekly_courses.sql", import.meta.url), "utf8");
  const rollback = await readFile(new URL("../../db/local-migrations/20261226_weekly_courses.rollback.sql", import.meta.url), "utf8");
  await school.pool.query("DELETE FROM class_slots");
  await school.pool.query(rollback);
  const today = formatJstDate(new Date());
  const dates = new Map<number, string>();
  for (let offset = 5; offset <= 21; offset++) {
    const day = shift(today, -offset);
    const weekday = getJstDayOfWeek(parseJstDate(day));
    if (isOperatingDay(day) && !dates.has(weekday)) dates.set(weekday, day);
  }
  const recent = Array.from(dates.entries()).slice(0, 5);
  assert.equal(recent.length, 5);
  for (const [index, [weekday, last]] of recent.entries()) {
    const label = "合成定期" + index;
    await school.pool.query("INSERT INTO courses(name,day_of_week,start_time) VALUES ($1,$2,'16:00:00')",
      [label, "日月火水木金土"[weekday] + "曜"]);
    const bands: ClassBand[] = index === 0 ? ["初級", "中級", "上級"] : ["初級", "中級"];
    for (const band of bands) {
      const over = index === 0 && band !== "初級";
      let count = 0;
      for (let week = 0; count < 50; week++) {
        const date = shift(last, -week * 7);
        if (!isOperatingDay(date) || (!over && week === 5)) continue;
        const limit = over || count !== 0 ? 12 : 20;
        const closed = over ? count >= (band === "中級" ? 5 : 6) : count === 2;
        await insertLegacy(date, label, count % 2 ? "16:00:00" : "16:00", limit, over ? 14 : 8, closed, band);
        count++;
      }
    }
  }
  for (let i = 0; i < 6; i++) await insertLegacy(shift(today, -90 - i), "合成単発" + i, "18:00");
  const before = await school.pool.query("SELECT id,capacity_limit,capacity_current,is_closed FROM class_slots ORDER BY id");
  assert.equal(before.rowCount, 556);
  const preview = await school.migrate("--preview");
  assert.equal(preview.ready, false);
  assert.equal(preview.migrated, 11);
  assert.equal(preview.linked, 550);
  assert.equal(preview.unresolved, 0);
  assert.equal(preview.groups.filter((row: any) => row.overCapacityBy === 2).length, 2);
  assert.equal(preview.groups.filter((row: any) => row.decision === "expired-weekly").length, 11);
  assert.equal(preview.groups.filter((row: any) => row.decision === "single").length, 6);
  await school.pool.query(migration);
  const admin = await weeklyAdmin();
  const result = await admin.post(weeklyUrl + "/migrate", { apply: true });
  assert.equal(result.body.migrated, 11);
  assert.equal(result.body.unresolved, 0);
  const after = await school.pool.query("SELECT id,capacity_limit,capacity_current,is_closed FROM class_slots WHERE id < $1 ORDER BY id", [today]);
  assert.deepEqual(after.rows, before.rows);
  const newSlots = (await school.pool.query("SELECT * FROM class_slots WHERE id >= $1", [today])).rows;
  assert.ok(newSlots.length > 440);
  assert.ok(newSlots.every(row => row.capacity_limit === 12 &&
    row.capacity_current === (row.course_label === "合成定期0" && row.class_band !== "初級" ? 14 : 8)
    && row.capacity_makeup_used === 0 && row.waitlist_count === 0 && isOperatingDay(row.id.slice(0, 10))));
  assert.equal((await school.migrate("--apply")).migrated, 0);
  assert.equal((await admin.get(weeklyUrl)).body.schedules.length, 11);
});

test("expired weekly courses: JST cutoff and exact lesson start are inclusive, without touching older gaps", async () => {
  const admin = await weeklyAdmin();
  const today = "2030-02-26";
  await school.setClock(parseJstDateTime(today, "16:00").toISOString());
  const last = shift(today, -28);
  for (const [index, time] of ["16:00", "17:00", "18:00"].entries()) {
    const day = index === 2 ? shift(today, -29) : last;
    const label = "境界" + index;
    const weekday = "日月火水木金土"[getJstDayOfWeek(parseJstDate(day))];
    await school.pool.query("INSERT INTO courses(name,day_of_week,start_time) VALUES ($1,$2,$3)", [label, weekday, time]);
    for (const offset of [0, 7, 14]) await insertLegacy(shift(day, -offset), label, time);
  }
  const preview = (await admin.get(weeklyUrl + "/preview")).body;
  assert.equal(preview.migrated, 2);
  assert.equal(preview.groups.find((row: any) => row.courseLabel === "境界2").decision, "stale");
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.unresolved, 1);
  const dates = (await school.pool.query("SELECT id FROM class_slots WHERE course_label LIKE '境界%' AND id > $1 ORDER BY id", [last + "_zz"])).rows;
  assert.equal(dates[0].id, buildCanonicalSlotId(today, "17:00", "初級"));
  assert.ok(!dates.some(row => row.id.startsWith(today + "_16:00")));
  assert.equal((await admin.get(weeklyUrl)).body.unresolved, 3);
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.migrated, 0);
});

test("expired weekly courses: conflicting, insufficient and stopped histories stay out of automatic extension", async () => {
  const admin = await weeklyAdmin();
  const today = "2030-02-26";
  await school.setClock(parseJstDateTime(today, "16:00").toISOString());
  await school.pool.query("DELETE FROM class_slots");
  const week = ["2030-02-19", "2030-02-12", "2030-02-05"];
  const history = async (name: string, time: string, days: string[], active: boolean | null, closed = false) => {
    if (active !== null) {
      const weekday = "日月火水木金土"[getJstDayOfWeek(parseJstDate(days[0]))];
      await school.pool.query("INSERT INTO courses(name,day_of_week,start_time,is_active) VALUES ($1,$2,$3,$4)", [name, weekday, time, active]);
    }
    for (const day of days) await insertLegacy(day, name, time, 12, 8, closed);
  };
  await history("旧名", "12:00", week, true);
  await history("別名", "12:00:00", week.map(day => shift(day, -21)), true);
  await history("停止", "13:00", week, false);
  await history("未一致", "14:00", week, null);
  await history("不足", "15:00", week.slice(0, 2), true);
  await history("休講", "16:00", week, true, true);
  await history("木曜", "17:00", week.map(day => shift(day, 2)), true);
  await history("単発", "18:00", week.slice(0, 1), true);
  await admin.post("/api/admin/create-slot", { ...courseInput(week[2], "期間指定", "19:00"),
    autoExtend: false, isRecurring: true, recurringWeeks: 3 });
  const preview = (await admin.get(weeklyUrl + "/preview")).body;
  assert.equal(preview.migrated, 0);
  assert.deepEqual(Object.fromEntries(preview.groups
    .map((row: any) => [row.courseLabel, row.decision])), {
    旧名: "conflict", 別名: "conflict", 停止: "inactive", 未一致: "unmatched",
    不足: "insufficient-history", 休講: "uncertain-capacity", 木曜: "closed-weekday", 単発: "single",
  });
  const applied = await admin.post(weeklyUrl + "/migrate", { apply: true });
  assert.equal(applied.body.unresolved, 5);
  const pending = (await admin.get(weeklyUrl + "/preview")).body;
  assert.equal(pending.groups.length, 5);
  assert.equal((await admin.get(weeklyUrl)).body.schedules.length, 0);
  await school.pool.query("UPDATE courses SET is_active=false WHERE name='別名'");
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.migrated, 1);
  const registered = (await admin.get(weeklyUrl)).body.schedules[0];
  await admin.put(weeklyUrl + "/" + registered.id + "/end", { endDate: week[0] });
  await admin.post(weeklyUrl + "/migrate", { apply: true });
  assert.equal((await admin.get(weeklyUrl)).body.schedules[0].endDate, week[0]);
});

test("expired weekly courses: both labels are held when their eligibility depends on mixed masters or a distant final lesson", async () => {
  const admin = await weeklyAdmin();
  await school.setClock(parseJstDateTime("2030-02-26", "16:00").toISOString());
  await school.pool.query("DELETE FROM class_slots");
  const week = ["2030-02-19", "2030-02-12", "2030-02-05"];
  for (const [label, time, days] of [
    ["重複一", "12:00", week], ["重複二", "12:00", week.map(day => shift(day, -21))],
    ["直近", "15:00", week], ["将来", "15:00", week.map(day => shift(day, -42))],
    ["独立", "16:00", week],
  ] as const) {
    await school.pool.query("INSERT INTO courses(name,day_of_week,start_time,is_active) VALUES ($1,'火曜',$2,true)", [label, time]);
    if (time === "12:00") {
      await school.pool.query("INSERT INTO courses(name,day_of_week,start_time,is_active) VALUES ($1,'火曜',$2,false)", [label, time]);
    }
    for (const day of days) await insertLegacy(day, label, time);
  }
  const futureId = await insertLegacy("2030-03-12", "将来", "15:00");
  await school.pool.query("UPDATE class_slots SET created_at = created_at + interval '2 hours' WHERE id=$1", [futureId]);
  const preview = (await admin.get(weeklyUrl + "/preview")).body;
  const result = await admin.post(weeklyUrl + "/migrate", { apply: true });
  assert.equal(preview.migrated, 1);
  assert.equal(result.status, 200);
  assert.equal(result.body.migrated, 1);
  assert.equal(result.body.unresolved, 4);
  assert.deepEqual((await admin.get(weeklyUrl)).body.schedules.map((course: any) => course.courseLabel), ["独立"]);
  const pending = (await admin.get(weeklyUrl + "/preview")).body.groups;
  assert.equal(pending.length, 4);
  assert.ok(pending.every((group: any) => group.decision === "conflict"));
  await school.pool.query("UPDATE courses SET is_active=false WHERE name IN ('重複二','直近')");
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.migrated, 2);
  assert.equal((await admin.get(weeklyUrl)).body.unresolved, 0);
});

test("weekly migration: uncertain capacity and duplicate legacy rows block competing labels until resolved", async () => {
  const admin = await weeklyAdmin();
  await school.setClock(parseJstDateTime("2030-02-26", "16:00").toISOString());
  await school.pool.query("DELETE FROM class_slots");
  for (const [name, time, days] of [
    ["期限切れ一", "15:00", ["2030-02-19", "2030-02-12", "2030-02-05"]],
    ["期限切れ二", "16:00", ["2030-02-19", "2030-02-12", "2030-02-05"]],
    ["人数不明", "15:00", ["2030-03-05", "2030-03-12", "2030-03-19"]],
    ["重複", "16:00", ["2030-03-05", "2030-03-12", "2030-03-19"]],
  ] as const) {
    await school.pool.query("INSERT INTO courses(name,day_of_week,start_time) VALUES ($1,'火曜',$2)", [name, time]);
    for (const day of days) await insertLegacy(day, name, time, 12, 8, name === "人数不明");
  }
  await school.pool.query(`INSERT INTO class_slots(id,date,start_time,course_label,class_band,capacity_limit,capacity_current,lesson_start_date_time)
    SELECT 'duplicate-legacy-id',date,start_time,course_label,class_band,capacity_limit,capacity_current,lesson_start_date_time
    FROM class_slots WHERE id='2030-03-05_16:00_shokyu'`);
  const preview = (await admin.get(weeklyUrl + "/preview")).body;
  assert.equal(preview.migrated, 0);
  assert.equal(preview.unresolved, 4);
  const applied = await admin.post(weeklyUrl + "/migrate", { apply: true });
  assert.equal(applied.body.migrated, 0);
  assert.equal((await admin.get(weeklyUrl)).body.unresolved, 13);
  const held = (await admin.get(weeklyUrl + "/preview")).body.groups;
  assert.equal(held.length, 4);
  assert.equal(held.find((row: any) => row.courseLabel === "人数不明").decision, "uncertain-capacity");
  await school.pool.query("UPDATE class_slots SET is_closed=false WHERE course_label='人数不明'");
  await school.pool.query("DELETE FROM class_slots WHERE id='duplicate-legacy-id'");
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.unresolved, 4);
  await school.pool.query("UPDATE courses SET is_active=false WHERE name LIKE '期限切れ%'");
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.migrated, 2);
  assert.deepEqual((await admin.get(weeklyUrl)).body.schedules.map((course: any) => course.courseLabel), ["人数不明", "重複"]);
});

test("over-capacity migration preserves the roster and opens one seat only after the third absence", async () => {
  const admin = await weeklyAdmin();
  const today = school.dates.original;
  await school.setClock(parseJstDateTime(today, "08:00").toISOString());
  const weekday = "日月火水木金土"[getJstDayOfWeek(parseJstDate(today))];
  await school.pool.query("INSERT INTO courses(name,day_of_week,start_time) VALUES ('合成超過',$1,'16:00:00')", [weekday]);
  const history = [7, 14, 21, 28, 35].map(days => shift(today, -days)).filter(isOperatingDay);
  for (const day of history) await insertLegacy(day, "合成超過", "16:00", 9, 11);
  const old = await school.pool.query("SELECT id,capacity_limit,capacity_current,capacity_makeup_used FROM class_slots WHERE course_label='合成超過' ORDER BY id");
  const preview = (await admin.get(weeklyUrl + "/preview")).body;
  const group = preview.groups.find((row: any) => row.courseLabel === "合成超過");
  assert.equal(group.decision, "expired-weekly");
  assert.equal(group.overCapacityBy, 2);
  const applied = await admin.post(weeklyUrl + "/migrate", { apply: true });
  assert.equal(applied.body.migrated, 1);
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.migrated, 0);
  const preserved = await school.pool.query("SELECT id,capacity_limit,capacity_current,capacity_makeup_used FROM class_slots WHERE course_label='合成超過' AND id < $1 ORDER BY id", [today]);
  assert.deepEqual(preserved.rows, old.rows);
  const generated = (await school.pool.query("SELECT * FROM class_slots WHERE course_label='合成超過' AND id >= $1 ORDER BY id", [today])).rows;
  assert.ok(generated.length > 40);
  assert.ok(generated.every(row => row.capacity_limit === 9 && row.capacity_current === 11 && row.capacity_makeup_used === 0));
  const target = generated[0].id;
  assert.equal(target, buildCanonicalSlotId(today, "16:00", "初級"));
  const receipt = await school.absence();
  const familyInput = await family(2);
  familyInput.items[1].toSlotId = target;
  for (const count of [0, 1, 2, 3]) {
    if (count > 0) {
      await school.absence("ごうせいれんしゅう" + "あいう"[count - 1], { originalSlotId: target });
    }
    const choices = (await school.api("/api/search-slots", school.input())).body;
    const choice = choices.find((row: any) => row.slotId === target);
    assert.equal(choice.remainingSlots, count === 3 ? 1 : 0);
    assert.equal(choice.statusCode, count === 3 ? "△" : "×");
    if (count < 3) {
      assert.equal((await school.api("/api/book", school.booking(receipt.absenceId, CHILD_A, target))).body.code, "BOOK_SLOT_FULL");
      assert.equal((await school.api("/api/book-batch", familyInput)).body.code, "BOOK_SLOT_FULL");
      await assertOccupiedSeats(school.ids.later, 0);
      await assertOccupiedSeats(target, 0);
      assert.equal(await absenceState(receipt.absenceId), "PENDING");
    }
  }
  assert.equal((await school.api("/api/book", school.booking(receipt.absenceId, CHILD_A, target))).status, 200);
  await assertOccupiedSeats(target, 1);
  assert.equal((await slot(generated[1].id)).capacity_current, 11);
});

test("over-capacity migration requires a repeated ordinary pair even for a future course", async () => {
  const admin = await weeklyAdmin();
  await school.setClock(parseJstDateTime("2030-02-26", "08:00").toISOString());
  const days = ["2030-03-05", "2030-03-12", "2030-03-19"];
  const cases = [
    { label: "合成反復", time: "15:00", values: [[8, 10], [8, 10], [13, 10]], decision: "weekly" },
    { label: "合成単回", time: "16:00", values: [[8, 10], [8, 10], [8, 10]], decision: "uncertain-capacity" },
    { label: "合成別値", time: "17:00", values: [[8, 10], [8, 11], [9, 10]], decision: "uncertain-capacity" },
    { label: "合成負数", time: "18:00", values: [[-1, 2], [-1, 2], [-1, 2]], decision: "uncertain-capacity" },
    { label: "合成負人数", time: "19:00", values: [[8, -1], [8, -1], [8, -1]], decision: "uncertain-capacity" },
  ];
  for (const { label, time, values } of cases) {
    for (const [i, day] of days.entries()) {
      await insertLegacy(day, label, time, values[i][0], values[i][1], label === "合成単回" && i === 0);
    }
  }
  await school.absence(CHILD_A, { absentDateISO: days[1], originalSlotId: buildCanonicalSlotId(days[1], "16:00", "初級") });
  const preview = (await admin.get(weeklyUrl + "/preview")).body;
  for (const { label, decision } of cases) {
    assert.equal(preview.groups.find((row: any) => row.courseLabel === label).decision, decision);
  }
  assert.equal(preview.migrated, 1);
  assert.equal(preview.unresolved, 4);
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.migrated, 1);
  assert.equal((await admin.get(weeklyUrl)).body.schedules[0].capacityCurrent, 10);
  assert.equal((await admin.post(weeklyUrl + "/migrate", { apply: true })).body.migrated, 0);
});
