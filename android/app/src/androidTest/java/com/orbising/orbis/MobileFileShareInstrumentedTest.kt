package com.orbising.orbis

import android.content.Context
import android.content.Intent
import androidx.core.content.IntentCompat
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.File
import java.util.UUID
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MobileFileShareInstrumentedTest {
    @Test fun cachedOriginalHasAReadableContentUriAndReadOnlyChooserGrant() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val directory = shareFileDirectory(context, UUID.randomUUID().toString())
        try {
            val file = File(File(directory, "payload"), "报告.pdf")
            check(file.parentFile?.mkdirs() == true)
            val original = byteArrayOf(1, 0, 4, 5)
            file.writeBytes(original)
            val shared = stagedShareFile(context, file, directory, "application/octet-stream")
            assertEquals("content", shared.uri.scheme)
            assertEquals("${context.packageName}.downloaded-files", shared.uri.authority)
            assertEquals("报告.pdf", shared.displayName)
            assertArrayEquals(original, context.contentResolver.openInputStream(shared.uri)?.use { it.readBytes() })

            val chooser = shareChooserIntent(context, shared)
            assertEquals(Intent.ACTION_CHOOSER, chooser.action)
            val target = checkNotNull(IntentCompat.getParcelableExtra(chooser, Intent.EXTRA_INTENT, Intent::class.java))
            assertEquals(Intent.ACTION_SEND, target.action)
            assertEquals("application/pdf", target.type)
            assertEquals(shared.uri, target.clipData?.getItemAt(0)?.uri)
            assertEquals(shared.uri, chooser.clipData?.getItemAt(0)?.uri)
            assertTrue(chooser.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
            assertFalse(chooser.flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION != 0)
        } finally {
            directory.deleteRecursively()
        }
    }
}
