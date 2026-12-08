/** @jest-environment jsdom */

import { browserPlatform } from '../browser/platform'
import { nodePlatform } from '../node/platform'
import { createLocalVaultContext } from '../localVaultContext'
import { connectPlatform } from '../platform'

const username = 'user@example.com'

const platforms = [
    { name: 'Node', sdkPlatform: nodePlatform },
    { name: 'browser', sdkPlatform: browserPlatform },
]

afterEach(() => jest.restoreAllMocks())

describe.each(platforms)('$name local vault context', ({ sdkPlatform }) => {
    beforeEach(() => connectPlatform(sdkPlatform))

    it('decrypts Keeper AES-GCM cache data without authenticated capabilities or network calls', async () => {
        const network = [
            jest.spyOn(sdkPlatform, 'get'),
            jest.spyOn(sdkPlatform, 'post'),
            jest.spyOn(sdkPlatform, 'fileUpload'),
            jest.spyOn(sdkPlatform, 'createWebsocket'),
        ]
        const clientKey = Buffer.alloc(32, 42)
        const accountUid = Buffer.from([1, 2, 3])
        const plaintext = Uint8Array.of(1, 2, 3)
        const ciphertext = await nodePlatform.aesGcmEncrypt(plaintext, clientKey)
        const context = createLocalVaultContext({ username, accountUid, clientKey })
        clientKey.fill(0)
        accountUid.fill(0)
        context.accountUid.fill(0)

        expect(context.username).toBe(username)
        expect(context.accountUid).toEqual(Uint8Array.of(1, 2, 3))
        expect(Array.from(await context.decrypt(ciphertext))).toEqual(Array.from(plaintext))
        expect(Object.keys(context).sort()).toEqual(['accountUid', 'close', 'decrypt', 'username'])
        network.forEach((transport) => expect(transport).not.toHaveBeenCalled())
    })

    it('rejects tampered data and does not release plaintext after close', async () => {
        const clientKey = new Uint8Array(32).fill(42)
        const ciphertext = await nodePlatform.aesGcmEncrypt(Uint8Array.of(7), clientKey)
        const context = createLocalVaultContext({ username, accountUid: Uint8Array.of(1), clientKey })
        const tampered = Uint8Array.from(ciphertext)
        tampered[tampered.length - 1] ^= 1
        await expect(context.decrypt(tampered)).rejects.toThrow()

        const pending = context.decrypt(ciphertext)
        context.close()
        await expect(pending).rejects.toThrow('closed')
        await expect(context.decrypt(ciphertext)).rejects.toThrow('closed')
    })
})

it('rejects invalid key length and missing account identity', () => {
    const input = { username, accountUid: Uint8Array.of(1), clientKey: new Uint8Array(32) }
    expect(() => createLocalVaultContext({ ...input, clientKey: new Uint8Array(16) })).toThrow('32-byte')
    expect(() => createLocalVaultContext({ ...input, accountUid: new Uint8Array() })).toThrow('account identity')
})
