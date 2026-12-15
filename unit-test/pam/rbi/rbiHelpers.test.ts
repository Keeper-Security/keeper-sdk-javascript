import {
    convertRbiSetting,
    rbiSettingsBytes,
    resolveRbiRecord,
    updateRbiSettings,
    validateRbiInput,
} from '../../../KeeperSdk/src/pam/rbi/rbiHelpers'
import { PAM_RBI_DEFAULT_SETTINGS } from '../../../KeeperSdk/src/pam/rbi/rbiConstants'
import { ResultCodes } from '../../../KeeperSdk/src/utils'
import { addRecord, fromJsonBytes, InMemoryStorage } from '../../helpers/fixtures'

const seed = { type: 'trafficEncryptionSeed', value: ['seed'] }

async function browserRecord(connection?: Record<string, unknown>) {
    const fields: any[] = [seed]
    if (connection) fields.push({ type: 'pamRemoteBrowserSettings', value: [{ connection }] })
    return addRecord(new InMemoryStorage(), { type: 'pamRemoteBrowser', fields })
}

const connectionOf = (data: { fields: any[] }) =>
    data.fields.find((field) => field.type === 'pamRemoteBrowserSettings').value[0].connection

describe('validateRbiInput', () => {
    it('requires a record', () => {
        expect(() => validateRbiInput({ record: ' ' })).toThrow(
            expect.objectContaining({ resultCode: ResultCodes.PAM_RBI_RECORD_REQUIRED })
        )
    })

    it.each([[{ audioBitDepth: 24 }], [{ audioChannels: 0 }], [{ audioSampleRate: 44.1 }]])(
        'rejects invalid audio settings %p',
        (audio) => {
            expect(() => validateRbiInput({ record: 'r', ...audio })).toThrow(
                expect.objectContaining({ resultCode: ResultCodes.PAM_RBI_AUDIO_INVALID })
            )
        }
    )

    it('accepts valid audio settings', () => {
        expect(() =>
            validateRbiInput({ record: 'r', audioBitDepth: 16, audioChannels: 2, audioSampleRate: 44100 })
        ).not.toThrow()
    })
})

describe('convertRbiSetting', () => {
    it('maps on/off/default to true/false/null', () => {
        expect(convertRbiSetting('on')).toBe(true)
        expect(convertRbiSetting('off')).toBe(false)
        expect(convertRbiSetting('default')).toBeNull()
        expect(convertRbiSetting(undefined)).toBeUndefined()
    })
})

describe('resolveRbiRecord', () => {
    it('resolves by UID or title and rejects ambiguous titles', async () => {
        const storage = new InMemoryStorage()
        const browser = await addRecord(storage, { type: 'pamRemoteBrowser', title: 'Portal' })
        expect(resolveRbiRecord(storage, browser.uid)?.uid).toBe(browser.uid)
        expect(resolveRbiRecord(storage, 'portal')?.uid).toBe(browser.uid)

        await addRecord(storage, { type: 'pamRemoteBrowser', title: 'PORTAL' })
        expect(() => resolveRbiRecord(storage, 'portal')).toThrow(
            expect.objectContaining({ resultCode: ResultCodes.PAM_RBI_RECORD_AMBIGUOUS })
        )
    })
})

describe('updateRbiSettings', () => {
    it('creates the settings field with defaults when missing', async () => {
        const record = await browserRecord()
        const { data, changed } = updateRbiSettings(record, { record: record.uid, keyEvents: 'on' })

        expect(changed).toBe(true)
        expect(connectionOf(data)).toEqual({ ...PAM_RBI_DEFAULT_SETTINGS.connection, recordingIncludeKeys: true })
    })

    it('inverts copy/paste into disableCopy/disablePaste', async () => {
        const record = await browserRecord({ protocol: 'http' })
        const { data } = updateRbiSettings(record, { record: record.uid, allowCopy: 'on', allowPaste: 'off' })
        expect(connectionOf(data)).toEqual({ protocol: 'http', disableCopy: false, disablePaste: true })
    })

    it('removes a setting on default and keeps the original record unchanged', async () => {
        const record = await browserRecord({ protocol: 'http', allowUrlManipulation: true })
        const { data } = updateRbiSettings(record, { record: record.uid, allowUrlNavigation: 'default' })

        expect(connectionOf(data)).toEqual({ protocol: 'http' })
        expect((record.data as any).fields[1].value[0].connection.allowUrlManipulation).toBe(true)
    })

    it('stores URL lists, autofill and audio values', async () => {
        const record = await browserRecord({ protocol: 'http' })
        const { data } = updateRbiSettings(record, {
            record: record.uid,
            allowedUrls: ['*.example.com', 'intranet'],
            allowedResourceUrls: ['cdn.example.com'],
            autofillTargets: ['#user', '#pass'],
            autofillCredentials: 'credential-uid',
            ignoreServerCert: 'on',
            disableAudio: 'off',
            audioChannels: 2,
            audioBitDepth: 16,
            audioSampleRate: 48000,
        })

        expect(connectionOf(data)).toEqual({
            protocol: 'http',
            allowedUrlPatterns: '*.example.com\nintranet',
            allowedResourceUrlPatterns: 'cdn.example.com',
            autofillConfiguration: '#user\n#pass',
            httpCredentialsUid: 'credential-uid',
            ignoreInitialSslCert: true,
            disableAudio: false,
            audioChannels: 2,
            audioBps: 16,
            audioSampleRate: 48000,
        })
    })

    it('adds a traffic encryption seed only when missing', async () => {
        const withSeed = await browserRecord({ protocol: 'http' })
        expect(updateRbiSettings(withSeed, { record: withSeed.uid }).changed).toBe(false)

        const noSeed = await addRecord(new InMemoryStorage(), { type: 'pamRemoteBrowser' })
        const { data, changed } = updateRbiSettings(noSeed, { record: noSeed.uid })
        expect(changed).toBe(true)
        expect(data.fields.some((field) => field.type === 'trafficEncryptionSeed')).toBe(true)
    })
})

describe('rbiSettingsBytes', () => {
    it('serializes the settings, or the defaults when missing', async () => {
        const record = await browserRecord({ protocol: 'http', disableCopy: true })
        const { data } = updateRbiSettings(record, { record: record.uid })
        expect(fromJsonBytes(rbiSettingsBytes(data))).toEqual({ connection: { protocol: 'http', disableCopy: true } })
        expect(fromJsonBytes(rbiSettingsBytes({ type: 'x', title: 't', fields: [], custom: [], notes: '' }))).toEqual(
            PAM_RBI_DEFAULT_SETTINGS
        )
    })
})
