// Run with Node after the web build. No npm dependencies.
import assert from 'node:assert/strict'
import { hkdfSync, webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

globalThis.crypto ??= webcrypto
const pkg = pathToFileURL(resolve(process.argv[2], 'edith_proto.js'))
const wasm = await import(pkg)
await wasm.default({ module_or_path: await readFile(new URL('edith_proto_bg.wasm', pkg)) })

const secret = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
assert.equal(wasm.derive_routing_id_hex(secret.toString('hex')),
    Buffer.from(hkdfSync('sha256', secret, '', 'edith-route-v1', 32)).toString('hex'))
assert.throws(() => wasm.derive_routing_id_hex('00'))
assert.deepEqual(JSON.parse(wasm.compute_fan_out_json(3000, 1000)),
    { fan_out: 4, attention_demand: 0.25 })

const digest = wasm.compute_op_digest_hex(JSON.stringify({
    harness: 'codex', tool_name: 'exec', argv: ['printf', '%s', 'café'], cwd: '/tmp',
    repo: 'repo', target_path: null, content_sha256: Array(32).fill(5),
    env_delta: [['Z', '0'], ['A', '1']],
}))
assert.equal(digest, 'd7d2dc49e331d4a4451f46a6c10e9570f47b28d2bc11a9e0df88af8b0d964442')

const gate = {
    boot_epoch: '9223372036854775808', gate_id: 'ab'.repeat(16),
    operation_digest: [...Buffer.from(digest, 'hex')], expires_at_ms: 1700000000000,
    repo: 'repo', kind: 'Exec', summary: 'printf %s café', taint: 'UNTRUSTED_FILE',
}
const envelope = {
    session_id: 's', session_epoch: '18446744073709551615', seq: 2, timestamp_ms: 100,
    body: { Event: { DecisionGate: gate } },
}
const encode = value => wasm.encode_envelope_hex(JSON.stringify(value), 'Epaper296x128')
const decode = hex => JSON.parse(wasm.decode_envelope_json(hex))
const frame = encode(envelope)
assert.deepEqual(decode(frame), envelope)
assert.throws(() => decode(frame + '00'))
assert.throws(() => wasm.decode_envelope_json(frame, 'unknown'))
assert.equal(decode('0100ffff01000000ff'), null)
assert.throws(() => encode({ ...envelope, body: { Event: { Output: { Text: 'x'.repeat(4096) } } } }))

const challenge = new wasm.WasmGateDecision(frame, new Uint8Array(32).fill(1),
    new Uint8Array(16).fill(2), '"Approve"', 'EcdsaP256')
const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' },
    false, ['sign', 'verify'])
const params = { name: 'ECDSA', hash: 'SHA-256' }
const bytes = challenge.signing_bytes()
const sig = await webcrypto.subtle.sign(params, keys.privateKey, bytes)
const decision = JSON.parse(challenge.finish(new Uint8Array(sig)))
assert(await webcrypto.subtle.verify(params, keys.publicKey,
    new Uint8Array(decision.signature.bytes), bytes))
const command = { ...envelope, body: { Control: { Decide: { command_id: Array(16).fill(3), decision } } } }
assert.deepEqual(decode(encode(command)), command)

const controller = new wasm.WasmNoiseInitiator()
const host = wasm.WasmNoiseInitiator.from_static_secret(secret)
assert.throws(() => controller.encrypt(secret))
const first = controller.start(host.static_public_key())
assert.equal(first.length, 96)
assert.notDeepEqual(controller.start(host.static_public_key()), first)
assert.throws(() => controller.finish(new Uint8Array(48)))
assert.throws(() => controller.encrypt(secret))
controller.free()
host.free()
console.log('Web package, 64-bit epochs, framing, WebCrypto approval and IK startup passed')
