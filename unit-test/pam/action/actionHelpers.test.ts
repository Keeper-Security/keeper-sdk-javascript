import { normal64Bytes, platform, webSafe64FromBytes } from '@keeper-security/keeperapi'
import {
    createRotateActionPayload,
    encryptRotationPasswordComplexity,
    getRotationUids,
    isGatewayConnected,
    isPamUserRecord,
    parseRotateResponse,
    requireRotateTarget,
    resolvePamActionFolderUids,
    resolvePamActionRecordUids,
} from '../../../KeeperSdk/src/pam/action/actionHelpers'
import { PAM_ACTION_DEFAULT_PASSWORD_COMPLEXITY } from '../../../KeeperSdk/src/pam/action/actionConstants'
import { ResultCodes } from '../../../KeeperSdk/src/utils'
import { addRecord, fromJsonBytes, InMemoryStorage, newUid } from '../../helpers/fixtures'

describe('requireRotateTarget', () => {
    it('requires exactly one of recordUid or folder', () => {
        expect(() => requireRotateTarget({})).toThrow(
            expect.objectContaining({ resultCode: ResultCodes.PAM_ROTATE_TARGET_REQUIRED })
        )
        expect(() => requireRotateTarget({ recordUid: '  ', folder: ' ' })).toThrow()
        expect(() => requireRotateTarget({ recordUid: 'a', folder: 'b' })).toThrow()
    })

    it('returns the trimmed target', () => {
        expect(requireRotateTarget({ recordUid: '  rec  ' })).toEqual({ recordUid: 'rec', folder: undefined })
        expect(requireRotateTarget({ folder: ' Folder ' })).toEqual({ recordUid: undefined, folder: 'Folder' })
    })
})

describe('isPamUserRecord', () => {
    it('accepts only typed (v3) pamUser records', async () => {
        const storage = new InMemoryStorage()
        expect(isPamUserRecord(await addRecord(storage, { type: 'pamUser' }))).toBe(true)
        expect(isPamUserRecord(await addRecord(storage, { type: 'login' }))).toBe(false)
        expect(isPamUserRecord(await addRecord(storage, { type: 'pamUser', version: 2 }))).toBe(false)
        expect(isPamUserRecord(undefined)).toBe(false)
    })
})

describe('folder resolution', () => {
    async function folderTree() {
        const storage = new InMemoryStorage()
        const root = newUid()
        const child = newUid()
        const grandChild = newUid()
        await storage.put({ kind: 'shared_folder', uid: root, name: 'PAM Users' } as any)
        await storage.put({
            kind: 'shared_folder_folder',
            uid: child,
            sharedFolderUid: root,
            data: { title: 'Child' },
        } as any)
        await storage.put({
            kind: 'shared_folder_folder',
            uid: grandChild,
            sharedFolderUid: child,
            data: { title: 'Grand child' },
        } as any)
        return { storage, root, child, grandChild }
    }

    it('resolves a folder by UID and walks subfolders when recursive', async () => {
        const { storage, root, child, grandChild } = await folderTree()
        expect(resolvePamActionFolderUids(storage, root).sort()).toEqual([root, child, grandChild].sort())
        expect(resolvePamActionFolderUids(storage, root, false)).toEqual([root])
    })

    it('matches folder names case-insensitively', async () => {
        const { storage, root } = await folderTree()
        expect(resolvePamActionFolderUids(storage, 'pam users', false)).toEqual([root])
    })

    it('collects only pamUser records from the folders', async () => {
        const { storage, root, child } = await folderTree()
        const user1 = await addRecord(storage, { type: 'pamUser' })
        const user2 = await addRecord(storage, { type: 'pamUser' })
        const login = await addRecord(storage, { type: 'login' })
        await storage.addDependencies({
            [root]: [
                { kind: 'record', parentUid: root, uid: user1.uid },
                { kind: 'record', parentUid: root, uid: login.uid },
            ],
            [child]: [{ kind: 'record', parentUid: child, uid: user2.uid }],
        } as any)

        expect((await resolvePamActionRecordUids(storage, root)).sort()).toEqual([user1.uid, user2.uid].sort())
        expect(await resolvePamActionRecordUids(storage, root, false)).toEqual([user1.uid])
    })

    it('throws when the folder does not exist', async () => {
        const { storage } = await folderTree()
        await expect(resolvePamActionRecordUids(storage, 'missing')).rejects.toMatchObject({
            resultCode: ResultCodes.PAM_ROTATE_FOLDER_NOT_FOUND,
        })
    })
})

