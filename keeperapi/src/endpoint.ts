import { KeeperError } from './configuration'
import { Authentication, Push, Router, SsoCloud } from './proto'
import { platform } from './platform'
import {
    formatTimeDiff,
    generateTransmissionKey,
    generateHpkeTransmissionKey,
    getKeeperRouterUrl,
    parseRouterUrl,
    getKeeperUrl,
    isTwoFactorResultCode,
    normal64Bytes,
    webSafe64FromBytes,
} from './utils'
import { getMlKemVariantByKeyLength } from './qrc'
import { logger, isLevelEnabled, formatProto } from './log'
import {
    RestMessage,
    RestInMessage,
    RestOutMessage,
    RestActionMessage,
    deviceMessage,
    preLoginMessage,
    registerDeviceMessage,
    registerDeviceInRegionMessage,
    updateDeviceMessage,
} from './restMessages'
import { ClientConfigurationInternal, ServerPublicKey, TransmissionKey } from './configuration'
import ApiRequestPayload = Authentication.ApiRequestPayload
import ApiRequest = Authentication.ApiRequest
import IDeviceResponse = Authentication.IDeviceResponse
import IPreLoginResponse = Authentication.IPreLoginResponse
import WssClientResponse = Push.WssClientResponse
import WssConnectionRequest = Push.WssConnectionRequest
import SsoCloudResponse = SsoCloud.SsoCloudResponse
import { KeeperHttpResponse, RestCommand } from './commands'
import { AllowedEcKeyIds, AllowedMlKemKeyIds, isAllowedEcKeyId, isAllowedMlKemKeyId } from './transmissionKeys'

export type SelfManagedErrorCode =
    | 'server_redirect_refused'
    | 'server_key_changed'
    | 'server_unreachable'
    | 'server_key_invalid'
    | 'fingerprint_mismatch'

const SELF_MANAGED_TEXT: Record<SelfManagedErrorCode, (host?: string) => string> = {
    server_redirect_refused: () =>
        "Your organization's Keeper server asked this app to use another server. The app does not follow it. Contact your administrator.",
    server_key_changed: () => 'The server key changed. Contact your administrator.',
    server_unreachable: (host) => `Cannot connect to ${host}. Check your network, then try again.`,
    server_key_invalid: () => 'The server sent a key that this app cannot use. Contact your administrator.',
    fingerprint_mismatch: () =>
        'The server key does not match the key that your administrator set. Contact your administrator.',
}

/** Error of a self-managed server. Callers match `code`, not the text. `detail` holds diagnostic data. */
export class SelfManagedError extends Error {
    constructor(
        public readonly code: SelfManagedErrorCode,
        public readonly detail?: Record<string, unknown>,
        host?: string
    ) {
        super(
            code === 'server_key_changed' && typeof detail?.fingerprint === 'string'
                ? `The server key changed. Confirm the new fingerprint: ${detail.fingerprint}`
                : SELF_MANAGED_TEXT[code](host)
        )
        this.name = 'SelfManagedError'
    }
}

export type ExecuteRestOptions = {
    skipRegionRedirect?: boolean
    /** Log only request and response metadata, not bodies. */
    sensitive?: boolean
}

export class KeeperEndpoint {
    private _transmissionKey?: TransmissionKey
    private locale?: string
    public deviceToken?: Uint8Array | null
    public clientVersion

    private onsitePrivateKey: Uint8Array | null = null
    private onsitePublicKey: Uint8Array | null = null

    private useHpkeForTransmissionKey: boolean = false

    constructor(private options: ClientConfigurationInternal) {
        if (options.deviceToken) {
            this.deviceToken = options.deviceToken
        }
        if (options.locale) {
            this.locale = options.locale
        }
        // The HPKE flag is fixed here. A change after register_device gives a 500 error.
        // A self-managed server uses QRC only with its own ML-KEM key. The cached cloud flag does not apply.
        const useQrc = options.serverPublicKey
            ? !!options.serverPublicKey.mlKemKey
            : options.deviceConfig.useHpkeTransmission !== false
        if (options.useHpkeForTransmissionKey && useQrc) {
            this.useHpkeForTransmissionKey = true
        }
    }

