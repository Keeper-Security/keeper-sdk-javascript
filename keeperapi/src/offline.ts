import { KeyWrapper, platform } from './platform'

export interface WrappedClientKey {
    salt: Uint8Array
    iterations: number
    encryptedClientKey: Uint8Array
}

async function deriveWrappingKey(password: KeyWrapper, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
    if (!salt.length || !Number.isSafeInteger(iterations) || iterations < 1) {
        throw new Error('Invalid client key wrapping parameters')
    }
    return platform.deriveKeyV2('data_key', password, salt, iterations)
}

export async function wrapClientKey(
    password: KeyWrapper,
    salt: Uint8Array,
    iterations: number,
    clientKey: Uint8Array
): Promise<Uint8Array> {
    const wrappingKey = await deriveWrappingKey(password, salt, iterations)
    return platform.aesGcmEncrypt(clientKey, wrappingKey)
}

export async function unwrapClientKey(
    password: KeyWrapper,
    { salt, iterations, encryptedClientKey }: WrappedClientKey
): Promise<Uint8Array> {
    const wrappingKey = await deriveWrappingKey(password, salt, iterations)
    const clientKey = await platform.aesGcmDecrypt(encryptedClientKey, wrappingKey)
    if (clientKey.length !== 32) throw new Error('Invalid client key')
    return clientKey
}
