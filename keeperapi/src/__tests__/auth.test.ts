/**
 * @jest-environment jsdom
 */

import {
    Auth,
    createEncryptionParams,
    decryptEncryptionParams,
    InvalidKdfParametersError,
    LoginV3ResultEnum,
    UserType,
    validateKdfParameters,
} from '../auth'
import { browserPlatform } from '../browser/platform'
import { unwrapClientKey } from '../offline'
import type { OfflinePasswordEnrollment } from '../configuration'
import { KeeperEnvironment } from '../endpoint'
import { logger } from '../log'
import { nodePlatform } from '../node/platform'
import { connectPlatform, KeyWrapper, platform } from '../platform'
import { Authentication } from '../proto'
import { logoutV3Message } from '../restMessages'
import { wrapPassword } from '../utils'

function loginResponse(...salt: Authentication.ISalt[]) {
    return Object.assign(
        new Authentication.LoginResponse({
            loginState: Authentication.LoginState.REQUIRES_AUTH_HASH,
            encryptedLoginToken: new Uint8Array([1, 2, 3]),
            salt,
        }),
        { keysInfo: new Authentication.KeysInfo() }
    )
}

describe.each([
    ['node', nodePlatform],
    ['browser', browserPlatform],
] as const)('authentication KDF policy (%s)', (_name, implementation) => {
    let auth: Auth
    let deriveKey: jest.SpyInstance
    let executeRest: jest.SpyInstance
    let loginSuccess: jest.SpyInstance

    beforeEach(() => {
        connectPlatform(implementation)
        auth = new Auth({
            host: KeeperEnvironment.DEV,
            deviceConfig: { deviceToken: new Uint8Array([1]) },
        })
        deriveKey = jest.spyOn(platform, 'deriveKey')
        executeRest = jest.spyOn(auth, 'executeRest').mockResolvedValue(new Authentication.LoginResponse())
        loginSuccess = jest.spyOn(auth, 'loginSuccess').mockResolvedValue(undefined)
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    it.each([
        ['missing salt', undefined, 100000],
        ['null salt', null, 100000],
        ['empty salt', new Uint8Array(), 100000],
        ['short salt', new Uint8Array(15), 100000],
        ['long salt', new Uint8Array(17), 100000],
        ['missing iterations', new Uint8Array(16), undefined],
        ['null iterations', new Uint8Array(16), null],
        ['fractional iterations', new Uint8Array(16), 100000.5],
        ['NaN iterations', new Uint8Array(16), NaN],
        ['infinite iterations', new Uint8Array(16), Infinity],
        ['unsafe iterations', new Uint8Array(16), Number.MAX_SAFE_INTEGER + 1],
    ])('rejects %s before deriving, storing, or submitting', async (_label, salt, iterations) => {
        const response = loginResponse({ salt, iterations })

        expect(() => validateKdfParameters(response.salt[0])).toThrow(InvalidKdfParametersError)
        await expect(auth.authHashLogin(response, 'test', wrapPassword('test-password'))).rejects.toMatchObject({
            name: 'InvalidKdfParametersError',
            code: 'invalid_kdf_parameters',
        })

        expect(deriveKey).not.toHaveBeenCalled()
        expect(executeRest).not.toHaveBeenCalled()
        expect(loginSuccess).not.toHaveBeenCalled()
        expect(auth.options.salt).toBeUndefined()
        expect(auth.options.iterations).toBeUndefined()
    })

    it.each([
        [10000, false, true],
        [999999, false, true],
        [1000000, false, false],
        [1000001, false, false],
        [1000000, true, false],
    ])(
        'handles %i iterations (alternate: %s, approval required: %s)',
        async (iterations, useAlternate, needsApproval) => {
            const approve = jest.fn().mockResolvedValue(true)
            configureApproval(approve)
            const salt = new Uint8Array(16).fill(7)
            const response = loginResponse({ salt, iterations })
            if (useAlternate) {
                response.salt = [
                    { salt: new Uint8Array(), iterations: 1 },
                    { name: 'alternate', salt, iterations },
                ]
            }
            const password = wrapPassword('test-password')

            await auth.authHashLogin(response, 'test', password, useAlternate)

            expect(approve.mock.calls).toEqual(needsApproval ? [[iterations]] : [])
            expect(deriveKey).toHaveBeenCalledWith(password, salt, iterations)
            expect(executeRest).toHaveBeenCalledTimes(1)
            expect(executeRest.mock.calls[0][0]).toMatchObject({
                path: 'authentication/validate_auth_hash',
                data: {
                    authResponse: expect.objectContaining({ length: 32 }),
                    encryptedLoginToken: response.encryptedLoginToken,
                },
            })
            expect(loginSuccess).toHaveBeenCalledTimes(1)
            expect(auth.options.salt).toEqual(salt)
            expect(auth.options.iterations).toBe(iterations)
        }
    )

    it('validates the selected alternate salt rather than the primary salt', async () => {
        const response = loginResponse({ salt: new Uint8Array(16), iterations: 100000 })
        response.salt.push({ name: 'alternate', salt: new Uint8Array(), iterations: 1 })

        await expect(auth.authHashLogin(response, 'test', wrapPassword('test-password'), true)).rejects.toMatchObject({
            code: 'kdf_iterations_below_minimum',
        })
        expect(deriveKey).not.toHaveBeenCalled()
        expect(executeRest).not.toHaveBeenCalled()
    })

    it.each([false, true])('reports the security concern (failure handler: %s)', async (withHandler) => {
        const onCommandFailure = jest.fn()
        const getPassword = jest.fn().mockResolvedValue('test-password')
        const approve = jest.fn().mockResolvedValue(true)
        auth.options.onLowKdfIterations = approve
        auth.options.enableLowKdfIterationUpgrade = withHandler
        auth.options.authUI3 = {
            getPassword,
            approveLowKdfIterations: approve,
            waitForDeviceApproval: jest.fn(),
            waitForTwoFactorCode: jest.fn(),
        }
        if (withHandler) {
            auth.options.onCommandFailure = onCommandFailure
        }
        jest.spyOn(auth, 'connect').mockResolvedValue(undefined)
        executeRest.mockResolvedValueOnce(loginResponse({ salt: new Uint8Array(16), iterations: 9999 }))

        const login = auth.loginV3({ username: 'test' })
        if (withHandler) {
            await expect(login).resolves.toEqual({ result: LoginV3ResultEnum.NOT_LOGGED_IN })
            expect(onCommandFailure).toHaveBeenCalledWith(
                expect.objectContaining({
                    result_code: 'kdf_iterations_below_minimum',
                    message: expect.stringContaining('Security concern'),
                })
            )
        } else {
            await expect(login).rejects.toMatchObject({ code: 'kdf_iterations_below_minimum' })
        }

        expect(getPassword).not.toHaveBeenCalled()
        expect(approve).not.toHaveBeenCalled()
        expect(deriveKey).not.toHaveBeenCalled()
        expect(executeRest).toHaveBeenCalledTimes(1)
        expect(loginSuccess).not.toHaveBeenCalled()
    })

    it.each(['missing', 'declined', 'failed'])('stops login when approval is %s', async (approval) => {
        auth.options.enableLowKdfIterationUpgrade = true
        if (approval !== 'missing') {
            configureApproval(async () => {
                if (approval === 'failed') throw new Error('UI closed')
                return false
            })
        }
        jest.spyOn(auth, 'connect').mockResolvedValue(undefined)
        executeRest.mockResolvedValueOnce(loginResponse({ salt: new Uint8Array(16), iterations: 10000 }))
        await expect(auth.loginV3({ username: 'test', password: 'test-password' })).rejects.toMatchObject({
            code: 'kdf_iterations_approval_required',
        })
        expect(deriveKey).not.toHaveBeenCalled()
        expect(executeRest).toHaveBeenCalledTimes(1)
    })

    it.each([
        [10000, false],
        [999999, true],
        [1000000, false],
    ])('checks %i before requesting the password (alternate: %s)', async (iterations, alternate) => {
        const order: string[] = []
        const salt = new Uint8Array(16).fill(7)
        const selected = { salt, iterations, name: alternate ? 'alternate' : undefined }
        const response = loginResponse(selected)
        if (alternate) response.salt.unshift({ salt: new Uint8Array(), iterations: 1 })

        const getPassword = mockPasswordPrompt(async () => {
            order.push('password')
            await Promise.resolve()
            salt.fill(3)
            selected.iterations = 1
            response.encryptedLoginToken.fill(9)
            return 'test-password'
        })
        const report = jest.fn(async () => {
            order.push('policy')
            await Promise.resolve()
            salt.fill(5)
            selected.iterations = 2
            return true
        })
        auth.options.onLowKdfIterations = report
        executeRest.mockResolvedValueOnce(response)

        await auth.loginV3({
            username: 'test',
            ...(alternate ? { loginType: Authentication.LoginType.ALTERNATE } : {}),
        })

        const low = iterations < 1000000
        expect(order).toEqual(low ? ['policy', 'password'] : ['password'])
        expect(report.mock.calls).toEqual(low ? [[iterations]] : [])
        expect(getPassword).toHaveBeenCalledWith(alternate)
        expect(deriveKey).toHaveBeenCalledWith(expect.anything(), new Uint8Array(16).fill(7), iterations)
        expect(executeRest.mock.calls[1][0].data.encryptedLoginToken).toEqual(new Uint8Array([1, 2, 3]))
    })

    it.each(['malformed salt', 'malformed count', 'declined', 'callback error'])(
        'stops before password entry on %s',
        async (scenario) => {
            const getPassword = mockPasswordPrompt()
            const cause = new Error('UI closed')
            const report = jest.fn(async () => {
                if (scenario === 'callback error') throw cause
                return false
            })
            auth.options.onLowKdfIterations = report
            auth.options.enableLowKdfIterationUpgrade = true
            const response = loginResponse({
                salt: new Uint8Array(scenario === 'malformed salt' ? 15 : 16),
                iterations: scenario === 'malformed count' ? 10000.5 : 10000,
            })
            executeRest.mockResolvedValueOnce(response)
            const login = auth.loginV3({ username: 'test' })
            if (scenario.startsWith('malformed')) {
                await expect(login).rejects.toBeInstanceOf(InvalidKdfParametersError)
                expect(report).not.toHaveBeenCalled()
            } else {
                await expect(login).rejects.toMatchObject({
                    code: 'kdf_iterations_approval_required',
                    ...(scenario === 'callback error' ? { cause } : {}),
                })
                expect(report).toHaveBeenCalledWith(10000)
            }
            expect(getPassword).not.toHaveBeenCalled()
            expect(deriveKey).not.toHaveBeenCalled()
            expect(executeRest).toHaveBeenCalledTimes(1)
            expect(loginSuccess).not.toHaveBeenCalled()
        }
    )

    it('does not reuse approval on a retry or a new login with a supplied password', async () => {
        const getPassword = mockPasswordPrompt()
        const cause = new Error('approval interrupted')
        const report = jest.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(cause).mockResolvedValueOnce(false)
        const onCommandFailure = jest.fn()
        auth.options.onCommandFailure = onCommandFailure
        auth.options.onLowKdfIterations = report
        const first = loginResponse({ salt: new Uint8Array(16), iterations: 10000 })
        const second = loginResponse({ salt: new Uint8Array(16).fill(1), iterations: 999999 })
        executeRest
            .mockResolvedValueOnce(first)
            .mockRejectedValueOnce(new Error('wrong password'))
            .mockResolvedValueOnce(second)
            .mockResolvedValueOnce(first)

        const payload = { username: 'test', password: 'test-password' }
        await expect(auth.loginV3(payload)).resolves.toEqual({ result: LoginV3ResultEnum.NOT_LOGGED_IN })
        expect(onCommandFailure.mock.calls.map(([failure]) => failure.result_code)).toEqual([
            'auth_failed',
            'kdf_iterations_approval_required',
        ])
        expect(onCommandFailure.mock.calls[1][0].cause).toBe(cause)

        await expect(auth.loginV3(payload)).resolves.toEqual({ result: LoginV3ResultEnum.NOT_LOGGED_IN })
        expect(report.mock.calls).toEqual([[10000], [999999], [10000]])
        expect(getPassword).not.toHaveBeenCalled()
        expect(deriveKey).toHaveBeenCalledTimes(1)
        expect(executeRest.mock.calls.map(([message]) => message.path)).toEqual([
            'authentication/start_login',
            'authentication/validate_auth_hash',
            'authentication/start_login',
            'authentication/start_login',
        ])
    })

    function mockPasswordPrompt(getPassword = async () => 'test-password') {
        const prompt = jest.fn(getPassword)
        auth.options.authUI3 = {
            getPassword: prompt,
            waitForDeviceApproval: jest.fn(),
            waitForTwoFactorCode: jest.fn(),
        }
        jest.spyOn(auth, 'connect').mockResolvedValue(undefined)
        return prompt
    }

    it('does not derive or submit while approval is pending', async () => {
        let approve!: (approved: boolean) => void
        const approval = new Promise<boolean>((resolve) => {
            approve = resolve
        })
        configureApproval(() => approval)
        const response = loginResponse({ salt: new Uint8Array(16), iterations: 10000 })
        const login = auth.authHashLogin(response, 'test', wrapPassword('test-password'))

        expect(deriveKey).not.toHaveBeenCalled()
        expect(executeRest).not.toHaveBeenCalled()
        approve(true)
        await login
        expect(deriveKey).toHaveBeenCalledTimes(1)
        expect(executeRest).toHaveBeenCalledTimes(1)
    })

    it('refuses a region redirect on a self-managed server', async () => {
        auth.options.serverPublicKey = { id: 1000, key: new Uint8Array(65) }
        const onRegionChanged = jest.fn()
        auth.options.onRegionChanged = onRegionChanged
        Object.assign(auth, { socket: { getIsConnected: () => true, registerLogin: jest.fn(), onOpen: jest.fn() } })
        executeRest.mockResolvedValue(
            new Authentication.LoginResponse({
                loginState: Authentication.LoginState.REGION_REDIRECT,
                stateSpecificValue: 'other.example.com',
            })
        )
        await expect(auth.loginV3({ username: 'test', password: 'test-password' })).rejects.toMatchObject({
            code: 'server_redirect_refused',
        })
        expect(auth.options.host).toBe(KeeperEnvironment.DEV)
        expect(onRegionChanged).not.toHaveBeenCalled()
    })

    it.each([
        [10000, true],
        [999999, false],
        [1000000, true],
    ])('hands %i iterations to the application only in the reporting range', async (iterations, allow) => {
        const onLowKdfIterations = jest.fn(async () => {
            expect(deriveKey).not.toHaveBeenCalled()
            expect(executeRest).not.toHaveBeenCalled()
            return allow
        })
        auth.options.onLowKdfIterations = onLowKdfIterations
        const response = loginResponse({ salt: new Uint8Array(16), iterations })
        const login = auth.authHashLogin(response, 'test', wrapPassword('test-password'))
        if (allow) {
            await login
            expect(executeRest).toHaveBeenCalledTimes(1)
            expect(loginSuccess).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), false)
        } else {
            await expect(login).rejects.toMatchObject({ code: 'kdf_iterations_approval_required' })
            expect(deriveKey).not.toHaveBeenCalled()
            expect(executeRest).not.toHaveBeenCalled()
        }
        expect(onLowKdfIterations.mock.calls).toEqual(iterations === 1000000 ? [] : [[iterations]])
    })

    it.each(['upgraded', 'failed', 'restricted', 'alternate', 'default', 'disabled'])(
        'handles post-login upgrade: %s',
        async (outcome) => {
            const password = wrapPassword('test-password')
            const dataKey = new Uint8Array(32).fill(42)
            const encryptedDataKey = await createEncryptionParams(password, dataKey, 10000)
            const useAlternate = outcome === 'alternate'
            const registerLogin = jest.fn()
            const saveSessionParameters = jest.fn().mockResolvedValue(undefined)
            Object.assign(auth, { socket: { getIsConnected: () => true, registerLogin, onOpen: jest.fn() } })
            Object.assign(auth.options.sessionStorage!, { saveSessionParameters })
            const loadSummary = jest.spyOn(auth, 'loadAccountSummary').mockResolvedValue(undefined)
            const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {})
            loginSuccess.mockRestore()
            const approve = jest.fn().mockResolvedValue(true)
            configureApproval(approve)
            const onLowKdfIterations = jest.fn().mockResolvedValue(true)
            if (outcome === 'upgraded') {
                auth.options.onLowKdfIterations = onLowKdfIterations
            }
            if (outcome === 'default' || outcome === 'disabled') {
                auth.options.enableLowKdfIterationUpgrade = outcome === 'default' ? undefined : false
            }
            executeRest.mockResolvedValueOnce(
                new Authentication.LoginResponse({
                    loginState: Authentication.LoginState.LOGGED_IN,
                    sessionTokenType:
                        outcome === 'restricted'
                            ? Authentication.SessionTokenType.RESTRICT
                            : Authentication.SessionTokenType.NO_RESTRICTION,
                    encryptedSessionToken: new Uint8Array([1]),
                    encryptedDataKey,
                    encryptedDataKeyType: Authentication.EncryptedDataKeyType.BY_PASSWORD,
                })
            )
            const upgraded = outcome === 'upgraded'
            const atUpgrade = jest.fn()
            if (upgraded || outcome === 'failed') {
                executeRest.mockImplementationOnce(async () => {
                    atUpgrade(loadSummary.mock.calls.length, Array.from(auth.dataKey ?? []), auth.sessionToken)
                    if (outcome === 'failed') throw new Error('Server error')
                    return { encryptedSessionToken: new Uint8Array([2]) }
                })
            }

            const response = loginResponse({
                name: useAlternate ? 'alternate' : undefined,
                salt: new Uint8Array(16),
                iterations: 10000,
            })
            await auth.authHashLogin(response, 'test', password, useAlternate)

            expect(onLowKdfIterations.mock.calls).toEqual(upgraded ? [[10000]] : [])
            expect(approve.mock.calls).toEqual(
                upgraded || outcome === 'default' || outcome === 'disabled' ? [] : [[10000]]
            )
            expect(executeRest).toHaveBeenCalledTimes(upgraded || outcome === 'failed' ? 2 : 1)
            expect(auth.options.iterations).toBe(upgraded ? 1000000 : 10000)
            expect(saveSessionParameters).toHaveBeenCalledTimes(1)
            expect(saveSessionParameters).toHaveBeenCalledWith(
                expect.objectContaining({ sessionToken: upgraded ? 'Ag' : 'AQ' })
            )
            if (upgraded) {
                expect(atUpgrade).toHaveBeenCalledWith(1, Array.from(dataKey), 'AQ')
                const { path, data } = executeRest.mock.calls[1][0]
                expect(path).toBe('authentication/change_master_password')
                expect(data.iterationsChange).toBe(true)
                expect(new DataView(data.authVerifier.buffer, data.authVerifier.byteOffset).getUint32(0)).toBe(
                    0x01000000 + 1000000
                )
                expect(Array.from(await decryptEncryptionParams(password, data.encryptionParams))).toEqual(
                    Array.from(dataKey)
                )
                expect(registerLogin).toHaveBeenLastCalledWith('Ag')
            }
            expect(warn).toHaveBeenCalledTimes(outcome === 'failed' ? 1 : 0)
        }
    )

    function configureApproval(approveLowKdfIterations: (iterations: number) => Promise<boolean>) {
        auth.options.enableLowKdfIterationUpgrade = true
        auth.options.authUI3 = {
            approveLowKdfIterations,
            waitForDeviceApproval: jest.fn(),
            waitForTwoFactorCode: jest.fn(),
        }
    }
})

