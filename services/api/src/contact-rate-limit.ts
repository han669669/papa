import { ConditionalCheckFailedException, DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import type { ContactRateLimiter } from "./contact.js";

const WINDOW_SECONDS = 15 * 60;

export function createContactRateLimiter(region: string, tableName: string): ContactRateLimiter {
  // An automatic retry after a lost response could count the same message twice.
  const client = new DynamoDBClient({ region, maxAttempts: 1 });
  return async (ipHash) => {
    const bucket = Math.floor(Date.now() / (WINDOW_SECONDS * 1000));
    // The key changes at the boundary. Delayed TTL deletion cannot extend a window.
    const expiresAt = (bucket + 2) * WINDOW_SECONDS;
    try {
      await client.send(new UpdateItemCommand({
        TableName: tableName,
        Key: { pk: { S: `contact#${ipHash}#${bucket}` } },
        UpdateExpression: "SET expiresAt = :ttl ADD #attempts :one",
        ConditionExpression: "attribute_not_exists(#attempts) OR #attempts < :limit",
        ExpressionAttributeNames: { "#attempts": "attempts" },
        ExpressionAttributeValues: {
          ":one": { N: "1" },
          ":limit": { N: "5" },
          ":ttl": { N: String(expiresAt) },
        },
      }), { abortSignal: AbortSignal.timeout(2000) });
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  };
}
