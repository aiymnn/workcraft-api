import bcrypt from "bcrypt";

const SALT_ROUNDS = 12;

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

let dummyHash: Promise<string> | null = null;

/**
 * Spend the same bcrypt time as a real check when the email is unknown, so
 * response time doesn't reveal which emails have accounts.
 */
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= bcrypt.hash("workcraft-timing-equaliser", SALT_ROUNDS);
  await bcrypt.compare(password, await dummyHash);
}

export async function verifyPassword(
  password: string,
  passwordHash: string,
): Promise<boolean> {
  return bcrypt.compare(password, passwordHash);
}
