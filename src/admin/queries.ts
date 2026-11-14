/**
 * Read-only operator listings shared by the local and production operator
 * CLIs. They never return token hashes, codes, push tokens or audit detail.
 */
export async function listInvitations(db: D1Database) {
  return (await db.prepare('SELECT id, email, created_at, expires_at, redeemed_at, revoked_at FROM invitations ORDER BY created_at DESC LIMIT 100').all()).results;
}

export async function listMembers(db: D1Database) {
  return (await db.prepare('SELECT id, email, role, status, created_via, created_at FROM members ORDER BY created_at LIMIT 500').all()).results;
}

export async function listBooksForOperator(db: D1Database) {
  return (await db.prepare('SELECT id, title, status, duration_sec, published_at FROM books ORDER BY created_at LIMIT 500').all()).results;
}
