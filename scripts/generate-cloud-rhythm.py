#!/usr/bin/env python3
"""Compile the shared underglaze artwork and its 16-second wind cycle for both mobile renderers."""
import argparse
import json
import math
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / 'shared/cloud-rhythm.json'
PERIOD = 16


def pulse(t, width):
    distance = abs(math.remainder(t, PERIOD))
    return .5 + .5 * math.cos(math.pi * distance / width) if distance < width else 0


# YUN-04: one gust, a smaller echo and a rest. Sample the wind, not every
# vertex of every path. Both clients interpolate the same small cyclic tables.
WIND = {
    'drift': lambda t: pulse(t - 3, 4.6) + .52 * pulse(t - 10, 3.1) - .36,
    'lift': lambda t: 5 - 20 * (pulse(t - 1, 3.2) - .32 * pulse(t - 4.3, 3.5) + .62 * pulse(t - 8.6, 2.5)),
    'unfurl': lambda t: pulse(t - 2.5, 3.6),
    'wisp': lambda t: .9 * pulse(t - 5.9, 4.7),
    'head': lambda t: .32 + .68 * pulse(t - 2.6, 4.7) + .46 * pulse(t - 10.3, 3.9),
    'tail': lambda t: .57 + .43 * pulse(t - 5.8, 5.7) + .24 * pulse(t - 12.7, 3.5),
}


def leaf(box, count, seed, scale):
    """The proof's seeded leaf(), batched by opacity instead of a draw per fleck."""
    def rand():
        nonlocal seed
        seed = seed * 16807 % 2147483647
        return seed / 2147483647

    x, y, w, h = box
    paths = {}
    for _ in range(count):
        a, b = round(x + w * rand(), 1), round(y + h * rand(), 1)
        s = round(scale * (.35 + rand() ** 4 * 2.4), 1)
        alpha = round(.22 + .76 * rand(), 1)
        paths.setdefault(alpha, []).append(f'M{a} {b}L{a+s:g} {b-.5:g}L{a+s+.6:g} {b-.5+s:g}L{a+.6:g} {b-.1+s:g}Z')
    return [dict(width=0, path=''.join(group), alpha=alpha) for alpha, group in paths.items()]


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
    pigments, stops = artwork.pop('pigments'), artwork.pop('stops')
    motifs, layers = artwork.pop('cardMotifs'), artwork.pop('cardLayers')
    motion, weaves = artwork.pop('cardMotion'), artwork.pop('cardWeaves')
    for name, dust in artwork.pop('cardDust').items():
        motifs[name] = leaf(**dust)
    if swift:
        cases = ', '.join(stops)
        lines += ['import SwiftUI', '', f'enum CloudInk: Int {{ case {cases} }}', '',
                  'enum CloudArtwork {', f'    static let period: CGFloat = {PERIOD}']
    else:
        cases = ', '.join(k.capitalize() for k in stops)
        lines += ['package com.orbising.orbis', '', 'import androidx.compose.ui.graphics.Color', '',
                  f'internal enum class CloudInk {{ {cases} }}', '',
                  'internal object CloudArtwork {', f'    const val period = {PERIOD}f']
    feedback = artwork.pop('feedback')
    for key, value in artwork.pop('layout').items():
        decl = f'static let {key}: CGFloat' if swift else f'const val {key}'
        lines.append(f'    {decl} = {number(value)}')
    # Emit the immutable ramps in CloudInk order; neither renderer rebuilds stops per frame.
    for index, name in enumerate(('day', 'night')):
        lines.append(f'    static let {name}: [Gradient] = [' if swift else f'    val {name} = arrayOf(')
        for ink, ramp in stops.items():
            values = []
            for offset, color, alpha in ramp:
                rgb = pigments[color][index]
                if index and ink == 'tracer':
                    rgb = card_rgb(rgb)
                values.append(f'.init(color: Color(hex: 0x{rgb}).opacity({number(alpha)}), location: {number(offset)})'
                              if swift else f'{number(offset)} to Color(0xFF{rgb}).copy(alpha = {number(alpha)})')
            data = ', '.join(values)
            lines.append(f'        Gradient(stops: [{data}]),' if swift else f'        arrayOf({data}),')
        lines.append('    ]' if swift else '    )')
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
    # A card has several overlaid impressions of the same three motifs. Compile
    # each compound path once, not a separate copy for each color or transform.
    lines += ['}', '', 'enum CloudFeedback {' if swift else 'internal object CloudFeedback {']
    for key, value in feedback.items():
        if not isinstance(value, int) or value <= 0:
            raise ValueError(f'Invalid feedback token: {key}')
        decl = 'static let' if swift else 'const val'
        lines.append(f'    {decl} {key} = {value}')
    lines += ['}', '', 'enum CloudCards {' if swift else 'internal object CloudCards {']
    prop = 'static let' if swift else 'val'
    start, end = ('[', ']') if swift else ('listOf(', ')')
    # A reset must occur at the same point in every alternating and linear animation.
    periods = [PERIOD, motion['trace']] + [2 * motion[k] for k in ('drift', 'sway', 'shine')]
    motion['cycle'] = math.lcm(*(round(t * 10) for t in periods)) / 10
    for key, value in motion.items():
        decl = f'static let {key}: Double' if swift else f'const val {key}'
        lines.append(f'    {decl} = {number(value)}')
    colors = set()
    for group in layers.values():
        for layer in group:
            colors.add(layer['edge'])
            if 'fill' in layer:
                colors.add(layer['fill'])
    for name in sorted(colors):
        light, dark = pigments[name]
        dark = card_rgb(dark)
        dye = (f'(day: Color(hex: 0x{light}), night: Color(hex: 0x{dark}))' if swift else
               f'Color(0xFF{light}) to Color(0xFF{dark})')
        lines.append(f'    {prop} {name} = {dye}')
    coord = r'-?\d+(?:\.\d+)?'

    def card_line(part):
        path = part['path']
        if part['width'] < 0 or not re.fullmatch(rf'(M{coord} {coord}(C{coord}( {coord}){{5}}|L{coord} {coord})+Z?)+', path):
            raise ValueError(f'Invalid compound path: {path}')
        args = []
        for contour in path.split('M')[1:]:
            points = []
            for verb, segment in re.findall(r'([MCL])([^MCLZ]+)', 'M' + contour):
                data = list(map(float, segment.split()))
                points.extend(points[-2:] + data + data if verb == 'L' else data)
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
        # Bounds in the unrotated tile grid. Compile just the rows/columns needed
        # by this motif. Both renderers reuse a single clipped compound stroke.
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
            values = dict(lines=layer['motif'], fill=layer.get('fill', 'nil' if swift else 'null'), edge=layer['edge'],
                          alpha=number(layer.get('alpha', 1)),
                          **dict(zip(('x', 'y', 'sx', 'sy', 'angle'), map(number, layer['transform']))),
                          effect='.' + effect if swift else 'CloudCardEffect.' + effect.capitalize(),
                          weave=layer.get('weave', 'nil' if swift else 'null'))
            args = ', '.join(f'{k}: {v}' if swift else v for k, v in values.items())
            lines.append(f'        CloudCardLayer({args}),')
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
