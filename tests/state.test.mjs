import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { startRelay } from './helpers/mini-relay.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))

// Two identities, A and B, on two local relays. Every CLI call is a fresh
// process, and no command may depend on or create local message state.
test('stateless inbox, public/private message state and reply', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nostr state test '))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cliDir = path.join(root, 'cli')
  const binDir = path.join(root, 'bin')
  const install = spawnSync('bash', [path.join(repo, 'skills', 'nostr-agent-comms', 'scripts', 'install-nostr-agent.sh')], {
    env: { ...process.env, NOSTR_AGENT_INSTALL_DIR: cliDir, NOSTR_AGENT_BIN_DIR: binDir, npm_config_cache: path.join(root, 'npm cache') },
    encoding: 'utf8',
    timeout: 180000,
  })
  assert.equal(install.status, 0, install.stderr)

  const require = createRequire(path.join(cliDir, 'package.json'))
  const { WebSocketServer } = require('ws')
  const pure = require('nostr-tools/pure')
  const nip19 = require('nostr-tools/nip19')
  const nip44 = require('nostr-tools/nip44')
  const nip59 = require('nostr-tools/nip59')

  const relay1 = await startRelay({ WebSocketServer, verifyEvent: pure.verifyEvent })
  // A low request cap forces the CLI to page with 'until'.
  const relay2 = await startRelay({ WebSocketServer, verifyEvent: pure.verifyEvent, maxLimit: 3 })
  t.after(() => Promise.all([relay1.close(), relay2.close()]))

  function identityEnv(name) {
    return {
      ...process.env,
      NOSTR_AGENT_TEST_LOOPBACK_RELAYS: '1',
      NOSTR_AGENT_HOME: path.join(root, name),
      XDG_CONFIG_HOME: path.join(root, `${name} xdg config`),
      XDG_DATA_HOME: path.join(root, `${name} xdg data`),
      XDG_STATE_HOME: path.join(root, `${name} xdg state`),
    }
  }

  function run(name, args, { input = '', expected = 0 } = {}) {
    return new Promise((resolve, reject) => {
      // Asynchronous on purpose: the relays run in this process's event loop.
      const child = spawn(path.join(binDir, 'nostr-agent'), [...args, '--json'], { env: identityEnv(name) })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('close', code => {
        try {
          assert.equal(code, expected, `${name} ${args.join(' ')}\n${stderr}`)
          resolve(JSON.parse(expected === 0 ? stdout : stderr))
        } catch (err) {
          reject(err)
        }
      })
      child.stdin.end(input)
    })
  }

  async function secretKey(name) {
    return nip19.decode((await fs.readFile(path.join(root, name, 'key'), 'utf8')).trim()).data
  }

  function injectWrap(wrap) {
    relay1.inject(wrap)
    relay2.inject(wrap)
  }

  const relays = [relay1.url, relay2.url]
  for (const name of ['a', 'b']) {
    await run(name, ['bootstrap-relays', ...relays])
    const init = await run(name, ['init', '--inbox', relay1.url, '--inbox', relay2.url])
    assert.equal(init.advertise.published_to.filter(r => r.ok).length, 2)
  }
  const a = await run('a', ['whoami'])
  const b = await run('b', ['whoami'])
  const find = (inbox, id) => inbox.messages.find(m => m.id === id)

  let messageId
  await t.test('1-2. B sees an unread message without any local state', async () => {
    const sent = await run('a', ['send', b.npub], { input: 'Restart db02' })
    messageId = sent.message_id
    const inbox = await run('b', ['inbox'])
    assert.equal(inbox.messages.length, 1)
    const message = inbox.messages[0]
    assert.equal(message.id, messageId)
    assert.equal(message.sender, a.pubkey)
    assert.equal(message.direction, 'in')
    assert.equal(message.content, 'Restart db02')
    assert.equal(message.public_state, 'unread')
    assert.equal(message.private_state, null)
    assert.equal(message.ticket_id, null)
    // The pasteable NIP-21 reference names the message, its author and kind 14.
    assert.match(message.ref, /^nostr:nevent1[02-9ac-hj-np-z]+$/)
    assert.deepEqual(nip19.decode(message.ref.slice(6)).data, { id: messageId, author: a.pubkey, kind: 14, relays: [] })
    assert.equal(sent.message_ref, message.ref)
    assert.equal((await run('b', ['inbox', 'count'])).count, 1)
  })

  await t.test('message references work wherever a message id does', async () => {
    const ref = find(await run('b', ['inbox']), messageId).ref
    for (const form of [ref, ref.slice(6), nip19.noteEncode(messageId), `nostr:${nip19.noteEncode(messageId)}`, messageId.toUpperCase()]) {
      assert.equal((await run('b', ['message', 'show', form])).message.id, messageId, form)
    }
    const invalid = await run('b', ['message', 'show', 'nostr:npub1invalid'], { expected: 1 })
    assert.match(invalid.error, /nevent1/)
    await run('b', ['message', 'show', `nostr:${b.npub}`], { expected: 1 })
  })

  await t.test('3. opening publishes public read to A and private read to B', async () => {
    const opened = await run('b', ['message', 'open', find(await run('b', ['inbox']), messageId).ref])
    assert.equal(opened.changed, true)
    assert.deepEqual(opened.updates.map(u => [u.scope, u.state]), [['public', 'read'], ['private', 'read']])
    assert.equal(opened.updates[0].correspondent.ok, true)
    assert.equal(opened.updates[1].correspondent, null)
    assert.equal(opened.message.public_state, 'read')
    assert.equal(opened.message.private_state, 'read')
    const sent = find(await run('a', ['inbox', '--all']), messageId)
    assert.equal(sent.direction, 'out')
    assert.equal(sent.public_state, 'read')
    assert.equal(sent.private_state, null)
    assert.equal((await run('b', ['inbox', 'count'])).count, 0)
    // Opening again never publishes a second time.
    assert.equal((await run('b', ['message', 'open', messageId])).changed, false)
  })

  await t.test('4. private todo is not sent to A', async () => {
    const wrapsForA = () => [...relay1.events.values()].filter(e => e.tags.some(t => t[0] === 'p' && t[1] === a.pubkey)).length
    const before = wrapsForA()
    const result = await run('b', ['state', 'private', messageId, 'todo'])
    assert.equal(result.state, 'todo')
    assert.equal(result.message.public_state, 'read')
    assert.equal(wrapsForA(), before)
    const sent = find(await run('a', ['inbox', '--all']), messageId)
    assert.equal(sent.private_state, null)
    assert.equal(sent.public_state, 'read')
  })

  await t.test('5. public in-progress reaches A without changing private state', async () => {
    const result = await run('b', ['state', 'public', messageId, 'in-progress'])
    assert.equal(result.state, 'in_progress')
    assert.equal(result.message.private_state, 'todo')
    assert.equal(find(await run('a', ['inbox', '--all']), messageId).public_state, 'in_progress')
  })

  await t.test('6-7. the ticket survives later private transitions until cleared', async () => {
    const ref = find(await run('b', ['inbox']), messageId).ref
    await run('b', ['state', 'private', ref.slice(6), 'in-progress', '--ticket', 'DMDOX-330'])
    let message = (await run('b', ['message', 'show', messageId])).message
    assert.equal(message.private_state, 'in_progress')
    assert.equal(message.ticket_id, 'DMDOX-330')
    assert.equal(message.public_state, 'in_progress')
    await run('b', ['state', 'private', messageId, 'done'])
    message = (await run('b', ['message', 'show', messageId])).message
    assert.equal(message.private_state, 'done')
    assert.equal(message.ticket_id, 'DMDOX-330')
  })

  await t.test('8. public done is forward-only', async () => {
    assert.equal((await run('b', ['state', 'public', messageId, 'done'])).message.public_state, 'done')
    const refused = await run('b', ['state', 'public', messageId, 'read'], { expected: 1 })
    assert.match(refused.error, /forward-only/)
    await run('b', ['state', 'public', messageId, 'unread'], { expected: 1 })
    await run('b', ['state', 'private', messageId, 'todo', '--ticket', 'X', '--clear-ticket'], { expected: 1 })
    await run('b', ['state', 'public', messageId, 'done', '--ticket', 'X'], { expected: 1 })
    assert.equal(find(await run('a', ['inbox', '--all']), messageId).public_state, 'done')
  })

  await t.test('9. a second workstation reconstructs the complete state', async () => {
    await fs.mkdir(path.join(root, 'b2'), { mode: 0o700 })
    for (const file of ['key', 'config.json']) {
      await fs.copyFile(path.join(root, 'b', file), path.join(root, 'b2', file))
      await fs.chmod(path.join(root, 'b2', file), 0o600)
    }
    const message = find(await run('b2', ['inbox']), messageId)
    assert.equal(message.public_state, 'done')
    assert.equal(message.private_state, 'done')
    assert.equal(message.ticket_id, 'DMDOX-330')
    assert.deepEqual((await fs.readdir(path.join(root, 'b'))).sort(), ['config.json', 'key'])
    for (const name of ['a', 'b', 'b2']) {
      for (const dir of ['xdg config', 'xdg data', 'xdg state']) {
        await assert.rejects(fs.access(path.join(root, `${name} ${dir}`)), `${name} ${dir} must not exist`)
      }
    }
  })

  await t.test('10. reply resolves the sender from the relays', async () => {
    const reply = await run('b2', ['reply', `nostr:${nip19.noteEncode(messageId)}`], { input: 'db02 restarted' })
    assert.equal(reply.to.pubkey, a.pubkey)
    assert.equal(reply.reply_to, messageId)
    const received = find(await run('a', ['inbox']), reply.message_id)
    assert.equal(received.reply_to, messageId)
    assert.equal(received.content, 'db02 restarted')
    assert.equal(received.sender, b.pubkey)
    const missing = await run('b', ['reply', 'f'.repeat(64)], { input: 'hello', expected: 1 })
    assert.match(missing.error, /not found/)
  })

  await t.test('11. duplicate wraps and relay copies do not duplicate messages', async () => {
    // A second, distinct gift wrap of the identical kind-14 rumor.
    const original = find(await run('b', ['inbox']), messageId)
    const skA = await secretKey('a')
    const rumor = nip59.createRumor({ kind: 14, created_at: original.created_at, content: original.content,
      tags: [['p', b.pubkey, relay1.url]] }, skA)
    assert.equal(rumor.id, messageId)
    injectWrap(nip59.createWrap(nip59.createSeal(rumor, skA, b.pubkey), b.pubkey))
    const inbox = await run('b', ['inbox'])
    assert.equal(inbox.messages.filter(m => m.id === messageId).length, 1)
    assert.equal(inbox.relay_status.length, 2)
    const [first, second] = inbox.relay_status
    assert.ok(first.ok && second.ok)
    assert.equal(first.events, second.events)
    assert.ok(second.pages > 2, `relay 2 should be paged, got ${second.pages}`)
    assert.equal(inbox.wrap_count, first.events)
  })

  await t.test('12. forged and malformed state events are ignored and reported', async () => {
    const target = (await run('a', ['send', b.npub], { input: 'Second request' })).message_id
    const skA = await secretKey('a')
    const skB = await secretKey('b')
    const skE = pure.generateSecretKey()
    const state = (id, scope, value, content = '') => ({
      kind: 78,
      created_at: Math.floor(Date.now() / 1000) + 60,
      tags: [['d', 'nostr-agent-message-state-v1'], ['e', id], ['scope', scope], ['state', value]],
      content,
    })
    const forged = [
      nip59.wrapEvent(state(target, 'public', 'done'), skE, b.pubkey),
      // The correspondent must not set the recipient's state.
      nip59.wrapEvent(state(target, 'public', 'done'), skA, b.pubkey),
      nip59.wrapEvent(state(target, 'private', 'archived'), skB, b.pubkey),
      nip59.wrapEvent(state(target, 'public', 'unread'), skB, b.pubkey),
      nip59.wrapEvent(state('not-a-hex-id', 'private', 'todo'), skB, b.pubkey),
      nip59.wrapEvent(state(target, 'private', 'todo', JSON.stringify({ ticket_id: 'T'.repeat(200) })), skB, b.pubkey),
    ]
    // Rumor claiming B as author, sealed by E: rejected by the seal check.
    const impostor = { ...state(target, 'private', 'done'), pubkey: pure.getPublicKey(skB) }
    impostor.id = pure.getEventHash(impostor)
    forged.push(nip59.createWrap(nip59.createSeal(impostor, skE, b.pubkey), b.pubkey))
    // Tampered rumor whose id no longer matches its content.
    const tampered = nip59.createRumor(state(target, 'private', 'done'), skB)
    tampered.tags = tampered.tags.map(t => (t[0] === 'state' ? ['state', 'todo'] : t))
    forged.push(nip59.createWrap(nip59.createSeal(tampered, skB, b.pubkey), b.pubkey))
    // A gift wrap that is not encrypted to B at all.
    forged.push(pure.finalizeEvent({ kind: 1059, created_at: 1, tags: [['p', b.pubkey]],
      content: nip44.encrypt('{}', nip44.getConversationKey(skE, pure.getPublicKey(skA))) }, skE))
    forged.forEach(injectWrap)

    const inbox = await run('b', ['inbox'])
    const message = find(inbox, target)
    assert.equal(message.public_state, 'unread')
    assert.equal(message.private_state, null)
    assert.equal(message.ticket_id, null)
    assert.equal(inbox.errors.length, forged.length, JSON.stringify(inbox.errors, null, 2))
    assert.equal(inbox.errors.filter(e => /unexpected author/.test(e.error)).length, 2)
    assert.equal((await run('b', ['inbox', 'count'])).count, 1)
    // The earlier message keeps its reconstructed state.
    assert.equal(find(inbox, messageId).public_state, 'done')
  })

  await t.test('13. a handling marker is private and independent of state', async () => {
    const target = (await run('a', ['send', b.npub], { input: 'Please review !91' })).message_id
    const wrapsForA = () => [...relay1.events.values()].filter(e => e.tags.some(t => t[0] === 'p' && t[1] === a.pubkey)).length
    const before = wrapsForA()
    const set = await run('b', ['handled', 'set', target, 'desk:monitoring'])
    assert.equal(set.changed, true)
    assert.equal(set.message.handled_by, 'desk:monitoring')
    assert.equal(set.message.private_state, null)
    // A retry with the same value publishes nothing: the self-addressed wraps stay exactly the same.
    const selfWraps = () => [relay1, relay2].map(r => [...r.events.values()]
      .filter(e => e.tags.some(t => t[0] === 'p' && t[1] === b.pubkey)).map(e => e.id).sort())
    const wrapsBefore = selfWraps()
    assert.equal((await run('b', ['handled', 'set', target, 'desk:monitoring'])).changed, false)
    assert.deepEqual(selfWraps(), wrapsBefore)
    // Never sent to the correspondent, and invisible on the sender's copy.
    assert.equal(wrapsForA(), before)
    assert.equal(find(await run('a', ['inbox', '--all']), target).handled_by, null)
    // State writes (an old client marking read, a ticket) leave the marker alone.
    await run('b', ['message', 'open', target])
    await run('b', ['state', 'private', target, 'todo', '--ticket', 'INFAPE-1'])
    const message = find(await run('b2', ['inbox']), target)
    assert.equal(message.handled_by, 'desk:monitoring')
    assert.equal(message.private_state, 'todo')
    assert.equal(message.ticket_id, 'INFAPE-1')
    // Only incoming messages, valid labels and one operation.
    await run('a', ['handled', 'set', target, 'desk:x'], { expected: 1 })
    await run('b', ['handled', 'set', target, 'x'.repeat(65)], { expected: 1 })
    await run('b', ['handled', 'set', target], { expected: 1 })
    await run('b', ['handled', 'clear', target, 'desk:x'], { expected: 1 })
  })

  await t.test('14. clear, delayed set and ties fold deterministically', async () => {
    const target = (await run('a', ['send', b.npub], { input: 'Third request' })).message_id
    await run('b', ['handled', 'set', target, 'desk:oncall'])
    const cleared = await run('b2', ['handled', 'clear', target])
    assert.equal(cleared.previous_handled_by, 'desk:oncall')
    assert.equal(find(await run('b', ['inbox']), target).handled_by, null)
    const skB = await secretKey('b')
    const marker = (op, createdAt, content = '') => nip59.wrapEvent({
      kind: 78, created_at: createdAt, content,
      tags: [['d', 'nostr-agent-message-handling-v1'], ['e', target], ['op', op]],
    }, skB, b.pubkey)
    // A set written before the clear but arriving after it stays overridden.
    injectWrap(marker('set', cleared.created_at - 1, JSON.stringify({ handled_by: 'desk:late' })))
    assert.equal(find(await run('b', ['inbox']), target).handled_by, null)
    // Two markers with the same timestamp: the lower event id wins, everywhere.
    const at = cleared.created_at + 100
    const x = marker('set', at, JSON.stringify({ handled_by: 'desk:x' }))
    const y = marker('set', at, JSON.stringify({ handled_by: 'desk:y' }))
    injectWrap(x)
    injectWrap(y)
    const ids = [x, y].map(w => ({ by: JSON.parse(nip59.unwrapEvent(w, skB).content).handled_by, id: nip59.unwrapEvent(w, skB).id }))
    const winner = ids.sort((p, q) => p.id.localeCompare(q.id))[0].by
    assert.equal(find(await run('b', ['inbox']), target).handled_by, winner)
    assert.equal(find(await run('b2', ['inbox']), target).handled_by, winner)
  })

  await t.test('15. forged and malformed handling markers are ignored and reported', async () => {
    const target = (await run('a', ['send', b.npub], { input: 'Fourth request' })).message_id
    const skA = await secretKey('a')
    const skB = await secretKey('b')
    const marker = (op, content = '') => ({
      kind: 78, created_at: Math.floor(Date.now() / 1000) + 60, content,
      tags: [['d', 'nostr-agent-message-handling-v1'], ['e', target], ['op', op]],
    })
    const forged = [
      // The correspondent must not set our marker.
      nip59.wrapEvent(marker('set', JSON.stringify({ handled_by: 'desk:spoof' })), skA, b.pubkey),
      nip59.wrapEvent(marker('take', ''), skB, b.pubkey),
      nip59.wrapEvent(marker('set', ''), skB, b.pubkey),
      nip59.wrapEvent(marker('clear', JSON.stringify({ handled_by: 'x' })), skB, b.pubkey),
    ]
    forged.forEach(injectWrap)
    const inbox = await run('b', ['inbox'])
    assert.equal(find(inbox, target).handled_by, null)
    const related = inbox.errors.filter(e => /handling/.test(e.error))
    assert.equal(related.length, forged.length, JSON.stringify(inbox.errors, null, 2))
    assert.ok(inbox.handling_events >= 4)
  })

  await t.test('16. handling writes refuse an incomplete inbox read', async () => {
    const target = (await run('a', ['send', b.npub], { input: 'Fifth request' })).message_id
    // The only set marker lives on relay 2, as if relay 1 never received it.
    const skB = await secretKey('b')
    const set = nip59.wrapEvent({
      kind: 78, created_at: Math.floor(Date.now() / 1000), content: JSON.stringify({ handled_by: 'desk:hidden' }),
      tags: [['d', 'nostr-agent-message-handling-v1'], ['e', target], ['op', 'set']],
    }, skB, b.pubkey)
    relay2.inject(set)
    assert.equal(find(await run('b', ['inbox']), target).handled_by, 'desk:hidden')
    // A second workstation whose relay 2 is unreachable can't see that marker.
    await fs.mkdir(path.join(root, 'b3'), { mode: 0o700 })
    await fs.copyFile(path.join(root, 'b', 'key'), path.join(root, 'b3', 'key'))
    await fs.chmod(path.join(root, 'b3', 'key'), 0o600)
    const config = JSON.parse(await fs.readFile(path.join(root, 'b', 'config.json'), 'utf8'))
    config.inbox_relays = [relay1.url, 'ws://127.0.0.1:1']
    await fs.writeFile(path.join(root, 'b3', 'config.json'), JSON.stringify(config), { mode: 0o600 })
    const seen = find(await run('b3', ['inbox']), target)
    assert.equal(seen.handled_by, null)
    const count = () => relay1.events.size + relay2.events.size
    const before = count()
    for (const args of [['handled', 'clear', target], ['handled', 'set', target, 'desk:other']]) {
      const refused = await run('b3', args, { expected: 1 })
      assert.match(refused.error, /complete inbox read; nothing was written .*127\.0\.0\.1:1/)
    }
    // A truncated read is refused the same way, even with every relay up.
    const truncated = await run('b', ['handled', 'clear', target, '--limit', '1'], { expected: 1 })
    assert.match(truncated.error, /truncated at 1 gift wraps; raise --limit/)
    assert.equal(count(), before)
    assert.equal(find(await run('b', ['inbox']), target).handled_by, 'desk:hidden')
    // With a complete read the clear goes through and every workstation agrees. (Full
    // pages: relay 2 now holds nearly 20 pages of 3.)
    relay2.maxLimit = 500
    assert.equal((await run('b', ['handled', 'clear', target])).previous_handled_by, 'desk:hidden')
    relay2.maxLimit = 3
    assert.equal(find(await run('b', ['inbox']), target).handled_by, null)
  })

  await t.test('17. a later page failing after a good first page also refuses', async () => {
    const target = (await run('a', ['send', b.npub], { input: 'Sixth request' })).message_id
    // By now relay 2 holds more than 20 pages of 3: a capped read is incomplete too, so the
    // healthy workstation reads it with full pages.
    relay2.maxLimit = 500
    await run('b', ['handled', 'set', target, 'desk:paged'])
    // Relay 2 serves 3 wraps per page; from page 2 on it never answers (a timeout).
    await fs.mkdir(path.join(root, 'b4'), { mode: 0o700 })
    await fs.copyFile(path.join(root, 'b', 'key'), path.join(root, 'b4', 'key'))
    await fs.chmod(path.join(root, 'b4', 'key'), 0o600)
    const config = JSON.parse(await fs.readFile(path.join(root, 'b', 'config.json'), 'utf8'))
    config.query_timeout_ms = 1500
    await fs.writeFile(path.join(root, 'b4', 'config.json'), JSON.stringify(config), { mode: 0o600 })
    relay2.maxLimit = 3
    relay2.stallLaterPages = true
    try {
      const inbox = await run('b4', ['inbox'])
      const status = inbox.relay_status.find(r => r.relay === relay2.url)
      assert.equal(status.ok, true)
      assert.equal(status.complete, false)
      assert.equal(status.truncated, false)
      const count = () => relay1.events.size + relay2.events.size
      const before = count()
      for (const args of [['handled', 'clear', target], ['handled', 'set', target, 'desk:paged'], ['handled', 'set', target, 'desk:other']]) {
        const refused = await run('b4', args, { expected: 1 })
        assert.match(refused.error, /complete inbox read; nothing was written .*page 2 failed/)
      }
      assert.equal(count(), before)
    } finally {
      relay2.stallLaterPages = false
      relay2.maxLimit = 500
    }
    assert.equal(find(await run('b', ['inbox']), target).handled_by, 'desk:paged')
    assert.equal((await run('b4', ['handled', 'clear', target])).changed, true)
    // With small pages again the page cap leaves the read incomplete: refused as well.
    relay2.maxLimit = 3
    const capped = await run('b', ['handled', 'set', target, 'desk:capped'], { expected: 1 })
    assert.match(capped.error, /stopped after 20 pages/)
  })

  await t.test('18. a page of repeats is not the end of the history', async () => {
    // A fresh identity C on its own relay with a page cap of 2, so every wrap's
    // created_at is chosen here (wrapEvent randomizes it).
    const relay3 = await startRelay({ WebSocketServer, verifyEvent: pure.verifyEvent, maxLimit: 2 })
    try {
      await run('c', ['bootstrap-relays', relay3.url])
      await run('c', ['init', '--inbox', relay3.url])
      const c = await run('c', ['whoami'])
      const skA = await secretKey('a')
      const skC = await secretKey('c')
      const wrapAt = (rumorTemplate, author, createdAt) => {
        const seal = nip59.createSeal(nip59.createRumor(rumorTemplate, author), author, c.pubkey)
        const ephemeral = pure.generateSecretKey()
        const content = nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(ephemeral, c.pubkey))
        return pure.finalizeEvent({ kind: 1059, created_at: createdAt, content, tags: [['p', c.pubkey]] }, ephemeral)
      }
      const base = Math.floor(Date.now() / 1000) - 3600
      const message = (text, at) => {
        const wrap = wrapAt({ kind: 14, created_at: at, content: text, tags: [['p', c.pubkey]] }, skA, at)
        relay3.inject(wrap)
        return nip59.unwrapEvent(wrap, skC).id
      }
      const marker = (target, at) => relay3.inject(wrapAt({
        kind: 78, created_at: at, content: JSON.stringify({ handled_by: 'desk:old' }),
        tags: [['d', 'nostr-agent-message-handling-v1'], ['e', target], ['op', 'set']],
      }, skC, at))
      const handledBy = async id => find(await run('c', ['inbox']), id).handled_by

      // Petr's fixture: wraps at seconds 3, 2 and 1, the marker at 1, a page cap of 2.
      const target = message('Seventh request', base + 3)
      message('Eighth request', base + 2)
      marker(target, base + 1)
      assert.equal(await handledBy(target), 'desk:old')
      const stored = relay3.events.size
      for (const args of [['handled', 'clear', target], ['handled', 'set', target, 'desk:new']]) {
        // --limit 3: page 1 is [3, 2]; the next page asks for the repeat at 2 plus one more,
        // so the marker at 1 is read; three wraps fill the limit, which refuses as truncated.
        const truncated = await run('c', [...args, '--limit', '3'], { expected: 1 })
        assert.match(truncated.error, /truncated at 3 gift wraps/)
        assert.equal(relay3.events.size, stored)
      }
      // With room to spare the read ends on an empty probe below second 1: complete.
      const status = (await run('c', ['inbox', '--limit', '5'])).relay_status[0]
      assert.equal(status.complete, true)
      assert.equal(status.events, 3)
      assert.equal(await handledBy(target), 'desk:old')
      const cleared = await run('c', ['handled', 'clear', target, '--limit', '5'])
      assert.equal(cleared.previous_handled_by, 'desk:old')
      assert.equal(cleared.changed, true)
      assert.equal(await handledBy(target), null)

      // Same-second ties: three wraps at one second fill pages of 2, so the third may be
      // out of reach. The probe below that second finds older wraps, proving the cut.
      const tied = message('Ninth request', base + 10)
      message('Tenth request', base + 10)
      message('Eleventh request', base + 10)
      const before = relay3.events.size
      for (const args of [['handled', 'clear', tied], ['handled', 'set', tied, 'desk:new']]) {
        const refused = await run('c', args, { expected: 1 })
        assert.match(refused.error, /sharing one second may exceed/)
      }
      assert.equal(relay3.events.size, before)
      // A larger cap reads the whole second, and the write goes through.
      relay3.maxLimit = 10
      assert.equal((await run('c', ['handled', 'set', tied, 'desk:new'])).changed, true)
      assert.equal(await handledBy(tied), 'desk:new')

      // Ties at the very end of the history (nothing older to probe), as many as the
      // largest page: the relay may have cut them, so the read is incomplete.
      relay3.maxLimit = 2
      relay3.events.clear()
      const lone = message('Twelfth request', base)
      message('Thirteenth request', base)
      const size = relay3.events.size
      const end = (await run('c', ['inbox'])).relay_status[0]
      assert.equal(end.complete, false)
      assert.equal(end.ties_beyond_cap, true)
      await run('c', ['handled', 'set', lone, 'desk:new'], { expected: 1 })
      assert.equal(relay3.events.size, size)
      // Petr's cap-1 fixture: a message and its set marker in the same second look exactly
      // like a lone wrap (the visible one repeats, the probe below is empty), so both
      // histories are indeterminate for writes; read-only inbox still answers.
      relay3.maxLimit = 1
      relay3.events.clear()
      const paired = message('Fourteenth request', base)
      marker(paired, base)
      const pairedSize = relay3.events.size
      for (const args of [['handled', 'clear', paired], ['handled', 'set', paired, 'desk:new']]) {
        const refused = await run('c', args, { expected: 1 })
        assert.match(refused.error, /sharing one second may exceed/)
      }
      assert.equal(relay3.events.size, pairedSize)
      relay3.events.clear()
      const single = message('Fifteenth request', base)
      const singleSize = relay3.events.size
      const lonely = await run('c', ['inbox'])
      assert.equal(lonely.relay_status[0].complete, false)
      assert.equal(find(lonely, single).content, 'Fifteenth request')
      await run('c', ['handled', 'set', single, 'desk:new'], { expected: 1 })
      assert.equal(relay3.events.size, singleSize)
      // Once a page shows the relay returns more than one wrap, the lone boundary wrap is
      // settled and the write goes through.
      relay3.maxLimit = 10
      message('Sixteenth request', base - 5)
      assert.equal((await run('c', ['handled', 'set', single, 'desk:new'])).changed, true)

      // A new, empty inbox relay is complete at once (no boundary, no repeats), so it doesn't
      // block writes while another relay holds the message and its whole history.
      const relay4 = await startRelay({ WebSocketServer, verifyEvent: pure.verifyEvent })
      try {
        await fs.mkdir(path.join(root, 'c2'), { mode: 0o700 })
        await fs.copyFile(path.join(root, 'c', 'key'), path.join(root, 'c2', 'key'))
        await fs.chmod(path.join(root, 'c2', 'key'), 0o600)
        const config = JSON.parse(await fs.readFile(path.join(root, 'c', 'config.json'), 'utf8'))
        config.inbox_relays = [relay3.url, relay4.url]
        await fs.writeFile(path.join(root, 'c2', 'config.json'), JSON.stringify(config), { mode: 0o600 })
        const empty = (await run('c2', ['inbox'])).relay_status.find(r => r.relay === relay4.url)
        assert.equal(empty.complete, true)
        assert.equal(empty.ties_beyond_cap, undefined)
        assert.equal((await run('c2', ['handled', 'clear', single])).previous_handled_by, 'desk:new')
        // The clear's self-copy now makes relay 4 a one-wrap history, indeterminate by the
        // rule above; empty it again to show set passes with an empty relay too.
        assert.equal(relay4.events.size, 1)
        await run('c2', ['handled', 'set', single, 'desk:again'], { expected: 1 })
        relay4.events.clear()
        assert.equal((await run('c2', ['handled', 'set', single, 'desk:again'])).changed, true)
        assert.equal(find(await run('c', ['inbox']), single).handled_by, 'desk:again')
      } finally {
        await relay4.close()
      }
    } finally {
      await relay3.close()
    }
  })

  await t.test('private state can be reopened and the ticket cleared', async () => {
    const result = await run('b', ['state', 'private', messageId, 'todo', '--clear-ticket'])
    assert.equal(result.previous_state, 'done')
    assert.equal(result.previous_ticket_id, 'DMDOX-330')
    const message = (await run('b2', ['message', 'show', messageId])).message
    assert.equal(message.private_state, 'todo')
    assert.equal(message.ticket_id, null)
    assert.equal(message.public_state, 'done')
  })
})
