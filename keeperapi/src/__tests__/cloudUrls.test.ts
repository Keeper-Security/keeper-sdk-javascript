/**
 * @jest-environment jsdom
 */
import { KeeperEndpoint } from '../endpoint'
import { platform, connectPlatform } from '../platform'
import { browserPlatform } from '../browser/platform'
import { ClientConfigurationInternal } from '../configuration'
import { Authentication } from '../proto'
import { getKeeperPushSocketUrl, getKeeperRouterUrl } from '../utils'
import { preLoginMessage } from '../restMessages'

const cloudHosts = [
    'keepersecurity.com',
    'keepersecurity.eu',
    'keepersecurity.com.au',
    'keepersecurity.ca',
    'keepersecurity.jp',
    'dev.keepersecurity.com',
    'qa.keepersecurity.com',
    'dev.keepersecurity.eu',
    'qa.keepersecurity.eu',
]

describe('cloud URL helpers without serverPublicKey', () => {
    it.each(cloudHosts)('router URL of %s is connect.<host>', (host) => {
        expect(getKeeperRouterUrl(host, 'api/x')).toBe(`https://connect.${host}/api/x`)
    })
    it('router URL of GovCloud is connect.keepersecurity.us', () => {
        expect(getKeeperRouterUrl('govcloud.keepersecurity.us', 'api/x')).toBe(
            'https://connect.keepersecurity.us/api/x'
        )
    })
    it.each(cloudHosts)('push URL of %s is push.services.<host>', (host) => {
        expect(getKeeperPushSocketUrl(host)).toBe(`wss://push.services.${host}/wss_open_connection`)
    })
    it('push URL of GovCloud is push.services.keepersecurity.us', () => {
        expect(getKeeperPushSocketUrl('govcloud.keepersecurity.us')).toBe(
            'wss://push.services.keepersecurity.us/wss_open_connection'
        )
    })
})

describe('KeeperEndpoint cloud behaviour without serverPublicKey', () => {
    let config: ClientConfigurationInternal

    beforeAll(() => connectPlatform(browserPlatform))

    beforeEach(async () => {
        const ecdh = await platform.generateECKeyPair()
        config = {
            host: 'keepersecurity.com',
            deviceConfig: {
                deviceToken: new Uint8Array([1, 2, 3]),
                privateKey: ecdh.privateKey,
                publicKey: ecdh.publicKey,
                deviceName: 'Test Device',
            },
            clientVersion: 'ec17.6.0',
        }
    })
    afterEach(() => jest.restoreAllMocks())

    const reply = (text: string) => ({ statusCode: 400, headers: new Headers(), data: platform.stringToBytes(text) })

    it('keeps the default transmission key ids', async () => {
        const key = await new KeeperEndpoint(config).getTransmissionKey()
        expect(key.ecKeyId).toBe(10)
        expect(key.mlKemKeyId).toBe(136)
    })

    it('getPreLogin follows region_redirect', async () => {
        const endpoint = new KeeperEndpoint(config)
        const urls: string[] = []
        const post = jest.spyOn(platform, 'post').mockImplementation(async (url: string) => {
            urls.push(url)
            if (urls.length === 1) {
                return reply(JSON.stringify({ error: 'region_redirect', region_host: 'keepersecurity.eu' })) as any
            }
            const key = (await endpoint.getTransmissionKey()).key
            const body = Authentication.PreLoginResponse.encode({}).finish()
            return {
                statusCode: 200,
                headers: new Headers(),
                data: await platform.aesGcmEncrypt(body, key),
            } as any
        })
        endpoint.deviceToken = new Uint8Array([1, 2, 3])
        await endpoint.getPreLogin('user@example.com')
        expect(post).toHaveBeenCalledTimes(2)
        expect(urls[0]).toMatch(/^https:\/\/keepersecurity\.com\//)
        expect(urls[1]).toMatch(/^https:\/\/keepersecurity\.eu\//)
    })

    it('executeRest failure throws a plain Error with the server text', async () => {
        jest.spyOn(platform, 'post').mockResolvedValue(reply('server says no') as any)
        const endpoint = new KeeperEndpoint(config)
        const message = preLoginMessage({
            authRequest: { clientVersion: 'ec17.6.0', username: 'u', encryptedDeviceToken: new Uint8Array([1]) },
            loginType: Authentication.LoginType.NORMAL,
        })
        const error = await endpoint.executeRest(message).catch((e) => e)
        expect(error).toBeInstanceOf(Error)
        expect(error.constructor).toBe(Error)
        expect(error.message).toBe('server says no')
    })
})
