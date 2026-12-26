import assert from "node:assert/strict";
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
