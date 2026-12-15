import { GraphSync, normal64Bytes, Records } from '@keeper-security/keeperapi'
import { ConnectionManager } from '../../../KeeperSdk/src/pam/connection/ConnectionManager'
import { editPamConnection } from '../../../KeeperSdk/src/pam/connection/editConnection'
import { ResultCodes } from '../../../KeeperSdk/src/utils'
import { FakeAuth, PATHS } from '../../helpers/fakeAuth'
import {
    aclEdge,
    addRecord,
    addRotation,
    decryptRecordUpdate,
    InMemoryStorage,
    metaEdge,
    newUid,
    serveGraph,
    writtenEdges,
} from '../../helpers/fixtures'

const { GSE_ACL, GSE_DATA, GSE_LINK } = GraphSync.GraphSyncDataType
const seedField = { type: 'trafficEncryptionSeed', value: ['existing-seed'] }

async function setup(resourceType = 'pamMachine') {
    const storage = new InMemoryStorage()
    const auth = new FakeAuth()
    const config = await addRecord(storage, { type: 'pamNetworkConfiguration', title: 'Network' })
    const resource = await addRecord(storage, { type: resourceType, title: 'Server', fields: [seedField] })
    const user1 = await addRecord(storage, { type: 'pamUser', title: 'user one' })
    const user2 = await addRecord(storage, { type: 'pamUser', title: 'user two' })
    await addRotation(storage, resource.uid, { configurationUid: config.uid })

    auth.on(PATHS.graphAddData, () => undefined).on(PATHS.recordsUpdate, () => ({
        records: [{ status: Records.RecordModifyResult.RS_SUCCESS }],
    }))
    return { storage, auth, config, resource, user1, user2 }
}

const edgesOfType = (auth: FakeAuth, type: GraphSync.GraphSyncDataType) =>
    writtenEdges(auth).filter((edge) => edge.type === type)
const aclByUser = (auth: FakeAuth) =>
    Object.fromEntries(edgesOfType(auth, GSE_ACL).map((edge) => [edge.refUid, edge.content]))

describe('editPamConnection - PAM configuration', () => {
    it('merges allowed settings into the existing configuration meta', async () => {
        const { storage, auth, config } = await setup()
        serveGraph(auth, {
            [config.uid]: [
                metaEdge(config.uid, {
                    allowedSettings: { rotation: true, portForwards: true, connections: false, sessionRecording: true },
                    other: 'kept',
                }),
            ],
        })

        const result = await editPamConnection(auth.asAuth(), storage, {
            record: config.uid,
            connections: 'on',
            connectionsRecording: 'default',
        })

        expect(result).toMatchObject({ recordUid: config.uid, changed: true, dagUpdated: true, recordUpdated: false })
        const [meta] = writtenEdges(auth)
        expect(meta).toMatchObject({
            type: GSE_DATA,
            refUid: config.uid,
            parentUid: config.uid,
            refType: GraphSync.RefType.RFT_PAM_NETWORK,
            path: 'meta',
        })
        expect(meta.content).toEqual({
            allowedSettings: { rotation: true, portForwards: true, connections: true },
            other: 'kept',
        })
    })

    it('does not write when nothing changes', async () => {
        const { storage, auth, config } = await setup()
        serveGraph(auth, { [config.uid]: [metaEdge(config.uid, { allowedSettings: { connections: true } })] })

        const result = await editPamConnection(auth.asAuth(), storage, { record: config.uid, connections: 'on' })

        expect(result).toMatchObject({ changed: false, dagUpdated: false })
        expect(auth.callsTo(PATHS.graphAddData)).toHaveLength(0)
    })
})

