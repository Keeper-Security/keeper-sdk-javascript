/**
 * @jest-environment jsdom
 */

import { KeeperEndpoint, discoverServerPublicKey } from '../endpoint'
import { platform, connectPlatform } from '../platform'
import { browserPlatform } from '../browser/platform'
import { ClientConfigurationInternal } from '../configuration'
import { Authentication } from '../proto'
import { startLoginMessage } from '../restMessages'
import { KeeperHttpResponse } from '../commands'
import { webSafe64FromBytes } from '../utils'
import { Ciphersuite, HPKE_ECDH_KYBER, MlKemVariant } from '../qrc'
import { mlKemKeygen } from '../qrc/mlkem'

const SMK_KEY_ID = 1000

async function fingerprintOf(key: Uint8Array): Promise<string> {
    const digest = await platform.sha256(key)
    return 'SHA256:' + platform.bytesToBase64(digest).replace(/=+$/, '')
}

const jsonResponse = (body: unknown, statusCode = 200): KeeperHttpResponse => ({
    statusCode,
    headers: new Headers(),
    data: platform.stringToBytes(JSON.stringify(body)),
})

describe('self-managed server public key', () => {
    let serverKey: Uint8Array
    let config: ClientConfigurationInternal
    const loginMessage = () =>
        startLoginMessage({
            clientVersion: '17.0.0',
            username: 'test@example.com',
            encryptedDeviceToken: new Uint8Array([1, 2, 3]),
            loginType: Authentication.LoginType.NORMAL,
        })

    beforeAll(async () => {
        connectPlatform(browserPlatform)
        serverKey = (await platform.generateECKeyPair()).publicKey
    })

    beforeEach(async () => {
        const device = await platform.generateECKeyPair()
        config = {
            host: 'smk.example.com',
            deviceConfig: {
                deviceToken: new Uint8Array([1, 2, 3]),
                privateKey: device.privateKey,
                publicKey: device.publicKey,
                transmissionKeyId: 10,
                mlKemPublicKeyId: 136,
            },
            clientVersion: 'ec17.6.0',
            useHpkeForTransmissionKey: true,
            serverPublicKey: { id: SMK_KEY_ID, key: serverKey },
        }
    })

    afterEach(() => jest.restoreAllMocks())

    it('encrypts with the custom key id 1000 and does not use ML-KEM', async () => {
        const endpoint = new KeeperEndpoint(config)
        const bytes = await endpoint.prepareRequest({ a: 1 })
        const request = Authentication.ApiRequest.decode(bytes)
        expect(request.publicKeyId).toBe(SMK_KEY_ID)
        expect(request.qrcMessageKey).toBeFalsy()
        const ek = await endpoint.getTransmissionKey()
        expect(Array.from(request.encryptedTransmissionKey)).toEqual(Array.from(ek.ecEncryptedKey))
        expect(request.encryptedTransmissionKey.length).toBeGreaterThan(0)
    })

    it('does not fall back to a cloud key on a key_id error', async () => {
        config.serverPublicKey = { id: SMK_KEY_ID, key: serverKey, fingerprint: await fingerprintOf(serverKey) }
        const endpoint = new KeeperEndpoint(config)
        jest.spyOn(platform, 'get').mockResolvedValue(jsonResponse({}, 404))
        const post = jest
            .spyOn(platform, 'post')
            .mockResolvedValue(jsonResponse({ error: 'key', key_id: -1, message: 'key' }, 401))
        await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({
            code: 'server_key_changed',
            message: 'The server key changed. Contact your administrator.',
        })
        expect(post).toHaveBeenCalledTimes(1)
        expect(config.deviceConfig.transmissionKeyId).toBe(10)
    })

    it('ignores a cloud key id such as 11 and does not follow it', async () => {
        config.serverPublicKey = { id: SMK_KEY_ID, key: serverKey, fingerprint: await fingerprintOf(serverKey) }
        const endpoint = new KeeperEndpoint(config)
        jest.spyOn(platform, 'get').mockResolvedValue(jsonResponse({}, 404))
        const post = jest
            .spyOn(platform, 'post')
            .mockResolvedValue(jsonResponse({ error: 'key', key_id: 11, message: 'key' }, 401))
        await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({
            code: 'server_key_changed',
            message: 'The server key changed. Contact your administrator.',
        })
        expect(post).toHaveBeenCalledTimes(1)
        expect(config.deviceConfig.transmissionKeyId).toBe(10)
    })

    it('refetches the server key once on a key error without an admin fingerprint', async () => {
        const endpoint = new KeeperEndpoint(config)
        const newKey = (await platform.generateECKeyPair()).publicKey
        const get = jest
            .spyOn(platform, 'get')
            .mockResolvedValue(jsonResponse({ serverPublicKeyId: 1001, serverPublicKey: webSafe64FromBytes(newKey) }))
        const post = jest
            .spyOn(platform, 'post')
            .mockResolvedValue(jsonResponse({ error: 'key', key_id: 1001, message: 'key' }, 401))
        await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({ code: 'server_key_changed' })
        expect(get).toHaveBeenCalledTimes(1)
        expect(post).toHaveBeenCalledTimes(2)
        expect(Authentication.ApiRequest.decode(post.mock.calls[1][1] as Uint8Array).publicKeyId).toBe(1001)
        expect(config.serverPublicKey?.id).toBe(1001)
    })

    it('getPreLogin on a self-managed server throws the SelfManagedError of a region redirect', async () => {
        const endpoint = new KeeperEndpoint(config)
        endpoint.deviceToken = new Uint8Array([1, 2, 3])
        jest.spyOn(platform, 'post').mockResolvedValue(
            jsonResponse({ error: 'region_redirect', region_host: 'other.example.com' }, 400)
        )
        await expect(endpoint.getPreLogin('a@example.com')).rejects.toMatchObject({
            code: 'server_redirect_refused',
        })
        expect(config.host).toBe('smk.example.com')
    })

    describe('a pinned key and a key error', () => {
        const KEY_ERROR = { error: 'key', key_id: -1, message: 'key' }
        let pinned: string

        beforeEach(async () => {
            pinned = await fingerprintOf(serverKey)
            config.serverPublicKey = { id: SMK_KEY_ID, key: serverKey, fingerprint: pinned }
        })

        const discovery = (id: number, key: Uint8Array) =>
            jest
                .spyOn(platform, 'get')
                .mockResolvedValue(jsonResponse({ serverPublicKeyId: id, serverPublicKey: webSafe64FromBytes(key) }))

        it('refetches once and reports the new fingerprint of the same key id', async () => {
            const newKey = (await platform.generateECKeyPair()).publicKey
            const newFingerprint = await fingerprintOf(newKey)
            const get = discovery(SMK_KEY_ID, newKey)
            const post = jest.spyOn(platform, 'post').mockResolvedValue(jsonResponse(KEY_ERROR, 401))
            const endpoint = new KeeperEndpoint(config)
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({
                code: 'server_key_changed',
                message: `The server key changed. Confirm the new fingerprint: ${newFingerprint}`,
                detail: { key_id: -1, keyId: SMK_KEY_ID, fingerprint: newFingerprint },
            })
            expect(get).toHaveBeenCalledTimes(1)
            expect(post).toHaveBeenCalledTimes(1)
            expect(config.serverPublicKey).toMatchObject({ id: SMK_KEY_ID, fingerprint: pinned })
        })

        it('reports the new fingerprint text to onCommandFailure, not the raw key error', async () => {
            const newKey = (await platform.generateECKeyPair()).publicKey
            const newFingerprint = await fingerprintOf(newKey)
            discovery(SMK_KEY_ID, newKey)
            jest.spyOn(platform, 'post').mockResolvedValue(jsonResponse(KEY_ERROR, 401))
            const onCommandFailure = jest.fn()
            const endpoint = new KeeperEndpoint({ ...config, onCommandFailure })
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({ code: 'server_key_changed' })
            expect(onCommandFailure).toHaveBeenCalledTimes(1)
            expect(onCommandFailure.mock.calls[0][0].message).toBe(
                `The server key changed. Confirm the new fingerprint: ${newFingerprint}`
            )
        })

        it('reports a new key id and does not adopt it', async () => {
            const newKey = (await platform.generateECKeyPair()).publicKey
            const get = discovery(1001, newKey)
            const post = jest.spyOn(platform, 'post').mockResolvedValue(jsonResponse(KEY_ERROR, 401))
            const endpoint = new KeeperEndpoint(config)
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({
                code: 'server_key_changed',
                detail: { keyId: 1001, fingerprint: await fingerprintOf(newKey) },
            })
            expect(get).toHaveBeenCalledTimes(1)
            expect(post).toHaveBeenCalledTimes(1)
            expect(config.serverPublicKey?.id).toBe(SMK_KEY_ID)
        })

        it('keeps the short text when the refetch fails', async () => {
            const get = jest.spyOn(platform, 'get').mockResolvedValue(jsonResponse({}, 404))
            jest.spyOn(platform, 'post').mockResolvedValue(jsonResponse(KEY_ERROR, 401))
            const endpoint = new KeeperEndpoint(config)
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({
                code: 'server_key_changed',
                message: 'The server key changed. Contact your administrator.',
            })
            expect(get).toHaveBeenCalledTimes(1)
        })

        it('keeps the short text when the server key did not change', async () => {
            discovery(SMK_KEY_ID, serverKey)
            jest.spyOn(platform, 'post').mockResolvedValue(jsonResponse(KEY_ERROR, 401))
            const endpoint = new KeeperEndpoint(config)
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({
                code: 'server_key_changed',
                message: 'The server key changed. Contact your administrator.',
            })
        })
    })

    it('does not follow a region_redirect', async () => {
        const endpoint = new KeeperEndpoint(config)
        const post = jest
            .spyOn(platform, 'post')
            .mockResolvedValue(
                jsonResponse({ error: 'region_redirect', region_host: 'other.example.com', message: 'r' }, 401)
            )
        await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({
            code: 'server_redirect_refused',
            message:
                "Your organization's Keeper server asked this app to use another server. The app does not follow it. Contact your administrator.",
        })
        expect(post).toHaveBeenCalledTimes(1)
        expect(config.host).toBe('smk.example.com')
    })

    describe('discoverServerPublicKey', () => {
        it('maps a transport failure to server_unreachable', async () => {
            jest.spyOn(platform, 'get').mockRejectedValue(new Error('getaddrinfo ENOTFOUND'))
            await expect(discoverServerPublicKey('smk.example.com')).rejects.toMatchObject({
                code: 'server_unreachable',
                detail: { reason: 'getaddrinfo ENOTFOUND' },
            })
        })

        const mockGet = (body: unknown, statusCode = 200) =>
            jest.spyOn(platform, 'get').mockResolvedValue(jsonResponse(body, statusCode))

        it('returns the key and fingerprint', async () => {
            const fp = await fingerprintOf(serverKey)
            const get = mockGet({ serverPublicKeyId: 1000, serverPublicKey: webSafe64FromBytes(serverKey), extra: 1 })
            const result = await discoverServerPublicKey('smk.example.com', fp)
            expect(get.mock.calls[0][0]).toMatch(/^https:\/\/smk\.example\.com\/api\/rest\/[^/]*$/)
            expect(result.id).toBe(1000)
            expect(Array.from(result.key)).toEqual(Array.from(serverKey))
            expect(result.fingerprint).toBe(fp)
        })

        it('rejects a key that is not 65 bytes', async () => {
            mockGet({ serverPublicKeyId: 1000, serverPublicKey: webSafe64FromBytes(serverKey.slice(0, 64)) })
            await expect(discoverServerPublicKey('smk.example.com')).rejects.toMatchObject({
                code: 'server_key_invalid',
                message: 'The server sent a key that this app cannot use. Contact your administrator.',
            })
        })

        it('rejects a key that does not start with 0x04', async () => {
            const bad = serverKey.slice()
            bad[0] = 0x02
            mockGet({ serverPublicKeyId: 1000, serverPublicKey: webSafe64FromBytes(bad) })
            await expect(discoverServerPublicKey('smk.example.com')).rejects.toMatchObject({
                code: 'server_key_invalid',
                message: 'The server sent a key that this app cannot use. Contact your administrator.',
            })
        })

        it('rejects a fingerprint mismatch', async () => {
            mockGet({ serverPublicKeyId: 1000, serverPublicKey: webSafe64FromBytes(serverKey) })
            await expect(discoverServerPublicKey('smk.example.com', 'SHA256:wrong')).rejects.toMatchObject({
                code: 'fingerprint_mismatch',
                message:
                    'The server key does not match the key that your administrator set. Contact your administrator.',
                detail: { expected: 'SHA256:wrong' },
            })
        })

        it('accepts standard base64 key input', async () => {
            mockGet({ serverPublicKeyId: 1000, serverPublicKey: platform.bytesToBase64(serverKey) })
            const result = await discoverServerPublicKey('smk.example.com')
            expect(Array.from(result.key)).toEqual(Array.from(serverKey))
        })

        it('rejects a missing key id', async () => {
            mockGet({ serverPublicKey: webSafe64FromBytes(serverKey) })
            await expect(discoverServerPublicKey('smk.example.com')).rejects.toMatchObject({
                code: 'server_key_invalid',
                message: 'The server sent a key that this app cannot use. Contact your administrator.',
            })
        })

        it('rejects a non-200 response', async () => {
            mockGet({}, 404)
            await expect(discoverServerPublicKey('smk.example.com')).rejects.toMatchObject({
                code: 'server_unreachable',
                message: 'Cannot connect to smk.example.com. Check your network, then try again.',
                detail: { statusCode: 404 },
            })
        })
    })

    describe('ML-KEM (QRC) with a self-managed server key', () => {
        const ML_KEM_ID = 101
        const keyReply = (ec: Uint8Array, ml: Uint8Array, ids = { ec: 1000, ml: ML_KEM_ID }) => ({
            serverPublicKeyId: ids.ec,
            serverPublicKey: webSafe64FromBytes(ec),
            mlKemPublicKeyId: ids.ml,
            mlKemPublicKey: webSafe64FromBytes(ml),
        })
        const keyError = () => jsonResponse({ error: 'key', key_id: 1000, message: 'key' }, 401)
        const sent = (post: jest.SpyInstance, n: number) =>
            Authentication.ApiRequest.decode(post.mock.calls[n][1] as Uint8Array)

        async function qrcConfig(variant: MlKemVariant, mlKemId = ML_KEM_ID, fingerprint?: string) {
            const ec = await platform.generateECKeyPair()
            const ml = mlKemKeygen(variant)
            config.serverPublicKey = {
                id: SMK_KEY_ID,
                key: ec.publicKey,
                mlKemId,
                mlKemKey: ml.publicKey,
                ...(fingerprint && { fingerprint }),
            }
            return { ec, ml }
        }

        it.each([
            [MlKemVariant.ML_KEM_1024, Ciphersuite.HPKE_MLKEM1024_ECDHP256_HKDFSHA256_AESGCM256, 1568],
            [MlKemVariant.ML_KEM_768, Ciphersuite.HPKE_MLKEM768_ECDHP256_HKDFSHA256_AESGCM256, 1184],
        ])('sends a QRC request with the supplied keys (%s)', async (variant, suite, keyLength) => {
            // The ID 100 is a cloud key ID. The supplied key must win over the cloud table.
            const { ec, ml } = await qrcConfig(variant, 100)
            expect(config.serverPublicKey?.mlKemKey?.length).toBe(keyLength)
            const endpoint = new KeeperEndpoint(config)
            const request = Authentication.ApiRequest.decode(await endpoint.prepareRequest({ a: 1 }))
            const qrc = request.qrcMessageKey!
            expect(request.publicKeyId).toBe(100)
            expect(qrc.ecKeyId).toBe(SMK_KEY_ID)
            const key = await new HPKE_ECDH_KYBER(suite).decrypt(
                new Uint8Array(qrc.clientEcPublicKey!),
                new Uint8Array(qrc.mlKemEncapsulatedKey!),
                new Uint8Array(qrc.data!),
                qrc.msgVersion!,
                ec.privateKey,
                ec.publicKey,
                ml.privateKey,
                new Uint8Array(request.encryptedTransmissionKey)
            )
            expect(Array.from(key)).toEqual(Array.from((await endpoint.getTransmissionKey()).key))
        })

        it('uses EC only when the HPKE flag is off', async () => {
            await qrcConfig(MlKemVariant.ML_KEM_1024)
            config.useHpkeForTransmissionKey = false
            const request = Authentication.ApiRequest.decode(await new KeeperEndpoint(config).prepareRequest({}))
            expect(request.publicKeyId).toBe(SMK_KEY_ID)
            expect(request.qrcMessageKey).toBeFalsy()
        })

        it('parses the ML-KEM fields of the discovery reply', async () => {
            const ml = mlKemKeygen(MlKemVariant.ML_KEM_1024).publicKey
            jest.spyOn(platform, 'get').mockResolvedValue(jsonResponse(keyReply(serverKey, ml)))
            const result = await discoverServerPublicKey('smk.example.com')
            expect(result.mlKemId).toBe(ML_KEM_ID)
            expect(Array.from(result.mlKemKey!)).toEqual(Array.from(ml))
        })

        it('has no ML-KEM fields when the reply has none', async () => {
            jest.spyOn(platform, 'get').mockResolvedValue(
                jsonResponse({ serverPublicKeyId: 1000, serverPublicKey: webSafe64FromBytes(serverKey) })
            )
            const result = await discoverServerPublicKey('smk.example.com')
            expect(result.mlKemId).toBeUndefined()
            expect(result.mlKemKey).toBeUndefined()
        })

        it.each([
            [
                'a wrong key length',
                () => ({ mlKemPublicKeyId: 101, mlKemPublicKey: webSafe64FromBytes(new Uint8Array(1000)) }),
            ],
            ['a missing key', () => ({ mlKemPublicKeyId: 101 })],
            ['a missing key id', () => ({ mlKemPublicKey: webSafe64FromBytes(new Uint8Array(1568)) })],
            [
                'a key id below 100',
                () => ({ mlKemPublicKeyId: 7, mlKemPublicKey: webSafe64FromBytes(new Uint8Array(1568)) }),
            ],
        ])('ignores the ML-KEM key with %s and keeps the EC key', async (_name, extra) => {
            jest.spyOn(platform, 'get').mockResolvedValue(
                jsonResponse({ serverPublicKeyId: 1000, serverPublicKey: webSafe64FromBytes(serverKey), ...extra() })
            )
            const result = await discoverServerPublicKey('smk.example.com')
            expect(result.id).toBe(1000)
            expect(result.mlKemId).toBeUndefined()
            expect(result.mlKemKey).toBeUndefined()
        })

        it('refetches once on a key error and sends QRC again with a new key', async () => {
            await qrcConfig(MlKemVariant.ML_KEM_1024)
            const endpoint = new KeeperEndpoint(config)
            const newEc = await platform.generateECKeyPair()
            const newMl = mlKemKeygen(MlKemVariant.ML_KEM_1024).publicKey
            const get = jest
                .spyOn(platform, 'get')
                .mockResolvedValue(jsonResponse(keyReply(newEc.publicKey, newMl, { ec: 1001, ml: 102 })))
            const post = jest.spyOn(platform, 'post').mockResolvedValue(keyError())
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({ code: 'server_key_changed' })
            expect(get).toHaveBeenCalledTimes(1)
            // QRC with the new key. No EC retry.
            expect(post).toHaveBeenCalledTimes(2)
            expect(sent(post, 1).publicKeyId).toBe(102)
            expect(sent(post, 1).qrcMessageKey?.ecKeyId).toBe(1001)
        })

        it('does not fall back to EC when the refetched key is unchanged', async () => {
            const { ec, ml } = await qrcConfig(MlKemVariant.ML_KEM_1024)
            const endpoint = new KeeperEndpoint(config)
            const get = jest
                .spyOn(platform, 'get')
                .mockResolvedValue(jsonResponse(keyReply(ec.publicKey, ml.publicKey)))
            const post = jest.spyOn(platform, 'post').mockResolvedValue(keyError())
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({ code: 'server_key_changed' })
            expect(get).toHaveBeenCalledTimes(1)
            expect(post).toHaveBeenCalledTimes(1)
            expect(sent(post, 0).publicKeyId).toBe(ML_KEM_ID)
        })

        it('refetches a pinned key once and does not fall back to EC when the key is unchanged', async () => {
            const ec = await platform.generateECKeyPair()
            const ml = mlKemKeygen(MlKemVariant.ML_KEM_1024)
            config.serverPublicKey = {
                id: SMK_KEY_ID,
                key: ec.publicKey,
                mlKemId: ML_KEM_ID,
                mlKemKey: ml.publicKey,
                fingerprint: await fingerprintOf(ec.publicKey),
            }
            const endpoint = new KeeperEndpoint(config)
            const get = jest
                .spyOn(platform, 'get')
                .mockResolvedValue(
                    jsonResponse(keyReply(ec.publicKey, ml.publicKey, { ec: SMK_KEY_ID, ml: ML_KEM_ID }))
                )
            const post = jest.spyOn(platform, 'post').mockResolvedValue(keyError())
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({ code: 'server_key_changed' })
            expect(get).toHaveBeenCalledTimes(1)
            expect(post).toHaveBeenCalledTimes(1)
            expect(Array.from(config.serverPublicKey!.key)).toEqual(Array.from(ec.publicKey))
        })

        it('rejects a changed ML-KEM key of a pinned EC key and does not adopt it', async () => {
            const ec = await platform.generateECKeyPair()
            config.serverPublicKey = {
                id: SMK_KEY_ID,
                key: ec.publicKey,
                mlKemId: ML_KEM_ID,
                mlKemKey: mlKemKeygen(MlKemVariant.ML_KEM_1024).publicKey,
                fingerprint: await fingerprintOf(ec.publicKey),
            }
            const oldMl = config.serverPublicKey.mlKemKey
            const endpoint = new KeeperEndpoint(config)
            const newMl = mlKemKeygen(MlKemVariant.ML_KEM_1024).publicKey
            const get = jest
                .spyOn(platform, 'get')
                .mockResolvedValue(jsonResponse(keyReply(ec.publicKey, newMl, { ec: SMK_KEY_ID, ml: 102 })))
            const post = jest.spyOn(platform, 'post').mockResolvedValue(keyError())
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({ code: 'server_key_changed' })
            expect(get).toHaveBeenCalledTimes(1)
            expect(post).toHaveBeenCalledTimes(1)
            expect(config.serverPublicKey!.mlKemId).toBe(ML_KEM_ID)
            expect(Array.from(config.serverPublicKey!.mlKemKey!)).toEqual(Array.from(oldMl!))
        })

        it.each(['EC key', 'ML-KEM key id'])('rejects a changed %s of a pinned key', async (change) => {
            const ec = await platform.generateECKeyPair()
            const ml = mlKemKeygen(MlKemVariant.ML_KEM_1024).publicKey
            config.serverPublicKey = {
                id: SMK_KEY_ID,
                key: ec.publicKey,
                mlKemId: ML_KEM_ID,
                mlKemKey: ml,
                fingerprint: await fingerprintOf(ec.publicKey),
            }
            const endpoint = new KeeperEndpoint(config)
            const newEc = change === 'EC key' ? (await platform.generateECKeyPair()).publicKey : ec.publicKey
            const newMlId = change === 'ML-KEM key id' ? 102 : ML_KEM_ID
            jest.spyOn(platform, 'get').mockResolvedValue(
                jsonResponse(keyReply(newEc, ml, { ec: SMK_KEY_ID, ml: newMlId }))
            )
            jest.spyOn(platform, 'post').mockResolvedValue(keyError())
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({ code: 'server_key_changed' })
            expect(Array.from(config.serverPublicKey!.key)).toEqual(Array.from(ec.publicKey))
            expect(config.serverPublicKey!.mlKemId).toBe(ML_KEM_ID)
        })

        it('rejects a refetched key without an ML-KEM key and keeps QRC', async () => {
            await qrcConfig(MlKemVariant.ML_KEM_1024)
            const endpoint = new KeeperEndpoint(config)
            const oldKey = config.serverPublicKey
            const newEc = await platform.generateECKeyPair()
            jest.spyOn(platform, 'get').mockResolvedValue(
                jsonResponse({ serverPublicKeyId: 1001, serverPublicKey: webSafe64FromBytes(newEc.publicKey) })
            )
            const post = jest.spyOn(platform, 'post').mockResolvedValue(keyError())
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({
                code: 'server_key_changed',
                detail: { keyId: 1001 },
            })
            expect(post).toHaveBeenCalledTimes(1)
            expect(config.serverPublicKey).toBe(oldKey)
            expect(sent(post, 0).qrcMessageKey).toBeTruthy()
            const next = Authentication.ApiRequest.decode(await endpoint.prepareRequest({}))
            expect(next.publicKeyId).toBe(ML_KEM_ID)
            expect(next.qrcMessageKey).toBeTruthy()
        })

        it('keeps EC only when the key has no ML-KEM key, even after a refetch returns one', async () => {
            const endpoint = new KeeperEndpoint(config)
            const newEc = await platform.generateECKeyPair()
            const newMl = mlKemKeygen(MlKemVariant.ML_KEM_1024).publicKey
            jest.spyOn(platform, 'get').mockResolvedValue(
                jsonResponse(keyReply(newEc.publicKey, newMl, { ec: 1001, ml: 102 }))
            )
            const post = jest.spyOn(platform, 'post').mockResolvedValue(keyError())
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({ code: 'server_key_changed' })
            expect(post).toHaveBeenCalledTimes(2)
            expect(sent(post, 1).publicKeyId).toBe(1001)
            expect(sent(post, 1).qrcMessageKey).toBeFalsy()
        })
    })
})
