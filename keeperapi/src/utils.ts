import { KeyWrapper, Platform, platform } from './platform'
import type { KeeperHost, TransmissionKey, TransmissionKeyHpke } from './configuration'
import {
    AllowedEcKeyIds,
    AllowedMlKemKeyIds,
    getKeeperMlKemKeyVariant,
    isAllowedEcKeyId,
    isAllowedMlKemKeyId,
} from './transmissionKeys'
import { Ciphersuite, getMlKemVariantByKeyLength, HPKE_ECDH_KYBER, MlKemVariant, OPTIONAL_DATA_LENGTH } from './qrc'
import { logger } from './log'

export const formatTimeDiff = (timeDiff: Date): string => {
    const minutes = timeDiff.getMinutes()
    const seconds = timeDiff.getSeconds().toString().padStart(2, '0')
    const milliseconds = timeDiff.getMilliseconds()
    return minutes > 0
        ? `${minutes.toString().padStart(2, '0')}:${seconds}.${milliseconds}`
        : `${seconds}.${milliseconds}`
}

export function getKeeperUrl(host: KeeperHost, forPath: string) {
    const basePath = forPath.startsWith('bi_api') ? '' : 'api/rest/'
    return `https://${host}/${basePath}${forPath}`
}

/**
 * Returns the validated Router origin (`https://<host>[:port]`) or undefined.
 * A value with another scheme, credentials, path, query or fragment is not valid.
 */
