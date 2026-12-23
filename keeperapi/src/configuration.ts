import { KeeperEnvironment } from './endpoint'
import { Authentication, Router } from './proto'
import TwoFactorExpiration = Authentication.TwoFactorExpiration
import TwoFactorPushType = Authentication.TwoFactorPushType
import TwoFactorChannelType = Authentication.TwoFactorChannelType
import { KeyWrapper } from './platform'
import type { Auth, SessionParams } from './auth'

export type KeeperHost = KeeperEnvironment | string

export interface OfflinePasswordEnrollment {
    /** The server-provided salt name (`Master` or `alternate`), when present. */
    name?: string
    uid?: Uint8Array
    algorithm?: number
    salt: Uint8Array
    iterations: number
    encryptedClientKey: Uint8Array
}

export interface OfflineAccess {
    /**
     * Reports whether a password with these given parameters is already enrolled for offline access.
     * Lets us skip deriving the wrapped client key every login (potentially 1_000_000 iterations).
     */
    hasPasswordEnrollment(
        auth: Auth,
        password: Pick<OfflinePasswordEnrollment, 'uid' | 'salt' | 'iterations'>
    ): Promise<boolean>
    /**
     * Receives a password-encrypted client key after a password login, master or alternate.
     */
    savePasswordEnrollment(auth: Auth, enrollment: OfflinePasswordEnrollment): void | Promise<void>
}

export interface ClientConfiguration {
    authUI?: AuthUI
    authUI3?: AuthUI3
    clientVersion?: string
    deviceConfig?: DeviceConfig // v15+ device config
    deviceToken?: Uint8Array // pre - v15 device token
    host: KeeperHost
    locale?: string
    onCommandFailure?: (error: KeeperError) => void
    onCommandSuccess?: (info: { path: string }) => void
    onDeviceConfig?: (deviceConfig: DeviceConfig, host: KeeperHost) => Promise<void> // event to store device config
    onDeviceToken?: (deviceToken: Uint8Array) => void // event to store device token
    onRegionChanged?: (newRegion: string) => Promise<void>
    onDeviceVerified?: (isDeviceVerified: boolean) => void
    sessionStorage?: SessionStorage
    kvs?: KeyValueStorage
    useSessionResumption?: boolean
    /** Before prompting for a password, decide whether to allow 10,000–999,999 PBKDF2 iterations. */
    onLowKdfIterations?: (iterations: number) => boolean | Promise<boolean>
    /** Require user approval below 1,000,000 iterations and upgrade eligible accounts after sign-in. */
    enableLowKdfIterationUpgrade?: boolean
    offlineAccess?: OfflineAccess
    iterations?: number
    salt?: Uint8Array
    useHpkeForTransmissionKey?: boolean
    // When true, the SDK also opens a WebSocket to the KRouter user socket
    // (`wss://<router host>/api/user/client`) once a session token is available,
    // in addition to the KeeperApp push socket. A self-managed server uses its
    // discovered `routerUrl` as the Router host. See `Auth.connectToRouter`.
    connectToRouter?: boolean
    // Transmission public key of a self-managed server. When set, the SDK encrypts with this
    // key, skips the cloud key tables, and never switches to a cloud key. The SDK uses ML-KEM (QRC)
    // only when the key has `mlKemKey` and `useHpkeForTransmissionKey` is set when the endpoint is created.
    // Get it with `discoverServerPublicKey`.
    serverPublicKey?: ServerPublicKey
}
export interface ServerPublicKey {
    id: number
    key: Uint8Array // 65-byte uncompressed P-256 point
    mlKemId?: number // ID of the ML-KEM key. Set together with `mlKemKey`.
    mlKemKey?: Uint8Array // Raw ML-KEM public key: 1568 bytes (ML-KEM-1024) or 1184 bytes (ML-KEM-768)
    fingerprint?: string // "SHA256:" + unpadded base64 of SHA-256 over `key`
    routerUrl?: string // Router origin of a self-managed server. Missing means no Router.
}
export interface ClientConfigurationInternal extends ClientConfiguration {
    deviceConfig: DeviceConfig // v15+ device config
}

