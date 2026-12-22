import { setLogger as setKeeperApiLogger } from '@keeper-security/keeperapi'
import { logger } from '../utils'

/** keeperapi logs non-fatal push socket close reasons (e.g. "Invalid public key id") as errors with this prefix. */
const PUSH_SOCKET_CLOSE_LOG_PREFIX = 'Incorrect internal error'

function isPushSocketCloseLog(args: unknown[]): boolean {
    return typeof args[0] === 'string' && args[0].startsWith(PUSH_SOCKET_CLOSE_LOG_PREFIX)
}

/**
 * Installs keeperapi's default console logger, except push socket close reasons go to the SDK debug log
 * so they don't break into interactive login prompts. Installed once at startup, so a logger the
 * application later sets on keeperapi takes precedence.
 */
export function installKeeperApiLogger(): void {
    setKeeperApiLogger({
        debug: (...args) => console.log(...args),
        info: (...args) => console.info(...args),
        warn: (...args) => console.warn(...args),
        error: (...args) => (isPushSocketCloseLog(args) ? logger.debug(...args) : console.error(...args)),
    })
}
