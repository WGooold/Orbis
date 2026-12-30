// Orthographic product camera. Sweep every rounded profile in world space;
// only the visible half ring contributes to each bevel and side wall.
import { paint, surface, clamp, mono } from './draw.js'
const { sin, cos, PI, pow, exp } = Math
const tau = 2 * PI
const grain = surface(128, 128, 1)
const gc = grain.getContext('2d'),
  noise = gc.createImageData(128, 128)
let seed = 101
for (let i = 0; i < noise.data.length; i += 4) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  noise.data[i] = noise.data[i + 1] = noise.data[i + 2] = seed >>> 24
  noise.data[i + 3] = 255
}
gc.putImageData(noise, 0, 0)
export function metal(canvas, yaw = 0.54, pitch = 0.66, rough = 0.18, metallic = 0.92, mode = 3) {
  const { c, box, line, text, gradient } = paint(canvas)
  const sa = sin(yaw),
    ca = cos(yaw),
    p = sin(pitch),
    q = cos(pitch)
  c.clearRect(0, 0, 400, 360)
  c.save()
  c.translate(200, 192)
  function plane(y, draw) {
    c.save()
    c.transform(ca, sa * p, -sa, ca * p, 0, -y * q)
    draw()
    c.restore()
  }
  // Split-sum studio lighting: reflected strip softboxes, dark flags and a
  // horizon. The GGX lobe and Schlick Fresnel change with view and finish.
  function shade(angle, tilt, tint = 1) {
    const nz = cos(angle) * cos(tilt),
      ny = sin(tilt),
      nx = sin(angle) * cos(tilt)
    const nv = clamp(nz * q + ny * p)
    const rx = 2 * nv * nx,
      ry = 2 * nv * ny - p,
      rz = 2 * nv * nz - q
    const r = mode === 1 ? 0.68 : rough,
      a2 = pow(r, 4)
    const f0 = 0.04 + 0.68 * metallic,
      F = f0 + (1 - f0) * pow(1 - nv, 5)
    const nh = clamp(-0.49 * nx + 0.49 * ny + 0.72 * nz)
    const D = a2 / (PI * pow(nh * nh * (a2 - 1) + 1, 2))
    const strip = (d, w) => exp((-d * d) / (w * w + r * r * 0.14))
    const env =
      0.18 +
      0.3 * (ry + 1) +
      strip(rx + 0.79, 0.18) * 0.82 +
      strip(rx - 0.65, 0.09) * 0.9 +
      strip(rz + 0.72, 0.055) * 0.65 +
      strip(ry - 0.65, 0.16) * 0.67
    let v = mode === 1 ? 0.32 + 0.3 * nh : (1 - metallic) * 0.47 + F * env + Math.min(0.66, D * 0.12)
    v = clamp(v * tint) * 253
    return `rgb(${v * 0.975},${v * 0.99},${v * 1.02})`
  }
  function body(x, z, w, d, r, bottom, top, bevel, tint = 1) {
    const points = []
    for (let i = 0; i < 4; i++) {
      const X = x + (i === 0 || i === 3 ? 1 : -1) * (w / 2 - r),
        Z = z + (i < 2 ? 1 : -1) * (d / 2 - r)
      for (let j = 0; j <= 24; j++) {
        const a = ((i + j / 24) * PI) / 2
        points.push([X, Z, cos(a), sin(a), PI / 2 - a - yaw])
      }
    }
    function ring(y, radius) {
      return points.map(([X, Z, nx, nz]) => {
        const u = X + nx * radius,
          v = Z + nz * radius
        return [u * ca - v * sa, (u * sa + v * ca) * p - y * q]
      })
    }
    let prev = ring(bottom, r)
    function strip(y, radius, tilt) {
      const next = ring(y, radius)
      for (let i = 0; i < prev.length; i++) {
        const a = points[i][4],
          j = (i + 1) % prev.length
        if (cos(a) * q * cos(tilt) + p * sin(tilt) < -0.02) continue
        c.beginPath()
        c.moveTo(...prev[i])
        c.lineTo(...prev[j])
        c.lineTo(...next[j])
        c.lineTo(...next[i])
        c.closePath()
        c.fillStyle = c.strokeStyle = shade(a, tilt, tint)
        c.lineWidth = 0.54
        c.fill()
        c.stroke()
      }
      prev = next
    }
    strip(top - bevel, r, 0)
    for (let j = 1; j <= 5; j++) {
      const t = (j * PI) / 10
      strip(top - bevel + bevel * sin(t), r - bevel * (1 - cos(t)), t - 0.15)
    }
    plane(top, () =>
      box(x - w / 2 + bevel, z - d / 2 + bevel, w - 2 * bevel, d - 2 * bevel, shade(0, PI / 2, tint), r - bevel),
    )
  }
  body(0, 0, 266, 176, 32, -28, -21, 1, 0.24)
  body(0, 0, 272, 182, 34, -21, 15, 2, 0.92)
  body(0, 0, 271, 181, 34, 15, 17, 0.4, 0.21)
  body(0, 0, 272, 182, 34, 17, 27, 3.6, 1.15)
  if (ca > 0.01) {
    c.save()
    c.transform(ca, sa * p, 0, q, -91 * sa, 91 * ca * p)
    for (let i = 0; i < 36; i++) box(-46 + i * 3.6, -8, 1.9, 22, '#0a0c0f', 1, '#ffffff48', 0.6)
    box(-89, -4, 25, 10, '#16191f', 5, '#ffffff94', 1.1)
    box(-85, 0, 17, 1.8, '#868983', 1)
    for (const x of [-98, 94]) {
      box(x, -2, 8, 8, '#17191b', 4, '#fff7', 0.65)
      line(x + 2, 1, x + 6, 4, '#555', 1.4)
    }
    c.restore()
  }
  if (Math.abs(sa) > 0.02) {
    const s = Math.sign(sa)
    c.save()
    c.transform(sa, -ca * p, 0, q, 136 * ca * s, 136 * sa * s * p)
    for (let i = 0; i < 24; i++) box(-48 + i * 4, -8, 2, 21, '#101115', 1, '#fff5', 0.6)
    c.restore()
  }
  const dark = mode === 2 || metallic < 0.6
  plane(27, () => {
    const satin = dark ? ['#74777b', '#3b3f47', '#191b20'] : ['#faf9f5', '#dfdfdd', '#a2a4a8']
    box(-132.6, -87.6, 265.2, 175.2, gradient(-140 * ca, -90, 108 * ca, 130, ...satin), 30.6, '#ffffff9a', 0.6)
    c.save()
    c.globalAlpha = 0.115
    c.fillStyle = c.createPattern(grain, 'repeat')
    c.scale(1.6, 0.32)
    c.fill()
    c.restore()
    const ink = dark ? '#eeeff1' : '#323438'
    text('Orbis', -110, -62, 14, ink, 690)
    text('O–1   /   STUDIO', -59, -61, 6.2, ink, 500, 'left', mono)
    for (const x of [-114, 114])
      for (const z of [-69, 69]) {
        box(x - 2.6, z - 2.6, 5.2, 5.2, '#494a4b', 3, '#fff9', 0.7)
        line(x - 1.5, z, x + 1.5, z, '#161719', 0.9)
      }
    box(-112, -40, 105, 58, '#242628', 8, '#fffc', 1.1)
    box(-109, -37, 99, 52, gradient(-100, -37, -80, 15, '#42454a', '#18191e', '#0d1014'), 6, '#050507')
    text('OUT', -100, -26, 5.5, '#aeb7c9', 500, 'left', mono)
    text('−12.8', -21, -25, 9, '#fcf8ed', 500, 'right', mono)
    for (let j = 0; j < 2; j++)
      for (let i = 0; i < 24; i++) {
        box(-100 + i * 3.35, -14 + j * 8, 2.1, 5, i > 20 - j ? '#343638' : i > 15 ? '#ff5f13' : '#dee7e9', 0.4)
      }
    for (let i = 0; i < 48; i++) {
      const a = PI * 0.72 + i * 0.104
      line(
        62 + 57 * cos(a),
        57 * sin(a),
        62 + cos(a) * (i % 5 ? 59 : 62),
        sin(a) * (i % 5 ? 59 : 62),
        ink,
        i % 5 ? 0.7 : 1.25,
      )
    }
    c.save()
    c.shadowColor = '#000b'
    c.shadowOffsetX = 7
    c.shadowOffsetY = 14
    c.shadowBlur = 15
    box(10, -52, 104, 104, '#111', 52)
    c.restore()
    for (let i = 0; i < 3; i++) {
      const x = -110 + i * 37
      box(x - 1, 32, 30, 24, '#2d3031', 5, '#fff9', 1)
      box(x, 31, 28, 22, i === 0 ? '#f74b11' : '#1c1d22', 4)
      box(
        x,
        29,
        28,
        21,
        i === 0 ? gradient(x, 29, x, 50, '#ff8031', '#ff5410') : gradient(x, 29, x, 50, '#4f5158', '#24252a'),
        4,
        '#fffa',
        0.55,
      )
      text(['M', '1', '2'][i], x + 14, 40, 8, 'white', 600, 'center')
      text(['MUTE', 'MON A', 'MON B'][i], x + 14, 64, 6, ink, 550, 'center', mono)
    }
  })
  body(62, 0, 101, 101, 50.5, 27, 48, 2.5, 0.88)
  for (let j = -70; j <= 70; j++) {
    const a = j * 0.0223,
      u = 62 * ca + 50.5 * sin(a),
      v = (62 * sa + 50.5 * cos(a)) * p
    line(u, v - 29 * q, u, v - 45 * q, '#14161b9c', 0.46)
  }
  plane(48, () => {
    const conic = c.createConicGradient(-yaw, 62, 0)
    ;['#c9c8c6', '#f9f9f5', '#84858a', '#dededc', '#919497', '#f7f7f5', '#74777a', '#c9c8c6'].forEach((v, i) =>
      conic.addColorStop(i / 7, v),
    )
    box(14, -48, 96, 96, conic, 48, '#fcfcfa', 0.85)
    for (let i = 1; i < 48; i += 0.93) box(62 - i, -i, i * 2, i * 2, null, i, '#12171e32', 0.28)
    line(79, -38, 74, -26, '#35363a', 3.4)
    line(79, -38, 74, -26, '#fc590b', 2.3)
  })
  if (mode === 0) {
    c.globalCompositeOperation = 'source-atop'
    c.fillStyle = '#14212cd6'
    c.fillRect(-200, -200, 400, 400)
    for (let i = -180; i < 180; i += 8) {
      line(i, -180, i, 180, '#8facc7', 0.6)
      line(-200, i, 200, i, '#8facc7', 0.6)
    }
  }
  c.restore()
}
let product
export function hero() {
  if (!product) {
    product = surface(400, 360)
    metal(product, 0.48, 0.78)
  }
  return product
}