    async getTransmissionKey(): Promise<TransmissionKey> {
        const custom = this.options.serverPublicKey
        if (custom) {
            if (!this._transmissionKey) {
                const key = platform.getRandomBytes(32)
                this._transmissionKey = {
                    ecKeyId: custom.id,
                    key,
                    ecEncryptedKey: await platform.publicEncryptEC(key, custom.key),
                    mlKemKeyId: custom.mlKemId ?? 0, // 0: the key has no ML-KEM key
                    serverEcPublicKey: custom.key,
                    serverMlKemPublicKey: custom.mlKemKey,
                }
            }
            return this._transmissionKey
        }
        const DEFAULT_PROD_EC_KEY_ID = 10
        const DEFAULT_PROD_ML_KEM_KEY_ID = 136
        const deviceConfigTransmissionKeyId = this.options.deviceConfig.transmissionKeyId || DEFAULT_PROD_EC_KEY_ID
        const deviceConfigMlKemKeyId = this.options.deviceConfig.mlKemPublicKeyId || DEFAULT_PROD_ML_KEM_KEY_ID
        if (
            !this._transmissionKey &&
            isAllowedEcKeyId(deviceConfigTransmissionKeyId) &&
            isAllowedMlKemKeyId(deviceConfigMlKemKeyId)
        ) {
            this._transmissionKey = await generateTransmissionKey(deviceConfigTransmissionKeyId, deviceConfigMlKemKeyId)
        } else if (!this._transmissionKey) {
            this._transmissionKey = await generateTransmissionKey(DEFAULT_PROD_EC_KEY_ID, DEFAULT_PROD_ML_KEM_KEY_ID)
        }

        return this._transmissionKey
    }

    getUrl(forPath: string): string {
        return getKeeperUrl(this.options.host, forPath)
    }

    async getDeviceToken(): Promise<IDeviceResponse> {
        return this.executeRest(
            deviceMessage({
                clientVersion: this.clientVersion,
                deviceName: 'JS Keeper API',
            })
        )
    }

    async getPreLogin(username: string): Promise<IPreLoginResponse> {
        if (!this.deviceToken) {
            logger.debug('Obtaining device token...')
            let deviceResponse = await this.getDeviceToken()
            if (!deviceResponse.encryptedDeviceToken) {
                throw Error(`Device token was not created. Status: ${deviceResponse.status}`)
            }
            this.deviceToken = deviceResponse.encryptedDeviceToken
            if (this.options.onDeviceToken) {
                this.options.onDeviceToken(this.deviceToken)
            }
        }

        while (true) {
            try {
                return await this.executeRest(
                    preLoginMessage({
                        authRequest: {
                            clientVersion: this.clientVersion,
                            username: username,
                            encryptedDeviceToken: this.deviceToken,
                        },
                        loginType: Authentication.LoginType.NORMAL,
                    })
                )
            } catch (e) {
                if (!(e instanceof Error)) throw e
                let errorObj = JSON.parse(e.message)
                if (errorObj.error === 'region_redirect') {
                    if (this.options.serverPublicKey) throw new SelfManagedError('server_redirect_refused')
                    this.options.host = errorObj.region_host
                    logger.debug(`Redirecting to ${this.options.host}`)
                } else {
                    throw e
                }
            }
        }
    }

    async registerDevice() {
        // Case 1 new device, no edt no keys - call registration with pub key
        // Case 2 existing device on 14, edt but no keys - call device update
        // Case 3 existing device on 15+, has edt and keys - skip registration

        const deviceConfig = this.options.deviceConfig

        if (deviceConfig.deviceToken && deviceConfig.privateKey && deviceConfig.publicKey) {
            // Case 1
            return
        }

        const ecdh = await platform.generateECKeyPair()
        deviceConfig.publicKey = ecdh.publicKey
        deviceConfig.privateKey = ecdh.privateKey
        if (deviceConfig.deviceToken) {
            const devUpdMsg = updateDeviceMessage({
                encryptedDeviceToken: deviceConfig.deviceToken,
                clientVersion: this.options.clientVersion,
                deviceName: deviceConfig.deviceName,
                devicePublicKey: deviceConfig.publicKey,
            })
            await this.executeRestAction(devUpdMsg)
        } else {
            const devRegMsg = registerDeviceMessage({
                clientVersion: this.options.clientVersion,
                deviceName: deviceConfig.deviceName,
                devicePublicKey: deviceConfig.publicKey,
            })
            const devRegResp = await this.executeRest(devRegMsg)
            if (!devRegResp.encryptedDeviceToken) {
                throw Error('Device token was not created')
            }
            deviceConfig.deviceToken = devRegResp.encryptedDeviceToken
        }
        if (this.options.onDeviceConfig) {
            await this.options.onDeviceConfig(deviceConfig, this.options.host)
        }
    }

