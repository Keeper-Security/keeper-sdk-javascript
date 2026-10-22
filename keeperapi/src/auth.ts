import {
    ClientConfiguration,
    ClientConfigurationInternal,
    DeviceApprovalChannel,
    DeviceVerificationMethods,
    KeeperError,
    LoginError,
    TwoFactorChannelData,
    WebAuthnAssertionProvider,
} from './configuration'
import { KeeperEndpoint, KeeperEnvironment, ExecuteRestOptions } from './endpoint'
import { wrapClientKey } from './offline'
import { KeyWrapper, platform } from './platform'
import {
    generateEncryptionKey,
    generateUidBytes,
    getKeeperPushSocketUrl,
    normal64,
    normal64Bytes,
    resolvablePromise,
    webSafe64FromBytes,
    wrapPassword,
} from './utils'
import {
    accountSummaryMessage,
    changeMasterPasswordMessage,
    generatePasskeyAuthentication,
    getEnterprisePublicKeyMessage,
    logoutV3Message,
    NN,
    requestCreateUserMessage,
    requestDeviceAdminApprovalMessage,
    requestDeviceVerificationMessage,
    RestActionMessage,
    RestInMessage,
    RestMessage,
    RestOutMessage,
    ssoServiceProviderRequestMessage,
    startLoginMessage,
    startLoginMessageFromSessionToken,
    switchAccountFromAuthenticated,
    twoFactorSend2FAPushMessage,
    twoFactorValidateMessage,
    twoFASendDuoMessage,
    validateAuthHashMessage,
    validateDeviceVerificationCodeMessage,
    verifyPasskeyAuthentication,
} from './restMessages'
import { AccountSummary, Authentication } from './proto'
import { RestCommand } from './commands'
import { CloseReason, createAsyncSocket, SocketListener } from './socket'
import { logger, isLevelEnabled, formatProto } from './log'
import ITwoFactorSendPushRequest = Authentication.ITwoFactorSendPushRequest
import TwoFactorExpiration = Authentication.TwoFactorExpiration
import TwoFactorPushType = Authentication.TwoFactorPushType
import TwoFactorChannelType = Authentication.TwoFactorChannelType
import ISsoServiceProviderRequest = Authentication.ISsoServiceProviderRequest
import LoginType = Authentication.LoginType
import LoginMethod = Authentication.LoginMethod
import IAccountSummaryElements = AccountSummary.IAccountSummaryElements
import ITwoFactorChannelInfo = Authentication.ITwoFactorChannelInfo

function unifyLoginError(e: any): LoginError {
    if (e instanceof Error) {
        try {
            return JSON.parse(e.message)
        } catch (jsonError) {
            return {
                error: 'unknown',
                message: e.message,
            }
        }
    } else {
        return {
            error: e.result_code,
            message: e.result_code,
        }
    }
}

export type LoginPayload = {
    username: string
    password?: string | KeyWrapper
    loginToken?: Uint8Array
    loginType: Authentication.LoginType | null
    loginMethod?: Authentication.LoginMethod
    v2TwoFactorToken?: string
    resumeSessionOnly?: boolean
    givenSessionToken?: string
    ecOnly?: boolean
    primaryAccountSessionTokenForLinking?: Uint8Array | null
    disableLinkingForAccountWithYubikey2fa?: boolean
}

export enum UserType {
    normal = 'normal',
    onsiteSso = 'onsite_sso',
    cloudSso = 'cloud_sso',
}

export type SessionParams = {
    accountUid: Uint8Array
    username: string
    sessionToken: string
    sessionTokenType: Authentication.SessionTokenType
    dataKey: Uint8Array
    privateKey: Uint8Array
    eccPrivateKey?: Uint8Array
    eccPublicKey?: Uint8Array
    enterprisePublicKey?: Uint8Array
    enterpriseEccPublicKey?: Uint8Array
    clientKey: Uint8Array
    userType: UserType
    ssoLogoutUrl: string
    ssoSessionId: string
    messageSessionUid: Uint8Array
}

export type EncryptionKeys = {
    dataKey: Uint8Array
    privateKey?: Uint8Array
    eccPrivateKey: Uint8Array
}

export const enum LoginV3ResultEnum {
    NOT_LOGGED_IN = 'notLoggedin',
    LINKING_BLOCKED_BY_CROSS_REGION = 'linkingBlockedByCrossRegion',
    LINKING_BLOCKED_BY_YUBIKEY_2FA = 'linkingBlockedByYubikey2fa',
}

export class InvalidKdfParametersError extends Error {
    readonly code = 'invalid_kdf_parameters'

    constructor(
        message = 'Server-supplied KDF parameters must use a 16-byte salt and an integer iteration count of at least 100000'
    ) {
        super(message)
        this.name = 'InvalidKdfParametersError'
    }
}

const MIN_LOGIN_KDF_ITERATIONS = 10000
const TARGET_LOGIN_KDF_ITERATIONS = 1000000

type PreparedAuthHash = {
    salt: { salt: Uint8Array; iterations: number }
    uid?: Uint8Array
    name?: string
    algorithm?: number
    encryptedLoginToken: Uint8Array
    useAlternate: boolean
    shouldUpgrade: boolean
}

export class LoginKdfPolicyError extends Error {
    constructor(readonly code: 'kdf_iterations_below_minimum' | 'kdf_iterations_approval_required') {
        super(
            code === 'kdf_iterations_below_minimum'
                ? 'Security concern: the server supplied fewer than 10,000 PBKDF2 iterations. This should not be possible.'
                : 'User approval is required to sign in with fewer than 1,000,000 PBKDF2 iterations.'
        )
        this.name = 'LoginKdfPolicyError'
    }
}

function hasValidKdfParameters(
    parameters: Authentication.ISalt
): parameters is Authentication.ISalt & { salt: Uint8Array; iterations: number } {
    return (
        !!parameters.salt &&
        parameters.salt.length === 16 &&
        typeof parameters.iterations === 'number' &&
        Number.isSafeInteger(parameters.iterations)
    )
}

export function validateKdfParameters(
    parameters: Authentication.ISalt
): asserts parameters is Authentication.ISalt & { salt: Uint8Array; iterations: number } {
    if (!hasValidKdfParameters(parameters) || parameters.iterations < 100000) {
        throw new InvalidKdfParametersError()
    }
}

export class Auth {
    ssoLogoutUrl: string = ''
    userType: UserType = UserType.normal
    ssoSessionId: string = ''
    dataKey?: Uint8Array
    privateKey?: Uint8Array
    eccPrivateKey?: Uint8Array
    eccPublicKey?: Uint8Array
    enterprisePublicKey?: Uint8Array
    enterpriseEccPublicKey?: Uint8Array
    private _accountUid?: Uint8Array
    private _sessionToken: string = ''
    private _sessionTokenType?: Authentication.SessionTokenType
    private _username: string = ''
    private endpoint: KeeperEndpoint
    private managedCompanyId?: number
    private messageSessionUid: Uint8Array
    options: ClientConfigurationInternal
    private socket?: SocketListener
    // Optional second socket to the KRouter user endpoint (see connectToRouter).
    private routerSocket?: SocketListener
    // Listener registered via onRouterMessage, retained so it can be (re)attached
    // each time the router socket (re)connects. Lets a caller subscribe before the
    // socket finishes its async connect (it is opened fire-and-forget after login)
    // without racing it. Only one consumer is ever needed.
    private routerMessageListener?: (data: Uint8Array) => void
    public clientKey?: Uint8Array
    private _accountSummary?: IAccountSummaryElements
    private _accountSummaryVersion: number = 1

    constructor(options: ClientConfiguration) {
        if (options.deviceConfig && options.deviceToken) {
            throw new Error('Both loginV2 and loginV3 token strategies supplied')
        }

        this.options = options as ClientConfigurationInternal

        if (!this.options.deviceConfig) {
            this.options.deviceConfig = {}
        }

        if (!this.options.sessionStorage) {
            this.options.sessionStorage = {
                lastUsername: undefined,
                getCloneCode: () => Promise.resolve(null),
                saveCloneCode: () => new Promise((res, rej) => {}),
                getSessionParameters: () => Promise.resolve(null),
                saveSessionParameters: () => Promise.resolve(),
            }
        }

        this.endpoint = new KeeperEndpoint(this.options)
        this.endpoint.clientVersion = this.options.clientVersion || 'c14.0.0'
        this.messageSessionUid = generateUidBytes()
    }

    get _endpoint(): KeeperEndpoint {
        return this.endpoint
    }

    get accountUid(): Uint8Array | undefined {
        return this._accountUid
    }

    set accountUid(accountUid: Uint8Array | undefined) {
        this._accountUid = accountUid
    }

    get clientVersion(): string {
        return this.endpoint.clientVersion
    }

    get sessionToken(): string {
        return this._sessionToken
    }

    get sessionTokenType(): Authentication.SessionTokenType | undefined {
        return this._sessionTokenType
    }

    get username(): string {
        return this._username
    }

