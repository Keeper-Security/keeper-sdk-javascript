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

const SMK_KEY_ID = 7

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

    it('encrypts with the custom key id 7 and does not use ML-KEM', async () => {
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
            .mockResolvedValue(jsonResponse({ serverPublicKeyId: 8, serverPublicKey: webSafe64FromBytes(newKey) }))
        const post = jest
            .spyOn(platform, 'post')
            .mockResolvedValue(jsonResponse({ error: 'key', key_id: 8, message: 'key' }, 401))
        await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({ code: 'server_key_changed' })
        expect(get).toHaveBeenCalledTimes(1)
        expect(post).toHaveBeenCalledTimes(2)
        expect(Authentication.ApiRequest.decode(post.mock.calls[1][1] as Uint8Array).publicKeyId).toBe(8)
        expect(config.serverPublicKey?.id).toBe(8)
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
            const get = discovery(8, newKey)
            const post = jest.spyOn(platform, 'post').mockResolvedValue(jsonResponse(KEY_ERROR, 401))
            const endpoint = new KeeperEndpoint(config)
            await expect(endpoint.executeRest(loginMessage())).rejects.toMatchObject({
                code: 'server_key_changed',
                detail: { keyId: 8, fingerprint: await fingerprintOf(newKey) },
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
        const mockGet = (body: unknown, statusCode = 200) =>
            jest.spyOn(platform, 'get').mockResolvedValue(jsonResponse(body, statusCode))

        it('returns the key and fingerprint', async () => {
            const fp = await fingerprintOf(serverKey)
            const get = mockGet({ serverPublicKeyId: 7, serverPublicKey: webSafe64FromBytes(serverKey), extra: 1 })
            const result = await discoverServerPublicKey('smk.example.com', fp)
            expect(get.mock.calls[0][0]).toMatch(/^https:\/\/smk\.example\.com\/api\/rest\/[^/]*$/)
            expect(result.id).toBe(7)
            expect(Array.from(result.key)).toEqual(Array.from(serverKey))
            expect(result.fingerprint).toBe(fp)
        })

        it('rejects a key that is not 65 bytes', async () => {
            mockGet({ serverPublicKeyId: 7, serverPublicKey: webSafe64FromBytes(serverKey.slice(0, 64)) })
            await expect(discoverServerPublicKey('smk.example.com')).rejects.toMatchObject({
                code: 'server_key_invalid',
                message: 'The server sent a key that this app cannot use. Contact your administrator.',
            })
        })

        it('rejects a key that does not start with 0x04', async () => {
            const bad = serverKey.slice()
            bad[0] = 0x02
            mockGet({ serverPublicKeyId: 7, serverPublicKey: webSafe64FromBytes(bad) })
            await expect(discoverServerPublicKey('smk.example.com')).rejects.toMatchObject({
                code: 'server_key_invalid',
                message: 'The server sent a key that this app cannot use. Contact your administrator.',
            })
        })

        it('rejects a fingerprint mismatch', async () => {
            mockGet({ serverPublicKeyId: 7, serverPublicKey: webSafe64FromBytes(serverKey) })
            await expect(discoverServerPublicKey('smk.example.com', 'SHA256:wrong')).rejects.toMatchObject({
                code: 'fingerprint_mismatch',
                message:
                    'The server key does not match the key that your administrator set. Contact your administrator.',
                detail: { expected: 'SHA256:wrong' },
            })
        })

        it('accepts standard base64 key input', async () => {
            mockGet({ serverPublicKeyId: 7, serverPublicKey: platform.bytesToBase64(serverKey) })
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
})