describe('offline password enrollment', () => {
    const { EncryptedDataKeyType, LoginState, LoginType, SessionTokenType } = Authentication
    const master = new Authentication.Salt({ salt: new Uint8Array(16).fill(7), iterations: 10000 })
    const dataKey = new Uint8Array(32).fill(42)
    const clientKey = new Uint8Array(32).fill(15)

    let auth: Auth
    let password: KeyWrapper
    let executeRest: jest.SpyInstance
    let hasPasswordEnrollment: jest.Mock
    let savePasswordEnrollment: jest.Mock<void, [Auth, OfflinePasswordEnrollment]>

    beforeEach(() => {
        connectPlatform(nodePlatform)
        password = wrapPassword('test-password')
        hasPasswordEnrollment = jest.fn().mockResolvedValue(false)
        savePasswordEnrollment = jest.fn()
        auth = new Auth({
            host: KeeperEnvironment.DEV,
            clientVersion: 'ec17.0.0',
            deviceConfig: { deviceToken: new Uint8Array([1]) },
            offlineAccess: { hasPasswordEnrollment, savePasswordEnrollment },
        })
        Object.assign(auth, { socket: { getIsConnected: () => true, registerLogin: jest.fn(), onOpen: jest.fn() } })
        executeRest = jest.spyOn(auth, 'executeRest').mockRejectedValue(new Error('Unexpected REST request'))
    })

    afterEach(() => jest.restoreAllMocks())

    async function mockPasswordLogin(
        { encryptedDataKey, ...response }: Authentication.ILoginResponse = {},
        salts: Authentication.ISalt[] = [master]
    ) {
        executeRest
            .mockResolvedValueOnce(loginResponse(...salts))
            .mockResolvedValueOnce(
                new Authentication.LoginResponse({
                    loginState: LoginState.LOGGED_IN,
                    sessionTokenType: SessionTokenType.NO_RESTRICTION,
                    encryptedSessionToken: new Uint8Array([1]),
                    encryptedDataKeyType: EncryptedDataKeyType.BY_PASSWORD,
                    encryptedDataKey:
                        encryptedDataKey ?? (await createEncryptionParams(password, dataKey, master.iterations)),
                    ...response,
                })
            )
            .mockResolvedValueOnce({ clientKey: await platform.aesCbcEncrypt(clientKey, dataKey, true) })
    }

    it('saves a client key that unlocks with the upgraded KDF parameters', async () => {
        auth.options.enableLowKdfIterationUpgrade = true
        auth.options.onLowKdfIterations = async () => true
        await mockPasswordLogin()
        executeRest.mockResolvedValueOnce({ encryptedSessionToken: new Uint8Array([2]) })

        await auth.loginV3({ username: 'test', password })

        expect(savePasswordEnrollment).toHaveBeenCalledTimes(1)
        const [[signedInAuth, enrollment]] = savePasswordEnrollment.mock.calls
        expect(signedInAuth).toBe(auth)
        expect(enrollment.name).toBeUndefined()
        expect(enrollment).toMatchObject({ salt: auth.options.salt, iterations: 1000000 })
        expect(enrollment.salt).not.toEqual(master.salt)
        expect(Array.from(await unwrapClientKey(password, enrollment))).toEqual(Array.from(clientKey))
    })

    it('saves the selected alternate password KDF parameters', async () => {
        const alternate = {
            name: 'alternate',
            uid: new Uint8Array([9]),
            algorithm: 2,
            salt: new Uint8Array(16).fill(8),
            iterations: master.iterations,
        }
        const key = await platform.deriveKeyV2('data_key', password, alternate.salt, alternate.iterations)
        await mockPasswordLogin(
            {
                encryptedDataKeyType: EncryptedDataKeyType.BY_ALTERNATE,
                encryptedDataKey: await platform.aesGcmEncrypt(dataKey, key),
            },
            [master, alternate]
        )

        await auth.loginV3({ username: 'test', password, loginType: LoginType.ALTERNATE })

        expect(savePasswordEnrollment).toHaveBeenCalledWith(auth, expect.objectContaining(alternate))
    })

    it.each([
        ['the enrollment is already current', true, UserType.normal, SessionTokenType.NO_RESTRICTION],
        ['the session is restricted', false, UserType.normal, SessionTokenType.RESTRICT],
        ['the password comes from on-prem SSO', false, UserType.onsiteSso, SessionTokenType.NO_RESTRICTION],
    ])('does not save an enrollment when %s', async (_scenario, alreadyEnrolled, userType, sessionTokenType) => {
        auth.userType = userType
        hasPasswordEnrollment.mockResolvedValue(alreadyEnrolled)
        await mockPasswordLogin({ sessionTokenType })

        await auth.loginV3({ username: 'test', password })

        expect(auth.sessionToken).toBe('AQ')
        expect(savePasswordEnrollment).not.toHaveBeenCalled()
    })
})

