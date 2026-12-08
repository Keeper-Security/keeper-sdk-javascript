/** @jest-environment jsdom */

import { createHmac, pbkdf2Sync } from 'node:crypto'
import { browserPlatform } from '../browser/platform'
import { unwrapClientKey, wrapClientKey } from '../offline'
import { connectPlatform, platform } from '../platform'

const passphrase = 'correct horse battery staple'
const password = () => platform.wrapPassword(platform.stringToBytes(passphrase))
const clientKey = new Uint8Array(32).fill(42)
const salt = new Uint8Array(16).fill(7)
const iterations = 1000

describe('browser client key wrapping', () => {
    beforeEach(() => connectPlatform(browserPlatform))

    it('wraps with the Vault data_key PBKDF2-SHA512 and HMAC-SHA256 derivation', async () => {
        const derived = pbkdf2Sync(`data_key${passphrase}`, salt, iterations, 64, 'sha512')
        const wrappingKey = createHmac('sha256', derived).update('data_key').digest()
        const encryptedClientKey = await wrapClientKey(password(), salt, iterations, clientKey)
        expect(Array.from(await platform.aesGcmDecrypt(encryptedClientKey, wrappingKey))).toEqual(Array.from(clientKey))
    })

    it('rejects a wrong password or tampered ciphertext', async () => {
        const encryptedClientKey = await wrapClientKey(password(), salt, iterations, clientKey)
        const wrapped = { salt, iterations, encryptedClientKey }
        const wrong = platform.wrapPassword(platform.stringToBytes('wrong'))
        await expect(unwrapClientKey(wrong, wrapped)).rejects.toThrow()

        encryptedClientKey[encryptedClientKey.length - 1] ^= 1
        await expect(unwrapClientKey(password(), wrapped)).rejects.toThrow()
    })
})
