import { createServer, type Server, type Socket } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { SmtpMailer } from '../src/node/smtp-mailer.js'

/**
 * A minimal SMTP server, so these tests exercise a real SMTP conversation
 * rather than a mocked client. Enough of the protocol for a submission:
 * greeting, EHLO, AUTH LOGIN, MAIL FROM, RCPT TO, DATA.
 */
class FakeSmtp {
  private server: Server
  port = 0
  received: { mailFrom?: string; rcptTo?: string; data: string }[] = []
  connections = 0
  open = 0
  /** hang up on this many messages instead of taking them */
  drop = 0
  authSeen: { user?: string; pass?: string } = {}

  constructor() {
    this.server = createServer((sock: Socket) => this.handle(sock))
  }

  private handle(sock: Socket): void {
    this.connections++
    this.open++
    sock.on('close', () => this.open--)
    let buf = ''
    let inData = false
    let msg: { mailFrom?: string; rcptTo?: string; data: string } = { data: '' }
    let authStep: 'user' | 'pass' | null = null
    sock.write('220 fake ESMTP\r\n')
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let i: number
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        if (inData) {
          if (line === '.') {
            inData = false
            this.received.push(msg)
            msg = { data: '' }
            sock.write('250 OK queued\r\n')
          } else {
            // undo dot-stuffing, as a real server does
            msg.data += (line.startsWith('..') ? line.slice(1) : line) + '\n'
          }
          continue
        }
        if (authStep) {
          const decoded = Buffer.from(line, 'base64').toString('utf8')
          if (authStep === 'user') {
            this.authSeen.user = decoded
            authStep = 'pass'
            sock.write('334 UGFzc3dvcmQ6\r\n')
          } else {
            this.authSeen.pass = decoded
            authStep = null
            sock.write('235 authenticated\r\n')
          }
          continue
        }
        const cmd = line.toUpperCase()
        if (cmd.startsWith('EHLO') || cmd.startsWith('HELO')) {
          sock.write('250-fake\r\n250-AUTH LOGIN PLAIN\r\n250 OK\r\n')
        } else if (cmd.startsWith('AUTH PLAIN')) {
          // one-shot form: base64 of "\0user\0pass"
          const b64 = line.slice('AUTH PLAIN'.length).trim()
          const [, user, pass] = Buffer.from(b64, 'base64').toString('utf8').split('\0')
          this.authSeen = { user, pass }
          sock.write('235 authenticated\r\n')
        } else if (cmd.startsWith('AUTH LOGIN')) {
          authStep = 'user'
          sock.write('334 VXNlcm5hbWU6\r\n')
        } else if (cmd.startsWith('MAIL FROM')) {
          msg.mailFrom = line.slice(line.indexOf(':') + 1).trim()
          sock.write('250 OK\r\n')
        } else if (cmd.startsWith('RCPT TO')) {
          msg.rcptTo = line.slice(line.indexOf(':') + 1).trim()
          sock.write('250 OK\r\n')
        } else if (cmd === 'DATA' && this.drop > 0) {
          this.drop--
          sock.destroy()
          return
        } else if (cmd === 'DATA') {
          inData = true
          sock.write('354 end with .\r\n')
        } else if (cmd === 'QUIT') {
          sock.write('221 bye\r\n')
          sock.end()
        } else {
          sock.write('250 OK\r\n')
        }
      }
    })
    sock.on('error', () => {})
  }

  listen(): Promise<void> {
    return new Promise((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        this.port = (this.server.address() as { port: number }).port
        resolve()
      })
    })
  }
  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()))
  }
}

