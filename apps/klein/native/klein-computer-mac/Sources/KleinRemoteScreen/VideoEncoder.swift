// Frames to H.264 through VideoToolbox, one access unit out for each picture
// in, straight away.

import CoreMedia
import CoreVideo
import Foundation
import KleinComputerCore
import VideoToolbox

struct EncodedFrame {
    let keyframe: Bool
    let width: Int
    let height: Int
    let accessUnit: Data
}

enum EncodeOutcome {
    case frame(EncodedFrame)
    /// Left out by the rate control: over its budget just now.
    case dropped
    case failed
}

/// Tests stand in for it; H264Encoder is the real one.
protocol FrameEncoder: AnyObject {
    var width: Int { get }
    var height: Int { get }
    /// Whether `quantiser` counts (RemoteQuality); without it the encoder's own rate control goes by `kbps`.
    var takesQuantiser: Bool { get }
    func set(kbps: Int)
    /// `done` is called once, on any thread.
    func encode(_ picture: CVPixelBuffer, time: Double, keyframe: Bool, quantiser: Int, done: @escaping (EncodeOutcome) -> Void)
}

final class H264Encoder: FrameEncoder {
    let width: Int
    let height: Int
    /// Whether the low-latency rate control could be had; some virtual Macs have only the software encoder.
    let lowLatency: Bool
    let takesQuantiser: Bool
    private let session: VTCompressionSession
    private var lastTime = CMTime.zero

    init?(width: Int, height: Int, kbps: Int, fps: Int, allowLowLatency: Bool = true, allowQuantiser: Bool = true) {
        func create(_ specification: [CFString: Any]?) -> VTCompressionSession? {
            var session: VTCompressionSession?
            let status = VTCompressionSessionCreate(
                allocator: nil, width: Int32(width), height: Int32(height), codecType: kCMVideoCodecType_H264,
                encoderSpecification: specification as CFDictionary?, imageBufferAttributes: nil, compressedDataAllocator: nil,
                outputCallback: nil, refcon: nil, compressionSessionOut: &session
            )
            return status == noErr ? session : nil
        }
        let quick = allowLowLatency ? create([kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true]) : nil
        guard let session = quick ?? create(nil) else { return nil }
        self.width = width
        self.height = height
        self.session = session
        lowLatency = quick != nil
        let supported = UnsafeMutablePointer<CFTypeRef?>.allocate(capacity: 1)
        supported.initialize(to: nil)
        defer { supported.deinitialize(count: 1).deallocate() }
        VTSessionCopyProperty(session, key: kVTCompressionPropertyKey_SupportsBaseFrameQP, allocator: nil, valueOut: supported)
        takesQuantiser = allowQuantiser && supported.pointee as? Bool ?? false
        let properties: [(CFString, Any)] = [
            (kVTCompressionPropertyKey_RealTime, true),
            (kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_High_AutoLevel),
            (kVTCompressionPropertyKey_AllowFrameReordering, false),
            // Keyframes only when asked for.
            (kVTCompressionPropertyKey_MaxKeyFrameInterval, Int32.max),
            (kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, 0),
            (kVTCompressionPropertyKey_MaxFrameDelayCount, 0),
            (kVTCompressionPropertyKey_ExpectedFrameRate, fps),
            // No layers: every frame arrives, so every frame may be built on.
            (kVTCompressionPropertyKey_BaseLayerFrameRateFraction, 1.0),
            // Saying it, even at the largest there is, makes the rate control own up to a frame it can't
            // afford (.frameDropped) instead of sending an empty one that leaves an old picture up.
            (kVTCompressionPropertyKey_MaxAllowedFrameQP, 51),
            (kVTCompressionPropertyKey_ColorPrimaries, kCMFormatDescriptionColorPrimaries_ITU_R_709_2),
            (kVTCompressionPropertyKey_TransferFunction, kCMFormatDescriptionTransferFunction_ITU_R_709_2),
            (kVTCompressionPropertyKey_YCbCrMatrix, kCMFormatDescriptionYCbCrMatrix_ITU_R_709_2),
        ]
        // Not every encoder knows every one, and each does without.
        for (key, value) in properties { VTSessionSetProperty(session, key: key, value: value as CFTypeRef) }
        set(kbps: kbps)
        VTCompressionSessionPrepareToEncodeFrames(session)
    }

    deinit { VTCompressionSessionInvalidate(session) }

    func set(kbps: Int) {
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: kbps * 1000 as CFNumber)
    }

    func encode(_ picture: CVPixelBuffer, time: Double, keyframe: Bool, quantiser: Int, done: @escaping (EncodeOutcome) -> Void) {
        // The rate control wants time to pass.
        lastTime = max(CMTime(seconds: time, preferredTimescale: 90_000), lastTime + CMTime(value: 1, timescale: 90_000))
        var options: [CFString: Any] = [:]
        if keyframe { options[kVTEncodeFrameOptionKey_ForceKeyFrame] = true }
        if takesQuantiser { options[kVTEncodeFrameOptionKey_BaseFrameQP] = quantiser }
        let (width, height) = (width, height)
        let status = VTCompressionSessionEncodeFrame(
            session, imageBuffer: picture, presentationTimeStamp: lastTime, duration: .invalid, frameProperties: options as CFDictionary, infoFlagsOut: nil
        ) { status, flags, sample in
            guard status == noErr else { return done(.failed) }
            guard !flags.contains(.frameDropped), let sample else { return done(.dropped) }
            done(H264Encoder.frame(sample, width: width, height: height).map { .frame($0) } ?? .failed)
        }
        if status != noErr { done(.failed) }
    }

    static func frame(_ sample: CMSampleBuffer, width: Int, height: Int) -> EncodedFrame? {
        guard let block = sample.dataBuffer, let format = sample.formatDescription else { return nil }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
        let keyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
        var sets: [Data] = []
        var count = 0
        var lengthSize: Int32 = 4
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &count,
            nalUnitHeaderLengthOut: &lengthSize
        )
        if keyframe {
            for index in 0..<count {
                var pointer: UnsafePointer<UInt8>?
                var size = 0
                guard CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    format, parameterSetIndex: index, parameterSetPointerOut: &pointer, parameterSetSizeOut: &size,
                    parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil
                ) == noErr, let pointer else { return nil }
                sets.append(Data(bytes: pointer, count: size))
            }
        }
        guard let avcc = try? block.dataBytes(),
              let unit = AnnexB.accessUnit(avcc: avcc, lengthSize: Int(lengthSize), parameterSets: sets)
        else { return nil }
        return EncodedFrame(keyframe: keyframe, width: width, height: height, accessUnit: unit)
    }
}