    getMessageSessionUid(): Uint8Array {
        return this.messageSessionUid
    }

    get accountSummary(): IAccountSummaryElements | null {
        return this._accountSummary || null
    }

    set accountSummary(accountSummary: IAccountSummaryElements | null) {
        this._accountSummary = accountSummary || undefined
    }

    async idpLogout() {
        if (!this.options.authUI3?.idpLogout) {
            throw Error('authUI3 is not configured')
        }
        if (this.userType == UserType.cloudSso) {
            const payload = await this.endpoint.prepareSsoPayload(
                this.messageSessionUid,
                this.username,
                this.ssoSessionId
            )

            const params = new URLSearchParams({
                payload: payload,
            })

            const url = `${this.ssoLogoutUrl}?${String(params)}`

            try {
                await this.options.authUI3.idpLogout(url)
            } catch (e) {
                logger.debug('Logout errored out: ' + e)
            }
        } else if (this.userType == UserType.onsiteSso) {
            const params = new URLSearchParams({
                embedded: 'true',
                username: this.username,
                session_id: this.ssoSessionId,
                dest: 'vault',
            })

            const url = `${this.ssoLogoutUrl}?${String(params)}`

            try {
                await this.options.authUI3.idpLogout(url)
            } catch (e) {
                logger.debug('Logout errored out: ' + e)
            }
        }
    }

    async logout() {
        platform.unloadKeys()
        try {
            // a vault unlocked from a local cache has no server session to end
            if (this._sessionToken) {
                await this.executeRestAction(logoutV3Message())
                await this.idpLogout()
            }
        } finally {
            this._sessionToken = ''
        }
    }

    async connect() {
        const url = getKeeperPushSocketUrl(this.options.host)
        const getConnectionRequest = (messageSessionUid) => this.endpoint.getPushConnectionRequest(messageSessionUid)

        this.socket = await createAsyncSocket(url, this.messageSessionUid, getConnectionRequest)
        logger.debug('Socket connected')
        // Log every incoming push event with the same logger/format as REST calls.
        // Decryption only runs when debug logging is enabled.
        this.onPushMessage(async (data: Uint8Array) => {
            if (!isLevelEnabled('debug')) return
            try {
                const wssClientResponse = await this.endpoint.decryptPushMessage(data)
                logger.debug(...formatProto('Push message received', wssClientResponse))
            } catch (e) {
                logger.debug('Push message received (undecryptable)', e)
            }
        })
        this.onCloseMessage((closeReason: CloseReason) => {
            if (this.options.onCommandFailure) {
                this.options.onCommandFailure({
                    result_code: closeReason.code.toString(),
                    message: closeReason.reason.close_reason,
                })
            }
        })
    }

    disconnect() {
        if (this.socket) {
            this.socket.disconnect()
            delete this.socket
        }
    }

    /**
     * Opens a WebSocket to the KRouter user endpoint
     * (`wss://connect.<host>/api/user/client`). This is separate from the
     * KeeperApp push socket opened by `connect()`. Requires a session token, so
     * call it after login. When `ClientConfiguration.connectToRouter` is set this
     * runs automatically once the session token is available.
     *
     * Inbound frames are JSON text (`gw_response`, `client_error`, notifications).
     * Subscribe with `onRouterMessage`; incoming events are also debug-logged.
     */
    async connectToRouter() {
        if (!this._sessionToken) {
            throw new Error('Cannot connect to router socket without a session token')
        }
        if (this.routerSocket?.getIsConnected()) {
            return
        }
        const url = await this.endpoint.getRouterConnectionUrl(this._sessionToken)
        // No app-level heartbeat: the router treats every binary frame as a
        // RouterControllerMessage and relies on protocol-level ping/pong instead.
        const routerSocket = await createAsyncSocket(url, undefined, undefined, false)
        if (!routerSocket) {
            throw new Error('Failed to open router socket')
        }
        this.routerSocket = routerSocket
        logger.debug('Router socket connected')
        routerSocket.onPushMessage((data: Uint8Array) => {
            if (!isLevelEnabled('debug')) return
            const text = platform.bytesToString(data)
            try {
                logger.debug('Router message received', JSON.parse(text))
            } catch {
                logger.debug('Router message received', text)
            }
        })
        // (Re)attach the subscriber registered before this socket existed (or before
        // a reconnect created a fresh one).
        if (this.routerMessageListener) {
            routerSocket.onPushMessage(this.routerMessageListener)
        }
    }

    disconnectRouter() {
        if (this.routerSocket) {
            this.routerSocket.disconnect()
            delete this.routerSocket
        }
    }

    onRouterMessage(callback: (data: Uint8Array) => void): void {
        // Retain the listener so it survives (re)connects, then attach it to the
        // current socket if one is already open. Safe to call before connectToRouter
        // has finished — it does not throw when the socket is not yet available.
        this.routerMessageListener = callback
        this.routerSocket?.onPushMessage(callback)
    }

    onRouterCloseMessage(callback: (data: any) => void): void {
        if (!this.routerSocket) {
            throw new Error('No router socket available')
        }
        this.routerSocket.onCloseMessage(callback)
    }

    /**
     * Send an outbound frame over the router socket opened by connectToRouter.
     * Pass a string to send a JSON/text frame (used for ephemeral, non-persisted
     * events such as "typing"), or a Uint8Array for a binary frame. The frame is
     * dropped if the router socket is not connected. Inbound events are still
     * received via onRouterMessage.
     */
    sendToRouter(message: string | Uint8Array): void {
        if (!this.routerSocket) {
            logger.debug('Router socket not connected; dropping outbound frame')
            return
        }
        // Symmetric with the inbound 'Router message received' log in connectToRouter.
        if (isLevelEnabled('debug')) {
            const text = typeof message === 'string' ? message : platform.bytesToString(message)
            try {
                logger.debug('Router message sent', JSON.parse(text))
            } catch {
                logger.debug('Router message sent', text)
            }
        }
        this.routerSocket.send(message)
    }

