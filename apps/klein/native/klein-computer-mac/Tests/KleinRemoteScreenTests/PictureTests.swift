import AppKit
import CoreMedia
import CoreVideo
import VideoToolbox
import XCTest
@testable import KleinComputerCore
@testable import KleinRemoteScreen

/// Something like a desktop: a grey window of text-like marks, coloured patches, and a bar at `phase`.
func testPicture(width: Int, height: Int, phase: Int, scroll: Int = 0) -> CVPixelBuffer {
    var made: CVPixelBuffer?
    let attributes = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
    CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attributes, &made)
    let picture = made!
    CVPixelBufferLockBaseAddress(picture, [])
    defer { CVPixelBufferUnlockBaseAddress(picture, []) }
    let luma = CVPixelBufferGetBaseAddressOfPlane(picture, 0)!.assumingMemoryBound(to: UInt8.self)
    let lumaRow = CVPixelBufferGetBytesPerRowOfPlane(picture, 0)
    for y in 0..<height {
        let line = y + scroll
        for x in 0..<width {
            var value: UInt8 = 225
            // Rows of marks two pixels wide, as unkind to an encoder as text is.
            if line % 24 < 14, (x / 2 &* 7919 &+ (line / 24) &* 104_729 &+ (line % 24 / 2) &* 31) % 5 < 2 { value = 30 }
            if y < height / 8 { value = 120 }
            if x >= phase % width, x < phase % width + 16 { value = 16 }
            luma[y * lumaRow + x] = value
        }
    }
    let chroma = CVPixelBufferGetBaseAddressOfPlane(picture, 1)!.assumingMemoryBound(to: UInt8.self)
    let chromaRow = CVPixelBufferGetBytesPerRowOfPlane(picture, 1)
    for y in 0..<height / 2 {
        for x in 0..<width / 2 {
            // Red, green and blue along the top, grey elsewhere.
            let patch = y < height / 16 ? x * 3 / (width / 2) : 3
            let (cb, cr): (UInt8, UInt8) = [(102, 240), (42, 26), (240, 118), (128, 128)][patch]
            chroma[y * chromaRow + x * 2] = cb
            chroma[y * chromaRow + x * 2 + 1] = cr
        }
    }
    return picture
}

/// Decodes Annex B again, for looking at the result.
final class Decoder {
    private var format: CMVideoFormatDescription?
    private var session: VTDecompressionSession?

    static func units(_ stream: Data) -> [Data] {
        let bytes = [UInt8](stream)
        var starts: [Int] = []
        var index = 0
        while index + 3 < bytes.count {
            if bytes[index] == 0, bytes[index + 1] == 0, bytes[index + 2] == 0, bytes[index + 3] == 1 {
                starts.append(index + 4)
                index += 4
            } else {
                index += 1
            }
        }
        return starts.enumerated().map { offset, start in Data(bytes[start..<(offset + 1 < starts.count ? starts[offset + 1] - 4 : bytes.count)]) }
    }

    func decode(_ accessUnit: Data) throws -> CVPixelBuffer {
        let units = Decoder.units(accessUnit)
        let sets = units.filter { [7, 8].contains($0[0] & 0x1F) }.map { [UInt8]($0) }
        if sets.count >= 2 {
            var made: CMVideoFormatDescription?
            let status = sets[0].withUnsafeBufferPointer { sps in
                sets[1].withUnsafeBufferPointer { pps in
                    CMVideoFormatDescriptionCreateFromH264ParameterSets(
                        allocator: nil, parameterSetCount: 2, parameterSetPointers: [sps.baseAddress!, pps.baseAddress!],
                        parameterSetSizes: [sps.count, pps.count], nalUnitHeaderLength: 4, formatDescriptionOut: &made
                    )
                }
            }
            XCTAssertEqual(status, noErr)
            format = made
            session = nil
            VTDecompressionSessionCreate(
                allocator: nil, formatDescription: made!, decoderSpecification: nil,
                imageBufferAttributes: [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange] as CFDictionary,
                outputCallback: nil, decompressionSessionOut: &session
            )
        }
        var avcc = Data()
        for unit in units where ![7, 8].contains(unit[0] & 0x1F) {
            avcc.append(bigEndian: UInt32(unit.count))
            avcc.append(unit)
        }
        var block: CMBlockBuffer?
        CMBlockBufferCreateWithMemoryBlock(
            allocator: nil, memoryBlock: nil, blockLength: avcc.count, blockAllocator: nil, customBlockSource: nil, offsetToData: 0,
            dataLength: avcc.count, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block
        )
        _ = avcc.withUnsafeBytes { CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block!, offsetIntoDestination: 0, dataLength: avcc.count) }
        var sample: CMSampleBuffer?
        CMSampleBufferCreateReady(
            allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1, sampleTimingEntryCount: 0, sampleTimingArray: nil,
            sampleSizeEntryCount: 1, sampleSizeArray: [avcc.count], sampleBufferOut: &sample
        )
        var picture: CVPixelBuffer?
        let session = try XCTUnwrap(session)
        let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample!, flags: [], infoFlagsOut: nil) { _, _, buffer, _, _ in
            picture = buffer
        }
        XCTAssertEqual(status, noErr)
        VTDecompressionSessionWaitForAsynchronousFrames(session)
        return try XCTUnwrap(picture)
    }
}

