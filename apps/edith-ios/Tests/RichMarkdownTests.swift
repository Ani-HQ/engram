import XCTest
@testable import Edith

final class RichMarkdownTests: XCTestCase {
    func testParsesAllBlockPermutations() {
        let sample = """
        ### Verification & Deploy Status
        - **Tests:** passed locally (`cargo test`)
        - **Cloud Run:** pending `gcloud auth login`

        Paragraph with **bold**, *emph*, `cd10ab0`, and [Edith](https://engram.ani.computer).

        - Parent item
          - Nested child

        1. First step
        2. Second step

        - [x] Filter Claude background workers
        - [ ] Pair browser

        ```swift
        let ok = true
        ```

        ```diff
        diff --git a/a.swift b/a.swift
        @@ -1 +1 @@
        -old
        +new
        ```

        | Surface | State | Count |
        | --- | :---: | ---: |
        | Web | Passed | 45 |

        > Quoted detail
        > [!WARNING] Needs sign-in

        ---
        """

        let blocks = MarkdownBlockParser.parse(sample)
        XCTAssertEqual(blocks.count, 12)

        guard case .heading(3, "Verification & Deploy Status") = blocks[0] else {
            return XCTFail("Expected heading, got \(blocks[0])")
        }
        guard case .keyValueList(let rows) = blocks[1] else {
            return XCTFail("Expected keyValueList, got \(blocks[1])")
        }
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows[0].key, "Tests")
        XCTAssertEqual(rows[0].statusTone, .success)
        XCTAssertEqual(rows[1].statusTone, .warning)

        guard case .unorderedList(let listItems) = blocks[3] else {
            return XCTFail("Expected unorderedList, got \(blocks[3])")
        }
        XCTAssertEqual(listItems[0].indent, 0)
        XCTAssertEqual(listItems[1].indent, 1)

        guard case .orderedList(let ordered) = blocks[4] else {
            return XCTFail("Expected orderedList, got \(blocks[4])")
        }
        XCTAssertEqual(ordered.map(\.index), [1, 2])

        guard case .checklist(let checks) = blocks[5] else {
            return XCTFail("Expected checklist, got \(blocks[5])")
        }
        XCTAssertEqual(checks.map(\.checked), [true, false])

        guard case .codeBlock("swift", "let ok = true") = blocks[6] else {
            return XCTFail("Expected codeBlock, got \(blocks[6])")
        }
        guard case .diffBlock = blocks[7] else {
            return XCTFail("Expected diffBlock, got \(blocks[7])")
        }
        guard case .table(let headers, let aligns, let tableRows) = blocks[8] else {
            return XCTFail("Expected table, got \(blocks[8])")
        }
        XCTAssertEqual(headers, ["Surface", "State", "Count"])
        XCTAssertEqual(aligns, [.left, .center, .right])
        XCTAssertEqual(tableRows, [["Web", "Passed", "45"]])

        guard case .blockquote("Quoted detail") = blocks[9] else {
            return XCTFail("Expected blockquote, got \(blocks[9])")
        }
        guard case .callout(.warning, "Needs sign-in") = blocks[10] else {
            return XCTFail("Expected warning callout, got \(blocks[10])")
        }
        guard case .divider = blocks[11] else {
            return XCTFail("Expected divider, got \(blocks[11])")
        }
    }

    func testRejectsUnsafeURLSchemesAndHandlesUnclosedFence() {
        XCTAssertTrue(MarkdownBlockParser.isSafeHTTPURL(URL(string: "https://engram.ani.computer")!))
        XCTAssertTrue(MarkdownBlockParser.isSafeHTTPURL(URL(string: "http://localhost:8080")!))
        XCTAssertFalse(MarkdownBlockParser.isSafeHTTPURL(URL(string: "javascript:alert(1)")!))
        XCTAssertFalse(MarkdownBlockParser.isSafeHTTPURL(URL(string: "file:///etc/passwd")!))
        XCTAssertFalse(MarkdownBlockParser.isSafeHTTPURL(URL(string: "https://user:pass@example.com")!))

        let unclosed = MarkdownBlockParser.parse("```bash\necho hi")
        XCTAssertEqual(unclosed, [.codeBlock(language: "bash", code: "echo hi")])
    }

    func testBalancesTruncatedInlineTokensAndFormatsPreviewHeadline() {
        let truncated = #"**Next:** follow-up questions (so "make that 3" works after "buy 2..."#
        let balanced = MarkdownBlockParser.balanceInlineTokens(truncated)
        XCTAssertEqual(balanced, #"**Next:** follow-up questions (so "make that 3" works after "buy 2..."#)

        let oddBold = #"**Next: follow-up questions after "buy 2..."#
        XCTAssertEqual(MarkdownBlockParser.balanceInlineTokens(oddBold), #"**Next: follow-up questions after "buy 2**..."#)

        let oddTick = "Check `foo.swift and retry"
        XCTAssertEqual(MarkdownBlockParser.balanceInlineTokens(oddTick), "Check foo.swift and retry")

        let preview = MarkdownBlockParser.previewAttributed(
            "### **Next:** follow-up with `buy 2` and [docs](https://engram.ani.computer)\n- second line",
            font: Theme.rowTitle,
            color: Theme.ink
        )
        let previewString = String(preview.characters)
        XCTAssertFalse(previewString.contains("**"))
        XCTAssertFalse(previewString.contains("###"))
        XCTAssertFalse(previewString.contains("`"))
        XCTAssertTrue(previewString.contains("Next:"))
        XCTAssertTrue(previewString.contains("buy 2"))
        XCTAssertTrue(previewString.contains("docs"))
        XCTAssertTrue(previewString.contains("second line"))
        XCTAssertTrue(preview.runs.allSatisfy { $0.link == nil })

        let plain = MarkdownBlockParser.plainSummary("> [!WARNING] **Deploy** `cd10ab0` [link](https://example.com)")
        XCTAssertEqual(plain, "Deploy cd10ab0 link")
    }
}