export type KeeperError = {
    cause?: unknown
    additional_info?: string
    error?: string
    location?: string
    message?: string
    path?: string
    result_code?: string
    response_code?: Router.RouterResponseCode
    key_id?: number
    qrc_ec_key_id?: number
    region_host?: string
}

export interface DeviceConfig {
    deviceName?: string
    deviceToken?: Uint8Array
    privateKey?: Uint8Array
    publicKey?: Uint8Array
    transmissionKeyId?: number
    mlKemPublicKeyId?: number
    /**
     * Overrides `ClientConfiguration.useHpkeForTransmissionKey` if set.
     * Relevant for GovCloud, which at time of writing has no HPKE support.
     * It's also possible that a region (again, most likely GovCloud)
     * may tell the client NOT to use HPKE any more even after it once did,
     * so this caches that state.
     */
    useHpkeTransmission?: boolean
}

export interface SessionStorage {
    lastUsername?: string
    getCloneCode(host: KeeperEnvironment, username: string): Promise<Uint8Array | null>
    saveCloneCode(host: KeeperEnvironment, username: string, cloneCode: Uint8Array): Promise<void>
    getSessionParameters(): Promise<SessionParams | null>
    /**
     * Important: implementation of this function should retain these values in memory only, never to disk.
     */
    saveSessionParameters(sessionParams: Partial<SessionParams>): Promise<void>
}

export interface KeyValueStorage {
    getValue(key: string): string | null
    saveValue(key: string, value: string): void
}

export interface VendorConfiguration {
    host: KeeperHost
    vendorId: string
    privateKey: string
}

export interface TransmissionKey {
    key: Uint8Array
    ecKeyId: number
    ecEncryptedKey: Uint8Array
    mlKemKeyId: number
    // Server keys of a self-managed server. When set, HPKE uses them and never the cloud key tables.
    serverEcPublicKey?: Uint8Array
    serverMlKemPublicKey?: Uint8Array
}

export interface QrcMessageKey {
    clientEcPublicKey: Uint8Array
    mlKemEncapsulatedKey: Uint8Array
    data: Uint8Array
    msgVersion: number
    ecKeyId: number
}

export interface TransmissionKeyHpke {
    key: Uint8Array
    mlKemKeyId: number
    qrcMessageKey: QrcMessageKey
    optionalData?: Uint8Array
}

export interface AuthUI {
    getTwoFactorCode(errorMessage?: string): Promise<string>
    displayDialog(): Promise<boolean>
}

export interface AuthUI3 {
    waitForDeviceApproval(channels: DeviceApprovalChannel[], isCloud: boolean): Promise<boolean>
    waitForTwoFactorCode(channels: TwoFactorChannelData[], cancel: Promise<void>): Promise<boolean>
    getPassword?(isAlternate: boolean): Promise<string | KeyWrapper>
    /** For opted-in logins, return true only after explicit user approval. */
    approveLowKdfIterations?(iterations: number): Promise<boolean>
    getSSOToken?(redirectUrl: string): Promise<Uint8Array>
    redirectCallback?(url: string): Promise<void>
    ssoLogin?(url: string): Promise<any>
    idpLogout?(url: string): Promise<void>
}

export type TwoFactorInput = {
    twoFactorCode: string
    desiredExpiration: TwoFactorExpiration
}

export enum DeviceVerificationMethods {
    Email,
    KeeperPush,
    TFA,
    AdminApproval,
}

export type DeviceApprovalChannel = {
    channel: DeviceVerificationMethods
    sendApprovalRequest: () => Promise<void>
    validateCode?: (code: string) => Promise<void>
    setExpiration?: (expiration: TwoFactorExpiration) => void
}

export type TwoFactorChannelData = {
    availablePushes?: TwoFactorPushType[]
    channel: Authentication.ITwoFactorChannelInfo
    sendPush?: (type: TwoFactorPushType) => void
    sendCode: (code: string) => void
    setExpiration: (expiration: TwoFactorExpiration) => void
}

export type LoginError = {
    error: string
    message: string
}
