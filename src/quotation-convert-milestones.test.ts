import { describe, expect, it } from "vitest";
import { buildInvoiceMilestonesFromQuote } from "./services/quotation.service.js";

describe("buildInvoiceMilestonesFromQuote", () => {
  it("creates a full-payment milestone when there are no payment rows", () => {
    const shoot = new Date("2026-12-20T01:00:00.000Z");
    const milestones = buildInvoiceMilestonesFromQuote({
      paymentRows: [],
      totalAmount: "1500.00",
      shootStart: shoot,
    });
    expect(milestones).toHaveLength(1);
    expect(milestones[0]).toMatchObject({
      label: "Full payment",
      amount: "1500.00",
    });
  });

  it("splits FIXED and PCT_TOTAL and rounds the last row to the total", () => {
    const milestones = buildInvoiceMilestonesFromQuote({
      paymentRows: [
        {
          label: "Deposit",
          type: "FIXED",
          value: "500",
          dueN: 0,
          dueUnit: "DAYS",
          dueAnchor: "TODAY",
          sortOrder: 0,
        },
        {
          label: "Balance",
          type: "PCT_TOTAL",
          value: "100",
          dueN: 0,
          dueUnit: "DAYS",
          dueAnchor: "BEFORE_SHOOT",
          sortOrder: 1,
        },
      ],
      totalAmount: "1000",
      shootStart: new Date("2026-12-20T01:00:00.000Z"),
    });
    expect(milestones).toHaveLength(2);
    expect(milestones[0]?.amount).toBe("500.00");
    // Second row was 100% of total before last-row fix → clamped to remainder.
    expect(milestones[1]?.amount).toBe("500.00");
    const sum = milestones.reduce((s, m) => s + Number(m.amount), 0);
    expect(sum).toBe(1000);
  });
});
