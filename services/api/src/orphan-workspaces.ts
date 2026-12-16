// The dev Express cluster accepts IAM owner connections only from inside AWS.
import { connectAsOwner } from "./db/owner.js";
import { checkPool, scanPage, type ScanRequest, type Transaction } from "./orphan-scan.js";

class CognitoLookupError extends Error {}

export async function handler(event: ScanRequest) {
  const exists = checkPool(process.env.COGNITO_USER_POOL_ID ?? "");
  const db = await connectAsOwner().catch(() => {
    throw new Error("Workspace scan could not connect to the database.");
  });
  const transaction: Transaction = async (work) => {
    await db.query("BEGIN");
    try {
      const result = await work(async (sql, value) => (await db.query(sql, value === undefined ? [] : [value])).rows);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  };
  try {
    return await scanPage(event, transaction, async (sub) => {
      try {
        return await exists(sub);
      } catch {
        throw new CognitoLookupError("Workspace scan could not check Cognito membership.");
      }
    });
  } catch (error) {
    // A failed rollback takes precedence over the original lookup error.
    if (error instanceof CognitoLookupError) throw error;
    throw new Error("Workspace scan failed during the database transaction.");
  } finally {
    await db.end();
  }
}
