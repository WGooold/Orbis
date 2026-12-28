import AppKit
import AVFoundation
import CoreGraphics
import Darwin
import Foundation
import ImageIO

// MARK: - POSIX Shared Memory Header (Shared with OrbisVirtualCamera.systemextension)

@_silgen_name("__shm_open")
private func darwinCameraShmOpen(_ name: UnsafePointer<CChar>, _ oflag: Int32, _ mode: Int32) -> Int32

private let kOrbisCamShmName = "/orbis_virtual_camera_v1"
private let kOrbisCamShmMagic: UInt32 = 0x4F52_4243 // "ORBC"
private let kOrbisCamShmVersion: UInt32 = 1
private let kOrbisCamMaxWidth: Int = 1280
private let kOrbisCamMaxHeight: Int = 720
private let kOrbisCamSlotBytes: Int = kOrbisCamMaxWidth * kOrbisCamMaxHeight * 4
private let kOrbisCamHeaderBytes: Int = 64
private let kOrbisCamTotalBytes: Int = kOrbisCamHeaderBytes + kOrbisCamSlotBytes * 2

private struct OrbisCamShmHeader {
    var magic: UInt32
    var version: UInt32
    var active: UInt32
    var activeSlot: UInt32
    var width: UInt32
    var height: UInt32
    var strideBytes: UInt32
    var facing: UInt32 // 0 = back, 1 = front
    var seq: UInt64
    var lastWriteNanos: UInt64
    var reserved0: UInt64
    var reserved1: UInt64
}

// MARK: - Lightweight Floating Preview Fallback (When CMIOExtension Is Not Installed)

private final class OrbisCameraPreviewPanelController {
    private var panel: NSPanel?
    private var imageView: NSImageView?
    private var badgeLabel: NSTextField?

    func show(facing: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if let existing = self.panel {
                self.updateBadge(facing: facing)
                existing.orderFront(nil)
                return
            }
            let frame = NSRect(x: 120, y: 120, width: 420, height: 248)
            let p = NSPanel(
                contentRect: frame,
                styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            p.title = "Orbis Camera"
            p.isFloatingPanel = true
            p.level = .floating
            p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            p.isMovableByWindowBackground = true
            p.backgroundColor = NSColor(calibratedWhite: 0.08, alpha: 1.0)
            p.minSize = NSSize(width: 240, height: 160)

            let container = NSView(frame: NSRect(origin: .zero, size: frame.size))
            container.autoresizingMask = [.width, .height]

            let iv = NSImageView(frame: container.bounds)
            iv.autoresizingMask = [.width, .height]
            iv.imageScaling = .scaleProportionallyUpOrDown
            iv.imageAlignment = .alignCenter
            container.addSubview(iv)

            let badge = NSTextField(labelWithString: facing == "front" ? "前置摄像头" : "后置摄像头")
            badge.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
            badge.textColor = NSColor.white.withAlphaComponent(0.92)
            badge.backgroundColor = NSColor.black.withAlphaComponent(0.55)
            badge.drawsBackground = true
            badge.isBezeled = false
            badge.sizeToFit()
            badge.frame = NSRect(x: 10, y: 10, width: badge.frame.width + 14, height: 22)
            badge.alignment = .center
            badge.wantsLayer = true
            badge.layer?.cornerRadius = 11
            badge.layer?.masksToBounds = true
            container.addSubview(badge)

            p.contentView = container
            p.orderFront(nil)

            self.panel = p
            self.imageView = iv
            self.badgeLabel = badge
        }
    }

    func updateBadge(facing: String) {
        DispatchQueue.main.async { [weak self] in
            guard let badge = self?.badgeLabel else { return }
            badge.stringValue = facing == "front" ? "前置摄像头" : "后置摄像头"
            badge.sizeToFit()
            badge.frame = NSRect(x: 10, y: 10, width: badge.frame.width + 14, height: 22)
        }
    }

    func updateImage(_ cgImage: CGImage) {
        let nsImage = NSImage(cgImage: cgImage, size: NSSize(width: cgImage.width, height: cgImage.height))
        DispatchQueue.main.async { [weak self] in
            self?.imageView?.image = nsImage
        }
    }

