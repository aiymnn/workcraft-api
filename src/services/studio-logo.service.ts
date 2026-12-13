import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../db/database.js";
import { studios } from "../db/schema/studios.js";
import {
  SettingsServiceError,
  getStudioSettings,
} from "./settings.service.js";
import { recordAudit } from "../audit/audit.service.js";

const logosDir = path.join(process.cwd(), "uploads", "logos");

export const MAX_LOGO_BYTES = 2 * 1024 * 1024;

/** Names this service writes: `<studioId>-<timestamp>.<ext>`. */
const LOGO_FILENAME_PATTERN = /^\d+-\d+\.(png|jpg|webp|gif)$/;

type LogoImageType = { mimetype: string; extension: string };

function ensureLogosDir() {
  fs.mkdirSync(logosDir, { recursive: true });
}

/**
 * Detect the image type from the file's first bytes. The browser's
 * Content-Type and the original filename are not trusted: either can claim
 * "image/png" for an HTML or SVG file that would then run script when opened
 * from /uploads. SVG is not accepted for the same reason.
 */
export function sniffLogoImageType(buffer: Buffer): LogoImageType | null {
  if (
    buffer.length >= 8 &&
    buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { mimetype: "image/png", extension: ".png" };
  }
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return { mimetype: "image/jpeg", extension: ".jpg" };
  }
  if (
    buffer.length >= 6 &&
    (buffer.subarray(0, 6).toString("latin1") === "GIF87a" ||
      buffer.subarray(0, 6).toString("latin1") === "GIF89a")
  ) {
    return { mimetype: "image/gif", extension: ".gif" };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("latin1") === "RIFF" &&
    buffer.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return { mimetype: "image/webp", extension: ".webp" };
  }
  return null;
}

/**
 * Absolute path of a stored logo, or null when the URL is not one this
 * service wrote. Only a bare filename inside uploads/logos is accepted, so a
 * stored value can never point the cleanup at another file.
 */
function storedLogoPath(logoUrl: string | null | undefined) {
  if (!logoUrl?.startsWith("/uploads/logos/")) return null;
  const filename = logoUrl.slice("/uploads/logos/".length);
  if (!LOGO_FILENAME_PATTERN.test(filename)) return null;
  return path.join(logosDir, filename);
}

function removeFileQuietly(absolute: string | null) {
  if (!absolute) return;
  try {
    fs.unlinkSync(absolute);
  } catch {
    // Already gone or locked — a stray file is harmless.
  }
}

async function currentLogoUrl(studioId: number) {
  const existing = await db
    .select({ logoUrl: studios.logoUrl })
    .from(studios)
    .where(eq(studios.id, studioId))
    .limit(1);
  if (!existing[0]) {
    throw new SettingsServiceError("Studio not found.", 404);
  }
  return existing[0].logoUrl;
}

export async function uploadStudioLogo(
  studioId: number,
  file: Express.Multer.File,
) {
  if (!file?.buffer?.length) {
    throw new SettingsServiceError("Logo file is required.", 400);
  }
  if (file.size > MAX_LOGO_BYTES) {
    throw new SettingsServiceError("Logo must be 2MB or smaller.", 400);
  }
  const imageType = sniffLogoImageType(file.buffer);
  if (!imageType) {
    throw new SettingsServiceError(
      "Logo must be a PNG, JPEG, WebP or GIF image.",
      400,
    );
  }

  const previous = await currentLogoUrl(studioId);

  ensureLogosDir();
  const filename = `${studioId}-${Date.now()}${imageType.extension}`;
  const absolute = path.join(logosDir, filename);
  fs.writeFileSync(absolute, file.buffer);

  const logoUrl = `/uploads/logos/${filename}`;

  try {
    await db.transaction(async (tx) => {
      await tx.update(studios).set({ logoUrl }).where(eq(studios.id, studioId));
      await recordAudit(tx, {
        studioId,
        action: "studio.logo_uploaded",
        module: "settings",
        entityType: "studio",
        entityId: studioId,
        summary: previous
          ? "Replaced the studio logo"
          : "Uploaded a studio logo",
        changes: { logoUrl: { from: previous ?? null, to: logoUrl } },
        metadata: { mimetype: imageType.mimetype, size: file.size },
      });
    });
  } catch (error) {
    // Keep the old logo working; drop the file nobody points at.
    removeFileQuietly(absolute);
    throw error;
  }

  // Remove the old file only once the studio points at the new one.
  if (previous !== logoUrl) removeFileQuietly(storedLogoPath(previous));
  return getStudioSettings(studioId);
}

export async function clearStudioLogo(studioId: number) {
  const previous = await currentLogoUrl(studioId);
  await db.transaction(async (tx) => {
    await tx
      .update(studios)
      .set({ logoUrl: null })
      .where(eq(studios.id, studioId));
    if (previous) {
      await recordAudit(tx, {
        studioId,
        action: "studio.logo_removed",
        module: "settings",
        entityType: "studio",
        entityId: studioId,
        summary: "Removed the studio logo",
        changes: { logoUrl: { from: previous, to: null } },
      });
    }
  });
  removeFileQuietly(storedLogoPath(previous));
  return getStudioSettings(studioId);
}
