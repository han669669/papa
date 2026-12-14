import {
  AdminResetUserPasswordCommand,
  AdminSetUserMFAPreferenceCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { createCognitoDirectory, type MfaRecovery } from "./mfa.js";

export function createCognitoMfaRecovery(opts: { region: string; userPoolId: string }): MfaRecovery {
  const client = new CognitoIdentityProviderClient({ region: opts.region });
  const directory = createCognitoDirectory(opts, client);
  return {
    ...directory,
    async switchOff(userSub) {
      await client.send(
        new AdminSetUserMFAPreferenceCommand({
          UserPoolId: opts.userPoolId,
          Username: userSub,
          SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false },
        }),
      );
    },
    async lockOutStrangers(userSub) {
      // The password first: a sign-in made with the old one after the sign-out would stay.
      let asked = true;
      try {
        await client.send(new AdminResetUserPasswordCommand({ UserPoolId: opts.userPoolId, Username: userSub }));
      } catch (err) {
        // Only the fault that no retry repairs: the sign-in service has no confirmed address to send a code to.
        // Any other fault is thrown, so the link stays good and nothing is half done.
        if (!(err instanceof Error) || err.name !== "InvalidParameterException") throw err;
        console.error("mfa_password_reset_refused", err.name);
        asked = false;
      }
      await directory.signOutEverywhere(userSub);
      return asked;
    },
  };
}
