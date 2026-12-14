package com.orbising.orbis

import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.task.list.items.TaskListItemMarker
import org.commonmark.node.BlockQuote
import org.commonmark.node.BulletList
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.Heading
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.ListItem
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.ThematicBreak
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertSame

class MarkdownTest {
    // MSG-RENDER-01: the original paragraph stays selectable; copy contains no Host action token.
    @Test fun `normalized file links render and copy their label inside the paragraph`() {
        val id = "orbis-message-file:" + "a".repeat(64)
        val source = "See **[Draft\\[1\\].md:10–12](<$id>)** now."
        val rendered = inlineMarkdown(source)
        assertEquals("See Draft[1].md:10–12 now.", rendered.text)
        assertEquals(listOf(id), rendered.getStringAnnotations(MARKDOWN_FILE_LINK_ANNOTATION, 0, rendered.length).map { it.item })
        assertEquals("See **Draft[1].md:10–12** now.", copyableMessageText(source))
        assertFalse(markdownFileLinkPath("$id/other") != null)
        val file = MessageFileReference("Draft.md", id)
        assertEquals(id, RemoteContent("render", text = "Draft.md", renderKind = "file_reference", file = file).messageFileAction())
        val unsupported = RemoteContent("render", renderKind = "future", file = file)
        assertEquals(null, unsupported.messageFileAction())
        assertEquals(L10n.tr("内容暂不可显示"), unsupported.replyCopyText())
    }

    @Test
    fun `prepared markdown cache reuses spans and does not retain an oversized document`() = runBlocking {
        val cache = MarkdownDocumentCache(maxCharacters = 64)
        val source = "**formatted** and [linked](https://example.com)"
        val prepared = cache.resolve(source)
        assertSame(prepared, cache.resolve(source))
        val paragraph = prepared.blocks.single() as Paragraph
        val rendered = prepared.inline.getValue(paragraph)
        assertEquals("formatted and linked", rendered.text)
        assertTrue(rendered.spanStyles.any { it.item.fontWeight == FontWeight.Bold })
        assertEquals("https://example.com", rendered.getStringAnnotations(0, rendered.length).single().item)
        val large = "**" + "x".repeat(80) + "**"
        val parsedLarge = cache.resolve(large)
        assertTrue(parsedLarge.blocks.isNotEmpty())
        assertEquals(null, cache.peek(large))
    }

    @Test
    fun `table keeps its cells alignment and formatting instead of rendering pipes as a paragraph`() {
        val source = """
            | Name | Status | Artifact |
            | :--- | :---: | ---: |
            | Pi | **Ready** | [report][file] |
            | Codex | a\|b and `x\|y` | /tmp/output.txt |
            | Streaming | partial

            [file]: </tmp/My Report (1).txt> "Download"
        """.trimIndent()
        val blocks = parseMarkdown(source)
        val rows = markdownTableRows(blocks.filterIsInstance<TableBlock>().single())

        assertEquals(
            listOf(
                listOf("Name", "Status", "Artifact"),
                listOf("Pi", "Ready", "report"),
                listOf("Codex", "a|b and x|y", "/tmp/output.txt"),
                listOf("Streaming", "partial", ""),
            ),
            rows.map { row -> row.map { renderMarkdownInline(it).text } },
        )
        assertEquals(
            listOf(TableCell.Alignment.LEFT, TableCell.Alignment.CENTER, TableCell.Alignment.RIGHT),
            rows.first().map { it.alignment },
        )
        assertTrue(renderMarkdownInline(rows[1][1]).spanStyles.any { it.item.fontWeight == FontWeight.Bold })
        val plainPathCell = renderMarkdownInline(rows[2][2])
        assertTrue(plainPathCell.getLinkAnnotations(0, plainPathCell.length).isEmpty())
        val linkedCell = renderMarkdownInline(rows[1][2])
        assertEquals("/tmp/My Report (1).txt", linkedCell.getStringAnnotations(MARKDOWN_FILE_LINK_ANNOTATION, 0, linkedCell.length).single().item)
        // The last row need not have a closing pipe, as happens during streamed output.
        assertEquals("Pi", renderMarkdownInline(markdownTableRows(parseMarkdown("Name | Status\n--- | ---\nPi | Ready").single() as TableBlock)[1][0]).text)
    }

    @Test
    fun `nested lists and quotes retain block boundaries task state and ordered start`() {
        val blocks = parseMarkdown("""
            Title
            =====

            7. parent
               - [x] **done**
               - [ ] pending

               > nested quote
               >
               > second paragraph

            8. next

            ---
        """.trimIndent())
        assertEquals("Title", renderMarkdownInline(blocks.first()).text)
        assertTrue(blocks.first() is Heading)
        assertTrue(blocks.last() is ThematicBreak)
        val ordered = blocks.filterIsInstance<OrderedList>().single()
        assertEquals(7, ordered.markerStartNumber)
        val items = markdownChildren(ordered).filterIsInstance<ListItem>()
        assertEquals(2, items.size)
        val parent = markdownChildren(items.first())
        assertEquals("parent", renderMarkdownInline(parent.first()).text)
        val tasks = markdownChildren(parent.filterIsInstance<BulletList>().single())
        assertEquals(listOf(true, false), tasks.map { (it.firstChild as TaskListItemMarker).isChecked })
        assertEquals(listOf("done", "pending"), tasks.map { renderMarkdownInline(it).text.trim() })
        val quote = parent.filterIsInstance<BlockQuote>().single()
        assertEquals(listOf("nested quote", "second paragraph"), markdownChildren(quote).map { renderMarkdownInline(it).text })
    }

