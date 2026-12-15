import { normal64Bytes, PAM, platform, Router, webSafe64FromBytes } from '@keeper-security/keeperapi'
import { ActionManager } from '../../../KeeperSdk/src/pam/action/ActionManager'
import { rotatePamAction } from '../../../KeeperSdk/src/pam/action/rotateAction'
import { PAM_ACTION_ROTATE_TIMEOUT } from '../../../KeeperSdk/src/pam/action/actionConstants'
import { ResultCodes } from '../../../KeeperSdk/src/utils'
import { FakeAuth, PATHS } from '../../helpers/fakeAuth'
import { addRecord, addRotation, fromJsonBytes, InMemoryStorage, newUid } from '../../helpers/fixtures'

type Setup = {
    rotationInfo?: Partial<Router.IRouterRotationInfo>
    gatewayOnline?: boolean
    gatewayUid?: string | null
}

async function setup(options: Setup = {}) {
    const storage = new InMemoryStorage()
    const auth = new FakeAuth()
    const user = await addRecord(storage, { type: 'pamUser', title: 'db admin' })
    const configurationUid = newUid()
    const resourceUid = newUid()
    const gatewayUid = options.gatewayUid === undefined ? newUid() : options.gatewayUid

    auth.on(PATHS.rotationInfo, () => ({
        status: Router.RouterRotationStatus.RRS_ONLINE,
        configurationUid: normal64Bytes(configurationUid),
        resourceUid: normal64Bytes(resourceUid),
        pwdComplexity: 'stored-complexity',
        ...options.rotationInfo,
    }))
        .on(PATHS.configurationController, () => ({
            controllerUid: gatewayUid ? normal64Bytes(gatewayUid) : undefined,
        }))
        .on(PATHS.onlineControllers, () => ({
            controllers:
                options.gatewayOnline === false || !gatewayUid ? [] : [{ controllerUid: normal64Bytes(gatewayUid) }],
        }))
        .on(PATHS.sendControllerMessage, () => ({ payload: '{"is_ok":true,"is_scheduled":true}' }))

    return { storage, auth, user, configurationUid, resourceUid, gatewayUid }
}

describe('rotatePamAction - single record', () => {
    it('sends a scheduled rotate action to the gateway', async () => {
        const { storage, auth, user, configurationUid, resourceUid, gatewayUid } = await setup()

        const result = await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid })

        expect(result.dryRun).toBe(false)
        expect(result.warnings).toEqual([])
        expect(result.records).toEqual([
            {
                recordUid: user.uid,
                status: 'submitted',
                gatewayUid,
                conversationId: expect.any(String),
                response: { is_ok: true, is_scheduled: true },
            },
        ])

        const [sent] = auth.callsTo(PATHS.sendControllerMessage)
        expect(sent.data.messageType).toBe(PAM.ControllerMessageType.CMT_ROTATE)
        expect(sent.data.timeout).toBe(PAM_ACTION_ROTATE_TIMEOUT)
        expect(webSafe64FromBytes(sent.data.controllerUid)).toBe(gatewayUid)
        expect(fromJsonBytes(sent.data.payload)).toEqual({
            action: 'rotate',
            is_scheduled: true,
            gateway_destination: gatewayUid,
            inputs: {
                recordUid: user.uid,
                configurationUid,
                pwdComplexity: 'stored-complexity',
                resourceRef: resourceUid,
            },
            conversationId: result.records[0].conversationId,
        })
    })

    it('passes a custom timeout', async () => {
        const { storage, auth, user } = await setup()
        await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid, timeout: 30_000 })
        expect(auth.callsTo(PATHS.sendControllerMessage)[0].data.timeout).toBe(30_000)
    })

    it('does not send anything on a dry run', async () => {
        const { storage, auth, user, gatewayUid } = await setup()
        const result = await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid, dryRun: true })

        expect(result.dryRun).toBe(true)
        expect(result.records[0]).toMatchObject({ status: 'dry-run', gatewayUid, conversationId: expect.any(String) })
        expect(auth.callsTo(PATHS.sendControllerMessage)).toHaveLength(0)
    })

    it('uses the cached rotation when the live info has no configuration', async () => {
        const { storage, auth, user } = await setup({ rotationInfo: { configurationUid: undefined } })
        const cachedConfigUid = newUid()
        await addRotation(storage, user.uid, { configurationUid: cachedConfigUid })

        await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid })

        const payload = fromJsonBytes(auth.callsTo(PATHS.sendControllerMessage)[0].data.payload)
        expect(payload.inputs.configurationUid).toBe(cachedConfigUid)
    })

    it('generates an encrypted default complexity when none is stored', async () => {
        const { storage, auth, user } = await setup({ rotationInfo: { pwdComplexity: '' } })
        await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid })

        const payload = fromJsonBytes(auth.callsTo(PATHS.sendControllerMessage)[0].data.payload)
        const decrypted = await platform.aesGcmDecrypt(normal64Bytes(payload.inputs.pwdComplexity), user.key)
        expect(JSON.parse(platform.bytesToString(decrypted))).toMatchObject({ length: 20 })
    })
})

