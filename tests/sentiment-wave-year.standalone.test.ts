import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSseTimeText } from "../modules/stock/backend/sentiment-wave-fetcher.ts";

test("parseSseTimeText rolls MM-DD back to prior year across New Year boundary", () => {
  const jan2 = Date.parse("2027-01-02T03:00:00Z"); // 2027-01-02 11:00 Beijing
  assert.equal(parseSseTimeText("12-30 15:20", jan2), "2026-12-30 15:20");
  assert.equal(parseSseTimeText("12-31 23:59", jan2), "2026-12-31 23:59");
  assert.equal(parseSseTimeText("01-01 09:30", jan2), "2027-01-01 09:30");
  assert.equal(parseSseTimeText("01-02 10:15", jan2), "2027-01-02 10:15");
});

test("parseSseTimeText handles same-year dates in December without rolling back", () => {
  const dec21 = Date.parse("2026-12-21T14:00:00Z"); // 2026-12-21 22:00 Beijing
  assert.equal(parseSseTimeText("12-21 15:00", dec21), "2026-12-21 15:00");
  assert.equal(parseSseTimeText("12-22 08:00", dec21), "2026-12-22 08:00");
});
