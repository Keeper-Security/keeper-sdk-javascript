import { normal64Bytes, Records, webSafe64FromBytes } from '@keeper-security/keeperapi'
import { editPamRbi } from '../../../KeeperSdk/src/pam/rbi/editRbi'
import { RbiManager } from '../../../KeeperSdk/src/pam/rbi/RbiManager'
import { ResultCodes } from '../../../KeeperSdk/src/utils'
import { FakeAuth, PATHS } from '../../helpers/fakeAuth'
import {
    addRecord,
    addRotation,
    decryptRecordUpdate,
    fromJsonBytes,
    InMemoryStorage,
    newUid,
} from '../../helpers/fixtures'

const seed = { type: 'trafficEncryptionSeed', value: ['seed'] }

async function setup() {
    const storage = new InMemoryStorage()
    const auth = new FakeAuth()
    const config = await addRecord(storage, { type: 'pamNetworkConfiguration', title: 'Network' })
    const browser = await addRecord(storage, {
        type: 'pamRemoteBrowser',
        title: 'Portal',
        fields: [seed, { type: 'pamRemoteBrowserSettings', value: [{ connection: { protocol: 'http' } }] }],
    })
    auth.on(PATHS.recordsUpdate, () => ({ records: [{ status: Records.RecordModifyResult.RS_SUCCESS }] })).on(
        PATHS.configureNetworkGraph,
        () => undefined
    )
    return { storage, auth, config, browser }
}

describe('editPamRbi - record settings', () => {
    it('updates the record without touching the graph', async () => {
        const { storage, auth, browser } = await setup()

        const result = await editPamRbi(auth.asAuth(), storage, { record: 'Portal', allowCopy: 'off', keyEvents: 'on' })

        expect(result).toEqual({
            recordUid: browser.uid,
            changed: true,
            recordUpdated: true,
            dagUpdated: false,
            configurationUid: undefined,
            warnings: [],
        })
        const saved = await decryptRecordUpdate(auth.callsTo(PATHS.recordsUpdate)[0].data, browser.key)
        expect(saved.fields[1].value[0].connection).toEqual({
            protocol: 'http',
            disableCopy: true,
            recordingIncludeKeys: true,
        })
        expect(auth.callsTo(PATHS.configureNetworkGraph)).toHaveLength(0)
    })

    it('resolves autofill credentials to a record UID', async () => {
        const { storage, auth, browser } = await setup()
        const login = await addRecord(storage, { type: 'login', title: 'Portal login' })

        await editPamRbi(auth.asAuth(), storage, { record: browser.uid, autofillCredentials: 'portal login' })

        const saved = await decryptRecordUpdate(auth.callsTo(PATHS.recordsUpdate)[0].data, browser.key)
        expect(saved.fields[1].value[0].connection.httpCredentialsUid).toBe(login.uid)
    })

    it('rejects autofill credentials that are not login or pamUser records', async () => {
        const { storage, auth, browser } = await setup()
        await addRecord(storage, { type: 'pamMachine', title: 'server' })

        await expect(
            editPamRbi(auth.asAuth(), storage, { record: browser.uid, autofillCredentials: 'server' })
        ).rejects.toMatchObject({ resultCode: ResultCodes.PAM_RBI_RECORD_INVALID })
        expect(auth.calls).toHaveLength(0)
    })
})

