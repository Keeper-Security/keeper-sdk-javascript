import { GraphSync, normal64Bytes, platform, webSafe64FromBytes } from '@keeper-security/keeperapi'
import type { DRecord } from '@keeper-security/keeperapi'
import { InMemoryStorage } from '../../KeeperSdk/src/storage/InMemoryStorage'
import { FakeAuth, PATHS } from './fakeAuth'

/** Random 16-byte UID in Keeper's web-safe base64 form. */
export const newUid = (): string => webSafe64FromBytes(platform.getRandomBytes(16))

export const toJsonBytes = (value: unknown): Uint8Array => platform.stringToBytes(JSON.stringify(value))
export const fromJsonBytes = (bytes: Uint8Array): any => JSON.parse(platform.bytesToString(bytes))

export type RecordSpec = {
    uid?: string
    type: string
    title?: string
    fields?: any[]
    custom?: any[]
    version?: number
    withKey?: boolean
}

/** Adds a typed record (and, by default, its record key) to storage. */
export async function addRecord(storage: InMemoryStorage, spec: RecordSpec): Promise<DRecord & { key: Uint8Array }> {
    const uid = spec.uid ?? newUid()
    const key = platform.getRandomBytes(32)
    const record = {
        kind: 'record',
        uid,
        version: spec.version ?? 3,
        revision: 1,
        shared: false,
        clientModifiedTime: Date.now(),
        data: {
            type: spec.type,
            title: spec.title ?? `${spec.type} ${uid.slice(0, 4)}`,
            fields: spec.fields ?? [],
            custom: spec.custom ?? [],
            notes: '',
        },
    } as unknown as DRecord
    await storage.put(record as any)
    if (spec.withKey !== false) await storage.saveKeyBytes(uid, key)
    return Object.assign(record, { key })
}

export async function addRotation(
    storage: InMemoryStorage,
    recordUid: string,
    rotation: { configurationUid?: string; resourceUid?: string }
): Promise<void> {
    await storage.put({ kind: 'record_rotation', uid: recordUid, recordUid, ...rotation } as any)
}

/** Decrypts the record payload sent in a `vault/records_update` request. */
export async function decryptRecordUpdate(data: any, key: Uint8Array): Promise<any> {
    const decrypted = await platform.aesGcmDecrypt(data.records[0].data, key)
    return JSON.parse(platform.bytesToString(decrypted))
}

/* ---------- PAM link graph (DAG) ---------- */

export const graphRef = (uid: string, type = GraphSync.RefType.RFT_PAM_MACHINE): GraphSync.IGraphSyncRef => ({
    type,
    value: normal64Bytes(uid),
})

export const metaEdge = (vertexUid: string, content: unknown, path: string | null = 'meta') => ({
    data: {
        type: GraphSync.GraphSyncDataType.GSE_DATA,
        ref: graphRef(vertexUid),
        parentRef: graphRef(vertexUid),
        content: toJsonBytes(content),
        ...(path === null ? {} : { path }),
    },
})

export const aclEdge = (userUid: string, resourceUid: string, content: unknown) => ({
    data: {
        type: GraphSync.GraphSyncDataType.GSE_ACL,
        ref: graphRef(userUid, GraphSync.RefType.RFT_PAM_USER),
        parentRef: graphRef(resourceUid),
        content: toJsonBytes(content),
    },
})

export const deletionEdge = (uid: string, parentUid: string) => ({
    data: {
        type: GraphSync.GraphSyncDataType.GSE_DELETION,
        ref: graphRef(uid),
        parentRef: graphRef(parentUid),
    },
})

/** Serves a PAM link graph per configuration stream on the graph-sync endpoint. */
export function serveGraph(auth: FakeAuth, streams: Record<string, any[]>): FakeAuth {
    return auth.on(PATHS.graphSync, (data) => ({
        streamId: data.streamId,
        syncPoint: 1,
        hasMore: false,
        data: streams[webSafe64FromBytes(data.streamId)] ?? [],
    }))
}

export type WrittenEdge = {
    type: GraphSync.GraphSyncDataType
    refUid: string
    refType: GraphSync.RefType
    parentUid?: string
    path?: string
    content?: any
}

/** Decodes every edge sent through `graph-sync/pam/add_data`. */
export function writtenEdges(auth: FakeAuth): WrittenEdge[] {
    return auth.callsTo(PATHS.graphAddData).flatMap((call) =>
        (call.data.data as GraphSync.IGraphSyncData[]).map((edge) => ({
            type: edge.type,
            refUid: webSafe64FromBytes(edge.ref.value),
            refType: edge.ref.type,
            parentUid: edge.parentRef?.value ? webSafe64FromBytes(edge.parentRef.value) : undefined,
            path: edge.path || undefined,
            content: edge.content && edge.content.length ? fromJsonBytes(edge.content) : undefined,
        }))
    )
}

export { InMemoryStorage }
