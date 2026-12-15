// The dev Express cluster accepts IAM owner connections only from inside AWS.
import { connectAsOwner } from "./db/owner.js";
import { checkPool, scanPage, type ScanRequest, type Transaction } from "./orphan-scan.js";

export async function handler(event: ScanRequest) {
  const exists = checkPool(process.env.COGNITO_USER_POOL_ID ?? "");
  const db = await connectAsOwner();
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
    return await scanPage(event, transaction, exists);
  } catch {
    throw new Error("Workspace scan failed.");
  } finally {
    await db.end();
  }
}