describe('account key import into the platform cache', () => {
    let auth: Auth
    let importKey: jest.SpyInstance
    let importKeyEC: jest.SpyInstance
    let importKeyRSA: jest.SpyInstance
    const dataKey = new Uint8Array(32).fill(1)
    const privateKey = new Uint8Array([2])
    const eccPrivateKey = new Uint8Array([3])
    const eccPublicKey = new Uint8Array([4])

    beforeEach(() => {
        connectPlatform(nodePlatform)
        auth = new Auth({
            host: KeeperEnvironment.DEV,
            deviceConfig: { deviceToken: new Uint8Array([1]) },
        })
        Object.assign(auth, { socket: { getIsConnected: () => true, registerLogin: jest.fn(), onOpen: jest.fn() } })
        importKey = jest.spyOn(platform, 'importKey').mockResolvedValue(undefined)
        importKeyEC = jest.spyOn(platform, 'importKeyEC').mockResolvedValue(undefined)
        importKeyRSA = jest.spyOn(platform, 'importKeyRSA').mockResolvedValue(undefined)
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    function resumeWith(keys: object) {
        auth.options.sessionStorage = {
            getSessionParameters: jest.fn().mockResolvedValue({ sessionToken: 'AQ', ...keys }),
            saveSessionParameters: jest.fn(),
        } as any
        return auth.continueSession()
    }

    it('continueSession imports all account keys', async () => {
        await resumeWith({ dataKey, privateKey, eccPrivateKey, eccPublicKey })

        expect(importKey).toHaveBeenCalledWith('data', dataKey, undefined, true)
        expect(importKeyEC).toHaveBeenCalledWith('pk_ecc', eccPrivateKey, eccPublicKey, undefined, true)
        expect(importKeyRSA).toHaveBeenCalledWith('pk_rsa', privateKey, undefined, true)
    })

    it('continueSession skips missing keys (pre-ECC and EC-only accounts)', async () => {
        await resumeWith({ dataKey })

        expect(importKey).toHaveBeenCalledWith('data', dataKey, undefined, true)
        expect(importKeyEC).not.toHaveBeenCalled()
        expect(importKeyRSA).not.toHaveBeenCalled()
    })

    it('continueSession still resumes when an import fails', async () => {
        importKeyEC.mockRejectedValue(new Error('DataError'))
        const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {})

        await expect(resumeWith({ dataKey, eccPrivateKey, eccPublicKey })).resolves.toBeUndefined()

        expect(auth.sessionToken).toBe('AQ')
        expect(warn).toHaveBeenCalledTimes(1)
    })

    async function loginWithPassword() {
        const password = wrapPassword('test-password')
        jest.spyOn(auth, 'loadAccountSummary').mockResolvedValue(undefined)
        return auth.loginSuccess(
            new Authentication.LoginResponse({
                encryptedSessionToken: new Uint8Array([1]),
                encryptedDataKey: await createEncryptionParams(password, dataKey, 10000),
                encryptedDataKeyType: Authentication.EncryptedDataKeyType.BY_PASSWORD,
            }) as any,
            password
        )
    }

    it('loginSuccess imports the data key and skips keys the account does not have yet', async () => {
        await loginWithPassword()

        expect(importKey).toHaveBeenCalledTimes(1)
        const [keyId, key] = importKey.mock.calls[0]
        expect(keyId).toBe('data')
        expect(Array.from(key)).toEqual(Array.from(dataKey))
        expect(importKeyEC).not.toHaveBeenCalled()
        expect(importKeyRSA).not.toHaveBeenCalled()
    })

    it('loginSuccess still succeeds when an import fails', async () => {
        importKey.mockRejectedValue(new Error('DataError'))
        const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {})

        await expect(loginWithPassword()).resolves.toBeUndefined()

        expect(warn).toHaveBeenCalledTimes(1)
    })
})