    /**
     * @param {LoginPayload} payload - Options for login.
     * @param {boolean} [payload.disableLinkingForAccountWithYubikey2fa] -
     *        Opt-out flag for linking YubiKey 2FA accounts.
     *        Normally, these accounts can be linked, but some clients
     *        have technical issues that prevent them from supporting
     *        the linking flow. When true, `loginV3` will block the
     *        linking attempt and return `LINKING_BLOCKED_BY_YUBIKEY_2FA`.
     */
    async loginV3({
        username = '',
        password = undefined,
        loginToken = undefined,
        loginType = Authentication.LoginType.NORMAL,
        loginMethod = Authentication.LoginMethod.EXISTING_ACCOUNT,
        v2TwoFactorToken = undefined,
        resumeSessionOnly = false,
        givenSessionToken = undefined,
        ecOnly = false,
        primaryAccountSessionTokenForLinking = undefined,
        /*
         * Prevents linking YubiKey 2FA accounts.
         * Normally, these accounts can be linked, but some clients have technical issues
         * that prevent them from supporting the linking flow, so they can opt out via this flag.
         */
        disableLinkingForAccountWithYubikey2fa,
    }: Partial<LoginPayload>): Promise<{ result: LoginV3ResultEnum } | undefined> {
        this._username = username || this.options.sessionStorage?.lastUsername || ''

        let wrappedPassword: KeyWrapper | undefined

        if (password) {
            if (typeof password === 'string') {
                wrappedPassword = wrapPassword(password)
            } else wrappedPassword = password
        }

        let needUserName = false

        const handleError = (
            resultCode: string,
            loginResponse: NN<Authentication.ILoginResponse>,
            error: KeeperError
        ) => {
            const errorMessage =
                error instanceof InvalidKdfParametersError || error instanceof LoginKdfPolicyError
                    ? error.message
                    : chooseErrorMessage(loginResponse.loginState)
            if (this.options.onCommandFailure) {
                this.options.onCommandFailure({
                    result_code: resultCode,
                    message: errorMessage,
                    error: error.message,
                    ...(error instanceof LoginKdfPolicyError && 'cause' in error ? { cause: error.cause } : {}),
                })
            } else {
                throw error
            }
        }

        while (true) {
            if (!this.options.deviceConfig.deviceToken) {
                await this.endpoint.registerDevice()
            }

            if (!this.socket || !this.socket.getIsConnected()) {
                await this.connect()
            }

            const startLoginRequest = new Authentication.StartLoginRequest({
                clientVersion: this.endpoint.clientVersion,
                encryptedDeviceToken: this.options.deviceConfig.deviceToken ?? null,
                messageSessionUid: this.messageSessionUid,
                loginMethod: loginMethod,
                cloneCode: await this.options.sessionStorage?.getCloneCode(
                    this.options.host as KeeperEnvironment,
                    this._username
                ),
                v2TwoFactorToken: v2TwoFactorToken,
                fromSessionToken: primaryAccountSessionTokenForLinking,
            })
            if (loginType !== LoginType.NORMAL && !!loginType) {
                startLoginRequest.loginType = loginType
            }
            if (loginToken) {
                startLoginRequest.encryptedLoginToken = loginToken
            }
            if (needUserName || !this.options.useSessionResumption || loginType === LoginType.ALTERNATE || username) {
                startLoginRequest.username = this._username
                needUserName = false
            }

            var loginResponse: NN<Authentication.ILoginResponse>
            if (givenSessionToken) {
                this._sessionToken = givenSessionToken
                try {
                    loginResponse = await this.executeRest(startLoginMessageFromSessionToken(startLoginRequest))
                } catch (e: any) {
                    logger.error('Fails session token login. failed_login_from_existing_session_token')
                    throw e
                }
            } else {
                loginResponse = await this.executeRest(startLoginMessage(startLoginRequest))
            }

            if (loginResponse.cloneCode && loginResponse.cloneCode.length > 0) {
                this.options.sessionStorage?.saveCloneCode(
                    this.options.host as KeeperEnvironment,
                    this._username,
                    loginResponse.cloneCode
                )
            }
            if (resumeSessionOnly && loginResponse && loginResponse.loginState != Authentication.LoginState.LOGGED_IN) {
                return {
                    result: LoginV3ResultEnum.NOT_LOGGED_IN,
                }
            }
            logger.debug('login state =', loginResponse.loginState)

            switch (loginResponse.loginState) {
                case Authentication.LoginState.ACCOUNT_LOCKED:
                case Authentication.LoginState.INVALID_LOGINSTATE:
                case Authentication.LoginState.LOGGED_OUT:
                case Authentication.LoginState.AFTER_CLOUD_SSO_LOGIN:
                case Authentication.LoginState.LOGIN_TOKEN_EXPIRED:
                case Authentication.LoginState.DEVICE_ACCOUNT_LOCKED:
                case Authentication.LoginState.DEVICE_LOCKED:
                    handleError(
                        'generic_error',
                        loginResponse,
                        new Error(`Unable to login, login state = ${loginResponse.loginState}`)
                    )
                    return
                case Authentication.LoginState.REQUIRES_ACCOUNT_CREATION:
                    if (this.userType === UserType.cloudSso) {
                        await this.createSsoUser(loginResponse.encryptedLoginToken)
                    } else {
                        if (!wrappedPassword) {
                            throw Error('Password must be assigned before user creation')
                        }
                        await this.createUser(this._username, wrappedPassword, ecOnly)
                    }
                    break
                case Authentication.LoginState.UPGRADE:
                    handleError(
                        'generic_error',
                        loginResponse,
                        new Error(`Unable to login, login state = ${loginResponse.loginState}`)
                    )
                    return
                case Authentication.LoginState.REQUIRES_USERNAME:
                    if (!this._username) {
                        handleError(
                            'generic_error',
                            loginResponse,
                            new Error(`No username supplied, login state = ${loginResponse.loginState}`)
                        )
                        return
                    }
                    needUserName = true
                    break
                case Authentication.LoginState.DEVICE_APPROVAL_REQUIRED:
                case Authentication.LoginState.REQUIRES_DEVICE_ENCRYPTED_DATA_KEY:
                    if (givenSessionToken) return { result: LoginV3ResultEnum.NOT_LOGGED_IN }
                    try {
                        loginToken = await this.verifyDevice(
                            username,
                            loginResponse.encryptedLoginToken,
                            loginResponse.loginState == Authentication.LoginState.REQUIRES_DEVICE_ENCRYPTED_DATA_KEY
                        )
                    } catch (e: any) {
                        handleError('auth_failed', loginResponse, e)
                        return
                    }
                    break
                case Authentication.LoginState.LICENSE_EXPIRED:
                    handleError('license_expired', loginResponse, new Error(loginResponse.message))
                    return
                case Authentication.LoginState.REGION_REDIRECT:
                    if (!!primaryAccountSessionTokenForLinking) {
                        return {
                            result: LoginV3ResultEnum.LINKING_BLOCKED_BY_CROSS_REGION,
                        }
                    }

                    // TODO: put region_redirect in its own loop since
                    // its unique to the other states.
                    this.options.host = loginResponse.stateSpecificValue
                    loginToken = undefined
                    if (this.options.onRegionChanged) {
                        await this.options.onRegionChanged(loginResponse.stateSpecificValue)
                    }
                    // Current socket no longer pointing to the right region
                    this.disconnect()
                    break
                case Authentication.LoginState.REDIRECT_CLOUD_SSO:
                    logger.debug('Cloud SSO Connect login')
                    this.ssoLogoutUrl = loginResponse.url.replace('login', 'logout')
                    this.userType = UserType.cloudSso
                    const detachedSsoLogin =
                        !this.options.authUI3?.redirectCallback && !!this.options.authUI3?.detachedSsoLogin
                    let payload = await this._endpoint.prepareSsoPayload(
                        this.messageSessionUid,
                        '',
                        '',
                        detachedSsoLogin
                    )
                    let cloudSsoLoginUrl = loginResponse.url + '?payload=' + payload
                    if (this.options.authUI3?.redirectCallback) {
                        await this.options.authUI3.redirectCallback(cloudSsoLoginUrl)
                        return
                    } else if (this.options.authUI3?.ssoLogin) {
                        const token = await this.options.authUI3.ssoLogin(cloudSsoLoginUrl)
                        const cloudResp = await this.endpoint.decryptCloudSsoResponse(token)
                        if (isLevelEnabled('debug')) {
                            logger.debug(...formatProto('', cloudResp))
                        }
                        this._username = cloudResp.email
                        loginToken = cloudResp.encryptedLoginToken
                        loginMethod = LoginMethod.AFTER_SSO
                    }
                    break
                case Authentication.LoginState.REDIRECT_ONSITE_SSO:
                    logger.debug('SSO Connect login')
                    this.ssoLogoutUrl = loginResponse.url.replace('login', 'logout')
                    this.userType = UserType.onsiteSso

                    let onsitePublicKey = await this._endpoint.getOnsitePublicKey(ecOnly)
                    let onsiteSsoLoginUrl = loginResponse.url + '?embedded&key=' + onsitePublicKey

                    if (this.options.authUI3?.redirectCallback) {
                        await this.options.authUI3.redirectCallback(onsiteSsoLoginUrl)
                        return
                    } else if (this.options.authUI3?.ssoLogin) {
                        const onsiteResp = await this.options.authUI3.ssoLogin(onsiteSsoLoginUrl)
                        logger.debug(onsiteResp)
                        this._username = onsiteResp.email
                        if (onsiteResp.password) {
                            wrappedPassword = wrapPassword(this._endpoint.decryptOnsiteSsoPassword(onsiteResp.password))
                        }
                        loginType = LoginType.SSO
                        loginMethod = LoginMethod.AFTER_SSO
                    }
                    break
                case Authentication.LoginState.REQUIRES_2FA:
                    try {
                        if (
                            !!disableLinkingForAccountWithYubikey2fa &&
                            !!primaryAccountSessionTokenForLinking &&
                            hasYubikeyChannel(loginResponse.channels)
                        ) {
                            return {
                                result: LoginV3ResultEnum.LINKING_BLOCKED_BY_YUBIKEY_2FA,
                            }
                        }
                        loginToken = await this.handleTwoFactor(loginResponse)
                    } catch (e: any) {
                        if (e?.message && e.message == 'push_declined') {
                            handleError(e.message, loginResponse, e)
                        } else if (e?.message === 'Canceled') {
                            return { result: LoginV3ResultEnum.NOT_LOGGED_IN }
                        }
                    }
                    break
                case Authentication.LoginState.REQUIRES_AUTH_HASH: {
                    const useAlternate = loginType === LoginType.ALTERNATE
                    let prepared: PreparedAuthHash
                    try {
                        prepared = await this.prepareAuthHash(loginResponse, useAlternate)
                    } catch (error) {
                        if (error instanceof InvalidKdfParametersError || error instanceof LoginKdfPolicyError) {
                            handleError(error.code, loginResponse, error)
                            return { result: LoginV3ResultEnum.NOT_LOGGED_IN }
                        }
                        throw error
                    }
                    if (!wrappedPassword && this.options.authUI3?.getPassword) {
                        password = await this.options.authUI3.getPassword(useAlternate)
                        if (password) {
                            if (typeof password === 'string') {
                                wrappedPassword = wrapPassword(password)
                            } else wrappedPassword = password
                        }
                    }
                    if (!wrappedPassword) {
                        throw new Error('User password required and not provided')
                    }

                    try {
                        await this.submitAuthHash(prepared, wrappedPassword)
                        return
                    } catch (e: any) {
                        wrappedPassword = undefined
                        handleError('auth_failed', loginResponse, e)
                        break
                    }
                }
                case Authentication.LoginState.LOGGED_IN:
                    try {
                        await this.loginSuccess(loginResponse, undefined)
                        logger.debug('Exiting on loginState = LOGGED_IN')
                        return
                    } catch (e) {
                        logger.debug('Error in Authentication.LoginState.LOGGED_IN: ', e)
                        return
                    }
                default:
                    handleError(
                        'generic_error',
                        loginResponse,
                        new Error(`Unknown login state ${loginResponse.loginState}`)
                    )
                    return
            }
        }
    }

