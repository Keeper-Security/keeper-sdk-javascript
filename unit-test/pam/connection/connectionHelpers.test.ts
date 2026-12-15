import {
    applyResourceRecordSettings,
    convertConnectionSetting,
    makeAllowedSettings,
    makeConnectionSettingsBytes,
    makeResourceMetaBytes,
    resolveConnectionRecord,
    resolvePamUserUid,
    resourceSettingsName,
    validateConnectionInput,
} from '../../../KeeperSdk/src/pam/connection/connectionHelpers'
import { ResultCodes } from '../../../KeeperSdk/src/utils'
import { addRecord, fromJsonBytes, InMemoryStorage } from '../../helpers/fixtures'

describe('convertConnectionSetting', () => {
    it('maps on/off/default to true/false/null', () => {
        expect(convertConnectionSetting('on')).toBe(true)
        expect(convertConnectionSetting('off')).toBe(false)
        expect(convertConnectionSetting('default')).toBeNull()
        expect(convertConnectionSetting(undefined)).toBeUndefined()
    })
})

describe('validateConnectionInput', () => {
    const expectCode = (input: any, resultCode: string) =>
        expect(() => validateConnectionInput({ record: 'r', ...input })).toThrow(
            expect.objectContaining({ resultCode })
        )

    it('requires a record', () => {
        expect(() => validateConnectionInput({ record: '  ' })).toThrow(
            expect.objectContaining({ resultCode: ResultCodes.PAM_CONNECTION_RECORD_REQUIRED })
        )
    })

    it('validates the protocol case-insensitively', () => {
        expectCode({ connections: 'on', protocol: 'ftp' }, ResultCodes.PAM_CONNECTION_PROTOCOL_INVALID)
        expect(() => validateConnectionInput({ record: 'r', connections: 'on', protocol: 'SSH' })).not.toThrow()
    })

    it.each([0, 65536, 22.5])('rejects port %p', (port) => {
        expectCode({ connections: 'on', connectionsOverridePort: port }, ResultCodes.PAM_CONNECTION_PORT_INVALID)
    })

    it('requires connections=on for protocol or port (Commander parity)', () => {
        expectCode({ protocol: 'ssh' }, ResultCodes.PAM_CONNECTION_SETTINGS_INVALID)
        expectCode({ connectionsOverridePort: 2222, connections: 'off' }, ResultCodes.PAM_CONNECTION_SETTINGS_INVALID)
        expect(() => validateConnectionInput({ record: 'r', protocol: 'ssh', connections: 'off' })).toThrow(
            'protocol must be used with connections=on in the same call.'
        )
        expect(() =>
            validateConnectionInput({ record: 'r', connections: 'on', protocol: 'ssh', connectionsOverridePort: 2222 })
        ).not.toThrow()
    })
})

describe('record resolution', () => {
    it('resolves by UID or case-insensitive title', async () => {
        const storage = new InMemoryStorage()
        const machine = await addRecord(storage, { type: 'pamMachine', title: 'Web Server' })
        expect(resolveConnectionRecord(storage, machine.uid)?.uid).toBe(machine.uid)
        expect(resolveConnectionRecord(storage, 'web server')?.uid).toBe(machine.uid)
        expect(resolveConnectionRecord(storage, 'missing')).toBeUndefined()
    })

    it('rejects an ambiguous title', async () => {
        const storage = new InMemoryStorage()
        await addRecord(storage, { type: 'pamMachine', title: 'dup' })
        await addRecord(storage, { type: 'pamMachine', title: 'Dup' })
        expect(() => resolveConnectionRecord(storage, 'dup')).toThrow(
            expect.objectContaining({ resultCode: ResultCodes.PAM_CONNECTION_RECORD_AMBIGUOUS })
        )
    })

    it('resolves PAM users and rejects other record types', async () => {
        const storage = new InMemoryStorage()
        const user = await addRecord(storage, { type: 'pamUser', title: 'admin' })
        await addRecord(storage, { type: 'login', title: 'site' })
        expect(resolvePamUserUid(storage, undefined)).toBeUndefined()
        expect(resolvePamUserUid(storage, ' admin ')).toBe(user.uid)
        expect(() => resolvePamUserUid(storage, 'site')).toThrow('PAM User "site" was not found.')
    })
})