describe('rotatePamAction - skipped and failed records', () => {
    const expectNotSent = (auth: FakeAuth) => expect(auth.callsTo(PATHS.sendControllerMessage)).toHaveLength(0)

    it('skips records that are not pamUser', async () => {
        const { storage, auth } = await setup()
        const login = await addRecord(storage, { type: 'login' })
        const result = await rotatePamAction(auth.asAuth(), storage, { recordUid: login.uid })
        expect(result.records[0]).toMatchObject({
            status: 'skipped',
            message: expect.stringContaining('not a typed pamUser'),
        })
        expect(auth.calls).toHaveLength(0)
    })

    it('fails when the record key is not available', async () => {
        const { storage, auth } = await setup()
        const user = await addRecord(storage, { type: 'pamUser', withKey: false })
        const result = await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid })
        expect(result.records[0]).toMatchObject({ status: 'failed', message: expect.stringContaining('Record key') })
    })

    it.each([
        ['disabled', { disabled: true }],
        ['set to no rotation', { status: Router.RouterRotationStatus.RRS_NO_ROTATION }],
    ])('skips when rotation is %s', async (_name, rotationInfo) => {
        const { storage, auth, user } = await setup({ rotationInfo })
        const result = await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid })
        expect(result.records[0]).toMatchObject({ status: 'skipped', message: 'Rotation is disabled for this record.' })
        expectNotSent(auth)
    })

    it('skips when the configuration or resource is missing', async () => {
        const noConfig = await setup({ rotationInfo: { configurationUid: undefined } })
        const r1 = await rotatePamAction(noConfig.auth.asAuth(), noConfig.storage, { recordUid: noConfig.user.uid })
        expect(r1.records[0]).toMatchObject({ status: 'skipped', message: 'Rotation configuration was not found.' })

        const noResource = await setup({ rotationInfo: { resourceUid: undefined } })
        const r2 = await rotatePamAction(noResource.auth.asAuth(), noResource.storage, {
            recordUid: noResource.user.uid,
        })
        expect(r2.records[0]).toMatchObject({ status: 'skipped', message: 'Rotation resource was not found.' })
    })

    it('skips when the configuration has no gateway', async () => {
        const { storage, auth, user } = await setup({ gatewayUid: null })
        const result = await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid })
        expect(result.records[0]).toMatchObject({ status: 'skipped', message: expect.stringContaining('Gateway UID') })
        expectNotSent(auth)
    })

    it('skips when the gateway is offline', async () => {
        const { storage, auth, user, gatewayUid } = await setup({ gatewayOnline: false })
        const result = await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid })
        expect(result.records[0]).toMatchObject({
            status: 'skipped',
            gatewayUid,
            message: expect.stringContaining('not connected'),
        })
        expectNotSent(auth)
    })

    it('reports a request error as a failed record instead of throwing', async () => {
        const { storage, auth, user } = await setup()
        auth.on(PATHS.sendControllerMessage, () => {
            throw new Error('router unavailable')
        })
        const result = await rotatePamAction(auth.asAuth(), storage, { recordUid: user.uid })
        expect(result.records[0]).toEqual({ recordUid: user.uid, status: 'failed', message: 'router unavailable' })
    })
})

describe('rotatePamAction - folder', () => {
    it('rotates every pamUser record in the folder', async () => {
        const { storage, auth, user } = await setup()
        const folderUid = newUid()
        const user2 = await addRecord(storage, { type: 'pamUser' })
        const login = await addRecord(storage, { type: 'login' })
        await storage.put({ kind: 'shared_folder', uid: folderUid, name: 'Rotation' } as any)
        await storage.addDependencies({
            [folderUid]: [user, user2, login].map((r) => ({ kind: 'record', parentUid: folderUid, uid: r.uid })),
        } as any)

        const result = await rotatePamAction(auth.asAuth(), storage, { folder: 'Rotation' })

        expect(result.records.map((r) => r.recordUid).sort()).toEqual([user.uid, user2.uid].sort())
        expect(result.records.every((r) => r.status === 'submitted')).toBe(true)
        expect(auth.callsTo(PATHS.sendControllerMessage)).toHaveLength(2)
    })

    it('warns when the folder has no pamUser records', async () => {
        const { storage, auth } = await setup()
        const folderUid = newUid()
        await storage.put({ kind: 'shared_folder', uid: folderUid, name: 'Empty' } as any)

        const result = await rotatePamAction(auth.asAuth(), storage, { folder: folderUid })
        expect(result.records).toEqual([])
        expect(result.warnings).toEqual(['No typed pamUser records were found in the selected folder.'])
    })
})

describe('rotatePamAction - input validation', () => {
    it.each([
        [{ recordUid: 'x', sendEmail: 'a@b.c' }, '--send-email requires --email-config.'],
        [{ recordUid: 'x', emailMessage: 'hi' }, '--email-message requires --send-email.'],
    ])('rejects invalid email options %#', async (input, message) => {
        const { storage, auth } = await setup()
        await expect(rotatePamAction(auth.asAuth(), storage, input)).rejects.toThrow(message)
    })

    it('rejects post-rotation sharing, which is not supported yet', async () => {
        const { storage, auth } = await setup()
        await expect(
            rotatePamAction(auth.asAuth(), storage, { recordUid: 'x', selfDestruct: '1h' })
        ).rejects.toMatchObject({
            resultCode: ResultCodes.PAM_ROTATE_POST_PROCESSING_UNSUPPORTED,
        })
        expect(auth.calls).toHaveLength(0)
    })
})

describe('ActionManager', () => {
    it('requires a logged-in session', async () => {
        const auth = new FakeAuth()
        auth.sessionToken = undefined
        const manager = new ActionManager(new InMemoryStorage(), () => auth.asAuth())
        await expect(manager.rotatePamAction({ recordUid: 'x' })).rejects.toMatchObject({
            resultCode: ResultCodes.NOT_LOGGED_IN,
        })
    })

    it('delegates rotate() to rotatePamAction()', async () => {
        const { storage, auth, user } = await setup()
        const manager = new ActionManager(storage, () => auth.asAuth())
        const result = await manager.rotate({ recordUid: user.uid, dryRun: true })
        expect(result.records[0].status).toBe('dry-run')
    })
})
