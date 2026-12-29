// The facts about production that an approval covers. Every operation compares them again just before it starts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { sha256 } from "./guards.mjs";

const digest = (value) => sha256(JSON.stringify(value));

/** The stack without its template. CloudFormation gives a new time for each update, also for one that somebody else made. */
export const stackHead = (stack) => ({
  status: stack.StackStatus, updated: stack.LastUpdatedTime ?? stack.CreationTime ?? null, protected: stack.EnableTerminationProtection ?? null,
  parameters: digest((stack.Parameters ?? []).map(({ ParameterKey, ParameterValue, ResolvedValue }) => [ParameterKey, ParameterValue ?? null, ResolvedValue ?? null]).sort()), role: digest(stack.RoleARN ?? null),
});

/** Settings that decide if data is safe, reachable and possible to bring back. The time of the last backup moves by itself, so it is not here. */
export const databaseFacts = (cluster) => ({
  status: cluster.Status, engine: cluster.EngineVersion ?? null, backupDays: cluster.BackupRetentionPeriod ?? null, backupWindow: cluster.PreferredBackupWindow ?? null, careWindow: cluster.PreferredMaintenanceWindow ?? null,
  deletionProtection: cluster.DeletionProtection ?? null, encrypted: cluster.StorageEncrypted ?? null, key: digest(cluster.KmsKeyId ?? null), capacity: cluster.ServerlessV2ScalingConfiguration ?? null,
  parameters: digest(cluster.DBClusterParameterGroup ?? null), network: digest([cluster.DBSubnetGroup ?? null, (cluster.VpcSecurityGroups ?? []).map(({ VpcSecurityGroupId }) => VpcSecurityGroupId).sort()]),
  signIn: cluster.IAMDatabaseAuthenticationEnabled ?? null, dataApi: cluster.HttpEndpointEnabled ?? null, pending: digest(cluster.PendingModifiedValues ?? null),
  members: (cluster.DBClusterMembers ?? []).map(({ DBInstanceIdentifier, IsClusterWriter }) => digest([DBInstanceIdentifier, IsClusterWriter])).sort(),
});

/** Why the database is not safe enough for a release that can change it. */
export function databaseFaults(cluster, policy, now) {
  const restorable = Date.parse(cluster.LatestRestorableTime ?? "");
  return [
    [cluster.Status === "available" && cluster.BackupRetentionPeriod >= policy.database.backupDays, `The database is not available or has no backups for ${policy.database.backupDays} days.`],
    [now - restorable <= policy.database.restorableHours * 3_600_000, `The database cannot be restored to a time in the last ${policy.database.restorableHours} hours.`],
    [cluster.DeletionProtection === true, "The database has no protection against deletion."],
    [cluster.StorageEncrypted === true, "The database is not encrypted."],
    [cluster.DBClusterMembers?.some(({ IsClusterWriter }) => IsClusterWriter), "The database has no writer."],
  ].filter(([good]) => !good).map(([, reason]) => reason);
}

/** From the list that the website tool makes before it changes anything: every live file with its headers, and every file that it wants. */
export function websiteFacts(folder) {
  const { sites } = JSON.parse(readFileSync(path.join(folder, "manifest.json"), "utf8"));
  const files = (all) => Object.entries(all).map(([key, { sha256: content, size, headers }]) => [key, content, size, Object.entries(headers ?? {}).sort()]).sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(Object.entries(sites).flatMap(([site, { before, wanted }]) => [
    [`${site} live files`, { count: Object.keys(before).length, sha256: digest(files(before)) }],
    ...(wanted ? [[`${site} files to publish`, { count: Object.keys(wanted).length, sha256: digest(files(wanted)) }]] : []),
  ]));
}

const NAMES = {
  stack: "the stack", code: "the code of the stack", database: "the database settings", alarms: "the alarms", locks: "the release locks of the websites", records: "the release records",
  ci: "CI", deploy: "the deployment on a11-dev", liveTest: "the live test",
};
/** The names of the parts that are not the same. A part that only one side has is not the same. */
export const differences = (approved, now) =>
  [...new Set([...Object.keys(approved), ...Object.keys(now)])].filter((part) => JSON.stringify(approved[part]) !== JSON.stringify(now[part])).map((part) => NAMES[part] ?? part);
export const only = (parts, facts) => Object.fromEntries(parts.map((part) => [part, facts[part]]));
