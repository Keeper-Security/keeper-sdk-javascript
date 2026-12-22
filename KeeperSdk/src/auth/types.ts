import type { AuthUI3 } from '@keeper-security/keeperapi'

/** Returns a WebAuthn assertion (JSON) for Keeper's credential request options (JSON). */
export type WebAuthnAssertionProvider = (requestOptions: string) => Promise<string>

/** keeperapi's {@link AuthUI3} plus the SDK-handled security key and SSO options. */
export interface SdkAuthUI extends AuthUI3 {
    getWebAuthnAssertion?: WebAuthnAssertionProvider
    /** Cloud SSO shows a "Copy authentication token" button instead of redirecting back to a browser client. */
    detachedSsoLogin?: boolean
}