describe('editPamConnection - resource meta', () => {
    it('links the resource and merges into its existing meta', async () => {
        const { storage, auth, config, resource } = await setup()
        serveGraph(auth, {
            [config.uid]: [
                metaEdge(resource.uid, { version: 1, allowedSettings: { portForwards: true }, locked: true }),
            ],
        })

        const result = await editPamConnection(auth.asAuth(), storage, { record: resource.uid, connections: 'on' })

        expect(result).toMatchObject({ configurationUid: config.uid, dagUpdated: true, recordUpdated: false })
        expect(edgesOfType(auth, GSE_LINK)).toEqual([
            expect.objectContaining({
                refUid: resource.uid,
                parentUid: config.uid,
                refType: GraphSync.RefType.RFT_PAM_MACHINE,
            }),
        ])
        const [meta] = edgesOfType(auth, GSE_DATA)
        expect(meta).toMatchObject({ refUid: resource.uid, path: 'meta' })
        expect(meta.content).toEqual({
            version: 1,
            rotateOnTermination: false,
            allowedSettings: { portForwards: true, connections: true },
            locked: true,
        })
    })

    it('writes remote browser settings under pamRemoteBrowserSettings and skips user links', async () => {
        const { storage, auth, config, resource, user1 } = await setup('pamRemoteBrowser')
        serveGraph(auth, { [config.uid]: [] })

        await editPamConnection(auth.asAuth(), storage, {
            record: resource.uid,
            connections: 'on',
            adminUser: user1.uid,
            launchUser: user1.uid,
        })

        const [meta] = edgesOfType(auth, GSE_DATA)
        expect(meta.refType).toBe(GraphSync.RefType.RFT_PAM_BROWSER)
        expect(meta.content).toEqual({
            version: 1,
            rotateOnTermination: false,
            pamRemoteBrowserSettings: { connections: true },
        })
        expect(edgesOfType(auth, GSE_ACL)).toHaveLength(0)
    })

    it('updates the record when protocol and port are set with connections=on', async () => {
        const { storage, auth, config, resource } = await setup()
        serveGraph(auth, { [config.uid]: [] })

        const result = await editPamConnection(auth.asAuth(), storage, {
            record: resource.uid,
            connections: 'on',
            protocol: 'SSH',
            connectionsOverridePort: 2222,
        })

        expect(result.recordUpdated).toBe(true)
        const [update] = auth.callsTo(PATHS.recordsUpdate)
        const saved = await decryptRecordUpdate(update.data, resource.key)
        expect(saved.custom.find((f: any) => f.type === 'pamSettings').value[0].connection).toEqual({
            protocol: 'ssh',
            port: 2222,
        })
        expect(saved.fields).toEqual([seedField])
    })
})

describe('editPamConnection - admin and launch users', () => {
    it('sets is_launch_credential (not is_admin) and clears it from the previous launch user', async () => {
        const { storage, auth, config, resource, user1, user2 } = await setup()
        serveGraph(auth, {
            [config.uid]: [
                metaEdge(resource.uid, { allowedSettings: { connections: true } }),
                aclEdge(user1.uid, resource.uid, { belongs_to: true, is_launch_credential: true }),
            ],
        })

        await editPamConnection(auth.asAuth(), storage, { record: resource.uid, launchUser: user2.uid })

        expect(aclByUser(auth)).toEqual({
            [user1.uid]: { belongs_to: true },
            [user2.uid]: { is_launch_credential: true },
        })
        // The Vault reads the launch credential from the ACL only on v1 meta.
        expect(edgesOfType(auth, GSE_DATA)[0].content).toEqual({
            version: 1,
            rotateOnTermination: false,
            allowedSettings: { connections: true },
        })
    })

    it('sets is_admin and keeps existing flags without forcing belongs_to', async () => {
        const { storage, auth, config, resource, user1 } = await setup()
        serveGraph(auth, { [config.uid]: [aclEdge(user1.uid, resource.uid, { belongs_to: true })] })

        await editPamConnection(auth.asAuth(), storage, { record: resource.uid, adminUser: user1.uid })
        expect(aclByUser(auth)).toEqual({ [user1.uid]: { belongs_to: true, is_admin: true } })

        const second = await setup()
        serveGraph(second.auth, { [second.config.uid]: [] })
        await editPamConnection(second.auth.asAuth(), second.storage, {
            record: second.resource.uid,
            adminUser: second.user2.uid,
        })
        expect(aclByUser(second.auth)).toEqual({ [second.user2.uid]: { is_admin: true } })
    })

    it('sets both flags on one edge when admin and launch user are the same', async () => {
        const { storage, auth, config, resource, user1 } = await setup()
        serveGraph(auth, { [config.uid]: [] })

        await editPamConnection(auth.asAuth(), storage, {
            record: resource.uid,
            adminUser: user1.uid,
            launchUser: user1.uid,
        })

        const edges = edgesOfType(auth, GSE_ACL)
        expect(edges).toHaveLength(1)
        expect(edges[0]).toMatchObject({
            refUid: user1.uid,
            parentUid: resource.uid,
            refType: GraphSync.RefType.RFT_PAM_USER,
            content: { is_admin: true, is_launch_credential: true },
        })
    })

    it('does not rewrite an ACL edge that is already correct', async () => {
        const { storage, auth, config, resource, user1 } = await setup()
        serveGraph(auth, { [config.uid]: [aclEdge(user1.uid, resource.uid, { is_admin: true })] })

        await editPamConnection(auth.asAuth(), storage, { record: resource.uid, adminUser: user1.uid })

        expect(edgesOfType(auth, GSE_ACL)).toHaveLength(0)
    })
})

