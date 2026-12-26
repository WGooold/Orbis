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
    pigments, stops = artwork.pop('pigments'), artwork.pop('stops')
    motifs, layers = artwork.pop('cardMotifs'), artwork.pop('cardLayers')
    motion, weaves = artwork.pop('cardMotion'), artwork.pop('cardWeaves')
    flow = artwork.pop('flow')
    for name, dust in artwork.pop('cardDust').items():
        groups = dust.get('groups', 1)
        generated = leaf(**dust)
        if groups == 1:
            motifs[name] = generated
        else:
            for idx, group_parts in enumerate(generated):
                motifs[f'{name}{chr(65 + idx)}'] = group_parts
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
    for key, value in flow.items():
        if key.endswith('Ms'):
            decl = f'static let {key}: Int' if swift else f'const val {key}'
            lines.append(f'    {decl} = {int(value)}')
        else:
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
    # A reset must occur at the same point in every periodic stream, tracer and twinkle cycle.
    periods = [
        PERIOD, flow['hemDuration'], flow['crownDuration'], flow['sheenDuration'],
        motion['trace'], motion['shine'], motion['shineB'], motion['shineC'],
    ]
    motion['cycle'] = math.lcm(*(round(t * 10) for t in periods)) / 10
    for key, value in motion.items():
        decl = f'static let {key}: Double' if swift else f'const val {key}'
        lines.append(f'    {decl} = {number(value)}')
    colors = {'foil', 'glint'}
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