    /** Authenticates with a platform passkey and completes the normal login flow. */
    async loginWithPasskey(username: string, assertionProvider?: WebAuthnAssertionProvider): Promise<void> {
        const provider =
            assertionProvider || this.options.authUI3?.getWebAuthnAssertion?.bind(this.options.authUI3)
        if (!provider) {
            throw new Error('WebAuthn assertion provider is not configured')
        }

        this._username = username
        await this.endpoint.registerDevice()

        const deviceToken = this.options.deviceConfig.deviceToken
        if (!deviceToken) {
            throw new Error('Device token was not created')
        }

        const passkeyResponse = await this.executeRest(
            generatePasskeyAuthentication({
                authenticatorAttachment: Authentication.AuthenticatorAttachment.PLATFORM,
                passkeyPurpose: Authentication.PasskeyPurpose.PK_LOGIN,
                clientVersion: this.endpoint.clientVersion,
                encryptedDeviceToken: deviceToken,
                username,
            })
        )
        if (!passkeyResponse.pkRequestOptions || !passkeyResponse.challengeToken) {
            throw new Error('Passkey authentication challenge is incomplete')
        }

        const assertion = await provider(passkeyResponse.pkRequestOptions)
        if (!assertion) {
            throw new Error('Passkey assertion is empty')
        }

        const validationResponse = await this.executeRest(
            verifyPasskeyAuthentication({
                challengeToken: passkeyResponse.challengeToken,
                assertionResponse: platform.stringToBytes(assertion),
                passkeyPurpose: Authentication.PasskeyPurpose.PK_LOGIN,
                encryptedLoginToken: passkeyResponse.encryptedLoginToken,
            })
        )
        if (!validationResponse.isValid || !validationResponse.encryptedLoginToken) {
            throw new Error('Passkey authentication failed')
        }

        await this.loginV3({
            username,
            loginToken: validationResponse.encryptedLoginToken,
            loginType: Authentication.LoginType.NORMAL,
            loginMethod: Authentication.LoginMethod.EXISTING_ACCOUNT,
        })
    }

    async switchToActiveAccount({ username }: { username: string }): Promise<Authentication.LoginResponse | undefined> {
        try {
            const request = new Authentication.LoginAsUserRequest({ username })
            const response = await this.executeRest(switchAccountFromAuthenticated(request))
            if (response.loginState !== Authentication.LoginState.LOGGED_IN) {
                throw new Error('account switching failed')
            }
            if (response.cloneCode && response.cloneCode.length > 0) {
                this.options.sessionStorage?.saveCloneCode(
                    this.options.host as KeeperEnvironment,
                    this._username,
                    response.cloneCode
                )
            }
            return response
        } catch (err) {
            logger.error(err)
            return undefined
        }
    }

    /**
     * The MV3 browser extension runs in a service worker that shuts down every 5 minutes.
     * This rehydrates the Auth class and re-opens our socket with the session parameters.
     */
    async continueSession() {
        if (!this.options.sessionStorage) {
            throw new Error('Missing configuration option to get session parameters')
        }

        const sessionParams = await this.options.sessionStorage.getSessionParameters()
        if (!sessionParams) {
            throw new Error('No session to resume')
        }

        this.messageSessionUid = sessionParams.messageSessionUid
        this._username = sessionParams.username
        this.dataKey = sessionParams.dataKey
        this.clientKey = sessionParams.clientKey
        this.privateKey = sessionParams.privateKey
        this.eccPrivateKey = sessionParams.eccPrivateKey
        this.eccPublicKey = sessionParams.eccPublicKey
        this.enterprisePublicKey = sessionParams.enterprisePublicKey
        this.enterpriseEccPublicKey = sessionParams.enterpriseEccPublicKey
        this.ssoLogoutUrl = sessionParams.ssoLogoutUrl
        this.ssoSessionId = sessionParams.ssoSessionId
        this.userType = sessionParams.userType

        if (!this.socket || !this.socket.getIsConnected()) {
            await this.connect()
        }

        this.setLoginParameters(sessionParams.sessionToken, sessionParams.sessionTokenType, sessionParams.accountUid)

        await this.importAccountKeys()
    }

    private async importAccountKeys() {
        try {
            if (this.dataKey) {
                await platform.importKey('data', this.dataKey, undefined, true)
            }
            if (this.eccPrivateKey && this.eccPublicKey) {
                await platform.importKeyEC(
                    'pk_ecc',
                    new Uint8Array(this.eccPrivateKey),
                    new Uint8Array(this.eccPublicKey),
                    undefined,
                    true
                )
            }
            if (this.privateKey) {
                await platform.importKeyRSA('pk_rsa', this.privateKey, undefined, true)
            }
        } catch (e) {
            logger.warn('Failed to import account keys', e)
        }
    }

    private getSessionParameters(): Partial<SessionParams> {
        return {
            accountUid: this._accountUid,
            username: this._username,
            sessionToken: this._sessionToken,
            sessionTokenType: this._sessionTokenType,
            dataKey: this.dataKey,
            privateKey: this.privateKey,
            eccPrivateKey: this.eccPrivateKey,
            eccPublicKey: this.eccPublicKey,
            enterprisePublicKey: this.enterprisePublicKey,
            enterpriseEccPublicKey: this.enterpriseEccPublicKey,
            clientKey: this.clientKey,
            userType: this.userType,
            ssoLogoutUrl: this.ssoLogoutUrl,
            ssoSessionId: this.ssoSessionId,
            messageSessionUid: this.messageSessionUid,
        }
    }

    async getSsoProvider(ssoDomain: string, locale?: string, ecOnly = false, skipRegionRedirect = false) {
        let domainRequest: ISsoServiceProviderRequest = {
            name: ssoDomain.trim(),
            locale: locale,
            clientVersion: this.endpoint.clientVersion,
        }
        const domainResponse = await this.executeRest(ssoServiceProviderRequestMessage(domainRequest), {
            skipRegionRedirect,
        })
        const params = domainResponse.isCloud
            ? '?payload=' + (await this._endpoint.prepareSsoPayload(this.messageSessionUid))
            : '?embedded&key=' + (await this._endpoint.getOnsitePublicKey(ecOnly))

        this.userType = domainResponse.isCloud ? UserType.cloudSso : UserType.onsiteSso
        this.ssoLogoutUrl = domainResponse.spUrl.replace('login', 'logout')

        return {
            url: domainResponse.spUrl + params,
            name: domainResponse.name,
        }
    }

