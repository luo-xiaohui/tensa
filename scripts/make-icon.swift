// Draws assets/Tensa.icns on Apple's icon grid: an 824-point continuous-corner square, centred on 1024.
// Usage: swift scripts/make-icon.swift <new .iconset folder> && iconutil -c icns <folder> -o assets/Tensa.icns
import AppKit
import SwiftUI

let space = CGColorSpace(name: CGColorSpace.sRGB)!
func color(_ hex: Int, _ alpha: CGFloat = 1) -> CGColor {
  CGColor(colorSpace: space, components: [CGFloat(hex >> 16 & 255) / 255, CGFloat(hex >> 8 & 255) / 255, CGFloat(hex & 255) / 255, alpha])!
}
func gradient(_ stops: [(CGFloat, CGColor)]) -> CGGradient {
  CGGradient(colorsSpace: space, colors: stops.map(\.1) as CFArray, locations: stops.map(\.0))!
}

func draw(_ c: CGContext, pixels: Int) {
  // Work in 1024 points with the origin at the top left.
  let k = CGFloat(pixels) / 1024
  c.translateBy(x: 0, y: CGFloat(pixels))
  c.scaleBy(x: k, y: -k)
  let plate = CGRect(x: 100, y: 100, width: 824, height: 824)
  let shape = RoundedRectangle(cornerRadius: 185.4, style: .continuous)
  let outline = shape.path(in: plate).cgPath

  c.saveGState()
  // Shadow offsets ignore the transform, so they are given in pixels.
  c.setShadow(offset: CGSize(width: 0, height: -10 * k), blur: 20 * k, color: color(0x000000, 0.3))
  c.addPath(outline); c.setFillColor(color(0xffffff)); c.fillPath()
  c.restoreGState()

  c.saveGState()
  c.addPath(outline); c.clip()
  c.drawLinearGradient(gradient([(0, color(0xffffff)), (0.35, color(0xfdfdfe)), (1, color(0xeef0f4))]),
    start: CGPoint(x: 512, y: 100), end: CGPoint(x: 512, y: 924), options: [])
  // A thin rim, darker toward the bottom, keeps the white plate readable on white backgrounds.
  c.addPath(outline); c.setLineWidth(10); c.replacePathWithStrokedPath(); c.clip()
  c.drawLinearGradient(gradient([(0, color(0xffffff, 0.9)), (0.5, color(0xc9ced8, 0.25)), (1, color(0xc9ced8, 0.5))]),
    start: CGPoint(x: 512, y: 100), end: CGPoint(x: 512, y: 924), options: [])
  c.restoreGState()

  let top = CGPoint(x: 512, y: 328), left = CGPoint(x: 296, y: 692), right = CGPoint(x: 728, y: 692)
  c.saveGState()
  c.setShadow(offset: CGSize(width: 0, height: -6 * k), blur: 10 * k, color: color(0x20283c, 0.12))
  c.beginTransparencyLayer(auxiliaryInfo: nil)
  c.setLineWidth(54); c.setLineJoin(.round)
  c.move(to: top); c.addLine(to: left); c.addLine(to: right); c.closePath()
  c.replacePathWithStrokedPath(); c.clip()
  c.drawLinearGradient(gradient([(0, color(0xa9aebb)), (1, color(0x8d93a2))]),
    start: CGPoint(x: 512, y: 328), end: CGPoint(x: 512, y: 720), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
  c.endTransparencyLayer()
  c.restoreGState()

  for (at, light, base, deep) in [(top, 0xf09b78, 0xd97757, 0xb85c3d), (left, 0x3b82f8, 0x1f63ee, 0x0a43c8), (right, 0x35c7a0, 0x10a37f, 0x057a5c)] {
    let r: CGFloat = 104
    let ball = CGRect(x: at.x - r, y: at.y - r, width: 2 * r, height: 2 * r)
    c.saveGState()
    c.setShadow(offset: CGSize(width: 0, height: -8 * k), blur: 18 * k, color: color(0x20283c, 0.24))
    c.setFillColor(color(base)); c.fillEllipse(in: ball)
    c.restoreGState()
    c.saveGState()
    c.addEllipse(in: ball); c.clip()
    c.drawLinearGradient(gradient([(0, color(light)), (0.55, color(base)), (1, color(deep))]),
      start: CGPoint(x: at.x, y: ball.minY), end: CGPoint(x: at.x, y: ball.maxY), options: [])
    c.restoreGState()
  }
}

guard CommandLine.arguments.count == 2 else { fatalError("Give one output folder ending in .iconset") }
let folder = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
for points in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let n = points * scale
    let c = CGContext(data: nil, width: n, height: n, bitsPerComponent: 8, bytesPerRow: 0, space: space,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    c.interpolationQuality = .high
    draw(c, pixels: n)
    let png = NSBitmapImageRep(cgImage: c.makeImage()!).representation(using: .png, properties: [:])!
    try png.write(to: folder.appendingPathComponent("icon_\(points)x\(points)\(scale == 2 ? "@2x" : "").png"))
  }
}