func plane(_ picture: CVPixelBuffer, _ index: Int) -> [UInt8] {
    CVPixelBufferLockBaseAddress(picture, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(picture, .readOnly) }
    let base = CVPixelBufferGetBaseAddressOfPlane(picture, index)!.assumingMemoryBound(to: UInt8.self)
    let row = CVPixelBufferGetBytesPerRowOfPlane(picture, index)
    let width = CVPixelBufferGetWidthOfPlane(picture, index) * (index + 1)
    return (0..<CVPixelBufferGetHeightOfPlane(picture, index)).flatMap { y in (0..<width).map { base[y * row + $0] } }
}

/// Decibels; above 40 nobody sees a difference.
func likeness(_ a: CVPixelBuffer, _ b: CVPixelBuffer) -> Double {
    let (a, b) = (plane(a, 0), plane(b, 0))
    guard a.count == b.count else { return 0 }
    var error = 0.0
    for index in a.indices { error += pow(Double(a[index]) - Double(b[index]), 2) }
    return error == 0 ? 99 : 10 * log10(255 * 255 / (error / Double(a.count)))
}

func encode(_ encoder: FrameEncoder, _ picture: CVPixelBuffer, time: Double, keyframe: Bool = false, quantiser: Int = 26) -> EncodeOutcome {
    let done = DispatchSemaphore(value: 0)
    var result = EncodeOutcome.failed
    encoder.encode(picture, time: time, keyframe: keyframe, quantiser: quantiser) {
        result = $0
        done.signal()
    }
    return done.wait(timeout: .now() + 5) == .timedOut ? .failed : result
}

extension EncodeOutcome {
    var frame: EncodedFrame? { if case let .frame(frame) = self { return frame } else { return nil } }
}

final class EncoderTests: XCTestCase {
    /// KLEIN_REMOTE_DUMP: a folder to leave the streams in, for ffmpeg to look at.
    let dump = ProcessInfo.processInfo.environment["KLEIN_REMOTE_DUMP"]