    verifyDevice(username: string, loginToken: Uint8Array, isCloud: boolean = false): Promise<Uint8Array> {
        return new Promise<Uint8Array>((resolve, reject) => {
            if (!this.options.authUI3) {
                reject(new Error('No authUI3 provided. authUI3 required to verify devices'))
                return
            }

            let emailSent = false
            let tfaExpiration = TwoFactorExpiration.TWO_FA_EXP_IMMEDIATELY
            const deviceConfig = this.options.deviceConfig
            let channels: DeviceApprovalChannel[]
            if (!isCloud) {
                channels = [
                    {
                        channel: DeviceVerificationMethods.Email,
                        sendApprovalRequest: async () => {
                            await this.executeRestAction(
                                requestDeviceVerificationMessage({
                                    username: username,
                                    verificationChannel: emailSent ? 'email_resend' : 'email',
                                    encryptedDeviceToken: deviceConfig.deviceToken,
                                    clientVersion: this.endpoint.clientVersion,
                                    messageSessionUid: this.messageSessionUid,
                                })
                            )
                            emailSent = true
                        },
                        validateCode: async (code) => {
                            await this.executeRestAction(
                                validateDeviceVerificationCodeMessage({
                                    verificationCode: code,
                                    username: username,
                                    encryptedDeviceToken: deviceConfig.deviceToken,
                                })
                            )
                            resumeWithToken(loginToken)
                        },
                    },
                    {
                        channel: DeviceVerificationMethods.KeeperPush,
                        sendApprovalRequest: async () => {
                            await this.executeRestAction(
                                twoFactorSend2FAPushMessage({
                                    encryptedLoginToken: loginToken,
                                    pushType: TwoFactorPushType.TWO_FA_PUSH_KEEPER,
                                })
                            )
                        },
                    },
                    {
                        channel: DeviceVerificationMethods.TFA,
                        sendApprovalRequest: async () => {
                            await this.executeRestAction(
                                twoFactorSend2FAPushMessage({
                                    encryptedLoginToken: loginToken,
                                })
                            )
                        },
                        validateCode: async (code) => {
                            const twoFactorValidateMsg = twoFactorValidateMessage({
                                encryptedLoginToken: loginToken,
                                value: code,
                                expireIn: tfaExpiration,
                            })
                            const twoFactorValidateResp = await this.executeRest(twoFactorValidateMsg)
                            if (twoFactorValidateResp.encryptedLoginToken) {
                                const wssRs: Record<string, any> = {
                                    event: 'received_totp',
                                    encryptedLoginToken: platform.bytesToBase64(
                                        twoFactorValidateResp.encryptedLoginToken
                                    ),
                                }
                                processPushNotification(wssRs)
                            }
                        },
                        setExpiration: (expiration) => {
                            tfaExpiration = expiration
                        },
                    },
                ]
            } else {
                channels = [
                    {
                        channel: DeviceVerificationMethods.KeeperPush,
                        sendApprovalRequest: async () => {
                            await this.executeRestAction(
                                twoFactorSend2FAPushMessage({
                                    encryptedLoginToken: loginToken,
                                    pushType: TwoFactorPushType.TWO_FA_PUSH_KEEPER,
                                })
                            )
                        },
                    },
                    {
                        channel: DeviceVerificationMethods.AdminApproval,
                        sendApprovalRequest: async () => {
                            await this.executeRestAction(
                                requestDeviceAdminApprovalMessage({
                                    username: username,
                                    verificationChannel: emailSent ? 'email_resend' : 'email',
                                    encryptedDeviceToken: deviceConfig.deviceToken,
                                    clientVersion: this.endpoint.clientVersion,
                                    messageSessionUid: this.messageSessionUid,
                                })
                            )
                        },
                    },
                ]
            }

            let done = false
            const resumeWithToken = (token: Uint8Array) => {
                done = true
                resolve(token)
            }
            const rejectWithError = (error: Error) => {
                done = true
                reject(error)
            }

            const processPushNotification = (wssRs: Record<string, any>) => {
                if (wssRs.event === 'received_totp') {
                    // Duo
                    if (wssRs.encryptedLoginToken) {
                        const token = normal64Bytes(wssRs.encryptedLoginToken)
                        resumeWithToken(token)
                    }
                    // DNA
                    else if (wssRs.passcode) {
                        const tfaChannel = channels.find((x) => x.channel === DeviceVerificationMethods.TFA)
                        if (tfaChannel && tfaChannel.validateCode) {
                            tfaChannel.validateCode(wssRs.passcode)
                        }
                    } else {
                        // do nothing, we don't leak rejection during device approvals
                    }
                } else if (wssRs.message === 'device_approved') {
                    if (wssRs.approved) {
                        resumeWithToken(loginToken)
                    } else {
                        rejectWithError(new Error('Rejected'))
                    }
                } else if (wssRs.command === 'device_verified') {
                    if (this.options.onDeviceVerified) {
                        this.options.onDeviceVerified(true)
                    }
                    resumeWithToken(loginToken)
                }
            }

            // response from the client true - try again, false - cancel
            this.options.authUI3
                .waitForDeviceApproval(channels, isCloud)
                .then((ok) => {
                    if (ok) {
                        resumeWithToken(loginToken)
                    } else {
                        rejectWithError(new Error('Canceled'))
                    }
                })
                .catch((reason) => rejectWithError(reason))

            // receive push notification
            ;(async () => {
                if (!this.socket) {
                    return
                }
                while (!done) {
                    const pushMessage = await this.socket.getPushMessage()
                    const wssClientResponse = await this.endpoint.decryptPushMessage(pushMessage)
                    if (!done) {
                        const wssRs = JSON.parse(wssClientResponse.message)
                        logger.debug(wssRs)
                        processPushNotification(wssRs)
                    }
                }
            })()
        })
    }

    private handleTwoFactor(loginResponse: Authentication.ILoginResponse): Promise<Uint8Array> {
        return new Promise<Uint8Array>((resolve, reject) => {
            const responseChannels = loginResponse.channels
            if (!responseChannels) {
                reject(new Error('Channels not provided by API'))
                return
            }

            const loginToken = loginResponse.encryptedLoginToken
            if (!loginToken) {
                reject(new Error('Login token not provided by API'))
                return
            }

            let done = false
            let twoFactorWaitCancel = resolvablePromise()
            const resumeWithToken = (token: Uint8Array) => {
                done = true
                twoFactorWaitCancel.resolve()
                resolve(token)
            }
            const rejectWithError = (error: Error) => {
                done = true
                twoFactorWaitCancel.resolve()
                reject(error)
            }

            let tfaExpiration = TwoFactorExpiration.TWO_FA_EXP_IMMEDIATELY
            const submitCode = async (channel: Authentication.TwoFactorChannelType, code: string) => {
                const channelInfo = responseChannels.find((x) => x.channelType === channel)
                let valueType: Authentication.TwoFactorValueType | undefined
                switch (channelInfo?.channelType) {
                    case Authentication.TwoFactorChannelType.TWO_FA_CT_DNA:
                        valueType = Authentication.TwoFactorValueType.TWO_FA_CODE_DNA
                        break
                    case Authentication.TwoFactorChannelType.TWO_FA_CT_DUO:
                        valueType = Authentication.TwoFactorValueType.TWO_FA_CODE_DUO
                        break
                    case Authentication.TwoFactorChannelType.TWO_FA_CT_SMS:
                        valueType = Authentication.TwoFactorValueType.TWO_FA_CODE_SMS
                        break
                    case Authentication.TwoFactorChannelType.TWO_FA_CT_TOTP:
                        valueType = Authentication.TwoFactorValueType.TWO_FA_CODE_TOTP
                        break
                    case Authentication.TwoFactorChannelType.TWO_FA_CT_RSA:
                        valueType = Authentication.TwoFactorValueType.TWO_FA_CODE_RSA
                        break
                    case Authentication.TwoFactorChannelType.TWO_FA_CT_BACKUP:
                        valueType = Authentication.TwoFactorValueType.TWO_FA_CODE_NONE
                        break
                    case Authentication.TwoFactorChannelType.TWO_FA_CT_U2F:
                        valueType = Authentication.TwoFactorValueType.TWO_FA_RESP_U2F
                        break
                    case Authentication.TwoFactorChannelType.TWO_FA_CT_WEBAUTHN:
                        valueType = Authentication.TwoFactorValueType.TWO_FA_RESP_WEBAUTHN
                        break
                    default:
                        valueType = undefined
                        break
                }
                const twoFactorValidateMsg = twoFactorValidateMessage({
                    channelUid: channelInfo ? channelInfo.channelUid : undefined,
                    encryptedLoginToken: loginToken,
                    value: code,
                    expireIn: tfaExpiration,
                    valueType: valueType,
                })
                const twoFactorValidateResp = await this.executeRest(twoFactorValidateMsg)
                if (twoFactorValidateResp.encryptedLoginToken) {
                    resumeWithToken(twoFactorValidateResp.encryptedLoginToken)
                }
            }

            let lastPushChannel = TwoFactorChannelType.TWO_FA_CT_NONE
            const submitPush = async (channel: TwoFactorChannelType, pushType: TwoFactorPushType) => {
                const sendPushRequest: ITwoFactorSendPushRequest = {
                    encryptedLoginToken: loginResponse.encryptedLoginToken,
                    pushType: pushType,
                    expireIn: tfaExpiration,
                }
                if (
                    channel === TwoFactorChannelType.TWO_FA_CT_DUO &&
                    [TwoFactorPushType.TWO_FA_PUSH_DUO_PUSH, TwoFactorPushType.TWO_FA_PUSH_DUO_CALL].includes(pushType)
                ) {
                    const tfaValidateResponse = await this.executeRest(twoFASendDuoMessage(sendPushRequest))
                    resumeWithToken(tfaValidateResponse.encryptedLoginToken)
                } else {
                    await this.executeRestAction(twoFactorSend2FAPushMessage(sendPushRequest))
                }
                lastPushChannel = channel
            }

            const channels: TwoFactorChannelData[] = responseChannels
                .map((ch) => {
                    const tfachannelData: TwoFactorChannelData = {
                        channel: ch,
                        challenge: ch.challenge || undefined,
                        setExpiration: (exp) => {
                            tfaExpiration = exp
                        },
                        sendCode: async (code) => {
                            await submitCode(ch.channelType!, code)
                        },
                    }
                    if (
                        ch.channelType === TwoFactorChannelType.TWO_FA_CT_U2F ||
                        ch.channelType === TwoFactorChannelType.TWO_FA_CT_WEBAUTHN
                    ) {
                        tfachannelData.sendSecurityKeyAssertion = async () => {
                            const provider = this.options.authUI3?.getWebAuthnAssertion?.bind(this.options.authUI3)
                            if (!provider) {
                                throw new Error('WebAuthn assertion provider is not configured')
                            }
                            if (!ch.challenge) {
                                throw new Error('WebAuthn challenge is missing')
                            }
                            await submitCode(ch.channelType!, await provider(ch.challenge))
                        }
                    }
                    switch (ch.channelType) {
                        case TwoFactorChannelType.TWO_FA_CT_U2F:
                        case TwoFactorChannelType.TWO_FA_CT_WEBAUTHN:
                            // add support for security key as push
                            break
                        case TwoFactorChannelType.TWO_FA_CT_TOTP:
                        case TwoFactorChannelType.TWO_FA_CT_RSA:
                            break
                        case TwoFactorChannelType.TWO_FA_CT_SMS:
                            tfachannelData.availablePushes = [TwoFactorPushType.TWO_FA_PUSH_SMS]
                            break
                        case TwoFactorChannelType.TWO_FA_CT_DNA:
                            tfachannelData.availablePushes = [TwoFactorPushType.TWO_FA_PUSH_DNA]
                            break
                        case TwoFactorChannelType.TWO_FA_CT_KEEPER:
                        case TwoFactorChannelType.TWO_FA_CT_DUO:
                            if (ch.capabilities) {
                                tfachannelData.availablePushes = ch.capabilities
                                    .map((cap) => {
                                        switch (cap) {
                                            case 'push':
                                                return TwoFactorPushType.TWO_FA_PUSH_DUO_PUSH
                                            case 'sms':
                                                return TwoFactorPushType.TWO_FA_PUSH_DUO_TEXT
                                            case 'phone':
                                                return TwoFactorPushType.TWO_FA_PUSH_DUO_CALL
                                            default:
                                                return undefined
                                        }
                                    })
                                    .filter((cap) => !!cap)
                                    .map((cap) => cap!)
                            }
                            break
                    }
                    if (tfachannelData.availablePushes) {
                        tfachannelData.sendPush = async (pushType: TwoFactorPushType) => {
                            submitPush(ch.channelType!, pushType)
                        }
                    }
                    return tfachannelData
                })
                .filter((chd: TwoFactorChannelData | undefined) => !!chd)
                .map((chd) => chd!)

            const processPushNotification = (wssRs: Record<string, any>) => {
                if (wssRs.event === 'received_totp') {
                    // Duo
                    if (wssRs.encryptedLoginToken) {
                        const token = normal64Bytes(wssRs.encryptedLoginToken)
                        resumeWithToken(token)
                    }
                    // DNA
                    else if (wssRs.passcode) {
                        ;(async () => {
                            await submitCode(lastPushChannel, wssRs.passcode)
                        })()
                    } else {
                        rejectWithError(new Error('push_declined'))
                    }
                }
            }

            this.options.authUI3
                ?.waitForTwoFactorCode(channels, twoFactorWaitCancel.promise)
                .then((ok) => {
                    if (ok) {
                        resumeWithToken(loginToken)
                    } else {
                        rejectWithError(new Error('Canceled'))
                    }
                })
                .catch((reason) => rejectWithError(reason))

            // receive push notification
            ;(async () => {
                if (!this.socket) {
                    return
                }
                while (!done) {
                    const pushMessage = await this.socket.getPushMessage()
                    const wssClientResponse = await this.endpoint.decryptPushMessage(pushMessage)
                    if (!done) {
                        const wssRs = JSON.parse(wssClientResponse.message)
                        logger.debug(wssRs)
                        processPushNotification(wssRs)
                    }
                }
            })()
        })
    }

