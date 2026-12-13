import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { clientIp } from "../lib/client-ip.js";

/** Who/where a request comes from; read by the audit recorder. */
export interface AuditRequestContext {
  requestId: string;
  ipAddress: string | null;
  userAgent: string | null;
  actorUserId?: number;
  studioId?: number;
}

const storage = new AsyncLocalStorage<AuditRequestContext>();

/** Mount once, before the routes. */
export function auditContextMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  const userAgent = req.headers["user-agent"];
  storage.run(
    {
      requestId: randomUUID(),
      ipAddress: clientIp(req),
      userAgent: typeof userAgent === "string" ? userAgent.slice(0, 512) : null,
    },
    next,
  );
}

/** Called by requireAuth once the token is verified. */
export function setAuditActor(actor: { userId: number; studioId?: number | undefined }) {
  const store = storage.getStore();
  if (!store) return;
  store.actorUserId = actor.userId;
  if (actor.studioId !== undefined) store.studioId = actor.studioId;
}

export function getAuditContext(): AuditRequestContext | undefined {
  return storage.getStore();
}
