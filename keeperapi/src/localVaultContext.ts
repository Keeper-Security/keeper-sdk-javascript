import { platform } from './platform'

export interface LocalVaultContext {
    readonly username: string
    readonly accountUid: Uint8Array
    decrypt(ciphertext: Uint8Array): Promise<Uint8Array>
    close(): void
}

/** Creates a decrypt-only context from an already-unlocked client key, not a Keeper session. */
export function createLocalVaultContext({
    username,
    accountUid,
    clientKey,
}: {
    username: string
    accountUid: Uint8Array
    clientKey: Uint8Array
}): LocalVaultContext {
    if (!username.trim() || !accountUid.length) throw new Error('Local vault context requires an account identity')
    if (clientKey.length !== 32) throw new Error('Local vault context requires a 32-byte client key')

    const uid = Uint8Array.from(accountUid)
    const key = Uint8Array.from(clientKey)
    const decrypt = platform.aesGcmDecrypt.bind(platform)
    let closed = false

    return Object.freeze({
        username,
        get accountUid() {
            return uid.slice()
        },
        async decrypt(ciphertext: Uint8Array) {
            if (closed) throw new Error('Local vault context is closed')
            const plaintext = await decrypt(ciphertext, key)
            if (closed) {
                plaintext.fill(0)
                throw new Error('Local vault context is closed')
            }
            return plaintext
        },
        close() {
            closed = true
            key.fill(0)
        },
    })
}