    func check(lowLatency: Bool, quantiser: Bool = true) throws {
        // Not a multiple of 16, so that the cropping has to be right.
        let (width, height) = (1206, 678)
        let encoder = try XCTUnwrap(H264Encoder(width: width, height: height, kbps: 12_000, fps: 60, allowLowLatency: lowLatency, allowQuantiser: quantiser))
        let decoder = Decoder()
        var stream = Data()
        var sizes: [Int] = []
        for index in 0..<60 {
            let picture = testPicture(width: width, height: height, phase: index * 9)
            let result = encode(encoder, picture, time: 100 + Double(index) / 60, keyframe: index == 0 || index == 40)
            guard let frame = result.frame else {
                if case .dropped = result { continue }
                return XCTFail("frame \(index) failed")
            }
            XCTAssertEqual(frame.keyframe, index == 0 || index == 40, "frame \(index)")
            let kinds = Decoder.units(frame.accessUnit).map { $0[0] & 0x1F }
            if frame.keyframe {
                XCTAssertEqual(Array(kinds.prefix(2)), [7, 8])
                XCTAssertTrue(kinds.contains(5))
            } else {
                XCTAssertFalse(kinds.contains(7) || kinds.contains(5))
            }
            // One picture out for the one that went in, and the right one: nothing is held back.
            let decoded = try decoder.decode(frame.accessUnit)
            XCTAssertEqual([CVPixelBufferGetWidth(decoded), CVPixelBufferGetHeight(decoded)], [width, height])
            XCTAssertGreaterThan(likeness(decoded, picture), 20, "frame \(index)")
            if index == 59 {
                let chroma = plane(decoded, 1)
                for (patch, expected) in [(0, [102, 240]), (1, [42, 26]), (2, [240, 118])] {
                    let at = 10 * width + (width / 6 + patch * width / 3) / 2 * 2
                    XCTAssertEqual(Double(chroma[at]), Double(expected[0]), accuracy: 6, "blue of patch \(patch)")
                    XCTAssertEqual(Double(chroma[at + 1]), Double(expected[1]), accuracy: 6, "red of patch \(patch)")
                }
                let tags = CVBufferCopyAttachments(decoded, .shouldPropagate) as? [String: Any]
                for key in [kCVImageBufferColorPrimariesKey, kCVImageBufferTransferFunctionKey, kCVImageBufferYCbCrMatrixKey] {
                    XCTAssertEqual(tags?[key as String] as? String, "ITU_R_709_2")
                }
            }
            stream.append(frame.accessUnit)
            sizes.append(frame.accessUnit.count)
        }
        XCTAssertGreaterThan(sizes.count, 50)
        print("low latency \(encoder.lowLatency), quantiser \(encoder.takesQuantiser): \(sizes.count) frames, \(sizes.reduce(0, +) * 8 / 1000) kbit in a second")
        if let dump { try stream.write(to: URL(fileURLWithPath: "\(dump)/lowlatency-\(lowLatency)-\(quantiser).h264")) }
    }

    func testLowLatencyFramesDecodeToWhatWentIn() throws { try check(lowLatency: true) }

    func testTheFallbacksDoTheSame() throws {
        try check(lowLatency: true, quantiser: false)
        try check(lowLatency: false)
    }

    /// Runs a whole pipeline over `pictures` on a link of `kbps`, and tells what a viewer sees at the end.
    func play(_ pictures: [(CVPixelBuffer, Double)], kbps: Int, settle: Double) throws -> (sizes: [Int], likeness: Double) {
        let lock = NSLock()
        var records: [Data] = []
        let pipeline = VideoPipeline(
            makeEncoder: { H264Encoder(width: $0, height: $1, kbps: $2, fps: $3) },
            send: { record in lock.lock(); records.append(record); lock.unlock() }, failed: { XCTFail("the encoder failed") }
        )
        pipeline.bitrate(kbps: kbps)
        pipeline.credit(60)
        for (picture, changed) in pictures {
            pipeline.add(picture, time: hostTime(), changed: changed)
            usleep(16_000)
        }
        usleep(useconds_t(settle * 1_000_000))
        let decoder = Decoder()
        var shown: CVPixelBuffer?
        lock.lock()
        defer { lock.unlock() }
        for record in records { shown = try decoder.decode(Data(record.dropFirst(21))) }
        return (records.map { $0.count - 21 }, likeness(try XCTUnwrap(shown), pictures.last!.0))
    }

    /// A slow link and a fast one, after scrolling and after a video: still text must end up crisp on all.
    func testStillTextEndsUpCrisp() throws {
        let (width, height) = (1920, 1080)
        let scrolling = (0..<20).map { (testPicture(width: width, height: height, phase: 0, scroll: $0 * 6), 0.9) }
        let noise = (0..<20).map { _ -> (CVPixelBuffer, Double) in
            let picture = testPicture(width: width, height: height, phase: 0)
            CVPixelBufferLockBaseAddress(picture, [])
            arc4random_buf(CVPixelBufferGetBaseAddressOfPlane(picture, 0)!, height * CVPixelBufferGetBytesPerRowOfPlane(picture, 0))
            CVPixelBufferUnlockBaseAddress(picture, [])
            return (picture, 1)
        }
        guard H264Encoder(width: width, height: height, kbps: 6_000, fps: 60)?.takesQuantiser == true else {
            throw XCTSkip("this Mac's encoder picks its own quality")
        }
        for kbps in [2_000, 6_000, 25_000] {
            for (name, pictures) in [("scrolling", scrolling), ("video", noise + [scrolling[19]])] {
                let (sizes, likeness) = try play(pictures, kbps: kbps, settle: 2.2)
                print("polish: \(kbps) after \(name): \(Int(likeness)) dB, KB: \(sizes.map { $0 / 1024 })")
                XCTAssertGreaterThan(likeness, 38, "\(kbps) after \(name)")
            }
        }
    }