    async authHashLogin(
        loginResponse: NN<Authentication.ILoginResponse>,
        username: string,
        password: KeyWrapper,
        useAlternate: boolean = false
    ) {
        await this.submitAuthHash(await this.prepareAuthHash(loginResponse, useAlternate), password)
    }

    private async prepareAuthHash(
        loginResponse: NN<Authentication.ILoginResponse>,
        useAlternate: boolean
    ): Promise<PreparedAuthHash> {
        // TODO test for account transfer and account recovery
        // Same as Commander: prefer the "alternate" salt for alternate (SSO master password) login, else the first one.
        const selectedSalt = useAlternate
            ? (loginResponse.salt.find((s) => s.name?.toLowerCase() === 'alternate') ?? loginResponse.salt[0])
            : loginResponse.salt[0]
        if (!selectedSalt) {
            const error = new InvalidKdfParametersError(
                loginResponse.message ||
                    (loginResponse.salt.length === 0
                        ? 'Your account requires account recovery in order to use a Master Password authentication method. ' +
                          'Account recovery (Forgot Password) is available in the Web Vault or Enterprise Console.'
                        : 'Salt missing from API response')
            )
            if (useAlternate) {
                error.cause = Error('No alternate master password found')
            }
            throw error
        }
        const { iterations } = selectedSalt
        if (
            typeof iterations === 'number' &&
            Number.isSafeInteger(iterations) &&
            iterations < MIN_LOGIN_KDF_ITERATIONS
        ) {
            throw new LoginKdfPolicyError('kdf_iterations_below_minimum')
        }
        if (
            !hasValidKdfParameters(selectedSalt) ||
            !ArrayBuffer.isView(selectedSalt.salt) ||
            Object.prototype.toString.call(selectedSalt.salt) !== '[object Uint8Array]'
        ) {
            throw new InvalidKdfParametersError(
                'Server-supplied KDF parameters must use a 16-byte salt and a safe integer iteration count'
            )
        }
        // Keep both the approved parameters and their login challenge private to this response.
        const salt = { salt: new Uint8Array(selectedSalt.salt), iterations: selectedSalt.iterations }
        const encryptedLoginToken = new Uint8Array(loginResponse.encryptedLoginToken)
        const shouldUpgrade =
            this.options.enableLowKdfIterationUpgrade === true && salt.iterations < TARGET_LOGIN_KDF_ITERATIONS
        const onLowKdfIterations = this.options.onLowKdfIterations
        if (salt.iterations < TARGET_LOGIN_KDF_ITERATIONS && (onLowKdfIterations || shouldUpgrade)) {
            const rejection = new LoginKdfPolicyError('kdf_iterations_approval_required')
            let approved: boolean | undefined
            try {
                approved = onLowKdfIterations
                    ? await onLowKdfIterations(salt.iterations)
                    : await this.options.authUI3?.approveLowKdfIterations?.(salt.iterations)
            } catch (error) {
                throw Object.assign(rejection, { cause: error })
            }
            if (approved !== true) {
                throw rejection
            }
        }
        const uid = selectedSalt.uid?.length ? new Uint8Array(selectedSalt.uid) : undefined
        const name = selectedSalt.name || undefined
        const algorithm = selectedSalt.algorithm ?? undefined
        return { salt, uid, name, algorithm, encryptedLoginToken, useAlternate, shouldUpgrade }
    }

    private async submitAuthHash(
        { salt, uid, name, algorithm, encryptedLoginToken, useAlternate, shouldUpgrade }: PreparedAuthHash,
        password: KeyWrapper
    ) {
        this.options.salt = new Uint8Array(salt.salt)
        this.options.iterations = salt.iterations

        const authHashKey = await platform.deriveKey(password, salt.salt, salt.iterations)
        let authHash = await platform.calcAuthVerifier(authHashKey)

        const loginMsg = validateAuthHashMessage({
            authResponse: authHash,
            encryptedLoginToken,
        })
        const loginResp = await this.executeRest(loginMsg, { sensitive: true })
        if (loginResp.cloneCode && loginResp.cloneCode.length > 0) {
            await this.options.sessionStorage?.saveCloneCode(
                this.options.host as KeeperEnvironment,
                this._username,
                loginResp.cloneCode
            )
        }
        const upgradeIterations =
            shouldUpgrade &&
            !useAlternate &&
            this.userType === UserType.normal &&
            loginResp.encryptedDataKeyType !== Authentication.EncryptedDataKeyType.BY_ALTERNATE &&
            loginResp.loginState === Authentication.LoginState.LOGGED_IN &&
            loginResp.sessionTokenType === Authentication.SessionTokenType.NO_RESTRICTION &&
            loginResp.encryptedSessionToken.length > 0
        await this.loginSuccess(loginResp, password, salt, upgradeIterations)

        const offlineAccess = this.options.offlineAccess
        const { salt: finalSalt, iterations } = this.options
        const { clientKey, sessionToken } = this
        if (
            !offlineAccess ||
            (this.userType === UserType.onsiteSso && !useAlternate) || // skip offline enrollment for on-prem SSO, not usable in practice
            loginResp.loginState !== Authentication.LoginState.LOGGED_IN ||
            loginResp.sessionTokenType !== Authentication.SessionTokenType.NO_RESTRICTION ||
            !sessionToken ||
            !clientKey ||
            !finalSalt ||
            !iterations
        ) {
            return
        }

        try {
            if (await offlineAccess.hasPasswordEnrollment(this, { uid, salt: finalSalt, iterations })) return
            const encryptedClientKey = await wrapClientKey(password, finalSalt, iterations, clientKey)
            if (this.sessionToken === sessionToken && this.clientKey === clientKey) {
                await offlineAccess.savePasswordEnrollment(this, {
                    name,
                    uid,
                    algorithm,
                    salt: finalSalt.slice(),
                    iterations,
                    encryptedClientKey,
                })
            }
        } catch {
            logger.warn('Signed in, but offline password enrollment could not be prepared')
        }
    }

