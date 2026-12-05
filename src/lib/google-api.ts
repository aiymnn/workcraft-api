import { env } from "../config/env.js";
import {
  GoogleOauthError,
  isGoogleConfigured,
} from "./google-oauth.js";
import { decryptToken, encryptToken } from "./token-crypto.js";

export type GoogleConnectionTokens = {
  accessTokenEnc: string | null;
  refreshTokenEnc: string | null;
};

export async function refreshGoogleAccessToken(refreshToken: string) {
  if (!isGoogleConfigured()) {
    throw new GoogleOauthError("Google is not configured on this server.", 503);
  }

  let response: Response;
  try {
    response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }).toString(),
    });
  } catch (error) {
    console.error("Google refresh failed.", error);
    throw new GoogleOauthError("Unable to reach Google right now.", 503);
  }

  const text = await response.text();
  if (!response.ok) {
    console.error("Google refresh rejected.", response.status, text);
    if (text.includes("invalid_grant")) {
      throw new GoogleOauthError(
        "Google access was revoked. Reconnect from Account.",
        401,
      );
    }
    throw new GoogleOauthError("Google rejected the token refresh.", 502);
  }

  let payload: { access_token?: string; expires_in?: number };
  try {
    payload = JSON.parse(text);
  } catch {
    throw new GoogleOauthError("Unexpected Google refresh response.", 502);
  }

  if (!payload.access_token) {
    throw new GoogleOauthError("Google returned no access token.", 502);
  }

  return {
    accessToken: payload.access_token,
    expiresInSeconds: payload.expires_in ?? null,
  };
}

/**
 * Decrypt access token; refresh + persist when Google returns 401.
 * `persistAccessToken` updates the encrypted access token in DB.
 */
export async function withGoogleAccessToken<T>(
  connection: GoogleConnectionTokens,
  persistAccessToken: (accessTokenEnc: string) => Promise<void>,
  run: (accessToken: string) => Promise<T>,
): Promise<T> {
  if (!connection.accessTokenEnc) {
    throw new GoogleOauthError("Connect Google first.", 409);
  }

  const accessToken = decryptToken(connection.accessTokenEnc);
  if (!accessToken) {
    throw new GoogleOauthError(
      "Stored Google token is unreadable. Reconnect from Account.",
      409,
    );
  }

  try {
    return await run(accessToken);
  } catch (error) {
    const needsRefresh =
      error instanceof GoogleOauthError && error.statusCode === 401;
    if (!needsRefresh || !connection.refreshTokenEnc) throw error;

    const refreshToken = decryptToken(connection.refreshTokenEnc);
    if (!refreshToken) throw error;

    const refreshed = await refreshGoogleAccessToken(refreshToken);
    await persistAccessToken(encryptToken(refreshed.accessToken));
    return run(refreshed.accessToken);
  }
}

export async function googleFetchJson(
  accessToken: string,
  url: string,
  init?: RequestInit,
) {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch (error) {
    console.error("Google API request failed.", error);
    throw new GoogleOauthError("Unable to reach Google right now.", 503);
  }

  const text = await response.text();
  if (response.status === 401) {
    throw new GoogleOauthError("Google access token expired.", 401);
  }
  if (!response.ok) {
    console.error("Google API error.", response.status, text.slice(0, 500));
    throw new GoogleOauthError("Google API request failed.", 502);
  }

  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GoogleOauthError("Unexpected Google API response.", 502);
  }
}

export type CalendarEventInput = {
  summary: string;
  description?: string;
  location?: string;
  startsAt: Date;
  endsAt: Date;
};

export async function upsertGoogleCalendarEvent(
  accessToken: string,
  eventId: string | null,
  input: CalendarEventInput,
) {
  const body = {
    summary: input.summary,
    description: input.description ?? undefined,
    location: input.location ?? undefined,
    start: { dateTime: input.startsAt.toISOString() },
    end: { dateTime: input.endsAt.toISOString() },
  };

  if (eventId) {
    const patched = (await googleFetchJson(
      accessToken,
      `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    )) as { id?: string } | null;
    return patched?.id ?? eventId;
  }

  const created = (await googleFetchJson(
    accessToken,
    "https://www.googleapis.com/calendar/v3/calendars/primary/events",
    { method: "POST", body: JSON.stringify(body) },
  )) as { id?: string } | null;

  if (!created?.id) {
    throw new GoogleOauthError("Google did not return an event id.", 502);
  }
  return created.id;
}

export async function deleteGoogleCalendarEvent(
  accessToken: string,
  eventId: string,
) {
  try {
    await googleFetchJson(
      accessToken,
      `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`,
      { method: "DELETE" },
    );
  } catch (error) {
    // Already gone is fine.
    if (error instanceof GoogleOauthError && error.statusCode === 502) return;
    throw error;
  }
}

async function findOrCreateDriveFolder(
  accessToken: string,
  name: string,
): Promise<string> {
  const query = encodeURIComponent(
    `mimeType='application/vnd.google-apps.folder' and name='${name.replace(/'/g, "\\'")}' and trashed=false`,
  );
  const listed = (await googleFetchJson(
    accessToken,
    `https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name)&pageSize=1`,
  )) as { files?: Array<{ id: string }> } | null;

  const existing = listed?.files?.[0]?.id;
  if (existing) return existing;

  const created = (await googleFetchJson(
    accessToken,
    "https://www.googleapis.com/drive/v3/files?fields=id",
    {
      method: "POST",
      body: JSON.stringify({
        name,
        mimeType: "application/vnd.google-apps.folder",
      }),
    },
  )) as { id?: string } | null;

  if (!created?.id) {
    throw new GoogleOauthError("Unable to create Drive folder.", 502);
  }
  return created.id;
}

export async function uploadDriveFile(input: {
  accessToken: string;
  folderName: string;
  filename: string;
  mimeType: string;
  bytes: Buffer;
}) {
  const folderId = await findOrCreateDriveFolder(
    input.accessToken,
    input.folderName,
  );

  const metadata = {
    name: input.filename,
    parents: [folderId],
  };
  const boundary = `workcraft_${Date.now()}`;
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${input.mimeType}\r\n\r\n`,
    ),
    input.bytes,
    Buffer.from(`\r\n--${boundary}--`),
  ]);

  let response: Response;
  try {
    response = await fetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink,webContentLink",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
          "Content-Type": `multipart/related; boundary=${boundary}`,
        },
        body,
      },
    );
  } catch (error) {
    console.error("Drive upload failed.", error);
    throw new GoogleOauthError("Unable to reach Google Drive.", 503);
  }

  const text = await response.text();
  if (response.status === 401) {
    throw new GoogleOauthError("Google access token expired.", 401);
  }
  if (!response.ok) {
    console.error("Drive upload rejected.", response.status, text.slice(0, 500));
    throw new GoogleOauthError("Unable to upload to Google Drive.", 502);
  }

  const payload = JSON.parse(text) as {
    id?: string;
    webViewLink?: string;
    webContentLink?: string;
  };

  return {
    fileId: payload.id ?? null,
    url: payload.webViewLink ?? payload.webContentLink ?? null,
  };
}