    @Test
    fun `code fences never parse their content or close on a shorter or different marker`() {
        val blocks = parseMarkdown("""
            ````markdown
            ```kotlin
            **literal** and [file](/tmp/code.txt)
            ~~~
            ````

            Between blocks.

                indented_code

            ~~~text
            still streaming
        """.trimIndent())
        val code = blocks.first() as FencedCodeBlock
        assertEquals("markdown", code.info)
        assertEquals("```kotlin\n**literal** and [file](/tmp/code.txt)\n~~~", renderMarkdownInline(code).text)
        val renderedCode = renderMarkdownInline(code)
        assertTrue(renderedCode.getLinkAnnotations(0, renderedCode.length).isEmpty())
        assertEquals(4, blocks.size)
        assertTrue(blocks[1] is Paragraph)
        assertTrue(blocks[2] is IndentedCodeBlock)
        assertEquals("indented_code", renderMarkdownInline(blocks[2]).text)
        assertEquals("still streaming", renderMarkdownInline(blocks[3]).text)
        assertTrue(parseMarkdown("```\n```").single() is FencedCodeBlock)
    }

    @Test
    fun `nested emphasis escapes and code preserve visible text and overlapping styles`() {
        val rendered = inlineMarkdown("**bold *italic* and [link](https://example.test)** ~~gone~~ `a_b` foo_bar_baz \\*literal\\* &amp;")
        assertEquals("bold italic and link gone a_b foo_bar_baz *literal* &", rendered.text)
        val italicStart = rendered.text.indexOf("italic")
        assertTrue(rendered.spanStyles.any { it.start <= italicStart && it.end >= italicStart + 6 && it.item.fontWeight == FontWeight.Bold })
        assertTrue(rendered.spanStyles.any { it.start == italicStart && it.end == italicStart + 6 && it.item.fontStyle == FontStyle.Italic })
        assertTrue(rendered.spanStyles.any { it.item.textDecoration == TextDecoration.LineThrough })
        assertTrue(rendered.spanStyles.any { rendered.text.substring(it.start, it.end) == "a_b" && it.item.fontFamily == FontFamily.Monospace })
        assertEquals("one\ntwo\nthree four", inlineMarkdown("one  \ntwo<br>three\nfour").text)
        assertEquals("use `ticks` &amp;", inlineMarkdown("``use `ticks` &amp;``").text)
    }

    @Test
    fun `links keep exact file destinations and native click behavior across references and inline formatting`() {
        val source = """
            [**first**](C:\work\first.txt) and [report][file]

            [docs](https://example.test/docs_(v2) "Title") and https://example.test/auto

            ![plot](https://example.test/chart.png) and <person@example.test>

            [file]: </tmp/My Report (1).txt>
        """.trimIndent()
        val clicked = mutableListOf<String>()
        val listener = LinkInteractionListener { link -> clicked += (link as LinkAnnotation.Clickable).tag }
        val rendered = inlineMarkdown(source, listener)
        val expected = listOf(
            "C:\\work\\first.txt", "/tmp/My Report (1).txt", "https://example.test/docs_(v2)",
            "https://example.test/auto", "https://example.test/chart.png", "mailto:person@example.test",
        )
        val links = rendered.getLinkAnnotations(0, rendered.length)
        assertEquals(expected, links.map { (it.item as LinkAnnotation.Clickable).tag })
        links.forEach { it.item.linkInteractionListener?.onClick(it.item) }
        assertEquals(expected, clicked)
        assertEquals(expected.take(2), rendered.getStringAnnotations(MARKDOWN_FILE_LINK_ANNOTATION, 0, rendered.length).map { it.item })
        assertEquals(expected.drop(2), rendered.getStringAnnotations(MARKDOWN_URL_LINK_ANNOTATION, 0, rendered.length).map { it.item })
        assertEquals("C:\\Program Files\\app.apk", markdownFileLinkPath("<C:\\Program Files\\app.apk>"))
    }

    @Test
    fun `unsupported link schemes remain readable without becoming executable links or downloads`() {
        val source = "[script](javascript:alert%281%29) [data](data:text/html,hello) [network](//example.test/file)"
        val rendered = inlineMarkdown(source)
        assertEquals("script data network", rendered.text)
        assertTrue(rendered.getLinkAnnotations(0, rendered.length).isEmpty())
        assertFalse(markdownFileLinkPath("/tmp/file\n.txt") != null)
    }

