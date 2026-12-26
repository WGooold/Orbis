// Generated from shared/cloud-rhythm.json by scripts/generate-cloud-rhythm.py.
import SwiftUI

enum CloudInk: Int { case wash, ink, tip, gold, haze, thread, foil, shade, tracer }
enum CloudDye: Int { case thread, azure, gilt, foil, deep, blue, pale, snow, cut, rim, iron, porcelain, high, sub, glint, mist, pearl, clothWash }

enum CloudArtwork {
    static let period: CGFloat = 16
    static let edgeTop: CGFloat = 24
    static let edgeBottom: CGFloat = 13
    static let dialFadeTop: CGFloat = 0.18
    static let dialFadeBottom: CGFloat = 0.12
    static let crownAlpha: CGFloat = 0.31
    static let hemAlpha: CGFloat = 0.38
    static let hemInset: CGFloat = 132
    static let dialHemInset: CGFloat = 112
    static let pullCrown: CGFloat = 20
    static let pullHem: CGFloat = 8
    static let riverMax: CGFloat = 78
    static let riverFraction: CGFloat = 0.68
    static let riverTextBand: CGFloat = 32
    static let riverDuration: CGFloat = 16
    static let riverTravelX: CGFloat = 340
    static let riverEchoDy: CGFloat = 3
    static let riverEchoScale: CGFloat = 0.96
    static let hemDuration: CGFloat = 24
    static let hemTravelX: CGFloat = 390
    static let hemTravelY: CGFloat = -12
    static let hemEchoDy: CGFloat = 5
    static let hemEchoScale: CGFloat = 0.95
    static let crownDuration: CGFloat = 24
    static let crownTravelX: CGFloat = 240
    static let crownTravelY: CGFloat = -42
    static let crownEchoDy: CGFloat = 6
    static let crownEchoScale: CGFloat = 0.94
    static let sheenDuration: CGFloat = 12
    static let glazeDuration: CGFloat = 4.8
    static let glazeWakeMs: Int = 780
    private static let goldDay: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0x275C69).opacity(0.72), location: 0), .init(color: Color(hex: 0x5C8B92).opacity(0.48), location: 0.5), .init(color: Color(hex: 0x5C8B92).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C8B92).opacity(0.12), location: 0), .init(color: Color(hex: 0x275C69).opacity(1), location: 0.29), .init(color: Color(hex: 0x5C8B92).opacity(0.8), location: 0.6), .init(color: Color(hex: 0x5C8B92).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C8B92).opacity(0), location: 0), .init(color: Color(hex: 0x5C8B92).opacity(0.86), location: 0.5), .init(color: Color(hex: 0x275C69).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xB18950).opacity(0), location: 0), .init(color: Color(hex: 0xB18950).opacity(1), location: 0.34), .init(color: Color(hex: 0xB18950).opacity(0.88), location: 0.68), .init(color: Color(hex: 0xB18950).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x275C69).opacity(0.39), location: 0), .init(color: Color(hex: 0x5C8B92).opacity(0.2), location: 0.58), .init(color: Color(hex: 0x5C8B92).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x275C69).opacity(1), location: 0), .init(color: Color(hex: 0x275C69).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xEFCB8B).opacity(1), location: 0), .init(color: Color(hex: 0xEFCB8B).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0xB18950).opacity(1), location: 0), .init(color: Color(hex: 0xFFF4C9).opacity(1), location: 0.32), .init(color: Color(hex: 0xEFCB8B).opacity(1), location: 0.68), .init(color: Color(hex: 0xB18950).opacity(1), location: 1)]),
    ]
    private static let goldReliefDay: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0x5C7074).opacity(0.72), location: 0), .init(color: Color(hex: 0x5C7074).opacity(0.48), location: 0.5), .init(color: Color(hex: 0x5C7074).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C7074).opacity(0.12), location: 0), .init(color: Color(hex: 0x5C7074).opacity(1), location: 0.29), .init(color: Color(hex: 0x5C7074).opacity(0.8), location: 0.6), .init(color: Color(hex: 0x5C7074).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C7074).opacity(0), location: 0), .init(color: Color(hex: 0x5C7074).opacity(0.86), location: 0.5), .init(color: Color(hex: 0x5C7074).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C7074).opacity(0), location: 0), .init(color: Color(hex: 0x5C7074).opacity(1), location: 0.34), .init(color: Color(hex: 0x5C7074).opacity(0.88), location: 0.68), .init(color: Color(hex: 0x5C7074).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C7074).opacity(0.39), location: 0), .init(color: Color(hex: 0x5C7074).opacity(0.2), location: 0.58), .init(color: Color(hex: 0x5C7074).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C7074).opacity(1), location: 0), .init(color: Color(hex: 0x5C7074).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C7074).opacity(1), location: 0), .init(color: Color(hex: 0x5C7074).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C7074).opacity(1), location: 0), .init(color: Color(hex: 0x5C7074).opacity(1), location: 0.32), .init(color: Color(hex: 0x5C7074).opacity(1), location: 0.68), .init(color: Color(hex: 0x5C7074).opacity(1), location: 1)]),
    ]
    private static let goldNight: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0xB2CBC9).opacity(0.72), location: 0), .init(color: Color(hex: 0x5C8B92).opacity(0.48), location: 0.5), .init(color: Color(hex: 0x5C8B92).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C8B92).opacity(0.12), location: 0), .init(color: Color(hex: 0xB2CBC9).opacity(1), location: 0.29), .init(color: Color(hex: 0x5C8B92).opacity(0.8), location: 0.6), .init(color: Color(hex: 0x5C8B92).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x5C8B92).opacity(0), location: 0), .init(color: Color(hex: 0x5C8B92).opacity(0.86), location: 0.5), .init(color: Color(hex: 0xB2CBC9).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xEFCB8B).opacity(0), location: 0), .init(color: Color(hex: 0xEFCB8B).opacity(1), location: 0.34), .init(color: Color(hex: 0xEFCB8B).opacity(0.88), location: 0.68), .init(color: Color(hex: 0xEFCB8B).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xB2CBC9).opacity(0.39), location: 0), .init(color: Color(hex: 0x5C8B92).opacity(0.2), location: 0.58), .init(color: Color(hex: 0x5C8B92).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xB2CBC9).opacity(1), location: 0), .init(color: Color(hex: 0xB2CBC9).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xEFCB8B).opacity(1), location: 0), .init(color: Color(hex: 0xEFCB8B).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFDF99).opacity(1), location: 0), .init(color: Color(hex: 0xFFFFDD).opacity(1), location: 0.32), .init(color: Color(hex: 0xFFDF99).opacity(1), location: 0.68), .init(color: Color(hex: 0xFFDF99).opacity(1), location: 1)]),
    ]
    private static let goldReliefNight: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0.72), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(0.48), location: 0.5), .init(color: Color(hex: 0xBACDD2).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0.12), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 0.29), .init(color: Color(hex: 0xBACDD2).opacity(0.8), location: 0.6), .init(color: Color(hex: 0xBACDD2).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(0.86), location: 0.5), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 0.34), .init(color: Color(hex: 0xBACDD2).opacity(0.88), location: 0.68), .init(color: Color(hex: 0xBACDD2).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0.39), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(0.2), location: 0.58), .init(color: Color(hex: 0xBACDD2).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(1), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(1), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(1), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 0.32), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 0.68), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 1)]),
    ]
    private static let chinaDay: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0x3B6CAB).opacity(0.72), location: 0), .init(color: Color(hex: 0x739CCB).opacity(0.48), location: 0.5), .init(color: Color(hex: 0x739CCB).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x739CCB).opacity(0.12), location: 0), .init(color: Color(hex: 0x3B6CAB).opacity(1), location: 0.29), .init(color: Color(hex: 0x739CCB).opacity(0.8), location: 0.6), .init(color: Color(hex: 0x739CCB).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x739CCB).opacity(0), location: 0), .init(color: Color(hex: 0x739CCB).opacity(0.86), location: 0.5), .init(color: Color(hex: 0x3B6CAB).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x547FB3).opacity(0), location: 0), .init(color: Color(hex: 0x547FB3).opacity(1), location: 0.34), .init(color: Color(hex: 0x547FB3).opacity(0.88), location: 0.68), .init(color: Color(hex: 0x547FB3).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x3B6CAB).opacity(0.39), location: 0), .init(color: Color(hex: 0x739CCB).opacity(0.2), location: 0.58), .init(color: Color(hex: 0x739CCB).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x3B6CAB).opacity(1), location: 0), .init(color: Color(hex: 0x3B6CAB).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xD1E4FA).opacity(1), location: 0), .init(color: Color(hex: 0xD1E4FA).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0x547FB3).opacity(1), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(1), location: 0.32), .init(color: Color(hex: 0xD1E4FA).opacity(1), location: 0.68), .init(color: Color(hex: 0x547FB3).opacity(1), location: 1)]),
    ]
    private static let chinaReliefDay: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0x52647A).opacity(0.72), location: 0), .init(color: Color(hex: 0x52647A).opacity(0.48), location: 0.5), .init(color: Color(hex: 0x52647A).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x52647A).opacity(0.12), location: 0), .init(color: Color(hex: 0x52647A).opacity(1), location: 0.29), .init(color: Color(hex: 0x52647A).opacity(0.8), location: 0.6), .init(color: Color(hex: 0x52647A).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x52647A).opacity(0), location: 0), .init(color: Color(hex: 0x52647A).opacity(0.86), location: 0.5), .init(color: Color(hex: 0x52647A).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x52647A).opacity(0), location: 0), .init(color: Color(hex: 0x52647A).opacity(1), location: 0.34), .init(color: Color(hex: 0x52647A).opacity(0.88), location: 0.68), .init(color: Color(hex: 0x52647A).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x52647A).opacity(0.39), location: 0), .init(color: Color(hex: 0x52647A).opacity(0.2), location: 0.58), .init(color: Color(hex: 0x52647A).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x52647A).opacity(1), location: 0), .init(color: Color(hex: 0x52647A).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x52647A).opacity(1), location: 0), .init(color: Color(hex: 0x52647A).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0x52647A).opacity(1), location: 0), .init(color: Color(hex: 0x52647A).opacity(1), location: 0.32), .init(color: Color(hex: 0x52647A).opacity(1), location: 0.68), .init(color: Color(hex: 0x52647A).opacity(1), location: 1)]),
    ]
    private static let chinaNight: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0xC4D9EB).opacity(0.72), location: 0), .init(color: Color(hex: 0x739CCB).opacity(0.48), location: 0.5), .init(color: Color(hex: 0x739CCB).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x739CCB).opacity(0.12), location: 0), .init(color: Color(hex: 0xC4D9EB).opacity(1), location: 0.29), .init(color: Color(hex: 0x739CCB).opacity(0.8), location: 0.6), .init(color: Color(hex: 0x739CCB).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x739CCB).opacity(0), location: 0), .init(color: Color(hex: 0x739CCB).opacity(0.86), location: 0.5), .init(color: Color(hex: 0xC4D9EB).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xD1E4FA).opacity(0), location: 0), .init(color: Color(hex: 0xD1E4FA).opacity(1), location: 0.34), .init(color: Color(hex: 0xD1E4FA).opacity(0.88), location: 0.68), .init(color: Color(hex: 0xD1E4FA).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xC4D9EB).opacity(0.39), location: 0), .init(color: Color(hex: 0x739CCB).opacity(0.2), location: 0.58), .init(color: Color(hex: 0x739CCB).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xC4D9EB).opacity(1), location: 0), .init(color: Color(hex: 0xC4D9EB).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xD1E4FA).opacity(1), location: 0), .init(color: Color(hex: 0xD1E4FA).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0xE6FBFF).opacity(1), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(1), location: 0.32), .init(color: Color(hex: 0xE6FBFF).opacity(1), location: 0.68), .init(color: Color(hex: 0xE6FBFF).opacity(1), location: 1)]),
    ]
    private static let chinaReliefNight: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0.72), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(0.48), location: 0.5), .init(color: Color(hex: 0xBACDD2).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0.12), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 0.29), .init(color: Color(hex: 0xBACDD2).opacity(0.8), location: 0.6), .init(color: Color(hex: 0xBACDD2).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(0.86), location: 0.5), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 0.34), .init(color: Color(hex: 0xBACDD2).opacity(0.88), location: 0.68), .init(color: Color(hex: 0xBACDD2).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(0.39), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(0.2), location: 0.58), .init(color: Color(hex: 0xBACDD2).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(1), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(1), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0xBACDD2).opacity(1), location: 0), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 0.32), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 0.68), .init(color: Color(hex: 0xBACDD2).opacity(1), location: 1)]),
    ]
    private static let cinnabarDay: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0xB94A32).opacity(0.72), location: 0), .init(color: Color(hex: 0xCF7964).opacity(0.48), location: 0.5), .init(color: Color(hex: 0xCF7964).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xCF7964).opacity(0.12), location: 0), .init(color: Color(hex: 0xB94A32).opacity(1), location: 0.29), .init(color: Color(hex: 0xCF7964).opacity(0.8), location: 0.6), .init(color: Color(hex: 0xCF7964).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xCF7964).opacity(0), location: 0), .init(color: Color(hex: 0xCF7964).opacity(0.86), location: 0.5), .init(color: Color(hex: 0xB94A32).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xB37A42).opacity(0), location: 0), .init(color: Color(hex: 0xB37A42).opacity(1), location: 0.34), .init(color: Color(hex: 0xB37A42).opacity(0.88), location: 0.68), .init(color: Color(hex: 0xB37A42).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xB94A32).opacity(0.39), location: 0), .init(color: Color(hex: 0xCF7964).opacity(0.2), location: 0.58), .init(color: Color(hex: 0xCF7964).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xB94A32).opacity(1), location: 0), .init(color: Color(hex: 0xB94A32).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFD591).opacity(1), location: 0), .init(color: Color(hex: 0xFFD591).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0xB37A42).opacity(1), location: 0), .init(color: Color(hex: 0xFFF2C0).opacity(1), location: 0.32), .init(color: Color(hex: 0xFFD591).opacity(1), location: 0.68), .init(color: Color(hex: 0xB37A42).opacity(1), location: 1)]),
    ]
    private static let cinnabarReliefDay: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0x745F54).opacity(0.72), location: 0), .init(color: Color(hex: 0x745F54).opacity(0.48), location: 0.5), .init(color: Color(hex: 0x745F54).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x745F54).opacity(0.12), location: 0), .init(color: Color(hex: 0x745F54).opacity(1), location: 0.29), .init(color: Color(hex: 0x745F54).opacity(0.8), location: 0.6), .init(color: Color(hex: 0x745F54).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x745F54).opacity(0), location: 0), .init(color: Color(hex: 0x745F54).opacity(0.86), location: 0.5), .init(color: Color(hex: 0x745F54).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x745F54).opacity(0), location: 0), .init(color: Color(hex: 0x745F54).opacity(1), location: 0.34), .init(color: Color(hex: 0x745F54).opacity(0.88), location: 0.68), .init(color: Color(hex: 0x745F54).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x745F54).opacity(0.39), location: 0), .init(color: Color(hex: 0x745F54).opacity(0.2), location: 0.58), .init(color: Color(hex: 0x745F54).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x745F54).opacity(1), location: 0), .init(color: Color(hex: 0x745F54).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0x745F54).opacity(1), location: 0), .init(color: Color(hex: 0x745F54).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0x745F54).opacity(1), location: 0), .init(color: Color(hex: 0x745F54).opacity(1), location: 0.32), .init(color: Color(hex: 0x745F54).opacity(1), location: 0.68), .init(color: Color(hex: 0x745F54).opacity(1), location: 1)]),
    ]
    private static let cinnabarNight: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0xEFC1A5).opacity(0.72), location: 0), .init(color: Color(hex: 0xCF7964).opacity(0.48), location: 0.5), .init(color: Color(hex: 0xCF7964).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xCF7964).opacity(0.12), location: 0), .init(color: Color(hex: 0xEFC1A5).opacity(1), location: 0.29), .init(color: Color(hex: 0xCF7964).opacity(0.8), location: 0.6), .init(color: Color(hex: 0xCF7964).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xCF7964).opacity(0), location: 0), .init(color: Color(hex: 0xCF7964).opacity(0.86), location: 0.5), .init(color: Color(hex: 0xEFC1A5).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFD591).opacity(0), location: 0), .init(color: Color(hex: 0xFFD591).opacity(1), location: 0.34), .init(color: Color(hex: 0xFFD591).opacity(0.88), location: 0.68), .init(color: Color(hex: 0xFFD591).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xEFC1A5).opacity(0.39), location: 0), .init(color: Color(hex: 0xCF7964).opacity(0.2), location: 0.58), .init(color: Color(hex: 0xCF7964).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xEFC1A5).opacity(1), location: 0), .init(color: Color(hex: 0xEFC1A5).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFD591).opacity(1), location: 0), .init(color: Color(hex: 0xFFD591).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFEAA0).opacity(1), location: 0), .init(color: Color(hex: 0xFFFFD3).opacity(1), location: 0.32), .init(color: Color(hex: 0xFFEAA0).opacity(1), location: 0.68), .init(color: Color(hex: 0xFFEAA0).opacity(1), location: 1)]),
    ]
    private static let cinnabarReliefNight: [Gradient] = [
        Gradient(stops: [.init(color: Color(hex: 0xD6C6BC).opacity(0.72), location: 0), .init(color: Color(hex: 0xD6C6BC).opacity(0.48), location: 0.5), .init(color: Color(hex: 0xD6C6BC).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xD6C6BC).opacity(0.12), location: 0), .init(color: Color(hex: 0xD6C6BC).opacity(1), location: 0.29), .init(color: Color(hex: 0xD6C6BC).opacity(0.8), location: 0.6), .init(color: Color(hex: 0xD6C6BC).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xD6C6BC).opacity(0), location: 0), .init(color: Color(hex: 0xD6C6BC).opacity(0.86), location: 0.5), .init(color: Color(hex: 0xD6C6BC).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xD6C6BC).opacity(0), location: 0), .init(color: Color(hex: 0xD6C6BC).opacity(1), location: 0.34), .init(color: Color(hex: 0xD6C6BC).opacity(0.88), location: 0.68), .init(color: Color(hex: 0xD6C6BC).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xD6C6BC).opacity(0.39), location: 0), .init(color: Color(hex: 0xD6C6BC).opacity(0.2), location: 0.58), .init(color: Color(hex: 0xD6C6BC).opacity(0), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xD6C6BC).opacity(1), location: 0), .init(color: Color(hex: 0xD6C6BC).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xD6C6BC).opacity(1), location: 0), .init(color: Color(hex: 0xD6C6BC).opacity(1), location: 1)]),
        Gradient(stops: [.init(color: Color(hex: 0xFFFFFF).opacity(0.22), location: 0), .init(color: Color(hex: 0xFFFFFF).opacity(0), location: 0.38), .init(color: Color(hex: 0x021A33).opacity(0.18), location: 0.9)]),
        Gradient(stops: [.init(color: Color(hex: 0xD6C6BC).opacity(1), location: 0), .init(color: Color(hex: 0xD6C6BC).opacity(1), location: 0.32), .init(color: Color(hex: 0xD6C6BC).opacity(1), location: 0.68), .init(color: Color(hex: 0xD6C6BC).opacity(1), location: 1)]),
    ]
    static let day: [Gradient] = goldDay
    static let night: [Gradient] = goldNight
    static func ramps(palette: CloudPalette, finish: CloudFinish = .paint, dark: Bool) -> [Gradient] {
        let relief = finish == .relief
        switch palette {
        case .gold: return relief ? (dark ? goldReliefNight : goldReliefDay) : (dark ? goldNight : goldDay)
        case .china: return relief ? (dark ? chinaReliefNight : chinaReliefDay) : (dark ? chinaNight : chinaDay)
        case .cinnabar: return relief ? (dark ? cinnabarReliefNight : cinnabarReliefDay) : (dark ? cinnabarNight : cinnabarDay)
        }
    }
    static let ripple: [CGFloat] = [1.2912, 2.2506, 3.0911, 3.7898, 4.3317, 4.7111, 4.931, 5.0026, 4.9438, 4.7779, 4.5316, 4.2328, 3.9088, 3.5837, 3.2775, 3.0044, 2.7717, 2.5799, 2.4229, 2.2884, 2.1596, 2.0162, 1.8371, 1.6014, 1.2912, 0.8931, 0.3994, -0.1901, -0.8683, -1.62, -2.4229, -3.2483, -4.0629, -4.8305, -5.514, -6.0782, -6.4912, -6.7273, -6.7681, -6.604, -6.235, -5.671, -4.931, -4.0427, -3.0404, -1.9637, -0.8546, 0.2439]
    static let finial = [
        CloudStroke(.foil, 1, 0, 0, [127, 11, 136, 11, 143, 18, 143, 27, 143, 36, 136, 43, 127, 43, 118, 43, 111, 36, 111, 27, 111, 18, 118, 11, 127, 11]),
        CloudStroke(.wash, 1, 0, 0, [1, 58, 42, 60, 45, 27, 77, 37, 89, 8, 130, 13, 132, 39, 121, 51, 85, 67, 49, 55]),
        CloudStroke(.thread, 1, 2.1, 0, [1, 58, 42, 60, 45, 27, 77, 37, 89, 8, 130, 13, 132, 39, 134, 55, 109, 60, 106, 46, 104, 36, 118, 34, 117, 43]),
        CloudStroke(.thread, 1, 1.4, 0, [46, 54, 69, 38, 86, 61, 105, 32, 84, 66, 67, 40, 46, 54]),
        CloudStroke(.thread, 1, 1.4, 0, [87, 56, 129, 71, 139, 31, 176, 38]),
        CloudStroke(.gold, 1, 2.2, 0, [23, 66, 68, 42, 109, 80, 165, 27]),
    ]
    static let brocade = [
        CloudStroke(.wash, 1, 0, 0, [16, 96, 20, 39, 67, 16, 105, 22, 129, 26, 134, 57, 113, 59, 133, 46, 88, 34, 72, 58, 61, 74, 29, 75, 16, 96]),
        CloudStroke(.tip, 1, 1.3, 0, [15, 112, 16, 60, 78, 80, 90, 48, 100, 23, 130, 35, 123, 51, 117, 65, 97, 53, 108, 45]),
        CloudStroke(.ink, 1, 0.94, 0, [16, 96, 27, 50, 39, 73, 48, 45, 54, 27, 75, 34, 82, 37, 99, 3, 164, 27, 143, 72]),
        CloudStroke(.gold, 1, 1.3, 0, [23, 123, 13, 37, 95, 7, 140, 28]),
    ]
    static let riverHead = [
        CloudStroke(.wash, 0.65, 0, 0, [-60, 25, 69, 92, 82, 22, 169, 54, 226, 75, 256, 14, 358, 39, 274, 35, 221, 107, 158, 67, 100, 30, 53, 107, -60, 25]),
        CloudStroke(.ink, 0.92, 0, 0, [-40, 44, 99, 109, 130, -2, 211, 53, 268, 92, 292, 32, 390, 40, 290, 39, 268, 94, 209, 56, 130, 5, 99, 112, -40, 44]),
    ]
    static let riverTail = [
        CloudStroke(.tip, 1, 1.2, 0.5, [-39, 56, 63, 93, 83, 49, 127, 55, 196, 65, 213, 23, 239, 25, 261, 27, 256, 50, 243, 48, 236, 47, 236, 38, 242, 39]),
        CloudStroke(.gold, 1, 1.45, 1.45, [-24, 61, 79, 9, 182, 103, 260, 54, 301, 28, 351, 29, 382, 48]),
    ]
    static let crown = [
        CloudStroke(.wash, 0.63, 0, 0, [443, 78, 335, 99, 372, 198, 247, 212, 395, 208, 371, 110, 443, 78]),
        CloudStroke(.tip, 1, 1.3, 0.3, [216, 241, 343, 247, 288, 154, 346, 152, 384, 151, 383, 200, 356, 199, 336, 197, 337, 174, 350, 174, 357, 174, 358, 181, 354, 183]),
        CloudStroke(.ink, 0.86, 0, 0, [254, 215, 352, 228, 380, 136, 418, 128, 380, 143, 349, 231, 254, 215]),
        CloudStroke(.gold, 1, 1, 1.1, [235, 223, 315, 231, 349, 186, 359, 147, 370, 103, 391, 104, 463, 66]),
    ]
    static let curl = [
        CloudStroke(.wash, 0.51, 0, 0.9, [-72, 51, 7, 103, 31, 48, 77, 57, 43, 58, 18, 97, -72, 51]),
        CloudStroke(.wash, 0.85, 0, 0, [-39, 112, 4, 110, 13, 59, 65, 65, 108, 70, 95, 40, 130, 47, 109, 49, 124, 77, 74, 82, 16, 88, 39, 123, -39, 112]),
        CloudStroke(.ink, 1, 1.15, 0, [-19, 91, 17, 94, 13, 48, 50, 58, 54, 43, 72, 38, 84, 49, 97, 29, 126, 33, 132, 48, 162, 37, 165, 70, 149, 75, 134, 80, 131, 61, 143, 62]),
        CloudStroke(.tip, 1, 1.28, 0, [-22, 98, 18, 102, 21, 50, 65, 65, 96, 75, 100, 40, 125, 47, 151, 55, 129, 87, 113, 71, 107, 63, 116, 54, 122, 60, 124, 62, 121, 65, 120, 64]),
        CloudStroke(.ink, 1, 0.86, 0, [18, 85, 37, 65, 65, 85, 92, 62, 126, 29, 142, 62, 125, 71]),
        CloudStroke(.ink, 0.83, 0, 0, [-32, 105, 7, 117, 21, 66, 69, 72, 92, 75, 92, 51, 112, 49, 94, 53, 96, 78, 69, 76, 18, 71, 12, 121, -32, 105]),
        CloudStroke(.ink, 1, 0.88, 0.3, [-32, 105, 9, 114, 47, 66, 90, 87, 115, 99, 147, 73, 160, 80]),
    ]
    static let trail = [
        CloudStroke(.wash, 0.74, 0, 0.84, [-48, 83, 29, 64, 79, 139, 176, 78, 253, 30, 328, 109, 403, 10, 330, 131, 235, 55, 185, 94, 103, 149, 18, 82, -48, 83]),
        CloudStroke(.ink, 1, 0, 0.84, [31, 94, 121, 151, 178, 40, 247, 58, 310, 74, 356, 64, 404, 10, 356, 68, 312, 74, 245, 61, 175, 47, 122, 153, 31, 94]),
        CloudStroke(.ink, 1, 0.79, 0.93, [50, 116, 165, 130, 164, 38, 254, 55, 312, 66, 351, 54, 385, 36]),
        CloudStroke(.gold, 1, 1.14, 1.63, [-31, 108, 79, 45, 97, 157, 201, 85, 252, 49, 309, 103, 375, 46]),
        CloudStroke(.gold, 1, 0.69, 1.74, [3, 99, 69, 73, 93, 127, 166, 105]),
    ]
}

