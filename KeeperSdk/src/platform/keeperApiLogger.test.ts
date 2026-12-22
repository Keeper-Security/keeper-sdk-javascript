import { logger as keeperApiLogger, setLogger as setKeeperApiLogger } from '@keeper-security/keeperapi'
import type { Logger as KeeperApiLogger } from '@keeper-security/keeperapi'
import { resetLogger, setLogger } from '../utils'
import type { ILogger } from '../utils'
import { installKeeperApiLogger } from './keeperApiLogger'

function mockLogger(): jest.Mocked<ILogger> {
    return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}

describe('installKeeperApiLogger', () => {
    let consoleError: jest.SpyInstance

    beforeEach(() => {
        consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    })

    afterEach(() => {
        consoleError.mockRestore()
        setKeeperApiLogger(null)
        resetLogger()
    })

    it('sends push socket close reasons to the SDK debug log instead of console.error', () => {
        const sdkLogger = mockLogger()
        setLogger(sdkLogger)
        installKeeperApiLogger()

        keeperApiLogger.error('Incorrect internal error: ', 'Invalid public key id')

        expect(sdkLogger.debug).toHaveBeenCalledWith('Incorrect internal error: ', 'Invalid public key id')
        expect(consoleError).not.toHaveBeenCalled()
    })

    it('keeps other keeperapi errors on console.error', () => {
        installKeeperApiLogger()

        keeperApiLogger.error('Request failed')

        expect(consoleError).toHaveBeenCalledWith('Request failed')
    })

    it('leaves a logger the application sets on keeperapi afterwards in place', () => {
        installKeeperApiLogger()
        const appLogger: jest.Mocked<KeeperApiLogger> = mockLogger()
        setKeeperApiLogger(appLogger)

        keeperApiLogger.error('Request failed')

        expect(appLogger.error).toHaveBeenCalledWith('Request failed')
        expect(consoleError).not.toHaveBeenCalled()
    })
})
