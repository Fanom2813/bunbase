import { describe, expect, it } from 'bun:test'
import { launchdPlist, serviceSpec, systemdUnit } from '../src/cli/service.js'

const opts = { host: '0.0.0.0', port: 8080, portIsDefault: false }

describe('bunbase service', () => {
  it('makes a systemd unit that starts at boot and after any failure', () => {
    const unit = systemdUnit(serviceSpec(opts, '/opt/my app/cli.js'))
    expect(unit).toMatch(/^ExecStart=.*--host 0\.0\.0\.0 --port 8080$/m)
    expect(unit).toContain('Restart=on-failure')
    expect(unit).toContain('StartLimitIntervalSec=0')
    expect(unit).toContain('WantedBy=default.target')
  })

  it('quotes what systemd would read as its own, and leaves the default port out', () => {
    const unit = systemdUnit({ command: ['/p/bun', '/a b/100%/$x.js', '--host', '127.0.0.1'], env: { PATH: '/a:/b c' }, log: '' })
    expect(unit).toContain('ExecStart=/p/bun "/a b/100%%/$$x.js" --host 127.0.0.1')
    expect(unit).toContain('Environment="PATH=/a:/b c"')
    expect(serviceSpec({ ...opts, portIsDefault: true }, 'x').command).not.toContain('--port')
  })

  it('makes a launchd file that only starts it again after a failure, with the values escaped', () => {
    const plist = launchdPlist({ command: ['/p/bunbase', '--host', 'a&b'], env: { PATH: '/x<y' }, log: '/h/service.log' })
    expect(plist).toContain('<string>a&#38;b</string>')
    expect(plist).toContain('<string>/x&#60;y</string>')
    expect(plist).toContain('<key>SuccessfulExit</key><false/>')
    expect(plist).toContain('<key>RunAtLoad</key><true/>')
  })
})