    func testATypedLetterIsCrispAtOnceAndCheap() throws {
        guard H264Encoder(width: 1920, height: 1080, kbps: 4_000, fps: 60)?.takesQuantiser == true else {
            throw XCTSkip("this Mac's encoder picks its own quality")
        }
        let page = testPicture(width: 1920, height: 1080, phase: 0)
        let typed = testPicture(width: 1920, height: 1080, phase: 0)
        CVPixelBufferLockBaseAddress(typed, [])
        let row = CVPixelBufferGetBytesPerRowOfPlane(typed, 0)
        for y in 500..<520 { memset(CVPixelBufferGetBaseAddressOfPlane(typed, 0)! + y * row + 900, y % 4 < 2 ? 20 : 230, 14) }
        CVPixelBufferUnlockBaseAddress(typed, [])
        let calm = try play([(page, 1)], kbps: 4_000, settle: 2.2)
        let (sizes, likeness) = try play([(page, 1)] + Array(repeating: (page, 0.0001), count: 130) + [(typed, 0.0002)], kbps: 4_000, settle: 0.05)
        print("polish: page \(calm.sizes.map { $0 / 1024 }) KB, letter \(sizes.last!) bytes, \(Int(likeness)) dB")
        XCTAssertGreaterThan(likeness, 38)
        XCTAssertLessThan(sizes.last!, 8_000)
    }

    func testLatency() throws {
        for (width, height) in [(1920, 1080), (2868, 1614), (3840, 2160)] {
            let encoder = try XCTUnwrap(H264Encoder(width: width, height: height, kbps: 20_000, fps: 60))
            let pictures = (0..<8).map { testPicture(width: width, height: height, phase: $0 * 50, scroll: $0 * 3) }
            var times: [Double] = []
            for index in 0..<90 {
                let began = hostTime()
                if encode(encoder, pictures[index % 8], time: began, keyframe: index == 0).frame != nil { times.append((hostTime() - began) * 1000) }
                usleep(8_000)
            }
            times.sort()
            print(String(format: "%dx%d: %d of 90 frames, median %.1f ms, 95%% %.1f ms, worst %.1f ms", width, height, times.count, times[times.count / 2], times[times.count * 95 / 100], times.last!))
        }
    }

    func testASlowerLinkGetsSmallerFramesWithoutAKeyframe() throws {
        let pictures = (0..<24).map { (testPicture(width: 1280, height: 720, phase: $0 * 50, scroll: $0 * 1013), 1.0) }
        let fast = try play(pictures, kbps: 30_000, settle: 0).sizes.prefix(20).reduce(0, +)
        let slow = try play(pictures, kbps: 2_000, settle: 0).sizes.prefix(20).reduce(0, +)
        print("bitrate: \(fast / 1024) KB at 30 Mbit/s, \(slow / 1024) KB at 2")
        XCTAssertLessThan(slow * 2, fast)
    }

    func testTheCursorsPictureIsAPNGWithItsHotspot() throws {
        _ = NSApplication.shared
        let made = try XCTUnwrap(PointerWatch.picture(.iBeam))
        let png = try XCTUnwrap(Data(base64Encoded: made.message["png"]!.string!))
        let image = try XCTUnwrap(NSBitmapImageRep(data: png))
        XCTAssertEqual(Double(image.pixelsWide), made.message["width"]!.number! * 2, accuracy: 1)
        XCTAssertGreaterThan(made.message["hotX"]!.number!, 0)
        XCTAssertEqual(made.id, PointerWatch.picture(.iBeam)?.id)
        XCTAssertNotEqual(made.id, PointerWatch.picture(.arrow)?.id)
    }

    func testTheCaptureAsksForWhatTheEncoderAndViewerNeed() {
        let configuration = ScreenFrames.configuration(CaptureTarget(display: 1, width: 1206, height: 678, fps: 60))
        XCTAssertEqual([configuration.width, configuration.height], [1206, 678])
        XCTAssertFalse(configuration.showsCursor)
        XCTAssertEqual(configuration.pixelFormat, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
        XCTAssertEqual(ScreenFrames.reason(NSError(domain: "com.apple.ScreenCaptureKit.SCStreamErrorDomain", code: -3817)), .stopped)
        XCTAssertEqual(ScreenFrames.reason(NSError(domain: "com.apple.ScreenCaptureKit.SCStreamErrorDomain", code: -3801)), .notAllowed)
    }
}