enum CloudFeedback {
    static let pageShift = 6
    static let tabMs = 285
    static let sliderStepMs = 34
    static let sliderTravelMs = 215
    static let pinMs = 170
    static let seatMs = 470
    static let cutDelayMs = 114
    static let cutStepMs = 37
    static let cutPeakMs = 62
    static let cutEndMs = 241
    static let glazeMs = 396
    static let finishMs = 760
    static let plateMs = 140
    static let plateShift = 4
    static let cardLagMs = 1820
    static let gustPercent = 78
    static let tailMs = 128
    static let quietPercent = 54
    static let handoffMs = 180
    static let riseMs = 112
    static let focusMs = 96
    static let skeletonMs = 2450
    static let edgeWidth = 12
    static let inkMs = 210
    static let selectionStepMs = 18
}

enum CloudCards {
    static let drift: Double = 13
    static let sway: Double = 9
    static let shine: Double = 3.5
    static let shineB: Double = 4.2
    static let shineC: Double = 6
    static let trace: Double = 4.8
    static let swayLead: Double = 3
    static let shineLead: Double = 1.1
    static let shineLeadB: Double = 2.3
    static let shineLeadC: Double = 4.1
    static let cycle: Double = 336
    private static let goldDyesDay: [Color] = [Color(hex: 0x275C69), Color(hex: 0x5C8B92), Color(hex: 0xB18950), Color(hex: 0xEFCB8B), Color(hex: 0x112E45), Color(hex: 0x275C69), Color(hex: 0xB2CBC9), Color(hex: 0xF9F6E8), Color(hex: 0xAD874D), Color(hex: 0xFFDDA2), Color(hex: 0x8F6E3E), Color(hex: 0xF3F6F3), Color(hex: 0xFFFFFF), Color(hex: 0x5C7074), Color(hex: 0xFFF4C9), Color(hex: 0xB0C4C3), Color(hex: 0xFFFFFC), Color(hex: 0xD8E5E3)]
    private static let goldDyesNight: [Color] = [Color(hex: 0xC4DFDD), Color(hex: 0x6599A1), Color(hex: 0xFFDF99), Color(hex: 0xFFDF99), Color(hex: 0x13334C), Color(hex: 0x2B6574), Color(hex: 0xC4DFDD), Color(hex: 0xFFFFFF), Color(hex: 0xBE9455), Color(hex: 0xFFF3B2), Color(hex: 0xFFDF99), Color(hex: 0x1D3037), Color(hex: 0x4F6A6F), Color(hex: 0xCDE2E7), Color(hex: 0xFFFFDD), Color(hex: 0x355057), Color(hex: 0x334C56), Color(hex: 0x2D474E)]
    private static let chinaDyesDay: [Color] = [Color(hex: 0x3B6CAB), Color(hex: 0x739CCB), Color(hex: 0x547FB3), Color(hex: 0xD1E4FA), Color(hex: 0x15396E), Color(hex: 0x3B6CAB), Color(hex: 0xC4D9EB), Color(hex: 0xF8FBFF), Color(hex: 0x416DA1), Color(hex: 0xE3F2FF), Color(hex: 0x3D689A), Color(hex: 0xEAF0F6), Color(hex: 0xFFFFFF), Color(hex: 0x52647A), Color(hex: 0xFFFFFF), Color(hex: 0xB5CBE2), Color(hex: 0xFCFDFF), Color(hex: 0xDAE7F2)]
    private static let chinaDyesNight: [Color] = [Color(hex: 0xD8EFFF), Color(hex: 0x7FACDF), Color(hex: 0xE6FBFF), Color(hex: 0xE6FBFF), Color(hex: 0x173F79), Color(hex: 0x4177BC), Color(hex: 0xD8EFFF), Color(hex: 0xFFFFFF), Color(hex: 0x4878B1), Color(hex: 0xFAFFFF), Color(hex: 0xE6FBFF), Color(hex: 0x1C2B40), Color(hex: 0x405A7C), Color(hex: 0xCDE2E7), Color(hex: 0xFFFFFF), Color(hex: 0x334B6B), Color(hex: 0x31455F), Color(hex: 0x304765)]
    private static let cinnabarDyesDay: [Color] = [Color(hex: 0xB94A32), Color(hex: 0xCF7964), Color(hex: 0xB37A42), Color(hex: 0xFFD591), Color(hex: 0x752C24), Color(hex: 0xB94A32), Color(hex: 0xEFC1A5), Color(hex: 0xFFF8EA), Color(hex: 0xA05E40), Color(hex: 0xFFDB98), Color(hex: 0xA05439), Color(hex: 0xF6EFE6), Color(hex: 0xFFFFFF), Color(hex: 0x745F54), Color(hex: 0xFFF2C0), Color(hex: 0xE4B8AA), Color(hex: 0xFFFAF2), Color(hex: 0xF3DCCB)]
    private static let cinnabarDyesNight: [Color] = [Color(hex: 0xFFD4B6), Color(hex: 0xE4856E), Color(hex: 0xFFEAA0), Color(hex: 0xFFEAA0), Color(hex: 0x813028), Color(hex: 0xCC5137), Color(hex: 0xFFD4B6), Color(hex: 0xFFFFFF), Color(hex: 0xB06746), Color(hex: 0xFFF1A7), Color(hex: 0xFFEAA0), Color(hex: 0x352927), Color(hex: 0x8F6A60), Color(hex: 0xEBDACF), Color(hex: 0xFFFFD3), Color(hex: 0x5B3E36), Color(hex: 0x4A3A37), Color(hex: 0x563932)]
    static func color(_ dye: CloudDye, palette: CloudPalette = .gold, dark: Bool) -> Color {
        switch palette {
        case .gold: return (dark ? goldDyesNight : goldDyesDay)[dye.rawValue]
        case .china: return (dark ? chinaDyesNight : chinaDyesDay)[dye.rawValue]
        case .cinnabar: return (dark ? cinnabarDyesNight : cinnabarDyesDay)[dye.rawValue]
        }
    }
    static let rim = (day: Color(hex: 0xFFDDA2), night: Color(hex: 0xFFF3B2))
    static let foil = (day: Color(hex: 0xEFCB8B), night: Color(hex: 0xFFDF99))
    static let glint = (day: Color(hex: 0xFFF4C9), night: Color(hex: 0xFFFFDD))
    private static let bank = [
        CloudCardLine(2.8,
            [-12, 212, 27, 230, 48, 198, 83, 199, 63, 194, 66, 166, 90, 164, 93, 145, 125, 134, 145, 149, 157, 128, 191, 125, 210, 139, 221, 126, 243, 125, 256, 130, 280, 140, 307, 119, 295, 98, 289, 85, 268, 87, 268, 98, 268, 111, 286, 106, 281, 98, 299, 108, 275, 126, 259, 115, 239, 102, 250, 71, 277, 65, 279, 42, 306, 28, 325, 40, 336, 2, 381, -5, 405, 19, 428, 0, 472, 15, 473, 40, 500, 20, 518, 33, 533, 43, 533, 43, 539, 266, 539, 266, 539, 266, -12, 266, -12, 266]
        ),
        CloudCardLine(1.45,
            [23, 218, 60, 221, 55, 207, 105, 205, 178, 202, 169, 164, 143, 162, 112, 158, 110, 190, 135, 188, 144, 187, 144, 173, 136, 179],
            [82, 193, 75, 188, 77, 171, 98, 170, 101, 151, 128, 143, 146, 158, 149, 156, 176, 128, 204, 143, 238, 161, 263, 124, 291, 142, 332, 169, 353, 128, 337, 104, 328, 90, 330, 66, 355, 62, 381, 57, 391, 86, 375, 95, 365, 101, 354, 95, 356, 85, 358, 77, 366, 79, 365, 84],
            [252, 99, 247, 74, 291, 57, 309, 84, 315, 93, 313, 110, 302, 120, 257, 157, 214, 107, 182, 177, 158, 228, 89, 214, 69, 222],
            [40, 222, 123, 211, 137, 229, 185, 194, 209, 177, 234, 192, 256, 184, 278, 175, 274, 151, 258, 151, 243, 151, 241, 168, 253, 165],
            [255, 112, 241, 95, 262, 65, 287, 78, 317, 93, 293, 133, 258, 125],
            [261, 111, 239, 95, 275, 65, 295, 89],
            [102, 202, 71, 194, 95, 157, 117, 172, 87, 178, 105, 202, 129, 193, 137, 198, 161, 187, 151, 173],
            [106, 161, 129, 148, 165, 159, 170, 178, 174, 193, 140, 215, 100, 212],
            [168, 163, 200, 169, 211, 150, 188, 145, 170, 142, 161, 154, 172, 157],
            [182, 186, 192, 153, 214, 151, 230, 157, 254, 167, 231, 191, 218, 186, 204, 182, 208, 166, 218, 169, 224, 171, 219, 176, 216, 173],
            [199, 190, 179, 163, 229, 149, 227, 173],
            [198, 197, 219, 187, 235, 205, 256, 194, 293, 177, 271, 141, 262, 146],
            [272, 185, 290, 152, 303, 201, 340, 175, 367, 154, 337, 119, 361, 109, 388, 121, 409, 91, 396, 67, 373, 27, 299, 60, 322, 97, 337, 122, 306, 139, 292, 139],
            [281, 63, 298, 19, 339, 69, 347, 35, 357, 5, 395, 14, 399, 29, 413, 19, 437, 16, 452, 31],
            [323, 47, 335.67, 37.67, 345.67, 37.67, 353, 47, 372.33, 35.67, 388.67, 38.33, 402, 55, 427, 29, 472, 33, 483, 64],
            [291, 56, 319, 50, 317, 65, 311, 72, 299, 83, 339, 104, 320, 125],
            [301, 62, 307, 65.33, 308, 69.33, 304, 74],
            [301, 137, 385, 109, 275, 88, 342, 62],
            [349, 77, 327, 111, 395, 114, 386, 79],
            [351, 83, 351.67, 70.33, 357.33, 66, 368, 70, 378.67, 74, 379.67, 80.67, 371, 90],
            [344, 101, 363, 138, 424, 100, 399, 63, 387, 45, 367, 45, 357, 50],
            [351, 40, 383, 59, 373, 5, 407, 32, 428, 18, 443, 39, 459, 37],
            [304, 151, 326, 165, 357, 147, 347, 121],
            [285, 169, 348, 195, 345, 149, 380, 146, 427, 141, 439, 171, 465, 157],
            [385, 120, 415, 115, 417, 55, 455, 61, 490, 67, 487, 111, 453, 108, 436, 107, 433, 89, 444, 82, 457, 74, 468, 87, 457, 92],
            [418, 39, 430, 42, 422, 62, 401, 63],
            [366, 140, 417, 124, 419, 65, 452, 68, 479, 70, 480, 107, 453, 102, 432, 98, 450, 81, 455, 88],
            [368, 150, 393.33, 124, 414, 116.33, 430, 127, 444, 135, 458, 133, 472, 121],
            [394, 151, 430, 143, 476, 129, 482, 142],
            [278, 188, 304, 212, 324, 186, 363, 176, 394, 168, 412, 180, 423, 198, 431, 211, 422, 229, 401, 227, 387.67, 224.33, 382.33, 218.33, 385, 209],
            [90, 231, 127.33, 221, 161.33, 218, 192, 222, 234, 233, 229, 197, 292, 209],
            [345, 29, 360.33, 11, 376.67, 6.33, 394, 15]
        ),
    ]
    private static let wisp = [
        CloudCardLine(1.6,
            [0, 60, 42, 59, 49, 36, 87, 45, 104, 50, 126, 47, 135, 32, 127, 14, 145, 4, 158, 12, 167, -2, 194, -3, 200, 14, 221, 9, 230, 28, 218, 41, 230, 53, 213, 69, 196, 60, 187, 73, 168, 74, 156, 64, 145, 68, 137, 65, 130, 61, 101, 59, 96, 76, 68, 72, 94, 69, 91, 57, 105, 58, 62, 48, 42, 74, 0, 60]
        ),
        CloudCardLine(2.1,
            [7, 61, 54, 61, 46, 39, 99, 51, 134, 58, 143, 22, 162, 25, 185, 28, 171, 53, 160, 46, 156, 43, 159, 38, 162, 41],
            [200, 14, 186, 14, 179, 32, 188, 43, 195, 52, 205, 44, 203, 36, 202, 32, 196, 33, 198, 36],
            [143, 33, 137, 20.33, 140.67, 16, 154, 20, 160.67, 20.67, 166.67, 18.33, 172, 13, 180, 7, 186.67, 7.67, 192, 15]
        ),
        CloudCardLine(1.15,
            [46, 59, 89, 45, 96, 62, 125, 53, 141, 48, 152, 19, 166, 33, 172, 39, 163, 45, 164, 38],
            [99, 62, 113, 54, 133, 65, 149, 37, 145, 54, 165, 61, 176, 45, 190, 23, 158, 15, 152, 26],
            [135, 55, 141.67, 47.67, 148, 47.33, 154, 54, 166.67, 61.33, 176.67, 57.33, 184, 42, 184, 54.67, 191.33, 59, 206, 55],
            [158, 60, 171.33, 64, 180.67, 61.67, 186, 53],
            [205, 51, 225, 40, 211, 21, 201, 22, 188, 22, 186, 39, 195, 40],
            [99, 64, 116, 54, 134, 65, 141, 55],
            [175, 18, 179.67, 12.67, 183.67, 12.33, 187, 17]
        ),
    ]
    private static let plume = [
        CloudCardLine(2,
            [-3, 115, 48, 108, 46, 74, 100, 85, 127, 91, 136, 82, 142, 73, 118, 84, 94, 68, 77, 80, 93, 58, 112, 70, 122, 57, 116, 39, 134, 22, 155, 27, 166, 2, 205, -4, 224, 14, 248, 6, 271, 17, 276, 37, 300, 32, 318, 51, 313, 70, 341, 77, 345, 106, 326, 118, 311, 128, 302, 119, 286, 128, 274, 144, 245, 143, 231, 131, 203, 149, 168, 139, 166, 118, 134, 127, 115, 97, 81, 110, 71, 114, 63, 120, 48, 119, 65, 116, 62, 106, 80, 102, 50, 102, 39, 122, -3, 115]
        ),
        CloudCardLine(2.2,
            [29, 110, 65, 99, 62, 82, 113, 91, 150, 98, 166, 64, 185, 54, 211, 39, 239, 49, 242, 72, 245, 99, 213, 112, 198, 97, 188, 88, 192, 72, 205, 70, 214, 68, 221, 78, 214, 83],
            [125, 53, 125, 42, 133, 34, 143, 37, 143, 43, 147, 46, 154, 46, 171, 46, 173, 11, 210, 25],
            [264, 60, 277, 39, 302, 42, 305, 63, 310, 91, 275, 100, 267, 82, 261, 70, 274, 61, 281, 68, 284, 71, 281, 76, 278, 74],
            [173, 119, 180, 113, 171, 106, 162, 110, 150, 116, 141, 109, 132, 107],
            [242, 131, 263, 140, 277, 127, 276, 116, 295, 123, 301, 109, 311, 112, 322, 114, 329, 102, 321, 94]
        ),
        CloudCardLine(1.35,
            [32, 112, 61, 105, 73, 88, 108, 96, 156, 108, 166, 70, 188, 59, 209, 47, 233, 55, 236, 72, 241, 93, 216, 106, 202, 94, 194, 87, 198, 76, 205, 75, 211, 74, 211, 79, 208, 80],
            [67, 99, 93, 91, 113, 106, 130, 103, 163, 97, 172, 68, 193, 63, 219, 54, 238, 78, 219, 90, 210, 96, 199, 85, 209, 84],
            [140, 107, 181, 104, 170, 72, 197, 68],
            [190, 78, 180, 89, 193, 110, 212, 111, 244, 114, 257, 75, 239, 57, 226, 43, 236, 28, 253, 34, 261, 37, 261, 46, 256, 48, 249, 50, 246, 43, 251, 42],
            [223, 42, 219, 31, 240, 18, 254, 28, 266, 36, 271, 50, 259, 55, 248, 59, 239, 46, 244, 40],
            [188, 92, 190, 111, 221, 125, 239, 107, 251, 95, 254, 82, 253, 69, 254, 60, 262, 63, 267, 59],
            [310, 74, 314, 105, 273, 113, 261, 84, 263, 108, 294, 112, 306, 99, 314, 90, 326, 94, 323, 101],
            [284, 104, 288, 118, 261, 119, 253, 105, 254, 129, 218, 139, 198, 126, 184, 118, 185, 100, 169, 100],
            [181, 106, 189, 130, 210, 135, 229, 129],
            [83, 109, 105, 98, 121, 111, 139, 114],
            [126, 59, 136, 68, 154, 66, 167, 52, 179, 37, 191, 29, 213, 36],
            [136, 58, 153, 68, 178, 38, 185, 33, 202, 20, 216, 39, 233, 23, 244, 13, 263, 23, 268, 36],
            [160, 27, 169, 8, 203, 3, 218, 17],
            [158, 34, 171, 17, 184, 11, 203, 14]
        ),
        CloudCardLine(0.9,
            [92, 73, 107, 66, 136, 85, 157, 62],
            [99, 70, 113, 67, 124, 76, 143, 68],
            [141, 32, 121, 39, 126, 55, 139, 56, 151, 57, 157, 50, 163, 45],
            [147, 53, 130, 56, 129, 38, 139, 40],
            [164, 60, 178, 48, 191, 35, 215, 41],
            [179, 53, 190, 41, 207, 41, 216, 44],
            [238, 20, 227, 20, 220, 28, 211, 25],
            [174, 96, 195, 96, 190, 130, 218, 128],
            [185, 100, 197, 106, 200, 120, 216, 120, 241, 119, 248, 96, 254, 86],
            [193, 111, 212, 143, 247, 116, 259, 99],
            [282, 62, 275, 57, 261, 65, 262, 76, 263, 97, 294, 102, 305, 84],
            [252, 56, 257, 77, 287, 29, 298, 58],
            [227, 41, 234, 48, 241, 40, 239, 32],
            [251, 125, 259, 113, 266, 132, 273, 121]
        ),
        CloudCardLine(0,
            [65, 94, 108, 71, 143, 121, 185, 54, 149, 124, 102, 76, 65, 94],
            [220, 101, 184, 112, 183, 69, 207, 70, 188, 74, 190, 108, 220, 101],
            [120, 57, 128.67, 69.67, 138.67, 72.33, 150, 65, 127.33, 81.67, 106, 84, 86, 72, 102, 71.33, 113.33, 66.33, 120, 57],
            [265, 86, 272.33, 92, 280, 95, 288, 95, 277.33, 99, 269.67, 96, 265, 86]
        ),
    ]
    private static let relief = [
        CloudCardLine(1.1,
            [-12, 122, 52, 129, 47, 97, 90, 104, 134, 111, 115, 75, 137, 69, 153, 64, 162, 84, 147, 87, 142, 88, 139, 83, 142, 80],
            [18, 125, 56, 124, 53, 101, 86, 112, 124, 125, 125, 100, 146, 97, 182, 91, 186, 55, 164, 44, 172, 25, 198, 27, 209, 41],
            [63, 101, 84, 96, 95, 103, 107, 90, 88, 82, 96, 62, 110, 61, 111, 41, 138, 33, 150, 44, 146, 19, 181, 3, 201, 20, 211.67, 9.33, 225.67, 8.67, 243, 18],
            [92, 99, 58, 109, 58, 81, 83, 77, 84, 56, 96, 54, 107, 57],
            [63, 94, 41, 102, 26, 93, 10, 103],
            [70, 88, 45, 97, 42, 81, 24, 99],
            [16, 113, 48, 98, 70, 121, 78, 86, 81, 72, 90, 97, 89, 97],
            [102, 87, 103, 63, 120, 51, 142, 53, 176, 55, 181, 93, 155, 99, 130, 105, 155, 124, 177, 110, 188, 104, 179, 84, 197, 83],
            [109, 86, 108, 72, 126, 56, 144, 60, 169, 65, 167, 89, 152, 91],
            [105, 95, 119, 94, 117, 64, 142, 65],
            [154, 36, 174, 9, 204, 23, 199, 50, 192, 81, 175, 58, 182, 48, 185.33, 43.33, 188.67, 42.67, 192, 46],
            [202, 22, 225, 36, 211, 68, 194, 70, 169.33, 73.33, 164.67, 86, 180, 108],
            [144, 102, 96, 135, 168, 140, 185, 115, 191, 104.33, 198.33, 98.67, 207, 98],
            [62, 118, 87, 109, 102, 139, 130, 112],
            [100, 118, 141, 124, 118, 154, 171, 145],
            [34, 133, 85, 115, 96, 148, 135, 135]
        ),
    ]
    private static let river = [
        CloudCardLine(1.05,
            [-3, 117, 54, 110, 50, 79, 97, 86, 129, 91, 138, 47, 164, 46, 181, 45, 187, 63, 178, 71, 167, 81, 158, 70, 166, 65]
        ),
    ]
    private static let sparkA = [
        CloudCardLine(0,
            [59.1, 30.6, 59.1, 30.6, 59.6, 30.1, 59.6, 30.1, 59.6, 30.1, 60.2, 30.6, 60.2, 30.6, 60.2, 30.6, 59.7, 31, 59.7, 31],
            [171.1, 57.6, 171.1, 57.6, 172.3, 57.1, 172.3, 57.1, 172.3, 57.1, 172.9, 58.3, 172.9, 58.3, 172.9, 58.3, 171.7, 58.7, 171.7, 58.7],
            alpha: 0.4
        ),
        CloudCardLine(0,
            [114.2, 37.4, 114.2, 37.4, 116.1, 36.9, 116.1, 36.9, 116.1, 36.9, 116.7, 38.8, 116.7, 38.8, 116.7, 38.8, 114.8, 39.2, 114.8, 39.2],
            [119.5, 28.1, 119.5, 28.1, 120.5, 27.6, 120.5, 27.6, 120.5, 27.6, 121.1, 28.6, 121.1, 28.6, 121.1, 28.6, 120.1, 29, 120.1, 29],
            [167.1, 100, 167.1, 100, 168.1, 99.5, 168.1, 99.5, 168.1, 99.5, 168.7, 100.5, 168.7, 100.5, 168.7, 100.5, 167.7, 100.9, 167.7, 100.9],
            [78.2, 74, 78.2, 74, 78.6, 73.5, 78.6, 73.5, 78.6, 73.5, 79.2, 73.9, 79.2, 73.9, 79.2, 73.9, 78.8, 74.3, 78.8, 74.3],
            [141, 22.1, 141, 22.1, 141.3, 21.6, 141.3, 21.6, 141.3, 21.6, 141.9, 21.9, 141.9, 21.9, 141.9, 21.9, 141.6, 22.3, 141.6, 22.3],
            alpha: 0.8
        ),
        CloudCardLine(0,
            [163.2, 62.6, 163.2, 62.6, 163.6, 62.1, 163.6, 62.1, 163.6, 62.1, 164.2, 62.5, 164.2, 62.5, 164.2, 62.5, 163.8, 62.9, 163.8, 62.9],
            [104.6, 44.3, 104.6, 44.3, 104.9, 43.8, 104.9, 43.8, 104.9, 43.8, 105.5, 44.1, 105.5, 44.1, 105.5, 44.1, 105.2, 44.5, 105.2, 44.5],
            alpha: 0.3
        ),
        CloudCardLine(0,
            [83.9, 72.1, 83.9, 72.1, 84.2, 71.6, 84.2, 71.6, 84.2, 71.6, 84.8, 71.9, 84.8, 71.9, 84.8, 71.9, 84.5, 72.3, 84.5, 72.3],
            [161.2, 80.1, 161.2, 80.1, 161.7, 79.6, 161.7, 79.6, 161.7, 79.6, 162.3, 80.1, 162.3, 80.1, 162.3, 80.1, 161.8, 80.5, 161.8, 80.5],
            alpha: 0.7
        ),
        CloudCardLine(0,
            [70, 34.7, 70, 34.7, 70.5, 34.2, 70.5, 34.2, 70.5, 34.2, 71.1, 34.7, 71.1, 34.7, 71.1, 34.7, 70.6, 35.1, 70.6, 35.1],
            [79.8, 95.1, 79.8, 95.1, 81.6, 94.6, 81.6, 94.6, 81.6, 94.6, 82.2, 96.4, 82.2, 96.4, 82.2, 96.4, 80.4, 96.8, 80.4, 96.8],
            [139.9, 99.8, 139.9, 99.8, 140.2, 99.3, 140.2, 99.3, 140.2, 99.3, 140.8, 99.6, 140.8, 99.6, 140.8, 99.6, 140.5, 100, 140.5, 100],
            alpha: 0.9
        ),
        CloudCardLine(0,
            [87.1, 57.4, 87.1, 57.4, 87.6, 56.9, 87.6, 56.9, 87.6, 56.9, 88.2, 57.4, 88.2, 57.4, 88.2, 57.4, 87.7, 57.8, 87.7, 57.8],
            [98, 74.5, 98, 74.5, 98.4, 74, 98.4, 74, 98.4, 74, 99, 74.4, 99, 74.4, 99, 74.4, 98.6, 74.8, 98.6, 74.8],
            alpha: 0.5
        ),
        CloudCardLine(0,
            [116.1, 73.6, 116.1, 73.6, 116.4, 73.1, 116.4, 73.1, 116.4, 73.1, 117, 73.4, 117, 73.4, 117, 73.4, 116.7, 73.8, 116.7, 73.8],
            alpha: 1
        ),
        CloudCardLine(0,
            [79.8, 85.6, 79.8, 85.6, 80.1, 85.1, 80.1, 85.1, 80.1, 85.1, 80.7, 85.4, 80.7, 85.4, 80.7, 85.4, 80.4, 85.8, 80.4, 85.8],
            [88.1, 40.3, 88.1, 40.3, 88.6, 39.8, 88.6, 39.8, 88.6, 39.8, 89.2, 40.3, 89.2, 40.3, 89.2, 40.3, 88.7, 40.7, 88.7, 40.7],
            alpha: 0.6
        ),
    ]
    private static let sparkB = [
        CloudCardLine(0,
            [60.8, 34.3, 60.8, 34.3, 61.2, 33.8, 61.2, 33.8, 61.2, 33.8, 61.8, 34.2, 61.8, 34.2, 61.8, 34.2, 61.4, 34.6, 61.4, 34.6],
            [61.7, 102.6, 61.7, 102.6, 62.2, 102.1, 62.2, 102.1, 62.2, 102.1, 62.8, 102.6, 62.8, 102.6, 62.8, 102.6, 62.3, 103, 62.3, 103],
            alpha: 0.6
        ),
        CloudCardLine(0,
            [150.7, 82.2, 150.7, 82.2, 151, 81.7, 151, 81.7, 151, 81.7, 151.6, 82, 151.6, 82, 151.6, 82, 151.3, 82.4, 151.3, 82.4],
            [92.4, 65.3, 92.4, 65.3, 93.4, 64.8, 93.4, 64.8, 93.4, 64.8, 94, 65.8, 94, 65.8, 94, 65.8, 93, 66.2, 93, 66.2],
            [117.1, 47.8, 117.1, 47.8, 117.4, 47.3, 117.4, 47.3, 117.4, 47.3, 118, 47.6, 118, 47.6, 118, 47.6, 117.7, 48, 117.7, 48],
            alpha: 0.3
        ),
        CloudCardLine(0,
            [148.5, 55.5, 148.5, 55.5, 149, 55, 149, 55, 149, 55, 149.6, 55.5, 149.6, 55.5, 149.6, 55.5, 149.1, 55.9, 149.1, 55.9],
            [166.7, 46.8, 166.7, 46.8, 167, 46.3, 167, 46.3, 167, 46.3, 167.6, 46.6, 167.6, 46.6, 167.6, 46.6, 167.3, 47, 167.3, 47],
            [153.8, 59.9, 153.8, 59.9, 154.3, 59.4, 154.3, 59.4, 154.3, 59.4, 154.9, 59.9, 154.9, 59.9, 154.9, 59.9, 154.4, 60.3, 154.4, 60.3],
            [112.1, 26.1, 112.1, 26.1, 112.5, 25.6, 112.5, 25.6, 112.5, 25.6, 113.1, 26, 113.1, 26, 113.1, 26, 112.7, 26.4, 112.7, 26.4],
            [83.1, 102.2, 83.1, 102.2, 83.9, 101.7, 83.9, 101.7, 83.9, 101.7, 84.5, 102.5, 84.5, 102.5, 84.5, 102.5, 83.7, 102.9, 83.7, 102.9],
            alpha: 0.5
        ),
        CloudCardLine(0,
            [129.1, 73.7, 129.1, 73.7, 129.4, 73.2, 129.4, 73.2, 129.4, 73.2, 130, 73.5, 130, 73.5, 130, 73.5, 129.7, 73.9, 129.7, 73.9],
            [123.7, 40, 123.7, 40, 124.1, 39.5, 124.1, 39.5, 124.1, 39.5, 124.7, 39.9, 124.7, 39.9, 124.7, 39.9, 124.3, 40.3, 124.3, 40.3],
            alpha: 0.9
        ),
        CloudCardLine(0,
            [175.9, 85.6, 175.9, 85.6, 176.3, 85.1, 176.3, 85.1, 176.3, 85.1, 176.9, 85.5, 176.9, 85.5, 176.9, 85.5, 176.5, 85.9, 176.5, 85.9],
            alpha: 0.4
        ),
        CloudCardLine(0,
            [179.1, 70.7, 179.1, 70.7, 179.4, 70.2, 179.4, 70.2, 179.4, 70.2, 180, 70.5, 180, 70.5, 180, 70.5, 179.7, 70.9, 179.7, 70.9],
            [157.6, 92.7, 157.6, 92.7, 158.9, 92.2, 158.9, 92.2, 158.9, 92.2, 159.5, 93.5, 159.5, 93.5, 159.5, 93.5, 158.2, 93.9, 158.2, 93.9],
            alpha: 0.8
        ),
        CloudCardLine(0,
            [118, 100.4, 118, 100.4, 118.5, 99.9, 118.5, 99.9, 118.5, 99.9, 119.1, 100.4, 119.1, 100.4, 119.1, 100.4, 118.6, 100.8, 118.6, 100.8],
            [176, 90.2, 176, 90.2, 176.5, 89.7, 176.5, 89.7, 176.5, 89.7, 177.1, 90.2, 177.1, 90.2, 177.1, 90.2, 176.6, 90.6, 176.6, 90.6],
            [122.5, 29.7, 122.5, 29.7, 122.8, 29.2, 122.8, 29.2, 122.8, 29.2, 123.4, 29.5, 123.4, 29.5, 123.4, 29.5, 123.1, 29.9, 123.1, 29.9],
            alpha: 0.7
        ),
        CloudCardLine(0,
            [122.3, 47.4, 122.3, 47.4, 123, 46.9, 123, 46.9, 123, 46.9, 123.6, 47.6, 123.6, 47.6, 123.6, 47.6, 122.9, 48, 122.9, 48],
            alpha: 1
        ),
    ]
    private static let sparkC = [
        CloudCardLine(0,
            [119.9, 106.3, 119.9, 106.3, 120.2, 105.8, 120.2, 105.8, 120.2, 105.8, 120.8, 106.1, 120.8, 106.1, 120.8, 106.1, 120.5, 106.5, 120.5, 106.5],
            [106.5, 73.3, 106.5, 73.3, 107.8, 72.8, 107.8, 72.8, 107.8, 72.8, 108.4, 74.1, 108.4, 74.1, 108.4, 74.1, 107.1, 74.5, 107.1, 74.5],
            [137.1, 105.5, 137.1, 105.5, 137.5, 105, 137.5, 105, 137.5, 105, 138.1, 105.4, 138.1, 105.4, 138.1, 105.4, 137.7, 105.8, 137.7, 105.8],
            alpha: 0.8
        ),
        CloudCardLine(0,
            [109.3, 37.6, 109.3, 37.6, 109.6, 37.1, 109.6, 37.1, 109.6, 37.1, 110.2, 37.4, 110.2, 37.4, 110.2, 37.4, 109.9, 37.8, 109.9, 37.8],
            [152.4, 71.7, 152.4, 71.7, 153.1, 71.2, 153.1, 71.2, 153.1, 71.2, 153.7, 71.9, 153.7, 71.9, 153.7, 71.9, 153, 72.3, 153, 72.3],
            [94.7, 98.3, 94.7, 98.3, 95, 97.8, 95, 97.8, 95, 97.8, 95.6, 98.1, 95.6, 98.1, 95.6, 98.1, 95.3, 98.5, 95.3, 98.5],
            alpha: 0.7
        ),
        CloudCardLine(0,
            [76.9, 53.2, 76.9, 53.2, 77.8, 52.7, 77.8, 52.7, 77.8, 52.7, 78.4, 53.6, 78.4, 53.6, 78.4, 53.6, 77.5, 54, 77.5, 54],
            alpha: 0.4
        ),
        CloudCardLine(0,
            [174.6, 80.4, 174.6, 80.4, 174.9, 79.9, 174.9, 79.9, 174.9, 79.9, 175.5, 80.2, 175.5, 80.2, 175.5, 80.2, 175.2, 80.6, 175.2, 80.6],
            [82.9, 88.7, 82.9, 88.7, 83.2, 88.2, 83.2, 88.2, 83.2, 88.2, 83.8, 88.5, 83.8, 88.5, 83.8, 88.5, 83.5, 88.9, 83.5, 88.9],
            [78.6, 67.4, 78.6, 67.4, 79, 66.9, 79, 66.9, 79, 66.9, 79.6, 67.3, 79.6, 67.3, 79.6, 67.3, 79.2, 67.7, 79.2, 67.7],
            alpha: 0.5
        ),
        CloudCardLine(0,
            [95.1, 40.8, 95.1, 40.8, 95.5, 40.3, 95.5, 40.3, 95.5, 40.3, 96.1, 40.7, 96.1, 40.7, 96.1, 40.7, 95.7, 41.1, 95.7, 41.1],
            [132.2, 54.1, 132.2, 54.1, 132.6, 53.6, 132.6, 53.6, 132.6, 53.6, 133.2, 54, 133.2, 54, 133.2, 54, 132.8, 54.4, 132.8, 54.4],
            [93.6, 58.6, 93.6, 58.6, 93.9, 58.1, 93.9, 58.1, 93.9, 58.1, 94.5, 58.4, 94.5, 58.4, 94.5, 58.4, 94.2, 58.8, 94.2, 58.8],
            [118.5, 33.6, 118.5, 33.6, 120.8, 33.1, 120.8, 33.1, 120.8, 33.1, 121.4, 35.4, 121.4, 35.4, 121.4, 35.4, 119.1, 35.8, 119.1, 35.8],
            alpha: 0.9
        ),
        CloudCardLine(0,
            [76.5, 72.3, 76.5, 72.3, 77.9, 71.8, 77.9, 71.8, 77.9, 71.8, 78.5, 73.2, 78.5, 73.2, 78.5, 73.2, 77.1, 73.6, 77.1, 73.6],
            [134.1, 103.1, 134.1, 103.1, 134.4, 102.6, 134.4, 102.6, 134.4, 102.6, 135, 102.9, 135, 102.9, 135, 102.9, 134.7, 103.3, 134.7, 103.3],
            alpha: 0.3
        ),
        CloudCardLine(0,
            [144.9, 70.7, 144.9, 70.7, 146, 70.2, 146, 70.2, 146, 70.2, 146.6, 71.3, 146.6, 71.3, 146.6, 71.3, 145.5, 71.7, 145.5, 71.7],
            [138, 40.2, 138, 40.2, 138.6, 39.7, 138.6, 39.7, 138.6, 39.7, 139.2, 40.3, 139.2, 40.3, 139.2, 40.3, 138.6, 40.7, 138.6, 40.7],
            alpha: 1
        ),
        CloudCardLine(0,
            [60.4, 38.9, 60.4, 38.9, 60.8, 38.4, 60.8, 38.4, 60.8, 38.4, 61.4, 38.8, 61.4, 38.8, 61.4, 38.8, 61, 39.2, 61, 39.2],
            alpha: 0.6
        ),
    ]
    private static let fleck = [
        CloudCardLine(0,
            [72.1, 60.4, 72.1, 60.4, 74, 59.9, 74, 59.9, 74, 59.9, 74.6, 61.8, 74.6, 61.8, 74.6, 61.8, 72.7, 62.2, 72.7, 62.2],
            [102.7, 92.9, 102.7, 92.9, 103, 92.4, 103, 92.4, 103, 92.4, 103.6, 92.7, 103.6, 92.7, 103.6, 92.7, 103.3, 93.1, 103.3, 93.1],
            [180.1, 39.5, 180.1, 39.5, 181.9, 39, 181.9, 39, 181.9, 39, 182.5, 40.8, 182.5, 40.8, 182.5, 40.8, 180.7, 41.2, 180.7, 41.2],
            [137, 105, 137, 105, 137.3, 104.5, 137.3, 104.5, 137.3, 104.5, 137.9, 104.8, 137.9, 104.8, 137.9, 104.8, 137.6, 105.2, 137.6, 105.2],
            alpha: 0.8
        ),
        CloudCardLine(0,
            [135.4, 44.8, 135.4, 44.8, 136.1, 44.3, 136.1, 44.3, 136.1, 44.3, 136.7, 45, 136.7, 45, 136.7, 45, 136, 45.4, 136, 45.4],
            [136.2, 68.3, 136.2, 68.3, 136.5, 67.8, 136.5, 67.8, 136.5, 67.8, 137.1, 68.1, 137.1, 68.1, 137.1, 68.1, 136.8, 68.5, 136.8, 68.5],
            [181.2, 64.5, 181.2, 64.5, 181.5, 64, 181.5, 64, 181.5, 64, 182.1, 64.3, 182.1, 64.3, 182.1, 64.3, 181.8, 64.7, 181.8, 64.7],
            [175.7, 80.8, 175.7, 80.8, 176.1, 80.3, 176.1, 80.3, 176.1, 80.3, 176.7, 80.7, 176.7, 80.7, 176.7, 80.7, 176.3, 81.1, 176.3, 81.1],
            alpha: 0.9
        ),
        CloudCardLine(0,
            [184.3, 115.9, 184.3, 115.9, 186, 115.4, 186, 115.4, 186, 115.4, 186.6, 117.1, 186.6, 117.1, 186.6, 117.1, 184.9, 117.5, 184.9, 117.5],
            [123.1, 97.6, 123.1, 97.6, 123.4, 97.1, 123.4, 97.1, 123.4, 97.1, 124, 97.4, 124, 97.4, 124, 97.4, 123.7, 97.8, 123.7, 97.8],
            [111.4, 38, 111.4, 38, 111.7, 37.5, 111.7, 37.5, 111.7, 37.5, 112.3, 37.8, 112.3, 37.8, 112.3, 37.8, 112, 38.2, 112, 38.2],
            alpha: 0.6
        ),
        CloudCardLine(0,
            [164.9, 97.9, 164.9, 97.9, 165.2, 97.4, 165.2, 97.4, 165.2, 97.4, 165.8, 97.7, 165.8, 97.7, 165.8, 97.7, 165.5, 98.1, 165.5, 98.1],
            [88.2, 92.9, 88.2, 92.9, 88.5, 92.4, 88.5, 92.4, 88.5, 92.4, 89.1, 92.7, 89.1, 92.7, 89.1, 92.7, 88.8, 93.1, 88.8, 93.1],
            [150.3, 113.8, 150.3, 113.8, 150.7, 113.3, 150.7, 113.3, 150.7, 113.3, 151.3, 113.7, 151.3, 113.7, 151.3, 113.7, 150.9, 114.1, 150.9, 114.1],
            alpha: 0.5
        ),
        CloudCardLine(0,
            [111.9, 89.6, 111.9, 89.6, 113.6, 89.1, 113.6, 89.1, 113.6, 89.1, 114.2, 90.8, 114.2, 90.8, 114.2, 90.8, 112.5, 91.2, 112.5, 91.2],
            [102.9, 41.4, 102.9, 41.4, 104, 40.9, 104, 40.9, 104, 40.9, 104.6, 42, 104.6, 42, 104.6, 42, 103.5, 42.4, 103.5, 42.4],
            [141.8, 61.9, 141.8, 61.9, 142.1, 61.4, 142.1, 61.4, 142.1, 61.4, 142.7, 61.7, 142.7, 61.7, 142.7, 61.7, 142.4, 62.1, 142.4, 62.1],
            [124.7, 89.1, 124.7, 89.1, 125.6, 88.6, 125.6, 88.6, 125.6, 88.6, 126.2, 89.5, 126.2, 89.5, 126.2, 89.5, 125.3, 89.9, 125.3, 89.9],
            alpha: 0.4
        ),
        CloudCardLine(0,
            [136.3, 86.9, 136.3, 86.9, 138.2, 86.4, 138.2, 86.4, 138.2, 86.4, 138.8, 88.3, 138.8, 88.3, 138.8, 88.3, 136.9, 88.7, 136.9, 88.7],
            [125.7, 98.4, 125.7, 98.4, 126.1, 97.9, 126.1, 97.9, 126.1, 97.9, 126.7, 98.3, 126.7, 98.3, 126.7, 98.3, 126.3, 98.7, 126.3, 98.7],
            [154.5, 47, 154.5, 47, 154.9, 46.5, 154.9, 46.5, 154.9, 46.5, 155.5, 46.9, 155.5, 46.9, 155.5, 46.9, 155.1, 47.3, 155.1, 47.3],
            [184.9, 88.7, 184.9, 88.7, 185.4, 88.2, 185.4, 88.2, 185.4, 88.2, 186, 88.7, 186, 88.7, 186, 88.7, 185.5, 89.1, 185.5, 89.1],
            [101.4, 79.1, 101.4, 79.1, 102.3, 78.6, 102.3, 78.6, 102.3, 78.6, 102.9, 79.5, 102.9, 79.5, 102.9, 79.5, 102, 79.9, 102, 79.9],
            alpha: 0.7
        ),
        CloudCardLine(0,
            [72.1, 46.6, 72.1, 46.6, 72.4, 46.1, 72.4, 46.1, 72.4, 46.1, 73, 46.4, 73, 46.4, 73, 46.4, 72.7, 46.8, 72.7, 46.8],
            [165.3, 95.6, 165.3, 95.6, 165.6, 95.1, 165.6, 95.1, 165.6, 95.1, 166.2, 95.4, 166.2, 95.4, 166.2, 95.4, 165.9, 95.8, 165.9, 95.8],
            alpha: 0.2
        ),
        CloudCardLine(0,
            [134.3, 76.1, 134.3, 76.1, 134.6, 75.6, 134.6, 75.6, 134.6, 75.6, 135.2, 75.9, 135.2, 75.9, 135.2, 75.9, 134.9, 76.3, 134.9, 76.3],
            [177.5, 102.7, 177.5, 102.7, 177.8, 102.2, 177.8, 102.2, 177.8, 102.2, 178.4, 102.5, 178.4, 102.5, 178.4, 102.5, 178.1, 102.9, 178.1, 102.9],
            [115.2, 41, 115.2, 41, 115.5, 40.5, 115.5, 40.5, 115.5, 40.5, 116.1, 40.8, 116.1, 40.8, 116.1, 40.8, 115.8, 41.2, 115.8, 41.2],
            alpha: 1
        ),
        CloudCardLine(0,
            [181.2, 83.6, 181.2, 83.6, 182.2, 83.1, 182.2, 83.1, 182.2, 83.1, 182.8, 84.1, 182.8, 84.1, 182.8, 84.1, 181.8, 84.5, 181.8, 84.5],
            [117.2, 116, 117.2, 116, 117.6, 115.5, 117.6, 115.5, 117.6, 115.5, 118.2, 115.9, 118.2, 115.9, 118.2, 115.9, 117.8, 116.3, 117.8, 116.3],
            alpha: 0.3
        ),
    ]
    private static let fibres = CloudWeave(25, 13, -20, -6, 20, 3, 34,
        CloudCardLine(0.55,
            [0, 2, 3.3, 1.3, 7.3, 1.3, 12, 2, 16.7, 2.7, 21, 2.7, 25, 2],
            [0, 5, 0, 5, 13, 5, 25, 5],
            [0, 8, 8, 8, 17, 8, 25, 8],
            [0, 11, 4, 10.3, 8.7, 10.3, 13, 11, 17.3, 11.7, 21.3, 11.7, 25, 11],
            alpha: 0.3
        ))
    private static let damask = CloudWeave(16, 16, 32, 2, 22, -10, 7,
        CloudCardLine(0.75,
            [0, 8, 0, 8, 5, 8, 5, 8, 5, 8, 5, 3, 5, 3, 5, 3, 11, 3, 11, 3, 11, 3, 11, 5, 11, 5, 11, 5, 7, 5, 7, 5, 7, 5, 7, 11, 7, 11, 7, 11, 13, 11, 13, 11, 13, 11, 13, 7, 13, 7, 13, 7, 16, 7, 16, 7],
            [8, 0, 8, 0, 8, 1, 8, 1, 8, 1, 13, 1, 13, 1, 13, 1, 13, 5, 13, 5, 13, 5, 16, 5, 16, 5],
            [0, 4, 0, 4, 3, 4, 3, 4, 3, 4, 3, 0, 3, 0],
            [2, 8, 2, 8, 2, 13, 2, 13, 2, 13, 11, 13, 11, 13, 11, 13, 11, 16, 11, 16],
            [5, 13, 5, 13, 5, 16, 5, 16],
            [0, 11, 0, 11, 0, 16, 0, 16],
            [13, 14, 13, 14, 16, 14, 16, 14],
            alpha: 0.25
        ))
    private static let fishscale = CloudWeave(30, 16, 0, -2, 12, -2, 10,
        CloudCardLine(0.8,
            [0, 16, 0, -4, 30, -4, 30, 16],
            [3, 16, 3, 0, 27, 0, 27, 16],
            [6, 16, 6, 4, 24, 4, 24, 16],
            [9, 16, 9, 8, 21, 8, 21, 16],
            [12, 16, 12, 12, 18, 12, 18, 16],
            [-15, 8, -15, -12, 15, -12, 15, 8],
            [-12, 8, -12, -8, 12, -8, 12, 8],
            [-9, 8, -9, -4, 9, -4, 9, 8],
            [-6, 8, -6, 0, 6, 0, 6, 8],
            [-3, 8, -3, 4, 3, 4, 3, 8],
            alpha: 0.25
        ))
    static let running = [
        CloudCardLayer(lines: bank, fill: .pale, edge: .cut, alpha: 0.74, x: 58, y: 11, sx: 0.36, sy: 0.59, angle: 0, effect: .still, weave: fibres),
        CloudCardLayer(lines: wisp, fill: .snow, edge: .cut, alpha: 1, x: 31, y: 56, sx: 0.77, sy: 0.65, angle: -14, effect: .still, weave: nil),
        CloudCardLayer(lines: plume, fill: .blue, edge: .rim, alpha: 1, x: 31, y: 82, sx: 0.57, sy: 0.58, angle: -17, effect: .still, weave: damask),
        CloudCardLayer(lines: plume, fill: .deep, edge: .rim, alpha: 1, x: 12, y: 111, sx: 0.76, sy: 0.64, angle: -15, effect: .still, weave: fishscale),
        CloudCardLayer(lines: wisp, fill: .snow, edge: .cut, alpha: 1, x: 56, y: 121, sx: 0.67, sy: 0.63, angle: -10, effect: .still, weave: nil),
        CloudCardLayer(lines: river, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .trace, weave: nil),
        CloudCardLayer(lines: sparkA, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .shine, weave: nil),
        CloudCardLayer(lines: sparkB, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .shine, weave: nil),
        CloudCardLayer(lines: sparkC, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .shine, weave: nil),
    ]
    static let waiting = [
        CloudCardLayer(lines: bank, fill: .pale, edge: .iron, alpha: 0.43, x: 67, y: 33, sx: 0.35, sy: 0.49, angle: 0, effect: .still, weave: fibres),
        CloudCardLayer(lines: plume, fill: .snow, edge: .gilt, alpha: 1, x: 12, y: 84, sx: 0.64, sy: 0.56, angle: -13, effect: .still, weave: fibres),
        CloudCardLayer(lines: wisp, fill: .gilt, edge: .snow, alpha: 1, x: 47, y: 107, sx: 0.73, sy: 0.66, angle: -13, effect: .still, weave: nil),
        CloudCardLayer(lines: wisp, fill: .porcelain, edge: .gilt, alpha: 1, x: 88, y: 120, sx: 0.62, sy: 0.62, angle: -9, effect: .still, weave: nil),
        CloudCardLayer(lines: fleck, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .still, weave: nil),
    ]
    static let idle = [
        CloudCardLayer(lines: plume, fill: .porcelain, edge: .azure, alpha: 0.6, x: 8, y: 70, sx: 0.65, sy: 0.64, angle: -14, effect: .still, weave: fibres),
        CloudCardLayer(lines: wisp, fill: .pale, edge: .azure, alpha: 0.7, x: 15, y: 119, sx: 0.93, sy: 0.72, angle: -12, effect: .still, weave: nil),
    ]
    static let carved = [
        CloudCardLayer(lines: relief, fill: nil, edge: .high, alpha: 0.47, x: -18.1, y: 35.8, sx: 1.19, sy: 0.88, angle: 2, effect: .emboss, weave: nil),
        CloudCardLayer(lines: relief, fill: nil, edge: .sub, alpha: 0.47, x: -19, y: 34, sx: 1.19, sy: 0.88, angle: 2, effect: .still, weave: nil),
    ]
    static let lineRunning = [
        CloudCardLayer(lines: relief, fill: nil, edge: .high, alpha: 1, x: -14.1, y: -6.2, sx: 1.08, sy: 1.1, angle: -2, effect: .emboss, weave: nil),
        CloudCardLayer(lines: relief, fill: nil, edge: .azure, alpha: 1, x: -15, y: -8, sx: 1.08, sy: 1.1, angle: -2, effect: .still, weave: nil),
        CloudCardLayer(lines: river, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .trace, weave: nil),
        CloudCardLayer(lines: sparkA, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .shine, weave: nil),
        CloudCardLayer(lines: sparkB, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .shine, weave: nil),
        CloudCardLayer(lines: sparkC, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .shine, weave: nil),
    ]
    static let lineWaiting = [
        CloudCardLayer(lines: relief, fill: nil, edge: .high, alpha: 1, x: 1.9, y: 20.8, sx: 1, sy: 0.86, angle: -11, effect: .emboss, weave: nil),
        CloudCardLayer(lines: relief, fill: nil, edge: .gilt, alpha: 1, x: 1, y: 19, sx: 1, sy: 0.86, angle: -11, effect: .still, weave: nil),
        CloudCardLayer(lines: fleck, fill: nil, edge: .gilt, alpha: 1, x: 0, y: 0, sx: 1, sy: 1, angle: 0, effect: .still, weave: nil),
    ]
    static let lineIdle = [
        CloudCardLayer(lines: relief, fill: nil, edge: .high, alpha: 0.48, x: -17.1, y: 6.8, sx: 1.16, sy: 1.07, angle: 3, effect: .emboss, weave: nil),
        CloudCardLayer(lines: relief, fill: nil, edge: .sub, alpha: 0.48, x: -18, y: 5, sx: 1.16, sy: 1.07, angle: 3, effect: .still, weave: nil),
    ]
    static let reliefRunning = [
        CloudCardLayer(lines: relief, fill: nil, edge: .high, alpha: 1, x: -14.1, y: -6.2, sx: 1.08, sy: 1.1, angle: -2, effect: .emboss, weave: nil),
        CloudCardLayer(lines: relief, fill: nil, edge: .sub, alpha: 1, x: -15, y: -8, sx: 1.08, sy: 1.1, angle: -2, effect: .still, weave: nil),
    ]
    static let reliefWaiting = [
        CloudCardLayer(lines: relief, fill: nil, edge: .high, alpha: 0.7, x: 1.9, y: 20.8, sx: 1, sy: 0.86, angle: -11, effect: .emboss, weave: nil),
        CloudCardLayer(lines: relief, fill: nil, edge: .sub, alpha: 0.7, x: 1, y: 19, sx: 1, sy: 0.86, angle: -11, effect: .still, weave: nil),
    ]
    static let reliefIdle = [
        CloudCardLayer(lines: relief, fill: nil, edge: .high, alpha: 0.7, x: -17.1, y: 6.8, sx: 1.16, sy: 1.07, angle: 3, effect: .emboss, weave: nil),
        CloudCardLayer(lines: relief, fill: nil, edge: .sub, alpha: 0.7, x: -18, y: 5, sx: 1.16, sy: 1.07, angle: 3, effect: .still, weave: nil),
    ]
    static let reliefCarved = [
        CloudCardLayer(lines: relief, fill: nil, edge: .high, alpha: 0.7, x: -18.1, y: 35.8, sx: 1.19, sy: 0.88, angle: 2, effect: .emboss, weave: nil),
        CloudCardLayer(lines: relief, fill: nil, edge: .sub, alpha: 0.7, x: -19, y: 34, sx: 1.19, sy: 0.88, angle: 2, effect: .still, weave: nil),
    ]
}