    func hide() {
        DispatchQueue.main.async { [weak self] in
            self?.panel?.orderOut(nil)
            self?.imageView?.image = nil
        }
    }
}

// MARK: - StageVirtualCamera Controller

final class StageVirtualCamera {
    static let shared = StageVirtualCamera()

    private let stateLock = NSLock()
    private var active: Bool = false
    private var facing: String = "back"
    private var shmFd: Int32 = -1
    private var shmPtr: UnsafeMutableRawPointer?
    private var seqCounter: UInt64 = 0
    private var writeSlot: UInt32 = 0
    private var cmioDeviceName: String?
    private let previewController = OrbisCameraPreviewPanelController()

    private init() {}

    func probeCapability() -> (supported: Bool, deviceName: String?) {
        let discovered = detectOrbisVirtualCameraDevice()
        stateLock.lock()
        cmioDeviceName = discovered
        stateLock.unlock()
        if let discovered {
            return (true, discovered)
        }
        return (true, "Orbis Camera (Preview)")
    }

    func configure(enabled: Bool, facing: String?) -> [String: Any] {
        let cap = probeCapability()
        let normalizedFacing = (facing == "front") ? "front" : "back"

        stateLock.lock()
        self.facing = normalizedFacing
        if enabled {
            ensureShmMappedLocked()
            self.active = true
            writeShmHeaderLocked(active: true, width: 0, height: 0, strideBytes: 0, slot: self.writeSlot)
        } else {
            self.active = false
            writeShmHeaderLocked(active: false, width: 0, height: 0, strideBytes: 0, slot: self.writeSlot)
        }
        let hasSystemCam = (self.cmioDeviceName != nil)
        stateLock.unlock()

        if enabled {
            if !hasSystemCam {
                previewController.show(facing: normalizedFacing)
            }
        } else {
            previewController.hide()
        }

        return [
            "ok": true,
            "active": enabled,
            "deviceName": cap.deviceName ?? "Orbis Camera",
        ]
    }

    func ingestJpegBase64(_ dataBase64: String, width: Int, height: Int, rotation: Int, facing: String?) {
        stateLock.lock()
        let isActive = active
        let hasSystemCam = (cmioDeviceName != nil)
        if let facing, facing == "front" || facing == "back" {
            self.facing = facing
        }
        let currentFacing = self.facing
        stateLock.unlock()
        guard isActive else { return }

        guard let jpegData = Data(base64Encoded: dataBase64), !jpegData.isEmpty else { return }
        guard let src = CGImageSourceCreateWithData(jpegData as CFData, nil),
              let rawImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
            return
        }

        let targetW = min(max(rawImage.width, 1), kOrbisCamMaxWidth)
        let targetH = min(max(rawImage.height, 1), kOrbisCamMaxHeight)
        let rotated = (rotation == 90 || rotation == 270)
        let outW = rotated ? min(targetH, kOrbisCamMaxWidth) : targetW
        let outH = rotated ? min(targetW, kOrbisCamMaxHeight) : targetH
        let strideBytes = outW * 4

