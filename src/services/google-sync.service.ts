import { and, asc, eq, gte, lte } from "drizzle-orm";
import { db } from "../db/database.js";
import { clients } from "../db/schema/clients.js";
import { jobSessions, jobs } from "../db/schema/jobs.js";
import { userOauthConnections } from "../db/schema/user_sessions.js";
import { getPrimaryStudioMembership } from "../auth/auth.service.js";
import {
  uploadDriveFile,
  upsertGoogleCalendarEvent,
  withGoogleAccessToken,
} from "../lib/google-api.js";
import { GoogleOauthError } from "../lib/google-oauth.js";

async function getGoogleConnection(userId: number) {
  const rows = await db
    .select()
    .from(userOauthConnections)
    .where(
      and(
        eq(userOauthConnections.userId, userId),
        eq(userOauthConnections.provider, "GOOGLE"),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function persistAccessToken(userId: number, accessTokenEnc: string) {
  await db
    .update(userOauthConnections)
    .set({ accessTokenEnc })
    .where(
      and(
        eq(userOauthConnections.userId, userId),
        eq(userOauthConnections.provider, "GOOGLE"),
      ),
    );
}

async function clearGoogleTokens(userId: number) {
  await db
    .update(userOauthConnections)
    .set({
      accessTokenEnc: null,
      refreshTokenEnc: null,
      calendarSyncEnabled: false,
      driveReceiptsEnabled: false,
    })
    .where(
      and(
        eq(userOauthConnections.userId, userId),
        eq(userOauthConnections.provider, "GOOGLE"),
      ),
    );
}

function sessionEnd(startsAt: Date, endsAt: Date | null) {
  if (endsAt && endsAt.getTime() > startsAt.getTime()) return endsAt;
  const fallback = new Date(startsAt);
  fallback.setHours(fallback.getHours() + 2);
  return fallback;
}

async function runWithTokenRecovery<T>(
  userId: number,
  connection: NonNullable<Awaited<ReturnType<typeof getGoogleConnection>>>,
  run: (accessToken: string) => Promise<T>,
) {
  try {
    return await withGoogleAccessToken(
      connection,
      (enc) => persistAccessToken(userId, enc),
      run,
    );
  } catch (error) {
    if (error instanceof GoogleOauthError && error.statusCode === 401) {
      await clearGoogleTokens(userId);
    }
    throw error;
  }
}

/** Push upcoming studio sessions to the user's primary Google Calendar. */
export async function syncStudioCalendar(userId: number) {
  const connection = await getGoogleConnection(userId);
  if (!connection?.accessTokenEnc) {
    throw new GoogleOauthError("Connect Google first.", 409);
  }
  if (!connection.calendarSyncEnabled) {
    throw new GoogleOauthError("Calendar sync is off for this account.", 409);
  }

  const membership = await getPrimaryStudioMembership(userId);
  if (!membership) {
    throw new GoogleOauthError("No studio membership for this account.", 403);
  }

  const now = new Date();
  const horizon = new Date(now);
  horizon.setDate(horizon.getDate() + 120);

  const sessions = await db
    .select({
      id: jobSessions.id,
      label: jobSessions.label,
      venue: jobSessions.venue,
      startsAt: jobSessions.startsAt,
      endsAt: jobSessions.endsAt,
      googleEventId: jobSessions.googleEventId,
      jobId: jobs.id,
      jobNumber: jobs.number,
      clientName: clients.name,
    })
    .from(jobSessions)
    .innerJoin(jobs, eq(jobSessions.jobId, jobs.id))
    .innerJoin(clients, eq(jobs.clientId, clients.id))
    .where(
      and(
        eq(jobs.studioId, membership.studioId),
        gte(jobSessions.startsAt, now),
        lte(jobSessions.startsAt, horizon),
      ),
    )
    .orderBy(asc(jobSessions.startsAt))
    .limit(200);

  let synced = 0;

  await runWithTokenRecovery(userId, connection, async (accessToken) => {
    for (const session of sessions) {
      const summary = [
        session.clientName,
        session.label || session.jobNumber || `Job ${session.jobId}`,
      ]
        .filter(Boolean)
        .join(" · ");

      const eventId = await upsertGoogleCalendarEvent(
        accessToken,
        session.googleEventId,
        {
          summary,
          description: `Workcraft job ${session.jobNumber ?? session.jobId}`,
          ...(session.venue ? { location: session.venue } : {}),
          startsAt: session.startsAt,
          endsAt: sessionEnd(session.startsAt, session.endsAt),
        },
      );

      if (eventId !== session.googleEventId) {
        await db
          .update(jobSessions)
          .set({ googleEventId: eventId })
          .where(eq(jobSessions.id, session.id));
      }
      synced += 1;
    }
  });

  return {
    synced: true as const,
    purpose: "calendar" as const,
    syncedAt: new Date(),
    eventCount: synced,
  };
}

/** Ensure Drive receipts folder exists. */
export async function syncDriveReceiptsFolder(userId: number) {
  const connection = await getGoogleConnection(userId);
  if (!connection?.accessTokenEnc) {
    throw new GoogleOauthError("Connect Google first.", 409);
  }
  if (!connection.driveReceiptsEnabled) {
    throw new GoogleOauthError(
      "Drive receipts are off for this account.",
      409,
    );
  }

  const result = await runWithTokenRecovery(
    userId,
    connection,
    async (accessToken) =>
      uploadDriveFile({
        accessToken,
        folderName: "Workcraft Receipts",
        filename: `.workcraft-ready-${Date.now()}.txt`,
        mimeType: "text/plain",
        bytes: Buffer.from("Workcraft Drive receipts folder is ready.\n"),
      }),
  );

  return {
    synced: true as const,
    purpose: "drive" as const,
    syncedAt: new Date(),
    folderUrl: result.url,
    fileId: result.fileId,
  };
}

export async function uploadExpenseReceiptToDrive(input: {
  userId: number;
  filename: string;
  mimeType: string;
  bytes: Buffer;
}) {
  const connection = await getGoogleConnection(input.userId);
  if (!connection?.accessTokenEnc || !connection.driveReceiptsEnabled) {
    throw new GoogleOauthError(
      "Connect Google Drive receipts in Account first.",
      409,
    );
  }

  return runWithTokenRecovery(input.userId, connection, async (accessToken) =>
    uploadDriveFile({
      accessToken,
      folderName: "Workcraft Receipts",
      filename: input.filename,
      mimeType: input.mimeType,
      bytes: input.bytes,
    }),
  );
}

/** Best-effort: push one job's sessions after create/update. */
export async function syncJobSessionsToCalendarBestEffort(
  userId: number,
  studioId: number,
  jobId: number,
) {
  try {
    const connection = await getGoogleConnection(userId);
    if (!connection?.accessTokenEnc || !connection.calendarSyncEnabled) {
      return;
    }

    const sessions = await db
      .select({
        id: jobSessions.id,
        label: jobSessions.label,
        venue: jobSessions.venue,
        startsAt: jobSessions.startsAt,
        endsAt: jobSessions.endsAt,
        googleEventId: jobSessions.googleEventId,
        jobNumber: jobs.number,
        clientName: clients.name,
      })
      .from(jobSessions)
      .innerJoin(jobs, eq(jobSessions.jobId, jobs.id))
      .innerJoin(clients, eq(jobs.clientId, clients.id))
      .where(and(eq(jobs.id, jobId), eq(jobs.studioId, studioId)));

    await runWithTokenRecovery(userId, connection, async (accessToken) => {
      for (const session of sessions) {
        const eventId = await upsertGoogleCalendarEvent(
          accessToken,
          session.googleEventId,
          {
            summary: `${session.clientName} · ${session.label || session.jobNumber || `Job ${jobId}`}`,
            description: `Workcraft job ${session.jobNumber ?? jobId}`,
            ...(session.venue ? { location: session.venue } : {}),
            startsAt: session.startsAt,
            endsAt: sessionEnd(session.startsAt, session.endsAt),
          },
        );
        if (eventId !== session.googleEventId) {
          await db
            .update(jobSessions)
            .set({ googleEventId: eventId })
            .where(eq(jobSessions.id, session.id));
        }
      }
    });
  } catch (error) {
    console.error("Best-effort Google calendar sync failed.", error);
  }
}
