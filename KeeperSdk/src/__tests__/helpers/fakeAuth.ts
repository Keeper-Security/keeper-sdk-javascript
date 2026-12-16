import type { Auth } from '@keeper-security/keeperapi'

type Message = { path: string; data?: any }
type Handler = (data: any, message: Message) => any

export type RecordedCall = {
    method: 'executeRest' | 'executeRouterRest' | 'executeRouterRestAction'
    path: string
    data: any
    message: Message
}

/**
 * Stand-in for keeperapi `Auth`. Requests are built by the real keeperapi message
 * factories; this routes them by REST path to a handler and records every call.
 * A request with no handler fails the test, so unexpected network calls are caught.
 */
export class FakeAuth {
    public sessionToken: string | undefined = 'test-session-token'
    public readonly calls: RecordedCall[] = []
    private readonly handlers = new Map<string, Handler>()

    on(path: string, handler: Handler): this {
        this.handlers.set(path, handler)
        return this
    }

    callsTo(path: string): RecordedCall[] {
        return this.calls.filter((call) => call.path === path)
    }

    asAuth(): Auth {
        return this as unknown as Auth
    }

    executeRest = async (message: Message) => this.dispatch('executeRest', message)
    executeRouterRest = async (message: Message) => this.dispatch('executeRouterRest', message)
    executeRouterRestAction = async (message: Message) => {
        await this.dispatch('executeRouterRestAction', message)
    }

    private async dispatch(method: RecordedCall['method'], message: Message): Promise<any> {
        this.calls.push({ method, path: message.path, data: message.data, message })
        const handler = this.handlers.get(message.path)
        if (!handler) throw new Error(`FakeAuth: unexpected request to "${message.path}"`)
        return handler(message.data, message)
    }
}

export const PATHS = {
    rotationInfo: 'pam/get_rotation_info',
    configurationController: 'pam/get_configuration_controller',
    onlineControllers: 'api/user/get_controllers',
    sendControllerMessage: 'api/user/send_controller_message',
    graphSync: 'api/user/graph-sync/pam/sync',
    graphLeafs: 'api/user/graph-sync/pam/get_leafs',
    graphAddData: 'api/user/graph-sync/pam/add_data',
    configureNetworkGraph: 'api/user/configure_network_graph',
    recordsUpdate: 'vault/records_update',
} as const