    async loginSuccess(
        loginResponse: NN<Authentication.ILoginResponse>,
        password?: KeyWrapper,
        salt: Authentication.ISalt | undefined = undefined,
        upgradeIterations = false
    ) {
        this._username = loginResponse.primaryUsername || this._username
        this.setLoginParameters(
            webSafe64FromBytes(loginResponse.encryptedSessionToken),
            loginResponse.sessionTokenType ?? undefined,
            loginResponse.accountUid,
            !upgradeIterations
        )
        switch (loginResponse.encryptedDataKeyType) {
            case Authentication.EncryptedDataKeyType.BY_DEVICE_PUBLIC_KEY:
                if (!this.options.deviceConfig.privateKey) {
                    throw Error('Private key is missing from the device config')
                }
                this.dataKey = await platform.privateDecryptEC(
                    loginResponse.encryptedDataKey,
                    this.options.deviceConfig.privateKey,
                    this.options.deviceConfig.publicKey
                )
                break
            case Authentication.EncryptedDataKeyType.BY_PASSWORD:
                if (!password) {
                    throw Error('Password is missing, unable to continue')
                }
                this.dataKey = await decryptEncryptionParams(password, loginResponse.encryptedDataKey)
                break
            case Authentication.EncryptedDataKeyType.BY_ALTERNATE:
                if (!password || !salt) {
                    throw Error('Password or salt is missing, unable to continue')
                }
                if (salt) {
                    const encKey = await platform.deriveKeyV2('data_key', password, salt.salt!, salt.iterations!)
                    this.dataKey = await platform.aesGcmDecrypt(loginResponse.encryptedDataKey, encKey)
                }
                break
            case Authentication.EncryptedDataKeyType.NO_KEY:
            case Authentication.EncryptedDataKeyType.BY_BIO:
                throw new Error(`Data Key type ${loginResponse.encryptedDataKeyType} decryption not implemented`)
        }

        await this.loadAccountSummary()

        let encryptedPrivateKey: Uint8Array | undefined
        let encryptedEccPrivateKey: Uint8Array | undefined
        if (this.options.kvs) {
            const encryptedPrivateKeyString = this.options.kvs.getValue(`${this._username}/private_key`)
            if (encryptedPrivateKeyString) {
                encryptedPrivateKey = platform.base64ToBytes(encryptedPrivateKeyString)
            }
            const encryptedEccPrivateKeyString = this.options.kvs.getValue(`${this._username}/ecc_private_key`)
            if (encryptedEccPrivateKeyString) {
                encryptedEccPrivateKey = platform.base64ToBytes(encryptedEccPrivateKeyString)
            }
        }
        if (!encryptedPrivateKey || !encryptedEccPrivateKey) {
            // protobuf embeds the unit8array into the prototype of this.accountSummary.keysInfo, check for length as well
            const encryptedPrivateKeyUint8 = this.accountSummary?.keysInfo?.encryptedPrivateKey || undefined
            const encryptedEccPrivateKeyUint8 = this.accountSummary?.keysInfo?.encryptedEccPrivateKey || undefined
            encryptedPrivateKey = encryptedPrivateKeyUint8?.length ? encryptedPrivateKeyUint8 : undefined
            encryptedEccPrivateKey = encryptedEccPrivateKeyUint8?.length ? encryptedEccPrivateKeyUint8 : undefined

            if (this.options.kvs) {
                if (encryptedPrivateKey) {
                    this.options.kvs.saveValue(
                        `${this._username}/private_key`,
                        platform.bytesToBase64(encryptedPrivateKey)
                    )
                }
                if (encryptedEccPrivateKey) {
                    this.options.kvs.saveValue(
                        `${this._username}/ecc_private_key`,
                        platform.bytesToBase64(encryptedEccPrivateKey)
                    )
                }
            }
        }
        if (!this.dataKey) {
            throw Error('Data Key is missing')
        }
        if (encryptedPrivateKey) {
            this.privateKey = await platform.aesCbcDecrypt(encryptedPrivateKey, this.dataKey, true)
        }
        if (encryptedEccPrivateKey?.length) {
            this.eccPrivateKey = await platform.aesGcmDecrypt(encryptedEccPrivateKey, this.dataKey)
            this.eccPublicKey = this.accountSummary?.keysInfo?.eccPublicKey || undefined
        }

        if (this.accountSummary?.clientKey) {
            this.clientKey = await platform.aesCbcDecrypt(this.accountSummary.clientKey, this.dataKey, true)
        }

        if (upgradeIterations) {
            if (password) {
                await this.upgradeLoginKdfIterations(password, this.dataKey)
            }
            this.connectRouterIfConfigured()
        }

        if (this.options.sessionStorage) {
            this.options.sessionStorage.saveSessionParameters(this.getSessionParameters())
        }

        await this.importAccountKeys()
    }

    private async upgradeLoginKdfIterations(password: KeyWrapper, dataKey: Uint8Array) {
        const sessionToken = this._sessionToken
        let authVerifier: Uint8Array
        let response: Authentication.IChangeMasterPasswordResponse
        try {
            if (dataKey.length !== 32) {
                throw new Error('Invalid data key length')
            }
            authVerifier = await createAuthVerifier(password, TARGET_LOGIN_KDF_ITERATIONS)
            const encryptionParams = await createEncryptionParams(password, dataKey, TARGET_LOGIN_KDF_ITERATIONS)
            if (this._sessionToken !== sessionToken || this.dataKey !== dataKey) {
                logger.warn('Account PBKDF2 iteration upgrade canceled because the active session changed')
                return
            }
            response = await this.executeRest(
                changeMasterPasswordMessage({ authVerifier, encryptionParams, iterationsChange: true }),
                { sensitive: true, skipRegionRedirect: true }
            )
        } catch {
            logger.warn('Signed in, but the account PBKDF2 iteration upgrade could not be confirmed')
            return
        }

        if (this._sessionToken !== sessionToken || this.dataKey !== dataKey) {
            logger.warn('Account PBKDF2 iteration upgrade completed after the active session changed')
            return
        }
        this.options.salt = authVerifier.slice(4, 20)
        this.options.iterations = TARGET_LOGIN_KDF_ITERATIONS
        if (response.encryptedSessionToken?.length) {
            this.setSessionToken(webSafe64FromBytes(response.encryptedSessionToken))
            if (this.socket?.getIsConnected()) {
                this.socket.registerLogin(this._sessionToken)
            }
        }
    }

    async loadAccountSummary() {
        this._accountSummary = await this.executeRest(
            accountSummaryMessage({
                summaryVersion: this._accountSummaryVersion,
            })
        )
    }

    setAccountSummaryVersion(version: number) {
        this._accountSummaryVersion = version
    }

    public setSessionToken(token: string) {
        this._sessionToken = token
    }

    // async executeCommand<Command extends KeeperCommand>(command: Command): Promise<Command["response"]> {
    //     if (!command.username) {
    //         command.username = this._username;
    //     }
    //     if (command instanceof AuthorizedCommand) {
    //         command.device_id = "JS Keeper API";
    //         command.session_token = this._sessionToken;
    //     }
    //     return this.endpoint.executeV2Command(command);
    // }

    async executeRest<TIn, TOut>(
        message: RestOutMessage<TOut> | RestMessage<TIn, TOut>,
        options?: ExecuteRestOptions
    ): Promise<TOut> {
        return this.endpoint.executeRest(message, this._sessionToken, options)
    }

    async executeRouterRest<TIn, TOut>(message: RestMessage<TIn, TOut> | RestOutMessage<TOut>): Promise<TOut> {
        return this.endpoint.executeRouterRest(message, this._sessionToken)
    }

    async executeRouterRestAction<TIn>(message: RestInMessage<TIn>): Promise<void> {
        return this.endpoint.executeRouterRest(message, this._sessionToken)
    }

    async executeRestCommand<Request, Response>(command: RestCommand<Request, Response>): Promise<Response> {
        if (!command.baseRequest.username) {
            command.baseRequest.username = this._username
        }
        if (command.authorization) {
            command.authorization.device_id = 'JS Keeper API'
            command.authorization.session_token = this.sessionToken
        }
        return this.endpoint.executeRestCommand(command)
    }

    async executeRestAction<TIn, TOut>(message: RestInMessage<TIn> | RestActionMessage): Promise<void> {
        return this.endpoint.executeRestAction(message, this._sessionToken)
    }

    async get(path: string) {
        return this.endpoint.get(path)
    }

    setLoginParameters(
        sessionToken: string,
        sessionTokenType?: Authentication.SessionTokenType,
        accountUid?: Uint8Array,
        connectRouter = true
    ) {
        this._sessionToken = sessionToken
        this._sessionTokenType = sessionTokenType
        this._accountUid = accountUid
        if (!this.socket) {
            throw new Error('No socket available')
        }
        if (this.socket.getIsConnected()) {
            this.socket.registerLogin(this._sessionToken)
        }
        this.socket.onOpen(() => {
            this.socket?.registerLogin(this._sessionToken)
        })
        if (connectRouter) {
            this.connectRouterIfConfigured()
        }
    }

    private connectRouterIfConfigured() {
        if (this.options.connectToRouter) {
            this.connectToRouter().catch((e) => logger.debug('Router socket connect failed', e))
        }
    }

