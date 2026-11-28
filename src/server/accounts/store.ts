import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Account } from '../../shared/accounts.js';

const sessionHours = 7 * 24;
export const sessionMaxAge = sessionHours * 60 * 60 * 1000;
const accountColumns = 'id, name, email, role';
type Credential = Account & { password_hash: string };
type Session = { account: Account; token: string };

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

export class AccountStore {
  constructor(private readonly pool: pg.Pool) {}

  async create(name: string, email: string, hash: string, role: Account['role']) {
    const result = await this.pool.query<Account>(`
      INSERT INTO accounts(id, name, email, password_hash, role)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (email) DO NOTHING
      RETURNING ${accountColumns}`, [randomUUID(), name, email, hash, role]);
    return result.rows[0];
  }

  async credentials(email: string) {
    const result = await this.pool.query<Credential>(
      `SELECT ${accountColumns}, password_hash FROM accounts WHERE email=$1`, [email],
    );
    return result.rows[0];
  }

  async signIn(account: Credential): Promise<Session | undefined> {
    const token = randomBytes(32).toString('hex');
    await this.pool.query('DELETE FROM account_sessions WHERE expires_at <= now()');
    // Lock the credential row so a stale password check cannot recreate a revoked session.
    const result = await this.pool.query(`
      INSERT INTO account_sessions (token_hash, account_id, expires_at)
      SELECT $1, id, now() + make_interval(hours => $4)
      FROM accounts WHERE id=$2 AND password_hash=$3 FOR SHARE`,
    [tokenHash(token), account.id, account.password_hash, sessionHours]);
    if (result.rowCount !== 1) return undefined;
    return { token, account: { id: account.id, name: account.name, email: account.email, role: account.role } };
  }

  async session(token: string) {
    const result = await this.pool.query<Account>(`
      SELECT a.id, a.name, a.email, a.role
      FROM account_sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.token_hash=$1 AND s.expires_at>now()`, [tokenHash(token)]);
    return result.rows[0];
  }

  async signOut(token: string) {
    await this.pool.query('DELETE FROM account_sessions WHERE token_hash=$1', [tokenHash(token)]);
  }

  async changePassword(accountId: string, token: string, previousHash: string, nextHash: string) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const account = await client.query(
        'SELECT id FROM accounts WHERE id=$1 AND password_hash=$2 FOR UPDATE', [accountId, previousHash],
      );
      const session = account.rowCount && await client.query(`
        SELECT account_id FROM account_sessions
        WHERE token_hash=$1 AND account_id=$2 AND expires_at>now() FOR UPDATE`, [tokenHash(token), accountId]);
      if (!session || !session.rowCount) {
        await client.query('ROLLBACK');
        return undefined;
      }
      const replacement = randomBytes(32).toString('hex');
      await client.query('UPDATE accounts SET password_hash=$2 WHERE id=$1', [accountId, nextHash]);
      await client.query('DELETE FROM account_sessions WHERE account_id=$1', [accountId]);
      await client.query(`
        INSERT INTO account_sessions(token_hash, account_id, expires_at)
        VALUES ($1, $2, now() + make_interval(hours => $3))`, [tokenHash(replacement), accountId, sessionHours]);
      await client.query('COMMIT');
      return replacement;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
