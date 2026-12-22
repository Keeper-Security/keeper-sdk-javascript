import { Authentication, platform } from '@keeper-security/keeperapi'
import { FakeAuth } from '../__tests__/helpers/fakeAuth'
import { ResultCodes } from '../utils'
import { loginWithPasskey } from './passkeyLogin'

const PATHS = {
    generate: 'authentication/passkey/generate_authentication',
    verify: 'authentication/passkey/verify_authentication',
} as const

const DEVICE_TOKEN = new Uint8Array([1, 1, 1])
const CHALLENGE_TOKEN = new Uint8Array([2, 2, 2])
const PASSKEY_LOGIN_TOKEN = new Uint8Array([3, 3, 3])
const VERIFIED_LOGIN_TOKEN = new Uint8Array([4, 4, 4])
const REQUEST_OPTIONS = '{"challenge":"abc"}'
const ASSERTION = '{"id":"credential"}'

function setup(hasDeviceToken = true) {
    const registerDevice = jest.fn(async () => undefined)
    const loginV3 = jest.fn(async () => undefined)
    const auth = Object.assign(new FakeAuth(), {
        clientVersion: 'c17.0.0',
        options: { deviceConfig: { deviceToken: hasDeviceToken ? DEVICE_TOKEN : undefined } },
        _endpoint: { registerDevice },
        loginV3,
    })
    auth.on(PATHS.generate, () => ({
        pkRequestOptions: REQUEST_OPTIONS,
        challengeToken: CHALLENGE_TOKEN,
        encryptedLoginToken: PASSKEY_LOGIN_TOKEN,
    }))
    auth.on(PATHS.verify, () => ({ isValid: true, encryptedLoginToken: VERIFIED_LOGIN_TOKEN }))
    const getAssertion = jest.fn(async (_requestOptions: string) => ASSERTION)
    return { auth, registerDevice, loginV3, getAssertion }
}

describe('loginWithPasskey', () => {
    it('verifies the passkey assertion and completes login with the verified login token', async () => {
        const { auth, registerDevice, loginV3, getAssertion } = setup()

        await loginWithPasskey(auth.asAuth(), 'user@example.com', getAssertion)

        expect(registerDevice).toHaveBeenCalledTimes(1)
        expect(auth.callsTo(PATHS.generate)[0].data).toEqual({
            authenticatorAttachment: Authentication.AuthenticatorAttachment.PLATFORM,
            passkeyPurpose: Authentication.PasskeyPurpose.PK_LOGIN,
            clientVersion: 'c17.0.0',
            encryptedDeviceToken: DEVICE_TOKEN,
            username: 'user@example.com',
        })
        expect(getAssertion).toHaveBeenCalledWith(REQUEST_OPTIONS)
        expect(auth.callsTo(PATHS.verify)[0].data).toEqual({
            challengeToken: CHALLENGE_TOKEN,
            assertionResponse: platform.stringToBytes(ASSERTION),
            passkeyPurpose: Authentication.PasskeyPurpose.PK_LOGIN,
            encryptedLoginToken: PASSKEY_LOGIN_TOKEN,
        })
        expect(loginV3).toHaveBeenCalledWith({
            username: 'user@example.com',
            loginToken: VERIFIED_LOGIN_TOKEN,
            loginType: Authentication.LoginType.NORMAL,
            loginMethod: Authentication.LoginMethod.EXISTING_ACCOUNT,
        })
    })

    it('fails before any request when the device token was not created', async () => {
        const { auth, loginV3, getAssertion } = setup(false)

        await expect(loginWithPasskey(auth.asAuth(), 'user@example.com', getAssertion)).rejects.toMatchObject({
            resultCode: ResultCodes.PASSKEY_LOGIN_FAILED,
        })
        expect(auth.calls).toHaveLength(0)
        expect(loginV3).not.toHaveBeenCalled()
    })

    it('fails when the passkey challenge is incomplete', async () => {
        const { auth, loginV3, getAssertion } = setup()
        auth.on(PATHS.generate, () => ({ pkRequestOptions: REQUEST_OPTIONS }))

        await expect(loginWithPasskey(auth.asAuth(), 'user@example.com', getAssertion)).rejects.toMatchObject({
            resultCode: ResultCodes.PASSKEY_LOGIN_FAILED,
        })
        expect(getAssertion).not.toHaveBeenCalled()
        expect(loginV3).not.toHaveBeenCalled()
    })

    it('fails when the assertion is empty', async () => {
        const { auth, loginV3 } = setup()

        await expect(loginWithPasskey(auth.asAuth(), 'user@example.com', async () => '')).rejects.toMatchObject({
            resultCode: ResultCodes.PASSKEY_LOGIN_FAILED,
        })
        expect(auth.callsTo(PATHS.verify)).toHaveLength(0)
        expect(loginV3).not.toHaveBeenCalled()
    })

    it('fails when the server rejects the assertion', async () => {
        const { auth, loginV3, getAssertion } = setup()
        auth.on(PATHS.verify, () => ({ isValid: false }))

        await expect(loginWithPasskey(auth.asAuth(), 'user@example.com', getAssertion)).rejects.toMatchObject({
            resultCode: ResultCodes.PASSKEY_LOGIN_FAILED,
        })
        expect(loginV3).not.toHaveBeenCalled()
    })
})