export function parseRouterUrl(value: unknown): string | undefined {
    if (typeof value !== 'string' || !/^https:\/\/[^/?#@\\\s]+$/.test(value)) return undefined
    try {
        const url = new URL(value)
        return url.protocol === 'https:' && url.host ? value : undefined
    } catch {
        return undefined
    }
}

// A self-managed server has no connect.<host>. Its Router address is the discovered `routerUrl`.
export function getKeeperRouterUrl(
    host: KeeperHost,
    forPath: string,
    options?: { selfManaged?: boolean; routerUrl?: string }
) {
    if (options?.selfManaged) {
        const routerUrl = options.routerUrl
        if (!routerUrl) throw new Error('Router is not available on this server.')
        return `${routerUrl}/${forPath}`
    }
    switch (host) {
        case 'govcloud.keepersecurity.us':
            return `https://connect.keepersecurity.us/${forPath}`
        default:
            return `https://connect.${host}/${forPath}`
    }
}

// A self-managed server serves the push socket on its own host. It has no push.services subdomain.
export function getKeeperPushSocketUrl(host: KeeperHost, selfManaged = false) {
    if (selfManaged) return `wss://${host}/wss_open_connection`
    switch (host) {
        case 'govcloud.keepersecurity.us':
            return `wss://push.services.keepersecurity.us/wss_open_connection`
        default:
            return `wss://push.services.${host}/wss_open_connection`
    }
}

export function getKeeperSAMLUrl(host: KeeperHost, forPath: string, serviceProviderId?: number) {
    if (serviceProviderId) {
        return getKeeperUrl(host, `sso/saml/${forPath}/${serviceProviderId}`)
    } else {
        return getKeeperUrl(host, `sso/saml/${forPath}`)
    }
}

export function getKeeperSsoConfigUrl(host: KeeperHost, forPath: string, serviceProviderId?: number) {
    if (serviceProviderId) {
        return getKeeperUrl(host, `sso/config/${forPath}/${serviceProviderId}`)
    } else {
        return getKeeperUrl(host, `sso/config/${forPath}`)
    }
}

export function getKeeperAutomatorAdminUrl(host: KeeperHost, forPath: string, automatorId?: number) {
    if (automatorId) {
        return getKeeperUrl(host, `automator/${forPath}/${automatorId}`)
    } else {
        return getKeeperUrl(host, `automator/${forPath}`)
    }
}

export async function generateTransmissionKey(
    ecKeyId: AllowedEcKeyIds,
    mlKemKeyId: AllowedMlKemKeyIds
): Promise<TransmissionKey> {
    const transmissionKey = platform.getRandomBytes(32)
    return {
        ecKeyId,
        key: transmissionKey,
        ecEncryptedKey: await platform.publicEncryptEC(transmissionKey, platform.keys[ecKeyId]),
        mlKemKeyId,
    }
}

export async function generateHpkeTransmissionKey(
    transmissionKey: TransmissionKey,
    useOptionalData: boolean = true
): Promise<TransmissionKeyHpke> {
    // Validate and get server public keys
    const { ecKeyId, mlKemKeyId } = transmissionKey
    // A self-managed server supplies its own keys. Its key IDs have no meaning in the cloud tables.
    const ownKeys = !!transmissionKey.serverMlKemPublicKey
    if (!ownKeys && !isAllowedEcKeyId(ecKeyId)) {
        throw new Error(`Invalid EC key ID: ${ecKeyId}`)
    }
    if (!ownKeys && !isAllowedMlKemKeyId(mlKemKeyId)) {
        throw new Error(`Invalid ML-KEM key ID: ${mlKemKeyId}`)
    }
    const serverEcPublicKey = ownKeys ? transmissionKey.serverEcPublicKey : platform.keys[ecKeyId as AllowedEcKeyIds]
    const serverMlKemPublicKey = ownKeys
        ? transmissionKey.serverMlKemPublicKey
        : platform.mlKemKeys[mlKemKeyId as AllowedMlKemKeyIds]
    if (!serverEcPublicKey) {
        throw new Error(`EC public key not found for ID: ${ecKeyId}`)
    }
    if (!serverMlKemPublicKey) {
        throw new Error(`ML-KEM public key not found for ID: ${mlKemKeyId}`)
    }

    // Generate optional data if requested (recommended for unique request binding)
    const optionalData = useOptionalData ? platform.getRandomBytes(OPTIONAL_DATA_LENGTH) : undefined

    // Initialize HPKE with appropriate ciphersuite
    const mlKemVariant = ownKeys
        ? getMlKemVariantByKeyLength(serverMlKemPublicKey.length)
        : getKeeperMlKemKeyVariant(mlKemKeyId as AllowedMlKemKeyIds)
    let hpke: HPKE_ECDH_KYBER
    switch (mlKemVariant) {
        case MlKemVariant.ML_KEM_768:
            hpke = new HPKE_ECDH_KYBER(Ciphersuite.HPKE_MLKEM768_ECDHP256_HKDFSHA256_AESGCM256)
            break
        case MlKemVariant.ML_KEM_1024:
            hpke = new HPKE_ECDH_KYBER(Ciphersuite.HPKE_MLKEM1024_ECDHP256_HKDFSHA256_AESGCM256)
            break
        default:
            throw new Error(`Unsupported ML-KEM variant: ${mlKemVariant}`)
    }

    // Encrypt transmission key using QRC
    const qrcResult = await hpke.encrypt(transmissionKey.key, serverEcPublicKey, serverMlKemPublicKey, optionalData)

    return {
        mlKemKeyId,
        key: transmissionKey.key,
        qrcMessageKey: {
            clientEcPublicKey: qrcResult.clientEcPublicKey,
            mlKemEncapsulatedKey: qrcResult.mlKemEncapsulatedKey,
            data: qrcResult.encryptedData,
            msgVersion: qrcResult.msgVersion,
            ecKeyId: ecKeyId,
        },
        optionalData: optionalData,
    }
}

export function webSafe64(source: string): string {
    return source.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function webSafe64FromBytes(source: Uint8Array): string {
    return webSafe64(platform.bytesToBase64(source))
}

export function normal64(source: string): string {
    return source.replace(/-/g, '+').replace(/_/g, '/') + '=='.substring(0, (3 * source.length) % 4)
}

export function normal64Bytes(source: string): Uint8Array {
    return platform.base64ToBytes(normal64(source))
}

export function isTwoFactorResultCode(resultCode: string): boolean {
    return ['need_totp', 'invalid_device_token', 'invalid_totp'].includes(resultCode)
}

export function generateEncryptionKey(): Uint8Array {
    return platform.getRandomBytes(32)
}

export function generateUidBytes(): Uint8Array {
    return platform.getRandomBytes(16)
}

export function generateUid(): string {
    return webSafe64FromBytes(generateUidBytes())
}

export function wrapPassword(key: string | Uint8Array): KeyWrapper {
    if (typeof key === 'string') {
        return platform.wrapPassword(platform.stringToBytes(key))
    }
    if (key instanceof Uint8Array) {
        return platform.wrapPassword(key)
    }
    throw new Error('Error wrapping the password')
}

export async function encryptKey(key: Uint8Array, withKey: Uint8Array): Promise<string> {
    let encryptedKey = await platform.aesGcmEncrypt(key, withKey)
    return webSafe64FromBytes(encryptedKey)
}

export function shareKey(key: Uint8Array, publicKey: string): string {
    let encryptedKey = platform.publicEncrypt(key, publicKey)
    return webSafe64FromBytes(encryptedKey)
}

export async function shareKeyEC(key: Uint8Array, publicKey: Uint8Array): Promise<string> {
    let encryptedKey = await platform.publicEncryptEC(key, publicKey)
    return webSafe64FromBytes(encryptedKey)
}

export async function decryptKey(encryptedKey: string, withKey: Uint8Array): Promise<Uint8Array> {
    return platform.aesGcmDecrypt(normal64Bytes(encryptedKey), withKey)
}

export async function encryptForStorage(data: Uint8Array, key: Uint8Array): Promise<string> {
    return webSafe64FromBytes(await platform.aesCbcEncrypt(data, key, true))
}

export async function decryptFromStorage(data: string, key: Uint8Array): Promise<Uint8Array> {
    return await platform.aesCbcDecrypt(normal64Bytes(data), key, true)
}

export async function decryptFromStorageGcm(data: string, key: Uint8Array): Promise<Uint8Array> {
    return platform.aesGcmDecrypt(normal64Bytes(data), key)
}

export async function encryptObjectForStorage<T>(obj: T, key: Uint8Array): Promise<string> {
    let s = JSON.stringify(obj)
    let bytes = platform.stringToBytes(s)
    return encryptForStorage(bytes, key)
}

export async function encryptObjectForStorageAsBytes<T>(obj: T, key: Uint8Array): Promise<Uint8Array> {
    let s = JSON.stringify(obj)
    let bytes = platform.stringToBytes(s)
    return platform.aesCbcEncrypt(bytes, key, true)
}

export async function decryptObjectFromStorage<T>(data: string, key: Uint8Array): Promise<T> {
    try {
        let decrypted = await decryptFromStorage(data, key)
        return JSON.parse(platform.bytesToString(decrypted))
    } catch (e) {
        logger.debug(`Unable to decrypt ${data}`)
        return {} as T
    }
}

export async function encryptObjectForStorageGCM<T>(
    obj: T,
    key: Uint8Array,
    usePadding: boolean = true
): Promise<Uint8Array> {
    let bytes = platform.stringToBytes(JSON.stringify(obj))
    if (usePadding) {
        const paddedSize = Math.ceil(Math.max(384, bytes.length) / 16) * 16
        bytes = Uint8Array.of(...bytes, ...Array(paddedSize - bytes.length).fill(0x20))
    }
    return platform.aesGcmEncrypt(bytes, key)
}

export function resolvablePromise(): { promise: Promise<void>; resolve: () => void } {
    let resolver
    const promise = new Promise<void>((resolve) => {
        resolver = resolve
    })
    return {
        promise: promise,
        resolve: resolver,
    }
}

export const isNil = <T>(value: T | null | undefined): value is null | undefined => {
    return value == null
}

export const toOptional = <T>(value: T | null | undefined): T | undefined => {
    return value ?? undefined
}
