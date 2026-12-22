import {
    Authentication,
    generatePasskeyAuthentication,
    platform,
    verifyPasskeyAuthentication,
} from '@keeper-security/keeperapi'
import type { Auth } from '@keeper-security/keeperapi'
import { KeeperSdkError, ResultCodes } from '../utils'
import type { WebAuthnAssertionProvider } from './types'

function passkeyLoginError(message: string): KeeperSdkError {
    return new KeeperSdkError(message, ResultCodes.PASSKEY_LOGIN_FAILED)
}

/** Authenticates with a platform passkey, then completes the normal login flow with the verified login token. */
export async function loginWithPasskey(
    auth: Auth,
    username: string,
    getAssertion: WebAuthnAssertionProvider
): Promise<void> {
    await auth._endpoint.registerDevice()
    const deviceToken = auth.options.deviceConfig.deviceToken
    if (!deviceToken) {
        throw passkeyLoginError('Device token was not created')
    }

    const passkeyResponse = await auth.executeRest(
        generatePasskeyAuthentication({
            authenticatorAttachment: Authentication.AuthenticatorAttachment.PLATFORM,
            passkeyPurpose: Authentication.PasskeyPurpose.PK_LOGIN,
            clientVersion: auth.clientVersion,
            encryptedDeviceToken: deviceToken,
            username,
        })
    )
    if (!passkeyResponse.pkRequestOptions || !passkeyResponse.challengeToken) {
        throw passkeyLoginError('Passkey authentication challenge is incomplete')
    }

    const assertion = await getAssertion(passkeyResponse.pkRequestOptions)
    if (!assertion) {
        throw passkeyLoginError('Passkey assertion is empty')
    }

    const validationResponse = await auth.executeRest(
        verifyPasskeyAuthentication({
            challengeToken: passkeyResponse.challengeToken,
            assertionResponse: platform.stringToBytes(assertion),
            passkeyPurpose: Authentication.PasskeyPurpose.PK_LOGIN,
            encryptedLoginToken: passkeyResponse.encryptedLoginToken,
        })
    )
    if (!validationResponse.isValid || !validationResponse.encryptedLoginToken) {
        throw passkeyLoginError('Passkey authentication failed')
    }

    await auth.loginV3({
        username,
        loginToken: validationResponse.encryptedLoginToken,
        loginType: Authentication.LoginType.NORMAL,
        loginMethod: Authentication.LoginMethod.EXISTING_ACCOUNT,
    })
}