describe('editPamRbi - configuration settings', () => {
    it('sends RBI and recording settings to the configuration', async () => {
        const { storage, auth, config, browser } = await setup()

        const result = await editPamRbi(auth.asAuth(), storage, {
            record: browser.uid,
            configuration: 'Network',
            remoteBrowserIsolation: 'on',
            connectionsRecording: 'off',
        })

        expect(result).toMatchObject({
            configurationUid: config.uid,
            dagUpdated: true,
            recordUpdated: false,
            changed: true,
        })
        const [call] = auth.callsTo(PATHS.configureNetworkGraph)
        expect(webSafe64FromBytes(call.data.recordUid)).toBe(config.uid)
        expect(fromJsonBytes(call.data.networkSettings.allowedSettings)).toEqual({
            remoteBrowserIsolation: true,
            sessionRecording: false,
        })
        const [resource] = call.data.resources
        expect(webSafe64FromBytes(resource.recordUid)).toBe(browser.uid)
        expect(webSafe64FromBytes(resource.networkUid)).toBe(config.uid)
        expect(fromJsonBytes(resource.connectionSettings)).toEqual({ connection: { protocol: 'http' } })
    })

    it('uses the cached rotation configuration', async () => {
        const { storage, auth, config, browser } = await setup()
        await addRotation(storage, browser.uid, { configurationUid: config.uid })

        const result = await editPamRbi(auth.asAuth(), storage, { record: browser.uid, remoteBrowserIsolation: 'on' })

        expect(result.configurationUid).toBe(config.uid)
    })

    it('falls back to the linked configuration from the graph', async () => {
        const { storage, auth, config, browser } = await setup()
        auth.on(PATHS.graphLeafs, () => ({ refs: [{ value: normal64Bytes(config.uid) }] }))

        const result = await editPamRbi(auth.asAuth(), storage, { record: browser.uid, connectionsRecording: 'on' })

        expect(result.configurationUid).toBe(config.uid)
        expect(auth.callsTo(PATHS.graphLeafs)).toHaveLength(1)
    })

    it('sends no network settings when only the configuration is given', async () => {
        const { storage, auth, browser } = await setup()

        await editPamRbi(auth.asAuth(), storage, { record: browser.uid, configuration: 'Network' })

        // protobufjs represents an unset message field as null.
        expect(auth.callsTo(PATHS.configureNetworkGraph)[0].data.networkSettings ?? undefined).toBeUndefined()
    })

    it('fails when no configuration is linked', async () => {
        const { storage, auth, browser } = await setup()
        auth.on(PATHS.graphLeafs, () => ({ refs: [] }))

        await expect(
            editPamRbi(auth.asAuth(), storage, { record: browser.uid, remoteBrowserIsolation: 'on' })
        ).rejects.toMatchObject({ resultCode: ResultCodes.PAM_RBI_CONFIGURATION_REQUIRED })
    })

    it('fails when the named configuration does not exist', async () => {
        const { storage, auth, browser } = await setup()

        await expect(
            editPamRbi(auth.asAuth(), storage, {
                record: browser.uid,
                configuration: newUid(),
                remoteBrowserIsolation: 'on',
            })
        ).rejects.toThrow('not found')
        expect(auth.callsTo(PATHS.configureNetworkGraph)).toHaveLength(0)
    })
})

describe('editPamRbi - validation', () => {
    it('rejects unknown and non-browser records', async () => {
        const { storage, auth } = await setup()
        const machine = await addRecord(storage, { type: 'pamMachine' })

        await expect(editPamRbi(auth.asAuth(), storage, { record: 'missing', keyEvents: 'on' })).rejects.toMatchObject({
            resultCode: ResultCodes.PAM_RBI_RECORD_NOT_FOUND,
        })
        await expect(
            editPamRbi(auth.asAuth(), storage, { record: machine.uid, keyEvents: 'on' })
        ).rejects.toMatchObject({
            resultCode: ResultCodes.PAM_RBI_RECORD_INVALID,
        })
    })

    it('requires at least one setting', async () => {
        const { storage, auth, browser } = await setup()
        await expect(editPamRbi(auth.asAuth(), storage, { record: browser.uid })).rejects.toThrow(
            'At least one parameter is required.'
        )
    })
})

describe('RbiManager', () => {
    it('requires a logged-in session', async () => {
        const auth = new FakeAuth()
        auth.sessionToken = undefined
        const manager = new RbiManager(new InMemoryStorage(), () => auth.asAuth())
        await expect(manager.edit({ record: 'r' })).rejects.toMatchObject({ resultCode: ResultCodes.NOT_LOGGED_IN })
    })
})
