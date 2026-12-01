package com.pancaprima.cnctracker

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothSocket
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.print.PrintAttributes
import android.print.PrintManager
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebChromeClient
import com.google.zxing.integration.android.IntentIntegrator
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

class MainActivity : BridgeActivity() {

    companion object {
        private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805f9b34fb")
    }

    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingCameraUri: Uri? = null
    private var pendingChooserWantsImage: Boolean = false
    private var pendingChooserAcceptTypes: List<String> = emptyList()
    private var pendingPermissionAction: ((Boolean) -> Unit)? = null
    private var pendingBtPermissionCallbackJs: String? = null

    // Simpan referensi kuat ke WebView cetak agar tidak di-GC sebelum PrintManager selesai
    private var activePrintWebView: WebView? = null

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val action = pendingPermissionAction
        pendingPermissionAction = null
        action?.invoke(granted)
    }

    private val bluetoothPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        val allOk = grants.values.all { it }
        val cb = pendingBtPermissionCallbackJs
        pendingBtPermissionCallbackJs = null
        if (!cb.isNullOrBlank()) {
            bridge?.webView?.post {
                bridge?.webView?.evaluateJavascript(
                    "if(typeof window[$cb]==='function'){window[$cb]($allOk);}",
                    null
                )
            }
        }
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = pendingFileCallback
        pendingFileCallback = null
        if (callback == null) return@registerForActivityResult

        var uris: Array<Uri>? = null
        if (result.resultCode == Activity.RESULT_OK) {
            val data = result.data
            val clipData = data?.clipData
            if (clipData != null && clipData.itemCount > 0) {
                uris = Array(clipData.itemCount) { i -> clipData.getItemAt(i).uri }
            } else if (data?.data != null) {
                uris = arrayOf(data.data!!)
            } else if (pendingCameraUri != null) {
                uris = arrayOf(pendingCameraUri!!)
            }
        }
        pendingCameraUri = null
        callback.onReceiveValue(uris)
    }

    private val qrScanLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val scan = IntentIntegrator.parseActivityResult(
            IntentIntegrator.REQUEST_CODE,
            result.resultCode,
            result.data
        )
        val contents = scan?.contents ?: return@registerForActivityResult
        val quoted = JSONObject.quote(contents)
        bridge?.webView?.post {
            bridge?.webView?.evaluateJavascript(
                "if(window.onNativeQrScanned){window.onNativeQrScanned($quoted);}else if(window.onNativeBarcodeResult){window.onNativeBarcodeResult($quoted);}",
                null
            )
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Android 15 (targetSdk 35) Edge-to-Edge Safe Area Insets + Light Frosted System Bars
        WindowCompat.setDecorFitsSystemWindows(window, true)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }
        val contentRoot = findViewById<android.view.View>(android.R.id.content)
        if (contentRoot != null) {
            ViewCompat.setOnApplyWindowInsetsListener(contentRoot) { v, windowInsets ->
                val bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
                )
                v.updatePadding(
                    left = bars.left,
                    top = bars.top,
                    right = bars.right,
                    bottom = bars.bottom
                )
                windowInsets
            }
        }

        val capBridge = bridge ?: return
        val webView = capBridge.webView ?: return

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowContentAccess = true
            cacheMode = WebSettings.LOAD_DEFAULT
        }
        webView.addJavascriptInterface(AndroidBridge(), "Android")

        // Navigasi tombol Back hardware / gesture Android:
        // Tutup modal aktif atau kembali ke halaman Home sebelum keluar aplikasi
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val wv = bridge?.webView
                if (wv == null) {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                    return
                }
                wv.evaluateJavascript(
                    "(function(){ return typeof window.handleHardwareBack === 'function' ? String(window.handleHardwareBack()) : 'false'; })()"
                ) { result ->
                    val handled = result != null && result.contains("true")
                    if (!handled) {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })

        // File chooser lengkap (Kamera dengan runtime CAMERA permission + Galeri + File JSON backup)
        webView.webChromeClient = object : BridgeWebChromeClient(capBridge) {
            override fun onShowFileChooser(
                view: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                pendingFileCallback?.onReceiveValue(null)
                pendingFileCallback = filePathCallback
                pendingCameraUri = null

                val acceptTypes = fileChooserParams?.acceptTypes?.filter { it.isNotBlank() } ?: emptyList()
                val wantsImage = acceptTypes.isEmpty() || acceptTypes.any { it.startsWith("image/") || it.contains("image") }
                pendingChooserWantsImage = wantsImage
                pendingChooserAcceptTypes = acceptTypes

                if (wantsImage && !hasCameraPermission()) {
                    pendingPermissionAction = { granted ->
                        launchCombinedFileChooser(wantsImage = true, includeCamera = granted, acceptTypes = pendingChooserAcceptTypes)
                    }
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                    return true
                }

                return launchCombinedFileChooser(
                    wantsImage = wantsImage,
                    includeCamera = wantsImage && hasCameraPermission(),
                    acceptTypes = acceptTypes
                )
            }
        }
    }

    override fun onDestroy() {
        cleanupPrintWebView()
        super.onDestroy()
    }

    private fun hasCameraPermission(): Boolean {
        return ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun launchCombinedFileChooser(
        wantsImage: Boolean,
        includeCamera: Boolean,
        acceptTypes: List<String>
    ): Boolean {
        val contentIntent = Intent(Intent.ACTION_GET_CONTENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = if (acceptTypes.size == 1 && acceptTypes[0].contains("/")) acceptTypes[0] else "*/*"
            if (wantsImage && (acceptTypes.isEmpty() || acceptTypes.all { it.startsWith("image/") })) {
                type = "image/*"
            }
        }

        val extraIntents = mutableListOf<Intent>()
        if (includeCamera) {
            try {
                val photoFile = File.createTempFile("sketch_capture_", ".jpg", cacheDir)
                val photoUri = FileProvider.getUriForFile(
                    this,
                    "${applicationContext.packageName}.fileprovider",
                    photoFile
                )
                pendingCameraUri = photoUri
                val captureIntent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                    putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                }
                extraIntents.add(captureIntent)
            } catch (_: Exception) {
                pendingCameraUri = null
            }
        }

        val chooser = Intent.createChooser(contentIntent, if (wantsImage) "Pilih Foto / Kamera" else "Pilih File")
        if (extraIntents.isNotEmpty()) {
            chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, extraIntents.toTypedArray())
        }

        return try {
            fileChooserLauncher.launch(chooser)
            true
        } catch (_: Exception) {
            pendingFileCallback?.onReceiveValue(null)
            pendingFileCallback = null
            pendingCameraUri = null
            false
        }
    }

    private fun launchQrScannerWithPermission() {
        val startScan = {
            val intent = IntentIntegrator(this@MainActivity)
                .setPrompt("Scan QR Storage / Template")
                .setBeepEnabled(true)
                .setOrientationLocked(false)
                .createScanIntent()
            qrScanLauncher.launch(intent)
        }
        if (hasCameraPermission()) {
            startScan()
        } else {
            pendingPermissionAction = { granted ->
                if (granted) {
                    startScan()
                } else {
                    Toast.makeText(this@MainActivity, "Izin kamera diperlukan untuk scan QR.", Toast.LENGTH_LONG).show()
                }
            }
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    private fun cleanupPrintWebView() {
        activePrintWebView?.let { old ->
            try {
                old.stopLoading()
                old.webViewClient = WebViewClient()
                old.destroy()
            } catch (_: Exception) {
            }
        }
        activePrintWebView = null
    }

    private fun buildPrintAttributes(paperType: String): PrintAttributes {
        val builder = PrintAttributes.Builder()
            .setColorMode(PrintAttributes.COLOR_MODE_COLOR)
            .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
        when (paperType.trim().uppercase()) {
            "58" -> builder.setMediaSize(
                PrintAttributes.MediaSize("THERMAL_58MM", "Thermal 58mm", 2283, 11811)
            )
            "80" -> builder.setMediaSize(
                PrintAttributes.MediaSize("THERMAL_80MM", "Thermal 80mm", 3150, 11811)
            )
            else -> builder.setMediaSize(PrintAttributes.MediaSize.ISO_A4)
        }
        return builder.build()
    }

    private fun sketchDir(): File {
        val dir = File(filesDir, "sketches")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun safeId(raw: String): String {
        return raw.replace(Regex("[^A-Za-z0-9._-]"), "_")
    }

    inner class AndroidBridge {

        @JavascriptInterface
        fun scanQr() {
            runOnUiThread {
                launchQrScannerWithPermission()
            }
        }

        @JavascriptInterface
        fun scanBarcode(callbackName: String?) {
            scanQr()
        }

        /**
         * Cetak dokumen HTML bersih menggunakan WebView khusus cetak + PrintAttributes.
         * Mengatasi bug WebView Android di mana window.print() tidak berjalan dan elemen <canvas> QR tercetak kosong.
         */
        @JavascriptInterface
        fun printHtml(htmlContent: String, jobName: String?, paperType: String?) {
            runOnUiThread {
                try {
                    cleanupPrintWebView()
                    val safeJob = (jobName ?: "CNC Template Tracker").trim().ifEmpty { "CNC Template Tracker" }
                    val safePaper = (paperType ?: "A4").trim()
                    val printWebView = WebView(this@MainActivity)
                    printWebView.settings.apply {
                        javaScriptEnabled = false
                        allowFileAccess = false
                        allowContentAccess = false
                    }
                    printWebView.webViewClient = object : WebViewClient() {
                        override fun onPageFinished(view: WebView, url: String?) {
                            try {
                                val pm = getSystemService(PRINT_SERVICE) as PrintManager
                                val adapter = view.createPrintDocumentAdapter(safeJob)
                                val attrs = buildPrintAttributes(safePaper)
                                pm.print(safeJob, adapter, attrs)
                            } catch (e: Exception) {
                                Toast.makeText(this@MainActivity, "Gagal membuka dialog print: ${e.message}", Toast.LENGTH_LONG).show()
                            }
                        }
                    }
                    activePrintWebView = printWebView
                    printWebView.loadDataWithBaseURL("https://localhost/", htmlContent, "text/html", "UTF-8", null)
                } catch (e: Exception) {
                    Toast.makeText(this@MainActivity, "Print gagal: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }

        @JavascriptInterface
        fun printCurrentPage() {
            runOnUiThread {
                try {
                    val webView = bridge?.webView ?: return@runOnUiThread
                    val pm = getSystemService(PRINT_SERVICE) as PrintManager
                    pm.print(
                        "CNC Template Tracker",
                        webView.createPrintDocumentAdapter("CNC Template Tracker"),
                        buildPrintAttributes("A4")
                    )
                } catch (e: Exception) {
                    Toast.makeText(this@MainActivity, "Print gagal: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }

        @JavascriptInterface
        fun printQRToPdf() {
            printCurrentPage()
        }

        @JavascriptInterface
        fun shareQRText(text: String) {
            runOnUiThread {
                try {
                    val shareIntent = Intent(Intent.ACTION_SEND).apply {
                        type = "text/plain"
                        putExtra(Intent.EXTRA_SUBJECT, "CNC Template Tracker - QR Storage")
                        putExtra(Intent.EXTRA_TEXT, text)
                    }
                    startActivity(Intent.createChooser(shareIntent, "Bagikan QR Storage"))
                } catch (_: Exception) {
                    Toast.makeText(this@MainActivity, "Gagal membuka menu berbagi", Toast.LENGTH_SHORT).show()
                }
            }
        }

        @JavascriptInterface
        fun saveBase64File(name: String, data: String, mime: String) {
            try {
                val bytes = Base64.decode(data, Base64.DEFAULT)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val cv = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, name)
                        put(MediaStore.Downloads.MIME_TYPE, mime)
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv)!!
                    contentResolver.openOutputStream(uri)!!.use { it.write(bytes) }
                    cv.clear()
                    cv.put(MediaStore.Downloads.IS_PENDING, 0)
                    contentResolver.update(uri, cv, null, null)
                } else {
                    val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                    dir.mkdirs()
                    FileOutputStream(File(dir, name)).use { it.write(bytes) }
                }
                runOnUiThread { Toast.makeText(this@MainActivity, "Tersimpan di Downloads: $name", Toast.LENGTH_LONG).show() }
            } catch (_: Exception) {
                runOnUiThread { Toast.makeText(this@MainActivity, "Gagal menyimpan file", Toast.LENGTH_LONG).show() }
            }
        }

        @JavascriptInterface
        fun saveSketchFile(templateId: String, idx: Int, dataUrl: String): Boolean {
            return try {
                val match = Regex("^data:(image/[A-Za-z0-9.+-]+);base64,(.+)$", RegexOption.DOT_MATCHES_ALL)
                    .find(dataUrl.trim()) ?: return false
                val mime = match.groupValues[1]
                val b64 = match.groupValues[2]
                val bytes = Base64.decode(b64, Base64.DEFAULT)
                if (bytes.size > 1024 * 1024) return false

                val safe = safeId(templateId)
                val imgFile = File(sketchDir(), "sketch_${safe}_${idx}.bin")
                val metaFile = File(sketchDir(), "sketch_${safe}_${idx}.mime")
                imgFile.writeBytes(bytes)
                metaFile.writeText(mime)
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun readSketchFile(templateId: String, idx: Int): String {
            return try {
                val safe = safeId(templateId)
                val imgFile = File(sketchDir(), "sketch_${safe}_${idx}.bin")
                if (!imgFile.exists()) return ""
                val metaFile = File(sketchDir(), "sketch_${safe}_${idx}.mime")
                val mime = if (metaFile.exists()) metaFile.readText().trim().ifEmpty { "image/jpeg" } else "image/jpeg"
                val b64 = Base64.encodeToString(imgFile.readBytes(), Base64.NO_WRAP)
                "data:$mime;base64,$b64"
            } catch (_: Exception) {
                ""
            }
        }

        @JavascriptInterface
        fun deleteSketchFiles(templateId: String): Boolean {
            return try {
                val prefix = "sketch_${safeId(templateId)}_"
                sketchDir().listFiles()?.forEach { f ->
                    if (f.name.startsWith(prefix)) f.delete()
                }
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun getNetworkInfoJson(): String {
            return try {
                val cm = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
                val activeNet = cm.activeNetwork
                val caps = if (activeNet != null) cm.getNetworkCapabilities(activeNet) else null
                val online = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
                val metered = cm.isActiveNetworkMetered
                val dataSaver = cm.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED
                val transport = when {
                    caps == null -> "none"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                    else -> "other"
                }
                JSONObject().apply {
                    put("online", online)
                    put("metered", metered)
                    put("dataSaver", dataSaver)
                    put("transport", transport)
                }.toString()
            } catch (_: Exception) {
                """{"online":true,"metered":false,"dataSaver":false,"transport":"unknown"}"""
            }
        }

        private fun hasBtConnectPerm(): Boolean {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.BLUETOOTH_CONNECT
                ) == PackageManager.PERMISSION_GRANTED
            } else {
                true
            }
        }

        @JavascriptInterface
        fun requestBluetoothPermission(callbackName: String?) {
            val quotedCb = JSONObject.quote((callbackName ?: "").trim())
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || hasBtConnectPerm()) {
                bridge?.webView?.post {
                    bridge?.webView?.evaluateJavascript(
                        "if(typeof window[$quotedCb]==='function'){window[$quotedCb](true);}",
                        null
                    )
                }
                return
            }
            runOnUiThread {
                pendingBtPermissionCallbackJs = quotedCb
                bluetoothPermissionLauncher.launch(
                    arrayOf(
                        Manifest.permission.BLUETOOTH_CONNECT,
                        Manifest.permission.BLUETOOTH_SCAN
                    )
                )
            }
        }

        @SuppressLint("MissingPermission")
        @JavascriptInterface
        fun listBluetoothPrintersJson(): String {
            return try {
                if (!hasBtConnectPerm()) {
                    return JSONObject().apply {
                        put("ok", false)
                        put("needPermission", true)
                        put("devices", JSONArray())
                    }.toString()
                }
                val bm = getSystemService(BLUETOOTH_SERVICE) as? BluetoothManager
                val adapter = bm?.adapter
                if (adapter == null) {
                    return """{"ok":false,"error":"Perangkat ini tidak memiliki modul Bluetooth.","devices":[]}"""
                }
                if (!adapter.isEnabled) {
                    return """{"ok":false,"disabled":true,"error":"Bluetooth HP belum aktif. Nyalakan Bluetooth terlebih dahulu.","devices":[]}"""
                }
                val arr = JSONArray()
                val bonded = adapter.bondedDevices?.toList() ?: emptyList()
                val sorted = bonded.sortedByDescending { dev ->
                    val major = dev.bluetoothClass?.majorDeviceClass ?: 0
                    val nm = (dev.name ?: "").uppercase()
                    val looksPrinter = major == BluetoothClass.Device.Major.IMAGING ||
                        nm.contains("PRINT") || nm.contains("RPP") || nm.contains("MTP") ||
                        nm.contains("MPT") || nm.contains("POS") || nm.contains("THERMAL") ||
                        nm.contains("BT-") || nm.contains("EPPOS") || nm.contains("VSC") || nm.contains("XPRINTER")
                    if (looksPrinter) 1 else 0
                }
                for (dev in sorted) {
                    val major = dev.bluetoothClass?.majorDeviceClass ?: 0
                    val nm = (dev.name ?: "Bluetooth Device").trim()
                    val looksPrinter = major == BluetoothClass.Device.Major.IMAGING ||
                        nm.uppercase().let {
                            it.contains("PRINT") || it.contains("RPP") || it.contains("MTP") ||
                                it.contains("MPT") || it.contains("POS") || it.contains("THERMAL") ||
                                it.contains("EPPOS") || it.contains("VSC") || it.contains("XPRINTER")
                        }
                    arr.put(JSONObject().apply {
                        put("name", nm)
                        put("address", dev.address ?: "")
                        put("isPrinter", looksPrinter)
                    })
                }
                JSONObject().apply {
                    put("ok", true)
                    put("devices", arr)
                }.toString()
            } catch (e: Exception) {
                JSONObject().apply {
                    put("ok", false)
                    put("error", e.message ?: "Gagal membaca perangkat Bluetooth")
                    put("devices", JSONArray())
                }.toString()
            }
        }

        @JavascriptInterface
        fun openBluetoothSettings() {
            runOnUiThread {
                try {
                    startActivity(Intent(Settings.ACTION_BLUETOOTH_SETTINGS))
                } catch (_: Exception) {
                    Toast.makeText(this@MainActivity, "Tidak dapat membuka pengaturan Bluetooth", Toast.LENGTH_SHORT).show()
                }
            }
        }

        @SuppressLint("MissingPermission")
        @JavascriptInterface
        fun printBluetoothEscPosBase64(macAddress: String, base64EscPos: String, callbackName: String?) {
            val quotedCb = JSONObject.quote((callbackName ?: "").trim())
            fun notifyJs(ok: Boolean, msg: String) {
                val payload = JSONObject().apply {
                    put("ok", ok)
                    put("message", msg)
                }.toString()
                bridge?.webView?.post {
                    bridge?.webView?.evaluateJavascript(
                        "if(typeof window[$quotedCb]==='function'){window[$quotedCb]($payload);}",
                        null
                    )
                }
            }

            if (!hasBtConnectPerm()) {
                notifyJs(false, "Izin Bluetooth belum diberikan.")
                return
            }
            val addr = macAddress.trim()
            if (addr.isEmpty()) {
                notifyJs(false, "Pilih printer Bluetooth terlebih dahulu.")
                return
            }

            Thread {
                var socket: BluetoothSocket? = null
                try {
                    val bytes = Base64.decode(base64EscPos, Base64.DEFAULT)
                    val bm = getSystemService(BLUETOOTH_SERVICE) as? BluetoothManager
                    val adapter = bm?.adapter ?: throw Exception("Bluetooth tidak tersedia")
                    if (adapter.isDiscovering) adapter.cancelDiscovery()
                    val device = adapter.getRemoteDevice(addr)

                    socket = try {
                        device.createRfcommSocketToServiceRecord(SPP_UUID).also { it.connect() }
                    } catch (_: Exception) {
                        device.createInsecureRfcommSocketToServiceRecord(SPP_UUID).also { it.connect() }
                    }

                    val out = socket.outputStream
                    var offset = 0
                    val chunk = 1024
                    while (offset < bytes.size) {
                        val len = minOf(chunk, bytes.size - offset)
                        out.write(bytes, offset, len)
                        out.flush()
                        offset += len
                        if (offset < bytes.size) Thread.sleep(18)
                    }
                    Thread.sleep(380)
                    notifyJs(true, "Berhasil mencetak ke printer Bluetooth (${device.name ?: addr})")
                } catch (e: Exception) {
                    notifyJs(false, "Gagal cetak Bluetooth: ${e.message ?: "Pastikan printer menyala & sudah di-pair"}")
                } finally {
                    try {
                        socket?.close()
                    } catch (_: Exception) {
                    }
                }
            }.start()
        }
    }
}