describe('editPamConnection - configuration resolution', () => {
    it('uses the configuration option when given', async () => {
        const { storage, auth, resource } = await setup()
        const other = await addRecord(storage, { type: 'pamAwsConfiguration', title: 'AWS' })
        serveGraph(auth, { [other.uid]: [] })

        const result = await editPamConnection(auth.asAuth(), storage, { record: resource.uid, configuration: 'AWS' })

        expect(result.configurationUid).toBe(other.uid)
        expect(edgesOfType(auth, GSE_LINK)[0].parentUid).toBe(other.uid)
    })

    it('falls back to the linked configuration from the graph', async () => {
        const storage = new InMemoryStorage()
        const auth = new FakeAuth()
        const config = await addRecord(storage, { type: 'pamNetworkConfiguration' })
        const resource = await addRecord(storage, { type: 'pamDatabase', fields: [seedField] })
        auth.on(PATHS.graphLeafs, () => ({ refs: [{ value: normal64Bytes(config.uid) }] })).on(
            PATHS.graphAddData,
            () => undefined
        )
        serveGraph(auth, { [config.uid]: [] })

        const result = await editPamConnection(auth.asAuth(), storage, { record: resource.uid, connections: 'on' })

        expect(result.configurationUid).toBe(config.uid)
        expect(edgesOfType(auth, GSE_LINK)[0].refType).toBe(GraphSync.RefType.RFT_PAM_DATABASE)
    })

    it('fails when no configuration can be found', async () => {
        const storage = new InMemoryStorage()
        const resource = await addRecord(storage, { type: 'pamMachine' })
        const auth = new FakeAuth().on(PATHS.graphLeafs, () => ({ refs: [] }))

        await expect(editPamConnection(auth.asAuth(), storage, { record: resource.uid })).rejects.toMatchObject({
            resultCode: ResultCodes.PAM_CONNECTION_CONFIGURATION_REQUIRED,
        })
    })

    it('rejects a configuration that is not a PAM configuration', async () => {
        const { storage, auth, resource } = await setup()
        const login = await addRecord(storage, { type: 'login', title: 'not a config' })

        await expect(
            editPamConnection(auth.asAuth(), storage, { record: resource.uid, configuration: login.uid })
        ).rejects.toMatchObject({ resultCode: ResultCodes.PAM_CONNECTION_CONFIGURATION_INVALID })
    })
})

describe('editPamConnection - validation', () => {
    it('rejects unknown records and unsupported record types', async () => {
        const { storage, auth } = await setup()
        const login = await addRecord(storage, { type: 'login' })

        await expect(editPamConnection(auth.asAuth(), storage, { record: 'missing' })).rejects.toMatchObject({
            resultCode: ResultCodes.PAM_CONNECTION_RECORD_NOT_FOUND,
        })
        await expect(editPamConnection(auth.asAuth(), storage, { record: login.uid })).rejects.toMatchObject({
            resultCode: ResultCodes.PAM_CONNECTION_CONFIGURATION_INVALID,
        })
    })

    it('rejects typescript recording on remote browser records before any request', async () => {
        const { storage, auth, resource } = await setup('pamRemoteBrowser')

        await expect(
            editPamConnection(auth.asAuth(), storage, { record: resource.uid, typescriptRecording: 'on' })
        ).rejects.toMatchObject({ resultCode: ResultCodes.PAM_CONNECTION_SETTINGS_INVALID })
        expect(auth.calls).toHaveLength(0)
    })

    it('rejects protocol without connections=on before any request', async () => {
        const { storage, auth, resource } = await setup()

        await expect(
            editPamConnection(auth.asAuth(), storage, { record: resource.uid, protocol: 'ssh' })
        ).rejects.toMatchObject({
            resultCode: ResultCodes.PAM_CONNECTION_SETTINGS_INVALID,
        })
        expect(auth.calls).toHaveLength(0)
    })
})

describe('ConnectionManager', () => {
    it('requires a logged-in session', async () => {
        const auth = new FakeAuth()
        auth.sessionToken = undefined
        const manager = new ConnectionManager(new InMemoryStorage(), () => auth.asAuth())
        await expect(manager.editPamConnection({ record: 'r' })).rejects.toMatchObject({
            resultCode: ResultCodes.NOT_LOGGED_IN,
        })
    })
})