        stateLock.lock()
        ensureShmMappedLocked()
        if let basePtr = shmPtr {
            let nextSlot: UInt32 = (writeSlot == 0) ? 1 : 0
            let slotOffset = kOrbisCamHeaderBytes + Int(nextSlot) * kOrbisCamSlotBytes
            let pixelPtr = basePtr.advanced(by: slotOffset)
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
            if let ctx = CGContext(
                data: pixelPtr,
                width: outW,
                height: outH,
                bitsPerComponent: 8,
                bytesPerRow: strideBytes,
                space: colorSpace,
                bitmapInfo: bitmapInfo
            ) {
                ctx.interpolationQuality = .low
                if rotation == 90 {
                    ctx.translateBy(x: CGFloat(outW), y: 0)
                    ctx.rotate(by: .pi / 2)
                    ctx.draw(rawImage, in: CGRect(x: 0, y: 0, width: outH, height: outW))
                } else if rotation == 180 {
                    ctx.translateBy(x: CGFloat(outW), y: CGFloat(outH))
                    ctx.rotate(by: .pi)
                    ctx.draw(rawImage, in: CGRect(x: 0, y: 0, width: outW, height: outH))
                } else if rotation == 270 {
                    ctx.translateBy(x: 0, y: CGFloat(outH))
                    ctx.rotate(by: -.pi / 2)
                    ctx.draw(rawImage, in: CGRect(x: 0, y: 0, width: outH, height: outW))
                } else {
                    ctx.draw(rawImage, in: CGRect(x: 0, y: 0, width: outW, height: outH))
                }
                writeSlot = nextSlot
                seqCounter &+= 1
                writeShmHeaderLocked(
                    active: true,
                    width: UInt32(outW),
                    height: UInt32(outH),
                    strideBytes: UInt32(strideBytes),
                    slot: nextSlot
                )
                if !hasSystemCam, let previewImage = ctx.makeImage() {
                    stateLock.unlock()
                    previewController.updateBadge(facing: currentFacing)
                    previewController.updateImage(previewImage)
                    return
                }
            }
        }
        stateLock.unlock()

        if !hasSystemCam {
            previewController.updateBadge(facing: currentFacing)
            previewController.updateImage(rawImage)
        }
    }

    func teardown() {
        stateLock.lock()
        active = false
        writeShmHeaderLocked(active: false, width: 0, height: 0, strideBytes: 0, slot: writeSlot)
        if let ptr = shmPtr {
            munmap(ptr, kOrbisCamTotalBytes)
            shmPtr = nil
        }
        if shmFd >= 0 {
            close(shmFd)
            shmFd = -1
        }
        stateLock.unlock()
        previewController.hide()
    }

    // MARK: - Helpers

    private func detectOrbisVirtualCameraDevice() -> String? {
        let deviceTypes: [AVCaptureDevice.DeviceType]
        if #available(macOS 14.0, *) {
            deviceTypes = [.external, .builtInWideAngleCamera]
        } else {
            deviceTypes = [.externalUnknown, .builtInWideAngleCamera]
        }
        let session = AVCaptureDevice.DiscoverySession(
            deviceTypes: deviceTypes,
            mediaType: .video,
            position: .unspecified
        )
        for dev in session.devices {
            let name = dev.localizedName
            if name.localizedCaseInsensitiveContains("Orbis Camera")
                || name.localizedCaseInsensitiveContains("Orbis Virtual Camera")
            {
                return name
            }
        }
        return nil
    }

    private func ensureShmMappedLocked() {
        if shmPtr != nil { return }
        let fd = kOrbisCamShmName.withCString { cName in
            darwinCameraShmOpen(cName, O_CREAT | O_RDWR, 0o666)
        }
        guard fd >= 0 else { return }
        _ = fchmod(fd, 0o666)
        if ftruncate(fd, off_t(kOrbisCamTotalBytes)) != 0 {
            close(fd)
            return
        }
        let ptr = mmap(nil, kOrbisCamTotalBytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0)
        if ptr == MAP_FAILED || ptr == nil {
            close(fd)
            return
        }
        shmFd = fd
        shmPtr = ptr
    }

    private func writeShmHeaderLocked(active: Bool, width: UInt32, height: UInt32, strideBytes: UInt32, slot: UInt32) {
        guard let ptr = shmPtr else { return }
        var hdr = OrbisCamShmHeader(
            magic: kOrbisCamShmMagic,
            version: kOrbisCamShmVersion,
            active: active ? 1 : 0,
            activeSlot: slot,
            width: width,
            height: height,
            strideBytes: strideBytes,
            facing: (facing == "front") ? 1 : 0,
            seq: seqCounter,
            lastWriteNanos: DispatchTime.now().uptimeNanoseconds,
            reserved0: 0,
            reserved1: 0
        )
        memcpy(ptr, &hdr, MemoryLayout<OrbisCamShmHeader>.size)
    }
}