    @Test
    fun `markdownFileLinkPath normalizes file urls relative paths unicode and rejects non-local schemes`() {
        assertEquals("/Users/demo/notes.md", markdownFileLinkPath("file:///Users/demo/notes.md"))
        assertEquals("/Users/demo/notes.md", markdownFileLinkPath("file:///Users/demo/notes.md#L10-L20"))
        assertEquals("/Users/demo/notes.md", markdownFileLinkPath("file://localhost/Users/demo/notes.md?raw=1#L5"))
        assertEquals("/Users/demo/My Report 中文.md", markdownFileLinkPath("file:///Users/demo/My%20Report%20%E4%B8%AD%E6%96%87.md#L3"))
        assertEquals("/Users/demo/中文 报告.md", markdownFileLinkPath("file:///Users/demo/中文 报告.md#L12-L18"))
        assertEquals("C:/Users/demo/app.kt", markdownFileLinkPath("file:///C:/Users/demo/app.kt#L10"))
        assertEquals("C:/Users/demo/app.kt", markdownFileLinkPath("file:///C%3A/Users/demo/app.kt#L10"))
        assertEquals("/Users/demo/app.kt", markdownFileLinkPath("/Users/demo/app.kt:42:10"))
        assertEquals("C:\\work\\app.kt", markdownFileLinkPath("C:\\work\\app.kt:42-50"))
        assertEquals("docs/adr/0051.md", markdownFileLinkPath("docs/adr/0051.md"))
        assertEquals("./notes.md", markdownFileLinkPath("./notes.md"))
        assertEquals("../foo/bar.ts", markdownFileLinkPath("../foo/bar.ts#L5"))
        assertEquals("output/", markdownFileLinkPath("output/"))
        assertEquals("README.md", markdownFileLinkPath("README.md:10"))

        assertEquals(null, markdownFileLinkPath("http://example.com/a.md"))
        assertEquals(null, markdownFileLinkPath("https://example.com/a.md"))
        assertEquals(null, markdownFileLinkPath("mailto:person@example.test"))
        assertEquals(null, markdownFileLinkPath("tel:+123456"))
        assertEquals(null, markdownFileLinkPath("tel:12345"))
        assertEquals(null, markdownFileLinkPath("data:text/html,hello"))
        assertEquals(null, markdownFileLinkPath("blob:https://example.com/123"))
        assertEquals(null, markdownFileLinkPath("javascript:alert(1)"))
        assertEquals(null, markdownFileLinkPath("about:blank"))
        assertEquals(null, markdownFileLinkPath("sandbox:/mnt/data/report.pdf"))
        assertEquals(null, markdownFileLinkPath("//example.test/file.txt"))
        assertEquals(null, markdownFileLinkPath("#section-anchor"))
        assertEquals(null, markdownFileLinkPath("?query=only"))
        assertEquals(null, markdownFileLinkPath("file:///tmp/bad%0aline.txt"))
        assertEquals(null, markdownFileLinkPath("custom+scheme:payload"))
    }

    @Test
    fun `extractMessageWorkspaceDirectoryGroups counts non-code links resolves relative paths and sorts top 3`() {
        val msgRef = "orbis-message-file:" + "b".repeat(64)
        val md = """
            Rendered outputs:
            - [one](file:///Users/demo/project/out/a.png#L1)
            - [one dup](/Users/demo/project/out/a.png)
            - ![two](./out/b.png)
            - [three](out/c.png)
            - [dir link](out/)
            - [ref](<$msgRef>)

            Docs:
            - [doc1](docs/a.md#L10)
            - [doc2](docs/b.md)

            Extras:
            - [s1](/Users/demo/project/src/a.kt)
            - [s2](/Users/demo/project/src/b.kt)
            - [t1](/Users/demo/project/tests/a.kt)
            - [t2](/Users/demo/project/tests/b.kt)
            - [single](/Users/demo/project/solo/only.txt)

            Inline code `[ignored1](/Users/demo/project/code/a.txt)` and `[ignored2](/Users/demo/project/code/b.txt)`.

            ```markdown
            [fenced1](/Users/demo/project/code/c.txt)
            [fenced2](/Users/demo/project/code/d.txt)
            ```
        """.trimIndent()

        val groups = extractMessageWorkspaceDirectoryGroups(listOf(md), cwd = "/Users/demo/project")
        assertEquals(
            listOf(
                WorkspaceDirectoryGroup("/Users/demo/project/out", "out", 3),
                WorkspaceDirectoryGroup("/Users/demo/project/docs", "docs", 2),
                WorkspaceDirectoryGroup("/Users/demo/project/src", "src", 2),
            ),
            groups,
        )
    }

    @Test
    fun `extractHtmlImageSources parses quoted and unquoted img tags`() {
        val html = """<p><img src="./shot 1.png" alt="Preview"><img src='assets/b.jpg' /></p>"""
        assertEquals(
            listOf("./shot 1.png" to "Preview", "assets/b.jpg" to ""),
            extractHtmlImageSources(html),
        )
    }
}