    async executeRest<TIn, TOut>(
        message: RestOutMessage<TOut> | RestMessage<TIn, TOut>,
        sessionToken?: string,
        options?: ExecuteRestOptions
    ): Promise<TOut> {
        // @ts-ignore
        return this.executeRestInternal(message, sessionToken, options)
    }

    async executeRestAction<TIn>(
        message: RestInMessage<TIn> | RestActionMessage,
        sessionToken?: string
    ): Promise<void> {
        return this.executeRestInternal(message, sessionToken)
    }

    /**
     * Executes a request against the PAM router endpoint.
     * @see {@link https://keeper.atlassian.net/wiki/spaces/KA/pages/2925920257/Router+APIs}
     */
    async executeRouterRest<TIn, TOut>(
        message: RestMessage<TIn, TOut> | RestOutMessage<TOut>,
        sessionToken: string
    ): Promise<TOut>
    async executeRouterRest<TIn>(message: RestInMessage<TIn>, sessionToken: string): Promise<void>
    async executeRouterRest<TOut>(message: RestOutMessage<TOut>, sessionToken: string): Promise<TOut>
    async executeRouterRest<TIn, TOut>(
        message: RestMessage<TIn, TOut> | RestOutMessage<TOut> | RestInMessage<TIn>,
        sessionToken: string
    ): Promise<TOut | void> {
        const transmissionKey = await this.getTransmissionKey()
        const sessionTokenBytes = normal64Bytes(sessionToken)
        const encryptedSessionToken = await platform.aesGcmEncrypt(sessionTokenBytes, transmissionKey.key)
        const payload = 'toBytes' in message ? message.toBytes() : new Uint8Array()
        const encryptedPayload = await platform.aesGcmEncrypt(payload, transmissionKey.key)
        const headers = {
            TransmissionKey: platform.bytesToBase64(transmissionKey.ecEncryptedKey),
            Authorization: `KeeperUser ${platform.bytesToBase64(encryptedSessionToken)}`,
        }
        const url = getKeeperRouterUrl(
            this.options.host,
            message.path,
            !!this.options.serverPublicKey,
            this.options.serverPublicKey?.routerUrl
        )
        const requestId = url.substring(url.lastIndexOf('/') + 1)
        if (isLevelEnabled('debug')) {
            logger.debug(...formatProto(`→ ${url}`, (message as { data?: unknown }).data))
        }
        const startTime = Date.now()
        const response = await platform.post(url, encryptedPayload, headers)
        if (!response.data || response.data.length === 0) {
            if ('fromBytes' in message) throw new Error(`Empty response from router for ${message.path}`)
            return
        }
        if (response.statusCode !== 200) {
            logger.debug(`← ${requestId} Response code:`, response.statusCode)
            let text: string | undefined
            let json: KeeperError | undefined
            try {
                text = platform.bytesToString(response.data)
                json = JSON.parse(text) as KeeperError
            } catch {}
            if (json) throw json
            if (text) throw new Error(text)
        }
        const routerResponse = Router.RouterResponse.decode(response.data)
        if (!routerResponse.encryptedPayload || routerResponse.encryptedPayload.length === 0) {
            throw {
                response_code: routerResponse.responseCode,
                path: message.path,
                message: routerResponse.errorMessage,
            } as KeeperError
        }
        const decryptedPayload = await platform.aesGcmDecrypt(routerResponse.encryptedPayload, transmissionKey.key)
        if (!('fromBytes' in message)) return
        const result = message.fromBytes(decryptedPayload)
        if (isLevelEnabled('debug')) {
            logger.debug(...formatProto(`← ${requestId} ${formatTimeDiff(new Date(Date.now() - startTime))}s`, result))
        }
        return result
    }

