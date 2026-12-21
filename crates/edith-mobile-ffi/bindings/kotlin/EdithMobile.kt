package com.edith.mobile

import com.sun.jna.IntegerType
import com.sun.jna.Library
import com.sun.jna.Memory
import com.sun.jna.Native
import com.sun.jna.Pointer
import com.sun.jna.Structure
import com.sun.jna.ptr.DoubleByReference
import com.sun.jna.ptr.PointerByReference
import java.io.Closeable
import java.nio.charset.CharacterCodingException

// Use net.java.dev.jna:jna:5.17.0@aar on Android. Package libedith_mobile_ffi.so
// for each supported ABI and preserve JNA method and field names when shrinking.
// JNA reflects on both classes, which need public JVM no-argument constructors.
internal class EdithSizeT(value: Long = 0) : IntegerType(Native.SIZE_T_SIZE, value, true) {
    override fun toByte() = toLong().toByte()
    override fun toShort() = toLong().toShort()
}

internal class EdithUInt16(value: Int = 0) : IntegerType(2, value.toLong(), true) {
    override fun toByte() = toLong().toByte()
    override fun toShort() = toLong().toShort()
}

internal class EdithUInt8(value: Int = 0) : IntegerType(1, value.toLong(), true) {
    override fun toByte() = toLong().toByte()
    override fun toShort() = toLong().toShort()
}

@Structure.FieldOrder("ptr", "len", "cap")
internal class EdithBytes : Structure(), Structure.ByValue {
    @JvmField var ptr: Pointer? = null
    @JvmField var len = EdithSizeT()
    @JvmField var cap = EdithSizeT()
}

// EdithBytes outputs use a pointer to the structure. Only free takes it by value.
// Marked internal (JVM public) so JNA Proxy works under JPMS / isolated Android classloaders.
internal interface EdithApi : Library {
    fun edith_abi_version(): Int
    fun edith_error_message(code: Int): Pointer
    fun edith_ble_payload_limit(attMtu: EdithUInt16): EdithSizeT
    fun edith_compute_fan_out(
        neglect: Double, interaction: Double, fanOut: DoubleByReference, demand: DoubleByReference
    ): Int
    fun edith_project_gate_for_epaper(json: ByteArray, len: EdithSizeT, out: Pointer): Int
    fun edith_compute_operation_digest(json: ByteArray, len: EdithSizeT, digest32: ByteArray): Int
    fun edith_gate_signing_bytes(
        context: ByteArray, contextLen: EdithSizeT, decision: ByteArray, decisionLen: EdithSizeT,
        out: Pointer
    ): Int
    fun edith_normalize_p256_low_s(sig64: ByteArray, out64: ByteArray): Int
    fun edith_noise_initiator_start(
        secret: Pointer, secretLen: EdithSizeT, host: ByteArray, hostLen: EdithSizeT,
        initiator: PointerByReference, msg1: Pointer
    ): Int
    fun edith_noise_initiator_finish(
        initiator: Pointer, msg2: ByteArray, len: EdithSizeT, transport: PointerByReference
    ): Int
    fun edith_noise_initiator_free(initiator: Pointer): Int
    fun edith_transport_encrypt(transport: Pointer, input: ByteArray, len: EdithSizeT, out: Pointer): Int
    fun edith_transport_decrypt(transport: Pointer, input: ByteArray, len: EdithSizeT, out: Pointer): Int
    fun edith_transport_free(transport: Pointer): Int
    fun edith_encode_envelope(json: ByteArray, len: EdithSizeT, profile: EdithUInt8, out: Pointer): Int
    fun edith_decode_envelope(frame: ByteArray, len: EdithSizeT, profile: EdithUInt8, out: Pointer): Int
    fun edith_bytes_free(bytes: EdithBytes): Int
}

class EdithError(val code: Int) : RuntimeException(EdithMobile.errorMessage(code))

/** All JSON uses edith-proto's UTF-8 serde representation. Use decimal strings for 64-bit IDs. */
object EdithMobile {
    const val EDITH_OK = 0
    const val EDITH_ERR_NULL = 1
    const val EDITH_ERR_INVALID_ARG = 2
    const val EDITH_ERR_PROTO = 3
    const val EDITH_ERR_PANIC = 4
    const val EDITH_ERR_BUFFER_TOO_SMALL = 5

    enum class DisplayProfile(val code: Byte) { RichMobile(0), Epaper296x128(1) }
    data class FanOut(val fanOut: Double, val attentionDemand: Double)

    private val api = Native.load("edith_mobile_ffi", EdithApi::class.java)

    fun abiVersion(): UInt = api.edith_abi_version().toUInt()
    fun errorMessage(code: Int): String = api.edith_error_message(code).getString(0, "UTF-8")
    fun blePayloadLimit(attMtu: UShort): Int = api.edith_ble_payload_limit(EdithUInt16(attMtu.toInt())).toInt()

    private fun checkStatus(code: Int) {
        if (code != EDITH_OK) throw EdithError(code)
    }

    // JNA may represent empty arrays with a NULL pointer. Preserve the original byte count.
    private fun ByteArray.input() = if (isEmpty()) ByteArray(1) else this
    private val ByteArray.len get() = EdithSizeT(size.toLong())
    private fun String.utf8() = try {
        encodeToByteArray(throwOnInvalidSequence = true)
    } catch (_: CharacterCodingException) {
        throw EdithError(EDITH_ERR_INVALID_ARG)
    }

