const assert = require("node:assert/strict");
const test = require("node:test");
const { calculateDeposit } = require("../../content/bonus-accumulation.js");

test("keeps and adds a previous bonus when the current balance still covers it", () => {
  assert.deepEqual(calculateDeposit(3500, 7000, 2000), {
    effectiveAmount: 3500,
    nextAmount: 5500,
    shouldConfirm: true
  });
});

test("expires the previous bonus below its exact threshold and starts a new baseline", () => {
  assert.deepEqual(calculateDeposit(3500, 3499.99, 2000), {
    effectiveAmount: 0,
    nextAmount: 2000,
    shouldConfirm: false
  });
  assert.deepEqual(calculateDeposit(3500, 3500, 2000), {
    effectiveAmount: 3500,
    nextAmount: 5500,
    shouldConfirm: true
  });
});

test("does not confirm or change an existing bonus when a deposit grants none", () => {
  assert.deepEqual(calculateDeposit(3500, 7000, 0), {
    effectiveAmount: 3500,
    nextAmount: 3500,
    shouldConfirm: false
  });
});
