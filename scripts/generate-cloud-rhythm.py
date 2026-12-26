#!/usr/bin/env python3
"""Compile the shared underglaze artwork, palettes, roundel/brocade ornaments and ripple table for both mobile renderers."""
import argparse
import json
import math
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / 'shared/cloud-rhythm.json'
PERIOD = 16
PALETTE_ORDER = ('gold', 'china', 'cinnabar')
DYE_KEYS = (
    'thread', 'azure', 'gilt', 'foil', 'deep', 'blue', 'pale', 'snow',
    'cut', 'rim', 'iron', 'porcelain', 'high', 'sub', 'glint', 'mist', 'pearl', 'clothWash',
)

# Pure vertical traveling ripple (zero horizontal reversal). Both clients
# interpolate the same cyclic table alongside one-way left-to-right stream drift.
WIND = {
    'ripple': lambda t: 5.2 * math.sin(2 * math.pi * t / PERIOD) + 1.8 * math.sin(4 * math.pi * t / PERIOD + 0.8),
}


def leaf(box, count, seed, scale, groups=1):
    """The proof's seeded leaf(), batched by opacity (and optional staggered twinkle groups)."""
    def rand():
        nonlocal seed
        seed = seed * 16807 % 2147483647
        return seed / 2147483647

    x, y, w, h = box
    buckets = [{} for _ in range(groups)]
    for i in range(count):
        a, b = round(x + w * rand(), 1), round(y + h * rand(), 1)
        s = round(scale * (.35 + rand() ** 4 * 2.4), 1)
        alpha = round(.22 + .76 * rand(), 1)
        buckets[i % groups].setdefault(alpha, []).append(
            f'M{a} {b}L{a+s:g} {b-.5:g}L{a+s+.6:g} {b-.5+s:g}L{a+.6:g} {b-.1+s:g}Z'
        )
    grouped = [[dict(width=0, path=''.join(group), alpha=alpha) for alpha, group in bucket.items()]
               for bucket in buckets]
    return grouped[0] if groups == 1 else grouped


def card_rgb(rgb):
    # The proof brightens only the night engraving, not the underlying porcelain.
    return ''.join(f'{min(255, round(int(rgb[i:i+2], 16) * 1.1)):02X}' for i in (0, 2, 4))