describe('offline Auth', () => {
    let auth: Auth
    let endpointExecuteRestAction: jest.SpyInstance
    const onCommandFailure = jest.fn()

    beforeEach(() => {
        connectPlatform(browserPlatform)
        auth = new Auth({
            host: KeeperEnvironment.DEV,
            deviceConfig: { deviceToken: new Uint8Array([1]) },
            onCommandFailure,
        })
        endpointExecuteRestAction = jest.spyOn(auth._endpoint, 'executeRestAction').mockResolvedValue(undefined)
    })

    afterEach(() => {
        jest.restoreAllMocks()
        jest.clearAllMocks()
    })

    it('rejects with an offline error, reports it, and never reaches the endpoint', async () => {
        auth.offline = true

        const error = await auth.executeRestAction(logoutV3Message()).catch((e) => e)

        expect(error).toMatchObject({ result_code: 'offline', path: 'vault/logout_v3' })
        expect(onCommandFailure).toHaveBeenCalledWith(error)
        expect(endpointExecuteRestAction).not.toHaveBeenCalled()
    })

    it('sends requests when not offline, even without a session token', async () => {
        await auth.executeRestAction(logoutV3Message())

        expect(endpointExecuteRestAction).toHaveBeenCalledTimes(1)
        expect(onCommandFailure).not.toHaveBeenCalled()
    })

    it('can still log out locally', async () => {
        auth.offline = true

        await expect(auth.logout()).resolves.toBeUndefined()
    })
})
