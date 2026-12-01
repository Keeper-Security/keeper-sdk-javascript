import { getKeeperPushSocketUrl } from '../utils'

describe('getKeeperPushSocketUrl', () => {
    it('uses the push.services subdomain for a cloud host', () => {
        expect(getKeeperPushSocketUrl('keepersecurity.com')).toBe(
            'wss://push.services.keepersecurity.com/wss_open_connection'
        )
    })

    it('uses the GovCloud push host for the GovCloud host', () => {
        expect(getKeeperPushSocketUrl('govcloud.keepersecurity.us')).toBe(
            'wss://push.services.keepersecurity.us/wss_open_connection'
        )
    })

    it('uses the server host itself for a self-managed server', () => {
        expect(getKeeperPushSocketUrl('10.0.0.99', true)).toBe('wss://10.0.0.99/wss_open_connection')
    })
})
