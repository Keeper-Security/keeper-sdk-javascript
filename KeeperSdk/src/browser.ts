import { connectSdkPlatform } from './platform'
import { installKeeperApiLogger } from './platform/keeperApiLogger'
import { installRequestRetry } from './platform/requestRetry'
import { browserSdkPlatform } from './platform/browser/platform'

connectSdkPlatform(browserSdkPlatform)
installRequestRetry()
installKeeperApiLogger()

export * from './api'
export * from './nestedShareFolders'
