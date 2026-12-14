import type { Auth } from '@keeper-security/keeperapi'
import { GraphSync, platform, syncPamLinkDagForConfigRoot, webSafe64FromBytes } from '@keeper-security/keeperapi'

export const PAM_GRAPH_META_PATH = 'meta'

export const PAM_RESOURCE_META_VERSION = 1

export type PamGraphContent = Record<string, unknown>

export type PamLinkGraphState = {
    meta: Map<string, PamGraphContent>
    acl: Map<string, Map<string, PamGraphContent>>
}

function isPlainObject(value: unknown): value is PamGraphContent {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

function refUid(ref: GraphSync.IGraphSyncRef | null | undefined): string | undefined {
    return ref?.value && ref.value.length > 0 ? webSafe64FromBytes(ref.value) : undefined
}

export function decodeGraphContent(content: Uint8Array | null | undefined): PamGraphContent | undefined {
    if (!content || content.length === 0) return undefined
    const text = platform.bytesToString(content)
    const parse = (value: string): unknown => {
        try {
            return JSON.parse(value)
        } catch {
            return undefined
        }
    }
    let parsed = parse(text)
    if (parsed === undefined) {
        try {
            parsed = parse(platform.bytesToString(platform.base64ToBytes(text)))
        } catch {
            parsed = undefined
        }
    }
    return isPlainObject(parsed) ? parsed : undefined
}


export function buildPamLinkGraphState(entries: GraphSync.IGraphSyncDataPlus[]): PamLinkGraphState {
    const pathMeta = new Map<string, PamGraphContent>()
    const legacyMeta = new Map<string, PamGraphContent>()
    const acl = new Map<string, Map<string, PamGraphContent>>()

    for (const entry of entries) {
        const data = entry.data
        if (!data) continue
        const uid = refUid(data.ref)
        const parentUid = refUid(data.parentRef)
        if (!uid) continue

        switch (data.type) {
            case GraphSync.GraphSyncDataType.GSE_DATA: {
                const target = data.path === PAM_GRAPH_META_PATH ? pathMeta : !data.path ? legacyMeta : undefined
                const content = target ? decodeGraphContent(data.content) : undefined
                if (target && content) target.set(uid, content)
                break
            }
            case GraphSync.GraphSyncDataType.GSE_ACL: {
                if (!parentUid) break
                let users = acl.get(parentUid)
                if (!users) {
                    users = new Map()
                    acl.set(parentUid, users)
                }
                users.set(uid, decodeGraphContent(data.content) ?? {})
                break
            }
            case GraphSync.GraphSyncDataType.GSE_DELETION: {
                if (!parentUid || parentUid === uid) {
                    pathMeta.delete(uid)
                    legacyMeta.delete(uid)
                } else {
                    acl.get(parentUid)?.delete(uid)
                }
                break
            }
        }
    }

    const meta = new Map(legacyMeta)
    for (const [uid, content] of pathMeta) meta.set(uid, content)
    return { meta, acl }
}

export async function loadPamLinkGraphState(auth: Auth, configurationUid: string): Promise<PamLinkGraphState> {
    const entries: GraphSync.IGraphSyncDataPlus[] = []
    let syncPoint = 0
    for (;;) {
        const result = await syncPamLinkDagForConfigRoot(auth, configurationUid, syncPoint)
        entries.push(...(result.data ?? []))
        const next = Number(result.syncPoint ?? 0)
        if (!result.hasMore || next <= syncPoint) break
        syncPoint = next
    }
    return buildPamLinkGraphState(entries)
}


export function mergeAllowedSettings(target: PamGraphContent, changes: Record<string, boolean | null>): boolean {
    let dirty = false
    for (const [key, value] of Object.entries(changes)) {
        if (value === null) {
            if (key in target) {
                delete target[key]
                dirty = true
            }
        } else if (target[key] !== value) {
            target[key] = value
            dirty = true
        }
    }
    return dirty
}

export function buildConfigurationMeta(
    existing: PamGraphContent | undefined,
    changes: Record<string, boolean | null>
): { content: PamGraphContent; dirty: boolean } {
    const content: PamGraphContent = { ...(existing ?? {}) }
    const allowedSettings = isPlainObject(content.allowedSettings) ? { ...content.allowedSettings } : {}
    const dirty = mergeAllowedSettings(allowedSettings, changes)
    content.allowedSettings = allowedSettings
    return { content, dirty }
}


export function buildResourceMeta(
    existing: PamGraphContent | undefined,
    settingsName: string,
    changes: Record<string, boolean | null>
): { content: PamGraphContent; dirty: boolean } {
    const content: PamGraphContent = { ...(existing ?? {}) }
    const settings = isPlainObject(content[settingsName]) ? { ...(content[settingsName] as PamGraphContent) } : {}
    let dirty = mergeAllowedSettings(settings, changes)
    content[settingsName] = settings
    if (content.version !== PAM_RESOURCE_META_VERSION) {
        content.version = PAM_RESOURCE_META_VERSION
        dirty = true
    }
    if (typeof content.rotateOnTermination !== 'boolean') {
        content.rotateOnTermination = false
        dirty = true
    }
    return { content, dirty }
}

export function mergeAclContent(
    existing: PamGraphContent | undefined,
    changes: PamGraphContent
): PamGraphContent | undefined {
    const content: PamGraphContent = { ...(existing ?? {}), ...changes }
    if (existing && Object.keys(changes).every((key) => existing[key] === changes[key])) return undefined
    return content
}
