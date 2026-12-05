/**
 * Studio API tests sign in as the seeded studio Owner (`db:seed:studio`).
 * The System Admin is platform-only and has no studio, so studio routes
 * return 403 for it. Defaults match the studio seed.
 */
export function studioOwnerCredentials() {
  return {
    email: (process.env.STUDIO_OWNER_EMAIL || "adam@workcraft.local")
      .trim()
      .toLowerCase(),
    password: process.env.STUDIO_OWNER_PASSWORD || "password",
  };
}
