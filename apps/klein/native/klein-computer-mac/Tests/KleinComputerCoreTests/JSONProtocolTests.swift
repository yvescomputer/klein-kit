import XCTest
@testable import KleinComputerCore

final class JSONTests: XCTestCase {
    func testParsesEveryKindOfValue() throws {
        let value = try JSON.parse(#" {"a": [1, -2.5, 3e2, true, false, null], "b": {"c": "d"}, "e": ""} "#)
        XCTAssertEqual(value["a"], [1, -2.5, 300, true, false, nil])
        XCTAssertEqual(value["b"]?["c"], "d")
        XCTAssertEqual(value["e"], "")
    }

    func testKeepsBooleansAndNumbersApart() throws {
        XCTAssertEqual(try JSON.parse("1"), .number(1))
        XCTAssertEqual(try JSON.parse("true"), .bool(true))
        XCTAssertNil(try JSON.parse("1").bool)
        XCTAssertNil(try JSON.parse("true").int)
    }

    func testDecodesEscapesAndSurrogatePairs() throws {
        XCTAssertEqual(try JSON.parse(#""a\"b\\c\/d\n\té😀""#), .string("a\"b\\c/d\n\té😀"))
        XCTAssertThrowsError(try JSON.parse(#""\ud83d""#))
        XCTAssertThrowsError(try JSON.parse(#""\ude00""#))
        XCTAssertThrowsError(try JSON.parse("\"a\u{1}b\""))
    }

    func testRejectsMalformedInput() {
        for text in ["", "{", "[1,]", "{\"a\" 1}", "01", "1.", "-", "tru", "{} {}", "\"open", "[1 2]", "1e"] {
            XCTAssertThrowsError(try JSON.parse(text), text)
        }
    }

    func testLimitsNesting() {
        let deep = String(repeating: "[", count: 100) + String(repeating: "]", count: 100)
        XCTAssertThrowsError(try JSON.parse(deep))
        XCTAssertNoThrow(try JSON.parse(String(repeating: "[", count: 10) + String(repeating: "]", count: 10)))
    }

    func testSerializesOnOneLineWithSortedKeys() {
        let value: JSON = ["b": 1, "a": ["x\ny", 0.5, true, nil], "c": "\u{2028}\u{1}é"]
        XCTAssertEqual(value.serialized(), #"{"a":["x\ny",0.5,true,null],"b":1,"c":"\u2028\u0001é"}"#)
        XCTAssertFalse(value.serialized().contains("\n"))
    }

    func testRoundTrips() throws {
        let value: JSON = ["text": "quote \" backslash \\ tab \t emoji 👩‍👩‍👧", "n": -12345678901, "f": 0.001, "list": [[], [:]]]
        XCTAssertEqual(try JSON.parse(value.serialized()), value)
    }

    func testWholeNumbersHaveNoFraction() {
        XCTAssertEqual(JSON.number(3).serialized(), "3")
        XCTAssertEqual(JSON.number(-0.25).serialized(), "-0.25")
        XCTAssertEqual(JSON.number(.infinity).serialized(), "null")
    }
}

final class ProtocolTests: XCTestCase {
    func testParsesARequest() throws {
        let request = try Request.parse(#"{"id": 7, "cmd": "click", "args": {"window_id": 42, "element": "e3"}}"#)
        XCTAssertEqual(request.id, 7)
        XCTAssertEqual(request.command, "click")
        let args = Args(request.args)
        XCTAssertEqual(try args.windowId(), 42)
        XCTAssertEqual(try args.element(), 3)
    }

    func testRequiresAnIdAndACommand() {
        XCTAssertThrowsError(try Request.parse(#"{"cmd": "hello"}"#))
        XCTAssertThrowsError(try Request.parse(#"{"id": 1}"#))
        XCTAssertThrowsError(try Request.parse(#"{"id": 1, "cmd": "x", "args": []}"#))
        XCTAssertThrowsError(try Request.parse("[1]"))
        XCTAssertThrowsError(try Request.parse("not json"))
        XCTAssertNoThrow(try Request.parse(#"{"id": "a", "cmd": "hello"}"#))
    }

    func testReadsCancelLines() {
        XCTAssertEqual(Cancellation.id(in: #"{"cancel": 7}"#), 7)
        XCTAssertEqual(Cancellation.id(in: #"{"cancel": "a"}"#), "a")
        XCTAssertNil(Cancellation.id(in: #"{"id": 7, "cmd": "click"}"#))
        XCTAssertNil(Cancellation.id(in: #"{"id": 7, "cmd": "click", "cancel": 7}"#))
        XCTAssertNil(Cancellation.id(in: #"{"cancel": null}"#))
        XCTAssertNil(Cancellation.id(in: "not json"))
    }

    func testCancelsOnlyTheRequestItNames() {
        let cancellation = Cancellation()
        cancellation.begin(1)
        XCTAssertFalse(cancellation.isCancelled)
        cancellation.cancel(2)
        XCTAssertFalse(cancellation.isCancelled)
        cancellation.cancel(1)
        XCTAssertTrue(cancellation.isCancelled)
        cancellation.end()
        XCTAssertFalse(cancellation.isCancelled)
        // A cancel read before the worker began its request still counts.
        cancellation.begin(2)
        XCTAssertTrue(cancellation.isCancelled)
        cancellation.end()
        // One for a request already answered never touches the next.
        cancellation.cancel(3)
        cancellation.begin(4)
        XCTAssertFalse(cancellation.isCancelled)
        cancellation.end()
    }

    func testHandsRequestLinesOverInOrder() {
        let lines = RequestLines()
        let handled = RequestLines()
        let done = expectation(description: "worker")
        let worker = Thread {
            while let line = lines.pop() { handled.push(line) }
            handled.close()
            done.fulfill()
        }
        worker.start()
        lines.push("a")
        lines.push("b")
        lines.close()
        wait(for: [done], timeout: 5)
        XCTAssertEqual([handled.pop(), handled.pop(), handled.pop()], ["a", "b", nil])
    }

    func testAbandonedRequestLinesDropWhatHasNotStarted() {
        let lines = RequestLines()
        lines.push("under way")
        XCTAssertEqual(lines.pop(), "under way")
        lines.push("queued")
        lines.abandon()
        lines.push("late")
        XCTAssertNil(lines.pop())
    }

    func testFormatsResponses() {
        XCTAssertEqual(Response.ok(1, ["pid": 5]), #"{"id":1,"ok":true,"result":{"pid":5}}"#)
        XCTAssertEqual(
            Response.failure(2, HelperError(.appBlocked, "no")),
            #"{"error":{"code":"APP_BLOCKED","message":"no"},"id":2,"ok":false}"#
        )
        XCTAssertEqual(
            Response.failure(3, HelperError(.appSuspended, "stopped", data: ["pid": 41, "reason": "r"])),
            #"{"error":{"code":"APP_SUSPENDED","data":{"pid":41,"reason":"r"},"message":"stopped"},"id":3,"ok":false}"#
        )
    }

    func testReadsSuspendedAppsKleinKept() throws {
        let args = Args(["suspended": [["pid": 41, "reason": "TextEdit came to the front"], ["pid": 42]]])
        XCTAssertEqual(try args.suspensions("suspended"), [41: "TextEdit came to the front", 42: "an earlier action took the user's focus"])
        XCTAssertEqual(try Args([:]).suspensions("suspended"), [:])
        XCTAssertThrowsError(try Args(["suspended": [["pid": 0]]]).suspensions("suspended"))
        XCTAssertThrowsError(try Args(["suspended": ["x"]]).suspensions("suspended"))
        XCTAssertThrowsError(try Args(["suspended": 5]).suspensions("suspended"))
    }

    func testBuildsTheLauncherRequirementFromAValidTeamOnly() {
        XCTAssertEqual(
            LaunchCheck.kleinRequirement(team: "ABCDE12345"),
            #"anchor apple generic and identifier "com.yvescomputer.klein" and certificate leaf[subject.OU] = "ABCDE12345""#
        )
        for team in ["", "abcde12345", "ABCDE1234", "ABCDE12345\" or 1", "ABCDE 2345"] {
            XCTAssertNil(LaunchCheck.kleinRequirement(team: team), team)
        }
    }

    func testChecksArgumentTypes() {
        let args = Args(["n": "5", "s": 5, "w": 0, "big": 1e12, "element": "x3", "list": ["a", 1]])
        XCTAssertThrowsError(try args.int("n"))
        XCTAssertThrowsError(try args.string("s"))
        XCTAssertThrowsError(try Args(["window_id": 0]).windowId())
        XCTAssertThrowsError(try Args(["window_id": 1e12]).windowId())
        XCTAssertThrowsError(try args.element()) // "x3" is not an element id
        XCTAssertThrowsError(try args.strings("list"))
        XCTAssertNil(try args.int("missing"))
        XCTAssertThrowsError(try args.requiredString("missing"))
        XCTAssertEqual(try Args(["element": 4]).element(), 4)
    }

    func testErrorCodesMatchKleinsNames() {
        // Klein passes these to the agent unchanged (packages/computer/src/macos/protocol.ts).
        XCTAssertEqual(
            Set(ErrorCode.allCases.map(\.rawValue)),
            [
                "INVALID_ARGUMENT", "UNKNOWN_COMMAND", "NO_SUCH_APP", "NO_SUCH_WINDOW", "STALE_ELEMENT", "APP_BLOCKED", "APP_SUSPENDED",
                "BACKGROUND_UNSUPPORTED", "HANDOFF_REQUIRED", "PERMISSION_REQUIRED", "TIMEOUT", "FAILED",
            ]
        )
    }
}