describe('applyResourceRecordSettings', () => {
    const seed = { type: 'trafficEncryptionSeed', value: ['seed'] }

    it('sets protocol (lower-cased) and port only with connections=on', async () => {
        const record = await addRecord(new InMemoryStorage(), { type: 'pamMachine', fields: [seed] })
        const { data, changed } = applyResourceRecordSettings(record, {
            record: record.uid,
            connections: 'on',
            protocol: 'SSH',
            connectionsOverridePort: 2222,
        })
        expect(changed).toBe(true)
        const settings = data.custom.find((f) => f.type === 'pamSettings')
        expect(settings.value[0]).toEqual({ connection: { protocol: 'ssh', port: 2222 }, portForward: {} })
    })

    it('ignores protocol and port without connections=on', async () => {
        const record = await addRecord(new InMemoryStorage(), { type: 'pamMachine', fields: [seed] })
        const { changed } = applyResourceRecordSettings(record, { record: record.uid, protocol: 'ssh' })
        expect(changed).toBe(false)
    })

    it('sets and clears key events in an existing pamSettings field', async () => {
        const pamSettings = {
            type: 'pamSettings',
            value: [{ connection: { protocol: 'rdp', recordingIncludeKeys: true } }],
        }
        const record = await addRecord(new InMemoryStorage(), { type: 'pamMachine', fields: [seed, pamSettings] })

        const off = applyResourceRecordSettings(record, { record: record.uid, keyEvents: 'off' })
        expect(off.data.fields[1].value[0].connection).toEqual({ protocol: 'rdp', recordingIncludeKeys: false })

        const reset = applyResourceRecordSettings(record, { record: record.uid, keyEvents: 'default' })
        expect(reset.data.fields[1].value[0].connection).toEqual({ protocol: 'rdp' })
        expect(pamSettings.value[0].connection.recordingIncludeKeys).toBe(true)
    })

    it('adds a traffic encryption seed when missing', async () => {
        const record = await addRecord(new InMemoryStorage(), { type: 'pamDatabase' })
        const { data, changed } = applyResourceRecordSettings(record, { record: record.uid })
        expect(changed).toBe(true)
        expect(data.fields.find((f) => f.type === 'trafficEncryptionSeed')?.value[0]).toEqual(expect.any(String))
    })
})

describe('allowed settings and meta', () => {
    it('maps input to DAG allowed-setting keys', () => {
        expect(
            makeAllowedSettings({
                record: 'r',
                connections: 'on',
                connectionsRecording: 'off',
                typescriptRecording: 'default',
            })
        ).toEqual({ connections: true, sessionRecording: false, typescriptRecording: null })
        expect(makeAllowedSettings({ record: 'r' })).toEqual({})
    })

    it('names the settings object by record type', () => {
        expect(resourceSettingsName('pamRemoteBrowser')).toBe('pamRemoteBrowserSettings')
        expect(resourceSettingsName('pamMachine')).toBe('allowedSettings')
    })

    it('merges resource meta into the existing edge', () => {
        const existing = { version: 1, allowedSettings: { portForwards: true }, locked: true }
        const bytes = makeResourceMetaBytes({ record: 'r', connections: 'on' }, 'pamMachine', existing)
        expect(fromJsonBytes(bytes!)).toEqual({
            version: 1,
            rotateOnTermination: false,
            allowedSettings: { portForwards: true, connections: true },
            locked: true,
        })
    })

    it('returns undefined when there is nothing to write', () => {
        expect(makeResourceMetaBytes({ record: 'r' }, 'pamMachine', { allowedSettings: {} })).toBeUndefined()
        const current = { version: 1, rotateOnTermination: false, allowedSettings: { connections: false } }
        expect(makeResourceMetaBytes({ record: 'r', connections: 'off' }, 'pamMachine', current)).toBeUndefined()
    })

    it('upgrades legacy meta to v1 when a launch credential is set', () => {
        const bytes = makeResourceMetaBytes(
            { record: 'r' },
            'pamMachine',
            { allowedSettings: { connections: true } },
            true
        )
        expect(fromJsonBytes(bytes!)).toEqual({
            version: 1,
            rotateOnTermination: false,
            allowedSettings: { connections: true },
        })
    })

    it('serializes connection settings with a default', () => {
        expect(
            fromJsonBytes(
                makeConnectionSettingsBytes({ type: 'pamMachine', title: 't', fields: [], custom: [], notes: '' })
            )
        ).toEqual({
            connection: {},
            portForward: {},
        })
    })
})