    private fun bytes(call: (Pointer) -> Int): ByteArray {
        val out = EdithBytes()
        checkStatus(call(out.pointer))
        out.read()
        try {
            val length = out.len.toLong()
            check(length in 0..Int.MAX_VALUE.toLong() && length <= out.cap.toLong())
            return if (length == 0L) ByteArray(0)
            else checkNotNull(out.ptr).getByteArray(0, length.toInt())
        } finally {
            checkStatus(api.edith_bytes_free(out))
        }
    }

    fun computeFanOut(meanNeglectMs: Double, meanInteractionMs: Double): FanOut {
        val fanOut = DoubleByReference()
        val demand = DoubleByReference()
        checkStatus(api.edith_compute_fan_out(meanNeglectMs, meanInteractionMs, fanOut, demand))
        return FanOut(fanOut.value, demand.value)
    }

    fun projectGateForEpaper(gateJson: String): String {
        val gate = gateJson.utf8()
        return bytes { api.edith_project_gate_for_epaper(gate.input(), gate.len, it) }
            .decodeToString(throwOnInvalidSequence = true)
    }

    fun computeOperationDigest(operationJson: String): ByteArray {
        val op = operationJson.utf8()
        val digest = ByteArray(32)
        checkStatus(api.edith_compute_operation_digest(op.input(), op.len, digest))
        return digest
    }

    fun gateSigningBytes(contextJson: String, decisionJson: String): ByteArray {
        val context = contextJson.utf8()
        val decision = decisionJson.utf8()
        return bytes {
            api.edith_gate_signing_bytes(context.input(), context.len, decision.input(), decision.len, it)
        }
    }

    fun normalizeP256LowS(signature: ByteArray): ByteArray {
        if (signature.size != 64) throw EdithError(EDITH_ERR_INVALID_ARG)
        val result = ByteArray(64)
        checkStatus(api.edith_normalize_p256_low_s(signature, result))
        return result
    }

    fun encodeEnvelope(envelopeJson: String, profile: DisplayProfile): ByteArray {
        val json = envelopeJson.utf8()
        return bytes { api.edith_encode_envelope(json.input(), json.len, EdithUInt8(profile.code.toInt()), it) }
    }

    /** Decode authenticated plaintext. Returns the JSON literal "null" for unknown messages. */
    fun decodeEnvelope(frame: ByteArray, profile: DisplayProfile): String =
        bytes { api.edith_decode_envelope(frame.input(), frame.len, EdithUInt8(profile.code.toInt()), it) }
            .decodeToString(throwOnInvalidSequence = true)

    /**
     * Start a fresh IK handshake with a paired X25519 secret and pinned host public key.
     * Clear the caller's secret after use. Scope both initiator and transport with use {}.
     */
    fun startNoiseInitiator(secret: ByteArray, hostPublicKey: ByteArray): NoiseInitiator {
        if (secret.size != 32 || hostPublicKey.size != 32) throw EdithError(EDITH_ERR_INVALID_ARG)
        val handle = PointerByReference()
        try {
            val message1 = Memory(32).use { key ->
                try {
                    key.write(0, secret, 0, secret.size)
                    bytes {
                        api.edith_noise_initiator_start(
                            key, secret.len, hostPublicKey, hostPublicKey.len, handle, it
                        )
                    }
                } finally {
                    key.clear()
                }
            }
            return NativeInitiator(checkNotNull(handle.value), message1)
        } catch (failure: Throwable) {
            handle.value?.let { api.edith_noise_initiator_free(it) }
            throw failure
        }
    }

    sealed interface NoiseInitiator : Closeable {
        val message1: ByteArray
        /** Consumes this initiator even when authentication fails. */
        fun finish(message2: ByteArray): Transport
    }

    /** Send a first encrypted frame to confirm this connection with the host. */
    sealed interface Transport : Closeable {
        fun encrypt(plaintext: ByteArray): ByteArray
        fun decrypt(frame: ByteArray): ByteArray
    }

    private class NativeInitiator(
        private var handle: Pointer?, override val message1: ByteArray
    ) : NoiseInitiator {
        @Synchronized
        override fun finish(message2: ByteArray): Transport {
            val current = checkNotNull(handle) { "Initiator closed" }
            val transport = PointerByReference()
            try {
                use {
                    checkStatus(api.edith_noise_initiator_finish(
                        current, message2.input(), message2.len, transport
                    ))
                }
                return NativeTransport(checkNotNull(transport.value))
            } catch (failure: Throwable) {
                transport.value?.let { api.edith_transport_free(it) }
                throw failure
            }
        }

        @Synchronized
        override fun close() {
            val current = handle ?: return
            handle = null
            checkStatus(api.edith_noise_initiator_free(current))
        }
    }

    private class NativeTransport(private var handle: Pointer?) : Transport {
        @Synchronized
        override fun encrypt(plaintext: ByteArray): ByteArray {
            val current = checkNotNull(handle) { "Transport closed" }
            return bytes { api.edith_transport_encrypt(current, plaintext.input(), plaintext.len, it) }
        }

        @Synchronized
        override fun decrypt(frame: ByteArray): ByteArray {
            val current = checkNotNull(handle) { "Transport closed" }
            return bytes { api.edith_transport_decrypt(current, frame.input(), frame.len, it) }
        }

        @Synchronized
        override fun close() {
            val current = handle ?: return
            handle = null
            checkStatus(api.edith_transport_free(current))
        }
    }
}
