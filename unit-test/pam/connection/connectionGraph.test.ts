import { platform, webSafe64FromBytes } from '@keeper-security/keeperapi'
import {
    buildConfigurationMeta,
    buildPamLinkGraphState,
    buildResourceMeta,
    decodeGraphContent,
    loadPamLinkGraphState,
    mergeAclContent,
    mergeAllowedSettings,
} from '../../../KeeperSdk/src/pam/connection/connectionGraph'
import { FakeAuth, PATHS } from '../../helpers/fakeAuth'
import { aclEdge, deletionEdge, metaEdge, newUid, toJsonBytes } from '../../helpers/fixtures'

describe('decodeGraphContent', () => {
    it('decodes a JSON object', () => {
        expect(decodeGraphContent(toJsonBytes({ a: 1 }))).toEqual({ a: 1 })
    })

    it('decodes base64-wrapped JSON', () => {
        const wrapped = platform.stringToBytes(platform.bytesToBase64(toJsonBytes({ b: true })))
        expect(decodeGraphContent(wrapped)).toEqual({ b: true })
    })

    it.each([
        ['empty', new Uint8Array()],
        ['missing', undefined],
        ['not JSON', platform.stringToBytes('not json')],
        ['an array', toJsonBytes([1, 2])],
        ['a string', toJsonBytes('text')],
    ])('returns undefined for %s content', (_name, content) => {
        expect(decodeGraphContent(content)).toBeUndefined()
    })
})

describe('buildPamLinkGraphState', () => {
    const resource = newUid()
    const user1 = newUid()
    const user2 = newUid()

    it('keeps the latest meta edge per vertex', () => {
        const state = buildPamLinkGraphState([metaEdge(resource, { v: 1 }), metaEdge(resource, { v: 2 })])
        expect(state.meta.get(resource)).toEqual({ v: 2 })
    })

    it('prefers the "meta" path over a legacy edge without a path, in any order', () => {
        const state = buildPamLinkGraphState([
            metaEdge(resource, { from: 'meta' }),
            metaEdge(resource, { from: 'legacy' }, null),
        ])
        expect(state.meta.get(resource)).toEqual({ from: 'meta' })
    })

    it('falls back to a legacy edge without a path', () => {
        expect(buildPamLinkGraphState([metaEdge(resource, { from: 'legacy' }, null)]).meta.get(resource)).toEqual({
            from: 'legacy',
        })
    })

    it('ignores data edges on other paths such as jit_settings', () => {
        const state = buildPamLinkGraphState([
            metaEdge(resource, { a: 1 }),
            metaEdge(resource, { jit: true }, 'jit_settings'),
        ])
        expect(state.meta.get(resource)).toEqual({ a: 1 })
    })

    it('collects ACL edges per resource and user', () => {
        const state = buildPamLinkGraphState([
            aclEdge(user1, resource, { is_admin: true }),
            aclEdge(user2, resource, { is_launch_credential: true }),
            aclEdge(user1, resource, { is_admin: true, belongs_to: true }),
        ])
        expect(Object.fromEntries(state.acl.get(resource)!)).toEqual({
            [user1]: { is_admin: true, belongs_to: true },
            [user2]: { is_launch_credential: true },
        })
    })

    it('applies deletion edges to ACL and meta', () => {
        const state = buildPamLinkGraphState([
            aclEdge(user1, resource, { is_admin: true }),
            metaEdge(resource, { a: 1 }),
            deletionEdge(user1, resource),
            deletionEdge(resource, resource),
        ])
        expect(state.acl.get(resource)?.size).toBe(0)
        expect(state.meta.has(resource)).toBe(false)
    })

    it('skips entries without data or a ref', () => {
        const state = buildPamLinkGraphState([{}, { data: { type: 0 } }])
        expect(state.meta.size).toBe(0)
        expect(state.acl.size).toBe(0)
    })
})