describe('getRotationUids', () => {
    const configUid = newUid()
    const resourceUid = newUid()

    it('prefers the live rotation info', () => {
        const live = { configurationUid: normal64Bytes(configUid), resourceUid: normal64Bytes(resourceUid) }
        expect(getRotationUids(live, { configurationUid: 'cached', resourceUid: 'cached' } as any)).toEqual({
            configurationUid: configUid,
            resourceUid,
        })
    })

    it('falls back to the cached rotation and then to empty strings', () => {
        expect(getRotationUids({}, { configurationUid: configUid, resourceUid } as any)).toEqual({
            configurationUid: configUid,
            resourceUid,
        })
        expect(getRotationUids({}, undefined)).toEqual({ configurationUid: '', resourceUid: '' })
    })
})

describe('createRotateActionPayload', () => {
    it('builds a scheduled rotate action matching Commander', () => {
        const args = {
            recordUid: newUid(),
            configurationUid: newUid(),
            resourceUid: newUid(),
            gatewayUid: newUid(),
            pwdComplexity: 'encrypted-complexity',
        }
        const { payload, message } = createRotateActionPayload(args)

        expect(payload).toEqual({
            action: 'rotate',
            is_scheduled: true,
            gateway_destination: args.gatewayUid,
            inputs: {
                recordUid: args.recordUid,
                configurationUid: args.configurationUid,
                pwdComplexity: args.pwdComplexity,
                resourceRef: args.resourceUid,
            },
            conversationId: payload.conversationId,
        })
        expect(payload.conversationId).toBeTruthy()
        expect(webSafe64FromBytes(message.messageUid)).toBe(payload.conversationId)
        expect(webSafe64FromBytes(message.controllerUid)).toBe(args.gatewayUid)
        expect(message.streamResponse).toBe(false)
        expect(fromJsonBytes(message.payload)).toEqual(payload)
    })

    it('uses a new conversation id for every action', () => {
        const args = {
            recordUid: 'r',
            configurationUid: 'c',
            resourceUid: 's',
            gatewayUid: newUid(),
            pwdComplexity: 'p',
        }
        expect(createRotateActionPayload(args).payload.conversationId).not.toBe(
            createRotateActionPayload(args).payload.conversationId
        )
    })
})

describe('encryptRotationPasswordComplexity', () => {
    it('reuses the complexity from the rotation info', async () => {
        expect(await encryptRotationPasswordComplexity(platform.getRandomBytes(32), { pwdComplexity: 'abc' })).toBe(
            'abc'
        )
    })

    it('encrypts the default complexity with the record key', async () => {
        const key = platform.getRandomBytes(32)
        const encrypted = await encryptRotationPasswordComplexity(key, {})
        const decrypted = await platform.aesGcmDecrypt(normal64Bytes(encrypted), key)
        expect(JSON.parse(platform.bytesToString(decrypted))).toEqual(PAM_ACTION_DEFAULT_PASSWORD_COMPLEXITY)
    })
})

describe('isGatewayConnected', () => {
    it('matches the gateway UID against online controllers', () => {
        const gatewayUid = newUid()
        const online = {
            controllers: [{ controllerUid: normal64Bytes(newUid()) }, { controllerUid: normal64Bytes(gatewayUid) }],
        }
        expect(isGatewayConnected(online, gatewayUid)).toBe(true)
        expect(isGatewayConnected(online, newUid())).toBe(false)
        expect(isGatewayConnected({}, gatewayUid)).toBe(false)
    })
})

describe('parseRotateResponse', () => {
    it('parses JSON and keeps non-JSON text', () => {
        expect(parseRotateResponse(undefined)).toBeUndefined()
        expect(parseRotateResponse('{"is_ok":true}')).toEqual({ is_ok: true })
        expect(parseRotateResponse('plain text')).toBe('plain text')
    })
})
