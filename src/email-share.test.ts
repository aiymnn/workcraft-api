import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { studioOwnerCredentials } from "./test-support/studio-owner.js";

const sendMail = vi.fn(async () => ({
  messageId: "test-message-id",
  accepted: ["client@example.com"],
}));

vi.mock("./lib/mailer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/mailer.js")>();
  return {
    ...actual,
    isSmtpConfigured: () => true,
    sendMail,
  };
});

const { default: app } = await import("./app.js");

describe("Quote / invoice email send", () => {
  const { email, password } = studioOwnerCredentials();

  beforeEach(() => {
    sendMail.mockClear();
  });

  it("sends quotation email with mocked SMTP and marks SENT", async () => {
    expect(email).toBeTruthy();
    expect(password).toBeTruthy();

    const login = await request(app).post("/api/auth/login").send({
      email,
      password,
    });
    expect(login.status).toBe(200);
    const auth = { Authorization: `Bearer ${login.body.data.accessToken}` };

    const clientRes = await request(app)
      .post("/api/clients")
      .set(auth)
      .send({
        name: `Email client ${Date.now()}`,
        email: "client@example.com",
      });
    expect(clientRes.status).toBe(201);
    const clientId = clientRes.body.data.client.id as number;

    const created = await request(app)
      .post("/api/quotations")
      .set(auth)
      .send({
        clientId,
        lineItems: [{ name: "Package", quantity: 1, unitPrice: 100 }],
      });
    expect(created.status).toBe(201);
    const quoteId = created.body.data.quotation.id as number;

    const sent = await request(app)
      .post(`/api/quotations/${quoteId}/send-email`)
      .set(auth)
      .send({ attachPdf: false });
    expect(sent.status).toBe(200);
    expect(sent.body.status).toBe("success");
    expect(sent.body.data.to).toBe("client@example.com");
    expect(sent.body.data.status).toBe("SENT");
    expect(sendMail).toHaveBeenCalledTimes(1);

    await request(app).delete(`/api/quotations/${quoteId}`).set(auth);
    await request(app).delete(`/api/clients/${clientId}`).set(auth);
  });
});
