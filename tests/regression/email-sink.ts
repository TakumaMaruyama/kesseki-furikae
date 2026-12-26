// Test-only replacement of the delivery boundary. No recipient or message leaves the fixture.
export const deliveries: Array<{ kind: string; args: unknown[] }> = [];
const record = (kind: string) => async (...args: unknown[]) => { deliveries.push({ kind, args }); };
export const sendConfirmationEmail = record("confirmation");
export const sendExpiredEmail = record("expired");
export const sendAbsenceConfirmationEmail = record("absence");
export const sendMakeupConfirmationEmail = async (...args: unknown[]) => {
  await record("makeup")(...args);
  if (args[0] === "fail-makeup@example.invalid") throw new Error("Synthetic delivery failure");
};
export const sendCancellationEmail = record("absence-cancel");
export const sendRequestCancellationEmail = record("booking-cancel");