def generate(swift):
    def number(x):
        return f'{x:g}' + ('' if swift else 'f')

    def array(values):
        data = ', '.join(map(number, values))
        return f'[{data}]' if swift else f'floatArrayOf({data})'

    lines = ['// Generated from shared/cloud-rhythm.json by scripts/generate-cloud-rhythm.py.']
    artwork = json.loads(ART.read_text())
    palettes, stops = artwork.pop('palettes'), artwork.pop('stops')
    motifs, layers = artwork.pop('cardMotifs'), artwork.pop('cardLayers')
    motion, weaves = artwork.pop('cardMotion'), artwork.pop('cardWeaves')
    flow = artwork.pop('flow')
    ornaments = artwork.pop('ornaments')
    seal_dust = {k: leaf(**v) for k, v in artwork.pop('sealDust').items()}
    for name, dust in artwork.pop('cardDust').items():
        groups = dust.get('groups', 1)
        generated = leaf(**dust)
        if groups == 1:
            motifs[name] = generated
        else:
            for idx, group_parts in enumerate(generated):
                motifs[f'{name}{chr(65 + idx)}'] = group_parts
    if tuple(palettes.keys()) != PALETTE_ORDER:
        raise ValueError(f'Expected palettes in order {PALETTE_ORDER}, got {tuple(palettes.keys())}')
    if swift:
        cases = ', '.join(stops)
        dye_cases = ', '.join(DYE_KEYS)
        lines += [
            'import SwiftUI', '',
            f'enum CloudInk: Int {{ case {cases} }}',
            f'enum CloudDye: Int {{ case {dye_cases} }}', '',
            'enum CloudArtwork {', f'    static let period: CGFloat = {PERIOD}',
        ]
    else:
        cases = ', '.join(k.capitalize() for k in stops)
        dye_cases = ', '.join(k[0].upper() + k[1:] for k in DYE_KEYS)
        lines += [
            'package com.orbising.orbis', '',
            'import androidx.compose.ui.graphics.Color', '',
            f'internal enum class CloudInk {{ {cases} }}',
            f'internal enum class CloudDye {{ {dye_cases} }}', '',
            'internal object CloudArtwork {', f'    const val period = {PERIOD}f',
        ]
    feedback = artwork.pop('feedback')
    for key, value in artwork.pop('layout').items():
        decl = f'static let {key}: CGFloat' if swift else f'const val {key}'
        lines.append(f'    {decl} = {number(value)}')
    for key, value in flow.items():
        if key.endswith('Ms'):
            decl = f'static let {key}: Int' if swift else f'const val {key}'
            lines.append(f'    {decl} = {int(value)}')
        else:
            decl = f'static let {key}: CGFloat' if swift else f'const val {key}'
            lines.append(f'    {decl} = {number(value)}')

    def emit_ramps(var_name, pigments, dark_index, relief=False):
        lines.append(f'    private static let {var_name}: [Gradient] = [' if swift
                     else f'    private val {var_name} = arrayOf(')
        for ink, ramp in stops.items():
            values = []
            for offset, color, alpha in ramp:
                src_color = color
                if relief and color in ('thread', 'azure', 'gilt', 'foil', 'glint'):
                    src_color = 'sub'
                rgb = pigments[src_color][dark_index]
                if dark_index and ink == 'tracer' and not relief:
                    rgb = card_rgb(rgb)
                values.append(
                    f'.init(color: Color(hex: 0x{rgb}).opacity({number(alpha)}), location: {number(offset)})'
                    if swift else f'{number(offset)} to Color(0xFF{rgb}).copy(alpha = {number(alpha)})'
                )
            data = ', '.join(values)
            lines.append(f'        Gradient(stops: [{data}]),' if swift else f'        arrayOf({data}),')
        lines.append('    ]' if swift else '    )')

    # Emit immutable gradient ramps for all three palettes x (day, night, reliefDay, reliefNight).
    for pal_name in PALETTE_ORDER:
        pigments = palettes[pal_name]
        for idx, suffix in enumerate(('Day', 'Night')):
            emit_ramps(f'{pal_name}{suffix}', pigments, idx, relief=False)
            emit_ramps(f'{pal_name}Relief{suffix}', pigments, idx, relief=True)

    # Keep convenience defaults for Gold palette.
    if swift:
        lines.append('    static let day: [Gradient] = goldDay')
        lines.append('    static let night: [Gradient] = goldNight')
        lines += [
            '    static func ramps(palette: CloudPalette, finish: CloudFinish = .paint, dark: Bool) -> [Gradient] {',
            '        let relief = finish == .relief',
            '        switch palette {',
            '        case .gold: return relief ? (dark ? goldReliefNight : goldReliefDay) : (dark ? goldNight : goldDay)',
            '        case .china: return relief ? (dark ? chinaReliefNight : chinaReliefDay) : (dark ? chinaNight : chinaDay)',
            '        case .cinnabar: return relief ? (dark ? cinnabarReliefNight : cinnabarReliefDay) : (dark ? cinnabarNight : cinnabarDay)',
            '        }',
            '    }',
        ]
    else:
        lines.append('    val day = goldDay')
        lines.append('    val night = goldNight')
        lines += [
            '    fun ramps(palette: CloudPalette, finish: CloudFinish = CloudFinish.Paint, dark: Boolean): Array<Array<Pair<Float, Color>>> {',
            '        val relief = finish == CloudFinish.Relief',
            '        return when (palette) {',
            '            CloudPalette.Gold -> if (relief) (if (dark) goldReliefNight else goldReliefDay) else (if (dark) goldNight else goldDay)',
            '            CloudPalette.China -> if (relief) (if (dark) chinaReliefNight else chinaReliefDay) else (if (dark) chinaNight else chinaDay)',
            '            CloudPalette.Cinnabar -> if (relief) (if (dark) cinnabarReliefNight else cinnabarReliefDay) else (if (dark) cinnabarNight else cinnabarDay)',
            '        }',
            '    }',
        ]

    for key, wave in WIND.items():
        data = array(round(wave(i / 3), 4) for i in range(PERIOD * 3))
        lines.append(f'    static let {key}: [CGFloat] = {data}' if swift else f'    val {key} = {data}')
    for group, strokes in artwork.items():
        lines.append(f'    static let {group} = [' if swift else f'    val {group} = listOf(')
        for s in strokes:
            path = s['path']
            if s['ink'] not in stops or not 0 <= s['alpha'] <= 1 or s['width'] < 0:
                raise ValueError(f'Invalid brush: {s}')
            if not re.fullmatch(r'M-?\d+ -?\d+(C-?\d+( -?\d+){5})+Z?', path) or path.endswith('Z') != (s['width'] == 0):
                raise ValueError(f'Expected an absolute cubic path, closed for fills only: {path}')
            points = array(map(int, re.findall(r'-?\d+', path)))
            ink = '.' + s['ink'] if swift else 'CloudInk.' + s['ink'].capitalize()
            args = ', '.join(number(s[k]) for k in ('alpha', 'width', 'lag'))
            lines.append(f'        CloudStroke({ink}, {args}, {points}),')
        lines.append('    ]' if swift else '    )')
    lines += ['}', '', 'enum CloudFeedback {' if swift else 'internal object CloudFeedback {']
    for key, value in feedback.items():
        if not isinstance(value, int) or value <= 0:
            raise ValueError(f'Invalid feedback token: {key}')
        decl = 'static let' if swift else 'const val'
        lines.append(f'    {decl} {key} = {value}')
    lines += ['}', '', 'enum CloudCards {' if swift else 'internal object CloudCards {']
    prop = 'static let' if swift else 'val'
    start, end = ('[', ']') if swift else ('listOf(', ')')
    periods = [
        PERIOD, flow['hemDuration'], flow['crownDuration'], flow['sheenDuration'],
        motion['trace'], motion['shine'], motion['shineB'], motion['shineC'],
    ]
    motion['cycle'] = math.lcm(*(round(t * 10) for t in periods)) / 10
    for key, value in motion.items():
        decl = f'static let {key}: Double' if swift else f'const val {key}'
        lines.append(f'    {decl} = {number(value)}')

    # Emit full dye color tables per palette (for both day & brightened night card engraving).
    for pal_name in PALETTE_ORDER:
        pigments = palettes[pal_name]
        for idx, suffix in enumerate(('Day', 'Night')):
            items = []
            for dye in DYE_KEYS:
                rgb = pigments[dye][idx]
                if idx and dye not in ('porcelain', 'mist', 'pearl', 'clothWash'):
                    rgb = card_rgb(rgb)
                items.append(f'Color(hex: 0x{rgb})' if swift else f'Color(0xFF{rgb})')
            joined = ', '.join(items)
            lines.append(
                f'    private static let {pal_name}Dyes{suffix}: [Color] = [{joined}]' if swift
                else f'    private val {pal_name}Dyes{suffix} = arrayOf({joined})'
            )
    if swift:
        lines += [
            '    static func color(_ dye: CloudDye, palette: CloudPalette = .gold, dark: Bool) -> Color {',
            '        switch palette {',
            '        case .gold: return (dark ? goldDyesNight : goldDyesDay)[dye.rawValue]',
            '        case .china: return (dark ? chinaDyesNight : chinaDyesDay)[dye.rawValue]',
            '        case .cinnabar: return (dark ? cinnabarDyesNight : cinnabarDyesDay)[dye.rawValue]',
            '        }',
            '    }',
        ]
    else:
        lines += [
            '    fun color(dye: CloudDye, palette: CloudPalette = CloudPalette.Gold, dark: Boolean): Color = when (palette) {',
            '        CloudPalette.Gold -> (if (dark) goldDyesNight else goldDyesDay)[dye.ordinal]',
            '        CloudPalette.China -> (if (dark) chinaDyesNight else chinaDyesDay)[dye.ordinal]',
            '        CloudPalette.Cinnabar -> (if (dark) cinnabarDyesNight else cinnabarDyesDay)[dye.ordinal]',
            '    }',
        ]

    # Convenience default (Gold) color pairs for callers that don't specify a palette yet.
    for dye in ('rim', 'foil', 'glint'):
        light_rgb, dark_rgb = palettes['gold'][dye]
        dark_rgb = card_rgb(dark_rgb)
        pair = (f'(day: Color(hex: 0x{light_rgb}), night: Color(hex: 0x{dark_rgb}))' if swift else
                f'Color(0xFF{light_rgb}) to Color(0xFF{dark_rgb})')
        lines.append(f'    {prop} {dye} = {pair}')

    coord = r'-?\d+(?:\.\d+)?'

    def card_line(part):
        path = part['path']
        if part['width'] < 0 or not re.fullmatch(
            rf'(M{coord} {coord}(C{coord}( {coord}){{5}}|Q{coord}( {coord}){{3}}|L{coord} {coord})+Z?)+', path
        ):
            raise ValueError(f'Invalid compound path: {path}')
        args = []
        for contour in path.split('M')[1:]:
            points = []
            for verb, segment in re.findall(r'([MCLQ])([^MCLQZ]+)', 'M' + contour):
                data = list(map(float, segment.split()))
                if verb == 'L':
                    points.extend(points[-2:] + data + data)
                elif verb == 'Q':
                    x0, y0 = points[-2], points[-1]
                    qx, qy, x2, y2 = data
                    c1x = round(x0 + (qx - x0) * 2 / 3, 2)
                    c1y = round(y0 + (qy - y0) * 2 / 3, 2)
                    c2x = round(x2 + (qx - x2) * 2 / 3, 2)
                    c2y = round(y2 + (qy - y2) * 2 / 3, 2)
                    points.extend([c1x, c1y, c2x, c2y, x2, y2])
                else:
                    points.extend(data)
            args.append(array(points))
        if 'alpha' in part:
            args.append(('alpha: ' if swift else 'alpha = ') + number(part['alpha']))
        return 'CloudCardLine(' + number(part['width']) + ',\n            ' + ',\n            '.join(args) + '\n        )'

    for name, parts in motifs.items():
        lines.append(f'    private {prop} {name} = {start}')
        for part in parts:
            lines.append(f'        {card_line(part)},')
        lines.append('    ' + end)
    for name, weave in weaves.items():
        angle = math.radians(-weave['angle'])
        dx, dy = weave['step']
        rotation = complex(math.cos(angle), math.sin(angle))
        used = {layer['motif'] for group in layers.values() for layer in group if layer.get('weave') == name}
        points = []
        for motif in used:
            for x, y in re.findall(rf'({coord}) ({coord})', motifs[motif][0]['path']):
                points.append(complex(float(x), float(y)) * rotation)
        cols = [p.real / dx for p in points]
        rows = [p.imag / dy for p in points]
        grid = (math.floor(min(cols)) - 1, math.ceil(max(cols)), math.floor(min(rows)) - 1, math.ceil(max(rows)))
        args = ', '.join([number(dx), number(dy), number(weave['angle']), *map(str, grid)])
        lines.append(f'    private {prop} {name} = CloudWeave({args},\n        {card_line(weave)})')
    for name, group in layers.items():
        lines.append(f'    {prop} {name} = {start}')
        for layer in group:
            effect = layer.get('effect', 'still')
            if layer['motif'] not in motifs or len(layer['transform']) != 5 or not 0 <= layer.get('alpha', 1) <= 1:
                raise ValueError(f'Invalid layer in {name}: {layer}')
            if 'weave' in layer and (layer['weave'] not in weaves or 'fill' not in layer):
                raise ValueError(f'Invalid weave in {name}: {layer}')
            def dye_ref(key):
                if key is None:
                    return 'nil' if swift else 'null'
                return '.' + key if swift else 'CloudDye.' + key[0].upper() + key[1:]
            values = dict(
                lines=layer['motif'],
                fill=dye_ref(layer.get('fill')),
                edge=dye_ref(layer['edge']),
                alpha=number(layer.get('alpha', 1)),
                **dict(zip(('x', 'y', 'sx', 'sy', 'angle'), map(number, layer['transform']))),
                effect='.' + effect if swift else 'CloudCardEffect.' + effect.capitalize(),
                weave=layer.get('weave', 'nil' if swift else 'null'),
            )
            args = ', '.join(f'{k}: {v}' if swift else v for k, v in values.items())
            lines.append(f'        CloudCardLayer({args}),')
        lines.append('    ' + end)

    lines += ['}', '', 'enum CloudOrnaments {' if swift else 'internal object CloudOrnaments {']
    for name, part in ornaments.items():
        lines.append(f'    {prop} {name} = {card_line(part)}')
    for name, parts in seal_dust.items():
        lines.append(f'    {prop} sealDust{name[0].upper() + name[1:]} = {start}')
        for part in parts:
            lines.append(f'        {card_line(part)},')
        lines.append('    ' + end)
    return '\n'.join(lines + ['}', ''])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    check = parser.parse_args().check
    for output in (ROOT / 'ios/Orbis/Orbis/CloudArtwork.swift',
                   ROOT / 'android/app/src/main/java/com/orbising/orbis/CloudArtwork.kt'):
        text = generate(output.suffix == '.swift')
        if check:
            if not output.exists() or output.read_text() != text:
                raise SystemExit(f'Stale cloud artwork: {output}. Run python3 scripts/generate-cloud-rhythm.py')
        else:
            output.write_text(text)