enum CloudOrnaments {
    static let roundelArm = CloudCardLine(12.4,
            [-31, -36, -41, -37, -41, -23, -28, -23, -8, -23, -9, -47, 9, -45, 28, -43, 27, -19, 12, -19, 1, -19, 0, -32, 9, -32, 12, -32, 14, -29, 12, -27]
        )
    static let roundelSatellite = CloudCardLine(8.4,
            [-8, -44, -3, -61, 18, -69, 28, -58, 33, -52, 26, -48, 23, -52],
            [-32, -42, -45, -48, -33, -61, -24, -55, -18, -50, -24, -45, -27, -49]
        )
    static let roundelFine = CloudCardLine(1.55,
            [-20, -31, -19.33, -37.67, -21.33, -41.33, -26, -42],
            [-14, -41, -14, -58, -1, -56, 1, -65],
            [-31, -60, -22, -63, -13, -59, -8, -70],
            [-25, -63, -17, -63, -12.67, -65.33, -12, -70],
            [29, -47, 35, -43, 34.33, -36, 27, -26, 31, -36, 25, -41, 20, -46],
            [33, -46, 37.67, -44.67, 38, -40.67, 34, -34]
        )
    static let roundelFill = CloudCardLine(0,
            [-41, -29, -48, -43, -28, -37, -27, -46, -26, -37, -40, -42, -41, -29],
            [-1, -20, 1.67, -16.67, 5.67, -14, 11, -12, 3.67, -11.33, -0.33, -14, -1, -20],
            [32, -50, 41.33, -48, 42.33, -42.33, 35, -33, 40.33, -41, 39.33, -46.67, 32, -50]
        )
    static let roundelCore = CloudCardLine(2.25,
            [-10, 9, -5, 18, 12, 15, 13, 1, 14, -13, -5, -17, -10, -6, -15, 4, -4, 12, 4, 6, 11, 0, 2, -8, -3, -3, -6, 0.4, -2, 4, 1, 2],
            [-14, -8, -16.67, -1.33, -15.33, 4, -10, 8],
            [2, -10, 13, -5, 10, 11, -6, 10]
        )
    static let knotBody = CloudCardLine(0,
            [0, 10, -9, 0, -16, 12, -26, 5, -34, -1, -28, -12, -20, -9, -20, -16, -12, -20, -7, -18, -2.33, -22.67, 2.33, -22.67, 7, -18, 12, -20, 20, -16, 20, -9, 28, -12, 34, -1, 26, 5, 16, 12, 9, 0, 0, 10]
        )
    static let knotHook = CloudCardLine(1.26,
            [0, 7, -9, -3, -18, 10, -25, 2, -31, -6, -18, -10, -19, -3, -19, 0, -23, 0, -23, -2],
            [-20, -9, -12, -8, -14, 2, -21, 2],
            [-17, -10, -15.67, -14.67, -12.67, -16.33, -8, -15, -5.33, -14.33, -2.67, -15.33, 0, -18],
            [-14, -7, -12, -20, 7, -10, -4, -5, -7, -4, -9, -8, -6, -8],
            [0, 4, -2.67, 1.33, -6.67, 0.33, -12, 1, -10.67, -3, -11, -6, -13, -8]
        )
    static let knotDiamond = CloudCardLine(0,
            [-6, 13, -3.33, 13, -1.33, 12, 0, 10, 1.33, 12, 3.33, 13, 6, 13, 3.33, 13.67, 1.33, 15.33, 0, 18, -1.33, 15.33, -3.33, 13.67, -6, 13]
        )
    static let sealDustCrown = [
        CloudCardLine(0,
            [254.1, 70, 254.1, 70, 254.6, 69.5, 254.6, 69.5, 254.6, 69.5, 255.2, 70, 255.2, 70, 255.2, 70, 254.7, 70.4, 254.7, 70.4],
            [291, 61.2, 291, 61.2, 291.4, 60.7, 291.4, 60.7, 291.4, 60.7, 292, 61.1, 292, 61.1, 292, 61.1, 291.6, 61.5, 291.6, 61.5],
            [329.9, 65.3, 329.9, 65.3, 330.3, 64.8, 330.3, 64.8, 330.3, 64.8, 330.9, 65.2, 330.9, 65.2, 330.9, 65.2, 330.5, 65.6, 330.5, 65.6],
            alpha: 0.4
        ),
        CloudCardLine(0,
            [275.7, 68, 275.7, 68, 276.1, 67.5, 276.1, 67.5, 276.1, 67.5, 276.7, 67.9, 276.7, 67.9, 276.7, 67.9, 276.3, 68.3, 276.3, 68.3],
            [282.8, 69.9, 282.8, 69.9, 285.6, 69.4, 285.6, 69.4, 285.6, 69.4, 286.2, 72.2, 286.2, 72.2, 286.2, 72.2, 283.4, 72.6, 283.4, 72.6],
            [261.9, 37.5, 261.9, 37.5, 263.7, 37, 263.7, 37, 263.7, 37, 264.3, 38.8, 264.3, 38.8, 264.3, 38.8, 262.5, 39.2, 262.5, 39.2],
            [262.7, 57.3, 262.7, 57.3, 263.1, 56.8, 263.1, 56.8, 263.1, 56.8, 263.7, 57.2, 263.7, 57.2, 263.7, 57.2, 263.3, 57.6, 263.3, 57.6],
            alpha: 0.3
        ),
        CloudCardLine(0,
            [272.3, 56.1, 272.3, 56.1, 272.7, 55.6, 272.7, 55.6, 272.7, 55.6, 273.3, 56, 273.3, 56, 273.3, 56, 272.9, 56.4, 272.9, 56.4],
            [334.4, 44.2, 334.4, 44.2, 334.8, 43.7, 334.8, 43.7, 334.8, 43.7, 335.4, 44.1, 335.4, 44.1, 335.4, 44.1, 335, 44.5, 335, 44.5],
            [270, 61, 270, 61, 270.5, 60.5, 270.5, 60.5, 270.5, 60.5, 271.1, 61, 271.1, 61, 271.1, 61, 270.6, 61.4, 270.6, 61.4],
            alpha: 0.5
        ),
        CloudCardLine(0,
            [302, 48.6, 302, 48.6, 302.9, 48.1, 302.9, 48.1, 302.9, 48.1, 303.5, 49, 303.5, 49, 303.5, 49, 302.6, 49.4, 302.6, 49.4],
            alpha: 0.2
        ),
        CloudCardLine(0,
            [314.6, 54.8, 314.6, 54.8, 315, 54.3, 315, 54.3, 315, 54.3, 315.6, 54.7, 315.6, 54.7, 315.6, 54.7, 315.2, 55.1, 315.2, 55.1],
            [305.2, 65.9, 305.2, 65.9, 305.6, 65.4, 305.6, 65.4, 305.6, 65.4, 306.2, 65.8, 306.2, 65.8, 306.2, 65.8, 305.8, 66.2, 305.8, 66.2],
            [305.7, 60.3, 305.7, 60.3, 306.1, 59.8, 306.1, 59.8, 306.1, 59.8, 306.7, 60.2, 306.7, 60.2, 306.7, 60.2, 306.3, 60.6, 306.3, 60.6],
            alpha: 0.6
        ),
        CloudCardLine(0,
            [281.4, 60.5, 281.4, 60.5, 283.7, 60, 283.7, 60, 283.7, 60, 284.3, 62.3, 284.3, 62.3, 284.3, 62.3, 282, 62.7, 282, 62.7],
            [255.8, 51.7, 255.8, 51.7, 256.3, 51.2, 256.3, 51.2, 256.3, 51.2, 256.9, 51.7, 256.9, 51.7, 256.9, 51.7, 256.4, 52.1, 256.4, 52.1],
            alpha: 0.9
        ),
        CloudCardLine(0,
            [303.1, 47.1, 303.1, 47.1, 303.5, 46.6, 303.5, 46.6, 303.5, 46.6, 304.1, 47, 304.1, 47, 304.1, 47, 303.7, 47.4, 303.7, 47.4],
            alpha: 0.7
        ),
    ]
    static let sealDustHemA = [
        CloudCardLine(0,
            [107.2, 42.3, 107.2, 42.3, 108.5, 41.8, 108.5, 41.8, 108.5, 41.8, 109.1, 43.1, 109.1, 43.1, 109.1, 43.1, 107.8, 43.5, 107.8, 43.5],
            [144, 71.2, 144, 71.2, 144.5, 70.7, 144.5, 70.7, 144.5, 70.7, 145.1, 71.2, 145.1, 71.2, 145.1, 71.2, 144.6, 71.6, 144.6, 71.6],
            [219.5, 28.3, 219.5, 28.3, 220.3, 27.8, 220.3, 27.8, 220.3, 27.8, 220.9, 28.6, 220.9, 28.6, 220.9, 28.6, 220.1, 29, 220.1, 29],
            [231.9, 95.2, 231.9, 95.2, 232.3, 94.7, 232.3, 94.7, 232.3, 94.7, 232.9, 95.1, 232.9, 95.1, 232.9, 95.1, 232.5, 95.5, 232.5, 95.5],
            alpha: 0.8
        ),
        CloudCardLine(0,
            [215.5, 63.6, 215.5, 63.6, 215.9, 63.1, 215.9, 63.1, 215.9, 63.1, 216.5, 63.5, 216.5, 63.5, 216.5, 63.5, 216.1, 63.9, 216.1, 63.9],
            [193, 37.7, 193, 37.7, 193.4, 37.2, 193.4, 37.2, 193.4, 37.2, 194, 37.6, 194, 37.6, 194, 37.6, 193.6, 38, 193.6, 38],
            [124, 92.4, 124, 92.4, 124.4, 91.9, 124.4, 91.9, 124.4, 91.9, 125, 92.3, 125, 92.3, 125, 92.3, 124.6, 92.7, 124.6, 92.7],
            alpha: 0.5
        ),
        CloudCardLine(0,
            [171, 75.9, 171, 75.9, 173.1, 75.4, 173.1, 75.4, 173.1, 75.4, 173.7, 77.5, 173.7, 77.5, 173.7, 77.5, 171.6, 77.9, 171.6, 77.9],
            [145, 90.3, 145, 90.3, 146.4, 89.8, 146.4, 89.8, 146.4, 89.8, 147, 91.2, 147, 91.2, 147, 91.2, 145.6, 91.6, 145.6, 91.6],
            alpha: 0.7
        ),
        CloudCardLine(0,
            [241.3, 78.3, 241.3, 78.3, 241.7, 77.8, 241.7, 77.8, 241.7, 77.8, 242.3, 78.2, 242.3, 78.2, 242.3, 78.2, 241.9, 78.6, 241.9, 78.6],
            [142.7, 66.1, 142.7, 66.1, 143.2, 65.6, 143.2, 65.6, 143.2, 65.6, 143.8, 66.1, 143.8, 66.1, 143.8, 66.1, 143.3, 66.5, 143.3, 66.5],
            [211.7, 87, 211.7, 87, 212.3, 86.5, 212.3, 86.5, 212.3, 86.5, 212.9, 87.1, 212.9, 87.1, 212.9, 87.1, 212.3, 87.5, 212.3, 87.5],
            [122.9, 80.8, 122.9, 80.8, 124.1, 80.3, 124.1, 80.3, 124.1, 80.3, 124.7, 81.5, 124.7, 81.5, 124.7, 81.5, 123.5, 81.9, 123.5, 81.9],
            [170.2, 44.4, 170.2, 44.4, 171.2, 43.9, 171.2, 43.9, 171.2, 43.9, 171.8, 44.9, 171.8, 44.9, 171.8, 44.9, 170.8, 45.3, 170.8, 45.3],
            alpha: 0.9
        ),
        CloudCardLine(0,
            [199.1, 60.9, 199.1, 60.9, 200.4, 60.4, 200.4, 60.4, 200.4, 60.4, 201, 61.7, 201, 61.7, 201, 61.7, 199.7, 62.1, 199.7, 62.1],
            [107.9, 47.9, 107.9, 47.9, 109.8, 47.4, 109.8, 47.4, 109.8, 47.4, 110.4, 49.3, 110.4, 49.3, 110.4, 49.3, 108.5, 49.7, 108.5, 49.7],
            alpha: 0.6
        ),
        CloudCardLine(0,
            [221.6, 97.5, 221.6, 97.5, 222.1, 97, 222.1, 97, 222.1, 97, 222.7, 97.5, 222.7, 97.5, 222.7, 97.5, 222.2, 97.9, 222.2, 97.9],
            [167.2, 93.5, 167.2, 93.5, 167.6, 93, 167.6, 93, 167.6, 93, 168.2, 93.4, 168.2, 93.4, 168.2, 93.4, 167.8, 93.8, 167.8, 93.8],
            [180.1, 90.7, 180.1, 90.7, 180.5, 90.2, 180.5, 90.2, 180.5, 90.2, 181.1, 90.6, 181.1, 90.6, 181.1, 90.6, 180.7, 91, 180.7, 91],
            [111.7, 75.1, 111.7, 75.1, 112.1, 74.6, 112.1, 74.6, 112.1, 74.6, 112.7, 75, 112.7, 75, 112.7, 75, 112.3, 75.4, 112.3, 75.4],
            [176.1, 89.6, 176.1, 89.6, 176.9, 89.1, 176.9, 89.1, 176.9, 89.1, 177.5, 89.9, 177.5, 89.9, 177.5, 89.9, 176.7, 90.3, 176.7, 90.3],
            [208.4, 81.9, 208.4, 81.9, 208.9, 81.4, 208.9, 81.4, 208.9, 81.4, 209.5, 81.9, 209.5, 81.9, 209.5, 81.9, 209, 82.3, 209, 82.3],
            [194.5, 75, 194.5, 75, 194.9, 74.5, 194.9, 74.5, 194.9, 74.5, 195.5, 74.9, 195.5, 74.9, 195.5, 74.9, 195.1, 75.3, 195.1, 75.3],
            alpha: 0.3
        ),
        CloudCardLine(0,
            [154.5, 75.2, 154.5, 75.2, 154.9, 74.7, 154.9, 74.7, 154.9, 74.7, 155.5, 75.1, 155.5, 75.1, 155.5, 75.1, 155.1, 75.5, 155.1, 75.5],
            [220.8, 37, 220.8, 37, 221.3, 36.5, 221.3, 36.5, 221.3, 36.5, 221.9, 37, 221.9, 37, 221.9, 37, 221.4, 37.4, 221.4, 37.4],
            [161.5, 54.4, 161.5, 54.4, 161.9, 53.9, 161.9, 53.9, 161.9, 53.9, 162.5, 54.3, 162.5, 54.3, 162.5, 54.3, 162.1, 54.7, 162.1, 54.7],
            [172.1, 85.9, 172.1, 85.9, 173.6, 85.4, 173.6, 85.4, 173.6, 85.4, 174.2, 86.9, 174.2, 86.9, 174.2, 86.9, 172.7, 87.3, 172.7, 87.3],
            [237.5, 69.2, 237.5, 69.2, 237.9, 68.7, 237.9, 68.7, 237.9, 68.7, 238.5, 69.1, 238.5, 69.1, 238.5, 69.1, 238.1, 69.5, 238.1, 69.5],
            alpha: 0.4
        ),
        CloudCardLine(0,
            [213.1, 30.1, 213.1, 30.1, 214.5, 29.6, 214.5, 29.6, 214.5, 29.6, 215.1, 31, 215.1, 31, 215.1, 31, 213.7, 31.4, 213.7, 31.4],
            [228.2, 36.4, 228.2, 36.4, 228.6, 35.9, 228.6, 35.9, 228.6, 35.9, 229.2, 36.3, 229.2, 36.3, 229.2, 36.3, 228.8, 36.7, 228.8, 36.7],
            [134, 96.1, 134, 96.1, 135, 95.6, 135, 95.6, 135, 95.6, 135.6, 96.6, 135.6, 96.6, 135.6, 96.6, 134.6, 97, 134.6, 97],
            alpha: 1
        ),
        CloudCardLine(0,
            [225.8, 46.7, 225.8, 46.7, 227.2, 46.2, 227.2, 46.2, 227.2, 46.2, 227.8, 47.6, 227.8, 47.6, 227.8, 47.6, 226.4, 48, 226.4, 48],
            alpha: 0.2
        ),
    ]
    static let sealDustHemB = [
        CloudCardLine(0,
            [262.3, 48.5, 262.3, 48.5, 262.8, 48, 262.8, 48, 262.8, 48, 263.4, 48.5, 263.4, 48.5, 263.4, 48.5, 262.9, 48.9, 262.9, 48.9],
            [323.6, 105.5, 323.6, 105.5, 324, 105, 324, 105, 324, 105, 324.6, 105.4, 324.6, 105.4, 324.6, 105.4, 324.2, 105.8, 324.2, 105.8],
            [266.3, 31.8, 266.3, 31.8, 267.1, 31.3, 267.1, 31.3, 267.1, 31.3, 267.7, 32.1, 267.7, 32.1, 267.7, 32.1, 266.9, 32.5, 266.9, 32.5],
            [331.1, 80.8, 331.1, 80.8, 332.5, 80.3, 332.5, 80.3, 332.5, 80.3, 333.1, 81.7, 333.1, 81.7, 333.1, 81.7, 331.7, 82.1, 331.7, 82.1],
            alpha: 0.4
        ),
        CloudCardLine(0,
            [264.2, 85.6, 264.2, 85.6, 264.6, 85.1, 264.6, 85.1, 264.6, 85.1, 265.2, 85.5, 265.2, 85.5, 265.2, 85.5, 264.8, 85.9, 264.8, 85.9],
            [291.7, 50, 291.7, 50, 292.1, 49.5, 292.1, 49.5, 292.1, 49.5, 292.7, 49.9, 292.7, 49.9, 292.7, 49.9, 292.3, 50.3, 292.3, 50.3],
            [327.9, 69.3, 327.9, 69.3, 328.3, 68.8, 328.3, 68.8, 328.3, 68.8, 328.9, 69.2, 328.9, 69.2, 328.9, 69.2, 328.5, 69.6, 328.5, 69.6],
            [326.8, 91.8, 326.8, 91.8, 327.2, 91.3, 327.2, 91.3, 327.2, 91.3, 327.8, 91.7, 327.8, 91.7, 327.8, 91.7, 327.4, 92.1, 327.4, 92.1],
            [279.2, 105.3, 279.2, 105.3, 282.2, 104.8, 282.2, 104.8, 282.2, 104.8, 282.8, 107.8, 282.8, 107.8, 282.8, 107.8, 279.8, 108.2, 279.8, 108.2],
            alpha: 0.6
        ),
        CloudCardLine(0,
            [328.5, 26.3, 328.5, 26.3, 328.9, 25.8, 328.9, 25.8, 328.9, 25.8, 329.5, 26.2, 329.5, 26.2, 329.5, 26.2, 329.1, 26.6, 329.1, 26.6],
            [331.2, 88.2, 331.2, 88.2, 331.6, 87.7, 331.6, 87.7, 331.6, 87.7, 332.2, 88.1, 332.2, 88.1, 332.2, 88.1, 331.8, 88.5, 331.8, 88.5],
            [319.9, 72.2, 319.9, 72.2, 320.3, 71.7, 320.3, 71.7, 320.3, 71.7, 320.9, 72.1, 320.9, 72.1, 320.9, 72.1, 320.5, 72.5, 320.5, 72.5],
            alpha: 0.5
        ),
        CloudCardLine(0,
            [320.8, 92.9, 320.8, 92.9, 323, 92.4, 323, 92.4, 323, 92.4, 323.6, 94.6, 323.6, 94.6, 323.6, 94.6, 321.4, 95, 321.4, 95],
            [315.2, 32.1, 315.2, 32.1, 316.4, 31.6, 316.4, 31.6, 316.4, 31.6, 317, 32.8, 317, 32.8, 317, 32.8, 315.8, 33.2, 315.8, 33.2],
            alpha: 0.8
        ),
        CloudCardLine(0,
            [284.7, 48.2, 284.7, 48.2, 285.1, 47.7, 285.1, 47.7, 285.1, 47.7, 285.7, 48.1, 285.7, 48.1, 285.7, 48.1, 285.3, 48.5, 285.3, 48.5],
            [338.5, 31.8, 338.5, 31.8, 339, 31.3, 339, 31.3, 339, 31.3, 339.6, 31.8, 339.6, 31.8, 339.6, 31.8, 339.1, 32.2, 339.1, 32.2],
            [328.5, 60.8, 328.5, 60.8, 331.1, 60.3, 331.1, 60.3, 331.1, 60.3, 331.7, 62.9, 331.7, 62.9, 331.7, 62.9, 329.1, 63.3, 329.1, 63.3],
            alpha: 0.7
        ),
        CloudCardLine(0,
            [276.3, 68.8, 276.3, 68.8, 276.8, 68.3, 276.8, 68.3, 276.8, 68.3, 277.4, 68.8, 277.4, 68.8, 277.4, 68.8, 276.9, 69.2, 276.9, 69.2],
            [282.6, 39.5, 282.6, 39.5, 283, 39, 283, 39, 283, 39, 283.6, 39.4, 283.6, 39.4, 283.6, 39.4, 283.2, 39.8, 283.2, 39.8],
            [287.5, 59.6, 287.5, 59.6, 289.9, 59.1, 289.9, 59.1, 289.9, 59.1, 290.5, 61.5, 290.5, 61.5, 290.5, 61.5, 288.1, 61.9, 288.1, 61.9],
            alpha: 0.9
        ),
    ]
}