describe('loadPamLinkGraphState', () => {
    it('follows sync pages until hasMore is false', async () => {
        const configUid = newUid()
        const resource = newUid()
        const pages = [
            { syncPoint: 5, hasMore: true, data: [metaEdge(resource, { page: 1 })] },
            { syncPoint: 9, hasMore: false, data: [metaEdge(resource, { page: 2 })] },
        ]
        const auth = new FakeAuth().on(PATHS.graphSync, () => pages.shift())

        const state = await loadPamLinkGraphState(auth.asAuth(), configUid)

        const calls = auth.callsTo(PATHS.graphSync)
        expect(calls.map((c) => c.data.syncPoint)).toEqual([0, 5])
        expect(webSafe64FromBytes(calls[0].data.streamId)).toBe(configUid)
        expect(state.meta.get(resource)).toEqual({ page: 2 })
    })

    it('stops when the sync point does not advance', async () => {
        const auth = new FakeAuth().on(PATHS.graphSync, () => ({ syncPoint: 0, hasMore: true, data: [] }))
        await loadPamLinkGraphState(auth.asAuth(), newUid())
        expect(auth.callsTo(PATHS.graphSync)).toHaveLength(1)
    })
})

describe('mergeAllowedSettings', () => {
    it('sets, keeps and removes settings', () => {
        const target: Record<string, unknown> = { rotation: true, connections: false }
        expect(mergeAllowedSettings(target, { connections: true, sessionRecording: null })).toBe(true)
        expect(target).toEqual({ rotation: true, connections: true })

        expect(mergeAllowedSettings(target, { connections: true })).toBe(false)
        expect(mergeAllowedSettings(target, { rotation: null })).toBe(true)
        expect(target).toEqual({ connections: true })
    })
})

describe('buildConfigurationMeta', () => {
    it('merges into the existing settings and keeps other keys', () => {
        const existing = { allowedSettings: { rotation: true, portForwards: true, connections: false }, other: 'x' }
        const { content, dirty } = buildConfigurationMeta(existing, { connections: true, portForwards: null })

        expect(dirty).toBe(true)
        expect(content).toEqual({ allowedSettings: { rotation: true, connections: true }, other: 'x' })
        expect(existing.allowedSettings).toEqual({ rotation: true, portForwards: true, connections: false })
    })

    it('reports no change when the value is already set', () => {
        expect(buildConfigurationMeta({ allowedSettings: { connections: true } }, { connections: true }).dirty).toBe(
            false
        )
    })

    it('replaces malformed allowedSettings', () => {
        expect(buildConfigurationMeta({ allowedSettings: 'bad' }, { connections: true }).content).toEqual({
            allowedSettings: { connections: true },
        })
    })
})

describe('buildResourceMeta', () => {
    it('upgrades to v1 and keeps keys it does not manage', () => {
        const existing = { allowedSettings: { portForwards: true }, locked: true, defaultElevationTime: 60_000 }
        const { content, dirty } = buildResourceMeta(existing, 'allowedSettings', { connections: true })

        expect(dirty).toBe(true)
        expect(content).toEqual({
            version: 1,
            rotateOnTermination: false,
            allowedSettings: { portForwards: true, connections: true },
            locked: true,
            defaultElevationTime: 60_000,
        })
    })

    it('keeps an existing rotateOnTermination value', () => {
        const { content } = buildResourceMeta({ version: 1, rotateOnTermination: true }, 'allowedSettings', {})
        expect(content.rotateOnTermination).toBe(true)
    })

    it('reports no change for an up-to-date v1 edge', () => {
        const existing = { version: 1, rotateOnTermination: false, allowedSettings: { connections: true } }
        expect(buildResourceMeta(existing, 'allowedSettings', { connections: true }).dirty).toBe(false)
    })

    it('writes settings under a custom name for remote browsers', () => {
        const { content } = buildResourceMeta(undefined, 'pamRemoteBrowserSettings', { connections: true })
        expect(content).toEqual({
            version: 1,
            rotateOnTermination: false,
            pamRemoteBrowserSettings: { connections: true },
        })
    })
})

describe('mergeAclContent', () => {
    it('merges into an existing edge and keeps its flags', () => {
        expect(mergeAclContent({ belongs_to: true }, { is_admin: true })).toEqual({ belongs_to: true, is_admin: true })
    })

    it('returns undefined when nothing changes', () => {
        expect(mergeAclContent({ is_admin: true, belongs_to: true }, { is_admin: true })).toBeUndefined()
    })

    it('creates content for a new edge', () => {
        expect(mergeAclContent(undefined, { is_launch_credential: true })).toEqual({ is_launch_credential: true })
    })
})