    async registerDevice() {
        await this.endpoint.registerDevice()
    }

    onClose(callback: () => void): void {
        if (!this.socket) {
            throw new Error('No socket available')
        }
        this.socket.onClose(callback)
    }

    onError(callback: () => void): void {
        if (!this.socket) {
            throw new Error('No socket available')
        }
        this.socket.onError(callback)
    }

    onPushMessage(callback: (data: any) => void): void {
        if (!this.socket) {
            throw new Error('No socket available')
        }
        this.socket.onPushMessage(callback)
    }

    onCloseMessage(callback: (data: any) => void): void {
        if (!this.socket) {
            throw new Error('No socket available')
        }
        this.socket.onCloseMessage(callback)
    }

    async getPushMessage(): Promise<any> {
        if (!this.socket) {
            throw new Error('No socket available')
        }
        const pushMessage = await this.socket.getPushMessage()
        const wssClientResponse = await this.endpoint.decryptPushMessage(pushMessage)
        logger.debug(wssClientResponse.message)
        return JSON.parse(wssClientResponse.message)
    }

    // we need to not include rsa keys at all when ecOnly is true
    private async createUserRequest(dataKey: Uint8Array, ecOnly?: boolean): Promise<Authentication.ICreateUserRequest> {
        if (ecOnly) {
            return this.createUserRequestECOnly(dataKey)
        } else {
            return this.createUserRequestRSAIncluded(dataKey)
        }
    }

    private async createUserRequestRSAIncluded(dataKey: Uint8Array): Promise<Authentication.ICreateUserRequest> {
        const rsaKeys = await platform.generateRSAKeyPair()
        const rsaEncryptedPrivateKey = await platform.aesCbcEncrypt(rsaKeys.privateKey, dataKey, true)

        const ecKeys = await platform.generateECKeyPair()
        const eccEncryptedPrivateKey = await platform.aesGcmEncrypt(ecKeys.privateKey, dataKey)

        const encryptedClientKey = await platform.aesCbcEncrypt(generateEncryptionKey(), dataKey, true)

        return {
            rsaPublicKey: rsaKeys.publicKey,
            rsaEncryptedPrivateKey: rsaEncryptedPrivateKey,
            eccPublicKey: ecKeys.publicKey,
            eccEncryptedPrivateKey: eccEncryptedPrivateKey,
            encryptedDeviceToken: this.options.deviceConfig.deviceToken,
            encryptedClientKey: encryptedClientKey,
            clientVersion: this.options.clientVersion,
        }
    }

    private async createUserRequestECOnly(dataKey: Uint8Array): Promise<Authentication.ICreateUserRequest> {
        const ecKeys = await platform.generateECKeyPair()
        const eccEncryptedPrivateKey = await platform.aesGcmEncrypt(ecKeys.privateKey, dataKey)

        const encryptedClientKey = await platform.aesCbcEncrypt(generateEncryptionKey(), dataKey, true)

        return {
            eccPublicKey: ecKeys.publicKey,
            eccEncryptedPrivateKey: eccEncryptedPrivateKey,
            encryptedDeviceToken: this.options.deviceConfig.deviceToken,
            encryptedClientKey: encryptedClientKey,
            clientVersion: this.options.clientVersion,
        }
    }

    public async createUser(username: string, password: KeyWrapper, ecOnly?: boolean) {
        const iterations = 100000
        const dataKey = generateEncryptionKey()
        const authVerifier = await createAuthVerifier(password, iterations)
        const encryptionParams = await createEncryptionParams(password, dataKey, iterations)
        const request = await this.createUserRequest(dataKey, ecOnly)
        const regUserMsg = requestCreateUserMessage(
            {
                ...request,
                username: username,
                authVerifier: authVerifier,
                encryptionParams: encryptionParams,
            },
            false
        )
        await this.executeRestAction(regUserMsg)
    }

    private async createSsoUser(loginToken: Uint8Array, ecOnly?: boolean) {
        if (!this.options.deviceConfig.publicKey) {
            throw Error('Public key is missing')
        }
        const dataKey = generateEncryptionKey()
        const encryptedDeviceDataKey = await platform.publicEncryptEC(dataKey, this.options.deviceConfig.publicKey)
        const request = await this.createUserRequest(dataKey, ecOnly)
        const regUserMsg = requestCreateUserMessage(
            {
                ...request,
                username: this._username,
                encryptedLoginToken: loginToken,
                encryptedDeviceDataKey: encryptedDeviceDataKey,
            },
            true
        )
        await this.executeRestAction(regUserMsg)
    }

    public async getEnterprisePublicKeys() {
        const resp = await this.executeRest(getEnterprisePublicKeyMessage())
        if (resp.enterpriseECCPublicKey) {
            this.enterpriseEccPublicKey = resp.enterpriseECCPublicKey
        }
        if (resp.enterprisePublicKey) {
            this.enterprisePublicKey = resp.enterprisePublicKey
        }
    }

    public getKeys(ecOnly?: boolean): EncryptionKeys {
        if (ecOnly) {
            if (!this.dataKey || !this.eccPrivateKey) {
                throw Error('Encryption keys are missing')
            }

            if (this.privateKey) {
                return {
                    dataKey: this.dataKey,
                    privateKey: this.privateKey,
                    eccPrivateKey: this.eccPrivateKey,
                }
            } else {
                return {
                    dataKey: this.dataKey,
                    eccPrivateKey: this.eccPrivateKey,
                }
            }
        } else {
            if (!this.dataKey || !this.privateKey || !this.eccPrivateKey) {
                throw Error('Encryption keys are missing')
            }
            return {
                dataKey: this.dataKey,
                privateKey: this.privateKey,
                eccPrivateKey: this.eccPrivateKey,
            }
        }
    }

    public setPrimaryUsername(username: string) {
        this._username = username
    }
}

const iterationsToBytes = (iterations: number): Uint8Array => {
    const iterationBytes = new ArrayBuffer(4)
    new DataView(iterationBytes).setUint32(0, iterations)
    const bytes = new Uint8Array(iterationBytes)
    bytes[0] = 1 // version
    return bytes
}

export async function createAuthVerifier(password: KeyWrapper, iterations: number): Promise<Uint8Array> {
    const salt = platform.getRandomBytes(16)
    const authHashKey = await platform.deriveKey(password, salt, iterations)
    return Uint8Array.of(...iterationsToBytes(iterations), ...salt, ...authHashKey)
}

export async function createEncryptionParams(
    password: KeyWrapper,
    dataKey: Uint8Array,
    iterations: number
): Promise<Uint8Array> {
    const salt = platform.getRandomBytes(16)
    const authHashKey = await platform.deriveKey(password, salt, iterations)
    const doubledDataKey = Uint8Array.of(...dataKey, ...dataKey)
    const encryptedDoubledKey = await platform.aesCbcEncrypt(doubledDataKey, authHashKey, false)
    return Uint8Array.of(...iterationsToBytes(iterations), ...salt, ...encryptedDoubledKey)
}

async function decryptEncryptionParamsString(password: KeyWrapper, encryptionParams: string): Promise<Uint8Array> {
    return decryptEncryptionParams(password, platform.base64ToBytes(normal64(encryptionParams)))
}

export async function decryptEncryptionParams(password: KeyWrapper, encryptionParams: Uint8Array): Promise<Uint8Array> {
    let corruptedEncryptionParametersMessage = 'Corrupted encryption parameters'
    if (encryptionParams[0] !== 1) throw new Error(corruptedEncryptionParametersMessage)
    let iterations = (encryptionParams[1] << 16) + (encryptionParams[2] << 8) + encryptionParams[3]
    let saltBytes = encryptionParams.subarray(4, 20)
    let masterKey = await platform.deriveKey(password, saltBytes, iterations)
    let encryptedDoubledDataKey = encryptionParams.subarray(20)
    let doubledDataKey = await platform.aesCbcDecrypt(encryptedDoubledDataKey, masterKey, false)
    for (let i = 0; i < 32; i++) {
        if (doubledDataKey[i] !== doubledDataKey[i + 32]) {
            throw new Error(corruptedEncryptionParametersMessage)
        }
    }
    return doubledDataKey.slice(0, 32)
}

function chooseErrorMessage(loginState: Authentication.LoginState) {
    switch (loginState) {
        case Authentication.LoginState.ACCOUNT_LOCKED:
            return 'account_locked'
        case Authentication.LoginState.DEVICE_ACCOUNT_LOCKED:
            return 'device_account_locked'
        case Authentication.LoginState.DEVICE_LOCKED:
            return 'device_locked'
        case Authentication.LoginState.INVALID_LOGINSTATE:
            return 'invalid_loginstate'
    }
}

const hasYubikeyChannel = (channels: Authentication.ITwoFactorChannelInfo[]): boolean =>
    !!channels.find(
        ({ challenge, channelType }) =>
            challenge &&
            (channelType === Authentication.TwoFactorChannelType.TWO_FA_CT_U2F ||
                channelType === Authentication.TwoFactorChannelType.TWO_FA_CT_WEBAUTHN)
    )