    private async executeRestInternal<TIn, TOut>(
        message: RestInMessage<TIn> | RestOutMessage<TOut> | RestMessage<TIn, TOut> | RestActionMessage,
        sessionToken?: string,
        options?: ExecuteRestOptions
    ): Promise<TOut | void> {
        this._transmissionKey = await this.getTransmissionKey()
        let serverKeyRefetched = false
        let qrcFallbackUsed = false
        while (true) {
            const payload = 'toBytes' in message ? message.toBytes() : new Uint8Array()
            const apiVersion = message.apiVersion || 0

            const request = await prepareApiRequest({
                payload,
                transmissionKey: this._transmissionKey,
                sessionToken,
                locale: this.locale,
                apiVersion,
                useHpkeForTransmissionKey: this.isQrcActive(),
            })
            const qrcSent = this.isQrcActive()
            const url = this.getUrl(message.path)
            const requestId = url.substring(url.lastIndexOf('/') + 1)
            const startTime = Date.now()
            const sensitiveEndpoint = options?.sensitive ? message.path.split(/[?#]/, 1)[0] : undefined
            if (sensitiveEndpoint !== undefined) {
                if (isLevelEnabled('debug')) {
                    logger.debug(`→ POST ${sensitiveEndpoint} at ${new Date(startTime).toISOString()}`)
                }
            } else if (isLevelEnabled('debug')) {
                logger.debug(...formatProto(`→ ${url}`, (message as { data?: unknown }).data))
            }
            const response = await platform.post(url, request)
            if (sensitiveEndpoint !== undefined) {
                logger.debug(`← POST ${sensitiveEndpoint} HTTP ${response.statusCode} (${Date.now() - startTime}ms)`)
            }
            if (!response.data || (response.data.length === 0 && response.statusCode === 200)) {
                if ('fromBytes' in message) {
                    throw Error(`Missing expected a response for ${message.path}`)
                }
                if (!options?.sensitive) {
                    logger.debug(`← ${requestId} ${formatTimeDiff(new Date(Date.now() - startTime))}s`)
                }
                return
            }
            if (!options?.sensitive && response.statusCode != 200) {
                logger.debug(`← ${requestId} Response code:`, response.statusCode)
            }
            try {
                const decrypted = await platform.aesGcmDecrypt(response.data, this._transmissionKey.key)
                const elapsed = formatTimeDiff(new Date(Date.now() - startTime))
                if ('fromBytes' in message) {
                    const result = message.fromBytes(decrypted)
                    if (!options?.sensitive && isLevelEnabled('debug')) {
                        logger.debug(...formatProto(`← ${requestId} ${elapsed}s`, result))
                    }
                    return result
                }
                if (!options?.sensitive) {
                    logger.debug(`← ${requestId} ${elapsed}s`)
                }
                return
            } catch {
                const errorMessage = platform.bytesToString(response.data.slice(0, 1000))
                let customKeyError: Error | undefined
                try {
                    const errorObj: KeeperError = JSON.parse(errorMessage)
                    switch (errorObj.error) {
                        case 'key':
                            if (this.options.serverPublicKey) {
                                // Refetch the key once. Without a pinned fingerprint the key is adopted and the request is retried.
                                if (!serverKeyRefetched) {
                                    serverKeyRefetched = true
                                    try {
                                        const oldKey = this.options.serverPublicKey
                                        const found = await discoverServerPublicKey(this.options.host)
                                        if (
                                            oldKey.fingerprint &&
                                            (found.id !== oldKey.id || found.fingerprint !== oldKey.fingerprint)
                                        ) {
                                            // A pinned key is never replaced here. The caller shows the new fingerprint and confirms it.
                                            customKeyError = new SelfManagedError('server_key_changed', {
                                                key_id: errorObj.key_id,
                                                keyId: found.id,
                                                fingerprint: found.fingerprint,
                                            })
                                            break
                                        }
                                        // The fingerprint covers the EC key only. A pinned key adopts a changed ML-KEM key.
                                        if (!oldKey.fingerprint || !isSameServerKey(oldKey, found)) {
                                            await this.useServerPublicKey(found)
                                            // The same key after a QRC request: send EC only, once.
                                            if (qrcSent && isSameServerKey(oldKey, found)) {
                                                this.useHpkeForTransmissionKey = false
                                            }
                                            continue
                                        }
                                    } catch {}
                                }
                                if (qrcSent && !qrcFallbackUsed) {
                                    // The server may not accept QRC. Send EC only, once.
                                    qrcFallbackUsed = true
                                    this.useHpkeForTransmissionKey = false
                                    continue
                                }
                                customKeyError = new SelfManagedError('server_key_changed', { key_id: errorObj.key_id })
                                break
                            }
                            let newEcKeyId: AllowedEcKeyIds
                            let newMlKemKeyId: AllowedMlKemKeyIds
                            let disableHpke = false

                            if (errorObj.qrc_ec_key_id && errorObj.key_id && isAllowedEcKeyId(errorObj.qrc_ec_key_id)) {
                                // Server provided both EC and ML-KEM key IDs (HPKE mode)
                                newEcKeyId = errorObj.qrc_ec_key_id
                                newMlKemKeyId = errorObj.key_id as AllowedMlKemKeyIds
                                disableHpke = !isAllowedMlKemKeyId(errorObj.key_id) // disable if unknown ML-KEM key
                            } else if (errorObj.key_id && isAllowedEcKeyId(errorObj.key_id) && this._transmissionKey) {
                                // Server provided only EC key ID (non-HPKE mode or fallback)
                                newEcKeyId = errorObj.key_id
                                newMlKemKeyId = this._transmissionKey.mlKemKeyId as AllowedMlKemKeyIds // keep current ML-KEM key id
                                if (this.useHpkeForTransmissionKey) {
                                    // If we tried HPKE but server only provided EC key, disable HPKE
                                    disableHpke = true
                                }
                            } else {
                                throw new Error(`Invalid key rotation request: ${errorMessage}`)
                            }

                            // Disable HPKE if server doesn't support it or provided unknown ML-KEM key
                            if (disableHpke) {
                                this.useHpkeForTransmissionKey = false
                                this.options.deviceConfig.useHpkeTransmission = false
                                if (this.options.onDeviceConfig) {
                                    await this.options.onDeviceConfig(this.options.deviceConfig, this.options.host)
                                }
                            }

                            await this.updateTransmissionKey(newEcKeyId, newMlKemKeyId)
                            continue
                        case 'region_redirect':
                            if (this.options.serverPublicKey) {
                                customKeyError = new SelfManagedError('server_redirect_refused')
                                break
                            }
                            if (options?.skipRegionRedirect) {
                                throw new Error('region_redirect')
                            }
                            this.options.host = errorObj.region_host!
                            if (this.options.onRegionChanged) {
                                await this.options.onRegionChanged(this.options.host)
                            }
                            continue
                        case 'device_not_registered': {
                            if (this.options.deviceConfig.deviceToken) {
                                await this.executeRestInternal(
                                    registerDeviceInRegionMessage({
                                        clientVersion: this.options.clientVersion,
                                        deviceName: this.options.deviceConfig.deviceName,
                                        devicePublicKey: this.options.deviceConfig.publicKey,
                                        encryptedDeviceToken: this.options.deviceConfig.deviceToken,
                                    })
                                )
                                continue
                            }
                        }
                    }
                    if (this.options.onCommandFailure) {
                        // A self-managed key error reports its own text, not the raw server body ("key").
                        this.options.onCommandFailure({
                            ...errorObj,
                            ...(customKeyError ? { message: customKeyError.message } : {}),
                            ...{ path: message.path },
                        })
                    }
                } catch {}
                throw customKeyError ?? new Error(errorMessage)
            }
        }
    }

    async executeRestCommand<Request, Response>(command: RestCommand<Request, Response>): Promise<Response> {
        this._transmissionKey = await this.getTransmissionKey()
        command.baseRequest.client_version = this.clientVersion
        const payload = {
            ...command.baseRequest,
            ...command.authorization,
            ...command.request,
        }
        const requestBytes = await this.prepareRequest(payload)
        const response = await platform.post(this.getUrl('vault/execute_v2_command'), requestBytes)
        let decrypted
        try {
            decrypted = await platform.aesGcmDecrypt(response.data, this._transmissionKey.key)
        } catch (e) {
            const error = platform.bytesToString(response.data)
            throw `Unable to decrypt response: ${error}`
        }
        const json = JSON.parse(platform.bytesToString(decrypted))
        if (json.result !== 'success' && !isTwoFactorResultCode(json.result_code)) {
            throw json
        }
        return json as Response
    }

    async get(path: string): Promise<KeeperHttpResponse> {
        return platform.get(this.getUrl(path), {})
    }

    public async updateTransmissionKey(ecKeyId: AllowedEcKeyIds, mlKemKeyId: AllowedMlKemKeyIds) {
        this._transmissionKey = await generateTransmissionKey(ecKeyId, mlKemKeyId)

        this.options.deviceConfig.transmissionKeyId = ecKeyId
        this.options.deviceConfig.mlKemPublicKeyId = mlKemKeyId
        if (this.options.onDeviceConfig) {
            await this.options.onDeviceConfig(this.options.deviceConfig, this.options.host)
        }
    }

    public async prepareRequest(
        payload: Uint8Array | unknown,
        sessionToken?: string,
        apiVersion?: number
    ): Promise<Uint8Array> {
        this._transmissionKey = await this.getTransmissionKey()
        return prepareApiRequest({
            payload,
            transmissionKey: this._transmissionKey,
            sessionToken,
            locale: this.locale,
            apiVersion,
            useHpkeForTransmissionKey: this.isQrcActive(),
        })
    }

    private async useServerPublicKey(key: ServerPublicKey) {
        this.options.serverPublicKey = key
        this._transmissionKey = undefined
        this._transmissionKey = await this.getTransmissionKey()
    }

    // QRC applies when the HPKE flag is set. A self-managed server also needs its own ML-KEM key.
    private isQrcActive(): boolean {
        const custom = this.options.serverPublicKey
        return this.useHpkeForTransmissionKey && (!custom || !!custom.mlKemKey)
    }

    async decryptPushMessage(pushMessageData: Uint8Array): Promise<WssClientResponse> {
        this._transmissionKey = await this.getTransmissionKey()
        const decryptedPushMessage = await platform.aesGcmDecrypt(pushMessageData, this._transmissionKey.key)
        return WssClientResponse.decode(decryptedPushMessage)
    }

    // Builds the KRouter user-socket URL. Browsers can't set custom WebSocket
    // headers, so the same `keeper-user` credentials that `executeRouterRest`
    // sends as `Authorization` / `TransmissionKey` headers are passed as URL-safe
    // query parameters instead — KRouter's auth provider falls back to query
    // parameters and un-url-safes them (see KeeperAuthenticationProvider.kt).
    async getRouterConnectionUrl(sessionToken: string): Promise<string> {
        const transmissionKey = await this.getTransmissionKey()
        const sessionTokenBytes = normal64Bytes(sessionToken)
        const encryptedSessionToken = await platform.aesGcmEncrypt(sessionTokenBytes, transmissionKey.key)
        const authorization = `KeeperUser ${webSafe64FromBytes(encryptedSessionToken)}`
        const transmissionKeyParam = webSafe64FromBytes(transmissionKey.ecEncryptedKey)
        const httpUrl = getKeeperRouterUrl(
            this.options.host,
            'api/user/client',
            !!this.options.serverPublicKey,
            this.options.serverPublicKey?.routerUrl
        )
        const wssUrl = httpUrl.replace(/^http/, 'ws')
        return (
            `${wssUrl}?Authorization=${encodeURIComponent(authorization)}` +
            `&TransmissionKey=${encodeURIComponent(transmissionKeyParam)}`
        )
    }

    async getPushConnectionRequest(messageSessionUid: Uint8Array) {
        this._transmissionKey = await this.getTransmissionKey()
        return getPushConnectionRequest(
            messageSessionUid,
            this._transmissionKey,
            this.options.deviceConfig.deviceToken,
            this.locale
        )
    }

    public async prepareSsoPayload(
        messageSessionUid: Uint8Array,
        username: string = '',
        idpSessionId = ''
    ): Promise<string> {
        this._transmissionKey = await this.getTransmissionKey()
        const payload: SsoCloud.ISsoCloudRequest = {
            embedded: true,
            clientVersion: this.clientVersion,
            dest: 'vault',
            forceLogin: false,
            messageSessionUid: messageSessionUid,
            idpSessionId: idpSessionId,
            username: username,
        }
        const request = await prepareApiRequest({
            payload: SsoCloud.SsoCloudRequest.encode(payload).finish(),
            transmissionKey: this._transmissionKey,
            locale: this.locale,
            useHpkeForTransmissionKey: this.useHpkeForTransmissionKey,
        })
        return webSafe64FromBytes(request)
    }

    public async decryptCloudSsoResponse(token: string): Promise<SsoCloudResponse> {
        this._transmissionKey = await this.getTransmissionKey()
        return decryptCloudSsoResponse(token, this._transmissionKey.key)
    }

    public async getOnsitePublicKey(ecOnly: boolean): Promise<string> {
        if (!this.onsitePublicKey || !this.onsitePrivateKey) {
            if (ecOnly) {
                const { privateKey, publicKey } = await platform.generateECKeyPair()

                this.onsitePrivateKey = privateKey
                this.onsitePublicKey = publicKey
            } else {
                const { privateKey, publicKey } = await platform.generateRSAKeyPair()

                this.onsitePrivateKey = privateKey
                this.onsitePublicKey = publicKey
            }
        }

        return webSafe64FromBytes(this.onsitePublicKey)
    }

    public decryptOnsiteSsoPassword(password: string): string {
        const encryptedPasswordBytes = normal64Bytes(password)
        if (!this.onsitePrivateKey) {
            throw Error('onsitePrivateKey is missing')
        }
        const decryptedPassword = platform.privateDecrypt(encryptedPasswordBytes, this.onsitePrivateKey)
        return platform.bytesToString(decryptedPassword)
    }
}

export async function getPushConnectionRequest(
    messageSessionUid: Uint8Array,
    transmissionKey: TransmissionKey,
    encryptedDeviceToken?: Uint8Array,
    locale?: string
) {
    const connectionRequest = WssConnectionRequest.create({
        messageSessionUid: messageSessionUid,
        encryptedDeviceToken: encryptedDeviceToken,
        deviceTimeStamp: new Date().getTime(),
    })
    const connectionRequestBytes = WssConnectionRequest.encode(connectionRequest).finish()
    const apiRequest = await prepareApiRequest({
        payload: connectionRequestBytes,
        transmissionKey,
        locale,
        useHpkeForTransmissionKey: false, // HPKE not currently supported for push
    })
    return webSafe64FromBytes(apiRequest)
}

type PrepareApiRequestParams = {
    payload: Uint8Array | unknown
    transmissionKey: TransmissionKey
    sessionToken?: string
    locale?: string
    apiVersion?: number
    useHpkeForTransmissionKey?: boolean
}

export async function prepareApiRequest({
    payload,
    transmissionKey,
    sessionToken,
    locale,
    apiVersion,
    useHpkeForTransmissionKey,
}: PrepareApiRequestParams): Promise<Uint8Array> {
    const requestPayload = ApiRequestPayload.create()
    if (payload) {
        requestPayload.payload =
            payload instanceof Uint8Array ? payload : platform.stringToBytes(JSON.stringify(payload))
    }
    if (sessionToken) {
        requestPayload.encryptedSessionToken = normal64Bytes(sessionToken)
    }
    requestPayload.apiVersion = apiVersion || 0
    const requestPayloadBytes = ApiRequestPayload.encode(requestPayload).finish()
    const encryptedRequestPayload = await platform.aesGcmEncrypt(requestPayloadBytes, transmissionKey.key)
    let apiRequest: Authentication.IApiRequest

    if (useHpkeForTransmissionKey) {
        const hpkeTransmissionKey = await generateHpkeTransmissionKey(
            transmissionKey,
            true // use optional data
        )
        apiRequest = ApiRequest.create({
            qrcMessageKey: hpkeTransmissionKey.qrcMessageKey,
            encryptedPayload: encryptedRequestPayload,
            publicKeyId: hpkeTransmissionKey.mlKemKeyId,
            encryptedTransmissionKey: hpkeTransmissionKey.optionalData || null,
            locale: locale || 'en_US',
        })
    } else {
        apiRequest = ApiRequest.create({
            encryptedTransmissionKey: transmissionKey.ecEncryptedKey,
            encryptedPayload: encryptedRequestPayload,
            publicKeyId: transmissionKey.ecKeyId,
            locale: locale || 'en_US',
        })
    }

    return ApiRequest.encode(apiRequest).finish()
}

export async function decryptCloudSsoResponse(cloudResponseToken: string, key: Uint8Array): Promise<SsoCloudResponse> {
    const decryptedData = await platform.aesGcmDecrypt(normal64Bytes(cloudResponseToken), key)
    return SsoCloudResponse.decode(decryptedData)
}

function isSameServerKey(a: ServerPublicKey, b: ServerPublicKey): boolean {
    const same = (x?: Uint8Array, y?: Uint8Array) =>
        (!x && !y) || (!!x && !!y && x.length === y.length && x.every((v, i) => v === y[i]))
    return a.id === b.id && a.mlKemId === b.mlKemId && same(a.key, b.key) && same(a.mlKemKey, b.mlKemKey)
}

/**
 * Reads the optional ML-KEM key of a server key reply. A missing or invalid key leaves the EC key alone.
 */
function parseMlKemKey(body: any): Pick<ServerPublicKey, 'mlKemId' | 'mlKemKey'> {
    if (body.mlKemPublicKeyId === undefined && body.mlKemPublicKey === undefined) return {}
    try {
        const id = body.mlKemPublicKeyId
        if (typeof id !== 'number' || !Number.isInteger(id) || id < 100 || typeof body.mlKemPublicKey !== 'string') {
            throw new Error('mlKemPublicKeyId must be an integer of 100 or more, and mlKemPublicKey must be a string')
        }
        const mlKemKey = normal64Bytes(body.mlKemPublicKey)
        getMlKemVariantByKeyLength(mlKemKey.length) // throws for a length that is not ML-KEM-768 or ML-KEM-1024
        return { mlKemId: id, mlKemKey }
    } catch (e) {
        logger.warn(`Ignoring the ML-KEM key of the server: ${(e as Error).message}`)
        return {}
    }
}

/**
 * Fetches the transmission public key of a self-managed server (unauthenticated).
 * The reply may also hold an ML-KEM key (QRC). An invalid ML-KEM key is ignored and the EC key stays.
 * Throws if the key is malformed or `expectedFingerprint` does not match.
 * The caller must store the key and confirm the fingerprint with the user.
 */
export async function discoverServerPublicKey(host: string, expectedFingerprint?: string): Promise<ServerPublicKey> {
    const url = getKeeperUrl(host, 'server_public_key')
    const response = await platform.get(url, {})
    if (response.statusCode !== 200) {
        throw new SelfManagedError('server_unreachable', { statusCode: response.statusCode }, host)
    }
    const body = JSON.parse(platform.bytesToString(response.data))
    const key = normal64Bytes(String(body.serverPublicKey))
    if (typeof body.serverPublicKeyId !== 'number') {
        throw new SelfManagedError('server_key_invalid', { reason: 'no key id' })
    }
    // The ids 1 to 6 are RSA keys. The ids 100 and above are ML-KEM keys. The cloud EC table does not apply here.
    if (!Number.isInteger(body.serverPublicKeyId) || body.serverPublicKeyId < 7 || body.serverPublicKeyId > 99) {
        throw new SelfManagedError('server_key_invalid', { reason: 'key id must be an integer from 7 to 99' })
    }
    if (key.length !== 65 || key[0] !== 0x04) {
        throw new SelfManagedError('server_key_invalid', { reason: 'key must be 65 bytes and start with 0x04' })
    }
    const fingerprint = 'SHA256:' + platform.bytesToBase64(await platform.sha256(key)).replace(/=+$/, '')
    if (expectedFingerprint && expectedFingerprint !== fingerprint) {
        throw new SelfManagedError('fingerprint_mismatch', { expected: expectedFingerprint, actual: fingerprint })
    }
    // routerUrl is optional and has TLS protection only. An invalid value is ignored.
    const routerUrl = parseRouterUrl(body.routerUrl)
    if (body.routerUrl !== undefined && !routerUrl) logger.warn('Ignoring invalid routerUrl in the server key reply')
    const features = parseServerFeatures(body.features)
    return {
        id: body.serverPublicKeyId,
        key,
        fingerprint,
        ...(routerUrl && { routerUrl }),
        ...(features && { features }),
        ...parseMlKemKey(body),
    }
}

// Keeps the boolean entries of a plain object. Returns undefined for any other value.
function parseServerFeatures(value: unknown): Record<string, boolean> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    return Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v === 'boolean'))
}

export enum KeeperEnvironment {
    Prod = 'keepersecurity.com',
    QA = 'qa.keepersecurity.com',
    DEV = 'dev.keepersecurity.com',
    DEV2 = 'dev2.keepersecurity.com',
    LOCAL = 'local.keepersecurity.com',
    Prod_EU = 'keepersecurity.eu',
    QA_EU = 'qa.keepersecurity.eu',
    DEV_EU = 'dev.keepersecurity.eu',
}
