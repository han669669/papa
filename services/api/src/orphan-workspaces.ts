// The dev Express cluster accepts IAM owner connections only from inside AWS.
import { connectAsOwner } from "./db/owner.js";
import { checkPool, scanPage, type ScanRequest, type Transaction } from "./orphan-scan.js";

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
  // Operator alarms need the failing service, never a raw SDK message or query.
  let failure = "Workspace scan failed during the database transaction.";
  try {
    return await scanPage(event, transaction, async (sub) => {
      try {
        return await exists(sub);
      } catch (error) {
        failure = "Workspace scan could not check Cognito membership.";
        throw error;
      }
    });
  } catch {
    throw new Error(failure);
  } finally {
    await db.end();
  }
}
