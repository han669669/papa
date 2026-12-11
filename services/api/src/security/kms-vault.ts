import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from "@aws-sdk/client-kms";
import type { ProviderName } from "@papa/domain";

export interface EncryptedEnvelope {
  encryptedKeyB64: string;
  encryptedDataKeyB64: string;
  ivB64: string;
  authTagB64: string;
  keyHint: string;
}

/**
 * What a secret belongs to: a provider key, or one client review link (kept so it can be copied again).
 * A review link's subject names its own id, so its envelope opens for that link only.
 */
export type VaultSubject = ProviderName | `share_link:${string}`;

export interface KmsEnvelopeVault {
  encrypt(orgId: string, provider: VaultSubject, rawKey: string): Promise<EncryptedEnvelope>;
  decrypt(orgId: string, provider: VaultSubject, envelope: EncryptedEnvelope): Promise<string>;
}

export function maskKeyHint(rawKey: string): string {
  const trimmed = rawKey.trim();
  const tail = trimmed.length >= 4 ? trimmed.slice(-4) : "****";
  return `••••${tail}`;
}

function buildAad(orgId: string, provider: VaultSubject): Buffer {
  return Buffer.from(`papa-byok:${orgId}:${provider}`, "utf8");
}

function encryptWithDataKey(
  orgId: string,
  provider: VaultSubject,
  rawKey: string,
  plaintextKey: Uint8Array,
  encryptedDataKey: Uint8Array,
): EncryptedEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", plaintextKey, iv);
  cipher.setAAD(buildAad(orgId, provider));
  const encrypted = Buffer.concat([cipher.update(rawKey, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    encryptedKeyB64: encrypted.toString("base64"),
    encryptedDataKeyB64: Buffer.from(encryptedDataKey).toString("base64"),
    ivB64: iv.toString("base64"),
    authTagB64: authTag.toString("base64"),
    // A review link needs no hint, and a hint would keep part of the token in plain text.
    keyHint: provider.startsWith("share_link:") ? "" : maskKeyHint(rawKey),
  };
}

function decryptWithDataKey(
  orgId: string,
  provider: VaultSubject,
  envelope: EncryptedEnvelope,
  plaintextKey: Uint8Array,
): string {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    plaintextKey,
    Buffer.from(envelope.ivB64, "base64"),
  );
  decipher.setAAD(buildAad(orgId, provider));
  decipher.setAuthTag(Buffer.from(envelope.authTagB64, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.encryptedKeyB64, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function createAwsKmsVault(params: { keyArn: string; region: string }): KmsEnvelopeVault {
  const kms = new KMSClient({ region: params.region });

  return {
    async encrypt(orgId, provider, rawKey) {
      const ctx = { org_id: orgId, provider, service: "papa-byok" };
      const res = await kms.send(
        new GenerateDataKeyCommand({
          KeyId: params.keyArn,
          KeySpec: "AES_256",
          EncryptionContext: ctx,
        }),
      );
      if (!res.Plaintext || !res.CiphertextBlob) {
        throw new Error("AWS KMS did not return a data key.");
      }
      const plaintext = Buffer.from(res.Plaintext);
      try {
        return encryptWithDataKey(orgId, provider, rawKey, plaintext, res.CiphertextBlob);
      } finally {
        plaintext.fill(0);
      }
    },

    async decrypt(orgId, provider, envelope) {
      const ctx = { org_id: orgId, provider, service: "papa-byok" };
      const res = await kms.send(
        new DecryptCommand({
          KeyId: params.keyArn,
          CiphertextBlob: Buffer.from(envelope.encryptedDataKeyB64, "base64"),
          EncryptionContext: ctx,
        }),
      );
      if (!res.Plaintext) {
        throw new Error("AWS KMS did not decrypt the data key.");
      }
      const plaintext = Buffer.from(res.Plaintext);
      try {
        return decryptWithDataKey(orgId, provider, envelope, plaintext);
      } finally {
        plaintext.fill(0);
      }
    },
  };
}

/**
 * Deterministic in-process AES-256-GCM envelope vault for tests only.
 * Enforces identical org_id + provider AAD binding so cross-tenant decryption fails.
 */
export function createTestEnvelopeVault(): KmsEnvelopeVault {
  const masterKey = randomBytes(32);

  return {
    async encrypt(orgId, provider, rawKey) {
      const dataKey = randomBytes(32);
      const wrapIv = randomBytes(12);
      const wrapCipher = createCipheriv("aes-256-gcm", masterKey, wrapIv);
      wrapCipher.setAAD(buildAad(orgId, provider));
      const wrapped = Buffer.concat([
        wrapIv,
        wrapCipher.update(dataKey),
        wrapCipher.final(),
        wrapCipher.getAuthTag(),
      ]);
      try {
        return encryptWithDataKey(orgId, provider, rawKey, dataKey, wrapped);
      } finally {
        dataKey.fill(0);
      }
    },

    async decrypt(orgId, provider, envelope) {
      const wrapped = Buffer.from(envelope.encryptedDataKeyB64, "base64");
      const wrapIv = wrapped.subarray(0, 12);
      const wrapTag = wrapped.subarray(wrapped.length - 16);
      const wrapCiphertext = wrapped.subarray(12, wrapped.length - 16);
      const wrapDecipher = createDecipheriv("aes-256-gcm", masterKey, wrapIv);
      wrapDecipher.setAAD(buildAad(orgId, provider));
      wrapDecipher.setAuthTag(wrapTag);
      const dataKey = Buffer.concat([wrapDecipher.update(wrapCiphertext), wrapDecipher.final()]);
      try {
        return decryptWithDataKey(orgId, provider, envelope, dataKey);
      } finally {
        dataKey.fill(0);
      }
    },
  };
}
