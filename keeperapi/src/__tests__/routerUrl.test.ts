/**
 * @jest-environment jsdom
 */
import { getKeeperRouterUrl, parseRouterUrl } from '../utils'
import { discoverServerPublicKey } from '../endpoint'
import { platform, connectPlatform } from '../platform'
import { browserPlatform } from '../browser/platform'

describe('parseRouterUrl', () => {
    it.each([
        ['https://r.example.com', 'https://r.example.com'],
        ['https://r.example.com:8443', 'https://r.example.com:8443'],
    ])('accepts %s', (input, out) => expect(parseRouterUrl(input)).toBe(out))

    it.each([
        'http://r.example.com',
        'https://',
        'https://u:p@r.example.com',
        'https://r.example.com/path',
        'https://r.example.com/',
        'https://r.example.com?q=1',
        'https://r.example.com#f',
        'not a url',
        42,
        undefined,
    ])('ignores %p', (input) => expect(parseRouterUrl(input)).toBeUndefined())
})

describe('getKeeperRouterUrl', () => {
    it('keeps the cloud URL', () => {
        expect(getKeeperRouterUrl('keepersecurity.com', 'api/x')).toBe('https://connect.keepersecurity.com/api/x')
        expect(getKeeperRouterUrl('govcloud.keepersecurity.us', 'api/x')).toBe(
            'https://connect.keepersecurity.us/api/x'
        )
    })
    it('uses routerUrl for a self-managed host', () => {
        expect(
            getKeeperRouterUrl('10.0.0.99', 'api/x', { selfManaged: true, routerUrl: 'https://r.example.com:8443' })
        ).toBe('https://r.example.com:8443/api/x')
    })
    it('throws and does not guess connect.<host> without routerUrl', () => {
        expect(() => getKeeperRouterUrl('10.0.0.99', 'api/x', { selfManaged: true })).toThrow('Router is not available')
    })
})

describe('discoverServerPublicKey routerUrl', () => {
    beforeAll(() => connectPlatform(browserPlatform))
    const discover = async (extra: object) => {
        const key = (await platform.generateECKeyPair()).publicKey
        jest.spyOn(platform, 'get').mockResolvedValue({
            statusCode: 200,
            headers: new Headers(),
            data: platform.stringToBytes(
                JSON.stringify({ serverPublicKey: platform.bytesToBase64(key), serverPublicKeyId: 7, ...extra })
            ),
        } as any)
        return discoverServerPublicKey('smk.example.com')
    }
    it('returns a valid routerUrl', async () => {
        expect((await discover({ routerUrl: 'https://r.example.com' })).routerUrl).toBe('https://r.example.com')
    })
    it('ignores an invalid routerUrl without failing', async () => {
        expect((await discover({ routerUrl: 'https://r.example.com/p' })).routerUrl).toBeUndefined()
    })
    it('has no routerUrl when absent', async () => {
        expect((await discover({})).routerUrl).toBeUndefined()
    })
})

describe('discoverServerPublicKey features', () => {
    beforeAll(() => connectPlatform(browserPlatform))
    const discover = async (extra: object) => {
        const key = (await platform.generateECKeyPair()).publicKey
        jest.spyOn(platform, 'get').mockResolvedValue({
            statusCode: 200,
            headers: new Headers(),
            data: platform.stringToBytes(
                JSON.stringify({ serverPublicKey: platform.bytesToBase64(key), serverPublicKeyId: 7, ...extra })
            ),
        } as any)
        return discoverServerPublicKey('smk.example.com')
    }
    it('returns the features object of booleans', async () => {
        expect((await discover({ features: { breachWatchLocal: false } })).features).toEqual({
            breachWatchLocal: false,
        })
    })
    it('drops a feature that is not a boolean', async () => {
        expect((await discover({ features: { a: true, b: 'yes', c: 1 } })).features).toEqual({ a: true })
    })
    it.each([[null], ['x'], [[true]], [42]])('has no features for %p', async (features) => {
        expect((await discover({ features })).features).toBeUndefined()
    })
    it('has no features when absent', async () => {
        expect((await discover({})).features).toBeUndefined()
    })
})