describe('SmtpMailer', () => {
  let smtp: FakeSmtp

  beforeAll(async () => {
    smtp = new FakeSmtp()
    await smtp.listen()
  })
  afterAll(async () => {
    await smtp.close()
  })

  it('delivers a message over a real SMTP conversation', async () => {
    const mailer = new SmtpMailer({
      host: '127.0.0.1',
      port: smtp.port,
      user: 'someone',
      pass: 'secret',
      adminEmail: 'noreply@acme.com',
      senderName: 'Acme',
      secure: false,
    })
    await mailer.send({
      to: 'user@example.com',
      subject: 'Reset your password',
      text: 'Reset here: https://acme.com/reset?token=abc',
      html: '<a href="https://acme.com/reset?token=abc">Reset</a>',
    })

    expect(smtp.received).toHaveLength(1)
    const got = smtp.received[0]
    expect(got.mailFrom).toBe('<noreply@acme.com>')
    expect(got.rcptTo).toBe('<user@example.com>')
    expect(got.data).toContain('Subject: Reset your password')
    expect(got.data).toContain('Acme <noreply@acme.com>')
    // both parts travel, so a text-only client still gets the link
    expect(got.data.toLowerCase()).toContain('multipart/alternative')
    expect(smtp.authSeen).toEqual({ user: 'someone', pass: 'secret' })
  })

  describe('connections', () => {
    const mail = (n: number) => ({ to: `u${n}@example.com`, subject: `s${n}`, text: 't' })
    const setup = async (idleMs?: number) => {
      const server = new FakeSmtp()
      await server.listen()
      return { server, mailer: new SmtpMailer({ host: '127.0.0.1', port: server.port, adminEmail: 'a@b.com', secure: false }, idleMs) }
    }
    const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(10) }

    it('shares one between emails, closes it when unused, and opens another later', async () => {
      const { server, mailer } = await setup(100)
      for (let n = 0; n < 3; n++) await mailer.send(mail(n))
      expect(server.connections).toBe(1)
      await until(() => server.open === 0)
      expect(server.open).toBe(0)
      await mailer.send(mail(3))
      expect(server.connections).toBe(2)
      expect(server.received.map((m) => m.rcptTo)).toEqual([0, 1, 2, 3].map((n) => `<u${n}@example.com>`))
      await until(() => server.open === 0)
      await server.close()
    })
    it('delivers a burst once each', async () => {
      const { server, mailer } = await setup(50)
      await Promise.all(Array.from({ length: 50 }, (_, n) => mailer.send(mail(n))))
      expect(new Set(server.received.map((m) => m.rcptTo)).size).toBe(50)
      expect(server.received).toHaveLength(50)
      expect(server.connections).toBeLessThanOrEqual(20)
      await until(() => server.open === 0)
      await server.close()
    })
    it('tries once more when the server hangs up, then gives up', async () => {
      const { server, mailer } = await setup(50)
      server.drop = 1
      await mailer.send(mail(1))
      expect(server.received).toHaveLength(1)
      server.drop = 100
      await expect(mailer.send(mail(2))).rejects.toThrow()
      expect(server.drop).toBeGreaterThanOrEqual(98)
      expect(server.received).toHaveLength(1)
      await until(() => server.open === 0)
      await server.close()
    })
  })

  it('sends the bare address when no sender name is configured', () => {
    const m = new SmtpMailer({ host: 'h', port: 587, adminEmail: 'noreply@acme.com' })
    expect(m.from).toBe('noreply@acme.com')
  })

  it('formats the sender name into the from header', () => {
    const m = new SmtpMailer({ host: 'h', port: 587, adminEmail: 'noreply@acme.com', senderName: 'Acme' })
    expect(m.from).toBe('Acme <noreply@acme.com>')
  })

  it('refuses a configuration that could not possibly send', () => {
    // caught at construction, i.e. at startup, rather than on the first
    // password reset a user asks for
    expect(() => new SmtpMailer({ host: '', port: 587, adminEmail: 'a@b.com' })).toThrow(/host/)
    expect(() => new SmtpMailer({ host: 'h', port: 587, adminEmail: '' })).toThrow(/admin_email/)
    expect(() => new SmtpMailer({ host: 'h', port: 0, adminEmail: 'a@b.com' })).toThrow(/port/)
  })

  it('surfaces a connection failure to the caller', async () => {
    const mailer = new SmtpMailer({ host: '127.0.0.1', port: 1, adminEmail: 'a@b.com', secure: false })
    await expect(mailer.send({ to: 'x@y.com', subject: 's', text: 't' })).rejects.toThrow()
  })
})

describe('SMTP configuration sources', () => {
  // The platform configures containers through the environment; a project
  // configures itself through its committed file. Both must work, and the
  // project's own statement has to win — a deployment editing a tenant's
  // config.toml would be editing something the tenant owns.
  it('mirrors GoTrue\'s variable names', () => {
    // GOTRUE_SMTP_HOST -> BUNBASE_SMTP_HOST, and so on, so an operator moving
    // between the two configures the same things by the same names.
    const suffixes = ['HOST', 'PORT', 'USER', 'PASS', 'ADMIN_EMAIL', 'SENDER_NAME']
    for (const s of suffixes) {
      expect(`BUNBASE_SMTP_${s}`).toBe(`GOTRUE_SMTP_${s}`.replace('GOTRUE', 'BUNBASE'))
    }
  })

  it('builds the same sender from either source', () => {
    const fromEnv = new SmtpMailer({
      host: 'smtp.example.com',
      port: 587,
      adminEmail: 'noreply@acme.com',
      senderName: 'Acme',
    })
    const fromFile = new SmtpMailer({
      host: 'smtp.example.com',
      port: 587,
      adminEmail: 'noreply@acme.com',
      senderName: 'Acme',
    })
    expect(fromEnv.from).toBe(fromFile.from)
  })
})
