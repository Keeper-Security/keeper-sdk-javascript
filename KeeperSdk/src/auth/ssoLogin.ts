import { prepareApiRequest, SsoCloud, webSafe64FromBytes } from '@keeper-security/keeperapi'
import type { Auth, AuthUI3 } from '@keeper-security/keeperapi'
import { isNonEmptyString, isObject } from '../utils'
import type { SdkAuthUI } from './types'

/** keeperapi appends the Cloud SSO request as `?payload=`; On-Premises SSO URLs use `?embedded&key=`. */
const CLOUD_SSO_PAYLOAD_PARAM = '?payload='

/** Same request as keeperapi's `prepareSsoPayload`, but detached (Commander-style) so the user can copy the token. */
async function createDetachedCloudSsoPayload(auth: Auth): Promise<string> {
    const { options } = auth
    const payload = SsoCloud.SsoCloudRequest.encode({
        clientVersion: auth.clientVersion,
        dest: 'commander',
        forceLogin: false,
        detached: true,
        messageSessionUid: auth.getMessageSessionUid(),
    }).finish()
    const request = await prepareApiRequest({
        payload,
        // The endpoint's cached key, which keeperapi later uses to decrypt the returned SSO token.
        transmissionKey: await auth._endpoint.getTransmissionKey(),
        locale: options.locale,
        useHpkeForTransmissionKey:
            options.useHpkeForTransmissionKey === true && options.deviceConfig.useHpkeTransmission !== false,
    })
    return webSafe64FromBytes(request)
}

/** On-Premises SSO returns the password encrypted with the key keeperapi sent in the login URL. */
function decryptOnsiteSsoResponse(auth: Auth, response: unknown): unknown {
    if (!isObject(response) || !isNonEmptyString(response.password)) return response
    return { ...response, password: auth._endpoint.decryptOnsiteSsoPassword(response.password) }
}

/**
 * Wraps `ui.ssoLogin` so keeperapi receives what its SSO flow expects: a detached Cloud SSO login URL
 * (when `ui.detachedSsoLogin` is set) and a decrypted On-Premises SSO password.
 */
export function withSdkSsoLogin(ui: SdkAuthUI, getAuth: () => Auth): AuthUI3 {
    if (!ui.ssoLogin) return ui
    const ssoLogin = ui.ssoLogin.bind(ui)
    const detached = ui.detachedSsoLogin === true

    // Inherit every other AuthUI3 member from `ui` (including class methods) and override only `ssoLogin`.
    const wrapped: SdkAuthUI = Object.create(ui)
    wrapped.ssoLogin = async (url: string): Promise<unknown> => {
        const payloadIndex = url.lastIndexOf(CLOUD_SSO_PAYLOAD_PARAM)
        if (payloadIndex >= 0) {
            if (!detached) return ssoLogin(url)
            const loginUrl = url.slice(0, payloadIndex + CLOUD_SSO_PAYLOAD_PARAM.length)
            return ssoLogin(loginUrl + (await createDetachedCloudSsoPayload(getAuth())))
        }
        return decryptOnsiteSsoResponse(getAuth(), await ssoLogin(url))
    }
    return wrapped
}
