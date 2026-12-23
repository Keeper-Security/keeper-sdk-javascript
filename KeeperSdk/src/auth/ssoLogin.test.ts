import { Authentication, normal64Bytes, platform, SsoCloud } from '@keeper-security/keeperapi'
import type { AuthUI3, TransmissionKey } from '@keeper-security/keeperapi'
import { FakeAuth } from '../__tests__/helpers/fakeAuth'
import { withSdkSsoLogin } from './ssoLogin'
import type { SdkAuthUI } from './types'

const LOGIN_URL = 'https://keepersecurity.com/api/rest/sso/saml/login/1234'
const MESSAGE_SESSION_UID = new Uint8Array([1, 2, 3, 4])

function setup(ssoResponse: unknown = 'sso-token') {
    const transmissionKey: TransmissionKey = {
        key: platform.getRandomBytes(32),
        ecKeyId: 10,
        ecEncryptedKey: new Uint8Array([9, 9, 9]),
        mlKemKeyId: 136,
    }
    const decryptOnsiteSsoPassword = jest.fn((password: string) => `decrypted:${password}`)
    const auth = Object.assign(new FakeAuth(), {
        clientVersion: 'c17.0.0',
        options: { locale: 'en_US', deviceConfig: {} },
        getMessageSessionUid: () => MESSAGE_SESSION_UID,
        _endpoint: { getTransmissionKey: async () => transmissionKey, decryptOnsiteSsoPassword },
    })
    const ssoLogin = jest.fn(async (_url: string): Promise<unknown> => ssoResponse)
    const ui: SdkAuthUI = {
        waitForDeviceApproval: async () => true,
        waitForTwoFactorCode: async () => true,
        ssoLogin,
    }
    return { auth, ui, ssoLogin, transmissionKey, decryptOnsiteSsoPassword }
}

async function decodeCloudSsoRequest(url: string, key: Uint8Array): Promise<SsoCloud.SsoCloudRequest> {
    const payload = url.slice(url.indexOf('?payload=') + '?payload='.length)
    const apiRequest = Authentication.ApiRequest.decode(normal64Bytes(payload))
    const decrypted = await platform.aesGcmDecrypt(apiRequest.encryptedPayload, key)
    const requestPayload = Authentication.ApiRequestPayload.decode(decrypted)
    return SsoCloud.SsoCloudRequest.decode(requestPayload.payload)
}

describe('withSdkSsoLogin', () => {
    it('replaces the Cloud SSO payload with a detached request when detachedSsoLogin is set', async () => {
        const { auth, ui, ssoLogin, transmissionKey } = setup()
        ui.detachedSsoLogin = true
        const wrapped = withSdkSsoLogin(ui, () => auth.asAuth())

        await expect(wrapped.ssoLogin!(`${LOGIN_URL}?payload=embedded`)).resolves.toBe('sso-token')

        const url: string = ssoLogin.mock.calls[0][0]
        expect(url.startsWith(`${LOGIN_URL}?payload=`)).toBe(true)
        expect(url).not.toContain('embedded')
        const request = await decodeCloudSsoRequest(url, transmissionKey.key)
        expect(request).toMatchObject({
            clientVersion: 'c17.0.0',
            dest: 'commander',
            detached: true,
            forceLogin: false,
        })
        expect(request.embedded).toBe(false)
        expect(Array.from(request.messageSessionUid)).toEqual(Array.from(MESSAGE_SESSION_UID))
    })

    it('passes the Cloud SSO URL through unchanged when detachedSsoLogin is not set', async () => {
        const { auth, ui, ssoLogin } = setup()
        const wrapped = withSdkSsoLogin(ui, () => auth.asAuth())

        await wrapped.ssoLogin!(`${LOGIN_URL}?payload=embedded`)

        expect(ssoLogin).toHaveBeenCalledWith(`${LOGIN_URL}?payload=embedded`)
    })

    it('decrypts the On-Premises SSO password', async () => {
        const { auth, ui, ssoLogin, decryptOnsiteSsoPassword } = setup({ email: 'user@example.com', password: 'enc' })
        ui.detachedSsoLogin = true
        const wrapped = withSdkSsoLogin(ui, () => auth.asAuth())
        const onsiteUrl = `${LOGIN_URL}?embedded&key=public-key`

        await expect(wrapped.ssoLogin!(onsiteUrl)).resolves.toEqual({
            email: 'user@example.com',
            password: 'decrypted:enc',
        })
        expect(ssoLogin).toHaveBeenCalledWith(onsiteUrl)
        expect(decryptOnsiteSsoPassword).toHaveBeenCalledWith('enc')
    })

    it('returns an On-Premises SSO response without a password unchanged', async () => {
        const { auth, ui, decryptOnsiteSsoPassword } = setup({ email: 'user@example.com' })
        const wrapped = withSdkSsoLogin(ui, () => auth.asAuth())

        await expect(wrapped.ssoLogin!(`${LOGIN_URL}?embedded&key=public-key`)).resolves.toEqual({
            email: 'user@example.com',
        })
        expect(decryptOnsiteSsoPassword).not.toHaveBeenCalled()
    })

    it('returns the UI unchanged when it does not handle SSO', () => {
        const ui: AuthUI3 = { waitForDeviceApproval: async () => true, waitForTwoFactorCode: async () => true }
        expect(withSdkSsoLogin(ui, () => new FakeAuth().asAuth())).toBe(ui)
    })

    it('keeps the other UI members, including class methods bound to the original instance', async () => {
        class ClassUI implements SdkAuthUI {
            private readonly password = 'secret'
            async waitForDeviceApproval(): Promise<boolean> {
                return true
            }
            async waitForTwoFactorCode(): Promise<boolean> {
                return true
            }
            async getPassword(): Promise<string> {
                return this.password
            }
            async ssoLogin(): Promise<unknown> {
                return 'sso-token'
            }
        }
        const wrapped = withSdkSsoLogin(new ClassUI(), () => new FakeAuth().asAuth())

        await expect(wrapped.getPassword!(false)).resolves.toBe('secret')
    })
})
