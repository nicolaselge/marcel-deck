package io.github.nicolaselge.marceldeck.devicekey

import android.app.Activity
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Locale

@InvokeArg
class LabelArgs {
    lateinit var label: String
}

@InvokeArg
class SignArgs {
    lateinit var label: String
    lateinit var message: String
    var computer: String = ""
}

/**
 * The key of this phone in the Android Keystore. The private key never leaves it.
 *
 * A key asks for the fingerprint, the face or the screen lock before each signature. A phone
 * without a screen lock cannot hold such a key, and gets none: the app asks to set a screen lock
 * first (a key without the prompt would let anyone who holds the phone open the computer).
 */
@TauriPlugin
class DeviceKeyPlugin(private val activity: Activity) : Plugin(activity) {
    private val store: KeyStore by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }

    private fun spec(label: String, unlock: Boolean, strongBox: Boolean): KeyGenParameterSpec {
        val b = KeyGenParameterSpec.Builder(label, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
        if (unlock) {
            b.setUserAuthenticationRequired(true)
            // Each signature asks again. From Android 11, the screen lock is accepted too.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                b.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
            }
        }
        if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) b.setIsStrongBoxBacked(true)
        return b.build()
    }

    @Command
    fun create(invoke: Invoke) {
        val label = invoke.parseArgs(LabelArgs::class.java).label
        // Always with the unlock prompt. The secure chip (StrongBox) first, then the plain keystore.
        val tries = listOf(true to true, true to false)
        for ((unlock, strongBox) in tries) {
            try {
                val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
                gen.initialize(spec(label, unlock, strongBox))
                val pair = gen.generateKeyPair()
                val res = JSObject()
                res.put("publicKey", Base64.encodeToString(pair.public.encoded, Base64.NO_WRAP))
                invoke.resolve(res)
                return
            } catch (e: Exception) {
                runCatching { store.deleteEntry(label) }
            }
        }
        // Most often: the phone has no screen lock (the keystore refuses a key that needs the owner to unlock it).
        invoke.reject("no-key")
    }

    private fun needsUnlock(key: PrivateKey): Boolean = runCatching {
        val info = KeyFactory.getInstance(key.algorithm, "AndroidKeyStore").getKeySpec(key, KeyInfo::class.java)
        info.isUserAuthenticationRequired
    }.getOrDefault(true)

    @Command
    fun sign(invoke: Invoke) {
        val args = invoke.parseArgs(SignArgs::class.java)
        val key = runCatching { store.getKey(args.label, null) as PrivateKey? }.getOrNull()
        if (key == null) { invoke.reject("refused"); return }
        val message = Base64.decode(args.message, Base64.DEFAULT)
        val signature = Signature.getInstance("SHA256withECDSA")
        try {
            signature.initSign(key)
        } catch (e: Exception) {
            invoke.reject("refused"); return
        }
        if (!needsUnlock(key)) {
            resolve(invoke, signature, message); return
        }
        activity.runOnUiThread {
            val strongOnly = Build.VERSION.SDK_INT < Build.VERSION_CODES.R
            val info = BiometricPrompt.PromptInfo.Builder()
                .setTitle("Marcel Deck")
                .setSubtitle(text("connect").replace("{name}", args.computer))
                .apply {
                    if (strongOnly) setAllowedAuthenticators(BIOMETRIC_STRONG).setNegativeButtonText(text("cancel"))
                    else setAllowedAuthenticators(BIOMETRIC_STRONG or DEVICE_CREDENTIAL)
                }
                .build()
            val prompt = BiometricPrompt(
                activity as FragmentActivity,
                ContextCompat.getMainExecutor(activity),
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        val unlocked = result.cryptoObject?.signature
                        if (unlocked == null) invoke.reject("locked") else resolve(invoke, unlocked, message)
                    }

                    override fun onAuthenticationError(code: Int, msg: CharSequence) {
                        invoke.reject("locked")
                    }
                },
            )
            prompt.authenticate(info, BiometricPrompt.CryptoObject(signature))
        }
    }

    private fun resolve(invoke: Invoke, signature: Signature, message: ByteArray) {
        try {
            signature.update(message)
            val res = JSObject()
            res.put("signature", Base64.encodeToString(signature.sign(), Base64.NO_WRAP))
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject("locked")
        }
    }

    @Command
    fun forget(invoke: Invoke) {
        val label = invoke.parseArgs(LabelArgs::class.java).label
        runCatching { store.deleteEntry(label) }
        invoke.resolve()
    }

    /** The two texts of the unlock prompt, in the languages of the app (see STRINGS in mobile/ui/shell.js). */
    private fun text(key: String): String {
        val lang = Locale.getDefault().language
        val connect = mapOf(
            "en" to "Connect to {name}", "fr" to "Connexion à {name}", "de" to "Mit {name} verbinden",
            "es" to "Conectar con {name}", "it" to "Connessione a {name}", "nl" to "Verbinden met {name}",
            "pt" to "Conectar a {name}", "ja" to "{name} に接続", "ko" to "{name}에 연결", "zh" to "连接到 {name}",
        )
        val cancel = mapOf(
            "en" to "Cancel", "fr" to "Annuler", "de" to "Abbrechen", "es" to "Cancelar", "it" to "Annulla",
            "nl" to "Annuleren", "pt" to "Cancelar", "ja" to "キャンセル", "ko" to "취소", "zh" to "取消",
        )
        val table = if (key == "cancel") cancel else connect
        return table[lang] ?: table.getValue("en")
    }
}
